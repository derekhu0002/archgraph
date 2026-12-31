'use strict';

(() => {
  const root = document.documentElement;
  const key = 'archgraph-theme';
  try {
    if (localStorage.getItem(key) === 'dark') root.dataset.theme = 'dark';
  } catch { /* Storage may be blocked. The page remains readable. */ }

  document.addEventListener('DOMContentLoaded', () => {
    for (const image of document.querySelectorAll('img[src*="diagrams/"], .shot img')) {
      if (image.closest('a')) continue;
      const zoom = document.createElement('a');
      zoom.href = image.src;
      const caption = () => {
        zoom.title = root.lang === 'zh-CN'
          ? (image.closest('.shot') ? '查看原始截图' : '查看完整架构图')
          : (image.closest('.shot') ? 'Open full-size screenshot' : 'Open full-size diagram');
      };
      caption();
      document.addEventListener('site-language', caption);
      zoom.target = '_blank';
      zoom.rel = 'noopener';
      zoom.style.cursor = 'zoom-in';
      image.replaceWith(zoom);
      zoom.append(image);
    }
    const toggle = document.getElementById('theme-toggle');
    if (!toggle) return;
    const render = theme => {
      root.dataset.theme = theme;
      toggle.setAttribute('aria-pressed', String(theme === 'dark'));
      toggle.title = root.lang === 'zh-CN'
        ? (theme === 'dark' ? '切换到浅色模式' : '切换到深色模式')
        : (theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode');
    };
    render(root.dataset.theme);
    document.addEventListener('site-language', () => render(root.dataset.theme));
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
