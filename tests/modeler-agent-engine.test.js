'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { runEngine } = require('../scripts/modeler-agent-engine');

// A wire peer, not an engine stub. No model, credentials, network or external
// process is needed. Split Chinese text inside a UTF-8 codepoint to simulate pipes.
function peer(provider, scenario = {}) {
  const acp = provider === 'opencode';
  const sessionId = acp ? 'ses_1' : 'thread-1';
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    killed: false, exitCode: null,
    kill() { this.killed = true; exit(null); return true; },
  });
  const writes = [], events = [], approvals = [];
  const controller = new AbortController();
  const prompt = '请解释 "接口"\n第二行 $(echo inert)';
  let invocation, request, finished = false, decision;
  function exit(code) {
    if (finished) return;
    finished = true;
    child.exitCode = code;
    setImmediate(() => {
      child.stdout.end();
      child.stderr.end();
      child.emit('exit', code);
      child.emit('close', code);
    });
  }
  function send(obj) {
    const bytes = Buffer.from(JSON.stringify(acp ? { jsonrpc:'2.0', ...obj } : obj)+'\n');
    const i = bytes.indexOf('架') + 1;
    if (i) child.stdout.write(bytes.subarray(0,i));
    child.stdout.write(bytes.subarray(i));
  }
  function delta(text) {
    if (acp) send({method:'session/update',params:{sessionId,update:{
      sessionUpdate:'agent_message_chunk',content:{type:'text',text},
    }}});
    else send({method:'item/agentMessage/delta',params:{threadId:sessionId,turnId:'turn',itemId:'item',delta:text}});
  }
  function complete() {
    if(scenario.mcpFailure) send({method:'item/completed',params:{threadId:sessionId,turnId:'turn',
      item:{type:'mcpToolCall',id:'lookup',server:'argo',tool:'queryNeo4jGraph',arguments:{},
        status:'failed',result:null,error:{message:'Transport closed'},durationMs:45}}});
    delta('架构');
    delta('完成');
    if (acp) send({id:request.id,result:{stopReason:'end_turn'}});
    else {
      // The completed item repeats the deltas. The final answer must not repeat them.
      send({method:'item/completed',params:{threadId:sessionId,turnId:'turn',
        item:{type:'agentMessage',id:'item',text:'架构完成'}}});
      send({method:'turn/completed',params:{threadId:sessionId,turn:{id:'turn',status:'completed',items:[]}}});
    }
  }
  function respond(msg) {
    writes.push(msg);
    const ok = result => send({id:msg.id,result});
    if (msg.id === 7001 && !msg.method) {
      decision = msg.result;
      return complete();
    }
    if (msg.method==='initialize') return ok(acp ? {
      protocolVersion:1,agentCapabilities:{loadSession:!scenario.noLoad},authMethods:[],
    } : {userAgent:'test',platformFamily:'windows',platformOs:'windows'});
    if (msg.method==='initialized') return;
    if (msg.method==='model/list') return ok({data:[{id:'first',model:'model-x'},{id:'second',model:'model-y'}]});
    if (msg.method==='session/set_model') return ok({});
    if (msg.method==='session/new') return ok({sessionId});
    if (msg.method==='session/load') {
      delta('历史消息');
      return ok({});
    }
    if (msg.method==='thread/start'||msg.method==='thread/resume') return ok({thread:{id:sessionId,turns:[]}});
    if (msg.method==='session/prompt'||msg.method==='turn/start') {
      request = msg;
      if (scenario.stderr) {
        for(const chunk of scenario.stderr) child.stderr.write(chunk);
        if(scenario.hang) return;
      }
      if (scenario.crash) return exit(11);
      if (scenario.rpcError) return send({id:msg.id,error:{code:-32603,message:'backend failed'}});
      if (!acp) ok({turn:{id:'turn',status:'inProgress',items:[]}});
      if (scenario.abort) {
        controller.abort();
        delta('late');
        return;
      }
      if (scenario.onTurn) return scenario.onTurn().then(complete);
      if (!scenario.permission) return complete();
      const askedSession = scenario.foreign ? 'other-session' : sessionId;
      if (scenario.serverRequest) return send({
        id:7001,method:scenario.serverRequest.method,
        params:{threadId:askedSession,turnId:'turn',...scenario.serverRequest.params},
      });
      return send(acp ? {
        id:7001,method:'session/request_permission',
        params:{sessionId:askedSession,toolCall:{toolCallId:'tool',title:'Read sample',kind:'read'},options:[
          {kind:'allow_always',optionId:'permanent',name:'Always'},
          {kind:'allow_once',optionId:'permit-this',name:'Allow'},
          {kind:'reject_once',optionId:'reject-this',name:'Deny'},
          {kind:'reject_always',optionId:'block:tool-7',name:'Reject always'},
        ]},
      } : {
        id:7001,method:'item/commandExecution/requestApproval',
        params:{threadId:askedSession,turnId:'turn',itemId:'item',command:'git status',cwd:process.cwd()},
      });
    }
    if (msg.id != null && msg.method) ok({});
  }
  let pending = '';
  child.stdin.setEncoding('utf8');
  child.stdin.on('data', chunk=>{
    pending += chunk;
    while (pending.includes('\n')) {
      const i = pending.indexOf('\n');
      const line = pending.slice(0,i);
      pending = pending.slice(i+1);
      if (line.trim()) setImmediate(()=>respond(JSON.parse(line)));
    }
  });
  child.stdin.on('end',()=>exit(0));
  return {
    sessionId, events, approvals, writes, child, prompt,
    get decision(){return decision;},
    get request(){return request;},
    get invocation(){return invocation;},
    run:()=>runEngine({
      provider,cwd:scenario.cwd||process.cwd(),model:scenario.model||'',listModels:scenario.listModels,prompt,signal:controller.signal,mode:scenario.mode,
      architecture:scenario.architecture,guard:scenario.guard,idleMs:scenario.idleMs,
      listen:scenario.listen,
      resumeId:scenario.resume ? sessionId : undefined,
      spawn:(file,args,opts)=>{invocation={file,args,opts}; return child;},
      emit:event=>events.push(event),
      approve:async req=>{approvals.push(req);return scenario.answer??(scenario.permission==='allow');},
    }),
  };
}

test('AT-agent-codex-19 GIVEN a failed MCP call WHEN the turn still completes THEN report the transport error independently of assistant text',async()=>{
  const p=peer('codex',{mcpFailure:true});
  await p.run();
  const errors=p.events.filter(e=>e.type==='error');
  assert.equal(errors.length,1);
  assert.match(errors[0].text,/Transport closed/);
});

for (const provider of ['opencode','codex']) {
  const acp = provider==='opencode';
  const at = 'AT-agent-'+provider;
  const options = {timeout:5000};
  test(at+'-01 GIVEN a multi-line prompt WHEN a new turn streams THEN preserve UTF-8 and pass user input only over stdin',options,async()=>{
    const p=peer(provider);
    const result=await p.run();
    assert.equal(result.sessionId,p.sessionId);
    assert.equal(result.text,'架构完成');
    assert.equal(p.events.filter(e=>e.type==='text').map(e=>e.text).join(''),'架构完成');
    assert.ok(p.invocation.args.includes(acp?'acp':'app-server'));
    assert.ok(!p.invocation.args.some(arg=>arg.includes('inert')));
    assert.ok(!p.invocation.opts.shell);
    assert.equal(p.request.method,acp?'session/prompt':'turn/start');
    const parts=acp?p.request.params.prompt:p.request.params.input;
    assert.ok(parts.some(part=>part.type==='text'&&part.text.includes(p.prompt)));
    assert.ok(p.writes.some(msg=>msg.method===(acp?'session/new':'thread/start')));
  });
  test(at+'-02 GIVEN a previous session WHEN resuming THEN reuse the supplied ID and exclude replay from the new turn',options,async()=>{
    const p=peer(provider,{resume:true});
    const result=await p.run();
    const request=p.writes.find(m=>m.method===(acp?'session/load':'thread/resume'));
    assert.equal(acp?request.params.sessionId:request.params.threadId,p.sessionId);
    assert.equal(result.text,'架构完成');
    assert.equal(p.events.filter(e=>e.type==='text').map(e=>e.text).join(''),'架构完成');
  });
  for (const permission of ['allow','deny']) {
    test(at+(permission==='allow'?'-03':'-04')+' GIVEN a permission prompt WHEN the user selects '+permission+' THEN respond once without persistent grants',options,async()=>{
      const p=peer(provider,{permission});
      await p.run();
      assert.equal(p.approvals.length,1);
      if (acp) {
        const answer=p.decision.outcome;
        if (permission==='allow') assert.deepEqual(answer,{outcome:'selected',optionId:'permit-this'});
        else assert.ok(answer.outcome==='cancelled'||(answer.outcome==='selected'&&answer.optionId==='reject-this'));
      } else if (permission==='allow') assert.equal(p.decision.decision,'accept');
      else assert.ok(['decline','cancel'].includes(p.decision.decision));
    });
  }
  test(at+'-05 GIVEN an active turn WHEN cancelled THEN reject the turn and release the child',options,async()=>{
    const p=peer(provider,{abort:true});
    await assert.rejects(p.run());
    assert.ok(p.child.killed||p.child.stdin.writableEnded);
    assert.equal(p.events.filter(e=>e.type==='text').length,0);
  });
  for (const failure of ['crash','rpcError']) {
    test(at+(failure==='crash'?'-06':'-07')+' GIVEN a running agent WHEN '+failure+' occurs THEN fail without fabricating a reply',options,async()=>{
      const p=peer(provider,{[failure]:true});
      await assert.rejects(p.run());
      assert.ok(p.request);
      assert.equal(p.events.filter(e=>e.type==='text').length,0);
    });
  }
  test(at+'-08 GIVEN an approval request for a different session WHEN it arrives THEN reject it without asking the current user',options,async()=>{
    const p=peer(provider,{permission:'allow',foreign:true});
    await p.run().catch(()=>{});
    assert.ok(p.request);
    assert.equal(p.approvals.length,0);
    assert.notEqual(p.decision?.decision,'accept');
    assert.notEqual(p.decision?.outcome?.optionId,'permit-this');
  });
}
test('AT-agent-opencode-09 GIVEN an ACP host without loadSession WHEN asked to resume THEN refuse before sending the session ID',{timeout:5000},async()=>{
  const p=peer('opencode',{resume:true,noLoad:true});
  await assert.rejects(p.run());
  assert.ok(!p.writes.some(m=>m.method==='session/load'||m.method==='session/new'||m.method==='session/prompt'));
});

test('AT-agent-opencode-10 GIVEN multiple ACP choices WHEN explicitly choosing a persistent option THEN round trip its opaque ID and label',async()=>{
  for(const [optionId,kind,name] of [['permanent','allow_always','Always'],['block:tool-7','reject_always','Reject always']]) {
    const p=peer('opencode',{mode:'build',permission:'choice',answer:{optionId}});
    await p.run();
    assert.equal(p.approvals.length,1);
    assert.ok(p.approvals[0].options?.some(o=>o.optionId===optionId&&o.kind===kind&&o.name===name));
    assert.deepEqual(p.decision,{outcome:{outcome:'selected',optionId}});
  }
});

test('AT-agent-opencode-11 GIVEN a stale option ID WHEN resolving a permission request THEN never implicitly grant access',async()=>{
  const p=peer('opencode',{mode:'build',permission:'choice',answer:{optionId:'not-in-offer'}});
  await p.run().catch(()=>{});
  assert.equal(p.approvals.length,1);
  assert.ok(!p.decision||p.decision.outcome.outcome==='cancelled'||p.decision.outcome.optionId==='reject-this');
});

const elicitation={
  method:'mcpServer/elicitation/request',
  params:{turnId:null,serverName:'argo',mode:'form',environmentId:null,_meta:null,
    message:'Allow graph context lookup?',requestedSchema:{type:'object',properties:{}}},
};
function toolApproval(persist,kind='mcp_tool_call'){
  return {...elicitation,params:{...elicitation.params,_meta:{
    codex_approval_kind:kind,persist,tool_name:'queryNeo4jGraph',
  }}};
}

test('AT-agent-codex-17 GIVEN a tool offering session and always WHEN choosing a scope THEN return only that persistence scope in elicitation metadata',async()=>{
  const serverRequest=toolApproval(['session','always']);
  for(const optionId of ['session','always','accept','decline']) {
    const p=peer('codex',{permission:'choice',serverRequest,answer:{optionId}});
    await p.run();
    const options=p.approvals[0].options.map(o=>o.optionId);
    assert.ok(options.includes('session')&&options.includes('always'));
    assert.ok(JSON.stringify(p.approvals[0]).includes('queryNeo4jGraph'));
    assert.deepEqual(p.decision,optionId==='decline'
      ?{action:'decline',content:null,_meta:null}
      :{action:'accept',content:{},_meta:optionId==='accept'?null:{persist:optionId}});
  }
});

test('AT-agent-codex-18 GIVEN unsupported tool approval scopes WHEN an invalid answer is submitted THEN neither offer nor grant it',async()=>{
  for(const [serverRequest,optionId] of [
    [toolApproval(['session']),'always'],
    [toolApproval(['always']),'session'],
    [toolApproval(['session','forever']),'forever'],
    [toolApproval(['session'],'other'),'session'],
    [elicitation,'always'],
  ]) {
    const p=peer('codex',{permission:'choice',serverRequest,answer:{optionId}});
    await p.run();
    assert.ok(!p.approvals[0].options.some(o=>o.optionId===optionId));
    assert.deepEqual(p.decision,{action:'decline',content:null,_meta:null});
  }
});

const permissions={
  method:'item/permissions/requestApproval',
  params:{itemId:'tool',environmentId:null,startedAtMs:1,cwd:process.cwd(),reason:'Network for a check',
    permissions:{network:{enabled:true},fileSystem:null}},
};

test('AT-agent-codex-09 GIVEN an empty MCP confirmation form WHEN approved or rejected THEN answer with the actual elicitation protocol',async()=>{
  for(const permission of ['allow','deny']) {
    const p=peer('codex',{permission,serverRequest:elicitation});
    await p.run();
    assert.equal(p.approvals.length,1);
    const shown=JSON.stringify(p.approvals[0]);
    assert.ok(shown.includes('argo')&&shown.includes(elicitation.params.message));
    assert.deepEqual(p.decision,permission==='allow'
      ?{action:'accept',content:{},_meta:null}
      :{action:'decline',content:null,_meta:null});
  }
});

test('AT-agent-codex-10 GIVEN requested network capability WHEN responding THEN grant only that scope for the current turn or nothing',async()=>{
  for(const permission of ['allow','deny']) {
    const p=peer('codex',{mode:'build',permission,serverRequest:permissions});
    await p.run();
    assert.equal(p.approvals.length,1);
    assert.ok(JSON.stringify(p.approvals[0]).includes(permissions.params.reason));
    assert.equal(p.decision.scope,'turn');
    assert.deepEqual(p.decision.permissions,permission==='allow'?{network:{enabled:true}}:{});
  }
});

test('AT-agent-codex-11 GIVEN a structured MCP form WHEN providing a response THEN preserve typed content',async()=>{
  const content={includeNeighbors:false,maxDepth:2};
  const serverRequest={...elicitation,params:{...elicitation.params,requestedSchema:{
    type:'object',properties:{includeNeighbors:{type:'boolean'},maxDepth:{type:'integer'}},required:['maxDepth'],
  }}};
  const p=peer('codex',{permission:'choice',serverRequest,answer:{optionId:'accept',content}});
  await p.run();
  assert.equal(p.approvals.length,1);
  assert.deepEqual(p.decision,{action:'accept',content,_meta:null});
});

test('AT-agent-codex-12 GIVEN an MCP request with required fields WHEN user confirmation lacks them THEN reject without submitting empty values',async()=>{
  const serverRequest={...elicitation,params:{...elicitation.params,requestedSchema:{
    type:'object',properties:{view:{type:'string'}},required:['view'],
  }}};
  const p=peer('codex',{permission:'allow',serverRequest});
  await p.run();
  assert.deepEqual(p.decision,{action:'decline',content:null,_meta:null});
});

test('AT-agent-codex-13 GIVEN explicit session approval WHEN answering THEN retain session scope and only the requested capabilities',async()=>{
  const serverRequest={...permissions,params:{...permissions.params,
    permissions:{...permissions.params.permissions,unknownCapability:true}}};
  const p=peer('codex',{mode:'build',permission:'choice',serverRequest,answer:{optionId:'session'}});
  await p.run();
  assert.ok(p.approvals[0].options.some(o=>o.optionId==='session'));
  assert.deepEqual(p.decision.permissions,{network:{enabled:true}});
  assert.equal(p.decision.scope,'session');
});

test('AT-agent-codex-14 GIVEN a restricted command decision list WHEN a stale session approval is returned THEN refuse the unsupported decision',async()=>{
  const serverRequest={method:'item/commandExecution/requestApproval',params:{
    itemId:'command',command:'git status',cwd:process.cwd(),availableDecisions:['accept','decline'],
  }};
  const p=peer('codex',{permission:'choice',serverRequest,answer:{optionId:'acceptForSession'}});
  await p.run();
  assert.deepEqual(p.approvals[0].options.map(o=>o.optionId).sort(),['accept','decline']);
  assert.equal(p.decision.decision,'decline');
});

test('AT-agent-codex-15 GIVEN explicit session and deny choices WHEN resolving a command approval THEN forward only the selected decision',async()=>{
  for(const optionId of ['acceptForSession','decline','cancel']) {
    const p=peer('codex',{mode:'build',permission:'choice',answer:{optionId}});
    await p.run();
    assert.ok(p.approvals[0].options.some(o=>o.optionId===optionId));
    assert.equal(p.decision.decision,optionId);
  }
});

test('AT-agent-codex-16 GIVEN an unrecognized permission choice WHEN responding THEN grant no permissions or persistent scope',async()=>{
  const p=peer('codex',{mode:'build',permission:'choice',serverRequest:permissions,answer:{optionId:'unknown'}});
  await p.run();
  assert.deepEqual(p.decision.permissions,{});
  assert.equal(p.decision.scope,'turn');
});

function argoCommand(provider,invocation) {
  const {args,opts}=invocation;
  if(provider==='opencode') {
    const config=JSON.parse(opts.env.OPENCODE_CONFIG_CONTENT);
    assert.deepEqual(config.permission,JSON.parse(process.env.OPENCODE_CONFIG_CONTENT||'{}').permission);
    return config.mcp.argo.command;
  }
  const configValue=key=>{
    const prefix='mcp_servers.argo.'+key+'=';
    const i=args.findIndex(arg=>arg.startsWith(prefix));
    assert.ok(i>0,'missing Codex override '+key);
    assert.equal(args[i-1],'-c');
    return JSON.parse(args[i].slice(prefix.length));
  };
  return [configValue('command'),...configValue('args')];
}

const boundModel={workspaceRoot:process.cwd(),qeaPath:path.resolve('selected.qea'),database:'bound',revision:'a'.repeat(64)};

test('AT-agent-native-config GIVEN an inherited OpenCode configuration WHEN binding ARGO THEN preserve permissions, other MCP servers, plugins and model settings',async t=>{
  const previous=process.env.OPENCODE_CONFIG_CONTENT;
  t.after(()=>{
    if(previous===undefined) delete process.env.OPENCODE_CONFIG_CONTENT;
    else process.env.OPENCODE_CONFIG_CONTENT=previous;
  });
  const inherited={permission:{edit:'ask',bash:{'*':'deny'}},tools:{webfetch:false},plugin:['sample'],
    model:'example/host',mcp:{other:{type:'local',command:['utility']},argo:{command:['other-project'],environment:{ARGO_EA_QEA:'wrong'}}}};
  const source=JSON.stringify(inherited);
  process.env.OPENCODE_CONFIG_CONTENT=source;
  const p=peer('opencode',{architecture:boundModel});
  await p.run();
  const config=JSON.parse(p.invocation.opts.env.OPENCODE_CONFIG_CONTENT);
  assert.deepEqual(config,{...inherited,mcp:{...inherited.mcp,argo:{type:'local',command:argoCommand('opencode',p.invocation),enabled:true}}});
  assert.equal(process.env.OPENCODE_CONFIG_CONTENT,source);
  const unbound=peer('opencode');
  await unbound.run();
  assert.equal(unbound.invocation.opts.env.OPENCODE_CONFIG_CONTENT,source);
  process.env.OPENCODE_CONFIG_CONTENT='{"secret":"private-token",';
  const invalid=peer('opencode',{architecture:boundModel});
  await assert.rejects(invalid.run(),err=>/OPENCODE_CONFIG_CONTENT/.test(err.message)&&!err.message.includes('private-token'));
  assert.equal(invalid.invocation,undefined);
});

for(const provider of ['codex','opencode']) {
  test('AT-Studio-snapshot-'+provider+' GIVEN a Studio session WHEN launching MCP THEN pass its persistent ID',async()=>{
    const p=peer(provider,{architecture:{...boundModel,studioSessionId:'alpha'}});
    await p.run();
    const cmd=argoCommand(provider,p.invocation);
    assert.equal(cmd[cmd.indexOf('--studio-session')+1],'alpha');
  });

  test('AT-agent-write-'+provider+' GIVEN a bound project WHEN a write is requested THEN ask only inside the live turn and close the listener',async()=>{
    let bridge,before,during,closed=0;
    const endpoint='local-test-endpoint';
    const request={title:'Write proposal'};
    const p=peer(provider,{architecture:boundModel,permission:'allow',listen:async opts=>{
      bridge=opts;
      before=await bridge.approve(request);
      return {endpoint,close:async()=>{closed++;}};
    },onTurn:async()=>{during=await bridge.approve(request);bridge.emit({type:'tool',text:'write complete'});}});
    await p.run();
    assert.deepEqual(argoCommand(provider,p.invocation).slice(-3),['--live-consultation','--studio-approval',endpoint]);
    assert.equal(bridge.architecture,boundModel);
    assert.ok(bridge.signal instanceof AbortSignal);
    assert.equal(before,false);
    assert.equal(during,true);
    assert.equal(await bridge.approve(request),false);
    assert.deepEqual(p.approvals,[request]);
    assert.ok(p.events.some(e=>e.text==='write complete'));
    assert.equal(closed,1);
  });

  test('AT-agent-cleanup-'+provider+' GIVEN an interrupted turn WHEN aborting or crashing THEN dispose of the approval channel',async()=>{
    for(const flag of ['abort','crash']){
      let closed=0;
      const p=peer(provider,{architecture:boundModel,[flag]:true,listen:async()=>({endpoint:'local',close:()=>{closed++;}})});
      await assert.rejects(p.run());
      assert.equal(closed,1);
    }
  });

  test('AT-agent-binding-'+provider+' GIVEN concurrent projects WHEN starting or resuming in worktrees THEN MCP uses the original model and immutable revision',async()=>{
    const cases=['build','verify','ask','design','review','build','verify','design','review'].map((mode,i)=>{
      const workspaceRoot=path.resolve('workspace '+i+' 模型 & services');
      const architecture={workspaceRoot,qeaPath:path.join(workspaceRoot,'selected model '+i+'.qea'),
        database:'project-'+i,revision:(i?'b':'a').repeat(64)};
      const cwd=path.resolve('separate local worktrees','work '+i);
      const guard=i>=5?{refs:['{A}'],hash:'c'.repeat(64)}:null;
      return {mode,cwd,architecture,guard,p:peer(provider,{mode,cwd,architecture,guard,resume:mode==='build'})};
    });
    await Promise.all(cases.map(({p})=>p.run()));
    for(const {mode,cwd,architecture,guard,p} of cases) {
      assert.equal(p.invocation.opts.cwd,cwd);
      assert.ok(!p.invocation.opts.shell);
      if(provider==='codex'){
        const {params}=p.writes.find(w=>['thread/start','thread/resume'].includes(w.method));
        assert.ok(!('sandbox' in params)&&!('approvalPolicy' in params));
      }
      assert.deepEqual(argoCommand(provider,p.invocation),[
        process.execPath,path.resolve(__dirname,'../scripts/modeler-studio-mcp.js'),
        architecture.workspaceRoot,architecture.qeaPath,architecture.database,architecture.revision,...(mode==='ask'?['--live-consultation']:guard?['--scope',JSON.stringify(guard)]:[]),
      ]);
    }
  });
}

test('AT-agent-opencode-quota GIVEN a split stderr quota error WHEN ACP never finishes THEN stop quickly and hide sensitive output',{timeout:4000},async()=>{
  const p=peer('opencode',{stderr:['level=ERROR message="stream error" providerID=opencode modelID=big-pickle session.id=ses_1 small=false agent=build error.error="Free usage lim','it reached. secret-token"\n'],hang:true,idleMs:800});
  await assert.rejects(p.run(),e=>/额度/.test(e.message)&&/big-pickle/.test(e.message)&&!e.message.includes('secret-token'));
  assert.ok(p.child.killed);
  assert.ok(p.invocation.args.includes('--print-logs'));
});
test('AT-agent-opencode-idle GIVEN a silent ACP WHEN no progress arrives THEN release the session without replay',{timeout:4000},async()=>{
  const p=peer('opencode',{stderr:[],hang:true,idleMs:100});
  await assert.rejects(p.run(),/无响应/);
  assert.equal(p.writes.filter(m=>m.method==='session/prompt').length,1);
  assert.ok(p.child.killed);
});
test('AT-agent-opencode-title GIVEN a failed title generation WHEN main response succeeds THEN preserve the answer',async()=>{
  await peer('opencode',{stderr:['level=ERROR message="stream error" session.id=ses_1 small=true agent=title error.error="Free usage limit reached"\n']}).run();
});
test('AT-agent-mcp-family GIVEN a non-ARGO session-capable MCP request WHEN eligible THEN expose the normal tool scope only',async()=>{
  const serverRequest=toolApproval(['session']);
  serverRequest.params.serverName='docs';
  for(const sensitive of [false,true]){
    serverRequest.params._meta.codex_sensitive_action=sensitive;
    const p=peer('codex',{permission:'choice',serverRequest,answer:{optionId:'accept'}});
    await p.run();
    assert.equal(p.approvals[0].toolFamily,sensitive?undefined:'mcp');
    assert.equal(p.approvals[0].sessionTool,undefined);
  }
});

test('AT-agent-model-picker GIVEN Codex discovery WHEN listing THEN return model identifiers without starting a turn',async()=>{
  const p=peer('codex',{listModels:true});
  assert.deepEqual((await p.run()).models,['model-x','model-y']);
  assert.ok(!p.request);
});
test('AT-agent-model-apply GIVEN a chosen model WHEN submitting THEN use the selection before generating',async()=>{
  for(const provider of ['opencode','codex']) {
    const p=peer(provider,{model:'example/model-x',resume:true});
    await p.run();
    const choice=p.writes.find(m=>m.method===(provider==='opencode'?'session/set_model':'thread/resume'));
    assert.equal(choice.params.modelId||choice.params.model,'example/model-x');
    assert.ok(p.writes.indexOf(choice)<p.writes.indexOf(p.request));
  }
});
