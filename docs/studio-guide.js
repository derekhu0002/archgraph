'use strict';

(() => {
  const sidebar = document.querySelector('.manual aside');
  const contents = sidebar.querySelector('details');
  const search = sidebar.querySelector('input');
  const links = [...sidebar.querySelectorAll('a')];
  const targets = links.map(link => document.querySelector(link.hash));
  const groups = [...sidebar.querySelectorAll('strong')];
  const mobile = matchMedia('(max-width: 900px)');
  const masthead = document.querySelector('.site-nav');

  const compact = () => { contents.open = !mobile.matches; };
  compact();
  mobile.addEventListener('change', compact);
  new ResizeObserver(() => {
    sidebar.style.top = masthead.offsetHeight + 'px';
    document.documentElement.style.scrollPaddingTop =
      (masthead.offsetHeight + (mobile.matches ? 48 : 0) + 8) + 'px';
  }).observe(masthead);

  search.addEventListener('input', () => {
    const terms = search.value.toLowerCase().trim().split(/\s+/);
    links.forEach((link, i) => {
      const haystack = (link.textContent + ' ' + targets[i].textContent).toLowerCase();
      link.hidden = !terms.every(term => haystack.includes(term));
    });
    for (const group of groups) {
      let item = group.nextElementSibling;
      while (item?.matches('a') && item.hidden) item = item.nextElementSibling;
      group.hidden = !item?.matches('a');
    }
    sidebar.querySelector('[role=status]').hidden = links.some(link => !link.hidden);
  });
  document.addEventListener('site-language', () => {
    search.value = '';
    search.dispatchEvent(new Event('input'));
    update();
  });
  sidebar.addEventListener('click', event => {
    if (mobile.matches && event.target.closest('a')) contents.open = false;
  });
  sidebar.addEventListener('keydown', event => {
    if (event.key === 'Escape' && mobile.matches) {
      contents.open = false;
      sidebar.querySelector('summary').focus();
    }
  });

  let active;
  function update() {
    const offset = masthead.offsetHeight + (mobile.matches ? 92 : 38);
    let current = 0;
    targets.forEach((target, i) => {
      if (target.getBoundingClientRect().top <= offset) current = i;
    });
    if (current === active) return;
    links[active]?.removeAttribute('aria-current');
    active = current;
    const link = links[current];
    link.setAttribute('aria-current', 'location');
    if (!mobile.matches && !link.hidden && !sidebar.contains(document.activeElement)) {
      const y = link.getBoundingClientRect().top - sidebar.getBoundingClientRect().top;
      if (y < 0 || y + link.offsetHeight > sidebar.clientHeight) {
        sidebar.scrollTop += y - sidebar.clientHeight / 2;
      }
    }
  }
  addEventListener('load', update);
  addEventListener('hashchange', update);
  addEventListener('scroll', update, { passive: true });
  update();
})();
