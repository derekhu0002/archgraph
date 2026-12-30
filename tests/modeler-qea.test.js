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

function tmpWorkspace(prefix, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const file = path.join(dir, 'isolated.qea');
  fs.copyFileSync(TEMPLATE, file);
  if (options.customSchema) {
    fs.cpSync(path.join(ROOT, '.argo', 'schema'), path.join(dir, '.argo', 'schema'), { recursive: true });
  }
  return { dir, file };
}

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function rootPackageGuid(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  const row = db.prepare('SELECT ea_guid FROM t_package WHERE Parent_ID=0 ORDER BY Package_ID LIMIT 1').get();
  db.close();
  return row.ea_guid;
}

function newGuid(tag) {
  return `{TEST-${tag}-${crypto.randomUUID().toUpperCase()}}`;
}

function seedCanonicalElement(file, packageGuid, name) {
  const db = new DatabaseSync(file);
  try {
    const pkg = db.prepare('SELECT Package_ID FROM t_package WHERE ea_guid=?').get(packageGuid);
    const eaGuid = newGuid('CANON-EL');
    const result = db.prepare(
      "INSERT INTO t_object (Object_Type,Name,Alias,Note,Package_ID,Stereotype,Status,ea_guid) VALUES ('Class',?,?,?,?,?,?,?)",
    ).run(name, '', 'canonical element', pkg.Package_ID, 'default_263C88_BusinessObject', 'Proposed', eaGuid);
    const objectId = Number(result.lastInsertRowid);
    db.prepare("INSERT INTO t_objectproperties (Object_ID,Property,Value,Notes,ea_guid) VALUES (?,?,?,?,?)")
      .run(objectId, 'schema_id', 'canonical-element-1', '', newGuid('TAG'));
    return { eaGuid, objectId, schemaId: 'canonical-element-1' };
  } finally {
    db.close();
  }
}

function seedCanonicalRelationship(file, sourceObjectId, targetObjectId) {
  const db = new DatabaseSync(file);
  try {
    const eaGuid = newGuid('CANON-REL');
    const result = db.prepare(
      "INSERT INTO t_connector (Name,Direction,Notes,Connector_Type,Stereotype,Start_Object_ID,End_Object_ID,SourceIsAggregate,DestIsAggregate,ea_guid) VALUES (?,?,?,?,?,?,?,?,?,?)",
    ).run('canonical relation', 'Source -> Destination', 'canonical relationship', 'Association', 'default_263C88_Association', sourceObjectId, targetObjectId, 0, 0, eaGuid);
    const connectorId = Number(result.lastInsertRowid);
    db.prepare("INSERT INTO t_connectortag (ElementID,Property,VALUE,NOTES,ea_guid) VALUES (?,?,?,?,?)")
      .run(connectorId, 'schema_id', 'canonical-relationship-1', '', newGuid('TAG'));
    return { eaGuid, connectorId, schemaId: 'canonical-relationship-1' };
  } finally {
    db.close();
  }
}

function seedCanonicalDiagram(file, packageGuid, name) {
  const db = new DatabaseSync(file);
  try {
    const pkg = db.prepare('SELECT Package_ID FROM t_package WHERE ea_guid=?').get(packageGuid);
    const eaGuid = newGuid('CANON-DIAG');
    const result = db.prepare(
      "INSERT INTO t_diagram (Package_ID,Diagram_Type,Name,Notes,Stereotype,StyleEx,ea_guid) VALUES (?,?,?,?,?,?,?)",
    ).run(pkg.Package_ID, 'Logical', name, 'canonical diagram', 'SchemaView', 'schema_view_id=canonical-view-1;', eaGuid);
    return { eaGuid, diagramId: Number(result.lastInsertRowid), viewId: 'canonical-view-1' };
  } finally {
    db.close();
  }
}

async function createModelerFixture(prefix, options = {}) {
  const { dir, file } = tmpWorkspace(prefix, options);
  const context = modeler.loadModelerSchema(dir);
  const pkg = rootPackageGuid(file);
  const result = await modeler.applyModelerMutations({
    qeaPath: file,
    workspaceRoot: dir,
    context,
    mutations: [
      { type: 'addDiagram', packageGuid: pkg, diagram: { name: 'Modeler View' } },
    ],
  });
  const diagramGuid = result.results[0].diagram.ea_guid;
  return { dir, file, context, pkg, diagramGuid };
}

test('modeler-qea: GIVEN native attributes WHEN editing by owner and identity THEN only requested columns change', async t => {
  const { dir, file, context, pkg } = await createModelerFixture('modeler-native-fields-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const apply = (...mutations) => modeler.applyModelerMutations({ qeaPath: file, context, mutations });
  const guid = newGuid('OWNER');
  const other = newGuid('OTHER');
  const attributeGuid = newGuid('FIELD');
  await apply(
    { type: 'addElement', packageGuid: pkg, element: { name: 'One', type: 'Business Object', ea_guid: guid } },
    { type: 'addElement', packageGuid: pkg, element: { name: 'Two', type: 'Business Object', ea_guid: other } },
    { type: 'addAttribute', guid, attribute: { name: 'code', ea_guid: attributeGuid, static: true, lowerBound: '2' } },
  );
  const db = new DatabaseSync(file);
  try {
    db.prepare("UPDATE t_attribute SET StyleEx='opaque' WHERE ea_guid=?").run(attributeGuid);
    db.prepare("INSERT INTO t_attribute (Object_ID,Name,Pos) SELECT Object_ID,'code',32 FROM t_object WHERE ea_guid=?").run(guid);
  } finally { db.close(); }
  const fields = () => modeler.readModelerModel(file, { typeMapping: context.typeMapping })
    .elements.find(e => e.ea_guid === guid).attributes;
  const [first, legacy] = fields();
  assert.ok(Number.isInteger(legacy.id));
  const edit = { type: 'updateAttribute', guid, attributeGuid };
  const patch = { name: 'count', type: 'Integer', scope: 'Private', value: '42', description: 'line 1\nline 2' };
  const result = await apply(
    { ...edit, patch },
    { type: 'updateAttribute', guid, attributeId: legacy.id, patch: { description: 'legacy' } },
  );
  assert.deepEqual(result.results[0].attribute, { ...first, ...patch });
  assert.deepEqual(fields(), [{ ...first, ...patch }, { ...legacy, description: 'legacy' }]);
  const reopened = new DatabaseSync(file, { readOnly: true });
  try {
    assert.equal(reopened.prepare('SELECT StyleEx FROM t_attribute WHERE ID=?').get(first.id).StyleEx, 'opaque');
  } finally { reopened.close(); }
  await assert.rejects(apply({ ...edit, patch: { name: '  ' } }), /name/);
  await assert.rejects(apply({ ...edit, patch: { value: 'rollback' } }, { ...edit, guid: other, patch }), /attribute/i);
  assert.equal(fields()[0].value, '42');
  const canonical = seedCanonicalElement(file, pkg, 'Read only');
  await assert.rejects(apply({ ...edit, guid: canonical.eaGuid, patch }), /read-only/);
});

test('modeler-qea: GIVEN EA root and child packages WHEN saving Notes THEN both EA representations agree and canonical packages stay protected', async t => {
  const { dir, file, context, pkg } = await createModelerFixture('modeler-package-notes-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const apply = (...mutations) => modeler.applyModelerMutations({ qeaPath: file, context, mutations });
  const guid = newGuid('CHILD');
  const packageRow = id => modeler.readModelerModel(file).packages.find(p => p.ea_guid === id);
  const notes = (id, description) => ({ type: 'updatePackage', guid: id, patch: { description } });
  await apply({ type: 'addPackage', parentGuid: pkg, package: { ea_guid: guid, name: 'Child', description: 'created' } });
  const objectNotes = () => {
    const db = new DatabaseSync(file, { readOnly: true });
    try { return db.prepare('SELECT Note FROM t_object WHERE ea_guid=?').get(guid).Note; }
    finally { db.close(); }
  };
  assert.equal(objectNotes(), 'created');
  await apply(notes(pkg, 'Root'), notes(guid, 'edited'));
  assert.equal(packageRow(pkg).description, 'Root');
  assert.equal(packageRow(guid).description, 'edited');
  assert.equal(objectNotes(), 'edited');
  await apply(notes(guid, ''));
  assert.equal(objectNotes(), '');
  const db = new DatabaseSync(file);
  try {
    db.prepare("INSERT INTO t_objectproperties (Object_ID,Property,Value) SELECT Object_ID,'schema_id','canonical-pkg' FROM t_object WHERE ea_guid=?").run(guid);
  } finally { db.close(); }
  assert.equal(packageRow(guid).provenance, 'canonical-projection');
  await assert.rejects(apply(notes(guid, 'blocked')), /read-only/);
  assert.equal(packageRow(guid).description, '');
});

test('modeler-qea: .qea target resolution follows argo-init rules and reports missing/ambiguous targets safely', () => {
  const { dir, file } = tmpWorkspace('modeler-target-');
  try {
    // sole root *.qea
    const rootTarget = modeler.resolveQeaTarget({ workspaceRoot: dir, env: {} });
    assert.equal(rootTarget.source, 'root-*.qea');
    assert.equal(rootTarget.qeaPath, file);

    // explicit --qea (outside the workspace is valid)
    const externalDir = fs.mkdtempSync(path.join(os.tmpdir(), 'modeler-external-'));
    try {
      const external = path.join(externalDir, 'outside.qea');
      fs.copyFileSync(TEMPLATE, external);
      const explicit = modeler.resolveQeaTarget({ workspaceRoot: dir, qea: external, env: {} });
      assert.equal(explicit.source, '--qea');
      assert.equal(explicit.qeaPath, external);

      // ARGO_EA_QEA takes priority over the sole root *.qea
      const envTarget = modeler.resolveQeaTarget({ workspaceRoot: dir, env: { ARGO_EA_QEA: external } });
      assert.equal(envTarget.source, 'ARGO_EA_QEA');
      assert.equal(envTarget.qeaPath, external);

      // missing ARGO_EA_QEA target fails without touching the model
      const hashBefore = sha256File(file);
      assert.throws(
        () => modeler.resolveQeaTarget({ workspaceRoot: dir, env: { ARGO_EA_QEA: path.join(externalDir, 'missing.qea') } }),
        /ARGO_EA_QEA.*不存在/,
      );
      assert.equal(sha256File(file), hashBefore);
    } finally {
      fs.rmSync(externalDir, { recursive: true, force: true });
    }

    // ambiguous root *.qea fails and never modifies either file
    const second = path.join(dir, 'second.qea');
    fs.copyFileSync(TEMPLATE, second);
    const firstHash = sha256File(file);
    const secondHash = sha256File(second);
    assert.throws(() => modeler.resolveQeaTarget({ workspaceRoot: dir, env: {} }), /多个 \.qea|argo-init/);
    assert.equal(sha256File(file), firstHash);
    assert.equal(sha256File(second), secondHash);

    // missing target in an empty workspace
    const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'modeler-empty-'));
    try {
      assert.throws(() => modeler.resolveQeaTarget({ workspaceRoot: emptyDir, env: {} }), /未找到 \.qea|argo-init/);
      assert.deepEqual(fs.readdirSync(emptyDir), []);
    } finally {
      fs.rmSync(emptyDir, { recursive: true, force: true });
    }

    // legacy EA model gets a clear conversion hint
    const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'modeler-legacy-'));
    try {
      fs.writeFileSync(path.join(legacyDir, 'old.eap'), 'legacy');
      assert.throws(() => modeler.resolveQeaTarget({ workspaceRoot: legacyDir, env: {} }), /旧格式|转换为 \.qea/);
    } finally {
      fs.rmSync(legacyDir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('modeler-qea: read model distinguishes working-model vs canonical projection and returns packages/geometry', async () => {
  const { dir, file, context, pkg, diagramGuid } = await createModelerFixture('modeler-read-');
  try {
    const created = await modeler.applyModelerMutations({
      qeaPath: file,
      workspaceRoot: dir,
      context,
      mutations: [
        { type: 'addElement', packageGuid: pkg, diagramGuid, geometry: { left: 40, top: 120, right: 220, bottom: 30 }, element: { name: 'Working Alpha', type: 'Business Actor', description: 'draft' } },
        { type: 'addElement', packageGuid: pkg, element: { name: 'Working Beta', type: 'Business Object' } },
      ],
    });
    const alphaGuid = created.results[0].element.ea_guid;
    const betaGuid = created.results[1].element.ea_guid;
    const rel = await modeler.applyModelerMutations({
      qeaPath: file,
      workspaceRoot: dir,
      context,
      mutations: [{ type: 'addRelationship', diagramGuid, path: '100:60;160:70', relationship: { name: 'relates', type: 'Association', sourceGuid: alphaGuid, targetGuid: betaGuid } }],
    });
    const canonicalElement = seedCanonicalElement(file, pkg, 'Canonical Element');
    const canonicalRelationship = seedCanonicalRelationship(file, canonicalElement.objectId, canonicalElement.objectId);
    const canonicalDiagram = seedCanonicalDiagram(file, pkg, 'Canonical View');

    const model = modeler.readModelerModel(file, { typeMapping: context.typeMapping });
    assert.ok(model.packages.length >= 2, 'packages are read from t_package');
    assert.ok(model.packages.some((entry) => entry.ea_guid === pkg));
    assert.deepEqual(model.packages[0].parentGuid, null);
    assert.ok(model.elements.some((entry) => entry.ea_guid === alphaGuid && entry.provenance === 'qea-working-model'));
    assert.ok(model.elements.some((entry) => entry.ea_guid === canonicalElement.eaGuid && entry.provenance === 'canonical-projection'));
    assert.ok(model.relationships.some((entry) => entry.ea_guid === rel.results[0].relationship.ea_guid && entry.provenance === 'qea-working-model'));
    assert.ok(model.relationships.some((entry) => entry.ea_guid === canonicalRelationship.eaGuid && entry.provenance === 'canonical-projection'));

    const view = model.diagrams.find((entry) => entry.ea_guid === diagramGuid);
    assert.equal(view.provenance, 'qea-working-model');
    assert.deepEqual(view.geometry.elements.find((entry) => entry.ea_guid === alphaGuid).geometry, { left: 40, top: 120, right: 220, bottom: 30 });
    assert.equal(view.geometry.elements.some((entry) => entry.ea_guid === betaGuid), false, 'elements not placed on the diagram are absent from view geometry');
    const link = view.geometry.links.find((entry) => entry.ea_guid === rel.results[0].relationship.ea_guid);
    assert.equal(link.path, '100:60;160:70');
    assert.deepEqual(link.points, [{ x: 100, y: 60 }, { x: 160, y: 70 }]);
    const canonicalView = model.diagrams.find((entry) => entry.view_id === canonicalDiagram.viewId);
    assert.equal(canonicalView.provenance, 'canonical-projection');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('modeler-qea: writes round-trip through EA tables/columns with backups and leave canonical JSON untouched', async () => {
  const { dir, file, context, pkg, diagramGuid } = await createModelerFixture('modeler-roundtrip-');
  try {
    const sentinelDir = path.join(dir, 'design', 'KG');
    fs.mkdirSync(sentinelDir, { recursive: true });
    const sentinel = path.join(sentinelDir, 'SystemArchitecture.json');
    fs.writeFileSync(sentinel, '{"name":"sentinel","elements":[],"relationships":[],"views":[]}\n');
    const sentinelHash = sha256File(sentinel);

    const created = await modeler.applyModelerMutations({
      qeaPath: file,
      workspaceRoot: dir,
      context,
      mutations: [
        { type: 'addElement', packageGuid: pkg, diagramGuid, geometry: { left: 10, top: 20, right: 110, bottom: 90 }, element: { name: 'Alpha', type: 'Business Actor', description: 'first' } },
        { type: 'addElement', packageGuid: pkg, diagramGuid, geometry: { left: 200, top: 100, right: 300, bottom: 10 }, element: { name: 'Beta', type: 'Business Object' } },
      ],
    });
    const alphaGuid = created.results[0].element.ea_guid;
    const betaGuid = created.results[1].element.ea_guid;
    assert.ok(fs.existsSync(created.backup), 'a pre-write backup is created under .argo/temp/qea-backups');
    assert.ok(created.backup.includes(path.join('.argo', 'temp', 'qea-backups')));

    const rel = await modeler.applyModelerMutations({
      qeaPath: file,
      workspaceRoot: dir,
      context,
      mutations: [{ type: 'addRelationship', diagramGuid, path: '10:20;30:40', relationship: { name: 'uses', type: 'Association', sourceGuid: alphaGuid, targetGuid: betaGuid } }],
    });
    const relGuid = rel.results[0].relationship.ea_guid;

    const db = new DatabaseSync(file, { readOnly: true });
    const objectRow = db.prepare('SELECT Name,Object_Type,Stereotype,Note,Status FROM t_object WHERE ea_guid=?').get(alphaGuid);
    assert.equal(objectRow.Name, 'Alpha');
    assert.equal(objectRow.Stereotype, context.typeMapping.elements['Business Actor'].stereotype, 'EA receives the schema-driven stereotype');
    assert.equal(objectRow.Object_Type, context.typeMapping.elements['Business Actor'].baseType);
    assert.equal(objectRow.Note, 'first');
    const connectorRow = db.prepare('SELECT Name,Connector_Type,Stereotype,Direction,Start_Object_ID,End_Object_ID FROM t_connector WHERE ea_guid=?').get(relGuid);
    assert.equal(connectorRow.Connector_Type, context.typeMapping.relationships.Association.baseType);
    assert.equal(connectorRow.Stereotype, context.typeMapping.relationships.Association.stereotype);
    const rectRow = db.prepare(
      'SELECT RectLeft,RectTop,RectRight,RectBottom FROM t_diagramobjects WHERE Diagram_ID=(SELECT Diagram_ID FROM t_diagram WHERE ea_guid=?) AND Object_ID=(SELECT Object_ID FROM t_object WHERE ea_guid=?)',
    ).get(diagramGuid, alphaGuid);
    assert.deepEqual({ ...rectRow }, { RectLeft: 10, RectTop: 90, RectRight: 110, RectBottom: 20 }, 'EA convention: top>bottom (input normalized)');
    const linkRow = db.prepare(
      'SELECT Path,Geometry FROM t_diagramlinks WHERE DiagramID=(SELECT Diagram_ID FROM t_diagram WHERE ea_guid=?) AND ConnectorID=(SELECT Connector_ID FROM t_connector WHERE ea_guid=?)',
    ).get(diagramGuid, relGuid);
    assert.equal(linkRow.Path, '10:20;30:40', 'route path is stored as x:y;x:y');
    db.close();

    // update + geometry + membership operations
    const secondDiagram = await modeler.applyModelerMutations({
      qeaPath: file, workspaceRoot: dir, context,
      mutations: [{ type: 'addDiagram', packageGuid: pkg, diagram: { name: 'Second View', description: 'draft view' } }],
    });
    const secondGuid = secondDiagram.results[0].diagram.ea_guid;
    const updates = await modeler.applyModelerMutations({
      qeaPath: file, workspaceRoot: dir, context,
      mutations: [
        { type: 'updateElement', guid: alphaGuid, patch: { name: 'Alpha Renamed', description: 'updated' } },
        { type: 'updateRelationship', guid: relGuid, patch: { name: 'uses renamed' } },
        { type: 'updateDiagram', guid: secondGuid, patch: { name: 'Second Renamed' } },
        { type: 'addExistingElementToDiagram', diagramGuid: secondGuid, guid: alphaGuid, geometry: { left: 50, top: 100, right: 150, bottom: 20 } },
        { type: 'addExistingRelationshipToDiagram', diagramGuid: secondGuid, guid: relGuid, path: '5:6;7:8' },
        { type: 'setElementGeometry', diagramGuid: secondGuid, guid: alphaGuid, geometry: { left: 60, top: 110, right: 160, bottom: 30 } },
        { type: 'setRelationshipGeometry', diagramGuid: secondGuid, guid: relGuid, points: [{ x: 9, y: 10 }, { x: 11, y: 12 }] },
        { type: 'layoutDiagram', diagramGuid: secondGuid, mode: 'relayout' },
      ],
    });
    assert.equal(updates.results[0].element.name, 'Alpha Renamed');
    assert.equal(updates.results[1].relationship.name, 'uses renamed');
    assert.equal(updates.results[2].diagram.name, 'Second Renamed');
    const dbLayout = new DatabaseSync(file, { readOnly: true });
    const laidOut = dbLayout.prepare('SELECT RectLeft,RectTop,RectRight,RectBottom FROM t_diagramobjects WHERE Diagram_ID=(SELECT Diagram_ID FROM t_diagram WHERE ea_guid=?) AND Object_ID=(SELECT Object_ID FROM t_object WHERE ea_guid=?)').get(secondGuid, alphaGuid);
    assert.ok(laidOut.RectTop > laidOut.RectBottom, 'layout writes EA top>bottom order');
    assert.ok(laidOut.RectRight > laidOut.RectLeft, 'layout writes EA x-left<x-right order');
    const updatedLink = dbLayout.prepare('SELECT Path FROM t_diagramlinks WHERE DiagramID=(SELECT Diagram_ID FROM t_diagram WHERE ea_guid=?) AND ConnectorID=(SELECT Connector_ID FROM t_connector WHERE ea_guid=?)').get(secondGuid, relGuid);
    assert.equal(updatedLink.Path, '9:10;11:12');
    dbLayout.close();

    // removal (membership, relationship, element, diagram)
    await modeler.applyModelerMutations({
      qeaPath: file, workspaceRoot: dir, context,
      mutations: [
        { type: 'removeExistingRelationshipFromDiagram', diagramGuid: secondGuid, guid: relGuid },
        { type: 'removeExistingElementFromDiagram', diagramGuid: secondGuid, guid: alphaGuid },
        { type: 'removeRelationship', guid: relGuid },
        { type: 'removeElement', guid: alphaGuid },
        { type: 'removeDiagram', guid: secondGuid },
      ],
    });
    const dbAfter = new DatabaseSync(file, { readOnly: true });
    assert.equal(dbAfter.prepare('SELECT COUNT(*) AS count FROM t_object WHERE ea_guid=?').get(alphaGuid).count, 0);
    assert.equal(dbAfter.prepare('SELECT COUNT(*) AS count FROM t_connector WHERE ea_guid=?').get(relGuid).count, 0);
    assert.equal(dbAfter.prepare('SELECT COUNT(*) AS count FROM t_diagram WHERE ea_guid=?').get(secondGuid).count, 0);
    dbAfter.close();

    assert.equal(sha256File(sentinel), sentinelHash, 'canonical SystemArchitecture.json is never touched');
    assert.equal(fs.existsSync(`${file}.lock`), false, 'lock file is released after writes');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('modeler-qea: canonical projection rows are read-only for element/relationship/diagram mutations', async () => {
  const { dir, file, context, pkg, diagramGuid } = await createModelerFixture('modeler-canonical-');
  try {
    const canonicalElement = seedCanonicalElement(file, pkg, 'Canonical Element');
    const canonicalRelationship = seedCanonicalRelationship(file, canonicalElement.objectId, canonicalElement.objectId);
    const canonicalDiagram = seedCanonicalDiagram(file, pkg, 'Canonical View');
    const working = await modeler.applyModelerMutations({
      qeaPath: file, workspaceRoot: dir, context,
      mutations: [
        { type: 'addElement', packageGuid: pkg, diagramGuid, element: { name: 'Working', type: 'Business Object' } },
        { type: 'addExistingElementToDiagram', diagramGuid, guid: canonicalElement.eaGuid },
      ],
    });
    const workingGuid = working.results[0].element.ea_guid;

    // GIVEN the same protected element on two diagrams WHEN changing bounds THEN only that occurrence changes.
    const seed = new DatabaseSync(file);
    seed.prepare('INSERT INTO t_diagramobjects (Diagram_ID,Object_ID,RectLeft,RectTop,RectRight,RectBottom) VALUES (?,?,10,-10,110,-80)')
      .run(canonicalDiagram.diagramId,canonicalElement.objectId);
    seed.close();
    const move = (diagramGuid,left) => ({type:'setElementGeometry',diagramGuid,guid:canonicalElement.eaGuid,
      geometry:{left,top:-60,right:left+180,bottom:-180}});
    const apply = mutations => modeler.applyModelerMutations({qeaPath:file,workspaceRoot:dir,context,mutations});
    await apply([move(canonicalDiagram.eaGuid,70),move(diagramGuid,210)]);
    await assert.rejects(apply([{...move(canonicalDiagram.eaGuid,40),guid:workingGuid}]),/not a member/);
    await assert.rejects(apply([move(diagramGuid,20),{type:'removeElement',guid:canonicalElement.eaGuid}]),/read-only/i);
    const attempts = [
      { type: 'updateElement', guid: canonicalElement.eaGuid, patch: { name: 'Hacked' } },
      { type: 'updateElement', id: canonicalElement.schemaId, patch: { name: 'Hacked' } },
      { type: 'removeElement', guid: canonicalElement.eaGuid },
      { type: 'updateRelationship', guid: canonicalRelationship.eaGuid, patch: { name: 'Hacked' } },
      { type: 'removeRelationship', guid: canonicalRelationship.eaGuid },
      { type: 'updateDiagram', guid: canonicalDiagram.eaGuid, patch: { name: 'Hacked' } },
      { type: 'removeDiagram', guid: canonicalDiagram.eaGuid },
      { type: 'removeExistingElementFromDiagram', diagramGuid: canonicalDiagram.eaGuid, guid: canonicalElement.eaGuid },
      { type: 'setElementAppearance', diagramGuid, guid: canonicalElement.eaGuid, appearance:{BCol:123} },
      { type: 'addExistingElementToDiagram', diagramGuid: canonicalDiagram.eaGuid, guid: workingGuid },
      { type: 'layoutDiagram', diagramGuid: canonicalDiagram.eaGuid, mode: 'relayout' },
    ];
    for (const mutation of attempts) {
      await assert.rejects(
        () => modeler.applyModelerMutations({ qeaPath: file, workspaceRoot: dir, context, mutations: [mutation] }),
        /canonical-owned|read-only/i,
        `expected read-only rejection for ${mutation.type}`,
      );
    }
    const db = new DatabaseSync(file, { readOnly: true });
    assert.deepEqual(db.prepare('SELECT RectLeft,RectTop,RectRight,RectBottom FROM t_diagramobjects WHERE Object_ID=? ORDER BY RectLeft')
      .all(canonicalElement.objectId).map(r=>Object.values(r)),[[70,-60,250,-180],[210,-60,390,-180]]);
    assert.equal(db.prepare('SELECT Name FROM t_object WHERE ea_guid=?').get(canonicalElement.eaGuid).Name, 'Canonical Element');
    assert.equal(db.prepare('SELECT Name FROM t_connector WHERE ea_guid=?').get(canonicalRelationship.eaGuid).Name, 'canonical relation');
    assert.equal(db.prepare('SELECT Name FROM t_diagram WHERE ea_guid=?').get(canonicalDiagram.eaGuid).Name, 'Canonical View');
    assert.ok(db.prepare('SELECT 1 AS present FROM t_object WHERE ea_guid=?').get(canonicalElement.eaGuid));
    assert.ok(db.prepare('SELECT 1 AS present FROM t_connector WHERE ea_guid=?').get(canonicalRelationship.eaGuid));
    db.close();
    assert.equal(fs.existsSync(`${file}.lock`), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('modeler-qea: pure layout writes keep the semantic draftRevision stable (ARG-39) and dryRun writes nothing', async () => {
  const { dir, file, context, pkg, diagramGuid } = await createModelerFixture('modeler-layout-revision-');
  try {
    const dry = await modeler.applyModelerMutations({
      qeaPath: file, workspaceRoot: dir, context, dryRun: true,
      mutations: [{ type: 'addElement', packageGuid: pkg, diagramGuid, element: { name: 'Dry Only', type: 'Business Actor' } }],
    });
    assert.equal(dry.written, false);
    assert.equal(dry.dryRun, true);
    assert.equal(modeler.readModelerModel(file, { typeMapping: context.typeMapping }).elements.some((entry) => entry.name === 'Dry Only'), false);

    const created = await modeler.applyModelerMutations({
      qeaPath: file, workspaceRoot: dir, context,
      mutations: [
        { type: 'addElement', packageGuid: pkg, diagramGuid, geometry: { left: 10, top: 100, right: 110, bottom: 20 }, element: { name: 'Source', type: 'Business Actor' } },
        { type: 'addElement', packageGuid: pkg, diagramGuid, geometry: { left: 200, top: 100, right: 300, bottom: 20 }, element: { name: 'Target', type: 'Business Object' } },
      ],
    });
    const sourceGuid = created.results[0].element.ea_guid;
    const targetGuid = created.results[1].element.ea_guid;
    const rel = await modeler.applyModelerMutations({
      qeaPath: file, workspaceRoot: dir, context,
      mutations: [{ type: 'addRelationship', diagramGuid, path: '50:50;150:50', relationship: { name: 'to', type: 'Association', sourceGuid, targetGuid } }],
    });
    const relGuid = rel.results[0].relationship.ea_guid;
    const revisionBefore = modeler.readModelerModel(file, { typeMapping: context.typeMapping }).draftRevision;

    const layoutOnly = await modeler.applyModelerMutations({
      qeaPath: file, workspaceRoot: dir, context,
      mutations: [
        { type: 'setElementGeometry', diagramGuid, guid: sourceGuid, geometry: { left: 33, top: 133, right: 133, bottom: 53 } },
        { type: 'setRelationshipGeometry', diagramGuid, guid: relGuid, path: '1:1;2:2' },
        { type: 'layoutDiagram', diagramGuid, mode: 'relayout' },
      ],
    });
    assert.equal(layoutOnly.draftRevision, revisionBefore, 'pure layout does not change the semantic revision');
    assert.equal(modeler.readModelerModel(file, { typeMapping: context.typeMapping }).draftRevision, revisionBefore);

    const membershipChange = await modeler.applyModelerMutations({
      qeaPath: file, workspaceRoot: dir, context,
      mutations: [{ type: 'addDiagram', packageGuid: pkg, diagram: { name: 'Membership View' } }],
    });
    assert.notEqual(membershipChange.draftRevision, revisionBefore, 'semantic changes advance the draft revision');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('modeler-qea: default ArchiMate 3.2 and custom workspace schema both round-trip through EA stereotypes', async () => {
  const defaultWorkspace = await createModelerFixture('modeler-schema-default-');
  try {
    assert.equal(defaultWorkspace.context.language, 'ArchiMate 3.2');
    assert.ok(defaultWorkspace.context.elementTypes.includes('Business Actor'));
    assert.ok(!defaultWorkspace.context.elementTypes.includes('State'));
    const actor = await modeler.applyModelerMutations({
      qeaPath: defaultWorkspace.file, workspaceRoot: defaultWorkspace.dir, context: defaultWorkspace.context,
      mutations: [{ type: 'addElement', packageGuid: defaultWorkspace.pkg, element: { name: 'Actor', type: 'Business Actor' } }],
    });
    const service = await modeler.applyModelerMutations({
      qeaPath: defaultWorkspace.file, workspaceRoot: defaultWorkspace.dir, context: defaultWorkspace.context,
      mutations: [{ type: 'addElement', packageGuid: defaultWorkspace.pkg, element: { name: 'Object', type: 'Business Object' } }],
    });
    const rel = await modeler.applyModelerMutations({
      qeaPath: defaultWorkspace.file, workspaceRoot: defaultWorkspace.dir, context: defaultWorkspace.context,
      mutations: [{ type: 'addRelationship', relationship: { name: 'assoc', type: 'Association', sourceGuid: actor.results[0].element.ea_guid, targetGuid: service.results[0].element.ea_guid } }],
    });
    assert.equal(rel.results[0].relationship.type, 'Association');
    await assert.rejects(
      () => modeler.applyModelerMutations({
        qeaPath: defaultWorkspace.file, workspaceRoot: defaultWorkspace.dir, context: defaultWorkspace.context,
        mutations: [{ type: 'addElement', packageGuid: defaultWorkspace.pkg, element: { name: 'Nope', type: 'State' } }],
      }),
      /not declared by the workspace ontology/,
    );
    await assert.rejects(
      () => modeler.applyModelerMutations({
        qeaPath: defaultWorkspace.file, workspaceRoot: defaultWorkspace.dir, context: defaultWorkspace.context,
        mutations: [{ type: 'addRelationship', relationship: { name: 'nope', type: 'Transition', sourceGuid: actor.results[0].element.ea_guid, targetGuid: service.results[0].element.ea_guid } }],
      }),
      /not declared by the workspace ontology/,
    );
  } finally {
    fs.rmSync(defaultWorkspace.dir, { recursive: true, force: true });
  }

  const customWorkspace = await createModelerFixture('modeler-schema-custom-', { customSchema: true });
  try {
    assert.equal(customWorkspace.context.language, 'Acme + UML 2 State Machine');
    assert.ok(customWorkspace.context.elementTypes.includes('State'), 'custom schema adds UML states');
    assert.ok(customWorkspace.context.elementTypes.includes('Business Actor'), 'custom schema inherits the default base');
    assert.ok(customWorkspace.context.relationshipTypes.includes('Transition'), 'custom schema adds Transition');
    const states = await modeler.applyModelerMutations({
      qeaPath: customWorkspace.file, workspaceRoot: customWorkspace.dir, context: customWorkspace.context,
      mutations: [
        { type: 'addElement', packageGuid: customWorkspace.pkg, diagramGuid: customWorkspace.diagramGuid, geometry: { left: 20, top: 90, right: 140, bottom: 20 }, element: { name: 'Idle', type: 'State' } },
        { type: 'addElement', packageGuid: customWorkspace.pkg, diagramGuid: customWorkspace.diagramGuid, geometry: { left: 220, top: 90, right: 340, bottom: 20 }, element: { name: 'Running', type: 'State' } },
      ],
    });
    const [idleGuid, runningGuid] = states.results.map((entry) => entry.element.ea_guid);
    const transition = await modeler.applyModelerMutations({
      qeaPath: customWorkspace.file, workspaceRoot: customWorkspace.dir, context: customWorkspace.context,
      mutations: [{ type: 'addRelationship', diagramGuid: customWorkspace.diagramGuid, path: '140:55;220:55', relationship: { name: 'start', type: 'Transition', sourceGuid: idleGuid, targetGuid: runningGuid } }],
    });
    assert.equal(transition.results[0].relationship.type, 'Transition');
    const model = modeler.readModelerModel(customWorkspace.file, { typeMapping: customWorkspace.context.typeMapping });
    assert.equal(model.elements.find((entry) => entry.ea_guid === idleGuid).type, 'State');
    assert.equal(model.relationships.find((entry) => entry.ea_guid === transition.results[0].relationship.ea_guid).type, 'Transition');
    const db = new DatabaseSync(customWorkspace.file, { readOnly: true });
    const stateRow = db.prepare('SELECT Stereotype FROM t_object WHERE ea_guid=?').get(idleGuid);
    const transitionRow = db.prepare('SELECT Stereotype,Connector_Type FROM t_connector WHERE ea_guid=?').get(transition.results[0].relationship.ea_guid);
    db.close();
    assert.equal(stateRow.Stereotype, customWorkspace.context.typeMapping.elements.State.stereotype);
    assert.equal(transitionRow.Stereotype, customWorkspace.context.typeMapping.relationships.Transition.stereotype);
  } finally {
    fs.rmSync(customWorkspace.dir, { recursive: true, force: true });
  }
});

test('modeler-qea: invalid geometry/path and failing batches roll back atomically', async () => {
  const { dir, file, context, pkg, diagramGuid } = await createModelerFixture('modeler-atomic-');
  try {
    const before = modeler.readModelerModel(file, { typeMapping: context.typeMapping });
    await assert.rejects(
      () => modeler.applyModelerMutations({
        qeaPath: file, workspaceRoot: dir, context,
        mutations: [
          { type: 'addDiagram', packageGuid: pkg, diagram: { name: 'Rolled Back View' } },
          { type: 'addElement', packageGuid: pkg, diagramGuid, geometry: { left: 0, top: 0, right: 0, bottom: 10 }, element: { name: 'Bad geometry', type: 'Business Actor' } },
        ],
      }),
      /positive width and height/,
    );
    const afterGeometry = modeler.readModelerModel(file, { typeMapping: context.typeMapping });
    assert.equal(afterGeometry.diagrams.some((entry) => entry.view_name === 'Rolled Back View'), false, 'failed batch rolls back earlier mutations');
    assert.equal(afterGeometry.elements.length, before.elements.length);

    const created = await modeler.applyModelerMutations({
      qeaPath: file, workspaceRoot: dir, context,
      mutations: [
        { type: 'addElement', packageGuid: pkg, diagramGuid, element: { name: 'P1', type: 'Business Actor' } },
        { type: 'addElement', packageGuid: pkg, diagramGuid, element: { name: 'P2', type: 'Business Object' } },
      ],
    });
    await assert.rejects(
      () => modeler.applyModelerMutations({
        qeaPath: file, workspaceRoot: dir, context,
        mutations: [{ type: 'addRelationship', diagramGuid, path: '1:2;oops', relationship: { name: 'bad path', type: 'Association', sourceGuid: created.results[0].element.ea_guid, targetGuid: created.results[1].element.ea_guid } }],
      }),
      /x:y;x:y/,
    );
    assert.equal(modeler.readModelerModel(file, { typeMapping: context.typeMapping }).relationships.some((entry) => entry.name === 'bad path'), false);
    await assert.rejects(
      () => modeler.applyModelerMutations({ qeaPath: file, workspaceRoot: dir, context, mutations: [{ type: 'notAMutation' }] }),
      /unsupported modeler mutation/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('AT-modeler-t2-tests GIVEN native test owners WHEN adding test cases THEN class and owner isolate duplicates and canonical stays protected',async()=>{
  const {dir,file,context,pkg}=await createModelerFixture('modeler-tests-');
  try {
    const apply=(...mutations)=>modeler.applyModelerMutations({qeaPath:file,workspaceRoot:dir,context,mutations});
    const result=await apply({type:'addPackage',parentGuid:pkg,package:{name:'Test suite'}});
    const guid=result.results[0].package.ea_guid;
    const add={type:'addTestCase',guid,testCase:{name:'Verify',testClass:4,notes:'条件',input:'参数',acceptance:'通过'}};
    await apply(add,{...add,testCase:{...add.testCase,testClass:1}});
    await assert.rejects(apply(add),/UNIQUE|已存在/);
    await assert.rejects(apply({...add,guid:seedCanonicalElement(file,pkg,'Protected').eaGuid}),/read-only/);
    await assert.rejects(apply({type:'removeEmptyPackage',guid}),/non-empty/);
    const db=new DatabaseSync(file,{readOnly:true});
    try {
      const rows=db.prepare('SELECT TestClass,Notes,InputData,AcceptanceCriteria FROM t_objecttests JOIN t_object USING(Object_ID) WHERE ea_guid=? ORDER BY TestClass').all(guid);
      assert.deepEqual(rows.map(r=>Object.values(r)),[[1,'条件','参数','通过'],[4,'条件','参数','通过']]);
    } finally {db.close();}
  } finally {fs.rmSync(dir,{recursive:true,force:true});}
});

test('AT-modeler-t3-style GIVEN native EA flags WHEN changing diagram style THEN preserve all other StyleEx tokens and diagrams',async()=>{
  const {dir,file,context,pkg,diagramGuid}=await createModelerFixture('modeler-paint-');
  try {
    const projected=seedCanonicalDiagram(file,pkg,'Protected');
    const db=new DatabaseSync(file);
    try {
      db.prepare('UPDATE t_diagram SET StyleEx=? WHERE ea_guid=?').run('Theme=:119;HandDraw=1;SaveTag=AB;',diagramGuid);
      const read=guid=>modeler.readModelerModel(file).diagrams.find(d=>d.ea_guid===guid).drawingStyle;
      const change=(style,guid=diagramGuid)=>modeler.applyModelerMutations({qeaPath:file,workspaceRoot:dir,context,
        mutations:[{type:'setDiagramDrawingStyle',diagramGuid:guid,style}]});
      assert.equal(read(diagramGuid),'handdrawn');
      await change('whiteboard');
      const raw=()=>db.prepare('SELECT StyleEx FROM t_diagram WHERE ea_guid=?').get(diagramGuid).StyleEx;
      assert.equal(raw(),'Theme=:119;SaveTag=AB;Whiteboard=1;');
      await change('handdrawn',projected.eaGuid);
      assert.equal(read(projected.eaGuid),'handdrawn');
      assert.equal(read(diagramGuid),'whiteboard');
      await assert.rejects(change('unknown'),/style/i);
      await change('normal');
      assert.equal(raw(),'Theme=:119;SaveTag=AB;');
    } finally {db.close();}
  } finally {fs.rmSync(dir,{recursive:true,force:true});}
});
