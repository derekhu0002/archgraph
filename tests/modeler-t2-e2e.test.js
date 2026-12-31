'use strict';
const { menuClick, menuSelect } = require('./modeler-menu');

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const ROOT = path.resolve(__dirname, '..');
const TEMPLATE = path.join(ROOT, 'argo', 'defaults', 'EA-model-template.qea');
const modeler = require(path.join(ROOT, 'scripts', 'modeler-qea.js'));
const { createModelerService } = require(path.join(ROOT, 'scripts', 'modeler-service.js'));

function probeBrowser() {
  let pw;
  try {
    // eslint-disable-next-line global-require
    pw = require('playwright');
  } catch {
    return { ok: false, reason: 'playwright 模块不可用（未安装或加载失败）' };
  }
  let registryPath = null;
  try {
    registryPath = pw.chromium.executablePath();
  } catch {
    registryPath = null;
  }
  if (registryPath && fs.existsSync(registryPath)) {
    return { ok: true, pw, executablePath: registryPath };
  }
  const bases = [
    path.join(os.homedir(), 'AppData', 'Local', 'ms-playwright'),
    path.join(os.homedir(), '.cache', 'ms-playwright'),
  ];
  for (const base of bases) {
    if (!fs.existsSync(base)) continue;
    const dirs = fs.readdirSync(base).filter((name) => /^chromium-\d+$/.test(name)).sort().reverse();
    for (const dir of dirs) {
      for (const relative of [path.join('chrome-win64', 'chrome.exe'), path.join('chrome-linux', 'chrome'), path.join('chrome-linux64', 'chrome')]) {
        const candidate = path.join(base, dir, relative);
        if (fs.existsSync(candidate)) {
          return { ok: true, pw, executablePath: candidate };
        }
      }
    }
  }
  return { ok: false, reason: `未找到 chromium 可执行文件（registry 期望 ${registryPath || '未知'}）` };
}

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function queryDb(file, fn) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

async function startFixture(prefix, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const file = path.join(dir, 'isolated.qea');
  fs.copyFileSync(TEMPLATE, file);
  if (options.customSchema) {
    fs.cpSync(path.join(ROOT, '.argo', 'schema'), path.join(dir, '.argo', 'schema'), { recursive: true });
  }
  const context = modeler.loadModelerSchema(dir);
  const service = createModelerService({ workspaceRoot: dir, qeaPath: file, source: 'root-*.qea', host: '127.0.0.1', port: 0, context });
  const { port } = await service.start();
  const base = `http://127.0.0.1:${port}`;
  const pkg = queryDb(file, (db) => db.prepare('SELECT ea_guid FROM t_package WHERE Parent_ID=0 ORDER BY Package_ID LIMIT 1').get().ea_guid);
  return { dir, file, context, service, base, port, pkg };
}

async function waitLoaded(page) {
  await page.waitForFunction(() => {
    const info = document.getElementById('qea-info');
    return info && info.textContent.includes('数据源:');
  }, null, { timeout: 10000 });
}

async function fetchModel(base) {
  const response = await fetch(`${base}/api/modeler/model`);
  assert.equal(response.status, 200);
  return response.json();
}

async function waitForModel(base, predicate, label, timeout = 10000) {
  const started = Date.now();
  let last = null;
  while (Date.now() - started < timeout) {
    last = await fetchModel(base);
    if (predicate(last)) return last;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`timed out waiting for model condition: ${label}`);
}

async function waitFeedback(page, contains, kind) {
  await page.waitForFunction(({ text, cls }) => {
    const node = document.getElementById('feedback');
    return node && node.textContent.includes(text) && (!cls || node.classList.contains(cls));
  }, { text: contains, cls: kind || null }, { timeout: 12000 });
}

async function createViewViaUi(page, name, type = 'Logical') {
  await page.click('#view-management');
  await page.fill('#new-diagram-name', name);
  await page.selectOption('#new-diagram-type', type);
  await page.click('#btn-create-diagram');
  await waitFeedback(page, '新建视图', 'ok');
  await page.waitForFunction((viewName) => document.getElementById('canvas-hint').textContent.includes(viewName), name, { timeout: 10000 });
}

async function createElementViaUi(page, name, type, description = '') {
  if (!await page.isVisible('#new-el-name')) await menuClick(page, '#btn-new-element');
  await page.fill('#new-el-name', name);
  await page.selectOption('#new-el-type', type);
  await page.fill('#new-el-desc', description);
  await page.click('#btn-create-element');
  await waitFeedback(page, `创建元素 ${name}`, 'ok');
}

async function clickCanvasNode(page, guid) {
  const box = await page.locator(`[data-modeler-guid="${guid}"]`).boundingBox();
  assert.ok(box && box.width > 0 && box.height > 0, `canvas node ${guid} has a bounding box`);
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
}

async function selectTree(page, kind, guid) {
  await page.click('#view-management');
  const item = page.locator(`#tree .tree-item[data-guid="${guid}"][data-kind="${kind}"]`);
  await item.waitFor({ state: 'visible', timeout: 10000 });
  await item.click();
  await page.waitForFunction((targetGuid) => {
    const selected = document.querySelector(`#tree .tree-item.selected[data-guid="${targetGuid}"]`);
    return Boolean(selected);
  }, guid, { timeout: 5000 });
}

function seedCanonicalElement(file, packageGuid, name) {
  const db = new DatabaseSync(file);
  try {
    const pkg = db.prepare('SELECT Package_ID FROM t_package WHERE ea_guid=?').get(packageGuid);
    const eaGuid = `{CANON-${crypto.randomUUID().toUpperCase()}}`;
    const result = db.prepare(
      "INSERT INTO t_object (Object_Type,Name,Alias,Note,Package_ID,Stereotype,Status,ea_guid) VALUES ('Class',?,?,?,?,?,?,?)",
    ).run(name, '', 'canonical element', pkg.Package_ID, 'default_263C88_BusinessObject', 'Proposed', eaGuid);
    const objectId = Number(result.lastInsertRowid);
    db.prepare("INSERT INTO t_objectproperties (Object_ID,Property,Value,Notes,ea_guid) VALUES (?,?,?,?,?)")
      .run(objectId, 'schema_id', 'canonical-element-1', '', `{TAG-${crypto.randomUUID().toUpperCase()}}`);
    return { eaGuid, objectId };
  } finally {
    db.close();
  }
}

test('AT-modeler-t2-01：默认 schema 下 MaxGraph 画布渲染/元素与关系建模/属性联动/拖拽连线/撤销重做/投影只读', async (t) => {
  const probe = probeBrowser();
  if (!probe.ok) {
    t.skip(`浏览器环境不可用，跳过真实浏览器验收：${probe.reason}`);
    return;
  }

  const fixture = await startFixture('modeler-t2-e2e-default-');
  const { dir, file, context, service, base, pkg } = fixture;
  const sentinelDir = path.join(dir, 'design', 'KG');
  fs.mkdirSync(sentinelDir, { recursive: true });
  const sentinel = path.join(sentinelDir, 'SystemArchitecture.json');
  fs.writeFileSync(sentinel, '{"name":"sentinel","elements":[],"relationships":[],"views":[]}\n');
  const sentinelHash = sha256File(sentinel);
  const browser = await probe.pw.chromium.launch({ headless: true, executablePath: probe.executablePath });
  let page;
  try {
    page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
    const consoleErrors = [];
    const pageErrors = [];
    page.on('console', (msg) => {
      if (msg.type() !== 'error') return;
      const text = msg.text();
      if (/Failed to load resource: the server responded with a status of (400|409)/.test(text)) return;
      consoleErrors.push(text);
    });
    page.on('pageerror', (error) => pageErrors.push(error.message));
    page.on('dialog', (dialog) => { dialog.accept(); });

    await page.goto(`${base}/`);
    await waitLoaded(page);
    assert.equal(await page.locator('#new-el-type option[value="State"]').count(), 0, 'default ArchiMate schema does not declare State');
    assert.ok(await page.locator('#new-el-type option[value="Business Actor"]').count() >= 1);

    await createViewViaUi(page, 'T2 Default View', 'Logical');
    let model = await fetchModel(base);
    const diagram = model.diagrams.find((entry) => entry.name === 'T2 Default View');
    assert.ok(diagram, 'view created through UI is persisted in .qea');
    const diagramGuid = diagram.ea_guid;
    assert.equal(queryDb(file, (db) => db.prepare('SELECT Diagram_Type FROM t_diagram WHERE ea_guid=?').get(diagramGuid).Diagram_Type), 'Logical');

    await createElementViaUi(page, 'Client', 'Business Actor', 'client actor');
    await createElementViaUi(page, 'Service', 'Business Object', 'service object');
    model = await fetchModel(base);
    const client = model.elements.find((entry) => entry.name === 'Client');
    const serviceEl = model.elements.find((entry) => entry.name === 'Service');
    assert.ok(client && serviceEl, 'elements created through UI are read back from .qea');

    const dbRows = queryDb(file, (db) => ({
      client: db.prepare('SELECT Object_Type, Stereotype, Name FROM t_object WHERE ea_guid=?').get(client.ea_guid),
      service: db.prepare('SELECT Object_Type, Stereotype, Name FROM t_object WHERE ea_guid=?').get(serviceEl.ea_guid),
      rects: db.prepare(
        'SELECT o.ea_guid AS guid, d.RectLeft AS left, d.RectTop AS top, d.RectRight AS right, d.RectBottom AS bottom '
        + 'FROM t_diagramobjects d JOIN t_object o ON o.Object_ID=d.Object_ID JOIN t_diagram dg ON dg.Diagram_ID=d.Diagram_ID WHERE dg.ea_guid=?',
      ).all(diagramGuid),
    }));
    assert.equal(dbRows.client.Stereotype, context.typeMapping.elements['Business Actor'].stereotype);
    assert.equal(dbRows.service.Stereotype, context.typeMapping.elements['Business Object'].stereotype);
    for (const rect of dbRows.rects) {
      assert.ok(rect.right > rect.left && rect.top > rect.bottom, 'EA coordinate convention: left<right and top>bottom');
    }

    await page.locator(`#graph-container [data-modeler-guid="${client.ea_guid}"]`).waitFor({ state: 'visible', timeout: 10000 });
    await page.locator(`#graph-container [data-modeler-guid="${serviceEl.ea_guid}"]`).waitFor({ state: 'visible', timeout: 10000 });
    assert.ok(await page.locator('#graph-container svg').count() >= 1, 'MaxGraph SVG is mounted');
    const boxA = await page.locator(`[data-modeler-guid="${client.ea_guid}"]`).boundingBox();
    const boxB = await page.locator(`[data-modeler-guid="${serviceEl.ea_guid}"]`).boundingBox();
    const clientRect = dbRows.rects.find((rect) => rect.guid === client.ea_guid);
    const serviceRect = dbRows.rects.find((rect) => rect.guid === serviceEl.ea_guid);
    assert.ok(boxA && boxB && boxA.width > 0 && boxB.width > 0);
    assert.ok(boxB.x > boxA.x, 'element with larger EA x renders to the right');
    const screenRatio = (boxB.x - boxA.x) / boxA.width;
    const eaRatio = (serviceRect.left - clientRect.left) / (clientRect.right - clientRect.left);
    assert.ok(Math.abs(screenRatio - eaRatio) < 0.25, `geometry mapping preserves relative x ratio (screen ${screenRatio.toFixed(2)} vs EA ${eaRatio.toFixed(2)})`);

    // selection linkage: canvas click -> property panel + tree highlight
    await clickCanvasNode(page, client.ea_guid);
    await page.waitForFunction(() => document.getElementById('prop-name').value === 'Client');
    assert.equal(await page.locator(`#tree .tree-item.selected[data-guid="${client.ea_guid}"]`).count(), 1, 'canvas selection highlights tree');
    assert.equal(await page.locator('#readonly-banner').isHidden(), true);

    // edit element properties + tagged values
    await page.fill('#prop-name', 'Client Renamed');
    await page.fill('#prop-alias', 'C');
    await page.fill('#prop-status', 'Active');
    await page.fill('#shared-notes', 'updated client note');
    await page.fill('#prop-tags', 'owner=team-a\ntier=gold');
    await page.click('#btn-save-prop');
    await waitFeedback(page, '更新元素 Client Renamed', 'ok');
    const edited = queryDb(file, (db) => ({
      row: db.prepare('SELECT Name, Alias, Status, Note FROM t_object WHERE ea_guid=?').get(client.ea_guid),
      tags: db.prepare('SELECT Property, Value FROM t_objectproperties WHERE Object_ID=(SELECT Object_ID FROM t_object WHERE ea_guid=?) ORDER BY Property').all(client.ea_guid),
    }));
    assert.equal(edited.row.Name, 'Client Renamed');
    assert.equal(edited.row.Alias, 'C');
    assert.equal(edited.row.Status, 'Active');
    assert.equal(edited.row.Note, 'updated client note');
    assert.deepEqual(edited.tags.map((row) => [row.Property, row.Value]), [['owner', 'team-a'], ['tier', 'gold']]);

    // tree -> canvas selection + persisted after reload
    await page.reload();
    await waitLoaded(page);
    await selectTree(page, 'element', client.ea_guid);
    assert.equal(await page.locator('#prop-name').inputValue(), 'Client Renamed');
    assert.equal(await page.locator('#prop-alias').inputValue(), 'C');
    assert.equal(await page.locator('#prop-status').inputValue(), 'Active');
    assert.equal(await page.locator('#shared-notes').inputValue(), 'updated client note');
    assert.match(await page.locator('#prop-tags').inputValue(), /owner=team-a/);
    assert.equal(await page.locator('#prop-name').isEditable(), true);

    // view management UI rename
    await page.click('#view-management');
    await page.fill('#diagram-name', 'T2 Renamed View');
    await page.click('#btn-save-diagram');
    await waitFeedback(page, '更新视图 T2 Renamed View', 'ok');
    assert.equal(queryDb(file, (db) => db.prepare('SELECT Name FROM t_diagram WHERE ea_guid=?').get(diagramGuid).Name), 'T2 Renamed View');

    // Request Auto explicitly to exercise EA path serialization via the form.
    await menuSelect(page, '#default-connector-style', 'auto');
    await page.keyboard.press('Escape');
    await menuClick(page, '#btn-new-relationship');
    await page.selectOption('#new-rel-source', client.ea_guid);
    await page.selectOption('#new-rel-target', serviceEl.ea_guid);
    await page.selectOption('#new-rel-type', 'Association');
    await page.fill('#new-rel-name', 'uses');
    await page.click('#btn-create-relationship');
    await waitFeedback(page, '创建关系 uses', 'ok');
    model = await fetchModel(base);
    const uses = model.relationships.find((rel) => rel.name === 'uses');
    assert.ok(uses, 'relationship created through UI is persisted');
    const relDb = queryDb(file, (db) => ({
      connector: db.prepare('SELECT Name, Connector_Type, Stereotype, Start_Object_ID, End_Object_ID FROM t_connector WHERE ea_guid=?').get(uses.ea_guid),
      link: db.prepare(
        'SELECT Path, Geometry FROM t_diagramlinks WHERE DiagramID=(SELECT Diagram_ID FROM t_diagram WHERE ea_guid=?) AND ConnectorID=(SELECT Connector_ID FROM t_connector WHERE ea_guid=?)',
      ).get(diagramGuid, uses.ea_guid),
    }));
    assert.equal(relDb.connector.Name, 'uses');
    assert.equal(relDb.connector.Stereotype, context.typeMapping.relationships.Association.stereotype);
    assert.match(relDb.link.Path, /^-?\d+:-?\d+(;-?\d+:-?\d+)*$/, 'relationship route is stored in EA x:y;x:y format');
    await page.locator(`#graph-container [data-modeler-guid="${uses.ea_guid}"]`).waitFor({ state: 'visible', timeout: 10000 });

    // invalid endpoint/stereotype matrix is rejected with a readable error and no model change
    const connectorCountBefore = queryDb(file, (db) => db.prepare('SELECT COUNT(*) AS count FROM t_connector').get().count);
    await menuClick(page, '#btn-new-relationship');
    await page.selectOption('#new-rel-source', client.ea_guid);
    await page.selectOption('#new-rel-target', serviceEl.ea_guid);
    await page.locator('#new-rel-type option[value="Association"]').waitFor({ state: 'attached' });
    assert.equal(await page.locator('#new-rel-type option[value="Composition"]').count(), 0);
    await page.keyboard.press('Escape');
    const rejected = await page.request.post(base + '/api/modeler/mutations', { data: { mutations: [{
      type: 'addRelationship', diagramGuid,
      relationship: { name: 'invalid composition', type: 'Composition', sourceGuid: client.ea_guid, targetGuid: serviceEl.ea_guid },
    }] } });
    assert.equal(rejected.status(), 400);
    assert.match((await rejected.json()).error, /Composition|violates/);
    assert.equal(queryDb(file, (db) => db.prepare('SELECT COUNT(*) AS count FROM t_connector').get().count), connectorCountBefore, 'invalid relationship does not modify .qea');

    // relationship update via property panel
    await selectTree(page, 'relationship', uses.ea_guid);
    await page.waitForFunction(() => document.getElementById('prop-name').value === 'uses');
    await page.fill('#prop-name', 'serves');
    await page.fill('#shared-notes', 'updated relationship note');
    await page.fill('#prop-tags', 'contract=v2');
    await page.click('#btn-save-prop');
    await waitFeedback(page, '更新关系 serves', 'ok');
    const relEdited = queryDb(file, (db) => ({
      row: db.prepare('SELECT Name, Notes FROM t_connector WHERE ea_guid=?').get(uses.ea_guid),
      tags: db.prepare('SELECT Property, VALUE FROM t_connectortag WHERE ElementID=(SELECT Connector_ID FROM t_connector WHERE ea_guid=?)').all(uses.ea_guid),
    }));
    assert.equal(relEdited.row.Name, 'serves');
    assert.equal(relEdited.row.Notes, 'updated relationship note');
    assert.deepEqual(relEdited.tags.map((row) => [row.Property, row.VALUE]), [['contract', 'v2']]);

    // canvas drag-connect creates a relationship
    await menuClick(page, '#btn-connect-mode');
    await page.waitForFunction(() => document.getElementById('btn-connect-mode').classList.contains('active'));
    await menuSelect(page, '#connect-type', 'Association');
    const nodeA = await page.locator(`[data-modeler-guid="${client.ea_guid}"]`).boundingBox();
    const nodeB = await page.locator(`[data-modeler-guid="${serviceEl.ea_guid}"]`).boundingBox();
    const connectCountBefore = queryDb(file, (db) => db.prepare('SELECT COUNT(*) AS count FROM t_connector').get().count);
    await page.mouse.move(nodeA.x + nodeA.width / 2, nodeA.y + nodeA.height / 2);
    await page.mouse.down();
    await page.mouse.move(nodeA.x + nodeA.width / 2 + 8, nodeA.y + nodeA.height / 2 + 8, { steps: 3 });
    await page.mouse.move(nodeB.x + nodeB.width / 2, nodeB.y + nodeB.height / 2, { steps: 8 });
    await page.mouse.up();
    await page.click('#relationship-menu [data-relation="Association"]');
    await waitFeedback(page, '创建关系 Association', 'ok');
    const connectCountAfter = queryDb(file, (db) => db.prepare('SELECT COUNT(*) AS count FROM t_connector').get().count);
    assert.equal(connectCountAfter, connectCountBefore + 1, 'drag-connect creates a connector in .qea');
    await menuClick(page, '#btn-connect-mode');
    await page.waitForFunction(() => !document.getElementById('btn-connect-mode').classList.contains('active'));

    // drag element persists EA geometry
    const rectBefore = queryDb(file, (db) => ({
      left: db.prepare('SELECT RectLeft AS left FROM t_diagramobjects WHERE Diagram_ID=(SELECT Diagram_ID FROM t_diagram WHERE ea_guid=?) AND Object_ID=(SELECT Object_ID FROM t_object WHERE ea_guid=?)').get(diagramGuid, client.ea_guid).left,
    })).left;
    const dragBox = await page.locator(`[data-modeler-guid="${client.ea_guid}"]`).boundingBox();
    await page.mouse.move(dragBox.x + dragBox.width / 2, dragBox.y + dragBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(dragBox.x + dragBox.width / 2 + 90, dragBox.y + dragBox.height / 2 + 50, { steps: 8 });
    await page.mouse.up();
    await waitForModel(base, (m) => {
      const d = m.diagrams.find((entry) => entry.ea_guid === diagramGuid);
      const placed = d && d.geometry.elements.find((entry) => entry.ea_guid === client.ea_guid);
      return placed && placed.geometry && placed.geometry.left > rectBefore;
    }, 'dragged element geometry persisted');
    const movedRect = queryDb(file, (db) => db.prepare(
      'SELECT RectLeft AS left, RectTop AS top, RectRight AS right, RectBottom AS bottom FROM t_diagramobjects WHERE Diagram_ID=(SELECT Diagram_ID FROM t_diagram WHERE ea_guid=?) AND Object_ID=(SELECT Object_ID FROM t_object WHERE ea_guid=?)',
    ).get(diagramGuid, client.ea_guid));
    assert.ok(movedRect.left > rectBefore);
    assert.ok(movedRect.right > movedRect.left && movedRect.top > movedRect.bottom);

    // undo/redo for element creation persists through .qea and survives refresh
    await createElementViaUi(page, 'Temp', 'Business Role', 'temporary');
    model = await fetchModel(base);
    const temp = model.elements.find((entry) => entry.name === 'Temp');
    assert.ok(temp);
    await menuClick(page, '#btn-undo');
    await waitFeedback(page, '已撤销：创建元素 Temp', 'ok');
    assert.equal(queryDb(file, (db) => db.prepare('SELECT COUNT(*) AS count FROM t_object WHERE ea_guid=?').get(temp.ea_guid).count), 0, 'undo removes element from .qea');
    await menuClick(page, '#btn-redo');
    await waitFeedback(page, '已重做：创建元素 Temp', 'ok');
    assert.equal(queryDb(file, (db) => db.prepare('SELECT COUNT(*) AS count FROM t_object WHERE ea_guid=?').get(temp.ea_guid).count), 1, 'redo restores element in .qea');
    await page.reload();
    await waitLoaded(page);
    await page.waitForFunction((name) => document.getElementById('tree').textContent.includes(name), 'Temp');
    assert.equal(queryDb(file, (db) => db.prepare('SELECT Name FROM t_object WHERE ea_guid=?').get(temp.ea_guid).Name), 'Temp');

    // cascade delete with confirm + undo restores element, relationships and memberships
    await selectTree(page, 'element', client.ea_guid);
    await page.click('#btn-delete-prop');
    await waitFeedback(page, '删除元素 Client Renamed', 'ok');
    assert.equal(queryDb(file, (db) => db.prepare('SELECT COUNT(*) AS count FROM t_object WHERE ea_guid=?').get(client.ea_guid).count), 0);
    assert.equal(queryDb(file, (db) => db.prepare('SELECT COUNT(*) AS count FROM t_connector WHERE Start_Object_ID=(SELECT Object_ID FROM t_object WHERE Name=?) OR End_Object_ID=(SELECT Object_ID FROM t_object WHERE Name=?)').get('Client Renamed', 'Client Renamed').count), 0);
    assert.equal(queryDb(file, (db) => db.prepare('SELECT COUNT(*) AS count FROM t_connector WHERE ea_guid=?').get(uses.ea_guid).count), 0, 'cascade removes connected relationships');
    await menuClick(page, '#btn-undo');
    await waitFeedback(page, '已撤销：删除元素 Client Renamed', 'ok');
    const restored = queryDb(file, (db) => ({
      element: db.prepare('SELECT Name, Alias, Status, Note FROM t_object WHERE ea_guid=?').get(client.ea_guid),
      tags: db.prepare('SELECT Property, Value FROM t_objectproperties WHERE Object_ID=(SELECT Object_ID FROM t_object WHERE ea_guid=?)').all(client.ea_guid),
      rel: db.prepare('SELECT Name, Notes FROM t_connector WHERE ea_guid=?').get(uses.ea_guid),
      relTags: db.prepare('SELECT Property, VALUE FROM t_connectortag WHERE ElementID=(SELECT Connector_ID FROM t_connector WHERE ea_guid=?)').all(uses.ea_guid),
      member: db.prepare('SELECT COUNT(*) AS count FROM t_diagramobjects WHERE Diagram_ID=(SELECT Diagram_ID FROM t_diagram WHERE ea_guid=?) AND Object_ID=(SELECT Object_ID FROM t_object WHERE ea_guid=?)').get(diagramGuid, client.ea_guid).count,
      connectors: db.prepare('SELECT COUNT(*) AS count FROM t_connector').get().count,
    }));
    assert.equal(restored.element.Name, 'Client Renamed');
    assert.equal(restored.element.Note, 'updated client note');
    assert.deepEqual(restored.tags.map((row) => [row.Property, row.Value]), [['owner', 'team-a'], ['tier', 'gold']]);
    assert.equal(restored.rel.Name, 'serves');
    assert.deepEqual(restored.relTags.map((row) => [row.Property, row.VALUE]), [['contract', 'v2']]);
    assert.equal(restored.member, 1);
    assert.equal(restored.connectors, 2, 'uses relation and drag-connect relation are restored');

    // member remove/add through UI
    await selectTree(page, 'element', temp.ea_guid);
    await page.click('#btn-remove-from-view');
    await waitFeedback(page, '从视图移除元素 Temp', 'ok');
    assert.equal(queryDb(file, (db) => db.prepare('SELECT COUNT(*) AS count FROM t_diagramobjects WHERE Diagram_ID=(SELECT Diagram_ID FROM t_diagram WHERE ea_guid=?) AND Object_ID=(SELECT Object_ID FROM t_object WHERE ea_guid=?)').get(diagramGuid, temp.ea_guid).count), 0);
    await page.click('[data-menu-trigger="view"]');
    await page.click('[data-action="manage-members"]');
    await page.selectOption('#member-add-select', temp.ea_guid);
    await page.click('#btn-add-member');
    await waitFeedback(page, '添加元素到视图 Temp', 'ok');
    await page.keyboard.press('Escape');
    assert.equal(queryDb(file, (db) => db.prepare('SELECT COUNT(*) AS count FROM t_diagramobjects WHERE Diagram_ID=(SELECT Diagram_ID FROM t_diagram WHERE ea_guid=?) AND Object_ID=(SELECT Object_ID FROM t_object WHERE ea_guid=?)').get(diagramGuid, temp.ea_guid).count), 1);

    // canonical projection object is marked read-only in UI and rejected by the write API
    const canonical = seedCanonicalElement(file, pkg, 'Canonical Element');
    const attach = await fetch(`${base}/api/modeler/mutations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mutations: [{ type: 'addExistingElementToDiagram', diagramGuid, guid: canonical.eaGuid, geometry: { left: 40, top: 280, right: 240, bottom: 180 } }] }),
    });
    assert.equal(attach.status, 200);
    await menuClick(page, '#btn-refresh');
    await page.waitForFunction((guid) => Boolean(document.querySelector(`#tree .tree-item[data-guid="${guid}"]`)), canonical.eaGuid, { timeout: 10000 });
    await selectTree(page, 'element', canonical.eaGuid);
    assert.equal(await page.locator('#readonly-banner').isVisible(), true, 'canonical banner is visible');
    assert.equal(await page.locator('#prop-name').isDisabled(), true);
    assert.equal(await page.locator('#btn-save-prop').isDisabled(), true);
    assert.equal(await page.locator('#btn-delete-prop').isDisabled(), true);
    assert.ok(await page.isDisabled('#attributes-pane #add-attribute'));
    assert.match(await page.locator(`#tree .tree-item[data-guid="${canonical.eaGuid}"]`).innerText(), /canonical/);
    const patchCanonical = await fetch(`${base}/api/modeler/elements/${encodeURIComponent(canonical.eaGuid)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ patch: { name: 'Hacked' } }),
    });
    assert.equal(patchCanonical.status, 409);
    const deleteCanonical = await fetch(`${base}/api/modeler/elements/${encodeURIComponent(canonical.eaGuid)}`, { method: 'DELETE' });
    assert.equal(deleteCanonical.status, 409);
    assert.equal(queryDb(file, (db) => db.prepare('SELECT Name FROM t_object WHERE ea_guid=?').get(canonical.eaGuid).Name), 'Canonical Element');

    assert.equal(sha256File(sentinel), sentinelHash, 'canonical SystemArchitecture.json is never touched');
    assert.deepEqual(consoleErrors, [], 'no browser console errors');
    assert.deepEqual(pageErrors, [], 'no uncaught page errors');
  } finally {
    if (page) await page.close().catch(() => {});
    await browser.close();
    await service.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('AT-modeler-t2-02：工作区自定义 schema 下子类型/关系类型来自 schema 并写回 EA stereotype', async (t) => {
  const probe = probeBrowser();
  if (!probe.ok) {
    t.skip(`浏览器环境不可用，跳过真实浏览器验收：${probe.reason}`);
    return;
  }
  const fixture = await startFixture('modeler-t2-e2e-custom-', { customSchema: true });
  const { dir, file, context, service, base } = fixture;
  const browser = await probe.pw.chromium.launch({ headless: true, executablePath: probe.executablePath });
  let page;
  try {
    page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
    const pageErrors = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    page.on('dialog', (dialog) => { dialog.accept(); });

    await page.goto(`${base}/`);
    await waitLoaded(page);
    assert.ok(await page.locator('#new-el-type option[value="State"]').count() >= 1, 'custom schema adds State');
    assert.ok(await page.locator('#new-el-type option[value="Business Actor"]').count() >= 1, 'custom schema inherits default types');
    assert.ok(await page.locator('#new-rel-type option[value="Transition"]').count() >= 1, 'custom schema adds Transition');

    await createViewViaUi(page, 'T2 Custom View', 'State Machine');
    let model = await fetchModel(base);
    const diagram = model.diagrams.find((entry) => entry.name === 'T2 Custom View');
    assert.ok(diagram);
    const diagramGuid = diagram.ea_guid;

    await createElementViaUi(page, 'Idle', 'State');
    await createElementViaUi(page, 'Running', 'State');
    model = await fetchModel(base);
    const idle = model.elements.find((entry) => entry.name === 'Idle');
    const running = model.elements.find((entry) => entry.name === 'Running');
    assert.ok(idle && running);

    await menuClick(page, '#btn-new-relationship');
    await page.selectOption('#new-rel-source', idle.ea_guid);
    await page.selectOption('#new-rel-target', running.ea_guid);
    await page.selectOption('#new-rel-type', 'Transition');
    await page.fill('#new-rel-name', 'start');
    await page.click('#btn-create-relationship');
    await waitFeedback(page, '创建关系 start', 'ok');
    model = await fetchModel(base);
    const transition = model.relationships.find((rel) => rel.name === 'start');
    assert.ok(transition && transition.type === 'Transition');
    await page.locator(`#graph-container [data-modeler-guid="${transition.ea_guid}"]`).waitFor({ state: 'visible', timeout: 10000 });

    const db = queryDb(file, (database) => ({
      state: database.prepare('SELECT Stereotype FROM t_object WHERE ea_guid=?').get(idle.ea_guid),
      transition: database.prepare('SELECT Stereotype, Connector_Type FROM t_connector WHERE ea_guid=?').get(transition.ea_guid),
      diagram: database.prepare('SELECT Diagram_Type FROM t_diagram WHERE ea_guid=?').get(diagramGuid),
    }));
    assert.equal(db.state.Stereotype, context.typeMapping.elements.State.stereotype);
    assert.equal(db.transition.Stereotype, context.typeMapping.relationships.Transition.stereotype);
    assert.equal(db.diagram.Diagram_Type, 'State Machine');

    await selectTree(page, 'element', idle.ea_guid);
    await page.fill('#prop-tags', 'entry=init');
    await page.click('#btn-save-prop');
    await waitFeedback(page, '更新元素 Idle', 'ok');
    const tags = queryDb(file, (database) => database.prepare('SELECT Property, Value FROM t_objectproperties WHERE Object_ID=(SELECT Object_ID FROM t_object WHERE ea_guid=?)').all(idle.ea_guid));
    assert.deepEqual(tags.map((row) => [row.Property, row.Value]), [['entry', 'init']]);

    // undeclared type is rejected by the schema-driven API and never written
    const beforeCount = queryDb(file, (database) => database.prepare('SELECT COUNT(*) AS count FROM t_object').get().count);
    const rejected = await fetch(`${base}/api/modeler/mutations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mutations: [{ type: 'addElement', packageGuid: fixture.pkg, element: { name: 'Bad State', type: 'NotAType' } }] }),
    });
    assert.equal(rejected.status, 400);
    assert.match((await rejected.json()).error, /not declared by the workspace ontology/);
    assert.equal(queryDb(file, (database) => database.prepare('SELECT COUNT(*) AS count FROM t_object').get().count), beforeCount);

    // relationship delete + undo in custom schema
    await selectTree(page, 'relationship', transition.ea_guid);
    await page.click('#btn-delete-prop');
    await waitFeedback(page, '删除关系 start', 'ok');
    assert.equal(queryDb(file, (database) => database.prepare('SELECT COUNT(*) AS count FROM t_connector WHERE ea_guid=?').get(transition.ea_guid).count), 0);
    await menuClick(page, '#btn-undo');
    await waitFeedback(page, '已撤销：删除关系 start', 'ok');
    assert.equal(queryDb(file, (database) => database.prepare('SELECT Name FROM t_connector WHERE ea_guid=?').get(transition.ea_guid).Name), 'start');
    assert.equal(queryDb(file, (database) => database.prepare('SELECT Stereotype FROM t_connector WHERE ea_guid=?').get(transition.ea_guid).Stereotype), context.typeMapping.relationships.Transition.stereotype);

    assert.deepEqual(pageErrors, [], 'no uncaught page errors');
  } finally {
    if (page) await page.close().catch(() => {});
    await browser.close();
    await service.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
