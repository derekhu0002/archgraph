const sources = { modeler:'ArchGraph Studio', ea:'原生 EA', agent:'Agent', sync:'架构同步', external:'外部修改', restore:'恢复' };
const kinds = { element:'元素', relationship:'关系', package:'包', diagram:'图', attribute:'属性', test:'测试', member:'图中元素', link:'图中关系', tag:'标签' };
const categories = { semantic:'语义', structure:'结构', layout:'布局', style:'样式' };
const operations = { add:'新增', update:'修改', remove:'删除' };
const verdicts = { pending:'待评审', accepted:'通过', changes_requested:'需要修改' };
const pageSize = 80;
const get = id => document.getElementById('audit-' + id);
const node = (tag, value, cls) => {
  const element = document.createElement(tag);
  element.textContent = value;
  if (cls) element.className = cls;
  return element;
};
const join = (...values) => values.filter(Boolean).join(' · ');
const source = event => join(sources[event.source] || event.source, event.actor);
const name = change => change.name || change.guid || change.ownerGuid || '未命名';
const describe = c => join(operations[c.op] || c.op, kinds[c.kind] || c.kind, name(c));
const date = time => new Date(time).toLocaleString('zh-CN',{hour12:false});
const involves = (change,guid) => guid && [change.guid,change.ownerGuid,change.diagramGuid].includes(guid);
const printable = value => value === undefined ? '—' : value === null ? 'NULL' :
  typeof value === 'object' ? JSON.stringify(value) : String(value) || '（空）';

// The journal is newest first, independent of the table sort. Only fold
// continuous edits. A gap can represent another author's excluded work.
export function netChanges(events) {
  const groups = new Map(), result = [];
  for (const event of [...events].reverse()) for (const c of event.changes) {
    const key = JSON.stringify([c.kind,c.guid,c.ownerGuid,c.diagramGuid]);
    if (c.op!=='update' || !c.guid || !c.before || !c.after) {
      groups.delete(key);
      result.push(c);
      continue;
    }
    if (!groups.has(key)) groups.set(key,new Map());
    const parts = groups.get(key);
    let part = parts.get(c.category);
    const fields = new Set([...Object.keys(c.before),...Object.keys(c.after)]);
    if (!part || [...fields].some(k=>Object.hasOwn(part.after,k) && part.after[k]!==c.before[k])) {
      part = {...c,before:Object.create(null),after:Object.create(null)};
      result.push(part);
      parts.set(c.category,part);
    }
    part.name = c.name;
    for (const k of fields) {
      if (!Object.hasOwn(part.before,k)) part.before[k] = c.before[k];
      part.after[k] = c.after[k];
    }
  }
  return result.filter(c=>{
    if (c.op!=='update' || !c.guid || !c.before || !c.after) return true;
    for (const k of Object.keys(c.before)) if (c.before[k]===c.after[k]) {
      delete c.before[k];
      delete c.after[k];
    }
    return Object.keys(c.before).length;
  });
}

function diff(change) {
  const section = node('section','','audit-change');
  const { before, after } = change;
  section.append(node('header',join(describe(change),categories[change.category],change.guid)));
  const fields = new Set([...Object.keys(before || {}),...Object.keys(after || {})]);
  if (!fields.size) return section;
  const table = document.createElement('table');
  const header = table.createTHead().insertRow();
  for (const text of ['字段','修改前','修改后']) header.append(node('th',text));
  const body = table.createTBody();
  for (const field of fields) {
    const row = body.insertRow();
    for (const text of [field,printable(before?.[field]),printable(after?.[field])]) row.insertCell().textContent = text;
  }
  section.append(table);
  return section;
}

export function installAudit({api,syncModel,renderSheets,model,select,navigate,chooseDiagram,restore,onOpen}) {
  const page = get('page'), rows = get('rows'), detail = get('detail');
  const history = document.getElementById('history-pane');
  const historyList = document.getElementById('history-list');
  const owner = document.getElementById('history-owner');
  const checked = new Set();
  let events = [], sets = [], filtered = [], visible = [];
  let opened = false, loaded = false, ownerGuid, current, change, selectedGuid, offset = 0;
  let requestId = 0, refreshTimer;
  const activeSet = () => sets.find(set=>set.id===get('sets').value);
  const inSet = set => { const ids = new Set(set.eventIds); return events.filter(event=>ids.has(event.id)); };
  const targets = () => activeSet() ? inSet(activeSet()) : current ? [current] : [];
  const historyVisible = () => history.getClientRects().length && (!history.classList.contains('flyout') || history.classList.contains('peek'));
  const post = args => api('/api/modeler/audit',{
    method:'POST',headers:{'Content-Type':'application/json','X-Modeler-Open':'1'},body:JSON.stringify(args),
  });

  function notice(message, error=false) {
    get('notice').textContent = message;
    get('notice').classList.toggle('error',error);
  }
  function buttons() {
    const set = activeSet();
    get('visual').disabled = !current && !set;
    get('copy').disabled = get('visual').disabled || (!set && !!current?.pending);
    get('review').disabled = !set;
    get('preview').disabled = !set && (!current || current.pending);
    get('preview').textContent = set ? '预览恢复整组…' : '预览恢复此笔…';
    get('visual').textContent = set ? '整组图形对比' : '图形对比';
    get('create').disabled = !checked.size;
    get('create').textContent = checked.size ? '新建变更集 ('+checked.size+')' : '新建变更集';
    const available = filtered.filter(e=>!e.pending);
    get('select-results').disabled = !available.length || checked.size===available.length && available.every(e=>checked.has(e.id));
    get('select-results').textContent = '全选筛选结果 ('+available.length+')';
    get('clear').disabled = !checked.size;
    get('net').hidden = !set;
    const eligible = visible.filter(e=>!e.pending);
    const count = eligible.filter(e=>checked.has(e.id)).length;
    get('all').disabled = !eligible.length;
    get('all').checked = count>0 && count===eligible.length;
    get('all').indeterminate = count>0 && count<eligible.length;
  }
  function chooseChange(c, activate) {
    change = c;
    selectedGuid = activate && c ? select(c) : null;
    get('locate').disabled = !change;
    for (const item of detail.querySelectorAll('.audit-change')) item.classList.toggle('selected',item.change===change);
  }
  function locate() {
    if (!change || !navigate(change)) notice('当前模型中找不到该对象，可在下方查看历史快照。');
  }
  function inspect(event, focus, activate=false) {
    current = event;
    for (const row of rows.querySelectorAll('[data-event]')) row.setAttribute('aria-selected',String(row.dataset.event===event?.id));
    detail.replaceChildren();
    const summary = !event && activeSet();
    const changes = summary ? netChanges(targets()) : event?.changes || [];
    if (summary) {
      detail.append(node('div',join('整组最终差异',summary.eventIds.length+' 笔事务',changes.length ? changes.length+' 项' : '无净变化','点击上方记录查看原始操作'),'audit-meta audit-net'));
    }
    if (event) {
      detail.append(node('div',join(date(event.time),source(event),event.id,event.task,event.reason,
        event.pending && '待归档，归档后可加入变更集或恢复'),'audit-meta'));
    }
    for (const c of changes) {
      const item = diff(c);
      item.change = c;
      item.classList.add('clickable');
      item.onclick = () => chooseChange(c,true);
      item.ondblclick = locate;
      detail.append(item);
    }
    detail.scrollTop = 0;
    chooseChange(focus || changes[0],activate);
    buttons();
  }

  function render({id=current?.id,guid,activate=false,reveal=false}={}) {
    const set = activeSet();
    const info = get('set-info');
    info.hidden = !set;
    if (set) info.textContent = join(set.id,set.title,set.eventIds.length+' 笔',verdicts[set.status],set.reason,set.review);
    const query = get('query').value.toLowerCase().trim();
    const custom = get('period').value==='custom';
    get('range').hidden = !custom;
    const from = custom && get('from').value ? Date.parse(get('from').value) : -Infinity;
    const until = custom && get('to').value ? Date.parse(get('to').value)+60000 : Infinity;
    get('range-error').hidden = from<until;
    const days = Number(get('period').value) || 0;
    const since = new Date();
    since.setHours(0,0,0,0);
    since.setDate(since.getDate()-days+1);
    const op = get('op').value, category = get('category').value;
    const matched = new Map();
    filtered = (set ? inSet(set) : events).filter(event=>{
      if (get('source').value && get('source').value!==event.source) return false;
      if (custom && !(Date.parse(event.time)>=from && Date.parse(event.time)<until)) return false;
      if (days && new Date(event.time)<since) return false;
      const hit = !query || join(source(event),event.task,event.reason,event.id).toLowerCase().includes(query);
      const c = event.changes.find(item=>(!op || op===item.op) && (!category || category===item.category)
        && (hit || JSON.stringify(item).toLowerCase().includes(query)));
      if (!c) return false;
      matched.set(event.id,c);
      return true;
    });
    if (get('order').value==='asc') filtered.reverse();
    if (reveal) offset = Math.floor(Math.max(0,filtered.findIndex(e=>e.id===id))/pageSize)*pageSize;
    if (offset>=filtered.length) offset = 0;
    visible = filtered.slice(offset,offset+pageSize);
    rows.replaceChildren();
    for (const event of visible) {
      const row = rows.insertRow();
      row.dataset.event = event.id;
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.disabled = !!event.pending;
      box.title = box.disabled ? '请先归档外部变化' : '将本笔事务中的全部变更加入变更集';
      box.setAttribute('aria-label',box.title+' '+event.id);
      box.checked = checked.has(event.id);
      box.onchange = () => { if (box.checked) checked.add(event.id); else checked.delete(event.id); buttons(); };
      row.insertCell().append(box);
      const c = matched.get(event.id);
      for (const text of [date(event.time),source(event),join(operations[c.op] || c.op,kinds[c.kind] || c.kind),
        join(name(c),event.changes.length>1 && '共 '+event.changes.length+' 项'),
        join(event.pending && '待归档',event.task,event.reason)]) {
        const cell = row.insertCell();
        cell.textContent = cell.title = text || '—';
      }
      row.onclick = e => { if (e.target!==box) inspect(event,c,true); };
      row.ondblclick = e => { if (e.target!==box) locate(); };
    }
    if (!visible.length) {
      const cell = rows.insertRow().insertCell();
      cell.colSpan = 6;
      cell.textContent = events.length ? '没有符合条件的变更' : '暂无变更记录';
    }
    const event = visible.find(e=>e.id===id) || visible[0];
    if (set && !id && !guid && !query && !op && !category && !get("source").value && !get("period").value) inspect(null);
    else inspect(event,event?.changes.find(c=>involves(c,guid)) || matched.get(event?.id),activate);
    get('count').textContent = (visible.length ? (offset+1)+'–'+(offset+visible.length)+' / ' : '') + filtered.length+' 笔';
    get('back').disabled = !offset;
    get('next').disabled = offset+pageSize>=filtered.length;
    if (reveal) {
      rows.querySelector('[aria-selected=true]')?.scrollIntoView({block:'nearest'});
      detail.querySelector('.audit-change.selected')?.scrollIntoView({block:'nearest'});
    }
  }
  function resetFilters() {
    for (const key of ['query','op','category','source','period','from','to']) get(key).value = '';
    offset = 0;
  }
  for (const key of ['op','category','source','period','from','to','order','query']) get(key).oninput = () => { offset = 0; render(); };
  get('sets').onchange = () => { resetFilters(); render({id:null}); };
  get('back').onclick = () => { offset -= pageSize; render(); };
  get('next').onclick = () => { offset += pageSize; render(); };
  get('all').onchange = () => {
    for (const event of visible) if (!event.pending) {
      if (get('all').checked) checked.add(event.id); else checked.delete(event.id);
    }
    render();
  };
  get('select-results').onclick = () => {
    checked.clear();
    for (const event of filtered) if (!event.pending) checked.add(event.id);
    render();
  };
  get('clear').onclick = () => { checked.clear(); render(); };
  get('net').onclick = () => inspect(null);
  get('locate').onclick = locate;

  function renderHistory() {
    historyList.replaceChildren();
    if (!ownerGuid) return;
    for (const event of events) {
      const changes = event.changes.filter(c=>involves(c,ownerGuid));
      if (!changes.length) continue;
      const item = node('button',join(describe(changes[0]),changes.length>1 && '共 '+changes.length+' 项'));
      item.append(node('small',join(date(event.time),source(event))));
      item.onclick = () => show('event',event.id,ownerGuid);
      historyList.append(item);
    }
    if (!historyList.childElementCount) historyList.textContent = loaded ? '此对象暂无记录' : '正在读取历史…';
  }
  async function reload(options={}) {
    const seq = ++requestId;
    try {
      const data = await post({action:'list'});
      if (seq!==requestId) return;
      if (options.sync) await syncModel(data.modelRevision);
      if (seq!==requestId) return;
      loaded = true;
      events = data.events;
      sets = data.sets;
      for (const id of checked) if (!events.some(e=>e.id===id && !e.pending)) checked.delete(id);
      const setId = options.setId ?? get('sets').value;
      get('sets').replaceChildren(new Option('全部变更',''),...sets.map(s=>new Option(join(s.title,verdicts[s.status],s.id.slice(0,11)),s.id)));
      get('sets').value = sets.some(s=>s.id===setId) ? setId : '';
      get('capture').textContent = data.tracking ? '归档外部变化' : '建立基线';
      get('capture').disabled = data.tracking && !events.some(e=>e.pending);
      notice([...(data.warnings || []),options.message].filter(Boolean).join('\n'));
      if (!page.hidden) render(options);
      renderHistory();
    } catch (error) {
      if (seq!==requestId) return;
      notice('读取失败 · '+error.message,true);
      historyList.textContent = error.message;
    }
  }
  function updateHistory(target) {
    const next = target?.guid || null;
    if (ownerGuid !== next || target?.name !== owner.title) {
      ownerGuid = next;
      owner.textContent = owner.title = target?.name || '请选择模型对象';
      if (historyVisible()) renderHistory();
    }
  }
  function schedule() {
    clearTimeout(refreshTimer);
    if (historyVisible() || !page.hidden) refreshTimer = setTimeout(()=>reload(),160);
  }
  new MutationObserver(() => {
    if (historyVisible()) { renderHistory(); schedule(); }
  }).observe(history,{attributes:true,attributeFilter:['class']});
  document.getElementById('history-refresh').onclick = () => reload({sync:true});
  get('refresh').onclick = () => reload({sync:true});
  get('capture').onclick = async () => {
    get('capture').disabled = true;
    try {
      const result = await post({action:'capture'});
      await reload({message:'已保存基线 · 归档 '+result.archived+' 笔外部变化'});
    } catch (error) {
      get('capture').disabled = false;
      notice(error.message,true);
    }
  };

  function show(mode,id,guid) {
    opened = true;
    page.hidden = false;
    onOpen();
    document.getElementById('sql-search').hidden = true;
    renderSheets();
    clearTimeout(refreshTimer);
    if (mode==='event' || mode==='log') {
      resetFilters();
      get('sets').value = '';
    }
    const options = {id,guid,sync:true,activate:mode==='event',reveal:true};
    get('rows').replaceChildren();
    reload(options).then(()=>{
      if (mode==='sets' && !page.hidden) {
        if (!sets.length) notice('在变更记录中勾选完整事务，点击「新建变更集」开始评审。');
        else {
          resetFilters();
          get('sets').value = sets[0].id;
          render({id:null});
        }
        get('sets').focus();
      }
    });
  }
  function tab(strip) {
    if (!opened) return;
    const sheet = node('div','','sheet');
    const button = node('button','变更与审计','sheet-tab');
    button.setAttribute('role','tab');
    button.setAttribute('aria-selected',String(!page.hidden));
    button.onclick = () => show();
    const close = node('button','×','close-sheet');
    close.setAttribute('aria-label','关闭审计');
    close.onclick = () => { opened=false; page.hidden=true; renderSheets(); };
    sheet.append(button,close);
    strip.append(sheet);
    if (!page.hidden) {
      strip.querySelector('.active')?.classList.remove('active');
      strip.querySelector('[data-diagram][aria-selected=true]')?.setAttribute('aria-selected','false');
      sheet.classList.add('active');
      sheet.scrollIntoView({block:'nearest',inline:'nearest'});
    }
  }

  for (const btn of document.querySelectorAll('.audit-dialog [data-cancel]')) {
    btn.onclick = () => btn.closest('dialog').close();
  }
  function present(id,save) {
    const dialog = get(id+'-dialog');
    const warning = dialog.querySelector('[role=alert]');
    warning.textContent = '';
    const submit = dialog.querySelector('.primary');
    const cancel = dialog.querySelector('[data-cancel]');
    dialog.oncancel = e => { if (cancel.disabled) e.preventDefault(); };
    const perform = async event => {
      event.preventDefault();
      if (submit.disabled) return;
      submit.disabled = cancel.disabled = true;
      try {
        await save();
        dialog.close();
      } catch (error) { warning.textContent = error.message; }
      finally { submit.disabled = cancel.disabled = false; }
    };
    const form = dialog.querySelector('form');
    if (form) form.onsubmit = perform;
    else submit.onclick = perform;
    dialog.showModal();
  }
  get('create').onclick = () => {
    const eventIds = [...checked];
    get('create-hint').textContent = '包含已勾选的 '+eventIds.length+' 笔完整事务（含其他筛选页）。';
    get('create-form').reset();
    present('create',async()=>{
      const {set} = await post({action:'create',eventIds,title:get('title').value.trim(),reason:get('reason').value});
      checked.clear();
      resetFilters();
      await reload({id:null,setId:set.id,message:'已创建变更集'});
    });
  };
  get('review').onclick = () => {
    const set = activeSet();
    get('review-hint').textContent = [set.title,...(set.reviews || []).map(r=>join(date(r.time),sources[r.source],verdicts[r.status],r.review))].join('\n');
    get('verdict').value = set.status;
    get('comment').value = set.review || '';
    present('review',async()=>{
      await post({action:'review',id:set.id,eventIds:set.eventIds,status:get('verdict').value,review:get('comment').value});
      await reload({id:null,setId:set.id,message:'已保存评审意见'});
    });
  };
  get('copy').onclick = async () => {
    const set = activeSet();
    const audit = set ? {setId:set.id} : {eventId:current.id};
    const content = [ '请分析当前项目的模型变更，评估影响并给出建议。只分析，不修改模型。',
      '请调用 qea_read_changes '+JSON.stringify({audit})+'，如有 nextOffset 请继续翻页。如需布局与样式，在 audit 中加 includePresentation:true。',
      set && join(set.title,set.reason,set.review),
      ...(set ? ['整组最终差异（不含布局与样式）',...netChanges(targets())
        .filter(c=>!['layout','style'].includes(c.category))
        .map(c=>join(describe(c),c.guid,c.ownerGuid,c.diagramGuid,JSON.stringify(c.before),'→',JSON.stringify(c.after)))]
        : targets().flatMap(event=>[
        join(event.id,date(event.time),source(event),event.reason),
        ...event.changes.filter(c=>!['layout','style'].includes(c.category)).map(c=>join(describe(c),c.guid,c.ownerGuid,c.diagramGuid))
      ])),
    ].filter(Boolean).join('\n');
    try { await navigator.clipboard.writeText(content); notice('已复制变更及评审说明，未包含布局与样式细节。'); }
    catch { notice('复制失败，请允许浏览器使用剪贴板。',true); }
  };
  get('visual').onclick = async () => {
    try {
      const selection = targets();
      const {showAuditVisual} = await import('./modeler-audit-visual.js');
      showAuditVisual({events:selection,allEvents:events,model:model(),chooseDiagram});
    } catch (error) { notice('无法显示图形对比 · '+error.message,true); }
  };
  get('preview').onclick = async () => {
    const set = activeSet(), id = set?.id || current.id;
    get('preview').disabled = true;
    try {
      const result = await post({action:'preview',id});
      const conflicts = result.conflicts || [];
      const blocked = conflicts.length || !result.token || !result.changes.length;
      get('restore-hint').textContent = join(set?.title,id) + '\n' + (blocked
        ? '无法恢复，请先处理冲突。\n'+conflicts.join('\n')
        : '确认后将写入当前 QEA，并生成新的审计记录。');
      get('restore-changes').replaceChildren(...result.changes.map(diff));
      get('restore-apply').disabled = !!blocked;
      present('restore',async()=>{
        await restore(()=>post({action:'restore',id,token:result.token}));
        resetFilters();
        await reload({setId:'',id:null,message:'已恢复，原审计记录仍保留。'});
      });
    } catch (error) { notice(error.message,true); }
    finally { buttons(); }
  };
  return {tab,show,schedule,updateHistory,selectedGuid:()=>selectedGuid};
}
