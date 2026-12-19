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

test('QEA diagram layout: setDiagramLayout/layoutDiagram give readable geometry, read back routes, and keep canonical-projection diagrams read-only', async () => {
  const { dir, file } = tmpWorkspace('qea-layout-');
  try {
    const pkg = rootPackageGuid(file);
    const diagram = await callTool('qea_apply_mutations', {
      workspaceRoot: dir,
      mutations: [{ type: 'addDiagram', packageGuid: pkg, diagram: { name: 'Layout View' } }],
    });
    const diagramGuid = diagram.results[0].diagram.ea_guid;
    const guids = [];
    for (const name of ['Alpha', 'Beta', 'Gamma']) {
      const created = await callTool('qea_apply_mutations', {
        workspaceRoot: dir,
        mutations: [{
          type: 'addElement', packageGuid: pkg, diagramGuid,
          geometry: { left: 0, top: 0, right: 160, bottom: 80 },
          element: { name, type: 'Business Object' },
        }],
      });
      guids.push(created.results[0].element.ea_guid);
    }
    const rels = [];
    for (const [sourceIndex, targetIndex] of [[0, 1], [1, 2]]) {
      const rel = await callTool('qea_apply_mutations', {
        workspaceRoot: dir,
        mutations: [{
          type: 'addRelationship', diagramGuid,
          relationship: { name: 'links', type: 'Association', sourceGuid: guids[sourceIndex], targetGuid: guids[targetIndex] },
        }],
      });
      rels.push(rel.results[0].relationship.ea_guid);
    }

    const before = await callTool('qea_read_layout', { workspaceRoot: dir, diagramGuid });
    assert.ok(before.layoutHealth.overlapCount >= 1, 'colliding geometry is diagnosed');
    assert.ok(before.layoutHealth.warnings.some((warning) => /overlap/i.test(warning)));
    assert.ok(before.relationships.every((relationship) => relationship.route && Array.isArray(relationship.route.points)), 'connector layout is readable');

    const laid = await callTool('qea_apply_mutations', {
      workspaceRoot: dir,
      mutations: [{ type: 'layoutDiagram', diagramGuid }],
    });
    assert.equal(laid.results[0].mode, 'relayout');
    assert.equal(laid.results[0].layoutHealth.overlapCount, 0);
    const after = await callTool('qea_read_layout', { workspaceRoot: dir, diagramGuid });
    const boxOf = (guid) => after.elements.find((element) => element.ea_guid === guid).geometry;
    assert.ok(boxOf(guids[0]).top > boxOf(guids[1]).top);
    assert.ok(boxOf(guids[1]).top > boxOf(guids[2]).top);
    for (const guid of guids) {
      const box = boxOf(guid);
      assert.ok(box.left < box.right && box.top > box.bottom);
    }
    assertNoOverlaps(guids.map(boxOf), 'layoutDiagram relayout');

    const laidAgain = await callTool('qea_apply_mutations', {
      workspaceRoot: dir,
      mutations: [{ type: 'layoutDiagram', diagramGuid }],
    });
    assert.equal(laidAgain.results[0].moved, 0, 'relayout is deterministic and idempotent');

    const preview = await callTool('qea_apply_mutations', {
      workspaceRoot: dir,
      dryRun: true,
      mutations: [{
        type: 'setDiagramLayout', diagramGuid,
        layout: { elements: [{ guid: guids[0], geometry: { left: 500, top: 500, right: 700, bottom: 400 } }] },
      }],
    });
    assert.equal(preview.written, false);
    assert.equal(preview.results[0].elements[0].geometry.top, 500, 'geometry normalized in preview');
    assert.notEqual(
      (await callTool('qea_read_layout', { workspaceRoot: dir, diagramGuid })).elements.find((element) => element.ea_guid === guids[0]).geometry.left,
      500,
      'dryRun does not write',
    );

    await callTool('qea_apply_mutations', {
      workspaceRoot: dir,
      mutations: [{
        type: 'setDiagramLayout', diagramGuid,
        layout: {
          elements: [{ guid: guids[0], geometry: { left: 500, top: 500, right: 700, bottom: 400 } }],
          relationships: [{ guid: rels[0], points: [{ x: 10, y: 20 }, { x: 30, y: 40 }], geometry: 'EDGE=2;' }],
        },
      }],
    });
    const explicit = await callTool('qea_read_layout', { workspaceRoot: dir, diagramGuid, raw: true });
    assert.deepEqual(
      explicit.elements.find((element) => element.ea_guid === guids[0]).geometry,
      { left: 500, top: 500, right: 700, bottom: 400 },
      'explicit box stored with the EA convention (top>bottom)',
    );
    const routed = explicit.relationships.find((relationship) => relationship.ea_guid === rels[0]);
    assert.equal(routed.route.path, '10:20;30:40');
    assert.deepEqual(routed.route.points, [{ x: 10, y: 20 }, { x: 30, y: 40 }]);
    assert.equal(routed.route.edge, 2);
    assert.equal(routed.route.geometry, 'EDGE=2;');
    const explicitNoRaw = await callTool('qea_read_layout', { workspaceRoot: dir, diagramGuid });
    assert.equal(explicitNoRaw.relationships.find((relationship) => relationship.ea_guid === rels[0]).route.geometry, undefined, 'raw EA geometry is opt-in');

    const placeMissing = await callTool('qea_apply_mutations', {
      workspaceRoot: dir,
      mutations: [{ type: 'layoutDiagram', diagramGuid, mode: 'placeMissing' }],
    });
    assert.equal(placeMissing.results[0].moved, 0, 'placeMissing never moves existing boxes');

    await assert.rejects(
      () => callTool('qea_apply_mutations', {
        workspaceRoot: dir,
        mutations: [{
          type: 'setDiagramLayout', diagramGuid,
          layout: { elements: [{ guid: guids[0], geometry: { left: 10, top: 10, right: 10, bottom: 50 } }] },
        }],
      }),
      /positive width/,
    );

    const db = new DatabaseSync(file);
    db.prepare('UPDATE t_diagram SET StyleEx=? WHERE ea_guid=?').run('schema_view_id=canonical-view-x;', diagramGuid);
    db.close();
    await assert.rejects(
      () => callTool('qea_apply_mutations', { workspaceRoot: dir, mutations: [{ type: 'layoutDiagram', diagramGuid }] }),
      /canonical-owned/,
    );
    await assert.rejects(
      () => callTool('qea_apply_mutations', {
        workspaceRoot: dir,
        mutations: [{
          type: 'setDiagramLayout', diagramGuid,
          layout: { elements: [{ guid: guids[0], geometry: { left: 1, top: 1, right: 10, bottom: 10 } }] },
        }],
      }),
      /canonical-owned/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('QEA layout health: auto-placed members avoid overlaps and advise splitting oversized views', () => {
  const { dir, file } = tmpWorkspace('qea-health-');
  try {
    const pkg = rootPackageGuid(file);
    const diagram = qea.applyMutations(file, [
      { type: 'addDiagram', packageGuid: pkg, diagram: { name: 'Big View' } },
    ]).results[0].diagram;
    qea.applyMutations(file, [
      { type: 'addElement', packageGuid: pkg, diagramGuid: diagram.ea_guid, element: { name: 'A', type: 'Business Object' } },
      { type: 'addElement', packageGuid: pkg, diagramGuid: diagram.ea_guid, element: { name: 'B', type: 'Business Object' } },
    ]);
    const read = qea.readLayout(
      file,
      { guid: diagram.ea_guid },
      { ontology: { invariants: { maxElementsPerView: 1 } } },
    );
    assert.equal(read.layoutHealth.overlapCount, 0, 'new members without geometry do not stack at the origin');
    assert.ok(
      read.layoutHealth.warnings.some((warning) => /split into layered sub-views/i.test(warning)),
      'oversized view gets a readability advisory',
    );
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

test('QEA layout tools: schema advertises explicit layout mutations and readability guidance', () => {
  const applyTool = TOOLS.find((tool) => tool.name === 'qea_apply_mutations');
  const readTool = TOOLS.find((tool) => tool.name === 'qea_read_model');
  const layoutReadTool = TOOLS.find((tool) => tool.name === 'qea_read_layout');
  const layoutApplyTool = TOOLS.find((tool) => tool.name === 'qea_apply_layout');
  const enumValues = applyTool.inputSchema.properties.mutations.items.properties.type.enum;
  assert.ok(enumValues.includes('setDiagramLayout'));
  assert.ok(enumValues.includes('layoutDiagram'));
  assert.match(applyTool.description, /setDiagramLayout/);
  assert.match(applyTool.description, /layoutDiagram/);
  assert.match(applyTool.description, /readable/i);
  assert.ok(readTool);
  assert.ok(layoutReadTool, 'dedicated layout read tool must be advertised');
  assert.match(layoutReadTool.description, /layoutHealth/);
  assert.ok(layoutReadTool.inputSchema.properties.healthOnly);
  assert.ok(layoutReadTool.inputSchema.properties.raw);
  assert.ok(layoutApplyTool, 'dedicated layout apply tool must be advertised');
  assert.ok(layoutApplyTool.inputSchema.properties.layout);
  assert.ok(layoutApplyTool.inputSchema.properties.mode);
});
