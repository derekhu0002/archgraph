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
const { TOOLS, callTool } = require(path.join(ROOT, 'argo', 'scripts', 'systemarchitecture-mcp-server.js'));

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
    dbAttrs.close();
    await callTool('qea_apply_mutations',{workspaceRoot:dir,mutations:[{type:'addRelationship',diagramGuid,relationship:{name:'uses',type:'Serving',sourceGuid:secondGuid,targetGuid:guid}}]});
    const diagram=(await callTool('qea_read_model',{workspaceRoot:dir,kind:'diagram',guid:diagramGuid})).diagram;
    assert.equal(diagram.elements.find(e=>e.ea_guid===secondGuid).geometry.left,120);
    assert.deepEqual(diagram.elements.find(e=>e.ea_guid===secondGuid).attributes[0],{ea_guid:'{TEST-ATTRIBUTE-GUID}',name:'owner',type:'String',value:'operations',description:'responsible team',scope:'Public',lowerBound:'',upperBound:'',static:false,collection:false,ordered:false});
    assert.equal(diagram.relationships.length,1);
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
    await callTool('qea_apply_mutations',{workspaceRoot:dir,mutations:[{type:'updateDiagram',guid:diagramGuid,patch:{name:'Reviewed agent view',description:'reviewed layout'}}]});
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
