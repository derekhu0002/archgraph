'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { DatabaseSync } = require('node:sqlite');
const { callTool, TOOLS } = require('../argo/scripts/systemarchitecture-mcp-server');
const { authorizeWorkspaceWrite } = require('../argo/scripts/workspace-write-guard');

function fixture(t) {
  const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-mcp-'));
  t.after(() => fs.rmSync(workspaceRoot, { recursive:true, force:true }));
  const file = path.join(workspaceRoot, 'sample.qea');
  fs.copyFileSync(path.join(__dirname, '../argo/defaults/EA-model-template.qea'), file);
  const db = new DatabaseSync(file, { readOnly:true });
  const packageGuid = db.prepare('SELECT ea_guid FROM t_package WHERE Parent_ID=0 LIMIT 1').get().ea_guid;
  db.close();
  const read = audit => callTool('qea_read_changes', { workspaceRoot, audit });
  const write = (mutation, args) => callTool('qea_apply_mutations', { workspaceRoot, mutations:[mutation], ...args });
  const add = { type:'addElement', packageGuid, element:{ name:'Example', type:'Business Object', status:'Proposed' } };
  return { read, write, workspaceRoot, file, add };
}

test('AT-qea-audit-mcp-01 GIVEN a draft WHEN its status changes twice and returns to baseline THEN the journal keeps both edits, actor metadata and pages independently of semantic delta', async t => {
  const { read, write, workspaceRoot, file, add } = fixture(t);
  const audit = { actor:'Example agent', task:'ticket-42', reason:'Recheck status' };
  const base = await write(add, { audit });
  const guid = base.results[0].element.ea_guid;
  assert.ok(base.eventId);
  for (const status of ['Approved','Proposed']) {
    await write({ type:'updateElement', guid, patch:{status} }, {audit});
  }
  await write({ type:'updateElement', guid, patch:{status:'Ignored'} }, {audit,dryRun:true});
  const bytes = fs.readFileSync(file);
  const delta = await callTool('qea_read_changes',{workspaceRoot,since:base.draftRevision});
  assert.equal(delta.unchanged,true);
  const args = { source:'agent', task:audit.task, guid:guid.toLowerCase(), limit:2 };
  const one = await read(args);
  assert.equal(one.total,3);
  assert.equal(one.truncated,true);
  assert.equal(one.nextOffset,2);
  assert.equal(one.events[0].actor,audit.actor);
  assert.equal(one.events[0].reason,audit.reason);
  assert.deepEqual(one.events.map(e=>e.changes[0].after.Status),['Proposed','Approved']);
  const two = await read({...args,offset:one.nextOffset});
  assert.equal(two.truncated,false);
  assert.equal(two.events[0].changes[0].op,'add');
  assert.equal(two.events[0].id,base.eventId);
  const range = await read({fromEventId:two.events[0].id,toEventId:one.events[0].id});
  assert.deepEqual(range.events.map(e=>e.id),one.events.map(e=>e.id));
  assert.equal((await read({guid:'missing'})).total,0);
  assert.equal((await read({eventId:one.events[0].id})).total,1);
  assert.deepEqual(fs.readFileSync(file),bytes,'reading audit data must not write the model');
});

test('AT-qea-audit-mcp-02 GIVEN events WHEN creating and reviewing a set THEN scoped audit results persist and write gates still apply', async t => {
  const { read, write, workspaceRoot, add } = fixture(t);
  await write(add);
  const eventIds = (await read({source:'agent'})).events.map(e=>e.id);
  const create = { type:'createChangeSet', title:'Example set', eventIds, reason:'Example review' };
  const tool = 'qea_apply_mutations';
  const args = {workspaceRoot,mutations:[create]};
  assert.equal(authorizeWorkspaceWrite({tool,args,homeRoot:os.tmpdir()}).allowed,false);
  assert.ok(TOOLS.find(t=>t.name===tool).inputSchema.properties.audit);
  assert.ok(TOOLS.find(t=>t.name==='qea_read_changes').inputSchema.properties.audit);
  await assert.rejects(write(create,{dryRun:true}),/dryRun/);
  await assert.rejects(write(create,{mutations:[add,create]}),/alone/);
  await assert.rejects(write(add,{audit:{source:'modeler'}}),/source/);
  await assert.rejects(write(add,{audit:{reason:'x'.repeat(2001)}}),/reason/);
  await assert.rejects(read({limit:0}),/limit/);
  assert.equal((await read({mode:'sets'})).total,0);
  const { set } = await write(create);
  assert.equal((await read({mode:'sets'})).sets[0].title, create.title);
  const review = { type:'reviewChangeSet', id:set.id, status:'changes_requested', review:'Please check' };
  await assert.rejects(write(review,{dryRun:true}),/dryRun/);
  await write(review);
  const details = await read({setId:set.id});
  assert.equal(details.set.status,review.status);
  assert.equal(details.set.review,review.review);
  assert.equal(details.set.reviews.at(-1).source,'agent');
  assert.deepEqual(details.events.map(e=>e.id),eventIds);
  await assert.rejects(read({setId:'unknown'}),/set/i);
});

test('AT-qea-audit-mcp-03 GIVEN a changed diagram occurrence WHEN reading a journal THEN presentation edits require explicit opt-in', async t => {
  const { read, write, add, file } = fixture(t);
  const created = await write({ type:'addDiagram', packageGuid:add.packageGuid, diagram:{name:'Audit test'} });
  const diagramGuid = created.results[0].diagram.ea_guid;
  const guid = (await write({...add,diagramGuid})).results[0].element.ea_guid;
  const {applyModelerMutations} = require('../scripts/modeler-qea');
  const workspace = await read({guid});
  assert.ok(workspace.total);
  assert.doesNotMatch(JSON.stringify(workspace.events), /"RectLeft"/i);
  await applyModelerMutations({qeaPath:file, workspaceRoot:path.dirname(file), mutations:[
    {type:'setElementGeometry', diagramGuid, guid, geometry:{left:25,top:-100,right:165,bottom:-170}}
  ]});
  assert.equal((await read({guid, source:'modeler'})).total,0);
  const full = await read({guid, source:'modeler', includePresentation:true});
  assert.ok(full.events.some(e=>e.changes.some(c=>c.category==='layout')));
});
