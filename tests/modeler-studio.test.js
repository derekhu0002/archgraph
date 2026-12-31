'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const path=require('node:path'),fs=require('node:fs'),os=require('node:os');
const {createModelerService}=require('../scripts/modeler-service');
test('AT-studio-scope GIVEN two workspaces WHEN running a task THEN protect proposals, reject cross-project access, and cancel pending approval',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'studio-api-'));
  const file=path.join(dir,'a.qea'),other=path.join(dir,'b.qea');
  fs.copyFileSync(path.join(__dirname,'../argo/defaults/EA-model-template.qea'),file);
  fs.copyFileSync(file,other);
  const service=createModelerService({workspaceRoot:dir,settingsDir:dir,qeaPath:file,port:0,runEngine:async ({approve})=>{
    await approve({title:'read'});
    return {text:'ok',sessionId:'id'};
  }});
  t.after(async()=>{await service.stop();fs.rmSync(dir,{recursive:true,force:true});});
  const origin='http://127.0.0.1:'+(await service.start()).port;
  const post=async(body,headers={},route='studio')=>fetch(origin+'/api/modeler/'+route,{method:'POST',headers:{origin,'content-type':'application/json','x-modeler-open':'1',...headers},body:JSON.stringify(body)});
  assert.equal((await post({action:'list'},{origin:'https://example.org'})).status,403);
  const session=await (await post({action:'send',mode:'ask',provider:'codex',message:'test'})).json();
  assert.ok(session.id);
  const b=await (await post({path:other},{},'projects/open')).json();
  assert.equal((await post({action:'get',id:session.id},{'x-modeler-project':b.projectId})).status,400);
  assert.equal((await post({action:'apply',id:session.id,mutations:[{}]})).status,400);
  assert.equal((await post({action:'cancel',id:session.id})).status,200);
  const end=await (await post({action:'get',id:session.id})).json();
  assert.equal(end.status,'cancelled');
  const history=await (await post({action:'lineage'})).json();
  assert.equal(history[0].id,session.id);
  assert.ok(history[0].agent);
  assert.deepEqual(await (await post({action:'lineage'},{'x-modeler-project':b.projectId})).json(),[]);
});

test('AT-studio-grant GIVEN a permitted ARGO read WHEN resuming THEN reuse only that tool in that session until revoked',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'studio-grant-'));
  const qeaPath=path.join(dir,'a.qea');
  fs.copyFileSync(path.join(__dirname,'../argo/defaults/EA-model-template.qea'),qeaPath);
  let tool='qea_find';
  const studio=require('../scripts/modeler-studio').createStudio({
    identity:{projectId:'test',workspaceRoot:dir},qeaPath,
    readModel:()=>({elements:[],diagrams:[],packages:[],relationships:[]})
  },dir,async({onSession,approve})=>{
    onSession('thread');
    await approve({title:tool,sessionTool:tool,options:[{optionId:'session',name:'本次会话同意'}]});
    return {sessionId:'thread',text:'ok'};
  });
  t.after(()=>{studio.close();fs.rmSync(dir,{recursive:true,force:true});});
  const send=id=>studio.request({action:'send',id,provider:'codex',mode:'ask',message:'read'});
  const s=await send();
  const {id}=s;
  await studio.request({action:'approve',id,permissionId:s.permission.id,optionId:'session'});
  await new Promise(setImmediate);
  await send(id);
  await new Promise(setImmediate);
  assert.equal(s.status,'complete');
  assert.equal((await send()).status,'approval');
  tool='queryNeo4jGraph';
  assert.equal((await send(id)).status,'approval');
  await studio.request({action:'cancel',id});
  await new Promise(setImmediate);
  await studio.request({action:'revoke',id});
  tool='qea_find';
  assert.equal((await send(id)).status,'approval');
});

test('AT-studio-grant-all GIVEN all read tools approved WHEN another tool, session or input arrives THEN authorize only eligible reads and honor revoke',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'studio-all-'));
  const qeaPath=path.join(dir,'test.qea');
  fs.copyFileSync(path.join(__dirname,'../argo/defaults/EA-model-template.qea'),qeaPath);
  let tool='qea_find',thread='one',schema;
  const studio=require('../scripts/modeler-studio').createStudio({
    identity:{projectId:'test',workspaceRoot:dir},qeaPath,
    readModel:()=>({elements:[],diagrams:[],packages:[],relationships:[]})
  },dir,async({onSession,approve})=>{
    onSession(thread);
    const reply=await approve({title:tool,sessionTool:tool,schema,options:['accept','session','decline'].map(optionId=>({optionId,name:optionId}))});
    return {sessionId:thread,text:reply?.optionId||'denied'};
  });
  t.after(()=>{studio.close();fs.rmSync(dir,{recursive:true,force:true});});
  const send=id=>studio.request({action:'send',id,provider:'codex',mode:'ask',message:'read'});
  const s=await send();
  const {id}=s;
  const permit=()=>studio.request({action:'approve',id,permissionId:s.permission.id,optionId:'accept',allTools:true});
  const cancel=async()=>{await studio.request({action:'cancel',id});await new Promise(setImmediate);};
  await permit();await new Promise(setImmediate);
  tool='queryNeo4jGraph';
  await send(id);await new Promise(setImmediate);
  assert.equal(s.status,'complete');
  assert.equal(s.messages.at(-1).text,'accept');
  for(const name of ['qea_apply_mutations','qea_read_model']) {
    tool=name;
    schema=name==='qea_read_model'?{properties:{answer:{type:'string'}}}:undefined;
    assert.equal((await send(id)).status,'approval');
    await assert.rejects(permit);
    await cancel();
  }
  schema=undefined;
  await studio.request({action:'revoke',id});
  assert.equal((await send(id)).status,'approval');
  await permit();await new Promise(setImmediate);
  thread='two';
  assert.equal((await send(id)).status,'approval');
  await cancel();
});

test('AT-studio-other-tools GIVEN a broad MCP grant WHEN another service asks THEN allow ordinary calls but preserve review for forms and commands',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'studio-mcp-all-'));
  const qeaPath=path.join(dir,'a.qea');
  fs.copyFileSync(path.join(__dirname,'../argo/defaults/EA-model-template.qea'),qeaPath);
  const replies=[];
  const studio=require('../scripts/modeler-studio').createStudio({
    identity:{projectId:'test',workspaceRoot:dir},qeaPath,readModel:()=>({elements:[],diagrams:[],packages:[],relationships:[]})
  },dir,async({onSession,approve})=>{
    onSession('thread');
    const options=['accept','decline','session'].map(optionId=>({optionId,name:optionId}));
    for(const request of [{title:'docs',toolFamily:'mcp'},{title:'issues',toolFamily:'mcp'},
      {title:'form',toolFamily:'mcp',schema:{properties:{field:{type:'string'}}}},{title:'command'}])
      replies.push(await approve({options,...request}));
    return {sessionId:'thread',text:'Done'};
  });
  t.after(()=>{studio.close();fs.rmSync(dir,{recursive:true,force:true});});
  const s=await studio.request({action:'send',provider:'codex',mode:'ask',message:'inspect'});
  const answer=fields=>studio.request({action:'approve',id:s.id,permissionId:s.permission.id,...fields});
  await answer({sessionTools:true});
  await new Promise(setImmediate);
  assert.deepEqual(replies,[{optionId:'accept'},{optionId:'accept'}]);
  for(const title of ['form','command']){
    assert.equal(s.permission.title,title);
    assert.equal(s.permission.canGrantTools,false);
    await assert.rejects(answer({sessionTools:true}));
    await answer({optionId:'decline'});
    await new Promise(setImmediate);
  }
  assert.equal(s.status,'complete');
});
