const builtins = [
  ['元素','t_object','Object_Type','Stereotype, Status, Author'],
  ['关系','t_connector','Connector_Type','Stereotype, Start_Object_ID, End_Object_ID'],
  ['图','t_diagram',"'Diagram'",'Diagram_Type, Author'],
  ['包','t_package',"'Package'",'Parent_ID']
].map(([name,table,type,fields]) => ({
  name, sql: `SELECT ea_guid AS CLASSGUID, ${type} AS CLASSTYPE,
       Name, ${fields}
FROM ${table}
WHERE COALESCE(Name, '') LIKE '%<Search Term>%'
ORDER BY Name`
}));

export function installSearch({api,renderSheets,navigate,selectRow}) {
  const get = id => document.getElementById('sql-' + id);
  const panel = get('search'), group = get('group'), template = get('template');
  const term = get('term'), code = get('code'), name = get('name'), grid = get('grid');
  const key = 'modeler.sql.templates.v1';
  let opened = false, saved = [], original, version = 0;
  function status(text, error=false) {
    get('status').textContent = text;
    get('status').classList.toggle('error',error);
  }
  let selectedGuid;
  function clear() {
    selectedGuid = null;
    version++;
    grid.replaceChildren();
    status('Ctrl+Enter 执行查询 · 模板保存在本机浏览器');
  }
  code.oninput = term.oninput = clear;
  function load(index) {
    const list = group.value === 'user' ? saved : builtins;
    template.replaceChildren(...list.map((item,i)=>new Option(item.name,String(i))));
    template.selectedIndex = index;
    original = list[index];
    name.value = original?.name || '';
    code.value = original?.sql || '';
    get('delete').disabled = !original || group.value !== 'user';
    clear();
  }
  function dirty() {
    return code.value !== (original?.sql || '') || name.value !== (original?.name || '');
  }
  function discard() { return !dirty() || confirm('放弃未保存的 SQL 修改？'); }
  let currentGroup = 'built';
  function select(category,index) {
    currentGroup = group.value = category;
    load(index);
  }
  group.onchange = () => {
    if (discard()) select(group.value,0);
    else group.value = currentGroup;
  };
  template.onchange = () => {
    if (discard()) load(template.selectedIndex);
    else template.selectedIndex = (group.value==='user' ? saved : builtins).indexOf(original);
  };
  function editor(show) {
    get('editor').hidden = !show;
    get('edit').setAttribute('aria-expanded',String(show));
  }
  get('edit').onclick = () => editor(get('editor').hidden);
  get('new').onclick = () => {
    if (!discard()) return;
    select('user',-1);
    editor(true);
    name.focus();
  };
  get('copy').onclick = () => {
    const copy = [name.value,code.value];
    select('user',-1);
    name.value = copy[0] + ' 副本';
    code.value = copy[1];
    editor(true);
    name.select();
  };
  function persist(list,index) {
    try {
      if ((localStorage.getItem(key) || '[]') !== JSON.stringify(saved)) {
        return status('另一窗口已修改模板。请先复制当前 SQL，刷新后再保存。',true);
      }
      localStorage.setItem(key,JSON.stringify(list));
    }
    catch { return status('无法保存，请检查浏览器存储空间',true); }
    saved = list;
    select('user',index);
    status(index < 0 ? '已删除模板' : '已保存到我的搜索');
  }
  get('save').onclick = () => {
    const item = { name:name.value.trim(), sql:code.value };
    if (!item.name || !item.sql.trim()) return status('请输入搜索名称和 SQL',true);
    const list = saved.slice();
    const index = group.value === 'user' && original ? saved.indexOf(original) : list.length;
    if (list.some((v,i)=>i!==index && v.name===item.name)) return status('名称已存在，请换一个名称',true);
    list[index] = item;
    persist(list,index);
  };
  get('delete').onclick = () => {
    if (!original || group.value !== 'user' || !confirm('删除模板“'+original.name+'”？')) return;
    persist(saved.filter(v=>v!==original),-1);
  };
  function results({columns,rows,truncated,objectIndex,objectGuids}) {
    const classGuid = columns.findIndex(c=>/^CLASSGUID$/i.test(c));
    const guid = classGuid >= 0 ? classGuid : columns.findIndex(c=>/^ea_guid$/i.test(c));
    const identifiable = guid>=0 || objectIndex>=0;
    const rowGuid = row => guid>=0 ? row[guid] : objectGuids?.[row[objectIndex]];
    let selectedRow;
    const visible = columns.map((_,i)=>i).filter(i=>guid<0 || !/^CLASS(GUID|TYPE)$/i.test(columns[i]));
    if (!visible.length) visible.push(guid);
    const head = grid.createTHead().insertRow(), body = grid.createTBody();
    function draw() {
      body.replaceChildren();
      for (const row of rows) {
        const tr = body.insertRow();
        for (const i of visible) {
          const cell = tr.insertCell();
          cell.textContent = row[i] ?? 'NULL';
          if (row[i]===null) cell.className = 'null';
          if (cell.textContent.length>45) cell.title = cell.textContent;
        }
        if (row === selectedRow) tr.setAttribute('aria-selected','true');
        tr.onclick = () => {
          selectedRow = row;
          selectedGuid = selectRow(rowGuid(row));
          body.querySelector('[aria-selected=true]')?.removeAttribute('aria-selected');
          tr.setAttribute('aria-selected','true');
        };
        if (identifiable) tr.ondblclick = () => {
          if (!navigate(rowGuid(row))) status('当前模型中没有可定位的对象',true);
        };
      }
    }
    const compare = new Intl.Collator('zh',{numeric:true});
    for (const i of visible) {
      const th = document.createElement('th');
      th.textContent = columns[i];
      th.onclick = () => {
        const asc = th.getAttribute('aria-sort')!=='ascending';
        for (const h of head.cells) h.removeAttribute('aria-sort');
        th.setAttribute('aria-sort',asc?'ascending':'descending');
        rows.sort((a,b)=>compare.compare(a[i]??'',b[i]??'')*(asc?1:-1));
        draw();
      };
      head.append(th);
    }
    draw();
    status((truncated?'仅显示前 ':'')+rows.length+' 条结果'+(truncated?' · 达到显示上限，请缩小范围':'')+(identifiable?' · 双击定位 · Ctrl+U 所在图 · Alt+G 浏览器':''));
  }
  async function run() {
    if (get('run').disabled) return;
    clear();
    const id = version;
    get('run').disabled = true;
    status('正在查询…');
    try {
      const data = await api('/api/modeler/search',{method:'POST',
        headers:{'Content-Type':'application/json','X-Modeler-Open':'1'},
        body:JSON.stringify({sql:code.value,term:term.value})});
      if (version===id) results(data);
    } catch (e) { if (version===id) status('查询失败 · '+e.message,true); }
    finally { get('run').disabled = false; }
  }
  get('run').onclick = run;
  panel.onkeydown = e => {
    if (e.key==='Enter' && (e.ctrlKey || e.target===term)) { e.preventDefault(); run(); }
    if (e.ctrlKey && e.key.toLowerCase()==='s') { e.preventDefault(); get('save').click(); }
  };
  function show(collapse = false) {
    if (collapse === true) editor(false);
    if (!dirty()) {
      try {
        const list = JSON.parse(localStorage.getItem(key) || '[]');
        if (Array.isArray(list) && JSON.stringify(list)!==JSON.stringify(saved)) {
          saved = list;
          if (group.value==='user') load(Math.max(0,saved.findIndex(t=>t.name===original?.name)));
        }
      } catch { /* keep this window's templates */ }
    }
    opened = true;
    panel.hidden = false;
    renderSheets();
    if (selectedGuid) selectRow(selectedGuid);
    term.focus();
    term.select();
  }
  function tab(strip) {
    if (!opened) return;
    const sheet = document.createElement('div');
    sheet.className = 'sheet';
    sheet.innerHTML = '<button class="sheet-tab" role="tab">在项目中搜索</button><button class="close-sheet" aria-label="关闭搜索">×</button>';
    sheet.firstChild.onclick = show;
    sheet.firstChild.setAttribute('aria-selected',String(!panel.hidden));
    sheet.lastChild.onclick = () => {
      if (!discard()) return;
      if (dirty()) load(template.selectedIndex);
      opened = false;
      panel.hidden = true;
      renderSheets();
    };
    strip.append(sheet);
    if (!panel.hidden) {
      strip.querySelector('.active')?.classList.remove('active');
      strip.querySelector('[data-diagram][aria-selected=true]')?.setAttribute('aria-selected','false');
      sheet.classList.add('active');
      sheet.scrollIntoView({block:'nearest',inline:'nearest'});
    }
  }
  try { saved = JSON.parse(localStorage.getItem(key) || '[]'); }
  catch { saved = []; }
  select('built',0);
  return {show,tab,selectedGuid:()=>selectedGuid};
}
