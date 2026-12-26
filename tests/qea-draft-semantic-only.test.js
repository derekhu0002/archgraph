'use strict';

// Acceptance suite for "QEA draft read/write is semantic-only (layout ignored)".
// External view: the draft MCP tools are exercised end-to-end on an isolated .qea
// working model; layout lives outside this contract and must never be read,
// computed, rewritten, or turned into a revision/change by the draft tool surface.
//
//   AT-qea-semantic-only-01 tool surface has no layout tools/fields; all draft reads are layout-free
//   AT-qea-semantic-only-02 pure layout edits leave draftRevision and the change feed unchanged
//   AT-qea-semantic-only-03 semantic writes preserve existing Rect*/Path byte-for-byte and insert neutral placeholders
//   AT-qea-semantic-only-04 diagram membership changes are reported as set deltas with no order tracking
//   AT-qea-semantic-only-05 canonical retrieval/tool surface stays untouched (diff guard + canonical EA geometry opt-in intact)

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');

const ROOT = path.resolve(__dirname, '..');
const TEMPLATE = path.join(ROOT, 'argo', 'defaults', 'EA-model-template.qea');
const { TOOLS, callTool } = require(path.join(ROOT, 'argo', 'scripts', 'systemarchitecture-mcp-server.js'));

const LAYOUT_KEYS = new Set(['geometry', 'routes', 'route', 'layout', 'layoutHealth', 'points', 'path']);
const CANONICAL_RETRIEVAL_PATHS = Object.freeze([
  'argo/scripts/graph-rag/defaultSemanticRetrieval.js',
  'argo/scripts/graph-rag/mutationEmbeddingVectorLifecycle.js',
  'argo/scripts/graph-rag/productionGraphRagRuntime.js',
  'argo/scripts/graph-rag/semantic-persistence',
  'argo/scripts/graph-rag/neo4jNativeRetrieval.js',
  'argo/scripts/graph-rag/semanticRecordText.js',
  'argo/scripts/graph-rag/liveEmbeddingProviderClient.js',
  'argo/scripts/graph-rag/liveEmbeddingProviderConfig.js',
  'argo/scripts/graph-rag/embeddingProviderProfile.js',
  'argo/scripts/graph-rag/hybridRetrieval.js',
  'argo/scripts/graph-rag/rerankRetrieval.js',
]);

function newGuid() {
  return '{' + crypto.randomUUID().toUpperCase() + '}';
}

function tmpWorkspace(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const file = path.join(dir, 'isolated.qea');
  fs.copyFileSync(TEMPLATE, file);
  const db = new DatabaseSync(file, { readOnly: true });
  const pkg = db.prepare('SELECT ea_guid FROM t_package WHERE Parent_ID=0 ORDER BY Package_ID LIMIT 1').get();
  db.close();
  return { dir, file, pkg };
}

function assertNoLayoutKeys(value, label) {
  const seen = [];
  const walk = (node) => {
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (!node || typeof node !== 'object') return;
    for (const [key, child] of Object.entries(node)) {
      if (LAYOUT_KEYS.has(key)) seen.push(key);
      walk(child);
    }
  };
  walk(value);
  assert.deepEqual(seen, [], `${label} must not expose layout fields: ${seen.join(',')}`);
}

async function seedSemanticDiagram(dir, pkg) {
  const diagram = (await callTool('qea_apply_mutations', {
    workspaceRoot: dir,
    mutations: [{ type: 'addDiagram', packageGuid: pkg.ea_guid, diagram: { name: 'Semantic Only Acceptance View' } }],
  })).results[0].diagram;
  const a = (await callTool('qea_apply_mutations', {
    workspaceRoot: dir,
    mutations: [{ type: 'addElement', packageGuid: pkg.ea_guid, diagramGuid: diagram.ea_guid, element: { name: 'Node A', type: 'Business Object', description: 'a' } }],
  })).results[0].element;
  const b = (await callTool('qea_apply_mutations', {
    workspaceRoot: dir,
    mutations: [{ type: 'addElement', packageGuid: pkg.ea_guid, diagramGuid: diagram.ea_guid, element: { name: 'Node B', type: 'Business Object', description: 'b' } }],
  })).results[0].element;
  const rel = (await callTool('qea_apply_mutations', {
    workspaceRoot: dir,
    mutations: [{ type: 'addRelationship', diagramGuid: diagram.ea_guid, relationship: { name: 'node link', type: 'Association', sourceGuid: a.ea_guid, targetGuid: b.ea_guid } }],
  })).results[0].relationship;
  return { diagram, a, b, rel };
}

test('AT-qea-semantic-only-01: tool surface has no layout tools/fields and every draft read is layout-free', async () => {
  // GIVEN the ARGO MCP tool surface
  const names = TOOLS.map((tool) => tool.name);
  const aggregate = TOOLS.map((tool) => JSON.stringify(tool)).join('\n');
  // THEN the dedicated layout tools are gone and their schema fields are gone
  assert.equal(names.includes('qea_read_layout'), false);
  assert.equal(names.includes('qea_apply_layout'), false);
  assert.equal(aggregate.includes('qea_read_layout'), false);
  assert.equal(aggregate.includes('qea_apply_layout'), false);
  assert.equal(aggregate.includes('setDiagramLayout'), false);
  assert.equal(aggregate.includes('layoutDiagram'), false);
  const applyTool = TOOLS.find((tool) => tool.name === 'qea_apply_mutations');
  const mutationProps = applyTool.inputSchema.properties.mutations.items.properties;
  for (const field of ['geometry', 'layout', 'mode']) {
    assert.equal(Object.hasOwn(mutationProps, field), false, `qea_apply_mutations schema must not accept ${field}`);
  }
  const readModel = TOOLS.find((tool) => tool.name === 'qea_read_model');
  assert.equal(Object.hasOwn(readModel.inputSchema.properties, 'includeEaGeometry'), false);
  assert.equal(Object.hasOwn(TOOLS.find((tool) => tool.name === 'qea_read_changes').inputSchema.properties, 'includeLayout'), false);

  // GIVEN a draft with geometry and routes stored in the .qea tables
  const { dir, file, pkg } = tmpWorkspace('qea-semantic-only-surface-');
  try {
    const seeded = await seedSemanticDiagram(dir, pkg);
    const db = new DatabaseSync(file);
    const diagramId = db.prepare('SELECT Diagram_ID FROM t_diagram WHERE ea_guid=?').get(seeded.diagram.ea_guid).Diagram_ID;
    db.prepare('UPDATE t_diagramobjects SET RectLeft=?,RectTop=?,RectRight=?,RectBottom=? WHERE Diagram_ID=? AND Object_ID=(SELECT Object_ID FROM t_object WHERE ea_guid=?)').run(10, 90, 170, 10, diagramId, seeded.a.ea_guid);
    db.prepare('UPDATE t_diagramlinks SET Path=?, Geometry=? WHERE DiagramID=? AND ConnectorID=(SELECT Connector_ID FROM t_connector WHERE ea_guid=?)').run('10:20;30:40', 'EDGE=2;', diagramId, seeded.rel.ea_guid);
    db.close();

    // WHEN every draft read form runs
    const reads = {
      element: await callTool('qea_read_model', { workspaceRoot: dir, kind: 'element', guid: seeded.a.ea_guid }),
      relationship: await callTool('qea_read_model', { workspaceRoot: dir, kind: 'relationship', guid: seeded.rel.ea_guid }),
      diagram: await callTool('qea_read_model', { workspaceRoot: dir, kind: 'diagram', guid: seeded.diagram.ea_guid }),
      diagramFull: await callTool('qea_read_model', { workspaceRoot: dir, kind: 'diagram', guid: seeded.diagram.ea_guid, detail: 'full' }),
      packageIndex: await callTool('qea_read_model', { workspaceRoot: dir, kind: 'package', guid: pkg.ea_guid }),
      packageFull: await callTool('qea_read_model', { workspaceRoot: dir, kind: 'package', guid: pkg.ea_guid, detail: 'full' }),
      packageDigest: await callTool('qea_read_model', { workspaceRoot: dir, kind: 'package', detail: 'digest', budgetTokens: 2000 }),
      find: await callTool('qea_find', { workspaceRoot: dir, query: 'Node' }),
      changes: await callTool('qea_read_changes', { workspaceRoot: dir, since: 'unknown-baseline' }),
      diagramContext: await callTool('qea_read_model', { workspaceRoot: dir, kind: 'diagram', guid: seeded.diagram.ea_guid, context: true, includeEaGeometry: true }),
      elementContext: await callTool('qea_read_model', { workspaceRoot: dir, kind: 'element', guid: seeded.a.ea_guid, context: true }),
    };
    // THEN all succeed and expose no geometry / routes / layout fields
    for (const [label, payload] of Object.entries(reads)) {
      assert.equal(payload.status, 'passed', `${label} read failed: ${JSON.stringify(payload).slice(0, 300)}`);
      assertNoLayoutKeys(payload, label);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('AT-qea-semantic-only-02: pure layout edits leave draftRevision and the change feed unchanged', async () => {
  const { dir, file, pkg } = tmpWorkspace('qea-semantic-only-revision-');
  try {
    const seeded = await seedSemanticDiagram(dir, pkg);
    const baseline = await callTool('qea_read_model', { workspaceRoot: dir, kind: 'package', guid: pkg.ea_guid });
    const revision = baseline.draftRevision;
    assert.ok(revision);

    // WHEN a human moves boxes, reroutes connectors and reorders diagram members directly in .qea
    const db = new DatabaseSync(file);
    const diagramId = db.prepare('SELECT Diagram_ID FROM t_diagram WHERE ea_guid=?').get(seeded.diagram.ea_guid).Diagram_ID;
    db.prepare('UPDATE t_diagramobjects SET RectLeft=?,RectTop=?,RectRight=?,RectBottom=?,Sequence=? WHERE Diagram_ID=? AND Object_ID=(SELECT Object_ID FROM t_object WHERE ea_guid=?)').run(400, 500, 700, 300, 77, diagramId, seeded.a.ea_guid);
    db.prepare('UPDATE t_diagramobjects SET Sequence=? WHERE Diagram_ID=? AND Object_ID=(SELECT Object_ID FROM t_object WHERE ea_guid=?)').run(1, diagramId, seeded.b.ea_guid);
    db.prepare('UPDATE t_diagramlinks SET Path=?, Geometry=? WHERE DiagramID=? AND ConnectorID=(SELECT Connector_ID FROM t_connector WHERE ea_guid=?)').run('55:66;77:88', 'EDGE=5;', diagramId, seeded.rel.ea_guid);
    db.close();

    // THEN draftRevision is identical across all reads and the change feed is unchanged
    const reread = await callTool('qea_read_model', { workspaceRoot: dir, kind: 'package', guid: pkg.ea_guid });
    assert.equal(reread.draftRevision, revision, 'pure layout edits must not change draftRevision');
    const changes = await callTool('qea_read_changes', { workspaceRoot: dir, since: revision });
    assert.equal(changes.draftRevision, revision);
    assert.equal(changes.unchanged, true);
    assert.equal(changes.baselineSource, 'revision-match');
    assert.deepEqual(changes.changes, { added: [], updated: [], removed: [] });
    assertNoLayoutKeys(changes, 'layout-only change feed');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('AT-qea-semantic-only-03: semantic writes preserve existing Rect*/Path byte-for-byte and insert neutral placeholders', async () => {
  const { dir, file, pkg } = tmpWorkspace('qea-semantic-only-writes-');
  try {
    const seeded = await seedSemanticDiagram(dir, pkg);
    const loose = (await callTool('qea_apply_mutations', {
      workspaceRoot: dir,
      mutations: [{ type: 'addElement', packageGuid: pkg.ea_guid, element: { name: 'Loose Node', type: 'Business Object' } }],
    })).results[0].element;
    const db = new DatabaseSync(file);
    const diagramId = db.prepare('SELECT Diagram_ID FROM t_diagram WHERE ea_guid=?').get(seeded.diagram.ea_guid).Diagram_ID;
    db.prepare('UPDATE t_diagramobjects SET RectLeft=?,RectTop=?,RectRight=?,RectBottom=? WHERE Diagram_ID=? AND Object_ID=(SELECT Object_ID FROM t_object WHERE ea_guid=?)').run(123, 456, 789, 101, diagramId, seeded.a.ea_guid);
    db.prepare('UPDATE t_diagramlinks SET Path=?, Geometry=? WHERE DiagramID=? AND ConnectorID=(SELECT Connector_ID FROM t_connector WHERE ea_guid=?)').run('11:22;33:44', 'EDGE=7;', diagramId, seeded.rel.ea_guid);
    db.close();

    const readRows = () => {
      const readDb = new DatabaseSync(file, { readOnly: true });
      const objects = readDb.prepare(
        'SELECT o.ea_guid AS guid, d.RectLeft AS left, d.RectTop AS top, d.RectRight AS right, d.RectBottom AS bottom, d.Sequence AS sequence FROM t_diagramobjects d JOIN t_object o ON o.Object_ID=d.Object_ID WHERE d.Diagram_ID=? ORDER BY o.ea_guid'
      ).all(diagramId);
      const links = readDb.prepare(
        'SELECT c.ea_guid AS guid, dl.Path AS path, dl.Geometry AS geometry, dl.Style AS style, dl.Hidden AS hidden FROM t_diagramlinks dl JOIN t_connector c ON c.Connector_ID=dl.ConnectorID WHERE dl.DiagramID=? ORDER BY c.ea_guid'
      ).all(diagramId);
      readDb.close();
      return { objects, links };
    };
    const before = JSON.stringify(readRows());

    // WHEN semantic writes change membership (new element in diagram, existing element re-added, relationship added/removed)
    const added = await callTool('qea_apply_mutations', {
      workspaceRoot: dir,
      mutations: [{ type: 'addElement', packageGuid: pkg.ea_guid, diagramGuid: seeded.diagram.ea_guid, geometry: { left: 1, top: 2, right: 3, bottom: 4 }, element: { name: 'Added Node', type: 'Business Object' } }],
    });
    const addedGuid = added.results[0].element.ea_guid;
    const reAdded = await callTool('qea_apply_mutations', {
      workspaceRoot: dir,
      mutations: [{ type: 'addExistingElementToDiagram', diagramGuid: seeded.diagram.ea_guid, guid: seeded.a.ea_guid, geometry: { left: 900, top: 900, right: 950, bottom: 800 } }],
    });
    assert.equal(reAdded.results[0].created, false);
    assert.equal(reAdded.results[0].updated, false);
    const looseAdded = await callTool('qea_apply_mutations', {
      workspaceRoot: dir,
      mutations: [{ type: 'addExistingElementToDiagram', diagramGuid: seeded.diagram.ea_guid, guid: loose.ea_guid, geometry: { left: 5, top: 6, right: 7, bottom: 8 } }],
    });
    assert.equal(looseAdded.results[0].created, true);
    const addedRel = (await callTool('qea_apply_mutations', {
      workspaceRoot: dir,
      mutations: [{ type: 'addRelationship', diagramGuid: seeded.diagram.ea_guid, relationship: { name: 'extra link', type: 'Association', sourceGuid: seeded.a.ea_guid, targetGuid: loose.ea_guid } }],
    })).results[0].relationship;
    await callTool('qea_apply_mutations', {
      workspaceRoot: dir,
      mutations: [{ type: 'removeExistingRelationshipFromDiagram', diagramGuid: seeded.diagram.ea_guid, guid: addedRel.ea_guid, acknowledgeLoss: true }],
    });

    // THEN every pre-existing object/link row is byte-identical and new member rows carry neutral placeholders
    const afterRows = readRows();
    const beforeParsed = JSON.parse(before);
    for (const row of beforeParsed.objects) {
      const afterRow = afterRows.objects.find((candidate) => candidate.guid === row.guid);
      assert.deepEqual({ ...afterRow }, row, `existing element row ${row.guid} must stay byte-identical`);
    }
    for (const link of beforeParsed.links) {
      const afterLink = afterRows.links.find((candidate) => candidate.guid === link.guid);
      assert.deepEqual({ ...afterLink }, link, `existing connector route ${link.guid} must stay byte-identical`);
    }
    for (const guid of [addedGuid, loose.ea_guid]) {
      const row = afterRows.objects.find((candidate) => candidate.guid === guid);
      assert.deepEqual(
        { left: row.left, top: row.top, right: row.right, bottom: row.bottom },
        { left: 0, top: 0, right: 0, bottom: 0 },
        `new member ${guid} must receive neutral placeholder geometry`,
      );
    }
    const finalDb = new DatabaseSync(file, { readOnly: true });
    const newLink = finalDb.prepare('SELECT Path, Geometry FROM t_diagramlinks WHERE ConnectorID=(SELECT Connector_ID FROM t_connector WHERE ea_guid=?)').get(addedRel.ea_guid);
    finalDb.close();
    assert.equal(newLink, undefined, 'removed relationship membership is gone');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('AT-qea-semantic-only-04: diagram membership changes are reported as set deltas without order', async () => {
  const { dir, file, pkg } = tmpWorkspace('qea-semantic-only-membership-');
  try {
    const seeded = await seedSemanticDiagram(dir, pkg);
    const baseline = await callTool('qea_read_model', { workspaceRoot: dir, kind: 'package', guid: pkg.ea_guid });
    const r0 = baseline.draftRevision;

    // WHEN a member is added directly to the diagram (semantic membership change)
    const addedGuid = newGuid();
    const addedRelGuid = newGuid();
    let db = new DatabaseSync(file);
    const diagramId = db.prepare('SELECT Diagram_ID FROM t_diagram WHERE ea_guid=?').get(seeded.diagram.ea_guid).Diagram_ID;
    const pkgId = db.prepare('SELECT Package_ID FROM t_package WHERE ea_guid=?').get(pkg.ea_guid).Package_ID;
    const newObjectId = Number(db.prepare('INSERT INTO t_object (Object_Type,Name,Alias,Note,Package_ID,Stereotype,Status,ea_guid) VALUES (?,?,?,?,?,?,?,?)')
      .run('Class', 'Human Member', '', '', pkgId, 'BusinessObject', 'Proposed', addedGuid).lastInsertRowid);
    const aObjectId = db.prepare('SELECT Object_ID FROM t_object WHERE ea_guid=?').get(seeded.a.ea_guid).Object_ID;
    db.prepare('INSERT INTO t_diagramobjects (Diagram_ID,Object_ID,RectLeft,RectTop,RectRight,RectBottom,Sequence) VALUES (?,?,?,?,?,?,?)')
      .run(diagramId, newObjectId, 440, 80, 600, 0, 50);
    const newConnId = Number(db.prepare('INSERT INTO t_connector (Name,Direction,Notes,Connector_Type,Stereotype,Start_Object_ID,End_Object_ID,SourceIsAggregate,DestIsAggregate,ea_guid) VALUES (?,?,?,?,?,?,?,?,?,?)')
      .run('human link', 'Source -> Destination', '', 'Association', 'Association', aObjectId, newObjectId, 0, 0, addedRelGuid).lastInsertRowid);
    db.prepare('INSERT INTO t_diagramlinks (DiagramID,ConnectorID,Geometry,Style,Hidden,Path) VALUES (?,?,?,?,0,?)')
      .run(diagramId, newConnId, '', '', '');
    db.close();

    // THEN the change feed reports exact set adds, no order key
    const delta1 = await callTool('qea_read_changes', { workspaceRoot: dir, since: r0 });
    const diagramChange1 = delta1.changes.updated.find((c) => c.kind === 'diagram' && c.ea_guid === seeded.diagram.ea_guid);
    assert.ok(diagramChange1);
    assert.deepEqual(diagramChange1.changes.members.added, [addedGuid]);
    assert.deepEqual(diagramChange1.changes.members.removed, []);
    assert.equal(Object.hasOwn(diagramChange1.changes.members, 'order'), false);
    assert.deepEqual(diagramChange1.changes.links.added, [addedRelGuid]);
    assert.equal(Object.hasOwn(diagramChange1.changes.links, 'order'), false);
    const r1 = delta1.draftRevision;

    // WHEN only the display Sequence changes
    db = new DatabaseSync(file);
    db.prepare('UPDATE t_diagramobjects SET Sequence=? WHERE Diagram_ID=? AND Object_ID=(SELECT Object_ID FROM t_object WHERE ea_guid=?)').run(999, diagramId, addedGuid);
    db.close();
    const delta2 = await callTool('qea_read_changes', { workspaceRoot: dir, since: r1 });
    assert.equal(delta2.draftRevision, r1, 'display order is not semantic');
    assert.equal(delta2.unchanged, true);

    // WHEN a member is removed
    db = new DatabaseSync(file);
    db.prepare('DELETE FROM t_diagramobjects WHERE Diagram_ID=? AND Object_ID=(SELECT Object_ID FROM t_object WHERE ea_guid=?)').run(diagramId, addedGuid);
    db.close();
    const delta3 = await callTool('qea_read_changes', { workspaceRoot: dir, since: r1 });
    const diagramChange3 = delta3.changes.updated.find((c) => c.kind === 'diagram' && c.ea_guid === seeded.diagram.ea_guid);
    assert.ok(diagramChange3);
    assert.deepEqual(diagramChange3.changes.members.removed, [addedGuid]);
    assert.equal(Object.hasOwn(diagramChange3.changes.members, 'order'), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('AT-qea-semantic-only-05: canonical retrieval files stay untouched and canonical EA geometry opt-in remains intact', () => {
  // GIVEN the canonical retrieval modules and the canonical/view-context tool surface
  const diff = execFileSync(
    'git',
    ['diff', '--ignore-cr-at-eol', '--name-only', '--', ...CANONICAL_RETRIEVAL_PATHS],
    { cwd: ROOT, encoding: 'utf8' },
  ).trim();
  // THEN canonical retrieval ownership is unchanged, and canonical geometry opt-in still exists
  assert.equal(diff, '', `canonical retrieval files must not be modified:\n${diff}`);
  const canonicalViewContext = TOOLS.find((tool) => tool.name === 'getArchitectureViewContext');
  assert.ok(canonicalViewContext.inputSchema.properties.includeEaGeometry, 'canonical getArchitectureViewContext keeps includeEaGeometry');
  const draftRead = TOOLS.find((tool) => tool.name === 'qea_read_model');
  assert.equal(Object.hasOwn(draftRead.inputSchema.properties, 'includeEaGeometry'), false, 'draft read_model must not expose EA geometry');
});
