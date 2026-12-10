// Hỗ trợ đồng bộ offline phía server:
//  - mã lỗi có cấu trúc (`code`) cho mọi phản hồi lỗi
//  - idempotency theo header X-Op-Id (replay trả đúng phản hồi đã lưu)
//  - id do client sinh: `c:<uuid>` dùng được thay id số trong path/body, resolve ở đây
import crypto from 'node:crypto';

export const SCHEMA_VERSION = 1;

const OP_ID_PATTERN = /^[A-Za-z0-9_-]{8,80}$/;
const CLIENT_ID_PATTERN = /^[A-Za-z0-9_-]{8,80}$/;
const OP_TTL_DAYS = 30;
// Chỉ lưu phản hồi mang tính xác định; 5xx và lỗi tạm thời thì để client thử lại
const STORABLE_STATUS = (status) => status < 500 && status !== 401 && status !== 408 && status !== 429;

export function codeForStatus(status) {
  if (status === 400 || status === 422) return 'VALIDATION';
  if (status === 401) return 'UNAUTHORIZED';
  if (status === 403) return 'FORBIDDEN';
  if (status === 404) return 'NOT_FOUND';
  if (status === 409) return 'CONFLICT';
  if (status === 429) return 'RATE_LIMITED';
  if (status >= 500) return 'INTERNAL';
  return 'ERROR';
}

// Thêm `code` vào mọi phản hồi lỗi dạng { error } nếu chưa có
export function installErrorCodes(app) {
  app.use((req, res, next) => {
    const originalJson = res.json.bind(res);
    res.json = (body) => {
      if (res.statusCode >= 400 && body && typeof body === 'object' && !Array.isArray(body) && body.error && !body.code) {
        body = { ...body, code: codeForStatus(res.statusCode) };
      }
      return originalJson(body);
    };
    next();
  });
}

export function pruneAppliedOps(db) {
  try {
    db.prepare(`DELETE FROM applied_ops WHERE created_at < datetime('now', ?)`).run(`-${OP_TTL_DAYS} days`);
  } catch {}
}

// Phải gắn SAU middleware xác thực (cần req.authUserId)
export function installOpIdempotency(app, db) {
  const find = db.prepare('SELECT status, response FROM applied_ops WHERE user_id = ? AND op_id = ?');
  const insert = db.prepare('INSERT OR IGNORE INTO applied_ops (user_id, op_id, method, path, status, response) VALUES (?, ?, ?, ?, ?, ?)');
  app.use('/api', (req, res, next) => {
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
    const opId = String(req.headers['x-op-id'] || '');
    const userId = Number(req.authUserId || 0);
    if (!opId || !userId) return next();
    if (!OP_ID_PATTERN.test(opId)) return res.status(400).json({ error: 'Invalid X-Op-Id' });
    const done = find.get(userId, opId);
    if (done) {
      res.setHeader('X-Op-Replayed', '1');
      let body = {};
      try { body = done.response ? JSON.parse(done.response) : {}; } catch {}
      return res.status(done.status).json(body);
    }
    const originalJson = res.json.bind(res);
    res.json = (body) => {
      try {
        if (STORABLE_STATUS(res.statusCode)) {
          insert.run(userId, opId, req.method, String(req.originalUrl || req.url).slice(0, 300), res.statusCode, JSON.stringify(body ?? {}));
        }
      } catch {}
      return originalJson(body);
    };
    next();
  });
}

// ── id do client sinh ─────────────────────────────────────────────────────────
// Bảng client_refs ánh xạ (user, clientId) -> (kind, row_id). `kind` trùng tên segment trong URL.
const SEGMENT_KIND = {
  groups: 'groups',
  routines: 'routines',
  sessions: 'sessions',
  'schedule-rules': 'rules',
  'body-weight': 'bodyweight',
  logs: 'logs'
};
// Body: key -> kind
const BODY_KEY_KIND = { groupId: 'groups', routineId: 'routines', sessionId: 'sessions' };
const BODY_ARRAY_KEY_KIND = { groupIds: 'groups', routineIds: 'routines' };

export function isClientRef(value) {
  return typeof value === 'string' && value.startsWith('c:');
}

export function newClientRefStore(db) {
  const insert = db.prepare('INSERT OR REPLACE INTO client_refs (user_id, client_id, kind, row_id) VALUES (?, ?, ?, ?)');
  const find = db.prepare('SELECT row_id, kind FROM client_refs WHERE user_id = ? AND client_id = ?');
  const findLog = db.prepare('SELECT id FROM workout_logs WHERE user_id = ? AND (client_id = ? OR client_id = ?)');
  return {
    validClientId(value) { return typeof value === 'string' && CLIENT_ID_PATTERN.test(value); },
    remember(userId, clientId, kind, rowId) {
      if (!this.validClientId(clientId)) return;
      insert.run(Number(userId), clientId, kind, Number(rowId));
    },
    // Trả về id dòng nếu clientId đã được dùng cho `kind` này
    lookup(userId, clientId, kind) {
      const row = find.get(Number(userId), clientId);
      return row && row.kind === kind ? row.row_id : null;
    },
    resolve(userId, ref, kind) {
      if (!isClientRef(ref)) return ref;
      const clientId = ref.slice(2);
      if (kind === 'logs') {
        const log = findLog.get(Number(userId), clientId, `${userId}:${clientId}`);
        if (log) return log.id;
      }
      const row = find.get(Number(userId), clientId);
      return row && row.kind === kind ? row.row_id : null;
    }
  };
}

// Viết lại `c:<uuid>` thành id số trong path và body trước khi vào route. Gắn SAU xác thực.
export function installClientRefResolver(app, store) {
  app.use('/api', (req, res, next) => {
    const userId = Number(req.authUserId || 0);
    if (!userId) return next();
    const notFound = () => res.status(404).json({ error: 'Reference not found' });

    if (req.url.includes('c:') || req.url.includes('c%3A')) {
      const [pathPart, query] = req.url.split('?');
      const segments = pathPart.split('/');
      let failed = false;
      for (let i = 1; i < segments.length; i += 1) {
        let value = segments[i];
        try { value = decodeURIComponent(value); } catch {}
        if (!isClientRef(value)) continue;
        const kind = SEGMENT_KIND[segments[i - 1]];
        const id = kind ? store.resolve(userId, value, kind) : null;
        if (id == null) { failed = true; break; }
        segments[i] = String(id);
      }
      if (failed) return notFound();
      req.url = segments.join('/') + (query !== undefined ? `?${query}` : '');
    }

    const body = req.body;
    if (body && typeof body === 'object' && !Array.isArray(body)) {
      for (const [key, kind] of Object.entries(BODY_KEY_KIND)) {
        if (isClientRef(body[key])) {
          const id = store.resolve(userId, body[key], kind);
          if (id == null) return notFound();
          body[key] = id;
        }
      }
      for (const [key, kind] of Object.entries(BODY_ARRAY_KEY_KIND)) {
        if (Array.isArray(body[key]) && body[key].some(isClientRef)) {
          const mapped = body[key].map((value) => (isClientRef(value) ? store.resolve(userId, value, kind) : value));
          if (mapped.some((value) => value == null)) return notFound();
          body[key] = mapped;
        }
      }
    }
    next();
  });
}

export function newSessionId() {
  return crypto.randomBytes(16).toString('hex');
}
