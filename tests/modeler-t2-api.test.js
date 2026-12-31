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
    fs.mkdirSync(path.join(dir, '.argo'), { recursive: true });
    fs.copyFileSync(path.join(ROOT, '.argo', 'modeler.json'), path.join(dir, '.argo', 'modeler.json'));
    fs.cpSync(path.join(ROOT, '.argo', 'schema'), path.join(dir, '.argo', 'schema'), { recursive: true });
  }
  return { dir, file };
}

function newGuid(tag) {
  return `{${tag}-${crypto.randomUUID().toUpperCase()}}`;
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

async function createFixture(prefix, options = {}) {
  const { dir, file } = tmpWorkspace(prefix, options);
  const context = modeler.loadModelerSchema(dir);
  const pkg = rootPackageGuid(file);
  const created = await modeler.applyModelerMutations({
    qeaPath: file,
    workspaceRoot: dir,
    context,
    mutations: [{ type: 'addDiagram', packageGuid: pkg, diagram: { name: 'T2 View', type: 'Logical' } }],
  });
  const diagramGuid = created.results[0].diagram.ea_guid;
  return { dir, file, context, pkg, diagramGuid };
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
    return { eaGuid, objectId };
  } finally {
    db.close();
  }
}

test('modeler-t2 API: element/relationship CRUD with explicit EA GUID, tagged values and endpoint matrix validation', async () => {
  const { dir, file, context, pkg, diagramGuid } = await createFixture('modeler-t2-crud-');
  try {
    const actorGuid = newGuid('EL');
    const objectGuid = newGuid('EL');
    const relGuid = newGuid('REL');
    const created = await modeler.applyModelerMutations({
      qeaPath: file,
      workspaceRoot: dir,
      context,
      mutations: [
        {
          type: 'addElement',
          packageGuid: pkg,
          diagramGuid,
          geometry: { left: 20, top: 100, right: 200, bottom: 20 },
          element: { ea_guid: actorGuid, name: 'Client', type: 'Business Actor', alias: 'C', status: 'Active', description: 'first note', properties: { owner: 'team-a', tier: 'gold' } },
        },
        {
          type: 'addElement',
          packageGuid: pkg,
          diagramGuid,
          geometry: { left: 260, top: 100, right: 440, bottom: 20 },
          element: { ea_guid: objectGuid, name: 'Service', type: 'Business Object' },
        },
      ],
    });
    assert.equal(created.results[0].element.ea_guid, actorGuid);
    assert.equal(created.results[0].element.properties.owner, 'team-a');
    assert.equal(created.results[0].element.alias, 'C');
    assert.equal(created.results[0].element.status, 'Active');

    const rel = await modeler.applyModelerMutations({
      qeaPath: file,
      workspaceRoot: dir,
      context,
      mutations: [{
        type: 'addRelationship',
        diagramGuid,
        mode: 2,
        relationship: {
          ea_guid: relGuid,
          name: 'uses',
          type: 'Association',
          description: 'client uses service',
          sourceGuid: actorGuid,
          targetGuid: objectGuid,
          properties: { contract: 'v1' },
        },
      }],
    });
    assert.equal(rel.results[0].relationship.ea_guid, relGuid);
    assert.equal(rel.results[0].relationship.properties.contract, 'v1');
    assert.ok(rel.results[0].route && /^-?\d+:-?\d+(;-?\d+:-?\d+)*$/.test(rel.results[0].route.path), 'relationship is auto-routed with EA x:y;x:y path');

    const model = modeler.readModelerModel(file, { typeMapping: context.typeMapping });
    const actor = model.elements.find((entry) => entry.ea_guid === actorGuid);
    assert.deepEqual(actor.properties, { owner: 'team-a', tier: 'gold' });
    const relRead = model.relationships.find((entry) => entry.ea_guid === relGuid);
    assert.deepEqual(relRead.properties, { contract: 'v1' });

    const updates = await modeler.applyModelerMutations({
      qeaPath: file,
      workspaceRoot: dir,
      context,
      mutations: [
        {
          type: 'updateElement',
          guid: actorGuid,
          patch: { name: 'Client Renamed', alias: 'C2', status: 'In Review', description: 'updated note', type: 'Business Role', properties: { owner: 'team-b', tier: '', region: 'apac' } },
        },
        {
          type: 'updateRelationship',
          guid: relGuid,
          patch: { name: 'serves', description: 'updated relation', properties: { contract: '', sla: '99.9' } },
        },
      ],
    });
    assert.equal(updates.results[0].element.name, 'Client Renamed');
    assert.equal(updates.results[0].element.type, 'Business Role');
    assert.deepEqual(updates.results[0].element.properties, { owner: 'team-b', region: 'apac' });
    assert.equal(updates.results[1].relationship.name, 'serves');
    assert.deepEqual(updates.results[1].relationship.properties, { sla: '99.9' });

    const db = new DatabaseSync(file, { readOnly: true });
    const actorRow = db.prepare('SELECT Name, Alias, Status, Note, Object_Type, Stereotype FROM t_object WHERE ea_guid=?').get(actorGuid);
    assert.equal(actorRow.Name, 'Client Renamed');
    assert.equal(actorRow.Alias, 'C2');
    assert.equal(actorRow.Status, 'In Review');
    assert.equal(actorRow.Note, 'updated note');
    assert.equal(actorRow.Stereotype, context.typeMapping.elements['Business Role'].stereotype);
    const tags = db.prepare('SELECT Property, Value FROM t_objectproperties WHERE Object_ID=(SELECT Object_ID FROM t_object WHERE ea_guid=?) ORDER BY Property').all(actorGuid);
    assert.deepEqual(tags.map((row) => [row.Property, row.Value]), [['owner', 'team-b'], ['region', 'apac']]);
    const relTags = db.prepare('SELECT Property, VALUE FROM t_connectortag WHERE ElementID=(SELECT Connector_ID FROM t_connector WHERE ea_guid=?)').all(relGuid);
    assert.deepEqual(relTags.map((row) => [row.Property, row.VALUE]), [['sla', '99.9']]);
    db.close();

    await assert.rejects(
      () => modeler.applyModelerMutations({
        qeaPath: file,
        workspaceRoot: dir,
        context,
        mutations: [{ type: 'addRelationship', relationship: { name: 'bad', type: 'Composition', sourceGuid: actorGuid, targetGuid: objectGuid } }],
      }),
      /cannot Composition/,
    );
    await assert.rejects(
      () => modeler.applyModelerMutations({
        qeaPath: file,
        workspaceRoot: dir,
        context,
        mutations: [{ type: 'updateRelationship', guid: relGuid, patch: { type: 'Composition' } }],
      }),
      /cannot Composition/,
    );
    await assert.rejects(
      () => modeler.applyModelerMutations({
        qeaPath: file,
        workspaceRoot: dir,
        context,
        mutations: [{ type: 'updateElement', guid: actorGuid, patch: { name: '' } }],
      }),
      /element.name must not be empty/,
    );
    await assert.rejects(
      () => modeler.applyModelerMutations({
        qeaPath: file,
        workspaceRoot: dir,
        context,
        mutations: [{ type: 'updateElement', guid: actorGuid, patch: { properties: { schema_id: 'hack' } } }],
      }),
      /schema_id is a canonical anchor/,
    );
    const dbAfterRejects = new DatabaseSync(file, { readOnly: true });
    assert.equal(dbAfterRejects.prepare('SELECT Name FROM t_object WHERE ea_guid=?').get(actorGuid).Name, 'Client Renamed');
    dbAfterRejects.close();

    await assert.rejects(
      () => modeler.applyModelerMutations({
        qeaPath: file,
        workspaceRoot: dir,
        context,
        mutations: [{ type: 'addElement', packageGuid: pkg, element: { ea_guid: actorGuid, name: 'Dup', type: 'Business Actor' } }],
      }),
      /already exists/,
    );
    await assert.rejects(
      () => modeler.applyModelerMutations({
        qeaPath: file,
        workspaceRoot: dir,
        context,
        mutations: [{ type: 'addElement', packageGuid: pkg, element: { ea_guid: 'bad{guid', name: 'Bad', type: 'Business Actor' } }],
      }),
      /must be an EA GUID/,
    );

    const endpoints = await modeler.applyModelerMutations({
      qeaPath: file,
      workspaceRoot: dir,
      context,
      mutations: [{ type: 'addElement', packageGuid: pkg, element: { ea_guid: newGuid('EL'), name: 'Second Role', type: 'Business Role' } }],
    });
    const secondRoleGuid = endpoints.results[0].element.ea_guid;
    const swapped = await modeler.applyModelerMutations({
      qeaPath: file,
      workspaceRoot: dir,
      context,
      mutations: [{
        type: 'updateRelationship',
        guid: relGuid,
        patch: { sourceGuid: objectGuid, targetGuid: secondRoleGuid, type: 'Association' },
      }],
    });
    assert.equal(swapped.results[0].relationship.source.ea_guid, objectGuid);
    assert.equal(swapped.results[0].relationship.target.ea_guid, secondRoleGuid);
    assert.equal(swapped.results[0].relationship.type, 'Association');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('modeler-t2 API: element delete cascades draft relationships/members and the returned snapshot restores atomically', async () => {
  const { dir, file, context, pkg, diagramGuid } = await createFixture('modeler-t2-cascade-');
  try {
    const sentinelDir = path.join(dir, 'design', 'KG');
    fs.mkdirSync(sentinelDir, { recursive: true });
    const sentinel = path.join(sentinelDir, 'SystemArchitecture.json');
    fs.writeFileSync(sentinel, '{"name":"sentinel","elements":[],"relationships":[],"views":[]}\n');
    const sentinelHash = sha256File(sentinel);

    const actorGuid = newGuid('EL');
    const objectGuid = newGuid('EL');
    const relGuid = newGuid('REL');
    await modeler.applyModelerMutations({
      qeaPath: file,
      workspaceRoot: dir,
      context,
      mutations: [
        { type: 'addElement', packageGuid: pkg, diagramGuid, geometry: { left: 10, top: 110, right: 190, bottom: 30 }, element: { ea_guid: actorGuid, name: 'Actor', type: 'Business Actor', properties: { owner: 'ops' } } },
        { type: 'addElement', packageGuid: pkg, diagramGuid, geometry: { left: 250, top: 110, right: 430, bottom: 30 }, element: { ea_guid: objectGuid, name: 'Object', type: 'Business Object' } },
        {
          type: 'addRelationship',
          diagramGuid,
          relationship: { ea_guid: relGuid, name: 'uses', type: 'Association', description: 'r', sourceGuid: actorGuid, targetGuid: objectGuid, properties: { note: 'keep' } },
        },
      ],
    });

    // second diagram membership to verify multi-view restoration
    const second = await modeler.applyModelerMutations({
      qeaPath: file,
      workspaceRoot: dir,
      context,
      mutations: [{ type: 'addDiagram', packageGuid: pkg, diagram: { name: 'Second', type: 'Logical' } }],
    });
    const secondGuid = second.results[0].diagram.ea_guid;
    await modeler.applyModelerMutations({
      qeaPath: file,
      workspaceRoot: dir,
      context,
      mutations: [
        { type: 'addExistingElementToDiagram', diagramGuid: secondGuid, guid: actorGuid, geometry: { left: 30, top: 130, right: 210, bottom: 50 } },
        { type: 'addExistingRelationshipToDiagram', diagramGuid: secondGuid, guid: relGuid, path: '10:20;30:40' },
      ],
    });

    const removed = await modeler.applyModelerMutations({
      qeaPath: file,
      workspaceRoot: dir,
      context,
      mutations: [{ type: 'removeElement', guid: actorGuid }],
    });
    const result = removed.results[0];
    assert.equal(result.deleted.ea_guid, actorGuid);
    assert.equal(result.deleted.properties.owner, 'ops');
    assert.equal(result.removedRelationships.length, 1);
    assert.equal(result.removedRelationships[0].ea_guid, relGuid);
    assert.equal(result.removedRelationships[0].properties.note, 'keep');
    assert.equal(result.removedRelationships[0].links.length, 2);
    assert.equal(result.memberships.length, 2);

    const dbGone = new DatabaseSync(file, { readOnly: true });
    assert.equal(dbGone.prepare('SELECT COUNT(*) AS count FROM t_object WHERE ea_guid=?').get(actorGuid).count, 0);
    assert.equal(dbGone.prepare('SELECT COUNT(*) AS count FROM t_connector WHERE ea_guid=?').get(relGuid).count, 0);
    assert.equal(dbGone.prepare('SELECT COUNT(*) AS count FROM t_diagramobjects WHERE Object_ID NOT IN (SELECT Object_ID FROM t_object)').get().count, 0);
    assert.equal(dbGone.prepare('SELECT COUNT(*) AS count FROM t_diagramlinks WHERE ConnectorID NOT IN (SELECT Connector_ID FROM t_connector)').get().count, 0);
    dbGone.close();

    // Undo-style atomic restore from the returned snapshot
    const relSnapshot = result.removedRelationships[0];
    const restoreMutations = [
      {
        type: 'addElement',
        packageGuid: pkg,
        diagramGuid: result.memberships[0].diagramGuid,
        geometry: result.memberships[0].geometry,
        element: {
          ea_guid: result.deleted.ea_guid,
          name: result.deleted.name,
          type: result.deleted.type,
          description: result.deleted.description,
          status: result.deleted.status,
          alias: result.deleted.alias,
          properties: result.deleted.properties,
        },
      },
      ...result.memberships.slice(1).map((membership) => ({
        type: 'addExistingElementToDiagram',
        diagramGuid: membership.diagramGuid,
        guid: result.deleted.ea_guid,
        geometry: membership.geometry,
      })),
      {
        type: 'addRelationship',
        diagramGuid: relSnapshot.links[0].diagramGuid,
        path: relSnapshot.links[0].path,
        geometry: relSnapshot.links[0].geometry,
        relationship: {
          ea_guid: relSnapshot.ea_guid,
          name: relSnapshot.name,
          type: relSnapshot.type,
          description: relSnapshot.description,
          properties: relSnapshot.properties,
          sourceGuid: relSnapshot.source.ea_guid,
          targetGuid: relSnapshot.target.ea_guid,
        },
      },
      ...relSnapshot.links.slice(1).map((link) => ({
        type: 'addExistingRelationshipToDiagram',
        diagramGuid: link.diagramGuid,
        guid: relSnapshot.ea_guid,
        path: link.path,
        geometry: link.geometry,
      })),
    ];
    const restored = await modeler.applyModelerMutations({
      qeaPath: file,
      workspaceRoot: dir,
      context,
      mutations: restoreMutations,
    });
    assert.equal(restored.written, true);

    const dbRestored = new DatabaseSync(file, { readOnly: true });
    const actorRow = dbRestored.prepare('SELECT Name, Note FROM t_object WHERE ea_guid=?').get(actorGuid);
    assert.equal(actorRow.Name, 'Actor');
    const relRow = dbRestored.prepare('SELECT Name FROM t_connector WHERE ea_guid=?').get(relGuid);
    assert.equal(relRow.Name, 'uses');
    const rect = dbRestored.prepare(
      'SELECT RectLeft,RectTop,RectRight,RectBottom FROM t_diagramobjects WHERE Diagram_ID=(SELECT Diagram_ID FROM t_diagram WHERE ea_guid=?) AND Object_ID=(SELECT Object_ID FROM t_object WHERE ea_guid=?)',
    ).get(secondGuid, actorGuid);
    assert.deepEqual({ ...rect }, { RectLeft: 30, RectTop: 130, RectRight: 210, RectBottom: 50 });
    const paths = dbRestored.prepare(
      'SELECT d.ea_guid AS diagramGuid, dl.Path AS path FROM t_diagramlinks dl JOIN t_diagram d ON d.Diagram_ID=dl.DiagramID WHERE dl.ConnectorID=(SELECT Connector_ID FROM t_connector WHERE ea_guid=?) ORDER BY d.ea_guid',
    ).all(relGuid);
    assert.equal(paths.length, 2);
    assert.ok(paths.some((row) => row.diagramGuid === secondGuid && row.path === '10:20;30:40'));
    dbRestored.close();

    // canonical element remains read-only even with cascade delete
    const canonical = seedCanonicalElement(file, pkg, 'Canonical Element');
    await assert.rejects(
      () => modeler.applyModelerMutations({ qeaPath: file, workspaceRoot: dir, context, mutations: [{ type: 'removeElement', guid: canonical.eaGuid }] }),
      /canonical-owned|read-only/i,
    );
    const dbCanonical = new DatabaseSync(file, { readOnly: true });
    assert.ok(dbCanonical.prepare('SELECT 1 AS present FROM t_object WHERE ea_guid=?').get(canonical.eaGuid));
    dbCanonical.close();
    assert.equal(sha256File(sentinel), sentinelHash, 'canonical SystemArchitecture.json is never touched');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('modeler-t2 API: custom workspace schema drives types and endpoint matrix for T2 mutations', async () => {
  const { dir, file, context, pkg, diagramGuid } = await createFixture('modeler-t2-custom-', { customSchema: true });
  try {
    assert.ok(context.elementTypes.includes('State'));
    assert.ok(context.relationshipTypes.includes('Transition'));
    const idleGuid = newGuid('STATE');
    const runGuid = newGuid('STATE');
    const transitionGuid = newGuid('TRANS');
    const created = await modeler.applyModelerMutations({
      qeaPath: file,
      workspaceRoot: dir,
      context,
      mutations: [
        { type: 'addElement', packageGuid: pkg, diagramGuid, geometry: { left: 20, top: 100, right: 160, bottom: 20 }, element: { ea_guid: idleGuid, name: 'Idle', type: 'State', properties: { entry: 'init' } } },
        { type: 'addElement', packageGuid: pkg, diagramGuid, geometry: { left: 240, top: 100, right: 380, bottom: 20 }, element: { ea_guid: runGuid, name: 'Running', type: 'State' } },
        { type: 'addRelationship', diagramGuid, relationship: { ea_guid: transitionGuid, name: 'start', type: 'Transition', sourceGuid: idleGuid, targetGuid: runGuid, properties: { guard: 'ready' } } },
      ],
    });
    assert.equal(created.results[2].relationship.ea_guid, transitionGuid);
    assert.equal(created.results[2].relationship.type, 'Transition');

    const actor = await modeler.applyModelerMutations({
      qeaPath: file,
      workspaceRoot: dir,
      context,
      mutations: [{ type: 'addElement', packageGuid: pkg, element: { name: 'Actor', type: 'Business Actor' } }],
    });
    const actorGuid = actor.results[0].element.ea_guid;
    // GIVEN a state and an unrelated endpoint WHEN bypassing the picker THEN writes are also restricted.
    assert.deepEqual(modeler.relationshipOptions(context, 'Entry Point', 'Application Component'), ['Association']);
    assert.ok(!modeler.relationshipOptions(context, 'Final State', 'State').includes('Transition'));
    assert.ok(!modeler.relationshipOptions(context, 'State', 'Initial State').includes('Transition'));
    await assert.rejects(() => modeler.applyModelerMutations({
      qeaPath: file, workspaceRoot: dir, context, mutations: [{ type: 'addRelationship',
        relationship: { name: 'invalid', type: 'Serving', sourceGuid: actorGuid, targetGuid: idleGuid } }],
    }), /violates/);
    await assert.rejects(
      () => modeler.applyModelerMutations({
        qeaPath: file,
        workspaceRoot: dir,
        context,
        mutations: [{ type: 'addRelationship', relationship: { name: 'unknown', type: 'NotAType', sourceGuid: actorGuid, targetGuid: idleGuid } }],
      }),
      /not declared by the workspace ontology/,
    );
    await assert.rejects(
      () => modeler.applyModelerMutations({
        qeaPath: file,
        workspaceRoot: dir,
        context,
        mutations: [{ type: 'addElement', packageGuid: pkg, element: { name: 'Nope', type: 'NotAnElementType' } }],
      }),
      /not declared by the workspace ontology/,
    );

    const model = modeler.readModelerModel(file, { typeMapping: context.typeMapping });
    assert.deepEqual(model.elements.find((entry) => entry.ea_guid === idleGuid).properties, { entry: 'init' });
    assert.deepEqual(model.relationships.find((entry) => entry.ea_guid === transitionGuid).properties, { guard: 'ready' });
    const db = new DatabaseSync(file, { readOnly: true });
    assert.equal(db.prepare('SELECT Stereotype FROM t_object WHERE ea_guid=?').get(idleGuid).Stereotype, context.typeMapping.elements.State.stereotype);
    assert.equal(db.prepare('SELECT Stereotype FROM t_connector WHERE ea_guid=?').get(transitionGuid).Stereotype, context.typeMapping.relationships.Transition.stereotype);
    db.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
