'use strict';

// AT: opt-in phase timing (ARGO_PHASE_TIMING=1) records per-phase durations so a
// slow tool can be attributed to a phase. Default off; the crash breadcrumb
// (mcp-phase.json) is unchanged.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  installCrashDiagnostics,
  markPhase,
} = require('../argo/scripts/graph-rag/mcpCrashDiagnostics.js');

test('AT mcp-phase-timing-01: opt-in timing appends each phase with a duration', () => {
  // GIVEN phase timing is explicitly enabled for a workspace
  const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'argo-phase-timing-'));
  process.env.ARGO_PHASE_TIMING = '1';
  try {
    installCrashDiagnostics(workspaceRoot);

    // WHEN two phases are marked
    markPhase('unit:phase-a');
    markPhase('unit:phase-b');

    // THEN the timing ledger records both phases with elapsed-since-previous
    const timingPath = path.join(workspaceRoot, '.argo', 'temp', 'mcp-phase-timings.ndjson');
    assert.equal(fs.existsSync(timingPath), true, 'timing ledger must exist when enabled');
    const rows = fs.readFileSync(timingPath, 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line));
    const phases = rows.map(row => row.phase);
    assert.ok(phases.includes('unit:phase-a'));
    assert.ok(phases.includes('unit:phase-b'));
    const second = rows.find(row => row.phase === 'unit:phase-b');
    assert.equal(typeof second.sinceLastMs, 'number');
    assert.ok(second.sinceLastMs >= 0);
    // AND the crash breadcrumb still exists (unchanged behaviour)
    assert.equal(fs.existsSync(path.join(workspaceRoot, '.argo', 'temp', 'mcp-phase.json')), true);
  } finally {
    delete process.env.ARGO_PHASE_TIMING;
    fs.rmSync(workspaceRoot, { recursive: true, force: true });
  }
});

test('AT mcp-phase-timing-02: timing is gated on ARGO_PHASE_TIMING (default off)', () => {
  const source = fs.readFileSync(
    path.join(__dirname, '..', 'argo', 'scripts', 'graph-rag', 'mcpCrashDiagnostics.js'),
    'utf8',
  );
  assert.ok(
    /ARGO_PHASE_TIMING[\s\S]{0,120}\?\s*[\s\S]{0,120}mcp-phase-timings\.ndjson[\s\S]{0,20}:\s*null/.test(source),
    'phase timing must be opt-in (null unless ARGO_PHASE_TIMING=1)',
  );
});
