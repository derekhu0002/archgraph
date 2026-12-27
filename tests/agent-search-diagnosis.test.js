'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const diag = require('../argo/skills/agent-search-diagnosis/scripts/agentSearchDiagnose.js');

function tmpWs() { return fs.mkdtempSync(path.join(os.tmpdir(), 'diag-test-')); }
function ndjson(events) { return events.map(e => JSON.stringify(e)).join('\n') + '\n'; }

const SESSION = ndjson([
  { type: 'step_start', timestamp: 1000 },
  { type: 'message.part', timestamp: 1100, part: { type: 'tool', tool: 'argo_getSystemArchitecture', state: { status: 'completed', time: { start: 1100, end: 2500 }, input: { query: { intent: '项目愿景' } }, output: 'found overseer-vision-001' } } },
  { type: 'message.part', timestamp: 2600, part: { type: 'tool', tool: 'grep', state: { status: 'completed', time: { start: 2600, end: 2700 }, input: { pattern: 'vision' }, output: '' } } },
  { type: 'message.part', timestamp: 2800, part: { type: 'tool', tool: 'grep', state: { status: 'completed', time: { start: 2800, end: 2900 }, input: { pattern: 'vision' }, output: '' } } },
  { type: 'message.part', timestamp: 3000, part: { type: 'tool', tool: 'read', state: { status: 'error', error: 'EACCES', time: { start: 3000, end: 3100 }, input: { filePath: 'design/KG/SystemArchitecture.json' }, output: '' } } },
  { type: 'step_finish', timestamp: 5000, part: { finish: { tokens: { input: 6470, output: 20, reasoning: 5 }, cost: 0.01 } } },
]);

// External-view acceptance tests for the agent-search-diagnosis skill + script:
// it turns one session into a self-contained diagnostic bundle (summary +
// metrics + raw evidence) at the fixed temp2.2 bundle path.

test('AT-agent-search-diagnosis-01: diagnose surfaces over-search signals + timing split', () => {
  const m = diag.diagnose(diag.parseSession(SESSION), { wallMs: 4000, workspace: 'ws', sessionId: 's1' });
  assert.equal(m.overview.toolCalls, 4);
  assert.equal(m.overview.roundTrips, 1, 'graph→repo is one backend round-trip');
  assert.equal(m.overview.mcpMs, 1400, 'MCP (graph) tool time is separated');
  assert.equal(m.overview.repoToolMs, 300);
  assert.equal(m.overview.modelMs, 4000 - 1700, 'model time = wall - tool time');
  assert.ok(m.overSearch.duplicateCalls.length >= 1, 'the repeated grep is flagged');
  assert.ok(m.overSearch.emptyOrError >= 3, 'empty results + error are counted');
  assert.ok(m.overSearch.noProgressStreak >= 3);
  assert.ok(Array.isArray(m.hints) && m.hints.length >= 1);
});

test('AT-agent-search-diagnosis-07: a failed+empty call counts once in emptyOrError (no double count)', () => {
  // GIVEN the fixture: 2 empty greps + 1 error(read, empty)
  // WHEN diagnosed
  // THEN emptyOrError is the DISTINCT unproductive count (3), not toolErrors+emptyResults (4)
  const m = diag.diagnose(diag.parseSession(SESSION), { wallMs: 4000, workspace: 'ws', sessionId: 's1' });
  assert.equal(m.overview.toolErrors, 1);
  assert.equal(m.overview.emptyResults, 3);
  assert.equal(m.overSearch.emptyOrError, 3, 'failed-and-empty must not be counted twice');
});

test('AT-agent-search-diagnosis-02: writeBundle emits the fixed temp2.2 bundle', () => {
  const ws = tmpWs();
  try {
    const file = path.join(ws, 's1.ndjson');
    fs.writeFileSync(file, SESSION);
    fs.mkdirSync(path.join(ws, '.argo', 'temp'), { recursive: true });
    fs.writeFileSync(path.join(ws, '.argo', 'temp', 'agent-cost-log.ndjson'), JSON.stringify({ source: 'host', sessionID: 's1', tool: 'grep' }) + '\n');
    const { outDir, manifest } = diag.writeBundle({ session: file, workspace: ws, sessionId: 's1' });
    assert.equal(outDir, path.join(ws, '.argo', 'temp', 'diagnosis', 's1'));
    for (const f of ['diagnosis.md', 'metrics.json', 'session.ndjson', 'cost-log.slice.ndjson', 'manifest.json']) {
      assert.ok(fs.existsSync(path.join(outDir, f)), `${f} must exist in the bundle`);
    }
    assert.equal(manifest.bundleVersion, 'temp2.2');
    assert.ok(manifest.files.length === 4, 'manifest lists the four data files');
    assert.match(fs.readFileSync(path.join(outDir, 'diagnosis.md'), 'utf8'), /过度搜索信号/);
  } finally { fs.rmSync(ws, { recursive: true, force: true }); }
});

test('AT-agent-search-diagnosis-03: cost-log slice is filtered to the session', () => {
  const text = [JSON.stringify({ sessionID: 'a' }), JSON.stringify({ sessionID: 'b' }), JSON.stringify({ sessionID: 'a' })].join('\n');
  const slice = diag.sliceCostLog(text, 'a');
  assert.equal(slice.trim().split('\n').length, 2);
  assert.ok(!slice.includes('"sessionID":"b"'));
});

test('AT-agent-search-diagnosis-05: accepts the opencode export JSON form ({info, messages})', () => {
  const exp = {
    info: { id: 'ses_x' },
    messages: [
      { info: { role: 'assistant', tokens: { input: 100, output: 10, reasoning: 0 }, time: { completed: 2000 } },
        parts: [
          { type: 'step-start' },
          { type: 'tool', tool: 'argo_queryNeo4jGraph', state: { status: 'completed', time: { start: 1000, end: 1500 }, input: { cypher: 'MATCH (n) RETURN n' }, output: 'row' } },
        ] },
    ],
  };
  const text = JSON.stringify(exp);
  assert.equal(diag.isExportJson(text), true);
  const s = diag.parseSession(diag.exportToNdjson(text));
  assert.equal(s.toolCalls.length, 1);
  assert.equal(s.toolCalls[0].tool, 'argo_queryNeo4jGraph');
  assert.equal(s.toolCalls[0].durationMs, 500);
  assert.equal(s.steps, 1);
  assert.equal(s.tokensIn, 100);
});

test('AT-agent-search-diagnosis-06: human wait is separated from agent/tool time; context blowups are flagged', () => {
  const s = ndjson([
    { type: 'step_start', timestamp: 1000 },
    { type: 'message.part', timestamp: 1100, part: { type: 'tool', tool: 'question', state: { status: 'completed', time: { start: 1100, end: 5000 }, input: { questions: [] }, output: 'answered' } } },
    { type: 'message.part', timestamp: 5100, part: { type: 'tool', tool: 'grep', state: { status: 'completed', time: { start: 5100, end: 5200 }, input: { pattern: 'x' }, output: 'y' } } },
    { type: 'step_finish', timestamp: 6000, part: { finish: { tokens: { input: 50, output: 5 }, cost: 0 } } },
  ]);
  const m = diag.diagnose(diag.parseSession(s), { wallMs: 6000 });
  assert.equal(m.overview.humanWaitMs, 3900, 'question time is human wait, not tool work');
  assert.equal(m.overview.toolMs, 100, 'agent tool time excludes human wait');
  assert.equal(m.overview.modelMs, 6000 - 100 - 3900, 'model time excludes both human wait and tool time');
  // the question tool must not be counted into the repo/graph backends
  assert.equal(m.byBackend.other.calls, 0, 'human-wait tool must not inflate a backend');

  const big = diag.diagnose({ toolCalls: [], usages: [{ input: 150000, output: 1, reasoning: 0, cacheRead: 0, cacheWrite: 0 }], steps: 1, cost: 0, wallMs: 1000, tokensIn: 150000, tokensOut: 1, tokensReasoning: 0, tokens: 150001 }, { wallMs: 1000 });
  assert.equal(big.overview.contextBlowup.count, 1);
  assert.equal(big.overview.contextBlowup.max, 150000);
});

test('AT-agent-search-diagnosis-08: feedback builder turns a bundle into a concise, privacy-safe Paperclip issue', () => {
  const ws = tmpWs();
  try {
    const bundle = path.join(ws, '.argo', 'temp', 'diagnosis', 's1');
    fs.mkdirSync(bundle, { recursive: true });
    fs.writeFileSync(path.join(bundle, 'metrics.json'), JSON.stringify({
      bundleVersion: 'temp2.2', schemaVersion: 1, workspace: ws, sessionId: 's1',
      overview: { steps: 4, toolCalls: 7, roundTrips: 2, tokens: 9000, mcpMs: 1400, repoToolMs: 300, modelMs: 2300, humanWaitMs: 0, toolErrors: 1, emptyResults: 3 },
      overSearch: { duplicateCalls: [{ tool: 'grep', count: 2 }], repeatedReads: [], emptyOrError: 3, noProgressStreak: 3 },
    }));
    fs.writeFileSync(path.join(bundle, 'diagnosis.md'), '# Agent 搜索诊断报告\n\n## 概览\n\n## Agent 复核解读\n\n根因：重复 grep 且未先查图（review-xyz）。\n');
    fs.writeFileSync(path.join(bundle, 'manifest.json'), JSON.stringify({ bundleVersion: 'temp2.2', schemaVersion: 1, workspace: ws, sessionId: 's1', files: [{ path: 'diagnosis.md', bytes: 10 }] }));
    fs.writeFileSync(path.join(bundle, 'session.ndjson'), '{"secret":"SECRET_RAW_SESSION_TOKEN"}\n');

    const fb = require('../argo/skills/agent-search-diagnosis/scripts/agentFeedbackSubmit.js');
    const built = fb.buildFeedback({ bundle, symptom: '检索轮次过多' });
    assert.ok(built.title.startsWith('[argo-feedback]'), 'title carries the feedback marker');
    assert.match(built.title, /检索轮次过多/);
    assert.match(built.body, /argo-feedback:v1/, 'body carries the machine marker');
    assert.match(built.body, /Agent 复核解读/);
    assert.match(built.body, /review-xyz/, 'agent review section is carried');
    assert.match(built.body, /roundTrips|图↔仓往返|往返/);
    assert.ok(!built.body.includes('SECRET_RAW_SESSION_TOKEN'), 'raw session content must never be inlined');
  } finally { fs.rmSync(ws, { recursive: true, force: true }); }
});

test('AT-agent-search-diagnosis-09: --submit files the feedback issue to a maintainer resolved via the Paperclip API', async () => {
  const http = require('node:http');
  const ws = tmpWs();
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      let parsed = null; try { parsed = JSON.parse(body); } catch { /* ignore */ }
      requests.push({ method: req.method, url: req.url, body: parsed, headers: req.headers });
      res.setHeader('content-type', 'application/json');
      if (req.method === 'GET' && /\/agents$/.test(req.url)) {
        res.end(JSON.stringify([{ id: 'agent-1', name: '项目经理 · archgraph' }]));
      } else if (req.method === 'GET' && /\/projects$/.test(req.url)) {
        res.end(JSON.stringify([{ id: 'proj-1', name: 'archgraph' }]));
      } else if (req.method === 'POST' && /\/issues$/.test(req.url)) {
        res.statusCode = 201;
        res.end(JSON.stringify({ id: 'issue-1', identifier: 'ARG-99', title: parsed.title, status: 'todo' }));
      } else { res.statusCode = 404; res.end('{}'); }
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const bundle = path.join(ws, 'bundle');
    fs.mkdirSync(bundle, { recursive: true });
    fs.writeFileSync(path.join(bundle, 'metrics.json'), JSON.stringify({ bundleVersion: 'temp2.2', schemaVersion: 1, workspace: ws, sessionId: 's2', overview: { steps: 2, toolCalls: 3, roundTrips: 1, tokens: 100 }, overSearch: { duplicateCalls: [], repeatedReads: [], emptyOrError: 0, noProgressStreak: 0 } }));
    fs.writeFileSync(path.join(bundle, 'diagnosis.md'), '# Agent 搜索诊断报告\n## Agent 复核解读\n\n根因=重复调用。\n');
    fs.writeFileSync(path.join(bundle, 'manifest.json'), JSON.stringify({ bundleVersion: 'temp2.2', schemaVersion: 1, workspace: ws, sessionId: 's2', files: [] }));

    const fb = require('../argo/skills/agent-search-diagnosis/scripts/agentFeedbackSubmit.js');
    const out = await fb.submitFeedback({
      bundle, symptom: '图↔仓往返过多',
      apiUrl: `http://127.0.0.1:${server.address().port}`, token: 'tkn', companyId: 'co-1',
      maintainerName: '项目经理 · archgraph', projectName: 'archgraph',
    });
    assert.equal(out.identifier, 'ARG-99');
    const post = requests.find((r) => r.method === 'POST');
    assert.ok(post, 'must POST the issue');
    assert.equal(post.url, '/api/companies/co-1/issues');
    assert.equal(post.headers.authorization, 'Bearer tkn');
    assert.equal(post.body.assigneeAgentId, 'agent-1');
    assert.equal(post.body.projectId, 'proj-1');
    assert.ok(post.body.title.startsWith('[argo-feedback]'));
    assert.match(post.body.description, /argo-feedback:v1/);
    assert.ok(typeof post.body.idempotencyKey === 'string' && post.body.idempotencyKey.length > 0);
    assert.ok(requests.some((r) => r.method === 'GET' && /\/agents$/.test(r.url)), 'resolves maintainer by name');
    assert.ok(requests.some((r) => r.method === 'GET' && /\/projects$/.test(r.url)), 'resolves project by name');
  } finally {
    server.close();
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('AT-agent-search-diagnosis-10: without a Paperclip target the helper prints a handoff template instead of guessing', () => {
  const ws = tmpWs();
  try {
    const bundle = path.join(ws, 'bundle');
    fs.mkdirSync(bundle, { recursive: true });
    fs.writeFileSync(path.join(bundle, 'metrics.json'), JSON.stringify({ bundleVersion: 'temp2.2', schemaVersion: 1, workspace: ws, sessionId: 's3', overview: { steps: 1, toolCalls: 1, roundTrips: 0, tokens: 10 }, overSearch: { duplicateCalls: [], repeatedReads: [], emptyOrError: 0, noProgressStreak: 0 } }));
    fs.writeFileSync(path.join(bundle, 'diagnosis.md'), '# Agent 搜索诊断报告\n');
    fs.writeFileSync(path.join(bundle, 'manifest.json'), JSON.stringify({ bundleVersion: 'temp2.2', schemaVersion: 1, workspace: ws, sessionId: 's3', files: [] }));
    const fb = require('../argo/skills/agent-search-diagnosis/scripts/agentFeedbackSubmit.js');
    const built = fb.buildFeedback({ bundle, symptom: '检索慢' });
    assert.equal(built.submitted, undefined, 'buildFeedback never performs network writes');
    assert.match(built.body, /反馈模板|未指定维护者|人工|转交|提交/);
    assert.ok(fb.resolveTarget({ env: {} }).missing.includes('apiUrl'), 'missing Paperclip target is reported, not invented');
  } finally { fs.rmSync(ws, { recursive: true, force: true }); }
});

test('AT-agent-search-diagnosis-04: the skill + script ship with the framework and deploy to OpenCode only', () => {
  assert.ok(fs.existsSync(path.join(ROOT, 'argo', 'skills', 'agent-search-diagnosis', 'SKILL.md')), 'skill must exist');
  assert.ok(fs.existsSync(path.join(ROOT, 'argo', 'skills', 'agent-search-diagnosis', 'scripts', 'agentSearchDiagnose.js')), 'script must exist');
  const skill = fs.readFileSync(path.join(ROOT, 'argo', 'skills', 'agent-search-diagnosis', 'SKILL.md'), 'utf8');
  assert.match(skill, /name: agent-search-diagnosis/);
  assert.match(skill, /agentSearchDiagnose\.js/, 'skill must invoke the diagnose script');
  assert.match(skill, /diagnosis\//, 'skill must document the bundle dir');
  assert.ok(fs.existsSync(path.join(ROOT, 'argo', 'skills', 'agent-search-diagnosis', 'scripts', 'agentFeedbackSubmit.js')), 'feedback submit script must exist');
  assert.match(skill, /agentFeedbackSubmit\.js/, 'skill must document the feedback submit script');
  assert.match(skill, /\[argo-feedback\]/, 'skill must document the feedback issue marker');
  // Boundary: skill-specific scripts live under the skill, never in global script dirs.
  assert.ok(!fs.existsSync(path.join(ROOT, 'argo', 'scripts', 'agentSearchDiagnose.js')), 'diagnose script must not live in argo/scripts');
  assert.ok(!fs.existsSync(path.join(ROOT, 'scripts', 'agentSearchDiagnose.js')), 'diagnose script must not live in scripts/');
  assert.ok(!fs.existsSync(path.join(ROOT, 'scripts', 'agentFeedbackSubmit.js')), 'feedback script must not live in scripts/');
  const skillScripts = fs.readdirSync(path.join(ROOT, 'argo', 'skills', 'agent-search-diagnosis', 'scripts')).sort();
  assert.deepEqual(skillScripts, ['agentFeedbackSubmit.js', 'agentSearchDiagnose.js'], 'all skill scripts stay colocated under the skill');
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.ok(pkg.files.includes('argo/skills/agent-search-diagnosis'), 'npm package must ship the skill');
  const installer = fs.readFileSync(path.join(ROOT, 'install-argo.ps1'), 'utf8');
  // The skill assumes `opencode` session export, so it deploys to OpenCode only.
  assert.match(installer, /\$OpenCodeSkillsRoot 'agent-search-diagnosis'/, 'installer must deploy the skill to OpenCode');
  assert.doesNotMatch(installer, /\$SkillsRoot 'agent-search-diagnosis'/, 'Copilot must not get the OpenCode-only diagnosis skill');
  assert.doesNotMatch(installer, /\$CursorSkillsRoot 'agent-search-diagnosis'/, 'Cursor must not get the OpenCode-only diagnosis skill');
  assert.doesNotMatch(installer, /\$OpenClawHome[^\r\n]*agent-search-diagnosis/, 'OpenClaw must not get the OpenCode-only diagnosis skill');
  assert.doesNotMatch(installer, /\$DshHome[^\r\n]*agent-search-diagnosis/, 'DSH must not get the OpenCode-only diagnosis skill');
  // Doubao and Codex copy their skill list through Copy-DoubaoSkills; none of
  // those calls may pick up the OpenCode-only diagnosis skill. (The OpenCode
  // system managed config legitimately deploys it, so a blanket "@(...)" scan
  // would be wrong.)
  const sharedSkillDeploys = installer.split(/\r?\n/).filter((line) => /Copy-DoubaoSkills/.test(line));
  assert.ok(sharedSkillDeploys.length > 0, 'installer must declare the shared Doubao/Codex skill deploys');
  for (const line of sharedSkillDeploys) {
    assert.doesNotMatch(line, /agent-search-diagnosis/, 'Doubao/Codex skill lists must not include the OpenCode-only diagnosis skill');
  }
});
