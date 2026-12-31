'use strict';
// Use the same logical identities as audit, without visual rows/columns.
// Keep the full audit snapshot for human edits and history.
const {snapshot}=require('../argo/scripts/qea-audit-snapshot');
const {transaction,digest}=require('../argo/scripts/qea-audit');
function fromDb(db) {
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
  return digest(rows.map(row=>JSON.stringify(row)).sort());
}
module.exports={fromDb,revision:file=>transaction(file,false,fromDb)};
