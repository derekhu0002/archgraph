'use strict';

// Acceptance suite for the QEA draft performance evaluation harness.
// The harness measures token consumption + analysis duration across the human <-> agent
// Paperclip scenarios (fresh process per run, task-scoped session baseline), and its
// reason to exist is to PROVE that token/latency savings never drop draft recall. So the
// tests assert both the measurements (token/time dimensions, scaling, process/session
// behavior) and the recall guardrails (exact deltas, bounded-but-complete digest,
// unknown-baseline recovery, isolation).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const { runDraftPerfEval, toolSchemaOverhead, createRealFixture, formatMarkdownTable } = require('../scripts/eval-qea-draft-perf.js');

let reportPromise = null;
function quickReport() {
  if (!reportPromise) reportPromise = runDraftPerfEval({ quick: true });
  return reportPromise;
}

function scenario(report, prefix) {
  return report.scenarios.find((entry) => entry.id.startsWith(prefix));
}

test('AT-qea-draft-perf-01: harness measures token + duration dimensions on real and synthetic drafts', async () => {
  const report = await quickReport();
  assert.equal(report.schemaVersion, 1);
  assert.ok(report.fixedOverhead.qeaToolSchemaTokens > 0);
  assert.equal(report.fixedOverhead.qeaTools, 7);
  assert.equal(Object.keys(report.fixedOverhead.qeaPerToolTokens).length, 7);
  assert.ok(report.fixedOverhead.qeaPerToolTokens.qea_read_model > 300);
  assert.ok(report.fixedOverhead.qeaPerToolTokens.qea_semantic_search > 0);
  assert.ok(report.fixedOverhead.qeaPerToolBreakdown.qea_read_model.descriptionTokens > 0);
  assert.ok(report.fixedOverhead.qeaPerToolBreakdown.qea_read_model.inputSchemaTokens > 0);
  assert.ok(Array.isArray(report.fixedOverhead.topToolsByTokens) && report.fixedOverhead.topToolsByTokens.length >= 5);

  assert.ok(report.fixtures.some((fx) => fx.kind === 'real' && fx.elements >= 1 && fx.diagramElements >= 1));
  assert.ok(report.fixtures.some((fx) => fx.kind === 'synthetic' && fx.tag === 'syn-20'));
  assert.ok(report.fixtures.some((fx) => fx.tag === 'cjk-120'));

  for (const prefix of [
    'read_mode_spectrum:real-', 'read_mode_spectrum:syn-20', 'cold_start_digest:real-', 'cold_start_digest:syn-20',
    'digest_budget_sweep:real-', 'digest_budget_cjk:cjk-120', 'locate_and_read_real:real-',
    'write_then_analyze:', 'multi_turn_incremental:', 'cursor_recovery:', 'delta_scaling:',
    'server_overhead:real-', 'large_draft_analysis:',
  ]) {
    assert.ok(scenario(report, prefix), `missing scenario ${prefix}`);
  }

  const spectrum = scenario(report, 'read_mode_spectrum:syn-20');
  for (const call of spectrum.calls) {
    assert.equal(call.ok, true, `${call.tool} failed`);
    assert.ok(Number.isFinite(call.durationMs) && call.durationMs >= 0);
    assert.ok(Number.isFinite(call.tokens) && call.tokens > 0);
  }
  for (const entry of report.scenarios) {
    for (const check of entry.checks || []) assert.equal(check.passed, true, `${entry.id}: ${check.name} (${check.detail})`);
  }
  assert.ok(report.summary.checksPassed >= 50);
  assert.equal(report.summary.checksFailed, 0);
});

test('AT-qea-draft-perf-02: token-saving modes stay lossless while shrinking payloads', async () => {
  const report = await quickReport();
  const realSpectrum = scenario(report, 'read_mode_spectrum:real-').comparisons;
  assert.ok(realSpectrum.digestTokens < realSpectrum.indexTokens, 'digest must be smaller than the full package index');
  assert.ok(realSpectrum.indexTokens < realSpectrum.fullPackageTokens, 'index must be smaller than full semantics');
  assert.ok(realSpectrum.layoutHealthTokens < realSpectrum.layoutFullTokens, 'healthOnly must be smaller than the full layout');
  assert.ok(realSpectrum.digestVsIndexSavingPct > 0);
  assert.ok(realSpectrum.healthVsFullLayoutSavingPct > 0);

  const cold = scenario(report, 'cold_start_digest:syn-20');
  assert.ok(cold.totals.tokens <= 2000, 'digest stays within its token budget');
  assert.equal(cold.checks.every((check) => check.passed), true);

  const locate = scenario(report, 'locate_and_read_real:real-');
  assert.ok(locate.comparisons.findTokens > 0 && locate.comparisons.elementTokens > 0 && locate.comparisons.layoutHealthTokens > 0);
  assert.equal(locate.checks.every((check) => check.passed), true, 'real draft locate/read/health checks stay lossless');

  const write = scenario(report, 'write_then_analyze:');
  assert.ok(write.comparisons.deltaTokens < write.comparisons.indexTokens, 'incremental delta must beat a full index reload');
  assert.ok(write.comparisons.deltaByKind.element > 0 && write.comparisons.deltaByKind.relationship > 0, 'the delta still carries the written element and relationship');
  assert.equal(write.checks.every((check) => check.passed), true);

  const cjk = scenario(report, 'digest_budget_cjk:cjk-120');
  assert.equal(cjk.checks.every((check) => check.passed), true);
  assert.ok(report.summary.findings.some((finding) => finding.id === 'digest-budget-cjk-estimate'), 'CJK budget-vs-token overshoot stays observable');
});

test('AT-qea-draft-perf-03: Paperclip multi-process/multi-turn session keeps exact recall and an explicit recovery path', async () => {
  const report = await quickReport();
  const multi = scenario(report, 'multi_turn_incremental:');
  assert.equal(multi.checks.every((check) => check.passed), true, 'every semantic edit is recalled exactly across process turns');
  assert.ok(multi.comparisons.incrementalTurnsTokens < multi.comparisons.naiveIndexEveryTurnTokens, 'change feed beats re-reading the whole package every turn');
  assert.ok(multi.comparisons.turn2DeltaTokens > 0);
  assert.ok(multi.comparisons.turn2DeltaTokens < 700, `compact multi-turn delta stays bounded (got ${multi.comparisons.turn2DeltaTokens})`);
  assert.ok(multi.comparisons.turn2DiagramSharePct < 30, `diagram membership delta is compact (got ${multi.comparisons.turn2DiagramSharePct}%)`);
  assert.ok(multi.comparisons.relayoutSemanticDeltaTokens <= multi.comparisons.relayoutFullDeltaTokens, 'includeLayout:false strips layout churn without losing semantics');
  assert.ok(multi.sidecar.files >= 1 && multi.sidecar.bytes > 0, 'task-scoped session baseline persists to the sidecar');

  const recovery = scenario(report, 'cursor_recovery:');
  assert.equal(recovery.checks.every((check) => check.passed), true, 'isolation, stale baseline and sidecar recovery all hold');
  assert.ok(recovery.comparisons.unknownBaselineTokens < 500, 'unknown baseline returns a tiny reset hint, not a full dump');
  assert.ok(recovery.comparisons.recoveryTurnTokens < 2000, 'recovery digest stays bounded');
  assert.ok(recovery.sidecar.files >= 1);

  const scaling = scenario(report, 'delta_scaling:');
  assert.equal(scaling.checks.every((check) => check.passed), true);
  assert.ok(scaling.comparisons.diagramSharePct < 30, `large-draft diagram delta is compact (got ${scaling.comparisons.diagramSharePct}%)`);
  assert.ok(scaling.comparisons.deltaTokens < 700, `large-draft compact delta stays bounded (got ${scaling.comparisons.deltaTokens})`);
  assert.ok(scaling.comparisons.deltaByKind.element > 0 && scaling.comparisons.deltaByKind.relationship > 0);

  const overhead = scenario(report, 'server_overhead:real-');
  assert.equal(overhead.checks.every((check) => check.passed), true);
  assert.ok(overhead.profile.overheadPerCallMs > 0 && overhead.profile.avgDigestMs > 0);

  assert.ok(report.summary.findings.some((finding) => finding.id === 'diagram-membership-diff-compact'));
  assert.ok(!report.summary.findings.some((finding) => finding.id === 'diagram-membership-diff-bloat'), 'full-array membership diff bloat stays fixed');
  assert.ok(report.summary.findings.some((finding) => finding.id === 'qea-per-call-schema-mdg-overhead'));
});

test('AT-qea-draft-perf-04: harness output is self-contained and isolated from the workspace draft', async () => {
  const report = await quickReport();
  const markdown = formatMarkdownTable(report);
  assert.match(markdown, /# QEA Draft Performance Evaluation/);
  assert.match(markdown, /Fixed per-turn tool schema tokens/);
  assert.match(markdown, /Checks: \d+ passed, 0 failed/);
  assert.match(markdown, /read_mode_spectrum:real-/);

  const overhead = toolSchemaOverhead();
  assert.equal(overhead.qeaTools, 7);
  assert.equal(overhead.allTools, 23);

  const fx = createRealFixture();
  try {
    assert.ok(fx.dir !== ROOT && path.isAbsolute(fx.dir) && fx.dir.includes('qea-perf-real-'));
    assert.ok(fs.existsSync(fx.file), 'fixture is a temp copy of the workspace draft');
    assert.equal(path.dirname(fx.file), fx.dir);
  } finally {
    fx.cleanup();
  }
  assert.equal(fs.existsSync(fx.dir), false, 'fixture cleanup removes the temp workspace');
});
