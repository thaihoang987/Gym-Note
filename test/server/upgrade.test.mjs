import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from './helpers.mjs';

let srv; let admin;
before(async () => { srv = await startServer(); admin = await srv.login(); });
after(async () => { await srv.stop(); });
const call = (method, url, body, token = admin.token) => srv.call(method, url, { token, body });

test('invite link lets a new member set a password once, without seeing other accounts', async () => {
  const made = await call('POST', '/api/members/invite', { name: 'Lan', username: 'lan' });
  assert.ok(made.data.path.startsWith('/?invite='), JSON.stringify(made.data));
  const token = made.data.path.split('=')[1];
  assert.equal((await srv.call('GET', `/api/invite/${token}`)).data.username, 'lan');
  const accepted = await srv.call('POST', `/api/invite/${token}`, { body: { password: 'lan-pass-123' } });
  assert.equal(accepted.status, 200);
  assert.equal((await srv.call('GET', `/api/invite/${token}`)).status, 404);
  assert.equal((await call('GET', '/api/members', undefined, accepted.data.token)).status, 403);
  const boot = await call('GET', '/api/bootstrap', undefined, accepted.data.token);
  assert.deepEqual(boot.data.users.map((u) => u.username), ['lan']);
});

test('the last admin stays, delete needs the name and can be undone, suspend signs out at once', async () => {
  const members = (await call('GET', '/api/members')).data;
  const me = members.find((m) => m.username === 'admin');
  const lan = members.find((m) => m.username === 'lan');
  assert.equal((await call('PATCH', `/api/members/${me.id}`, { role: 'MEMBER' })).status, 400);
  const session = await srv.login('lan', 'lan-pass-123');
  await call('PATCH', `/api/members/${lan.id}`, { disabled: true });
  assert.equal((await call('GET', `/api/groups?userId=${lan.id}`, undefined, session.token)).status, 401);
  await call('PATCH', `/api/members/${lan.id}`, { disabled: false });
  assert.equal((await call('DELETE', `/api/members/${lan.id}`, { confirmName: 'sai' })).status, 400);
  assert.equal((await call('DELETE', `/api/members/${lan.id}`, { confirmName: 'Lan' })).status, 200);
  assert.equal((await srv.call('POST', '/api/login', { body: { username: 'lan', password: 'lan-pass-123' } })).status >= 400, true);
  await call('POST', `/api/members/${lan.id}/restore`, {});
  assert.equal((await srv.call('POST', '/api/login', { body: { username: 'lan', password: 'lan-pass-123' } })).status, 200);
});

test('muscle part overrides are saved per exercise and cleared by an empty list', async () => {
  const { token } = await srv.login();
  const ex = await srv.call('POST', '/api/exercises/custom', { token, body: { name: 'Part test press', target: 'pectorals', equipment: 'barbell' } });
  const put = await srv.call('PUT', `/api/exercises/${ex.data.id}/parts`, { token, body: { parts: ['chest.lower', 'drop table'] } });
  assert.deepEqual(put.data.parts, ['chest.lower']);
  let got = await srv.call('GET', '/api/exercise-parts', { token });
  assert.deepEqual(got.data.overrides[ex.data.id], ['chest.lower']);
  const backup = await srv.call('GET', '/api/backup', { token });
  assert.ok(JSON.stringify(backup.data).includes('exerciseParts'));
  await srv.call('PUT', `/api/exercises/${ex.data.id}/parts`, { token, body: { parts: [] } });
  got = await srv.call('GET', '/api/exercise-parts', { token });
  assert.equal(got.data.overrides[ex.data.id], undefined);
  assert.equal((await srv.call('PUT', '/api/exercises/nope/parts', { token, body: { parts: [] } })).status, 404);
});
