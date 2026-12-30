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
    if(!ids.length) parent.append(node('small','无选区 · 未引用模型对象'));
  }
  function drawList() {
    const query=get('filter').value.trim().toLowerCase();
    for(const tasks of [false,true]) {
      const parent=get(tasks?'tasks':'sessions');
      parent.hidden=tasks!==taskView;
      const rows=list.filter(s=>(!tasks||s.mode==='build')&&[s.title,...s.refs].join(' ').toLowerCase().includes(query));
      parent.replaceChildren(...rows.map(s=>{
        const b=button(statusNames[s.status]+' · '+s.title+'  / '+s.provider,()=>load(s.id));
        b.setAttribute('aria-pressed',String(s.id===current?.id));
        return b;
      }));
      if(!rows.length) parent.append(node('p','暂无匹配记录'));
    }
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
  function render(s) {
    current=s;
    if(s) {
      mode.value=s.mode;
      provider.value=s.provider;
      get('model').value=s.model;
    }
    get('model').disabled=!!s;
    get('status').textContent=s?statusNames[s.status]:'新会话';
    get('lock').disabled=get('add').disabled=!!s;
    get('lock').textContent=s||locked?'已锁定':'锁定选区';
    showRefs();
    const scroll=log.scrollHeight-log.scrollTop-log.clientHeight<45;
    log.replaceChildren();
    if(!s) {
      log.append(node('article','选中画布元素或浏览器对象，围绕它提问、设计或派发任务。发送后会话绑定该选区。'));
      if(available.length) log.append(node('small','本机检测到 '+available.join(' · ')));
    }
    for(const m of s?.messages||[]) {
      const article=node('article',m.text,m.role);
      article.prepend(node('small',({user:'你',tool:'工具',system:'系统',assistant:s.provider+' · '+modes[s.mode]})[m.role]));
      log.append(article);
    }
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
    if(scroll||!s) log.scrollTop=log.scrollHeight;
    get('approval').hidden=!s?.permission;
    get('approval').querySelector('pre').textContent=s?.permission?[s.permission.title,s.permission.detail].join('\n'):'';
    get('apply').disabled=get('apply').hidden=s?.status!=='proposed';
    const verifier=get('verifier');
    if(s && verifier.dataset.session!==s.id) {
      verifier.dataset.session=s.id;
      verifier.value=s.provider;
    }
    verifier.hidden=get('verify').hidden=s?.status!=='pending';
    get('accept').hidden=s?.status!=='review';
    get('parent').hidden=!s?.parent;
    get('evidence').hidden=!s?.cwd;
    get('stop').hidden=!['approval','running'].includes(s?.status);
    get('send').disabled=posting||busy(s)||!!s?.parent||s?.status==='accepted';
    get('hint').textContent='指令与选区、成员及相邻关系将发送给所选模型。'+(mode.value==='build'?'从 Git HEAD 建立独立工作树，未提交的改动不带入。':
      mode.value==='design'?'确认提议后才写入 QEA。':'');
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
    get('error').textContent='';
    input.value='';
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
    posting=true;
    get('send').disabled=true;
    get('error').textContent='';
    try {
      const result=await request({id:current?.id,action:name,...fields});
      if(name==='apply') await reload();
      if(seq===epoch) {
        if(name==='send') input.value='';
        render(result);
        log.scrollTop=log.scrollHeight;
      }
      await summary();
    } catch(e) {showError(e);}
    finally {posting=false;get('send').disabled=busy(current)||!!current?.parent||current?.status==='accepted';}
  }
  get('toggle').onclick=()=>{if(pane.hidden) open();else get('close').click();};
  get('close').onclick=()=>{pane.hidden=true;syncDocks();};
  get('new').onclick=()=>{fresh();input.focus();};
  mode.onchange=provider.onchange=()=>{const draft=input.value;fresh();input.value=draft;};
  get('lock').onclick=()=>{locked=locked?null:selection();render(null);};
  get('send').onclick=()=>{
    if(!input.value.trim()) return;
    if(!canApply()) return showError(Error('请先保存当前模型编辑'));
    action('send',{refs:refs(),message:input.value,mode:mode.value,model:get('model').value.trim(),provider:provider.value});
  };
  input.onkeydown=e=>{if(e.ctrlKey&&e.key==='Enter'&&!e.isComposing) {e.preventDefault();get('send').click();}};
  get('stop').onclick=()=>action('cancel');
  get('allow').onclick=()=>action('approve',{allow:true,permissionId:current.permission.id});
  get('deny').onclick=()=>action('approve',{allow:false,permissionId:current.permission.id});
  get('apply').onclick=()=>{
    if(!canApply()) return showError(Error('请先保存模型修改'));
    if(confirm('将该提议中的 '+current.proposal.length+' 项修改写入当前 QEA？已保存的模型操作撤销栈将重置。')) action('apply');
  };
  get('verify').onclick=()=>action('verify',{provider:get('verifier').value});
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
  get('evidence').onclick=()=>{
    const {cwd,base,evidence,report,verification}=current;
    const d=dialog('交付证据 · 工作树保留供人工合并');
    if(verification) d.append(button('查看独立验收',()=>{get('dialog').close();load(verification);}));
    d.append(node('pre',[cwd,base,evidence?.head,evidence?.files,report,evidence?.diff].filter(Boolean).join('\n')));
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
    taskView=id==='center';drawList();
  };
  get('filter').oninput=drawList;
  get('overlay').onclick=()=>{
    overlay=!overlay;
    get('overlay').setAttribute('aria-pressed',String(overlay));paint();
  };
  let polling=false,tick=0;
  setInterval(async()=>{
    if(polling||posting||document.hidden||(pane.hidden&&!overlay)) return;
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
  return {open};
}
