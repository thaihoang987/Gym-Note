import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from './helpers.mjs';

let srv;
before(async () => { srv = await startServer(); });
after(async () => { await srv.stop(); });

test('health reports schemaVersion', async () => {
  const r = await srv.call('GET', '/api/health');
  assert.equal(r.status, 200);
  assert.equal(r.data.schemaVersion, 1);
});

test('error responses carry structured codes', async () => {
  assert.equal((await srv.call('GET', '/api/groups?userId=1')).data.code, 'UNAUTHORIZED');
  const { token } = await srv.login();
  const missing = await srv.call('POST', '/api/sessions/999999/logs', { token, body: { exerciseId: 'x', weightKg: 1, reps: 1 } });
  assert.equal(missing.data.code, 'NOT_FOUND');
  const invalid = await srv.call('POST', '/api/groups', { token, body: {} });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.data.code, 'VALIDATION');
});

test('several devices stay signed in until one signs the others out', async () => {
  const a = await srv.login();
  assert.equal((await srv.call('GET', '/api/groups?userId=1', { token: a.token })).status, 200);
  const b = await srv.login();
  assert.equal((await srv.call('GET', '/api/groups?userId=1', { token: a.token })).status, 200);
  await srv.call('POST', '/api/devices/signout-others', { token: b.token, body: {} });
  const old = await srv.call('GET', '/api/groups?userId=1', { token: a.token });
  assert.equal(old.status, 401);
  assert.equal(old.data.code, 'SESSION_REPLACED');
  assert.equal((await srv.call('GET', '/api/groups?userId=1', { token: b.token })).status, 200);
});

test('X-Op-Id makes a write idempotent and replays the stored response', async () => {
  const { token } = await srv.login();
  const headers = { 'X-Op-Id': 'op-group-0001' };
  const first = await srv.call('POST', '/api/groups', { token, headers, body: { name: 'Push' } });
  const second = await srv.call('POST', '/api/groups', { token, headers, body: { name: 'Push' } });
  assert.equal(first.status, 201);
  assert.equal(second.status, 201);
  assert.equal(second.data.id, first.data.id);
  assert.equal(second.headers.get('x-op-replayed'), '1');
  const groups = await srv.call('GET', '/api/groups?userId=1', { token });
  assert.equal(groups.data.filter((g) => g.name === 'Push').length, 1);
});

test('a deterministic 4xx is stored and replayed too', async () => {
  const { token } = await srv.login();
  const headers = { 'X-Op-Id': 'op-bad-0001' };
  const a = await srv.call('POST', '/api/groups', { token, headers, body: {} });
  const b = await srv.call('POST', '/api/groups', { token, headers, body: { name: 'Would now be valid' } });
  assert.equal(a.status, 400);
  assert.equal(b.status, 400);
  assert.equal(b.headers.get('x-op-replayed'), '1');
});

test('clientId makes creation idempotent even with a different op id', async () => {
  const { token } = await srv.login();
  const a = await srv.call('POST', '/api/groups', { token, body: { name: 'Legs', clientId: 'grp-legs-0001' } });
  const b = await srv.call('POST', '/api/groups', { token, body: { name: 'Legs', clientId: 'grp-legs-0001' } });
  assert.equal(b.data.id, a.data.id);
  assert.equal(b.data.reused, true);
});

test('c:<clientId> references work in paths and bodies', async () => {
  const { token } = await srv.login();
  const g = await srv.call('POST', '/api/groups', { token, body: { name: 'Pull', clientId: 'grp-pull-0001' } });
  const r = await srv.call('POST', '/api/routines', { token, body: { name: 'PPL', clientId: 'rt-ppl-00001', groupIds: ['c:grp-pull-0001'] } });
  assert.equal(r.status, 201);
  assert.deepEqual((r.data.groups || []).map((x) => x.id), [g.data.id]);

  const patched = await srv.call('PATCH', '/api/groups/c:grp-pull-0001', { token, body: { name: 'Pull day' } });
  assert.equal(patched.status, 200);

  const rule = await srv.call('POST', '/api/schedule-rules', { token, body: { clientId: 'rule-mon-0001', routineId: 'c:rt-ppl-00001', mode: 'FIXED', dayOfWeek: 1 } });
  assert.equal(rule.status, 201);
  assert.ok(rule.data.id);
  assert.equal((await srv.call('DELETE', '/api/schedule-rules/c:rule-mon-0001?userId=1', { token })).status, 200);

  const s = await srv.call('POST', '/api/sessions', { token, body: { clientId: 'ses-0000001', groupId: 'c:grp-pull-0001', scheduleMode: 'FREE' } });
  assert.equal(s.status, 201);
  const ex = await srv.call('POST', '/api/exercises/custom', { token, body: { name: 'Test curl', target: 'biceps', equipment: 'dumbbell' } });
  assert.equal(ex.status, 201);
  const log = await srv.call('POST', '/api/sessions/c:ses-0000001/logs', { token, body: { exerciseId: ex.data.id, weightKg: 20, reps: 10, clientId: 'log-0000001' } });
  assert.equal(log.status, 201);
  const done = await srv.call('POST', '/api/sessions/c:ses-0000001/complete', { token, body: {} });
  assert.equal(done.status, 200);
});

test('unknown client reference answers 404 NOT_FOUND', async () => {
  const { token } = await srv.login();
  const path = await srv.call('PATCH', '/api/groups/c:does-not-exist-1', { token, body: { name: 'x' } });
  assert.equal(path.status, 404);
  assert.equal(path.data.code, 'NOT_FOUND');
  const body = await srv.call('POST', '/api/routines', { token, body: { name: 'x', groupIds: ['c:does-not-exist-1'] } });
  assert.equal(body.status, 404);
});

test('session reuse keeps the new clientId pointing at the running session', async () => {
  const { token } = await srv.login();
  await srv.call('POST', '/api/groups', { token, body: { name: 'Core', clientId: 'grp-core-0001' } });
  const first = await srv.call('POST', '/api/sessions', { token, body: { clientId: 'ses-core-0001', groupId: 'c:grp-core-0001' } });
  const second = await srv.call('POST', '/api/sessions', { token, body: { clientId: 'ses-core-0002', groupId: 'c:grp-core-0001' } });
  assert.equal(second.data.id, first.data.id);
  const ex = await srv.call('POST', '/api/exercises/custom', { token, body: { name: 'Plank test', target: 'abs', equipment: 'body weight' } });
  const log = await srv.call('POST', '/api/sessions/c:ses-core-0002/logs', { token, body: { exerciseId: ex.data.id, weightKg: 0, reps: 30 } });
  assert.equal(log.status, 201);
});
