'use strict';

// Acceptance test for the layered ARGO rules (resident rules = the daily loop).
//
// Judgment rule: a rule that nearly EVERY task must obey lives in the
// always-loaded file (argo/rules/archgraph.instructions.md). Only a procedure
// that fires in a genuine special scenario (delegation, federation, ontology
// authoring, structural Cypher, harness init) may live in an on-demand skill.
//
// This test guards that boundary: the daily-loop sections are resident, the
// scenario-only sections are NOT resident, and the routing table names every
// scenario skill with trigger vocabulary.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const RULES = path.join(ROOT, 'argo', 'rules', 'archgraph.instructions.md');
const SKILLS_DIR = path.join(ROOT, 'argo', 'skills');
const PKG = path.join(ROOT, 'package.json');
const INSTALL = path.join(ROOT, 'install-argo.ps1');

// Sections that nearly every task needs -> MUST be resident, in full.
const DAILY_LOOP_RESIDENT = [
  'QueryPriorityGuideline',
  'ExplorationGuideline',
  'ToolsGuideline',
  'MemoryTriggerTiming',
  'SessionMemorySummarization',
  'TaskMemoryCapture',
  'MemoryRecallGuideline',
  'MemoryTierConventions',
  'IntentArchitectureFirst',
  'AcceptanceTestFirst',
  'ChangeTierGate',
  'GraphDeduplication',
  'LosslessWrite',
  'ContentStoragePolicy',
];

const RESIDENT = [
  'WakeupGuideline',
  'CoreRules',
  'RuleRouting',
  'Ontology',
  'PrincipleIndexGuideline',
  'CriticalReasoningGuideline',
  'Attention',
  // Resident too, but intentionally one sentence: the body-length check below
  // only applies to the multi-step daily-loop procedures.
  'ArmingFirst',
  ...DAILY_LOOP_RESIDENT,
];

// Sections that only fire in a special scenario -> skill only, never resident.
const SCENARIO_SKILL = {
  GraphQueryGuideline: 'argo-retrieval',
  CoperationGuideline: 'argo-delegation',
  CapabilityDelegationGuideline: 'argo-delegation',
  FederationGuideline: 'argo-federation',
};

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

test('rules-layering: the daily-loop rules are resident in full, not routed away', () => {
  const rules = read(RULES);
  for (const name of RESIDENT) {
    assert.ok(section(rules, name), `resident section <${name}> must exist`);
  }
  // AND "resident" means the actual procedure, not a one-line pointer: a
  // daily-loop rule that shrank to a stub is the failure this test exists for.
  for (const name of DAILY_LOOP_RESIDENT) {
    const body = section(rules, name);
    assert.ok(body.trim().length > 200, `<${name}> must carry the full rule body, got ${body.trim().length} chars`);
  }
  // AND the startup gate every host depends on stays
  assert.match(rules, /UNCONDITIONAL STARTUP GATE/);
});

test('rules-layering: the resident file stays bounded', () => {
  const bytes = Buffer.byteLength(read(RULES), 'utf8');
  assert.ok(bytes < 32000, `resident rules must stay bounded (was ${bytes} bytes)`);
  assert.ok(bytes > 4000, 'resident rules must still carry the red lines');
});

test('rules-layering: scenario-only procedures do not stay resident', () => {
  const rules = read(RULES);
  for (const name of Object.keys(SCENARIO_SKILL)) {
    assert.equal(section(rules, name), null, `<${name}> must live only in its scenario skill`);
  }
});

test('rules-layering: every scenario procedure lives in exactly its designated skill', () => {
  for (const [name, skill] of Object.entries(SCENARIO_SKILL)) {
    const body = section(read(skillPath(skill)), name);
    assert.ok(body, `<${name}> must live in skill ${skill}`);
    for (const other of PROCESS_SKILLS) {
      if (other === skill) continue;
      assert.equal(section(read(skillPath(other)), name), null, `<${name}> must not leak into ${other}`);
    }
  }
});

test('rules-layering: no daily-loop rule is duplicated into a process skill', () => {
  for (const name of DAILY_LOOP_RESIDENT) {
    for (const skill of PROCESS_SKILLS) {
      assert.equal(section(read(skillPath(skill)), name), null, `<${name}> is resident and must not be duplicated in ${skill}`);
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

test('rules-layering: the daily-loop rules come BEFORE the reference sections', () => {
  const rules = read(RULES);
  // Section DEFINITIONS only: a CoreRule may name a section inline (e.g.
  // "(`<TaskMemoryCapture>`)"), so a bare indexOf would measure the mention.
  const starts = new Map();
  const re = /<([A-Za-z]+)>[\s\S]*?<\/\1>/g;
  let match;
  while ((match = re.exec(rules)) !== null) {
    if (!starts.has(match[1])) starts.set(match[1], match.index);
  }
  const pos = (tag) => {
    const name = tag.replace(/[<>]/g, '');
    assert.ok(starts.has(name), `${tag} must exist as a section`);
    return starts.get(name);
  };
  // The startup gate opens the file, then the red lines, then the judgment
  // stance — the three things an agent must internalize before doing anything.
  assert.ok(pos('<WakeupGuideline>') < pos('<CoreRules>'), 'the startup gate opens the file');
  assert.ok(pos('<CoreRules>') < pos('<CriticalReasoningGuideline>'), 'the red lines precede the stance');
  assert.ok(pos('<CriticalReasoningGuideline>') < pos('<QueryPriorityGuideline>'), 'the stance precedes the procedures');
  // The daily procedures precede the reference/mechanism sections, so a rule
  // that is violated most often is never buried under lookup material.
  for (const procedure of ['<QueryPriorityGuideline>', '<AcceptanceTestFirst>', '<ChangeTierGate>', '<GraphDeduplication>', '<LosslessWrite>', '<TaskMemoryCapture>']) {
    assert.ok(pos(procedure) < pos('<Ontology>'), `${procedure} must precede <Ontology>`);
    assert.ok(pos(procedure) < pos('<RuleRouting>'), `${procedure} must precede <RuleRouting>`);
  }
  // The deploy chain keys the rule-block end on the final tag: keep it last.
  assert.ok(pos('<Attention>') > pos('<RuleRouting>'), '<Attention> stays the final section (deploy block anchor)');
});

test('rules-layering: the npm package and every harness installer ship the new skills', () => {
  const pkg = JSON.parse(read(PKG));
  const install = read(INSTALL);
  for (const name of PROCESS_SKILLS) {
    assert.ok(pkg.files.includes(`argo/skills/${name}`), `package.json files must ship ${name}`);
    assert.ok(install.includes(name), `install-argo.ps1 must deploy ${name}`);
  }
});
