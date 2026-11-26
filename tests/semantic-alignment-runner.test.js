'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test } = require('node:test');
const assert = require('node:assert/strict');

const {
  isSemanticReady,
  isProjectInitialized,
  readinessRecordPath,
  runSemanticAlignment,
} = require('../argo/scripts/graph-rag/semanticAlignmentRunner.js');
const {
  withAlignmentLock,
  alignmentLockPath,
} = require('../argo/scripts/graph-rag/semanticAlignmentLock.js');

const ROOT = path.resolve(__dirname, '..');

// AT-align-01: the preheat decision is driven by the durable readiness record —
// missing/Stale = needs rebuild, Aligned+verified = no-op.
test('AT-align-01: isSemanticReady reflects the durable readiness record', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'argo-align-'));
  try {
    assert.equal(isSemanticReady(dir), false, 'missing record must mean not ready');
    const record = readinessRecordPath(dir);
    fs.mkdirSync(path.dirname(record), { recursive: true });
    fs.writeFileSync(record, JSON.stringify({ state: 'Aligned', verified: true }), 'utf8');
    assert.equal(isSemanticReady(dir), true, 'Aligned+verified must be ready');
    fs.writeFileSync(record, JSON.stringify({ state: 'Stale', verified: true }), 'utf8');
    assert.equal(isSemanticReady(dir), false, 'Stale must not be ready');
    fs.writeFileSync(record, JSON.stringify({ state: 'Aligned', verified: false }), 'utf8');
    assert.equal(isSemanticReady(dir), false, 'unverified must not be ready');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// AT-align-02: the alignment must run ASYNC (never spawnSync, which freezes the
// whole MCP event loop), the query path must delegate to the runner, and the
// server must preheat it in the background at startup.
test('AT-align-02: alignment is async + de-duplicated and preheated at startup', () => {
  const runner = fs.readFileSync(path.join(ROOT, 'argo/scripts/graph-rag/semanticAlignmentRunner.js'), 'utf8');
  assert.match(runner, /spawn\(process\.execPath/, 'must use async child_process.spawn');
  assert.doesNotMatch(runner, /spawnSync\(/, 'must NOT use spawnSync (would freeze the MCP)');
  assert.match(runner, /if \(inFlight\)/, 'concurrent rebuilds must be de-duplicated');

  const retrieval = fs.readFileSync(path.join(ROOT, 'argo/scripts/graph-rag/defaultSemanticRetrieval.js'), 'utf8');
  assert.match(retrieval, /runSemanticAlignment\(getWorkspaceRoot\(\)\)/, 'query path must delegate to the runner');
  assert.doesNotMatch(retrieval, /spawnSync\(process\.execPath, \[scriptPath\]/, 'query path must not spawnSync');

  const server = fs.readFileSync(path.join(ROOT, 'argo/scripts/argo-mcp-server.js'), 'utf8');
  assert.match(server, /preheatSemanticAlignment\(process\.env\.ARGO_REPO_ROOT\)/, 'server must preheat at startup');
});

// AT-align-03: the startup preheat must NEVER bootstrap a brand-new project --
// only reconcile an already-initialized workspace whose readiness went stale.
test('AT-align-03: preheat never bootstraps a brand-new project', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'argo-align-'));
  try {
    assert.equal(isProjectInitialized(dir), false, 'no canonical graph -> not initialized');
    fs.mkdirSync(path.join(dir, 'design', 'KG'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'design', 'KG', 'SystemArchitecture.json'), '{}');
    assert.equal(isProjectInitialized(dir), true, 'canonical graph present -> initialized');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  const runner = fs.readFileSync(path.join(ROOT, 'argo/scripts/graph-rag/semanticAlignmentRunner.js'), 'utf8');
  assert.match(runner, /!isProjectInitialized\(repositoryRoot\)/, 'preheat must guard on project initialization');
  assert.match(runner, /!hasReadinessRecord\(repositoryRoot\)/, 'preheat must only reconcile a previously-initialized workspace');
  assert.match(runner, /runSemanticAlignment\(repositoryRoot, \{ unref: true \}\)/, 'preheat child must be unref-ed so it never blocks process exit');
});

// AT-align-04: the heavy alignment is serialized by a cross-process lock (preheat
// vs query vs explicit argo init cannot rebuild concurrently), and a stale lock
// (crashed holder) is stolen.
test('AT-align-04: alignment lock serializes runs and steals stale locks', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'argo-lock-'));
  try {
    const order = [];
    await Promise.all([
      withAlignmentLock(dir, async () => { order.push('a-start'); await new Promise(r => setTimeout(r, 250)); order.push('a-end'); }),
      withAlignmentLock(dir, async () => { order.push('b'); }),
    ]);
    assert.deepEqual(order, ['a-start', 'a-end', 'b'], 'second acquisition must wait for the first to release');

    const lock = alignmentLockPath(dir);
    fs.writeFileSync(lock, 'stale');
    const old = Date.now() - 20 * 60 * 1000;
    fs.utimesSync(lock, new Date(old), new Date(old));
    const stolen = await withAlignmentLock(dir, async () => 'ok', { waitMs: 2000, staleMs: 60 * 1000 });
    assert.equal(stolen, 'ok', 'a stale lock must be stolen');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  const harness = fs.readFileSync(path.join(ROOT, 'argo/scripts/ensureArgoHarnessEnvironment.js'), 'utf8');
  assert.match(harness, /withAlignmentLock\(workspaceRoot/, 'buildHarnessReport must serialize on the lock');
});

// AT-align-05: the harness self-check spawn must be bounded and must not let the
// child re-enter the preheat (the re-entrant deadlock that hung while holding the
// alignment lock), and the runner child itself must be bounded.
test('AT-align-05: the MCP self-check is bounded and disables re-entrant preheat', () => {
  const harness = fs.readFileSync(path.join(ROOT, 'argo/scripts/ensureArgoHarnessEnvironment.js'), 'utf8');
  assert.match(harness, /spawnSync\(process\.execPath, \[serverPath\]/, 'self-check still spawns the server');
  assert.match(harness, /timeout:\s*\d+/, 'self-check spawnSync must carry a hard timeout (no unbounded wait while holding the lock)');
  assert.match(harness, /ARGO_DISABLE_SEMANTIC_PREHEAT/, 'self-check child must disable its background preheat (breaks the re-entrant deadlock)');

  const runner = fs.readFileSync(path.join(ROOT, 'argo/scripts/graph-rag/semanticAlignmentRunner.js'), 'utf8');
  assert.match(runner, /ARGO_DISABLE_SEMANTIC_PREHEAT/, 'preheat must honor the disable flag');
  assert.match(runner, /ARGO_SEMANTIC_ALIGNMENT_TIMEOUT_MS|timeoutMs/, 'runner must bound the alignment child');
  assert.match(runner, /kill\('SIGKILL'\)/, 'a hung alignment child must be killed so the lock is released');
});

// AT-align-06: with the alignment lock held, the one-shot MCP self-check (preheat
// disabled) returns initialize/tools-list/ping promptly instead of hanging forever
// and blocking every other semantic call with -32001.
test('AT-align-06: the MCP self-check does not hang while the alignment lock is held', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'argo-align-'));
  try {
    fs.mkdirSync(path.join(dir, 'design', 'KG'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'design', 'KG', 'SystemArchitecture.json'), '{}');
    const record = readinessRecordPath(dir);
    fs.mkdirSync(path.dirname(record), { recursive: true });
    // Stale readiness WOULD trigger a preheat on startup if it were not disabled.
    fs.writeFileSync(record, JSON.stringify({ state: 'Stale', verified: false }), 'utf8');

    const serverPath = path.join(ROOT, 'argo', 'scripts', 'argo-mcp-server.js');
    const input = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'at', version: '1' } } },
      { jsonrpc: '2.0', method: 'notifications/initialized', params: {} },
      { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
      { jsonrpc: '2.0', id: 3, method: 'ping', params: {} },
    ].map((entry) => JSON.stringify(entry)).join('\n') + '\n';

    const outcome = await withAlignmentLock(dir, async () => spawnSync(process.execPath, [serverPath], {
      cwd: dir,
      input,
      encoding: 'utf8',
      timeout: 12000,
      env: { ...process.env, ARGO_REPO_ROOT: dir, ARGO_DISABLE_SEMANTIC_PREHEAT: '1', ARGO_MCP_SEMANTIC_DEDUP: '0', ARGO_VALIDATION_EXTENSIONS: '' },
    }));

    assert.equal(outcome.error, undefined, `self-check must not hang; error=${outcome.error && outcome.error.code}`);
    assert.equal(outcome.status, 0, `server must exit 0; stderr=${String(outcome.stderr || '').slice(0, 300)}`);
    assert.match(String(outcome.stdout || ''), /"id":3/, 'ping response must be present');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// AT-align-07: a hung alignment child is bounded by a timeout (SIGKILL) and the
// runner resets so the next alignment can run — it never stays stuck holding the
// in-flight promise / lock.
test('AT-align-07: a hung alignment child is bounded by a timeout and can be retried', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'argo-align-'));
  try {
    const hang = path.join(dir, 'hang.js');
    fs.writeFileSync(hang, 'setInterval(() => {}, 1000);', 'utf8');

    const startedAt = Date.now();
    await assert.rejects(
      runSemanticAlignment(dir, { scriptPath: hang, timeoutMs: 800 }),
      (error) => Boolean(error) && error.category === 'SEMANTIC_AUTO_ALIGNMENT_FAILED',
    );
    const elapsed = Date.now() - startedAt;
    assert.ok(elapsed < 6000, `hung child must be killed promptly, took ${elapsed}ms`);

    const quick = path.join(dir, 'quick.js');
    fs.writeFileSync(quick, 'process.exit(0);', 'utf8');
    const ok = await runSemanticAlignment(dir, { scriptPath: quick, timeoutMs: 5000 });
    assert.equal(ok.status, 'aligned', 'runner must reset after a timeout and succeed on the next run');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
