import '/vendor/maxgraph/maxgraph.js';

'use strict';

const state = {
  info: null,
  model: null,
  tree: null,
  schema: null,
  currentDiagram: null,
  pendingDiagramGuid: null,
  selection: null,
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
  needFit: true,
  resizeHandler: null,
};

const el = (id) => document.getElementById(id);

function feedback(message, kind) {
  const node = el('feedback');
  node.textContent = message || '';
  node.className = kind || '';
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
  const response = await fetch(path, options);
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.error || `HTTP ${response.status}`);
  return payload;
}

function postMutations(mutations) {
  return api('/api/modeler/mutations', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mutations }),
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
}

function renderViews() {
  const list = el('views');
  list.innerHTML = '';
  const packages = (state.tree && state.tree.packages)
    || state.model.packages.map((pkg) => ({ ...pkg, diagrams: [] }));
  for (const pkg of packages) {
    const header = document.createElement('li');
    header.className = 'pkg';
    header.textContent = pkg.name || pkg.ea_guid;
    list.appendChild(header);
    for (const diagram of pkg.diagrams || []) {
      const item = document.createElement('li');
      item.className = 'indent';
      item.dataset.diagramGuid = diagram.ea_guid;
      item.textContent = `${diagram.name || diagram.ea_guid}`;
      const badge = document.createElement('span');
      badge.className = `pill${diagram.provenance === 'canonical-projection' ? ' canonical' : ''}`;
      badge.textContent = diagram.provenance === 'canonical-projection' ? 'canonical' : 'draft';
      item.appendChild(document.createTextNode(' '));
      item.appendChild(badge);
      if (state.currentDiagram && diagramLocator(state.currentDiagram) === diagramLocator(diagram)) item.classList.add('active');
      item.addEventListener('click', () => {
        state.currentDiagram = state.model.diagrams.find((entry) => diagramLocator(entry) === diagramLocator(diagram)) || null;
        state.selection = null;
        state.needFit = true;
        renderViews();
        renderDiagramControls();
        renderSelectors();
        renderMembers();
        renderTree();
        renderProperties();
        renderCanvas();
      });
      list.appendChild(item);
    }
  }
  if (!state.model.diagrams.length) {
    const item = document.createElement('li');
    item.className = 'muted';
    item.textContent = '当前 .qea 没有视图';
    list.appendChild(item);
  }
}

function renderDiagramControls() {
  const diagramTypes = (state.tree && state.tree.diagramTypes) || state.schema.diagramTypes || ['Logical'];
  populateSelect(el('new-diagram-package'), state.model.packages.map((pkg) => ({ value: pkg.ea_guid, label: pkg.name || pkg.ea_guid })));
  populateSelect(el('new-diagram-type'), diagramTypes);
  populateSelect(el('diagram-type'), diagramTypes);
  const diagram = state.currentDiagram;
  const editable = Boolean(diagram && diagram.provenance !== 'canonical-projection');
  for (const id of ['diagram-name', 'diagram-type', 'diagram-desc', 'btn-save-diagram', 'btn-delete-diagram']) {
    el(id).disabled = !editable;
  }
  if (!diagram) {
    el('diagram-name').value = '';
    el('diagram-desc').value = '';
    return;
  }
  el('diagram-name').value = diagram.name || diagram.view_name || '';
  el('diagram-desc').value = diagram.description || '';
  const diagramType = diagram.type || 'Logical';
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

function renderSelectors() {
  populateSelect(el('new-el-type'), state.schema.elementTypes);
  populateSelect(el('new-rel-type'), state.schema.relationshipTypes);
  populateSelect(el('connect-type'), state.schema.relationshipTypes);
  const elements = currentDiagramElements().map((element) => ({ value: element.ea_guid, label: `${element.name} (${element.type})` }));
  const prevSource = el('new-rel-source').value;
  const prevTarget = el('new-rel-target').value;
  populateSelect(el('new-rel-source'), elements, '选择起点');
  populateSelect(el('new-rel-target'), elements, '选择终点');
  if (elements.some((entry) => entry.value === prevSource)) el('new-rel-source').value = prevSource;
  if (elements.some((entry) => entry.value === prevTarget)) el('new-rel-target').value = prevTarget;
  else if (elements.length > 1) el('new-rel-target').selectedIndex = 2;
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
  const linked = new Set(diagram.geometry.links.map((entry) => entry.ea_guid));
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
  for (const link of diagram.geometry.links) {
    const item = document.createElement('li');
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
  if (!diagram.geometry.links.length) linkList.innerHTML = '<li class="muted">暂无连线</li>';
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
    const linked = diagram.geometry.links.map((entry) => findRelationship(entry.ea_guid)).filter(Boolean);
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

function diagramContains(kind, eaGuid) {
  const diagram = state.currentDiagram;
  if (!diagram) return false;
  if (kind === 'element') return (diagram.geometry.elements || []).some((entry) => entry.ea_guid === eaGuid);
  return (diagram.geometry.links || []).some((entry) => entry.ea_guid === eaGuid);
}

function renderProperties() {
  const form = el('props-form');
  const empty = el('properties-empty');
  const banner = el('readonly-banner');
  const sel = state.selection;
  if (!sel) {
    form.hidden = true;
    empty.hidden = false;
    banner.hidden = true;
    return;
  }
  const item = sel.kind === 'element' ? findElement(sel.eaGuid) : findRelationship(sel.eaGuid);
  if (!item) {
    state.selection = null;
    form.hidden = true;
    empty.hidden = false;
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
    el('prop-desc').value = item.description || '';
  } else {
    endpoints.hidden = false;
    elementFields.hidden = true;
    const sourceGuid = item.source_id || (item.source && item.source.ea_guid);
    const targetGuid = item.target_id || (item.target && item.target.ea_guid);
    endpoints.textContent = `起点：${elementLabel(sourceGuid)} → 终点：${elementLabel(targetGuid)}`;
    el('prop-desc').value = item.description || item.statement || '';
  }
  state.selectedTagMap = { ...(item.properties || {}) };
  el('prop-tags').value = formatTags(item.properties);

  const diagramEditable = Boolean(state.currentDiagram && state.currentDiagram.provenance !== 'canonical-projection');
  const member = diagramContains(sel.kind, item.ea_guid);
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
  if (readonly) {
    el('prop-endpoints').textContent = sel.kind === 'relationship' ? el('prop-endpoints').textContent : '';
  }
}

function selectObject(kind, eaGuid, options = {}) {
  state.selection = { kind, eaGuid };
  renderProperties();
  updateTreeSelection();
  if (options.focus) focusCanvasCell(kind, eaGuid);
}

function clearSelection() {
  state.selection = null;
  renderProperties();
  updateTreeSelection();
  if (state.graph) {
    state.syncingSelection = true;
    try { state.graph.clearSelection(); } finally { state.syncingSelection = false; }
  }
}

function focusCanvasCell(kind, eaGuid) {
  if (!state.graph) return;
  const cellId = `${kind === 'element' ? 'n' : 'e'}-${eaGuid}`;
  const cell = state.graph.getDataModel().getCell(cellId);
  if (!cell) return;
  try { state.graph.scrollCellToVisible(cell, true); } catch { /* focus best-effort */ }
  state.syncingSelection = true;
  try { state.graph.setSelectionCell(cell); } finally { state.syncingSelection = false; }
}

function onGraphSelectionChange() {
  if (state.syncingSelection || !state.graph) return;
  const cell = state.graph.getSelectionCell();
  if (!cell) {
    state.selection = null;
    renderProperties();
    updateTreeSelection();
    return;
  }
  const id = String(cell.getId() || '');
  if (id.startsWith('n-')) {
    selectObject('element', id.slice(2));
  } else if (id.startsWith('e-')) {
    selectObject('relationship', id.slice(2));
  } else {
    state.selection = null;
    renderProperties();
    updateTreeSelection();
  }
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

function vertexStyle(element) {
  const canonical = Boolean(element && element.provenance === 'canonical-projection');
  return {
    rounded: 1,
    whiteSpace: 'wrap',
    fillColor: canonical ? '#2c2638' : '#1d3044',
    strokeColor: canonical ? '#b28cff' : '#4da3ff',
    dashed: canonical ? 1 : 0,
    fontColor: '#e6edf3',
    fontSize: 12,
    movable: canonical ? 0 : 1,
    resizable: 0,
  };
}

function edgeStyle(rel) {
  const canonical = Boolean(rel && rel.provenance === 'canonical-projection');
  return {
    edgeStyle: 'orthogonalEdgeStyle',
    rounded: 0,
    endArrow: 'block',
    endFill: 1,
    strokeColor: canonical ? '#b28cff' : '#8fb4d9',
    fontColor: '#9fb0c0',
    fontSize: 10,
    dashed: canonical ? 1 : 0,
  };
}

function renderCanvas() {
  destroyGraph();
  const container = el('graph-container');
  container.innerHTML = '';
  const diagram = state.currentDiagram;
  if (!diagram) {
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
  graph.setPanning(true);
  if (graph.panningHandler) graph.panningHandler.useLeftButtonForPanning = true;
  try {
    lib.InternalEvent.addMouseWheelListener((evt, up) => {
      if (up) graph.zoomIn();
      else graph.zoomOut();
      lib.InternalEvent.consume(evt);
    }, container);
  } catch { /* zoom is optional */ }
  graph.getSelectionModel().addListener(lib.InternalEvent.CHANGE, onGraphSelectionChange);
  graph.addListener(lib.InternalEvent.MOVE_CELLS, () => { handleCellsMoved().catch(() => {}); });
  if (typeof graph.setCellsMovable === 'function') graph.setCellsMovable(!state.connectMode);

  state.diagramRects = new Map();
  state.lastPositions = new Map();
  const dataModel = graph.getDataModel();
  graph.batchUpdate(() => {
    const parent = graph.getDefaultParent();
    for (const placed of diagram.geometry.elements) {
      const element = findElement(placed.ea_guid);
      const rect = normalizeRect(placed.geometry) || { left: 40, top: 140, right: 220, bottom: 60 };
      state.diagramRects.set(placed.ea_guid, rect);
      state.lastPositions.set(placed.ea_guid, { ...rect });
      graph.insertVertex({
        parent,
        id: vertexCellId(placed.ea_guid),
        value: `${(element && element.name) || placed.name || placed.ea_guid}\n${(element && element.type) || ''}`,
        x: rect.left,
        y: -rect.top,
        width: Math.max(20, rect.right - rect.left),
        height: Math.max(20, rect.top - rect.bottom),
        style: vertexStyle(element),
      });
    }
    for (const link of diagram.geometry.links) {
      const rel = findRelationship(link.ea_guid);
      if (!rel) continue;
      const sourceGuid = rel.source_id || (rel.source && rel.source.ea_guid);
      const targetGuid = rel.target_id || (rel.target && rel.target.ea_guid);
      const source = dataModel.getCell(vertexCellId(sourceGuid));
      const target = dataModel.getCell(vertexCellId(targetGuid));
      if (!source || !target) continue;
      const edge = graph.insertEdge({
        parent,
        id: edgeCellId(link.ea_guid),
        value: rel.name || rel.type || '',
        source,
        target,
        style: edgeStyle(rel),
      });
      if (Array.isArray(link.points) && link.points.length) {
        try {
          const geometry = edge.getGeometry();
          if (geometry) geometry.points = link.points.map((point) => ({ x: point.x, y: -point.y }));
        } catch { /* route points are cosmetic */ }
      }
    }
  });

  try {
    const view = graph.getView();
    for (const placed of diagram.geometry.elements) {
      const cell = dataModel.getCell(vertexCellId(placed.ea_guid));
      const cellState = cell && view.getState(cell);
      const node = cellState && cellState.shape && cellState.shape.node;
      if (node) node.setAttribute('data-modeler-guid', placed.ea_guid);
    }
    for (const link of diagram.geometry.links) {
      const cell = dataModel.getCell(edgeCellId(link.ea_guid));
      const cellState = cell && view.getState(cell);
      const node = cellState && cellState.shape && cellState.shape.node;
      if (node) node.setAttribute('data-modeler-guid', link.ea_guid);
    }
  } catch { /* markers are for diagnostics/tests */ }

  state.resizeHandler = () => {
    try { graph.sizeDidChange(); } catch { /* ignore */ }
  };
  window.addEventListener('resize', state.resizeHandler);

  if (state.selection && diagramContains(state.selection.kind, state.selection.eaGuid)) {
    focusCanvasCell(state.selection.kind, state.selection.eaGuid);
  }
  if (state.needFit) {
    state.needFit = false;
    fitCanvas();
  }
  el('canvas-hint').textContent = `${diagram.name || diagram.view_name} · ${diagram.geometry.elements.length} 元素 / ${diagram.geometry.links.length} 关系 · ${diagram.provenance}${state.connectMode ? ' · 拖拽连线模式' : ''}`;
}

function fitCanvas() {
  if (!state.graph) return;
  try {
    const plugin = typeof state.graph.getPlugin === 'function' ? state.graph.getPlugin('fit') : null;
    if (plugin && typeof plugin.fitCenter === 'function') {
      plugin.fitCenter({ margin: 40 });
      return;
    }
    if (plugin && typeof plugin.fit === 'function') {
      plugin.fit({ border: 30 });
    }
  } catch { /* fit is optional */ }
}

async function handleCellsMoved() {
  if (state.suppressMove || !state.currentDiagram || !state.graph) return;
  const diagram = state.currentDiagram;
  const locator = diagramLocator(diagram);
  const dataModel = state.graph.getDataModel();
  const forward = [];
  const inverse = [];
  for (const placed of diagram.geometry.elements) {
    const cell = dataModel.getCell(vertexCellId(placed.ea_guid));
    if (!cell) continue;
    const geometry = cell.getGeometry();
    if (!geometry) continue;
    const previous = state.lastPositions.get(placed.ea_guid);
    if (!previous) continue;
    const next = {
      left: Math.round(geometry.x),
      top: Math.round(-geometry.y),
      right: Math.round(geometry.x + geometry.width),
      bottom: Math.round(-geometry.y - geometry.height),
    };
    if (next.left === previous.left && next.top === previous.top && next.right === previous.right && next.bottom === previous.bottom) continue;
    const element = findElement(placed.ea_guid);
    if (element && element.provenance === 'canonical-projection') {
      state.suppressMove = true;
      try {
        geometry.x = previous.left;
        geometry.y = -previous.top;
        geometry.width = previous.right - previous.left;
        geometry.height = previous.top - previous.bottom;
      } finally { state.suppressMove = false; }
      feedback('canonical 投影对象只读，位置未保存', 'error');
      continue;
    }
    state.lastPositions.set(placed.ea_guid, next);
    state.diagramRects.set(placed.ea_guid, next);
    forward.push({ type: 'setElementGeometry', diagramGuid: locator, guid: placed.ea_guid, geometry: next });
    inverse.push({ type: 'setElementGeometry', diagramGuid: locator, guid: placed.ea_guid, geometry: previous });
  }
  if (!forward.length) return;
  await runCommand({ label: '移动元素', forward, inverse });
}

function relationshipsForElement(guid) {
  return state.model.relationships.filter((rel) => rel.source_id === guid || rel.target_id === guid);
}

function diagramLinksForRelationship(guid) {
  const links = [];
  for (const diagram of state.model.diagrams) {
    for (const link of (diagram.geometry && diagram.geometry.links) || []) {
      if (link.ea_guid === guid) {
        links.push({ diagramGuid: diagramLocator(diagram), path: link.path, geometry: link.geometry });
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
    if (first.path !== undefined && first.path !== null) mutation.path = first.path;
    if (first.geometry !== undefined && first.geometry !== null) mutation.geometry = first.geometry;
    mutations.push(mutation);
    for (const link of list.slice(1)) {
      const extra = { type: 'addExistingRelationshipToDiagram', diagramGuid: link.diagramGuid, guid: rel.ea_guid };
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
    mutations.push({ type: 'addElement', packageGuid: base.packageGuid, diagramGuid: list[0].diagramGuid, geometry: list[0].geometry, element: base });
    for (const membership of list.slice(1)) {
      mutations.push({ type: 'addExistingElementToDiagram', diagramGuid: membership.diagramGuid, guid: element.ea_guid, geometry: membership.geometry });
    }
  } else {
    mutations.push({ type: 'addElement', packageGuid: base.packageGuid, element: base });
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
    if (placed && placed.geometry) memberships.push({ diagramGuid: diagramLocator(diagram), geometry: placed.geometry });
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
      name: diagram.name || diagram.view_name || 'View',
      type: diagram.type || 'Logical',
      description: diagram.description || '',
      stereotype: diagram.stereotype || undefined,
    },
  }];
  for (const placed of diagram.geometry.elements || []) {
    if (!placed.geometry) continue;
    inverse.push({ type: 'addExistingElementToDiagram', diagramGuid: locator, guid: placed.ea_guid, geometry: placed.geometry });
  }
  for (const link of diagram.geometry.links || []) {
    const entry = { type: 'addExistingRelationshipToDiagram', diagramGuid: locator, guid: link.ea_guid };
    if (link.path) entry.path = link.path;
    if (link.geometry) entry.geometry = link.geometry;
    inverse.push(entry);
  }
  return { label: `删除视图 ${diagram.name || locator}`, forward: [{ type: 'removeDiagram', guid: locator }], inverse };
}

async function runCommand(command) {
  if (state.busy) {
    feedback('上一个操作仍在处理中，请稍候', 'error');
    return null;
  }
  state.busy = true;
  try {
    feedback('');
    const result = await postMutations(command.forward);
    state.history.undo.push(command);
    state.history.redo.length = 0;
    await refresh();
    feedback(`完成：${command.label}`, 'ok');
    return result;
  } catch (error) {
    feedback(`操作失败：${error.message}`, 'error');
    try { await refresh(); } catch { /* ignore refresh failure */ }
    return null;
  } finally {
    state.busy = false;
    updateHistoryButtons();
  }
}

async function undo() {
  if (state.busy) return;
  const command = state.history.undo.pop();
  if (!command) return;
  state.busy = true;
  try {
    feedback('');
    await postMutations(command.inverse);
    state.history.redo.push(command);
    await refresh();
    feedback(`已撤销：${command.label}`, 'ok');
  } catch (error) {
    state.history.undo.push(command);
    feedback(`撤销失败：${error.message}`, 'error');
    try { await refresh(); } catch { /* ignore */ }
  } finally {
    state.busy = false;
    updateHistoryButtons();
  }
}

async function redo() {
  if (state.busy) return;
  const command = state.history.redo.pop();
  if (!command) return;
  state.busy = true;
  try {
    feedback('');
    await postMutations(command.forward);
    state.history.undo.push(command);
    await refresh();
    feedback(`已重做：${command.label}`, 'ok');
  } catch (error) {
    state.history.redo.push(command);
    feedback(`重做失败：${error.message}`, 'error');
    try { await refresh(); } catch { /* ignore */ }
  } finally {
    state.busy = false;
    updateHistoryButtons();
  }
}

function updateHistoryButtons() {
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

async function createElement(name, type, description) {
  if (!state.currentDiagram) {
    feedback('请先选择一个视图', 'error');
    return false;
  }
  const guid = newEaGuid();
  const geometry = nextGeometry();
  const element = { ea_guid: guid, name, type, description, properties: {} };
  state.pendingSelection = { kind: 'element', eaGuid: guid };
  state.needFit = true;
  const result = await runCommand({
    label: `创建元素 ${name}`,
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
  const mutation = { type: 'addRelationship', diagramGuid: diagramLocator(state.currentDiagram), relationship };
  state.pendingSelection = { kind: 'relationship', eaGuid: guid };
  const result = await runCommand({
    label: `创建关系 ${relationship.name}`,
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
  const inverse = [{ type: 'addExistingElementToDiagram', diagramGuid: locator, guid, geometry: placed.geometry }];
  for (const link of diagram.geometry.links || []) {
    const rel = findRelationship(link.ea_guid);
    if (!rel) continue;
    const sourceGuid = rel.source_id || (rel.source && rel.source.ea_guid);
    const targetGuid = rel.target_id || (rel.target && rel.target.ea_guid);
    if (sourceGuid !== guid && targetGuid !== guid) continue;
    const entry = { type: 'addExistingRelationshipToDiagram', diagramGuid: locator, guid: link.ea_guid };
    if (link.path) entry.path = link.path;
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
  if (!link) return;
  const inverse = { type: 'addExistingRelationshipToDiagram', diagramGuid: locator, guid };
  if (link.path) inverse.path = link.path;
  if (link.geometry) inverse.geometry = link.geometry;
  await runCommand({
    label: '从视图移除连线',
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
    if (!name) throw new Error('名称不能为空');
    if (name !== (item.name || '')) {
      patch.name = name;
      inversePatch.name = item.name || '';
    }
    const type = el('prop-type').value;
    if (type && type !== (item.type || '')) {
      patch.type = type;
      inversePatch.type = item.type || '';
    }
    const description = el('prop-desc').value;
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
    const nextTags = parseTags(el('prop-tags').value);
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
    feedback(error.message, 'error');
    return;
  }
  if (!Object.keys(patch).length) {
    feedback('没有需要保存的修改');
    return;
  }
  const mutationType = sel.kind === 'element' ? 'updateElement' : 'updateRelationship';
  runCommand({
    label: `${sel.kind === 'element' ? '更新元素' : '更新关系'} ${name}`,
    forward: [{ type: mutationType, guid: sel.eaGuid, patch }],
    inverse: [{ type: mutationType, guid: sel.eaGuid, patch: inversePatch }],
  });
}

function deleteSelected() {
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
    : `确定删除关系“${label}”吗？（可撤销）`;
  if (typeof window.confirm === 'function' && !window.confirm(message)) return;
  const command = sel.kind === 'element' ? buildDeleteElementCommand(sel.eaGuid) : buildDeleteRelationshipCommand(sel.eaGuid);
  state.selection = null;
  runCommand(command);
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
    runCommand({
      label: `添加元素到视图 ${item.name}`,
      forward: [{ type: 'addExistingElementToDiagram', diagramGuid: locator, guid: sel.eaGuid, geometry: nextGeometry() }],
      inverse: [{ type: 'removeExistingElementFromDiagram', diagramGuid: locator, guid: sel.eaGuid }],
    });
  } else {
    runCommand({
      label: `添加关系到视图 ${item.name || item.type}`,
      forward: [{ type: 'addExistingRelationshipToDiagram', diagramGuid: locator, guid: sel.eaGuid }],
      inverse: [{ type: 'removeExistingRelationshipFromDiagram', diagramGuid: locator, guid: sel.eaGuid }],
    });
  }
}

function vertexGuidAtPoint(clientX, clientY) {
  if (!state.graph || !state.currentDiagram) return null;
  const view = state.graph.getView();
  for (const placed of (state.currentDiagram.geometry.elements || [])) {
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

function updateConnectOverlay(clientX, clientY) {
  const overlay = el('connect-overlay');
  const line = overlay.querySelector('line');
  if (!state.dragConnect) {
    overlay.style.display = 'none';
    return;
  }
  const start = overlayPoint(state.dragConnect.startX, state.dragConnect.startY);
  const end = overlayPoint(clientX, clientY);
  overlay.style.display = 'block';
  line.setAttribute('x1', String(start.x));
  line.setAttribute('y1', String(start.y));
  line.setAttribute('x2', String(end.x));
  line.setAttribute('y2', String(end.y));
}

function onConnectPointerDown(event) {
  if (!state.connectMode || event.button !== 0 || !state.graph) return;
  const guid = vertexGuidAtPoint(event.clientX, event.clientY);
  if (!guid) return;
  const element = findElement(guid);
  if (element && element.provenance === 'canonical-projection') {
    feedback('canonical 投影对象只读，不能作为连线起点', 'error');
    return;
  }
  event.preventDefault();
  event.stopPropagation();
  state.dragConnect = { sourceGuid: guid, startX: event.clientX, startY: event.clientY };
  updateConnectOverlay(event.clientX, event.clientY);
}

function onConnectPointerMove(event) {
  if (!state.dragConnect) return;
  updateConnectOverlay(event.clientX, event.clientY);
}

function onConnectPointerUp(event) {
  if (!state.dragConnect) return;
  const drag = state.dragConnect;
  state.dragConnect = null;
  updateConnectOverlay(event.clientX, event.clientY);
  const targetGuid = vertexGuidAtPoint(event.clientX, event.clientY);
  if (!targetGuid) {
    feedback('请拖拽到另一个元素上完成连线', 'error');
    return;
  }
  if (targetGuid === drag.sourceGuid) {
    feedback('关系的起点和终点不能相同', 'error');
    return;
  }
  const type = el('connect-type').value || (state.schema.relationshipTypes || [])[0];
  if (!type) {
    feedback('工作区 schema 未声明关系类型', 'error');
    return;
  }
  createRelationship(drag.sourceGuid, targetGuid, type, type);
}

function toggleConnectMode() {
  state.connectMode = !state.connectMode;
  el('btn-connect-mode').classList.toggle('active', state.connectMode);
  el('canvas-wrap').classList.toggle('connect-mode', state.connectMode);
  if (state.graph && typeof state.graph.setCellsMovable === 'function') state.graph.setCellsMovable(!state.connectMode);
  if (state.graph && state.graph.panningHandler) state.graph.panningHandler.useLeftButtonForPanning = !state.connectMode;
  el('canvas-hint').textContent = state.connectMode
    ? '拖拽连线模式：从一个元素拖到另一个元素创建关系（使用工具栏所选关系类型）'
    : `${state.currentDiagram ? (state.currentDiagram.name || state.currentDiagram.view_name) : '未选择视图'} · 坐标直接写入 .qea 的 EA 几何表`;
}

async function refresh() {
  const [model, tree] = await Promise.all([
    api('/api/modeler/model'),
    api('/api/modeler/tree').catch(() => null),
  ]);
  state.info = model.info;
  state.schema = model.info.schema;
  if (!Array.isArray(state.schema.elementTypes)) state.schema.elementTypes = [];
  if (!Array.isArray(state.schema.relationshipTypes)) state.schema.relationshipTypes = [];
  state.model = model;
  state.tree = tree;
  if (tree && Array.isArray(tree.diagramTypes)) state.schema.diagramTypes = tree.diagramTypes;

  if (state.pendingDiagramGuid) {
    const found = model.diagrams.find((diagram) => diagramLocator(diagram) === state.pendingDiagramGuid);
    if (found) {
      state.currentDiagram = found;
      state.pendingDiagramGuid = null;
      state.needFit = true;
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
    state.selection = state.pendingSelection;
    state.pendingSelection = null;
  }
  if (state.selection) {
    const item = state.selection.kind === 'element' ? findElement(state.selection.eaGuid) : findRelationship(state.selection.eaGuid);
    if (!item) state.selection = null;
  }

  renderMeta();
  renderViews();
  renderDiagramControls();
  renderSelectors();
  renderMembers();
  renderTree();
  renderProperties();
  renderCanvas();
  updateHistoryButtons();
}

function bindEvents() {
  el('btn-refresh').addEventListener('click', () => {
    refresh().catch((error) => feedback(error.message, 'error'));
  });
  el('btn-undo').addEventListener('click', () => { undo(); });
  el('btn-redo').addEventListener('click', () => { redo(); });
  el('btn-layout').addEventListener('click', () => {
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
    state.needFit = true;
    runCommand({ label: `自动布局 (${el('layout-algo').value})`, forward, inverse: before });
  });
  el('btn-route').addEventListener('click', () => {
    if (!state.currentDiagram) return feedback('请先选择一个视图', 'error');
    const locator = diagramLocator(state.currentDiagram);
    const links = (state.currentDiagram.geometry.links || []).map((link) => ({
      type: 'addExistingRelationshipToDiagram',
      diagramGuid: locator,
      guid: link.ea_guid,
      path: link.path,
      geometry: link.geometry,
    }));
    const inverse = [];
    for (const link of state.currentDiagram.geometry.links || []) {
      inverse.push({ type: 'setRelationshipGeometry', diagramGuid: locator, guid: link.ea_guid, path: link.path || '', geometry: link.geometry || '' });
    }
    runCommand({ label: '重新布线', forward: [{ type: 'routeDiagram', diagramGuid: locator, reroute: true }], inverse });
  });
  el('btn-fit').addEventListener('click', () => { fitCanvas(); });
  el('btn-connect-mode').addEventListener('click', () => { toggleConnectMode(); });

  el('btn-create-diagram').addEventListener('click', () => {
    const name = el('new-diagram-name').value.trim();
    if (!name) return feedback('请输入视图名称', 'error');
    const guid = newEaGuid();
    const packageGuid = el('new-diagram-package').value || rootPackageGuid();
    state.pendingDiagramGuid = guid;
    runCommand({
      label: `新建视图 ${name}`,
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
    if (!name) return feedback('视图名称不能为空', 'error');
    const patch = {};
    const inverse = {};
    if (name !== (diagram.name || diagram.view_name || '')) { patch.name = name; inverse.name = diagram.name || diagram.view_name || ''; }
    const type = el('diagram-type').value;
    if (type && type !== (diagram.type || 'Logical')) { patch.type = type; inverse.type = diagram.type || 'Logical'; }
    const description = el('diagram-desc').value;
    if (description !== (diagram.description || '')) { patch.description = description; inverse.description = diagram.description || ''; }
    if (!Object.keys(patch).length) return feedback('没有需要保存的修改');
    const locator = diagramLocator(diagram);
    runCommand({
      label: `更新视图 ${name}`,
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
    state.needFit = true;
    runCommand(command);
  });

  el('btn-add-member').addEventListener('click', () => {
    if (!state.currentDiagram) return feedback('请先选择一个视图', 'error');
    const guid = el('member-add-select').value;
    if (!guid) return feedback('请选择要添加的元素', 'error');
    const locator = diagramLocator(state.currentDiagram);
    state.pendingSelection = { kind: 'element', eaGuid: guid };
    runCommand({
      label: `添加元素到视图 ${elementLabel(guid)}`,
      forward: [{ type: 'addExistingElementToDiagram', diagramGuid: locator, guid, geometry: nextGeometry() }],
      inverse: [{ type: 'removeExistingElementFromDiagram', diagramGuid: locator, guid }],
    }).then(() => { state.pendingSelection = null; });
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

  el('create-element-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const name = el('new-el-name').value.trim();
    const type = el('new-el-type').value;
    if (!name) return feedback('元素名称不能为空', 'error');
    if (!type) return feedback('请选择元素类型', 'error');
    const ok = await createElement(name, type, el('new-el-desc').value);
    if (ok) {
      el('new-el-name').value = '';
      el('new-el-desc').value = '';
    }
  });
  el('create-relationship-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const source = el('new-rel-source').value;
    const target = el('new-rel-target').value;
    const type = el('new-rel-type').value;
    if (!type) return feedback('请选择关系类型', 'error');
    const ok = await createRelationship(source, target, type, el('new-rel-name').value.trim() || type);
    if (ok) el('new-rel-name').value = '';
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

  const container = el('graph-container');
  container.addEventListener('pointerdown', onConnectPointerDown, true);
  window.addEventListener('pointermove', onConnectPointerMove, true);
  window.addEventListener('pointerup', onConnectPointerUp, true);
  window.addEventListener('keydown', (event) => {
    const tag = (event.target && event.target.tagName) || '';
    if (/^(INPUT|TEXTAREA|SELECT)$/.test(tag)) return;
    if (!(event.ctrlKey || event.metaKey)) return;
    if (event.key.toLowerCase() === 'z' && !event.shiftKey) { event.preventDefault(); undo(); }
    else if (event.key.toLowerCase() === 'y' || (event.key.toLowerCase() === 'z' && event.shiftKey)) { event.preventDefault(); redo(); }
  });
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => {
    bindEvents();
    refresh().catch((error) => feedback(error.message, 'error'));
  });
} else {
  bindEvents();
  refresh().catch((error) => feedback(error.message, 'error'));
}

// Reference markers for acceptance tests: /api/modeler/mutations + /api/modeler/model
export const MODELER_API = { mutations: '/api/modeler/mutations', model: '/api/modeler/model' };
