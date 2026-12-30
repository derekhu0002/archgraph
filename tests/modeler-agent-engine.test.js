'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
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
    if (msg.method==='session/new') return ok({sessionId});
    if (msg.method==='session/load') {
      delta('历史消息');
      return ok({});
    }
    if (msg.method==='thread/start'||msg.method==='thread/resume') return ok({thread:{id:sessionId,turns:[]}});
    if (msg.method==='session/prompt'||msg.method==='turn/start') {
      request = msg;
      if (scenario.crash) return exit(11);
      if (scenario.rpcError) return send({id:msg.id,error:{code:-32603,message:'backend failed'}});
      if (!acp) ok({turn:{id:'turn',status:'inProgress',items:[]}});
      if (scenario.abort) {
        controller.abort();
        delta('late');
        return;
      }
      if (!scenario.permission) return complete();
      const askedSession = scenario.foreign ? 'other-session' : sessionId;
      return send(acp ? {
        id:7001,method:'session/request_permission',
        params:{sessionId:askedSession,toolCall:{toolCallId:'tool',title:'Read sample',kind:'read'},options:[
          {kind:'allow_always',optionId:'permanent',name:'Always'},
          {kind:'allow_once',optionId:'permit-this',name:'Allow'},
          {kind:'reject_once',optionId:'reject-this',name:'Deny'},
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
      provider,cwd:process.cwd(),model:'',prompt,signal:controller.signal,
      resumeId:scenario.resume ? sessionId : undefined,
      spawn:(file,args,opts)=>{invocation={file,args,opts}; return child;},
      emit:event=>events.push(event),
      approve:async req=>{approvals.push(req);return scenario.permission==='allow';},
    }),
  };
}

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
