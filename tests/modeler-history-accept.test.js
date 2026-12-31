'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { createInterface } = require('node:readline');
const { setTimeout: delay } = require('node:timers/promises');
const { createModelerService } = require('../scripts/modeler-service');
const { listen } = require('../scripts/modeler-write-approval');

// Replace only the external LLM. The proxy, approval channel and HTTP server are real.
async function withTools(turn, exercise) {
  const bridge = await listen(turn);
  const { workspaceRoot: root, qeaPath, database, revision, studioSessionId } = turn.architecture;
  const child = spawn(process.execPath, [
    path.resolve(__dirname, '../scripts/modeler-studio-mcp.js'), root, qeaPath, database, revision,
    '--studio-session', studioSessionId, '--live-consultation', '--studio-approval', bridge.endpoint,
  ], {
    cwd: root, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: root, USERPROFILE: root,
      APPDATA: root, LOCALAPPDATA: root, TMP: root, TEMP: root, TMPDIR: root },
  });
  const closed = once(child, 'close');
  const lines = createInterface({input: child.stdout})[Symbol.asyncIterator]();
  let id = 0;
  async function rpc(method, params) {
    child.stdin.write(JSON.stringify({jsonrpc:'2.0', id:++id, method, params}) + '\n');
    for (;;) {
      const line = await lines.next();
      assert.ok(!line.done, 'Studio MCP exited during ' + method);
      const reply = JSON.parse(line.value);
      if (reply.id !== id) continue;
      assert.ok(!reply.error, JSON.stringify(reply.error));
      return reply.result;
    }
  }
  const timeout = setTimeout(() => child.kill(), 20000);
  try {
    await rpc('initialize', {protocolVersion:'2024-11-05', capabilities:{}, clientInfo:{name:'history-test',version:'1'}});
    child.stdin.write(JSON.stringify({jsonrpc:'2.0', method:'notifications/initialized', params:{}}) + '\n');
    const {tools} = await rpc('tools/list', {});
    for (const name of ['studio_get_element_history','studio_get_session','studio_search_history'])
      assert.equal(tools.filter(tool => tool.name === name).length, 1, name);
    await exercise((name, args) => rpc('tools/call', {name, arguments:args}));
  } finally {
    child.stdin.end();
    await bridge.close();
    await closed;
    clearTimeout(timeout);
  }
}

test('AT-Studio-history-integration GIVEN two projects with the same GUID WHEN another Agent queries after restart THEN require consent, redact details and isolate projects', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-history-'));
  const qeaPath = path.join(root,'one.qea'), other = path.join(root,'two.qea');
  fs.copyFileSync(path.resolve(__dirname,'../argo/defaults/EA-model-template.qea'), qeaPath);
  const guid = '{' + randomUUID().toUpperCase() + '}';
  let service, origin, exercise, failure;
  t.after(async () => {
    await service?.stop();
    fs.rmSync(root,{recursive:true,force:true});
  });
  async function start() {
    service = createModelerService({workspaceRoot:root, qeaPath, settingsDir:root, environmentDir:root,
      host:'127.0.0.1', port:0, runEngine:async turn => {
        const sessionId = randomUUID();
        turn.onSession(sessionId);
        if (exercise) {
          try { await withTools(turn, exercise); }
          catch (error) { failure = error; throw error; }
        }
        return {sessionId,text:'讨论结论 延迟重试 api_key=samplePrivateValue123456789'};
      }});
    origin = 'http://127.0.0.1:' + (await service.start()).port;
  }
  async function post(body, project, route='studio', expected=200) {
    const headers = {origin,'content-type':'application/json','x-modeler-open':'1'};
    if (project) headers['x-modeler-project'] = project;
    const res = await fetch(origin+'/api/modeler/'+route,{method:'POST',headers,body:JSON.stringify(body)});
    const result = await res.json();
    assert.equal(res.status, expected, result.error);
    return result;
  }
  let approvals = 0;
  async function run(message, project, refs=[guid]) {
    const {id} = await post({action:'send',provider:exercise?'opencode':'codex',mode:'ask',refs,message},project);
    for (let i=0; i<1200; i++) {
      const session = await post({action:'get',id},project);
      if (failure) throw failure;
      if (session.status==='complete') return id;
      if (session.status==='approval') {
        const p=session.permission;
        assert.equal(p.studioHistory,true);
        const reply={action:'approve',id,permissionId:p.id,optionId:'approve-once'};
        if (!approvals) await post({...reply,allTools:true},project,'studio',400);
        await post({...reply,optionId:approvals++?'approve-once':'deny'},project);
      } else assert.equal(session.status,'running',session.messages.at(-1)?.text);
      await delay(20);
    }
    assert.fail('Studio did not complete the history inquiry');
  }
  await start();
  const model=await (await fetch(origin+'/api/modeler/model')).json();
  const packageGuid=model.packages.find(p=>!p.parentGuid).ea_guid;
  await post({mutations:[{type:'addElement',packageGuid,element:{ea_guid:guid,name:'Gateway',type:'Application Component'}}]},null,'mutations');
  await service.stop();
  fs.copyFileSync(qeaPath,other);
  await start();
  const b = await post({path:other},null,'projects/open');
  const first = await run('分析历史故障 MAIN_ONLY');
  const second = await run('分析历史故障 FOREIGN_ONLY',b.projectId);
  await service.stop();
  await start();
  exercise = async call => {
    const denied = await call('studio_get_session',{id:first});
    assert.equal(denied.isError,true);
    assert.doesNotMatch(JSON.stringify(denied),/MAIN_ONLY|延迟重试/);
    async function approved(name,args) {
      const reply=await call(name,args);
      assert.ok(!reply.isError,reply.content[0].text);
      assert.doesNotMatch(JSON.stringify(reply),/FOREIGN_ONLY|samplePrivateValue/);
      return JSON.parse(reply.content[0].text);
    }
    const summary=await approved('studio_get_element_history',{guid});
    assert.deepEqual(summary.sessions.map(s=>s.id),[first]);
    assert.doesNotMatch(JSON.stringify(summary),/延迟重试/);
    const detail=await approved('studio_get_session',{id:first});
    assert.match(JSON.stringify(detail.messages),/MAIN_ONLY/);
    assert.match(JSON.stringify(detail.messages),/延迟重试/);
    const matches=await approved('studio_search_history',{query:'历史故障'});
    assert.deepEqual(matches.sessions.map(s=>s.id),[first]);
    const foreign=await call('studio_get_session',{id:second});
    assert.equal(foreign.isError,true);
    assert.doesNotMatch(JSON.stringify(foreign),/FOREIGN_ONLY/);
    const override=await call('studio_search_history',{query:'历史故障',projectId:b.projectId});
    assert.equal(override.isError,true);
  };
  await run('请复核',null,[]);
  assert.ok(approvals>=4,'Expected a fresh prompt for each disclosure');
});
