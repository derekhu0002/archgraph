// Read-only, local reconstruction. EA diagram coordinates have an inverted Y axis.
const colors = {
  add: ['新增','#137044','#e1f6e8','＋'],
  update: ['修改','#965f06','#fff2cc','Δ'],
  remove: ['删除','#b42e32','#fde7e6','−'],
  layout: ['布局 / 样式','#1b62b1','#e6f0ff','↔'],
  same: ['未变化','#79828e','#f4f5f7','']
};
const key = v => String(v || '').toLowerCase();
const owner = c => key((['attribute','test','tag'].includes(c.kind) && c.ownerGuid) || c.guid);
const diagramKey = c => key(c.kind === 'diagram' ? c.guid : c.diagramGuid || (isGeometry(c) && c.ownerGuid));
const label = item => item?.Name || item?.name || item?.guid || '未命名';
const hasObject = c => ['element','relationship','package'].includes(c.kind);
const isGeometry = c => c.kind === 'member' || c.kind === 'link';

function seed(model) {
  const objects = new Map(), diagrams = new Map();
  for (const [kind,values] of [['element',model.elements],['package',model.packages],['relationship',model.relationships]]) {
    for (const v of values || []) objects.set(key(v.ea_guid),{
      kind, guid:v.ea_guid, Name:v.name, sourceGuid:v.source_id, targetGuid:v.target_id
    });
  }
  for (const d of model.diagrams || []) {
    const guid = d.ea_guid || d.view_id;
    const members = new Map(), links = new Map();
    for (const n of d.geometry?.elements || []) {
      const r = n.geometry || n.rawGeometry || {};
      members.set(key(n.ea_guid),{guid:n.ea_guid,RectLeft:r.left,RectRight:r.right,RectTop:r.top,RectBottom:r.bottom});
      if (!objects.has(key(n.ea_guid))) objects.set(key(n.ea_guid),{guid:n.ea_guid,Name:n.name});
    }
    for (const e of d.geometry?.links || []) links.set(key(e.ea_guid),{
      guid:e.ea_guid, Path:e.path, Hidden:e.hidden, nested:e.composition?.nested
    });
    diagrams.set(key(guid),{guid,Name:d.name || d.view_name,members,links});
  }
  return {objects,diagrams};
}

// Apply whole transactions. Restore the diagram before its
// members even when the original database changes arrived in a different order.
function replay(state, events, reverse) {
  const remove = reverse ? 'add' : 'remove';
  const side = reverse ? 'before' : 'after';
  for (const {changes} of events) {
    for (const c of changes) {
      if (c.kind !== 'diagram') continue;
      const id = key(c.guid);
      if (c.op === remove) state.diagrams.delete(id);
      else state.diagrams.set(id,{guid:c.guid,members:new Map(),links:new Map(),...state.diagrams.get(id),...c[side]});
    }
    for (const c of changes) {
      const d = state.diagrams.get(diagramKey(c));
      const map = hasObject(c) ? state.objects : c.kind==='member' ? d?.members : c.kind==='link' ? d?.links : null;
      if (!map) continue;
      const id = key(c.guid);
      if (c.op===remove) map.delete(id);
      else map.set(id,{guid:c.guid,name:c.name,kind:c.kind,sourceGuid:c.sourceGuid,targetGuid:c.targetGuid,
        ...map.get(id),...c[side]});
    }
  }
}

function diffPages({model,events,allEvents}) {
  const selected = new Set(events.map(e=>e.id));
  const known = new Set(allEvents?.map(e=>e.id));
  const history = events.every(e=>known.has(e.id)) && allEvents ? allEvents : events;
  const first = history.findIndex(e=>selected.has(e.id));
  const last = history.findLastIndex(e=>selected.has(e.id));
  const changes = events.flatMap(e=>e.changes);
  const before = seed(model);
  replay(before,history.slice(0,last+1),true);
  const after = structuredClone(before);
  replay(after,history.slice(first,last+1).reverse(),false);
  const touched = new Set();
  const pages = [];
  const diagrams = new Set([...after.diagrams.keys(),...before.diagrams.keys()]);
  const current = new Set(model.diagrams.map(d=>key(d.ea_guid || d.view_id)));
  for (const id of diagrams) {
    const a = before.diagrams.get(id), b = after.diagrams.get(id);
    const states = [[a,before.objects],[b,after.objects]];
    const relevant = changes.filter(c=>{
      if (diagramKey(c)) return diagramKey(c)===id;
      return states.some(([d,objects])=>{
        if (!d) return false;
        const guid = owner(c), item = objects.get(guid);
        return d.members.has(guid) || d.links.has(guid) ||
          (item?.kind==='relationship' && d.members.has(key(item.sourceGuid)) && d.members.has(key(item.targetGuid)));
      });
    });
    if (!relevant.length) continue;
    relevant.forEach(c=>touched.add(c));
    pages.push({id:(b||a).guid,title:label(b||a),current:current.has(id),states,changes:relevant});
  }
  // Objects outside a diagram still have reviewable values, but no real coordinates.
  const detached = changes.filter(c=>!touched.has(c));
  if (detached.length) {
    const states = [before,after].map(({objects},index)=>{
      const members = new Map(), links = new Map();
      for (const c of detached) {
        if (c.op===(index ? 'remove' : 'add') && !objects.has(owner(c))) continue;
        const obj = objects.get(owner(c));
        if (obj?.kind==='relationship' && obj.sourceGuid && obj.targetGuid) {
          links.set(owner(c),{guid:c.guid});
          for (const guid of [obj.sourceGuid,obj.targetGuid]) members.set(key(guid),{guid});
        } else members.set(owner(c),{guid:obj?.guid || c.guid,Name:c.name});
      }
      return [{members,links},objects];
    });
    pages.push({id:'detached',title:'未关联图的变更（示意）',states,changes:detached});
  }
  return pages;
}

const shown = link => !link?.nested && ![1,true,'1','true','-1',-1].includes(link?.Hidden);
function scene([d,objects],changes) {
  const nodes = new Map(), edges = new Map();
  if (!d) return {nodes,edges};
  let bottom = 0;
  const extra = [];
  for (const [id,v] of d.members) {
    const w = Math.abs(v.RectLeft-v.RectRight), h = Math.abs(v.RectTop-v.RectBottom);
    const obj = objects.get(id) || v;
    const node = {id,guid:v.guid,name:label(obj),x:Math.min(v.RectLeft,v.RectRight),y:-Math.max(v.RectTop,v.RectBottom),w,h};
    if (w>0 && h>0) bottom = Math.max(bottom,node.y+h);
    else extra.push(node);
    nodes.set(id,node);
  }
  extra.forEach((node,i)=>Object.assign(node,{x:40+(i%4)*220,y:bottom+48+Math.floor(i/4)*112,w:174,h:70}));
  for (const [id,obj] of objects) {
    if (obj.kind!=='relationship') continue;
    const a = nodes.get(key(obj.sourceGuid)), b = nodes.get(key(obj.targetGuid));
    const link = d.links.get(id);
    if (!a || !b || !shown(link)) continue;
    // Implicit EA relationships can lack an explicit t_diagramlinks record.
    if (!link && !changes.some(c=>owner(c)===id || owner(c)===a.id || owner(c)===b.id)) continue;
    const points = [];
    for (const segment of String(link?.Path || '').split(';')) {
      const [x,y] = segment.split(':').map(Number);
      if (Number.isFinite(x) && Number.isFinite(y)) points.push([x,-y]);
    }
    if (a===b && !points.length) points.push([a.x+a.w+31,a.y+a.h/2],[a.x+a.w+31,a.y-30],[a.x+a.w/2,a.y-30]);
    const route = [boundary(a,points[0] || center(b)),...points,boundary(b,points.at(-1) || center(a))];
    edges.set(id,{id,guid:obj.guid,name:obj.Name || obj.Connector_Type || '关系',route});
  }
  return {nodes,edges};
}

const center = n => [n.x+n.w/2,n.y+n.h/2];
function boundary(n,target) {
  const [x,y] = center(n), dx = target[0]-x, dy = target[1]-y;
  const scale = Math.max(Math.abs(dx)*2/n.w,Math.abs(dy)*2/n.h) || 1;
  return [x+dx/scale,y+dy/scale];
}

function category(changes,prev,next) {
  if (!next) return 'remove';
  if (!prev) return 'add';
  if (!changes.length) return 'same';
  return changes.every(c=>['layout','style'].includes(c.category)) ? 'layout' : 'update';
}

function tag(parent,name,attrs={},value) {
  const item = document.createElementNS('http://www.w3.org/2000/svg',name);
  for (const [k,v] of Object.entries(attrs)) item.setAttribute(k,v);
  if (value != null) item.textContent=value;
  parent.append(item);
  return item;
}
function text(parent,name,value) {
  const item = document.createElement(name);
  item.textContent = value;
  parent.append(item);
  return item;
}

function details(panel,title,guid,changes) {
  panel.replaceChildren();
  text(panel,'strong',title);
  text(panel,'small',guid);
  if (!changes.length) text(panel,'p','所选记录中没有该对象的直接修改。');
  const stringify = value => value===undefined ? '—' : value===null ? 'NULL' :
    value==='' ? '（空）' : typeof value==='object' ? JSON.stringify(value) : String(value);
  for (const c of changes) {
    const fields = new Set([...Object.keys(c.before || {}),...Object.keys(c.after || {})]);
    text(panel,'h4',colors[c.op]?.[0]+' · '+ (c.name || c.kind));
    for (const field of fields) {
      if (c.before?.[field] === c.after?.[field]) continue;
      text(panel,'b',field);
      text(panel,'div','− '+stringify(c.before?.[field])).className='old';
      text(panel,'div','+ '+stringify(c.after?.[field])).className='new';
    }
  }
}

function draw(svg,page,mode,inspect) {
  const [a,b] = page.states.map(s=>scene(s,page.changes));
  svg.replaceChildren();
  const defs = tag(svg,'defs');
  for (const [id,[,stroke]] of Object.entries(colors)) {
    const marker = tag(defs,'marker',{id:'audit-'+id,markerWidth:8,markerHeight:8,refX:7,refY:4,orient:'auto'});
    tag(marker,'path',{d:'M0 0 L8 4 L0 8 Z',fill:stroke});
  }
  let x1=Infinity,y1=Infinity,x2=-Infinity,y2=-Infinity;
  const contain = (x,y) => {
    x1=Math.min(x1,x);y1=Math.min(y1,y);
    x2=Math.max(x2,x);y2=Math.max(y2,y);
  };
  const changes = new Map();
  for (const c of page.changes) {
    const id = owner(c);
    if (!changes.has(id)) changes.set(id,[]);
    changes.get(id).push(c);
  }
  const handle = (item,status,rows) => {
    const g=tag(svg,'g',{'data-guid':item.guid,'data-change':status,tabindex:0,role:'button','aria-label':colors[status][0]+' '+item.name});
    tag(g,'title',{},item.name);
    g.onclick=()=>{
      svg.querySelector('[aria-pressed=true]')?.removeAttribute('aria-pressed');
      g.setAttribute('aria-pressed','true');
      inspect(item.name,item.guid,rows);
    };
    g.onkeydown=e=>{
      if (e.key==='Enter' || e.key===' ') { e.preventDefault(); g.onclick(); }
    };
    return g;
  };
  for (const type of ['nodes','edges']) {
    const entries=[];
    for (const id of new Set([...a[type].keys(),...b[type].keys()])) {
      const prev=a[type].get(id),next=b[type].get(id);
      const item = mode==='before' ? prev : mode==='after' ? next : next || prev;
      if (!item) continue;
      const rows=changes.get(id) || [];
      const status=rows.length ? category(rows,prev,next) : 'same';
      entries.push({item,prev,next,rows,status});
    }
    // Containers go behind smaller parts. Changed connectors stay on top of shared paths.
    if (type==='nodes') entries.sort(({item:a},{item:b})=>b.w*b.h-a.w*a.h);
    else entries.sort((a,b)=>Number(b.status==='same')-Number(a.status==='same'));
    for (const {item,prev,next,rows,status} of entries) {
      const [,stroke,fill,symbol] = colors[status];
      const border = {stroke,'stroke-width':status==='same'?1.2:2,'stroke-dasharray':status==='remove'?'7 4':'none'};
      const g=handle(item,status,rows);
      if (type==='nodes') {
        const {x,y,w,h}=item;
        contain(x,y);contain(x+w,y+h);
        if (mode==='compare' && rows.length && prev && next && ['x','y','w','h'].some(k=>prev[k]!==next[k])) {
          contain(prev.x,prev.y);contain(prev.x+prev.w,prev.y+prev.h);
          tag(g,'rect',{'data-previous':'true',x:prev.x,y:prev.y,width:prev.w,height:prev.h,fill:'none',stroke:'#6495d0','stroke-dasharray':'4 4'});
          tag(g,'line',{x1:center(prev)[0],y1:center(prev)[1],x2:center(next)[0],y2:center(next)[1],stroke:'#6495d0','stroke-dasharray':'4 4'});
        }
        tag(g,'rect',{x,y,width:w,height:h,fill,rx:4,...border});
        const font=Math.max(8,Math.min(14,h*.35));
        const name=[symbol,item.name].filter(Boolean).join(' ');
        const attrs={x:x+w/2,y:y+Math.min(h/2,21),'text-anchor':'middle','dominant-baseline':'central','font-size':font,fill:status==='same'?'#59616d':stroke};
        const caption=tag(g,'text',attrs,name);
        if (caption.getComputedTextLength()>w-10) {
          caption.setAttribute('textLength',Math.max(w-10,1));
          caption.setAttribute('lengthAdjust','spacingAndGlyphs');
        }
      } else {
        const points = item.route.map(p=>p.join(',')).join(' ');
        for (const p of item.route) contain(...p);
        if (mode==='compare' && prev && next && rows.length && JSON.stringify(prev.route)!==JSON.stringify(next.route)) {
          for (const p of prev.route) contain(...p);
          tag(g,'polyline',{points:prev.route.map(p=>p.join(',')).join(' '),stroke:'#8395ad','stroke-dasharray':'4 4',fill:'none'});
        }
        tag(g,'polyline',{points,fill:'none',...border,'marker-end':'url(#audit-'+status+')'});
        tag(g,'polyline',{points,fill:'none',stroke:'transparent','stroke-width':12});
        const mid=Math.floor(item.route.length/2),u=item.route[mid-1],v=item.route[mid];
        const x=(u[0]+v[0])/2,y=(u[1]+v[1])/2-6;
        const caption=tag(g,'text',{x,y,fill:stroke,'text-anchor':'middle','font-size':12,stroke:'white','stroke-width':4,'paint-order':'stroke'},[symbol,item.name].filter(Boolean).join(' '));
        const pad=caption.getComputedTextLength()/2;
        contain(x-pad,y-14);contain(x+pad,y);
      }
    }
  }
  if (!Number.isFinite(x1)) {
    tag(svg,'text',{x:140,y:60,fill:'#606c7a','text-anchor':'middle','font-size':13},'此状态下没有图上对象');
    x1=y1=0;x2=280;y2=120;
  }
  svg.setAttribute('viewBox',[x1-30,y1-30,x2-x1+60,y2-y1+60].join(' '));
}

const markup = `
<style>
#audit-visual-dialog { padding:0; background:var(--panel,#fff); color:var(--text,#273440); width:min(1180px,95vw); height:min(820px,89vh); border:1px solid var(--line,#c2c8cd); }
#audit-visual-dialog[open] { display:flex; flex-direction:column; }
#audit-visual-dialog::backdrop {background:#14263b4d}
#audit-visual-dialog .av-tools {display:flex;align-items:center;flex-wrap:wrap;gap:6px;padding:9px 12px;border-bottom:1px solid var(--line,#ddd)}
#audit-visual-dialog .av-tools strong {margin-right:8px}
#audit-visual-dialog .av-tools select {flex:1;min-width:135px;max-width:100%;width:auto}
#audit-visual-dialog .av-tools button[aria-pressed=true] {color:white;background:#2666a5}
#audit-visual-dialog .av-main {display:grid;grid-template-columns:minmax(0,1fr) min(28%,295px);flex:1;min-height:0}
#audit-visual-dialog .av-map {overflow:auto;background-color:white;background-image:radial-gradient(#e4e9ee 1px,transparent 1px);background-size:16px 16px;}
#audit-visual-dialog svg {display:block;width:100%;height:100%;max-width:none}
#audit-visual-dialog g {cursor:pointer}
#audit-visual-dialog g:is(:hover,[aria-pressed=true]) {filter:drop-shadow(0 0 3px #488ad8)}
#audit-visual-dialog .av-details {padding:14px;overflow:auto;border-left:1px solid var(--line,#ddd);line-height:1.6;overflow-wrap:anywhere;user-select:text;}
#audit-visual-dialog .av-details small {display:block;color:var(--muted,#657083)}
#audit-visual-dialog .av-details h4 {margin:13px 0 6px;border-top:1px solid var(--line,#ddd);padding-top:9px}
#audit-visual-dialog .av-details div {white-space:pre-wrap;padding:3px 5px;}
#audit-visual-dialog .av-details .old {background:#fce9e6;color:#843638}
#audit-visual-dialog .av-details .new {background:#e1f7ed;color:#155b42;margin-bottom:10px}
#audit-visual-dialog .av-legend {font-size:12px;gap:12px}
#audit-visual-dialog .av-legend small {font-size:12px;margin-right:auto}
@media(max-width:700px){#audit-visual-dialog .av-main {grid-template-columns:1fr;grid-template-rows:60% 40%}}
</style>
<div class="av-tools">
  <strong id="av-heading">图形化对比</strong>
  <select aria-label="受影响的图"></select>
  <button data-mode="compare">对比</button><button data-mode="before">变更前</button><button data-mode="after">变更后</button>
  <button data-action="open-diagram">打开原图</button><button aria-label="关闭">×</button>
</div>
<div class="av-tools av-legend"><small>只读 · 选择对象查看详情</small>
  <button aria-label="缩小">−</button><button aria-label="适合窗口">适合窗口</button><button aria-label="放大">＋</button>
</div>
<div class="av-main"><div class="av-map"><svg aria-label="变更示意图"></svg></div><div class="av-details"></div></div>`;

export function showAuditVisual({events,model,chooseDiagram,allEvents}) {
  document.getElementById('audit-visual-dialog')?.remove();
  const dialog = document.createElement('dialog');
  dialog.id='audit-visual-dialog';
  dialog.setAttribute('aria-labelledby','av-heading');
  dialog.innerHTML=markup;
  const get = selector=>dialog.querySelector(selector);
  const pages = diffPages({events,model,allEvents});
  const select = get('select'), svg = get('svg'), panel = get('.av-details');
  const open = get('[data-action="open-diagram"]');
  const modes = dialog.querySelectorAll('[data-mode]');
  if (events.length>1) get('.av-legend small').textContent='对比最早至最晚所选记录，仅标注选中事务的变更';
  let mode='compare', zoom=1;
  for (const [title,color,,icon] of Object.values(colors).reverse()) {
    const chip=text(get('.av-legend'),'span',[icon,title].filter(Boolean).join(' '));
    chip.style.color=color;
    get('.av-legend').prepend(chip);
  }
  for (const page of pages) select.add(new Option(page.title,page.id));
  function scale(factor) {
    zoom = Math.max(1,Math.min(factor,12));
    svg.style.width=svg.style.height=zoom*100+'%';
  }
  function inspect(...args) {
    details(panel,...args);
    panel.scrollTop=0;
  }
  function render() {
    for (const btn of modes) btn.setAttribute('aria-pressed',String(btn.dataset.mode===mode));
    const page = pages[select.selectedIndex];
    open.disabled=!page?.current || !chooseDiagram;
    if (!page) { panel.textContent='没有可显示的变更'; return; }
    scale(1);
    draw(svg,page,mode,inspect);
    inspect(page.title,page.id!=='detached' ? page.id : '',page.changes);
  }
  get('[aria-label="放大"]').onclick=()=>scale(zoom*1.4);
  get('[aria-label="缩小"]').onclick=()=>scale(zoom/1.4);
  get('[aria-label="适合窗口"]').onclick=()=>scale(1);
  select.onchange=render;
  for (const btn of modes) btn.onclick=()=>{ mode=btn.dataset.mode;render(); };
  open.onclick=()=>{dialog.close();chooseDiagram(select.value);};
  get('[aria-label="关闭"]').onclick=()=>dialog.close();
  dialog.onkeydown=e=>e.stopPropagation();
  dialog.onclose=()=>dialog.remove();
  document.body.append(dialog);
  dialog.showModal();
  render();
}
