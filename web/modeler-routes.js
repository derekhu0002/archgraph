'use strict';

// Model coordinates, positive Y down. Endpoints belong to the graph's terminal
// cells; this module only supplies intermediate points, never fixed anchors.
(() => {
  const center = r => ({ x: r.x + r.width / 2, y: r.y + r.height / 2 });
  const same = (a, b) => a.x === b.x && a.y === b.y;
  const distance = (a, b) => Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
  const inside = (p, r) => p.x >= r.x && p.x <= r.x + r.width && p.y >= r.y && p.y <= r.y + r.height;
  const intersects = (a, b) => a.x < b.x + b.width && a.x + a.width > b.x &&
    a.y < b.y + b.height && a.y + a.height > b.y;
  const aligned = (p, q) => p.x === q.x || p.y === q.y;
  const elbow = (p, q, vertical) => vertical ? { x: p.x, y: q.y } : { x: q.x, y: p.y };

  function compact(path) {
    const result = [];
    for (const p of path) {
      const b = result.at(-1), a = result.at(-2);
      if (b && same(p, b)) continue;
      if (a && aligned(a, p) && distance(a, p) === distance(a, b) + distance(b, p)) result.pop();
      result.push(p);
    }
    return result.slice(1, -1);
  }

  // For tree modes siblings approach the same parent along a common trunk.
  function trunk(s, t, a, b, vertical, tree) {
    const axis = vertical ? 'y' : 'x';
    const size = vertical ? 'height' : 'width';
    const direction = Math.sign(t[axis] - s[axis]) || 1;
    const start = s[axis] + direction * a[size] / 2;
    const end = t[axis] - direction * b[size] / 2;
    const gap = (end - start) * direction;
    const mid = gap > 0 ? end - direction * (tree ? Math.min(gap / 2, 28) : gap / 2)
      : Math.min(a[axis], b[axis]) - 24;
    return [{ ...s, [axis]: mid }, { ...t, [axis]: mid }];
  }

  // A segment may run along the padded box boundary.
  function crosses(p, q, box) {
    return Math.min(p.x, q.x) < box.x + box.width && Math.max(p.x, q.x) > box.x &&
      Math.min(p.y, q.y) < box.y + box.height && Math.max(p.y, q.y) > box.y;
  }

  function padded(r, n) {
    return { x: r.x - n, y: r.y - n, width: r.width + 2 * n, height: r.height + 2 * n };
  }

  // A* over the terminal centers and the sides of blocking rectangles. The
  // incoming axis is part of each state so a turn can have a small cost.
  function detour(s, t, a, b, blocks) {
    function axes(axis, size) {
      const values = [s[axis], t[axis]];
      for (const r of [...blocks, padded(a, 12), padded(b, 12)]) values.push(r[axis], r[axis] + r[size]);
      return [...new Set(values)].sort((x, y) => x - y);
    }
    const xs = axes('x', 'width'), ys = axes('y', 'height');
    const costs = new Map(), pending = [];
    function offer(i, j, dir, prev) {
      const p = { x: xs[i], y: ys[j] };
      const cost = prev ? prev.cost + distance(prev.p, p) + (prev.dir && prev.dir !== dir ? 16 : 0) : 0;
      const id = (j * xs.length + i) * 3 + dir;
      if (cost >= (costs.get(id) ?? Infinity)) return;
      costs.set(id, cost);
      const score = cost + distance(p, t);
      let lo = 0, hi = pending.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (pending[mid].score > score) lo = mid + 1;
        else hi = mid;
      }
      pending.splice(lo, 0, { i, j, p, id, dir, prev, cost, score });
    }
    offer(xs.indexOf(s.x), ys.indexOf(s.y), 0, null);
    while (pending.length) {
      const node = pending.pop();
      if (node.cost !== costs.get(node.id)) continue;
      if (same(node.p, t)) {
        const path = [];
        for (let n = node; n; n = n.prev) path.push(n.p);
        return compact(path.reverse());
      }
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        let i = node.i + dx, j = node.j + dy;
        // Grid lines can fall inside a terminal. Skip to the next external
        // crossing, allowing only the first/last segment to enter its box.
        while (i >= 0 && i < xs.length && j >= 0 && j < ys.length) {
          const q = { x: xs[i], y: ys[j] };
          if (same(q, t) || (!inside(q, a) && !inside(q, b))) {
            if ((!node.prev || !crosses(node.p, q, a)) && (same(q, t) || !crosses(node.p, q, b)) &&
                !blocks.some(r => crosses(node.p, q, r))) offer(i, j, dx ? 1 : 2, node);
            break;
          }
          i += dx;
          j += dy;
        }
      }
    }
    return null;
  }

  function automatic(s, t, a, b, obstacles, square) {
    const vertical = Math.abs(t.y - s.y) - (a.height + b.height) / 2 >
      Math.abs(t.x - s.x) - (a.width + b.width) / 2;
    const elbows = [[elbow(s, t, vertical)], [elbow(s, t, !vertical)]];
    const trunks = [trunk(s, t, a, b, vertical, false), trunk(s, t, a, b, !vertical, false)];
    const options = aligned(s, t) ? [[]] : square ? trunks.concat(elbows) : elbows.concat(trunks);
    const blockers = obstacles.filter(r => !intersects(r, a) && !intersects(r, b));
    const usable = options.filter(points => points.every(p => !inside(p, a) && !inside(p, b)));
    for (const gap of [12, 1, 0]) {
      const boxes = blockers.map(r => padded(r, gap));
      // Most connectors need no grid. For obstructed links grow the search
      // space only when a newly considered segment encounters another box.
      const hit = new Set();
      function clear(points) {
        const path = [s, ...points, t];
        let ok = true;
        for (const r of boxes) {
          if (path.some((p, i) => i && crosses(path[i - 1], p, r))) {
            hit.add(r);
            ok = false;
          }
        }
        return ok;
      }
      for (const points of usable) {
        if (clear(points)) return compact([s, ...points, t]);
      }
      while (hit.size) {
        const points = detour(s, t, a, b, [...hit]);
        if (!points) break;
        const count = hit.size;
        if (clear(points)) return points;
        if (count === hit.size) break;
      }
    }
    return usable[0] || [];
  }

  // Stale waypoints can turn back along the same segment, or one pixel
  // beside it. Distinguish that from a short step continuing forward.
  function foldIndex(path) {
    const side = (a,b,p) => (b.x-a.x)*(p.y-a.y)-(b.y-a.y)*(p.x-a.x);
    const runs=[];
    for(let i=1;i<path.length;i++) {
      const p=path[i-1], q=path[i];
      const x=q.x-p.x, y=q.y-p.y, length=Math.hypot(x,y);
      if(length<1e-6) continue;
      for(let j=runs.length-1;j>=0;j--) {
        const r=runs[j];
        if(j<runs.length-1 && side(r.p,r.q,p)*side(r.p,r.q,q)<0 &&
            side(p,q,r.p)*side(p,q,r.q)<0) return i-1;
        if (r.x*x+r.y*y >= -0.995*r.length*length) continue;
        if (distance(r.q,p)<=4) return i-1;
        // A detour can return to an earlier run without a proper crossing.
        const project=v=>((v.x-r.p.x)*r.x+(v.y-r.p.y)*r.y)/r.length;
        const overlap=Math.min(r.length,project(p))-Math.max(0,project(q));
        if (overlap>.01 && Math.max(Math.abs(side(r.p,r.q,p)),Math.abs(side(r.p,r.q,q)))<=4*r.length)
          return i-1;
      }
      runs.push({p,q,x,y,length});
    }
    return -1;
  }
  const folded=path=>foldIndex(path)>=0;

  // A manual dock on the far side of a moved box must not route back through
  // its own shape. Center placeholders are automatic perimeter intersections.
  function inward(box,p,q) {
    const eps=.01;
    const normals=[];
    if(Math.abs(p.x-box.x)<eps) normals.push(q.x-p.x);
    if(Math.abs(p.x-box.x-box.width)<eps) normals.push(p.x-q.x);
    if(Math.abs(p.y-box.y)<eps) normals.push(q.y-p.y);
    if(Math.abs(p.y-box.y-box.height)<eps) normals.push(p.y-q.y);
    return normals.length && normals.every(d=>d>eps);
  }

  function repair(a,b,path,mode,obstacles=[]) {
    const last=path.length-1;
    if(last<1 || (!folded(path) && !inward(a,path[0],path[1]) &&
        !inward(b,path[last],path[last-1]))) return null;
    // Recover only the rendered path. Preserve the original EA geometry for undo.
    const s=center(a), t=center(b);
    if(mode==='direct') return [s,t];
    if(mode==='custom'||mode==='bezier') {
      const pins=path.slice(1,-1).filter(p=>!inside(p,a)&&!inside(p,b));
      // Remove only the offending turn. Keep unrelated hand-placed bends.
      while (pins.length) {
        const turn=foldIndex([s,...pins,t]);
        if (turn<1) break;
        pins.splice(turn-1,1);
        if (turn>1 && turn<=pins.length && same(pins[turn-2],pins[turn-1])) pins.splice(turn-1,1);
      }
      return [s,...pins,t];
    }
    const natural=routes(a,b,obstacles,mode);
    if(!folded([s,...natural,t])) return [s,...natural,t];
    return [s,...automatic(s,t,a,b,obstacles,false),t];
  }

  function routes(a, b, obstacles = [], mode = 'auto', custom = [], onRepair) {
    if (!a || !b || mode === 'direct') return [];
    const s = center(a), t = center(b);
    const pins = custom.filter(p => Number.isFinite(p.x) && Number.isFinite(p.y) &&
      !inside(p, a) && !inside(p, b)).map(({ x, y }) => ({ x, y }));
    if (mode === 'custom') return pins;
    if (mode === 'tree-vertical' || mode === 'tree-horizontal') {
      const vertical = mode === 'tree-vertical';
      if (vertical ? s.x === t.x : s.y === t.y) return [];
      return trunk(s, t, a, b, vertical, true);
    }
    if (mode === 'lateral-vertical' || mode === 'lateral-horizontal') {
      if (aligned(s, t)) return [];
      const bend = elbow(s, t, mode === 'lateral-vertical');
      if (!inside(bend, a) && !inside(bend, b)) return [bend];
    }
    const square = mode === 'orthogonal-square' || mode === 'orthogonal-rounded';
    if (square && pins.length) {
      const path = [s];
      for (const q of [...pins, t]) {
        const p = path.at(-1);
        const avoid = [];
        if (p !== s) avoid.push(a);
        if (q !== t) avoid.push(b);
        let segment = [];
        if (!aligned(p, q)) {
          const previous = path.at(-2);
          let vertical = Math.abs(q.y - p.y) > Math.abs(q.x - p.x);
          if (previous) {
            // Carry on through a waypoint, except when doing so would double
            // back over the incoming segment.
            vertical = previous.x === p.x ? (p.y - previous.y) * (q.y - p.y) > 0
              : (p.x - previous.x) * (q.x - p.x) < 0;
          }
          const bend = elbow(p, q, vertical);
          segment.push(inside(bend, a) || inside(bend, b) ? elbow(p, q, !vertical) : bend);
        }
        // Two adjacent pins may straddle the terminals so both possible
        // elbows lie inside boxes. Keep the pins and reroute just that span.
        const first = segment[0] || q;
        if (avoid.some(r => crosses(p, first, r) || crosses(first, q, r))) {
          const source = p === s ? a : { ...p, width: 0, height: 0 };
          const target = q === t ? b : { ...q, width: 0, height: 0 };
          segment = automatic(p, q, source, target, avoid, false);
        }
        path.push(...segment, q);
      }
      if (folded(path)) {
        const repaired = automatic(s, t, a, b, obstacles, false);
        onRepair?.(repaired);
        return repaired;
      }
      return compact(path);
    }
    return automatic(s, t, a, b, obstacles, square);
  }

  function insertBend(polyline, point) {
    const bends = polyline.slice(1, -1).map(({ x, y }) => ({ x, y }));
    if (polyline.length < 2 || polyline.some(p => same(p, point))) return bends;
    let index = 0, nearest = Infinity;
    for (let i = 1; i < polyline.length; i++) {
      const p = polyline[i - 1], q = polyline[i];
      const dx = q.x - p.x, dy = q.y - p.y;
      const projection = ((point.x - p.x) * dx + (point.y - p.y) * dy) / (dx * dx + dy * dy || 1);
      const u = Math.min(1, Math.max(0, projection));
      const d = Math.hypot(point.x - p.x - u * dx, point.y - p.y - u * dy);
      if (d < nearest) { index = i - 1; nearest = d; }
    }
    bends.splice(index, 0, { x: point.x, y: point.y });
    return bends;
  }

  // EA dock coordinates are offsets from the element center, positive Y up.
  // Sliding a stroke changes its offset along each border, never its terminal cell.
  function docked(a, b, obstacles, mode, geometry = '', delta = { x: 0, y: 0 }) {
    const read = key => Number(new RegExp('(?:^|;)' + key + '=(-?[0-9.]+)(?:;|$)').exec(geometry)?.[1]) || 0;
    const s = center(a), t = center(b);
    const bends = routes(a, b, obstacles, mode);
    const slide = (box, origin, next, prefix) => {
      const dx = next.x - origin.x, dy = next.y - origin.y;
      const factor = Math.max(Math.abs(dx) / box.width, Math.abs(dy) / box.height) * 2 || 1;
      const side = Math.abs(dx) / box.width >= Math.abs(dy) / box.height;
      const ox = read(prefix + 'X'), oy = -read(prefix + 'Y');
      const limit = (n, size) => Math.max(1 - size / 2, Math.min(size / 2 - 1, Math.round(n)));
      if (side) {
        const previous = Math.abs(Math.abs(ox) - box.width / 2) < 1 ? oy : dy / factor;
        return { x: origin.x + (Math.sign(dx) || 1) * box.width / 2,
          y: origin.y + limit(previous + delta.y, box.height) };
      }
      const previous = Math.abs(Math.abs(oy) - box.height / 2) < 1 ? ox : dx / factor;
      return { x: origin.x + limit(previous + delta.x, box.width),
        y: origin.y + Math.sign(dy) * box.height / 2 };
    };
    const start = slide(a, s, bends[0] || t, 'S');
    const end = slide(b, t, bends.at(-1) || s, 'E');
    if (mode !== 'direct' && bends.length) {
      const firstAxis = bends[0].x === s.x ? 'x' : 'y';
      const lastAxis = bends.at(-1).x === t.x ? 'x' : 'y';
      bends[0][firstAxis] = start[firstAxis];
      bends.at(-1)[lastAxis] = end[lastAxis];
    } else if (mode !== 'direct') {
      if (s.x === t.x) start.x = end.x = s.x + Math.min(Math.abs(start.x - s.x), Math.abs(end.x - t.x)) * Math.sign(start.x - s.x);
      if (s.y === t.y) start.y = end.y = s.y + Math.min(Math.abs(start.y - s.y), Math.abs(end.y - t.y)) * Math.sign(start.y - s.y);
    }
    return [start, ...bends, end];
  }

  // Prefer the existing orthogonal runs. When a dock turns a corner, join
  // short outward leads instead, so the line cannot cut through its terminal.
  function adjustDocks(a, b, obstacles, ends, original, delta) {
    const [s, t] = ends;
    const axis = (r, p) => Math.min(Math.abs(p.x - r.x), Math.abs(p.x - r.x - r.width)) < .001 ? 'x' : 'y';
    const first = axis(a, s), last = axis(b, t);
    const lead = (r, p, dir) => ({ ...p, [dir]: p[dir] + (p[dir] < center(r)[dir] ? -12 : 12) });
    const from = lead(a, s, first), to = lead(b, t, last);
    const blocks = obstacles.filter(r => !inside(s, r) && !inside(t, r));
    const valid = path => !folded(path) && path.every((p,i) => {
      if (!i) return true;
      const q = path[i-1];
      return aligned(p,q) && !crosses(p,q,a) && !crosses(p,q,b) && !blocks.some(r => crosses(p,q,r));
    });
    const pins = original.slice(1,-1).map(p => ({ x: Math.round(p.x + delta.x), y: Math.round(p.y + delta.y) }));
    if (pins.length) {
      const start = first === 'x' ? 'y' : 'x', end = last === 'x' ? 'y' : 'x';
      pins[0][start] = s[start];
      pins.at(-1)[end] = t[end];
      const path = [s, ...pins, t];
      if ((pins[0][first]-s[first])*(from[first]-s[first]) > 0 &&
          (pins.at(-1)[last]-t[last])*(to[last]-t[last]) > 0 && valid(path)) return compact(path);
    }
    if (aligned(s,t) && valid([s,t])) return [];
    const middle = first === last ? Math.round((from[first] + to[first]) / 2) : null;
    const joins = middle === null ? [elbow(from,to,first === 'y')] :
      [{ ...from, [first]: middle }, { ...to, [last]: middle }];
    const path = [s, from, ...joins, to, t];
    if (valid(path)) return compact(path);
    const bends = detour(from, to, a, b, [...blocks, a, b]);
    return compact([s, from, ...(bends || joins), to, t]);
  }

  function withDocks(geometry, a, b, path) {
    const s = center(a), t = center(b);
    const tokens = { SX: path[0].x - s.x, SY: s.y - path[0].y, EX: path.at(-1).x - t.x, EY: t.y - path.at(-1).y };
    const rest = (geometry || '').replace(/(^|;)(?:SX|SY|EX|EY)=[^;]*/g, '').replace(/^;/, '');
    return Object.entries(tokens).map(([k, v]) => k + '=' + Math.round(v) + ';').join('') + rest;
  }

  // Some legacy paths include both endpoint coordinates. Only recognize a pair
  // on the corresponding outlines, never discard an arbitrary first/last bend.
  function manualBends(a, b, points) {
    const border = (p, r) => r && inside(p, r) &&
      (p.x === r.x || p.x === r.x + r.width || p.y === r.y || p.y === r.y + r.height);
    return points.length >= 2 && border(points[0], a) && border(points.at(-1), b) ? points.slice(1, -1) : points;
  }

  // Plan a diagram in model units. Each accepted stroke reserves a lane for
  // later links. Preserve input order in the result, including unroutable links.
  function batchRoute(edges, obstacles, spacing = 12) {
    const step = Math.max(1, Math.round(Number(spacing) || 12));
    const used = [];
    function penalty(p, q) {
      let extra = 0;
      const axis = p.x === q.x ? 'x' : 'y';
      const along = axis === 'x' ? 'y' : 'x';
      const lo = Math.min(p[along], q[along]), hi = Math.max(p[along], q[along]);
      for (const lane of used) {
        if (lane.axis === axis) {
          const gap = Math.abs(lane.pos - p[axis]);
          if (gap >= step) continue;
          const overlap = Math.min(hi, lane.hi) - Math.max(lo, lane.lo);
          if (overlap > 0) extra += (step - gap) * 60 + overlap * (gap ? 1 : 8);
        } else if (lane.pos >= lo && lane.pos <= hi && p[axis] >= lane.lo && p[axis] <= lane.hi) {
          extra += 32 * step;
        }
      }
      return extra;
    }

    function plan({ a, b }) {
      if (!a || !b || a === b || intersects(a, b)) return null;
      // A shared frame encloses the route, unlike a blocker around just one terminal.
      const contains = (frame, r) => frame.x <= r.x && frame.y <= r.y &&
        frame.x + frame.width >= r.x + r.width && frame.y + frame.height >= r.y + r.height;
      const frames = [], blocks = [];
      for (const r of obstacles) {
        if (r === a || r === b) continue;
        const shared = contains(r, a) && contains(r, b);
        if (shared) frames.push(r);
        if (r.nestedFrame && (contains(r,a)||contains(r,b))) {
          // Cross the owning frame through its sides, keeping its caption clear.
          blocks.push({...r,height:Math.min(36,r.height)});
        } else if (!shared) blocks.push(r);
      }
      const start = center(a), end = center(b);
      const hit = new Set();
      let best = null, cost = Infinity;
      // Work from interior seeds, then clip the first and last legs to their
      // respective borders. Only perpendicular approaches are admissible.
      function clip(r, p, q) {
        if (p.x === q.x) return { x: p.x, y: q.y > p.y ? r.y + r.height : r.y };
        return { x: q.x > p.x ? r.x + r.width : r.x, y: p.y };
      }
      function offer(s, t, bends, offset) {
        if (bends.some(p => inside(p, a) || inside(p, b) || frames.some(r => !inside(p, r)))) return;
        const path = [s, ...bends, t];
        path[0] = clip(a, s, path[1]);
        path[path.length - 1] = clip(b, t, bends.at(-1) || s);
        let score = bends.length * step * 2 + Math.abs(offset);
        for (let i = 1; i < path.length; i++) {
          const p = path[i - 1], q = path[i];
          if (same(p, q) || !aligned(p, q) || crosses(p, q, a) || crosses(p, q, b)) return;
          score += distance(p, q);
        }
        if (score >= cost || folded(path)) return;
        let blocked = false;
        for (const r of blocks) {
          for (let i = 1; i < path.length; i++) {
            if (crosses(path[i - 1], path[i], r)) {
              hit.add(r);
              blocked = true;
              break;
            }
          }
        }
        if (blocked) return;
        for (let i = 1; i < path.length; i++) {
          score += penalty(path[i - 1], path[i]);
          if (score >= cost || folded(path)) return;
        }
        best = path;
        cost = score;
      }

      // Aligned links, elbows and two-turn detours cover most diagrams. Try
      // alternative ports when a previously routed edge occupies the center.
      const seeds = [];
      for (const offset of [0, step, -step, 2 * step, -2 * step, 3 * step, -3 * step]) {
        const seed = (r, c) => {
          const shift = (v, size) => Math.max(v - size / 2 + 1, Math.min(v + size / 2 - 1, Math.round(v + offset)));
          return { x: shift(c.x, r.width), y: shift(c.y, r.height) };
        };
        const s = seed(a, start), t = seed(b, end);
        seeds.push({ s, t, offset });
        if (aligned(s, t)) offer(s, t, [], offset);
        else {
          offer(s, t, [elbow(s, t, false)], offset);
          offer(s, t, [elbow(s, t, true)], offset);
        }
        if (best?.length === 2 && cost === distance(...best) + Math.abs(offset)) return best;
      }
      for (const axis of ['x', 'y']) {
        const size = axis === 'x' ? 'width' : 'height';
        const positions = new Set([Math.round((start[axis] + end[axis]) / 2)]);
        for (const r of [a, b, ...hit]) {
          for (const gap of [step, 2 * step, 3 * step]) {
            positions.add(Math.floor(r[axis] - gap));
            positions.add(Math.ceil(r[axis] + r[size] + gap));
          }
        }
        for (const { s, t, offset } of seeds) {
          for (const pos of positions) {
            if (pos === s[axis] || pos === t[axis]) continue;
            offer(s, t, [{ ...s, [axis]: pos }, { ...t, [axis]: pos }], offset);
          }
        }
      }
      // In a maze, reuse the existing A* search, adding only blockers that
      // actually invalidate a candidate to avoid a diagram-wide Cartesian grid.
      if (!best || cost > distance(start, end) + 10 * step) {
        for (const gap of [step, 1, 0]) {
          const { s, t } = seeds[0];
          let count;
          do {
            count = hit.size;
            const bends = detour(s, t, a, b, [...hit].map(r => padded(r, gap)));
            if (!bends) break;
            offer(s, t, bends, 0);
          } while (hit.size > count);
          if (best) break;
        }
      }
      return best;
    }

    return edges.map(edge => {
      const path = plan(edge);
      if (path) for (let i = 1; i < path.length; i++) {
        const p = path[i - 1], q = path[i];
        const axis = p.x === q.x ? 'x' : 'y';
        const along = axis === 'x' ? 'y' : 'x';
        used.push({ axis, pos: p[axis], lo: Math.min(p[along], q[along]), hi: Math.max(p[along], q[along]) });
      }
      return path;
    });
  }

  const api = { routes, folded, repair, insertBend, docked, withDocks, manualBends, batchRoute, adjustDocks };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else globalThis.ModelerRoutes = api;
})();
