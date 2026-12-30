// Decorate only the visible SVG stroke. MaxGraph's geometry, hit paths, labels
// and arrowheads remain native, including when zoom or routing causes redraws.
function ink(shape, scale, {amplitude,step}, seed) {
  const length=shape.getTotalLength();
  if (length<12*scale) return;
  // Preserve the exact turns of a polyline, including its short terminal segments.
  const raw=shape.getAttribute('d');
  const polyline=raw && /^M[\d. ,+-]+(?:L[\d. ,+-]+)+$/.test(raw);
  const points=polyline ? raw.split(/[ML]/).slice(1).map(pair=>{
    const [x,y]=pair.trim().split(/[ ,]+/).map(Number);
    return {x,y};
  }) : null;
  const start=shape.getPointAtLength(0);
  let d='M'+start.x+' '+start.y;
  function segment(size,pointAt) {
    const count=Math.min(450,Math.max(1,Math.ceil(size/(step*scale))));
    let previous=pointAt(0), p=pointAt(1/count);
    for (let i=1;i<count;i++) {
      const next=pointAt((i+1)/count);
      const dx=next.x-previous.x,dy=next.y-previous.y;
      const offset=amplitude*scale*(.64*Math.sin(seed+i*1.71)+.36*Math.sin(i*4.13-seed));
      const ratio=offset/(Math.hypot(dx,dy)||1);
      const x=p.x-dy*ratio,y=p.y+dx*ratio;
      d+=' Q'+x+' '+y+' '+((x+next.x)/2)+' '+((y+next.y)/2);
      previous=p;
      p=next;
    }
    d+=' L'+p.x+' '+p.y;
  }
  if (points) {
    for (let i=1;i<points.length;i++) {
      const a=points[i-1],b=points[i];
      segment(Math.hypot(b.x-a.x,b.y-a.y),t=>({x:a.x+t*(b.x-a.x),y:a.y+t*(b.y-a.y)}));
    }
  } else segment(length,t=>shape.getPointAtLength(t*length));
  const path=document.createElementNS(shape.namespaceURI,'path');
  for (const name of ['stroke','stroke-width','stroke-dasharray','transform','opacity']) {
    if (shape.hasAttribute(name)) path.setAttribute(name,shape.getAttribute(name));
  }
  path.setAttribute('d',d);
  path.setAttribute('data-sketch','');
  path.setAttribute('fill',shape.getAttribute('fill') || 'none');
  shape.setAttribute('fill-opacity','0');
  path.setAttribute('stroke-linecap','round');
  path.setAttribute('stroke-linejoin','round');
  path.setAttribute('pointer-events','none');
  shape.setAttribute('stroke-opacity','0');
  shape.after(path);
}

export function installSketch(graph,options) {
  if (!options) return;
  const renderer=graph.cellRenderer, redraw=renderer.redraw.bind(renderer);
  renderer.redraw=(state,...args)=>{
    const result=redraw(state,...args);
    const group=state.shape?.node;
    if (!group || group.querySelector('[data-sketch]')) return result;
    const stroke=group.querySelector('rect[stroke],path[stroke]:not([visibility="hidden"])');
    if (stroke && stroke.getTotalLength) {
      const id=state.cell.getId() || '';
      let seed=0;
      for (const c of id) seed=(seed*31+c.charCodeAt(0))%997;
      ink(stroke,state.view.scale,options,seed);
    }
    return result;
  };
}
