'use strict';
const {drawingStyle,withDrawingStyle}=require('./modeler-styles');

// Modeler .qea data layer.
//
// The workspace .qea model is the ONLY source of truth for the modeler: reads
// come from SQLite (semantic reads reuse qea-draft-target + qea-semantic-mcp),
// writes go back to EA-compatible tables/columns/coordinates. Canonical
// projection rows (anchored by the schema_id tag / schema_view_id style token)
// are read-only here. Canonical JSON and Neo4j are never touched.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const { withFileLock } = require('../argo/scripts/file-lock.js');
const syncLib = require('../argo/scripts/ea-qea-sync-lib.js');
const layoutLib = require('../argo/scripts/ea-diagram-layout.js');
const { docked, batchRoute, withDocks } = require('../web/modeler-routes.js');
const { loadSchemaBundleAndOntology, resolveTypeEnums } = require('../argo/scripts/schema-bundle.js');
const mdg = require('../argo/scripts/ea-mdg.js');
const draftTarget = require('../argo/scripts/qea-draft-target.js');
const semanticQea = require('../argo/scripts/qea-semantic-mcp.js');

const text = (value) => String(value === undefined || value === null ? '' : value);
const newGuid = () => `{${crypto.randomUUID().toUpperCase()}}`;
const READONLY_MESSAGE = 'canonical-owned QEA object is read-only through this interface; update the canonical graph with ARGO and let projection refresh QEA';
const DIAGRAM_TYPES = Object.freeze([
  'Activity', 'Analysis', 'BPMN', 'Class', 'Communication', 'Component', 'Composite Structure',
  'Custom', 'Data Modeling', 'Deployment', 'Entity Relationship', 'Flow Chart', 'Interaction Overview',
  'Logical', 'Object', 'Package', 'Sequence', 'State Machine', 'SysML Block', 'SysML Internal Block',
  'SysML Parametric', 'Timing', 'Use Case', 'Wireframe',
]);

function targetError(message, code) {
  const error = new Error(message);
  error.code = code;
  error.action = 'Set ARGO_EA_QEA (or --qea) to an existing .qea model, or run argo-init to initialize the workspace';
  return error;
}

// Resolve the .qea target with the same rules as argo-init/QEA tools:
// explicit --qea > ARGO_EA_QEA (existing file, inside or outside the workspace)
// > the single *.qea at the workspace root. Missing/ambiguous targets throw a
// clear error and never open or modify any file.
function resolveQeaTarget(options = {}) {
  const workspaceRoot = path.resolve(options.workspaceRoot || process.cwd());
  const env = options.env || process.env;
  const explicit = text(options.qea).trim();
  if (explicit) {
    const candidates = path.isAbsolute(explicit)
      ? [path.resolve(explicit)]
      : [path.resolve(process.cwd(), explicit), path.resolve(workspaceRoot, explicit)];
    for (const candidate of candidates) {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return { qeaPath: candidate, workspaceRoot, source: '--qea' };
      }
    }
    throw targetError(`--qea 指定的 .qea 文件不存在: ${explicit}（请检查路径或运行 argo-init）`, 'QEA_TARGET_MISSING');
  }

  const envTarget = text(env.ARGO_EA_QEA).trim();
  if (envTarget) {
    const candidate = path.isAbsolute(envTarget) ? path.resolve(envTarget) : path.resolve(workspaceRoot, envTarget);
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return { qeaPath: candidate, workspaceRoot, source: 'ARGO_EA_QEA' };
    }
    throw targetError(`ARGO_EA_QEA 指向的 .qea 文件不存在: ${envTarget}（请修正 ARGO_EA_QEA，或运行 argo-init）`, 'QEA_TARGET_MISSING');
  }

  let entries = [];
  try {
    entries = fs.readdirSync(workspaceRoot);
  } catch (error) {
    throw targetError(`无法读取工作区目录 ${workspaceRoot}: ${error.message}`, 'QEA_TARGET_UNREADABLE');
  }
  const qeas = entries.filter((name) => name.toLowerCase().endsWith('.qea')).sort();
  if (qeas.length === 1) {
    return { qeaPath: path.resolve(workspaceRoot, qeas[0]), workspaceRoot, source: 'root-*.qea' };
  }
  if (qeas.length > 1) {
    throw targetError(
      `工作区根目录存在多个 .qea 文件（${qeas.join(', ')}）；请设置 ARGO_EA_QEA 或 --qea 指定唯一模型，并运行 argo-init 确认目标`,
      'QEA_TARGET_AMBIGUOUS',
    );
  }
  const legacy = entries.filter((name) => /\.(eap|feap)$/i.test(name)).sort();
  if (legacy.length > 0) {
    throw targetError(
      `发现旧格式 EA 模型 ${legacy.join(', ')}（Firebird/Jet）；请转换为 .qea 或设置 ARGO_EA_QEA，并运行 argo-init`,
      'QEA_TARGET_LEGACY',
    );
  }
  throw targetError(
    `未找到 .qea 模型文件（请把唯一 *.qea 放到工作区根目录，或设置 ARGO_EA_QEA，或运行 argo-init 初始化工作区）`,
    'QEA_TARGET_MISSING',
  );
}

function assertQeaModel(qeaPath) {
  let db;
  try {
    db = new DatabaseSync(qeaPath, { readOnly: true });
    const names = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((row) => text(row.name)));
    for (const table of ['t_object', 't_connector', 't_diagram', 't_package']) {
      if (!names.has(table)) {
        throw new Error(`不是有效的 EA .qea 模型（缺少表 ${table}）: ${qeaPath}`);
      }
    }
  } catch (error) {
    if (/不是有效的 EA \.qea 模型/.test(error.message)) throw error;
    throw new Error(`无法打开 .qea 模型 ${qeaPath}: ${error.message}`);
  } finally {
    if (db) {
      try { db.close(); } catch { /* ignore */ }
    }
  }
}

const { loadTechnology, resolveDiagram } = require('./modeler-mdg');

function loadModelerSchema(workspaceRoot, options = {}) {
  const { bundle, ontology } = loadSchemaBundleAndOntology(workspaceRoot);
  const technology = mdg.writeMdgTechnology(workspaceRoot, { writeTechnology: false });
  const enums = resolveTypeEnums(bundle);
  const settings = path.join(workspaceRoot, '.argo', 'modeler.json');
  const filters = fs.existsSync(settings) ? JSON.parse(fs.readFileSync(settings, 'utf8')).endpointFilters : [];
  return {
    bundle,
    ontology,
    endpointFilters: filters || [],
    typeMapping: technology.mapping,
    technologyPath: technology.technologyPath,
    ...loadTechnology(technology, options),
    elementTypes: enums.elementTypes,
    relationshipTypes: enums.relationshipTypes,
    language: bundle.config?.language || ontology.language || '',
  };
}

function rectFromColumns(row) {
  return layoutLib.rectLoose({
    left: row.RectLeft,
    top: row.RectTop,
    right: row.RectRight,
    bottom: row.RectBottom,
  });
}

function readModelerModel(qeaPath, options = {}) {
  const typeMapping = options.typeMapping || null;
  const snapshot = draftTarget.readDraftDocument(qeaPath, { typeMapping });
  const doc = snapshot.document;
  let draftRevision = null;
  try {
    draftRevision = semanticQea.readDraftSnapshot(qeaPath, {}, { typeMapping }).revision;
  } catch { /* revision is advisory for reads */ }

  const db = new DatabaseSync(qeaPath, { readOnly: true });
  try {
    const testsByOwner = new Map();
    for (const row of db.prepare('SELECT t.*,o.ea_guid AS owner FROM t_objecttests t JOIN t_object o USING(Object_ID) ORDER BY t.Object_ID,t.TestClass,t.Test').all()) {
      if (!testsByOwner.has(row.owner)) testsByOwner.set(row.owner, []);
      testsByOwner.get(row.owner).push(testCaseOut(row));
    }
    const packageRows = db.prepare(
      'SELECT p.Package_ID,p.Parent_ID,p.Name,p.ea_guid,COALESCE(p.Notes,o.Note) AS Notes,o.Object_ID '
      + "FROM t_package p LEFT JOIN t_object o ON o.ea_guid=p.ea_guid AND o.Object_Type='Package' ORDER BY p.Package_ID",
    ).all();
    const packageGuidById = new Map(packageRows.map((row) => [Number(row.Package_ID), text(row.ea_guid)]));
    const packages = packageRows.map((row) => ({
      ea_guid: text(row.ea_guid),
      name: text(row.Name),
      description: text(row.Notes),
      testCases: testsByOwner.get(row.ea_guid) || [],
      hasTestOwner: Boolean(row.Object_ID),
      provenance: row.Object_ID && isCanonicalObject(db, row.Object_ID) ? 'canonical-projection' : 'qea-working-model',
      parentGuid: row.Parent_ID ? (packageGuidById.get(Number(row.Parent_ID)) || null) : null,
    }));

    const diagramRows = db.prepare(
      'SELECT d.Diagram_ID, d.Package_ID, d.Diagram_Type, d.Name, d.Notes, d.Stereotype, d.StyleEx, d.ea_guid, o.ea_guid AS ownerGuid '
      + 'FROM t_diagram d LEFT JOIN t_object o ON o.Object_ID=d.ParentID ORDER BY d.Diagram_ID',
    ).all();
    const diagramMetaByGuid = new Map(diagramRows.map((row) => [
      text(row.ea_guid),
      {
        name: text(row.Name),
        parentElementGuid: row.ownerGuid || null,
        type: text(row.Diagram_Type),
        drawingStyle: drawingStyle(row.StyleEx),
        stereotype: diagramStereotype(row,typeMapping),
        description: text(row.Notes),
        packageGuid: packageGuidById.get(Number(row.Package_ID)) || null,
      },
    ]));
    const geometryByDiagramGuid = new Map();
    for (const diagramRow of diagramRows) {
      const diagramId = Number(diagramRow.Diagram_ID);
      const elementRows = db.prepare(
        'SELECT o.ea_guid AS ea_guid, o.Name AS name, o.Alias AS alias, d.Sequence AS sequence, d.ObjectStyle AS objectStyle, '
        + 'd.RectLeft AS RectLeft, d.RectTop AS RectTop, d.RectRight AS RectRight, d.RectBottom AS RectBottom '
        + 'FROM t_diagramobjects d JOIN t_object o ON o.Object_ID=d.Object_ID '
        + 'WHERE d.Diagram_ID=? ORDER BY d.Sequence, d.Object_ID',
      ).all(diagramId);
      const elements = elementRows.map((row) => {
        const geometry = rectFromColumns(row);
        return {
          ea_guid: text(row.ea_guid),
          name: text(row.name),
          alias: text(row.alias),
          sequence: Number(row.sequence) || 0,
          objectStyle: row.objectStyle || '',
          geometry,
          placed: Boolean(geometry),
          rawGeometry: {
            left: Number(row.RectLeft),
            top: Number(row.RectTop),
            right: Number(row.RectRight),
            bottom: Number(row.RectBottom),
          },
        };
      });
      const links = diagramConnectors(db,diagramId).map(row => {
        const {composition} = row;
        const routePath = text(row.Path);
        const geometry = text(row.Geometry);
        return {
          ea_guid: text(row.ea_guid),
          name: text(row.name),
          path: routePath,
          points: syncLib.parseRoutePoints(routePath),
          geometry,
          edge: syncLib.parseEdgeToken(geometry),
          ...linkStyle(row.Style),
          implicit: row.row_id == null,
          unplaced: !row.placed,
          hidden: Boolean(row.Hidden),
          ...(composition ? { composition } : {}),
        };
      });
      geometryByDiagramGuid.set(text(diagramRow.ea_guid), { elements, links });
    }

    const relationshipIds = new Map(doc.relationships.map(r=>[r.ea_guid,r.id || r.ea_guid]));
    const diagrams = doc.views.map((view) => {
      const geometry = geometryByDiagramGuid.get(text(view.ea_guid)) || { elements: [], links: [] };
      const meta = diagramMetaByGuid.get(text(view.ea_guid)) || {};
      const relationships = geometry.links.filter(visibleLink).map(l=>relationshipIds.get(l.ea_guid) || l.ea_guid);
      return {
        ...view,
        included_relationships: relationships,
        name: meta.name || text(view.view_name),
        type: meta.type || 'Logical',
        description: meta.description !== undefined ? meta.description : text(view.description),
        drawingStyle: meta.drawingStyle || 'normal',
        stereotype: meta.stereotype || '',
        packageGuid: meta.packageGuid || null,
        parentElementGuid: meta.parentElementGuid || null,
        geometry,
        members: {
          elements: [...(view.included_elements || [])],
          relationships: [...relationships],
        },
      };
    });

    const elementProps = new Map();
    for (const row of db.prepare(
      "SELECT o.ea_guid AS guid, p.Property AS property, p.Value AS value "
      + "FROM t_object o JOIN t_objectproperties p ON p.Object_ID=o.Object_ID "
      + "WHERE p.Property<>'schema_id' ORDER BY p.PropertyID",
    ).all()) {
      const guid = text(row.guid);
      if (!elementProps.has(guid)) elementProps.set(guid, {});
      elementProps.get(guid)[text(row.property)] = text(row.value);
    }
    // Projected relationships carry schema IDs, but Modeler vertices use EA GUIDs.
    // Resolve both endpoints from the connector itself, even for mixed draft/projection diagrams.
    const endpoints = new Map(db.prepare(
      'SELECT c.ea_guid, src.ea_guid AS source_id, dst.ea_guid AS target_id '
      + 'FROM t_connector c JOIN t_object src ON src.Object_ID=c.Start_Object_ID '
      + 'JOIN t_object dst ON dst.Object_ID=c.End_Object_ID',
    ).all().map(({ea_guid,source_id,target_id}) => [ea_guid,{source_id,target_id}]));
    const relationshipProps = new Map();
    for (const row of db.prepare(
      "SELECT c.ea_guid AS guid, t.Property AS property, t.VALUE AS value "
      + "FROM t_connector c JOIN t_connectortag t ON t.ElementID=c.Connector_ID "
      + "WHERE t.Property<>'schema_id' ORDER BY t.PropertyID",
    ).all()) {
      const guid = text(row.guid);
      if (!relationshipProps.has(guid)) relationshipProps.set(guid, {});
      relationshipProps.get(guid)[text(row.property)] = text(row.value);
    }
    const attributes = new Map();
    for (const row of db.prepare('SELECT a.*, o.ea_guid AS owner FROM t_attribute a JOIN t_object o ON o.Object_ID=a.Object_ID ORDER BY a.Object_ID,a.Pos,a.ID').all()) {
      if (!attributes.has(row.owner)) attributes.set(row.owner, []);
      attributes.get(row.owner).push(attributeOut(row));
    }
    const refs = new Map(db.prepare("SELECT Client,Description FROM t_xref WHERE Name='Stereotypes'").all().map(r=>[r.Client,r.Description]));
    const parentByGuid = new Map();
    for (const row of db.prepare(
      'SELECT o.ea_guid AS guid, p.ea_guid AS parentGuid FROM t_object o '
      + 'JOIN t_object p ON p.Object_ID=o.ParentID WHERE o.ParentID IS NOT NULL AND o.ParentID<>0',
    ).all()) {
      parentByGuid.set(text(row.guid), text(row.parentGuid));
    }

    return {
      qeaPath,
      qeaFile: path.basename(qeaPath),
      draftRevision,
      packages,
      elements: doc.elements.map((element) => ({
        ...element,
        type:qualifiedType(typeMapping,'elements',refs.get(element.ea_guid),element.type),
        testCases: testsByOwner.get(element.ea_guid) || [],
        attributes: attributes.get(element.ea_guid) || [],
        properties: { ...(elementProps.get(text(element.ea_guid)) || {}) },
        parentGuid: parentByGuid.get(text(element.ea_guid)) || null,
      })),
      relationships: doc.relationships.map((relationship) => ({
        ...relationship,
        ...endpoints.get(relationship.ea_guid),
        type:qualifiedType(typeMapping,'relationships',refs.get(relationship.ea_guid),relationship.type),
        properties: { ...(relationshipProps.get(text(relationship.ea_guid)) || {}) },
      })),
      diagrams,
    };
  } finally {
    db.close();
  }
}

function backupQea(qeaPath, workspaceRoot, options = {}) {
  const backupDir = path.join(workspaceRoot, '.argo', 'temp', 'qea-backups');
  fs.mkdirSync(backupDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const base = path.basename(qeaPath, path.extname(qeaPath)) || 'model';
  let target = path.join(backupDir, `${base}-${stamp}.qea`);
  if (fs.existsSync(target)) {
    target = path.join(backupDir, `${base}-${stamp}-${process.pid}-${Math.random().toString(16).slice(2, 8)}.qea`);
  }
  fs.copyFileSync(qeaPath, target);
  const keep = Number.isFinite(Number(options.keep)) && Number(options.keep) > 0 ? Number(options.keep) : 20;
  try {
    const backups = fs.readdirSync(backupDir)
      .filter((name) => name.startsWith(`${base}-`) && name.toLowerCase().endsWith('.qea'))
      .map((name) => ({ name, mtimeMs: fs.statSync(path.join(backupDir, name)).mtimeMs }))
      .sort((a, b) => a.mtimeMs - b.mtimeMs || a.name.localeCompare(b.name));
    while (backups.length > keep) {
      const oldest = backups.shift();
      try { fs.unlinkSync(path.join(backupDir, oldest.name)); } catch { /* best-effort retention */ }
    }
  } catch { /* retention is best-effort */ }
  return target;
}

// ---------------------------------------------------------------------------
// Write layer (working-model only)
// ---------------------------------------------------------------------------

function withDb(qeaPath, action, options = {}) {
  const db = new DatabaseSync(qeaPath);
  db.exec('PRAGMA busy_timeout=15000');
  db.exec('PRAGMA foreign_keys=OFF');
  try {
    if (options.write) db.exec('BEGIN IMMEDIATE');
    const result = action(db);
    if (options.write) db.exec(options.dryRun ? 'ROLLBACK' : 'COMMIT');
    return result;
  } catch (error) {
    if (options.write) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    }
    throw error;
  } finally {
    db.close();
  }
}

function packageByGuid(db, value) {
  const row = db.prepare('SELECT Package_ID, Name, Parent_ID, Notes, ea_guid FROM t_package WHERE ea_guid=?').get(text(value));
  if (!row) throw new Error('package not found for EA GUID: ' + value);
  return row;
}

function isCanonicalObject(db, objectId) {
  return Boolean(db.prepare("SELECT 1 AS present FROM t_objectproperties WHERE Object_ID=? AND Property='schema_id' LIMIT 1").get(objectId));
}

function isCanonicalConnector(db, connectorId) {
  return Boolean(db.prepare("SELECT 1 AS present FROM t_connectortag WHERE ElementID=? AND Property='schema_id' LIMIT 1").get(connectorId));
}

function isCanonicalDiagramRow(db, row) {
  if (/(?:^|;|\s)schema_view_id=[^;]+/i.test(text(row.StyleEx))) return true;
  const hasMeta = db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type='table' AND name='kg_sync_meta'").get();
  if (!hasMeta) return false;
  return db.prepare("SELECT key FROM kg_sync_meta WHERE kind='view'").all()
    .some((entry) => syncLib.deterministicGuid('diag:' + entry.key) === text(row.ea_guid));
}

function assertDraftElement(db, row) {
  if (isCanonicalObject(db, row.Object_ID)) throw new Error(READONLY_MESSAGE);
}

function assertDraftRelationship(db, row) {
  if (isCanonicalConnector(db, row.Connector_ID)) throw new Error(READONLY_MESSAGE);
}

function assertDraftDiagram(db, row) {
  if (isCanonicalDiagramRow(db, row)) throw new Error(READONLY_MESSAGE);
}

function resolveObjectRow(db, locator = {}) {
  const guidValue = text(locator.guid || locator.elementGuid || locator.element_guid).trim();
  const idValue = text(locator.id || locator.elementId).trim();
  if (guidValue) {
    const row = db.prepare('SELECT * FROM t_object WHERE ea_guid=?').get(guidValue);
    if (row) return row;
  }
  if (idValue) {
    let row = db.prepare('SELECT * FROM t_object WHERE ea_guid=?').get(idValue);
    if (row) return row;
    row = db.prepare(
      "SELECT o.* FROM t_object o JOIN t_objectproperties p ON p.Object_ID=o.Object_ID "
      + "WHERE p.Property='schema_id' AND p.Value=? LIMIT 1",
    ).get(idValue);
    if (row) return row;
  }
  if (locator.name !== undefined || locator.elementName !== undefined) {
    const nameValue = text(locator.name !== undefined ? locator.name : locator.elementName).trim();
    const rows = db.prepare('SELECT * FROM t_object WHERE Name=?').all(nameValue);
    if (rows.length === 1) return rows[0];
    if (rows.length > 1) throw new Error('element name matched multiple objects: ' + nameValue);
  }
  throw new Error('element not found: ' + (guidValue || idValue || '(missing guid)'));
}

function resolveConnectorRow(db, locator = {}) {
  const guidValue = text(locator.guid || locator.relationshipGuid || locator.relationship_guid).trim();
  const idValue = text(locator.id || locator.relationshipId).trim();
  if (guidValue) {
    const row = db.prepare('SELECT * FROM t_connector WHERE ea_guid=?').get(guidValue);
    if (row) return row;
  }
  if (idValue) {
    let row = db.prepare('SELECT * FROM t_connector WHERE ea_guid=?').get(idValue);
    if (row) return row;
    row = db.prepare(
      "SELECT c.* FROM t_connector c JOIN t_connectortag t ON t.ElementID=c.Connector_ID "
      + "WHERE t.Property='schema_id' AND t.VALUE=? LIMIT 1",
    ).get(idValue);
    if (row) return row;
  }
  throw new Error('relationship not found: ' + (guidValue || idValue || '(missing guid)'));
}

function resolveDiagramRow(db, locator = {}) {
  const candidates = [locator.diagramGuid, locator.view_id, locator.viewId, locator.guid]
    .map((value) => text(value).trim())
    .filter((value) => value !== '');
  if (!candidates.length) throw new Error('diagramGuid is required');
  for (const candidate of candidates) {
    let row = db.prepare('SELECT * FROM t_diagram WHERE ea_guid=?').get(candidate);
    if (row) return row;
    row = db.prepare('SELECT * FROM t_diagram WHERE StyleEx LIKE ?').get(`%schema_view_id=${candidate};%`);
    if (row) return row;
    const deterministic = syncLib.deterministicGuid('diag:' + candidate);
    row = db.prepare('SELECT * FROM t_diagram WHERE ea_guid=?').get(deterministic);
    if (row) return row;
  }
  throw new Error('diagram not found: ' + candidates[0]);
}

function validateDiagramType(type) {
  const value = text(type).trim();
  if (!value) throw new Error('diagram.type must be a non-empty EA diagram type');
  if (!DIAGRAM_TYPES.includes(value)) {
    throw new Error(`diagram.type must be one of the EA diagram types: ${DIAGRAM_TYPES.join(', ')}`);
  }
  return value;
}

function qualifiedType(mapping, kind, description, fallback) {
  const fq = /FQName=([^;]+::[^;]+);/.exec(description)?.[1];
  if (!fq) return fallback;
  if (mapping?.[kind]?.[fq]?.fq===fq) return fq;
  if (fq.startsWith(mapping?.profileName + '::')) {
    return semanticQea.canonicalType(mapping,kind,fq.split('::')[1],fallback);
  }
  return fq;
}

function rowType(db,context,kind,row) {
  const ref = db.prepare("SELECT Description FROM t_xref WHERE Name='Stereotypes' AND Client=?").get(row.ea_guid);
  return qualifiedType(context.typeMapping,kind,ref?.Description,
    semanticQea.canonicalType(context.typeMapping,kind,row.Stereotype,row.Object_Type || row.Connector_Type));
}

function writeProfile(db,context,guid,entry,connector=false) {
  const refs = db.prepare("SELECT XrefID, Description FROM t_xref WHERE Client=? AND Name='Stereotypes'").all(guid);
  const fq = entry?.fq || (context.mdg && entry && context.typeMapping.profileName + '::' + entry.stereotype);
  if (!fq && !refs.length) return;
  const text = '@STEREO;Name=' + entry?.stereotype + ';FQName=' + fq + ';@ENDSTEREO;';
  if (refs.length) {
    const old = refs[0].Description;
    if (old?.includes('FQName='+fq+';')) return;
    const previous = /FQName=([^;]+);/.exec(old)?.[1];
    if (!fq || refs.length!==1 || !previous || !/^@STEREO;[^@]*@ENDSTEREO;$/.test(old) ||
        ![context.typeMapping.profileName,...(context.rows||[]).filter(r=>!r.error && r.mode!=='disabled').flatMap(r=>r.profiles)].includes(previous.split('::')[0])) {
      throw new Error('Cannot replace unknown or multiple stereotypes');
    }
    db.prepare('UPDATE t_xref SET Description=? WHERE XrefID=?').run(
      old.replace(/;Name=[^;]*;/,()=>';Name='+entry.stereotype+';').replace(';FQName='+previous+';',()=>';FQName='+fq+';'),refs[0].XrefID);
  } else {
    db.prepare("INSERT INTO t_xref (XrefID,Name,Type,Description,Client,Supplier) VALUES (?,'Stereotypes',?,?,?,'<none>')")
      .run(newGuid(),connector?'connector property':'element property',text,guid);
  }
}

function validateElementType(context, type) {
  const value = text(type).trim();
  if (!value) throw new Error('element.type is required');
  if (!context.extra?.get(value)?.mapping.elements[value] && (context.off || !context.ontology.isSupportedElementType(value))) {
    throw new Error('element type is not declared by the workspace ontology: ' + value);
  }
  const mapped = context.typeMapping?.elements?.[value];
  if (context.typeMapping?.enabled && !mapped) {
    throw new Error('EA MDG mapping has no element type: ' + value);
  }
  return mapped;
}

// Local filters can only narrow the schema. Both the picker and the writer use this check.
function relationshipErrors(context, type, source, target) {
  const errors = context.extra?.has(type) ? [] : context.ontology.validateRelationshipEndpointTypes?.({ id: 'modeler', type }, source, target);
  if (errors?.length) return errors;
  if (context.allows && !context.allows(source.type, type, target.type)) {
    return [type + ' violates MDG constraints: ' + source.type + ' → ' + target.type];
  }
  for (const filter of context.endpointFilters || []) {
    if (!filter.involving.includes(source.type) && !filter.involving.includes(target.type)) continue;
    if (!filter.allow.some(rule => rule.type === type &&
        (!rule.sources || rule.sources.includes(source.type)) &&
        (!rule.targets || rule.targets.includes(target.type)))) {
      return [type + ' violates Modeler endpoint filter: ' + source.type + ' → ' + target.type];
    }
  }
  return [];
}

function relationshipOptions(context, source, target) {
  return context.relationshipTypes.filter(type =>
    (!context.typeMapping?.enabled || context.typeMapping.relationships?.[type]) &&
    !relationshipErrors(context, type, { type: source }, { type: target }).length);
}

function validateRelationshipType(db, context, type, sourceRow, targetRow) {
  const value = text(type).trim();
  if (!value) throw new Error('relationship.type is required');
  if (!context.extra?.get(value)?.mapping.relationships[value] && (context.off || !context.ontology.isSupportedRelationshipType(value))) {
    throw new Error('relationship type is not declared by the workspace ontology: ' + value);
  }
  const endpoint = row => ({
    type: rowType(db,context,'elements',row),
    name: text(row.Name),
  });
  const errors = relationshipErrors(context, value, endpoint(sourceRow), endpoint(targetRow));
  if (errors.length) throw new Error(errors.join('; '));
  const mapped = context.typeMapping?.relationships?.[value];
  if (context.typeMapping?.enabled && !mapped) {
    throw new Error('EA MDG mapping has no relationship type: ' + value);
  }
  return mapped;
}

function normalizeGeometry(geometry) {
  if (geometry === undefined || geometry === null) return null;
  return layoutLib.normalizeRect(geometry);
}

function normalizeRouteInput(mutation) {
  if (mutation.points !== undefined) {
    if (mutation.points === null) return '';
    if (!Array.isArray(mutation.points)) throw new Error('points must be an array of {x,y}');
    return layoutLib.serializeRoutePoints(mutation.points);
  }
  if (mutation.path === undefined || mutation.path === null) return null;
  if (Array.isArray(mutation.path)) return layoutLib.serializeRoutePoints(mutation.path);
  const raw = text(mutation.path).trim();
  if (raw === '') return '';
  const segments = raw.split(';').map((segment) => segment.trim()).filter((segment) => segment !== '');
  const points = segments.map((segment) => {
    const parts = segment.split(':');
    if (parts.length !== 2) throw new Error('path must use the EA route-point format x:y;x:y');
    const x = Number(parts[0]);
    const y = Number(parts[1]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error('path must use finite x:y numbers');
    return { x, y };
  });
  return layoutLib.serializeRoutePoints(points);
}

// EA stores routing on each diagram occurrence (Style.Mode / Style.TREE).
// Geometry.EDGE is independent and the rest of Geometry includes dock and label overrides.
function linkStyle(raw) {
  const style = text(raw);
  const tree = /(?:^|;)TREE=([^;]*)/i.exec(style)?.[1]?.toUpperCase() || '';
  const mode = Number(/(?:^|;)Mode=(\d+)/i.exec(style)?.[1] || (tree ? 3 : 2));
  return { style, mode, tree };
}

function replaceToken(raw, key, value) {
  const token = value === '' ? '' : key + '=' + value + ';';
  const pattern = new RegExp('(^|;)' + key + '=[^;]*(;|$)', 'i');
  if (pattern.test(raw)) return raw.replace(pattern, (_, separator) => separator + token);
  if (!token) return raw;
  return raw + (raw && !raw.endsWith(';') ? ';' : '') + token;
}

function creationStyle(mutation) {
  if (mutation.style !== undefined || mutation.mode !== undefined || mutation.tree !== undefined)
    return normalizeLinkStyle(mutation, 'Mode=2;');
  const defaults = new Map([['direct',{mode:1}], ['auto',{mode:2}],
    ['orthogonal-rounded',{mode:3,tree:'OR'}], ['orthogonal-square',{mode:3,tree:'OS'}]]);
  const style = normalizeLinkStyle(defaults.get(mutation.defaultStyle) || {mode:3});
  // Only links created without manual routing data opt into subsequent layout changes.
  return mutation.points || mutation.path || mutation.geometry || mutation.edge != null ? style : style + 'AGLayout=1;';
}

function normalizeLinkStyle(mutation, previous = '') {
  if (mutation.style !== undefined && typeof mutation.style !== 'string') throw new Error('style must be a string');
  const base = mutation.style ?? previous;
  if (mutation.mode === undefined && mutation.tree === undefined) return base;
  const tree = mutation.tree ?? '';
  if (!['', 'OS', 'OR', 'LV', 'LH', 'V', 'H'].includes(tree)) throw new Error('invalid EA TREE style');
  const mode = mutation.mode ?? (tree ? 3 : linkStyle(base).mode);
  if (![1, 2, 3, 8].includes(mode)) throw new Error('invalid EA link mode');
  if (tree && mode !== 3) throw new Error('EA TREE style requires mode 3');
  return replaceToken(replaceToken(base, 'Mode', mode), 'TREE', tree);
}

function normalizeLinkGeometry(mutation, previous = '') {
  if (mutation.geometry != null && typeof mutation.geometry !== 'string') {
    throw new Error('geometry must be a string (EA t_diagramlinks.Geometry)');
  }
  if (mutation.edge != null) {
    const edge = Number(mutation.edge);
    if (!Number.isFinite(edge)) throw new Error('edge must be a finite number');
    return replaceToken(mutation.geometry ?? previous, 'EDGE', edge);
  }
  return mutation.geometry ?? null;
}

function resolveProvidedGuid(value, label = 'ea_guid') {
  const raw = text(value).trim();
  if (!raw) return null;
  const guid = /^\{[^{}]+\}$/.test(raw) ? raw : `{${raw}}`;
  if (!/^\{[^{}]+\}$/.test(guid)) throw new Error(`${label} must be an EA GUID like {XXXXXXXX-XXXX-XXXX-XXXX-XXXXXXXXXXXX}`);
  return guid;
}

function assertGuidFree(db, table, guid, label = 'EA GUID') {
  if (!guid) return;
  const conflict = db.prepare(`SELECT 1 AS present FROM ${table} WHERE ea_guid=? LIMIT 1`).get(guid);
  if (conflict) throw new Error(`${label} already exists: ${guid}`);
}

function readTagMap(db, table, idColumn, id) {
  const valueColumn = table === 't_connectortag' ? 'VALUE' : 'Value';
  const rows = db.prepare(`SELECT Property AS property, ${valueColumn} AS value FROM ${table} WHERE ${idColumn}=? ORDER BY PropertyID`).all(id);
  const tags = {};
  for (const row of rows) {
    const key = text(row.property);
    if (!key || key === 'schema_id') continue;
    tags[key] = text(row.value);
  }
  return tags;
}

function applyTagPatch(db, table, idColumn, id, properties) {
  if (properties === undefined || properties === null) return false;
  if (typeof properties !== 'object' || Array.isArray(properties)) {
    throw new Error('properties must be an object mapping tagged value names to values');
  }
  const valueColumn = table === 't_connectortag' ? 'VALUE' : 'Value';
  const notesColumn = table === 't_connectortag' ? 'NOTES' : 'Notes';
  for (const [rawKey, rawValue] of Object.entries(properties)) {
    const key = text(rawKey).trim();
    if (!key) throw new Error('tagged value name must not be empty');
    if (key === 'schema_id') throw new Error('schema_id is a canonical anchor and cannot be modified');
    const value = rawValue === null || rawValue === undefined ? '' : String(rawValue);
    const existing = db.prepare(`SELECT rowid AS row_id FROM ${table} WHERE ${idColumn}=? AND Property=?`).get(id, key);
    if (value === '') {
      if (existing) db.prepare(`DELETE FROM ${table} WHERE rowid=?`).run(existing.row_id);
    } else if (existing) {
      db.prepare(`UPDATE ${table} SET ${valueColumn}=? WHERE rowid=?`).run(value, existing.row_id);
    } else {
      db.prepare(`INSERT INTO ${table} (${idColumn},Property,${valueColumn},${notesColumn},ea_guid) VALUES (?,?,?,?,?)`)
        .run(id, key, value, '', newGuid());
    }
  }
  return true;
}

function elementOut(db, row, context) {
  const geometryRow = row.__geometry || null;
  const parentRow = row.ParentID ? db.prepare('SELECT ea_guid FROM t_object WHERE Object_ID=?').get(row.ParentID) : null;
  return {
    ea_guid: text(row.ea_guid),
    name: text(row.Name),
    type: rowType(db,context,'elements',row),
    description: text(row.Note),
    status: text(row.Status),
    alias: text(row.Alias),
    attributes: db.prepare('SELECT * FROM t_attribute WHERE Object_ID=? ORDER BY Pos,ID').all(row.Object_ID).map(attributeOut),
    properties: readTagMap(db, 't_objectproperties', 'Object_ID', row.Object_ID),
    parentGuid: parentRow ? text(parentRow.ea_guid) : null,
    packageGuid: db.prepare('SELECT ea_guid FROM t_package WHERE Package_ID=?').get(row.Package_ID)?.ea_guid || null,
    provenance: 'qea-working-model',
    geometry: geometryRow,
  };
}

function relationshipOut(db, row, context) {
  const source = db.prepare('SELECT ea_guid, Name FROM t_object WHERE Object_ID=?').get(row.Start_Object_ID);
  const target = db.prepare('SELECT ea_guid, Name FROM t_object WHERE Object_ID=?').get(row.End_Object_ID);
  return {
    ea_guid: text(row.ea_guid),
    name: text(row.Name),
    type: rowType(db,context,'relationships',row),
    description: text(row.Notes),
    direction: text(row.Direction),
    properties: readTagMap(db, 't_connectortag', 'ElementID', row.Connector_ID),
    source: source ? { ea_guid: text(source.ea_guid), name: text(source.Name) } : null,
    target: target ? { ea_guid: text(target.ea_guid), name: text(target.Name) } : null,
    provenance: 'qea-working-model',
  };
}

function diagramStereotype(row,mapping) {
  const fq = /(?:^|;)MDGDgm=([^;]+);?/.exec(row.StyleEx)?.[1];
  const known = mapping?.diagramProfiles?.find(d=>d.diagramProfile+'::'+d.stereotype===fq);
  return known?.stereotype || text(row.Stereotype) || fq || '';
}

function diagramStyle(style,profile) {
  const token = 'MDGDgm='+profile.diagramProfile+'::'+profile.stereotype;
  const prior = text(style);
  if (/(^|;)MDGDgm=/.test(prior)) return prior.replace(/(^|;)MDGDgm=[^;]*/,(_,prefix)=>prefix+token);
  return prior + (prior && !prior.endsWith(';') ? ';' : '') + token + ';';
}

function diagramOut(db, row, context) {
  const pkg = db.prepare('SELECT ea_guid FROM t_package WHERE Package_ID=?').get(row.Package_ID);
  return {
    ea_guid: text(row.ea_guid),
    name: text(row.Name),
    type: text(row.Diagram_Type),
    drawingStyle: drawingStyle(row.StyleEx),
    stereotype: diagramStereotype(row,context.typeMapping),
    description: text(row.Notes),
    packageGuid: pkg ? text(pkg.ea_guid) : null,
    parentElementGuid: row.ParentID ? db.prepare('SELECT ea_guid FROM t_object WHERE Object_ID=?').get(row.ParentID)?.ea_guid : null,
    provenance: 'qea-working-model',
    elements: [],
    relationships: [],
  };
}

function nextSequence(db, diagramId) {
  const row = db.prepare('SELECT COALESCE(MAX(Sequence), 0) AS max_sequence FROM t_diagramobjects WHERE Diagram_ID=?').get(diagramId);
  return Number(row.max_sequence) + 1;
}

function insertDiagramObject(db, diagramId, objectId, geometry, objectStyle = null) {
  const rect = geometry || { left: 0, top: 0, right: 0, bottom: 0 };
  db.prepare(
    'INSERT INTO t_diagramobjects (Diagram_ID,Object_ID,RectLeft,RectTop,RectRight,RectBottom,Sequence,ObjectStyle) VALUES (?,?,?,?,?,?,?,?)',
  ).run(diagramId, objectId, rect.left, rect.top, rect.right, rect.bottom, nextSequence(db, diagramId), objectStyle);
}

// EA stores per-diagram overrides, not a complete membership list. Both endpoints
// must be present. Match by connector ID so parallel relationships remain distinct.
function diagramConnectors(db, diagramId) {
  const rows = db.prepare(`
    WITH members AS (
      SELECT DISTINCT Object_ID FROM t_diagramobjects WHERE Diagram_ID=?
    ), overrides AS (
      SELECT ConnectorID, min(rowid) AS rid, max(Hidden<>0) AS hiddenFlag
      FROM t_diagramlinks WHERE DiagramID=? GROUP BY ConnectorID
    )
    SELECT c.Connector_ID,c.ea_guid,c.Name AS name,c.SourceIsAggregate,c.DestIsAggregate,
      src.ea_guid AS sourceGuid,dst.ea_guid AS targetGuid,
      (c.Start_Object_ID IN members AND c.End_Object_ID IN members) AS placed,
      dl.rowid AS row_id,dl.Path,dl.Style,dl.Geometry,o.hiddenFlag AS Hidden
    FROM t_connector c
    JOIN t_object src ON src.Object_ID=c.Start_Object_ID
    JOIN t_object dst ON dst.Object_ID=c.End_Object_ID
    LEFT JOIN overrides o ON o.ConnectorID=c.Connector_ID
    LEFT JOIN t_diagramlinks dl ON dl.rowid=o.rid
    WHERE o.rid IS NOT NULL OR placed
    ORDER BY c.Connector_ID`).all(diagramId,diagramId);
  if (!rows.some(r=>r.SourceIsAggregate===2 || r.DestIsAggregate===2)) return rows;
  const bounds = new Map(db.prepare(`SELECT o.ea_guid,d.RectLeft,d.RectRight,d.RectTop,d.RectBottom
    FROM t_diagramobjects d JOIN t_object o ON o.Object_ID=d.Object_ID WHERE d.Diagram_ID=?`)
    .all(diagramId).map(r=>[r.ea_guid,rectFromColumns(r)]));
  for (const row of rows) {
    // EA marks the whole with aggregation kind 2. Do not persist this
    // derived suppression as an explicit hide on the diagram link.
    const reverse = Number(row.DestIsAggregate) === 2;
    let composition;
    if (reverse || Number(row.SourceIsAggregate) === 2) {
      const whole = reverse ? row.targetGuid : row.sourceGuid;
      const part = reverse ? row.sourceGuid : row.targetGuid;
      const w = bounds.get(whole), p = bounds.get(part);
      const nested = Boolean(w && p && whole !== part && w.left <= p.left && w.right >= p.right &&
        w.top >= p.top && w.bottom <= p.bottom && (w.right - w.left > p.right - p.left || w.top - w.bottom > p.top - p.bottom));
      composition = { whole, part, nested, reverse };
    }
    row.composition = composition;
  }
  return rows;
}

function visibleLink(link) {
  return !link.unplaced && !link.hidden && !link.composition?.nested;
}

function ensureDiagramLink(db,diagramId,connector) {
  const find = db.prepare('SELECT rowid AS rowid,* FROM t_diagramlinks WHERE DiagramID=? AND ConnectorID=?');
  const existing = find.get(diagramId,connector.Connector_ID);
  if (existing) return existing;
  const contains = db.prepare('SELECT 1 FROM t_diagramobjects WHERE Diagram_ID=? AND Object_ID=?');
  if (!contains.get(diagramId,connector.Start_Object_ID) || !contains.get(diagramId,connector.End_Object_ID)) {
    throw new Error('relationship is not shown on this diagram: '+connector.ea_guid);
  }
  insertDiagramLink(db,diagramId,connector.Connector_ID,'','','Mode=2;');
  return find.get(diagramId,connector.Connector_ID);
}

function insertDiagramLink(db, diagramId, connectorId, routePath, linkGeometry, style, hidden=false) {
  db.prepare(
    'INSERT INTO t_diagramlinks (DiagramID,ConnectorID,Geometry,Style,Hidden,Path) VALUES (?,?,?,?,?,?)',
  ).run(diagramId, connectorId, linkGeometry || '', style, hidden ? 1 : 0, routePath || '');
}

function diagramRoutingBoxes(db, diagramId) {
  const rows = db.prepare(
    'SELECT o.ea_guid AS ea_guid, d.RectLeft AS RectLeft, d.RectTop AS RectTop, d.RectRight AS RectRight, d.RectBottom AS RectBottom '
    + 'FROM t_diagramobjects d JOIN t_object o ON o.Object_ID=d.Object_ID WHERE d.Diagram_ID=?',
  ).all(diagramId);
  const rects = new Map();
  for (const row of rows) {
    const r = rectFromColumns(row);
    if (r) rects.set(text(row.ea_guid), { x: r.left, y: -r.top, width: r.right - r.left, height: r.top - r.bottom });
  }
  return rects;
}

// Use the canvas router in positive-down coordinates. Existing automatic routes in
// QEA include their two box intersections. Custom routes contain only user bends.
function autoPath(a, b, obstacles, geometry) {
  if (!a || !b) return [];
  return docked(a, b, obstacles, 'auto', geometry)
    .map(p => ({ x: Math.round(p.x), y: Math.round(-p.y) || 0 }));
}

// Generate deterministic orthogonal routes for diagram links and persist them
// into the EA geometry columns (t_diagramlinks.Path as x:y;x:y, Geometry EDGE
// token when empty). Only geometry columns are touched. Existing paths are
// preserved unless reroute is explicitly requested.
function routeDiagramLinks(db, diagramId, options = {}) {
  const boxes = diagramRoutingBoxes(db, diagramId);
  const obstacles = [...boxes.values()];
  const linkRows = diagramConnectors(db,diagramId);
  const onlyGuid = options.connectorGuid ? text(options.connectorGuid) : null;
  const routes = {};
  if (options.memberCount != null && options.reroute) {
    const visible = linkRows.filter(l => l.placed && !l.Hidden && !l.composition?.nested);
    const simple = options.memberCount <= 6 && visible.length <= 6 && !linkRows.some(l => l.composition?.nested);
    const edges = visible.filter(l => /(?:^|;)AGLayout=1;/i.test(l.Style))
      .map(link => ({link, a:boxes.get(link.sourceGuid), b:boxes.get(link.targetGuid)}))
      .filter(e => e.a && e.b && e.a !== e.b);
    const paths = simple || !edges.length ? [] : batchRoute(edges, obstacles, 12);
    const save = db.prepare('UPDATE t_diagramlinks SET Path=?,Geometry=?,Style=? WHERE rowid=?');
    edges.forEach(({link,a,b}, i) => {
      const line = paths[i];
      if (!simple && !(line?.length >= 2)) return;
      const path = simple ? '' : layoutLib.serializeRoutePoints(line.slice(1,-1).map(p => ({x:Math.round(p.x),y:-Math.round(p.y)})));
      const geometry = simple ? text(link.Geometry).replace(/(?:^|;)(?:SX|SY|EX|EY)=[^;]*/gi,'').replace(/^;/,'')
        : withDocks(link.Geometry,a,b,line);
      const style = normalizeLinkStyle(simple ? {mode:1} : {mode:3,tree:'OR'},link.Style);
      save.run(path, geometry, style, link.row_id);
      link.Style = style;
      routes[text(link.ea_guid)] = {path,geometry,points:syncLib.parseRoutePoints(path),edge:syncLib.parseEdgeToken(geometry),...linkStyle(style)};
    });
  }
  const saveRoute = db.prepare('UPDATE t_diagramlinks SET Path=?,Geometry=? WHERE rowid=?');
  for (const link of linkRows) {
    if (!link.placed || link.Hidden || link.composition?.nested) continue;
    const connectorGuid = text(link.ea_guid);
    if (onlyGuid && connectorGuid !== onlyGuid) continue;
    if (options.movedGuid && link.sourceGuid !== options.movedGuid && link.targetGuid !== options.movedGuid) continue;
    // Custom/Bezier Path holds user bends. Direct links have no bends to recompute.
    if (linkStyle(link.Style).mode !== 2) continue;
    if (!options.reroute && text(link.Path).trim() !== '') continue;
    const points = autoPath(boxes.get(link.sourceGuid), boxes.get(link.targetGuid), obstacles, link.Geometry);
    if (!points.length) continue;
    const path = layoutLib.serializeRoutePoints(points);
    const geometry = text(link.Geometry).trim() ? text(link.Geometry) : 'EDGE=1;';
    if (link.row_id == null) insertDiagramLink(db,diagramId,link.Connector_ID,path,geometry,'Mode=2;');
    else saveRoute.run(path, geometry, link.row_id);
    routes[connectorGuid] = {
      path,
      points: syncLib.parseRoutePoints(path),
      geometry,
      edge: syncLib.parseEdgeToken(geometry),
      ...linkStyle(link.Style),
    };
  }
  return routes;
}

function addPackage(db, mutation) {
  const parent = packageByGuid(db, mutation.parentGuid);
  const pkg = mutation.package || {};
  const name = text(pkg.name).trim();
  if (!name) throw new Error('package.name must not be empty');
  const guid = resolveProvidedGuid(pkg.ea_guid) || newGuid();
  assertGuidFree(db, 't_package', guid);
  assertGuidFree(db, 't_object', guid);
  const result = db.prepare('INSERT INTO t_package (Name, Parent_ID, Notes, ea_guid) VALUES (?,?,?,?)')
    .run(name, parent.Package_ID, text(pkg.description), guid);
  // EA stores the corresponding Package object in its parent, linked by PDATA1.
  db.prepare("INSERT INTO t_object (Object_Type, Name, Package_ID, PDATA1, ea_guid, Note) VALUES ('Package',?,?,?,?,?)")
    .run(name, parent.Package_ID, String(result.lastInsertRowid), guid, text(pkg.description));
  return { package: { ea_guid: guid, name, parentGuid: parent.ea_guid, description: text(pkg.description) } };
}

function updatePackage(db, mutation) {
  const pkg = packageByGuid(db, mutation.guid);
  if (!Object.hasOwn(mutation.patch || {}, 'description')) throw new Error('package.description is required');
  const description = text(mutation.patch.description);
  // A model root can have only a t_package row. EA mirrors child package notes on the Package element.
  const object = db.prepare("SELECT Object_ID FROM t_object WHERE ea_guid=? AND Object_Type='Package'").get(pkg.ea_guid);
  if (object) {
    assertDraftElement(db, object);
    db.prepare('UPDATE t_object SET Note=? WHERE Object_ID=?').run(description, object.Object_ID);
  }
  db.prepare('UPDATE t_package SET Notes=? WHERE Package_ID=?').run(description, pkg.Package_ID);
  return { package: { ea_guid: pkg.ea_guid, name: pkg.Name, description } };
}

function removeEmptyPackage(db, mutation) {
  const pkg = packageByGuid(db, mutation.guid);
  const obj = resolveObjectRow(db, { guid: pkg.ea_guid });
  assertDraftElement(db, obj);
  if (!pkg.Parent_ID || obj.Object_Type !== 'Package' || Number(obj.PDATA1) !== pkg.Package_ID ||
      db.prepare('SELECT 1 FROM t_package WHERE Parent_ID=?').get(pkg.Package_ID) ||
      db.prepare('SELECT 1 FROM t_object WHERE Package_ID=? OR ParentID=?').get(pkg.Package_ID, obj.Object_ID) ||
      db.prepare('SELECT 1 FROM t_diagram WHERE Package_ID=? OR ParentID=?').get(pkg.Package_ID, obj.Object_ID) ||
      db.prepare('SELECT 1 FROM t_diagramobjects WHERE Object_ID=?').get(obj.Object_ID) ||
      db.prepare('SELECT 1 FROM t_objecttests WHERE Object_ID=?').get(obj.Object_ID) ||
      db.prepare('SELECT 1 FROM t_objectproperties WHERE Object_ID=?').get(obj.Object_ID) ||
      db.prepare('SELECT 1 FROM t_connector WHERE Start_Object_ID=? OR End_Object_ID=?').get(obj.Object_ID, obj.Object_ID)) {
    throw new Error('cannot undo creation of a non-empty or referenced package');
  }
  db.prepare('DELETE FROM t_object WHERE Object_ID=?').run(obj.Object_ID);
  db.prepare('DELETE FROM t_package WHERE Package_ID=?').run(pkg.Package_ID);
  return { guid: pkg.ea_guid };
}

function testCaseOut(row) {
  return { name:row.Test, testClass:row.TestClass, type:row.TestType, status:row.Status,
    notes:row.Notes, input:row.InputData, acceptance:row.AcceptanceCriteria, results:row.Results,
    runBy:row.RunBy, checkBy:row.CheckBy, dateRun:row.DateRun };
}

function writeTestCase(db, mutation) {
  const owner = resolveObjectRow(db, mutation);
  assertDraftElement(db, owner);
  const previous = mutation.previous;
  const id = owner.Object_ID;
  // EA identifies tests by owner, name and class. Never replace another test on rename.
  const key = [id, previous?.name, previous?.testClass];
  const where = ' WHERE Object_ID=? AND Test=? AND TestClass=?';
  if (mutation.type !== 'addTestCase') {
    if (!previous) throw new Error('需要原测试用例');
    const current = db.prepare('SELECT * FROM t_objecttests' + where).get(...key);
    if (!current || Object.entries(testCaseOut(current)).some(([k,v])=>previous[k]!==v))
      throw new Error('测试用例已变化，请刷新后重试');
    if (mutation.type === 'removeTestCase') {
      db.prepare('DELETE FROM t_objecttests' + where).run(...key);
      return {guid:owner.ea_guid,removed:previous};
    }
  }
  const tc = mutation.testCase || {};
  if (!text(tc.name).trim() || !Number.isInteger(tc.testClass)) throw new Error('需要测试名称和类别');
  const fields = [tc.name,tc.testClass,tc.type,tc.status,tc.notes,tc.input,tc.acceptance,tc.results,tc.runBy,tc.checkBy,tc.dateRun]
    .map(v=>v??null);
  if (mutation.type === 'addTestCase') {
    db.prepare('INSERT INTO t_objecttests (Object_ID,Test,TestClass,TestType,Status,Notes,InputData,AcceptanceCriteria,Results,RunBy,CheckBy,DateRun) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run(id,...fields);
  } else {
    db.prepare('UPDATE t_objecttests SET Test=?,TestClass=?,TestType=?,Status=?,Notes=?,InputData=?,AcceptanceCriteria=?,Results=?,RunBy=?,CheckBy=?,DateRun=?' + where).run(...fields,...key);
  }
  return {guid:owner.ea_guid,testCase:testCaseOut(db.prepare('SELECT * FROM t_objecttests'+where).get(id,tc.name,tc.testClass))};
}

function attributeOut(row) {
  return {
    id: row.ID, ea_guid: text(row.ea_guid), name: text(row.Name), type: text(row.Type),
    // EA Attribute.Alias is stored in t_attribute.Style.
    alias: text(row.Style), scope: text(row.Scope), value: text(row.Default), description: text(row.Notes),
    lowerBound: text(row.LowerBound), upperBound: text(row.UpperBound),
    static: Boolean(row.IsStatic), collection: Boolean(row.IsCollection), ordered: Boolean(row.IsOrdered),
    stereotype: text(row.Stereotype), classifier: text(row.Classifier),
  };
}

function addAttribute(db, mutation) {
  const owner = resolveObjectRow(db, mutation);
  assertDraftElement(db, owner);
  if (owner.Object_Type === 'Package') throw new Error('cannot add an attribute to a package');
  const attr = mutation.attribute || {};
  const name = text(attr.name).trim();
  if (!name) throw new Error('attribute.name is required');
  const guid = resolveProvidedGuid(attr.ea_guid) || newGuid();
  assertGuidFree(db, 't_attribute', guid);
  const pos = db.prepare('SELECT COALESCE(MAX(Pos),0)+16 AS next FROM t_attribute WHERE Object_ID=?').get(owner.Object_ID).next;
  db.prepare('INSERT INTO t_attribute (Object_ID,ea_guid,Name,Type,Scope,"Default",Notes,Pos,LowerBound,UpperBound,IsStatic,IsCollection,IsOrdered,Stereotype,Classifier,Style) '
    + 'VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(owner.Object_ID, guid, name, text(attr.type ?? 'String'),
    text(attr.scope ?? 'Public'), text(attr.value), text(attr.description), pos, text(attr.lowerBound),
    text(attr.upperBound), Number(!!attr.static), Number(!!attr.collection), Number(!!attr.ordered),
    text(attr.stereotype), text(attr.classifier), text(attr.alias));
  return { attribute: attributeOut(db.prepare('SELECT * FROM t_attribute WHERE ea_guid=?').get(guid)) };
}

function updateAttribute(db, mutation) {
  const owner = resolveObjectRow(db, mutation);
  assertDraftElement(db, owner);
  if (owner.Object_Type === 'Package') throw new Error('cannot edit an attribute on a package');
  const guid = resolveProvidedGuid(mutation.attributeGuid);
  if (!guid && !Number.isSafeInteger(mutation.attributeId)) throw new Error('attributeGuid or attributeId is required');
  // Legacy EA files may contain GUID-less rows. Only use the native ID for those rows.
  const row = guid
    ? db.prepare('SELECT ID FROM t_attribute WHERE Object_ID=? AND ea_guid=?').get(owner.Object_ID, guid)
    : db.prepare("SELECT ID FROM t_attribute WHERE Object_ID=? AND ID=? AND COALESCE(ea_guid,'')=''").get(owner.Object_ID, mutation.attributeId);
  if (!row) throw new Error('attribute not found on this element');
  const patch = mutation.patch || {};
  const columns = { name: 'Name', type: 'Type', scope: 'Scope', stereotype: 'Stereotype', alias: 'Style', value: '"Default"', description: 'Notes' };
  const updates = [], values = [];
  for (const [field, column] of Object.entries(columns)) {
    if (!Object.hasOwn(patch, field)) continue;
    const value = text(patch[field]);
    if (field === 'name' && !value.trim()) throw new Error('attribute.name must not be empty');
    updates.push(column + '=?');
    values.push(field === 'name' ? value.trim() : value);
  }
  if (!updates.length) throw new Error('updateAttribute patch must include an editable field');
  db.prepare('UPDATE t_attribute SET ' + updates.join(',') + ' WHERE ID=?').run(...values, row.ID);
  return { attribute: attributeOut(db.prepare('SELECT * FROM t_attribute WHERE ID=?').get(row.ID)) };
}

function removeAttribute(db, mutation) {
  const owner = resolveObjectRow(db, mutation);
  assertDraftElement(db, owner);
  const guid = resolveProvidedGuid(mutation.attributeGuid);
  if (!guid) throw new Error('attributeGuid is required');
  const row = db.prepare('SELECT * FROM t_attribute WHERE Object_ID=? AND ea_guid=?').get(owner.Object_ID, guid);
  if (!row) throw new Error('No matching attribute found');
  db.prepare('DELETE FROM t_attribute WHERE ID=?').run(row.ID);
  return { attribute: attributeOut(row) };
}

function addElement(db, mutation, context) {
  const pkg = packageByGuid(db, mutation.packageGuid);
  const element = mutation.element || {};
  if (!text(element.name).trim()) throw new Error('addElement requires element.name');
  const mapped = validateElementType(context, element.type);
  const eaGuid = resolveProvidedGuid(element.ea_guid || element.eaGuid || mutation.ea_guid) || newGuid();
  assertGuidFree(db, 't_object', eaGuid);
  const baseType = mapped?.baseType || syncLib.elementObjectType(element.type);
  const stereotype = mapped?.stereotype || syncLib.canonicalArchimateType(element.type);
  let parentId = null;
  const parentLocator = element.parentGuid || element.parent;
  if (parentLocator) {
    const parentRow = resolveObjectRow(db, { guid: parentLocator, id: parentLocator });
    parentId = parentRow.Object_ID;
  }
  const status = text(element.status) || 'Proposed';
  db.prepare(
    'INSERT INTO t_object (Object_Type,Name,Alias,Note,Package_ID,Stereotype,Status,ea_guid,ParentID) VALUES (?,?,?,?,?,?,?,?,?)',
  ).run(baseType, text(element.name), text(element.alias), text(element.description), pkg.Package_ID, stereotype, status, eaGuid, parentId);
  writeProfile(db,context,eaGuid,mapped);
  const objectRow = db.prepare('SELECT * FROM t_object WHERE ea_guid=?').get(eaGuid);
  if (element.properties !== undefined) {
    applyTagPatch(db, 't_objectproperties', 'Object_ID', objectRow.Object_ID, element.properties);
  }

  let geometry = null;
  if (mutation.diagramGuid) {
    const diagram = resolveDiagramRow(db, { diagramGuid: mutation.diagramGuid });
    assertDraftDiagram(db, diagram);
    geometry = normalizeGeometry(mutation.geometry !== undefined ? mutation.geometry : element.geometry);
    insertDiagramObject(db, diagram.Diagram_ID, objectRow.Object_ID, geometry, mutation.objectStyle);
  }
  const row = db.prepare('SELECT * FROM t_object WHERE ea_guid=?').get(eaGuid);
  const out = elementOut(db, row, context);
  out.geometry = geometry;
  return { element: out };
}

function updateElement(db, mutation, context) {
  const row = resolveObjectRow(db, mutation);
  assertDraftElement(db, row);
  const patch = mutation.patch || {};
  const set = [];
  const args = [];
  if (Object.hasOwn(patch, 'name')) {
    if (!text(patch.name).trim()) throw new Error('element.name must not be empty');
    set.push('Name=?'); args.push(text(patch.name));
  }
  if (Object.hasOwn(patch, 'description')) { set.push('Note=?'); args.push(text(patch.description)); }
  if (Object.hasOwn(patch, 'status')) { set.push('Status=?'); args.push(text(patch.status)); }
  if (Object.hasOwn(patch, 'alias')) { set.push('Alias=?'); args.push(text(patch.alias)); }
  if (Object.hasOwn(patch, 'type')) {
    const mapped = validateElementType(context, patch.type);
    writeProfile(db,context,row.ea_guid,mapped);
    set.push('Object_Type=?');
    args.push(mapped?.baseType || syncLib.elementObjectType(patch.type));
    set.push('Stereotype=?');
    args.push(mapped?.stereotype || syncLib.canonicalArchimateType(patch.type));
  }
  const hasProperties = Object.hasOwn(patch, 'properties');
  if (!set.length && !hasProperties) throw new Error('updateElement patch must include name, description, status, alias, type, or properties');
  if (set.length) db.prepare('UPDATE t_object SET ' + set.join(',') + ' WHERE Object_ID=?').run(...args, row.Object_ID);
  if (hasProperties) applyTagPatch(db, 't_objectproperties', 'Object_ID', row.Object_ID, patch.properties);
  const updated = db.prepare('SELECT * FROM t_object WHERE Object_ID=?').get(row.Object_ID);
  return { element: elementOut(db, updated, context) };
}

function connectorDiagramLinks(db, connectorId) {
  return db.prepare(
    'SELECT d.ea_guid AS diagram_guid, dl.Path AS Path, dl.Geometry AS Geometry, dl.Style AS Style, dl.Hidden AS Hidden '
    + 'FROM t_diagramlinks dl JOIN t_diagram d ON d.Diagram_ID=dl.DiagramID '
    + 'WHERE dl.ConnectorID=? ORDER BY d.Diagram_ID',
  ).all(connectorId).map((link) => ({
    diagramGuid: text(link.diagram_guid),
    path: text(link.Path),
    geometry: text(link.Geometry),
    style: text(link.Style),
    hidden: Number(link.Hidden) === 1,
  }));
}

function removeElement(db, mutation, context) {
  const row = resolveObjectRow(db, mutation);
  assertDraftElement(db, row);
  if (row.Object_Type === 'Package' || db.prepare('SELECT 1 FROM t_diagram WHERE ParentID=?').get(row.Object_ID)) {
    throw new Error('cannot remove a package or an element owning diagrams');
  }
  const connectors = db.prepare(
    'SELECT * FROM t_connector WHERE Start_Object_ID=? OR End_Object_ID=? ORDER BY Connector_ID',
  ).all(row.Object_ID, row.Object_ID);
  for (const connector of connectors) {
    if (isCanonicalConnector(db, connector.Connector_ID)) throw new Error(READONLY_MESSAGE);
  }
  const deleted = elementOut(db, row, context);
  const memberships = db.prepare(
    'SELECT d.ea_guid AS diagram_guid, do.RectLeft AS RectLeft, do.RectTop AS RectTop, do.RectRight AS RectRight, do.RectBottom AS RectBottom '
    + 'FROM t_diagramobjects do JOIN t_diagram d ON d.Diagram_ID=do.Diagram_ID WHERE do.Object_ID=? ORDER BY d.Diagram_ID',
  ).all(row.Object_ID).map((entry) => ({
    diagramGuid: text(entry.diagram_guid),
    geometry: rectFromColumns(entry),
  }));
  const removedRelationships = connectors.map((connector) => ({
    ...relationshipOut(db, connector, context),
    links: connectorDiagramLinks(db, connector.Connector_ID),
  }));
  for (const connector of connectors) {
    db.prepare('DELETE FROM t_diagramlinks WHERE ConnectorID=?').run(connector.Connector_ID);
    db.prepare('DELETE FROM t_connectorconstraint WHERE ConnectorID=?').run(connector.Connector_ID);
    db.prepare('DELETE FROM t_connectortag WHERE ElementID=?').run(connector.Connector_ID);
    db.prepare("DELETE FROM t_xref WHERE Client=? AND Name='Stereotypes'").run(connector.ea_guid);
    db.prepare('DELETE FROM t_connector WHERE Connector_ID=?').run(connector.Connector_ID);
  }
  db.prepare('DELETE FROM t_diagramobjects WHERE Object_ID=?').run(row.Object_ID);
  db.prepare('DELETE FROM t_attribute WHERE Object_ID=?').run(row.Object_ID);
  db.prepare('DELETE FROM t_objecttests WHERE Object_ID=?').run(row.Object_ID);
  db.prepare('DELETE FROM t_objectproperties WHERE Object_ID=?').run(row.Object_ID);
  db.prepare('DELETE FROM t_objectconstraint WHERE Object_ID=?').run(row.Object_ID);
  db.prepare("DELETE FROM t_xref WHERE Client=? AND Name='Stereotypes'").run(row.ea_guid);
  db.prepare('DELETE FROM t_object WHERE Object_ID=?').run(row.Object_ID);
  return { deleted, removedRelationships, memberships };
}

function addRelationship(db, mutation, context) {
  const relationship = mutation.relationship || {};
  if (!text(relationship.name).trim()) throw new Error('addRelationship requires relationship.name');
  if (!relationship.sourceGuid || !relationship.targetGuid) {
    throw new Error('addRelationship requires sourceGuid and targetGuid');
  }
  const source = resolveObjectRow(db, { guid: relationship.sourceGuid });
  const target = resolveObjectRow(db, { guid: relationship.targetGuid });
  const mapped = validateRelationshipType(db, context, relationship.type, source, target);
  const baseRelation = syncLib.relationshipMap(relationship.type, context.bundle.config?.eaRelationshipSemantics);
  const semantics = mapped
    ? {
      connectorType: mapped.baseType,
      direction: mapped.direction || baseRelation.direction,
      sourceIsAggregate: mapped.sourceIsAggregate ?? baseRelation.sourceIsAggregate,
      stereotype: mapped.stereotype,
    }
    : {
      ...baseRelation,
      stereotype: syncLib.canonicalArchimateType(relationship.type),
    };
  const eaGuid = resolveProvidedGuid(relationship.ea_guid || relationship.eaGuid || mutation.ea_guid) || newGuid();
  assertGuidFree(db, 't_connector', eaGuid);
  db.prepare(
    'INSERT INTO t_connector (Name,Direction,Notes,Connector_Type,Stereotype,Start_Object_ID,End_Object_ID,SourceIsAggregate,DestIsAggregate,ea_guid) VALUES (?,?,?,?,?,?,?,?,?,?)',
  ).run(
    text(relationship.name),
    semantics.direction || 'Source -> Destination',
    text(relationship.description),
    semantics.connectorType,
    semantics.stereotype,
    source.Object_ID,
    target.Object_ID,
    Number(semantics.sourceIsAggregate || 0),
    0,
    eaGuid,
  );
  writeProfile(db,context,eaGuid,mapped,true);
  const style = creationStyle(mutation);
  const routePath = mutation.mode === 1 ? '' : normalizeRouteInput(mutation);
  const linkGeometry = normalizeLinkGeometry(mutation);
  if (mutation.diagramGuid) {
    const diagram = resolveDiagramRow(db, { diagramGuid: mutation.diagramGuid });
    assertDraftDiagram(db, diagram);
  }
  const connectorRow = db.prepare('SELECT * FROM t_connector WHERE ea_guid=?').get(eaGuid);
  if (relationship.properties !== undefined) {
    applyTagPatch(db, 't_connectortag', 'ElementID', connectorRow.Connector_ID, relationship.properties);
  }
  let autoRoute = null;
  if (mutation.diagramGuid) {
    const diagram = resolveDiagramRow(db, { diagramGuid: mutation.diagramGuid });
    insertDiagramLink(db, diagram.Diagram_ID, connectorRow.Connector_ID, routePath, linkGeometry, style,mutation.hidden===true);
    if (routePath === null) {
      const routes = routeDiagramLinks(db, diagram.Diagram_ID, { connectorGuid: eaGuid, reroute: true });
      autoRoute = routes[eaGuid] || null;
    }
  }
  const out = relationshipOut(db, connectorRow, context);
  return autoRoute ? { relationship: out, route: autoRoute } : { relationship: out };
}

function updateRelationship(db, mutation, context) {
  const row = resolveConnectorRow(db, mutation);
  assertDraftRelationship(db, row);
  const patch = mutation.patch || {};
  const set = [];
  const args = [];
  let source = db.prepare('SELECT * FROM t_object WHERE Object_ID=?').get(row.Start_Object_ID);
  let target = db.prepare('SELECT * FROM t_object WHERE Object_ID=?').get(row.End_Object_ID);
  let endpointsChanged = false;
  if (Object.hasOwn(patch, 'sourceGuid')) {
    source = resolveObjectRow(db, { guid: patch.sourceGuid });
    set.push('Start_Object_ID=?'); args.push(source.Object_ID);
    endpointsChanged = true;
  }
  if (Object.hasOwn(patch, 'targetGuid')) {
    target = resolveObjectRow(db, { guid: patch.targetGuid });
    set.push('End_Object_ID=?'); args.push(target.Object_ID);
    endpointsChanged = true;
  }
  if (Object.hasOwn(patch, 'name')) {
    if (!text(patch.name).trim()) throw new Error('relationship.name must not be empty');
    set.push('Name=?'); args.push(text(patch.name));
  }
  if (Object.hasOwn(patch, 'description')) { set.push('Notes=?'); args.push(text(patch.description)); }
  const effectiveType = Object.hasOwn(patch, 'type')
    ? patch.type
    : rowType(db,context,'relationships',row);
  if (Object.hasOwn(patch, 'type') || endpointsChanged) {
    const mapped = validateRelationshipType(db, context, effectiveType, source, target);
    if (Object.hasOwn(patch, 'type')) {
      writeProfile(db,context,row.ea_guid,mapped,true);
      const baseRelation = syncLib.relationshipMap(effectiveType, context.bundle.config?.eaRelationshipSemantics);
      const semantics = mapped
        ? {
          connectorType: mapped.baseType,
          direction: mapped.direction || baseRelation.direction,
          sourceIsAggregate: mapped.sourceIsAggregate ?? baseRelation.sourceIsAggregate,
          stereotype: mapped.stereotype,
        }
        : { ...baseRelation, stereotype: syncLib.canonicalArchimateType(effectiveType) };
      set.push('Connector_Type=?'); args.push(semantics.connectorType);
      set.push('Stereotype=?'); args.push(semantics.stereotype);
      set.push('Direction=?'); args.push(semantics.direction || 'Source -> Destination');
      set.push('SourceIsAggregate=?'); args.push(Number(semantics.sourceIsAggregate || 0));
    }
  }
  const hasProperties = Object.hasOwn(patch, 'properties');
  if (!set.length && !hasProperties) {
    throw new Error('updateRelationship patch must include name, description, type, sourceGuid, targetGuid, or properties');
  }
  if (set.length) db.prepare('UPDATE t_connector SET ' + set.join(',') + ' WHERE Connector_ID=?').run(...args, row.Connector_ID);
  if (hasProperties) applyTagPatch(db, 't_connectortag', 'ElementID', row.Connector_ID, patch.properties);
  const updated = db.prepare('SELECT * FROM t_connector WHERE Connector_ID=?').get(row.Connector_ID);
  return { relationship: relationshipOut(db, updated, context) };
}

function removeRelationship(db, mutation, context) {
  const row = resolveConnectorRow(db, mutation);
  assertDraftRelationship(db, row);
  const deleted = relationshipOut(db, row, context);
  db.prepare('DELETE FROM t_diagramlinks WHERE ConnectorID=?').run(row.Connector_ID);
  db.prepare('DELETE FROM t_connectorconstraint WHERE ConnectorID=?').run(row.Connector_ID);
  db.prepare('DELETE FROM t_connectortag WHERE ElementID=?').run(row.Connector_ID);
  db.prepare("DELETE FROM t_xref WHERE Client=? AND Name='Stereotypes'").run(row.ea_guid);
  db.prepare('DELETE FROM t_connector WHERE Connector_ID=?').run(row.Connector_ID);
  return { deleted };
}

function addDiagram(db, mutation, context) {
  const pkg = packageByGuid(db, mutation.packageGuid);
  const diagram = mutation.diagram || {};
  if (!text(diagram.name).trim()) throw new Error('addDiagram requires diagram.name');
  const eaGuid = resolveProvidedGuid(diagram.ea_guid || diagram.eaGuid || mutation.ea_guid) || newGuid();
  assertGuidFree(db, 't_diagram', eaGuid);
  if (context.off && !context.mdg) throw new Error('Cannot create diagram while workspace technology is disabled');
  const profile = context.mdg && resolveDiagram(context, diagram);
  const stereotype = profile?.stereotype || text(diagram.stereotype) || text(context.typeMapping?.diagramStereotype);
  const diagramType = profile?.type || validateDiagramType(text(diagram.type).trim() || 'Logical');
  let parentId = null;
  if (diagram.parentElementGuid) {
    const parentRow = resolveObjectRow(db, { guid: diagram.parentElementGuid });
    assertDraftElement(db, parentRow);
    if (parentRow.Package_ID !== pkg.Package_ID || parentRow.Object_Type === 'Package') {
      throw new Error('diagram owner must be an element in the selected package');
    }
    parentId = parentRow.Object_ID;
  }
  db.prepare(
    'INSERT INTO t_diagram (Package_ID,ParentID,Diagram_Type,Name,Notes,Stereotype,ea_guid) VALUES (?,?,?,?,?,?,?)',
  ).run(pkg.Package_ID, parentId, diagramType, text(diagram.name), text(diagram.description), stereotype, eaGuid);
  if (profile || diagram.drawingStyle) {
    const style = profile ? diagramStyle('',profile) : '';
    db.prepare('UPDATE t_diagram SET StyleEx=? WHERE ea_guid=?').run(withDrawingStyle(style,diagram.drawingStyle || 'normal'),eaGuid);
  }
  const row = db.prepare('SELECT * FROM t_diagram WHERE ea_guid=?').get(eaGuid);
  return { diagram: diagramOut(db, row, context) };
}

// A visual override only. No caller-supplied StyleEx or model changes.
function setDiagramDrawingStyle(db,mutation) {
  const diagram=resolveDiagramRow(db,mutation);
  const style=withDrawingStyle(diagram.StyleEx,mutation.style);
  db.prepare('UPDATE t_diagram SET StyleEx=? WHERE Diagram_ID=?').run(style,diagram.Diagram_ID);
  return {diagramGuid:diagram.ea_guid,drawingStyle:mutation.style};
}

function updateDiagram(db, mutation, context) {
  const row = resolveDiagramRow(db, mutation);
  assertDraftDiagram(db, row);
  const patch = mutation.patch || {};
  const set = [];
  const args = [];
  if (Object.hasOwn(patch, 'name')) {
    if (!text(patch.name).trim()) throw new Error('diagram.name must not be empty');
    set.push('Name=?'); args.push(text(patch.name));
  }
  if (Object.hasOwn(patch, 'description')) { set.push('Notes=?'); args.push(text(patch.description)); }
  if (context.mdg && (Object.hasOwn(patch, 'type') || Object.hasOwn(patch, 'stereotype'))) {
    const profile = resolveDiagram(context, patch);
    set.push('Diagram_Type=?', 'Stereotype=?');
    args.push(profile.type, profile.stereotype);
    set.push('StyleEx=?');
    args.push(diagramStyle(row.StyleEx,profile));
  } else {
    if (Object.hasOwn(patch, 'type')) { set.push('Diagram_Type=?'); args.push(validateDiagramType(patch.type)); }
    if (Object.hasOwn(patch, 'stereotype')) { set.push('Stereotype=?'); args.push(text(patch.stereotype)); }
  }
  if (!set.length) throw new Error('updateDiagram patch must include name, description, type, or stereotype');
  db.prepare('UPDATE t_diagram SET ' + set.join(',') + ' WHERE Diagram_ID=?').run(...args, row.Diagram_ID);
  const updated = db.prepare('SELECT * FROM t_diagram WHERE Diagram_ID=?').get(row.Diagram_ID);
  return { diagram: diagramOut(db, updated, context) };
}

function removeDiagram(db, mutation, context) {
  const row = resolveDiagramRow(db, mutation);
  assertDraftDiagram(db, row);
  const deleted = diagramOut(db, row, context);
  db.prepare('DELETE FROM t_diagramlinks WHERE DiagramID=?').run(row.Diagram_ID);
  db.prepare('DELETE FROM t_diagramobjects WHERE Diagram_ID=?').run(row.Diagram_ID);
  db.prepare('DELETE FROM t_diagram WHERE Diagram_ID=?').run(row.Diagram_ID);
  return { deleted };
}

function addExistingElementToDiagram(db, mutation, context) {
  const diagram = resolveDiagramRow(db, mutation);
  assertDraftDiagram(db, diagram);
  const row = resolveObjectRow(db, { guid: mutation.guid, id: mutation.id });
  const existing = db.prepare('SELECT * FROM t_diagramobjects WHERE Diagram_ID=? AND Object_ID=?').get(diagram.Diagram_ID, row.Object_ID);
  if (existing) {
    return {
      diagram: { ea_guid: text(diagram.ea_guid), name: text(diagram.Name) },
      element: elementOut(db, row, context),
      geometry: rectFromColumns(existing),
      created: false,
      updated: false,
    };
  }
  const geometry = normalizeGeometry(mutation.geometry);
  insertDiagramObject(db, diagram.Diagram_ID, row.Object_ID, geometry, mutation.objectStyle);
  return {
    diagram: { ea_guid: text(diagram.ea_guid), name: text(diagram.Name) },
    element: elementOut(db, row, context),
    geometry,
    created: true,
    updated: false,
  };
}

function removeExistingElementFromDiagram(db, mutation, context) {
  const diagram = resolveDiagramRow(db, mutation);
  assertDraftDiagram(db, diagram);
  const row = resolveObjectRow(db, { guid: mutation.guid, id: mutation.id });
  const existing = db.prepare('SELECT rowid AS row_id FROM t_diagramobjects WHERE Diagram_ID=? AND Object_ID=?').get(diagram.Diagram_ID, row.Object_ID);
  if (!existing) throw new Error('element is not a member of this diagram: ' + (mutation.guid || mutation.id));
  const removedLinks = db.prepare(
    'SELECT dl.rowid AS row_id, c.ea_guid, c.Name FROM t_diagramlinks dl '
    + 'JOIN t_connector c ON c.Connector_ID=dl.ConnectorID '
    + 'WHERE dl.DiagramID=? AND (c.Start_Object_ID=? OR c.End_Object_ID=?)',
  ).all(diagram.Diagram_ID, row.Object_ID, row.Object_ID);
  for (const link of removedLinks) db.prepare('DELETE FROM t_diagramlinks WHERE rowid=?').run(link.row_id);
  db.prepare('DELETE FROM t_diagramobjects WHERE rowid=?').run(existing.row_id);
  return {
    diagram: { ea_guid: text(diagram.ea_guid), name: text(diagram.Name) },
    removed: {
      element: elementOut(db, row, context),
      relationships: removedLinks.map((link) => ({ ea_guid: text(link.ea_guid), name: text(link.Name) })),
    },
  };
}

function addExistingRelationshipToDiagram(db, mutation, context) {
  const diagram = resolveDiagramRow(db, mutation);
  assertDraftDiagram(db, diagram);
  const row = resolveConnectorRow(db, { guid: mutation.guid, id: mutation.id });
  const existing = db.prepare('SELECT * FROM t_diagramlinks WHERE DiagramID=? AND ConnectorID=?').get(diagram.Diagram_ID, row.Connector_ID);
  if (existing) {
    if (existing.Hidden && mutation.hidden!==true) {
      db.prepare('UPDATE t_diagramlinks SET Hidden=0 WHERE DiagramID=? AND ConnectorID=?')
        .run(diagram.Diagram_ID,row.Connector_ID);
      if (['style','geometry','mode','path','points','tree','edge'].some(k=>mutation[k]!==undefined)) {
        setRelationshipGeometry(db,mutation,context);
      }
    }
    return {
      diagram: { ea_guid: text(diagram.ea_guid), name: text(diagram.Name) },
      relationship: relationshipOut(db, row, context),
      created: false,
    };
  }
  const style = normalizeLinkStyle(mutation, 'Mode=2;');
  const routePathInput = mutation.mode === 1 ? '' : normalizeRouteInput(mutation);
  const linkGeometry = normalizeLinkGeometry(mutation);
  insertDiagramLink(db, diagram.Diagram_ID, row.Connector_ID, routePathInput, linkGeometry, style,mutation.hidden===true);
  let routePath = routePathInput || '';
  let finalGeometry = linkGeometry || '';
  if (routePathInput === null) {
    const routes = routeDiagramLinks(db, diagram.Diagram_ID, { connectorGuid: text(row.ea_guid), reroute: true });
    const auto = routes[text(row.ea_guid)];
    if (auto) {
      routePath = auto.path;
      finalGeometry = auto.geometry;
    }
  }
  return {
    diagram: { ea_guid: text(diagram.ea_guid), name: text(diagram.Name) },
    relationship: relationshipOut(db, row, context),
    created: true,
    path: routePath,
    points: syncLib.parseRoutePoints(routePath),
    geometry: finalGeometry,
    edge: syncLib.parseEdgeToken(finalGeometry),
    ...linkStyle(style),
  };
}

function removeExistingRelationshipFromDiagram(db, mutation, context) {
  const diagram = resolveDiagramRow(db, mutation);
  assertDraftDiagram(db, diagram);
  const row = resolveConnectorRow(db, { guid: mutation.guid, id: mutation.id });
  ensureDiagramLink(db,diagram.Diagram_ID,row);
  db.prepare('UPDATE t_diagramlinks SET Hidden=1 WHERE DiagramID=? AND ConnectorID=?')
    .run(diagram.Diagram_ID,row.Connector_ID);
  return {
    diagram: { ea_guid: text(diagram.ea_guid), name: text(diagram.Name) },
    deleted: relationshipOut(db, row, context),
  };
}

// EA appearance overrides belong to the occurrence, not the shared element.
function setElementAppearance(db, mutation) {
  const diagram = resolveDiagramRow(db, mutation);
  assertDraftDiagram(db, diagram);
  const row = resolveObjectRow(db, { guid: mutation.guid });
  assertDraftElement(db, row);
  const item = db.prepare('SELECT rowid AS rid, ObjectStyle FROM t_diagramobjects WHERE Diagram_ID=? AND Object_ID=?')
    .get(diagram.Diagram_ID, row.Object_ID);
  if (!item) throw new Error('element is not a member of this diagram');
  const entries = Object.entries(mutation.appearance || {});
  if (!entries.length) throw new Error('appearance is required');
  let style = item.ObjectStyle || '';
  for (const [key, value] of entries) {
    const max = key === 'fontsz' ? 9999 : 0xffffff;
    if (!['BCol', 'LCol', 'BFol', 'fontsz'].includes(key) ||
        (value !== null && (!Number.isInteger(value) || value < -1 || value > max))) {
      throw new Error('Invalid diagram appearance: ' + key);
    }
    style = replaceToken(style, key, value === null ? '' : value);
  }
  db.prepare('UPDATE t_diagramobjects SET ObjectStyle=? WHERE rowid=?').run(style, item.rid);
  return { diagramGuid: diagram.ea_guid, guid: row.ea_guid, objectStyle: style };
}

function setElementGeometry(db, mutation, context) {
  const diagram = resolveDiagramRow(db, mutation);
  // Bounds belong to an existing diagram occurrence, including canonical projections.
  const row = resolveObjectRow(db, { guid: mutation.guid, id: mutation.id });
  const membership = db.prepare('SELECT rowid AS row_id FROM t_diagramobjects WHERE Diagram_ID=? AND Object_ID=?').get(diagram.Diagram_ID, row.Object_ID);
  if (!membership) throw new Error('element is not a member of this diagram: ' + (mutation.guid || mutation.id));
  const raw = mutation.geometry;
  const unplaced = mutation.restoreUnplaced === true && mutation.route === false &&
    ['left','top','right','bottom'].every(key=>Number.isSafeInteger(raw?.[key])) &&
    (raw.left === raw.right || raw.top === raw.bottom);
  const geometry = unplaced ? raw : layoutLib.normalizeRect(raw);
  db.prepare('UPDATE t_diagramobjects SET RectLeft=?,RectTop=?,RectRight=?,RectBottom=? WHERE rowid=?')
    .run(geometry.left, geometry.top, geometry.right, geometry.bottom, membership.row_id);
  const routes = mutation.route === false ? {} : routeDiagramLinks(db, diagram.Diagram_ID, { movedGuid: row.ea_guid, reroute: true });
  return {
    diagram: { ea_guid: text(diagram.ea_guid), name: text(diagram.Name) },
    element: elementOut(db, row, context),
    geometry,
    routes,
  };
}

function setRelationshipGeometry(db, mutation, context) {
  const diagram = resolveDiagramRow(db, mutation);
  assertDraftDiagram(db, diagram);
  const row = resolveConnectorRow(db, { guid: mutation.guid, id: mutation.id });
  assertDraftRelationship(db, row);
  if (mutation.restoreImplicit) {
    // Undo only the exact visible override created by this orthogonal route.
    const expected = mutation.restoreImplicit;
    const rows = db.prepare('SELECT rowid AS rid,* FROM t_diagramlinks WHERE DiagramID=? AND ConnectorID=?').all(diagram.Diagram_ID,row.Connector_ID);
    const link = rows[0];
    if (rows.length!==1 || Number(link.Hidden) || expected.mode!==3 || !['OR','OS'].includes(expected.tree) ||
        expected.guid!==mutation.guid || expected.diagramGuid!==mutation.diagramGuid ||
        link.Path!==normalizeRouteInput(expected) || link.Geometry!==expected.geometry ||
        link.Style!==normalizeLinkStyle({mode:3,tree:expected.tree},'Mode=2;')+(expected.layoutManaged?'AGLayout=1;':'')) {
      throw Error('连线已变化，无法安全恢复隐式关系');
    }
    db.prepare('DELETE FROM t_diagramlinks WHERE rowid=?').run(link.rid);
    return {diagramGuid:diagram.ea_guid,guid:row.ea_guid,implicit:true};
  }
  const link = ensureDiagramLink(db,diagram.Diagram_ID,row);
  const routePath = normalizeRouteInput(mutation);
  const linkGeometry = normalizeLinkGeometry(mutation, text(link.Geometry));
  let style = normalizeLinkStyle(mutation, text(link.Style));
  const docks = raw => text(raw).match(/(?:^|;)(?:SX|SY|EX|EY)=[^;]*/gi)?.join('') || '';
  const movedDock = linkGeometry !== null && docks(linkGeometry) !== docks(link.Geometry);
  if (mutation.style === undefined && (mutation.mode != null || mutation.tree != null || routePath !== null || mutation.edge != null || movedDock)) {
    const manual = linkStyle(style).mode === 2 ? 0 : '';
    style = replaceToken(style, 'AGLayout', mutation.layoutManaged ? 1 : manual);
  }
  if (routePath === null && linkGeometry === null && mutation.mode === undefined &&
      mutation.tree === undefined && mutation.style === undefined) {
    throw new Error('setRelationshipGeometry requires path, points, geometry, edge or style');
  }
  let nextPath = routePath ?? text(link.Path);
  let nextGeometry = linkGeometry ?? text(link.Geometry);
  // Full raw style + path snapshots restore undo data verbatim. Mode changes discard
  // generated end coordinates: a custom Path contains only the intermediate bends.
  if (mutation.mode === 1 || (routePath === null && (mutation.mode === 3 || mutation.mode === 8 || mutation.tree) &&
      linkStyle(link.Style).mode === 2)) nextPath = '';
  db.prepare('UPDATE t_diagramlinks SET Path=?,Geometry=?,Style=? WHERE rowid=?')
    .run(nextPath, nextGeometry, style, link.rowid);
  if (mutation.mode === 2) {
    const guid = text(row.ea_guid);
    const auto = routeDiagramLinks(db, diagram.Diagram_ID, { connectorGuid: guid, reroute: true })[guid];
    if (auto) {
      nextPath = auto.path;
      nextGeometry = auto.geometry;
    }
  }
  return {
    diagram: { ea_guid: text(diagram.ea_guid), name: text(diagram.Name) },
    relationship: relationshipOut(db, row, context),
    path: nextPath,
    points: syncLib.parseRoutePoints(nextPath),
    geometry: nextGeometry,
    edge: syncLib.parseEdgeToken(nextGeometry),
    ...linkStyle(style),
  };
}

function layoutDiagram(db, mutation, context) {
  const diagram = resolveDiagramRow(db, mutation);
  assertDraftDiagram(db, diagram);
  const members = db.prepare(
    'SELECT d.rowid AS rowid, o.ea_guid AS ea_guid, d.RectLeft AS RectLeft, d.RectTop AS RectTop, '
    + 'd.RectRight AS RectRight, d.RectBottom AS RectBottom '
    + 'FROM t_diagramobjects d JOIN t_object o ON o.Object_ID=d.Object_ID WHERE d.Diagram_ID=?',
  ).all(diagram.Diagram_ID);
  const nodes = members.map((row) => ({ id: text(row.ea_guid) }));
  const links = diagramConnectors(db,diagram.Diagram_ID)
    .filter(r=>r.placed && !r.Hidden && !r.composition?.nested)
    .map(r=>({source:r.sourceGuid,target:r.targetGuid}));
  const pinned = {};
  for (const row of members) {
    const rect = rectFromColumns(row);
    if (rect) pinned[text(row.ea_guid)] = rect;
  }
  const mode = mutation.mode === 'preserve' || mutation.mode === 'relayout' ? mutation.mode : 'relayout';
  const layoutName = layoutLib.normalizeLayoutAlgorithm(
    mutation.layout !== undefined ? mutation.layout
      : (mutation.options && mutation.options.layout !== undefined ? mutation.options.layout : 'layered'),
  );
  const options = { ...(mutation.options || {}), layout: layoutName };
  const result = layoutLib.layoutDiagramNodes({ nodes, edges: links, pinned, mode, options });
  const byGuid = new Map(members.map((row) => [text(row.ea_guid), row]));
  const applied = {};
  for (const [id, rect] of Object.entries(result.positions || {})) {
    const member = byGuid.get(id);
    if (!member) continue;
    db.prepare('UPDATE t_diagramobjects SET RectLeft=?,RectTop=?,RectRight=?,RectBottom=? WHERE rowid=?')
      .run(rect.left, rect.top, rect.right, rect.bottom, member.rowid);
    applied[id] = rect;
  }
  const reroute = mutation.route === true || mutation.reroute === true
    || Boolean(mutation.options && (mutation.options.reroute === true || mutation.options.route === true));
  const routes = routeDiagramLinks(db, diagram.Diagram_ID, { reroute, memberCount:members.length });
  return {
    diagram: { ea_guid: text(diagram.ea_guid), name: text(diagram.Name) },
    mode,
    layout: result.layout || layoutName,
    positions: applied,
    pinned: result.pinned || [],
    placed: result.placed || [],
    routes,
  };
}

function routeDiagram(db, mutation, context) {
  const diagram = resolveDiagramRow(db, mutation);
  assertDraftDiagram(db, diagram);
  const connectorGuid = mutation.relationshipGuid || mutation.connectorGuid || mutation.guid || null;
  const reroute = mutation.reroute !== false;
  const routes = routeDiagramLinks(db, diagram.Diagram_ID, { reroute, connectorGuid });
  return {
    diagram: { ea_guid: text(diagram.ea_guid), name: text(diagram.Name) },
    reroute,
    routes,
  };
}

function dispatchMutation(db, mutation, context) {
  switch (mutation.type) {
    case 'addPackage': return addPackage(db, mutation);
    case 'updatePackage': return updatePackage(db, mutation);
    case 'removeEmptyPackage': return removeEmptyPackage(db, mutation);
    case 'addTestCase':
    case 'updateTestCase':
    case 'removeTestCase': return writeTestCase(db, mutation);
    case 'addAttribute': return addAttribute(db, mutation);
    case 'updateAttribute': return updateAttribute(db, mutation);
    case 'removeAttribute': return removeAttribute(db, mutation);
    case 'addElement': return addElement(db, mutation, context);
    case 'updateElement': return updateElement(db, mutation, context);
    case 'removeElement': return removeElement(db, mutation, context);
    case 'addRelationship': return addRelationship(db, mutation, context);
    case 'updateRelationship': return updateRelationship(db, mutation, context);
    case 'removeRelationship': return removeRelationship(db, mutation, context);
    case 'addDiagram': return addDiagram(db, mutation, context);
    case 'setDiagramDrawingStyle': return setDiagramDrawingStyle(db,mutation);
    case 'updateDiagram': return updateDiagram(db, mutation, context);
    case 'removeDiagram': return removeDiagram(db, mutation, context);
    case 'addExistingElementToDiagram': return addExistingElementToDiagram(db, mutation, context);
    case 'removeExistingElementFromDiagram': return removeExistingElementFromDiagram(db, mutation, context);
    case 'addExistingRelationshipToDiagram': return addExistingRelationshipToDiagram(db, mutation, context);
    case 'removeExistingRelationshipFromDiagram': return removeExistingRelationshipFromDiagram(db, mutation, context);
    case 'setElementAppearance': return setElementAppearance(db, mutation);
    case 'setElementGeometry': return setElementGeometry(db, mutation, context);
    case 'setRelationshipGeometry': return setRelationshipGeometry(db, mutation, context);
    case 'layoutDiagram': return layoutDiagram(db, mutation, context);
    case 'routeDiagram': return routeDiagram(db, mutation, context);
    default: throw new Error('unsupported modeler mutation: ' + text(mutation.type));
  }
}

function readRevision(qeaPath, context) {
  try {
    return semanticQea.readDraftSnapshot(qeaPath, {}, { typeMapping: context?.typeMapping }).revision;
  } catch {
    return null;
  }
}

// Apply a batch of working-model mutations atomically under a cross-process
// lock and a pre-write backup. Pure layout mutations only touch geometry
// columns (never semantic rows), so the semantic snapshot/revision is stable.
async function applyModelerMutations(options = {}) {
  const qeaPath = path.resolve(options.qeaPath);
  const workspaceRoot = path.resolve(options.workspaceRoot || path.dirname(qeaPath));
  const mutations = options.mutations;
  if (!Array.isArray(mutations) || mutations.length === 0) {
    throw new Error('mutations must be a non-empty array');
  }
  const context = options.context || loadModelerSchema(workspaceRoot);
  const dryRun = options.dryRun === true;

  const execute = () => withDb(qeaPath, (db) => {
    // Check the Studio baseline inside BEGIN IMMEDIATE, including preview.
    if(options.studioRevision) {
      const audit=require('./modeler-studio-revision');
      const expected=options.studioRevision;
      if(!audit.matches(audit.capture(db),expected.revision || expected,expected.guard))
        throw Object.assign(Error('设计涉及的架构内容已变化，请重新生成提议'),{code:'QEA_STALE'});
    }
    const finish = !dryRun && require('../argo/scripts/qea-audit').begin(db,options.agentAudit?'agent':'modeler',options.agentAudit||{
      reason: mutations.map(m=>m?.type).join(', ')
    },options.expectedRevision);
    const results = [];
    for (const input of mutations) {
      if (!input || typeof input !== 'object') throw new Error('each mutation must be an object');
      const typed = { ...input };
      const result = dispatchMutation(db, typed, context);
      results.push({ type: typed.type, ...result });
    }
    if (finish) finish();
    return results;
  }, { write: true, dryRun });

  if (dryRun) {
    const results = execute();
    return {
      status: 'passed',
      written: false,
      dryRun: true,
      results,
      draftRevision: readRevision(qeaPath, context),
    };
  }

  let backupPath = null;
  const results = await withFileLock(`${qeaPath}.lock`, async () => {
    backupPath = backupQea(qeaPath, workspaceRoot, { keep: options.backupKeep });
    return execute();
  }, options.lockOptions);
  return {
    status: 'passed',
    written: true,
    dryRun: false,
    results,
    backup: backupPath,
    draftRevision: readRevision(qeaPath, context),
  };
}

module.exports = {
  DIAGRAM_TYPES,
  resolveQeaTarget,
  assertQeaModel,
  loadModelerSchema,
  relationshipOptions,
  readModelerModel,
  applyModelerMutations,
  backupQea,
  isCanonicalObject, isCanonicalConnector, isCanonicalDiagramRow,
  normalizeGeometry,
  normalizeRouteInput,
};
