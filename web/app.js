'use strict';

// ArchGraph 本地知识图谱工具 — 前端逻辑（零构建）。
// 编辑器外壳（WP2788-S2）：顶栏（项目选择/添加移除/检索/导入导出/undo/redo）
// + 三栏主区（左模型树 / 中画布 / 右属性面板），CSS flex+视口单位全区域自适应，
// 左右栏可折叠，窄屏（≤700px）堆叠降级。
// 画布内核（WP2788-S1B）：MaxGraph 0.24.0（Apache-2.0，draw.io 引擎后继，
// vendored /vendor/maxgraph/，一次性 esbuild bundle，见 web/vendor/maxgraph/NOTICE）。
// 视图成员→顶点（圆角矩形 + 按 ArchiMate 层着色 + name/type 双行标签），
// 关系→正交路由箭头边（标签=关系类型）；交互收敛：允许拖动顶点/平移/缩放，
// 禁用单元格内文字编辑（防手改标签脱离模型）。
// 内核沿革：G6 v5（M1）→ Excalidraw（S1，因风格不适退役）→ MaxGraph（S1B）。
// 选中联动：画布点选 ↔ 模型树高亮 ↔ 右栏属性详情；树点击 → 画布定位并选中。
// 布局侧车（M1-S2）：打开视图先 GET /views/:id/layout 覆盖顶点坐标；
// 顶点拖动结束后防抖 PUT /views/:id/layout 落盘。坐标不进图谱 JSON。
// 手动项目根（WP2787）：项目栏可添加本地目录为项目（/api/roots 校验+持久化），
// 手动添加的项目可移除；自动发现的项目不可移除。

(function () {
  const state = {
    projects: [],
    manualRoots: [],
    selectedProjectId: null,
    views: [],
    currentViewId: null,
    graph: null,
    maxGraph: null,
    resizeHandler: null,
    layoutSaveTimer: null,
    lastSavedLayout: '',
    sourceGraph: null,
    boardId: null,
    boardUpdatedAt: null,
    boardPoll: null,
    boardName: null,
    ontology: null,
    canvasEditMode: null,
  };

  const $ = (id) => document.getElementById(id);

  async function api(path, options) {
    const res = await fetch(path, options);
    const contentType = res.headers.get('content-type') || '';
    if (contentType.includes('application/json')) {
      const body = await res.json();
      if (!res.ok) {
        throw new Error(body.error || `HTTP ${res.status}`);
      }
      return body;
    }
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    return res;
  }

  function escapeHtml(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function makeModelMessage() {
    if (!state.graph) throw new Error('请先打开一个模型视图');
    return { format: 'archgraph-model-message', version: 1,
      project: state.projects.find(p => p.id === state.selectedProjectId)?.name || 'Project',
      view: { id: state.currentViewId, name: $('graph-title').textContent },
      note: $('session-note').value.trim(), nodes: state.graph.nodes || [], edges: state.graph.edges || [],
      sentAt: new Date().toISOString() };
  }
  async function exportModelMessage(download) {
    try {
      const payload = makeModelMessage(); const json = JSON.stringify(payload, null, 2);
      if (download) { const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([json], {type:'application/json'})); a.download='archgraph-model-message.json'; a.click(); URL.revokeObjectURL(a.href); }
      else if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(json);
      else { const t=document.createElement('textarea'); t.value=json; document.body.append(t); t.select(); document.execCommand('copy'); t.remove(); }
      $('session-feedback').textContent = download ? '模型消息已下载，可附到 Harness 会话。' : '已复制模型消息，粘贴到 Harness 会话并附上说明。';
    } catch(e) { $('session-feedback').textContent=e.message; }
  }
  function importModelMessage(file) {
    const reader=new FileReader(); reader.onload=()=>{ try {
      const incoming=JSON.parse(String(reader.result));
      if(incoming.format!=='archgraph-model-message'||!Array.isArray(incoming.nodes)||!Array.isArray(incoming.edges)) throw new Error('文件不是 ArchGraph 模型消息');
      const current=makeModelMessage(); const before=new Map(current.nodes.map(n=>[String(n.id),JSON.stringify(n)])); const after=new Map(incoming.nodes.map(n=>[String(n.id),JSON.stringify(n)]));
      const added=[...after.keys()].filter(id=>!before.has(id)).length, changed=[...after.keys()].filter(id=>before.has(id)&&before.get(id)!==after.get(id)).length, removed=[...before.keys()].filter(id=>!after.has(id)).length;
      if(!state.sourceGraph) state.sourceGraph=current;
      state.graph={...state.graph,nodes:incoming.nodes,edges:incoming.edges}; renderGraph();
      const box=$('model-diff'); box.hidden=false; box.innerHTML=`<strong>Agent 回复 · 会话草稿</strong><span>新增 ${added} · 修改 ${changed} · 移除 ${removed}</span><button id="btn-restore-source" class="secondary">恢复原图</button><p>${escapeHtml(incoming.note||'Agent 模型已载入画布，可继续查看。')}　<em>尚未写入项目图谱</em></p>`;
      $('btn-restore-source').addEventListener('click',()=>{state.graph={...state.graph,nodes:state.sourceGraph.nodes,edges:state.sourceGraph.edges};state.sourceGraph=null;renderGraph();box.hidden=true;$('session-feedback').textContent='已恢复项目原图；草稿未写入图谱。';});
      $('session-feedback').textContent=`已载入 ${incoming.nodes.length} 个概念、${incoming.edges.length} 条关系；当前为会话草稿。`;
    } catch(e){$('session-feedback').textContent='导入失败：'+e.message;} }; reader.readAsText(file);
  }
  async function syncSessionBoard(create=false){
    try{
      const seed=$('board-seed').value,model=state.boardId&&!create&&state.graph?{nodes:state.graph.nodes||[],edges:state.graph.edges||[]}:seed==='view'&&state.graph?{nodes:state.graph.nodes||[],edges:state.graph.edges||[]}:{nodes:[],edges:[]},note=$('session-note').value.trim();
      if(!state.selectedProjectId)throw new Error('先选择项目，白板才会绑定到正确的 workspace');
      if(!state.boardId||create){const name=$('board-name').value.trim()||'模型讨论';const r=await api(`/api/projects/${state.selectedProjectId}/session-boards`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name,model,note})});state.boardId=r.board.sessionId;state.boardName=r.board.name;state.boardUpdatedAt=r.board.updatedAt;}
      else{const r=await api(`/api/projects/${state.selectedProjectId}/session-boards/${state.boardId}`,{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({model,note})});state.boardUpdatedAt=r.board.updatedAt;}
      $('board-setup').hidden=true;$('board-identity').hidden=false;$('board-title').textContent=state.boardName;$('board-id').textContent=state.boardId;$('board-scope').textContent=seed==='view'?'当前视图局部模型':'空白会话模型';$('board-project').textContent=`项目：${state.projects.find(p=>p.id===state.selectedProjectId)?.name||'当前项目'}`;$('status-bar').textContent=seed==='view'?'白板只包含你明确选定的当前视图。':'白板为空；项目图谱未载入。';
      state.graph={nodes:model.nodes,edges:model.edges};$('graph-title').textContent=state.boardName;$('canvas-mode').textContent='会话白板';$('graph-panel').hidden=false;$('no-selection').hidden=true;renderGraph();
      $('session-feedback').textContent='白板已创建。复制 MCP 指令到 Harness session，Agent 会针对该白板操作。';
      if(state.boardPoll)clearInterval(state.boardPoll);state.boardPoll=setInterval(pollSessionBoard,1800);
    }catch(e){$('session-feedback').textContent='白板同步失败：'+e.message;}
  }
  async function pollSessionBoard(){if(!state.boardId||!state.selectedProjectId)return;try{const r=await api(`/api/projects/${state.selectedProjectId}/session-boards/${state.boardId}`);const b=r.board;if(!b||b.updatedAt===state.boardUpdatedAt)return;state.boardUpdatedAt=b.updatedAt;if(b.model&&Array.isArray(b.model.nodes)&&Array.isArray(b.model.edges)){state.graph={...state.graph,nodes:b.model.nodes,edges:b.model.edges};renderGraph();$('session-feedback').textContent='收到白板更新（MCP）；Agent 与你正在查看同一模型。';}}catch{/* Board may expire when session ends. */}}

  // ------------------------------------------------------------------
  // 项目（顶栏）：列表 / 添加 / 移除（WP2787 能力全保留）
  // ------------------------------------------------------------------

  async function loadProjects() {
    const [{ projects }, roots] = await Promise.all([api('/api/projects'), loadManualRoots()]);
    state.projects = projects;
    state.manualRoots = roots;
    renderProjects();
  }

  async function loadManualRoots() {
    try {
      const { roots } = await api('/api/roots');
      return Array.isArray(roots) ? roots : [];
    } catch {
      return [];
    }
  }

  async function loadOntology() {
    try {
      state.ontology = await api(`/api/projects/${state.selectedProjectId}/schema`);
    } catch (error) {
      state.ontology = null;
      $('status-bar').textContent = `无法读取当前工作区本体类型：${error.message}`;
    }
  }

  function renderProjects() {
    const list = $('project-list');
    list.innerHTML = '';
    const current = state.projects.find((project) => project.id === state.selectedProjectId);
    $('project-current').textContent = current ? current.name : '选择项目';
    for (const project of state.projects) {
      const li = document.createElement('li');
      const valid = project.valid ? '有效' : '无效';
      const manual = state.manualRoots.includes(project.root);
      li.className = project.id === state.selectedProjectId ? 'selected' : '';
      li.innerHTML = `
        <span class="project-name">${escapeHtml(project.name)}${manual ? ' <span class="badge manual">手动</span>' : ''}</span>
        <span class="project-meta">
          <span class="badge ${project.valid ? 'ok' : 'bad'}">${valid}</span>
          ${project.elements}元素/${project.views}视图
        </span>`;
      li.addEventListener('click', () => selectProject(project.id));
      if (manual) {
        const removeBtn = document.createElement('button');
        removeBtn.className = 'remove-project';
        removeBtn.title = `移除手动项目：${project.root}`;
        removeBtn.textContent = '×';
        removeBtn.addEventListener('click', (event) => {
          event.stopPropagation();
          doRemoveProject(project);
        });
        li.appendChild(removeBtn);
      }
      list.appendChild(li);
    }
  }

  async function doAddProject() {
    const input = $('add-project-path');
    const feedback = $('add-project-feedback');
    const root = input.value.trim();
    if (!root) {
      feedback.textContent = '请输入项目根目录绝对路径';
      return;
    }
    try {
      await api('/api/roots', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ root }),
      });
      input.value = '';
      feedback.textContent = '';
      await loadProjects();
    } catch (error) {
      feedback.textContent = `添加失败：${error.message}`;
    }
  }

  async function doRemoveProject(project) {
    const feedback = $('add-project-feedback');
    try {
      await api('/api/roots', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ root: project.root }),
      });
      if (state.selectedProjectId === project.id) {
        state.selectedProjectId = null;
      }
      feedback.textContent = '';
      await loadProjects();
    } catch (error) {
      feedback.textContent = `移除失败：${error.message}`;
    }
  }

  function doRemoveSelectedProject() {
    const feedback = $('add-project-feedback');
    const project = state.projects.find((p) => p.id === state.selectedProjectId);
    if (!project) {
      feedback.textContent = '请先选择要移除的项目';
      return;
    }
    if (!state.manualRoots.includes(project.root)) {
      feedback.textContent = '自动发现的项目不可移除（仅手动添加的项目可移除）';
      return;
    }
    doRemoveProject(project);
  }

  async function selectProject(id) {
    if(state.boardPoll)clearInterval(state.boardPoll);
    state.boardPoll=null;state.boardId=null;state.boardName=null;$('board-identity').hidden=true;$('board-setup').hidden=false;
    state.selectedProjectId = id;
    $('workspace').classList.add('has-project');
    $('project-menu').open = false;
    state.currentViewId = null;
    const viewOption=$('board-seed').querySelector('option[value="view"]');viewOption.disabled=true;viewOption.textContent='从当前打开的视图开始';$('board-seed').value='blank';
    state.graph = null;
    destroyGraph();
    $('graph-panel').hidden = true;
    renderProjects();
    $('no-selection').hidden = true;
    const project = state.projects.find((p) => p.id === id);
    $('current-project').textContent = `当前项目：${project ? project.name : id}`;
    $('current-view-hint').textContent = '';
    clearProperties();
    await Promise.all([loadStatus(), loadViews(), loadOntology()]);
  }

  async function loadStatus() {
    const status = await api(`/api/projects/${state.selectedProjectId}/status`);
    $('status-bar').textContent = status.valid
      ? `图谱有效 · 元素 ${status.elements} · 关系 ${status.relationships} · 视图 ${status.views} · 最近修改 ${new Date(status.mtime).toLocaleString()}`
      : `图谱无效：${status.error || (status.errors || []).join('; ')}`;
  }

  // ------------------------------------------------------------------
  // 左栏模型树：视图列表 → 打开的视图展开成员元素
  // ------------------------------------------------------------------

  async function loadViews() {
    const { views } = await api(`/api/projects/${state.selectedProjectId}/views`);
    state.views = views;
    renderViews();
  }

  function renderViews() {
    const list = $('view-list');
    list.innerHTML = '';
    if (state.views.length === 0) {
      const li = document.createElement('li');
      li.className = 'muted tree-empty';
      li.textContent = state.selectedProjectId ? '该项目无视图' : '请先选择项目';
      list.appendChild(li);
      return;
    }
    for (const view of state.views) {
      const li = document.createElement('li');
      const open = view.view_id === state.currentViewId;
      li.className = `tree-view${open ? ' selected open' : ''}`;
      li.dataset.viewId = view.view_id;
      const row = document.createElement('div');
      row.className = 'tree-view-row';
      row.innerHTML = `${escapeHtml(view.view_name)} <span class="muted">(元素 ${view.element_count})</span>`;
      row.addEventListener('click', () => openView(view.view_id, view.view_name));
      li.appendChild(row);
      if (open && state.graph) {
        const members = document.createElement('ul');
        members.className = 'member-list';
        for (const node of state.graph.nodes) {
          const mli = document.createElement('li');
          mli.className = 'tree-member';
          mli.dataset.elementId = node.id;
          mli.innerHTML = `${escapeHtml(node.label || node.id)} <span class="muted">${escapeHtml(node.type || '')}</span>`;
          mli.addEventListener('click', (event) => {
            event.stopPropagation();
            focusElement(node.id);
          });
          members.appendChild(mli);
        }
        li.appendChild(members);
      }
      list.appendChild(li);
    }
  }

  function highlightTreeMember(graphId) {
    for (const el of document.querySelectorAll('#view-list .tree-member')) {
      el.classList.toggle('selected', graphId != null && el.dataset.elementId === graphId);
    }
  }

  // ------------------------------------------------------------------
  // 中栏画布（MaxGraph）
  // ------------------------------------------------------------------

  async function openView(viewId, viewName) {
    if(state.boardId){if(state.boardPoll)clearInterval(state.boardPoll);state.boardPoll=null;state.boardId=null;state.boardName=null;$('board-identity').hidden=true;$('board-setup').hidden=false;$('session-feedback').textContent='已切回项目视图。白板保留在会话临时区。';}
    state.currentViewId = viewId;
    renderViews();
    const data = await api(`/api/projects/${state.selectedProjectId}/views/${viewId}/graph`);
    // 布局侧车（M1-S2）：先取合并后的侧车坐标覆盖图数据默认圆形布局。
    // 侧车不可用时回退图端点自带坐标，不阻塞渲染。
    try {
      const layout = await api(`/api/projects/${state.selectedProjectId}/views/${viewId}/layout`);
      const positions = (layout && layout.elements) || {};
      for (const node of data.nodes) {
        const pos = positions[node.id];
        if (pos && Number.isFinite(pos.x) && Number.isFinite(pos.y)) {
          node.x = pos.x;
          node.y = pos.y;
        }
      }
    } catch {
      /* 布局侧车不可用：使用图端点默认坐标 */
    }
    state.graph = data;
    const viewOption=$('board-seed').querySelector('option[value="view"]');viewOption.disabled=false;viewOption.textContent=`从当前视图开始：${viewName}`;
    state.lastSavedLayout = '';
    $('graph-title').textContent = `视图：${viewName}`;
    $('current-view-hint').textContent = `当前视图：${viewName}`;
    $('graph-panel').hidden = false;
    renderViews();
    renderGraph();
    clearProperties();
  }

  function renderGraph() {
    destroyGraph();
    const container = $('graph-container');
    container.innerHTML = '';
    updateCanvasActionState();
    if (!state.graph) {
      return;
    }
    const lib = window.MaxGraphLib;
    if (!lib) {
      container.textContent = 'MaxGraph 未加载（/vendor/maxgraph/ 资源缺失）';
      return;
    }
    const graph = new lib.Graph(container);
    state.maxGraph = graph;

    // 交互收敛到架构场景：禁用单元格内文字编辑（防止手改标签脱离模型）。
    graph.setCellsEditable(false);
    // 背景左键平移 + 滚轮缩放（内置能力按 MaxGraph API 开启）。
    graph.setPanning(true);
    if (graph.panningHandler) {
      graph.panningHandler.useLeftButtonForPanning = true;
    }
    lib.InternalEvent.addMouseWheelListener((evt, up) => {
      if (up) {
        graph.zoomIn();
      } else {
        graph.zoomOut();
      }
      lib.InternalEvent.consume(evt);
    }, container);

    // 顶点拖动结束 → 防抖落布局侧车（语义不变，签名由侧车端点承担）。
    graph.addListener(lib.InternalEvent.MOVE_CELLS, () => scheduleLayoutSave());

    // 选中联动：画布点选 → 右栏属性详情 + 左栏模型树高亮。
    graph.getSelectionModel().addListener(lib.InternalEvent.CHANGE, () => onSelectionChange());

    graph.batchUpdate(() => {
      const parent = graph.getDefaultParent();
      for (const node of state.graph.nodes) {
        graph.insertVertex({
          parent,
          id: shapeIdFor(node.id),
          value: `${node.label || node.id}\n${node.type || ''}`,
          x: node.x,
          y: node.y,
          width: 150,
          height: 50,
          // MaxGraph 0.24 样式为对象（非 mxGraph 字符串语法）
          style: {
            rounded: 1,
            whiteSpace: 'wrap',
            fillColor: colorForLayer(node.layer),
            strokeColor: '#555555',
            fontColor: '#1f2933',
            fontSize: 12,
          },
        });
      }
      for (const edge of state.graph.edges) {
        const source = graph.getDataModel().getCell(shapeIdFor(edge.source));
        const target = graph.getDataModel().getCell(shapeIdFor(edge.target));
        if (!source || !target) {
          continue;
        }
        graph.insertEdge({
          parent,
          id: `e-${edge.id}`,
          value: edge.label || edge.type || '',
          source,
          target,
          style: {
            edgeStyle: 'orthogonalEdgeStyle',
            rounded: 0,
            endArrow: 'block',
            endFill: 1,
            strokeColor: '#868e96',
            fontColor: '#555555',
            fontSize: 10,
          },
        });
      }
    });

    // 画布随容器/窗口自适应：窗口 resize 时同步画布尺寸。
    state.resizeHandler = () => {
      try {
        graph.sizeDidChange();
      } catch {
        /* 画布尺寸同步失败不影响交互 */
      }
    };
    window.addEventListener('resize', state.resizeHandler);
  }

  function updateCanvasActionState() {
    const canEdit = Boolean(state.graph && (state.boardId || state.currentViewId));
    $('btn-add-concept').disabled = !canEdit;
    $('btn-add-relationship').disabled = !canEdit || (state.graph?.nodes || []).length < 2;
  }

  function fillOptions(select, values, selectedValue) {
    select.innerHTML = '';
    const unique = [...new Set((values || []).filter((value) => typeof value === 'string' && value.length > 0))];
    for (const value of unique) {
      const option = document.createElement('option');
      option.value = value;
      option.textContent = value;
      select.appendChild(option);
    }
    if (selectedValue && unique.includes(selectedValue)) select.value = selectedValue;
  }

  function openCanvasEditor(mode) {
    if (!state.graph || (!state.boardId && !state.currentViewId)) {
      $('status-bar').textContent = '先打开一个模型视图，或创建会话白板，再从画布添加内容。';
      return;
    }
    state.canvasEditMode = mode;
    const isElement = mode === 'element';
    $('canvas-editor-title').textContent = isElement ? '添加元素' : '创建关系';
    $('btn-editor-submit').textContent = isElement ? '添加元素' : '创建关系';
    $('canvas-editor-hint').textContent = state.boardId ? '更改只写入本次会话白板。' : '更改会写入当前项目图谱和视图。';
    $('element-fields').hidden = !isElement;
    $('relationship-fields').hidden = isElement;
    $('element-fields').querySelectorAll('input,select,textarea').forEach((field) => { field.disabled = !isElement; });
    $('relationship-fields').querySelectorAll('input,select,textarea').forEach((field) => { field.disabled = isElement; });
    if (isElement) {
      const existing = state.graph.nodes.map((node) => node.type).filter(Boolean);
      fillOptions($('concept-type'), state.ontology?.elementTypes, existing[0]);
      $('concept-name').value = '';
      $('concept-description').value = '';
    } else {
      const nodes = state.graph.nodes || [];
      for (const id of ['relation-source', 'relation-target']) {
        const select = $(id);
        select.innerHTML = '';
        for (const node of nodes) {
          const option = document.createElement('option');
          option.value = node.id;
          option.textContent = `${node.label || node.id} · ${node.type || ''}`;
          select.appendChild(option);
        }
      }
      if (nodes.length > 1) $('relation-target').selectedIndex = 1;
      fillOptions($('relation-type'), state.ontology?.relationshipTypes, state.ontology?.relationshipTypes?.[0]);
      $('relation-name').value = '';
    }
    $('canvas-editor').showModal();
    $(isElement ? 'concept-name' : 'relation-source').focus();
  }

  async function saveCanvasEdit(event) {
    event.preventDefault();
    const isElement = state.canvasEditMode === 'element';
    const id = `${isElement ? 'concept' : 'relation'}_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const viewIds = state.currentViewId ? [state.currentViewId] : [];
    let op;
    let payload;
    if (isElement) {
      const name = $('concept-name').value.trim();
      if (!name || !$('concept-type').value) return;
      op = 'addElement';
      payload = { element: { id, name, type: $('concept-type').value, description: $('concept-description').value.trim() }, view_ids: viewIds };
    } else {
      const source = $('relation-source').value;
      const target = $('relation-target').value;
      if (!source || !target || !$('relation-type').value) return;
      if (source === target) {
        $('session-feedback').textContent = '关系的起点和终点请选择两个不同元素。';
        return;
      }
      const type = $('relation-type').value;
      op = 'addRelationship';
      payload = { relationship: { id, name: $('relation-name').value.trim() || type, type, source_id: source, target_id: target }, view_ids: viewIds };
    }
    try {
      if (state.boardId) {
        const nodes = [...(state.graph.nodes || [])];
        const edges = [...(state.graph.edges || [])];
        if (isElement) {
          nodes.push({ id, label: payload.element.name, type: payload.element.type, layer: '', x: 140 + (nodes.length % 4) * 190, y: 100 + Math.floor(nodes.length / 4) * 100, data: { description: payload.element.description } });
        } else {
          const relation = payload.relationship;
          edges.push({ id, source: relation.source_id, target: relation.target_id, type: relation.type, label: relation.name });
        }
        state.graph = { ...state.graph, nodes, edges };
        renderGraph();
        await syncSessionBoard(false);
        $('session-feedback').textContent = isElement ? '已添加元素到会话白板；项目图谱未修改。' : '已添加关系到会话白板；项目图谱未修改。';
      } else {
        await api(`/api/projects/${state.selectedProjectId}/edit`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ op, payload }) });
        const viewId = state.currentViewId;
        const viewName = state.views.find((view) => view.view_id === viewId)?.view_name;
        await Promise.all([loadStatus(), loadViews()]);
        if (viewId) await openView(viewId, viewName || viewId);
        $('edit-feedback').textContent = isElement ? '元素已添加到当前视图。' : '关系已添加到当前视图。';
      }
      $('canvas-editor').close();
    } catch (error) {
      if (state.boardId) $('session-feedback').textContent = `白板更新失败：${error.message}`;
      else $('edit-feedback').textContent = `添加失败：${error.message}`;
    }
  }

  function destroyGraph() {
    if (state.resizeHandler) {
      window.removeEventListener('resize', state.resizeHandler);
      state.resizeHandler = null;
    }
    if (state.maxGraph) {
      try {
        state.maxGraph.destroy();
      } catch {
        /* 画布销毁失败忽略 */
      }
      state.maxGraph = null;
    }
  }

  // 图形元素 id ↔ MaxGraph cell id：确定性派生（n-<graphId>），保证侧车按元素 id 读写。
  function shapeIdFor(graphId) {
    return `n-${graphId}`;
  }

  function colorForLayer(layer) {
    switch (layer) {
      case 'Business': return '#dbeafe';
      case 'Application': return '#d1fae5';
      case 'Technology': return '#fef3c7';
      case 'Implementation': return '#fce7f3';
      default: return '#f3f4f6';
    }
  }

  // 树点击 → 画布定位并选中该顶点（0.24：scrollCellToVisible(cell, center) + setSelectionCell）。
  function focusElement(graphId) {
    if (!state.maxGraph) {
      return;
    }
    const cell = state.maxGraph.getDataModel().getCell(shapeIdFor(graphId));
    if (!cell) {
      return;
    }
    try {
      state.maxGraph.scrollCellToVisible(cell, true);
    } catch {
      /* 定位失败不阻断选中 */
    }
    state.maxGraph.setSelectionCell(cell);
  }

  // ------------------------------------------------------------------
  // 右栏属性面板：展示 + 选中联动（编辑向导为 S3，本切片只读展示）
  // ------------------------------------------------------------------

  function onSelectionChange() {
    const graph = state.maxGraph;
    if (!graph || !state.graph) {
      return;
    }
    const cell = graph.getSelectionCell();
    const id = cell && typeof cell.getId === 'function' ? cell.getId() : null;
    if (typeof id === 'string' && id.startsWith('n-')) {
      const graphId = id.slice(2);
      const node = state.graph.nodes.find((n) => n.id === graphId);
      if (node) {
        showElementProperties(node);
        highlightTreeMember(graphId);
        return;
      }
    }
    if (typeof id === 'string' && id.startsWith('e-')) {
      const edge = state.graph.edges.find((e) => e.id === id.slice(2));
      if (edge) {
        showEdgeProperties(edge);
        highlightTreeMember(null);
        return;
      }
    }
    clearProperties();
  }

  function propsHtml(rows) {
    return `<dl class="props">${rows
      .map(([key, value]) => `<dt>${escapeHtml(key)}</dt><dd>${escapeHtml(value)}</dd>`)
      .join('')}</dl>`;
  }

  function showElementProperties(node) {
    const detail = $('properties-detail');
    detail.classList.remove('muted');
    const data = node.data || {};
    detail.innerHTML = propsHtml([
      ['名称', node.label || node.id],
      ['元素 id', node.id],
      ['类型', node.type || '—'],
      ['ArchiMate 层', node.layer || '—'],
      ['描述', data.description || '—'],
      ['父元素', data.parent || '—'],
      ['属性', data.attributes || '（图端点未返回 attributes，可经高级编辑/上下文检索查看）'],
    ]);
  }

  function showEdgeProperties(edge) {
    const nameOf = (graphId) => {
      const node = state.graph.nodes.find((n) => n.id === graphId);
      return node ? node.label || node.id : graphId;
    };
    const detail = $('properties-detail');
    detail.classList.remove('muted');
    detail.innerHTML = propsHtml([
      ['关系类型', edge.type || '—'],
      ['关系 id', edge.id],
      ['源元素', nameOf(edge.source)],
      ['目标元素', nameOf(edge.target)],
      ['陈述', edge.label || edge.type || '—'],
    ]);
  }

  function clearProperties() {
    const detail = $('properties-detail');
    detail.classList.add('muted');
    detail.textContent = '点击画布顶点 / 边或模型树元素查看详情';
    highlightTreeMember(null);
  }

  function switchRightTab(name) {
    $('tab-properties').classList.toggle('active', name === 'properties');
    $('tab-advanced').classList.toggle('active', name === 'advanced');
    $('properties-tab').hidden = name !== 'properties';
    $('advanced-tab').hidden = name !== 'advanced';
  }

  // ------------------------------------------------------------------
  // 布局侧车落盘（语义不变）
  // ------------------------------------------------------------------

  function scheduleLayoutSave() {
    if (state.layoutSaveTimer) {
      clearTimeout(state.layoutSaveTimer);
    }
    state.layoutSaveTimer = setTimeout(saveLayout, 400);
  }

  async function saveLayout() {
    state.layoutSaveTimer = null;
    if (!state.maxGraph || !state.graph || !state.selectedProjectId || !state.currentViewId) {
      return;
    }
    const elements = {};
    const model = state.maxGraph.getDataModel();
    for (const node of state.graph.nodes) {
      const cell = model.getCell(shapeIdFor(node.id));
      const geo = cell && cell.getGeometry();
      if (geo) {
        elements[node.id] = { x: Math.round(geo.x), y: Math.round(geo.y) };
      }
    }
    const serialized = JSON.stringify(elements);
    if (serialized === state.lastSavedLayout) {
      return; // 坐标未变化（如初次渲染回放），不打扰侧车
    }
    try {
      await api(`/api/projects/${state.selectedProjectId}/views/${state.currentViewId}/layout`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ elements }),
      });
      state.lastSavedLayout = serialized;
    } catch {
      /* 布局持久化失败不影响画布交互 */
    }
  }

  // ------------------------------------------------------------------
  // 检索（顶栏入口，结果下拉）
  // ------------------------------------------------------------------

  async function doSearch() {
    const query = $('search-input').value.trim();
    const mode = $('search-mode').value;
    if (!query) {
      return;
    }
    const body = await api(`/api/projects/${state.selectedProjectId}/search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query, mode }),
    });
    renderSearchResults(body);
  }

  function renderSearchResults(body) {
    const list = $('search-results');
    list.innerHTML = '';
    if (body.supported === false) {
      const li = document.createElement('li');
      li.className = 'muted';
      li.textContent = body.message || '该检索模式暂不支持';
      list.appendChild(li);
    }
    const hits = body.hits || [];
    if (hits.length === 0) {
      const li = document.createElement('li');
      li.className = 'muted';
      li.textContent = '无结果';
      list.appendChild(li);
    }
    for (const hit of hits.slice(0, 20)) {
      const li = document.createElement('li');
      li.innerHTML = `<b>${escapeHtml(hit.kind)}</b> ${escapeHtml(hit.name || hit.id)} <span class="muted">${escapeHtml(hit.type || '')}</span>`;
      li.addEventListener('click', () => {
        $('search-input').value = hit.id || hit.name || '';
        $('search-dropdown').hidden = true;
        // 命中当前画布内的元素 → 画布定位并选中
        if (hit.kind === 'element' && state.graph && state.graph.nodes.some((n) => n.id === hit.id)) {
          focusElement(hit.id);
        }
      });
      list.appendChild(li);
    }
    $('search-dropdown').hidden = false;
  }

  // ------------------------------------------------------------------
  // 高级编辑（既有手填 JSON 编辑区，保留为右栏页签）
  // ------------------------------------------------------------------

  function renderEditForm(op) {
    const form = $('edit-form');
    const examples = {
      addElement: '{"element":{"id":"9001","name":"新元素","type":"Application Component"},"view_ids":["1800"]}',
      updateElement: '{"id":"9001","patch":{"description":"新描述"}}',
      removeElement: '{"id":"9001"}',
      addView: '{"view":{"view_id":"9002","view_name":"新视图","included_elements":[]}}',
      updateRelationship: '{"id":"1980","patch":{"description":"新描述"}}',
      removeRelationship: '{"id":"1980"}',
    };
    form.innerHTML = `
      <label>操作载荷（JSON）</label>
      <textarea id="edit-payload" rows="6">${examples[op] || '{}'}</textarea>`;
  }

  async function doEdit() {
    const op = $('edit-op').value;
    let payload;
    try {
      payload = JSON.parse($('edit-payload').value || '{}');
    } catch (error) {
      $('edit-feedback').textContent = `载荷不是合法 JSON：${error.message}`;
      return;
    }
    try {
      if(state.boardId){
        const nodes=[...(state.graph?.nodes||[])],edges=[...(state.graph?.edges||[])];
        if(op==='addElement'){const e=payload.element||{};const id=String(e.id||`concept_${crypto.randomUUID().slice(0,8)}`);nodes.push({id,label:e.name||id,type:e.type||'Concept',layer:'',x:160+(nodes.length%4)*190,y:120+Math.floor(nodes.length/4)*100,data:{description:e.description||'',attributes:e.attributes||[]}});}
        else if(op==='updateElement'){const n=nodes.find(x=>String(x.id)===String(payload.id));if(n)Object.assign(n,{label:payload.patch?.name||n.label,type:payload.patch?.type||n.type,data:{...(n.data||{}),...(payload.patch||{})}});}
        else if(op==='removeElement'){const id=String(payload.id);for(let i=nodes.length-1;i>=0;i--)if(String(nodes[i].id)===id)nodes.splice(i,1);for(let i=edges.length-1;i>=0;i--)if(String(edges[i].source)===id||String(edges[i].target)===id)edges.splice(i,1);}
        else if(op==='addRelationship'){const r=payload.relationship||{};edges.push({id:String(r.id||`relation_${crypto.randomUUID().slice(0,8)}`),source:String(r.source_id||r.source),target:String(r.target_id||r.target),type:r.type||r.name||'Association',label:r.name||r.type||'Association'});}
        else if(op==='updateRelationship'){const e=edges.find(x=>String(x.id)===String(payload.id));if(e)Object.assign(e,{type:payload.patch?.type||e.type,label:payload.patch?.name||payload.patch?.type||e.label});}
        else if(op==='removeRelationship'){for(let i=edges.length-1;i>=0;i--)if(String(edges[i].id)===String(payload.id))edges.splice(i,1);}
        else throw new Error('会话白板仅接受元素和关系编辑。');
        state.graph={...state.graph,nodes,edges};renderGraph();await syncSessionBoard(false);$('edit-feedback').textContent=`会话白板已更新：${op}（未写入项目图谱）`;return;
      }
      const result = await api(`/api/projects/${state.selectedProjectId}/edit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ op, payload }),
      });
      $('edit-feedback').textContent = `成功：${result.op} → ${result.tool}`;
      await Promise.all([loadStatus(), loadViews()]);
    } catch (error) {
      $('edit-feedback').textContent = `失败：${error.message}`;
    }
  }

  async function doUndoRedo(kind) {
    try {
      await api(`/api/projects/${state.selectedProjectId}/${kind}`, { method: 'POST' });
      $('edit-feedback').textContent = `${kind} 完成`;
      await Promise.all([loadStatus(), loadViews()]);
    } catch (error) {
      $('edit-feedback').textContent = `${kind} 失败：${error.message}`;
    }
  }

  async function doExport() {
    const res = await api(`/api/projects/${state.selectedProjectId}/export`);
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const project = state.projects.find((p) => p.id === state.selectedProjectId);
    a.href = url;
    a.download = `${project ? project.name : 'SystemArchitecture'}.json`;
    a.click();
    URL.revokeObjectURL(url);
  }

  async function doImport(file) {
    const text = await file.text();
    try {
      const result = await api(`/api/projects/${state.selectedProjectId}/import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: text,
      });
      $('edit-feedback').textContent = `导入成功：元素 ${result.elements} · 关系 ${result.relationships} · 视图 ${result.views}`;
      await Promise.all([loadProjects(), loadStatus(), loadViews()]);
    } catch (error) {
      $('edit-feedback').textContent = `导入失败：${error.message}`;
    }
  }

  // ------------------------------------------------------------------
  // 面板折叠（全区域自适应：桌面宽度收缩，窄屏 display:none 降级）
  // ------------------------------------------------------------------

  function togglePanel(panelId) {
    const panel = $(panelId);
    panel.classList.toggle('collapsed');
    // 折叠改变画布容器尺寸 → 同步画布
    requestAnimationFrame(() => {
      if (state.maxGraph) {
        try {
          state.maxGraph.sizeDidChange();
        } catch {
          /* 忽略 */
        }
      }
    });
  }

  function bindEvents() {
    $('refresh-projects').addEventListener('click', loadProjects);
    $('btn-add-project').addEventListener('click', doAddProject);
    $('add-project-path').addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        doAddProject();
      }
    });
    $('btn-remove-project').addEventListener('click', doRemoveSelectedProject);
    $('btn-export').addEventListener('click', doExport);
    $('btn-import').addEventListener('click', () => $('import-file').click());
    $('import-file').addEventListener('change', (event) => {
      if (event.target.files[0]) {
        doImport(event.target.files[0]);
      }
      event.target.value = '';
    });
    $('btn-undo').addEventListener('click', () => doUndoRedo('undo'));
    $('btn-redo').addEventListener('click', () => doUndoRedo('redo'));
    $('btn-search').addEventListener('click', doSearch);
    $('search-input').addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        doSearch();
      }
    });
    $('btn-toggle-left').addEventListener('click', () => togglePanel('left-panel'));
    $('btn-toggle-right').addEventListener('click', () => togglePanel('right-panel'));
    const dock=$('conversation-dock');
    const toggleDock=(open)=>{dock.classList.toggle('is-collapsed',!open);$('btn-dock-toggle').setAttribute('aria-expanded',String(open));$('btn-dock-toggle').innerHTML=open?'收起 <span>⌄</span>':'新建白板 <span>⌃</span>';if(open)setTimeout(()=>$('board-name').focus(),80);};
    $('btn-session').addEventListener('click',()=>{if(!state.selectedProjectId){$('project-menu').open=true;return;}toggleDock(dock.classList.contains('is-collapsed'));});
    $('btn-dock-toggle').addEventListener('click',()=>toggleDock(dock.classList.contains('is-collapsed')));
    $('btn-export-model').addEventListener('click',()=>exportModelMessage(false));
    $('btn-download-model').addEventListener('click',()=>exportModelMessage(true));
    $('btn-import-model').addEventListener('click',()=>$('model-file').click());
    $('btn-create-board').addEventListener('click',()=>syncSessionBoard(true));
    $('btn-sync-board').addEventListener('click',()=>syncSessionBoard(false));
    $('btn-copy-board').addEventListener('click',async()=>{const p=state.projects.find(x=>x.id===state.selectedProjectId);const handoff=`请只操作当前会话白板，不要修改项目持久化图谱。白板：${state.boardName}；项目：${p?.name||'当前项目'}；sessionId：${state.boardId}。先调用 getSessionBoard(sessionId) 读取；修改时调用 updateSessionBoard(sessionId, patch)；完成后在本 Harness session 用自然语言说明改了什么。`;try{await navigator.clipboard.writeText(handoff);$('session-feedback').textContent='操作指令已复制。粘贴到 Harness session，Agent 会按唯一 sessionId 操作。';}catch{$('session-feedback').textContent=handoff;}});
    $('btn-add-concept').addEventListener('click', () => openCanvasEditor('element'));
    $('btn-add-relationship').addEventListener('click', () => openCanvasEditor('relationship'));
    $('canvas-editor-form').addEventListener('submit', saveCanvasEdit);
    $('btn-editor-close').addEventListener('click', () => $('canvas-editor').close());
    $('btn-editor-cancel').addEventListener('click', () => $('canvas-editor').close());
    $('board-seed').addEventListener('change',e=>{if(e.target.value==='view'&&!state.currentViewId){e.target.value='blank';$('session-feedback').textContent='请先在左侧打开一个视图，再选择它作为白板起始内容。';}});
    $('model-file').addEventListener('change',e=>{if(e.target.files[0])importModelMessage(e.target.files[0]);e.target.value='';});
    $('tab-properties').addEventListener('click', () => switchRightTab('properties'));
    $('tab-advanced').addEventListener('click', () => switchRightTab('advanced'));
    $('edit-op').addEventListener('change', (event) => renderEditForm(event.target.value));
    $('btn-edit').addEventListener('click', doEdit);
    renderEditForm('addElement');
  }

  async function boot() {
    bindEvents();
    try {
      await loadProjects();
    } catch (error) {
      $('no-selection').textContent = `无法连接服务：${error.message}`;
      $('no-selection').hidden = false;
    }
  }

  document.addEventListener('DOMContentLoaded', boot);
})();
