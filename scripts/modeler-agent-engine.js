'use strict';
const fs=require('node:fs');
const path=require('node:path');
const {spawn:launch}=require('node:child_process');
const {createInterface}=require('node:readline');

function executable(provider) {
  const win=process.platform==='win32';
  const names=win?[provider+'.exe',...(provider==='opencode'?['node_modules/opencode-ai/bin/opencode.exe']:[])]:[provider];
  for(const dir of (process.env.PATH||'').split(path.delimiter)) {
    if(!path.isAbsolute(dir)) continue;
    for(const name of names) {
      const file=path.join(dir,name);
      if(fs.statSync(file,{throwIfNoEntry:false})?.isFile()) return file;
    }
  }
}

async function runEngine(options) {
  const {provider,architecture,signal,emit,spawn=launch,probe,listModels}=options;
  if(!['codex','opencode'].includes(provider)) throw Error('不支持此引擎');
  if(signal?.aborted) throw Error('已取消');
  if(!architecture || probe || listModels || (spawn!==launch && !options.listen)) return runSession(options);
  const listen=options.listen||require('./modeler-write-approval').listen;
  const channel={};
  const bridge=await listen({architecture,signal,emit,history:options.history,approve:async request=>channel.ask?.(request)??false});
  try {
    if(signal?.aborted) throw Error('已取消');
    if(typeof bridge.endpoint!=='string'||!bridge.endpoint) throw Error('无法连接项目写入审批服务');
    channel.endpoint=bridge.endpoint;
    return await runSession(options,channel);
  } finally {
    delete channel.ask;
    await bridge.close();
  }
}

function openCodeConfig(source,command) {
  let config;
  try {config=JSON.parse(source?.trim()||'{}');}
  catch {throw Error('无法解析 OPENCODE_CONFIG_CONTENT，请检查 OpenCode 配置');}
  const record=value=>value && typeof value==='object' && !Array.isArray(value);
  if(!record(config)||('mcp' in config&&!record(config.mcp))) throw Error('OPENCODE_CONFIG_CONTENT 配置格式无效');
  return JSON.stringify({...config,mcp:{...config.mcp,argo:{type:'local',command,enabled:true}}});
}

async function runSession({provider,cwd,model,prompt,signal,emit,approve,resumeId,spawn=launch,mode='ask',probe=false,onSession,architecture,guard,listModels=false,idleMs=180000},channel) {
  const acp=provider==='opencode';
  const file=executable(provider);
  if(!file && spawn===launch) throw Error('未检测到 '+provider+'，请检查本机安装及 PATH');
  const env={...process.env};
  for(const key of ['ARGO_EA_QEA','ARGO_REPO_ROOT','PAPERCLIP_SESSION_ID','ARGO_QEA_SESSION_ID']) delete env[key];
  if(listModels && acp) {
    const exec=require('node:util').promisify(require('node:child_process').execFile);
    const {stdout}=await exec(file,['models'],{cwd,env:{...env,NO_COLOR:'1'},windowsHide:true,timeout:20000,maxBuffer:4194304})
      .catch(()=>{throw Error('无法获取 OpenCode 模型，请检查本机引擎和服务商配置');});
    const models=stdout.split(/\r?\n/).map(s=>s.trim()).filter(id=>/^[^\s/]+\/\S+$/.test(id));
    return {models:[...new Set(models)]};
  }
  const argv=acp?['acp','--print-logs','--log-level','ERROR']:['app-server'];
  const command=architecture&&[process.execPath,path.join(__dirname,'modeler-studio-mcp.js'),
    architecture.workspaceRoot,architecture.qeaPath,architecture.database,architecture.revision];
  if(command && architecture.studioSessionId) command.push('--studio-session',architecture.studioSessionId);
  if(command && mode==='ask') command.push('--live-consultation');
  else if(command && guard) command.push('--scope',JSON.stringify(guard));
  if(command) {
    if(channel) command.push('--studio-approval',channel.endpoint);
    delete env.ARGO_NEO4J_DATABASE;
    delete env.ARGO_WORKSPACE_ROOT_TRUSTED;
    if(acp) env.OPENCODE_CONFIG_CONTENT=openCodeConfig(env.OPENCODE_CONFIG_CONTENT,command);
    else argv.push('-c','mcp_servers.argo.command='+JSON.stringify(command[0]),
      '-c','mcp_servers.argo.args='+JSON.stringify(command.slice(1)),'-c','mcp_servers.argo.enabled=true');
  }
  const proc=spawn(file||provider,argv,{cwd,env,windowsHide:true,shell:false,stdio:['pipe','pipe','pipe']});
  let seq=0,live=false,closed=false,sessionId=resumeId,text='',error;
  const pending=new Map(),items=new Set();
  let complete,rejectTurn;
  const done=new Promise((resolve,reject)=>{complete=resolve; rejectTurn=reject;});
  done.catch(()=>{});
  function fail(err) {
    if(closed||error) return;
    error=err;
    for(const waiter of pending.values()) waiter.reject(err);
    pending.clear();
    rejectTurn(err);
  }
  const cancel=()=>fail(Error('已取消'));
  signal?.addEventListener('abort',cancel,{once:true});
  const timeout=setTimeout(()=>fail(Error('Agent 响应超时')),(probe||listModels)?20000:3600000);
  let idle,waiting=0;
  function progress() {
    clearTimeout(idle);
    if(acp && !waiting && !closed && !error)
      idle=setTimeout(()=>fail(Error('OpenCode 连续 '+Math.ceil(idleMs/1000)+' 秒无响应。请检查模型额度和连接，或更换模型后重试。')),idleMs);
  }
  proc.on('error',fail);
  proc.on('close',(code,signal)=>{
    const reason=provider+' 进程退出 ('+(signal||code)+') '+stderrReason;
    if(!closed) fail(Error(reason));
  });
  proc.stdin.on('error',fail);
  if(proc.pid) emit?.({type:'diagnostic',text:provider+' PID '+proc.pid+' 启动'});
  let stderrReason='',tail='';
  function engineError(line) {
    if(!live || !acp || !/stream error/i.test(line) || /small=true|agent=title\b/.test(line)) return;
    const sid=line.match(/session\.id=([^\s]+)/)?.[1];
    if(sid && sid!==sessionId) return;
    const providerId=line.match(/providerID=([\w.-]+)/)?.[1];
    const modelId=line.match(/modelID=([\w.-]+)/)?.[1];
    const label=[providerId,modelId].filter(Boolean).join('/')||'当前模型';
    if(/free usage limit reached|insufficient_quota|quota exceeded|insufficient (?:balance|credits)/i.test(line))
      fail(Error('OpenCode · '+label+' 可用额度已用尽。请等待额度恢复，或更换模型或引擎。'));
    else if(/invalid api key|authentication failed|unauthorized|invalid_api_key/i.test(line))
      fail(Error('OpenCode · '+label+' 身份验证失败，请检查服务商登录与配置。'));
  }
  proc.stderr.on('data',chunk=>{
    if(acp) {
      // Parse only this child process. Never persist raw provider diagnostics.
      const lines=(tail+String(chunk)).split(/\r?\n/);
      tail=lines.pop().slice(-8192);
      for(const line of lines) engineError(line);
    }
    const hint=String(chunk).match(/Transport closed|ECONNRESET|EPIPE|ETIMEDOUT|out of memory|unauthorized|rate limit/i);
    if(hint) stderrReason=hint[0];
  });
  const send=obj=>{
    if(error||closed) return;
    proc.stdin.write(JSON.stringify({...(acp?{jsonrpc:'2.0'}:{}),...obj})+'\n');
  };
  function rpc(method,params) {
    if(error) return Promise.reject(error);
    return new Promise((resolve,reject)=>{
      const id=++seq;
      pending.set(id,{resolve,reject});
      send({id,method,params});
    });
  }
  function chunk(value) {
    if(!value||typeof value!=='string') return;
    if(text.length+value.length>1000000) throw Error('响应超出单轮限制');
    text+=value;
    emit({type:'text',text:value});
  }
  let queue=Promise.resolve();
  if(channel) channel.ask=ask;
  function ask(request) {
    if(!live||closed||error||signal?.aborted) return Promise.resolve(false);
    waiting++;
    progress();
    const next=queue.then(()=>closed||error||!live?false:approve(request))
      .then(answer=>closed||error||!live?false:answer).finally(()=>{waiting--;progress();});
    queue=next.catch(()=>false);
    return next;
  }
  async function receive(msg) {
    if(error||closed||signal?.aborted) return;
    const {method,id,params:p={}}=msg;
    if(!method) {
      const waiter=pending.get(id);
      if(!waiter) return;
      pending.delete(id);
      if(msg.error) waiter.reject(Error(String(msg.error.message||'引擎请求失败').slice(0,400)));
      else waiter.resolve(msg.result);
      return;
    }
    if(id!=null && (!live || (p.sessionId||p.threadId)!==sessionId)) {
      send({id,error:{code:-32602,message:'Wrong session'}});
      return;
    }
    if(id!=null) {
      const options=(...pairs)=>pairs.map(([optionId,name])=>({optionId,name}));
      const choose=async (request,yes,no)=>{
        const result=await ask(request);
        const key=result===true?yes:result===false?no:result?.optionId;
        return request.options.some(o=>o.optionId===key)?key:no;
      };
      if(method==='session/request_permission') {
        const options=p.options||[];
        const byKind=kind=>options.find(o=>o.kind===kind)?.optionId;
        const optionId=await choose({toolFamily:'acp',toolKind:p.toolCall?.kind,title:p.toolCall?.title||'工具请求',detail:JSON.stringify(p.toolCall?.rawInput||p.toolCall?.kind||''),options},
          byKind('allow_once'),byKind('reject_once'));
        send({id,result:{outcome:optionId?{outcome:'selected',optionId}:{outcome:'cancelled'}}});
      } else if(method==='mcpServer/elicitation/request') {
        const meta=p._meta||{};
        const tool=meta.codex_approval_kind==='mcp_tool_call'&&meta.tool_name;
        const grants=tool && !meta.codex_sensitive_action && !meta.codex_strict_auto_review &&
          !meta.codex_requires_user_input && p.mode!=='url' && !Object.keys(p.requestedSchema?.properties||{}).length &&
          Array.isArray(meta.persist)?meta.persist:[];
        const request={title:'MCP · '+p.serverName+(tool?' / '+tool:''),detail:[p.message,p.url,JSON.stringify(meta.tool_params_display??meta.tool_params, null, 2)].filter(Boolean).join('\n'),
          schema:p.requestedSchema,options:options(['decline','拒绝'],['cancel','取消'],['accept','本次同意'])};
        if(grants.includes('session')) {
          request.options.push({optionId:'session',name:'本次会话同意'});
          if(!p.environmentId && typeof tool==='string' && p.serverName && !p.url && !p.requestedSchema?.required?.length)
            request.toolFamily='mcp';
          if(architecture && p.serverName==='argo' && !p.environmentId) request.sessionTool=tool;
        }
        if(grants.includes('always')) request.options.push({optionId:'always',name:'一直同意'});
        const reply=await ask(request);
        let action=reply===true?'accept':reply?.optionId||'decline';
        if(!request.options.some(o=>o.optionId===action)) action='decline';
        const persist=['session','always'].includes(action)?action:null;
        if(persist) action='accept';
        const content=reply?.content||{};
        if(p.requestedSchema?.required?.some(k=>!Object.hasOwn(content,k))) action='decline';
        send({id,result:{action,content:action==='accept'&&p.mode!=='url'?content:null,
          _meta:action==='accept'&&persist?{persist}:null}});
      } else if(method==='item/permissions/requestApproval') {
        const key=await choose({title:'Codex · 额外权限',detail:[p.reason,p.cwd,JSON.stringify(p.permissions)].join('\n'),
          options:options(['deny','拒绝'],['turn','允许本轮'],['session','允许本会话'])},'turn','deny');
        const permissions=Object.fromEntries(['network','fileSystem'].filter(k=>p.permissions?.[k]!=null).map(k=>[k,p.permissions[k]]));
        send({id,result:{permissions:key==='deny'?{}:permissions,scope:key==='session'?'session':'turn'}});
      } else if(['item/commandExecution/requestApproval','item/fileChange/requestApproval'].includes(method)) {
        const choices=options(['decline','拒绝'],['cancel','取消'],['accept','允许本次'],['acceptForSession','允许本会话'])
          .filter(o=>!p.availableDecisions||p.availableDecisions.includes(o.optionId));
        const decision=await choose({title:p.command||'文件更改',detail:[p.cwd,p.reason,p.grantRoot,JSON.stringify(p.networkApprovalContext)].filter(Boolean).join('\n'),options:choices},'accept','decline');
        send({id,result:{decision}});
      } else send({id,error:{code:-32601,message:'Unsupported agent request'}});
      return;
    }
    if(!live || (p.sessionId||p.threadId) && (p.sessionId||p.threadId)!==sessionId) return;
    if(method==='session/update') {
      const u=p.update;
      if(['agent_message_chunk','agent_thought_chunk','tool_call','tool_call_update','plan'].includes(u.sessionUpdate)) progress();
      if(u.sessionUpdate==='agent_message_chunk' && u.content?.type==='text') chunk(u.content.text);
      if(u.sessionUpdate==='tool_call_update' && u.status==='failed' &&
         /Transport closed|MCP 连接中断|模型基线已变化/i.test(JSON.stringify(u)))
        emit({type:'error',text:'MCP 读取失败：'+(JSON.stringify(u).match(/Transport closed|MCP 连接中断|模型基线已变化/i)?.[0])});
      if(u.sessionUpdate==='tool_call') emit({type:'tool',text:u.title||u.kind});
    }
    if(method==='item/agentMessage/delta') {items.add(p.itemId);chunk(p.delta);}
    if(method==='item/started' && ['commandExecution','fileChange','mcpToolCall'].includes(p.item?.type))
      emit({type:'tool',text:p.item.command||p.item.tool||p.item.type});
    if(method==='item/completed' && p.item?.type==='mcpToolCall') {
      const item=p.item;
      const reason=item.error?.message||item.result?.content?.find(c=>c.type==='text')?.text||'';
      if(item.status==='failed'||item.error||item.result?.isError) {
        const detail='MCP '+[item.server,item.tool].filter(Boolean).join('/')+'：'+String(reason||'工具调用失败').slice(0,400);
        const fatal=/Transport closed|连接中断|模型基线已变化|EPIPE|ECONNRESET|MCP timeout/i.test(detail);
        emit({type:fatal?'error':'tool',text:detail});
      }
    }
    if(method==='item/completed'&&p.item?.type==='agentMessage'&&!items.has(p.item.id)) chunk(p.item.text);
    if(method==='turn/completed') {
      if(p.turn.status==='completed') complete();
      else fail(Error(p.turn.error?.message||'执行中止'));
    }
  }
  const lines=createInterface({input:proc.stdout,crlfDelay:Infinity});
  lines.on('line',line=>{
    if(!line.trim()||closed) return;
    try {receive(JSON.parse(line)).catch(fail);} catch {fail(Error('无法解析引擎响应'));}
  });
  try {
    if(acp) {
      progress();
      const hello=await rpc('initialize',{protocolVersion:1,clientCapabilities:{},clientInfo:{name:'archgraph',version:'1.0'}});
      if(probe) return {ready:true};
      if(resumeId&&!hello.agentCapabilities?.loadSession) throw Error('引擎不支持恢复会话');
      progress();
      const session=await rpc(resumeId?'session/load':'session/new',{cwd,mcpServers:[],...(resumeId?{sessionId:resumeId}:{})});
      sessionId=resumeId||session.sessionId;
      if(model) await rpc('session/set_model',{sessionId,modelId:model});
      onSession?.(sessionId,model||session.models?.currentModelId||session.configOptions?.find(o=>o.category==='model')?.currentValue||session.model);
      live=true;
      progress();
      const result=await rpc('session/prompt',{sessionId,prompt:[{type:'text',text:prompt}]});
      if(result.stopReason!=='end_turn') throw Error('会话未完成 '+result.stopReason);
    } else {
      await rpc('initialize',{clientInfo:{name:'archgraph',title:'ArchGraph',version:'1.0'}});
      send({method:'initialized'});
      if(probe) return {ready:true};
      if(listModels) {
        const models=new Set(),seen=new Set();
        let cursor;
        do {
          const page=await rpc('model/list',{limit:100,cursor});
          for(const item of page.data||[]) {
            const id=item.model||item.id;
            if(typeof id==='string' && id && !item.hidden) models.add(id);
          }
          cursor=page.nextCursor;
          if(!cursor || seen.has(cursor)) break;
          seen.add(cursor);
        } while(true);
        return {models:[...models]};
      }
      const session=await rpc(resumeId?'thread/resume':'thread/start',{
        ...(resumeId?{threadId:resumeId}:{}),cwd,...(model?{model}:{})
      });
      sessionId=session.thread.id;
      onSession?.(sessionId,session.model||model||session.models?.currentModelId);
      live=true;
      await rpc('turn/start',{threadId:sessionId,input:[{type:'text',text:prompt,text_elements:[]}]});
      await done;
    }
    if(error) throw error;
    if(!text.trim()) throw Error('引擎没有返回内容'+(stderrReason?' · '+stderrReason:''));
    return {sessionId,text};
  } finally {
    live=false;
    if(proc.pid) emit?.({type:'diagnostic',text:provider+' PID '+proc.pid+(error?' 执行异常 '+(stderrReason||error.name):' 本轮结束')});
    closed=true;
    clearTimeout(timeout);
    clearTimeout(idle);
    signal?.removeEventListener('abort',cancel);
    lines.close();
    proc.stdin.end();
    if(proc.exitCode==null) proc.kill();
  }
}
module.exports={runEngine,executable};
