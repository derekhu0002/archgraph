'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const ROOT = path.resolve(__dirname, '..');
const TEMPLATE = path.join(ROOT, 'argo', 'defaults', 'EA-model-template.qea');
const qea = require(path.join(ROOT, 'argo', 'scripts', 'qea-semantic-mcp.js'));
const { TOOLS, callTool, handleRequest } = require(path.join(ROOT, 'argo', 'scripts', 'systemarchitecture-mcp-server.js'));
const { semanticOperatorErrorPayload } = require(path.join(ROOT, 'argo', 'scripts', 'graph-rag', 'semanticOperatorError.js'));

test('AT-2791-21: semantic QEA MCP reads and writes by EA GUID without exposing SQL', async () => {
  // GIVEN an isolated QEA model and the public semantic MCP tools
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qea-semantic-mcp-'));
  const file = path.join(dir, 'isolated.qea');
  fs.copyFileSync(TEMPLATE, file);
  try {
    assert.ok(TOOLS.some(tool => tool.name === 'qea_read_model'));
    assert.ok(TOOLS.some(tool => tool.name === 'qea_apply_mutations'));
    assert.equal(TOOLS.find(tool => tool.name === 'qea_apply_mutations').inputSchema.properties.mutations.items.properties.sql, undefined);
    const db = new DatabaseSync(file);
    const pkg = db.prepare('SELECT ea_guid FROM t_package WHERE Parent_ID=0 ORDER BY Package_ID LIMIT 1').get();
    db.close();

    const preview=await callTool('qea_apply_mutations',{workspaceRoot:dir,dryRun:true,mutations:[{type:'addElement',packageGuid:pkg.ea_guid,element:{name:'Preview only',type:'Business Object'}}]});
    assert.equal(preview.written,false);
    assert.throws(()=>qea.readModel(file,{kind:'element',guid:preview.results[0].element.ea_guid}),/element not found/);

    // WHEN an agent creates a semantic element, reads its package, and updates it by GUID
    const created = await callTool('qea_apply_mutations', { workspaceRoot:dir, mutations:[{
      type: 'addElement', packageGuid: pkg.ea_guid,
      element: { name: 'Agent draft service', type: 'Business Service', description: 'draft content' },
    }] });
    const guid = created.results[0].element.ea_guid;
    const read = await callTool('qea_read_model', { workspaceRoot:dir, kind: 'element', guid });
    assert.equal(read.element.name, 'Agent draft service');
    assert.equal(read.element.type, 'Business Service');
    assert.equal(read.element.description, 'draft content');
    assert.equal(Object.hasOwn(read.element,'Object_ID'),false);
    await assert.rejects(()=>callTool('qea_apply_mutations', { workspaceRoot:dir, mutations:[{ type: 'updateElement', guid, patch: { name: 'Reviewed service' } }] }),/acknowledgeLoss/);
    await callTool('qea_apply_mutations', { workspaceRoot:dir, mutations:[{ type: 'updateElement', guid, acknowledgeLoss:true, patch: { name: 'Reviewed service' } }] });
    assert.equal((await callTool('qea_read_model', { workspaceRoot:dir, kind: 'element', guid })).element.name, 'Reviewed service');

    const diagramResult=await callTool('qea_apply_mutations',{workspaceRoot:dir,mutations:[{type:'addDiagram',packageGuid:pkg.ea_guid,diagram:{name:'Agent review'}}]});
    const diagramGuid=diagramResult.results[0].diagram.ea_guid;
    const second=await callTool('qea_apply_mutations',{workspaceRoot:dir,mutations:[{type:'addElement',packageGuid:pkg.ea_guid,diagramGuid,geometry:{left:120,top:-40,right:280,bottom:-120},element:{name:'Draft consumer',type:'Business Actor'}}]});
    const secondGuid=second.results[0].element.ea_guid;
    const dbAttrs=new DatabaseSync(file);
    const secondId=dbAttrs.prepare('SELECT Object_ID FROM t_object WHERE ea_guid=?').get(secondGuid).Object_ID;
    dbAttrs.prepare('INSERT INTO t_attribute (Object_ID,Name,Scope,Type,"Default",Notes,Pos,ea_guid) VALUES (?,?,?,?,?,?,?,?)').run(secondId,'owner','Public','String','operations','responsible team',16,'{TEST-ATTRIBUTE-GUID}');
    const placedRow=dbAttrs.prepare('SELECT RectLeft,RectTop,RectRight,RectBottom FROM t_diagramobjects WHERE Diagram_ID=(SELECT Diagram_ID FROM t_diagram WHERE ea_guid=?) AND Object_ID=?').get(diagramGuid, secondId);
    dbAttrs.close();
    assert.equal(placedRow.RectLeft,0,'semantic addElement ignores geometry payload');
    assert.equal(placedRow.RectTop,0);
    assert.equal(placedRow.RectRight,0);
    assert.equal(placedRow.RectBottom,0);
    await callTool('qea_apply_mutations',{workspaceRoot:dir,mutations:[{type:'addRelationship',diagramGuid,relationship:{name:'uses',type:'Serving',sourceGuid:secondGuid,targetGuid:guid}}]});
    const diagram=(await callTool('qea_read_model',{workspaceRoot:dir,kind:'diagram',guid:diagramGuid})).diagram;
    assert.deepEqual(diagram.elements.find(e=>e.ea_guid===secondGuid).attributes[0],{ea_guid:'{TEST-ATTRIBUTE-GUID}',name:'owner',type:'String',value:'operations',description:'responsible team',scope:'Public',lowerBound:'',upperBound:'',static:false,collection:false,ordered:false});
    assert.equal(diagram.relationships.length,1);
    assert.equal(diagram.elements.find(e=>e.ea_guid===secondGuid).geometry, undefined, 'semantic diagram read carries no geometry');
    const relationshipGuid=diagram.relationships[0].ea_guid;
    await assert.rejects(()=>callTool('qea_apply_mutations',{workspaceRoot:dir,mutations:[{type:'removeElement',guid:secondGuid,acknowledgeLoss:true}]}),/still has relationships/);
    await assert.rejects(()=>callTool('qea_apply_mutations',{workspaceRoot:dir,mutations:[{type:'removeRelationship',guid:relationshipGuid}]}),/acknowledgeLoss/);
    const removedRelationship=await callTool('qea_apply_mutations',{workspaceRoot:dir,mutations:[{type:'removeRelationship',guid:relationshipGuid,acknowledgeLoss:true}]});
    assert.equal(removedRelationship.results[0].deleted.name,'uses');
    await assert.rejects(()=>callTool('qea_read_model',{workspaceRoot:dir,kind:'relationship',guid:relationshipGuid}),/relationship not found/);
    await assert.rejects(()=>callTool('qea_apply_mutations',{workspaceRoot:dir,mutations:[{type:'removeElement',guid:secondGuid}]}),/acknowledgeLoss/);
    const removedElement=await callTool('qea_apply_mutations',{workspaceRoot:dir,mutations:[{type:'removeElement',guid:secondGuid,acknowledgeLoss:true}]});
    assert.equal(removedElement.results[0].deleted.name,'Draft consumer');
    await assert.rejects(()=>callTool('qea_read_model',{workspaceRoot:dir,kind:'element',guid:secondGuid}),/element not found/);
    await callTool('qea_apply_mutations',{workspaceRoot:dir,mutations:[{type:'updateDiagram',guid:diagramGuid,acknowledgeLoss:true,patch:{name:'Reviewed agent view',description:'reviewed layout'}}]});
    const updatedDiagram=(await callTool('qea_read_model',{workspaceRoot:dir,kind:'diagram',guid:diagramGuid})).diagram;
    assert.equal(updatedDiagram.name,'Reviewed agent view');
    assert.equal(updatedDiagram.description,'reviewed layout');
    await assert.rejects(()=>callTool('qea_apply_mutations',{workspaceRoot:dir,mutations:[{type:'removeDiagram',guid:diagramGuid}]}),/acknowledgeLoss/);
    const removedDiagram=await callTool('qea_apply_mutations',{workspaceRoot:dir,mutations:[{type:'removeDiagram',guid:diagramGuid,acknowledgeLoss:true}]});
    assert.equal(removedDiagram.results[0].deleted.name,'Reviewed agent view');
    await assert.rejects(()=>callTool('qea_read_model',{workspaceRoot:dir,kind:'diagram',guid:diagramGuid}),/diagram not found/);

    // THEN an unanchored EA object changes in place, while canonical-owned objects stay protected
    const projected = qea.applyMutations(file, [{
      type: 'addElement', packageGuid: pkg.ea_guid,
      element: { name: 'Canonical marker', type: 'Business Object' },
    }]).results[0].element;
    const protectDb = new DatabaseSync(file);
    const objectId = protectDb.prepare('SELECT Object_ID FROM t_object WHERE ea_guid=?').get(projected.ea_guid).Object_ID;
    protectDb.prepare("INSERT INTO t_objectproperties (Object_ID, Property, Value, Notes) VALUES (?, 'schema_id', 'kg-id-1', '')").run(objectId);
    protectDb.close();
    assert.throws(() => qea.applyMutations(file, [{ type: 'updateElement', guid: projected.ea_guid, patch: { name: 'unsafe' } }]), /canonical-owned/);
    assert.throws(() => qea.applyMutations(file, [{ type: 'removeElement', guid: projected.ea_guid, acknowledgeLoss:true }]), /canonical-owned/);
    const canonicalDiagram=qea.applyMutations(file,[{type:'addDiagram',packageGuid:pkg.ea_guid,diagram:{name:'Canonical view'}}]).results[0].diagram;
    const viewDb=new DatabaseSync(file);
    viewDb.prepare('UPDATE t_diagram SET StyleEx=? WHERE ea_guid=?').run('schema_view_id=canonical-view-1;',canonicalDiagram.ea_guid);
    viewDb.close();
    assert.throws(() => qea.applyMutations(file,[{type:'removeDiagram',guid:canonicalDiagram.ea_guid,acknowledgeLoss:true}]),/canonical-owned/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('AT-2791-21: QEA semantic tools describe when the agent should call them', () => {
  const readTool = TOOLS.find(tool => tool.name === 'qea_read_model');
  const applyTool = TOOLS.find(tool => tool.name === 'qea_apply_mutations');
  assert.match(readTool.description, /When the human/i);
  assert.match(readTool.description, /design draft/i);
  assert.match(readTool.description, /canonical architecture/i);
  assert.match(applyTool.description, /When the human/i);
  assert.match(applyTool.description, /design draft/i);
  assert.match(applyTool.description, /dryRun/i);
});

test('AT-2791-21: canonical intent context surface stays unchanged (draft-only hierarchy options live on qea_read_model)', () => {
  const canonical = TOOLS.find(tool => tool.name === 'getIntentElementContext');
  const draft = TOOLS.find(tool => tool.name === 'qea_read_model');
  assert.equal(canonical.inputSchema.properties.descendantDepth, undefined);
  assert.equal(canonical.inputSchema.properties.includeSubviews, undefined);
  assert.ok(draft.inputSchema.properties.descendantDepth);
  assert.ok(draft.inputSchema.properties.includeSubviews);
});

test('AT-2791-21: draft context reads reuse the canonical graph context traversal on the .qea snapshot', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qea-draft-context-'));
  const file = path.join(dir, 'isolated.qea');
  fs.copyFileSync(TEMPLATE, file);
  try {
    const dbPkg = new DatabaseSync(file);
    const pkg = dbPkg.prepare('SELECT ea_guid FROM t_package WHERE Parent_ID=0 ORDER BY Package_ID LIMIT 1').get();
    dbPkg.close();
    const diagram = await callTool('qea_apply_mutations', {
      workspaceRoot: dir,
      mutations: [{ type: 'addDiagram', packageGuid: pkg.ea_guid, diagram: { name: 'Draft Child View', description: 'attached draft view' } }],
    });
    const diagramGuid = diagram.results[0].diagram.ea_guid;
    const parent = await callTool('qea_apply_mutations', {
      workspaceRoot: dir,
      mutations: [{ type: 'addElement', packageGuid: pkg.ea_guid, diagramGuid, element: { name: 'Draft Parent Node', type: 'Business Object', description: 'parent draft element' } }],
    });
    const child = await callTool('qea_apply_mutations', {
      workspaceRoot: dir,
      mutations: [{ type: 'addElement', packageGuid: pkg.ea_guid, element: { name: 'Draft Child Node', type: 'Business Object', description: 'nested child draft element' } }],
    });
    const parentGuid = parent.results[0].element.ea_guid;
    const childGuid = child.results[0].element.ea_guid;
    const relationship = await callTool('qea_apply_mutations', {
      workspaceRoot: dir,
      mutations: [{ type: 'addRelationship', diagramGuid, relationship: { name: 'draft composition', type: 'Composition', sourceGuid: parentGuid, targetGuid: childGuid } }],
    });
    const relationshipGuid = relationship.results[0].relationship.ea_guid;
    const dbLink = new DatabaseSync(file);
    const parentRow = dbLink.prepare('SELECT Object_ID FROM t_object WHERE ea_guid=?').get(parentGuid);
    const childRow = dbLink.prepare('SELECT Object_ID FROM t_object WHERE ea_guid=?').get(childGuid);
    const diagramRow = dbLink.prepare('SELECT Diagram_ID FROM t_diagram WHERE ea_guid=?').get(diagramGuid);
    dbLink.prepare('UPDATE t_object SET ParentID=? WHERE Object_ID=?').run(parentRow.Object_ID, childRow.Object_ID);
    dbLink.prepare('UPDATE t_diagram SET ParentID=? WHERE Diagram_ID=?').run(parentRow.Object_ID, diagramRow.Diagram_ID);
    dbLink.close();

    const byName = await callTool('qea_read_model', {
      workspaceRoot: dir, kind: 'element', name: 'Draft Parent Node', context: true,
      descendantDepth: 1, includeSubviews: true, dependencyDepth: 1, dependentDepth: 0,
    });
    assert.equal(byName.status, 'passed', JSON.stringify(byName));
    assert.equal(byName.target, 'draft');
    assert.equal(byName.resolved.ea_guid, parentGuid);
    const elementIds = (byName.subgraph.elements || []).map((element) => element.id);
    assert.ok(elementIds.includes(parentGuid), 'focus draft element must be in the reused context subgraph');
    assert.ok(elementIds.includes(childGuid), 'nested draft child must be included through descendantDepth');
    assert.ok((byName.attachedViews || []).some((view) => view.ea_guid === diagramGuid && view.view_name === 'Draft Child View'), 'attached diagram must be listed through includeSubviews');
    assert.ok((byName.subgraph.relationships || []).some((rel) => rel.ea_guid === relationshipGuid), 'relationship among included draft elements must be returned');

    const viewContext = await callTool('qea_read_model', {
      workspaceRoot: dir, kind: 'diagram', guid: diagramGuid, context: true, includeChildViews: true,
    });
    assert.equal(viewContext.status, 'passed', JSON.stringify(viewContext));
    assert.equal(viewContext.target, 'draft');
    assert.equal(viewContext.view.view_name, 'Draft Child View');
    assert.ok((viewContext.elements || []).some((element) => element.ea_guid === parentGuid));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('AT-2791-21: diagram membership mutations place/remove existing elements and relationships without copying them', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qea-existing-membership-'));
  const file = path.join(dir, 'isolated.qea');
  fs.copyFileSync(TEMPLATE, file);
  try {
    const dbPkg = new DatabaseSync(file);
    const pkg = dbPkg.prepare('SELECT ea_guid FROM t_package WHERE Parent_ID=0 ORDER BY Package_ID LIMIT 1').get();
    dbPkg.close();
    const elementA = await callTool('qea_apply_mutations', { workspaceRoot: dir, mutations: [{ type: 'addElement', packageGuid: pkg.ea_guid, element: { name: 'Existing Member A', type: 'Business Object' } }] });
    const elementB = await callTool('qea_apply_mutations', { workspaceRoot: dir, mutations: [{ type: 'addElement', packageGuid: pkg.ea_guid, element: { name: 'Existing Member B', type: 'Business Object' } }] });
    const guidA = elementA.results[0].element.ea_guid;
    const guidB = elementB.results[0].element.ea_guid;
    const rel = await callTool('qea_apply_mutations', { workspaceRoot: dir, mutations: [{ type: 'addRelationship', relationship: { name: 'existing rel', type: 'Association', sourceGuid: guidA, targetGuid: guidB } }] });
    const relGuid = rel.results[0].relationship.ea_guid;
    const diagram = await callTool('qea_apply_mutations', { workspaceRoot: dir, mutations: [{ type: 'addDiagram', packageGuid: pkg.ea_guid, diagram: { name: 'Existing Membership View' } }] });
    const diagramGuid = diagram.results[0].diagram.ea_guid;
    const counts = () => {
      const db = new DatabaseSync(file, { readOnly: true });
      const result = { objects: db.prepare('SELECT COUNT(*) AS c FROM t_object').get().c, connectors: db.prepare('SELECT COUNT(*) AS c FROM t_connector').get().c };
      db.close();
      return result;
    };
    const before = counts();
    await callTool('qea_apply_mutations', { workspaceRoot: dir, mutations: [
      { type: 'addExistingElementToDiagram', diagramGuid, guid: guidA, geometry: { left: 10, top: 10, right: 110, bottom: 60 } },
      { type: 'addExistingElementToDiagram', diagramGuid, guid: guidB, geometry: { left: 200, top: 10, right: 300, bottom: 60 } },
      { type: 'addExistingRelationshipToDiagram', diagramGuid, guid: relGuid },
    ] });
    assert.deepEqual(counts(), before, 'placing existing objects on a diagram must not create new model elements or relationships');
    const placed = await callTool('qea_read_model', { workspaceRoot: dir, kind: 'diagram', guid: diagramGuid });
    assert.deepEqual(placed.diagram.elements.map((element) => element.ea_guid).sort(), [guidA, guidB].sort());
    assert.equal(placed.diagram.relationships.length, 1);
    assert.equal(placed.diagram.relationships[0].ea_guid, relGuid);
    const placedDb = new DatabaseSync(file, { readOnly: true });
    const placedRects = placedDb.prepare('SELECT o.ea_guid AS guid, d.RectLeft AS left FROM t_diagramobjects d JOIN t_object o ON o.Object_ID=d.Object_ID WHERE d.Diagram_ID=(SELECT Diagram_ID FROM t_diagram WHERE ea_guid=?)').all(diagramGuid);
    placedDb.close();
    for (const row of placedRects) assert.equal(row.left, 0, 'semantic membership write uses neutral placeholder geometry');

    await assert.rejects(() => callTool('qea_apply_mutations', { workspaceRoot: dir, mutations: [{ type: 'removeExistingRelationshipFromDiagram', diagramGuid, guid: relGuid }] }), /acknowledgeLoss/);
    await callTool('qea_apply_mutations', { workspaceRoot: dir, mutations: [{ type: 'removeExistingRelationshipFromDiagram', diagramGuid, guid: relGuid, acknowledgeLoss: true }] });
    const afterRelRemove = await callTool('qea_read_model', { workspaceRoot: dir, kind: 'diagram', guid: diagramGuid });
    assert.equal(afterRelRemove.diagram.relationships.length, 0);
    assert.equal((await callTool('qea_read_model', { workspaceRoot: dir, kind: 'relationship', guid: relGuid })).relationship.name, 'existing rel', 'detaching a relationship from a diagram must keep the model relationship');

    await callTool('qea_apply_mutations', { workspaceRoot: dir, mutations: [{ type: 'addExistingRelationshipToDiagram', diagramGuid, guid: relGuid }] });
    await assert.rejects(() => callTool('qea_apply_mutations', { workspaceRoot: dir, mutations: [{ type: 'removeExistingElementFromDiagram', diagramGuid, guid: guidA }] }), /acknowledgeLoss/);
    const removedElement = await callTool('qea_apply_mutations', { workspaceRoot: dir, mutations: [{ type: 'removeExistingElementFromDiagram', diagramGuid, guid: guidA, acknowledgeLoss: true }] });
    assert.ok(removedElement.results[0].removed.relationships.length >= 1, 'removing an element from a diagram also detaches its diagram links');
    const afterElementRemove = await callTool('qea_read_model', { workspaceRoot: dir, kind: 'diagram', guid: diagramGuid });
    assert.deepEqual(afterElementRemove.diagram.elements.map((element) => element.ea_guid), [guidB]);
    assert.equal(afterElementRemove.diagram.relationships.length, 0);
    assert.equal((await callTool('qea_read_model', { workspaceRoot: dir, kind: 'element', guid: guidA })).element.name, 'Existing Member A', 'detaching an element from a diagram must keep the model element');
    assert.deepEqual(counts(), before, 'detaching membership must leave model elements/relationships intact');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('AT-2791-24: QEA errors keep the real message and category; updateDiagram/removeDiagram accept diagramGuid as an alias', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qea-error-surface-'));
  const file = path.join(dir, 'isolated.qea');
  fs.copyFileSync(TEMPLATE, file);
  try {
    const dbPkg = new DatabaseSync(file);
    const pkg = dbPkg.prepare('SELECT ea_guid FROM t_package WHERE Parent_ID=0 ORDER BY Package_ID LIMIT 1').get();
    dbPkg.close();
    const created = await callTool('qea_apply_mutations', {
      workspaceRoot: dir,
      mutations: [{ type: 'addDiagram', packageGuid: pkg.ea_guid, diagram: { name: 'Original draft view' } }],
    });
    const diagramGuid = created.results[0].diagram.ea_guid;

    // Issue 3: updateDiagram/removeDiagram accept diagramGuid as an alias for guid
    const updated = await callTool('qea_apply_mutations', {
      workspaceRoot: dir,
      mutations: [{ type: 'updateDiagram', diagramGuid, acknowledgeLoss: true, patch: { name: 'Renamed via diagramGuid' } }],
    });
    assert.equal(updated.results[0].diagram.name, 'Renamed via diagramGuid');
    const read = await callTool('qea_read_model', { workspaceRoot: dir, kind: 'diagram', guid: diagramGuid });
    assert.equal(read.diagram.name, 'Renamed via diagramGuid');

    // conflicting locators / missing locator produce explicit messages, not an undefined lookup
    await assert.rejects(
      () => callTool('qea_apply_mutations', { workspaceRoot: dir, mutations: [{ type: 'updateDiagram', guid: diagramGuid, diagramGuid: '{different-guid}', patch: { name: 'bad' } }] }),
      /guid and diagramGuid disagree/,
    );
    await assert.rejects(
      () => callTool('qea_apply_mutations', { workspaceRoot: dir, mutations: [{ type: 'updateDiagram', patch: { name: 'bad' } }] }),
      /updateDiagram requires guid \(diagram EA GUID; diagramGuid accepted as alias\)/,
    );
    await assert.rejects(
      () => callTool('qea_apply_mutations', { workspaceRoot: dir, mutations: [{ type: 'updateDiagram', diagramGuid: '{missing-diagram-guid}', patch: { name: 'bad' } }] }),
      /diagram not found for EA GUID: \{missing-diagram-guid\}/,
    );

    // Issue 2: a plain validation error keeps its message and gets a non-readiness category/action
    const missingDiagram = await callTool('qea_apply_mutations', {
      workspaceRoot: dir,
      mutations: [{ type: 'updateDiagram', diagramGuid: '{missing-diagram-guid}', patch: { name: 'x' } }],
    }).catch((error) => error);
    assert.match(missingDiagram.message, /diagram not found for EA GUID/);
    assert.equal(missingDiagram.category, 'QEA_NOT_FOUND');
    assert.doesNotMatch(String(missingDiagram.action), /readiness|argo-init/i);

    const invalidType = await callTool('qea_apply_mutations', {
      workspaceRoot: dir,
      mutations: [{ type: 'addElement', packageGuid: pkg.ea_guid, element: { name: 'Bad type', type: 'NotARealType' } }],
    }).catch((error) => error);
    assert.match(invalidType.message, /type NotARealType is not declared by the workspace ontology bundle/);
    assert.equal(invalidType.category, 'QEA_VALIDATION_ERROR');
    assert.equal(invalidType.action, 'Fix the mutation payload and retry');
    assert.doesNotMatch(String(invalidType.action), /readiness|argo-init/i);

    // JSON-RPC tools/call wraps thrown errors via semanticOperatorErrorResult: the payload must carry the message
    const rpc = await handleRequest({
      jsonrpc: '2.0', id: 7, method: 'tools/call',
      params: { name: 'qea_apply_mutations', arguments: { workspaceRoot: dir, mutations: [{ type: 'updateDiagram', patch: { name: 'missing locator' } }] } },
    });
    const payload = JSON.parse(rpc.result.content[0].text);
    assert.equal(payload.status, 'failed');
    assert.match(payload.error.message, /updateDiagram requires guid/);
    assert.equal(payload.error.category, 'QEA_VALIDATION_ERROR');
    assert.doesNotMatch(String(payload.error.action), /readiness|argo-init/i);

    // direct payload guard: ordinary Error messages are never dropped; classified errors keep their action
    const plain = semanticOperatorErrorPayload(new Error('plain cause'));
    assert.equal(plain.message, 'plain cause');
    const classified = semanticOperatorErrorPayload(Object.assign(new Error('validation cause'), { category: 'QEA_VALIDATION_ERROR', action: 'Fix the mutation payload and retry' }));
    assert.equal(classified.message, 'validation cause');
    assert.equal(classified.category, 'QEA_VALIDATION_ERROR');
    assert.equal(classified.action, 'Fix the mutation payload and retry');

    // genuine readiness errors keep their state/channels shape (regression)
    const readiness = semanticOperatorErrorPayload({ category: 'SEMANTIC_NOT_READY', state: 'NOT_READY', missingChannels: ['vector'], completedChannels: [] });
    assert.equal(readiness.state, 'NOT_READY');
    assert.deepEqual(readiness.missingChannels, ['vector']);

    // removeDiagram also accepts diagramGuid
    const removed = await callTool('qea_apply_mutations', {
      workspaceRoot: dir,
      mutations: [{ type: 'removeDiagram', diagramGuid, acknowledgeLoss: true }],
    });
    assert.equal(removed.results[0].deleted.name, 'Renamed via diagramGuid');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('AT-2791-21: working-model Composition and Aggregation set EA aggregate flags', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qea-aggregate-flags-'));
  const file = path.join(dir, 'isolated.qea');
  fs.copyFileSync(TEMPLATE, file);
  try {
    const dbPkg = new DatabaseSync(file);
    const pkg = dbPkg.prepare('SELECT ea_guid FROM t_package WHERE Parent_ID=0 ORDER BY Package_ID LIMIT 1').get();
    dbPkg.close();
    const whole = await callTool('qea_apply_mutations', { workspaceRoot: dir, mutations: [{ type: 'addElement', packageGuid: pkg.ea_guid, element: { name: 'Whole Draft', type: 'Business Object' } }] });
    const part = await callTool('qea_apply_mutations', { workspaceRoot: dir, mutations: [{ type: 'addElement', packageGuid: pkg.ea_guid, element: { name: 'Part Draft', type: 'Business Object' } }] });
    const wholeGuid = whole.results[0].element.ea_guid;
    const partGuid = part.results[0].element.ea_guid;
    const composition = await callTool('qea_apply_mutations', { workspaceRoot: dir, mutations: [{ type: 'addRelationship', relationship: { name: 'composition draft', type: 'Composition', sourceGuid: wholeGuid, targetGuid: partGuid } }] });
    const aggregation = await callTool('qea_apply_mutations', { workspaceRoot: dir, mutations: [{ type: 'addRelationship', relationship: { name: 'aggregation draft', type: 'Aggregation', sourceGuid: wholeGuid, targetGuid: partGuid } }] });
    const db = new DatabaseSync(file, { readOnly: true });
    const compRow = db.prepare('SELECT Direction, SourceIsAggregate, DestIsAggregate FROM t_connector WHERE ea_guid=?').get(composition.results[0].relationship.ea_guid);
    const aggRow = db.prepare('SELECT Direction, SourceIsAggregate, DestIsAggregate FROM t_connector WHERE ea_guid=?').get(aggregation.results[0].relationship.ea_guid);
    db.close();
    assert.equal(compRow.Direction, 'Unspecified');
    assert.equal(compRow.SourceIsAggregate, 2);
    assert.equal(compRow.DestIsAggregate, 0);
    assert.equal(aggRow.Direction, 'Unspecified');
    assert.equal(aggRow.SourceIsAggregate, 1);
    assert.equal(aggRow.DestIsAggregate, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('AT-qea-fast-05: QEA draft diagrams keep the ArchGraph MDG diagram stereotype', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qea-diagram-stereotype-'));
  const file = path.join(dir, 'isolated.qea');
  fs.copyFileSync(TEMPLATE, file);
  try {
    const mdg = require(path.join(ROOT, 'argo', 'scripts', 'ea-mdg.js'));
    const mapping = mdg.writeMdgTechnology(dir, { writeTechnology: false }).mapping;
    assert.match(mapping.diagramStereotype, /_SchemaView$/, 'the workspace MDG declares a namespaced diagram stereotype');
    const seed = new DatabaseSync(file);
    const pkg = seed.prepare('SELECT Package_ID, ea_guid FROM t_package WHERE Parent_ID=0 ORDER BY Package_ID LIMIT 1').get();
    const legacyGuid = '{LEGACY-DRAFT-DIAGRAM}';
    seed.prepare("INSERT INTO t_diagram (Package_ID, Diagram_Type, Name, Notes, Stereotype, ea_guid) VALUES (?, 'Logical', 'Legacy draft view', '', NULL, ?)").run(Number(pkg.Package_ID), legacyGuid);
    seed.close();

    // WHEN the agent creates a draft diagram through the semantic QEA interface
    const created = await callTool('qea_apply_mutations', {
      workspaceRoot: dir,
      mutations: [{ type: 'addDiagram', packageGuid: pkg.ea_guid, diagram: { name: 'Typed draft view' } }],
    });
    const diagramGuid = created.results[0].diagram.ea_guid;
    assert.equal(created.results[0].diagram.stereotype, mapping.diagramStereotype);
    const db = new DatabaseSync(file, { readOnly: true });
    const createdRow = db.prepare('SELECT Stereotype FROM t_diagram WHERE ea_guid=?').get(diagramGuid);
    const legacyRow = db.prepare('SELECT Stereotype FROM t_diagram WHERE ea_guid=?').get(legacyGuid);
    db.close();
    assert.equal(createdRow.Stereotype, mapping.diagramStereotype, 'EA must receive the MDG diagram stereotype so the draft diagram keeps its ArchGraph type/stereotype');
    assert.equal(legacyRow.Stereotype, null, 'the legacy fixture starts without a stereotype');

    // THEN the diagram reads back with its stereotype and a legacy draft diagram can be repaired
    const readCreated = await callTool('qea_read_model', { workspaceRoot: dir, kind: 'diagram', guid: diagramGuid });
    assert.equal(readCreated.diagram.stereotype, mapping.diagramStereotype);
    await callTool('qea_apply_mutations', {
      workspaceRoot: dir,
      mutations: [{ type: 'updateDiagram', guid: legacyGuid, patch: { stereotype: mapping.diagramStereotype } }],
    });
    const readLegacy = await callTool('qea_read_model', { workspaceRoot: dir, kind: 'diagram', guid: legacyGuid });
    assert.equal(readLegacy.diagram.stereotype, mapping.diagramStereotype, 'updateDiagram must repair a draft diagram stereotype');
    const check = new DatabaseSync(file, { readOnly: true });
    const repaired = check.prepare('SELECT Stereotype FROM t_diagram WHERE ea_guid=?').get(legacyGuid);
    check.close();
    assert.equal(repaired.Stereotype, mapping.diagramStereotype);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
