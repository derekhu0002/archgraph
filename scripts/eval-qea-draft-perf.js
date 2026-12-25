'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { performance } = require('node:perf_hooks');

const ROOT = path.resolve(__dirname, '..');
const TEMPLATE = path.join(ROOT, 'argo', 'defaults', 'EA-model-template.qea');
const SERVER = path.join(ROOT, 'argo', 'scripts', 'systemarchitecture-mcp-server.js');
const { TOOLS, callTool } = require(SERVER);
const { estimateTokens } = require(path.join(ROOT, 'argo', 'scripts', 'graph-rag', 'agentCostLog.js'));
const { deterministicGuid } = require(path.join(ROOT, 'argo', 'scripts', 'ea-qea-sync-lib.js'));

const CHILD_RUNNER = [
  `const { callTool } = require(${JSON.stringify(SERVER)});`,
  `const cfg = JSON.parse(process.env.PERF_TURN);`,
  `(async () => {`,
  `  const results = [];`,
  `  for (const call of cfg.calls) {`,
  `    const args = Object.assign({}, call.args, { workspaceRoot: cfg.workspaceRoot });`,
  `    if (call.injectSession !== false && cfg.sessionId && args.sessionId === undefined) args.sessionId = cfg.sessionId;`,
  `    const started = process.hrtime.bigint();`,
  `    try {`,
  `      const r = await callTool(call.tool, args);`,
  `      const durationMs = Number(process.hrtime.bigint() - started) / 1e6;`,
  `      const text = (r && r.content && r.content[0] && r.content[0].text) || '';`,
  `      results.push({ tool: call.tool, label: call.label || null, status: r.status, ok: r.status === 'passed', durationMs, text, error: r.status === 'passed' ? null : ((r.error && r.error.message) || null) });`,
  `    } catch (error) {`,
  `      const durationMs = Number(process.hrtime.bigint() - started) / 1e6;`,
  `      results.push({ tool: call.tool, label: call.label || null, status: 'error', ok: false, durationMs, text: '', error: String((error && error.message) || error) });`,
  `    }`,
  `  }`,
  `  process.stdout.write(JSON.stringify({ results }));`,
  `})().catch((error) => { console.error((error && error.stack) || error); process.exit(1); });`,
].join('\n');

function round1(value) { return Math.round(Number(value || 0) * 10) / 10; }
function sum(values) { return values.reduce((a, b) => a + b, 0); }
function tokenOf(text) { return estimateTokens(text || ''); }
function parsePayload(text) {
  if (!text) return null;
  try { return JSON.parse(text); } catch { return null; }
}

function toolSchemaOverhead() {
  const qea = TOOLS.filter((tool) => /^qea_/.test(tool.name));
  const all = TOOLS.map((tool) => ({ name: tool.name, tokens: estimateTokens(JSON.stringify(tool)) })).sort((a, b) => b.tokens - a.tokens);
  return {
    allTools: TOOLS.length,
    allToolSchemaTokens: estimateTokens(JSON.stringify(TOOLS)),
    qeaTools: qea.length,
    qeaToolSchemaTokens: sum(qea.map((tool) => estimateTokens(JSON.stringify(tool)))),
    qeaPerToolTokens: Object.fromEntries(qea.map((tool) => [tool.name, estimateTokens(JSON.stringify(tool))])),
    qeaPerToolBreakdown: Object.fromEntries(qea.map((tool) => [tool.name, {
      totalTokens: estimateTokens(JSON.stringify(tool)),
      descriptionTokens: estimateTokens(tool.description || ''),
      inputSchemaTokens: estimateTokens(JSON.stringify(tool.inputSchema || {})),
    }])),
    topToolsByTokens: all.slice(0, 12),
  };
}

function tmpDir(prefix) { return fs.mkdtempSync(path.join(os.tmpdir(), prefix)); }

function copySchemaBundle(srcRoot, dir) {
  const src = path.join(srcRoot, '.argo', 'schema');
  if (!fs.existsSync(src)) return;
  const dst = path.join(dir, '.argo', 'schema');
  fs.mkdirSync(dst, { recursive: true });
  for (const name of fs.readdirSync(src)) {
    const from = path.join(src, name);
    if (fs.statSync(from).isFile()) fs.copyFileSync(from, path.join(dst, name));
  }
}

function expectedCounts(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const canonicalElements = new Set(db.prepare("SELECT DISTINCT Object_ID FROM t_objectproperties WHERE Property='schema_id'").all().map((r) => Number(r.Object_ID)));
    const canonicalRelationships = new Set(db.prepare("SELECT DISTINCT ElementID FROM t_connectortag WHERE Property='schema_id'").all().map((r) => Number(r.ElementID)));
    const hasMeta = db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type='table' AND name='kg_sync_meta'").get();
    const canonicalDiagrams = hasMeta
      ? new Set(db.prepare("SELECT key FROM kg_sync_meta WHERE kind='view'").all().map((r) => deterministicGuid('diag:' + r.key)))
      : new Set();
    const elements = db.prepare('SELECT Object_ID FROM t_object').all().filter((r) => !canonicalElements.has(Number(r.Object_ID))).length;
    const relationships = db.prepare('SELECT Connector_ID FROM t_connector').all().filter((r) => !canonicalRelationships.has(Number(r.Connector_ID))).length;
    const diagrams = db.prepare('SELECT ea_guid, StyleEx FROM t_diagram').all()
      .filter((r) => !(/(?:^|;|\s)schema_view_id=[^;]+/i.test(String(r.StyleEx || '')) || canonicalDiagrams.has(r.ea_guid))).length;
    const packages = db.prepare('SELECT COUNT(*) AS count FROM t_package').get().count;
    return { packages, elements, relationships, diagrams };
  } finally { db.close(); }
}

function diagramCounts(file, diagramGuid) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const diagram = db.prepare('SELECT Diagram_ID FROM t_diagram WHERE ea_guid=?').get(diagramGuid);
    if (!diagram) return { elements: 0, relationships: 0 };
    return {
      elements: db.prepare('SELECT COUNT(*) AS count FROM t_diagramobjects WHERE Diagram_ID=?').get(diagram.Diagram_ID).count,
      relationships: db.prepare('SELECT COUNT(*) AS count FROM t_diagramlinks WHERE DiagramID=?').get(diagram.Diagram_ID).count,
    };
  } finally { db.close(); }
}

function packageScopedCounts(file, packageGuid) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const root = db.prepare('SELECT Package_ID FROM t_package WHERE ea_guid=?').get(packageGuid);
    if (!root) return { elements: 0, relationships: 0, diagrams: 0, packages: 0 };
    const ids = [Number(root.Package_ID)];
    for (let i = 0; i < ids.length; i += 1) {
      ids.push(...db.prepare('SELECT Package_ID FROM t_package WHERE Parent_ID=?').all(ids[i]).map((row) => Number(row.Package_ID)));
    }
    const marks = ids.map(() => '?').join(',');
    const elements = db.prepare(`SELECT COUNT(*) AS count FROM t_object WHERE Package_ID IN (${marks})`).get(...ids).count;
    const relationships = db.prepare(`SELECT COUNT(*) AS count FROM t_connector WHERE Start_Object_ID IN (SELECT Object_ID FROM t_object WHERE Package_ID IN (${marks})) OR End_Object_ID IN (SELECT Object_ID FROM t_object WHERE Package_ID IN (${marks}))`).get(...ids, ...ids).count;
    const diagrams = db.prepare(`SELECT COUNT(*) AS count FROM t_diagram WHERE Package_ID IN (${marks})`).get(...ids).count;
    return { packages: ids.length, elements, relationships, diagrams };
  } finally { db.close(); }
}

function tokenBreakdownByKind(payload) {
  const breakdown = {};
  for (const bucket of ['added', 'updated', 'removed']) {
    for (const entry of ((payload && payload.changes && payload.changes[bucket]) || [])) {
      const kind = entry.kind || 'unknown';
      breakdown[kind] = (breakdown[kind] || 0) + tokenOf(JSON.stringify(entry));
    }
  }
  return breakdown;
}

function createRealFixture(prefix = 'qea-perf-real-') {
  const dir = tmpDir(prefix);
  const file = path.join(dir, 'draft.qea');
  fs.copyFileSync(path.join(ROOT, 'archgraph.qea'), file);
  copySchemaBundle(ROOT, dir);
  const db = new DatabaseSync(file, { readOnly: true });
  const draftPkg = db.prepare("SELECT Package_ID, ea_guid, Name FROM t_package WHERE Name='draft' ORDER BY Package_ID LIMIT 1").get()
    || db.prepare('SELECT Package_ID, ea_guid, Name FROM t_package WHERE Parent_ID=0 ORDER BY Package_ID LIMIT 1').get();
  const diagramRow = db.prepare('SELECT Diagram_ID, ea_guid, Name, Package_ID FROM t_diagram WHERE Package_ID=? ORDER BY Diagram_ID LIMIT 1').get(draftPkg.Package_ID)
    || db.prepare('SELECT Diagram_ID, ea_guid, Name, Package_ID FROM t_diagram ORDER BY Diagram_ID LIMIT 1').get();
  const member = db.prepare(
    'SELECT o.Object_ID, o.ea_guid, o.Name, o.Note FROM t_diagramobjects d JOIN t_object o ON o.Object_ID=d.Object_ID WHERE d.Diagram_ID=? ORDER BY d.Sequence LIMIT 1'
  ).get(diagramRow.Diagram_ID);
  db.close();
  const memberQuery = member ? String(member.Name || '').slice(0, 8) : '';
  const fx = {
    tag: `real-${expectedCounts(file).elements}`,
    kind: 'real',
    dir,
    file,
    packageGuid: draftPkg.ea_guid,
    diagram: { guid: diagramRow.ea_guid, name: diagramRow.Name },
    memberQuery,
    memberGuid: member ? member.ea_guid : null,
    elements: [],
    relationships: [],
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
  fx.expected = expectedCounts(file);
  fx.packageExpected = packageScopedCounts(file, fx.packageGuid);
  fx.diagramCounts = diagramCounts(file, fx.diagram.guid);
  return fx;
}

async function createSyntheticFixture(size, options = {}) {
  const prefix = options.prefix || `qea-perf-syn${size}-`;
  const cjk = options.cjk === true;
  const dir = tmpDir(prefix);
  const file = path.join(dir, 'draft.qea');
  fs.copyFileSync(TEMPLATE, file);
  const seedDb = new DatabaseSync(file, { readOnly: true });
  const pkg = seedDb.prepare('SELECT Package_ID, ea_guid FROM t_package WHERE Parent_ID=0 ORDER BY Package_ID LIMIT 1').get();
  seedDb.close();
  const seedSession = 'perf-seed';
  const diagramName = cjk ? `中文大型草稿视图 ${size}` : `Perf Draft View ${size}`;
  const diagramDesc = cjk
    ? '这是一个用于草稿性能测试的中文架构视图，覆盖订单、支付、库存、物流、会员、营销等核心领域服务与数据对象。'
    : `Synthetic ${size}-node draft for QEA draft performance evaluation`;
  const diagramResult = await callTool('qea_apply_mutations', {
    workspaceRoot: dir,
    sessionId: seedSession,
    mutations: [{ type: 'addDiagram', packageGuid: pkg.ea_guid, diagram: { name: diagramName, description: diagramDesc } }],
  });
  const diagram = parsePayload(diagramResult.content[0].text).results[0].diagram;
  const elementDefs = [];
  for (let i = 0; i < size; i += 1) {
    const type = i % 3 === 0 ? 'Application Component' : i % 3 === 1 ? 'Application Service' : 'Business Object';
    const name = cjk ? `中文业务域服务${String(i).padStart(3, '0')}号` : `Perf Node ${String(i).padStart(3, '0')}`;
    const description = cjk
      ? `负责处理第${i}号核心业务领域的订单创建、支付结算、库存扣减、物流配送与客户服务等完整流程，并提供可观测性、安全审计与数据一致性保障。`
      : `Synthetic description ${i}: handles orders, payments, inventory, logistics and customer service for domain ${i}.`;
    elementDefs.push({ name, type, description });
  }
  const addElements = await callTool('qea_apply_mutations', {
    workspaceRoot: dir,
    sessionId: seedSession,
    mutations: elementDefs.map((def) => ({
      type: 'addElement',
      packageGuid: pkg.ea_guid,
      diagramGuid: diagram.ea_guid,
      element: { name: def.name, type: def.type, description: def.description },
    })),
  });
  const elementResults = parsePayload(addElements.content[0].text).results;
  const elements = elementResults.map((entry, index) => ({
    guid: entry.element.ea_guid,
    name: elementDefs[index].name,
    type: elementDefs[index].type,
    description: elementDefs[index].description,
  }));
  const relationshipDefs = [];
  for (let i = 0; i < size - 1; i += 1) {
    relationshipDefs.push({
      type: 'addRelationship',
      diagramGuid: diagram.ea_guid,
      relationship: {
        name: cjk ? `调用关系${i}` : `link ${i}`,
        type: 'Association',
        sourceGuid: elements[i].guid,
        targetGuid: elements[i + 1].guid,
      },
    });
  }
  let relationships = [];
  if (relationshipDefs.length) {
    const addRelationships = await callTool('qea_apply_mutations', {
      workspaceRoot: dir,
      sessionId: seedSession,
      mutations: relationshipDefs,
    });
    relationships = parsePayload(addRelationships.content[0].text).results.map((entry, index) => ({
      guid: entry.relationship.ea_guid,
      name: relationshipDefs[index].relationship.name,
      sourceGuid: elements[index].guid,
      targetGuid: elements[index + 1].guid,
    }));
  }
  const fx = {
    tag: cjk ? `cjk-${size}` : `syn-${size}`,
    kind: 'synthetic',
    size,
    dir,
    file,
    packageGuid: pkg.ea_guid,
    diagram: { guid: diagram.ea_guid, name: diagramName },
    elements,
    relationships,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
  fx.expected = expectedCounts(file);
  fx.packageExpected = packageScopedCounts(file, pkg.ea_guid);
  fx.diagramCounts = diagramCounts(file, fx.diagram.guid);
  return fx;
}

function summarizeCall(call) {
  return {
    tool: call.tool,
    label: call.label || null,
    ok: call.ok === true,
    status: call.status,
    durationMs: round1(call.durationMs),
    chars: call.chars,
    tokens: call.tokens,
    ...(call.error ? { error: String(call.error).slice(0, 200) } : {}),
  };
}

function compactTurn(turn) {
  return {
    runner: turn.runner,
    wallMs: round1(turn.wallMs),
    toolMsSum: round1(sum(turn.calls.map((call) => call.durationMs))),
    tokens: sum(turn.calls.map((call) => call.tokens)),
    calls: turn.calls.map(summarizeCall),
  };
}

async function runInProcessTurn(workspaceRoot, sessionId, calls) {
  const started = performance.now();
  const results = [];
  for (const call of calls) {
    const args = { ...call.args, workspaceRoot };
    if (call.injectSession !== false && sessionId && args.sessionId === undefined) args.sessionId = sessionId;
    const t0 = performance.now();
    try {
      const r = await callTool(call.tool, args);
      const durationMs = performance.now() - t0;
      const text = (r && r.content && r.content[0] && r.content[0].text) || '';
      results.push({
        tool: call.tool, label: call.label || null, ok: r.status === 'passed', status: r.status,
        durationMs, text, chars: text.length, tokens: tokenOf(text), payload: parsePayload(text),
        error: r.status === 'passed' ? null : ((r.error && r.error.message) || null),
      });
    } catch (error) {
      results.push({
        tool: call.tool, label: call.label || null, ok: false, status: 'error',
        durationMs: performance.now() - t0, text: '', chars: 0, tokens: 0, payload: null,
        error: String((error && error.message) || error),
      });
    }
  }
  return { runner: 'in-process', wallMs: performance.now() - started, calls: results };
}

function runProcessTurn(workspaceRoot, sessionId, calls) {
  const env = { ...process.env };
  for (const key of ['ARGO_QEA_SESSION_ID', 'PAPERCLIP_SESSION_ID', 'OPENCODE_SESSION_ID']) delete env[key];
  env.PAPERCLIP_TASK_ID = sessionId || 'perf-task';
  env.PERF_TURN = JSON.stringify({ workspaceRoot, sessionId, calls });
  const started = performance.now();
  const child = spawnSync(process.execPath, ['-e', CHILD_RUNNER], { encoding: 'utf8', env, maxBuffer: 64 * 1024 * 1024 });
  const wallMs = performance.now() - started;
  if (child.status !== 0) throw new Error(`child turn failed: ${child.stderr || child.stdout}`);
  const lines = String(child.stdout || '').trim().split(/\r?\n/).filter(Boolean);
  const parsed = JSON.parse(lines[lines.length - 1]);
  const results = parsed.results.map((entry) => {
    const text = entry.text || '';
    return {
      ...entry,
      chars: text.length,
      tokens: tokenOf(text),
      payload: parsePayload(text),
    };
  });
  return { runner: 'process', wallMs, calls: results };
}

function measureProcessBaseline(samples = 2) {
  const runs = [];
  for (let i = 0; i < samples; i += 1) {
    const env = { ...process.env, PERF_TURN: JSON.stringify({ workspaceRoot: os.tmpdir(), sessionId: 'baseline', calls: [] }) };
    const started = performance.now();
    const child = spawnSync(process.execPath, ['-e', CHILD_RUNNER], { encoding: 'utf8', env, maxBuffer: 4 * 1024 * 1024 });
    if (child.status !== 0) throw new Error(`baseline child failed: ${child.stderr}`);
    runs.push(performance.now() - started);
  }
  return round1(Math.min(...runs));
}

function createChecks() {
  const items = [];
  return {
    check(name, passed, detail = '') { items.push({ name, passed: Boolean(passed), detail: String(detail) }); },
    items,
  };
}

function sqlRun(file, statements) {
  const db = new DatabaseSync(file);
  try {
    db.exec('BEGIN');
    for (const statement of statements) {
      if (typeof statement === 'string') db.exec(statement);
      else db.prepare(statement.sql).run(...statement.params);
    }
    db.exec('COMMIT');
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw error;
  } finally { db.close(); }
}

function humanUpdateDescription(file, guid, note) {
  sqlRun(file, [{ sql: 'UPDATE t_object SET Note=? WHERE ea_guid=?', params: [note, guid] }]);
}

function humanMoveElement(file, diagramGuid, elementGuid, dx) {
  const db = new DatabaseSync(file, { readOnly: true });
  const diagram = db.prepare('SELECT Diagram_ID FROM t_diagram WHERE ea_guid=?').get(diagramGuid);
  db.close();
  sqlRun(file, [{ sql: 'UPDATE t_diagramobjects SET RectLeft=RectLeft+? WHERE Diagram_ID=? AND Object_ID=(SELECT Object_ID FROM t_object WHERE ea_guid=?)', params: [dx, diagram.Diagram_ID, elementGuid] }]);
}

function humanAddElementAndRelationship(file, diagramGuid, pkgGuid, sourceGuid) {
  const db = new DatabaseSync(file, { readOnly: true });
  const rootPkg = db.prepare('SELECT Package_ID FROM t_package WHERE ea_guid=?').get(pkgGuid);
  const diagram = db.prepare('SELECT Diagram_ID FROM t_diagram WHERE ea_guid=?').get(diagramGuid);
  const source = db.prepare('SELECT Object_ID FROM t_object WHERE ea_guid=?').get(sourceGuid);
  db.close();
  const elementGuid = '{' + cryptoRandomGuid() + '}';
  const relationshipGuid = '{' + cryptoRandomGuid() + '}';
  const created = [];
  sqlRun(file, [
    { sql: 'INSERT INTO t_object (Object_Type,Name,Alias,Note,Package_ID,Stereotype,Status,ea_guid) VALUES (?,?,?,?,?,?,?,?)', params: ['Class', 'Human Added 人机共建节点', '', 'Human-added draft element from a Paperclip turn', rootPkg.Package_ID, 'BusinessObject', 'Proposed', elementGuid] },
  ]);
  const db2 = new DatabaseSync(file, { readOnly: true });
  const newObjectId = db2.prepare('SELECT Object_ID FROM t_object WHERE ea_guid=?').get(elementGuid).Object_ID;
  db2.close();
  sqlRun(file, [
    { sql: 'INSERT INTO t_diagramobjects (Diagram_ID,Object_ID,RectLeft,RectTop,RectRight,RectBottom,Sequence) VALUES (?,?,?,?,?,?,?)', params: [diagram.Diagram_ID, newObjectId, 9000, -60, 9160, -140, 999] },
    { sql: 'INSERT INTO t_connector (Name,Direction,Notes,Connector_Type,Stereotype,Start_Object_ID,End_Object_ID,SourceIsAggregate,DestIsAggregate,ea_guid) VALUES (?,?,?,?,?,?,?,?,?,?)', params: ['Human Link 人机共建关系', 'Source -> Destination', '', 'Association', 'Association', source.Object_ID, newObjectId, 0, 0, relationshipGuid] },
  ]);
  const db3 = new DatabaseSync(file, { readOnly: true });
  const connId = db3.prepare('SELECT Connector_ID FROM t_connector WHERE ea_guid=?').get(relationshipGuid).Connector_ID;
  db3.close();
  sqlRun(file, [
    { sql: 'INSERT INTO t_diagramlinks (DiagramID,ConnectorID,Geometry,Style,Hidden,Path) VALUES (?,?,?,?,0,?)', params: [diagram.Diagram_ID, connId, 'EDGE=3;', '', ''] },
  ]);
  created.push({ elementGuid, relationshipGuid });
  return { elementGuid, relationshipGuid, elementName: 'Human Added 人机共建节点', relationshipName: 'Human Link 人机共建关系' };
}

function cryptoRandomGuid() {
  return require('node:crypto').randomUUID().toUpperCase();
}

function directoryStats(dir) {
  let files = 0;
  let bytes = 0;
  const walk = (current) => {
    let entries = [];
    try { entries = fs.readdirSync(current, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else {
        files += 1;
        try { bytes += fs.statSync(full).size; } catch { /* ignore */ }
      }
    }
  };
  walk(dir);
  return { files, bytes };
}

function sidecarStats(fx) {
  const root = path.join(fx.dir, '.argo', 'temp', 'qea-session-cache');
  const stats = directoryStats(root);
  return { ...stats, exists: fs.existsSync(root) };
}

function changeCounts(changes) {
  return {
    added: (changes && changes.added ? changes.added.length : 0),
    updated: (changes && changes.updated ? changes.updated.length : 0),
    removed: (changes && changes.removed ? changes.removed.length : 0),
  };
}

function findChange(changes, bucket, kind, eaGuid) {
  const list = (changes && changes[bucket]) || [];
  return list.find((entry) => entry.kind === kind && entry.ea_guid === eaGuid) || null;
}

function layoutChangeCount(changes) {
  let count = 0;
  for (const bucket of ['added', 'updated', 'removed']) {
    for (const entry of ((changes && changes[bucket]) || [])) {
      if (entry.kind === 'layout-element' || entry.kind === 'layout-relationship') count += 1;
    }
  }
  return count;
}

async function profileServerOverhead(fx) {
  const semanticQea = require(path.join(ROOT, 'argo', 'scripts', 'qea-semantic-mcp.js'));
  const { loadSchemaBundleAndOntology } = require(path.join(ROOT, 'argo', 'scripts', 'schema-bundle.js'));
  const mdg = require(path.join(ROOT, 'argo', 'scripts', 'ea-mdg.js'));
  const samples = [];
  for (let i = 0; i < 3; i += 1) {
    const t0 = performance.now();
    const resolved = loadSchemaBundleAndOntology(fx.dir);
    const bundleMs = performance.now() - t0;
    const t1 = performance.now();
    const mapping = mdg.writeMdgTechnology(fx.dir, { writeTechnology: false }).mapping;
    const mdgMs = performance.now() - t1;
    const options = { typeMapping: mapping, ontology: resolved.ontology, sessionId: `overhead-${fx.tag}-${i}` };
    const t2 = performance.now();
    const digest = semanticQea.readModel(fx.file, { kind: 'package', detail: 'digest', budgetTokens: 2000 }, options);
    const digestMs = performance.now() - t2;
    const query = fx.kind === 'real' ? fx.memberQuery : fx.elements[0].name;
    const t3 = performance.now();
    const found = semanticQea.findModel(fx.file, { query }, options);
    const findMs = performance.now() - t3;
    samples.push({ bundleMs, mdgMs, digestMs, findMs, digestOk: digest.status === 'passed', findOk: found.status === 'passed' });
  }
  const avg = (key) => round1(sum(samples.map((sample) => sample[key])) / samples.length);
  return {
    fixture: fx.tag,
    runs: samples.length,
    avgBundleMs: avg('bundleMs'),
    avgMdgMappingMs: avg('mdgMs'),
    avgDigestMs: avg('digestMs'),
    avgFindMs: avg('findMs'),
    overheadPerCallMs: round1(avg('bundleMs') + avg('mdgMs')),
    allOk: samples.every((sample) => sample.digestOk && sample.findOk),
  };
}

async function runDraftPerfEval(options = {}) {
  const quick = options.quick === true;
  const includeReal = options.includeReal !== false;
  const sizes = Array.isArray(options.sizes) ? options.sizes : (quick ? [20] : [60, 200]);
  const budgets = Array.isArray(options.budgets) ? options.budgets : [200, 400, 800, 2000, 6000];
  const freshDefault = options.fresh !== false && !quick;
  const report = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    node: process.version,
    methodology: {
      tokens: 'deterministic heuristic from argo/scripts/graph-rag/agentCostLog.js estimateTokens: CJK≈1 token/char, non-CJK≈1 token/4 chars',
      duration: 'wall-clock tool call ms measured in harness; process turns also include Node spawn + module load (Paperclip per-run process model)',
      scope: 'simulated QEA draft tool surface only; LLM inference time and system-prompt tokens are out of scope (fixed overhead measured separately)',
    },
    fixedOverhead: toolSchemaOverhead(),
    processBaselineMs: null,
    fixtures: [],
    scenarios: [],
    summary: { checksPassed: 0, checksFailed: 0, failedChecks: [], findings: [] },
  };
  const fixtures = [];
  const spectrumByTag = {};
  try {
    if (freshDefault) report.processBaselineMs = measureProcessBaseline();
    if (includeReal) fixtures.push(createRealFixture());
    for (const size of sizes) fixtures.push(await createSyntheticFixture(size));
    fixtures.push(await createSyntheticFixture(120, { cjk: true, prefix: 'qea-perf-cjk120-' }));

    for (const fx of fixtures) {
      report.fixtures.push({
        tag: fx.tag, kind: fx.kind, elements: fx.expected.elements, relationships: fx.expected.relationships,
        diagrams: fx.expected.diagrams, packages: fx.expected.packages,
        diagramElements: fx.diagramCounts.elements, diagramRelationships: fx.diagramCounts.relationships,
        qeaBytes: fs.statSync(fx.file).size,
      });
    }

    const allScenarios = [];
    const modeDefault = freshDefault ? 'fresh' : 'inproc';
    const modeFresh = 'fresh';

    const pushScenario = (scenario) => {
      report.scenarios.push(scenario);
      allScenarios.push(scenario);
    };

    const runSpectrum = async () => {
      for (const fx of fixtures) {
        if (fx.kind === 'synthetic' && fx.tag.startsWith('cjk')) continue;
        const target = fx.kind === 'real' ? null : fx.elements[Math.min(42, fx.elements.length - 1)];
        const findQuery = fx.kind === 'real' ? fx.memberQuery : target.name;
        const checks = createChecks();
        const calls = [
          { tool: 'qea_read_model', label: 'digest-2000', args: { kind: 'package', detail: 'digest', budgetTokens: 2000 } },
          { tool: 'qea_read_model', label: 'package-index', args: { kind: 'package', guid: fx.packageGuid } },
          { tool: 'qea_read_model', label: 'package-full', args: { kind: 'package', guid: fx.packageGuid, detail: 'full' } },
          { tool: 'qea_read_layout', label: 'layout-full', args: { diagramGuid: fx.diagram.guid } },
          { tool: 'qea_read_layout', label: 'layout-health', args: { diagramGuid: fx.diagram.guid, healthOnly: true } },
          { tool: 'qea_find', label: 'find-target', args: { query: findQuery, kind: fx.kind === 'real' ? 'element' : 'all' } },
        ];
        if (fx.kind === 'synthetic') {
          calls.push({ tool: 'qea_read_model', label: 'element', args: { kind: 'element', guid: target.guid } });
        }
        calls.push({ tool: 'qea_read_model', label: 'diagram-semantic', args: { kind: 'diagram', guid: fx.diagram.guid } });
        const turnResult = await runInProcessTurn(fx.dir, `spectrum-${fx.tag}`, calls);
        const byLabel = Object.fromEntries(turnResult.calls.map((call) => [call.label, call]));
        const digestPayload = byLabel['digest-2000'].payload;
        const indexPayload = byLabel['package-index'].payload;
        const layoutPayload = byLabel['layout-full'].payload;
        const healthPayload = byLabel['layout-health'].payload;
        const findPayload = byLabel['find-target'].payload;
        checks.check('digest summary matches working-model counts', digestPayload && digestPayload.summary.packages === fx.expected.packages && digestPayload.summary.elements === fx.expected.elements && digestPayload.summary.relationships === fx.expected.relationships && digestPayload.summary.diagrams === fx.expected.diagrams, JSON.stringify(digestPayload && digestPayload.summary));
        checks.check('package index covers the package-scoped elements/relationships', indexPayload && indexPayload.elements.length === fx.packageExpected.elements && indexPayload.relationships.length === fx.packageExpected.relationships, `${indexPayload && indexPayload.elements.length}/${indexPayload && indexPayload.relationships.length} vs ${fx.packageExpected.elements}/${fx.packageExpected.relationships}`);
        checks.check('layout full returns diagram boxes and routes', layoutPayload && layoutPayload.elements.length === fx.diagramCounts.elements && layoutPayload.relationships.length === fx.diagramCounts.relationships, `${layoutPayload && layoutPayload.elements.length}/${layoutPayload && layoutPayload.relationships.length}`);
        checks.check('layout health matches full layout health', healthPayload && layoutPayload && healthPayload.layoutHealth.overlapCount === layoutPayload.layoutHealth.overlapCount, `${healthPayload && healthPayload.layoutHealth && healthPayload.layoutHealth.overlapCount}`);
        checks.check('find resolves target', findPayload && findPayload.matches && findPayload.matches.length > 0, `${findPayload && findPayload.matches && findPayload.matches.length}`);
        if (fx.kind === 'synthetic') {
          const elementPayload = byLabel.element.payload;
          checks.check('element read returns exact description', elementPayload && elementPayload.element && elementPayload.element.description === target.description, `${elementPayload && elementPayload.element && elementPayload.element.description.length}`);
        }
        const diagramSemantic = byLabel['diagram-semantic'].payload;
        checks.check('diagram semantic read covers members and links', diagramSemantic && diagramSemantic.diagram && diagramSemantic.diagram.elements.length === fx.diagramCounts.elements && diagramSemantic.diagram.relationships.length === fx.diagramCounts.relationships, `${diagramSemantic && diagramSemantic.diagram && diagramSemantic.diagram.elements.length}`);
        const entry = {
          id: `read_mode_spectrum:${fx.tag}`, fixture: fx.tag,
          title: `Read-mode token/time spectrum (${fx.tag})`,
          checks: checks.items,
          calls: turnResult.calls.map((call) => ({ ...summarizeCall(call), label: call.label })),
          comparisons: {
            digestTokens: byLabel['digest-2000'].tokens,
            indexTokens: byLabel['package-index'].tokens,
            fullPackageTokens: byLabel['package-full'].tokens,
            layoutFullTokens: byLabel['layout-full'].tokens,
            layoutHealthTokens: byLabel['layout-health'].tokens,
            findTokens: byLabel['find-target'].tokens,
            elementTokens: byLabel.element ? byLabel.element.tokens : null,
            diagramSemanticTokens: byLabel['diagram-semantic'].tokens,
            digestVsIndexSavingPct: byLabel['package-index'].tokens ? round1((1 - byLabel['digest-2000'].tokens / byLabel['package-index'].tokens) * 100) : null,
            healthVsFullLayoutSavingPct: byLabel['layout-full'].tokens ? round1((1 - byLabel['layout-health'].tokens / byLabel['layout-full'].tokens) * 100) : null,
          },
        };
        spectrumByTag[fx.tag] = entry.comparisons;
        pushScenario(entry);
      }
    };

    const runColdStart = async () => {
      for (const fx of fixtures) {
        if (fx.tag.startsWith('cjk')) continue;
        const checks = createChecks();
        const sessionId = `task-cold-${fx.tag}`;
        const turnResult = await (quick ? runInProcessTurn : runProcessTurn)(fx.dir, sessionId, [
          { tool: 'qea_read_model', label: 'digest-2000', args: { kind: 'package', detail: 'digest', budgetTokens: 2000 } },
        ]);
        const digestPayload = turnResult.calls[0].payload;
        checks.check('cold digest returns exact working-model counts', digestPayload && digestPayload.summary.packages === fx.expected.packages && digestPayload.summary.elements === fx.expected.elements && digestPayload.summary.relationships === fx.expected.relationships && digestPayload.summary.diagrams === fx.expected.diagrams, JSON.stringify(digestPayload && digestPayload.summary));
        checks.check('cold digest includes the draft diagram card', digestPayload && digestPayload.diagrams.items.some((card) => card.ea_guid === fx.diagram.guid && card.elementCount === fx.diagramCounts.elements), JSON.stringify(digestPayload && digestPayload.diagrams.items.map((card) => card.name)));
        checks.check('cold digest bounds estimated tokens within budget', turnResult.calls[0].tokens <= 2000, `estTokens=${turnResult.calls[0].tokens}`);
        pushScenario({
          id: `cold_start_digest:${fx.tag}`, fixture: fx.tag,
          title: `New Paperclip task cold first scan via digest (${fx.tag})`,
          turns: [compactTurn(turnResult)],
          totals: { tokens: turnResult.calls[0].tokens, wallMs: round1(turnResult.wallMs), calls: 1, processTurns: turnResult.runner === 'process' ? 1 : 0 },
          checks: checks.items,
        });
      }
      const real = fixtures.find((fx) => fx.kind === 'real') || fixtures[0];
      if (real) {
        const checks = createChecks();
        const sweep = [];
        for (const budget of budgets) {
          const result = await runInProcessTurn(real.dir, `sweep-${real.tag}`, [
            { tool: 'qea_read_model', label: `digest-${budget}`, args: { kind: 'package', detail: 'digest', budgetTokens: budget } },
          ]);
          const call = result.calls[0];
          const payload = call.payload;
          const entry = {
            budget, tokens: call.tokens, chars: call.chars, durationMs: round1(call.durationMs),
            exhausted: payload && payload.budget && payload.budget.exhausted,
            diagramIncluded: payload && payload.diagrams && payload.diagrams.included,
            diagramOmitted: payload && payload.diagrams && payload.diagrams.omitted,
            hubCount: payload && payload.hubs ? payload.hubs.length : 0,
            summary: payload && payload.summary,
          };
          sweep.push(entry);
          checks.check(`budget ${budget} reports explicit included/omitted counts`, payload && payload.diagrams && payload.diagrams.included + payload.diagrams.omitted === payload.diagrams.total, JSON.stringify(entry));
          checks.check(`budget ${budget} keeps exact skeleton counts`, payload && payload.summary.elements === real.expected.elements && payload.summary.relationships === real.expected.relationships, JSON.stringify(payload && payload.summary));
          if (call.tokens > budget) report.summary.findings.push({ id: 'digest-budget-cjk-estimate', detail: `digest budgetTokens=${budget} produced estimated ${call.tokens} tokens (> budget) on ${real.tag}; budget is enforced in chars (4 chars/token), not CJK-aware tokens` });
        }
        pushScenario({
          id: `digest_budget_sweep:${real.tag}`, fixture: real.tag,
          title: `Digest budget sweep on real draft (${real.tag})`,
          sweep,
          checks: checks.items,
        });
      }
    };

    const runCjkBudget = async () => {
      const fx = fixtures.find((item) => item.tag.startsWith('cjk'));
      if (!fx) return;
      const checks = createChecks();
      const sweep = [];
      for (const budget of [200, 400, 800, 2000]) {
        const result = await runInProcessTurn(fx.dir, `cjk-${budget}`, [
          { tool: 'qea_read_model', label: `digest-${budget}`, args: { kind: 'package', detail: 'digest', budgetTokens: budget } },
        ]);
        const call = result.calls[0];
        const payload = call.payload;
        const entry = { budget, tokens: call.tokens, chars: call.chars, durationMs: round1(call.durationMs), exhausted: payload && payload.budget && payload.budget.exhausted, included: payload && payload.diagrams && payload.diagrams.included, omitted: payload && payload.diagrams && payload.diagrams.omitted };
        sweep.push(entry);
        checks.check(`CJK budget ${budget} reports explicit truncation state`, payload && payload.diagrams && payload.diagrams.included + payload.diagrams.omitted === payload.diagrams.total, JSON.stringify(entry));
        if (call.tokens > budget) report.summary.findings.push({ id: 'digest-budget-cjk-estimate', detail: `CJK-heavy digest budgetTokens=${budget} produced estimated ${call.tokens} tokens (> budget): budget measures chars at 4 chars/token, while CJK is ~1 token/char` });
      }
      pushScenario({
        id: `digest_budget_cjk:${fx.tag}`, fixture: fx.tag,
        title: `Digest budget semantics on CJK-heavy large draft (${fx.tag})`,
        sweep,
        checks: checks.items,
      });
    };

    const runWriteThenAnalyze = async () => {
      const fx = await createSyntheticFixture(quick ? 20 : 40, { prefix: 'qea-perf-write-' });
      fixtures.push(fx);
      try {
        const checks = createChecks();
        const sessionId = `task-write-analyze-${fx.tag}`;
        const turn0 = await (quick ? runInProcessTurn : runProcessTurn)(fx.dir, sessionId, [
          { tool: 'qea_read_model', label: 'baseline-digest', args: { kind: 'package', detail: 'digest', budgetTokens: 2000 } },
        ]);
        const r0 = turn0.calls[0].payload && turn0.calls[0].payload.draftRevision;
        const target = fx.elements[Math.min(5, fx.elements.length - 1)];
        const turn1 = await runInProcessTurn(fx.dir, sessionId, [
          { tool: 'qea_apply_mutations', label: 'write-element', args: { mutations: [{ type: 'addElement', packageGuid: fx.packageGuid, diagramGuid: fx.diagram.guid, element: { name: 'Q1 订单服务', type: 'Application Component', description: 'Q1 草稿写入：订单服务，负责下单与订单状态流转。' } }] } },
        ]);
        const writtenElement = turn1.calls[0].payload && turn1.calls[0].payload.results && turn1.calls[0].payload.results[0].element;
        const turn1b = await runInProcessTurn(fx.dir, sessionId, [
          { tool: 'qea_apply_mutations', label: 'write-relationship', args: { mutations: [{ type: 'addRelationship', diagramGuid: fx.diagram.guid, relationship: { name: 'Q1 依赖', type: 'Association', sourceGuid: writtenElement.ea_guid, targetGuid: target.guid } }] } },
        ]);
        const writtenRelationship = turn1b.calls[0].payload && turn1b.calls[0].payload.results && turn1b.calls[0].payload.results[0].relationship;
        const r1 = turn1b.calls[0].payload && turn1b.calls[0].payload.draftRevision;
        const turn2 = await runProcessTurn(fx.dir, sessionId, [
          { tool: 'qea_read_changes', label: 'analyze-delta', args: { since: r0, includeLayout: false } },
        ]);
        const delta = turn2.calls[0].payload;
        const addedElement = findChange(delta && delta.changes, 'added', 'element', writtenElement.ea_guid);
        const addedRelationship = findChange(delta && delta.changes, 'added', 'relationship', writtenRelationship.ea_guid);
        const diagramUpdate = findChange(delta && delta.changes, 'updated', 'diagram', fx.diagram.guid);
        const membersDelta = diagramUpdate && diagramUpdate.changes && diagramUpdate.changes.members;
        const linksDelta = diagramUpdate && diagramUpdate.changes && diagramUpdate.changes.links;
        checks.check('write turn created the Q1 element', writtenElement && writtenElement.ea_guid && turn1.calls[0].ok, JSON.stringify(turn1.calls[0].status));
        checks.check('write turn created the Q1 relationship', writtenRelationship && writtenRelationship.ea_guid && turn1b.calls[0].ok, JSON.stringify(turn1b.calls[0].status));
        checks.check('new-process delta is exact for the written element', addedElement && addedElement.name === 'Q1 订单服务', JSON.stringify(addedElement && addedElement.name));
        checks.check('new-process delta carries the written description', addedElement && JSON.stringify(addedElement).includes('Q1 草稿写入'), 'description present');
        checks.check('new-process delta is exact for the written relationship', addedRelationship && addedRelationship.name === 'Q1 依赖', JSON.stringify(addedRelationship && addedRelationship.name));
        checks.check('diagram membership diff is compact added/removed with exact added member', Boolean(membersDelta && Array.isArray(membersDelta.added) && membersDelta.added.includes(writtenElement.ea_guid) && Array.isArray(membersDelta.removed) && membersDelta.removed.length === 0 && !('from' in membersDelta) && !('to' in membersDelta)), JSON.stringify(membersDelta));
        checks.check('diagram link diff is compact added/removed with exact added link', Boolean(linksDelta && Array.isArray(linksDelta.added) && linksDelta.added.includes(writtenRelationship.ea_guid) && Array.isArray(linksDelta.removed) && linksDelta.removed.length === 0 && !('from' in linksDelta) && !('to' in linksDelta)), JSON.stringify(linksDelta));
        checks.check('new-process delta reports sidecar baseline continuity', delta && delta.baselineKnown === true && delta.baselineSource === 'session-sidecar', JSON.stringify(delta && { baselineKnown: delta.baselineKnown, baselineSource: delta.baselineSource }));
        const turn3 = await runInProcessTurn(fx.dir, sessionId, [
          { tool: 'qea_read_changes', label: 'noop-read', args: { since: r1, includeLayout: false } },
        ]);
        checks.check('no-op turn after delta is tiny and unchanged', turn3.calls[0].payload && turn3.calls[0].payload.unchanged === true && turn3.calls[0].tokens < 250, JSON.stringify({ tokens: turn3.calls[0].tokens, unchanged: turn3.calls[0].payload && turn3.calls[0].payload.unchanged }));
        const comparison = await runInProcessTurn(fx.dir, sessionId, [
          { tool: 'qea_read_model', label: 'compare-index', args: { kind: 'package', guid: fx.packageGuid } },
          { tool: 'qea_read_model', label: 'compare-digest', args: { kind: 'package', detail: 'digest', budgetTokens: 2000 } },
        ]);
        const indexTokens = comparison.calls[0].tokens;
        const digestTokens = comparison.calls[1].tokens;
        const breakdown = tokenBreakdownByKind(delta);
        pushScenario({
          id: `write_then_analyze:${fx.tag}`, fixture: fx.tag,
          title: 'Q1 write then analyze in a fresh Paperclip process (task session baseline)',
          turns: [
            { label: 't0 baseline digest', ...compactTurn(turn0) },
            { label: 't1 write element', ...compactTurn(turn1) },
            { label: 't1b write relationship', ...compactTurn(turn1b) },
            { label: 't2 fresh-process analyze delta', ...compactTurn(turn2) },
            { label: 't3 fresh-process no-op read', ...compactTurn(turn3) },
          ],
          comparisons: {
            deltaTokens: turn2.calls[0].tokens,
            deltaByKind: breakdown,
            diagramSharePct: breakdown.diagram ? round1(breakdown.diagram / turn2.calls[0].tokens * 100) : null,
            indexTokens,
            digestTokens,
            deltaVsIndexSavingPct: indexTokens ? round1((1 - turn2.calls[0].tokens / indexTokens) * 100) : null,
            deltaVsDigestRatio: digestTokens ? round1(turn2.calls[0].tokens / digestTokens * 100) / 100 : null,
          },
          checks: checks.items,
        });
      } finally {
        fx.cleanup();
      }
    };

    const runMultiTurn = async () => {
      const fx = await createSyntheticFixture(quick ? 20 : 60, { prefix: 'qea-perf-multi-' });
      fixtures.push(fx);
      try {
        const checks = createChecks();
        const sessionId = `task-ARGMULTI-${fx.tag}`;
        const element0 = fx.elements[0];
        const element1 = fx.elements[1];
        const turn0 = await (quick ? runInProcessTurn : runProcessTurn)(fx.dir, sessionId, [
          { tool: 'qea_read_model', label: 'baseline-digest', args: { kind: 'package', detail: 'digest', budgetTokens: 2000 } },
        ]);
        const r0 = turn0.calls[0].payload.draftRevision;

        humanUpdateDescription(fx.file, element0.guid, 'multi-turn edited description 1');
        const turn1 = await runProcessTurn(fx.dir, sessionId, [
          { tool: 'qea_read_changes', label: 'turn1-delta', args: { since: r0, includeLayout: false } },
        ]);
        const delta1 = turn1.calls[0].payload;
        const change1 = findChange(delta1 && delta1.changes, 'updated', 'element', element0.guid);
        checks.check('turn1 detects human description edit exactly', change1 && change1.changes && change1.changes.description && change1.changes.description.from === element0.description && change1.changes.description.to === 'multi-turn edited description 1', JSON.stringify(change1 && change1.changes));
        checks.check('turn1 baseline survives process restart via sidecar', delta1 && delta1.baselineKnown === true && delta1.baselineSource === 'session-sidecar', JSON.stringify(delta1 && { baselineKnown: delta1.baselineKnown, baselineSource: delta1.baselineSource }));
        const r1 = delta1.draftRevision;

        const humanAdded = humanAddElementAndRelationship(fx.file, fx.diagram.guid, fx.packageGuid, element1.guid);
        const turn2 = await (quick ? runInProcessTurn : runProcessTurn)(fx.dir, sessionId, [
          { tool: 'qea_read_changes', label: 'turn2-delta', args: { since: r1, includeLayout: false } },
        ]);
        const delta2 = turn2.calls[0].payload;
        const addedEl = findChange(delta2 && delta2.changes, 'added', 'element', humanAdded.elementGuid);
        const addedRel = findChange(delta2 && delta2.changes, 'added', 'relationship', humanAdded.relationshipGuid);
        const diagramUpdate2 = findChange(delta2 && delta2.changes, 'updated', 'diagram', fx.diagram.guid);
        const membersDelta2 = diagramUpdate2 && diagramUpdate2.changes && diagramUpdate2.changes.members;
        const linksDelta2 = diagramUpdate2 && diagramUpdate2.changes && diagramUpdate2.changes.links;
        checks.check('turn2 detects human-added element', addedEl && addedEl.name === humanAdded.elementName, JSON.stringify(addedEl && addedEl.name));
        checks.check('turn2 detects human-added relationship', addedRel && addedRel.name === humanAdded.relationshipName, JSON.stringify(addedRel && addedRel.name));
        checks.check('turn2 diagram membership diff is compact and exact', Boolean(membersDelta2 && Array.isArray(membersDelta2.added) && membersDelta2.added.includes(humanAdded.elementGuid) && Array.isArray(membersDelta2.removed) && membersDelta2.removed.length === 0 && !('from' in membersDelta2) && !('to' in membersDelta2)), JSON.stringify(membersDelta2));
        checks.check('turn2 diagram link diff is compact and exact', Boolean(linksDelta2 && Array.isArray(linksDelta2.added) && linksDelta2.added.includes(humanAdded.relationshipGuid) && Array.isArray(linksDelta2.removed) && linksDelta2.removed.length === 0 && !('from' in linksDelta2) && !('to' in linksDelta2)), JSON.stringify(linksDelta2));
        const r2 = delta2.draftRevision;

        humanMoveElement(fx.file, fx.diagram.guid, element1.guid, 37);
        const turn3 = await (quick ? runInProcessTurn : runProcessTurn)(fx.dir, sessionId, [
          { tool: 'qea_read_changes', label: 'turn3-semantic-delta', args: { since: r2, includeLayout: false } },
        ]);
        const delta3 = turn3.calls[0].payload;
        checks.check('turn3 layout-only move isolates semantic delta', delta3 && delta3.semanticUnchanged === true && delta3.layoutChangesOmitted === 1 && changeCounts(delta3.changes).added + changeCounts(delta3.changes).updated + changeCounts(delta3.changes).removed === 0, JSON.stringify({ semanticUnchanged: delta3 && delta3.semanticUnchanged, omitted: delta3 && delta3.layoutChangesOmitted }));
        const turn3b = await runInProcessTurn(fx.dir, sessionId, [
          { tool: 'qea_read_changes', label: 'turn3-layout-delta', args: { since: r2, includeLayout: true } },
        ]);
        const delta3b = turn3b.calls[0].payload;
        checks.check('turn3 includeLayout:true still reports the exact move', layoutChangeCount(delta3b && delta3b.changes) === 1, JSON.stringify({ layoutChanges: layoutChangeCount(delta3b && delta3b.changes) }));
        const r3 = delta3.draftRevision;

        const stack = [];
        for (const element of fx.elements) {
          stack.push({ sql: 'UPDATE t_diagramobjects SET RectLeft=?, RectTop=? WHERE Object_ID=(SELECT Object_ID FROM t_object WHERE ea_guid=?)', params: [10, -10, element.guid] });
        }
        sqlRun(fx.file, stack);
        const relayoutResult = await runInProcessTurn(fx.dir, sessionId, [
          { tool: 'qea_apply_layout', label: 'turn4-relayout', args: { diagramGuid: fx.diagram.guid, mode: 'relayout' } },
        ]);
        const relayout = relayoutResult.calls[0].payload;
        const r4 = relayoutResult.calls[0].payload.draftRevision;
        checks.check('turn4 relayout write succeeds and stays lean', relayoutResult.calls[0].ok && relayout && relayout.layoutHealth && relayout.layoutHealth.overlapCount === 0, JSON.stringify(relayout && { moved: relayout.moved, overlap: relayout.layoutHealth && relayout.layoutHealth.overlapCount }));
        const turn4 = await (quick ? runInProcessTurn : runProcessTurn)(fx.dir, sessionId, [
          { tool: 'qea_read_changes', label: 'turn4-semantic-delta', args: { since: r3, includeLayout: false } },
        ]);
        const delta4 = turn4.calls[0].payload;
        checks.check('turn4 relayout produces no semantic delta', delta4 && delta4.semanticUnchanged === true && delta4.layoutChangesOmitted > 0, JSON.stringify({ semanticUnchanged: delta4 && delta4.semanticUnchanged, omitted: delta4 && delta4.layoutChangesOmitted }));
        const turn4b = await runInProcessTurn(fx.dir, sessionId, [
          { tool: 'qea_read_changes', label: 'turn4-layout-delta', args: { since: r3, includeLayout: true } },
        ]);
        const delta4b = turn4b.calls[0].payload;
        checks.check('turn4 layout delta contains every relayout change', layoutChangeCount(delta4b && delta4b.changes) === delta4.layoutChangesOmitted, JSON.stringify({ layoutChanges: layoutChangeCount(delta4b && delta4b.changes), omitted: delta4.layoutChangesOmitted }));
        const turn5 = await (quick ? runInProcessTurn : runProcessTurn)(fx.dir, sessionId, [
          { tool: 'qea_read_changes', label: 'turn5-noop', args: { since: r4, includeLayout: false } },
        ]);
        const delta5 = turn5.calls[0].payload;
        checks.check('turn5 no-op short-circuits by revision match', delta5 && delta5.unchanged === true && delta5.baselineSource === 'revision-match' && delta5.changes && delta5.changes.added.length === 0, JSON.stringify({ unchanged: delta5 && delta5.unchanged, source: delta5 && delta5.baselineSource }));

        const compare = await runInProcessTurn(fx.dir, sessionId, [
          { tool: 'qea_read_model', label: 'compare-index', args: { kind: 'package', guid: fx.packageGuid } },
          { tool: 'qea_read_model', label: 'compare-digest', args: { kind: 'package', detail: 'digest', budgetTokens: 2000 } },
        ]);
        const indexTokens = compare.calls[0].tokens;
        const digestTokens = compare.calls[1].tokens;
        const incrementalTurns = [turn1, turn2, turn3, turn4, turn5];
        const incrementalTokens = sum(incrementalTurns.map((turn) => sum(turn.calls.map((call) => call.tokens))));
        const naiveIndexTokens = indexTokens * incrementalTurns.length;
        const naiveDigestTokens = digestTokens * incrementalTurns.length;
        const breakdown2 = tokenBreakdownByKind(delta2);
        const sidecar = sidecarStats(fx);
        pushScenario({
          id: `multi_turn_incremental:${fx.tag}`, fixture: fx.tag,
          title: 'Multi-turn human-agent draft editing across Paperclip runs (fresh process every turn)',
          turns: [
            { label: 't0 baseline digest', ...compactTurn(turn0) },
            { label: 't1 semantic edit -> fresh delta', ...compactTurn(turn1) },
            { label: 't2 human add element+relationship -> delta', ...compactTurn(turn2) },
            { label: 't3 layout move -> semantic delta', ...compactTurn(turn3) },
            { label: 't3 alt includeLayout:true delta', ...compactTurn(turn3b) },
            { label: 't4 relayout write ack', ...compactTurn(relayoutResult) },
            { label: 't4 relayout -> semantic delta', ...compactTurn(turn4) },
            { label: 't4 alt includeLayout:true delta', ...compactTurn(turn4b) },
            { label: 't5 no-op short-circuit', ...compactTurn(turn5) },
          ],
          sidecar,
          comparisons: {
            incrementalTurnsTokens: incrementalTokens,
            naiveIndexEveryTurnTokens: naiveIndexTokens,
            naiveDigestEveryTurnTokens: naiveDigestTokens,
            indexTokens,
            digestTokens,
            savingVsIndexPct: naiveIndexTokens ? round1((1 - incrementalTokens / naiveIndexTokens) * 100) : null,
            savingVsDigestPct: naiveDigestTokens ? round1((1 - incrementalTokens / naiveDigestTokens) * 100) : null,
            turn2DeltaTokens: turn2.calls[0].tokens,
            turn2DeltaByKind: breakdown2,
            turn2DiagramSharePct: breakdown2.diagram ? round1(breakdown2.diagram / turn2.calls[0].tokens * 100) : null,
            relayoutFullDeltaTokens: turn4b.calls[0].tokens,
            relayoutSemanticDeltaTokens: turn4.calls[0].tokens,
            moveFullDeltaTokens: turn3b.calls[0].tokens,
            moveSemanticDeltaTokens: turn3.calls[0].tokens,
            relayoutMoved: relayout && relayout.moved,
          },
          checks: checks.items,
        });
      } finally {
        fx.cleanup();
      }
    };

    const runCursorRecovery = async () => {
      const fx = await createSyntheticFixture(quick ? 20 : 40, { prefix: 'qea-perf-recover-' });
      fixtures.push(fx);
      try {
        const checks = createChecks();
        const sessionA = `task-recover-A-${fx.tag}`;
        const sessionB = `task-recover-B-${fx.tag}`;
        const sessionC = `task-recover-C-${fx.tag}`;
        const sessionD = `task-recover-D-${fx.tag}`;
        const element = fx.elements[0];
        const turn0 = await runInProcessTurn(fx.dir, sessionA, [
          { tool: 'qea_read_model', label: 'baseline-digest', args: { kind: 'package', detail: 'digest', budgetTokens: 2000 } },
        ]);
        const r0 = turn0.calls[0].payload.draftRevision;
        humanUpdateDescription(fx.file, element.guid, 'recovery edited');
        const turn1 = await runProcessTurn(fx.dir, sessionA, [
          { tool: 'qea_read_changes', label: 'same-session-delta', args: { since: r0, includeLayout: false } },
        ]);
        const deltaA = turn1.calls[0].payload;
        checks.check('task-scoped session reloads baseline across process', deltaA && deltaA.baselineKnown === true && deltaA.baselineSource === 'session-sidecar' && findChange(deltaA.changes, 'updated', 'element', element.guid), JSON.stringify(deltaA && { known: deltaA.baselineKnown, source: deltaA.baselineSource }));
        const r1 = deltaA.draftRevision;
        const turnIsolated = await (quick ? runInProcessTurn : runProcessTurn)(fx.dir, sessionB, [
          { tool: 'qea_read_changes', label: 'other-session-delta', args: { since: r0, includeLayout: false } },
        ]);
        checks.check('different task session cannot read another session baseline', turnIsolated.calls[0].payload && turnIsolated.calls[0].payload.baselineKnown === false && turnIsolated.calls[0].payload.reset === true, JSON.stringify(turnIsolated.calls[0].payload && { known: turnIsolated.calls[0].payload.baselineKnown, reset: turnIsolated.calls[0].payload.reset }));
        const turnUnknown = await (quick ? runInProcessTurn : runProcessTurn)(fx.dir, sessionA, [
          { tool: 'qea_read_changes', label: 'unknown-since', args: { since: 'bogus-revision', includeLayout: false } },
        ]);
        const unknown = turnUnknown.calls[0].payload;
        checks.check('unknown baseline gives explicit reset hint (no full dump)', unknown && unknown.baselineKnown === false && unknown.changes === null && /detail="digest"/.test(unknown.hint || ''), JSON.stringify({ hint: Boolean(unknown && unknown.hint) }));
        const turnRevisionMatch = await (quick ? runInProcessTurn : runProcessTurn)(fx.dir, sessionC, [
          { tool: 'qea_read_changes', label: 'fresh-session-revision-match', args: { since: r1, includeLayout: false } },
        ]);
        checks.check('fresh session with current revision short-circuits without baseline', turnRevisionMatch.calls[0].payload && turnRevisionMatch.calls[0].payload.unchanged === true && turnRevisionMatch.calls[0].payload.baselineSource === 'revision-match', JSON.stringify(turnRevisionMatch.calls[0].payload && { unchanged: turnRevisionMatch.calls[0].payload.unchanged, source: turnRevisionMatch.calls[0].payload.baselineSource }));
        const turnRecovery = await (quick ? runInProcessTurn : runProcessTurn)(fx.dir, sessionD, [
          { tool: 'qea_read_changes', label: 'stale-delta', args: { since: 'missing-baseline', includeLayout: false } },
          { tool: 'qea_read_model', label: 'recovery-digest', args: { kind: 'package', detail: 'digest', budgetTokens: 2000 } },
        ]);
        const recoveryDigest = turnRecovery.calls[1].payload;
        checks.check('recovery turn follows hint with budgeted digest', turnRecovery.calls[0].payload && turnRecovery.calls[0].payload.baselineKnown === false && recoveryDigest && recoveryDigest.detail === 'digest' && recoveryDigest.summary.elements === fx.expected.elements, JSON.stringify(recoveryDigest && recoveryDigest.summary));
        const r2 = recoveryDigest.draftRevision;
        humanUpdateDescription(fx.file, element.guid, 'after recovery');
        const turnAfterRecovery = await runProcessTurn(fx.dir, sessionD, [
          { tool: 'qea_read_changes', label: 'post-recovery-delta', args: { since: r2, includeLayout: false } },
        ]);
        checks.check('recovery persists baseline for the next task turn', turnAfterRecovery.calls[0].payload && turnAfterRecovery.calls[0].payload.baselineKnown === true && turnAfterRecovery.calls[0].payload.baselineSource === 'session-sidecar' && findChange(turnAfterRecovery.calls[0].payload.changes, 'updated', 'element', element.guid), JSON.stringify(turnAfterRecovery.calls[0].payload && turnAfterRecovery.calls[0].payload.baselineSource));
        const sidecar = sidecarStats(fx);
        pushScenario({
          id: `cursor_recovery:${fx.tag}`, fixture: fx.tag,
          title: 'Cursor recovery, stale baseline, session isolation and task-scoped continuity',
          turns: [
            { label: 't0 digest', ...compactTurn(turn0) },
            { label: 't1 same-session delta (process)', ...compactTurn(turn1) },
            { label: 'isolated other-session delta', ...compactTurn(turnIsolated) },
            { label: 'unknown baseline delta (process)', ...compactTurn(turnUnknown) },
            { label: 'fresh session revision-match', ...compactTurn(turnRevisionMatch) },
            { label: 'recovery turn stale delta + digest', ...compactTurn(turnRecovery) },
            { label: 'post-recovery delta (process)', ...compactTurn(turnAfterRecovery) },
          ],
          sidecar,
          comparisons: {
            unknownBaselineTokens: turnUnknown.calls[0].tokens,
            revisionMatchTokens: turnRevisionMatch.calls[0].tokens,
            recoveryTurnTokens: sum(turnRecovery.calls.map((call) => call.tokens)),
          },
          checks: checks.items,
        });
      } finally {
        fx.cleanup();
      }
    };

    const runLocateReadReal = async () => {
      const fx = fixtures.find((item) => item.kind === 'real');
      if (!fx) return;
      const checks = createChecks();
      const sessionId = `task-locate-${fx.tag}`;
      const turn0 = await (quick ? runInProcessTurn : runProcessTurn)(fx.dir, sessionId, [
        { tool: 'qea_find', label: 'find-element', args: { query: fx.memberQuery, kind: 'element' } },
      ]);
      const findPayload = turn0.calls[0].payload;
      const matches = (findPayload && findPayload.matches) || [];
      const match = matches.find((entry) => entry.provenance === 'qea-working-model') || matches[0];
      checks.check('find resolves the real draft element', Boolean(match && match.ea_guid), JSON.stringify(matches.slice(0, 3).map((entry) => entry.name)));
      const db = new DatabaseSync(fx.file, { readOnly: true });
      const row = match ? db.prepare('SELECT Note FROM t_object WHERE ea_guid=?').get(match.ea_guid) : null;
      db.close();
      const turn1 = match ? await (quick ? runInProcessTurn : runProcessTurn)(fx.dir, sessionId, [
        { tool: 'qea_read_model', label: 'read-element', args: { kind: 'element', guid: match.ea_guid } },
      ]) : null;
      const element = turn1 && turn1.calls[0].payload && turn1.calls[0].payload.element;
      checks.check('element read returns exact real draft description', Boolean(element && row && element.description === (row.Note || '')), JSON.stringify(element && { descriptionChars: String(element.description || '').length }));
      const turn2 = await (quick ? runInProcessTurn : runProcessTurn)(fx.dir, sessionId, [
        { tool: 'qea_read_layout', label: 'layout-health', args: { diagramGuid: fx.diagram.guid, healthOnly: true } },
      ]);
      const health = turn2.calls[0].payload;
      checks.check('layout health available on the real draft', Boolean(health && health.layoutHealth), JSON.stringify(health && health.layoutHealth));
      const turns = [turn0, turn1, turn2].filter(Boolean);
      pushScenario({
        id: `locate_and_read_real:${fx.tag}`, fixture: fx.tag,
        title: 'Real draft: human asks about an element -> find -> read element -> layout health (fresh processes)',
        turns: turns.map((turn, index) => ({ label: `turn${index}`, ...compactTurn(turn) })),
        totals: { tokens: sum(turns.map((turn) => sum(turn.calls.map((call) => call.tokens)))), wallMs: round1(sum(turns.map((turn) => turn.wallMs))), calls: sum(turns.map((turn) => turn.calls.length)), processTurns: turns.length },
        comparisons: { findTokens: turn0.calls[0].tokens, elementTokens: turn1 ? turn1.calls[0].tokens : null, layoutHealthTokens: turn2.calls[0].tokens },
        checks: checks.items,
      });
    };

    const runDeltaScaling = async () => {
      const fx = await createSyntheticFixture(quick ? 20 : 200, { prefix: 'qea-perf-delta-scale-' });
      fixtures.push(fx);
      try {
        const checks = createChecks();
        const sessionId = `task-delta-scale-${fx.tag}`;
        const turn0 = await runInProcessTurn(fx.dir, sessionId, [
          { tool: 'qea_read_model', label: 'baseline-digest', args: { kind: 'package', detail: 'digest', budgetTokens: 2000 } },
        ]);
        const r0 = turn0.calls[0].payload.draftRevision;
        const target = fx.elements[Math.min(10, fx.elements.length - 1)];
        const turn1 = await runInProcessTurn(fx.dir, sessionId, [
          { tool: 'qea_apply_mutations', label: 'write-element', args: { mutations: [{ type: 'addElement', packageGuid: fx.packageGuid, diagramGuid: fx.diagram.guid, element: { name: 'Scale Add Node', type: 'Application Component', description: 'Delta scale test element' } }] } },
        ]);
        const element = turn1.calls[0].payload.results[0].element;
        const turn1b = await runInProcessTurn(fx.dir, sessionId, [
          { tool: 'qea_apply_mutations', label: 'write-relationship', args: { mutations: [{ type: 'addRelationship', diagramGuid: fx.diagram.guid, relationship: { name: 'Scale Add Link', type: 'Association', sourceGuid: element.ea_guid, targetGuid: target.guid } }] } },
        ]);
        const relationship = turn1b.calls[0].payload.results[0].relationship;
        const turn2 = await (quick ? runInProcessTurn : runProcessTurn)(fx.dir, sessionId, [
          { tool: 'qea_read_changes', label: 'fresh-delta', args: { since: r0, includeLayout: false } },
        ]);
        const delta = turn2.calls[0].payload;
        const addedElement = findChange(delta && delta.changes, 'added', 'element', element.ea_guid);
        const addedRelationship = findChange(delta && delta.changes, 'added', 'relationship', relationship.ea_guid);
        const diagramUpdate = findChange(delta && delta.changes, 'updated', 'diagram', fx.diagram.guid);
        const membersDelta = diagramUpdate && diagramUpdate.changes && diagramUpdate.changes.members;
        const linksDelta = diagramUpdate && diagramUpdate.changes && diagramUpdate.changes.links;
        checks.check('large-draft delta includes the added element and relationship', Boolean(addedElement && addedElement.name === 'Scale Add Node' && addedRelationship && addedRelationship.name === 'Scale Add Link'), JSON.stringify({ element: Boolean(addedElement), relationship: Boolean(addedRelationship) }));
        checks.check('large-draft diagram membership diff is compact added/removed', Boolean(membersDelta && Array.isArray(membersDelta.added) && membersDelta.added.includes(element.ea_guid) && Array.isArray(membersDelta.removed) && membersDelta.removed.length === 0 && !('from' in membersDelta) && !('to' in membersDelta)), JSON.stringify(membersDelta));
        checks.check('large-draft diagram link diff is compact added/removed', Boolean(linksDelta && Array.isArray(linksDelta.added) && linksDelta.added.includes(relationship.ea_guid) && Array.isArray(linksDelta.removed) && linksDelta.removed.length === 0 && !('from' in linksDelta) && !('to' in linksDelta)), JSON.stringify(linksDelta));
        const deltaSource = delta && delta.baselineSource;
        const deltaSourceOk = delta && delta.baselineKnown === true && (quick ? (deltaSource === 'memory' || deltaSource === 'session-sidecar') : deltaSource === 'session-sidecar');
        checks.check('large-draft delta uses a valid task-session baseline', deltaSourceOk, JSON.stringify(deltaSource));
        const noopTurn = await (quick ? runInProcessTurn : runProcessTurn)(fx.dir, sessionId, [
          { tool: 'qea_read_changes', label: 'noop-delta', args: { since: delta.draftRevision, includeLayout: false } },
        ]);
        checks.check('large-draft no-op read short-circuits unchanged', noopTurn.calls[0].payload && noopTurn.calls[0].payload.unchanged === true, JSON.stringify(noopTurn.calls[0].payload && noopTurn.calls[0].payload.unchanged));
        const semanticView = await (quick ? runInProcessTurn : runProcessTurn)(fx.dir, sessionId, [
          { tool: 'qea_read_model', label: 'diagram-semantic', args: { kind: 'diagram', guid: fx.diagram.guid } },
        ]);
        const diagramSemantic = semanticView.calls[0].payload;
        const reconstructedMembers = fx.diagramCounts.elements + (membersDelta && membersDelta.added ? membersDelta.added.length : 0) - (membersDelta && membersDelta.removed ? membersDelta.removed.length : 0);
        const reconstructedLinks = fx.diagramCounts.relationships + (linksDelta && linksDelta.added ? linksDelta.added.length : 0) - (linksDelta && linksDelta.removed ? linksDelta.removed.length : 0);
        checks.check('compact membership delta reconstructs the exact diagram membership', Boolean(diagramSemantic && diagramSemantic.diagram && diagramSemantic.diagram.elements.length === reconstructedMembers && diagramSemantic.diagram.relationships.length === reconstructedLinks), JSON.stringify({ reconstructedMembers, reconstructedLinks, semanticElements: diagramSemantic && diagramSemantic.diagram && diagramSemantic.diagram.elements.length }));
        const breakdown = tokenBreakdownByKind(delta);
        const deltaTokens = turn2.calls[0].tokens;
        const share = breakdown.diagram ? round1(breakdown.diagram / deltaTokens * 100) : null;
        if (share != null && share >= 40) {
          report.summary.findings.push({ id: 'diagram-membership-diff-bloat', detail: `${fx.tag}: a 2-item add produced a ${deltaTokens}-token delta of which diagram membership updates are ${breakdown.diagram} tokens (${share}%); diagram members/links diffs serialize full before/after arrays instead of added/removed entries` });
        } else if (share != null) {
          report.summary.findings.push({ id: 'diagram-membership-diff-compact', detail: `${fx.tag}: a 2-item add produced a ${deltaTokens}-token delta of which diagram membership updates are ${breakdown.diagram} tokens (${share}%); diagram members/links diffs serialize added/removed entries only` });
        }
        pushScenario({
          id: `delta_scaling:${fx.tag}`, fixture: fx.tag,
          title: 'Large-draft incremental delta after a small write (compact diagram membership diff)',
          turns: [{ label: 't0 baseline digest', ...compactTurn(turn0) }, { label: 't1 write element', ...compactTurn(turn1) }, { label: 't1b write relationship', ...compactTurn(turn1b) }, { label: 't2 fresh delta', ...compactTurn(turn2) }, { label: 't2b diagram semantic recall check', ...compactTurn(semanticView) }, { label: 't3 no-op delta', ...compactTurn(noopTurn) }],
          comparisons: { deltaTokens, deltaByKind: breakdown, diagramSharePct: share, diagramElements: fx.diagramCounts.elements, noopTokens: noopTurn.calls[0].tokens, noopDurationMs: round1(noopTurn.calls[0].durationMs), deltaDurationMs: round1(turn2.calls[0].durationMs) },
          sidecar: sidecarStats(fx),
          checks: checks.items,
        });
      } finally {
        fx.cleanup();
      }
    };

    const runServerOverhead = async () => {
      const targets = fixtures.filter((fx) => fx.kind === 'real' || fx.tag === 'syn-200' || fx.tag === 'syn-20' || fx.tag === 'syn-60');
      const seen = new Set();
      for (const fx of targets) {
        if (seen.has(fx.tag)) continue;
        seen.add(fx.tag);
        const checks = createChecks();
        const profile = await profileServerOverhead(fx);
        checks.check('schema bundle + EA mapping resolve and QEA read passes', profile.allOk === true, JSON.stringify(profile));
        const callOverhead = profile.avgBundleMs + profile.avgMdgMappingMs;
        const opMs = profile.avgDigestMs;
        if (callOverhead > 0) {
          report.summary.findings.push({ id: 'qea-per-call-schema-mdg-overhead', detail: `${fx.tag}: per QEA call pays ~${profile.avgBundleMs}ms bundle resolution + ~${profile.avgMdgMappingMs}ms EA MDG mapping before the QEA operation (~${profile.avgDigestMs}ms digest, ~${profile.avgFindMs}ms find); ${round1(callOverhead / Math.max(1, opMs) * 100)}% of the digest op; caching per workspace removes it for subsequent calls in the same process` });
        }
        pushScenario({
          id: `server_overhead:${fx.tag}`, fixture: fx.tag,
          title: `Per-call server overhead before the QEA operation (${fx.tag})`,
          profile,
          checks: checks.items,
        });
      }
    };

    const runLargeDraftAnalysis = async () => {
      const fx = fixtures.filter((item) => item.kind === 'synthetic' && item.size >= 60).sort((a, b) => b.size - a.size)[0];
      if (!fx) return;
      const checks = createChecks();
      const sessionId = `task-large-${fx.tag}`;
      const turn0 = await (quick ? runInProcessTurn : runProcessTurn)(fx.dir, sessionId, [
        { tool: 'qea_read_model', label: 'digest-2000', args: { kind: 'package', detail: 'digest', budgetTokens: 2000 } },
      ]);
      const digest = turn0.calls[0].payload;
      const topHub = digest && digest.hubs && digest.hubs[0];
      checks.check('large-draft digest includes top hub and bounded summary', digest && digest.summary.elements === fx.expected.elements && topHub && topHub.name, JSON.stringify(topHub && topHub.name));
      const turn1 = await (quick ? runInProcessTurn : runProcessTurn)(fx.dir, sessionId, [
        { tool: 'qea_find', label: 'find-top-hub', args: { query: topHub ? topHub.name : fx.elements[0].name, kind: 'element' } },
      ]);
      const find = turn1.calls[0].payload;
      const hubGuid = find && find.matches && find.matches.find((m) => m.provenance === 'qea-working-model') ? find.matches.find((m) => m.provenance === 'qea-working-model').ea_guid : (find && find.matches && find.matches[0] && find.matches[0].ea_guid);
      checks.check('top hub from digest resolves to an element', Boolean(hubGuid), JSON.stringify(find && find.matches && find.matches.length));
      const turn2 = hubGuid ? await (quick ? runInProcessTurn : runProcessTurn)(fx.dir, sessionId, [
        { tool: 'qea_read_model', label: 'read-hub-element', args: { kind: 'element', guid: hubGuid } },
      ]) : null;
      const hubElement = turn2 && turn2.calls[0].payload && turn2.calls[0].payload.element;
      checks.check('top hub element read returns full description', hubElement && String(hubElement.description || '').length > 10, JSON.stringify(hubElement && String(hubElement.description || '').length));
      const turn3 = await (quick ? runInProcessTurn : runProcessTurn)(fx.dir, sessionId, [
        { tool: 'qea_read_layout', label: 'layout-health', args: { diagramGuid: fx.diagram.guid, healthOnly: true } },
      ]);
      const health = turn3.calls[0].payload;
      checks.check('layout health check stays available on large draft', health && health.layoutHealth, JSON.stringify(health && health.layoutHealth));
      const turns = [turn0, turn1, turn2, turn3].filter(Boolean);
      const totalTokens = sum(turns.map((turn) => sum(turn.calls.map((call) => call.tokens))));
      const spectrum = spectrumByTag[fx.tag] || {};
      pushScenario({
        id: `large_draft_analysis:${fx.tag}`, fixture: fx.tag,
        title: `Human asks for an overview of a large draft: digest -> locate -> read -> layout health`,
        turns: turns.map((turn, index) => ({ label: `turn${index}`, ...compactTurn(turn) })),
        totals: { tokens: totalTokens, wallMs: round1(sum(turns.map((turn) => turn.wallMs))), calls: sum(turns.map((turn) => turn.calls.length)), processTurns: turns.length },
        comparisons: {
          digestTokens: turn0.calls[0].tokens,
          fullIndexTokens: spectrum.indexTokens || null,
          fullPackageTokens: spectrum.fullPackageTokens || null,
          fullLayoutTokens: spectrum.layoutFullTokens || null,
          digestVsFullIndexSavingPct: spectrum.indexTokens ? round1((1 - turn0.calls[0].tokens / spectrum.indexTokens) * 100) : null,
        },
        checks: checks.items,
      });
    };

    await runSpectrum();
    await runColdStart();
    await runCjkBudget();
    await runLocateReadReal();
    await runWriteThenAnalyze();
    await runMultiTurn();
    await runCursorRecovery();
    await runDeltaScaling();
    await runServerOverhead();
    await runLargeDraftAnalysis();

    for (const scenario of report.scenarios) {
      for (const check of scenario.checks || []) {
        if (check.passed) report.summary.checksPassed += 1;
        else {
          report.summary.checksFailed += 1;
          report.summary.failedChecks.push({ scenario: scenario.id, name: check.name, detail: check.detail });
        }
      }
    }
    const findings = new Map();
    for (const finding of report.summary.findings) {
      if (!findings.has(finding.id)) findings.set(finding.id, { id: finding.id, details: [] });
      findings.get(finding.id).details.push(finding.detail);
    }
    report.summary.findings = [...findings.values()];
    return report;
  } finally {
    for (const fx of fixtures) {
      try { fx.cleanup(); } catch { /* ignore */ }
    }
  }
}

function formatMarkdownTable(report) {
  const lines = [];
  lines.push(`# QEA Draft Performance Evaluation`);
  lines.push('');
  lines.push(`Generated: ${report.generatedAt}`);
  lines.push(`Fixed per-turn tool schema tokens (estimate): QEA tools=${report.fixedOverhead.qeaToolSchemaTokens} (${report.fixedOverhead.qeaTools} tools); all tools=${report.fixedOverhead.allToolSchemaTokens} (${report.fixedOverhead.allTools} tools)`);
  if (report.processBaselineMs != null) lines.push(`Process spawn+module-load baseline: ${report.processBaselineMs} ms`);
  lines.push('');
  lines.push('| Scenario | Tokens | Duration ms | Checks |');
  lines.push('|---|---:|---:|---|');
  for (const scenario of report.scenarios) {
    let tokens = null;
    let wall = null;
    if (scenario.totals) { tokens = scenario.totals.tokens; wall = scenario.totals.wallMs; }
    else if (scenario.turns) {
      tokens = sum(scenario.turns.map((turn) => turn.tokens || 0));
      wall = round1(sum(scenario.turns.map((turn) => turn.wallMs || 0)));
    } else if (scenario.calls) {
      tokens = sum(scenario.calls.map((call) => call.tokens || 0));
      wall = round1(sum(scenario.calls.map((call) => call.durationMs || 0)));
    }
    const passed = (scenario.checks || []).filter((check) => check.passed).length;
    const total = (scenario.checks || []).length;
    lines.push(`| ${scenario.id} | ${tokens == null ? '-' : tokens} | ${wall == null ? '-' : wall} | ${passed}/${total} |`);
  }
  lines.push('');
  lines.push(`Checks: ${report.summary.checksPassed} passed, ${report.summary.checksFailed} failed`);
  if (report.summary.failedChecks.length) {
    lines.push('');
    for (const failed of report.summary.failedChecks) lines.push(`- FAIL ${failed.scenario}: ${failed.name} — ${failed.detail}`);
  }
  if (report.summary.findings.length) {
    lines.push('');
    lines.push('Findings:');
    for (const finding of report.summary.findings) {
      lines.push(`- ${finding.id}: ${finding.details[0]}`);
      for (const extra of finding.details.slice(1)) lines.push(`  - ${extra}`);
    }
  }
  return lines.join('\n');
}

async function main() {
  const args = process.argv.slice(2);
  const options = {};
  let outPath = null;
  let markdownPath = null;
  let jsonOnly = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--quick') options.quick = true;
    else if (arg === '--skip-real') options.includeReal = false;
    else if (arg === '--json') jsonOnly = true;
    else if (arg === '--out') outPath = args[++i];
    else if (arg === '--markdown-out') markdownPath = args[++i];
    else if (arg === '--sizes') options.sizes = String(args[++i]).split(',').map((value) => Number(value)).filter((value) => value > 0);
    else if (arg === '--budgets') options.budgets = String(args[++i]).split(',').map((value) => Number(value)).filter((value) => value > 0);
    else if (arg === '--help' || arg === '-h') {
      process.stdout.write('Usage: node scripts/eval-qea-draft-perf.js [--quick] [--skip-real] [--sizes 60,200] [--budgets 200,400,800,2000,6000] [--out <json>] [--markdown-out <md>] [--json]\n');
      return;
    }
  }
  const report = await runDraftPerfEval(options);
  if (outPath) {
    fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
    fs.writeFileSync(path.resolve(outPath), JSON.stringify(report, null, 2) + '\n');
  }
  if (markdownPath) {
    fs.mkdirSync(path.dirname(path.resolve(markdownPath)), { recursive: true });
    fs.writeFileSync(path.resolve(markdownPath), formatMarkdownTable(report) + '\n');
  }
  if (jsonOnly) process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  else {
    process.stdout.write(formatMarkdownTable(report) + '\n');
    if (!markdownPath) process.stdout.write('\nTip: pass --out results/qea-draft-perf-report.json for full per-call metrics.\n');
  }
  if (report.summary.checksFailed > 0) process.exitCode = 1;
}

if (require.main === module) {
  main().catch((error) => {
    console.error((error && error.stack) || error);
    process.exit(1);
  });
}

module.exports = {
  runDraftPerfEval,
  toolSchemaOverhead,
  createRealFixture,
  createSyntheticFixture,
  estimateTokens,
  formatMarkdownTable,
};
