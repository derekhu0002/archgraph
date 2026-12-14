#!/usr/bin/env node
'use strict';

// Generate an EA MDG Technology from the workspace-resolved ArchGraph schema.
// The same type mapping is consumed by ea-qea-sync-lib when projecting graph rows.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { loadSchemaBundleAndOntology } = require('./schema-bundle.js');
const qea = require('./ea-qea-sync-lib.js');

function xml(value) {
  return String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}
function alnum(value) { return String(value ?? '').replace(/[^A-Za-z0-9]/g, ''); }
function shortHash(value, length = 6) { return crypto.createHash('sha256').update(String(value)).digest('hex').slice(0, length).toUpperCase(); }

function buildEaTypeMapping(bundle, ontology) {
  if (!bundle || !ontology) throw new TypeError('bundle and ontology are required');
  const identity = String(bundle.config?.id || ontology.language || bundle.dir || 'ontology');
  const technologyId = `AG${shortHash(identity, 10)}`.slice(0, 12);
  const profileName = `AG${shortHash(identity, 8)}`;
  const used = new Set();
  const uniqueStereotype = (type) => {
    const base = alnum(type) || `Type${shortHash(type, 4)}`;
    if (!used.has(base.toLowerCase())) { used.add(base.toLowerCase()); return base; }
    const candidate = `${base}${shortHash(type, 4)}`;
    if (used.has(candidate.toLowerCase())) throw new Error(`EA stereotype name collision for schema type: ${type}`);
    used.add(candidate.toLowerCase());
    return candidate;
  };
  const elements = {};
  const relationships = {};
  for (const type of ontology.elementTypes || []) {
    const legacyName = qea.elementStereotype(type) || type;
    elements[type] = { baseType: qea.elementObjectType(type), stereotype: uniqueStereotype(legacyName), label: type };
  }
  for (const type of ontology.relationshipTypes || []) {
    const base = qea.relationshipMap(type);
    relationships[type] = { baseType: base.connectorType, directed: base.directed, stereotype: uniqueStereotype(qea.relStereotype(type) || type), label: type };
  }
  return {
    enabled: true,
    language: ontology.language || identity,
    technologyId,
    technologyName: `ArchGraph ${ontology.language || identity}`,
    profileName,
    version: '1.0',
    diagramType: 'Logical',
    diagramStereotype: 'SchemaView',
    elementToolbox: `${profileName}_Elements`,
    relationshipToolbox: `${profileName}_Relationships`,
    elements,
    relationships,
  };
}

function stereotypeXml(name, baseType, notes = '') {
  return `<Stereotype name="${xml(name)}" notes="${xml(notes)}" cx="0" cy="0" bgcolor="-1" fontcolor="-1" bordercolor="-1" borderwidth="-1" hideicon="0"><AppliesTo><Apply type="${xml(baseType)}"/></AppliesTo></Stereotype>`;
}
function toolboxTag(mapping, entry, baseType) {
  return `<Tag name="${xml(mapping.profileName)}::${xml(entry.stereotype)}(UML::${xml(baseType)})" type="" description="" unit="" values="" default="${xml(entry.label)}"/>`;
}
function profileSection(documentation, stereotypes) {
  return `<UMLProfile profiletype="uml2"><Documentation id="${xml(documentation.id)}" name="${xml(documentation.name)}" version="${xml(documentation.version)}" notes="${xml(documentation.notes)}"/><Content><Stereotypes>${stereotypes}</Stereotypes><TaggedValueTypes/><ViewDefinitions/><Metamodel/></Content></UMLProfile>`;
}

function generateMdgTechnology(bundle, ontology, typeMapping = buildEaTypeMapping(bundle, ontology)) {
  const elementStereotypes = Object.entries(typeMapping.elements).map(([type, entry]) => stereotypeXml(entry.stereotype, entry.baseType, `ArchGraph element type: ${type}`)).join('');
  const relationshipStereotypes = Object.entries(typeMapping.relationships).map(([type, entry]) => stereotypeXml(entry.stereotype, entry.baseType, `ArchGraph relationship type: ${type}`)).join('');
  const profileDoc = { id: typeMapping.profileName, name: typeMapping.profileName, version: typeMapping.version, notes: `Generated from ${typeMapping.language}` };
  const mainProfile = profileSection(profileDoc, elementStereotypes + relationshipStereotypes);
  const diagramProfile = profileSection(
    { ...profileDoc, name: `${typeMapping.profileName} Diagram` },
    `<Stereotype name="${typeMapping.diagramStereotype}" notes="ArchGraph view diagram"><AppliesTo><Apply type="Diagram_${typeMapping.diagramType}"><Property name="alias" value="${xml(typeMapping.diagramStereotype)}"/><Property name="diagramID" value="${xml(typeMapping.technologyId)}"/><Property name="toolbox" value="${xml(typeMapping.elementToolbox)}"/></Apply></AppliesTo></Stereotype>`,
  );
  const elementTags = Object.values(typeMapping.elements).map((entry) => toolboxTag(typeMapping, entry, entry.baseType)).join('');
  const relationshipTags = Object.values(typeMapping.relationships).map((entry) => toolboxTag(typeMapping, entry, entry.baseType)).join('');
  const toolboxProfile = (name, tags) => `<UMLProfile profiletype="uml2"><Documentation id="${xml(name)}" name="${xml(name)}" version="${xml(typeMapping.version)}" notes="Generated ArchGraph toolbox"/><Content><Stereotypes><Stereotype name="${xml(name)}" alias="${xml(name)}" notes="ArchGraph ontology types"><AppliesTo><Apply type="ToolboxPage"><Property name="isActive" value=""/></Apply></AppliesTo><TaggedValues>${tags}</TaggedValues></Stereotype></Stereotypes><TaggedValueTypes/><ViewDefinitions/><Metamodel/></Content></UMLProfile>`;
  const name = xml(typeMapping.technologyName);
  return `<?xml version="1.0" encoding="UTF-8"?>\n<MDG.Technology version="1.0"><Documentation id="${xml(typeMapping.technologyId)}" name="${name}" version="${xml(typeMapping.version)}" notes="Generated from workspace schema bundle ${xml(bundle.config?.id || '')}"/><UMLProfiles>${mainProfile}</UMLProfiles><DiagramProfile>${diagramProfile}</DiagramProfile><UIToolboxes>${toolboxProfile(typeMapping.elementToolbox, elementTags)}${toolboxProfile(typeMapping.relationshipToolbox, relationshipTags)}</UIToolboxes></MDG.Technology>\n`;
}

function writeMdgTechnology(workspaceRoot, options = {}) {
  const { bundle, ontology } = loadSchemaBundleAndOntology(workspaceRoot);
  const declaration = bundle.config?.eaMapping;
  if (!declaration || declaration.enabled !== true) {
    throw new Error('EA MDG generation is not enabled by this schema bundle (set eaMapping.enabled=true).');
  }
  const mapping = buildEaTypeMapping(bundle, ontology);
  const technology = generateMdgTechnology(bundle, ontology, mapping);
  const output = path.resolve(workspaceRoot, options.out || path.join('.argo', 'ea', `${mapping.technologyId}.xml`));
  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.writeFileSync(output, technology, 'utf8');
  let installed = null;
  if (options.installUser) {
    let installDir = options.installDirectory ? path.resolve(options.installDirectory) : null;
    if (!installDir) {
      if (process.platform !== 'win32') throw new Error('EA user MDG installation is supported on Windows only.');
      const appData = process.env.APPDATA;
      if (!appData) throw new Error('APPDATA is not set; cannot install the MDG for the current Windows user.');
      installDir = path.join(appData, 'Sparx Systems', 'EA', 'MDGTechnologies');
    }
    fs.mkdirSync(installDir, { recursive: true });
    installed = path.join(installDir, `${mapping.technologyId}.xml`);
    fs.copyFileSync(output, installed);
  }
  return { mapping, technologyPath: output, installedPath: installed, bytes: Buffer.byteLength(technology) };
}

function main(argv) {
  let workspaceRoot = process.cwd();
  let out = '';
  let installUser = false;
  let installDirectory = '';
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--workspace') workspaceRoot = path.resolve(argv[++i] || '.');
    else if (argv[i] === '--out') out = argv[++i] || '';
    else if (argv[i] === '--install-user') installUser = true;
    else if (argv[i] === '--install-dir') installDirectory = argv[++i] || '';
  }
  const result = writeMdgTechnology(workspaceRoot, { out, installUser: installUser || !!installDirectory, installDirectory });
  console.log(JSON.stringify({ status: 'passed', technologyPath: result.technologyPath, installedPath: result.installedPath, technologyId: result.mapping.technologyId, elements: Object.keys(result.mapping.elements).length, relationships: Object.keys(result.mapping.relationships).length, bytes: result.bytes }, null, 2));
}

if (require.main === module) {
  try { main(process.argv.slice(2)); }
  catch (error) { console.error(`ea-mdg failed: ${error.message}`); process.exitCode = 1; }
}

module.exports = { buildEaTypeMapping, generateMdgTechnology, writeMdgTechnology };
