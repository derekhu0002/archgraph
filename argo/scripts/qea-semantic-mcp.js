'use strict';

// Semantic QEA access for MCP. SQL stays private to this module: callers use EA
// identities and model concepts (package, element, relationship, diagram).
const { DatabaseSync } = require('node:sqlite');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { elementObjectType, canonicalArchimateType, relationshipMap, deterministicGuid, parseRoutePoints, parseEdgeToken } = require('./ea-qea-sync-lib.js');
const losslessWriteGate = require('./lossless-write-gate.js');
const layout = require('./ea-diagram-layout.js');

const text = value => String(value === undefined || value === null ? '' : value);
const guid = () => '{' + crypto.randomUUID().toUpperCase() + '}';
const json = (status, value) => ({ status, ...value });

function withDb(file, fn, write = false, dryRun = false) {
  const db = new DatabaseSync(file);
  db.exec('PRAGMA busy_timeout=15000');
  db.exec('PRAGMA foreign_keys=OFF');
  try {
    if (write) db.exec('BEGIN IMMEDIATE');
    const result = fn(db);
    if (write) db.exec(dryRun ? 'ROLLBACK' : 'COMMIT');
    return result;
  } catch (error) {
    if (write) { try { db.exec('ROLLBACK'); } catch {} }
    throw error;
  } finally { db.close(); }
}

function packageByGuid(db, value) {
  const row = db.prepare('SELECT Package_ID, Name, Parent_ID, Notes, ea_guid FROM t_package WHERE ea_guid=?').get(text(value));
  if (!row) throw new Error('package not found for EA GUID: ' + value);
  return row;
}
function objectByGuid(db, value) {
  const row = db.prepare('SELECT * FROM t_object WHERE ea_guid=?').get(text(value));
  if (!row) throw new Error('element not found for EA GUID: ' + value);
  return row;
}
function relationshipByGuid(db, value) {
  const row = db.prepare('SELECT * FROM t_connector WHERE ea_guid=?').get(text(value));
  if (!row) throw new Error('relationship not found for EA GUID: ' + value);
  return row;
}
function diagramByGuid(db, value) {
  const row = db.prepare('SELECT * FROM t_diagram WHERE ea_guid=?').get(text(value));
  if (!row) throw new Error('diagram not found for EA GUID: ' + value);
  return row;
}
function classifyQeaError(error) {
  if (!error || typeof error !== 'object') return error;
  if (typeof error.category === 'string' && error.category !== '') return error;
  const message = typeof error.message === 'string' ? error.message : String(error);
  let category = 'QEA_VALIDATION_ERROR';
  let action = 'Fix the mutation payload and retry';
  if (/not found/i.test(message)) { category = 'QEA_NOT_FOUND'; action = 'Check the EA GUID and retry'; }
  else if (/canonical-owned/i.test(message)) { category = 'QEA_READ_ONLY_TARGET'; action = 'Edit the canonical graph instead of the .qea projection'; }
  else if (/multiple .* (found|match)|is required/i.test(message)) { category = 'QEA_VALIDATION_ERROR'; action = 'Provide the required locator and retry'; }
  try { error.category = category; error.action = action; } catch { /* frozen error: leave as-is */ }
  return error;
}
function wrapQeaErrors(fn) {
  return function qeaErrorClassified(...args) {
    try { return fn(...args); } catch (error) { throw classifyQeaError(error); }
  };
}
function requireDiagramTarget(db, mutation, mutationType) {
  const guidValue = text(mutation.guid).trim();
  const diagramGuid = text(mutation.diagramGuid).trim();
  if (guidValue && diagramGuid && guidValue !== diagramGuid) {
    throw new Error(mutationType + ': guid and diagramGuid disagree; provide the diagram EA GUID once');
  }
  const target = guidValue || diagramGuid;
  if (!target) {
    throw new Error(mutationType + ' requires guid (diagram EA GUID; diagramGuid accepted as alias)');
  }
  return diagramByGuid(db, target);
}
function objectTags(db, objectId) {
  return db.prepare('SELECT Property AS name, Value AS value, Notes AS description FROM t_objectproperties WHERE Object_ID=? ORDER BY PropertyID').all(objectId);
}
function connectorTags(db, connectorId) {
  return db.prepare('SELECT Property AS name, VALUE AS value, NOTES AS description FROM t_connectortag WHERE ElementID=? ORDER BY PropertyID').all(connectorId);
}
function modelAttributes(db, objectId) {
  return db.prepare('SELECT ea_guid,Name,Type,"Default",Notes,Scope,LowerBound,UpperBound,IsStatic,IsCollection,IsOrdered FROM t_attribute WHERE Object_ID=? ORDER BY Pos,ID').all(objectId)
    .map(a=>({ea_guid:a.ea_guid,name:a.Name,type:a.Type||'String',value:a.Default||'',description:a.Notes||'',scope:a.Scope||'Public',lowerBound:a.LowerBound||'',upperBound:a.UpperBound||'',static:Number(a.IsStatic)===1,collection:Number(a.IsCollection)===1,ordered:Number(a.IsOrdered)===1}));
}
function isCanonicalElement(db, id) { return objectTags(db, id).some(t => t.name === 'schema_id'); }
function isCanonicalRelationship(db, id) { return connectorTags(db, id).some(t => t.name === 'schema_id'); }
function isCanonicalDiagram(db, row) {
  if(/(?:^|;|\s)schema_view_id=[^;]+/i.test(text(row.StyleEx))) return true;
  const hasMeta=db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type='table' AND name='kg_sync_meta'").get();
  if(!hasMeta) return false;
  return db.prepare("SELECT key FROM kg_sync_meta WHERE kind='view'").all().some(view=>deterministicGuid('diag:'+view.key)===row.ea_guid);
}
function previousStereotypeNameMatches(value,legacy,current){
  if(!value||!legacy||!current) return false;
  const raw=String(value); if(raw===current) return false;
  const lower=raw.toLowerCase(), suffix=String(legacy).toLowerCase();
  if(lower===suffix) return true;
  if(!lower.endsWith('_'+suffix)) return false;
  const prefix=raw.slice(0,raw.length-suffix.length-1);
  return /^[A-Za-z0-9]{1,20}_[0-9A-Fa-f]{6}(?:_[0-9A-Fa-f]{4})?$/.test(prefix);
}
function canonicalType(mapping, kind, stereotype, fallback) {
  const entries=mapping?.[kind]||{};
  const key=String(stereotype||'').toLowerCase();
  return Object.entries(entries).find(([,entry])=>{
    if(!entry) return false;
    if(String(entry.stereotype||'').toLowerCase()===key) return true;
    if(entry.legacyStereotype && (String(entry.legacyStereotype).toLowerCase()===key || previousStereotypeNameMatches(stereotype,entry.legacyStereotype,entry.stereotype))) return true;
    return false;
  })?.[0]||stereotype||fallback;
}
function objectSemantic(db, row, mapping) {
  return { ea_guid: row.ea_guid, name: row.Name, type: canonicalType(mapping,'elements',row.Stereotype,row.Object_Type),
    description: row.Note || '', status: row.Status || '', alias: row.Alias || '',
    packageGuid: db.prepare('SELECT ea_guid FROM t_package WHERE Package_ID=?').get(row.Package_ID)?.ea_guid || null,
    provenance: isCanonicalElement(db, row.Object_ID) ? 'canonical-projection' : 'qea-working-model',
    attributes: modelAttributes(db,row.Object_ID),
    taggedValues: objectTags(db, row.Object_ID).filter(t => t.name !== 'schema_id') };
}
function relationshipSemantic(db, row, mapping) {
  const source = db.prepare('SELECT ea_guid,Name FROM t_object WHERE Object_ID=?').get(row.Start_Object_ID);
  const target = db.prepare('SELECT ea_guid,Name FROM t_object WHERE Object_ID=?').get(row.End_Object_ID);
  return { ea_guid: row.ea_guid, name: row.Name, type: canonicalType(mapping,'relationships',row.Stereotype,row.Connector_Type),
    description: row.Notes || '', direction: row.Direction || '',
    source: source ? { ea_guid: source.ea_guid, name: source.Name } : null,
    target: target ? { ea_guid: target.ea_guid, name: target.Name } : null,
    provenance: isCanonicalRelationship(db, row.Connector_ID) ? 'canonical-projection' : 'qea-working-model',
    attributes: connectorTags(db, row.Connector_ID).filter(t => t.name !== 'schema_id') };
}
function objectIndex(db, row, mapping) {
  return {
    ea_guid: row.ea_guid,
    name: row.Name,
    type: canonicalType(mapping, 'elements', row.Stereotype, row.Object_Type),
    status: row.Status || '',
  };
}
function relationshipIndex(db, row, mapping) {
  const source = db.prepare('SELECT ea_guid,Name FROM t_object WHERE Object_ID=?').get(row.Start_Object_ID);
  const target = db.prepare('SELECT ea_guid,Name FROM t_object WHERE Object_ID=?').get(row.End_Object_ID);
  return {
    ea_guid: row.ea_guid,
    name: row.Name,
    type: canonicalType(mapping, 'relationships', row.Stereotype, row.Connector_Type),
    source: source ? { ea_guid: source.ea_guid, name: source.Name } : null,
    target: target ? { ea_guid: target.ea_guid, name: target.Name } : null,
  };
}
function diagramSummary(db, row, mapping) {
  const pkg = db.prepare('SELECT ea_guid FROM t_package WHERE Package_ID=?').get(row.Package_ID);
  const elementCount = Number(db.prepare('SELECT COUNT(*) AS count FROM t_diagramobjects WHERE Diagram_ID=?').get(row.Diagram_ID).count);
  const relationshipCount = Number(db.prepare('SELECT COUNT(*) AS count FROM t_diagramlinks WHERE DiagramID=?').get(row.Diagram_ID).count);
  return {
    ea_guid: row.ea_guid,
    name: row.Name,
    type: row.Diagram_Type,
    stereotype: row.Stereotype || '',
    description: row.Notes || '',
    packageGuid: pkg?.ea_guid || null,
    provenance: isCanonicalDiagram(db, row) ? 'canonical-projection' : 'qea-working-model',
    elementCount,
    relationshipCount,
  };
}
// Semantic diagram read: membership and relationship semantics only (no geometry/routes/layoutHealth).
function diagramSemantic(db, row, mapping, options = {}) {
  const pkg = db.prepare('SELECT ea_guid FROM t_package WHERE Package_ID=?').get(row.Package_ID);
  const objects = db.prepare('SELECT o.* FROM t_diagramobjects d JOIN t_object o ON o.Object_ID=d.Object_ID WHERE d.Diagram_ID=? ORDER BY d.Sequence').all(row.Diagram_ID)
    .map(r => objectSemantic(db, r, mapping));
  const relationships = db.prepare(
    'SELECT c.* FROM t_diagramlinks dl JOIN t_connector c ON c.Connector_ID=dl.ConnectorID WHERE dl.DiagramID=? ORDER BY c.Name'
  ).all(row.Diagram_ID).map(r => relationshipSemantic(db, r, mapping));
  return { ea_guid: row.ea_guid, name: row.Name, type: row.Diagram_Type, stereotype: row.Stereotype || '', description: row.Notes || '',
    packageGuid: pkg?.ea_guid || null, provenance: isCanonicalDiagram(db,row) ? 'canonical-projection' : 'qea-working-model', elements: objects, relationships };
}

// Full diagram read (legacy detail:'full'): geometry + routes + layoutHealth included.
function diagramSemanticFull(db, row, mapping, options = {}) {
  const pkg = db.prepare('SELECT ea_guid FROM t_package WHERE Package_ID=?').get(row.Package_ID);
  const objects = db.prepare('SELECT d.RectLeft AS left,d.RectTop AS top,d.RectRight AS right,d.RectBottom AS bottom,o.* FROM t_diagramobjects d JOIN t_object o ON o.Object_ID=d.Object_ID WHERE d.Diagram_ID=? ORDER BY d.Sequence').all(row.Diagram_ID)
    .map(r => ({ ...objectSemantic(db, r,mapping), geometry: { left:r.left,top:r.top,right:r.right,bottom:r.bottom } }));
  const relationships = db.prepare(
    'SELECT c.*, dl.Path AS dl_path, dl.Geometry AS dl_geometry FROM t_diagramlinks dl JOIN t_connector c ON c.Connector_ID=dl.ConnectorID WHERE dl.DiagramID=? ORDER BY c.Name'
  ).all(row.Diagram_ID).map(r => {
    const relationship = relationshipSemantic(db, r, mapping);
    const path = text(r.dl_path);
    const geometry = text(r.dl_geometry);
    relationship.layout = { path, points: parseRoutePoints(path), edge: parseEdgeToken(geometry), geometry };
    return relationship;
  });
  const maxElementsPerView = options.ontology && options.ontology.invariants
    ? options.ontology.invariants.maxElementsPerView
    : undefined;
  const layoutHealth = layout.layoutHealth({
    elements: objects.map((object) => ({ id: object.ea_guid, geometry: object.geometry })),
    relationshipCount: relationships.length,
    maxElementsPerView,
  });
  return { ea_guid: row.ea_guid, name: row.Name, type: row.Diagram_Type, stereotype: row.Stereotype || '', description: row.Notes || '',
    packageGuid: pkg?.ea_guid || null, provenance: isCanonicalDiagram(db,row) ? 'canonical-projection' : 'qea-working-model', elements: objects, relationships, layoutHealth };
}

// ---- Budgeted first-scan digest (working-model orientation) ----
const DIGEST_DEFAULT_BUDGET_TOKENS = 2000;
const DIGEST_MIN_BUDGET_TOKENS = 200;
const DIGEST_CHARS_PER_TOKEN = 4;
const DIGEST_WRAPPER_RESERVE_CHARS = 160;
const DIGEST_DESCRIPTION_MAX = 140;
const DIGEST_CARD_TOP_ELEMENTS = 4;
const DIGEST_TYPE_LIMIT = 5;
const DIGEST_HUB_LIMIT = 5;

function resolveDigestBudgetTokens(value) {
  if (value === undefined || value === null || value === '') return DIGEST_DEFAULT_BUDGET_TOKENS;
  const tokens = Number(value);
  if (!Number.isFinite(tokens) || tokens < DIGEST_MIN_BUDGET_TOKENS) {
    throw new Error(`budgetTokens must be a number >= ${DIGEST_MIN_BUDGET_TOKENS} (default ${DIGEST_DEFAULT_BUDGET_TOKENS})`);
  }
  return Math.floor(tokens);
}
function truncateDigestText(value, max) {
  const raw = text(value);
  return raw.length <= max ? raw : raw.slice(0, Math.max(0, max - 1)) + '…';
}
function digestSubset(snapshot, packageGuid) {
  if (!packageGuid) {
    return { packages: snapshot.packages, elements: snapshot.elements, relationships: snapshot.relationships, diagrams: snapshot.diagrams };
  }
  if (!snapshot.packages[packageGuid]) throw new Error('package not found for EA GUID: ' + packageGuid);
  const packageIds = new Set([packageGuid]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const pkg of Object.values(snapshot.packages)) {
      if (pkg.parentGuid && packageIds.has(pkg.parentGuid) && !packageIds.has(pkg.ea_guid)) {
        packageIds.add(pkg.ea_guid);
        grew = true;
      }
    }
  }
  const packages = {};
  for (const [key, value] of Object.entries(snapshot.packages)) if (packageIds.has(key)) packages[key] = value;
  const elements = {};
  for (const [key, value] of Object.entries(snapshot.elements)) if (value.packageGuid && packageIds.has(value.packageGuid)) elements[key] = value;
  const elementIds = new Set(Object.keys(elements));
  const relationships = {};
  for (const [key, value] of Object.entries(snapshot.relationships)) {
    if ((value.sourceGuid && elementIds.has(value.sourceGuid)) || (value.targetGuid && elementIds.has(value.targetGuid))) relationships[key] = value;
  }
  const diagrams = {};
  for (const [key, value] of Object.entries(snapshot.diagrams)) if (value.packageGuid && packageIds.has(value.packageGuid)) diagrams[key] = value;
  return { packages, elements, relationships, diagrams };
}
function sortedCounts(items, keyOf, limit) {
  const counts = new Map();
  for (const item of items) {
    const key = text(keyOf(item)) || '(untyped)';
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([name, count]) => ({ name, count }));
}
function buildPackageDigest(snapshot, revision, request = {}) {
  const packageGuid = text(request.guid).trim() || null;
  const tokens = resolveDigestBudgetTokens(request.budgetTokens);
  const maxChars = tokens * DIGEST_CHARS_PER_TOKEN;
  const contentLimit = Math.max(0, maxChars - DIGEST_WRAPPER_RESERVE_CHARS);
  const workingLimit = Math.max(0, contentLimit - 24);
  const subset = digestSubset(snapshot, packageGuid);
  const elements = Object.values(subset.elements);
  const relationships = Object.values(subset.relationships);
  const diagrams = Object.values(subset.diagrams);

  const degree = new Map();
  let danglingRelationships = 0;
  for (const rel of relationships) {
    const source = subset.elements[rel.sourceGuid];
    const target = subset.elements[rel.targetGuid];
    if (!snapshot.elements[rel.sourceGuid] || !snapshot.elements[rel.targetGuid]) danglingRelationships += 1;
    if (source) degree.set(source.ea_guid, (degree.get(source.ea_guid) || 0) + 1);
    if (target) degree.set(target.ea_guid, (degree.get(target.ea_guid) || 0) + 1);
  }
  const orphanElements = elements.filter((element) => !degree.has(element.ea_guid)).length;
  const duplicateGroups = new Map();
  for (const element of elements) {
    const key = text(element.type) + '\u0000' + text(element.name).trim().toLowerCase().replace(/\s+/g, ' ');
    duplicateGroups.set(key, (duplicateGroups.get(key) || 0) + 1);
  }
  const duplicateNameGroups = [...duplicateGroups.values()].filter((count) => count > 1).length;
  const emptyDiagrams = diagrams.filter((diagram) => !(diagram.members || []).length).length;

  const hubs = elements
    .map((element) => ({ name: element.name, type: element.type, degree: degree.get(element.ea_guid) || 0 }))
    .filter((hub) => hub.degree > 0)
    .sort((a, b) => b.degree - a.degree || text(a.name).localeCompare(text(b.name)))
    .slice(0, DIGEST_HUB_LIMIT);
  const elementTypes = sortedCounts(elements, (element) => element.type, DIGEST_TYPE_LIMIT);
  const relationshipTypes = sortedCounts(relationships, (rel) => rel.type, DIGEST_TYPE_LIMIT);

  const result = {
    draftRevision: revision,
    detail: 'digest',
    scope: { kind: 'working-model', packageGuid },
    summary: {
      packages: Object.keys(subset.packages).length,
      elements: elements.length,
      relationships: relationships.length,
      diagrams: diagrams.length,
    },
    diagnostics: { orphanElements, danglingRelationships, duplicateNameGroups, emptyDiagrams },
    budget: { tokens, maxChars, exhausted: false },
    diagrams: { total: diagrams.length, included: 0, omitted: diagrams.length, items: [] },
  };
  let currentLength = JSON.stringify(result).length;
  let truncated = false;
  const tryAddField = (key, value) => {
    if (!value || (Array.isArray(value) && !value.length)) return true;
    const candidate = { ...result, [key]: value };
    if (JSON.stringify(candidate).length <= workingLimit) {
      result[key] = value;
      currentLength = JSON.stringify(result).length;
      return true;
    }
    truncated = true;
    return false;
  };
  tryAddField('hubs', hubs);
  tryAddField('elementTypes', elementTypes);
  tryAddField('relationshipTypes', relationshipTypes);

  const memberNamesByDiagram = (diagram) => (diagram.members || [])
    .map((memberGuid) => subset.elements[memberGuid] || snapshot.elements[memberGuid])
    .filter(Boolean)
    .sort((a, b) => (degree.get(b.ea_guid) || 0) - (degree.get(a.ea_guid) || 0) || text(a.name).localeCompare(text(b.name)));
  const cards = diagrams
    .map((diagram) => ({ diagram, memberCount: (diagram.members || []).length }))
    .sort((a, b) => b.memberCount - a.memberCount || text(a.diagram.name).localeCompare(text(b.diagram.name)) || text(a.diagram.ea_guid).localeCompare(text(b.diagram.ea_guid)));
  for (const { diagram } of cards) {
    const description = truncateDigestText(diagram.description, DIGEST_DESCRIPTION_MAX);
    const topElements = memberNamesByDiagram(diagram).slice(0, DIGEST_CARD_TOP_ELEMENTS).map((element) => element.name);
    const card = {
      ea_guid: diagram.ea_guid,
      name: diagram.name || '',
      type: diagram.type || '',
      ...(description ? { description } : {}),
      elementCount: (diagram.members || []).length,
      relationshipCount: (diagram.links || []).length,
      ...(topElements.length ? { topElements } : {}),
    };
    const cardJson = JSON.stringify(card);
    const growth = cardJson.length + (result.diagrams.items.length ? 1 : 0);
    if (currentLength + growth > workingLimit) { truncated = true; break; }
    result.diagrams.items.push(card);
    currentLength += growth;
  }
  result.diagrams.included = result.diagrams.items.length;
  result.diagrams.omitted = result.diagrams.total - result.diagrams.included;
  result.budget.exhausted = truncated || result.diagrams.omitted > 0;
  while (JSON.stringify(result).length > contentLimit && result.diagrams.items.length) {
    result.diagrams.items.pop();
    result.diagrams.included = result.diagrams.items.length;
    result.diagrams.omitted = result.diagrams.total - result.diagrams.included;
    result.budget.exhausted = true;
  }
  return result;
}

function readModel(file, request = {}, options = {}) {
  const kind = text(request.kind);
  const id = text(request.guid);
  if (!['package','element','relationship','diagram'].includes(kind)) throw new Error('kind (package|element|relationship|diagram) and EA guid are required');
  const detail = text(request.detail).trim() || 'index';
  if (kind === 'package' && detail === 'digest') {
    return withDb(file, db => {
      const { revision, snapshot } = snapshotForDb(db, file, options);
      return json('passed', buildPackageDigest(snapshot, revision, { guid: id, budgetTokens: request.budgetTokens }));
    });
  }
  if (!id) throw new Error('kind (package|element|relationship|diagram) and EA guid are required');
  return withDb(file, db => {
    const revision = snapshotForDb(db, file, options).revision;
    if (kind === 'element') return json('passed', { draftRevision: revision, element: objectSemantic(db, objectByGuid(db,id),options.typeMapping) });
    if (kind === 'relationship') return json('passed', { draftRevision: revision, relationship: relationshipSemantic(db, relationshipByGuid(db,id),options.typeMapping) });
    if (kind === 'diagram') {
      const row = diagramByGuid(db, id);
      const diagram = detail === 'full'
        ? diagramSemanticFull(db, row, options.typeMapping, options)
        : diagramSemantic(db, row, options.typeMapping, options);
      return json('passed', { draftRevision: revision, diagram });
    }
    const root = packageByGuid(db,id);
    const packageIds = [Number(root.Package_ID)];
    for (let i=0;i<packageIds.length;i++) {
      packageIds.push(...db.prepare('SELECT Package_ID FROM t_package WHERE Parent_ID=? ORDER BY Name').all(packageIds[i]).map(r=>Number(r.Package_ID)));
    }
    const marks=packageIds.map(()=>'?').join(',');
    const packageRows=db.prepare(`SELECT Package_ID,Parent_ID,Name,Notes,ea_guid FROM t_package WHERE Package_ID IN (${marks}) ORDER BY Parent_ID,Name`).all(...packageIds);
    const packages=packageRows.map(p=>({ea_guid:p.ea_guid,name:p.Name,description:p.Notes||'',parentGuid:packageRows.find(parent=>Number(parent.Package_ID)===Number(p.Parent_ID))?.ea_guid||null}));
    const scopedObjects=db.prepare(`SELECT * FROM t_object WHERE Package_ID IN (${marks}) ORDER BY Name`).all(...packageIds);
    const scopedConnectors=db.prepare(`SELECT * FROM t_connector WHERE Start_Object_ID IN (SELECT Object_ID FROM t_object WHERE Package_ID IN (${marks})) OR End_Object_ID IN (SELECT Object_ID FROM t_object WHERE Package_ID IN (${marks})) ORDER BY Name`).all(...packageIds,...packageIds);
    const scopedDiagrams=db.prepare(`SELECT * FROM t_diagram WHERE Package_ID IN (${marks}) ORDER BY Name`).all(...packageIds);
    const full = detail === 'full';
    const elements = scopedObjects.map(r => full ? objectSemantic(db,r,options.typeMapping) : objectIndex(db,r,options.typeMapping));
    const connectors = scopedConnectors.map(r => full ? relationshipSemantic(db,r,options.typeMapping) : relationshipIndex(db,r,options.typeMapping));
    const diagrams = scopedDiagrams.map(r => full ? diagramSemanticFull(db,r,options.typeMapping,options) : diagramSummary(db,r,options.typeMapping));
    return json('passed',{ draftRevision: revision, package:{ea_guid:root.ea_guid,name:root.Name,description:root.Notes||'',provenance:'qea-package'},packages,elements,relationships:connectors,diagrams,detail: full ? 'full' : 'index' });
  });
}

// ---- QEA layout read (geometry/routes/layoutHealth only, separate from semantics) ----
function resolveLayoutDiagram(db, request = {}) {
  const id = text(request.diagramGuid || request.guid).trim();
  if (id) return diagramByGuid(db, id);
  const name = text(request.name || request.diagramName || request.view_name).trim();
  if (name) {
    const rows = db.prepare('SELECT * FROM t_diagram WHERE Name=?').all(name);
    if (rows.length === 1) return rows[0];
    if (rows.length > 1) throw new Error('multiple diagrams match name: ' + name + '; pass diagramGuid');
    throw new Error('diagram not found for name: ' + name);
  }
  throw new Error('diagramGuid or name is required');
}
function layoutElements(db, diagramRow, mapping) {
  return db.prepare(
    'SELECT o.ea_guid AS ea_guid, o.Name AS name, o.Stereotype AS stereotype, o.Object_Type AS object_type, ' +
    'd.RectLeft AS left, d.RectTop AS top, d.RectRight AS right, d.RectBottom AS bottom ' +
    'FROM t_diagramobjects d JOIN t_object o ON o.Object_ID=d.Object_ID WHERE d.Diagram_ID=? ORDER BY d.Sequence'
  ).all(diagramRow.Diagram_ID).map((r) => ({
    ea_guid: text(r.ea_guid),
    name: text(r.name),
    type: canonicalType(mapping, 'elements', r.stereotype, r.object_type),
    geometry: { left: Number(r.left), top: Number(r.top), right: Number(r.right), bottom: Number(r.bottom) },
  }));
}
function layoutRelationships(db, diagramRow, mapping, raw = false) {
  return db.prepare(
    'SELECT c.ea_guid AS ea_guid, c.Name AS name, c.Stereotype AS stereotype, c.Connector_Type AS connector_type, ' +
    'dl.Path AS dl_path, dl.Geometry AS dl_geometry, ' +
    's.ea_guid AS src_guid, s.Name AS src_name, t.ea_guid AS tgt_guid, t.Name AS tgt_name ' +
    'FROM t_diagramlinks dl JOIN t_connector c ON c.Connector_ID=dl.ConnectorID ' +
    'LEFT JOIN t_object s ON s.Object_ID=c.Start_Object_ID LEFT JOIN t_object t ON t.Object_ID=c.End_Object_ID ' +
    'WHERE dl.DiagramID=? ORDER BY c.Name, c.ea_guid'
  ).all(diagramRow.Diagram_ID).map((r) => {
    const pathText = text(r.dl_path);
    const geometryText = text(r.dl_geometry);
    return {
      ea_guid: r.ea_guid,
      name: r.name,
      type: canonicalType(mapping, 'relationships', r.stereotype, r.connector_type),
      source: r.src_guid ? { ea_guid: r.src_guid, name: r.src_name } : null,
      target: r.tgt_guid ? { ea_guid: r.tgt_guid, name: r.tgt_name } : null,
      route: {
        path: pathText,
        points: parseRoutePoints(pathText),
        edge: parseEdgeToken(geometryText),
        ...(raw ? { geometry: geometryText } : {}),
      },
    };
  });
}
function diagramLayoutHealth(db, diagramRow, options = {}, providedElements = null) {
  const elements = providedElements || db.prepare(
    'SELECT o.ea_guid AS ea_guid, d.RectLeft AS left, d.RectTop AS top, d.RectRight AS right, d.RectBottom AS bottom ' +
    'FROM t_diagramobjects d JOIN t_object o ON o.Object_ID=d.Object_ID WHERE d.Diagram_ID=? ORDER BY d.Sequence'
  ).all(diagramRow.Diagram_ID).map((r) => ({
    ea_guid: text(r.ea_guid),
    geometry: { left: Number(r.left), top: Number(r.top), right: Number(r.right), bottom: Number(r.bottom) },
  }));
  const relationshipCount = Number(db.prepare('SELECT COUNT(*) AS count FROM t_diagramlinks WHERE DiagramID=?').get(diagramRow.Diagram_ID).count);
  const maxElementsPerView = options.ontology && options.ontology.invariants
    ? options.ontology.invariants.maxElementsPerView
    : undefined;
  return layout.layoutHealth({
    elements: elements.map((element) => ({ id: element.ea_guid, geometry: element.geometry })),
    relationshipCount,
    maxElementsPerView,
  });
}
function readLayout(file, request = {}, options = {}) {
  return withDb(file, db => {
    const row = resolveLayoutDiagram(db, request);
    const revision = snapshotForDb(db, file, options).revision;
    const provenance = isCanonicalDiagram(db, row) ? 'canonical-projection' : 'qea-working-model';
    const diagram = { ea_guid: row.ea_guid, name: row.Name, provenance, readOnly: provenance === 'canonical-projection' };
    if (request.healthOnly === true) {
      return json('passed', { draftRevision: revision, diagram, layoutHealth: diagramLayoutHealth(db, row, options) });
    }
    const elements = layoutElements(db, row, options.typeMapping);
    const relationships = layoutRelationships(db, row, options.typeMapping, request.raw === true);
    return json('passed', {
      draftRevision: revision,
      diagram,
      elements,
      relationships,
      layoutHealth: diagramLayoutHealth(db, row, options, elements),
    });
  });
}

// ---- QEA layout write (lean layout-only apply, symmetric with qea_read_layout) ----
function applyLayout(file, request = {}, options = {}) {
  const diagramGuid = text(request.diagramGuid || request.guid).trim();
  if (!diagramGuid) throw new Error('diagramGuid is required');
  const mode = text(request.mode).trim();
  if (mode && mode !== 'relayout' && mode !== 'placeMissing') throw new Error('mode must be relayout or placeMissing');
  const layoutSpec = request.layout && typeof request.layout === 'object' && !Array.isArray(request.layout)
    ? request.layout
    : ((Array.isArray(request.elements) || Array.isArray(request.relationships)) ? { elements: request.elements, relationships: request.relationships } : null);
  if (!mode && !layoutSpec) throw new Error('qea_apply_layout requires mode (layoutDiagram) or layout.elements/layout.relationships (setDiagramLayout)');
  const dryRun = options.dryRun === true || request.dryRun === true;
  const result = withDb(file, db => {
    const ctx = { typeMapping: options.typeMapping, ontology: options.ontology };
    if (mode) {
      const res = layoutDiagram(db, { type: 'layoutDiagram', diagramGuid, mode, ...ctx });
      return { diagram: res.diagram, operation: 'layoutDiagram', mode: res.mode, moved: res.moved, layoutHealth: res.layoutHealth };
    }
    const res = setDiagramLayout(db, { type: 'setDiagramLayout', diagramGuid, layout: layoutSpec, ...ctx });
    const row = diagramByGuid(db, diagramGuid);
    return {
      diagram: res.diagram,
      operation: 'setDiagramLayout',
      elements: res.elements,
      relationships: res.relationships,
      layoutHealth: diagramLayoutHealth(db, row, options),
    };
  }, true, dryRun);
  const revision = withDb(file, db => snapshotForDb(db, file, options).revision);
  return json('passed', { written: !dryRun, dryRun, ...result, draftRevision: revision });
}

// ---- QEA fast locator (substring/exact GUID lookup, minimal identity) ----
function findModel(file, request = {}, options = {}) {
  const query = text(request.query).trim();
  if (!query) throw new Error('query is required');
  const kind = text(request.kind).trim() || 'all';
  if (!['all','package','element','relationship','diagram'].includes(kind)) throw new Error('kind must be all, package, element, relationship, or diagram');
  const limit = Number.isFinite(Number(request.limit)) && Number(request.limit) > 0 ? Math.floor(Number(request.limit)) : 20;
  const needle = query.toLowerCase();
  const scoreOf = (...values) => {
    let best = Infinity;
    for (const value of values) {
      const lower = text(value).toLowerCase();
      if (!lower) continue;
      if (lower === needle) best = Math.min(best, 0);
      else if (lower.startsWith(needle)) best = Math.min(best, 1);
      else if (lower.includes(needle)) best = Math.min(best, 2);
    }
    return best;
  };
  return withDb(file, db => {
    const revision = snapshotForDb(db, file, options).revision;
    const candidates = [];
    const push = (kindOrder, score, name, build) => {
      if (Number.isFinite(score)) candidates.push({ kindOrder, score, name: text(name).toLowerCase(), build });
    };
    if (kind === 'all' || kind === 'package') {
      for (const row of db.prepare('SELECT ea_guid,Name,Notes FROM t_package ORDER BY Name,ea_guid').all()) {
        const score = text(row.ea_guid).toLowerCase() === needle ? 0 : scoreOf(row.Name);
        push(3, score, row.Name, () => ({ kind: 'package', ea_guid: row.ea_guid, name: row.Name, description: row.Notes || '' }));
      }
    }
    if (kind === 'all' || kind === 'element') {
      for (const row of db.prepare('SELECT * FROM t_object ORDER BY Name,ea_guid').all()) {
        const score = text(row.ea_guid).toLowerCase() === needle ? 0 : scoreOf(row.Name, row.Alias);
        push(0, score, row.Name, () => {
          const item = objectIndex(db, row, options.typeMapping);
          item.kind = 'element';
          item.provenance = isCanonicalElement(db, row.Object_ID) ? 'canonical-projection' : 'qea-working-model';
          if (row.Alias) item.alias = row.Alias;
          return item;
        });
      }
    }
    if (kind === 'all' || kind === 'relationship') {
      for (const row of db.prepare('SELECT * FROM t_connector ORDER BY Name,ea_guid').all()) {
        const score = text(row.ea_guid).toLowerCase() === needle ? 0 : scoreOf(row.Name);
        push(1, score, row.Name, () => {
          const item = relationshipIndex(db, row, options.typeMapping);
          item.kind = 'relationship';
          item.provenance = isCanonicalRelationship(db, row.Connector_ID) ? 'canonical-projection' : 'qea-working-model';
          return item;
        });
      }
    }
    if (kind === 'all' || kind === 'diagram') {
      for (const row of db.prepare('SELECT * FROM t_diagram ORDER BY Name,ea_guid').all()) {
        const score = text(row.ea_guid).toLowerCase() === needle ? 0 : scoreOf(row.Name);
        push(2, score, row.Name, () => {
          const item = diagramSummary(db, row, options.typeMapping);
          item.kind = 'diagram';
          return item;
        });
      }
    }
    candidates.sort((a, b) => a.score - b.score || a.kindOrder - b.kindOrder || a.name.localeCompare(b.name));
    const matches = candidates.slice(0, limit).map((candidate) => candidate.build());
    return json('passed', {
      draftRevision: revision,
      query,
      kind,
      total: candidates.length,
      matches,
      truncated: candidates.length > limit,
    });
  });
}

// ---- Draft revision + incremental change feed (working-model only) ----
const snapshotCache = new Map();
const MAX_CACHED_SNAPSHOTS = 24;
const MAX_SESSION_CACHE_REVISIONS = 4;
const MAX_SESSION_CACHE_SESSIONS = 16;
const SESSION_CACHE_DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;

function resolveQeaSessionId(options = {}) {
  const candidates = [
    options.sessionId,
    process.env.ARGO_QEA_SESSION_ID,
    process.env.PAPERCLIP_SESSION_ID,
    process.env.OPENCODE_SESSION_ID,
  ];
  for (const candidate of candidates) {
    const value = text(candidate).trim();
    if (value) return value;
  }
  return '';
}
function qeaSessionKey(options = {}) {
  const sessionId = resolveQeaSessionId(options);
  return sessionId ? crypto.createHash('sha256').update(sessionId).digest('hex').slice(0, 16) : '';
}
function snapshotCacheKey(file, revision, sessionKey = '') {
  return path.resolve(file) + '|' + (sessionKey ? sessionKey + '|' : '') + revision;
}
function cacheSnapshot(file, revision, snapshot, sessionKey = '') {
  snapshotCache.set(snapshotCacheKey(file, revision, sessionKey), snapshot);
  while (snapshotCache.size > MAX_CACHED_SNAPSHOTS) {
    const oldest = snapshotCache.keys().next().value;
    snapshotCache.delete(oldest);
  }
}
function sessionCacheRoot(file) {
  return path.join(path.dirname(path.resolve(file)), '.argo', 'temp', 'qea-session-cache');
}
function sessionCacheDir(file, sessionKey) {
  return path.join(sessionCacheRoot(file), sessionKey);
}
function draftCacheDir(file, sessionKey) {
  const draftKey = crypto.createHash('sha256').update(path.resolve(file)).digest('hex').slice(0, 16);
  return path.join(sessionCacheDir(file, sessionKey), draftKey);
}
function touchDirectory(dir) {
  try {
    const now = new Date();
    fs.utimesSync(dir, now, now);
  } catch { /* best-effort */ }
}
function pruneSessionRevisions(dir, keepName) {
  const entries = fs.readdirSync(dir)
    .filter((name) => name.endsWith('.json'))
    .map((name) => {
      const full = path.join(dir, name);
      let mtimeMs = 0;
      try { mtimeMs = fs.statSync(full).mtimeMs; } catch { /* ignore */ }
      return { name, full, mtimeMs };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs || a.name.localeCompare(b.name));
  const keep = new Set();
  if (keepName) keep.add(keepName);
  for (const entry of entries) {
    if (keep.size >= MAX_SESSION_CACHE_REVISIONS) break;
    keep.add(entry.name);
  }
  for (const entry of entries) {
    if (!keep.has(entry.name)) {
      try { fs.rmSync(entry.full, { force: true }); } catch { /* ignore */ }
    }
  }
}
function pruneSessionCacheSessions(root, currentSessionKey) {
  const ttlMs = SESSION_CACHE_DEFAULT_TTL_MS;
  const now = Date.now();
  let entries = [];
  try {
    entries = fs.readdirSync(root)
      .map((name) => {
        const full = path.join(root, name);
        try {
          const stat = fs.statSync(full);
          return stat.isDirectory() ? { name, full, mtimeMs: stat.mtimeMs } : null;
        } catch { return null; }
      })
      .filter(Boolean)
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
  } catch { return; }
  entries.forEach((entry, index) => {
    const expired = now - entry.mtimeMs > ttlMs;
    const overflow = index >= MAX_SESSION_CACHE_SESSIONS;
    if (entry.name !== currentSessionKey && (expired || overflow)) {
      try { fs.rmSync(entry.full, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  });
}
function persistSessionSnapshot(file, revision, snapshot, sessionKey) {
  if (!sessionKey) return;
  try {
    const root = sessionCacheRoot(file);
    const dir = draftCacheDir(file, sessionKey);
    fs.mkdirSync(dir, { recursive: true });
    const target = path.join(dir, revision + '.json');
    const now = new Date();
    if (!fs.existsSync(target)) {
      const tmp = target + '.tmp-' + process.pid + '-' + crypto.randomBytes(4).toString('hex');
      fs.writeFileSync(tmp, JSON.stringify(snapshot));
      fs.renameSync(tmp, target);
    } else {
      try { fs.utimesSync(target, now, now); } catch { /* ignore */ }
    }
    touchDirectory(sessionCacheDir(file, sessionKey));
    pruneSessionRevisions(dir, revision + '.json');
    pruneSessionCacheSessions(root, sessionKey);
  } catch { /* best-effort sidecar: never break QEA reads */ }
}
function loadSessionSnapshot(file, revision, sessionKey) {
  if (!sessionKey) return null;
  try {
    const dir = draftCacheDir(file, sessionKey);
    const target = path.join(dir, revision + '.json');
    if (!fs.existsSync(target)) return null;
    const snapshot = JSON.parse(fs.readFileSync(target, 'utf8'));
    if (!snapshot || typeof snapshot !== 'object') return null;
    const now = new Date();
    try { fs.utimesSync(target, now, now); } catch { /* ignore */ }
    touchDirectory(sessionCacheDir(file, sessionKey));
    return snapshot;
  } catch { return null; }
}
function clearSessionCache(file, sessionKey) {
  if (!sessionKey) throw new Error('sessionId (or ARGO_QEA_SESSION_ID) is required to endSession');
  let cleared = 0;
  const dir = sessionCacheDir(file, sessionKey);
  try {
    if (fs.existsSync(dir)) {
      const countFiles = (current) => {
        let count = 0;
        for (const name of fs.readdirSync(current)) {
          const full = path.join(current, name);
          try {
            if (fs.statSync(full).isDirectory()) count += countFiles(full);
            else count += 1;
          } catch { /* ignore */ }
        }
        return count;
      };
      cleared += countFiles(dir);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  } catch { /* ignore */ }
  for (const key of [...snapshotCache.keys()]) {
    if (key.includes('|' + sessionKey + '|')) {
      snapshotCache.delete(key);
      cleared += 1;
    }
  }
  return cleared;
}
function lookupBaseline(file, revision, sessionKey) {
  const memory = snapshotCache.get(snapshotCacheKey(file, revision, sessionKey));
  if (memory) return { snapshot: memory, source: 'memory' };
  const persisted = loadSessionSnapshot(file, revision, sessionKey);
  if (persisted) {
    cacheSnapshot(file, revision, persisted, sessionKey);
    return { snapshot: persisted, source: 'session-sidecar' };
  }
  return null;
}
function snapshotForDb(db, file, options = {}) {
  const mapping = options.typeMapping;
  const pkgRows = db.prepare('SELECT Package_ID,Parent_ID,Name,Notes,ea_guid FROM t_package ORDER BY Package_ID').all();
  const pkgGuidById = new Map(pkgRows.map((r) => [Number(r.Package_ID), r.ea_guid]));
  const packages = {};
  for (const r of pkgRows) {
    packages[r.ea_guid] = {
      ea_guid: r.ea_guid,
      name: r.Name || '',
      description: r.Notes || '',
      parentGuid: r.Parent_ID ? (pkgGuidById.get(Number(r.Parent_ID)) || null) : null,
    };
  }
  const objRows = db.prepare('SELECT Object_ID,ea_guid,Name FROM t_object').all();
  const objGuidById = new Map(objRows.map((r) => [Number(r.Object_ID), r]));
  const canonicalElementIds = new Set(db.prepare("SELECT DISTINCT Object_ID FROM t_objectproperties WHERE Property='schema_id'").all().map((r) => Number(r.Object_ID)));
  const canonicalRelationshipIds = new Set(db.prepare("SELECT DISTINCT ElementID FROM t_connectortag WHERE Property='schema_id'").all().map((r) => Number(r.ElementID)));
  const elements = {};
  for (const row of db.prepare('SELECT * FROM t_object ORDER BY Name,ea_guid').all()) {
    if (canonicalElementIds.has(Number(row.Object_ID))) continue;
    const parent = row.ParentID ? objGuidById.get(Number(row.ParentID)) : null;
    elements[row.ea_guid] = {
      ea_guid: row.ea_guid,
      name: row.Name || '',
      type: canonicalType(mapping, 'elements', row.Stereotype, row.Object_Type),
      description: row.Note || '',
      status: row.Status || '',
      alias: row.Alias || '',
      packageGuid: row.Package_ID ? (pkgGuidById.get(Number(row.Package_ID)) || null) : null,
      parentGuid: parent ? parent.ea_guid : null,
      attributes: modelAttributes(db, row.Object_ID),
      taggedValues: objectTags(db, row.Object_ID),
    };
  }
  const relationships = {};
  for (const row of db.prepare('SELECT * FROM t_connector ORDER BY Name,ea_guid').all()) {
    if (canonicalRelationshipIds.has(Number(row.Connector_ID))) continue;
    const source = objGuidById.get(Number(row.Start_Object_ID));
    const target = objGuidById.get(Number(row.End_Object_ID));
    relationships[row.ea_guid] = {
      ea_guid: row.ea_guid,
      name: row.Name || '',
      type: canonicalType(mapping, 'relationships', row.Stereotype, row.Connector_Type),
      description: row.Notes || '',
      direction: row.Direction || '',
      sourceGuid: source ? source.ea_guid : null,
      targetGuid: target ? target.ea_guid : null,
      attributes: connectorTags(db, row.Connector_ID),
    };
  }
  const diagrams = {};
  const placements = {};
  const routes = {};
  for (const row of db.prepare('SELECT * FROM t_diagram ORDER BY Name,ea_guid').all()) {
    if (isCanonicalDiagram(db, row)) continue;
    const memberRows = db.prepare('SELECT o.ea_guid AS guid FROM t_diagramobjects d JOIN t_object o ON o.Object_ID=d.Object_ID WHERE d.Diagram_ID=? ORDER BY d.Sequence').all(row.Diagram_ID);
    const linkRows = db.prepare('SELECT c.ea_guid AS guid FROM t_diagramlinks dl JOIN t_connector c ON c.Connector_ID=dl.ConnectorID WHERE dl.DiagramID=? ORDER BY c.Name,c.ea_guid').all(row.Diagram_ID);
    diagrams[row.ea_guid] = {
      ea_guid: row.ea_guid,
      name: row.Name || '',
      type: row.Diagram_Type || '',
      stereotype: row.Stereotype || '',
      description: row.Notes || '',
      packageGuid: row.Package_ID ? (pkgGuidById.get(Number(row.Package_ID)) || null) : null,
      members: [...new Set(memberRows.map((r) => r.guid))],
      links: [...new Set(linkRows.map((r) => r.guid))],
    };
    for (const p of db.prepare(
      'SELECT o.ea_guid AS object_guid, d.RectLeft AS left, d.RectTop AS top, d.RectRight AS right, d.RectBottom AS bottom ' +
      'FROM t_diagramobjects d JOIN t_object o ON o.Object_ID=d.Object_ID WHERE d.Diagram_ID=?'
    ).all(row.Diagram_ID)) {
      placements[row.ea_guid + '|' + p.object_guid] = {
        diagramGuid: row.ea_guid,
        elementGuid: p.object_guid,
        geometry: { left: Number(p.left), top: Number(p.top), right: Number(p.right), bottom: Number(p.bottom) },
      };
    }
    for (const l of db.prepare(
      'SELECT c.ea_guid AS connector_guid, dl.Path AS path, dl.Geometry AS geometry ' +
      'FROM t_diagramlinks dl JOIN t_connector c ON c.Connector_ID=dl.ConnectorID WHERE dl.DiagramID=?'
    ).all(row.Diagram_ID)) {
      routes[row.ea_guid + '|' + l.connector_guid] = {
        diagramGuid: row.ea_guid,
        relationshipGuid: l.connector_guid,
        path: text(l.path),
        geometry: text(l.geometry),
      };
    }
  }
  const snapshot = { packages, elements, relationships, diagrams, placements, routes };
  const revision = crypto.createHash('sha1').update(JSON.stringify(snapshot)).digest('hex').slice(0, 16);
  const sessionKey = qeaSessionKey(options);
  cacheSnapshot(file, revision, snapshot, sessionKey);
  persistSessionSnapshot(file, revision, snapshot, sessionKey);
  return { revision, snapshot };
}
function readDraftSnapshot(file, request = {}, options = {}) {
  return withDb(file, db => snapshotForDb(db, file, options));
}
function diffArrayField(previous, next) {
  const before = Array.isArray(previous) ? previous : [];
  const after = Array.isArray(next) ? next : [];
  const keyOf = (item) => JSON.stringify(item);
  const beforeKeys = new Set(before.map(keyOf));
  const afterKeys = new Set(after.map(keyOf));
  const added = after.filter((item) => !beforeKeys.has(keyOf(item)));
  const removed = before.filter((item) => !afterKeys.has(keyOf(item)));
  const commonBefore = before.filter((item) => afterKeys.has(keyOf(item))).map(keyOf);
  const commonAfter = after.filter((item) => beforeKeys.has(keyOf(item))).map(keyOf);
  const delta = { added, removed };
  if (JSON.stringify(commonBefore) !== JSON.stringify(commonAfter)) delta.order = after;
  return delta;
}
function diffChangedFields(previous, next) {
  const changes = {};
  const keys = new Set([...Object.keys(previous || {}), ...Object.keys(next || {})]);
  for (const key of keys) {
    if (key === 'ea_guid') continue;
    const before = previous ? previous[key] : undefined;
    const after = next ? next[key] : undefined;
    if (JSON.stringify(before) !== JSON.stringify(after)) {
      changes[key] = Array.isArray(before) || Array.isArray(after)
        ? diffArrayField(before, after)
        : {
            from: before === undefined ? null : before,
            to: after === undefined ? null : after,
          };
    }
  }
  return changes;
}
function snapshotChanges(previous, current) {
  const added = [];
  const updated = [];
  const removed = [];
  const sections = [
    ['packages', 'package'],
    ['elements', 'element'],
    ['relationships', 'relationship'],
    ['diagrams', 'diagram'],
    ['placements', 'layout-element'],
    ['routes', 'layout-relationship'],
  ];
  const identityOf = (section, item) => {
    if (section === 'placements') return { diagramGuid: item.diagramGuid, elementGuid: item.elementGuid };
    if (section === 'routes') return { diagramGuid: item.diagramGuid, relationshipGuid: item.relationshipGuid };
    return { ea_guid: item.ea_guid };
  };
  const nameOf = (section, item, snapshot) => {
    if (section === 'placements') return snapshot?.elements?.[item.elementGuid]?.name || null;
    if (section === 'routes') return snapshot?.relationships?.[item.relationshipGuid]?.name || null;
    return item.name || null;
  };
  for (const [section, kind] of sections) {
    const before = previous?.[section] || {};
    const after = current?.[section] || {};
    for (const [key, item] of Object.entries(after)) {
      if (!Object.prototype.hasOwnProperty.call(before, key)) {
        const entry = { kind, ...identityOf(section, item), name: nameOf(section, item, current) };
        if (section === 'elements') {
          entry.type = item.type;
          if (item.description) entry.description = item.description;
          if (item.status) entry.status = item.status;
        } else if (section === 'relationships') {
          entry.type = item.type;
          entry.sourceGuid = item.sourceGuid;
          entry.targetGuid = item.targetGuid;
          if (item.description) entry.description = item.description;
        } else if (section === 'diagrams') {
          entry.type = item.type;
          entry.packageGuid = item.packageGuid;
        } else if (section === 'placements') {
          entry.geometry = item.geometry;
        } else if (section === 'routes') {
          entry.path = item.path;
          entry.geometry = item.geometry;
        } else if (section === 'packages') {
          if (item.description) entry.description = item.description;
        }
        added.push(entry);
      } else if (JSON.stringify(before[key]) !== JSON.stringify(item)) {
        updated.push({
          kind,
          ...identityOf(section, item),
          name: nameOf(section, item, current) || nameOf(section, before[key], previous),
          changes: diffChangedFields(before[key], item),
        });
      }
    }
    for (const [key, item] of Object.entries(before)) {
      if (!Object.prototype.hasOwnProperty.call(after, key)) {
        removed.push({ kind, ...identityOf(section, item), name: nameOf(section, item, previous) });
      }
    }
  }
  return { added, updated, removed };
}
function isLayoutChangeKind(kind) {
  return kind === 'layout-element' || kind === 'layout-relationship';
}
function filterChangesByIncludeLayout(changes, includeLayout) {
  if (includeLayout) return { changes, layoutChangesOmitted: 0 };
  const filtered = { added: [], updated: [], removed: [] };
  let layoutChangesOmitted = 0;
  for (const bucket of ['added', 'updated', 'removed']) {
    for (const entry of changes[bucket] || []) {
      if (isLayoutChangeKind(entry.kind)) layoutChangesOmitted += 1;
      else filtered[bucket].push(entry);
    }
  }
  return { changes: filtered, layoutChangesOmitted };
}
function readChanges(file, request = {}, options = {}) {
  const sessionKey = qeaSessionKey(options);
  if (request.endSession === true) {
    const cleared = clearSessionCache(file, sessionKey);
    return json('passed', { sessionEnded: true, cleared });
  }
  const since = text(request.since).trim();
  const includeLayout = request.includeLayout !== false;
  return withDb(file, db => {
    const { revision, snapshot } = snapshotForDb(db, file, options);
    const summary = {
      packages: Object.keys(snapshot.packages).length,
      elements: Object.keys(snapshot.elements).length,
      relationships: Object.keys(snapshot.relationships).length,
      diagrams: Object.keys(snapshot.diagrams).length,
    };
    if (since && since === revision) {
      return json('passed', {
        draftRevision: revision,
        since,
        baselineKnown: true,
        baselineSource: 'revision-match',
        reset: false,
        unchanged: true,
        semanticUnchanged: true,
        includeLayout,
        layoutChangesOmitted: 0,
        summary,
        changes: { added: [], updated: [], removed: [] },
      });
    }
    const baseline = since ? lookupBaseline(file, since, sessionKey) : null;
    if (!baseline) {
      return json('passed', {
        draftRevision: revision,
        since: since || null,
        baselineKnown: false,
        reset: Boolean(since),
        unchanged: false,
        summary,
        changes: null,
        hint: 'no cached baseline for since; run a budgeted first scan with qea_read_model(kind="package", detail="digest", budgetTokens=<n>) and adopt its draftRevision as the session cursor (no human confirmation needed). For cross-process continuity within one logical session, pass the same sessionId (or set ARGO_QEA_SESSION_ID) on the calls that produce and consume the cursor.',
      });
    }
    const { changes, layoutChangesOmitted } = filterChangesByIncludeLayout(snapshotChanges(baseline.snapshot, snapshot), includeLayout);
    const semanticUnchanged = changes.added.length === 0 && changes.updated.length === 0 && changes.removed.length === 0;
    return json('passed', {
      draftRevision: revision,
      since,
      baselineKnown: true,
      baselineSource: baseline.source,
      reset: false,
      unchanged: false,
      semanticUnchanged,
      includeLayout,
      layoutChangesOmitted,
      summary,
      changes,
    });
  });
}

function ensureDraftTarget(db, kind, row) {
  const canonical = kind === 'element' ? isCanonicalElement(db,row.Object_ID) : isCanonicalRelationship(db,row.Connector_ID);
  if (canonical) throw new Error('canonical-owned QEA object is read-only through this interface; update the canonical graph with ARGO and let projection refresh QEA');
}
function ensureDraftDiagram(db, row) {
  if (isCanonicalDiagram(db, row)) throw new Error('canonical-owned QEA object is read-only through this interface; update the canonical graph with ARGO and let projection refresh QEA');
}
function computeDiagramPlacement(db, diagramId, newObjectIds) {
  const rows = db.prepare('SELECT Object_ID, RectLeft, RectTop, RectRight, RectBottom FROM t_diagramobjects WHERE Diagram_ID=? ORDER BY Sequence').all(diagramId);
  const pinned = {};
  const nodes = [];
  const nodeSeen = new Set();
  for (const row of rows) {
    const id = String(Number(row.Object_ID));
    if (nodeSeen.has(id)) continue;
    nodeSeen.add(id);
    nodes.push({ id });
    const rect = layout.rectLoose({ left: row.RectLeft, top: row.RectTop, right: row.RectRight, bottom: row.RectBottom });
    if (rect) pinned[id] = rect;
  }
  const newIds = [];
  for (const rawId of newObjectIds) {
    const id = String(Number(rawId));
    if (nodeSeen.has(id)) continue;
    nodeSeen.add(id);
    newIds.push(id);
    nodes.push({ id });
  }
  const edges = db.prepare(
    'SELECT c.Start_Object_ID AS source, c.End_Object_ID AS target FROM t_diagramlinks dl JOIN t_connector c ON c.Connector_ID=dl.ConnectorID WHERE dl.DiagramID=?'
  ).all(diagramId).map((row) => ({ source: String(Number(row.source)), target: String(Number(row.target)) }))
    .filter((edge) => nodeSeen.has(edge.source) && nodeSeen.has(edge.target));
  const result = layout.layoutDiagramNodes({ nodes, edges, pinned, mode: 'preserve' });
  const placements = {};
  for (const id of newIds) placements[id] = result.positions[id];
  return placements;
}
function diagramMemberGeometry(db, diagramRow) {
  return db.prepare(
    'SELECT o.ea_guid AS ea_guid, o.Name AS name, d.RectLeft AS left, d.RectTop AS top, d.RectRight AS right, d.RectBottom AS bottom ' +
    'FROM t_diagramobjects d JOIN t_object o ON o.Object_ID=d.Object_ID WHERE d.Diagram_ID=? ORDER BY d.Sequence'
  ).all(diagramRow.Diagram_ID).map((row) => ({
    ea_guid: text(row.ea_guid),
    name: text(row.name),
    geometry: { left: Number(row.left), top: Number(row.top), right: Number(row.right), bottom: Number(row.bottom) },
  }));
}
function assertDeleteAcknowledged(mutation, entity) {
  if(mutation.acknowledgeLoss!==true) throw new Error(`${entity} removal is destructive; set acknowledgeLoss=true after reviewing the object`);
}
function assertLosslessText(previous, next, mutation, field) {
  const loss = losslessWriteGate.detectTextLoss(previous, next);
  const hasLoss = loss.removedSegments.length > 0 || loss.structuredTokensRemoved.length > 0;
  if (!hasLoss) return;
  const major = loss.removedChars > losslessWriteGate.MAJOR_REMOVED_CHARS
    || (loss.oldChars > losslessWriteGate.MAJOR_REMOVED_CHARS && loss.ratio > losslessWriteGate.MAJOR_REMOVED_RATIO);
  const acknowledged = mutation.acknowledgeLoss === true
    && (!major || text(mutation.lossJustification).trim() !== '');
  if (acknowledged) return;
  const why = major && !text(mutation.lossJustification).trim() ? ' (major loss requires a non-empty lossJustification)' : '';
  throw new Error(`${field} would remove ${loss.removedChars} char(s) / ${loss.removedSegments.length} line(s)${why}; set acknowledgeLoss=true after reviewing the old value`);
}
function addElement(db, mutation) {
  const pkg=packageByGuid(db,mutation.packageGuid), e=mutation.element||{};
  if (!text(e.name)||!text(e.type)) throw new Error('addElement requires element.name and element.type');
  if(mutation.ontology&&!mutation.ontology.isSupportedElementType(e.type)) throw new Error('element type is not declared by the workspace ontology: '+e.type);
  const mapped=mutation.typeMapping?.elements?.[e.type];
  if(mutation.typeMapping?.enabled&&!mapped) throw new Error('EA MDG mapping has no element type: '+e.type);
  const type=mapped?.stereotype||canonicalArchimateType(e.type);
  const id=guid();
  const result=db.prepare('INSERT INTO t_object (Object_Type,Name,Alias,Note,Package_ID,Stereotype,Status,ea_guid) VALUES (?,?,?,?,?,?,?,?)')
    .run(mapped?.baseType||elementObjectType(e.type),text(e.name),text(e.alias),text(e.description),pkg.Package_ID,type,text(e.status)||'Proposed',id);
  let placedGeometry = null;
  if(mutation.diagramGuid){
    const d=diagramByGuid(db,mutation.diagramGuid);
    const objectId=Number(result.lastInsertRowid);
    const bounds = mutation.geometry !== undefined && mutation.geometry !== null
      ? layout.normalizeRect(mutation.geometry)
      : computeDiagramPlacement(db, d.Diagram_ID, [objectId])[String(objectId)];
    db.prepare('INSERT INTO t_diagramobjects (Diagram_ID,Object_ID,RectLeft,RectTop,RectRight,RectBottom,Sequence) VALUES (?,?,?,?,?,?,?)').run(d.Diagram_ID,objectId,bounds.left,bounds.top,bounds.right,bounds.bottom,9999);
    placedGeometry = bounds;
  }
  return {element:{ea_guid:id,name:text(e.name),type:text(e.type),description:text(e.description),status:text(e.status)||'Proposed',packageGuid:pkg.ea_guid,provenance:'qea-working-model',...(placedGeometry ? { geometry: placedGeometry } : {})}};
}
function updateElement(db, mutation) {
  const row=objectByGuid(db,mutation.guid); ensureDraftTarget(db,'element',row);
  const allowed={name:'Name',description:'Note',status:'Status',alias:'Alias'};
  const patch=mutation.patch||{}; const set=[]; const args=[];
  for (const [key,column] of Object.entries(allowed)) if (Object.hasOwn(patch,key)) {
    if(key==='name'||key==='description') assertLosslessText(row[column],patch[key],mutation,'element.'+key);
    set.push(column+'=?'); args.push(text(patch[key]));
  }
  if (!set.length) throw new Error('updateElement patch must include name, description, status, or alias');
  db.prepare('UPDATE t_object SET '+set.join(',')+' WHERE Object_ID=?').run(...args,row.Object_ID);
  return {element:objectSemantic(db,objectByGuid(db,mutation.guid),mutation.typeMapping)};
}
function addRelationship(db, mutation) {
  const r=mutation.relationship||{};
  if (!text(r.name)||!text(r.type)||!r.sourceGuid||!r.targetGuid) throw new Error('addRelationship requires name, type, sourceGuid, and targetGuid');
  const source=objectByGuid(db,r.sourceGuid), target=objectByGuid(db,r.targetGuid);
  const sourceType=canonicalType(mutation.typeMapping,'elements',source.Stereotype,source.Object_Type);
  const targetType=canonicalType(mutation.typeMapping,'elements',target.Stereotype,target.Object_Type);
  if(mutation.ontology){
    if(!mutation.ontology.isSupportedRelationshipType(r.type)) throw new Error('relationship type is not declared by the workspace ontology: '+r.type);
    const errors=mutation.ontology.validateRelationshipEndpointTypes({id:'qea-draft',type:r.type},{name:source.Name,type:sourceType},{name:target.Name,type:targetType});
    if(errors.length) throw new Error(errors.join('; '));
  }
  const mdg=mutation.typeMapping?.relationships?.[r.type];
  if(mutation.typeMapping?.enabled&&!mdg) throw new Error('EA MDG mapping has no relationship type: '+r.type);
  const baseRelation=relationshipMap(r.type);
  const mapped=mdg?{connectorType:mdg.baseType,direction:mdg.direction||baseRelation.direction,sourceIsAggregate:mdg.sourceIsAggregate??baseRelation.sourceIsAggregate}:baseRelation, id=guid();
  const result=db.prepare('INSERT INTO t_connector (Name,Direction,Notes,Connector_Type,Stereotype,Start_Object_ID,End_Object_ID,SourceIsAggregate,DestIsAggregate,ea_guid) VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run(text(r.name),mapped.direction||'Source -> Destination',text(r.description),mapped.connectorType,mdg?.stereotype||canonicalArchimateType(r.type),source.Object_ID,target.Object_ID,Number(mapped.sourceIsAggregate||0),0,id);
  if(mutation.diagramGuid){
    const d=diagramByGuid(db,mutation.diagramGuid);
    db.prepare('INSERT INTO t_diagramlinks (DiagramID,ConnectorID,Geometry,Style,Hidden,Path) VALUES (?,?,?, ?,0,?)').run(d.Diagram_ID,Number(result.lastInsertRowid),'','','');
  }
  return {relationship:{ea_guid:id,name:text(r.name),type:text(r.type),description:text(r.description),source:{ea_guid:source.ea_guid,name:source.Name},target:{ea_guid:target.ea_guid,name:target.Name},provenance:'qea-working-model'}};
}
function updateRelationship(db, mutation) {
  const row=relationshipByGuid(db,mutation.guid); ensureDraftTarget(db,'relationship',row);
  const allowed={name:'Name',description:'Notes'}; const set=[],args=[];
  for(const [key,column] of Object.entries(allowed)) if(Object.hasOwn(mutation.patch||{},key)){
    if(key==='name'||key==='description') assertLosslessText(row[column],mutation.patch[key],mutation,'relationship.'+key);
    set.push(column+'=?');args.push(text(mutation.patch[key]));
  }
  if(!set.length) throw new Error('updateRelationship patch must include name or description');
  db.prepare('UPDATE t_connector SET '+set.join(',')+' WHERE Connector_ID=?').run(...args,row.Connector_ID);
  return {relationship:relationshipSemantic(db,relationshipByGuid(db,mutation.guid),mutation.typeMapping)};
}
function removeRelationship(db, mutation) {
  const row=relationshipByGuid(db,mutation.guid);
  ensureDraftTarget(db,'relationship',row);
  assertDeleteAcknowledged(mutation,'relationship');
  const deleted=relationshipSemantic(db,row,mutation.typeMapping);
  db.prepare('DELETE FROM t_diagramlinks WHERE ConnectorID=?').run(row.Connector_ID);
  db.prepare('DELETE FROM t_connectorconstraint WHERE ConnectorID=?').run(row.Connector_ID);
  db.prepare('DELETE FROM t_connectortag WHERE ElementID=?').run(row.Connector_ID);
  db.prepare('DELETE FROM t_connector WHERE Connector_ID=?').run(row.Connector_ID);
  return {deleted};
}
function removeElement(db, mutation) {
  const row=objectByGuid(db,mutation.guid);
  ensureDraftTarget(db,'element',row);
  assertDeleteAcknowledged(mutation,'element');
  const connected=db.prepare('SELECT COUNT(*) AS count FROM t_connector WHERE Start_Object_ID=? OR End_Object_ID=?').get(row.Object_ID,row.Object_ID).count;
  if(Number(connected)>0) throw new Error('element still has relationships; remove those relationships first');
  const deleted=objectSemantic(db,row,mutation.typeMapping);
  db.prepare('DELETE FROM t_diagramobjects WHERE Object_ID=?').run(row.Object_ID);
  db.prepare('DELETE FROM t_attribute WHERE Object_ID=?').run(row.Object_ID);
  db.prepare('DELETE FROM t_objecttests WHERE Object_ID=?').run(row.Object_ID);
  db.prepare('DELETE FROM t_objectproperties WHERE Object_ID=?').run(row.Object_ID);
  db.prepare('DELETE FROM t_object WHERE Object_ID=?').run(row.Object_ID);
  return {deleted};
}
function addDiagram(db, mutation) {
  const pkg=packageByGuid(db,mutation.packageGuid), d=mutation.diagram||{};
  if(!text(d.name)) throw new Error('addDiagram requires diagram.name');
  const id=guid();
  const stereotype=text(d.stereotype)||text(mutation.typeMapping?.diagramStereotype);
  const result=db.prepare('INSERT INTO t_diagram (Package_ID,Diagram_Type,Name,Notes,Stereotype,ea_guid) VALUES (?,?,?,?,?,?)').run(pkg.Package_ID,text(d.type)||'Logical',text(d.name),text(d.description),stereotype,id);
  return {diagram:{ea_guid:id,name:text(d.name),type:text(d.type)||'Logical',stereotype,description:text(d.description),packageGuid:pkg.ea_guid,provenance:'qea-working-model',elements:[],relationships:[]}};
}
function updateDiagram(db, mutation) {
  const row=requireDiagramTarget(db,mutation,'updateDiagram');
  ensureDraftDiagram(db, row);
  const allowed={name:'Name',description:'Notes',type:'Diagram_Type',stereotype:'Stereotype'};const set=[],args=[];
  for(const [key,column] of Object.entries(allowed)) if(Object.hasOwn(mutation.patch||{},key)){
    if(key==='name'||key==='description') assertLosslessText(row[column],mutation.patch[key],mutation,'diagram.'+key);
    set.push(column+'=?');args.push(text(mutation.patch[key]));
  }
  if(!set.length) throw new Error('updateDiagram patch must include name, description, type, or stereotype');
  db.prepare('UPDATE t_diagram SET '+set.join(',')+' WHERE Diagram_ID=?').run(...args,row.Diagram_ID);
  return {diagram:diagramSemantic(db,diagramByGuid(db,row.ea_guid),mutation.typeMapping)};
}
function removeDiagram(db, mutation) {
  const row=requireDiagramTarget(db,mutation,'removeDiagram');
  ensureDraftDiagram(db, row);
  assertDeleteAcknowledged(mutation,'diagram');
  const deleted=diagramSemantic(db,row,mutation.typeMapping);
  db.prepare('DELETE FROM t_diagramlinks WHERE DiagramID=?').run(row.Diagram_ID);
  db.prepare('DELETE FROM t_diagramobjects WHERE Diagram_ID=?').run(row.Diagram_ID);
  db.prepare('DELETE FROM t_diagram WHERE Diagram_ID=?').run(row.Diagram_ID);
  return {deleted};
}
function addExistingElementToDiagram(db, mutation) {
  const d = diagramByGuid(db, mutation.diagramGuid);
  const row = objectByGuid(db, mutation.guid);
  const geometry = mutation.geometry || {};
  const existing = db.prepare('SELECT rowid AS row_id, RectLeft, RectTop, RectRight, RectBottom FROM t_diagramobjects WHERE Diagram_ID=? AND Object_ID=?').get(d.Diagram_ID, row.Object_ID);
  if (existing) {
    let updated = false;
    if (mutation.geometry) {
      const bounds = layout.normalizeRect({
        left: geometry.left ?? existing.RectLeft,
        top: geometry.top ?? existing.RectTop,
        right: geometry.right ?? existing.RectRight,
        bottom: geometry.bottom ?? existing.RectBottom,
      });
      db.prepare('UPDATE t_diagramobjects SET RectLeft=?,RectTop=?,RectRight=?,RectBottom=? WHERE rowid=?').run(bounds.left, bounds.top, bounds.right, bounds.bottom, existing.row_id);
      updated = true;
    }
    return { diagram: { ea_guid: d.ea_guid, name: d.Name }, element: objectSemantic(db, row, mutation.typeMapping), created: false, updated };
  }
  const bounds = mutation.geometry !== undefined && mutation.geometry !== null
    ? layout.normalizeRect(mutation.geometry)
    : computeDiagramPlacement(db, d.Diagram_ID, [Number(row.Object_ID)])[String(Number(row.Object_ID))];
  const maxSequence = db.prepare('SELECT COALESCE(MAX(Sequence), 0) AS max_sequence FROM t_diagramobjects WHERE Diagram_ID=?').get(d.Diagram_ID).max_sequence;
  db.prepare('INSERT INTO t_diagramobjects (Diagram_ID,Object_ID,RectLeft,RectTop,RectRight,RectBottom,Sequence) VALUES (?,?,?,?,?,?,?)').run(d.Diagram_ID, row.Object_ID, bounds.left, bounds.top, bounds.right, bounds.bottom, Number(maxSequence) + 1);
  return { diagram: { ea_guid: d.ea_guid, name: d.Name }, element: objectSemantic(db, row, mutation.typeMapping), created: true, updated: false };
}

function removeExistingElementFromDiagram(db, mutation) {
  const d = diagramByGuid(db, mutation.diagramGuid);
  const row = objectByGuid(db, mutation.guid);
  assertDeleteAcknowledged(mutation, 'diagram element membership');
  const existing = db.prepare('SELECT rowid AS row_id FROM t_diagramobjects WHERE Diagram_ID=? AND Object_ID=?').get(d.Diagram_ID, row.Object_ID);
  if (!existing) throw new Error('element is not a member of this diagram: ' + mutation.guid);
  const removedLinks = db.prepare('SELECT dl.rowid AS row_id, c.ea_guid, c.Name FROM t_diagramlinks dl JOIN t_connector c ON c.Connector_ID=dl.ConnectorID WHERE dl.DiagramID=? AND (c.Start_Object_ID=? OR c.End_Object_ID=?)').all(d.Diagram_ID, row.Object_ID, row.Object_ID);
  for (const link of removedLinks) db.prepare('DELETE FROM t_diagramlinks WHERE rowid=?').run(link.row_id);
  db.prepare('DELETE FROM t_diagramobjects WHERE rowid=?').run(existing.row_id);
  return {
    diagram: { ea_guid: d.ea_guid, name: d.Name },
    removed: { element: objectSemantic(db, row, mutation.typeMapping), relationships: removedLinks.map((link) => ({ ea_guid: link.ea_guid, name: link.Name })) },
  };
}

function addExistingRelationshipToDiagram(db, mutation) {
  const d = diagramByGuid(db, mutation.diagramGuid);
  const row = relationshipByGuid(db, mutation.guid);
  const existing = db.prepare('SELECT rowid AS row_id FROM t_diagramlinks WHERE DiagramID=? AND ConnectorID=?').get(d.Diagram_ID, row.Connector_ID);
  if (existing) return { diagram: { ea_guid: d.ea_guid, name: d.Name }, relationship: relationshipSemantic(db, row, mutation.typeMapping), created: false, endpointsOnDiagram: null };
  db.prepare('INSERT INTO t_diagramlinks (DiagramID,ConnectorID,Geometry,Style,Hidden,Path) VALUES (?,?,?,?,0,?)').run(d.Diagram_ID, Number(row.Connector_ID), '', '', '');
  const startOn = Boolean(db.prepare('SELECT 1 AS ok FROM t_diagramobjects WHERE Diagram_ID=? AND Object_ID=?').get(d.Diagram_ID, Number(row.Start_Object_ID)));
  const endOn = Boolean(db.prepare('SELECT 1 AS ok FROM t_diagramobjects WHERE Diagram_ID=? AND Object_ID=?').get(d.Diagram_ID, Number(row.End_Object_ID)));
  return { diagram: { ea_guid: d.ea_guid, name: d.Name }, relationship: relationshipSemantic(db, row, mutation.typeMapping), created: true, endpointsOnDiagram: startOn && endOn };
}

function removeExistingRelationshipFromDiagram(db, mutation) {
  const d = diagramByGuid(db, mutation.diagramGuid);
  const row = relationshipByGuid(db, mutation.guid);
  assertDeleteAcknowledged(mutation, 'diagram relationship membership');
  const existing = db.prepare('SELECT rowid AS row_id FROM t_diagramlinks WHERE DiagramID=? AND ConnectorID=?').get(d.Diagram_ID, row.Connector_ID);
  if (!existing) throw new Error('relationship is not shown on this diagram: ' + mutation.guid);
  db.prepare('DELETE FROM t_diagramlinks WHERE rowid=?').run(existing.row_id);
  return { diagram: { ea_guid: d.ea_guid, name: d.Name }, deleted: relationshipSemantic(db, row, mutation.typeMapping) };
}

function setDiagramLayout(db, mutation) {
  const d = diagramByGuid(db, mutation.diagramGuid);
  ensureDraftDiagram(db, d);
  const spec = mutation.layout || {};
  const elements = Array.isArray(spec.elements) ? spec.elements : [];
  const relationships = Array.isArray(spec.relationships) ? spec.relationships : [];
  if (!elements.length && !relationships.length) {
    throw new Error('setDiagramLayout requires layout.elements and/or layout.relationships');
  }
  const updatedElements = [];
  for (const entry of elements) {
    if (!entry || !text(entry.guid)) throw new Error('setDiagramLayout element entry requires guid');
    if (entry.geometry === undefined || entry.geometry === null) throw new Error('setDiagramLayout element entry requires geometry');
    const row = objectByGuid(db, entry.guid);
    const placed = db.prepare('SELECT rowid AS row_id FROM t_diagramobjects WHERE Diagram_ID=? AND Object_ID=?').get(d.Diagram_ID, row.Object_ID);
    if (!placed) throw new Error('element is not a member of this diagram: ' + entry.guid);
    const bounds = layout.normalizeRect(entry.geometry);
    db.prepare('UPDATE t_diagramobjects SET RectLeft=?,RectTop=?,RectRight=?,RectBottom=? WHERE rowid=?')
      .run(bounds.left, bounds.top, bounds.right, bounds.bottom, placed.row_id);
    updatedElements.push({ ea_guid: row.ea_guid, name: row.Name, geometry: bounds });
  }
  const updatedRelationships = [];
  for (const entry of relationships) {
    if (!entry || !text(entry.guid)) throw new Error('setDiagramLayout relationship entry requires guid');
    const row = relationshipByGuid(db, entry.guid);
    const link = db.prepare('SELECT rowid AS row_id, Path, Geometry FROM t_diagramlinks WHERE DiagramID=? AND ConnectorID=?').get(d.Diagram_ID, row.Connector_ID);
    if (!link) throw new Error('relationship is not shown on this diagram: ' + entry.guid);
    let pathText = text(link.Path);
    let geometryText = text(link.Geometry);
    if (Object.hasOwn(entry, 'points')) {
      pathText = layout.serializeRoutePoints(entry.points);
    } else if (Object.hasOwn(entry, 'path')) {
      pathText = text(entry.path);
    }
    if (Object.hasOwn(entry, 'geometry')) geometryText = text(entry.geometry);
    db.prepare('UPDATE t_diagramlinks SET Path=?, Geometry=? WHERE rowid=?').run(pathText, geometryText, link.row_id);
    updatedRelationships.push({
      ea_guid: row.ea_guid,
      name: row.Name,
      layout: { path: pathText, points: parseRoutePoints(pathText), edge: parseEdgeToken(geometryText), geometry: geometryText },
    });
  }
  return {
    diagram: { ea_guid: d.ea_guid, name: d.Name },
    elements: updatedElements,
    relationships: updatedRelationships,
  };
}

function layoutDiagram(db, mutation) {
  const d = diagramByGuid(db, mutation.diagramGuid);
  ensureDraftDiagram(db, d);
  const mode = text(mutation.mode) || 'relayout';
  if (mode !== 'relayout' && mode !== 'placeMissing') {
    throw new Error('layoutDiagram mode must be relayout or placeMissing');
  }
  const rows = db.prepare('SELECT rowid AS row_id, Object_ID, RectLeft, RectTop, RectRight, RectBottom FROM t_diagramobjects WHERE Diagram_ID=? ORDER BY Sequence').all(d.Diagram_ID);
  const members = [];
  const seen = new Set();
  for (const row of rows) {
    const oid = Number(row.Object_ID);
    if (seen.has(oid)) continue;
    seen.add(oid);
    members.push(row);
  }
  const memberIds = new Set(members.map((row) => String(Number(row.Object_ID))));
  const edges = db.prepare(
    'SELECT c.Start_Object_ID AS source, c.End_Object_ID AS target FROM t_diagramlinks dl JOIN t_connector c ON c.Connector_ID=dl.ConnectorID WHERE dl.DiagramID=?'
  ).all(d.Diagram_ID).map((row) => ({ source: String(Number(row.source)), target: String(Number(row.target)) }))
    .filter((edge) => memberIds.has(edge.source) && memberIds.has(edge.target));
  const pinned = {};
  const nodes = [];
  for (const row of members) {
    const id = String(Number(row.Object_ID));
    nodes.push({ id });
    if (mode === 'placeMissing') {
      const rect = layout.rectLoose({ left: row.RectLeft, top: row.RectTop, right: row.RectRight, bottom: row.RectBottom });
      if (rect) pinned[id] = rect;
    }
  }
  const result = layout.layoutDiagramNodes({
    nodes,
    edges,
    pinned,
    mode: mode === 'relayout' ? 'relayout' : 'preserve',
  });
  let moved = 0;
  for (const row of members) {
    const id = String(Number(row.Object_ID));
    const pos = result.positions[id];
    if (!pos) continue;
    const current = layout.rectLoose({ left: row.RectLeft, top: row.RectTop, right: row.RectRight, bottom: row.RectBottom });
    if (current && current.left === pos.left && current.top === pos.top && current.right === pos.right && current.bottom === pos.bottom) continue;
    db.prepare('UPDATE t_diagramobjects SET RectLeft=?,RectTop=?,RectRight=?,RectBottom=? WHERE rowid=?')
      .run(pos.left, pos.top, pos.right, pos.bottom, Number(row.row_id));
    moved += 1;
  }
  if (mode === 'relayout') {
    db.prepare("UPDATE t_diagramlinks SET Path='' WHERE DiagramID=? AND Path IS NOT NULL AND Path <> ''").run(d.Diagram_ID);
  }
  const elements = diagramMemberGeometry(db, d);
  const relationshipCount = db.prepare('SELECT COUNT(*) AS count FROM t_diagramlinks WHERE DiagramID=?').get(d.Diagram_ID).count;
  const layoutHealth = layout.layoutHealth({
    elements: elements.map((element) => ({ id: element.ea_guid, geometry: element.geometry })),
    relationshipCount: Number(relationshipCount),
  });
  return {
    diagram: { ea_guid: d.ea_guid, name: d.Name },
    mode,
    moved,
    elements,
    layoutHealth,
  };
}

function applyMutations(file, mutations, options = {}) {
  if(!Array.isArray(mutations)||!mutations.length) throw new Error('mutations must be a non-empty array');
  const payload = withDb(file,db=>{
    const results=[];
    for(const input of mutations){
      const mutation={...input,typeMapping:options.typeMapping,ontology:options.ontology};
      let result;
      switch(mutation.type){
        case 'addElement': result=addElement(db,mutation); break;
        case 'updateElement': result=updateElement(db,mutation); break;
        case 'addRelationship': result=addRelationship(db,mutation); break;
        case 'updateRelationship': result=updateRelationship(db,mutation); break;
        case 'removeRelationship': result=removeRelationship(db,mutation); break;
        case 'removeElement': result=removeElement(db,mutation); break;
        case 'addDiagram': result=addDiagram(db,mutation); break;
        case 'updateDiagram': result=updateDiagram(db,mutation); break;
        case 'removeDiagram': result=removeDiagram(db,mutation); break;
        case 'addExistingElementToDiagram': result=addExistingElementToDiagram(db,mutation); break;
        case 'removeExistingElementFromDiagram': result=removeExistingElementFromDiagram(db,mutation); break;
        case 'addExistingRelationshipToDiagram': result=addExistingRelationshipToDiagram(db,mutation); break;
        case 'removeExistingRelationshipFromDiagram': result=removeExistingRelationshipFromDiagram(db,mutation); break;
        case 'setDiagramLayout': result=setDiagramLayout(db,mutation); break;
        case 'layoutDiagram': result=layoutDiagram(db,mutation); break;
        default: throw new Error('unsupported semantic QEA mutation: '+mutation.type);
      }
      results.push({type:mutation.type,...result});
    }
    return json('passed',{written:!options.dryRun,dryRun:!!options.dryRun,results});
  },true,!!options.dryRun);
  const revision = withDb(file, db => snapshotForDb(db, file, options).revision);
  return { ...payload, draftRevision: revision };
}

module.exports={
  readModel:wrapQeaErrors(readModel),
  applyMutations:wrapQeaErrors(applyMutations),
  readLayout:wrapQeaErrors(readLayout),
  applyLayout:wrapQeaErrors(applyLayout),
  findModel:wrapQeaErrors(findModel),
  readChanges:wrapQeaErrors(readChanges),
  readDraftSnapshot,
  canonicalType,
  classifyQeaError,
};
