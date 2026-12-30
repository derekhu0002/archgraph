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
});
