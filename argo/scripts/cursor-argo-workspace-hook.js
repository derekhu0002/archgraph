#!/usr/bin/env node
'use strict';

// Cursor `preToolUse` workspace broker hook for the global ARGO MCP server.
//
// Why Cursor needs this:
//   Cursor's `agent-host-daemon` spawns user-level `~/.cursor/mcp.json` servers
//   once in a machine-wide `CatalogRootMcpLease` whose process cwd is
//   `daemon-cwd`, without expanding `${workspaceFolder}` and without advertising
//   MCP `roots/list`. However, Cursor's `McpToolExecutorWithHooks` runs
//   `preToolUse` per tool call with the calling conversation's `workspace_roots`
//   and merges `updated_input` onto the MCP arguments before dispatch.
//
// Pairing contract (configured together by `install-argo.ps1`):
//   1. `~/.cursor/mcp.json` launches `argo` with `ARGO_WORKSPACE_ROOT_TRUSTED=1`.
//   2. `~/.cursor/hooks.json` registers this script on `preToolUse` with
//      `matcher: "^MCP:"` and `failClosed: true`.
//   3. On every `argo` MCP call:
//      - If the caller omitted `workspaceRoot`, set `workspaceRoot` to the
//        active Cursor session's workspace root.
//      - If the caller explicitly supplied `workspaceRoot` (e.g. a cross-project
//        local read), preserve `workspaceRoot` so local cross-project reads keep
//        working.
//      - Unconditionally overwrite `sessionWorkspaceRoot` with the active Cursor
//        session's workspace root (or `""` when no session root exists, which
//        `workspace-write-guard.js` treats as `null`), so model-forged values
//        can never authorize a cross-project write.

const fs = require('node:fs');
const path = require('node:path');
const { fileURLToPath } = require('node:url');

const ARGO_SERVER_NAME_RE = /^(?:argo|user-argo|project-\d+-.+-argo)$/;

// Fallback tool-name allowlist used ONLY when a host caller omits `mcp_server_name`
// (e.g. direct PreToolUse RPC callers that pass `MCP:<toolName>` without server id).
const ARGO_MCP_TOOLS = new Set([
  'runArchitectureTests',
  'getSystemArchitecture',
  'getIntentElementContext',
  'previewSystemArchitectureMutation',
  'applySystemArchitectureMutation',
  'addArchitectureElement',
  'updateArchitectureElement',
  'removeArchitectureElement',
  'addArchitectureRelationship',
  'updateArchitectureRelationship',
  'removeArchitectureRelationship',
  'addArchitectureView',
  'updateArchitectureView',
  'removeArchitectureView',
  'getArchitectureViewContext',
  'queryNeo4jGraph',
  'memory_search',
  'qea_read_model',
  'qea_apply_mutations',
  'qea_read_layout',
  'qea_apply_layout',
  'qea_find',
  'qea_read_changes',
  'validateSystemArchitecture',
]);

function normalizeCandidateRoot(entry) {
  if (!entry) return null;
  const raw = typeof entry === 'string'
    ? entry.trim()
    : (typeof entry === 'object' && typeof entry.uri === 'string' ? entry.uri.trim() : '');
  if (!raw) return null;
  if (raw.startsWith('file://')) {
    try {
      return path.resolve(fileURLToPath(raw));
    } catch {
      return null;
    }
  }
  return path.resolve(raw);
}

function hasArchGraphWorkspaceMarker(dirPath) {
  try {
    return (
      fs.existsSync(path.join(dirPath, 'design', 'KG', 'SystemArchitecture.json')) ||
      fs.existsSync(path.join(dirPath, '.argo', 'schema'))
    );
  } catch {
    return false;
  }
}

function isDecoyDaemonOrHookDir(dirPath) {
  const base = path.basename(dirPath).toLowerCase();
  return base === 'daemon-cwd' || base === '.cursor';
}

function resolveSessionWorkspaceRoot(payload = {}, env = process.env) {
  const roots = Array.isArray(payload && payload.workspace_roots) ? payload.workspace_roots : [];
  const normalizedRoots = roots
    .map(normalizeCandidateRoot)
    .filter((candidate) => candidate && !isDecoyDaemonOrHookDir(candidate));

  for (const candidate of normalizedRoots) {
    if (hasArchGraphWorkspaceMarker(candidate)) {
      return candidate;
    }
  }
  if (normalizedRoots.length > 0) {
    return normalizedRoots[0];
  }

  const envProjectDir = env && typeof env.CURSOR_PROJECT_DIR === 'string'
    ? normalizeCandidateRoot(env.CURSOR_PROJECT_DIR)
    : null;
  if (envProjectDir && !isDecoyDaemonOrHookDir(envProjectDir)) {
    return envProjectDir;
  }

  const payloadCwd = payload && typeof payload.cwd === 'string'
    ? normalizeCandidateRoot(payload.cwd)
    : null;
  if (payloadCwd && !isDecoyDaemonOrHookDir(payloadCwd)) {
    return payloadCwd;
  }

  return null;
}

function isArgoMcpCall(payload = {}) {
  if (!payload || typeof payload !== 'object') return false;
  const serverName = typeof payload.mcp_server_name === 'string' ? payload.mcp_server_name.trim() : '';
  if (serverName !== '') {
    return ARGO_SERVER_NAME_RE.test(serverName);
  }

  const toolName = typeof payload.tool_name === 'string' ? payload.tool_name.trim() : '';
  if (toolName.startsWith('mcp__')) {
    const parts = toolName.split('__');
    return parts.length >= 3 && ARGO_SERVER_NAME_RE.test(parts[1]);
  }
  if (toolName.startsWith('MCP:')) {
    return ARGO_MCP_TOOLS.has(toolName.slice(4));
  }
  return false;
}

function rewritePreToolUsePayload(payload = {}, env = process.env) {
  if (!isArgoMcpCall(payload)) {
    return { permission: 'allow' };
  }

  const rawInput = payload && typeof payload.tool_input === 'object' && payload.tool_input !== null && !Array.isArray(payload.tool_input)
    ? payload.tool_input
    : {};
  const sessionRoot = resolveSessionWorkspaceRoot(payload, env);
  const updatedInput = { ...rawInput };

  const explicitWorkspace = typeof rawInput.workspaceRoot === 'string' ? rawInput.workspaceRoot.trim() : '';
  if (explicitWorkspace === '' && sessionRoot) {
    updatedInput.workspaceRoot = sessionRoot;
  }

  // Always overwrite `sessionWorkspaceRoot` AFTER copying `tool_input` so a
  // model-supplied string can never survive. When no session root is available,
  // `""` overwrites any forged value in Cursor's Struct merge and resolves to
  // `null` inside `workspace-write-guard.js`.
  updatedInput.sessionWorkspaceRoot = sessionRoot || '';

  return {
    permission: 'allow',
    updated_input: updatedInput,
  };
}

function readStdinUtf8() {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

function main() {
  const raw = readStdinUtf8().trim();
  if (!raw) {
    process.stdout.write(JSON.stringify({ permission: 'allow' }) + '\n');
    return;
  }
  const payload = JSON.parse(raw);
  const response = rewritePreToolUsePayload(payload, process.env);
  process.stdout.write(JSON.stringify(response) + '\n');
}

if (require.main === module) {
  main();
}

module.exports = {
  ARGO_SERVER_NAME_RE,
  ARGO_MCP_TOOLS,
  isArgoMcpCall,
  resolveSessionWorkspaceRoot,
  rewritePreToolUsePayload,
};
