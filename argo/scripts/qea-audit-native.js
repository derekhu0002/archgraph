'use strict';
const {inflateRawSync,crc32}=require('node:zlib');
const {createHash}=require('node:crypto');
const {tables,category}=require('./qea-audit-snapshot');

function attr(tag,name) {
  const raw = new RegExp('\\b'+name+'="([^"]*)"','i').exec(tag||'')?.[1] || '';
  return raw.replace(/&(lt|gt|quot|apos|amp|#x[\da-f]+|#\d+);/gi,(_,k)=>
    k.startsWith('#') ? String.fromCodePoint(k[1]==='x'?parseInt(k.slice(2),16):Number(k.slice(1)))
      : ({lt:'<',gt:'>',quot:'"',apos:"'",amp:'&'})[k]);
}

// EA LOG records use a single compressed str.dat. Never extract files to disk.
function logXml(bytes) {
  const b=Buffer.from(bytes);
  if (b.readUInt32LE(0)!==0x04034b50 || b.readUInt16LE(8)!==8 || b.readUInt16LE(6)&1) throw Error('ZIP');
  const nameEnd=30+b.readUInt16LE(26);
  if(b.toString('utf8',30,nameEnd)!=='str.dat') throw Error('str.dat');
  const data=inflateRawSync(b.subarray(nameEnd+b.readUInt16LE(28)),{maxOutputLength:8*1024*1024});
  if (crc32 && b.readUInt32LE(14) && crc32(data)!==b.readUInt32LE(14)) throw Error('CRC');
  return data.toString('utf16le');
}

function nativeEvents(db,existing,warnings) {
  const result=[];
  if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='t_snapshot'").get()) return result;
  const types=Object.fromEntries(Object.entries(tables).map(([kind,t])=>[t,kind==='connectorTag'?'tag':kind]));
  types.t_xref='tag';
  const fields=new Map();
  let invalid=0, unsupported=0;
  try {
    for(const entry of db.prepare("SELECT * FROM t_snapshot WHERE SeriesID='LOG' ORDER BY rowid").iterate()){
      const table=String(entry.SnapshotName).toLowerCase();
      if(table==='t_snapshot') continue;
      const kind=types[table];
      const op=({UPDATE:'update',INSERT:'add',DELETE:'remove'})[entry.Style];
      if(!kind||!op) {unsupported++;continue;}
      try {
        const id='EA-'+createHash('sha256').update(String(entry.SnapshotID)).update(entry.BinContent1).update(entry.BinContent2).digest('hex').slice(0,24);
        if(existing.has(id)) continue;
        const xml=logXml(entry.BinContent1);
        const meta=Buffer.from(entry.BinContent2).toString('utf16le');
        const details=meta.match(/<Details\b[^>]*>/i)?.[0];
        const date=attr(details,'DateTime').replace(' ','T');
        if (!Number.isFinite(Date.parse(date))) throw Error('DateTime');
        if(!fields.has(table)) fields.set(table,new Map(db.prepare('PRAGMA table_info('+table+')').all().map(f=>[f.name.toLowerCase(),f.name])));
        const changes=[];
        const rows=[...meta.matchAll(/<Row\b[^>]*>([\s\S]*?)<\/Row>/gi)];
        for (const [,head,body] of xml.matchAll(/<Row\b([^>]*)>([\s\S]*?)<\/Row>/gi)) {
          const metadata=rows.find(r=>attr(r[0],'Number')===attr(head,'Number'))?.[1];
          const levels=metadata?.match(/<Level\b[^>]*>/gi)||[];
          const guid=attr(levels[0],'GUID');
          if(!guid) throw Error('GUID');
          const ownerGuid=attr(levels[1],'GUID')||undefined;
          const groups=new Map();
          for(const [,tag,content] of body.matchAll(/<Column\b([^>]*)>([\s\S]*?)<\/Column>/gi)) {
            const field=fields.get(table).get(attr(tag,'Name').toLowerCase());
            if(!field||/^(CreatedDate|ModifiedDate)$/i.test(field)) continue;
            const old=attr(content.match(/<Old\b[^>]*>/i)?.[0],'Value');
            const value=attr(content.match(/<New\b[^>]*>/i)?.[0],'Value');
            if(op==='update' && old===value) continue;
            const cat=op==='update'?category(kind,field):kind==='member'?'structure':kind==='link'?'style':'semantic';
            if(!groups.has(cat)) groups.set(cat,{kind,guid,ownerGuid,name:attr(levels[0],'Name')||guid,op,category:cat,before:op==='add'?null:{},after:op==='remove'?null:{}});
            const change=groups.get(cat);
            if(change.before) change.before[field]=old;
            if(change.after) change.after[field]=value;
          }
          changes.push(...groups.values());
        }
        if(changes.length) result.push({id,source:'ea',actor:attr(details,'User')||'EA',time:new Date(date).toISOString(),task:'',reason:'EA · '+entry.SnapshotID,changes});
      } catch {invalid++;}
    }
  } catch {invalid++;}
  if(invalid) warnings.push(invalid+' 条 EA 日志格式无法解析，原始记录仍保留');
  if(unsupported) warnings.push(unsupported+' 条 EA 日志涉及尚不支持的表或操作');
  return result;
}
module.exports={nativeEvents};
