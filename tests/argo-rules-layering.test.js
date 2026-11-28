'use strict';

// Acceptance test for the layered ARGO rules (R0 resident red lines + R1
// on-demand procedure skills).
//
// The always-loaded rule file must stay small and carry only the red lines plus
// a routing table; the full "how" for each task family lives in an on-demand
// skill under argo/skills/<name>/SKILL.md. This test proves the split is real
// (procedures left R0, arrived in R1, and are routed), not a rename.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const RULES = path.join(ROOT, 'argo', 'rules', 'archgraph.instructions.md');
const SKILLS_DIR = path.join(ROOT, 'argo', 'skills');
const PKG = path.join(ROOT, 'package.json');
const INSTALL = path.join(ROOT, 'install-argo.ps1');

// section tag -> skill that now owns it
const MOVED = {
  IntentArchitectureFirst: 'argo-graph-write',
  AcceptanceTestFirst: 'argo-graph-write',
  ChangeTierGate: 'argo-graph-write',
  GraphDeduplication: 'argo-graph-write',
  LosslessWrite: 'argo-graph-write',
  ContentStoragePolicy: 'argo-graph-write',
  ArmingFirst: 'argo-graph-write',
  SessionMemorySummarization: 'argo-memory-ops',
  MemoryTriggerTiming: 'argo-memory-ops',
  TaskMemoryCapture: 'argo-memory-ops',
  MemoryRecallGuideline: 'argo-memory-ops',
  MemoryTierConventions: 'argo-memory-ops',
  QueryPriorityGuideline: 'argo-retrieval',
  ExplorationGuideline: 'argo-retrieval',
  ToolsGuideline: 'argo-retrieval',
  GraphQueryGuideline: 'argo-retrieval',
  CoperationGuideline: 'argo-delegation',
  CapabilityDelegationGuideline: 'argo-delegation',
  FederationGuideline: 'argo-federation',
};

const RESIDENT = [
  'WakeupGuideline',
  'CoreRules',
  'RuleRouting',
  'Ontology',
  'PrincipleIndexGuideline',
  'CriticalReasoningGuideline',
  'Attention',
];

const PROCESS_SKILLS = ['argo-graph-write', 'argo-memory-ops', 'argo-retrieval', 'argo-delegation', 'argo-federation'];

function read(file) {
  return fs.readFileSync(file, 'utf8');
}

function section(text, name) {
  const match = text.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`));
  return match ? match[1] : null;
}

function skillPath(name) {
  return path.join(SKILLS_DIR, name, 'SKILL.md');
}

test('rules-layering: the resident rule file is small and keeps only the red lines', () => {
  const rules = read(RULES);
  // THEN the always-loaded file is materially smaller than the former ~30KB rule
  const bytes = Buffer.byteLength(rules, 'utf8');
  assert.ok(bytes < 16000, `resident rules must stay small (was ${bytes} bytes)`);
  assert.ok(bytes > 4000, 'resident rules must still carry the red lines');
  // AND the red-line sections stay resident
  for (const name of RESIDENT) {
    assert.ok(section(rules, name), `resident section <${name}> must exist`);
  }
  // AND the migration still has the startup gate every host depends on
  assert.match(rules, /UNCONDITIONAL STARTUP GATE/);
});

test('rules-layering: migrated procedures no longer live in the resident rule file', () => {
  const rules = read(RULES);
  for (const name of Object.keys(MOVED)) {
    assert.equal(section(rules, name), null, `<${name}> must not stay resident (it moved to a skill)`);
  }
});

test('rules-layering: every migrated procedure lives in exactly its designated skill', () => {
  for (const [name, skill] of Object.entries(MOVED)) {
    const body = section(read(skillPath(skill)), name);
    assert.ok(body, `<${name}> must live in skill ${skill}`);
    // AND it did not leak into any other process skill
    for (const other of PROCESS_SKILLS) {
      if (other === skill) continue;
      assert.equal(section(read(skillPath(other)), name), null, `<${name}> must not leak into ${other}`);
    }
  }
});

test('rules-layering: every process skill is model-invocable with a trigger-rich description', () => {
  for (const name of PROCESS_SKILLS) {
    const file = skillPath(name);
    assert.ok(fs.existsSync(file), `skill ${name} must ship`);
    const text = read(file);
    const front = text.match(/^---\s*\r?\n([\s\S]*?)\r?\n---\s*\r?\n/);
    assert.ok(front, `skill ${name} must have YAML frontmatter`);
    assert.match(front[1], new RegExp(`^name:\\s*${name}\\s*$`, 'm'), `skill ${name} name must equal its folder`);
    const desc = front[1].match(/^description:\s*(.+)$/m);
    assert.ok(desc && desc[1].replace(/^"|"$/g, '').length > 40, `skill ${name} needs a trigger description`);
    assert.doesNotMatch(front[1], /disable-model-invocation:\s*true/, `skill ${name} must stay model-invocable`);
    assert.ok(text.length > 200, `skill ${name} body must carry the procedure`);
  }
});

test('rules-layering: the resident routing table points at every skill with trigger vocabulary', () => {
  const routing = section(read(RULES), 'RuleRouting');
  assert.ok(routing, '<RuleRouting> must be resident');
  for (const name of PROCESS_SKILLS) {
    assert.match(routing, new RegExp(`\`${name}\``), `routing must name skill ${name}`);
  }
  assert.match(routing, /`ontology-authoring`/, 'routing must name the ontology skill');
  // AND each route carries the trigger vocabulary a task would match on
  const triggers = {
    'argo-graph-write': /writ|element|relationship|view|commit|structural/i,
    'argo-memory-ops': /memory|summary|recall|T1\/T2\/T3|memory-capture/i,
    'argo-retrieval': /retrieval|semantic|Cypher|queryNeo4jGraph|exploration/i,
    'argo-delegation': /delegat|Business Actor|multimodal/i,
    'argo-federation': /federat|register|discover|authorize/i,
  };
  for (const [name, re] of Object.entries(triggers)) {
    assert.match(routing, re, `routing for ${name} must carry trigger keywords`);
  }
});

test('rules-layering: CoreRules keep every contract as a one-line red line', () => {
  const core = section(read(RULES), 'CoreRules');
  assert.ok(core, '<CoreRules> must be resident');
  for (const token of [
    'GraphDeduplication', 'LosslessWrite', 'ContentStoragePolicy', 'ChangeTierGate',
    'QueryPriorityGuideline', 'FederationGuideline', 'TaskMemoryCapture', 'CoperationGuideline',
  ]) {
    assert.match(core, new RegExp(token), `CoreRules must keep the ${token} red line`);
  }
  // AND the rules that are already code-enforced still name their gate
  assert.match(core, /acknowledgeLoss/);
  assert.match(core, /allowDuplicate/);
});

test('rules-layering: the npm package and every harness installer ship the new skills', () => {
  const pkg = JSON.parse(read(PKG));
  const install = read(INSTALL);
  for (const name of PROCESS_SKILLS) {
    assert.ok(pkg.files.includes(`argo/skills/${name}`), `package.json files must ship ${name}`);
    assert.ok(install.includes(name), `install-argo.ps1 must deploy ${name}`);
  }
});
