'use strict';
// One local channel per engine turn. No reusable write grants, no HTTP listener.
const net=require('node:net');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {randomBytes}=require('node:crypto');
const limit=4*1024*1024;
function address(endpoint) {
  if(!/^[a-f0-9]{48}$/.test(endpoint)) throw Error('Invalid approval channel');
  return process.platform==='win32' ? '\\\\.\\pipe\\studio-'+endpoint :
    path.join(os.tmpdir(),'studio-'+endpoint.slice(0,24),'approval.sock');
}
function exchange(endpoint,message) {
  return new Promise(resolve=>{
    const socket=net.createConnection(address(endpoint));
    socket.setTimeout(3600000,()=>socket.destroy());
    socket.once('connect',()=>socket.write(JSON.stringify({...message,endpoint})+'\n'));
    if(message.history) {
      let raw='';
      socket.setEncoding('utf8');
      socket.on('data',chunk=>{
        raw+=chunk;
        if(raw.length>limit) socket.destroy();
      });
      socket.once('end',()=>{
        try { resolve(JSON.parse(raw).data || false); }
        catch { resolve(false); }
      });
    } else socket.once('data',data=>{resolve(data.toString()==='1');socket.destroy();});
    socket.on('error',()=>socket.destroy());
    socket.once('close',()=>resolve(false));
  }).catch(()=>false);
}
const confirm=(endpoint,request)=>exchange(endpoint,{request});
const report=(endpoint,result)=>exchange(endpoint,{result});

const readHistory=(endpoint,name,args)=>exchange(endpoint,{history:{name,args}});

async function listen({approve,signal,architecture,emit,history}) {
  signal?.throwIfAborted();
  const endpoint=randomBytes(24).toString('hex'),file=address(endpoint);
  const localDir=process.platform==='win32'?null:path.dirname(file);
  if(localDir) fs.mkdirSync(localDir,{mode:0o700});
  const sockets=new Set();
  let closed=false,closePromise,pending;
  async function handle(socket,raw) {
    const {endpoint:key,request,result,history:lookup}=JSON.parse(raw);
    if(closed||key!==endpoint||signal?.aborted) return false;
    if(lookup) {
      if(!history || request || result) return false;
      const {validate,redact}=require('./modeler-history');
      const {name,args}=lookup;
      validate(name,args);
      const fields=Object.entries(args).map(([k,v])=>[k,typeof v==='string'?redact(v):v]);
      const decision=await approve({
        studioHistory:true,title:'读取项目履历 · '+name,
        detail:['项目  '+architecture.workspaceRoot,'QEA  '+architecture.qeaPath,
          name==='studio_get_session'?'将向当前引擎发送所选会话的一页用户与助手消息。':'将向当前引擎发送一页履历摘要。',
          JSON.stringify(Object.fromEntries(fields),null,2)].join('\n'),
        options:[{optionId:'deny',name:'拒绝'},{optionId:'approve-once',name:'允许本次读取'}]
      });
      if(closed||socket.destroyed||signal?.aborted||decision?.optionId!=='approve-once') return false;
      return {data:history(name,args)};
    }
    if(result) {
      if(!pending||result.name!==pending.name) return false;
      const {name,preview}=pending;
      pending=null;
      emit?.({type:'studio-operation',name,preview,ok:result.ok===true});
      return true;
    }
    const name=request?.name;
    if(typeof name!=='string'||!/^[a-zA-Z0-9_.-]{1,128}$/.test(name)) return false;
    const args=request.arguments;
    if(!args||typeof args!=='object'||Array.isArray(args)) return false;
    const preview=name==='previewSystemArchitectureMutation'||name==='validateSystemArchitecture'||
      (name==='qea_apply_mutations'&&args.dryRun===true);
    const target=name.startsWith('qea_')?'草稿 QEA':name==='runArchitectureTests'?'执行架构测试':'项目架构 / KG';
    const decision=await approve({
      studioWrite:true,title:(preview?'预览或校验':'确认操作')+' · '+target+' · '+name,
      detail:['项目  '+architecture.workspaceRoot,'QEA  '+architecture.qeaPath,'图谱库  '+architecture.database,
        '',JSON.stringify(args,null,2)].join('\n'),
      options:[{optionId:'deny',name:'拒绝'},{optionId:'approve-once',name:'批准本次操作'}]
    });
    if(closed||socket.destroyed||signal?.aborted||decision?.optionId!=='approve-once') return false;
    pending={name,preview};
    return true;
  }
  const server=net.createServer(socket=>{
    sockets.add(socket);
    socket.on('close',()=>sockets.delete(socket));
    socket.on('error',()=>socket.destroy());
    socket.setTimeout(10000,()=>socket.destroy());
    let raw='';
    socket.setEncoding('utf8');
    socket.on('data',chunk=>{
      raw+=chunk;
      if(raw.length>limit) return socket.destroy();
      if(!raw.includes('\n')) return;
      socket.pause();socket.setTimeout(0);
      handle(socket,raw).then(ok=>socket.end(typeof ok==='object'?JSON.stringify(ok):ok?'1':'0'),()=>socket.end('0'));
    });
  });
  const cleanup=()=>{if(localDir) fs.rmSync(localDir,{recursive:true,force:true});};
  await new Promise((resolve,reject)=>{
    server.once('error',reject);
    server.listen(file,()=>{server.off('error',reject);resolve();});
  }).catch(e=>{cleanup();throw e;});
  function close() {
    if(closed) return closePromise;
    closed=true;
    signal?.removeEventListener('abort',close);
    for(const socket of sockets) socket.destroy();
    closePromise=new Promise(resolve=>server.close(()=>{cleanup();resolve();}));
    return closePromise;
  }
  server.on('error',close);
  signal?.addEventListener('abort',close,{once:true});
  if(signal?.aborted) {await close();signal.throwIfAborted();}
  return {endpoint,close};
}
module.exports={listen,confirm,report,readHistory};
