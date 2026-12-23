import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import Database from 'better-sqlite3';
import { startServer } from './helpers.mjs';

process.env.TZ = 'Asia/Ho_Chi_Minh';
let srv; let db; let auth;
const call = (method, url, body, headers) => srv.call(method, url, { token: auth.token, body, headers });
const sqlTime = (ms) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
const DAY = 864e5;

before(async () => {
  srv = await startServer();
  db = new Database(path.join(srv.dir, 'gym.sqlite'));
  db.pragma('busy_timeout = 3000');
  auth = await srv.login();
  const ins = db.prepare('INSERT INTO exercises (id,name,category,body_part,equipment,target) VALUES (?,?,?,?,?,?)');
  ins.run('bench', 'barbell bench press', 'chest', 'chest', 'barbell', 'pectorals');
  ins.run('0017', 'assisted pull-up', 'back', 'back', 'leverage machine', 'lats');
});
after(async () => { db.close(); await srv.stop().catch((error) => { if (error.code !== 'EPERM') throw error; }); });

function past(days, rows) {
  const at = sqlTime(Date.now() - days * DAY);
  const id = db.prepare("INSERT INTO workout_sessions (user_id,schedule_mode,status,started_at,completed_at) VALUES (?,'FREE','COMPLETED',?,?)").run(auth.user.id, at, at).lastInsertRowid;
  rows.forEach(([exercise, weight, reps], i) => db.prepare("INSERT INTO workout_logs (session_id,user_id,exercise_id,set_index,weight_kg,reps,metrics_json,completed_at) VALUES (?,?,?,?,?,?,'{}',?)").run(id, auth.user.id, exercise, i + 1, weight, reps, at));
  return id;
}

test('assisted exercise: less assistance is progress and a PR, and is not counted as volume', async () => {
  const first = past(20, [['0017', 40, 8]]);
  const better = past(19, [['0017', 30, 8]]);
  const worse = past(18, [['0017', 45, 8]]);
  const detail = async (id) => (await call('GET', `/api/sessions/${id}/detail`)).data;
  const a = await detail(first);
  assert.equal(a.exercises[0].progress, 'first');
  assert.equal(a.summary.comparableCount, 0);
  const b = await detail(better);
  assert.equal(b.exercises[0].progress, 'improved');
  assert.equal(b.exercises[0].isPr, true);
  assert.equal(b.summary.improvedCount, 1);
  assert.equal(b.summary.totalVolume, 0);
  const c = await detail(worse);
  assert.equal(c.exercises[0].progress, 'declined');
  assert.equal(c.exercises[0].isPr, false);
  const pr = (await call('GET', '/api/sessions/0/exercises/0017/sets')).data;
  assert.equal(pr.assisted, true);
  assert.equal(pr.prStats.primary.kind, 'assist');
  assert.equal(pr.prStats.primary.value, 30);
  const row = (await call('GET', '/api/analytics')).data.exerciseRows.find((item) => item.exercise_id === '0017');
  assert.equal(row.assisted, true);
});

test('target reps and direction are saved per exercise and survive other preference updates', async () => {
  await call('PUT', '/api/exercises/bench/preferences', { targetReps: 8, loadDirection: 'down' });
  await call('PUT', '/api/exercises/bench/preferences', { defaultReps: 5 });
  let saved = (await call('GET', '/api/sessions/0/exercises/bench/sets')).data;
  assert.deepEqual([saved.targetReps, saved.loadDirection, saved.assisted], [8, 'down', true]);
  await call('PUT', '/api/exercises/bench/preferences', { loadDirection: 'auto' });
  saved = (await call('GET', '/api/sessions/0/exercises/bench/sets')).data;
  assert.equal(saved.assisted, false);
});

test('an offline workout keeps its real times, even when other requests arrive mid-sync', async () => {
  const start = Date.now() - 2 * DAY;
  const iso = (ms) => new Date(ms).toISOString();
  const id = (await call('POST', '/api/sessions', { clientId: 'sess_offline_1', scheduleMode: 'FREE', startedAt: iso(start) })).data.id;
  await call('GET', '/api/dashboard'); // dọn buổi tập cũ chạy ở đây, không được xoá buổi đang đồng bộ
  const log = await call('POST', '/api/sessions/c:sess_offline_1/logs', { clientId: 'log_offline_1', exerciseId: 'bench', weightKg: 60, reps: 8, completedAt: iso(start + 6e5) });
  assert.equal(log.status, 201);
  await call('POST', '/api/sessions/c:sess_offline_1/complete', { completedAt: iso(start + 36e5) });
  const row = db.prepare('SELECT * FROM workout_sessions WHERE id = ?').get(id);
  assert.equal(row.status, 'COMPLETED');
  assert.equal(row.started_at, sqlTime(start));
  assert.equal(row.completed_at, sqlTime(start + 36e5));
  assert.equal(db.prepare('SELECT completed_at FROM workout_logs WHERE session_id = ?').get(id).completed_at, sqlTime(start + 6e5));
});

test('future or malformed client times fall back to the server clock', async () => {
  const id = (await call('POST', '/api/sessions', { scheduleMode: 'FREE', startedAt: '2999-01-01T00:00:00Z' })).data.id;
  const started = Date.parse(`${db.prepare('SELECT started_at FROM workout_sessions WHERE id = ?').get(id).started_at.replace(' ', 'T')}Z`);
  assert.ok(Math.abs(Date.now() - started) < 60000);
  await call('DELETE', `/api/sessions/${id}`);
});

test('a session crossing midnight stays active while sets are still being logged', async () => {
  const start = sqlTime(Date.now() - 30 * 36e5);
  const id = db.prepare("INSERT INTO workout_sessions (user_id,schedule_mode,started_at) VALUES (?,'FREE',?)").run(auth.user.id, start).lastInsertRowid;
  await call('POST', `/api/sessions/${id}/logs`, { exerciseId: 'bench', weightKg: 60, reps: 8 });
  const active = (await call('GET', '/api/sessions/active')).data;
  assert.ok(active.sessions.some((item) => item.session.id === id));
  db.prepare('UPDATE workout_logs SET completed_at = ? WHERE session_id = ?').run(start, id);
  await call('GET', '/api/dashboard');
  assert.equal(db.prepare('SELECT status FROM workout_sessions WHERE id = ?').get(id).status, 'COMPLETED');
});

test('an early-morning workout is counted on its local day', async () => {
  const now = new Date();
  const morning = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 30).getTime();
  const id = past(0, [['bench', 60, 8]]);
  db.prepare('UPDATE workout_sessions SET started_at = ?, completed_at = ? WHERE id = ?').run(sqlTime(morning), sqlTime(morning), id);
  const byDay = (await call('GET', '/api/dashboard')).data.weeklyStats.byDay;
  assert.ok(byDay.find((day) => day.day === now.toLocaleDateString('sv')).sessions >= 1);
});

test('groups of another user cannot be modified or linked', async () => {
  await call('POST', '/api/users', { name: 'bob', username: 'bob', password: 'bob-pass-1' });
  const group = (await call('POST', '/api/groups', { name: 'Admin chest' })).data.id;
  const bob = await srv.login('bob', 'bob-pass-1');
  const asBob = (method, url, body) => srv.call(method, url, { token: bob.token, body });
  assert.equal((await asBob('POST', `/api/groups/${group}/exercises`, { exerciseId: 'bench' })).status, 404);
  const routine = (await asBob('POST', '/api/routines', { name: 'Steal', groupIds: [group] })).data;
  assert.equal(routine.groups.length, 0);
  assert.equal((await call('POST', `/api/groups/${group}/exercises`, { exerciseId: 'bench' })).status, 201);
});

test('backup restores into an account whose ids are already taken, without duplicates on re-import', async () => {
  await call('POST', '/api/body-weight', { weight: 70, unit: 'kg' });
  db.prepare('INSERT INTO body_composition_logs (user_id, weight_kg) VALUES (?, 70)').run(auth.user.id);
  const backup = (await call('GET', '/api/backup')).data;
  const carol = (await call('POST', '/api/users', { name: 'carol', username: 'carol', password: 'carol-pass-1' })).data;
  const session = await srv.login('carol', 'carol-pass-1');
  const count = (table) => db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE user_id = ?`).get(session.user.id).n;
  const tables = ['custom_groups', 'workout_sessions', 'workout_logs', 'body_weight_logs', 'body_composition_logs', 'exercise_notes'];
  assert.ok(carol);
  for (let round = 0; round < 2; round += 1) {
    const res = await srv.call('POST', '/api/backup/import', { token: session.token, body: { backup } });
    assert.equal(res.status, 200, JSON.stringify(res.data));
    const expected = tables.map((table) => db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE user_id = ?`).get(auth.user.id).n);
    assert.deepEqual(tables.map(count), expected, `round ${round + 1}`);
  }
});

test('offline-sets returns the last session for every exercise in the groups', async () => {
  const data = (await call('GET', '/api/offline-sets')).data;
  assert.ok(data.bench.previous.length >= 1);
});

test('warm-up sets stay out of the charts, sets keep their order, weights must be numbers', async () => {
  const id = past(3, [['0017', 20, 10], ['bench', 40, 10], ['bench', 60, 5]]);
  db.prepare("UPDATE workout_logs SET set_type = 'warmup' WHERE session_id = ? AND weight_kg = 40").run(id);
  const { exerciseRows } = (await call('GET', '/api/analytics')).data;
  const volume = (rows) => rows.filter((r) => (r.exercise_id ?? r.exerciseId) === 'bench').map((r) => r.volume);
  assert.ok(volume(exerciseRows).includes(300), JSON.stringify(exerciseRows));
  const detail = (await call('GET', `/api/sessions/${id}/detail`)).data;
  assert.ok(JSON.stringify(detail).indexOf('0017') < JSON.stringify(detail).indexOf('bench'));
  for (const weight of ['abc', -1, 0]) assert.equal((await call('POST', '/api/body-weight', { weight, unit: 'kg' })).status, 400);
});
