// Loaded before first paint. A new skin is a named set of design tokens.
// Omitted tokens inherit the light shell; classic uses the original CSS verbatim.
(() => {
  const skins = [
    {id:'classic', label:'经典蓝'},
    {id:'codex', label:'Codex 浅色', tokens:{
      bg:'#f7f7f8', panel:'#ffffff', 'panel-dark':'#f2f2f3', line:'#e4e4e7',
      text:'#202123', muted:'#68696f', accent:'#2463b6', hover:'#ededee', selected:'#e5e5e7',
      'ui-font':'Inter, "Segoe UI Variable Text", "Segoe UI", "Microsoft YaHei UI", system-ui, sans-serif',
      radius:'7px', shadow:'0 6px 22px #17171714, 0 2px 5px #17171709'
    }},
  ];
  const defaultSkin=skins.find(s=>s.id==='codex');
  const key='archgraph.modeler.skin';
  const root=document.documentElement;
  const tokens=new Set(skins.flatMap(s=>Object.keys(s.tokens || {})));
  const buttons=new Map();
  function apply(id) {
    const skin=skins.find(s=>s.id===id) || defaultSkin;
    for (const token of tokens) {
      const value=skin.tokens?.[token];
      if (value==null) root.style.removeProperty('--'+token);
      else root.style.setProperty('--'+token,value);
    }
    root.dataset.skin=skin.id;
    root.toggleAttribute('data-themed',Boolean(skin.tokens));
    for (const [name,button] of buttons) button.setAttribute('aria-checked',String(name===skin.id));
  }
  let saved;
  try { saved=localStorage.getItem(key); } catch { /* session only */ }
  apply(saved);
  window.bindModelerSkins = (heading,closeMenus,onChange) => {
    const list=document.createDocumentFragment();
    for (const skin of skins) {
      const item=document.createElement('li');
      const button=document.createElement('button');
      button.type='button';
      button.dataset.skinId=skin.id;
      button.setAttribute('role','menuitemradio');
      button.setAttribute('aria-checked',String(root.dataset.skin===skin.id));
      button.textContent=skin.label;
      button.onclick=()=>{
        closeMenus();
        apply(skin.id);
        try { localStorage.setItem(key,skin.id); } catch { /* session only */ }
        onChange();
      };
      buttons.set(skin.id,button);
      item.append(button);
      list.append(item);
    }
    heading.after(list);
    window.addEventListener('storage',event=>{
      if (event.key!==key && event.key!==null) return;
      apply(event.newValue);
      onChange();
    });
  };
})();
