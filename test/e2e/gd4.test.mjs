import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, openApp, loginUi, authToken, serverGet, until, addGroupUi } from './helpers.mjs';

let srv; let app; let token;
const queue = (page) => page.evaluate(() => Object.entries(localStorage).filter(([k]) => k.startsWith('gymOfflineQueue:')).map(([, v]) => JSON.parse(v)).flat());
const confirmOk = (page) => page.getByRole('button', { name: /^(OK|Confirm|Yes)$/ }).click();

before(async () => {
  srv = await startServer(); app = await openApp(srv); await loginUi(app.page); token = await authToken(app.page);
  await app.page.getByRole('button', { name: 'Schedule', exact: true }).click();
  await app.page.waitForTimeout(400);
});
after(async () => { await app?.browser.close(); await srv.stop(); });

test('sync badge opens the sync center listing queued changes, and a change can be discarded', async () => {
  const { page, context } = app;
  await context.setOffline(true);
  await page.waitForTimeout(400);
  await addGroupUi(page, 'Alpha');
  await page.getByTestId('sync-badge').click();
  await page.getByTestId('sync-center').waitFor();
  const entries = page.getByTestId('sync-entry');
  assert.equal(await entries.count(), 1);
  assert.match(await entries.first().innerText(), /Create exercise group/);
  assert.match(await page.getByTestId('sync-state-label').innerText(), /Offline/);
  await page.getByTestId('sync-discard').click();
  await confirmOk(page);
  await until(async () => (await queue(page)).length === 0, { message: 'discarded entry to leave the outbox' });
  assert.equal(await page.getByTestId('sync-entry').count(), 0);
  await page.keyboard.press('Escape');
  await page.locator('[data-testid=sync-center]').click({ position: { x: 5, y: 5 } });
  await context.setOffline(false);
});

test('entries the server keeps rejecting become failed, are shown with the error, and can be retried', async () => {
  const { page, context } = app;
  await page.route('**/api/groups', (route) => (
    route.request().method() === 'POST'
      ? route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'database is locked' }) })
      : route.continue()));
  await context.setOffline(true);
  await page.waitForTimeout(400);
  await addGroupUi(page, 'Bravo');
  await context.setOffline(false);
  await page.getByTestId('sync-badge').click();
  for (let i = 0; i < 6; i += 1) {
    await page.getByRole('button', { name: 'Retry all' }).click();
    await page.waitForTimeout(500);
  }
  await until(async () => (await queue(page)).some((e) => e.syncStatus === 'failed'), { message: 'entry to be marked failed' });
  assert.match(await page.getByTestId('sync-state-label').innerText(), /rejected by the server/);
  assert.match(await page.getByTestId('sync-entry').first().innerText(), /database is locked/);

  await page.unroute('**/api/groups');
  await page.getByRole('button', { name: 'Retry', exact: true }).click();
  await until(async () => (await queue(page)).length === 0, { message: 'retried entry to sync' });
  const groups = await serverGet(srv, token, '/api/groups?userId=1');
  assert.deepEqual(groups.map((g) => g.name), ['Bravo']);
  await page.locator('[data-testid=sync-center]').click({ position: { x: 5, y: 5 } });
});

test('a session replaced by another device keeps the outbox and syncs after signing in again', async () => {
  const { page, context } = app;
  await context.setOffline(true);
  await page.waitForTimeout(400);
  await addGroupUi(page, 'Charlie');
  assert.equal((await queue(page)).length, 1);

  const other = await srv.login(); // thiết bị khác đăng nhập rồi đăng xuất các máy còn lại
  await fetch(`${srv.base}/api/devices/signout-others`, { method: 'POST', headers: { Authorization: `Bearer ${other.token}` } });
  await context.setOffline(false);
  await page.getByTestId('session-replaced').waitFor({ timeout: 40000 });
  assert.match(await page.getByTestId('session-replaced').innerText(), /1 unsynced change/);
  assert.equal((await queue(page)).length, 1, 'outbox kept while the session is replaced');

  await page.getByTestId('relogin-password').fill('admin-pass-1');
  await page.getByTestId('relogin-submit').click();
  await page.getByTestId('session-replaced').waitFor({ state: 'detached', timeout: 20000 });
  token = await authToken(page);
  await until(async () => (await serverGet(srv, token, '/api/groups?userId=1')).some((g) => g.name === 'Charlie'), { message: 'queued group to reach the server' });
  await until(async () => (await queue(page)).length === 0, { message: 'outbox to drain' });

  const stale = await fetch(`${srv.base}/api/groups?userId=1`, { headers: { Authorization: `Bearer ${other.token}` } });
  assert.equal(stale.status, 200, 'signing in again does not sign the other device out');
  assert.deepEqual(app.page.__errors || [], []);
});
