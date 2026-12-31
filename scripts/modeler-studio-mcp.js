'use strict';
// The server is launched from the installed Studio, never from a worker checkout.
const path=require('node:path');
const fs=require('node:fs');
const readline=require('node:readline');
const reads=new Set(['getSystemArchitecture','getIntentElementContext','getArchitectureViewContext',
  'queryNeo4jGraph','memory_search','qea_read_model','qea_find','qea_read_changes','qea_semantic_search']);

async function serve(root,qea,database,revision,policy,encodedScope) {
  const scope=policy==='--scope'?JSON.parse(encodedScope):null;
  const live=policy==='--live-consultation';
  let observed=revision;
  if(!path.isAbsolute(root)||!path.isAbsolute(qea)||!database||!revision) throw Error('Missing Studio binding');
  const real=p=>fs.realpathSync.native(p);
  const home=real(root),file=real(qea);
  process.chdir(home);
  console.log=console.error;
  delete process.env.ARGO_WORKSPACE_ROOT_TRUSTED;
  // Studio shares the user's deployed settings, never the source checkout's .env.
  process.env.ARGO_ENV_FILE=path.join(require('node:os').homedir(),'.argo','.env');
  Object.assign(process.env,{ARGO_REPO_ROOT:root,ARGO_EA_QEA:qea,ARGO_NEO4J_DATABASE:database});
  const audit=require('./modeler-studio-revision');
  const {fork}=require('node:child_process');
  const {setTimeout:delay}=require('node:timers/promises');
  let child,closing=false;
  const log=(event,info={})=>{
    try {
      const dir=path.join(require('node:os').homedir(),'.argo','modeler','diagnostics');
      fs.mkdirSync(dir,{recursive:true,mode:0o700});
      const target=path.join(dir,'mcp-'+new Date().toISOString().slice(0,10)+'.jsonl');
      fs.appendFileSync(target,JSON.stringify({at:new Date().toISOString(),bridge:process.pid,
        version:revision.slice(0,12),event,...info})+'\n',{mode:0o600});
    } catch {} // Diagnostics must not take down the transport.
  };
  function stop() {
    closing=true;
    if(child?.connected) child.kill();
  }
  process.once('exit',stop);
  // EOF can follow the final request before its response is ready.
  process.stdin.once('end',()=>setTimeout(stop,10000).unref());
  process.stdout.on('error',()=>{stop();process.exitCode=1;});
  function dispatch(req) {
    if(!child?.connected) {
      const proc=fork(__filename,['--worker'],{silent:true,windowsHide:true,execArgv:[]});
      child=proc;
      proc.stdout.resume();
      proc.stderr.on('data',chunk=>{
        const kind=String(chunk).match(/out of memory|EPIPE|ECONNRESET|fatal error|assertion failed/i);
        if(kind) log('stderr',{pid:proc.pid,kind:kind[0]});
      });
      log('start',{pid:proc.pid});
      proc.on('error',err=>log('error',{pid:proc.pid,code:err.code}));
      proc.once('exit',(code,signal)=>log('exit',{pid:proc.pid,code,signal}));
    }
    const proc=child;
    return new Promise((resolve,reject)=>{
      const done=(error,value)=>{
        clearTimeout(timer);
        proc.off('message',receive);
        proc.off('disconnect',lost);
        proc.off('error',lost);
        if(error) reject(error);else resolve(value);
      };
      const lost=()=>done(Error('Transport closed'));
      const receive=reply=>done(null,reply);
      const timer=setTimeout(()=>done(Error('MCP timeout')),90000);
      proc.once('disconnect',lost);
      proc.once('error',lost);
      proc.once('message',receive);
      proc.send(req,err=>{if(err) lost();});
    });
  }
  async function read(req) {
    const tool=req.method==='tools/call'?req.params.name:req.method;
    for(let attempt=1;attempt<=3;attempt++) {
      if(closing) throw Error('MCP 已关闭');
      const before=req.method==='tools/call'?check():null;
      try {
        const result=await dispatch(req);
        if(attempt>1 || result?.isError || result?.result?.isError)
          log('response',{tool,attempt,pid:child.pid,failed:!!result?.result?.isError});
        return {result,before};
      } catch(e) {
        log('disconnect',{pid:child?.pid,tool,attempt,timeout:e.message==='MCP timeout'});
        child?.kill();
        child=null;
        if(closing||attempt===3) throw Error('ARGO MCP 连接中断，已重试两次：'+tool+' ('+e.message+')');
        await delay(150*attempt);
      }
    }
  }
  function check() {
    if(real(root)!==home||real(qea)!==file) throw Error('Studio 架构来源已变化，请重新派发。');
    const base=audit.baseline(qea);
    if(!live && !audit.matches(base,revision,scope))
      throw Error('Studio 模型基线已变化，请返回主项目刷新并重新派发。');
    return base.revision;
  }
  async function handle(req) {
    if(req.id==null) return;
    if(req.method==='tools/list') {
      const {result}=await read(req);
      result.result.tools=result.result.tools.filter(t=>reads.has(t.name)).map(t=>{
        const properties={...t.inputSchema.properties};
        for(const key of ['workspaceRoot','projectId','architecturePath']) delete properties[key];
        return {...t,inputSchema:{...t.inputSchema,properties}};
      });
      return result;
    }
    if(req.method==='initialize'||req.method==='ping') return (await read(req)).result;
    if(req.method!=='tools/call'||!reads.has(req.params?.name)) throw Error('Studio 只读架构连接禁止此操作');
    const args=req.params.arguments||{};
    if((args.workspaceRoot!==undefined&&(!path.isAbsolute(args.workspaceRoot)||real(args.workspaceRoot)!==home))||
       args.projectId!=null||args.architecturePath!=null||args.qeaPath!=null||args.database!=null)
      throw Error('禁止覆盖 Studio 已绑定的架构数据源');
    req.params.arguments={...args,workspaceRoot:root};
    // Discard a read that straddled a semantic update. Never replay application errors.
    for(let attempt=0;attempt<3;attempt++) {
      const {result,before}=await read(req);
      const current=check();
      if(result?.error || result?.result?.isError || !live) return result;
      if(before!==current) continue;
      if(current!==observed) {
        const change=observed.slice(0,12)+' → '+current.slice(0,12);
        result.result.content.push({type:'text',text:'Studio：模型版本已变化（'+change+'）。请重新读取受影响的资料，按最新模型继续咨询。'});
        log('consultation-update',{change});
        observed=current;
      }
      return result;
    }
    throw Error('模型持续变化，未取得一致的读取结果，请稍后重试。');
  }
  const input=readline.createInterface({input:process.stdin,crlfDelay:Infinity});
  for await(const line of input) {
    if(!line.trim()) continue;
    let req,reply;
    try {req=JSON.parse(line);reply=await handle(req);}
    catch(e) {
      reply={jsonrpc:'2.0',id:req?.id??null,result:{isError:true,content:[{type:'text',text:e.message}]}};
    }
    if(reply && !process.stdout.destroyed)
      await new Promise(resolve=>process.stdout.write(JSON.stringify(reply)+'\n',resolve));
  }
  stop();
}
function worker() {
  console.log=console.error;
  const server=require('../argo/scripts/argo-mcp-server.js');
  process.once('disconnect',()=>process.exit(0));
  process.on('message',async req=>{
    let reply;
    try {reply=await server.handleRequest(req);}
    catch(e) {
      reply={jsonrpc:'2.0',id:req.id,result:{isError:true,content:[{type:'text',text:e.message}]}};
    }
    if(process.connected) process.send(reply);
  });
}
module.exports={isStudioRead:name=>reads.has(name)};
if(require.main===module) {
  if(process.argv[2]==='--worker') worker();
  else serve(...process.argv.slice(2)).catch(e=>{console.error(e.message);process.exit(1);});
}
