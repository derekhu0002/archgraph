'use strict';

// QEA draft fast-interface acceptance suite.
// Scenario coverage (human <-> agent collaboration on a .qea draft):
//   S1  locate an object the human mentions (substring / alias / GUID / kind filter / ambiguous / missing)
//   S2  read objective semantics losslessly (element, relationship, diagram membership, package index/full)
//   S3  semantic-only tool surface: no layout tools, no layout schema fields, and no draft read exposes layout
//   S4  semantic writes ignore layout: removed layout mutations are rejected and existing geometry/routes stay byte-identical
//   S5  incremental semantic change feed: added element, updated description, removed relationship, unchanged draft,
//       unknown baseline, canonical projection excluded; pure layout edits never advance draftRevision
//   S6  fast limits: payload sizes are bounded and each call completes in well under a second on a 60-node draft
//   S7  budgeted first-scan digest: skeleton + diagnostics + hubs/types + diagram cards bounded by budgetTokens,
//       truncation flags, canonical projection excluded, invalid budget rejected
//   S8  layout-insensitive revision: pure layout edits keep draftRevision stable and return unchanged; unknown baseline
//       points to the budgeted digest first scan (session-only cursor)
//   S9  session-scoped baseline across processes: sidecar reload gives exact delta in a new process, session ids
//       stay isolated, since===revision short-circuits without a baseline, endSession clears memory + sidecar
//   S10 set-semantic diagram deltas: membership/link updates report added/removed only (never order),
//       never full before/after arrays, and the delta still reconstructs exact membership

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const ROOT = path.resolve(__dirname, '..');
const TEMPLATE = path.join(ROOT, 'argo', 'defaults', 'EA-model-template.qea');
const qea = require(path.join(ROOT, 'argo', 'scripts', 'qea-semantic-mcp.js'));
const { TOOLS, callTool } = require(path.join(ROOT, 'argo', 'scripts', 'systemarchitecture-mcp-server.js'));

function tmpWorkspace(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const file = path.join(dir, 'isolated.qea');
  fs.copyFileSync(TEMPLATE, file);
  const db = new DatabaseSync(file, { readOnly: true });
  const pkg = db.prepare('SELECT ea_guid FROM t_package WHERE Parent_ID=0 ORDER BY Package_ID LIMIT 1').get();
  db.close();
  return { dir, file, pkg };
}

function contentText(result) {
  return (result && result.content && result.content[0] && result.content[0].text) || '';
}
function sizeOf(result) {
  return contentText(result).length;
}
function assertCompact(result) {
  const text = contentText(result);
  assert.ok(text.length > 0, 'tool result must carry text content');
  assert.ok(!/\n\s{2,}"/.test(text), 'QEA tool payload must be compact JSON (no pretty-printing indentation)');
}
function newGuid() {
  return '{' + crypto.randomUUID().toUpperCase() + '}';
}
const LAYOUT_KEYS = new Set(['geometry', 'routes', 'route', 'layout', 'layoutHealth', 'points', 'path']);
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

test('S1 qea_find: resolves human names/aliases/GUIDs fast with minimal identity payloads', async () => {
  const { dir } = tmpWorkspace('qea-fast-find-');
  try {
    const diagram = (await callTool('qea_apply_mutations', {
      workspaceRoot: dir,
      mutations: [{ type: 'addDiagram', packageGuid: (await pkgGuid(dir)), diagram: { name: 'Draft Discussion View' } }],
    })).results[0].diagram;
    const provider = (await callTool('qea_apply_mutations', {
      workspaceRoot: dir,
      mutations: [{ type: 'addElement', packageGuid: await pkgGuid(dir), diagramGuid: diagram.ea_guid, element: { name: 'ArchGraph MCP Provider', type: 'Application Component', alias: 'AGP', description: 'provider component' } }],
    })).results[0].element;
    const graph = (await callTool('qea_apply_mutations', {
      workspaceRoot: dir,
      mutations: [{ type: 'addElement', packageGuid: await pkgGuid(dir), diagramGuid: diagram.ea_guid, element: { name: '项目意图图谱（canonical + 投影）', type: 'Data Object' } }],
    })).results[0].element;
    const rel = (await callTool('qea_apply_mutations', {
      workspaceRoot: dir,
      mutations: [{ type: 'addRelationship', diagramGuid: diagram.ea_guid, relationship: { name: '提供 ARGO MCP 接口', type: 'Access', sourceGuid: provider.ea_guid, targetGuid: graph.ea_guid } }],
    })).results[0].relationship;

    // WHEN the human says "provide", the agent resolves it in one fast call
    const bySubstring = await callTool('qea_find', { workspaceRoot: dir, query: 'provide' });
    assert.equal(bySubstring.status, 'passed');
    assert.ok(bySubstring.matches.some((m) => m.kind === 'element' && m.ea_guid === provider.ea_guid && m.name === 'ArchGraph MCP Provider'));
    assert.equal(bySubstring.matches[0].description, undefined, 'find returns identity, not full semantics');
    assert.ok(sizeOf(bySubstring) < 1024, `find payload stays tiny (got ${sizeOf(bySubstring)})`);
    assertCompact(bySubstring);

    const caseInsensitive = await callTool('qea_find', { workspaceRoot: dir, query: 'PROVIDE' });
    assert.ok(caseInsensitive.matches.some((m) => m.ea_guid === provider.ea_guid));

    const byAlias = await callTool('qea_find', { workspaceRoot: dir, query: 'agp' });
    assert.ok(byAlias.matches.some((m) => m.ea_guid === provider.ea_guid), 'alias matches');

    const byGuid = await callTool('qea_find', { workspaceRoot: dir, query: provider.ea_guid });
    assert.equal(byGuid.matches[0].ea_guid, provider.ea_guid, 'exact GUID matches first');

    const relMatch = await callTool('qea_find', { workspaceRoot: dir, query: 'ARGO', kind: 'relationship' });
    assert.equal(relMatch.matches.length, 1);
    assert.equal(relMatch.matches[0].ea_guid, rel.ea_guid);
    assert.equal(relMatch.matches[0].source.ea_guid, provider.ea_guid);
    assert.equal(relMatch.matches[0].target.ea_guid, graph.ea_guid);

    const diagramMatch = await callTool('qea_find', { workspaceRoot: dir, query: 'discussion', kind: 'diagram' });
    assert.equal(diagramMatch.matches.length, 1);
    assert.equal(diagramMatch.matches[0].elementCount, 2);
    assert.equal(diagramMatch.matches[0].relationshipCount, 1);

    const elementKindFilter = await callTool('qea_find', { workspaceRoot: dir, query: 'ARGO', kind: 'element' });
    assert.equal(elementKindFilter.total, 0, 'kind filter excludes relationship matches');

    // ambiguous names + limit
    await callTool('qea_apply_mutations', { workspaceRoot: dir, mutations: [
      { type: 'addElement', packageGuid: await pkgGuid(dir), element: { name: 'Shared Name One', type: 'Business Object' } },
      { type: 'addElement', packageGuid: await pkgGuid(dir), element: { name: 'Shared Name Two', type: 'Business Object' } },
    ] });
    const ambiguous = await callTool('qea_find', { workspaceRoot: dir, query: 'Shared Name', limit: 1 });
    assert.ok(ambiguous.total >= 2);
    assert.equal(ambiguous.matches.length, 1);
    assert.equal(ambiguous.truncated, true);

    const missing = await callTool('qea_find', { workspaceRoot: dir, query: 'zzzz-no-such-object' });
    assert.equal(missing.status, 'passed');
    assert.equal(missing.total, 0);
    assert.deepEqual(missing.matches, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function pkgGuid(dir) {
  const db = new DatabaseSync(path.join(dir, 'isolated.qea'), { readOnly: true });
  const pkg = db.prepare('SELECT ea_guid FROM t_package WHERE Parent_ID=0 ORDER BY Package_ID LIMIT 1').get();
  db.close();
  return pkg.ea_guid;
}

test('S2 semantic reads stay lossless and never expose layout', async () => {
  const { dir, file, pkg } = tmpWorkspace('qea-fast-semantic-');
  try {
    const diagram = (await callTool('qea_apply_mutations', {
      workspaceRoot: dir,
      mutations: [{ type: 'addDiagram', packageGuid: pkg.ea_guid, diagram: { name: 'Semantic Split View' } }],
    })).results[0].diagram;
    const alpha = (await callTool('qea_apply_mutations', {
      workspaceRoot: dir,
      mutations: [{ type: 'addElement', packageGuid: pkg.ea_guid, diagramGuid: diagram.ea_guid, element: { name: 'Service Alpha', type: 'Business Service', description: 'semantic description', alias: 'SA' } }],
    })).results[0].element;
    const beta = (await callTool('qea_apply_mutations', {
      workspaceRoot: dir,
      mutations: [{ type: 'addElement', packageGuid: pkg.ea_guid, diagramGuid: diagram.ea_guid, element: { name: 'Service Beta', type: 'Business Service' } }],
    })).results[0].element;
    const rel = (await callTool('qea_apply_mutations', {
      workspaceRoot: dir,
      mutations: [{ type: 'addRelationship', diagramGuid: diagram.ea_guid, relationship: { name: 'calls', type: 'Association', description: 'rel description', sourceGuid: alpha.ea_guid, targetGuid: beta.ea_guid } }],
    })).results[0].relationship;

    const db = new DatabaseSync(file);
    const alphaId = db.prepare('SELECT Object_ID FROM t_object WHERE ea_guid=?').get(alpha.ea_guid).Object_ID;
    db.prepare('INSERT INTO t_attribute (Object_ID,Name,Scope,Type,"Default",Notes,Pos,ea_guid) VALUES (?,?,?,?,?,?,?,?)').run(alphaId, 'owner', 'Public', 'String', 'operations', 'responsible team', 1, '{TEST-ATTR-GUID}');
    db.prepare("INSERT INTO t_objectproperties (Object_ID, Property, Value, Notes) VALUES (?, 'kind', 'service', 'tagged')").run(alphaId);
    db.close();

    // element read keeps every semantic field
    const element = await callTool('qea_read_model', { workspaceRoot: dir, kind: 'element', guid: alpha.ea_guid });
    assert.equal(element.status, 'passed');
    assert.ok(element.draftRevision);
    assert.equal(element.element.name, 'Service Alpha');
    assert.equal(element.element.description, 'semantic description');
    assert.equal(element.element.alias, 'SA');
    assert.equal(element.element.attributes[0].name, 'owner');
    assert.equal(element.element.taggedValues.find((t) => t.name === 'kind').value, 'service');
    assert.equal(element.element.provenance, 'qea-working-model');
    assert.ok(sizeOf(element) < 2048, `single element semantic read is small (got ${sizeOf(element)})`);
    assertCompact(element);

    const relationship = await callTool('qea_read_model', { workspaceRoot: dir, kind: 'relationship', guid: rel.ea_guid });
    assert.equal(relationship.relationship.description, 'rel description');
    assert.equal(relationship.relationship.source.ea_guid, alpha.ea_guid);
    assert.equal(relationship.relationship.target.ea_guid, beta.ea_guid);
    assert.equal(relationship.relationship.type, 'Association');

    // diagram semantic read: member/relationship semantics present, layout absent
    const semanticDiagram = await callTool('qea_read_model', { workspaceRoot: dir, kind: 'diagram', guid: diagram.ea_guid });
    const sd = semanticDiagram.diagram;
    assert.equal(sd.elements.find((e) => e.ea_guid === alpha.ea_guid).description, 'semantic description');
    assert.equal(sd.relationships.find((r) => r.ea_guid === rel.ea_guid).description, 'rel description');
    assertNoLayoutKeys(semanticDiagram, 'diagram read');

    // detail:'full' keeps the complete semantic shape and still exposes no layout
    const fullDiagram = await callTool('qea_read_model', { workspaceRoot: dir, kind: 'diagram', guid: diagram.ea_guid, detail: 'full' });
    assert.equal(fullDiagram.diagram.elements.find((e) => e.ea_guid === alpha.ea_guid).description, 'semantic description');
    assert.equal(fullDiagram.diagram.relationships.find((r) => r.ea_guid === rel.ea_guid).description, 'rel description');
    assertNoLayoutKeys(fullDiagram, 'detail full diagram read');

    // package read is an index by default (no embedded diagram contents, no per-object semantics bloat)
    const pkgIndex = await callTool('qea_read_model', { workspaceRoot: dir, kind: 'package', guid: pkg.ea_guid });
    assert.equal(pkgIndex.detail, 'index');
    const indexElement = pkgIndex.elements.find((e) => e.ea_guid === alpha.ea_guid);
    assert.equal(indexElement.name, 'Service Alpha');
    assert.equal(indexElement.description, undefined);
    assert.equal(indexElement.attributes, undefined);
    const indexRel = pkgIndex.relationships.find((r) => r.ea_guid === rel.ea_guid);
    assert.equal(indexRel.description, undefined);
    assert.equal(indexRel.source.ea_guid, alpha.ea_guid);
    const indexDiagram = pkgIndex.diagrams.find((d) => d.ea_guid === diagram.ea_guid);
    assert.equal(indexDiagram.elementCount, 2);
    assert.equal(indexDiagram.relationshipCount, 1);
    assert.equal(indexDiagram.elements, undefined, 'package index must not embed full diagram contents');
    assert.ok(sizeOf(pkgIndex) < 6000, `package index is compact (got ${sizeOf(pkgIndex)})`);

    const pkgFull = await callTool('qea_read_model', { workspaceRoot: dir, kind: 'package', guid: pkg.ea_guid, detail: 'full' });
    assert.equal(pkgFull.detail, 'full');
    assert.equal(pkgFull.elements.find((e) => e.ea_guid === alpha.ea_guid).description, 'semantic description');
    assert.ok(pkgFull.diagrams.find((d) => d.ea_guid === diagram.ea_guid).elements);

    // human edits a description -> the next targeted read returns it immediately and exactly
    await callTool('qea_apply_mutations', {
      workspaceRoot: dir,
      mutations: [{ type: 'updateElement', guid: alpha.ea_guid, patch: { description: 'semantic description updated by human' } }],
    });
    const afterEdit = await callTool('qea_read_model', { workspaceRoot: dir, kind: 'element', name: 'Service Alpha' });
    assert.equal(afterEdit.element.description, 'semantic description updated by human');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('S3 semantic-only surface: no layout tools/schema fields and no draft read exposes layout', async () => {
  const { dir, file, pkg } = tmpWorkspace('qea-fast-semantic-only-');
  try {
    const names = TOOLS.map((tool) => tool.name);
    assert.equal(names.includes('qea_read_layout'), false, 'qea_read_layout must be removed from the tool surface');
    assert.equal(names.includes('qea_apply_layout'), false, 'qea_apply_layout must be removed from the tool surface');
    const applyTool = TOOLS.find((tool) => tool.name === 'qea_apply_mutations');
    const mutationProps = applyTool.inputSchema.properties.mutations.items.properties;
    assert.equal(mutationProps.type.enum.includes('setDiagramLayout'), false);
    assert.equal(mutationProps.type.enum.includes('layoutDiagram'), false);
    assert.equal(Object.hasOwn(mutationProps, 'geometry'), false, 'mutation schema must not accept geometry');
    assert.equal(Object.hasOwn(mutationProps, 'mode'), false, 'mutation schema must not accept mode');
    assert.equal(Object.hasOwn(mutationProps, 'layout'), false, 'mutation schema must not accept layout');
    assert.doesNotMatch(applyTool.description, /\bsetDiagramLayout\b|\blayoutDiagram\b|\bgeometry\b|\blayout\b|\bmode\b/i, 'qea_apply_mutations description must describe semantic mutations only');
    const readModel = TOOLS.find((tool) => tool.name === 'qea_read_model');
    assert.equal(Object.hasOwn(readModel.inputSchema.properties, 'includeEaGeometry'), false);
    assert.equal(Object.hasOwn(TOOLS.find((tool) => tool.name === 'qea_read_changes').inputSchema.properties, 'includeLayout'), false);
    for (const name of ['qea_read_model', 'qea_find', 'qea_read_changes', 'qea_semantic_search']) {
      const description = TOOLS.find((tool) => tool.name === name).description;
      assert.equal(description.includes('qea_read_layout'), false, `${name} must not point at qea_read_layout`);
      assert.equal(description.includes('qea_apply_layout'), false, `${name} must not point at qea_apply_layout`);
      assert.equal(/layout/i.test(description), false, `${name} description must not mention layout`);
    }

    const diagram = (await callTool('qea_apply_mutations', {
      workspaceRoot: dir,
      mutations: [{ type: 'addDiagram', packageGuid: pkg.ea_guid, diagram: { name: 'Semantic Only View' } }],
    })).results[0].diagram;
    const a = (await callTool('qea_apply_mutations', {
      workspaceRoot: dir,
      mutations: [{ type: 'addElement', packageGuid: pkg.ea_guid, diagramGuid: diagram.ea_guid, element: { name: 'Semantic A', type: 'Business Object', description: 'a' } }],
    })).results[0].element;
    const b = (await callTool('qea_apply_mutations', {
      workspaceRoot: dir,
      mutations: [{ type: 'addElement', packageGuid: pkg.ea_guid, diagramGuid: diagram.ea_guid, element: { name: 'Semantic B', type: 'Business Object' } }],
    })).results[0].element;
    const rel = (await callTool('qea_apply_mutations', {
      workspaceRoot: dir,
      mutations: [{ type: 'addRelationship', diagramGuid: diagram.ea_guid, relationship: { name: 'semantic link', type: 'Association', sourceGuid: a.ea_guid, targetGuid: b.ea_guid } }],
    })).results[0].relationship;
    const db = new DatabaseSync(file);
    db.prepare('UPDATE t_diagramobjects SET RectLeft=?, RectTop=?, RectRight=?, RectBottom=? WHERE Object_ID=(SELECT Object_ID FROM t_object WHERE ea_guid=?)').run(10, 90, 170, 10, a.ea_guid);
    db.prepare('UPDATE t_diagramlinks SET Path=?, Geometry=? WHERE ConnectorID=(SELECT Connector_ID FROM t_connector WHERE ea_guid=?)').run('10:20;30:40', 'EDGE=2;', rel.ea_guid);
    db.close();

    const reads = {
      element: await callTool('qea_read_model', { workspaceRoot: dir, kind: 'element', guid: a.ea_guid }),
      relationship: await callTool('qea_read_model', { workspaceRoot: dir, kind: 'relationship', guid: rel.ea_guid }),
      diagram: await callTool('qea_read_model', { workspaceRoot: dir, kind: 'diagram', guid: diagram.ea_guid }),
      diagramFull: await callTool('qea_read_model', { workspaceRoot: dir, kind: 'diagram', guid: diagram.ea_guid, detail: 'full' }),
      packageIndex: await callTool('qea_read_model', { workspaceRoot: dir, kind: 'package', guid: pkg.ea_guid }),
      packageFull: await callTool('qea_read_model', { workspaceRoot: dir, kind: 'package', guid: pkg.ea_guid, detail: 'full' }),
      packageDigest: await callTool('qea_read_model', { workspaceRoot: dir, kind: 'package', detail: 'digest', budgetTokens: 2000 }),
      find: await callTool('qea_find', { workspaceRoot: dir, query: 'Semantic' }),
      changes: await callTool('qea_read_changes', { workspaceRoot: dir, since: 'no-such-revision' }),
    };
    for (const [label, payload] of Object.entries(reads)) {
      assert.equal(payload.status, 'passed', `${label} read failed`);
      assertNoLayoutKeys(payload, label);
    }
    const diagramContext = await callTool('qea_read_model', {
      workspaceRoot: dir, kind: 'diagram', guid: diagram.ea_guid, context: true, includeEaGeometry: true,
    });
    assert.equal(diagramContext.status, 'passed');
    assertNoLayoutKeys(diagramContext, 'diagram context read');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('S4 semantic writes ignore layout: removed layout mutations rejected, existing Rect*/Path byte-identical, new members neutral', async () => {
  const { dir, file, pkg } = tmpWorkspace('qea-fast-semantic-writes-');
  try {
    const diagram = (await callTool('qea_apply_mutations', {
      workspaceRoot: dir,
      mutations: [{ type: 'addDiagram', packageGuid: pkg.ea_guid, diagram: { name: 'Layout Ignore View' } }],
    })).results[0].diagram;
    const a = (await callTool('qea_apply_mutations', {
      workspaceRoot: dir,
      mutations: [{ type: 'addElement', packageGuid: pkg.ea_guid, diagramGuid: diagram.ea_guid, element: { name: 'Keep A', type: 'Business Object' } }],
    })).results[0].element;
    const b = (await callTool('qea_apply_mutations', {
      workspaceRoot: dir,
      mutations: [{ type: 'addElement', packageGuid: pkg.ea_guid, diagramGuid: diagram.ea_guid, element: { name: 'Keep B', type: 'Business Object' } }],
    })).results[0].element;
    const loose = (await callTool('qea_apply_mutations', {
      workspaceRoot: dir,
      mutations: [{ type: 'addElement', packageGuid: pkg.ea_guid, element: { name: 'Loose C', type: 'Business Object' } }],
    })).results[0].element;
    const rel = (await callTool('qea_apply_mutations', {
      workspaceRoot: dir,
      mutations: [{ type: 'addRelationship', diagramGuid: diagram.ea_guid, relationship: { name: 'kept link', type: 'Association', sourceGuid: a.ea_guid, targetGuid: b.ea_guid } }],
    })).results[0].relationship;

    let db = new DatabaseSync(file);
    const diagramId = db.prepare('SELECT Diagram_ID FROM t_diagram WHERE ea_guid=?').get(diagram.ea_guid).Diagram_ID;
    db.prepare('UPDATE t_diagramobjects SET RectLeft=?,RectTop=?,RectRight=?,RectBottom=? WHERE Diagram_ID=? AND Object_ID=(SELECT Object_ID FROM t_object WHERE ea_guid=?)').run(123, 456, 789, 101, diagramId, a.ea_guid);
    db.prepare('UPDATE t_diagramlinks SET Path=?, Geometry=? WHERE DiagramID=? AND ConnectorID=(SELECT Connector_ID FROM t_connector WHERE ea_guid=?)').run('11:22;33:44', 'EDGE=7;', diagramId, rel.ea_guid);

    const snapshot = () => {
      const readDb = new DatabaseSync(file, { readOnly: true });
      const objects = readDb.prepare(
        'SELECT o.ea_guid AS guid, d.RectLeft AS l, d.RectTop AS t, d.RectRight AS r, d.RectBottom AS b FROM t_diagramobjects d JOIN t_object o ON o.Object_ID=d.Object_ID WHERE d.Diagram_ID=? ORDER BY o.ea_guid'
      ).all(diagramId);
      const links = readDb.prepare(
        'SELECT c.ea_guid AS guid, dl.Path AS path, dl.Geometry AS geometry FROM t_diagramlinks dl JOIN t_connector c ON c.Connector_ID=dl.ConnectorID WHERE dl.DiagramID=? ORDER BY c.ea_guid'
      ).all(diagramId);
      readDb.close();
      return { objects, links };
    };
    const before = snapshot();
    assert.equal(before.objects.find((o) => o.guid === a.ea_guid).l, 123);
    assert.equal(before.links.find((l) => l.guid === rel.ea_guid).path, '11:22;33:44');
    assert.equal(before.links.find((l) => l.guid === rel.ea_guid).geometry, 'EDGE=7;');
    db.close();

    // addElement with diagramGuid + geometry payload: geometry is ignored, existing rows untouched, new row neutral
    const added = await callTool('qea_apply_mutations', {
      workspaceRoot: dir,
      mutations: [{ type: 'addElement', packageGuid: pkg.ea_guid, diagramGuid: diagram.ea_guid, geometry: { left: 1, top: 2, right: 3, bottom: 4 }, element: { name: 'Added D', type: 'Business Object' } }],
    });
    assert.equal(added.status, 'passed');
    assertNoLayoutKeys(added, 'addElement response');
    const addedGuid = added.results[0].element.ea_guid;
    const afterAdd = snapshot();
    assert.deepEqual(afterAdd.objects.filter((o) => o.guid !== addedGuid), before.objects, 'existing element rects stay byte-identical');
    assert.deepEqual(afterAdd.links, before.links, 'existing connector routes stay byte-identical');
    const newRow = afterAdd.objects.find((o) => o.guid === addedGuid);
    assert.deepEqual({ l: newRow.l, t: newRow.t, r: newRow.r, b: newRow.b }, { l: 0, t: 0, r: 0, b: 0 }, 'new member gets neutral placeholder geometry');

    // addExistingElementToDiagram (new + repeat) never rewrites existing rects
    const existingAdded = await callTool('qea_apply_mutations', {
      workspaceRoot: dir,
      mutations: [{ type: 'addExistingElementToDiagram', diagramGuid: diagram.ea_guid, guid: loose.ea_guid, geometry: { left: 5, top: 6, right: 7, bottom: 8 } }],
    });
    assert.equal(existingAdded.results[0].created, true);
    assertNoLayoutKeys(existingAdded, 'addExistingElementToDiagram response');
    const repeat = await callTool('qea_apply_mutations', {
      workspaceRoot: dir,
      mutations: [{ type: 'addExistingElementToDiagram', diagramGuid: diagram.ea_guid, guid: a.ea_guid, geometry: { left: 900, top: 900, right: 950, bottom: 800 } }],
    });
    assert.equal(repeat.results[0].created, false, 'already-member add is a semantic no-op');
    assert.equal(repeat.results[0].updated, false);
    const afterExisting = snapshot();
    assert.deepEqual(afterExisting.objects.find((o) => o.guid === a.ea_guid), before.objects.find((o) => o.guid === a.ea_guid), 're-adding an existing member must not move it');
    const looseRow = afterExisting.objects.find((o) => o.guid === loose.ea_guid);
    assert.deepEqual({ l: looseRow.l, t: looseRow.t, r: looseRow.r, b: looseRow.b }, { l: 0, t: 0, r: 0, b: 0 }, 'new existing-member row gets neutral placeholder geometry');

    // add/remove relationship membership never rewrites existing connector routes/geometry
    const rel2 = (await callTool('qea_apply_mutations', {
      workspaceRoot: dir,
      mutations: [{ type: 'addRelationship', diagramGuid: diagram.ea_guid, relationship: { name: 'new link', type: 'Association', sourceGuid: a.ea_guid, targetGuid: loose.ea_guid } }],
    })).results[0].relationship;
    const afterRel = snapshot();
    assert.deepEqual(afterRel.links.find((l) => l.guid === rel.ea_guid), before.links.find((l) => l.guid === rel.ea_guid), 'existing route stays byte-identical after adding a relationship');
    assert.deepEqual({ path: afterRel.links.find((l) => l.guid === rel2.ea_guid).path, geometry: afterRel.links.find((l) => l.guid === rel2.ea_guid).geometry }, { path: '', geometry: '' });
    await callTool('qea_apply_mutations', {
      workspaceRoot: dir,
      mutations: [{ type: 'removeExistingRelationshipFromDiagram', diagramGuid: diagram.ea_guid, guid: rel2.ea_guid, acknowledgeLoss: true }],
    });
    const afterRemoveRel = snapshot();
    assert.deepEqual(afterRemoveRel.links.find((l) => l.guid === rel.ea_guid), before.links.find((l) => l.guid === rel.ea_guid), 'existing route stays byte-identical after removing another relationship');

    // removed layout mutations are rejected and write nothing
    for (const mutation of [
      { type: 'layoutDiagram', diagramGuid: diagram.ea_guid },
      { type: 'setDiagramLayout', diagramGuid: diagram.ea_guid, layout: { elements: [{ guid: a.ea_guid, geometry: { left: 1, top: 2, right: 3, bottom: 4 } }] } },
    ]) {
      await assert.rejects(
        () => callTool('qea_apply_mutations', { workspaceRoot: dir, mutations: [mutation] }),
        /unsupported semantic QEA mutation/,
      );
    }
    assert.deepEqual(snapshot(), afterRemoveRel, 'rejected layout mutations leave the draft untouched');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('S5 qea_read_changes: reports only semantic changes (add/update/remove) and ignores pure layout edits', async () => {
  const { dir, file, pkg } = tmpWorkspace('qea-fast-changes-');
  try {
    const diagram = (await callTool('qea_apply_mutations', {
      workspaceRoot: dir,
      mutations: [{ type: 'addDiagram', packageGuid: pkg.ea_guid, diagram: { name: 'Change Feed View' } }],
    })).results[0].diagram;
    const a = (await callTool('qea_apply_mutations', {
      workspaceRoot: dir,
      mutations: [{ type: 'addElement', packageGuid: pkg.ea_guid, diagramGuid: diagram.ea_guid, element: { name: 'Feed A', type: 'Business Object', description: 'initial' } }],
    })).results[0].element;
    const b = (await callTool('qea_apply_mutations', {
      workspaceRoot: dir,
      mutations: [{ type: 'addElement', packageGuid: pkg.ea_guid, diagramGuid: diagram.ea_guid, element: { name: 'Feed B', type: 'Business Object' } }],
    })).results[0].element;
    const rel = (await callTool('qea_apply_mutations', {
      workspaceRoot: dir,
      mutations: [{ type: 'addRelationship', diagramGuid: diagram.ea_guid, relationship: { name: 'feeds', type: 'Association', sourceGuid: a.ea_guid, targetGuid: b.ea_guid } }],
    })).results[0].relationship;

    const baseline = await callTool('qea_read_model', { workspaceRoot: dir, kind: 'package', guid: pkg.ea_guid });
    const r0 = baseline.draftRevision;
    assert.ok(r0);
    assert.equal((await callTool('qea_read_changes', { workspaceRoot: dir, since: r0 })).unchanged, true, 'no change -> tiny unchanged result');

    // human adds an element directly in the working model
    const addedGuid = newGuid();
    let db = new DatabaseSync(file);
    db.prepare('INSERT INTO t_object (Object_Type,Name,Alias,Note,Package_ID,Stereotype,Status,ea_guid) VALUES (?,?,?,?,?,?,?,?)')
      .run('Class', 'Human Added Node', '', 'added by human', Number(db.prepare('SELECT Package_ID FROM t_package WHERE ea_guid=?').get(pkg.ea_guid).Package_ID), 'BusinessObject', 'Proposed', addedGuid);
    db.close();
    const deltaAdd = await callTool('qea_read_changes', { workspaceRoot: dir, since: r0 });
    assert.equal(deltaAdd.baselineKnown, true);
    assert.equal(deltaAdd.unchanged, false);
    assert.ok(deltaAdd.changes.added.some((c) => c.kind === 'element' && c.ea_guid === addedGuid && c.name === 'Human Added Node'));
    assert.ok(sizeOf(deltaAdd) < 1500, `single-change delta is tiny (got ${sizeOf(deltaAdd)})`);
    assertCompact(deltaAdd);
    const r1 = deltaAdd.draftRevision;

    // human edits a description
    db = new DatabaseSync(file);
    db.prepare('UPDATE t_object SET Note=? WHERE ea_guid=?').run('updated description', a.ea_guid);
    db.close();
    const deltaDesc = await callTool('qea_read_changes', { workspaceRoot: dir, since: r1 });
    const descChange = deltaDesc.changes.updated.find((c) => c.kind === 'element' && c.ea_guid === a.ea_guid);
    assert.ok(descChange, 'description update appears in the change feed');
    assert.deepEqual(descChange.changes.description, { from: 'initial', to: 'updated description' });
    const r2 = deltaDesc.draftRevision;

    // pure layout edits (moving a box, rerouting a connector, reordering members) never advance the revision
    db = new DatabaseSync(file);
    db.prepare('UPDATE t_diagramobjects SET RectLeft=?, Sequence=? WHERE Object_ID=(SELECT Object_ID FROM t_object WHERE ea_guid=?)').run(500, 99, a.ea_guid);
    db.prepare('UPDATE t_diagramlinks SET Path=? WHERE ConnectorID=(SELECT Connector_ID FROM t_connector WHERE ea_guid=?)').run('55:66;77:88', rel.ea_guid);
    db.close();
    const afterLayout = await callTool('qea_read_changes', { workspaceRoot: dir, since: r2 });
    assert.equal(afterLayout.draftRevision, r2, 'pure layout edits keep draftRevision stable');
    assert.equal(afterLayout.unchanged, true);
    assert.deepEqual(afterLayout.changes, { added: [], updated: [], removed: [] });
    const r4 = afterLayout.draftRevision;

    // human removes the relationship
    db = new DatabaseSync(file);
    db.prepare('DELETE FROM t_diagramlinks WHERE ConnectorID=(SELECT Connector_ID FROM t_connector WHERE ea_guid=?)').run(rel.ea_guid);
    db.prepare('DELETE FROM t_connector WHERE ea_guid=?').run(rel.ea_guid);
    db.close();
    const deltaRemove = await callTool('qea_read_changes', { workspaceRoot: dir, since: r4 });
    assert.ok(deltaRemove.changes.removed.some((c) => c.kind === 'relationship' && c.ea_guid === rel.ea_guid && c.name === 'feeds'));
    const r5 = deltaRemove.draftRevision;

    // unchanged again
    const unchanged = await callTool('qea_read_changes', { workspaceRoot: dir, since: r5 });
    assert.equal(unchanged.unchanged, true);
    assert.deepEqual(unchanged.changes, { added: [], updated: [], removed: [] });
    assert.ok(sizeOf(unchanged) < 800);

    // unknown baseline falls back cleanly (no giant dump)
    const unknown = await callTool('qea_read_changes', { workspaceRoot: dir, since: 'unknown-revision' });
    assert.equal(unknown.baselineKnown, false);
    assert.equal(unknown.reset, true);
    assert.equal(unknown.changes, null);
    assert.ok(unknown.summary && unknown.summary.elements >= 3);

    const noSince = await callTool('qea_read_changes', { workspaceRoot: dir });
    assert.equal(noSince.baselineKnown, false);
    assert.equal(noSince.reset, false);
    assert.equal(noSince.changes, null);

    // canonical-projection objects never enter the draft change feed
    const canonicalGuid = newGuid();
    db = new DatabaseSync(file);
    const canonicalId = Number(db.prepare('INSERT INTO t_object (Object_Type,Name,Alias,Note,Package_ID,Stereotype,Status,ea_guid) VALUES (?,?,?,?,?,?,?,?)')
      .run('Class', 'Canonical Injected', '', '', Number(db.prepare('SELECT Package_ID FROM t_package WHERE ea_guid=?').get(pkg.ea_guid).Package_ID), 'BusinessObject', 'Proposed', canonicalGuid).lastInsertRowid);
    db.prepare("INSERT INTO t_objectproperties (Object_ID, Property, Value, Notes) VALUES (?, 'schema_id', 'canonical-x', '')").run(canonicalId);
    db.close();
    const afterCanonical = await callTool('qea_read_changes', { workspaceRoot: dir, since: r5 });
    assert.equal(afterCanonical.unchanged, true, 'canonical projection edits do not disturb the draft delta');
    assert.equal(afterCanonical.draftRevision, r5);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('S7 qea_read_model detail=digest: budgeted first scan stays bounded and orients globally', async () => {
  const { dir, file, pkg } = tmpWorkspace('qea-fast-digest-');
  try {
    const db = new DatabaseSync(file);
    const rootId = db.prepare('SELECT Package_ID FROM t_package WHERE ea_guid=?').get(pkg.ea_guid).Package_ID;
    const elementIds = [];
    db.exec('BEGIN');
    for (let i = 0; i < 8; i += 1) {
      const g = newGuid();
      db.prepare('INSERT INTO t_object (Object_Type,Name,Alias,Note,Package_ID,Stereotype,Status,ea_guid) VALUES (?,?,?,?,?,?,?,?)')
        .run('Class', `Digest Node ${i}`, '', `node description ${i}`, rootId, 'BusinessObject', 'Proposed', g);
      elementIds.push(Number(db.prepare('SELECT Object_ID FROM t_object WHERE ea_guid=?').get(g).Object_ID));
    }
    const canonicalGuid = newGuid();
    const canonicalId = Number(db.prepare('INSERT INTO t_object (Object_Type,Name,Alias,Note,Package_ID,Stereotype,Status,ea_guid) VALUES (?,?,?,?,?,?,?,?)')
      .run('Class', 'Canonical Digest Noise', '', '', rootId, 'BusinessObject', 'Proposed', canonicalGuid).lastInsertRowid);
    db.prepare("INSERT INTO t_objectproperties (Object_ID, Property, Value, Notes) VALUES (?, 'schema_id', 'canonical-digest-x', '')").run(canonicalId);

    const diagramDefs = [
      { name: 'Digest Big View', description: 'B'.repeat(220), members: elementIds.slice(0, 6) },
      { name: 'Digest Small View', description: 'small view description', members: elementIds.slice(6, 8) },
      { name: 'Digest Empty View', description: '', members: [] },
    ];
    const diagramIds = [];
    for (const def of diagramDefs) {
      const g = newGuid();
      db.prepare('INSERT INTO t_diagram (Package_ID,Diagram_Type,Name,Notes,ea_guid) VALUES (?,?,?,?,?)').run(rootId, 'Logical', def.name, def.description, g);
      const dId = Number(db.prepare('SELECT Diagram_ID FROM t_diagram WHERE ea_guid=?').get(g).Diagram_ID);
      diagramIds.push(dId);
      def.members.forEach((objectId, index) => {
        db.prepare('INSERT INTO t_diagramobjects (Diagram_ID,Object_ID,RectLeft,RectTop,RectRight,RectBottom,Sequence) VALUES (?,?,?,?,?,?,?)')
          .run(dId, objectId, index * 200, 100, index * 200 + 160, 20, index + 1);
      });
    }
    for (let i = 0; i < 3; i += 1) {
      const rg = newGuid();
      db.prepare('INSERT INTO t_connector (Name,Direction,Notes,Connector_Type,Stereotype,Start_Object_ID,End_Object_ID,SourceIsAggregate,DestIsAggregate,ea_guid) VALUES (?,?,?,?,?,?,?,?,?,?)')
        .run(`digest link ${i}`, 'Source -> Destination', '', 'Association', 'Association', elementIds[i], elementIds[i + 1], 0, 0, rg);
      const connId = Number(db.prepare('SELECT Connector_ID FROM t_connector WHERE ea_guid=?').get(rg).Connector_ID);
      db.prepare('INSERT INTO t_diagramlinks (DiagramID,ConnectorID,Geometry,Style,Hidden,Path) VALUES (?,?,?,?,0,?)').run(diagramIds[0], connId, '', '', '');
    }
    db.exec('COMMIT');
    db.close();

    // generous budget: full orientation with all cards, no truncation
    const full = await callTool('qea_read_model', { workspaceRoot: dir, kind: 'package', detail: 'digest', budgetTokens: 6000 });
    assert.equal(full.status, 'passed');
    assert.ok(full.draftRevision);
    assert.equal(full.detail, 'digest');
    assert.equal(full.scope.kind, 'working-model');
    assert.equal(full.scope.packageGuid, null);
    assert.deepEqual(full.summary, { packages: 2, elements: 9, relationships: 3, diagrams: 3 }, 'working-model counts include the template package object and exclude the canonical projection element');
    assert.equal(full.diagnostics.orphanElements, 5, 'template package object plus four unconnected elements');
    assert.equal(full.diagnostics.danglingRelationships, 0);
    assert.equal(full.diagnostics.emptyDiagrams, 1);
    assert.equal(full.diagnostics.duplicateNameGroups, 0);
    assert.equal(full.diagrams.total, 3);
    assert.equal(full.diagrams.included, 3);
    assert.equal(full.diagrams.omitted, 0);
    assert.equal(full.budget.exhausted, false);
    assert.equal(full.budget.tokens, 6000);
    assert.equal(full.budget.maxChars, 24000);
    assert.equal(full.diagrams.items[0].name, 'Digest Big View', 'largest diagram card comes first');
    assert.equal(full.diagrams.items[0].elementCount, 6);
    assert.equal(full.diagrams.items[0].relationshipCount, 3);
    assert.ok(full.diagrams.items[0].description.length <= 141 && full.diagrams.items[0].description.endsWith('…'), 'card description is truncated');
    assert.ok(Array.isArray(full.diagrams.items[0].topElements));
    assert.ok(full.hubs.length > 0);
    assert.ok(full.elementTypes.length > 0);
    assert.ok(full.relationshipTypes.length > 0);
    assert.equal(full.diagrams.items.some((card) => /Canonical Digest Noise/.test(JSON.stringify(card))), false);
    assert.ok(sizeOf(full) <= 6000 * 4, `digest stays within generous budget (got ${sizeOf(full)})`);
    assertCompact(full);

    // tight budget: hard cap honored, truncation is explicit, never silently dropped
    const tight = await callTool('qea_read_model', { workspaceRoot: dir, kind: 'package', detail: 'digest', budgetTokens: 400 });
    assert.equal(tight.status, 'passed');
    assert.equal(tight.budget.tokens, 400);
    assert.equal(tight.budget.maxChars, 1600);
    assert.equal(tight.budget.exhausted, true);
    assert.ok(tight.diagrams.omitted > 0, 'tight budget omits diagram cards instead of exceeding the cap');
    assert.equal(tight.diagrams.included, tight.diagrams.items.length);
    assert.equal(tight.diagrams.included + tight.diagrams.omitted, tight.diagrams.total);
    assert.equal(tight.summary.elements, 9, 'skeleton counts stay exact under tight budget');
    assert.ok(sizeOf(tight) <= 400 * 4, `tight digest honors budget (got ${sizeOf(tight)})`);
    assertCompact(tight);

    // default budget works without an explicit budgetTokens (auto first scan, no human prompt needed)
    const byDefault = await callTool('qea_read_model', { workspaceRoot: dir, kind: 'package', detail: 'digest' });
    assert.equal(byDefault.status, 'passed');
    assert.equal(byDefault.budget.tokens, 2000);
    assert.ok(sizeOf(byDefault) <= 2000 * 4);

    // package scope: guid narrows to the package subtree
    const scoped = await callTool('qea_read_model', { workspaceRoot: dir, kind: 'package', detail: 'digest', guid: pkg.ea_guid });
    assert.equal(scoped.scope.packageGuid, pkg.ea_guid);
    assert.equal(scoped.summary.elements, 9);

    await assert.rejects(
      () => callTool('qea_read_model', { workspaceRoot: dir, kind: 'package', detail: 'digest', budgetTokens: 50 }),
      /budgetTokens must be a number >= 200/
    );
    await assert.rejects(
      () => callTool('qea_read_model', { workspaceRoot: dir, kind: 'package', detail: 'digest', guid: newGuid() }),
      /package not found/
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('S8 layout-insensitive revision: pure layout edits keep draftRevision stable and point unknown baseline at budgeted digest', async () => {
  const { dir, file, pkg } = tmpWorkspace('qea-fast-semantic-delta-');
  try {
    const diagram = (await callTool('qea_apply_mutations', {
      workspaceRoot: dir,
      mutations: [{ type: 'addDiagram', packageGuid: pkg.ea_guid, diagram: { name: 'Semantic Delta View' } }],
    })).results[0].diagram;
    const a = (await callTool('qea_apply_mutations', {
      workspaceRoot: dir,
      mutations: [{ type: 'addElement', packageGuid: pkg.ea_guid, diagramGuid: diagram.ea_guid, element: { name: 'Semantic A', type: 'Business Object', description: 'before' } }],
    })).results[0].element;
    const b = (await callTool('qea_apply_mutations', {
      workspaceRoot: dir,
      mutations: [{ type: 'addElement', packageGuid: pkg.ea_guid, diagramGuid: diagram.ea_guid, element: { name: 'Semantic B', type: 'Business Object' } }],
    })).results[0].element;
    const rel = (await callTool('qea_apply_mutations', {
      workspaceRoot: dir,
      mutations: [{ type: 'addRelationship', diagramGuid: diagram.ea_guid, relationship: { name: 'semantic link', type: 'Association', sourceGuid: a.ea_guid, targetGuid: b.ea_guid } }],
    })).results[0].relationship;
    const baseline = await callTool('qea_read_model', { workspaceRoot: dir, kind: 'package', guid: pkg.ea_guid });
    const r0 = baseline.draftRevision;

    // human moves a box / reroutes a connector only: revision stays identical, change feed short-circuits unchanged
    let db = new DatabaseSync(file);
    db.prepare('UPDATE t_diagramobjects SET RectLeft=? WHERE Object_ID=(SELECT Object_ID FROM t_object WHERE ea_guid=?)').run(640, a.ea_guid);
    db.prepare('UPDATE t_diagramlinks SET Path=?, Geometry=? WHERE ConnectorID=(SELECT Connector_ID FROM t_connector WHERE ea_guid=?)').run('1:2;3:4', 'EDGE=2;', rel.ea_guid);
    db.close();
    const layoutOnly = await callTool('qea_read_changes', { workspaceRoot: dir, since: r0 });
    assert.equal(layoutOnly.draftRevision, r0, 'pure layout edits must not change draftRevision');
    assert.equal(layoutOnly.baselineKnown, true);
    assert.equal(layoutOnly.baselineSource, 'revision-match');
    assert.equal(layoutOnly.unchanged, true);
    assert.deepEqual(layoutOnly.changes, { added: [], updated: [], removed: [] });
    const r1 = layoutOnly.draftRevision;
    assert.equal(r1, r0);

    // human edits a description: the semantic change is reported
    db = new DatabaseSync(file);
    db.prepare('UPDATE t_object SET Note=? WHERE ea_guid=?').run('after', a.ea_guid);
    db.close();
    const semantic = await callTool('qea_read_changes', { workspaceRoot: dir, since: r1 });
    assert.equal(semantic.unchanged, false);
    const change = semantic.changes.updated.find((entry) => entry.kind === 'element' && entry.ea_guid === a.ea_guid);
    assert.ok(change);
    assert.deepEqual(change.changes.description, { from: 'before', to: 'after' });

    // unknown baseline: no full dump; hint tells the agent to auto-run the budgeted digest (no human prompt)
    const unknown = await callTool('qea_read_changes', { workspaceRoot: dir, since: 'unknown-revision' });
    assert.equal(unknown.baselineKnown, false);
    assert.equal(unknown.reset, true);
    assert.equal(unknown.changes, null);
    assert.match(unknown.hint, /detail="digest"/);
    assert.match(unknown.hint, /no human confirmation needed/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('S9 session-scoped baseline: survives a new process via sidecar, stays isolated, and revision-match needs no baseline', async () => {
  const { dir, file, pkg } = tmpWorkspace('qea-fast-session-baseline-');
  try {
    const diagram = (await callTool('qea_apply_mutations', {
      workspaceRoot: dir,
      mutations: [{ type: 'addDiagram', packageGuid: pkg.ea_guid, diagram: { name: 'Session Baseline View' } }],
    })).results[0].diagram;
    const element = (await callTool('qea_apply_mutations', {
      workspaceRoot: dir,
      mutations: [{ type: 'addElement', packageGuid: pkg.ea_guid, diagramGuid: diagram.ea_guid, element: { name: 'Session Node', type: 'Business Object', description: 'before' } }],
    })).results[0].element;

    // process A obtains the baseline cursor with a session id -> snapshot persisted to the session sidecar
    const baseline = await callTool('qea_read_model', { workspaceRoot: dir, kind: 'package', guid: pkg.ea_guid, sessionId: 'session-A' });
    const r0 = baseline.draftRevision;
    assert.ok(r0);

    const db = new DatabaseSync(file);
    db.prepare('UPDATE t_object SET Note=? WHERE ea_guid=?').run('after', element.ea_guid);
    db.close();
    const current = await callTool('qea_read_model', { workspaceRoot: dir, kind: 'package', guid: pkg.ea_guid });
    const r1 = current.draftRevision;
    assert.notEqual(r0, r1);

    const runChild = (args, envOverride = {}) => {
      const serverPath = path.join(ROOT, 'argo', 'scripts', 'systemarchitecture-mcp-server.js');
      const script = [
        `const { callTool } = require(${JSON.stringify(serverPath)});`,
        `(async () => {`,
        `  const r = await callTool('qea_read_changes', ${JSON.stringify(args)});`,
        `  console.log(JSON.stringify({ status: r.status, baselineKnown: r.baselineKnown, baselineSource: r.baselineSource, reset: r.reset, unchanged: r.unchanged, changes: r.changes, sessionEnded: r.sessionEnded, cleared: r.cleared }));`,
        `})().catch((error) => { console.error(error); process.exit(1); });`,
      ].join('\n');
      const env = { ...process.env };
      for (const key of ['ARGO_QEA_SESSION_ID', 'ARGO_SESSION_ID', 'PAPERCLIP_SESSION_ID', 'OPENCODE_SESSION_ID']) delete env[key];
      Object.assign(env, envOverride);
      const child = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', env });
      assert.equal(child.status, 0, `child process failed: ${child.stderr}`);
      const lines = child.stdout.trim().split(/\r?\n/).filter(Boolean);
      return JSON.parse(lines[lines.length - 1]);
    };

    // a NEW process using the same logical session (env-provided id) reloads the sidecar baseline and computes the exact delta
    const childSameSession = runChild(
      { workspaceRoot: dir, since: r0 },
      { ARGO_QEA_SESSION_ID: 'session-A' }
    );
    assert.equal(childSameSession.status, 'passed');
    assert.equal(childSameSession.baselineKnown, true);
    assert.equal(childSameSession.baselineSource, 'session-sidecar');
    assert.equal(childSameSession.unchanged, false);
    const descriptionChange = childSameSession.changes.updated.find((entry) => entry.kind === 'element' && entry.ea_guid === element.ea_guid);
    assert.ok(descriptionChange, 'exact description delta is computed in the new process');
    assert.deepEqual(descriptionChange.changes.description, { from: 'before', to: 'after' });

    // session isolation: another session id neither hits the in-memory entry nor the sidecar of session-A
    const otherSessionInProcess = await callTool('qea_read_changes', { workspaceRoot: dir, since: r0, sessionId: 'session-B' });
    assert.equal(otherSessionInProcess.baselineKnown, false);
    assert.equal(otherSessionInProcess.reset, true);
    const childOtherSession = runChild({ workspaceRoot: dir, since: r0, sessionId: 'session-B' });
    assert.equal(childOtherSession.baselineKnown, false, 'different session cannot read session-A baseline');

    // unchanged short-circuit: revision equality needs no cached baseline (e.g. fresh process + fresh session)
    const childRevisionMatch = runChild({ workspaceRoot: dir, since: r1, sessionId: 'session-C' });
    assert.equal(childRevisionMatch.status, 'passed');
    assert.equal(childRevisionMatch.baselineKnown, true);
    assert.equal(childRevisionMatch.baselineSource, 'revision-match');
    assert.equal(childRevisionMatch.unchanged, true);
    assert.deepEqual(childRevisionMatch.changes, { added: [], updated: [], removed: [] });

    // endSession clears both memory and sidecar immediately
    const ended = await callTool('qea_read_changes', { workspaceRoot: dir, sessionId: 'session-A', endSession: true });
    assert.equal(ended.status, 'passed');
    assert.equal(ended.sessionEnded, true);
    assert.ok(ended.cleared >= 1, 'endSession reports cleared cache entries');
    const afterEndInProcess = await callTool('qea_read_changes', { workspaceRoot: dir, since: r0, sessionId: 'session-A' });
    assert.equal(afterEndInProcess.baselineKnown, false, 'ended session baseline is gone from memory and sidecar');
    const childAfterEnd = runChild({ workspaceRoot: dir, since: r0, sessionId: 'session-A' });
    assert.equal(childAfterEnd.baselineKnown, false, 'new process also finds no baseline after endSession');
    await assert.rejects(
      () => callTool('qea_read_changes', { workspaceRoot: dir, endSession: true }),
      /sessionId/
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('S6 qea fast limits: 60-node draft — bounded payloads and sub-second round trips', async (t) => {
  const { dir, file, pkg } = tmpWorkspace('qea-fast-limits-');
  try {
    const nodeCount = 60;
    const diagramGuid = newGuid();
    const elementGuids = [];
    const relGuids = [];
    const db = new DatabaseSync(file);
    const rootId = db.prepare('SELECT Package_ID FROM t_package WHERE ea_guid=?').get(pkg.ea_guid).Package_ID;
    db.exec('BEGIN');
    db.prepare('INSERT INTO t_diagram (Package_ID,Diagram_Type,Name,Notes,ea_guid) VALUES (?,?,?,?,?)').run(rootId, 'Logical', 'Limit Draft View', '60-node synthetic draft', diagramGuid);
    const diagramId = Number(db.prepare('SELECT Diagram_ID FROM t_diagram WHERE ea_guid=?').get(diagramGuid).Diagram_ID);
    for (let i = 0; i < nodeCount; i += 1) {
      const g = newGuid();
      elementGuids.push(g);
      const objType = 'Class';
      db.prepare('INSERT INTO t_object (Object_Type,Name,Alias,Note,Package_ID,Stereotype,Status,ea_guid) VALUES (?,?,?,?,?,?,?,?)')
        .run(objType, `Draft Node ${i}`, '', `synthetic description ${i}`, rootId, 'BusinessObject', 'Proposed', g);
      const objectId = Number(db.prepare('SELECT Object_ID FROM t_object WHERE ea_guid=?').get(g).Object_ID);
      const left = (i % 10) * 200;
      const top = -Math.floor(i / 10) * 150 - 40;
      db.prepare('INSERT INTO t_diagramobjects (Diagram_ID,Object_ID,RectLeft,RectTop,RectRight,RectBottom,Sequence) VALUES (?,?,?,?,?,?,?)')
        .run(diagramId, objectId, left, top, left + 160, top - 80, i + 1);
    }
    for (let i = 0; i < nodeCount - 1; i += 1) {
      const rg = newGuid();
      relGuids.push(rg);
      const srcId = Number(db.prepare('SELECT Object_ID FROM t_object WHERE ea_guid=?').get(elementGuids[i]).Object_ID);
      const tgtId = Number(db.prepare('SELECT Object_ID FROM t_object WHERE ea_guid=?').get(elementGuids[i + 1]).Object_ID);
      db.prepare('INSERT INTO t_connector (Name,Direction,Notes,Connector_Type,Stereotype,Start_Object_ID,End_Object_ID,SourceIsAggregate,DestIsAggregate,ea_guid) VALUES (?,?,?,?,?,?,?,?,?,?)')
        .run(`link ${i}`, 'Source -> Destination', '', 'Association', 'Association', srcId, tgtId, 0, 0, rg);
      const connId = Number(db.prepare('SELECT Connector_ID FROM t_connector WHERE ea_guid=?').get(rg).Connector_ID);
      db.prepare('INSERT INTO t_diagramlinks (DiagramID,ConnectorID,Geometry,Style,Hidden,Path) VALUES (?,?,?,?,0,?)')
        .run(diagramId, connId, 'EDGE=3;', '', '');
    }
    db.exec('COMMIT');
    db.close();

    const measure = async (label, fn, maxMs, maxBytes) => {
      const started = process.hrtime.bigint();
      const result = await fn();
      const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
      const bytes = sizeOf(result);
      t.diagnostic(`${label}: ${elapsedMs.toFixed(1)}ms, ${bytes} bytes`);
      assert.ok(elapsedMs < maxMs, `${label} took ${elapsedMs.toFixed(1)}ms (limit ${maxMs}ms)`);
      if (maxBytes !== undefined) assert.ok(bytes < maxBytes, `${label} payload ${bytes} bytes (limit ${maxBytes})`);
      assertCompact(result);
      return result;
    };

    const found = await measure('qea_find', () => callTool('qea_find', { workspaceRoot: dir, query: 'Draft Node 42' }), 1500, 1500);
    assert.ok(found.matches.some((m) => m.name === 'Draft Node 42'));

    await measure('qea_read_model element', () => callTool('qea_read_model', { workspaceRoot: dir, kind: 'element', guid: elementGuids[42] }), 1500, 2500);
    const pkgIndex = await measure('qea_read_model package index', () => callTool('qea_read_model', { workspaceRoot: dir, kind: 'package', guid: pkg.ea_guid }), 2500, 25000);
    assert.equal(pkgIndex.diagrams[0].elementCount, nodeCount);
    assert.equal(pkgIndex.diagrams[0].relationships, undefined);
    const diagramSemantic = await measure('qea_read_model diagram semantic', () => callTool('qea_read_model', { workspaceRoot: dir, kind: 'diagram', guid: diagramGuid }), 2500, 120000);
    assert.equal(diagramSemantic.diagram.elements.length, nodeCount);
    assert.equal(diagramSemantic.diagram.relationships.length, nodeCount - 1);
    assertNoLayoutKeys(diagramSemantic, '60-node diagram semantic read');

    // one-element pure layout move -> revision unchanged, change feed short-circuits unchanged
    const baselineRevision = diagramSemantic.draftRevision;
    const moveDb = new DatabaseSync(file);
    moveDb.prepare('UPDATE t_diagramobjects SET RectLeft=? WHERE Object_ID=(SELECT Object_ID FROM t_object WHERE ea_guid=?)').run(7777, elementGuids[0]);
    moveDb.close();
    const delta = await measure('qea_read_changes (layout-only move)', () => callTool('qea_read_changes', { workspaceRoot: dir, since: baselineRevision }), 2000, 1200);
    assert.equal(delta.unchanged, true);
    assert.deepEqual(delta.changes, { added: [], updated: [], removed: [] });
    assert.equal(delta.draftRevision, baselineRevision);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('S10 qea_read_changes: diagram membership/link diffs are compact set-semantic added/removed deltas (no order)', async () => {
  const { dir, file, pkg } = tmpWorkspace('qea-fast-diagram-delta-');
  try {
    const diagram = (await callTool('qea_apply_mutations', {
      workspaceRoot: dir,
      mutations: [{ type: 'addDiagram', packageGuid: pkg.ea_guid, diagram: { name: 'Compact Delta View' } }],
    })).results[0].diagram;
    const a = (await callTool('qea_apply_mutations', {
      workspaceRoot: dir,
      mutations: [{ type: 'addElement', packageGuid: pkg.ea_guid, diagramGuid: diagram.ea_guid, element: { name: 'Compact A', type: 'Business Object' } }],
    })).results[0].element;
    const b = (await callTool('qea_apply_mutations', {
      workspaceRoot: dir,
      mutations: [{ type: 'addElement', packageGuid: pkg.ea_guid, diagramGuid: diagram.ea_guid, element: { name: 'Compact B', type: 'Business Object' } }],
    })).results[0].element;
    const rel = (await callTool('qea_apply_mutations', {
      workspaceRoot: dir,
      mutations: [{ type: 'addRelationship', diagramGuid: diagram.ea_guid, relationship: { name: 'compact link', type: 'Association', sourceGuid: a.ea_guid, targetGuid: b.ea_guid } }],
    })).results[0].relationship;
    const baseline = await callTool('qea_read_model', { workspaceRoot: dir, kind: 'package', guid: pkg.ea_guid });
    const r0 = baseline.draftRevision;

    // human adds an existing-style object + membership + a linked relationship directly in the working model
    const addedGuid = newGuid();
    const addedRelGuid = newGuid();
    let db = new DatabaseSync(file);
    const diagramId = db.prepare('SELECT Diagram_ID FROM t_diagram WHERE ea_guid=?').get(diagram.ea_guid).Diagram_ID;
    const rootPkgId = db.prepare('SELECT Package_ID FROM t_package WHERE ea_guid=?').get(pkg.ea_guid).Package_ID;
    const newObjectId = Number(db.prepare('INSERT INTO t_object (Object_Type,Name,Alias,Note,Package_ID,Stereotype,Status,ea_guid) VALUES (?,?,?,?,?,?,?,?)')
      .run('Class', 'Human Member', '', 'member added by human', rootPkgId, 'BusinessObject', 'Proposed', addedGuid).lastInsertRowid);
    const aObjectId = db.prepare('SELECT Object_ID FROM t_object WHERE ea_guid=?').get(a.ea_guid).Object_ID;
    db.close();
    db = new DatabaseSync(file);
    db.prepare('INSERT INTO t_diagramobjects (Diagram_ID,Object_ID,RectLeft,RectTop,RectRight,RectBottom,Sequence) VALUES (?,?,?,?,?,?,?)')
      .run(diagramId, newObjectId, 440, 80, 600, 0, 50);
    const newConnId = Number(db.prepare('INSERT INTO t_connector (Name,Direction,Notes,Connector_Type,Stereotype,Start_Object_ID,End_Object_ID,SourceIsAggregate,DestIsAggregate,ea_guid) VALUES (?,?,?,?,?,?,?,?,?,?)')
      .run('human compact link', 'Source -> Destination', '', 'Association', 'Association', aObjectId, newObjectId, 0, 0, addedRelGuid).lastInsertRowid);
    db.prepare('INSERT INTO t_diagramlinks (DiagramID,ConnectorID,Geometry,Style,Hidden,Path) VALUES (?,?,?,?,0,?)')
      .run(diagramId, newConnId, '', '', '');
    db.close();

    const delta1 = await callTool('qea_read_changes', { workspaceRoot: dir, since: r0 });
    const diagramChange1 = delta1.changes.updated.find((c) => c.kind === 'diagram' && c.ea_guid === diagram.ea_guid);
    assert.ok(diagramChange1, 'diagram membership update appears in the semantic delta');
    assert.deepEqual(Object.keys(diagramChange1.changes.members).sort(), ['added', 'removed']);
    assert.deepEqual(diagramChange1.changes.members.added, [addedGuid]);
    assert.deepEqual(diagramChange1.changes.members.removed, []);
    assert.deepEqual(Object.keys(diagramChange1.changes.links).sort(), ['added', 'removed']);
    assert.deepEqual(diagramChange1.changes.links.added, [addedRelGuid]);
    assert.deepEqual(diagramChange1.changes.links.removed, []);
    assert.ok(delta1.changes.added.some((c) => c.kind === 'element' && c.ea_guid === addedGuid && c.name === 'Human Member'), 'added element still recalled exactly');
    assert.ok(delta1.changes.added.some((c) => c.kind === 'relationship' && c.ea_guid === addedRelGuid && c.name === 'human compact link'), 'added relationship still recalled exactly');
    assert.ok(!JSON.stringify(diagramChange1).includes(a.ea_guid) && !JSON.stringify(diagramChange1).includes(b.ea_guid), 'existing members are not re-serialized');
    assert.ok(sizeOf(delta1) < 1600, `compact membership delta stays small (got ${sizeOf(delta1)})`);
    const r1 = delta1.draftRevision;

    // human removes a member from the diagram: the delta reports only the removed guid
    db = new DatabaseSync(file);
    db.prepare('DELETE FROM t_diagramobjects WHERE Diagram_ID=? AND Object_ID=(SELECT Object_ID FROM t_object WHERE ea_guid=?)').run(diagramId, a.ea_guid);
    db.close();
    const delta2 = await callTool('qea_read_changes', { workspaceRoot: dir, since: r1 });
    const diagramChange2 = delta2.changes.updated.find((c) => c.kind === 'diagram' && c.ea_guid === diagram.ea_guid);
    assert.ok(diagramChange2, 'diagram membership removal appears in the semantic delta');
    assert.deepEqual(diagramChange2.changes.members.added, []);
    assert.deepEqual(diagramChange2.changes.members.removed, [a.ea_guid]);
    assert.ok(!('links' in diagramChange2.changes), 'unchanged links are not re-sent');
    assert.ok(diagramChange2.changes.members.added.length + diagramChange2.changes.members.removed.length === 1, 'membership removal is exact');
    const r2 = delta2.draftRevision;

    // membership set unchanged, only display order (Sequence) changes: ignored as non-semantic set data
    db = new DatabaseSync(file);
    const remaining = db.prepare('SELECT o.ea_guid AS guid FROM t_diagramobjects d JOIN t_object o ON o.Object_ID=d.Object_ID WHERE d.Diagram_ID=? ORDER BY d.Sequence').all(diagramId).map((row) => row.guid);
    const reversed = [...remaining].reverse();
    reversed.forEach((guid, index) => {
      db.prepare('UPDATE t_diagramobjects SET Sequence=? WHERE Diagram_ID=? AND Object_ID=(SELECT Object_ID FROM t_object WHERE ea_guid=?)').run(index + 1, diagramId, guid);
    });
    db.close();
    const delta3 = await callTool('qea_read_changes', { workspaceRoot: dir, since: r2 });
    assert.equal(delta3.unchanged, true, 'member display order is not a semantic change');
    assert.equal(delta3.draftRevision, r2);
    assert.deepEqual(delta3.changes, { added: [], updated: [], removed: [] });
    const semantic = await callTool('qea_read_model', { workspaceRoot: dir, kind: 'diagram', guid: diagram.ea_guid });
    assert.deepEqual(semantic.diagram.elements.map((e) => e.ea_guid).sort(), [...remaining].sort(), 'semantic read returns the same member set');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('S0 schema: the semantic QEA tools are advertised with focused contracts and no layout surface', () => {
  const readModel = TOOLS.find((tool) => tool.name === 'qea_read_model');
  const applyTool = TOOLS.find((tool) => tool.name === 'qea_apply_mutations');
  const find = TOOLS.find((tool) => tool.name === 'qea_find');
  const changes = TOOLS.find((tool) => tool.name === 'qea_read_changes');
  const search = TOOLS.find((tool) => tool.name === 'qea_semantic_search');
  assert.ok(readModel && applyTool && find && changes && search);
  assert.equal(TOOLS.some((tool) => tool.name === 'qea_read_layout'), false);
  assert.equal(TOOLS.some((tool) => tool.name === 'qea_apply_layout'), false);
  assert.ok(readModel.inputSchema.properties.detail);
  assert.ok(readModel.inputSchema.properties.detail.enum.includes('digest'));
  assert.ok(readModel.inputSchema.properties.budgetTokens);
  assert.ok(readModel.inputSchema.properties.sessionId);
  assert.equal(Object.hasOwn(readModel.inputSchema.properties, 'includeEaGeometry'), false);
  assert.match(readModel.description, /detail:"digest"/);
  assert.match(readModel.description, /budgetTokens/);
  assert.match(readModel.description, /ARGO_QEA_SESSION_ID/);
  assert.doesNotMatch(readModel.description, /qea_read_layout|geometry|layout/i);
  assert.ok(find.inputSchema.properties.query);
  assert.doesNotMatch(find.description, /qea_read_layout|geometry|layout/i);
  assert.ok(changes.inputSchema.properties.since);
  assert.equal(Object.hasOwn(changes.inputSchema.properties, 'includeLayout'), false);
  assert.ok(changes.inputSchema.properties.sessionId);
  assert.ok(changes.inputSchema.properties.endSession);
  assert.match(changes.description, /ARGO_QEA_SESSION_ID/);
  assert.match(changes.description, /endSession/);
  assert.match(changes.description, /baselineKnown:false/);
  assert.doesNotMatch(changes.description, /qea_read_layout|includeLayout|layoutHealth/i);
  assert.doesNotMatch(search.description, /qea_read_layout|layout/i);
  const mutationProps = applyTool.inputSchema.properties.mutations.items.properties;
  for (const prop of ['geometry', 'layout', 'mode']) assert.equal(Object.hasOwn(mutationProps, prop), false, `apply schema must not accept ${prop}`);
  const enumValues = mutationProps.type.enum;
  assert.equal(enumValues.includes('setDiagramLayout'), false);
  assert.equal(enumValues.includes('layoutDiagram'), false);
  assert.doesNotMatch(applyTool.description, /qea_read_layout|qea_apply_layout|layoutHealth|setDiagramLayout|layoutDiagram|geometry/i);
});
