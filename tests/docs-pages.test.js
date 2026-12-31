'use strict';

// Public-facing guide navigation and executable examples.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync, existsSync } = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const DOCS = path.join(ROOT, 'docs');

const PAGES = {
  'getting-started.html': 'Get started',
  'capabilities.html': 'Framework',
  'case-team-graph.html': 'Team Graph',
  'ontology.html': 'Ontology',
};

function read(name) {
  return readFileSync(path.join(DOCS, name), 'utf8');
}

function imgSrcs(html) {
  return [...html.matchAll(/<img\b[^>]*\bsrc="([^"]+)"/g)].map(m => m[1]);
}

function internalLinks(html) {
  return [...html.matchAll(/<a\b[^>]*\bhref="([^"]+)"/g)]
    .map(m => m[1])
    .filter(h => !/^(https?:|mailto:|#)/.test(h));
}

test('GIVEN the main site WHEN a reader opens a guide THEN navigation, assets and local anchors work from every page', () => {
  const pages = [...Object.keys(PAGES), 'studio.html'];
  for (const file of pages) {
    const html = read(file);
    assert.match(html, /<html lang="en" data-theme="light">/, file);
    assert.match(html, /<link rel="stylesheet" href="site\.css"/, file);
    assert.match(html, /<a class="brand" href="\.\.\/index\.html">(?:<svg.*?<\/svg>)?ArchGraph<\/a>/, file);
    assert.match(html, /<script src="site\.js"/, file);
    assert.match(html, /id="theme-toggle"/, file);
    assert.doesNotMatch(html, /[\u4e00-\u9fff]|community|graph[ -]mcp|graph[ -]store|federation|graph-wiki/i, file);
    for (const destination of ['getting-started.html','studio.html','ontology.html','capabilities.html']) {
      assert.ok(html.includes('href="'+destination+'"'), file+' → '+destination);
    }
    assert.match(html, /aria-current="page"/, file);
    assert.equal(html.match(/<h1\b/g)?.length, 1, file);
    for (const href of [...html.matchAll(/href="([^"]+)"/g)].map(m => m[1])) {
      if (/^(?:https?:|mailto:)/.test(href)) continue;
      const [target, anchor] = href.split('#');
      assert.ok(existsSync(path.resolve(DOCS, target || file)), file + ' → ' + href);
      if (anchor) assert.ok(read(target || file).includes('id="' + anchor + '"'), file + ' → ' + href);
    }
  }
});

test('GIVEN a project with a QEA WHEN following the quick start THEN the Studio launch and runtime requirements are documented', () => {
  const html = read('getting-started.html');
  assert.match(html, /Node\.js 24\.10/);
  assert.match(html, /archgraph-argo modeler --choose/);
  assert.match(html, /ArchGraph Studio/);
  assert.match(read('capabilities.html'), /getting-started\.html#studio/);
});

test('AT docs-pages: every detail page exists, is in English, and shares the docs shell', () => {
  // GIVEN the homepage/README link these detail pages
  // WHEN each is opened
  // THEN it exists, declares English, and loads the shared docs/site.css
  for (const [file, label] of Object.entries(PAGES)) {
    const p = path.join(DOCS, file);
    assert.ok(existsSync(p), `${file} must exist`);
    const html = read(file);
    assert.match(html, /<html[^>]*lang="en"/, `${file} must declare lang="en"`);
    assert.match(html, new RegExp(label), `${file} should present the ${label} label`);
    assert.match(html, /href="site\.css"/, `${file} must link the shared docs/site.css`);
  }
  assert.ok(existsSync(path.join(DOCS, 'site.css')), 'docs/site.css must exist');
});

test('AT docs-pages: every internal link and image resolves to a real file', () => {
  // GIVEN the detail pages navigate to each other and embed diagrams
  // WHEN each link/img is resolved relative to docs/
  // THEN it exists (no dead "read more")
  for (const file of Object.keys(PAGES)) {
    const html = read(file);
    for (const href of internalLinks(html)) {
      const resolved = path.resolve(DOCS, href.split('#')[0]);
      assert.ok(existsSync(resolved), `${file}: link "${href}" must resolve (expected ${resolved})`);
    }
    for (const src of imgSrcs(html)) {
      const resolved = path.resolve(DOCS, src);
      assert.ok(existsSync(resolved), `${file}: image "${src}" must exist (expected ${resolved})`);
    }
  }
});

test('AT docs-pages: getting-started covers the real install/config/init surface', () => {
  // GIVEN the onboarding page must be actionable
  // WHEN a reader follows it
  // THEN it names the install commands, the init call, and the concrete .env keys
  const html = read('getting-started.html');
  for (const token of [
    'npm install -g archgraph-argo',
    'argo-deploy',
    'argo-init',
    'Neo4j',
    'embedding',
    'ARGO_NEO4J_DATABASE_URL',
    'ARGO_EMBEDDING_MODEL',
    'ARGO_EMBEDDING_PROFILE',
    'QWEN_KEY',
  ]) {
    assert.match(html, new RegExp(token.replace(/\./g, '\\.')), `getting-started should mention ${token}`);
  }
});

test('AT docs-pages: capabilities page carries the moved capability set and its diagrams', () => {
  // GIVEN the homepage capability cards moved here
  // WHEN a visitor reads the capabilities page
  // THEN the key capabilities and their illustrations are present
  const html = read('capabilities.html');
  for (const token of [
    'matchedSnippet',
    'validateSystemArchitecture',
    'GIVEN-WHEN-THEN',
    'Graph RAG',
    'Enterprise Architect',
    'ARGO_EMBEDDING_PROFILE',
  ]) {
    assert.match(html, new RegExp(token.replace(/\./g, '\\.')), `capabilities should mention ${token}`);
  }
  for (const img of ['cap-memory-tiers.svg', 'cap-lean-reads.svg', 'global-architecture.svg']) {
    assert.match(html, new RegExp('diagrams/' + img.replace('.', '\\.')), `capabilities should embed ${img}`);
  }
});

test('AT docs-pages: capabilities#compare is the canonical, honest comparison (no straw man, cost disclosed)', () => {
  // GIVEN the homepage and README tease the comparison instead of triplicating it
  // WHEN a reader opens the canonical comparison
  // THEN it names real alternatives that DO allow extension, states the REAL differentiator
  //      (a first-class validated runtime-resolved schema bundle behind one MCP interface),
  //      and discloses what ArchGraph itself costs; it must NOT use the locked-ontology straw man
  const html = read('capabilities.html');
  const section = html.slice(html.indexOf('id="compare"'), html.indexOf('id="ontology"'));
  assert.ok(section, 'capabilities page should expose the #compare section');
  // real differentiator, not "custom vs locked"
  assert.match(section, /schema bundle/i, 'must name the schema bundle');
  assert.match(section, /at runtime/i, 'must state the bundle is runtime-resolved');
  assert.match(section, /first-class/i, 'must state the ontology is first-class');
  assert.match(section, /MCP/, 'must tie it to the single MCP interface');
  // honest alternatives: real tools that DO allow extending the model
  for (const tool of ['Protégé', 'Neo4j', 'TerminusDB', 'Archi']) {
    assert.match(section, new RegExp(tool), `must name ${tool} as an alternative that allows extension`);
  }
  // row-2 precision: the vector-store shortfall is SEMANTIC/TYPED dedup, not dedup at large
  assert.match(section, /(?:semantic|typed) deduplication/i, 'vector shortfall must be semantic/typed dedup');
  // honest cost, inside the comparison itself: Neo4j + embedding + argo-deploy + .env + restart
  for (const token of ['Neo4j', 'embedding', 'argo-deploy', '\\.env', 'restart']) {
    assert.match(section, new RegExp(token), `cost disclosure must mention ${token}`);
  }
  // no straw man
  assert.doesNotMatch(section, /locked to one ontology/i, 'must not use the locked-ontology straw man');
  assert.doesNotMatch(section, /cannot model your domain/i, 'must not claim other tools cannot model your domain');
});

test('AT docs-pages: case page is a runnable custom-ontology walkthrough', () => {
  // GIVEN the human asked for a step-by-step "define an ontology, build the graph" case
  // WHEN a reader follows the case page
  // THEN it starts from a real schema bundle, authors the mandatory graph, and builds it via MCP
  const html = read('case-team-graph.html');
  for (const token of [
    'schema-bundle.rules.json',
    'Agent Node',
    'actorElementType',
    'applySystemArchitectureMutation',
    'NO_DEFAULT_GRAPH',
    'design/KG/SystemArchitecture.json',
  ]) {
    assert.match(html, new RegExp(token.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')), `case page should mention ${token}`);
  }
  for (const img of ['team-graph-ontology.svg', 'team-graph-elements-relations.svg', 'team-graph-view-composition.svg', 'team-graph-recall-sequence.svg']) {
    assert.match(html, new RegExp('diagrams/' + img.replace('.', '\\.')), `case page should embed ${img}`);
  }
});

test('AT docs-pages: no detail page surfaces the internal placeholder bundle name', () => {
  // GIVEN "Acme" is an internal placeholder, not public copy
  // WHEN the detail pages are read
  // THEN none exposes it
  for (const file of Object.keys(PAGES)) {
    assert.doesNotMatch(read(file), /Acme/, `${file} must not surface the placeholder bundle name`);
  }
});

test('AT docs-pages: case page teaches a different domain (edit schema enums) and excludes temp on copy', () => {
  // GIVEN a newcomer wants to author a domain that is NOT Team Graph
  // WHEN they follow the case page
  // THEN it points at the two $defs enum arrays to edit, frames the two start
  //      routes, copies only the schema dir (not .argo/temp/), and phrases the
  //      MCP payloads as instructions to the agent
  const html = read('case-team-graph.html');
  assert.match(html, /archimateElementType/, 'must name the element enum key to edit');
  assert.match(html, /archimateRelationshipType/, 'must name the relationship enum key to edit');
  assert.match(html, /schema-bundle\.config\.json/, 'must show the extends route');
  assert.match(html, /extends/, 'must frame the two start routes');
  assert.match(html, /custom-schema\/team-graph\/\.argo\/schema/, 'copy step must point at the schema dir directly');
  assert.doesNotMatch(html, /cp -r custom-schema\/team-graph\/\.argo(?![\/\w])/, 'copy must not take the whole .argo (temp/ included)');
  assert.match(html, /ask (?:your|the) agent/i, 'MCP recipes must be phrased as instructions to the agent');
  // precision: the only STRUCTURAL difference is the two enum arrays; title/description are cosmetic
  assert.match(html, /only structural (?:changes|differences)/i, 'must call the two enum arrays the only structural difference');
  assert.match(html, /cosmetic/i, 'must mark title/description as cosmetic (non-structural), not structural');
});

test('AT docs-pages: custom-schema README copies only the schema bundle and states fail-closed authoring', () => {
  // GIVEN custom-schema/team-graph/ is the runnable example a reader copies into their repo
  // WHEN they follow its "use it in your repository" step
  // THEN it copies .argo/schema only (never the whole .argo with temp/), and it
  //      states the custom-schema fail-closed rule so the graph is authored first
  const readme = readFileSync(path.join(ROOT, 'custom-schema', 'team-graph', 'README.md'), 'utf8');
  assert.match(readme, /cp -r custom-schema\/team-graph\/\.argo\/schema/, 'must copy only the schema dir');
  assert.doesNotMatch(readme, /cp -r custom-schema\/team-graph\/\.argo(?![\/\w])/, 'must not copy the whole .argo (temp/ included)');
  assert.match(readme, /NO_DEFAULT_GRAPH/, 'must state the fail-closed custom-schema behavior');
});

test('GIVEN a custom vocabulary WHEN reading the ontology guide THEN the extension and standalone routes are actionable', () => {
  const page = read('ontology.html');
  for (const name of ['.argo/schema','schema-bundle.config.json','schema-bundle.rules.json','SystemArchitecture.schema.json',
    'actorElementType','relationshipTargetMatrix','NO_DEFAULT_GRAPH','queryNeo4jGraph','validateSystemArchitecture','case-team-graph.html']) {
    assert.ok(page.includes(name), name);
  }
  const config = JSON.parse(page.match(/<pre id="extension"><code>([^<]+)<\/code>/)[1]);
  assert.equal(config.extends, 'default');
  assert.ok(Object.keys(config.addElementTypes).length);
  for (const rel of Object.keys(config.addRelationships)) assert.ok(config.overrideMatrix[rel]);
  const fs = require('node:fs');
  const {loadSchemaBundleAndOntology} = require('../argo/scripts/schema-bundle.js');
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'docs-ontology-'));
  try {
    fs.writeFileSync(path.join(dir, 'schema-bundle.config.json'), JSON.stringify(config));
    const {ontology} = loadSchemaBundleAndOntology(dir, {schemaDir:dir});
    assert.equal(ontology.bundleValidation.status, 'passed');
    const actor = {type:'Business Actor', name:'Reviewer'};
    const policy = {type:'Review Policy', name:'Order policy'};
    const rel = {type:'Approves', id:'approval'};
    assert.deepEqual(ontology.validateRelationshipEndpointTypes(rel, actor, policy), []);
    assert.ok(ontology.validateRelationshipEndpointTypes(rel, policy, actor).length);
  } finally {
    fs.rmSync(dir, {recursive:true, force:true});
  }
});

test('GIVEN the Team Graph starter WHEN an agent follows the example THEN the same batch adds one service and a valid incoming dependency', () => {
  const page = read('case-team-graph.html');
  const {mutations} = JSON.parse(page.match(/<pre id="batch"><code>([^<]+)<\/code>/)[1].replaceAll('&gt;', '>'));
  const [node, edge] = mutations;
  assert.equal(node.type, 'addElement');
  assert.equal(edge.type, 'addRelationship');
  assert.equal(node.element.type, 'Service Node');
  assert.equal(edge.relationship.source_id, 'svc-b');
  assert.equal(edge.relationship.target_id, node.element.id);
  assert.deepEqual(node.view_ids, ['view-root']);
  assert.deepEqual(edge.view_ids, node.view_ids);
  const rules = JSON.parse(readFileSync(path.join(ROOT, 'custom-schema/team-graph/.argo/schema/schema-bundle.rules.json'), 'utf8'));
  assert.ok(rules.relationshipTargetMatrix[edge.relationship.type]['Service Node'].includes(node.element.type));
});

test('GIVEN a diagram WHEN navigating the Studio guide THEN shortcuts and the retry test are discoverable', () => {
  const guide = read('studio.html');
  for (const term of ['Alt+G', 'Ctrl+U', 'Ctrl+Shift+I', 'K-17', 'O-42', 'Independent verification']) {
    assert.ok(guide.toLowerCase().includes(term.toLowerCase()), term);
  }
});

test('GIVEN a first-time Studio user WHEN following the manual THEN each task has steps, an illustration and a working topic link', () => {
  const html = read('studio.html');
  for (const id of ['open','windows','browser','toolbox','diagram','connector','layout','routing','search','properties','history','audit']) {
    const lesson = html.split('<section id="' + id + '">')[1]?.split('</section>')[0];
    assert.ok(lesson && lesson.includes('<ol>') && lesson.includes('<figcaption>'), id);
    assert.ok(html.includes('href="#' + id + '"'), id);
    const image = 'studio-images/' + id + '.png';
    assert.ok(lesson.includes(image), id);
    const png = readFileSync(path.join(DOCS,image));
    assert.equal(png.toString('ascii',1,4), 'PNG');
    assert.ok(png.readUInt32BE(16) >= 200, id);
  }
  assert.match(html, /type="search"/);
  assert.match(html, /Ctrl\+Shift\+A/);
  assert.match(html, /SELECT .*FROM t_object/i);
});

test('GIVEN a workspace map WHEN choosing a numbered region THEN every link opens a corresponding lesson', () => {
  const guide = read('studio.html');
  const pins = [...guide.matchAll(/class="pin" href="#([\w-]+)"/g)];
  assert.ok(pins.length >= 6);
  for (const [, id] of pins) assert.ok(guide.includes('id="' + id + '"'), id);
});

test('GIVEN a small screen WHEN reading a Studio lesson THEN its original screenshot can be opened', () => {
  const shots = [...read('studio.html').matchAll(/<figure class="shot">\s*<img src="([^"]+)"/g)];
  assert.ok(shots.length >= 20);
  for (const [, image] of shots) assert.ok(existsSync(path.join(DOCS, image)), image);
  assert.match(read('site.js'), /[.]shot img/);
});
