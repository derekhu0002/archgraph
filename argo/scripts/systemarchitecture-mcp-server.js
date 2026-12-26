const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { markPhase } = require('./graph-rag/mcpCrashDiagnostics.js');
const readline = require('node:readline');
const crypto = require('node:crypto');

const {
  resolveCallWorkspaceRoot,
} = require('./argo-paths.js');

const {
  buildSemanticRecordText,
} = require('./graph-rag/semanticRecordText.js');
const {
  withGraphWriteLock,
} = require('./graph-write-lock.js');

const DEFAULT_GRAPH_PATH = 'design/KG/SystemArchitecture.json';
const LEGAL_QUERY_PURPOSES = new Set([
  'general',
  'audit',
]);
const FORBIDDEN_RESPONSE_SHAPE_CONTROL_FIELDS = Object.freeze([
  'responseProfile',
  'detail',
  'outputMode',
]);
const FORBIDDEN_RESPONSE_SHAPE_CONTROL_VALUES = new Set([
  'debug',
  'full',
  'evidence',
]);
const FORBIDDEN_RESPONSE_SHAPE_CONTROL_FLAGS = Object.freeze([
  'debug',
  'full',
  'evidence',
]);
const GET_SYSTEM_ARCHITECTURE_OUTPUT_SCHEMA = {
  type: 'object',
  required: ['version', 'mode', 'document', 'query', 'error'],
  properties: {
    version: {
      type: 'string',
      const: '1.0',
      description: 'Version of the typed getSystemArchitecture output contract.',
    },
    mode: {
      type: 'string',
      enum: ['semantic-query', 'error'],
      description: 'Discriminator for the response variant.',
    },
    document: {
      type: ['object', 'null'],
      description: 'Canonical graph snapshot for semantic responses; semantic business-summary responses may use result in the text payload and set this to null; null for errors.',
    },
    query: {
      type: ['object', 'null'],
      properties: {
        purpose: { type: 'string', enum: Array.from(LEGAL_QUERY_PURPOSES) },
        intent: { type: 'string' },
        subject: { type: 'string' },
        mode: { type: 'string', enum: ['semantic-query'] },
        semanticRetrieval: { type: 'string', enum: ['invoked'] },
      },
      additionalProperties: true,
      description: 'Normalized explicit query metadata; null for errors.',
    },
    error: {
      oneOf: [
        {
          type: 'object',
          required: ['category', 'message'],
          properties: {
            category: { type: 'string' },
            message: { type: 'string' },
            action: { type: 'string' },
            fullSnapshotFallback: { type: 'boolean' },
            state: { type: ['string', 'null'] },
            canonicalVersion: { type: ['string', 'null'] },
            contentVersion: { type: ['string', 'null'] },
            indexVersion: { type: ['string', 'null'] },
            completedChannels: { type: 'array', items: { type: 'string' } },
            missingChannels: { type: 'array', items: { type: 'string' } },
            mismatchedChannels: { type: 'array', items: { type: 'string' } },
          },
          additionalProperties: false,
        },
        { type: 'null' },
      ],
      description: 'Stable typed error details; null for successful responses.',
    },
  },
  oneOf: [
    {
      properties: {
        mode: { const: 'semantic-query' },
        document: { type: ['object', 'null'] },
        query: { type: 'object' },
        error: { type: 'null' },
      },
    },
    {
      properties: {
        mode: { const: 'error' },
        document: { type: 'null' },
        query: { type: 'null' },
        error: {
          type: 'object',
          required: ['category', 'message'],
        },
      },
    },
  ],
  additionalProperties: false,
};
const SCHEMA_PATH_CANDIDATES = [
  '.argo/schema/SystemArchitecture.schema.json',
];
const W31_LIVE_OPT_IN = 'ARGO_W31_LIVE_MUTATION_VECTOR_E2E';
const LIVE_PROVIDER_OPT_IN = 'ARGO_LIVE_PROVIDER_E2E';
const W31_APPROVED_PROFILE = Object.freeze({
  approvedByHuman: true,
  provider: 'alibaba-cloud-model-studio-openai-compatible-cn-beijing',
  baseUrl: 'https://llm-clids9mqc5o1mbvb.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
  model: 'qwen3.7-text-embedding',
  version: 'qualification-2026-07-25',
  dimensions: 1536,
  source: 'explicit-human-approval',
});

const {
  validateGraphSemantics,
  validateArchiMateEndpointMatrix,
  validateViewElementLimits,
  validateAttributeContracts,
} = require('./graph-semantics.js');
const {
  runValidationExtensions,
} = require('./validation-extensions.js');
const {
  loadSchemaBundleAndOntology,
  resolveSchemaBundle,
  resolveTypeEnums,
  withPrincipleIndexPresence,
} = require('./schema-bundle.js');
const {
  createProductionGraphRagRuntime,
} = require('./graph-rag/productionGraphRagRuntime.js');
const {
  createDefaultSemanticRetrieval,
} = require('./graph-rag/defaultSemanticRetrieval.js');
const {
  createProductionSemanticOperatorJourney,
} = require('./graph-rag/semanticOperatorJourney.js');
const {
  semanticOperatorErrorResult,
} = require('./graph-rag/semanticOperatorError.js');
const {
  resolveApprovedLiveConfiguration,
} = require('./graph-rag/liveEmbeddingProviderConfig.js');
const {
  buildDefaultSemanticConfiguration,
} = require('./graph-rag/semanticInitConfiguration.js');
const {
  createLiveEmbeddingProviderClient,
} = require('./graph-rag/liveEmbeddingProviderClient.js');
const {
  createProductionSemanticReadinessStore,
} = require('./graph-rag/mutationEmbeddingVectorLifecycle.js');
const {
  DEFAULT_GRAPH_PATH: NEO4J_DEFAULT_GRAPH_PATH,
  assertReadOnlyCypher,
  buildGraphKey,
  buildNeo4jGraphSchema,
  readArchitectureDocument,
  recoverNeo4jSyncIfNeeded,
  runNeo4jCypherQuery,
  syncArchitectureToNeo4j,
  verifyArchitectureSync,
} = require('./neo4j-system-architecture-store.js');

const losslessWriteGate = require('./lossless-write-gate.js');
const { EXTERNAL_READ_TOOLS } = require('./external-graph-query.js');

const HANDLED_MUTATION_TYPES = new Set([
  'addElement',
  'updateElement',
  'removeElement',
  'addRelationship',
  'updateRelationship',
  'removeRelationship',
  'addView',
  'updateView',
  'removeView',
]);

const TOOLS = [
  {
    name: 'getSystemArchitecture',
    description: 'Read-only intent architecture access via semantic query. One field is enough: query.intent (a natural-language intent); purpose defaults to "general". Pass purpose:"audit" + subject only for strict proof-closure reads. Then use the returned element ids with getIntentElementContext for focused dependency context. Full-graph snapshot access is not exposed.',
    inputSchema: {
      type: 'object',
      required: ['query'],
      properties: {
        architecturePath: { type: 'string', description: `Default: ${DEFAULT_GRAPH_PATH}` },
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
                  enum: Array.from(LEGAL_QUERY_PURPOSES),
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
    outputSchema: GET_SYSTEM_ARCHITECTURE_OUTPUT_SCHEMA,
  },
  {
    name: 'getIntentElementContext',
    description: 'read-only query that returns an intent subgraph context for one element. Uses ArchiMate semantic dependency traversal with dependencyDepth and dependentDepth, preserving native subgraph elements, relationships, and views. Output is bounded by maxBytes (default ARGO_CONTEXT_MAX_BYTES or 32000): beyond it non-focus members degrade to identity (id/type/name) and a complete id manifest is returned under truncation, so the host never silently cuts the payload. On a large/hub element leave includeAttributes/includeTestcases off (they are the ledger and can dominate the size) and prefer queryNeo4jGraph to locate ids, then read them narrowly.',
    inputSchema: intentElementContextInputSchema(),
  },
  {
    name: 'getArchitectureViewContext',
    description: 'read-only query that resolves one view by view_id into its complete membership: the view object, every member element (from included_elements), every member relationship (from included_relationships), the parent element, and optionally child sub-views declared by member elements. Resolves ids into full canonical objects instead of returning raw id lists. Output is bounded by maxBytes (default ARGO_CONTEXT_MAX_BYTES or 32000): beyond it members degrade to identity (id/type/name) with a complete id manifest under truncation. Optional includeEaGeometry (default false) additionally returns the EA diagram geometry of the resolved view: element boxes plus each connector ROUTE (t_diagramlinks.Path as `path` + parsed `points`, with the non-route Geometry override kept separately under `geometry`).',
    inputSchema: viewContextInputSchema(),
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
    description: 'Use for one element. Creates a new element or adds an existing element to view_ids. view_ids is required so elements never exist outside views. element.id is OPTIONAL: omit it and the server auto-allocates a unique id (returned in the result); provide it to pin a specific id (must not collide with a different element). Set dryRun to preview without writing.',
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
        dryRun: { type: 'boolean', description: 'When true, validates and returns the result without writing to the graph. Default: false.' },
        architecturePath: { type: 'string', description: `Default: ${DEFAULT_GRAPH_PATH}` },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'updateArchitectureElement',
    description: 'Use for one global element metadata patch. Does not change view membership. Element id and type are immutable; remove and re-add to change them. patch.attributes is a targeted merge: single-valued attributes upsert by name; multi-valued ledgers (e.g. commit) upsert by name+value — a new value appends a new entry, re-registering the same value updates its description; {name, op:"remove"} (optionally with value) deletes the matching entries; attributes NOT mentioned are preserved — updating one attribute never wipes out the others. Set dryRun to preview without writing.',
    inputSchema: {
      type: 'object',
      required: ['id', 'patch'],
      properties: {
        id: { type: 'string' },
        patch: { type: 'object' },
        dryRun: { type: 'boolean', description: 'When true, validates and returns the result without writing to the graph. Default: false.' },
        architecturePath: { type: 'string', description: `Default: ${DEFAULT_GRAPH_PATH}` },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'removeArchitectureElement',
    description: 'Use for one element removal. With view_ids, removes only from those views and cascades related relationships in the same views; without view_ids, removes from all views and the graph. Set dryRun to preview without writing.',
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: {
        id: { type: 'string' },
        view_ids: { type: 'array', minItems: 1, items: { type: 'string' } },
        dryRun: { type: 'boolean', description: 'When true, validates and returns the result without writing to the graph. Default: false.' },
        architecturePath: { type: 'string', description: `Default: ${DEFAULT_GRAPH_PATH}` },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'addArchitectureRelationship',
    description: 'Use for one relationship. Creates a new relationship or adds an existing relationship to view_ids. relationship.type is the ArchiMate 3.2 relationship type and is validated against endpoint element types. relationship.id is OPTIONAL: omit it and the server auto-allocates a unique id (returned in the result). Set dryRun to preview without writing.',
    inputSchema: {
      type: 'object',
      required: ['relationship', 'view_ids'],
      properties: {
        relationship: { type: 'object' },
        view_ids: { type: 'array', minItems: 1, items: { type: 'string' } },
        onConflict: { type: 'string', enum: ['reuse', 'allowDuplicate'], description: 'Dedup policy (default reuse). reuse: find-or-create — attach an existing exact (source, type, target, name) match. allowDuplicate: create anyway, requires a justification.' },
        justification: { type: 'string', description: 'Required when onConflict is allowDuplicate.' },
        dryRun: { type: 'boolean', description: 'When true, validates and returns the result without writing to the graph. Default: false.' },
        architecturePath: { type: 'string', description: `Default: ${DEFAULT_GRAPH_PATH}` },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'updateArchitectureRelationship',
    description: 'Use for one global relationship metadata patch, such as name, statement, source_name, or target_name. Relationship id and type are immutable; remove and re-add to change them. Set dryRun to preview without writing.',
    inputSchema: {
      type: 'object',
      required: ['id', 'patch'],
      properties: {
        id: { type: 'string' },
        patch: { type: 'object' },
        dryRun: { type: 'boolean', description: 'When true, validates and returns the result without writing to the graph. Default: false.' },
        architecturePath: { type: 'string', description: `Default: ${DEFAULT_GRAPH_PATH}` },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'removeArchitectureRelationship',
    description: 'Use for one relationship removal. With view_ids, removes only from those views; without view_ids, removes from all views and deletes it from the graph. Set dryRun to preview without writing.',
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: {
        id: { type: 'string' },
        view_ids: { type: 'array', minItems: 1, items: { type: 'string' } },
        dryRun: { type: 'boolean', description: 'When true, validates and returns the result without writing to the graph. Default: false.' },
        architecturePath: { type: 'string', description: `Default: ${DEFAULT_GRAPH_PATH}` },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'addArchitectureView',
    description: 'Use for one view. The graph must have exactly one top-level view named SystemArchitecture; all sub-views must attach to an element with parent_element_id. view.view_id is OPTIONAL: omit it and the server auto-allocates a unique view_id (returned in the result). Set dryRun to preview without writing.',
    inputSchema: {
      type: 'object',
      required: ['view'],
      properties: {
        view: { type: 'object' },
        onConflict: { type: 'string', enum: ['reuse', 'allowDuplicate'], description: 'Dedup policy (default reuse). reuse: attach an existing exact (parent, view name) match. allowDuplicate: create anyway, requires a justification.' },
        justification: { type: 'string', description: 'Required when onConflict is allowDuplicate.' },
        dryRun: { type: 'boolean', description: 'When true, validates and returns the result without writing to the graph. Default: false.' },
        architecturePath: { type: 'string', description: `Default: ${DEFAULT_GRAPH_PATH}` },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'updateArchitectureView',
    description: 'Use for one view metadata or membership patch. Keep the one top-level view named SystemArchitecture and attach sub-views to parent elements. Set dryRun to preview without writing.',
    inputSchema: {
      type: 'object',
      required: ['view_id', 'patch'],
      properties: {
        view_id: { type: 'string' },
        patch: { type: 'object' },
        dryRun: { type: 'boolean', description: 'When true, validates and returns the result without writing to the graph. Default: false.' },
        architecturePath: { type: 'string', description: `Default: ${DEFAULT_GRAPH_PATH}` },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'removeArchitectureView',
    description: 'Use for one view removal. After removal, every remaining element and relationship must still belong to at least one view. Set dryRun to preview without writing.',
    inputSchema: {
      type: 'object',
      required: ['view_id'],
      properties: {
        view_id: { type: 'string' },
        dryRun: { type: 'boolean', description: 'When true, validates and returns the result without writing to the graph. Default: false.' },
        architecturePath: { type: 'string', description: `Default: ${DEFAULT_GRAPH_PATH}` },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'queryNeo4jGraph',
    description: 'Run a read-only Cypher query against the Neo4j structural projection of the intent architecture, or request the projection schema so an agent can construct its own Cypher. Pass {schema: true} to return node labels, relationship types, property keys, and the legal element/relationship type enums of the workspace-resolved schema bundle. Pass {cypher: "..."} to execute a read-only query; scope it with {graphKey: $graphKey}. Write clauses (CREATE/MERGE/DELETE/SET/REMOVE/DROP/LOAD CSV/FOREACH/IN TRANSACTIONS) are rejected.',
    inputSchema: {
      type: 'object',
      properties: {
        architecturePath: { type: 'string', description: `Default: ${DEFAULT_GRAPH_PATH}` },
        cypher: { type: 'string', description: 'Read-only Cypher query to execute. Use $graphKey to scope to the current architecture graph, e.g. MATCH (e:Element {graphKey: $graphKey}) RETURN e.id, e.name.' },
        schema: { type: 'boolean', description: 'When true, return the Neo4j projection schema instead of running a Cypher query.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'memory_search',
    description: 'Semantic memory search: retrieve the user\'s memory by natural-language query. Runs embedding-based semantic retrieval (memory-retrieval purpose) over the intent graph and returns the top-k relevant memory items (id, name, type, similarity score, and a description excerpt with its full length). Each hit is a lightweight card: to keep the tool result compact, description is truncated to max_desc_len characters (default 800) and the full text length is reported as description_length. To read the full text of a hit, call getIntentElementContext with its id. Agents SHOULD call this tool to look up the user\'s memory before answering a question about the user AND before starting a task that may depend on prior decisions or lessons.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Natural-language query describing the user memory to retrieve.' },
        top_k: { type: 'integer', description: 'Optional max number of hits to return (default 8).' },
        max_desc_len: { type: 'integer', description: 'Optional max characters of description to return per hit. Default 800. Use 0 for the full description, or -1 to omit description and return only the length.' },
        architecturePath: { type: 'string', description: `Default: ${DEFAULT_GRAPH_PATH}` },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'qea_read_model',
    description: 'When the human discusses, or asks you to inspect, review, or analyze, a design draft, sketch, or work-in-progress model in the workspace EA model (the saved .qea working model - e.g. human-drawn or unanchored content, or a co-edited draft not yet in the canonical architecture graph), call this tool to read its SEMANTICS. Resolve a package, element, relationship, or diagram by its EA GUID (or element/diagram name locator with context:true). Element/relationship reads return full semantics (description, status, attributes, taggedValues, endpoints). Package reads return a COMPACT INDEX by default (packages, element identity, relationship endpoints, diagram summaries - no embedded diagram contents; pass detail:"full" only when the whole package is truly needed). For a large draft first scan, use kind:"package" + detail:"digest" with budgetTokens (optional; default 2000 tokens, ~4 chars/token, minimum 200) to get a bounded orientation payload (working-model skeleton counts, diagnostics, top hubs/types, and per-diagram cards within budget; exhausted/omitted flags tell what is not included); guid is optional for digest and scopes to a package subtree when provided. Diagram reads return semantic membership + relationships only (NO geometry/routes/layoutHealth - read those with qea_read_layout). Locate names first with qea_find. For iterative human-agent review keep the last draftRevision as a session-only cursor: call qea_read_changes(since=cursor) first; when baselineKnown:false do not ask the human, run the budgeted digest first scan and adopt its draftRevision. Pass sessionId (or set ARGO_QEA_SESSION_ID) on the call that produces the cursor when the baseline must survive a process restart within one logical session (session-scoped sidecar, cleared by qea_read_changes endSession or TTL/evict). Set context:true for an element or diagram to reuse the standard architecture context traversal/resolution on the live .qea draft snapshot (locate by guid/id/alias/name; descendantDepth/includeSubviews/includeChildViews; bounded subgraph/view-context shape). Each object reports whether it is a canonical projection (read-only here) or QEA working-model content. Every response carries draftRevision. For canonical architecture questions use getSystemArchitecture / getIntentElementContext / queryNeo4jGraph instead. The caller never supplies SQL.',
    inputSchema: {
      type: 'object', required: ['kind'],
      properties: {
        kind: { type: 'string', enum: ['package','element','relationship','diagram'] },
        detail: { type: 'string', enum: ['index','full','digest'], description: 'Optional detail level: package/diagram default index (compact semantic/index view); full returns the complete legacy shape including geometry/routes where applicable; package + digest returns a budgeted first-scan orientation (skeleton + diagram cards) bounded by budgetTokens.' },
        budgetTokens: { type: 'integer', description: 'For kind:"package" + detail:"digest" only: output budget in approximate tokens (4 chars/token), default 2000, minimum 200. The response is bounded and reports budget.exhausted plus included/omitted counts.' },
        sessionId: { type: 'string', description: 'Optional session-scoped baseline key for one logical session across tool calls/processes (fallback env ARGO_QEA_SESSION_ID). Pass the same value on the call that produces the cursor and on qea_read_changes; with it the baseline snapshot is persisted to the execution-environment sidecar (.argo/temp/qea-session-cache under the workspace, keyed by a hash of sessionId, TTL/evict pruned) so the next process can compute an exact delta. Omit for process-memory-only behavior.' },
        guid: { type: 'string', description: 'EA GUID of a package, element, relationship, or diagram (object read; also an element/view locator in context mode).' },
        id: { type: 'string', description: 'Optional element id or view_id locator for context mode.' },
        alias: { type: 'string', description: 'Optional element alias locator for context mode.' },
        name: { type: 'string', description: 'Optional exact element or view name locator for context mode.' },
        elementId: { type: 'string', description: 'Alias for id in element context mode.' },
        elementName: { type: 'string', description: 'Alias for name in element context mode.' },
        view_id: { type: 'string', description: 'View id locator for diagram context mode.' },
        view_name: { type: 'string', description: 'View name locator for diagram context mode.' },
        context: { type: 'boolean', description: 'For element or diagram: reuse the shared architecture context traversal/context builder on the .qea draft snapshot.' },
        profile: { type: 'string', enum: ['implementation-design','coding-repair','audit','generic-agent'], description: 'Element context profile; default generic-agent.' },
        dependencyDepth: { type: 'number', description: 'Element context dependency depth; default 2.' },
        dependentDepth: { type: 'number', description: 'Element context dependent depth; default 1.' },
        associationDepth: { type: 'number', description: 'Element context association depth; default 1.' },
        associationNeighborDependencyDepth: { type: 'number', description: 'Element context optional dependency expansion from association neighbors; default 0.' },
        descendantDepth: { type: 'number', description: 'Element context: include nested descendant elements through the parent hierarchy up to this depth (default 0).' },
        includeSubviews: { type: 'boolean', description: 'Element context: include views whose parent_element_id is an included element (attached views/diagrams).' },
        includeParentElement: { type: 'boolean', description: 'Diagram context: default true.' },
        includeChildViews: { type: 'boolean', description: 'Diagram context: include child views declared by member elements through subdiagram_views.' },
        includeAttributes: { type: 'boolean', description: 'Include attributes in context reads (default false, same as canonical readers).' },
        includeTestcases: { type: 'boolean', description: 'Include testcases in context reads (default false).' },
        includeEaGeometry: { type: 'boolean', description: 'Diagram context: optional EA geometry (same as canonical view context).' },
        maxBytes: { type: 'number', description: 'Optional context output budget in UTF-8 bytes (same semantics as canonical readers).' },
      }, additionalProperties: false,
    },
  },
  {
    name: 'qea_apply_mutations',
    description: 'When the human asks you to record, revise, or clean up a design draft or working model in the workspace EA model (elements, relationships, or diagrams/views in the saved .qea model) - e.g. while discussing or reviewing a design draft - call this tool; prefer dryRun:true to preview first. Supports add/update/remove for elements and relationships plus add/update/remove for diagrams (EA views). Locator fields: updateElement/updateRelationship/removeElement/removeRelationship target the element/relationship via guid; updateDiagram/removeDiagram target the diagram via guid or diagramGuid (aliases); addExistingElementToDiagram/addExistingRelationshipToDiagram/removeExistingElementFromDiagram/removeExistingRelationshipFromDiagram/setDiagramLayout/layoutDiagram require diagramGuid for the diagram plus guid for the element/relationship where applicable. Use addExistingElementToDiagram / addExistingRelationshipToDiagram to place existing model objects (including canonical-projection objects) onto a diagram without copying them; removeExistingElementFromDiagram / removeExistingRelationshipFromDiagram detach that diagram membership only (the model objects remain; removal requires acknowledgeLoss). Element deletion refuses while relationships remain. Every removal requires acknowledgeLoss and returns a semantic snapshot. Layout: updateDiagram patches metadata only; geometry is set explicitly with setDiagramLayout (element boxes and connector route points/path/geometry) and arranged automatically with layoutDiagram (mode relayout recomputes a deterministic layered layout from relationship direction; mode placeMissing only places members without geometry; relayout clears stale connector bend paths). Added elements/relationships without geometry are auto-placed into a free deterministic slot instead of stacking at the origin. Layout goal: human-readable diagrams - keep each view scoped, decompose with composition/aggregation hierarchy and multiple layered views rather than cramming elements; check layoutHealth in the response/read. Canonical-projection objects and diagrams are read-only and must be changed through ARGO canonical graph mutations. Writes are transactional; dryRun previews then rolls back. The caller never supplies SQL.',
    inputSchema: {
      type: 'object', required: ['mutations'],
      properties: {
        dryRun: { type: 'boolean', description: 'Run the semantic mutations in a transaction and roll them back; default false.' },
        sessionId: { type: 'string', description: 'Optional session-scoped baseline key for one logical session across tool calls/processes (fallback env ARGO_QEA_SESSION_ID); persists the resulting snapshot baseline in the execution-environment sidecar for cross-process delta continuity.' },
        mutations: { type: 'array', minItems: 1, items: { type: 'object', required: ['type'], properties: {
          type: { type: 'string', enum: ['addElement','updateElement','removeElement','addRelationship','updateRelationship','removeRelationship','addDiagram','updateDiagram','removeDiagram','addExistingElementToDiagram','removeExistingElementFromDiagram','addExistingRelationshipToDiagram','removeExistingRelationshipFromDiagram','setDiagramLayout','layoutDiagram'] },
          packageGuid: { type: 'string' }, guid: { type: 'string' }, patch: { type: 'object' }, diagramGuid: { type: 'string' },
          acknowledgeLoss: { type:'boolean', description:'Confirm after reviewing an intentional shortening of existing names or descriptions.' },
          lossJustification: { type:'string', description:'Required when an intentional shortening removes most of a long value.' },
          geometry: { type: 'object', properties:{left:{type:'number'},top:{type:'number'},right:{type:'number'},bottom:{type:'number'}}, additionalProperties:false },
          mode: { type: 'string', enum: ['relayout','placeMissing'], description: 'layoutDiagram mode: relayout (default) recomputes every member box; placeMissing only places members without geometry.' },
          layout: { type: 'object', description: 'setDiagramLayout payload: explicit element boxes and connector routes.', properties: {
            elements: { type: 'array', items: { type: 'object', required: ['guid','geometry'], properties: { guid:{type:'string'}, geometry:{type:'object',properties:{left:{type:'number'},top:{type:'number'},right:{type:'number'},bottom:{type:'number'}},additionalProperties:false} }, additionalProperties:false } },
            relationships: { type: 'array', items: { type: 'object', required: ['guid'], properties: { guid:{type:'string'}, path:{type:'string'}, points:{type:'array',items:{type:'object',properties:{x:{type:'number'},y:{type:'number'}},additionalProperties:false}}, geometry:{type:'string'} }, additionalProperties:false } },
          }, additionalProperties:false },
          element: { type: 'object', properties: { name:{type:'string'},type:{type:'string'},description:{type:'string'},status:{type:'string'},alias:{type:'string'} }, additionalProperties:false },
          relationship: { type: 'object', properties: { name:{type:'string'},type:{type:'string'},description:{type:'string'},sourceGuid:{type:'string'},targetGuid:{type:'string'} }, additionalProperties:false },
          diagram: { type: 'object', properties: { name:{type:'string'},type:{type:'string'},description:{type:'string'} }, additionalProperties:false },
        }, additionalProperties:false } },
      }, additionalProperties: false,
    },
  },
  {
    name: 'qea_read_layout',
    description: 'Read-only LAYOUT/GEOMETRY of a workspace .qea draft diagram: element boxes (left/top/right/bottom), relationship routes (path/points/edge, raw EA geometry only with raw:true), canonical-projection readOnly flag, and layoutHealth (overlaps, missing geometry, view-size warnings). Use this whenever the human moves an element/relationship or asks about layout/readability; use qea_read_model for semantic content. Locate the diagram by diagramGuid/guid or exact name (use qea_find to find diagrams). healthOnly:true returns only layoutHealth (tiny). Every response carries draftRevision.',
    inputSchema: {
      type: 'object',
      properties: {
        diagramGuid: { type: 'string', description: 'EA GUID of the diagram.' },
        guid: { type: 'string', description: 'Alias for diagramGuid.' },
        name: { type: 'string', description: 'Exact diagram name (when GUID is unknown).' },
        view_name: { type: 'string', description: 'Alias for name.' },
        healthOnly: { type: 'boolean', description: 'When true return only diagram identity + layoutHealth (no element boxes or routes).' },
        raw: { type: 'boolean', description: 'When true include the raw EA layout geometry string on each relationship route.' },
        sessionId: { type: 'string', description: 'Optional session-scoped baseline key for one logical session across tool calls/processes (fallback env ARGO_QEA_SESSION_ID); persists the snapshot baseline in the execution-environment sidecar.' },
      }, additionalProperties: false,
    },
  },
  {
    name: 'qea_apply_layout',
    description: 'Write LAYOUT for a workspace .qea draft diagram without touching semantics: either layoutDiagram (mode: relayout recomputes a deterministic layered layout from relationship direction; placeMissing only places members without geometry; relayout clears stale connector bend paths) or setDiagramLayout (explicit element boxes and connector routes via layout.elements / layout.relationships). Returns a lean ack (diagram, operation, moved/elements/relationships) plus resulting layoutHealth. dryRun previews and rolls back. Canonical-projection diagrams are read-only. Use qea_apply_mutations for semantic changes. The caller never supplies SQL.',
    inputSchema: {
      type: 'object', required: ['diagramGuid'],
      properties: {
        diagramGuid: { type: 'string', description: 'EA GUID of the draft diagram to adjust.' },
        dryRun: { type: 'boolean', description: 'When true validates and returns the result without writing. Default: false.' },
        sessionId: { type: 'string', description: 'Optional session-scoped baseline key for one logical session across tool calls/processes (fallback env ARGO_QEA_SESSION_ID); persists the resulting snapshot baseline in the execution-environment sidecar.' },
        mode: { type: 'string', enum: ['relayout','placeMissing'], description: 'Run layoutDiagram with this mode (relayout default layout; placeMissing only places members without geometry).' },
        layout: { type: 'object', description: 'setDiagramLayout payload: explicit element boxes and connector routes (mutually exclusive with mode).', properties: {
          elements: { type: 'array', items: { type: 'object', required: ['guid','geometry'], properties: { guid:{type:'string'}, geometry:{type:'object',properties:{left:{type:'number'},top:{type:'number'},right:{type:'number'},bottom:{type:'number'}},additionalProperties:false} }, additionalProperties:false } },
          relationships: { type: 'array', items: { type: 'object', required: ['guid'], properties: { guid:{type:'string'}, path:{type:'string'}, points:{type:'array',items:{type:'object',properties:{x:{type:'number'},y:{type:'number'}},additionalProperties:false}}, geometry:{type:'string'} }, additionalProperties:false } },
        }, additionalProperties:false },
      }, additionalProperties: false,
    },
  },
  {
    name: 'qea_find',
    description: 'Fast locator over the workspace .qea draft: case-insensitive substring match on name/alias (or exact EA GUID) across elements, relationships, diagrams, and packages. Returns minimal identity only (GUID/name/type, endpoints for relationships, provenance) so you can resolve what the human means in one call, then call qea_read_model (semantics), qea_read_layout (geometry), or qea_read_changes (what changed). Every response carries draftRevision.',
    inputSchema: {
      type: 'object', required: ['query'],
      properties: {
        query: { type: 'string', description: 'Substring of a name/alias (case-insensitive) or an exact EA GUID.' },
        kind: { type: 'string', enum: ['all','package','element','relationship','diagram'], description: 'Optional object kind filter; default all.' },
        limit: { type: 'integer', description: 'Maximum matches to return (default 20); exact matches sort first.' },
        sessionId: { type: 'string', description: 'Optional session-scoped baseline key for one logical session across tool calls/processes (fallback env ARGO_QEA_SESSION_ID); persists the snapshot baseline in the execution-environment sidecar.' },
      }, additionalProperties: false,
    },
  },
  {
    name: 'qea_read_changes',
    description: 'Incremental draft change feed: pass since=<draftRevision from an earlier QEA tool response> to receive only added/updated/removed working-model elements, relationships, diagrams, packages, element placements (moved boxes) and relationship routes changed since that revision, with minimal field-level differences (scalars as from/to; array fields such as diagram members/links as added/removed). The cursor is kept by the caller; the baseline snapshot is cached in memory for the current server process and, when sessionId (or ARGO_QEA_SESSION_ID) is supplied, persisted in the execution-environment sidecar (.argo/temp/qea-session-cache under the workspace, keyed by a hash of sessionId, TTL/evict pruned, session-isolated) so a new process in the same logical session can still compute an exact delta (baselineSource reports memory / session-sidecar / revision-match). If since equals the current draftRevision, unchanged:true is returned even without a cached baseline. Call with endSession:true + sessionId to clear that session cache immediately. If the baseline is unknown/evicted it returns baselineKnown:false with reset guidance instead of a full dump: do not ask the human, run qea_read_model(kind:"package", detail:"digest", budgetTokens:<n>) as the budgeted first scan and adopt its draftRevision as the new session cursor. Pass includeLayout:false for semantic review to exclude layout-element/layout-relationship entries (the response reports semanticUnchanged and layoutChangesOmitted; use includeLayout:true/default only when layout is the subject). Working-model only (canonical-projection objects are excluded from the delta).',
    inputSchema: {
      type: 'object',
      properties: {
        since: { type: 'string', description: 'draftRevision returned by a previous QEA tool call.' },
        includeLayout: { type: 'boolean', description: 'Default true. When false, layout-element and layout-relationship changes are omitted (semantic review); layoutChangesOmitted reports how many were filtered.' },
        sessionId: { type: 'string', description: 'Optional session-scoped baseline key for one logical session across tool calls/processes (fallback env ARGO_QEA_SESSION_ID). Pass the same value on the calls that produce and consume the cursor to persist/load the baseline snapshot in the execution-environment sidecar; session ids are isolated.' },
        endSession: { type: 'boolean', description: 'With sessionId (or ARGO_QEA_SESSION_ID): immediately clear that session\'s cached baselines (memory + sidecar) and return sessionEnded:true.' },
      }, additionalProperties: false,
    },
  },
  {
    name: 'qea_semantic_search',
    description: 'Read-only semantic + full-text (hybrid) search over the workspace .qea draft working model (human-drawn drafts and externally edited working-model content). Runs the query embedding through the SAME embedding provider/profile and query-instruction composer as the canonical semantic retrieval, queries the draft-only Neo4j semantic index (vector + full-text/BM25) per channel (elements/relationships/diagrams), fuses them with the canonical RRF weights/knobs (ARGO_SEMANTIC_HYBRID_VECTOR_WEIGHT / _LEXICAL_WEIGHT / _RRF_K; rerank stays behind canonical ARGO_SEMANTIC_RERANK), applies canonical-purpose threshold semantics (purpose general/memory loose, audit strict; same ARGO_SEMANTIC_*_THRESHOLD env names, overridable via thresholds), and expands semantic seeds structurally (1-2 relationship hops, composition/aggregation hierarchy, containing diagram members; parameterizable) into compact cards (ea_guid/name/type/kind/score/snippet/provenance + structural reason). Scope to a package subtree or one diagram. Layout geometry/routes are never part of the result (use qea_read_layout). Returns draftRevision, explicit freshness (fresh/stale/not-indexed/unknown), explicit coverage + truncated flags (never silent truncation), and degraded reasons when embedding or the draft index is unavailable (falls back to lexical over the .qea snapshot + structure). Use qea_read_model / qea_find / qea_read_changes for exact record reads, lookup, and change sync; use canonical getSystemArchitecture for the canonical graph.',
    inputSchema: {
      type: 'object', required: ['intent'],
      properties: {
        intent: { type: 'string', description: 'Natural-language retrieval intent/question over the .qea draft working model.' },
        purpose: { type: 'string', enum: ['general','memory','audit'], description: 'Threshold profile: general/memory = loose (canonical default 0.55), audit = strict (canonical default 0.8).' },
        scope: { type: 'object', description: 'Optional scope restriction object: {kind:"package"|"diagram", guid} or {packageGuid} / {diagramGuid}.', properties: { kind: { type: 'string', enum: ['package','diagram'] }, guid: { type: 'string' }, packageGuid: { type: 'string' }, diagramGuid: { type: 'string' } }, additionalProperties: false },
        packageGuid: { type: 'string', description: 'Shorthand for scope={kind:"package", guid}. Restricts results to the package subtree.' },
        diagramGuid: { type: 'string', description: 'Shorthand for scope={kind:"diagram", guid}. Restricts results to the diagram and its members/links.' },
        topK: { type: 'integer', description: 'Max semantic seeds returned (default ARGO_SEMANTIC_TOP_K or 8).' },
        maxCards: { type: 'integer', description: 'Max total cards including structural expansion (default 24).' },
        maxBytes: { type: 'integer', description: 'Optional serialized cards byte budget; when exceeded cards are trimmed and coverage.truncated/truncationReasons report it.' },
        hybrid: { type: 'boolean', description: 'Fuse vector + full-text with canonical RRF (default true). Pass false for vector-only when embedding and index are available.' },
        rerank: { type: 'boolean', description: 'Pass false to disable rerank; canonical ARGO_SEMANTIC_RERANK=1 still gates whether rerank runs.' },
        expandHops: { type: 'integer', description: 'Structural relationship hops from semantic seeds (0-2, default 1).' },
        includeHierarchy: { type: 'boolean', description: 'Include composition/aggregation parent-child neighbors (default true).' },
        includeDiagrams: { type: 'boolean', description: 'Include diagrams containing seed objects (default true).' },
        includeDiagramMembers: { type: 'boolean', description: 'Include co-members of containing diagrams (default true).' },
        structure: { type: 'boolean', description: 'Set false to disable all structural expansion.' },
        thresholds: { type: 'object', description: 'Optional threshold overrides: a number or an object keyed by channel / memory|audit.' },
        snippetLength: { type: 'integer', description: 'Max snippet characters per card (default 200).' },
        sessionId: { type: 'string', description: 'Optional session-scoped key for snapshot sidecar caching (auto-populated by the host cost collector).' },
      }, additionalProperties: false,
    },
  },
];

// Every tool accepts an optional per-call `workspaceRoot` (absolute path,
// honored unconditionally when provided). The DeepSeek Harness bridge injects
// the current session's workspace directory here automatically.
const WORKSPACE_ROOT_PARAM = Object.freeze({
  type: 'string',
  description:
    'Optional absolute workspace root for this call. When provided it is used as-is; otherwise the server launch directory is used.',
});
// Cross-project graph query: the 5 read tools accept an optional `projectId`;
// provided => routed to the federation center, omitted => the local workspace.
const PROJECT_ID_PARAM = Object.freeze({
  type: 'string',
  description:
    'Optional external project id. When provided, the query is routed to the federation center to read that project\'s graph (this project must be registered in .argo/federation.json); omitted = the local workspace (unchanged).',
});
// Lossless write gate: every update/remove helper accepts an explicit loss
// acknowledgement (see lossless-write-gate.js). add* is purely additive and is
// left alone. Without the acknowledgement a shrinking text edit or a destructive
// removal is blocked at the buildMutationResult funnel.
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
  const inputSchema = tool && tool.inputSchema;
  if (!inputSchema || inputSchema.type !== 'object' || !inputSchema.properties) continue;
  if (!Object.prototype.hasOwnProperty.call(inputSchema.properties, 'workspaceRoot')) {
    inputSchema.properties.workspaceRoot = WORKSPACE_ROOT_PARAM;
  }
  if (EXTERNAL_READ_TOOLS.has(tool.name) && !Object.prototype.hasOwnProperty.call(inputSchema.properties, 'projectId')) {
    inputSchema.properties.projectId = PROJECT_ID_PARAM;
  }
  if (tool.name && /^(update|remove)Architecture/.test(tool.name)) {
    for (const [key, value] of Object.entries(LOSS_ACK_INPUT_PROPS)) {
      if (!Object.prototype.hasOwnProperty.call(inputSchema.properties, key)) {
        inputSchema.properties[key] = value;
      }
    }
  }
}

function intentElementContextInputSchema() {
  return {
    type: 'object',
    properties: {
      architecturePath: { type: 'string', description: `Default: ${DEFAULT_GRAPH_PATH}` },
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
      includeAttributes: { type: 'boolean', description: 'Default: false. Include `attributes` (commit/session/release ledgers) verbatim. Omitted by default from this structural read; the focus element always keeps its own. Semantic retrieval embeds attributes, so semantic hits keep them. On a hub element this ledger can dominate the payload — prefer leaving it off and reading bookkeeping narrowly.' },
      includeTestcases: { type: 'boolean', description: 'Default: false. Include member `testcases` verbatim. Omitted by default from this structural read (bookkeeping); pass true when you need acceptance cases. Semantic retrieval embeds testcase descriptions, so semantic hits keep them. On a hub element this can be large — prefer leaving it off.' },
      maxBytes: { type: 'number', description: 'Optional output budget in UTF-8 bytes (the exact serialized response). Default: ARGO_CONTEXT_MAX_BYTES env or 32000. 0 = unlimited. When the payload exceeds the budget, non-focus members degrade to identity (id/type/name) and a complete id manifest is returned under `truncation` — the payload is never silently truncated by the host.' },
    },
    additionalProperties: false,
  };
}

function viewContextInputSchema() {
  return {
    type: 'object',
    required: ['view_id'],
    properties: {
      architecturePath: { type: 'string', description: `Default: ${DEFAULT_GRAPH_PATH}` },
      view_id: { type: 'string', description: 'The id of the view to resolve.' },
      includeParentElement: { type: 'boolean', description: 'Default: true. Resolve the parent element referenced by the view.' },
      includeChildViews: { type: 'boolean', description: 'Default: false. Include child views declared by member elements through subdiagram_views.' },
      includeAttributes: { type: 'boolean', description: 'Default: false. Include member/relationship `attributes` (commit/session/release ledgers) verbatim. Omitted by default from this structural read (bookkeeping); pass true when you need provenance.' },
      includeTestcases: { type: 'boolean', description: 'Default: false. Include member `testcases` verbatim. Omitted by default from this structural read; pass true for acceptance-case lookups.' },
      includeEaGeometry: { type: 'boolean', description: 'Default: false (opt-in). When true, additionally resolve the diagram GEOMETRY (element boxes + connector line routes) for this view from the workspace EA model (.qea) and return it under a `geometry` field aligned by schema id with the resolved members. Each geometry relationship carries: `path` (the EA route from t_diagramlinks.Path, "" when EA auto-routes), `points` (the parsed [{x,y}] waypoints), `edge` (the EDGE route-style token or null) and `geometry` (the raw SX/SY/EX/EY override string, which contains NO waypoints). By default the EA model is never touched and no `geometry` field is returned; a missing EA model/diagram yields geometry.present=false, never an error.' },
      maxBytes: { type: 'number', description: 'Optional output budget in UTF-8 bytes (the exact serialized response). Default: ARGO_CONTEXT_MAX_BYTES env or 32000. 0 = unlimited. When the payload exceeds the budget, members degrade to identity (id/type/name) and a complete id manifest is returned under `truncation` — the payload is never silently truncated by the host.' },
    },
    additionalProperties: false,
  };
}

function mutationInputSchema() {
  return {
    type: 'object',
    required: ['mutations'],
    properties: {
      architecturePath: { type: 'string', description: `Default: ${DEFAULT_GRAPH_PATH}` },
      acknowledgeLoss: { type: 'boolean', description: 'Batch-level loss acknowledgement: set true to confirm every intentional content reduction in this mutation set (a text rewrite that drops prior segments, or destructive removals). Counts for all mutations — one confirmation for a whole batch.' },
      lossJustification: { type: 'string', description: 'Batch-level justification for MAJOR text loss in this mutation set.' },
      mutations: {
        type: 'array',
        minItems: 1,
        items: {
          type: 'object',
          required: ['type'],
          properties: {
            type: { type: 'string', enum: Array.from(HANDLED_MUTATION_TYPES) },
            element: { type: 'object' },
            relationship: { type: 'object' },
            view: { type: 'object' },
            id: { type: 'string' },
            patch: { type: 'object' },
            view_id: { type: 'string' },
            view_ids: { type: 'array', minItems: 1, items: { type: 'string' } },
            element_ids: { type: 'array', items: { type: 'string' } },
            relationship_ids: { type: 'array', items: { type: 'string' } },
            onConflict: { type: 'string', enum: ['reuse', 'allowDuplicate'], description: 'Dedup policy for add* mutations. reuse (default): find-or-create — attach an existing exact-natural-key match instead of creating a duplicate; a same-type semantic near-duplicate also blocks creation unless allowDuplicate is set. allowDuplicate: create a new object even if a duplicate exists, requires a non-empty justification.' },
            justification: { type: 'string', description: 'Required when onConflict is allowDuplicate; recorded as the reason a semantically-equal duplicate is intentionally created.' },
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

function resolveWorkspaceRoot(args) {
  // Per-call workspaceRoot override, honored unconditionally when provided;
  // defaults to the launch-directory root.
  return resolveCallWorkspaceRoot(args);
}

function initializeWorkspace(request) {
  return require('./argo-mcp-server.js').initializeWorkspace(
    request && request.repositoryRoot ? request.repositoryRoot : resolveWorkspaceRoot(request),
  );
}

async function syncCanonicalStructuralProjection(request) {
  const context = await loadContext(request);
  return syncArchitectureToNeo4j({
    architecturePath: context.graphPath.relativePath,
    document: context.document,
    workspaceRoot: context.workspaceRoot,
  });
}

function resolveWorkspacePath(workspaceRoot, relativePath) {
  const normalizedRoot = path.resolve(workspaceRoot);
  const input = relativePath || DEFAULT_GRAPH_PATH;
  const absolutePath = path.isAbsolute(input)
    ? path.resolve(input)
    : path.resolve(normalizedRoot, normalizeRelativePath(input));
  const rootWithSep = normalizedRoot.endsWith(path.sep) ? normalizedRoot : normalizedRoot + path.sep;
  if (absolutePath !== normalizedRoot && !absolutePath.startsWith(rootWithSep)) {
    throw new Error(`Path escapes workspace root: ${relativePath}`);
  }
  const normalizedPath = normalizeRelativePath(path.relative(normalizedRoot, absolutePath));
  return { absolutePath, relativePath: normalizedPath };
}

function normalizeRelativePath(value) {
  return String(value).replace(/\\/g, '/').replace(/^\/+/, '');
}

function resolveSchemaPath(workspaceRoot) {
  return resolveSchemaBundle(workspaceRoot).schema;
}

function readJson(filePath, label) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (error) {
    throw new Error(`Failed to parse ${label}: ${String(error)}`);
  }
}

async function loadContext(args = {}) {
  const workspaceRoot = resolveWorkspaceRoot(args);
  const graphPath = resolveWorkspacePath(workspaceRoot, args.architecturePath || DEFAULT_GRAPH_PATH);
  // Resolve the modeling language for THIS workspace: a repository that ships
  // its own bundle under .argo/schema is validated against that schema.
  const { bundle, ontology } = loadSchemaBundleAndOntology(workspaceRoot);
  const context = {
    workspaceRoot,
    graphPath,
    schemaPath: bundle.schema,
    schemaBundle: bundle,
    ontology,
    document: readJson(graphPath.absolutePath, graphPath.relativePath),
    schema: bundle.schemaDocument,
  };
  context.neo4jSyncRecovery = await recoverNeo4jSyncIfNeeded({
    architecturePath: graphPath.relativePath,
    document: context.document,
    workspaceRoot: context.workspaceRoot,
  });
  return context;
}

function validateDocument(document, schema, options = {}) {
  const ontology = options.ontology;
  const errors = [];
  if (ontology && ontology.bundleValidation && ontology.bundleValidation.status === 'failed') {
    errors.push(...ontology.bundleValidation.errors.map(error => `schema bundle: ${error}`));
  }
  validateAgainstSchema(document, schema, '#', errors, schema);
  validateGraphSemantics(document, errors, ontology);
  validateAttributeContracts(document, errors, ontology);
  validateArchiMateEndpointMatrix(document, errors, {
    ontology,
    touchedRelationshipIds: options.touchedRelationshipIds,
  });
  validateViewElementLimits(document, errors, {
    ontology,
    touchedViewIds: options.validateAllViewElementLimits
      ? (document.views || []).map(view => view && view.view_id)
      : options.touchedViewIds,
  });
  return errors;
}

// Agent-facing projection of canonical records for STRUCTURAL reads (view
// membership / intent-element subgraph). `attributes` (commit/session/release
// ledgers) and `testcases` are bookkeeping: measured as ~52% of the element
// bytes but NOT needed to answer structural reads, so they are omitted by
// default and returned only on opt-in (includeAttributes / includeTestcases).
//
// This is NOT summarisation: every retained field is returned verbatim. It is
// also NOT the semantic match surface — semantic retrieval embeds attributes and
// testcase descriptions (semanticRecordText.js), so semantic results keep them;
// and the focus element of an intent-element read always keeps its own.
function byteLenLocal(value) {
  try { return Buffer.byteLength(JSON.stringify(value)); } catch (_) { return 0; }
}

function projectAgentFields(record, opts = {}) {
  const value = clone(record);
  let omittedAttributes = 0;
  let omittedTestcases = 0;
  let omittedBytes = 0;
  if (!opts.includeAttributes && Array.isArray(value.attributes) && value.attributes.length) {
    omittedAttributes = value.attributes.length;
    omittedBytes += byteLenLocal(value.attributes);
    delete value.attributes;
  }
  if (!opts.includeTestcases && Array.isArray(value.testcases) && value.testcases.length) {
    omittedTestcases = value.testcases.length;
    omittedBytes += byteLenLocal(value.testcases);
    delete value.testcases;
  }
  return { value, omittedAttributes, omittedTestcases, omittedBytes };
}

function buildAgentProjection(omitted) {
  if (!omitted || (omitted.attributes === 0 && omitted.testcases === 0)) {
    return null;
  }
  // Only attach the explanation when the omission actually saves more than the
  // note costs, so trimming a read can NEVER make it larger (cross-scenario
  // no-degradation). The opt-in flags are documented in the tool description.
  if ((omitted.bytes || 0) < 160) {
    return null;
  }
  return {
    attributesOmitted: omitted.attributes,
    testcasesOmitted: omitted.testcases,
    note: 'includeAttributes/includeTestcases=true to include (omitted by default; semantic hits keep them).',
  };
}

// ---------------------------------------------------------------------------
// Context output budget (bounded, well-formed structural reads)
// ---------------------------------------------------------------------------
// A hub element/view can expand a semantic subgraph to tens of KB, which the
// HOST then cuts mid-JSON — the agent receives a malformed partial observation.
// This budget makes the ceiling the framework's, not the host's: above maxBytes
// the non-focus members degrade to identity (id/type/name), the focus element +
// boundary/explorationHints are kept, and EVERY included id is listed under
// `truncation` — so the payload is always valid JSON and always navigable.
// Default (or ARGO_CONTEXT_MAX_BYTES); 0 = unlimited. Semantic retrieval is NOT
// affected (only these two structural builders).
const DEFAULT_CONTEXT_MAX_BYTES = 32000;
const CONTEXT_BUDGET_NOTE =
  'The full payload exceeded maxBytes, so non-focus members are reduced to identity '
  + '(id/type/name). The focus element and boundary/explorationHints are kept and every '
  + 'included id is listed here. Raise maxBytes (0 = unlimited) or narrow the traversal '
  + '(dependencyDepth/dependentDepth) to read details.';

function resolveContextMaxBytes(args = {}) {
  const raw = args && args.maxBytes !== undefined ? args.maxBytes : process.env.ARGO_CONTEXT_MAX_BYTES;
  if (raw === undefined || raw === null || raw === '') {
    return DEFAULT_CONTEXT_MAX_BYTES;
  }
  const numeric = Number(raw);
  if (!Number.isFinite(numeric) || numeric < 0) {
    return DEFAULT_CONTEXT_MAX_BYTES;
  }
  return Math.floor(numeric);
}

// Budget is measured on the EXACT serialization the caller receives
// (`toolResult` pretty-prints with 2 spaces), in UTF-8 bytes.
function payloadByteLength(value) {
  try { return Buffer.byteLength(JSON.stringify(value, null, 2)); } catch (_) { return 0; }
}

function identityElementRecord(element) {
  return { id: element.id, name: element.name, type: element.type };
}

function identityRelationshipRecord(relationship) {
  return {
    id: relationship.id,
    name: relationship.name,
    type: relationship.type,
    source_id: relationship.source_id,
    target_id: relationship.target_id,
  };
}

function identityViewRecord(view) {
  return { view_id: view.view_id, view_name: view.view_name };
}

function budgetTruncationBase(result, maxBytes, fullBytes, ids) {
  return {
    truncated: true,
    reason: 'context_budget_exceeded',
    maxBytes,
    fullBytes,
    includedElementIds: ids.elements,
    includedRelationshipIds: ids.relationships,
    includedViewIds: ids.views,
    note: CONTEXT_BUDGET_NOTE,
  };
}

// Shrink the manifest id lists (last resort) so even a pathological hub stays
// within budget. The focus id is never dropped; `manifestTruncated` records any
// real loss of a listed id.
function trimManifestToBudget(result, maxBytes) {
  const truncation = result.truncation;
  const focusId = result.focusElementId;
  // If the FOCUS element alone already exceeds the budget, trimming the (cheap)
  // id manifest cannot get us under it — and dropping ids would only lose
  // navigation for nothing. Keep the COMPLETE manifest and say why.
  const focusOnly = {
    ...result,
    truncation: {
      ...truncation,
      includedElementIds: focusId ? [focusId] : [],
      includedRelationshipIds: [],
      includedViewIds: [],
    },
  };
  if (focusId && payloadByteLength(focusOnly) > maxBytes) {
    truncation.overBudgetByFocus = true;
    return;
  }
  const arrays = ['includedElementIds', 'includedRelationshipIds', 'includedViewIds'];
  for (let ratio = 0.9; ratio >= 0; ratio -= 0.1) {
    for (const key of arrays) {
      const full = truncation[key] || [];
      const kept = full.slice(0, Math.ceil(full.length * ratio));
      if (key === 'includedElementIds' && focusId && !kept.includes(focusId)) {
        kept.unshift(focusId);
      }
      truncation[key] = kept;
    }
    truncation.manifestTruncated = true;
    if (payloadByteLength(result) <= maxBytes) return;
  }
  truncation.manifestTruncated = true;
}

function applyContextBudget(result, maxBytes) {
  if (!result || result.status !== 'passed' || !maxBytes || maxBytes <= 0) {
    return result;
  }
  const fullBytes = payloadByteLength(result);
  if (fullBytes <= maxBytes) {
    return result;
  }

  const subgraph = result.subgraph || {};
  const elements = Array.isArray(subgraph.elements) ? subgraph.elements : [];
  const relationships = Array.isArray(subgraph.relationships) ? subgraph.relationships : [];
  const views = Array.isArray(subgraph.views) ? subgraph.views : [];
  const focusId = result.focusElementId;
  const ids = {
    elements: elements.map((entry) => entry.id),
    relationships: relationships.map((entry) => entry.id),
    views: views.map((entry) => entry.view_id),
  };
  const truncated = (tier) => budgetTruncationBase(result, maxBytes, fullBytes, ids);
  const nonFocusCount = elements.filter((entry) => entry.id !== focusId).length;

  const compact = {
    ...result,
    subgraph: {
      ...subgraph,
      elements: elements.map((entry) => (entry.id === focusId ? entry : identityElementRecord(entry))),
      relationships: relationships.map(identityRelationshipRecord),
      views: views.map(identityViewRecord),
    },
    truncation: { ...truncated('identity'), omittedElementDetails: nonFocusCount },
  };
  if (payloadByteLength(compact) <= maxBytes) {
    return compact;
  }

  const idsOnly = {
    ...result,
    subgraph: {
      ...subgraph,
      elements: elements.map((entry) => (entry.id === focusId ? entry : { id: entry.id })),
      relationships: relationships.map((entry) => ({ id: entry.id })),
      views: views.map((entry) => ({ view_id: entry.view_id })),
    },
    truncation: truncated('ids-only'),
  };
  if (payloadByteLength(idsOnly) <= maxBytes) {
    return idsOnly;
  }

  const manifestOnly = {
    ...result,
    subgraph: {
      elements: elements.filter((entry) => entry.id === focusId),
      relationships: [],
      views: [],
    },
    truncation: truncated('manifest-only'),
  };
  trimManifestToBudget(manifestOnly, maxBytes);
  return manifestOnly;
}

function applyViewContextBudget(result, maxBytes) {
  if (!result || result.status !== 'passed' || !maxBytes || maxBytes <= 0) {
    return result;
  }
  const fullBytes = payloadByteLength(result);
  if (fullBytes <= maxBytes) {
    return result;
  }

  const elements = Array.isArray(result.elements) ? result.elements : [];
  const relationships = Array.isArray(result.relationships) ? result.relationships : [];
  const childViews = Array.isArray(result.childViews) ? result.childViews : [];
  const ids = {
    elements: elements.map((entry) => entry.id),
    relationships: relationships.map((entry) => entry.id),
    views: childViews.map((entry) => entry.view_id),
  };
  const strippedView = result.view
    ? { ...result.view, included_elements: [], included_relationships: [] }
    : result.view;
  const truncated = (tier) => ({ ...budgetTruncationBase(result, maxBytes, fullBytes, ids), tier });

  const compact = {
    ...result,
    elements: elements.map(identityElementRecord),
    relationships: relationships.map(identityRelationshipRecord),
    parentElement: result.parentElement ? identityElementRecord(result.parentElement) : result.parentElement,
    childViews: childViews.map(identityViewRecord),
    truncation: { ...truncated('identity'), omittedElementDetails: elements.length },
  };
  if (payloadByteLength(compact) <= maxBytes) {
    return compact;
  }

  const idsOnly = {
    ...result,
    elements: elements.map((entry) => ({ id: entry.id })),
    relationships: relationships.map((entry) => ({ id: entry.id })),
    parentElement: result.parentElement ? { id: result.parentElement.id } : result.parentElement,
    childViews: childViews.map((entry) => ({ view_id: entry.view_id })),
    truncation: truncated('ids-only'),
  };
  if (payloadByteLength(idsOnly) <= maxBytes) {
    return idsOnly;
  }

  const manifestOnly = {
    ...result,
    view: strippedView,
    elements: [],
    relationships: [],
    parentElement: null,
    childViews: [],
    truncation: truncated('manifest-only'),
  };
  trimManifestToBudget(manifestOnly, maxBytes);
  return manifestOnly;
}

function buildIntentElementContext(context, args = {}) {
  const profile = args.profile || 'generic-agent';
  const focusResult = resolveFocusElement(context.document, args);
  if (focusResult.status !== 'passed') {
    return focusResult;
  }

  const dependencyDepth = normalizeDepth(args.dependencyDepth, 2);
  const dependentDepth = normalizeDepth(args.dependentDepth, 1);
  const associationDepth = Math.max(1, normalizeDepth(args.associationDepth, 1));
  const associationNeighborDependencyDepth = normalizeDepth(args.associationNeighborDependencyDepth, 0);
  const graphIndex = buildGraphIndex(context.document, context.ontology);
  const focusElement = focusResult.element;
  const includedElementIds = new Set([focusElement.id]);
  const includedRelationshipIds = new Set();
  const dependencyDepthByElement = new Map([[focusElement.id, 0]]);
  const dependentDepthByElement = new Map([[focusElement.id, 0]]);
  const associationDepthByElement = new Map([[focusElement.id, 0]]);

  traverseSemanticContext({
    startId: focusElement.id,
    maxDepth: dependencyDepth,
    mode: 'dependency',
    graphIndex,
    includedElementIds,
    includedRelationshipIds,
    depthByElement: dependencyDepthByElement,
  });
  traverseSemanticContext({
    startId: focusElement.id,
    maxDepth: dependentDepth,
    mode: 'dependent',
    graphIndex,
    includedElementIds,
    includedRelationshipIds,
    depthByElement: dependentDepthByElement,
  });
  traverseSemanticContext({
    startId: focusElement.id,
    maxDepth: associationDepth,
    mode: 'association',
    graphIndex,
    includedElementIds,
    includedRelationshipIds,
    depthByElement: associationDepthByElement,
  });

  if (associationNeighborDependencyDepth > 0) {
    for (const [elementId, depth] of associationDepthByElement.entries()) {
      if (elementId === focusElement.id || depth < 1) {
        continue;
      }
      traverseSemanticContext({
        startId: elementId,
        maxDepth: associationNeighborDependencyDepth,
        mode: 'dependency',
        graphIndex,
        includedElementIds,
        includedRelationshipIds,
        depthByElement: new Map([[elementId, 0]]),
      });
    }
  }

  includeViewAnchors(context.document, includedElementIds, includedRelationshipIds, graphIndex);
  const boundary = buildBoundary({
    graphIndex,
    includedElementIds,
    dependencyDepthByElement,
    dependentDepthByElement,
    associationDepthByElement,
    dependencyDepth,
    dependentDepth,
    associationDepth,
  });
  const explorationHints = buildExplorationHints(boundary, {
    profile,
    dependencyDepth,
    dependentDepth,
    associationDepth,
  });

  const subgraph = buildNativeSubgraph(context.document, includedElementIds, includedRelationshipIds);
  const includeAttributes = args.includeAttributes === true;
  const includeTestcases = args.includeTestcases === true;
  const omitted = { attributes: 0, testcases: 0, bytes: 0 };
  if (!(includeAttributes && includeTestcases)) {
    subgraph.elements = subgraph.elements.map((element) => {
      if (element.id === focusElement.id) {
        return element; // the focus element keeps its own bookkeeping
      }
      const projected = projectAgentFields(element, { includeAttributes, includeTestcases });
      omitted.attributes += projected.omittedAttributes;
      omitted.testcases += projected.omittedTestcases;
      omitted.bytes += projected.omittedBytes;
      return projected.value;
    });
    subgraph.relationships = subgraph.relationships.map((relationship) => {
      const projected = projectAgentFields(relationship, { includeAttributes });
      omitted.attributes += projected.omittedAttributes;
      omitted.bytes += projected.omittedBytes;
      return projected.value;
    });
  }
  const result = {
    status: 'passed',
    query: {
      architecturePath: context.graphPath.relativePath,
      elementId: focusElement.id,
      elementName: focusElement.name,
      profile,
      dependencyDepth,
      dependentDepth,
      associationDepth,
      associationNeighborDependencyDepth,
      traversalMode: 'archimate-semantic',
    },
    focusElementId: focusElement.id,
    subgraph,
    boundary,
    explorationHints,
    workContext: {},
    diagnostics: [],
  };
  const projection = buildAgentProjection(omitted);
  if (projection) result.projection = projection;
  return applyContextBudget(result, resolveContextMaxBytes(args));
}

// ---------------------------------------------------------------------------
// Optional EA diagram GEOMETRY (opt-in, default off)
// ---------------------------------------------------------------------------
// getArchitectureViewContext is a canonical-graph read; it never touches the EA
// model unless the caller explicitly sets includeEaGeometry=true. The workspace's
// EA model (.qea, the SQLite carrier this toolchain can read) may hold human-laid-out
// diagram geometry for a view — element boxes (t_diagramobjects rects) and connector
// routes (t_diagramlinks.Path). When present it is returned under `geometry`, aligned
// by schema id with the resolved members, so an image-capable LLM can redraw the view
// faithfully. Each connector also carries the non-route t_diagramlinks.Geometry override
// string under a distinct `geometry` key, so the route is never confused with the
// SX/SY/EX/EY/EDGE tokens. Absent model/diagram → present:false (never an error).
const EA_GEOMETRY_MODEL_EXTENSIONS = new Set(['.qea']);
function findEaGeometryModelPath(workspaceRoot) {
  try {
    const entries = fs.readdirSync(workspaceRoot, { withFileTypes: true });
    const names = entries
      .filter((entry) => entry.isFile() && EA_GEOMETRY_MODEL_EXTENSIONS.has(path.extname(entry.name).toLowerCase()))
      .map((entry) => entry.name)
      .sort();
    return names.length > 0 ? path.join(workspaceRoot, names[0]) : null;
  } catch {
    return null;
  }
}
function readEaViewGeometry(workspaceRoot, viewId) {
  // Lazily require the .qea projection lib: it depends on node:sqlite (Node >= 22),
  // so it is only loaded when geometry is actually requested, never for other calls.
  let modelRel = null;
  try {
    const modelPath = findEaGeometryModelPath(workspaceRoot);
    if (!modelPath) {
      return { source: null, present: false, elements: [], relationships: [] };
    }
    modelRel = normalizeRelativePath(path.relative(workspaceRoot, modelPath)) || null;
    const eaQeaLib = require('./ea-qea-sync-lib.js');
    const geo = eaQeaLib.readViewDiagramGeometry(modelPath, viewId);
    if (!geo) {
      return { source: modelRel, present: false, elements: [], relationships: [] };
    }
    return { source: modelRel, present: true, elements: geo.elements, relationships: geo.relationships };
  } catch {
    return { source: modelRel, present: false, elements: [], relationships: [] };
  }
}

function buildViewContext(context, args = {}) {
  const viewId = typeof args.view_id === 'string' ? args.view_id.trim() : '';
  if (!viewId) {
    return {
      status: 'failed',
      error: { category: 'VIEW_ID_REQUIRED', message: 'view_id is required' },
    };
  }

  const document = context.document;
  const view = findView(document.views, viewId);
  if (!view) {
    return {
      status: 'failed',
      error: { category: 'VIEW_NOT_FOUND', message: `View '${viewId}' does not exist` },
    };
  }

  const elementById = new Map((document.elements || []).map(element => [element.id, element]));
  const relationshipById = new Map((document.relationships || []).map(relationship => [relationship.id, relationship]));

  const includeAttributes = args.includeAttributes === true;
  const includeTestcases = args.includeTestcases === true;
  const omitted = { attributes: 0, testcases: 0, bytes: 0 };
  const project = (record) => {
    const projected = projectAgentFields(record, { includeAttributes, includeTestcases });
    omitted.attributes += projected.omittedAttributes;
    omitted.testcases += projected.omittedTestcases;
    omitted.bytes += projected.omittedBytes;
    return projected.value;
  };

  const elements = [];
  const missingElementIds = [];
  for (const elementId of view.included_elements || []) {
    const element = elementById.get(elementId);
    if (element) {
      elements.push(project(element));
    } else {
      missingElementIds.push(elementId);
    }
  }

  const relationships = [];
  const missingRelationshipIds = [];
  for (const relationshipId of view.included_relationships || []) {
    const relationship = relationshipById.get(relationshipId);
    if (relationship) {
      relationships.push(project(relationship));
    } else {
      missingRelationshipIds.push(relationshipId);
    }
  }

  const includeParentElement = args.includeParentElement !== false;
  let parentElement = null;
  if (includeParentElement && view.parent_element_id) {
    const parent = elementById.get(view.parent_element_id);
    parentElement = parent ? project(parent) : null;
  }

  const includeChildViews = args.includeChildViews === true;
  const childViews = [];
  if (includeChildViews) {
    const childViewIds = new Set();
    for (const element of elements) {
      for (const subview of element.subdiagram_views || []) {
        if (subview && subview.view_id) {
          childViewIds.add(subview.view_id);
        }
      }
    }
    for (const entry of document.views || []) {
      if (childViewIds.has(entry.view_id)) {
        childViews.push(clone(entry));
      }
    }
  }

  const result = {
    status: 'passed',
    graphPath: context.graphPath.relativePath,
    view: clone(view),
    elements,
    relationships,
    missingElementIds,
    missingRelationshipIds,
    parentElement,
    childViews,
  };
  if (args.includeEaGeometry === true) {
    result.geometry = readEaViewGeometry(context.workspaceRoot, viewId);
  }
  const projection = buildAgentProjection(omitted);
  if (projection) result.projection = projection;
  return applyViewContextBudget(result, resolveContextMaxBytes(args));
}

function resolveFocusElement(document, args) {
  if (args.elementId) {
    const element = (document.elements || []).find(entry => entry.id === args.elementId);
    if (!element) {
      return {
        status: 'failed',
        error: `Element '${args.elementId}' does not exist`,
        candidates: [],
      };
    }
    return { status: 'passed', element };
  }

  if (!args.elementName) {
    return {
      status: 'failed',
      error: 'elementId or elementName is required',
      candidates: [],
    };
  }

  const matches = (document.elements || []).filter(element => element.name === args.elementName);
  if (matches.length === 1) {
    return { status: 'passed', element: matches[0] };
  }
  if (matches.length > 1) {
    return {
      status: 'ambiguous',
      error: `Element name '${args.elementName}' matched multiple elements`,
      candidates: matches.map(element => ({ id: element.id, name: element.name, type: element.type })),
    };
  }
  return {
    status: 'failed',
    error: `Element name '${args.elementName}' does not exist`,
    candidates: [],
  };
}

function normalizeDepth(value, defaultValue) {
  if (value === undefined || value === null || value === '') {
    return defaultValue;
  }
  const numericValue = Number(value);
  if (!Number.isFinite(numericValue) || numericValue < 0) {
    return defaultValue;
  }
  return Math.floor(numericValue);
}

function buildGraphIndex(document, ontology) {
  const relationshipById = new Map();
  const elementById = new Map((document.elements || []).map(element => [element.id, element]));
  const relationshipsByElementId = new Map();
  for (const relationship of document.relationships || []) {
    relationshipById.set(relationship.id, relationship);
    addIndexedRelationship(relationshipsByElementId, relationship.source_id, relationship);
    addIndexedRelationship(relationshipsByElementId, relationship.target_id, relationship);
  }
  const deliveryDependencies = ontology && ontology.deliveryDependencies
    ? ontology.deliveryDependencies
    : DEFAULT_DELIVERY_DEPENDENCIES;
  return { elementById, relationshipById, relationshipsByElementId, deliveryDependencies };
}

// Dependency direction for the semantic-edge walk comes from the active schema
// bundle's deliveryDependencies; this is the ArchiMate 3.2 fallback by default.
const DEFAULT_DELIVERY_DEPENDENCIES = Object.freeze({
  sourceDependsOnTarget: Object.freeze(['Access', 'Assignment', 'Specialization', 'Composition', 'Aggregation']),
  targetDependsOnSource: Object.freeze(['Serving', 'Realization', 'Flow', 'Triggering', 'Influence']),
});

function addIndexedRelationship(index, elementId, relationship) {
  if (!index.has(elementId)) {
    index.set(elementId, []);
  }
  index.get(elementId).push(relationship);
}

function traverseSemanticContext(options) {
  const {
    startId,
    maxDepth,
    mode,
    graphIndex,
    includedElementIds,
    includedRelationshipIds,
    depthByElement,
  } = options;
  if (maxDepth < 1) {
    return;
  }

  const queue = [{ elementId: startId, depth: 0 }];
  for (let index = 0; index < queue.length; index += 1) {
    const current = queue[index];
    if (current.depth >= maxDepth) {
      continue;
    }
    for (const edge of resolveSemanticEdges(current.elementId, graphIndex)) {
      if (edge.kind !== mode) {
        continue;
      }
      const nextDepth = current.depth + 1;
      includedElementIds.add(edge.neighborId);
      includedRelationshipIds.add(edge.relationship.id);
      if (!depthByElement.has(edge.neighborId) || nextDepth < depthByElement.get(edge.neighborId)) {
        depthByElement.set(edge.neighborId, nextDepth);
        queue.push({ elementId: edge.neighborId, depth: nextDepth });
      }
    }
  }
}

function resolveSemanticEdges(elementId, graphIndex) {
  const edges = [];
  for (const relationship of graphIndex.relationshipsByElementId.get(elementId) || []) {
    const isSource = relationship.source_id === elementId;
    const neighborId = isSource ? relationship.target_id : relationship.source_id;
    const relationshipType = relationship.type;

    if (relationshipType === 'Association') {
      edges.push({ kind: 'association', neighborId, relationship });
      continue;
    }

    const deliveryDependencies = graphIndex.deliveryDependencies || DEFAULT_DELIVERY_DEPENDENCIES;
    const sourceDependsOnTarget = deliveryDependencies.sourceDependsOnTarget.includes(relationshipType);
    const targetDependsOnSource = deliveryDependencies.targetDependsOnSource.includes(relationshipType);
    if (sourceDependsOnTarget) {
      edges.push({ kind: isSource ? 'dependency' : 'dependent', neighborId, relationship });
      continue;
    }
    if (targetDependsOnSource) {
      edges.push({ kind: isSource ? 'dependent' : 'dependency', neighborId, relationship });
    }
  }
  return edges;
}

function includeViewAnchors(document, includedElementIds, includedRelationshipIds, graphIndex) {
  let changed = true;
  while (changed) {
    changed = false;
    for (const view of document.views || []) {
      if (!viewTouchesSubgraph(view, includedElementIds, includedRelationshipIds)) {
        continue;
      }
      if (view.parent_element_id && !includedElementIds.has(view.parent_element_id) && graphIndex.elementById.has(view.parent_element_id)) {
        includedElementIds.add(view.parent_element_id);
        changed = true;
      }
    }
    for (const elementId of Array.from(includedElementIds)) {
      const element = graphIndex.elementById.get(elementId);
      if (element && element.parent && !includedElementIds.has(element.parent) && graphIndex.elementById.has(element.parent)) {
        includedElementIds.add(element.parent);
        changed = true;
      }
    }
  }
}

function viewTouchesSubgraph(view, includedElementIds, includedRelationshipIds) {
  return (view.included_elements || []).some(elementId => includedElementIds.has(elementId))
    || (view.included_relationships || []).some(relationshipId => includedRelationshipIds.has(relationshipId));
}

function buildBoundary(options) {
  return {
    truncatedDependencies: collectTruncatedBoundary({
      ...options,
      depthByElement: mergeBoundaryDepths(options.dependencyDepthByElement, options.associationDepthByElement),
      maxDepth: options.dependencyDepth,
      kind: 'dependency',
    }),
    truncatedDependents: collectTruncatedBoundary({
      ...options,
      depthByElement: options.dependentDepthByElement,
      maxDepth: options.dependentDepth,
      kind: 'dependent',
    }),
  };
}

function mergeBoundaryDepths(primaryDepths, associationDepths) {
  const merged = new Map(primaryDepths);
  for (const [elementId, depth] of associationDepths.entries()) {
    if (!merged.has(elementId) || depth < merged.get(elementId)) {
      merged.set(elementId, depth);
    }
  }
  return merged;
}

function collectTruncatedBoundary(options) {
  const {
    graphIndex,
    includedElementIds,
    depthByElement,
    maxDepth,
    kind,
  } = options;
  const truncated = [];
  if (maxDepth < 0) {
    return truncated;
  }
  for (const [elementId, depth] of depthByElement.entries()) {
    if (depth < maxDepth && kind !== 'dependency') {
      continue;
    }
    const unexpandedEdges = resolveSemanticEdges(elementId, graphIndex).filter(edge => (
      (edge.kind === kind || (kind === 'dependency' && edge.kind === 'association'))
      && !includedElementIds.has(edge.neighborId)
    ));
    if (unexpandedEdges.length === 0) {
      continue;
    }
    const element = graphIndex.elementById.get(elementId);
    truncated.push({
      elementId,
      elementName: element ? element.name : undefined,
      direction: kind,
      remainingEdgeCount: unexpandedEdges.length,
      relationshipIds: unexpandedEdges.map(edge => edge.relationship.id),
      reason: `${kind} depth limit reached`,
    });
  }
  return truncated;
}

function buildExplorationHints(boundary, defaults) {
  const hints = [];
  for (const entry of boundary.truncatedDependencies || []) {
    hints.push({
      reason: `Element ${entry.elementId} has unexpanded dependency context`,
      suggestedTool: 'getIntentElementContext',
      suggestedArguments: {
        elementId: entry.elementId,
        profile: defaults.profile,
        dependencyDepth: Math.max(1, defaults.dependencyDepth),
        dependentDepth: 0,
        associationDepth: defaults.associationDepth,
      },
    });
  }
  for (const entry of boundary.truncatedDependents || []) {
    hints.push({
      reason: `Element ${entry.elementId} has unexpanded dependent context`,
      suggestedTool: 'getIntentElementContext',
      suggestedArguments: {
        elementId: entry.elementId,
        profile: defaults.profile,
        dependencyDepth: 0,
        dependentDepth: Math.max(1, defaults.dependentDepth),
        associationDepth: defaults.associationDepth,
      },
    });
  }
  return hints;
}

function buildNativeSubgraph(document, includedElementIds, includedRelationshipIds) {
  const elements = (document.elements || [])
    .filter(element => includedElementIds.has(element.id))
    .map(clone);
  const relationships = (document.relationships || [])
    .filter(relationship => includedRelationshipIds.has(relationship.id))
    .map(clone);
  const views = (document.views || [])
    .filter(view => viewTouchesSubgraph(view, includedElementIds, includedRelationshipIds))
    .map(view => {
      const viewCopy = clone(view);
      if (Array.isArray(viewCopy.included_elements)) {
        viewCopy.included_elements = viewCopy.included_elements.filter(elementId => includedElementIds.has(elementId));
      }
      if (Array.isArray(viewCopy.included_relationships)) {
        viewCopy.included_relationships = viewCopy.included_relationships.filter(relationshipId => includedRelationshipIds.has(relationshipId));
      }
      return viewCopy;
    });
  return { elements, relationships, views };
}

/**
 * Attribute names that are MULTI-VALUED ledgers (many attributes share the same
 * `name` but carry distinct `value`s). The canonical example is the `commit`
 * ledger: an element accumulates one `{ name: 'commit', value: <sha> }` per
 * commit. For these, a patch entry upserts by (name, value) — a new value
 * APPENDS a new entry, re-registering the same value updates its description.
 */
const MULTI_VALUE_ATTRIBUTE_NAMES = new Set(['commit']);

/**
 * Merge a targeted attribute patch into the element's existing attributes.
 *
 * Each patch entry is an object with a non-empty `name`:
 *   - `{ name, op: 'remove' }` / `{ name, value, op: 'remove' }`
 *     -> remove matching attribute(s); with `value`, only the exact entry.
 *   - `{ name, value }` / `{ name, value, description }` -> upsert.
 *
 * Upsert semantics:
 *   - Multi-valued ledgers (e.g. `commit`): match by (name, value). Same value
 *     -> update description in place; new value -> APPEND a new entry.
 *   - Single-valued attributes (e.g. `deliveryStatus`): match by name and
 *     update value/description in place; absent -> append.
 *
 * Attributes NOT mentioned in the patch are preserved. This avoids the
 * full-array replacement footgun where updating one attribute would wipe out the
 * rest (e.g. a stale deliveryStatus being re-written when registering a commit
 * attribute), while still letting the commit ledger accumulate entries.
 */
function mergeAttributesPatch(existing, patchEntries) {
  const result = Array.isArray(existing)
    ? existing.map(attr => ({ ...attr }))
    : [];
  if (!Array.isArray(patchEntries)) {
    throw new Error('patch.attributes must be an array of { name, ... } entries');
  }
  for (const entry of patchEntries) {
    if (!entry || typeof entry !== 'object' || typeof entry.name !== 'string' || entry.name.trim() === '') {
      throw new Error('patch.attributes entries must have a non-empty string name');
    }
    if (entry.op === 'remove') {
      // Remove ALL matching entries; when a value is given, restrict to that
      // exact (name, value) entry so a single ledger line can be removed.
      for (let i = result.length - 1; i >= 0; i -= 1) {
        const attr = result[i];
        const nameMatches = attr.name === entry.name;
        const valueMatches = !Object.prototype.hasOwnProperty.call(entry, 'value') || attr.value === entry.value;
        if (nameMatches && valueMatches) result.splice(i, 1);
      }
      continue;
    }
    if (MULTI_VALUE_ATTRIBUTE_NAMES.has(entry.name)) {
      const index = result.findIndex(attr => attr.name === entry.name && attr.value === entry.value);
      if (index >= 0) {
        if (Object.prototype.hasOwnProperty.call(entry, 'description')) result[index].description = entry.description;
      } else {
        const newAttribute = { name: entry.name };
        if (Object.prototype.hasOwnProperty.call(entry, 'value')) newAttribute.value = entry.value;
        if (Object.prototype.hasOwnProperty.call(entry, 'description')) newAttribute.description = entry.description;
        result.push(newAttribute);
      }
    } else {
      const index = result.findIndex(attr => attr.name === entry.name);
      if (index >= 0) {
        if (Object.prototype.hasOwnProperty.call(entry, 'value')) result[index].value = entry.value;
        if (Object.prototype.hasOwnProperty.call(entry, 'description')) result[index].description = entry.description;
      } else {
        const newAttribute = { name: entry.name };
        if (Object.prototype.hasOwnProperty.call(entry, 'value')) newAttribute.value = entry.value;
        if (Object.prototype.hasOwnProperty.call(entry, 'description')) newAttribute.description = entry.description;
        result.push(newAttribute);
      }
    }
  }
  return result;
}

const DUPLICATE_CONFLICT_POLICIES = new Set(['reuse', 'allowDuplicate']);

// L0 dedup gate: normalize a name to a stable natural-key component. NFKC folds
// full-width forms, whitespace is collapsed, and case is folded, so " Widget ",
// "widget", and "Ｗidget" all collide.
function normalizeDedupName(value) {
  return String(value === undefined || value === null ? '' : value)
    .normalize('NFKC')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function findDuplicateElements(elements, element) {
  const nameKey = normalizeDedupName(element.name);
  return (elements || [])
    .filter(candidate => candidate && candidate.type === element.type && normalizeDedupName(candidate.name) === nameKey)
    .map(candidate => ({ id: candidate.id, type: candidate.type, name: candidate.name }));
}

function findDuplicateRelationships(relationships, relationship) {
  const nameKey = normalizeDedupName(relationship.name);
  return (relationships || [])
    .filter(candidate => candidate
      && candidate.source_id === relationship.source_id
      && candidate.type === relationship.type
      && candidate.target_id === relationship.target_id
      && normalizeDedupName(candidate.name) === nameKey)
    .map(candidate => ({
      id: candidate.id,
      type: candidate.type,
      source_id: candidate.source_id,
      target_id: candidate.target_id,
      name: candidate.name,
    }));
}

function findDuplicateViews(views, view) {
  const parentId = view.parent_element_id || '';
  const nameKey = normalizeDedupName(view.view_name);
  return (views || [])
    .filter(candidate => candidate
      && (candidate.parent_element_id || '') === parentId
      && normalizeDedupName(candidate.view_name) === nameKey)
    .map(candidate => ({
      view_id: candidate.view_id,
      view_name: candidate.view_name,
      parent_element_id: candidate.parent_element_id,
    }));
}

// Resolve an add against its exact natural-key candidates under the caller's
// onConflict policy: reuse (default) is find-or-create (attach the existing
// object); allowDuplicate creates only with a non-empty justification. Semantic
// similarity is handled separately (the semantic dedup gate), never here.
function resolveDuplicateConflict(options, candidates) {
  const onConflict = options.onConflict === undefined || options.onConflict === null
    ? 'reuse'
    : options.onConflict;
  if (!DUPLICATE_CONFLICT_POLICIES.has(onConflict)) {
    throw new Error(`onConflict must be one of reuse, allowDuplicate (got '${onConflict}')`);
  }
  if (candidates.length === 0) {
    return { action: 'create' };
  }
  if (onConflict === 'reuse') {
    return { action: 'reuse', existing: candidates[0] };
  }
  if (typeof options.justification !== 'string' || options.justification.trim() === '') {
    const error = new Error(
      `onConflict "allowDuplicate" for ${options.label} requires a non-empty justification.`,
    );
    error.duplicateConflicts = candidates;
    throw error;
  }
  return { action: 'create', justification: options.justification };
}

function mutationNodeId(mutation) {
  if (!mutation || typeof mutation !== 'object') {
    return '(invalid)';
  }
  if (mutation.type === 'addElement') {
    return (mutation.element && mutation.element.id) || '(addElement)';
  }
  if (mutation.type === 'addRelationship') {
    return (mutation.relationship && mutation.relationship.id) || '(addRelationship)';
  }
  if (mutation.type === 'addView') {
    return (mutation.view && mutation.view.view_id) || '(addView)';
  }
  if (mutation.type === 'updateView') {
    return mutation.view_id || mutation.id || '(updateView)';
  }
  return mutation.id || mutation.view_id || `(${mutation.type})`;
}

// Order a batch so it is order-independent: a mutation that references an object
// created later in the SAME batch is applied after its producer. Dependencies:
//   addElement     -> views it joins (view_ids)
//   addRelationship-> views it joins + its source/target elements
//   addView        -> its parent element + included elements/relationships
//   update*/remove*-> the object they target (when that object is produced here)
// A genuine cycle is reported with the id chain so the caller can split the batch.
function orderMutationsForApplication(mutations) {
  const n = mutations.length;
  const producers = new Map();
  const addProducer = (key, index) => {
    if (!key) {
      return;
    }
    if (!producers.has(key)) {
      producers.set(key, []);
    }
    producers.get(key).push(index);
  };

  mutations.forEach((mutation, index) => {
    if (!mutation || typeof mutation !== 'object') {
      return;
    }
    if (mutation.type === 'addElement' && mutation.element) {
      addProducer('element:' + mutation.element.id, index);
    }
    if (mutation.type === 'addRelationship' && mutation.relationship) {
      addProducer('relationship:' + mutation.relationship.id, index);
    }
    if (mutation.type === 'addView' && mutation.view) {
      addProducer('view:' + mutation.view.view_id, index);
    }
  });

  const dependencies = mutations.map(() => new Set());
  mutations.forEach((mutation, index) => {
    if (!mutation || typeof mutation !== 'object') {
      return;
    }
    const requireKey = (key) => {
      const matches = producers.get(key);
      if (!matches) {
        return;
      }
      for (const producerIndex of matches) {
        if (producerIndex !== index) {
          dependencies[index].add(producerIndex);
        }
      }
    };

    if (mutation.type === 'addElement') {
      for (const viewId of Array.isArray(mutation.view_ids) ? mutation.view_ids : []) {
        requireKey('view:' + viewId);
      }
    } else if (mutation.type === 'addRelationship') {
      for (const viewId of Array.isArray(mutation.view_ids) ? mutation.view_ids : []) {
        requireKey('view:' + viewId);
      }
      if (mutation.relationship) {
        requireKey('element:' + mutation.relationship.source_id);
        requireKey('element:' + mutation.relationship.target_id);
      }
    } else if (mutation.type === 'addView') {
      if (mutation.view) {
        requireKey('element:' + mutation.view.parent_element_id);
        for (const elementId of Array.isArray(mutation.view.included_elements) ? mutation.view.included_elements : []) {
          requireKey('element:' + elementId);
        }
        for (const relationshipId of Array.isArray(mutation.view.included_relationships) ? mutation.view.included_relationships : []) {
          requireKey('relationship:' + relationshipId);
        }
      }
    } else if (mutation.type === 'updateElement') {
      requireKey('element:' + mutation.id);
    } else if (mutation.type === 'updateRelationship') {
      requireKey('relationship:' + mutation.id);
    } else if (mutation.type === 'updateView') {
      requireKey('view:' + (mutation.view_id || mutation.id));
    } else if (mutation.type === 'removeView') {
      requireKey('view:' + mutation.view_id);
    } else if (mutation.type === 'removeElement') {
      requireKey('element:' + mutation.id);
    } else if (mutation.type === 'removeRelationship') {
      requireKey('relationship:' + mutation.id);
    }
  });

  const indegree = mutations.map((_, index) => dependencies[index].size);
  const dependents = mutations.map(() => []);
  dependencies.forEach((set, index) => {
    for (const dependency of set) {
      dependents[dependency].push(index);
    }
  });

  const remaining = new Set();
  for (let index = 0; index < n; index += 1) {
    remaining.add(index);
  }
  const ready = [];
  for (let index = 0; index < n; index += 1) {
    if (indegree[index] === 0) {
      ready.push(index);
    }
  }
  ready.sort((a, b) => a - b);

  const ordered = [];
  while (ready.length > 0) {
    const index = ready.shift();
    if (!remaining.has(index)) {
      continue;
    }
    remaining.delete(index);
    ordered.push(mutations[index]);
    for (const dependent of dependents[index]) {
      indegree[dependent] -= 1;
      if (indegree[dependent] === 0) {
        ready.push(dependent);
      }
    }
    ready.sort((a, b) => a - b);
  }

  if (ordered.length !== n) {
    const chain = findMutationCycle(mutations, dependencies, remaining);
    throw new Error(
      `Cyclic mutation dependencies in batch: ${chain.join(' -> ')}. `
      + 'Order the batch so each referenced object is created first, or split the mutually-dependent objects into separate calls.',
    );
  }

  return ordered;
}

function findMutationCycle(mutations, dependencies, remaining) {
  const visited = new Set();
  const inStack = new Set();
  const stack = [];
  let cycle = null;

  const visit = (index) => {
    if (cycle) {
      return;
    }
    visited.add(index);
    inStack.add(index);
    stack.push(index);
    for (const dependency of dependencies[index]) {
      if (!remaining.has(dependency)) {
        continue;
      }
      if (inStack.has(dependency)) {
        cycle = stack.slice(stack.indexOf(dependency)).concat(dependency);
        return;
      }
      if (!visited.has(dependency)) {
        visit(dependency);
      }
      if (cycle) {
        return;
      }
    }
    inStack.delete(index);
    stack.pop();
  };

  for (const index of remaining) {
    if (!visited.has(index)) {
      visit(index);
    }
    if (cycle) {
      break;
    }
  }

  const chain = cycle || [...remaining];
  return chain.map((index) => mutationNodeId(mutations[index]));
}

function applyMutations(document, mutations, options = {}) {
  const nextDocument = clone(document);
  const touchedElementIds = new Set();
  const touchedRelationshipIds = new Set();
  const touchedViewIds = new Set();
  const viewLimitCheckIds = new Set();
  const mutationSummaries = [];

  if (!Array.isArray(mutations) || mutations.length === 0) {
    throw new Error('mutations must contain at least one mutation');
  }

  // Apply in dependency order so a batch is order-independent (see
  // orderMutationsForApplication); a genuine cycle throws with the id chain.
  const orderedMutations = orderMutationsForApplication(mutations);

  for (const mutation of orderedMutations) {
    if (!mutation || typeof mutation !== 'object' || !HANDLED_MUTATION_TYPES.has(mutation.type)) {
      throw new Error(`Unsupported mutation type: ${mutation && mutation.type}`);
    }

    if (mutation.type === 'addElement') {
      requireObject(mutation.element, 'mutation.element');
      const scopedViews = requireViewScope(nextDocument.views, mutation.view_ids, 'mutation.view_ids');
      const requestedElementId = typeof mutation.element.id === 'string' && mutation.element.id !== ''
        ? mutation.element.id
        : null;
      let targetElementId;
      let elementCreated = false;
      let elementReused = false;

      const existingById = requestedElementId ? findById(nextDocument.elements, requestedElementId) : undefined;
      if (existingById) {
        // An explicit id that already exists: idempotent ONLY if it is the same
        // (type,name). Otherwise the caller picked a taken id — fail loudly instead
        // of silently attaching an unrelated element (issue #8 collision safety).
        const sameIdentity = existingById.type === mutation.element.type
          && normalizeDedupName(existingById.name) === normalizeDedupName(mutation.element.name);
        if (!sameIdentity) {
          throw new Error(
            `addElement id '${requestedElementId}' is already used by a different element `
            + `(type '${existingById.type}', name '${existingById.name}'). Choose another id (or omit id to auto-allocate one), `
            + `attach the existing element by using its id, or update it with updateArchitectureElement.`,
          );
        }
        targetElementId = requestedElementId;
        elementReused = true;
      } else {
        const candidates = findDuplicateElements(nextDocument.elements, mutation.element);
        const resolution = resolveDuplicateConflict({
          onConflict: mutation.onConflict,
          justification: mutation.justification,
          label: `element (type '${mutation.element.type}', name '${mutation.element.name}')`,
        }, candidates);
        if (resolution.action === 'reuse') {
          targetElementId = resolution.existing.id;
          elementReused = true;
        } else {
          targetElementId = requestedElementId || allocateUniqueId(
            nextDocument.elements.map(entry => entry.id),
            mutation.element.name,
            slugifyId(mutation.element.type) || 'element',
          );
          nextDocument.elements.push({ ...clone(mutation.element), id: targetElementId });
          syncViewsToElementSubdiagramViews(nextDocument, findById(nextDocument.elements, targetElementId));
          elementCreated = true;
        }
      }

      for (const view of scopedViews) {
        view.included_elements = addUnique(view.included_elements || [], [targetElementId]);
        touchedViewIds.add(view.view_id);
        viewLimitCheckIds.add(view.view_id);
      }
      touchedElementIds.add(targetElementId);
      mutationSummaries.push({
        type: mutation.type,
        id: targetElementId,
        view_ids: mutation.view_ids,
        created: elementCreated,
        ...(elementReused ? { reused: true, reusedId: targetElementId } : {}),
        ...(requestedElementId === null && elementCreated ? { allocatedId: targetElementId } : {}),
        ...(elementReused && requestedElementId && requestedElementId !== targetElementId ? { requestedId: requestedElementId } : {}),
      });
      continue;
    }

    if (mutation.type === 'updateElement') {
      requireId(mutation.id, 'mutation.id');
      requireObject(mutation.patch, 'mutation.patch');
      const element = findById(nextDocument.elements, mutation.id);
      if (!element) {
        throw new Error(`Element '${mutation.id}' does not exist`);
      }
      requirePatchDoesNotChangeElementIdentityOrType(mutation.id, mutation.patch);
      const patchesSubdiagramViews = Object.prototype.hasOwnProperty.call(mutation.patch, 'subdiagram_views');
      const patchesName = Object.prototype.hasOwnProperty.call(mutation.patch, 'name');
      const patch = clone(mutation.patch);
      if (Object.prototype.hasOwnProperty.call(patch, 'attributes')) {
        // Targeted attribute merge by name (upsert / op:'remove'), preserving every
        // attribute not mentioned in the patch — never a full-array replacement,
        // so updating one attribute cannot wipe out the others.
        patch.attributes = mergeAttributesPatch(
          Array.isArray(element.attributes) ? element.attributes : [],
          patch.attributes,
        );
      }
      if (Array.isArray(patch.testcases)) {
        // G1: merge testcases by name so an omitted testcase is preserved; only
        // an explicit { name, op:'remove' } deletes one.
        patch.testcases = losslessWriteGate.mergeTestcasesPatch(
          Array.isArray(element.testcases) ? element.testcases : [],
          patch.testcases,
        );
      }
      Object.assign(element, patch);
      if (patchesSubdiagramViews || patchesName) {
        reconcileSubdiagramViewsForElement(nextDocument, element);
      }
      touchedElementIds.add(element.id);
      mutationSummaries.push({ type: mutation.type, id: element.id });
      continue;
    }

    if (mutation.type === 'removeElement') {
      requireId(mutation.id, 'mutation.id');
      const element = findById(nextDocument.elements, mutation.id);
      if (!element) {
        throw new Error(`Element '${mutation.id}' does not exist`);
      }
      const childViewIds = collectChildViewIds(nextDocument, mutation.id);
      if (childViewIds.length > 0) {
        throw new Error(`Element '${mutation.id}' cannot be removed: it still has ${childViewIds.length} sub-view(s) mounted under it (${childViewIds.join(', ')}). Remove or re-parent those sub-views first.`);
      }
      const scopedViews = mutation.view_ids === undefined
        ? nextDocument.views
        : requireViewScope(nextDocument.views, mutation.view_ids, 'mutation.view_ids');
      const relatedRelationshipIds = nextDocument.relationships
        .filter(relationship => relationship.source_id === mutation.id || relationship.target_id === mutation.id)
        .map(relationship => relationship.id);
      for (const view of scopedViews) {
        view.included_elements = removeEntries(view.included_elements || [], [mutation.id]);
        view.included_relationships = removeEntries(view.included_relationships || [], relatedRelationshipIds);
        touchedViewIds.add(view.view_id);
      }
      const stillIncludedInView = nextDocument.views.some(view => (
        Array.isArray(view.included_elements) && view.included_elements.includes(mutation.id)
      ));
      if (!stillIncludedInView) {
        for (const view of nextDocument.views) {
          view.included_relationships = removeEntries(view.included_relationships || [], relatedRelationshipIds);
          touchedViewIds.add(view.view_id);
        }
        nextDocument.elements = nextDocument.elements.filter(entry => entry.id !== mutation.id);
      }
      const relationshipIdsStillInViews = new Set();
      for (const view of nextDocument.views) {
        for (const relationshipId of view.included_relationships || []) {
          relationshipIdsStillInViews.add(relationshipId);
        }
      }
      nextDocument.relationships = nextDocument.relationships.filter(relationship => (
        !relatedRelationshipIds.includes(relationship.id) || relationshipIdsStillInViews.has(relationship.id)
      ));
      touchedElementIds.add(mutation.id);
      for (const relationshipId of relatedRelationshipIds) {
        touchedRelationshipIds.add(relationshipId);
      }
      mutationSummaries.push({
        type: mutation.type,
        id: mutation.id,
        view_ids: mutation.view_ids,
        removed_from_graph: !stillIncludedInView,
        removed_relationship_ids: relatedRelationshipIds.filter(relationshipId => !relationshipIdsStillInViews.has(relationshipId)),
      });
      continue;
    }

    if (mutation.type === 'addRelationship') {
      requireObject(mutation.relationship, 'mutation.relationship');
      const scopedViews = requireViewScope(nextDocument.views, mutation.view_ids, 'mutation.view_ids');
      const requestedRelationshipId = typeof mutation.relationship.id === 'string' && mutation.relationship.id !== ''
        ? mutation.relationship.id
        : null;
      let targetRelationshipId;
      let sourceElementId = mutation.relationship.source_id;
      let targetEndpointId = mutation.relationship.target_id;
      let relationshipCreated = false;
      let relationshipReused = false;

      const existingById = requestedRelationshipId ? findById(nextDocument.relationships, requestedRelationshipId) : undefined;
      if (existingById) {
        // Explicit id that already exists: idempotent only for the same natural key;
        // otherwise fail loudly instead of silently attaching an unrelated edge.
        const sameIdentity = existingById.source_id === mutation.relationship.source_id
          && existingById.type === mutation.relationship.type
          && existingById.target_id === mutation.relationship.target_id
          && normalizeDedupName(existingById.name) === normalizeDedupName(mutation.relationship.name);
        if (!sameIdentity) {
          throw new Error(
            `addRelationship id '${requestedRelationshipId}' is already used by a different relationship `
            + `(source '${existingById.source_id}', type '${existingById.type}', target '${existingById.target_id}'). `
            + 'Choose another id (or omit id to auto-allocate one), or update it with updateArchitectureRelationship.',
          );
        }
        targetRelationshipId = requestedRelationshipId;
        sourceElementId = existingById.source_id;
        targetEndpointId = existingById.target_id;
        relationshipReused = true;
      } else {
        const candidates = findDuplicateRelationships(nextDocument.relationships, mutation.relationship);
        const resolution = resolveDuplicateConflict({
          onConflict: mutation.onConflict,
          justification: mutation.justification,
          label: `relationship (source '${mutation.relationship.source_id}', type '${mutation.relationship.type}', target '${mutation.relationship.target_id}', name '${mutation.relationship.name || ''}')`,
        }, candidates);
        if (resolution.action === 'reuse') {
          targetRelationshipId = resolution.existing.id;
          sourceElementId = resolution.existing.source_id;
          targetEndpointId = resolution.existing.target_id;
          relationshipReused = true;
        } else {
          targetRelationshipId = requestedRelationshipId || allocateUniqueId(
            nextDocument.relationships.map(entry => entry.id),
            mutation.relationship.name || `${mutation.relationship.source_id}-${mutation.relationship.type}-${mutation.relationship.target_id}`,
            'relationship',
          );
          nextDocument.relationships.push({ ...clone(mutation.relationship), id: targetRelationshipId });
          relationshipCreated = true;
        }
      }
      for (const view of scopedViews) {
        view.included_elements = addUnique(view.included_elements || [], [
          sourceElementId,
          targetEndpointId,
        ]);
        view.included_relationships = addUnique(view.included_relationships || [], [targetRelationshipId]);
        touchedViewIds.add(view.view_id);
      }
      touchedRelationshipIds.add(targetRelationshipId);
      mutationSummaries.push({
        type: mutation.type,
        id: targetRelationshipId,
        view_ids: mutation.view_ids,
        created: relationshipCreated,
        ...(relationshipReused ? { reused: true, reusedId: targetRelationshipId } : {}),
        ...(requestedRelationshipId === null && relationshipCreated ? { allocatedId: targetRelationshipId } : {}),
      });
      continue;
    }

    if (mutation.type === 'updateRelationship') {
      requireId(mutation.id, 'mutation.id');
      requireObject(mutation.patch, 'mutation.patch');
      const relationship = findById(nextDocument.relationships, mutation.id);
      if (!relationship) {
        throw new Error(`Relationship '${mutation.id}' does not exist`);
      }
      requirePatchDoesNotChangeRelationshipIdentityOrType(mutation.id, mutation.patch);
      const relationshipPatch = clone(mutation.patch);
      if (Array.isArray(relationshipPatch.attributes)) {
        // G1: merge relationship attributes by name (unmentioned preserved).
        relationshipPatch.attributes = losslessWriteGate.mergeRelationshipAttributesPatch(
          Array.isArray(relationship.attributes) ? relationship.attributes : [],
          relationshipPatch.attributes,
        );
      }
      Object.assign(relationship, relationshipPatch);
      for (const view of nextDocument.views) {
        if (!(view.included_relationships || []).includes(relationship.id)) {
          continue;
        }
        view.included_elements = addUnique(view.included_elements || [], [
          relationship.source_id,
          relationship.target_id,
        ]);
        // Endpoints must be present when the relationship is included (graph
        // invariant). We only ADD endpoints here; editing a relationship never
        // drops element membership -- an element's view membership is independent,
        // so pruning here could wrongly exclude an explicit member (or the
        // element's only view).
      }
      touchedRelationshipIds.add(relationship.id);
      mutationSummaries.push({ type: mutation.type, id: relationship.id });
      continue;
    }

    if (mutation.type === 'removeRelationship') {
      requireId(mutation.id, 'mutation.id');
      const relationship = findById(nextDocument.relationships, mutation.id);
      if (!relationship) {
        throw new Error(`Relationship '${mutation.id}' does not exist`);
      }
      const scopedViews = mutation.view_ids === undefined
        ? nextDocument.views
        : requireViewScope(nextDocument.views, mutation.view_ids, 'mutation.view_ids');
      for (const view of scopedViews) {
        // Removing a relationship only removes it from the view; endpoint element
        // membership is independent and MUST NOT be pruned. Pruning could drop an
        // explicit view member, or an element's only view, breaking the invariant
        // "every element is included in at least one view".
        view.included_relationships = removeEntries(view.included_relationships || [], [mutation.id]);
        touchedViewIds.add(view.view_id);
      }
      const stillIncludedInView = nextDocument.views.some(view => (
        Array.isArray(view.included_relationships) && view.included_relationships.includes(mutation.id)
      ));
      if (!stillIncludedInView) {
        nextDocument.relationships = nextDocument.relationships.filter(entry => entry.id !== mutation.id);
      }
      touchedRelationshipIds.add(mutation.id);
      mutationSummaries.push({
        type: mutation.type,
        id: mutation.id,
        view_ids: mutation.view_ids,
        removed_from_graph: !stillIncludedInView,
      });
      continue;
    }

    if (mutation.type === 'addView') {
      requireObject(mutation.view, 'mutation.view');
      const requestedViewId = typeof mutation.view.view_id === 'string' && mutation.view.view_id !== ''
        ? mutation.view.view_id
        : null;
      let targetViewId;
      let viewCreated = false;
      let viewReused = false;

      const existingById = requestedViewId ? findView(nextDocument.views, requestedViewId) : undefined;
      if (existingById) {
        // Explicit view_id that already exists: idempotent only for the same
        // (parent,name); otherwise fail loudly.
        const sameIdentity = (existingById.parent_element_id || '') === (mutation.view.parent_element_id || '')
          && normalizeDedupName(existingById.view_name) === normalizeDedupName(mutation.view.view_name);
        if (!sameIdentity) {
          throw new Error(
            `addView view_id '${requestedViewId}' is already used by a different view `
            + `(name '${existingById.view_name}', parent '${existingById.parent_element_id || ''}'). `
            + 'Choose another view_id (or omit it to auto-allocate one), or update it with updateArchitectureView.',
          );
        }
        targetViewId = requestedViewId;
        viewReused = true;
      } else {
        const candidates = findDuplicateViews(nextDocument.views, mutation.view);
        const resolution = resolveDuplicateConflict({
          onConflict: mutation.onConflict,
          justification: mutation.justification,
          label: `view (name '${mutation.view.view_name}')`,
        }, candidates);
        if (resolution.action === 'reuse') {
          targetViewId = resolution.existing.view_id;
          viewReused = true;
        } else {
          targetViewId = requestedViewId || allocateUniqueId(
            nextDocument.views.map(entry => entry.view_id),
            mutation.view.view_name,
            'view',
          );
          const newView = { ...clone(mutation.view), view_id: targetViewId };
          if (Array.isArray(newView.included_elements)) {
            newView.included_elements = addUnique([], newView.included_elements);
          }
          if (Array.isArray(newView.included_relationships)) {
            newView.included_relationships = addUnique([], newView.included_relationships);
          }
          nextDocument.views.push(newView);
          upsertSubdiagramViewIntoElement(nextDocument, newView.parent_element_id, newView);
          touchedViewIds.add(newView.view_id);
          viewLimitCheckIds.add(newView.view_id);
          viewCreated = true;
        }
      }
      mutationSummaries.push({
        type: mutation.type,
        id: targetViewId,
        created: viewCreated,
        ...(viewReused ? { reused: true, reusedId: targetViewId } : {}),
        ...(requestedViewId === null && viewCreated ? { allocatedId: targetViewId } : {}),
      });
      continue;
    }

    if (mutation.type === 'updateView') {
      const viewId = mutation.view_id || mutation.id;
      requireId(viewId, 'mutation.view_id');
      requireObject(mutation.patch, 'mutation.patch');
      const view = findView(nextDocument.views, viewId);
      if (!view) {
        throw new Error(`View '${viewId}' does not exist`);
      }
      const oldParentId = view.parent_element_id;
      const oldViewId = view.view_id;
      const patch = clone(mutation.patch);
      if (Object.prototype.hasOwnProperty.call(patch, 'included_elements')) {
        // G1: full list (legacy replace) or lossless delta { add, remove }.
        patch.included_elements = losslessWriteGate.applyViewMembershipPatch(view.included_elements || [], patch.included_elements).list;
      }
      if (Object.prototype.hasOwnProperty.call(patch, 'included_relationships')) {
        patch.included_relationships = losslessWriteGate.applyViewMembershipPatch(view.included_relationships || [], patch.included_relationships).list;
      }
      Object.assign(view, patch);
      if (oldParentId !== view.parent_element_id) {
        removeSubdiagramViewFromElement(nextDocument, oldParentId, oldViewId);
      }
      upsertSubdiagramViewIntoElement(nextDocument, view.parent_element_id, view);
      touchedViewIds.add(view.view_id);
      if (Object.prototype.hasOwnProperty.call(mutation.patch, 'included_elements')) {
        viewLimitCheckIds.add(view.view_id);
      }
      mutationSummaries.push({ type: mutation.type, id: view.view_id });
      continue;
    }

    if (mutation.type === 'removeView') {
      requireId(mutation.view_id, 'mutation.view_id');
      const view = findView(nextDocument.views, mutation.view_id);
      if (!view) {
        throw new Error(`View '${mutation.view_id}' does not exist`);
      }
      removeSubdiagramViewFromElement(nextDocument, view.parent_element_id, mutation.view_id);
      nextDocument.views = nextDocument.views.filter(entry => entry.view_id !== mutation.view_id);
      touchedViewIds.add(mutation.view_id);
      mutationSummaries.push({ type: mutation.type, id: mutation.view_id });
      continue;
    }

  }

  return {
    document: nextDocument,
    touchedElementIds: Array.from(touchedElementIds),
    touchedRelationshipIds: Array.from(touchedRelationshipIds),
    touchedViewIds: Array.from(touchedViewIds),
    viewLimitCheckIds: Array.from(viewLimitCheckIds),
    mutationSummaries,
    lossReport: losslessWriteGate.buildLossReport({
      baseDocument: document,
      mutations,
      nextDocument,
      lossAck: options.lossAck,
    }),
  };
}

function requireObject(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
}

function slugifyId(seed) {
  return String(seed == null ? '' : seed)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '');
}

// One unified id strategy for the whole framework (issue #8): a semantic slug
// derived from the entity's human name, made unique within its collection by a
// numeric suffix. Callers MAY omit an id; the server allocates one. There is no
// per-repository id strategy — ArchGraph has a single one.
function allocateUniqueId(existingIds, seed, fallbackBase) {
  const taken = new Set((Array.isArray(existingIds) ? existingIds : []).map(String));
  const base = slugifyId(seed) || fallbackBase || 'item';
  if (!taken.has(base)) {
    return base;
  }
  for (let n = 2; n < 100000; n += 1) {
    const candidate = `${base}-${String(n).padStart(3, '0')}`;
    if (!taken.has(candidate)) {
      return candidate;
    }
  }
  return `${base}-${Date.now()}`;
}

function requireId(value, label) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`${label} must be a non-empty string`);
  }
}

function requireViewScope(views, viewIds, label) {
  if (!Array.isArray(viewIds) || viewIds.length === 0) {
    throw new Error(`${label} must contain at least one view id`);
  }

  const scopedViews = [];
  const seenViewIds = new Set();
  for (const viewId of viewIds) {
    requireId(viewId, `${label}[]`);
    if (seenViewIds.has(viewId)) {
      continue;
    }
    const view = findView(views, viewId);
    if (!view) {
      throw new Error(`View '${viewId}' does not exist`);
    }
    scopedViews.push(view);
    seenViewIds.add(viewId);
  }
  return scopedViews;
}

function requirePatchDoesNotChangeElementIdentityOrType(elementId, patch) {
  if (Object.prototype.hasOwnProperty.call(patch, 'id')) {
    throw new Error(`Element '${elementId}' id cannot be updated; remove and re-add the element to change its id`);
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'type')) {
    throw new Error(`Element '${elementId}' type cannot be updated; remove and re-add the element to change its type`);
  }
}

function requirePatchDoesNotChangeRelationshipIdentityOrType(relationshipId, patch) {
  if (Object.prototype.hasOwnProperty.call(patch, 'id')) {
    throw new Error(`Relationship '${relationshipId}' id cannot be updated; remove and re-add the relationship to change its id`);
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'type')) {
    throw new Error(`Relationship '${relationshipId}' type cannot be updated; remove and re-add the relationship to change its type`);
  }
}

function findById(entries, id) {
  return Array.isArray(entries) ? entries.find(entry => entry && entry.id === id) : undefined;
}

function findView(entries, viewId) {
  return Array.isArray(entries) ? entries.find(entry => entry && entry.view_id === viewId) : undefined;
}

function removeSubdiagramViewFromElement(document, elementId, viewId) {
  if (!elementId || !viewId) {
    return;
  }
  const element = findById(document.elements, elementId);
  if (!element || !Array.isArray(element.subdiagram_views)) {
    return;
  }
  element.subdiagram_views = element.subdiagram_views.filter(entry => !(entry && entry.view_id === viewId));
}

function upsertSubdiagramViewIntoElement(document, elementId, view) {
  if (!elementId || !view || !view.view_id) {
    return;
  }
  const element = findById(document.elements, elementId);
  if (!element) {
    return;
  }
  if (!Array.isArray(element.subdiagram_views)) {
    element.subdiagram_views = [];
  }
  const existing = element.subdiagram_views.find(entry => entry && entry.view_id === view.view_id);
  if (existing) {
    existing.view_name = view.view_name;
  } else {
    element.subdiagram_views.push({ view_id: view.view_id, view_name: view.view_name });
  }
}

// Forward-sync: make every view listed in `element.subdiagram_views` point back
// to this element (stealing the view from any previous parent when necessary).
function syncViewsToElementSubdiagramViews(document, element) {
  if (!element || !Array.isArray(element.subdiagram_views)) {
    return;
  }
  for (const entry of element.subdiagram_views) {
    if (!entry || !entry.view_id) {
      continue;
    }
    const view = findView(document.views, entry.view_id);
    if (!view) {
      continue;
    }
    if (view.parent_element_id && view.parent_element_id !== element.id) {
      removeSubdiagramViewFromElement(document, view.parent_element_id, view.view_id);
    }
    view.parent_element_id = element.id;
    view.parent_element_name = element.name;
  }
}

// Bidirectional sync after an element's subdiagram_views (or name) changed:
// listed views point back, and views no longer listed stop pointing at this element.
function reconcileSubdiagramViewsForElement(document, element) {
  const currentViewIds = new Set(
    (element.subdiagram_views || [])
      .filter(entry => entry && entry.view_id)
      .map(entry => entry.view_id),
  );
  syncViewsToElementSubdiagramViews(document, element);
  for (const view of document.views || []) {
    if (view && view.parent_element_id === element.id && !currentViewIds.has(view.view_id)) {
      delete view.parent_element_id;
      delete view.parent_element_name;
    }
  }
}

function collectChildViewIds(document, elementId) {
  const viewIds = new Set();
  const element = findById(document.elements, elementId);
  if (element && Array.isArray(element.subdiagram_views)) {
    for (const entry of element.subdiagram_views) {
      if (entry && entry.view_id) {
        viewIds.add(entry.view_id);
      }
    }
  }
  for (const view of document.views || []) {
    if (view && view.parent_element_id === elementId && view.view_id) {
      viewIds.add(view.view_id);
    }
  }
  return Array.from(viewIds);
}

function addUnique(existing, additions) {
  const result = Array.isArray(existing) ? [...existing] : [];
  for (const addition of additions) {
    if (!result.includes(addition)) {
      result.push(addition);
    }
  }
  return result;
}

function removeEntries(existing, removals) {
  const removalSet = new Set(removals);
  return (Array.isArray(existing) ? existing : []).filter(entry => !removalSet.has(entry));
}

async function buildMutationResult(context, mutations, write, dependencies, lossAck) {
  markPhase('mutation:' + (write ? 'apply' : 'preview'));
  const beforeSummary = summarizeDocument(context.document);
  let mutationResult;
  try {
    mutationResult = applyMutations(context.document, mutations, { lossAck });
    markPhase('mutation:applied');
  } catch (error) {
    const errors = [String(error && error.message ? error.message : error)];
    const failed = {
      status: 'failed',
      written: false,
      graphPath: context.graphPath.relativePath,
      schemaPath: context.schemaPath.relativePath,
      mutations: [],
      touchedElementIds: [],
      touchedRelationshipIds: [],
      before: beforeSummary,
      after: beforeSummary,
      errors,
      guidance: buildFailureGuidance(errors, context.ontology),
    };
    if (error && Array.isArray(error.duplicateConflicts) && error.duplicateConflicts.length > 0) {
      failed.duplicateConflicts = error.duplicateConflicts;
      failed.guidance = addUnique(failed.guidance || [], [
        'Duplicate write blocked (L0 dedup gate): reuse the existing id with onConflict:"reuse" (find-or-create), or pass onConflict:"allowDuplicate" with a non-empty justification to create a new object.',
      ]);
    }
    return failed;
  }
  const errors = validateDocument(mutationResult.document, context.schema, {
    ontology: context.ontology,
    touchedRelationshipIds: mutationResult.touchedRelationshipIds,
    touchedViewIds: mutationResult.viewLimitCheckIds,
  });
  const validationExtensions = runValidationExtensions({
    workspaceRoot: context.workspaceRoot,
    graphPath: context.graphPath.relativePath,
    mode: 'write',
    document: mutationResult.document,
    touchedElementIds: mutationResult.touchedElementIds,
    touchedRelationshipIds: mutationResult.touchedRelationshipIds,
  });
  errors.push(...validationExtensions.errors);
  markPhase('mutation:validated');
  const afterSummary = summarizeDocument(mutationResult.document);
  const result = {
    status: errors.length === 0 ? 'passed' : 'failed',
    written: false,
    graphPath: context.graphPath.relativePath,
    schemaPath: context.schemaPath.relativePath,
    mutations: mutationResult.mutationSummaries,
    touchedElementIds: mutationResult.touchedElementIds,
    touchedRelationshipIds: mutationResult.touchedRelationshipIds,
    touchedViewIds: mutationResult.touchedViewIds,
    viewLimitCheckIds: mutationResult.viewLimitCheckIds,
    before: beforeSummary,
    after: afterSummary,
    errors,
  };
  if (validationExtensions.warnings.length > 0) {
    result.validationWarnings = validationExtensions.warnings;
  }
  if (errors.length > 0) {
    result.guidance = buildFailureGuidance(errors, context.ontology);
  }

  // Semantic dedup gate: a would-be element create is blocked when a same-type
  // semantic near-duplicate exists, unless the caller explicitly passed
  // onConflict:'allowDuplicate' (with justification). Never blocks on an
  // unavailable semantic backend. Both preview and apply surface the outcome.
  let semanticBlocked = false;
  markPhase('mutation:dedupCheck');
  if (errors.length === 0) {
    const createdAdds = selectCreatedElementAdds(mutations, mutationResult.mutationSummaries);
    const semanticDedup = await buildSemanticDedupAdvisory(context, createdAdds, dependencies);
    if (semanticDedup) {
      result.semanticDedup = semanticDedup;
      const gate = evaluateSemanticDedupGate(semanticDedup, createdAdds);
      if (gate.blocked) {
        semanticBlocked = true;
        result.status = 'failed';
        result.after = beforeSummary;
        result.semanticConflicts = gate.conflicts;
        result.errors = gate.conflicts.map(entry => (
          `Semantic duplicate for element (type '${entry.requested.type}', name '${entry.requested.name}'): `
          + `${entry.matches.map(match => `${match.id} (score ${match.score})`).join(', ')}. `
          + 'Reuse the existing element (re-call with that element id), or pass onConflict:"allowDuplicate" with a justification to create a new one.'
        ));
        result.guidance = addUnique(result.guidance || [], result.errors);
      }
    }
  }

  // Lossless write gate: block any unacknowledged content reduction (text shrink,
  // membership drop, destructive removal). Preview reports it too (status failed)
  // so the loss is visible before writing.
  const lossReport = mutationResult.lossReport;
  const hasLoss = lossReport && (
    lossReport.text.length > 0
    || lossReport.membersRemoved.length > 0
    || lossReport.objectsRemoved.length > 0
    || lossReport.testcasesRemoved.length > 0
  );
  let losslessBlocked = false;
  if (hasLoss) {
    result.lossless = lossReport;
    if (errors.length === 0 && lossReport.blocked) {
      losslessBlocked = true;
      result.status = 'failed';
      result.after = beforeSummary;
      result.errors = lossReport.reasons;
      result.guidance = addUnique(result.guidance || [], [
        ...lossReport.reasons,
        'Lossless write gate: read the current value first. For an intentional text rewrite pass acknowledgeLoss:true (and lossJustification for major loss); for a destructive removal pass acknowledgeLoss:true (a tombstone snapshot is recorded). Prefer lossless forms: testcases merge by name, view membership delta { add, remove }.',
      ]);
    }
  }

  if (errors.length > 0 || semanticBlocked || losslessBlocked || !write) {
    return result;
  }

  writeGraph(context.graphPath.absolutePath, mutationResult.document);
  result.written = true;

  {
    const removedObjects = losslessWriteGate.collectRemovedObjects(context.document, mutations, mutationResult.document);
    if (removedObjects.length > 0) {
      try {
        const tomb = losslessWriteGate.appendTombstones(context.graphPath.absolutePath, removedObjects);
        result.tombstones = { status: 'passed', path: tomb.path, count: tomb.count };
      } catch (error) {
        const message = String(error && error.message ? error.message : error);
        result.tombstones = { status: 'failed', error: message };
        result.warnings = addUnique(result.warnings || [], ['tombstone snapshot failed (non-fatal): ' + message]);
      }
    }
  }

  // WP2791: .qea projection parallel to the Neo4j trigger — non-fatal, best-effort,
  // but ALWAYS reported on the result (passed / failed / noop+reason) so a missing EA
  // update is never silent.
  {
    markPhase('mutation:qeaProjection');
    const resolved = resolveQeaProjectionTarget(context);
    const qeaTarget = resolved && resolved.target;
    if (qeaTarget) {
      try {
        const projection = await runQeaProjection(qeaTarget);
        if (projection.ok) {
          result.qeaProjection = { status: 'passed', qea: qeaTarget.qeaPath, ms: projection.ms, ...(projection.mdg ? { mdg: projection.mdg } : {}) };
        } else {
          result.qeaProjection = { status: 'failed', qea: qeaTarget.qeaPath, error: projection.error || ('exit ' + projection.code), ms: projection.ms };
          result.warnings = addUnique(result.warnings || [], ['ea-qea projection failed (non-fatal): ' + (projection.error || ('exit code ' + projection.code))]);
        }
      } catch (error) {
        result.qeaProjection = { status: 'failed', error: String(error && error.message ? error.message : error) };
        result.warnings = addUnique(result.warnings || [], ['ea-qea projection error (non-fatal): ' + String(error && error.message ? error.message : error)]);
      }
    } else {
      result.qeaProjection = {
        status: 'noop',
        reason: (resolved && resolved.reason) || 'no .qea target',
        workspaceRoot: context.workspaceRoot,
      };
      if (resolved && resolved.hasEaSignals) {
        result.warnings = addUnique(result.warnings || [], ['ea-qea projection not run: ' + ((resolved && resolved.reason) || 'no .qea target')]);
      }
    }
  }

  if (shouldSyncCanonicalGraphToNeo4j(context.graphPath.relativePath)) {
    markPhase('mutation:neo4jSync');
    try {
      const syncResult = await syncArchitectureToNeo4j({
        architecturePath: context.graphPath.relativePath,
        document: mutationResult.document,
        workspaceRoot: context.workspaceRoot,
      });
      result.neo4jSync = {
        status: 'passed',
        graphKey: syncResult.graphKey,
        counts: syncResult.counts,
      };
    } catch (error) {
      const errorMessage = String(error && error.message ? error.message : error);
      result.neo4jSync = {
        status: 'failed',
        error: errorMessage,
      };
      result.warnings = addUnique(result.warnings || [], [
        `SystemArchitecture.json was written, but Neo4j sync failed: ${errorMessage}`,
        'Run node .argo/scripts/syncSystemArchitectureToNeo4j.js to rebuild the Neo4j projection for the canonical intent graph.',
      ]);
    }
  }

  markPhase('mutation:embeddingLifecycle');
  await attachMutationEmbeddingLifecycle(context, result, mutationResult.document);
  markPhase('mutation:done');

  return result;
}

function shouldSyncCanonicalGraphToNeo4j(relativeGraphPath) {
  return normalizeRelativePath(relativeGraphPath) === normalizeRelativePath(NEO4J_DEFAULT_GRAPH_PATH);
}

async function attachMutationEmbeddingLifecycle(context, result, document) {
  if (!shouldRunMutationEmbeddingLifecycle(result)) {
    return;
  }
  try {
    const lifecycle = require(
      './graph-rag/mutationEmbeddingVectorLifecycle.js'
    ).createPersistentMutationEmbeddingLifecycle({
      repositoryRoot: context.workspaceRoot,
    });
    const embeddingLifecycle = await lifecycle.reconcile({
      canonicalWrite: {
        written: true,
        architecturePath: result.graphPath,
        document,
        mutations: result.mutations,
        touchedElementIds: result.touchedElementIds,
        touchedRelationshipIds: result.touchedRelationshipIds,
        touchedViewIds: result.touchedViewIds,
      },
      preview: false,
      gates: {
        [LIVE_PROVIDER_OPT_IN]: process.env[LIVE_PROVIDER_OPT_IN],
        [W31_LIVE_OPT_IN]: process.env[W31_LIVE_OPT_IN],
      },
    });
    result.embeddingLifecycle = embeddingLifecycle;
    result.alignment = embeddingLifecycle.alignment || buildMutationAlignment(embeddingLifecycle);
    result.businessComplete = result.alignment && result.alignment.state === 'Aligned';
  } catch (error) {
    result.embeddingLifecycle = buildMutationEmbeddingLifecycleFailure(error, result);
    result.alignment = buildMutationAlignment(result.embeddingLifecycle);
    result.businessComplete = false;
  }
}

function shouldRunMutationEmbeddingLifecycle(result) {
  return result
    && result.status === 'passed'
    && result.written === true
    && normalizeRelativePath(result.graphPath) === normalizeRelativePath(DEFAULT_GRAPH_PATH)
    && (
      (Array.isArray(result.touchedElementIds) && result.touchedElementIds.length > 0)
      || (Array.isArray(result.touchedRelationshipIds) && result.touchedRelationshipIds.length > 0)
      || (Array.isArray(result.touchedViewIds) && result.touchedViewIds.length > 0)
    );
}

function buildMutationAlignment(embeddingLifecycle) {
  const state = embeddingLifecycle && embeddingLifecycle.alignmentState
    ? embeddingLifecycle.alignmentState
    : 'Failed';
  return Object.freeze({
    state,
    pureSemanticQueryRejected: state !== 'Aligned',
    category: state === 'Aligned' ? 'SEMANTIC_INDEX_ALIGNED' : 'SEMANTIC_INDEX_NOT_ALIGNED',
    fullSnapshotFallback: false,
  });
}

function buildMutationEmbeddingLifecycleFailure(error, result) {
  const category = error && error.category ? error.category : 'W31_MUTATION_VECTOR_LIFECYCLE_FAILED';
  return Object.freeze({
    mutation: Object.freeze({
      applied: true,
      architecturePath: result.graphPath,
    }),
    touchedRecords: [],
    provider: Object.freeze({
      profile: Object.freeze({
        provider: W31_APPROVED_PROFILE.provider,
        model: W31_APPROVED_PROFILE.model,
        version: W31_APPROVED_PROFILE.version,
        dimensions: W31_APPROVED_PROFILE.dimensions,
      }),
      offlineEvidenceAccepted: false,
      realRequestCount: 0,
    }),
    vectorEvidence: [],
    vectorQuery: Object.freeze({
      returnedTouchedRecordIds: [],
    }),
    alignmentState: 'Failed',
    failureMatrix: Object.freeze([
      Object.freeze({
        name: 'automatic-mutation-lifecycle-failure',
        alignmentState: 'Failed',
        category,
        pureSemanticQueryRejected: true,
        semanticQueryRejection: Object.freeze({
          request: null,
          status: 'rejected',
          alignmentState: 'Failed',
          category: 'SEMANTIC_INDEX_NOT_ALIGNED',
          fullSnapshotFallback: false,
        }),
        offlineEvidenceAccepted: false,
      }),
    ]),
    pureSemanticQueryRejected: true,
    semanticQueryRejection: Object.freeze({
      request: null,
      status: 'rejected',
      alignmentState: 'Failed',
      category: 'SEMANTIC_INDEX_NOT_ALIGNED',
      fullSnapshotFallback: false,
    }),
    secretLeaks: [],
  });
}

function buildFailureGuidance(errors, ontology) {
  const guidance = [];
  for (const error of errors || []) {
    addGuidanceForError(guidance, String(error), ontology);
  }
  if (guidance.length === 0 && Array.isArray(errors) && errors.length > 0) {
    guidance.push('Inspect the error text, call getSystemArchitecture with an explicit semantic query to refresh relevant ids, use getIntentElementContext for focused dependency context when needed, then retry with previewSystemArchitectureMutation before writing. Use an omitted-query full snapshot only when exact complete view membership is required.');
  }
  return guidance;
}

function addGuidanceForError(guidance, error, ontology) {
  const language = ontology && ontology.language ? ontology.language : 'ArchiMate 3.2';
  const matrixLabel = ontology && ontology.matrixErrorLabel ? ontology.matrixErrorLabel : 'ArchiMate 3.2 relationship matrix';
  if (error.includes('mutation.view_ids must contain at least one view id')) {
    pushUnique(guidance, 'Select the target view_ids explicitly. Prefer getSystemArchitecture with an explicit semantic query to find relevant views, then use getIntentElementContext for focused element dependencies when needed. Use a full snapshot only if exact complete view membership is required.');
  }
  if (error.includes(`violates ${matrixLabel}`)) {
    pushUnique(guidance, `Check relationship.type and the source and target element types against ${language}. If the intended meaning is still valid, choose a compliant relationship type or change the endpoint element types by remove-and-add.`);
  }
  if (error.includes('uses unsupported') && error.includes('relationship type')) {
    pushUnique(guidance, `Use relationship.type for the relationship type and choose one of the schema-supported ${language} relationship types.`);
  }
  if (error.includes('id cannot be updated') || error.includes('type cannot be updated')) {
    pushUnique(guidance, 'Do not patch immutable identity or type fields. To change an id or type, remove the existing element or relationship, then add the replacement with the desired id or type.');
  }
  if (error.includes('must be included in at least one view')) {
    pushUnique(guidance, 'Every element and relationship must belong to at least one view. Add it with view_ids, or add the existing object to an appropriate view before validating again.');
  }
  if (error.includes('must declare parent_element_id') || error.includes('top-level view')) {
    const rootViewName = ontology && ontology.invariants && ontology.invariants.rootViewName
      ? ontology.invariants.rootViewName
      : 'SystemArchitecture';
    pushUnique(guidance, `Keep exactly one top-level view${rootViewName ? ` named ${rootViewName}` : ''}. For any sub-view, set parent_element_id to an existing element and keep parent_element_name aligned with that element name.`);
  }
  if (error.includes('must contain at most') && error.includes('elements')) {
    const maxElements = ontology && ontology.invariants && ontology.invariants.maxElementsPerView !== undefined && ontology.invariants.maxElementsPerView !== null
      ? ontology.invariants.maxElementsPerView
      : 15;
    pushUnique(guidance, `Do not force more than ${maxElements} included_elements into one view. Pause and think about layered architecture: split the view into layered sub-views, attach each sub-view with parent_element_id, and move lower-level elements into the appropriate child view before retrying.`);
  }
  if (error.includes('does not exist') || error.includes('references missing')) {
    pushUnique(guidance, 'Refresh current ids with getSystemArchitecture semantic query first, then call getIntentElementContext for any returned element that needs dependency context. Do not guess ids; use existing element, relationship, and view ids or create missing objects first.');
  }
}

function pushUnique(entries, entry) {
  if (!entries.includes(entry)) {
    entries.push(entry);
  }
}

function summarizeDocument(document) {
  return {
    elementCount: Array.isArray(document.elements) ? document.elements.length : 0,
    relationshipCount: Array.isArray(document.relationships) ? document.relationships.length : 0,
    viewCount: Array.isArray(document.views) ? document.views.length : 0,
  };
}

// --- WP2791: post-canonical-write .qea projection (parallel to Neo4j sync, non-fatal) ---
// Target resolution (decision qea-full-wholefile-argo-scripts-no-config): env ARGO_EA_QEA >
// the single *.qea at the workspace root (0/many -> no-op with an explicit log). NO config file.
// Projection script runs from argo/scripts (same package as the MCP runtime), so a workspace
// does not need to ship its own projection script (bundled argo/scripts module).
function resolveQeaProjectionTarget(context) {
  const none = (reason, hasEaSignals) => ({ target: null, reason, hasEaSignals: !!hasEaSignals });
  try {
    const workspaceRoot = String(context && context.workspaceRoot ? context.workspaceRoot : '');
    if (!workspaceRoot || !fs.existsSync(workspaceRoot)) { return none('workspace root unavailable: ' + workspaceRoot, true); }
    const graphAbsolute = context.graphPath && context.graphPath.absolutePath ? context.graphPath.absolutePath : null;
    if (!graphAbsolute || !fs.existsSync(graphAbsolute)) { return none('canonical graph not found under ' + workspaceRoot, false); }
    const pick = (p) => (p && fs.existsSync(p) ? path.resolve(p) : null);
    const envTarget = process.env.ARGO_EA_QEA;
    let qeaPath = pick(envTarget);
    if (qeaPath) { return { target: { qeaPath, graphPath: graphAbsolute, workspaceRoot } }; }
    let qeas = [];
    try { qeas = fs.readdirSync(workspaceRoot).filter((n) => n.toLowerCase().endsWith('.qea')).sort(); } catch { /* ignore */ }
    if (qeas.length === 1) {
      return { target: { qeaPath: path.resolve(workspaceRoot, qeas[0]), graphPath: graphAbsolute, workspaceRoot } };
    }
    let eaFiles = [];
    try { eaFiles = fs.readdirSync(workspaceRoot).filter((n) => /\.(qea|feap|eap)$/i.test(n)).sort(); } catch { /* ignore */ }
    if (qeas.length > 1) {
      const reason = `${qeas.length} *.qea files found at the workspace root (${qeas.join(', ')}); expected exactly one or set ARGO_EA_QEA`;
      console.log('[ea-qea] projection target: none (' + reason + ') in ' + workspaceRoot);
      return none(reason, true);
    }
    const legacy = eaFiles.filter((n) => /\.(feap|eap)$/i.test(n));
    if (legacy.length > 0) {
      const reason = `EA model is a legacy ${legacy.join(', ')} (Firebird/Jet); the direct .qea projection cannot write it — convert to .qea (EA 17.2+) or set ARGO_EA_QEA to a .qea target`;
      console.log('[ea-qea] projection target: none (' + reason + ') in ' + workspaceRoot);
      return none(reason, true);
    }
    if (envTarget) {
      const reason = 'ARGO_EA_QEA points to a missing .qea file: ' + envTarget;
      console.log('[ea-qea] projection target: none (' + reason + ')');
      return none(reason, true);
    }
    console.log('[ea-qea] projection target: none in ' + workspaceRoot);
    return none('no .qea target found (set ARGO_EA_QEA or place exactly one *.qea at the workspace root)', false);
  } catch (error) {
    console.log('[ea-qea] projection target resolution failed: ' + String(error && error.message ? error.message : error));
    return none('EA .qea target resolution failed: ' + String(error && error.message ? error.message : error), true);
  }
}

function runQeaProjection(target) {
  // Synchronous child: this runs right before the async Neo4j sync + embedding
  // lifecycle. An async child leaves a libuv handle closing while subsequent
  // async I/O (fetch / neo4j-driver) proceeds, which on Windows can trip a
  // native `UV_HANDLE_CLOSING` assertion and abort the whole MCP. spawnSync has
  // no lingering handle (~150ms, bounded); the caller's `await` still applies.
  const script = path.join(__dirname, 'ea-qea-sync.js');
  const started = Date.now();
  if (!fs.existsSync(script)) {
    return { ok: false, error: 'argo/scripts/ea-qea-sync.js missing', ms: 0 };
  }
  const snapshotDir = path.join(target.workspaceRoot, '.argo', 'temp', 'qea-backups');
  // -y enables the projection-owned delete reconcile: objects that carry a schema anchor
  // (t_object.Alias / t_connectortag schema_id) but are no longer in canonical are removed
  // from the .qea, so a graph-side deletion actually disappears from EA on the next
  // projection. Human-drawn (un-anchored) content is never a delete candidate.
  const args = [script, '--mode', 'sync', '--graph', target.graphPath, '--qea', target.qeaPath, '--snapshot-dir', snapshotDir, '-y'];
  try {
    const res = spawnSync(process.execPath, args, { cwd: target.workspaceRoot, windowsHide: true, encoding: 'utf8', timeout: 120000 });
    const ok = res.status === 0;
    let mdg = null;
    try {
      const output = String(res.stdout || '');
      const reportStart = output.indexOf('{');
      if (reportStart >= 0) mdg = JSON.parse(output.slice(reportStart)).mdg || null;
    } catch { /* preserve projection status if an older CLI omitted structured output */ }
    return {
      ok,
      code: res.status,
      ms: Date.now() - started,
      ...(mdg ? { mdg } : {}),
      stderr: String(res.stderr || '').slice(0, 600),
      ...(ok ? {} : { error: String((res.stderr || '').slice(0, 600) || ('exit ' + res.status)) }),
    };
  } catch (error) {
    return { ok: false, error: String(error && error.message ? error.message : error), ms: Date.now() - started };
  }
}

function writeGraph(graphPath, document) {
  const tempPath = `${graphPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tempPath, `${JSON.stringify(document, null, 2)}\n`, 'utf8');
  fs.renameSync(tempPath, graphPath);
}

function validateAgainstSchema(value, schemaNode, pointer, errors, rootSchema) {
  if (!schemaNode || typeof schemaNode !== 'object') {
    return;
  }

  const resolvedSchema = schemaNode.$ref ? resolveRef(schemaNode.$ref, rootSchema, errors, pointer) : schemaNode;
  if (!resolvedSchema) {
    return;
  }

  if (resolvedSchema.const !== undefined && !isDeepStrictEqual(value, resolvedSchema.const)) {
    errors.push(`${pointer} must equal ${JSON.stringify(resolvedSchema.const)}`);
    return;
  }

  if (resolvedSchema.enum && !resolvedSchema.enum.some(option => isDeepStrictEqual(option, value))) {
    errors.push(`${pointer} must be one of: ${resolvedSchema.enum.map(option => JSON.stringify(option)).join(', ')}`);
    return;
  }

  if (resolvedSchema.type !== undefined) {
    validateType(value, resolvedSchema.type, pointer, errors);
    if (!typeMatches(value, resolvedSchema.type)) {
      return;
    }
  }

  if (typeof resolvedSchema.minLength === 'number' && (typeof value !== 'string' || value.length < resolvedSchema.minLength)) {
    errors.push(`${pointer} must be at least ${resolvedSchema.minLength} character(s) long`);
  }

  if (resolvedSchema.pattern) {
    const matcher = new RegExp(resolvedSchema.pattern);
    if (typeof value !== 'string' || !matcher.test(value)) {
      errors.push(`${pointer} must match pattern ${JSON.stringify(resolvedSchema.pattern)}`);
    }
  }

  if (typeof resolvedSchema.minItems === 'number' && (!Array.isArray(value) || value.length < resolvedSchema.minItems)) {
    errors.push(`${pointer} must contain at least ${resolvedSchema.minItems} item(s)`);
  }

  if (resolvedSchema.type === 'object') {
    validateObject(value, resolvedSchema, pointer, errors, rootSchema);
    return;
  }

  if (resolvedSchema.type === 'array') {
    validateArray(value, resolvedSchema, pointer, errors, rootSchema);
  }
}

function validateObject(value, schemaNode, pointer, errors, rootSchema) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return;
  }

  const properties = schemaNode.properties || {};
  const required = Array.isArray(schemaNode.required) ? schemaNode.required : [];
  for (const key of required) {
    if (!(key in value)) {
      errors.push(`${pointer} is missing required property '${key}'`);
    }
  }

  if (schemaNode.additionalProperties === false) {
    for (const key of Object.keys(value)) {
      if (!(key in properties)) {
        errors.push(`${pointer} contains unsupported property '${key}'`);
      }
    }
  }

  for (const [key, propertySchema] of Object.entries(properties)) {
    if (key in value) {
      validateAgainstSchema(value[key], propertySchema, `${pointer}.${key}`, errors, rootSchema);
    }
  }
}

function validateArray(value, schemaNode, pointer, errors, rootSchema) {
  if (!Array.isArray(value)) {
    return;
  }

  if (schemaNode.items) {
    value.forEach((entry, index) => {
      validateAgainstSchema(entry, schemaNode.items, `${pointer}[${index}]`, errors, rootSchema);
    });
  }
}

function validateType(value, expectedType, pointer, errors) {
  if (!typeMatches(value, expectedType)) {
    const printableType = Array.isArray(expectedType) ? expectedType.join(' or ') : expectedType;
    errors.push(`${pointer} must be of type ${printableType}`);
  }
}

function typeMatches(value, expectedType) {
  if (Array.isArray(expectedType)) {
    return expectedType.some(candidate => typeMatches(value, candidate));
  }
  switch (expectedType) {
    case 'object':
      return value !== null && typeof value === 'object' && !Array.isArray(value);
    case 'array':
      return Array.isArray(value);
    case 'string':
      return typeof value === 'string';
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'null':
      return value === null;
    default:
      return true;
  }
}

function resolveRef(ref, rootSchema, errors, pointer) {
  if (!ref.startsWith('#/')) {
    errors.push(`${pointer} uses unsupported $ref '${ref}'`);
    return undefined;
  }

  const segments = ref.slice(2).split('/');
  let current = rootSchema;
  for (const segment of segments) {
    if (!current || typeof current !== 'object' || !(segment in current)) {
      errors.push(`${pointer} references missing schema path '${ref}'`);
      return undefined;
    }
    current = current[segment];
  }
  return current;
}

function isDeepStrictEqual(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

// One-field read path. The intent is the only thing the agent must supply;
// `purpose` is a strictness opt-in (`audit`), not a required ceremony, and it
// defaults to `general`. A bare intent string is accepted as shorthand for
// `{ purpose: 'general', intent }`, so the cheapest way to ask is also the
// correct way to ask (see QueryPriorityGuideline / ToolsGuideline).
function normalizeExplicitQuery(query) {
  if (typeof query === 'string') {
    return { purpose: 'general', intent: query };
  }
  if (!query || typeof query !== 'object' || Array.isArray(query)) {
    return null;
  }
  return { ...query, purpose: query.purpose === undefined ? 'general' : query.purpose };
}

function validateExplicitQuery(query) {
  const normalized = normalizeExplicitQuery(query);
  if (!normalized) {
    return queryError(
      'QUERY_INTENT_REQUIRED',
      'Explicit queries require a non-blank intent (pass query.intent or a bare intent string)',
    );
  }
  if (!LEGAL_QUERY_PURPOSES.has(normalized.purpose)) {
    return queryError('QUERY_PURPOSE_INVALID', `Unsupported query purpose: ${normalized.purpose}`);
  }
  if (typeof normalized.intent !== 'string' || normalized.intent.trim().length === 0) {
    return queryError('QUERY_INTENT_REQUIRED', 'Explicit queries require a non-blank intent');
  }
  if (
    normalized.purpose === 'audit'
    && (typeof normalized.subject !== 'string' || normalized.subject.trim().length === 0)
  ) {
    return queryError('AUDIT_SUBJECT_REQUIRED', 'Audit queries require a non-blank subject');
  }

  return {
    status: 'passed',
    query: {
      ...normalized,
      intent: normalized.intent.trim(),
      ...(normalized.subject === undefined ? {} : { subject: normalized.subject.trim() }),
    },
  };
}

function validateSemanticQueryResponseShapeControls(query) {
  for (const field of FORBIDDEN_RESPONSE_SHAPE_CONTROL_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(query, field)) {
      continue;
    }
    if (FORBIDDEN_RESPONSE_SHAPE_CONTROL_VALUES.has(String(query[field]).trim().toLowerCase())) {
      return queryError(
        'QUERY_RESPONSE_SHAPE_CONTROL_FORBIDDEN',
        `Semantic query response-shape control '${field}' is forbidden`,
      );
    }
  }
  for (const flag of FORBIDDEN_RESPONSE_SHAPE_CONTROL_FLAGS) {
    if (
      Object.prototype.hasOwnProperty.call(query, flag)
      && query[flag] !== false
      && query[flag] !== null
      && query[flag] !== undefined
    ) {
      return queryError(
        'QUERY_RESPONSE_SHAPE_CONTROL_FORBIDDEN',
        `Semantic query response-shape control '${flag}' is forbidden`,
      );
    }
  }
  return { status: 'passed' };
}

function isOrdinarySemanticQuery(query) {
  return !!query
    && typeof query === 'object'
    && !Array.isArray(query);
}

function isCanonicalSubsetSemanticContract(query, options = {}) {
  if (!isOrdinarySemanticQuery(query)) {
    return false;
  }
  if (!Array.isArray(query.anchors) || query.anchors.length === 0) {
    return !!(
      options.defaultNoAnchorSubset
      || options.architecturePath
    );
  }
  return query.anchors.some(anchor => !/^grag-[a-z0-9-]+$/.test(String(anchor)));
}

function semanticContractOptions(args = {}, dependencies = undefined) {
  return {
    architecturePath: args.architecturePath,
    canonicalDocument: args.canonicalDocument,
    defaultNoAnchorSubset: !dependencies
      || !!dependencies.canonicalSubsetForNoAnchor
      || !!(
        dependencies.semanticOperatorJourney
        && dependencies.semanticOperatorJourney.canonicalSubsetForNoAnchor
      ),
  };
}

function queryError(category, message, extras = {}) {
  return {
    status: 'failed',
    error: { category, message, ...extras },
  };
}

function toolResult(payload, structuredContent = undefined) {
  return {
    ...payload,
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

// Compact JSON serialization for QEA draft reads/writes: the MCP text payload is
// parsed by agents, not humans, so indentation only inflates tokens (~30-45%).
function qeaToolResult(payload) {
  return {
    ...payload,
    content: [
      {
        type: 'text',
        text: JSON.stringify(payload),
      },
    ],
    isError: payload.status === 'failed',
  };
}

function mutationToolResult(payload, write) {
  if (write !== true || isMutationResponseDebugEnabled()) {
    return toolResult(payload);
  }
  return toolResult(compactMutationResponse(payload));
}

function isMutationResponseDebugEnabled() {
  return process.env.ARGO_MCP_MUTATION_RESPONSE_DEBUG === '1';
}

function compactMutationResponse(payload) {
  const compact = {
    status: payload && payload.status,
    written: Boolean(payload && payload.written),
  };
  // A successful write must tell the caller which id was used/allocated and whether
  // it created or reused — otherwise an omitted (auto-allocated) id is invisible
  // and an id collision would look like a create. Kept to a few fields (issue #8).
  if (Array.isArray(payload && payload.mutations) && payload.mutations.length > 0) {
    compact.mutations = payload.mutations.map((entry) => ({
      type: entry.type,
      id: entry.id,
      created: entry.created,
      ...(entry.reused ? { reused: true, reusedId: entry.reusedId } : {}),
      ...(entry.allocatedId ? { allocatedId: entry.allocatedId } : {}),
    }));
  }
  if (payload && payload.embeddingLifecycle && payload.embeddingLifecycle.state) {
    compact.embeddingLifecycle = { state: payload.embeddingLifecycle.state };
  }
  // Successful writes stay compact but downstream projection side effects (EA .qea,
  // Neo4j) and non-fatal warnings must stay observable — a caller deciding whether
  // "the EA file reflects this write" relies on qeaProjection.status (passed /
  // failed / noop + reason), never on silence.
  if (payload && payload.qeaProjection) {
    const q = payload.qeaProjection;
    if (q.status === 'passed') {
      compact.qeaProjection = { status: 'passed', ms: q.ms, ...(q.mdg ? { mdg: q.mdg } : {}) };
    } else if (q.status === 'noop') {
      compact.qeaProjection = { status: 'noop', reason: q.reason };
    } else {
      compact.qeaProjection = { status: q.status, error: q.error || q.reason };
    }
  }
  if (payload && payload.neo4jSync) {
    compact.neo4jSync = { status: payload.neo4jSync.status };
  }
  // L1 dedup advisory must survive the compact successful-write response: it is
  // the whole point of surfacing (advisory) semantic near-duplicates to the caller.
  if (payload && payload.semanticDedup) {
    compact.semanticDedup = payload.semanticDedup;
  }
  if (Array.isArray(payload && payload.warnings) && payload.warnings.length > 0) {
    compact.warnings = payload.warnings;
  }
  // Failed actual writes must retain business diagnostics (e.g. View15 maximum/observed)
  // so callers can distinguish reject reasons; successful writes stay compact.
  if (payload && payload.status === 'failed') {
    if (Array.isArray(payload.errors)) {
      compact.errors = payload.errors;
    }
    if (Array.isArray(payload.guidance)) {
      compact.guidance = payload.guidance;
    }
    if (Array.isArray(payload.semanticConflicts)) {
      compact.semanticConflicts = payload.semanticConflicts;
    }
  }
  return compact;
}

// The typed getSystemArchitecture output contract (see
// GET_SYSTEM_ARCHITECTURE_OUTPUT_SCHEMA). The error variant allows only the
// listed keys, so any error (local or mirrored from a cross-project read) is
// projected onto that shape with category + message guaranteed. Exposed so the
// argo MCP server can build the SAME structuredContent for a cross-project read
// (which bypasses this module's callTool) instead of returning a result without
// structuredContent — which violates the declared outputSchema (-32600).
const GET_SYSTEM_ARCHITECTURE_ERROR_KEYS = Object.freeze([
  'category', 'message', 'action', 'fullSnapshotFallback', 'state',
  'canonicalVersion', 'contentVersion', 'indexVersion',
  'completedChannels', 'missingChannels', 'mismatchedChannels',
]);

function normalizeGetSystemArchitectureError(error) {
  const source = error && typeof error === 'object' ? error : {};
  const normalized = {};
  for (const key of GET_SYSTEM_ARCHITECTURE_ERROR_KEYS) {
    if (Object.prototype.hasOwnProperty.call(source, key) && source[key] !== undefined) {
      normalized[key] = source[key];
    }
  }
  if (typeof normalized.category !== 'string' || normalized.category === '') {
    normalized.category = 'GET_SYSTEM_ARCHITECTURE_ERROR';
  }
  if (typeof normalized.message !== 'string' || normalized.message === '') {
    normalized.message = typeof source.reason === 'string' && source.reason !== ''
      ? source.reason
      : 'getSystemArchitecture failed';
  }
  return normalized;
}

function buildGetSystemArchitectureStructuredContent(payload) {
  const failed = Boolean(payload) && payload.status === 'failed';
  return {
    version: '1.0',
    mode: failed ? 'error' : 'semantic-query',
    document: failed ? null : (payload && payload.document === undefined ? null : payload.document),
    query: failed ? null : ((payload && payload.query) || null),
    error: failed ? normalizeGetSystemArchitectureError(payload.error) : null,
  };
}

function getSystemArchitectureResult(payload) {
  return toolResult(payload, buildGetSystemArchitectureStructuredContent(payload));
}

// Single entry for every mutating MCP call. A write is a whole-file
// read-modify-write, so the read (loadContext) must happen INSIDE the
// cross-process lock: two agent processes each reading v1 and writing v2/v2'
// would otherwise silently drop one mutation (lost update). Previews (write ===
// false) stay lock-free -- a whole-file rename never exposes a torn document.
async function runMutationCall(args, write, dependencies, buildMutations, lossAck) {
  if (!write) {
    const context = await loadContext(args);
    const result = await buildMutationResult(context, buildMutations(), false, dependencies, lossAck);
    return mutationToolResult(attachContextWarnings(result, context), false);
  }
  const workspaceRoot = resolveWorkspaceRoot(args);
  const graphPath = resolveWorkspacePath(workspaceRoot, args.architecturePath || DEFAULT_GRAPH_PATH);
  try {
    return await withGraphWriteLock(graphPath.absolutePath, async () => {
      // Pin the resolved workspace: the lock wait is an await, and an in-process
      // host adapter (the EA web service) swaps ARGO_REPO_ROOT around each MCP
      // call, so re-resolving from the environment here could target a DIFFERENT
      // workspace than the one whose lock was taken.
      const context = await loadContext({ ...args, workspaceRoot });
      const result = await buildMutationResult(context, buildMutations(), true, dependencies, lossAck);
      return mutationToolResult(attachContextWarnings(result, context), true);
    });
  } catch (error) {
    if (!error || error.category !== 'GRAPH_WRITE_LOCK_TIMEOUT') {
      throw error;
    }
    return mutationToolResult({
      status: 'failed',
      written: false,
      graphPath: graphPath.relativePath,
      errors: [error.message],
      guidance: [error.action],
      error: { category: error.category, message: error.message, action: error.action },
    }, true);
  }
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

async function callTool(name, args = {}, dependencies = undefined) {
  if (QEA_TOOL_NAMES.has(name)) {
    const root = resolveWorkspaceRoot(args);
    const envPath = process.env.ARGO_EA_QEA;
    const candidates = [];
    if (envPath) candidates.push(path.isAbsolute(envPath) ? envPath : path.resolve(root, envPath));
    else {
      try { candidates.push(...fs.readdirSync(root).filter(file => file.toLowerCase().endsWith('.qea')).map(file => path.join(root,file))); } catch {}
    }
    const existing = [...new Set(candidates)].filter(file => fs.existsSync(file));
    if (existing.length !== 1) {
      const error = new Error(existing.length ? `multiple QEA models found (${existing.map(path.basename).join(', ')}); set ARGO_EA_QEA` : 'no QEA model found (set ARGO_EA_QEA or place one .qea at the workspace root)');
      error.category = 'QEA_TARGET_ERROR';
      error.action = 'Set ARGO_EA_QEA or place exactly one .qea at the workspace root';
      throw error;
    }
    const semanticQea = require('./qea-semantic-mcp.js');
    const resolved=loadSchemaBundleAndOntology(root);
    const mdgTools=require('./ea-mdg.js');
    const eaTypeMapping = mdgTools.writeMdgTechnology(root, { writeTechnology: false }).mapping;
    if (name === 'qea_read_model' && args.context === true) {
      if (args.kind !== 'element' && args.kind !== 'diagram') {
        return qeaToolResult({
          status: 'failed',
          error: { category: 'UNSUPPORTED_CONTEXT_KIND', message: 'context:true supports kind element or diagram' },
        });
      }
      const draftTarget = require('./qea-draft-target.js');
      const snapshot = draftTarget.readDraftDocument(existing[0], { typeMapping: eaTypeMapping });
      const draftContext = {
        workspaceRoot: root,
        graphPath: { absolutePath: existing[0], relativePath: path.basename(existing[0]) },
        schemaPath: resolved.bundle.schema,
        schemaBundle: resolved.bundle,
        ontology: resolved.ontology,
        document: snapshot.document,
        schema: resolved.bundle.schemaDocument,
        target: 'draft',
      };
      if (args.kind === 'element') {
        const located = draftTarget.resolveDraftElement(snapshot, args);
        if (located.status !== 'passed') {
          return qeaToolResult({
            status: 'failed',
            error: { category: located.status === 'ambiguous' ? 'ELEMENT_AMBIGUOUS' : 'ELEMENT_NOT_FOUND', message: located.error },
            candidates: located.candidates || [],
          });
        }
        let response = buildIntentElementContext(draftContext, { ...args, elementId: located.element.id });
        if (args.descendantDepth !== undefined || args.includeSubviews === true) {
          response = draftTarget.expandDraftElementContext(snapshot, response, args);
          response = applyContextBudget(response, resolveContextMaxBytes(args));
        }
        return qeaToolResult({
          ...response,
          qea: path.basename(existing[0]),
          savedModelOnly: true,
          target: 'draft',
          resolved: { kind: 'element', id: located.element.id, ea_guid: located.element.ea_guid || null, provenance: located.element.provenance || null },
        });
      }
      const located = draftTarget.resolveDraftView(snapshot, args);
      if (located.status !== 'passed') {
        return qeaToolResult({
          status: 'failed',
          error: { category: located.status === 'ambiguous' ? 'VIEW_AMBIGUOUS' : 'VIEW_NOT_FOUND', message: located.error },
          candidates: located.candidates || [],
        });
      }
      const response = buildViewContext(draftContext, { ...args, view_id: located.view.view_id });
      return qeaToolResult({
        ...response,
        qea: path.basename(existing[0]),
        savedModelOnly: true,
        target: 'draft',
        resolved: { kind: 'diagram', view_id: located.view.view_id, ea_guid: located.view.ea_guid || null, provenance: located.view.provenance || null },
      });
    }
    if (name === 'qea_apply_mutations') {
      const enums=resolveTypeEnums(resolved.bundle);
      for(const mutation of (args.mutations||[])){
        const type=mutation.type==='addElement' ? mutation.element?.type : mutation.type==='addRelationship' ? mutation.relationship?.type : null;
        const allowed=mutation.type==='addElement' ? enums.elementTypes : mutation.type==='addRelationship' ? enums.relationshipTypes : null;
        if(type && Array.isArray(allowed) && allowed.length && !allowed.includes(type)) {
          const error = new Error(`type ${type} is not declared by the workspace ontology bundle`);
          error.category = 'QEA_VALIDATION_ERROR';
          error.action = 'Fix the mutation payload and retry';
          error.field = mutation.type === 'addElement' ? 'element.type' : 'relationship.type';
          throw error;
        }
      }
    }
    let readArgs = args;
    if (name === 'qea_read_model') {
      const hasGuid = typeof args.guid === 'string' && args.guid.trim() !== '';
      const hasLocator = args.id !== undefined || args.alias !== undefined || args.name !== undefined
        || args.elementId !== undefined || args.elementName !== undefined
        || args.view_id !== undefined || args.view_name !== undefined;
      if (!hasGuid && hasLocator && (args.kind === 'element' || args.kind === 'diagram')) {
        const draftTarget = require('./qea-draft-target.js');
        const snapshot = draftTarget.readDraftDocument(existing[0], { typeMapping: eaTypeMapping });
        const located = args.kind === 'element'
          ? draftTarget.resolveDraftElement(snapshot, args)
          : draftTarget.resolveDraftView(snapshot, args);
        if (located.status !== 'passed') {
          const kindPrefix = args.kind === 'element' ? 'ELEMENT' : 'VIEW';
          return qeaToolResult({
            status: 'failed',
            error: { category: located.status === 'ambiguous' ? kindPrefix + '_AMBIGUOUS' : kindPrefix + '_NOT_FOUND', message: located.error },
            candidates: located.candidates || [],
          });
        }
        readArgs = { ...args, guid: args.kind === 'element' ? located.element.ea_guid : located.view.ea_guid };
      }
    }
    const qeaOptions = { typeMapping: eaTypeMapping, ontology: resolved.ontology };
    if (typeof args.sessionId === 'string' && args.sessionId.trim() !== '') qeaOptions.sessionId = args.sessionId.trim();
    let response;
    if (name === 'qea_read_model') response = semanticQea.readModel(existing[0], readArgs, qeaOptions);
    else if (name === 'qea_apply_mutations') response = semanticQea.applyMutations(existing[0], args.mutations, { dryRun: args.dryRun, ...qeaOptions });
    else if (name === 'qea_read_layout') response = semanticQea.readLayout(existing[0], args, qeaOptions);
    else if (name === 'qea_apply_layout') response = semanticQea.applyLayout(existing[0], args, { dryRun: args.dryRun, ...qeaOptions });
    else if (name === 'qea_find') response = semanticQea.findModel(existing[0], args, qeaOptions);
    else if (name === 'qea_read_changes') response = semanticQea.readChanges(existing[0], args, qeaOptions);
    else if (name === 'qea_semantic_search') {
      const draftRetrieval = require('./graph-rag/qeaDraftSemanticRetrieval.js');
      const searchKeys = [
        'intent', 'purpose', 'scope', 'packageGuid', 'diagramGuid', 'topK', 'maxCards',
        'maxBytes', 'hybrid', 'rerank', 'expandHops', 'includeHierarchy', 'includeDiagrams',
        'includeDiagramMembers', 'structure', 'thresholds', 'snippetLength', 'sessionId',
      ];
      const searchArgs = {};
      for (const key of searchKeys) {
        if (args[key] !== undefined) searchArgs[key] = args[key];
      }
      response = await draftRetrieval.searchQeaDraftSemantic({
        ...searchArgs,
        qeaPath: existing[0],
        workspaceRoot: root,
        typeMapping: eaTypeMapping,
      });
    }
    return qeaToolResult({ ...response, qea: path.basename(existing[0]), savedModelOnly: true });
  }

  if (name === 'getSystemArchitecture') {
    if (Object.prototype.hasOwnProperty.call(args, 'query')) {
      const validation = validateExplicitQuery(args.query);
      if (validation.status === 'failed') {
        return getSystemArchitectureResult(validation);
      }

      const query = validation.query;
      const context = await loadContext(args);
      const contractOptions = semanticContractOptions({
        ...args,
        canonicalDocument: context.document,
      }, dependencies);
      if (isCanonicalSubsetSemanticContract(query, contractOptions)) {
        const responseShapeValidation = validateSemanticQueryResponseShapeControls(query);
        if (responseShapeValidation.status === 'failed') {
          return getSystemArchitectureResult(responseShapeValidation);
        }
      }

      const journey = await resolveSemanticOperatorJourney(dependencies, {
        repositoryRoot: context.workspaceRoot,
      });
      return applySemanticResponseProfile(await journey.query(query), query, contractOptions);
    }

    return getSystemArchitectureResult(queryError(
      'QUERY_REQUIRED',
      'getSystemArchitecture requires an explicit query (query.purpose + query.intent); full-graph snapshot access has been removed.',
    ));
  }

  if (name === 'getIntentElementContext') {
    const context = await loadContext(args);
    return toolResult(attachContextWarnings(buildIntentElementContext(context, args), context));
  }

  if (name === 'getArchitectureViewContext') {
    const context = await loadContext(args);
    return toolResult(attachContextWarnings(buildViewContext(context, args), context));
  }

  if (name === 'previewSystemArchitectureMutation') {
    const context = await loadContext(args);
    return toolResult(attachContextWarnings(await buildMutationResult(context, args.mutations, false, dependencies, { acknowledgeLoss: args.acknowledgeLoss, lossJustification: args.lossJustification }), context));
  }

  if (name === 'applySystemArchitectureMutation') {
    return runMutationCall(args, true, dependencies, () => args.mutations, {
      acknowledgeLoss: args.acknowledgeLoss,
      lossJustification: args.lossJustification,
    });
  }

  if (name === 'addArchitectureElement') {
    return runMutationCall(args, !args.dryRun, dependencies, () => ([{
      type: 'addElement', element: args.element, view_ids: args.view_ids, onConflict: args.onConflict, justification: args.justification,
    }]));
  }

  if (name === 'updateArchitectureElement') {
    return runMutationCall(args, !args.dryRun, dependencies, () => ([{
      type: 'updateElement', id: args.id, patch: args.patch, acknowledgeLoss: args.acknowledgeLoss, lossJustification: args.lossJustification,
    }]));
  }

  if (name === 'removeArchitectureElement') {
    return runMutationCall(args, !args.dryRun, dependencies, () => ([{
      type: 'removeElement', id: args.id, view_ids: args.view_ids, acknowledgeLoss: args.acknowledgeLoss, lossJustification: args.lossJustification,
    }]));
  }

  if (name === 'addArchitectureRelationship') {
    return runMutationCall(args, !args.dryRun, dependencies, () => ([{
      type: 'addRelationship', relationship: args.relationship, view_ids: args.view_ids, onConflict: args.onConflict, justification: args.justification,
    }]));
  }

  if (name === 'updateArchitectureRelationship') {
    return runMutationCall(args, !args.dryRun, dependencies, () => ([{
      type: 'updateRelationship', id: args.id, patch: args.patch, acknowledgeLoss: args.acknowledgeLoss, lossJustification: args.lossJustification,
    }]));
  }

  if (name === 'removeArchitectureRelationship') {
    return runMutationCall(args, !args.dryRun, dependencies, () => ([{
      type: 'removeRelationship', id: args.id, view_ids: args.view_ids, acknowledgeLoss: args.acknowledgeLoss, lossJustification: args.lossJustification,
    }]));
  }

  if (name === 'addArchitectureView') {
    return runMutationCall(args, !args.dryRun, dependencies, () => ([{
      type: 'addView', view: args.view, onConflict: args.onConflict, justification: args.justification,
    }]));
  }

  if (name === 'updateArchitectureView') {
    return runMutationCall(args, !args.dryRun, dependencies, () => ([{
      type: 'updateView', view_id: args.view_id, patch: args.patch, acknowledgeLoss: args.acknowledgeLoss, lossJustification: args.lossJustification,
    }]));
  }

  if (name === 'removeArchitectureView') {
    return runMutationCall(args, !args.dryRun, dependencies, () => ([{
      type: 'removeView', view_id: args.view_id, acknowledgeLoss: args.acknowledgeLoss, lossJustification: args.lossJustification,
    }]));
  }

  if (name === 'queryNeo4jGraph') {
    return queryNeo4jGraphTool(args);
  }

  if (name === 'memory_search') {
    return toolResult(await memorySearchTool(args, dependencies));
  }

  throw new Error(`Unknown tool: ${name}`);
}

// memory_search: natural-language semantic memory retrieval. Uses the
// agent-facing 'general' purpose of the semantic journey (same path as
// getSystemArchitecture, so readiness/closure behave identically) and reshapes
// the retrieved elements into a memory-oriented hit list with content +
// similarity score, so an agent can look up the user's memory in one call.
async function memorySearchTool(args = {}, dependencies = undefined) {
  const query = typeof args.query === 'string' ? args.query.trim() : '';
  if (!query) {
    return { status: 'failed', error: { category: 'MEMORY_QUERY_REQUIRED', message: 'query is required' } };
  }
  const topK = Number.isInteger(args.top_k) && args.top_k > 0 ? args.top_k : 8;
  // max_desc_len: default 800 (compact excerpt). 0 = full description;
  // -1 = omit description entirely and return only the length. Keeps the tool
  // result compact (production memory cards, not full session dumps).
  let maxDescLen = 800;
  if (Number.isInteger(args.max_desc_len) && args.max_desc_len !== 800) {
    maxDescLen = args.max_desc_len;
  }
  const context = await loadContext(args);
  let retrieved;
  try {
    const journey = await resolveSemanticOperatorJourney(dependencies, {
      repositoryRoot: context.workspaceRoot,
    });
    retrieved = await journey.query({ purpose: 'general', intent: query });
  } catch (error) {
    return {
      status: 'failed',
      error: {
        category: error && error.category ? error.category : 'MEMORY_RETRIEVAL_FAILED',
        message: error && error.message ? error.message : 'Memory retrieval failed',
      },
    };
  }
  const source = retrieved && (retrieved.result || retrieved.document) || retrieved;
  const subset = buildCanonicalSemanticDocumentSubset(source, context.document);
  if (subset.status !== 'passed') {
    return { status: 'failed', error: subset.error || { category: 'MEMORY_RETRIEVAL_FAILED' } };
  }
  const hits = (Array.isArray(subset.document && subset.document.elements) ? subset.document.elements : [])
    .filter(element => element && typeof element.semanticScore === 'number')
    .sort((left, right) => right.semanticScore - left.semanticScore)
    .slice(0, topK)
    .map(element => Object.freeze(memoryHitCard(element, maxDescLen, query)));
  return {
    status: 'passed',
    query,
    max_desc_len: maxDescLen,
    fullTextHint: 'To read the full text of a hit, call getIntentElementContext with its id (elementId).',
    hits: Object.freeze(hits),
  };
}

// Build one compact memory hit: id/name/type/score + an excerpt of the
// description bounded by maxDescLen, plus the full text length so the caller
// knows how much content exists and can decide whether to expand.
function memoryHitCard(element, maxDescLen, query) {
  const description = typeof element.description === 'string' ? element.description : '';
  const descriptionLength = description.length;
  let excerpt = '';
  if (maxDescLen !== -1) {
    excerpt = maxDescLen === 0 ? description : description.slice(0, maxDescLen);
  }
  const card = {
    id: element.id,
    name: element.name,
    type: element.type,
    score: element.semanticScore,
    description_length: descriptionLength,
  };
  if (maxDescLen !== -1) {
    card.description = excerpt;
    if (maxDescLen > 0 && descriptionLength > maxDescLen) {
      card.truncated = true;
    }
  }
  // A memory match may be driven by an attribute/testcase (both are embedded);
  // surface the matching bookkeeping text so the agent sees WHY it hit without
  // a second call.
  const snippet = bookkeepingSnippet(element, 'Element', query);
  if (snippet) {
    card.matchedSnippet = snippet;
  }
  return card;
}

// Semantic dedup gate (GraphDeduplication): for each element that would be
// CREATED, search the WHOLE graph for same-type semantically near elements (a
// large candidate window, strict threshold). A hit blocks the default create —
// the caller must reuse an existing candidate or explicitly pass
// onConflict:'allowDuplicate' with a justification. A missing/unavailable
// semantic backend degrades to an explicit status, never an error.
const DEFAULT_SEMANTIC_DEDUP_THRESHOLD = 0.85;
const SEMANTIC_DEDUP_MAX_QUERIES = 3;
const SEMANTIC_DEDUP_MAX_MATCHES = 10;
const SEMANTIC_DEDUP_TOP_K = 25;

function semanticDedupThreshold() {
  const raw = process.env.ARGO_SEMANTIC_DEDUP_THRESHOLD
    ?? process.env.ARGO_MCP_SEMANTIC_DEDUP_THRESHOLD;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 && value <= 1 ? value : DEFAULT_SEMANTIC_DEDUP_THRESHOLD;
}

function collectViewMemberElementIds(document, viewIds) {
  const ids = new Set();
  if (!Array.isArray(viewIds) || viewIds.length === 0) {
    return ids;
  }
  const wanted = new Set(viewIds);
  for (const view of Array.isArray(document && document.views) ? document.views : []) {
    if (!view || !wanted.has(view.view_id)) {
      continue;
    }
    for (const elementId of Array.isArray(view.included_elements) ? view.included_elements : []) {
      ids.add(elementId);
    }
  }
  return ids;
}

// Only element adds that the applied mutation actually CREATED are subject to
// the L1 advisory. A reuse that found an exact natural-key match creates nothing
// (created:false) and is skipped; a reuse that fell through to creation
// (created:true, id === requested id) is advised like any other new element.
function selectCreatedElementAdds(mutations, mutationSummaries) {
  const createdIds = new Set(
    (Array.isArray(mutationSummaries) ? mutationSummaries : [])
      .filter(summary => summary && summary.type === 'addElement' && summary.created === true)
      .map(summary => summary.id),
  );
  return (Array.isArray(mutations) ? mutations : []).filter(mutation => (
    mutation
    && mutation.type === 'addElement'
    && mutation.element
    && createdIds.has(mutation.element.id)
  ));
}

// Decide whether the semantic candidates block the create. A create is blocked
// unless the caller explicitly opted into allowDuplicate (with justification).
function evaluateSemanticDedupGate(advisory, mutations) {
  if (!advisory || advisory.status !== 'passed' || !Array.isArray(advisory.candidates)) {
    return { blocked: false, conflicts: [] };
  }
  const byId = new Map((Array.isArray(mutations) ? mutations : [])
    .filter(mutation => mutation && mutation.type === 'addElement' && mutation.element)
    .map(mutation => [mutation.element.id, mutation]));
  const conflicts = [];
  for (const entry of advisory.candidates) {
    if (!entry || !Array.isArray(entry.matches) || entry.matches.length === 0) {
      continue;
    }
    const mutation = byId.get(entry.requested && entry.requested.id);
    const overridden = mutation && mutation.onConflict === 'allowDuplicate';
    if (!overridden) {
      conflicts.push(entry);
    }
  }
  return { blocked: conflicts.length > 0, conflicts };
}

async function buildSemanticDedupAdvisory(context, mutations, dependencies) {
  markPhase('mutation:semanticDedup');
  if (process.env.ARGO_MCP_SEMANTIC_DEDUP === '0') {
    return undefined;
  }
  const addedElements = (Array.isArray(mutations) ? mutations : []).filter(mutation => (
    mutation
    && mutation.type === 'addElement'
    && mutation.element
    && typeof mutation.element.name === 'string'
    && mutation.element.name.trim() !== ''
  ));
  if (addedElements.length === 0) {
    return undefined;
  }
  const threshold = semanticDedupThreshold();
  let journey;
  try {
    journey = await resolveSemanticOperatorJourney(dependencies, {
      repositoryRoot: context.workspaceRoot,
    });
  } catch (error) {
    return {
      status: 'unavailable',
      advisoryOnly: true,
      threshold,
      reason: String(error && error.category ? error.category : 'SEMANTIC_DEDUP_UNAVAILABLE'),
      candidates: [],
    };
  }
  const candidates = [];
  for (const mutation of addedElements.slice(0, SEMANTIC_DEDUP_MAX_QUERIES)) {
    const element = mutation.element;
    const targetMemberIds = collectViewMemberElementIds(context.document, mutation.view_ids);
    const requested = { id: element.id, name: element.name, type: element.type };
    try {
      const intent = [element.type, element.name, element.description]
        .filter(part => typeof part === 'string' && part.trim() !== '')
        .join(' ');
      const retrieved = await journey.query({ purpose: 'general', intent, topK: SEMANTIC_DEDUP_TOP_K, rerank: false, hybrid: false, scoreMode: 'similarity' });
      const source = retrieved && (retrieved.result || retrieved.document) || retrieved;
      const subset = buildCanonicalSemanticDocumentSubset(source, context.document);
      const elements = subset && subset.status === 'passed' && subset.document
        ? (Array.isArray(subset.document.elements) ? subset.document.elements : [])
        : [];
      const matches = elements
        .filter(candidate => candidate && candidate.id !== element.id && typeof candidate.semanticScore === 'number')
        .filter(candidate => !element.type || candidate.type === element.type)
        .filter(candidate => candidate.semanticScore >= threshold)
        .sort((left, right) => right.semanticScore - left.semanticScore)
        .slice(0, SEMANTIC_DEDUP_MAX_MATCHES)
        .map(candidate => ({
          id: candidate.id,
          name: candidate.name,
          type: candidate.type,
          score: Number(candidate.semanticScore.toFixed(4)),
          in_target_views: targetMemberIds.has(candidate.id),
        }));
      candidates.push({ requested, matches });
    } catch (error) {
      candidates.push({
        requested,
        matches: [],
        status: 'unavailable',
        reason: String(error && error.category ? error.category : 'SEMANTIC_DEDUP_QUERY_FAILED'),
      });
    }
  }
  return {
    status: 'passed',
    advisoryOnly: true,
    threshold,
    scope: 'whole graph, same type',
    candidates,
    has_suggestions: candidates.some(entry => entry.matches.length > 0),
  };
}

async function queryNeo4jGraphTool(args = {}) {
  const architecturePath = args.architecturePath || DEFAULT_GRAPH_PATH;
  const workspaceRoot = resolveWorkspaceRoot(args);

  if (args.schema === true) {
    return queryNeo4jGraphSchemaResult(architecturePath, workspaceRoot);
  }

  let recovery = null;
  try {
    // Reject invalid/write queries before any side effect.
    assertReadOnlyCypher(args.cypher);

    // Same projection-recovery mechanism as the loadContext-based tools
    // (e.g. getSystemArchitecture): when the sync state is dirty or the
    // recorded canonicalDigest no longer matches the canonical JSON, rebuild
    // the Neo4j projection before servicing the read-only query.
    recovery = await recoverNeo4jSyncIfNeeded({
      architecturePath,
      workspaceRoot,
    });

    const result = await runNeo4jCypherQuery({
      architecturePath,
      cypher: args.cypher,
      workspaceRoot,
    });
    const payload = {
      status: 'passed',
      architecturePath: result.architecturePath,
      graphKey: result.graphKey,
      database: result.database,
      records: result.records,
      summary: result.summary,
    };
    if (recovery.attempted) {
      payload.neo4jRecovery = recovery;
      if (recovery.status === 'failed') {
        payload.warnings = [
          `Neo4j automatic resync failed before servicing ${architecturePath}: ${recovery.error}`,
          'The read-only query still ran against the current projection. Neo4j will be retried on the next canonical read or write, or you can run node .argo/scripts/syncSystemArchitectureToNeo4j.js manually.',
        ];
      }
    }
    return toolResult(payload);
  } catch (error) {
    return toolResult(queryError(
      error && error.category ? error.category : 'NEO4J_QUERY_FAILED',
      String(error && error.message ? error.message : error),
      {
        architecturePath,
        graphKey: buildGraphKey(architecturePath),
        ...(error && error.clause ? { clause: error.clause } : {}),
        ...(error && error.queriedDatabase ? { queriedDatabase: error.queriedDatabase } : {}),
        ...(error && error.expectedDatabase ? { expectedDatabase: error.expectedDatabase } : {}),
        ...(recovery && recovery.attempted ? { neo4jRecovery: recovery } : {}),
      },
    ));
  }
}

// Best-effort probe: does the element the catalog declaration points at exist?
// A declared-but-absent index is the silent failure this schema read must expose.
function probeElementPresence(architecturePath, workspaceRoot, elementId) {
  try {
    const document = readArchitectureDocument(architecturePath, workspaceRoot);
    const elements = document && Array.isArray(document.elements) ? document.elements : [];
    return elements.some((element) => element && element.id === elementId);
  } catch {
    return null; // uninspectable graph: report 'unknown', never fail the schema read
  }
}

// Self-describing ontology-authoring contract. The framework stays
// modeling-language-neutral: this names only the GENERIC bundle files/fields,
// never a modeling language. It is returned in every mode (default / workspace /
// override) so an agent discovers, at its startup schema read, that the ontology
// is replaceable and where the procedure lives — without an external doc.
const ONTOLOGY_AUTHORING_CONTRACT = Object.freeze({
  supported: true,
  skill: 'ontology-authoring',
  workspaceBundleDir: '.argo/schema',
  extendsDefault: 'default',
  files: {
    types: 'SystemArchitecture.schema.json',
    config: 'schema-bundle.config.json',
    rules: 'schema-bundle.rules.json',
    optional: ['ontology-axioms.json', 'GUIDE.md'],
  },
  standaloneRequires: ['types', 'config#actorElementType'],
  requiresOwnGraph: true,
  changeTier: 3,
  requiresHumanApproval: true,
  neverEdit: '~/.argo/schema (shared by every project)',
  validateWith: ['validateSystemArchitecture', 'argo-init'],
});

function queryNeo4jGraphSchemaResult(architecturePath, workspaceRoot) {
  const schema = buildNeo4jGraphSchema(architecturePath);
  let typeEnums = {};
  let schemaBundleInfo = {};
  try {
    const resolvedRoot = workspaceRoot || resolveWorkspaceRoot({ architecturePath });
    const { bundle, ontology } = loadSchemaBundleAndOntology(resolvedRoot);
    const enums = resolveTypeEnums(bundle);
    const declaredPrincipleIndex = ontology.principleIndex || null;
    typeEnums = {
      archimateElementTypes: enums.elementTypes,
      archimateRelationshipTypes: enums.relationshipTypes,
      schemaLanguage: (bundle.config && bundle.config.language) || null,
      schemaKind: bundle.kind,
      schemaDialect: ontology.dialect,
      actorElementType: ontology.actorElementType,
      principleIndex: declaredPrincipleIndex
        ? withPrincipleIndexPresence(
          declaredPrincipleIndex,
          probeElementPresence(architecturePath, resolvedRoot, declaredPrincipleIndex.indexElementId),
        )
        : null,
      bundleValidation: ontology.bundleValidation,
    };
    schemaBundleInfo = {
      schemaPath: bundle.schema.relativePath,
      schemaKind: bundle.kind,
      schemaDir: bundle.relativeDir,
      guidePath: bundle.guidePath ? bundle.guidePath.relativePath : null,
    };
  } catch (error) {
    typeEnums = {
      archimateElementTypes: [],
      archimateRelationshipTypes: [],
      schemaEnumError: String(error && error.message ? error.message : error),
    };
  }

  return toolResult({
    status: 'passed',
    architecturePath,
    graphKey: buildGraphKey(architecturePath),
    schema: {
      ...schema,
      ...typeEnums,
      ...schemaBundleInfo,
      ontologyAuthoring: ONTOLOGY_AUTHORING_CONTRACT,
    },
    usage: {
      scopeGraph: 'MATCH (e:Element {graphKey: $graphKey}) ...',
      exampleAllBusinessActors: "MATCH (e:Element {graphKey: $graphKey}) WHERE e.type = 'Business Actor' RETURN e.id, e.name, e.description",
      exampleAssignments: "MATCH (a:Element {graphKey: $graphKey, type: 'Business Actor'})-[r:ARCHIMATE_RELATES]->(b:Element {graphKey: $graphKey}) WHERE r.relationship_id IS NOT NULL RETURN a.name, type(r), b.name, r.relationship_id",
    },
  });
}

async function resolveSemanticOperatorJourney(dependencies, options = {}) {
  if (dependencies && dependencies.semanticOperatorJourney) {
    return dependencies.semanticOperatorJourney;
  }
  // Thread the caller's already-resolved workspace root into the journey: the
  // no-arg resolveWorkspaceRoot() fallback is process.cwd(), i.e. whatever
  // directory the host launched this server from (a global ~/.argo installation
  // started by the host process resolves to that host's cwd, e.g.
  // C:\Windows\System32), never the workspace the caller asked for.
  const repositoryRoot = options && typeof options.repositoryRoot === 'string'
    ? options.repositoryRoot
    : '';
  return createDefaultProductionSemanticOperatorJourney(
    repositoryRoot ? { repositoryRoot } : {},
  );
}

async function executeSemanticSystemArchitectureQuery(args, dependencies) {
  const context = await loadContext({
    ...(args || {}),
    ...(dependencies && dependencies.repositoryRoot
      ? { workspaceRoot: dependencies.repositoryRoot }
      : {}),
  });
  const query = args.query;
  const scopeResolution = resolveSemanticScope(context.document, query && query.scope);
  if (scopeResolution.status === 'failed') {
    return getSystemArchitectureResult(queryError(
      scopeResolution.error.category,
      scopeResolution.error.message,
    ));
  }
  const queryForRetrieval = Array.isArray(scopeResolution.identities) && scopeResolution.identities.length > 0
    ? { ...(query || {}), canonicalIdentities: scopeResolution.identities }
    : query;
  const contractOptions = semanticContractOptions(args, dependencies);
  const canonicalSubsetContract = isCanonicalSubsetSemanticContract(query, contractOptions);
  if (canonicalSubsetContract) {
    const responseShapeValidation = validateSemanticQueryResponseShapeControls(query);
    if (responseShapeValidation.status === 'failed') {
      return getSystemArchitectureResult(responseShapeValidation);
    }
  }
  const semanticRetrievalBoundary = resolveSemanticRetrievalBoundary(dependencies, {
    canonicalGraph: context.document,
  });
  if (!semanticRetrievalBoundary || typeof semanticRetrievalBoundary.retrieve !== 'function') {
    return getSystemArchitectureResult(queryError(
      'SEMANTIC_RETRIEVAL_UNAVAILABLE',
      'Semantic retrieval boundary is unavailable',
    ));
  }
  let document;
  try {
    const retrieved = await semanticRetrievalBoundary.retrieve(queryForRetrieval);
    if (canonicalSubsetContract) {
      // scoreMode:'similarity' (used by the write-path dedup gate) returns the
      // true vector similarity instead of the closure rank-derived score.
      const subset = buildCanonicalSemanticDocumentSubset(retrieved, context.document, {
        preferSeedSimilarity: !!(query && query.scoreMode === 'similarity'),
      });
      if (subset.status === 'failed') {
        return getSystemArchitectureResult(subset);
      }
      document = subset.document;
    } else {
      document = shouldReturnDebugSemanticResult(query)
        ? retrieved
        : buildBusinessSemanticSummary(retrieved, query);
    }
  } catch (error) {
    const semanticErrorEvidence = {};
    for (const field of [
      'action',
      'fullSnapshotFallback',
      'state',
      'canonicalVersion',
      'contentVersion',
      'indexVersion',
      'completedChannels',
      'missingChannels',
      'mismatchedChannels',
    ]) {
      if (error && Object.prototype.hasOwnProperty.call(error, field)) {
        semanticErrorEvidence[field] = error[field];
      }
    }
    if (
      error
      && error.category === 'SEMANTIC_AUTO_ALIGNMENT_FAILED'
      && typeof semanticErrorEvidence.action !== 'string'
    ) {
      semanticErrorEvidence.action = 'Repair semantic lifecycle alignment, then retry the original query.';
    }
    return getSystemArchitectureResult(queryError(
      error && error.category ? error.category : 'SEMANTIC_RETRIEVAL_FAILED',
      error && error.message ? error.message : 'Semantic retrieval failed',
      semanticErrorEvidence,
    ));
  }
  if (
    Array.isArray(scopeResolution.identities)
    && scopeResolution.identities.length > 0
    && document
    && typeof document === 'object'
  ) {
    document = applySemanticScopeFilter(document, scopeResolution.identities);
  }
  const semanticPayload = {
    status: 'passed',
    graphPath: context.graphPath.relativePath,
    query: {
      ...query,
      mode: 'semantic-query',
      semanticRetrieval: 'invoked',
      ...(canonicalSubsetContract
        ? {}
        : { responseProfile: shouldReturnDebugSemanticResult(query) ? 'debug' : 'business-summary' }),
    },
  };
  return getSystemArchitectureResult({
    ...semanticPayload,
    ...(canonicalSubsetContract
      ? { document }
      : (document && Object.prototype.hasOwnProperty.call(document, 'result')
        ? { result: document.result }
        : { result: document })),
    ...(canonicalSubsetContract || !shouldReturnDebugSemanticResult(query) ? {} : { document }),
  });
}

function shouldReturnDebugSemanticResult(query) {
  return ['debug', 'full', 'evidence'].includes(String(
    query && (query.responseProfile || query.detail || query.outputMode) || '',
  ).toLowerCase());
}

function resolveSemanticScope(document, scope) {
  if (!scope || typeof scope !== 'object') {
    return { identities: undefined };
  }
  const elements = new Set();
  const relationships = new Set();
  const views = new Set();

  if (typeof scope.view_id === 'string' && scope.view_id) {
    const view = (document.views || []).find(item => item && item.view_id === scope.view_id);
    if (!view) {
      return {
        status: 'failed',
        error: {
          category: 'SCOPE_VIEW_NOT_FOUND',
          message: `Scope view '${scope.view_id}' does not exist in the canonical graph`,
        },
      };
    }
    (view.included_elements || []).forEach(id => elements.add(String(id)));
    (view.included_relationships || []).forEach(id => relationships.add(String(id)));
    views.add(String(scope.view_id));
    return { identities: scopeIdentitiesOf(elements, relationships, views) };
  }

  if (typeof scope.element_id === 'string' && scope.element_id) {
    const root = (document.elements || []).find(item => item && item.id === scope.element_id);
    if (!root) {
      return {
        status: 'failed',
        error: {
          category: 'SCOPE_ELEMENT_NOT_FOUND',
          message: `Scope element '${scope.element_id}' does not exist in the canonical graph`,
        },
      };
    }
    const depth = Number.isInteger(scope.depth) && scope.depth > 0 ? scope.depth : 2;
    elements.add(String(scope.element_id));
    const queue = [{ elementId: scope.element_id, level: 0 }];
    const visited = new Set();
    while (queue.length > 0) {
      const { elementId, level } = queue.shift();
      if (visited.has(elementId)) continue;
      visited.add(elementId);
      const element = (document.elements || []).find(item => item && item.id === elementId);
      const subViews = Array.isArray(element && element.subdiagram_views)
        ? element.subdiagram_views
        : [];
      for (const subView of subViews) {
        const view = (document.views || []).find(item => item && item.view_id === subView.view_id);
        if (!view) continue;
        views.add(String(view.view_id));
        (view.included_relationships || []).forEach(id => relationships.add(String(id)));
        for (const childId of (view.included_elements || [])) {
          elements.add(String(childId));
          if (level < depth - 1) {
            queue.push({ elementId: childId, level: level + 1 });
          }
        }
      }
    }
    return { identities: scopeIdentitiesOf(elements, relationships, views) };
  }

  return { identities: undefined };
}

function scopeIdentitiesOf(elements, relationships, views) {
  return [...elements, ...relationships, ...views];
}

function applySemanticScopeFilter(document, identities) {
  if (!document || typeof document !== 'object' || !Array.isArray(identities)) {
    return document;
  }
  const allowed = new Set(identities.map(id => String(id)));
  if (
    Array.isArray(document.elements)
    || Array.isArray(document.relationships)
    || Array.isArray(document.views)
  ) {
    return Object.freeze({
      ...document,
      elements: Object.freeze((document.elements || []).filter(item => item && allowed.has(String(item.id)))),
      relationships: Object.freeze((document.relationships || []).filter(item => item && allowed.has(String(item.id)))),
      views: Object.freeze((document.views || []).filter(item => item && allowed.has(String(item.view_id)))),
    });
  }
  if (document.businessObjects) {
    return Object.freeze({
      ...document,
      businessObjects: Object.freeze({
        elements: Object.freeze((document.businessObjects.elements || []).filter(item => item && allowed.has(String(item.id)))),
        relationships: Object.freeze((document.businessObjects.relationships || []).filter(item => item && allowed.has(String(item.id)))),
        views: Object.freeze((document.businessObjects.views || []).filter(item => item && allowed.has(String(item.view_id)))),
      }),
      semanticSeeds: Object.freeze((document.semanticSeeds || []).filter(seed => seed && allowed.has(String(seed.objectId)))),
      hitReasons: Object.freeze((document.hitReasons || []).filter(reason => reason && allowed.has(String(reason.objectId)))),
    });
  }
  return document;
}

function buildBusinessSemanticSummary(retrieved, query = {}) {
  if (retrieved && retrieved.responseProfile === 'business-summary') return retrieved;
  if (retrieved && retrieved.result && retrieved.result.responseProfile === 'business-summary') return retrieved.result;
  const source = retrieved && typeof retrieved === 'object' ? retrieved : {};
  const provenanceObjects = Array.isArray(source.provenance && source.provenance.objects)
    ? source.provenance.objects
    : [];
  const hitReasonByKey = new Map(provenanceObjects.map(item => [
    `${item.objectType}:${item.objectId}`,
    {
      firstInclusionReason: item.firstInclusionReason,
      supplementaryReasons: Array.isArray(item.supplementaryReasons) ? [...item.supplementaryReasons] : [],
    },
  ]));
  const recordById = new Map();
  const putRecord = (objectType, record, id) => { if (record && id) recordById.set(`${objectType}:${id}`, record); };
  for (const element of (source.closure && source.closure.elements) || []) putRecord('Element', element, element.id);
  for (const view of (source.viewClosure && source.viewClosure.views) || []) {
    putRecord('View', view, view.view_id);
    for (const member of view.memberElements || []) putRecord('Element', member, member.id);
    for (const member of view.memberRelationships || []) putRecord('ArchitectureRelationship', member, member.id);
  }
  for (const relationship of (source.endpointClosure && source.endpointClosure.relationships) || []) {
    putRecord('ArchitectureRelationship', relationship, relationship.id);
    if (relationship.source) putRecord('Element', relationship.source, relationship.source.id);
    if (relationship.target) putRecord('Element', relationship.target, relationship.target.id);
  }
  const ctx = {
    query,
    recordById,
    hitElementIds: buildHitIdSet(source, 'elements'),
    hitRelationshipIds: buildHitIdSet(source, 'relationships'),
    hitViewIds: buildHitIdSet(source, 'views'),
  };
  const seedLimit = businessSummaryLimit(query);
  const semanticSeeds = summarizeSeeds(source.seedsByType, hitReasonByKey, seedLimit, ctx);
  const elements = summarizeElements(source, hitReasonByKey, seedLimit * 2, ctx);
  const relationships = summarizeRelationships(source, hitReasonByKey, seedLimit * 2, ctx);
  const views = summarizeViews(source, hitReasonByKey, seedLimit, ctx);
  const includedObjectIds = Object.freeze([
    ...elements.map(item => item.id),
    ...relationships.map(item => item.id),
    ...views.map(item => item.id),
  ]);
  return Object.freeze({
    responseProfile: 'business-summary',
    purpose: query.purpose,
    intent: query.intent,
    semanticSeeds,
    businessObjects: Object.freeze({
      elements: Object.freeze(elements),
      relationships: Object.freeze(relationships),
      views: Object.freeze(views),
    }),
    hitReasons: Object.freeze(provenanceObjects.map(item => Object.freeze({
      objectType: item.objectType,
      objectId: item.objectId,
      firstInclusionReason: item.firstInclusionReason,
      supplementaryReasons: Object.freeze(Array.isArray(item.supplementaryReasons) ? item.supplementaryReasons : []),
    }))),
    policySummary: Object.freeze({
      policyId: source.closurePolicy && source.closurePolicy.policyId,
      purpose: source.closurePolicy && source.closurePolicy.category,
      boundaryRationale: source.boundary && source.boundary.rationale,
    }),
    boundarySummary: Object.freeze({
      includedObjectIds,
      includedCount: includedObjectIds.length,
      excluded: Object.freeze(Array.isArray(source.boundary && source.boundary.excluded) ? source.boundary.excluded : []),
    }),
    semanticIndex: Object.freeze({
      canonicalVersion: source.canonicalVersion,
      contentVersion: source.contentVersion,
      indexVersion: source.indexVersion,
      alignment: source.provenance && source.provenance.alignment && source.provenance.alignment.state,
    }),
    omittedByDefault: Object.freeze([
      'embedding vectors',
      'full provenance version evidence per object',
      'queryTemplate',
      'parameterContract',
      'archimateSemantics',
      'full element descriptions',
      'full testcase bodies',
    ]),
    expandWith: 'Set query.responseProfile to "debug" to return the full semantic evidence payload.',
  });
}

function applySemanticResponseProfile(response, query, options = {}) {
  if (!isCanonicalSubsetSemanticContract(query, options)) {
    if (shouldReturnDebugSemanticResult(query)) return normalizeSemanticToolResponse(response);
    const payload = parseToolResponsePayload(response);
    if (!payload) return response;
    if (payload.status === 'failed') {
      return normalizeFailedSemanticResponse(payload, response);
    }
    const source = payload.result || payload.document;
    const summary = buildBusinessSemanticSummary(source, query);
    const { document: _omittedDocument, ...payloadWithoutDocument } = payload;
    return getSystemArchitectureResult({
      ...payloadWithoutDocument,
      query: {
        ...(payload.query || query),
        responseProfile: 'business-summary',
      },
      result: summary,
    });
  }
  const payload = parseToolResponsePayload(response);
  if (!payload) return response;
  if (payload.status === 'failed') {
    return normalizeFailedSemanticResponse(payload, response);
  }
  const source = payload.result || payload.document;
  const subset = buildCanonicalSemanticDocumentSubset(source, options.canonicalDocument);
  if (subset.status === 'failed') {
    return getSystemArchitectureResult(subset);
  }
  const { document: _omittedDocument, result: _omittedResult, ...payloadWithoutDocument } = payload;
  return getSystemArchitectureResult({
    ...payloadWithoutDocument,
    query: {
      ...(payload.query || query),
      mode: 'semantic-query',
      semanticRetrieval: 'invoked',
    },
    document: subset.document,
  });
}

function normalizeFailedSemanticResponse(payload, fallbackResponse) {
  const error = payload && payload.error;
  if (!error || error.category !== 'SEMANTIC_AUTO_ALIGNMENT_FAILED' || typeof error.action === 'string') {
    return fallbackResponse;
  }
  return getSystemArchitectureResult({
    ...payload,
    error: {
      ...error,
      action: 'Repair semantic lifecycle alignment, then retry the original query.',
    },
  });
}

function buildCanonicalSemanticDocumentSubset(source, canonicalDocument = undefined, options = {}) {
  const evidence = source && typeof source === 'object' ? source : {};
  const endpointClosureRelationships = arrayAt(evidence, ['endpointClosure', 'relationships']);
  const viewClosureViews = arrayAt(evidence, ['viewClosure', 'views']);
  const viewMemberRelationships = viewClosureViews.flatMap(view => (
    Array.isArray(view && view.memberRelationships) ? view.memberRelationships : []
  ));
  const evidenceElements = uniqueById([
    ...arrayAt(evidence, ['closure', 'elements']),
    ...arrayAt(evidence, ['elements']),
    ...endpointClosureRelationships.flatMap(relationship => [relationship && relationship.source, relationship && relationship.target]),
    ...viewClosureViews.flatMap(view => (
      Array.isArray(view && view.memberElements) ? view.memberElements : []
    )),
    ...viewMemberRelationships.flatMap(relationship => [relationship && relationship.source, relationship && relationship.target]),
  ], 'id');
  const evidenceRelationships = uniqueById([
    ...endpointClosureRelationships,
    ...arrayAt(evidence, ['relationships']),
    ...viewMemberRelationships,
  ], 'id');
  const evidenceViews = uniqueById([
    ...viewClosureViews,
    ...arrayAt(evidence, ['views']),
  ], 'view_id');

  const canonicalElements = Array.isArray(canonicalDocument && canonicalDocument.elements)
    ? canonicalDocument.elements
    : [];
  const canonicalRelationships = Array.isArray(canonicalDocument && canonicalDocument.relationships)
    ? canonicalDocument.relationships
    : [];
  const canonicalViews = Array.isArray(canonicalDocument && canonicalDocument.views)
    ? canonicalDocument.views
    : [];

  const canonicalElementById = new Map(canonicalElements.map(element => [element && element.id, element]));
  const canonicalRelationshipById = new Map(canonicalRelationships.map(relationship => [relationship && relationship.id, relationship]));
  const canonicalViewById = new Map(canonicalViews.map(view => [view && view.view_id, view]));
  const evidenceElementCandidates = evidenceElements
    .map(item => classifyCanonicalSubsetCandidate(item, 'Element'))
    .filter(candidate => candidate && candidate.kind === 'Element');
  const evidenceRelationshipCandidates = evidenceRelationships
    .map(item => classifyCanonicalSubsetCandidate(item, 'ArchitectureRelationship'))
    .filter(candidate => candidate && candidate.kind === 'ArchitectureRelationship');
  const evidenceViewCandidates = evidenceViews
    .map(item => classifyCanonicalSubsetCandidate(item, 'View'))
    .filter(candidate => candidate && candidate.kind === 'View');
  const evidenceElementById = new Map(evidenceElementCandidates
    .map(candidate => [candidate.id, candidate.item]));
  const evidenceRelationshipById = new Map(evidenceRelationshipCandidates
    .map(candidate => [candidate.id, candidate.item]));
  const evidenceViewById = new Map(evidenceViewCandidates
    .map(candidate => [candidate.id, candidate.item]));

  const elementIds = new Set([...evidenceElementById.keys()].filter(id => canonicalElementById.has(id)));
  const relationshipIds = new Set([...evidenceRelationshipById.keys()]);
  const viewIds = new Set([...evidenceViewById.keys()]);

  const selectElement = (elementId, category, message) => {
    if (!evidenceElementById.has(elementId)) {
      return semanticSubsetError(category, message);
    }
    const element = canonicalElementById.get(elementId);
    if (!element) {
      return semanticSubsetError(category, message);
    }
    elementIds.add(elementId);
    return undefined;
  };
  const selectRelationship = (relationshipId, category, message) => {
    if (!evidenceRelationshipById.has(relationshipId)) {
      return { error: semanticSubsetError(category, message) };
    }
    const relationship = canonicalRelationshipById.get(relationshipId);
    if (!relationship) {
      return { error: semanticSubsetError(category, message) };
    }
    relationshipIds.add(relationshipId);
    return { relationship };
  };

  for (const viewId of [...viewIds]) {
    const view = canonicalViewById.get(viewId);
    if (!view) {
      viewIds.delete(viewId);
      continue;
    }
    for (const elementId of view && Array.isArray(view.included_elements) ? view.included_elements : []) {
      const error = selectElement(
        elementId,
        'SEMANTIC_SUBSET_VIEW_MISSING',
        `Semantic View subset is missing included Element '${elementId}'`,
      );
      if (error) {
        return error;
      }
    }
    for (const relationshipId of view && Array.isArray(view.included_relationships) ? view.included_relationships : []) {
      const selected = selectRelationship(
        relationshipId,
        'SEMANTIC_SUBSET_VIEW_MISSING',
        `Semantic View subset is missing included Relationship '${relationshipId}'`,
      );
      if (selected.error) {
        return selected.error;
      }
      const { relationship } = selected;
      for (const endpointId of [relationship.source_id, relationship.target_id]) {
        const error = selectElement(
          endpointId,
          'SEMANTIC_SUBSET_VIEW_MISSING',
          `Semantic View subset is missing endpoint Elements for Relationship '${relationship.id}'`,
        );
        if (error) {
          return error;
        }
      }
    }
  }

  for (const relationshipId of [...relationshipIds]) {
    const selected = selectRelationship(
      relationshipId,
      'SEMANTIC_SUBSET_RELATIONSHIP_MISSING',
      `Semantic Relationship subset is missing canonical Relationship '${relationshipId}'`,
    );
    if (selected.error) {
      return selected.error;
    }
    const { relationship } = selected;
    for (const endpointId of [relationship && relationship.source_id, relationship && relationship.target_id]) {
      const error = selectElement(
        endpointId,
        'SEMANTIC_SUBSET_RELATIONSHIP_MISSING',
        `Semantic Relationship subset is missing endpoint Elements for Relationship '${relationship && relationship.id}'`,
      );
      if (error) {
        return error;
      }
    }
  }

  // Attach the semantic similarity score to each retrieved object so callers can
  // judge relevance (top-K bounded recall may include borderline neighbours).
  const semanticScoreById = new Map();
  const seedsByType = evidence.seedsByType || {};
  for (const channelSeeds of Object.values(seedsByType)) {
    for (const seed of Array.isArray(channelSeeds) ? channelSeeds : []) {
      if (!seed || !seed.id) continue;
      const numericScore = Number(seed.score);
      if (!Number.isFinite(numericScore)) continue;
      const bareId = String(seed.id).replace(/^[^:]*:/, '');
      if (bareId && (!semanticScoreById.has(bareId) || numericScore > semanticScoreById.get(bareId))) {
        semanticScoreById.set(bareId, numericScore);
      }
    }
  }
  // The closure's rank-derived score (0.99..0.8, by closure rank) must NOT
  // overwrite a seed's TRUE similarity: when preferSeedSimilarity is set the
  // caller needs the cosine, so this override is skipped (otherwise the dedup
  // gate would flag every same-type seed in the top window regardless of actual
  // similarity -- the false-positive defect).
  if (!options.preferSeedSimilarity) for (const item of evidenceElements) {
    if (!item) continue;
    const numericScore = Number(item.semanticScore);
    if (!Number.isFinite(numericScore)) continue;
    // Evidence ids may still carry the channel prefix (real Neo4j shape); the
    // seed-score map and canonical lookups are keyed on the bare canonical id,
    // so normalize before comparing (otherwise the rank-derived score lands on
    // a phantom prefixed key and the tiny fused RRF score wins for the element).
    const key = String(item.id !== undefined ? item.id : item.view_id).replace(/^[^:]*:/, '');
    if (key && (!semanticScoreById.has(key) || numericScore > semanticScoreById.get(key))) {
      semanticScoreById.set(key, numericScore);
    }
  }
  const withSemanticScore = item => {
    if (!item) return item;
    const score = item.id !== undefined
      ? semanticScoreById.get(String(item.id))
      : semanticScoreById.get(String(item.view_id));
    return typeof score === 'number' ? Object.freeze({ ...item, semanticScore: score }) : item;
  };
  const elements = [...elementIds]
    .map(id => canonicalElementById.get(id))
    .filter(Boolean)
    .map(withSemanticScore);
  const relationships = [...relationshipIds]
    .map(id => canonicalRelationshipById.get(id))
    .filter(Boolean)
    .map(withSemanticScore);
  const views = [...viewIds]
    .map(id => canonicalViewById.get(id))
    .filter(Boolean)
    .map(withSemanticScore);

  return {
    status: 'passed',
    document: {
      elements: elements.map(clone),
      relationships: relationships.map(clone),
      views: views.map(clone),
    },
  };
}

function classifyCanonicalSubsetCandidate(item, fallbackKind) {
  if (!item || typeof item !== 'object') return undefined;
  const rawId = item.id || item.view_id || item.objectId || item.canonicalIdentity;
  if (!rawId) return undefined;
  const qualified = parseSemanticQualifiedId(rawId);
  if (qualified) {
    return { ...qualified, item };
  }
  return {
    kind: normalizeSemanticObjectKind(item.objectType || item.channel || fallbackKind),
    id: String(rawId),
    item,
  };
}

function parseSemanticQualifiedId(rawId) {
  const text = String(rawId);
  for (const [prefix, kind] of [
    ['ArchitectureRelationship:', 'ArchitectureRelationship'],
    ['Relationship:', 'ArchitectureRelationship'],
    ['View:', 'View'],
    ['Element:', 'Element'],
  ]) {
    if (text.startsWith(prefix)) {
      return {
        kind,
        id: text.slice(prefix.length),
      };
    }
  }
  return undefined;
}

function normalizeSemanticObjectKind(value) {
  const kind = String(value || '').toLowerCase();
  if (kind === 'architecturerelationship' || kind === 'relationship' || kind === 'relationships') {
    return 'ArchitectureRelationship';
  }
  if (kind === 'view' || kind === 'views') {
    return 'View';
  }
  return 'Element';
}

function arrayAt(value, pathSegments) {
  let current = value;
  for (const segment of pathSegments) {
    current = current && current[segment];
  }
  return Array.isArray(current) ? current : [];
}

function semanticSubsetError(category, message) {
  return queryError(category, message, { fullSnapshotFallback: false });
}

function parseToolResponsePayload(response) {
  if (!response || typeof response !== 'object') return undefined;
  if (response.content && Array.isArray(response.content) && response.content[0] && typeof response.content[0].text === 'string') {
    try {
      return JSON.parse(response.content[0].text);
    } catch (_error) {
      return undefined;
    }
  }
  return response;
}

function normalizeSemanticToolResponse(response) {
  if (response && response.content && Array.isArray(response.content)) return response;
  const payload = response && typeof response === 'object'
    ? response
    : { status: 'failed', error: { category: 'SEMANTIC_RETRIEVAL_FAILED', message: 'Semantic retrieval failed' } };
  return getSystemArchitectureResult(payload);
}

function businessSummaryLimit(query) {
  const supplied = Number(query && (query.topN || query.limit || query.maxResults));
  return Number.isInteger(supplied) && supplied > 0 ? Math.min(supplied, 50) : 8;
}

// A hit may be driven by an attribute/testcase (both are embedded), so surface
// the matching bookkeeping text on HIT records only — so the agent sees WHY it
// matched without a second lookup. Never attached to pruned neighbours.
function tokenizeForMatch(text) {
  const tokens = new Set();
  const s = String(text || '');
  for (const word of s.toLowerCase().match(/[a-z0-9]{3,}/g) || []) tokens.add(word);
  for (const run of s.match(/[\u4e00-\u9fff]{2,}/g) || []) {
    tokens.add(run);
    for (let i = 0; i + 2 <= run.length; i += 1) tokens.add(run.slice(i, i + 2));
  }
  return [...tokens];
}

function bookkeepingSnippet(record, objectType, query, maxLen = 240) {
  if (!record || typeof record !== 'object') return null;
  const candidates = [];
  if (objectType === 'ArchitectureRelationship' || objectType === 'Relationship') {
    if (typeof record.statement === 'string' && record.statement.trim()) candidates.push(record.statement.trim());
    if (typeof record.description === 'string' && record.description.trim()) candidates.push(record.description.trim());
  }
  for (const attribute of Array.isArray(record.attributes) ? record.attributes : []) {
    if (!attribute || typeof attribute.name !== 'string') continue;
    const text = (typeof attribute.value === 'string' && attribute.value.trim())
      || (typeof attribute.description === 'string' && attribute.description.trim()) || '';
    if (text) candidates.push(`${attribute.name}: ${text}`);
  }
  for (const testcase of Array.isArray(record.testcases) ? record.testcases : []) {
    if (!testcase) continue;
    const text = typeof testcase === 'string'
      ? testcase
      : (testcase.description || testcase.coverage || testcase.name || '');
    if (typeof text === 'string' && text.trim()) candidates.push(`AT ${testcase.name || ''}: ${text.trim()}`.trim());
  }
  if (!candidates.length) return null;
  const q = typeof query === 'string' ? query : (query && query.intent) || '';
  const tokens = tokenizeForMatch(q);
  const scored = candidates.map((text, index) => {
    const lower = text.toLowerCase();
    let overlap = 0;
    for (const token of tokens) if (lower.includes(token)) overlap += 1;
    return { text, overlap, index };
  }).sort((a, b) => (b.overlap - a.overlap) || (b.text.length - a.text.length) || (a.index - b.index));
  let out = '';
  for (const entry of scored) {
    if (out && out.length + entry.text.length + 2 > maxLen) break;
    out = out ? `${out} | ${entry.text}` : entry.text;
    if (out.length >= maxLen) break;
  }
  if (!out) return null;
  return out.length > maxLen ? `${out.slice(0, maxLen - 3)}...` : out;
}

function buildHitIdSet(source, typeKey) {
  const set = new Set();
  const seeds = (source && source.seedsByType && source.seedsByType[typeKey]) || [];
  for (const seed of Array.isArray(seeds) ? seeds : []) {
    const raw = seed && (seed.id || seed.objectId || seed.canonicalIdentity);
    if (typeof raw === 'string' && raw) set.add(raw.includes(':') ? raw.split(':').pop() : raw);
  }
  return set;
}

function summarizeSeeds(seedsByType = {}, hitReasonByKey, limit, ctx = {}) {
  return Object.freeze(Object.fromEntries(Object.entries(seedsByType).map(([type, seeds]) => [
    type,
    Object.freeze((Array.isArray(seeds) ? seeds : [])
      .slice()
      .sort((left, right) => Number(right.score || 0) - Number(left.score || 0))
      .slice(0, limit)
      .map(seed => {
        const objectType = seed.objectType || seed.channel || inferObjectTypeFromSeedType(type);
        const rawId = seed.id || seed.objectId || seed.canonicalIdentity;
        const objectId = typeof rawId === 'string' && rawId.includes(':') ? rawId.split(':').pop() : rawId;
        const reasons = hitReasonByKey.get(`${objectType}:${objectId}`) || {};
        const record = ctx.recordById ? ctx.recordById.get(`${objectType}:${objectId}`) : null;
        const snippet = record ? bookkeepingSnippet(record, objectType, ctx.query) : null;
        return Object.freeze({
          objectId,
          objectType,
          score: typeof seed.score === 'number' ? seed.score : undefined,
          hitReason: reasons.firstInclusionReason || 'semantic-seed',
          supplementaryReasons: Object.freeze(reasons.supplementaryReasons || []),
          ...(snippet ? { matchedSnippet: snippet } : {}),
        });
      })),
  ])));
}

function inferObjectTypeFromSeedType(type) {
  if (type === 'relationships') return 'ArchitectureRelationship';
  if (type === 'views') return 'View';
  return 'Element';
}

function summarizeElements(source, hitReasonByKey, limit, ctx = {}) {
  // Semantic subgraph rule: the attribute/testcase-DERIVED fields (status /
  // functionalPoints / testCoverage) and the matchedSnippet are the match
  // surface for the HIT elements only; closure neighbours drop them
  // (bookkeepingOmitted) — mirroring the structural-read projection.
  const hitIds = ctx.hitElementIds || buildHitIdSet(source, 'elements');
  return uniqueById([
    ...(((source.closure && source.closure.elements) || [])),
    ...((((source.viewClosure && source.viewClosure.views) || []).flatMap(view => view.memberElements || []))),
    ...((((source.endpointClosure && source.endpointClosure.relationships) || []).flatMap(relationship => [relationship.source, relationship.target]).filter(Boolean))),
  ], 'id').slice(0, limit).map(element => summarizeElement(element, hitReasonByKey, hitIds, ctx));
}

function summarizeRelationships(source, hitReasonByKey, limit, ctx = {}) {
  const hitIds = ctx.hitRelationshipIds || buildHitIdSet(source, 'relationships');
  return uniqueById([
    ...(((source.endpointClosure && source.endpointClosure.relationships) || [])),
    ...((((source.viewClosure && source.viewClosure.views) || []).flatMap(view => view.memberRelationships || []))),
  ], 'id').slice(0, limit).map(relationship => summarizeRelationship(relationship, hitReasonByKey, hitIds, ctx));
}

function summarizeViews(source, hitReasonByKey, limit) {
  return uniqueById(((source.viewClosure && source.viewClosure.views) || []), 'view_id')
    .slice(0, limit)
    .map(view => summarizeView(view, hitReasonByKey));
}

function summarizeElement(element, hitReasonByKey, hitIds = null, ctx = {}) {
  const attributes = attributesMap(element);
  const reasons = hitReasonByKey.get(`Element:${element.id}`) || {};
  const isHit = !hitIds || hitIds.size === 0 || hitIds.has(element.id);
  const base = {
    id: element.id,
    name: element.name,
    type: element.type,
    descriptionSummary: summarizeText(element.description),
    hitReason: reasons.firstInclusionReason,
    supplementaryReasons: Object.freeze(reasons.supplementaryReasons || []),
  };
  if (isHit) {
    const snippet = bookkeepingSnippet(element, 'Element', ctx.query);
    return Object.freeze({
      ...base,
      status: attributes.deliveryStatus || attributes.status,
      functionalPoints: Object.freeze(Object.entries(attributes)
        .filter(([name]) => name.startsWith('functionalPoint'))
        .map(([, value]) => value)),
      testCoverage: summarizeTestcases(element.testcases),
      ...(snippet ? { matchedSnippet: snippet } : {}),
    });
  }
  const hasBookkeeping = Object.keys(attributes).length > 0
    || (Array.isArray(element.testcases) && element.testcases.length > 0);
  return Object.freeze({ ...base, ...(hasBookkeeping ? { bookkeepingOmitted: true } : {}) });
}

function summarizeRelationship(relationship, hitReasonByKey, hitIds = null, ctx = {}) {
  const reasons = hitReasonByKey.get(`ArchitectureRelationship:${relationship.id}`) || {};
  const base = {
    id: relationship.id,
    name: relationship.name,
    type: relationship.type,
    source_id: relationship.source_id,
    target_id: relationship.target_id,
    hitReason: reasons.firstInclusionReason,
    supplementaryReasons: Object.freeze(reasons.supplementaryReasons || []),
  };
  const isHit = !hitIds || hitIds.size === 0 || hitIds.has(relationship.id);
  if (!isHit) {
    return Object.freeze(base);
  }
  const snippet = bookkeepingSnippet(relationship, 'ArchitectureRelationship', ctx.query);
  return Object.freeze({ ...base, ...(snippet ? { matchedSnippet: snippet } : {}) });
}

function summarizeView(view, hitReasonByKey) {
  const reasons = hitReasonByKey.get(`View:${view.view_id}`) || {};
  return Object.freeze({
    view_id: view.view_id,
    view_name: view.view_name || view.name,
    descriptionSummary: summarizeText(view.description),
    elementCount: Array.isArray(view.included_elements) ? view.included_elements.length : undefined,
    relationshipCount: Array.isArray(view.included_relationships) ? view.included_relationships.length : undefined,
    hitReason: reasons.firstInclusionReason,
    supplementaryReasons: Object.freeze(reasons.supplementaryReasons || []),
  });
}

function attributesMap(value = {}) {
  const result = {};
  for (const attribute of Array.isArray(value.attributes) ? value.attributes : []) {
    if (attribute && typeof attribute.name === 'string') result[attribute.name] = attribute.value;
  }
  return result;
}

function summarizeTestcases(testcases) {
  return Object.freeze((Array.isArray(testcases) ? testcases : []).map(testcase => {
    if (typeof testcase === 'string') return { name: testcase };
    return {
      name: testcase.name || testcase.id || testcase.testcasename,
      status: testcase.status,
      coverage: testcase.coverage || testcase.coveragePoint || testcase.description,
    };
  }));
}

function summarizeText(text) {
  if (typeof text !== 'string') return undefined;
  const compact = text.replace(/\s+/g, ' ').trim();
  return compact.length <= 180 ? compact : `${compact.slice(0, 177)}...`;
}

function uniqueById(items, idField) {
  const seen = new Set();
  const result = [];
  for (const item of items) {
    const id = item && item[idField];
    if (!id || seen.has(id)) continue;
    seen.add(id);
    result.push(item);
  }
  return result;
}

async function createDefaultProductionSemanticOperatorJourney(options = {}) {
  const workspaceRoot = options.repositoryRoot || resolveWorkspaceRoot();
  const graphPath = resolveWorkspacePath(workspaceRoot, DEFAULT_GRAPH_PATH);
  const canonicalGraph = readJson(graphPath.absolutePath, graphPath.relativePath);
  const readinessStore = createProductionSemanticReadinessStore({
    repositoryRoot: workspaceRoot,
  });
  const retrieval = createDefaultSemanticRetrieval({
    canonicalGraph,
    repositoryRoot: workspaceRoot,
    readinessBoundary: readinessStore,
  });
  const runtime = createProductionGraphRagRuntime({
    canonicalGraph,
    neo4jRetrievalBoundary: retrieval,
  });
  const journey = createProductionSemanticOperatorJourney({
    initializeWorkspace: request => initializeWorkspace(request),
    syncCanonicalStructuralProjection: request => syncCanonicalStructuralProjection(request),
    resolveApprovedConfiguration: request => resolveApprovedLiveConfiguration(request),
    runSemanticBackfill: request => runtime.runSemanticBackfill(request),
    readSemanticReadiness: () => retrieval.readReadiness(),
    querySystemArchitecture: request => executeSemanticSystemArchitectureQuery(request, {
      semanticRetrievalBoundary: retrieval,
      canonicalSubsetForNoAnchor: true,
      repositoryRoot: workspaceRoot,
    }),
  });
  return Object.freeze({
    ...journey,
    canonicalSubsetForNoAnchor: true,
  });
}

function createDefaultCanonicalSemanticInitComposition(options = {}) {
  const repositoryRoot = options.repositoryRoot || resolveWorkspaceRoot();
  const readinessStore = createProductionSemanticReadinessStore({ repositoryRoot });
  const graphPath = resolveWorkspacePath(repositoryRoot, DEFAULT_GRAPH_PATH);
  const canonicalGraph = readJson(graphPath.absolutePath, graphPath.relativePath);
  let configurationEvidence;
  return Object.freeze({
    configurationBehavior: Object.freeze({
      readGate(name) {
        return process.env[name];
      },
      async resolve() {
        configurationEvidence = await resolveApprovedLiveConfiguration({
          repositoryRoot,
          requiredOptIns: [LIVE_PROVIDER_OPT_IN, W31_LIVE_OPT_IN],
        });
        return configurationEvidence;
      },
    }),
    productionGraphRagRuntime: Object.freeze({
      async runSemanticBackfill(request) {
        const runtime = await createDefaultProductionSemanticRuntime({ repositoryRoot });
        try {
          return await runtime.runSemanticBackfill(request);
        } finally {
          if (runtime && typeof runtime.close === 'function') {
            await runtime.close();
          }
        }
      },
    }),
    finalReadiness: Object.freeze({
      async invalidate(evidence) {
        return readinessStore.invalidate(evidence);
      },
      async recordFailure(evidence) {
        return readinessStore.recordFailure(evidence);
      },
      async verifyQueryability(backfill) {
        if (!backfill || backfill.alignmentState !== 'Aligned') return false;
        const contentVersion = backfill.contentVersion || backfill.canonicalVersion;
        const indexVersion = backfill.indexVersion || backfill.canonicalVersion;
        const retrieval = createDefaultSemanticRetrieval({
          canonicalGraph,
          repositoryRoot,
        });
        await retrieval.probeQueryability(Object.freeze({
          purpose: 'implementation-design',
          intent: 'verify system architecture semantic queryability',
        }), Object.freeze({
          state: 'QueryabilityProbe',
          canonicalVersion: backfill.canonicalVersion,
          contentVersion,
          indexVersion,
        }));
        return true;
      },
      async verifyGlobalCoherence(backfill) {
        return Boolean(
          backfill
          && backfill.alignmentState === 'Aligned'
          && ['Element', 'ArchitectureRelationship', 'View'].every(channel => (
            backfill.channels
            && backfill.channels[channel]
            && backfill.channels[channel].status === 'complete'
            && backfill.channels[channel].canonicalVersion === backfill.canonicalVersion
          )),
        );
      },
      async recordAligned(evidence) {
        const profile = configurationEvidence && configurationEvidence.configuration;
        return readinessStore.recordAligned(Object.freeze({
          ...evidence,
          channels: Object.freeze((evidence.channels || []).map(channel => Object.freeze({
            ...channel,
            state: 'Aligned',
            provider: profile.embeddingProvider,
            model: profile.embeddingModel,
            modelVersion: profile.embeddingModelVersion,
            dimensions: profile.embeddingDimensions,
            queryable: true,
            coherent: true,
          }))),
        }));
      },
    }),
  });
}

async function createDefaultProductionSemanticRuntime(options = {}) {
  const workspaceRoot = options.repositoryRoot || resolveWorkspaceRoot();
  const configuration = await resolveDefaultSemanticConfiguration(workspaceRoot);
  const neo4j = require('neo4j-driver');
  const driver = neo4j.driver(
    configuration.neo4jDatabaseUrl,
    neo4j.auth.basic(
      configuration.neo4jDatabaseUsername,
      configuration.neo4jDatabasePassword,
    ),
  );
  const graphPath = resolveWorkspacePath(workspaceRoot, DEFAULT_GRAPH_PATH);
  const canonicalDocument = readJson(graphPath.absolutePath, graphPath.relativePath);
  const canonicalVersion = deriveSemanticCanonicalVersion(canonicalDocument);
  const canonicalSnapshot = Object.freeze({
    ...canonicalDocument,
    version: canonicalVersion,
  });
  const qualification = Object.freeze({
    approvedByHuman: true,
    provider: configuration.embeddingProvider,
    model: configuration.embeddingModel,
    version: configuration.embeddingModelVersion,
    dimensions: configuration.embeddingDimensions,
    source: 'explicit-human-approval',
  });
  const providerClient = createLiveEmbeddingProviderClient({
    configuration,
    transport: Object.freeze({
      request(url, options) {
        if (typeof global.fetch !== 'function') {
          const error = new Error('LIVE_PROVIDER_TRANSPORT_UNAVAILABLE');
          error.category = 'LIVE_PROVIDER_TRANSPORT_UNAVAILABLE';
          throw error;
        }
        return global.fetch(url, options);
      },
    }),
  });

  const runtime = createProductionGraphRagRuntime({
    canonicalGraph: canonicalSnapshot,
    neo4jRetrievalBoundary: Object.freeze({
      async retrieve() {
        const error = new Error('SEMANTIC_RETRIEVAL_REQUEST_REQUIRED');
        error.category = 'SEMANTIC_RETRIEVAL_REQUEST_REQUIRED';
        throw error;
      },
    }),
    embeddingQualification: qualification,
    semanticPersistence: Object.freeze({
      canonicalSource: Object.freeze({
        async readSnapshot() {
          return canonicalSnapshot;
        },
      }),
      structuralProjection: Object.freeze({
        async requireComplete() {
          await verifyArchitectureSync({
            architecturePath: graphPath.relativePath,
            document: canonicalDocument,
            driver,
            database: configuration.neo4jDatabase,
          });
          return Object.freeze({
            status: 'complete',
            canonicalVersion,
          });
        },
      }),
      embeddingProvider: Object.freeze({
        async embedBatch(batch) {
          const vectors = [];
          const failures = [];
          for (const record of batch) {
            try {
              vectors.push(Object.freeze({
                canonicalIdentity: record.canonicalIdentity,
                vector: Object.freeze(await providerClient.embed(buildSemanticRecordText(record.channel, record.canonicalObject))),
              }));
            } catch (error) {
              failures.push(Object.freeze({
                canonicalIdentity: record.canonicalIdentity,
                category: error && error.category ? error.category : 'LIVE_PROVIDER_REQUEST_FAILED',
              }));
            }
          }
          return Object.freeze({
            vectors: Object.freeze(vectors),
            failures: Object.freeze(failures),
          });
        },
      }),
      neo4jDriver: driver,
      canonicalAuthority: Object.freeze({
        assertProjectionOnly() {
          return Object.freeze({
            authority: 'canonical-json',
            projectionRole: 'subordinate-projection-index',
          });
        },
      }),
      configuration,
      qualification,
      batchSize: 100,
    }),
  });
  return Object.freeze({
    ...runtime,
    async close() {
      await driver.close();
    },
  });
}

// Resolve the canonical semantic-init/backfill configuration through the SAME
// profile-aware resolver the retrieval path uses, so argo init embeds via the
// configured provider (ARGO_EMBEDDING_PROFILE) instead of a hardcoded cloud
// profile. `resolveApprovedLiveConfiguration` still fails closed when a required
// key is missing or an unknown key is present in the .env file.
async function resolveDefaultSemanticConfiguration(repositoryRoot) {
  const evidence = await resolveApprovedLiveConfiguration({
    repositoryRoot,
    requiredOptIns: [LIVE_PROVIDER_OPT_IN, W31_LIVE_OPT_IN],
  });
  return buildDefaultSemanticConfiguration(evidence);
}

function deriveSemanticCanonicalVersion(document) {
  return `canonical:${crypto.createHash('sha256').update(JSON.stringify({
    name: document.name || 'System',
    elements: (document.elements || []).map(element => element.id).sort(),
    relationships: (document.relationships || []).map(relationship => relationship.id).sort(),
    views: (document.views || []).map(view => view.view_id).sort(),
  })).digest('hex')}`;
}

function resolveSemanticRetrievalBoundary(dependencies, context = {}) {
  if (!dependencies) {
    return createDefaultSemanticRetrievalBoundary(context);
  }
  if (
    dependencies.semanticRetrievalBoundary
    && typeof dependencies.semanticRetrievalBoundary.retrieve === 'function'
  ) {
    return dependencies.semanticRetrievalBoundary;
  }

  const runtime = dependencies.productionGraphRagRuntime
    || (dependencies.productionGraphRagDependencies
      ? createProductionGraphRagRuntime(dependencies.productionGraphRagDependencies)
      : undefined);
  if (!runtime || typeof runtime.querySemantic !== 'function') {
    return undefined;
  }
  return {
    retrieve(request) {
      return runtime.querySemantic(request);
    },
  };
}

function createDefaultSemanticRetrievalBoundary(context = {}) {
  return createDefaultSemanticRetrieval({
    canonicalGraph: context.canonicalGraph,
  });
}

function attachContextWarnings(payload, context) {
  const recovery = context && context.neo4jSyncRecovery;
  if (!recovery || !recovery.attempted) {
    return payload;
  }

  payload.neo4jRecovery = recovery;
  if (recovery.status === 'failed') {
    payload.warnings = addUnique(payload.warnings || [], [
      `Neo4j automatic resync failed before servicing ${context.graphPath.relativePath}: ${recovery.error}`,
      'The canonical JSON graph is still being served and written. Neo4j will be retried again on the next canonical read or write, or you can run node .argo/scripts/syncSystemArchitectureToNeo4j.js manually.',
    ]);
  }
  return payload;
}

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

async function handleRequest(request, dependencies = undefined) {
  const { id, method, params } = request;

  if (method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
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

  if (method === 'tools/list') {
    return {
      jsonrpc: '2.0',
      id,
      result: { tools: TOOLS },
    };
  }

  if (method === 'tools/call') {
    try {
      let activeDependencies = dependencies;
      if (
        !activeDependencies
        && params.name === 'getSystemArchitecture'
        && params.arguments
        && Object.prototype.hasOwnProperty.call(params.arguments, 'query')
        && params.arguments.query
      ) {
        activeDependencies = {
          semanticOperatorJourney: await createDefaultProductionSemanticOperatorJourney({
            repositoryRoot: resolveWorkspaceRoot(params.arguments),
          }),
          canonicalSubsetForNoAnchor: true,
        };
      }
      const result = await callTool(
        params.name,
        params.arguments || {},
        activeDependencies,
      );
      return { jsonrpc: '2.0', id, result };
    } catch (error) {
      return {
        jsonrpc: '2.0',
        id,
        result: semanticOperatorErrorResult(error),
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
    const response = await handleRequest(request);
    if (response) {
      send(response);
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
  GET_SYSTEM_ARCHITECTURE_OUTPUT_SCHEMA,
  buildGetSystemArchitectureStructuredContent,
  TOOLS,
  applyMutations,
  applyContextBudget,
  applyViewContextBudget,
  resolveContextMaxBytes,
  buildBusinessSemanticSummary,
  buildSemanticDedupAdvisory,
  selectCreatedElementAdds,
  evaluateSemanticDedupGate,
  callTool,
  compactMutationResponse,
  createDefaultCanonicalSemanticInitComposition,
  createDefaultProductionSemanticOperatorJourney,
  applySemanticScopeFilter,
  handleRequest,
  loadContext,
  main,
  memoryHitCard,
  resolveSemanticScope,
  validateDocument,
  validateExplicitQuery,
};
