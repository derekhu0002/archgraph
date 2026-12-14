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
function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stableValue(value[key])]));
  return value;
}
function stableJson(value) { return JSON.stringify(stableValue(value)); }
function sha256(value) { return crypto.createHash('sha256').update(value).digest('hex'); }

function ontologyFingerprint(bundle, ontology) {
  const payload = {
    language: ontology.language || '',
    elementTypes: [...(ontology.elementTypes || [])].sort(),
    relationshipTypes: [...(ontology.relationshipTypes || [])].sort(),
    eaMapping: { enabled: true },
  };
  if (bundle.config?.eaRelationshipSemantics && Object.keys(bundle.config.eaRelationshipSemantics).length > 0) {
    payload.eaRelationshipSemantics = bundle.config.eaRelationshipSemantics;
  }
  return sha256(stableJson(payload));
}

function generationFingerprint(bundle, ontology, fingerprint = ontologyFingerprint(bundle, ontology)) {
  const generatorSources = Buffer.concat([
    fs.readFileSync(__filename),
    fs.readFileSync(path.join(__dirname, 'ea-qea-sync-lib.js')),
  ]);
  return sha256(stableJson({ ontologyFingerprint: fingerprint, generatorSourceHash: sha256(generatorSources) }));
}

function resolveUserInstallDirectory(options = {}) {
  if (options.installDirectory) return path.resolve(options.installDirectory);
  if (process.platform !== 'win32') throw new Error('EA user MDG installation is supported on Windows only.');
  const appData = process.env.APPDATA;
  if (!appData) throw new Error('APPDATA is not set; cannot install the MDG for the current Windows user.');
  return path.join(appData, 'Sparx Systems', 'EA', 'MDGTechnologies');
}

function readIdentityRegistry(registryPath) {
  if (!fs.existsSync(registryPath)) return { version: 1, ontologies: {} };
  const registry = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
  if (registry.version !== 1 || !registry.ontologies || typeof registry.ontologies !== 'object') {
    throw new Error(`Invalid ArchGraph MDG identity registry: ${registryPath}`);
  }
  return registry;
}

function withRegistryLock(registryPath, callback) {
  fs.mkdirSync(path.dirname(registryPath), { recursive: true });
  const lockPath = `${registryPath}.lock`;
  const waitCell = new Int32Array(new SharedArrayBuffer(4));
  const deadline = Date.now() + 10000;
  let lockFd;
  while (lockFd === undefined) {
    try {
      lockFd = fs.openSync(lockPath, 'wx');
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      try {
        if (Date.now() - fs.statSync(lockPath).mtimeMs > 60000) fs.unlinkSync(lockPath);
      } catch { /* a concurrent process may already have released the stale lock */ }
      if (Date.now() >= deadline) throw new Error(`Timed out waiting for MDG registry lock: ${lockPath}`);
      Atomics.wait(waitCell, 0, 0, 25);
    }
  }
  try { return callback(); }
  finally {
    fs.closeSync(lockFd);
    try { fs.unlinkSync(lockPath); } catch { /* best-effort lock cleanup */ }
  }
}

function resolveSharedMapping(bundle, ontology, registryPath, fingerprint, persistRegistry) {
  const defaultMapping = buildEaTypeMapping(bundle, ontology);
  if (fs.existsSync(registryPath)) {
    const existingIdentity = readIdentityRegistry(registryPath).ontologies[fingerprint];
    if (existingIdentity) return { mapping: buildEaTypeMapping(bundle, ontology, existingIdentity), registryCreated: false };
  }
  if (!persistRegistry) {
    return { mapping: defaultMapping, registryCreated: false };
  }
  return withRegistryLock(registryPath, () => {
    const registry = readIdentityRegistry(registryPath);
    let identity = registry.ontologies[fingerprint];
    let created = false;
    if (!identity) {
      const usedTechnologyIds = new Set(Object.entries(registry.ontologies)
        .filter(([knownFingerprint]) => knownFingerprint !== fingerprint)
        .map(([, knownIdentity]) => knownIdentity.technologyId));
      let technologyId = defaultMapping.technologyId;
      let profileName = defaultMapping.profileName;
      if (usedTechnologyIds.has(technologyId)) {
        let collisionSalt = 0;
        do {
          const suffix = collisionSalt === 0 ? fingerprint : `${fingerprint}:${collisionSalt}`;
          technologyId = `AG${shortHash(suffix, 10)}`.slice(0, 12);
          profileName = `AG${shortHash(`${suffix}:profile`, 8)}`;
          collisionSalt += 1;
        } while (usedTechnologyIds.has(technologyId));
      }
      identity = { technologyId, profileName };
      if (persistRegistry) {
        registry.ontologies[fingerprint] = identity;
        const tempPath = `${registryPath}.${process.pid}.${Date.now()}.tmp`;
        fs.writeFileSync(tempPath, `${JSON.stringify(registry, null, 2)}\n`, 'utf8');
        fs.renameSync(tempPath, registryPath);
        created = true;
      }
    }
    return {
      mapping: buildEaTypeMapping(bundle, ontology, identity),
      registryCreated: created,
    };
  });
}

function buildEaTypeMapping(bundle, ontology, sharedIdentity = null) {
  if (!bundle || !ontology) throw new TypeError('bundle and ontology are required');
  const identity = String(bundle.config?.id || ontology.language || bundle.dir || 'ontology');
  const technologyId = sharedIdentity?.technologyId || `AG${shortHash(identity, 10)}`.slice(0, 12);
  const profileName = sharedIdentity?.profileName || `AG${shortHash(identity, 8)}`;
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
  for (const type of [...(ontology.elementTypes || [])].sort()) {
    const legacyName = qea.elementStereotype(type) || type;
    elements[type] = { baseType: qea.elementObjectType(type), stereotype: uniqueStereotype(legacyName), label: type };
  }
  for (const type of [...(ontology.relationshipTypes || [])].sort()) {
    const base = qea.relationshipMap(type, bundle.config?.eaRelationshipSemantics);
    relationships[type] = { baseType: base.connectorType, directed: base.directed, direction: base.direction, sourceIsAggregate: base.sourceIsAggregate || 0, stereotype: uniqueStereotype(qea.relStereotype(type) || type), label: type };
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
    elementToolbox: `${profileName}_Model`,
    relationshipToolbox: `${profileName}_Model`,
    elements,
    relationships,
  };
}

function buildEaStereotypedRelationshipRules(typeMapping, ontology) {
  const validateEndpoints = ontology?.validateRelationshipEndpointTypes;
  if (typeof validateEndpoints !== 'function') return {};
  const rulesBySource = {};
  for (const [sourceType, source] of Object.entries(typeMapping.elements)) {
    const rules = [];
    for (const [relationshipType, relationship] of Object.entries(typeMapping.relationships)) {
      const constraints = [];
      for (const [targetType, target] of Object.entries(typeMapping.elements)) {
        const errors = validateEndpoints(
          { id: 'ea-mdg-relationship', type: relationshipType },
          { id: 'ea-mdg-source', name: sourceType, type: sourceType },
          { id: 'ea-mdg-target', name: targetType, type: targetType },
        );
        if (!errors.length) {
          constraints.push(`${typeMapping.profileName}::${target.stereotype}`);
        }
      }
      if (constraints.length > 0) {
        rules.push(`<stereotypedrelationship stereotype="${xml(typeMapping.profileName)}::${xml(relationship.stereotype)}" constraint="${xml(constraints.join(';'))}"/>`);
      }
    }
    rulesBySource[sourceType] = rules;
  }
  return rulesBySource;
}

function eaApplyMetadata(kind, type, eaRelationshipSemantics = null) {
  const key = alnum(type).toLowerCase();
  if (kind === 'element') {
    return { metatype: alnum(type), properties: { _HideUmlLinks: 'True' } };
  }
  const properties = { _HideUmlLinks: 'True' };
  const aggregation = qea.resolveRelationshipSemantics(type, eaRelationshipSemantics);
  if (aggregation === 'strong') {
    properties.direction = 'Unspecified';
    properties.compositionKind = 'Composite at Source';
  } else if (aggregation === 'weak') {
    properties.direction = 'Unspecified';
    properties.compositionKind = 'Aggregate at Source';
  } else if (key === 'association') {
    properties.direction = 'Unspecified';
  } else if (key === 'assignment' || key === 'serving' || key === 'access') {
    properties.direction = 'Source -> Destination';
  }
  return { metatype: alnum(type), properties };
}
function stereotypeXml(name, baseType, notes = '', relationshipRules = [], applyMetadata = {}) {
  const rules = relationshipRules.length ? `<stereotypedrelationships>${relationshipRules.join('')}</stereotypedrelationships>` : '';
  const metatype = applyMetadata.metatype ? ` metatype="${xml(applyMetadata.metatype)}"` : '';
  const properties = Object.entries(applyMetadata.properties || {})
    .map(([key, value]) => `<Property name="${xml(key)}" value="${xml(value)}"/>`).join('');
  const apply = properties
    ? `<Apply type="${xml(baseType)}">${properties}</Apply>`
    : `<Apply type="${xml(baseType)}"/>`;
  return `<Stereotype name="${xml(name)}"${metatype} notes="${xml(notes)}" cx="0" cy="0" bgcolor="-1" fontcolor="-1" bordercolor="-1" borderwidth="-1" hideicon="0">${rules}<AppliesTo>${apply}</AppliesTo></Stereotype>`;
}
function toolboxTag(mapping, entry, baseType) {
  return `<Tag name="${xml(mapping.profileName)}::${xml(entry.stereotype)}(UML::${xml(baseType)})" type="" description="" unit="" values="" default="${xml(entry.label)}"/>`;
}
function profileSection(documentation, stereotypes) {
  return `<UMLProfile profiletype="uml2"><Documentation id="${xml(documentation.id)}" name="${xml(documentation.name)}" version="${xml(documentation.version)}" notes="${xml(documentation.notes)}"/><Content><Stereotypes>${stereotypes}</Stereotypes><TaggedValueTypes/><ViewDefinitions/><Metamodel/></Content></UMLProfile>`;
}

function generateMdgTechnology(bundle, ontology, typeMapping = buildEaTypeMapping(bundle, ontology), fingerprint = generationFingerprint(bundle, ontology)) {
  const relationshipRules = buildEaStereotypedRelationshipRules(typeMapping, ontology);
  const elementStereotypes = Object.entries(typeMapping.elements).map(([type, entry]) => stereotypeXml(entry.stereotype, entry.baseType, `ArchGraph element type: ${type}`, relationshipRules[type] || [], eaApplyMetadata('element', type))).join('');
  const relationshipStereotypes = Object.entries(typeMapping.relationships).map(([type, entry]) => stereotypeXml(entry.stereotype, entry.baseType, `ArchGraph relationship type: ${type}`, [], eaApplyMetadata('relationship', type, bundle.config?.eaRelationshipSemantics))).join('');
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
  const combinedTags = elementTags + relationshipTags;
  return `<?xml version="1.0" encoding="UTF-8"?>\n<!-- ArchGraph-MDG-Fingerprint: ${fingerprint} -->\n<MDG.Technology version="1.0"><Documentation id="${xml(typeMapping.technologyId)}" name="${name}" version="${xml(typeMapping.version)}" notes="Generated from ontology ${xml(typeMapping.language)}"/><UMLProfiles>${mainProfile}</UMLProfiles><DiagramProfile>${diagramProfile}</DiagramProfile><UIToolboxes>${toolboxProfile(typeMapping.elementToolbox, combinedTags)}</UIToolboxes></MDG.Technology>\n`;
}

function writeMdgTechnology(workspaceRoot, options = {}) {
  const { bundle, ontology } = loadSchemaBundleAndOntology(workspaceRoot);
  const installDir = options.installUser ? resolveUserInstallDirectory(options) : null;
  const fingerprint = ontologyFingerprint(bundle, ontology);
  const registryPath = installDir
    ? path.join(installDir, '.archgraph-mdg-registry.json')
    : path.resolve(workspaceRoot, '.argo', 'ea', '.archgraph-mdg-registry.json');
  const shared = resolveSharedMapping(bundle, ontology, registryPath, fingerprint, options.writeTechnology !== false);
  const mapping = shared.mapping;
  const output = path.resolve(workspaceRoot, options.out || path.join('.argo', 'ea', `${mapping.technologyId}.xml`));
  const manifestPath = `${output}.manifest.json`;
  const generationId = generationFingerprint(bundle, ontology, fingerprint);
  let technology = null;
  let technologyUpdated = false;
  let installationUpdated = false;
  if (options.writeTechnology !== false) {
    const existing = fs.existsSync(output) ? fs.readFileSync(output, 'utf8') : null;
    let manifest = null;
    try { manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')); } catch { /* missing or stale manifest is regenerated */ }
    const existingMatches = !!existing && manifest?.ontologyFingerprint === fingerprint
      && manifest?.generationFingerprint === generationId && manifest?.contentHash === sha256(existing);
    technology = existingMatches ? existing : generateMdgTechnology(bundle, ontology, mapping, generationId);
    if (!existingMatches) {
      fs.mkdirSync(path.dirname(output), { recursive: true });
      if (existing !== technology) {
        fs.writeFileSync(output, technology, 'utf8');
        technologyUpdated = true;
      }
      const nextManifest = { version: 1, ontologyFingerprint: fingerprint, generationFingerprint: generationId, contentHash: sha256(technology) };
      fs.writeFileSync(manifestPath, `${JSON.stringify(nextManifest, null, 2)}\n`, 'utf8');
    }
  }
  let installed = null;
  if (installDir && options.installTechnology !== false && technology) {
    fs.mkdirSync(installDir, { recursive: true });
    installed = path.join(installDir, `${mapping.technologyId}.xml`);
    const installedContent = fs.existsSync(installed) ? fs.readFileSync(installed, 'utf8') : null;
    if (installedContent !== technology) {
      fs.copyFileSync(output, installed);
      installationUpdated = true;
    }
  }
  return { mapping, technologyPath: output, installedPath: installed, bytes: technology ? Buffer.byteLength(technology) : 0, ontologyFingerprint: fingerprint, technologyUpdated, installationUpdated, registryCreated: shared.registryCreated };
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
  console.log(JSON.stringify({ status: 'passed', technologyPath: result.technologyPath, installedPath: result.installedPath, technologyId: result.mapping.technologyId, ontologyFingerprint: result.ontologyFingerprint, technologyUpdated: result.technologyUpdated, installationUpdated: result.installationUpdated, registryCreated: result.registryCreated, elements: Object.keys(result.mapping.elements).length, relationships: Object.keys(result.mapping.relationships).length, bytes: result.bytes }, null, 2));
}

if (require.main === module) {
  try { main(process.argv.slice(2)); }
  catch (error) { console.error(`ea-mdg failed: ${error.message}`); process.exitCode = 1; }
}

module.exports = { buildEaTypeMapping, generateMdgTechnology, writeMdgTechnology };
