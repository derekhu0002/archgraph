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
  let killed = 0;
  cp.fork = function (...args) {
    const child = fork.apply(this, args);
    if (!args[1]?.includes('--worker')) return child;
    const send = child.send;
    child.send = function (request, ...rest) {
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

async function fixture(t, fault, live = false) {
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
  const proc = spawn(process.execPath, argv, {
    cwd: tree, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
  });
  const closed = once(proc, 'close');
  const reader = createInterface({ input: proc.stdout, crlfDelay: Infinity });
  const lines = reader[Symbol.asyncIterator]();
  let id = 0, diagnostics = '';
  proc.stderr.on('data', chunk => { diagnostics = (diagnostics + chunk).slice(-500); });
  t.after(async () => {
    proc.stdin.end();
    const force = setTimeout(() => proc.kill(), 2500);
    try { await closed; } finally { clearTimeout(force); }
    reader.close();
    fs.rmSync(temp, { recursive: true, force: true });
  });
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
  const init = await ask('initialize', {
    protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'studio-boundary-test', version: '1' },
  });
  assert.ok(init.capabilities.tools);
  send({ method: 'notifications/initialized', params: {} });
  const call = (name, args) => ask('tools/call', { name, arguments: args });
  const trace = () => fs.readFileSync(traceFile, 'utf8').split('\n').filter(Boolean).map(s => JSON.parse(s));
  return { ask, call, primary, other, foreign, tree, before, trace };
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
