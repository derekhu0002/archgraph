const statusNames={stale:'需重新验证',running:'执行中',approval:'等待授权',proposed:'待批准',applying:'写入中',applied:'已应用',
  pending:'待验收',verifying:'验收中',review:'待人工确认',accepted:'已验收',failed:'验收失败',complete:'已完成',
  cancelled:'已取消',error:'执行失败',interrupted:'已中断'};
const modes={ask:'咨询',design:'设计',build:'开发',review:'评审',verify:'验收'};
const busy=s=>['running','approval','applying','verifying'].includes(s?.status);
const colors={running:'#357edd',approval:'#d58609',pending:'#9662c5',verifying:'#4963c4',review:'#9564bc',accepted:'#188653',error:'#db4437',failed:'#db4437'};
const get=id=>document.getElementById('studio-'+id);
function node(tag,text,cls) {
  const n=document.createElement(tag);
  n.textContent=text;
  if(cls) n.className=cls;
  return n;
}
function button(text,click) {
  const b=node('button',text);
  b.onclick=click;
  return b;
}
let markdown;
function copyButton(value,label,cls) {
  const b=button(label,async()=>{
    try {await navigator.clipboard.writeText(value);b.textContent='已复制';}
    catch {b.textContent='复制失败';}
    setTimeout(()=>{b.textContent=label;},1600);
  });
  b.className=cls;
  return b;
}
function renderMarkdown(text) {
  const body=node('div',text,'studio-md');
  if(!window.markdownit) return body;
  if(!markdown) {
    markdown=window.markdownit({html:false,breaks:true,linkify:false});
    // Neither remote images nor embedded HTML should load from agent replies.
    markdown.disable('image');
    markdown.validateLink=url=>/^https?:\/\//i.test(url);
    markdown.renderer.rules.link_open=(tokens,i,opts,env,renderer)=>{
      tokens[i].attrSet('rel','noopener noreferrer');
      tokens[i].attrSet('target','_blank');
      return renderer.renderToken(tokens,i,opts);
    };
  }
  try {body.innerHTML=markdown.render(text);} catch {return body;}
  for(const pre of body.querySelectorAll('pre')) {
    const code=pre.querySelector('code');
    if(!code) continue;
    const wrap=node('div','','studio-code'),bar=node('div','','code-bar');
    bar.append(node('span',code.className.replace(/^language-/,'')||'代码'),copyButton(code.textContent,'复制代码','copy-code'));
    pre.replaceWith(wrap);wrap.append(bar,pre);
  }
  for(const table of body.querySelectorAll('table')) {
    const wrap=node('div','','studio-table');
    table.replaceWith(wrap);wrap.append(table);
  }
  return body;
}
function messageNode(m,provider,mode) {
  const article=node('article','',m.role);
  if(m.role==='assistant') {
    const byline=node('div','','studio-byline');
    byline.append(node('small',(provider==='codex'?'Codex':'OpenCode')+' · '+modes[mode]),copyButton(m.text,'复制','copy-answer'));
    article.append(byline,renderMarkdown(m.text));
  } else if(m.role==='tool') {
    const details=node('details','');
    const [first,...rest]=m.text.split('\n');
    details.append(node('summary',first.slice(0,85)),node('pre',rest.length?m.text:first));
    article.append(details);
  } else article.textContent=m.text;
  return article;
}
export function installStudio({api,state,selection,syncDocks,navigate,reload,canApply}) {
  const pane=get('pane'),log=get('log'),input=get('input'),mode=get('mode'),provider=get('provider');
  const request=body=>api('/api/modeler/studio',{method:'POST',headers:{'Content-Type':'application/json','X-Modeler-Open':'1'},body:JSON.stringify(body)});
  let current=null,locked=null,list=[],available=[],overlay=false,epoch=0,first=true,posting=false,taskView=false;
  const objects=()=>state.model?[...state.model.elements,...state.model.relationships,...state.model.packages,...state.model.diagrams]:[];
  const refs=()=>current?.refs||locked||selection();
  const showError=e=>get('error').textContent=e.message;
  function showRefs() {
    const parent=get('refs'),ids=refs();
    const data=objects();
    const key=JSON.stringify(ids.map(id=>[id,data.find(e=>e.ea_guid===id)?.name]));
    if(parent.dataset.key===key) return;
    parent.dataset.key=key;
    parent.replaceChildren();
    for(const id of ids) {
      const item=data.find(e=>e.ea_guid===id);
      const b=button('◇ '+(item?.name||id),()=>navigate(id));
      b.title='定位 · '+id;
      parent.append(b);
    }

  }
  function drawList() {
    const query=get('filter').value.trim().toLowerCase();
    for(const tasks of [false,true]) {
      const parent=get(tasks?'tasks':'sessions');
      parent.hidden=tasks!==taskView;
      const rows=list.filter(s=>(!tasks||s.mode==='build')&&[s.title,s.agent,s.provider,s.resumeId,...s.refs].join(' ').toLowerCase().includes(query));
      parent.replaceChildren(...rows.map(s=>{
        const b=button(statusNames[s.status]+' · '+s.title+'  / '+(s.agent||s.provider),()=>load(s.id));
        b.setAttribute('aria-pressed',String(s.id===current?.id));
        return b;
      }));
      if(!rows.length) parent.append(node('p','暂无匹配记录'));
    }
    const pending=list.filter(s=>s.status==='approval');
    get('toggle').textContent=pending.length?'等待授权 ('+pending.length+')':'✧ AI 助手';
    get('toggle').classList.toggle('awaiting',!!pending.length);
    get('center').textContent='任务 '+list.filter(s=>s.mode==='build').length;
  }
  function paint() {
    const statuses=new Map();
    if(overlay) for(const s of list) if(s.mode==='build') for(const id of s.refs)
      if(!statuses.has(id)) statuses.set(id,s.status);
    for(const n of document.querySelectorAll('#graph-container [data-modeler-guid]')) {
      const status=statuses.get(n.dataset.modelerGuid);
      if(status) {
        n.dataset.studioStatus=status;
        n.style.setProperty('--task-color',colors[status]||'#889');
      } else if(n.dataset.studioStatus) {
        delete n.dataset.studioStatus;
        n.style.removeProperty('--task-color');
      }
    }
  }
  async function summary() {
    const data=await request({action:'list'});
    list=data.sessions;
    available=data.providers;
    drawList();
    if(overlay) paint();
    if(current && list.some(item=>item.id===current.id && item.status!==current.status)) await load(current.id);
  }
  function renderOptions(p) {
    const area=get('options');
    if(area.dataset.id===(p?.id||'')) return;
    area.dataset.id=p?.id||'';
    area.replaceChildren();
    get('allow').hidden=get('deny').hidden=!!p?.options?.length;
    if(!p?.options?.length) return;
    const inputs=[];
    for(const [key,f] of Object.entries(p.schema?.properties||{})) {
      const label=node('label',(f.title||key)+(p.schema.required?.includes(key)?' *':''));
      const choices=f.enum||f.oneOf?.map(v=>v.const);
      const field=document.createElement(choices?'select':'input');
      if(choices) choices.forEach((v,i)=>field.add(new Option(f.oneOf?.[i]?.title||String(v),String(v))));
      else field.type=f.type==='boolean'?'checkbox':['integer','number'].includes(f.type)?'number':'text';
      field.title=f.description||'';
      field.name=key;
      if(f.type==='number') field.step='any';
      if(f.minimum!=null) field.min=f.minimum;
      if(f.maximum!=null) field.max=f.maximum;
      if(field.type!=='checkbox') field.required=!!p.schema.required?.includes(key);
      label.append(field);area.append(label);inputs.push({key,field});
    }
    for(const opt of p.options) {
      const b=button(opt.name,()=>{
        if(p.studioWrite && opt.optionId==='approve-once' && !canApply()) return showError(Error('请先保存或取消当前模型编辑，再批准操作'));
        const data={permissionId:p.id,optionId:opt.optionId};
        if(opt.optionId==='accept'&&p.schema) {
          data.content=Object.create(null);
          for(const {key,field} of inputs) {
            if(!field.reportValidity()) return;
            if(field.type==='checkbox') data.content[key]=field.checked;
            else if(field.value) data.content[key]=field.type==='number'?field.valueAsNumber:field.value;
          }
        }
        if((opt.optionId==='always'||opt.kind==='allow_always')&&!confirm(p.title+'\n持续授权可能跨会话生效，由引擎保存。确认一直允许？')) return;
        action('approve',data);
      });
      if(opt.optionId==='session') b.title='仅此会话的同一工具';
      if(opt.optionId==='always') b.title='由引擎保存，可能跨会话生效';
      area.append(b);
    }
  }
  function sourceText(s) {
    const a=s?.architecture;
    if(!a) return '';
    const policy=s.mode==='ask'?'同源最新版本':s.guard?'所选对象、涉及的成员与直接依赖':'全模型';
    return ['代码目录  '+s.executionRoot,'主项目  '+a.workspaceRoot,'模型  '+a.qeaPath,
      '图谱库  '+a.database,'QEA 基线  '+a.revision,'校验范围  '+policy,'ARGO MCP  原生工具 · 写入逐次确认'].join('\n');
  }
  const nearEnd=()=>log.scrollHeight-log.scrollTop-log.clientHeight<45;
  log.onscroll=()=>{get('bottom').hidden=nearEnd();};
  get('bottom').onclick=()=>{log.scrollTop=log.scrollHeight;};
  function fitInput() {
    input.style.height='auto';
    input.style.height=Math.max(42,input.scrollHeight+2)+'px';
  }
  input.oninput=fitInput;
  let rendered=[];
  let syncing=false;
  async function syncModel() {
    const btn=get('refresh-model');
    if(syncing || btn.hidden) return;
    if(!canApply()) return showError(Error('模型已更新，请先保存或取消未保存的编辑再刷新。'));
    syncing=true;
    try {await reload();btn.hidden=true;} catch(e) {showError(e);} finally {syncing=false;}
  }
  get('refresh-model').onclick=syncModel;
  get('inspect-operation').onclick=()=>{
    const p=current?.permission;
    if(p?.studioWrite || p?.studioHistory) dialog(p.title).append(node('pre',p.detail));
  };
  function render(s) {
    const changed=current?.id!==s?.id;
    if(!changed && (s?.modelUpdates||0)>(current?.modelUpdates||0)) {
      get('refresh-model').hidden=false;
      if(canApply()) void syncModel();
    }
    current=s;
    get('revoke').textContent=s?.grants?.includes('session:tools')?'已允许本会话常规工具 · 撤销':s?.grants?.includes('argo:reads')?'已允许全部 ARGO 只读工具 · 撤销':'撤销会话授权';
    get('revoke').hidden=!s?.grants?.length;
    get('revoke').title='清除 Studio 对以下工具的会话记忆，不影响引擎已保存的授权：'+(s?.grants||[]).join('、');
    get('binding').querySelector('div').textContent=sourceText(s)||state.info?.qeaPath||'任务启动后显示实际目录与版本';
    if(s) {
      mode.value=s.mode;
      provider.value=s.provider;
      get('model').value=s.model;
    }
    get('agent').disabled=!!s;
    if(s) get('agent').value=s.agent||'';
    get('pick-model').disabled=busy(s)||!!s?.parent||s?.status==='accepted';
    updateModelButton();
    get('retry-draft').hidden=s?.mode!=='ask'||!['cancelled','error','interrupted'].includes(s?.status);
    get('status').textContent=s?statusNames[s.status]:'';
    get('lock').disabled=get('add').disabled=!!s;
    get('lock').textContent=s||locked?'已锁定':'锁定选区';
    showRefs();
    const scroll=changed||nearEnd(),top=log.scrollTop;
    const messages=s?.messages||[];
    let keep=0;
    while(!changed && keep<messages.length && rendered[keep]?.text===messages[keep].text &&
      rendered[keep]?.role===messages[keep].role) keep++;
    while(log.childElementCount>keep) log.lastElementChild.remove();
    rendered=messages;
    if(!s) {
      log.append(node('article','选中画布元素或浏览器对象，围绕它提问、设计或派发任务。发送后会话绑定该选区。'));
      if(available.length && !available.includes(provider.value)) log.append(node('small','未检测到所选引擎，可用引擎为 '+available.join(' · ')));
    }
    for(const m of messages.slice(keep)) log.append(messageNode(m,s.provider,s.mode));
    if(s?.status==='running' && messages.at(-1)?.role!=='assistant')
      log.append(node('div','正在处理…','studio-working'));
    if(s?.status==='proposed') {
      const data=objects();
      const value=v=>v==null?'—':typeof v==='object'?JSON.stringify(v):String(v);
      const preview=node('article','待批准变更 · '+s.proposal.length+' 项');
      for(const m of s.proposal) {
        const old=data.find(e=>e.ea_guid===m.guid);
        const fields=m.patch||m.element||m.diagram||m.relationship||m.attribute||{};
        preview.append(node('h4',({updateElement:'修改元素',updateDiagram:'修改图',addElement:'新增元素',addDiagram:'新增图',addAttribute:'新增属性',addRelationship:'新增关系'})[m.type]+' · '+(old?.name||fields.name||m.guid||'')));
        for(const [k,v] of Object.entries(fields)) preview.append(node('div',k+'  '+(m.patch?value(old?.[k])+' → ':'')+value(v)));
      }
      log.append(preview);
    }
    log.scrollTop=scroll||!s?log.scrollHeight:top;
    get('bottom').hidden=nearEnd();
    get('allow-tools').hidden=get('tools-note').hidden=!s?.permission?.canGrantTools;
    get('tools-note').textContent=s?.provider==='opencode'
      ?'仅当前 OpenCode 会话的读取、搜索、获取及普通工具。执行命令和修改文件单独确认。'
      :'适用于本会话所有支持会话授权的 MCP 服务，包括非 ARGO 工具。敏感操作、表单和额外权限单独确认。';
    get('allow-all').hidden=get('scope-note').hidden=!s?.permission?.canGrantAll;
    renderOptions(s?.permission);
    get('approval').hidden=!s?.permission;
    get('inspect-operation').hidden=!(s?.permission?.studioWrite || s?.permission?.studioHistory);
    get('approval').classList.toggle('studio-operation',!!(s?.permission?.studioWrite || s?.permission?.studioHistory));
    get('halt').hidden=!s?.permission;
    get('approval').querySelector('pre').textContent=s?.permission?[s.permission.title,s.permission.detail].join('\n'):'';
    get('apply').disabled=get('apply').hidden=s?.status!=='proposed';
    const verifier=get('verifier');
    if(s && verifier.dataset.session!==s.id) {
      verifier.dataset.session=s.id;
      verifier.value=s.provider;
      get('reviewer').value='';
    }
    get('reviewer').hidden=verifier.hidden=get('verify').hidden=s?.status!=='pending';
    get('accept').hidden=s?.status!=='review';
    get('parent').hidden=!s?.parent;
    get('evidence').hidden=!s?.cwd;
    get('send').hidden=['approval','running'].includes(s?.status);
    get('stop').hidden=!['approval','running'].includes(s?.status);
    if(s?.permission) get('more').open=false;
    get('send').disabled=posting||busy(s)||!!s?.parent||s?.status==='accepted';
    get('hint').textContent='发送问题和选区名称、GUID。宿主沿用原生设置，ARGO 写入逐次确认。'+
      (mode.value==='build'?'开发使用 Git HEAD 的独立工作树。':mode.value==='design'?'请明确要修改 QEA 草稿还是正式 KG。':'');
    drawList();
  }
  async function load(id) {
    const seq=++epoch;
    get('error').textContent='';
    try {
      const s=await request({action:'get',id});
      if(seq===epoch) {render(s);log.scrollTop=log.scrollHeight;}
    } catch(e) {showError(e);}
  }
  function fresh(ids=null) {
    epoch++;
    locked=ids;
    get('model').value='';
    get('error').textContent='';
    input.value='';fitInput();
    get('agent').value='';
    render(null);
  }
  async function open(nextMode,ids) {
    pane.hidden=false;
    syncDocks();
    document.querySelector('[data-reveal="studio-pane"]')?.click();
    const initial=first;
    first=false;
    if(nextMode) {mode.value=nextMode;fresh(ids);}
    else render(current);
    try {
      const seq=epoch;
      await summary();
      if(seq!==epoch) return;
      if(initial&&!nextMode&&list.length) await load(list[0].id);
      else if(!current) render(null);
    } catch(e) {showError(e);}
  }
  async function action(name,fields={}) {
    if(posting) return;
    const seq=++epoch;
    if(name==='send') {get('more').open=false;get('library').hidden=true;}
    posting=true;
    get('send').disabled=true;
    get('error').textContent='';
    try {
      const result=await request({id:current?.id,action:name,...fields});
      if(name==='apply') await reload();
      if(seq===epoch) {
        if(name==='send' && input.value===fields.message) {input.value='';fitInput();input.focus();}
        render(result);
        log.scrollTop=log.scrollHeight;
      }
      await summary();
    } catch(e) {showError(e);}
    finally {posting=false;get('send').disabled=busy(current)||!!current?.parent||current?.status==='accepted';}
  }
  get('toggle').onclick=async()=>{
    const pending=list.find(s=>s.status==='approval' && (pane.hidden||s.id!==current?.id));
    if(pending) {if(pane.hidden) await open();await load(pending.id);}
    else if(pane.hidden) open();else get('close').click();
  };
  get('close').onclick=()=>{pane.hidden=true;syncDocks();};
  get('new').onclick=()=>{fresh();input.focus();};
  mode.onchange=provider.onchange=()=>{
    const draft=input.value,agent=current?'':get('agent').value;
    fresh(locked);input.value=draft;fitInput();get('agent').value=agent;
  };
  get('lock').onclick=()=>{locked=locked?null:selection();render(null);};
  get('send').onclick=()=>{
    if(!input.value.trim()) return;
    if(!canApply()) return showError(Error('请先保存当前模型编辑'));
    action('send',{defaultStyle:document.getElementById('default-connector-style')?.value,agent:get('agent').value,refs:refs(),message:input.value,mode:mode.value,model:get('model').value.trim(),provider:provider.value});
  };
  input.onkeydown=e=>{if(!e.shiftKey&&!e.altKey&&e.key==='Enter'&&!e.isComposing&&e.keyCode!==229&&!get('send').disabled) {e.preventDefault();get('send').click();}};
  get('allow-tools').onclick=()=>action('approve',{sessionTools:true,permissionId:current.permission.id});
  get('retry-draft').onclick=()=>{
    const question=current.messages.findLast(m=>m.role==='user')?.text;
    if(!question || (input.value.trim()&&!confirm('替换当前未发送的草稿？'))) return;
    const ids=current.refs;
    fresh(ids);
    input.value=question;fitInput();input.focus();
  };
  get('allow-all').onclick=()=>action('approve',{optionId:'accept',allTools:true,permissionId:current.permission.id});
  get('revoke').onclick=()=>action('revoke');
  get('halt').onclick=get('stop').onclick=()=>action('cancel');
  get('allow').onclick=()=>action('approve',{allow:true,permissionId:current.permission.id});
  get('deny').onclick=()=>action('approve',{allow:false,permissionId:current.permission.id});
  get('apply').onclick=()=>{
    if(!canApply()) return showError(Error('请先保存模型修改'));
    if(confirm('将该提议中的 '+current.proposal.length+' 项修改写入当前 QEA？已保存的模型操作撤销栈将重置。')) action('apply');
  };
  get('verify').onclick=()=>action('verify',{agent:get('reviewer').value,provider:get('verifier').value});
  get('accept').onclick=()=>action('accept');
  get('parent').onclick=()=>load(current.parent);
  function dialog(title) {
    const d=get('dialog');
    d.querySelector('h3').textContent=title;
    d.querySelector(':scope > button').onclick=()=>d.close();
    const body=d.querySelector('div');
    body.replaceChildren();
    d.showModal();
    return body;
  }
  function updateModelButton() {
    const btn=get('pick-model'),id=get('model').value;
    const last=current?.actualModel;
    btn.textContent=(id||(last?'自动 · '+last.split('/').at(-1):'跟随引擎'))+' ▾';
    btn.title=id||('自动使用引擎配置'+(current?.actualModel?' · 上次使用 '+current.actualModel:''));
  }
  get('pick-model').onclick=async()=>{
    const engine=provider.value,session=current?.id;
    const d=dialog((engine==='codex'?'Codex':'OpenCode')+' · 选择模型');
    const bar=node('div','','model-filter'),search=node('input',''),filter=node('select','');
    const rows=node('section','','model-list'),note=node('small','正在读取本机引擎…');
    search.id='studio-model-search';search.placeholder='搜索模型或服务商';
    filter.id='studio-model-provider';filter.setAttribute('aria-label','服务商');
    filter.add(new Option('全部服务商',''));
    filter.hidden=true;
    const select=id=>{
      if(engine!==provider.value||session!==current?.id) return;
      get('model').value=id;updateModelButton();get('dialog').close();input.focus();
    };
    const choice=(id,title)=>{
      const b=button(title,()=>select(id));
      b.setAttribute('aria-pressed',String(get('model').value===id));
      return b;
    };
    bar.append(search,filter);
    d.append(bar,choice('','跟随引擎 · 自动使用当前配置'+(current?.actualModel?'（上次：'+current.actualModel+'）':'')),note,rows);
    search.focus();
    let ids=[];
    const refresh=()=>{
      const term=search.value.trim().toLowerCase();
      const shown=ids.filter(id=>id.toLowerCase().includes(term)&&(!filter.value||id.startsWith(filter.value+'/')));
      note.textContent=shown.length+' / '+ids.length+' 个模型 · 可用额度与费用由服务商决定';
      rows.replaceChildren(...shown.map(id=>choice(id,id)));
    };
    try {
      const data=await request({action:'models',provider:engine});
      if(!rows.isConnected) return;
      ids=data.models||[];
      if(!ids.length) {note.textContent='引擎未返回模型列表，可使用跟随引擎。';return;}
      if(engine==='opencode') {
        for(const name of new Set(ids.map(id=>id.split('/')[0]))) filter.add(new Option(name,name));
        filter.hidden=false;
      }
      search.oninput=filter.onchange=refresh;
      refresh();
    } catch(e) {note.textContent='读取模型失败 · '+e.message;}
  };
  async function lineage(ids) {
    const d=dialog(ids.length?'元素履历 · 关联会话与交付':'项目履历 · 全部 Agent');
    const search=node('input',''),rows=node('section','');
    search.placeholder='按 Agent、引擎、任务或会话 ID 筛选';
    d.append(search,rows);
    try {
      const data=await request({action:'lineage',refs:ids});
      const draw=()=>{
        rows.replaceChildren();
        for(const s of data) {
          if(!JSON.stringify(s).toLowerCase().includes(search.value.trim().toLowerCase())) continue;
          const item=node('article','');
          item.append(button(modes[s.mode]+' · '+s.title+' · '+statusNames[s.status],()=>{get('dialog').close();open().then(()=>load(s.id));}));
          item.append(node('div',[
            (s.agent||'旧会话 · 未命名')+' / '+s.provider+' / '+(s.actualModel||s.model||'默认模型'),
            '引擎 Session  '+(s.resumeId||'未记录'),'本地会话  '+s.id,
            sourceText(s),s.operator&&'本机账户  '+s.operator,
            s.parent&&'开发任务  '+s.parent,
            s.verification&&'验收会话  '+s.verification,
            s.report,s.head&&'交付 HEAD  '+s.head,
            ...((s.targets||[]).map(t=>[t.name,t.guid].join('  '))),
            ...(s.history||[{at:s.updated,action:'最后更新'}]).map(e=>new Date(e.at).toLocaleString()+'  '+(statusNames[e.action]||e.action)+'  '+(e.detail||''))
          ].filter(Boolean).join('\n')));
          rows.append(item);
        }
        if(!rows.childElementCount) rows.append(node('p','暂无匹配的履历'));
      };
      search.oninput=draw; draw();
    } catch(e) {rows.textContent=e.message;}
  }
  get('lineage').onclick=()=>lineage(refs());
  get('evidence').onclick=()=>{
    const {cwd,base,evidence,report,verification}=current;
    const d=dialog('交付证据 · 工作树保留供人工合并');
    if(verification) d.append(button('查看独立验收',()=>{get('dialog').close();load(verification);}));
    d.append(node('pre',[sourceText(current)||cwd,base,evidence?.head,evidence?.files,report,evidence?.diff].filter(Boolean).join('\n')));
  };
  get('add').onclick=()=>{
    const d=dialog('引用架构对象');
    const search=node('input',''),rows=node('div',''),ids=new Set(refs());
    search.placeholder='名称或 GUID';
    const draw=()=>rows.replaceChildren(...objects().filter(r=>r.ea_guid&&[r.name,r.ea_guid].join(' ').toLowerCase().includes(search.value.toLowerCase())).slice(0,100)
      .map(r=>button((ids.has(r.ea_guid)?'✓ ':'')+(r.name||r.ea_guid)+' · '+r.type,()=>{
        if(ids.has(r.ea_guid)) ids.delete(r.ea_guid);else ids.add(r.ea_guid);draw();
      })));
    d.append(search,button('使用选中对象',()=>{locked=[...ids];render(null);get('dialog').close();}),rows);
    search.oninput=draw;draw();search.focus();
  };
  for(const id of ['history','center']) get(id).onclick=()=>{
    const library=get('library');
    library.hidden=!library.hidden&&taskView===(id==='center');
    get('more').open=false;
    taskView=id==='center';drawList();
  };
  get('filter').oninput=drawList;
  get('overlay').onclick=()=>{
    overlay=!overlay;
    get('overlay').setAttribute('aria-pressed',String(overlay));paint();
  };
  let polling=false,tick=0;
  setInterval(async()=>{
    if(polling||posting||document.hidden||(pane.hidden&&!overlay&&!list.some(busy))) return;
    polling=true;
    const seq=epoch;
    try {
      if(!pane.hidden&&!current) showRefs();
      if(busy(current)&&!pane.hidden) {
        const next=await request({action:'get',id:current.id});
        if(seq===epoch&&JSON.stringify(next)!==JSON.stringify(current)) {render(next);await summary();}
      }
      if(++tick%6===0) await summary();
    } catch(e) {showError(e);}
    finally {polling=false;}
  },450);
  return {open,lineage};
}
