'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const ROOT = path.resolve(__dirname, '..');
const TEMPLATE = path.join(ROOT, 'argo', 'defaults', 'EA-model-template.qea');
const modeler = require(path.join(ROOT, 'scripts', 'modeler-qea.js'));
const { createModelerService } = require(path.join(ROOT, 'scripts', 'modeler-service.js'));
const layout = require(path.join(ROOT, 'argo', 'scripts', 'ea-diagram-layout.js'));

const EA_PATH_RE = /^-?\d+:-?\d+(;-?\d+:-?\d+)*$/;

function tmpWorkspace(prefix, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const file = path.join(dir, 'isolated.qea');
  fs.copyFileSync(TEMPLATE, file);
  if (options.customSchema) {
    fs.cpSync(path.join(ROOT, '.argo', 'schema'), path.join(dir, '.argo', 'schema'), { recursive: true });
  }
  return { dir, file };
}

function rootPackageGuid(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  const row = db.prepare('SELECT ea_guid FROM t_package WHERE Parent_ID=0 ORDER BY Package_ID LIMIT 1').get();
  db.close();
  return row.ea_guid;
}

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function assertEaRects(positions, label) {
  for (const [id, rect] of Object.entries(positions)) {
    assert.ok(rect.right > rect.left, `${label}: ${id} left<right`);
    assert.ok(rect.top > rect.bottom, `${label}: ${id} top>bottom (EA y grows up)`);
  }
}

function assertNoOverlaps(positions, label) {
  const entries = Object.entries(positions);
  for (let i = 0; i < entries.length; i++) {
    for (let j = i + 1; j < entries.length; j++) {
      assert.equal(layout.rectsOverlap(entries[i][1], entries[j][1]), false, `${label}: ${entries[i][0]} overlaps ${entries[j][0]}`);
    }
  }
}

function assertOrthogonal(points, label) {
  assert.ok(points.length >= 2, `${label}: route has at least two points`);
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1];
    const b = points[i];
    assert.ok(a.x === b.x || a.y === b.y, `${label}: segment ${i - 1}->${i} (${a.x},${a.y})->(${b.x},${b.y}) is orthogonal`);
  }
}

async function createViewFixture(prefix, options = {}) {
  const { dir, file } = tmpWorkspace(prefix, options);
  const context = modeler.loadModelerSchema(dir);
  const pkg = rootPackageGuid(file);
  const created = await modeler.applyModelerMutations({
    qeaPath: file,
    workspaceRoot: dir,
    context,
    mutations: [{ type: 'addDiagram', packageGuid: pkg, diagram: { name: 'T3 View', type: 'Logical' } }],
  });
  return { dir, file, context, pkg, diagramGuid: created.results[0].diagram.ea_guid };
}

function snapshotSemanticTables(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const snapshot = {};
    for (const [table, columns] of [
      ['t_package', 'Package_ID,Parent_ID,Name,Notes,ea_guid'],
      ['t_object', 'Object_ID,Object_Type,Name,Alias,Note,Package_ID,Stereotype,Status,ea_guid'],
      ['t_connector', 'Connector_ID,Name,Direction,Notes,Connector_Type,Stereotype,Start_Object_ID,End_Object_ID,ea_guid'],
      ['t_diagram', 'Diagram_ID,Package_ID,Diagram_Type,Name,Notes,Stereotype,StyleEx,ea_guid'],
    ]) {
      snapshot[table] = db.prepare(`SELECT ${columns} FROM ${table} ORDER BY 1`).all().map((row) => ({ ...row }));
    }
    return snapshot;
  } finally {
    db.close();
  }
}

test('T3 layout engine: layered/force/grid deterministic switchable layouts respect EA coordinates', () => {
  const nodes = [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }, { id: 'e' }];
  const edges = [
    { source: 'a', target: 'b' },
    { source: 'b', target: 'c' },
    { source: 'a', target: 'd' },
    { source: 'd', target: 'e' },
  ];
  const results = {};
  for (const algorithm of ['layered', 'force', 'grid']) {
    const first = layout.layoutDiagramNodes({ nodes, edges, mode: 'relayout', options: { layout: algorithm } });
    const second = layout.layoutDiagramNodes({ nodes, edges, mode: 'relayout', options: { layout: algorithm } });
    assert.deepEqual(first, second, `${algorithm} layout is deterministic`);
    assert.equal(first.layout, algorithm);
    assert.equal(Object.keys(first.positions).length, nodes.length);
    assertEaRects(first.positions, algorithm);
    assertNoOverlaps(first.positions, algorithm);
    results[algorithm] = first.positions;
  }
  assert.notDeepEqual(results.layered, results.force, 'force layout is a distinct switchable mode');
  assert.notDeepEqual(results.layered, results.grid, 'grid layout is a distinct switchable mode');
  assert.throws(() => layout.layoutDiagramNodes({ nodes, edges, options: { layout: 'bogus' } }), /layout must be one of/);
});

test('T3 layout engine: orthogonal router emits axis-aligned x:y;x:y routes for every relative position', () => {
  const source = { left: 0, top: 100, right: 180, bottom: 10 };
  const targets = {
    right: { left: 260, top: 120, right: 440, bottom: 30 },
    left: { left: -300, top: 120, right: -120, bottom: 30 },
    below: { left: 20, top: 0, right: 200, bottom: -90 },
    above: { left: 20, top: 300, right: 200, bottom: 210 },
    diagonal: { left: 400, top: 400, right: 580, bottom: 310 },
  };
  for (const [label, target] of Object.entries(targets)) {
    const points = layout.routeOrthogonal(source, target);
    assertOrthogonal(points, label);
    const serialized = layout.serializeRoutePoints(points);
    assert.match(serialized, EA_PATH_RE, `${label}: EA Path serialization`);
    assert.deepEqual(points, layout.routeOrthogonal(source, target), `${label}: router deterministic`);
  }
});

test('T3 view management: diagram CRUD, EA diagram types, membership and link add/remove persist in .qea', async () => {
  const { dir, file, context, pkg, diagramGuid } = await createViewFixture('modeler-t3-views-');
  try {
    await assert.rejects(
      () => modeler.applyModelerMutations({
        qeaPath: file, workspaceRoot: dir, context,
        mutations: [{ type: 'addDiagram', packageGuid: pkg, diagram: { name: 'Bad Type', type: 'NotAnEaDiagramType' } }],
      }),
      /EA diagram types/,
    );

    const second = await modeler.applyModelerMutations({
      qeaPath: file, workspaceRoot: dir, context,
      mutations: [{ type: 'addDiagram', packageGuid: pkg, diagram: { name: 'Class View', type: 'Class', description: 'draft class view' } }],
    });
    const secondGuid = second.results[0].diagram.ea_guid;
    assert.equal(second.results[0].diagram.type, 'Class');

    const elements = await modeler.applyModelerMutations({
      qeaPath: file, workspaceRoot: dir, context,
      mutations: [
        { type: 'addElement', packageGuid: pkg, element: { name: 'Alpha', type: 'Business Actor' } },
        { type: 'addElement', packageGuid: pkg, element: { name: 'Beta', type: 'Business Object' } },
      ],
    });
    const [alphaGuid, betaGuid] = elements.results.map((entry) => entry.element.ea_guid);
    const rel = await modeler.applyModelerMutations({
      qeaPath: file, workspaceRoot: dir, context,
      mutations: [{ type: 'addRelationship', relationship: { name: 'uses', type: 'Association', sourceGuid: alphaGuid, targetGuid: betaGuid } }],
    });
    const relGuid = rel.results[0].relationship.ea_guid;

    const membership = await modeler.applyModelerMutations({
      qeaPath: file, workspaceRoot: dir, context,
      mutations: [
        { type: 'addExistingElementToDiagram', diagramGuid: secondGuid, guid: alphaGuid, geometry: { left: 20, top: 120, right: 200, bottom: 30 } },
        { type: 'addExistingElementToDiagram', diagramGuid: secondGuid, guid: betaGuid, geometry: { left: 320, top: 120, right: 500, bottom: 30 } },
        { type: 'addExistingRelationshipToDiagram', diagramGuid: secondGuid, guid: relGuid },
      ],
    });
    assert.equal(membership.results[2].created, true);
    assert.match(membership.results[2].path, EA_PATH_RE, 'adding a link without explicit path auto-routes it');
    assertOrthogonal(membership.results[2].points, 'auto route on link add');

    const renamed = await modeler.applyModelerMutations({
      qeaPath: file, workspaceRoot: dir, context,
      mutations: [{ type: 'updateDiagram', guid: secondGuid, patch: { name: 'Class View Renamed', description: 'updated', type: 'Component' } }],
    });
    assert.equal(renamed.results[0].diagram.name, 'Class View Renamed');
    assert.equal(renamed.results[0].diagram.type, 'Component');
    assert.equal(renamed.results[0].diagram.description, 'updated');

    // Reopen from disk through a fresh read: everything persisted in EA tables.
    const reopened = modeler.readModelerModel(file, { typeMapping: context.typeMapping });
    const view = reopened.diagrams.find((entry) => entry.ea_guid === secondGuid);
    assert.equal(view.name, 'Class View Renamed');
    assert.equal(view.type, 'Component');
    assert.deepEqual(view.geometry.elements.map((entry) => entry.ea_guid).sort(), [alphaGuid, betaGuid].sort());
    assert.equal(view.geometry.links.length, 1);
    assert.match(view.geometry.links[0].path, EA_PATH_RE);
    assertOrthogonal(view.geometry.links[0].points, 'persisted link route');

    const db = new DatabaseSync(file, { readOnly: true });
    assert.equal(db.prepare('SELECT Diagram_Type FROM t_diagram WHERE ea_guid=?').get(secondGuid).Diagram_Type, 'Component');
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM t_diagramobjects WHERE Diagram_ID=(SELECT Diagram_ID FROM t_diagram WHERE ea_guid=?)').get(secondGuid).count, 2);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM t_diagramlinks WHERE DiagramID=(SELECT Diagram_ID FROM t_diagram WHERE ea_guid=?)').get(secondGuid).count, 1);
    db.close();

    await modeler.applyModelerMutations({
      qeaPath: file, workspaceRoot: dir, context,
      mutations: [
        { type: 'removeExistingRelationshipFromDiagram', diagramGuid: secondGuid, guid: relGuid },
        { type: 'removeExistingElementFromDiagram', diagramGuid: secondGuid, guid: betaGuid },
      ],
    });
    const afterRemove = modeler.readModelerModel(file, { typeMapping: context.typeMapping }).diagrams.find((entry) => entry.ea_guid === secondGuid);
    assert.equal(afterRemove.geometry.links.length, 0);
    assert.deepEqual(afterRemove.geometry.elements.map((entry) => entry.ea_guid), [alphaGuid]);

    await modeler.applyModelerMutations({
      qeaPath: file, workspaceRoot: dir, context,
      mutations: [{ type: 'removeDiagram', guid: secondGuid }],
    });
    const remaining = modeler.readModelerModel(file, { typeMapping: context.typeMapping });
    assert.equal(remaining.diagrams.some((entry) => entry.ea_guid === secondGuid), false);
    assert.ok(remaining.diagrams.some((entry) => entry.ea_guid === diagramGuid), 'other diagrams survive');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T3 auto layout + routing: switchable layouts persist EA geometry and routes survive reopen', async () => {
  const { dir, file, context, pkg, diagramGuid } = await createViewFixture('modeler-t3-layout-');
  try {
    const elements = await modeler.applyModelerMutations({
      qeaPath: file, workspaceRoot: dir, context,
      mutations: [
        { type: 'addElement', packageGuid: pkg, diagramGuid, geometry: { left: 0, top: 100, right: 180, bottom: 10 }, element: { name: 'A', type: 'Business Actor' } },
        { type: 'addElement', packageGuid: pkg, diagramGuid, geometry: { left: 0, top: 100, right: 180, bottom: 10 }, element: { name: 'B', type: 'Business Object' } },
        { type: 'addElement', packageGuid: pkg, diagramGuid, geometry: { left: 0, top: 100, right: 180, bottom: 10 }, element: { name: 'C', type: 'Application Component' } },
        { type: 'addElement', packageGuid: pkg, diagramGuid, geometry: { left: 0, top: 100, right: 180, bottom: 10 }, element: { name: 'D', type: 'Node' } },
      ],
    });
    const [a, b, c, d] = elements.results.map((entry) => entry.element.ea_guid);
    const relationships = await modeler.applyModelerMutations({
      qeaPath: file, workspaceRoot: dir, context,
      mutations: [
        { type: 'addRelationship', diagramGuid, mode: 2, relationship: { name: 'a-b', type: 'Association', sourceGuid: a, targetGuid: b } },
        { type: 'addRelationship', diagramGuid, mode: 2, relationship: { name: 'b-c', type: 'Association', sourceGuid: b, targetGuid: c } },
        { type: 'addRelationship', diagramGuid, mode: 2, relationship: { name: 'a-d', type: 'Association', sourceGuid: a, targetGuid: d } },
      ],
    });
    const relGuids = relationships.results.map((entry) => entry.relationship.ea_guid);
    for (const entry of relationships.results) {
      assert.ok(entry.route, 'relationship auto-routes when path is omitted');
      assert.match(entry.route.path, EA_PATH_RE);
      assertOrthogonal(entry.route.points, 'addRelationship auto route');
    }

    const layered = await modeler.applyModelerMutations({
      qeaPath: file, workspaceRoot: dir, context,
      mutations: [{ type: 'layoutDiagram', diagramGuid, mode: 'relayout', layout: 'layered', route: true }],
    });
    const layeredPositions = layered.results[0].positions;
    assert.equal(layered.results[0].layout, 'layered');
    assert.equal(Object.keys(layeredPositions).length, 4);
    assertEaRects(layeredPositions, 'layered');
    assertNoOverlaps(layeredPositions, 'layered');
    assert.equal(Object.keys(layered.results[0].routes).length, 3);
    for (const route of Object.values(layered.results[0].routes)) {
      assert.match(route.path, EA_PATH_RE);
      assertOrthogonal(route.points, 'layered route');
    }

    const forceFirst = await modeler.applyModelerMutations({
      qeaPath: file, workspaceRoot: dir, context,
      mutations: [{ type: 'layoutDiagram', diagramGuid, mode: 'relayout', layout: 'force', route: true }],
    });
    const forceSecond = await modeler.applyModelerMutations({
      qeaPath: file, workspaceRoot: dir, context,
      mutations: [{ type: 'layoutDiagram', diagramGuid, mode: 'relayout', layout: 'force', route: true }],
    });
    assert.equal(forceFirst.results[0].layout, 'force');
    assert.deepEqual(forceFirst.results[0].positions, forceSecond.results[0].positions, 'force layout is deterministic across runs');
    assert.notDeepEqual(layeredPositions, forceFirst.results[0].positions, 'layout algorithm is switchable');
    assertEaRects(forceFirst.results[0].positions, 'force');
    assertNoOverlaps(forceFirst.results[0].positions, 'force');

    const grid = await modeler.applyModelerMutations({
      qeaPath: file, workspaceRoot: dir, context,
      mutations: [{ type: 'layoutDiagram', diagramGuid, mode: 'relayout', layout: 'grid', route: true }],
    });
    assert.equal(grid.results[0].layout, 'grid');
    assertEaRects(grid.results[0].positions, 'grid');
    assertNoOverlaps(grid.results[0].positions, 'grid');

    // Reopen the .qea: boxes and routes match the last layout exactly.
    const reopened = modeler.readModelerModel(file, { typeMapping: context.typeMapping }).diagrams.find((entry) => entry.ea_guid === diagramGuid);
    for (const [guid, rect] of Object.entries(grid.results[0].positions)) {
      assert.deepEqual(reopened.geometry.elements.find((entry) => entry.ea_guid === guid).geometry, rect, 'reopened box geometry matches persisted layout');
    }
    const db = new DatabaseSync(file, { readOnly: true });
    for (const relGuid of relGuids) {
      const link = reopened.geometry.links.find((entry) => entry.ea_guid === relGuid);
      assert.match(link.path, EA_PATH_RE);
      assertOrthogonal(link.points, 'reopened route');
      const raw = db.prepare('SELECT Path,Geometry FROM t_diagramlinks WHERE DiagramID=(SELECT Diagram_ID FROM t_diagram WHERE ea_guid=?) AND ConnectorID=(SELECT Connector_ID FROM t_connector WHERE ea_guid=?)').get(diagramGuid, relGuid);
      assert.equal(raw.Path, link.path, 'Path is stored in EA t_diagramlinks.Path');
      assert.equal(raw.Geometry, 'EDGE=1;', 'Geometry carries the EA EDGE route token');
    }
    db.close();

    // Explicit paths are preserved unless reroute is requested; routeDiagram re-routes after a move.
    await modeler.applyModelerMutations({
      qeaPath: file, workspaceRoot: dir, context,
      mutations: [{ type: 'setRelationshipGeometry', diagramGuid, guid: relGuids[0], path: '11:12;13:14' }],
    });
    await modeler.applyModelerMutations({
      qeaPath: file, workspaceRoot: dir, context,
      mutations: [{ type: 'layoutDiagram', diagramGuid, mode: 'relayout', layout: 'layered' }],
    });
    let current = modeler.readModelerModel(file, { typeMapping: context.typeMapping }).diagrams.find((entry) => entry.ea_guid === diagramGuid);
    assert.equal(current.geometry.links.find((entry) => entry.ea_guid === relGuids[0]).path, '11:12;13:14', 'layout preserves explicit user route');
    await modeler.applyModelerMutations({
      qeaPath: file, workspaceRoot: dir, context,
      mutations: [{ type: 'setElementGeometry', diagramGuid, guid: a, geometry: { left: 700, top: -300, right: 880, bottom: -390 } }],
    });
    const rerouted = await modeler.applyModelerMutations({
      qeaPath: file, workspaceRoot: dir, context,
      mutations: [{ type: 'routeDiagram', diagramGuid, reroute: true }],
    });
    assert.equal(Object.keys(rerouted.results[0].routes).length, 3);
    assertOrthogonal(rerouted.results[0].routes[relGuids[0]].points, 'routeDiagram after move');
    current = modeler.readModelerModel(file, { typeMapping: context.typeMapping }).diagrams.find((entry) => entry.ea_guid === diagramGuid);
    assert.equal(current.geometry.links.find((entry) => entry.ea_guid === relGuids[0]).path, rerouted.results[0].routes[relGuids[0]].path);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

for (const [members, visible, tree] of [[6, 6, ''], [7, 6, 'OR'], [6, 7, 'OR']]) {
  test(`GIVEN ${members} elements and ${visible} visible links WHEN laying out THEN fresh Custom becomes ${tree || 'Direct'} and manual bends survive`, async t => {
    const { dir, file, context, pkg, diagramGuid } = await createViewFixture('modeler-line-policy-');
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const apply = (...mutations) => modeler.applyModelerMutations({
      qeaPath: file, workspaceRoot: dir, context,
      mutations: mutations.map(m => ({ diagramGuid, ...m })),
    });
    const created = await apply(...Array.from({ length: members }, (_, i) => ({
      type: 'addElement', packageGuid: pkg, element: { name: 'Node ' + i, type: 'Application Component' },
      geometry: { left: i * 300, right: i * 300 + 160, top: -60, bottom: -140 },
    })));
    const ids = created.results.map(r => r.element.ea_guid);
    const edges = [[0,1],[1,2],[2,3],[3,4],[4,5],[0,5],[0,2],[0,3]];
    const links = await apply(...edges.slice(0, visible + 1).map(([a,b], i) => ({
      type: 'addRelationship', hidden: i === visible, ...(i === 2 ? { mode: 1 } : {}),
      relationship: { name: 'Edge ' + i, type: 'Association', sourceGuid: ids[a], targetGuid: ids[b] },
    })));
    const guids = links.results.map(r => r.relationship.ea_guid);
    const read = () => {
      const diagram = modeler.readModelerModel(file, { typeMapping: context.typeMapping })
        .diagrams.find(d => d.ea_guid === diagramGuid);
      return guids.map(guid => diagram.geometry.links.find(l => l.ea_guid === guid));
    };
    const initial = read();
    assert.equal(initial[0].mode, 3);
    assert.equal(initial[0].tree, '');
    assert.deepEqual(initial[0].points, []);
    assert.equal(initial[2].mode, 1);
    assert.equal(initial[visible].hidden, true);
    await apply({ type: 'setRelationshipGeometry', guid: guids[1], mode: 3, points: [{ x: 530, y: -230 }] });
    await apply({ type: 'setRelationshipGeometry', guid: guids[5], geometry:'SX=80;SY=15;' });
    const endpoint = read()[5];
    const manual = read()[1];
    const layout = { type: 'layoutDiagram', mode: 'relayout', layout: 'grid' };
    await apply({ ...layout, route: false });
    assert.deepEqual(read()[0], initial[0]);
    await apply({ ...layout, route: true });
    const after = read();
    assert.deepEqual(after[5], endpoint);
    for (const i of [0, 3, 4]) {
      assert.equal(after[i].mode, tree ? 3 : 1);
      assert.equal(after[i].tree, tree);
      if (!tree) assert.deepEqual(after[i].points, []);
    }
    assert.deepEqual(after[1], manual);
    assert.deepEqual(after[2], initial[2]);
    assert.deepEqual(after[visible], initial[visible]);
  });
}

test('GIVEN EA link styles WHEN vertices move or routes change THEN auto reflows and custom bends, dock tokens and endpoint identities survive', async t => {
  const { dir, file, context, pkg, diagramGuid } = await createViewFixture('modeler-route-modes-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const apply = (...mutations) => modeler.applyModelerMutations({
    qeaPath: file, workspaceRoot: dir, context,
    mutations: mutations.map(m => ({ diagramGuid, ...m })),
  });
  const created = await apply(...['A', 'B', 'C'].map((name, i) => ({
    type: 'addElement', packageGuid: pkg, element: { name, type: 'Application Component' },
    geometry: { left: i * 300, right: i * 300 + 160, top: -60, bottom: -140 },
  })));
  const [a, b, c] = created.results.map(r => r.element.ea_guid);
  const links = await apply(...[[a, b], [b, c], [a, c]].map(([sourceGuid, targetGuid]) => ({
    type: 'addRelationship', mode: 2, relationship: { name: 'joins', sourceGuid, targetGuid, type: 'Association' },
  })));
  const [auto, custom, direct] = links.results.map(r => r.relationship.ea_guid);
  const read = guid => modeler.readModelerModel(file, { typeMapping: context.typeMapping }).diagrams
    .find(d => d.ea_guid === diagramGuid).geometry.links.find(l => l.ea_guid === guid);
  const set = (guid, args) => ({ type: 'setRelationshipGeometry', guid, ...args });
  const oldStyle = 'Mode=3;EOID=1234;Color=-1;TREE=OS;LWidth=2;';
  const oldGeometry = 'EDGE=4;SX=5;SY=-8;EX=1;EY=4;$LLB=;LLT=HDN=0;';
  const bends = [{ x: 530, y: -230 }];
  await apply(set(custom, { style: oldStyle, geometry: oldGeometry, points: bends }), set(direct, { mode: 1 }));
  const original = read(auto);
  const bypass = read(direct);
  await apply(set(direct, { mode: 2 }));
  const detour = read(direct).points;
  assertOrthogonal(detour, 'auto obstacle detour');
  assert.ok(detour.length > 2, 'the third box between A and C blocks their centerline');
  for (let i = 1; i < detour.length; i++) {
    const p = detour[i - 1], q = detour[i];
    assert.ok(Math.max(p.x, q.x) < 300 || Math.min(p.x, q.x) > 460 || Math.max(p.y, q.y) < -140 || Math.min(p.y, q.y) > -60);
  }
  await apply(set(direct, { style: bypass.style, geometry: bypass.geometry, path: bypass.path }));
  assert.deepEqual(read(direct), bypass, 'style snapshot restores direct line exactly');
  const otherGuid = (await apply({ type: 'addDiagram', packageGuid: pkg, diagram: { name: 'Independent links', type: 'Logical' } })).results[0].diagram.ea_guid;
  await apply(...[a, b].map((guid, i) => ({ type: 'addExistingElementToDiagram', diagramGuid: otherGuid, guid,
    geometry: { left: i * 300, right: i * 300 + 160, top: -60, bottom: -140 } })),
  { type: 'addExistingRelationshipToDiagram', diagramGuid: otherGuid, guid: auto, mode: 3, tree: 'LH', points: bends });
  const readOther = () => modeler.readModelerModel(file, { typeMapping: context.typeMapping }).diagrams
    .find(d => d.ea_guid === otherGuid).geometry.links[0];
  const other = readOther();
  assert.equal(other.mode, 3);
  assert.equal(other.tree, 'LH');
  const endpoints = snapshotSemanticTables(file);
  assert.equal(original.mode, 2);
  assert.equal(original.style, 'Mode=2;');
  assert.deepEqual(original.points, [{ x: 160, y: -100 }, { x: 300, y: -100 }]);
  assert.equal(read(custom).tree, 'OS');
  assert.equal(read(custom).edge, 4);
  assert.equal(read(direct).mode, 1);
  assert.equal(read(direct).path, '');
  await apply(set(custom, { mode: 3, points: bends, edge: 2 }));
  const edited = read(custom);
  assert.equal(edited.mode, 3);
  assert.equal(edited.tree, '');
  assert.equal(edited.style, oldStyle.replace('TREE=OS;', ''));
  assert.equal(edited.geometry, oldGeometry.replace('EDGE=4;', 'EDGE=2;'));
  const move = { type: 'setElementGeometry', guid: b, geometry: { left: 350, right: 510, top: -300, bottom: -380 } };
  await apply(move);
  const moved = read(auto);
  assert.notEqual(moved.path, original.path);
  assertOrthogonal(moved.points, 'automatic move');
  assert.deepEqual(moved.points, [{ x: 160, y: -100 }, { x: 430, y: -100 }, { x: 430, y: -300 }]);
  assert.deepEqual(read(custom), edited);
  await apply({ type: 'routeDiagram', reroute: true });
  assert.deepEqual(read(custom), edited, 'automatic reroute must not overwrite manually placed bends');
  assert.equal(read(direct).path, '');
  await apply(set(custom, { mode: 8, points: bends }));
  assert.equal(read(custom).mode, 8);
  await apply(set(custom, { mode: 2 }));
  assertOrthogonal(read(custom).points, 'return to auto');
  await apply(set(custom, { mode: 3, tree: 'OR', points: bends }));
  assert.equal(read(custom).tree, 'OR');
  await assert.rejects(apply(set(custom, { mode: 7 })), /mode/i);
  await assert.rejects(apply(set(custom, { tree: 'BOGUS' })), /tree/i);
  await apply({ type: 'removeExistingRelationshipFromDiagram', guid: custom },
    { type: 'addExistingRelationshipToDiagram', guid: custom, style: oldStyle, geometry: oldGeometry, points: bends });
  assert.equal(read(custom).style, oldStyle);
  assert.equal(read(custom).geometry, oldGeometry);
  assert.deepEqual(read(custom).points, bends);
  assert.deepEqual(readOther(), other, 'per-diagram link styles do not leak across views of the same connector');
  assert.deepEqual(snapshotSemanticTables(file), endpoints);
});

test('T3 geometry storage: pure layout/route writes touch only .qea geometry, keep revision and canonical rows stable', async () => {
  const { dir, file, context, pkg, diagramGuid } = await createViewFixture('modeler-t3-storage-');
  try {
    const created = await modeler.applyModelerMutations({
      qeaPath: file, workspaceRoot: dir, context,
      mutations: [
        { type: 'addElement', packageGuid: pkg, diagramGuid, geometry: { left: 20, top: 120, right: 200, bottom: 30 }, element: { name: 'Source', type: 'Business Actor' } },
        { type: 'addElement', packageGuid: pkg, diagramGuid, geometry: { left: 420, top: 120, right: 600, bottom: 30 }, element: { name: 'Target', type: 'Business Object' } },
      ],
    });
    const [sourceGuid, targetGuid] = created.results.map((entry) => entry.element.ea_guid);
    await modeler.applyModelerMutations({
      qeaPath: file, workspaceRoot: dir, context,
      mutations: [{ type: 'addRelationship', diagramGuid, mode: 2, relationship: { name: 'flow', type: 'Association', sourceGuid, targetGuid } }],
    });
    const canonicalFile = path.join(dir, 'SystemArchitecture.json');
    fs.writeFileSync(canonicalFile, '{"name":"sentinel"}');
    const canonicalHash = sha256File(canonicalFile);

    const revisionBefore = modeler.readModelerModel(file, { typeMapping: context.typeMapping }).draftRevision;
    const semanticsBefore = snapshotSemanticTables(file);
    const dbBefore = new DatabaseSync(file, { readOnly: true });
    const canonicalRowsBefore = JSON.stringify({
      objects: dbBefore.prepare("SELECT * FROM t_object ORDER BY Object_ID").all(),
      connectors: dbBefore.prepare("SELECT * FROM t_connector ORDER BY Connector_ID").all(),
      diagrams: dbBefore.prepare("SELECT * FROM t_diagram ORDER BY Diagram_ID").all(),
    });
    dbBefore.close();

    await modeler.applyModelerMutations({
      qeaPath: file, workspaceRoot: dir, context,
      mutations: [
        { type: 'layoutDiagram', diagramGuid, mode: 'relayout', layout: 'force', route: true },
        { type: 'routeDiagram', diagramGuid, reroute: true },
        { type: 'setElementGeometry', diagramGuid, guid: sourceGuid, geometry: { left: 99, top: 199, right: 279, bottom: 109 } },
      ],
    });

    const modelAfter = modeler.readModelerModel(file, { typeMapping: context.typeMapping });
    assert.equal(modelAfter.draftRevision, revisionBefore, 'pure layout/route does not change the semantic draft revision');
    assert.deepEqual(snapshotSemanticTables(file), semanticsBefore, 'semantic EA tables are untouched by geometry writes');
    const dbAfter = new DatabaseSync(file, { readOnly: true });
    const canonicalRowsAfter = JSON.stringify({
      objects: dbAfter.prepare("SELECT * FROM t_object ORDER BY Object_ID").all(),
      connectors: dbAfter.prepare("SELECT * FROM t_connector ORDER BY Connector_ID").all(),
      diagrams: dbAfter.prepare("SELECT * FROM t_diagram ORDER BY Diagram_ID").all(),
    });
    dbAfter.close();
    assert.equal(canonicalRowsAfter, canonicalRowsBefore, 'canonical projection rows are unchanged');
    assert.equal(sha256File(canonicalFile), canonicalHash, 'canonical JSON is never modified');
    assert.equal(fs.existsSync(path.join(dir, 'design', 'KG', 'ea-layouts')), false, 'no private layout sidecar is created');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T3 dual schema: custom workspace schema supports view management, layout and routing', async () => {
  const { dir, file, context, pkg, diagramGuid } = await createViewFixture('modeler-t3-custom-', { customSchema: true });
  try {
    assert.equal(context.language, 'Acme + UML 2 State Machine');
    const states = await modeler.applyModelerMutations({
      qeaPath: file, workspaceRoot: dir, context,
      mutations: [
        { type: 'addElement', packageGuid: pkg, diagramGuid, element: { name: 'Idle', type: 'State' } },
        { type: 'addElement', packageGuid: pkg, diagramGuid, element: { name: 'Running', type: 'State' } },
      ],
    });
    const [idleGuid, runningGuid] = states.results.map((entry) => entry.element.ea_guid);
    const transition = await modeler.applyModelerMutations({
      qeaPath: file, workspaceRoot: dir, context,
      mutations: [{ type: 'addRelationship', diagramGuid, mode: 2, relationship: { name: 'start', type: 'Transition', sourceGuid: idleGuid, targetGuid: runningGuid } }],
    });
    const transitionGuid = transition.results[0].relationship.ea_guid;
    const laidOut = await modeler.applyModelerMutations({
      qeaPath: file, workspaceRoot: dir, context,
      mutations: [{ type: 'layoutDiagram', diagramGuid, mode: 'relayout', layout: 'layered', route: true }],
    });
    assertEaRects(laidOut.results[0].positions, 'custom schema layout');
    assertNoOverlaps(laidOut.results[0].positions, 'custom schema layout');
    assert.match(laidOut.results[0].routes[transitionGuid].path, EA_PATH_RE);
    const view = modeler.readModelerModel(file, { typeMapping: context.typeMapping }).diagrams.find((entry) => entry.ea_guid === diagramGuid);
    assert.equal(view.type, 'Logical');
    assert.equal(view.geometry.links.find((entry) => entry.ea_guid === transitionGuid).points.length >= 2, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T3 service API: tree, diagram CRUD, switchable layout and route endpoints work over HTTP', async () => {
  const { dir, file, context, pkg } = await createViewFixture('modeler-t3-service-');
  const service = createModelerService({ workspaceRoot: dir, qeaPath: file, source: 'root-*.qea', host: '127.0.0.1', port: 0, context });
  let started;
  try {
    started = await service.start();
    const base = `http://127.0.0.1:${started.port}`;
    const json = async (pathname, options) => {
      const response = await fetch(`${base}${pathname}`, options);
      return { status: response.status, payload: await response.json() };
    };
    const post = (pathname, body) => json(pathname, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

    const tree = await json('/api/modeler/tree');
    assert.equal(tree.status, 200);
    assert.ok(Array.isArray(tree.payload.diagramTypes));
    assert.ok(tree.payload.diagramTypes.includes('Class'));
    assert.ok(tree.payload.packages.some((entry) => Array.isArray(entry.diagrams) && entry.diagrams.length >= 1));

    const diagram = await json('/api/modeler/diagrams', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ packageGuid: pkg, diagram: { name: 'HTTP T3 View', type: 'Class' } }) });
    assert.equal(diagram.status, 200);
    const diagramGuid = diagram.payload.result.diagram.ea_guid;
    const elements = await json('/api/modeler/elements', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ packageGuid: pkg, diagramGuid, geometry: { left: 20, top: 120, right: 200, bottom: 30 }, element: { name: 'One', type: 'Business Actor' } }) });
    const two = await json('/api/modeler/elements', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ packageGuid: pkg, diagramGuid, geometry: { left: 320, top: 120, right: 500, bottom: 30 }, element: { name: 'Two', type: 'Business Object' } }) });
    assert.equal(elements.status, 200);
    const rel = await json('/api/modeler/relationships', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ diagramGuid, mode: 2, relationship: { name: 'links', type: 'Association', sourceGuid: elements.payload.result.element.ea_guid, targetGuid: two.payload.result.element.ea_guid } }) });
    assert.equal(rel.status, 200);
    assert.match(rel.payload.result.route.path, EA_PATH_RE, 'HTTP relationship create auto-routes');

    const layoutHttp = await post(`/api/modeler/diagrams/${encodeURIComponent(diagramGuid)}/layout`, { mode: 'relayout', layout: 'force', route: true });
    assert.equal(layoutHttp.status, 200);
    assert.equal(layoutHttp.payload.result.layout, 'force');
    assertEaRects(layoutHttp.payload.result.positions, 'HTTP force layout');
    assertNoOverlaps(layoutHttp.payload.result.positions, 'HTTP force layout');

    const routeHttp = await post(`/api/modeler/diagrams/${encodeURIComponent(diagramGuid)}/route`, { reroute: true });
    assert.equal(routeHttp.status, 200);
    assert.match(routeHttp.payload.result.routes[rel.payload.result.relationship.ea_guid].path, EA_PATH_RE);

    const badLayout = await post(`/api/modeler/diagrams/${encodeURIComponent(diagramGuid)}/layout`, { layout: 'nope' });
    assert.equal(badLayout.status, 400);
    assert.match(badLayout.payload.error, /layout must be one of/);

    const renamed = await json(`/api/modeler/diagrams/${encodeURIComponent(diagramGuid)}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ patch: { name: 'HTTP T3 Renamed', description: 'ok' } }) });
    assert.equal(renamed.status, 200);
    assert.equal(renamed.payload.result.diagram.name, 'HTTP T3 Renamed');

    const summary = await json(`/api/modeler/diagrams/${encodeURIComponent(diagramGuid)}/geometry`);
    assert.equal(summary.status, 200);
    assert.equal(summary.payload.geometry.links.length, 1);
    assert.match(summary.payload.geometry.links[0].path, EA_PATH_RE);

    const changed = await json(`/api/modeler/diagrams/${encodeURIComponent(diagramGuid)}/relationships/${encodeURIComponent(rel.payload.result.relationship.ea_guid)}/geometry`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 3, tree: 'LV', style: 'Color=127;', points: [{ x: 67, y: -62 }] }),
    });
    assert.equal(changed.status, 200);
    assert.equal(changed.payload.result.style, 'Color=127;Mode=3;TREE=LV;');
    assert.equal(changed.payload.result.path, '67:-62');

    const deleted = await json(`/api/modeler/diagrams/${encodeURIComponent(diagramGuid)}`, { method: 'DELETE' });
    assert.equal(deleted.status, 200);
  } finally {
    if (service) await service.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('AT-modeler-t3-04 GIVEN existing connectors WHEN placing both ends THEN infer once, persist edits lazily and hide per diagram',async t=>{
  const {dir,file,context,pkg,diagramGuid}=await createViewFixture('implicit-ea-');
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const apply=(...mutations)=>modeler.applyModelerMutations({qeaPath:file,workspaceRoot:dir,context,mutations});
  const nodes=await apply(...['a','b'].map(name=>({type:'addElement',packageGuid:pkg,element:{name,type:'Application Component'}})));
  const [sourceGuid,targetGuid]=nodes.results.map(r=>r.element.ea_guid);
  const result=await apply({type:'addDiagram',packageGuid:pkg,diagram:{name:'other'}},
    {type:'addRelationship',relationship:{name:'rel',type:'Association',sourceGuid,targetGuid}});
  const other=result.results[0].diagram.ea_guid, guid=result.results[1].relationship.ea_guid;
  const place=(diagramGuid,guid,x)=>({type:'addExistingElementToDiagram',diagramGuid,guid,geometry:{left:x,right:x+120,top:-x,bottom:-x-60}});
  const read=(id=diagramGuid)=>modeler.readModelerModel(file,{typeMapping:context.typeMapping}).diagrams.find(d=>d.ea_guid===id).geometry.links;
  const rows=()=>{
    const db=new DatabaseSync(file,{readOnly:true});
    try {return db.prepare('SELECT Hidden,Path,Style,Geometry FROM t_diagramlinks ORDER BY DiagramID').all();}
    finally {db.close();}
  };
  await apply(place(diagramGuid,sourceGuid,20));
  assert.equal(read().length,0);
  await apply(place(diagramGuid,targetGuid,300),place(other,sourceGuid,20),place(other,targetGuid,300));
  const hash=sha256File(file);
  assert.equal(read()[0]?.ea_guid,guid);
  assert.equal(read(other)[0].implicit,true);
  assert.equal(sha256File(file),hash);
  assert.equal(rows().length,0);
  const hide={type:'removeExistingRelationshipFromDiagram',diagramGuid,guid};
  const show={type:'addExistingRelationshipToDiagram',diagramGuid,guid};
  await apply(hide,{type:'routeDiagram',diagramGuid:other,reroute:true});
  assert.equal(read()[0].hidden,true);
  assert.ok(read(other)[0].path);
  assert.equal(rows().length,2);
  await apply(show,{type:'setRelationshipGeometry',diagramGuid,guid,mode:3,path:'95:-55;135:-88',geometry:'EDGE=2;'});
  const original=rows()[0];
  await apply(hide,{type:'layoutDiagram',diagramGuid,mode:'relayout',route:true});
  assert.deepEqual({...rows()[0]},{...original,Hidden:1});
  await apply(show,show);
  assert.deepEqual(rows()[0],original);
  assert.equal(read().length,1);
  await apply({type:'removeRelationship',guid});
  assert.equal(read().length+read(other).length+rows().length,0);
});

test('AT-nested-grid GIVEN multiple levels WHEN arranging THEN preserve containment, scope and stability and reject cycles',async()=>{
  const {nestedGrid}=await import('../web/modeler-nested.js');
  const boxes=new Map(['A','B','C','D','E'].map((id,i)=>[id,{x:50+i*500,y:50,width:160,height:80}]));
  const pairs=[['A','B'],['B','C'],['B','D']];
  const out=nestedGrid(boxes,pairs,[]);
  for(const [w,p] of pairs){
    const a=out.get(w),b=out.get(p);
    assert.ok(a.x<b.x && a.y+30<b.y && a.x+a.width>b.x+b.width && a.y+a.height>b.y+b.height);
  }
  assert.deepEqual(nestedGrid(out,pairs,[]),out);
  assert.deepEqual(nestedGrid(boxes,pairs,[],{scope:'inside',selected:['A']}).get('E'),boxes.get('E'));
  assert.throws(()=>nestedGrid(boxes,[...pairs,['C','A']],[]),/循环/);
  assert.throws(()=>nestedGrid(boxes,[...pairs,['E','B']],[]),/多个/);
});

test('AT-nested-score GIVEN routed candidates WHEN comparing THEN prefer a clean route over a crossing or a missing path',async()=>{
  const {routeScore}=await import('../web/modeler-nested.js');
  const a=[{x:0,y:10},{x:20,y:10}];
  const b=[{x:10,y:0},{x:10,y:20}];
  const c=[{x:0,y:20},{x:20,y:20}];
  assert.ok(routeScore([a,c],2)<routeScore([a,b],2));
  assert.ok(routeScore([a,b],2)<routeScore([a],2));
});

test('AT-smart-layers GIVEN nested dependencies WHEN layering THEN keep subtrees intact and put targets downstream on both axes',async()=>{
  const {nestedGrid}=await import('../web/modeler-nested.js');
  const boxes=new Map(['C','B','A','part','D'].map(id=>[id,{x:0,y:0,width:160,height:80}]));
  const edges=[['part','B'],['B','C'],['C','B'],['B','D']];
  for(const [mode,axis] of [['down','y'],['right','x']]){
    const out=nestedGrid(boxes,[['A','part']],edges,{mode});
    assert.ok(out.get('part').x>out.get('A').x && out.get('part').y>out.get('A').y);
    assert.ok(out.get('A')[axis]<out.get('B')[axis] && out.get('B')[axis]<out.get('D')[axis]);
    assert.equal(out.get('B')[axis],out.get('C')[axis]);
  }
});
test('AT-smart-labels GIVEN overlapping labels WHEN placing THEN separate captions from nodes and each other',async()=>{
  const {placeLabels}=await import('../web/modeler-nested.js');
  const paths=new Map(['a','b'].map(id=>[id,[{x:0,y:50},{x:400,y:50}]]));
  const labels=placeLabels(paths,new Map([['a','same'],['b','same']]),[{x:150,y:0,width:100,height:100}],()=>65);
  const [a,b]=labels.values();
  assert.ok(Math.abs(a.x-b.x)>=65 || Math.abs(a.y-b.y)>=14);
  for(const t of labels.values()) assert.ok(t.x<117||t.x>283);
});

test('AT-smart-elk GIVEN three nested levels WHEN ELK ranks roots THEN preserve internal offsets',async()=>{
  const {nestedGrid,elkPositions}=await import('../web/modeler-nested.js');
  const ids=['A','B','C','D'];
  const boxes=new Map(ids.map(id=>[id,{x:0,y:0,width:160,height:80}]));
  const pairs=[['A','B'],['B','C']],edges=[['C','D']];
  const base=nestedGrid(boxes,pairs,edges);
  const ELK=require('elkjs/lib/elk.bundled.js');
  const out=await elkPositions(new ELK(),base,pairs,edges,'DOWN',40);
  assert.ok(out.get('D').y>out.get('A').y+out.get('A').height);
  for(const axis of ['x','y']) assert.equal(out.get('C')[axis]-out.get('A')[axis],base.get('C')[axis]-base.get('A')[axis]);
});
