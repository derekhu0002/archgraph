'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const ROOT = path.resolve(__dirname, '..');
const TEMPLATE = path.join(ROOT, 'argo', 'defaults', 'EA-model-template.qea');
const layout = require(path.join(ROOT, 'argo', 'scripts', 'ea-diagram-layout.js'));
const syncLib = require(path.join(ROOT, 'argo', 'scripts', 'ea-qea-sync-lib.js'));
const qea = require(path.join(ROOT, 'argo', 'scripts', 'qea-semantic-mcp.js'));
const { TOOLS, callTool } = require(path.join(ROOT, 'argo', 'scripts', 'systemarchitecture-mcp-server.js'));

function tmpWorkspace(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const file = path.join(dir, 'isolated.qea');
  fs.copyFileSync(TEMPLATE, file);
  return { dir, file };
}

function rootPackageGuid(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  const pkg = db.prepare('SELECT ea_guid FROM t_package WHERE Parent_ID=0 ORDER BY Package_ID LIMIT 1').get();
  db.close();
  return pkg.ea_guid;
}

function assertNoOverlaps(rects, label) {
  for (let i = 0; i < rects.length; i++) {
    for (let j = i + 1; j < rects.length; j++) {
      assert.equal(layout.rectsOverlap(rects[i], rects[j]), false, `${label}: rect ${i} overlaps rect ${j}`);
    }
  }
}

test('QEA layout engine: EA coordinate convention (left<right, top>bottom) and invalid geometry rejected', () => {
  assert.deepEqual(
    layout.normalizeRect({ left: 10, top: 90, right: 110, bottom: 20 }),
    { left: 10, top: 90, right: 110, bottom: 20 },
    'EA-native top>bottom input is preserved',
  );
  assert.deepEqual(
    layout.normalizeRect({ left: 10, top: 20, right: 110, bottom: 90 }),
    { left: 10, top: 90, right: 110, bottom: 20 },
    'top<bottom input is normalized to the EA convention (top>bottom)',
  );
  assert.throws(() => layout.normalizeRect({ left: 0, top: 0, right: 0, bottom: 50 }), /positive width/);
  assert.throws(() => layout.normalizeRect({ left: 0, top: 0, right: 10 }), /bottom/);
  assert.equal(layout.serializeRoutePoints([{ x: 10, y: 20 }, { x: 30, y: 40 }]), '10:20;30:40');
  assert.throws(() => layout.serializeRoutePoints([{ x: 1, y: 'bad' }]), /finite/);
});

test('QEA layout engine: deterministic layered placement follows edge direction and never overlaps', () => {
  const nodes = [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }];
  const edges = [{ source: 'a', target: 'b' }, { source: 'b', target: 'c' }];
  const first = layout.layoutDiagramNodes({ nodes, edges, mode: 'relayout' });
  const second = layout.layoutDiagramNodes({ nodes, edges, mode: 'relayout' });
  assert.deepEqual(first, second, 'same input yields identical coordinates');
  assert.ok(first.positions.a.top > first.positions.b.top, 'source sits above target (EA y grows up)');
  assert.ok(first.positions.b.top > first.positions.c.top, 'chain descends layer by layer');
  assertNoOverlaps(Object.values(first.positions), 'layered layout');
});

test('QEA layout engine: preserve mode keeps pinned boxes and places new nodes in free space', () => {
  const pinned = { a: { left: 40, top: 130, right: 220, bottom: 40 } };
  const result = layout.layoutDiagramNodes({
    nodes: [{ id: 'a' }, { id: 'b' }],
    edges: [{ source: 'a', target: 'b' }],
    pinned,
    mode: 'preserve',
  });
  assert.deepEqual(result.positions.a, pinned.a, 'pinned box untouched');
  assert.equal(layout.rectsOverlap(result.positions.a, result.positions.b), false, 'new node avoids pinned box');
});

test('QEA draft semantics ignore layout: removed layout mutations are rejected and existing boxes/routes are preserved', async () => {
  const { dir, file } = tmpWorkspace('qea-layout-ignored-');
  try {
    const pkg = rootPackageGuid(file);
    const diagram = await callTool('qea_apply_mutations', {
      workspaceRoot: dir,
      mutations: [{ type: 'addDiagram', packageGuid: pkg, diagram: { name: 'Layout Ignore View' } }],
    });
    const diagramGuid = diagram.results[0].diagram.ea_guid;
    const created = await callTool('qea_apply_mutations', {
      workspaceRoot: dir,
      mutations: [
        { type: 'addElement', packageGuid: pkg, diagramGuid, geometry: { left: 0, top: 0, right: 160, bottom: 80 }, element: { name: 'Alpha', type: 'Business Object' } },
        { type: 'addElement', packageGuid: pkg, diagramGuid, element: { name: 'Beta', type: 'Business Object' } },
      ],
    });
    const [alphaGuid, betaGuid] = created.results.map((result) => result.element.ea_guid);
    const rel = await callTool('qea_apply_mutations', {
      workspaceRoot: dir,
      mutations: [{ type: 'addRelationship', diagramGuid, relationship: { name: 'links', type: 'Association', sourceGuid: alphaGuid, targetGuid: betaGuid } }],
    });
    const relGuid = rel.results[0].relationship.ea_guid;

    // setDiagramLayout / layoutDiagram are no longer semantic mutations
    for (const mutation of [
      { type: 'layoutDiagram', diagramGuid },
      { type: 'setDiagramLayout', diagramGuid, layout: { elements: [{ guid: alphaGuid, geometry: { left: 500, top: 500, right: 660, bottom: 420 } }] } },
    ]) {
      await assert.rejects(
        () => callTool('qea_apply_mutations', { workspaceRoot: dir, mutations: [mutation] }),
        /unsupported semantic QEA mutation/,
      );
    }

    // semantic writes preserve existing Rect*/Path and insert neutral placeholders for new members
    const db = new DatabaseSync(file);
    const diagramId = db.prepare('SELECT Diagram_ID FROM t_diagram WHERE ea_guid=?').get(diagramGuid).Diagram_ID;
    db.prepare('UPDATE t_diagramobjects SET RectLeft=?,RectTop=?,RectRight=?,RectBottom=? WHERE Diagram_ID=? AND Object_ID=(SELECT Object_ID FROM t_object WHERE ea_guid=?)').run(111, 222, 333, 44, diagramId, alphaGuid);
    db.prepare('UPDATE t_diagramlinks SET Path=?, Geometry=? WHERE DiagramID=? AND ConnectorID=(SELECT Connector_ID FROM t_connector WHERE ea_guid=?)').run('5:6;7:8', 'EDGE=9;', diagramId, relGuid);
    db.close();
    const readPlacement = (guid) => {
      const readDb = new DatabaseSync(file, { readOnly: true });
      const row = readDb.prepare('SELECT d.RectLeft AS left, d.RectTop AS top, d.RectRight AS right, d.RectBottom AS bottom FROM t_diagramobjects d JOIN t_object o ON o.Object_ID=d.Object_ID WHERE d.Diagram_ID=? AND o.ea_guid=?').get(diagramId, guid);
      readDb.close();
      return { ...row };
    };
    const readLink = () => {
      const readDb = new DatabaseSync(file, { readOnly: true });
      const link = readDb.prepare('SELECT dl.Path AS path, dl.Geometry AS geometry FROM t_diagramlinks dl JOIN t_connector c ON c.Connector_ID=dl.ConnectorID WHERE dl.DiagramID=? AND c.ea_guid=?').get(diagramId, relGuid);
      readDb.close();
      return { ...link };
    };
    assert.deepEqual(readPlacement(alphaGuid), { left: 111, top: 222, right: 333, bottom: 44 });
    assert.deepEqual(readPlacement(betaGuid), { left: 0, top: 0, right: 0, bottom: 0 }, 'new member without geometry gets neutral placeholder');
    const afterSemanticWrite = await callTool('qea_apply_mutations', {
      workspaceRoot: dir,
      mutations: [{ type: 'addElement', packageGuid: pkg, diagramGuid, element: { name: 'Gamma', type: 'Business Object' } }],
    });
    assert.equal(afterSemanticWrite.status, 'passed');
    assert.deepEqual(readPlacement(alphaGuid), { left: 111, top: 222, right: 333, bottom: 44 }, 'existing box untouched');
    assert.deepEqual(readLink(), { path: '5:6;7:8', geometry: 'EDGE=9;' }, 'existing route untouched');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('canonical QEA projection: new members get deterministic layered layout, existing geometry stays pinned, relayout is explicit', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qea-projection-layout-'));
  try {
    const qeaPath = path.join(dir, 'isolated.qea');
    fs.copyFileSync(TEMPLATE, qeaPath);
    const makeGraph = () => ({
      name: 'layout-projection', description: 'x',
      elements: [
        { id: 'e1', name: 'One', type: 'Business Object', description: '' },
        { id: 'e2', name: 'Two', type: 'Business Object', description: '' },
        { id: 'e3', name: 'Three', type: 'Business Object', description: '' },
        { id: 'e4', name: 'Four', type: 'Business Object', description: '' },
      ],
      relationships: [
        { id: 'r1', name: 'R1', type: 'Association', source_id: 'e1', target_id: 'e2', description: '' },
        { id: 'r2', name: 'R2', type: 'Association', source_id: 'e2', target_id: 'e3', description: '' },
      ],
      views: [
        { view_id: 'v1', view_name: 'View One', description: '', included_elements: ['e1', 'e2', 'e3', 'e4'], included_relationships: ['r1', 'r2'] },
      ],
    });
    const readRects = (qeaFile) => {
      const db = new DatabaseSync(qeaFile, { readOnly: true });
      const rows = db.prepare(
        "SELECT o.Alias AS alias, d.RectLeft AS left, d.RectTop AS top, d.RectRight AS right, d.RectBottom AS bottom " +
        'FROM t_diagramobjects d JOIN t_object o ON o.Object_ID=d.Object_ID WHERE o.Alias IS NOT NULL AND o.Alias <> ?'
      ).all('');
      db.close();
      return Object.fromEntries(rows.map((row) => [row.alias, { left: row.left, top: row.top, right: row.right, bottom: row.bottom }]));
    };

    const graph = makeGraph();
    syncLib.syncGraphToQea(graph, qeaPath, { dryRun: false, allowDelete: false });
    const first = readRects(qeaPath);
    assert.equal(Object.keys(first).length, 4);
    assert.ok(first.e1.top > first.e2.top && first.e2.top > first.e3.top, 'projected edges drive layered rows (EA y grows up)');
    assertNoOverlaps(Object.values(first), 'fresh canonical projection');

    const secondQea = path.join(dir, 'isolated-second.qea');
    fs.copyFileSync(TEMPLATE, secondQea);
    syncLib.syncGraphToQea(makeGraph(), secondQea, { dryRun: false, allowDelete: false });
    assert.deepEqual(readRects(secondQea), first, 'projection layout is deterministic');

    let db = new DatabaseSync(qeaPath);
    db.prepare("UPDATE t_diagramobjects SET RectLeft=7777 WHERE Object_ID=(SELECT Object_ID FROM t_object WHERE Alias='e1')").run();
    db.prepare("UPDATE t_diagramlinks SET Path='1:2;3:4' WHERE DiagramID=(SELECT Diagram_ID FROM t_diagram WHERE StyleEx LIKE '%schema_view_id=v1;%')").run();
    db.close();

    const grown = makeGraph();
    grown.elements.push({ id: 'e5', name: 'Five', type: 'Business Object', description: '' });
    grown.views[0].included_elements.push('e5');
    syncLib.syncGraphToQea(grown, qeaPath, { dryRun: false, allowDelete: false });
    const preserved = readRects(qeaPath);
    assert.equal(preserved.e1.left, 7777, 'existing geometry is never rewritten by default sync');
    assert.ok(preserved.e5, 'new member is placed');
    for (const alias of Object.keys(preserved)) {
      if (alias === 'e5') continue;
      assert.equal(
        layout.rectsOverlap(preserved.e5, preserved[alias]),
        false,
        `new member e5 must not overlap existing member ${alias}`,
      );
    }
    db = new DatabaseSync(qeaPath, { readOnly: true });
    const pathBefore = db.prepare("SELECT Path FROM t_diagramlinks WHERE DiagramID=(SELECT Diagram_ID FROM t_diagram WHERE StyleEx LIKE '%schema_view_id=v1;%') LIMIT 1").get().Path;
    db.close();
    assert.equal(pathBefore, '1:2;3:4', 'default sync preserves connector routes');

    const relaid = syncLib.syncGraphToQea(grown, qeaPath, { dryRun: false, allowDelete: false, relayout: true });
    assert.ok(relaid.stats.updated.diagramObjects >= 1, 'relayout reports moved boxes');
    const after = readRects(qeaPath);
    assert.notEqual(after.e1.left, 7777, 'explicit relayout recomputes existing boxes');
    assertNoOverlaps(Object.values(after), 'explicit relayout');
    db = new DatabaseSync(qeaPath, { readOnly: true });
    const pathAfter = db.prepare("SELECT Path FROM t_diagramlinks WHERE DiagramID=(SELECT Diagram_ID FROM t_diagram WHERE StyleEx LIKE '%schema_view_id=v1;%') LIMIT 1").get().Path;
    db.close();
    assert.equal(pathAfter || '', '', 'relayout clears stale connector bend paths');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('QEA draft tool surface: no layout tools or layout schema fields are advertised', () => {
  const applyTool = TOOLS.find((tool) => tool.name === 'qea_apply_mutations');
  const readTool = TOOLS.find((tool) => tool.name === 'qea_read_model');
  const enumValues = applyTool.inputSchema.properties.mutations.items.properties.type.enum;
  assert.equal(enumValues.includes('setDiagramLayout'), false);
  assert.equal(enumValues.includes('layoutDiagram'), false);
  assert.equal(Object.hasOwn(applyTool.inputSchema.properties.mutations.items.properties, 'geometry'), false);
  assert.equal(Object.hasOwn(applyTool.inputSchema.properties.mutations.items.properties, 'layout'), false);
  assert.equal(Object.hasOwn(applyTool.inputSchema.properties.mutations.items.properties, 'mode'), false);
  assert.ok(readTool);
  assert.equal(TOOLS.some((tool) => tool.name === 'qea_read_layout'), false, 'layout read tool must be removed');
  assert.equal(TOOLS.some((tool) => tool.name === 'qea_apply_layout'), false, 'layout apply tool must be removed');
  assert.doesNotMatch(applyTool.description, /setDiagramLayout|layoutDiagram|readable/i);
});
