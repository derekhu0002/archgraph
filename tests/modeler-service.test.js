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

test('AT-modeler-t1-05 GIVEN two MDGs WHEN switching tools and disabling a profile THEN QEA references survive and required technologies guard writes', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'multi-mdg-'));
  const file = path.join(dir,'model.qea');
  fs.copyFileSync(TEMPLATE,file);
  const {writeMdgTechnology} = require('../argo/scripts/ea-mdg');
  const a = writeMdgTechnology(dir);
  const b = writeMdgTechnology(path.join(dir,'second'));
  // Keep identical stereotype short names, but give the fixture a distinct ID and Profile.
  const mapping = b.mapping;
  fs.writeFileSync(b.technologyPath,fs.readFileSync(b.technologyPath,'utf8')
    .replaceAll(mapping.profileName,'OtherProfile').replaceAll(mapping.diagramStereotype,'OtherView'));
  mapping.profileName = mapping.technologyId = 'OtherProfile';
  const service = createModelerService({workspaceRoot:dir,port:0,settingsDir:dir});
  t.after(async()=>{await service.stop(); fs.rmSync(dir,{recursive:true,force:true});});
  const origin = 'http://127.0.0.1:'+(await service.start()).port;
  const get = (route,body) => jsonFetch(origin+'/api/modeler/'+route,body && {
    method:'POST',headers:{origin,'Content-Type':'application/json','X-Modeler-Open':'1'},body:JSON.stringify(body)});
  const configure = p => get('technologies',p);
  const saved = await configure({add:b.technologyPath});
  assert.equal(saved.status,200,JSON.stringify(saved.payload).slice(0,200));
  const info = (await get('info')).payload;
  assert.equal(info.schema.mdg.diagrams.length,2);
  const packageGuid = (await get('model')).payload.packages[0].ea_guid;
  const type = b.mapping.profileName+'::'+b.mapping.elements['Business Actor'].stereotype;
  const view = await get('mutations',{mutations:[{type:'addDiagram',packageGuid,diagram:{name:'Mixed',type:'OtherView'}}]});
  assert.equal(view.status,200);
  const diagramGuid = view.payload.results[0].diagram.ea_guid;
  const inspect = new DatabaseSync(file,{readOnly:true});
  try {
    assert.match(inspect.prepare('SELECT StyleEx FROM t_diagram WHERE ea_guid=?').get(diagramGuid).StyleEx,/MDGDgm=OtherProfile Diagram::OtherView;/);
  } finally { inspect.close(); }
  const add = (type,x=0) => ({type:'addElement',packageGuid,diagramGuid,
    geometry:{left:x,top:100,right:x+120,bottom:20},element:{name:type,type}});
  const target = b.mapping.profileName+'::'+b.mapping.elements['Business Object'].stereotype;
  const result = await get('mutations',{mutations:[add('Business Actor'),add(type,160),add(target,320)]});
  assert.equal(result.status,200,JSON.stringify(result.payload).slice(0,200));
  const model = (await get('model')).payload;
  assert.ok(model.elements.some(e=>e.type===type));
  const [firstGuid,secondGuid] = result.payload.results.map(r=>r.element.ea_guid);
  assert.equal(model.elementProfiles[firstGuid][0].profile,a.mapping.profileName);
  assert.equal(model.elementProfiles[secondGuid][0].profile,b.mapping.profileName);
  assert.equal(model.elementProfiles[secondGuid][0].candidates[0].technology,b.mapping.technologyId);
  assert.equal(model.elementProfiles[secondGuid][0].stereotype,b.mapping.elements['Business Actor'].stereotype);
  assert.ok(model.elements.some(e=>e.type==='Business Actor'));
  assert.equal(model.diagrams.find(d=>d.ea_guid===diagramGuid).geometry.elements.length,3);
  const [,sourceGuid,targetGuid] = result.payload.results.map(r=>r.element.ea_guid);
  const relation = b.mapping.profileName+'::'+b.mapping.relationships.Association.stereotype;
  const link = await get('mutations',{mutations:[{type:'addRelationship',diagramGuid,relationship:{name:'test',type:relation,sourceGuid,targetGuid}}]});
  assert.equal(link.status,200,link.payload.error);
  assert.equal(link.payload.results[0].relationship.type,relation);
  const check = () => {
    const db = new DatabaseSync(file,{readOnly:true});
    try { return db.prepare("SELECT Description FROM t_xref WHERE Name='Stereotypes'").all().map(x=>x.Description); }
    finally {db.close();}
  };
  const before = check();
  assert.ok(before.some(s=>s.includes('FQName='+type+';')));
  assert.equal((await configure({id:b.mapping.technologyId,mode:'disabled'})).status,200);
  assert.ok((await get('technologies')).payload.missing.includes(b.mapping.profileName));
  assert.equal((await get('mutations',{mutations:[add('Business Actor')]})).status,200);
  assert.deepEqual(check().filter(s=>s.includes(type)),before.filter(s=>s.includes(type)));
  assert.equal((await configure({id:b.mapping.technologyId,mode:'required'})).status,200);
  fs.unlinkSync(b.technologyPath);
  assert.equal((await get('mutations',{mutations:[add('Business Actor')]})).status,409);
  assert.equal((await get('technologies')).payload.blocked,true);
  // GIVEN native EA project options WHEN reading the registry THEN QEA policy takes precedence.
  const db = new DatabaseSync(file);
  db.prepare('INSERT INTO t_genopt (AppliesTo,"Option") VALUES (?,?)').run('MDGRequire',a.mapping.technologyId+',MissingNative');
  db.prepare('INSERT INTO t_genopt (AppliesTo,"Option") VALUES (?,?)').run('MDGBlklist',b.mapping.technologyId);
  db.close();
  const native = (await get('technologies')).payload;
  assert.equal(native.rows.find(r=>r.id===a.mapping.technologyId).mode,'required');
  assert.equal(native.rows.find(r=>r.id===b.mapping.technologyId).mode,'disabled');
  assert.ok(native.rows.find(r=>r.id==='MissingNative').error);
  assert.equal(native.blocked,true);
  assert.equal((await configure({id:a.mapping.technologyId,mode:'disabled'})).status,400);
});

test('AT-modeler-t1-07 GIVEN legacy QEA names WHEN matching installed MDGs THEN separate declarations, explicit usage and ambiguous short names',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'mdg-legacy-'));
  const file=path.join(dir,'legacy.qea');
  fs.copyFileSync(TEMPLATE,file);
  const folder=path.join(dir,'.argo','ea');
  fs.mkdirSync(folder,{recursive:true});
  const xml=id=>`<MDG.Technology><Documentation id="${id}"/><UMLProfiles><UMLProfile>
    <Documentation name="${id}Profile"/><Content><Stereotypes>
    <Stereotype name="LegacyThing"><AppliesTo><Apply type="Class"/></AppliesTo></Stereotype>
    <Stereotype name="LegacyLink"><AppliesTo><Apply type="Association"/></AppliesTo></Stereotype>
    </Stereotypes></Content></UMLProfile></UMLProfiles>
    <DiagramProfile><UMLProfile><Documentation name="${id}Views"/><Content><Stereotypes>
    <Stereotype name="${id}Canvas"><AppliesTo><Apply type="Diagram_Logical"/></AppliesTo></Stereotype>
    </Stereotypes></Content></UMLProfile></DiagramProfile></MDG.Technology>`;
  fs.writeFileSync(path.join(folder,'first.xml'),xml('First'));
  const db=new DatabaseSync(file);
  db.exec(`INSERT INTO t_object(Object_Type,Name,Stereotype,ea_guid) VALUES ('Class','x','LegacyThing','obj');
    INSERT INTO t_connector(Connector_Type,Stereotype,ea_guid) VALUES ('Association','LegacyLink','link');
    INSERT INTO t_diagram(Diagram_Type,Stereotype,ea_guid) VALUES ('Logical','FirstCanvas','view');
    INSERT INTO t_genopt(AppliesTo,"Option") VALUES ('MDGRequire','DeclaredOnly');`);
  const service=createModelerService({workspaceRoot:dir,port:0,settingsDir:dir});
  t.after(async()=>{await service.stop();db.close();fs.rmSync(dir,{recursive:true,force:true});});
  const url='http://127.0.0.1:'+(await service.start()).port+'/api/modeler/technologies';
  const status=async()=> (await jsonFetch(url)).payload;
  const before=fs.readFileSync(file);
  const first=await status();
  assert.deepEqual(first.used,['FirstProfile']);
  assert.deepEqual(first.inferred[0],{profile:'FirstProfile',technology:'First',elements:1,relationships:1,diagrams:1});
  assert.deepEqual(first.required,['DeclaredOnly']);
  assert.deepEqual(first.missing,[],'a short name is evidence, not a missing dependency');
  assert.ok(fs.readFileSync(file).equals(before));
  fs.writeFileSync(path.join(folder,'second.xml'),xml('Second'));
  db.exec("INSERT INTO t_xref(XrefID,Name,Client,Description) VALUES ('xref1','Stereotypes','obj','@STEREO;FQName=Explicit::LegacyThing;@ENDSTEREO;')");
  const next=await status();
  assert.deepEqual(next.explicit,['Explicit']);
  assert.equal(next.inferred[0].diagrams,1);
  assert.equal(next.inferred[0].elements,0);
  assert.equal(next.ambiguous.length,1);
  assert.equal(next.ambiguous[0].name,'LegacyLink');
  assert.equal(next.ambiguous[0].candidates.length,2);
  assert.ok(!next.used.includes('SecondProfile'));
});

test('AT-modeler-t1-env GIVEN isolated user settings WHEN reading or replacing environment THEN preserve secrets, reject foreign origins and stale writes',async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'modeler-settings-'));
  const file=path.join(dir,'.env');
  const service=createModelerService({choose:true,port:0,environmentDir:dir});
  try {
    const base='http://127.0.0.1:'+(await service.start()).port;
    const request=(body={},origin=base)=>jsonFetch(base+'/api/modeler/environment',{method:'POST',
      headers:{Origin:origin,'X-Modeler-Open':'1','Content-Type':'application/json'},body:JSON.stringify(body)});
    assert.equal((await request({},'http://localhost:9999')).status,403);
    const initial=(await request()).payload;
    assert.equal(fs.existsSync(file),false);
    assert.ok(initial.fields.some(f=>f.key==='QWEN_KEY'&&f.secret));
    const first=await request({revision:initial.revision,changes:{QWEN_KEY:'secret-one',ARGO_NEO4J_DATABASE_USERNAME:'alice'}});
    assert.equal(first.status,200);
    assert.ok(!JSON.stringify(first).includes('secret-one'));
    const set=changes=>request({revision:first.payload.revision,changes});
    assert.equal((await set({ARGO_REPO_ROOT:'bad'})).status,400);
    assert.equal((await set({ARGO_EMBEDDING_MODEL:'x\nBAD=true'})).status,400);
    assert.equal((await set({ARGO_EMBEDDING_DIMENSIONS:'-2'})).status,400);
    assert.equal((await set({ARGO_NEO4J_DATABASE_URL:'bolt://host:7687'})).status,200);
    assert.equal((await set({QWEN_KEY:'stale'})).status,409);
    fs.appendFileSync(file,'# keep me\nARGO_SEMANTIC_TOP_K=7\n');
    const state=(await request()).payload;
    assert.equal((await request({revision:state.revision,changes:{QWEN_KEY:'secret-two'}})).status,200);
    const after=fs.readFileSync(file,'utf8');
    assert.match(after,/QWEN_KEY=secret-two/);
    assert.match(after,/# keep me\nARGO_SEMANTIC_TOP_K=7/);
    assert.doesNotMatch(after,/secret-one|stale/);
    assert.ok(!JSON.stringify(await request()).includes('secret-two'));
    fs.appendFileSync(file,'QWEN_KEY=duplicate\n');
    assert.ok((await request()).payload.blocked);
  } finally {await service.stop();fs.rmSync(dir,{recursive:true,force:true});}
});
