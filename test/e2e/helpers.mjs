import { createRequire } from 'node:module';
import { startServer } from '../server/helpers.mjs';

const require = createRequire(import.meta.url);
export const { chromium } = require('playwright');
export { startServer };

export async function openApp(srv, { storageState } = {}) {
  const browser = await chromium.launch({ args: ['--no-sandbox'] });
  const context = await browser.newContext({ storageState, viewport: { width: 420, height: 860 }, serviceWorkers: 'allow' });
  const page = await context.newPage();
  page.on('pageerror', (e) => { page.__errors = [...(page.__errors || []), String(e)]; });
  await page.goto(srv.base);
  return { browser, context, page };
}

export async function loginUi(page, username = 'admin', password = 'admin-pass-1') {
  await page.locator('input').first().fill(username);
  await page.locator('input[type=password]').fill(password);
  await page.locator('button.primary').click();
  await page.waitForSelector('header h1', { timeout: 15000 });
}

export async function idbDump(page, store = 'kv') {
  return page.evaluate((storeName) => new Promise((resolve, reject) => {
    const req = indexedDB.open('gymnote');
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(storeName)) return resolve(null);
      const tx = db.transaction(storeName, 'readonly');
      const all = tx.objectStore(storeName).getAll();
      all.onsuccess = () => resolve(all.result);
      all.onerror = () => reject(all.error);
    };
  }), store);
}

export async function authToken(page) {
  return page.evaluate(() => localStorage.getItem('familyGymToken') || sessionStorage.getItem('familyGymToken') || Object.entries({ ...localStorage, ...sessionStorage }).find(([k]) => /token/i.test(k))?.[1] || '');
}

// Gọi API server bằng token của trình duyệt (không đăng nhập lại để khỏi thay thế phiên)
export async function serverGet(srv, token, url) {
  const res = await fetch(srv.base + url, { headers: { Authorization: `Bearer ${token}` } });
  return res.json();
}

export async function until(fn, { timeout = 45000, interval = 500, message = 'condition' } = {}) {
  const end = Date.now() + timeout;
  let last;
  for (;;) {
    try { last = await fn(); if (last) return last; } catch (e) { last = e; }
    if (Date.now() > end) throw new Error(`Timed out waiting for ${message}: ${last}`);
    await new Promise((r) => setTimeout(r, interval));
  }
}

export async function addGroupUi(page, name) {
  const input = page.getByPlaceholder('e.g. Chest, Rows, Legs');
  await input.fill(name);
  await input.locator('xpath=following-sibling::button').click();
  await page.waitForTimeout(250);
}
