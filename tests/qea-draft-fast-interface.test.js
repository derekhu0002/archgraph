'use strict';

// QEA draft fast-interface acceptance suite.
// Scenario coverage (human <-> agent collaboration on a .qea draft):
//   S1  locate an object the human mentions (substring / alias / GUID / kind filter / ambiguous / missing)
//   S2  read objective semantics losslessly (element, relationship, diagram membership, package index/full)
//   S3  read layout/geometry separately (boxes, routes, raw opt-in, healthOnly, canonical read-only, name locator)
//   S4  write layout through the dedicated lean interface (setDiagramLayout, layoutDiagram, dryRun, canonical refusal)
//   S5  incremental change feed: added element, updated description, moved element, rerouted relationship,
//       removed relationship, unchanged draft, unknown baseline, canonical projection excluded
//   S6  fast limits: payload sizes are bounded and each call completes in well under a second on a 60-node draft
//   S7  budgeted first-scan digest: skeleton + diagnostics + hubs/types + diagram cards bounded by budgetTokens,
//       truncation flags, canonical projection excluded, invalid budget rejected
//   S8  semantic-only change feed: includeLayout:false filters layout-only churn, layoutChangesOmitted reported,
//       unknown baseline points to the budgeted digest first scan (session-only cursor)
//   S9  session-scoped baseline across processes: sidecar reload gives exact delta in a new process, session ids
//       stay isolated, since===revision short-circuits without a baseline, endSession clears memory + sidecar
//   S10 compact array deltas: diagram membership/link updates report added/removed (plus order only when reordered),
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

test('S2 semantic reads stay lossless while geometry/layout are split out', async () => {
  const { dir, file, pkg } = tmpWorkspace('qea-fast-semantic-');
  try {
    const diagram = (await callTool('qea_apply_mutations', {
      workspaceRoot: dir,
      mutations: [{ type: 'addDiagram', packageGuid: pkg.ea_guid, diagram: { name: 'Semantic Split View' } }],
    })).results[0].diagram;
    const alpha = (await callTool('qea_apply_mutations', {
      workspaceRoot: dir,
      mutations: [{ type: 'addElement', packageGuid: pkg.ea_guid, diagramGuid: diagram.ea_guid, geometry: { left: 10, top: 90, right: 170, bottom: 10 }, element: { name: 'Service Alpha', type: 'Business Service', description: 'semantic description', alias: 'SA' } }],
    })).results[0].element;
    const beta = (await callTool('qea_apply_mutations', {
      workspaceRoot: dir,
      mutations: [{ type: 'addElement', packageGuid: pkg.ea_guid, diagramGuid: diagram.ea_guid, geometry: { left: 220, top: 90, right: 380, bottom: 10 }, element: { name: 'Service Beta', type: 'Business Service' } }],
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
    assert.equal(sd.elements.find((e) => e.ea_guid === alpha.ea_guid).geometry, undefined, 'geometry belongs to qea_read_layout');
    assert.equal(sd.relationships.find((r) => r.ea_guid === rel.ea_guid).description, 'rel description');
    assert.equal(sd.relationships.find((r) => r.ea_guid === rel.ea_guid).layout, undefined, 'routes belong to qea_read_layout');
    assert.equal(sd.layoutHealth, undefined, 'layoutHealth belongs to qea_read_layout');

    // detail:'full' remains available for callers that truly need the legacy whole shape
    const fullDiagram = await callTool('qea_read_model', { workspaceRoot: dir, kind: 'diagram', guid: diagram.ea_guid, detail: 'full' });
    assert.equal(fullDiagram.diagram.elements.find((e) => e.ea_guid === alpha.ea_guid).geometry.left, 10);
    assert.ok(fullDiagram.diagram.relationships.find((r) => r.ea_guid === rel.ea_guid).layout);
    assert.ok(fullDiagram.diagram.layoutHealth);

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

test('S3 qea_read_layout: geometry/routes/layoutHealth only, with healthOnly/raw/name locator/read-only flags', async () => {
  const { dir, pkg } = tmpWorkspace('qea-fast-layout-');
  try {
    const diagram = (await callTool('qea_apply_mutations', {
      workspaceRoot: dir,
      mutations: [{ type: 'addDiagram', packageGuid: pkg.ea_guid, diagram: { name: 'Layout Focus View' } }],
    })).results[0].diagram;
    const a = (await callTool('qea_apply_mutations', {
      workspaceRoot: dir,
      mutations: [{ type: 'addElement', packageGuid: pkg.ea_guid, diagramGuid: diagram.ea_guid, geometry: { left: 0, top: 80, right: 160, bottom: 0 }, element: { name: 'Layout A', type: 'Business Object', description: 'should not leak into layout read' } }],
    })).results[0].element;
    const b = (await callTool('qea_apply_mutations', {
      workspaceRoot: dir,
      mutations: [{ type: 'addElement', packageGuid: pkg.ea_guid, diagramGuid: diagram.ea_guid, geometry: { left: 0, top: 80, right: 160, bottom: 0 }, element: { name: 'Layout B', type: 'Business Object' } }],
    })).results[0].element;
    const rel = (await callTool('qea_apply_mutations', {
      workspaceRoot: dir,
      mutations: [{ type: 'addRelationship', diagramGuid: diagram.ea_guid, relationship: { name: 'layout link', type: 'Association', description: 'should not leak into layout read', sourceGuid: a.ea_guid, targetGuid: b.ea_guid } }],
    })).results[0].relationship;
    await callTool('qea_apply_mutations', {
      workspaceRoot: dir,
      mutations: [{ type: 'setDiagramLayout', diagramGuid: diagram.ea_guid, layout: { relationships: [{ guid: rel.ea_guid, points: [{ x: 10, y: 20 }, { x: 30, y: 40 }], geometry: 'EDGE=2;' }] } }],
    });

    const layout = await callTool('qea_read_layout', { workspaceRoot: dir, diagramGuid: diagram.ea_guid });
    assert.equal(layout.status, 'passed');
    assert.ok(layout.draftRevision);
    assert.equal(layout.layoutHealth.overlapCount, 1, 'overlap diagnosed');
    assert.ok(layout.layoutHealth.warnings.some((w) => /overlap/i.test(w)));
    const box = layout.elements.find((e) => e.ea_guid === a.ea_guid);
    assert.deepEqual(box.geometry, { left: 0, top: 80, right: 160, bottom: 0 });
    assert.equal(box.description, undefined, 'layout read carries no semantics');
    const route = layout.relationships.find((r) => r.ea_guid === rel.ea_guid);
    assert.equal(route.route.path, '10:20;30:40');
    assert.deepEqual(route.route.points, [{ x: 10, y: 20 }, { x: 30, y: 40 }]);
    assert.equal(route.route.edge, 2);
    assert.equal(route.route.geometry, undefined, 'raw EA geometry is opt-in');
    assert.equal(route.description, undefined);
    assert.ok(sizeOf(layout) < 3000, `layout payload small (got ${sizeOf(layout)})`);
    assertCompact(layout);

    // name locator (human does not know the GUID)
    const byName = await callTool('qea_read_layout', { workspaceRoot: dir, name: 'Layout Focus View' });
    assert.equal(byName.diagram.ea_guid, diagram.ea_guid);

    const raw = await callTool('qea_read_layout', { workspaceRoot: dir, diagramGuid: diagram.ea_guid, raw: true });
    assert.equal(raw.relationships.find((r) => r.ea_guid === rel.ea_guid).route.geometry, 'EDGE=2;');

    // healthOnly is tiny and omits boxes/routes
    const health = await callTool('qea_read_layout', { workspaceRoot: dir, diagramGuid: diagram.ea_guid, healthOnly: true });
    assert.equal(health.layoutHealth.overlapCount, 1);
    assert.equal(health.elements, undefined);
    assert.equal(health.relationships, undefined);
    assert.ok(sizeOf(health) < 900, `healthOnly payload tiny (got ${sizeOf(health)})`);
    assertCompact(health);

    await assert.rejects(() => callTool('qea_read_layout', { workspaceRoot: dir, name: 'No Such Diagram' }), /diagram not found/);

    // canonical-projection diagram is flagged read-only
    const db = new DatabaseSync(path.join(dir, 'isolated.qea'));
    db.prepare('UPDATE t_diagram SET StyleEx=? WHERE ea_guid=?').run('schema_view_id=canonical-layout-view;', diagram.ea_guid);
    db.close();
    const canonical = await callTool('qea_read_layout', { workspaceRoot: dir, diagramGuid: diagram.ea_guid });
    assert.equal(canonical.diagram.provenance, 'canonical-projection');
    assert.equal(canonical.diagram.readOnly, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('S4 qea_apply_layout: lean layout write ack + layoutHealth, dryRun, canonical refusal', async () => {
  const { dir, pkg } = tmpWorkspace('qea-fast-apply-layout-');
  try {
    const diagram = (await callTool('qea_apply_mutations', {
      workspaceRoot: dir,
      mutations: [{ type: 'addDiagram', packageGuid: pkg.ea_guid, diagram: { name: 'Apply Layout View' } }],
    })).results[0].diagram;
    const a = (await callTool('qea_apply_mutations', {
      workspaceRoot: dir,
      mutations: [{ type: 'addElement', packageGuid: pkg.ea_guid, diagramGuid: diagram.ea_guid, geometry: { left: 0, top: 80, right: 160, bottom: 0 }, element: { name: 'Apply A', type: 'Business Object' } }],
    })).results[0].element;
    const b = (await callTool('qea_apply_mutations', {
      workspaceRoot: dir,
      mutations: [{ type: 'addElement', packageGuid: pkg.ea_guid, diagramGuid: diagram.ea_guid, geometry: { left: 0, top: 80, right: 160, bottom: 0 }, element: { name: 'Apply B', type: 'Business Object' } }],
    })).results[0].element;
    const before = await callTool('qea_read_layout', { workspaceRoot: dir, diagramGuid: diagram.ea_guid });

    // explicit box move via the dedicated lean interface
    const moved = await callTool('qea_apply_layout', {
      workspaceRoot: dir,
      diagramGuid: diagram.ea_guid,
      layout: { elements: [{ guid: a.ea_guid, geometry: { left: 400, top: 80, right: 560, bottom: 0 } }] },
    });
    assert.equal(moved.status, 'passed');
    assert.equal(moved.written, true);
    assert.equal(moved.operation, 'setDiagramLayout');
    assert.equal(moved.elements[0].geometry.left, 400);
    assert.equal(moved.layoutHealth.overlapCount, 0, 'write ack already reports resulting layoutHealth');
    assert.ok(moved.draftRevision && moved.draftRevision !== before.draftRevision, 'layout change advances draftRevision');
    assert.ok(sizeOf(moved) < 2500, `apply_layout ack is lean (got ${sizeOf(moved)})`);
    assertCompact(moved);

    const afterMove = await callTool('qea_read_layout', { workspaceRoot: dir, diagramGuid: diagram.ea_guid });
    assert.equal(afterMove.elements.find((e) => e.ea_guid === a.ea_guid).geometry.left, 400);

    // dryRun never persists
    const preview = await callTool('qea_apply_layout', {
      workspaceRoot: dir,
      diagramGuid: diagram.ea_guid,
      dryRun: true,
      layout: { elements: [{ guid: a.ea_guid, geometry: { left: 900, top: 80, right: 1060, bottom: 0 } }] },
    });
    assert.equal(preview.written, false);
    assert.equal(preview.dryRun, true);
    assert.equal((await callTool('qea_read_layout', { workspaceRoot: dir, diagramGuid: diagram.ea_guid })).elements.find((e) => e.ea_guid === a.ea_guid).geometry.left, 400);

    // relayout through the same lean interface
    const laid = await callTool('qea_apply_layout', { workspaceRoot: dir, diagramGuid: diagram.ea_guid, mode: 'relayout' });
    assert.equal(laid.status, 'passed');
    assert.equal(laid.operation, 'layoutDiagram');
    assert.equal(laid.mode, 'relayout');
    assert.equal(laid.elements, undefined, 'relayout ack omits the full box list');
    assert.equal(laid.layoutHealth.overlapCount, 0);
    assert.ok(sizeOf(laid) < 1500, `relayout ack is lean (got ${sizeOf(laid)})`);
    assertCompact(laid);

    await assert.rejects(() => callTool('qea_apply_layout', { workspaceRoot: dir, diagramGuid: diagram.ea_guid }), /requires mode|layout\.elements/);

    // canonical-projection diagrams remain read-only
    const db = new DatabaseSync(path.join(dir, 'isolated.qea'));
    db.prepare('UPDATE t_diagram SET StyleEx=? WHERE ea_guid=?').run('schema_view_id=canonical-apply-view;', diagram.ea_guid);
    db.close();
    await assert.rejects(() => callTool('qea_apply_layout', { workspaceRoot: dir, diagramGuid: diagram.ea_guid, mode: 'relayout' }), /canonical-owned/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('S5 qea_read_changes: reports only what changed since the previous draftRevision (add/update/move/route/remove)', async () => {
  const { dir, file, pkg } = tmpWorkspace('qea-fast-changes-');
  try {
    const diagram = (await callTool('qea_apply_mutations', {
      workspaceRoot: dir,
      mutations: [{ type: 'addDiagram', packageGuid: pkg.ea_guid, diagram: { name: 'Change Feed View' } }],
    })).results[0].diagram;
    const a = (await callTool('qea_apply_mutations', {
      workspaceRoot: dir,
      mutations: [{ type: 'addElement', packageGuid: pkg.ea_guid, diagramGuid: diagram.ea_guid, geometry: { left: 0, top: 80, right: 160, bottom: 0 }, element: { name: 'Feed A', type: 'Business Object', description: 'initial' } }],
    })).results[0].element;
    const b = (await callTool('qea_apply_mutations', {
      workspaceRoot: dir,
      mutations: [{ type: 'addElement', packageGuid: pkg.ea_guid, diagramGuid: diagram.ea_guid, geometry: { left: 220, top: 80, right: 380, bottom: 0 }, element: { name: 'Feed B', type: 'Business Object' } }],
    })).results[0].element;
    const rel = (await callTool('qea_apply_mutations', {
      workspaceRoot: dir,
      mutations: [{ type: 'addRelationship', diagramGuid: diagram.ea_guid, relationship: { name: 'feeds', type: 'Association', sourceGuid: a.ea_guid, targetGuid: b.ea_guid } }],
    })).results[0].relationship;

    const baseline = await callTool('qea_read_layout', { workspaceRoot: dir, diagramGuid: diagram.ea_guid });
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

    // human moves an element box
    db = new DatabaseSync(file);
    db.prepare('UPDATE t_diagramobjects SET RectLeft=? WHERE Object_ID=(SELECT Object_ID FROM t_object WHERE ea_guid=?)').run(500, a.ea_guid);
    db.close();
    const deltaMove = await callTool('qea_read_changes', { workspaceRoot: dir, since: r2 });
    const moveChange = deltaMove.changes.updated.find((c) => c.kind === 'layout-element' && c.elementGuid === a.ea_guid);
    assert.ok(moveChange, 'element geometry change appears as layout-element');
    assert.equal(moveChange.diagramGuid, diagram.ea_guid);
    assert.equal(moveChange.name, 'Feed A');
    assert.equal(moveChange.changes.geometry.to.left, 500);
    const r3 = deltaMove.draftRevision;

    // human reroutes a relationship
    db = new DatabaseSync(file);
    db.prepare('UPDATE t_diagramlinks SET Path=? WHERE ConnectorID=(SELECT Connector_ID FROM t_connector WHERE ea_guid=?)').run('55:66;77:88', rel.ea_guid);
    db.close();
    const deltaRoute = await callTool('qea_read_changes', { workspaceRoot: dir, since: r3 });
    const routeChange = deltaRoute.changes.updated.find((c) => c.kind === 'layout-relationship' && c.relationshipGuid === rel.ea_guid);
    assert.ok(routeChange, 'connector route change appears as layout-relationship');
    assert.deepEqual(routeChange.changes.path, { from: '', to: '55:66;77:88' });
    const r4 = deltaRoute.draftRevision;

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

test('S8 qea_read_changes includeLayout:false isolates semantic delta and points unknown baseline at budgeted digest', async () => {
  const { dir, file, pkg } = tmpWorkspace('qea-fast-semantic-delta-');
  try {
    const diagram = (await callTool('qea_apply_mutations', {
      workspaceRoot: dir,
      mutations: [{ type: 'addDiagram', packageGuid: pkg.ea_guid, diagram: { name: 'Semantic Delta View' } }],
    })).results[0].diagram;
    const a = (await callTool('qea_apply_mutations', {
      workspaceRoot: dir,
      mutations: [{ type: 'addElement', packageGuid: pkg.ea_guid, diagramGuid: diagram.ea_guid, geometry: { left: 0, top: 80, right: 160, bottom: 0 }, element: { name: 'Semantic A', type: 'Business Object', description: 'before' } }],
    })).results[0].element;
    const baseline = await callTool('qea_read_layout', { workspaceRoot: dir, diagramGuid: diagram.ea_guid });
    const r0 = baseline.draftRevision;

    // human moves a box only: semantic review sees no semantic change and knows layout churn was omitted
    let db = new DatabaseSync(file);
    db.prepare('UPDATE t_diagramobjects SET RectLeft=? WHERE Object_ID=(SELECT Object_ID FROM t_object WHERE ea_guid=?)').run(640, a.ea_guid);
    db.close();
    const layoutOnly = await callTool('qea_read_changes', { workspaceRoot: dir, since: r0, includeLayout: false });
    assert.equal(layoutOnly.baselineKnown, true);
    assert.equal(layoutOnly.unchanged, false, 'revision still advances on layout change');
    assert.equal(layoutOnly.semanticUnchanged, true);
    assert.equal(layoutOnly.layoutChangesOmitted, 1);
    assert.deepEqual(layoutOnly.changes, { added: [], updated: [], removed: [] });
    const r1 = layoutOnly.draftRevision;

    // default includes layout changes (backward compatible)
    const withLayout = await callTool('qea_read_changes', { workspaceRoot: dir, since: r0 });
    assert.equal(withLayout.changes.updated.length, 1);
    assert.equal(withLayout.changes.updated[0].kind, 'layout-element');

    // human edits a description: semantic review receives the update
    db = new DatabaseSync(file);
    db.prepare('UPDATE t_object SET Note=? WHERE ea_guid=?').run('after', a.ea_guid);
    db.close();
    const semantic = await callTool('qea_read_changes', { workspaceRoot: dir, since: r1, includeLayout: false });
    assert.equal(semantic.semanticUnchanged, false);
    assert.equal(semantic.layoutChangesOmitted, 0);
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
    const baseline = await callTool('qea_read_layout', { workspaceRoot: dir, diagramGuid: diagram.ea_guid, sessionId: 'session-A' });
    const r0 = baseline.draftRevision;
    assert.ok(r0);

    const db = new DatabaseSync(file);
    db.prepare('UPDATE t_object SET Note=? WHERE ea_guid=?').run('after', element.ea_guid);
    db.close();
    const current = await callTool('qea_read_layout', { workspaceRoot: dir, diagramGuid: diagram.ea_guid });
    const r1 = current.draftRevision;
    assert.notEqual(r0, r1);

    const runChild = (args, envOverride = {}) => {
      const serverPath = path.join(ROOT, 'argo', 'scripts', 'systemarchitecture-mcp-server.js');
      const script = [
        `const { callTool } = require(${JSON.stringify(serverPath)});`,
        `(async () => {`,
        `  const r = await callTool('qea_read_changes', ${JSON.stringify(args)});`,
        `  console.log(JSON.stringify({ status: r.status, baselineKnown: r.baselineKnown, baselineSource: r.baselineSource, reset: r.reset, unchanged: r.unchanged, semanticUnchanged: r.semanticUnchanged, changes: r.changes, sessionEnded: r.sessionEnded, cleared: r.cleared }));`,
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
      { workspaceRoot: dir, since: r0, includeLayout: false },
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
    const otherSessionInProcess = await callTool('qea_read_changes', { workspaceRoot: dir, since: r0, includeLayout: false, sessionId: 'session-B' });
    assert.equal(otherSessionInProcess.baselineKnown, false);
    assert.equal(otherSessionInProcess.reset, true);
    const childOtherSession = runChild({ workspaceRoot: dir, since: r0, includeLayout: false, sessionId: 'session-B' });
    assert.equal(childOtherSession.baselineKnown, false, 'different session cannot read session-A baseline');

    // unchanged short-circuit: revision equality needs no cached baseline (e.g. fresh process + fresh session)
    const childRevisionMatch = runChild({ workspaceRoot: dir, since: r1, includeLayout: false, sessionId: 'session-C' });
    assert.equal(childRevisionMatch.status, 'passed');
    assert.equal(childRevisionMatch.baselineKnown, true);
    assert.equal(childRevisionMatch.baselineSource, 'revision-match');
    assert.equal(childRevisionMatch.unchanged, true);
    assert.equal(childRevisionMatch.semanticUnchanged, true);
    assert.deepEqual(childRevisionMatch.changes, { added: [], updated: [], removed: [] });

    // endSession clears both memory and sidecar immediately
    const ended = await callTool('qea_read_changes', { workspaceRoot: dir, sessionId: 'session-A', endSession: true });
    assert.equal(ended.status, 'passed');
    assert.equal(ended.sessionEnded, true);
    assert.ok(ended.cleared >= 1, 'endSession reports cleared cache entries');
    const afterEndInProcess = await callTool('qea_read_changes', { workspaceRoot: dir, since: r0, includeLayout: false, sessionId: 'session-A' });
    assert.equal(afterEndInProcess.baselineKnown, false, 'ended session baseline is gone from memory and sidecar');
    const childAfterEnd = runChild({ workspaceRoot: dir, since: r0, includeLayout: false, sessionId: 'session-A' });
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
    const layout = await measure('qea_read_layout', () => callTool('qea_read_layout', { workspaceRoot: dir, diagramGuid }), 2500, 40000);
    assert.equal(layout.elements.length, nodeCount);
    assert.equal(layout.relationships.length, nodeCount - 1);
    await measure('qea_read_layout healthOnly', () => callTool('qea_read_layout', { workspaceRoot: dir, diagramGuid, healthOnly: true }), 1500, 1500);

    // one-element move -> tiny delta
    const baselineRevision = layout.draftRevision;
    const moveDb = new DatabaseSync(file);
    moveDb.prepare('UPDATE t_diagramobjects SET RectLeft=? WHERE Object_ID=(SELECT Object_ID FROM t_object WHERE ea_guid=?)').run(7777, elementGuids[0]);
    moveDb.close();
    const delta = await measure('qea_read_changes (1 moved node)', () => callTool('qea_read_changes', { workspaceRoot: dir, since: baselineRevision }), 2000, 2000);
    assert.equal(delta.changes.updated.length, 1);
    assert.equal(delta.changes.updated[0].kind, 'layout-element');

    // relayout write ack stays lean + actionable
    const laid = await measure('qea_apply_layout relayout', () => callTool('qea_apply_layout', { workspaceRoot: dir, diagramGuid, mode: 'relayout' }), 3000, 2500);
    assert.equal(laid.layoutHealth.overlapCount, 0);
    assert.equal(laid.elements, undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('S10 qea_read_changes: diagram membership/link diffs are compact added/removed deltas, not full arrays', async () => {
  const { dir, file, pkg } = tmpWorkspace('qea-fast-diagram-delta-');
  try {
    const diagram = (await callTool('qea_apply_mutations', {
      workspaceRoot: dir,
      mutations: [{ type: 'addDiagram', packageGuid: pkg.ea_guid, diagram: { name: 'Compact Delta View' } }],
    })).results[0].diagram;
    const a = (await callTool('qea_apply_mutations', {
      workspaceRoot: dir,
      mutations: [{ type: 'addElement', packageGuid: pkg.ea_guid, diagramGuid: diagram.ea_guid, geometry: { left: 0, top: 80, right: 160, bottom: 0 }, element: { name: 'Compact A', type: 'Business Object' } }],
    })).results[0].element;
    const b = (await callTool('qea_apply_mutations', {
      workspaceRoot: dir,
      mutations: [{ type: 'addElement', packageGuid: pkg.ea_guid, diagramGuid: diagram.ea_guid, geometry: { left: 220, top: 80, right: 380, bottom: 0 }, element: { name: 'Compact B', type: 'Business Object' } }],
    })).results[0].element;
    const rel = (await callTool('qea_apply_mutations', {
      workspaceRoot: dir,
      mutations: [{ type: 'addRelationship', diagramGuid: diagram.ea_guid, relationship: { name: 'compact link', type: 'Association', sourceGuid: a.ea_guid, targetGuid: b.ea_guid } }],
    })).results[0].relationship;
    const baseline = await callTool('qea_read_layout', { workspaceRoot: dir, diagramGuid: diagram.ea_guid });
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

    const delta1 = await callTool('qea_read_changes', { workspaceRoot: dir, since: r0, includeLayout: false });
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
    const delta2 = await callTool('qea_read_changes', { workspaceRoot: dir, since: r1, includeLayout: false });
    const diagramChange2 = delta2.changes.updated.find((c) => c.kind === 'diagram' && c.ea_guid === diagram.ea_guid);
    assert.ok(diagramChange2, 'diagram membership removal appears in the semantic delta');
    assert.deepEqual(diagramChange2.changes.members.added, []);
    assert.deepEqual(diagramChange2.changes.members.removed, [a.ea_guid]);
    assert.ok(!('links' in diagramChange2.changes), 'unchanged links are not re-sent');
    assert.ok(diagramChange2.changes.members.added.length + diagramChange2.changes.members.removed.length === 1, 'membership removal is exact');
    const r2 = delta2.draftRevision;

    // membership set unchanged, only order changes: compact order carry keeps the sequence exact
    db = new DatabaseSync(file);
    const remaining = db.prepare('SELECT o.ea_guid AS guid FROM t_diagramobjects d JOIN t_object o ON o.Object_ID=d.Object_ID WHERE d.Diagram_ID=? ORDER BY d.Sequence').all(diagramId).map((row) => row.guid);
    const reversed = [...remaining].reverse();
    reversed.forEach((guid, index) => {
      db.prepare('UPDATE t_diagramobjects SET Sequence=? WHERE Diagram_ID=? AND Object_ID=(SELECT Object_ID FROM t_object WHERE ea_guid=?)').run(index + 1, diagramId, guid);
    });
    db.close();
    const delta3 = await callTool('qea_read_changes', { workspaceRoot: dir, since: r2, includeLayout: false });
    const diagramChange3 = delta3.changes.updated.find((c) => c.kind === 'diagram' && c.ea_guid === diagram.ea_guid);
    assert.ok(diagramChange3, 'member reorder appears in the semantic delta');
    assert.deepEqual(diagramChange3.changes.members.added, []);
    assert.deepEqual(diagramChange3.changes.members.removed, []);
    assert.deepEqual(diagramChange3.changes.members.order, reversed, 'reorder carries the exact sequence');
    const semantic = await callTool('qea_read_model', { workspaceRoot: dir, kind: 'diagram', guid: diagram.ea_guid });
    assert.deepEqual(semantic.diagram.elements.map((e) => e.ea_guid), reversed, 'semantic read matches the reconstructible order');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('S0 schema: the split QEA fast-interface tools are advertised with focused contracts', () => {
  const readModel = TOOLS.find((tool) => tool.name === 'qea_read_model');
  const readLayout = TOOLS.find((tool) => tool.name === 'qea_read_layout');
  const applyLayout = TOOLS.find((tool) => tool.name === 'qea_apply_layout');
  const find = TOOLS.find((tool) => tool.name === 'qea_find');
  const changes = TOOLS.find((tool) => tool.name === 'qea_read_changes');
  assert.ok(readModel && readLayout && applyLayout && find && changes);
  assert.ok(readModel.inputSchema.properties.detail);
  assert.ok(readModel.inputSchema.properties.detail.enum.includes('digest'));
  assert.ok(readModel.inputSchema.properties.budgetTokens);
  assert.ok(readModel.inputSchema.properties.sessionId);
  assert.match(readModel.description, /detail:"digest"/);
  assert.match(readModel.description, /budgetTokens/);
  assert.match(readModel.description, /ARGO_QEA_SESSION_ID/);
  assert.match(readModel.description, /NO geometry\/routes\/layoutHealth/);
  assert.ok(readLayout.inputSchema.properties.healthOnly);
  assert.ok(readLayout.inputSchema.properties.raw);
  assert.ok(applyLayout.inputSchema.properties.mode);
  assert.ok(applyLayout.inputSchema.properties.layout);
  assert.ok(find.inputSchema.properties.query);
  assert.ok(changes.inputSchema.properties.since);
  assert.ok(changes.inputSchema.properties.includeLayout);
  assert.ok(changes.inputSchema.properties.sessionId);
  assert.ok(changes.inputSchema.properties.endSession);
  assert.match(changes.description, /ARGO_QEA_SESSION_ID/);
  assert.match(changes.description, /endSession/);
  assert.match(changes.description, /baselineKnown:false/);
});
