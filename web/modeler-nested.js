// Coordinates in this module are screen pixels. Only the command boundary uses EA's inverted Y.
const snap = n => Math.ceil(n/10)*10;
const overlaps = (a,b) => a.x < b.x+b.width && b.x < a.x+a.width && a.y < b.y+b.height && b.y < a.y+a.height;
const center = r => [r.x+r.width/2,r.y+r.height/2];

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
  if(optimize&&!keep) improve(grid);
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
export function routeScore(paths,total) {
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
        } else if(pos>s.lo&&pos<s.hi&&s.pos>lo&&s.pos<hi) score+=500;
      }
      segments.push({vertical,pos,lo,hi});
    }
  }
  return score;
}

function drawPreview(svg,boxes,links,paths,nested,findElement) {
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
  svg.setAttribute('viewBox',[left,top,right-left,bottom-top].join(' '));
  for(const [id,r] of sorted) {
    const {x,y,width,height,nestedFrame}=r;
    add('rect',{x,y,width,height,rx:4,fill:nestedFrame?'#e6eef8':'white',stroke:nestedFrame?'#7794b9':'#526681'});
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
  let command;
  function preview() {
    svg.replaceChildren();
    command=null;
    apply.disabled=true;
    try {
      const scope=get('scope').value;
      const candidate=outerColumns=>{
        const boxes=nestedGrid(original,pairs,links.filter(([id])=>!composition.has(id)).map(([,a,b])=>[a,b]),{
          selected,scope,outerColumns,gap:Number(get('gap').value),columns:Number(get('cols').value),keep:get('keep').checked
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
        return {active,nested,paths,boxes,forward,inverse};
      };
      let best=candidate(0);
      // Bound interactive work on large drawings. Manual columns always win.
      const roots=original.size-new Set(pairs.map(([,part])=>part)).size;
      if(scope==='all' && !Number(get('cols').value) && !get('keep').checked && get('route').checked &&
          roots>2 && original.size<=48 && links.length<=60 && best.paths.size) {
        const score=plan=>{
          const rects=[...plan.boxes.values()];
          const width=Math.max(...rects.map(r=>r.x+r.width)),height=Math.max(...rects.map(r=>r.y+r.height));
          return routeScore([...plan.paths.values()],links.length-plan.nested.size)+
            (width+height)*0.6+Math.abs(width-height*1.5)*5;
        };
        let minimum=score(best);
        const n=Math.round(Math.sqrt(roots));
        for(const count of [n-1,n,n+1,n+2]) {
          const other=candidate(count),value=score(other);
          if(value<minimum) { best=other; minimum=value; }
        }
      }
      const {active,nested,paths,boxes,forward,inverse}=best;
      drawPreview(svg,boxes,links,paths,nested,findElement);
      const unchanged=links.filter(([id])=>!nested.has(id)&&!paths.has(id)).length;
      status.textContent=active.size+' 个元素 · '+nested.size+' 条嵌套组合 · '+paths.size+' 条重新布线'+
        (unchanged?' · 虚线示意 '+unchanged+' 条保留原路径的关系':'')+(forward.length?'':' · 布局未改变');
      command={label:'语义嵌套布局',forward,inverse};
      apply.disabled=!forward.length;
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
