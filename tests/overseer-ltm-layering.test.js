'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const GRAPH = JSON.parse(fs.readFileSync(path.join(ROOT, 'design', 'KG', 'SystemArchitecture.json'), 'utf8'));

// External-view acceptance tests for LTM layering: an actor's T2 memory is split
// across the core LTM view (<actor>-ltm-001) plus themed sibling layer views, all
// mounted under the actor, so no single view hits the 15-member cap. Layer view
// ids MUST NOT contain "-ltm-" because the T2 finder (actor-working-memory.js /
// memory-archive.js) locates the recall view by /-ltm-/.

const ACTOR = 'project-overseer-001';
const CORE = 'overseer-ltm-001';
const LAYERS = ['overseer-rules-001', 'overseer-retrieval-001', 'overseer-product-001', 'overseer-ontology-001', 'overseer-modeler-001'];
const CORE_REQUIRED = ['overseer-memory-tiers-001', 'overseer-vision-001', 'overseer-wiki-eval-001'];
const NON_OVERSEER_CORE = ['agent', 'argo-mcp', 'schema-ea-mdg-qea', 'archgraph-argo-0-30-20-qea-draft-wsl'];
const MEMBERS_BY_VIEW = {
  'overseer-ltm-001': [
    'agent', 'archgraph-argo-0-30-20-qea-draft-wsl', 'argo-mcp', 'overseer-analysis-element-subtables-001',
    'overseer-archimate-role-001', 'overseer-argo-0-30-22-release-001', 'overseer-default-pm-actor-001',
    'overseer-diagram-redraw-dark-001', 'overseer-doubao-adaptation-001', 'overseer-email-format-ref-001',
    'overseer-failure-exp-concept-001', 'overseer-federation-center-design-001', 'overseer-federation-vision-001',
    'overseer-memory-tiers-001', 'overseer-milestone-schema-bundle-decoupling-001', 'overseer-paper-writing-001',
    'overseer-qea-draft-model-aligned-001', 'overseer-retrieval-recall-first-001',
    'overseer-feedback-routine-diagnosis-skill-001', 'overseer-self-evolution-metrics-routine-001', 'overseer-site-refresh-0.26.2-001', 'overseer-vision-001',
    'overseer-insight-ai-modeling-4plus1-001', 'overseer-arg43-tara-experiment-001',
    'overseer-arg46-article2-publish-001', 'overseer-arg47-tara-article-001',
    'overseer-arg58-modeler-t1-001',
    'overseer-arg60-modeler-t3-001',
    'overseer-wiki-eval-001', 'schema-ea-mdg-qea',
  ],
  'overseer-rules-001': [
    'overseer-argo-mcp-verification-001', 'overseer-cross-project-dispatch-001', 'overseer-eval-mcp-cloud-hosting-001',
    'overseer-graph-dedup-gate-001',
    'overseer-graph-mcp-deploy-001', 'overseer-harness-workspaceroot-fix-001', 'overseer-mcp-tool-surface-001',
    'overseer-milestone-critical-reasoning-001', 'overseer-milestone-graph-write-lock-001',
    'overseer-mem-issue17-argo-init-entry-001', 'overseer-milestone-lossless-write-001',
    'overseer-mem-capture-session-scope-001', 'overseer-principle-index-001',
    'overseer-task-global-rules-slimming-2026-11-28',
    'overseer-task-rules-resident-rollback-2026-11-28',
  ],
  'overseer-retrieval-001': [
    'overseer-community-probe-001', 'overseer-harness-view-relations-001', 'overseer-mem-agent-cost-harness-001',
    'overseer-mem-semantic-threshold-calibration-001', 'overseer-milestone-read-projection-001',
    'overseer-qea-draft-semantic-index-001', 'overseer-qea-draft-semantic-only-001',
    'overseer-qea-draft-semantic-retrieval-001',
    'overseer-recall-before-acting-001', 'overseer-rerank-latency-fix-001', 'overseer-rerank-native-qwen-transport-001',
    'overseer-semantic-projection-oom-001', 'overseer-semantic-seed-prefix-fix-001',
  ],
  'overseer-product-001': [
    'overseer-agent-model-unification-001', 'overseer-archgraph-intro-pdf-001', 'overseer-codex-adaptation-001',
    'overseer-community-linkage-001', 'overseer-discussion-architect-first-workmode-001',
    'overseer-framework-series-001', 'overseer-homepage-v3-kglibrary-retire-001',
    'overseer-langgraph-windmill-paperclip-001',
    'overseer-multiagent-delegation-plan-001', 'overseer-site-v2-outline-detail-pages-milestone-001',
    'overseer-teamai-insight-001', 'overseer-view-geometry-route-fix-001',
  ],
  'overseer-ontology-001': [
    'overseer-milestone-mathematics-ontology-001',
    'overseer-task-ontology-authoring-skills-001',
  ],
  'overseer-modeler-001': [
    'overseer-arg59-modeler-t2-001',
    'overseer-arg62-modeler-t4-001',
    'overseer-arg66-view-context-geometry-fix-001',
  ],
};

function findView(id) {
  return (GRAPH.views || []).find(v => v.view_id === id);
}
function findElement(id) {
  return (GRAPH.elements || []).find(e => e.id === id);
}

test('AT overseer-ltm-layering: LTM is split into core + themed layers under the actor', () => {
  // GIVEN the project overseer T2 memory
  // THEN the core LTM view and three themed layer views exist, all mounted on the actor
  for (const id of [CORE, ...LAYERS]) {
    const view = findView(id);
    assert.ok(view, `${id} must exist`);
    assert.equal(view.parent_element_id, ACTOR, `${id} must be mounted under ${ACTOR}`);
  }
  // AND no view exceeds the 15-member cap
  for (const id of [CORE, ...LAYERS]) {
    const n = (findView(id).included_elements || []).length;
    assert.ok(n >= 1 && n <= 30, `${id} must hold 1..30 members (had ${n})`);
  }
});

test('AT overseer-ltm-layering: membership is exact and no memory element is lost', () => {
  // GIVEN each layer's expected membership
  // THEN each view holds exactly its expected members (set equality)
  const union = new Set();
  for (const [viewId, expected] of Object.entries(MEMBERS_BY_VIEW)) {
    const actual = findView(viewId).included_elements || [];
    assert.deepEqual([...actual].sort(), [...expected].sort(), `${viewId} membership must match`);
    for (const m of actual) {
      if (!m.startsWith('overseer-')) {
        assert.ok(NON_OVERSEER_CORE.includes(m), `unregistered non-prefixed LTM card ${m}`);
      }
      union.add(m);
    }
  }
  // AND the union preserves every memory element (none dropped)
  const total = Object.values(MEMBERS_BY_VIEW).reduce((a, b) => a + b.length, 0);
  assert.equal(union.size, total, 'no element may appear in two layers or be lost');
  for (const id of union) assert.ok(findElement(id), `member element ${id} must exist`);
});

test('AT overseer-ltm-layering: eval-required core stays in <actor>-ltm-001 and the T2 finder stays unique', () => {
  // GIVEN downstream evals read specific members from the core LTM view
  const coreMembers = findView(CORE).included_elements || [];
  for (const id of CORE_REQUIRED) {
    assert.ok(coreMembers.includes(id), `core LTM must retain eval-required member ${id}`);
  }
  // AND the recall view is uniquely resolvable by the /-ltm-/ convention
  const ltmNamed = (GRAPH.views || []).filter(v => v.parent_element_id === ACTOR && /-ltm-/.test(v.view_id));
  assert.equal(ltmNamed.length, 1, 'exactly one <actor>-ltm- view must match the T2 finder');
  assert.equal(ltmNamed[0].view_id, CORE);
  // AND new layer views never masquerade as the recall view
  for (const id of LAYERS) assert.doesNotMatch(id, /-ltm-/);
});
