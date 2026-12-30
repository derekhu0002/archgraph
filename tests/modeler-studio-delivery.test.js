'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {execFileSync}=require('node:child_process');
const {setTimeout:delay}=require('node:timers/promises');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {DatabaseSync}=require('node:sqlite');
const {createStudio}=require('../scripts/modeler-studio');

// Use real Git worktrees and the QEA template. Only provider replies are simulated.
function fixture(t) {
  // Keep the OS temp path verbatim: on Windows it may be the short 8.3 spelling.
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'delivery-at-'));
  const root=path.join(home,'root'),storage=path.join(home,'sessions');
  let studio;
  t.after(()=>{studio?.close();fs.rmSync(home,{recursive:true,force:true,maxRetries:4});});
  fs.mkdirSync(root);
  const git=(...args)=>execFileSync('git',['-c','core.hooksPath='+path.join(home,'disabled-hooks'),...args],
    {cwd:root,windowsHide:true,stdio:'pipe'});
  git('init');
  fs.writeFileSync(path.join(root,'tracked.txt'),'baseline\n');
  git('add','tracked.txt');
  git('-c','user.name=Acceptance','-c','user.email=fixture@example.invalid','-c','commit.gpgSign=false','commit','-m','fixture');
  const qeaPath=path.join(root,'work.qea');
  fs.copyFileSync(path.resolve(__dirname,'../argo/defaults/EA-model-template.qea'),qeaPath);
  const project={
    identity:{projectId:'fixture',workspaceRoot:root},qeaPath,
    readModel:()=>({elements:[{ea_guid:'A',name:'Order'}],packages:[],diagrams:[],relationships:[]}),
  };
  const calls=[];
  const settings={noop:false,repeatSession:false,block:false};
  const engine=async args=>{
    calls.push(args);
    if(args.mode==='build') {
      if(!settings.noop) fs.writeFileSync(path.join(args.cwd,'new.js'),'module.exports = 42;\n');
      return {sessionId:'builder',text:'development complete'};
    }
    if(settings.block) {
      await new Promise(resolve=>args.signal.addEventListener('abort',resolve,{once:true}));
      throw Error('verification interrupted');
    }
    return {sessionId:settings.repeatSession?'builder':'independent',
      text:JSON.stringify({verdict:'pass',evidence:'Inspected fixture diff and checked expected return value'})};
  };
  function restart() {
    studio?.close();
    studio=createStudio(project,storage,engine);
  }
  restart();
  const request=(action,id,body={})=>studio.request({action,id,...body});
  async function settled(id) {
    const limit=Date.now()+30000;
    while(Date.now()<limit) {
      const s=await request('get',id);
      if(!['running','verifying','approval','applying'].includes(s.status)) return s;
      await delay(20);
    }
    throw Error('delivery session failed to finish');
  }
  async function build(message='Implement order validation') {
    const {id}=await request('send',null,{mode:'build',provider:'codex',refs:['A'],message});
    const s=await settled(id);
    assert.equal(s.status,'pending',s.messages.at(-1)?.text);
    return s;
  }
  async function verify(id,provider='opencode') {
    const child=await request('verify',id,{provider});
    await settled(child.id);
    return settled(id);
  }
  return {settings,root,calls,restart,request,settled,build,verify};
}

test('AT-delivery-01 GIVEN a Git root including OS path aliases WHEN building and refining THEN isolate changes and send the entire user task to a fresh reviewer',async t=>{
  const f=fixture(t);
  const original='A'.repeat(90)+' validate the empty order';
  const next='also validate refunds';
  const {id,cwd}=await f.build(original);
  assert.notEqual(fs.realpathSync.native(cwd),fs.realpathSync.native(f.root));
  assert.ok(!fs.existsSync(path.join(f.root,'new.js')));
  await f.request('send',id,{message:next});
  assert.equal((await f.settled(id)).status,'pending');
  assert.equal((await f.verify(id)).status,'review');
  const reviewer=f.calls.at(-1);
  assert.equal(reviewer.mode,'verify');
  assert.equal(reviewer.provider,'opencode');
  assert.ok(!reviewer.resumeId);
  assert.ok(reviewer.prompt.includes(original));
  assert.ok(reviewer.prompt.includes(next));
});

test('AT-delivery-02 GIVEN active verification WHEN restarting THEN allow a new verification without stranding the parent',async t=>{
  const f=fixture(t);
  const {id}=await f.build();
  f.settings.block=true;
  const review=await f.request('verify',id);
  const deadline=Date.now()+30000;
  while(f.calls.length<2&&Date.now()<deadline) await delay(20);
  assert.equal(f.calls.at(-1).mode,'verify');
  assert.equal((await f.request('get',id)).status,'verifying');
  f.restart();
  assert.equal((await f.request('get',id)).status,'pending');
  assert.ok(['cancelled','interrupted'].includes((await f.request('get',review.id)).status));
  f.settings.block=false;
  assert.equal((await f.verify(id)).status,'review');
});

test('AT-delivery-03 GIVEN a positive report but no file changes WHEN accepting THEN prevent an empty delivery',async t=>{
  const f=fixture(t);
  f.settings.noop=true;
  const {id}=await f.build();
  await f.verify(id);
  await assert.rejects(f.request('accept',id));
  assert.notEqual((await f.request('get',id)).status,'accepted');
});

test('AT-delivery-04 GIVEN changed untracked file contents WHEN accepting or displaying previously accepted work THEN invalidate the old evidence',async t=>{
  const f=fixture(t);
  const {id,cwd}=await f.build();
  assert.equal((await f.verify(id)).status,'review');
  const file=path.join(cwd,'new.js');
  const original=fs.readFileSync(file);
  fs.writeFileSync(file,'module.exports = 24;\n');
  await assert.rejects(f.request('accept',id));
  fs.writeFileSync(file,original);
  assert.equal((await f.request('accept',id)).status,'accepted');
  fs.writeFileSync(file,'module.exports = 25;\n');
  assert.equal((await f.request('list')).sessions.find(s=>s.id===id).status,'stale');
});

test('AT-delivery-05 GIVEN a reviewer returning the developer session ID WHEN verifying THEN reject self-review',async t=>{
  const f=fixture(t);
  f.settings.repeatSession=true;
  const {id}=await f.build();
  const parent=await f.verify(id,'codex');
  assert.ok(['failed','pending','error'].includes(parent.status),parent.status);
  await assert.rejects(f.request('accept',id));
});

test('AT-delivery-06 GIVEN reviewed work WHEN the model changes before acceptance THEN refuse the obsolete design baseline',async t=>{
  const f=fixture(t);
  const {id}=await f.build();
  assert.equal((await f.verify(id)).status,'review');
  const db=new DatabaseSync(path.join(f.root,'work.qea'));
  try {
    db.exec("UPDATE t_package SET Name='Revised scope'");
  } finally { db.close(); }
  await assert.rejects(f.request('accept',id));
  assert.notEqual((await f.request('get',id)).status,'accepted');
});
