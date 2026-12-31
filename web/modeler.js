import {installStudio} from './modeler-studio.js';
let studio;
import { installAudit } from './modeler-audit.js';
import { installSearch } from './modeler-search.js';
import '/vendor/maxgraph/maxgraph.js';
import { installSketch } from './modeler-sketch.js';
import { connectorTools } from './modeler-connectors.js';

'use strict';

const state = {
  info: null,
  model: null,
  tree: null,
  schema: null,
  currentDiagram: null,
  pendingDiagramGuid: null,
  selection: null,
  multiSelection: [],
  selectedTagMap: {},
  graph: null,
  lastPositions: new Map(),
  diagramRects: new Map(),
  suppressMove: false,
  syncingSelection: false,
  history: { undo: [], redo: [] },
  busy: false,
  connectMode: false,
  dragConnect: null,
  targetHighlightGuid: null,
  needFit: true,
  resizeHandler: null,
  saveState: 'saved',
  dirty: false,
  gridVisible: true,
  snapToGrid: true,
  guidesEnabled: true,
  canvasGesture: null,
  recentDiagrams: [],
  pan: { x: 0, y: 0 },
  zoom: 1,
  contextTarget: null,
  lastSavedAt: null,
};

const STORAGE_KEYS = {
  recent: 'archgraph.modeler.recentDiagrams',
  panels: 'archgraph.modeler.panels',
  grid: 'archgraph.modeler.grid',
};

const el = (id) => document.getElementById(id);

let projectId;
function safeStorageGet(key) {
  try { return window.localStorage.getItem(key + projectId); } catch { return null; }
}

function safeStorageSet(key, value) {
  try { window.localStorage.setItem(key + projectId, value); } catch { /* storage is best-effort */ }
}

function toast(message, kind = 'info') {
  if (!message) return;
  const container = el('toast-container');
  if (!container) return;
  const node = document.createElement('div');
  node.className = `toast ${kind}`;
  node.setAttribute('role', kind === 'error' ? 'alert' : 'status');
  const text = document.createElement('span');
  text.style.flex = '1';
  text.textContent = message;
  node.appendChild(text);
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'toast-close';
  close.setAttribute('aria-label', '关闭提示');
  close.textContent = '×';
  close.addEventListener('click', () => node.remove());
  node.appendChild(close);
  container.appendChild(node);
  while (container.children.length > 5) container.firstChild.remove();
  window.setTimeout(() => node.remove(), kind === 'error' ? 6500 : 4200);
}

function feedback(message, kind) {
  const node = el('feedback');
  if (node) {
    node.textContent = message || '';
    node.className = kind || '';
  }
  if (el('model-action').open) el('action-error').textContent = kind === 'error' ? message : '';
  if (message) toast(message, kind === 'error' ? 'error' : kind === 'ok' ? 'ok' : 'info');
}

function setSaveState(kind, message) {
  state.saveState = kind;
  const node = el('save-status');
  if (!node) return;
  const labels = { saved: '已保存', saving: '保存中…', dirty: '未保存修改', error: '保存失败' };
  node.className = `save-status ${kind}`;
  const time = state.lastSavedAt ? ` ${state.lastSavedAt}` : '';
  node.textContent = message || (kind === 'saved' ? `${labels.saved}${time}` : labels[kind] || kind);
  node.title = kind === 'dirty' ? '当前表单有未保存的修改，点击“保存修改/保存”提交到 .qea' : '所有修改自动写入工作区 .qea';
}

function markDirty() {
  if (state.busy) return;
  state.dirty = true;
  setSaveState('dirty');
}

function clearFieldErrors() {
  for (const node of document.querySelectorAll('.invalid[aria-invalid="true"], [aria-invalid="true"]')) {
    node.classList.remove('invalid');
    node.removeAttribute('aria-invalid');
  }
}

function fieldError(message, fieldId) {
  const node = fieldId ? el(fieldId) : null;
  if (node) {
    clearFieldErrors();
    node.classList.add('invalid');
    node.setAttribute('aria-invalid', 'true');
    if (typeof node.focus === 'function') node.focus();
    if (typeof node.scrollIntoView === 'function') node.scrollIntoView({ block: 'center', behavior: 'smooth' });
    const section = node.closest('aside');
    if (section && section.id === 'right' && document.body.classList.contains('right-collapsed')) applyPanelState({ leftCollapsed: document.body.classList.contains('left-collapsed'), rightCollapsed: false });
    if (section && section.id === 'left' && document.body.classList.contains('left-collapsed')) applyPanelState({ leftCollapsed: false, rightCollapsed: document.body.classList.contains('right-collapsed') });
  }
  feedback(message, 'error');
}

function showLoading(visible, text) {
  const node = el('loading-overlay');
  if (!node) return;
  node.hidden = !visible;
  if (text) {
    const label = node.querySelector('span');
    if (label) label.textContent = text;
  }
  const wrap = el('canvas-wrap');
  if (wrap) wrap.setAttribute('aria-busy', visible ? 'true' : 'false');
}

function openDialog(title, bodyHtml) {
  el('dialog-title').textContent = title;
  el('dialog-body').innerHTML = bodyHtml;
  el('dialog-backdrop').hidden = false;
  el('dialog-close').focus();
}

function closeDialog() {
  el('dialog-backdrop').hidden = true;
}

function updateZoomStatus() {
  const graph = state.graph;
  const scale = graph && graph.getView ? graph.getView().scale : state.zoom;
  state.zoom = Number.isFinite(scale) ? scale : 1;
  el('map-scale').value = Math.round(state.zoom * 100);
  const pct = `${Math.round(state.zoom * 100)}%`;
  if (el('zoom-display')) el('zoom-display').textContent = pct;
  updateCanvasChrome();
}

let overviewFrame = null;

// Render the overview in view coordinates, including routed edge bends.
function drawOverview() {
  const map = el('overview');
  overviewFrame = null;
  // Match the backing store to the dock so wide and tall previews keep their aspect ratio.
  if (!map.clientWidth || !map.clientHeight) return;
  const width = Math.round(map.clientWidth * devicePixelRatio);
  const height = Math.round(map.clientHeight * devicePixelRatio);
  if (map.width !== width) map.width = width;
  if (map.height !== height) map.height = height;
  const ctx = map.getContext('2d');
  ctx.clearRect(0, 0, map.width, map.height);

  const graph = state.graph;
  if (!graph || !state.currentDiagram) return;
  const view = graph.getView();
  const bounds = graph.getGraphBounds();
  if (!bounds.width || !bounds.height) return;
  const {clientWidth:w, clientHeight:h, scrollLeft:x, scrollTop:y} = graph.container;
  // Leave space to grab the viewport even when the entire diagram fits.
  const ratio = Math.min((map.width - 16) / Math.max(bounds.width, w * 1.4),
    (map.height - 16) / Math.max(bounds.height, h * 1.4));
  if (!(ratio > 0 && w && h)) return;
  const dx = (map.width - bounds.width * ratio) / 2 - bounds.x * ratio;
  const dy = (map.height - bounds.height * ratio) / 2 - bounds.y * ratio;
  ctx.save();
  ctx.setTransform(ratio, 0, 0, ratio, dx, dy);
  ctx.lineWidth = 2 / ratio;
  ctx.strokeStyle = '#343434';
  const model = graph.getDataModel();
  const geometry = state.currentDiagram.geometry;
  for (const link of geometry.links) {
    const edge = view.getState(model.getCell(edgeCellId(link.ea_guid)));
    ctx.globalAlpha = edge?.shape?.node?.classList.contains('relationship-dimmed') ? .29 : 1;
    ctx.beginPath();
    for (const pt of edge?.absolutePoints || []) if (pt) ctx.lineTo(pt.x, pt.y);
    ctx.stroke();
  }
  for (const node of geometry.elements) {
    const box = view.getState(model.getCell(vertexCellId(node.ea_guid)));
    if (!box) continue;
    ctx.globalAlpha = box.shape?.node?.classList.contains('relationship-dimmed') ? .29 : 1;
    ctx.fillStyle = 'white';
    ctx.fillRect(box.x, box.y, box.width, box.height);
    ctx.strokeRect(box.x, box.y, box.width, box.height);
  }
  ctx.globalAlpha = 1;
  ctx.fillStyle = 'rgba(68,130,184,.14)';
  ctx.strokeStyle = '#2879be';
  ctx.fillRect(x, y, w, h);
  ctx.strokeRect(x, y, w, h);
  ctx.restore();
  overviewFrame = {graph, view, ratio, left:dx+x*ratio, top:dy+y*ratio, width:w*ratio, height:h*ratio};
}

function bindOverview(map) {
  let pan;
  function move(event) {
    if (!pan || event.pointerId !== pan.id) return;
    const {graph,view,scale,tx,ty,startX,startY,kx,ky} = pan;
    if (graph !== state.graph || view.scale !== scale) return stop(event);
    const dx = event.clientX-startX, dy = event.clientY-startY;
    if (dx || dy) pan.moved = true;
    // Always use the original grab point, independent of redraws and mouse event rate.
    view.setTranslate(tx-dx*kx, ty-dy*ky);
    updateCanvasChrome();
  }
  function stop(event) {
    if (!pan || (event.pointerId != null && event.pointerId !== pan.id)) return;
    const {id} = pan;
    pan = null;
    if (map.hasPointerCapture(id)) map.releasePointerCapture(id);
  }
  map.addEventListener('pointerdown', event => {
    if (event.button !== 0 || pan || !overviewFrame) return;
    event.preventDefault();
    const {graph,view,ratio,left,top,width,height} = overviewFrame;
    const rect = map.getBoundingClientRect();
    const sx = map.width/rect.width, sy = map.height/rect.height;
    const x = (event.clientX-rect.left)*sx, y = (event.clientY-rect.top)*sy;
    const inside = x>=left && x<=left+width && y>=top && y<=top+height;
    const scale = view.scale;
    const cx = view.translate.x + (left+width/2-x)/(ratio*scale);
    const cy = view.translate.y + (top+height/2-y)/(ratio*scale);
    pan = {graph,view,scale,id:event.pointerId,startX:event.clientX,startY:event.clientY,
      tx:inside ? view.translate.x : cx, ty:inside ? view.translate.y : cy,
      cx,cy,kx:sx/(ratio*scale),ky:sy/(ratio*scale)};
    map.setPointerCapture(event.pointerId);
    if (!inside) move(event);
  });
  map.addEventListener('pointermove', move);
  map.addEventListener('pointerup', event => {
    if (pan?.id !== event.pointerId) return;
    if (!pan.moved && pan.graph === state.graph && pan.scale === pan.view.scale) {
      pan.view.setTranslate(pan.cx,pan.cy);
      updateCanvasChrome();
    }
    stop(event);
  });
  map.addEventListener('pointercancel',stop);
  map.addEventListener('lostpointercapture',stop);
  window.addEventListener('blur',stop);
}

function updateCanvasChrome() {
  connectors.displayHandles();
  updateQuickLink();
  drawOverview();
  const graph = state.graph;
  const container = el('graph-container');
  if (!container) return;
  const scale = graph && graph.getView ? graph.getView().scale : state.zoom;
  const translate = graph && graph.getView ? graph.getView().translate : { x: 0, y: 0 };
  const zoom = Number.isFinite(scale) ? scale : 1;
  const size = 10 * zoom;
  // Dot density grows with inverse area. Fade a little faster so the grid
  // recedes in overview mode without changing the model's snap interval.
  container.style.setProperty('--grid-opacity', Math.min(1, zoom) ** 3);
  container.classList.toggle('grid-too-dense', size <= 2.5);
  container.style.setProperty('--grid-size', `${size}px`);
  container.style.setProperty('--grid-x', `${Number.isFinite(translate.x) ? (translate.x * scale - size / 2) % size : 0}px`);
  container.style.setProperty('--grid-y', `${Number.isFinite(translate.y) ? (translate.y * scale - size / 2) % size : 0}px`);
}

function updateStatusBar() {
  const diagram = state.currentDiagram;
  const preset = el('connect-type').value;
  const modeText = state.connectMode ? '连线模式 · ' + (relationLabels.get(preset) || preset || '快速连接') : '';
  if (el('status-mode')) el('status-mode').textContent = modeText;
  if (el('status-counts')) {
    el('status-counts').textContent = state.model
      ? `元素 ${state.model.elements.length} · 关系 ${state.model.relationships.length} · 视图 ${state.model.diagrams.length}`
      : '';
  }
  if (el('status-draft')) {
    el('status-draft').textContent = state.info && state.info.draftRevision ? `draft ${state.info.draftRevision}` : '';
  }
  if (el('status-selection')) {
    if (inspectorTarget) {
      el('status-selection').textContent = el('notes-owner').textContent;
    } else if (state.multiSelection.length > 1) {
      el('status-selection').textContent = `已选 ${state.multiSelection.length} 个对象`;
    } else if (state.selection) {
      const item = state.selection.kind === 'element' ? findElement(state.selection.eaGuid) : findRelationship(state.selection.eaGuid);
      const name = item ? (item.name || item.ea_guid) : state.selection.eaGuid;
      el('status-selection').textContent = `${state.selection.kind === 'element' ? '元素' : '关系'}: ${name}`;
    } else if (diagram) {
      el('status-selection').textContent = `视图: ${diagram.name || diagram.view_name || ''}`;
    } else {
      el('status-selection').textContent = '未选中对象';
    }
  }
  if (el('canvas-hint') && diagram) {
    if (state.connectMode) {
      el('canvas-hint').textContent = modeText + ' · 从起点拖至终点 · Esc 退出';
    } else {
      el('canvas-hint').textContent = `${diagram.name || diagram.view_name} · ${diagram.geometry.elements.length} 元素 / ${diagram.geometry.links.filter(isVisibleLink).length} 关系 · ${diagram.provenance}${state.gridVisible && currentDrawingStyle().grid!==false ? ' · 网格' : ''}${state.snapToGrid ? ' · 吸附' : ''}`;
    }
  }
}

function readPanelPrefs() {
  try { return JSON.parse(safeStorageGet(STORAGE_KEYS.panels) || '{}') || {}; } catch { return {}; }
}

function applyPanelState(next, persist = true) {
  const leftCollapsed = Boolean(next.leftCollapsed);
  const rightCollapsed = Boolean(next.rightCollapsed);
  document.body.classList.toggle('left-collapsed', leftCollapsed);
  document.body.classList.toggle('right-collapsed', rightCollapsed);
  const left = el('left');
  if (left) left.classList.toggle('collapsed', leftCollapsed);
  const right = el('right');
  if (right) right.classList.toggle('collapsed', rightCollapsed);
  const btnLeft = el('btn-toggle-left');
  if (btnLeft) {
    btnLeft.classList.toggle('active', !leftCollapsed);
    btnLeft.setAttribute('aria-pressed', String(!leftCollapsed));
    btnLeft.title = leftCollapsed ? '显示左栏' : '隐藏左栏';
  }
  const btnRight = el('btn-toggle-right');
  if (btnRight) {
    btnRight.classList.toggle('active', !rightCollapsed);
    btnRight.setAttribute('aria-pressed', String(!rightCollapsed));
    btnRight.title = rightCollapsed ? '显示属性栏' : '隐藏属性栏';
  }
  syncDocks?.();
  if (persist) safeStorageSet(STORAGE_KEYS.panels, JSON.stringify({ leftCollapsed, rightCollapsed }));
  if (state.graph) {
    try { state.graph.sizeDidChange(); } catch { /* ignore */ }
  }
  updateCanvasChrome();
}

function toggleLeftPanel() {
  applyPanelState({
    leftCollapsed: !document.body.classList.contains('left-collapsed'),
    rightCollapsed: document.body.classList.contains('right-collapsed'),
  });
}

function toggleRightPanel() {
  applyPanelState({
    leftCollapsed: document.body.classList.contains('left-collapsed'),
    rightCollapsed: !document.body.classList.contains('right-collapsed'),
  });
}

function closeMenus() {
  for (const menu of document.querySelectorAll('.menu.open')) {
    menu.classList.remove('open');
    const trigger = menu.querySelector('[data-menu-trigger]');
    if (trigger) trigger.setAttribute('aria-expanded', 'false');
  }
}

function toggleMenu(name) {
  const menu = document.querySelector(`.menu[data-menu="${name}"]`);
  if (!menu) return;
  const wasOpen = menu.classList.contains('open');
  closeMenus();
  if (!wasOpen) {
    hideContextMenu();
    closeSearchResults();
    menu.classList.add('open');
    const panel = menu.querySelector('.menu-dropdown');
    const rect = menu.getBoundingClientRect();
    panel.style.top = rect.bottom + 'px';
    panel.style.maxHeight = (innerHeight - rect.bottom - 5) + 'px';
    panel.style.left = Math.max(2,Math.min(rect.left,innerWidth-panel.offsetWidth-4)) + 'px';
    panel.scrollTop = 0;
    const selected = state.selection;
    const disabled = {
      'toggle-grid':currentDrawingStyle().grid===false,
      undo:el('btn-undo').disabled, redo:el('btn-redo').disabled,
      'find-in-project':selected?.kind!=='element', 'find-usage':selected?.kind!=='element',
      'delete-selected':!selected || (selected.kind==='element' ? findElement(selected.eaGuid) : findRelationship(selected.eaGuid))?.provenance==='canonical-projection',
    };
    const checked = {
      'toggle-grid':state.gridVisible && currentDrawingStyle().grid!==false, 'toggle-guides':state.guidesEnabled, 'toggle-snap':state.snapToGrid,
      'connect-mode':state.connectMode, 'toggle-left':!el('left').classList.contains('collapsed'),
      'toggle-right':!el('right').classList.contains('collapsed'),
    };
    for (const button of panel.querySelectorAll('[data-action]')) {
      const action = button.dataset.action;
      if (action in disabled) button.disabled = disabled[action];
      if (action in checked) {
        button.setAttribute('role','menuitemcheckbox');
        button.setAttribute('aria-checked',String(checked[action]));
      }
      if (['nested-layout','layout','route','refresh-auto','auto-all','connect-mode'].includes(action))
        button.disabled = !state.currentDiagram || state.currentDiagram.provenance==='canonical-projection';
    }
    const trigger = menu.querySelector('[data-menu-trigger]');
    if (trigger) trigger.setAttribute('aria-expanded', 'true');
  }
}

function hideContextMenu() {
  const menu = el('context-menu');
  if (menu) menu.hidden = true;
  state.contextTarget = null;
}

function closeSearchResults() {
  const node = el('search-results');
  if (node) node.hidden = true;
}

function resetGridState() {
  state.gridVisible = Boolean(state.gridVisible);
  const container = el('graph-container');
  if (container) container.classList.toggle('grid-on', state.gridVisible);
  const btn = el('btn-grid');
  if (btn) btn.classList.toggle('active', state.gridVisible && currentDrawingStyle().grid!==false);
  safeStorageSet(STORAGE_KEYS.grid, JSON.stringify({ gridVisible: state.gridVisible, snapToGrid: state.snapToGrid, guidesEnabled: state.guidesEnabled }));
  applyGraphInteractionOptions();
  updateStatusBar();
}

function applyGraphInteractionOptions() {
  const graph = state.graph;
  if (!graph) return;
  try { if (typeof graph.setGridSize === 'function') graph.setGridSize(20); } catch { /* ignore */ }
  try { if (typeof graph.setGridEnabled === 'function') graph.setGridEnabled(state.snapToGrid); } catch { /* ignore */ }
  try {
    const handler = typeof graph.getPlugin === 'function' ? graph.getPlugin('SelectionHandler') : null;
    if (handler) handler.guidesEnabled = Boolean(state.guidesEnabled);
  } catch { /* ignore */ }
  const snapBtn = el('btn-snap');
  if (snapBtn) snapBtn.classList.toggle('active', state.snapToGrid);
  const guideBtn = el('btn-guides');
  if (guideBtn) guideBtn.classList.toggle('active', state.guidesEnabled);
}

function searchCatalog(query) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return [];
  const results = [];
  for (const element of (state.model ? state.model.elements : [])) {
    const hay = `${element.name || ''} ${element.type || ''} ${element.alias || ''}`.toLowerCase();
    if (hay.includes(q)) {
      results.push({ kind: 'element', guid: element.ea_guid, name: element.name || element.ea_guid, meta: `元素 · ${element.type || ''}${element.provenance === 'canonical-projection' ? ' · canonical' : ''}` });
    }
  }
  for (const rel of (state.model ? state.model.relationships : [])) {
    const hay = `${rel.name || ''} ${rel.type || ''} ${elementLabel(rel.source_id || (rel.source && rel.source.ea_guid))} ${elementLabel(rel.target_id || (rel.target && rel.target.ea_guid))}`.toLowerCase();
    if (hay.includes(q)) {
      results.push({ kind: 'relationship', guid: rel.ea_guid, name: rel.name || rel.type || rel.ea_guid, meta: `关系 · ${rel.type || ''}` });
    }
  }
  for (const diagram of (state.model ? state.model.diagrams : [])) {
    const hay = `${diagram.name || diagram.view_name || ''} ${diagramLabel(diagram)} ${diagram.description || ''}`.toLowerCase();
    if (hay.includes(q)) {
      results.push({ kind: 'diagram', guid: diagramLocator(diagram), name: diagram.name || diagram.view_name || diagramLocator(diagram), meta: `视图 · ${diagramLabel(diagram)}${diagram.provenance === 'canonical-projection' ? ' · canonical' : ''}` });
    }
  }
  const rank = { element: 0, relationship: 1, diagram: 2 };
  return results.sort((a, b) => (rank[a.kind] - rank[b.kind]) || a.name.localeCompare(b.name)).slice(0, 40);
}

function renderSearchResults(query) {
  const box = el('search-results');
  if (!box) return;
  const results = searchCatalog(query);
  box.innerHTML = '';
  if (!String(query || '').trim()) {
    box.hidden = true;
    return;
  }
  if (!results.length) {
    const empty = document.createElement('div');
    empty.className = 'search-empty';
    empty.textContent = `未找到匹配“${query}”的元素、关系或视图`;
    box.appendChild(empty);
    box.hidden = false;
    return;
  }
  for (const result of results) {
    const button = document.createElement('button');
    button.type = 'button';
    button.setAttribute('role', 'option');
    button.dataset.searchKind = result.kind;
    button.dataset.searchGuid = result.guid;
    const kind = document.createElement('span');
    kind.className = 'search-kind';
    kind.textContent = result.kind;
    const name = document.createElement('span');
    name.textContent = result.name;
    const meta = document.createElement('span');
    meta.className = 'search-meta';
    meta.textContent = result.meta;
    button.append(kind, name, meta);
    button.addEventListener('click', () => {
      closeSearchResults();
      navigateToObject(result.kind, result.guid);
    });
    box.appendChild(button);
  }
  box.hidden = false;
}

function newEaGuid() {
  const uuid = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID().toUpperCase()
    : 'XXXXXXXX-XXXX-4XXX-YXXX-XXXXXXXXXXXX'.replace(/[XY]/g, (c) => {
      const r = Math.floor(Math.random() * 16);
      return (c === 'X' ? r : (r & 0x3) | 0x8).toString(16).toUpperCase();
    });
  return `{${uuid}}`;
}

async function api(path, options) {
  const headers = new Headers(options?.headers);
  if (projectId) headers.set('X-Modeler-Project', projectId);
  const response = await fetch(path, { ...options, headers });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.error || `HTTP ${response.status}`);
  return payload;
}

function postMutations(mutations) {
  return api('/api/modeler/mutations', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mutations, expectedRevision:state.model?.modelRevision }),
  });
}

function diagramLocator(diagram) {
  return diagram && (diagram.ea_guid || diagram.view_id);
}

function findElement(guid) {
  return state.model ? state.model.elements.find((entry) => entry.ea_guid === guid) : null;
}

function findRelationship(guid) {
  return state.model ? state.model.relationships.find((entry) => entry.ea_guid === guid) : null;
}

function elementLabel(guid) {
  const element = findElement(guid);
  return element ? element.name : guid;
}

function rootPackageGuid() {
  const root = state.model && state.model.packages.find((pkg) => !pkg.parentGuid);
  return (root || (state.model && state.model.packages[0]) || {}).ea_guid || null;
}

function populateSelect(select, values, placeholder) {
  if (!select) return;
  select.innerHTML = '';
  if (placeholder !== undefined) {
    const option = document.createElement('option');
    option.value = '';
    option.textContent = placeholder;
    select.appendChild(option);
  }
  for (const value of values || []) {
    const option = document.createElement('option');
    if (typeof value === 'string') {
      option.value = value;
      option.textContent = value;
    } else {
      option.value = value.value;
      option.textContent = value.label;
    }
    select.appendChild(option);
  }
}

function renderMeta() {
  if (!state.info) return;
  el('qea-info').textContent = `数据源: ${state.info.qeaFile} · ${state.info.workspaceRoot}`;
  el('schema-info').textContent = `schema: ${state.info.schema.language} · draft ${state.info.draftRevision || '-'}`;
  el('packages').textContent = `packages: ${state.model.packages.map((pkg) => pkg.name).join(', ')}`;
  if (el('menu-file-path')) el('menu-file-path').textContent = `当前文件: ${state.info.qeaPath || state.info.qeaFile}`;
  if (el('status-file')) el('status-file').textContent = `文件: ${state.info.qeaPath || state.info.qeaFile}`;
  if (el('status-schema')) el('status-schema').textContent = `schema: ${state.info.schema.language}`;
}

function findDiagram(locator) {
  if (!state.model || !locator) return null;
  return state.model.diagrams.find((entry) => diagramLocator(entry) === locator) || null;
}

function loadRecentDiagrams() {
  try {
    const parsed = JSON.parse(safeStorageGet(STORAGE_KEYS.recent) || '[]');
    state.recentDiagrams = Array.isArray(parsed) ? parsed.filter((entry) => typeof entry === 'string') : [];
  } catch {
    state.recentDiagrams = [];
  }
}

function recordRecentDiagram(diagram) {
  const locator = diagramLocator(diagram);
  if (!locator) return;
  state.recentDiagrams = [locator, ...state.recentDiagrams.filter((entry) => entry !== locator)].slice(0, 6);
  safeStorageSet(STORAGE_KEYS.recent, JSON.stringify(state.recentDiagrams));
  renderRecentViews();
}

function renderRecentViews() {
  const list = el('recent-views');
  if (!list) return;
  list.innerHTML = '';
  const diagrams = state.recentDiagrams.map((locator) => findDiagram(locator)).filter(Boolean);
  if (!diagrams.length) {
    const item = document.createElement('li');
    item.className = 'muted';
    item.textContent = '暂无最近打开的视图';
    list.appendChild(item);
    return;
  }
  for (const diagram of diagrams) {
    const item = document.createElement('li');
    item.dataset.recentDiagramGuid = diagramLocator(diagram);
    item.textContent = diagram.name || diagram.view_name || diagramLocator(diagram);
    item.addEventListener('click', () => chooseDiagram(diagramLocator(diagram), { record: true }));
    list.appendChild(item);
  }
}

// One live graph, with the viewport of each open sheet kept in this window.
const openSheets = new Map();

function sheetStorageKey() {
  return 'archgraph.modeler.openSheets:' + projectId;
}

function restoreSheets() {
  try {
    const saved = JSON.parse(sessionStorage.getItem(sheetStorageKey()));
    if (!Array.isArray(saved?.ids)) return;
    for (const id of saved.ids) if (findDiagram(id)) openSheets.set(id, null);
    state.currentDiagram = findDiagram(saved.active) || null;
  } catch { /* session storage can be unavailable */ }
}

function rememberSheet() {
  const id = diagramLocator(state.currentDiagram);
  if (id && state.graph && openSheets.has(id)) openSheets.set(id, connectors.viewport());
}

function closeSheet(id) {
  if (state.busy) return;
  const ids = [...openSheets.keys()];
  const index = ids.indexOf(id);
  openSheets.delete(id);
  if (diagramLocator(state.currentDiagram) !== id) return renderSheets();
  chooseDiagram(ids[index+1] || ids[index-1] || null, { closing: true });
}

let projectSearch, audit;
function hideDocuments() {
  el('sql-search').hidden = true;
  el('audit-page').hidden = true;
}

function auditTarget(change) {
  return change.ownerGuid || change.guid || change.diagramGuid;
}

function selectAuditChange(change) {
  if(state.dirty) { feedback('请先处理未保存的特性','info'); return null; }
  const guid = auditTarget(change);
  if (findRelationship(guid)) {
    selectObject('relationship',guid,{selectCell:true});
    return null;
  }
  const owner = browserEntries.get(guid);
  if (owner?.kind==='package') {
    selectOwner(owner);
    clearSelection();
    inspectorTarget = {kind:'package',guid};
    renderProperties();
    return null;
  }
  return selectSearchRow(guid);
}

async function applyAuditRestore(write) {
  if (state.busy) throw new Error('还有操作正在保存，请稍后重试。');
  if (noteDrafts.size || state.dirty) throw new Error('请先保存或放弃未保存的编辑，再恢复变更。');
  state.busy = true;
  updateHistoryButtons();
  try {
    await write();
    state.history.undo.length = state.history.redo.length = 0;
    await refresh({showLoading:false});
    markSaved();
  } finally {
    state.busy = false;
    updateHistoryButtons();
  }
}

function selectSearchRow(guid) {
  const element = guid && state.model.elements.find(item => item.ea_guid?.toLowerCase() === guid.toLowerCase());
  if (!element) {
    clearSelection();
    return null;
  }
  const id = element.ea_guid;
  selectOwner(browserEntries.get(id));
  selectObject('element', id, {selectCell:true});
  return id;
}

function showDiagramTab(id) {
  if (id !== diagramLocator(state.currentDiagram)) return chooseDiagram(id);
  hideDocuments();
  renderSheets();
  return true;
}

function navigateSearchRow(guid) {
  if (!guid) return false;
  for (const [kind,items] of [['package',state.model.packages],['diagram',state.model.diagrams],['element',state.model.elements],['relationship',state.model.relationships]]) {
    const item = items.find(entry => entry.ea_guid?.toLowerCase() === guid.toLowerCase());
    if (!item) continue;
    hideDocuments();
    renderSheets();
    if (kind === 'package') {
      findInProject(item.ea_guid);
      el('views').querySelector('.browser-node[data-id="' + CSS.escape(item.ea_guid) + '"]')?.click();
    } else {
      navigateToObject(kind,kind==='diagram' ? diagramLocator(item) : item.ea_guid);
      if (kind==='element') findInProject(item.ea_guid);
    }
    return true;
  }
  return false;
}

function renderSheets() {
  const strip = el('sheet-strip');
  const active = diagramLocator(state.currentDiagram);
  if (active && !openSheets.has(active)) openSheets.set(active, null);
  strip.replaceChildren();
  for (const id of openSheets.keys()) {
    const diagram = findDiagram(id);
    if (!diagram) { openSheets.delete(id); continue; }
    const sheet = document.createElement('div');
    sheet.className = 'sheet' + (id === active ? ' active' : '');
    const tab = document.createElement('button');
    tab.className = 'sheet-tab';
    tab.dataset.diagram = id;
    tab.setAttribute('role','tab');
    tab.setAttribute('aria-selected', String(id === active));
    if (id === active) tab.id = 'sheet-title';
    tab.textContent = diagram.name || diagram.view_name || id;
    tab.title = tab.textContent + ' · ' + diagramLabel(diagram);
    tab.onclick = () => showDiagramTab(id);
    const close = document.createElement('button');
    close.className = 'close-sheet';
    close.textContent = '×';
    close.title = '关闭 ' + tab.textContent;
    close.setAttribute('aria-label', close.title);
    close.onclick = () => closeSheet(id);
    sheet.onauxclick = event => { if (event.button === 1) closeSheet(id); };
    sheet.append(tab, close);
    strip.append(sheet);
  }
  if (!active) {
    const title = document.createElement('span');
    title.id = 'sheet-title';
    title.textContent = '未打开视图';
    strip.append(title);
  } else el('sheet-title').parentElement.scrollIntoView({ block:'nearest', inline:'nearest' });
  try {
    sessionStorage.setItem(sheetStorageKey(), JSON.stringify({ ids:[...openSheets.keys()], active }));
  } catch { /* tabs still work in memory */ }
  el('canvas-wrap').inert = !el('sql-search').hidden || !el('audit-page').hidden;
  projectSearch?.tab(strip);
  audit?.tab(strip);
  const picker = el('open-diagrams');
  const tabs = [...strip.querySelectorAll('[role="tab"]')];
  picker.replaceChildren(...tabs.map(tab => new Option(
    tab.title || tab.textContent, tab.dataset.diagram || tab.textContent,
    false, tab.getAttribute('aria-selected') === 'true'
  )));
  picker.disabled = !tabs.length;
  picker.onchange = () => tabs[picker.selectedIndex]?.click();
  strip.onwheel = event => {
    if (strip.scrollWidth <= strip.clientWidth) return;
    event.preventDefault();
    strip.scrollLeft += event.deltaY || event.deltaX;
  };
}

function chooseDiagram(locator, options = {}) {
  const diagram = findDiagram(locator);
  if (!diagram && !options.closing) return false;
  hideDocuments();
  rememberSheet();
  const viewport = openSheets.get(locator);
  state.currentDiagram = diagram;
  inspectorTarget = null;
  state.selection = null;
  state.multiSelection = [];
  state.needFit = options.fit !== false;
  state.dirty = false;
  clearFieldErrors();
  closeSearchResults();
  if (diagram && options.record !== false) recordRecentDiagram(diagram);
  renderViews();
  renderDiagramControls();
  renderSelectors();
  renderMembers();
  renderTree();
  renderProperties();
  renderCanvas();
  if (viewport && state.graph) {
    state.graph.getView().scaleAndTranslate(viewport.scale, viewport.x, viewport.y);
    updateZoomStatus();
  }
  updateStatusBar();
  return true;
}

function openElementUsage(guid) {
  const element = findElement(guid);
  if (!element) return;
  const dialog = el('usage-dialog'), list = el('usage-list');
  const current = diagramLocator(state.currentDiagram);
  const packages = new Map(state.model.packages.map(pkg => [pkg.ea_guid, pkg]));
  list.replaceChildren();
  for (const diagram of state.model.diagrams) {
    if (!diagram.geometry?.elements?.some(item => item.ea_guid === guid)) continue;
    const path = [], seen = new Set();
    let pkg = packages.get(diagram.packageGuid);
    while (pkg && !seen.has(pkg.ea_guid)) {
      seen.add(pkg.ea_guid);
      path.unshift(pkg.name);
      pkg = packages.get(pkg.parentGuid);
    }
    const id = diagramLocator(diagram);
    const label = [diagram.name, diagramLabel(diagram), path.join(' / '), id === current ? '当前图' : '']
      .filter(Boolean).join('　·　');
    const option = new Option(label, id);
    option.title = label;
    list.add(option);
  }
  const count = list.length;
  el('usage-element').textContent = element.name + (count ? '　共 ' + count + ' 张图' : '　尚未出现在任何图中');
  list.hidden = !count;
  list.selectedIndex = count ? 0 : -1;
  el('usage-open').disabled = !count;
  const open = () => {
    if (!list.value) return;
    dialog.close();
    if (!showDiagramTab(list.value)) return;
    selectObject('element', guid, { selectCell:true });
    const graph = state.graph;
    const view = graph.getView();
    const box = view.getState(graph.getDataModel().getCell(vertexCellId(guid)));
    if (!box) return;
    const canvas = graph.container;
    view.setTranslate(view.translate.x + (canvas.clientWidth / 2 - box.x - box.width / 2) / view.scale,
      view.translate.y + (canvas.clientHeight / 2 - box.y - box.height / 2) / view.scale);
    updateCanvasChrome();
    canvas.focus({ preventScroll:true });
  };
  el('usage-open').onclick = open;
  el('usage-cancel').onclick = () => dialog.close();
  list.ondblclick = open;
  list.onkeydown = event => {
    if (event.key === 'Enter') { event.preventDefault(); event.stopPropagation(); open(); }
  };
  dialog.showModal();
  (count ? list : el('usage-cancel')).focus();
}

function navigateToObject(kind, guid) {
  if (!el('sql-search').hidden || !el('audit-page').hidden) {
    hideDocuments();
    renderSheets();
  }
  if (kind === 'diagram') {
    chooseDiagram(guid, { record: true });
    return;
  }
  const currentContains = state.currentDiagram && diagramContains(kind, guid);
  if (!currentContains) {
    const target = (state.model.diagrams || []).find((diagram) => {
      const bucket = kind === 'element' ? (diagram.geometry && diagram.geometry.elements) : (diagram.geometry && diagram.geometry.links);
      return (bucket || []).some((entry) => entry.ea_guid === guid);
    });
    if (target) chooseDiagram(diagramLocator(target), { record: true, fit: false });
  }
  selectObject(kind, guid, { focus: true });
}

const browserLabels = { package: '包', element: '元素', diagram: '图' };
const collapsedBranches = new Set();
let browserOwner = null;

function selectOwner(owner) {
  browserOwner = owner;
  for (const node of el('views').querySelectorAll('.browser-node')) {
    node.setAttribute('aria-pressed', String(node.dataset.id === owner?.guid));
  }
  for (const button of el('browser-actions').querySelectorAll('[data-create]')) {
    button.disabled = !owner || owner.readonly || (owner.kind === 'element' && button.dataset.create !== 'diagram');
  }
  if (owner) el('new-diagram-package').value = owner.packageGuid;
}

function diagramLabel(diagram) {
  if (!diagram) return '';
  return state.schema.mdg?.diagrams.find(d => d.stereotype === diagram.stereotype)?.alias
    || diagram.stereotype || diagram.type || '';
}

function diagramChoices() {
  return state.schema.mdg?.diagrams.map(d => ({ value: d.stereotype, label: d.alias }))
    || state.schema.diagramTypes || ['Logical'];
}

function createInBrowser(owner, kind) {
  if (!owner || owner.readonly || state.busy) return;
  hideContextMenu();
  const dialog = el('browser-dialog');
  const form = el('browser-form');
  form.reset();
  el('browser-error').textContent = '';
  el('browser-title').textContent = '新建' + browserLabels[kind];
  el('browser-parent').textContent = '所属' + browserLabels[owner.kind] + '　' + owner.name;
  el('package-content').hidden = kind !== 'package';
  const updateType = () => {
    const hide = kind === 'package' && !el('package-diagram').checked;
    el('browser-type-label').hidden = hide;
    populateSelect(el('browser-type'), hide ? [] : kind === 'element' ? state.schema.elementTypes : diagramChoices());
    if (!hide && kind !== 'element' && state.schema.diagramTypes?.includes('Logical')) el('browser-type').value = 'Logical';
  };
  el('package-content').onchange = updateType;
  updateType();
  form.onsubmit = async event => {
    event.preventDefault();
    const name = el('browser-name').value.trim();
    if (!name || state.busy) return;
    const guid = newEaGuid();
    const entry = { ea_guid: guid, name, description: el('browser-notes').value, type: el('browser-type').value };
    const packageGuid = owner.packageGuid;
    let forward, inverse;
    if (kind === 'package') {
      delete entry.type;
      forward = { type: 'addPackage', parentGuid: packageGuid, package: entry };
      inverse = { type: 'removeEmptyPackage', guid };
    } else if (kind === 'element') {
      forward = { type: 'addElement', packageGuid, element: entry };
      inverse = { type: 'removeElement', guid };
      state.pendingSelection = { kind: 'element', eaGuid: guid };
    } else {
      if (owner.kind === 'element') entry.parentElementGuid = owner.guid;
      forward = { type: 'addDiagram', packageGuid, diagram: entry };
      inverse = { type: 'removeDiagram', diagramGuid: guid };
      state.pendingDiagramGuid = guid;
    }
    collapsedBranches.delete(owner.guid);
    const parentRow = Array.from(el('views').querySelectorAll('.browser-node')).find(row => row.dataset.id === owner.guid);
    for (let branch = parentRow?.closest('details'); branch; branch = branch.parentElement.closest('details')) {
      collapsedBranches.delete(branch.querySelector('summary > .browser-node').dataset.id);
    }
    const commands = [forward], undo = [inverse];
    if (kind === 'package' && el('package-diagram').checked) {
      const diagramGuid = newEaGuid();
      commands.push({ type: 'addDiagram', packageGuid: guid,
        diagram: { ea_guid: diagramGuid, name, type: el('browser-type').value } });
      undo.unshift({ type: 'removeDiagram', diagramGuid });
      state.pendingDiagramGuid = diagramGuid;
    }
    el('browser-save').disabled = true;
    const result = await runCommand({ label: '新建' + browserLabels[kind] + ' ' + name, forward: commands, inverse: undo });
    el('browser-save').disabled = false;
    if (!result) {
      state.pendingDiagramGuid = null;
      state.pendingSelection = null;
      el('browser-error').textContent = el('feedback').textContent;
      return;
    }
    dialog.close();
    const node = Array.from(el('views').querySelectorAll('.browser-node')).find(b => b.dataset.id === guid);
    node?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    if (kind !== 'diagram') node?.click();
  };
  dialog.showModal();
  el('browser-name').focus();
}

function browserMenu(event, owner) {
  event.preventDefault();
  selectOwner(owner);
  const menu = el('context-menu');
  menu.replaceChildren();
  const head = document.createElement('div');
  head.className = 'ctx-head';
  head.textContent = owner.name + (owner.readonly ? ' · 只读' : '');
  menu.append(head);
  addContextItem(menu,'与 AI 讨论','studio-ask',owner);
  addContextItem(menu,'派发开发任务…','studio-build',owner);
    addContextItem(menu,'Agent 履历','studio-lineage',owner);
  for (const kind of owner.kind === 'package' ? ['package', 'element', 'diagram'] : ['diagram']) {
    const button = document.createElement('button');
    button.dataset.create = kind;
    button.setAttribute('role', 'menuitem');
    button.disabled = owner.readonly;
    button.textContent = '新建' + browserLabels[kind] + '…';
    button.onclick = () => createInBrowser(owner, kind);
    menu.append(button);
  }
  if (owner.kind === 'element') {
    menu.append(document.createElement('hr'));
    addContextItem(menu,'在图中查找…','find-usage',owner,{key:'Ctrl+U'});
    const add = document.createElement('button');
    add.dataset.create = 'attribute';
    add.textContent = '新建属性 (Attribute)…';
    add.disabled = owner.readonly;
    add.onclick = () => openAttribute(owner.guid);
    menu.append(add);
  }
  menu.append(document.createElement('hr'));
  addContextItem(menu,'测试用例…','owner-tests',owner);
  showContextMenu(menu, event.clientX, event.clientY);
}

function syncFoldButton() {
  const anyOpen = Boolean(el('views').querySelector('details[open]'));
  el('browser-fold').textContent = anyOpen ? '⊟' : '⊞';
  el('browser-fold').title = anyOpen ? '全部折叠' : '全部展开';
}

const browserEntries = new Map();
function findInProject(guid) {
  const entry = browserEntries.get(guid);
  const row = el('views').querySelector('.browser-node[data-id="' + CSS.escape(guid) + '"]');
  if (!entry || !row) return feedback('项目浏览器中未找到该元素','info');
  hideContextMenu();
  if (document.body.classList.contains('left-collapsed')) toggleLeftPanel();
  document.querySelector('[data-reveal="left"]')?.click();
  el('view-project').click();
  for (let parent = row.closest('.branch'); parent; parent = parent.parentElement.closest('.branch')) {
    parent.parentElement.open = true;
  }
  syncFoldButton();
  selectOwner(entry);
  row.focus({preventScroll:true});
  row.scrollIntoView({block:'center',inline:'nearest'});
}

function renderViews() {
  const list = el('views');
  const { packages, elements, diagrams } = state.model;
  const packageIds = new Set(packages.map(p => p.ea_guid));
  const listInitialized = Boolean(list.childElementCount);
  if (!listInitialized) {
    for (const pkg of packages) {
      if (pkg.parentGuid && pkg.ea_guid !== state.currentDiagram?.packageGuid &&
          elements.some(e => e.packageGuid === pkg.ea_guid && e.provenance === 'canonical-projection')) {
        collapsedBranches.add(pkg.ea_guid);
      }
    }
  }
  const nodes = browserEntries;
  nodes.clear();
  const children = new Map();
  function register(kind, item, parent) {
    const guid = item.ea_guid;
    const entry = { kind, guid, name: item.name || item.view_name || guid,
      packageGuid: kind === 'package' ? guid : item.packageGuid, item,
      readonly: item.provenance === 'canonical-projection' };
    nodes.set(guid, entry);
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent).push(entry);
  }
  for (const pkg of packages) register('package', pkg, pkg.parentGuid);
  for (const d of diagrams) register('diagram', d, d.parentElementGuid || d.packageGuid);
  for (const e of elements) {
    if (!packageIds.has(e.ea_guid)) register('element', e, e.parentGuid || e.packageGuid);
  }
  const visited = new Set();
  function append(container, entry, parent) {
    const { kind, guid, name, item } = entry;
    if (visited.has(guid)) return;
    visited.add(guid);
    const row = document.createElement('button');
    row.className = 'browser-node';
    row.dataset.kind = kind;
    row.dataset.id = guid;
    row.dataset.owner = parent || '';
    row.title = (item.stereotype ? '«' + item.stereotype + '» ' : '') + name + (entry.readonly ? ' · 只读' : '');
    if (kind === 'element') {
      row.draggable = true;
      if (item.attributes?.length && !children.has(guid) && !listInitialized) collapsedBranches.add(guid);
      row.append(toolboxIcon(item.type));
    }
    row.append(document.createTextNode(name));
    if (kind === 'diagram') {
      row.dataset.diagramGuid = guid;
      row.classList.toggle('current', diagramLocator(state.currentDiagram) === guid);
      row.onclick = () => {
        selectOwner(nodes.get(parent));
        chooseDiagram(guid, { record: true });
      };
    } else {
      row.oncontextmenu = event => browserMenu(event, entry);
      row.onclick = () => {
        selectOwner(entry);
        if (kind === 'element') selectObject(kind, guid, { focus: true });
        else {
          clearSelection();
          inspectorTarget = { kind: 'package', guid };
          renderProperties();
          updateStatusBar();
        }
      };
    }
    const nested = children.get(guid) || [];
    const attributes = kind === 'element' ? item.attributes || [] : [];
    if (!nested.length && !attributes.length) {
      const leaf = document.createElement('div');
      leaf.style.paddingLeft = '18px';
      leaf.append(row);
      container.append(leaf);
      return;
    }
    const branch = document.createElement('details');
    const head = document.createElement('summary');
    const body = document.createElement('div');
    body.className = 'branch';
    const expand = document.createElement('button');
    expand.className = 'browser-expander';
    const syncBranch = () => {
      expand.textContent = branch.open ? '▾' : '▸';
      expand.setAttribute('aria-expanded', String(branch.open));
      expand.setAttribute('aria-label', (branch.open ? '折叠 ' : '展开 ') + name);
      if (branch.open) collapsedBranches.delete(guid);
      else collapsedBranches.add(guid);
    };
    const toggle = event => {
      event.preventDefault();
      branch.open = !branch.open;
      syncBranch();
    };
    expand.onclick = toggle;
    row.ondblclick = toggle;
    row.onkeydown = event => {
      if ((event.key === 'ArrowLeft' && branch.open) || event.key === 'ArrowRight') {
        event.preventDefault();
        event.stopPropagation();
        branch.open = event.key === 'ArrowRight';
        syncBranch();
      }
    };
    head.append(expand, row);
    branch.append(head, body);
    branch.open = !collapsedBranches.has(guid);
    syncBranch();
    branch.ontoggle = () => {
      if (!branch.isConnected) return;
      syncBranch();
      syncFoldButton();
    };
    for (const child of nested) append(body, child, guid);
    attributes.forEach((attr, index) => {
      const field = document.createElement('button');
      field.className = 'attribute-row';
      field.textContent = attributeLabel(attr);
      field.title = attributeDetails(attr);
      bindAttributeRow(field, guid, attr);
      field.onclick = () => {
        selectOwner(entry);
        selectAttribute(guid, attr);
        el('feature-rows').rows[index]?.scrollIntoView({ block:'nearest' });
      };
      body.append(field);
    });
    container.append(branch);
  }
  const scroll = list.scrollTop;
  list.replaceChildren();
  for (const item of nodes.values()) if (!visited.has(item.guid) && item.kind === 'package' && !item.item.parentGuid) append(list, item, null);
  for (const item of nodes.values()) if (!visited.has(item.guid)) append(list, item, null);
  list.scrollTop = scroll;
  syncFoldButton();
  selectOwner(nodes.get(browserOwner?.guid) || nodes.get(rootPackageGuid()));
  renderRecentViews();
}

function currentDrawingStyle() {
  return state.schema?.drawingStyles?.find(s=>s.id===state.currentDiagram?.drawingStyle) || {};
}

function drawingMenu(diagram) {
  const marker=el('drawing-style-heading');
  for (const item of marker.parentNode.querySelectorAll('li.drawing-choice')) item.remove();
  const fragment=document.createDocumentFragment();
  for (const preset of state.schema.drawingStyles || []) {
    const li=document.createElement('li'), button=document.createElement('button');
    li.className='drawing-choice';
    button.textContent=preset.label;
    button.dataset.drawingStyle=preset.id;
    button.setAttribute('role','menuitemradio');
    button.setAttribute('aria-checked',String(diagram?.drawingStyle===preset.id));
    button.disabled=!diagram || Boolean(state.model.technologyWarnings?.blocked);
    button.onclick=()=>{
      closeMenus();
      if (diagram!==state.currentDiagram || diagram.drawingStyle===preset.id || state.busy) return;
      if (state.dirty || noteDrafts.size) return feedback('请先保存当前修改','info');
      const change=style=>({type:'setDiagramDrawingStyle',diagramGuid:diagramLocator(diagram),style});
      runCommand({label:'图形风格 · '+preset.label,forward:[change(preset.id)],
        inverse:[change(diagram.drawingStyle)],viewport:connectors.viewport()});
    };
    li.append(button);
    fragment.append(li);
  }
  marker.after(fragment);
}

function renderDiagramControls() {
  drawingMenu(state.currentDiagram);
  const active = state.currentDiagram;
  const title = active?.name || active?.view_name || '未打开视图';
  renderSheets();
  const summary = el('diagram-summary');
  summary.replaceChildren();
  for (const [key, value] of [['名称', title], ['类型', diagramLabel(active)], ['元素', active?.geometry?.elements.length], ['关系', active?.geometry?.links.length]]) {
    const label = document.createElement('dt');
    label.textContent = key;
    const field = document.createElement('dd');
    field.title = field.textContent = value ?? '—';
    summary.append(label, field);
  }
  const diagramTypes = diagramChoices();
  populateSelect(el('new-diagram-package'), state.model.packages.map((pkg) => ({ value: pkg.ea_guid, label: pkg.name || pkg.ea_guid })));
  if (browserOwner) el('new-diagram-package').value = browserOwner.packageGuid;
  populateSelect(el('new-diagram-type'), diagramTypes);
  populateSelect(el('diagram-type'), diagramTypes);
  const quick = el('diagram-quick-switch');
  if (quick) {
    populateSelect(quick, state.model.diagrams.map((entry) => ({
      value: diagramLocator(entry),
      label: `${entry.name || entry.view_name || diagramLocator(entry)} · ${diagramLabel(entry)}`,
    })), '快速切换视图…');
  }
  const diagram = state.currentDiagram;
  const editable = Boolean(diagram && diagram.provenance !== 'canonical-projection');
  for (const id of ['diagram-name', 'diagram-type', 'btn-save-diagram', 'btn-delete-diagram']) {
    el(id).disabled = !editable;
  }
  if (quick) {
    quick.value = diagram ? diagramLocator(diagram) : '';
    const owners = new Map([...state.model.elements, ...state.model.packages].map(item => [item.ea_guid, item]));
    const names = [];
    let guid = diagram?.parentElementGuid || diagram?.packageGuid;
    while (guid && owners.has(guid)) {
      const owner = owners.get(guid);
      owners.delete(guid);
      names.unshift(owner.name);
      guid = owner.parentGuid || owner.packageGuid;
    }
    const path = [state.info.qeaFile, ...names].filter(Boolean).join('  ›  ');
    const ancestors = el('diagram-ancestors');
    ancestors.textContent = path + '  ›';
    ancestors.title = path;
    quick.title = path + ' › ' + (quick.selectedOptions[0]?.textContent || '');
  }
  if (!diagram) {
    el('diagram-name').value = '';
    return;
  }
  el('diagram-name').value = diagram.name || diagram.view_name || '';
  const diagramType = (state.schema.mdg && diagram.stereotype) || diagram.type || 'Logical';
  if (![...el('diagram-type').options].some((option) => option.value === diagramType)) {
    const option = document.createElement('option');
    option.value = diagramType;
    option.textContent = diagramType;
    el('diagram-type').appendChild(option);
  }
  el('diagram-type').value = diagramType;
}

function currentDiagramElements() {
  const diagram = state.currentDiagram;
  if (!diagram) return [];
  return (diagram.geometry.elements || [])
    .map((placed) => findElement(placed.ea_guid))
    .filter(Boolean);
}

// Labels are presentation only. The workspace schema controls which tools exist.
const toolboxLabels = new Map(Object.entries({
  'Application Component': '应用组件', 'Application Collaboration': '应用协作',
  'Application Event': '应用事件', 'Application Interface': '应用接口',
  'Application Function': '应用功能', 'Application Service': '应用服务',
  'Application Interaction': '应用交互', 'Application Process': '应用程序流程',
  'Data Object': '数据对象', 'Business Actor': '业务参与者', 'Business Role': '业务角色',
  'Business Collaboration': '业务协作', 'Business Interface': '业务接口',
  'Business Process': '业务流程', 'Business Function': '业务功能',
  'Business Interaction': '业务交互', 'Business Event': '业务事件',
  'Business Service': '业务服务', 'Business Object': '业务对象',
  'Technology Collaboration': '技术协作', 'Technology Service': '技术服务',
  'Technology Interaction': '技术交互', 'Technology Event': '技术事件',
  'Technology Function': '技术功能', 'Technology Interface': '技术接口',
  'Technology Process': '技术流程', 'System Software': '系统软件',
  'Communication Network': '通信网络', 'Distribution Network': '分配网络',
  'Work Package': '工作包', 'Implementation Event': '实施事件',
  'Value Stream': '价值流', 'Course of Action': '行动方案',
  'Initial State': '初始状态', 'Final State': '终止状态', 'Composite State': '组合状态',
  'Entry Point': '入口点', 'Exit Point': '出口点', State: '状态', Choice: '选择',
  Capability: '能力', Resource: '资源', Requirement: '需求', Constraint: '约束',
  Assessment: '评估', Goal: '目标', Principle: '原则', Driver: '驱动因素',
  Stakeholder: '利益相关者', Outcome: '成果', Value: '价值', Meaning: '含义',
  Product: '产品', Contract: '合同', Representation: '表示', Node: '节点',
  Device: '设备', Artifact: '制品', Path: '路径', Equipment: '装备', Material: '材料',
  Facility: '设施', Deliverable: '交付物', Plateau: '平台期', Gap: '差距',
  Grouping: '分组', Location: '位置', Skill: '技能', Rule: '规则',
}));

function toolboxIcon(type) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(svg.namespaceURI, 'path');
  let shape = 'M3 2h10v12H3z M5 5h6M5 8h6M5 11h4';
  if (/component/i.test(type)) shape = 'M4 2h10v12H4z M1 4h6v3H1z M1 9h6v3H1z';
  else if (/junction|choice/i.test(type)) shape = 'M8 1l7 7-7 7-7-7z';
  else if (/actor/i.test(type)) shape = 'M8 6a2.5 2.5 0 1 0 0-5 2.5 2.5 0 1 0 0 5M8 6v5l-4 4M8 11l4 4M3 8h10';
  else if (/service|process|event|function|interaction|state/i.test(type)) shape = 'M4 4h10v6l-3 3H1V7z';
  path.setAttribute('d', shape);
  path.setAttribute('fill', '#d8eaff');
  path.setAttribute('stroke', '#405d80');
  svg.append(path);
  return svg;
}

const relationLabels = new Map(Object.entries({
  Association: '关联', Composition: '组合', Aggregation: '聚合', Assignment: '分配',
  Realization: '实现', Serving: '服务', Access: '访问', Influence: '影响',
  Triggering: '触发', Flow: '流', Specialization: '特化', Transition: '转换',
}));

function relationshipButton(type, menu = false) {
  const button = document.createElement('button');
  button.type = 'button';
  button.dataset.relation = type;
  const label = document.createElement('span');
  label.textContent = relationLabels.get(type) || type;
  button.title = label.textContent + ' · ' + type;
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 20 18');
  svg.setAttribute('aria-hidden', 'true');
  const line = document.createElementNS(svg.namespaceURI, 'path');
  line.setAttribute('d', 'M2 16L17 2');
  line.setAttribute('stroke', '#334d70');
  line.setAttribute('stroke-width', '1.4');
  if (['Realization', 'Access', 'Influence', 'Flow'].includes(type)) line.setAttribute('stroke-dasharray', '3 2');
  const head = document.createElementNS(svg.namespaceURI, 'path');
  let shape = 'M10 2H17V9';
  if (['Aggregation', 'Composition'].includes(type)) shape = 'M2 16L4 10L10 8L8 14Z';
  if (['Realization', 'Specialization'].includes(type)) shape = 'M17 2L8 5L14 11Z';
  if (type === 'Association') shape = '';
  head.setAttribute('d', shape);
  head.setAttribute('stroke', '#334d70');
  head.setAttribute('fill', type === 'Composition' ? '#334d70' : 'white');
  svg.append(line, head);
  button.append(svg, label);
  if (menu) {
    button.setAttribute('role', 'menuitem');
    if (label.textContent !== type) {
      const secondary = document.createElement('small');
      secondary.textContent = type;
      button.append(secondary);
    }
  }
  return button;
}

function syncRelationTools() {
  const type = el('connect-type').value;
  for (const button of el('toolbox-list').querySelectorAll('[data-relation]')) {
    button.setAttribute('aria-pressed', String(state.connectMode && type === button.dataset.relation));
  }
  updateQuickLink();
}

function defaultToolPages() {
  const categories = [
    ['应用', /^Application |^Data Object$/], ['业务', /^Business /],
    ['技术', /^Technology |^(Device|Node|System Software|Communication Network|Path|Artifact)$/],
    ['状态机', /State$|^(Choice|Entry Point|Exit Point)$/], ['其他元素', /.*/],
  ];
  const pages = categories.map(([name]) => ({ name, tools: [] }));
  for (const type of [...state.schema.elementTypes].sort()) {
    const index = categories.findIndex(([, pattern]) => pattern.test(type));
    pages[index].tools.push({ kind: 'elements', type, label: toolboxLabels.get(type) || type });
  }
  pages.unshift({ name: '关系', tools: state.schema.relationshipTypes.map(type =>
    ({ kind: 'relationships', type, label: relationLabels.get(type) || type })) });
  return pages;
}

let toolboxOverride = null;

function renderToolbox() {
  const list = el('toolbox-list');
  const query = el('toolbox-search').value.trim().toLowerCase();
  const editable = state.currentDiagram && state.currentDiagram.provenance !== 'canonical-projection';
  const oldScroll = list.scrollTop;
  const folded = new Set(Array.from(list.querySelectorAll('details:not([open])'), group => group.dataset.page));
  const mdg = state.schema.mdg;
  const key = state.currentDiagram ? diagramLocator(state.currentDiagram) : '';
  if (toolboxOverride?.diagram !== key) toolboxOverride = null;
  const profile = mdg?.diagrams.find(d => d.stereotype === (toolboxOverride?.page || state.currentDiagram?.stereotype))
    || (mdg?.diagrams.length === 1 ? mdg.diagrams[0] : null);
  el('toolbox-pages').title = '切换工具箱页面 · ' + (toolboxOverride ? profile?.alias : '自动跟随当前图');
  const pages = profile?.pages || (mdg ? [] : defaultToolPages());
  list.replaceChildren();
  for (const page of pages) {
    // Generated pages combine both kinds. Keep connectors reachable above long element lists.
    for (const kind of ['relationships', 'elements']) {
      const relations = kind === 'relationships';
      const tools = page.tools.filter(t => t.kind === kind &&
        (t.type + ' ' + t.label + ' ' + ((relations ? relationLabels : toolboxLabels).get(t.type) || '')).toLowerCase().includes(query));
      if (!tools.length) continue;
      const group = document.createElement('details');
      group.dataset.page = page.name + '/' + kind;
      group.open = Boolean(query) || (relations ? list.dataset.relationsOpen === 'true' : !folded.has(group.dataset.page));
      const heading = document.createElement('summary');
      heading.textContent = relations ? '关系 (' + tools.length + ')' : page.name;
      heading.title = page.name;
      group.append(heading);
      if (relations) {
        group.className = 'relations';
        group.ontoggle = () => {
          if (!query && group.isConnected) list.dataset.relationsOpen = String(group.open);
        };
      }
      for (const { type, label } of tools) {
        const button = relations ? relationshipButton(type) : document.createElement('button');
        button.type = 'button';
        button.disabled = !editable;
        if (!relations) {
          button.dataset.type = type;
          button.draggable = Boolean(editable);
          button.append(toolboxIcon(type), document.createElement('span'));
        }
        button.querySelector('span').textContent = label;
        button.title = label + ' · ' + type;
        group.append(button);
      }
      list.append(group);
    }
  }
  syncRelationTools();
  list.scrollTop = oldScroll;
  el('toolbox-note').textContent = !state.currentDiagram ? '请先打开视图' : !editable ? '当前视图只读'
    : list.childElementCount ? '拖放元素 · 选关系后拖线' : '未找到匹配的元素';
}

function setToolboxOpen(open) {
  el('toolbox').hidden = !open;
  syncDocks?.();
  el('toolbox-tab').setAttribute('aria-expanded', String(open));
  safeStorageSet('archgraph.modeler.toolbox', String(open));
}

function bindToolbox() {
  const list = el('toolbox-list');
  const canvas = el('graph-container');
  const ghost = el('toolbox-ghost');
  const toggle = () => setToolboxOpen(el('toolbox').hidden);
  el('toolbox-tab').onclick = toggle;
  el('toolbox-close').onclick = () => setToolboxOpen(false);
  el('toolbox-search').oninput = renderToolbox;
  const pages = el('mdg-tools');
  const trigger = el('toolbox-pages');
  pages.addEventListener('beforetoggle', event => {
    if (event.newState !== 'open') return;
    pages.replaceChildren();
    function choice(label, page) {
      const button = document.createElement('button');
      button.textContent = label;
      button.dataset.page = page;
      button.setAttribute('aria-pressed',String((toolboxOverride?.page || '') === page));
      button.onclick = () => {
        pages.hidePopover();
        toolboxOverride = page ? { page, diagram:state.currentDiagram ? diagramLocator(state.currentDiagram) : '' } : null;
        el('toolbox-search').value = '';
        list.replaceChildren();
        renderToolbox();
        list.scrollTop = 0;
      };
      pages.append(button);
    }
    choice('自动跟随当前图','');
    let group;
    for (const d of state.schema?.mdg?.diagrams || []) {
      if (group !== d.technology) {
        group = d.technology;
        const heading = document.createElement('strong');
        heading.textContent = group;
        pages.append(heading);
      }
      choice(d.alias,d.stereotype);
    }
    const manage = document.createElement('button');
    manage.dataset.manage = '';
    manage.textContent = '管理 MDG 技术…';
    manage.onclick = () => { pages.hidePopover(); manageTechnologies(); };
    pages.append(manage);
    const rect = trigger.getBoundingClientRect();
    const above = rect.bottom > innerHeight / 2;
    pages.style.left = Math.max(4,Math.min(rect.left,innerWidth - 310)) + 'px';
    pages.style.top = above ? 'auto' : rect.bottom + 'px';
    pages.style.bottom = above ? (innerHeight - rect.top) + 'px' : 'auto';
    pages.style.maxHeight = Math.min(innerHeight * .65,(above ? rect.top : innerHeight - rect.bottom) - 5) + 'px';
  });
  el('toolbox-groups').onclick = () => {
    const open = !list.querySelector('details[open]');
    for (const group of list.children) group.open = open;
  };
  if (new URLSearchParams(location.search).get('toolbox') === '1' ||
      safeStorageGet('archgraph.modeler.toolbox') === 'true') setToolboxOpen(true);
  window.addEventListener('keydown', event => {
    if (event.altKey && event.key === '5') { event.preventDefault(); toggle(); }
  });
  let drag = null;
  const reset = () => { drag = null; ghost.hidden = true; };
  list.ondragstart = event => {
    const button = event.target.closest('button[data-type]');
    if (!button || button.disabled || state.busy || !state.graph || state.dirty) {
      event.preventDefault();
      if (state.dirty) toast('请先保存正在编辑的属性', 'info');
      return;
    }
    drag = { type: button.dataset.type, graph: state.graph };
    event.dataTransfer.effectAllowed = 'copy';
    event.dataTransfer.setData('application/x-modeler-type', drag.type);
    ghost.textContent = button.textContent;
  };
  el('views').ondragstart = event => {
    const row = event.target.closest('.browser-node[data-kind="element"]');
    if (!row || state.busy || state.dirty || !state.graph || !state.currentDiagram ||
        state.currentDiagram.provenance === 'canonical-projection') {
      event.preventDefault();
      toast(state.dirty ? '请先保存正在编辑的属性' : '请先打开可编辑的图', 'info');
      return;
    }
    drag = { guid: row.dataset.id, graph: state.graph };
    event.dataTransfer.effectAllowed = 'copy';
    event.dataTransfer.setData('application/x-modeler-element', drag.guid);
    ghost.textContent = elementLabel(drag.guid);
  };
  el('views').ondragend = reset;
  list.ondragend = reset;
  canvas.ondragleave = event => {
    if (!canvas.contains(event.relatedTarget)) ghost.hidden = true;
  };
  function placement(event) {
    if (!drag || drag.graph !== state.graph || state.busy || !state.currentDiagram ||
        state.currentDiagram.provenance === 'canonical-projection') return null;
    const { scale, translate } = state.graph.getView();
    const bounds = canvas.getBoundingClientRect();
    const snap = n => state.snapToGrid ? Math.round(n / 20) * 20 : Math.round(n);
    // Invert the viewport transform, then convert screen-down Y to EA's upward Y.
    const x = snap((event.clientX - bounds.left + canvas.scrollLeft) / scale - translate.x - 90);
    const y = snap((event.clientY - bounds.top + canvas.scrollTop) / scale - translate.y - 40);
    Object.assign(ghost.style, {
      left: ((x + translate.x) * scale - canvas.scrollLeft) + 'px',
      top: ((y + translate.y) * scale - canvas.scrollTop) + 'px',
      width: 180 * scale + 'px', height: 80 * scale + 'px',
    });
    return { left: x, top: -y, right: x + 180, bottom: -y - 80 };
  }
  canvas.ondragover = event => {
    if (!placement(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
    ghost.hidden = false;
  };
  canvas.ondrop = async event => {
    const geometry = placement(event);
    if (!geometry) return;
    event.preventDefault();
    const { type, guid } = drag;
    reset();
    if (guid) {
      if (diagramContains('element', guid)) {
        selectObject('element', guid, { focus: true });
        return toast('该元素已在当前图中', 'info');
      }
      return placeExistingElement(guid, geometry);
    }
    const names = new Set(state.model.elements.map(e => e.name));
    const base = toolboxLabels.get(type) || type;
    let index = 1;
    while (names.has(base + index)) index++;
    if (await createElement(base + index, type, '', geometry)) {
      el('inspector-scroll').scrollTop = 0;
    }
  };
  list.onclick = event => {
    const relation = event.target.closest('button[data-relation]');
    if (relation && !relation.disabled) {
      const select = el('connect-type');
      const active = state.connectMode && select.value === relation.dataset.relation;
      select.value = relation.dataset.relation;
      if (!state.connectMode || active) toggleConnectMode();
      syncRelationTools();
      updateStatusBar();
      return;
    }
    const button = event.target.closest('button[data-type]');
    if (!button || button.disabled) return;
    el('new-el-type').value = button.dataset.type;
    showModelAction('create-element-form', '新建元素', 'new-el-name');
  };
}

async function filterRelationshipTypes(select, sourceGuid, targetGuid, existing = '') {
  const request = Symbol();
  select.pendingFilter = request;
  const source = findElement(sourceGuid);
  const target = findElement(targetGuid);
  if (!source || !target) return;
  const previous = select.value;
  populateSelect(select, [], '正在校验关系…');
  try {
    const params = new URLSearchParams({ source: source.type, target: target.type });
    const { types } = sourceGuid === targetGuid ? { types: [] } :
      await api('/api/modeler/relationship-options?' + params);
    if (request !== select.pendingFilter) return;
    if (existing && !types.includes(existing)) types.unshift(existing);
    populateSelect(select, types, types.length ? undefined : '无可用关系');
    if (types.includes(previous)) select.value = previous;
  } catch (error) {
    if (request === select.pendingFilter) populateSelect(select, [], error.message);
  }
}

function filterNewRelation() {
  const source = el('new-rel-source').value;
  const target = el('new-rel-target').value;
  const select = el('new-rel-type');
  if (!source || !target) {
    select.pendingFilter = null;
    populateSelect(select, state.schema.relationshipTypes);
    return;
  }
  filterRelationshipTypes(select, source, target);
}

function renderSelectors() {
  renderToolbox();
  populateSelect(el('new-el-type'), state.schema.elementTypes);
  populateSelect(el('new-rel-type'), state.schema.relationshipTypes);
  const connector = el('connect-type');
  const previous = connector.value;
  populateSelect(connector, state.schema.relationshipTypes, '松开后选择…');
  if (state.schema.relationshipTypes.includes(previous)) connector.value = previous;
  syncRelationTools();
  const elements = currentDiagramElements().map((element) => ({ value: element.ea_guid, label: `${element.name} (${element.type})` }));
  const prevSource = el('new-rel-source').value;
  const prevTarget = el('new-rel-target').value;
  populateSelect(el('new-rel-source'), elements, '选择起点');
  populateSelect(el('new-rel-target'), elements, '选择终点');
  if (elements.some((entry) => entry.value === prevSource)) el('new-rel-source').value = prevSource;
  if (elements.some((entry) => entry.value === prevTarget)) el('new-rel-target').value = prevTarget;
  else if (elements.length > 1) el('new-rel-target').selectedIndex = 2;
  filterNewRelation();
}

function renderMembers() {
  const memberList = el('member-list');
  const linkList = el('link-list');
  memberList.innerHTML = '';
  linkList.innerHTML = '';
  const diagram = state.currentDiagram;
  const editable = Boolean(diagram && diagram.provenance !== 'canonical-projection');
  if (!diagram) {
    populateSelect(el('member-add-select'), []);
    populateSelect(el('link-add-select'), []);
    el('btn-add-member').disabled = true;
    el('btn-add-link').disabled = true;
    return;
  }
  const placed = new Set(diagram.geometry.elements.map((entry) => entry.ea_guid));
  const linked = new Set(diagram.geometry.links.filter(isVisibleLink).map((entry) => entry.ea_guid));
  populateSelect(
    el('member-add-select'),
    state.model.elements.filter((element) => !placed.has(element.ea_guid)).map((element) => ({ value: element.ea_guid, label: `${element.name} (${element.type})` })),
    '选择元素',
  );
  populateSelect(
    el('link-add-select'),
    state.model.relationships.filter((rel) => !linked.has(rel.ea_guid)).map((rel) => ({ value: rel.ea_guid, label: `${rel.name || rel.type} (${rel.type})` })),
    '选择关系',
  );
  el('btn-add-member').disabled = !editable;
  el('btn-add-link').disabled = !editable;

  for (const placedEntry of diagram.geometry.elements) {
    const item = document.createElement('li');
    if (state.selection && state.selection.kind === 'element' && state.selection.eaGuid === placedEntry.ea_guid) item.classList.add('selected');
    const label = document.createElement('span');
    label.textContent = `${placedEntry.name || placedEntry.ea_guid}`;
    label.style.cursor = 'pointer';
    label.addEventListener('click', () => selectObject('element', placedEntry.ea_guid, { focus: true }));
    item.appendChild(label);
    const remove = document.createElement('button');
    remove.textContent = '移除';
    remove.disabled = !editable;
    remove.addEventListener('click', () => removeElementFromView(placedEntry.ea_guid));
    item.appendChild(remove);
    memberList.appendChild(item);
  }
  for (const link of diagram.geometry.links.filter(isVisibleLink)) {
    const item = document.createElement('li');
    if (state.selection && state.selection.kind === 'relationship' && state.selection.eaGuid === link.ea_guid) item.classList.add('selected');
    const label = document.createElement('span');
    const rel = findRelationship(link.ea_guid);
    label.textContent = (rel && rel.name) || link.name || link.ea_guid;
    label.style.cursor = 'pointer';
    label.addEventListener('click', () => selectObject('relationship', link.ea_guid, { focus: true }));
    item.appendChild(label);
    const remove = document.createElement('button');
    remove.textContent = '移除连线';
    remove.disabled = !editable;
    remove.addEventListener('click', () => removeRelationshipFromView(link.ea_guid));
    item.appendChild(remove);
    linkList.appendChild(item);
  }
  if (!diagram.geometry.elements.length) memberList.innerHTML = '<li class="muted">暂无成员</li>';
  if (!diagram.geometry.links.some(isVisibleLink)) linkList.innerHTML = '<li class="muted">暂无连线</li>';
}

function treeItem(kind, item, extra) {
  const li = document.createElement('li');
  li.className = 'tree-item';
  li.dataset.guid = item.ea_guid;
  li.dataset.kind = kind;
  if (state.selection && state.selection.kind === kind && state.selection.eaGuid === item.ea_guid) li.classList.add('selected');
  const name = document.createElement('span');
  name.textContent = extra || `${item.name || item.ea_guid} · ${item.type || ''}`;
  li.appendChild(name);
  const badge = document.createElement('span');
  badge.className = `pill${item.provenance === 'canonical-projection' ? ' canonical' : ''}`;
  badge.textContent = item.provenance === 'canonical-projection' ? 'canonical' : 'draft';
  li.appendChild(badge);
  li.addEventListener('click', () => selectObject(kind, item.ea_guid, { focus: true }));
  return li;
}

function treeHead(text) {
  const li = document.createElement('li');
  li.className = 'tree-head';
  li.textContent = text;
  return li;
}

function renderTree() {
  const list = el('tree');
  list.innerHTML = '';
  const diagram = state.currentDiagram;
  if (diagram) {
    const placed = diagram.geometry.elements.map((entry) => findElement(entry.ea_guid)).filter(Boolean);
    list.appendChild(treeHead(`当前视图元素 (${placed.length})`));
    for (const element of placed) list.appendChild(treeItem('element', element));
    const linked = diagram.geometry.links.filter(isVisibleLink).map((entry) => findRelationship(entry.ea_guid)).filter(Boolean);
    if (linked.length) {
      list.appendChild(treeHead(`当前视图关系 (${linked.length})`));
      for (const rel of linked) list.appendChild(treeItem('relationship', rel, `${rel.name || rel.type} · ${rel.type}`));
    }
    const placedGuids = new Set(placed.map((entry) => entry.ea_guid));
    const others = state.model.elements.filter((entry) => !placedGuids.has(entry.ea_guid));
    if (others.length) {
      list.appendChild(treeHead(`其他模型元素 (${others.length})`));
      for (const element of others) list.appendChild(treeItem('element', element));
    }
  } else {
    for (const element of state.model.elements) list.appendChild(treeItem('element', element));
  }
  if (!list.children.length) {
    const li = document.createElement('li');
    li.className = 'muted';
    li.textContent = '当前模型没有元素';
    list.appendChild(li);
  }
}

function updateTreeSelection() {
  for (const item of document.querySelectorAll('#tree .tree-item')) {
    const selected = state.selection && item.dataset.guid === state.selection.eaGuid && item.dataset.kind === state.selection.kind;
    item.classList.toggle('selected', Boolean(selected));
  }
}

function formatTags(map) {
  return Object.entries(map || {}).map(([key, value]) => `${key}=${value}`).join('\n');
}

function parseTags(raw) {
  const map = {};
  for (const line of String(raw || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const index = trimmed.indexOf('=');
    if (index <= 0) throw new Error(`标签属性格式应为 key=value：${trimmed}`);
    const key = trimmed.slice(0, index).trim();
    const value = trimmed.slice(index + 1).trim();
    if (!key) throw new Error(`标签属性名称不能为空：${trimmed}`);
    if (key === 'schema_id') throw new Error('schema_id 是 canonical 锚点，不可修改');
    map[key] = value;
  }
  return map;
}

function isVisibleLink(link) {
  return !link.unplaced && !link.hidden && !link.composition?.nested;
}

function diagramContains(kind, eaGuid) {
  const diagram = state.currentDiagram;
  if (!diagram) return false;
  if (kind === 'element') return (diagram.geometry.elements || []).some((entry) => entry.ea_guid === eaGuid);
  return (diagram.geometry.links || []).some((entry) => entry.ea_guid === eaGuid && isVisibleLink(entry));
}

function attributeLabel(attr) {
  const visibility = { Public: '+', Private: '−', Protected: '#', Package: '~' }[attr.scope] || '·';
  return visibility + ' ' + attr.name + (attr.type ? ' : ' + attr.type : '');
}

function attributeDetails(attr) {
  return [attr.scope, attr.value && '默认值　' + attr.value, attr.description].filter(Boolean).join('\n');
}

function openAttribute(guid, attr = null) {
  hideContextMenu();
  const owner = findElement(guid);
  const dialog = el('attribute-dialog');
  if (!owner || state.busy || dialog.open) return;
  const readonly = owner.provenance === 'canonical-projection';
  if (readonly && !attr) return;
  if (state.dirty) return toast('请先保存正在编辑的属性', 'info');

  const form = el('attribute-form');
  const table = el('attribute-siblings');
  const save = el('attribute-save');
  const cancel = el('attribute-cancel');
  const add = el('attribute-new');
  const error = el('attribute-error');
  const fields = {
    name: el('attribute-name'), type: el('attribute-type'), scope: el('attribute-scope'),
    alias: el('attribute-alias'), stereotype: el('attribute-stereotype'),
    value: el('attribute-value'), description: el('attribute-notes'),
  };
  const rows = [];
  let active;
  const matches = (a, b) => b.ea_guid ? a.ea_guid === b.ea_guid : a.id === b.id;
  function refreshRow(row) {
    const { draft, tr, original } = row;
    row.changed = Object.keys(fields).filter(key => draft[key] !== original?.[key] &&
      (key !== 'description' || row === active || draft.description !== row.initialNote));
    tr.cells[0].textContent = (row.changed.length ? '* ' : '') + (draft.name || '新建属性');
    tr.cells[1].textContent = draft.type;
    tr.cells[2].textContent = draft.scope;
    save.textContent = rows.filter(r => r.changed.length).length > 1 ? '全部保存' : '确定';
  }
  function activate(row, focus = true) {
    if (state.busy) return;
    const previous = active;
    active = row;
    if (previous) {
      previous.tr.tabIndex = -1;
      previous.tr.setAttribute('aria-selected', 'false');
      refreshRow(previous);
    }
    // Import each shared Notes draft once. Merely visiting another row must not commit its notes.
    if (row.original && !readonly && row.initialNote === undefined) {
      row.initialNote = attributeNote(guid, row.original);
      row.draft.description = row.initialNote;
    }
    refreshRow(row);
    row.tr.tabIndex = 0;
    row.tr.setAttribute('aria-selected', 'true');
    error.textContent = '';
    const scopes = new Set(['Public', 'Private', 'Protected', 'Package', row.draft.scope]);
    populateSelect(fields.scope, [...scopes]);
    for (const [key, field] of Object.entries(fields)) field.value = row.draft[key];
    row.tr.scrollIntoView({ block: 'nearest' });
    if (focus) fields.name.select();
  }
  function appendRow(original) {
    const tr = table.insertRow();
    for (let i = 0; i < 3; i++) tr.insertCell();
    const draft = original ? { ...original } : {
      ea_guid: newEaGuid(), name: '', type: 'int', scope: 'Private', stereotype:'', alias:'', value: '', description: '',
    };
    const row = { tr, original, draft };
    rows.push(row);
    tr.tabIndex = -1;
    tr.onclick = () => activate(row);
    tr.onkeydown = event => {
      const index = rows.indexOf(row);
      if (event.key === 'Enter' || event.key === 'F2') {
        event.preventDefault();
        activate(row);
      } else if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
        event.preventDefault();
        const next = rows[index + (event.key === 'ArrowUp' ? -1 : 1)];
        if (next) { activate(next, false); next.tr.focus(); }
      }
    };
    refreshRow(row);
    return row;
  }

  table.replaceChildren();
  for (const original of owner.attributes || []) appendRow(original);
  const initial = attr ? rows.find(r => matches(r.original, attr)) : appendRow(null);
  if (!initial) return toast('属性已不存在，请刷新模型', 'info');
  el('attribute-owner').textContent = '所属元素　' + owner.name + (readonly ? '（只读）' : '');
  for (const [key, field] of Object.entries(fields)) {
    if (field === fields.scope) field.disabled = readonly;
    else field.readOnly = readonly;
    field.oninput = () => {
      active.draft[key] = field.value;
      refreshRow(active);
      error.textContent = '';
    };
  }
  add.hidden = save.hidden = readonly;
  cancel.textContent = readonly ? '关闭' : '取消';
  add.onclick = () => activate(appendRow(null));
  cancel.onclick = () => dialog.close();
  dialog.oncancel = event => { if (state.busy) event.preventDefault(); };
  dialog.onkeydown = event => {
    if (event.isComposing || !(event.ctrlKey || event.metaKey)) return;
    if (event.key.toLowerCase() === 's' || event.key === 'Enter') {
      event.preventDefault();
      if (!readonly) form.requestSubmit();
    }
  };
  form.onsubmit = async event => {
    event.preventDefault();
    if (readonly || state.busy) return;
    const forward = [], inverse = [];
    for (const row of rows.filter(r => r.changed.length)) {
      const { original, draft, changed } = row;
      if (!draft.name.trim()) {
        activate(row);
        error.textContent = '请填写属性名称';
        return;
      }
      if (original) {
        // Patch only touched columns. EA attributes can share a name and carry other metadata.
        const locator = { type: 'updateAttribute', guid, attributeGuid: original.ea_guid, attributeId: original.id };
        const patch = source => Object.fromEntries(changed.map(key => [key, source[key]]));
        forward.push({ ...locator, patch: patch(draft) });
        inverse.unshift({ ...locator, patch: patch(original) });
      } else {
        forward.push({ type: 'addAttribute', guid, attribute: draft });
        inverse.unshift({ type: 'removeAttribute', guid, attributeGuid: draft.ea_guid });
      }
    }
    if (forward.length) {
      collapsedBranches.delete(guid);
      state.pendingSelection = { kind: 'element', eaGuid: guid };
      form.inert = true;
      const result = await runCommand({ label: '保存属性 ' + owner.name, forward, inverse });
      form.inert = false;
      if (!result) {
        error.textContent = el('feedback').textContent;
        return;
      }
    }
    for (const row of rows) {
      if (row.initialNote !== undefined && (row === active || row.draft.description !== row.initialNote)) {
        discardAttributeNote(guid, row.original);
      }
    }
    dialog.close();
    const saved = findElement(guid)?.attributes.find(a => matches(a, active.draft));
    if (saved) selectAttribute(guid, saved);
  };
  dialog.showModal();
  activate(initial);
}

// Keep the diagram open while the inspector follows packages and native attributes.
let inspectorTarget = null;
const noteDrafts = new Map();
const noteKinds = { package: '包', diagram: '图', element: '元素', attribute: '属性', relationship: '关系' };
const attrKey = attr => attr.ea_guid || String(attr.id);
const noteKey = (kind, guid, attr) => JSON.stringify([kind, guid, attr && attrKey(attr)]);
const attributeNote = (guid, attr) => noteDrafts.get(noteKey('attribute', guid, attr)) ?? attr.description ?? '';
function discardAttributeNote(guid, attr) {
  if (attr) noteDrafts.delete(noteKey('attribute', guid, attr));
  setSaveState(noteDrafts.size || state.dirty ? 'dirty' : 'saved');
}

function notesOwner() {
  const sel = state.selection;
  let kind = sel?.kind || 'diagram';
  let item = sel ? (kind === 'element' ? findElement(sel.eaGuid) : findRelationship(sel.eaGuid)) : state.currentDiagram;
  let attribute = null;
  if (inspectorTarget?.kind === 'package' && !sel) {
    const pkg = state.model.packages.find(p => p.ea_guid === inspectorTarget.guid);
    if (pkg) { item = pkg; kind = 'package'; }
  } else if (inspectorTarget?.kind === 'attribute' && kind === 'element' && sel.eaGuid === inspectorTarget.guid) {
    attribute = item?.attributes?.find(a => attrKey(a) === inspectorTarget.key);
    if (attribute) kind = 'attribute';
  }
  if (kind !== inspectorTarget?.kind) inspectorTarget = null;
  if (!item) return null;
  const guid = kind === 'diagram' ? diagramLocator(item) : item.ea_guid;
  const key = noteKey(kind, guid, attribute || null);
  let name = item.name || item.view_name || item.type || guid;
  if (attribute) {
    const peers = item.attributes.filter(a => a.name === attribute.name);
    name += ' › ' + attribute.name;
    if (peers.length > 1) name += ' (' + (peers.indexOf(attribute) + 1) + '/' + peers.length + ')';
  }
  const original = attribute ? attribute.description || '' : item.description || item.statement || '';
  return { kind, guid, key, name, original, attribute, readonly: item.provenance === 'canonical-projection' };
}

function showNotesState(owner) {
  const dirty = owner && noteDrafts.has(owner.key);
  el('notes-save').disabled = !dirty || owner.readonly || state.busy;
  el('notes-revert').disabled = !dirty || state.busy;
  el('notes-state').textContent = owner?.readonly ? '只读' : dirty ? '未保存' :
    noteDrafts.size ? '其他草稿 ' + noteDrafts.size : '';
}

function renderNotes() {
  const owner = notesOwner();
  audit?.updateHistory(owner);
  el('notes-owner').textContent = el('notes-owner').title = owner ? noteKinds[owner.kind] + '　' + owner.name : '未选择对象';
  const area = el('shared-notes');
  area.readOnly = !owner || owner.readonly;
  area.value = owner ? noteDrafts.get(owner.key) ?? owner.original : '';
  showNotesState(owner);
  const pkg = owner?.kind === 'package';
  el('package-properties').hidden = !pkg;
  if (pkg) el('package-title').textContent = owner.name;
  const activeId = owner?.attribute ? null : owner?.guid;
  const views = el('views');
  views.querySelector('.browser-node[aria-current]')?.removeAttribute('aria-current');
  if (activeId) views.querySelector('.browser-node[data-id="' + CSS.escape(activeId) + '"]')?.setAttribute('aria-current', 'true');
  for (const node of document.querySelectorAll('[data-attribute-key][aria-current=true]')) node.removeAttribute('aria-current');
  if (owner?.attribute) {
    for (const node of document.querySelectorAll('[data-attribute-key="' + CSS.escape(owner.key) + '"]')) {
      node.setAttribute('aria-current', 'true');
    }
  }
}

function selectAttribute(guid, attr) {
  if (!attr) return;
  if (state.selection?.kind !== 'element' || state.selection.eaGuid !== guid) selectObject('element', guid);
  inspectorTarget = { kind: 'attribute', guid, key: attrKey(attr) };
  renderNotes();
  updateStatusBar();
}

function bindAttributeRow(node, guid, attr) {
  node.dataset.attributeKey = noteKey('attribute', guid, attr);
  node.ondblclick = event => {
    event.preventDefault();
    openAttribute(guid, attr);
  };
  node.onkeydown = event => {
    if (event.target !== node || (event.key !== 'Enter' && (event.key !== 'F2' || node.tagName === 'TR'))) return;
    event.preventDefault();
    openAttribute(guid, attr);
  };
}

function saveNotes() {
  const owner = notesOwner();
  if (!owner || owner.readonly || !noteDrafts.has(owner.key) || state.busy) return;
  if (state.dirty) {
    if (owner.kind === 'element' || owner.kind === 'relationship') return el('props-form').requestSubmit();
    if (owner.kind === 'diagram') return el('btn-save-diagram').click();
    return toast('请先保存正在编辑的属性', 'info');
  }
  const { kind, guid, attribute, original, key } = owner;
  const mutation = description => ({
    type: 'update' + kind[0].toUpperCase() + kind.slice(1), guid, patch: { description },
    ...(attribute ? { attributeGuid: attribute.ea_guid, attributeId: attribute.id } : {}),
  });
  return runCommand({ label: '保存注释 ' + owner.name, noteKey: key,
    forward: [mutation(noteDrafts.get(key))], inverse: [mutation(original)] });
}

function bindNotes() {
  el('views').addEventListener('keydown', event => {
    const row = event.target.closest('.browser-node, .attribute-row');
    if (!row || !['ArrowUp', 'ArrowDown', 'Home', 'End', 'ArrowLeft'].includes(event.key)) return;
    event.preventDefault();
    const rows = [...el('views').querySelectorAll('.browser-node, .attribute-row')].filter(n => n.getClientRects().length);
    const index = rows.indexOf(row);
    const next = event.key === 'ArrowLeft' ? row.closest('.branch')?.parentElement.querySelector('summary .browser-node')
      : event.key === 'Home' ? rows[0] : event.key === 'End' ? rows.at(-1)
      : rows[index + (event.key === 'ArrowDown' ? 1 : -1)];
    if (!next) return;
    next.click();
    // Opening a diagram rebuilds the browser.
    const target = next.isConnected ? next : el('views').querySelector('.browser-node.current');
    target?.focus({ preventScroll: true });
    target?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  });
  el('shared-notes').oninput = event => {
    const owner = notesOwner();
    if (!owner || owner.readonly) return;
    if (event.target.value === owner.original) noteDrafts.delete(owner.key);
    else noteDrafts.set(owner.key, event.target.value);
    showNotesState(owner);
    setSaveState(noteDrafts.size || state.dirty ? 'dirty' : 'saved');
  };
  el('notes-save').onclick = saveNotes;
  el('notes-revert').onclick = () => {
    noteDrafts.delete(notesOwner()?.key);
    renderNotes();
    setSaveState(noteDrafts.size || state.dirty ? 'dirty' : 'saved');
  };
  window.addEventListener('beforeunload', event => {
    if (!noteDrafts.size && !state.dirty) return;
    event.preventDefault();
    event.returnValue = true;
  });
}

// Build the adjacency list once per QEA snapshot, independent of diagram visibility.
let traceIndex;
function renderTrace(element) {
  const tree = el('trace-tree');
  const root = el('trace-root');
  if (!element) {
    root.textContent = '请选择元素';
    root.title = '';
    tree.replaceChildren();
    delete tree.dataset.root;
    return;
  }
  const guid = element.ea_guid;
  if (traceIndex?.model === state.model && tree.dataset.root === guid) return;
  if (traceIndex?.model !== state.model) {
    const nodes = new Map(state.model.elements.map(item => [item.ea_guid, { item, edges:[] }]));
    for (const rel of state.model.relationships) {
      const source = rel.source_id || rel.source?.ea_guid;
      const target = rel.target_id || rel.target?.ea_guid;
      if (!nodes.has(source) || !nodes.has(target)) continue;
      nodes.get(source).edges.push({ rel, peer:target, arrow:source === target ? '↻' : '→' });
      if (source !== target) nodes.get(target).edges.push({ rel, peer:source, arrow:'←' });
    }
    traceIndex = { model:state.model, nodes };
  }
  const nodes = traceIndex.nodes;
  tree.dataset.root = guid;
  tree.replaceChildren();
  tree.scrollTop = tree.scrollLeft = 0;
  root.textContent = root.title = (element.name || element.type) + '  (' + nodes.get(guid).edges.length + ')';

  function expand(list, id, path, previous) {
    for (const { rel, peer, arrow } of nodes.get(id).edges) {
      // Skip only the connector we arrived on, retaining parallel links and alternative paths.
      if (rel === previous) continue;
      const { item, edges } = nodes.get(peer);
      const cycle = path.has(peer);
      const expandable = !cycle && edges.some(edge => edge.rel !== rel);
      const li = document.createElement('li');
      li.dataset.guid = peer;
      const row = document.createElement('div');
      row.className = 'trace-row';
      const label = document.createElement(expandable ? 'button' : 'span');
      const marker = document.createTextNode(expandable ? '▸' : '·');
      const detail = document.createElement('small');
      detail.textContent = [arrow, relationLabels.get(rel.type) || rel.type, rel.name, cycle ? '↻ 循环' : '']
        .filter(Boolean).join(' ');
      label.append(marker, toolboxIcon(item.type), item.name || item.type, detail);
      label.title = [item.name, item.type, rel.type, rel.name].filter(Boolean).join(' · ');
      row.append(label);
      const go = document.createElement('button');
      go.className = 'trace-go';
      go.title = go.ariaLabel = '定位并追溯 ' + (item.name || item.type);
      go.textContent = '↗';
      go.onclick = () => navigateToObject('element', peer);
      row.append(go);
      li.append(row);
      if (expandable) {
        const children = document.createElement('ul');
        children.hidden = true;
        label.className = 'trace-toggle';
        label.setAttribute('aria-expanded', 'false');
        label.onclick = () => {
          if (!children.childElementCount) expand(children, peer, new Set(path).add(peer), rel);
          children.hidden = !children.hidden;
          marker.data = children.hidden ? '▸' : '▾';
          label.setAttribute('aria-expanded', String(!children.hidden));
        };
        li.append(children);
      }
      list.append(li);
    }
  }
  expand(tree, guid, new Set([guid]), null);
  if (!tree.childElementCount) tree.textContent = '暂无关联元素';
}

const featureFields = ['name','type','scope','stereotype','alias','value'];

function editFeatureCell(cell, guid, attr) {
  if (state.busy || cell.querySelector('input,select')) return;
  if (state.dirty) return toast('请先保存正在编辑的特性', 'info');
  const field = featureFields[cell.cellIndex];
  const old = attr[field] || '';
  const input = document.createElement(field === 'scope' ? 'select' : 'input');
  if (field === 'scope') populateSelect(input, [...new Set(['Public','Private','Protected','Package',old])]);
  if (field === 'type') input.setAttribute('list','attribute-types');
  input.value = old;
  input.setAttribute('aria-label',cell.closest('table').tHead.rows[0].cells[cell.cellIndex].textContent);
  cell.replaceChildren(input);
  input.focus();
  input.select?.();
  input.onkeydown = async event => {
    event.stopPropagation();
    if (event.isComposing || !['Enter','Escape'].includes(event.key)) return;
    event.preventDefault();
    const value = field === 'name' ? input.value.trim() : input.value;
    if (event.key === 'Enter' && !value && field === 'name') return toast('请填写属性名称','error');
    input.onblur = null;
    cell.textContent = old;
    cell.parentNode.focus();
    if (event.key === 'Escape' || value === old) return;
    const update = v => ({ type:'updateAttribute', guid, attributeGuid:attr.ea_guid, attributeId:attr.id,
      patch:{ [field]:v } });
    state.pendingSelection = { kind:'element', eaGuid:guid };
    const result = await runCommand({ label:'更新属性 ' + attr.name, forward:[update(value)], inverse:[update(old)] });
    if (result) selectAttribute(guid, findElement(guid)?.attributes.find(a => attrKey(a) === attrKey(attr)));
  };
  input.onblur = () => { cell.textContent = old; };
}

const testClasses = ['全部','单元','集成','系统','验收','场景','检查'];
let testFilter = 0, testOwnerGuid = null;
function renderTests(owner) {
  const cases = owner?.testCases || [];
  const locked = owner?.provenance==='canonical-projection' || state.model?.technologyWarnings?.blocked;
  const available = owner && owner.hasTestOwner!==false;
  if (testOwnerGuid!==owner?.ea_guid) testFilter = 0;
  testOwnerGuid = owner?.ea_guid;
  const caption = el('test-owner');
  caption.textContent = caption.title = owner ? owner.name + ' · ' + cases.length + ' 项' + (locked?' · 只读':'') : '请选择元素或包';
  const add = el('test-add'), open = el('test-open');
  add.disabled = !available || locked;
  add.onclick = () => editTest(owner);
  open.disabled = true;
  const tabs = el('test-tabs'), rows = el('test-rows');
  tabs.replaceChildren();
  rows.replaceChildren();
  testClasses.forEach((label,index)=>{
    const tab = document.createElement('button');
    tab.textContent = label;
    tab.setAttribute('aria-pressed',String(testFilter===index));
    tab.onclick = () => { testFilter=index; renderTests(owner); };
    tabs.append(tab);
  });
  for (const tc of cases) {
    if (testFilter && tc.testClass!==testFilter) continue;
    const row = rows.insertRow();
    row.tabIndex = 0;
    row.dataset.testClass = tc.testClass;
    for (const field of [tc.name,testClasses[tc.testClass] || tc.testClass,tc.type,tc.status,tc.runBy,tc.checkBy,tc.dateRun]) {
      const cell = row.insertCell();
      cell.title = cell.textContent = field ?? '';
    }
    const view = () => editTest(owner,tc,locked);
    row.onclick = row.onfocus = () => {
      rows.querySelector('[aria-selected=true]')?.removeAttribute('aria-selected');
      row.setAttribute('aria-selected','true');
      open.disabled = false;
      open.onclick = view;
    };
    row.ondblclick = view;
    row.onkeydown = event => { if (event.key==='Enter') {event.preventDefault(); view();} };
  }
  const empty = el('test-empty');
  empty.hidden = Boolean(rows.rows.length);
  empty.textContent = !owner ? '在项目浏览器或图中选择元素或包即可查看测试。'
    : !available ? '此模型根节点没有对应的 EA 包对象，请选择子包。'
    : testFilter ? '此类别暂无测试用例' : '暂无测试用例';
}

function editTest(owner, previous=null, locked=false) {
  const dialog = el('test-dialog'), form = el('test-form'), save = el('test-save');
  const category = el('test-class');
  const initial = previous || {testClass:testFilter || 1,status:'Proposed'};
  category.replaceChildren();
  testClasses.slice(1).forEach((name,i)=>category.add(new Option(name+'测试',i+1)));
  if (!testClasses[initial.testClass] || initial.testClass===0) category.add(new Option('其他 '+initial.testClass,initial.testClass));
  category.value = initial.testClass;
  category.disabled = Boolean(locked);
  const fields = ['name','type','status','notes','input','acceptance','results','runBy','checkBy','dateRun'];
  for (const key of fields) {
    const input = el('test-'+key);
    input.value = initial[key] ?? '';
    input.readOnly = Boolean(locked);
  }
  el('test-title').textContent = (locked?'查看测试用例':previous?'编辑测试用例':'新建测试用例')+' · '+owner.name;
  el('test-error').textContent = '';
  el('test-close').onclick = () => dialog.close();
  save.hidden = Boolean(locked);
  save.disabled = false;
  form.onsubmit = async event => {
    event.preventDefault();
    if (locked || save.disabled) return;
    const testCase = {testClass:Number(category.value)};
    for (const key of fields) {
      const value = el('test-'+key).value;
      testCase[key] = value === (initial[key]??'').replace(/\r\n?/g,'\n') ? initial[key]??null : value || null;
    }
    testCase.name = el('test-name').value.trim();
    if (!testCase.name) { el('test-error').textContent='请输入测试名称'; return; }
    const guid = owner.ea_guid;
    const forward = {type:previous?'updateTestCase':'addTestCase',guid,previous,testCase};
    const inverse = {type:previous?'updateTestCase':'removeTestCase',guid,previous:testCase,testCase:previous};
    save.disabled = true;
    const result = await runCommand({label:previous?'编辑测试用例':'新建测试用例',forward:[forward],inverse:[inverse]});
    save.disabled = false;
    if (!result) {
      const message = el('feedback').textContent;
      el('test-error').textContent = message.includes('UNIQUE')?'此类别已存在同名测试用例':message;
      return;
    }
    if (testFilter && testFilter!==testCase.testClass) { testFilter=testCase.testClass; renderProperties(); }
    dialog.close();
    handleAction('show-tests');
    const rows = [...el('test-rows').rows];
    rows.find(row=>row.cells[0].textContent===testCase.name && row.dataset.testClass===String(testCase.testClass))?.focus();
  };
  dialog.showModal();
  el('test-name').focus();
}

function renderAttributes(item) {
  const list = el('feature-rows');
  list.replaceChildren();
  const add = el('add-attribute');
  const readonly = item?.provenance === 'canonical-projection';
  add.disabled = !item || readonly;
  add.onclick = item ? () => openAttribute(item.ea_guid) : null;
  el('attributes-owner').textContent = el('attributes-owner').title = item?.name || (item ? '未命名元素' : '请选择元素');
  if (!item) return;
  for (const attr of item.attributes || []) {
    const row = list.insertRow();
    row.tabIndex = 0;
    bindAttributeRow(row,item.ea_guid,attr);
    for (const field of featureFields) {
      const cell = row.insertCell();
      cell.textContent = attr[field] || '';
      cell.title = cell.textContent + (readonly ? '' : '　F2 编辑，Enter 保存，Esc 取消');
    }
    const choose = cell => {
      list.querySelector('.active')?.classList.remove('active');
      cell.classList.add('active');
      row.focus();
      selectAttribute(item.ea_guid,attr);
    };
    row.onclick = event => { if (event.target.tagName === 'TD') choose(event.target); };
    row.addEventListener('keydown', event => {
      if (event.target !== row) return;
      const cell = row.querySelector('.active') || row.cells[0];
      if (event.key === 'F2' && !readonly) {
        event.preventDefault();
        choose(cell);
        editFeatureCell(cell,item.ea_guid,attr);
      } else if (event.key.startsWith('Arrow')) {
        event.preventDefault();
        const dx = Number(event.key === 'ArrowRight') - Number(event.key === 'ArrowLeft');
        const dy = Number(event.key === 'ArrowDown') - Number(event.key === 'ArrowUp');
        list.rows[row.sectionRowIndex+dy]?.cells[cell.cellIndex+dx]?.click();
      }
    });
  }
}

function renderElementProfile(element) {
  const panel = el('prop-mdg');
  panel.replaceChildren();
  panel.hidden = !element;
  if (!element) return;
  const refs = state.model.elementProfiles?.[element.ea_guid] || [];
  if (!refs.length) {
    panel.textContent = 'MDG / Profile · 无构造型记录';
    return;
  }
  for (const {stereotype,profile,candidates} of refs) {
    const key = 'mdg.usage.' + JSON.stringify(['elements','',stereotype]);
    const confirmed = !profile && candidates.length>1 && candidates.find(c=>
      JSON.stringify([c.technology,c.profile])===safeStorageGet(key));
    const matches = confirmed ? [confirmed] : candidates;
    const table = document.createElement('dl');
    function field(name,value) {
      const label = document.createElement('dt');
      const text = document.createElement('dd');
      label.textContent = name;
      text.textContent = value;
      table.append(label,text);
    }
    const source = document.createElement('small');
    if (matches.length>1) {
      for (const match of matches) field('候选 MDG',match.technology + ' · ' + match.profile);
      source.textContent = profile ? 'QEA 明确引用 · 多个技术匹配' : '待确认 · 请在 MDG 技术管理中选择';
    } else {
      field('MDG',matches[0]?.technology || '未匹配到技术');
      field('Profile',profile || matches[0]?.profile || '未知');
      source.textContent = profile ? 'QEA 明确引用' : confirmed ? '本机确认' :
        matches.length ? '构造型短名匹配' : '未找到对应的 MDG 定义';
    }
    field('构造型',stereotype);
    panel.append(table,source);
  }
}

function renderProperties() {
  const selectedElement = state.selection?.kind === 'element' ? findElement(state.selection.eaGuid) : null;
  renderElementProfile(selectedElement);
  renderTrace(selectedElement);
  renderAttributes(selectedElement);
  renderTests(selectedElement || (inspectorTarget?.kind==='package'
    ? state.model.packages.find(p=>p.ea_guid===inspectorTarget.guid) : null));
  renderNotes();
  el('prop-type').pendingFilter = null;
  const form = el('props-form');
  const empty = el('properties-empty');
  const banner = el('readonly-banner');
  const sel = state.selection;
  if (!sel) {
    form.hidden = true;
    empty.hidden = inspectorTarget?.kind === 'package';
    banner.hidden = true;
    return;
  }
  const item = sel.kind === 'element' ? findElement(sel.eaGuid) : findRelationship(sel.eaGuid);
  if (!item) {
    state.selection = null;
    form.hidden = true;
    empty.hidden = inspectorTarget?.kind === 'package';
    banner.hidden = true;
    return;
  }
  const readonly = item.provenance === 'canonical-projection';
  empty.hidden = true;
  form.hidden = false;
  banner.hidden = !readonly;
  el('prop-kind').value = sel.kind;
  el('prop-name').value = item.name || '';
  const types = sel.kind === 'element' ? state.schema.elementTypes : state.schema.relationshipTypes;
  populateSelect(el('prop-type'), types);
  if (item.type && ![...el('prop-type').options].some((option) => option.value === item.type)) {
    const option = document.createElement('option');
    option.value = item.type;
    option.textContent = item.type;
    el('prop-type').appendChild(option);
  }
  el('prop-type').value = item.type || '';

  const endpoints = el('prop-endpoints');
  const elementFields = el('prop-element-fields');
  if (sel.kind === 'element') {
    endpoints.hidden = true;
    elementFields.hidden = false;
    el('prop-alias').value = item.alias || '';
    el('prop-status').value = item.status || '';
  } else {
    endpoints.hidden = false;
    elementFields.hidden = true;
    const sourceGuid = item.source_id || (item.source && item.source.ea_guid);
    const targetGuid = item.target_id || (item.target && item.target.ea_guid);
    filterRelationshipTypes(el('prop-type'), sourceGuid, targetGuid, item.type);
    endpoints.textContent = `起点：${elementLabel(sourceGuid)} → 终点：${elementLabel(targetGuid)}`;
  }
  state.selectedTagMap = { ...(item.properties || {}) };
  el('prop-tags').value = formatTags(item.properties);

  const diagramEditable = Boolean(state.currentDiagram && state.currentDiagram.provenance !== 'canonical-projection');
  const member = diagramContains(sel.kind, item.ea_guid);
  el('btn-remove-from-view').textContent = sel.kind === 'relationship' ? '在当前图隐藏' : '从当前视图移除';
  el('btn-delete-prop').textContent = sel.kind === 'relationship' ? '从模型删除' : '删除';
  const membershipActions = el('membership-actions');
  membershipActions.hidden = readonly;
  el('btn-add-to-view').hidden = !diagramEditable || member;
  el('btn-remove-from-view').hidden = !diagramEditable || !member;
  el('btn-add-to-view').disabled = readonly || !diagramEditable || member;
  el('btn-remove-from-view').disabled = readonly || !diagramEditable || !member;

  for (const field of form.querySelectorAll('input, select, textarea, button')) {
    if (field.id === 'prop-kind') continue;
    field.disabled = readonly;
  }
  connectors.inspect();
  if (readonly) {
    el('prop-endpoints').textContent = sel.kind === 'relationship' ? el('prop-endpoints').textContent : '';
  }
}

function parseCellId(id) {
  const text = String(id || '');
  if (text.startsWith('n-')) return { kind: 'element', eaGuid: text.slice(2) };
  if (text.startsWith('e-')) return { kind: 'relationship', eaGuid: text.slice(2) };
  return null;
}

// Use rendered terminals only: hidden connectors must not introduce neighbors.
// Keep the original selection separate from the expanded set to stop after one hop.
function applyRelationshipFilter() {
  const graph = state.graph;
  if (!graph) return;
  const container = graph.container;
  const previous = container.querySelectorAll('.relationship-dimmed');
  for (const node of previous) node.classList.remove('relationship-dimmed');
  const model = graph.getDataModel(), view = graph.getView();
  const roots = new Set(), bright = new Set();
  if (el('diagram-filter').value === 'relationships') {
    for (const { kind, eaGuid } of state.multiSelection) {
      const cell = model.getCell(kind === 'element' ? vertexCellId(eaGuid) : edgeCellId(eaGuid));
      if (!cell) continue;
      bright.add(cell);
      if (kind === 'element') roots.add(cell);
    }
  }
  if (roots.size) {
    const { elements, links } = state.currentDiagram.geometry;
    const dim = cell => {
      if (!cell || bright.has(cell)) return;
      const rendered = view.getState(cell);
      rendered?.shape?.node?.classList.add('relationship-dimmed');
      rendered?.text?.node?.classList.add('relationship-dimmed');
    };
    for (const link of links) {
      const edge = model.getCell(edgeCellId(link.ea_guid));
      if (!edge) continue;
      const from = edge.getTerminal(true), to = edge.getTerminal(false);
      if (roots.has(from) || roots.has(to)) {
        bright.add(from);
        bright.add(to);
      } else dim(edge);
    }
    for (const item of elements) dim(model.getCell(vertexCellId(item.ea_guid)));
  }
  if (roots.size || previous.length) drawOverview();
}

function applySelectionMarkers() {
  applyRelationshipFilter();
  connectors.displayHandles();
  if (!state.graph) return;
  const container = el('graph-container');
  if (!container) return;
  for (const node of container.querySelectorAll('[data-modeler-selected="true"]')) node.removeAttribute('data-modeler-selected');
  let cells = [];
  try { cells = state.graph.getSelectionCells() || []; } catch { cells = []; }
  for (const cell of cells) {
    const parsed = parseCellId(cell && cell.getId && cell.getId());
    if (!parsed) continue;
    try {
      const cellState = state.graph.getView().getState(cell);
      const node = cellState && cellState.shape && cellState.shape.node;
      if (node) node.setAttribute('data-modeler-selected', 'true');
    } catch { /* marker is cosmetic */ }
  }
  updateQuickLink();
}

function selectObject(kind, eaGuid, options = {}) {
  inspectorTarget = null;
  state.selection = { kind, eaGuid };
  state.multiSelection = options.keepMulti ? state.multiSelection : [{ kind, eaGuid }];
  clearFieldErrors();
  renderProperties();
  updateTreeSelection();
  renderMembers();
  applySelectionMarkers();
  updateStatusBar();
  if (options.focus || options.selectCell) focusCanvasCell(kind, eaGuid, Boolean(options.focus));
}

function clearSelection() {
  inspectorTarget = null;
  state.selection = null;
  state.multiSelection = [];
  clearFieldErrors();
  renderProperties();
  updateTreeSelection();
  renderMembers();
  if (state.graph) {
    state.syncingSelection = true;
    try { state.graph.clearSelection(); } finally { state.syncingSelection = false; }
  }
  applySelectionMarkers();
  updateStatusBar();
}

function focusCanvasCell(kind, eaGuid, scroll = true) {
  if (!state.graph) return;
  const cellId = `${kind === 'element' ? 'n' : 'e'}-${eaGuid}`;
  const cell = state.graph.getDataModel().getCell(cellId);
  if (!cell) return;
  try { if (scroll) state.graph.scrollCellToVisible(cell, true); } catch { /* focus best-effort */ }
  state.syncingSelection = true;
  try { state.graph.setSelectionCell(cell); } finally { state.syncingSelection = false; }
  applySelectionMarkers();
}

function onGraphSelectionChange() {
  if (state.syncingSelection || !state.graph) return;
  inspectorTarget = null;
  const cells = state.graph.getSelectionCells() || [];
  const parsed = cells.map((cell) => parseCellId(cell && cell.getId && cell.getId())).filter(Boolean);
  if (!parsed.length) {
    state.selection = null;
    state.multiSelection = [];
    renderProperties();
    updateTreeSelection();
    renderMembers();
    applySelectionMarkers();
    updateStatusBar();
    return;
  }
  state.multiSelection = parsed;
  state.selection = parsed[0];
  clearFieldErrors();
  renderProperties();
  updateTreeSelection();
  renderMembers();
  applySelectionMarkers();
  updateStatusBar();
}

function normalizeRect(geometry) {
  if (!geometry) return null;
  const left = Number(geometry.left);
  const top = Number(geometry.top);
  const right = Number(geometry.right);
  const bottom = Number(geometry.bottom);
  if (![left, top, right, bottom].every(Number.isFinite)) return null;
  return { left, top, right, bottom };
}

function vertexCellId(guid) {
  return `n-${guid}`;
}

function edgeCellId(guid) {
  return `e-${guid}`;
}

function destroyGraph() {
  if (state.resizeHandler) {
    window.removeEventListener('resize', state.resizeHandler);
    state.resizeHandler = null;
  }
  if (state.graph) {
    try { state.graph.destroy(); } catch { /* ignore */ }
    state.graph = null;
  }
}

function vertexCaption(element, placed) {
  const caption = document.createElement('div');
  caption.className = 'node-caption';
  const type = document.createElement('small');
  type.textContent = element?.type || '';
  caption.classList.toggle('component', /component/i.test(type.textContent));
  const name = document.createElement('b');
  name.textContent = element?.name || placed.name || placed.ea_guid;
  caption.title = name.textContent;
  caption.append(type, name);
  const attrs = element?.attributes || [];
  if (attrs.length) {
    const line = document.createElement('small');
    line.className = 'attribute-line';
    line.textContent = attributeLabel(attrs[0]) + (attrs.length > 1 ? '  … (' + attrs.length + ')' : '');
    caption.title += '\n' + attrs.map(attributeLabel).join('\n');
    caption.append(line);
  }
  return caption;
}

// EA stores colors as a Windows COLORREF and font sizes in tenths of a point.
function appearanceOf(placed) {
  const values = {};
  for (const part of (placed?.objectStyle || '').split(';')) {
    const [name, value] = part.split('=');
    const key = ['BCol','LCol','BFol','fontsz'].find(k => k.toLowerCase() === name.toLowerCase());
    if (key && /^-?\d+$/.test(value)) values[key] = Number(value);
  }
  return values;
}

function colorHex(value, fallback) {
  if (!(value >= 0 && value <= 0xffffff)) return fallback;
  return '#' + [0,8,16].map(shift => ((value >> shift) & 255).toString(16).padStart(2,'0')).join('');
}

function brushTargets() {
  const diagram = state.currentDiagram;
  if (!diagram || diagram.provenance === 'canonical-projection' || state.connectMode || state.dragConnect) return [];
  const selected = new Set(state.multiSelection.filter(item => item.kind === 'element').map(item => item.eaGuid));
  return diagram.geometry.elements.filter(p => selected.has(p.ea_guid) &&
    findElement(p.ea_guid)?.provenance !== 'canonical-projection');
}

function updateBrush() {
  const button = el('appearance-brush');
  button.hidden = true;
  if (!state.graph) return;
  const wrap = el('canvas-wrap').getBoundingClientRect();
  for (const placed of brushTargets()) {
    const cell = state.graph.getDataModel().getCell(vertexCellId(placed.ea_guid));
    const node = cell && state.graph.getView().getState(cell)?.shape?.node;
    if (!node) continue;
    const rect = node.getBoundingClientRect();
    if (rect.right < wrap.left || rect.left > wrap.right || rect.bottom < wrap.top || rect.top > wrap.bottom) continue;
    const x = rect.right + 30 < wrap.right ? rect.right + 5 : rect.right - 26;
    const y = rect.top - 3;
    button.style.left = Math.max(0, Math.min(wrap.width-26, x-wrap.left)) + 'px';
    button.style.top = Math.max(0, Math.min(wrap.height-26, y-wrap.top)) + 'px';
    button.hidden = false;
    break;
  }
}

function showAppearance() {
  const targets = brushTargets();
  if (!targets.length || state.busy) return;
  const dialog = el('appearance-dialog');
  const diagramGuid = diagramLocator(state.currentDiagram);
  const defaults = { BCol:'#ffffff', LCol:'#222222', BFol:'#141414', fontsz:8 };
  const patch = {};
  const originals = targets.map(appearanceOf);
  el('appearance-title').textContent = '元素外观 · ' + targets.length + ' 个元素';
  for (const input of dialog.querySelectorAll('[data-key]')) {
    const key = input.dataset.key;
    const values = originals.map(s => key === 'fontsz' ? (s[key] > 0 ? s[key]/10 : defaults[key]) : colorHex(s[key], defaults[key]));
    const mixed = values.some(v => v !== values[0]);
    input.value = mixed && key === 'fontsz' ? '' : values[0];
    input.placeholder = mixed ? '多个值' : '';
    input.parentElement.classList.toggle('mixed', mixed);
    input.oninput = () => {
      input.parentElement.classList.remove('mixed');
      if (!input.value) { delete patch[key]; return; }
      patch[key] = key === 'fontsz' ? Math.round(input.valueAsNumber * 10) :
        parseInt(input.value.slice(1).match(/../g).reverse().join(''),16);
    };
  }
  function apply(changes) {
    dialog.close();
    if (diagramGuid !== diagramLocator(state.currentDiagram) || !Object.keys(changes).length) return;
    const forward = [], inverse = [];
    targets.forEach((p, i) => {
      const prior = {};
      for (const key of Object.keys(changes)) {
        if ((originals[i][key] ?? null) !== changes[key]) prior[key] = originals[i][key] ?? null;
      }
      if (!Object.keys(prior).length) return;
      const mutation = { type:'setElementAppearance', diagramGuid, guid:p.ea_guid };
      forward.push({ ...mutation, appearance:changes });
      inverse.push({ ...mutation, appearance:prior });
    });
    if (forward.length) runCommand({ label:'调整元素外观', forward, inverse, viewport: connectors.viewport() });
  }
  el('appearance-form').onsubmit = event => { event.preventDefault(); apply(patch); };
  el('appearance-reset').onclick = () => apply({ BCol:null, LCol:null, BFol:null, fontsz:null });
  el('appearance-cancel').onclick = () => dialog.close();
  dialog.onclick = event => { if (event.target === dialog) dialog.close(); };
  const pos = el('appearance-brush').getBoundingClientRect();
  dialog.showModal();
  dialog.style.left = Math.max(4, Math.min(pos.right + 4, innerWidth-dialog.offsetWidth-6)) + 'px';
  dialog.style.top = Math.max(4, Math.min(pos.top, innerHeight-dialog.offsetHeight-6)) + 'px';
}

function vertexStyle(element, placed) {
  const appearance = appearanceOf(placed);
  const canonical = Boolean(element && element.provenance === 'canonical-projection');
  return {
    rounded: /service|process|function/i.test(element?.type || '') ? 1 : 0,
    fontFamily: 'Segoe UI, Microsoft YaHei UI, sans-serif',
    fontStyle: 1,
    overflow: 'hidden',
    verticalAlign: 'top',
    spacingTop: 3,
    whiteSpace: 'wrap',
    fillColor: colorHex(appearance.BCol, canonical ? '#faf9ff' : '#ffffff'),
    strokeColor: colorHex(appearance.LCol, canonical ? '#695886' : '#222222'),
    dashed: canonical ? 1 : 0,
    fontColor: colorHex(appearance.BFol, '#141414'),
    fontSize: appearance.fontsz > 0 ? appearance.fontsz * 96 / 720 : 11,
    ...currentDrawingStyle().vertex,
    movable: 1,
    resizable: 0,
  };
}

const connectors = connectorTools({ state, el, diagramLocator, edgeCellId, vertexCellId, findRelationship,
  selectObject, runCommand, hideContextMenu, showContextMenu, toast });

function edgeStyle(rel, link) {
  const canonical = Boolean(rel && rel.provenance === 'canonical-projection');
  const type = rel?.type;
  const diamond = type === 'Aggregation' || type === 'Composition' || link.composition;
  const reverse = link.composition?.reverse;
  const triangle = type === 'Realization' || type === 'Specialization';
  const dashed = ['Access', 'Realization', 'Influence', 'Flow'].includes(type);
  return {
    movable: false, disconnectable: false, bendable: false, cloneable: false,
    rounded: connectors.modeOf(link) === 'orthogonal-rounded',
    curved: connectors.modeOf(link) === 'bezier',
    startArrow: diamond && !reverse ? 'diamond' : 'none',
    startFill: type === 'Composition' || link.composition ? 1 : 0,
    endArrow: reverse ? 'diamond' : diamond ? 'none' : triangle ? 'block' : 'open',
    endFill: reverse ? 1 : 0,
    strokeColor: canonical ? '#695886' : '#343434',
    fontColor: '#242424',
    labelBackgroundColor: '#ffffff',
    fontSize: 10,
    dashed: canonical || dashed ? 1 : 0,
    ...currentDrawingStyle().edge,
  };
}

// Paint enclosing elements first so a nested part remains selectable.
function diagramPaintOrder(diagram) {
  const parents = new Map();
  const elements = new Map(diagram.geometry.elements.map(p => [p.ea_guid, p]));
  for (const { composition } of diagram.geometry.links) {
    if (!composition?.nested) continue;
    if (!parents.has(composition.part)) parents.set(composition.part, []);
    parents.get(composition.part).push(composition.whole);
  }
  const ordered = new Set();
  function visit(placed) {
    if (!placed || ordered.has(placed)) return;
    for (const id of parents.get(placed.ea_guid) || []) visit(elements.get(id));
    ordered.add(placed);
  }
  for (const placed of elements.values()) visit(placed);
  return [...ordered];
}

function renderCanvas() {
  cancelCanvasGesture();
  el('resize-outline').hidden = true;
  el('connector-handles').replaceChildren();
  cancelConnector();
  destroyGraph();
  el('appearance-brush').hidden = true;
  const container = el('graph-container');
  container.innerHTML = '';
  const style=currentDrawingStyle();
  container.style.backgroundColor=style.paper || '';
  container.style.backgroundImage=style.grid===false?'none':'';
  el('btn-grid').disabled=style.grid===false;
  el('btn-grid').classList.toggle('active',state.gridVisible && style.grid!==false);
  const diagram = state.currentDiagram;
  if (!diagram) {
    drawOverview();
    el('canvas-hint').textContent = '请从左侧选择一个视图开始建模。';
    return;
  }
  const lib = window.MaxGraphLib;
  if (!lib) {
    container.textContent = 'MaxGraph 未加载（/vendor/maxgraph/ 资源缺失）';
    return;
  }
  const graph = new lib.Graph(container);
  state.graph = graph;
  graph.setCellsEditable(false);
  connectors.install(graph, diagram);
  installSketch(graph,style.sketch);
  const defaultLabel = graph.getLabel.bind(graph);
  graph.getLabel = cell => cell?.value instanceof HTMLElement ? cell.value : defaultLabel(cell);
  graph.setPanning(false);
  applyGraphInteractionOptions();
  try {
    lib.InternalEvent.addMouseWheelListener((evt, up) => {
      if (graph !== state.graph) return;
      if (up) zoomInCanvas();
      else zoomOutCanvas();
      lib.InternalEvent.consume(evt);
    }, container);
  } catch { /* zoom is optional */ }
  graph.getView().addListener(lib.InternalEvent.TRANSLATE, updateCanvasChrome);
  try { graph.addListener(lib.InternalEvent.PAN, () => updateCanvasChrome()); } catch { /* pan listener optional */ }
  graph.getSelectionModel().addListener(lib.InternalEvent.CHANGE, onGraphSelectionChange);
  graph.addListener(lib.InternalEvent.MOVE_CELLS, (_, move) => {
    handleCellsMoved(move).catch(error => feedback(error.message, 'error'));
  });
  if (typeof graph.setCellsMovable === 'function') graph.setCellsMovable(!state.connectMode);

  state.diagramRects = new Map();
  state.lastPositions = new Map();
  const dataModel = graph.getDataModel();
  graph.batchUpdate(() => {
    const parent = graph.getDefaultParent();
    state.paintOrder = diagramPaintOrder(diagram);
    for (const placed of state.paintOrder) {
      const element = findElement(placed.ea_guid);
      const rect = normalizeRect(placed.geometry) || { left: 40, top: 140, right: 220, bottom: 60 };
      state.diagramRects.set(placed.ea_guid, rect);
      state.lastPositions.set(placed.ea_guid, { ...rect });
      graph.insertVertex({
        parent,
        id: vertexCellId(placed.ea_guid),
        value: vertexCaption(element, placed),
        x: rect.left,
        y: -rect.top,
        width: Math.max(20, rect.right - rect.left),
        height: Math.max(20, rect.top - rect.bottom),
        style: vertexStyle(element, placed),
      });
    }
    for (const link of diagram.geometry.links) {
      if (!isVisibleLink(link)) continue;
      const rel = findRelationship(link.ea_guid);
      if (!rel) continue;
      const sourceGuid = rel.source_id || (rel.source && rel.source.ea_guid);
      const targetGuid = rel.target_id || (rel.target && rel.target.ea_guid);
      const source = dataModel.getCell(vertexCellId(sourceGuid));
      const target = dataModel.getCell(vertexCellId(targetGuid));
      if (!source || !target) continue;
      graph.insertEdge({
        parent,
        id: edgeCellId(link.ea_guid),
        value: rel.name || rel.type || '',
        source,
        target,
        style: edgeStyle(rel, link),
      });
    }
  });

  try {
    const view = graph.getView();
    for (const placed of diagram.geometry.elements) {
      const cell = dataModel.getCell(vertexCellId(placed.ea_guid));
      const cellState = cell && view.getState(cell);
      const node = cellState && cellState.shape && cellState.shape.node;
      if (node) {
        node.setAttribute('data-modeler-guid', placed.ea_guid);
        node.setAttribute('data-modeler-kind', 'element');
      }
    }
    for (const link of diagram.geometry.links) {
      const cell = dataModel.getCell(edgeCellId(link.ea_guid));
      const cellState = cell && view.getState(cell);
      const node = cellState && cellState.shape && cellState.shape.node;
      if (node) {
        node.setAttribute('data-modeler-guid', link.ea_guid);
        node.setAttribute('data-modeler-kind', 'relationship');
      }
    }
  } catch { /* markers are for diagnostics/tests */ }

  state.resizeHandler = () => {
    try { graph.sizeDidChange(); } catch { /* ignore */ }
    updateCanvasChrome();
  };
  window.addEventListener('resize', state.resizeHandler);

  if (state.needFit) {
    state.needFit = false;
    fitCanvas();
    // Preserve a readable opening scale for large drawings. Explicit Fit still shows the entire sheet.
    const view = graph.getView();
    if (view.scale < 0.75 && container.clientWidth >= 600) {
      const bounds = graph.getGraphBounds();
      const cx = (bounds.x + bounds.width / 2) / view.scale - view.translate.x;
      const cy = (bounds.y + bounds.height / 2) / view.scale - view.translate.y;
      const scale = 0.75;
      view.scaleAndTranslate(scale, container.clientWidth / (2 * scale) - cx, container.clientHeight / (2 * scale) - cy);
    }
  }
  if (state.multiSelection.length > 1) {
    const cells = state.multiSelection
      .map((entry) => dataModel.getCell(`${entry.kind === 'element' ? 'n' : 'e'}-${entry.eaGuid}`))
      .filter(Boolean);
    if (cells.length) {
      state.syncingSelection = true;
      try { graph.setSelectionCells(cells); } finally { state.syncingSelection = false; }
    }
  } else if (state.selection && diagramContains(state.selection.kind, state.selection.eaGuid)) {
    focusCanvasCell(state.selection.kind, state.selection.eaGuid);
  }
  applySelectionMarkers();
  updateZoomStatus();
  updateStatusBar();
}

function fitCanvas() {
  if (!state.graph) return;
  // A blank diagram has no bounds to fit. Start with usable drafting units.
  if (!state.currentDiagram?.geometry.elements.length) {
    state.graph.getView().scaleAndTranslate(1, 0, 0);
    updateZoomStatus();
    return;
  }
  try {
    const plugin = typeof state.graph.getPlugin === 'function' ? state.graph.getPlugin('fit') : null;
    if (plugin && typeof plugin.fitCenter === 'function') {
      plugin.fitCenter({ margin: 40 });
      updateZoomStatus();
      return;
    }
    if (plugin && typeof plugin.fit === 'function') {
      plugin.fit({ border: 30 });
    }
  } catch { /* fit is optional */ }
  updateZoomStatus();
}

async function handleCellsMoved(move) {
  if (state.suppressMove || !state.currentDiagram || !state.graph) return;
  const diagram = state.currentDiagram;
  const dataModel = state.graph.getDataModel();
  // A single-node drop onto a different element is a link gesture. Restore
  // the pre-drag geometry in the same graph transaction before any QEA write.
  const moved = move.getProperty('cells') || [];
  const pointer = move.getProperty('event');
  if (pointer && moved.length === 1 && !move.getProperty('clone') && !pointer.altKey) {
    const cell = moved[0];
    const source = parseCellId(cell.getId());
    const previous = source && state.lastPositions.get(source.eaGuid);
    const target = previous && vertexGuidAtPoint(pointer.clientX, pointer.clientY, source.eaGuid);
    const placingPart = target && diagram.geometry.links.some(({ composition }) =>
      composition?.whole === target && composition.part === source.eaGuid);
    if (target && source.kind === 'element' && !placingPart) {
      const geometry = cell.getGeometry().clone();
      geometry.x = previous.left;
      geometry.y = -previous.top;
      dataModel.setGeometry(cell, geometry);
      if (diagram.provenance !== 'canonical-projection' && findElement(source.eaGuid)?.provenance !== 'canonical-projection') {
        chooseRelationship(source.eaGuid, target, pointer.clientX, pointer.clientY, '');
      }
      return;
    }
  }
  await saveElementBounds();
}

async function saveElementBounds(resizedGuid) {
  const diagram = state.currentDiagram;
  const locator = diagramLocator(diagram);
  const dataModel = state.graph.getDataModel();
  const forward = [];
  const inverse = [];
  for (const placed of diagram.geometry.elements) {
    if (resizedGuid && placed.ea_guid !== resizedGuid) continue;
    const cell = dataModel.getCell(vertexCellId(placed.ea_guid));
    if (!cell) continue;
    const geometry = cell.getGeometry();
    if (!geometry) continue;
    const previous = state.lastPositions.get(placed.ea_guid);
    if (!previous) continue;
    const width = Math.max(20, Math.round(geometry.width));
    const height = Math.max(20, Math.round(geometry.height));
    let left = Math.round(geometry.x);
    let top = Math.round(-geometry.y);
    if (left === previous.left && top === previous.top && width === previous.right - previous.left &&
        height === previous.top - previous.bottom) continue;
    if (!resizedGuid && state.snapToGrid) {
      left = Math.round(left / 20) * 20;
      top = Math.round(top / 20) * 20;
    }
    const next = {
      left,
      top,
      right: left + width,
      bottom: top - height,
    };
    if (next.left === previous.left && next.top === previous.top && next.right === previous.right && next.bottom === previous.bottom) continue;
    if (left !== Math.round(geometry.x) || top !== Math.round(-geometry.y)) {
      state.suppressMove = true;
      try {
        geometry.x = left;
        geometry.y = -top;
        if (state.graph && state.graph.getView) state.graph.getView().validate();
      } catch { /* snap display is best-effort */ } finally { state.suppressMove = false; }
    }
    state.lastPositions.set(placed.ea_guid, next);
    state.diagramRects.set(placed.ea_guid, next);
    forward.push({ type: 'setElementGeometry', diagramGuid: locator, guid: placed.ea_guid, geometry: next });
    inverse.push({ type: 'setElementGeometry', diagramGuid: locator, guid: placed.ea_guid, geometry: previous });
  }
  if (!forward.length) return;
  const movedIds = new Set(forward.map(m => m.guid));
  for (const link of diagram.geometry.links.filter(isVisibleLink)) {
    const rel = findRelationship(link.ea_guid);
    if (!movedIds.has(rel?.source_id) && !movedIds.has(rel?.target_id)) continue;
    if (diagram.provenance === 'canonical-projection' || rel?.provenance === 'canonical-projection') continue;
    const stripEndpoints = connectors.legacyMove(link);
    if (stripEndpoints) forward.push(stripEndpoints);
    if (stripEndpoints || link.mode === 2) inverse.push(connectors.snapshot(link));
  }
  await runCommand({ label: resizedGuid ? '调整元素大小' : '移动元素', forward, inverse, viewport: connectors.viewport() });
}

function relationshipsForElement(guid) {
  return state.model.relationships.filter((rel) => rel.source_id === guid || rel.target_id === guid);
}

function diagramLinksForRelationship(guid) {
  const links = [];
  for (const diagram of state.model.diagrams) {
    for (const link of (diagram.geometry && diagram.geometry.links) || []) {
      if (link.ea_guid === guid && !link.implicit) {
        links.push({ hidden: link.hidden, diagramGuid: diagramLocator(diagram), path: link.path, geometry: link.geometry, style: link.style });
      }
    }
  }
  return links;
}

function relationshipRestoreMutations(rel, links) {
  const sourceGuid = rel.source_id || (rel.source && rel.source.ea_guid);
  const targetGuid = rel.target_id || (rel.target && rel.target.ea_guid);
  const base = {
    ea_guid: rel.ea_guid,
    name: rel.name || rel.type,
    type: rel.type,
    description: rel.description || rel.statement || '',
    properties: rel.properties || {},
    sourceGuid,
    targetGuid,
  };
  const list = (links || []).filter(Boolean);
  const mutations = [];
  if (list.length) {
    const first = list[0];
    const mutation = { type: 'addRelationship', diagramGuid: first.diagramGuid, relationship: base };
    mutation.hidden = first.hidden;
    mutation.style = first.style || '';
    if (first.path !== undefined && first.path !== null) mutation.path = first.path;
    if (first.geometry !== undefined && first.geometry !== null) mutation.geometry = first.geometry;
    mutations.push(mutation);
    for (const link of list.slice(1)) {
      const extra = { type: 'addExistingRelationshipToDiagram', diagramGuid: link.diagramGuid, guid: rel.ea_guid };
      extra.hidden = link.hidden;
      extra.style = link.style || '';
      if (link.path !== undefined && link.path !== null) extra.path = link.path;
      if (link.geometry !== undefined && link.geometry !== null) extra.geometry = link.geometry;
      mutations.push(extra);
    }
  } else {
    mutations.push({ type: 'addRelationship', relationship: base });
  }
  return mutations;
}

function elementRestoreMutations(element, memberships, relationships) {
  const base = {
    ea_guid: element.ea_guid,
    name: element.name,
    type: element.type,
    description: element.description || '',
    status: element.status || 'Proposed',
    alias: element.alias || '',
    properties: element.properties || {},
    packageGuid: element.packageGuid || rootPackageGuid(),
  };
  const mutations = [];
  const list = (memberships || []).filter((entry) => entry && entry.geometry);
  if (list.length) {
    mutations.push({ type: 'addElement', packageGuid: base.packageGuid, diagramGuid: list[0].diagramGuid, geometry: list[0].geometry, objectStyle: list[0].objectStyle, element: base });
    for (const membership of list.slice(1)) {
      mutations.push({ type: 'addExistingElementToDiagram', diagramGuid: membership.diagramGuid, guid: element.ea_guid, geometry: membership.geometry, objectStyle: membership.objectStyle });
    }
  } else {
    mutations.push({ type: 'addElement', packageGuid: base.packageGuid, element: base });
  }
  for (const testCase of element.testCases || []) {
    mutations.push({type:'addTestCase',guid:element.ea_guid,testCase});
  }
  for (const attribute of element.attributes || []) {
    mutations.push({ type: 'addAttribute', guid: element.ea_guid, attribute });
  }
  for (const rel of relationships || []) {
    mutations.push(...relationshipRestoreMutations(rel, diagramLinksForRelationship(rel.ea_guid)));
  }
  return mutations;
}

function buildDeleteElementCommand(guid) {
  const element = findElement(guid);
  const memberships = [];
  for (const diagram of state.model.diagrams) {
    const placed = (diagram.geometry.elements || []).find((entry) => entry.ea_guid === guid);
    if (placed && placed.geometry) memberships.push({ diagramGuid: diagramLocator(diagram), geometry: placed.geometry, objectStyle: placed.objectStyle });
  }
  const relationships = relationshipsForElement(guid);
  return {
    label: `删除元素 ${element.name || guid}`,
    forward: [{ type: 'removeElement', guid }],
    inverse: elementRestoreMutations(element, memberships, relationships),
  };
}

function buildDeleteRelationshipCommand(guid) {
  const rel = findRelationship(guid);
  return {
    label: `删除关系 ${(rel && (rel.name || rel.type)) || guid}`,
    forward: [{ type: 'removeRelationship', guid }],
    inverse: relationshipRestoreMutations(rel, diagramLinksForRelationship(guid)),
  };
}

function buildDeleteDiagramCommand(diagram) {
  const locator = diagramLocator(diagram);
  const inverse = [{
    type: 'addDiagram',
    packageGuid: diagram.packageGuid || rootPackageGuid(),
    diagram: {
      ea_guid: locator,
      parentElementGuid: diagram.parentElementGuid,
      drawingStyle: diagram.drawingStyle,
      name: diagram.name || diagram.view_name || 'View',
      type: diagram.type || 'Logical',
      description: diagram.description || '',
      stereotype: diagram.stereotype || undefined,
    },
  }];
  for (const placed of diagram.geometry.elements || []) {
    if (!placed.geometry) continue;
    inverse.push({ type: 'addExistingElementToDiagram', diagramGuid: locator, guid: placed.ea_guid, geometry: placed.geometry, objectStyle: placed.objectStyle });
  }
  for (const link of diagram.geometry.links || []) {
    if (link.implicit) continue;
    const entry = { type: 'addExistingRelationshipToDiagram', diagramGuid: locator, guid: link.ea_guid, hidden:link.hidden };
    Object.assign(entry, { path: link.path || '', style: link.style || '' });
    if (link.geometry) entry.geometry = link.geometry;
    inverse.push(entry);
  }
  return { label: `删除视图 ${diagram.name || locator}`, forward: [{ type: 'removeDiagram', guid: locator }], inverse };
}

function markSaved() {
  state.dirty = false;
  state.lastSavedAt = new Date().toLocaleTimeString('zh-CN', { hour12: false });
  setSaveState(noteDrafts.size ? 'dirty' : 'saved');
}

async function runCommand(command) {
  if (state.busy) {
    feedback('上一个操作仍在处理中，请稍候', 'error');
    return null;
  }
  state.busy = true;
  setSaveState('saving');
  updateHistoryButtons();
  try {
    feedback('');
    clearFieldErrors();
    const result = await postMutations(command.forward);
    if (command.noteKey && noteDrafts.get(command.noteKey) === command.forward[0].patch.description) noteDrafts.delete(command.noteKey);
    state.history.undo.push(command);
    state.history.redo.length = 0;
    await refresh({ showLoading: false, viewport: command.viewport });
    markSaved();
    feedback(`完成：${command.label}`, 'ok');
    return result;
  } catch (error) {
    setSaveState('error');
    if (command.fieldId) fieldError(`操作失败：${error.message}`, command.fieldId);
    else feedback(`操作失败：${error.message}`, 'error');
    if (!error.message.includes('模型已变化')) try { await refresh({ showLoading: false }); } catch { /* ignore refresh failure */ }
    return null;
  } finally {
    state.busy = false;
    updateHistoryButtons();
    updateStatusBar();
  }
}

async function undo() {
  if (state.busy) return;
  const command = state.history.undo.pop();
  if (!command) return;
  state.busy = true;
  setSaveState('saving');
  updateHistoryButtons();
  try {
    feedback('');
    clearFieldErrors();
    await postMutations(command.inverse);
    state.history.redo.push(command);
    await refresh({ showLoading: false, viewport: command.viewport });
    markSaved();
    feedback(`已撤销：${command.label}`, 'ok');
  } catch (error) {
    state.history.undo.push(command);
    setSaveState('error');
    feedback(`撤销失败：${error.message}`, 'error');
    try { await refresh({ showLoading: false }); } catch { /* ignore */ }
  } finally {
    state.busy = false;
    updateHistoryButtons();
    updateStatusBar();
  }
}

async function redo() {
  if (state.busy) return;
  const command = state.history.redo.pop();
  if (!command) return;
  state.busy = true;
  setSaveState('saving');
  updateHistoryButtons();
  try {
    feedback('');
    clearFieldErrors();
    await postMutations(command.forward);
    state.history.undo.push(command);
    await refresh({ showLoading: false, viewport: command.viewport });
    markSaved();
    feedback(`已重做：${command.label}`, 'ok');
  } catch (error) {
    state.history.redo.push(command);
    setSaveState('error');
    feedback(`重做失败：${error.message}`, 'error');
    try { await refresh({ showLoading: false }); } catch { /* ignore */ }
  } finally {
    state.busy = false;
    updateHistoryButtons();
    updateStatusBar();
  }
}

function updateHistoryButtons() {
  if (state.model) showNotesState(notesOwner());
  el('btn-undo').disabled = state.history.undo.length === 0 || state.busy;
  el('btn-redo').disabled = state.history.redo.length === 0 || state.busy;
  el('btn-undo').title = state.history.undo.length ? `撤销：${state.history.undo[state.history.undo.length - 1].label}` : '撤销 (Ctrl+Z)';
  el('btn-redo').title = state.history.redo.length ? `重做：${state.history.redo[state.history.redo.length - 1].label}` : '重做 (Ctrl+Y)';
}

function nextGeometry() {
  const rects = ((state.currentDiagram && state.currentDiagram.geometry.elements) || [])
    .map((entry) => normalizeRect(entry.geometry))
    .filter(Boolean);
  const width = 180;
  const height = 80;
  const gap = 40;
  if (!rects.length) return { left: 60, top: -60, right: 60 + width, bottom: -60 - height };
  const maxRight = Math.max(...rects.map((rect) => rect.right));
  const referenceTop = rects[0].top;
  const left = maxRight + gap;
  return { left, top: referenceTop, right: left + width, bottom: referenceTop - height };
}

async function createElement(name, type, description, placement = null) {
  if (!state.currentDiagram) {
    feedback('请先选择一个视图', 'error');
    return false;
  }
  const guid = newEaGuid();
  const view = placement && state.graph.getView();
  const viewport = view && { scale: view.scale, x: view.translate.x, y: view.translate.y, diagram: diagramLocator(state.currentDiagram) };
  const geometry = placement || nextGeometry();
  const element = { ea_guid: guid, name, type, description, properties: {} };
  state.pendingSelection = { kind: 'element', eaGuid: guid };
  state.needFit = !placement;
  const result = await runCommand({
    label: `创建元素 ${name}`,
    viewport,
    fieldId: 'new-el-name',
    forward: [{ type: 'addElement', packageGuid: state.currentDiagram.packageGuid || rootPackageGuid(), diagramGuid: diagramLocator(state.currentDiagram), geometry, element }],
    inverse: [{ type: 'removeElement', guid }],
  });
  state.pendingSelection = null;
  return Boolean(result);
}

async function createRelationship(sourceGuid, targetGuid, type, name) {
  if (!state.currentDiagram) {
    feedback('请先选择一个视图', 'error');
    return false;
  }
  if (!sourceGuid || !targetGuid) {
    feedback('请选择关系的起点和终点', 'error');
    return false;
  }
  if (sourceGuid === targetGuid) {
    feedback('关系的起点和终点不能相同', 'error');
    return false;
  }
  const guid = newEaGuid();
  const relationship = {
    ea_guid: guid,
    name: name || type,
    type,
    description: '',
    properties: {},
    sourceGuid,
    targetGuid,
  };
  const mutation = { type: 'addRelationship', diagramGuid: diagramLocator(state.currentDiagram), relationship, defaultStyle: el('default-connector-style').value };
  const view = state.graph?.getView();
  state.pendingSelection = { kind: 'relationship', eaGuid: guid };
  const result = await runCommand({
    label: `创建关系 ${relationship.name}`,
    viewport: view && { scale: view.scale, x: view.translate.x, y: view.translate.y, diagram: mutation.diagramGuid },
    fieldId: 'new-rel-name',
    forward: [mutation],
    inverse: [{ type: 'removeRelationship', guid }],
  });
  state.pendingSelection = null;
  return Boolean(result);
}

async function removeElementFromView(guid) {
  if (!state.currentDiagram) return;
  const diagram = state.currentDiagram;
  const locator = diagramLocator(diagram);
  const placed = (diagram.geometry.elements || []).find((entry) => entry.ea_guid === guid);
  if (!placed) return;
  const inverse = [{ type: 'addExistingElementToDiagram', diagramGuid: locator, guid, geometry: placed.geometry, objectStyle: placed.objectStyle }];
  for (const link of diagram.geometry.links || []) {
    const rel = findRelationship(link.ea_guid);
    if (!rel) continue;
    const sourceGuid = rel.source_id || (rel.source && rel.source.ea_guid);
    const targetGuid = rel.target_id || (rel.target && rel.target.ea_guid);
    if (sourceGuid !== guid && targetGuid !== guid) continue;
    if (link.implicit) continue;
    const entry = { type: 'addExistingRelationshipToDiagram', diagramGuid: locator, guid: link.ea_guid, hidden:link.hidden };
    Object.assign(entry, { path: link.path || '', style: link.style || '' });
    if (link.geometry) entry.geometry = link.geometry;
    inverse.push(entry);
  }
  await runCommand({
    label: `从视图移除元素 ${elementLabel(guid)}`,
    forward: [{ type: 'removeExistingElementFromDiagram', diagramGuid: locator, guid }],
    inverse,
  });
}

async function removeRelationshipFromView(guid) {
  if (!state.currentDiagram) return;
  const diagram = state.currentDiagram;
  const locator = diagramLocator(diagram);
  const link = (diagram.geometry.links || []).find((entry) => entry.ea_guid === guid);
  if (!link || link.hidden) return;
  const inverse = { type: 'addExistingRelationshipToDiagram', diagramGuid: locator, guid };
  await runCommand({
    label: '在当前图隐藏关系',
    forward: [{ type: 'removeExistingRelationshipFromDiagram', diagramGuid: locator, guid }],
    inverse: [inverse],
  });
}

function savePropertyForm(event) {
  event.preventDefault();
  const sel = state.selection;
  if (!sel) return;
  const item = sel.kind === 'element' ? findElement(sel.eaGuid) : findRelationship(sel.eaGuid);
  if (!item || item.provenance === 'canonical-projection') {
    feedback('canonical 投影对象只读', 'error');
    return;
  }
  let patch;
  let inversePatch;
  let name = '';
  try {
    patch = {};
    inversePatch = {};
    name = el('prop-name').value.trim();
    if (!name) {
      const error = new Error('名称不能为空');
      error.fieldId = 'prop-name';
      throw error;
    }
    if (name !== (item.name || '')) {
      patch.name = name;
      inversePatch.name = item.name || '';
    }
    const type = el('prop-type').value;
    if (type && type !== (item.type || '')) {
      patch.type = type;
      inversePatch.type = item.type || '';
    }
    const description = noteDrafts.get(noteKey(sel.kind, sel.eaGuid, null)) ?? (item.description || item.statement || '');
    const previousDescription = item.description || item.statement || '';
    if (description !== previousDescription) {
      patch.description = description;
      inversePatch.description = previousDescription;
    }
    if (sel.kind === 'element') {
      const alias = el('prop-alias').value;
      if (alias !== (item.alias || '')) {
        patch.alias = alias;
        inversePatch.alias = item.alias || '';
      }
      const status = el('prop-status').value;
      if (status !== (item.status || '')) {
        patch.status = status;
        inversePatch.status = item.status || '';
      }
    }
    let nextTags;
    try {
      nextTags = parseTags(el('prop-tags').value);
    } catch (error) {
      error.fieldId = 'prop-tags';
      throw error;
    }
    const tagPatch = {};
    const inverseTags = {};
    for (const [key, value] of Object.entries(nextTags)) {
      if ((state.selectedTagMap[key] ?? null) !== value) {
        tagPatch[key] = value;
        inverseTags[key] = state.selectedTagMap[key] ?? '';
      }
    }
    for (const key of Object.keys(state.selectedTagMap)) {
      if (!(key in nextTags)) {
        tagPatch[key] = '';
        inverseTags[key] = state.selectedTagMap[key];
      }
    }
    if (Object.keys(tagPatch).length) {
      patch.properties = tagPatch;
      inversePatch.properties = inverseTags;
    }
  } catch (error) {
    fieldError(error.message, error.fieldId || 'prop-name');
    return;
  }
  if (!Object.keys(patch).length) {
    feedback('没有需要保存的修改');
    return;
  }
  const mutationType = sel.kind === 'element' ? 'updateElement' : 'updateRelationship';
  runCommand({
    label: `${sel.kind === 'element' ? '更新元素' : '更新关系'} ${name}`,
    fieldId: 'prop-name', noteKey: noteKey(sel.kind, sel.eaGuid, null),
    forward: [{ type: mutationType, guid: sel.eaGuid, patch }],
    inverse: [{ type: mutationType, guid: sel.eaGuid, patch: inversePatch }],
  });
}

function deleteSelected() {
  if (inspectorTarget?.kind === 'attribute') return toast('当前选中的是属性，未删除所属元素', 'info');
  const sel = state.selection;
  if (!sel) return;
  const item = sel.kind === 'element' ? findElement(sel.eaGuid) : findRelationship(sel.eaGuid);
  if (!item) return;
  if (item.provenance === 'canonical-projection') {
    feedback('canonical 投影对象只读，不能删除', 'error');
    return;
  }
  const label = item.name || item.ea_guid;
  const message = sel.kind === 'element'
    ? `确定删除元素“${label}”及其所有关系与视图成员吗？（可撤销）`
    : `确定从模型中删除关系“${label}”吗？所有图中的这条关系都会删除。（可撤销）`;
  if (typeof window.confirm === 'function' && !window.confirm(message)) return;
  const command = sel.kind === 'element' ? buildDeleteElementCommand(sel.eaGuid) : buildDeleteRelationshipCommand(sel.eaGuid);
  state.selection = null;
  runCommand(command);
}

function placeExistingElement(guid, geometry) {
  if (diagramContains('element', guid)) return;
  const locator = diagramLocator(state.currentDiagram);
  state.pendingSelection = { kind: 'element', eaGuid: guid };
  return runCommand({
    label: `添加元素到视图 ${elementLabel(guid)}`,
    forward: [{ type: 'addExistingElementToDiagram', diagramGuid: locator, guid, geometry }],
    inverse: [{ type: 'removeExistingElementFromDiagram', diagramGuid: locator, guid }],
  }).then(() => { state.pendingSelection = null; });
}

function addSelectedToView() {
  const sel = state.selection;
  if (!sel || !state.currentDiagram) return;
  const item = sel.kind === 'element' ? findElement(sel.eaGuid) : findRelationship(sel.eaGuid);
  if (!item) return;
  if (item.provenance === 'canonical-projection') {
    feedback('canonical 投影对象只读', 'error');
    return;
  }
  const locator = diagramLocator(state.currentDiagram);
  if (sel.kind === 'element') {
    placeExistingElement(sel.eaGuid, nextGeometry());
  } else {
    runCommand({
      label: `添加关系到视图 ${item.name || item.type}`,
      forward: [{ type: 'addExistingRelationshipToDiagram', diagramGuid: locator, guid: sel.eaGuid }],
      inverse: [{ type: 'removeExistingRelationshipFromDiagram', diagramGuid: locator, guid: sel.eaGuid }],
    });
  }
}

function vertexGuidAtPoint(clientX, clientY, excludeGuid) {
  if (!state.graph || !state.currentDiagram) return null;
  const view = state.graph.getView();
  for (const placed of [...state.paintOrder].reverse()) {
    if (placed.ea_guid === excludeGuid) continue;
    const cell = state.graph.getDataModel().getCell(vertexCellId(placed.ea_guid));
    if (!cell) continue;
    const cellState = view.getState(cell);
    const node = cellState && cellState.shape && cellState.shape.node;
    if (!node) continue;
    const box = node.getBoundingClientRect();
    if (clientX >= box.left && clientX <= box.right && clientY >= box.top && clientY <= box.bottom) {
      return placed.ea_guid;
    }
  }
  return null;
}

function overlayPoint(clientX, clientY) {
  const wrap = el('canvas-wrap').getBoundingClientRect();
  return { x: clientX - wrap.left, y: clientY - wrap.top };
}

function setConnectSourceMarker(guid) {
  const container = el('graph-container');
  if (!container) return;
  for (const node of container.querySelectorAll('[data-modeler-connect-source="true"]')) node.removeAttribute('data-modeler-connect-source');
  if (!guid) return;
  const node = container.querySelector(`[data-modeler-guid="${guid}"]`);
  if (node) node.setAttribute('data-modeler-connect-source', 'true');
}

function updateConnectTargetHighlight(targetGuid) {
  const ring = el('connect-target-ring');
  if (!ring) return;
  state.targetHighlightGuid = targetGuid || null;
  if (!targetGuid || !state.graph || !state.currentDiagram) {
    ring.style.display = 'none';
    return;
  }
  const node = el('graph-container').querySelector(`[data-modeler-guid="${targetGuid}"]`);
  if (!node) {
    ring.style.display = 'none';
    return;
  }
  const nodeBox = node.getBoundingClientRect();
  const wrapBox = el('canvas-wrap').getBoundingClientRect();
  ring.style.display = 'block';
  ring.style.left = `${nodeBox.left - wrapBox.left - 4}px`;
  ring.style.top = `${nodeBox.top - wrapBox.top - 4}px`;
  ring.style.width = `${nodeBox.width + 8}px`;
  ring.style.height = `${nodeBox.height + 8}px`;
}

function updateConnectOverlay(clientX, clientY) {
  const overlay = el('connect-overlay');
  const line = overlay.querySelector('line');
  const circle = overlay.querySelector('circle');
  if (!state.dragConnect) {
    overlay.style.display = 'none';
    updateConnectTargetHighlight(null);
    return;
  }
  const start = overlayPoint(state.dragConnect.startX, state.dragConnect.startY);
  const end = overlayPoint(clientX, clientY);
  overlay.style.display = 'block';
  line.setAttribute('x1', String(start.x));
  line.setAttribute('y1', String(start.y));
  line.setAttribute('x2', String(end.x));
  line.setAttribute('y2', String(end.y));
  if (circle) {
    circle.setAttribute('cx', String(start.x));
    circle.setAttribute('cy', String(start.y));
  }
  const targetGuid = vertexGuidAtPoint(clientX, clientY);
  updateConnectTargetHighlight(targetGuid && targetGuid !== state.dragConnect.sourceGuid ? targetGuid : null);
}

function updateQuickLink() {
  updateResizeOutline();
  updateBrush();
  const arrow = el('quick-link');
  arrow.hidden = true;
  if (!state.graph || state.connectMode || state.dragConnect || state.multiSelection.length > 1 ||
      state.selection?.kind !== 'element' || state.currentDiagram?.provenance === 'canonical-projection' ||
      findElement(state.selection.eaGuid)?.provenance === 'canonical-projection') return;
  const cell = state.graph.getDataModel().getCell(vertexCellId(state.selection.eaGuid));
  const node = cell && state.graph.getView().getState(cell)?.shape?.node;
  if (!node) return;
  const rect = node.getBoundingClientRect();
  const wrap = el('canvas-wrap').getBoundingClientRect();
  if (rect.right < wrap.left || rect.left > wrap.right || rect.bottom < wrap.top || rect.top > wrap.bottom) return;
  const left = rect.right + 28 < wrap.right ? rect.right + 5 : rect.left - 27;
  arrow.style.left = Math.max(0, left - wrap.left) + 'px';
  arrow.style.top = Math.max(0, Math.min(rect.top - wrap.top + 22, wrap.height - 28)) + 'px';
  arrow.hidden = false;
}

function cancelConnector() {
  state.dragConnect = null;
  const menu = el('relationship-menu');
  menu.hidden = true;
  menu.replaceChildren();
  setConnectSourceMarker(null);
  updateConnectOverlay(0, 0);
  updateQuickLink();
  updateStatusBar();
}

async function chooseRelationship(sourceGuid, targetGuid, x, y, preset) {
  const source = findElement(sourceGuid);
  const target = findElement(targetGuid);
  const menu = el('relationship-menu');
  const heading = document.createElement('div');
  heading.className = 'relation-heading';
  heading.textContent = source.name + ' → ' + target.name;
  heading.title = heading.textContent;
  menu.replaceChildren(heading);
  menu.hidden = false;
  const position = () => {
    menu.style.left = Math.max(3, Math.min(x + 4, window.innerWidth - menu.offsetWidth - 5)) + 'px';
    menu.style.top = Math.max(3, Math.min(y + 3, window.innerHeight - menu.offsetHeight - 5)) + 'px';
  };
  position();
  try {
    const params = new URLSearchParams({ source: source.type, target: target.type });
    const { types } = await api('/api/modeler/relationship-options?' + params);
    // Ignore replies after dismissal, diagram changes or a newer drag.
    if (!heading.isConnected) return;
    const accept = type => {
      if (!heading.isConnected) return;
      cancelConnector();
      createRelationship(sourceGuid, targetGuid, type, type);
    };
    const preferred = preset && types.includes(preset);
    if (!types.length) heading.textContent = '这两个元素之间没有可用关系';
    else if (preset && !preferred) heading.textContent = (relationLabels.get(preset) || preset) + ' 不适用，请选择其他关系';
    for (const type of types) {
      const button = relationshipButton(type, true);
      button.classList.toggle('preferred', type === preset);
      button.onclick = () => accept(type);
      menu.append(button);
    }
    position();
    (menu.querySelector('.preferred') || menu.querySelector('button'))?.focus({ preventScroll: true });
  } catch (error) {
    if (heading.isConnected) heading.textContent = '读取关系失败：' + error.message;
  }
}

function onConnectPointerDown(event) {
  const quick = event.currentTarget === el('quick-link');
  if ((!quick && !state.connectMode) || event.button !== 0 || !state.graph || state.busy ||
      state.currentDiagram?.provenance === 'canonical-projection') return;
  const guid = quick ? state.selection?.eaGuid : vertexGuidAtPoint(event.clientX, event.clientY);
  if (!guid) return;
  const element = findElement(guid);
  if (element && element.provenance === 'canonical-projection') {
    feedback('canonical 投影对象只读，不能作为连线起点', 'error');
    return;
  }
  event.preventDefault();
  event.stopPropagation();
  state.dragConnect = { sourceGuid: guid, startX: event.clientX, startY: event.clientY,
    preset: quick ? '' : el('connect-type').value };
  updateQuickLink();
  setConnectSourceMarker(guid);
  updateConnectOverlay(event.clientX, event.clientY);
  if (el('status-mode')) el('status-mode').textContent = `连线中: ${elementLabel(guid)} → …`;
}

function onConnectPointerMove(event) {
  if (!state.dragConnect) return;
  updateConnectOverlay(event.clientX, event.clientY);
  const targetGuid = vertexGuidAtPoint(event.clientX, event.clientY);
  if (el('status-mode')) {
    el('status-mode').textContent = targetGuid && targetGuid !== state.dragConnect.sourceGuid
      ? `连线中: ${elementLabel(state.dragConnect.sourceGuid)} → ${elementLabel(targetGuid)}`
      : `连线中: ${elementLabel(state.dragConnect.sourceGuid)} → …`;
  }
}

function onConnectPointerUp(event) {
  if (!state.dragConnect) return;
  const drag = state.dragConnect;
  const targetGuid = vertexGuidAtPoint(event.clientX, event.clientY);
  cancelConnector();
  if (!targetGuid || targetGuid === drag.sourceGuid) return;
  chooseRelationship(drag.sourceGuid, targetGuid, event.clientX, event.clientY, drag.preset);
}

function toggleConnectMode() {
  state.connectMode = !state.connectMode;
  syncRelationTools();
  el('btn-connect-mode').classList.toggle('active', state.connectMode);
  el('canvas-wrap').classList.toggle('connect-mode', state.connectMode);
  if (state.graph && typeof state.graph.setCellsMovable === 'function') state.graph.setCellsMovable(!state.connectMode);
  if (!state.connectMode) {
    state.dragConnect = null;
    setConnectSourceMarker(null);
    updateConnectTargetHighlight(null);
    updateConnectOverlay(0, 0);
  }
  updateStatusBar();
  if (state.connectMode) feedback('已进入拖拽连线模式：从一个元素拖到另一个元素创建关系', 'info');
}

async function refresh(options = {}) {
  const hadModel = Boolean(state.model);
  const loader = options.showLoading !== false && (!hadModel || options.showLoading === true);
  if (loader) showLoading(true, '加载模型中…');
  try {
    const [model, tree] = await Promise.all([
      api('/api/modeler/model'),
      api('/api/modeler/tree').catch(() => null),
    ]);
    if (options.fromAudit && (state.dirty || noteDrafts.size || state.busy)) throw Error('请先处理未保存内容再刷新审计');
    state.info = model.info;
    state.schema = model.info.schema;
    if (!Array.isArray(state.schema.elementTypes)) state.schema.elementTypes = [];
    if (!Array.isArray(state.schema.relationshipTypes)) state.schema.relationshipTypes = [];
    state.model = model;
    if (!options.fromAudit) audit?.schedule();
    if (!hadModel) restoreSheets();
    state.tree = tree;
    if (tree && Array.isArray(tree.diagramTypes)) state.schema.diagramTypes = tree.diagramTypes;

    if (state.pendingDiagramGuid) {
      inspectorTarget = null;
      state.selection = null;
      state.multiSelection = [];
      const found = model.diagrams.find((diagram) => diagramLocator(diagram) === state.pendingDiagramGuid);
      if (found) {
        rememberSheet();
        state.currentDiagram = found;
        state.pendingDiagramGuid = null;
        state.needFit = true;
        recordRecentDiagram(found);
      }
    }
    if (state.currentDiagram) {
      const locator = diagramLocator(state.currentDiagram);
      const previousLocator = locator;
      state.currentDiagram = model.diagrams.find((diagram) => diagramLocator(diagram) === locator) || model.diagrams[0] || null;
      if (state.currentDiagram && diagramLocator(state.currentDiagram) !== previousLocator) state.needFit = true;
    } else if (!state.currentDiagram && state.pendingDiagramGuid === null) {
      state.currentDiagram = model.diagrams[0] || null;
    }
    if (state.pendingSelection) {
      inspectorTarget = null;
      state.selection = state.pendingSelection;
      state.multiSelection = [state.selection];
      state.pendingSelection = null;
    }
    if (state.selection) {
      const item = state.selection.kind === 'element' ? findElement(state.selection.eaGuid) : findRelationship(state.selection.eaGuid);
      if (!item) {
        state.selection = null;
        state.multiSelection = [];
      }
    }

    renderMeta();
    renderViews();
    renderDiagramControls();
    renderSelectors();
    renderMembers();
    renderTree();
    renderProperties();
    renderCanvas();
    const viewport = options.viewport;
    if (viewport && state.graph && viewport.diagram === diagramLocator(state.currentDiagram)) {
      state.graph.getView().scaleAndTranslate(viewport.scale, viewport.x, viewport.y);
      updateZoomStatus();
    }
    updateHistoryButtons();
    updateStatusBar();
    if (!hadModel) setSaveState('saved');
  } catch (error) {
    setSaveState('error');
    throw error;
  } finally {
    if (loader) showLoading(false);
  }
}

function runAutoLayout() {
  if (!state.currentDiagram) return feedback('请先选择一个视图', 'error');
  const locator = diagramLocator(state.currentDiagram);
  const placed = (state.currentDiagram.geometry.elements || []).map((entry) => findElement(entry.ea_guid)).filter(Boolean);
  const before = placed.map((element) => {
    const rect = state.diagramRects.get(element.ea_guid);
    return { type: 'setElementGeometry', diagramGuid: locator, guid: element.ea_guid, geometry: rect };
  });
  const forward = [{
    type: 'layoutDiagram',
    diagramGuid: locator,
    mode: 'relayout',
    layout: el('layout-algo').value,
    route: true,
  }];
  before.push(...state.currentDiagram.geometry.links.filter(isVisibleLink).map(connectors.snapshot));
  state.needFit = true;
  runCommand({ label: `自动布局 (${el('layout-algo').value})`, forward, inverse: before });
}

function openVisibleRelations() {
  const diagram = state.currentDiagram;
  if (!diagram || state.busy) return feedback('请先打开图并等待加载完成','info');
  if (state.dirty || noteDrafts.size) return feedback('请先保存当前修改，再设置关系可见性','info');
  closeMenus();
  hideContextMenu();
  const dialog = el('visibility-dialog');
  const body = el('visibility-body');
  const filter = el('visibility-filter');
  const readonly = diagram.provenance === 'canonical-projection' || state.model.technologyWarnings?.blocked;
  const caption = el('visibility-caption');
  caption.textContent = caption.title = diagram.name || diagram.view_name || diagramLocator(diagram);
  filter.value = '';
  body.replaceChildren();
  const rows = [];
  const relations = new Map(state.model.relationships.map(r=>[r.ea_guid,r]));
  const names = new Map(state.model.elements.map(e=>[e.ea_guid,e.name || e.ea_guid]));
  for (const link of diagram.geometry.links) {
    if (link.unplaced) continue;
    const rel = relations.get(link.ea_guid);
    const nested = Boolean(link.composition?.nested);
    const locked = readonly || nested || !rel;
    const row = body.insertRow();
    row.title = link.ea_guid;
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.checked = isVisibleLink(link);
    box.disabled = locked;
    row.insertCell().append(box);
    const fields = [names.get(rel?.source_id),rel?.type,names.get(rel?.target_id),rel?.name || link.name];
    box.setAttribute('aria-label',fields.filter(Boolean).join(' · ') || link.ea_guid);
    for (const value of fields) {
      const cell = row.insertCell();
      cell.title = cell.textContent = value || '—';
    }
    const status = row.insertCell();
    const entry = {link,row,box,initial:box.checked,search:[...fields,link.ea_guid].join(' ').toLowerCase()};
    rows.push(entry);
    entry.paint = () => {
      status.textContent = nested ? '嵌套自动隐藏' : !rel ? '关系不可用' : box.checked ? '可见' : '隐藏';
      row.toggleAttribute('data-muted',!box.checked);
    };
    entry.paint();
    box.onchange = () => { entry.paint(); summary(); };
    row.onclick = e => { if (e.target!==box && !locked) box.click(); };
  }
  function summary() {
    const visible = rows.filter(r=>r.box.checked).length;
    const shown = rows.filter(r=>!r.row.hidden);
    const filtered = shown.length!==rows.length;
    el('visibility-summary').textContent = '可见 ' + visible + ' / ' + rows.length +
      (filtered ? ' · 筛选 ' + shown.length : '');
    el('visibility-empty').hidden = shown.length>0;
    el('visibility-empty').textContent = rows.length ? '没有匹配的关系' : '此图没有关系';
    for (const id of ['visibility-all','visibility-none']) {
      const button = el(id);
      button.disabled = !shown.some(r=>!r.box.disabled);
      button.textContent = (id==='visibility-all' ? '全选' : '全不选') + (filtered ? '匹配项' : '');
    }
  }
  filter.oninput = () => {
    const query = filter.value.trim().toLowerCase();
    for (const r of rows) r.row.hidden = !r.search.includes(query);
    summary();
  };
  function checkAll(checked) {
    for (const r of rows) if (!r.row.hidden && !r.box.disabled) {
      r.box.checked = checked;
      r.paint();
    }
    summary();
  }
  el('visibility-all').onclick = () => checkAll(true);
  el('visibility-none').onclick = () => checkAll(false);
  el('visibility-hint').textContent = readonly ? '当前图只读，可查看关系的可见状态。' :
    rows.some(r=>r.link.composition?.nested) ? '嵌套组合关系由元素位置自动隐藏。' : '';
  el('visibility-cancel').onclick = () => dialog.close();
  el('visibility-form').onsubmit = event => {
    event.preventDefault();
    dialog.close();
    const changed = rows.filter(r=>!r.box.disabled && r.box.checked!==r.initial);
    if (!changed.length) return;
    if (state.currentDiagram!==diagram || state.busy) return feedback('当前图已变化，请重新设置','info');
    const changes = undo => changed.map(({link,box,initial})=>({
      type:(undo ? initial : box.checked) ? 'addExistingRelationshipToDiagram' : 'removeExistingRelationshipFromDiagram',
      diagramGuid:diagramLocator(diagram),guid:link.ea_guid,
    }));
    runCommand({label:'设置可见的关系',forward:changes(false),inverse:changes(true),viewport:connectors.viewport()});
  };
  summary();
  dialog.showModal();
  el('visibility-grid').scrollTop = 0;
}

function runReroute() {
  const diagram = state.currentDiagram;
  if (!diagram || state.busy) return feedback('请先打开图并等待加载完成', 'error');
  const count = diagram.geometry.links.filter(isVisibleLink).length;
  if (!count) return feedback('当前图没有连线', 'info');
  const dialog = el('route-dialog');
  el('route-count').textContent = '范围：当前整张图（共 ' + count + ' 条连线），不受选区限制。';
  el('route-cancel').onclick = () => dialog.close();
  el('route-form').onsubmit = async event => {
    event.preventDefault();
    dialog.close();
    if (diagram !== state.currentDiagram || state.busy) return feedback('图已变化，请重新执行布线', 'error');
    try {
      const { forward, inverse, skipped } = connectors.batchRoute(el('route-spacing').valueAsNumber, null, el('route-style').value);
      if (!forward.length) return feedback('没有可重新布线的关系，原路径已保留', 'info');
      const label = '全图自动布线 ' + forward.length + ' 条' + (skipped ? '，保留原路径 ' + skipped + ' 条' : '');
      await runCommand({ label, forward, inverse, viewport: connectors.viewport() });
    } catch (error) {
      feedback('自动布线失败：' + error.message, 'error');
    }
  };
  dialog.showModal();
}

function refreshAutoRoutes() {
  if (!state.currentDiagram) return feedback('请先选择一个视图', 'error');
  const locator = diagramLocator(state.currentDiagram);
  const inverse = [];
  for (const link of state.currentDiagram.geometry.links || []) {
    if (isVisibleLink(link)) inverse.push(connectors.snapshot(link));
  }
  runCommand({ label: '重新布线', forward: [{ type: 'routeDiagram', diagramGuid: locator, reroute: true }], inverse });
}

function zoomCanvas(direction, absoluteScale) {
  const graph = state.graph;
  if (!graph) return;
  const view = graph.getView();
  const cells = graph.getSelectionCells();
  const anchor = cells.length === 1 && parseCellId(cells[0].getId())?.kind === 'element'
    ? view.getState(cells[0]) : null;
  if (anchor) {
    const factor = direction > 0 ? graph.zoomFactor : 1 / graph.zoomFactor;
    const scale = Math.round((absoluteScale ?? view.scale * factor) * 100) / 100;
    if (!(scale > 0)) return;
    // Convert the selected center to model coordinates before changing the view.
    const cx = (anchor.x + anchor.width / 2) / view.scale - view.translate.x;
    const cy = (anchor.y + anchor.height / 2) / view.scale - view.translate.y;
    const canvas = graph.container;
    view.scaleAndTranslate(scale,
      (canvas.scrollLeft + canvas.clientWidth / 2) / scale - cx,
      (canvas.scrollTop + canvas.clientHeight / 2) / scale - cy);
  } else if (absoluteScale != null) graph.zoomTo(absoluteScale);
  else if (direction > 0) graph.zoomIn();
  else graph.zoomOut();
  updateZoomStatus();
}

function zoomInCanvas() { zoomCanvas(1); }
function zoomOutCanvas() { zoomCanvas(-1); }
function zoomResetCanvas() { zoomCanvas(0, 1); }

function exportModelJson() {
  api('/api/modeler/model').then((data) => {
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    const base = state.info && state.info.qeaFile ? state.info.qeaFile.replace(/\.qea$/i, '') : 'model';
    link.href = url;
    link.download = `${base}-export.json`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    feedback('模型已导出 JSON（.qea 数据源只读导出）', 'ok');
  }).catch((error) => feedback(`导出失败：${error.message}`, 'error'));
}

function showModelAction(section, title, focus) {
  const dialog = el('model-action');
  el('action-title').textContent = title;
  el('action-error').textContent = '';
  for (const node of dialog.querySelectorAll('form, section')) node.hidden = node.id !== section;
  dialog.showModal();
  el(focus).focus();
}

function focusField(fieldId, side) {
  const node = el(fieldId);
  if (!node) return;
  if (side === 'left' && document.body.classList.contains('left-collapsed')) {
    applyPanelState({ leftCollapsed: false, rightCollapsed: document.body.classList.contains('right-collapsed') });
  }
  if (side === 'right' && document.body.classList.contains('right-collapsed')) {
    applyPanelState({ leftCollapsed: document.body.classList.contains('left-collapsed'), rightCollapsed: false });
  }
  if (typeof node.scrollIntoView === 'function') node.scrollIntoView({ block: 'center', behavior: 'smooth' });
  node.classList.remove('field-highlight');
  void node.offsetWidth;
  node.classList.add('field-highlight');
  if (typeof node.focus === 'function') node.focus();
}

// Snapshot only MaxGraph's drawing cells, excluding handles, selection effects and the grid.
async function selectionPng(graph, selection) {
  const diagram = state.currentDiagram;
  const name = 'diagram: ' + (diagram.name || diagram.view_name || '未命名图');
  const guid = 'diagram guid:' + (diagram.ea_guid || '未分配');
  const model = graph.getDataModel(), view = graph.getView();
  const cells = new Set(selection);
  for (const link of diagram.geometry.links) {
    const edge = model.getCell(edgeCellId(link.ea_guid));
    if (edge && cells.has(edge.getTerminal(true)) && cells.has(edge.getTerminal(false))) cells.add(edge);
  }
  const nodes = new Set();
  let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
  function include(node, measure = true) {
    if (!node) return;
    nodes.add(node);
    // HTML captions use a full-viewport foreignObject clipped to the vertex.
    if (!measure) return;
    const rect = node.getBoundingClientRect();
    left = Math.min(left,rect.left);
    top = Math.min(top,rect.top);
    right = Math.max(right,rect.right);
    bottom = Math.max(bottom,rect.bottom);
  }
  for (const cell of cells) {
    const rendered = view.getState(cell);
    if (!rendered?.shape?.node) continue;
    include(rendered.shape.node);
    include(rendered.text?.node,cell.isEdge());
  }
  if (!nodes.size) throw new Error('请选择画布上的元素或连线');
  const layer = nodes.values().next().value.parentNode;
  const origin = layer.getScreenCTM();
  const pad = 8 * view.scale;
  const w = right-left+2*pad, h = bottom-top+2*pad;
  // Target two pixels per diagram unit, with bounded memory for very large selections.
  const scale = Math.min(2/view.scale,8192/w,8192/h,Math.sqrt(16000000/(w*h)));
  const svg = document.createElementNS('http://www.w3.org/2000/svg','svg');
  svg.setAttribute('viewBox',[left-origin.e-pad,top-origin.f-pad,w,h].join(' '));
  svg.setAttribute('width',Math.ceil(w*scale));
  svg.setAttribute('height',Math.ceil(h*scale));
  const style = document.createElementNS(svg.namespaceURI,'style');
  const rules = [...document.querySelectorAll('style')].flatMap(sheet => [...sheet.sheet.cssRules]);
  style.textContent = '*{box-sizing:border-box}' + rules.filter(r => r.selectorText?.startsWith('.node-caption')).map(r => r.cssText).join('');
  svg.append(style);
  for (const node of layer.children) {
    if (nodes.has(node)) svg.append(node.cloneNode(true));
  }
  const image = new Image();
  image.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(new XMLSerializer().serializeToString(svg));
  await image.decode();
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  const titleFont = '600 26px "Segoe UI", "Microsoft YaHei UI", sans-serif';
  const guidFont = '18px Consolas, monospace';
  const margin = 20;
  ctx.font = guidFont;
  const guidWidth = Math.ceil(ctx.measureText(guid).width);
  ctx.font = titleFont;
  const width = Math.max(image.naturalWidth, guidWidth + 2*margin, 520);
  const lines = [];
  let line = '';
  for (const char of name) {
    if (line && ctx.measureText(line + char).width > width - 2*margin) {
      lines.push(line);
      line = '';
    }
    line += char;
  }
  lines.push(line);
  const header = 92 + (lines.length-1)*34;
  const height = header + image.naturalHeight;
  const factor = Math.min(1,8192/height,Math.sqrt(16000000/(width*height)));
  canvas.width = Math.floor(width*factor);
  canvas.height = Math.floor(height*factor);
  ctx.scale(factor,factor);
  ctx.fillStyle = '#fff';
  ctx.fillRect(0,0,width,height);
  ctx.fillStyle = '#192f46';
  ctx.font = titleFont;
  lines.forEach((text,i) => ctx.fillText(text,margin,37+i*34));
  ctx.fillStyle = '#495e73';
  ctx.font = guidFont;
  ctx.fillText(guid,margin,header-24);
  ctx.fillStyle = '#cbd5df';
  ctx.fillRect(margin,header-7,width-2*margin,2);
  ctx.drawImage(image,Math.round((width-image.naturalWidth)/2),header);
  return new Promise((resolve,reject) => canvas.toBlob(blob =>
    blob ? resolve(blob) : reject(new Error('生成图片失败')), 'image/png'));
}

async function copyDiagramImage(graph, selection) {
  if (!navigator.clipboard?.write || !window.ClipboardItem) {
    return toast('当前浏览器不支持复制图片，请使用本机地址或 HTTPS 打开','error');
  }
  try {
    // Start writing during the keyboard gesture, before asynchronous SVG decoding.
    await navigator.clipboard.write([new ClipboardItem({ 'image/png':selectionPng(graph,selection) })]);
    toast('已复制选区图片','ok');
  } catch (error) {
    toast(error.name === 'NotAllowedError' ? '请允许浏览器写入剪贴板后重试' : '复制图片失败：' + error.message,'error');
  }
}

function openShortcutsDialog() {
  openDialog('快捷键与操作指南', [
    '<table>',
    '<tr><td>双击属性 / Enter / F2</td><td>打开属性表，切换行可保留未保存的修改</td></tr>',
    '<tr><td>↑ / ↓</td><td>在浏览器中选择相邻对象，注释随选择切换</td></tr>',
    '<tr><td>Ctrl+C</td><td>将画布选区及内部连线复制为 PNG 图片</td></tr>',
    '<tr><td>Alt+G</td><td>在项目浏览器中定位画布选中的元素</td></tr>',
    '<tr><td>Ctrl+U</td><td>查找选中元素所在的图，双击或按回车打开并居中</td></tr>',
    '<tr><td>Ctrl+S</td><td>保存当前注释或表单。在属性窗口中保存所有已修改的行</td></tr>',
    '<tr><td>Ctrl+Shift+I</td><td>设置当前图可见的关系</td></tr>',
    '<tr><td>Ctrl+Shift+A / C / D</td><td>选中连线后切换自动路由、自定义或直连</td></tr>',
    '<tr><td>Ctrl + 单击</td><td>在自定义或正交线上添加拐点，单击已有拐点移除</td></tr>',
    '<tr><td>Ctrl+Z</td><td>撤销上一步建模操作（写入 .qea 的原子反向变更）</td></tr>',
    '<tr><td>Ctrl+Y / Ctrl+Shift+Z</td><td>重做</td></tr>',
    '<tr><td>Delete / Backspace</td><td>在当前图隐藏选中的关系，或删除选中的元素</td></tr>',
    '<tr><td>Ctrl + Delete</td><td>从模型删除选中的关系（影响所有图，需确认）</td></tr>',
    '<tr><td>Esc</td><td>关闭菜单/对话框、退出连线模式、取消选择</td></tr>',
    '<tr><td>Ctrl+F</td><td>在项目中搜索（SQL 模板）</td></tr>',
    '<tr><td>F</td><td>适应画布</td></tr>',
    '<tr><td>左键拖动空白处</td><td>框选完整落入框内的元素和关系</td></tr>',
    '<tr><td>中键拖动</td><td>平移画布，保留选区</td></tr>',
    '<tr><td>Shift + 拖动空白处</td><td>选择与框相交的元素</td></tr>',
    '<tr><td>右键</td><td>画布/模型树上下文菜单</td></tr>',
    '<tr><td>滚轮</td><td>以画布为中心缩放</td></tr>',
    '<tr><td>设计 → 拖拽连线模式</td><td>从一个元素拖到另一个元素创建关系</td></tr>',
    '</table>',
  ].join(''));
}

const PROJECT_REPOSITORY = 'https://github.com/derekhu0002/archgraph';
function openAboutDialog() {
  const info = state.info || {};
  openDialog('关于 ArchGraph Studio', [
    `<p>数据源：<code>${info.qeaPath || info.qeaFile || '-'}</code></p>`,
    `<p>工作区：<code>${info.workspaceRoot || '-'}</code></p>`,
    `<p>工作区 schema：${info.schema ? info.schema.language : '-'}</p>`,
    `<p>开源项目 <a href="${PROJECT_REPOSITORY}" target="_blank" rel="noopener noreferrer">${PROJECT_REPOSITORY}</a></p>`,
    '<p>ArchGraph Studio 直接读写工作区 .qea 草稿（EA 兼容 SQLite 模型）；canonical 模型内容只读，图中元素可移动和调整大小。所有修改通过备份 + 锁 + 事务原子写入 .qea。</p>',
  ].join(''));
}

function addContextItem(menu, label, action, payload, options = {}) {
  const button = document.createElement('button');
  button.type = 'button';
  button.setAttribute('role', 'menuitem');
  button.dataset.contextAction = action;
  button.textContent = label;
  if (options.key) {
    const key = document.createElement('kbd');
    key.textContent = options.key;
    button.append(key);
  }
  if (options.checked!==undefined) {
    button.setAttribute('role','menuitemcheckbox');
    button.setAttribute('aria-checked',String(options.checked));
  }
  if (options.danger) button.classList.add('ctx-danger');
  if (options.disabled) button.disabled = true;
  button.addEventListener('click', (event) => {
    event.stopPropagation();
    hideContextMenu();
    handleAction(action, payload);
  });
  menu.appendChild(button);
}

function openContextMenu(clientX, clientY, target) {
  const menu = el('context-menu');
  if (!menu) return;
  menu.innerHTML = '';
  state.contextTarget = target || null;
  const head = document.createElement('div');
  head.className = 'ctx-head';
  if (target && target.kind && target.guid) {
    const item = target.kind === 'element' ? findElement(target.guid) : findRelationship(target.guid);
    head.textContent = `${target.kind === 'element' ? '元素' : '关系'}: ${(item && (item.name || item.ea_guid)) || target.guid}`;
    menu.appendChild(head);
    const canonical = Boolean(item && item.provenance === 'canonical-projection');
    addContextItem(menu,'与 AI 讨论','studio-ask',target);
    addContextItem(menu,'派发开发任务…','studio-build',target);
    addContextItem(menu,'Agent 履历','studio-lineage',target);
    addContextItem(menu, '对象历史', 'show-history', target);
    addContextItem(menu, '查看/编辑属性', 'focus-property', target, { disabled: canonical });
    if (target.kind === 'element') {
      const find = document.createElement('div');
      find.className = 'ctx-find';
      find.innerHTML = '<button role="menuitem" aria-haspopup="menu">查找</button><div role="menu" hidden></div>';
      const [trigger, sub] = find.children;
      addContextItem(sub, '在项目浏览器(I)', 'find-in-project', target, {key:'Alt+G'});
      addContextItem(sub, '在图中查找…', 'find-usage', target, {key:'Ctrl+U'});
      const show = () => {
        sub.hidden = false;
        const rect = trigger.getBoundingClientRect();
        sub.style.left = Math.max(0,rect.right + sub.offsetWidth < innerWidth ? rect.right - 1 : rect.left - sub.offsetWidth + 1) + 'px';
        sub.style.top = Math.min(rect.top,innerHeight - sub.offsetHeight) + 'px';
      };
      trigger.onmouseenter = trigger.onclick = show;
      trigger.onkeydown = event => {
        if (event.key !== 'ArrowRight') return;
        event.preventDefault();
        show();
        sub.firstElementChild.focus();
      };
      sub.onkeydown = event => {
        if (event.key !== 'ArrowLeft' && event.key !== 'Escape') return;
        event.preventDefault();
        event.stopPropagation();
        sub.hidden = true;
        trigger.focus();
      };
      find.onmouseleave = () => { sub.hidden = true; };
      menu.append(find);
      addContextItem(menu,'测试用例…','owner-tests',target);
    }
    menu.append(document.createElement('hr'));
    if (target.kind === 'relationship') connectors.context(menu, target.guid, clientX, clientY);
    if (target.kind === 'element' && item && item.type !== 'Package' && !canonical) {
      addContextItem(menu, '新建属性 (Attribute)…', 'new-attribute', target);
      const button = document.createElement('button');
      button.textContent = '在此元素下新建图…';
      button.setAttribute('role', 'menuitem');
      button.onclick = () => createInBrowser({ kind: 'element', guid: item.ea_guid,
        name: item.name, packageGuid: item.packageGuid }, 'diagram');
      menu.append(button);
    }
    if (state.currentDiagram) {
      const member = diagramContains(target.kind, target.guid);
      const diagramEditable = state.currentDiagram.provenance !== 'canonical-projection';
      if (diagramEditable && !canonical) {
        if (!member) addContextItem(menu, '添加到当前视图', 'add-to-view', target);
        else addContextItem(menu, target.kind === 'element' ? '从当前视图移除' : '在当前图隐藏关系', 'remove-from-view', target);
      }
    }
    if (menu.lastElementChild.tagName!=='HR') menu.append(document.createElement('hr'));
    addContextItem(menu, target.kind === 'relationship' ? '从模型删除关系…' : '从模型删除元素…', 'delete-selected', target, { danger: true, disabled: canonical });
  } else {
    const diagram = state.currentDiagram;
    const locked = !diagram || diagram.provenance==='canonical-projection';
    head.textContent = '图 · ' + (diagram?.name || diagram?.view_name || '画布');
    if (!locked) {
      addContextItem(menu, '新建元素…', 'focus-new-element');
      addContextItem(menu, '新建关系…', 'focus-new-relationship');
    }
    addContextItem(menu, '新建图…', 'focus-new-diagram');
    menu.append(document.createElement('hr'));
    addContextItem(menu, '设置可见的关系…', 'visible-relations', null, {key:'Ctrl+Shift+I',disabled:!diagram});
    if (!locked) {
      const hidden = diagram.geometry.links.filter(l=>l.hidden && !l.unplaced);
      if (hidden.length) addContextItem(menu,'显示隐藏的关系（全部 '+hidden.length+' 条）','restore-links',hidden);
      menu.append(document.createElement('hr'));
      addContextItem(menu, '自动布局与布线', 'layout');
      addContextItem(menu, '全图自动布线…', 'route');
    }
    menu.append(document.createElement('hr'));
    addContextItem(menu, '适应画布', 'fit');
    addContextItem(menu, '显示网格', 'toggle-grid', null, {checked:state.gridVisible && currentDrawingStyle().grid!==false,disabled:currentDrawingStyle().grid===false});
  }
  showContextMenu(menu, clientX, clientY);
}

function showContextMenu(menu, clientX, clientY) {
  closeMenus();
  menu.hidden = false;
  const rect = menu.getBoundingClientRect();
  const maxLeft = Math.max(4, window.innerWidth - rect.width - 8);
  const maxTop = Math.max(4, window.innerHeight - rect.height - 8);
  menu.style.left = `${Math.max(4, Math.min(clientX, maxLeft))}px`;
  menu.style.top = `${Math.max(4, Math.min(clientY, maxTop))}px`;
  menu.scrollTop = 0;
  menu.tabIndex = -1;
  menu.focus({preventScroll:true});
}

function handleAction(action, payload) {
  switch (action) {
    case 'technologies': return manageTechnologies();
    case 'environment': return openEnvironment();
    case 'open-project': return showProjects();
    case 'focus-new-diagram':
    case 'new-diagram':
      if (state.schema.mdg && browserOwner && !browserOwner.readonly) return createInBrowser(browserOwner, 'diagram');
      el('view-management').click();
      focusField('new-diagram-name', 'left');
      break;
    case 'refresh':
      showLoading(true, '刷新模型中…');
      refresh({ showLoading: true }).then(() => feedback('模型已刷新', 'ok')).catch((error) => feedback(`刷新失败：${error.message}`, 'error'));
      break;
    case 'export-json':
      exportModelJson();
      break;
    case 'undo':
      undo();
      break;
    case 'redo':
      redo();
      break;
    case 'delete-selected':
      if (payload) selectObject(payload.kind, payload.guid, { focus: false });
      deleteSelected();
      break;
    case 'audit-log':
    case 'audit-sets':
      closeSearchResults();
      return audit.show(action==='audit-log'?'log':'sets');
    case 'search':
      closeSearchResults();
      projectSearch.show(true);
      break;
    case 'escape':
      closeMenus();
      hideContextMenu();
      closeSearchResults();
      closeDialog();
      if (state.connectMode) toggleConnectMode();
      clearSelection();
      break;
    case 'fit':
      fitCanvas();
      break;
    case 'zoom-in':
      zoomInCanvas();
      break;
    case 'zoom-out':
      zoomOutCanvas();
      break;
    case 'zoom-reset':
      zoomResetCanvas();
      break;
    case 'toggle-grid':
      state.gridVisible = !state.gridVisible;
      resetGridState();
      toast(state.gridVisible ? '已显示网格' : '已隐藏网格', 'info');
      break;
    case 'toggle-snap':
      state.snapToGrid = !state.snapToGrid;
      resetGridState();
      toast(state.snapToGrid ? `已开启网格吸附与连线水平、垂直对齐` : '已关闭对齐吸附', 'info');
      break;
    case 'toggle-guides':
      state.guidesEnabled = !state.guidesEnabled;
      resetGridState();
      toast(state.guidesEnabled ? '已开启对齐辅助线' : '已关闭对齐辅助线', 'info');
      break;
    case 'nested-layout':
      if (state.busy || state.dirty || noteDrafts.size) return feedback('请先完成当前编辑','info');
      import('./modeler-nested.js').then(({openNested})=>openNested({
        state,connectors,findElement,findRelationship,diagramLocator,runCommand,fitCanvas
      })).catch(error=>feedback(error.message,'error'));
      break;
    case 'layout':
      runAutoLayout();
      break;
    case 'auto-all':
      connectors.autoAll();
      break;
    case 'refresh-auto':
      refreshAutoRoutes();
      break;
    case 'route':
      runReroute();
      break;
    case 'toggle-left':
      toggleLeftPanel();
      break;
    case 'toggle-right':
      toggleRightPanel();
      break;
    case 'find-in-project': return findInProject(payload?.guid || state.selection.eaGuid);
    case 'find-usage': return openElementUsage(payload?.guid || state.selection.eaGuid);
    case 'reset-docks': return resetDockLayout?.();
    case 'owner-tests': {
      if (payload.kind==='package') {
        clearSelection();
        inspectorTarget = {kind:'package',guid:payload.guid};
        renderProperties();
      } else selectObject('element',payload.guid);
      return handleAction('show-tests');
    }
    case 'show-history':
    case 'show-tests':
    case 'show-toolbox':
    case 'show-notes':
    case 'show-overview':
    case 'show-attributes':
    case 'show-trace': {
      const id = {'show-history':'history-pane','show-tests':'tests-pane','show-toolbox':'toolbox','show-notes':'notes-pane','show-overview':'overview-pane',
        'show-attributes':'attributes-pane','show-trace':'trace-pane'}[action];
      if (id==='toolbox') setToolboxOpen(true);
      const pane = el(id);
      pane.classList.add('shown');
      document.querySelector('[data-reveal="'+id+'"]')?.click();
      pane.tabIndex = -1;
      pane.focus({preventScroll:true});
      return;
    }
    case 'studio-lineage': return studio?.lineage([payload.guid]);
    case 'studio-ask':
    case 'studio-build': {
      const refs=state.multiSelection.map(s=>s.eaGuid);
      return studio?.open(action==='studio-ask'?'ask':'build',refs.includes(payload.guid)?refs:[payload.guid]);
    }
    case 'manage-members':
      showModelAction('manage-members', '管理当前图', 'member-add-select');
      break;
    case 'focus-new-element':
      showModelAction('create-element-form', '新建元素', 'new-el-name');
      break;
    case 'focus-new-relationship':
      showModelAction('create-relationship-form', '新建关系', 'new-rel-source');
      break;
    case 'connect-mode':
      toggleConnectMode();
      break;
    case 'shortcuts':
      openShortcutsDialog();
      break;
    case 'repository':
      window.open(PROJECT_REPOSITORY, '_blank', 'noopener,noreferrer');
      break;
    case 'about':
      openAboutDialog();
      break;
    case 'new-attribute':
      openAttribute(payload.guid);
      break;
    case 'focus-property':
      clearFieldErrors();
      if (state.selection) focusField('prop-name', 'right');
      break;
    case 'add-to-view':
      if (payload) {
        selectObject(payload.kind, payload.guid, { focus: false });
        addSelectedToView();
      }
      break;
    case 'visible-relations': return openVisibleRelations();
    case 'restore-links': {
      const diagramGuid = diagramLocator(state.currentDiagram);
      const changes = type => payload.map(link=>({type,diagramGuid,guid:link.ea_guid}));
      return runCommand({label:'显示隐藏的关系',forward:changes('addExistingRelationshipToDiagram'),
        inverse:changes('removeExistingRelationshipFromDiagram')});
    }
    case 'remove-from-view':
      if (payload) {
        selectObject(payload.kind, payload.guid, { focus: false });
        if (payload.kind === 'element') removeElementFromView(payload.guid);
        else removeRelationshipFromView(payload.guid);
      }
      break;
    default:
      break;
  }
}

function canResize(guid) {
  return Boolean(state.currentDiagram && findElement(guid) && !state.connectMode);
}

function updateResizeOutline() {
  const outline = el('resize-outline');
  outline.hidden = true;
  const selected = state.selection;
  if (!state.graph || state.multiSelection.length > 1 || selected?.kind !== 'element' || !canResize(selected.eaGuid)) return;
  const cell = state.graph.getDataModel().getCell(vertexCellId(selected.eaGuid));
  const node = cell && state.graph.getView().getState(cell);
  if (!node) return;
  const canvas = el('graph-container');
  Object.assign(outline.style, { left: node.x - canvas.scrollLeft + 'px', top: node.y - canvas.scrollTop + 'px',
    width: node.width + 'px', height: node.height + 'px' });
  outline.hidden = false;
}

// Hit test in screen pixels, including the outer half of a border at any zoom.
function resizeHit(event) {
  if (event.target.closest('[data-connector-label]')) return null;
  const canvas = el('graph-container');
  if (!state.graph || state.busy || state.connectMode || !canvas.contains(event.target)) return null;
  const bounds = canvas.getBoundingClientRect();
  const x = event.clientX - bounds.left + canvas.scrollLeft;
  const y = event.clientY - bounds.top + canvas.scrollTop;
  const graph = state.graph, view = graph.getView();
  for (let i = state.paintOrder.length - 1; i >= 0; i--) {
    const guid = state.paintOrder[i].ea_guid;
    const cell = graph.getDataModel().getCell(vertexCellId(guid));
    const box = cell && view.getState(cell);
    if (!box) continue;
    const left = x-box.x, right = box.width-left, top = y-box.y, bottom = box.height-top;
    if (Math.min(left,right,top,bottom) < -4) continue;
    const side = bottom <= 8 && right <= 8 ? 'se' : right <= 4 ? 'e' : left <= 4 ? 'w' :
      bottom <= 4 ? 's' : top <= 4 ? 'n' : null;
    if (side && canResize(guid)) return { guid, cell, side };
    if (Math.min(left,right,top,bottom) >= 0) break;
  }
  return null;
}

function resizeCursor(hit) {
  const canvas = el('graph-container');
  canvas.classList.toggle('sizing', Boolean(hit));
  if (hit) canvas.style.setProperty('--size-cursor', hit.side + '-resize');
}

function previewResize(gesture, dx, dy) {
  const { cell, initial, side } = gesture.resize;
  const next = initial.clone();
  const scale = gesture.graph.getView().scale;
  const x = Math.round(dx / scale), y = Math.round(dy / scale);
  if (side === 'w') {
    next.width = Math.max(20, initial.width - x);
    next.x += initial.width - next.width;
  } else if (side.includes('e')) next.width = Math.max(20, initial.width + x);
  if (side === 'n') {
    next.height = Math.max(20, initial.height - y);
    next.y += initial.height - next.height;
  } else if (side.includes('s')) next.height = Math.max(20, initial.height + y);
  gesture.graph.getDataModel().setGeometry(cell, next);
  updateCanvasChrome();
}

function beginCanvasGesture(event) {
  const graph = state.graph;
  if (!graph || !state.currentDiagram || state.canvasGesture || state.dragConnect) return;
  const pan = event.button === 1;
  const canvas = el('graph-container');
  const resize = event.button === 0 && resizeHit(event);
  if (resize) {
    resize.initial = resize.cell.getGeometry().clone();
    selectObject('element', resize.guid, { selectCell: true });
    resizeCursor(resize);
  } else if (!pan) {
    if (event.button !== 0 || state.connectMode || !canvas.contains(event.target) ||
        event.target.closest('[data-modeler-guid], [data-connector-label]') ||
        vertexGuidAtPoint(event.clientX, event.clientY)) return;
    // Leave MaxGraph's resize handles and other foreground controls alone.
    if (event.target !== canvas && !event.target.matches('svg, g')) return;
  }
  event.preventDefault();
  event.stopImmediatePropagation();
  canvas.focus({ preventScroll: true });
  const view = graph.getView();
  state.canvasGesture = {
    graph, pan, resize, pointerId: event.pointerId, shift: event.shiftKey,
    x: event.clientX, y: event.clientY, tx: view.translate.x, ty: view.translate.y,
  };
  canvas.setPointerCapture(event.pointerId);
  canvas.classList.toggle('panning', pan);
}

function moveCanvasGesture(event) {
  const gesture = state.canvasGesture;
  if (!gesture || event.pointerId !== gesture.pointerId) return;
  if (gesture.graph !== state.graph) return cancelCanvasGesture();
  event.preventDefault();
  const dx = event.clientX - gesture.x, dy = event.clientY - gesture.y;
  if (gesture.resize) return previewResize(gesture, dx, dy);
  if (gesture.pan) {
    const view = gesture.graph.getView();
    view.setTranslate(gesture.tx + dx / view.scale, gesture.ty + dy / view.scale);
    return;
  }
  const wrap = el('canvas-wrap').getBoundingClientRect();
  Object.assign(el('marquee-overlay').style, {
    display: 'block',
    left: Math.min(event.clientX, gesture.x) - wrap.left + 'px',
    top: Math.min(event.clientY, gesture.y) - wrap.top + 'px',
    width: Math.abs(dx) + 'px', height: Math.abs(dy) + 'px',
  });
}

function cancelCanvasGesture(event, commit = false) {
  const gesture = state.canvasGesture;
  if (!gesture || (event?.pointerId != null && gesture.pointerId !== event.pointerId)) return;
  state.canvasGesture = null;
  resizeCursor(null);
  if (gesture.resize && !commit && state.graph === gesture.graph) previewResize(gesture, 0, 0);
  const canvas = el('graph-container');
  if (canvas.hasPointerCapture(gesture.pointerId)) canvas.releasePointerCapture(gesture.pointerId);
  canvas.classList.remove('panning');
  el('marquee-overlay').style.display = 'none';
}

function finishCanvasGesture(event) {
  const gesture = state.canvasGesture;
  if (!gesture || gesture.pointerId !== event.pointerId) return;
  cancelCanvasGesture(event, true);
  if (gesture.resize && gesture.graph === state.graph) {
    saveElementBounds(gesture.resize.guid).catch(error => feedback(error.message, 'error'));
    return;
  }
  if (gesture.pan || gesture.graph !== state.graph) return;
  const left = Math.min(gesture.x, event.clientX), right = Math.max(gesture.x, event.clientX);
  const top = Math.min(gesture.y, event.clientY), bottom = Math.max(gesture.y, event.clientY);
  if (right - left < 3 && bottom - top < 3) return clearSelection();
  const model = gesture.graph.getDataModel();
  const cells = [];
  for (const node of el('graph-container').querySelectorAll('[data-modeler-guid]')) {
    const edge = node.dataset.modelerKind === 'relationship';
    // Use the rendered stroke, excluding unrelated label and arrow decorations.
    const shape = edge ? node.querySelector('[data-connector-guid]') : node;
    if (!shape) continue;
    const box = shape.getBoundingClientRect();
    const include = gesture.shift
      ? !edge && box.left < right && box.right > left && box.top < bottom && box.bottom > top
      : box.left >= left && box.right <= right && box.top >= top && box.bottom <= bottom;
    if (!include) continue;
    const guid = node.dataset.modelerGuid;
    const cell = model.getCell(edge ? edgeCellId(guid) : vertexCellId(guid));
    if (cell) cells.push(cell);
  }
  // Keep the primary inspector on an element when both shapes and links were enclosed.
  cells.sort((a, b) => Number(a.isEdge()) - Number(b.isEdge()));
  state.syncingSelection = true;
  try { gesture.graph.setSelectionCells(cells); } finally { state.syncingSelection = false; }
  onGraphSelectionChange();
}

function bindSplitter(splitterId, side) {
  const splitter = el(splitterId);
  if (!splitter) return;
  splitter.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = document.querySelector('.dock-stack.' + side).getBoundingClientRect().width;
    splitter.setPointerCapture && splitter.setPointerCapture(event.pointerId);
    const onMove = (moveEvent) => {
      const delta = side === 'left' ? moveEvent.clientX - startX : startX - moveEvent.clientX;
      const min = side === 'left' ? 180 : 240;
      const max = side === 'left' ? 520 : 640;
      const width = Math.max(min, Math.min(max, startWidth + delta));
      document.documentElement.style.setProperty(side === 'left' ? '--left-width' : '--right-width', `${Math.round(width)}px`);
      updateCanvasChrome();
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      const sizes = {};
      for (const edge of ['left', 'right']) {
        const width = document.querySelector('.dock-stack.' + edge).getBoundingClientRect().width;
        const preferred = parseFloat(document.documentElement.style.getPropertyValue('--' + edge + '-width'));
        if (preferred || width) sizes[edge + 'Width'] = preferred || Math.round(width);
      }
      safeStorageSet('archgraph.modeler.sizes', JSON.stringify(sizes));
      if (state.graph) { try { state.graph.sizeDidChange(); } catch { /* ignore */ } }
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  });
}

function bindMenus() {
  window.bindModelerSkins(el('skin-heading'),closeMenus,()=>{
    if (state.graph) requestAnimationFrame(()=>{
      state.graph?.sizeDidChange();
      updateCanvasChrome();
      updateResizeOutline();
    });
  });
  el('menubar').onchange = event => {
    if (event.target.matches('#connect-type, #diagram-filter')) {
      event.target.blur();
      closeMenus();
    }
  };
  el('menubar').onkeydown = event => {
    if (event.key === 'Escape' && !event.target.closest('.menu.open')) return;
    if (event.target.matches('select') && event.key !== 'Escape') return;
    const menu = event.target.closest('.menu');
    if (!menu || !['ArrowLeft','ArrowRight','ArrowDown','ArrowUp','Escape'].includes(event.key)) return;
    event.preventDefault();
    event.stopPropagation();
    const trigger = menu.querySelector('.menu-trigger');
    if (event.key==='Escape') { closeMenus(); trigger.focus(); return; }
    if (event.key==='ArrowLeft' || event.key==='ArrowRight') {
      const tabs = [...el('menubar').querySelectorAll('.menu-trigger')].filter(t=>t.getClientRects().length);
      const next = tabs[(tabs.indexOf(trigger)+(event.key==='ArrowLeft'?-1:1)+tabs.length)%tabs.length];
      toggleMenu(next.dataset.menuTrigger);
      next.focus();
      return;
    }
    if (!menu.classList.contains('open')) toggleMenu(menu.dataset.menu);
    const items = [...menu.querySelectorAll('li button:enabled, li select:enabled')].filter(b=>b.getClientRects().length);
    const i = items.indexOf(event.target);
    items[((event.key==='ArrowUp' ? (i<0 ? 0 : i)-1 : i+1)+items.length)%items.length]?.focus();
  };
  for (const trigger of document.querySelectorAll('[data-menu-trigger]')) {
    trigger.onmouseenter = () => {
      const open = document.querySelector('.menu.open');
      if (open && !open.contains(trigger)) toggleMenu(trigger.dataset.menuTrigger);
    };
    trigger.addEventListener('click', (event) => {
      event.stopPropagation();
      toggleMenu(trigger.dataset.menuTrigger);
    });
  }
  for (const button of document.querySelectorAll('.menu-dropdown [data-action]')) {
    button.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      closeMenus();
      handleAction(button.dataset.action);
    });
  }
  document.addEventListener('click', event => {
    if (!event.target.closest?.('.menu')) closeMenus();
  });
}

function bindEvents() {
  el('diagram-filter').onchange = applyRelationshipFilter;
  bindNotes();
  connectors.bind();
  const defaults = el('default-connector-style');
  const connectorKey = 'archgraph.modeler.connector:';
  defaults.value = safeStorageGet(connectorKey) || 'custom';
  if (!defaults.value) defaults.value = 'custom';
  defaults.onchange = () => safeStorageSet(connectorKey, defaults.value);
  bindToolbox();
  el('browser-cancel').onclick = () => el('browser-dialog').close();
  function showProject(project) {
    el('project-panel').hidden = !project;
    el('management-panel').hidden = project;
    el('view-project').setAttribute('aria-pressed', String(project));
    el('view-management').setAttribute('aria-pressed', String(!project));
  }
  el('view-project').onclick = () => showProject(true);
  el('view-management').onclick = () => showProject(false);
  el('browser-fold').onclick = () => {
    const branches = [...el('views').querySelectorAll('details')];
    const open = !branches.some(b => b.open);
    for (const branch of branches) branch.open = open;
    syncFoldButton();
  };
  for (const button of el('browser-actions').querySelectorAll('[data-create]')) {
    button.onclick = () => createInBrowser(browserOwner, button.dataset.create);
  }
  el('appearance-brush').onclick = showAppearance;
  el('quick-link').addEventListener('pointerdown', onConnectPointerDown);
  el('connect-type').addEventListener('change', () => {
    syncRelationTools();
    updateStatusBar();
  });
  const relationshipMenu = el('relationship-menu');
  document.addEventListener('pointerdown', event => {
    if (!relationshipMenu.hidden && !relationshipMenu.contains(event.target)) cancelConnector();
  }, true);
  window.addEventListener('pointercancel', cancelConnector);
  window.addEventListener('blur', () => {
    if (state.dragConnect || !relationshipMenu.hidden) cancelConnector();
  });
  relationshipMenu.addEventListener('keydown', event => {
    if (!['ArrowDown', 'ArrowUp'].includes(event.key)) return;
    event.preventDefault();
    const items = Array.from(relationshipMenu.querySelectorAll('button'));
    const step = event.key === 'ArrowDown' ? 1 : -1;
    items[(items.indexOf(document.activeElement) + step + items.length) % items.length]?.focus();
  });
  el('browser-tab').onclick = toggleLeftPanel;
  el('hide-inspector').onclick = toggleRightPanel;
  el('map-in').onclick = zoomInCanvas;
  el('map-out').onclick = zoomOutCanvas;
  el('map-fit').onclick = fitCanvas;
  el('map-scale').oninput = event => {
    zoomCanvas(0, Number(event.target.value) / 100);
  };
  bindOverview(el('overview'));
  new ResizeObserver(drawOverview).observe(el('overview'));
  new ResizeObserver(updateCanvasChrome).observe(el('graph-container'));
  el('diagram-quick-switch').addEventListener('change', (event) => {
    if (event.target.value) chooseDiagram(event.target.value, { record: true });
  });
  el('save-status').addEventListener('click', () => {
    if (noteDrafts.has(notesOwner()?.key)) return saveNotes();
    if (!state.dirty && noteDrafts.size) {
      const [kind, guid, key] = JSON.parse(noteDrafts.keys().next().value);
      if (kind === 'diagram') chooseDiagram(guid);
      else if (kind === 'package') el('views').querySelector('[data-id="' + CSS.escape(guid) + '"]')?.click();
      else if (kind === 'attribute') selectAttribute(guid, findElement(guid)?.attributes.find(a => attrKey(a) === key));
      else selectObject(kind, guid);
      if (noteDrafts.has(notesOwner()?.key)) focusField('shared-notes', 'right');
      else toast('草稿所属对象已删除，可撤销删除后查看', 'info');
      return;
    }
    if (state.dirty) {
      if (!el('props-form').hidden && !el('btn-save-prop').disabled) el('props-form').requestSubmit();
      else if (!el('btn-save-diagram').disabled) el('btn-save-diagram').click();
      else toast('当前没有可保存的表单', 'info');
    } else {
      toast('所有修改已自动保存到 .qea', 'info');
    }
  });

  el('context-menu').onkeydown = event => {
    if (!['ArrowDown','ArrowUp'].includes(event.key) || event.target.tagName==='SELECT') return;
    event.preventDefault();
    event.stopPropagation();
    const panel = event.target.closest('[role=menu]');
    const items = [...panel.querySelectorAll('button:enabled')].filter(b=>b.closest('[role=menu]')===panel);
    const i = items.indexOf(event.target);
    const next = event.key==='ArrowUp' ? (i<0 ? 0 : i)-1 : i+1;
    items[(next+items.length)%items.length]?.focus();
  };
  el('model-search').addEventListener('input', (event) => renderSearchResults(event.target.value));
  el('model-search').addEventListener('focus', (event) => { if (event.target.value) renderSearchResults(event.target.value); });
  el('model-search').addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      const first = el('search-results').querySelector('button[data-search-kind]');
      if (first) { event.preventDefault(); first.click(); }
    } else if (event.key === 'Escape') {
      closeSearchResults();
      event.target.blur();
    }
  });

  el('btn-create-diagram').addEventListener('click', () => {
    const name = el('new-diagram-name').value.trim();
    if (!name) return fieldError('请输入视图名称', 'new-diagram-name');
    const guid = newEaGuid();
    const packageGuid = el('new-diagram-package').value || rootPackageGuid();
    state.pendingDiagramGuid = guid;
    runCommand({
      label: `新建视图 ${name}`,
      fieldId: 'new-diagram-name',
      forward: [{
        type: 'addDiagram',
        packageGuid,
        diagram: {
          ea_guid: guid,
          name,
          type: el('new-diagram-type').value || 'Logical',
          description: el('new-diagram-desc').value,
        },
      }],
      inverse: [{ type: 'removeDiagram', guid }],
    }).then((result) => {
      if (!result) state.pendingDiagramGuid = null;
      else el('new-diagram-name').value = '';
    });
  });
  el('btn-save-diagram').addEventListener('click', () => {
    const diagram = state.currentDiagram;
    if (!diagram) return feedback('请先选择一个视图', 'error');
    const name = el('diagram-name').value.trim();
    if (!name) return fieldError('视图名称不能为空', 'diagram-name');
    const patch = {};
    const inverse = {};
    if (name !== (diagram.name || diagram.view_name || '')) { patch.name = name; inverse.name = diagram.name || diagram.view_name || ''; }
    const type = el('diagram-type').value;
    const previous = (state.schema.mdg && diagram.stereotype) || diagram.type || 'Logical';
    if (type && type !== previous) { patch.type = type; inverse.type = previous; }
    const key = noteKey('diagram', diagramLocator(diagram), null);
    const description = noteDrafts.get(key) ?? (diagram.description || '');
    if (description !== (diagram.description || '')) { patch.description = description; inverse.description = diagram.description || ''; }
    if (!Object.keys(patch).length) return feedback('没有需要保存的修改');
    const locator = diagramLocator(diagram);
    runCommand({
      label: `更新视图 ${name}`,
      fieldId: 'diagram-name', noteKey: key,
      forward: [{ type: 'updateDiagram', guid: locator, patch }],
      inverse: [{ type: 'updateDiagram', guid: locator, patch: inverse }],
    });
  });
  el('btn-delete-diagram').addEventListener('click', () => {
    const diagram = state.currentDiagram;
    if (!diagram) return feedback('请先选择一个视图', 'error');
    if (diagram.provenance === 'canonical-projection') return feedback('canonical 投影视图只读，不能删除', 'error');
    if (typeof window.confirm === 'function' && !window.confirm(`确定删除视图“${diagram.name || diagram.view_name}”吗？（可撤销）`)) return;
    const command = buildDeleteDiagramCommand(diagram);
    const locator = diagramLocator(diagram);
    state.currentDiagram = state.model.diagrams.find((entry) => diagramLocator(entry) !== locator) || null;
    state.selection = null;
    state.multiSelection = [];
    state.needFit = true;
    runCommand(command);
  });

  el('btn-add-member').addEventListener('click', () => {
    if (!state.currentDiagram) return feedback('请先选择一个视图', 'error');
    const guid = el('member-add-select').value;
    if (!guid) return feedback('请选择要添加的元素', 'error');
    placeExistingElement(guid, nextGeometry());
  });
  el('btn-add-link').addEventListener('click', () => {
    if (!state.currentDiagram) return feedback('请先选择一个视图', 'error');
    const guid = el('link-add-select').value;
    if (!guid) return feedback('请选择要添加的关系', 'error');
    const locator = diagramLocator(state.currentDiagram);
    state.pendingSelection = { kind: 'relationship', eaGuid: guid };
    runCommand({
      label: '添加关系到视图',
      forward: [{ type: 'addExistingRelationshipToDiagram', diagramGuid: locator, guid }],
      inverse: [{ type: 'removeExistingRelationshipFromDiagram', diagramGuid: locator, guid }],
    }).then(() => { state.pendingSelection = null; });
  });

  el('close-history').onclick = () => el('history-pane').classList.remove('shown');
  el('close-trace').onclick = () => el('trace-pane').classList.remove('shown');
  el('close-tests').onclick = () => el('tests-pane').classList.remove('shown');
  el('close-attributes').onclick = () => el('attributes-pane').classList.remove('shown');
  el('action-close').onclick = () => el('model-action').close();
  el('create-element-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const name = el('new-el-name').value.trim();
    const type = el('new-el-type').value;
    if (!name) return fieldError('元素名称不能为空', 'new-el-name');
    if (!type) return fieldError('请选择元素类型', 'new-el-type');
    const ok = await createElement(name, type, el('new-el-desc').value);
    if (ok) {
      el('model-action').close();
      el('new-el-name').value = '';
      el('new-el-desc').value = '';
    }
  });
  el('new-rel-source').addEventListener('change', filterNewRelation);
  el('new-rel-target').addEventListener('change', filterNewRelation);
  el('create-relationship-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const source = el('new-rel-source').value;
    const target = el('new-rel-target').value;
    const type = el('new-rel-type').value;
    if (!source) return fieldError('请选择关系的起点', 'new-rel-source');
    if (!target) return fieldError('请选择关系的终点', 'new-rel-target');
    if (!type) return fieldError('请选择关系类型', 'new-rel-type');
    const ok = await createRelationship(source, target, type, el('new-rel-name').value.trim() || type);
    if (ok) {
      el('model-action').close();
      el('new-rel-name').value = '';
    }
  });
  el('props-form').addEventListener('submit', savePropertyForm);
  el('btn-delete-prop').addEventListener('click', deleteSelected);
  el('btn-add-to-view').addEventListener('click', addSelectedToView);
  el('btn-remove-from-view').addEventListener('click', () => {
    const sel = state.selection;
    if (!sel) return;
    if (sel.kind === 'element') removeElementFromView(sel.eaGuid);
    else removeRelationshipFromView(sel.eaGuid);
  });

  for (const node of document.querySelectorAll('#props-form input, #props-form select, #props-form textarea')) {
    if (node.id === 'prop-kind' || node.id === 'connector-style') continue;
    const onEdit = () => {
      if (node.classList.contains('invalid')) {
        node.classList.remove('invalid');
        node.removeAttribute('aria-invalid');
      }
      markDirty();
    };
    node.addEventListener('input', onEdit);
    node.addEventListener('change', onEdit);
  }
  for (const id of ['diagram-name', 'diagram-type']) {
    const node = el(id);
    if (!node) continue;
    const onEdit = () => {
      if (node.classList.contains('invalid')) {
        node.classList.remove('invalid');
        node.removeAttribute('aria-invalid');
      }
      markDirty();
    };
    node.addEventListener('input', onEdit);
    node.addEventListener('change', onEdit);
  }
  for (const id of ['new-el-name', 'new-el-type', 'new-rel-source', 'new-rel-target', 'new-rel-type', 'new-diagram-name', 'model-search']) {
    const node = el(id);
    if (!node) continue;
    node.addEventListener('input', () => {
      if (node.classList.contains('invalid')) {
        node.classList.remove('invalid');
        node.removeAttribute('aria-invalid');
      }
    });
  }

  const container = el('graph-container');
  // A blank click may not emit a MaxGraph selection event when the tree held focus.
  container.addEventListener('click', event => {
    if (!inspectorTarget || state.connectMode || event.shiftKey || event.ctrlKey || event.metaKey) return;
    const hit = vertexGuidAtPoint(event.clientX, event.clientY);
    if (hit) selectObject('element', hit);
    else if (!event.target.closest('[data-modeler-guid]')) clearSelection();
  });
  container.addEventListener('pointerdown', onConnectPointerDown, true);
  el('canvas-wrap').addEventListener('pointerdown', beginCanvasGesture, true);
  container.addEventListener('pointermove', event => {
    if (!event.buttons && !state.canvasGesture) resizeCursor(resizeHit(event));
  });
  container.addEventListener('pointerleave', () => { if (!state.canvasGesture) resizeCursor(null); });
  container.addEventListener('lostpointercapture', cancelCanvasGesture);
  window.addEventListener('pointercancel', cancelCanvasGesture, true);
  window.addEventListener('blur', cancelCanvasGesture);
  window.addEventListener('pointermove', onConnectPointerMove, true);
  window.addEventListener('pointerup', onConnectPointerUp, true);
  window.addEventListener('pointermove', moveCanvasGesture, true);
  window.addEventListener('pointerup', finishCanvasGesture, true);

  container.addEventListener('contextmenu', (event) => {
    event.preventDefault();
    const node = event.target && event.target.closest ? event.target.closest('[data-modeler-guid], [data-connector-label]') : null;
    let kind = null;
    let guid = null;
    if (node) {
      kind = node.getAttribute('data-modeler-kind') || 'element';
      guid = node.dataset.modelerGuid || node.dataset.connectorLabel;
    } else {
      const hitGuid = vertexGuidAtPoint(event.clientX, event.clientY);
      if (hitGuid) {
        kind = 'element';
        guid = hitGuid;
      }
    }
    if (kind && guid) {
      selectObject(kind, guid, { selectCell: kind === 'relationship' });
      openContextMenu(event.clientX, event.clientY, { kind, guid });
    } else {
      openContextMenu(event.clientX, event.clientY, null);
    }
  });
  el('tree').addEventListener('contextmenu', (event) => {
    const item = event.target && event.target.closest ? event.target.closest('.tree-item') : null;
    if (!item) return;
    event.preventDefault();
    selectObject(item.dataset.kind, item.dataset.guid, { focus: false });
    openContextMenu(event.clientX, event.clientY, { kind: item.dataset.kind, guid: item.dataset.guid });
  });

  document.addEventListener('click', (event) => {
    if (!event.target.closest || !event.target.closest('#context-menu')) hideContextMenu();
    if (!event.target.closest || !event.target.closest('#search-box')) closeSearchResults();
  });
  el('dialog-close').addEventListener('click', closeDialog);
  el('dialog-backdrop').addEventListener('click', (event) => { if (event.target === el('dialog-backdrop')) closeDialog(); });

  window.addEventListener('keydown', event => {
    if (!event.ctrlKey || !event.shiftKey || event.altKey || event.key.toLowerCase()!=='i') return;
    event.preventDefault();
    event.stopPropagation();
    if (!event.repeat && !document.querySelector('dialog[open]') && el('dialog-backdrop').hidden) openVisibleRelations();
  },true);
  bindSplitter('split-left', 'left');
  bindSplitter('split-right', 'right');

  window.addEventListener('keydown', (event) => {
    const tag = (event.target && event.target.tagName) || '';
    const editing = /^(INPUT|TEXTAREA|SELECT)$/.test(tag) || event.target?.isContentEditable;
    if (el('studio-dialog').open || event.target.closest?.('#studio-pane') || el('env-dialog').open || el('test-dialog').open || el('visibility-dialog').open || el('mdg-dialog').open || el('project-dialog').open || el('model-action').open || el('usage-dialog').open || el('appearance-dialog').open || el('nested-dialog').open || el('route-dialog').open || el('attribute-dialog').open || el('browser-dialog').open || (!relationshipMenu.hidden && event.key !== 'Escape')) return;
    if (document.querySelector('.audit-dialog[open], #audit-visual-dialog[open]')) return;
    if ((!el('sql-search').hidden || !el('audit-page').hidden) && !((event.ctrlKey || event.metaKey) && event.key.toLowerCase()==='f')) {
      const key = event.key.toLowerCase();
      const usage = event.ctrlKey && !event.altKey && key==='u';
      const reveal = event.altKey && !event.ctrlKey && key==='g';
      if (!event.shiftKey && (usage || reveal) && el('dialog-backdrop').hidden) {
        event.preventDefault();
        const guid = el('audit-page').hidden ? projectSearch.selectedGuid() : audit.selectedGuid();
        if (guid && !state.busy && !event.repeat) {
          if (usage) openElementUsage(guid);
          else findInProject(guid);
        }
      }
      if (event.key==='Escape') { closeMenus(); closeSearchResults(); hideContextMenu(); }
      return;
    }
    if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'c' &&
        !editing && !event.target.isContentEditable && !inspectorTarget && el('dialog-backdrop').hidden &&
        window.getSelection()?.isCollapsed && state.graph && state.selection) {
      const cells = state.graph.getSelectionCells();
      if (cells.length && diagramContains(state.selection.kind,state.selection.eaGuid)) {
        event.preventDefault();
        if (!event.repeat) copyDiagramImage(state.graph,cells);
        return;
      }
    }
    if (event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && event.key.toLowerCase() === 'g' &&
        !editing && !event.target.isContentEditable && !inspectorTarget && el('dialog-backdrop').hidden &&
        state.selection?.kind === 'element' && diagramContains('element',state.selection.eaGuid)) {
      event.preventDefault();
      if (!event.repeat && !state.busy) findInProject(state.selection.eaGuid);
      return;
    }
    if (event.ctrlKey && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'u' &&
        !editing && !event.target.isContentEditable && state.selection?.kind === 'element' &&
        !inspectorTarget && el('dialog-backdrop').hidden) {
      event.preventDefault();
      if (!state.busy && !event.repeat) openElementUsage(state.selection.eaGuid);
      return;
    }
    if ((!editing || event.target.id === 'connector-style') && connectors.keydown(event)) { event.preventDefault(); return; }
    if (event.key === 'Escape') {
      if (document.querySelector('.menu.open')) { closeMenus(); return; }
      if (state.canvasGesture) { event.preventDefault(); cancelCanvasGesture(); return; }
      if (state.dragConnect || !relationshipMenu.hidden) { event.preventDefault(); cancelConnector(); return; }
      if (!el('dialog-backdrop').hidden) { event.preventDefault(); closeDialog(); return; }
      if (!el('context-menu').hidden) { event.preventDefault(); hideContextMenu(); return; }
      if (!el('search-results').hidden) { closeSearchResults(); return; }
      if (editing && event.target.id !== 'diagram-filter') { event.target.blur(); return; }
      handleAction('escape');
      return;
    }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') {
      event.preventDefault();
      handleAction('search');
      return;
    }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
      event.preventDefault();
      el('save-status').click();
      return;
    }
    if (editing) return;
    if (event.ctrlKey || event.metaKey) {
      if (event.key.toLowerCase() === 'z' && !event.shiftKey) { event.preventDefault(); undo(); }
      else if (event.key.toLowerCase() === 'y' || (event.key.toLowerCase() === 'z' && event.shiftKey)) { event.preventDefault(); redo(); }
      return;
    }
    if (event.key === 'Delete' || event.key === 'Backspace') {
      event.preventDefault();
      if (el('tests-pane').contains(event.target)) return;
      const sel = state.selection;
      if (!event.ctrlKey && !event.metaKey && sel?.kind==='relationship') {
        if (!diagramContains('relationship',sel.eaGuid)) return;
        if (state.currentDiagram.provenance==='canonical-projection') return feedback('当前图只读','info');
        return removeRelationshipFromView(sel.eaGuid);
      }
      deleteSelected();
      return;
    }
    if (event.key === '?') { event.preventDefault(); handleAction('shortcuts'); return; }
    if (event.key.toLowerCase() === 'f') { event.preventDefault(); fitCanvas(); return; }
  });
}

// Workspace preferences belong to this browser, never to the QEA model.
let syncDocks;
let resetDockLayout;
function installDocks() {
  const root = el('workspace');
  const desktop = matchMedia('(min-width: 901px)');
  const key = 'archgraph.modeler.docks.v1';
  const sides = ['left', 'right', 'top', 'bottom'];
  const panels = [
    ['left', '浏览器', 'left'], ['right', '特性', 'right'],
    ['trace-pane', '追溯', 'right', true],
    ['history-pane', '历史', 'right', true],
    ['studio-pane','AI 助手','right'],
    ['attributes-pane', '特征', 'bottom'],
    ['tests-pane', '测试', 'bottom', true],
    ['overview-pane', 'Pan & Zoom', 'right'],
    ['notes-pane', '注释', 'right'], ['toolbox', '工具箱', 'home'],
  ];
  function make(parent, tag, cls) {
    const node = document.createElement(tag);
    node.className = cls;
    parent.append(node);
    return node;
  }
  const slots = {}, rails = {};
  for (const side of sides) {
    slots[side] = make(root, 'div', 'dock-stack ' + side);
    rails[side] = make(root, 'div', 'dock-edge ' + side);
  }
  const preview = make(root, 'div', 'dock-preview');
  preview.hidden = true;
  let saved;
  try { saved = JSON.parse(safeStorageGet(key)); } catch { /* defaults */ }
  const layout = {};
  let open, timer;
  function close() {
    clearTimeout(timer);
    open?.classList.remove('peek');
    open = null;
  }
  function later() {
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (!open || open.matches(':hover') || open.contains(document.activeElement)) return;
      close();
    }, 320);
  }
  function save() {
    remember();
    syncDocks();
  }
  const compass = make(root, 'div', 'dock-compass');
  compass.hidden = true;
  function guides(parent, cls) {
    return sides.map((side, i) => {
      const node = make(parent, 'span', cls);
      node.dataset.direction = side;
      node.textContent = ['◀','▶','▲','▼'][i];
      node.hidden = true;
      return node;
    });
  }
  const inner = guides(compass, 'dock-inner'), outer = guides(root, 'dock-outer');
  const clamp = (n, min, max) => Math.max(min, Math.min(n, max));
  function remember() { safeStorageSet(key, JSON.stringify(layout)); }
  const directions = { left:'左侧', right:'右侧', top:'顶部', bottom:'底部' };
  let level = 40;
  function raise(pane) {
    if (level >= 90) {
      level = 40;
      [...root.querySelectorAll('.floating')].sort((a,b) => a.style.zIndex - b.style.zIndex)
        .forEach(p => { p.style.zIndex = ++level; });
    }
    pane.style.zIndex = ++level;
  }
  function bounded(rect) {
    const w = clamp(rect.w, 190, root.clientWidth), h = clamp(rect.h, 105, root.clientHeight);
    return { w, h, x:clamp(rect.x,0,root.clientWidth-w), y:clamp(rect.y,0,root.clientHeight-h) };
  }
  function position(node, rect) {
    Object.assign(node.style, { left:rect.x+'px', top:rect.y+'px', width:rect.w+'px', height:rect.h+'px' });
  }
  function resize(handle, start, move, rollback) {
    handle.onpointerdown = e => {
      if (e.button) return;
      e.preventDefault();
      const initial = start();
      handle.setPointerCapture(e.pointerId);
      handle.onpointermove = ev => move(initial, ev.clientX-e.clientX, ev.clientY-e.clientY);
      function stop(commit) {
        handle.onpointerup = handle.onpointermove = handle.onlostpointercapture = null;
        window.removeEventListener('keydown', cancel);
        if (commit) remember();
        else rollback(initial);
      }
      function cancel(ev) { if (ev.key === 'Escape') stop(false); }
      window.addEventListener('keydown', cancel);
      handle.onpointerup = () => stop(true);
      handle.onlostpointercapture = () => stop(false);
    };
  }
  // Each local split belongs to the inserted pane. Detaching its anchor promotes
  // the oldest sibling so remaining panes stay in the original region.
  function detach(id) {
    const item = layout[id];
    const children = Object.keys(layout).filter(k => layout[k].target === id)
      .sort((a,b) => layout[a].order-layout[b].order);
    const next = children.shift();
    if (next) {
      Object.assign(layout[next], { side:item.side, target:item.target, order:item.order, ratio:item.ratio });
      for (const child of children) layout[child].target = next;
    }
    delete item.target;
    delete item.float;
  }
  function split(anchor, pane, item) {
    const vertical = ['top','bottom'].includes(item.side);
    const before = ['top','left'].includes(item.side);
    const frame = document.createElement('div');
    frame.className = 'dock-split' + (vertical ? ' vertical' : '');
    if (anchor.parentElement.classList.contains('dock-stack')) {
      const style = getComputedStyle(anchor);
      frame.style.order = style.order;
      frame.style.flexGrow = style.flexGrow;
    }
    anchor.before(frame);
    const divider = make(frame,'div','dock-divider');
    frame.prepend(before ? pane : anchor);
    frame.append(before ? anchor : pane);
    const update = ratio => {
      item.ratio = clamp(ratio,.14,.86);
      const first = before ? item.ratio : 1-item.ratio;
      frame.style[vertical ? 'gridTemplateRows' : 'gridTemplateColumns'] =
        first+'fr 5px '+(1-first)+'fr';
    };
    update(item.ratio);
    resize(divider, () => item.ratio, (value,dx,dy) => {
      const delta = vertical ? dy/frame.clientHeight : dx/frame.clientWidth;
      update(value + (before ? delta : -delta));
    }, update);
  }
  function drag(title, item, pane) {
    title.onpointerdown = e => {
      if (e.button || e.target.closest('button') || !desktop.matches) return;
      const start = root.getBoundingClientRect(), box = pane.getBoundingClientRect();
      const w = item.float?.w || clamp(box.width,280,420);
      const h = item.float?.h || clamp(box.height,220,360);
      const offset = clamp(e.clientX-box.left, 12, w-25);
      let drop;
      title.setPointerCapture(e.pointerId);
      title.onpointermove = ev => {
        if (!drop && Math.hypot(ev.clientX-e.clientX,ev.clientY-e.clientY)<6) return;
        clearTimeout(timer);
        const x = ev.clientX-start.left, y = ev.clientY-start.top;
        const distances = [x,start.width-x,y,start.height-y];
        const near = Math.min(...distances);
        const edge = near >= 0 && near <= 36 ? sides[distances.indexOf(near)] : null;
        const target = [ ...items.map(i => i.pane), el('document') ].find(p => {
          if (p === pane || p.classList.contains('floating') || p.classList.contains('flyout') ||
              (p.id === 'toolbox' && p.parentElement.id === 'document')) return false;
          const r = p.getBoundingClientRect();
          return r.width && r.height && ev.clientX>=r.left && ev.clientX<r.right && ev.clientY>=r.top && ev.clientY<r.bottom;
        });
        const r = target?.getBoundingClientRect() || start;
        const cx = r.left-start.left+r.width/2, cy = r.top-start.top+r.height/2;
        compass.hidden = !target || !!edge;
        compass.style.left = cx+'px';
        compass.style.top = cy+'px';
        const hit = inner.find(node => {
          const dx = x-cx, dy = y-cy;
          const [u,v] = ['top','bottom'].includes(node.dataset.direction) ? [dy,dx] : [dx,dy];
          const sign = ['top','left'].includes(node.dataset.direction) ? -1 : 1;
          return Math.abs(v)<=14 && Math.abs(u*sign-28)<=14;
        });
        const local = !compass.hidden && hit?.dataset.direction;
        const side = edge || local;
        for (const node of [...inner,...outer]) {
          node.hidden = false;
          node.classList.toggle('hot', node.dataset.direction === side && (edge ? outer : inner).includes(node));
        }
        preview.hidden = false;
        preview.classList.toggle('free', !side);
        preview.dataset.target = local ? target.id : edge ? 'workspace' : '';
        const rect = bounded({ x:x-offset, y:y-12, w, h });
        if (!side) {
          drop = { float:rect };
          position(preview,rect);
          preview.textContent = '悬浮窗口';
          return;
        }
        const region = edge ? start : r;
        const horizontal = side === 'left' || side === 'right';
        const ratio = local ? (target.id === 'document' ? .32 : .5) : .26;
        const width = region.width*(horizontal ? ratio : 1);
        const height = region.height*(horizontal ? 1 : ratio);
        position(preview, { w:width, h:height,
          x:region.left-start.left+(side==='right' ? region.width-width : 0),
          y:region.top-start.top+(side==='bottom' ? region.height-height : 0) });
        preview.textContent = (local ? (target.id === 'document' ? '画布' : panels.find(p => p[0]===target.id)[1]) : '工作区') + ' · ' + directions[side];
        drop = { side, target:local ? target.id : undefined, ratio, order:Date.now() };
      };
      function cancel() {
        compass.hidden = preview.hidden = true;
        outer.forEach(node => { node.hidden = true; });
        title.onpointermove = title.onpointerup = title.onlostpointercapture = null;
        window.removeEventListener('keydown', escape);
      }
      function escape(ev) { if (ev.key === 'Escape') cancel(); }
      window.addEventListener('keydown', escape);
      title.onlostpointercapture = cancel;
      title.onpointerup = () => {
        cancel();
        if (!drop) return;
        detach(pane.id);
        Object.assign(item,drop,{ auto:false });
        save();
        if (item.float) raise(pane);
      };
    };
  }
  const items = panels.map(([id, name, home, autoHide = false]) => {
    const pane = el(id);
    const marker = document.createComment(id);
    pane.before(marker);
    const title = pane.querySelector('h2.dock, header');
    if (id === 'right') pane.prepend(title);
    title.classList.add('dock-title');
    title.title = '拖动悬浮，移至蓝色方向键停靠，Esc 取消';
    const pin = make(title, 'button', 'dock-pin');
    pin.innerHTML = '<svg width="15" height="15" viewBox="0 0 16 16" stroke="currentColor" fill="none"><path d="M4 2h8M5 2v6l-2 2h10l-2-2V2M8 10v5"/></svg>';
    const tab = make(root, 'button', 'dock-tab');
    tab.dataset.reveal = id;
    tab.textContent = name;
    const item = layout[id] = {
      side: sides.includes(saved?.[id]?.side) ? saved[id].side : home,
      auto: saved?.[id]?.auto ?? autoHide,
    };
    const prior = saved?.[id];
    if (!prior && id==='studio-pane') item.float={x:root.clientWidth-428,y:8,w:414,h:Math.max(400,root.clientHeight-18)};
    if (!prior && id === 'attributes-pane') Object.assign(item, { target:'document', ratio:.21, order:0 });
    if (prior?.float && ['x','y','w','h'].every(k => Number.isFinite(prior.float[k]))) item.float = prior.float;
    else if (prior?.target === 'document' || panels.some(p => p[0] === prior?.target && p[0] !== id)) {
      Object.assign(item, { target:prior.target, order:Number(prior.order)||0, ratio:Number(prior.ratio)||.5 });
    }
    const grip = make(pane,'div','dock-resize');
    const resizeFloat = rect => { item.float = bounded(rect); position(pane,item.float); };
    resize(grip, () => item.float, (rect,dx,dy) => resizeFloat({ ...rect,
      w:Math.min(rect.w+dx,root.clientWidth-rect.x), h:Math.min(rect.h+dy,root.clientHeight-rect.y) }), resizeFloat);
    pane.addEventListener('pointerdown', () => { if (item.float) raise(pane); },true);
    pin.onclick = () => {
      item.auto = !item.auto;
      if (item.auto && item.side === 'home') item.side = 'left';
      save();
    };
    tab.onmouseenter = tab.onclick = () => {
      close();
      open = pane;
      pane.classList.add('peek');
    };
    tab.onmouseleave = pane.onmouseleave = pane.onfocusout = later;
    pane.onmouseenter = () => clearTimeout(timer);
    drag(title, item, pane);
    return { id, pane, marker, pin, tab, item, home, autoHide };
  });
  document.addEventListener('pointerdown', e => {
    if (open && !open.contains(e.target) && !e.target.closest('.dock-tab')) close();
  }, true);
  document.addEventListener('keydown', e => { if (e.key === 'Escape') close(); });
  syncDocks = () => {
    close();
    for (const frame of [...root.querySelectorAll('.dock-split')].reverse()) {
      frame.replaceWith(...[...frame.children].filter(n => !n.classList.contains('dock-divider')));
    }
    root.classList.toggle('docking', desktop.matches);
    for (const { pane, marker, pin, tab, item } of items) {
      const { side, auto } = item;
      const floating = desktop.matches && item.float && !auto;
      const home = !desktop.matches || (side === 'home' && !floating && !item.target);
      if (pane.classList.contains('floating') && !floating) {
        for (const prop of ['width','height','left','top','z-index']) pane.style.removeProperty(prop);
      }
      pane.classList.toggle('floating', Boolean(floating));
      const visible = !pane.hidden && !pane.classList.contains('collapsed');
      tab.remove();
      pane.classList.toggle('flyout', !home && auto);
      pane.dataset.side = side;
      pin.title = pin.ariaLabel = auto ? '固定' : '取消固定（自动隐藏）';
      pin.setAttribute('aria-pressed', String(!auto));
      if (floating) {
        if (pane.parentNode !== root) root.append(pane);
        position(pane,bounded(item.float));
      } else if (home) {
        if (marker.nextSibling !== pane) marker.after(pane);
      } else if (auto) {
        if (pane.parentNode !== root) root.append(pane);
        if (visible) rails[side].append(tab);
      } else if (pane.parentNode !== slots[side]) slots[side].append(pane);
    }
    if (desktop.matches) {
      const local = items.filter(({ item }) => item.target && !item.auto).sort((a,b) => a.item.order-b.item.order);
      for (const { pane, item } of local) {
        if (pane.hidden || pane.classList.contains('collapsed')) continue;
        const anchor = el(item.target);
        if (anchor.hidden || anchor.classList.contains('collapsed') || anchor.classList.contains('flyout') ||
            anchor.classList.contains('floating') || anchor.contains(pane) || pane.contains(anchor)) continue;
        split(anchor,pane,item);
      }
    }
    for (const side of sides) {
      const used = [...slots[side].children].some(p => !p.hidden && !p.classList.contains('collapsed'));
      root.classList.toggle('has-' + side, used);
      root.style.setProperty('--rail-' + side, rails[side].childElementCount ? '25px' : '0px');
    }
    requestAnimationFrame(() => state.graph?.sizeDidChange());
  };
  new ResizeObserver(() => {
    for (const { item, pane } of items) if (pane.classList.contains('floating')) position(pane,bounded(item.float));
  }).observe(root);
  resetDockLayout = () => {
    for (const { item, home, autoHide } of items) {
      for (const field of Object.keys(item)) delete item[field];
      Object.assign(item, { side: home, auto: autoHide });
      if (item === layout['attributes-pane']) Object.assign(item, { target:'document', ratio:.21, order:0 });
    }
    for (const side of ['left','right']) document.documentElement.style.removeProperty('--' + side + '-width');
    safeStorageSet('archgraph.modeler.sizes', '{}');
    applyPanelState({ leftCollapsed: false, rightCollapsed: false });
    save();
  };
  desktop.addEventListener('change', syncDocks);
  syncDocks();
}


function missingMessage(data) {
  const missing = [...data.missing,...data.unknownDiagrams];
  return [data.blocked ? '缺少必需技术，项目只读。' : '',
    missing.length ? '未加载的 Profile 或图类型：' + missing.join('、') : ''].filter(Boolean).join('\n');
}

function renderProfileUsage(data) {
  const usage = el('mdg-usage');
  usage.replaceChildren();
  function line(label) {
    const node = document.createElement('div');
    node.textContent = label;
    usage.append(node);
    return node;
  }
  if (data.required.length) line('项目要求的技术 · ' + data.required.join('、'));
  if (data.explicit.length) line('模型明确引用的 Profile · ' + data.explicit.join('、'));
  for (const match of data.inferred) {
    const active = data.rows.some(r=>r.id===match.technology && r.mode!=='disabled' && !r.error);
    const row = line('匹配到的 Profile · ' + match.profile + (active ? '' : '（未启用）'));
    const counts = document.createElement('small');
    counts.textContent = [match.elements + ' 个元素',match.relationships + ' 条关系',match.diagrams + ' 张图'].join(' · ');
    counts.title = '按构造型和图类型匹配 · ' + match.technology;
    row.append(counts);
  }
  if (!data.used.length && !data.ambiguous.length) line('模型中暂无可识别的 Profile 引用');
  if (!data.ambiguous.length) return;
  line('以下名称对应多个 Profile，请确认归属。选择仅用于本机识别，不修改 QEA。');
  const kinds = {elements:'元素',relationships:'关系',diagrams:'图'};
  for (const item of data.ambiguous) {
    const row = line(kinds[item.kind] + ' · ' + item.name + ' × ' + item.count);
    const choice = document.createElement('select');
    choice.setAttribute('aria-label','确认 ' + item.name + ' 的 Profile');
    choice.add(new Option('待确认',''));
    for (const {technology,profile} of item.candidates) {
      choice.add(new Option(profile + ' · ' + technology,JSON.stringify([technology,profile])));
    }
    const key = 'mdg.usage.' + JSON.stringify([item.kind,item.namespace,item.name]);
    choice.value = safeStorageGet(key) || '';
    if (choice.selectedIndex < 0) choice.selectedIndex = 0;
    const status = document.createElement('small');
    function update() {
      status.textContent = choice.value ? '已确认 · ' + JSON.parse(choice.value)[1] : '';
    }
    choice.onchange = () => {
      safeStorageSet(key,choice.value);
      update();
      if (state.selection?.kind==='element') renderElementProfile(findElement(state.selection.eaGuid));
    };
    update();
    row.append(choice,status);
  }
}

async function manageTechnologies() {
  const dialog = el('mdg-dialog');
  const list = el('mdg-list');
  const error = el('mdg-error');
  const input = el('mdg-path');
  if (!dialog.open) dialog.showModal();
  el('mdg-close').onclick = () => dialog.close();
  el('mdg-add').onclick = () => update({add:input.value.trim().replace(/^"|"$/g,'')});
  async function update(body) {
    error.textContent = '';
    if (body && (state.busy || state.dirty || noteDrafts.size)) {
      error.textContent = '请先保存模型修改';
      return;
    }
    list.inert = true;
    el('mdg-add').disabled = true;
    try {
      const data = await api('/api/modeler/technologies',body && {
        method:'POST',headers:{'Content-Type':'application/json','X-Modeler-Open':'1'},body:JSON.stringify(body),
      });
      if (body) {
        input.value = '';
        toolboxOverride = null;
        await refresh();
      }
      renderProfileUsage(data);
      el('mdg-warning').textContent = missingMessage(data);
      const installed = el('mdg-installed');
      installed.replaceChildren(new Option('从工作区或 EA 目录选择技术…',''));
      for (const [id,file] of data.available) installed.add(new Option(id,file));
      installed.hidden = !data.available.length;
      installed.onchange = () => { input.value = installed.value; };
      list.replaceChildren();
      for (const tech of data.rows) {
        const row = document.createElement('div');
        row.className = 'mdg-row';
        const title = document.createElement('div');
        title.textContent = (tech.name || tech.id) + '  ' + (tech.version || '') + (tech.local ? ' · 工作区' : '');
        const limits = tech.limited ? '仅支持声明式工具和连接规则，不执行插件或脚本。跳过条目数 ' + tech.skipped : '';
        for (const value of [tech.id,tech.path,tech.error,limits,tech.limited && !tech.hasRules && '未解析到可用连接规则，禁止新建此技术的关系'].filter(Boolean)) {
          const detail = document.createElement('small');
          detail.textContent = value;
          title.append(detail);
        }
        const mode = document.createElement('select');
        mode.setAttribute('aria-label',tech.id);
        mode.add(new Option('已启用','enabled'));
        mode.add(new Option('必需','required'));
        mode.add(new Option('已禁用','disabled'));
        if (!tech.local) mode.add(new Option('移除注册','remove'));
        mode.value = tech.mode;
        if (tech.native) {
          mode.disabled = true;
          title.append(' · 由 EA 项目选项指定');
        }
        mode.onchange = () => {
          const choice = mode.value;
          mode.value = tech.mode;
          update({id:tech.id,mode:choice});
        };
        row.append(title,mode);
        list.append(row);
      }
      if (!data.rows.length) list.textContent = '暂无已注册技术';
    } catch (e) { error.textContent = e.message; }
    finally { list.inert = false; el('mdg-add').disabled = false; }
  }
  return update();
}

const projectHistory = 'archgraph.modeler.projects.v1';
function recentProjects() {
  try {
    return JSON.parse(localStorage.getItem(projectHistory) || '[]')
      .filter(p => p?.projectId && p.workspaceRoot && p.qeaPath);
  } catch { return []; }
}

function projectRequest(action, target, workspaceRoot) {
  return api('/api/modeler/projects/' + action, {
    method:'POST', headers:{'Content-Type':'application/json','X-Modeler-Open':'1'},
    body:JSON.stringify({path:target, workspaceRoot}),
  });
}

function showProjects(message = '') {
  const dialog = el('project-dialog');
  const input = el('project-path');
  const error = el('project-error');
  const separate = el('project-new-tab');
  const files = el('project-files');
  const recent = el('project-recent');
  const submit = el('project-open');
  files.replaceChildren();
  recent.replaceChildren();
  input.value = state.info?.workspaceRoot || '';
  error.textContent = message;
  separate.checked = false;
  let pending = false;
  function row(list, label, action) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = label;
    button.onclick = action;
    list.append(button);
  }
  async function browse(target) {
    error.textContent = '';
    try {
      const {dir,parent,entries} = await projectRequest('browse', target);
      input.value = dir;
      files.replaceChildren();
      if (dir !== parent) row(files, '↑  上一级目录', () => browse(parent));
      for (const entry of entries) {
        row(files, entry.folder ? '▸  ' + entry.name : entry.name, () => {
          if (entry.folder) return browse(entry.path);
          input.value = entry.path;
          submit.focus();
        });
      }
      files.scrollTop = 0;
    } catch (e) { error.textContent = e.message; }
  }
  async function open(target, root) {
    if (pending) return;
    const newTab = separate.checked;
    const blocked = () => !newTab && (state.busy || state.dirty || noteDrafts.size);
    const warning = '请先保存当前修改，或选择在新标签页打开。';
    if (blocked()) { error.textContent = warning; return; }
    pending = submit.disabled = true;
    try {
      let action='open';
      if (!/\.qea$/i.test(target)) {
        const check=await projectRequest('inspect',target);
        if(check.state==='multiple') {
          files.replaceChildren();
          for (const file of check.files) row(files,file,()=>open(file,target));
          error.textContent='请选择要打开的模型。';
          return;
        }
        if(check.state==='partial') throw Error('已有架构或旧版模型，未自动重建。请检查初始化报告或选择已有 QEA。');
        if(check.state==='new') {
          const schema=check.custom?'工作区本体':'默认本体';
          if(!confirm('初始化 '+target+' ？\n使用'+schema+'生成 QEA、MDG，初始化架构图谱及已配置的检索服务。')) return;
          action='initialize';
          error.textContent='初始化中 · 正在建立模型并校验图谱，请稍候…';
        }
      }
      const project = await projectRequest(action, target, root);
      if (!dialog.open || dialog.onsubmit !== onSubmit) return;
      if (blocked()) { error.textContent = warning; return; }
      const url = '/?project=' + project.projectId;
      if (newTab) {
        if (!window.open(url, '_blank')) throw new Error('请允许此站点打开新标签页');
        dialog.close();
      } else location.assign(url);
    } catch (e) { error.textContent = e.message; }
    finally { pending = submit.disabled = false; }
  }
  function onSubmit(event) {
    event.preventDefault();
    open(input.value.trim().replace(/^"|"$/g,''));
  }
  dialog.onsubmit = onSubmit;
  el('project-browse').onclick = () => browse(input.value.trim());
  el('project-cancel').onclick = () => dialog.close();
  for (const p of recentProjects()) row(recent, p.qeaPath, () => open(p.qeaPath,p.workspaceRoot));
  if (document.body.classList.contains('choosing-project')) dialog.show();
  else dialog.showModal();
  input.select();
}

async function environmentRequest(body={}) {
  const headers={'Content-Type':'application/json','X-Modeler-Open':'1'};
  if (projectId) headers['X-Modeler-Project']=projectId;
  const response=await fetch('/api/modeler/environment',{method:'POST',headers,body:JSON.stringify(body),cache:'no-store'});
  const data=await response.json();
  if (!response.ok) throw new Error(data.error || '无法访问环境配置');
  return data;
}

function updateEnvironmentWarning(data) {
  const warning=el('env-warning');
  warning.textContent=!data || data.blocked || data.warnings.length ? '环境配置需检查' :
    data.missing ? '环境配置缺少 '+data.missing+' 项' : '';
  warning.hidden=!warning.textContent;
}

let openEnvironment;
function setupEnvironment() {
  const dialog=el('env-dialog'), list=el('env-fields'), message=el('env-message');
  const save=el('env-save'), reload=el('env-reload'), close=el('env-close');
  let current, busy=false;
  function pending(value) {
    busy=value;
    close.disabled=reload.disabled=value;
    save.disabled=value || !current || Boolean(current.blocked);
    list.inert=value;
  }
  function preview() {
    let missing=0, changed=0;
    for (const field of current.fields) {
      const input=el('env-'+field.key);
      const dirty=input.value!==field.value;
      const absent=field.required && !field.process && !(field.secret && field.configured) &&
        !(input.value.trim() || (!dirty && field.configured));
      const label=input.closest('label');
      const source=label.querySelector('em');
      if (dirty) changed++;
      if (absent) missing++;
      label.toggleAttribute('data-missing',absent || (!dirty && (field.conflict||field.invalid)));
      source.textContent=dirty ? '待保存' : source.dataset.original;
    }
    const status=missing?'缺少 '+missing+' 项必填配置，不影响本地 QEA 建模。':'必填项已填写。';
    el('env-summary').textContent=[current.blocked || status+'  * 为必填项。'+(changed?'  '+changed+' 项待保存。':''),...current.warnings].join('\n');
  }
  function render(data) {
    current=data;
    updateEnvironmentWarning(data);
    list.replaceChildren();
    let group;
    for (const field of data.fields) {
      if (group!==field.group) {
        group=field.group;
        const heading=document.createElement('h3');
        heading.textContent=group;
        if (group==='向量模型') {
          const preset=document.createElement('button');
          preset.type='button';
          preset.textContent='填入 approved 预设';
          preset.onclick=()=>{
            el('env-ARGO_EMBEDDING_PROFILE').value='approved';
            for (const [key,value] of Object.entries(data.defaults)) el('env-'+key).value=value;
            preview();
          };
          heading.append(preset);
        }
        list.append(heading);
      }
      const label=document.createElement('label'), caption=document.createElement('span');
      caption.textContent=field.label+(field.required?' *':'');
      const code=document.createElement('small');
      code.textContent=field.key;
      caption.append(code);
      const input=document.createElement(field.choices?'select':'input');
      input.id='env-'+field.key;
      if (field.choices) {
        input.add(new Option('默认',''));
        for (const option of field.choices) input.add(new Option(option,option));
      } else {
        input.type=field.secret?'password':'text';
        input.autocomplete=field.secret?'new-password':'off';
        input.spellcheck=false;
        input.placeholder=field.secret ? (field.configured?'已保存，输入新值替换':'输入密钥或密码') :
          ({ARGO_NEO4J_DATABASE_URL:'bolt://localhost:7687',ARGO_NEO4J_DATABASE:'默认按工作区推导',
            ARGO_EMBEDDING_BASE_URL:'https://…/v1',ARGO_EMBEDDING_DIMENSIONS:'例如 1536'})[field.key] || '';
      }
      input.value=field.value;
      const source=document.createElement('em');
      source.textContent=(field.conflict?'进程冲突':field.invalid?'格式异常':field.process?'进程已配置':
        field.configured?'用户文件':field.missing?'未配置':'可选')+(field.workspace?' · 工作区同名':'');
      source.dataset.original=source.textContent;
      input.oninput=preview;
      label.append(caption,input,source);
      list.append(label);
    }
    preview();
  }
  async function load() {
    if (busy) return;
    if (!dialog.open) dialog.showModal();
    current=null;
    list.replaceChildren();
    pending(true);
    el('env-summary').textContent='读取本机配置中…';
    message.textContent='';
    try { render(await environmentRequest()); }
    catch (error) { el('env-summary').textContent=error.message; }
    finally { pending(false); }
  }
  openEnvironment=reload.onclick=load;
  close.onclick=()=>dialog.close();
  dialog.oncancel=event=>{if (busy) event.preventDefault();};
  dialog.onclose=()=>{list.replaceChildren(); current=null;};
  el('env-form').onsubmit=async event=>{
    event.preventDefault();
    if (busy || !current || current.blocked) return;
    const changes={};
    for (const field of current.fields) {
      const input=el('env-'+field.key);
      if (input.value!==field.value) changes[field.key]=input.value;
    }
    const keys=Object.keys(changes);
    message.removeAttribute('data-error');
    if (!keys.length) { message.textContent='没有需要保存的变更'; return; }
    if (keys.some(k=>k.endsWith('_URL')) && !confirm('服务地址将改变。后续请求可能向新地址发送已有凭据，请确认地址可信后继续。')) return;
    pending(true);
    try {
      render(await environmentRequest({revision:current.revision,changes}));
      message.textContent='已保存 '+keys.length+' 项，请重启相关 MCP 客户端';
    } catch(error) {
      message.dataset.error='true';
      message.textContent=error.message;
    } finally { pending(false); }
  };
  environmentRequest().then(updateEnvironmentWarning,()=>updateEnvironmentWarning(null));
}

async function initModeler() {
  window.addEventListener('keydown', event => {
    if (event.ctrlKey && event.key.toLowerCase() === 'o') {
      event.preventDefault();
      if (!document.querySelector('dialog[open]')) showProjects();
    }
  });
  projectId = new URLSearchParams(location.search).get('project');
  setupEnvironment();
  bindMenus();
  try {
    const previous = recentProjects().find(p => p.projectId === projectId);
    const current = await api('/api/modeler/projects/current').catch(error => {
      if (!previous) throw error;
      return projectRequest('open',previous.qeaPath,previous.workspaceRoot);
    });
    if (current.choose || new URLSearchParams(location.search).has('choose')) {
      document.body.classList.add('choosing-project');
      state.info = current;
      showProjects();
      el('project-cancel').disabled = true;
      el('project-dialog').oncancel = event => event.preventDefault();
      el('project-dialog').onclose = () => showProjects();
      return;
    }
    if (!current.projectId || (projectId && current.projectId !== projectId)) throw new Error('项目标识不匹配');
    projectId = current.projectId;
    document.title = current.qeaPath + ' — ArchGraph Studio';
    try {
      const history = recentProjects().filter(p => p.projectId !== projectId);
      localStorage.setItem(projectHistory, JSON.stringify([current,...history].slice(0,10)));
    } catch { /* private browser */ }
  } catch (error) {
    document.body.classList.add('choosing-project');
    showProjects(error.message);
    el('project-dialog').onclose = () => location.assign('/');
    return;
  }
  installDocks();
  loadRecentDiagrams();
  const prefs = readPanelPrefs();
  const narrow = window.innerWidth <= 900;
  const showBrowser = new URLSearchParams(location.search).get('browser') === '1';
  const leftCollapsed = !showBrowser && (typeof prefs.leftCollapsed === 'boolean' ? prefs.leftCollapsed : window.innerWidth < 1250);
  const rightCollapsed = typeof prefs.rightCollapsed === 'boolean' ? prefs.rightCollapsed : narrow;
  applyPanelState({ leftCollapsed, rightCollapsed }, false);
  try {
    const sizes = JSON.parse(safeStorageGet('archgraph.modeler.sizes') || '{}');
    if (Number.isFinite(sizes.leftWidth)) document.documentElement.style.setProperty('--left-width', `${Math.max(180, Math.min(520, sizes.leftWidth))}px`);
    if (Number.isFinite(sizes.rightWidth)) document.documentElement.style.setProperty('--right-width', `${Math.max(240, Math.min(640, sizes.rightWidth))}px`);
  } catch { /* ignore */ }
  try {
    const gridPrefs = JSON.parse(safeStorageGet(STORAGE_KEYS.grid) || '{}');
    if (typeof gridPrefs.gridVisible === 'boolean') state.gridVisible = gridPrefs.gridVisible;
    if (typeof gridPrefs.snapToGrid === 'boolean') state.snapToGrid = gridPrefs.snapToGrid;
    if (typeof gridPrefs.guidesEnabled === 'boolean') state.guidesEnabled = gridPrefs.guidesEnabled;
  } catch { /* ignore */ }
  resetGridState();
  projectSearch = installSearch({api,renderSheets:()=>{
    if (!el('sql-search').hidden) el('audit-page').hidden = true;
    renderSheets();
  },navigate:navigateSearchRow,selectRow:selectSearchRow});
  audit = installAudit({
    api,renderSheets,model:()=>state.model,select:selectAuditChange,chooseDiagram,
    syncModel:async revision=>{
      if (!state.model || revision===state.model.modelRevision) return;
      if (state.dirty || noteDrafts.size || state.busy) throw Error('模型已变化，请先复制未保存的编辑再刷新');
      await refresh({showLoading:false,fromAudit:true});
      state.history.undo.length = state.history.redo.length = 0;
      updateHistoryButtons();
    },
    onOpen:()=>{
      if (matchMedia('(max-width:900px)').matches) {
        applyPanelState({leftCollapsed:true,rightCollapsed:true},false);
        el('history-pane').classList.remove('shown');
      }
    },
    navigate:change=>navigateSearchRow(auditTarget(change)),restore:applyAuditRestore
  });
  studio=installStudio({api,state,syncDocks,navigate:navigateSearchRow,
    selection:()=>inspectorTarget?.guid?[inspectorTarget.guid]:state.multiSelection.length?state.multiSelection.map(s=>s.eaGuid):[state.selection?.eaGuid||state.currentDiagram?.ea_guid].filter(Boolean),
    canApply:()=>!state.busy&&!state.dirty&&!noteDrafts.size,
    reload:async()=>{
      await refresh({showLoading:false,fromAudit:true});
      state.history.undo.length=state.history.redo.length=0;
      updateHistoryButtons();audit.schedule();
    }});
  bindEvents();
  setSaveState('saved');
  showLoading(true, '加载模型中…');
  refresh({ showLoading: true }).then(async () => {
    const warning = missingMessage(state.model.technologyWarnings);
    if (warning) feedback(warning + ' 请打开文件 → MDG 技术管理', 'error');
  }).catch((error) => {
    setSaveState('error');
    feedback(`加载失败：${error.message}`, 'error');
  });
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initModeler);
} else {
  initModeler();
}

// Reference markers for acceptance tests: /api/modeler/mutations + /api/modeler/model
export const MODELER_API = { mutations: '/api/modeler/mutations', model: '/api/modeler/model' };
