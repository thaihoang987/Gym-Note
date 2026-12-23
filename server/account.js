// Thành viên, nhiều thiết bị, lời mời, nhật ký, sao lưu và nhắc nhở
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const TRASH_DAYS = 30;
const INVITE_DAYS = 7;
const hashToken = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');
const httpError = (status, message) => Object.assign(new Error(message), { status });

export function deviceName(userAgent = '') {
  const ua = String(userAgent);
  const system = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android' : /Windows/.test(ua) ? 'Windows' : /Mac OS/.test(ua) ? 'Mac' : /Linux/.test(ua) ? 'Linux' : '';
  const browser = /Edg\//.test(ua) ? 'Edge' : /Chrome\//.test(ua) ? 'Chrome' : /Firefox\//.test(ua) ? 'Firefox' : /Safari\//.test(ua) ? 'Safari' : '';
  return [system, browser].filter(Boolean).join(' · ') || 'Thiết bị khác';
}

export function installAccountRoutes(app, ctx) {
  const { db, one, all, getUserId, assertAdmin, publicUser, issueToken, hashPassword, newSessionId, closeUserEventStreams, broadcastToUser, backups, reminders, readExportTables, importBackupData, dataDir } = ctx;

  const audit = (actorId, action, targetId, detail = '') => db.prepare('INSERT INTO audit_log (actor_id, action, target_id, detail) VALUES (?, ?, ?, ?)').run(actorId, action, targetId, detail);
  const target = (req) => {
    const user = one('SELECT * FROM users WHERE id = ?', [Number(req.params.id)]);
    if (!user) throw httpError(404, 'Không tìm thấy thành viên');
    return user;
  };
  const admin = (req) => { const id = getUserId(req); assertAdmin(id); return id; };
  const otherAdmins = (userId) => one("SELECT COUNT(*) AS n FROM users WHERE role = 'ADMIN' AND disabled = 0 AND deleted_at IS NULL AND password_hash IS NOT NULL AND id <> ?", [userId]).n;

  function signOut(userId) {
    db.prepare('DELETE FROM user_sessions WHERE user_id = ?').run(userId);
    db.prepare('UPDATE users SET session_id = ? WHERE id = ?').run(`revoked-${newSessionId()}`, userId);
    broadcastToUser(userId, { type: 'session-replaced' });
    closeUserEventStreams(userId);
  }

  function startSession(user, req) {
    const sessionId = newSessionId();
    db.prepare('INSERT INTO user_sessions (sid, user_id, device) VALUES (?, ?, ?)').run(sessionId, user.id, deviceName(req.headers['user-agent']));
    db.prepare('UPDATE users SET session_id = ?, last_login_at = CURRENT_TIMESTAMP WHERE id = ?').run(sessionId, user.id);
    return issueToken({ ...user, session_id: sessionId });
  }

  function makeInvite(userId, kind) {
    const token = crypto.randomBytes(24).toString('base64url');
    db.prepare('DELETE FROM invites WHERE user_id = ?').run(userId);
    db.prepare(`INSERT INTO invites (token_hash, user_id, kind, expires_at) VALUES (?, ?, ?, datetime('now', '+${INVITE_DAYS} days'))`).run(hashToken(token), userId, kind);
    return { path: `/?invite=${token}`, expiresInDays: INVITE_DAYS };
  }

  // Thùng rác: quá 30 ngày mới xoá hẳn
  function purgeTrash() {
    const gone = db.prepare(`DELETE FROM users WHERE deleted_at IS NOT NULL AND deleted_at < datetime('now', '-${TRASH_DAYS} days') RETURNING id`).all();
    // Bản sao lưu riêng của người đã xoá hẳn cũng đi theo
    for (const { id } of gone) fs.rmSync(path.join(dataDir, 'backups', `member-${id}.json`), { force: true });
  }
  purgeTrash();
  setInterval(purgeTrash, 6 * 60 * 60 * 1000).unref();

  const findInvite = (token) => {
    const row = one("SELECT i.kind, u.id, u.name, u.username FROM invites i JOIN users u ON u.id = i.user_id WHERE i.token_hash = ? AND i.expires_at > datetime('now') AND u.disabled = 0 AND u.deleted_at IS NULL", [hashToken(token)]);
    if (!row) throw httpError(404, 'Liên kết đã hết hạn hoặc không còn dùng được');
    return row;
  };
  app.get('/api/invite/:token', (req, res) => {
    const invite = findInvite(req.params.token);
    const locale = one('SELECT locale FROM user_settings WHERE user_id = ?', [invite.id])?.locale;
    res.json({ name: invite.name, username: invite.username, kind: invite.kind, locale });
  });
  app.post('/api/invite/:token', (req, res) => {
    const invite = findInvite(req.params.token);
    const password = String(req.body?.password || '');
    if (password.length < 6) return res.status(400).json({ error: 'Mật khẩu cần ít nhất 6 ký tự' });
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(password), invite.id);
    db.prepare('DELETE FROM invites WHERE user_id = ?').run(invite.id);
    signOut(invite.id);
    audit(invite.id, `password-set:${invite.kind}`, invite.id);
    const user = one('SELECT * FROM users WHERE id = ?', [invite.id]);
    res.json({ user: publicUser(user), token: startSession(user, req) });
  });

  app.get('/api/members', (req, res) => {
    admin(req);
    purgeTrash();
    const rows = all(`
      SELECT u.id, u.name, u.username, u.avatar, u.role, u.disabled, u.deleted_at, u.last_login_at,
        u.password_hash IS NULL AS pending,
        (SELECT MAX(completed_at) FROM workout_sessions WHERE user_id = u.id AND status = 'COMPLETED') AS last_workout_at,
        (SELECT COUNT(*) FROM user_sessions WHERE user_id = u.id) AS devices
      FROM users u ORDER BY u.deleted_at IS NOT NULL, u.id
    `);
    res.json(rows);
  });

  app.post('/api/members/invite', (req, res) => {
    const actor = admin(req);
    const name = String(req.body?.name || '').trim();
    const username = String(req.body?.username || '').trim();
    if (!name || !username) return res.status(400).json({ error: 'Cần tên và tên đăng nhập' });
    if (one('SELECT id FROM users WHERE username = ?', [username])) return res.status(409).json({ error: 'Tên đăng nhập đã tồn tại' });
    const id = db.prepare('INSERT INTO users (name, username, role, avatar) VALUES (?, ?, ?, ?)')
      .run(name, username, req.body.role === 'ADMIN' ? 'ADMIN' : 'MEMBER', name.slice(0, 2).toUpperCase()).lastInsertRowid;
    ctx.createSettings(id, actor);
    audit(actor, 'invite', id, username);
    res.status(201).json({ id, ...makeInvite(id, 'invite') });
  });

  app.post('/api/members/:id/reset', (req, res) => {
    const actor = admin(req);
    const user = target(req);
    audit(actor, 'reset-password', user.id, user.username);
    res.json(makeInvite(user.id, 'reset'));
  });

  app.patch('/api/members/:id', (req, res) => {
    const actor = admin(req);
    const user = target(req);
    const role = req.body.role === undefined ? user.role : (req.body.role === 'ADMIN' ? 'ADMIN' : 'MEMBER');
    const disabled = req.body.disabled === undefined ? user.disabled : (req.body.disabled ? 1 : 0);
    if (user.role === 'ADMIN' && (role !== 'ADMIN' || disabled) && !otherAdmins(user.id)) return res.status(400).json({ error: 'Phải còn ít nhất một quản trị viên' });
    if (user.id === actor && disabled) return res.status(400).json({ error: 'Không thể tự tạm khoá' });
    db.prepare('UPDATE users SET role = ?, disabled = ? WHERE id = ?').run(role, disabled, user.id);
    if (disabled && !user.disabled) signOut(user.id);
    audit(actor, disabled !== user.disabled ? (disabled ? 'suspend' : 'unsuspend') : 'role', user.id, disabled !== user.disabled ? user.username : role);
    res.json({ ok: true });
  });

  app.post('/api/members/:id/signout', (req, res) => {
    const actor = admin(req);
    const user = target(req);
    signOut(user.id);
    audit(actor, 'signout', user.id, user.username);
    res.json({ ok: true });
  });

  function moveToTrash(actor, user, confirmName) {
    if (user.id === actor) throw httpError(400, 'Admin không thể tự xoá chính mình');
    if (user.role === 'ADMIN' && !otherAdmins(user.id)) throw httpError(400, 'Phải còn ít nhất một quản trị viên');
    if (confirmName !== undefined && String(confirmName).trim() !== user.name) throw httpError(400, 'Tên xác nhận chưa đúng');
    db.prepare('UPDATE users SET deleted_at = CURRENT_TIMESTAMP WHERE id = ?').run(user.id);
    signOut(user.id);
    audit(actor, 'delete', user.id, user.username);
  }
  app.delete('/api/members/:id', (req, res) => {
    const actor = admin(req);
    moveToTrash(actor, target(req), String(req.body?.confirmName ?? ''));
    res.json({ ok: true });
  });
  app.delete('/api/users/:id', (req, res) => {
    const actor = admin(req);
    moveToTrash(actor, target(req));
    res.json({ ok: true });
  });
  app.post('/api/members/:id/restore', (req, res) => {
    const actor = admin(req);
    const user = target(req);
    db.prepare('UPDATE users SET deleted_at = NULL WHERE id = ?').run(user.id);
    audit(actor, 'restore', user.id, user.username);
    res.json({ ok: true });
  });

  // Sao lưu từng người: giữ trên máy chủ, quản trị không tải về để không xem được buổi tập của người khác
  const memberBackup = (userId) => path.join(dataDir, 'backups', `member-${userId}.json`);
  app.post('/api/members/:id/backup', (req, res) => {
    const actor = admin(req);
    const user = target(req);
    fs.writeFileSync(memberBackup(user.id), JSON.stringify({ app: 'Gym Note', version: 2, scope: 'user', exportedAt: new Date().toISOString(), data: readExportTables(user.id) }), { mode: 0o600 });
    audit(actor, 'backup', user.id, user.username);
    res.json({ ok: true });
  });
  app.post('/api/members/:id/restore-backup', (req, res) => {
    const actor = admin(req);
    const user = target(req);
    if (!fs.existsSync(memberBackup(user.id))) return res.status(404).json({ error: 'Chưa có bản sao lưu cho người này' });
    backups.snapshot('pre-restore');
    importBackupData(user.id, JSON.parse(fs.readFileSync(memberBackup(user.id), 'utf8')));
    audit(actor, 'restore-backup', user.id, user.username);
    res.json({ ok: true });
  });

  app.get('/api/members/audit', (req, res) => {
    admin(req);
    res.json(all(`
      SELECT a.id, a.at, a.action, a.detail, actor.name AS actor, t.name AS target
      FROM audit_log a LEFT JOIN users actor ON actor.id = a.actor_id LEFT JOIN users t ON t.id = a.target_id
      ORDER BY a.id DESC LIMIT 100
    `));
  });

  // Thiết bị của chính mình
  app.post('/api/devices/signout-others', (req, res) => {
    const userId = getUserId(req);
    const current = req.authSessionId || '';
    db.prepare('DELETE FROM user_sessions WHERE user_id = ? AND sid <> ?').run(userId, current);
    if (current) db.prepare('UPDATE users SET session_id = ? WHERE id = ?').run(current, userId);
    closeUserEventStreams(userId);
    res.json({ ok: true });
  });

  app.get('/api/backups/status', (req, res) => res.json(backups.status()));

  const settingsOf = (userId) => one('SELECT * FROM user_settings WHERE user_id = ?', [userId]);
  app.get('/api/push/key', (req, res) => res.json({ publicKey: reminders.publicKey }));
  app.post('/api/push/subscribe', (req, res) => {
    const sub = req.body?.subscription;
    if (!/^https:\/\//.test(sub?.endpoint || '') || !sub?.keys?.p256dh || !sub?.keys?.auth) return res.status(400).json({ error: 'Invalid subscription' });
    db.prepare(`INSERT INTO push_subscriptions (user_id, endpoint, keys_json) VALUES (?, ?, ?)
      ON CONFLICT(endpoint) DO UPDATE SET user_id = excluded.user_id, keys_json = excluded.keys_json`).run(getUserId(req), sub.endpoint, JSON.stringify(sub.keys));
    res.json({ ok: true });
  });
  app.post('/api/push/unsubscribe', (req, res) => {
    db.prepare('DELETE FROM push_subscriptions WHERE user_id = ? AND endpoint = ?').run(getUserId(req), String(req.body?.endpoint || ''));
    res.json({ ok: true });
  });
  app.post('/api/push/test', async (req, res, next) => {
    try {
      const userId = getUserId(req);
      res.json({ sent: await reminders.test(userId, settingsOf(userId)?.locale) });
    } catch (error) { next(error); }
  });
  app.get('/api/push/preview', (req, res) => res.json(reminders.preview(settingsOf(getUserId(req)))));
}
