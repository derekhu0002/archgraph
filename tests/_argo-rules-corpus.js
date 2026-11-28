'use strict';

// Shared reader for the layered ARGO rules.
//
// The always-loaded rule file (argo/rules/archgraph.instructions.md) carries the
// DAILY-LOOP rules in full: startup gate, retrieval order, memory (recall,
// writes, task capture) and the change contract. Only special-scenario
// procedures live in an on-demand skill under argo/skills/<name>/SKILL.md.
//
// Tests that guard a procedure's TEXT read the corpus (rules + process skills)
// so a phrase can move between the resident file and a skills without silently
// deleting it. The resident/skill boundary itself is guarded by
// tests/argo-rules-layering.test.js.

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const RULES_PATH = path.join(ROOT, 'argo', 'rules', 'archgraph.instructions.md');
const SKILLS_DIR = path.join(ROOT, 'argo', 'skills');

const PROCESS_SKILLS = [
  'argo-graph-write',
  'argo-memory-ops',
  'argo-retrieval',
  'argo-delegation',
  'argo-federation',
];

const PROCESS_SKILL_FILES = PROCESS_SKILLS.map((name) => path.join(SKILLS_DIR, name, 'SKILL.md'));

function readRules() {
  return fs.readFileSync(RULES_PATH, 'utf8');
}

function readCorpus() {
  return [RULES_PATH, ...PROCESS_SKILL_FILES]
    .map((file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : ''))
    .join('\n\n');
}

module.exports = {
  ROOT,
  RULES_PATH,
  SKILLS_DIR,
  PROCESS_SKILLS,
  PROCESS_SKILL_FILES,
  readRules,
  readCorpus,
};
