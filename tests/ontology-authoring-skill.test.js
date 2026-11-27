'use strict';

// Acceptance tests for agent-discoverable ontology authoring
// (WP: wp-ontology-authoring-discoverability-001).
//
// Problem: an agent on a machine with argo installed must be able to DISCOVER
// that the ontology is replaceable and must know HOW to change it correctly,
// without relying on framework docs that are not shipped.
//
//   AT-01  queryNeo4jGraph {schema:true} surfaces an `ontologyAuthoring`
//          contract in BOTH default and workspace modes.
//   AT-02  argo/skills/ontology-authoring/SKILL.md ships a model-invocable,
//          correct procedure (two routes, fail-closed traps, guardrails).
//   AT-03  the npm package ships it and every harness skill root gets it,
//          without renaming the 22 numbered deploy steps.
//   AT-04  the always-loaded rules (<Ontology>) declare replaceability plus the
//          Tier 3 / human-approval / never-touch ~/.argo/schema guardrail.

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const assert = require('node:assert/strict');

const ROOT = path.resolve(__dirname, '..');
const SERVER = path.join(ROOT, 'argo', 'scripts', 'argo-mcp-server.js');
const SKILL_DIR = path.join(ROOT, 'argo', 'skills', 'ontology-authoring');
const SKILL = path.join(SKILL_DIR, 'SKILL.md');
const PKG = path.join(ROOT, 'package.json');
const INSTALL = path.join(ROOT, 'install-argo.ps1');
const RULES = path.join(ROOT, 'argo', 'rules', 'archgraph.instructions.md');

function makeTempWorkspace() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ontology-authoring-'));
}

function copyDefaultGraph(workspace) {
  fs.cpSync(path.join(ROOT, 'argo', 'defaults', 'design'), path.join(workspace, 'design'), { recursive: true });
}

function writeExtendsBundle(workspace) {
  const schemaDir = path.join(workspace, '.argo', 'schema');
  fs.mkdirSync(schemaDir, { recursive: true });
  fs.writeFileSync(path.join(schemaDir, 'schema-bundle.config.json'), JSON.stringify({
    extends: 'default',
    id: 'team-a-profile',
    language: 'TeamA Profile',
    addElementTypes: { 'Team Node': { layer: 'Org', aspect: 'Active' } },
    addRelationships: { 'Depends On': 'Dependency' },
  }, null, 2));
}

function runServerTool(name, args, env) {
  const input = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'ontology-authoring-test', version: '1' } } },
    { jsonrpc: '2.0', method: 'notifications/initialized', params: {} },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } },
  ].map(r => JSON.stringify(r)).join('\n') + '\n';
  const result = spawnSync(process.execPath, [SERVER], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, ...env },
    input,
    maxBuffer: 20 * 1024 * 1024,
  });
  assert.equal(result.status, 0, `server exited ${result.status}: ${String(result.stderr || '').slice(0, 800)}`);
  const responses = String(result.stdout || '').split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
  const call = responses.find(r => r && r.id === 2);
  assert.ok(call && call.result, 'tools/call must respond');
  return JSON.parse(call.result.content[0].text);
}

function assertAuthoringContract(payload, mode) {
  assert.equal(payload.status, 'passed', `${mode}: schema read must pass`);
  const authoring = payload.schema && payload.schema.ontologyAuthoring;
  assert.ok(authoring, `${mode}: schema.ontologyAuthoring must be present`);
  assert.equal(authoring.supported, true, `${mode}: authoring must be supported`);
  assert.equal(authoring.workspaceBundleDir, '.argo/schema', `${mode}: authoring target dir`);
  assert.equal(authoring.extendsDefault, 'default', `${mode}: additive inheritance entry point`);
  assert.equal(authoring.skill, 'ontology-authoring', `${mode}: procedure must point at the shipped skill`);
  assert.equal(authoring.requiresHumanApproval, true, `${mode}: structural change requires the human partner`);
  assert.equal(authoring.changeTier, 3, `${mode}: ontology change is Tier 3`);
  assert.equal(authoring.requiresOwnGraph, true, `${mode}: a standalone schema must author its own graph`);
  assert.equal(authoring.files.types, 'SystemArchitecture.schema.json', `${mode}: types layer file`);
  assert.equal(authoring.files.config, 'schema-bundle.config.json', `${mode}: descriptor file`);
  assert.equal(authoring.files.rules, 'schema-bundle.rules.json', `${mode}: relationship-structure file`);
  assert.ok(Array.isArray(authoring.standaloneRequires)
    && authoring.standaloneRequires.includes('config#actorElementType'), `${mode}: standalone actor contract trap must be declared`);
  assert.match(String(authoring.neverEdit), /~\/\.argo\/schema/, `${mode}: the shared global bundle must be off limits`);
}

test('AT-ontology-authoring-01: schema:true surfaces the authoring contract in default AND workspace mode', () => {
  // GIVEN a default workspace (no .argo/schema)
  const defaultWorkspace = makeTempWorkspace();
  copyDefaultGraph(defaultWorkspace);
  // WHEN the agent performs its startup schema read
  const defaultPayload = runServerTool('queryNeo4jGraph', { schema: true, workspaceRoot: defaultWorkspace }, {});
  // THEN the authoring contract is present (default mode)
  assert.equal(defaultPayload.schema.schemaKind, 'default');
  assertAuthoringContract(defaultPayload, 'default');

  // GIVEN a workspace that only inherits the default with a delta
  const customWorkspace = makeTempWorkspace();
  writeExtendsBundle(customWorkspace);
  copyDefaultGraph(customWorkspace);
  // WHEN the agent performs the same schema read
  const customPayload = runServerTool('queryNeo4jGraph', { schema: true, workspaceRoot: customWorkspace }, {});
  // THEN the contract is present and the workspace bundle is active
  assert.equal(customPayload.schema.schemaKind, 'workspace');
  assertAuthoringContract(customPayload, 'workspace');
});

test('AT-ontology-authoring-02: the ontology-authoring skill is a model-invocable, correct procedure', () => {
  // GIVEN the skill ships in the argo package
  assert.ok(fs.existsSync(SKILL), 'argo/skills/ontology-authoring/SKILL.md must exist');
  const skill = fs.readFileSync(SKILL, 'utf8');
  const name = skill.match(/^name:\s*(.+)$/m);
  assert.ok(name, 'frontmatter must carry name');
  assert.equal(name[1].trim(), 'ontology-authoring', 'skill name must equal its folder');
  // THEN the model may load it on a matching trigger (not human-only)
  assert.doesNotMatch(skill, /disable-model-invocation:\s*true/, 'skill must stay model-invocable');

  // AND it starts from the same discovery path the agent already runs
  assert.match(skill, /queryNeo4jGraph/, 'skill must use the schema read for discovery');
  assert.match(skill, /ontologyAuthoring/, 'skill must reference the surfaced contract');
  assert.match(skill, /\.argo[\/\\]schema/, 'skill must name the workspace bundle dir');

  // AND it documents the two routes without over-forking the ontology
  assert.match(skill, /extends/, 'skill must document extends inheritance');
  assert.match(skill, /addElementTypes/, 'skill must document additive element types');
  assert.match(skill, /addRelationships/, 'skill must document additive relationship types');
  assert.match(skill, /overrideMatrix/, 'skill must document endpoint matrix overrides');
  assert.match(skill, /config-only|只需.*config|仅需.*config|only the config/i, 'skill must state that an extends bundle needs only the config');
  assert.match(skill, /actorElementType/, 'skill must state the standalone actor contract');
  assert.match(skill, /design[\/\\]KG[\/\\]SystemArchitecture\.json/, 'skill must state a custom schema authors its own graph');
  assert.match(skill, /ontology-axioms\.json/, 'skill must mention the optional axioms layer');

  // AND it carries the guardrails that make the change safe
  assert.match(skill, /MUST NOT[\s\S]*~[\/\\]\.argo[\/\\]schema/, 'skill must forbid editing the shared global bundle');
  assert.match(skill, /人类伙伴|人类确认|human partner/i, 'skill must require human confirmation');
  assert.match(skill, /Tier 3|结构性变更/, 'skill must classify the change');
  assert.match(skill, /validateSystemArchitecture/, 'skill must validate after the change');
  assert.match(skill, /argo-init/, 'skill must re-run argo-init after the change');
});

test('AT-ontology-authoring-03: the npm package ships the skill and every harness skill root receives it', () => {
  // GIVEN the published file set
  const pkg = JSON.parse(fs.readFileSync(PKG, 'utf8'));
  assert.ok(Array.isArray(pkg.files) && pkg.files.includes('argo/skills/ontology-authoring'),
    'package.json files must include argo/skills/ontology-authoring');

  // WHEN install-argo deploys skills to the harnesses
  const install = fs.readFileSync(INSTALL, 'utf8');
  for (const dest of ['$SkillsRoot\\ontology-authoring', '$CursorSkillsRoot\\ontology-authoring', '$OpenCodeSkillsRoot\\ontology-authoring']) {
    assert.ok(install.includes(dest), 'installer must deploy ontology-authoring to ' + dest);
  }
  const occurrences = install.split('ontology-authoring').length - 1;
  assert.ok(occurrences >= 6, 'installer must also cover dsh, openclaw, doubao/codex and the managed OpenCode layer');
  for (let i = 1; i <= 22; i++) {
    assert.ok(install.includes('[' + i + '/22]'), 'step marker [' + i + '/22] must exist');
  }
  assert.match(install, /\[16\/22\][^\n]*skills\\argo-init/, 'step 16 still deploys argo-init (dsh)');
  assert.match(install, /\[21\/22\][^\n]*skills\\argo-init/, 'step 21 still deploys argo-init (openclaw)');
});

test('AT-ontology-authoring-04: the always-loaded rules declare replaceability + the structural guardrail', () => {
  // GIVEN the always-loaded workflow rules
  const rules = fs.readFileSync(RULES, 'utf8').replace(/^\uFEFF/, '');
  const ontology = rules.match(/<Ontology>[\s\S]*?<\/Ontology>/);
  assert.ok(ontology, '<Ontology> section must exist');
  const block = ontology[0];
  // THEN it states the ontology can be replaced in the workspace
  assert.match(block, /\.argo[\/\\]schema/, 'must name the workspace bundle dir');
  assert.match(block, /ontology-authoring/, 'must point at the procedure skill');
  // AND it forbids touching the shared global bundle
  assert.match(block, /~[\/\\]\.argo[\/\\]schema/, 'must name the shared global bundle as off limits');
  // AND it requires human approval before a structural change
  assert.match(block, /human partner/i, 'must require human confirmation');
  assert.match(block, /Tier 3/, 'must classify the change');
  // AND it names the post-change validation
  assert.match(block, /validateSystemArchitecture/, 'must validate after the change');
  assert.match(block, /argo-init/, 'must re-run argo-init after the change');
});
