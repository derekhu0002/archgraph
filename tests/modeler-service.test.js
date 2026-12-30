'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const ROOT = path.resolve(__dirname, '..');
const TEMPLATE = path.join(ROOT, 'argo', 'defaults', 'EA-model-template.qea');
const modeler = require(path.join(ROOT, 'scripts', 'modeler-qea.js'));
const { createModelerService } = require(path.join(ROOT, 'scripts', 'modeler-service.js'));

async function jsonFetch(url, options) {
  const response = await fetch(url, options);
  const payload = await response.json();
  return { status: response.status, payload };
}

test('modeler-service: HTTP API serves the .qea-backed modeler and persists EA geometry', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'modeler-service-'));
  const file = path.join(dir, 'isolated.qea');
  fs.copyFileSync(TEMPLATE, file);
  const context = modeler.loadModelerSchema(dir);
  const service = createModelerService({ workspaceRoot: dir, qeaPath: file, source: 'root-*.qea', host: '127.0.0.1', port: 0, context });
  let started;
  try {
    started = await service.start();
    const base = `http://127.0.0.1:${started.port}`;

    const page = await fetch(`${base}/`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /ArchGraph Modeler/);
    const script = await fetch(`${base}/modeler.js`);
    assert.equal(script.status, 200);
    assert.match(await script.text(), /\/api\/modeler\/mutations/);
    const vendor = await fetch(`${base}/vendor/maxgraph/maxgraph.js`);
    assert.equal(vendor.status, 200);

    // GIVEN typed endpoints WHEN querying connector choices THEN only allowed types are offered.
    const choices = await jsonFetch(base + '/api/modeler/relationship-options?source=Business%20Actor&target=Business%20Object');
    assert.equal(choices.status, 200);
    assert.ok(choices.payload.types.includes('Association'));
    assert.deepEqual(choices.payload.types, context.relationshipTypes.filter(type =>
      !context.ontology.validateRelationshipEndpointTypes({ id: 'modeler', type }, { type: 'Business Actor' }, { type: 'Business Object' }).length));
    assert.equal((await jsonFetch(base + '/api/modeler/relationship-options?source=Unknown')).status, 400);

    const info = await jsonFetch(`${base}/api/modeler/info`);
    assert.equal(info.status, 200);
    assert.equal(info.payload.qeaPath, file);
    assert.equal(info.payload.source, 'root-*.qea');
    assert.equal(info.payload.schema.language, 'ArchiMate 3.2');
    assert.ok(info.payload.schema.elementTypes.includes('Business Actor'));

    const initial = await jsonFetch(`${base}/api/modeler/model`);
    assert.equal(initial.status, 200);
    assert.ok(initial.payload.packages.length >= 2);
    assert.ok(Array.isArray(initial.payload.diagrams));
    const packageGuid = initial.payload.packages[0].ea_guid;

    const diagram = await jsonFetch(`${base}/api/modeler/mutations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mutations: [{ type: 'addDiagram', packageGuid, diagram: { name: 'HTTP View' } }] }),
    });
    assert.equal(diagram.status, 200);
    const diagramGuid = diagram.payload.results[0].diagram.ea_guid;

    const elements = await jsonFetch(`${base}/api/modeler/mutations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mutations: [
          { type: 'addElement', packageGuid, diagramGuid, geometry: { left: 20, top: 100, right: 140, bottom: 20 }, element: { name: 'Client', type: 'Business Actor' } },
          { type: 'addElement', packageGuid, diagramGuid, geometry: { left: 220, top: 100, right: 340, bottom: 20 }, element: { name: 'Service', type: 'Business Object' } },
        ],
      }),
    });
    assert.equal(elements.status, 200);
    const [clientGuid, serviceGuid] = elements.payload.results.map((entry) => entry.element.ea_guid);

    const rel = await jsonFetch(`${base}/api/modeler/mutations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mutations: [{ type: 'addRelationship', diagramGuid, path: '140:60;220:60', relationship: { name: 'calls', type: 'Association', sourceGuid: clientGuid, targetGuid: serviceGuid } }],
      }),
    });
    assert.equal(rel.status, 200);
    const relGuid = rel.payload.results[0].relationship.ea_guid;

    const geometry = await jsonFetch(`${base}/api/modeler/diagrams/${encodeURIComponent(diagramGuid)}/geometry`);
    assert.equal(geometry.status, 200);
    assert.deepEqual(geometry.payload.geometry.elements.find((entry) => entry.ea_guid === clientGuid).geometry, { left: 20, top: 100, right: 140, bottom: 20 });
    assert.deepEqual(geometry.payload.geometry.links.find((entry) => entry.ea_guid === relGuid).points, [{ x: 140, y: 60 }, { x: 220, y: 60 }]);

    const moved = await jsonFetch(`${base}/api/modeler/diagrams/${encodeURIComponent(diagramGuid)}/elements/${encodeURIComponent(clientGuid)}/geometry`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ geometry: { left: 30, top: 130, right: 150, bottom: 50 } }),
    });
    assert.equal(moved.status, 200);
    assert.deepEqual(moved.payload.result.geometry, { left: 30, top: 130, right: 150, bottom: 50 });

    const relGeometry = await jsonFetch(`${base}/api/modeler/diagrams/${encodeURIComponent(diagramGuid)}/relationships/${encodeURIComponent(relGuid)}/geometry`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: '10:20;30:40' }),
    });
    assert.equal(relGeometry.status, 200);
    assert.equal(relGeometry.payload.result.path, '10:20;30:40');

    const layout = await jsonFetch(`${base}/api/modeler/diagrams/${encodeURIComponent(diagramGuid)}/layout`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'relayout' }),
    });
    assert.equal(layout.status, 200);
    assert.ok(Object.keys(layout.payload.result.positions).includes(clientGuid));

    const patched = await jsonFetch(`${base}/api/modeler/elements/${encodeURIComponent(clientGuid)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ patch: { name: 'Client Renamed' } }),
    });
    assert.equal(patched.status, 200);
    assert.equal(patched.payload.result.element.name, 'Client Renamed');

    const bad = await jsonFetch(`${base}/api/modeler/mutations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mutations: [{ type: 'bogus' }] }),
    });
    assert.equal(bad.status, 400);
    assert.match(bad.payload.error, /unsupported modeler mutation/);

    const missing = await jsonFetch(`${base}/api/modeler/diagrams/does-not-exist`);
    assert.equal(missing.status, 404);

    const deletedRel = await jsonFetch(`${base}/api/modeler/relationships/${encodeURIComponent(relGuid)}`, { method: 'DELETE' });
    assert.equal(deletedRel.status, 200);
    const deletedElement = await jsonFetch(`${base}/api/modeler/elements/${encodeURIComponent(clientGuid)}`, { method: 'DELETE' });
    assert.equal(deletedElement.status, 200);
    const deletedDiagram = await jsonFetch(`${base}/api/modeler/diagrams/${encodeURIComponent(diagramGuid)}`, { method: 'DELETE' });
    assert.equal(deletedDiagram.status, 200);

    const db = new DatabaseSync(file, { readOnly: true });
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM t_object WHERE ea_guid=?').get(clientGuid).count, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM t_connector WHERE ea_guid=?').get(relGuid).count, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM t_diagram WHERE ea_guid=?').get(diagramGuid).count, 0);
    db.close();
  } finally {
    if (service) await service.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('AT-modeler-t1-04 GIVEN same-name QEA workspaces WHEN opening and writing THEN project ids isolate transactions', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'projects-'));
  const file = name => path.join(root, name, 'same.qea');
  for (const name of ['a','b']) {
    fs.mkdirSync(path.dirname(file(name)));
    fs.copyFileSync(TEMPLATE, file(name));
  }
  const service = createModelerService({ workspaceRoot:path.dirname(file('a')), port:0 });
  t.after(async () => { await service.stop(); fs.rmSync(root, { recursive:true }); });
  const base = 'http://127.0.0.1:' + (await service.start()).port + '/api/modeler/';
  const open = (target, origin=base.split('/api')[0]) => jsonFetch(base+'projects/open', {
    method:'POST', headers:{'Content-Type':'application/json','X-Modeler-Open':'1',origin},
    body:JSON.stringify({path:target}),
  });
  assert.equal((await open(file('b'),'http://elsewhere.invalid')).status,403);
  assert.equal((await open(file('missing'))).status,400);
  const a = (await jsonFetch(base+'info')).payload;
  require('../argo/scripts/ea-mdg').writeMdgTechnology(path.dirname(file('b')));
  const b = (await open(path.dirname(file('b')))).payload;
  fs.copyFileSync(TEMPLATE,path.join(root,'b','second.qea'));
  assert.equal((await open(path.dirname(file('b')))).status,400);
  assert.equal(b.qeaPath,file('b'));
  assert.notEqual(a.projectId,b.projectId);
  const headers = {'X-Modeler-Project':b.projectId,'Content-Type':'application/json'};
  assert.ok((await jsonFetch(base+'info',{headers})).payload.schema.mdg);
  assert.ok(!(await jsonFetch(base+'info')).payload.schema.mdg);
  const packageGuid = (await jsonFetch(base+'model',{headers})).payload.packages[0].ea_guid;
  const body = JSON.stringify({mutations:[{type:'addDiagram',packageGuid,diagram:{name:'B only'}}]});
  assert.equal((await jsonFetch(base+'mutations',{method:'POST',headers,body})).status,200);
  assert.equal((await jsonFetch(base+'mutations',{method:'POST',headers:{...headers,'X-Modeler-Project':'unknown'},body})).status,409);
  for (const id of [a.projectId,b.projectId]) {
    const model = (await jsonFetch(base+'model',{headers:{'X-Modeler-Project':id}})).payload;
    assert.equal(model.diagrams.filter(d=>d.name==='B only').length,Number(id===b.projectId));
  }
});
