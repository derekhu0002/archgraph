'use strict';
const crypto=require('node:crypto');
const {DatabaseSync,backup}=require('node:sqlite');
const path=require('node:path');
const fs=require('node:fs');
const audit=require('../argo/scripts/qea-audit');
const {tables,snapshot}=require('../argo/scripts/qea-audit-snapshot');
const {withFileLock}=require('../argo/scripts/file-lock');
const {isCanonicalObject,isCanonicalConnector,isCanonicalDiagramRow}=require('./modeler-qea');

// No arbitrary SQL, topology changes or cascading deletes from historical data.
// A whole selection must pass; never silently skip an unsupported change.
const allowed={
  element:['Name','Note','Alias','Status'],
  relationship:['Name','Notes'],
  package:['Notes'],
  diagram:['Name','Notes'],
  attribute:['Name','Notes','Type','Scope','Default','LowerBound','UpperBound','Stereotype'],
  test:['TestType','Notes','InputData','AcceptanceCriteria','Status','DateRun','Results','RunBy','CheckBy'],
  member:['RectLeft','RectRight','RectTop','RectBottom','ObjectStyle','Sequence'],
  link:['Geometry','Style','Hidden','Path']
};
const identity=c=>JSON.stringify([c.kind,c.guid,c.diagramGuid,c.ownerGuid]);
const pending=new Map();

function protectedRow(db,entry) {
  const {kind,row}=entry;
  if(kind==='element'||kind==='attribute'||kind==='test') return isCanonicalObject(db,row.Object_ID);
  if(kind==='relationship') return isCanonicalConnector(db,row.Connector_ID);
  if(kind==='diagram') return isCanonicalDiagramRow(db,row);
  if(kind==='package') {
    const object=db.prepare('SELECT Object_ID FROM t_object WHERE ea_guid=?').get(entry.guid);
    return object && isCanonicalObject(db,object.Object_ID);
  }
  if(kind==='member'||kind==='link'){
    const diagram=db.prepare('SELECT * FROM t_diagram WHERE Diagram_ID=?').get(row.Diagram_ID??row.DiagramID);
    return !diagram||isCanonicalDiagramRow(db,diagram)||(kind==='link'?isCanonicalConnector(db,row.ConnectorID):isCanonicalObject(db,row.Object_ID));
  }
  return true;
}

function plan(db,id) {
  const {events,sets}=audit.list(db);
  const set=sets.find(s=>s.id===id);
  const selected=new Set(set?.eventIds||[id]);
  const target=events.filter(e=>selected.has(e.id) && !e.pending);
  if(!target.length || target.length!==selected.size) throw Error('记录不存在或未归档');
  const current=snapshot(db);
  const index=new Map();
  for(const item of Object.values(current)) {
    const key=identity(item);
    index.set(key,index.has(key)?null:item);
  }
  const conflicts=new Set(),changes=[],updates=[],blocked=new Set();
  for(const e of events) {
    for(const c of e.changes) {
      const key=identity(c);
      if(!selected.has(e.id)) {
        if(c.op!=='update') blocked.add(key);
        for(const field of Object.keys(c.after||{})) blocked.add(key+field);
        continue;
      }
      const inverse={...c,op:({add:'remove',remove:'add',update:'update'})[c.op],before:c.after,after:c.before};
      changes.push(inverse);
      if(e.source==='sync'||c.op!=='update'||!allowed[c.kind]) {
        conflicts.add(c.name+'：不自动恢复投影、新增、删除或未支持的对象');continue;
      }
      const item=index.get(key);
      if(!item || protectedRow(db,item)) {
        conflicts.add(c.name+'：对象不存在、不唯一或属于只读投影');continue;
      }
      for(const field of Object.keys(c.before)) {
        if(!allowed[c.kind].includes(field)) {
          conflicts.add(c.name+'：不支持恢复 '+field);continue;
        }
        if(blocked.has(key)||blocked.has(key+field)||item.row[field]!==c.after[field]) {
          conflicts.add(c.name+'：'+field+' 已有后续修改');continue;
        }
        updates.push({item,field,value:c.before[field]});
        item.row[field]=c.before[field];
      }
    }
  }
  return {changes,conflicts:[...conflicts],updates,signature:audit.digest([id,changes,events.map(e=>e.id),current])};
}

function update(db,{item,field,value}) {
  const {kind,row,guid}=item;
  let where='ea_guid=?', args=[guid];
  if(kind==='test') {where='Object_ID=? AND Test=? AND TestClass=?';args=[row.Object_ID,row.Test,row.TestClass];}
  if(kind==='member'||kind==='link') {where='Instance_ID=?';args=[row.Instance_ID];}
  // Both table and column come from fixed allowlists in plan().
  const count=db.prepare('UPDATE '+tables[kind]+' SET "'+field+'"=? WHERE '+where).run(value,...args).changes;
  if(count!==1) throw Error('恢复目标已变化，已回滚');
  if(kind==='package') db.prepare("UPDATE t_object SET Note=? WHERE Object_Type='Package' AND ea_guid=?").run(value,guid);
}

module.exports=async ({file,workspaceRoot,body})=>{
  const {id,token}=body;
  if(body.action==='preview'){
    const {changes,conflicts,signature}=audit.transaction(file,false,db=>plan(db,id));
    for(const [k,v] of pending) if(v.until<Date.now()) pending.delete(k);
    if(pending.size>=100) pending.delete(pending.keys().next().value);
    const key=conflicts.length?null:crypto.randomUUID();
    if(key) pending.set(key,{file,id,signature,until:Date.now()+300000});
    return {changes,conflicts,token:key};
  }
  const preview=pending.get(token);
  pending.delete(token);
  if(!preview||preview.file!==file||preview.id!==id||preview.until<Date.now()) throw Error('请重新预览恢复操作');
  return withFileLock(file+'.lock',async()=>{
    const dir=path.join(workspaceRoot,'.argo','temp','qea-backups');
    fs.mkdirSync(dir,{recursive:true});
    const target=path.join(dir,'audit-'+crypto.randomUUID()+'.qea');
    const reader=new DatabaseSync(file,{readOnly:true});
    try { await backup(reader,target); } finally { reader.close(); }
    return audit.transaction(file,true,db=>{
      const {conflicts,signature,updates}=plan(db,id);
      if(conflicts.length||preview.signature!==signature) throw Error('预览后模型已变化，请重新检查');
      const finish=audit.begin(db,'restore',{reason:'恢复 '+id,task:id});
      for(const change of updates) update(db,change);
      const result=finish();
      if(!result.eventId) throw Error('无可恢复的净变化');
      return {...result,backup:target};
    });
  });
};
