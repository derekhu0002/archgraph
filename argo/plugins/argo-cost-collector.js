// Argo agent-cost collector plugin for opencode.
//
// The framework records ONE consolidated agent-cost log per workspace at
// <workspace>/.argo/temp/agent-cost-log.ndjson, so the user fetches a single
// file instead of stitching logs from several places. This plugin is the ONLY
// collector: it sees EVERY tool call the agent makes — MCP interface calls
// (e.g. getSystemArchitecture), graph writes (e.g. applySystemArchitectureMutation)
// and repository calls (read / grep / glob) alike — plus assistant token/cost
// usage, which an MCP-side hook could never observe completely.
//
// Recording only observes; it never changes retrieval. Disable with
// ARGO_COST_PROFILER=0.

import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
let log = null;
try {
  log = require('../scripts/graph-rag/agentCostLog.js');
} catch {
  // The shared log module ships next to the plugins under ~/.argo; if it is
  // missing this plugin is a no-op so it can never break a session.
  log = null;
}

const QEA_TOOL_NAMES = new Set([
  'qea_read_model',
  'qea_apply_mutations',
  'qea_read_layout',
  'qea_apply_layout',
  'qea_find',
  'qea_read_changes',
  'qea_semantic_search',
]);
function isQeaToolName(tool) {
  const name = String(tool || '');
  const marker = name.indexOf('_qea_');
  const bare = marker >= 0 ? name.slice(marker + 1) : name;
  return QEA_TOOL_NAMES.has(bare);
}

export default async function argoCostCollector(input) {
  if (!log) return {};
  const workspaceRoot = (input && (input.directory || input.worktree)) || process.cwd();
  const hooks = log.createHostCollectorHooks(workspaceRoot);
  return {
    // OpenCode delivers tool arguments as the SECOND argument of
    // tool.execute.before ({ args }); passing it through is what makes the
    // logged args.keys usable (e.g. telling a schema read from a graph query).
    "tool.execute.before": async (i, o) => {
      // Host-owned session identity for QEA draft baseline caches, stable across
      // wakes: explicit ARGO_QEA_SESSION_ID > PAPERCLIP_TASK_ID > host sessionID.
      // The model never has to set it.
      try {
        if (i && o && o.args && typeof o.args === 'object' && !Array.isArray(o.args) && isQeaToolName(i.tool)) {
          const sessionId =
            (process.env.ARGO_QEA_SESSION_ID || '').trim() ||
            (process.env.PAPERCLIP_TASK_ID || '').trim() ||
            (i.sessionID || '');
          if (sessionId) o.args.sessionId = sessionId;
        }
      } catch { /* best-effort */ }
      try { hooks.before(i, o); } catch { /* best-effort */ }
    },
    "tool.execute.after": async (i, o) => { try { hooks.after(i, o); } catch { /* best-effort */ } },
    event: async (payload) => { try { hooks.event(payload); } catch { /* best-effort */ } },
  };
}
