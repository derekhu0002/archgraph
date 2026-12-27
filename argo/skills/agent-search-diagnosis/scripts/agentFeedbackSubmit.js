'use strict';
/**
 * Agent feedback submit (framework, zero-dependency).
 *
 * Turns an agent-search-diagnosis bundle into a concise, privacy-safe feedback
 * issue for the framework maintainer:
 *
 *   - buildFeedback({ bundle, symptom })  -> { title, body }  (pure, no writes)
 *   - submitFeedback({ bundle, ... })     -> creates the Paperclip issue
 *
 * Only AGGREGATE metrics + the agent's own `## Agent 复核解读` section are put
 * into the issue body. The raw `session.ndjson` (full tool input/output, may
 * contain secrets) is NEVER inlined or uploaded — the human reviews it first.
 *
 * Without a Paperclip target (apiUrl + token + companyId + assignee) the CLI
 * prints the Markdown template for handoff instead of guessing a recipient.
 *
 * Usage:
 *   node agentFeedbackSubmit.js --bundle <diagnosis-dir> --symptom "<one line>"
 *        [--maintainer <agent name>] [--project-name <project name>]
 *        [--assignee <agent id>] [--project <project id>]
 *        [--api-url <url>] [--company-id <id>]
 *        [--out <file>] [--submit] [--json]
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const TITLE_MARKER = '[argo-feedback]';
const BODY_MARKER = '<!-- argo-feedback:v1 -->';
const TITLE_MAX = 200;

function readMaybe(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch (_) { return ''; }
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return null; }
}

function trimSlash(url) {
  return String(url || '').replace(/\/+$/, '');
}

function extractReview(diagnosisMd) {
  const text = String(diagnosisMd || '');
  const m = text.match(/^##\s*Agent\s*复核解读\s*$/m);
  if (!m) return '';
  const after = text.slice(m.index + m[0].length);
  const lines = after.split(/\r?\n/);
  const out = [];
  for (const line of lines) {
    if (/^##\s+/.test(line)) break;
    if (/^---\s*$/.test(line)) break;
    out.push(line);
  }
  return out.join('\n').trim();
}

function fmtMs(ms) {
  if (ms == null || !Number.isFinite(Number(ms))) return 'n/a';
  const n = Number(ms);
  return n >= 1000 ? `${(n / 1000).toFixed(1)}s` : `${n}ms`;
}

function row(label, value) {
  return `| ${label} | ${value} |`;
}

function buildFeedback(opts = {}) {
  const bundle = opts.bundle;
  if (!bundle) throw new Error('buildFeedback: --bundle <diagnosis-dir> is required');
  const dir = path.resolve(bundle);
  const metrics = readJson(path.join(dir, 'metrics.json'));
  if (!metrics) throw new Error(`buildFeedback: metrics.json not found in ${dir}`);
  const manifest = readJson(path.join(dir, 'manifest.json')) || {};
  const diagnosisMd = readMaybe(path.join(dir, 'diagnosis.md'));

  const workspace = opts.workspace || metrics.workspace || manifest.workspace || '(unknown)';
  const sessionId = opts.sessionId || metrics.sessionId || manifest.sessionId || '(unknown)';
  const workspaceName = path.basename(String(workspace).replace(/[\\/]+$/, '')) || 'workspace';
  const symptom = String(opts.symptom || '').trim() || '检索/性能反馈';
  const ov = metrics.overview || {};
  const os = metrics.overSearch || {};
  const dup = Array.isArray(os.duplicateCalls) ? os.duplicateCalls.length : (os.duplicateCalls || 0);
  const rep = Array.isArray(os.repeatedReads) ? os.repeatedReads.length : (os.repeatedReads || 0);
  const blow = ov.contextBlowup || {};

  const title = (opts.title || `${TITLE_MARKER} ${workspaceName} — ${symptom}`).replace(/\s+/g, ' ').trim().slice(0, TITLE_MAX);
  const review = extractReview(diagnosisMd);

  const L = [];
  L.push(BODY_MARKER);
  L.push('');
  L.push('## 反馈摘要');
  L.push('');
  L.push(`- 症状：${symptom}`);
  L.push(`- 工作区：${workspace}`);
  L.push(`- 会话：${sessionId}`);
  L.push(`- bundle 版本：${metrics.bundleVersion || manifest.bundleVersion || '(unknown)'}（schema ${metrics.schemaVersion ?? manifest.schemaVersion ?? '(unknown)'}）`);
  L.push('');
  L.push('## 关键指标（来自 metrics.json）');
  L.push('');
  L.push('| 指标 | 值 |');
  L.push('|---|---|');
  L.push(row('轮次 steps', ov.steps ?? 'n/a'));
  L.push(row('工具调用', ov.toolCalls ?? 'n/a'));
  L.push(row('图↔仓往返 roundTrips', ov.roundTrips ?? 'n/a'));
  L.push(row('tokens', ov.tokens ?? 'n/a'));
  L.push(row('MCP / 仓工具 / 模型耗时', `${fmtMs(ov.mcpMs)} / ${fmtMs(ov.repoToolMs)} / ${fmtMs(ov.modelMs)}`));
  L.push(row('人类等待耗时', fmtMs(ov.humanWaitMs)));
  L.push(row('工具失败 / 空结果', `${ov.toolErrors ?? 'n/a'} / ${ov.emptyResults ?? 'n/a'}`));
  L.push(row('重复调用组 / 重复读同文件', `${dup} / ${rep}`));
  L.push(row('空结果或失败合计 / 最长无进展连续', `${os.emptyOrError ?? 'n/a'} / ${os.noProgressStreak ?? 'n/a'}`));
  L.push(row('上下文尖峰（数量 / 最大 tokens）', `${blow.count ?? 'n/a'} / ${blow.max ?? 'n/a'}`));
  L.push('');
  L.push('## Agent 复核解读');
  L.push('');
  L.push(review || '（诊断 Agent 未补充复核解读；请见诊断包内的 diagnosis.md）');
  L.push('');
  L.push('## 诊断包位置');
  L.push('');
  L.push(`诊断包目录：\`${dir}\`（manifest.json / metrics.json / diagnosis.md / session.ndjson / cost-log.slice.ndjson）。`);
  L.push('`session.ndjson` 是原始会话（含工具完整入参/输出，可能含敏感信息），未内联到本 issue；请先审查再决定是否回传。');
  L.push('');
  L.push('## 来源');
  L.push('');
  L.push('由 agent-search-diagnosis skill 生成；若尚未指定维护者，请人类伙伴转交/提交本模板。');
  L.push('');

  return { title, body: L.join('\n'), bundle: dir, workspace, sessionId };
}

function resolveTarget(opts = {}) {
  const env = opts.env || process.env;
  const apiUrl = trimSlash(opts.apiUrl || env.PAPERCLIP_API_URL || env.ARGO_FEEDBACK_API_URL || '');
  const token = opts.token || env.PAPERCLIP_API_KEY || env.ARGO_FEEDBACK_TOKEN || '';
  const companyId = opts.companyId || env.PAPERCLIP_COMPANY_ID || env.ARGO_FEEDBACK_COMPANY_ID || '';
  const assigneeId = opts.assigneeId || env.ARGO_FEEDBACK_AGENT_ID || '';
  const maintainerName = opts.maintainerName || env.ARGO_FEEDBACK_AGENT_NAME || '';
  const projectId = opts.projectId || env.ARGO_FEEDBACK_PROJECT_ID || '';
  const projectName = opts.projectName || env.ARGO_FEEDBACK_PROJECT_NAME || '';
  const runId = opts.runId || env.PAPERCLIP_RUN_ID || '';

  const missing = [];
  if (!apiUrl) missing.push('apiUrl');
  if (!token) missing.push('token');
  if (!companyId) missing.push('companyId');
  if (!assigneeId && !maintainerName) missing.push('maintainer');

  return { apiUrl, token, companyId, assigneeId, maintainerName, projectId, projectName, runId, missing };
}

async function apiGetJson(url, token) {
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } });
  if (!res.ok) throw new Error(`GET ${url} -> HTTP ${res.status}`);
  return res.json();
}

function asList(data, key) {
  if (Array.isArray(data)) return data;
  if (data && Array.isArray(data[key])) return data[key];
  if (data && Array.isArray(data.data)) return data.data;
  return [];
}

function pickByName(list, name) {
  const want = String(name || '').trim().toLowerCase();
  if (!want) return null;
  return list.find((x) => String(x && x.name || '').trim().toLowerCase() === want)
    || list.find((x) => String(x && x.name || '').trim().toLowerCase().includes(want))
    || null;
}

async function resolveAssigneeId(target) {
  if (target.assigneeId) return target.assigneeId;
  const data = await apiGetJson(`${target.apiUrl}/api/companies/${encodeURIComponent(target.companyId)}/agents`, target.token);
  const hit = pickByName(asList(data, 'agents'), target.maintainerName);
  if (!hit) throw new Error(`maintainer agent not found in company: "${target.maintainerName}"`);
  return hit.id;
}

async function resolveProjectId(target) {
  if (target.projectId) return target.projectId;
  if (!target.projectName) return undefined;
  const data = await apiGetJson(`${target.apiUrl}/api/companies/${encodeURIComponent(target.companyId)}/projects`, target.token);
  const hit = pickByName(asList(data, 'projects'), target.projectName);
  if (!hit) throw new Error(`project not found in company: "${target.projectName}"`);
  return hit.id;
}

async function submitFeedback(opts = {}) {
  const built = buildFeedback(opts);
  const target = resolveTarget(opts);
  if (target.missing.length) {
    throw new Error(`submitFeedback: missing Paperclip target: ${target.missing.join(', ')}`);
  }
  const assigneeAgentId = await resolveAssigneeId(target);
  const projectId = await resolveProjectId(target);

  const payload = {
    title: built.title,
    description: built.body,
    status: 'todo',
    priority: 'medium',
    assigneeAgentId,
    idempotencyKey: `argo-feedback:${built.sessionId}:${crypto.createHash('sha1').update(`${built.title}|${built.sessionId}`).digest('hex').slice(0, 12)}`,
  };
  if (projectId) payload.projectId = projectId;

  const headers = {
    Authorization: `Bearer ${target.token}`,
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };
  if (target.runId) headers['X-Paperclip-Run-Id'] = target.runId;

  const res = await fetch(`${target.apiUrl}/api/companies/${encodeURIComponent(target.companyId)}/issues`, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  let issue = null;
  try { issue = text ? JSON.parse(text) : null; } catch (_) { /* keep raw */ }
  if (!res.ok) throw new Error(`POST issues -> HTTP ${res.status}: ${String(text).slice(0, 300)}`);
  if (!issue || !issue.id) throw new Error('POST issues returned no issue id');
  return { issue, identifier: issue.identifier, id: issue.id, payload, built };
}

function parseArgs(argv) {
  const a = { bundle: null, symptom: '', maintainerName: '', projectName: '', assigneeId: '', projectId: '', apiUrl: '', companyId: '', out: '', submit: false, json: false };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--bundle') a.bundle = argv[++i];
    else if (k === '--symptom') a.symptom = argv[++i];
    else if (k === '--maintainer') a.maintainerName = argv[++i];
    else if (k === '--project-name') a.projectName = argv[++i];
    else if (k === '--assignee') a.assigneeId = argv[++i];
    else if (k === '--project') a.projectId = argv[++i];
    else if (k === '--api-url') a.apiUrl = argv[++i];
    else if (k === '--company-id') a.companyId = argv[++i];
    else if (k === '--out') a.out = argv[++i];
    else if (k === '--submit') a.submit = true;
    else if (k === '--json') a.json = true;
  }
  return a;
}

async function main(argv) {
  const a = parseArgs(argv || process.argv.slice(2));
  if (!a.bundle) {
    console.error('agentFeedbackSubmit: --bundle <diagnosis-dir> is required');
    return 2;
  }
  let built;
  try {
    built = buildFeedback(a);
  } catch (err) {
    console.error(`agentFeedbackSubmit: ${err.message}`);
    return 2;
  }
  const target = resolveTarget(a);
  const canSubmit = a.submit && target.missing.length === 0;

  if (canSubmit) {
    try {
      const { issue } = await submitFeedback(a);
      if (a.json) { console.log(JSON.stringify({ submitted: true, issue, title: built.title }, null, 2)); return 0; }
      console.log(`feedback issue created: ${issue.identifier || issue.id}`);
      if (issue.id) console.log(`issue id: ${issue.id}`);
      return 0;
    } catch (err) {
      console.error(`agentFeedbackSubmit: submit failed: ${err.message}`);
      return 1;
    }
  }

  if (a.submit && target.missing.length) {
    console.error(`agentFeedbackSubmit: Paperclip target missing (${target.missing.join(', ')}); printing handoff template instead.`);
  }
  if (a.out) {
    fs.writeFileSync(a.out, `${built.title}\n\n${built.body}`);
    console.error(`feedback template written -> ${a.out}`);
  }
  if (a.json) {
    console.log(JSON.stringify({ submitted: false, title: built.title, body: built.body, bundle: built.bundle, missing: target.missing }, null, 2));
  } else {
    console.log(`TITLE: ${built.title}`);
    console.log('');
    console.log(built.body);
  }
  return 0;
}

module.exports = {
  TITLE_MARKER,
  BODY_MARKER,
  buildFeedback,
  resolveTarget,
  submitFeedback,
  extractReview,
  parseArgs,
  main,
};

if (require.main === module) main().then((c) => process.exit(c || 0));
