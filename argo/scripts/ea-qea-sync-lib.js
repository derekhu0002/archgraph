'use strict';

// EA .qea (SQLite) direct projection library — WP2791.
// Zero third-party deps: node:sqlite (DatabaseSync, Node >=22/24), node:crypto, node:fs.
// Mirrors the ArchiMate->EA mapping conventions of eatool/EA-jsscript/import-from-kg.js
// (Object_Type base + Stereotype archimate name + Alias/ea_guid anchors + schema_view_id
// StyleEx token) while writing through SQLite directly (no EA COM required).
//
// Concurrency model:
//   - PRAGMA busy_timeout = 15000 set on every connection; write phases wrapped in short
//     transactions with a bounded busy retry. Keep EA's own SQLite handle open is fine —
//     SQLite only locks during active transactions, an idle open connection does not block.
//   - Rows are matched by Alias (schema id) / deterministic ea_guid, update-in-place only;
//     existing t_diagramobjects/t_diagramlinks geometry of STILL-VISIBLE members is never
//     rewritten; the membership reconcile only INSERTs missing members and PRUNES stale
//     schema-anchored members whose element/relationship is no longer in the view
//     (pruneMembership, default true). Human-drawn (un-anchored) shapes are never pruned.

const { DatabaseSync } = require('node:sqlite');
const DEBUG = !!process.env.EA_QEA_DEBUG;
const crypto = require('node:crypto');
const layout = require('./ea-diagram-layout.js');

const SYNC_PACKAGE_NAME = 'ArchGraph Sync';
const DIAGRAM_TYPE = 'Logical';
// Attributes/Operations "Show Compartments" (Elements tab) default unchecked: EA stores
// these in t_diagram.PDATA as HideAtts / HideOps (hide compartment = 1). Projected
// diagrams hide both compartments by default while preserving EA's other PDATA tokens.
const DIAGRAM_DISPLAY_DEFAULT = 'HideAtts=1;HideOps=1;';
const META_TABLE = 'kg_sync_meta'; // {kind,key,sha,payload} — Node export/reconcile store
const BUSY_TIMEOUT_MS = 15000;
const CHUNK = 200;

// ---------------------------------------------------------------------------
// ArchiMate -> EA mapping (mirrors import-from-kg.js)
// ---------------------------------------------------------------------------
function normalizeName(value) {
  const text = String(value === null || value === undefined ? '' : value);
  return text.replace(/^ArchiMate[_\s-]*/i, '');
}
function alnum(value) {
  return String(value === null || value === undefined ? '' : value)
    .replace(/&/g, '')
    .replace(/[^A-Za-z0-9]/g, '');
}
function elementStereotype(type) {
  const norm = alnum(normalizeName(type));
  if (norm === '') { return ''; }
  if (norm === 'SystemSoftware') { return 'ArchiMate_SystemSoftware'; }
  if (norm === 'Constraint') { return 'ArchiMate_Constraint'; }
  return norm;
}
const ACTIVITY_ALNUM = new Set([
  'BusinessEvent', 'BusinessProcess', 'BusinessFunction', 'BusinessInteraction',
  'BusinessService', 'ApplicationEvent', 'ApplicationProcess', 'ApplicationFunction',
  'ApplicationInteraction', 'ApplicationService', 'TechnologyEvent',
  'TechnologyProcess', 'TechnologyFunction', 'TechnologyInteraction',
  'TechnologyService', 'ValueStream',
]);
function elementObjectType(type) {
  const norm = alnum(normalizeName(type));
  if (norm === 'ApplicationComponent') { return 'Component'; }
  if (ACTIVITY_ALNUM.has(norm)) { return 'Activity'; }
  if (norm === 'Junction' || norm === 'AndJunction' || norm === 'OrJunction') { return 'Decision'; }
  return 'Class';
}
function canonicalArchimateType(type) {
  const norm = alnum(normalizeName(type));
  return norm; // full ArchiMate name e.g. BusinessActor is carried by Stereotype column
}
function relStereotype(type) {
  return alnum(normalizeName(type));
}
function configuredAggregationKind(entry) {
  if (!entry) return null;
  const raw = typeof entry === 'string' ? entry : (entry.aggregation ?? entry.aggregationKind ?? entry.kind);
  const key = alnum(normalizeName(raw)).toLowerCase();
  if (key === 'strong' || key === 'composition' || key === 'composite' || key === 'compositeatsource') return 'strong';
  if (key === 'weak' || key === 'aggregation' || key === 'aggregate' || key === 'aggregateatsource') return 'weak';
  return null;
}

function resolveRelationshipSemantics(type, eaRelationshipSemantics = null) {
  const norm = alnum(normalizeName(type));
  if (eaRelationshipSemantics && typeof eaRelationshipSemantics === 'object') {
    const targetKey = norm.toLowerCase();
    for (const [entryKey, entryValue] of Object.entries(eaRelationshipSemantics)) {
      if (alnum(normalizeName(entryKey)).toLowerCase() !== targetKey) continue;
      return configuredAggregationKind(entryValue);
    }
  }
  if (norm === 'Composition') return 'strong';
  if (norm === 'Aggregation') return 'weak';
  return null;
}

function relationshipMap(type, eaRelationshipSemantics = null) {
  const norm = alnum(normalizeName(type));
  const meta = { connectorType: 'Association', directed: false, direction: 'Source -> Destination', sourceIsAggregate: 0 };
  const aggregation = resolveRelationshipSemantics(type, eaRelationshipSemantics);
  if (aggregation === 'strong') {
    meta.connectorType = 'Association';
    meta.direction = 'Unspecified';
    meta.sourceIsAggregate = 2;
    return meta;
  }
  if (aggregation === 'weak') {
    meta.connectorType = 'Association';
    meta.direction = 'Unspecified';
    meta.sourceIsAggregate = 1;
    return meta;
  }
  switch (norm) {
    case 'Specialization':
      meta.connectorType = 'Generalization';
      meta.directed = true;
      break;
    case 'Realization':
    case 'Access':
      meta.connectorType = 'Dependency';
      meta.directed = true;
      break;
    case 'Serving':
    case 'Assignment':
      meta.connectorType = 'Association';
      meta.directed = true;
      break;
    case 'Association':
      meta.connectorType = 'Association';
      break;
    case 'Triggering':
    case 'Flow':
    case 'Influence':
      meta.connectorType = 'ControlFlow';
      meta.directed = true;
      break;
    default:
      meta.connectorType = 'Association';
      break;
  }
  return meta;
}
function safeName(name, fallbackId) {
  const n = String(name === null || name === undefined ? '' : name).trim();
  return n !== '' ? n : String(fallbackId === null || fallbackId === undefined ? '' : fallbackId);
}
function deterministicGuid(seed) {
  const h = crypto.createHash('sha1').update(String(seed)).digest('hex');
  return '{' + h.slice(0, 8) + '-' + h.slice(8, 12) + '-' + h.slice(12, 16) + '-' + h.slice(16, 20) + '-' + h.slice(20, 32) + '}';
}
function sha1(text) {
  return crypto.createHash('sha1').update(String(text)).digest('hex');
}

// ---------------------------------------------------------------------------
// Element child mirror (attributes -> t_attribute, testcases -> t_objecttests)
// Mirrors the legacy object-model import (import-from-kg.js applyElementAttributes /
// applyTestcases) so canonical attributes and acceptance tests are visible in EA
// under the element's Attributes / Testing tabs. Canonical-owned fields only:
// run status/results on tests are left untouched on update (EA-side state).
// ---------------------------------------------------------------------------
const MAX_ATTRIBUTE_DEFAULT_LENGTH = 250;
const TEST_CLASS_ACCEPTANCE = 4; // mirrors import-from-kg mapTestTypeToEaClass('Acceptance Test')

function attrRowGuid(elementAlias, name, occurrence) {
  return deterministicGuid('attr:' + elementAlias + ':' + name + '#' + occurrence);
}
function attributeDefaultValue(attr) {
  const value = attr.value === undefined || attr.value === null ? '' : String(attr.value);
  return value.length > MAX_ATTRIBUTE_DEFAULT_LENGTH ? '' : value;
}
function attributeNoteText(attr) {
  const parts = [];
  const value = attr.value === undefined || attr.value === null ? '' : String(attr.value);
  if (value.length > MAX_ATTRIBUTE_DEFAULT_LENGTH) { parts.push(value); }
  if (attr.description !== undefined && attr.description !== null && String(attr.description) !== '') { parts.push(String(attr.description)); }
  if (attr.content !== undefined && attr.content !== null && String(attr.content) !== '') { parts.push(String(attr.content)); }
  return parts.join('\r\n\r\n');
}
function isPersistedAttribute(attr) {
  return !!(attr && typeof attr === 'object' && typeof attr.name === 'string' && attr.name.trim() !== '' && attr.op !== 'remove');
}
function mirrorElementChildren(db, objectId, element, stats) {
  const alias = String(element.id);
  const attrs = (Array.isArray(element.attributes) ? element.attributes : []).filter(isPersistedAttribute);
  if (attrs.length > 0) {
    const existing = db.prepare('SELECT ID, Name, "Default", Notes, ea_guid, Pos FROM t_attribute WHERE Object_ID=?').all(objectId);
    const available = existing.map((r) => ({ ...r }));
    let maxPos = 0;
    for (const r of existing) { const p = Number(r.Pos); if (!Number.isNaN(p) && p > maxPos) { maxPos = p; } }
    const occurrence = {};
    for (const a of attrs) {
      occurrence[a.name] = (occurrence[a.name] || 0) + 1;
      const guid = attrRowGuid(alias, a.name, occurrence[a.name]);
      const notes = attributeNoteText(a);
      const def = attributeDefaultValue(a);
      const idx = available.findIndex((r) => String(r.ea_guid || '') === guid);
      if (idx >= 0) {
        db.prepare('UPDATE t_attribute SET Name=?, Type=?, "Default"=?, Notes=? WHERE ID=?')
          .run(a.name, 'String', def, notes, Number(available[idx].ID));
        available.splice(idx, 1);
        stats.attributesUpdated++;
      } else {
        maxPos += 16;
        db.prepare('INSERT INTO t_attribute (Object_ID, Name, Scope, Type, "Default", Notes, Pos, ea_guid) VALUES (?,?,?,?,?,?,?,?)')
          .run(objectId, a.name, 'Public', 'String', def, notes, maxPos, guid);
        stats.attributesAdded++;
      }
    }
  }
  const tests = Array.isArray(element.testcases) ? element.testcases : [];
  for (const tc of tests) {
    if (!tc || typeof tc.name !== 'string' || tc.name.trim() === '') { continue; }
    const name = tc.name.trim();
    const type = (tc.type !== undefined && tc.type !== null && String(tc.type) !== '') ? String(tc.type) : 'Acceptance Test';
    const notes = tc.description === undefined || tc.description === null ? '' : String(tc.description);
    const input = tc.Input === undefined || tc.Input === null ? '' : String(tc.Input);
    const criteria = tc.acceptanceCriteria === undefined || tc.acceptanceCriteria === null ? '' : String(tc.acceptanceCriteria);
    const existing = db.prepare('SELECT Test FROM t_objecttests WHERE Object_ID=? AND Test=? AND TestClass=?')
      .get(objectId, name, TEST_CLASS_ACCEPTANCE);
    if (existing) {
      db.prepare('UPDATE t_objecttests SET TestType=?, Notes=?, InputData=?, AcceptanceCriteria=? WHERE Object_ID=? AND Test=? AND TestClass=?')
        .run(type, notes, input, criteria, objectId, name, TEST_CLASS_ACCEPTANCE);
      stats.testsUpdated++;
    } else {
      db.prepare('INSERT INTO t_objecttests (Object_ID, Test, TestClass, TestType, Notes, InputData, AcceptanceCriteria, Status, Results) VALUES (?,?,?,?,?,?,?,?,?)')
        .run(objectId, name, TEST_CLASS_ACCEPTANCE, type, notes, input, criteria, 'Proposed', '');
      stats.testsAdded++;
    }
  }
}

// ---------------------------------------------------------------------------
// sqlite helpers
// ---------------------------------------------------------------------------
function openQea(file) {
  const db = new DatabaseSync(file);
  db.exec('PRAGMA busy_timeout=' + BUSY_TIMEOUT_MS);
  db.exec('PRAGMA foreign_keys=OFF');
  return db;
}
function columnNames(db, table) {
  const rows = db.prepare('PRAGMA table_info(' + table + ')').all();
  return rows.map((r) => r.name);
}
function ensureMetaTable(db) {
  db.exec('CREATE TABLE IF NOT EXISTS ' + META_TABLE + ' (kind TEXT NOT NULL, key TEXT NOT NULL, sha TEXT, payload TEXT, PRIMARY KEY(kind,key))');
}
// multi-row INSERT with positional placeholders, chunked
function insertMany(db, table, columns, rows) {
  let inserted = 0;
  if (!rows || rows.length === 0) { return 0; }
  for (let i = 0; i < rows.length; i += CHUNK) {
    const chunk = rows.slice(i, i + CHUNK);
    const colSql = columns.join(', ');
    const valueSql = chunk.map(() => '(' + columns.map(() => '?').join(', ') + ')').join(', ');
    const sql = 'INSERT INTO ' + table + ' (' + colSql + ') VALUES ' + valueSql;
    const params = [];
    for (const r of chunk) { for (const c of columns) { params.push(r[c]); } }
    db.prepare(sql).run(...params);
    inserted += chunk.length;
  }
  return inserted;
}
function updateRow(db, table, setColumns, whereColumn, id, values) {
  const setSql = setColumns.map((c) => c + '=?').join(', ');
  db.prepare('UPDATE ' + table + ' SET ' + setSql + ' WHERE ' + whereColumn + '=?')
    .run(...setColumns.map((c) => values[c]), id);
}
function upsertMeta(db, kind, key, node) {
  const payload = JSON.stringify(node);
  const sh = sha1(payload);
  db.prepare('INSERT INTO ' + META_TABLE + ' (kind,key,sha,payload) VALUES (?,?,?,?) ON CONFLICT(kind,key) DO UPDATE SET sha=excluded.sha, payload=excluded.payload')
    .run(kind, String(key), sh, payload);
  return sh;
}
function readMetaKind(db, kind) {
  const rows = db.prepare('SELECT key, payload FROM ' + META_TABLE + ' WHERE kind=? ORDER BY key').all(kind);
  const out = [];
  for (const r of rows) { try { out.push(JSON.parse(r.payload)); } catch { /* skip corrupt */ } }
  return out;
}
// mark checkpoints
function nowMs() { return Date.now(); }

// ---------------------------------------------------------------------------
// Package anchoring
// ---------------------------------------------------------------------------
function resolveSyncPackage(db, dryRun) {
  let roots = db.prepare('SELECT Package_ID FROM t_package WHERE Parent_ID=0 ORDER BY Package_ID').all();
  if (roots.length === 0) { roots = db.prepare('SELECT Package_ID FROM t_package ORDER BY Package_ID LIMIT 1').all(); }
  const rootId = Number(roots[0].Package_ID);
  let existing = db.prepare('SELECT Package_ID, Name FROM t_package WHERE Parent_ID=? AND Name=?').get(rootId, SYNC_PACKAGE_NAME);
  if (existing) { return { rootId, packageId: Number(existing.Package_ID), created: false }; }
  if (dryRun) { return { rootId, packageId: 0, created: true }; }
  const guid = deterministicGuid('pkg:' + SYNC_PACKAGE_NAME);
  const r = db.prepare('INSERT INTO t_package (Name, Parent_ID, ea_guid, Notes) VALUES (?,?,?,?)').run(SYNC_PACKAGE_NAME, rootId, guid, '');
  return { rootId, packageId: Number(r.lastInsertRowid), created: true };
}
function parseStyleToken(styleEx, key) {
  const text = String(styleEx === null || styleEx === undefined ? '' : styleEx);
  const re = new RegExp('(^|;|\\s)' + key + '=([^;]*)', 'i');
  const m = re.exec(text);
  return m ? m[2] : '';
}
function ensureStyleToken(styleEx, keyValue) {
  // EA rewrites StyleEx with its own tokens and drops unknown ones (e.g. schema_view_id).
  // Re-inject our anchor while preserving EA's formatting tokens so diagram identity
  // stays discoverable on the next sync.
  const text = String(styleEx === null || styleEx === undefined ? '' : styleEx);
  const key = String(keyValue).split('=')[0];
  const existing = parseStyleToken(text, key);
  if (existing !== '') { return text; }
  const token = String(keyValue).indexOf('=') >= 0 ? String(keyValue) + ';' : String(keyValue) + '=;';
  return text ? token + text : token;
}
// Force a StyleEx token to a value (replaces an existing one, else prepends).
// Used for DLKO=1 (the "Freeze Visible" connector-display flag EA persists in the
// diagram's StyleEx): every projected diagram must default to Freeze Visible ON, even
// if EA previously stored DLKO=0 / dropped it after a human unchecked the box.
function setStyleToken(styleEx, key, value) {
  const text = String(styleEx === null || styleEx === undefined ? '' : styleEx);
  const re = new RegExp('(^|;|\\s)' + key + '=[^;]*', 'i');
  if (re.test(text)) { return text.replace(re, (m, pre) => pre + key + '=' + value); }
  const token = key + '=' + value + ';';
  return text ? token + text : token;
}

// ---------------------------------------------------------------------------
// Core sync
// ---------------------------------------------------------------------------
// opts: { dryRun, allowDelete, snapshotDir, pruneMembership }
//   pruneMembership (default true): the incremental membership reconcile is
//   authoritative for schema-anchored members — a shape/connector whose canonical
//   element/relationship is no longer in the view's included_elements/included_relationships
//   is pruned from that diagram. Human-drawn shapes (no schema_id anchor) are never
//   pruned, and still-in-view members keep their geometry untouched.
function isPreviousMappingStereotype(value, legacy, current) {
  if (!value || !legacy || !current) return false;
  const raw = String(value);
  if (raw === current) return false;
  const lower = raw.toLowerCase();
  const suffix = String(legacy).toLowerCase();
  if (lower === suffix) return true;
  if (!lower.endsWith(`_${suffix}`)) return false;
  const prefix = raw.slice(0, raw.length - suffix.length - 1);
  return /^[A-Za-z0-9]{1,20}_[0-9A-Fa-f]{6}(?:_[0-9A-Fa-f]{4})?$/.test(prefix);
}

function migrateLegacyTypeMappingStereotypes(db, typeMapping) {
  if (!typeMapping || !typeMapping.enabled) return { elements: 0, relationships: 0, diagrams: 0 };
  const migrated = { elements: 0, relationships: 0, diagrams: 0 };
  for (const entry of Object.values(typeMapping.elements || {})) {
    const legacy = entry && entry.legacyStereotype;
    if (!legacy || !entry.stereotype || legacy === entry.stereotype) continue;
    const values = db.prepare('SELECT DISTINCT Stereotype FROM t_object WHERE Object_Type=?').all(entry.baseType).map((row) => row.Stereotype);
    for (const value of values) {
      if (!isPreviousMappingStereotype(value, legacy, entry.stereotype)) continue;
      const info = db.prepare('UPDATE t_object SET Stereotype=? WHERE Stereotype=? AND Object_Type=?').run(entry.stereotype, value, entry.baseType);
      migrated.elements += Number(info?.changes || 0);
    }
  }
  for (const entry of Object.values(typeMapping.relationships || {})) {
    const legacy = entry && entry.legacyStereotype;
    if (!legacy || !entry.stereotype || legacy === entry.stereotype) continue;
    const values = db.prepare('SELECT DISTINCT Stereotype FROM t_connector WHERE Connector_Type=?').all(entry.baseType).map((row) => row.Stereotype);
    for (const value of values) {
      if (!isPreviousMappingStereotype(value, legacy, entry.stereotype)) continue;
      const info = db.prepare('UPDATE t_connector SET Stereotype=? WHERE Stereotype=? AND Connector_Type=?').run(entry.stereotype, value, entry.baseType);
      migrated.relationships += Number(info?.changes || 0);
    }
  }
  const legacyDiagram = typeMapping.legacyDiagramStereotype;
  if (legacyDiagram && typeMapping.diagramStereotype && legacyDiagram !== typeMapping.diagramStereotype) {
    const values = db.prepare('SELECT DISTINCT Stereotype FROM t_diagram').all().map((row) => row.Stereotype);
    for (const value of values) {
      if (!isPreviousMappingStereotype(value, legacyDiagram, typeMapping.diagramStereotype)) continue;
      const info = db.prepare('UPDATE t_diagram SET Stereotype=? WHERE Stereotype=?').run(typeMapping.diagramStereotype, value);
      migrated.diagrams += Number(info?.changes || 0);
    }
  }
  return migrated;
}

function syncGraphToQea(graph, qeaPath, opts, transactionDb) {
  const o = opts || {};
  const typeMapping = o.typeMapping && o.typeMapping.enabled ? o.typeMapping : null;
  const pruneMembership = o.pruneMembership !== false;
  const stages = {};
  const stats = {
    added: { elements: 0, relationships: 0, diagrams: 0, diagramObjects: 0, diagramLinks: 0 },
    updated: { elements: 0, relationships: 0, diagrams: 0, diagramObjects: 0 },
    skipped: { elements: 0, relationships: 0, diagrams: 0 },
    removed: { diagramObjects: 0, diagramLinks: 0 },
    deleteCandidates: 0, deleted: 0,
  };
  const t0 = nowMs();
  const db = transactionDb || openQea(qeaPath);
  try {
    ensureMetaTable(db);
    const ownTransaction = !transactionDb && !o.dryRun;
    if (ownTransaction) db.exec('BEGIN IMMEDIATE');
    const finish = ownTransaction && require('./qea-audit').begin(db,'sync',{reason:'增量投影',...o.audit});
    if (!o.dryRun) { migrateLegacyTypeMappingStereotypes(db, typeMapping); }
    stages.package = nowMs();

    const syncPkg = resolveSyncPackage(db, o.dryRun);
    const syncId = syncPkg.packageId;
    stats.syncPackageId = syncId;

    // --- elements ---------------------------------------------------------
    const elemById = new Map();
    for (const e of graph.elements || []) { if (e && e.id !== undefined && e.id !== null) { elemById.set(String(e.id), e); } }
    const existingElems = db.prepare(
      'SELECT Object_ID, Alias, ea_guid, Object_Type, Name, Stereotype, Note, Status, Package_ID, ParentID FROM t_object WHERE Package_ID=?').all(syncId);
    const elemByAlias = new Map();
    const elemByGuid = new Map();
    for (const row of existingElems) {
      if (row.Alias) { elemByAlias.set(String(row.Alias), row); }
      if (row.ea_guid) { elemByGuid.set(String(row.ea_guid), row); }
    }
    const newElems = [];
    const parentOf = {};
    for (const e of graph.elements || []) {
      if (!e || e.id === undefined || e.id === null) { continue; }
      const alias = String(e.id);
      const guid = deterministicGuid('el:' + alias);
      const existing = elemByAlias.get(alias) || elemByGuid.get(guid) || null;
      const parentId = e.parent !== undefined && e.parent !== null && String(e.parent) !== '0' && elemById.has(String(e.parent)) ? parentOf[String(e.parent)] || 0 : 0;
      const mappedType = typeMapping?.elements?.[e.type];
      if (typeMapping && !mappedType) { throw new Error(`EA MDG mapping has no element type: ${e.type}`); }
      const intended = {
        Object_Type: mappedType?.baseType || elementObjectType(e.type),
        Name: safeName(e.name, alias),
        Stereotype: mappedType?.stereotype || elementStereotype(e.type),
        Note: String(e.description === null || e.description === undefined ? '' : e.description),
        Status: String(e.status === null || e.status === undefined ? 'Proposed' : e.status),
        ParentID: parentId || 0,
      };
      if (existing) {
        const changed = intended.Object_Type !== existing.Object_Type || intended.Name !== existing.Name ||
          (intended.Stereotype || '') !== (existing.Stereotype || '') || intended.Note !== (existing.Note || '') ||
          (intended.Status || '') !== (existing.Status || '') || Number(intended.ParentID) !== Number(existing.ParentID || 0);
        if (changed && !o.dryRun) {
          updateRow(db, 't_object', ['Name', 'Stereotype', 'Note', 'Status', 'ParentID'], 'Object_ID', Number(existing.Object_ID), intended);
        }
        stats[changed ? 'updated' : 'skipped'].elements++;
        parentOf[alias] = Number(existing.Object_ID);
      } else {
        newElems.push({ ...intended, Alias: alias, ea_guid: guid, Package_ID: syncId });
        stats.added.elements++;
      }
    }
    // batch insert new elements (ParentID refined below) then read ids
    if (newElems.length > 0) {
      if (!o.dryRun) {
        insertMany(db, 't_object', ['Object_Type', 'Name', 'Stereotype', 'Note', 'Status', 'Alias', 'ea_guid', 'Package_ID', 'ParentID'], newElems);
      }
      for (const row of newElems) { parentOf[row.Alias] = row.Alias; } // placeholder; resolved by readback
    }
    // resolve real Object_ID for new elements + parents
    const aliasToId = new Map();
    if (!o.dryRun) {
      const aliases = newElems.map((r) => r.Alias);
      const readback = [];
      for (let i = 0; i < aliases.length; i += 200) {
        const part = aliases.slice(i, i + 200);
        const marks = part.map(() => '?').join(',');
        const rows = db.prepare('SELECT Object_ID, Alias FROM t_object WHERE Alias IN (' + marks + ')').all(...part);
        readback.push(...rows);
      }
      for (const r of readback) { aliasToId.set(String(r.Alias), Number(r.Object_ID)); }
    } else {
      for (const r of newElems) { aliasToId.set(r.Alias, -1); }
    }
    // second pass: set ParentID where the parent is a new element
    if (newElems.length > 0 && !o.dryRun) {
      for (const e of graph.elements || []) {
        if (!e || e.id === undefined || e.id === null) { continue; }
        const alias = String(e.id);
        const pid = aliasToId.get(alias);
        if (pid === undefined) { continue; }
        const parentNode = e.parent !== undefined && e.parent !== null && elemById.get(String(e.parent)) ? elemById.get(String(e.parent)) : null;
        if (!parentNode) { continue; }
        const parentRowId = (function () {
          const a = String(e.parent);
          const ex = elemByAlias.get(a) || elemByGuid.get(deterministicGuid('el:' + a));
          if (ex) { return Number(ex.Object_ID); }
          return aliasToId.get(a);
        })();
        if (parentRowId && Number(parentRowId) !== pid) {
          db.prepare('UPDATE t_object SET ParentID=? WHERE Object_ID=?').run(Number(parentRowId), pid);
        }
      }
    }
    stages.elements = nowMs();

    // element anchors + meta (idempotent, fingerprint-skipped)
    let tagStats = { propsNew: 0, propsSkip: 0, attributesUpdated: 0, attributesAdded: 0, testsUpdated: 0, testsAdded: 0, relationshipAttributesUpdated: 0, relationshipAttributesAdded: 0 };
    if (!o.dryRun) {
      // minimal EA-facing anchors for compatibility with the legacy object-model exporter
      const anchorRows = [];
      const elemIdByAliasFinal = new Map();
      for (const ex of existingElems) { elemIdByAliasFinal.set(String(ex.Alias), Number(ex.Object_ID)); }
      for (const [a, id] of aliasToId) { elemIdByAliasFinal.set(a, id); }
      const toTag = [];
      for (const e of graph.elements || []) {
        if (!e || e.id === undefined || e.id === null) { continue; }
        const id = elemIdByAliasFinal.get(String(e.id));
        if (id === undefined) { continue; }
        toTag.push({ id: Number(id), e });
      }
      const metaNew = [];
      const propsToWrite = [];
      for (const t of toTag) {
        const sh = upsertMeta(db, 'element', t.e.id, t.e);
        metaNew.push(1);
        propsToWrite.push([t.id, 'schema_id', t.e.id]);
        propsToWrite.push([t.id, 'archimate_type', canonicalArchimateType(t.e.type)]);
      }
      if (propsToWrite.length > 0) {
        const existingProps = new Set();
        for (let i = 0; i < propsToWrite.length; i += 200) {
          const part = propsToWrite.slice(i, i + 200);
          const ids = new Set(part.map((p) => p[0]));
          const marks = Array.from(ids).map(() => '?').join(',');
          const rows = db.prepare('SELECT Object_ID, Property FROM t_objectproperties WHERE Object_ID IN (' + marks + ')').all(...Array.from(ids));
          for (const r of rows) { existingProps.add(Number(r.Object_ID) + '|' + r.Property); }
        }
        const newProps = propsToWrite.filter((p) => !existingProps.has(p[0] + '|' + p[1]));
        if (newProps.length > 0) {
          insertMany(db, 't_objectproperties', ['Object_ID', 'Property', 'Value', 'Notes'], newProps.map((p) => ({ Object_ID: p[0], Property: p[1], Value: p[2], Notes: '' })));
          tagStats.propsNew += newProps.length;
        }
        tagStats.propsSkip = propsToWrite.length - newProps.length;
      }
      // canonical attributes -> t_attribute, canonical testcases -> t_objecttests
      for (const t of toTag) {
        mirrorElementChildren(db, t.id, t.e, tagStats);
      }
    }
    stages.elemTags = nowMs();

    // --- relationships -----------------------------------------------------
    const elemIdByAliasAll = new Map();
    for (const ex of existingElems) { if (ex.Alias) { elemIdByAliasAll.set(String(ex.Alias), Number(ex.Object_ID)); } }
    if (!o.dryRun) { for (const [a, id] of aliasToId) { elemIdByAliasAll.set(a, id); } }
    const relByGuid = new Map();
    const existingRels = db.prepare('SELECT Connector_ID, ea_guid, Name, Connector_Type, Stereotype, Notes, Direction, Start_Object_ID, End_Object_ID, SourceIsAggregate, DestIsAggregate FROM t_connector').all();
    for (const r of existingRels) { if (r.ea_guid) { relByGuid.set(String(r.ea_guid), r); } }
    const newRels = [];
    const relAliasToId = new Map();
    for (const rel of graph.relationships || []) {
      if (!rel || rel.id === undefined || rel.id === null) { continue; }
      const alias = String(rel.id);
      const guid = deterministicGuid('rel:' + alias);
      const start = elemIdByAliasAll.get(String(rel.source_id));
      const end = elemIdByAliasAll.get(String(rel.target_id));
      if (start === undefined || end === undefined) { continue; }
      const mappedType = typeMapping?.relationships?.[rel.type];
      if (typeMapping && !mappedType) { throw new Error(`EA MDG mapping has no relationship type: ${rel.type}`); }
      const baseRelation = relationshipMap(rel.type);
      const map = mappedType
        ? { connectorType: mappedType.baseType, directed: mappedType.directed, direction: mappedType.direction || baseRelation.direction, sourceIsAggregate: mappedType.sourceIsAggregate ?? baseRelation.sourceIsAggregate }
        : baseRelation;
      // Directed relationships write an explicit Source -> Destination Direction so the
      // view renders their arrowhead; Composition/Aggregation keep EA's Unspecified
      // direction plus SourceIsAggregate (2=composition, 1=aggregation) so EA renders the
      // diamond at the whole end and applies nested composition semantics.
      const direction = map.direction || 'Source -> Destination';
      const existing = relByGuid.get(guid);
      const intended = {
        Name: safeName(rel.name, alias),
        Connector_Type: map.connectorType,
        Stereotype: mappedType?.stereotype || relStereotype(rel.type),
        Notes: String(rel.description === null || rel.description === undefined ? '' : rel.description),
        Direction: direction,
        Start_Object_ID: Number(start),
        End_Object_ID: Number(end),
        SourceIsAggregate: Number(map.sourceIsAggregate || 0),
        DestIsAggregate: 0,
      };
      if (existing) {
        relAliasToId.set(alias, Number(existing.Connector_ID));
        const changed = intended.Name !== (existing.Name || '') || (intended.Connector_Type || '') !== (existing.Connector_Type || '') ||
          (intended.Stereotype || '') !== (existing.Stereotype || '') || intended.Notes !== (existing.Notes || '') ||
          intended.Direction !== (existing.Direction || '') || Number(intended.Start_Object_ID) !== Number(existing.Start_Object_ID || 0) ||
          Number(intended.End_Object_ID) !== Number(existing.End_Object_ID || 0) ||
          Number(intended.SourceIsAggregate) !== Number(existing.SourceIsAggregate || 0) ||
          Number(intended.DestIsAggregate) !== Number(existing.DestIsAggregate || 0);
        if (changed && !o.dryRun) {
          updateRow(db, 't_connector', ['Name', 'Connector_Type', 'Stereotype', 'Notes', 'Direction', 'Start_Object_ID', 'End_Object_ID', 'SourceIsAggregate', 'DestIsAggregate'], 'Connector_ID', Number(existing.Connector_ID), intended);
        }
        stats[changed ? 'updated' : 'skipped'].relationships++;
      } else {
        newRels.push({ ...intended, ea_guid: guid, _alias: alias });
        stats.added.relationships++;
      }
    }
    if (!o.dryRun) {
      if (newRels.length > 0) {
        insertMany(db, 't_connector', ['Name', 'Connector_Type', 'Stereotype', 'Notes', 'Direction', 'Start_Object_ID', 'End_Object_ID', 'SourceIsAggregate', 'DestIsAggregate', 'ea_guid'], newRels);
      }
      for (let i = 0; i < newRels.length; i += 200) {
        const part = newRels.slice(i, i + 200);
        const marks = part.map(() => '?').join(',');
        const rows = db.prepare('SELECT Connector_ID, ea_guid FROM t_connector WHERE ea_guid IN (' + marks + ')').all(...part.map((r) => r.ea_guid));
        for (const r of rows) { const pr = part.find((x) => x.ea_guid === r.ea_guid); if (pr) { relAliasToId.set(pr._alias, Number(r.Connector_ID)); } }
      }
    } else {
      for (const r of newRels) { relAliasToId.set(r._alias, -1); }
    }
    stages.relationships = nowMs();

    // connector anchors + meta
    if (!o.dryRun) {
      for (const rel of graph.relationships || []) {
        if (!rel || rel.id === undefined || rel.id === null) { continue; }
        const id = relAliasToId.get(String(rel.id));
        if (id === undefined || id < 0) { continue; }
        upsertMeta(db, 'relationship', rel.id, rel);
        const existingCt = db.prepare('SELECT PropertyID FROM t_connectortag WHERE ElementID=? AND Property=?').get(Number(id), 'schema_id');
        if (!existingCt) {
          db.prepare('INSERT INTO t_connectortag (ElementID, Property, VALUE, NOTES) VALUES (?,?,?,?)')
            .run(Number(id), 'schema_id', rel.id, '');
          db.prepare('INSERT INTO t_connectortag (ElementID, Property, VALUE, NOTES) VALUES (?,?,?,?)')
            .run(Number(id), 'archimate_relationship_type', canonicalArchimateType(rel.type), '');
        }
        // Mirror relationship attributes into the connector's relationship_attributes_json
        // tag so the human-edited EA model surfaces them (the EA-internal draft extractor
        // diffs this visible field). Idempotent: update-in-place on the canonical value.
        const relAttrs = (Array.isArray(rel.attributes) ? rel.attributes : []).filter(isPersistedAttribute);
        const attrsJson = relAttrs.length > 0 ? JSON.stringify(relAttrs) : '';
        const tagCt = db.prepare('SELECT PropertyID FROM t_connectortag WHERE ElementID=? AND Property=?').get(Number(id), 'relationship_attributes_json');
        if (tagCt) {
          const cur = db.prepare('SELECT VALUE AS v FROM t_connectortag WHERE PropertyID=?').get(Number(tagCt.PropertyID));
          const curV = (cur && cur.v) || '';
          if (curV !== attrsJson) {
            db.prepare('UPDATE t_connectortag SET VALUE=?, NOTES=? WHERE PropertyID=?')
              .run(attrsJson, '', Number(tagCt.PropertyID));
            tagStats.relationshipAttributesUpdated++;
          }
        } else if (relAttrs.length > 0) {
          db.prepare('INSERT INTO t_connectortag (ElementID, Property, VALUE, NOTES) VALUES (?,?,?,?)')
            .run(Number(id), 'relationship_attributes_json', attrsJson, '');
          tagStats.relationshipAttributesAdded++;
        }
      }
    }
    stages.relTags = nowMs();

    // --- views/diagrams ----------------------------------------------------
    // Diagram identity is matched by BOTH the schema_view_id StyleEx token AND the
    // deterministic ea_guid. EA rewrites StyleEx (its own formatting tokens) whenever
    // it touches an open project and DROPS unknown tokens like schema_view_id — if we
    // only matched by the token we would re-INSERT the same deterministic ea_guid and
    // crash on t_diagram's UNIQUE(ea_guid) (projection failure: Neo4j ok, EA stale).
    const existingDiags = db.prepare('SELECT Diagram_ID, Package_ID, Name, Stereotype, StyleEx, PDATA, ea_guid FROM t_diagram WHERE Package_ID=?').all(syncId);
    const diagByView = new Map();
    const diagByGuid = new Map();
    for (const d of existingDiags) {
      if (d.ea_guid) { diagByGuid.set(String(d.ea_guid), d); }
      const v = parseStyleToken(d.StyleEx, 'schema_view_id');
      if (v) { diagByView.set(v, d); }
    }
    const diagViewRows = new Map(); // view_id -> matched existing row (token OR guid)
    const newDiags = [];
    for (const view of graph.views || []) {
      if (!view || view.view_id === undefined || view.view_id === null) { continue; }
      const viewId = String(view.view_id);
      const styleEx = 'schema_view_id=' + viewId + ';DLKO=1;';
      const parentObjectId = (function () {
        if (view.parent_element_id !== undefined && view.parent_element_id !== null && view.parent_element_id !== '') {
          const pid = elemIdByAliasAll.get(String(view.parent_element_id));
          if (pid !== undefined) { return pid; }
        }
        return 0;
      })();
      const existing = diagByView.get(viewId) || diagByGuid.get(deterministicGuid('diag:' + viewId)) || null;
      const intended = {
        Name: safeName(view.view_name, viewId),
        Diagram_Type: DIAGRAM_TYPE,
        Stereotype: typeMapping?.diagramStereotype || '',
        Package_ID: syncId,
        ParentID: parentObjectId,
        Notes: '', // EA .qea 不保留多段 Notes；视图内容经 kg_sync_meta 保真
        StyleEx: styleEx,
        PDATA: DIAGRAM_DISPLAY_DEFAULT,
      };
      if (existing) {
        diagViewRows.set(viewId, existing);
        // EA may have rewritten StyleEx and dropped the anchor — re-inject it while
        // preserving EA's own formatting tokens so identity stays discoverable. Also
        // force DLKO=1 so every diagram defaults to "Freeze Visible" checked.
        const anchoredStyleEx = ensureStyleToken(
          setStyleToken(existing.StyleEx, 'DLKO', '1'),
          'schema_view_id=' + viewId
        );
        // Default Attributes/Operations compartments unchecked: force HideAtts=1 /
        // HideOps=1 into PDATA while preserving EA's other display tokens.
        const anchoredPdata = setStyleToken(
          setStyleToken(existing.PDATA, 'HideAtts', '1'),
          'HideOps', '1'
        );
        const changed = intended.Name !== (existing.Name || '') || (intended.Stereotype || '') !== (existing.Stereotype || '') || (existing.StyleEx || '') !== anchoredStyleEx || (existing.PDATA || '') !== anchoredPdata;
        if (DEBUG && changed) { console.error('DEBUG diagram chg', viewId, JSON.stringify({n:[intended.Name,(existing.Name||'')], style: !!parseStyleToken(existing.StyleEx,'schema_view_id')})); }
        if (changed && !o.dryRun) {
          db.prepare('UPDATE t_diagram SET Name=?, Stereotype=?, StyleEx=?, PDATA=? WHERE Diagram_ID=?')
            .run(intended.Name, intended.Stereotype, anchoredStyleEx, anchoredPdata, Number(existing.Diagram_ID));
        }
        stats[changed ? 'updated' : 'skipped'].diagrams++;
      } else {
        newDiags.push({ ...intended, ea_guid: deterministicGuid('diag:' + viewId) });
        stats.added.diagrams++;
      }
    }
    const diagAliasToId = new Map();
    if (!o.dryRun) {
      if (newDiags.length > 0) {
        insertMany(db, 't_diagram', ['Name', 'Diagram_Type', 'Stereotype', 'Package_ID', 'ParentID', 'StyleEx', 'PDATA', 'ea_guid'], newDiags);
      }
      for (let i = 0; i < newDiags.length; i += 200) {
        const part = newDiags.slice(i, i + 200);
        const marks = part.map(() => '?').join(',');
        const rows = db.prepare('SELECT Diagram_ID, StyleEx FROM t_diagram WHERE StyleEx IN (' + marks + ')').all(...part.map((d) => d.StyleEx));
        for (const r of rows) {
          const v = parseStyleToken(r.StyleEx, 'schema_view_id');
          if (v) { diagAliasToId.set(v, Number(r.Diagram_ID)); }
        }
      }
    } else {
      for (const d of newDiags) { diagAliasToId.set(parseStyleToken(d.StyleEx, 'schema_view_id'), -1); }
    }
    const diagIdForView = (viewId) => {
      const row = diagViewRows.get(viewId) || diagByView.get(viewId);
      if (row) { return Number(row.Diagram_ID !== undefined ? row.Diagram_ID : row); }
      const planned = diagAliasToId.get(viewId);
      return planned === undefined ? null : planned;
    };
    // view meta
    if (!o.dryRun) {
      for (const view of graph.views || []) {
        if (view && view.view_id !== undefined && view.view_id !== null) { upsertMeta(db, 'view', view.view_id, view); }
      }
    }
    // memberships: insert missing members, and prune stale schema-anchored members
    // whose element/relationship is no longer in the view (authoritative canonical
    // membership reconcile). Still-in-view members keep their geometry untouched;
    // human-drawn shapes (no schema anchor) are never pruned.
    const canonicalElemObjIds = new Set(
      [...elemIdByAliasAll.values()].filter((v) => v >= 0).map((v) => Number(v))
    );
    const canonicalRelCids = new Set(
      [...relAliasToId.values()].filter((v) => v >= 0).map((v) => Number(v))
    );
    const relayout = o.relayout === true;
    for (const view of graph.views || []) {
      if (!view || view.view_id === undefined || view.view_id === null) { continue; }
      const viewId = String(view.view_id);
      const diagramId = diagIdForView(viewId);
      if (diagramId === null) { continue; }
      const incl = view.included_elements || [];
      const placedObjs = new Set();
      const objs = db.prepare('SELECT Object_ID FROM t_diagramobjects WHERE Diagram_ID=?').all(diagramId);
      for (const r of objs) { placedObjs.add(Number(r.Object_ID)); }

      if (pruneMembership) {
        const wantedObjs = new Set();
        for (const elId of incl) {
          const oid = elemIdByAliasAll.get(String(elId));
          if (oid !== undefined) { wantedObjs.add(Number(oid)); }
        }
        const stale = [...placedObjs].filter((oid) => !wantedObjs.has(oid) && canonicalElemObjIds.has(oid));
        if (stale.length > 0 && !o.dryRun) {
          const del = db.prepare('DELETE FROM t_diagramobjects WHERE Diagram_ID=? AND Object_ID=?');
          for (const oid of stale) { del.run(diagramId, oid); }
        }
        stats.removed.diagramObjects += stale.length;
        for (const oid of stale) { placedObjs.delete(oid); }
      }

      // wanted member objects in view order (deduped, must exist in the .qea)
      const wantedOids = [];
      const wantedSeen = new Set();
      for (const elId of incl) {
        const oid = elemIdByAliasAll.get(String(elId));
        if (oid === undefined) { continue; }
        const numericOid = Number(oid);
        if (wantedSeen.has(numericOid)) { continue; }
        wantedSeen.add(numericOid);
        wantedOids.push(numericOid);
      }

      // Existing geometry rows (still-visible members and human-drawn shapes) are read
      // for layout. Preserve mode keeps them pinned (never rewritten); relayout mode
      // recomputes every wanted member box deterministically.
      const geometryRows = db.prepare(
        'SELECT rowid AS row_id, Object_ID, RectLeft, RectTop, RectRight, RectBottom FROM t_diagramobjects WHERE Diagram_ID=? ORDER BY Sequence'
      ).all(diagramId);
      const existingRectsById = new Map();
      const rowIdByObjectId = new Map();
      for (const row of geometryRows) {
        const oid = Number(row.Object_ID);
        rowIdByObjectId.set(oid, Number(row.row_id));
        const rect = layout.rectLoose({
          left: row.RectLeft, top: row.RectTop, right: row.RectRight, bottom: row.RectBottom,
        });
        if (rect) { existingRectsById.set(oid, rect); }
      }
      const missingOids = wantedOids.filter((oid) => !placedObjs.has(oid));

      const nodesInput = relayout ? wantedOids : [...existingRectsById.keys(), ...wantedOids];
      const nodes = [];
      const nodeSeen = new Set();
      for (const oid of nodesInput) {
        const key = String(Number(oid));
        if (nodeSeen.has(key)) continue;
        nodeSeen.add(key);
        nodes.push({ id: key });
      }
      const edges = [];
      for (const relId of view.included_relationships || []) {
        const rel = (graph.relationships || []).find((entry) => entry && String(entry.id) === String(relId));
        if (!rel) continue;
        const sourceOid = elemIdByAliasAll.get(String(rel.source_id));
        const targetOid = elemIdByAliasAll.get(String(rel.target_id));
        if (sourceOid === undefined || targetOid === undefined) continue;
        edges.push({ source: String(Number(sourceOid)), target: String(Number(targetOid)) });
      }

      const needsPlacement = relayout ? wantedOids.length > 0 : missingOids.length > 0;
      if (needsPlacement) {
        const pinned = {};
        if (!relayout) {
          for (const [oid, rect] of existingRectsById) { pinned[String(oid)] = rect; }
        }
        const layoutResult = layout.layoutDiagramNodes({
          nodes,
          edges,
          pinned,
          mode: relayout ? 'relayout' : 'preserve',
        });
        const nextSeqBase = db.prepare('SELECT COALESCE(MAX(Sequence), 0) AS max_seq FROM t_diagramobjects WHERE Diagram_ID=?').get(diagramId).max_seq;
        let seq = Number(nextSeqBase) + 1;
        const newObjs = [];
        for (const oid of wantedOids) {
          const pos = layoutResult.positions[String(oid)];
          if (!pos) continue;
          if (placedObjs.has(oid)) {
            if (relayout) {
              const current = existingRectsById.get(oid);
              const changed = !current || current.left !== pos.left || current.top !== pos.top || current.right !== pos.right || current.bottom !== pos.bottom;
              if (changed) {
                if (!o.dryRun) {
                  db.prepare('UPDATE t_diagramobjects SET RectLeft=?, RectTop=?, RectRight=?, RectBottom=? WHERE rowid=?')
                    .run(pos.left, pos.top, pos.right, pos.bottom, rowIdByObjectId.get(oid));
                }
                stats.updated.diagramObjects += 1;
              }
            }
            continue;
          }
          newObjs.push({
            Diagram_ID: diagramId, Object_ID: Number(oid),
            RectLeft: pos.left, RectTop: pos.top, RectRight: pos.right, RectBottom: pos.bottom,
            Sequence: seq,
          });
          placedObjs.add(Number(oid));
          seq += 1;
        }
        if (newObjs.length > 0 && !o.dryRun) {
          insertMany(db, 't_diagramobjects', ['Diagram_ID', 'Object_ID', 'RectLeft', 'RectTop', 'RectRight', 'RectBottom', 'Sequence'], newObjs);
        }
        stats.added.diagramObjects += newObjs.length;
        if (relayout && !o.dryRun) {
          db.prepare("UPDATE t_diagramlinks SET Path='' WHERE DiagramID=? AND Path IS NOT NULL AND Path <> ''").run(diagramId);
        }
      }

      const relIncl = view.included_relationships || [];
      const placedLinks = new Set();
      const links = db.prepare('SELECT ConnectorID FROM t_diagramlinks WHERE DiagramID=?').all(diagramId);
      for (const r of links) { placedLinks.add(Number(r.ConnectorID)); }

      if (pruneMembership) {
        const wantedRelCids = new Set();
        for (const relId of relIncl) {
          const cid = relAliasToId.get(String(relId));
          if (cid !== undefined && cid >= 0) { wantedRelCids.add(Number(cid)); }
        }
        const staleLinks = [...placedLinks].filter((cid) => !wantedRelCids.has(cid) && canonicalRelCids.has(cid));
        if (staleLinks.length > 0 && !o.dryRun) {
          const del = db.prepare('DELETE FROM t_diagramlinks WHERE DiagramID=? AND ConnectorID=?');
          for (const cid of staleLinks) { del.run(diagramId, cid); }
        }
        stats.removed.diagramLinks += staleLinks.length;
        for (const cid of staleLinks) { placedLinks.delete(cid); }
      }

      const newLinks = [];
      for (const relId of relIncl) {
        const cid = relAliasToId.get(String(relId));
        if (cid === undefined || cid < 0) { continue; }
        if (placedLinks.has(Number(cid))) { continue; }
        newLinks.push({ DiagramID: diagramId, ConnectorID: Number(cid), Style: '', Geometry: '' });
        placedLinks.add(Number(cid));
      }
      if (newLinks.length > 0 && !o.dryRun) {
        insertMany(db, 't_diagramlinks', ['DiagramID', 'ConnectorID', 'Style', 'Geometry'], newLinks);
      }
      stats.added.diagramLinks += newLinks.length;
    }
    stages.members = nowMs();

    // --- deletion reconcile (opt-in) ---------------------------------------
    // Elements are anchored by t_object.Alias; relationships have NO Alias column — their
    // canonical id lives in t_connectortag(schema_id). Using row.Alias for relationships made
    // the candidate check always false, so deleted relationships were never projected out.
    const keepAliases = new Set();
    for (const e of graph.elements || []) { if (e && e.id !== undefined) { keepAliases.add(String(e.id)); } }
    for (const rel of graph.relationships || []) { if (rel && rel.id !== undefined) { keepAliases.add(String(rel.id)); } }
    // connector id -> canonical relationship id (schema_id tag)
    const relSchemaById = new Map();
    try {
      const relTagRows = db.prepare("SELECT ElementID, VALUE FROM t_connectortag WHERE Property='schema_id'").all();
      for (const t of relTagRows) { relSchemaById.set(Number(t.ElementID), String(t.VALUE)); }
    } catch { /* table may be absent on a hand-drawn model */ }
    const candidates = [];
    for (const row of existingElems) {
      if (row.Alias && !keepAliases.has(String(row.Alias))) { candidates.push({ type: 'element', id: Number(row.Object_ID), alias: row.Alias }); }
    }
    for (const row of existingRels) {
      const relId = relSchemaById.get(Number(row.Connector_ID));
      if (relId !== undefined && !keepAliases.has(relId)) { candidates.push({ type: 'relationship', id: Number(row.Connector_ID), alias: relId }); }
    }
    // views: a projected diagram is owned by the projector. Identify its canonical view id via
    // the schema_view_id StyleEx token, or (when EA rewrote StyleEx and dropped the token) by
    // matching the deterministic diagram ea_guid `diag:<viewId>` against the view-id catalog
    // that kg_sync_meta retains. A view id no longer in canonical -> delete the diagram.
    const canonicalViewIds = new Set();
    for (const v of graph.views || []) { if (v && v.view_id !== undefined && v.view_id !== null) { canonicalViewIds.add(String(v.view_id)); } }
    const guidToView = new Map();
    try {
      const viewMetaRows = db.prepare("SELECT key FROM kg_sync_meta WHERE kind='view'").all();
      for (const r of viewMetaRows) { guidToView.set(deterministicGuid('diag:' + String(r.key)), String(r.key)); }
    } catch { /* meta table may be absent */ }
    for (const d of existingDiags) {
      let vid = parseStyleToken(d.StyleEx, 'schema_view_id');
      if (!vid && d.ea_guid) { vid = guidToView.get(String(d.ea_guid)) || ''; }
      if (vid && !canonicalViewIds.has(String(vid))) { candidates.push({ type: 'diagram', id: Number(d.Diagram_ID), alias: String(vid) }); }
    }
    stats.deleteCandidates = candidates.length;
    if (candidates.length > 0 && o.allowDelete && !o.dryRun) {
      for (const c of candidates) {
        if (c.type === 'relationship') {
          // SQLite has no FK cascade: clear the connector's tag + diagram-link rows too.
          db.prepare('DELETE FROM t_connectortag WHERE ElementID=?').run(c.id);
          db.prepare('DELETE FROM t_diagramlinks WHERE ConnectorID=?').run(c.id);
          db.prepare('DELETE FROM t_connector WHERE Connector_ID=?').run(c.id);
        } else if (c.type === 'diagram') {
          db.prepare('DELETE FROM t_diagramobjects WHERE Diagram_ID=?').run(c.id);
          db.prepare('DELETE FROM t_diagramlinks WHERE DiagramID=?').run(c.id);
          db.prepare('DELETE FROM t_diagram WHERE Diagram_ID=?').run(c.id);
        } else {
          // remove connectors attached to this element (start or end) and their children
          const attached = db.prepare('SELECT Connector_ID FROM t_connector WHERE Start_Object_ID=? OR End_Object_ID=?').all(c.id, c.id);
          for (const a of attached) {
            db.prepare('DELETE FROM t_connectortag WHERE ElementID=?').run(Number(a.Connector_ID));
            db.prepare('DELETE FROM t_diagramlinks WHERE ConnectorID=?').run(Number(a.Connector_ID));
            db.prepare('DELETE FROM t_connector WHERE Connector_ID=?').run(Number(a.Connector_ID));
          }
          db.prepare('DELETE FROM t_diagramobjects WHERE Object_ID=?').run(c.id);
          db.prepare('DELETE FROM t_objectproperties WHERE Object_ID=?').run(c.id);
          db.prepare('DELETE FROM t_attribute WHERE Object_ID=?').run(c.id);
          db.prepare('DELETE FROM t_objecttests WHERE Object_ID=?').run(c.id);
          db.prepare('DELETE FROM t_object WHERE Object_ID=?').run(c.id);
        }
        stats.deleted++;
      }
    }
    stages.deletes = nowMs();
    if (ownTransaction) { finish(); db.exec('COMMIT'); }
  } finally {
    if (!transactionDb) try { db.close(); } catch { /* ignore */ }
  }
  stats.ms = {
    total: nowMs() - t0,
    package: stages.package - t0,
    elements: stages.elements - stages.package,
    elemTags: stages.elemTags - stages.elements,
    relationships: stages.relationships - stages.elemTags,
    relTags: stages.relTags - stages.relationships,
    views: stages.members - stages.relTags,
    members: stages.members - stages.relTags,
  };
  return { ok: true, syncPackageId: stats.syncPackageId, stats };
}

// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// Full projection (whole-file rebuild, decision qea-full-wholefile-argo-scripts-no-config):
// wipe ALL existing content in the target .qea (every user table row, incl. kg_sync_meta),
// re-seed the minimal root package, then rebuild the whole .qea purely from the canonical
// graph. EA is treated as a projection: after full there is nothing but canonical content.
// ---------------------------------------------------------------------------
function wipeAllContent(db) {
  const rows = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all();
  const cleared = {};
  for (const r of rows) {
    try {
      const before = db.prepare('SELECT COUNT(*) AS c FROM "' + r.name + '"').get().c;
      db.exec('DELETE FROM "' + r.name + '"');
      cleared[r.name] = before;
    } catch { /* skip locked/system tables */ }
  }
  try { db.exec('DELETE FROM sqlite_sequence'); } catch { /* ignore */ }
  return cleared;
}
function ensureRootPackage(db) {
  const roots = db.prepare('SELECT Package_ID FROM t_package WHERE Parent_ID=0 ORDER BY Package_ID').all();
  if (roots.length > 0) { return Number(roots[0].Package_ID); }
  const r = db.prepare('INSERT INTO t_package (Name, Parent_ID, ea_guid) VALUES (?,?,?)').run('Model', 0, deterministicGuid('pkg:Model'));
  return Number(r.lastInsertRowid);
}
function verifyQeaCanonical(graph, qeaPath) {
  let roundtrip = null;
  try { roundtrip = require('../../tests/_ea-roundtrip-lib.js'); } catch { roundtrip = null; }
  const exp = exportQeaToGraph(qeaPath);
  const counts = {
    elements: exp.elements.length, relationships: exp.relationships.length, views: exp.views.length,
    sourceElements: (graph.elements || []).length,
    sourceRelationships: (graph.relationships || []).length,
    sourceViews: (graph.views || []).length,
  };
  let equal = counts.elements === counts.sourceElements && counts.relationships === counts.sourceRelationships && counts.views === counts.sourceViews;
  let diffs = null;
  if (roundtrip && typeof roundtrip.compareRoundtrip === 'function') {
    const rep = roundtrip.compareRoundtrip(graph, exp, {});
    equal = rep.equal;
    diffs = { missing: rep.missingInExport.length, extra: rep.extraInExport.length, valueDiffs: rep.valueDiffs.length };
  }
  return { consistent: equal, diffs, counts };
}
function parseMetaObjectTags(db) {
  const map = new Map();
  try {
    for (const r of db.prepare("SELECT Object_ID AS id, Value AS value FROM t_objectproperties WHERE Property='schema_id'").all()) {
      map.set(Number(r.id), String(r.value));
    }
  } catch { /* table may be absent */ }
  return map;
}
function parseMetaConnectorTags(db) {
  const map = new Map();
  try {
    for (const r of db.prepare("SELECT ElementID AS id, VALUE AS value FROM t_connectortag WHERE Property='schema_id'").all()) {
      map.set(Number(r.id), String(r.value));
    }
  } catch { /* table may be absent */ }
  return map;
}
function canonicalDiagramGuidSet(db, graph) {
  const guids = new Set();
  try {
    for (const r of db.prepare("SELECT key FROM kg_sync_meta WHERE kind='view'").all()) {
      guids.add(deterministicGuid('diag:' + String(r.key)));
    }
  } catch { /* meta table may be absent */ }
  for (const v of (graph && graph.views) || []) {
    if (v && v.view_id !== undefined && v.view_id !== null) {
      guids.add(deterministicGuid('diag:' + String(v.view_id)));
    }
  }
  return guids;
}
function classifyQeaContent(db, graph) {
  const objectSchemaTags = parseMetaObjectTags(db);
  const connectorSchemaTags = parseMetaConnectorTags(db);
  const viewGuids = canonicalDiagramGuidSet(db, graph);
  const objects = db.prepare('SELECT Object_ID AS id, Name AS name, Object_Type AS objectType, Alias AS alias, ea_guid AS eaGuid, Package_ID AS packageId, ParentID AS parentId FROM t_object').all();
  const canonicalObjects = [];
  const draftObjects = [];
  const packageMirrorRows = [];
  for (const row of objects) {
    const id = Number(row.id);
    const alias = row.alias === null || row.alias === undefined ? '' : String(row.alias);
    const eaGuid = row.eaGuid === null || row.eaGuid === undefined ? '' : String(row.eaGuid);
    if (row.objectType === 'Package') { packageMirrorRows.push(row); continue; }
    if (objectSchemaTags.has(id) || (alias !== '' && eaGuid !== '' && eaGuid === deterministicGuid('el:' + alias))) {
      canonicalObjects.push({ id, canonicalId: objectSchemaTags.get(id) || alias, eaGuid });
    } else {
      draftObjects.push(row);
    }
  }
  const connectors = db.prepare('SELECT Connector_ID AS id, Name AS name, ea_guid AS eaGuid, Start_Object_ID AS startId, End_Object_ID AS endId FROM t_connector').all();
  const canonicalConnectors = [];
  const draftConnectors = [];
  for (const row of connectors) {
    const id = Number(row.id);
    if (connectorSchemaTags.has(id)) canonicalConnectors.push({ id, canonicalId: connectorSchemaTags.get(id), eaGuid: row.eaGuid || '' });
    else draftConnectors.push(row);
  }
  const diagrams = db.prepare('SELECT Diagram_ID AS id, Name AS name, ea_guid AS eaGuid, StyleEx AS styleEx, Package_ID AS packageId, ParentID AS parentId FROM t_diagram').all();
  const canonicalDiagrams = [];
  const draftDiagrams = [];
  for (const row of diagrams) {
    const eaGuid = row.eaGuid || '';
    if (parseStyleToken(row.styleEx, 'schema_view_id') !== '' || viewGuids.has(eaGuid)) canonicalDiagrams.push(row);
    else draftDiagrams.push(row);
  }
  return { objectSchemaTags, connectorSchemaTags, canonicalObjects, draftObjects, packageMirrorRows, canonicalConnectors, draftConnectors, canonicalDiagrams, draftDiagrams };
}
function computePreservedPackages(db, classified) {
  const all = db.prepare('SELECT Package_ID AS id, Name AS name, Parent_ID AS parentId, ea_guid AS eaGuid FROM t_package').all();
  const byId = new Map(all.map((p) => [Number(p.id), p]));
  const keep = new Set();
  const rootOrSync = new Set();
  for (const p of all) {
    if (Number(p.parentId) === 0 || p.name === SYNC_PACKAGE_NAME) {
      keep.add(Number(p.id));
      rootOrSync.add(Number(p.id));
    }
  }
  const markWithAncestors = (pkgId) => {
    let cur = Number(pkgId);
    const seen = new Set();
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      keep.add(cur);
      const p = byId.get(cur);
      if (!p) break;
      cur = Number(p.parentId);
    }
  };
  for (const o of classified.draftObjects) markWithAncestors(o.packageId);
  for (const d of classified.draftDiagrams) markWithAncestors(d.packageId);
  const preservedPackages = all.filter((p) => keep.has(Number(p.id))).map((p) => ({ id: Number(p.id), name: p.name, eaGuid: p.eaGuid }));
  const removedPackages = all.filter((p) => !keep.has(Number(p.id))).map((p) => ({ id: Number(p.id), name: p.name, eaGuid: p.eaGuid }));
  const draftPackages = preservedPackages.filter((p) => !rootOrSync.has(p.id));
  return { preservedPackages, removedPackages, draftPackages };
}
function deleteIdsIn(db, table, column, ids, quoteIdent) {
  let deleted = 0;
  for (let i = 0; i < ids.length; i += 400) {
    const part = ids.slice(i, i + 400);
    if (!part.length) continue;
    const marks = part.map(() => '?').join(',');
    const sql = 'DELETE FROM ' + (quoteIdent ? '"' + table + '"' : table) + ' WHERE ' + column + ' IN (' + marks + ')';
    deleted += Number(db.prepare(sql).run(...part).changes || 0);
  }
  return deleted;
}
function tableHasColumn(db, table, column) {
  try { return columnNames(db, table).includes(column); } catch { return false; }
}
function createDraftManifest(classified, packageInfo) {
  return {
    status: classified.draftObjects.length + classified.draftConnectors.length + classified.draftDiagrams.length > 0 ? 'preserved' : 'none',
    counts: {
      elements: classified.draftObjects.length,
      relationships: classified.draftConnectors.length,
      diagrams: classified.draftDiagrams.length,
      packages: packageInfo.draftPackages.length,
    },
    elements: classified.draftObjects.map((o) => ({ name: o.name, ea_guid: o.eaGuid || null })),
    relationships: classified.draftConnectors.map((r) => ({ name: r.name, ea_guid: r.eaGuid || null })),
    diagrams: classified.draftDiagrams.map((d) => ({ name: d.name, ea_guid: d.eaGuid || null })),
    packages: packageInfo.draftPackages.map((p) => ({ name: p.name, ea_guid: p.eaGuid || null })),
  };
}
function deleteCanonicalForFullProjection(db, graph, classified, packageInfo) {
  const cleared = {};
  const bump = (table, n) => { if (n > 0) { cleared[table] = (cleared[table] || 0) + n; } };

  const canonObjIds = classified.canonicalObjects.map((o) => o.id);
  const canonConnIds = classified.canonicalConnectors.map((c) => c.id);
  const canonDiagIds = classified.canonicalDiagrams.map((d) => d.id);

  // Canonical diagrams own their placements/links; draft diagrams stay untouched.
  bump('t_diagramobjects', deleteIdsIn(db, 't_diagramobjects', 'Diagram_ID', canonDiagIds));
  bump('t_diagramlinks', deleteIdsIn(db, 't_diagramlinks', 'DiagramID', canonDiagIds));
  bump('t_diagram', deleteIdsIn(db, 't_diagram', 'Diagram_ID', canonDiagIds));

  // Canonical connectors (draft diagram links to them are kept and remapped later).
  if (tableHasColumn(db, 't_connectortag', 'ElementID')) {
    bump('t_connectortag', deleteIdsIn(db, 't_connectortag', 'ElementID', canonConnIds));
  }
  if (tableHasColumn(db, 't_connectorconstraint', 'ConnectorID')) {
    bump('t_connectorconstraint', deleteIdsIn(db, 't_connectorconstraint', 'ConnectorID', canonConnIds));
  }
  bump('t_connector', deleteIdsIn(db, 't_connector', 'Connector_ID', canonConnIds));

  // Canonical objects and their owned child rows.
  const objectChildTables = ['t_objectproperties', 't_attribute', 't_objecttests', 't_objectconstraint', 't_objectproblems', 't_objectrisks', 't_objecteffort', 't_objectmetrics', 't_objectrequires', 't_objectscenarios', 't_objecttags', 't_objecttasks', 't_objectresource'];
  const removedDraftPackageObjects = [];
  const keptPackageGuids = new Set(packageInfo.preservedPackages.map((p) => String(p.eaGuid || '').toLowerCase()));
  for (const row of classified.packageMirrorRows) {
    if (!keptPackageGuids.has(String(row.eaGuid || '').toLowerCase())) removedDraftPackageObjects.push(Number(row.id));
  }
  const objectIds = canonObjIds.concat(removedDraftPackageObjects);
  for (const table of objectChildTables) {
    if (tableHasColumn(db, table, 'Object_ID')) {
      bump(table, deleteIdsIn(db, table, 'Object_ID', objectIds));
    }
  }
  bump('t_object', deleteIdsIn(db, 't_object', 'Object_ID', objectIds));

  // Empty / unreferenced packages (e.g. the EA template's default Package1) are removed like before;
  // packages containing working-model content (and their ancestors) stay intact.
  const removedPkgIds = packageInfo.removedPackages.map((p) => p.id);
  bump('t_package', deleteIdsIn(db, 't_package', 'Package_ID', removedPkgIds));

  // Canonical projection metadata is rebuilt from scratch by the sync below.
  try {
    const metaCount = Number(db.prepare('SELECT COUNT(*) AS c FROM ' + META_TABLE).get().c);
    if (metaCount > 0) { db.prepare('DELETE FROM ' + META_TABLE).run(); bump(META_TABLE, metaCount); }
  } catch { /* meta table may be absent */ }
  return cleared;
}
function remapDraftReferencesAfterFull(db, context) {
    const newElemByCanonicalId = new Map();
    const objRows = db.prepare("SELECT o.Object_ID AS id, o.Alias AS alias, o.ea_guid AS eaGuid, (SELECT Value FROM t_objectproperties p WHERE p.Object_ID=o.Object_ID AND p.Property='schema_id' LIMIT 1) AS schemaId FROM t_object o WHERE o.Object_Type <> 'Package'").all();
    for (const r of objRows) {
      const schemaId = r.schemaId === null || r.schemaId === undefined ? '' : String(r.schemaId);
      const alias = r.alias === null || r.alias === undefined ? '' : String(r.alias);
      const key = schemaId || (alias !== '' && String(r.eaGuid || '') === deterministicGuid('el:' + alias) ? alias : '');
      if (key) newElemByCanonicalId.set(String(key), Number(r.id));
    }
    const newConnByCanonicalId = new Map();
    for (const r of db.prepare("SELECT ElementID AS id, VALUE AS value FROM t_connectortag WHERE Property='schema_id'").all()) {
      newConnByCanonicalId.set(String(r.value), Number(r.id));
    }
    const objMap = new Map();
    for (const old of context.canonicalObjects) {
      const next = newElemByCanonicalId.get(String(old.canonicalId));
      if (next !== undefined && next !== old.id) objMap.set(old.id, next);
    }
    const connMap = new Map();
    for (const old of context.canonicalConnectors) {
      let next = newConnByCanonicalId.get(String(old.canonicalId));
      if (next === undefined && old.eaGuid) {
        const row = db.prepare('SELECT Connector_ID AS id FROM t_connector WHERE ea_guid=?').get(old.eaGuid);
        if (row) next = Number(row.id);
      }
      if (next !== undefined && next !== old.id) connMap.set(old.id, next);
    }
    let objectsRemapped = 0;
    let connectorsRemapped = 0;
    if (objMap.size > 0) {
      const draftObjectIds = new Set(context.draftObjectIds);
      const draftConnectorIds = new Set(context.draftConnectorIds);
      const draftDiagramIds = new Set(context.draftDiagramIds);
      // Draft element parenting
      for (const row of db.prepare('SELECT Object_ID AS id, ParentID AS parentId FROM t_object').all()) {
        if (!draftObjectIds.has(Number(row.id))) continue;
        const nextParent = objMap.get(Number(row.parentId));
        if (nextParent !== undefined) {
          db.prepare('UPDATE t_object SET ParentID=? WHERE Object_ID=?').run(nextParent, Number(row.id));
          objectsRemapped++;
        }
      }
      // Draft connectors referencing canonical endpoints
      for (const row of db.prepare('SELECT Connector_ID AS id, Start_Object_ID AS startId, End_Object_ID AS endId FROM t_connector').all()) {
        if (!draftConnectorIds.has(Number(row.id))) continue;
        const nextStart = objMap.get(Number(row.startId)) ?? Number(row.startId);
        const nextEnd = objMap.get(Number(row.endId)) ?? Number(row.endId);
        if (nextStart !== Number(row.startId) || nextEnd !== Number(row.endId)) {
          db.prepare('UPDATE t_connector SET Start_Object_ID=?, End_Object_ID=? WHERE Connector_ID=?').run(nextStart, nextEnd, Number(row.id));
          objectsRemapped++;
        }
      }
      // Draft diagrams attached under a canonical element
      for (const row of db.prepare('SELECT Diagram_ID AS id, ParentID AS parentId FROM t_diagram').all()) {
        if (!draftDiagramIds.has(Number(row.id))) continue;
        const nextParent = objMap.get(Number(row.parentId));
        if (nextParent !== undefined) {
          db.prepare('UPDATE t_diagram SET ParentID=? WHERE Diagram_ID=?').run(nextParent, Number(row.id));
        }
      }
      // Placements on draft diagrams that show canonical elements
      for (const row of db.prepare('SELECT rowid AS row_id, Diagram_ID AS diagramId, Object_ID AS objectId FROM t_diagramobjects').all()) {
        if (!draftDiagramIds.has(Number(row.diagramId))) continue;
        const nextObject = objMap.get(Number(row.objectId));
        if (nextObject !== undefined) {
          db.prepare('UPDATE t_diagramobjects SET Object_ID=? WHERE rowid=?').run(nextObject, Number(row.row_id));
          objectsRemapped++;
        }
      }
    }
    if (connMap.size > 0) {
      const draftDiagramIds = new Set(context.draftDiagramIds);
      // Connector lines on draft diagrams that show canonical relationships
      for (const row of db.prepare('SELECT rowid AS row_id, DiagramID AS diagramId, ConnectorID AS connectorId FROM t_diagramlinks').all()) {
        if (!draftDiagramIds.has(Number(row.diagramId))) continue;
        const nextConnector = connMap.get(Number(row.connectorId));
        if (nextConnector !== undefined) {
          db.prepare('UPDATE t_diagramlinks SET ConnectorID=? WHERE rowid=?').run(nextConnector, Number(row.row_id));
          connectorsRemapped++;
        }
      }
    }
    return { objects: objectsRemapped, connectors: connectorsRemapped };
}
function fullProjection(graph, qeaPath, opts) {
  const o = opts || {};
  const t0 = nowMs();
  let wiped = null;
  let workingModel = null;
  let remapContext = null;
  let db = null, sync, remap;
  try {
    db = openQea(qeaPath);
    ensureMetaTable(db);
    // One commit covers removal, projection and draft remapping. Intermediate
    // row renumbering must not appear as user edits in the journal.
    if (!o.dryRun) db.exec('BEGIN IMMEDIATE');
    const finish = !o.dryRun && require('./qea-audit').begin(db,'sync',{reason:'全量投影',...o.audit});
    const classified = classifyQeaContent(db, graph);
    const packageInfo = computePreservedPackages(db, classified);
    workingModel = createDraftManifest(classified, packageInfo);
    remapContext = {
      canonicalObjects: classified.canonicalObjects,
      canonicalConnectors: classified.canonicalConnectors,
      draftObjectIds: classified.draftObjects.map((row) => Number(row.id)),
      draftConnectorIds: classified.draftConnectors.map((row) => Number(row.id)),
      draftDiagramIds: classified.draftDiagrams.map((row) => Number(row.id)),
    };
    if (!o.dryRun) {
      wiped = deleteCanonicalForFullProjection(db, graph, classified, packageInfo);
      ensureRootPackage(db);
    }
    sync = syncGraphToQea(graph, qeaPath, { dryRun: o.dryRun, allowDelete: false, typeMapping: o.typeMapping }, db);
    if (!o.dryRun) {
      remap = remapDraftReferencesAfterFull(db, remapContext);
      finish();
      db.exec('COMMIT');
    }
  } finally {
    if (db) { try { db.close(); } catch { /* ignore */ } }
  }
  const verification = (o.verify === false || o.dryRun) ? null : verifyQeaCanonical(graph, qeaPath);
  return {
    ok: true,
    ...(o.dryRun ? { dryRun: true } : {}),
    wiped,
    workingModel,
    ...(remap ? { remap } : {}),
    sync: sync.stats,
    verification,
    ms: { total: nowMs() - t0 },
  };
}

// ---------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------
// EA stores connector layout in two distinct t_diagramlinks columns, and they mean
// different things:
//   - Path     = the connector ROUTE: user-adjusted bend points as "x:y;x:y;" in diagram
//                coordinates (empty when EA auto-routes a straight/orthogonal line).
//   - Geometry = the non-route OVERRIDE tokens (SX/SY/EX/EY dock offsets, EDGE route
//                style and label positions). It never contains bend points.
// Reading Geometry as if it were the line was the original defect: callers got the
// override string and could not rebuild the connector. We expose the route under `path`
// (+ parsed `points`), the route style as `edge`, and keep the override as `geometry`.
function parseRoutePoints(raw) {
  const s = String(raw === null || raw === undefined ? '' : raw).trim();
  if (s === '') { return []; }
  const points = [];
  for (const seg of s.split(';')) {
    const t = seg.trim();
    if (t === '') { continue; }
    const parts = t.split(':');
    if (parts.length < 2) { continue; }
    const x = Number(parts[0]);
    const y = Number(parts[1]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) { continue; }
    points.push({ x, y });
  }
  return points;
}
function parseEdgeToken(geometry) {
  const m = /(?:^|;)EDGE=(-?\d+)(?:;|$)/.exec(String(geometry === null || geometry === undefined ? '' : geometry));
  return m ? Number(m[1]) : null;
}

// Read the EA diagram GEOMETRY for one KG view from a .qea model (read-only).
// The view maps to the diagram anchored by the deterministic ea_guid (diag:<viewId>)
// or the schema_view_id StyleEx token written by the sync. Returns:
//   - element boxes  = t_diagramobjects rects joined to t_object.Alias (schema id),
//                       returned verbatim in EA coordinates (left < right, top > bottom)
//   - connector lines = t_diagramlinks rows joined to the connector's schema_id tag,
//                       with the ROUTE (t_diagramlinks.Path) parsed into `points`
// Returns null when the view has no matching EA diagram. Never writes EA geometry.
function readViewDiagramGeometry(qeaPath, viewId) {
  const v = String(viewId === null || viewId === undefined ? '' : viewId).trim();
  if (v === '') { return null; }
  const db = openQea(qeaPath);
  try {
    ensureMetaTable(db);
    const guid = deterministicGuid('diag:' + v);
    const diag = db.prepare('SELECT Diagram_ID FROM t_diagram WHERE ea_guid = ? OR StyleEx LIKE ?')
      .get(guid, '%schema_view_id=' + v + ';%');
    if (!diag) { return null; }
    const diagramId = Number(diag.Diagram_ID);
    const elements = db.prepare(
      'SELECT o.Alias AS id, d.RectLeft AS left, d.RectTop AS top, d.RectRight AS right, d.RectBottom AS bottom ' +
      'FROM t_diagramobjects d JOIN t_object o ON o.Object_ID = d.Object_ID ' +
      'WHERE d.Diagram_ID = ? AND o.Alias IS NOT NULL AND o.Alias <> ? ' +
      'ORDER BY d.Sequence'
    ).all(diagramId, '').map((r) => ({
      id: String(r.id),
      left: Number(r.left), top: Number(r.top), right: Number(r.right), bottom: Number(r.bottom),
    }));
    const relationships = db.prepare(
      'SELECT t.VALUE AS id, dl.Path AS path, dl.Geometry AS geometry ' +
      'FROM t_diagramlinks dl JOIN t_connectortag t ON t.ElementID = dl.ConnectorID AND t.Property = ? ' +
      'WHERE dl.DiagramID = ? ORDER BY dl.ConnectorID'
    ).all('schema_id', diagramId).map((r) => {
      const path = String(r.path === null || r.path === undefined ? '' : r.path);
      const geometry = String(r.geometry === null || r.geometry === undefined ? '' : r.geometry);
      return { id: String(r.id), path, points: parseRoutePoints(path), edge: parseEdgeToken(geometry), geometry };
    });
    return { diagramId, elements, relationships };
  } finally {
    try { db.close(); } catch { /* ignore */ }
  }
}

function exportQeaToGraph(qeaPath) {
  const db = openQea(qeaPath);
  try {
    ensureMetaTable(db);
    const elements = readMetaKind(db, 'element').filter((e) => e && e.id !== undefined);
    const relationships = readMetaKind(db, 'relationship').filter((r) => r && r.id !== undefined);
    const views = readMetaKind(db, 'view').filter((v) => v && v.view_id !== undefined);
    return { name: 'ArchGraph (from archgraph.qea)', description: '', elements, relationships, views };
  } finally {
    db.close();
  }
}

// ---------------------------------------------------------------------------
// snapshot
// ---------------------------------------------------------------------------
function snapshotQea(qeaPath, snapshotDir) {
  const fs = require('node:fs');
  const path = require('node:path');
  if (!fs.existsSync(qeaPath)) { return null; }
  const dir = snapshotDir || path.dirname(qeaPath);
  fs.mkdirSync(dir, { recursive: true });
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const target = path.join(dir, path.basename(qeaPath).replace(/(\.qea)$/i, '_before_sync_' + ts + '$1'));
  fs.copyFileSync(qeaPath, target);
  return target;
}

module.exports = {
  SYNC_PACKAGE_NAME,
  META_TABLE,
  openQea,
  deterministicGuid,
  elementObjectType,
  elementStereotype,
  relStereotype,
  relationshipMap,
  resolveRelationshipSemantics,
  canonicalArchimateType,
  syncGraphToQea,
  exportQeaToGraph,
  parseRoutePoints,
  parseEdgeToken,
  readViewDiagramGeometry,
  snapshotQea,
  readMetaKind,
  fullProjection,
  wipeAllContent,
  ensureRootPackage,
  verifyQeaCanonical,
};
