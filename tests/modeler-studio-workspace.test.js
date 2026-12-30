'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { createModelerService } = require('../scripts/modeler-service');
const template = path.resolve(__dirname, '../argo/defaults/EA-model-template.qea');

async function fixture(t, init) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-workspace-'));
  const calls = [];
  const service = createModelerService({
    host: '127.0.0.1', port: 0, choose: true, workspaceRoot: dir, settingsDir: dir, environmentDir: dir,
    initializeWorkspace: async root => {
      calls.push(root);
      if (init) return init(root);
      await delay(40);
      fs.copyFileSync(template, path.join(root, 'model.qea'), fs.constants.COPYFILE_EXCL);
    },
  });
  t.after(async () => { await service.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  const origin = 'http://127.0.0.1:' + (await service.start()).port;
  const base = origin + '/api/modeler/projects/';
  async function post(action, target, headers = {}) {
    const response = await fetch(base + action, {
      method: 'POST', headers: { origin, 'X-Modeler-Open': '1', 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify({ path: target }),
    });
    return { status: response.status, body: await response.json() };
  }
  function workspace(name) {
    const root = path.join(dir, name);
    fs.mkdirSync(root);
    return root;
  }
  async function verifyProject(result, root, file) {
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(result.body.workspaceRoot, root);
    assert.equal(result.body.qeaPath, file);
    assert.ok(result.body.projectId);
    const current = await fetch(base + 'current', { headers: { 'X-Modeler-Project': result.body.projectId } });
    assert.equal(current.status, 200);
    assert.equal((await current.json()).qeaPath, file);
  }
  return { workspace, post, verifyProject, calls };
}

test('AT-studio-workspace-01 GIVEN two new projects WHEN opening concurrently THEN each initializes once and retains its own binding', async t => {
  const { workspace, post, verifyProject, calls } = await fixture(t);
  const a = workspace('模型 A'), b = workspace('B');
  const inspected = await post('inspect', a);
  assert.equal(inspected.status, 200);
  assert.equal(inspected.body.state, 'new');
  assert.deepEqual(inspected.body.files, []);
  assert.deepEqual(fs.readdirSync(a), []);
  assert.deepEqual(calls, []);
  const results = await Promise.all([a, a, b].map(root => post('initialize', root)));
  const first = results.slice(0, 2).find(r => r.status === 200);
  assert.ok(first, JSON.stringify(results));
  for (const result of results.slice(0, 2)) {
    if (result.status === 409) continue;
    await verifyProject(result, a, path.join(a, 'model.qea'));
    assert.equal(result.body.projectId, first.body.projectId);
  }
  await verifyProject(results[2], b, path.join(b, 'model.qea'));
  assert.notEqual(first.body.projectId, results[2].body.projectId);
  assert.equal((await post('inspect', b)).body.state, 'existing');
  assert.equal((await post('initialize', a)).body.projectId, first.body.projectId);
  assert.deepEqual(calls.sort(), [a, b].sort());
});

test('AT-studio-workspace-02 GIVEN existing and ambiguous drafts WHEN inspected or initialized THEN no model is overwritten or guessed', async t => {
  const { workspace, post, verifyProject, calls } = await fixture(t);
  const root = workspace('已有项目');
  const one = path.join(root, 'work.qea'), two = path.join(root, 'other.QEA');
  fs.copyFileSync(template, one);
  const bytes = fs.readFileSync(one);
  const inspected = await post('inspect', root);
  assert.equal(inspected.body.state, 'existing');
  assert.deepEqual(inspected.body.files, [one]);
  await verifyProject(await post('initialize', root), root, one);
  fs.copyFileSync(template, two);
  const multiple = await post('inspect', root);
  assert.equal(multiple.body.state, 'multiple');
  assert.deepEqual(multiple.body.files.sort(), [one, two].sort());
  const denied = await post('initialize', root);
  assert.ok([400, 409].includes(denied.status) && denied.body.error);
  await verifyProject(await post('open', one), root, one);
  assert.deepEqual(fs.readFileSync(one), bytes);
  assert.deepEqual(fs.readFileSync(two), bytes);
  assert.deepEqual(calls, []);
});

test('AT-studio-workspace-03 GIVEN untrusted requests WHEN inspecting or initializing THEN reject without executing anything', async t => {
  const { workspace, post, calls } = await fixture(t);
  const root = workspace('empty');
  for (const action of ['inspect', 'initialize']) {
    assert.equal((await post(action, root, { origin: 'http://elsewhere.invalid' })).status, 403);
    assert.equal((await post(action, root, { 'X-Modeler-Open': '0' })).status, 403);
    assert.equal((await post(action, 'not-an-absolute-path')).status, 400);
  }
  assert.deepEqual(fs.readdirSync(root), []);
  assert.deepEqual(calls, []);
});

test('AT-studio-workspace-04 GIVEN a failed initialization WHEN retrying THEN report failure, release the lock and validate the result', async t => {
  let attempts = 0;
  const { workspace, post, verifyProject } = await fixture(t, root => {
    if (++attempts === 1) throw Error('bootstrap failure');
    fs.copyFileSync(template, path.join(root, 'ok.qea'));
  });
  const root = workspace('retry');
  const failed = await post('initialize', root);
  assert.ok(failed.status >= 400 && failed.body.error);
  assert.deepEqual(fs.readdirSync(root), []);
  await verifyProject(await post('initialize', root), root, path.join(root, 'ok.qea'));
  assert.equal(attempts, 2);
});

test('AT-studio-workspace-05 GIVEN the architecture path but no QEA WHEN initializing THEN refuse to recreate partial resources', async t => {
  const { workspace, post, calls } = await fixture(t);
  const root = workspace('partial');
  // An empty temporary sentinel exercises path discovery without using any graph data.
  const kg = path.join(root, 'design', 'KG');
  fs.mkdirSync(kg, { recursive: true });
  const sentinel = path.join(kg, 'SystemArchitecture.json');
  fs.closeSync(fs.openSync(sentinel, 'wx'));
  const inspected = await post('inspect', root);
  assert.equal(inspected.body.state, 'partial');
  assert.deepEqual(inspected.body.files, []);
  const denied = await post('initialize', root);
  assert.ok([400, 409].includes(denied.status) && denied.body.error);
  assert.deepEqual(calls, []);
  assert.equal(fs.statSync(sentinel).size, 0);
});

test('AT-studio-workspace-06 GIVEN linked output directories WHEN initializing THEN never bootstrap across the boundary', async t => {
  const { workspace, post, calls } = await fixture(t);
  const external = workspace('outside');
  const dirs = ['design', 'design/KG', '.argo', '.argo/ea', '.argo/temp', '.argo/temp/qea-backups', '.argo/schema'];
  for (const [i, sub] of dirs.entries()) {
    const root = workspace('check-' + i);
    const link = path.join(root, sub);
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(external, link, process.platform === 'win32' ? 'junction' : 'dir');
    const denied = await post('initialize', root);
    assert.ok([400, 409].includes(denied.status) && denied.body.error, sub);
  }
  assert.deepEqual(calls, []);
  assert.deepEqual(fs.readdirSync(external), []);
});

// Exercise the production bootstrap boundary in an isolated Node process. Replace
// execFile before loading the service, so the real CLI and Neo4j never run.
async function bootstrapProbe() {
  const cp = require('node:child_process');
  const { promisify } = require('node:util');
  const fs = require('node:fs');
  const path = require('node:path');
  const [base, template, workspaceModule] = process.argv.slice(1);
  const output = [];
  let scenario;
  const fake = async (exe, args, options) => {
    const { cwd, env } = options;
    const file = path.join(cwd, path.basename(cwd) + '.qea');
    const report = {
      status: 'ok',
      workspaceRoot: cwd,
      neo4j: { database: scenario === 'foreign-db' ? 'other-project' : 'my-project' },
      qeaFullProjection: {
        status: scenario === 'failed' ? 'failed' : 'ok',
        qea: scenario === 'foreign-model' ? process.env.ARGO_EA_QEA : file,
      },
    };
    output.push({
      scenario, database: env.ARGO_NEO4J_DATABASE, local: env.ARGO_EA_QEA === file,
      root: env.ARGO_REPO_ROOT === cwd && args[args.indexOf('--workspace') + 1] === cwd,
    });
    fs.copyFileSync(template, file, fs.constants.COPYFILE_EXCL);
    return { stdout: '[bootstrap] fixture\n' + JSON.stringify(report) };
  };
  cp.execFile = Object.assign(() => { throw Error('Unexpected child execution'); }, { [promisify.custom]: fake });
  const { initialize } = require(workspaceModule);
  for (scenario of ['ok', 'failed', 'foreign-db', 'foreign-model']) {
    const root = path.join(base, scenario, 'My Project');
    fs.mkdirSync(root, { recursive: true });
    try {
      await initialize(root);
      output.at(-1).opened = true;
    } catch (err) {
      output.at(-1).error = err.message;
    }
    output.at(-1).mdg = fs.existsSync(path.join(root, '.argo', 'ea')) &&
      fs.readdirSync(path.join(root, '.argo', 'ea')).some(name => name.endsWith('.xml'));
  }
  process.stdout.write(JSON.stringify(output));
}

test('AT-studio-workspace-07 GIVEN inherited project settings WHEN bootstrapping THEN pin child targets and accept only a matching successful projection', t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-bootstrap-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const external = path.join(base, 'other.qea');
  fs.copyFileSync(template, external);
  const probe = require('node:child_process').spawnSync(process.execPath, [
    '-e', '(' + bootstrapProbe.toString() + ')()', base, template, require.resolve('../scripts/modeler-workspace'),
  ], {
    encoding: 'utf8', timeout: 30000,
    env: { ...process.env, ARGO_REPO_ROOT: base, ARGO_NEO4J_DATABASE: 'other-project', ARGO_EA_QEA: external },
  });
  assert.equal(probe.status, 0, probe.stderr);
  const rows = JSON.parse(probe.stdout);
  assert.deepEqual(rows.map(r => r.scenario), ['ok', 'failed', 'foreign-db', 'foreign-model']);
  for (const row of rows) {
    assert.equal(row.database, 'my-project');
    assert.ok(row.local && row.root);
    assert.equal(Boolean(row.opened), row.scenario === 'ok', JSON.stringify(row));
    assert.equal(row.mdg, row.scenario === 'ok', JSON.stringify(row));
  }
  assert.deepEqual(fs.readFileSync(external), fs.readFileSync(template));
});
