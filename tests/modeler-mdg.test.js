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
