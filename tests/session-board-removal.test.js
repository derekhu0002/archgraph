'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createService } = require('../scripts/ea-web-service.js');

const ROOT = path.resolve(__dirname, '..');

test('AT session-board-retired: no session board UI, HTTP API, or cache module remains', async () => {
  // GIVEN session-board interaction has been retired from the framework
  assert.equal(fs.existsSync(path.join(ROOT, 'argo', 'scripts', 'session-board.js')), false);
  const html = fs.readFileSync(path.join(ROOT, 'web', 'index.html'), 'utf8');
  const app = fs.readFileSync(path.join(ROOT, 'web', 'app.js'), 'utf8');
  const serviceSource = fs.readFileSync(path.join(ROOT, 'scripts', 'ea-web-service.js'), 'utf8');
  const styles = fs.readFileSync(path.join(ROOT, 'web', 'style.css'), 'utf8');
  for (const retiredId of ['btn-session', 'conversation-dock', 'btn-export-model', 'btn-import-model']) {
    assert.ok(!html.includes(retiredId), `${retiredId} must not be present in the UI`);
  }
  assert.ok(!app.includes('/session-boards'), 'the browser app must not call session-board APIs');
  assert.ok(!serviceSource.includes('/session-boards'), 'the local HTTP service must not expose session-board APIs');
  assert.ok(!styles.includes('conversation-dock'), 'session-board styles must be removed');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'session-board-retired-'));
  const root = path.join(tmp, 'project');
  fs.mkdirSync(path.join(root, 'design', 'KG'), { recursive: true });
  fs.writeFileSync(path.join(root, 'design', 'KG', 'SystemArchitecture.json'), JSON.stringify({
    name: 'Fixture', elements: [], relationships: [], views: [],
  }));
  const service = createService({
    root,
    host: '127.0.0.1',
    port: 0,
    searchRoots: [root],
    projectsConfigPath: path.join(tmp, 'projects.json'),
  });
  try {
    // WHEN callers request the former session-board route
    const addr = await service.start();
    const projects = (await (await fetch(`http://127.0.0.1:${addr.port}/api/projects`)).json()).projects;
    const route = `http://127.0.0.1:${addr.port}/api/projects/${projects[0].id}/session-boards`;
    const read = await fetch(route);
    const create = await fetch(route, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    // THEN neither read nor write remains supported
    assert.equal(read.status, 404);
    assert.equal(create.status, 404);
  } finally {
    await service.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
