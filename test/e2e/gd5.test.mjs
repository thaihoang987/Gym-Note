import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, openApp, loginUi, authToken, serverGet, until, idbDump } from './helpers.mjs';

let srv; let app; let token; let exercise; let group;
const api = async (method, url, body) => (await fetch(srv.base + url, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: body ? JSON.stringify(body) : undefined })).json();
const queue = (page) => page.evaluate(() => Object.entries(localStorage).filter(([k]) => k.startsWith('gymOfflineQueue:')).map(([, v]) => JSON.parse(v)).flat());

before(async () => {
  srv = await startServer(); app = await openApp(srv); await loginUi(app.page); token = await authToken(app.page);
  exercise = await api('POST', '/api/exercises/custom', { name: 'Test curl', target: 'biceps', equipment: 'dumbbell' });
  group = await api('POST', '/api/groups', { name: 'Arms' });
  await api('POST', `/api/groups/${group.id}/exercises`, { exerciseId: exercise.id });
  await app.page.reload();
  await app.page.waitForSelector('header h1');
});
after(async () => { await app?.browser.close(); await srv.stop(); });

test('a whole workout done offline survives a reload and syncs once, without duplicates', async () => {
  const { page, context } = app;
  await page.getByRole('button', { name: 'Schedule', exact: true }).click();
  await page.waitForTimeout(1500); // để dữ liệu offline được tải xong
  await context.setOffline(true);
  await page.waitForTimeout(500);

  await page.locator('.panel', { hasText: 'Arms' }).locator('button:has(svg.lucide-play)').first().click();
  await page.getByText('Start', { exact: true }).click();
  await page.waitForTimeout(800);
  const ticks = page.locator('button:has(svg.lucide-check)');
  await ticks.nth(0).click();
  await page.waitForTimeout(500);
  await ticks.nth(1).click();
  await page.waitForTimeout(500);

  let q = await queue(page);
  assert.equal(q.filter((e) => e.type === 'log').length, 2, 'two sets queued');
  assert.equal(q.filter((e) => e.type === 'createSession').length, 1, 'one session queued');

  // Đóng/mở lại app khi còn hàng đợi
  await page.reload();
  await page.waitForSelector('header h1', { timeout: 15000 });
  q = await queue(page);
  assert.equal(q.filter((e) => e.type === 'log').length, 2, 'queue survives the reload');
  const rows = await idbDump(page, 'outbox');
  assert.ok(rows.length >= 3, 'outbox rows mirrored to IndexedDB');
  assert.ok(rows.every((r) => r.opId), 'rows keyed by opId');

  // Kết thúc buổi tập offline
  await page.getByRole('button', { name: 'Workout', exact: true }).click();
  await page.waitForTimeout(800);
  const endBtn = page.getByRole('button', { name: 'End workout' });
  await endBtn.click();
  await page.getByRole('button', { name: /^(OK|Confirm|Yes|Continue)$/ }).first().click().catch(() => {});
  await page.waitForTimeout(800);

  // The finished workout travels with the queued 'complete' entry so the dashboard keeps showing it
  // (history, weekly counts, heatmap) even if its cache gets replaced by a server snapshot before sync.
  q = await queue(page);
  const completeEntry = q.find((e) => e.type === 'complete');
  assert.ok(completeEntry?.summaryRow?.id, 'complete entry carries the optimistic summary row');
  assert.equal(completeEntry.summaryRow.status, 'COMPLETED');

  await context.setOffline(false);
  await until(async () => (await queue(page)).length === 0, { timeout: 60000, message: 'outbox to drain' });

  const history = await serverGet(srv, token, '/api/history?userId=1');
  assert.equal(history.rows.length, 1, 'one completed session on the server');
  const sessionId = history.rows[0].id;
  const detail = await serverGet(srv, token, `/api/sessions/${sessionId}/detail?userId=1`);
  const total = (detail.exercises || []).flatMap((e) => e.sets || e.logs || []);
  assert.equal(total.length, 2, `two sets stored once (got ${JSON.stringify(detail).slice(0, 300)})`);
  const active = await serverGet(srv, token, '/api/sessions/active?userId=1');
  assert.equal((active?.sessions || []).length, 0, 'no leftover active session');
  assert.deepEqual(app.page.__errors || [], []);
});
