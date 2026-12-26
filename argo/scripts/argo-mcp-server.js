const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { AsyncLocalStorage } = require('node:async_hooks');
const { spawnSync } = require('node:child_process');

const validatorMcp = require('./validator-mcp-server.js');
const systemArchitectureMcp = require('./systemarchitecture-mcp-server.js');
const {
  semanticOperatorErrorResult,
} = require('./graph-rag/semanticOperatorError.js');
const {
  loadRepositoryArgoEnvironment,
} = require('./repositoryArgoEnvironment.js');
const {
  loadSchemaBundleAndOntology,
} = require('./schema-bundle.js');
const {
  externalQueryRequested,
  queryExternalRead,
} = require('./external-graph-query.js');
const {
  authorizeWorkspaceWrite,
  isWriteTool,
  stripTrustedSessionField,
} = require('./workspace-write-guard.js');
const {
  getWorkspaceRoot,
  hasStaticWorkspace,
  resolveArgoPath,
  resolveCallWorkspaceRoot,
  setMcpWorkspaceRoots,
} = require('./argo-paths.js');
const canonicalSemanticInitStorage = new AsyncLocalStorage();

const HANDOFF_FILES_TO_RESET = [
  ['.argo', 'temp', 'IntentToImplementationHandoff.json'],
  ['.argo', 'temp', 'ImplementationToCodingHandoff.json'],
];
const WORKSPACE_GRAPH_PATH_SEGMENTS = ['design', 'KG', 'SystemArchitecture.json'];
const BUNDLED_GRAPH_DEFAULT_SEGMENTS = ['defaults', 'design', 'KG', 'SystemArchitecture.json'];
const BUNDLED_EA_TEMPLATE_SEGMENTS = ['defaults', 'EA-model-template.qea'];
const EA_TEMPLATE_PATH_CANDIDATES = [
  ['.opencode', 'customtools', 'EA-model-template.qea'],
  ['.opencode', 'EA-model-template.qea'],
  ['eatool', 'EA-model-template.qea'],
  ['EA-model-template.qea'],
];
const EA_MODEL_EXTENSIONS = new Set(['.qea', '.feap', '.eap']);
const WINDOWS_RESERVED_NAMES = new Set([
  'CON', 'PRN', 'AUX', 'NUL',
  'COM1', 'COM2', 'COM3', 'COM4', 'COM5', 'COM6', 'COM7', 'COM8', 'COM9',
  'LPT1', 'LPT2', 'LPT3', 'LPT4', 'LPT5', 'LPT6', 'LPT7', 'LPT8', 'LPT9',
]);

const VALIDATOR_TOOL_NAMES = new Set([
  'validateSystemArchitecture',
  'runArchitectureTests',
]);
const SYSTEM_ARCHITECTURE_TOOL_NAMES = new Set([
  'getSystemArchitecture',
  'getIntentElementContext',
  'getArchitectureViewContext',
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
  'queryNeo4jGraph',
  'memory_search',
  'qea_read_model',
  'qea_apply_mutations',
  'qea_read_layout',
  'qea_apply_layout',
  'qea_find',
  'qea_read_changes',
  'qea_semantic_search',
]);

const TOOLS = [
  {
    name: 'runArchitectureTests',
    description: 'Execute explicit architecture testcases from the intent graph and refresh design/KG/test-failure-records.json. This MCP call can exceed client timeouts; if it times out, run the same test runner directly with: node .argo/scripts/runArchitectureTests.js',
    inputSchema: {
      type: 'object',
      properties: {
        architecturePath: {
          type: 'string',
          description: 'Optional architecture graph path relative to workspace root. Default: design/KG/SystemArchitecture.json',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'getSystemArchitecture',
    description: 'Start here. One field is enough: query.intent (a natural-language intent); purpose defaults to "general". Pass purpose:"audit" + subject only for strict proof-closure reads. Then use the returned element ids with getIntentElementContext for focused dependency context. Omit query only when an exact full canonical snapshot is explicitly required.',
    inputSchema: {
      type: 'object',
      required: ['query'],
      properties: {
        architecturePath: { type: 'string', description: 'Default: design/KG/SystemArchitecture.json' },
        query: {
          description: 'Required semantic query: a natural-language intent string, or an object with intent (purpose optional, defaults to general).',
          anyOf: [
            {
              type: 'string',
              description: 'Bare natural-language intent; shorthand for { purpose: "general", intent: <string> }.',
            },
            {
              type: 'object',
              description: 'Semantic query. Only query.intent is required; query.purpose defaults to "general".',
              required: ['intent'],
              properties: {
                purpose: {
                  type: 'string',
                  enum: ['general', 'audit'],
                  description: 'Optional. Defaults to general for generic semantic/memory retrieval. Use audit for strict proof-closure reads (subject required).',
                },
                intent: { type: 'string', description: 'Natural-language intent for semantic retrieval, for example "summarize business features for high-risk audit".' },
                subject: { type: 'string', description: 'Required for audit; optional anchor/focus id for other semantic purposes.' },
                scope: {
                  type: 'object',
                  description: 'Optional subgraph scope to bound semantic retrieval and limit the returned content to a local region. Provide view_id to search within one view membership, or element_id (+ depth) to search within an element subtree.',
                  properties: {
                    view_id: { type: 'string', description: 'Restrict retrieval to the members of this view.' },
                    element_id: { type: 'string', description: 'Restrict retrieval to this element and its mounted sub-view subtree.' },
                    depth: { type: 'number', description: 'Default: 2. Subtree depth for element scope.' },
                  },
                  additionalProperties: false,
                },
              },
              additionalProperties: true,
            },
          ],
        },
      },
      additionalProperties: false,
    },
    outputSchema: systemArchitectureMcp.GET_SYSTEM_ARCHITECTURE_OUTPUT_SCHEMA,
  },
  {
    name: 'getIntentElementContext',
    description: 'read-only query that returns an intent subgraph context for one element. Uses ArchiMate semantic dependency traversal with dependencyDepth and dependentDepth, preserving native subgraph elements, relationships, and views. Output is bounded by maxBytes (default ARGO_CONTEXT_MAX_BYTES or 32000): beyond it non-focus members degrade to identity (id/type/name) with a complete id manifest under truncation, so the host never silently cuts the payload. On a large/hub element leave includeAttributes/includeTestcases off and prefer queryNeo4jGraph to locate ids, then read them narrowly.',
    inputSchema: intentElementContextInputSchema(),
  },
  {
    name: 'previewSystemArchitectureMutation',
    description: 'Use before apply for complex or risky changes. Performs a dry-run of one or more mutations, runs schema, graph, view, and modeling-language validation, and does not write the graph.',
    inputSchema: mutationInputSchema(),
  },
  {
    name: 'applySystemArchitectureMutation',
    description: 'Use for multi-step or dependent graph changes that should be validated and written atomically. Prefer focused tools for a single simple add, update, or remove operation.',
    inputSchema: mutationInputSchema(),
  },
  {
    name: 'addArchitectureElement',
    description: 'Use for one element. Creates a new element or adds an existing element to view_ids. view_ids is required so elements never exist outside views. element.id is OPTIONAL: omit it and the server auto-allocates a unique id (returned in the result); provide it to pin a specific id (must not collide with a different element).',
    inputSchema: {
      type: 'object',
      required: ['element', 'view_ids'],
      properties: {
        element: {
          type: 'object',
          properties: {
            id: { type: 'string', description: 'Element id (OPTIONAL). Omit to let the server auto-allocate a unique id (a semantic slug from the name, e.g. "graph-wiki-federation-center", suffixed -002.. if taken). If provided it must not collide with a DIFFERENT element (a same (type,name) match is idempotent reuse).' },
          },
          description: 'The element to create/attach. `id` is optional — omit it and the server allocates one (returned in the result).',
        },
        view_ids: { type: 'array', minItems: 1, items: { type: 'string' } },
        onConflict: { type: 'string', enum: ['reuse', 'allowDuplicate'], description: 'Dedup policy (default reuse). reuse: find-or-create — attach an existing exact (type, name) match; a same-type semantic near-duplicate also blocks creation. allowDuplicate: create anyway (even if a duplicate exists), requires a justification.' },
        justification: { type: 'string', description: 'Required when onConflict is allowDuplicate.' },
        architecturePath: { type: 'string', description: 'Default: design/KG/SystemArchitecture.json' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'updateArchitectureElement',
    description: 'Use for one global element metadata patch. Does not change view membership. Element id and type are immutable; remove and re-add to change them. patch.attributes is a targeted merge: single-valued attributes upsert by name; multi-valued ledgers (e.g. commit) upsert by name+value — a new value appends a new entry, re-registering the same value updates its description; {name, op:"remove"} (optionally with value) deletes the matching entries; attributes NOT mentioned are preserved — updating one attribute never wipes out the others.',
    inputSchema: {
      type: 'object',
      required: ['id', 'patch'],
      properties: {
        id: { type: 'string' },
        patch: { type: 'object' },
        architecturePath: { type: 'string', description: 'Default: design/KG/SystemArchitecture.json' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'removeArchitectureElement',
    description: 'Use for one element removal. With view_ids, removes only from those views and cascades related relationships in the same views; without view_ids, removes from all views and the graph.',
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: {
        id: { type: 'string' },
        view_ids: { type: 'array', minItems: 1, items: { type: 'string' } },
        architecturePath: { type: 'string', description: 'Default: design/KG/SystemArchitecture.json' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'addArchitectureRelationship',
    description: 'Use for one relationship. Creates a new relationship or adds an existing relationship to view_ids. relationship.type is the ArchiMate 3.2 relationship type and is validated against endpoint element types. relationship.id is OPTIONAL: omit it and the server auto-allocates a unique id (returned in the result).',
    inputSchema: {
      type: 'object',
      required: ['relationship', 'view_ids'],
      properties: {
        relationship: { type: 'object' },
        view_ids: { type: 'array', minItems: 1, items: { type: 'string' } },
        onConflict: { type: 'string', enum: ['reuse', 'allowDuplicate'], description: 'Dedup policy (default reuse). reuse: find-or-create — attach an existing exact (source, type, target, name) match. allowDuplicate: create anyway, requires a justification.' },
        justification: { type: 'string', description: 'Required when onConflict is allowDuplicate.' },
        architecturePath: { type: 'string', description: 'Default: design/KG/SystemArchitecture.json' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'updateArchitectureRelationship',
    description: 'Use for one global relationship metadata patch, such as name, statement, source_name, or target_name. Relationship id and type are immutable; remove and re-add to change them.',
    inputSchema: {
      type: 'object',
      required: ['id', 'patch'],
      properties: {
        id: { type: 'string' },
        patch: { type: 'object' },
        architecturePath: { type: 'string', description: 'Default: design/KG/SystemArchitecture.json' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'removeArchitectureRelationship',
    description: 'Use for one relationship removal. With view_ids, removes only from those views; without view_ids, removes from all views and deletes it from the graph.',
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: {
        id: { type: 'string' },
        view_ids: { type: 'array', minItems: 1, items: { type: 'string' } },
        architecturePath: { type: 'string', description: 'Default: design/KG/SystemArchitecture.json' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'addArchitectureView',
    description: 'Use for one view. The graph must have exactly one top-level view named SystemArchitecture; all sub-views must attach to an element with parent_element_id. view.view_id is OPTIONAL: omit it and the server auto-allocates a unique view_id (returned in the result).',
    inputSchema: {
      type: 'object',
      required: ['view'],
      properties: {
        view: { type: 'object' },
        onConflict: { type: 'string', enum: ['reuse', 'allowDuplicate'], description: 'Dedup policy (default reuse). reuse: attach an existing exact (parent, view name) match. allowDuplicate: create anyway, requires a justification.' },
        justification: { type: 'string', description: 'Required when onConflict is allowDuplicate.' },
        architecturePath: { type: 'string', description: 'Default: design/KG/SystemArchitecture.json' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'updateArchitectureView',
    description: 'Use for one view metadata or membership patch. Keep the one top-level view named SystemArchitecture and attach sub-views to parent elements.',
    inputSchema: {
      type: 'object',
      required: ['view_id', 'patch'],
      properties: {
        view_id: { type: 'string' },
        patch: { type: 'object' },
        architecturePath: { type: 'string', description: 'Default: design/KG/SystemArchitecture.json' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'removeArchitectureView',
    description: 'Use for one view removal. After removal, every remaining element and relationship must still belong to at least one view.',
    inputSchema: {
      type: 'object',
      required: ['view_id'],
      properties: {
        view_id: { type: 'string' },
        architecturePath: { type: 'string', description: 'Default: design/KG/SystemArchitecture.json' },
      },
      additionalProperties: false,
    },
  },
];

// Every tool accepts an optional per-call `workspaceRoot` (absolute path,
// honored unconditionally when provided). The DeepSeek Harness bridge injects
// the current session's workspace directory here automatically.
// (tools/list dedupes with systemArchitectureMcp/validatorMcp tools, which
// carry the same field; this covers the local-only rows like initializeWorkspace.)
const WORKSPACE_ROOT_PARAM = Object.freeze({
  type: 'string',
  description:
    'Optional absolute workspace root for this call. When provided it is used as-is; otherwise the server launch directory is used.',
});
for (const tool of TOOLS) {
  const inputSchema = tool && tool.inputSchema;
  if (inputSchema && inputSchema.type === 'object' && inputSchema.properties) {
    if (!Object.prototype.hasOwnProperty.call(inputSchema.properties, 'workspaceRoot')) {
      inputSchema.properties.workspaceRoot = WORKSPACE_ROOT_PARAM;
    }
  }
}

// Lossless write gate acknowledgement params for the update/remove helpers
// (see lossless-write-gate.js). add* is purely additive and left alone.
const LOSS_ACK_INPUT_PROPS = Object.freeze({
  acknowledgeLoss: {
    type: 'boolean',
    description: 'Set true to confirm an intentional content reduction: a text rewrite that drops prior segments, or a destructive removal. Without it the lossless write gate blocks the write and returns the exact removed content.',
  },
  lossJustification: {
    type: 'string',
    description: 'Required for MAJOR text loss (large removedChars or most of the value): the reason the prior content is being intentionally replaced.',
  },
});
for (const tool of TOOLS) {
  if (tool && tool.name && /^(update|remove)Architecture/.test(tool.name)
    && tool.inputSchema && tool.inputSchema.properties) {
    for (const [key, value] of Object.entries(LOSS_ACK_INPUT_PROPS)) {
      if (!Object.prototype.hasOwnProperty.call(tool.inputSchema.properties, key)) {
        tool.inputSchema.properties[key] = value;
      }
    }
  }
}

function intentElementContextInputSchema() {
  return {
    type: 'object',
    properties: {
      architecturePath: { type: 'string', description: 'Default: design/KG/SystemArchitecture.json' },
      elementId: { type: 'string' },
      elementName: { type: 'string' },
      profile: {
        type: 'string',
        enum: ['implementation-design', 'coding-repair', 'audit', 'generic-agent'],
        description: 'Default: generic-agent. Affects workContext enrichment only; subgraph shape stays native.',
      },
      dependencyDepth: { type: 'number', description: 'Default: 2. Semantic dependencies needed by the focus element.' },
      dependentDepth: { type: 'number', description: 'Default: 1. Semantic dependents that rely on the focus element.' },
      associationDepth: { type: 'number', description: 'Default: 1. Association neighbors are expanded at least one layer.' },
      associationNeighborDependencyDepth: { type: 'number', description: 'Default: 0. Optional dependency expansion from association neighbors.' },
      includeAttributes: { type: 'boolean', description: 'Default: false. Include `attributes` (commit/session/release ledgers) verbatim; omitted by default from this structural read (the focus element always keeps its own). On a hub element this ledger can dominate the payload.' },
      includeTestcases: { type: 'boolean', description: 'Default: false. Include member `testcases` verbatim; omitted by default from this structural read. On a hub element this can be large.' },
      maxBytes: { type: 'number', description: 'Optional output budget in UTF-8 bytes. Default: ARGO_CONTEXT_MAX_BYTES env or 32000. 0 = unlimited. Above the budget, non-focus members degrade to identity (id/type/name) with a complete id manifest under `truncation`; the payload is never silently truncated by the host.' },
    },
    additionalProperties: false,
  };
}

function mutationInputSchema() {
  return {
    type: 'object',
    required: ['mutations'],
    properties: {
      architecturePath: { type: 'string', description: 'Default: design/KG/SystemArchitecture.json' },
      acknowledgeLoss: { type: 'boolean', description: 'Batch-level loss acknowledgement: set true to confirm every intentional content reduction in this mutation set (a text rewrite that drops prior segments, or destructive removals). Counts for all mutations — one confirmation for a whole batch.' },
      lossJustification: { type: 'string', description: 'Batch-level justification for MAJOR text loss in this mutation set.' },
      mutations: {
        type: 'array',
        minItems: 1,
        items: {
          type: 'object',
          required: ['type'],
          properties: {
            type: {
              type: 'string',
              enum: [
                'addElement',
                'updateElement',
                'removeElement',
                'addRelationship',
                'updateRelationship',
                'removeRelationship',
                'addView',
                'updateView',
                'removeView',
              ],
            },
            element: { type: 'object' },
            relationship: { type: 'object' },
            view: { type: 'object' },
            id: { type: 'string' },
            patch: { type: 'object' },
            view_id: { type: 'string' },
            view_ids: { type: 'array', minItems: 1, items: { type: 'string' } },
            element_ids: { type: 'array', items: { type: 'string' } },
            relationship_ids: { type: 'array', items: { type: 'string' } },
            acknowledgeLoss: { type: 'boolean', description: 'Set true to confirm an intentional content reduction: a text rewrite that drops prior segments, or a destructive removal. Without it the lossless write gate blocks the write and returns the exact removed content.' },
            lossJustification: { type: 'string', description: 'Required for MAJOR text loss (large removedChars or most of the value): the reason the prior content is being intentionally replaced.' },
          },
          additionalProperties: false,
        },
      },
    },
    additionalProperties: false,
  };
}

function resolveWorkspaceRoot() {
  return getWorkspaceRoot();
}

function resolveWorkspaceRoot(args) {
  // Per-call workspaceRoot override, honored unconditionally when provided;
  // defaults to the launch-directory root.
  return resolveCallWorkspaceRoot(args);
}

async function callTool(name, args = {}, progressToken = null, dependencies = undefined) {
  // Cross-project WRITE guard (single choke point for every tool): a write tool
  // may only target this server's HOME workspace, or a host-designated trusted
  // session workspace when the process was launched by a trusted broker
  // (ARGO_WORKSPACE_ROOT_TRUSTED=1). A foreign `workspaceRoot` is rejected
  // fail-closed before any side effect; READ tools stay ungated so cross-project
  // reading still works. See workspace-write-guard.js.
  if (isWriteTool(name, args)) {
    const decision = authorizeWorkspaceWrite({ tool: name, args, homeRoot: getWorkspaceRoot() });
    if (!decision.allowed) {
      return toolResult({
        status: 'failed',
        error: {
          category: decision.category,
          message: decision.message,
          tool: decision.tool,
          homeWorkspaceRoot: decision.homeWorkspaceRoot,
          requestedWorkspaceRoot: decision.requestedWorkspaceRoot,
          ...(decision.trustedSessionWorkspaceRoot
            ? { trustedSessionWorkspaceRoot: decision.trustedSessionWorkspaceRoot }
            : {}),
        },
      });
    }
  }
  // The broker-only field is not part of any tool's schema: honor it above, then
  // drop it before dispatch so schema validation never sees it.
  args = stripTrustedSessionField(args);
  loadRepositoryArgoEnvironment(resolveWorkspaceRoot(args));
  try {
    const crash = require('./graph-rag/mcpCrashDiagnostics.js');
    crash.installCrashDiagnostics(resolveWorkspaceRoot(args));
    crash.markPhase('tool:' + name);
  } catch {
    // diagnostics are best-effort; never block a tool call
  }
  // Cross-project read: a read tool with `projectId` is routed to the federation
  // center (never silently served from the local graph).
  if (externalQueryRequested(name, args)) {
    const result = await queryExternalRead({
      workspaceRoot: resolveWorkspaceRoot(args),
      tool: name,
      args,
    });
    // getSystemArchitecture declares an outputSchema, so its result MUST carry
    // matching structuredContent even on the cross-project path (which bypasses
    // the systemarchitecture module's own toolResult). A missing
    // structuredContent makes the MCP client reject the call with -32600.
    if (name === 'getSystemArchitecture') {
      return toolResult(result, systemArchitectureMcp.buildGetSystemArchitectureStructuredContent(result));
    }
    return toolResult(result);
  }
  if (name === 'initializeWorkspace') {
    // REMOVED from the MCP tool surface (init is slow and human/skill-triggered;
    // it caused MCP client timeouts). Use the `argo-init` CLI instead, which runs
    // the SAME initializeWorkspaceReport() below.
    throw new Error('initializeWorkspace is no longer an MCP tool; run the `argo-init` CLI instead.');
  }
  if (VALIDATOR_TOOL_NAMES.has(name)) {
    return validatorMcp.callTool(name, args, progressToken);
  }
  if (SYSTEM_ARCHITECTURE_TOOL_NAMES.has(name)) {
    return systemArchitectureMcp.callTool(name, args, dependencies);
  }
  throw new Error(`Unknown tool: ${name}`);
}

async function withCanonicalSemanticInitTestComposition(composition, callback) {
  if (!composition || typeof callback !== 'function') {
    throw new TypeError('Canonical semantic init composition and callback are required');
  }
  return canonicalSemanticInitStorage.run(Object.freeze({ ...composition }), callback);
}

function resolveQeaProjectionTarget(workspaceRoot) {
  try {
    if (!workspaceRoot || !fs.existsSync(workspaceRoot)) { return null; }
    const pick = (p) => (p && fs.existsSync(p) ? path.resolve(p) : null);
    const qeaPath = pick(process.env.ARGO_EA_QEA);
    if (qeaPath) { return { qeaPath, workspaceRoot, source: 'ARGO_EA_QEA' }; }
    let qeas = [];
    try { qeas = fs.readdirSync(workspaceRoot).filter((n) => n.toLowerCase().endsWith('.qea')); } catch { /* ignore */ }
    if (qeas.length === 1) { return { qeaPath: path.resolve(workspaceRoot, qeas[0]), workspaceRoot, source: 'workspace-root' }; }
    console.log('[ea-qea] init projection target: none' + (qeas.length > 1 ? ' (' + qeas.length + ' *.qea found; expected exactly one or ARGO_EA_QEA)' : '') + ' in ' + workspaceRoot);
    return null;
  } catch (error) {
    console.log('[ea-qea] init projection target resolution failed: ' + String(error && error.message ? error.message : error));
    return null;
  }
}

// argo init .qea FULL projection (mirrors Neo4j initial full sync): wipes the whole target
// .qea then rebuilds it purely from the canonical graph. Non-fatal by contract.
function runQeaFullProjection(workspaceRoot, graphTargetPath) {
  const target = resolveQeaProjectionTarget(workspaceRoot);
  const script = path.join(__dirname, 'ea-qea-sync.js');
  if (!target || !fs.existsSync(script)) {
    return { status: 'noop', reason: !target ? 'no .qea target (env ARGO_EA_QEA or exactly one root *.qea)' : 'argo/scripts/ea-qea-sync.js missing' };
  }
  const snapshotDir = path.join(workspaceRoot, '.argo', 'temp', 'qea-backups');
  const args = [script, '--mode', 'full', '--graph', graphTargetPath, '--qea', target.qeaPath, '--snapshot-dir', snapshotDir];
  const started = Date.now();
  try {
    const res = spawnSync(process.execPath, args, { cwd: workspaceRoot, encoding: 'utf8', windowsHide: true, timeout: 120000, maxBuffer: 32 * 1024 * 1024 });
    const ok = res.status === 0;
    let parsed = null;
    try { parsed = JSON.parse(String(res.stdout || '').trim()); } catch { parsed = null; }
    const result = parsed && typeof parsed === 'object' && parsed.result && typeof parsed.result === 'object' ? parsed.result : null;
    const snapshot = parsed && typeof parsed.snapshot === 'string' && parsed.snapshot ? parsed.snapshot : null;
    return {
      status: ok ? 'ok' : 'failed',
      qea: target.qeaPath,
      source: target.source,
      ms: Date.now() - started,
      ...(ok ? {} : { error: String((res.stderr || '').slice(0, 600) || ('exit ' + res.status)) }),
      ...(snapshot ? { snapshot } : {}),
      ...(result && result.workingModel ? { workingModel: result.workingModel } : {}),
      ...(result && result.remap ? { remap: result.remap } : {}),
      ...(result && result.verification ? { verification: result.verification } : {}),
    };
  } catch (error) {
    return { status: 'failed', qea: target.qeaPath, source: target.source, ms: Date.now() - started, error: String(error && error.message ? error.message : error) };
  }
}

async function initializeWorkspace(workspaceRoot) {
  const workspaceName = path.basename(workspaceRoot);
  const createdFiles = [];
  const updatedFiles = [];
  const removedFiles = [];
  const skippedSteps = [];

  const graphTargetPath = path.join(workspaceRoot, ...WORKSPACE_GRAPH_PATH_SEGMENTS);
  const graphRelativePath = normalizeRelativePath(path.relative(workspaceRoot, graphTargetPath));
  if (!fs.existsSync(graphTargetPath)) {
    // Only the built-in ArchiMate 3.2 default schema auto-provides a graph (the
    // packaged default). For any custom / replaced schema the graph is the user's
    // own: never copy the packaged (mismatched) graph — fail closed if missing.
    let ontology = null;
    try { ontology = loadSchemaBundleAndOntology(workspaceRoot).ontology; } catch { ontology = null; }
    const usesPackagedDefaultGraph = !!ontology && ontology.kind === 'default' && ontology.dialect === 'archimate-class-matrix';
    if (!usesPackagedDefaultGraph) {
      const label = ontology ? `${ontology.kind} / ${ontology.language}` : 'unknown';
      const error = new Error(
        `No default graph for the custom schema (${label}): the workspace has no ${graphRelativePath}. ` +
        'A custom schema must author its own graph; the packaged default graph is not copied because it would not match the schema. ' +
        `Add ${graphRelativePath} to the workspace.`,
      );
      error.code = 'NO_DEFAULT_GRAPH';
      throw error;
    }
    const graphSourcePath = resolveGraphDefaultSourcePath();
    await fs.promises.mkdir(path.dirname(graphTargetPath), { recursive: true });
    await fs.promises.copyFile(graphSourcePath, graphTargetPath);
    createdFiles.push(graphRelativePath);
  } else {
    skippedSteps.push(`${graphRelativePath} already exists`);
  }

  const templateSourcePath = resolveTemplateSourcePath(workspaceRoot);
  const targetEaName = buildEaTargetFileName(workspaceName);
  const targetEaPath = path.join(workspaceRoot, targetEaName);
  const existingEaFiles = listExistingEaModelFiles(workspaceRoot);
  if (existingEaFiles.length === 0) {
    // No EA model file in the workspace: bootstrap a project-named .qea from the
    // template (EA 17.2+ .qea/SQLite). Never generate a legacy .feap anymore.
    await fs.promises.copyFile(templateSourcePath, targetEaPath);
    createdFiles.push(normalizeRelativePath(targetEaName));
  } else if (existingEaFiles.includes(targetEaName)) {
    skippedSteps.push(`${normalizeRelativePath(targetEaName)} already exists`);
  } else {
    skippedSteps.push(`EA model already present (${existingEaFiles.join(', ')}); skip bootstrapping ${normalizeRelativePath(targetEaName)}`);
  }

  for (const handoffPath of HANDOFF_FILES_TO_RESET) {
    const absolutePath = path.join(workspaceRoot, ...handoffPath);
    if (fs.existsSync(absolutePath)) {
      await fs.promises.rm(absolutePath, { force: true });
      removedFiles.push(normalizeRelativePath(path.relative(workspaceRoot, absolutePath)));
    }
  }

  // WP2791: init .qea FULL projection (parallel to Neo4j initial full sync in the harness
  // report). Non-fatal: a qea failure must never fail workspace init.
  let qeaFullProjection = null;
  try {
    qeaFullProjection = runQeaFullProjection(workspaceRoot, graphTargetPath);
  } catch (error) {
    qeaFullProjection = { status: 'failed', error: String(error && error.message ? error.message : error) };
  }
  // Report which schema this workspace resolves to (default ArchiMate 3.2 vs a
  // repository's own .argo/schema bundle) so the caller/human can see the active
  // modeling language right after init.
  let schema;
  try {
    const { bundle, ontology } = loadSchemaBundleAndOntology(workspaceRoot);
    schema = {
      kind: bundle.kind,
      language: ontology.language,
      dialect: ontology.dialect,
      dir: bundle.relativeDir,
      guide: bundle.guidePath ? bundle.guidePath.relativePath : null,
      actorElementType: ontology.actorElementType,
      principleIndex: ontology.principleIndex || null,
      bundleValidation: ontology.bundleValidation ? ontology.bundleValidation.status : null,
    };
  } catch (error) {
    schema = { kind: 'unknown', error: String(error && error.message ? error.message : error) };
  }

  return {
    workspaceRoot,
    schema,
    qeaFullProjection,
    targetEaName,
    createdFiles,
    updatedFiles,
    removedFiles,
    skippedSteps,
    status: 'ok',
  };
}

// The full init report — identical to the former `initializeWorkspace` MCP tool
// output. Shared by the `argo-init` CLI so the CLI and the removed tool are
// functionally identical.
async function initializeWorkspaceReport(workspaceRoot) {
  const workspace = await initializeWorkspace(workspaceRoot);
  const { buildHarnessReport } = require('./ensureArgoHarnessEnvironment.js');
  const report = await buildHarnessReport({
    checkOnly: false,
    workspaceRoot: workspace.workspaceRoot,
    includeBootstrap: false,
  });
  return {
    status: report.status,
    workspaceRoot: workspace.workspaceRoot,
    schema: workspace.schema,
    schemaBundle: report.schemaBundle,
    targetEaName: workspace.targetEaName,
    createdFiles: workspace.createdFiles,
    updatedFiles: workspace.updatedFiles,
    removedFiles: workspace.removedFiles,
    skippedSteps: workspace.skippedSteps,
    workspaceBootstrap: {
      status: 'ok',
      workspaceRoot: workspace.workspaceRoot,
      targetEaName: workspace.targetEaName,
      createdFiles: workspace.createdFiles,
      updatedFiles: workspace.updatedFiles,
      removedFiles: workspace.removedFiles,
      skippedSteps: workspace.skippedSteps,
    },
    mcp: report.mcp,
    systemArchitecture: report.systemArchitecture,
    ontology: report.ontology,
    ontologyValidation: report.ontologyValidation,
    subdiagramViews: report.subdiagramViews,
    neo4j: report.neo4j,
    qeaFullProjection: workspace.qeaFullProjection,
    semanticLifecycle: report.semanticLifecycle,
    semanticState: report.semanticLifecycle && report.semanticLifecycle.state,
    alignment: report.semanticLifecycle && report.semanticLifecycle.alignment,
    reportPath: report.reportPath,
  };
}

function resolveTemplateSourcePath(workspaceRoot) {
  for (const candidate of EA_TEMPLATE_PATH_CANDIDATES) {
    const absolutePath = path.join(workspaceRoot, ...candidate);
    if (fs.existsSync(absolutePath)) {
      return absolutePath;
    }
  }

  const bundledPath = resolveArgoPath(...BUNDLED_EA_TEMPLATE_SEGMENTS);
  if (fs.existsSync(bundledPath)) {
    return bundledPath;
  }

  throw new Error(`Unable to locate EA template. Checked: ${EA_TEMPLATE_PATH_CANDIDATES.map(candidate => candidate.join('/')).join(', ')}, and bundled ${BUNDLED_EA_TEMPLATE_SEGMENTS.join('/')}`);
}

function resolveGraphDefaultSourcePath() {
  const bundledPath = resolveArgoPath(...BUNDLED_GRAPH_DEFAULT_SEGMENTS);
  if (fs.existsSync(bundledPath)) {
    return bundledPath;
  }

  throw new Error(`Unable to locate default SystemArchitecture template. Checked: bundled ${BUNDLED_GRAPH_DEFAULT_SEGMENTS.join('/')}`);
}

function listExistingEaModelFiles(workspaceRoot) {
  let names = [];
  try {
    names = fs.readdirSync(workspaceRoot).filter(name =>
      EA_MODEL_EXTENSIONS.has(path.extname(name).toLowerCase()),
    );
  } catch {
    /* treat an unreadable root as having no EA model file */
  }
  return names.sort();
}

function buildEaTargetFileName(workspaceName) {
  const sanitized = sanitizeFileName(workspaceName) || 'workspace';
  const safeBaseName = WINDOWS_RESERVED_NAMES.has(sanitized.toUpperCase())
    ? `${sanitized}_workspace`
    : sanitized;
  return `${safeBaseName}.qea`;
}

function sanitizeFileName(value) {
  return value
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, '_')
    .replace(/[.\s]+$/g, '')
    .trim();
}

function normalizeRelativePath(value) {
  return String(value).replace(/\\/g, '/');
}

function toolResult(payload, structuredContent = undefined) {
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify(payload, null, 2),
      },
    ],
    ...(structuredContent === undefined ? {} : { structuredContent }),
    isError: payload.status === 'failed',
  };
}

function canonicalInitErrorResult(error) {
  // Workspace-bootstrap faults (e.g. a schema with no default graph) are not
  // semantic-lifecycle secrets and must surface their message to the caller.
  if (error && error.code === 'NO_DEFAULT_GRAPH') {
    return toolResult({
      status: 'failed',
      error: { category: 'WORKSPACE_INIT_FAILED', code: error.code, message: String(error.message) },
    });
  }
  const result = semanticOperatorErrorResult(error);
  if (error.safeSemanticLifecycleMessage !== true) return result;
  const payload = Object.freeze({
    status: 'failed',
    error: Object.freeze({
      ...result.error,
      message: error.message,
    }),
  });
  return Object.freeze({
    ...result,
    ...payload,
    content: Object.freeze([
      Object.freeze({
        type: 'text',
        text: JSON.stringify(payload),
      }),
    ]),
  });
}

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

let rootRequestSeq = 0;
let rootRequestInFlight = false;
let rootRequestTimer = null;
let rootsSettled = false;
const pendingRootRequests = new Map();
const deferredToolCalls = [];

function flushDeferredToolCalls() {
  const pending = deferredToolCalls.splice(0);
  for (const request of pending) {
    void (async () => {
      const response = await handleRequest(request);
      if (response) {
        send(response);
      }
    })();
  }
}

function settleRoots() {
  if (rootsSettled) {
    return;
  }
  rootsSettled = true;
  if (rootRequestTimer) {
    clearTimeout(rootRequestTimer);
    rootRequestTimer = null;
  }
  rootRequestInFlight = false;
  pendingRootRequests.clear();
  flushDeferredToolCalls();
}

function requestRoots() {
  if (rootRequestInFlight || rootsSettled) {
    return;
  }
  rootRequestInFlight = true;
  const id = `argo-roots-${++rootRequestSeq}`;
  rootRequestTimer = setTimeout(() => {
    rootRequestTimer = null;
    rootRequestInFlight = false;
    settleRoots();
  }, 8000);
  pendingRootRequests.set(id, (result) => {
    if (result && Array.isArray(result.roots)) {
      setMcpWorkspaceRoots(result.roots);
    }
    settleRoots();
  });
  send({ jsonrpc: '2.0', id, method: 'roots/list', params: {} });
}

async function handleRequest(request, dependencies = undefined) {
  const { id, method, params } = request;

  if (method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {}, roots: { listChanged: true } },
        serverInfo: {
          name: 'argo',
          version: '1.0.0',
        },
      },
    };
  }

  if (method === 'notifications/initialized') {
    return null;
  }

  if (method === 'notifications/roots/list_changed') {
    setMcpWorkspaceRoots(params && params.roots);
    if (params && Array.isArray(params.roots) && params.roots.length > 0) {
      settleRoots();
    }
    return null;
  }

  if (method === 'tools/list') {
    // Deduplicate tools by name — last writer wins.
    // Priority order: validatorMcp > systemArchitectureMcp > local TOOLS.
    // This ensures zero duplicate tool names in the response, which would
    // cause VS Code's MCP client to silently drop tools.
    const toolMap = new Map();
    for (const tool of [...TOOLS, ...systemArchitectureMcp.TOOLS, ...validatorMcp.TOOLS]) {
      toolMap.set(tool.name, tool);
    }
    return {
      jsonrpc: '2.0',
      id,
      result: { tools: [...toolMap.values()] },
    };
  }

  if (method === 'tools/call') {
    try {
      const progressToken = (params._meta && params._meta.progressToken) || null;
      let activeDependencies = dependencies;
      if (
        !activeDependencies
        && params.name === 'getSystemArchitecture'
        && params.arguments
        && Object.prototype.hasOwnProperty.call(params.arguments, 'query')
        && params.arguments.query
        && !externalQueryRequested(params.name, params.arguments)
      ) {
        activeDependencies = {
          semanticOperatorJourney:
            await systemArchitectureMcp.createDefaultProductionSemanticOperatorJourney({
              repositoryRoot: resolveWorkspaceRoot(params.arguments),
            }),
        };
      }
      const result = await callTool(
        params.name,
        params.arguments || {},
        progressToken,
        activeDependencies,
      );
      return { jsonrpc: '2.0', id, result };
    } catch (error) {
      return {
        jsonrpc: '2.0',
        id,
        result: params.name === 'initializeWorkspace'
          ? canonicalInitErrorResult(error)
          : semanticOperatorErrorResult(error),
      };
    }
  }

  if (method === 'ping') {
    return { jsonrpc: '2.0', id, result: {} };
  }

  return {
    jsonrpc: '2.0',
    id,
    error: {
      code: -32601,
      message: `Method not found: ${method}`,
    },
  };
}

async function main() {
  // Recall-safe warm-up: if the semantic readiness record is not Aligned when the
  // server starts, rebuild the index in the BACKGROUND (async, logged) so the
  // first query rarely pays the multi-second reconstruction. No-op when aligned.
  if (process.env.ARGO_REPO_ROOT && process.env.ARGO_REPO_ROOT.trim() !== '') {
    try {
      require('./graph-rag/mcpCrashDiagnostics.js')
        .installCrashDiagnostics(process.env.ARGO_REPO_ROOT);
    } catch {
      // diagnostics are best-effort; never block server startup
    }
    try {
      require('./graph-rag/semanticAlignmentRunner.js')
        .preheatSemanticAlignment(process.env.ARGO_REPO_ROOT);
    } catch {
      // preheat is best-effort; never block server startup
    }
  }
  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  for await (const line of rl) {
    if (!line.trim()) {
      continue;
    }
    let request;
    try {
      request = JSON.parse(line);
    } catch {
      continue;
    }

    // A JSON-RPC message without a `method` is a response to a server-sent request.
    if (typeof request.method === 'undefined' && request.id !== undefined) {
      const resolver = pendingRootRequests.get(request.id);
      if (resolver) {
        pendingRootRequests.delete(request.id);
        resolver(request.result);
      }
      continue;
    }

    // Workspace-dependent tool calls must wait for roots so the global server
    // targets the current workspace instead of the home directory. When the
    // host runs a trusted per-call session broker (ARGO_WORKSPACE_ROOT_TRUSTED=1:
    // DSH workspace bridge or Cursor preToolUse hook), workspace resolution is
    // supplied per call and must not block on the 8s roots/list timeout.
    const trustedSessionBroker = String(process.env.ARGO_WORKSPACE_ROOT_TRUSTED || '').trim() === '1';
    if (request.method === 'tools/call' && !hasStaticWorkspace() && !trustedSessionBroker && !rootsSettled) {
      deferredToolCalls.push(request);
      continue;
    }

    const response = await handleRequest(request);
    if (response) {
      send(response);
    }
    if ((request.method === 'initialize' || request.method === 'notifications/initialized')
      && !hasStaticWorkspace()
      && !trustedSessionBroker) {
      requestRoots();
    }
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}

module.exports = {
  TOOLS,
  callTool,
  handleRequest,
  initializeWorkspace,
  initializeWorkspaceReport,
  main,
  withCanonicalSemanticInitTestComposition,
};
