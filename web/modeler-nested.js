// Coordinates in this module are screen pixels. Only the command boundary uses EA's inverted Y.
const snap = n => Math.ceil(n/10)*10;
const overlaps = (a,b) => a.x < b.x+b.width && b.x < a.x+a.width && a.y < b.y+b.height && b.y < a.y+a.height;
const center = r => [r.x+r.width/2,r.y+r.height/2];

// Collapse each composition subtree to one vertex for ordering. Rank the
// condensation graph so cycles share a layer, even with reciprocal edges.
function topology(roots,chains,edges) {
  const root=id=>chains.get(id)?.size ? [...chains.get(id)].at(-1) : id;
  const graph=new Map(roots.map(id=>[id,new Set()]));
  const back=new Map(roots.map(id=>[id,new Set()]));
  for(const [from,to] of edges) {
    const a=root(from),b=root(to);
    if(a===b||!graph.has(a)||!graph.has(b)) continue;
    graph.get(a).add(b);
    back.get(b).add(a);
  }
  const neighbors=id=>[...graph.get(id),...back.get(id)];
  const seen=new Set(),order=[];
  function visit(id) {
    if(seen.has(id)) return;
    seen.add(id);
    for(const next of graph.get(id)) visit(next);
    order.push(id);
  }
  roots.forEach(visit);
  const component=new Map(),groups=[];
  function collect(id,group) {
    if(component.has(id)) return;
    component.set(id,group);
    group.push(id);
    for(const next of back.get(id)) collect(next,group);
  }
  for(const id of order.reverse()) if(!component.has(id)) {
    const group=[];
    collect(id,group);
    groups.push(group);
  }
  const rank=new Map(),layers=[],isolated=[];
  for(const group of groups) {
    const level=rank.get(group)||0;
    for(const id of group) {
      if(!neighbors(id).length) { isolated.push(id); continue; }
      (layers[level]??=[]).push(id);
      for(const next of graph.get(id)) {
        const target=component.get(next);
        if(target!==group) rank.set(target,Math.max(rank.get(target)||0,level+1));
      }
    }
  }
  // Alternate barycenter sweeps. Normalize within each layer to keep
  // short rows centered against longer ones.
  const pos=new Map();
  for(let pass=0;pass<6;pass++) {
    for(const row of pass%2?[...layers].reverse():layers) {
      const weight=new Map(row.map((id,i)=>{
        const near=[...(pass%2?graph:back).get(id)].filter(n=>pos.has(n));
        return [id,near.length ? near.reduce((s,n)=>s+pos.get(n),0)/near.length : (i+.5)/row.length];
      }));
      row.sort((a,b)=>weight.get(a)-weight.get(b));
      row.forEach((id,i)=>pos.set(id,(i+.5)/row.length));
    }
  }
  if(isolated.length) layers.push(isolated);
  const byDegree=(a,b)=>neighbors(b).length-neighbors(a).length;
  const clustered=[],remaining=new Set([...roots].sort(byDegree));
  function walk(id) {
    if(!remaining.delete(id)) return;
    clustered.push(id);
    for(const next of neighbors(id).sort(byDegree)) walk(next);
  }
  for(const id of remaining) walk(id);
  return {layers,clustered,byDegree};
}

function layered(items,layers,gap,horizontal) {
  const lookup=new Map(items.map(r=>[r.id,r]));
  const rows=[],list=[];
  let height=0,width=0;
  for(const layer of layers) {
    let w=0,h=0;
    for(const id of layer) {
      const r=lookup.get(id);
      list.push({...r,x:w,y:height});
      w+=snap(horizontal?r.height:r.width)+gap;
      h=Math.max(h,snap(horizontal?r.width:r.height));
    }
    width=Math.max(width,w-gap);
    rows.push({start:list.length-layer.length,end:list.length,width:w-gap});
    height+=h+gap;
  }
  for(const row of rows) for(let i=row.start;i<row.end;i++) {
    const r=list[i];
    r.x+=snap((width-row.width)/2);
    if(horizontal) [r.x,r.y]=[r.y,r.x];
  }
  height-=gap;
  return {items:list,width:horizontal?height:width,height:horizontal?width:height};
}

export function nestedGrid(boxes,pairs,edges,options={}) {
  const {scope='all',selected=[],gap=40,keep=false,columns=0,optimize=true}=options;
  const parent=new Map(), children=new Map();
  for (const [whole,part] of pairs) {
    if (!boxes.has(whole)||!boxes.has(part)||parent.get(part)===whole) continue;
    if (parent.has(part)) throw Error('部件有多个整体，请先确认组合归属。');
    parent.set(part,whole);
    if (!children.has(whole)) children.set(whole,[]);
    children.get(whole).push(part);
  }
  const ancestors=id=>{
    const seen=new Set();
    while (parent.has(id)) {
      id=parent.get(id);
      if (seen.has(id)) throw Error('检测到循环组合，请先检查关系。');
      seen.add(id);
    }
    return seen;
  };
  const ids=[...boxes.keys()];
  const chains=new Map(ids.map(id=>[id,ancestors(id)]));
  const chosen=new Set(selected.filter(id=>boxes.has(id)));
  if (scope==='inside' && (chosen.size!==1 || !children.has([...chosen][0]))) throw Error('请先选中一个具有组合部件的整体。');
  if (scope!=='all' && !chosen.size) throw Error('请先选择要整理的元素。');
  const roots=ids.filter(id=>scope==='all' ? !parent.has(id) :
    chosen.has(id)&&![...chains.get(id)].some(p=>chosen.has(p)));
  if (!roots.length) throw Error('当前图没有可布局的元素。');
  if (new Set(roots.map(id=>parent.get(id))).size>1) throw Error('局部布局请选择同一层级、同一整体下的元素。');
  const active=new Set(ids.filter(id=>roots.includes(id)||roots.some(p=>chains.get(id).has(p))));
  const out=new Map(boxes);
  const order=(a,b)=>{
    const x=boxes.get(a), y=boxes.get(b);
    return (keep && (x.y-y.y||x.x-y.x)) || String(a).localeCompare(String(b));
  };
  // Pack bottom-up. Each track is sized by its largest child, including its subtree.
  function pack(group,outer) {
    const items=group.sort(order).map(id=>{
      if (!children.has(id)) return {id,width:boxes.get(id).width,height:boxes.get(id).height};
      const inner=pack(children.get(id),false);
      return {id,width:Math.max(160,inner.width+60),height:inner.height+90,inner};
    });
    const spacing=outer ? gap*2 : gap;
    const mode=outer && scope==='all' && !keep && !columns ? options.mode : null;
    const topologyPlan=mode ? topology(group,chains,edges) : null;
    if(mode==='down'||mode==='right') return layered(items,topologyPlan.layers,spacing,mode==='right');
    if(mode==='cluster') {
      const index=new Map(topologyPlan.clustered.map((id,i)=>[id,i]));
      items.sort((a,b)=>index.get(a.id)-index.get(b.id));
    }
    let best;
    const count=outer ? options.outerColumns || columns : columns;
    const max=count?Math.min(count,items.length):Math.min(items.length,Math.ceil(Math.sqrt(items.length)*2));
    for(let n=count?max:1;n<=max;n++) {
      const widths=[], heights=[];
      items.forEach((r,i)=>{
        const j=i%n,k=Math.floor(i/n);
        widths[j]=Math.max(widths[j]||0,snap(r.width));
        heights[k]=Math.max(heights[k]||0,snap(r.height));
      });
      const tracks=sizes=>{
        let size=0;
        const offsets=sizes.map(v=>{const x=size;size+=v+spacing;return x;});
        return [offsets,size-spacing];
      };
      const [xs,width]=tracks(widths),[ys,height]=tracks(heights);
      const score=width*height*(1+0.38*Math.abs(Math.log(width/height/1.6)));
      if (!best||score<best.score) best={width,height,score,items:items.map((item,i)=>({...item,x:xs[i%n],y:ys[Math.floor(i/n)]}))};
    }
    if(mode==='center') {
      // Move the most connected peers to central slots of the same footprint.
      const sizes=new Map();
      for(const r of best.items) {
        const key=r.width+'x'+r.height;
        if(!sizes.has(key)) sizes.set(key,[]);
        sizes.get(key).push(r);
      }
      for(const peers of sizes.values()) {
        const slots=peers.map(({x,y,width,height})=>({x,y,d:Math.abs(x+width/2-best.width/2)+Math.abs(y+height/2-best.height/2)}));
        slots.sort((a,b)=>a.d-b.d);
        peers.sort((a,b)=>topologyPlan.byDegree(a.id,b.id));
        peers.forEach((r,i)=>{r.x=slots[i].x;r.y=slots[i].y;});
      }
    }
    return best;
  }
  const grid=pack(roots,true);
  const left=scope==='all'?40:Math.min(...roots.map(id=>boxes.get(id).x));
  const top=scope==='all'?40:Math.min(...roots.map(id=>boxes.get(id).y));
  function place(g,x,y) {
    for(const r of g.items) {
      out.set(r.id,{x:x+r.x,y:y+r.y,width:r.width,height:r.height});
      if(r.inner) place(r.inner,x+r.x+30,y+r.y+60);
    }
  }
  place(grid,left,top);
  // Equal footprints can trade slots without changing a track. Charge only
  // incident edges, with a strict improvement rule for deterministic ties.
  const adjacent=new Map(ids.map(id=>[id,[]]));
  for (const [a,b] of edges) if (boxes.has(a)&&boxes.has(b)) {
    adjacent.get(a).push(b); adjacent.get(b).push(a);
  }
  function improve(g) {
    const cost=(item,r,other)=>{
      const [x,y]=center(r);
      let sum=0;
      for(const id of adjacent.get(item.id)) if(id!==other.id) {
        const [u,v]=center(out.get(id));
        sum+=Math.abs(x-u)+Math.abs(y-v);
      }
      return sum;
    };
    for(const a of g.items) {
      if(a.inner) { improve(a.inner); continue; }
      if(!adjacent.get(a.id).length) continue;
      for(const b of g.items) {
        if(b.inner||a===b||a.width!==b.width||a.height!==b.height) continue;
        const p=out.get(a.id),q=out.get(b.id);
        if(cost(a,q,b)+cost(b,p,a)<cost(a,p,b)+cost(b,q,a)) {
          out.set(a.id,q); out.set(b.id,p);
        }
      }
    }
  }
  if(optimize&&!keep&&!options.mode) improve(grid);
  if(scope!=='all') for(const id of roots) {
    const r=out.get(id);
    for(const [other,b] of boxes) if(!active.has(other)) {
      if(chains.get(id).has(other)) {
        if(r.x<b.x||r.y<b.y+30||r.x+r.width>b.x+b.width||r.y+r.height>b.y+b.height)
          throw Error('上级容器空间不足，请扩大容器或整理上一级。');
      } else if(overlaps(r,b)) throw Error('局部布局会覆盖其他元素，请调整间距或扩大布局范围。');
    }
  }
  return out;
}

// Compare completed routes, not just center-to-center distances. Penalize
// missing paths, shared lanes, crossings and then length and bends.
export function routeScore(paths,total,metrics={crossings:0}) {
  let score=(total-paths.length)*1e7;
  const segments=[];
  for(const path of paths) {
    score+=(path.length-2)*65;
    for(let i=1;i<path.length;i++) {
      const a=path[i-1],b=path[i],vertical=a.x===b.x;
      const pos=vertical?a.x:a.y;
      const lo=vertical?Math.min(a.y,b.y):Math.min(a.x,b.x);
      const hi=vertical?Math.max(a.y,b.y):Math.max(a.x,b.x);
      score+=hi-lo;
      for(const s of segments) {
        if(vertical===s.vertical) {
          if(pos===s.pos) score+=Math.max(0,Math.min(hi,s.hi)-Math.max(lo,s.lo))*8;
        } else if(pos>s.lo&&pos<s.hi&&s.pos>lo&&s.pos<hi) { score+=500; metrics.crossings++; }
      }
      segments.push({vertical,pos,lo,hi});
    }
  }
  return score;
}

// MaxGraph anchors edge labels halfway along the polyline. Persist a
// translation relative to that anchor, not absolute screen coordinates.
export function placeLabels(paths,names,boxes,measure) {
  const labels=new Map(),segments=[],routes=[];
  for(const [id,path] of paths) {
    const lines=[];
    let length=0;
    for(let i=1;i<path.length;i++) {
      const a=path[i-1],b=path[i],dx=b.x-a.x,dy=b.y-a.y;
      const size=Math.hypot(dx,dy);
      if(!size) continue;
      lines.push({a,dx,dy,size,start:length});
      length+=size;
      segments.push({x:Math.min(a.x,b.x)-2,y:Math.min(a.y,b.y)-2,width:Math.abs(dx)+4,height:Math.abs(dy)+4});
    }
    const text=names.get(id);
    if(!text||!length) continue;
    const line=lines.find(s=>s.start+s.size>=length/2);
    const t=(length/2-line.start)/line.size;
    routes.push({id,text,width:Math.ceil(measure(text))+10,lines,x:line.a.x+t*line.dx,y:line.a.y+t*line.dy});
  }
  const blocked=boxes.map(r=>r.nestedFrame?{...r,height:36}:r);
  const used=[];
  for(const route of routes.sort((a,b)=>b.width-a.width)) {
    const {id,text,width,lines}=route;
    let best;
    for(const {a,dx,dy,size} of lines) for(const t of [.5,.3,.7,.15,.85,.05,.95]) {
      const px=a.x+t*dx,py=a.y+t*dy;
      // A short dogleg may not fit a centered caption. Align either end
      // with the horizontal span before accepting a line through the text.
      for(const shift of dx&&size<width+12 ? [0,width/2-8,8-width/2] : [0])
      for(const sign of [-1,1]) for(const extra of [0,9]) {
        const x=px+shift+(dy?sign*(width/2+5+extra):0),y=py+(dx?sign*(12+extra):0);
        const rect={x:x-width/2,y:y-8,width,height:16};
        const collision=blocked.some(r=>overlaps(rect,r))||used.some(r=>overlaps(rect,r));
        const onLine=segments.some(r=>overlaps(rect,r));
        const cost=(collision?1e6:0)+(onLine?2000:0)+extra*8+Math.abs(shift)*2+Math.hypot(px-route.x,py-route.y)+
          (dy?width/2:0)+Math.max(0,width-size)*.5;
        if(!best||cost<best.cost) best={text,x,y,rect,cost,collision,onLine,
          offset:{x:Math.round(x-route.x),y:Math.round(y-route.y)}};
      }
    }
    used.push(best.rect);
    labels.set(id,best);
  }
  return labels;
}

function drawPreview(svg,boxes,links,paths,nested,findElement,labels,mini=false) {
  function add(tag,attrs,text) {
    const child=document.createElementNS(svg.namespaceURI,tag);
    for (const [key,value] of Object.entries(attrs)) child.setAttribute(key,value);
    if(text) child.textContent=text;
    svg.append(child);
    return child;
  }
  const sorted=[...boxes].sort(([,a],[,b])=>b.width*b.height-a.width*a.height);
  const left=Math.min(...sorted.map(([,b])=>b.x))-24, top=Math.min(...sorted.map(([,b])=>b.y))-24;
  const right=Math.max(...sorted.map(([,b])=>b.x+b.width))+24,bottom=Math.max(...sorted.map(([,b])=>b.y+b.height))+24;
  const extents=[...paths.values()].flat().map(p=>({...p,width:0,height:0})).concat([...labels.values()].map(l=>l.rect));
  const x=Math.min(left,...extents.map(r=>r.x-12)),y=Math.min(top,...extents.map(r=>r.y-12));
  svg.setAttribute('viewBox',[x,y,Math.max(right,...extents.map(r=>r.x+r.width+12))-x,Math.max(bottom,...extents.map(r=>r.y+r.height+12))-y].join(' '));
  for(const [id,r] of sorted) {
    const {x,y,width,height,nestedFrame}=r;
    add('rect',{x,y,width,height,rx:4,fill:nestedFrame?'#e6eef8':'white',stroke:nestedFrame?'#7794b9':'#526681'});
    if(mini) continue;
    const label=findElement(id)?.name || id;
    const max=Math.max(2,Math.floor((width-14)/14));
    const t=add('text',{x:x+width/2,y:y+20,'font-size':14,'text-anchor':'middle',fill:'#203652'},
      label.length>max?label.slice(0,max-1)+'…':label);
    const title=document.createElementNS(svg.namespaceURI,'title');
    title.textContent=label;
    t.append(title);
  }
  for(const [id,a,b] of links) {
    if(nested.has(id)||!boxes.has(a)||!boxes.has(b)) continue;
    const path=paths.get(id);
    const points=path ? path.map(p=>[p.x,p.y]) : [center(boxes.get(a)),center(boxes.get(b))];
    add('polyline',{points:points.join(' '),fill:'none',stroke:path?'#2365a7':'#899bad',
      'stroke-width':1.6,'stroke-dasharray':path?'none':'5 4'});
    if(path) {
      const [x,y]=points.at(-1);
      add('circle',{cx:x,cy:y,r:3,fill:'#2365a7'});
    }
  }
  if(!mini) for(const {rect,x,y,text,collision,onLine} of labels.values()) {
    add('rect',{...rect,rx:3,fill:collision||onLine?'#fff1cd':'white'});
    add('text',{x,y:y+3.5,'font-size':10,'text-anchor':'middle',fill:'#304c69',class:'route-label'},text);
  }
}

// Load the bundled engine only when a full diagram needs competing layouts.
// ELK sees opaque node IDs, bounds and dependencies. The QEA stays local.
let engine;
function localEngine() {
  if(!engine) engine=new Promise((resolve,reject)=>{
    const script=document.createElement('script');
    script.src='/vendor/elk.bundled.js';
    script.onload=()=>{try { resolve(new window.ELK()); } catch(e) { reject(e); }};
    script.onerror=()=>reject(Error('无法加载本地 ELK'));
    document.head.append(script);
  });
  return engine;
}

export async function elkPositions(elk,base,pairs,edges,direction,gap,placement='BRANDES_KOEPF') {
  const parent=new Map(pairs.map(([w,p])=>[p,w]));
  const root=id=>{
    while(parent.has(id)) id=parent.get(id);
    return id;
  };
  const children=[...base].filter(([id])=>!parent.has(id)).map(([id,r])=>({id,width:r.width,height:r.height}));
  const graph={
    id:'root',children,
    layoutOptions:{'elk.algorithm':'layered','elk.direction':direction,
      'elk.layered.nodePlacement.strategy':placement,
      'elk.spacing.nodeNode':String(gap*2+10),'elk.layered.spacing.nodeNodeBetweenLayers':String(gap*2+20)},
    edges:edges.map(([a,b],i)=>({id:'e'+i,sources:[root(a)],targets:[root(b)]}))
      .filter(e=>e.sources[0]!==e.targets[0])
  };
  const result=await elk.layout(graph);
  const origins=new Map(result.children.map(r=>[r.id,r]));
  const boxes=new Map();
  for(const [id,r] of base) {
    const group=root(id),old=base.get(group),next=origins.get(group);
    if(!next||!Number.isFinite(next.x+next.y)) throw Error('布局缺少坐标');
    boxes.set(id,{...r,x:r.x+Math.round(next.x)-old.x+28,y:r.y+Math.round(next.y)-old.y+28});
  }
  return boxes;
}

export function openNested({state,connectors,findElement,findRelationship,diagramLocator,runCommand,fitCanvas}) {
  const diagram=state.currentDiagram;
  if(!diagram || state.busy) return;
  const get=id=>document.getElementById('nested-'+id);
  const dialog=get('dialog'), svg=get('preview'), status=get('status'), apply=get('apply');
  const selected=state.multiSelection.filter(s=>s.kind==='element').map(s=>s.eaGuid);
  if(!selected.length && state.selection?.kind==='element') selected.push(state.selection.eaGuid);
  const original=new Map([...state.diagramRects].map(([id,r])=>[id,{
    x:r.left,y:-r.top,width:r.right-r.left,height:r.top-r.bottom
  }]));
  const pairs=[], links=[], composition=new Map();
  for(const link of diagram.geometry.links) {
    if(link.unplaced) continue;
    if(link.composition) {
      const {whole,part}=link.composition;
      pairs.push([whole,part]);
      composition.set(link.ea_guid,[whole,part]);
    }
    const rel=findRelationship(link.ea_guid);
    if(!link.hidden && rel) links.push([link.ea_guid,rel.source_id,rel.target_id]);
  }
  const stored=new Map(diagram.geometry.elements.map(e=>[e.ea_guid,e]));
  const diagramGuid=diagramLocator(diagram);
  const names=new Map(links.map(([id])=>{const r=findRelationship(id);return [id,r.name||r.type];}));
  const ctx=document.createElement('canvas').getContext('2d');
  ctx.font='10px Arial, sans-serif';
  const options=get('options');
  let command;
  async function preview() {
    const token=Symbol();
    dialog.previewToken=token;
    status.textContent='正在比较布局与布线路径…';
    svg.replaceChildren();
    options.replaceChildren();
    command=null;
    apply.disabled=true;
    try {
      const scope=get('scope').value;
      const edges=links.filter(([id])=>!composition.has(id)).map(([,a,b])=>[a,b]);
      const candidate=(outerColumns,mode=null,positions=null)=>{
        const boxes=positions || nestedGrid(original,pairs,edges,{
          selected,scope,outerColumns,mode,gap:Number(get('gap').value),columns:Number(get('cols').value),keep:get('keep').checked
        });
        const active=new Set(),nested=new Set(),paths=new Map();
        const forward=[],inverse=[];
        for(const [guid,r] of boxes) {
          if(r===original.get(guid)) continue;
          active.add(guid);
          const geometry={left:r.x,top:-r.y,right:r.x+r.width,bottom:-r.y-r.height};
          const previous=state.diagramRects.get(guid);
          const unplaced=!stored.get(guid).placed;
          if(!unplaced && Object.keys(geometry).every(k=>geometry[k]===previous[k])) continue;
          const base={type:'setElementGeometry',diagramGuid,guid,route:false};
          forward.push({...base,geometry});
          inverse.push(unplaced ? {...base,restoreUnplaced:true,geometry:stored.get(guid).rawGeometry} :
            {...base,geometry:previous});
        }
        for(const [id,[w,p]] of composition) {
          const a=boxes.get(w),b=boxes.get(p);
          if(a&&b&&a.x<=b.x&&a.y<=b.y&&a.x+a.width>=b.x+b.width&&a.y+a.height>=b.y+b.height) {
            boxes.set(w,{...a,nestedFrame:true});
            nested.add(id);
          }
        }
        if(get('route').checked) {
          const plan=connectors.batchRoute(12,{boxes,active,nested,paths});
          forward.push(...plan.forward);
          inverse.push(...plan.inverse);
        }
        const labels=placeLabels(paths,names,[...boxes.values()],t=>ctx.measureText(t).width);
        for(const m of forward) if(m.type==='setRelationshipGeometry' && labels.has(m.guid)) {
          const l=labels.get(m.guid);
          m.geometry=connectors.labelGeometry(m.geometry,l.offset,l.rect);
        }
        return {active,nested,paths,boxes,forward,inverse,labels};
      };
      const smart=scope==='all'&&!Number(get('cols').value)&&!get('keep').checked;
      const plans=[],seen=new Set();
      function offer(name,plan) {
        const {boxes,paths,nested,labels}=plan;
        const rects=[...boxes.values()];
        const key=rects.map(r=>r.x+','+r.y).join(';');
        if(seen.has(key)) return;
        seen.add(key);
        const width=Math.max(...rects.map(r=>r.x+r.width))-Math.min(...rects.map(r=>r.x));
        const height=Math.max(...rects.map(r=>r.y+r.height))-Math.min(...rects.map(r=>r.y));
        const metrics={crossings:0};
        const collisions=[...labels.values()].filter(l=>l.collision).length;
        const score=routeScore([...paths.values()],links.length-nested.size,metrics)+
          collisions*3500+[...labels.values()].filter(l=>l.onLine).length*2500+
          (width+height)*.6+Math.abs(width-height*1.5)*5;
        plans.push({...plan,name,score,collisions:[...labels.values()].filter(l=>l.collision||l.onLine).length,...metrics});
      }
      offer('嵌套网格',candidate(0));
      const compare=smart && original.size<=100 && links.length<=150;
      if(compare) {
        for(const [mode,name] of [['down','纵向分层'],['right','横向分层'],['cluster','关联聚类'],['center','核心居中']])
          offer(name,candidate(0,mode));
        const roots=original.size-new Set(pairs.map(([,part])=>part)).size;
        if(roots>2 && original.size<=48 && links.length<=60) {
          const n=Math.round(Math.sqrt(roots));
          for(const count of [n-1,n,n+1,n+2]) offer(count+' 列网格',candidate(count));
        }
      }
      let warning=smart&&!compare?' · 大图使用单一网格方案':'';
      if(compare && edges.length) {
        try {
          const elk=await localEngine();
          const variants=[
            ['DOWN','LINEAR_SEGMENTS','纵向 · 直线优先'],
            ['RIGHT','LINEAR_SEGMENTS','横向 · 直线优先'],
            ['DOWN','NETWORK_SIMPLEX','纵向 · 紧凑分层'],
            ['DOWN','LINEAR_SEGMENTS','纵向 · 标签留白',1.5],
            ['DOWN','BRANDES_KOEPF','纵向 · 均衡分层'],
            ['RIGHT','BRANDES_KOEPF','横向 · 均衡分层']
          ];
          for(const [direction,placement,name,space=1] of variants) {
            if(dialog.previewToken!==token||!dialog.open) return;
            const positions=await elkPositions(elk,plans[0].boxes,pairs,edges,direction,Number(get('gap').value)*space,placement);
            if(dialog.previewToken!==token||!dialog.open) return;
            offer(name,candidate(0,null,positions));
          }
        } catch {
          if(dialog.previewToken!==token||!dialog.open) return;
          warning=' · 部分 ELK 方案不可用';
        }
      }
      plans.sort((a,b)=>a.score-b.score);
      const draw=(target,p,mini)=>drawPreview(target,p.boxes,links,p.paths,p.nested,findElement,p.labels,mini);
      function choose(plan,index) {
        const {active,nested,paths,forward,inverse}=plan;
        [...options.children].forEach((b,i)=>b.setAttribute('aria-pressed',String(i===index)));
        svg.replaceChildren();
        draw(svg,plan,false);
        const unchanged=links.filter(([id])=>!nested.has(id)&&!paths.has(id)).length;
        status.textContent=active.size+' 个元素 · '+nested.size+' 条嵌套组合 · '+paths.size+' 条重新布线'+
          (unchanged?' · 虚线示意 '+unchanged+' 条保留原路径的关系':'')+
          (plan.collisions?' · '+plan.collisions+' 个标签需微调':'')+(forward.length?'':' · 布局未改变')+warning;
        command={label:'语义嵌套布局 · '+plan.name,forward,inverse};
        apply.disabled=!forward.length;
      }
      if(plans.length>1) plans.slice(0,3).forEach((p,i)=>{
        const button=document.createElement('button');
        button.type='button';
        const thumb=document.createElementNS(svg.namespaceURI,'svg');
        thumb.setAttribute('aria-hidden','true');
        draw(thumb,p,true);
        const caption=document.createElement('span'),stats=document.createElement('small');
        caption.textContent=(i===0?'推荐 · ':'')+p.name;
        stats.textContent=get('route').checked ? p.crossings+' 处交叉 · '+p.collisions+' 个标签冲突' : '保留原布线';
        caption.append(stats);
        button.append(thumb,caption);
        button.onclick=()=>choose(p,i);
        options.append(button);
      });
      choose(plans[0],0);
    } catch(error) { status.textContent=error.message; }
  }
  get('scope').value='all';
  dialog.onchange=preview;
  get('cancel').onclick=()=>dialog.close();
  apply.onclick=()=>{
    if(!command||state.busy||diagram!==state.currentDiagram) return;
    dialog.close();
    state.needFit=true;
    runCommand(command).then(result=>{ if(result && state.currentDiagram && diagramLocator(state.currentDiagram)===diagramGuid) fitCanvas(); });
  };
  dialog.showModal();
  preview();
}
