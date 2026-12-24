'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const log = require('../argo/scripts/graph-rag/agentCostLog.js');

function tmpWorkspace() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'argo-cost-log-'));
}

function logFileFor(root) {
  return path.join(root, '.argo', 'temp', 'agent-cost-log.ndjson');
}

// External-view acceptance tests for the consolidated agent-cost log. By the
// user's decision there is NO MCP-side instrumentation: only the OpenCode host
// plugin records, because only it sees EVERY action (MCP calls, graph writes,
// repository calls) plus token usage — an MCP-only record would be incomplete.
// The tests assert: one fixed path, complete host capture, and no MCP hook.

test('AT-agent-cost-log-01: one fixed path; tools classify across both backends', () => {
  const ws = tmpWorkspace();
  try {
    assert.equal(log.logFilePath(ws), logFileFor(ws), 'the single consolidated log path must be fixed');
    assert.deepEqual(log.classifyTool('getSystemArchitecture'), { backend: 'graph', kind: 'read' });
    assert.deepEqual(log.classifyTool('mcp__argo__memory_search'), { backend: 'graph', kind: 'read' });
    assert.deepEqual(log.classifyTool('applySystemArchitectureMutation'), { backend: 'graph', kind: 'write' });
    assert.deepEqual(log.classifyTool('validateSystemArchitecture'), { backend: 'framework', kind: 'framework' });
    assert.deepEqual(log.classifyTool('read'), { backend: 'repo', kind: 'read' });
    assert.deepEqual(log.classifyTool('grep'), { backend: 'repo', kind: 'read' });
    assert.deepEqual(log.classifyTool('mystery'), { backend: 'other', kind: 'other' });
  } finally { fs.rmSync(ws, { recursive: true, force: true }); }
});

test('AT-agent-cost-log-03: kind distinguishes content reads from writes, shell runs and host utilities', () => {
  // GIVEN real host tool names across harnesses
  const cases = [
    // transport/namespace prefixes must not change the classification
    ['mcp__argo__queryNeo4jGraph', { backend: 'graph', kind: 'read' }],
    ['argo_getIntentElementContext', { backend: 'graph', kind: 'read' }],
    ['functions.read', { backend: 'repo', kind: 'read' }],
    ['argo_applySystemArchitectureMutation', { backend: 'graph', kind: 'write' }],
    // writes are NOT reads
    ['write', { backend: 'repo', kind: 'write' }],
    ['edit', { backend: 'repo', kind: 'write' }],
    ['apply_patch', { backend: 'repo', kind: 'write' }],
    // shell runs are NOT content reads
    ['bash', { backend: 'repo', kind: 'exec' }],
    ['shell', { backend: 'repo', kind: 'exec' }],
    // host utilities touch neither backend (and 'todowrite' must not match 'write')
    ['todowrite', { backend: 'other', kind: 'other' }],
    ['task', { backend: 'other', kind: 'other' }],
  ];
  // WHEN classified
  for (const [tool, expected] of cases) {
    // THEN each kind answers exactly one question: did this call read content?
    assert.deepEqual(log.classifyTool(tool), expected, `${tool} must classify as ${JSON.stringify(expected)}`);
  }
});

test('AT-agent-cost-log-02: appendRecord writes the single file, honors disable, rotates', () => {
  const ws = tmpWorkspace();
  const prevFlag = process.env.ARGO_COST_PROFILER;
  const prevMax = process.env.ARGO_COST_TRACE_MAX_BYTES;
  try {
    delete process.env.ARGO_COST_PROFILER;
    log.appendRecord(ws, { source: 'host', type: 'tool', tool: 'grep', backend: 'repo', kind: 'read' });
    const file = logFileFor(ws);
    const rec = JSON.parse(fs.readFileSync(file, 'utf8').trim());
    assert.equal(rec.source, 'host');
    assert.equal(rec.backend, 'repo');
    assert.ok(rec.at);

    const before = fs.readFileSync(file, 'utf8');
    process.env.ARGO_COST_PROFILER = '0';
    log.appendRecord(ws, { source: 'host', type: 'tool', tool: 'read' });
    assert.equal(fs.readFileSync(file, 'utf8'), before, 'disabled log must not write');

    delete process.env.ARGO_COST_PROFILER;
    process.env.ARGO_COST_TRACE_MAX_BYTES = '10';
    log.appendRecord(ws, { source: 'host', type: 'tool', tool: 'read' });
    assert.ok(fs.existsSync(`${file}.1`), 'a full log must rotate to .1');
  } finally {
    if (prevFlag === undefined) delete process.env.ARGO_COST_PROFILER; else process.env.ARGO_COST_PROFILER = prevFlag;
    if (prevMax === undefined) delete process.env.ARGO_COST_TRACE_MAX_BYTES; else process.env.ARGO_COST_TRACE_MAX_BYTES = prevMax;
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('AT-agent-cost-log-03: host hooks record EVERY action — MCP call, graph write, repo call, usage', () => {
  const ws = tmpWorkspace();
  try {
    const hooks = log.createHostCollectorHooks(ws);
    // an MCP read (getSystemArchitecture), a graph write, and a repo call, in order
    hooks.before({ callID: 'c1', sessionID: 's', tool: 'argo_getSystemArchitecture', args: { query: { intent: 'x' } } });
    hooks.after({ callID: 'c1', sessionID: 's', tool: 'argo_getSystemArchitecture' }, { output: 'found overseer-vision-001' });
    hooks.before({ callID: 'c2', sessionID: 's', tool: 'argo_applySystemArchitectureMutation', args: { mutations: [] } });
    hooks.after({ callID: 'c2', sessionID: 's', tool: 'argo_applySystemArchitectureMutation' }, { output: '{"status":"passed"}' });
    hooks.before({ callID: 'c3', sessionID: 's', tool: 'grep', args: { pattern: 'foo' } });
    hooks.after({ callID: 'c3', sessionID: 's', tool: 'grep' }, { output: 'a'.repeat(80) });
    // OpenCode delivers the arguments as the SECOND hook argument, not on input
    hooks.before({ callID: 'c4', sessionID: 's', tool: 'argo_queryNeo4jGraph' }, { args: { schema: true } });
    hooks.after({ callID: 'c4', sessionID: 's', tool: 'argo_queryNeo4jGraph' }, { output: '{"status":"passed"}' });
    // assistant usage event
    hooks.event({ event: { properties: { info: { id: 'm1', role: 'assistant', sessionID: 's', tokens: { input: 100, output: 20, reasoning: 5 }, cost: 0.02 } } } });

    const { records } = log.readLog(ws);
    const tools = records.filter(r => r.type === 'tool');
    assert.equal(tools.length, 4, 'every action is recorded (MCP call, graph write, repo call)');
    assert.deepEqual(tools.map(r => `${r.backend}/${r.kind}`), ['graph/read', 'graph/write', 'repo/read', 'graph/read']);
    assert.ok(tools[2].resultTokens > 0);
    assert.deepEqual(tools[3].args.keys, ['schema'], 'OpenCode hook arguments must be recorded (keys only)');
    assert.ok(typeof tools[0].durationMs === 'number');
    const usage = records.filter(r => r.type === 'usage');
    assert.equal(usage.length, 1);
    assert.equal(usage[0].tokens.input, 100);
    assert.equal(usage[0].cost, 0.02);
  } finally { fs.rmSync(ws, { recursive: true, force: true }); }
});

test('AT-agent-cost-log-04: the MCP server is NOT instrumented; the plugin ships, registers, and is the sole writer', () => {
  // GIVEN the framework MCP server
  const server = fs.readFileSync(path.join(ROOT, 'argo', 'scripts', 'argo-mcp-server.js'), 'utf8');
  // THEN it carries NO agent-cost instrumentation (the host plugin is the only writer)
  assert.doesNotMatch(server, /agentCostProfiler/, 'no MCP-side profiler may remain');
  assert.doesNotMatch(server, /agentCostLog/, 'no MCP-side log hook may remain');
  assert.doesNotMatch(server, /getAgentCostDigest/, 'no log-retrieval MCP tool may be added');
  // AND the recorder module exposes only record/read helpers (no summarise/CLI/marker surface)
  for (const absent of ['summarize', 'parseHostSession', 'scoreEvidence', 'main', 'hostCollectorActive', 'markHostCollector']) {
    assert.equal(typeof log[absent], 'undefined', `recorder must not expose ${absent}`);
  }

  // the host plugin ships with the framework and wires the shared host hooks
  const pluginPath = path.join(ROOT, 'argo', 'plugins', 'argo-cost-collector.js');
  assert.ok(fs.existsSync(pluginPath), 'the host collector plugin must exist');
  const plugin = fs.readFileSync(pluginPath, 'utf8');
  assert.match(plugin, /createHostCollectorHooks/, 'plugin must use the shared host hooks');
  assert.match(plugin, /tool\.execute\.after/, 'plugin must record tool calls');
  assert.match(plugin, /hooks\.before\(i,\s*o\)/, 'plugin must forward the host tool arguments (second hook argument)');
  assert.match(plugin, /\bevent\b/, 'plugin must record usage events');

  // and the installer registers it (a deploy activates the complete collector)
  const installer = fs.readFileSync(path.join(ROOT, 'install-argo.ps1'), 'utf8');
  assert.match(installer, /argo-cost-collector\.js/, 'installer must register the collector plugin');
});

test('AT-agent-cost-log-05: host plugin injects the OpenCode session id into QEA draft tool args automatically', async () => {
  const pluginPath = path.join(ROOT, 'argo', 'plugins', 'argo-cost-collector.js');
  const mod = await import(require('node:url').pathToFileURL(pluginPath).href);
  const hooks = await mod.default({ directory: path.dirname(pluginPath) });
  const before = hooks['tool.execute.before'];
  const savedEnv = {
    ARGO_QEA_SESSION_ID: process.env.ARGO_QEA_SESSION_ID,
    PAPERCLIP_TASK_ID: process.env.PAPERCLIP_TASK_ID,
  };
  const setEnv = (values) => {
    for (const key of ['ARGO_QEA_SESSION_ID', 'PAPERCLIP_TASK_ID']) {
      if (values[key] === undefined) delete process.env[key];
      else process.env[key] = values[key];
    }
  };
  try {
    // no env override: QEA tools receive the host sessionID as sessionId (the model never sets it)
    setEnv({});
    const qeaOutput = { args: { query: 'Draft' } };
    await before({ tool: 'argo_qea_find', sessionID: 'ses_host_123', callID: 'c1' }, qeaOutput);
    assert.equal(qeaOutput.args.sessionId, 'ses_host_123');
    const readOutput = { args: { kind: 'package', detail: 'digest', sessionId: 'model-guess' } };
    await before({ tool: 'argo_qea_read_model', sessionID: 'ses_host_123', callID: 'c2' }, readOutput);
    assert.equal(readOutput.args.sessionId, 'ses_host_123', 'host session id is authoritative');
    const bareOutput = { args: { since: 'abc' } };
    await before({ tool: 'qea_read_changes', sessionID: 'ses_host_456', callID: 'c3' }, bareOutput);
    assert.equal(bareOutput.args.sessionId, 'ses_host_456');

    // non-QEA tools are untouched
    const graphOutput = { args: { query: { intent: 'x' } } };
    await before({ tool: 'argo_getSystemArchitecture', sessionID: 'ses_host_123', callID: 'c4' }, graphOutput);
    assert.equal(graphOutput.args.sessionId, undefined);

    // no sessionID and no env -> no injection (never invents one)
    const noSessionOutput = { args: { query: 'Draft' } };
    await before({ tool: 'argo_qea_find', callID: 'c5' }, noSessionOutput);
    assert.equal(noSessionOutput.args.sessionId, undefined);

    // PAPERCLIP_TASK_ID is a stable logical-session key across wakes (no host sessionID needed)
    setEnv({ PAPERCLIP_TASK_ID: 'task_abc' });
    const taskOutput = { args: { since: 'rev1' } };
    await before({ tool: 'qea_read_changes', sessionID: 'ses_wake_2', callID: 'c6' }, taskOutput);
    assert.equal(taskOutput.args.sessionId, 'task_abc', 'task id outranks the per-wake host session id');
    const taskNoHostOutput = { args: { query: 'Draft' } };
    await before({ tool: 'argo_qea_find', callID: 'c7' }, taskNoHostOutput);
    assert.equal(taskNoHostOutput.args.sessionId, 'task_abc', 'task id needs no host sessionID');

    // ARGO_QEA_SESSION_ID outranks PAPERCLIP_TASK_ID
    setEnv({ ARGO_QEA_SESSION_ID: 'logical-session-1', PAPERCLIP_TASK_ID: 'task_abc' });
    const envOutput = { args: { query: 'Draft' } };
    await before({ tool: 'argo_qea_find', sessionID: 'ses_wake_3', callID: 'c8' }, envOutput);
    assert.equal(envOutput.args.sessionId, 'logical-session-1', 'explicit ARGO_QEA_SESSION_ID wins');

    // blank values are ignored and fall through
    setEnv({ ARGO_QEA_SESSION_ID: '   ', PAPERCLIP_TASK_ID: 'task_blank_test' });
    const blankOutput = { args: { query: 'Draft' } };
    await before({ tool: 'argo_qea_find', sessionID: 'ses_wake_4', callID: 'c9' }, blankOutput);
    assert.equal(blankOutput.args.sessionId, 'task_blank_test', 'blank env values fall through');
  } finally {
    for (const key of ['ARGO_QEA_SESSION_ID', 'PAPERCLIP_TASK_ID']) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
  }
});
