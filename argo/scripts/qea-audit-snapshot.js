'use strict';

// Logical identities survive EA's row renumbering. Keep physical IDs in full
// snapshots for diagnosis, but don't count reallocated row keys as edits.
const tables = {
  package:'t_package',element:'t_object',relationship:'t_connector',diagram:'t_diagram',
  attribute:'t_attribute',test:'t_objecttests',tag:'t_objectproperties',connectorTag:'t_connectortag',
  member:'t_diagramobjects',link:'t_diagramlinks'
};
const ids = {element:'Object_ID',relationship:'Connector_ID',diagram:'Diagram_ID',package:'Package_ID',
  attribute:'ID',member:'Instance_ID',link:'Instance_ID',tag:'PropertyID',connectorTag:'PropertyID'};
const key = parts => JSON.stringify(parts);
function snapshot(db) {
  const result = Object.create(null);
  const available = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r=>r.name.toLowerCase()));
  const objects = new Map(), links = new Map(), diagrams = new Map(), packages = new Map();
  for (const [tableType,table] of Object.entries(tables)) {
    if (!available.has(table)) continue;
    const kind = tableType==='connectorTag'?'tag':tableType;
    for (const row of db.prepare('SELECT * FROM '+table).iterate()) {
      const localId = row[ids[tableType]];
      let guid = row.ea_guid || table+':'+localId;
      let ownerGuid, diagramGuid;
      if (kind==='package') packages.set(localId,guid);
      if (kind==='element') {
        objects.set(localId,guid);
        if (row.Object_Type==='Package' && packages.get(Number(row.PDATA1))===guid) continue;
      }
      if (kind==='diagram') diagrams.set(localId,guid);
      if (kind==='relationship') {
        links.set(localId,guid);
        row.sourceGuid = objects.get(row.Start_Object_ID) || null;
        row.targetGuid = objects.get(row.End_Object_ID) || null;
      }
      if (kind==='member' || kind==='link') {
        diagramGuid = diagrams.get(row.Diagram_ID ?? row.DiagramID);
        guid = kind==='member' ? objects.get(row.Object_ID) : links.get(row.ConnectorID);
        if (!guid || !diagramGuid) continue;
      }
      if (['tag','attribute','test'].includes(kind)) {
        ownerGuid = tableType==='connectorTag' ? links.get(row.ElementID) : objects.get(row.Object_ID);
        if (!ownerGuid) continue;
        if (kind==='test') guid = key([ownerGuid,row.Test,row.TestClass]);
        if (kind==='tag' && !row.ea_guid) guid=key([ownerGuid,row.Property]);
      }
      const ident=[tableType,ownerGuid || diagramGuid,guid];
      if (result[key(ident)]) ident.push(localId);
      const name = row.Name || row.Test || row.Property || row.Stereotype || row.Connector_Type || guid;
      result[key(ident)]={kind,guid,ownerGuid,diagramGuid,name,row};
    }
  }
  return result;
}

function category(kind,field) {
  if (kind==='member') return field==='ObjectStyle'?'style':'layout';
  if (kind==='link') return ['Path','Geometry'].includes(field)?'layout':'style';
  if (/^(Backcolor|BorderStyle|BorderWidth|Fontcolor|Bordercolor|LineColor|LineStyle|Style|ShowDetails|Scale)$/i.test(field)) return 'style';
  if (kind==='diagram' && field==='StyleEx') return 'style';
  if (/^(ParentID|Parent_ID|Package_ID|sourceGuid|targetGuid|Start_Object_ID|End_Object_ID)$/.test(field)) return 'structure';
  return 'semantic';
}
function diff(before,after) {
  const changes=[];
  for (const id of new Set([...Object.keys(before),...Object.keys(after)])) {
    const old = before[id], next = after[id];
    const {row,...meta}=next||old;
    const kind=meta.kind;
    if (kind==='relationship') Object.assign(meta,{sourceGuid:row.sourceGuid,targetGuid:row.targetGuid});
    if (kind==='member'||kind==='link') {
      const ref = key([kind==='member'?'element':'relationship',null,meta.guid]);
      meta.name = (after[ref]||before[ref])?.name || meta.name;
    }
    if (!old || !next) {
      changes.push({...meta,op:old?'remove':'add',category:kind==='link'?'style':['member','diagram','package'].includes(kind)?'structure':'semantic',
        before:old?.row||null,after:next?.row||null});
      continue;
    }
    const parts = new Map();
    for(const field of Object.keys(row)) {
      if (row[field]===old.row[field] || field===ids[kind] || field==='ModifiedDate' || field==='CreatedDate') continue;
      const type=category(kind,field);
      if (!parts.has(type)) parts.set(type,{...meta,op:'update',category:type,before:{},after:{}});
      const change=parts.get(type);
      change.before[field]=old.row[field]??null;
      change.after[field]=row[field];
      if (field==='sourceGuid'||field==='targetGuid') {
        for(const end of ['sourceGuid','targetGuid']) {
          change.before[end]=old.row[end];
          change.after[end]=row[end];
        }
      }
    }
    changes.push(...parts.values());
  }
  return changes;
}
module.exports={snapshot,diff,tables,category};
