'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const routes = require('../web/modeler-routes.js');

const rect = (x, y, width = 64, height = 48) => ({ x, y, width, height });
const segments = path => path.slice(1).map((q, i) => [path[i], q]);
function check(path, a, b, boxes) {
  assert.ok(path?.length >= 2);
  for (const [p, r] of [[path[0], a], [path.at(-1), b]]) {
    assert.ok((Math.abs(p.x - r.x - r.width / 2) === r.width / 2 && p.y > r.y && p.y < r.y + r.height) ||
      (Math.abs(p.y - r.y - r.height / 2) === r.height / 2 && p.x > r.x && p.x < r.x + r.width));
  }
  for (const [p, q] of segments(path)) {
    assert.notEqual(p.x === q.x, p.y === q.y);
    for (const r of boxes) {
      assert.ok(Math.max(p.x, q.x) <= r.x || Math.min(p.x, q.x) >= r.x + r.width ||
        Math.max(p.y, q.y) <= r.y || Math.min(p.y, q.y) >= r.y + r.height);
    }
  }
}

test('AT-modeler-batch-route: GIVEN a blocker WHEN routing reciprocal links THEN bypass it on separate orthogonal lanes', () => {
  const a = rect(0, 0), b = rect(360, 0), boxes = [a, b, rect(136, -64, 90, 182)];
  const links = [{ a, b }, { a: b, b }, { a: b, b: a }, { a, b }];
  const paths = routes.batchRoute(links, boxes, 12);
  assert.equal(paths[1], null);
  const used = [];
  for (const i of [0, 2, 3]) {
    check(paths[i], links[i].a, links[i].b, boxes);
    for (const [p, q] of segments(paths[i])) {
      const axis = p.x === q.x ? 'x' : 'y';
      const along = axis === 'x' ? 'y' : 'x';
      for (const [s, t] of used) {
        if (s[axis] !== t[axis]) continue;
        if (Math.min(p[along], q[along]) >= Math.max(s[along], t[along]) ||
            Math.max(p[along], q[along]) <= Math.min(s[along], t[along])) continue;
        assert.ok(Math.abs(s[axis] - p[axis]) >= 12);
      }
      used.push([p, q]);
    }
  }
});

test('AT-modeler-batch-route: GIVEN short intersecting paths WHEN a bypass is available THEN avoid the crossing', () => {
  const a = rect(0, 0), b = rect(100, 0), c = rect(50, -140), d = rect(50, 140);
  const boxes = [a,b,c,d];
  const [h,v] = routes.batchRoute([{a,b},{a:c,b:d}], boxes, 10);
  check(h,a,b,boxes);
  check(v,c,d,boxes);
  assert.equal(h.length, 2);
  assert.ok(segments(v).every(([p,q]) => Math.max(p.y,q.y) < h[0].y || Math.min(p.y,q.y) > h[0].y ||
    Math.max(p.x,q.x) < h[0].x || Math.min(p.x,q.x) > h[1].x));
});

test('AT-modeler-batch-route: GIVEN parallel links WHEN changing cell size THEN preserve the requested spacing', () => {
  const a = rect(0,0), b = rect(300,0);
  for (const spacing of [8, 16]) {
    const [p,q] = routes.batchRoute([{a,b},{a,b}], [a,b], spacing);
    assert.equal(p.length, 2);
    assert.equal(q.length, 2);
    assert.equal(Math.abs(p[0].y-q[0].y), spacing);
  }
});

test('AT-modeler-batch-route: GIVEN an enclosed terminal WHEN no route exists THEN report failure and keep geometry', () => {
  const a = rect(0,0), b = rect(300,0), boxes = [a,b,rect(-20,-20,110,90)];
  const copy = structuredClone(boxes);
  assert.deepEqual(routes.batchRoute([{a,b}], boxes, 10), [null]);
  assert.deepEqual(boxes, copy);
});

test('AT-modeler-batch-route: GIVEN a shared enclosing frame WHEN routing inside THEN avoid its interior obstacles', () => {
  const a = rect(40,40,100,60), b = rect(340,40,100,60);
  const frame = rect(0,0,500,160), boxes = [a,b,rect(200,35,60,70)];
  const paths = routes.batchRoute([{a,b},{a:b,b:a}], [...boxes,frame], 12);
  for (const path of paths) {
    check(path, path === paths[0] ? a : b, path === paths[0] ? b : a, boxes);
    assert.ok(path.every(p => p.x > 0 && p.x < frame.width && p.y > 0 && p.y < frame.height));
  }
});

test('AT-nested-route GIVEN parallel paths in a shared frame WHEN routing THEN leave the heading clear',()=>{
  const frame={...rect(0,0,750,160),nestedFrame:true};
  const a=rect(30,60,120,70),b=rect(600,60,120,70),block=rect(195,60,300,70);
  for(const path of routes.batchRoute(Array.from({length:5},()=>({a,b})),[a,b,frame,block],12)) {
    check(path,a,b,[block,rect(0,0,750,36)]);
  }
});
