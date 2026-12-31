'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const TEMPLATE = path.join(ROOT, 'argo', 'defaults', 'EA-model-template.qea');
const BIN = path.join(ROOT, 'bin', 'archgraph-argo.js');

test('modeler-package: package.json ships the archgraph-argo bin and modeler runtime files', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(manifest.bin['archgraph-argo'], 'bin/archgraph-argo.js');
  assert.equal(manifest.bin['argo-deploy'], 'bin/argo-deploy.js');
  assert.equal(manifest.bin['argo-init'], 'bin/argo-init.js');
  for (const required of [
    'scripts/modeler-cli.js',
    'scripts/modeler-qea.js',
    'scripts/modeler-environment.js',
    'scripts/modeler-styles.js',
    'scripts/modeler-mdg.js',
    'scripts/modeler-service.js',
    'scripts/modeler-agent-engine.js',
    'scripts/modeler-studio.js',
    'scripts/modeler-history.js',
    'scripts/modeler-write-approval.js',
    'scripts/modeler-studio-mcp.js',
    'scripts/modeler-studio-revision.js',
    'scripts/modeler-workspace.js',
    'web',
    'argo/scripts',
  ]) {
    assert.ok(manifest.files.includes(required), `package.json files must include ${required}`);
  }
  const help = spawnSync(process.execPath, [BIN, '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /modeler/);
  const modelerHelp = spawnSync(process.execPath, [BIN, 'modeler', '--help'], { encoding: 'utf8' });
  assert.equal(modelerHelp.status, 0);
  assert.match(modelerHelp.stdout, /--workspace/);
  assert.match(modelerHelp.stdout, /--qea/);
  assert.match(modelerHelp.stdout, /--no-open/);
});

test('modeler-package: npm pack file list contains the modeler service, CLI, UI, and vendored MaxGraph', () => {
  // Windows requires a command interpreter for .cmd launchers. Only pass fixed arguments.
  const windows = process.platform === 'win32';
  const args = ['pack', '--dry-run', '--ignore-scripts', '--json'];
  const result = spawnSync(windows ? 'cmd.exe' : 'npm', windows ? ['/d', '/c', 'npm.cmd', ...args] : args, {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, `npm pack --dry-run failed: ${result.stderr}`);
  const parsed = JSON.parse(result.stdout);
  const files = new Set((parsed[0]?.files || []).map((entry) => entry.path));
  for (const required of [
    'bin/archgraph-argo.js',
    'bin/argo-deploy.js',
    'bin/argo-init.js',
    'scripts/modeler-cli.js',
    'scripts/modeler-qea.js',
    'scripts/modeler-environment.js',
    'scripts/modeler-styles.js',
    'scripts/modeler-mdg.js',
    'scripts/modeler-service.js',
    'scripts/modeler-agent-engine.js',
    'scripts/modeler-studio.js',
    'scripts/modeler-history.js',
    'scripts/modeler-write-approval.js',
    'scripts/modeler-studio-mcp.js',
    'scripts/modeler-studio-revision.js',
    'scripts/modeler-workspace.js',
    'web/modeler.html',
    'web/modeler.js',
    'web/modeler-studio.js',
    'web/modeler-studio.css',
    'web/modeler-routes.js',
    'web/modeler-skins.js',
    'web/modeler-skins.css',
    'web/modeler-sketch.js',
    'web/modeler-connectors.js',
    'web/modeler-nested.js',
    'web/vendor/maxgraph/maxgraph.js',
    'argo/scripts/qea-semantic-mcp.js',
    'argo/scripts/qea-draft-target.js',
    'argo/scripts/schema-bundle.js',
    'argo/scripts/ea-mdg.js',
    'argo/scripts/ea-qea-sync-lib.js',
    'argo/scripts/ea-diagram-layout.js',
    'argo/scripts/file-lock.js',
  ]) {
    assert.ok(files.has(required), `npm pack output must include ${required}`);
  }
});

test('modeler-package: CLI reports missing .qea clearly without creating or modifying files', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'modeler-cli-error-'));
  try {
    const result = spawnSync(process.execPath, [BIN, 'modeler', '--workspace', dir, '--port', '0', '--no-open'], {
      encoding: 'utf8',
      timeout: 15000,
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /未找到 \.qea|argo-init/);
    assert.deepEqual(fs.readdirSync(dir), [], 'no lock/backup files are created on target errors');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function waitForUrl(child) {
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => reject(new Error(`modeler CLI did not start in time. stdout=${stdout} stderr=${stderr}`)), 15000);
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
      const match = stdout.match(/http:\/\/127\.0\.0\.1:(\d+)\//);
      if (match) {
        clearTimeout(timer);
        resolve({ url: match[0], stdout });
      }
    });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`modeler CLI exited early (${code}). stdout=${stdout} stderr=${stderr}`));
    });
  });
}

function stopChild(child) {
  return new Promise((resolve) => {
    if (child.exitCode !== null) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
    }, 5000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    try { child.kill('SIGTERM'); } catch { /* ignore */ }
  });
}

test('modeler-package: `archgraph-argo modeler` starts a local service backed by --workspace/--qea', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'modeler-cli-start-'));
  const file = path.join(dir, 'isolated.qea');
  fs.copyFileSync(TEMPLATE, file);
  const child = spawn(process.execPath, [BIN, 'modeler', '--workspace', dir, '--port', '0', '--no-open'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  try {
    const { url } = await waitForUrl(child);
    const infoResponse = await fetch(`${url}api/modeler/info`);
    assert.equal(infoResponse.status, 200);
    const info = await infoResponse.json();
    assert.equal(info.qeaPath, file);
    assert.equal(info.source, 'root-*.qea');
    assert.equal(info.schema.language, 'ArchiMate 3.2');
    const page = await fetch(url);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /ArchGraph Studio/);
  } finally {
    await stopChild(child);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
