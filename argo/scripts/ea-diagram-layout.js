'use strict';

// Deterministic diagram layout for EA .qea projection and QEA draft writes.
// Framework-generic: placement is derived only from graph topology (nodes and
// directed edges: source -> target) and optional pinned rectangles, never from
// ontology-specific type names. Coordinates follow the EA .qea convention
// everywhere: x grows right (left < right), y grows up (top > bottom; boxes
// below the origin carry negative y). Earlier code used top < bottom, which EA
// interprets as a negative rectangle height and renders collapsed/stacked.

const DEFAULTS = Object.freeze({
  nodeWidth: 180,
  nodeHeight: 90,
  gapX: 60,
  gapY: 80,
  margin: 40,
  maxColumns: 6,
});

function normalizeRect(rect) {
  if (!rect || typeof rect !== 'object' || Array.isArray(rect)) {
    throw new Error('geometry must be an object with left, top, right, bottom');
  }
  const values = {};
  for (const key of ['left', 'top', 'right', 'bottom']) {
    const value = Number(rect[key]);
    if (!Number.isFinite(value)) {
      throw new Error(`geometry.${key} must be a finite number`);
    }
    values[key] = value;
  }
  const left = Math.min(values.left, values.right);
  const right = Math.max(values.left, values.right);
  const top = Math.max(values.top, values.bottom);
  const bottom = Math.min(values.top, values.bottom);
  if (right <= left || top <= bottom) {
    throw new Error('geometry must have positive width and height');
  }
  return { left, top, right, bottom };
}

// Lenient variant for reading stored rows that may predate the convention:
// returns null instead of throwing when the rect is unusable.
function rectLoose(rect) {
  if (!rect || typeof rect !== 'object' || Array.isArray(rect)) return null;
  const left = Math.min(Number(rect.left), Number(rect.right));
  const right = Math.max(Number(rect.left), Number(rect.right));
  const top = Math.max(Number(rect.top), Number(rect.bottom));
  const bottom = Math.min(Number(rect.top), Number(rect.bottom));
  if (![left, right, top, bottom].every(Number.isFinite)) return null;
  if (right <= left || top <= bottom) return null;
  return { left, top, right, bottom };
}

// y is the TOP coordinate; in EA coordinates the box extends DOWNWARD from it
// toward a numerically smaller bottom (negative y below the origin).
function rectAt(x, top, width, height) {
  return { left: x, top, right: x + width, bottom: top - height };
}

function rectsOverlap(a, b) {
  return a.left < b.right && b.left < a.right && a.top > b.bottom && b.top > a.bottom;
}

function serializeRoutePoints(points) {
  if (!Array.isArray(points)) {
    throw new Error('route points must be an array of {x,y}');
  }
  const parts = [];
  for (const point of points) {
    const x = Number(point && point.x);
    const y = Number(point && point.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      throw new Error('route points must have finite x and y numbers');
    }
    parts.push(`${x}:${y}`);
  }
  return parts.join(';');
}

function buildEdges(nodeIds, edges) {
  const idSet = new Set(nodeIds);
  const seen = new Set();
  const list = [];
  for (const edge of Array.isArray(edges) ? edges : []) {
    if (!edge) continue;
    const source = String(edge.source === undefined || edge.source === null ? '' : edge.source);
    const target = String(edge.target === undefined || edge.target === null ? '' : edge.target);
    if (!idSet.has(source) || !idSet.has(target) || source === target) continue;
    const key = source + '\u0000' + target;
    if (seen.has(key)) continue;
    seen.add(key);
    list.push({ source, target });
  }
  list.sort((a, b) => (a.source < b.source ? -1 : a.source > b.source ? 1 : a.target < b.target ? -1 : a.target > b.target ? 1 : 0));
  return list;
}

// Break cycles by ignoring back edges found in a deterministic DFS. The result
// is a DAG usable for layered placement; every node keeps at least its tree edges.
function acyclicEdges(nodeIds, edges) {
  const adjacency = new Map(nodeIds.map((id) => [id, []]));
  for (const edge of edges) adjacency.get(edge.source).push(edge.target);
  for (const list of adjacency.values()) list.sort();
  const state = new Map();
  const back = new Set();
  for (const start of [...nodeIds].sort()) {
    if (state.get(start) === 2) continue;
    const stack = [{ id: start, index: 0 }];
    state.set(start, 1);
    while (stack.length) {
      const frame = stack[stack.length - 1];
      const neighbors = adjacency.get(frame.id) || [];
      if (frame.index >= neighbors.length) {
        state.set(frame.id, 2);
        stack.pop();
        continue;
      }
      const next = neighbors[frame.index++];
      const nextState = state.get(next) || 0;
      if (nextState === 1) {
        back.add(frame.id + '\u0000' + next);
      } else if (nextState === 0) {
        state.set(next, 1);
        stack.push({ id: next, index: 0 });
      }
    }
  }
  return edges.filter((edge) => !back.has(edge.source + '\u0000' + edge.target));
}

function assignLayers(nodeIds, dagEdges) {
  const indegree = new Map(nodeIds.map((id) => [id, 0]));
  const outgoing = new Map(nodeIds.map((id) => [id, []]));
  for (const edge of dagEdges) {
    indegree.set(edge.target, indegree.get(edge.target) + 1);
    outgoing.get(edge.source).push(edge.target);
  }
  for (const list of outgoing.values()) list.sort();
  const layer = new Map(nodeIds.map((id) => [id, 0]));
  const ready = nodeIds.filter((id) => indegree.get(id) === 0).sort();
  while (ready.length) {
    ready.sort();
    const id = ready.shift();
    for (const target of outgoing.get(id)) {
      layer.set(target, Math.max(layer.get(target), layer.get(id) + 1));
      indegree.set(target, indegree.get(target) - 1);
      if (indegree.get(target) === 0) ready.push(target);
    }
  }
  return layer;
}

function barycenter(id, predecessors, index) {
  const values = predecessors.map((pred) => index.get(pred)).filter((value) => value !== undefined);
  if (!values.length) return Number.MAX_SAFE_INTEGER;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function orderLayers(nodeIds, dagEdges, layer) {
  const layers = new Map();
  for (const id of nodeIds) {
    const key = layer.get(id);
    if (!layers.has(key)) layers.set(key, []);
    layers.get(key).push(id);
  }
  for (const list of layers.values()) list.sort();
  const predecessors = new Map(nodeIds.map((id) => [id, []]));
  for (const edge of dagEdges) predecessors.get(edge.target).push(edge.source);
  const keys = [...layers.keys()].sort((a, b) => a - b);
  for (let i = 1; i < keys.length; i++) {
    const prev = layers.get(keys[i - 1]);
    const index = new Map(prev.map((id, position) => [id, position]));
    const list = layers.get(keys[i]);
    list.sort((a, b) => {
      const ba = barycenter(a, predecessors.get(a), index);
      const bb = barycenter(b, predecessors.get(b), index);
      if (ba !== bb) return ba - bb;
      return a < b ? -1 : a > b ? 1 : 0;
    });
  }
  return layers;
}

// Compute deterministic box positions for a diagram.
//   nodes   : [{ id, width?, height? }]
//   edges   : [{ source, target }] (directed; source is placed above target)
//   pinned  : { id: {left,top,right,bottom} } fixed rects (preserve mode only)
//   mode    : 'relayout' (ignore pinned, arrange everything) | 'preserve'
// Returns { positions: { id: rect }, pinned: [id...], placed: [id...] }.
function layoutDiagramNodes(input = {}) {
  const options = { ...DEFAULTS, ...(input.options || {}) };
  const mode = input.mode === 'preserve' ? 'preserve' : 'relayout';
  const nodes = [];
  const nodeById = new Map();
  for (const raw of Array.isArray(input.nodes) ? input.nodes : []) {
    const id = String(raw && raw.id !== undefined && raw.id !== null ? raw.id : '');
    if (id === '' || nodeById.has(id)) continue;
    const node = {
      id,
      width: Number.isFinite(Number(raw.width)) && Number(raw.width) > 0 ? Number(raw.width) : options.nodeWidth,
      height: Number.isFinite(Number(raw.height)) && Number(raw.height) > 0 ? Number(raw.height) : options.nodeHeight,
    };
    nodes.push(node);
    nodeById.set(id, node);
  }
  const pinned = new Map();
  if (mode === 'preserve' && input.pinned) {
    const entries = input.pinned instanceof Map ? input.pinned.entries() : Object.entries(input.pinned);
    for (const [rawId, rawRect] of entries) {
      const id = String(rawId);
      if (!nodeById.has(id)) continue;
      const rect = rectLoose(rawRect);
      if (rect) pinned.set(id, rect);
    }
  }
  const positions = {};
  for (const [id, rect] of pinned) positions[id] = rect;
  const freeNodes = nodes
    .filter((node) => !pinned.has(node.id))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  if (!freeNodes.length) {
    return { positions, pinned: [...pinned.keys()].sort(), placed: [] };
  }

  const edges = buildEdges(nodes.map((node) => node.id), input.edges);
  const degree = new Map(nodes.map((node) => [node.id, 0]));
  for (const edge of edges) {
    degree.set(edge.source, degree.get(edge.source) + 1);
    degree.set(edge.target, degree.get(edge.target) + 1);
  }
  const connectedIds = nodes
    .filter((node) => degree.get(node.id) > 0)
    .map((node) => node.id)
    .sort();
  const isolatedIds = nodes
    .filter((node) => degree.get(node.id) === 0)
    .map((node) => node.id)
    .sort();

  const candidates = new Map();
  // EA y grows upward: the first row sits just below the origin (negative y)
  // and subsequent rows continue downward (more negative top coordinates).
  let cursorTop = -options.margin;
  if (connectedIds.length) {
    const idSet = new Set(connectedIds);
    const connectedEdges = edges.filter((edge) => idSet.has(edge.source) && idSet.has(edge.target));
    const dag = acyclicEdges(connectedIds, connectedEdges);
    const layer = assignLayers(connectedIds, dag);
    const layers = orderLayers(connectedIds, dag, layer);
    const keys = [...layers.keys()].sort((a, b) => a - b);
    let maxRowWidth = 0;
    const rows = [];
    for (const key of keys) {
      const ids = layers.get(key);
      let width = 0;
      let height = 0;
      for (const id of ids) {
        const node = nodeById.get(id);
        width += node.width;
        height = Math.max(height, node.height);
      }
      width += options.gapX * Math.max(0, ids.length - 1);
      maxRowWidth = Math.max(maxRowWidth, width);
      rows.push({ ids, width, height });
    }
    for (const row of rows) {
      const offsetX = options.margin + Math.round((maxRowWidth - row.width) / 2);
      let x = offsetX;
      for (const id of row.ids) {
        const node = nodeById.get(id);
        const top = cursorTop - Math.round((row.height - node.height) / 2);
        candidates.set(id, rectAt(x, top, node.width, node.height));
        x += node.width + options.gapX;
      }
      cursorTop -= row.height + options.gapY;
    }
  }

  if (isolatedIds.length) {
    const columns = Math.min(Math.max(1, options.maxColumns), isolatedIds.length);
    const cellWidth = Math.max(...isolatedIds.map((id) => nodeById.get(id).width));
    const cellHeight = Math.max(...isolatedIds.map((id) => nodeById.get(id).height));
    isolatedIds.forEach((id, index) => {
      const node = nodeById.get(id);
      const column = index % columns;
      const row = Math.floor(index / columns);
      candidates.set(
        id,
        rectAt(
          options.margin + column * (cellWidth + options.gapX),
          cursorTop - row * (cellHeight + options.gapY),
          node.width,
          node.height,
        ),
      );
    });
  }

  const occupied = [...pinned.values()].map((rect) => ({ ...rect }));
  const placed = [];
  for (const node of freeNodes) {
    let candidate = candidates.get(node.id) || rectAt(options.margin, cursorTop, node.width, node.height);
    let guard = 0;
    while (occupied.some((rect) => rectsOverlap(candidate, rect)) && guard < 10000) {
      candidate = {
        left: candidate.left,
        top: candidate.top - (node.height + options.gapY),
        right: candidate.right,
        bottom: candidate.bottom - (node.height + options.gapY),
      };
      guard += 1;
    }
    positions[node.id] = candidate;
    occupied.push(candidate);
    placed.push(node.id);
  }

  return { positions, pinned: [...pinned.keys()].sort(), placed: placed.sort() };
}

// Human-readability diagnostics for a diagram.
//   elements: [{ id, geometry: {left,top,right,bottom} }]
//   relationshipCount / relationships
//   maxElementsPerView: optional advisory cap from the schema bundle
function layoutHealth(input = {}) {
  const elements = Array.isArray(input.elements) ? input.elements : [];
  const rects = [];
  const missingGeometry = [];
  for (const element of elements) {
    const id = String(
      element && (element.id !== undefined ? element.id
        : element.ea_guid !== undefined ? element.ea_guid
          : element.guid !== undefined ? element.guid : ''),
    );
    const rect = rectLoose(element && element.geometry);
    if (rect) rects.push({ id, rect });
    else missingGeometry.push(id);
  }
  const overlaps = [];
  for (let i = 0; i < rects.length; i++) {
    for (let j = i + 1; j < rects.length; j++) {
      if (rectsOverlap(rects[i].rect, rects[j].rect)) {
        overlaps.push({ a: rects[i].id, b: rects[j].id });
      }
    }
  }
  const warnings = [];
  if (overlaps.length) {
    warnings.push(`${overlaps.length} overlapping element pair(s) found; run layoutDiagram (or setDiagramLayout) so the diagram is readable`);
  }
  if (missingGeometry.length) {
    warnings.push(`${missingGeometry.length} element(s) have no geometry; run layoutDiagram to place them`);
  }
  const max = input.maxElementsPerView;
  if (Number.isInteger(max) && max > 0 && elements.length > max) {
    warnings.push(`view has ${elements.length} elements (recommended max ${max}); split into layered sub-views using whole-part hierarchy relationships (composition/aggregation) instead of cramming one diagram`);
  }
  const relationshipCount = Number.isInteger(input.relationshipCount)
    ? input.relationshipCount
    : (Array.isArray(input.relationships) ? input.relationships.length : 0);
  return {
    elementCount: elements.length,
    relationshipCount,
    overlapCount: overlaps.length,
    overlaps,
    missingGeometry,
    warnings,
  };
}

module.exports = {
  DEFAULTS,
  normalizeRect,
  rectLoose,
  rectAt,
  rectsOverlap,
  serializeRoutePoints,
  layoutDiagramNodes,
  layoutHealth,
};
