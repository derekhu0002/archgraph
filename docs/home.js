'use strict';
const $ = selector => document.querySelector(selector);
function menu(open) {
  $('#links-nav').classList.toggle('open', open);
  $('.menu-btn').setAttribute('aria-expanded', String(open));
}
$('.menu-btn').onclick = () => menu(!$('#links-nav').classList.contains('open'));
document.addEventListener('click', e => { if (!e.target.closest('.menu-btn')) menu(false); });
document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && $('#links-nav').classList.contains('open')) {
    menu(false);
    $('.menu-btn').focus();
  }
});

const comment = $('.term-panel[data-panel="init"] .muted');
const renderComment = () => {
  comment.textContent = document.documentElement.lang === 'zh-CN'
    ? '# 初始化工作区（命令行）' : '# initialize the workspace (CLI)';
};
renderComment();
document.addEventListener('site-language', renderComment);
const copy = $('.copy');
const label = copy.lastChild;
const copyText = (en, zh) => document.documentElement.lang === 'zh-CN' ? zh : en;
let reset;
document.querySelectorAll('.term-tab').forEach(tab => {
  tab.onclick = () => {
    for (const button of document.querySelectorAll('.term-tab')) {
      button.classList.toggle('active', button === tab);
      button.setAttribute('aria-pressed', String(button === tab));
    }
    for (const panel of document.querySelectorAll('.term-panel')) {
      panel.classList.toggle('active', panel.dataset.panel === tab.dataset.term);
    }
    label.textContent = copyText(' Copy', ' 复制');
  };
});
copy.onclick = async () => {
  const panel = $('.term-panel.active');
  const command = panel.querySelector('pre').cloneNode(true);
  command.querySelectorAll('span').forEach(span => span.remove());
  try {
    await navigator.clipboard.writeText(command.textContent.trim());
    label.textContent = copyText(' Copied', ' 已复制');
  } catch {
    window.getSelection().selectAllChildren(panel);
    label.textContent = copyText(' Copy manually', ' 请手动复制');
  }
  clearTimeout(reset);
  reset = setTimeout(() => { label.textContent = copyText(' Copy', ' 复制'); }, 1800);
};

// Project each floor from the same plan, so the four views stay aligned.
function drawModel(active) {
  const project = (x,y,z) => [(x-y)*1.05, (x+y)*.48-z];
  let art = '';
  function path(points, fill = 'none', stroke = '#fff', width = .8) {
    art += '<path d="M' + points.map(p => project(...p).join(',')).join('L') +
      '" fill="' + fill + '" stroke="' + stroke + '" stroke-width="' + width + '"/>';
  }
  function block(x,y,z,w,d,h,lit) {
    const a = [x,y,z], b = [x+w,y,z], c = [x+w,y+d,z], e = [x,y+d,z];
    const lower = ([i,j,k]) => [i,j,k-h];
    path([e,c,lower(c),lower(e),e],lit?'#1346d6':'#689dea99');
    path([b,c,lower(c),lower(b),b],lit?'#092da7':'#3369caaa');
    path([a,b,c,e,a],lit?'#286bff':'#eefaffaa');
  }
  for (let i=-640;i<=640;i+=32) {
    path([[i,-640,-140],[i,640,-140]],'none','#ffffff55',.6);
    path([[-640,i,-140],[640,i,-140]],'none','#ffffff55',.6);
  }
  for (const x of [-112,112]) for (const y of [-112,112])
    path([[x,y,-260],[x,y,260]],'none','#ffffffaa');
  for (let level=3;level>=0;level--) {
    const z=102-level*74, lit=active===level;
    block(-112,-112,z,224,224,6,lit);
    for (let i=-96;i<=96;i+=16) {
      path([[i,-112,z],[i,112,z]],'none','#ffffff88',.55);
      path([[-112,i,z],[112,i,z]],'none','#ffffff88',.55);
    }
    for (const [x,y,w,d,h] of [[-96,-96,80,48,18],[-96,-40,48,64,24],[-96,40,96,56,12],[16,40,32,56,12],[64,-24,32,120,18],[0,-96,96,56,26],[-24,-16,64,40,34]]) {
      block(x,y,z+h,w,d,h,lit && (h===34 || h===26));
      for (let i=8;i<w;i+=8) path([[x+i,y+d,z],[x+i,y+d,z+h]],'none','#ffffffbb',.6);
      for (let i=8;i<d;i+=8) path([[x+w,y+i,z],[x+w,y+i,z+h]],'none','#ffffffbb',.6);
    }
  }
  $('#model').innerHTML = art;
}
const steps = document.querySelectorAll('.steps button');
steps.forEach((button,index) => {
  button.onclick = () => {
    steps.forEach(step => step.setAttribute('aria-pressed', String(step === button)));
    document.querySelectorAll('.story article').forEach((article,i) => { article.hidden = i !== index; });
    drawModel(index);
  };
});
drawModel(0);
