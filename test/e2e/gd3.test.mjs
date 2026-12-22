import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, openApp, loginUi, authToken, until, idbDump, addGroupUi } from './helpers.mjs';

let srv; let app; let token;
const api = async (method, url, body) => {
  const res = await fetch(srv.base + url, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: body ? JSON.stringify(body) : undefined });
  return res.json();
};
const kvKeys = async () => (await idbDump(app.page, 'kv') || []).map((row) => row.key);

before(async () => { srv = await startServer(); app = await openApp(srv); await loginUi(app.page); token = await authToken(app.page); });
after(async () => { await app?.browser.close(); await srv.stop(); });

test('opening the app downloads history, session details and the data needed offline', async () => {
  const ex = await api('POST', '/api/exercises/custom', { name: 'Warm curl', target: 'biceps', equipment: 'dumbbell' });
  const session = await api('POST', '/api/sessions', { groupId: null, scheduleMode: 'FREE' });
  await api('POST', `/api/sessions/${session.id}/logs`, { exerciseId: ex.id, weightKg: 20, reps: 10 });
  await api('POST', `/api/sessions/${session.id}/complete`, {});

  await app.page.reload();
  await app.page.waitForSelector('header h1');
  await until(async () => (await kvKeys()).some((k) => k.startsWith(`gymHistoryDetail:1:${session.id}`)), { message: 'history detail to be downloaded' });
  const keys = await kvKeys();
  for (const expected of ['/api/dashboard?userId=1', '/api/groups?userId=1', '/api/routines?userId=1', '/api/bootstrap?userId=1']) {
    assert.ok(keys.includes(`gymApiCache:${expected}`), `${expected} cached`);
  }
  assert.ok(keys.some((k) => k.startsWith('gymApiCache:/api/history?userId=1')), 'history list cached');
});

test('a write while online does not wipe the offline copy of dashboard/history', async () => {
  await app.page.getByRole('button', { name: 'Schedule', exact: true }).click();
  await addGroupUi(app.page, 'Online group');
  await app.context.setOffline(true);
  await app.page.waitForTimeout(400); // vượt thời gian flush ghi ngầm
  const keys = await kvKeys();
  assert.ok(keys.some((k) => k.startsWith('gymApiCache:/api/history?userId=1')), 'history cache survives the write');
  assert.ok(keys.includes('gymApiCache:/api/dashboard?userId=1'), 'dashboard cache survives the write');
  await app.context.setOffline(false);
});

test('history is viewable after going offline and reloading', async () => {
  await app.page.waitForTimeout(2500); // để warm sau thay đổi chạy xong
  await app.context.setOffline(true);
  await app.page.reload();
  await app.page.waitForSelector('header h1', { timeout: 15000 });
  await app.page.getByRole('button', { name: 'Analytics', exact: true }).click();
  await app.page.waitForTimeout(800);
  const text = await app.page.locator('body').innerText();
  assert.ok(!/error|failed to fetch/i.test(text), 'no error text shown offline');
  assert.deepEqual(app.page.__errors || [], []);
  await app.context.setOffline(false);
});
