import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import Database from 'better-sqlite3';
import { startServer, openApp, loginUi, authToken, until } from './helpers.mjs';

// Màn hình tập: gợi ý mức tạ, chống ghi trùng, bỏ tick khi offline, có mạng lại giữa buổi
let srv; let app; let db; let token; let userId;
const api = async (method, url, body) => (await fetch(srv.base + url, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: body ? JSON.stringify(body) : undefined })).json();
const queue = (page) => page.evaluate(() => Object.entries(localStorage).filter(([k]) => k.startsWith('gymOfflineQueue:')).map(([, v]) => JSON.parse(v)).flat());
const logs = () => db.prepare('SELECT * FROM workout_logs WHERE user_id = ? ORDER BY id').all(userId);
const ticks = (page) => page.locator('button.set-check');

before(async () => {
  srv = await startServer();
  db = new Database(path.join(srv.dir, 'gym.sqlite'));
  db.pragma('busy_timeout = 3000');
  app = await openApp(srv);
  await loginUi(app.page);
  token = await authToken(app.page);
  userId = db.prepare('SELECT id FROM users LIMIT 1').get().id;
  const ins = db.prepare('INSERT INTO exercises (id,name,category,body_part,equipment,target) VALUES (?,?,?,?,?,?)');
  ins.run('bench', 'barbell bench press', 'chest', 'chest', 'barbell', 'pectorals');
  ins.run('0017', 'assisted pull-up', 'back', 'back', 'leverage machine', 'lats');
  await api('PATCH', '/api/settings', { progressiveOverload: true, defaultReps: 10 });
  const at = new Date(Date.now() - 3 * 864e5).toISOString().slice(0, 19).replace('T', ' ');
  for (const [name, exercise, weight] of [['Push', 'bench', 60], ['Pull', '0017', 40]]) {
    const group = await api('POST', '/api/groups', { name });
    await api('POST', `/api/groups/${group.id}/exercises`, { exerciseId: exercise });
    const session = db.prepare("INSERT INTO workout_sessions (user_id,group_id,schedule_mode,status,started_at,completed_at) VALUES (?,?,'FREE','COMPLETED',?,?)").run(userId, group.id, at, at).lastInsertRowid;
    for (const set of [1, 2, 3]) db.prepare("INSERT INTO workout_logs (session_id,user_id,exercise_id,set_index,weight_kg,reps,metrics_json,completed_at) VALUES (?,?,?,?,?,10,'{}',?)").run(session, userId, exercise, set, weight, at);
  }
  await app.page.reload();
  await app.page.waitForSelector('header h1');
});
after(async () => { await app?.browser.close(); db?.close(); await srv.stop(); });

async function openGroup(page, name) {
  await page.getByRole('button', { name: 'Home', exact: true }).click();
  await page.locator('.plan-card', { hasText: name }).locator('.plan-name').click();
  await page.locator('.usheet .utile').first().click();
  await page.waitForSelector('button.set-check');
  await page.waitForTimeout(500);
}

test('weight goes up after a full session, and a double tap logs one set', async () => {
  const { page } = app;
  await openGroup(page, 'Push');
  assert.match(await page.getByTestId('progress-rule').innerText(), /\+2\.5 kg/);
  const before = logs().length;
  // Khoảng cách khác nhau: cú thứ hai rơi vào lúc đang gửi, vừa gửi xong, hoặc đã vẽ lại
  for (const [index, gap] of [0, 15, 90].entries()) {
    await ticks(page).nth(index).evaluate((button, ms) => new Promise((done) => {
      button.click();
      setTimeout(() => { button.click(); done(); }, ms);
    }), gap);
    await page.waitForTimeout(700);
    assert.equal(logs().length, before + index + 1, `double tap ${gap}ms`);
  }
  assert.ok(logs().slice(before).every((row) => row.weight_kg === 62.5));
  await page.getByRole('button', { name: /finish|end/i }).last().click();
  await until(() => db.prepare("SELECT COUNT(*) AS n FROM workout_sessions WHERE status = 'ACTIVE'").get().n === 0, { timeout: 8000, message: 'session finished' });
  await page.reload();
  await page.waitForSelector('header h1');
  await page.waitForTimeout(3500); // tải sẵn dữ liệu offline
});

test('offline: suggestion is available, a set can be unticked, and the session continues after reconnecting', async () => {
  const { page, context } = app;
  const before = logs().length;
  await context.setOffline(true);
  await page.waitForTimeout(500);
  await openGroup(page, 'Pull');
  assert.match(await page.getByTestId('progress-rule').innerText(), /2\.5 kg less assistance/);
  await ticks(page).nth(0).click();
  await page.waitForTimeout(300);
  await ticks(page).nth(1).click();
  await page.waitForTimeout(600);
  assert.equal((await queue(page)).filter((e) => e.type === 'log').length, 2);
  await ticks(page).nth(1).click();
  await page.waitForTimeout(300);
  assert.equal((await queue(page)).filter((e) => e.type === 'log').length, 1);

  await context.setOffline(false);
  await until(() => logs().length === before + 1, { timeout: 40000, message: 'offline set synced' });
  await until(async () => (await queue(page)).length === 0, { message: 'queue drained' });
  await page.waitForTimeout(1500);
  const ok = page.getByRole('button', { name: 'OK' });
  if (await ok.count()) await ok.first().click();
  await ticks(page).nth(1).click();
  await until(() => logs().length === before + 2, { timeout: 8000, message: 'online set after reconnect' });
  const added = logs().slice(before);
  assert.deepEqual(added.map((row) => row.weight_kg), [37.5, 37.5]);
  assert.equal(new Set(added.map((row) => row.session_id)).size, 1);
  assert.deepEqual(page.__errors || [], []);
});
