'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const {createStudio}=require('../scripts/modeler-studio');
const approval=require('../scripts/modeler-write-approval');
const {listen,confirm,report}=approval;
const request={name:'qea_apply_mutations',arguments:{mutations:[{type:'updateElement',guid:'X',patch:{name:'Reviewed'}}]}};
const architecture={workspaceRoot:os.tmpdir(),qeaPath:path.join(os.tmpdir(),'one.qea'),database:'fixture'};
const tick=()=>new Promise(resolve=>setTimeout(resolve,10));

test('AT-native-approval GIVEN a local turn WHEN the user declines, approves or closes THEN require exactly one choice per request and fail closed',async t=>{
  const seen=[],events=[];
  const signal=new AbortController();
  let decision={optionId:'session'};
  const bridge=await listen({architecture,signal:signal.signal,approve:async p=>{seen.push(p);return decision;},emit:e=>events.push(e)});
  t.after(()=>bridge.close());
  assert.equal(await confirm(bridge.endpoint,request),false);
  decision={optionId:'approve-once'};
  assert.equal(await confirm(bridge.endpoint,request),true);
  assert.equal(seen.length,2);
  assert.equal(seen[0].studioWrite,true);
  assert.match(seen[0].detail,/one.qea/);
  assert.match(seen[0].detail,/Reviewed/);
  assert.ok(!seen[0].detail.includes(bridge.endpoint));
  await report(bridge.endpoint,{name:request.name,ok:true});
  assert.equal(events.at(-1).type,'studio-operation');
  assert.equal(await confirm(bridge.endpoint,{name:'applySystemArchitectureMutation',arguments:{mutations:[]}}),true);
  assert.match(seen.at(-1).detail,/fixture/);
  signal.abort();
  await bridge.close();
  assert.equal(await confirm(bridge.endpoint,request),false);
});

test('AT-native-disconnect GIVEN an outstanding request WHEN cancelled THEN the proxy cannot receive a late grant',async()=>{
  let finish;
  const signal=new AbortController();
  const bridge=await listen({architecture,signal:signal.signal,approve:()=>new Promise(resolve=>{finish=resolve;})});
  try {
    const answer=confirm(bridge.endpoint,request);
    for(let i=0;i<100&&!finish;i++) await tick();
    assert.ok(finish);
    signal.abort();
    finish({optionId:'approve-once'});
    assert.equal(await answer,false);
  } finally {await bridge.close();}
});

test('AT-native-context GIVEN a selected model object WHEN requesting a native change THEN send only locator context, never auto-approve or propose the same change twice',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'studio-native-'));
  const qeaPath=path.join(dir,'test.qea');
  fs.copyFileSync(path.join(__dirname,'../argo/defaults/EA-model-template.qea'),qeaPath);
  let prompt;
  const studio=createStudio({identity:{projectId:'test',workspaceRoot:dir},qeaPath,
    readModel:()=>({elements:[{ea_guid:'X',name:'Order',description:'DO_NOT_SEND'}],diagrams:[],packages:[],relationships:[]})
  },dir,async args=>{
    prompt=args.prompt;
    args.onSession('session');
    const grant=await args.approve({title:'MCP',toolFamily:'mcp',options:[{optionId:'session'},{optionId:'accept'}]});
    assert.equal(grant.optionId,'accept');
    const bridge=await listen(args);
    try {
      if(await confirm(bridge.endpoint,request)) await report(bridge.endpoint,{name:request.name,ok:true});
    } finally {await bridge.close();}
    return {sessionId:'session',text:JSON.stringify({mutations:request.arguments.mutations})};
  });
  t.after(()=>{studio.close();fs.rmSync(dir,{recursive:true,force:true});});
  const s=await studio.request({action:'send',mode:'design',provider:'codex',message:'测试草稿写入',refs:['X']});
  assert.ok(prompt.includes('测试草稿写入')&&prompt.includes('Order')&&prompt.includes('X'));
  assert.doesNotMatch(prompt,/DO_NOT_SEND|禁止编辑文件|仅做只读分析|不执行写操作|仅提出设计变更|JSON 代码块/);
  assert.ok(!prompt.includes(dir));
  const reply=body=>studio.request({action:'approve',id:s.id,permissionId:s.permission.id,...body});
  await reply({sessionTools:true});
  for(let i=0;i<150&&!s.permission;i++) await tick();
  assert.equal(s.permission?.studioWrite,true);
  await assert.rejects(reply({sessionTools:true}));
  await assert.rejects(reply({allTools:true,optionId:'approve-once'}));
  await reply({optionId:'approve-once'});
  for(let i=0;i<150&&s.status==='running';i++) await tick();
  assert.equal(s.status,'complete',JSON.stringify(s.messages));
  assert.equal(s.proposal,undefined);
  assert.equal(s.modelUpdates,1);
  assert.ok(s.history.some(h=>h.action.includes('MCP')&&h.detail.includes('qea_apply_mutations')));
});
