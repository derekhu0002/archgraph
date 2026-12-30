'use strict';

// Registry order resolves overlapping native flags (whiteboard also looks hand drawn).
// Add a preset here: flag is a StyleEx key, vertex/edge are MaxGraph overrides.
// Unspecified properties inherit the occurrence's own appearance.
const pen = {fontFamily:'"Comic Sans MS", KaiTi, STKaiti, cursive',strokeWidth:1.7};
const styles = [
  {id:'normal', label:'普通'},
  {id:'whiteboard', label:'白板', flag:'Whiteboard', paper:'#ffffff', grid:false,
    sketch:{amplitude:1.7,step:13}, vertex:{...pen,fillColor:'#ffffff',strokeColor:'#183961',fontColor:'#15375a'},
    edge:{...pen,strokeColor:'#214b78',fontColor:'#15375a'}},
  {id:'handdrawn', label:'手写', flag:'HandDraw', paper:'#fffdf6',
    sketch:{amplitude:1.5,step:11}, vertex:pen, edge:pen},
];
function drawingStyle(raw) {
  const active = new Set(String(raw||'').split(';').filter(t=>/=1$/.test(t)).map(t=>t.slice(0,-2).toLowerCase()));
  return styles.find(s=>s.flag && active.has(s.flag.toLowerCase()))?.id || 'normal';
}
function withDrawingStyle(raw,id) {
  const style=styles.find(s=>s.id===id);
  if (!style) throw new Error('Unknown drawing style');
  const keys=new Set(styles.filter(s=>s.flag).map(s=>s.flag.toLowerCase()));
  const base=String(raw||'').split(';').filter(t=>!keys.has(t.split('=')[0].toLowerCase())).join(';');
  if (!style.flag) return base;
  return base+(base && !base.endsWith(';')?';':'')+style.flag+'=1;';
}
module.exports={styles,drawingStyle,withDrawingStyle};
