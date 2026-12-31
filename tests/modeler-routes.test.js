'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { routes, insertBend } = require('../web/modeler-routes');

const box = (x, y, width = 60, height = 40) => ({ x, y, width, height });
const center = r => ({ x: r.x + r.width / 2, y: r.y + r.height / 2 });

function checkPath(a, b, points, obstacles) {
  const path = [center(a), ...points, center(b)];
  for (let i = 1; i < path.length; i++) {
    const p = path[i - 1], q = path[i];
    assert.notDeepEqual(p, q);
    assert.ok(p.x === q.x || p.y === q.y, 'orthogonal segment');
    for (const r of obstacles) {
      assert.ok(Math.max(p.x, q.x) < r.x || Math.min(p.x, q.x) > r.x + r.width ||
        Math.max(p.y, q.y) < r.y || Math.min(p.y, q.y) > r.y + r.height, 'obstacle clearance');
    }
    if (i > 1) {
      const prev = path[i - 2];
      assert.notEqual(prev.x === p.x, p.x === q.x, 'adjacent segments turn');
    }
  }
}

test('GIVEN movable elements WHEN routing Auto THEN bends follow their centers and clear nearby obstacles', () => {
  const a = box(-210, 0), b = box(200, 0);
  assert.deepEqual(routes(a, b, [a, b], 'auto'), []);
  const obstacle = box(-60, -10, 110, 120);
  const bends = routes(a, b, [a, b, obstacle], 'auto');
  assert.equal(bends.length, 2);
  assert.ok(bends[0].y < obstacle.y, 'detour along shorter side');
  checkPath(a, b, bends, [obstacle]);
  const moved = box(200, -160);
  const rerouted = routes(a, moved, [obstacle], 'auto', bends);
  assert.equal(rerouted.length, 1);
  checkPath(a, moved, rerouted, [obstacle]);
});

test('GIVEN an offset corridor WHEN routing automatic connectors THEN the route clears both staggered blockers', () => {
  const a = box(0, 0), b = box(400, 0);
  const walls = [box(100, -100, 50, 150), box(250, -20, 50, 180)];
  const bends = routes(a, b, walls, 'auto');
  checkPath(a, b, bends, walls);
  assert.ok(bends.some(p => p.y > 50) && bends.some(p => p.y < -20), 'uses short middle passage');
  assert.deepEqual(routes(a, b, [...walls].reverse(), 'auto'), bends);
});

test('GIVEN tree and orthogonal styles WHEN terminals move THEN trunk orientation and square or rounded geometry remain stable', () => {
  const a = box(10, 10), b = box(220, 180);
  const vertical = routes(a, b, [], 'tree-vertical');
  const horizontal = routes(a, b, [], 'tree-horizontal');
  assert.equal(vertical[0].x, center(a).x);
  assert.equal(horizontal[0].y, center(a).y);
  assert.equal(routes(box(90, 0), b, [], 'tree-vertical')[0].y, vertical[0].y);
  const square = routes(a, b, [], 'orthogonal-square');
  assert.deepEqual(routes(a, b, [], 'orthogonal-rounded'), square);
  for (const points of [horizontal, vertical, square]) checkPath(a, b, points, []);
});

test('GIVEN a custom connector WHEN inserting a bend or moving a terminal THEN endpoints are never saved as bends', () => {
  const a = box(-150, 20), b = box(260, 160);
  const p = { x: 60, y: 40 }, q = { x: 60, y: 180 };
  const line = [center(a), p, q, center(b)];
  const click = { x: 59, y: 92 };
  const bends = insertBend(line, click);
  assert.deepEqual(bends, [p, click, q]);
  assert.deepEqual(line, [center(a), p, q, center(b)]);
  assert.deepEqual(routes(box(30, -100), b, [], 'custom', bends), bends);
  assert.deepEqual(routes(a, b, [], 'direct', bends), []);
  assert.deepEqual(insertBend(line, center(b)), [p, q]);
  assert.deepEqual(insertBend(line, p), [p, q]);
  assert.deepEqual(routes(a, b, [], 'custom', [{ x: -90, y: 40 }, p, q, center(b)]), [p, q]);
  assert.deepEqual(routes(box(35, 20), b, [], 'custom', [p, q]), [q]);
});

test('GIVEN lateral and pinned orthogonal connectors WHEN rendering THEN the elbow or manual waypoint stays on orthogonal segments', () => {
  const a = box(0, 0), b = box(260, 160);
  assert.deepEqual(routes(a, b, [], 'lateral-vertical'), [{ x: 30, y: 180 }]);
  assert.deepEqual(routes(a, b, [], 'lateral-horizontal'), [{ x: 290, y: 20 }]);
  for (const mode of ['orthogonal-square', 'orthogonal-rounded']) {
    const pin = { x: 150, y: -75 };
    const bends = routes(a, b, [], mode, [pin]);
    checkPath(a, b, bends, []);
    const line = [center(a), ...bends, center(b)];
    assert.ok(line.some((p, i) => i && (p.y === pin.y && line[i - 1].y === pin.y &&
      (p.x - pin.x) * (line[i - 1].x - pin.x) <= 0 || p.x === pin.x && line[i - 1].x === pin.x &&
      (p.y - pin.y) * (line[i - 1].y - pin.y) <= 0)));
  }
});

test('GIVEN diagonal manual pins WHEN both possible elbows fall inside terminals THEN detour around the terminals', () => {
  const a = box(0, 0), b = box(260, 160);
  const pins = [{ x: 270, y: 10 }, { x: 40, y: 165 }];
  const bends = routes(a, b, [], 'orthogonal-square', pins);
  for (const p of bends) for (const r of [a, b]) {
    assert.ok(p.x < r.x || p.y < r.y || p.x > r.x + r.width || p.y > r.y + r.height);
  }
  assert.deepEqual(routes(a, b, [], 'orthogonal-square', bends), bends);
});

test('GIVEN a line drag WHEN the offset exceeds the box THEN docks clamp to borders and EA offsets round-trip', () => {
  const { docked, withDocks } = require('../web/modeler-routes');
  const a = box(0, 0), b = box(250, 140);
  for (const mode of ['auto', 'direct']) {
    const path = docked(a, b, [], mode, '', { x: 40, y: 120 });
    assert.ok(path[0].y <= a.height && path[0].y >= 0);
    assert.ok(path.at(-1).x >= b.x && path.at(-1).x <= b.x + b.width);
    const geometry = withDocks('EDGE=2;SX=1;$LLB=;', a, b, path);
    assert.match(geometry, /EDGE=2;/);
    assert.ok(geometry.endsWith('$LLB=;'));
    assert.deepEqual(docked(a, b, [], mode, geometry), path);
  }
});

test('GIVEN a legacy full path WHEN moving a terminal THEN old border coordinates are not custom bends', () => {
  const { manualBends } = require('../web/modeler-routes');
  const a = box(0, 0), b = box(250, 140);
  const pins = [{ x: 150, y: 20 }, { x: 150, y: 160 }];
  assert.deepEqual(manualBends(a, b, [{ x: 60, y: 20 }, ...pins, { x: 250, y: 160 }]), pins);
  assert.deepEqual(manualBends(a, b, pins), pins);
});

test('GIVEN stale orthogonal pins after moving a component WHEN drawing a nested service THEN remove the folded run without editing QEA pins',()=>{
  const a=box(280,380,180,80), b=box(200,260,110,37);
  const pins=[{x:405,y:278},{x:405,y:279}];
  for(const mode of ['orthogonal-rounded','orthogonal-square']) {
    const result=routes(a,b,[box(140,220,242,116)],mode,pins);
    checkPath(a,b,result,[]);
    assert.deepEqual(result,[{x:370,y:278.5}]);
    const reversed=routes(b,a,[],mode,[...pins].reverse());
    checkPath(b,a,reversed,[]);
    assert.equal(reversed.length,1);
  }
  assert.deepEqual(routes(a,b,[],'custom',pins),[{x:405,y:278},{x:405,y:279}]);
});
test('GIVEN orthogonal paths WHEN checking reversals THEN keep ordinary short steps and intentional wide detours',()=>{
  const {folded}=require('../web/modeler-routes');
  const fold=(gap,end)=>[{x:0,y:0},{x:40,y:0},{x:40,y:gap},{x:end,y:gap}];
  for(const path of [fold(0,10),fold(1,10),fold(2,10).map(({x,y})=>({x:y,y:x}))])
    assert.equal(folded(path),true);
  assert.equal(folded(fold(1,80)),false);
  assert.equal(folded(fold(24,10)),false);
});

test('GIVEN every connector family WHEN old geometry folds or enters a terminal THEN recover a clean path and preserve valid controls',()=>{
  const {repair}=require('../web/modeler-routes');
  const a=box(0,0), b=box(260,160);
  for(const mode of ['custom','bezier','direct','auto','orthogonal-square','orthogonal-rounded',
    'tree-horizontal','tree-vertical','lateral-horizontal','lateral-vertical']) {
    const bad=[{x:60,y:20},{x:206,y:20},{x:206,y:21},{x:140,y:21},{x:140,y:180},{x:260,y:180}];
    const fixed=repair(a,b,bad,mode);
    assert.ok(fixed,mode);
    assert.equal(repair(a,b,fixed,mode),null,mode);
    if(mode==='direct') assert.equal(fixed.length,2);
    assert.ok(repair(a,b,[{x:0,y:20},{x:260,y:180}],mode),mode);
    assert.equal(repair(a,b,[{x:60,y:20},{x:120,y:20},{x:120,y:180},{x:260,y:180}],mode),null);
  }
});
test('GIVEN freeform control paths WHEN checking folds THEN catch diagonal retracing and self crossings',()=>{
  const {folded}=require('../web/modeler-routes');
  assert.ok(folded([[0,0],[100,0],[100,50],[120,50],[120,0],[20,0],[20,100]].map(([x,y])=>({x,y}))));
  assert.equal(folded([{x:0,y:0},{x:80,y:0},{x:80,y:30},{x:160,y:30},{x:160,y:0},{x:120,y:0}]),false);
  assert.ok(folded([{x:0,y:0},{x:70,y:70},{x:15,y:16}]));
  assert.ok(folded([{x:0,y:0},{x:80,y:80},{x:0,y:80},{x:80,y:0}]));
  assert.equal(folded([{x:0,y:0},{x:10,y:10},{x:20,y:0}]),false);
  const {repair}=require('../web/modeler-routes');
  const pin={x:140,y:20}, a=box(0,0), b=box(260,160);
  for(const mode of ['custom','bezier']) {
    const clean=repair(a,b,[center(a),pin,{x:140,y:80},pin,center(b)],mode);
    assert.deepEqual(clean,[center(a),pin,center(b)]);
  }
});
