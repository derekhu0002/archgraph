'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createService } = require('../scripts/ea-web-service.js');

test('GIVEN session board MCP tools WHEN UI and Agent address one board THEN model is shared and workspace graph stays untouched', async () => {
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'session-board-'));
  const root=path.join(tmp,'project'); fs.mkdirSync(path.join(root,'design','KG'),{recursive:true});
  const graph={name:'Fixture',elements:[{id:'e1',name:'Original',type:'Thing'}],relationships:[],views:[{view_id:'v1',view_name:'Main',included_elements:['e1'],included_relationships:[]}]};
  const graphPath=path.join(root,'design','KG','SystemArchitecture.json'); fs.writeFileSync(graphPath,JSON.stringify(graph));
  const boardDir=path.join(tmp,'boards'); const service=createService({root,host:'127.0.0.1',port:0,searchRoots:[root],projectsConfigPath:path.join(tmp,'projects.json'),sessionBoardDir:boardDir});
  try {
    const addr=await service.start(); const projects=(await (await fetch(`http://127.0.0.1:${addr.port}/api/projects`)).json()).projects;
    assert.equal(projects.length,1); const project=projects[0];
    const create=await fetch(`http://127.0.0.1:${addr.port}/api/projects/${project.id}/session-boards`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({model:{elements:graph.elements,relationships:graph.relationships,views:graph.views},note:'review'})});
    assert.equal(create.status,200); const {board}=await create.json(); const sessionId=board.sessionId;
    const agentWrite=await service.mcpAdapter.callTool('updateSessionBoard',{sessionId,patch:{note:'Agent feedback',model:{...graph,elements:[{id:'e1',name:'Agent revised',type:'Thing'}]}}},root);
    assert.equal(agentWrite.ok,true);
    const uiRead=await (await fetch(`http://127.0.0.1:${addr.port}/api/projects/${project.id}/session-boards/${sessionId}`)).json();
    assert.equal(uiRead.board.model.elements[0].name,'Agent revised');
    const listed=await service.mcpAdapter.callTool('getSessionBoard',{sessionId},root); assert.equal(listed.payload.board.model.elements[0].name,'Agent revised');
    assert.deepEqual(JSON.parse(fs.readFileSync(graphPath,'utf8')),graph);
  } finally { await service.stop(); fs.rmSync(tmp,{recursive:true,force:true}); }
});
