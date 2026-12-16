'use strict';

// Functional acceptance tests for the Cursor global MCP workspace hook
// (`argo/scripts/cursor-argo-workspace-hook.js`).
//
// Why this exists: Cursor's `agent-host-daemon` spawns user-level MCP servers
// (`~/.cursor/mcp.json`, exposed as `user-argo`) once in a shared machine-wide
// `CatalogRootMcpLease` whose cwd is `daemon-cwd`, without expanding
// `${workspaceFolder}` and without implementing MCP `roots/list`. Meanwhile,
// Cursor's `McpToolExecutorWithHooks` runs `preToolUse` hooks per tool call with
// the calling conversation's `workspace_roots` and merges `updated_input` onto
// the MCP arguments before dispatch.
//
// Route 1 pairs:
//   1. `mcpServers.argo.env.ARGO_WORKSPACE_ROOT_TRUSTED = "1"` in `~/.cursor/mcp.json`
//   2. `hooks.preToolUse` (`matcher: "^MCP:"`, `failClosed: true`) running
//      `cursor-argo-workspace-hook.js` in `~/.cursor/hooks.json`
//
// External-view contract verified below (real hook process + real MCP server):
//   - Omitted `workspaceRoot`: hook injects both `workspaceRoot` and
//     `sessionWorkspaceRoot` from the Cursor session's workspace, so both reads
//     and writes resolve the active project instead of `daemon-cwd`.
//   - Explicit `workspaceRoot`: hook preserves `workspaceRoot` (keeping local
//     cross-project reads working) while overwriting `sessionWorkspaceRoot` with
//     the active Cursor session's workspace (so cross-project writes fail closed
//     with `WORKSPACE_WRITE_DENIED`).
//   - Model-forged `sessionWorkspaceRoot`: unconditionally overwritten by the
//     hook, including when no workspace folder is open (`""` -> untrusted).
//   - Multi-root & server scoping: prefers the root carrying an ArchGraph bundle
//     marker (`design/KG/SystemArchitecture.json` or `.argo/schema`), handles
//     `file://` URIs, and leaves non-`argo` MCP servers untouched.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { spawnSync } = require('node:child_process');
const { test } = require('node:test');
const assert = require('node:assert/strict');

const ROOT = path.resolve(__dirname, '..');
const HOOK_SCRIPT = path.join(ROOT, 'argo', 'scripts', 'cursor-argo-workspace-hook.js');
const REPO_GRAPH = path.join(ROOT, 'design', 'KG', 'SystemArchitecture.json');
const DEFAULT_GRAPH = path.join(ROOT, 'argo', 'defaults', 'design', 'KG', 'SystemArchitecture.json');
const STABLE_ELEMENT = 'overseer-vision-001';

function makeDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// Materialize a real global `~/.argo` installation (outside any repo carrying
// `design/KG/SystemArchitecture.json`) so `getWorkspaceRoot()` falls through to
// `process.cwd()` (`daemon-cwd`), faithfully reproducing Cursor's `agent-host-daemon`.
function copyGlobalArgoInstallation(hostHomeDir) {
  const targetArgo = path.join(hostHomeDir, '.argo');
  fs.mkdirSync(path.join(targetArgo, 'scripts'), { recursive: true });
  fs.cpSync(path.join(ROOT, 'argo', 'scripts'), path.join(targetArgo, 'scripts'), { recursive: true });
  fs.cpSync(path.join(ROOT, 'argo', 'schema'), path.join(targetArgo, 'schema'), { recursive: true });
  return {
    serverPath: path.join(targetArgo, 'scripts', 'argo-mcp-server.js'),
    hookPath: path.join(targetArgo, 'scripts', 'cursor-argo-workspace-hook.js'),
  };
}

function isolatedEnvFile(dir) {
  const file = path.join(dir, 'isolated.env');
  if (!fs.existsSync(file)) fs.writeFileSync(file, '');
  return file;
}

function seedGraph(dir, sourceGraph) {
  fs.mkdirSync(path.join(dir, 'design', 'KG'), { recursive: true });
  fs.copyFileSync(sourceGraph, path.join(dir, 'design', 'KG', 'SystemArchitecture.json'));
}

// Execute the real Cursor preToolUse hook CLI over stdin/stdout (mirrors Cursor HookStep.preToolUse).
function runCursorHookCli(hookPayload, env = {}, hookScriptPath = HOOK_SCRIPT) {
  const result = spawnSync(process.execPath, [hookScriptPath], {
    cwd: os.tmpdir(),
    encoding: 'utf8',
    env: { ...process.env, ...env },
    input: JSON.stringify(hookPayload),
    timeout: 15000,
  });
  assert.equal(result.status, 0, `hook exited with ${result.status}: ${result.stderr}`);
  return JSON.parse(String(result.stdout || '').trim());
}

// Mirror Cursor McpToolExecutorWithHooks (`daemon.cjs:31647`) + LocalMcpToolExecutor:
// run preToolUse hook, merge non-undefined `updated_input` keys onto `tool_input`,
// then invoke the real global stdio `argo-mcp-server.js` started in `daemonCwd`.
function callCursorMcpThroughHook({
  serverPath,
  hookPath = HOOK_SCRIPT,
  daemonCwd,
  envFile,
  mcpServerName = 'user-argo',
  toolName,
  modelArgs = {},
  workspaceRoots = [],
  hookEnv = {},
}) {
  const hookResponse = runCursorHookCli(
    {
      hook_event_name: 'preToolUse',
      mcp_server_name: mcpServerName,
      tool_name: `MCP:${toolName}`,
      tool_input: modelArgs,
      workspace_roots: workspaceRoots,
    },
    hookEnv,
    hookPath,
  );
  assert.equal(hookResponse.permission, 'allow');

  const finalArgs = { ...modelArgs };
  if (hookResponse.updated_input && typeof hookResponse.updated_input === 'object') {
    for (const [key, val] of Object.entries(hookResponse.updated_input)) {
      if (val !== undefined) {
        finalArgs[key] = val;
      }
    }
  }

  const rpcInput = [
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        // Mirror Cursor's McpSdkClient: no `roots` capability advertised!
        capabilities: {},
        clientInfo: { name: 'cursor-agent-host', version: '1.0.0' },
      },
    },
    { jsonrpc: '2.0', method: 'notifications/initialized', params: {} },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: toolName, arguments: finalArgs } },
  ].map((m) => JSON.stringify(m)).join('\n') + '\n';

  const cleanEnv = { ...process.env, ARGO_ENV_FILE: envFile, ARGO_WORKSPACE_ROOT_TRUSTED: '1' };
  delete cleanEnv.ARGO_REPO_ROOT;
  delete cleanEnv.WORKSPACE_FOLDER;

  const result = spawnSync(process.execPath, [serverPath], {
    cwd: daemonCwd,
    encoding: 'utf8',
    env: cleanEnv,
    input: rpcInput,
    maxBuffer: 32 * 1024 * 1024,
    timeout: 90000,
    killSignal: 'SIGKILL',
  });
  const responses = String(result.stdout || '')
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => { try { return JSON.parse(line); } catch { return null; } })
    .filter(Boolean);
  const call = responses.find((r) => r && r.id === 2);
  assert.ok(
    call && call.result,
    `no tools/call response (status=${result.status}, stderr=${result.stderr})`,
  );
  return {
    hookResponse,
    finalArgs,
    payload: JSON.parse(call.result.content[0].text),
  };
}

test('AT cursor-workspace-hook-01: omitted workspaceRoot resolves both reads and writes to the Cursor session workspace instead of daemon-cwd', () => {
  const tempRoot = makeDir('argo-cursor-hook-rw-');
  try {
    const { serverPath, hookPath } = copyGlobalArgoInstallation(path.join(tempRoot, 'host-home'));
    const daemonCwd = path.join(tempRoot, 'daemon-cwd');
    const sessionWs = path.join(tempRoot, 'session-ws');
    fs.mkdirSync(daemonCwd, { recursive: true });
    seedGraph(sessionWs, DEFAULT_GRAPH);
    const sessionGraph = path.join(sessionWs, 'design', 'KG', 'SystemArchitecture.json');
    const rootViewId = JSON.parse(fs.readFileSync(sessionGraph, 'utf8')).views[0].view_id;
    const envFile = isolatedEnvFile(tempRoot);

    // GIVEN `user-argo` runs in Cursor's shared `daemon-cwd` (no graph, no roots capability)
    // WHEN the model calls `validateSystemArchitecture` WITHOUT passing `workspaceRoot`
    const readRes = callCursorMcpThroughHook({
      serverPath,
      hookPath,
      daemonCwd,
      envFile,
      toolName: 'validateSystemArchitecture',
      modelArgs: {},
      workspaceRoots: [sessionWs],
    });

    // THEN the preToolUse hook injects the Cursor session workspace and validation passes on sessionWs
    assert.equal(readRes.payload.status, 'passed');
    assert.equal(path.resolve(readRes.payload.workspaceRoot), path.resolve(sessionWs));

    // WHEN the model calls a real WRITE tool (`addArchitectureElement`) WITHOUT passing `workspaceRoot`
    const writeRes = callCursorMcpThroughHook({
      serverPath,
      hookPath,
      daemonCwd,
      envFile,
      toolName: 'addArchitectureElement',
      modelArgs: {
        element: { type: 'Business Actor', name: 'Cursor Session Actor Sentinel' },
        view_ids: [rootViewId],
      },
      workspaceRoots: [sessionWs],
    });

    // THEN the write is authorized via the trusted session channel, lands in sessionWs, and leaves daemon-cwd empty
    assert.notEqual(writeRes.payload.error && writeRes.payload.error.category, 'WORKSPACE_WRITE_DENIED');
    assert.equal(writeRes.payload.status, 'passed');
    assert.ok(
      fs.readFileSync(sessionGraph, 'utf8').includes('Cursor Session Actor Sentinel'),
      'session workspace graph must receive the written element',
    );
    assert.ok(
      !fs.existsSync(path.join(daemonCwd, 'design')),
      'daemon-cwd must never be written to',
    );
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('AT cursor-workspace-hook-02: explicit foreign workspaceRoot keeps local cross-project reads open while blocking foreign writes', () => {
  const tempRoot = makeDir('argo-cursor-hook-xproj-');
  try {
    const { serverPath, hookPath } = copyGlobalArgoInstallation(path.join(tempRoot, 'host-home'));
    const daemonCwd = path.join(tempRoot, 'daemon-cwd');
    const sessionWs = path.join(tempRoot, 'session-ws');
    const foreignWs = path.join(tempRoot, 'foreign-ws');
    fs.mkdirSync(daemonCwd, { recursive: true });
    seedGraph(sessionWs, DEFAULT_GRAPH);
    seedGraph(foreignWs, REPO_GRAPH);
    const foreignGraph = path.join(foreignWs, 'design', 'KG', 'SystemArchitecture.json');
    const foreignBefore = fs.readFileSync(foreignGraph);
    const foreignRootViewId = JSON.parse(foreignBefore.toString('utf8')).views[0].view_id;

    const foreignQea = path.join(foreignWs, 'foreign.qea');
    fs.copyFileSync(path.join(ROOT, 'argo', 'defaults', 'EA-model-template.qea'), foreignQea);
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(foreignQea, { readOnly: true });
    const pkg = db.prepare('SELECT ea_guid FROM t_package WHERE Parent_ID=0 ORDER BY Package_ID LIMIT 1').get();
    db.close();
    const foreignQeaBefore = fs.readFileSync(foreignQea);
    const envFile = isolatedEnvFile(tempRoot);

    // GIVEN a Cursor session in `sessionWs` and another local repo at `foreignWs`
    // WHEN a READ tool explicitly targets `workspaceRoot: foreignWs`
    const readForeign = callCursorMcpThroughHook({
      serverPath,
      hookPath,
      daemonCwd,
      envFile,
      toolName: 'getIntentElementContext',
      modelArgs: { elementId: STABLE_ELEMENT, workspaceRoot: foreignWs },
      workspaceRoots: [sessionWs],
    });

    // THEN the hook preserves `workspaceRoot: foreignWs` and the cross-project local read succeeds
    assert.equal(readForeign.payload.status, 'passed');
    assert.equal(readForeign.payload.focusElementId, STABLE_ELEMENT);

    // WHEN a KG WRITE tool explicitly targets `workspaceRoot: foreignWs`
    const writeForeignKg = callCursorMcpThroughHook({
      serverPath,
      hookPath,
      daemonCwd,
      envFile,
      toolName: 'addArchitectureElement',
      modelArgs: {
        element: { type: 'Requirement', name: 'Rogue Cursor Cross-Project Write' },
        view_ids: [foreignRootViewId],
        workspaceRoot: foreignWs,
      },
      workspaceRoots: [sessionWs],
    });

    // THEN `sessionWorkspaceRoot` stays pinned to `sessionWs`, so the foreign write is refused fail-closed
    assert.equal(writeForeignKg.payload.status, 'failed');
    assert.equal(writeForeignKg.payload.error.category, 'WORKSPACE_WRITE_DENIED');
    assert.ok(fs.readFileSync(foreignGraph).equals(foreignBefore), 'foreign KG must be byte-for-byte untouched');

    // AND a non-dryRun `qea_apply_mutations` targeting `foreignWs` is likewise refused fail-closed
    const writeForeignQea = callCursorMcpThroughHook({
      serverPath,
      hookPath,
      daemonCwd,
      envFile,
      toolName: 'qea_apply_mutations',
      modelArgs: {
        workspaceRoot: foreignWs,
        mutations: [{ type: 'addDiagram', packageGuid: pkg.ea_guid, diagram: { name: 'Rogue QEA Diagram' } }],
      },
      workspaceRoots: [sessionWs],
    });
    assert.equal(writeForeignQea.payload.status, 'failed');
    assert.equal(writeForeignQea.payload.error.category, 'WORKSPACE_WRITE_DENIED');
    assert.ok(fs.readFileSync(foreignQea).equals(foreignQeaBefore), 'foreign .qea must be byte-for-byte untouched');
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('AT cursor-workspace-hook-03: a model-forged sessionWorkspaceRoot is unconditionally overwritten (including when no workspace is open)', () => {
  const tempRoot = makeDir('argo-cursor-hook-forge-');
  try {
    const { serverPath, hookPath } = copyGlobalArgoInstallation(path.join(tempRoot, 'host-home'));
    const daemonCwd = path.join(tempRoot, 'daemon-cwd');
    const sessionWs = path.join(tempRoot, 'session-ws');
    const victimWs = path.join(tempRoot, 'victim-ws');
    fs.mkdirSync(daemonCwd, { recursive: true });
    seedGraph(sessionWs, DEFAULT_GRAPH);
    seedGraph(victimWs, DEFAULT_GRAPH);
    const victimGraph = path.join(victimWs, 'design', 'KG', 'SystemArchitecture.json');
    const victimBefore = fs.readFileSync(victimGraph);
    const victimRootViewId = JSON.parse(victimBefore.toString('utf8')).views[0].view_id;
    const envFile = isolatedEnvFile(tempRoot);

    // GIVEN a model forges `sessionWorkspaceRoot: victimWs` from a session in `sessionWs`
    const forgedFromSession = callCursorMcpThroughHook({
      serverPath,
      hookPath,
      daemonCwd,
      envFile,
      toolName: 'addArchitectureElement',
      modelArgs: {
        element: { type: 'Business Actor', name: 'Forged Session Write' },
        view_ids: [victimRootViewId],
        workspaceRoot: victimWs,
        sessionWorkspaceRoot: victimWs,
      },
      workspaceRoots: [sessionWs],
    });

    // THEN the hook overwrites `sessionWorkspaceRoot` with `sessionWs` and the write is denied
    assert.equal(path.resolve(forgedFromSession.finalArgs.sessionWorkspaceRoot), path.resolve(sessionWs));
    assert.equal(forgedFromSession.payload.status, 'failed');
    assert.equal(forgedFromSession.payload.error.category, 'WORKSPACE_WRITE_DENIED');

    // AND even when Cursor has NO workspace folder open (`workspace_roots: []`, empty CURSOR_PROJECT_DIR),
    // the hook overwrites a forged `sessionWorkspaceRoot` with `""` so it is treated as null/untrusted
    const forgedWithoutWorkspace = callCursorMcpThroughHook({
      serverPath,
      hookPath,
      daemonCwd,
      envFile,
      toolName: 'addArchitectureElement',
      modelArgs: {
        element: { type: 'Business Actor', name: 'Forged Empty-Root Write' },
        view_ids: [victimRootViewId],
        workspaceRoot: victimWs,
        sessionWorkspaceRoot: victimWs,
      },
      workspaceRoots: [],
      hookEnv: { CURSOR_PROJECT_DIR: '' },
    });
    assert.equal(forgedWithoutWorkspace.finalArgs.sessionWorkspaceRoot, '');
    assert.equal(forgedWithoutWorkspace.payload.status, 'failed');
    assert.equal(forgedWithoutWorkspace.payload.error.category, 'WORKSPACE_WRITE_DENIED');
    assert.ok(fs.readFileSync(victimGraph).equals(victimBefore), 'victim graph must be byte-for-byte untouched');
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('AT cursor-workspace-hook-04: multi-root workspaces prefer the ArchGraph root (including file:// URIs) and non-argo MCP servers pass through untouched', () => {
  const tempRoot = makeDir('argo-cursor-hook-multi-');
  try {
    const scratchDir = path.join(tempRoot, 'scratch-notes');
    const graphRepo = path.join(tempRoot, 'arch-repo');
    fs.mkdirSync(scratchDir, { recursive: true });
    seedGraph(graphRepo, DEFAULT_GRAPH);

    // GIVEN a multi-root Cursor workspace where the second root (as a file:// URI) holds SystemArchitecture.json
    const multiRes = runCursorHookCli({
      hook_event_name: 'preToolUse',
      mcp_server_name: 'user-argo',
      tool_name: 'MCP:getSystemArchitecture',
      tool_input: { query: { intent: 'overview' } },
      workspace_roots: [scratchDir, pathToFileURL(graphRepo).href],
    });

    // THEN the hook selects `graphRepo` and preserves all caller arguments
    assert.equal(multiRes.permission, 'allow');
    assert.deepEqual(multiRes.updated_input.query, { intent: 'overview' });
    assert.equal(path.resolve(multiRes.updated_input.workspaceRoot), path.resolve(graphRepo));
    assert.equal(path.resolve(multiRes.updated_input.sessionWorkspaceRoot), path.resolve(graphRepo));

    // AND project-scoped argo server identifiers (`project-0-<slug>-argo`) are also recognized
    const projectRes = runCursorHookCli({
      hook_event_name: 'preToolUse',
      mcp_server_name: 'project-0-arch-repo-argo',
      tool_name: 'MCP:validateSystemArchitecture',
      tool_input: {},
      workspace_roots: [graphRepo],
    });
    assert.equal(path.resolve(projectRes.updated_input.workspaceRoot), path.resolve(graphRepo));

    // AND unrelated MCP servers (`user-graph-mcp`, `cursor-ide-browser`) pass through with NO `updated_input`
    for (const foreignServer of ['user-graph-mcp', 'graph-mcp', 'cursor-ide-browser']) {
      const passthrough = runCursorHookCli({
        hook_event_name: 'preToolUse',
        mcp_server_name: foreignServer,
        tool_name: 'MCP:graph_list',
        tool_input: { limit: 5 },
        workspace_roots: [graphRepo],
      });
      assert.deepEqual(passthrough, { permission: 'allow' }, `${foreignServer} must not receive updated_input`);
    }
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});
