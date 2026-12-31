'use strict';

(() => {
  const root = document.documentElement;
  const key = 'archgraph-theme';
  try {
    if (localStorage.getItem(key) === 'dark') root.dataset.theme = 'dark';
  } catch { /* Storage may be blocked. The page remains readable. */ }

  document.addEventListener('DOMContentLoaded', () => {
    const toggle = document.getElementById('theme-toggle');
    if (!toggle) return;
    const render = theme => {
      root.dataset.theme = theme;
      toggle.setAttribute('aria-pressed', String(theme === 'dark'));
      toggle.title = root.lang.startsWith('zh')
        ? (theme === 'dark' ? '切换为浅色模式' : '切换为深色模式')
        : (theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode');
    };
    render(root.dataset.theme);
    toggle.hidden = false;
    toggle.addEventListener('click', () => {
      render(root.dataset.theme === 'dark' ? 'light' : 'dark');
      try { localStorage.setItem(key, root.dataset.theme); } catch { /* Session only. */ }
    });
    window.addEventListener('storage', event => {
      if (event.key === key) render(event.newValue === 'dark' ? 'dark' : 'light');
    });
  });
})();
