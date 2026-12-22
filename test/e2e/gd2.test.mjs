import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, openApp, loginUi, authToken, serverGet, until, addGroupUi } from './helpers.mjs';

let srv; let app; let token;
before(async () => { srv = await startServer(); app = await openApp(srv); await loginUi(app.page); token = await authToken(app.page); });
after(async () => { await app?.browser.close(); await srv.stop(); });

test('groups, a routine using them and a session created offline sync in order via client ids', async () => {
  const { page, context } = app;
  assert.ok(token, 'auth token found');
  await page.getByRole('button', { name: 'Schedule', exact: true }).click();
  await page.waitForTimeout(500);
  await context.setOffline(true);
  await page.waitForTimeout(400);

  await addGroupUi(page, 'Chest');
  await addGroupUi(page, 'Legs');
  await page.locator('label', { hasText: 'Chest' }).locator('input[type=checkbox]').check();
  await page.getByPlaceholder('e.g. Push day, Pull day').fill('Push day');
  await page.getByRole('button', { name: 'Create workout' }).click();
  await page.waitForTimeout(400);
  // Bắt đầu buổi tập từ group Chest (tạo session offline)
  await page.locator('.panel', { hasText: 'Chest' }).locator('button:has(svg.lucide-play)').first().click();
  await page.waitForTimeout(800);

  // Chỉ chạy được nếu các thao tác đã vào hàng đợi
  const queued = await page.evaluate(() => Object.entries(localStorage).filter(([k]) => k.startsWith('gymOfflineQueue:')).map(([, v]) => JSON.parse(v)).flat());
  const types = queued.map((e) => e.type + (e.op ? `:${e.op}` : ''));
  assert.ok(types.includes('createGroup'), `createGroup queued (${types})`);
  assert.ok(types.includes('createSession'), `createSession queued (${types})`);
  assert.ok(types.includes('routineOp:create'), `routine create queued (${types})`);
  assert.ok(queued.every((e) => e.opId), 'every queued op has an opId');

  // Server từ chối tạo group lần đầu (500): thao tác phụ thuộc phải được giữ lại, không bị bỏ
  let blockedCalls = 0;
  await page.route('**/api/groups', async (route) => {
    if (route.request().method() === 'POST' && blockedCalls < 2) {
      blockedCalls += 1;
      return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'boom' }) });
    }
    return route.continue();
  });
  await context.setOffline(false);
  await until(() => blockedCalls >= 1, { message: 'first failing sync attempt' });
  await page.waitForTimeout(1500);
  const routinesDuring = await serverGet(srv, token, '/api/routines?userId=1');
  assert.equal(routinesDuring.routines.length, 0, 'routine not created while its group failed');
  const stillQueued = await page.evaluate(() => Object.entries(localStorage).filter(([k]) => k.startsWith('gymOfflineQueue:')).map(([, v]) => JSON.parse(v)).flat());
  assert.ok(stillQueued.some((e) => e.type === 'routineOp'), 'routine op kept in the outbox');

  await until(async () => {
    const groups = await serverGet(srv, token, '/api/groups?userId=1');
    const routines = await serverGet(srv, token, '/api/routines?userId=1');
    return groups.length === 2 && routines.routines.length === 1;
  }, { message: 'sync to complete' });

  const groups = await serverGet(srv, token, '/api/groups?userId=1');
  assert.deepEqual(groups.map((g) => g.name).sort(), ['Chest', 'Legs']);
  const routines = await serverGet(srv, token, '/api/routines?userId=1');
  assert.equal(routines.routines[0].name, 'Push day');
  const chest = groups.find((g) => g.name === 'Chest');
  assert.deepEqual((routines.routines[0].groups || []).map((g) => g.id), [chest.id], 'routine references the synced Chest group');

  const active = await serverGet(srv, token, '/api/sessions/active?userId=1');
  const sessions = active.sessions || (active.session ? [active] : []);
  assert.equal(sessions.length, 1, 'the offline-started session exists on the server');

  await until(async () => {
    const left = await page.evaluate(() => Object.entries(localStorage).filter(([k]) => k.startsWith('gymOfflineQueue:')).map(([, v]) => JSON.parse(v)).flat());
    return left.length === 0;
  }, { message: 'outbox to drain' });
  assert.deepEqual(app.page.__errors || [], []);
});
