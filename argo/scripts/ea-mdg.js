#!/usr/bin/env node
'use strict';

// Generate an EA MDG Technology from the workspace-resolved ArchGraph schema.
// The same type mapping is consumed by ea-qea-sync-lib when projecting graph rows.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { loadSchemaBundleAndOntology } = require('./schema-bundle.js');
const qea = require('./ea-qea-sync-lib.js');

const REGISTRY_VERSION = 2;
const IDENTITY_SCHEME = 'project-namespaced-v1';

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
  const rulesDigest = sha256(stableJson(bundle?.rules || {}));
  return sha256(stableJson({ ontologyFingerprint: fingerprint, generatorSourceHash: sha256(generatorSources), rulesDigest }));
}

function resolveUserInstallDirectory(options = {}) {
  if (options.installDirectory) return path.resolve(options.installDirectory);
  if (process.platform !== 'win32') throw new Error('EA user MDG installation is supported on Windows only.');
  const appData = process.env.APPDATA;
  if (!appData) throw new Error('APPDATA is not set; cannot install the MDG for the current Windows user.');
  return path.join(appData, 'Sparx Systems', 'EA', 'MDGTechnologies');
}

function readIdentityRegistry(registryPath) {
  if (!fs.existsSync(registryPath)) return { version: REGISTRY_VERSION, ontologies: {} };
  const registry = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
  if (registry.version === 1) {
    return { version: REGISTRY_VERSION, ontologies: {} };
  }
  if (registry.version !== REGISTRY_VERSION || !registry.ontologies || typeof registry.ontologies !== 'object') {
    throw new Error(`Invalid ArchGraph MDG identity registry: ${registryPath}`);
  }
  const valid = {};
  for (const [key, identity] of Object.entries(registry.ontologies)) {
    if (identity && identity.identityScheme === IDENTITY_SCHEME
      && typeof identity.technologyId === 'string' && typeof identity.profileName === 'string'
      && typeof identity.namespacePrefix === 'string') {
      valid[key] = identity;
    }
  }
  return { version: REGISTRY_VERSION, ontologies: valid };
}

function writeIdentityRegistry(registryPath, registry) {
  const tempPath = `${registryPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tempPath, `${JSON.stringify(registry, null, 2)}\n`, 'utf8');
  fs.renameSync(tempPath, registryPath);
}

function resolveProjectLabel(bundle, ontology, workspaceRoot) {
  const config = bundle?.config || {};
  for (const key of ['projectId', 'projectName', 'eaProjectId']) {
    if (typeof config[key] === 'string' && config[key].trim() !== '') return config[key].trim();
  }
  let root = workspaceRoot ? path.resolve(workspaceRoot) : null;
  if (!root && typeof bundle?.dir === 'string' && /[\\/]\.argo[\\/]schema$/i.test(bundle.dir)) {
    root = path.resolve(bundle.dir, '..', '..');
  }
  if (root) {
    try {
      const federationPath = path.join(root, '.argo', 'federation.json');
      if (fs.existsSync(federationPath)) {
        const federation = JSON.parse(fs.readFileSync(federationPath, 'utf8'));
        if (federation && typeof federation.projectId === 'string' && federation.projectId.trim() !== '') {
          return federation.projectId.trim();
        }
      }
    } catch { /* malformed optional federation metadata falls through to local names */ }
  }
  if (typeof config.id === 'string' && config.id.trim() !== '') return config.id.trim();
  if (root) return path.basename(root);
  if (ontology?.language) return String(ontology.language);
  return 'project';
}

function namespaceIdentity(bundle, ontology, workspaceRoot, fingerprint) {
  const projectLabel = resolveProjectLabel(bundle, ontology, workspaceRoot);
  const slug = alnum(projectLabel).slice(0, 20) || `Project${shortHash(projectLabel, 4)}`;
  const fingerprintHash = shortHash(fingerprint, 8);
  return {
    identityScheme: IDENTITY_SCHEME,
    projectLabel,
    projectSlug: slug,
    fingerprintHash,
    namespacePrefix: `${slug}_${shortHash(fingerprint, 6)}`,
    technologyId: `ArchGraph_${slug}_${fingerprintHash}`,
    profileName: `ArchGraph_${slug}_${fingerprintHash}`,
  };
}

function registryKeyFor(projectSlug, fingerprint) {
  return sha256(`${projectSlug}\n${fingerprint}`);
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

function resolveSharedMapping(bundle, ontology, registryPath, fingerprint, persistRegistry, workspaceRoot = null) {
  const namespace = namespaceIdentity(bundle, ontology, workspaceRoot, fingerprint);
  const identityKey = registryKeyFor(namespace.projectSlug, fingerprint);
  const defaultMapping = buildEaTypeMapping(bundle, ontology, null, workspaceRoot);
  if (fs.existsSync(registryPath)) {
    const existingIdentity = readIdentityRegistry(registryPath).ontologies[identityKey];
    if (existingIdentity) {
      return { mapping: buildEaTypeMapping(bundle, ontology, existingIdentity, workspaceRoot), registryCreated: false, identityKey };
    }
  }
  if (!persistRegistry) {
    return { mapping: defaultMapping, registryCreated: false, identityKey };
  }
  return withRegistryLock(registryPath, () => {
    const registry = readIdentityRegistry(registryPath);
    let identity = registry.ontologies[identityKey];
    let created = false;
    if (!identity) {
      const usedTechnologyIds = new Set(Object.entries(registry.ontologies)
        .filter(([knownKey]) => knownKey !== identityKey)
        .map(([, knownIdentity]) => knownIdentity.technologyId));
      let current = { ...namespace };
      if (usedTechnologyIds.has(current.technologyId)) {
        let collisionSalt = 0;
        do {
          const suffix = collisionSalt === 0 ? fingerprint : `${fingerprint}:${collisionSalt}`;
          const tag = shortHash(suffix, 4);
          current = {
            ...namespace,
            namespacePrefix: `${namespace.namespacePrefix}_${tag}`,
            technologyId: `${namespace.technologyId}_${tag}`,
            profileName: `${namespace.profileName}_${tag}`,
          };
          collisionSalt += 1;
        } while (usedTechnologyIds.has(current.technologyId));
      }
      identity = {
        identityScheme: IDENTITY_SCHEME,
        projectLabel: current.projectLabel,
        projectSlug: current.projectSlug,
        namespacePrefix: current.namespacePrefix,
        technologyId: current.technologyId,
        profileName: current.profileName,
      };
      if (persistRegistry) {
        registry.ontologies[identityKey] = identity;
        writeIdentityRegistry(registryPath, registry);
        created = true;
      }
    }
    return {
      mapping: buildEaTypeMapping(bundle, ontology, identity, workspaceRoot),
      registryCreated: created,
      identityKey,
    };
  });
}

function pruneIdentityRegistry(registryPath, installDir) {
  if (!fs.existsSync(registryPath)) return false;
  return withRegistryLock(registryPath, () => {
    const registry = readIdentityRegistry(registryPath);
    const kept = {};
    for (const [key, identity] of Object.entries(registry.ontologies)) {
      if (identity?.technologyId && fs.existsSync(path.join(installDir, `${identity.technologyId}.xml`))) {
        kept[key] = identity;
      }
    }
    if (Object.keys(kept).length === Object.keys(registry.ontologies).length) return false;
    writeIdentityRegistry(registryPath, { version: REGISTRY_VERSION, ontologies: kept });
    return true;
  });
}

function readMdgMeta(content) {
  const match = String(content || '').match(/<!-- ArchGraph-MDG-Meta: ([A-Za-z0-9+/=]+) -->/);
  if (!match) return null;
  try {
    const parsed = JSON.parse(Buffer.from(match[1], 'base64').toString('utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch { return null; }
}

function cleanupManagedMdgFiles(directory, keepPath, projectSlug = null) {
  const removed = [];
  let entries = [];
  try { entries = fs.readdirSync(directory); } catch { return removed; }
  const keep = keepPath ? path.resolve(keepPath).toLowerCase() : null;
  for (const name of entries) {
    if (!name.toLowerCase().endsWith('.xml')) continue;
    const full = path.join(directory, name);
    if (keep && path.resolve(full).toLowerCase() === keep) continue;
    let head = '';
    try { head = fs.readFileSync(full, 'utf8').slice(0, 2048); } catch { continue; }
    if (!head.includes('ArchGraph-MDG-Fingerprint:')) continue;
    const meta = readMdgMeta(head);
    if (meta && projectSlug && meta.projectSlug && meta.projectSlug !== projectSlug) continue;
    try { fs.unlinkSync(full); removed.push(name); } catch { continue; }
    try {
      const manifest = `${full}.manifest.json`;
      if (fs.existsSync(manifest)) fs.unlinkSync(manifest);
    } catch { /* best-effort manifest cleanup */ }
  }
  return removed;
}

function buildEaTypeMapping(bundle, ontology, sharedIdentity = null, workspaceRoot = null) {
  if (!bundle || !ontology) throw new TypeError('bundle and ontology are required');
  const fingerprint = ontologyFingerprint(bundle, ontology);
  const namespace = namespaceIdentity(bundle, ontology, workspaceRoot, fingerprint);
  const identity = sharedIdentity || {};
  const projectLabel = identity.projectLabel || namespace.projectLabel;
  const projectSlug = identity.projectSlug || namespace.projectSlug;
  const namespacePrefix = identity.namespacePrefix || namespace.namespacePrefix;
  const technologyId = identity.technologyId || namespace.technologyId;
  const profileName = identity.profileName || namespace.profileName;

  const legacyUsed = new Set();
  const uniqueLegacyStereotype = (type) => {
    const base = alnum(type) || `Type${shortHash(type, 4)}`;
    if (!legacyUsed.has(base.toLowerCase())) { legacyUsed.add(base.toLowerCase()); return base; }
    const candidate = `${base}${shortHash(type, 4)}`;
    if (legacyUsed.has(candidate.toLowerCase())) throw new Error(`EA legacy stereotype name collision for schema type: ${type}`);
    legacyUsed.add(candidate.toLowerCase());
    return candidate;
  };
  const legacyElements = {};
  const legacyRelationships = {};
  for (const type of [...(ontology.elementTypes || [])].sort()) {
    legacyElements[type] = uniqueLegacyStereotype(qea.elementStereotype(type) || type);
  }
  for (const type of [...(ontology.relationshipTypes || [])].sort()) {
    legacyRelationships[type] = uniqueLegacyStereotype(qea.relStereotype(type) || type);
  }

  const used = new Set();
  const uniqueStereotype = (type) => {
    const base = `${namespacePrefix}_${type}`;
    if (!used.has(base.toLowerCase())) { used.add(base.toLowerCase()); return base; }
    const candidate = `${base}${shortHash(type, 4)}`;
    if (used.has(candidate.toLowerCase())) throw new Error(`EA stereotype name collision for schema type: ${type}`);
    used.add(candidate.toLowerCase());
    return candidate;
  };
  const elements = {};
  const relationships = {};
  for (const type of [...(ontology.elementTypes || [])].sort()) {
    const legacyStereotype = legacyElements[type];
    elements[type] = { baseType: qea.elementObjectType(type), stereotype: uniqueStereotype(legacyStereotype), legacyStereotype, label: type };
  }
  for (const type of [...(ontology.relationshipTypes || [])].sort()) {
    const base = qea.relationshipMap(type, bundle.config?.eaRelationshipSemantics);
    const legacyStereotype = legacyRelationships[type];
    relationships[type] = { baseType: base.connectorType, directed: base.directed, direction: base.direction, sourceIsAggregate: base.sourceIsAggregate || 0, stereotype: uniqueStereotype(legacyStereotype), legacyStereotype, label: type };
  }
  return {
    enabled: true,
    language: ontology.language || projectLabel,
    projectName: projectLabel,
    projectSlug,
    namespacePrefix,
    technologyId,
    technologyName: `ArchGraph ${projectLabel} (${ontology.language || projectLabel})`,
    profileName,
    version: '1.0',
    diagramType: 'Logical',
    diagramStereotype: uniqueStereotype('SchemaView'),
    legacyDiagramStereotype: 'SchemaView',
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
  const profileDoc = { id: typeMapping.profileName, name: typeMapping.profileName, version: typeMapping.version, notes: `Generated from ${typeMapping.language} for project ${typeMapping.projectName || typeMapping.projectSlug}` };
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
  const meta = Buffer.from(JSON.stringify({
    projectSlug: typeMapping.projectSlug,
    projectName: typeMapping.projectName,
    namespacePrefix: typeMapping.namespacePrefix,
    technologyId: typeMapping.technologyId,
  }), 'utf8').toString('base64');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<!-- ArchGraph-MDG-Fingerprint: ${fingerprint} -->\n<!-- ArchGraph-MDG-Meta: ${meta} -->\n<MDG.Technology version="1.0"><Documentation id="${xml(typeMapping.technologyId)}" name="${name}" version="${xml(typeMapping.version)}" notes="Generated from ontology ${xml(typeMapping.language)}"/><UMLProfiles>${mainProfile}</UMLProfiles><DiagramProfile>${diagramProfile}</DiagramProfile><UIToolboxes>${toolboxProfile(typeMapping.elementToolbox, combinedTags)}</UIToolboxes></MDG.Technology>\n`;
}

function writeMdgTechnology(workspaceRoot, options = {}) {
  const { bundle, ontology } = loadSchemaBundleAndOntology(workspaceRoot);
  const installDir = options.installUser ? resolveUserInstallDirectory(options) : null;
  const fingerprint = ontologyFingerprint(bundle, ontology);
  const registryPath = installDir
    ? path.join(installDir, '.archgraph-mdg-registry.json')
    : path.resolve(workspaceRoot, '.argo', 'ea', '.archgraph-mdg-registry.json');
  const shared = resolveSharedMapping(bundle, ontology, registryPath, fingerprint, options.writeTechnology !== false, workspaceRoot);
  const mapping = shared.mapping;
  const output = path.resolve(workspaceRoot, options.out || path.join('.argo', 'ea', `${mapping.technologyId}.xml`));
  const manifestPath = `${output}.manifest.json`;
  const generationId = generationFingerprint(bundle, ontology, fingerprint);
  let technology = null;
  let technologyUpdated = false;
  let installationUpdated = false;
  let removedProjectTechnologies = [];
  let removedTechnologies = [];
  let registryPruned = false;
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
      const nextManifest = {
        version: 1,
        ontologyFingerprint: fingerprint,
        generationFingerprint: generationId,
        technologyId: mapping.technologyId,
        profileName: mapping.profileName,
        namespacePrefix: mapping.namespacePrefix,
        projectName: mapping.projectName,
        contentHash: sha256(technology),
      };
      fs.writeFileSync(manifestPath, `${JSON.stringify(nextManifest, null, 2)}\n`, 'utf8');
    }
    removedProjectTechnologies = cleanupManagedMdgFiles(path.dirname(output), output, mapping.projectSlug);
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
    removedTechnologies = cleanupManagedMdgFiles(installDir, installed, mapping.projectSlug);
    registryPruned = pruneIdentityRegistry(registryPath, installDir);
  }
  return {
    mapping,
    technologyPath: output,
    installedPath: installed,
    bytes: technology ? Buffer.byteLength(technology) : 0,
    ontologyFingerprint: fingerprint,
    technologyUpdated,
    installationUpdated,
    registryCreated: shared.registryCreated,
    registryPruned,
    removedProjectTechnologies,
    removedTechnologies,
  };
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
  console.log(JSON.stringify({ status: 'passed', technologyPath: result.technologyPath, installedPath: result.installedPath, technologyId: result.mapping.technologyId, projectName: result.mapping.projectName, namespacePrefix: result.mapping.namespacePrefix, ontologyFingerprint: result.ontologyFingerprint, technologyUpdated: result.technologyUpdated, installationUpdated: result.installationUpdated, registryCreated: result.registryCreated, registryPruned: result.registryPruned, removedTechnologies: result.removedTechnologies, elements: Object.keys(result.mapping.elements).length, relationships: Object.keys(result.mapping.relationships).length, bytes: result.bytes }, null, 2));
}

if (require.main === module) {
  try { main(process.argv.slice(2)); }
  catch (error) { console.error(`ea-mdg failed: ${error.message}`); process.exitCode = 1; }
}

module.exports = { buildEaTypeMapping, generateMdgTechnology, writeMdgTechnology };
