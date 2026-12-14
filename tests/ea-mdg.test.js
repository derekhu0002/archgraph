'use strict';

// GIVEN the workspace-resolved ontology and graph types
// WHEN ArchGraph generates the EA technology and projects the graph to QEA
// THEN the MDG declares every element/relationship type and QEA uses those same mappings.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const ROOT = path.resolve(__dirname, '..');
const { loadSchemaBundleAndOntology } = require(path.join(ROOT, 'argo/scripts/schema-bundle.js'));
const mdg = require(path.join(ROOT, 'argo/scripts/ea-mdg.js'));
const qea = require(path.join(ROOT, 'argo/scripts/ea-qea-sync-lib.js'));

test('GIVEN the resolved custom schema WHEN generating an EA technology THEN MDG declares all schema types', () => {
  const { bundle, ontology } = loadSchemaBundleAndOntology(ROOT);
  const technology = mdg.generateMdgTechnology(bundle, ontology);
  const mapping = mdg.buildEaTypeMapping(bundle, ontology);

  assert.match(technology, /^<\?xml version=/);
  assert.match(technology, /<MDG\.Technology version="1\.0">/);
  assert.ok(mapping.technologyId.length <= 12);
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

test('GIVEN an opted-in workspace WHEN writing the MDG THEN the technology file is emitted at the requested project path', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ea-mdg-file-'));
  try {
    const output = path.join(dir, 'project-technology.xml');
    const result = mdg.writeMdgTechnology(ROOT, { out: output });
    assert.equal(result.technologyPath, output);
    assert.equal(result.installedPath, null);
    assert.equal(fs.readFileSync(output, 'utf8').startsWith('<?xml version='), true);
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
