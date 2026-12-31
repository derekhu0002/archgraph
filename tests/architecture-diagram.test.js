'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync, existsSync } = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const README = readFileSync(path.join(ROOT, 'README.md'), 'utf8');
const CAPABILITIES_PAGE = readFileSync(path.join(ROOT, 'docs', 'capabilities.html'), 'utf8');
const SVG_PATH = path.join(ROOT, 'docs', 'diagrams', 'global-architecture.svg');
const CORE_MODEL_SVG_PATH = path.join(ROOT, 'docs', 'diagrams', 'core-model.svg');
const GENERATOR_PATH = path.join(ROOT, 'scripts', 'gen-diagrams.js');
const CAPABILITY_SVGS = ['ontology.svg', 'studio.svg', 'team-graph-elements-relations.svg', 'team-graph-ontology.svg', 'team-graph-view-composition.svg', 'team-graph-recall-sequence.svg', 'cap-memory-tiers.svg', 'cap-lean-reads.svg'];

test('architecture-diagram: Layered Viewpoint diagram embedded in the capabilities page', () => {
  // GIVEN the project documents its global architecture (detail now lives on the capabilities page)
  // WHEN a reader opens the capabilities page
  // THEN it embeds a Studio Layered Viewpoint diagram expressing the relationships among Human, Agent, ARGO MCP, graph, ArchiMate 3.2, EA and Neo4j
  assert.match(CAPABILITIES_PAGE, /diagrams\/global-architecture\.svg/, 'capabilities page should embed the architecture diagram');
  assert.ok(existsSync(SVG_PATH), 'the SVG diagram should exist');
  assert.ok(existsSync(GENERATOR_PATH), 'the reproducible diagram generator (editable source) should exist');

  const svg = readFileSync(SVG_PATH, 'utf8');
  for (const label of ['Human', 'Agent', 'ARGO MCP', 'graph', 'ArchiMate 3.2', 'EA', 'Neo4j']) {
    assert.ok(svg.includes(label), `diagram should mention "${label}"`);
  }
  assert.match(svg, /viewBox=/, 'the diagram should be a scalable SVG');
  assert.match(svg, /#222222/, 'the diagram should carry the Studio theme background');
});

test('core-model-diagram: unified-language model embedded under What is this?', () => {
  // GIVEN the project positions itself as a unified language for harness and product design
  // WHEN a reader opens the README What is this? section
  // THEN it embeds the core-model diagram with Harness Design, Target System Design, AgentHarness and Target Project
  assert.match(README, /docs\/diagrams\/core-model\.svg/, 'README should embed the core-model diagram');
  assert.ok(existsSync(CORE_MODEL_SVG_PATH), 'the core-model diagram should exist');

  const svg = readFileSync(CORE_MODEL_SVG_PATH, 'utf8');
  for (const label of ['Harness Design', 'Target System Design', 'AgentHarness', 'Target Project']) {
    assert.ok(svg.includes(label), `core model should mention "${label}"`);
  }
});

test('capability-diagrams: Studio capability illustrations exist for the homepage', () => {
  // GIVEN the homepage spotlights Studio, three-tier memory and lean reads
  // WHEN the capability illustrations are checked
  // THEN each is a self-contained Studio SVG produced by the generator
  for (const file of CAPABILITY_SVGS) {
    const filePath = path.join(ROOT, 'docs', 'diagrams', file);
    assert.ok(existsSync(filePath), `${file} should exist`);
    const svg = readFileSync(filePath, 'utf8');
    assert.doesNotMatch(svg, /[\u3400-\u9fff]/);
    assert.match(svg, /<pattern/);
    assert.match(svg, /viewBox=/, `${file} should be a scalable SVG`);
    assert.match(svg, /#222222/, `${file} should carry the Studio theme background`);
  }
});

test('GIVEN the Chinese website WHEN a reader opens a localized diagram THEN all diagram variants preserve the original geometry', () => {
  for (const file of [...CAPABILITY_SVGS, 'core-model.svg','global-architecture.svg']) {
    const read = (...parts) => readFileSync(path.join(ROOT, 'docs', 'diagrams', ...parts, file), 'utf8');
    const en = read();
    const zh = read('zh');
    assert.match(zh, /lang="zh-CN"/);
    assert.match(zh, /[\u3400-\u9fff]/);
    const geometry = svg => svg.match(/<(?:path|rect|circle|g|text) [^>]+>/g);
    assert.deepEqual(geometry(zh), geometry(en));
  }
});
