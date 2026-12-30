'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { writeMdgTechnology } = require('../argo/scripts/ea-mdg');
const { loadModelerSchema, relationshipOptions } = require('../scripts/modeler-qea');

test('GIVEN generated MDG WHEN the XML changes THEN diagram alias, tools and Quick Linker follow the profile', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mdg-modeler-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { technologyPath, mapping } = writeMdgTechnology(dir);
  const xml = fs.readFileSync(technologyPath, 'utf8');
  const src = 'Application Component';
  const initial = loadModelerSchema(dir);
  assert.ok(relationshipOptions(initial, src, src).length);
  const changed = xml.replace('name="alias" value="' + mapping.diagramStereotype + '"', 'name="alias" value="Design &amp; Review"')
    .replace(/<Tag [^>]+\/>/, '').replace(/<stereotypedrelationships>.*?<\/stereotypedrelationships>/g, '');
  fs.writeFileSync(technologyPath, changed);
  const updated = loadModelerSchema(dir);
  assert.equal(updated.mdg.diagrams[0].alias, 'Design & Review');
  assert.equal(updated.mdg.diagrams[0].pages[0].tools.length, initial.mdg.diagrams[0].pages[0].tools.length - 1);
  assert.deepEqual(relationshipOptions(updated, src, src), []);
  fs.writeFileSync(technologyPath, xml.slice(0, -50));
  assert.throws(() => loadModelerSchema(dir), /MDG/);
});

test('AT-modeler-t1-06 GIVEN a native profile WHEN parsing toolbox pages THEN skip images and resolve namespaced tools and multiple bases',t=>{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'native-mdg-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const file = path.join(dir,'Native.xml');
  const section = (name,items)=>`<UMLProfile><Documentation name="${name}"/><Content><Stereotypes>${items}</Stereotypes></Content></UMLProfile>`;
  fs.writeFileSync(file,`<MDG.Technology><Documentation id="Native" name="Native"/>
    <UMLProfiles>${section('Domain','<Stereotype name="Thing"><AppliesTo><Apply type="Class"/><Apply type="Object"/></AppliesTo></Stereotype>')}</UMLProfiles>
    <UIToolboxes>${section('Tools','<Stereotype name="image"/><Stereotype name="Objects"><AppliesTo><Apply type="ToolboxPage"/></AppliesTo><TaggedValues><Tag name="Domain::Thing" default="Thing"/></TaggedValues></Stereotype>')}</UIToolboxes>
    <DiagramProfile>${section('Domain','<Stereotype name="Plan"><AppliesTo><Apply type="Diagram_Logical"><Property name="diagramID" value="plan"/><Property name="toolbox" value="Domain::Tools"/></Apply></AppliesTo></Stereotype>')}</DiagramProfile>
    </MDG.Technology>`);
  const tech = require('../scripts/modeler-mdg').readExtension(file);
  assert.equal(tech.mdg.diagrams[0].pages[0].tools[0].type,'Domain::Thing');
  assert.equal(tech.mapping.elements['Domain::Thing'].baseType,'Class');
});
