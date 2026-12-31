'use strict';
// Use the same logical identities as audit, without visual rows/columns.
// Keep the full audit snapshot for human edits and history.
const {snapshot}=require('../argo/scripts/qea-audit-snapshot');
const {transaction,digest}=require('../argo/scripts/qea-audit');
function capture(db) {
  const data=snapshot(db);
  const rows=[];
  for(const item of Object.values(data)) {
    if(item.kind==='member') {
      rows.push(['member',item.diagramGuid,item.guid]);
      continue;
    }
    // t_diagramlinks stores overrides, not the authoritative relationships.
    if(item.kind==='link') continue;
    if(item.kind==='diagram') {
      for(const field of ['ModifiedDate','Scale','cx','cy','ShowDetails','Zoom','OffsetX','OffsetY'])
        delete item.row[field];
    }
    rows.push(item);
  }
  const hash=items=>digest(items.map(row=>JSON.stringify(row)).sort());
  const revision=hash(rows);
  const byGuid=new Map(rows.filter(r=>['element','relationship','package','diagram'].includes(r.kind)).map(r=>[r.guid,r]));
  const packages=new Map(rows.filter(r=>r.kind==='package').map(r=>[r.row.Package_ID,r.guid]));
  const elements=new Map(rows.filter(r=>r.kind==='element').map(r=>[r.row.Object_ID,r.guid]));
  function guard(refs) {
    if(!refs?.length || refs.some(id=>!byGuid.has(id))) return null;
    const selected=new Set(refs);
    const core=new Set(selected);
    for(const item of rows) {
      if(['element','diagram'].includes(item.kind) && selected.has(packages.get(item.row.Package_ID))) core.add(item.guid);
      if(item.kind==='package' && selected.has(packages.get(item.row.Parent_ID))) core.add(item.guid);
    }
    for(const item of rows) {
      if(item[0]==='member' && core.has(item[1])) core.add(item[2]);
    }
    // Expand only from the original task contents, never transitively through a hub.
    const protectedIds=new Set(core);
    for(const {kind,guid,row} of rows) {
      if(kind==='relationship' && (core.has(guid)||core.has(row.sourceGuid)||core.has(row.targetGuid))) {
        for(const id of [guid,row.sourceGuid,row.targetGuid]) if(id) protectedIds.add(id);
      }
    }
    for(const id of [...protectedIds]) {
      const item=byGuid.get(id);
      if(!item || !['element','diagram'].includes(item.kind)) continue;
      const pkg=packages.get(item.row.Package_ID);
      const parent=elements.get(item.row.ParentID ?? item.row.Parent_ID);
      if(pkg) protectedIds.add(pkg);
      if(parent) protectedIds.add(parent);
    }
    const included=rows.filter(item=>item[0]==='member' ? core.has(item[1])
      : protectedIds.has(item.guid) || protectedIds.has(item.ownerGuid));
    return {refs:[...selected],hash:hash(included)};
  }
  return {revision,guard};
}
const baseline=file=>transaction(file,false,capture);
function matches(base,version,scope) {
  return base.revision===version || !!(scope?.hash && base.guard(scope.refs)?.hash===scope.hash);
}
function fromDb(db) {return capture(db).revision;}
module.exports={capture,baseline,matches,fromDb,revision:file=>baseline(file).revision};
