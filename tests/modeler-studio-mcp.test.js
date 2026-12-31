'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { randomUUID, createHash } = require('node:crypto');
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const { once } = require('node:events');
const { DatabaseSync } = require('node:sqlite');
const { revision } = require('../argo/scripts/qea-audit');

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

async function fixture(t) {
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
  const proc = spawn(process.execPath, [server, root, primary, 'fixturedb', before], {
    cwd: tree, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
  });
  const closed = once(proc, 'close');
  const reader = createInterface({ input: proc.stdout, crlfDelay: Infinity });
  const lines = reader[Symbol.asyncIterator]();
  let id = 0, diagnostics = '';
  proc.stderr.on('data', chunk => { diagnostics = (diagnostics + chunk).slice(-500); });
  t.after(async () => {
    proc.stdin.end();
    if (proc.exitCode === null) proc.kill();
    await closed;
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
  return { ask, call, primary, other, foreign, tree, before };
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
