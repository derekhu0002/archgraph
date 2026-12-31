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
const {getDefaultNeo4jDatabaseName}=require('../argo/scripts/neo4j-system-architecture-store');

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
    if(settings.duringRun) settings.duringRun(args);
    if(args.mode==='ask') return {sessionId:'consultation',text:'Order is a model element.'};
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

test('AT-delivery-07 GIVEN a project with an uncommitted QEA WHEN building and verifying THEN use the original model and project DB despite unrelated process defaults',async t=>{
  const f=fixture(t);
  for(const [key,value] of Object.entries({ARGO_REPO_ROOT:path.dirname(f.root),
    ARGO_EA_QEA:path.join(path.dirname(f.root),'unrelated.qea'),ARGO_NEO4J_DATABASE:'other-project'})) {
    const previous=process.env[key];
    t.after(()=>{if(previous===undefined) delete process.env[key]; else process.env[key]=previous;});
    process.env[key]=value;
  }
  const qeaPath=path.join(f.root,'work.qea');
  const revision=require('../scripts/modeler-studio-revision').revision(qeaPath);
  const database=getDefaultNeo4jDatabaseName(f.root);
  const {id,cwd}=await f.build();
  assert.equal((await f.verify(id)).status,'review');
  assert.equal(fs.existsSync(path.join(cwd,'work.qea')),false);
  assert.deepEqual(f.calls.map(c=>c.mode),['build','verify']);
  assert.equal(f.calls[0].architecture.studioSessionId,id);
  assert.notEqual(f.calls[1].architecture.studioSessionId,id);
  for(const call of f.calls) {
    assert.equal(call.cwd,cwd);
    assert.notEqual(call.cwd,f.root);
    assert.equal(call.architecture?.workspaceRoot,f.root);
    assert.equal(call.architecture.qeaPath,qeaPath);
    assert.equal(call.architecture.database,database);
    assert.equal(call.architecture.revision,revision);
  }
});

test('AT-delivery-08 GIVEN pending work WHEN its project changes database THEN invalidate before verification and bind fresh on resubmission',async t=>{
  const f=fixture(t);
  const {id}=await f.build();
  fs.mkdirSync(path.join(f.root,'.argo'),{recursive:true});
  fs.writeFileSync(path.join(f.root,'.argo','.env'),'ARGO_NEO4J_DATABASE=new-binding\n');
  const list=await f.request('list');
  assert.equal(list.sessions.find(x=>x.id===id).status,'stale');
  await assert.rejects(f.request('verify',id,{provider:'codex'}));
  await f.request('send',id,{message:'Recheck the revised architecture'});
  assert.equal((await f.settled(id)).architecture.database,'new-binding');
  assert.equal(f.calls.at(-1).resumeId,undefined);
});

test('AT-delivery-09 GIVEN a legacy task without a source binding WHEN reopening THEN require a new turn before independent verification',async t=>{
  const f=fixture(t);
  const {id}=await f.build();
  const db=new DatabaseSync(path.join(path.dirname(f.root),'sessions','fixture.sqlite'));
  try {db.prepare("UPDATE sessions SET payload=json_remove(payload,'$.architecture') WHERE id=?").run(id);}
  finally {db.close();}
  f.restart();
  await assert.rejects(f.request('verify',id,{provider:'codex'}));
  assert.equal((await f.request('list')).sessions.find(s=>s.id===id).status,'stale');
  await f.request('send',id,{message:'Recheck against the original project'});
  assert.equal((await f.settled(id)).status,'pending');
  assert.equal(f.calls.at(-1).resumeId,undefined);
});

function scopedFixture(t) {
  const f=fixture(t);
  const file=path.join(f.root,'work.qea');
  const db=new DatabaseSync(file);
  try {
    db.exec(`
      INSERT INTO t_object(Object_ID,Package_ID,Object_Type,Name,ea_guid) VALUES
        (901,2,'Class','Order','A'),(902,2,'Class','Unrelated','B'),(903,2,'Class','Pricing','C');
      INSERT INTO t_connector(Connector_ID,Start_Object_ID,End_Object_ID,Connector_Type,Name,ea_guid)
        VALUES (904,901,903,'Dependency','requires','AC');
    `);
  } finally {db.close();}
  let changes=0;
  f.change=guid=>{
    const writer=new DatabaseSync(file);
    try {
      const result=writer.prepare('UPDATE t_object SET Name=? WHERE ea_guid=?').run('Edited '+guid+' '+(++changes),guid);
      assert.equal(result.changes,1);
    } finally {writer.close();}
  };
  f.listStatus=async id=>(await f.request('list')).sessions.find(s=>s.id===id).status;
  return f;
}

test('AT-delivery-12 GIVEN delivery of A WHEN unrelated B changes throughout development and verification THEN allow acceptance until a direct dependency changes',async t=>{
  const f=scopedFixture(t);
  f.settings.duringRun=()=>f.change('B');
  const {id}=await f.build();
  f.change('B');
  assert.equal(await f.listStatus(id),'pending');
  assert.equal((await f.verify(id)).status,'review');
  f.change('B');
  assert.equal(await f.listStatus(id),'review');
  assert.equal((await f.request('accept',id)).status,'accepted');
  f.change('B');
  assert.equal(await f.listStatus(id),'accepted');
  f.change('C');
  assert.equal(await f.listStatus(id),'stale');
});

test('AT-delivery-13 GIVEN a pending build of A WHEN A or its dependency C changes THEN block verification before starting the reviewer',async t=>{
  const f=scopedFixture(t);
  for(const guid of ['A','C']) {
    const {id}=await f.build();
    f.change(guid);
    const calls=f.calls.length;
    await assert.rejects(f.request('verify',id,{provider:'opencode'}));
    assert.equal(f.calls.length,calls);
    assert.equal(await f.listStatus(id),'stale');
  }
});

test('AT-delivery-14 GIVEN an independent model review of A WHEN the QEA changes mid-review THEN mark only affected results stale',async t=>{
  const f=scopedFixture(t);
  for(const guid of ['B','C','A']) {
    f.settings.duringRun=()=>f.change(guid);
    const {id}=await f.request('send',null,{mode:'review',provider:'codex',refs:['A'],message:'Review Order'});
    const result=await f.settled(id);
    assert.equal(result.status,guid==='B'?'complete':'stale',guid+' '+JSON.stringify(result.messages));
  }
});

test('AT-delivery-15 GIVEN verified work awaiting human acceptance WHEN the selected element changes THEN refuse acceptance and flag the review stale',async t=>{
  const f=scopedFixture(t);
  const {id}=await f.build();
  assert.equal((await f.verify(id)).status,'review');
  f.change('A');
  await assert.rejects(f.request('accept',id));
  assert.equal(await f.listStatus(id),'stale');
});

test('AT-delivery-11 GIVEN a semantic edit during execution WHEN asking or building THEN retain the read-only answer with a warning but block stale delivery',async t=>{
  const f=fixture(t);
  const {revision}=require('../scripts/modeler-studio-revision');
  const file=path.join(f.root,'work.qea');
  f.settings.duringRun=({mode,architecture})=>{
    assert.equal(revision(file),architecture.revision);
    const db=new DatabaseSync(file);
    try {
      db.prepare('INSERT INTO t_object(Package_ID,Object_Type,Name,ea_guid) VALUES (2,?,?,?)')
        .run('Class','External change during '+mode,'{'+mode+'}');
    } finally {db.close();}
  };
  for(const mode of ['ask','build']) {
    const {id}=await f.request('send',null,{mode,provider:'codex',refs:['A'],message:'Inspect Order'});
    const result=await f.settled(id);
    assert.notEqual(revision(file),f.calls.at(-1).architecture.revision,'edit must change the semantic revision');
    if(mode==='ask') {
      assert.equal(result.status,'complete',JSON.stringify(result.messages));
      assert.ok(result.messages.some(m=>m.role==='assistant'&&m.text.includes('Order is a model element.')));
      const notices=result.messages.filter(m=>m.role==='system').map(m=>m.text).join('\n');
      assert.match(notices,/版本|模型|架构|QEA/);
      assert.match(notices,/变更|变化|更新|改变|修改|不一致/);
    } else {
      assert.equal(result.status,'stale',JSON.stringify(result.messages));
      await assert.rejects(f.request('verify',id,{provider:'opencode'}));
    }
  }
});

test('AT-delivery-10 GIVEN a QEA baseline WHEN editing layout or model content THEN only semantic changes invalidate the revision',t=>{
  const {revision}=require('../scripts/modeler-studio-revision');
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'studio-baseline-'));
  const file=path.join(home,'model.qea');
  t.after(()=>fs.rmSync(home,{recursive:true,force:true,maxRetries:4}));
  fs.copyFileSync(path.resolve(__dirname,'../argo/defaults/EA-model-template.qea'),file);
  const db=new DatabaseSync(file);
  try {
    db.exec(`
      INSERT INTO t_object(Object_ID,Package_ID,Object_Type,Name,ea_guid) VALUES
        (901,2,'Class','Order','{A}'),(902,2,'Class','Line','{B}');
      INSERT INTO t_objecttests(Object_ID,Test,AcceptanceCriteria) VALUES (901,'Check','Valid order');
      INSERT INTO t_attribute(Object_ID,Name,Type,ea_guid) VALUES (901,'count','int','{C}');
      INSERT INTO t_connector(Connector_ID,Start_Object_ID,End_Object_ID,Connector_Type,Name,ea_guid)
        VALUES (903,901,902,'Association','contains','{D}');
      INSERT INTO t_diagram(Diagram_ID,Package_ID,Name,ea_guid) VALUES (904,2,'View','{E}');
      INSERT INTO t_diagramobjects(Diagram_ID,Object_ID,RectLeft) VALUES (904,901,10),(904,902,90);
      INSERT INTO t_diagramlinks(DiagramID,ConnectorID,Path) VALUES (904,903,'');
    `);
    const original=revision(file);
    db.exec(`
      UPDATE t_diagramobjects SET RectLeft=RectLeft+50,RectBottom=-170,Sequence=12;
      UPDATE t_diagramlinks SET Path='20:-40;',Geometry='SX=1;';
      UPDATE t_diagram SET ModifiedDate='2050-01-01',Scale=80;
    `);
    assert.equal(revision(file),original,'moving and routing must preserve task evidence');
    for(const sql of [
      "UPDATE t_objecttests SET AcceptanceCriteria='Reject empty order'",
      "UPDATE t_attribute SET Type='long'",
      "UPDATE t_connector SET Name='includes'",
      "UPDATE t_package SET Name='Sales' WHERE Package_ID=2",
      "UPDATE t_object SET Package_ID=1 WHERE Object_ID=902",
      "DELETE FROM t_diagramobjects WHERE Object_ID=902",
    ]) {
      const before=revision(file);
      db.exec(sql);
      assert.notEqual(revision(file),before,sql);
    }
  } finally {db.close();}
});

test('AT-delivery-16 GIVEN a package task WHEN its diagram gains an external member THEN guard the membership and its semantic data',t=>{
  const f=fixture(t);
  const audit=require('../scripts/modeler-studio-revision');
  const file=path.join(f.root,'work.qea');
  const db=new DatabaseSync(file);
  try {
    db.exec(`
      INSERT INTO t_package(Package_ID,Name,ea_guid) VALUES(911,'Scope','{P}');
      INSERT INTO t_diagram(Diagram_ID,Package_ID,Name,ea_guid) VALUES(912,911,'Diagram','{D}');
      INSERT INTO t_object(Object_ID,Package_ID,Object_Type,Name,ea_guid) VALUES (913,2,'Class','Outside','{X}');
    `);
    const check=()=>{
      const before=audit.baseline(file);
      const guard=before.guard(['{P}']);
      assert.ok(guard);
      return ()=>audit.matches(audit.baseline(file),before.revision,guard);
    };
    const membership=check();
    db.exec('INSERT INTO t_diagramobjects(Diagram_ID,Object_ID,RectLeft) VALUES (912,913,20)');
    assert.equal(membership(),false);
    const member=check();
    db.exec('UPDATE t_diagramobjects SET RectLeft=80 WHERE Diagram_ID=912');
    assert.equal(member(),true);
    db.exec("UPDATE t_object SET Name='Modified' WHERE Object_ID=913");
    assert.equal(member(),false);
  } finally {db.close();}
});
