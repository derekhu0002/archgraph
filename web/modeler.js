'use strict';

(function () {
  const state = {
    info: null,
    model: null,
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
    for (const diagram of state.model.diagrams) {
      const item = document.createElement('li');
      item.textContent = diagram.view_name || diagram.name || diagram.ea_guid;
      const badge = document.createElement('span');
      badge.className = 'pill';
      badge.textContent = diagram.provenance === 'canonical-projection' ? 'canonical' : 'draft';
      item.appendChild(document.createTextNode(' '));
      item.appendChild(badge);
      if (state.currentDiagram && diagramLocator(state.currentDiagram) === diagramLocator(diagram)) item.classList.add('active');
      item.addEventListener('click', () => {
        state.currentDiagram = diagram;
        renderViews();
        renderCanvas();
      });
      list.appendChild(item);
    }
    if (!state.model.diagrams.length) {
      list.innerHTML = '<li class="muted">当前 .qea 没有视图</li>';
    }
  }

  function populateSelect(select, values, placeholder) {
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

  function renderSelectors() {
    populateSelect(el('el-type'), state.schema.elementTypes);
    populateSelect(el('rel-type'), state.schema.relationshipTypes);
    const elements = state.model.elements.map((element) => ({ value: element.ea_guid, label: `${element.name} (${element.type})` }));
    populateSelect(el('rel-source'), elements, '选择起点');
    populateSelect(el('rel-target'), elements, '选择终点');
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
    el('canvas-hint').textContent = `${diagram.view_name} · ${diagram.geometry.elements.length} 元素 / ${diagram.geometry.links.length} 关系 · ${diagram.provenance}`;
  }

  async function refresh() {
    const model = await api('/api/modeler/model');
    state.info = model.info;
    state.schema = model.info.schema;
    state.model = model;
    if (state.currentDiagram) {
      const locator = diagramLocator(state.currentDiagram);
      state.currentDiagram = model.diagrams.find((diagram) => diagramLocator(diagram) === locator) || model.diagrams[0] || null;
    } else {
      state.currentDiagram = model.diagrams[0] || null;
    }
    renderMeta();
    renderViews();
    renderSelectors();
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

  el('btn-layout').addEventListener('click', () => {
    if (!state.currentDiagram) return feedback('请先选择一个视图');
    runMutation({ type: 'layoutDiagram', diagramGuid: diagramLocator(state.currentDiagram), mode: 'relayout' });
  });

  el('btn-refresh').addEventListener('click', () => {
    refresh().catch((error) => feedback(error.message));
  });

  refresh().catch((error) => feedback(error.message));
})();
