'use strict';
const {DatabaseSync}=require('node:sqlite');
const {randomUUID,createHash}=require('node:crypto');
const {deflateSync,inflateSync}=require('node:zlib');
const {snapshot,diff}=require('./qea-audit-snapshot');
const {nativeEvents}=require('./qea-audit-native');

const pack=value=>deflateSync(JSON.stringify(value),{level:1});
const unpack=value=>JSON.parse(inflateSync(value,{maxOutputLength:256*1024*1024}).toString());
const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const now=()=>new Date().toISOString();
const short=value=>typeof value==='string'?value.trim().slice(0,2000):'';
const exists=(db,name)=>!!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);

function transaction(file,write,fn) {
  const db=new DatabaseSync(file,{readOnly:!write});
  try {
    db.exec('PRAGMA busy_timeout=5000; PRAGMA trusted_schema=OFF');
    db.exec(write?'BEGIN IMMEDIATE':'BEGIN');
    const result=fn(db);
    db.exec('COMMIT');
    return result;
  } catch(e) {
    try {db.exec('ROLLBACK');} catch {}
    throw e;
  } finally {db.close();}
}

function ensure(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS ag_audit_events(id TEXT PRIMARY KEY, payload BLOB NOT NULL);
    CREATE TABLE IF NOT EXISTS ag_audit_sets(id TEXT PRIMARY KEY, payload BLOB NOT NULL);
    CREATE TABLE IF NOT EXISTS ag_audit_state(id INTEGER PRIMARY KEY, payload BLOB NOT NULL)`);
}
function baseline(db) {
  if(!exists(db,'ag_audit_state')) return null;
  const row=db.prepare('SELECT payload FROM ag_audit_state WHERE id=1').get();
  return row?unpack(row.payload):null;
}
function checkpoint(db,value) {
  db.prepare('INSERT OR REPLACE INTO ag_audit_state(id,payload) VALUES(1,?)').run(pack(value));
}
function append(db,event) {
  db.prepare('INSERT INTO ag_audit_events(id,payload) VALUES(?,?)').run(event.id,pack(event));
}
function event(source,changes,meta={}) {
  const fallback={modeler:require('node:os').userInfo().username,agent:'Agent',external:'未知',sync:'Canonical',restore:'Modeler'};
  return {id:'EV-'+randomUUID(),time:now(),source,actor:short(meta.actor)||fallback[source],
    task:short(meta.task),reason:short(meta.reason),changes};
}

// Remove duplicate net fields only when the EA log proves the same transition.
function uncovered(changes,native) {
  if(!native.length) return changes;
  const fields=new Map();
  const key=(c,f)=>JSON.stringify([c.kind,c.guid,c.op,f]);
  const value=v=>String(v??'');
  for(const ev of native) for(const c of ev.changes) {
    for(const f of Object.keys(c.after||c.before)) {
      const k=key(c,f),previous=fields.get(k);
      const a=value(c.before?.[f]), b=value(c.after?.[f]);
      fields.set(k,{a:previous?.a??a,b,broken:previous && (previous.broken||previous.b!==a)});
    }
  }
  return changes.filter(c=>{
    if(c.op!=='update') return !native.some(ev=>ev.changes.some(n=>n.op===c.op&&n.kind===c.kind&&n.guid===c.guid));
    for(const f of Object.keys(c.after)) {
      const hit=fields.get(key(c,f));
      if(hit&&!hit.broken&&hit.a===value(c.before[f])&&hit.b===value(c.after[f])) {
        delete c.before[f]; delete c.after[f];
      }
    }
    return Object.keys(c.after).length;
  });
}

function incoming(db,current,warnings) {
  const previous=baseline(db);
  const known=new Set(exists(db,'ag_audit_events')?db.prepare("SELECT id FROM ag_audit_events WHERE id LIKE 'EA-%'").all().map(r=>r.id):[]);
  const entries=nativeEvents(db,known,warnings);
  if(previous) {
    const changes=uncovered(diff(previous,current),entries);
    if(changes.length) {
      const ext=event('external',changes,{reason:'基线差异，时间为发现时间'});
      ext.id='EXT-'+digest(changes).slice(0,24);
      entries.push(ext);
    }
  }
  return {entries,tracking:!!previous};
}

// Called inside each existing writer transaction. A failed journal append must
// roll back the model edit too; no post-commit race or abandoned outbox.
function begin(db,source,meta={},expectedRevision) {
  const before=snapshot(db);
  if(expectedRevision && expectedRevision!==digest(before)) throw Object.assign(Error('模型已变化，请复制未保存内容后刷新再编辑'),{code:'QEA_STALE'});
  ensure(db);
  const warnings=[];
  const {entries}=incoming(db,before,warnings);
  for(const entry of entries) {
    if(entry.source==='external') entry.id='EXT-'+randomUUID();
    append(db,entry);
  }
  return ()=>{
    const after=snapshot(db);
    const changes=diff(before,after);
    const record=changes.length?event(source,changes,meta):null;
    if(record) append(db,record);
    const setId=record?.source==='agent' && record.task ? groupTask(db,record) : undefined;
    checkpoint(db,after);
    return {eventId:record?.id,setId,archived:entries.length,warnings};
  };
}

function records(db,table) {
  if(!exists(db,table)) return [];
  return Array.from(db.prepare('SELECT payload FROM '+table+' ORDER BY rowid DESC').iterate(),r=>unpack(r.payload));
}
function list(db) {
  const warnings=[];
  const current=snapshot(db);
  const {entries,tracking}=incoming(db,current,warnings);
  const events=records(db,'ag_audit_events');
  for(const entry of entries) entry.pending=true;
  events.unshift(...entries.reverse());
  events.sort((a,b)=>b.time.localeCompare(a.time));
  if(!tracking) warnings.push('尚未建立基线。首次写入或建立基线后可检测外部变化。');
  return {modelRevision:digest(current),events,sets:records(db,'ag_audit_sets'),warnings,tracking};
}
function capture(file) {
  return transaction(file,true,db=>begin(db,'external')());
}
// Once a review is recorded, a later commit starts a new batch. Never
// broaden the scope of a previously approved set.
function groupTask(db,record) {
  const {task,actor}=record;
  const set=records(db,'ag_audit_sets').find(s=>s.task===task && s.actor===actor && !s.reviews.length)
    || {id:'CS-'+randomUUID(),title:task,task,actor,reason:record.reason,eventIds:[],time:now(),status:'pending',review:'',reviews:[]};
  set.eventIds.push(record.id);
  db.prepare('INSERT OR REPLACE INTO ag_audit_sets(id,payload) VALUES(?,?)').run(set.id,pack(set));
  return set.id;
}
function create(file,{title,eventIds,reason}) {
  if(!short(title)||!Array.isArray(eventIds)||!eventIds.length||eventIds.some(id=>typeof id!=='string')) throw Error('请选择事件并填写变更集标题');
  return transaction(file,true,db=>{
    ensure(db);
    const find=db.prepare('SELECT 1 FROM ag_audit_events WHERE id=?');
    for(const id of eventIds) if(!find.get(id)) throw Error('事件不存在或尚未归档');
    const set={id:'CS-'+randomUUID(),title:short(title),reason:short(reason),eventIds:[...new Set(eventIds)],time:now(),status:'pending',review:'',reviews:[]};
    db.prepare('INSERT INTO ag_audit_sets VALUES(?,?)').run(set.id,pack(set));
    return {set};
  });
}
function review(file,{id,status,review,source,eventIds}) {
  if(!['accepted','changes_requested','pending'].includes(status)) throw Error('无效的评审状态');
  return transaction(file,true,db=>{
    const set=records(db,'ag_audit_sets').find(s=>s.id===id);
    if(!set) throw Error('变更集不存在');
    if ((set.task && !eventIds) || (eventIds && JSON.stringify(eventIds)!==JSON.stringify(set.eventIds)))
      throw Error('变更集成员已更新，请重新读取后提交完整 eventIds');
    set.status=status;
    set.review=short(review);
    set.reviews.push({time:now(),status,review:set.review,source:source==='agent'?'agent':'modeler'});
    db.prepare('UPDATE ag_audit_sets SET payload=? WHERE id=?').run(pack(set),id);
    return {set};
  });
}
module.exports={begin,revision:file=>transaction(file,false,db=>digest(snapshot(db))),read:file=>transaction(file,false,list),list,transaction,capture,create,review,digest};
