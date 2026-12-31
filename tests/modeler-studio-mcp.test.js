'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { randomUUID, createHash } = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const { createInterface } = require('node:readline');
const { once } = require('node:events');
const { DatabaseSync } = require('node:sqlite');
const { revision } = require('../scripts/modeler-studio-revision');

const server = path.resolve(__dirname, '../scripts/modeler-studio-mcp.js');
const template = path.resolve(__dirname, '../argo/defaults/EA-model-template.qea');
const guid = '{' + randomUUID().toUpperCase() + '}';
const checksum = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const expectedReads = [
  'getSystemArchitecture', 'getIntentElementContext', 'getArchitectureViewContext', 'memory_search',
  'queryNeo4jGraph', 'qea_read_model', 'qea_find', 'qea_read_changes', 'qea_semantic_search',
].sort();

function createModel(file, name) {
  fs.copyFileSync(template, file);
  const db = new DatabaseSync(file);
  try {
    db.prepare("INSERT INTO t_object(Object_Type,Name,Package_ID,ea_guid,Status) SELECT 'Class',?,Package_ID,?,'Proposed' FROM t_package WHERE Parent_ID=0 LIMIT 1")
      .run(name, guid);
  } finally { db.close(); }
}

// This module is preloaded only in the disposable test bridge. Intercept
// the real worker's first request in flight; leave the parent stdio intact.
function observeWorker() {
  const cp = require('node:child_process');
  const fs = require('node:fs');
  const fork = cp.fork;
  if (process.env.STUDIO_TEST_APPROVAL) {
    const Module = require('node:module');
    const load = Module._load;
    const record = event => fs.appendFileSync(process.env.STUDIO_TEST_TRACE, JSON.stringify(event) + '\n');
    Module._load = function (id, ...rest) {
      if (id !== './modeler-write-approval') return load.call(this, id, ...rest);
      return {
        async confirm(endpoint, request) {
          record({ confirm: request, endpoint });
          if (process.env.STUDIO_TEST_FAULT === 'approval-edit') {
            const db = new (require('node:sqlite').DatabaseSync)(process.env.STUDIO_TEST_FILE);
            try { db.exec("UPDATE t_object SET Name='CHANGED' WHERE Name='PRIMARY_SENTINEL'"); }
            finally { db.close(); }
          }
          return process.env.STUDIO_TEST_FAULT !== 'deny';
        },
        async report(endpoint, status) {
          record({ report: status, endpoint });
          throw Error('report intentionally unavailable');
        },
      };
    };
  }
  let killed = 0;
  cp.fork = function (...args) {
    const child = fork.apply(this, args);
    if (!args[1]?.includes('--worker')) return child;
    const send = child.send;
    child.send = function (request, ...rest) {
      if (request.params?.name === 'qea_apply_mutations') {
        fs.appendFileSync(process.env.STUDIO_TEST_TRACE, '{"write":true}\n');
        if (['preview-change','text-failure'].includes(process.env.STUDIO_TEST_FAULT)) {
          child.prependOnceListener('message', reply => {
            const db = new (require('node:sqlite').DatabaseSync)(process.env.STUDIO_TEST_FILE);
            try { db.exec("UPDATE t_object SET Name='CONCURRENT' WHERE Name='PRIMARY_SENTINEL'"); }
            finally { db.close(); }
            if (process.env.STUDIO_TEST_FAULT === 'text-failure')
              reply.result={ content:[{type:'text',text:'{"status":"failed"}'}] };
          });
        }
        if (process.env.STUDIO_TEST_FAULT === 'write-disconnect') {
          child.kill();
          return true;
        }
      }
      const isFind = request?.method === 'tools/call' && request.params?.name === 'qea_find';
      const crash = isFind && (process.env.STUDIO_TEST_FAULT === 'always' ||
        (process.env.STUDIO_TEST_FAULT === 'once' && !killed));
      if (isFind) {
        fs.appendFileSync(process.env.STUDIO_TEST_TRACE,
          JSON.stringify({ pid: child.pid, id: request.id, crash }) + '\n');
      }
      if (isFind && process.env.STUDIO_TEST_FAULT === 'edit-in-flight' && !killed++) {
        child.prependOnceListener('message', () => {
          const db = new (require('node:sqlite').DatabaseSync)(process.env.STUDIO_TEST_FILE);
          try { db.exec("UPDATE t_object SET Name='NEW_SENTINEL' WHERE Name='PRIMARY_SENTINEL'"); }
          finally { db.close(); }
        });
      }
      if (crash) {
        killed++;
        // Do not deliver a response. Force the real exit/disconnect events.
        child.kill();
        return true;
      }
      return send.call(this, request, ...rest);
    };
    return child;
  };
}

async function fixture(t, fault, live = false, approval = false, history) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-mcp-'));
  const root = path.join(temp, 'main workspace');
  const tree = path.join(temp, 'fake worktree');
  fs.mkdirSync(root);
  fs.mkdirSync(tree);
  const primary = path.join(root, 'selected.qea');
  const other = path.join(root, 'first.qea');
  const foreign = path.join(tree, 'selected.qea');
  createModel(primary, 'PRIMARY_SENTINEL');
  createModel(other, 'OTHER_SENTINEL');
  createModel(foreign, 'FOREIGN_SENTINEL');
  const before = revision(primary);
  // Start in the execution tree with deliberately conflicting environment values.
  // Neither host graph settings nor provider credentials cross this boundary.
  const env = {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: temp, USERPROFILE: temp,
    TEMP: temp, TMP: temp, TMPDIR: temp, APPDATA: temp, LOCALAPPDATA: temp,
    ARGO_REPO_ROOT: tree, ARGO_EA_QEA: foreign, ARGO_NEO4J_DATABASE: 'unrelated',
  };
  const argv = [server, root, primary, 'fixturedb', before];
  if (live==='scoped') argv.push('--scope', JSON.stringify(require('../scripts/modeler-studio-revision').baseline(primary).guard([guid])));
  else if (live) argv.push('--live-consultation');
  if (approval) {
    fs.mkdirSync(path.join(root,'.argo'));
    fs.writeFileSync(path.join(root,'.argo','.env'),'ARGO_EA_QEA='+foreign+'\nARGO_NEO4J_DATABASE=foreign\n');
    env.STUDIO_TEST_APPROVAL = '1';
    if(typeof approval==='function') {
      const bridge=await require('../scripts/modeler-write-approval').listen({
        architecture:{workspaceRoot:root,qeaPath:primary,database:'fixturedb'},approve:approval,history,
      });
      t.after(()=>bridge.close());
      argv.push('--studio-approval',bridge.endpoint);
    } else argv.push('--studio-approval', 'a'.repeat(48));
  }
  const traceFile = path.join(temp, 'worker.jsonl');
  if (fault) {
    const preload = path.join(temp, 'observe-worker.cjs');
    fs.writeFileSync(preload, '(' + observeWorker.toString() + ')();');
    fs.writeFileSync(traceFile, '');
    env.STUDIO_TEST_TRACE = traceFile;
    env.STUDIO_TEST_FAULT = fault;
    env.STUDIO_TEST_FILE = primary;
    argv.unshift('--require', preload);
  }
  let current;
  t.after(async()=>{
    await current?.close();
    fs.rmSync(temp,{recursive:true,force:true});
  });
  async function restart(session) {
    await current?.close();
    const args=session ? [server,root,primary,'fixturedb',revision(primary),
      '--studio-session',session,'--live-consultation'] : argv;
    current=connect(args,tree,env);
    await current.ready;
    return current;
  }
  const {ask,call}=await restart();
  const trace = () => fs.readFileSync(traceFile, 'utf8').split('\n').filter(Boolean).map(s => JSON.parse(s));
  return { ask, call, primary, other, foreign, tree, before, trace, restart };
}

const writeName = 'qea_apply_mutations';
const editArgs = { mutations: [{ type:'updateElement', guid, patch:{ alias:'APPROVED_SENTINEL' } }] };
test('AT-studio-mcp-11 GIVEN Studio approval WHEN discovering and denying tools THEN publish native schemas and reject unbound requests before confirmation', async t => {
  const { ask, call, trace, primary, tree } = await fixture(t, 'deny', false, true);
  const before = checksum(primary);
  const { tools } = await ask('tools/list');
  assert.ok(tools.find(tool => tool.name === writeName).inputSchema.properties.mutations);
  for (const args of [{ workspaceRoot:tree }, { sessionWorkspaceRoot:tree }, { database:'other' },
    { architecturePath:'../other' }, { qeaPath:'foreign.qea' }, { projectId:'other' }]) {
    assert.equal((await call(writeName,{...editArgs,...args})).isError,true);
  }
  assert.equal((await call('unknown_write',{})).isError,true);
  assert.deepEqual(trace(),[]);
  for (const name of [writeName,'applySystemArchitectureMutation','validateSystemArchitecture']) {
    assert.ok(tools.some(tool => tool.name === name));
    assert.equal((await call(name,{})).isError,true);
  }
  assert.deepEqual(trace().map(event => event.confirm.name),[writeName,'applySystemArchitectureMutation','validateSystemArchitecture']);
  assert.equal(checksum(primary),before);
});

test('AT-studio-mcp-12 GIVEN approved mutation WHEN report fails THEN write once to primary QEA and allow follow-up reads', async t => {
  const { call, primary, other, foreign, trace, before } = await fixture(t, 'approve', 'scoped', true);
  const bytes = [other,foreign].map(checksum);
  const result = await call(writeName,editArgs);
  assert.ok(!result.isError,JSON.stringify(result));
  assert.notEqual(revision(primary),before);
  assert.match(JSON.stringify(await call('qea_read_model',{kind:'element',guid})),/APPROVED_SENTINEL/);
  assert.deepEqual([other,foreign].map(checksum),bytes);
  const events = trace();
  assert.equal(events.length,3);
  assert.equal(events[0].endpoint,'a'.repeat(48));
  assert.equal(events[0].confirm.name,writeName);
  assert.deepEqual(events[0].confirm.arguments.mutations,editArgs.mutations);
  assert.equal(events[1].write,true);
  assert.deepEqual(events[2].report,{name:writeName,ok:true});
  const db = new DatabaseSync(primary);
  try { db.prepare('UPDATE t_object SET Name=? WHERE ea_guid=?').run('CONFLICT',guid); }
  finally { db.close(); }
  assert.equal((await call(writeName,editArgs)).isError,true);
  assert.deepEqual(trace(),events);
});

test('AT-studio-mcp GIVEN redirected architecture directory WHEN a Studio caller tries to read or write THEN refuse before dispatch', async t => {
  const {call,primary,tree,trace}=await fixture(t,'approve',false,true);
  fs.symlinkSync(tree,path.join(path.dirname(primary),'design'),process.platform==='win32'?'junction':'dir');
  assert.equal((await call('qea_read_model',{kind:'element',guid})).isError,true);
  assert.equal((await call(writeName,editArgs)).isError,true);
  assert.deepEqual(trace(),[]);
});

for (const fault of ['preview-change','text-failure']) {
  test('AT-studio-mcp GIVEN '+fault+' WHEN the QEA changes concurrently THEN do not absorb unrelated changes', async t => {
    const {call,trace}=await fixture(t,fault,false,true);
    const preview=fault==='preview-change';
    await call(writeName,{...editArgs,dryRun:preview});
    assert.deepEqual(trace().at(-1).report,{name:writeName,ok:preview});
    assert.equal((await call('qea_read_model',{kind:'element',guid})).isError,true);
  });
}

for (const fault of ['approval-edit','write-disconnect']) {
  test('AT-studio-mcp GIVEN '+fault+' WHEN approving a write THEN fail without replay', async t => {
    const { call,trace } = await fixture(t,fault,true,true);
    const result = await call(writeName,editArgs);
    assert.equal(result.isError,true);
    assert.equal(trace().filter(e=>e.confirm).length,1);
    assert.equal(trace().filter(e=>e.write).length,fault==='approval-edit'?0:1);
    assert.ok(!trace().some(e=>e.report?.ok));
  });
}

test('AT-studio-mcp-01 GIVEN a bound model WHEN requesting tools and mutations THEN expose only reads and reject writes without changing any QEA', async t => {
  const { ask, call, primary, other, foreign } = await fixture(t);
  const files = [primary, other, foreign];
  const before = files.map(checksum);
  const { tools } = await ask('tools/list');
  assert.deepEqual(tools.map(tool => tool.name).sort(), expectedReads);
  for (const tool of tools) {
    for (const key of ['projectId', 'workspaceRoot', 'architecturePath']) {
      assert.ok(!Object.hasOwn(tool.inputSchema.properties, key), tool.name + '.' + key);
    }
  }
  const edit = { type: 'updateElement', guid, patch: { name: 'PRIMARY_SENTINEL edited' } };
  for (const name of ['qea_apply_mutations', 'applySystemArchitectureMutation', 'updateArchitectureElement']) {
    const reply = await call(name, { mutations: [edit] });
    assert.equal(reply.isError, true, name);
  }
  assert.deepEqual(files.map(checksum), before);
});

test('AT-studio-mcp-02 GIVEN another worktree and several models WHEN reading THEN honor only the selected primary QEA and reject workspace overrides', async t => {
  const { call, tree, foreign } = await fixture(t);
  const find = await call('qea_find', { query: 'SENTINEL' });
  assert.ok(!find.isError, JSON.stringify(find));
  assert.match(JSON.stringify(find.content), /PRIMARY_SENTINEL/);
  assert.doesNotMatch(JSON.stringify(find.content), /OTHER_SENTINEL|FOREIGN_SENTINEL/);
  const read = await call('qea_read_model', { kind: 'element', guid });
  assert.ok(!read.isError, JSON.stringify(read));
  assert.match(JSON.stringify(read.content), /PRIMARY_SENTINEL/);
  for (const override of [{ workspaceRoot: tree }, { qeaPath: foreign }, { projectId: 'other' },
    { database: 'other' }, { architecturePath: path.join(tree, 'other.json') }]) {
    const rejected = await call('qea_find', { query: 'SENTINEL', ...override });
    assert.equal(rejected.isError, true, Object.keys(override)[0]);
    assert.doesNotMatch(JSON.stringify(rejected), /FOREIGN_SENTINEL/);
  }
});

test('AT-studio-mcp-03 GIVEN an active session WHEN the primary QEA changes THEN refuse subsequent reads without exposing stale or new model data', async t => {
  const { call, primary, before } = await fixture(t);
  const args = { kind: 'element', guid };
  const first = await call('qea_read_model', args);
  assert.match(JSON.stringify(first.content), /PRIMARY_SENTINEL/);
  const db = new DatabaseSync(primary);
  try { db.prepare('UPDATE t_object SET Name=? WHERE ea_guid=?').run('CHANGED_SENTINEL', guid); }
  finally { db.close(); }
  assert.notEqual(revision(primary), before);
  for (const [name, params] of [['qea_read_model', args], ['qea_find', { query: 'SENTINEL' }]]) {
    const reply = await call(name, params);
    assert.equal(reply.isError, true);
    assert.doesNotMatch(JSON.stringify(reply), /PRIMARY_SENTINEL|CHANGED_SENTINEL/);
  }
});

test('AT-studio-mcp-08 GIVEN live consultation WHEN QEA changes THEN read latest, notify once and keep source and write restrictions', async t => {
  const { call, primary } = await fixture(t, null, true);
  const args = { kind:'element', guid };
  assert.match(JSON.stringify(await call('qea_read_model',args)), /PRIMARY_SENTINEL/);
  for (const name of ['CHANGED_SENTINEL','UPDATED_SENTINEL']) {
    const db = new DatabaseSync(primary);
    try { db.prepare('UPDATE t_object SET Name=? WHERE ea_guid=?').run(name,guid); }
    finally { db.close(); }
    const reply = await call('qea_read_model',args);
    assert.ok(!reply.isError);
    assert.match(JSON.stringify(reply.content),new RegExp(name));
    assert.match(JSON.stringify(reply.content),/模型版本已变化/);
    assert.doesNotMatch(JSON.stringify(await call('qea_read_model',args)),/模型版本已变化/);
    assert.equal((await call('qea_read_model',{...args,qeaPath:'other.qea'})).isError,true);
    assert.equal((await call('qea_apply_mutations',{})).isError,true);
  }
});

test('AT-studio-mcp-09 GIVEN a live read WHEN the model changes before delivery THEN discard the outdated reply and retry', async t => {
  const { call, trace } = await fixture(t, 'edit-in-flight', true);
  const result = await call('qea_find', { query:'SENTINEL' });
  assert.equal(trace().length, 2);
  assert.match(JSON.stringify(result.content), /NEW_SENTINEL/);
  assert.doesNotMatch(JSON.stringify(result.content), /PRIMARY_SENTINEL/);
  assert.match(JSON.stringify(result.content), /模型版本已变化/);
});

test('AT-studio-mcp-10 GIVEN a scoped task WHEN unrelated then related edits occur THEN allow only the former', async t=>{
  const {call,primary}=await fixture(t,null,'scoped');
  const db=new DatabaseSync(primary);
  try {
    db.exec("INSERT INTO t_object(Package_ID,Object_Type,Name,ea_guid) VALUES(2,'Class','Other','{OTHER}')");
    assert.match(JSON.stringify(await call('qea_read_model',{kind:'element',guid})),/PRIMARY_SENTINEL/);
    db.prepare('UPDATE t_object SET Name=? WHERE ea_guid=?').run('Conflict',guid);
    assert.equal((await call('qea_read_model',{kind:'element',guid})).isError,true);
  } finally {db.close();}
});

test('AT-studio-mcp-04 GIVEN a worker lost once WHEN reading THEN transparently retry on a new worker and retain the original model binding', async t => {
  const { call, trace, primary, tree } = await fixture(t, 'once');
  const bytes = checksum(primary);
  const result = await call('qea_find', { query: 'SENTINEL' });
  assert.ok(!result.isError, JSON.stringify(result));
  assert.match(JSON.stringify(result.content), /PRIMARY_SENTINEL/);
  assert.doesNotMatch(JSON.stringify(result.content), /FOREIGN_SENTINEL|OTHER_SENTINEL/);
  const attempts = trace();
  assert.deepEqual(attempts.map(a => a.crash), [true, false]);
  assert.notEqual(attempts[0].pid, attempts[1].pid);
  const denied = await call('qea_read_model', { kind: 'element', guid, workspaceRoot: tree });
  assert.equal(denied.isError, true);
  assert.equal(checksum(primary), bytes);
});

test('AT-studio-mcp-05 GIVEN persistently crashing workers WHEN reading THEN stop after three attempts, explain failure and keep stdio usable', async t => {
  const { call, trace } = await fixture(t, 'always');
  const result = await call('qea_find', { query: 'SENTINEL' });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /连接|重试|服务|中断|断开|崩溃|worker|reconnect|retry|unavailable/i);
  assert.doesNotMatch(result.content[0].text, /PRIMARY_SENTINEL|FOREIGN_SENTINEL/);
  const attempts = trace();
  assert.deepEqual(attempts.map(a => a.crash), [true, true, true]);
  assert.equal(new Set(attempts.map(a => a.pid)).size, 3);
  const next = await call('qea_read_model', { kind: 'element', guid });
  assert.match(JSON.stringify(next.content), /PRIMARY_SENTINEL/);
});

test('AT-studio-mcp-06 GIVEN an invalid tool argument WHEN the application returns an error THEN do not replay it or restart the worker', async t => {
  const { call, trace } = await fixture(t, 'observe');
  const rejected = await call('qea_find', { query: ' ' });
  assert.equal(rejected.isError, true);
  assert.equal(trace().length, 1);
  const result = await call('qea_find', { query: 'SENTINEL' });
  assert.match(JSON.stringify(result.content), /PRIMARY_SENTINEL/);
  const attempts = trace();
  assert.equal(attempts.length, 2);
  assert.equal(attempts[0].pid, attempts[1].pid);
});

test('AT-studio-mcp-07 GIVEN several complete requests followed by stdin EOF WHEN the client waits for stdout THEN drain buffered requests before shutting down', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-mcp-eof-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'primary.qea');
  createModel(file, 'PRIMARY_SENTINEL');
  const requests = [
    { id: 1, method: 'initialize', params: {
      protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'studio-eof-test', version: '1' },
    } },
    { method: 'notifications/initialized', params: {} },
    { id: 2, method: 'tools/list', params: {} },
    { id: 3, method: 'tools/call', params: { name: 'qea_find', arguments: { query: 'SENTINEL' } } },
  ];
  const result = spawnSync(process.execPath, [server, root, file, 'fixturedb', revision(file)], {
    cwd: root, encoding: 'utf8', windowsHide: true, timeout: 15000, maxBuffer: 4 * 1024 * 1024,
    env: {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: root, USERPROFILE: root,
      TEMP: root, TMP: root, TMPDIR: root, APPDATA: root, LOCALAPPDATA: root,
    },
    input: requests.map(request => JSON.stringify({ jsonrpc: '2.0', ...request })).join('\n') + '\n',
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  const replies = result.stdout.trim().split(/\r?\n/).map(line => JSON.parse(line));
  assert.deepEqual(replies.map(r => r.id), [1, 2, 3]);
  for (const reply of replies) assert.ok(!reply.error && !reply.result?.isError, JSON.stringify(reply).slice(0, 300));
  assert.ok(replies[0].result.capabilities.tools);
  assert.deepEqual(replies[1].result.tools.map(tool => tool.name).sort(), expectedReads);
  assert.match(JSON.stringify(replies[2].result.content), /PRIMARY_SENTINEL/);
});

test('AT-studio-mcp-live GIVEN the real approval channel and native worker WHEN declining then approving THEN only the bound draft changes and it can be read back',async t=>{
  const requests=[];
  const {call,primary,other,foreign,before}=await fixture(t,null,'scoped',async p=>{
    requests.push(p);
    return {optionId:requests.length===1?'deny':'approve-once'};
  });
  const originals=[other,foreign].map(checksum);
  assert.equal((await call(writeName,editArgs)).isError,true);
  assert.equal(revision(primary),before);
  const reply=await call(writeName,editArgs);
  assert.ok(!reply.isError,JSON.stringify(reply));
  assert.equal(requests.length,2);
  assert.ok(requests[1].detail.includes(primary));
  assert.match(JSON.stringify(await call('qea_read_model',{kind:'element',guid})),/APPROVED_SENTINEL/);
  assert.deepEqual([other,foreign].map(checksum),originals);
});

function connect(argv,tree,env) {
  const proc = spawn(process.execPath, argv, {
    cwd: tree, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
  });
  const closed = once(proc, 'close');
  const reader = createInterface({ input: proc.stdout, crlfDelay: Infinity });
  const lines = reader[Symbol.asyncIterator]();
  let id = 0, diagnostics = '';
  proc.stderr.on('data', chunk => { diagnostics = (diagnostics + chunk).slice(-500); });
  async function close() {
    proc.stdin.end();
    const force = setTimeout(() => proc.kill(), 2500);
    try { await closed; } finally { clearTimeout(force); }
    reader.close();
  }
  function send(body) { proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...body }) + '\n'); }
  async function ask(method, params = {}) {
    const n = ++id;
    send({ method, params, id: n });
    let timer;
    try {
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error('No stdio reply for ' + method + ': ' + diagnostics)), 12000);
      });
      while (true) {
        const line = await Promise.race([lines.next(), timeout]);
        assert.ok(!line.done, 'MCP exited before replying to ' + method + ': ' + diagnostics);
        const message = JSON.parse(line.value);
        if (message.id === undefined) continue;
        assert.equal(message.jsonrpc, '2.0');
        assert.equal(message.id, n);
        assert.equal(message.error, undefined, JSON.stringify(message.error));
        return message.result;
      }
    } finally { clearTimeout(timer); }
  }
  const ready = ask('initialize', {
    protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'studio-boundary-test', version: '1' },
  }).then(init=>{
    assert.ok(init.capabilities.tools);
    send({ method: 'notifications/initialized', params: {} });
  });
  const call = (name, args) => ask('tools/call', { name, arguments: args });
  return {ask,call,ready,close};
}

test('AT-Studio-snapshot GIVEN one draft WHEN a new MCP process resumes a Studio conversation THEN only that conversation can recover the delta',async t=>{
  const {restart,primary}=await fixture(t,null,true);
  const first=await restart('alpha');
  const read=await first.call('qea_read_model',{kind:'element',guid,sessionId:'host-one'});
  const since=JSON.parse(read.content[0].text).draftRevision;
  assert.ok(since);
  const db=new DatabaseSync(primary);
  try { db.prepare('UPDATE t_object SET Name=? WHERE ea_guid=?').run('UPDATED',guid); }
  finally { db.close(); }
  const other=await restart('beta');
  const delta=async (client,sessionId)=>JSON.parse((await client.call('qea_read_changes',{since,sessionId})).content[0].text);
  assert.equal((await delta(other,'host-one')).baselineKnown,false);
  const result=await delta(await restart('alpha'),'host-two');
  assert.equal(result.baselineSource,'session-sidecar');
  assert.ok(result.changes.updated.some(item=>item.ea_guid===guid));
});

test('AT-Studio-history-bridge GIVEN a bound engine WHEN reading history THEN require each consent and never forward to the worker',async t=>{
  const approvals=[],calls=[];
  const {ask,call,primary}=await fixture(t,null,true,async p=>{
    approvals.push(p);
    return {optionId:approvals.length===2?'approve-once':'deny'};
  },(name,args)=>{
    calls.push({name,args});
    return {sessions:['中文'.repeat(40000)]};
  });
  const before=checksum(primary);
  const names=(await ask('tools/list')).tools.map(t=>t.name);
  for(const name of ['studio_get_element_history','studio_get_session','studio_search_history'])
    assert.ok(names.includes(name));
  const tool='studio_get_element_history';
  assert.equal((await call(tool,{guid,projectId:'foreign'})).isError,true);
  assert.equal(approvals.length,0);
  assert.equal((await call(tool,{guid})).isError,true);
  assert.equal(calls.length,0);
  const result=await call(tool,{guid});
  assert.equal(JSON.parse(result.content[0].text).sessions[0].length,80000);
  assert.equal((await call(tool,{guid})).isError,true);
  assert.deepEqual(calls,[{name:tool,args:{guid}}]);
  assert.equal(approvals.length,3);
  assert.ok(approvals.every(p=>p.studioHistory&&p.detail.includes(guid)));
  assert.equal(checksum(primary),before);
});
