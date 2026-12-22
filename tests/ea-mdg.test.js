'use strict';

// GIVEN the workspace-resolved ontology and graph types
// WHEN ArchGraph generates the EA technology and projects the graph to QEA
// THEN the MDG declares every element/relationship type and QEA uses those same mappings.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');

const ROOT = path.resolve(__dirname, '..');
const { loadSchemaBundleAndOntology } = require(path.join(ROOT, 'argo/scripts/schema-bundle.js'));
const mdg = require(path.join(ROOT, 'argo/scripts/ea-mdg.js'));
const qea = require(path.join(ROOT, 'argo/scripts/ea-qea-sync-lib.js'));
const systemArchitectureMcp = require(path.join(ROOT, 'argo/scripts/systemarchitecture-mcp-server.js'));

test('GIVEN the resolved custom schema WHEN generating an EA technology THEN MDG declares all schema types', () => {
  const { bundle, ontology } = loadSchemaBundleAndOntology(ROOT);
  const technology = mdg.generateMdgTechnology(bundle, ontology);
  const mapping = mdg.buildEaTypeMapping(bundle, ontology);

  assert.match(technology, /^<\?xml version=/);
  assert.match(technology, /<MDG\.Technology version="1\.0">/);
  assert.match(mapping.technologyId, /^ArchGraph_archgraph_[0-9A-F]{8}$/, 'the technology id must expose the owning project as a readable prefix');
  assert.ok(mapping.namespacePrefix.startsWith('archgraph_'), 'the stereotype namespace must expose the owning project');
  assert.ok(mapping.elements['Business Actor'].stereotype.startsWith(`${mapping.namespacePrefix}_`), 'stereotype names must be isolated by namespace');
  assert.equal(mapping.elements['Business Actor'].legacyStereotype, 'BusinessActor', 'the legacy non-namespaced stereotype is kept for migration');
  assert.notEqual(mapping.diagramStereotype, 'SchemaView', 'diagram stereotype must be namespaced too');
  assert.match(mapping.diagramStereotype, /^.+_SchemaView$/);
  assert.ok(technology.includes(`<Documentation id="${mapping.technologyId}"`), 'MDG documentation must carry the project-readable technology id');
  assert.equal(mapping.elementToolbox, mapping.relationshipToolbox, 'elements and relationships should use one model toolbox page');
  assert.equal((technology.match(/notes="Generated ArchGraph toolbox"/g) || []).length, 1, 'the MDG should generate one combined toolbox page');
  assert.ok(technology.includes(`<Tag name="${mapping.profileName}::${mapping.elements.State.stereotype}(UML::${mapping.elements.State.baseType})"`), 'combined toolbox must include element tools');
  assert.ok(technology.includes(`<Tag name="${mapping.profileName}::${mapping.relationships.Transition.stereotype}(UML::${mapping.relationships.Transition.baseType})"`), 'combined toolbox must include relationship tools');
  const actorRules = technology.match(new RegExp(`<Stereotype name="${mapping.elements['Business Actor'].stereotype}"[^>]*>[\\s\\S]*?<\\/Stereotype>`))?.[0] || '';
  const qlConstraints = (sourceType, relationshipType) => {
    const source = mapping.elements[sourceType];
    const relationship = mapping.relationships[relationshipType];
    if (!source || !relationship) return [];
    const block = technology.match(new RegExp(`<Stereotype name="${source.stereotype}"[^>]*>[\\s\\S]*?<\\/Stereotype>`))?.[0] || '';
    const match = block.match(new RegExp(`<stereotypedrelationship stereotype="${mapping.profileName}::${relationship.stereotype}" constraint="([^"]*)"\\/>`));
    return match ? match[1].split(';') : [];
  };
  assert.ok(qlConstraints('Business Actor', 'Assignment').includes(`${mapping.profileName}::${mapping.elements['Business Role'].stereotype}`), 'EA rules must include schema-allowed Business Actor -> Assignment -> Business Role');
  assert.ok(!qlConstraints('Business Actor', 'Composition').includes(`${mapping.profileName}::${mapping.elements['Business Role'].stereotype}`), 'EA rules must omit schema-forbidden Business Actor -> Composition -> Business Role');
  assert.ok(qlConstraints('Business Object', 'Composition').includes(`${mapping.profileName}::${mapping.elements['Business Object'].stereotype}`), 'EA rules must include same-type Business Object -> Composition -> Business Object');
  assert.ok(qlConstraints('Business Object', 'Aggregation').includes(`${mapping.profileName}::${mapping.elements['Business Object'].stereotype}`), 'EA rules must include same-type Business Object -> Aggregation -> Business Object');
  const actorRelationshipStereotypes = [...actorRules.matchAll(/<stereotypedrelationship stereotype="([^"]+)"/g)].map((match) => match[1]);
  assert.equal(new Set(actorRelationshipStereotypes).size, actorRelationshipStereotypes.length, 'each source/relationship must emit one grouped constraint rule, not duplicate entries');
  for (const type of ontology.elementTypes) {
    const entry = mapping.elements[type];
    assert.ok(entry, `missing element mapping for ${type}`);
    assert.ok(technology.includes(`<Stereotype name="${entry.stereotype}"`), `MDG missing element stereotype ${entry.stereotype}`);
  }
  for (const type of ontology.relationshipTypes) {
    const entry = mapping.relationships[type];
    assert.ok(entry, `missing relationship mapping for ${type}`);
    assert.ok(technology.includes(`<Stereotype name="${entry.stereotype}"`), `MDG missing relationship stereotype ${entry.stereotype}`);
  }
});

test('GIVEN a workspace WHEN writing the MDG THEN the technology file is emitted at the requested project path', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ea-mdg-file-'));
  try {
    const workspace = path.join(dir, 'workspace');
    fs.mkdirSync(path.join(workspace, '.argo'), { recursive: true });
    fs.cpSync(path.join(ROOT, '.argo', 'schema'), path.join(workspace, '.argo', 'schema'), { recursive: true });
    const output = path.join(dir, 'project-technology.xml');
    const result = mdg.writeMdgTechnology(workspace, { out: output });
    assert.equal(result.technologyPath, output);
    assert.equal(result.installedPath, null);
    assert.equal(fs.readFileSync(output, 'utf8').startsWith('<?xml version='), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('GIVEN a schema bundle with no eaMapping switch WHEN writing the MDG THEN the technology is emitted by default', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ea-mdg-no-switch-'));
  try {
    const workspace = path.join(dir, 'workspace');
    fs.mkdirSync(path.join(workspace, '.argo', 'schema'), { recursive: true });
    fs.cpSync(path.join(ROOT, '.argo', 'schema'), path.join(workspace, '.argo', 'schema'), { recursive: true });
    const configPath = path.join(workspace, '.argo', 'schema', 'schema-bundle.config.json');
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    delete config.eaMapping;
    fs.writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8');
    const output = path.join(dir, 'project-technology.xml');
    const result = mdg.writeMdgTechnology(workspace, { out: output });
    assert.equal(result.technologyPath, output);
    assert.equal(fs.existsSync(output), true);
    assert.ok(result.mapping.technologyId);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('GIVEN the built-in default bundle WHEN writing the MDG THEN the technology is generated with no eaMapping switch', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ea-mdg-default-bundle-'));
  try {
    const output = path.join(dir, 'default-technology.xml');
    const result = mdg.writeMdgTechnology(dir, { out: output });
    assert.equal(fs.existsSync(output), true);
    assert.equal(result.mapping.language, 'ArchiMate 3.2');
    assert.ok(result.mapping.elements['Business Actor']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('GIVEN element and relationship types WHEN projecting a graph THEN QEA stereotypes match the generated MDG', () => {
  const { bundle, ontology } = loadSchemaBundleAndOntology(ROOT);
  const mapping = mdg.buildEaTypeMapping(bundle, ontology);
  const graph = {
    name: 'MDG projection fixture',
    elements: [
      { id: 'state-1', name: 'Ready', type: 'State' },
      { id: 'state-2', name: 'Done', type: 'Final State' },
    ],
    relationships: [
      { id: 'transition-1', name: 'complete', type: 'Transition', source_id: 'state-1', target_id: 'state-2' },
    ],
    views: [{ view_id: 'state-view', view_name: 'State Model', included_elements: ['state-1', 'state-2'], included_relationships: ['transition-1'] }],
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ea-mdg-projection-'));
  const qeaPath = path.join(dir, 'fixture.qea');
  fs.copyFileSync(path.join(ROOT, 'argo/defaults/EA-model-template.qea'), qeaPath);
  try {
    const first = qea.fullProjection(graph, qeaPath, { typeMapping: mapping });
    assert.equal(first.verification.consistent, true);
    const db = new DatabaseSync(qeaPath, { readOnly: true });
    const objects = db.prepare("SELECT Name, Stereotype FROM t_object WHERE Alias IN ('state-1','state-2') ORDER BY Alias").all();
    const connector = db.prepare('SELECT Stereotype FROM t_connector WHERE ea_guid=?').get(qea.deterministicGuid('rel:transition-1'));
    const diagram = db.prepare("SELECT Stereotype FROM t_diagram WHERE StyleEx LIKE '%schema_view_id=state-view%'").get();
    db.close();
    assert.deepEqual(objects.map((x) => x.Stereotype), [mapping.elements.State.stereotype, mapping.elements['Final State'].stereotype]);
    assert.equal(connector.Stereotype, mapping.relationships.Transition.stereotype);
    assert.equal(diagram.Stereotype, mapping.diagramStereotype);
    const repeat = qea.syncGraphToQea(graph, qeaPath, { typeMapping: mapping });
    assert.equal(repeat.stats.updated.elements, 0);
    assert.equal(repeat.stats.updated.relationships, 0);
    assert.equal(repeat.stats.updated.diagrams, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('GIVEN one QEA projection run WHEN MDG installation is requested THEN it installs the generated technology and projects with that same mapping', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ea-mdg-unified-projection-'));
  const workspace = path.join(dir, 'workspace');
  const qeaPath = path.join(workspace, 'fixture.qea');
  const graphPath = path.join(workspace, 'graph.json');
  const installDir = path.join(dir, 'EA', 'MDGTechnologies');
  fs.mkdirSync(path.join(workspace, '.argo'), { recursive: true });
  fs.cpSync(path.join(ROOT, '.argo', 'schema'), path.join(workspace, '.argo', 'schema'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'argo/defaults/EA-model-template.qea'), qeaPath);
  fs.writeFileSync(graphPath, JSON.stringify({
    name: 'Unified MDG projection fixture',
    elements: [
      { id: 'state-1', name: 'Ready', type: 'State' },
      { id: 'state-2', name: 'Done', type: 'Final State' },
    ],
    relationships: [{ id: 'transition-1', name: 'complete', type: 'Transition', source_id: 'state-1', target_id: 'state-2' }],
    views: [{ view_id: 'state-view', view_name: 'State Model', included_elements: ['state-1', 'state-2'], included_relationships: ['transition-1'] }],
  }), 'utf8');

  try {
    const result = spawnSync(process.execPath, [
      path.join(ROOT, 'argo/scripts/ea-qea-sync.js'), '--mode', 'sync', '--graph', graphPath, '--qea', qeaPath,
      '--mdg-install-dir', installDir, '--no-backup',
    ], { cwd: workspace, encoding: 'utf8', windowsHide: true });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const firstReport = JSON.parse(result.stdout);
    assert.equal(firstReport.mdg.technologyUpdated, true, 'first projection should generate the MDG technology');
    assert.equal(firstReport.mdg.installationUpdated, true, 'first projection should install the MDG technology');

    const mapping = mdg.buildEaTypeMapping(...Object.values(loadSchemaBundleAndOntology(workspace)));
    const projectMdg = path.join(workspace, '.argo', 'ea', `${mapping.technologyId}.xml`);
    const installedMdg = path.join(installDir, `${mapping.technologyId}.xml`);
    assert.equal(fs.readFileSync(installedMdg, 'utf8'), fs.readFileSync(projectMdg, 'utf8'));

    const db = new DatabaseSync(qeaPath, { readOnly: true });
    const objects = db.prepare("SELECT Name, Stereotype FROM t_object WHERE Alias IN ('state-1','state-2') ORDER BY Alias").all();
    const connector = db.prepare('SELECT Stereotype FROM t_connector WHERE ea_guid=?').get(qea.deterministicGuid('rel:transition-1'));
    db.close();
    assert.deepEqual(objects.map((x) => x.Stereotype), [mapping.elements.State.stereotype, mapping.elements['Final State'].stereotype]);
    assert.equal(connector.Stereotype, mapping.relationships.Transition.stereotype);

    const repeated = spawnSync(process.execPath, [
      path.join(ROOT, 'argo/scripts/ea-qea-sync.js'), '--mode', 'sync', '--graph', graphPath, '--qea', qeaPath,
      '--mdg-install-dir', installDir, '--no-backup',
    ], { cwd: workspace, encoding: 'utf8', windowsHide: true });
    assert.equal(repeated.status, 0, repeated.stderr || repeated.stdout);
    const repeatedMdg = JSON.parse(repeated.stdout).mdg;
    assert.equal(repeatedMdg.technologyUpdated, false, 'normal graph mutations should not regenerate an unchanged MDG');
    assert.equal(repeatedMdg.installationUpdated, false, 'normal graph mutations should not reinstall an unchanged MDG');

    fs.rmSync(installedMdg);
    const repaired = spawnSync(process.execPath, [
      path.join(ROOT, 'argo/scripts/ea-qea-sync.js'), '--mode', 'sync', '--graph', graphPath, '--qea', qeaPath,
      '--mdg-install-dir', installDir, '--no-backup',
    ], { cwd: workspace, encoding: 'utf8', windowsHide: true });
    assert.equal(repaired.status, 0, repaired.stderr || repaired.stdout);
    const repairedMdg = JSON.parse(repaired.stdout).mdg;
    assert.equal(repairedMdg.technologyUpdated, false, 'a missing installation should not require regenerating the project MDG');
    assert.equal(repairedMdg.installationUpdated, true, 'a missing installation should be repaired');

    const bundleConfigPath = path.join(workspace, '.argo', 'schema', 'schema-bundle.config.json');
    const bundleConfig = JSON.parse(fs.readFileSync(bundleConfigPath, 'utf8'));
    bundleConfig.language += ' Updated';
    fs.writeFileSync(bundleConfigPath, JSON.stringify(bundleConfig, null, 2), 'utf8');
    const changedSchema = spawnSync(process.execPath, [
      path.join(ROOT, 'argo/scripts/ea-qea-sync.js'), '--mode', 'sync', '--graph', graphPath, '--qea', qeaPath,
      '--mdg-install-dir', installDir, '--no-backup',
    ], { cwd: workspace, encoding: 'utf8', windowsHide: true });
    assert.equal(changedSchema.status, 0, changedSchema.stderr || changedSchema.stdout);
    const changedMdg = JSON.parse(changedSchema.stdout).mdg;
    assert.equal(changedMdg.technologyUpdated, true, 'a changed schema must regenerate the MDG');
    assert.equal(changedMdg.installationUpdated, true, 'a changed schema must update the installed MDG');
    assert.notEqual(changedMdg.technologyId, firstReport.mdg.technologyId, 'a changed ontology must not overwrite another registered ontology with the same bundle id');

    const dryRunInstallDir = path.join(dir, 'dry-run-install');
    const dryRun = spawnSync(process.execPath, [
      path.join(ROOT, 'argo/scripts/ea-qea-sync.js'), '--mode', 'sync', '--graph', graphPath, '--qea', qeaPath,
      '--mdg-install-dir', dryRunInstallDir, '--dry-run', '--no-backup',
    ], { cwd: workspace, encoding: 'utf8', windowsHide: true });
    assert.equal(dryRun.status, 0, dryRun.stderr || dryRun.stdout);
    assert.equal(fs.existsSync(dryRunInstallDir), false, 'dry-run must not install an MDG into an EA technology directory');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('GIVEN an EA-backed graph workspace WHEN an ARGO graph write projects to QEA THEN the result reports the matching installed MDG', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ea-mdg-mcp-projection-'));
  const previousAppData = process.env.APPDATA;
  const appData = path.join(dir, 'appdata');
  fs.mkdirSync(path.join(dir, '.argo'), { recursive: true });
  fs.cpSync(path.join(ROOT, '.argo', 'schema'), path.join(dir, '.argo', 'schema'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'argo/defaults/EA-model-template.qea'), path.join(dir, 'fixture.qea'));
  const graphPath = path.join(dir, 'graph.json');
  fs.writeFileSync(graphPath, JSON.stringify({
    name: 'MDG MCP projection fixture',
    description: 'Fixture graph for unified MDG installation and QEA projection.',
    elements: [
      { id: 'actor-1', name: 'Actor One', type: 'Business Actor', attributes: [], subdiagram_views: [], testcases: [] },
      { id: 'actor-2-base', name: 'Actor Two Base', type: 'Business Actor', attributes: [], subdiagram_views: [], testcases: [] },
    ],
    relationships: [{ id: 'rel-1', name: 'association', type: 'Association', source_id: 'actor-1', source_name: 'Actor One', target_id: 'actor-2-base', target_name: 'Actor Two Base', statement: 'Actor One --(Association)--> Actor Two Base', attributes: [] }],
    views: [{ view_id: 'sys', view_name: 'SystemArchitecture', included_elements: ['actor-1', 'actor-2-base'], included_relationships: ['rel-1'] }],
  }), 'utf8');

  try {
    process.env.APPDATA = appData;
    const result = await systemArchitectureMcp.callTool('applySystemArchitectureMutation', {
      workspaceRoot: dir,
      architecturePath: graphPath,
      mutations: [{ type: 'addElement', element: { id: 'actor-2', name: 'Actor Two', type: 'Business Actor' }, view_ids: ['sys'] }],
    });
    const payload = JSON.parse(result.content[0].text);
    assert.equal(payload.status, 'passed', JSON.stringify(payload));
    assert.equal(payload.qeaProjection.status, 'passed', JSON.stringify(payload.qeaProjection));
    assert.equal(payload.qeaProjection.mdg.language, 'Acme + UML 2 State Machine');
    if (process.platform === 'win32') {
      assert.ok(payload.qeaProjection.mdg.installedPath);
      assert.equal(fs.existsSync(payload.qeaProjection.mdg.installedPath), true);
      assert.equal(fs.readFileSync(payload.qeaProjection.mdg.installedPath, 'utf8'), fs.readFileSync(payload.qeaProjection.mdg.technologyPath, 'utf8'));
    } else {
      assert.equal(payload.qeaProjection.mdg.installedPath, null);
    }
  } finally {
    if (previousAppData === undefined) delete process.env.APPDATA;
    else process.env.APPDATA = previousAppData;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('GIVEN two projects WHEN each generates and installs an ArchGraph MDG THEN names carry the project, stereotype namespaces stay disjoint and both MDGs coexist while only old versions of the same project are replaced', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ea-mdg-cross-project-namespace-'));
  const installDir = path.join(dir, 'shared-EA', 'MDGTechnologies');
  const graph = {
    name: 'Shared ontology fixture',
    elements: [{ id: 'state-1', name: 'Ready', type: 'State' }, { id: 'state-2', name: 'Done', type: 'Final State' }],
    relationships: [{ id: 'transition-1', name: 'complete', type: 'Transition', source_id: 'state-1', target_id: 'state-2' }],
    views: [{ view_id: 'state-view', view_name: 'State Model', included_elements: ['state-1', 'state-2'], included_relationships: ['transition-1'] }],
  };
  function prepareWorkspace(name, bundleId) {
    const workspace = path.join(dir, name);
    fs.mkdirSync(path.join(workspace, '.argo'), { recursive: true });
    fs.cpSync(path.join(ROOT, '.argo', 'schema'), path.join(workspace, '.argo', 'schema'), { recursive: true });
    const configPath = path.join(workspace, '.argo', 'schema', 'schema-bundle.config.json');
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    config.id = bundleId;
    fs.writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8');
    fs.copyFileSync(path.join(ROOT, 'argo/defaults/EA-model-template.qea'), path.join(workspace, 'fixture.qea'));
    fs.writeFileSync(path.join(workspace, 'graph.json'), JSON.stringify(graph), 'utf8');
    return workspace;
  }
  function project(workspace) {
    return spawnSync(process.execPath, [
      path.join(ROOT, 'argo/scripts/ea-qea-sync.js'), '--mode', 'sync', '--graph', path.join(workspace, 'graph.json'),
      '--qea', path.join(workspace, 'fixture.qea'), '--mdg-install-dir', installDir, '--no-backup',
    ], { cwd: workspace, encoding: 'utf8', windowsHide: true });
  }

  try {
    fs.mkdirSync(installDir, { recursive: true });
    fs.writeFileSync(path.join(installDir, 'UnrelatedVendor.xml'), '<MDG.Technology version="1.0"><Documentation id="Vendor" name="Vendor" version="1"/></MDG.Technology>\n', 'utf8');
    const workspaceOne = prepareWorkspace('project-one', 'ontology-copy-one');
    const first = project(workspaceOne);
    assert.equal(first.status, 0, first.stderr || first.stdout);
    const firstMdg = JSON.parse(first.stdout).mdg;
    const second = project(prepareWorkspace('project-two', 'ontology-copy-two'));
    assert.equal(second.status, 0, second.stderr || second.stdout);
    const secondMdg = JSON.parse(second.stdout).mdg;

    assert.ok(firstMdg.technologyId.includes('ontologycopyone'), `first technology id must expose its project: ${firstMdg.technologyId}`);
    assert.ok(secondMdg.technologyId.includes('ontologycopytwo'), `second technology id must expose its project: ${secondMdg.technologyId}`);
    assert.notEqual(secondMdg.technologyId, firstMdg.technologyId, 'different projects must not hide behind the same opaque technology id');
    assert.equal(fs.existsSync(path.join(installDir, `${firstMdg.technologyId}.xml`)), true, 'another project\'s ArchGraph MDG must stay installed so both EA models can resolve their own stereotypes');
    assert.equal(fs.existsSync(path.join(installDir, `${secondMdg.technologyId}.xml`)), true, 'the current ArchGraph MDG must be installed');
    assert.equal(fs.existsSync(path.join(installDir, 'UnrelatedVendor.xml')), true, 'cleanup must only remove ArchGraph-generated MDGs');
    assert.equal(fs.readdirSync(installDir).filter((entry) => entry.toLowerCase().endsWith('.xml') && entry !== 'UnrelatedVendor.xml').length, 2, 'distinct projects\' ArchGraph MDG XMLs must coexist');

    const mappingOne = mdg.buildEaTypeMapping(...Object.values(loadSchemaBundleAndOntology(workspaceOne)));
    const mappingTwo = mdg.buildEaTypeMapping(...Object.values(loadSchemaBundleAndOntology(path.join(dir, 'project-two'))));
    assert.notEqual(mappingOne.namespacePrefix, mappingTwo.namespacePrefix, 'each project gets its own stereotype namespace');
    assert.notEqual(mappingOne.elements['State'].stereotype, mappingTwo.elements['State'].stereotype, 'element stereotype names must be isolated across projects');
    assert.notEqual(mappingOne.relationships.Transition.stereotype, mappingTwo.relationships.Transition.stereotype, 'relationship stereotype names must be isolated across projects');
    assert.ok(mappingOne.elements['State'].stereotype.startsWith(`${mappingOne.namespacePrefix}_`));

    const cfgPath = path.join(workspaceOne, '.argo', 'schema', 'schema-bundle.config.json');
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    cfg.language += ' v2';
    fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), 'utf8');
    const firstAgain = project(workspaceOne);
    assert.equal(firstAgain.status, 0, firstAgain.stderr || firstAgain.stdout);
    const firstAgainMdg = JSON.parse(firstAgain.stdout).mdg;
    assert.notEqual(firstAgainMdg.technologyId, firstMdg.technologyId, 'changing one project\'s ontology must produce a new MDG for that project');
    assert.equal(fs.existsSync(path.join(installDir, `${firstMdg.technologyId}.xml`)), false, 'only the older version of the same project\'s MDG must be removed');
    assert.equal(fs.existsSync(path.join(installDir, `${secondMdg.technologyId}.xml`)), true, 'the other project\'s MDG must remain installed');
    assert.equal(fs.existsSync(path.join(installDir, `${firstAgainMdg.technologyId}.xml`)), true, 'the updated project MDG must be installed');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('GIVEN a QEA holding legacy plain stereotypes WHEN syncing with the namespaced mapping THEN canonical and working-model stereotypes migrate and legacy names still resolve', () => {
  const { bundle, ontology } = loadSchemaBundleAndOntology(ROOT);
  const mapping = mdg.buildEaTypeMapping(bundle, ontology);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ea-mdg-legacy-migration-'));
  const qeaPath = path.join(dir, 'fixture.qea');
  fs.copyFileSync(path.join(ROOT, 'argo/defaults/EA-model-template.qea'), qeaPath);
  try {
    const db = DatabaseSync ? new DatabaseSync(qeaPath) : null;
    const rootId = Number(db.prepare("SELECT Package_ID FROM t_package WHERE Name='Model'").get().Package_ID);
    db.prepare("INSERT INTO t_object (Object_Type, Name, Alias, ea_guid, Package_ID, ParentID, Stereotype) VALUES ('Class','Legacy Draft A','','{legacy-draft-a}',?,0,'BusinessActor')").run(rootId);
    db.prepare("INSERT INTO t_object (Object_Type, Name, Alias, ea_guid, Package_ID, ParentID, Stereotype) VALUES ('Class','Legacy Draft B','','{legacy-draft-b}',?,0,'BusinessActor')").run(rootId);
    db.prepare("INSERT INTO t_object (Object_Type, Name, Alias, ea_guid, Package_ID, ParentID, Stereotype) VALUES ('Class','Legacy Draft C','','{legacy-draft-c}',?,0,'oldproj_ABCDEF_BusinessActor')").run(rootId);
    const ids = db.prepare("SELECT Object_ID FROM t_object WHERE ea_guid IN ('{legacy-draft-a}','{legacy-draft-b}','{legacy-draft-c}') ORDER BY ea_guid").all().map((row) => Number(row.Object_ID));
    db.prepare("INSERT INTO t_connector (Name, Direction, Notes, Connector_Type, Stereotype, Start_Object_ID, End_Object_ID, SourceIsAggregate, DestIsAggregate, ea_guid) VALUES ('legacy link','Source -> Destination','','Association','Association',?,?,0,0,'{legacy-link}')").run(ids[0], ids[1]);
    db.prepare("INSERT INTO t_connector (Name, Direction, Notes, Connector_Type, Stereotype, Start_Object_ID, End_Object_ID, SourceIsAggregate, DestIsAggregate, ea_guid) VALUES ('old namespaced link','Source -> Destination','','Association','oldproj_ABCDEF_Association',?,?,0,0,'{legacy-link-ns}')").run(ids[1], ids[2]);
    db.prepare("INSERT INTO t_diagram (Package_ID, Diagram_Type, Name, Notes, Stereotype, ea_guid) VALUES (?, 'Logical', 'Legacy View', '', 'SchemaView', '{legacy-view}')").run(rootId);
    db.close();

    const result = qea.syncGraphToQea({ name: 'empty', elements: [], relationships: [], views: [] }, qeaPath, { typeMapping: mapping });
    assert.equal(result.ok, true);
    const check = new DatabaseSync(qeaPath, { readOnly: true });
    const legacyObj = check.prepare("SELECT Stereotype FROM t_object WHERE ea_guid='{legacy-draft-a}'").get();
    const legacyObjNs = check.prepare("SELECT Stereotype FROM t_object WHERE ea_guid='{legacy-draft-c}'").get();
    const legacyConn = check.prepare("SELECT Stereotype FROM t_connector WHERE ea_guid='{legacy-link}'").get();
    const legacyConnNs = check.prepare("SELECT Stereotype FROM t_connector WHERE ea_guid='{legacy-link-ns}'").get();
    const legacyDiag = check.prepare("SELECT Stereotype FROM t_diagram WHERE ea_guid='{legacy-view}'").get();
    check.close();
    assert.equal(legacyObj.Stereotype, mapping.elements['Business Actor'].stereotype, 'working-model element stereotypes must migrate to the namespaced MDG stereotype');
    assert.equal(legacyObjNs.Stereotype, mapping.elements['Business Actor'].stereotype, 'old namespaced working-model stereotypes must migrate when the ontology namespace changes');
    assert.equal(legacyConn.Stereotype, mapping.relationships.Association.stereotype, 'working-model relationship stereotypes must migrate to the namespaced MDG stereotype');
    assert.equal(legacyConnNs.Stereotype, mapping.relationships.Association.stereotype, 'old namespaced working-model relationships must migrate when the ontology namespace changes');
    assert.equal(legacyDiag.Stereotype, mapping.diagramStereotype, 'working-model diagram stereotype must migrate to the namespaced MDG diagram stereotype');
    const sem = require(path.join(ROOT, 'argo/scripts/qea-semantic-mcp.js'));
    assert.equal(sem.canonicalType(mapping, 'elements', 'BusinessActor', 'Class'), 'Business Actor', 'legacy plain stereotypes must still resolve to their canonical type');
    assert.equal(sem.canonicalType(mapping, 'elements', 'oldproj_ABCDEF_BusinessActor', 'Class'), 'Business Actor', 'old namespaced stereotypes must still resolve to their canonical type');
    assert.equal(sem.canonicalType(mapping, 'relationships', 'Association', 'Association'), 'Association', 'legacy plain relationship stereotypes must still resolve to their canonical type');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('GIVEN the same ontology type identity WHEN only the endpoint matrix changes THEN the technology id stays stable but the MDG content regenerates', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ea-mdg-matrix-fingerprint-'));
  const workspace = path.join(dir, 'workspace');
  fs.mkdirSync(path.join(workspace, '.argo'), { recursive: true });
  fs.cpSync(path.join(ROOT, '.argo', 'schema'), path.join(workspace, '.argo', 'schema'), { recursive: true });
  const output = path.join(dir, 'mdg.xml');
  try {
    const first = mdg.writeMdgTechnology(workspace, { out: output });
    assert.equal(first.technologyUpdated, true);
    const firstContent = fs.readFileSync(output, 'utf8');
    const firstManifest = JSON.parse(fs.readFileSync(`${output}.manifest.json`, 'utf8'));
    const configPath = path.join(workspace, '.argo', 'schema', 'schema-bundle.config.json');
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    config.overrideMatrix = { Association: { BusinessActor: ['BusinessActor'] } };
    fs.writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8');
    const second = mdg.writeMdgTechnology(workspace, { out: output });
    assert.equal(second.mapping.technologyId, first.mapping.technologyId, 'a matrix-only change must not rename the project MDG');
    assert.equal(second.mapping.namespacePrefix, first.mapping.namespacePrefix, 'a matrix-only change must not rename the stereotype namespace');
    assert.equal(second.technologyUpdated, true, 'a matrix-only change must regenerate the MDG content');
    const secondContent = fs.readFileSync(output, 'utf8');
    const secondManifest = JSON.parse(fs.readFileSync(`${output}.manifest.json`, 'utf8'));
    assert.notEqual(secondContent, firstContent);
    assert.notEqual(secondManifest.generationFingerprint, firstManifest.generationFingerprint);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('GIVEN junction and composition types WHEN generating the MDG THEN junctions use EA Decision and composition carries EA ArchiMate semantics', () => {
  const { bundle, ontology } = loadSchemaBundleAndOntology(ROOT);
  const mapping = mdg.buildEaTypeMapping(bundle, ontology);
  const technology = mdg.generateMdgTechnology(bundle, ontology);
  assert.equal(mapping.elements['And Junction'].baseType, 'Decision');
  assert.equal(mapping.elements['Or Junction'].baseType, 'Decision');
  const andBlock = technology.match(new RegExp(`<Stereotype name="${mapping.elements['And Junction'].stereotype}"[^>]*>[\\s\\S]*?<\\/Stereotype>`))?.[0] || '';
  assert.match(andBlock, /<Apply type="Decision">/);
  assert.match(andBlock, /<Property name="_HideUmlLinks" value="True"\/>/);
  assert.ok(technology.includes(`<Tag name="${mapping.profileName}::${mapping.elements['And Junction'].stereotype}(UML::Decision)"`), 'junction toolbox entry must use UML::Decision');
  const compBlock = technology.match(new RegExp(`<Stereotype name="${mapping.relationships.Composition.stereotype}"[^>]*>[\\s\\S]*?<\\/Stereotype>`))?.[0] || '';
  assert.match(compBlock, /metatype="Composition"/);
  assert.match(compBlock, /<Property name="direction" value="Unspecified"\/>/);
  assert.match(compBlock, /<Property name="compositionKind" value="Composite at Source"\/>/);
  assert.match(compBlock, /<Property name="_HideUmlLinks" value="True"\/>/);
  const aggBlock = technology.match(new RegExp(`<Stereotype name="${mapping.relationships.Aggregation.stereotype}"[^>]*>[\\s\\S]*?<\\/Stereotype>`))?.[0] || '';
  assert.match(aggBlock, /metatype="Aggregation"/);
  assert.match(aggBlock, /<Property name="compositionKind" value="Aggregate at Source"\/>/);
});

test('GIVEN junction and composition types WHEN projecting to QEA THEN junctions use Decision and composition direction is Unspecified', () => {
  const { bundle, ontology } = loadSchemaBundleAndOntology(ROOT);
  const mapping = mdg.buildEaTypeMapping(bundle, ontology);
  const graph = {
    name: 'Junction projection fixture',
    elements: [
      { id: 'j1', name: 'And Node', type: 'And Junction' },
      { id: 'j2', name: 'Or Node', type: 'Or Junction' },
    ],
    relationships: [
      { id: 'r1', name: 'composition part', type: 'Composition', source_id: 'j1', target_id: 'j2' },
      { id: 'r2', name: 'serving link', type: 'Serving', source_id: 'j1', target_id: 'j2' },
      { id: 'r3', name: 'aggregation part', type: 'Aggregation', source_id: 'j1', target_id: 'j2' },
    ],
    views: [],
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ea-mdg-junction-'));
  const qeaPath = path.join(dir, 'fixture.qea');
  fs.copyFileSync(path.join(ROOT, 'argo/defaults/EA-model-template.qea'), qeaPath);
  try {
    qea.fullProjection(graph, qeaPath, { typeMapping: mapping });
    const db = new DatabaseSync(qeaPath, { readOnly: true });
    const objects = db.prepare("SELECT Alias, Object_Type, Stereotype FROM t_object WHERE Alias IN ('j1','j2') ORDER BY Alias").all();
    const comp = db.prepare('SELECT Stereotype, Connector_Type, Direction, SourceIsAggregate, DestIsAggregate FROM t_connector WHERE ea_guid=?').get(qea.deterministicGuid('rel:r1'));
    const serv = db.prepare('SELECT Direction, SourceIsAggregate FROM t_connector WHERE ea_guid=?').get(qea.deterministicGuid('rel:r2'));
    const agg = db.prepare('SELECT Stereotype, Connector_Type, Direction, SourceIsAggregate, DestIsAggregate FROM t_connector WHERE ea_guid=?').get(qea.deterministicGuid('rel:r3'));
    db.close();
    assert.deepEqual(objects.map(o => o.Object_Type), ['Decision', 'Decision']);
    assert.deepEqual(objects.map(o => o.Stereotype), [mapping.elements['And Junction'].stereotype, mapping.elements['Or Junction'].stereotype]);
    assert.equal(comp.Stereotype, mapping.relationships.Composition.stereotype);
    assert.equal(comp.Connector_Type, 'Association');
    assert.equal(comp.Direction, 'Unspecified');
    assert.equal(comp.SourceIsAggregate, 2);
    assert.equal(comp.DestIsAggregate, 0);
    assert.equal(serv.Direction, 'Source -> Destination');
    assert.equal(serv.SourceIsAggregate, 0);
    assert.equal(agg.Stereotype, mapping.relationships.Aggregation.stereotype);
    assert.equal(agg.Direction, 'Unspecified');
    assert.equal(agg.SourceIsAggregate, 1);
    assert.equal(agg.DestIsAggregate, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('GIVEN custom schema eaRelationshipSemantics WHEN generating MDG and projecting THEN custom containment maps to EA composition/aggregation semantics', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ea-mdg-custom-semantics-'));
  const workspace = path.join(dir, 'workspace');
  fs.mkdirSync(path.join(workspace, '.argo'), { recursive: true });
  fs.cpSync(path.join(ROOT, '.argo', 'schema'), path.join(workspace, '.argo', 'schema'), { recursive: true });
  try {
    const configPath = path.join(workspace, '.argo', 'schema', 'schema-bundle.config.json');
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    config.addRelationships = { ...(config.addRelationships || {}), Contains: 'Structural', PartOf: 'Structural' };
    config.eaRelationshipSemantics = {
      Contains: { aggregation: 'strong' },
      PartOf: { aggregation: 'weak' },
    };
    fs.writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8');
    const { bundle, ontology } = loadSchemaBundleAndOntology(workspace);
    const mapping = mdg.buildEaTypeMapping(bundle, ontology);
    assert.equal(mapping.relationships.Contains.sourceIsAggregate, 2);
    assert.equal(mapping.relationships.Contains.direction, 'Unspecified');
    assert.equal(mapping.relationships.PartOf.sourceIsAggregate, 1);
    assert.equal(mapping.relationships.PartOf.direction, 'Unspecified');
    const technology = mdg.generateMdgTechnology(bundle, ontology);
    const containsBlock = technology.match(new RegExp(`<Stereotype name="${mapping.relationships.Contains.stereotype}"[^>]*>[\\s\\S]*?<\\/Stereotype>`))?.[0] || '';
    assert.match(containsBlock, /<Property name="compositionKind" value="Composite at Source"\/>/);
    assert.match(containsBlock, /<Property name="direction" value="Unspecified"\/>/);
    const partOfBlock = technology.match(new RegExp(`<Stereotype name="${mapping.relationships.PartOf.stereotype}"[^>]*>[\\s\\S]*?<\\/Stereotype>`))?.[0] || '';
    assert.match(partOfBlock, /<Property name="compositionKind" value="Aggregate at Source"\/>/);
    const graph = {
      name: 'Custom UML containment fixture',
      elements: [
        { id: 's1', name: 'Whole State', type: 'State' },
        { id: 's2', name: 'Part State', type: 'State' },
      ],
      relationships: [
        { id: 'c1', name: 'contains', type: 'Contains', source_id: 's1', target_id: 's2' },
        { id: 'p1', name: 'part of', type: 'PartOf', source_id: 's1', target_id: 's2' },
      ],
      views: [],
    };
    const qeaPath = path.join(dir, 'fixture.qea');
    fs.copyFileSync(path.join(ROOT, 'argo/defaults/EA-model-template.qea'), qeaPath);
    qea.fullProjection(graph, qeaPath, { typeMapping: mapping });
    const db = new DatabaseSync(qeaPath, { readOnly: true });
    const containsConnector = db.prepare('SELECT Connector_Type, Stereotype, Direction, SourceIsAggregate, DestIsAggregate FROM t_connector WHERE ea_guid=?').get(qea.deterministicGuid('rel:c1'));
    const partOfConnector = db.prepare('SELECT Connector_Type, Stereotype, Direction, SourceIsAggregate, DestIsAggregate FROM t_connector WHERE ea_guid=?').get(qea.deterministicGuid('rel:p1'));
    db.close();
    assert.equal(containsConnector.Connector_Type, 'Association');
    assert.equal(containsConnector.Stereotype, mapping.relationships.Contains.stereotype);
    assert.equal(containsConnector.Direction, 'Unspecified');
    assert.equal(containsConnector.SourceIsAggregate, 2);
    assert.equal(containsConnector.DestIsAggregate, 0);
    assert.equal(partOfConnector.Stereotype, mapping.relationships.PartOf.stereotype);
    assert.equal(partOfConnector.Direction, 'Unspecified');
    assert.equal(partOfConnector.SourceIsAggregate, 1);
    assert.equal(partOfConnector.DestIsAggregate, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
