'use strict';
// Functional Acceptance Guardianship registry (验收看护).
//
// From ARCHGRAPH HARNESS usage scenarios, every ARGO MCP interface and every core
// framework deliverable (RULE / SKILL / schema / Neo4j projection / semantic
// lifecycle / eval harness / project deliverables) must be guarded by an
// EXECUTABLE functional acceptance test (external view), not a static-file check.
//
// This file is the registry driver + continuous guardian:
//   1. coverage completeness  — every ARGO MCP interface / deliverable maps to a
//      real functional test file (regression fails if an interface loses coverage);
//   2. mount executability     — the acceptance-guardian element mounted in the
//      intent graph must carry bare executable acceptanceCriteria (so
//      runArchitectureTests can run them, not the legacy descriptive/invalid ones);
//   3. pipeline guard          — the runArchitectureTests executor must keep
//      handling bare test paths (guards against the "invalid-criteria" regression).
//
// All registry entries below are the single source of truth for guardianship.
// When adding an interface or deliverable, add a guard entry AND mount an
// executable AT on the corresponding graph element.

const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const assert = require('node:assert/strict');

const ROOT = path.resolve(__dirname, '..');
const GRAPH_PATH = path.join(ROOT, 'design', 'KG', 'SystemArchitecture.json');
const GUARDIAN_ELEMENT_ID = 'acceptance-guardian-001';

// ---- Functional acceptance registry (single source of truth) ----------------
// [interfaceName, testFile] — each ARGO MCP interface guard.
const MCP_INTERFACE_GUARDS = [
  ['getSystemArchitecture', 'tests/argo-mcp-tools.test.js'],
  ['getSystemArchitecture', 'tests/argo-global-install.test.js'],
  ['getSystemArchitecture', 'tests/argo-semantic-scope.test.js'],
  ['getIntentElementContext', 'tests/mcp-interface-behavior.test.js'],
  ['getArchitectureViewContext', 'tests/architecture-view-context.test.js'],
  ['queryNeo4jGraph', 'tests/neo4j-cypher-query.test.js'],
  ['memory_search', 'tests/semantic-memory-search.test.js'],
  ['qea_read_model', 'tests/qea-semantic-mcp.test.js'],
  ['qea_apply_mutations', 'tests/qea-semantic-mcp.test.js'],
  ['qea_find', 'tests/qea-draft-fast-interface.test.js'],
  ['qea_read_changes', 'tests/qea-draft-fast-interface.test.js'],
  ['qea_semantic_search', 'tests/qea-draft-semantic-retrieval.test.js'],
  ['addArchitectureElement', 'tests/architecture-element-mutation.test.js'],
  ['updateArchitectureElement', 'tests/architecture-element-mutation.test.js'],
  ['removeArchitectureElement', 'tests/architecture-element-mutation.test.js'],
  ['addArchitectureRelationship', 'tests/architecture-element-mutation.test.js'],
  ['updateArchitectureRelationship', 'tests/architecture-element-mutation.test.js'],
  ['removeArchitectureRelationship', 'tests/architecture-element-mutation.test.js'],
  ['addArchitectureView', 'tests/architecture-view-mutation.test.js'],
  ['updateArchitectureView', 'tests/architecture-view-mutation.test.js'],
  ['removeArchitectureView', 'tests/architecture-view-mutation.test.js'],
  ['previewSystemArchitectureMutation', 'tests/ea-web-service-impl.test.js'],
  ['applySystemArchitectureMutation', 'tests/ea-web-service-impl.test.js'],
  ['validateSystemArchitecture', 'tests/argo-global-install.test.js'],
  ['runArchitectureTests', 'tests/acceptance-guardian.test.js'],
];

// [deliverableLabel, testFile] — core framework deliverable guards.
const DELIVERABLE_GUARDS = [
  ['RULE: KG-first / semantic-first retrieval', 'tests/argo-rules-query.test.js'],
  ['RULE: recall before acting (a task is a recall trigger, not only a question)', 'tests/argo-rules-query.test.js'],
  ['RULE: change-tier gate', 'tests/argo-rules-change-tier.test.js'],
  ['RULE: resident daily-loop rules (retrieval + memory + change contract) with scenario skills', 'tests/argo-rules-layering.test.js'],
  ['SKILL: argo-graph-write write-tool mechanics (contract stays resident)', 'tests/argo-rules-layering.test.js'],
  ['SKILL: argo-memory-ops memory operator mechanics (contract stays resident)', 'tests/argo-rules-layering.test.js'],
  ['SKILL: argo-retrieval structural/Cypher mechanics (ordering stays resident)', 'tests/argo-rules-layering.test.js'],
  ['SKILL: argo-delegation scenario delegation procedure', 'tests/argo-rules-layering.test.js'],
  ['SKILL: argo-federation scenario federation procedure', 'tests/argo-rules-layering.test.js'],
  ['RULE: capability delegation', 'tests/argo-rules-capability-delegation.test.js'],
  ['RULE: content storage (docs into KG)', 'tests/argo-rules-content-storage.test.js'],
  ['RULE: skill-style principle index (bundle-declared, opt-in)', 'tests/argo-rules-principle-index.test.js'],
  ['RULE: task-end memory capture (one summary per task + capture marker; control-plane gate)', 'tests/argo-rules-task-memory-capture.test.js'],
  ['FEATURE: schema bundle principle catalog declaration (opt-in, validated)', 'tests/schema-bundle-principle-index.test.js'],
  ['FEATURE: principle catalog presence probe (declared-missing is observable)', 'tests/principle-index-presence.test.js'],
  ['FEATURE: one-field semantic read (query.intent; purpose defaults to general)', 'tests/read-friction.test.js'],
  ['SKILL: argo-init drives the argo-init CLI (init removed from MCP; functionally identical)', 'tests/argo-init-interface.test.js'],
  ['FEATURE: PATH-free argo-init entry resolution (non-interactive/remote: WSL/CI/SSH)', 'tests/argo-cli-resolution.test.js'],
  ['Schema / ArchiMate 3.2 constraint', 'tests/aml-standard.test.js'],
  ['Neo4j structural projection & sync', 'tests/neo4j-sync-staleness.test.js'],
  ['FEATURE: Neo4j graphKey+type indexes (scoped structural read scaling)', 'tests/neo4j-constraints.test.js'],
  ['FEATURE: semantic exhaust window grows geometrically (O(N) scan, no quadratic re-read)', 'tests/semantic-retrieval-vector-project.test.js'],
  ['FEATURE: write-path coherence/queryability reads metadata only (no vector materialisation)', 'tests/semantic-coherence-metadata.test.js'],
  ['FEATURE: bounded-parallel touched-record embedding', 'tests/mutation-embedding-concurrency.test.js'],
  ['FEATURE: opt-in MCP phase timing (attribute a slow tool to a phase; default off)', 'tests/mcp-phase-timing.test.js'],
  ['Secret .env preflight (never-committed; ACL not enforced)', 'tests/semantic-env-guard.test.js'],
  ['Semantic backfill reconcile', 'tests/semantic-backfill-reconcile.test.js'],
  ['Eval harness deliverable (eval-seed)', 'tests/eval-seed.test.js'],
  ['ADD bilingual README', 'tests/readme.test.js'],
  ['Web project deliverable', 'tests/website.test.js'],
  ['FEATURE: docs detail pages (getting-started / capabilities / worked case)', 'tests/docs-pages.test.js'],
  ['WeChat publishing deliverable', 'tests/wechat-article.test.js'],
  ['EA tooling deliverable (web-service + import)', 'tests/ea-web-service-impl.test.js'],
  ['FEATURE: session board retired (no UI, local API, or cache module)', 'tests/session-board-removal.test.js'],
  ['FEATURE: cross-project graph query (projectId -> federation center)', 'tests/external-graph-query.test.js'],
  ['FEATURE: cross-project workspaceRoot is read-only (write pinned to home workspace)', 'tests/workspace-write-guard.test.js'],
  ['FEATURE: local cross-project access boundary per harness (dsh bridge pins the session workspace)', 'tests/dsh-cross-project-access.test.js'],
  ['FEATURE: Cursor global MCP per-session workspace hook (preToolUse + trusted session write boundary)', 'tests/cursor-workspace-hook.test.js'],
  ['FEATURE: schema bundle (default + custom schema decoupling)', 'tests/schema-bundle.test.js'],
  ['FEATURE: schema-generated EA MDG types and QEA projection', 'tests/ea-mdg.test.js'],
  ['FEATURE: QEA diagram layout (readable draft layout + layered canonical QEA projection)', 'tests/qea-diagram-layout.test.js'],
  ['FEATURE: QEA draft fast interface (semantic-only index, find, change feed, compact payloads)', 'tests/qea-draft-fast-interface.test.js'],
  ['FEATURE: QEA draft read/write semantic-only (layout ignored end-to-end: no layout tools/fields/changes/autolayout)', 'tests/qea-draft-semantic-only.test.js'],
  ['FEATURE: QEA draft semantic index (Neo4j draft namespace + per-record contentHash incremental + draft-level state revision)', 'tests/qea-draft-semantic-index.test.js'],
  ['FEATURE: QEA draft semantic retrieval (canonical pure-piece reuse, hybrid search, scope, coverage, degradation, production auto-index, draft-level freshness)', 'tests/qea-draft-semantic-retrieval.test.js'],
  ['FEATURE: QEA draft performance evaluation harness (token/duration scenarios, recall guards, Paperclip process/session model)', 'tests/qea-draft-perf-eval.test.js'],
  ['FEATURE: QEA transaction audit journal, EA import, external changes and guarded restoration', 'tests/qea-audit.test.js'],
  ['FEATURE: Modeler visual audit comparison', 'tests/modeler-audit-visual.test.js'],
  ['FEATURE: QEA agent audit retrieval and change set review', 'tests/qea-audit-mcp.test.js'],
  ['FEATURE: Revoke session-wide read grants and reject unsafe approval payloads', 'tests/modeler-studio.test.js'],
  ['FEATURE: Studio Markdown, copy controls and session-wide authorization', 'tests/modeler-studio-ui.test.js'],
  ['FEATURE: Live engine model discovery, provider filter and per-turn model selection', 'tests/modeler-studio-ui.test.js'],
  ['FEATURE: Cross-service MCP session grants with explicit exceptions', 'tests/modeler-studio.test.js'],
  ['FEATURE: Native Studio host context and turn-scoped approval channel', 'tests/modeler-studio-approval.test.js'],
  ['FEATURE: Studio project history queries', 'tests/modeler-history.test.js'],
  ['FEATURE: Studio history authorization', 'tests/modeler-studio-mcp.test.js'],
  ['FEATURE: Studio history isolation', 'tests/modeler-history-accept.test.js'],
  ['FEATURE: Studio snapshot continuity across runtime processes', 'tests/modeler-studio-mcp.test.js'],
  ['FEATURE: Full native MCP discovery and individually reviewed mutations', 'tests/modeler-studio-mcp.test.js'],
  ['FEATURE: OpenCode quota and idle recovery, multi-server tool consent', 'tests/modeler-agent-engine.test.js'],
  ['FEATURE: Studio session tool grants and revocation', 'tests/modeler-studio.test.js'],
  ['FEATURE: Agent identity and element history', 'tests/modeler-studio-ui.test.js'],
  ['FEATURE: MCP elicitation and engine permission decisions', 'tests/modeler-agent-engine.test.js'],
  ['FEATURE: Studio worktree read-only architecture binding', 'tests/modeler-studio-mcp.test.js'],
  ['FEATURE: Stable Studio model revision and transactional approval', 'tests/modeler-studio-ui.test.js'],
  ['FEATURE: Studio live read-only consultation on semantic updates', 'tests/modeler-studio-mcp.test.js'],
  ['FEATURE: Scoped design approval and dependency conflicts', 'tests/modeler-studio-ui.test.js'],
  ['FEATURE: Scoped task evidence across build and verification', 'tests/modeler-studio-delivery.test.js'],
  ['FEATURE: Studio MCP bounded worker recovery', 'tests/modeler-studio-mcp.test.js'],
  ['FEATURE: Studio workspace discovery and safe bootstrap', 'tests/modeler-studio-workspace.test.js'],
  ['FEATURE: Agent protocol adapters', 'tests/modeler-agent-engine.test.js'],
  ['FEATURE: Studio independent verification and evidence', 'tests/modeler-studio-delivery.test.js'],
  ['FEATURE: Studio session isolation and approval', 'tests/modeler-studio.test.js'],
  ['FEATURE: Architecture conversations, proposals and delivery', 'tests/modeler-studio-ui.test.js'],
  ['FEATURE: Adaptive connector layout and manual routing preservation', 'tests/modeler-view-layout.test.js'],
  ['FEATURE: ArchGraph Studio name and project repository in Help', 'tests/modeler-t4-e2e.test.js'],
  ['FEATURE: Selected element zoom anchor', 'tests/modeler-t4-e2e.test.js'],
  ['FEATURE: Live Pan and Zoom viewport drag', 'tests/modeler-t4-e2e.test.js'],
  ['FEATURE: Connector reversal and terminal direction checks across styles', 'tests/modeler-routes.test.js'],
  ['FEATURE: Continuous Custom bend insertion and perimeter tracking', 'tests/modeler-t4-e2e.test.js'],
  ['FEATURE: Connector defaults and multi-selection routing shortcuts', 'tests/modeler-t4-e2e.test.js'],
  ['FEATURE: Ranked topology layouts and route captions', 'tests/modeler-view-layout.test.js'],
  ['FEATURE: Semantic nested diagram grid and scoped layout', 'tests/modeler-view-layout.test.js'],
  ['FEATURE: Modeler audit time range, filtered selection and net changes', 'tests/modeler-t4-e2e.test.js'],
  ['FEATURE: Modeler audit workspace, history and review', 'tests/modeler-t4-e2e.test.js'],
  ['FEATURE: Modeler generated EA MDG profiles, toolbox and connector restrictions', 'tests/modeler-mdg.test.js'],
  ['FEATURE: archgraph-argo modeler (.qea single source, EA-compatible working-model read/write, canonical read-only, dual schema, packaging)', 'tests/modeler-qea.test.js'],
  ['FEATURE: archgraph-argo modeler HTTP service (local environment configuration and secret redaction, legacy stereotype detection, multi-MDG registry and required technology write protection, isolated multi-project routing, .qea-backed API + local UI)', 'tests/modeler-service.test.js'],
  ['FEATURE: archgraph-argo modeler CLI + npm pack artifact self-check', 'tests/modeler-cli-package.test.js'],
  ['FEATURE: archgraph-argo modeler T3 implicit EA links and per-view hiding, view management + auto layout/routing (.qea geometry only)', 'tests/modeler-view-layout.test.js'],
  ['FEATURE: archgraph-argo modeler T2 element/relationship modeling API (explicit EA GUID, cascade delete + snapshot restore, tagged values, dual schema)', 'tests/modeler-t2-api.test.js'],
  ['FEATURE: archgraph-argo modeler T2 canvas editing (MaxGraph render/drag, element/relationship CRUD, property panel linkage, drag-connect, undo/redo, canonical read-only, custom schema)', 'tests/modeler-t2-e2e.test.js'],
  ['FEATURE: Modeler diagram-wide orthogonal auto routing with obstacle and overlap avoidance', 'tests/modeler-batch-route.test.js'],
  ['FEATURE: Modeler automatic, direct and editable connector routing with attached terminals', 'tests/modeler-routes.test.js'],
  ['FEATURE: archgraph-argo modeler T4 EA-style UX (Ctrl+F read-only SQL templates, result pane selection with Alt+G and Ctrl+U, open diagram and search tab switcher, File Open and recent projects, extensible application skins, diagram drawing styles, environment reminders and settings, EA test case dock for packages and elements, task menus and contextual navigation, canonical occurrence move/resize, Alt+G reveal in project browser, Ctrl+Shift+I diagram relationship visibility dialog, hide/restore implicit relationships, projected connector endpoint GUID resolution, element MDG and Profile inspector, MDG row sizing and manual toolbox page menu, Toolbox drag/drop and relationships, Quick Linker, package and element diagram browser, existing element drop, native EA attribute editor, six-column Features attribute grid with EA aliases, independent attribute dock, Ctrl+C selection PNG with diagram name and GUID, opt-in relationship highlighting, recursive Traceability dock and compact inspector, shared selection-aware Notes, MDG diagram labels, menu/diagram breadcrumb/status shell, collapsible resizable panes, multi-diagram tabs, Ctrl+U element usage and centering, per-diagram appearance brush, element resize and nested composition visibility, top captions and draggable connector labels with dashed leader, workspace floating windows, nested docking guides and auto hide including independent Pan & Zoom, Custom stroke drag, adjustable connector endpoints across line styles and axis snapping, canvas zoom/grid/snap/guides/left marquee for elements and links/middle-button pan/connect feedback, shortcuts/context menu, search/navigation, save/toast/validation, narrow screen)', 'tests/modeler-t4-e2e.test.js'],
  ['FEATURE: schema bundle per-type attribute contracts (attributesByElementType)', 'tests/schema-attribute-contracts.test.js'],
  ['FEATURE: schema bundle extends inheritance (base + delta)', 'tests/schema-bundle-extends.test.js'],
  ['FEATURE: agent-discoverable ontology authoring (schema:true contract + skill + Tier 3 guardrail)', 'tests/ontology-authoring-skill.test.js'],
  ['FEATURE: agent-search-diagnosis skill (diagnosis bundle + feedback issue, scripts colocated under the skill)', 'tests/agent-search-diagnosis.test.js'],
  ['FEATURE: ontology validation extension (opt-in write-delta + init-full real engine)', 'tests/ontology-validation-extension.test.js'],
  ['FEATURE: ontology sidecar drift guard (sandbox copy == production)', 'tests/ontology-sidecar-drift.test.js'],
  ['FEATURE: Codex harness adaptation (rules/AGENTS.md + skills + MCP config.toml)', 'tests/argo-codex.test.js'],
  ['FEATURE: Linux/WSL deployment (install-argo.sh POSIX deployer + argo-deploy dispatch)', 'tests/argo-deploy-linux.test.js'],
  ['FEATURE: order-independent mutation batches (topological apply + cycle report)', 'tests/mutation-batch-order.test.js'],
  ['FEATURE: bounded structural reads (context output budget: identity fallback + complete id manifest)', 'tests/agent-read-projection.test.js'],
  ['FEATURE: canonical graph cross-process write lock (L0 lost-update guard; shared <graph>.lock)', 'tests/graph-write-lock.test.js'],
  ['FEATURE: Coding business deck v2 (editable nine-slide deliverable)', 'tests/coding-business-deck-v2.test.js'],
  ['FEATURE: Coding business deck v3 (framework-first nine-slide narrative)', 'tests/coding-business-deck-v3.test.js'],
  ['FEATURE: Coding business deck v4 (business/application layers with optional RAG modes)', 'tests/coding-business-deck-v4.test.js'],
  ['FEATURE: Coding business deck v5 (canonical business and application model alignment)', 'tests/coding-business-deck-v5.test.js'],
  ['MODEL: generic Coding Agent business and application architecture', 'tests/coding-agent-architecture-model.test.js'],
  ['Deliverable: Agent-era human-agent collaboration article', 'tests/agent-era-human-agent-loop.test.js'],
  ['Deliverable: Agent-era human-agent WeChat draft', 'tests/wechat-agent-era-human-agent-loop.test.js'],
  ['Deliverable: inline-image HTML email delivery', 'tests/send-html-email.test.js'],
];

const ALL_GUARDS = [...MCP_INTERFACE_GUARDS.map(([name, file]) => ({ kind: 'mcp-interface', name, file })), ...DELIVERABLE_GUARDS.map(([name, file]) => ({ kind: 'deliverable', name, file }))];

test('AT acceptance-guardian: every registry entry maps to an existing, non-empty functional test', () => {
  // GIVEN the functional registry is the single source of truth
  // THEN every entry points to a real, non-trivial test file (functional, not static)
  for (const entry of ALL_GUARDS) {
    const file = path.join(ROOT, entry.file);
    assert.ok(fs.existsSync(file), `${entry.kind}:${entry.name} -> missing test file ${entry.file}`);
    const src = fs.readFileSync(file, 'utf8');
    assert.ok(src.length > 200, `${entry.kind}:${entry.name} -> ${entry.file} looks empty (functional test expected)`);
  }
});

test('AT acceptance-guardian: every ARGO MCP interface has a functional guard', () => {
  // GIVEN the canonical ARGO MCP interface set exposed to agents
  const interfaces = [
    'getSystemArchitecture',
    'getIntentElementContext',
    'getArchitectureViewContext',
    'queryNeo4jGraph',
    'memory_search',
    'qea_read_model',
    'qea_apply_mutations',
    'qea_find',
    'qea_read_changes',
    'qea_semantic_search',
    'addArchitectureElement',
    'updateArchitectureElement',
    'removeArchitectureElement',
    'addArchitectureRelationship',
    'updateArchitectureRelationship',
    'removeArchitectureRelationship',
    'addArchitectureView',
    'updateArchitectureView',
    'removeArchitectureView',
    'previewSystemArchitectureMutation',
    'applySystemArchitectureMutation',
    'validateSystemArchitecture',
    'runArchitectureTests',
  ];
  const covered = new Set(MCP_INTERFACE_GUARDS.map(([name]) => name));
  // THEN every interface appears in the registry (coverage cannot silently regress)
  for (const iface of interfaces) {
    assert.ok(covered.has(iface), `ARGO MCP interface ${iface} lacks a functional guard in the registry`);
  }
});

test('AT acceptance-guardian: every graph-mounted AT is an executable bare path', () => {
  // GIVEN the intent graph carries mounted acceptance testcases (user-view, merged per control point)
  const graph = JSON.parse(fs.readFileSync(GRAPH_PATH, 'utf8'));
  const mounted = (graph.elements || []).filter(el => Array.isArray(el.testcases) && el.testcases.length > 0);
  assert.ok(mounted.length > 0, 'intent graph must carry mounted AT testcases');
  // THEN the acceptance-guardian element is mounted and every mounted AT has a bare
  //     workspace-relative acceptanceCriteria that resolves to an existing file
  const guardian = (graph.elements || []).find(el => el.id === GUARDIAN_ELEMENT_ID);
  assert.ok(guardian && Array.isArray(guardian.testcases) && guardian.testcases.length > 0,
    `guardian element ${GUARDIAN_ELEMENT_ID} must be mounted with executable ATs`);
  for (const el of mounted) {
    for (const tc of el.testcases) {
      assert.ok(typeof tc.acceptanceCriteria === 'string' && tc.acceptanceCriteria.trim() !== '',
        `${el.id} ${tc.name}: acceptanceCriteria must be a bare test path`);
      const resolved = path.join(ROOT, ...tc.acceptanceCriteria.split('/'));
      assert.ok(fs.existsSync(resolved), `${el.id} ${tc.name}: mounted criteria ${tc.acceptanceCriteria} must exist`);
    }
  }
});

test('AT acceptance-guardian: runArchitectureTests executor keeps handling bare test paths', () => {
  // GIVEN the runArchitectureTests executor (the guardianship pipeline)
  const defaultExecutor = require(path.join(ROOT, 'argo', 'scripts', 'test-executors', 'default.js'));
  // THEN a bare workspace-relative test path is executable ...
  assert.equal(defaultExecutor.canHandle('tests/acceptance-guardian.test.js', ROOT), true,
    'bare test path must be handled by the default executor');
  assert.equal(defaultExecutor.canHandle('tests/website.test.js', ROOT), true);
  // AND a descriptive/human sentence (the legacy invalid-criteria format) is rejected,
  // so the "invalid-criteria" regression cannot silently return.
  assert.equal(defaultExecutor.canHandle('执行 node --test tests/website.test.js：断言首页存在。通过。', ROOT), false,
    'descriptive acceptanceCriteria must be rejected (keeps mounted ATs executable)');
});
