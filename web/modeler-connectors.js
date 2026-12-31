import './modeler-routes.js';

// EA stores routing on the diagram occurrence, independent of the UML connector type.
const styles = [
  ['auto', '自动路由 · Auto Routing', 2],
  ['custom', '自定义 · Custom', 3],
  ['direct', '直连 · Direct', 1],
  ['orthogonal-square', '正交 · 直角', 3, 'OS'],
  ['orthogonal-rounded', '正交 · 圆角', 3, 'OR'],
  ['tree-vertical', '树形 · 垂直', 3, 'V'],
  ['tree-horizontal', '树形 · 水平', 3, 'H'],
  ['lateral-vertical', '侧向 · 垂直', 3, 'LV'],
  ['lateral-horizontal', '侧向 · 水平', 3, 'LH'],
  ['bezier', '曲线 · Bezier', 8],
];
const modeOf = link => styles.find(([, , mode, tree]) =>
  mode === link.mode && (tree || '') === (link.tree || ''))?.[0] || 'auto';
const editableBends = mode => ['custom', 'orthogonal-square', 'orthogonal-rounded', 'bezier'].includes(mode);
const manualDocks = mode => mode === 'custom' || mode === 'direct';
const toView = (view, point) => {
  const result = view.translate.clone();
  result.x = (point.x + view.translate.x) * view.scale;
  result.y = (point.y + view.translate.y) * view.scale;
  return result;
};
const toModel = (view, pt) => ({ x: pt.x / view.scale - view.translate.x, y: pt.y / view.scale - view.translate.y });
const contains = (box, p) => p.x >= box.x && p.x <= box.x + box.width && p.y >= box.y && p.y <= box.y + box.height;

// Single-end edits can turn a corner. A stroke drag instead slides each
// anchor along its original side, without pulling it through the element.
function onBorder(box, point, origin = point) {
  const left = box.x, top = box.y;
  const right = left + box.width, bottom = top + box.height;
  const x = Math.max(left, Math.min(right, point.x));
  const y = Math.max(top, Math.min(bottom, point.y));
  const dx = Math.min(Math.abs(origin.x - left), Math.abs(origin.x - right));
  const dy = Math.min(Math.abs(origin.y - top), Math.abs(origin.y - bottom));
  if (dx <= dy) return { x: origin.x < (left + right) / 2 ? left : right, y };
  return { x, y: origin.y < (top + bottom) / 2 ? top : bottom };
}

// Measure the tolerance in screen pixels. Short diagonal segments should
// remain diagonal even if both of their dimensions fit inside the tolerance.
function snapAxes(point, neighbors, scale, box) {
  const tolerance = 12 / scale;
  for (const [axis, along] of [['x', 'y'], ['y', 'x']]) {
    let best = tolerance;
    let value = point[axis];
    for (const other of neighbors) {
      const gap = Math.abs(other[axis] - point[axis]);
      if (gap > best || gap * 3 > Math.abs(other[along] - point[along])) continue;
      const next = { ...point, [axis]: other[axis] };
      if (box) {
        const border = onBorder(box, next);
        if (Math.hypot(next.x - border.x, next.y - border.y) > .001) continue;
      }
      best = gap;
      value = other[axis];
    }
    point[axis] = value;
  }
}

export function connectorTools({ state, el, diagramLocator, edgeCellId, vertexCellId, findRelationship,
  selectObject, runCommand, hideContextMenu, showContextMenu, toast }) {
  const layer = el('connector-handles');
  const canvas = el('graph-container');
  const current = guid => state.currentDiagram?.geometry.links.find(l => l.ea_guid === guid);
  const selected = () => state.selection?.kind === 'relationship' && current(state.selection.eaGuid);
  const writable = link => link && state.currentDiagram.provenance !== 'canonical-projection'
    && findRelationship(link.ea_guid)?.provenance !== 'canonical-projection';
  let drag = null;
  let slide = null;
  let labelDrag = null;
  const leader = el('label-leader');
  let links = new Map();
  const legacy = new WeakMap();
  const displayedBends = new WeakMap();
  const parallel = new WeakMap();

  // Keep the same ordering across style changes, including opposite directions.
  // These offsets are display-only until the user explicitly slides a stroke.
  function groupParallelLinks() {
    const groups = new Map();
    for (const link of links.values()) {
      parallel.delete(link);
      const rel = findRelationship(link.ea_guid);
      const from = rel?.source_id || rel?.source?.ea_guid;
      const to = rel?.target_id || rel?.target?.ea_guid;
      if (!from || !to || from === to) continue;
      const key = JSON.stringify([from, to].sort());
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(link);
    }
    for (const group of groups.values()) {
      if (group.length < 2) continue;
      group.forEach((link, index) => parallel.set(link, { index, count: group.length }));
    }
  }

  const hasDocks = link => /(?:^|;)(?:SX|SY|EX|EY)=-?[1-9]/i.test(link.geometry);

  function lineOffset(link, a, b) {
    const group = parallel.get(link);
    if (!group || hasDocks(link)) return 0;
    const vertical = Math.abs(a.y - b.y) > Math.abs(a.x - b.x);
    const size = vertical ? Math.min(a.width, b.width) : Math.min(a.height, b.height);
    const spacing = Math.min(vertical ? 56 : 24, (size - 4) / group.count);
    return (group.index - (group.count - 1) / 2) * spacing;
  }

  function viewport() {
    const view = state.graph.getView();
    return { diagram: diagramLocator(state.currentDiagram), scale: view.scale, x: view.translate.x, y: view.translate.y };
  }

  function snapshot(link) {
    return { type: 'setRelationshipGeometry', diagramGuid: diagramLocator(state.currentDiagram),
      guid: link.ea_guid, style: link.style || '', geometry: link.geometry || '', path: link.path || '' };
  }

  function styleMutation(link, name, bends) {
    const [, , mode, tree = ''] = styles.find(([key]) => key === name);
    const mutation = { type: 'setRelationshipGeometry', diagramGuid: diagramLocator(state.currentDiagram),
      guid: link.ea_guid, mode, tree, points: bends.map(p => ({ x: Math.round(p.x), y: -Math.round(p.y) })) };
    return mutation;
  }

  function change(link, name, bends = [], geometry) {
    if (!writable(link) || state.busy) return;
    const label = styles.find(([key]) => key === name)[1];
    const mutation = styleMutation(link,name,bends);
    if (geometry !== undefined) mutation.geometry = geometry;
    return runCommand({ label: '连线样式 ' + label, forward: [mutation], inverse: [snapshot(link)], viewport: viewport() });
  }

  function chooseStyle(link, name) {
    if (!link || modeOf(link) === name) return;
    const bends = editableBends(name) && editableBends(modeOf(link)) ? controls(link) : [];
    return change(link, name, bends);
  }

  function edgeState(link) {
    const graph = state.graph;
    return graph?.getView().getState(graph.getDataModel().getCell(edgeCellId(link.ea_guid)));
  }

  function controls(link) {
    if (displayedBends.has(link)) return displayedBends.get(link);
    if (drag?.link === link) return drag.points;
    if (slide?.link === link && slide.points) return slide.points;
    return legacy.get(link) || (link.points || []).map(p => ({ x: p.x, y: -p.y }));
  }

  function savedDocks(link, a, b) {
    const tokens = Object.fromEntries((link.geometry || '').split(';').map(t => t.split('=')));
    // withDocks rounds X relative to the center and stores Y inverted.
    // Odd-sized boxes therefore need opposite rounding on the two axes.
    const dock = (r, key) => {
      const x = Number(tokens[key + 'X'] || 0), y = Number(tokens[key + 'Y'] || 0);
      return {
        x: Math.round(r.x) + Math.floor(Math.round(r.width) / 2) + x,
        y: Math.round(r.y) + Math.ceil(Math.round(r.height) / 2) - y,
      };
    };
    return [dock(a, 'S'), dock(b, 'E')];
  }

  // Restore an orthogonal EA route only while its saved docks and bends still
  // align. Moving a terminal or editing a bend falls back to live routing.
  function savedRoute(link, a, b) {
    const [start, end] = savedDocks(link, a, b);
    const pins = controls(link);
    // Auto paths in QEA include both terminal coordinates. Discard a stale
    // stored route after moving a box and let the normal router take over.
    if (modeOf(link) === 'auto' && (!pins.length || pins[0].x !== start.x || pins[0].y !== start.y ||
        pins.at(-1).x !== end.x || pins.at(-1).y !== end.y)) return null;
    const path = [start, ...(modeOf(link) === 'auto' ? pins.slice(1, -1) : pins), end];
    const outward = (r, p, q) => {
      const x = Math.round(r.x), y = Math.round(r.y);
      const right = Math.round(r.x + r.width), bottom = Math.round(r.y + r.height);
      return (p.y >= y && p.y <= bottom && p.y === q.y &&
          ((p.x === x && q.x < x) || (p.x === right && q.x > right))) ||
        (p.x >= x && p.x <= right && p.x === q.x &&
          ((p.y === y && q.y < y) || (p.y === bottom && q.y > bottom)));
    };
    if (!outward(a, path[0], path[1]) || !outward(b, path.at(-1), path.at(-2))) return null;
    return path.every((p, i) => !i || p.x === path[i - 1].x || p.y === path[i - 1].y) ? path : null;
  }

  // Compute docks on live bounds for sliding styles. For editable bends MaxGraph
  // computes both perimeter intersections after this callback, also during preview.
  function route(edge, source, target, hints, result) {
    if (!source || !target) return;
    const link = links.get(edge.cell.getId());
    const view = edge.view;
    const mode = modeOf(link);
    const rect = node => ({ ...toModel(view, node), width: node.width / view.scale, height: node.height / view.scale });
    const a = rect(source), b = rect(target);
    const active = slide?.link === link ? slide : null;
    const obstacles = [];
    displayedBends.delete(link);
    if (mode === 'auto' || mode.startsWith('orthogonal-') && controls(link).length) {
      for (const placed of state.currentDiagram.geometry.elements) {
        const cell = view.graph.getDataModel().getCell(vertexCellId(placed.ea_guid));
        const node = cell && view.getState(cell);
        if (node && node !== source && node !== target && node.width) obstacles.push(rect(node));
      }
    }
    const bending = mode === 'custom' && drag?.link === link && drag.moved && source !== target;
    buildPath(edge, result, {link,view,mode,a,b,obstacles,active,bending});
    const center = r => ({x:r.x+r.width/2, y:r.y+r.height/2});
    const end = edge.absolutePoints.at(-1);
    const path = result.map(p=>p ? toModel(view,p) : center(a));
    path.push(end ? toModel(view,end) : center(b));
    const fixed = window.ModelerRoutes.repair(a,b,path,mode,obstacles);
    if (fixed) {
      // Let MaxGraph clip the new first and last legs against the live shapes.
      const bends = fixed.slice(1,-1);
      result.splice(0,result.length,null,...bends.map(p=>toView(view,p)));
      edge.setAbsoluteTerminalPoint(null,false);
      if (editableBends(mode)) displayedBends.set(link,bends);
      const edit = active?.delta ? active : drag?.link === link && drag.moved ? drag : null;
      if (edit) {
        edit.geometry = window.ModelerRoutes.withDocks(link.geometry,a,b,fixed);
        if (active && !editableBends(mode)) active.points = bends;
      }
    }

  }

  function buildPath(edge, result, {link,view,mode,a,b,obstacles,active,bending}) {
    if (bending || active?.delta || mode === 'bezier' || (manualDocks(mode) && hasDocks(link))) {
      const docks = active?.delta ? active.docks : savedDocks(link, a, b);
      const ends = [a, b].map((box, index) => {
        const original = docks[index];
        // Only the ends adjacent to the edited bend follow it. A free end is
        // represented by a zero offset and follows the renderer's perimeter ray.
        if (bending && drag.index === (index ? drag.points.length - 1 : 0)) {
          const p = drag.points[drag.index];
          if (!state.snapToGrid) return null;
          const foot = {
            x: Math.max(box.x, Math.min(box.x + box.width, p.x)),
            y: Math.max(box.y, Math.min(box.y + box.height, p.y))
          };
          if (p.x === foot.x || p.y === foot.y) {
            drag.aligned = true;
            return foot;
          }
          // Ease out of a corner onto the natural center ray instead of
          // jumping inward as soon as the bend leaves the side's span.
          const mix = Math.min(Math.abs(p.x-foot.x), Math.abs(p.y-foot.y)) * view.scale / 24;
          if (mix >= 1) return null;
          const cx = box.x + box.width/2, cy = box.y + box.height/2;
          const dx = p.x-cx, dy = p.y-cy;
          const t = Math.min(box.width/2/Math.abs(dx), box.height/2/Math.abs(dy));
          return {x:foot.x + (cx + t*dx - foot.x)*mix, y:foot.y + (cy + t*dy - foot.y)*mix};
        }
        // Native EA docks can sit a few pixels inside the shape. Project
        // non-zero offsets onto the perimeter, keeping automatic ends free.
        if (!active?.delta && Math.abs(original.x - box.x - box.width / 2) < .75 &&
          Math.abs(original.y - box.y - box.height / 2) < .75) return null;
        if (!active?.delta || (active.end != null && active.end !== index)) return onBorder(box, original);
        const point = { x: original.x + active.delta.x, y: original.y + active.delta.y };
        return onBorder(box, point, active.end == null ? original : point);
      });
      if (bending) {
        const anchors = [a,b].map((r,i) => ends[i] || {x:r.x+r.width/2, y:r.y+r.height/2});
        drag.geometry = window.ModelerRoutes.withDocks(link.geometry, a, b, anchors);
      }
      if (active?.delta && manualDocks(mode) && state.snapToGrid) {
        const bends = mode === 'custom' ? controls(link) : [];
        // Only mutate the preview. A single-end edit leaves every bend fixed.
        if (active.end !== 1) snapAxes(ends[0], [bends[0] || ends[1]], view.scale, a);
        if (active.end !== 0) snapAxes(ends[1], [bends.at(-1) || ends[0]], view.scale, b);
        if (active.points) {
          for (let i = 0; i < bends.length; i++) {
            const candidate = { ...bends[i] };
            snapAxes(candidate, [bends[i - 1] || ends[0], bends[i + 1] || ends[1]], view.scale);
            if (!contains(a, candidate) && !contains(b, candidate)) bends[i] = candidate;
          }
        }
      }
      if (active?.delta) active.geometry = window.ModelerRoutes.withDocks(link.geometry, a, b, ends);
      if (ends[0]) result[0] = toView(view, ends[0]);
      if (ends[1]) edge.setAbsoluteTerminalPoint(toView(view, ends[1]), false);
      if (mode === 'custom' || mode === 'bezier') {
        const pins = window.ModelerRoutes.routes(a, b, [], 'custom', controls(link));
        if (mode === 'bezier' && !pins.length) {
          const delta = active?.end == null && active?.delta ? active.delta : { x: 0, y: 0 };
          pins.push({ x: (a.x + b.x) / 2 + (a.width + b.width) / 4 + (b.y - a.y) / 5 + delta.x,
            y: (a.y + b.y) / 2 + (a.height + b.height) / 4 - (b.x - a.x) / 5 + delta.y });
          if (active?.delta) active.points = pins;
        }
        for (const p of pins) result.push(toView(view, p));
      } else if (mode !== 'direct') {
        const delta = active.end == null ? active.delta : { x: 0, y: 0 };
        const bends = window.ModelerRoutes.adjustDocks(a, b, obstacles, ends, active.path, delta);
        active.points = mode === 'auto' ? [ends[0], ...bends, ends[1]] : bends;
        for (const p of bends) result.push(toView(view, p));
      }
      return;
    }
    if (!manualDocks(mode) && drag?.link !== link && hasDocks(link)) {
      const saved = savedRoute(link, a, b);
      if (saved) {
        result[0] = toView(view, saved[0]);
        edge.setAbsoluteTerminalPoint(toView(view, saved.at(-1)), false);
        for (const point of saved.slice(1, -1)) result.push(toView(view, point));
        return;
      }
    }
    const offset = lineOffset(link, a, b);
    const separate = (offset || hasDocks(link)) && mode !== 'bezier' && !controls(link).length;
    if (mode === 'auto' || mode === 'direct' || separate) {
      const delta = { x: offset + (active?.delta?.x || 0), y: offset + (active?.delta?.y || 0) };
      const path = window.ModelerRoutes.docked(a, b, obstacles, mode === 'custom' ? 'direct' : mode, link.geometry, delta);
      if (active) active.geometry = window.ModelerRoutes.withDocks(link.geometry, a, b, path);
      result[0] = toView(view, path[0]);
      edge.setAbsoluteTerminalPoint(toView(view, path.at(-1)), false);
      for (const point of path.slice(1, -1)) result.push(toView(view, point));
      return;
    }
    const points = window.ModelerRoutes.routes(a, b, obstacles, mode, editableBends(mode) ? controls(link) : [],
      repaired=>displayedBends.set(link,repaired));
    for (const p of points) result.push(toView(view, p));
  }

  function install(graph, diagram) {
    finishLabel(false);
    drag = slide = null;
    layer.replaceChildren();
    links = new Map(diagram.geometry.links.filter(link => !link.unplaced && !link.hidden && !link.composition?.nested).map(link => [edgeCellId(link.ea_guid), link]));
    groupParallelLinks();
    const boxes = new Map(diagram.geometry.elements.map(e => {
      const r = e.geometry;
      return [e.ea_guid, r && { x: r.left, y: -r.top, width: r.right - r.left, height: r.top - r.bottom }];
    }));
    for (const link of links.values()) {
      if (modeOf(link) !== 'custom') continue;
      const rel = findRelationship(link.ea_guid);
      const points = controls(link);
      const bends = window.ModelerRoutes.manualBends(boxes.get(rel?.source_id), boxes.get(rel?.target_id), points);
      if (bends.length < points.length) legacy.set(link, bends);
    }
    graph.setCellsDisconnectable(false);
    graph.setDisconnectOnMove(false);
    graph.setAllowDanglingEdges(false);
    graph.setEdgeLabelsMovable(false);
    graph.setCellsBendable(false);
    graph.setConnectable(false);
    const selection = graph.getPlugin('SelectionCellsHandler');
    // Replace detachable native edge handles, retaining normal vertex editing.
    if (selection) selection.getHandledSelectionCells = () => graph.getSelectionCells().filter(c => !c.isEdge());
    const handler = graph.getPlugin('SelectionHandler');
    if (handler) { handler.maxLivePreview = 100; handler.allowLivePreview = true; }
    const view = graph.getView();
    const original = view.getEdgeStyle.bind(view);
    view.getEdgeStyle = (edge, points, source, target) =>
      links.has(edge.cell.getId()) && source && target && source !== target ? route : original(edge, points, source, target);
    const redraw = graph.cellRenderer.redraw.bind(graph.cellRenderer);
    graph.cellRenderer.redraw = (cellState, ...args) => {
      const result = redraw(cellState, ...args);
      const link = links.get(cellState.cell.getId());
      if (link) {
        const node = cellState.shape?.node;
        const path = node?.querySelector('path');
        if (path) {
          node.dataset.modelerKind = 'relationship';
          node.dataset.modelerGuid = link.ea_guid;
          path.dataset.connectorGuid = link.ea_guid;
          const label = cellState.text?.node;
          if (label) {
            label.dataset.modelerKind = 'relationship';
            label.dataset.connectorLabel = link.ea_guid;
            translateLabel(label, labelOffset(link), view.scale);
          }
          if (path.getAttribute('visibility') === 'hidden') path.setAttribute('stroke-width', '14');
          node.style.cursor = writable(link) ? 'move' : 'pointer';
        }
      }
      return result;
    };
  }

  function graphPoint(event) {
    const bounds = canvas.getBoundingClientRect();
    return toModel(state.graph.getView(), { x: event.clientX - bounds.left + canvas.scrollLeft,
      y: event.clientY - bounds.top + canvas.scrollTop });
  }
  function insideTerminal(edge, p) {
    const pt = toView(edge.view, p);
    return [edge.visibleSourceState, edge.visibleTargetState].some(node => node && contains(node, pt));
  }
  function addBend(link, p, event) {
    const edge = edgeState(link);
    if (!edge || insideTerminal(edge, p)) return;
    const mode = modeOf(link);
    const path = edge.absolutePoints.filter(Boolean).map(pt => toModel(edge.view, pt));
    if (path.length < 2) return;
    const polyline = [path[0], ...controls(link), path.at(-1)];
    const points = window.ModelerRoutes.insertBend(polyline, p);
    if (event && mode === 'custom') {
      if (points.length === polyline.length - 2) return;
      startBend(link, points.findIndex(q => q.x === p.x && q.y === p.y), points, event, true);
    } else change(link, mode, points);
  }

  function redrawEdge(link) {
    const edge = edgeState(link);
    if (!edge) return;
    edge.view.invalidate(edge.cell);
    edge.view.validate();
  }

  function displayHandles() {
    layer.replaceChildren();
    const link = selected();
    if (!writable(link)) return;
    const edge = edgeState(link);
    if (!edge) return;
    if (edge.visibleSourceState !== edge.visibleTargetState) {
      [edge.absolutePoints[0], edge.absolutePoints.at(-1)].forEach((pt, index) => {
        if (!pt) return;
        const handle = document.createElement('button');
        handle.className = 'connector-endpoint';
        handle.dataset.end = index ? 'target' : 'source';
        handle.title = index ? '沿目标元素边界拖动终点' : '沿源元素边界拖动起点';
        handle.setAttribute('aria-label', handle.title);
        handle.style.left = pt.x - canvas.scrollLeft + 'px';
        handle.style.top = pt.y - canvas.scrollTop + 'px';
        handle.onpointerdown = event => {
          if (state.busy || event.button !== 0 || state.connectMode) return;
          event.preventDefault();
          event.stopPropagation();
          canvas.focus({ preventScroll: true });
          startSlide(link, event, index);
        };
        layer.append(handle);
      });
    }
    if (!editableBends(modeOf(link))) return;
    controls(link).forEach((p, index) => {
      if (insideTerminal(edge, p)) return;
      const handle = document.createElement('button');
      handle.className = 'connector-bend';
      if (drag?.index === index && drag.aligned) handle.classList.add('aligned');
      handle.title = '拖动拐点 · Ctrl+单击或 Delete 移除';
      handle.setAttribute('aria-label', '拐点 ' + (index + 1));
      const pt = toView(edge.view, p);
      handle.style.left = pt.x - canvas.scrollLeft + 'px';
      handle.style.top = pt.y - canvas.scrollTop + 'px';
      const remove = () => change(link, modeOf(link), controls(link).filter((_, i) => i !== index));
      handle.onkeydown = event => {
        if (event.key === 'Delete' || event.key === 'Backspace') {
          event.preventDefault(); event.stopPropagation(); remove();
        }
      };
      handle.oncontextmenu = event => { event.preventDefault(); bendMenu(event, remove); };
      handle.onpointerdown = event => {
        if (state.busy || event.button !== 0) return;
        event.stopPropagation();
        if (event.ctrlKey || event.shiftKey) { remove(); return; }
        event.preventDefault();
        startBend(link, index, controls(link), event, false);
      };
      layer.append(handle);
    });
  }

  // Capture on the canvas, since the handles are rebuilt as the terminals slide.
  function startBend(link, index, points, event, inserted) {
    if (index < 0) return;
    drag = { link, index, points: points.slice(), inserted, pointerId: event.pointerId };
    canvas.setPointerCapture(event.pointerId);
    if (inserted) { redrawEdge(link); displayHandles(); }
  }

  function moveBend(event) {
    const {link, index, points} = drag;
    const edge = edgeState(link);
    const point = graphPoint(event);
    if (!edge || insideTerminal(edge, point)) return;
    drag.aligned = false;
    if (state.snapToGrid && modeOf(link) === 'custom') {
      const center = node => toModel(edge.view, {x:node.x + node.width/2, y:node.y + node.height/2});
      const prev = points[index-1] || center(edge.visibleSourceState);
      const next = points[index+1] || center(edge.visibleTargetState);
      const candidate = {...point};
      snapAxes(candidate, [prev,next], edge.view.scale);
      if (!insideTerminal(edge, candidate)) {
        Object.assign(point, candidate);
        drag.aligned = [prev,next].some(p => p.x === point.x || p.y === point.y);
      }
    }
    points[index] = point;
    drag.moved = true;
    redrawEdge(link);
    displayHandles();
  }

  function finishDrag(commit) {
    if (!drag) return;
    const { link, moved, inserted, pointerId } = drag;
    const points = displayedBends.get(link) || drag.points;
    const geometry = drag.geometry;
    drag = null;
    if (canvas.hasPointerCapture(pointerId)) canvas.releasePointerCapture(pointerId);
    if (commit && (moved || inserted)) change(link, modeOf(link), points, geometry);
    else { redrawEdge(link); displayHandles(); }
  }

  function menuButton(menu, label, action) {
    const button = document.createElement('button');
    button.textContent = label;
    button.setAttribute('role', 'menuitem');
    button.onclick = () => { hideContextMenu(); action(); };
    menu.append(button);
  }

  function bendMenu(event, remove) {
    const menu = el('context-menu');
    menu.replaceChildren();
    menuButton(menu, '删除拐点 · 拉直', remove);
    showContextMenu(menu, event.clientX, event.clientY);
  }

  function fillStyles(select, link) {
    select.replaceChildren();
    for (const [key, label] of styles) {
      if (key === 'bezier' && modeOf(link) !== key && !/flow|transition/i.test(findRelationship(link.ea_guid)?.type)) continue;
      const shortcut = {auto:'A',direct:'D',custom:'C'}[key];
      select.add(new Option(shortcut ? label + ' · Ctrl+Shift+' + shortcut : label, key));
    }
    select.value = modeOf(link);
    select.disabled = !writable(link);
    select.onchange = () => {
      hideContextMenu();
      chooseStyle(link, select.value);
    };
  }

  function context(menu, guid, clientX, clientY) {
    const link = current(guid);
    if (!link) return;
    const label = document.createElement('label');
    label.className = 'line-style';
    label.textContent = '连线样式';
    const select = document.createElement('select');
    fillStyles(select, link);
    label.append(select);
    menu.append(label);
    if (writable(link) && editableBends(modeOf(link))) {
      const p = graphPoint({ clientX, clientY });
      menuButton(menu, '在此添加拐点', () => addBend(link, p));
      if (controls(link).length) menuButton(menu, '清除所有拐点', () => change(link, modeOf(link)));
    }
  }

  function inspect() {
    const link = selected();
    el('connector-fields').hidden = !link;
    if (!link) return;
    fillStyles(el('connector-style'), link);
    el('connector-tip').textContent = !writable(link) ? '当前连线只读'
      : modeOf(link) === 'custom' ? '拖动任一线段移动整条线，拖动端点调整附着位置。Ctrl + 单击添加或移除拐点。'
      : modeOf(link) === 'direct' ? '拖动线身整体平移，拖动端点沿元素边界调整。'
      : editableBends(modeOf(link))
      ? 'Ctrl + 单击线条添加拐点，拖动调整，再按 Ctrl 单击移除。'
      : '拖动线身移动连线，拖动圆形端点调整附着位置。';
  }

  function startSlide(link, event, end = null) {
    const edge = edgeState(link);
    if (!edge || edge.visibleSourceState === edge.visibleTargetState) return;
    const docks = [edge.absolutePoints[0], edge.absolutePoints.at(-1)];
    if (!docks.every(Boolean)) return;
    slide = { link, end, start: graphPoint(event), pointerId: event.pointerId,
      path: edge.absolutePoints.filter(Boolean).map(p => toModel(edge.view, p)),
      docks: docks.map(p => toModel(edge.view, p)),
      bends: ['custom', 'bezier'].includes(modeOf(link)) && end == null ? controls(link) : null };
    // Capture on the stable canvas so the overlay can be redrawn during drag.
    canvas.setPointerCapture(event.pointerId);
  }

  function finishSlide(commit) {
    if (!slide) return;
    const { link, geometry, pointerId, end } = slide;
    const points = displayedBends.get(link) || slide.points;
    slide = null;
    if (canvas.hasPointerCapture(pointerId)) canvas.releasePointerCapture(pointerId);
    if (!commit || !geometry || (geometry === link.geometry && !points?.length)) {
      if (geometry) { redrawEdge(link); displayHandles(); }
      return;
    }
    const mutation = { type: 'setRelationshipGeometry', diagramGuid: diagramLocator(state.currentDiagram),
      guid: link.ea_guid, geometry };
    if (points) mutation.points = points.map(p => ({ x: Math.round(p.x), y: -Math.round(p.y) }));
    runCommand({ label: end == null ? '调整连线位置' : '调整连线端点', viewport: viewport(),
      inverse: [snapshot(link)], forward: [mutation] });
  }

  // EA stores the middle label separately from docks, bends and the other labels.
  const middleLabel = /(^|[;$])LMT=([^;]*)/;
  function labelOffset(link) {
    const fields = (link.geometry || '').match(middleLabel)?.[2] || '';
    return { x: Number(fields.match(/(?:^|:)OX=(-?\d+)/)?.[1] || 0),
      y: Number(fields.match(/(?:^|:)OY=(-?\d+)/)?.[1] || 0) };
  }

  function labelGeometry(geometry, offset, size) {
    const match = geometry.match(middleLabel);
    const fields = (match?.[2] || ('CX=' + size.width + ':CY=' + size.height +
      ':OX=0:OY=0:HDN=0:BLD=0:ITA=0:UND=0:CLR=-1:ALN=0:DIR=0:ROT=0')).split(':');
    for (const [key, value] of [['OX', offset.x], ['OY', offset.y]]) {
      const index = fields.findIndex(f => f.startsWith(key + '='));
      fields[index < 0 ? fields.length : index] = key + '=' + value;
    }
    const entry = 'LMT=' + fields.join(':');
    if (match) return geometry.replace(middleLabel, match[1] + entry);
    if (geometry.includes('$')) return geometry.replace('$', '$' + entry + ';');
    return geometry + (geometry && !geometry.endsWith(';') ? ';' : '') +
      '$LLB=;LLT=;' + entry + ';LMB=;LRT=;LRB=;IRHS=;ILHS=;';
  }

  function translateLabel(node, offset, scale) {
    node.style.translate = offset.x * scale + 'px ' + offset.y * scale + 'px';
  }

  function startLabel(link, event) {
    const edge = edgeState(link);
    const node = edge.text.node;
    const path = edge.shape.node.querySelector('path');
    const scale = edge.view.scale;
    const box = node.getBoundingClientRect();
    labelDrag = { link, node, path, scale, pointerId:event.pointerId, x:event.clientX, y:event.clientY,
      origin:labelOffset(link), size:{ width:Math.ceil(box.width / scale), height:Math.ceil(box.height / scale) } };
    canvas.setPointerCapture(event.pointerId);
  }

  function moveLabel(event) {
    const d = labelDrag;
    const dx = event.clientX - d.x, dy = event.clientY - d.y;
    if (!d.offset && Math.hypot(dx, dy) < 2) return;
    d.offset = { x:d.origin.x + Math.round(dx / d.scale), y:d.origin.y + Math.round(dy / d.scale) };
    translateLabel(d.node, d.offset, d.scale);
    leader.removeAttribute('hidden');
    const box = d.node.getBoundingClientRect();
    const anchor = d.path.getPointAtLength(d.path.getTotalLength() / 2).matrixTransform(d.path.getScreenCTM());
    const frame = leader.getBoundingClientRect();
    const coords = { x1:anchor.x - frame.left, y1:anchor.y - frame.top,
      x2:box.left + box.width / 2 - frame.left, y2:box.top + box.height / 2 - frame.top };
    for (const [key, value] of Object.entries(coords)) leader.firstElementChild.setAttribute(key, value);
  }

  function finishLabel(commit) {
    if (!labelDrag) return;
    const { link, node, origin, offset, scale, size, pointerId } = labelDrag;
    labelDrag = null;
    leader.setAttribute('hidden', '');
    if (canvas.hasPointerCapture(pointerId)) canvas.releasePointerCapture(pointerId);
    if (!commit || !offset || (offset.x === origin.x && offset.y === origin.y)) {
      translateLabel(node, origin, scale);
      return;
    }
    const mutation = { type:'setRelationshipGeometry', diagramGuid:diagramLocator(state.currentDiagram),
      guid:link.ea_guid, geometry:labelGeometry(link.geometry || '', offset, size) };
    runCommand({ label:'移动连线名称', viewport:viewport(), forward:[mutation], inverse:[snapshot(link)] });
  }

  function keydown(event) {
    if (labelDrag && event.key === 'Escape') {
      finishLabel(false);
      return true;
    }
    if (slide && event.key === 'Escape') {
      finishSlide(false);
      return true;
    }
    if (drag && event.key === 'Escape') {
      finishDrag(false);
      return true;
    }
    if (!event.ctrlKey || !event.shiftKey || event.altKey || event.metaKey) return false;
    const mode = { a: 'auto', c: 'custom', d: 'direct' }[event.key.toLowerCase()];
    if (!mode) return false;
    const links = state.multiSelection.length > 1
      ? state.multiSelection.filter(i => i.kind === 'relationship').map(i => current(i.eaGuid)) : [selected()];
    const targets = links.filter(l => writable(l) && !l.hidden && !l.unplaced);
    if (!targets.length) return false;
    const changed = targets.filter(l => modeOf(l) !== mode);
    if (!state.busy && !event.repeat && changed.length) runCommand({
      label:'连线样式 ' + styles.find(([key]) => key === mode)[1],
      forward:changed.map(l => styleMutation(l,mode,editableBends(mode) && editableBends(modeOf(l)) ? controls(l) : [])),
      inverse:changed.map(snapshot), viewport:viewport()
    });
    return true;
  }

  function bind() {
    canvas.addEventListener('pointerdown', event => {
      if (event.button !== 0 || state.connectMode || state.busy) return;
      const node = event.target.closest('[data-modeler-kind="relationship"]');
      const link = node && current(node.dataset.modelerGuid || node.dataset.connectorLabel);
      if (!link) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      canvas.focus({ preventScroll: true });
      selectObject('relationship', link.ea_guid, { selectCell: true });
      if ((event.ctrlKey || event.shiftKey) && writable(link)) {
        if (editableBends(modeOf(link))) addBend(link, graphPoint(event), event);
        else toast('切换到自定义线型后可添加拐点 (Ctrl+Shift+C)', 'info');
      } else if (writable(link)) {
        if (node.dataset.connectorLabel) startLabel(link, event);
        else startSlide(link, event);
      }
    }, true);
    canvas.addEventListener('pointermove', event => {
      if (drag?.pointerId === event.pointerId) return moveBend(event);
      if (labelDrag?.pointerId === event.pointerId) return moveLabel(event);
      if (!slide || slide.pointerId !== event.pointerId) return;
      const point = graphPoint(event);
      slide.delta = { x: point.x - slide.start.x, y: point.y - slide.start.y };
      if (!slide.geometry && Math.hypot(slide.delta.x, slide.delta.y) < 2) return;
      if (slide.bends) slide.points = slide.bends.map(p => ({ x: p.x + slide.delta.x, y: p.y + slide.delta.y }));
      redrawEdge(slide.link);
      displayHandles();
    });
    canvas.addEventListener('pointerup', event => {
      if (drag?.pointerId === event.pointerId) finishDrag(true);
      if (labelDrag?.pointerId === event.pointerId) finishLabel(true);
      if (slide?.pointerId === event.pointerId) finishSlide(true);
    });
    for (const type of ['pointercancel', 'lostpointercapture']) {
      canvas.addEventListener(type, event => {
        if (drag?.pointerId === event.pointerId) finishDrag(false);
        if (labelDrag?.pointerId === event.pointerId) finishLabel(false);
        if (slide?.pointerId === event.pointerId) finishSlide(false);
      });
    }
    window.addEventListener('blur', () => { finishDrag(false); finishSlide(false); finishLabel(false); });
    canvas.addEventListener('scroll', displayHandles);
  }

  function legacyMove(link) {
    if (!legacy.has(link) || !writable(link)) return null;
    return { type: 'setRelationshipGeometry', diagramGuid: diagramLocator(state.currentDiagram),
      guid: link.ea_guid, points: legacy.get(link).map(p => ({ x: p.x, y: -p.y })) };
  }

  function batchRoute(spacing, proposed, tree = 'OR') {
    const plan = { forward: [], inverse: [], skipped: 0 };
    const diagram = state.currentDiagram;
    if (!diagram || state.busy) return plan;
    const boxes = proposed?.boxes || new Map();
    if (!proposed) for (const [guid, r] of state.diagramRects) {
      boxes.set(guid, { x: r.left, y: -r.top, width: Math.max(20, r.right - r.left),
        height: Math.max(20, r.top - r.bottom) });
    }
    const edges = [];
    for (const link of diagram.geometry.links) {
      const rel = findRelationship(link.ea_guid);
      const from = rel?.source_id || rel?.source?.ea_guid;
      const to = rel?.target_id || rel?.target?.ea_guid;
      const a = boxes.get(from), b = boxes.get(to);
      const managed = /(?:^|;)AGLayout=1;/i.test(link.style);
      const legacyAuto = modeOf(link) === 'auto' && !/(?:^|;)AGLayout=0;/i.test(link.style);
      if (proposed && !link.implicit && !legacyAuto && !managed) continue;
      if (proposed && (link.unplaced || link.hidden || proposed.nested.has(link.ea_guid) ||
          (!proposed.active.has(from) && !proposed.active.has(to)))) continue;
      if (!a || !b || a === b || link.hidden || (!proposed && link.composition?.nested) || !writable(link)) {
        plan.skipped++;
        continue;
      }
      edges.push({ a, b, link });
    }
    if (!edges.length) return plan;
    const paths = window.ModelerRoutes.batchRoute(edges, [...boxes.values()], spacing);
    edges.forEach(({ a, b, link }, i) => {
      const path = paths[i];
      if (!path || path.length < 2) {
        plan.skipped++;
        return;
      }
      proposed?.paths.set(link.ea_guid,path);
      // Old manual offsets refer to the previous route. Keep label formatting
      // but return the name to its path when laying out a new grid.
      const offset = labelOffset(link);
      const geometry = proposed && (offset.x || offset.y)
        ? labelGeometry(link.geometry, {x:0,y:0}, {}) : link.geometry;
      plan.inverse.push(snapshot(link));
      plan.forward.push({ type: 'setRelationshipGeometry', diagramGuid: diagramLocator(diagram),
        guid: link.ea_guid, mode: 3, tree, layoutManaged:!!proposed,
        geometry: window.ModelerRoutes.withDocks(geometry, a, b, path),
        points: path.slice(1, -1).map(p => ({ x: Math.round(p.x), y: -Math.round(p.y) })) });
      if (proposed && link.implicit) plan.inverse.at(-1).restoreImplicit = plan.forward.at(-1);
    });
    return plan;
  }

  function autoAll() {
    if (!state.currentDiagram || state.busy) return;
    const changed = state.currentDiagram.geometry.links.filter(link => !link.unplaced && !link.hidden && !link.composition?.nested && writable(link) && modeOf(link) !== 'auto');
    if (!changed.length) return toast('当前图没有需要切换的可编辑连线', 'info');
    if (!window.confirm('将当前图的 ' + changed.length + ' 条连线改为自动路由？手动拐点将被替换，可一次撤销。')) return;
    const diagramGuid = diagramLocator(state.currentDiagram);
    runCommand({ label: '切换到自动路由', viewport: viewport(), inverse: changed.map(snapshot),
      forward: changed.map(link => ({ type: 'setRelationshipGeometry', diagramGuid, guid: link.ea_guid, mode: 2 })) });
  }

  return { labelGeometry, install, bind, context, inspect, keydown, displayHandles, viewport, snapshot, modeOf, legacyMove, autoAll, batchRoute };
}
