'use strict';
// The server is launched from the installed Studio, never from a worker checkout.
const path=require('node:path');
const fs=require('node:fs');
const readline=require('node:readline');
const {isWriteTool}=require('../argo/scripts/workspace-write-guard');
const reads=new Set(['getSystemArchitecture','getIntentElementContext','getArchitectureViewContext',
  'queryNeo4jGraph','memory_search','qea_read_model','qea_find','qea_read_changes','qea_semantic_search']);

const boundKeys=new Set(['workspaceRoot','sessionWorkspaceRoot','projectId','architecturePath',
  'qeaPath','qea','graphPath','graphKey','database','databaseName','neo4jDatabase','repoRoot']);

async function serve(root,qea,database,revision,...options) {
  let endpoint, snapshotSession;
  if(options[0]==='--studio-session') {
    options.shift();
    const id=options.shift();
    if(!id || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) throw Error('Invalid Studio session');
    snapshotSession='studio:'+id;
  }
  if(options.at(-2)==='--studio-approval') {
    endpoint=options.pop();
    options.pop();
    if(!/^[a-f0-9]{48}$/.test(endpoint)) throw Error('Invalid Studio approval endpoint');
  }
  const [policy,encodedScope]=options;
  let scope=policy==='--scope'?JSON.parse(encodedScope):null;
  const live=policy==='--live-consultation';
  let observed=revision;
  if(!path.isAbsolute(root)||!path.isAbsolute(qea)||!database||!revision) throw Error('Missing Studio binding');
  const real=p=>fs.realpathSync.native(p);
  const home=real(root),file=real(qea);
  process.chdir(home);
  console.log=console.error;
  process.env.ARGO_WORKSPACE_ROOT_TRUSTED='0';
  process.env.ARGO_WORKSPACE_WRITE_GUARD='1';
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
  function boundBaseline() {
    if(real(root)!==home||real(qea)!==file) throw Error('Studio 架构来源已变化，请重新派发。');
    return audit.baseline(qea);
  }
  function check(includeGraph=false) {
    const base=boundBaseline();
    if(!live && !audit.matches(base,revision,scope))
      throw Error('Studio 模型基线已变化，请返回主项目刷新并重新派发。');
    const graph=endpoint?graphStamp():null;
    return includeGraph ? base.revision+':'+graph : base.revision;
  }
  function graphStamp() {
    let target=home,stat;
    for(const name of ['design','KG','SystemArchitecture.json']) {
      target=path.join(target,name);
      stat=fs.lstatSync(target,{bigint:true,throwIfNoEntry:false});
      if(!stat) return null;
      if(stat.isSymbolicLink() || path.relative(target,real(target))!=='')
        throw Error('Studio 架构图路径已被重定向。');
    }
    if(!stat.isFile()||stat.nlink!==1n) throw Error('Studio 架构图路径无效。');
    return [stat.dev,stat.ino,stat.ctimeNs,stat.size].join(':');
  }
  let catalog;
  async function discover(id) {
    const {result}=await read({jsonrpc:'2.0',id,method:'tools/list',params:{}});
    if(!Array.isArray(result?.result?.tools)) throw Error('无法读取 ARGO 工具列表');
    catalog=new Map(result.result.tools.filter(t=>endpoint||reads.has(t.name)).map(t=>[t.name,t]));
    if(endpoint) for(const tool of require('./modeler-history').tools) catalog.set(tool.name,tool);
    result.result.tools=[...catalog.values()].map(t=>{
      const inputSchema={...t.inputSchema,properties:{...t.inputSchema.properties}};
      for(const key of boundKeys) delete inputSchema.properties[key];
      if(inputSchema.required) inputSchema.required=inputSchema.required.filter(k=>!boundKeys.has(k));
      return {...t,inputSchema};
    });
    return result;
  }
  async function approvedCall(req,args) {
    const name=req.params.name;
    const before=check(true);
    const approval=require('./modeler-write-approval');
    if(await approval.confirm(endpoint,{name,arguments:args})!==true)
      throw Error('Studio 未批准本次操作。');
    if(closing || check(true)!==before)
      throw Error('审批期间模型或架构来源已变化，操作未执行，请重新确认。');
    let reply;
    // A lost reply may mean the mutation already committed. Never replay.
    try { reply=await dispatch(req); }
    catch {
      child?.kill();
      child=null;
      throw Error('ARGO MCP 连接中断，写入结果未知，未重试。请检查模型。');
    }
    const result=reply?.result;
    let payload;
    try { payload=JSON.parse(result?.content?.[0]?.text); } catch {} // Plain text is also legal MCP.
    const fields=[result,result?.structuredContent,payload];
    const ok=!!result && !reply.error && !result.isError &&
      !fields.some(item=>item?.status==='failed'||item?.error);
    const mutating=isWriteTool(name,args) && name!=='runArchitectureTests' &&
      !fields.some(item=>item?.dryRun===true||item?.written===false);
    try {
      if(ok && mutating) {
        const current=boundBaseline();
        revision=observed=current.revision;
        if(scope) scope=current.guard(scope.refs);
      }
      return reply;
    } finally {
      try { await approval.report(endpoint,{name,ok}); }
      catch { log('report-failed',{tool:name}); }
    }
  }
  async function handle(req) {
    if(req.id==null) return;
    if(req.method==='tools/list') return discover(req.id);
    if(req.method==='initialize'||req.method==='ping') return (await read(req)).result;
    if(req.method!=='tools/call'||(!endpoint&&!reads.has(req.params?.name))) throw Error('Studio 只读架构连接禁止此操作');
    if(!catalog) await discover(req.id);
    const tool=catalog.get(req.params?.name);
    if(!tool) throw Error('未知的 ARGO 工具');
    const args=req.params.arguments??{};
    if(typeof args!=='object'||Array.isArray(args)||
       Object.keys(args).some(key=>boundKeys.has(key)&&key!=='workspaceRoot')||
       (args.workspaceRoot!==undefined&&(!path.isAbsolute(args.workspaceRoot)||real(args.workspaceRoot)!==home)))
      throw Error('禁止覆盖 Studio 已绑定的架构数据源');
    if(endpoint && require('./modeler-history').tools.some(t=>t.name===tool.name)) {
      const history=require('./modeler-history');
      history.validate(tool.name,args);
      const data=await require('./modeler-write-approval').readHistory(endpoint,tool.name,args);
      if(!data) throw Error('未获批准或无法读取当前项目履历');
      return {jsonrpc:'2.0',id:req.id,result:{content:[{type:'text',text:JSON.stringify(data)}]}};
    }
    const bound={...args};
    // The host's per-run sessionId may change or be shared by unrelated conversations.
    if(snapshotSession && ['qea_read_model','qea_read_changes'].includes(tool.name))
      bound.sessionId=snapshotSession;
    delete bound.workspaceRoot;
    if(tool.inputSchema?.properties?.workspaceRoot) bound.workspaceRoot=root;
    req.params.arguments=bound;
    if(!reads.has(tool.name)) return approvedCall(req,args);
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
