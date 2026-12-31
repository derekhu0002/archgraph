'use strict';

(() => {
  const button = document.getElementById('language-toggle');
  const catalog = window.archgraphLocale;
  if (!button || !catalog) return;
  const { translations } = catalog;
  const key = 'archgraph-language';
  const root = document.documentElement;
  const edits = [];
  const links = [...document.querySelectorAll('a[href]')].filter(link => {
    const href = link.getAttribute('href');
    return /^(?:[./]*|docs\/)[a-z-]+\.html(?:#.*)?$/i.test(href);
  });
  let temporary = false;
  const punctuation = { '.': '。', ',': '，', ':': '：', '?': '？', '(': '（', ')': '）', ').': '）。' };

  // Keep the original nodes so switching never destroys a tab, focus or form state.
  function bind(original, update) {
    const text = original.trim();
    const value = Object.hasOwn(translations, text) ? translations[text] : punctuation[text];
    if (!value || value === text) return;
    const localized = original.replace(text, () => value).replace(/[ \t]+([，。；：！？、])/gu, '$1');
    edits.push(zh => update(zh ? localized : original));
  }
  const nodes = document.createTreeWalker(document, NodeFilter.SHOW_TEXT);
  while (nodes.nextNode()) {
    const node = nodes.currentNode;
    if (node.parentElement.closest('script,style,code,kbd,svg,pre,#language-toggle')) continue;
    bind(node.data, text => { node.data = text; });
  }
  for (const attr of ['alt','aria-label','placeholder','title','content']) {
    for (const el of document.querySelectorAll(attr === 'content' ? 'meta[name="description"]' : '[' + attr + ']')) {
      if (el !== button) bind(el.getAttribute(attr), value => el.setAttribute(attr, value));
    }
  }
  for (const image of document.querySelectorAll('img[src*="diagrams/"]')) {
    const en = image.getAttribute('src');
    edits.push(zh => {
      const src = zh ? en.replace('diagrams/', 'diagrams/zh/') : en;
      image.setAttribute('src', src);
      const link = image.closest('a');
      if (link) link.href = src;
    });
  }
  function read() {
    const query = new URLSearchParams(location.search).get('lang');
    if (query === 'en' || query === 'zh-CN') {
      temporary = true;
      return query;
    }
    try { return localStorage.getItem(key); } catch { return null; }
  }
  function render(language, keepPlace = true) {
    const zh = language === 'zh-CN';
    const anchor = keepPlace && [...document.querySelectorAll('main section, main header, .hero')]
      .filter(el => el.getBoundingClientRect().top <= 180).pop();
    const top = anchor && anchor.getBoundingClientRect().top;
    root.lang = zh ? 'zh-CN' : 'en';
    if (temporary) {
      for (const link of links) {
        const url = new URL(link.href);
        url.searchParams.set('lang', root.lang);
        link.href = url.href;
      }
      const url = new URL(location.href);
      url.searchParams.set('lang', root.lang);
      try { history.replaceState(history.state, '', url); } catch { /* Restricted file origins. */ }
    }
    for (const edit of edits) edit(zh);
    button.lang = zh ? 'en' : 'zh-CN';
    button.textContent = zh ? 'English' : '中文';
    button.setAttribute('aria-label', zh ? '切换到英文' : 'Switch to Chinese');
    button.title = button.getAttribute('aria-label');
    button.hidden = false;
    document.dispatchEvent(new Event('site-language'));
    if (anchor) scrollBy(0, anchor.getBoundingClientRect().top - top);
  }
  render(read(), false);
  button.addEventListener('click', () => {
    const next = root.lang === 'en' ? 'zh-CN' : 'en';
    try { localStorage.setItem(key, next); } catch { temporary = true; }
    render(next);
  });
  addEventListener('storage', e => { if (e.key === key) render(e.newValue); });
  addEventListener('pageshow', e => { if (e.persisted && read() !== root.lang) render(read()); });
})();
