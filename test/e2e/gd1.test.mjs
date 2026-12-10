import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, openApp, loginUi, idbDump } from './helpers.mjs';

let srv; let app;
before(async () => { srv = await startServer(); app = await openApp(srv); });
after(async () => { await app?.browser.close(); await srv.stop(); });

test('login fills IndexedDB with the app data and keeps localStorage free of cache', async () => {
  await loginUi(app.page);
  await app.page.waitForTimeout(800);
  const kv = await idbDump(app.page, 'kv');
  assert.ok(kv.length > 0, 'kv rows written');
  assert.ok(kv.some((row) => row.key.startsWith('gymApiCache:')), 'api cache in IndexedDB');
  const lsKeys = await app.page.evaluate(() => Object.keys(localStorage));
  assert.equal(lsKeys.filter((k) => k.startsWith('gymApiCache:')).length, 0, 'no api cache in localStorage');
  assert.deepEqual(app.page.__errors || [], []);
});

test('app reloads and shows cached data while offline', async () => {
  await app.page.waitForTimeout(500);
  await app.context.setOffline(true);
  await app.page.reload();
  await app.page.waitForSelector('header h1', { timeout: 15000 });
  assert.ok(await app.page.locator('header').innerText());
  await app.context.setOffline(false);
});
