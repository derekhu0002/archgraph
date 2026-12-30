'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');

const member = (ea_guid, left, top) => ({ ea_guid, geometry:{ left, top, right:left+140, bottom:top-64 } });
const removed = { RectLeft:30, RectRight:170, RectTop:-210, RectBottom:-274 };

function fixture() {
  const model = {
    elements: ['A','B','C','E'].map(id=>({ea_guid:id, name:id==='A' ? 'Later name' : id})),
    relationships: [
      { ea_guid:'AC', source_id:'A', target_id:'C', name:'Added edge' },
      { ea_guid:'AB', source_id:'A', target_id:'B', name:'Existing edge' }
    ],
    diagrams:[{ ea_guid:'D1', name:'Operations', geometry:{
      elements:[member('A',30,-30),member('B',320,-30),member('C',320,-210),member('E',320,-390)],
      links:[{ea_guid:'AC',path:'230:-62;230:-242;'}, {ea_guid:'AB'}]
    }}]
  };
  const batch = {id:'test', time:'2026-01-01T10:00:00Z', changes:[
    {kind:'element', guid:'A', ownerGuid:'Package', op:'update', before:{Name:'Old name'}, after:{Name:'Reviewed <name>'}},
    {kind:'member', guid:'B', diagramGuid:'D1', op:'update', category:'layout', before:{RectLeft:270,RectRight:410}, after:{RectLeft:320,RectRight:460}},
    {kind:'element', guid:'C', op:'add', after:{Name:'C'}},
    {kind:'member', guid:'C', diagramGuid:'D1',op:'add',after:{...removed,RectLeft:320,RectRight:460}},
    {kind:'relationship', guid:'AC', op:'add', sourceGuid:'A',targetGuid:'C',after:{Name:'Added edge'}},
    {kind:'member', guid:'X', diagramGuid:'D1',op:'remove',before:removed},
    {kind:'element', guid:'X',op:'remove', before:{Name:'Old node'}},
    {kind:'relationship', guid:'AX', op:'remove',sourceGuid:'A',targetGuid:'X',before:{Name:'Former edge'}},
    {kind:'diagram', guid:'D2', op:'remove',before:{Name:'Lost view'}},
    {kind:'member', guid:'X', diagramGuid:'D2',op:'remove',before:removed}
  ]};
  const newer = {id:'newer',time:'2026-01-02T00:00:00Z',changes:[
    {kind:'element',guid:'A',op:'update',before:{Name:'Reviewed <name>'},after:{Name:'Later name'}}
  ]};
  return { model, events:[batch], allEvents:[newer,batch] };
}

test('AT-modeler-audit-visual-01 GIVEN historical edits WHEN comparing a set THEN render real geometry, connectors, deleted items and inspectable values without touching the model', async () => {
  const chrome = path.join(process.env.ProgramFiles || 'C:/Program Files','Google','Chrome','Application','chrome.exe');
  const browser = await chromium.launch({headless:true, executablePath:fs.existsSync(chrome) ? chrome : undefined});
  try {
    const page = await browser.newPage({viewport:{width:1280,height:840}});
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on('pageerror', error=>errors.push(error.message));
    const source = fs.readFileSync(path.join(__dirname,'../web/modeler-audit-visual.js'),'utf8');
    await page.addScriptTag({type:'module',content:source+'\nwindow.showAuditVisual=showAuditVisual;'});
    await page.waitForFunction(()=>typeof window.showAuditVisual==='function');
    const args = fixture();
    await page.evaluate(input => {
      window.original = input;
      window.showAuditVisual({...input,chooseDiagram:id=>{window.visited=id;}});
    },args);
    const dialog = page.getByRole('dialog');
    const canvas = dialog.locator('svg');
    const item = id => canvas.locator('[data-guid="'+id+'"]');
    for (const [id,status] of Object.entries({A:'update',B:'layout',C:'add',E:'same',X:'remove',AC:'add',AX:'remove',AB:'same'})) {
      assert.equal(await item(id).getAttribute('data-change'),status,id);
    }
    assert.equal(await item('X').locator('rect').first().getAttribute('y'),'210');
    assert.equal(await item('B').locator('rect[data-previous]').getAttribute('x'),'270');
    assert.equal(await item('B').locator('rect:not([data-previous])').getAttribute('x'),'320');
    assert.match(await item('AC').locator('polyline').first().getAttribute('points'), /230,242/);
    assert.match(await item('A').textContent(),/Reviewed <name>/);
    assert.doesNotMatch(await canvas.textContent(),/Later name/);
    await item('A').click();
    assert.match(await dialog.innerText(),/Old name/);
    await dialog.getByRole('button',{name:'变更前',exact:true}).click();
    assert.equal(await item('B').locator('rect').first().getAttribute('x'),'270');
    assert.equal(await item('C').count(),0);
    await dialog.getByRole('button',{name:'变更后',exact:true}).click();
    assert.equal(await item('X').count(),0);
    await dialog.getByRole('combobox').selectOption('D2');
    await dialog.getByRole('button',{name:'对比',exact:true}).click();
    assert.match(await canvas.textContent(),/Old node/);
    assert.equal(await dialog.getByRole('button',{name:'打开原图'}).isDisabled(),true);
    await dialog.getByRole('combobox').selectOption('D1');
    await dialog.getByRole('button',{name:'打开原图'}).click();
    assert.equal(await page.evaluate(()=>window.visited),'D1');
    assert.deepEqual(await page.evaluate(()=>window.original),args);
    // GIVEN an external edit WHEN the live diagram still holds its previous
    // geometry THEN the journal, rather than the stale page, determines the result.
    await page.evaluate(()=>{
      const input=structuredClone(window.original);
      input.model.diagrams[0].geometry.elements[1].geometry.left=270;
      input.model.diagrams[0].geometry.elements[1].geometry.right=410;
      window.showAuditVisual(input);
    });
    await dialog.getByRole('button',{name:'变更后',exact:true}).click();
    assert.equal(await item('B').locator('rect').getAttribute('x'),'320');
    await page.keyboard.press('Escape');
    await dialog.waitFor({state:'hidden'});
    assert.deepEqual(errors,[]);
  } finally { await browser.close(); }
});
