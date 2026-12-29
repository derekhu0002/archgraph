'use strict';

(function () {
  const state = {
    info: null,
    model: null,
    tree: null,
    schema: null,
    currentDiagram: null,
    selected: null,
  };

  const el = (id) => document.getElementById(id);
  const SVG_NS = 'http://www.w3.org/2000/svg';

  async function api(path, options) {
    const response = await fetch(path, options);
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(payload.error || `HTTP ${response.status}`);
    return payload;
  }

  function feedback(message) {
    el('feedback').textContent = message || '';
  }

  function diagramLocator(diagram) {
    return diagram.ea_guid || diagram.view_id;
  }

  function renderMeta() {
    const info = state.info;
    el('qea-info').textContent = `数据源: ${info.qeaFile} · ${info.workspaceRoot}`;
    el('schema-info').textContent = `schema: ${info.schema.language} · draft ${info.draftRevision || '-'}`;
    el('packages').textContent = `packages: ${state.model.packages.map((pkg) => pkg.name).join(', ')}`;
  }

  function renderViews() {
    const list = el('views');
    list.innerHTML = '';
    const packages = (state.tree && state.tree.packages) || state.model.packages.map((pkg) => ({ ...pkg, diagrams: [] }));
    for (const pkg of packages) {
      const header = document.createElement('li');
      header.className = 'pkg';
      header.textContent = pkg.name || pkg.ea_guid;
      list.appendChild(header);
      for (const diagram of (pkg.diagrams || [])) {
        const item = document.createElement('li');
        item.className = 'indent';
        item.textContent = `${diagram.name || diagram.ea_guid}`;
        const badge = document.createElement('span');
        badge.className = 'pill';
        badge.textContent = diagram.provenance === 'canonical-projection' ? 'canonical' : 'draft';
        item.appendChild(document.createTextNode(' '));
        item.appendChild(badge);
        if (state.currentDiagram && diagramLocator(state.currentDiagram) === diagramLocator(diagram)) item.classList.add('active');
        item.addEventListener('click', () => {
          state.currentDiagram = state.model.diagrams.find((entry) => diagramLocator(entry) === diagramLocator(diagram)) || diagram;
          state.selected = null;
          renderViews();
          renderDiagramControls();
          renderMembers();
          renderCanvas();
        });
        list.appendChild(item);
      }
    }
    if (!state.model.diagrams.length) {
      list.innerHTML += '<li class="muted">当前 .qea 没有视图</li>';
    }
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
    for (const value of values) {
      const option = document.createElement('option');
      option.value = typeof value === 'string' ? value : value.value;
      option.textContent = typeof value === 'string' ? value : value.label;
      select.appendChild(option);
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
    el('diagram-name').value = diagram.name || '';
    el('diagram-desc').value = diagram.description || '';
    if (diagram.type && ![...el('diagram-type').options].some((option) => option.value === diagram.type)) {
      const option = document.createElement('option');
      option.value = diagram.type;
      option.textContent = diagram.type;
      el('diagram-type').appendChild(option);
    }
    el('diagram-type').value = diagram.type || 'Logical';
  }

  function renderSelectors() {
    populateSelect(el('el-type'), state.schema.elementTypes);
    populateSelect(el('rel-type'), state.schema.relationshipTypes);
    const elements = state.model.elements.map((element) => ({ value: element.ea_guid, label: `${element.name} (${element.type})` }));
    populateSelect(el('rel-source'), elements, '选择起点');
    populateSelect(el('rel-target'), elements, '选择终点');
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
      item.appendChild(label);
      const remove = document.createElement('button');
      remove.textContent = '移除';
      remove.disabled = !editable;
      remove.addEventListener('click', () => runMutation({
        type: 'removeExistingElementFromDiagram',
        diagramGuid: diagramLocator(diagram),
        guid: placedEntry.ea_guid,
      }));
      item.appendChild(remove);
      memberList.appendChild(item);
    }
    for (const link of diagram.geometry.links) {
      const item = document.createElement('li');
      const label = document.createElement('span');
      label.textContent = link.name || link.ea_guid;
      item.appendChild(label);
      const remove = document.createElement('button');
      remove.textContent = '移除连线';
      remove.disabled = !editable;
      remove.addEventListener('click', () => runMutation({
        type: 'removeExistingRelationshipFromDiagram',
        diagramGuid: diagramLocator(diagram),
        guid: link.ea_guid,
      }));
      item.appendChild(remove);
      linkList.appendChild(item);
    }
    if (!diagram.geometry.elements.length) memberList.innerHTML = '<li class="muted">暂无成员</li>';
    if (!diagram.geometry.links.length) linkList.innerHTML = '<li class="muted">暂无连线</li>';
  }

  function renderCanvas() {
    const viewport = el('viewport');
    viewport.innerHTML = '';
    const diagram = state.currentDiagram;
    if (!diagram) return;
    const elementsByGuid = new Map(state.model.elements.map((element) => [element.ea_guid, element]));
    const relationshipsByGuid = new Map(state.model.relationships.map((rel) => [rel.ea_guid, rel]));
    const placements = new Map();
    const rects = [];
    for (const placed of diagram.geometry.elements) {
      const geometry = placed.geometry || { left: 40, top: -40, right: 220, bottom: -120 };
      const entry = { placed, geometry };
      placements.set(placed.ea_guid, entry);
      const matched = elementsByGuid.get(placed.ea_guid);
      if (matched && matched.id !== placed.ea_guid) placements.set(matched.id, entry);
      rects.push(geometry);
    }
    const margin = 80;
    const minLeft = rects.length ? Math.min(...rects.map((r) => r.left)) : 0;
    const maxRight = rects.length ? Math.max(...rects.map((r) => r.right)) : 800;
    const minBottom = rects.length ? Math.min(...rects.map((r) => r.bottom)) : -400;
    const maxTop = rects.length ? Math.max(...rects.map((r) => r.top)) : 0;
    const vbX = minLeft - margin;
    const vbY = -maxTop - margin;
    const vbW = Math.max(400, maxRight - minLeft + margin * 2);
    const vbH = Math.max(300, maxTop - minBottom + margin * 2);
    const svg = el('canvas');
    svg.setAttribute('viewBox', `${vbX} ${vbY} ${vbW} ${vbH}`);

    for (const link of diagram.geometry.links) {
      const rel = relationshipsByGuid.get(link.ea_guid);
      if (!rel) continue;
      const source = placements.get(rel.source_id) || placements.get(rel.source && rel.source.ea_guid);
      const target = placements.get(rel.target_id) || placements.get(rel.target && rel.target.ea_guid);
      if (!source || !target) continue;
      let d;
      if (Array.isArray(link.points) && link.points.length) {
        d = link.points.map((point, index) => `${index === 0 ? 'M' : 'L'} ${point.x} ${-point.y}`).join(' ');
      } else {
        const s = { x: (source.geometry.left + source.geometry.right) / 2, y: -((source.geometry.top + source.geometry.bottom) / 2) };
        const t = { x: (target.geometry.left + target.geometry.right) / 2, y: -((target.geometry.top + target.geometry.bottom) / 2) };
        d = `M ${s.x} ${s.y} L ${t.x} ${t.y}`;
      }
      const path = document.createElementNS(SVG_NS, 'path');
      path.setAttribute('d', d);
      path.setAttribute('class', 'edge');
      path.addEventListener('click', () => {
        state.selected = { kind: 'relationship', item: rel };
        el('selection-info').textContent = `${rel.name || rel.ea_guid} · ${rel.type} · ${rel.provenance}`;
      });
      viewport.appendChild(path);
    }

    for (const placed of diagram.geometry.elements) {
      const element = elementsByGuid.get(placed.ea_guid);
      if (!element) continue;
      const geometry = placed.geometry || { left: 40, top: -40, right: 220, bottom: -120 };
      const group = document.createElementNS(SVG_NS, 'g');
      group.setAttribute('class', `node${element.provenance === 'canonical-projection' ? ' canonical' : ''}`);
      const rect = document.createElementNS(SVG_NS, 'rect');
      rect.setAttribute('x', geometry.left);
      rect.setAttribute('y', -geometry.top);
      rect.setAttribute('width', Math.max(20, geometry.right - geometry.left));
      rect.setAttribute('height', Math.max(20, geometry.top - geometry.bottom));
      const label = document.createElementNS(SVG_NS, 'text');
      label.setAttribute('x', geometry.left + 10);
      label.setAttribute('y', -geometry.top + 22);
      label.textContent = element.name;
      group.appendChild(rect);
      group.appendChild(label);
      viewport.appendChild(group);

      if (element.provenance !== 'canonical-projection') {
        let drag = null;
        group.addEventListener('pointerdown', (event) => {
          event.preventDefault();
          const start = { x: event.clientX, y: event.clientY, geometry: { ...geometry } };
          drag = start;
          group.setPointerCapture(event.pointerId);
        });
        group.addEventListener('pointermove', (event) => {
          if (!drag) return;
          const ctm = svg.getScreenCTM();
          if (!ctm) return;
          const dx = (event.clientX - drag.x) / ctm.a;
          const dy = -(event.clientY - drag.y) / ctm.d;
          const width = drag.geometry.right - drag.geometry.left;
          const height = drag.geometry.top - drag.geometry.bottom;
          const left = Math.round(drag.geometry.left + dx);
          const top = Math.round(drag.geometry.top + dy);
          rect.setAttribute('x', left);
          rect.setAttribute('y', -top);
          label.setAttribute('x', left + 10);
          label.setAttribute('y', -top + 22);
          group.dataset.left = String(left);
          group.dataset.top = String(top);
          group.dataset.width = String(width);
          group.dataset.height = String(height);
        });
        group.addEventListener('pointerup', async () => {
          if (!drag) return;
          const left = Number(group.dataset.left);
          const top = Number(group.dataset.top);
          const width = Number(group.dataset.width);
          const height = Number(group.dataset.height);
          drag = null;
          if (![left, top, width, height].every(Number.isFinite)) return;
          try {
            await api(`/api/modeler/diagrams/${encodeURIComponent(diagramLocator(diagram))}/elements/${encodeURIComponent(element.ea_guid)}/geometry`, {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ geometry: { left, top, right: left + width, bottom: top - height } }),
            });
            await refresh();
          } catch (error) {
            feedback(error.message);
          }
        });
      }
      group.addEventListener('click', () => {
        state.selected = { kind: 'element', item: element };
        el('selection-info').textContent = `${element.name} · ${element.type} · ${element.provenance}`;
      });
    }
    el('canvas-hint').textContent = `${diagram.view_name || diagram.name} · ${diagram.geometry.elements.length} 元素 / ${diagram.geometry.links.length} 关系 · ${diagram.provenance}`;
  }

  async function refresh() {
    const [model, tree] = await Promise.all([
      api('/api/modeler/model'),
      api('/api/modeler/tree').catch(() => null),
    ]);
    state.info = model.info;
    state.schema = model.info.schema;
    state.model = model;
    state.tree = tree;
    if (tree && Array.isArray(tree.diagramTypes)) state.schema.diagramTypes = tree.diagramTypes;
    if (state.currentDiagram) {
      const locator = diagramLocator(state.currentDiagram);
      state.currentDiagram = model.diagrams.find((diagram) => diagramLocator(diagram) === locator) || model.diagrams[0] || null;
    } else {
      state.currentDiagram = model.diagrams[0] || null;
    }
    renderMeta();
    renderViews();
    renderDiagramControls();
    renderSelectors();
    renderMembers();
    renderCanvas();
  }

  async function runMutation(mutation) {
    try {
      feedback('');
      await api('/api/modeler/mutations', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mutations: [mutation] }),
      });
      await refresh();
    } catch (error) {
      feedback(error.message);
    }
  }

  el('btn-add-element').addEventListener('click', () => {
    if (!state.currentDiagram) return feedback('请先选择一个视图');
    const diagram = state.currentDiagram;
    const index = diagram.geometry.elements.length;
    const left = 60 + (index % 4) * 220;
    const top = -60 - Math.floor(index / 4) * 140;
    runMutation({
      type: 'addElement',
      packageGuid: state.model.packages[0] && state.model.packages[0].ea_guid,
      diagramGuid: diagramLocator(diagram),
      geometry: { left, top, right: left + 180, bottom: top - 90 },
      element: { name: el('el-name').value.trim(), type: el('el-type').value, description: el('el-desc').value },
    });
  });

  el('btn-add-relationship').addEventListener('click', () => {
    if (!state.currentDiagram) return feedback('请先选择一个视图');
    const type = el('rel-type').value;
    runMutation({
      type: 'addRelationship',
      diagramGuid: diagramLocator(state.currentDiagram),
      relationship: {
        name: el('rel-name').value.trim() || type,
        type,
        sourceGuid: el('rel-source').value,
        targetGuid: el('rel-target').value,
      },
    });
  });

  el('btn-create-diagram').addEventListener('click', () => {
    const name = el('new-diagram-name').value.trim();
    if (!name) return feedback('请输入视图名称');
    runMutation({
      type: 'addDiagram',
      packageGuid: el('new-diagram-package').value || (state.model.packages[0] && state.model.packages[0].ea_guid),
      diagram: {
        name,
        type: el('new-diagram-type').value || 'Logical',
        description: el('new-diagram-desc').value,
      },
    });
  });

  el('btn-save-diagram').addEventListener('click', () => {
    if (!state.currentDiagram) return feedback('请先选择一个视图');
    runMutation({
      type: 'updateDiagram',
      guid: diagramLocator(state.currentDiagram),
      patch: {
        name: el('diagram-name').value.trim(),
        type: el('diagram-type').value,
        description: el('diagram-desc').value,
      },
    });
  });

  el('btn-delete-diagram').addEventListener('click', () => {
    if (!state.currentDiagram) return feedback('请先选择一个视图');
    const locator = diagramLocator(state.currentDiagram);
    state.currentDiagram = null;
    runMutation({ type: 'removeDiagram', guid: locator });
  });

  el('btn-add-member').addEventListener('click', () => {
    if (!state.currentDiagram) return feedback('请先选择一个视图');
    const guid = el('member-add-select').value;
    if (!guid) return feedback('请选择要添加的元素');
    runMutation({ type: 'addExistingElementToDiagram', diagramGuid: diagramLocator(state.currentDiagram), guid });
  });

  el('btn-add-link').addEventListener('click', () => {
    if (!state.currentDiagram) return feedback('请先选择一个视图');
    const guid = el('link-add-select').value;
    if (!guid) return feedback('请选择要添加的关系');
    runMutation({ type: 'addExistingRelationshipToDiagram', diagramGuid: diagramLocator(state.currentDiagram), guid });
  });

  el('btn-layout').addEventListener('click', () => {
    if (!state.currentDiagram) return feedback('请先选择一个视图');
    runMutation({
      type: 'layoutDiagram',
      diagramGuid: diagramLocator(state.currentDiagram),
      mode: 'relayout',
      layout: el('layout-algo').value,
      route: true,
    });
  });

  el('btn-route').addEventListener('click', () => {
    if (!state.currentDiagram) return feedback('请先选择一个视图');
    runMutation({
      type: 'routeDiagram',
      diagramGuid: diagramLocator(state.currentDiagram),
      reroute: true,
    });
  });

  el('btn-refresh').addEventListener('click', () => {
    refresh().catch((error) => feedback(error.message));
  });

  refresh().catch((error) => feedback(error.message));
})();
