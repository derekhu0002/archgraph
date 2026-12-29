'use strict';

// WP2791 (AT-2791-01/02/05/08 + incremental): Node direct .qea projection — pure Node, no EA.
// The projection implementation lives in argo/scripts (same package as the ARGO MCP runtime).
//   - import -> export roundtrip equality (ignore order, _ea-roundtrip-lib)
//   - second import idempotent (added = 0) and unchanged-skip stable
//   - existing t_diagramobjects geometry is never rewritten (sync semantics)
//   - a concurrently open SQLite connection does not block writes (busy_timeout)
//   - full mode wipes the WHOLE target .qea then rebuilds it purely from canonical
//     (decision qea-full-wholefile-argo-scripts-no-config), verified export == canonical
//   - element attributes -> EA t_attribute, element testcases -> EA t_objecttests
//     (visible under the element Attributes / Testing tabs), idempotent update-in-place
//   - migration guard: projection code lives in argo/scripts, no top-level scripts/ residue

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const ROOT = path.resolve(__dirname, '..');
const TEMPLATE = path.join(ROOT, 'argo', 'defaults', 'EA-model-template.qea');
const GRAPH = path.join(ROOT, 'design', 'KG', 'SystemArchitecture.json');
const lib = require(path.join(ROOT, 'argo', 'scripts', 'ea-qea-sync-lib.js'));
const { compareRoundtrip } = require(path.join(__dirname, '_ea-roundtrip-lib.js'));

function copyGraphTo(jsonPath) {
  const raw = fs.readFileSync(GRAPH, 'utf8').replace(/^\uFEFF/, '');
  fs.writeFileSync(jsonPath, raw, 'utf8');
  return JSON.parse(raw);
}
function tmpQea(dir) {
  const target = path.join(dir, 'isolated.qea');
  fs.copyFileSync(TEMPLATE, target);
  return target;
}

// Windows: sqlite handles can take a beat to release after close; retry before
// treating directory removal as a failure (see AT-2791-08 cleanup).
function removeTree(dir) {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return;
    } catch (error) {
      if (attempt === 4) { throw error; }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150);
    }
  }
}

const CHILD_GRAPH = {
  name: 'child-mirror-fixture',
  description: '',
  elements: [
    {
      id: 'e1',
      name: 'Element One',
      type: 'Business Object',
      description: 'desc one',
      attributes: [
        { name: 'commit', value: 'aaa111', description: 'first commit' },
        { name: 'commit', value: 'bbb222' },
        { name: 'decision', value: 'x'.repeat(300), description: 'long note' },
        { name: 'status', value: 'ACTIVE' },
      ],
      testcases: [
        { name: 'AT-E1-01', type: 'Acceptance Test', description: 'acceptance one', Input: 'tests/foo.test.js', acceptanceCriteria: 'tests/foo.test.js' },
        { name: 'AT-E1-02', type: 'Acceptance Test', description: 'acceptance two', Input: 'tests/bar.test.js', acceptanceCriteria: 'tests/bar.test.js' },
      ],
    },
  ],
  relationships: [],
  views: [],
};

test('ea-qea-sync (AT-2791-01): isolated import -> export roundtrip equal + idempotent + geometry preserved', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ea-qea-'));
  try {
    const qea = tmpQea(dir);
    const graph = copyGraphTo(path.join(dir, 'graph.json'));

    const r1 = lib.syncGraphToQea(graph, qea, { dryRun: false, allowDelete: false });
    assert.equal(r1.stats.added.elements, graph.elements.length);
    assert.equal(r1.stats.added.relationships, graph.relationships.length);
    assert.equal(r1.stats.added.diagrams, graph.views.length);

    const db = openRead(qea);
    const first = db.prepare('SELECT Diagram_ID, Object_ID FROM t_diagramobjects ORDER BY Diagram_ID, Sequence LIMIT 1').get();
    assert.ok(first, 'expected diagramobjects after import');
    db.prepare('UPDATE t_diagramobjects SET RectLeft=7777 WHERE Diagram_ID=? AND Object_ID=?').run(first.Diagram_ID, first.Object_ID);
    const before = db.prepare('SELECT COUNT(*) AS c FROM t_diagramobjects').get().c;
    db.close();

    const r2 = lib.syncGraphToQea(graph, qea, { dryRun: false, allowDelete: false });
    assert.equal(r2.stats.added.elements, 0);
    assert.equal(r2.stats.added.relationships, 0);
    assert.equal(r2.stats.added.diagrams, 0);
    assert.equal(r2.stats.updated.elements, 0, 'unchanged-skip: elements stable');
    assert.equal(r2.stats.updated.diagrams, 0, 'unchanged-skip: views stable');

    const db2 = openRead(qea);
    const afterRow = db2.prepare('SELECT RectLeft FROM t_diagramobjects WHERE Diagram_ID=? AND Object_ID=?').get(first.Diagram_ID, first.Object_ID);
    assert.equal(afterRow.RectLeft, 7777, 'existing t_diagramobjects geometry must not be rewritten');
    const after = db2.prepare('SELECT COUNT(*) AS c FROM t_diagramobjects').get().c;
    assert.equal(after, before, 'no diagramobject rows churned by re-import');
    db2.close();

    const exp = lib.exportQeaToGraph(qea);
    const rep = compareRoundtrip(graph, exp, {});
    assert.ok(rep.equal, `roundtrip mismatch: missing=${rep.missingInExport.length} extra=${rep.extraInExport.length} value=${rep.valueDiffs.length}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function openRead(q) {
  return new DatabaseSync(q);
}

test('ea-qea-sync (AT-2791-11): every relationship is projected with its EA Direction (directed arrowheads, composition Unspecified)', () => {
  // GIVEN a canonical graph with a mix of directed and Composition/Aggregation relationships
  //   projected into an isolated .qea
  // WHEN the connector row for each projected relationship is read back
  // THEN directed relationships carry Direction = "Source -> Destination" so the EA view
  //   renders the source->target arrowhead, while Composition/Aggregation carry
  //   Direction = "Unspecified" so EA's MDG compositionKind semantics drive the diamond.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ea-qea-'));
  try {
    const qea = tmpQea(dir);
    const graph = copyGraphTo(path.join(dir, 'graph.json'));
    lib.syncGraphToQea(graph, qea, { dryRun: false, allowDelete: false });
    const elemIds = new Set((graph.elements || []).map((e) => String(e.id)));
    const db = openRead(qea);
    const bad = [];
    for (const rel of graph.relationships || []) {
      if (!rel || rel.id === undefined || rel.id === null) { continue; }
      // skip relationships whose endpoints are not projected (would be skipped by the lib)
      if (!elemIds.has(String(rel.source_id)) || !elemIds.has(String(rel.target_id))) { continue; }
      const guid = lib.deterministicGuid('rel:' + rel.id);
      const row = db.prepare('SELECT Connector_ID, Direction FROM t_connector WHERE ea_guid = ?').get(guid);
      if (!row) { bad.push({ id: rel.id, error: 'connector missing' }); continue; }
      const expected = lib.relationshipMap(rel.type).direction || 'Source -> Destination';
      if ((row.Direction || '') !== expected) { bad.push({ id: rel.id, direction: row.Direction, expected }); }
    }
    assert.deepEqual(bad, [], `every relationship must be projected with its expected Direction; problems: ${JSON.stringify(bad)}`);
    db.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ea-qea-sync (AT-2791-02): concurrent open SQLite connection does not block writes (busy_timeout)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ea-qea-'));
  try {
    const qea = tmpQea(dir);
    const graph = copyGraphTo(path.join(dir, 'graph.json'));
    lib.syncGraphToQea(graph, qea, { dryRun: false, allowDelete: false });
    const holder = new DatabaseSync(qea);
    const ok = lib.syncGraphToQea(graph, qea, { dryRun: false, allowDelete: false });
    assert.equal(ok.stats.added.elements, 0);
    holder.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ea-qea-sync (AT-2791-05): full rebuilds canonical content, clears stale canonical rows, preserves working-model drafts, export==canonical, idempotent', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ea-qea-full-'));
  try {
    const qea = tmpQea(dir);
    const graph = copyGraphTo(path.join(dir, 'graph.json'));
    lib.syncGraphToQea(graph, qea, { dryRun: false });

    // plant a STALE canonical row in the sync pkg + a working-model (untagged) human row in Package1
    const db = new DatabaseSync(qea);
    const syncId = db.prepare("SELECT Package_ID FROM t_package WHERE Name='ArchGraph Sync'").get().Package_ID;
    const humanPkg = db.prepare("SELECT Package_ID FROM t_package WHERE Name='Package1'").get().Package_ID;
    db.prepare("INSERT INTO t_object (Object_Type,Name,Alias,ea_guid,Package_ID,ParentID) VALUES ('Class','Stale Canonical','stale_x',?,?,0)").run(lib.deterministicGuid('el:stale_x'), Number(syncId));
    db.prepare("INSERT INTO t_objectproperties (Object_ID, Property, Value) VALUES ((SELECT Object_ID FROM t_object WHERE Alias='stale_x'),'schema_id','stale_x')").run();
    db.prepare("INSERT INTO t_object (Object_Type,Name,Alias,ea_guid,Package_ID,ParentID) VALUES ('Class','HumanKeep','human_keep','{human-0000-9999}',?,0)").run(Number(humanPkg));
    db.prepare("INSERT INTO t_objectproperties (Object_ID, Property, Value) VALUES ((SELECT Object_ID FROM t_object WHERE Alias='human_keep'),'note','keepme')").run();
    db.close();

    const full = lib.fullProjection(graph, qea, { dryRun: false });
    assert.ok(full.wiped && full.wiped.t_object > 0, 'full rebuilds canonical rows');
    assert.equal(full.workingModel && full.workingModel.status, 'preserved', 'working-model drafts are reported as preserved');
    assert.equal(full.workingModel.counts.elements, 1, 'one working-model element preserved');
    assert.equal(full.workingModel.counts.packages, 1, 'its package preserved');
    assert.ok(full.verification && full.verification.consistent === true, 'full projection export must equal canonical: ' + JSON.stringify(full.verification));

    const db2 = new DatabaseSync(qea);
    assert.equal(!!db2.prepare("SELECT 1 FROM t_object WHERE Alias='stale_x'").get(), false, 'stale canonical row gone');
    assert.ok(db2.prepare("SELECT 1 FROM t_object WHERE Alias='human_keep'").get(), 'working-model human row preserved');
    assert.equal(db2.prepare("SELECT Value FROM t_objectproperties WHERE Object_ID=(SELECT Object_ID FROM t_object WHERE Alias='human_keep') AND Property='note'").get().Value, 'keepme', 'working-model properties preserved');
    assert.ok(db2.prepare('SELECT 1 FROM t_package WHERE Name=?').get('Package1'), 'draft package preserved');
    assert.equal(db2.prepare("SELECT COUNT(*) AS c FROM t_object WHERE Object_Type <> 'Package'").get().c, graph.elements.length + 1, 'target .qea holds canonical elements plus preserved draft');
    assert.equal(db2.prepare('SELECT COUNT(*) AS c FROM t_objectproperties').get().c, graph.elements.length * 2 + 1, 'canonical anchor tags + preserved draft property');
    db2.close();

    const exp = lib.exportQeaToGraph(qea);
    const rep = compareRoundtrip(graph, exp, {});
    assert.ok(rep.equal, `post-full export mismatch: missing=${rep.missingInExport.length} extra=${rep.extraInExport.length}`);

    // idempotent second full: canonical rebuilt again, working-model draft still intact
    const full2 = lib.fullProjection(graph, qea, { dryRun: false });
    assert.equal(full2.sync.added.elements, graph.elements.length);
    assert.equal(full2.workingModel && full2.workingModel.status, 'preserved');
    const db3 = new DatabaseSync(qea);
    assert.equal(db3.prepare("SELECT COUNT(*) AS c FROM t_object WHERE Object_Type <> 'Package'").get().c, graph.elements.length + 1, 'no duplicates after 2nd full');
    assert.ok(db3.prepare("SELECT 1 FROM t_object WHERE Alias='human_keep'").get(), 'working-model row still present after 2nd full');
    assert.equal(!!db3.prepare("SELECT 1 FROM t_object WHERE Alias='stale_x'").get(), false, 'stale canonical row stays gone');
    db3.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ea-qea-sync (AT-2791-23): full projection preserves working-model packages/elements/relationships/diagrams and remaps their references to rebuilt canonical objects', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ea-qea-full-drafts-'));
  try {
    const qea = tmpQea(dir);
    const graph = {
      name: 'draft-preserve-fixture', description: '',
      elements: [
        { id: 'c1', name: 'Canonical One', type: 'Business Object', description: 'c1' },
        { id: 'c2', name: 'Canonical Two', type: 'Business Object', description: 'c2' },
      ],
      relationships: [
        { id: 'cr1', name: 'Canonical Rel', type: 'Association', source_id: 'c1', target_id: 'c2', description: 'cr1' },
      ],
      views: [
        { view_id: 'v1', view_name: 'Canonical View', description: '', parent_element_name: '', included_elements: ['c1', 'c2'], included_relationships: ['cr1'] },
      ],
    };
    lib.syncGraphToQea(graph, qea, { dryRun: false });

    const db = new DatabaseSync(qea);
    const rootId = Number(db.prepare('SELECT Package_ID FROM t_package WHERE Parent_ID=0 ORDER BY Package_ID LIMIT 1').get().Package_ID);
    db.prepare("INSERT INTO t_package (Name, Parent_ID, ea_guid) VALUES ('draft package', ?, '{draft-pkg-0001}')").run(rootId);
    const draftPkgId = Number(db.prepare("SELECT Package_ID FROM t_package WHERE ea_guid='{draft-pkg-0001}'").get().Package_ID);
    db.prepare("INSERT INTO t_object (Object_Type,Name,Alias,ea_guid,Package_ID,ParentID) VALUES ('Class','Draft A','','{draft-a-0001}',?,0)").run(draftPkgId);
    db.prepare("INSERT INTO t_object (Object_Type,Name,Alias,ea_guid,Package_ID,ParentID) VALUES ('Class','Draft B','','{draft-b-0001}',?,0)").run(draftPkgId);
    const draftAId = Number(db.prepare("SELECT Object_ID FROM t_object WHERE ea_guid='{draft-a-0001}'").get().Object_ID);
    const draftBId = Number(db.prepare("SELECT Object_ID FROM t_object WHERE ea_guid='{draft-b-0001}'").get().Object_ID);
    const oldC1 = Number(db.prepare("SELECT Object_ID FROM t_object WHERE Alias='c1'").get().Object_ID);
    const oldCr1 = Number(db.prepare("SELECT ElementID FROM t_connectortag WHERE Property='schema_id' AND VALUE='cr1'").get().ElementID);
    db.prepare("INSERT INTO t_connector (Name,Direction,Notes,Connector_Type,Stereotype,Start_Object_ID,End_Object_ID,SourceIsAggregate,DestIsAggregate,ea_guid) VALUES ('Draft mixed link','Source -> Destination','','Association','Association',?,?,0,0,'{draft-rel-0001}')").run(draftAId, oldC1);
    const draftRelId = Number(db.prepare("SELECT Connector_ID FROM t_connector WHERE ea_guid='{draft-rel-0001}'").get().Connector_ID);
    db.prepare("INSERT INTO t_diagram (Package_ID, Diagram_Type, Name, Notes, ea_guid) VALUES (?, 'Logical', 'Draft View', '', '{draft-diag-0001}')").run(draftPkgId);
    const draftDiagId = Number(db.prepare("SELECT Diagram_ID FROM t_diagram WHERE ea_guid='{draft-diag-0001}'").get().Diagram_ID);
    db.prepare('INSERT INTO t_diagramobjects (Diagram_ID, Object_ID, RectLeft, RectTop, RectRight, RectBottom, Sequence) VALUES (?,?,?,?,?,?,?)').run(draftDiagId, draftAId, 10, 10, 110, 60, 1);
    db.prepare('INSERT INTO t_diagramobjects (Diagram_ID, Object_ID, RectLeft, RectTop, RectRight, RectBottom, Sequence) VALUES (?,?,?,?,?,?,?)').run(draftDiagId, oldC1, 200, 10, 320, 70, 2);
    db.prepare('INSERT INTO t_diagramlinks (DiagramID, ConnectorID, Geometry, Style) VALUES (?,?,?,?)').run(draftDiagId, draftRelId, '', '');
    db.prepare('INSERT INTO t_diagramlinks (DiagramID, ConnectorID, Geometry, Style) VALUES (?,?,?,?)').run(draftDiagId, oldCr1, '', '');
    db.close();

    const full = lib.fullProjection(graph, qea, { dryRun: false });
    assert.equal(full.workingModel && full.workingModel.status, 'preserved');
    assert.deepEqual(full.workingModel.counts, { elements: 2, relationships: 1, diagrams: 1, packages: 1 });
    assert.ok(full.verification && full.verification.consistent === true, 'canonical export still equals graph: ' + JSON.stringify(full.verification));
    assert.ok(full.remap && full.remap.objects >= 2 && full.remap.connectors >= 1, 'canonical references remapped: ' + JSON.stringify(full.remap));

    const db2 = new DatabaseSync(qea);
    const draftPkg = db2.prepare("SELECT Package_ID FROM t_package WHERE ea_guid='{draft-pkg-0001}'").get();
    assert.ok(draftPkg, 'draft package preserved');
    assert.equal(db2.prepare("SELECT COUNT(*) AS c FROM t_object WHERE Package_ID=?").get(Number(draftPkg.Package_ID)).c, 2, 'both draft elements preserved in their package');
    assert.ok(db2.prepare("SELECT 1 FROM t_diagram WHERE ea_guid='{draft-diag-0001}'").get(), 'draft diagram preserved');
    const newC1 = Number(db2.prepare("SELECT Object_ID FROM t_object WHERE Alias='c1'").get().Object_ID);
    const newCr1 = Number(db2.prepare("SELECT ElementID FROM t_connectortag WHERE Property='schema_id' AND VALUE='cr1'").get().ElementID);
    const draftRel = db2.prepare("SELECT Connector_ID, Start_Object_ID, End_Object_ID FROM t_connector WHERE ea_guid='{draft-rel-0001}'").get();
    assert.equal(Number(draftRel.Connector_ID), draftRelId, 'draft connector identity preserved');
    assert.equal(Number(draftRel.Start_Object_ID), draftAId, 'draft-to-draft endpoint preserved');
    assert.equal(Number(draftRel.End_Object_ID), newC1, 'draft connector endpoint remapped to rebuilt canonical element');
    const draftDiag = db2.prepare("SELECT Diagram_ID FROM t_diagram WHERE ea_guid='{draft-diag-0001}'").get();
    const placements = db2.prepare('SELECT Object_ID, RectLeft, RectTop FROM t_diagramobjects WHERE Diagram_ID=? ORDER BY Sequence').all(Number(draftDiag.Diagram_ID));
    assert.equal(placements.length, 2, 'draft diagram placements preserved');
    assert.ok(placements.some((row) => Number(row.Object_ID) === draftAId), 'draft element placement preserved');
    const canonicalPlacement = placements.find((row) => Number(row.Object_ID) === newC1);
    assert.ok(canonicalPlacement, 'canonical element placement remapped to rebuilt canonical object id');
    assert.equal(Number(canonicalPlacement.RectLeft), 200, 'placement geometry preserved through remap');
    const links = db2.prepare('SELECT ConnectorID FROM t_diagramlinks WHERE DiagramID=? ORDER BY ConnectorID').all(Number(draftDiag.Diagram_ID)).map((row) => Number(row.ConnectorID));
    assert.ok(links.includes(draftRelId), 'draft relationship link preserved');
    assert.ok(links.includes(newCr1), 'canonical relationship link remapped to rebuilt canonical connector');
    assert.equal(!!db2.prepare("SELECT 1 FROM t_connector WHERE Connector_ID=?").get(oldCr1), false, 'old canonical connector id no longer exists');
    db2.close();

    const full2 = lib.fullProjection(graph, qea, { dryRun: false });
    assert.equal(full2.workingModel && full2.workingModel.status, 'preserved');
    assert.ok(full2.verification && full2.verification.consistent === true);
    const db3 = new DatabaseSync(qea);
    const againC1 = Number(db3.prepare("SELECT Object_ID FROM t_object WHERE Alias='c1'").get().Object_ID);
    const againRel = db3.prepare("SELECT End_Object_ID FROM t_connector WHERE ea_guid='{draft-rel-0001}'").get();
    assert.equal(Number(againRel.End_Object_ID), againC1, 'second full keeps draft references aligned with current canonical rows');
    assert.equal(db3.prepare("SELECT COUNT(*) AS c FROM t_object WHERE ea_guid='{draft-a-0001}'").get().c, 1, 'draft element not duplicated');
    db3.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ea-qea-sync (AT-2791-08): element attributes and testcases are mirrored into EA (t_attribute / t_objecttests), idempotent update-in-place', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ea-qea-child-'));
  try {
    const qea = tmpQea(dir);
    lib.syncGraphToQea(CHILD_GRAPH, qea, { dryRun: false, allowDelete: false });

    const db = new DatabaseSync(qea);
    const eid = db.prepare("SELECT Object_ID FROM t_object WHERE Alias='e1'").get().Object_ID;
    const attrs = db.prepare('SELECT Name, "Default", Notes, ea_guid FROM t_attribute WHERE Object_ID=? ORDER BY Pos, ID').all(Number(eid));
    assert.equal(attrs.length, 4, 'one EA attribute row per canonical attribute entry (incl. ledger duplicates)');
    assert.deepEqual(attrs.map((a) => a.Name), ['commit', 'commit', 'decision', 'status']);
    assert.equal(attrs[0].Default, 'aaa111');
    assert.equal(attrs[1].Default, 'bbb222');
    assert.equal(attrs[2].Default, '', 'long attribute value must not overflow the Default column');
    assert.ok(attrs[2].Notes.includes('x'.repeat(300)) && attrs[2].Notes.includes('long note'), 'long value + description go to Notes');
    assert.equal(attrs[3].Default, 'ACTIVE');
    assert.equal(new Set(attrs.map((a) => a.ea_guid)).size, 4, 'attribute ea_guid must be unique');

    const tests = db.prepare('SELECT Test, TestClass, TestType, Notes, InputData, AcceptanceCriteria, Results FROM t_objecttests WHERE Object_ID=? ORDER BY Test').all(Number(eid));
    assert.equal(tests.length, 2, 'one t_objecttests row per canonical testcase');
    const t1 = tests.find((t) => t.Test === 'AT-E1-01');
    assert.ok(t1, 'AT-E1-01 mirrored');
    assert.equal(t1.TestClass, 4, 'Acceptance Test class (mirrors import-from-kg)');
    assert.equal(t1.Notes, 'acceptance one');
    assert.equal(t1.InputData, 'tests/foo.test.js');
    assert.equal(t1.AcceptanceCriteria, 'tests/foo.test.js');
    db.close();

    // idempotent second sync: no new rows
    lib.syncGraphToQea(CHILD_GRAPH, qea, { dryRun: false, allowDelete: false });
    const db2 = new DatabaseSync(qea);
    const eid2 = db2.prepare("SELECT Object_ID FROM t_object WHERE Alias='e1'").get().Object_ID;
    assert.equal(db2.prepare('SELECT COUNT(*) AS c FROM t_attribute WHERE Object_ID=?').get(Number(eid2)).c, 4, 'no attribute rows churned by re-sync');
    assert.equal(db2.prepare('SELECT COUNT(*) AS c FROM t_objecttests WHERE Object_ID=?').get(Number(eid2)).c, 2, 'no test rows churned by re-sync');
    db2.close();

    // value change updates in place (row count stable, no duplicate)
    const changed = JSON.parse(JSON.stringify(CHILD_GRAPH));
    changed.elements[0].attributes[1].value = 'ccc333';
    lib.syncGraphToQea(changed, qea, { dryRun: false, allowDelete: false });
    const db3 = new DatabaseSync(qea);
    const eid3 = db3.prepare("SELECT Object_ID FROM t_object WHERE Alias='e1'").get().Object_ID;
    assert.equal(db3.prepare('SELECT COUNT(*) AS c FROM t_attribute WHERE Object_ID=?').get(Number(eid3)).c, 4, 'attribute update must not grow rows');
    assert.equal(!!db3.prepare('SELECT 1 FROM t_attribute WHERE Object_ID=? AND "Default"=?').get(Number(eid3), 'ccc333'), true, 'updated value applied in place');
    assert.equal(!!db3.prepare('SELECT 1 FROM t_attribute WHERE Object_ID=? AND "Default"=?').get(Number(eid3), 'bbb222'), false, 'old value replaced');
    db3.close();

    // full projection also mirrors child rows after the whole-file rebuild
    const full = lib.fullProjection(CHILD_GRAPH, qea, { dryRun: false });
    assert.ok(full.verification && full.verification.consistent === true, 'child graph full projection export equals canonical');
    const db4 = new DatabaseSync(qea);
    const eid4 = db4.prepare("SELECT Object_ID FROM t_object WHERE Alias='e1'").get().Object_ID;
    assert.equal(db4.prepare('SELECT COUNT(*) AS c FROM t_attribute WHERE Object_ID=?').get(Number(eid4)).c, 4, 'full rebuild carries attributes');
    assert.equal(db4.prepare('SELECT COUNT(*) AS c FROM t_objecttests WHERE Object_ID=?').get(Number(eid4)).c, 2, 'full rebuild carries testcases');
    db4.close();
  } finally {
    removeTree(dir);
  }
});

test('ea-qea-sync (AT-2791-16): relationship attributes are mirrored into the connector relationship_attributes_json tag, idempotent update-in-place', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ea-qea-relattr-'));
  try {
    const qea = tmpQea(dir);
    const g = {
      name: 'relattr-fixture', description: '', elements: [
        { id: 'e1', name: 'One', type: 'Business Object', description: 'd1' },
        { id: 'e2', name: 'Two', type: 'Business Object', description: 'd2' },
      ],
      relationships: [
        { id: 'r1', name: 'rel one', type: 'Association', source_id: 'e1', target_id: 'e2', description: 'rd', attributes: [{ name: 'weight', value: 'low' }, { name: 'kind', value: 'x' }] },
      ],
      views: [],
    };
    lib.syncGraphToQea(g, qea, { dryRun: false, allowDelete: false });

    // connector carries the relationship_attributes_json tag with the canonical attrs
    const db = new DatabaseSync(qea);
    const cid = db.prepare("SELECT ElementID AS cid FROM t_connectortag WHERE Property='schema_id' AND VALUE='r1'").get().cid;
    const tag = db.prepare("SELECT VALUE AS v FROM t_connectortag WHERE ElementID=? AND Property='relationship_attributes_json'").get(Number(cid));
    assert.ok(tag, 'relationship_attributes_json tag must exist');
    const parsed = JSON.parse(tag.v);
    assert.equal(parsed.length, 2, 'one tag entry per canonical relationship attribute');
    assert.equal(parsed[0].name, 'weight');
    assert.equal(parsed[0].value, 'low');

    // idempotent: re-sync keeps the tag value stable
    lib.syncGraphToQea(g, qea, { dryRun: false, allowDelete: false });
    const tag2 = db.prepare("SELECT VALUE AS v FROM t_connectortag WHERE ElementID=? AND Property='relationship_attributes_json'").get(Number(cid));
    assert.equal(tag2.v, tag.v, 're-sync must not churn the tag value when unchanged');

    // value change updates in place (no duplicate tag)
    const changed = JSON.parse(JSON.stringify(g));
    changed.relationships[0].attributes[0].value = 'high';
    lib.syncGraphToQea(changed, qea, { dryRun: false, allowDelete: false });
    const tags = db.prepare("SELECT COUNT(*) AS c, VALUE AS v FROM t_connectortag WHERE ElementID=? AND Property='relationship_attributes_json'").get(Number(cid));
    assert.equal(tags.c, 1, 'relationship attribute update must not grow rows');
    assert.equal(JSON.parse(tags.v)[0].value, 'high', 'updated attribute value applied in place');

    // attribute removal prunes the tag when the list becomes empty
    const removed = JSON.parse(JSON.stringify(g));
    removed.relationships[0].attributes = [];
    lib.syncGraphToQea(removed, qea, { dryRun: false, allowDelete: false });
    const emptyTag = db.prepare("SELECT VALUE AS v FROM t_connectortag WHERE ElementID=? AND Property='relationship_attributes_json'").get(Number(cid));
    assert.equal(emptyTag.v, '', 'empty attribute list clears the tag value');
    db.close();
  } finally {
    removeTree(dir);
  }
});

test('ea-qea-sync (AT-2791-10): incremental sync survives EA-rewritten diagram StyleEx (matched by deterministic ea_guid, no t_diagram UNIQUE crash) and is idempotent', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ea-qea-styleex-'));
  try {
    const qea = tmpQea(dir);
    const g = {
      name: 'styleex', description: 'x', elements: [], relationships: [],
      views: [
        { view_id: 'v1', view_name: 'View One', description: '', parent_element_name: '', included_elements: [], included_relationships: [] },
        { view_id: 'v2', view_name: 'View Two', description: '', parent_element_name: '', included_elements: [], included_relationships: [] },
      ],
    };
    const r1 = lib.syncGraphToQea(g, qea, { dryRun: false });
    assert.equal(r1.stats.added.diagrams, 2, 'two diagrams created');

    // Simulate EA having opened the project and rewritten StyleEx with its own
    // formatting tokens, dropping our schema_view_id anchor (kept ea_guid), plus a
    // stale orphan diagram EA kept around.
    const db = new DatabaseSync(qea);
    const syncId = db.prepare("SELECT Package_ID FROM t_package WHERE Name='ArchGraph Sync'").get().Package_ID;
    const v1 = db.prepare("SELECT Diagram_ID, ea_guid FROM t_diagram WHERE StyleEx LIKE '%schema_view_id=v1;%'").get();
    assert.ok(v1, 'v1 diagram present after sync');
    db.prepare("UPDATE t_diagram SET StyleEx='ExcludeRTF=0;SaveTag=034DF09E;Theme=:119;' WHERE Diagram_ID=?").run(Number(v1.Diagram_ID));
    db.prepare("INSERT INTO t_diagram (Name, Diagram_Type, Package_ID, ParentID, StyleEx, ea_guid) VALUES ('StaleOrphan','Logical',?,0,'',?)").run(Number(syncId), '{00000000-0000-0000-0000-00000000dead}');
    db.close();

    // Old code crashed here with UNIQUE constraint failed: t_diagram.ea_guid.
    const r2 = lib.syncGraphToQea(g, qea, { dryRun: false, allowDelete: false });
    assert.equal(r2.stats.added.diagrams, 0, 'v1 must be matched by ea_guid, not re-inserted (no UNIQUE crash)');
    assert.equal(r2.stats.updated.diagrams, 1, 'v1 diagram re-anchored with schema_view_id');

    const db2 = new DatabaseSync(qea);
    const rows = db2.prepare('SELECT COUNT(*) AS c FROM t_diagram').get().c;
    assert.equal(rows, 3, '2 canonical diagrams + 1 stale orphan; no duplicate created');
    const v1b = db2.prepare("SELECT StyleEx FROM t_diagram WHERE Diagram_ID=?").get(Number(v1.Diagram_ID));
    assert.match(v1b.StyleEx, /schema_view_id=v1;/, 'schema_view_id anchor re-injected while preserving EA tokens');
    assert.ok(v1b.StyleEx.includes('SaveTag=034DF09E'), 'EA formatting tokens preserved');
    db2.close();

    // idempotent third sync
    const r3 = lib.syncGraphToQea(g, qea, { dryRun: false, allowDelete: false });
    assert.equal(r3.stats.added.diagrams, 0, 'no churn on third sync');
    assert.equal(r3.stats.updated.diagrams, 0, 'stable after re-anchor');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ea-qea-sync (AT-2791-13): every projected diagram defaults to Freeze Visible ON (StyleEx DLKO=1), survives an EA rewrite, and is re-forced after a human unchecked it', () => {
  // GIVEN a canonical graph with views projected into an isolated .qea
  // WHEN the diagram StyleEx tokens are read back; and again after EA rewrites StyleEx;
  //   and again after a human unchecks Freeze Visible (DLKO dropped/zeroed)
  // THEN every diagram carries DLKO=1 (Freeze Visible checked) in StyleEx on every passthrough,
  //   EA-formatting tokens are preserved, and re-sync is idempotent.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ea-qea-freeze-'));
  try {
    const qea = tmpQea(dir);
    const g = {
      name: 'freeze', description: 'x', elements: [], relationships: [],
      views: [
        { view_id: 'v1', view_name: 'View One', description: '', parent_element_name: '', included_elements: [], included_relationships: [] },
        { view_id: 'v2', view_name: 'View Two', description: '', parent_element_name: '', included_elements: [], included_relationships: [] },
      ],
    };
    const r1 = lib.syncGraphToQea(g, qea, { dryRun: false });
    assert.equal(r1.stats.added.diagrams, 2, 'two diagrams created');

    let db = new DatabaseSync(qea);
    const own = db.prepare("SELECT Diagram_ID, StyleEx FROM t_diagram WHERE StyleEx LIKE '%schema_view_id%'").all();
    assert.equal(own.length, 2);
    for (const d of own) {
      assert.match(d.StyleEx, /DLKO=1(;|$)/, `diagram ${d.Diagram_ID} must default Freeze Visible ON`);
      assert.match(d.StyleEx, /schema_view_id=[^;]+;/, 'schema_view_id anchor present');
    }
    const syncId = db.prepare("SELECT Package_ID FROM t_package WHERE Name='ArchGraph Sync'").get().Package_ID;
    const v1 = db.prepare("SELECT Diagram_ID FROM t_diagram WHERE StyleEx LIKE '%schema_view_id=v1;%'").get();
    assert.ok(v1, 'v1 diagram present');
    db.close();

    // Simulate EA having rewritten StyleEx with its own formatting tokens (keeps DLKO=1,
    // drops our schema_view_id anchor).
    db = new DatabaseSync(qea);
    db.prepare("UPDATE t_diagram SET StyleEx='ExcludeRTF=0;SaveTag=034DF09E;Theme=:119;DLKO=1;' WHERE Diagram_ID=?").run(Number(v1.Diagram_ID));
    db.close();
    const r2 = lib.syncGraphToQea(g, qea, { dryRun: false });
    assert.equal(r2.stats.added.diagrams, 0, 'no re-insert after EA rewrite');
    assert.equal(r2.stats.updated.diagrams, 1, 'v1 re-anchored');
    db = new DatabaseSync(qea);
    const v1b = db.prepare("SELECT StyleEx FROM t_diagram WHERE Diagram_ID=?").get(Number(v1.Diagram_ID));
    assert.match(v1b.StyleEx, /schema_view_id=v1;/, 'anchor re-injected');
    assert.ok(v1b.StyleEx.includes('SaveTag=034DF09E'), 'EA formatting tokens preserved');
    assert.match(v1b.StyleEx, /DLKO=1(;|$)/, 'Freeze Visible stays ON after EA rewrite');
    db.close();

    // Simulate a human unchecking Freeze Visible (EA zeroes DLKO).
    db = new DatabaseSync(qea);
    db.prepare("UPDATE t_diagram SET StyleEx='schema_view_id=v1;DLKO=0;' WHERE Diagram_ID=?").run(Number(v1.Diagram_ID));
    db.close();
    const r3 = lib.syncGraphToQea(g, qea, { dryRun: false });
    db = new DatabaseSync(qea);
    const v1c = db.prepare("SELECT StyleEx FROM t_diagram WHERE Diagram_ID=?").get(Number(v1.Diagram_ID));
    assert.match(v1c.StyleEx, /DLKO=1(;|$)/, 'Freeze Visible re-forced ON after human unchecked');
    db.close();

    // idempotent: forcing an already-DLKO=1 diagram is a no-op
    const r4 = lib.syncGraphToQea(g, qea, { dryRun: false });
    assert.equal(r4.stats.added.diagrams, 0);
    assert.equal(r4.stats.updated.diagrams, 0, 'stable after freeze forced on');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ea-qea-sync (AT-2791-14): membership removal prunes stale canonical shapes/links (pruneMembership default ON), preserves live members + human-drawn (un-anchored), supports --no-prune and is idempotent', () => {
  // GIVEN a graph with elements A/B + a relationship, projected into an isolated .qea,
  //   plus a human-drawn shape (no schema anchor) and a live member with edited geometry
  // WHEN a member element and a member relationship are removed from the view and re-synced
  // THEN the stale canonical shape + link are pruned, the still-in-view member keeps its
  //   geometry, the human-drawn shape is preserved; with pruneMembership:false the stale
  //   shape stays; and a repeated sync is idempotent (no further removals).
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ea-qea-prune-'));
  try {
    const qea = tmpQea(dir);
    const g = {
      name: 'prune', description: 'x', elements: [
        { id: 'soc-os-core', name: 'Soc Os Core', type: 'Business Object', description: 'd', attributes: [], testcases: [] },
        { id: 'keep', name: 'Keep', type: 'Business Object', description: 'd', attributes: [], testcases: [] },
      ], relationships: [
        { id: 'r1', source_id: 'soc-os-core', target_id: 'keep', type: 'Association', description: 'rel', attributes: [] },
      ], views: [
        { view_id: 'v1', view_name: 'V1', description: '', parent_element_name: '', included_elements: ['soc-os-core', 'keep'], included_relationships: ['r1'] },
      ],
    };
    const r1 = lib.syncGraphToQea(g, qea, { dryRun: false });
    assert.equal(r1.stats.added.diagrams, 1);
    assert.equal(r1.stats.added.diagramObjects, 2, 'two element shapes placed');
    assert.equal(r1.stats.added.diagramLinks, 1, 'one connector line placed');

    let db = new DatabaseSync(qea);
    const diag = db.prepare("SELECT Diagram_ID FROM t_diagram WHERE StyleEx LIKE '%schema_view_id=v1;%'").get();
    assert.ok(diag);
    const keepRow = db.prepare("SELECT d.Object_ID, d.RectLeft FROM t_diagramobjects d JOIN t_object o ON o.Object_ID=d.Object_ID WHERE d.Diagram_ID=? AND o.Alias='keep'").get(Number(diag.Diagram_ID));
    db.prepare('UPDATE t_diagramobjects SET RectLeft=5555 WHERE Diagram_ID=? AND Object_ID=?').run(Number(diag.Diagram_ID), Number(keepRow.Object_ID));

    // a human-drawn shape: a t_object with NO schema anchor (empty Alias), placed on the diagram
    db.prepare("INSERT INTO t_object (Object_Type, Name, Note, Package_ID, ParentID, Alias, ea_guid) VALUES ('Class','Human Drawn','',2,0,'','{h1h1h1h1-h1h1-h1h1-h1h1-h1h1h1h1h111}')").run();
    const human = db.prepare("SELECT Object_ID FROM t_object WHERE ea_guid='{h1h1h1h1-h1h1-h1h1-h1h1-h1h1h1h1h111}'").get();
    db.prepare('INSERT INTO t_diagramobjects (Diagram_ID, Object_ID, RectLeft, RectTop, RectRight, RectBottom, Sequence) VALUES (?,?,1,1,100,80,99)').run(Number(diag.Diagram_ID), Number(human.Object_ID));
    db.close();

    // remove soc-os-core (member) AND r1 (member relationship) from the view
    const g2 = JSON.parse(JSON.stringify(g));
    g2.views[0].included_elements = ['keep'];
    g2.views[0].included_relationships = [];
    const r2 = lib.syncGraphToQea(g2, qea, { dryRun: false });
    assert.equal(r2.stats.removed.diagramObjects, 1, 'stale shape pruned');
    assert.equal(r2.stats.removed.diagramLinks, 1, 'stale link pruned');

    const db2 = new DatabaseSync(qea);
    const after = db2.prepare("SELECT o.Alias, d.RectLeft FROM t_diagramobjects d JOIN t_object o ON o.Object_ID=d.Object_ID WHERE d.Diagram_ID=?").all(Number(diag.Diagram_ID));
    const aliasSet = new Set(after.map((r) => r.Alias));
    assert.ok(!aliasSet.has('soc-os-core'), 'removed member shape pruned');
    assert.ok(aliasSet.has('keep'), 'still-in-view member kept');
    assert.ok(after.some((r) => r.Alias === '' && r.RectLeft === 1), 'human-drawn shape preserved');
    const keepAfter = after.find((r) => r.Alias === 'keep');
    assert.equal(keepAfter.RectLeft, 5555, 'live member geometry untouched');
    const linkCount = db2.prepare('SELECT COUNT(*) AS c FROM t_diagramlinks WHERE DiagramID=?').get(Number(diag.Diagram_ID)).c;
    assert.equal(linkCount, 0, 'removed relationship link pruned');
    db2.close();

    // off-switch: pruneMembership:false leaves the stale shape in place
    db = new DatabaseSync(qea);
    db.prepare("INSERT INTO t_diagramobjects (Diagram_ID, Object_ID, RectLeft, RectTop, RectRight, RectBottom, Sequence) SELECT ?, Object_ID, 10,10,180,90,100 FROM t_object WHERE Alias='soc-os-core'").run(Number(diag.Diagram_ID));
    db.close();
    const r3 = lib.syncGraphToQea(g2, qea, { dryRun: false, pruneMembership: false });
    assert.equal(r3.stats.removed.diagramObjects, 0, 'pruneMembership:false does not remove stale shape');
    db = new DatabaseSync(qea);
    const withPruneOff = db.prepare("SELECT COUNT(*) AS c FROM t_diagramobjects d JOIN t_object o ON o.Object_ID=d.Object_ID WHERE d.Diagram_ID=? AND o.Alias='soc-os-core'").get(Number(diag.Diagram_ID)).c;
    assert.equal(withPruneOff, 1, 'stale shape remains when pruning disabled');
    db.close();

    // idempotent: default ON removes the shape once, then stays stable
    const r4 = lib.syncGraphToQea(g2, qea, { dryRun: false });
    assert.equal(r4.stats.removed.diagramObjects, 1, 're-pruned on next sync');
    const r5 = lib.syncGraphToQea(g2, qea, { dryRun: false });
    assert.equal(r5.stats.removed.diagramObjects, 0, 'idempotent after prune');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ea-qea-sync (AT-2791-15): every projected diagram defaults Attributes/Operations compartments hidden (PDATA HideAtts=1;HideOps=1), survives an EA rewrite, and is idempotent', () => {
  // GIVEN a canonical graph with a view projected into an isolated .qea
  // WHEN the diagram PDATA is read back; and again after EA rewrites PDATA (re-enabling
  //   the compartments to HideAtts=0/HideOps=0)
  // THEN the diagram PDATA carries HideAtts=1;HideOps=1 on every pass (Attributes and
  //   Operations "Show Compartments" unchecked), other EA display tokens are preserved,
  //   and a third sync is idempotent.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ea-qea-display-'));
  try {
    const qea = tmpQea(dir);
    const g = {
      name: 'display', description: 'x', elements: [], relationships: [],
      views: [
        { view_id: 'v1', view_name: 'View One', description: '', parent_element_name: '', included_elements: [], included_relationships: [] },
      ],
    };
    const r1 = lib.syncGraphToQea(g, qea, { dryRun: false });
    assert.equal(r1.stats.added.diagrams, 1);

    let db = new DatabaseSync(qea);
    const d = db.prepare("SELECT Diagram_ID, PDATA FROM t_diagram WHERE StyleEx LIKE '%schema_view_id=v1;%'").get();
    assert.match(d.PDATA, /HideAtts=1(;|$)/, 'Attributes compartment hidden by default');
    assert.match(d.PDATA, /HideOps=1(;|$)/, 'Operations compartment hidden by default');
    db.close();

    // Simulate EA re-enabling the compartments (HideAtts/HideOps=0) with its own tokens
    db = new DatabaseSync(qea);
    db.prepare("UPDATE t_diagram SET PDATA='HideRel=0;SaveTag=034DF09E;HideAtts=0;HideOps=0;' WHERE Diagram_ID=?").run(Number(d.Diagram_ID));
    db.close();
    const r2 = lib.syncGraphToQea(g, qea, { dryRun: false });
    assert.equal(r2.stats.updated.diagrams, 1, 'diagram re-updated to re-apply the display default');
    db = new DatabaseSync(qea);
    const d2 = db.prepare("SELECT PDATA FROM t_diagram WHERE Diagram_ID=?").get(Number(d.Diagram_ID));
    assert.match(d2.PDATA, /HideAtts=1(;|$)/, 'Attributes hidden re-forced');
    assert.match(d2.PDATA, /HideOps=1(;|$)/, 'Operations hidden re-forced');
    assert.ok(d2.PDATA.includes('SaveTag=034DF09E'), 'EA display tokens preserved');
    db.close();

    // idempotent third sync
    const r3 = lib.syncGraphToQea(g, qea, { dryRun: false });
    assert.equal(r3.stats.updated.diagrams, 0, 'stable after display default applied');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ea-qea-sync (incremental): single element change updates only that element; steady-state timing', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ea-qea-'));
  try {
    const qea = tmpQea(dir);
    const graphCopy = path.join(dir, 'graph.json');
    const graph = copyGraphTo(graphCopy);
    lib.syncGraphToQea(graph, qea, { dryRun: false, allowDelete: false });

    const changed = JSON.parse(fs.readFileSync(graphCopy, 'utf8').replace(/^\uFEFF/, ''));
    const target = changed.elements[0];
    const newDesc = (String(target.description || '') + ' <<changed>>').trim();
    target.description = newDesc;
    fs.writeFileSync(graphCopy, JSON.stringify(changed), 'utf8');

    const t0 = Date.now();
    const r = lib.syncGraphToQea(changed, qea, { dryRun: false, allowDelete: false });
    const incMs = Date.now() - t0;

    assert.equal(r.stats.updated.elements, 1, 'exactly the changed element updated');
    assert.equal(r.stats.added.elements, 0);
    assert.equal(r.stats.skipped.elements, graph.elements.length - 1, 'all other elements skipped');
    assert.equal(r.stats.updated.relationships, 0);

    const t1 = Date.now();
    const r2 = lib.syncGraphToQea(changed, qea, { dryRun: false, allowDelete: false });
    const steadyMs = Date.now() - t1;
    assert.equal(r2.stats.updated.elements, 0);

    process.stdout.write(`[ea-qea-sync] incremental=${incMs}ms steadyState=${steadyMs}ms\n`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ea-qea-sync (view geometry read): readViewDiagramGeometry returns stored EA element rects and the connector ROUTE (t_diagramlinks.Path, never the Geometry override string) aligned by schema id; null when the view has no diagram', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ea-qea-geo-'));
  try {
    const qea = tmpQea(dir);
    const g = {
      name: 'geometry', description: 'x',
      elements: [
        { id: 'e1', name: 'Element One', type: 'Business Object', description: '' },
        { id: 'e2', name: 'Element Two', type: 'Business Object', description: '' },
      ],
      relationships: [
        { id: 'r1', name: 'R1', type: 'Association', source_id: 'e1', target_id: 'e2', description: '' },
        { id: 'r2', name: 'R2', type: 'Association', source_id: 'e2', target_id: 'e1', description: '' },
      ],
      views: [
        { view_id: 'v1', view_name: 'View One', description: '', included_elements: ['e1', 'e2'], included_relationships: ['r1', 'r2'] },
      ],
    };
    lib.syncGraphToQea(g, qea, { dryRun: false, allowDelete: false });

    // Plant known geometry as EA would after manual layout: element rects in
    // t_diagramobjects, the connector route (bend points) in t_diagramlinks.Path and
    // the non-route override tokens (SX/SY/EX/EY + EDGE) in t_diagramlinks.Geometry.
    // The sync never rewrites existing geometry, so the reader must return exactly these.
    const db = new DatabaseSync(qea);
    const guid = lib.deterministicGuid('diag:v1');
    const diag = db.prepare('SELECT Diagram_ID FROM t_diagram WHERE ea_guid=?').get(guid);
    assert.ok(diag, 'v1 diagram present');
    const e1 = db.prepare("SELECT Object_ID FROM t_object WHERE Alias='e1'").get();
    db.prepare('UPDATE t_diagramobjects SET RectLeft=1111, RectTop=444, RectRight=3333, RectBottom=222 WHERE Diagram_ID=? AND Object_ID=?')
      .run(Number(diag.Diagram_ID), Number(e1.Object_ID));
    const routed = db.prepare("SELECT dl.ConnectorID FROM t_diagramlinks dl JOIN t_connectortag t ON t.ElementID=dl.ConnectorID AND t.Property='schema_id' WHERE dl.DiagramID=? AND t.VALUE='r1'").get(Number(diag.Diagram_ID));
    assert.ok(routed, 'r1 connector placed');
    db.prepare("UPDATE t_diagramlinks SET Path='10:20;30:40;50:60', Geometry='SX=0;SY=0;EX=0;EY=0;EDGE=2;' WHERE DiagramID=? AND ConnectorID=?")
      .run(Number(diag.Diagram_ID), Number(routed.ConnectorID));
    db.close();

    const geo = lib.readViewDiagramGeometry(qea, 'v1');
    assert.ok(geo, 'geometry returned for a synced view');
    assert.deepEqual(geo.elements.map((x) => x.id).sort(), ['e1', 'e2']);
    assert.deepEqual(geo.elements.find((x) => x.id === 'e1'), { id: 'e1', left: 1111, top: 444, right: 3333, bottom: 222 }, 'stored EA element rect (left<right, top>bottom) read back exactly');
    const r1 = geo.relationships.find((r) => r.id === 'r1');
    assert.deepEqual(r1, {
      id: 'r1',
      path: '10:20;30:40;50:60',
      points: [{ x: 10, y: 20 }, { x: 30, y: 40 }, { x: 50, y: 60 }],
      edge: 2,
      geometry: 'SX=0;SY=0;EX=0;EY=0;EDGE=2;',
    }, 'connector route read from t_diagramlinks.Path, override kept separately under geometry');
    for (const r of geo.relationships) {
      assert.equal(typeof r.path, 'string', `relationship ${r.id} path is the EA route string`);
      assert.ok(!r.path.includes('SX=') && !r.path.includes('EDGE='), `relationship ${r.id} path must be the route, not the Geometry override string`);
      assert.ok(Array.isArray(r.points), `relationship ${r.id} points is a parsed array`);
    }
    const r2 = geo.relationships.find((r) => r.id === 'r2');
    assert.deepEqual(r2, { id: 'r2', path: '', points: [], edge: null, geometry: '' }, 'auto-routed connector has an empty route and no override by default');

    assert.equal(lib.readViewDiagramGeometry(qea, 'no-such-view'), null, 'view without an EA diagram → null (server maps to present:false)');
    assert.equal(lib.readViewDiagramGeometry(qea, ''), null, 'blank view id → null');
  } finally {
    removeTree(dir);
  }
});

test('ea-qea-sync (AT-2791-17): allowDelete removes projection-owned elements, relationships AND views gone from canonical, cascading their tags/links; human-drawn un-anchored content is preserved', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ea-qea-del-'));
  try {
    const qea = tmpQea(dir);
    const g = {
      name: 'del-fixture', description: '', elements: [
        { id: 'e1', name: 'One', type: 'Business Object', description: 'd1' },
        { id: 'e2', name: 'Two', type: 'Business Object', description: 'd2' },
        { id: 'e3', name: 'Three', type: 'Application Component', description: 'd3' },
      ],
      relationships: [
        { id: 'r1', name: 'R1', type: 'Association', source_id: 'e1', target_id: 'e2', description: 'rd1' },
        { id: 'r2', name: 'R2', type: 'Association', source_id: 'e2', target_id: 'e3', description: 'rd2' },
      ],
      views: [
        { view_id: 'v1', view_name: 'View One', description: '', included_elements: ['e1', 'e2'], included_relationships: ['r1'] },
        { view_id: 'v2', view_name: 'View Two', description: '', included_elements: ['e2', 'e3'], included_relationships: ['r2'] },
      ],
    };
    lib.syncGraphToQea(g, qea, { dryRun: false, allowDelete: false });

    // plant a human-drawn (un-anchored) object + a human-drawn diagram that must survive
    let db = new DatabaseSync(qea);
    db.prepare("INSERT INTO t_object (Object_Type, Name, ea_guid) VALUES ('Class', 'Human Box', '{11111111-1111-1111-1111-111111111111}')").run();
    db.prepare("INSERT INTO t_diagram (Name, Diagram_Type, ea_guid) VALUES ('Human Diagram', 'Logical', '{22222222-2222-2222-2222-222222222222}')").run();
    db.close();

    // remove r1 (relationship), e3 (element) and v2 (view) from canonical
    const g2 = JSON.parse(JSON.stringify(g));
    g2.relationships = g2.relationships.filter((r) => r.id !== 'r1');
    g2.elements = g2.elements.filter((e) => e.id !== 'e3');
    g2.views = g2.views.filter((v) => v.view_id !== 'v2');
    const r = lib.syncGraphToQea(g2, qea, { dryRun: false, allowDelete: true });
    // candidates: r1 (relationship) + e3 (element) + v2 (diagram). e3's attached connector r2 cascades.
    assert.equal(r.stats.deleteCandidates, 3, 'removed relationship + element + view are delete candidates');
    assert.equal(r.stats.deleted, 3, 'all three are deleted');

    db = new DatabaseSync(qea);
    const r1tag = db.prepare("SELECT ElementID FROM t_connectortag WHERE Property='schema_id' AND VALUE='r1'").get();
    assert.ok(!r1tag, 'relationship r1 (schema_id anchor) is removed');
    const e3row = db.prepare("SELECT Object_ID FROM t_object WHERE Alias='e3'").get();
    assert.ok(!e3row, 'element e3 is removed');
    // e3's connector r2 must be gone too (element deletion cascades attached connectors)
    const r2tag = db.prepare("SELECT ElementID FROM t_connectortag WHERE Property='schema_id' AND VALUE='r2'").get();
    assert.ok(!r2tag, 'connector attached to the deleted element is cascaded');
    // removed view's diagram is deleted
    const v2diag = db.prepare('SELECT Diagram_ID FROM t_diagram WHERE ea_guid=?').get(lib.deterministicGuid('diag:v2'));
    assert.ok(!v2diag, 'removed view v2 diagram is deleted');
    // no orphan connector-tag rows for the deleted connectors
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM t_connectortag WHERE ElementID NOT IN (SELECT Connector_ID FROM t_connector)").get().c, 0, 'no orphan connector tags');
    // human-drawn un-anchored object + diagram survive
    const human = db.prepare("SELECT Object_ID FROM t_object WHERE Name='Human Box'").get();
    assert.ok(human, 'human-drawn un-anchored object is preserved');
    const humanDiag = db.prepare('SELECT Diagram_ID FROM t_diagram WHERE ea_guid=?').get('{22222222-2222-2222-2222-222222222222}');
    assert.ok(humanDiag, 'human-drawn diagram is preserved');
    db.close();
  } finally {
    removeTree(dir);
  }
});

test('ea-qea-sync (migration): projection lives in argo/scripts; no top-level scripts/ea-qea-sync residue', () => {
  assert.equal(fs.existsSync(path.join(ROOT, 'scripts', 'ea-qea-sync.js')), false, 'top-level scripts/ea-qea-sync.js removed');
  assert.equal(fs.existsSync(path.join(ROOT, 'scripts', 'ea-qea-sync-lib.js')), false, 'top-level scripts/ea-qea-sync-lib.js removed');
  assert.equal(fs.existsSync(path.join(ROOT, 'argo', 'scripts', 'ea-qea-sync.js')), true, 'moved to argo/scripts/ea-qea-sync.js');
  assert.equal(fs.existsSync(path.join(ROOT, 'argo', 'scripts', 'ea-qea-sync-lib.js')), true, 'moved to argo/scripts/ea-qea-sync-lib.js');

  const filesToScan = [];
  for (const dirName of ['argo']) {
    const base = path.join(ROOT, dirName);
    if (!fs.existsSync(base)) { continue; }
    const walk = (d) => {
      for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
        const full = path.join(d, entry.name);
        if (entry.isDirectory()) { walk(full); }
        else if (/\.(js|md)$/.test(entry.name)) { filesToScan.push(full); }
      }
    };
    walk(base);
  }
  for (const file of filesToScan) {
    const content = fs.readFileSync(file, 'utf8');
    const cleaned = content.split('argo/scripts/ea-qea-sync').join('');
    assert.ok(!cleaned.includes('scripts/ea-qea-sync'), `no stale top-level scripts/ea-qea-sync reference in ${file}`);
    assert.ok(!cleaned.includes('"ea-qea.json"') && !cleaned.includes("'ea-qea.json'"), `no ea-qea.json config reference in ${file}`);
  }
});
