'use strict';
const { menuClick, menuSelect } = require('./modeler-menu');

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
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
  try { registryPath = pw.chromium.executablePath(); } catch { registryPath = null; }
  if (registryPath && fs.existsSync(registryPath)) return { ok: true, pw, executablePath: registryPath };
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
        if (fs.existsSync(candidate)) return { ok: true, pw, executablePath: candidate };
      }
    }
  }
  return { ok: false, reason: `未找到 chromium 可执行文件（registry 期望 ${registryPath || '未知'}）` };
}

async function startFixture(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const file = path.join(dir, 'isolated.qea');
  fs.copyFileSync(TEMPLATE, file);
  if (prefix === 'modeler-browser-') require('../argo/scripts/ea-mdg').writeMdgTechnology(dir);
  const context = modeler.loadModelerSchema(dir);
  const service = createModelerService({ environmentDir:path.join(dir,"user-env"), settingsDir:dir, workspaceRoot: dir, qeaPath: file, source: 'root-*.qea', host: '127.0.0.1', port: 0, context });
  const { port } = await service.start();
  const base = `http://127.0.0.1:${port}`;
  return { dir, file, context, service, base, port };
}

async function waitLoaded(page) {
  await page.waitForFunction(() => {
    const info = document.getElementById('qea-info');
    return info && info.textContent.includes('数据源:');
  }, null, { timeout: 10000 });
  await page.waitForFunction(() => {
    const loading = document.getElementById('loading-overlay');
    return loading && loading.hidden;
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

function queryDb(file, fn) {
  const db = new DatabaseSync(file, { readOnly: true });
  try { return fn(db); } finally { db.close(); }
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

async function selectTree(page, kind, guid) {
  await page.click('#view-management');
  const item = page.locator(`#tree .tree-item[data-guid="${guid}"][data-kind="${kind}"]`);
  await item.waitFor({ state: 'visible', timeout: 10000 });
  await item.click();
  await page.waitForFunction((targetGuid) => {
    return Boolean(document.querySelector(`#tree .tree-item.selected[data-guid="${targetGuid}"]`));
  }, guid, { timeout: 5000 });
}

test('AT-modeler-t4-01：EA 风格外壳/菜单工具栏状态栏/搜索导航与主流程（建图建模、拖拽、布局、保存刷新、快捷键、撤销重做、无控制台错误）', async (t) => {
  const probe = probeBrowser();
  if (!probe.ok) {
    t.skip(`浏览器环境不可用，跳过真实浏览器验收：${probe.reason}`);
    return;
  }
  const fixture = await startFixture('modeler-t4-e2e-main-');
  const { dir, file, service, base } = fixture;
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

    // GIVEN a loaded workspace WHEN viewed at desktop width THEN the diagram has a light drafting surface and docked inspector.
    assert.equal(await page.locator('#graph-container').evaluate(node => getComputedStyle(node).backgroundColor), 'rgb(255, 255, 255)');
    assert.ok((await page.locator('#diagram-path').boundingBox()).height <= 32);
    assert.equal(await page.locator('#toolbar, #diagram-path button').count(), 0);
    assert.match(await page.textContent('#diagram-ancestors'), /isolated\.qea/);
    await menuSelect(page, '#layout-algo', 'grid');
    await menuSelect(page, '#layout-algo', 'layered');
    await page.keyboard.press('Escape');
    assert.ok(await page.locator('#overview').isVisible());
    assert.ok(await page.locator('#sheet-title').isVisible());
    // shell: menu bar, diagram path, three-column workspace, status bar
    for (const menu of ['file', 'edit', 'view', 'create', 'help']) {
      assert.equal(await page.locator(`.menu-trigger[data-menu-trigger="${menu}"]`).isVisible(), true, `menu ${menu} visible`);
    }
    for (const id of ['#diagram-path', '#left', '#right', '#graph-container', '#statusbar']) {
      assert.equal(await page.locator(id).isVisible(), true);
    }
    for (const id of ['#btn-undo', '#btn-redo', '#btn-layout', '#btn-fit', '#btn-connect-mode', '#btn-toggle-left', '#btn-toggle-right', '#btn-grid', '#btn-snap', '#btn-guides', '#btn-zoom-in', '#btn-zoom-out', '#btn-zoom-reset']) {
      assert.equal(await page.locator('.menu-dropdown ' + id).count(), 1, id);
    }
    assert.match(await page.locator('#status-file').innerText(), /isolated\.qea/, 'status bar shows current .qea path');
    assert.match(await page.locator('#save-status').innerText(), /已保存/);
    assert.equal(await page.locator('#status-schema').innerText(), 'schema: ArchiMate 3.2');
    assert.equal(await page.locator('#loading-overlay').isHidden(), true, 'loading overlay hidden after load');

    // menu behavior: open/close, path hint, shortcuts dialog, discoverable entries
    await page.click('.menu-trigger[data-menu-trigger="file"]');
    assert.equal(await page.locator('#menu-file-path').isVisible(), true);
    assert.match(await page.locator('#menu-file-path').innerText(), /isolated\.qea/);
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.querySelector('.menu.open'));
    await page.click('.menu-trigger[data-menu-trigger="help"]');
    await page.locator('#menu-help button[data-action="shortcuts"]').click();
    assert.equal(await page.locator('#dialog-backdrop').isVisible(), true, 'shortcuts dialog opens');
    assert.match(await page.locator('#dialog-body').innerText(), /Ctrl\+Z/);
    await page.click('#dialog-close');
    assert.equal(await page.locator('#dialog-backdrop').isHidden(), true);

    // GIVEN Studio is open WHEN Help is opened THEN expose the source repository and Studio branding.
    assert.match(await page.title(), /ArchGraph Studio/);
    assert.match(await page.innerText('#brand'), /ArchGraph Studio/);
    const repository = 'https://github.com/derekhu0002/archgraph';
    await menuClick(page,'#menu-help [data-action="about"]');
    assert.equal(await page.innerText('#dialog-title'),'关于 ArchGraph Studio');
    const sourceLink = page.locator('#dialog-body a');
    assert.equal(await sourceLink.getAttribute('href'), repository);
    assert.equal(await sourceLink.innerText(), repository);
    await page.click('#dialog-close');
    await page.evaluate(()=>{ window.originalOpen=window.open; window.open=(url,target,features)=>{window.sourceLink=[url,target,features];}; });
    await menuClick(page,'#menu-help [data-action="repository"]');
    assert.deepEqual(await page.evaluate(()=>window.sourceLink),[repository,'_blank','noopener,noreferrer']);
    await page.evaluate(()=>{window.open=window.originalOpen; delete window.originalOpen; delete window.sourceLink;});

    // panel collapse/restore + splitter resize
    const canvasBefore = await page.locator('#canvas-wrap').boundingBox();
    const leftBefore = await page.locator('#left').boundingBox();
    await menuClick(page, '#btn-toggle-left');
    assert.equal(await page.locator('#left').isHidden(), true, 'left panel collapses');
    assert.ok(await page.isVisible('#attributes-pane'), 'the independently pinned attributes pane stays open');
    await page.click('#attributes-pane .dock-pin');
    const canvasAfter = await page.locator('#canvas-wrap').boundingBox();
    assert.ok(canvasAfter.width > canvasBefore.width, 'canvas expands when the last left dock collapses');
    await page.locator('[data-reveal="attributes-pane"]').hover();
    await page.click('#attributes-pane .dock-pin');
    await menuClick(page, '#btn-toggle-left');
    assert.equal(await page.locator('#left').isVisible(), true, 'left panel restores');
    await menuClick(page, '#btn-toggle-right');
    assert.equal(await page.locator('#right').isHidden(), true, 'right panel collapses');
    await menuClick(page, '#btn-toggle-right');
    assert.equal(await page.locator('#right').isVisible(), true, 'right panel restores');
    const splitterBox = await page.locator('#split-left').boundingBox();
    await page.mouse.move(splitterBox.x + splitterBox.width / 2, splitterBox.y + 200);
    await page.mouse.down();
    await page.mouse.move(splitterBox.x + splitterBox.width / 2 + 70, splitterBox.y + 200, { steps: 6 });
    await page.mouse.up();
    const leftResized = await page.locator('#left').boundingBox();
    assert.ok(leftResized.width > leftBefore.width + 40, 'left splitter resizes panel width');

    // main modeling flow: create view, elements, relationship via EA-style entries
    await menuClick(page, '#btn-new-view');
    assert.equal(await page.evaluate(() => document.activeElement && document.activeElement.id), 'new-diagram-name', 'new view menu focuses name field');
    await createViewViaUi(page, 'T4 Main View', 'Logical');
    let model = await fetchModel(base);
    const diagram = model.diagrams.find((entry) => entry.name === 'T4 Main View');
    assert.ok(diagram, 'view created via UI persisted in .qea');

    await page.click('.menu-trigger[data-menu-trigger="create"]');
    await page.locator('#menu-create button[data-action="focus-new-element"]').click();
    assert.equal(await page.evaluate(() => document.activeElement && document.activeElement.id), 'new-el-name', 'create menu focuses new element form');
    await createElementViaUi(page, 'Client', 'Business Actor', 'client actor');
    await createElementViaUi(page, 'Service', 'Business Object', 'service object');
    model = await fetchModel(base);
    const client = model.elements.find((entry) => entry.name === 'Client');
    const serviceEl = model.elements.find((entry) => entry.name === 'Service');
    assert.ok(client && serviceEl);

    await menuClick(page, '#btn-new-relationship');
    await page.selectOption('#new-rel-source', client.ea_guid);
    await page.selectOption('#new-rel-target', serviceEl.ea_guid);
    await page.selectOption('#new-rel-type', 'Association');
    await page.fill('#new-rel-name', 'uses');
    await page.click('#btn-create-relationship');
    await waitFeedback(page, '创建关系 uses', 'ok');
    model = await fetchModel(base);
    const uses = model.relationships.find((rel) => rel.name === 'uses');
    assert.ok(uses, 'relationship created through UI persisted');
    await page.locator(`#graph-container [data-modeler-guid="${client.ea_guid}"]`).waitFor({ state: 'visible', timeout: 10000 });
    await page.locator(`#graph-container [data-modeler-guid="${serviceEl.ea_guid}"]`).waitFor({ state: 'visible', timeout: 10000 });

    // GIVEN a populated diagram WHEN using Pan & Zoom THEN the viewport moves and Fit restores it.
    await page.click('#map-in');
    const panTarget = page.locator(`#graph-container [data-modeler-guid="${client.ea_guid}"]`);
    // GIVEN a centered overview WHEN dragging off-center THEN both views track before release.
    const mini = page.locator('#overview');
    const mapBox = await mini.boundingBox();
    await mini.click({position:{x:mapBox.width/2,y:mapBox.height/2}});
    const viewportEdge = () => mini.evaluate(c => {
      const {data}=c.getContext('2d').getImageData(0,0,c.width,c.height);
      let left=c.width, top=c.height;
      for(let i=0;i<data.length;i+=4) {
        if(data[i+3]>150 && data[i+2]-data[i]>65) {
          left=Math.min(left,i/4%c.width);
          top=Math.min(top,Math.floor(i/4/c.width));
        }
      }
      return [left*c.clientWidth/c.width,top*c.clientHeight/c.height];
    });
    const [left,top]=await viewportEdge();
    const startBox=await panTarget.boundingBox();
    const mx=mapBox.x+mapBox.width/2-4, my=mapBox.y+mapBox.height/2-3;
    await page.mouse.move(mx,my);
    await page.mouse.down();
    for(const [dx,dy] of [[5,3],[11,6]]) {
      await page.mouse.move(mx+dx,my+dy,{steps:3});
      const [vx,vy]=await viewportEdge();
      assert.ok(Math.abs(vx-left-dx)<2 && Math.abs(vy-top-dy)<2,JSON.stringify({vx,vy,left,top,dx,dy}));
      const live=await panTarget.boundingBox();
      assert.ok(live.x<startBox.x && live.y<startBox.y);
    }
    const lastBox=await panTarget.boundingBox();
    await page.mouse.up();
    assert.deepEqual(await panTarget.boundingBox(),lastBox,'release must not recenter');
    // A press outside the rectangle centers immediately. Capture continues beyond the dock.
    await page.mouse.move(mapBox.x+2,mapBox.y+2);
    await page.mouse.down();
    const recentered=await panTarget.boundingBox();
    assert.ok(recentered.x>lastBox.x);
    await page.mouse.move(mapBox.x-8,mapBox.y-5);
    assert.ok((await panTarget.boundingBox()).x>recentered.x);
    await page.mouse.up();
    const beforePan = await panTarget.boundingBox();
    await page.locator('#overview').click({ position: { x: 20, y: 30 } });
    assert.notEqual((await panTarget.boundingBox()).x, beforePan.x);
    await page.click('#map-fit');

    // GIVEN an off-center selected element WHEN zooming THEN move it to the viewport center.
    await panTarget.click();
    const canvasBox=await page.locator('#graph-container').boundingBox();
    const anchor=await panTarget.boundingBox();
    assert.ok(Math.hypot(anchor.x+anchor.width/2-canvasBox.x-canvasBox.width/2,
      anchor.y+anchor.height/2-canvasBox.y-canvasBox.height/2)>10,'start off center');
    const checkAnchor=async action=>{
      const previous=await page.innerText('#zoom-display');
      await action();
      await page.waitForFunction(old=>document.querySelector('#zoom-display').textContent!==old,previous);
      const box=await panTarget.boundingBox();
      const viewport=await page.locator('#graph-container').boundingBox();
      for(const [axis,size] of [['x','width'],['y','height']])
        assert.ok(Math.abs(box[axis]-viewport[axis]+(box[size]-viewport[size])/2)<2, 'viewport center '+axis);
    };
    await page.mouse.move(canvasBox.x+35,canvasBox.y+35);
    await checkAnchor(()=>page.mouse.wheel(0,-100));
    await page.mouse.down({button:'middle'});
    await page.mouse.move(canvasBox.x+95,canvasBox.y+80,{steps:5});
    await page.mouse.up({button:'middle'});
    await checkAnchor(()=>page.click('#map-out'));
    await checkAnchor(()=>menuClick(page,'#btn-zoom-in'));
    await checkAnchor(()=>page.locator('#map-scale').evaluate(input=>{
      input.value=input.value==='135'?'110':'135';
      input.dispatchEvent(new Event('input'));
    }));
    await checkAnchor(()=>menuClick(page,'#btn-zoom-reset'));
    await page.click('#map-fit');

    // menu zoom / grid / snap / guides / export
    const zoomBefore = await page.locator('#zoom-display').innerText();
    await menuClick(page, '#btn-zoom-in');
    await page.waitForFunction((prev) => document.getElementById('zoom-display').textContent !== prev, zoomBefore);
    await menuClick(page, '#btn-zoom-reset');
    await page.waitForFunction(() => document.getElementById('zoom-display').textContent === '100%');
    await menuClick(page, '#btn-fit');
    const panCanvasBox = await page.locator('#canvas-wrap').boundingBox();
    const panNodeBefore = await page.locator(`[data-modeler-guid="${client.ea_guid}"]`).boundingBox();
    const panHintBox = await page.locator('#canvas-hint').boundingBox();
    const panNodeBoxes = [];
    for (const loc of await page.locator('#graph-container [data-modeler-kind="element"]').all()) {
      const box = await loc.boundingBox();
      if (box) panNodeBoxes.push(box);
    }
    const overlaps = (x, y, box) => box && x >= box.x - 8 && x <= box.x + box.width + 8 && y >= box.y - 8 && y <= box.y + box.height + 8;
    const panCandidates = [
      [panCanvasBox.x + panCanvasBox.width - 50, panCanvasBox.y + 70],
      [panCanvasBox.x + panCanvasBox.width - 50, panCanvasBox.y + panCanvasBox.height - 70],
      [panCanvasBox.x + panCanvasBox.width / 2, panCanvasBox.y + panCanvasBox.height - 60],
      [panCanvasBox.x + 60, panCanvasBox.y + 60],
    ];
    const panPoint = panCandidates.find(([x, y]) => !overlaps(x, y, panHintBox) && !panNodeBoxes.some((box) => overlaps(x, y, box))) || panCandidates[0];
    const panStartX = panPoint[0];
    const panStartY = panPoint[1];
    await page.mouse.move(panStartX, panStartY);
    await page.mouse.down({ button: 'middle' });
    await page.mouse.move(panStartX + 55, panStartY - 35, { steps: 8 });
    await page.mouse.up({ button: 'middle' });
    const panNodeAfter = await page.locator(`[data-modeler-guid="${client.ea_guid}"]`).boundingBox();
    assert.ok(Math.abs(panNodeAfter.x - panNodeBefore.x) > 5 || Math.abs(panNodeAfter.y - panNodeBefore.y) > 5, 'middle-dragging blank canvas pans the view');
    await menuClick(page, '#btn-fit');
    // GIVEN a dotted sheet WHEN zooming out THEN fade the dots without disabling snapping.
    const gridAt=async value=>page.evaluate(value=>{
      const slider=document.querySelector('#map-scale');
      slider.value=value;
      slider.dispatchEvent(new Event('input'));
      return getComputedStyle(document.querySelector('#graph-container')).backgroundImage;
    },value);
    const fullGrid=await gridAt(100);
    assert.match(fullGrid,/rgb\(168, 183, 198\)/);
    assert.match(await gridAt(50),/rgba\(168, 183, 198, 0\.1/);
    assert.equal(await gridAt(25),'none');
    assert.equal(await gridAt(10),'none');
    assert.ok(await page.locator('#btn-snap').evaluate(n=>n.classList.contains('active')));
    assert.equal(await gridAt(100),fullGrid);
    await menuClick(page, '#btn-fit');
    // GIVEN the default dotted sheet WHEN toggled off THEN the grid disappears.
    assert.equal(await page.locator('#graph-container').evaluate(node => node.classList.contains('grid-on')), true);
    await menuClick(page, '#btn-grid');
    assert.equal(await page.locator('#graph-container').evaluate(node => node.classList.contains('grid-on')), false);
    await menuClick(page, '#btn-grid');
    assert.equal(await page.locator('#graph-container').evaluate((node) => node.classList.contains('grid-on')), true, 'grid overlay enabled');
    assert.equal(await page.locator('#btn-grid').evaluate((node) => node.classList.contains('active')), true);
    await menuClick(page, '#btn-grid');
    assert.equal(await page.locator('#graph-container').evaluate((node) => node.classList.contains('grid-on')), false);
    await menuClick(page, '#btn-snap');
    assert.equal(await page.locator('#btn-snap').evaluate((node) => node.classList.contains('active')), false, 'snap toggle off');
    await menuClick(page, '#btn-snap');
    assert.equal(await page.locator('#btn-snap').evaluate((node) => node.classList.contains('active')), true, 'snap toggle on');
    await menuClick(page, '#btn-guides');
    assert.equal(await page.locator('#btn-guides').evaluate((node) => node.classList.contains('active')), false, 'guides toggle off');
    await menuClick(page, '#btn-guides');
    await menuClick(page, '#btn-export');
    await waitFeedback(page, '模型已导出 JSON', 'ok');

    // relationship editing via property panel
    await selectTree(page, 'relationship', uses.ea_guid);
    await page.fill('#shared-notes', 'relationship note from T4');
    await page.click('#btn-save-prop');
    await waitFeedback(page, '更新关系 uses', 'ok');
    assert.equal(queryDb(file, (db) => db.prepare('SELECT Notes FROM t_connector WHERE ea_guid=?').get(uses.ea_guid).Notes), 'relationship note from T4');

    // selection linkage: canvas -> properties + tree + member list; tree -> canvas marker
    const clientBox = await page.locator(`[data-modeler-guid="${client.ea_guid}"]`).boundingBox();
    assert.ok(clientBox && clientBox.width > 0);
    await page.mouse.click(clientBox.x + clientBox.width / 2, clientBox.y + clientBox.height / 2);
    await page.waitForFunction(() => document.getElementById('prop-name').value === 'Client');
    assert.equal(await page.locator(`#tree .tree-item.selected[data-guid="${client.ea_guid}"]`).count(), 1, 'canvas selection highlights tree');
    assert.equal(await page.locator(`#member-list li.selected`).count(), 1, 'canvas selection highlights member list');
    assert.match(await page.locator('#status-selection').innerText(), /Client/);
    await selectTree(page, 'element', serviceEl.ea_guid);
    await page.waitForFunction((guid) => {
      const node = document.querySelector(`#graph-container [data-modeler-guid="${guid}"]`);
      return node && node.getAttribute('data-modeler-selected') === 'true';
    }, serviceEl.ea_guid, { timeout: 5000 });
    assert.equal(await page.locator('#prop-name').inputValue(), 'Service');

    // drag element persists EA geometry and snaps to 20px grid
    const rectBefore = queryDb(file, (db) => db.prepare(
      'SELECT RectLeft AS left, RectTop AS top FROM t_diagramobjects WHERE Diagram_ID=(SELECT Diagram_ID FROM t_diagram WHERE ea_guid=?) AND Object_ID=(SELECT Object_ID FROM t_object WHERE ea_guid=?)',
    ).get(diagram.ea_guid, client.ea_guid));
    const dragBox = await page.locator(`[data-modeler-guid="${client.ea_guid}"]`).boundingBox();
    await page.mouse.move(dragBox.x + dragBox.width / 2, dragBox.y + dragBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(dragBox.x + dragBox.width / 2 + 97, dragBox.y + dragBox.height / 2 + 63, { steps: 10 });
    await page.mouse.up();
    await waitForModel(base, (m) => {
      const d = m.diagrams.find((entry) => entry.ea_guid === diagram.ea_guid);
      const placed = d && d.geometry.elements.find((entry) => entry.ea_guid === client.ea_guid);
      return placed && placed.geometry && placed.geometry.left !== rectBefore.left;
    }, 'dragged element geometry persisted');
    const moved = queryDb(file, (db) => db.prepare(
      'SELECT RectLeft AS left, RectTop AS top, RectRight AS right, RectBottom AS bottom FROM t_diagramobjects WHERE Diagram_ID=(SELECT Diagram_ID FROM t_diagram WHERE ea_guid=?) AND Object_ID=(SELECT Object_ID FROM t_object WHERE ea_guid=?)',
    ).get(diagram.ea_guid, client.ea_guid));
    assert.ok(moved.left > rectBefore.left, 'drag moved element');
    assert.equal(Math.abs(moved.left % 20), 0, 'snapped left coordinate is a 20px multiple');
    assert.equal(Math.abs(moved.top % 20), 0, 'snapped top coordinate is a 20px multiple');
    assert.ok(moved.right > moved.left && moved.top > moved.bottom);

    // auto layout through menu
    await menuClick(page, '#btn-layout');
    await waitFeedback(page, '自动布局 (layered)', 'ok');
    model = await fetchModel(base);
    assert.equal(model.diagrams.find((entry) => entry.ea_guid === diagram.ea_guid).geometry.elements.length, 2);

    // save status + field-level validation + toasts
    await selectTree(page, 'element', client.ea_guid);
    await page.fill('#prop-name', '');
    await page.click('#btn-save-prop');
    await waitFeedback(page, '名称不能为空', 'error');
    assert.equal(await page.locator('#prop-name').getAttribute('aria-invalid'), 'true', 'validation marks invalid field');
    assert.equal(await page.evaluate(() => document.activeElement && document.activeElement.id), 'prop-name', 'validation focuses offending field');
    assert.ok(await page.locator('#toast-container .toast.error').count() >= 1, 'error toast shown');
    await page.fill('#prop-name', 'Client Edited');
    assert.match(await page.locator('#save-status').innerText(), /未保存修改/, 'dirty indicator shows unsaved form edit');
    await page.fill('#prop-tags', 'not-a-pair');
    await page.click('#btn-save-prop');
    await waitFeedback(page, '标签属性格式应为 key=value', 'error');
    assert.equal(await page.locator('#prop-tags').getAttribute('aria-invalid'), 'true');
    assert.equal(await page.evaluate(() => document.activeElement && document.activeElement.id), 'prop-tags');
    await page.fill('#prop-tags', 'owner=team-a');
    await page.click('#btn-save-prop');
    await waitFeedback(page, '更新元素 Client Edited', 'ok');
    assert.match(await page.locator('#save-status').innerText(), /已保存/, 'saved indicator after save');
    assert.ok(await page.locator('#toast-container .toast.ok').count() >= 1, 'success toast shown');
    assert.equal(queryDb(file, (db) => db.prepare('SELECT Name FROM t_object WHERE ea_guid=?').get(client.ea_guid).Name), 'Client Edited');

    // reload persistence
    await page.reload();
    await waitLoaded(page);
    await page.waitForFunction(() => document.getElementById('canvas-hint').textContent.length > 0);
    await page.waitForFunction((guid) => Boolean(document.querySelector(`#tree .tree-item[data-guid="${guid}"]`)), client.ea_guid, { timeout: 10000 });
    await selectTree(page, 'element', client.ea_guid);
    assert.equal(await page.locator('#prop-name').inputValue(), 'Client Edited', 'edited element name persists after reload');
    assert.match(await page.locator('#prop-tags').inputValue(), /owner=team-a/);

    // keyboard undo/redo, delete, Esc
    await createElementViaUi(page, 'Temp Undo', 'Business Role', 'temporary');
    model = await fetchModel(base);
    const temp = model.elements.find((entry) => entry.name === 'Temp Undo');
    assert.ok(temp);
    await page.keyboard.press('Control+z');
    await waitFeedback(page, '已撤销：创建元素 Temp Undo', 'ok');
    assert.equal(queryDb(file, (db) => db.prepare('SELECT COUNT(*) AS count FROM t_object WHERE ea_guid=?').get(temp.ea_guid).count), 0, 'Ctrl+Z undoes creation in .qea');
    await page.keyboard.press('Control+y');
    await waitFeedback(page, '已重做：创建元素 Temp Undo', 'ok');
    assert.equal(queryDb(file, (db) => db.prepare('SELECT COUNT(*) AS count FROM t_object WHERE ea_guid=?').get(temp.ea_guid).count), 1, 'Ctrl+Y redoes creation in .qea');
    await page.keyboard.press('Control+z');
    await waitFeedback(page, '已撤销：创建元素 Temp Undo', 'ok');
    await page.keyboard.press('Control+Shift+z');
    await waitFeedback(page, '已重做：创建元素 Temp Undo', 'ok');
    await selectTree(page, 'element', temp.ea_guid);
    await page.keyboard.press('Delete');
    await waitFeedback(page, '删除元素 Temp Undo', 'ok');
    assert.equal(queryDb(file, (db) => db.prepare('SELECT COUNT(*) AS count FROM t_object WHERE ea_guid=?').get(temp.ea_guid).count), 0, 'Delete key deletes selected element');
    await selectTree(page, 'element', client.ea_guid);
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => document.getElementById('props-form').hidden);
    assert.match(await page.locator('#status-selection').innerText(), /视图|未选中/);

    // context menu on canvas node and empty canvas
    const ctxBox = await page.locator(`[data-modeler-guid="${client.ea_guid}"]`).boundingBox();
    await page.mouse.click(ctxBox.x + ctxBox.width / 2, ctxBox.y + ctxBox.height / 2, { button: 'right' });
    assert.equal(await page.locator('#context-menu').isVisible(), true, 'canvas context menu opens');
    assert.match(await page.locator('#context-menu').innerText(), /元素/);
    await page.locator('#context-menu button[data-context-action="focus-property"]').click();
    assert.equal(await page.evaluate(() => document.activeElement && document.activeElement.id), 'prop-name', 'context menu edit focuses property field');
    const canvasWrapBox = await page.locator('#canvas-wrap').boundingBox();
    await page.mouse.click(canvasWrapBox.x + 30, canvasWrapBox.y + canvasWrapBox.height - 40, { button: 'right' });
    assert.equal(await page.locator('#context-menu').isVisible(), true, 'empty canvas context menu opens');
    assert.match(await page.locator('#context-menu').innerText(), /自动布局与布线/);
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#context-menu').isHidden(), true);

    // marquee multi-select (Shift+drag on blank canvas)
    await page.keyboard.press('Escape');
    const boxes = [];
    for (const guid of [client.ea_guid, serviceEl.ea_guid]) {
      const box = await page.locator(`[data-modeler-guid="${guid}"]`).boundingBox();
      assert.ok(box && box.width > 0 && box.height > 0);
      boxes.push(box);
    }
    const minX = Math.min(...boxes.map((box) => box.x));
    const minY = Math.min(...boxes.map((box) => box.y));
    const maxRight = Math.max(...boxes.map((box) => box.x + box.width));
    const maxBottom = Math.max(...boxes.map((box) => box.y + box.height));
    const startX = Math.max(canvasWrapBox.x + 6, minX - 18);
    const startY = Math.max(canvasWrapBox.y + 6, minY - 18);
    const endX = Math.min(canvasWrapBox.x + canvasWrapBox.width - 6, maxRight + 18);
    const endY = Math.min(canvasWrapBox.y + canvasWrapBox.height - 6, maxBottom + 18);
    await page.keyboard.down('Shift');
    await page.mouse.move(startX, startY);
    await page.mouse.down();
    await page.mouse.move((startX + endX) / 2, (startY + endY) / 2, { steps: 4 });
    assert.equal(await page.locator('#marquee-overlay').isVisible(), true, 'marquee overlay visible while dragging');
    await page.mouse.move(endX, endY, { steps: 6 });
    await page.mouse.up();
    await page.keyboard.up('Shift');
    await page.waitForFunction(() => document.getElementById('status-selection').textContent.includes('已选 2 个对象'), null, { timeout: 5000 });
    assert.equal(await page.locator('#graph-container [data-modeler-selected="true"]').count(), 2, 'marquee selects two nodes');

    // drag-connect mode with clear overlay / source / target feedback
    await page.keyboard.press('Escape');
    await menuClick(page, '#btn-connect-mode');
    assert.equal(await page.locator('#btn-connect-mode').evaluate((node) => node.classList.contains('active')), true);
    assert.equal(await page.locator('#canvas-wrap').evaluate((node) => node.classList.contains('connect-mode')), true);
    assert.match(await page.locator('#status-mode').innerText(), /连线模式/);
    await menuSelect(page, '#connect-type', 'Association');
    const nodeA = await page.locator(`[data-modeler-guid="${client.ea_guid}"]`).boundingBox();
    const nodeB = await page.locator(`[data-modeler-guid="${serviceEl.ea_guid}"]`).boundingBox();
    const connectorCountBefore = queryDb(file, (db) => db.prepare('SELECT COUNT(*) AS count FROM t_connector').get().count);
    await page.mouse.move(nodeA.x + nodeA.width / 2, nodeA.y + nodeA.height / 2);
    await page.mouse.down();
    await page.mouse.move(nodeA.x + nodeA.width / 2 + 10, nodeA.y + nodeA.height / 2 + 8, { steps: 3 });
    assert.equal(await page.locator('#connect-overlay').isVisible(), true, 'connect line overlay visible during drag');
    assert.equal(await page.locator(`[data-modeler-guid="${client.ea_guid}"]`).getAttribute('data-modeler-connect-source'), 'true', 'source node marked during connect');
    await page.mouse.move(nodeB.x + nodeB.width / 2, nodeB.y + nodeB.height / 2, { steps: 8 });
    assert.equal(await page.locator('#connect-target-ring').isVisible(), true, 'target ring highlights drop target');
    await page.mouse.up();
    await page.click('#relationship-menu [data-relation="Association"]');
    await waitFeedback(page, '创建关系 Association', 'ok');
    assert.equal(queryDb(file, (db) => db.prepare('SELECT COUNT(*) AS count FROM t_connector').get().count), connectorCountBefore + 1, 'drag-connect creates connector in .qea');
    await menuClick(page, '#btn-connect-mode');
    assert.equal(await page.locator('#btn-connect-mode').evaluate((node) => node.classList.contains('active')), false);

    // search and navigation across elements / relationships / diagrams + quick switch + recent
    await page.click('#model-search');
    await page.fill('#model-search', 'Client Edited');
    await page.waitForFunction(() => document.querySelectorAll('#search-results button[data-search-kind]').length >= 1);
    assert.equal(await page.locator('#search-results button[data-search-kind="element"]').count(), 1);
    await page.locator('#search-results button[data-search-kind="element"]').first().click();
    await page.waitForFunction(() => document.getElementById('prop-name').value === 'Client Edited');
    assert.equal(await page.locator('#search-results').isHidden(), true, 'search results close after navigation');

    await page.fill('#model-search', 'uses');
    await page.waitForFunction(() => document.querySelectorAll('#search-results button[data-search-kind="relationship"]').length >= 1);
    await page.locator('#search-results button[data-search-kind="relationship"]').first().click();
    await page.waitForFunction(() => document.getElementById('prop-kind').value === 'relationship');
    assert.equal(await page.locator('#prop-name').inputValue(), 'uses');

    // quick diagram switch + recent list
    await menuClick(page, '#btn-new-view');
    await createViewViaUi(page, 'T4 Second View', 'Logical');
    await page.waitForFunction(() => document.getElementById('diagram-quick-switch').options.length >= 2);
    const firstLocator = diagram.ea_guid;
    await page.selectOption('#diagram-quick-switch', firstLocator);
    await page.waitForFunction((name) => document.getElementById('canvas-hint').textContent.includes(name), 'T4 Main View');
    assert.ok(await page.locator('#recent-views li').count() >= 2, 'recent views list tracks opened diagrams');
    await page.click('#view-project');
    assert.match(await page.locator('#views').innerText(), /T4 Second View/);

    await page.fill('#model-search', 'T4 Second View');
    await page.waitForFunction(() => document.querySelectorAll('#search-results button[data-search-kind="diagram"]').length >= 1);
    await page.locator('#search-results button[data-search-kind="diagram"]').first().click();
    await page.waitForFunction(() => document.getElementById('canvas-hint').textContent.includes('T4 Second View'));

    assert.deepEqual(consoleErrors, [], 'no browser console errors');
    assert.deepEqual(pageErrors, [], 'no uncaught page errors');
  } finally {
    if (page) await page.close().catch(() => {});
    await browser.close();
    await service.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('AT-modeler-t4-02：窄屏下三栏可折叠/可用，面板与画布保持操作能力且无控制台错误', async (t) => {
  const probe = probeBrowser();
  if (!probe.ok) {
    t.skip(`浏览器环境不可用，跳过真实浏览器验收：${probe.reason}`);
    return;
  }
  const fixture = await startFixture('modeler-t4-e2e-narrow-');
  const { dir, service, base } = fixture;
  const browser = await probe.pw.chromium.launch({ headless: true, executablePath: probe.executablePath });
  let page;
  try {
    page = await browser.newPage({ viewport: { width: 840, height: 760 } });
    const consoleErrors = [];
    const pageErrors = [];
    page.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });
    page.on('pageerror', (error) => pageErrors.push(error.message));
    page.on('dialog', (dialog) => { dialog.accept(); });

    await page.goto(`${base}/`);
    await waitLoaded(page);
    assert.equal(await page.locator('body').evaluate((node) => node.classList.contains('left-collapsed')), true, 'narrow screen starts with left panel collapsed');
    assert.equal(await page.locator('body').evaluate((node) => node.classList.contains('right-collapsed')), true, 'narrow screen starts with right panel collapsed');
    const narrowCanvas = await page.locator('#canvas-wrap').boundingBox();
    assert.ok(narrowCanvas && narrowCanvas.width > 500, 'canvas fills narrow workspace');
    assert.equal(await page.locator('#diagram-path').isVisible(), true);
    assert.equal(await page.locator('#statusbar').isVisible(), true);

    await menuClick(page, '#btn-toggle-left');
    assert.equal(await page.locator('#left').isVisible(), true, 'left drawer opens on narrow screen');
    await page.click('#view-management');
    await page.fill('#new-diagram-name', 'Narrow View');
    await page.click('#btn-create-diagram');
    await waitFeedback(page, '新建视图', 'ok');
    await page.waitForFunction(() => document.getElementById('canvas-hint').textContent.includes('Narrow View'));
    await menuClick(page, '#btn-toggle-left');
    assert.equal(await page.locator('#left').isHidden(), true);

    await menuClick(page, '#btn-toggle-right');
    assert.equal(await page.locator('#right').isVisible(), true, 'right drawer opens on narrow screen');
    await menuClick(page, '#btn-new-element');
    await page.fill('#new-el-name', 'Narrow Element');
    await page.selectOption('#new-el-type', 'Business Actor');
    await page.click('#btn-create-element');
    await waitFeedback(page, '创建元素 Narrow Element', 'ok');
    await menuClick(page, '#btn-toggle-right');
    assert.equal(await page.locator('#right').isHidden(), true);
    await page.locator('#graph-container [data-modeler-guid]').first().waitFor({ state: 'visible', timeout: 10000 });
    await menuClick(page, '#btn-fit');
    assert.equal(await page.locator('#loading-overlay').isHidden(), true);

    assert.deepEqual(consoleErrors, [], 'no browser console errors on narrow screen');
    assert.deepEqual(pageErrors, [], 'no uncaught page errors on narrow screen');
  } finally {
    if (page) await page.close().catch(() => {});
    await browser.close();
    await service.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('AT-modeler-t4-03：工具箱搜索、缩放后拖放定位、撤销重做与持久化', async (t) => {
  const probe = probeBrowser();
  if (!probe.ok) return t.skip(probe.reason);
  const { dir, service, base } = await startFixture('modeler-toolbox-');
  const browser = await probe.pw.chromium.launch({ headless: true, executablePath: probe.executablePath });
  try {
    // GIVEN a writable empty diagram at a non-default zoom.
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(base);
    await waitLoaded(page);
    await createViewViaUi(page, 'Toolbox View');
    assert.equal(await page.innerText('#zoom-display'), '100%');
    await page.click('#toolbox-tab');
    await page.fill('#toolbox-search', '应用组件');
    const tool = page.locator('#toolbox-list button:visible');
    assert.equal(await tool.count(), 1);
    assert.equal(await tool.getAttribute('data-type'), 'Application Component');
    await menuClick(page, '#btn-zoom-in');
    const scale = await page.innerText('#zoom-display');
    const target = page.locator('#graph-container');
    const bounds = await target.boundingBox();
    // WHEN dropping at a known canvas position.
    await tool.dragTo(target, { targetPosition: { x: 260, y: 220 } });
    await waitFeedback(page, '创建元素', 'ok');
    // THEN the new QEA node is centered on the snapped drop point without changing zoom.
    const diagram = model => model.diagrams.find(d => d.name === 'Toolbox View');
    const model = await fetchModel(base);
    const [placed] = diagram(model).geometry.elements;
    assert.equal(model.elements.find(e => e.ea_guid === placed.ea_guid).type, 'Application Component');
    const box = await page.locator(`[data-modeler-guid="${placed.ea_guid}"]`).boundingBox();
    assert.equal(await page.innerText('#zoom-display'), scale);
    assert.ok(Math.abs(box.x + box.width / 2 - bounds.x - 260) < 16);
    assert.ok(Math.abs(box.y + box.height / 2 - bounds.y - 220) < 16);
    await menuClick(page, '#btn-undo');
    await waitForModel(base, m => !diagram(m).geometry.elements.length, 'undo toolbox');
    await menuClick(page, '#btn-redo');
    await waitForModel(base, m => diagram(m).geometry.elements.length === 1, 'redo toolbox');
    await page.reload();
    await waitLoaded(page);
    assert.deepEqual(diagram(await fetchModel(base)).geometry.elements[0].geometry, placed.geometry);
    await page.fill('#toolbox-search', 'Application Component');
    assert.equal(await tool.count(), 1);
    await page.click('#toolbox-groups');
    assert.equal(await tool.count(), 0);
    await page.click('#toolbox-groups');
    assert.equal(await tool.count(), 1);
    await page.click('#toolbox-close');
    assert.ok(await page.isHidden('#toolbox'));
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    await service.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('AT-modeler-t4-04：快速连接候选菜单、取消、工具箱关系与撤销', async t => {
  const probe = probeBrowser();
  if (!probe.ok) return t.skip(probe.reason);
  const { dir, file, service, base } = await startFixture('modeler-quick-link-');
  const browser = await probe.pw.chromium.launch({ headless: true, executablePath: probe.executablePath });
  try {
    // GIVEN two elements in an isolated working diagram.
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.setDefaultTimeout(9000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(base + '/?toolbox=1');
    await waitLoaded(page);
    await createViewViaUi(page, 'Quick Link');
    const canvas = page.locator('#graph-container');
    const tool = page.locator('#toolbox-list [data-type="Application Component"]');
    for (const [i, x] of [150, 440].entries()) {
      await tool.dragTo(canvas, { targetPosition: { x, y: 200 } });
      await waitFeedback(page, '创建元素 应用组件' + (i + 1), 'ok');
    }
    const nodes = canvas.locator('[data-modeler-kind="element"]');
    const count = () => queryDb(file, db => db.prepare('SELECT COUNT(*) AS n FROM t_connector').get().n);
    const original = count();
    assert.equal(await page.inputValue('#connect-type'), '');
    const defaults = page.locator('#default-connector-style');
    assert.equal(await defaults.inputValue(), 'custom');
    const newest = () => queryDb(file, db => db.prepare(
      'SELECT l.Style,l.Path FROM t_diagramlinks l ORDER BY l.ConnectorID DESC LIMIT 1').get());
    const center = async locator => {
      const rect = await locator.boundingBox();
      return [rect.x + rect.width / 2, rect.y + rect.height / 2];
    };
    const connect = async start => {
      await page.mouse.move(...await center(start));
      await page.mouse.down();
      await page.mouse.move(...await center(nodes.nth(1)), { steps: 10 });
      await page.mouse.up();
    };
    const quick = async () => {
      await page.mouse.click(...await center(nodes.first()));
      await page.locator('#quick-link').waitFor();
      await connect(page.locator('#quick-link'));
      await page.locator('#relationship-menu [data-relation="Association"]').waitFor();
    };
    // GIVEN ordinary move mode WHEN dropped on another node THEN offer a link without moving.
    const before = await center(nodes.first());
    await connect(nodes.first());
    await page.locator('#relationship-menu [data-relation="Association"]').waitFor();
    await page.keyboard.press('Escape');
    assert.deepEqual(await center(nodes.first()), before);
    assert.equal(count(), original);
    // WHEN releasing the arrow THEN selection is deferred, and Escape writes nothing.
    await quick();
    assert.ok(await page.locator('#relationship-menu [data-relation="Assignment"]').count() === 0);
    assert.equal(count(), original);
    await page.keyboard.press('Escape');
    assert.ok(await page.isHidden('#relationship-menu'));
    assert.equal(count(), original);
    await quick();
    await page.click('#relationship-menu [data-relation="Association"]');
    await waitFeedback(page, '创建关系 Association', 'ok');
    assert.equal(count(), original + 1);
    const model = await fetchModel(base);
    const relation = model.relationships.find(r => r.name === 'Association' && r.source_id === model.elements.find(e => e.name === '应用组件1').ea_guid);
    assert.equal(relation.target_id, model.elements.find(e => e.name === '应用组件2').ea_guid);
    assert.match(newest().Style, /(?:^|;)Mode=3(?:;|$)/i);
    assert.doesNotMatch(newest().Style, /(?:^|;)TREE=[^;]+/i);
    assert.equal(newest().Path || '', '', 'Custom starts without bends');
    // WHEN changing the new-link preference THEN existing geometry is untouched.
    const previous = newest();
    for (const value of ['auto', 'orthogonal-rounded', 'orthogonal-square', 'custom', 'direct']) {
      await menuSelect(page, '#default-connector-style', value);
      assert.equal(await defaults.inputValue(), value);
    }
    await page.keyboard.press('Escape');
    assert.deepEqual(newest(), previous);
    await menuClick(page, '#btn-undo');
    await waitFeedback(page, '已撤销', 'ok');
    assert.equal(count(), original);
    // WHEN a relationship is explicitly armed THEN the popup still requires confirmation.
    await page.fill('#toolbox-search', '关联');
    await page.click('#toolbox-list [data-relation="Association"]');
    await connect(nodes.first());
    await page.locator('#relationship-menu [data-relation="Association"]').waitFor();
    assert.equal(count(), original);
    await page.click('#relationship-menu [data-relation="Association"]');
    await waitFeedback(page, '完成：创建关系 Association', 'ok');
    assert.equal(count(), original + 1);
    assert.ok(await page.isHidden('#relationship-menu'));
    assert.match(newest().Style, /(?:^|;)Mode=1(?:;|$)/i);
    await page.reload();
    await waitLoaded(page);
    assert.equal(await defaults.inputValue(), 'direct');
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    await service.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('AT-modeler-t4-05：浏览器新建包、包内元素及包图和元素图', async t => {
  const probe = probeBrowser();
  if (!probe.ok) return t.skip(probe.reason);
  const { dir, file, service, base } = await startFixture('modeler-browser-');
  const browser = await probe.pw.chromium.launch({ headless: true, executablePath: probe.executablePath });
  try {
    // GIVEN the EA model root WHEN creating children through its browser menu.
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.setDefaultTimeout(8000);
    await page.goto(base);
    await waitLoaded(page);
    const row = name => page.locator('#views .browser-node').filter({ hasText: name }).first();
    const create = async (parent, kind, name) => {
      await parent.click({ button: 'right' });
      await page.click('#context-menu [data-create="' + kind + '"]');
      if (kind === 'package') assert.ok(await page.locator('#browser-type').isHidden());
      if (kind === 'diagram') assert.equal(await page.locator('#browser-type option').count(), 1);
      await page.fill('#browser-name', name);
      await page.click('#browser-save');
      await row(name).waitFor();
      await page.locator('#browser-dialog').waitFor({ state: 'hidden' });
    };
    const root = page.locator('#views .browser-node').first();
    await root.click({ button: 'right' });
    await page.click('#context-menu [data-create="package"]');
    await page.fill('#browser-name', 'With Diagram');
    await page.check('#package-diagram');
    assert.equal(await page.locator('#browser-type option').count(), 1);
    await page.click('#browser-save');
    await page.locator('#views [data-kind="diagram"]').filter({ hasText: 'With Diagram' }).waitFor();
    await menuClick(page, '#btn-undo');
    await row('With Diagram').waitFor({ state: 'detached' });
    await create(root, 'package', 'Sandbox');
    await menuClick(page, '#btn-undo');
    await row('Sandbox').waitFor({ state: 'detached' });
    await menuClick(page, '#btn-redo');
    await row('Sandbox').waitFor();
    await create(row('Sandbox'), 'package', 'Subpackage');
    await create(row('Subpackage'), 'element', 'Owner');
    await create(row('Subpackage'), 'diagram', 'Package View');
    await create(row('Owner'), 'diagram', 'Owned View');
    for (const parent of ['Owner', 'Subpackage']) {
      const toggle = row(parent).locator('..').locator('.browser-expander');
      await toggle.click();
      assert.ok(await row('Owned View').isHidden());
      await toggle.click();
      assert.ok(await row('Owned View').isVisible());
    }
    // WHEN the generated technology is replaced, a browser refresh picks up its labels.
    const { technologyPath } = require('../argo/scripts/ea-mdg').writeMdgTechnology(dir, { writeTechnology: false });
    fs.writeFileSync(technologyPath, fs.readFileSync(technologyPath, 'utf8')
      .replace(/name="alias" value="[^"]+"/, 'name="alias" value="Review View"')
      .replace(/default="[^"]+"/, 'default="Review Tool"'));
    // THEN real EA ownership survives reload and an element created in a package is not placed on a diagram.
    await page.reload();
    await waitLoaded(page);
    const model = await fetchModel(base);
    assert.equal(await page.locator('#new-diagram-type option').first().textContent(), 'Review View');
    assert.equal(await page.locator('#toolbox-list button[data-type] span').first().textContent(), 'Review Tool');
    const pkg = model.packages.find(e => e.name === 'Subpackage');
    const owner = model.elements.find(e => e.name === 'Owner');
    assert.equal(owner.packageGuid, pkg.ea_guid);
    const owned = model.diagrams.find(d => d.name === 'Owned View');
    assert.match(owned.stereotype, /SchemaView$/);
    assert.equal(owned.parentElementGuid, owner.ea_guid);
    assert.equal(owned.packageGuid, pkg.ea_guid);
    assert.equal(model.diagrams.find(d => d.name === 'Package View').parentElementGuid, null);
    assert.equal(owned.geometry.elements.length, 0);
    // GIVEN an MDG diagram WHEN reopened THEN the user sees its alias, while EA keeps the base type.
    await row('Owned View').click();
    assert.equal(owned.type, 'Logical');
    assert.match(await page.innerText('#diagram-summary'), /Review View/);
    assert.match(await page.innerText('#diagram-quick-switch option:checked'), /Review View/);
    // WHEN placing an existing element THEN only a diagram membership is created.
    await row('Owner').dragTo(page.locator('#graph-container'), { targetPosition: { x: 285, y: 200 } });
    const placed = m => m.diagrams.find(d => d.ea_guid === owned.ea_guid).geometry.elements;
    await waitForModel(base, m => placed(m).some(e => e.ea_guid === owner.ea_guid), 'browser drop');
    assert.equal((await fetchModel(base)).elements.length, model.elements.length);
    await menuClick(page, '#btn-undo');
    await waitForModel(base, m => !placed(m).length, 'undo browser drop');
    await menuClick(page, '#btn-redo');
    await waitForModel(base, m => placed(m).length === 1, 'redo browser drop');
    // WHEN adding a native EA attribute THEN it survives reload, including type, default and scope.
    await row('Owner').click({ button: 'right' });
    await page.click('#context-menu [data-create="attribute"]');
    await page.fill('#attribute-name', 'priority');
    await page.fill('#attribute-type', 'Integer');
    await page.selectOption('#attribute-scope', 'Private');
    await page.fill('#attribute-value', '7');
    await page.click('#attribute-save');
    await page.locator('#attribute-dialog').waitFor({ state: 'hidden' });
    const attrs = m => m.elements.find(e => e.ea_guid === owner.ea_guid).attributes;
    await menuClick(page, '#btn-undo');
    await waitForModel(base, m => !attrs(m).length, 'undo attribute');
    await menuClick(page, '#btn-redo');
    await waitForModel(base, m => attrs(m).length === 1, 'redo attribute');
    await page.reload();
    await waitLoaded(page);
    await row('Owner').click();
    assert.match(await page.innerText('#attribute-list'), /priority.*Integer.*7/);
    assert.match(await page.innerText('#views'), /priority/);
    assert.equal(attrs(await fetchModel(base))[0].scope, 'Private');
    assert.equal(queryDb(file, db => db.prepare("SELECT count(*) n FROM t_attribute WHERE Name='priority' AND Type='Integer'").get().n), 1);
    const reject = async mutation => {
      const response = await page.request.post(base + '/api/modeler/mutations', { data: { mutations: [mutation] } });
      assert.equal(response.status(), 400);
    };
    await reject({ type: 'addDiagram', packageGuid: pkg.ea_guid, diagram: { name: 'Invalid', type: 'Component' } });
    await reject({ type: 'updateDiagram', guid: owned.ea_guid, patch: { stereotype: 'Foreign' } });
    await reject({ type: 'removeEmptyPackage', guid: pkg.ea_guid });
    await reject({ type: 'removeElement', guid: owner.ea_guid });
    await reject({ type: 'addDiagram', packageGuid: pkg.parentGuid, diagram: { name: 'Mismatch', parentElementGuid: owner.ea_guid } });
    assert.ok(await page.locator('#views [data-owner="' + owner.ea_guid + '"]').count());
    assert.equal(queryDb(file, db => db.prepare("SELECT count(*) n FROM t_package p JOIN t_object o ON p.ea_guid=o.ea_guid AND p.Parent_ID=o.Package_ID AND p.Package_ID=o.PDATA1 WHERE p.Name='Subpackage' AND o.Object_Type='Package'").get().n), 1);
  } finally {
    await browser.close();
    await service.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('AT-modeler-t4-06：共享 Notes 跟随选择，编辑已有属性并保留 EA 身份、撤销和持久化', async t => {
  const probe = probeBrowser();
  if (!probe.ok) return t.skip(probe.reason);
  const { dir, file, service, base } = await startFixture('modeler-notes-');
  const browser = await probe.pw.chromium.launch({ headless: true, executablePath: probe.executablePath });
  try {
    // GIVEN different notes on each EA object, including same-named attributes on the same element.
    const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const root = (await fetchModel(base)).packages.find(p => !p.parentGuid);
    const guid = () => '{' + require('node:crypto').randomUUID().toUpperCase() + '}';
    const [pkg, element, diagram, field, sibling, duplicate] = Array.from({ length: 6 }, guid);
    const response = await page.request.post(base + '/api/modeler/mutations', { data: { mutations: [
      { type: 'addPackage', parentGuid: root.ea_guid, package: { ea_guid: pkg, name: 'Domain', description: 'package notes' } },
      { type: 'addDiagram', packageGuid: pkg, diagram: { ea_guid: diagram, name: 'Overview', description: 'diagram notes' } },
      { type: 'addElement', packageGuid: pkg, diagramGuid: diagram, geometry: { left: 160, right: 340, top: -150, bottom: -230 },
        element: { ea_guid: element, type: 'Application Component', name: 'Agent', description: 'element notes' } },
      { type: 'addAttribute', guid: element, attribute: { ea_guid: field, name: 'level', type: 'Integer', scope: 'Private', value: '2', description: 'field notes' } },
      { type: 'addAttribute', guid: element, attribute: { ea_guid: sibling, name: 'category', type: 'String', description: 'sibling notes' } },
      { type: 'addAttribute', guid: element, attribute: { ea_guid: duplicate, name: 'category', type: 'String', description: 'duplicate notes' } },
    ] } });
    assert.equal(response.status(), 200, await response.text());
    await page.goto(base);
    await waitLoaded(page);
    page.setDefaultTimeout(8000);
    const node = id => page.locator('#views .browser-node[data-id="' + id + '"]');
    const attr = name => page.locator('#views .attribute-row').filter({ hasText: name });
    const notes = page.locator('#shared-notes');
    const expectNotes = async (name, value) => {
      await page.waitForFunction(([label, expected]) => document.querySelector('#notes-owner')?.textContent.includes(label)
        && document.querySelector('#shared-notes')?.value === expected, [name, value]);
      assert.ok(await notes.isEditable());
    };
    const save = async value => {
      await notes.fill(value);
      await page.click('#notes-save');
      await page.waitForSelector('#btn-undo:enabled', { state: 'attached' });
    };
    const expand = async () => {
      if (!await attr('level').isVisible()) await node(element).locator('..').locator('.browser-expander').click();
    };
    const fieldRow = id => queryDb(file, db => db.prepare('SELECT ID, Name, Type, Scope, "Default" AS val, Notes FROM t_attribute WHERE ea_guid=?').get(id));
    const initial = fieldRow(field);
    // WHEN switching using the browser and canvas THEN the same panel reads and writes only the selected owner.
    await node(pkg).click();
    await expectNotes('Domain', 'package notes');
    await notes.fill('unsaved package');
    await node(diagram).click();
    await expectNotes('Overview', 'diagram notes');
    await node(pkg).click();
    await expectNotes('Domain', 'unsaved package');
    assert.equal((await fetchModel(base)).packages.find(p => p.ea_guid === pkg).description, 'package notes');
    await save('package updated');
    await node(diagram).click();
    await expectNotes('Overview', 'diagram notes');
    await save('diagram updated');
    const clickBackground = () => page.locator('#graph-container').click({ position: { x: 45, y: 45 } });
    await node(pkg).click();
    await expectNotes('Domain', 'package updated');
    await clickBackground();
    await expectNotes('Overview', 'diagram updated');
    await page.locator('#graph-container .node-caption b').filter({ hasText: 'Agent' }).click();
    await expectNotes('Agent', 'element notes');
    await page.fill('#prop-alias', 'pending alias');
    await save('element updated');
    assert.equal(await page.inputValue('#prop-alias'), 'pending alias', 'saving notes must not discard property edits');
    if ((await fetchModel(base)).elements.find(e => e.ea_guid === element).alias !== 'pending alias') {
      await page.click('#btn-save-prop');
      await waitForModel(base, m => m.elements.find(e => e.ea_guid === element).alias === 'pending alias', 'alias saved');
      await page.waitForSelector('#btn-undo:enabled', { state: 'attached' });
    }
    await expand();
    await attr('level').click();
    await expectNotes('level', 'field notes');
    await page.keyboard.press('ArrowDown');
    await expectNotes('category', 'sibling notes');
    await page.keyboard.press('ArrowUp');
    await expectNotes('level', 'field notes');
    await page.keyboard.press('Enter');
    await page.waitForSelector('#attribute-dialog[open]');
    assert.equal(await page.inputValue('#attribute-name'), 'level');
    await page.keyboard.press('Escape');
    await page.waitForSelector('#attribute-dialog', { state: 'hidden' });
    await clickBackground();
    await expectNotes('Overview', 'diagram updated');
    await attr('level').click();
    await expectNotes('level', 'field notes');
    const prompts = [];
    page.on('dialog', async dialog => { prompts.push(dialog.message()); await dialog.dismiss(); });
    await page.keyboard.press('Delete');
    assert.ok(prompts.every(message => !message.includes('Agent')), 'Delete on an attribute must never target the parent element');
    assert.ok((await fetchModel(base)).elements.some(e => e.ea_guid === element));
    await notes.fill('field draft');
    await attr('category').first().click();
    await expectNotes('category', 'sibling notes');
    await attr('level').click();
    await expectNotes('level', 'field draft');
    await save('field updated');
    await attr('category').first().click();
    await expectNotes('category', 'sibling notes');
    await attr('category').nth(1).click();
    await expectNotes('category', 'duplicate notes');
    await notes.fill('temporary');
    await page.click('#notes-revert');
    await expectNotes('category', 'duplicate notes');
    await notes.fill('duplicate updated');
    await notes.press('Control+s');
    await waitForModel(base, m => m.elements.find(e => e.ea_guid === element).attributes
      .some(a => a.ea_guid === duplicate && a.description === 'duplicate updated'), 'keyboard save targets second attribute');
    await page.waitForSelector('#btn-undo:enabled', { state: 'attached' });
    // WHEN cancelling from the browser and then editing from the inspector THEN updates keep the row identity.
    await attr('level').dblclick();
    await page.waitForSelector('#attribute-dialog[open]');
    assert.equal(await page.inputValue('#attribute-notes'), 'field updated');
    await page.fill('#attribute-name', 'discard');
    const siblings = page.locator('#attribute-siblings tr');
    await siblings.nth(2).click();
    assert.equal(await page.inputValue('#attribute-notes'), 'duplicate updated');
    await siblings.first().click();
    assert.equal(await page.inputValue('#attribute-name'), 'discard', 'switching rows retains unsaved edits');
    await page.click('#attribute-cancel');
    assert.equal(fieldRow(field).Name, 'level');
    await page.locator('#attribute-list tr[data-attribute-key]').filter({ hasText: 'level' }).dblclick();
    await page.fill('#attribute-name', 'rank');
    await page.fill('#attribute-type', 'String');
    await page.selectOption('#attribute-scope', 'Public');
    await page.fill('#attribute-value', 'high');
    await page.fill('#attribute-notes', 'rank notes');
    await page.click('#attribute-save');
    await page.waitForSelector('#attribute-dialog', { state: 'hidden' });
    await expectNotes('rank', 'rank notes');
    assert.deepEqual({ ...fieldRow(field) }, { ID: initial.ID, Name: 'rank', Type: 'String', Scope: 'Public', val: 'high', Notes: 'rank notes' });
    await menuClick(page, '#btn-undo');
    await attr('level').waitFor();
    assert.deepEqual({ ...fieldRow(field) }, { ...initial, Notes: 'field updated' });
    await menuClick(page, '#btn-redo');
    await attr('rank').waitFor();
    await page.reload();
    await waitLoaded(page);
    const model = await fetchModel(base);
    assert.equal(model.packages.find(p => p.ea_guid === pkg).description, 'package updated');
    assert.equal(model.diagrams.find(d => d.ea_guid === diagram).description, 'diagram updated');
    assert.equal(model.elements.find(e => e.ea_guid === element).description, 'element updated');
    assert.equal(fieldRow(field).Notes, 'rank notes');
    assert.equal(fieldRow(sibling).Notes, 'sibling notes');
    assert.equal(fieldRow(duplicate).Notes, 'duplicate updated');
    // WHEN saving two drafts from the editor by keyboard THEN undo reverts both in one step.
    await node(element).click();
    await page.locator('#attribute-list tr[data-attribute-key]').filter({ hasText: 'rank' }).dblclick();
    await page.fill('#attribute-value', 'low');
    await siblings.nth(2).click();
    await page.fill('#attribute-value', 'second sibling');
    await page.locator('#attribute-value').press('Control+s');
    await page.waitForSelector('#attribute-dialog', { state: 'hidden' });
    assert.equal(fieldRow(field).val, 'low');
    assert.equal(fieldRow(duplicate).val, 'second sibling');
    assert.equal(fieldRow(sibling).val, '');
    await menuClick(page, '#btn-undo');
    await page.waitForSelector('#btn-redo:enabled', { state: 'attached' });
    assert.equal(fieldRow(field).val, 'high');
    assert.equal(fieldRow(duplicate).val, '');
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    await service.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function connectorScenario(t, run, targetY = 340, type = 'Association') {
  const probe = probeBrowser();
  if (!probe.ok) return t.skip(probe.reason);
  const { dir, file, service, base } = await startFixture('modeler-connector-');
  const browser = await probe.pw.chromium.launch({ headless: true, executablePath: probe.executablePath });
  try {
    // GIVEN two offset elements and one EA relationship in a fresh working diagram.
    const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const packageGuid = (await fetchModel(base)).packages.find(p => !p.parentGuid).ea_guid;
    const [diagramGuid, sourceGuid, targetGuid, relationshipGuid] = Array.from({ length: 4 },
      () => '{' + require('node:crypto').randomUUID().toUpperCase() + '}');
    const node = (name, guid, x, y) => ({
      type: 'addElement', packageGuid, diagramGuid,
      element: { ea_guid: guid, name, type: 'Application Component' },
      geometry: { left: x, top: -y, right: x + 160, bottom: -y - 80 },
    });
    const response = await page.request.post(base + '/api/modeler/mutations', { data: { mutations: [
      { type: 'addDiagram', packageGuid, diagram: { ea_guid: diagramGuid, name: 'Routing' } },
      node('Source', sourceGuid, 60, 100), node('Target', targetGuid, 500, targetY),
      { type: 'addRelationship', diagramGuid, mode: 2, relationship: { ea_guid: relationshipGuid,
        name: 'uses', type, sourceGuid, targetGuid } },
    ] } });
    assert.equal(response.status(), 200, await response.text());
    await page.goto(base);
    await waitLoaded(page);
    page.setDefaultTimeout(8000);
    const line = page.locator('[data-connector-guid="' + relationshipGuid + '"]').first();
    const shape = guid => page.locator('[data-modeler-guid="' + guid + '"]').first();
    const style = page.locator('#connector-style');
    const bends = page.locator('.connector-bend:visible');
    const point = ratio => line.evaluate((path, r) => {
      const p = path.getPointAtLength(path.getTotalLength() * r).matrixTransform(path.getScreenCTM());
      return [p.x, p.y];
    }, ratio);
    const center = async locator => {
      const b = await locator.boundingBox();
      return [b.x + b.width / 2, b.y + b.height / 2];
    };
    const attached = async label => {
      for (const [guid, ratio] of [[sourceGuid, 0], [targetGuid, 1]]) {
        const b = await shape(guid).boundingBox();
        const [x, y] = await point(ratio);
        const dx = Math.abs(x - b.x - b.width / 2) - b.width / 2;
        const dy = Math.abs(y - b.y - b.height / 2) - b.height / 2;
        assert.ok(Math.abs(Math.max(dx, dy)) <= 8, label + ': detached endpoint ' + JSON.stringify({ ratio, x, y, b }));
      }
    };
    const drag = async ([x, y], dx, dy, check) => {
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x + dx, y + dy, { steps: 12 });
      if (check) await check();
      await page.mouse.up();
    };
    const save = async action => {
      const [result] = await Promise.all([
        page.waitForResponse(r => r.url().endsWith('/api/modeler/mutations') && r.request().method() === 'POST'),
        action(),
      ]);
      assert.equal(result.status(), 200, await result.text());
      await page.waitForSelector('#btn-undo:enabled', { state: 'attached' });
    };
    const selectLine = async () => {
      await page.mouse.click(...await point(0.28));
      await style.waitFor();
      return style.inputValue();
    };
    const route = () => queryDb(file, db => db.prepare(
      'SELECT l.Path, l.Style, l.Geometry, s.ea_guid AS source, t.ea_guid AS target FROM t_diagramlinks l '
      + 'JOIN t_connector c ON c.Connector_ID=l.ConnectorID JOIN t_object s ON s.Object_ID=c.Start_Object_ID '
      + 'JOIN t_object t ON t.Object_ID=c.End_Object_ID WHERE c.ea_guid=?',
    ).get(relationshipGuid));
    await run({ page, file, line, shape, style, bends, point, center, attached, drag, save, selectLine, route, sourceGuid, targetGuid });
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    await service.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('AT-modeler-t4-07：拖动连线端点不脱离，移动元素自动布线，直连与自定义拐点可撤销并重开', t =>
  connectorScenario(t, async ({ page, line, shape, style, bends, point, center, attached, drag, save, selectLine, route, sourceGuid, targetGuid }) => {
    // WHEN dragging the line as a whole THEN both path terminals stay on the two element outlines.
    await attached('initial');
    const initialCenter = await center(shape(sourceGuid));
    assert.equal(await selectLine(), 'auto');
    assert.deepEqual(await center(shape(sourceGuid)), initialCenter, 'selecting a line must not pan the viewport');
    const automaticGrip = await point(0.31);
    await save(() => drag(automaticGrip, 45, 74, () => attached('during line drag')));
    await attached('after line drag');
    const adjustedGrip = await point(0.31);
    assert.ok(Math.hypot(adjustedGrip[0] - automaticGrip[0], adjustedGrip[1] - automaticGrip[1]) > 8,
      'Auto dragging adjusts the route within the terminal boundaries');
    assert.deepEqual(await center(shape(sourceGuid)), initialCenter, 'dragging a line must not move either terminal box');
    assert.equal(route().source, sourceGuid);
    assert.equal(route().target, targetGuid);
    // WHEN moving the source THEN the attached automatic path follows the new position.
    const start = await point(0);
    const from = await center(shape(sourceGuid));
    await save(() => drag(from, 25, 110, async () => {
      const live = await center(shape(sourceGuid));
      assert.ok(live[1] > from[1] + 40, 'element preview must move before pointer release');
      await attached('during element drag');
    }));
    await attached('after element drag');
    const moved = await point(0);
    assert.ok(Math.hypot(moved[0] - start[0], moved[1] - start[1]) > 40);
    assert.equal(await selectLine(), 'auto');
    const [begin, end] = [await point(0), await point(1)];
    const manhattan = Math.abs(begin[0] - end[0]) + Math.abs(begin[1] - end[1]);
    assert.ok(Math.abs(await line.evaluate(p => p.getTotalLength()) - manhattan) < 2,
      'unobstructed automatic route must use horizontal and vertical segments');
    // WHEN changing to Direct THEN the displayed path is a straight chord with no saved waypoints.
    await save(() => style.selectOption('direct'));
    await attached('direct');
    assert.ok(!route().Path);
    assert.match(route().Style, /(?:^|;)Mode=1(?:;|$)/i);
    const [a, b] = [await point(0), await point(1)];
    const length = await line.evaluate(p => p.getTotalLength());
    assert.ok(Math.abs(length - Math.hypot(a[0] - b[0], a[1] - b[1])) < 1);
    const directGrip = await point(0.31);
    await save(() => drag(directGrip, 45, 74, () => attached('during direct drag')));
    await attached('after direct drag');
    const relocated = await point(0.31);
    assert.ok(Math.hypot(relocated[0] - directGrip[0], relocated[1] - directGrip[1]) > 8,
      'Direct dragging adjusts the route within the terminal boundaries');
    const [c, d] = [await point(0), await point(1)];
    assert.ok(Math.abs(await line.evaluate(p => p.getTotalLength()) - Math.hypot(c[0] - d[0], c[1] - d[1])) < 1);
    assert.ok(!route().Path);
    // WHEN Ctrl-clicking a Custom line and dragging its bend THEN it persists and can be undone.
    await save(() => style.selectOption('custom'));
    assert.match(route().Style, /(?:^|;)Mode=3(?:;|$)/i);
    const insert = await point(0.34);
    await page.keyboard.down('Control');
    try { await save(() => page.mouse.click(...insert)); } finally { await page.keyboard.up('Control'); }
    await bends.first().waitFor();
    assert.equal(await bends.count(), 1);
    const original = route().Path;
    assert.ok(original);
    const handle = await center(bends.first());
    assert.ok(Math.hypot(handle[0] - insert[0], handle[1] - insert[1]) < 16);
    await save(() => drag(handle, 8, 98, () => attached('during bend drag')));
    const edited = route().Path;
    assert.notEqual(edited, original);
    await attached('after bend drag');
    await menuClick(page, '#btn-undo');
    await page.waitForSelector('#btn-redo:enabled', { state: 'attached' });
    assert.equal(route().Path, original);
    await save(() => menuClick(page, '#btn-redo'));
    assert.equal(route().Path, edited);
    await page.reload();
    await waitLoaded(page);
    assert.equal(await selectLine(), 'custom');
    await attached('reopened custom');
    assert.equal(await bends.count(), 1);
    assert.equal(route().Path, edited);
    const target = await center(shape(targetGuid));
    await save(() => drag(target, -35, 80));
    await attached('custom after target drag');
    assert.equal(route().Path, edited, 'moving a terminal must not overwrite a user bend');
    assert.equal(await selectLine(), 'custom');
    await save(() => bends.first().click({ modifiers: ['Control'] }));
    assert.ok(!route().Path, 'Ctrl-click removes an existing bend');
    assert.equal(await bends.count(), 0);
    await attached('removed bend');
    // WHEN using the EA context menu or shortcuts THEN the same diagram-local line style changes.
    await page.mouse.click(...await point(0.28), { button: 'right' });
    await save(() => page.locator('#context-menu select').selectOption('auto'));
    await attached('auto again');
    assert.equal(await bends.count(), 0);
    const beforeTyping = route();
    const field = page.locator('#toolbox-search');
    if (!await page.isVisible('#toolbox-search')) await page.click('#toolbox-tab');
    await field.focus();
    await field.evaluate(input => {
      window.addEventListener('keydown', e => {
        if (e.target === input) input.dataset.prevented = String(e.defaultPrevented);
      });
    });
    for (const key of ['a', 'd', 'c']) {
      await field.press('Control+Shift+' + key);
      assert.equal(await field.getAttribute('data-prevented'), 'false');
    }
    assert.deepEqual(route(), beforeTyping);
    await field.blur();
    for (const [key, mode] of [['d', 'direct'], ['c', 'custom'], ['a', 'auto']]) {
      await selectLine();
      await save(() => page.keyboard.press('Control+Shift+' + key));
      assert.equal(await style.inputValue(), mode);
      await attached('shortcut ' + mode);
    }
    // WHEN changing style family THEN the rendered elbows and orientation agree with the selected mode.
    for (const mode of ['tree-vertical', 'tree-horizontal', 'lateral-vertical', 'lateral-horizontal',
      'orthogonal-square', 'orthogonal-rounded']) {
      await save(() => style.selectOption(mode));
      await attached(mode);
      assert.equal(await style.inputValue(), mode);
      const d = await line.getAttribute('d');
      if (mode.startsWith('orthogonal-')) {
        assert.equal(/[QC]/i.test(d), mode === 'orthogonal-rounded', mode + ' corner treatment');
      } else {
        assert.equal(d.match(/L/g)?.length, mode.startsWith('tree-') ? 3 : 2, mode + ' segment count');
        const [p, q] = [await point(0), await point(0.02)];
        const fixed = mode.endsWith('vertical') ? 0 : 1;
        assert.ok(Math.abs(p[fixed] - q[fixed]) < 1, mode + ' first segment orientation');
      }
    }
    // WHEN explicitly converting the sheet to Auto THEN undo restores the previous style.
    await page.click('[data-menu-trigger="layout"]');
    page.once('dialog', dialog => dialog.accept());
    await save(() => page.click('[data-action="auto-all"]'));
    assert.equal(await style.inputValue(), 'auto');
    await menuClick(page, '#btn-undo');
    await page.waitForSelector('#btn-redo:enabled', { state: 'attached' });
    assert.equal(await style.inputValue(), 'orthogonal-rounded');
  }));

test('AT-modeler-t4-11: Custom strokes and independent endpoint handles', t =>
  connectorScenario(t, async ({ page, style, bends, point, center, attached, drag, save, selectLine, route }) => {
    // GIVEN a Custom stroke with two bends
    await selectLine();
    await save(() => style.selectOption('custom'));
    for (const ratio of [.27, .73]) {
      const pos = await point(ratio);
      await page.keyboard.down('Control');
      try { await save(() => page.mouse.click(...pos)); } finally { await page.keyboard.up('Control'); }
    }
    assert.equal(await bends.count(), 2);
    const handles = () => Promise.all([center(bends.first()), center(bends.last())]);
    const distance = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
    // WHEN pulling any one of the three segments THEN both bends follow
    // Avoid the independently draggable name at the midpoint of the middle segment.
    for (const ratio of [.13, .40, .87]) {
      const before = await handles();
      const grip = await point(ratio);
      await save(() => drag(grip, 7, -9, () => attached('stroke preview')));
      await attached('stroke saved');
      const after = await handles();
      before.forEach(([x,y],i) => assert.ok(distance(after[i], [x+7,y-9]) < 3));
    }
    const endpoint = end => page.locator('.connector-endpoint[data-end="' + end + '"]');
    // WHEN repositioning either endpoint THEN the opposite dock and both bends stay fixed
    for (const [end, r] of [['source',0],['target',1]]) {
      const before = route(), fixed = await point(1-r), moving = await point(r);
      const grip = await center(endpoint(end));
      await save(() => drag(grip, r ? 30 : -30, r ? 35 : -35, () => attached('endpoint preview')));
      await attached('endpoint saved');
      assert.ok(distance(fixed, await point(1-r)) < 3);
      assert.ok(distance(moving, await point(r)) > 8);
      assert.notEqual(route().Geometry, before.Geometry);
      assert.equal(route().Path, before.Path);
      const after = route();
      await menuClick(page, '#btn-undo');
      await page.waitForSelector('#btn-redo:enabled', { state: 'attached' });
      assert.deepEqual(route(), before);
      await save(() => menuClick(page, '#btn-redo'));
      assert.deepEqual(route(), after);
    }
    const saved = route();
    const [x, y] = await center(endpoint('target'));
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x - 35, y - 45, { steps: 6 });
    await page.keyboard.press('Escape');
    await page.mouse.up();
    assert.deepEqual(route(), saved);
    assert.ok(distance([x,y], await center(endpoint('target'))) < 3, 'Escape reverts the preview');
    await page.reload();
    await waitLoaded(page);
    assert.equal(await selectLine(), 'custom');
    assert.deepEqual(route(), saved);
    await attached('reloaded');
    assert.equal(await page.locator('.connector-endpoint').count(), 2);
  }));

test('AT-modeler-t4-08: parallel links stay individually selectable when changing style by context menu', async t => {
  const probe = probeBrowser();
  if (!probe.ok) return t.skip(probe.reason);
  const { dir, file, service, base } = await startFixture('modeler-parallel-');
  const browser = await probe.pw.chromium.launch({ headless: true, executablePath: probe.executablePath });
  try {
    // GIVEN aligned elements sharing an Association and a Flow.
    const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
    const packageGuid = (await fetchModel(base)).packages.find(p => !p.parentGuid).ea_guid;
    const [diagramGuid, sourceGuid, targetGuid, association, flow] = Array.from({ length: 5 },
      () => '{' + require('node:crypto').randomUUID().toUpperCase() + '}');
    const node = (name, guid, y) => ({ type: 'addElement', packageGuid, diagramGuid,
      element: { ea_guid: guid, name, type: 'Application Component' },
      geometry: { left: 120, top: -y, right: 300, bottom: -y - 90 } });
    const edge = (type, guid) => ({ type: 'addRelationship', diagramGuid, mode: 1,
      relationship: { ea_guid: guid, name: type, type, sourceGuid, targetGuid } });
    const response = await page.request.post(base + '/api/modeler/mutations', { data: { mutations: [
      { type: 'addDiagram', packageGuid, diagram: { ea_guid: diagramGuid, name: 'Parallel' } },
      node('Source', sourceGuid, 420), node('Target', targetGuid, 200),
      edge('Association', association), edge('Flow', flow),
    ] } });
    assert.equal(response.status(), 200, await response.text());
    const stored = () => queryDb(file, db => db.prepare(
      'SELECT c.ea_guid, c.Start_Object_ID,c.End_Object_ID,l.Style,l.Geometry,l.Path FROM t_connector c '
      + 'JOIN t_diagramlinks l ON l.ConnectorID=c.Connector_ID ORDER BY c.Connector_ID').all());
    const initial = stored();
    const requests = [];
    page.on('request', r => { if (r.url().endsWith('/mutations')) requests.push(...r.postDataJSON().mutations); });
    await page.goto(base);
    await waitLoaded(page);
    page.setDefaultTimeout(6000);
    const point = guid => page.locator('[data-connector-guid="' + guid + '"]').evaluate(path => {
      const pt = path.getPointAtLength(path.getTotalLength() * 0.27).matrixTransform(path.getScreenCTM());
      return [pt.x, pt.y];
    });
    const check = async () => {
      assert.equal(await page.locator('[data-connector-guid]').count(), 2);
      const [x] = await point(flow), [other] = await point(association);
      assert.ok(Math.abs(x - other) > 8, 'the two existing lines must not collapse into one stroke');
    };
    await check();
    // WHEN choosing rounded corners, then toggling back to Direct via the right-click menu.
    for (const style of ['orthogonal-rounded', 'direct', 'orthogonal-rounded']) {
      const location = await point(flow);
      await page.mouse.click(...location);
      await page.mouse.click(...location, { button: 'right' });
      assert.match(await page.innerText('#context-menu .ctx-head'), /Flow/);
      await Promise.all([
        page.waitForResponse(r => r.url().endsWith('/mutations')),
        page.selectOption('#context-menu select', style),
      ]);
      await page.waitForSelector('#btn-undo:enabled', { state: 'attached' });
      assert.equal(await page.inputValue('#connector-style'), style);
      await check();
      const rows = stored();
      assert.equal(rows.length, initial.length);
      assert.deepEqual(rows.find(r => r.ea_guid === association), initial.find(r => r.ea_guid === association));
    }
    // THEN only the selected occurrence changed, without new relationships or phantom strokes.
    assert.equal(requests.length, 3);
    assert.ok(requests.every(m => m.type === 'setRelationshipGeometry' && m.guid === flow));
    assert.equal((await fetchModel(base)).relationships.length, 2);
    await menuClick(page, '#btn-undo');
    await page.waitForSelector('#btn-redo:enabled', { state: 'attached' });
    await check();
    await page.reload();
    await waitLoaded(page);
    await check();
    // GIVEN a manually positioned parallel stroke THEN rounded routing must retain its docks.
    await page.request.post(base + '/api/modeler/mutations', { data: { mutations: [{
      type: 'setRelationshipGeometry', diagramGuid, guid: flow, mode: 2,
      geometry: 'SX=42;SY=45;EX=42;EY=-45;EDGE=1;',
    }] } });
    await page.reload();
    await waitLoaded(page);
    const pinned = await point(flow);
    await page.mouse.click(...pinned, { button: 'right' });
    await page.selectOption('#context-menu select', 'orthogonal-rounded');
    await page.waitForSelector('#btn-undo:enabled', { state: 'attached' });
    assert.ok(Math.abs((await point(flow))[0] - pinned[0]) < 1, 'docked stroke must not jump back to center');
    await page.mouse.click(...await point(association), { button: 'right' });
    assert.match(await page.innerText('#context-menu .ctx-head'), /Association/);
  } finally {
    await browser.close();
    await service.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('AT-modeler-t4-09: workspace docking and auto hide', async t => {
  const probe = probeBrowser();
  if (!probe.ok) return t.skip(probe.reason);
  const { dir, service, base } = await startFixture('modeler-docking-');
  const browser = await probe.pw.chromium.launch({ headless: true, executablePath: probe.executablePath });
  try {
    // GIVEN an open desktop with Notes visible
    const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
    page.setDefaultTimeout(5000);
    await page.goto(base);
    await page.waitForSelector('#notes-pane header');
    const doc = () => page.locator('#document').boundingBox();
    const before = await doc();
    // WHEN dragging Notes to each edge of the workspace
    const workspace = await page.locator('#workspace').boundingBox();
    const notes = () => page.locator('#notes-pane').boundingBox();
    async function dock(x, y, title = '#notes-pane header strong') {
      const handle = await page.locator(title).boundingBox();
      await page.mouse.move(handle.x + 8, handle.y + 8);
      await page.mouse.down();
      await page.mouse.move(workspace.x + workspace.width * x, workspace.y + workspace.height * y, { steps: 12 });
      await page.mouse.up();
    }
    await dock(.5, .02);
    assert.ok((await notes()).y < (await doc()).y);
    await dock(.02, .5);
    assert.ok((await notes()).x < (await doc()).x);
    await dock(.98, .5);
    assert.ok((await notes()).x > (await doc()).x + (await doc()).width);
    await dock(.5, .98);
    // THEN pinned panels consume space and unpinned panels overlay without reflow
    assert.ok((await doc()).height < before.height);
    await page.click('#notes-pane .dock-pin');
    assert.ok(await page.isHidden('#notes-pane'));
    const tab = page.locator('[data-reveal="notes-pane"]');
    await tab.hover();
    await page.waitForSelector('#notes-pane');
    const overlay = await doc();
    assert.ok(overlay.height > before.height - 40);
    await page.hover('#graph-container');
    await page.waitForSelector('#notes-pane', { state: 'hidden' });
    assert.deepEqual(await doc(), overlay);
    await page.reload();
    await tab.hover();
    await page.click('#notes-pane .dock-pin');
    await page.reload();
    await page.waitForSelector('#notes-pane');
    assert.ok((await doc()).height < before.height);
    await menuClick(page, '#reset-docks');
    assert.equal((await doc()).height, before.height);
    // GIVEN the overview WHEN Properties closes THEN it stays usable on its own.
    const map = page.locator('#overview-pane #overview');
    assert.ok(await map.isVisible());
    await menuClick(page, '#btn-toggle-right');
    assert.ok(await page.isHidden('#right'));
    assert.ok(await map.isVisible());
    await menuClick(page, '#btn-toggle-right');
    // WHEN docked separately THEN it keeps its side and zoom controls across reload.
    for (const [x,y,side] of [[.02,.5,'left'],[.5,.02,'top'],[.98,.5,'right'],[.5,.98,'bottom']]) {
      await dock(x,y,'#overview-pane .dock-title');
      assert.ok(await page.isVisible('.dock-stack.' + side + ' > #overview-pane #overview'));
      assert.ok(await page.isVisible('.dock-stack.right > #right'));
      assert.ok(await page.isVisible('.dock-stack.right > #notes-pane'));
    }
    await page.reload();
    await page.waitForSelector('.dock-stack.bottom > #overview-pane #overview');
    await waitLoaded(page);
    await createViewViaUi(page, 'Docked preview');
    await createElementViaUi(page, 'Preview target', 'Business Actor', '');
    const zoom = async () => parseInt(await page.textContent('#zoom-display'), 10);
    const scale = await zoom();
    await page.click('#map-out');
    assert.ok(await zoom() < scale);
    await dock(.98, .5, '#attributes-pane .dock-title');
    assert.ok(await page.isVisible('.dock-stack.right > #attributes-pane'));
    assert.ok(await page.isVisible('.dock-stack.left > #left'));
    await page.click('#toolbox-tab');
    for (const id of ['attributes-pane', 'overview-pane', 'left', 'right', 'toolbox']) {
      await page.click('#' + id + ' .dock-pin');
      await page.locator('[data-reveal="' + id + '"]').hover();
      await page.click('#' + id + ' .dock-pin');
      assert.ok(await page.isVisible('#' + id));
    }
  } finally {
    await browser.close();
    await service.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('AT-modeler-t4-10: automatic routing keeps diagram objects fixed and is undoable', async t => {
  const probe = probeBrowser();
  if (!probe.ok) return t.skip(probe.reason);
  const { dir, file, service, base } = await startFixture('modeler-global-');
  const browser = await probe.pw.chromium.launch({ headless: true, executablePath: probe.executablePath });
  try {
    // GIVEN two links blocked by a third element.
    const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
    const packageGuid = (await fetchModel(base)).packages.find(p => !p.parentGuid).ea_guid;
    const [diagramGuid, sourceGuid, targetGuid, association, flow, other, start, end] = Array.from({ length: 8 },
      () => '{' + require('node:crypto').randomUUID().toUpperCase() + '}');
    const node = (name, guid, y, x = 120) => ({ type: 'addElement', packageGuid, diagramGuid,
      element: { ea_guid: guid, name, type: 'Application Component' },
      geometry: { left: x, top: -y, right: x + 180, bottom: -y - 90 } });
    const edge = (type, guid, from = sourceGuid, to = targetGuid) => ({ type: 'addRelationship', diagramGuid, mode: 1,
      relationship: { ea_guid: guid, name: type, type, sourceGuid: from, targetGuid: to } });
    const response = await page.request.post(base + '/api/modeler/mutations', { data: { mutations: [
      { type: 'addDiagram', packageGuid, diagram: { ea_guid: diagramGuid, name: 'Parallel' } },
      node('Block', '{320DE858-3316-47EC-806B-3944A8D683AE}', 420), node('Source', sourceGuid, 680), node('Target', targetGuid, 200),
      node('Other A', start, 680, 530), node('Other B', end, 200, 530),
      edge('Association', association), edge('Flow', flow), edge('Flow', other, start, end),
    ] } });
    assert.equal(response.status(), 200, await response.text());
    const stored = () => queryDb(file, db => db.prepare(
      'SELECT c.ea_guid, c.Start_Object_ID,c.End_Object_ID,l.Style,l.Geometry,l.Path FROM t_connector c '
      + 'JOIN t_diagramlinks l ON l.ConnectorID=c.Connector_ID ORDER BY c.Connector_ID').all());
    const initial = stored();
    const objects = () => queryDb(file, db => db.prepare('SELECT * FROM t_diagramobjects ORDER BY Object_ID').all());
    const positions = objects();
    await page.goto(base);
    await waitLoaded(page);
    page.setDefaultTimeout(6000);
    // WHEN just one unrelated line is selected, cancel then apply the diagram-wide command
    const point = await page.locator('[data-connector-guid="' + other + '"]').evaluate(path => {
      const p = path.getPointAtLength(path.getTotalLength() / 2).matrixTransform(path.getScreenCTM());
      return [p.x, p.y];
    });
    await page.mouse.click(...point);
    await menuClick(page, '#btn-route');
    assert.equal(await page.inputValue('#route-style'), 'OR');
    await page.click('#route-cancel');
    assert.deepEqual(stored(), initial);
    await menuClick(page, '#btn-route');
    await page.fill('#route-spacing', '16');
    await page.click('#route-apply');
    await page.waitForSelector('#btn-undo:enabled', { state: 'attached' });
    // THEN all three routes are persisted without changing element positions
    const after = stored();
    assert.equal(after.length, 3);
    assert.ok(after.every((row, i) => row.Style !== initial[i].Style));
    assert.ok(after.every(row => /(?:^|;)TREE=OR(?:;|$)/i.test(row.Style)));
    assert.ok(after.slice(0, 2).every(row => row.Path && row.Path.length > 5));
    assert.notEqual(after[0].Path, after[1].Path);
    assert.deepEqual(objects(), positions);
    await menuClick(page, '#btn-undo');
    await page.waitForSelector('#btn-redo:enabled', { state: 'attached' });
    assert.deepEqual(stored(), initial);
    await menuClick(page, '#btn-redo');
    await page.waitForSelector('#btn-undo:enabled', { state: 'attached' });
    await page.reload();
    await waitLoaded(page);
    assert.deepEqual(stored(), after);
    assert.deepEqual(objects(), positions);
    // WHEN explicitly routing the whole diagram with square corners THEN all links change.
    const persist = async action => {
      const [reply] = await Promise.all([
        page.waitForResponse(r => r.url().endsWith('/api/modeler/mutations') && r.request().method() === 'POST'),
        action(),
      ]);
      assert.equal(reply.status(), 200, await reply.text());
      await page.waitForSelector('#btn-undo:enabled', { state: 'attached' });
    };
    await menuClick(page, '#btn-route');
    await page.selectOption('#route-style', 'OS');
    await persist(() => page.click('#route-apply'));
    assert.ok(stored().every(row => /(?:^|;)TREE=OS(?:;|$)/i.test(row.Style)));
    const square = stored();
    // GIVEN a mixed selection of nodes and links THEN each shortcut updates all three in one undo.
    await page.setViewportSize({ width: 1880, height: 1220 });
    const box = guid => page.locator('[data-modeler-guid="' + guid + '"]').first().boundingBox();
    for (const [key, mode] of [['a', 2], ['d', 1], ['c', 3]]) {
      const a = await box(targetGuid), b = await box(start);
      await page.mouse.move(a.x - 25, a.y - 25);
      await page.mouse.down();
      await page.mouse.move(b.x + b.width + 25, b.y + b.height + 25, { steps: 10 });
      await page.mouse.up();
      assert.equal(await page.locator('[data-modeler-kind=relationship][data-modeler-selected=true]').count(), 3);
      await persist(() => page.keyboard.press('Control+Shift+' + key));
      const updated = stored();
      assert.equal(updated.length, 3);
      for (const row of updated) {
        assert.ok(row.Style.includes('Mode=' + mode), row.Style);
        assert.doesNotMatch(row.Style, /(?:^|;)TREE=[^;]+/i);
      }
      assert.deepEqual(objects(), positions);
    }
    await menuClick(page, '#btn-undo');
    await page.waitForSelector('#btn-redo:enabled', { state: 'attached' });
    assert.ok(stored().every(row => /(?:^|;)Mode=1(?:;|$)/i.test(row.Style)));
    assert.notDeepEqual(stored(), square);
  } finally {
    await browser.close();
    await service.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('AT-modeler-t4-12: snap Direct endpoints and strokes with a screen-space tolerance', t =>
  connectorScenario(t, async ({ page, style, point, center, attached, drag, save, selectLine }) => {
    // GIVEN an almost horizontal Direct line, allow a small deliberate slope with snapping off.
    await selectLine();
    await save(() => style.selectOption('direct'));
    const target = page.locator('.connector-endpoint[data-end="target"]');
    const slope = async () => (await point(1))[1] - (await point(0))[1];
    const adjust = async offset => {
      const grip = await center(target);
      const delta = offset - await slope();
      await save(() => drag(grip, 0, delta));
    };
    await menuClick(page, '#btn-snap');
    await adjust(4);
    assert.ok(Math.abs(await slope()) > 2);
    // WHEN dragging the stroke with snapping on THEN preview and persisted route align.
    await menuClick(page, '#btn-snap');
    const grip = await point(.37);
    await save(() => drag(grip, 0, 9, async () => assert.ok(Math.abs(await slope()) < 1)));
    assert.ok(Math.abs(await slope()) < 1);
    await menuClick(page, '#btn-zoom-out');
    await adjust(15);
    assert.ok(Math.abs(await slope()) > 9);
    await adjust(10);
    assert.ok(Math.abs(await slope()) < 1);
    await attached('snapped Direct');
    await page.reload();
    await waitLoaded(page);
    assert.ok(Math.abs(await slope()) < 1);
  }, 120));

test('AT-modeler-t4-12: snap a Custom elbow in both axes, release it and undo', t =>
  connectorScenario(t, async ({ page, style, shape, sourceGuid, targetGuid, bends, point, center, drag, save, selectLine, route }) => {
    // GIVEN one free bend between diagonally offset elements
    await selectLine();
    await save(() => style.selectOption('custom'));
    const mid = await point(.48);
    await page.keyboard.down('Control');
    try { await save(() => page.mouse.click(...mid)); } finally { await page.keyboard.up('Control'); }
    const handle = bends.first();
    const [x,y] = await center(handle);
    const [tx] = await center(shape(targetGuid));
    const [,sy] = await center(shape(sourceGuid));
    // WHEN approaching a right angle THEN both adjacent segments align before release.
    const aligned = async () => {
      const [bx,by] = await center(handle);
      assert.ok(Math.abs((await point(0))[1] - by) < 1.6, 'horizontal leg');
      assert.ok(Math.abs((await point(1))[0] - bx) < 1.6, 'vertical leg');
    };
    await save(() => drag([x,y], tx-x+10, sy-y+10, aligned));
    await aligned();
    const saved = route();
    const grip = await center(handle);
    await save(() => drag(grip, 20, 20));
    assert.notEqual(route().Path, saved.Path);
    await menuClick(page, '#btn-undo');
    await page.waitForSelector('#btn-redo:enabled', { state: 'attached' });
    assert.deepEqual(route(), saved);
    await aligned();
    // A whole-stroke drag keeps the right angle, including at a different zoom.
    await menuClick(page, '#btn-zoom-out');
    const stroke = await point(.25);
    await save(() => drag(stroke, 12, 9, aligned));
    await aligned();
    const target = page.locator('.connector-endpoint[data-end="target"]');
    const tip = await center(target);
    await save(() => drag(tip, 18, 0));
    const displaced = await center(target);
    await save(() => drag(displaced, -15, 0, aligned));
    await aligned();
  }));

test('AT-modeler-t4-13: select and drag the stroke and both terminals across connector styles', t =>
  connectorScenario(t, async ({ page, style, point, center, drag, save, selectLine, attached, route, shape, sourceGuid, targetGuid }) => {
    // GIVEN a writable link, clear selection and select on the canvas after each style change.
    await selectLine();
    const handles = page.locator('.connector-endpoint:visible');
    for (const mode of ['direct','auto','orthogonal-square','orthogonal-rounded','tree-horizontal',
      'tree-vertical','lateral-horizontal','lateral-vertical','bezier','custom']) {
      if (await style.inputValue() !== mode) await save(() => style.selectOption(mode));
      await page.mouse.click(...await center(shape(sourceGuid)));
      assert.equal(await handles.count(), 0);
      assert.equal(await selectLine(), mode);
      assert.equal(await handles.count(), 2, mode);
      // WHEN pulling either terminal THEN keep the opposite end and style.
      for (const r of [0,1]) {
        const b = await center(handles.nth(r));
        const fixed = await point(1-r);
        const rect = await shape(r ? targetGuid : sourceGuid).boundingBox();
        const dx = rect.x + rect.width/2 - b[0], dy = rect.y + rect.height/2 - b[1];
        const delta = Math.abs(dx)/rect.width > Math.abs(dy)/rect.height
          ? [0, dy < 0 ? -12 : 12] : [dx < 0 ? -12 : 12, 0];
        await save(() => drag(b, ...delta, () => attached(mode + ' live')))
          .catch(err => { throw new Error(mode + ' terminal ' + r + ': ' + err.message); });
        const p = await point(1-r);
        assert.ok(Math.hypot(p[0]-fixed[0],p[1]-fixed[1]) < 3, mode + ' opposite dock');
        await attached(mode);
        assert.equal(await style.inputValue(), mode);
      }
      // THEN a stroke drag is persistent and undoable as a single edit.
      const before = route();
      const grip = await point(.32);
      await save(() => drag(grip, 13, 14, () => attached(mode + ' stroke')));
      assert.notDeepEqual(route(), before, mode);
      await menuClick(page, '#btn-undo');
      await page.waitForSelector('#btn-redo:enabled', { state: 'attached' });
      assert.deepEqual(route(), before);
      if (mode === 'auto') {
        await page.reload();
        await waitLoaded(page);
        assert.equal(await selectLine(), mode);
        assert.equal(await handles.count(), 2);
        await attached('Auto reopened');
      }
    }
  }, 340, 'Flow'));

test('AT-modeler-t4-14: left marquee selects enclosed elements and links, middle drag pans the viewport', t =>
  connectorScenario(t, async ({ page, shape, point, center, sourceGuid, targetGuid, route }) => {
    // GIVEN a zoomed diagram containing two elements and an Auto link
    await menuClick(page, '#btn-zoom-out');
    const requests = [];
    page.on('request', r => { if (r.method() === 'POST') requests.push(r.url()); });
    const before = route();
    const source = shape(sourceGuid), target = shape(targetGuid);
    const a = await source.boundingBox(), b = await target.boundingBox();
    const start = [a.x - 10, a.y - 10], end = [b.x + b.width + 10, b.y + b.height + 10];
    const selected = page.locator('#graph-container [data-modeler-selected=true]');
    const overlay = page.locator('#marquee-overlay');
    // WHEN dragging from blank space, without Shift, in reverse
    await page.mouse.move(...end);
    await page.mouse.down();
    await page.mouse.move(...start, { steps: 8 });
    assert.ok(await overlay.isVisible());
    await page.mouse.up();
    // THEN the link and both elements are selected, and nothing moved
    assert.equal(await selected.count(), 3);
    assert.equal(await page.locator('[data-modeler-kind=relationship][data-modeler-selected=true]').count(), 1);
    assert.deepEqual(await source.boundingBox(), a);
    // WHEN panning from a node, a link, or the background THEN selection and model stay intact.
    for (const [origin,dx,dy] of [[() => center(source),33,-22],[() => point(.32),-42,30],[() => start,20,17]]) {
      const [x,y] = await origin();
      const [sx,sy] = await center(source);
      await page.mouse.move(x,y);
      await page.mouse.down({ button:'middle' });
      await page.mouse.move(x+dx,y+dy,{ steps: 6 });
      assert.ok(await overlay.isHidden());
      await page.mouse.up({ button:'middle' });
      const [fx,fy] = await center(source);
      assert.ok(Math.hypot(fx-sx-dx,fy-sy-dy) < 2, 'pan tracks the pointer at current zoom');
      assert.equal(await selected.count(), 3);
    }
    const rect = await source.boundingBox();
    await page.mouse.move(rect.x-8,rect.y-8);
    await page.mouse.down();
    await page.mouse.move(rect.x+rect.width+8,rect.y+rect.height+8,{ steps: 4 });
    await page.keyboard.press('Escape');
    await page.mouse.up();
    assert.ok(await overlay.isHidden());
    assert.equal(await selected.count(), 3, 'Escape cancels only the pending box');
    await page.mouse.move(rect.x-8,rect.y-8);
    await page.mouse.down();
    await page.mouse.move(rect.x+rect.width/2,rect.y+rect.height/2,{ steps: 4 });
    await page.mouse.up();
    assert.equal(await selected.count(), 0, 'partial enclosure does not select an element');
    assert.deepEqual(requests, []);
    assert.deepEqual(route(), before);
  }));

test('AT-modeler-t4-15: diagram tabs and selection appearance persist independently', t =>
  connectorScenario(t, async ({ page, sourceGuid, targetGuid, shape, center, route }) => {
    // GIVEN the same element in two diagrams
    const model = await fetchModel(page.url().replace(/\/$/, ''));
    const first = await page.inputValue('#diagram-quick-switch');
    const second = '{' + require('node:crypto').randomUUID().toUpperCase() + '}';
    const packageGuid = model.packages.find(p => !p.parentGuid).ea_guid;
    const result = await page.request.post(new URL('/api/modeler/mutations', page.url()).href, { data: { mutations: [
      { type: 'addDiagram', packageGuid, diagram: { ea_guid: second, name: 'Second sheet' } },
      { type: 'addExistingElementToDiagram', diagramGuid: second, guid: sourceGuid,
        geometry: { left: 50, right: 210, top: -100, bottom: -180 } },
    ] } });
    assert.equal(result.status(), 200, await result.text());
    await page.reload();
    await waitLoaded(page);
    const tab = id => page.locator('[role=tab][data-diagram="' + id + '"]');
    await page.selectOption('#diagram-quick-switch', first);
    await menuClick(page, '#btn-zoom-out');
    const zoom = await page.innerText('#zoom-display');
    // WHEN switching via the dropdown and the tab strip THEN preserve zoom and avoid duplicate tabs
    await page.selectOption('#diagram-quick-switch', second);
    const picker = page.locator('#open-diagrams');
    assert.ok(await picker.isVisible());
    assert.deepEqual(await picker.locator('option').evaluateAll(options=>options.map(o=>o.value)),[first,second]);
    await picker.selectOption(first);
    assert.equal(await tab(first).getAttribute('aria-selected'),'true');
    await tab(second).click();
    await tab(first).click();
    assert.equal(await page.innerText('#zoom-display'), zoom);
    assert.equal(await tab(first).count(), 1);
    assert.equal(await tab(second).count(), 1);
    await page.reload();
    await waitLoaded(page);
    assert.equal(await tab(first).getAttribute('aria-selected'), 'true');
    assert.equal(await tab(second).count(), 1);
    await menuClick(page, '#btn-zoom-out');
    const before = route();
    const brush = page.locator('#appearance-brush');
    const apply = async () => {
      await page.click('#appearance-apply');
      await page.waitForSelector('#btn-undo:enabled', { state: 'attached' });
    };
    // WHEN formatting one element then a mixed selection THEN patch only requested properties
    await page.mouse.click(...await center(shape(sourceGuid)));
    await brush.click();
    await page.fill('#appearance-fill', '#ffe599');
    await apply();
    const a = await shape(sourceGuid).boundingBox(), b = await shape(targetGuid).boundingBox();
    await page.mouse.move(a.x-7, a.y-7);
    await page.mouse.down();
    await page.mouse.move(b.x+b.width+7,b.y+b.height+7,{steps:5});
    await page.mouse.up();
    assert.equal(await brush.count(), 1);
    await brush.click();
    await page.fill('#appearance-border', '#123456');
    await page.fill('#appearance-size', '16');
    await apply();
    const styles = async () => (await fetchModel(page.url().replace(/\/$/, ''))).diagrams
      .find(d => d.ea_guid === first).geometry.elements.map(p => p.objectStyle);
    assert.ok((await styles()).every(s => /LCol=5649426;/.test(s) && /fontsz=160;/.test(s)));
    assert.equal((await styles()).filter(s => /BCol=/.test(s)).length, 1);
    assert.deepEqual(route(), before);
    await menuClick(page, '#btn-undo');
    await page.waitForSelector('#btn-redo:enabled', { state: 'attached' });
    assert.ok((await styles()).every(s => !/fontsz=/.test(s)));
    await menuClick(page, '#btn-redo');
    await page.waitForSelector('#btn-undo:enabled', { state: 'attached' });
    await tab(second).click();
    const fill = () => shape(sourceGuid).evaluate(n => n.querySelector('[fill]')?.getAttribute('fill') || n.getAttribute('fill'));
    assert.notEqual((await fill()).toLowerCase(), '#ffe599');
    await tab(second).locator('..').locator('.close-sheet').click();
    assert.equal(await tab(second).count(), 0);
    await page.reload();
    await waitLoaded(page);
    await page.selectOption('#diagram-quick-switch', first);
    assert.equal((await fill()).toLowerCase(), '#ffe599');
    assert.equal(await page.locator('#diagram-quick-switch option[value="' + second + '"]').count(), 1);
    await page.mouse.click(...await center(shape(sourceGuid)));
    await brush.click();
    await page.click('#appearance-reset');
    await page.waitForSelector('#btn-undo:enabled', { state: 'attached' });
    assert.notEqual((await fill()).toLowerCase(), '#ffe599');
    for (let n = await page.locator('.close-sheet').count(); n > 0; n--) await page.locator('.close-sheet').first().click();
    assert.equal(await page.locator('[data-modeler-kind=element]').count(), 0);
    await page.selectOption('#diagram-quick-switch', first);
    assert.ok(await shape(sourceGuid).isVisible());
  }));

test('AT-modeler-t4-16: resize edges and nest a composition without changing the relationship', t =>
  connectorScenario(t, async ({ page, shape, sourceGuid, targetGuid, center, drag, save, line, route }) => {
    // GIVEN a whole and part with an existing composition on a zoomed diagram
    await menuClick(page, '#btn-zoom-out');
    const whole = shape(sourceGuid), part = shape(targetGuid);
    const original = await whole.boundingBox(), other = await part.boundingBox();
    const initial = route();
    // WHEN dragging a corner or any edge THEN only the intended bounds move
    for (const [side,dx,dy] of [['se',85,76],['w',-20,0],['n',0,-20],['e',20,0],['s',0,20]]) {
      const box = await whole.boundingBox();
      const x = box.x + box.width * (side.includes('e') ? 1 : side === 'w' ? 0 : .5);
      const y = box.y + box.height * (side.includes('s') ? 1 : side === 'n' ? 0 : .5);
      await save(() => drag([x,y],dx,dy,async () => {
        const live = await whole.boundingBox();
        assert.ok(live.width > box.width + 3 || live.height > box.height + 3, side + ' live preview');
      }));
      const after = await whole.boundingBox();
      assert.ok(dx ? after.width > box.width + 3 : Math.abs(after.width-box.width) < 2);
      assert.ok(dy ? after.height > box.height + 3 : Math.abs(after.height-box.height) < 2);
      assert.deepEqual(await part.boundingBox(), other);
    }
    const enlarged = await whole.boundingBox();
    assert.ok(enlarged.width > original.width && enlarged.height > original.height);
    const corner = [enlarged.x + enlarged.width, enlarged.y + enlarged.height];
    await page.mouse.move(...corner);
    await page.mouse.down();
    await page.mouse.move(corner[0]-30, corner[1]-20, { steps:5 });
    await page.keyboard.press('Escape');
    await page.mouse.up();
    assert.deepEqual(await whole.boundingBox(), enlarged);
    await save(() => drag(corner,-24,-16));
    const smaller = await whole.boundingBox();
    assert.ok(smaller.width < enlarged.width && smaller.height < enlarged.height);
    assert.equal(smaller.x, enlarged.x);
    assert.equal(smaller.y, enlarged.y);
    const home = await center(part);
    const inside = await center(whole);
    // WHEN dropping the part inside the whole THEN no new link gesture, just suppress the existing edge
    await save(() => drag(home,inside[0]-home[0],inside[1]-home[1]));
    assert.ok(await page.isHidden('#relationship-menu'));
    assert.equal(await line.count(), 0);
    assert.equal(route().source, sourceGuid);
    assert.equal(route().target, targetGuid);
    await menuClick(page, '#btn-undo');
    await page.waitForSelector('#btn-redo:enabled', { state: 'attached' });
    assert.equal(await line.count(), 1);
    await save(() => menuClick(page, '#btn-redo'));
    await page.reload();
    await waitLoaded(page);
    assert.equal(await line.count(), 0);
    const nested = await center(part);
    const box = await whole.boundingBox();
    // Partial overlap is no longer containment, even with the pointer inside the whole.
    await save(() => drag(nested,box.x + box.width - 18 - nested[0],0));
    assert.equal(await line.count(), 1);
    const partial = await center(part);
    await save(() => drag(partial,box.x + box.width + 100 - partial[0],0));
    assert.equal(await line.count(), 1);
    assert.equal(route().Style, initial.Style);
    assert.equal(route().target, targetGuid);
  }, 340, 'Composition'));

test('AT-modeler-t4-17: top captions and independently movable connector labels with a temporary leader', t =>
  connectorScenario(t, async ({ page, sourceGuid, shape, center, line, point, drag, save, route }) => {
    // GIVEN two tall elements with a named relationship on a zoomed canvas
    await menuClick(page, '#btn-zoom-out');
    const box = await shape(sourceGuid).boundingBox();
    const name = await page.locator('.node-caption b').filter({ hasText: 'Source' }).first().boundingBox();
    assert.ok(name.y + name.height / 2 < box.y + box.height * .38, 'name sits near the top');
    const label = page.locator('[data-connector-label]').first();
    const leader = page.locator('#label-leader line');
    const before = route(), path = await line.getAttribute('d');
    const start = await center(label);
    const near = (a,b) => Math.hypot(a[0]-b[0],a[1]-b[1]) < 2;
    const expected = [start[0]+67,start[1]-54];
    // WHEN dragging the label THEN its own line stays fixed and the dashed leader follows.
    await save(() => drag(start,67,-54,async () => {
      assert.ok(await leader.isVisible());
      assert.ok(await leader.getAttribute('stroke-dasharray'));
      const ends = await leader.evaluate(l => [1, 2].map(i => {
        const p = new DOMPoint(l['x'+i].baseVal.value, l['y'+i].baseVal.value).matrixTransform(l.getScreenCTM());
        return [p.x, p.y];
      }));
      assert.ok(near(ends[0], await point(.5)), 'leader starts on the relationship');
      assert.ok(near(ends[1], expected), 'leader follows the label');
      assert.ok(near(await center(label), expected));
      assert.equal(await line.getAttribute('d'), path);
    }));
    assert.ok(await leader.isHidden());
    assert.ok(near(await center(label), expected));
    const moved = route();
    assert.equal(moved.Path, before.Path);
    assert.equal(moved.Style, before.Style);
    assert.match(moved.Geometry, /LMT=[^;]*OX=\d+:OY=-?\d+/);
    const pos = await center(label);
    await page.mouse.move(...pos);
    await page.mouse.down();
    await page.mouse.move(pos[0]-40,pos[1]+20,{ steps:4 });
    await page.keyboard.press('Escape');
    await page.mouse.up();
    assert.ok(await leader.isHidden());
    assert.ok(near(await center(label),pos));
    assert.deepEqual(route(),moved);
    await menuClick(page, '#btn-undo');
    await page.waitForSelector('#btn-redo:enabled', { state: 'attached' });
    assert.deepEqual(route(),before);
    await save(() => menuClick(page, '#btn-redo'));
    await page.reload();
    await waitLoaded(page);
    await menuClick(page, '#btn-zoom-out');
    assert.deepEqual(route(),moved);
    assert.ok(near(await center(label),expected));
  }));

test('AT-modeler-t4-18: Ctrl+U lists diagram occurrences and centers the selected element', t =>
  connectorScenario(t, async ({ page, sourceGuid, shape, center }) => {
    // GIVEN two occurrences and a third diagram with a different, identically named element
    const guid = () => '{' + require('node:crypto').randomUUID().toUpperCase() + '}';
    const second = guid(), third = guid(), other = guid(), unused = guid();
    const first = await page.inputValue('#diagram-quick-switch');
    const model = await fetchModel(new URL(page.url()).origin);
    const packageGuid = model.packages.find(p => !p.parentGuid).ea_guid;
    const geometry = { left: 1800, right: 1960, top: -950, bottom: -1030 };
    const result = await page.request.post(new URL('/api/modeler/mutations', page.url()).href, { data: { mutations: [
      ...[second,third].map((ea_guid,i) => ({ type:'addDiagram', packageGuid, diagram:{ ea_guid, name:'Sheet ' + i } })),
      { type:'addExistingElementToDiagram', diagramGuid:second, guid:sourceGuid, geometry },
      { type:'addElement', packageGuid, diagramGuid:third, geometry,
        element:{ ea_guid:other, name:'Source', type:'Application Component' } },
      { type:'addElement', packageGuid, element:{ ea_guid:unused, name:'Unused', type:'Application Component' } },
    ] } });
    assert.equal(result.status(), 200, await result.text());
    await page.reload();
    await waitLoaded(page);
    await page.selectOption('#diagram-quick-switch', third);
    const browser = id => page.locator('.browser-node[data-id="' + id + '"]');
    const list = page.locator('#usage-list');
    const check = async id => {
      assert.equal(await page.inputValue('#diagram-quick-switch'), id);
      assert.equal(await shape(sourceGuid).getAttribute('data-modeler-selected'), 'true');
      const [x,y] = await center(shape(sourceGuid));
      const [cx,cy] = await center(page.locator('#graph-container'));
      assert.ok(Math.hypot(cx-x,cy-y) < 3, JSON.stringify({x,y,cx,cy}));
    };
    // WHEN invoked from the browser THEN only real occurrences are available, including unopened diagrams.
    await browser(sourceGuid).click();
    await page.keyboard.press('Control+u');
    await list.waitFor();
    assert.deepEqual((await list.locator('option').evaluateAll(os => os.map(o => o.value))).sort(), [first,second].sort());
    await list.selectOption(second);
    await page.keyboard.press('Enter');
    await check(second);
    // WHEN invoked from the canvas THEN cancel preserves the selection and opening recenters.
    await shape(sourceGuid).click();
    await page.keyboard.press('Control+u');
    await list.waitFor();
    await page.keyboard.press('Escape');
    await check(second);
    await page.keyboard.press('Control+u');
    await list.selectOption(first);
    await page.click('#usage-open');
    await check(first);
    // WHEN reopening the current diagram after a pan THEN center even an already visible cell.
    const [x,y] = await center(page.locator('#graph-container'));
    await page.mouse.move(x,y);
    await page.mouse.down({ button:'middle' });
    await page.mouse.move(x+72,y+50,{ steps:5 });
    await page.mouse.up({ button:'middle' });
    assert.ok((await center(shape(sourceGuid)))[0] > x+60);
    await page.keyboard.press('Control+u');
    await list.selectOption(first);
    const bounds = await list.boundingBox();
    const index = await list.evaluate(n => n.selectedIndex);
    const height = await list.locator('option').first().evaluate(o => o.offsetHeight);
    await page.mouse.dblclick(bounds.x+35, bounds.y+6+(index+.5)*height);
    await page.waitForSelector('#usage-dialog', { state:'hidden' });
    await check(first);
    await browser(unused).click();
    await page.keyboard.press('Control+u');
    assert.ok(await page.isVisible('#usage-dialog'));
    assert.ok(await page.isDisabled('#usage-open'));
    assert.equal(await list.locator('option').count(), 0);
  }));

test('AT-modeler-t4-19: attributes independently follow browser and canvas selection', t =>
  connectorScenario(t, async ({ page, sourceGuid, targetGuid, shape, point }) => {
    // GIVEN a compact inspector and a separate dock
    assert.equal(await page.locator('#right :is(#create-element-form,#create-relationship-form,#member-list,#link-list,#attribute-list,#add-attribute)').count(), 0);
    const pane = page.locator('#attributes-pane');
    await menuClick(page, '#btn-toggle-right');
    assert.ok(await pane.isVisible());
    const select = id => page.locator('.browser-node[data-id="' + id + '"]').click();
    // WHEN creating from the dock THEN the selected owner's list and shared Notes follow
    await select(sourceGuid);
    const doc = await page.locator('#document').boundingBox();
    assert.ok((await pane.boundingBox()).y >= doc.y+doc.height-1);
    assert.deepEqual(await pane.locator('th').allTextContents(), ['名称','类型','作用域','构造型','别名','初始值']);
    await pane.locator('#add-attribute').click();
    await page.fill('#attribute-name','capacity');
    await page.fill('#attribute-type','Integer');
    await page.fill('#attribute-alias','容量');
    await page.fill('#attribute-stereotype','measure');
    await page.fill('#attribute-value','25');
    await page.click('#attribute-save');
    await page.waitForSelector('#attribute-dialog', { state:'hidden' });
    const row = pane.locator('tr[data-attribute-key]').filter({ hasText:'capacity' });
    assert.deepEqual(await row.locator('td').allTextContents(), ['capacity','Integer','Private','measure','容量','25']);
    await row.locator('td').nth(4).click();
    await page.keyboard.press('F2');
    await row.locator('input').fill('容量上限');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.querySelector('#attribute-list tr[data-attribute-key]')?.cells[4].textContent === '容量上限');
    await page.reload();
    await waitLoaded(page);
    await select(sourceGuid);
    assert.equal(await row.locator('td').nth(4).innerText(),'容量上限');
    await row.click();
    assert.match(await page.innerText('#notes-owner'), /capacity/);
    await menuClick(page, '#btn-fit');
    await shape(targetGuid).click();
    assert.equal(await row.count(), 0);
    assert.match(await pane.innerText(), /Target/);
    await shape(sourceGuid).click({ position:{ x:15, y:15 } });
    await row.dblclick();
    assert.equal(await page.inputValue('#attribute-name'), 'capacity');
    await page.keyboard.press('Escape');
    await page.mouse.click(...await point(.25));
    assert.ok(await pane.locator('#add-attribute').isDisabled());
    assert.equal(await row.count(), 0);
  }));

test('AT-modeler-t4-20: trace incoming and outgoing QEA relationships across diagrams in an independent dock', t =>
  connectorScenario(t, async ({ page, sourceGuid, targetGuid, shape, route }) => {
    // GIVEN Source → Target on the canvas and a branching cycle outside the diagram
    const model = await fetchModel(new URL(page.url()).origin);
    const packageGuid = model.packages.find(p => !p.parentGuid).ea_guid;
    const guid = () => '{' + require('node:crypto').randomUUID().toUpperCase() + '}';
    const [c,d,isolated] = [guid(), guid(), guid()];
    const node = (ea_guid,name) => ({ type:'addElement', packageGuid, element:{ ea_guid, name, type:'Application Component' } });
    const link = (sourceGuid,targetGuid,name) => ({ type:'addRelationship',
      relationship:{ sourceGuid, targetGuid, type:'Association', name } });
    const result = await page.request.post(new URL('/api/modeler/mutations', page.url()).href, { data:{ mutations:[
      node(c,'Third'), node(d,'Fourth'), node(isolated,'Alone'),
      link(targetGuid,c,'next'), link(c,d,'continues'), link(d,targetGuid,'returns'),
    ] } });
    assert.equal(result.status(), 200, await result.text());
    await page.reload();
    await waitLoaded(page);
    const before = route();
    const pane = page.locator('#trace-pane');
    const tree = pane.locator('#trace-tree');
    const branch = (parent,id) => parent.locator(':scope > li[data-guid="' + id + '"]');
    const first = branch(tree,targetGuid);
    // WHEN selecting on canvas and pinning Trace THEN only direct neighbors appear
    await shape(sourceGuid).click();
    await page.locator('[data-reveal="trace-pane"]').hover();
    await pane.locator('.dock-pin').click();
    assert.match(await pane.locator('#trace-root').innerText(), /Source/);
    assert.equal(await tree.locator('li').count(),1);
    assert.match(await first.innerText(),/Target/);
    assert.match(await first.innerText(),/uses/);
    const toggle = parent => parent.locator(':scope > .trace-row > .trace-toggle');
    await toggle(first).click();
    const children = parent => parent.locator(':scope > ul');
    const third = branch(children(first),c);
    const fourth = branch(children(third),d);
    assert.match(await branch(children(first),d).innerText(), /←.*returns/);
    assert.match(await third.innerText(), /→.*next/);
    await toggle(third).click();
    await toggle(fourth).click();
    const cycle = branch(children(fourth),targetGuid);
    assert.match(await cycle.innerText(), /循环/);
    assert.equal(await cycle.locator('button.trace-toggle').count(),0);
    await toggle(first).click();
    assert.ok(await third.isHidden());
    await toggle(first).click();
    assert.ok(await third.isVisible());
    // THEN navigating changes the root, and browser selection clears unrelated branches.
    await third.locator(':scope > .trace-row > .trace-go').click();
    assert.match(await pane.locator('#trace-root').innerText(), /Third/);
    assert.equal(await page.inputValue('#prop-name'), 'Third');
    await page.locator('.browser-node[data-id="' + isolated + '"]').click();
    assert.match(await tree.innerText(), /暂无关联/);
    await page.reload();
    await waitLoaded(page);
    assert.ok(await pane.isVisible());
    await page.locator('.browser-node[data-id="' + targetGuid + '"]').click();
    assert.match(await branch(tree,sourceGuid).innerText(), /←.*uses/);
    assert.deepEqual(route(),before);
  }));

test('AT-modeler-t4-21: float, resize and split docks relative to a diagram or another pane', t =>
  connectorScenario(t, async ({ page, route }) => {
    // GIVEN an open diagram and independent pinned panes
    const box = id => page.locator('#' + id).boundingBox();
    await page.click('#attributes-pane .dock-pin');
    const before = route(), browser = await box('left');
    const move = async (id,target,side,cancel = false) => {
      const handle = await page.locator('#' + id + ' .dock-title').boundingBox();
      const area = await box(target);
      await page.mouse.move(handle.x+16,handle.y+12);
      await page.mouse.down();
      await page.mouse.move(area.x+area.width*(side ? .61 : .41),area.y+area.height*.36,{steps:8});
      if (side) {
        const guide = page.locator('.dock-compass [data-direction="' + side + '"]');
        assert.ok(await guide.isVisible());
        const g = await guide.boundingBox();
        await page.mouse.move(g.x+g.width/2,g.y+g.height/2,{steps:4});
        assert.equal(await page.locator('.dock-preview').getAttribute('data-target'), target);
      }
      if (cancel) await page.keyboard.press('Escape');
      await page.mouse.up();
    };
    // WHEN dropping off the guides THEN float above the diagram and remember the resized frame
    await move('notes-pane','document');
    const floating = page.locator('#notes-pane.floating');
    assert.ok(await floating.isVisible());
    const start = await box('notes-pane');
    await page.mouse.move(start.x+start.width-5,start.y+start.height-5);
    await page.mouse.down();
    await page.mouse.move(start.x+start.width+35,start.y+start.height+30,{steps:6});
    await page.mouse.up();
    const resized = await box('notes-pane');
    assert.ok(resized.width > start.width+20 && resized.height > start.height+20);
    await page.reload();
    await waitLoaded(page);
    assert.deepEqual(await box('notes-pane'),resized);
    await move('notes-pane','document','right',true);
    assert.deepEqual(await box('notes-pane'),resized);
    // WHEN using document guides THEN only the middle area splits
    await move('notes-pane','document','bottom');
    const notes = await box('notes-pane'), doc = await box('document');
    assert.ok(notes.y >= doc.y+doc.height-1 && Math.abs(notes.width-doc.width)<2);
    assert.deepEqual(await box('left'),browser);
    // WHEN splitting the new region THEN only that region is subdivided
    await move('overview-pane','notes-pane','left');
    const map = await box('overview-pane'), after = await box('notes-pane');
    assert.ok(map.x+map.width <= after.x+1 && Math.abs(after.height-map.height)<2);
    assert.deepEqual(await box('document'),doc);
    await page.reload();
    await waitLoaded(page);
    assert.deepEqual(await box('overview-pane'),map);
    await page.click('#overview-pane .dock-pin');
    assert.ok(await page.isHidden('#overview-pane'));
    await page.locator('[data-reveal="overview-pane"]').hover();
    await page.click('#overview-pane .dock-pin');
    assert.deepEqual(await box('overview-pane'),map);
    const divider = await page.locator('#workspace > .dock-split > .dock-divider').boundingBox();
    await page.mouse.move(divider.x+20,divider.y+2);
    await page.mouse.down();
    await page.mouse.move(divider.x+20,divider.y-52,{steps:6});
    await page.mouse.up();
    assert.ok((await box('document')).height < doc.height-40);
    // WHEN the target itself moves THEN the remaining pane takes its old region.
    await move('notes-pane','left','top');
    const moved = await box('notes-pane'), left = await box('left');
    assert.ok(moved.y+moved.height <= left.y+1 && Math.abs(moved.width-left.width)<2);
    assert.ok(Math.abs((await box('overview-pane')).width-doc.width)<2);
    await move('notes-pane','document','right');
    assert.ok((await box('notes-pane')).x > (await box('document')).x);
    await menuClick(page, '#reset-docks');
    assert.equal(await page.locator('.dock-split').count(),1, 'default Features split');
    assert.equal(await page.locator('.floating').count(),0);
    assert.deepEqual(route(),before);
  }));

test('AT-modeler-t4-22: menu relationship filter highlights one hop only on selection', t =>
  connectorScenario(t, async ({ page, sourceGuid, targetGuid, shape, route }) => {
    // GIVEN Source → Target → Third with a separate branch into Source
    const model = await fetchModel(new URL(page.url()).origin);
    const diagramGuid = await page.inputValue('#diagram-quick-switch');
    const packageGuid = model.packages.find(p => !p.parentGuid).ea_guid;
    const guid = () => '{' + require('node:crypto').randomUUID().toUpperCase() + '}';
    const third = guid(), incoming = guid(), far = guid(), near = guid();
    const node = (ea_guid,name,left,top) => ({ type:'addElement', diagramGuid, packageGuid,
      element:{ ea_guid,name,type:'Application Component' },
      geometry:{ left,top,right:left+155,bottom:top-75 } });
    const link = (ea_guid,sourceGuid,targetGuid,name) => ({ type:'addRelationship', diagramGuid,
      relationship:{ ea_guid,sourceGuid,targetGuid,name,type:'Association' } });
    const result = await page.request.post(new URL('/api/modeler/mutations', page.url()).href,
      { data:{ mutations:[node(third,'Third',780,-340),node(incoming,'Incoming',60,-360),
        link(far,targetGuid,third,'far'),link(near,incoming,sourceGuid,'near')] } });
    assert.equal(result.status(),200,await result.text());
    await page.reload();
    await waitLoaded(page);
    await menuClick(page, '#btn-fit');
    const before = route();
    const filter = page.locator('#menu-view #diagram-filter');
    const label = id => page.locator('[data-connector-label="' + id + '"]');
    const opacity = loc => loc.evaluate(n => {
      let opacity = 1;
      for (; n && n.id !== 'graph-container'; n=n.parentElement) opacity *= Number(getComputedStyle(n).opacity);
      return opacity;
    });
    // WHEN the menu filter is off THEN ordinary selection does not fade anything
    await shape(sourceGuid).click();
    assert.equal(await opacity(shape(third)),1);
    assert.equal(await filter.inputValue(),'none');
    await menuSelect(page, '#diagram-filter', 'relationships');
    // THEN both directions stay bright, while the second hop including its labels fades
    for (const id of [incoming,sourceGuid,targetGuid,near]) assert.equal(await opacity(shape(id)),1);
    assert.equal(await opacity(label(near)),1);
    for (const loc of [shape(third),shape(far),label(far),page.locator('.node-caption b').filter({hasText:'Third'})]) {
      const alpha = await opacity(loc);
      assert.ok(alpha>0 && alpha<.5);
    }
    await menuClick(page, '#btn-zoom-out');
    assert.ok(await opacity(label(far)) < .5);
    await shape(third).click();
    assert.equal(await opacity(shape(far)),1);
    assert.ok(await opacity(shape(sourceGuid)) < .5);
    await page.locator('.browser-node[data-id="' + sourceGuid + '"]').click();
    assert.ok(await opacity(shape(far)) < .5);
    await menuSelect(page, '#diagram-filter', 'none');
    assert.equal(await opacity(shape(far)),1);
    assert.equal(await shape(sourceGuid).getAttribute('data-modeler-selected'),'true');
    await menuSelect(page, '#diagram-filter', 'relationships');
    await page.keyboard.press('Escape');
    assert.equal(await opacity(shape(third)),1);
    assert.equal(await opacity(label(far)),1);
    assert.deepEqual(route(),before);
  }));

test('AT-modeler-t4-23: Ctrl+C copies a cropped diagram selection as a PNG ClipboardItem', t =>
  connectorScenario(t, async ({ page, shape, sourceGuid, targetGuid, route }) => {
    // GIVEN a real browser with an isolated clipboard sink so tests never replace the desktop clipboard
    const diagramGuid = await page.inputValue('#diagram-quick-switch');
    await page.evaluate(() => {
      window.images = [];
      const drawn = new WeakMap();
      const fillText = CanvasRenderingContext2D.prototype.fillText;
      CanvasRenderingContext2D.prototype.fillText = function(text,...args) {
        if (!drawn.has(this.canvas)) drawn.set(this.canvas,[]);
        drawn.get(this.canvas).push(text);
        return fillText.call(this,text,...args);
      };
      const toBlob = HTMLCanvasElement.prototype.toBlob;
      HTMLCanvasElement.prototype.toBlob = function(...args) {
        window.header = drawn.get(this) || [];
        return toBlob.apply(this,args);
      };
      navigator.clipboard.write = async ([item]) => {
        const blob = await item.getType('image/png');
        const bitmap = await createImageBitmap(blob);
        const c = document.createElement('canvas');
        c.width = bitmap.width;
        c.height = bitmap.height;
        const ctx = c.getContext('2d');
        ctx.drawImage(bitmap,0,0);
        const dark = (x,y,w,h) => {
          const pixels = ctx.getImageData(x,y,w,h).data;
          let n = 0;
          for (let i=0;i<pixels.length;i+=4) if (pixels[i+3] && pixels[i]<160 && pixels[i+1]<160) n++;
          return n;
        };
        window.images.push({ width:c.width, height:c.height, type:blob.type,
          header:window.header, titleInk:dark(0,0,c.width,48), guidInk:dark(0,48,c.width,38),
          text:dark(c.width/2-100,120,200,85),
          middle:dark(c.width*.39,100,c.width*.22,c.height-100) });
        bitmap.close();
      };
    });
    const before = route();
    const copy = async n => {
      await page.keyboard.press('Control+c');
      await page.waitForFunction(n => window.images.length >= n || document.querySelector('.toast.error'), n);
      assert.equal(await page.locator('.toast.error').count(),0,await page.locator('.toast.error').allTextContents().then(a=>a.join()));
      return page.evaluate(() => window.images.at(-1));
    };
    // WHEN copying one node THEN include the text and crop out the rest of the view
    await shape(sourceGuid).click();
    const single = await copy(1);
    assert.equal(single.type,'image/png');
    // THEN the exported image itself carries the active diagram name and full EA GUID above the content.
    assert.deepEqual(single.header, ['diagram: Routing','diagram guid:' + diagramGuid]);
    assert.ok(single.titleInk>50 && single.guidInk>100);
    assert.ok(single.width >= 352 && single.width < 600 && single.text > 40,JSON.stringify(single));
    await menuClick(page, '#btn-zoom-out');
    const a = await shape(sourceGuid).boundingBox(), b = await shape(targetGuid).boundingBox();
    await page.mouse.move(a.x-10,a.y-10);
    await page.mouse.down();
    await page.mouse.move(b.x+b.width+10,b.y+b.height+10,{ steps:6 });
    await page.mouse.up();
    // WHEN copying a marquee THEN both elements and the connecting stroke appear
    const group = await copy(2);
    assert.deepEqual(group.header,single.header);
    assert.ok(group.width >= 1200 && group.height >= 640 && group.middle>30,JSON.stringify(group));
    assert.equal(await page.locator('#graph-container [data-modeler-selected=true]').count(),3);
    // THEN normal text copying is not intercepted and geometry is unchanged
    assert.ok(await page.locator('#shared-notes').evaluate(n => {
      n.focus();
      return n.dispatchEvent(new KeyboardEvent('keydown',{ bubbles:true,cancelable:true,key:'c',ctrlKey:true }));
    }));
    assert.deepEqual(route(),before);
    // WHEN the same element is copied from another diagram THEN long titles wrap and use that diagram's GUID.
    const second = '{' + require('node:crypto').randomUUID().toUpperCase() + '}';
    const name = '应用架构与跨系统依赖关系（研发评审版）'.repeat(3);
    const model = await fetchModel(new URL(page.url()).origin);
    const packageGuid = model.packages.find(p => !p.parentGuid).ea_guid;
    const result = await page.request.post(new URL('/api/modeler/mutations', page.url()).href, { data:{ mutations:[
      { type:'addDiagram', packageGuid, diagram:{ ea_guid:second, name } },
      { type:'addExistingElementToDiagram', diagramGuid:second, guid:sourceGuid,
        geometry:{ left:30, top:-40, right:190, bottom:-120 } },
    ] } });
    assert.equal(result.status(),200,await result.text());
    await menuClick(page, '#btn-refresh');
    await page.selectOption('#diagram-quick-switch',second);
    await shape(sourceGuid).click();
    const other = await copy(3);
    assert.equal(other.header.at(-1),'diagram guid:' + second);
    assert.equal(other.header.slice(0,-1).join(''),'diagram: ' + name);
    assert.ok(other.height > single.height);
  }));

test('AT-modeler-t4-24 GIVEN File Open WHEN switching and reopening recent workspaces THEN tabs stay independent', async t => {
  const probe = probeBrowser();
  if (!probe.ok) return t.skip(probe.reason);
  const {service,dir,file,base} = await startFixture('modeler-projects-');
  const other = path.join(dir,'second','isolated.qea');
  fs.mkdirSync(path.dirname(other));
  fs.copyFileSync(TEMPLATE,other);
  require('../argo/scripts/ea-mdg').writeMdgTechnology(path.dirname(other));
  const browser = await probe.pw.chromium.launch({headless:true,executablePath:probe.executablePath});
  try {
    const page = await browser.newPage();
    await page.goto(base);
    await waitLoaded(page);
    await page.click('[data-menu="file"] > button');
    await page.click('[data-action="open-project"]');
    await page.fill('#project-path',other+'missing');
    await page.click('#project-open');
    await page.waitForSelector('#project-error:not(:empty)');
    await page.fill('#project-path',other);
    await page.check('#project-new-tab');
    const opened = page.context().waitForEvent('page');
    await page.click('#project-open');
    const second = await opened;
    await waitLoaded(second);
    assert.ok((await second.textContent('#menu-file-path')).includes(other));
    assert.ok((await page.textContent('#menu-file-path')).includes(file));
    await second.reload();
    await waitLoaded(second);
    await second.keyboard.press('Control+o');
    await second.locator('#project-recent button').filter({hasText:file}).click();
    await second.waitForFunction(p=>document.querySelector('#menu-file-path')?.textContent.includes(p),file);
  } finally {
    await browser.close();
    await service.stop();
    fs.rmSync(dir,{recursive:true,force:true});
  }
});

test('AT-modeler-t4-25 GIVEN an empty launch directory WHEN choosing a project THEN the service restores it after restart', async t => {
  const probe = probeBrowser();
  if (!probe.ok) return t.skip(probe.reason);
  const {startModeler} = require('../scripts/modeler-cli');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'modeler-choose-'));
  const file = path.join(dir,'workspace','example.qea');
  fs.mkdirSync(path.dirname(file));
  fs.copyFileSync(TEMPLATE,file);
  const start = port => startModeler(['--choose','--workspace',dir,'--port',String(port)]);
  const browser = await probe.pw.chromium.launch({headless:true,executablePath:probe.executablePath});
  let server;
  try {
    server = await start(0);
    const page = await browser.newPage();
    await page.goto(server.url);
    await page.waitForSelector('#project-dialog');
    assert.equal(await page.locator('#project-env,#env-badge').count(),0);
    await page.click('[data-menu-trigger="file"]');
    await page.click('#menu-file [data-action="environment"]');
    await page.waitForSelector('#env-dialog');
    await page.click('#env-close');
    await page.click('#project-browse');
    await page.getByRole('button',{name:/workspace$/}).first().click();
    await page.click('#project-files button:text("example.qea")');
    await page.click('#project-open');
    await waitLoaded(page);
    const port = server.address.port;
    await server.service.stop();
    server = await start(port);
    await page.reload();
    await waitLoaded(page);
    assert.ok((await page.textContent('#menu-file-path')).includes(file));
  } finally {
    await browser.close();
    await server?.service.stop();
    fs.rmSync(dir,{recursive:true,force:true});
  }
});

test('AT-modeler-t4-26 GIVEN a project WHEN registering a second MDG THEN the toolbox can switch profiles',async t=>{
  const probe=probeBrowser();
  if(!probe.ok) return t.skip(probe.reason);
  const {service,dir,base,file,context}=await startFixture('modeler-browser-');
  const db=new (require('node:sqlite').DatabaseSync)(file);
  db.prepare("INSERT INTO t_object(Object_Type,Name,Stereotype,ea_guid,Package_ID) VALUES ('Class','Legacy',?,?,(SELECT min(Package_ID) FROM t_package))")
    .run(context.typeMapping.elements['Business Actor'].stereotype,'{11111111-1111-1111-1111-111111111111}');
  db.close();
  const other=require('../argo/scripts/ea-mdg').writeMdgTechnology(path.join(dir,'other'));
  // Keep identical stereotype short names, but give the fixture a distinct ID and Profile.
  const mapping = other.mapping;
  fs.writeFileSync(other.technologyPath,fs.readFileSync(other.technologyPath,'utf8')
    .replaceAll(mapping.profileName,'OtherProfile').replaceAll(mapping.diagramStereotype,'OtherView'));
  mapping.profileName = mapping.technologyId = 'OtherProfile';
  const browser=await probe.pw.chromium.launch({headless:true,executablePath:probe.executablePath});
  try {
    const page=await browser.newPage();
    await page.goto(base);
    await waitLoaded(page);
    const legacy = page.locator('.browser-node[data-id="{11111111-1111-1111-1111-111111111111}"]');
    await legacy.click({timeout:4000});
    const details = page.locator('#prop-mdg');
    assert.ok(await details.isVisible());
    assert.ok((await details.textContent()).includes(context.typeMapping.profileName));
    assert.match(await details.textContent(),/短名匹配/);
    assert.ok((await details.textContent()).includes(context.typeMapping.elements['Business Actor'].stereotype));
    await page.click('#toolbox-tab');
    await page.click('#toolbox-pages');
    await page.click('#mdg-tools [data-manage]');
    await page.waitForSelector('#mdg-usage:not(:empty)');
    assert.ok((await page.textContent('#mdg-usage')).includes(context.typeMapping.profileName));
    await page.fill('#mdg-path',other.technologyPath);
    await page.click('#mdg-add');
    await page.waitForFunction(()=>document.querySelectorAll('#mdg-list select').length===2);
    await page.waitForSelector('#mdg-usage select');
    await page.selectOption('#mdg-usage select',{index:1});
    assert.match(await page.textContent('#mdg-usage'),/已确认/);
    for (const width of [1280,390]) {
      await page.setViewportSize({width,height:760});
      const layout = await page.locator('#mdg-list').evaluate(list=>({
        width:list.querySelector('.mdg-row div').clientWidth,
        overflow:list.scrollWidth-list.clientWidth,
        control:list.querySelector('select').getBoundingClientRect().right <= list.getBoundingClientRect().right,
      }));
      assert.ok(layout.width>135 && layout.overflow<=1 && layout.control,JSON.stringify(layout));
    }
    await page.setViewportSize({width:1280,height:760});
    await page.click('#mdg-close');
    assert.match(await details.textContent(),/本机确认/);
    await page.reload();
    await waitLoaded(page);
    await page.click('#toolbox-pages');
    await page.click('#mdg-tools [data-page="OtherView"]');
    assert.ok((await page.locator('#toolbox-list').innerHTML()).includes(other.mapping.profileName));
    await page.click('#toolbox-pages');
    assert.equal(await page.getAttribute('#mdg-tools [data-page="OtherView"]','aria-pressed'),'true');
    await page.click('#mdg-tools [data-page=""]');
    assert.ok(!(await page.locator('#toolbox-list').innerHTML()).includes(other.mapping.profileName));
  } finally {await browser.close();await service.stop();fs.rmSync(dir,{recursive:true,force:true});}
});

test('AT-modeler-t4-27 GIVEN a projected connector WHEN model ids differ from EA GUIDs THEN show the edge unless explicitly hidden',t =>
  connectorScenario(t,async ({page,file,line,sourceGuid,targetGuid})=>{
    const db = new (require('node:sqlite').DatabaseSync)(file);
    try {
      const tag = db.prepare("INSERT INTO t_objectproperties(Object_ID,Property,Value) SELECT Object_ID,'schema_id',? FROM t_object WHERE ea_guid=?");
      tag.run('1249',sourceGuid);
      tag.run('1240',targetGuid);
      db.exec("INSERT INTO t_connectortag(ElementID,Property,VALUE) SELECT Connector_ID,'schema_id','projected-link' FROM t_connector WHERE Name='uses'");
      await page.reload();
      await waitLoaded(page);
      const model=await fetchModel(new URL(page.url()).origin);
      const rel=model.relationships.find(r=>r.name==='uses');
      assert.deepEqual([rel.source_id,rel.target_id],[sourceGuid,targetGuid]);
      await line.locator('..').locator('path[stroke]:not([visibility=hidden])').first().waitFor({state:'visible',timeout:4000});
      db.exec('UPDATE t_diagramlinks SET Hidden=1');
      await page.reload();
      await waitLoaded(page);
      assert.equal(await line.count(),0);
    } finally { db.close(); }
  }));

test('AT-modeler-t4-28 GIVEN an implicit edge WHEN hiding, restoring and undoing THEN only this occurrence changes',t=>
  connectorScenario(t,async ({page,file,line,selectLine})=>{
    const db=new (require('node:sqlite').DatabaseSync)(file);
    db.exec('DELETE FROM t_diagramlinks');
    db.close();
    await page.reload();
    await waitLoaded(page);
    await line.waitFor({state:'attached'});
    await selectLine();
    await page.keyboard.press('Delete');
    await line.waitFor({state:'detached'});
    await page.reload();
    await waitLoaded(page);
    assert.equal(await line.count(),0);
    await page.locator('#graph-container').click({button:'right',position:{x:15,y:15}});
    await page.locator('#context-menu button').filter({hasText:'显示隐藏的关系'}).click();
    await line.waitFor({state:'attached'});
    await menuClick(page, '#btn-undo');
    await line.waitFor({state:'detached'});
    await menuClick(page, '#btn-redo');
    await line.waitFor({state:'attached'});
    assert.equal(queryDb(file,d=>d.prepare('SELECT count(*) n FROM t_connector').get().n),1);
  }));

test('AT-modeler-t4-29 GIVEN visible and hidden relationships WHEN applying the visibility dialog THEN cancel is inert and one undo restores the diagram',t=>
  connectorScenario(t,async ({page,file,sourceGuid,targetGuid,line})=>{
    const diagramGuid=await page.inputValue('#diagram-quick-switch');
    const second='{'+require('node:crypto').randomUUID().toUpperCase()+'}';
    const added=await page.request.post(new URL('/api/modeler/mutations',page.url()).href,{data:{mutations:[
      {type:'addRelationship',diagramGuid,relationship:{ea_guid:second,name:'other',type:'Association',sourceGuid,targetGuid}},
      {type:'removeExistingRelationshipFromDiagram',diagramGuid,guid:second},
    ]}});
    assert.equal(added.status(),200,await added.text());
    const db=new (require('node:sqlite').DatabaseSync)(file);
    db.exec("DELETE FROM t_diagramlinks WHERE Hidden=0");
    db.close();
    await page.reload();
    await waitLoaded(page);
    const dialog=page.locator('#visibility-dialog');
    const uses=dialog.getByRole('row').filter({hasText:'uses'}).locator('input');
    const other=dialog.getByRole('row').filter({hasText:'other'}).locator('input');
    const open=async()=>{await page.keyboard.press('Control+Shift+i');await dialog.waitFor({timeout:4000});};
    const edge=page.locator('[data-connector-guid="'+second+'"]').first();
    await open();
    assert.equal(await dialog.locator('tbody tr').count(),2);
    assert.equal(await uses.isChecked(),true);
    assert.equal(await other.isChecked(),false);
    await dialog.locator('#visibility-filter').fill('uses');
    await dialog.locator('#visibility-none').click();
    assert.equal(await uses.isChecked(),false);
    await dialog.locator('#visibility-all').click();
    await dialog.locator('#visibility-filter').fill('');
    assert.equal(await uses.isChecked(),true);
    assert.equal(await other.isChecked(),false);
    await uses.uncheck();
    await other.check();
    await dialog.getByText('取消',{exact:true}).click();
    assert.equal(queryDb(file,d=>d.prepare('SELECT count(*) n FROM t_diagramlinks').get().n),1);
    await page.click('[data-menu="view"] > button');
    await page.click('#menu-view [data-action="visible-relations"]');
    assert.equal(await uses.isChecked(),true);
    assert.equal(await other.isChecked(),false);
    await uses.uncheck();
    await other.check();
    await dialog.getByText('确定',{exact:true}).click();
    await edge.waitFor({state:'attached'});
    assert.equal(await line.count(),0);
    await menuClick(page, '#btn-undo');
    await line.waitFor({state:'attached'});
    assert.equal(await edge.count(),0);
    await menuClick(page, '#btn-redo');
    await edge.waitFor({state:'attached'});
    await page.reload();
    await waitLoaded(page);
    await open();
    assert.equal(await uses.isChecked(),false);
    assert.equal(await other.isChecked(),true);
    await page.keyboard.press('Escape');
    assert.equal(await dialog.isVisible(),false);
  }));

test('AT-modeler-t4-30 GIVEN collapsed tree WHEN Alt+G or Find in Project Browser THEN reveal the exact element without changing diagram', t =>
  connectorScenario(t, async ({page,sourceGuid,targetGuid,shape}) => {
    const diagram = await page.inputValue('#diagram-quick-switch');
    const check = async guid => {
      const row = page.locator('#views .browser-node[data-id="' + guid + '"]');
      await row.waitFor({ timeout:4000 });
      assert.equal(await row.evaluate(node => node === document.activeElement),true);
      assert.equal(await row.getAttribute('aria-pressed'),'true');
      assert.equal(await page.inputValue('#diagram-quick-switch'),diagram);
    };
    await page.click('#browser-fold');
    await page.click('#view-management');
    await shape(sourceGuid).click();
    await page.keyboard.press('Alt+g');
    await check(sourceGuid);
    await page.click('#browser-fold');
    await page.click('#left .dock-pin');
    await shape(targetGuid).click({button:'right'});
    await page.locator('#context-menu').getByText('查找',{exact:true}).hover({timeout:4000});
    await page.locator('#context-menu').getByText(/在项目浏览器/).click({timeout:4000});
    await check(targetGuid);
  }));

test('AT-modeler-t4-31 GIVEN canonical element WHEN dragging and resizing in draft and canonical diagrams THEN bounds persist and undo works', t =>
  connectorScenario(t, async ({page,file,shape,sourceGuid,center,save,drag,attached}) => {
    const db = new (require('node:sqlite').DatabaseSync)(file);
    try {
      db.prepare("INSERT INTO t_objectproperties (Object_ID,Property,Value,ea_guid) SELECT Object_ID,'schema_id','protected','{TAG-PROTECTED}' FROM t_object WHERE ea_guid=?").run(sourceGuid);
      for (const canonical of [false,true]) {
        if (canonical) db.exec("UPDATE t_diagram SET StyleEx='schema_view_id=protected;'");
        await page.reload();
        await waitLoaded(page);
        const node = shape(sourceGuid);
        const read = () => db.prepare('SELECT RectLeft x,RectRight-RectLeft w,RectTop-RectBottom h FROM t_diagramobjects JOIN t_object USING(Object_ID) WHERE ea_guid=?').get(sourceGuid);
        const before = read();
        const start = await center(node);
        await save(()=>drag(start,45,25));
        const moved = read();
        assert.ok(moved.x > before.x);
        const b = await node.boundingBox();
        await save(()=>drag([b.x+b.width,b.y+b.height],32,24));
        const resized = read();
        assert.ok(resized.w>moved.w && resized.h>moved.h);
        await save(()=>menuClick(page, '#btn-undo'));
        assert.deepEqual(read(),moved);
        await save(()=>menuClick(page, '#btn-redo'));
        await page.reload();
        await waitLoaded(page);
        assert.deepEqual(read(),resized);
        await attached('canonical bounds');
      }
    } finally { db.close(); }
  }));

test('AT-modeler-t4-32 GIVEN EA menus WHEN switching tasks THEN diagram, layout, windows and element navigation are scoped', t =>
  connectorScenario(t,async ({page,shape,sourceGuid})=>{
    await page.click('[data-menu-trigger="layout"]');
    assert.ok(await page.isVisible('#menu-layout [data-action="route"]'));
    await page.hover('[data-menu-trigger="window"]');
    assert.ok(await page.isHidden('#menu-layout'));
    await page.click('#menu-window [data-action="show-toolbox"]');
    assert.ok(await page.isVisible('#toolbox'));
    await page.click('[data-menu-trigger="view"]');
    assert.ok(await page.isVisible('#menu-view [data-action="visible-relations"]'));
    await page.keyboard.press('Escape');
    await shape(sourceGuid).click({button:'right'});
    await page.locator('.ctx-find > button').hover();
    await page.click('[data-context-action="find-usage"]');
    assert.ok(await page.isVisible('#usage-dialog'));
    await page.keyboard.press('Escape');
    await page.click('[data-menu-trigger="create"]');
    await page.keyboard.press('ArrowDown');
    assert.equal(await page.evaluate(()=>document.activeElement.dataset.action),'focus-new-diagram');
    await page.keyboard.press('Escape');
    assert.ok(await page.isHidden('#menu-create'));
  }));

test('AT-modeler-t4-33 GIVEN a diagram and a package WHEN using Tests THEN create, edit, undo and reopen native cases by owner',t=>
  connectorScenario(t,async({page,shape,sourceGuid,targetGuid,save})=>{
    const model=await fetchModel(new URL(page.url()).origin);
    const parentGuid=model.packages.find(p=>!p.parentGuid).ea_guid;
    const guid='{'+require('node:crypto').randomUUID().toUpperCase()+'}';
    const res=await page.request.post(new URL('/api/modeler/mutations',page.url()).href,{data:{mutations:[
      {type:'addPackage',parentGuid,package:{name:'Suite',ea_guid:guid}}
    ]}});
    assert.equal(res.status(),200,await res.text());
    await page.reload();await waitLoaded(page);
    const open=async()=>{await page.click('[data-menu-trigger="window"]');await page.click('[data-action="show-tests"]');};
    const add=async name=>{
      await page.click('#test-add');
      await page.fill('#test-name',name);
      await page.selectOption('#test-class','4');
      await page.fill('#test-acceptance','确认结果');
      await save(()=>page.click('#test-save'));
      await page.waitForSelector('#test-dialog',{state:'hidden'});
      assert.ok((await page.innerText('#test-rows')).includes(name));
    };
    await shape(sourceGuid).click();await open();
    await page.click('#tests-pane .dock-pin');
    await add('Element case');
    await page.click('#test-rows tr');
    await page.keyboard.press('Delete');
    assert.equal(await page.isVisible('#dialog-backdrop'),false);
    await page.locator('#test-tabs button').filter({hasText:'单元'}).click();
    assert.equal(await page.locator('#test-rows tr').count(),0);
    await page.locator('#test-tabs button').filter({hasText:'验收'}).click();
    await page.dblclick('#test-rows tr');
    await page.fill('#test-name','Changed');
    await save(()=>page.click('#test-save'));
    await save(()=>menuClick(page, '#btn-undo'));
    assert.match(await page.innerText('#test-rows'),/Element case/);
    await shape(targetGuid).click();
    assert.doesNotMatch(await page.innerText('#test-rows'),/Element case/);
    const pkg=page.locator('.browser-node[data-id="'+guid+'"]');
    await pkg.click();await add('Package case');
    await page.reload();await waitLoaded(page);await pkg.click();await open();
    await page.dblclick('#test-rows tr');
    assert.equal(await page.inputValue('#test-name'),'Package case');
    assert.equal(await page.inputValue('#test-acceptance'),'确认结果');
    await page.keyboard.press('Escape');
  }));

test('AT-modeler-t4-34 GIVEN missing settings WHEN saving environment THEN show sources and never redisplay credentials', async t=>{
  const probe=probeBrowser();
  if (!probe.ok) return t.skip(probe.reason);
  const {service,dir,base}=await startFixture('modeler-env-');
  const browser=await probe.pw.chromium.launch({headless:true,executablePath:probe.executablePath});
  try {
    const page=await browser.newPage();
    page.setDefaultTimeout(8000);
    await page.goto(base);await waitLoaded(page);
    assert.equal(await page.locator('#env-badge,#project-env').count(),0);
    await page.waitForSelector('#env-warning:visible');
    assert.equal(await page.getByRole('button',{name:/环境配置/}).count(),0);
    await page.click('[data-menu-trigger="file"]');
    await page.click('#menu-file [data-action="environment"]');
    await page.fill('#env-ARGO_NEO4J_DATABASE_USERNAME','alice');
    await page.fill('#env-ARGO_NEO4J_DATABASE_PASSWORD','test-only-value');
    await page.click('#env-save');
    await page.waitForFunction(()=>document.querySelector('#env-message').textContent.includes('已保存'));
    await page.click('#env-close');
    await page.click('[data-menu-trigger="file"]');
    await page.click('[data-action="environment"]');
    await page.waitForSelector('#env-ARGO_NEO4J_DATABASE_USERNAME');
    assert.equal(await page.inputValue('#env-ARGO_NEO4J_DATABASE_USERNAME'),'alice');
    assert.equal(await page.inputValue('#env-ARGO_NEO4J_DATABASE_PASSWORD'),'');
    assert.ok(!((await page.content()).includes('test-only-value')));
    await page.fill('#env-ARGO_NEO4J_DATABASE_PASSWORD','discard');
    await page.click('#env-close');
    assert.match(fs.readFileSync(path.join(dir,'user-env','.env'),'utf8'),/PASSWORD=test-only-value/);
  } finally {await browser.close();await service.stop();fs.rmSync(dir,{recursive:true,force:true});}
});

test('AT-modeler-t4-35 GIVEN a styled element WHEN switching drawing modes THEN sketch strokes persist and normal restores fill',t=>
  connectorScenario(t,async({page,file,shape,sourceGuid,save,attached})=>{
    const db=new (require('node:sqlite').DatabaseSync)(file);
    db.exec("UPDATE t_diagramobjects SET ObjectStyle='BCol=255;'");
    db.close();
    await page.reload();await waitLoaded(page);
    const set=async mode=>{
      await page.click('[data-menu-trigger="layout"]');
      await save(()=>page.click('[data-drawing-style="'+mode+'"]'));
    };
    const fill=()=>shape(sourceGuid).locator('[fill]:not([fill="none"])').first().getAttribute('fill');
    const initial=await fill();
    assert.equal(initial.toLowerCase(),'#ff0000');
    await set('handdrawn');
    assert.equal(await fill(),initial);
    assert.ok(await shape(sourceGuid).locator('[data-sketch]').count());
    assert.ok(await page.locator('[data-modeler-kind=relationship] [data-sketch]').count());
    await set('whiteboard');
    assert.equal(await fill(),'#ffffff');
    await page.reload();await waitLoaded(page);
    assert.equal(await fill(),'#ffffff');
    await menuClick(page, '#btn-zoom-in');
    assert.ok(await shape(sourceGuid).locator('[data-sketch]').count());
    await attached('whiteboard');
    await set('normal');
    assert.equal(await fill(),initial);
    assert.equal(await page.locator('[data-sketch]').count(),0);
    await menuClick(page, '#btn-undo');
    await page.waitForSelector('#btn-redo:enabled', { state: 'attached' });
    assert.equal(await fill(),'#ffffff');
  }));

test('AT-modeler-t4-36 GIVEN a diagram WHEN switching application skins THEN keep selection and QEA, sync windows and remember preference',t=>
  connectorScenario(t,async({page,file,shape,sourceGuid})=>{
    const before=fs.readFileSync(file);
    const node=shape(sourceGuid);
    const bar=()=>page.locator('#topbar').evaluate(n=>getComputedStyle(n).backgroundColor);
    const fill=()=>node.locator('rect').first().getAttribute('fill');
    assert.equal(await page.locator('html').getAttribute('data-skin'),'codex');
    const initial=await bar(),color=await fill();
    const theme=async id=>{
      await page.click('[data-menu-trigger="window"]');
      await page.click('#menu-window [data-skin-id="'+id+'"]');
    };
    await node.click();
    await theme('classic');
    assert.notEqual(await bar(),initial);
    assert.equal(await fill(),color);
    assert.equal(await node.getAttribute('data-modeler-selected'),'true');
    const [other]=await Promise.all([page.waitForEvent('popup'),page.evaluate(()=>{window.open(location.href,'_blank');})]);
    await waitLoaded(other);
    assert.equal(await other.locator('html').getAttribute('data-skin'),'classic');
    await page.reload();await waitLoaded(page);
    assert.notEqual(await bar(),initial);
    await theme('codex');
    await other.waitForSelector('html[data-skin="codex"]',{timeout:3000});
    assert.equal(await bar(),initial);
    assert.ok(before.equals(fs.readFileSync(file)));
    await other.close();
  }));

test('AT-modeler-t4-37 GIVEN an open QEA WHEN searching by SQL THEN reuse templates, navigate and reject unsafe SQL', t =>
  connectorScenario(t, async ({page, sourceGuid}) => {
    const open = async () => {
      await page.keyboard.press('Control+f');
      await page.waitForSelector('#sql-search');
      assert.equal(await page.locator('#canvas-wrap').evaluate(el => getComputedStyle(el).opacity),'0');
    };
    const run = async () => {
      const response = page.waitForResponse(r => r.url().endsWith('/api/modeler/search'));
      await page.click('#sql-run');
      return (await response).status();
    };
    await open();
    await page.fill('#sql-term','Source');
    await page.keyboard.press('Enter');
    await page.waitForSelector('#sql-grid tbody td');
    assert.equal(await page.locator('#sql-grid tbody tr').count(),1);
    assert.equal(await page.isHidden('#sql-code'),true);
    await page.click('#sql-edit');
    assert.equal(await page.isVisible('#sql-code'),true);
    await page.click('#sql-edit');
    await page.click('#sql-new');
    await page.fill('#sql-name','By GUID');
    await page.fill('#sql-code', "SELECT ea_guid AS CLASSGUID, Object_Type AS CLASSTYPE, Name FROM t_object WHERE ea_guid = '<Search Term>'");
    await page.click('#sql-save');
    await page.reload();
    await waitLoaded(page);
    await open();
    await page.selectOption('#sql-group','user');
    await page.selectOption('#sql-template',{label:'By GUID'});
    await page.click('#sql-copy');
    await page.fill('#sql-name','Duplicate');
    await page.keyboard.press('Control+s');
    assert.equal(await page.locator('#sql-template option').count(),2);
    await page.selectOption('#sql-template',{label:'By GUID'});
    await page.fill('#sql-term',sourceGuid);
    assert.equal(await run(),200);
    await page.locator('#sql-grid tbody tr').first().dblclick();
    await page.waitForSelector('#sql-search',{state:'hidden'});
    assert.equal(await page.locator('[data-modeler-selected=true]').count()>0,true);
    await open();
    await page.fill('#sql-term', "x' OR 1=1 --");
    assert.equal(await run(),200);
    await page.waitForSelector('#sql-grid tbody tr',{state:'detached'});
    if (await page.isHidden('#sql-code')) await page.click('#sql-edit');
    for (const sql of ['DELETE FROM t_object', 'SELECT 1; SELECT 2', "ATTACH DATABASE ':memory:' AS other", 'PRAGMA user_version=7','WITH a AS (SELECT 1) UPDATE t_object SET Name=NULL']) {
      await page.fill('#sql-code',sql);
      assert.equal(await run(),400);
    }
    await page.fill('#sql-code','WITH a AS (SELECT 42 n) SELECT n, NULL, 3 FROM a;');
    assert.equal(await run(),200);
    await page.waitForSelector('#sql-grid tbody td');
    assert.equal(await page.locator('#sql-grid tbody td').first().innerText(),'42');
    page.once('dialog', dialog => dialog.accept());
    await page.click('#sql-delete');
    assert.equal(await page.locator('#sql-template option').filter({hasText:'By GUID'}).count(),0);
  }));

test('AT-modeler-t4-38 GIVEN SQL results WHEN selecting a row THEN synchronize panes and navigate via Alt+G, Ctrl+U and the open diagram list', t =>
  connectorScenario(t, async ({page,sourceGuid}) => {
    const diagram = await page.inputValue('#diagram-quick-switch');
    await page.keyboard.press('Control+f');
    assert.ok(await page.isHidden('#sql-code'));
    await page.click('#sql-run');
    const row = page.locator('#sql-grid tbody tr').filter({hasText:'Source'}).first();
    await row.click();
    assert.equal(await page.inputValue('#prop-name'),'Source');
    for (const id of ['notes-owner','trace-root','test-owner']) assert.match(await page.textContent('#'+id),/Source/);
    await page.keyboard.press('Alt+g');
    assert.equal(await page.locator('.browser-node:focus').getAttribute('data-id'),sourceGuid);
    assert.ok(await page.isVisible('#sql-search'));
    await page.keyboard.press('Control+u');
    await page.waitForSelector('#usage-dialog');
    assert.match(await page.textContent('#usage-element'), /Source/);
    await page.selectOption('#usage-list',diagram);
    await page.click('#usage-open');
    assert.ok(await page.isHidden('#sql-search'));
    assert.equal(await page.inputValue('#prop-name'),'Source');
    await page.keyboard.press('Control+f');
    const pages = page.locator('#open-diagrams');
    assert.equal(await pages.locator('option').count(),2);
    assert.equal(await pages.locator('option:checked').innerText(),'在项目中搜索');
    await page.click('#sql-edit');
    await pages.selectOption(diagram);
    assert.ok(await page.isHidden('#sql-search'));
    await pages.selectOption({label:'在项目中搜索'});
    assert.ok(await page.isVisible('#sql-code'));
    assert.ok(await row.isVisible());
    assert.equal(await row.getAttribute('aria-selected'),'true');
    await page.click('[aria-label="关闭搜索"]');
    assert.equal(await pages.locator('option').count(),1);
    assert.equal(await pages.inputValue(),diagram);
    await page.keyboard.press('Control+f');
    await page.click('#sql-edit');
    await page.fill('#sql-code',"SELECT Object_ID, Name FROM t_object WHERE Name='Target'");
    await page.click('#sql-run');
    await page.locator('#sql-grid tbody tr').first().click();
    assert.equal(await page.inputValue('#prop-name'),'Target');
    await page.fill('#sql-code','SELECT 42 AS total');
    await page.click('#sql-run');
    await page.locator('#sql-grid tbody tr').first().click();
    await page.keyboard.press('Control+u');
    assert.ok(await page.isHidden('#usage-dialog'));
  }));

test('AT-modeler-t4-39 GIVEN a recorded edit WHEN reviewing the audit page THEN show object history, change sets, differences and confirmed recovery', t =>
  connectorScenario(t, async ({page,sourceGuid}) => {
    const auditMenu = async action => {
      await page.click('[data-menu-trigger="audit"]');
      await page.click('[data-action="' + action + '"]');
    };
    const diagram = await page.inputValue('#diagram-quick-switch');
    const response = await page.request.post(new URL('/api/modeler/mutations',page.url()).href, {
      data:{mutations:[{type:'updateElement',guid:sourceGuid,patch:{name:'Review Source'}}]}
    });
    assert.equal(response.status(),200);
    await page.reload();
    await waitLoaded(page);
    await page.click('.browser-node[data-id="' + sourceGuid + '"]');
    await auditMenu('show-history');
    const history = page.locator('#history-list button').first();
    await history.waitFor();
    assert.match(await page.textContent('#history-owner'),/Review Source/);
    await history.click();
    await page.waitForSelector('#audit-page');
    assert.equal(await page.innerText('#open-diagrams option:checked'),'变更与审计');
    const details = page.locator('#audit-detail');
    await details.getByText('Source',{exact:true}).first().waitFor();
    assert.match(await details.textContent(),/Review Source/);
    await page.keyboard.press('Control+u');
    await page.waitForSelector('#usage-dialog');
    assert.match(await page.innerText('#usage-element'), /Review Source/);
    await page.click('#usage-cancel');
    await page.selectOption('#audit-source','agent');
    assert.equal(await page.locator('#audit-rows tr[data-event]').count(),0);
    await page.selectOption('#audit-source','modeler');
    await page.fill('#audit-query','Review Source');
    const row = page.locator('#audit-rows tr[data-event]').first();
    await row.locator('input').check();
    await page.click('#audit-create');
    await page.fill('#audit-title','Review rename');
    await page.fill('#audit-reason','Check the new name');
    await page.click('#audit-create-save');
    await page.waitForSelector('#audit-sets option:checked:not([value=""])',{state:'attached'});
    assert.match(await page.textContent('#audit-sets option:checked'), /Review rename/);
    await page.click('#audit-review');
    await page.selectOption('#audit-verdict','changes_requested');
    await page.fill('#audit-comment','Restore the original name');
    await page.click('#audit-review-save');
    await page.getByText('Restore the original name',{exact:false}).first().waitFor();
    await page.keyboard.press('Control+f');
    assert.ok(await page.isHidden('#audit-page'));
    await page.selectOption('#open-diagrams',{label:'变更与审计'});
    await page.click('#audit-preview');
    await page.waitForSelector('#audit-restore-dialog[open]');
    const elementName = async () => (await fetchModel(page.url().replace(/\/$/,''))).elements.find(e=>e.ea_guid===sourceGuid).name;
    assert.equal(await elementName(),'Review Source');
    await page.click('#audit-restore-cancel');
    assert.equal(await elementName(),'Review Source');
    await page.click('#audit-preview');
    await page.click('#audit-restore-apply');
    await page.waitForSelector('#audit-restore-dialog',{state:'hidden'});
    assert.equal(await elementName(),'Source');
    await page.selectOption('#open-diagrams',diagram);
    assert.ok(await page.isHidden('#audit-page'));
    assert.ok(await page.isVisible('#graph-container'));
  }));

test('AT-modeler-t4-40 GIVEN an open page WHEN Agent edits externally THEN audit reads latest properties and copies semantic fields only',t=>
  connectorScenario(t,async ({page,file,sourceGuid})=>{
    await page.context().grantPermissions(['clipboard-read','clipboard-write']);
    const agent=require('../argo/scripts/qea-semantic-mcp');
    const rename=name=>agent.applyMutations(file,[{type:'updateElement',guid:sourceGuid,patch:{name}}]);
    rename('Source Agent');
    await page.click('[data-menu-trigger="audit"]');
    await page.click('[data-action="audit-log"]');
    const rows=page.locator('#audit-rows tr[data-event]');
    await rows.first().click();
    assert.equal(await page.inputValue('#prop-name'),'Source Agent');
    rename('Source Agent review');
    await page.click('#audit-refresh');
    await rows.first().getByText('Source Agent review',{exact:true}).waitFor();
    await rows.first().click();
    assert.equal(await page.inputValue('#prop-name'),'Source Agent review');
    await rows.last().click();
    await page.click('#audit-copy');
    await page.waitForFunction(async()=> (await navigator.clipboard.readText()).includes('qea_read_changes'));
    const text=await page.evaluate(()=>navigator.clipboard.readText());
    assert.doesNotMatch(text,/RectLeft|ObjectStyle|Sequence|RectBottom/);
  }));

test('AT-modeler-t4-41 GIVEN 82 agent edits WHEN selecting a custom time window across pages THEN review net changes and retain raw events',t=>
  connectorScenario(t,async ({page,file,sourceGuid})=>{
    const agent=require('../argo/scripts/qea-semantic-mcp');
    for(let i=0;i<82;i++) agent.applyMutations(file,[{type:'updateElement',guid:sourceGuid,acknowledgeLoss:true,patch:{name:'Revision '+i}}]);
    await page.click('[data-menu-trigger="audit"]');
    await page.click('[data-action="audit-log"]');
    await page.waitForSelector('#audit-rows tr[data-event]');
    await page.selectOption('#audit-source','agent');
    await page.selectOption('#audit-period','custom');
    await page.fill('#audit-from','2099-01-01T09:00');
    assert.equal(await page.locator('#audit-rows tr[data-event]').count(),0);
    await page.fill('#audit-to','2098-01-01T09:00');
    assert.ok(await page.isVisible('#audit-range-error'));
    await page.fill('#audit-from','2000-01-01T09:00');
    await page.click('#audit-select-results');
    assert.match(await page.textContent('#audit-create'),/82/);
    await page.click('#audit-next');
    assert.equal(await page.locator('#audit-rows input:checked').count(),2);
    await page.click('#audit-create');
    await page.fill('#audit-title','Batch');
    await page.click('#audit-create-save');
    await page.waitForSelector('#audit-detail .audit-net');
    assert.equal(await page.locator('#audit-detail .audit-change').count(),1);
    assert.match(await page.textContent('#audit-detail'),/Revision 81/);
    assert.doesNotMatch(await page.textContent('#audit-detail'),/Revision 40/);
    await page.selectOption('#audit-order','asc');
    await page.locator('#audit-rows tr[data-event]').first().click();
    assert.match(await page.textContent('#audit-detail'),/Revision 0/);
    await page.click('#audit-net');
    assert.match(await page.textContent('#audit-detail'),/Revision 81/);
  }));

test('AT-modeler-t4-42 GIVEN reversals, distinct diagrams and gaps WHEN summarizing THEN isolate changes without rewriting history',async ()=>{
  const {netChanges}=await import('../web/modeler-audit.js');
  const move=(diagramGuid,x,y)=>({changes:[{kind:'member',guid:'A',diagramGuid,op:'update',category:'layout',before:{x},after:{x:y}}]});
  const events=[move('D',50,60),move('D',10,20),move('B',10,0),move('B',0,10),move('D',0,10)];
  const original=JSON.stringify(events);
  assert.deepEqual(netChanges(events).map(c=>[c.diagramGuid,c.before.x,c.after.x]),[['D',0,20],['D',50,60]]);
  assert.equal(JSON.stringify(events),original);
});

test('AT-modeler-t4-43 GIVEN composition WHEN previewing and applying nested grid THEN cancel is pure and one undo restores geometry',t=>
  connectorScenario(t,async ({page,file,save})=>{
    const bounds=()=>queryDb(file,db=>db.prepare('SELECT RectLeft,RectTop,RectRight,RectBottom FROM t_diagramobjects ORDER BY Object_ID').all());
    const original=bounds();
    const count=()=>require('../argo/scripts/qea-audit').read(file).events.length;
    const initial=count();
    const open=async()=>{
      await page.click('[data-menu-trigger="layout"]');
      await page.click('[data-action="nested-layout"]');
      await page.waitForSelector('#nested-preview rect');
    };
    await open();
    await page.click('#nested-cancel');
    assert.deepEqual(bounds(),original);
    assert.equal(count(),initial);
    await open();
    await save(()=>page.click('#nested-apply'));
    assert.equal(count(),initial+1);
    const [a,b]=bounds().slice(-2);
    const contains=(r,p)=>r.RectLeft<p.RectLeft && r.RectRight>p.RectRight && r.RectTop>p.RectTop && r.RectBottom<p.RectBottom;
    assert.ok(contains(a,b)||contains(b,a));
    await menuClick(page,'#btn-undo');
    await page.waitForSelector('#btn-redo:enabled',{state:'attached'});
    assert.deepEqual(bounds(),original);
  },340,'Composition'));

test('AT-modeler-t4-44 GIVEN an unpositioned member and implicit connector WHEN undoing nested layout THEN restore original storage',t=>
  connectorScenario(t,async ({page,file,targetGuid,save})=>{
    const db=new DatabaseSync(file);
    try {
      db.prepare('UPDATE t_diagramobjects SET RectLeft=0,RectTop=0,RectRight=0,RectBottom=0 WHERE Object_ID=(SELECT Object_ID FROM t_object WHERE ea_guid=?)').run(targetGuid);
      db.exec('DELETE FROM t_diagramlinks');
    } finally { db.close(); }
    const state=()=>queryDb(file,d=>[d.prepare('SELECT COUNT(*) AS n FROM t_diagramlinks').get().n,
      d.prepare('SELECT RectLeft,RectTop,RectRight,RectBottom FROM t_diagramobjects ORDER BY Object_ID').all()]);
    const before=state();
    await page.reload();
    await waitLoaded(page);
    await page.click('[data-menu-trigger="layout"]');
    await page.click('[data-action="nested-layout"]');
    await save(()=>page.click('#nested-apply'));
    assert.equal(state()[0],1);
    await menuClick(page,'#btn-undo');
    await page.waitForSelector('#btn-redo:enabled',{state:'attached'});
    assert.deepEqual(state(),before);
  }));

test('AT-modeler-t4-45 GIVEN a connected diagram WHEN switching ranked previews THEN only the selected layout and caption are saved and undoable',t=>
  connectorScenario(t,async ({page,file,save,route})=>{
    const before=route();
    const count=()=>require('../argo/scripts/qea-audit').read(file).events.length;
    const initial=count();
    await page.click('[data-menu-trigger="layout"]');
    await page.click('[data-action="nested-layout"]');
    await page.waitForSelector('#nested-options button');
    const choices=page.locator('#nested-options button');
    assert.ok(await choices.count()>=2);
    await choices.last().click();
    assert.equal(await choices.last().getAttribute('aria-pressed'),'true');
    assert.equal(await page.locator('#nested-preview .route-label').count(),1);
    assert.equal(count(),initial);
    await save(()=>page.click('#nested-apply'));
    assert.match(route().Geometry,/LMT=.*OX=/);
    assert.match(route().Style,/(?:^|;)TREE=OR(?:;|$)/i);
    assert.equal(count(),initial+1);
    await menuClick(page,'#btn-undo');
    await page.waitForSelector('#btn-redo:enabled',{state:'attached'});
    assert.deepEqual(route(),before);
  }));

test('AT-Custom-continuous GIVEN a Custom line WHEN Ctrl-dragging THEN preview one bend and attached endpoints before saving once', t =>
  connectorScenario(t, async ({page, style, point, bends, center, attached, drag, save, selectLine, route}) => {
    await selectLine();
    await save(() => style.selectOption('custom'));
    const before = route();
    const ends = () => Promise.all([point(0), point(1)]);
    const distance = (a, b) => Math.hypot(a[0]-b[0], a[1]-b[1]);
    const initial = await ends();
    const [x, y] = await point(.34);
    let writes = 0;
    page.on('request', req => {
      if (req.method()==='POST' && req.url().endsWith('/api/modeler/mutations')) writes++;
    });
    await page.mouse.move(x, y);
    await page.keyboard.down('Control');
    try {
      await page.mouse.down();
      await page.keyboard.press('Escape');
      await page.mouse.up();
      assert.equal(await bends.count(), 0);
      assert.deepEqual(route(), before);
      assert.equal(writes, 0);
      await page.mouse.down();
      assert.equal(await bends.count(), 1, 'pointerdown inserts a visible handle without waiting for release');
      assert.ok(distance(await center(bends.first()), [x, y]) < 5);
      for (const dy of [44, 82]) {
        await page.mouse.move(x, y+dy, {steps:6});
        assert.ok(distance(await center(bends.first()), [x, y+dy]) < 5, 'the same gesture moves the new bend');
        const preview = await ends();
        preview.forEach((p,i) => assert.ok(distance(p, initial[i]) > 4, 'terminal follows bend '+i));
        await attached('continuous insertion preview');
        assert.deepEqual(route(), before, 'preview never modifies QEA');
        assert.equal(writes, 0);
      }
      await save(() => page.mouse.up());
    } finally { await page.keyboard.up('Control'); }
    assert.equal(writes, 1);
    assert.ok(route().Path);
    assert.equal(await bends.count(), 1);
    await attached('after continuous insertion');
    const inserted = route();
    await menuClick(page, '#btn-undo');
    await page.waitForSelector('#btn-redo:enabled', {state:'attached'});
    assert.deepEqual(route(), before, 'one undo removes both insertion and movement');
    await save(() => menuClick(page, '#btn-redo'));
    assert.deepEqual(route(), inserted);

    // GIVEN both ends have explicit docking coordinates WHEN the existing bend moves
    // THEN neither end stays frozen, including during the preview and after reloading.
    for (const end of ['source','target']) {
      const handle = page.locator('.connector-endpoint[data-end="'+end+'"]');
      const anchor = await center(handle), old = route().Geometry;
      await save(() => drag(anchor, 0, -22));
      assert.notEqual(route().Geometry, old);
    }
    const pinned = await ends();
    const checkMoved = async () => {
      await attached('previously pinned endpoints');
      (await ends()).forEach((p,i) => assert.ok(distance(p, pinned[i]) > 4, 'pinned terminal follows bend '+i));
    };
    const grip = await center(bends.first());
    await save(() => drag(grip, 14, -145, checkMoved));
    await checkMoved();
    await page.reload();
    await waitLoaded(page);
    await checkMoved();
  }, 100));
