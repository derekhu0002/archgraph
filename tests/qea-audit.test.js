'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {DatabaseSync}=require('node:sqlite');
const modeler=require('../scripts/modeler-qea');
const agent=require('../argo/scripts/qea-semantic-mcp');
const audit=require('../argo/scripts/qea-audit');
const {createModelerService}=require('../scripts/modeler-service');

function fixture(t) {
  const dir=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'qea-journal-'));
  const file=path.join(dir,'fixture.qea');
  fs.copyFileSync(path.join(__dirname,'../argo/defaults/EA-model-template.qea'),file);
  const db=new DatabaseSync(file);
  t.after(()=>{db.close(); fs.rmSync(dir,{recursive:true,force:true});});
  const packageGuid=db.prepare('SELECT ea_guid FROM t_package LIMIT 1').get().ea_guid;
  const guid='{'+require('crypto').randomUUID().toUpperCase()+'}';
  const add={type:'addElement',packageGuid,element:{ea_guid:guid,name:'Fixture',type:'Application Component'}};
  const edit=status=>({type:'updateElement',guid,patch:{status}});
  const write=(mutations,dryRun=false)=>modeler.applyModelerMutations({qeaPath:file,mutations,dryRun});
  return {file,db,dir,guid,add,edit,write};
}

test('AT-audit-01 GIVEN a clean QEA WHEN both writers commit, fail or roll back THEN retain only committed changes, including A-B-A',async t=>{
  const {file,add,edit,write}=fixture(t);
  const clean=fs.readFileSync(file);
  assert.deepEqual(audit.read(file).events,[]);
  assert.deepEqual(fs.readFileSync(file),clean);
  await write([add],true);
  await assert.rejects(write([add,{type:'invalid'}]));
  assert.equal(audit.read(file).events.length,0);
  await write([add]);
  await write([edit('Approved')]);
  agent.applyMutations(file,[edit('Proposed')],{audit:{actor:'Tester',task:'TASK-1',reason:'retire'}});
  const {events}=audit.read(file);
  assert.deepEqual(events.map(x=>x.source),['agent','modeler','modeler']);
  assert.equal(events[0].task,'TASK-1');
  assert.equal(events[0].changes[0].before.Status,'Approved');
  const {set}=audit.create(file,{title:'Roundtrip',eventIds:events.slice(0,2).map(x=>x.id)});
  audit.review(file,{id:set.id,status:'accepted',review:'OK'});
  assert.equal(audit.read(file).sets[0].status,'accepted');
});

test('AT-audit-02 GIVEN a tracked model WHEN another writer edits THEN capture external delta once before internal commit',async t=>{
  const {file,db,add,edit,write,guid}=fixture(t);
  await write([add]);
  db.prepare('UPDATE t_object SET Note=? WHERE ea_guid=?').run('other',guid);
  const pending=audit.read(file).events[0];
  assert.ok(pending.pending);
  assert.equal(pending.source,'external');
  await write([edit('Reviewed')]);
  const events=audit.read(file).events;
  assert.deepEqual(events.map(e=>e.source),['modeler','external','modeler']);
  assert.equal(events[1].changes[0].after.Note,'other');
  assert.ok(!events[0].changes[0].after.Note);
});

test('AT-audit-03 GIVEN a stored edit WHEN previewing and restoring THEN enforce local origin, optimistic conflict checks, history and canonical protection',async t=>{
  const {file,dir,db,add,edit,write,guid}=fixture(t);
  await write([add]);
  await write([edit('Reviewed')]);
  const service=createModelerService({workspaceRoot:dir,qeaPath:file,host:'127.0.0.1',port:0,settingsDir:dir});
  const {port}=await service.start();
  t.after(()=>service.stop());
  const base='http://127.0.0.1:'+port;
  const post=async (action,args={},origin=base)=>{
    const r=await fetch(base+'/api/modeler/audit',{method:'POST',headers:{origin,'X-Modeler-Open':'1','Content-Type':'application/json'},body:JSON.stringify({action,...args})});
    return {code:r.status,...await r.json()};
  };
  assert.equal((await post('capture',{},'https://invalid.example')).code,403);
  const stale=await fetch(base+'/api/modeler/mutations',{method:'POST',body:JSON.stringify({expectedRevision:'stale',mutations:[edit('Stale')]})});
  assert.equal(stale.status,409);
  const {events}=await post('list');
  const id=events[0].id;
  const {token,conflicts}=await post('preview',{id});
  assert.deepEqual(conflicts,[]);
  assert.ok(token);
  assert.notEqual((await post('restore',{id,token:'bad'})).code,200);
  assert.equal((await post('restore',{id,token})).code,200);
  assert.equal(db.prepare('SELECT Status FROM t_object WHERE ea_guid=?').get(guid).Status,'Proposed');
  const restored=(await post('list')).events[0];
  assert.equal(restored.source,'restore');
  assert.notEqual((await post('restore',{id,token})).code,200);
  db.prepare("INSERT INTO t_objectproperties(Object_ID,Property,Value) SELECT Object_ID,'schema_id','locked' FROM t_object WHERE ea_guid=?").run(guid);
  assert.ok((await post('preview',{id:restored.id})).conflicts.length);
});

test('AT-audit-04 GIVEN a projection WHEN incremental and full sync run THEN preserve history and attribute one logical transaction',t=>{
  const {file}=fixture(t);
  const lib=require('../argo/scripts/ea-qea-sync-lib');
  const graph={name:'Audit',elements:[{id:'audit-fixture',type:'Application Component',name:'Draft diagram',description:'old'}],relationships:[],views:[]};
  lib.syncGraphToQea(graph,file,{});
  const id=audit.read(file).events[0].id;
  graph.elements[0].name='Revised diagram';
  lib.fullProjection(graph,file,{verify:false});
  const {events}=audit.read(file);
  assert.equal(events.length,2);
  assert.ok(events.every(e=>e.source==='sync'));
  assert.equal(events[1].id,id);
  assert.ok(events[0].changes.some(c=>c.after?.Name==='Revised diagram'&&c.before?.Name==='Draft diagram'));
});

test('AT-audit-05 GIVEN EA LOG rows WHEN a native edit matches a snapshot change THEN import once with field values and warn on malformed archives',async t=>{
  const {file,db,guid,add,write}=fixture(t);
  await write([add]);
  const raw=Buffer.from('<LogItem><Row Number="0"><Column Name="name"><Old Value="Fixture"/><New Value="EA &amp; Human"/></Column></Row></LogItem>','utf16le');
  const header=Buffer.alloc(30);
  header.writeUInt32LE(0x04034b50);
  header.writeUInt16LE(8,8);
  header.writeUInt16LE(7,26);
  const bytes=Buffer.concat([header,Buffer.from('str.dat'),require('node:zlib').deflateRawSync(raw)]);
  const meta=Buffer.from(`<metadata><Row Number="0"><Level GUID="${guid}" Name="EA &amp; Human"/></Row><Details User="Test" DateTime="2026-01-01 00:00:00"/></metadata>`,'utf16le');
  const insert=db.prepare("INSERT INTO t_snapshot (SnapshotID,SeriesID,SnapshotName,Style,BinContent1,BinContent2) VALUES (?,'LOG','t_object','UPDATE',?,?)");
  insert.run('L1',bytes,meta);
  insert.run('L2',Buffer.from('invalid'),meta);
  db.prepare('UPDATE t_object SET Name=? WHERE ea_guid=?').run('EA & Human',guid);
  assert.equal(audit.capture(file).archived,1);
  assert.equal(audit.capture(file).archived,0);
  const {warnings,events}=audit.read(file);
  assert.ok(warnings.length);
  assert.equal(events.length,2);
  assert.equal(events.find(e=>e.source==='ea').changes[0].after.Name,'EA & Human');
});

test('AT-audit-06 GIVEN journal failure WHEN applying a model edit THEN no partial model commit',async t=>{
  const {file,db,add,edit,write,guid}=fixture(t);
  await write([add]);
  db.exec("CREATE TRIGGER reject_audit BEFORE INSERT ON ag_audit_events BEGIN SELECT RAISE(ABORT,'journal unavailable'); END");
  await assert.rejects(write([edit('Approved')]),/journal unavailable/);
  assert.equal(db.prepare('SELECT Status FROM t_object WHERE ea_guid=?').get(guid).Status,'Proposed');
  assert.equal(audit.read(file).events.length,1);
});

test('AT-audit-07 GIVEN a stale editor WHEN an Agent commits first THEN the stale submission is rejected',async t=>{
  const {file,add,edit,write}=fixture(t);
  await write([add]);
  const expectedRevision=audit.read(file).modelRevision;
  assert.ok(expectedRevision);
  agent.applyMutations(file,[edit('Approved')]);
  await assert.rejects(modeler.applyModelerMutations({qeaPath:file,mutations:[edit('Stale')],expectedRevision}),/模型已变化/);
  assert.equal(audit.read(file).events[0].source,'agent');
});

test('AT-audit-08 GIVEN an Agent task WHEN multiple commits are reviewed THEN group by task and freeze reviewed membership',t=>{
  const {file,add,edit}=fixture(t);
  const write=m=>agent.applyMutations(file,[m],{audit:{task:'Job 20',actor:'Design'}});
  const a=write(add), guid=a.results[0].element.ea_guid;
  const b=write({...edit('Ready'),guid});
  assert.ok(a.setId);
  assert.equal(a.setId,b.setId);
  audit.review(file,{id:a.setId,eventIds:[a.eventId,b.eventId],status:'accepted',review:'Ready'});
  const c=write({...edit('Done'),guid});
  assert.notEqual(c.setId,a.setId);
  assert.deepEqual(audit.read(file).sets.find(s=>s.id===a.setId).eventIds,[a.eventId,b.eventId]);
});
