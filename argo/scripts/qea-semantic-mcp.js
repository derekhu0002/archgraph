'use strict';

// Semantic QEA access for MCP. SQL stays private to this module: callers use EA
// identities and model concepts (package, element, relationship, diagram).
const { DatabaseSync } = require('node:sqlite');
const crypto = require('node:crypto');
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
function canonicalType(mapping, kind, stereotype, fallback) {
  const entries=mapping?.[kind]||{};
  return Object.entries(entries).find(([,entry])=>String(entry.stereotype).toLowerCase()===String(stereotype||'').toLowerCase())?.[0]||stereotype||fallback;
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
function diagramSemantic(db, row, mapping, options = {}) {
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
  return { ea_guid: row.ea_guid, name: row.Name, type: row.Diagram_Type, description: row.Notes || '',
    packageGuid: pkg?.ea_guid || null, provenance: isCanonicalDiagram(db,row) ? 'canonical-projection' : 'qea-working-model', elements: objects, relationships, layoutHealth };
}

function readModel(file, request = {}, options = {}) {
  const kind = text(request.kind);
  const id = text(request.guid);
  if (!['package','element','relationship','diagram'].includes(kind) || !id) throw new Error('kind (package|element|relationship|diagram) and EA guid are required');
  return withDb(file, db => {
    if (kind === 'element') return json('passed', { element: objectSemantic(db, objectByGuid(db,id),options.typeMapping) });
    if (kind === 'relationship') return json('passed', { relationship: relationshipSemantic(db, relationshipByGuid(db,id),options.typeMapping) });
    if (kind === 'diagram') return json('passed', { diagram: diagramSemantic(db, diagramByGuid(db,id),options.typeMapping,options) });
    const root = packageByGuid(db,id);
    const packageIds = [Number(root.Package_ID)];
    for (let i=0;i<packageIds.length;i++) {
      packageIds.push(...db.prepare('SELECT Package_ID FROM t_package WHERE Parent_ID=? ORDER BY Name').all(packageIds[i]).map(r=>Number(r.Package_ID)));
    }
    const marks=packageIds.map(()=>'?').join(',');
    const packageRows=db.prepare(`SELECT Package_ID,Parent_ID,Name,Notes,ea_guid FROM t_package WHERE Package_ID IN (${marks}) ORDER BY Parent_ID,Name`).all(...packageIds);
    const packages=packageRows.map(p=>({ea_guid:p.ea_guid,name:p.Name,description:p.Notes||'',parentGuid:packageRows.find(parent=>Number(parent.Package_ID)===Number(p.Parent_ID))?.ea_guid||null}));
    const elements=db.prepare(`SELECT * FROM t_object WHERE Package_ID IN (${marks}) ORDER BY Name`).all(...packageIds).map(r=>objectSemantic(db,r,options.typeMapping));
    const connectors=db.prepare(`SELECT * FROM t_connector WHERE Start_Object_ID IN (SELECT Object_ID FROM t_object WHERE Package_ID IN (${marks})) OR End_Object_ID IN (SELECT Object_ID FROM t_object WHERE Package_ID IN (${marks})) ORDER BY Name`).all(...packageIds,...packageIds).map(r=>relationshipSemantic(db,r,options.typeMapping));
    const diagrams=db.prepare(`SELECT * FROM t_diagram WHERE Package_ID IN (${marks}) ORDER BY Name`).all(...packageIds).map(r=>diagramSemantic(db,r,options.typeMapping,options));
    return json('passed',{ package:{ea_guid:root.ea_guid,name:root.Name,description:root.Notes||'',provenance:'qea-package'},packages,elements,relationships:connectors,diagrams });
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
  const result=db.prepare('INSERT INTO t_diagram (Package_ID,Diagram_Type,Name,Notes,ea_guid) VALUES (?,?,?,?,?)').run(pkg.Package_ID,text(d.type)||'Logical',text(d.name),text(d.description),id);
  return {diagram:{ea_guid:id,name:text(d.name),type:text(d.type)||'Logical',description:text(d.description),packageGuid:pkg.ea_guid,provenance:'qea-working-model',elements:[],relationships:[]}};
}
function updateDiagram(db, mutation) {
  const row=diagramByGuid(db,mutation.guid);
  ensureDraftDiagram(db, row);
  const allowed={name:'Name',description:'Notes',type:'Diagram_Type'};const set=[],args=[];
  for(const [key,column] of Object.entries(allowed)) if(Object.hasOwn(mutation.patch||{},key)){
    if(key==='name'||key==='description') assertLosslessText(row[column],mutation.patch[key],mutation,'diagram.'+key);
    set.push(column+'=?');args.push(text(mutation.patch[key]));
  }
  if(!set.length) throw new Error('updateDiagram patch must include name, description, or type');
  db.prepare('UPDATE t_diagram SET '+set.join(',')+' WHERE Diagram_ID=?').run(...args,row.Diagram_ID);
  return {diagram:diagramSemantic(db,diagramByGuid(db,mutation.guid),mutation.typeMapping)};
}
function removeDiagram(db, mutation) {
  const row=diagramByGuid(db,mutation.guid);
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
  return withDb(file,db=>{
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
}

module.exports={readModel,applyMutations,canonicalType};
