'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {tools,query,redact,validate}=require('../scripts/modeler-history');
const element='studio_get_element_history', detail='studio_get_session', search='studio_search_history';
const secret='HIDDEN_EXAMPLE';
const sessions=[
  {id:'one',agent:'Ada',mode:'build',provider:'codex',status:'accepted',refs:['{AB-CD}'],
    title:'实现订单组件',updated:Date.parse('2026-01-01T00:00Z'),messages:[
      {role:'user',text:'禁止重复提交',extra:secret},{role:'tool',text:secret},
      {role:'system',text:secret},{role:'assistant',text:'幂等键\napi_key='+secret}],
    evidence:{diff:secret},history:[{detail:secret}],resumeId:secret,permission:{secret},grants:[secret]},
  {id:'two',agent:'Lin',parent:'one',mode:'verify',changed:['ab-cd'],title:'验收订单',
    updated:Date.parse('2026-01-02T23:01Z'),messages:[{role:'assistant',text:'验证完毕'}]}
];
test('GIVEN references and edits WHEN reading lineage THEN page newest first and omit private data',()=>{
  const page=query(sessions,element,{guid:'AB-CD',limit:1});
  assert.equal(page.total,2);
  assert.equal(page.sessions[0].parent,'one');
  assert.deepEqual(page.sessions[0].association,{referenced:false,changed:true});
  const next=query(sessions,element,{guid:'{ab-cd}',offset:page.nextOffset});
  assert.equal(next.sessions[0].id,'one');
  assert.deepEqual(next.sessions[0].association,{referenced:true,changed:false});
  assert.equal(next.nextOffset,null);
  assert.doesNotMatch(JSON.stringify(next),/HIDDEN_EXAMPLE|幂等键/);
});
test('GIVEN scoped sessions WHEN querying history THEN search only sanitized visible content and intersect filters',()=>{
  assert.equal(query(sessions,search,{query:'幂等',agent:'ada',guid:'ab-cd',to:'2026-01-01'}).total,1);
  assert.equal(query(sessions,search,{query:'订单',from:'2026-01-02',to:'2026-01-02'}).total,1);
  assert.equal(query(sessions,search,{query:'幂等',agent:'Lin'}).total,0);
  assert.equal(query(sessions,search,{query:secret}).total,0);
  assert.throws(()=>query([],detail,{id:'one'}));
  const result=query(sessions,detail,{id:'one'});
  assert.deepEqual(result.messages.map(m=>m.role),['user','assistant']);
  assert.doesNotMatch(JSON.stringify(result),/HIDDEN_EXAMPLE/);
});
test('GIVEN credentials WHEN making previews THEN mask common tokens, headers, PEM and connection strings',()=>{
  for(const sample of ['secret_key=','CREDENTIALS=','https://example.org/?key=','密码：','DB_PASSWORD = ','"access_token":"','Authorization: Bearer ',
    'https://dev:','-----BEGIN PRIVATE KEY-----\n','ghp_','sk-proj-','--api-key '])
    assert.ok(!redact(sample+secret+'1234567890@example.org').includes(secret),sample);
});
test('GIVEN MCP inputs WHEN overriding source or requesting excessive data THEN fail closed',()=>{
  assert.deepEqual(tools.map(t=>t.name).sort(),[element,detail,search].sort());
  for(const args of [null,[],{projectId:'x'},{limit:0},{offset:-1},{limit:51},{from:'bogus'},
    {from:12,to:2},{guid:' '},{query:123},{query:'x'.repeat(513)}]) assert.throws(()=>validate(search,args));
  assert.throws(()=>validate(element,{}));
  assert.throws(()=>validate(detail,{id:'one',workspaceRoot:'x'}));
  assert.throws(()=>validate('other',{}));
});
test('GIVEN a long message WHEN paging through history THEN retrieve all text in bounded chunks',()=>{
  const text='回答'.repeat(6000);
  const read=offset=>query([{id:'one',messages:[{role:'assistant',text}]}],detail,{id:'one',limit:1,offset});
  let offset=0,full='';
  do {
    const page=read(offset);
    assert.ok(page.messages[0].text.length<=2000);
    full+=page.messages[0].text;
    offset=page.nextOffset;
  } while(offset!==null);
  assert.equal(full,text);
});
