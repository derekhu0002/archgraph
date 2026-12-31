'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { DatabaseSync } = require('node:sqlite');
const { chromium } = require('playwright');
const { createModelerService } = require('../scripts/modeler-service');
const { loadModelerSchema } = require('../scripts/modeler-qea');

// Stub the external engine only. Exercise the real browser, local HTTP service,
// project selection, persistent conversation store and disposable EA database.
async function studio(t, runEngine, { git = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'modeler-studio-ui-'));
  const root = path.join(dir, 'workspace');
  fs.mkdirSync(root);
  let browser, service;
  t.after(async () => {
    await browser?.close();
    await service?.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  if (git) {
    fs.mkdirSync(path.join(root, '.argo'));
    fs.writeFileSync(path.join(root, '.argo', '.env'), 'ARGO_NEO4J_DATABASE=studio-acceptance-db\n');
    const gitCommand = (...args) => execFileSync('git', args, { cwd: root, windowsHide: true });
    gitCommand('init', '-q');
    gitCommand('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
      '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-qm', 'Fixture');
  }
  const file = path.join(root, 'studio.qea');
  fs.copyFileSync(path.join(__dirname, '..', 'argo', 'defaults', 'EA-model-template.qea'), file);
  service = createModelerService({
    workspaceRoot: root, qeaPath: file, settingsDir: dir, environmentDir: dir,
    host: '127.0.0.1', port: 0, context: loadModelerSchema(root), runEngine,
  });
  const { port } = await service.start();
  const base = 'http://127.0.0.1:' + port;
  browser = await chromium.launch({
    headless: true,
    ...(fs.existsSync(chromium.executablePath()) ? { executablePath: chromium.executablePath() } :
      process.platform === 'win32' ? { channel: 'chrome' } : {}),
  });
  const page = await browser.newPage({ viewport: { width: 1600, height: 960 } });
  page.setDefaultTimeout(12000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  t.after(() => assert.deepEqual(errors, []));
  const model = await (await page.request.get(base + '/api/modeler/model')).json();
  const packageGuid = model.packages.find(p => !p.parentGuid).ea_guid;
  const [diagramGuid, guid] = [1, 2].map(() => '{' + randomUUID().toUpperCase() + '}');
  const response = await page.request.post(base + '/api/modeler/mutations', { data: { mutations: [
    { type: 'addDiagram', packageGuid, diagram: { ea_guid: diagramGuid, name: 'Orders' } },
    { type: 'addElement', packageGuid, diagramGuid, element: {
      ea_guid: guid, name: 'OrderGateway', type: 'Application Component',
    }, geometry: { left: 100, top: -100, right: 300, bottom: -200 } },
  ] } });
  assert.equal(response.status(), 200, await response.text());
  const open = async () => {
    await page.goto(base);
    await page.waitForSelector('#loading-overlay', { state: 'hidden' });
    await page.locator('[data-modeler-guid="' + guid + '"]').first().click();
    if (!await page.isVisible('#studio-input')) await page.click('#studio-toggle');
    await page.waitForSelector('#studio-input');
  };
  const send = async (mode, input) => {
    if (await page.inputValue('#studio-mode') !== mode) await page.selectOption('#studio-mode', mode);
    await page.fill('#studio-input', input);
    await page.click('#studio-send');
  };
  const waitText = (selector, text) => page.waitForFunction(({ selector, text }) =>
    document.querySelector(selector)?.textContent.includes(text), { selector, text });
  const snapshot = () => {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      return {
        name: db.prepare('SELECT Name FROM t_object WHERE ea_guid=?').get(guid).Name,
        count: db.prepare('SELECT count(*) AS n FROM ag_audit_events').get().n,
      };
    } finally { db.close(); }
  };
  await open();
  return { page, open, send, waitText, guid, snapshot, root, file, base };
}

async function setMore(page, expanded = true) {
  const more = page.locator('#studio-more');
  if (await more.evaluate(n => n.open) !== expanded) await more.locator(':scope > summary').click();
  assert.equal(await more.evaluate(n => n.open), expanded);
}

function renameProposal(guid, emit) {
  const text = ['```json', JSON.stringify({ mutations: [
    { type: 'updateElement', guid, patch: { name: 'ReviewedGateway' } },
  ] }), '```'].join('\n');
  emit({ type: 'text', text });
  return { sessionId: 'proposal', text };
}

test('AT-studio-chat GIVEN a selected element WHEN asking twice THEN send the model context, continue one engine session and retain the transcript after reload', async t => {
  const calls = [];
  const { page, open, send, waitText, guid, root } = await studio(t, async args => {
    calls.push(args);
    const text = 'Fixture answer #' + calls.length;
    args.emit({ type: 'text', text });
    return { sessionId: 'engine-session-' + (args.resumeId ? 2 : 1), text };
  });
  await send('ask', 'Explain this interface');
  await waitText('#studio-log', 'Fixture answer #1');
  assert.ok(calls[0].prompt.includes('OrderGateway'));
  assert.ok(calls[0].prompt.includes(guid));
  assert.equal(path.resolve(calls[0].cwd), root);
  await send('ask', 'Give one concrete example');
  await waitText('#studio-log', 'Fixture answer #2');
  assert.equal(calls[1].resumeId, 'engine-session-1');
  await open();
  await waitText('#studio-sessions', 'Explain');
  await waitText('#studio-log', 'Fixture answer #2');
  assert.match(await page.textContent('#studio-log'), /Fixture answer #1/);
  assert.equal(calls.length, 2);
  await page.click('#studio-new');
  await send('ask', 'Independent thread');
  await waitText('#studio-log', 'Fixture answer #3');
  assert.ok(!calls[2].resumeId);
  assert.doesNotMatch(await page.textContent('#studio-log'), /Fixture answer #1/);
});

test('AT-studio-lineage GIVEN two named Agents on one element WHEN revisiting its history THEN list both conversations with the right engines and session identifiers', async t => {
  const { page, open, send, waitText } = await studio(t, async ({ provider, emit }) => {
    const text = 'Completed by ' + provider;
    emit({ type: 'text', text });
    return { sessionId: 'engine-' + provider, text };
  });
  const sessions = [];
  for (const [provider, agent, message] of [
    ['codex', 'Gateway Planner', 'Explore order boundaries'],
    ['opencode', 'Contract Auditor', 'Check API contract'],
  ]) {
    await page.click('#studio-new');
    await page.selectOption('#studio-provider', provider);
    await setMore(page);
    await page.fill('#studio-agent', agent);
    const response = page.waitForResponse(r => r.url().endsWith('/api/modeler/studio') && r.request().postDataJSON()?.action === 'send');
    await send('ask', message);
    const session = await (await response).json();
    await waitText('#studio-log', 'Completed by ' + provider);
    sessions.push({ provider, agent, message, id: session.id });
  }
  await open();
  await setMore(page);
  await page.click('#studio-lineage');
  const dialog = page.locator('#studio-dialog');
  await waitText('#studio-dialog', 'Contract Auditor');
  const history = await dialog.innerText();
  assert.equal(new Set(sessions.map(s => s.id)).size, 2);
  for (const { provider, agent, message, id } of sessions) {
    assert.ok(history.includes(agent), history);
    assert.ok(history.toLowerCase().includes(provider), history);
    assert.ok(history.includes('engine-' + provider), history);
    assert.ok(history.includes(message), history);
    assert.ok(history.includes(id), history);
  }
});

test('AT-studio-mcp-form GIVEN a closed assistant WHEN Codex requests MCP input THEN notify, reopen and return validated typed fields', async t => {
  let decision, release;
  const ready = new Promise(resolve => { release = resolve; });
  const schema = { type: 'object', required: ['project', 'priority'], properties: {
    project: { type: 'string', title: '项目名' },
    priority: { type: 'integer', title: '优先级', minimum: 1, maximum: 5 },
    publish: { type: 'boolean', title: '发布' },
    scope: { type: 'string', title: '范围', oneOf: [{ const: 'draft', title: '草稿' }, { const: 'final', title: '正式' }] },
    mode: { type: 'string', title: '模式', enum: ['read', 'write'] },
  } };
  const options = [{ optionId: 'decline', name: '拒绝' }, { optionId: 'cancel', name: '取消' }, { optionId: 'accept', name: '本次同意' }];
  const { page, send, waitText } = await studio(t, async ({ approve, emit }) => {
    await ready;
    decision = await approve({ title: 'MCP · demo', detail: 'Choose settings', schema, options });
    const text = 'Form submitted';
    emit({ type: 'text', text });
    return { sessionId: 'engine-form', text };
  });
  await send('ask', 'Request MCP settings');
  await waitText('#studio-status', '执行中');
  await page.click('#studio-close');
  release();
  await waitText('#studio-toggle', '等待授权 (1)');
  assert.ok(await page.locator('#studio-close').isHidden());
  assert.equal(decision, undefined);
  await page.click('#studio-toggle');
  const panel = page.locator('#studio-approval');
  await panel.waitFor();
  for (const { name } of options) assert.ok(await panel.getByRole('button', { name, exact: true }).isVisible());
  const accept = panel.getByRole('button', { name: '本次同意' });
  await accept.click();
  assert.equal(await panel.getByLabel('项目名').evaluate(n => n.checkValidity()), false);
  await panel.getByLabel('项目名').fill('Demo');
  await panel.getByLabel('优先级').fill('6');
  await accept.click();
  assert.equal(await panel.getByLabel('优先级').evaluate(n => n.checkValidity()), false);
  assert.equal(decision, undefined);
  await panel.getByLabel('优先级').fill('4');
  await panel.getByLabel('发布').check();
  await panel.getByLabel('范围').selectOption({ label: '正式' });
  await panel.getByLabel('模式').selectOption({ label: 'write' });
  await accept.click();
  await waitText('#studio-log', 'Form submitted');
  assert.deepEqual(decision, { optionId: 'accept', content: { project: 'Demo', priority: 4, publish: true, scope: 'final', mode: 'write' } });
});

test('AT-studio-more GIVEN a compact assistant WHEN collapsing extra controls THEN reclaim chat space and allow session-scoped MCP permission', async t => {
  let decision;
  const options = [
    { optionId: 'decline', name: '拒绝' },
    { optionId: 'accept', name: '本次同意' },
    { optionId: 'session', name: '本次会话同意' },
    { optionId: 'always', name: '一直同意', kind: 'allow_always' },
  ];
  const { page, send, waitText } = await studio(t, async ({ approve, emit }) => {
    decision = await approve({ title: 'MCP · demo', detail: 'Read project', options });
    const text = 'Permission received';
    emit({ type: 'text', text });
    return { sessionId: 'engine-more', text };
  });
  const details = page.locator('#studio-more');
  assert.equal(await details.evaluate(n => n.open), false);
  for (const id of ['mode', 'provider', 'new']) assert.ok(await page.isVisible('#studio-' + id), id);
  await setMore(page);
  for (const id of ['agent', 'overlay', 'lineage', 'binding']) {
    await details.locator('#studio-' + id).waitFor({ state: 'visible' });
  }
  const logHeight = () => page.locator('#studio-log').evaluate(n => n.clientHeight);
  const expanded = await logHeight();
  await setMore(page, false);
  assert.ok(await logHeight() > expanded, 'Closing extra controls must increase chat height');
  await send('ask', 'Request project read access');
  const panel = page.locator('#studio-approval');
  await panel.waitFor();
  for (const { name } of options) assert.ok(await panel.getByRole('button', { name, exact: true }).isVisible(), name);
  assert.equal(decision, undefined);
  await panel.getByRole('button', { name: '本次会话同意', exact: true }).click();
  await waitText('#studio-log', 'Permission received');
  assert.deepEqual(decision, { optionId: 'session' });
});

test('AT-studio-model-picker GIVEN several OpenCode providers WHEN filtering and switching models THEN send both chosen IDs in one conversation', async t => {
  const listings = [], calls = [];
  const { page, send, waitText } = await studio(t, async ({ listModels, provider, model, onSession, emit }) => {
    if (listModels) {
      listings.push(provider);
      return { models: ['demo/model-a', 'demo/model-b', 'other/model-c'] };
    }
    calls.push({ provider, model });
    const sessionId = 'opencode-choice-' + calls.length;
    onSession(sessionId, model);
    const text = 'Model reply ' + calls.length;
    emit({ type: 'text', text });
    return { sessionId, text };
  });
  await page.selectOption('#studio-provider', 'opencode');
  await page.click('#studio-pick-model');
  const choice = name => page.locator('#studio-dialog button').filter({ hasText: name });
  await choice('other/model-c').waitFor();
  assert.ok(listings.includes('opencode'));
  await page.selectOption('#studio-model-provider', 'demo');
  await choice('other/model-c').waitFor({ state: 'hidden' });
  await choice('demo/model-a').waitFor();
  await page.fill('#studio-model-search', 'model-b');
  await choice('demo/model-a').waitFor({ state: 'hidden' });
  await choice('demo/model-b').click();
  await send('ask', 'Start with B');
  await waitText('#studio-log', 'Model reply 1');
  await page.click('#studio-pick-model');
  await page.fill('#studio-model-search', 'model-a');
  await choice('demo/model-a').click();
  await send('ask', 'Continue with A');
  await waitText('#studio-log', 'Model reply 2');
  assert.match(await page.innerText('#studio-log'), /Model reply 1/);
  assert.deepEqual(calls, [
    { provider: 'opencode', model: 'demo/model-b' },
    { provider: 'opencode', model: 'demo/model-a' },
  ]);
});

test('AT-studio-allow-tools GIVEN OpenCode ACP read and search WHEN enabling session approvals THEN resume with the current one-time option ID and expose revocation', async t => {
  const decisions = [], providers = [];
  const { page, send, waitText } = await studio(t, async ({ provider, onSession, approve, emit }) => {
    providers.push(provider);
    const sessionId = 'opencode-acp';
    onSession(sessionId, 'test-model');
    for (const [toolKind, optionId] of [['read', 'once1'], ['search', 'once2']]) {
      decisions.push(await approve({
        title: 'Inspect', toolFamily: 'acp', toolKind,
        options: [
          { optionId, kind: 'allow_once', name: '允许一次' },
          { optionId: 'deny', kind: 'reject_once', name: '拒绝' },
        ],
      }));
    }
    const text = 'OpenCode search complete';
    emit({ type: 'text', text });
    return { sessionId, text };
  });
  await page.selectOption('#studio-provider', 'opencode');
  await send('ask', 'Read and search the project');
  await waitText('#studio-approval', 'Inspect');
  assert.deepEqual(providers, ['opencode']);
  assert.deepEqual(decisions, []);
  await page.click('#studio-allow-tools');
  await waitText('#studio-log', 'OpenCode search complete');
  await waitText('#studio-status', '已完成');
  assert.deepEqual(decisions, [{ optionId: 'once1' }, { optionId: 'once2' }]);
  assert.ok(await page.isHidden('#studio-approval'));
  await setMore(page);
  await page.waitForSelector('#studio-revoke:enabled');
});

test('AT-studio-allow-all GIVEN two Codex read tools WHEN allowing the session THEN continue across tools until explicitly revoked', async t => {
  const decisions = [], calls = [];
  const options = [
    { optionId: 'decline', name: '拒绝' },
    { optionId: 'accept', name: '本次同意' },
    { optionId: 'session', name: '本次会话同意' },
  ];
  const { page, send, waitText } = await studio(t, async ({ onSession, approve, resumeId, emit }) => {
    calls.push(resumeId);
    const sessionId = 'codex-read-tools';
    onSession(sessionId, 'test-model');
    const tools = calls.length === 1 ? ['qea_find', 'qea_read_model'] : ['qea_read_model'];
    for (const sessionTool of tools) {
      decisions.push(await approve({ title: 'MCP · argo', detail: sessionTool, sessionTool, options }));
    }
    const text = 'Read tools finished ' + calls.length;
    emit({ type: 'text', text });
    return { sessionId, text };
  });
  await send('ask', 'Check order and load model');
  const panel = page.locator('#studio-approval');
  await waitText('#studio-approval', 'qea_find');
  assert.deepEqual(decisions, []);
  await page.click('#studio-allow-all');
  await waitText('#studio-log', 'Read tools finished 1');
  assert.deepEqual(decisions, [{ optionId: 'accept' }, { optionId: 'accept' }]);
  assert.ok(await panel.isHidden());
  await setMore(page);
  await page.click('#studio-revoke');
  await page.waitForSelector('#studio-revoke', { state: 'hidden' });
  await setMore(page, false);
  await send('ask', 'Read model after revocation');
  await panel.waitFor();
  await waitText('#studio-approval', 'qea_read_model');
  assert.deepEqual(calls, [undefined, 'codex-read-tools']);
  assert.equal(decisions.length, 2);
  await panel.getByRole('button', { name: '拒绝', exact: true }).click();
  await waitText('#studio-log', 'Read tools finished 2');
  assert.deepEqual(decisions.at(-1), { optionId: 'decline' });
});

test('AT-studio-markdown GIVEN a multiline prompt WHEN pressing Enter THEN show safe Markdown with copyable code and inert raw HTML', async t => {
  const code = 'const cost = 4 < 5 && 6 > 3;';
  const text = [
    '**Order contract**', '', '> Review before release', '', '- Check inputs', '- Confirm output', '',
    '| Field | Value |', '| --- | --- |', '| State | Ready |', '',
    '```js', code, '```', '',
    '<script>window.studioUnsafe = true</script>',
    '<img src="/studio-unsafe.png" onerror="window.studioUnsafe = true">',
  ].join('\n');
  const prompts = [], loads = [];
  const { page, waitText } = await studio(t, async ({ prompt, emit }) => {
    prompts.push(prompt);
    emit({ type: 'text', text });
    return { sessionId: 'markdown-chat', text };
  });
  await page.route('**/studio-unsafe.png', route => {
    loads.push(route.request().url());
    return route.abort();
  });
  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', {
    configurable: true, value: { writeText: async value => { window.copiedCode = value; } },
  }));
  const input = page.locator('#studio-input');
  await input.fill('First part');
  await input.press('Shift+Enter');
  await input.pressSequentially('Second part');
  assert.equal(await input.inputValue(), 'First part\nSecond part');
  assert.equal(prompts.length, 0);
  await input.press('Enter');
  await waitText('#studio-status', '已完成');
  assert.equal(prompts.length, 1);
  assert.ok(prompts[0].includes('First part\nSecond part'));
  const answer = page.locator('#studio-log .assistant');
  assert.equal(await answer.locator('strong').innerText(), 'Order contract');
  assert.match(await answer.locator('blockquote').innerText(), /Review before release/);
  assert.deepEqual(await answer.locator('ul li').allInnerTexts(), ['Check inputs', 'Confirm output']);
  assert.deepEqual(await answer.locator('table td').allInnerTexts(), ['State', 'Ready']);
  assert.equal((await answer.locator('pre code').textContent()).trimEnd(), code);
  await answer.locator('.copy-code').click();
  await page.waitForFunction(() => window.copiedCode !== undefined);
  assert.equal((await page.evaluate(() => window.copiedCode)).trimEnd(), code);
  assert.equal(await answer.locator('script,img').count(), 0);
  assert.equal(await page.evaluate(() => window.studioUnsafe), undefined);
  assert.deepEqual(loads, []);
});

test('AT-studio-options GIVEN engine-specific permission choices WHEN selecting an option THEN forward that option ID only after an explicit click', async t => {
  let decision;
  const options = [
    { optionId: 'no', name: 'Decline this request', kind: 'reject_once' },
    { optionId: 'inspect-specific-9', name: 'Inspect the plan once', kind: 'allow_once' },
  ];
  const { page, send, waitText } = await studio(t, async ({ approve, emit }) => {
    decision = await approve({ title: 'Inspect task plan', detail: 'Read a sample file', options });
    const text = 'Option delivered';
    emit({ type: 'text', text });
    return { sessionId: 'engine-option', text };
  });
  await send('ask', 'Show permission options');
  const panel = page.locator('#studio-approval');
  await panel.waitFor();
  for (const option of options) assert.ok(await panel.getByText(option.name, { exact: true }).isVisible());
  assert.equal(decision, undefined);
  await panel.getByText(options[1].name, { exact: true }).click();
  await waitText('#studio-log', 'Option delivered');
  assert.deepEqual(decision, { optionId: options[1].optionId });
  assert.ok(await panel.isHidden());
});

test('AT-studio-empty GIVEN streamed design text around tool calls WHEN the result aggregates an empty proposal THEN complete once without approval', async t => {
  const first = 'Inspecting design scope';
  const last = 'No changes necessary';
  const { page, send, waitText, snapshot } = await studio(t, async ({ emit }) => {
    const tail = last + '\n```json\n{"mutations":[]}\n```';
    emit({ type: 'text', text: first });
    emit({ type: 'tool', text: 'Check design' });
    emit({ type: 'text', text: tail });
    return { sessionId: 'design-empty', text: first + tail };
  });
  const before = snapshot();
  await send('design', 'Check for changes');
  await waitText('#studio-status', '已完成');
  const log = await page.innerText('#studio-log');
  for (const text of [first, last]) assert.equal(log.split(text).length, 2, log);
  assert.doesNotMatch(log, /不支持|待批准变更/);
  assert.ok(await page.isHidden('#studio-apply'));
  assert.deepEqual(snapshot(), before);
});

test('AT-studio-transport GIVEN a disconnected MCP WHEN the engine returns an empty proposal THEN report the transport error without unsupported-mutation warnings', async t => {
  const error = 'ARGO MCP Transport closed';
  const { page, send, waitText, snapshot } = await studio(t, async ({ emit }) => {
    emit({ type: 'error', text: error });
    const text = '```json\n{"mutations":[]}\n```';
    emit({ type: 'text', text });
    return { sessionId: 'design-transport', text };
  });
  const before = snapshot();
  await send('design', 'Inspect dependencies');
  await waitText('#studio-status', '执行失败');
  const log = await page.innerText('#studio-log');
  assert.ok(log.includes(error), log);
  assert.doesNotMatch(log, /不支持|待批准变更/);
  assert.ok(await page.isHidden('#studio-apply'));
  assert.deepEqual(snapshot(), before);
});

test('AT-studio-design GIVEN a proposed element rename WHEN only layout changes before approval THEN explicitly apply once and preserve the new coordinates', async t => {
  const { page, send, waitText, guid, snapshot, file } = await studio(t, async ({ emit }) => renameProposal(guid, emit));
  const original = snapshot();
  await send('design', 'Suggest a rename');
  await waitText('#studio-log', 'ReviewedGateway');
  await page.waitForSelector('#studio-apply:enabled');
  const preview = page.locator('#studio-log article').filter({ hasText: '待批准变更' });
  assert.ok(await preview.isVisible());
  assert.match(await preview.innerText(), /修改元素[^\n]*OrderGateway/);
  assert.match(await preview.innerText(), /OrderGateway\s*→\s*ReviewedGateway/);
  assert.deepEqual(snapshot(), original);
  const target = 'Object_ID=(SELECT Object_ID FROM t_object WHERE ea_guid=?)';
  const db = new DatabaseSync(file);
  try {
    assert.equal(db.prepare('UPDATE t_diagramobjects SET RectLeft=173, RectRight=373 WHERE ' + target).run(guid).changes, 1);
  } finally { db.close(); }
  page.once('dialog', d => d.accept());
  await page.click('#studio-apply');
  await page.waitForFunction(() => document.getElementById('graph-container')?.textContent.includes('ReviewedGateway'));
  // A direct QEA move has its own external audit entry alongside the approved rename.
  assert.deepEqual(snapshot(), { name: 'ReviewedGateway', count: original.count + 2 });
  const saved = new DatabaseSync(file, { readOnly: true });
  try {
    assert.equal(saved.prepare("SELECT COUNT(*) AS n FROM ag_audit_events WHERE id LIKE 'EXT-%'").get().n, 1);
    const row = saved.prepare('SELECT RectLeft, RectRight FROM t_diagramobjects WHERE ' + target).get(guid);
    assert.deepEqual([row.RectLeft, row.RectRight], [173, 373]);
  } finally { saved.close(); }
});

test('AT-studio-scoped-design GIVEN a rename WHEN unrelated data changes before approval THEN apply safely without undoing it',async t=>{
  const {page,send,guid,snapshot,file}=await studio(t,async ({emit})=>renameProposal(guid,emit));
  await send('design','Rename selected');
  await page.waitForSelector('#studio-apply:enabled');
  const db=new DatabaseSync(file);
  try {
    db.exec("INSERT INTO t_object(Package_ID,Object_Type,Name,ea_guid) VALUES(2,'Class','Separate','{OTHER}')");
    page.once('dialog',d=>d.accept());
    const response=page.waitForResponse(r=>r.url().endsWith('/api/modeler/studio')&&r.request().postDataJSON()?.action==='apply');
    await page.click('#studio-apply');
    assert.equal((await response).status(),200);
    assert.equal(snapshot().name,'ReviewedGateway');
    assert.equal(db.prepare("SELECT Name FROM t_object WHERE ea_guid='{OTHER}'").get().Name,'Separate');
  } finally {db.close();}
});

test('AT-studio-write-target GIVEN a design touching another element WHEN that target changes THEN refuse to overwrite it',async t=>{
  const target='{'+randomUUID().toUpperCase()+'}';
  const {page,send,file}=await studio(t,async ({emit})=>renameProposal(target,emit));
  const db=new DatabaseSync(file);
  try {
    db.prepare("INSERT INTO t_object(Package_ID,Object_Type,Name,ea_guid) VALUES(2,'Class','Separate',?)").run(target);
    await send('design','Propose a change to another object');
    await page.waitForSelector('#studio-apply:enabled');
    db.prepare("UPDATE t_object SET Name='ConcurrentEdit' WHERE ea_guid=?").run(target);
    page.once('dialog',d=>d.accept());
    const response=page.waitForResponse(r=>r.url().endsWith('/api/modeler/studio')&&r.request().postDataJSON()?.action==='apply');
    await page.click('#studio-apply');
    assert.ok([400,409].includes((await response).status()));
    assert.equal(db.prepare('SELECT Name FROM t_object WHERE ea_guid=?').get(target).Name,'ConcurrentEdit');
  } finally {db.close();}
});

test('AT-studio-stale GIVEN an outstanding proposal WHEN a different client edits the model THEN reject the stale proposal without losing that edit', async t => {
  const { page, send, guid, snapshot, base } = await studio(t, async ({ emit }) => renameProposal(guid, emit));
  await send('design', 'Suggest a rename');
  await page.waitForSelector('#studio-apply:enabled');
  const external = await page.request.post(base + '/api/modeler/mutations', { data: { mutations: [
    { type: 'updateElement', guid, patch: { name: 'IndependentEdit' } },
  ] } });
  assert.equal(external.status(), 200, await external.text());
  const updated = snapshot();
  assert.equal(updated.name, 'IndependentEdit');
  page.once('dialog', d => d.accept());
  const response = page.waitForResponse(r => r.url().endsWith('/api/modeler/studio') && r.request().postDataJSON()?.action === 'apply');
  await page.click('#studio-apply');
  assert.ok([400, 409].includes((await response).status()));
  assert.deepEqual(snapshot(), updated);
});

test('AT-studio-task GIVEN a build requiring approval WHEN explicitly allowing it THEN require an independent verification session', async t => {
  const calls = [];
  let authorized;
  const { page, send, waitText, guid, root, file } = await studio(t, async args => {
    calls.push(args);
    const first = calls.length === 1;
    if (first) {
      authorized = await args.approve({ id: 'req-1', title: 'Read test plan', detail: 'Fixture only' });
      if (authorized && path.resolve(args.cwd) !== root && path.dirname(args.cwd).startsWith(path.dirname(root))) {
        fs.writeFileSync(path.join(args.cwd, 'order.js'), 'module.exports = true;\n', { flag: 'wx' });
      }
    }
    const text = first ? 'Ready for verification' : JSON.stringify({ verdict: 'pass', evidence: 'Independent check passed' });
    args.emit({ type: 'text', text });
    return { sessionId: first ? 'build-session' : 'verification-session', text };
  }, { git: true });
  const expectedArchitecture = {
    workspaceRoot: root, qeaPath: file, database: 'studio-acceptance-db',
    revision: require('../scripts/modeler-studio-revision').revision(file),
  };
  const checkBinding = async ({ cwd, architecture }) => {
    const {studioSessionId,...bindingFields}=architecture;
    assert.match(studioSessionId,/^[0-9a-f-]{36}$/);
    assert.deepEqual(bindingFields, expectedArchitecture);
    await setMore(page);
    const binding = page.locator('#studio-binding');
    await binding.waitFor();
    if (!await binding.evaluate(n => n.open)) await binding.locator('summary').click();
    const visible = await binding.innerText();
    assert.match(visible,/所选对象.*直接依赖/);
    for (const value of [...Object.values(expectedArchitecture), cwd]) {
      assert.ok(visible.includes(value), 'Missing ' + value + ' in ' + visible);
    }
    assert.ok(visible.replace(file, '').replace(cwd, '').includes(root), 'Expected a separate project path');
  };
  await page.click('#studio-close');
  await page.locator('[data-modeler-guid="' + guid + '"]').first().click({ button: 'right' });
  await page.click('[data-context-action="studio-build"]');
  assert.equal(await page.inputValue('#studio-mode'), 'build');
  await waitText('#studio-refs', 'OrderGateway');
  await send('build', 'Implement order validation');
  await page.waitForSelector('#studio-allow');
  assert.equal(authorized, undefined);
  await page.click('#studio-allow');
  await waitText('#studio-tasks', '待验收');
  assert.equal(authorized, true);
  assert.ok(calls[0].prompt.includes(guid));
  assert.notEqual(path.resolve(calls[0].cwd), root);
  assert.ok(fs.existsSync(path.join(calls[0].cwd, 'order.js')));
  assert.ok(!fs.existsSync(path.join(root, 'order.js')));
  await checkBinding(calls[0]);
  await page.selectOption('#studio-verifier', 'opencode');
  await page.click('#studio-verify');
  await waitText('#studio-log', 'Independent check passed');
  assert.equal(calls.length, 2);
  assert.ok(!calls[1].resumeId);
  assert.equal(calls[0].provider, 'codex');
  assert.equal(calls[1].provider, 'opencode');
  assert.equal(calls[0].cwd, calls[1].cwd);
  assert.equal(calls[1].mode, 'verify');
  assert.ok(calls[1].prompt.includes(guid));
  await waitText('#studio-tasks', '待人工确认');
  await checkBinding(calls[1]);
  await page.click('#studio-parent');
  await page.click('#studio-evidence');
  await waitText('#studio-dialog', 'order.js');
  await waitText('#studio-dialog', 'Independent check passed');
  await page.keyboard.press('Escape');
  await page.click('#studio-accept');
  await waitText('#studio-status', '已验收');
  await setMore(page);
  await page.click('#studio-overlay');
  const badge = '[data-modeler-guid="' + guid + '"]';
  await page.waitForSelector(badge + '[data-studio-status="accepted"]');
  await setMore(page);
  await page.click('#studio-lineage');
  await waitText('#studio-dialog', 'Implement order validation');
  await waitText('#studio-dialog', 'Independent check passed');
  assert.match(await page.innerText('#studio-dialog'), /opencode/i);
  await page.keyboard.press('Escape');
  fs.appendFileSync(path.join(calls[0].cwd, 'order.js'), '// modified after acceptance\n');
  await waitText('#studio-tasks', '需重新验证');
  await page.waitForSelector(badge + '[data-studio-status="stale"]');
  await waitText('#studio-status', '需重新验证');
});

test('AT-studio-native-write GIVEN a full MCP operation WHEN granting a single change THEN display its destination, refresh the model and retain the audit notice',async t=>{
  const {page,send,guid,file,waitText}=await studio(t,async args=>{
    args.onSession('native-approval');
    const {listen,confirm,report}=require('../scripts/modeler-write-approval');
    const bridge=await listen(args);
    try {
      const name='qea_apply_mutations';
      const ok=await confirm(bridge.endpoint,{name,arguments:{mutations:[{type:'updateElement',guid,patch:{name:'ApprovedGateway'}}]}});
      if(ok) {
        const db=new DatabaseSync(file);
        try {db.prepare('UPDATE t_object SET Name=? WHERE ea_guid=?').run('ApprovedGateway',guid);}
        finally {db.close();}
        await report(bridge.endpoint,{name,ok:true});
      }
      return {sessionId:'native-approval',text:ok?'Approved':'Declined'};
    } finally {await bridge.close();}
  });
  await send('design','Rename this element');
  const panel=page.locator('#studio-approval');
  await waitText('#studio-approval','ApprovedGateway');
  assert.ok((await panel.textContent()).includes(file));
  assert.ok(await page.isHidden('#studio-allow-tools'));
  await panel.getByRole('button',{name:'批准本次操作'}).click();
  await waitText('#studio-log','MCP 操作完成');
  await waitText('#tree','ApprovedGateway');
  assert.ok(await page.isHidden('#studio-apply'));
});
