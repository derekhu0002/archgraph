'use strict';

async function openMenu(page, selector) {
  const menu = page.locator('.menu').filter({ has: page.locator(selector) });
  if (!await menu.locator(selector).isVisible()) await menu.locator('.menu-trigger').click();
}

async function menuClick(page, selector) {
  await openMenu(page, selector);
  await page.click(selector);
}

async function menuSelect(page, selector, value) {
  await openMenu(page, selector);
  await page.selectOption(selector, value);
}

module.exports = { menuClick, menuSelect };
