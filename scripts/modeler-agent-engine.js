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

async function runEngine({provider,cwd,model,prompt,signal,emit,approve,resumeId,spawn=launch,mode='ask',probe=false}) {
  if(!['codex','opencode'].includes(provider)) throw Error('不支持此引擎');
  if(signal?.aborted) throw Error('已取消');
  const acp=provider==='opencode', build=mode==='build';
  const file=executable(provider);
  if(!file && spawn===launch) throw Error('未检测到 '+provider+'，请检查本机安装及 PATH');
  const env={...process.env};
  for(const key of ['ARGO_EA_QEA','ARGO_REPO_ROOT','PAPERCLIP_SESSION_ID','ARGO_QEA_SESSION_ID']) delete env[key];
  if(acp) {
    // Keep execution permissions explicit. Never enable --auto.
    env.OPENCODE_CONFIG_CONTENT=JSON.stringify({permission:build?
      {'*':'ask',read:'allow',glob:'allow',grep:'allow',edit:'allow',external_directory:'deny'}:
      {'*':'deny',read:'allow',glob:'allow',grep:'allow',list:'allow',external_directory:'deny'}});
  }
  const proc=spawn(file||provider,acp?['acp']:['app-server'],{cwd,env,windowsHide:true,shell:false,stdio:['pipe','pipe','pipe']});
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
  const timeout=setTimeout(()=>fail(Error('Agent 响应超时')),probe?20000:3600000);
  proc.on('error',fail);
  proc.on('close',code=>fail(Error(provider+' 进程退出 ('+code+')，请检查登录和本机配置')));
  proc.stdin.on('error',fail);
  proc.stderr.resume();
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
      if(method==='session/request_permission') {
        const allowed=await approve({title:p.toolCall?.title||'工具请求',detail:JSON.stringify(p.toolCall?.rawInput||p.toolCall?.kind||'')});
        const choice=p.options?.find(o=>o.kind===(allowed?'allow_once':'reject_once'));
        send({id,result:{outcome:choice?{outcome:'selected',optionId:choice.optionId}:{outcome:'cancelled'}}});
      } else if(['item/commandExecution/requestApproval','item/fileChange/requestApproval'].includes(method)) {
        const allowed=await approve({title:p.command||'文件更改',detail:[p.cwd,p.reason,p.grantRoot].filter(Boolean).join('\n')});
        send({id,result:{decision:allowed?'accept':'decline'}});
      } else send({id,error:{code:-32601,message:'Unsupported agent request'}});
      return;
    }
    if(!live || (p.sessionId||p.threadId) && (p.sessionId||p.threadId)!==sessionId) return;
    if(method==='session/update') {
      const u=p.update;
      if(u.sessionUpdate==='agent_message_chunk' && u.content?.type==='text') chunk(u.content.text);
      if(u.sessionUpdate==='tool_call') emit({type:'tool',text:u.title||u.kind});
    }
    if(method==='item/agentMessage/delta') {items.add(p.itemId);chunk(p.delta);}
    if(method==='item/started' && ['commandExecution','fileChange','mcpToolCall'].includes(p.item?.type))
      emit({type:'tool',text:p.item.command||p.item.tool||p.item.type});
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
      const hello=await rpc('initialize',{protocolVersion:1,clientCapabilities:{},clientInfo:{name:'archgraph',version:'1.0'}});
      if(probe) return {ready:true};
      if(resumeId&&!hello.agentCapabilities?.loadSession) throw Error('引擎不支持恢复会话');
      const session=await rpc(resumeId?'session/load':'session/new',{cwd,mcpServers:[],...(resumeId?{sessionId:resumeId}:{})});
      sessionId=resumeId||session.sessionId;
      if(model) await rpc('session/set_model',{sessionId,modelId:model});
      live=true;
      const result=await rpc('session/prompt',{sessionId,prompt:[{type:'text',text:prompt}]});
      if(result.stopReason!=='end_turn') throw Error('会话未完成 '+result.stopReason);
    } else {
      await rpc('initialize',{clientInfo:{name:'archgraph',title:'ArchGraph',version:'1.0'}});
      send({method:'initialized'});
      if(probe) return {ready:true};
      const session=await rpc(resumeId?'thread/resume':'thread/start',{
        ...(resumeId?{threadId:resumeId}:{}),cwd,...(model?{model}:{}),
        approvalPolicy:build?'on-request':'never',sandbox:build?'workspace-write':'read-only'
      });
      sessionId=session.thread.id;
      live=true;
      await rpc('turn/start',{threadId:sessionId,input:[{type:'text',text:prompt,text_elements:[]}]});
      await done;
    }
    if(error) throw error;
    if(!text.trim()) throw Error('引擎没有返回内容');
    return {sessionId,text};
  } finally {
    closed=true;
    clearTimeout(timeout);
    signal?.removeEventListener('abort',cancel);
    lines.close();
    proc.stdin.end();
    if(proc.exitCode==null) proc.kill();
  }
}
module.exports={runEngine,executable};
