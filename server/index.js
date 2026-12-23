import cors from 'cors';
import ExcelJS from 'exceljs';
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import { authVersion, dataDir, db, getExerciseTranslation, hashPassword, importHasaneyldrmDataset, migrate, publicExercise, rootDir, uploadDir, verifyPassword } from './db.js';
import { distanceBucket, normalizeLogTemplate, templateDefaultMetrics, templateHasReps, templateHasWeight, templatePrimaryChain } from '../shared/logTemplates.js';
import { compareProgress, isAssistedExercise, isWarmup, normalizeLoadDirection } from '../shared/progress.js';
import { BODY_COMPOSITION_METRIC_DEFS } from '../shared/bodyCompositionMetrics.js';
import { ocrBodyCompositionImage } from './ocr.js';
import { installAccountRoutes, deviceName } from './account.js';
import { createBackups } from './backups.js';
import { createReminders } from './reminders.js';
import { SCHEMA_VERSION, installClientRefResolver, installErrorCodes, installOpIdempotency, newClientRefStore, newSessionId, pruneAppliedOps } from './offlineSupport.js';

const app = express();
const port = process.env.PORT || 3001;
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const logDir = path.join(dataDir, 'logs');
const serverLogPath = path.join(logDir, 'server.log');
app.set('trust proxy', true);

fs.mkdirSync(logDir, { recursive: true });

function writeServerLog(level, message, meta = {}) {
  const entry = {
    time: new Date().toISOString(),
    level,
    message,
    ...meta
  };
  fs.appendFile(serverLogPath, `${JSON.stringify(entry)}\n`, (error) => {
    if (error) console.error('Failed to write server log', error);
  });
}

process.on('uncaughtException', (error) => {
  writeServerLog('fatal', error.message, { stack: error.stack });
  console.error(error);
});

process.on('unhandledRejection', (reason) => {
  const error = reason instanceof Error ? reason : new Error(String(reason));
  writeServerLog('error', error.message, { stack: error.stack, type: 'unhandledRejection' });
  console.error(error);
});

migrate();
if (db.prepare('SELECT COUNT(*) AS total FROM exercises').get().total === 0) {
  try {
    const count = importHasaneyldrmDataset();
    console.log(`Imported ${count} exercises from hasaneyldrm dataset.`);
  } catch (error) {
    // Không có dataset (vd môi trường test): vẫn chạy, danh mục bài tập để trống
    console.warn(`Skipped exercise dataset import: ${error.message}`);
  }
}
pruneAppliedOps(db);
setInterval(() => pruneAppliedOps(db), 6 * 60 * 60 * 1000).unref();

app.use(cors());
installErrorCodes(app);
app.use(express.json({ limit: '200mb' }));
// Tên file ảnh đã có mã riêng nên điện thoại được giữ 30 ngày, không phải hỏi lại từng ảnh
app.use('/media', express.static(path.join(rootDir, 'hasaneyldrm-exercises-dataset'), { maxAge: '30d', immutable: true }));
app.use('/uploads', express.static(uploadDir, { maxAge: '30d', immutable: true }));

// ── Xác thực bằng token ký HMAC ───────────────────────────────────────────────
// Token = base64url({ u: userId, v: authVersion }) + '.' + HMAC. authVersion đổi khi đổi mật khẩu
// nên token cũ tự vô hiệu. Danh tính chỉ lấy từ token, KHÔNG tin userId do client gửi.
function loadAuthSecret() {
  if (process.env.AUTH_SECRET) return process.env.AUTH_SECRET;
  const file = path.join(dataDir, 'auth-secret');
  try {
    const existing = fs.readFileSync(file, 'utf8').trim();
    if (existing.length >= 32) return existing;
  } catch {}
  const created = crypto.randomBytes(48).toString('hex');
  try { fs.writeFileSync(file, created, { mode: 0o600 }); } catch {}
  return created;
}
const AUTH_SECRET = loadAuthSecret();
const signAuth = (body) => crypto.createHmac('sha256', AUTH_SECRET).update(body).digest('base64url');

function issueToken(user) {
  const payload = { u: user.id, v: authVersion(user.password_hash) };
  if (user.session_id) payload.s = user.session_id;
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${body}.${signAuth(body)}`;
}

// Trả về { userId } nếu hợp lệ, hoặc { code } (UNAUTHORIZED | SESSION_REPLACED)
function verifyToken(token) {
  if (typeof token !== 'string') return { code: 'UNAUTHORIZED' };
  const [body, sig] = token.split('.');
  if (!body || !sig) return { code: 'UNAUTHORIZED' };
  const expected = signAuth(body);
  if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return { code: 'UNAUTHORIZED' };
  let payload;
  try { payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); } catch { return { code: 'UNAUTHORIZED' }; }
  const user = one('SELECT id, password_hash, session_id, disabled, deleted_at FROM users WHERE id = ?', [Number(payload?.u)]);
  if (!user || user.disabled || user.deleted_at || authVersion(user.password_hash) !== payload.v) return { code: 'UNAUTHORIZED' };
  // Nhiều thiết bị cùng đăng nhập được; "đăng xuất thiết bị" xoá phiên trong user_sessions.
  // Token cũ chưa có `s` chỉ còn dùng được khi chưa ai đăng nhập lại (user.session_id còn NULL).
  if (payload.s ? !one('SELECT 1 AS ok FROM user_sessions WHERE sid = ? AND user_id = ?', [payload.s, user.id]) : user.session_id) return { code: 'SESSION_REPLACED' };
  return { userId: user.id, sessionId: payload.s || '' };
}

const PUBLIC_API_PATHS = new Set(['/api/login', '/api/health']);
app.use('/api', (req, res, next) => {
  const fullPath = `/api${req.path}`.replace(/\/+$/, '');
  if (PUBLIC_API_PATHS.has(fullPath) || fullPath.startsWith('/api/invite/') || req.method === 'OPTIONS') return next();
  const header = String(req.headers.authorization || '');
  const token = header.startsWith('Bearer ') ? header.slice(7) : (req.headers['x-auth-token'] || req.query.token);
  const verified = verifyToken(String(token || ''));
  if (!verified.userId) {
    const message = verified.code === 'SESSION_REPLACED' ? 'Tài khoản đang được dùng ở thiết bị khác' : 'Unauthorized';
    return res.status(401).json({ error: message, code: verified.code });
  }
  req.authUserId = verified.userId;
  req.authSessionId = verified.sessionId;
  next();
});
installOpIdempotency(app, db);
const clientRefs = newClientRefStore(db);
const backups = createBackups({ db, dataDir, log: (level, message) => writeServerLog(level, message) });
const reminders = createReminders({ db, dataDir, log: (level, message) => writeServerLog(level, message) });
installClientRefResolver(app, clientRefs);

// Giới hạn đăng nhập sai: 8 lần / 10 phút cho mỗi (IP, tên đăng nhập)
const loginFailures = new Map();
const LOGIN_WINDOW_MS = 10 * 60 * 1000;
const LOGIN_MAX_FAILS = 8;
function loginKey(req) { return `${req.ip}|${String(req.body?.username || '').trim().toLowerCase()}`; }
function loginBlocked(key) {
  const entry = loginFailures.get(key);
  if (!entry) return false;
  if (Date.now() - entry.first > LOGIN_WINDOW_MS) { loginFailures.delete(key); return false; }
  return entry.count >= LOGIN_MAX_FAILS;
}
function loginFailed(key) {
  const entry = loginFailures.get(key);
  if (!entry || Date.now() - entry.first > LOGIN_WINDOW_MS) loginFailures.set(key, { count: 1, first: Date.now() });
  else entry.count += 1;
}

// ── SSE live sync ─────────────────────────────────────────────────────────────
const sseClients = new Map(); // userId -> Set<res>

function broadcastToUser(userId, event) {
  const clients = sseClients.get(Number(userId));
  if (!clients || clients.size === 0) return;
  const data = `data: ${JSON.stringify(event)}\n\n`;
  for (const res of clients) { try { res.write(data); } catch {} }
}

function closeUserEventStreams(userId) {
  const clients = sseClients.get(Number(userId));
  if (!clients) return;
  for (const res of clients) { try { res.end(); } catch {} }
  sseClients.delete(Number(userId));
}

// Middleware: broadcast 'refresh' sau mọi write API thành công
app.use((req, res, next) => {
  if (req.method === 'GET' || req.method === 'OPTIONS') return next();
  const originalJson = res.json.bind(res);
  res.json = (body) => {
    originalJson(body);
    if (res.statusCode < 400) {
      const userId = getUserId(req);
      broadcastToUser(userId, { type: 'refresh', method: req.method, path: req.path });
    }
  };
  next();
});
// ─────────────────────────────────────────────────────────────────────────────

function getUserId(req) {
  // Chỉ dùng danh tính đã xác thực từ token (middleware phía trên)
  return Number(req.authUserId || 0);
}

// id do client sinh (clientId trong body): gửi lại cùng clientId không tạo bản ghi trùng
function clientIdOf(req) {
  const value = req.body?.clientId;
  return clientRefs.validClientId(value) ? value : null;
}
function reuseByClientId(req, res, kind, table, userId) {
  const clientId = clientIdOf(req);
  if (!clientId) return false;
  const rowId = clientRefs.lookup(userId, clientId, kind);
  if (rowId == null || !one(`SELECT id FROM ${table} WHERE id = ? AND user_id = ?`, [rowId, userId])) return false;
  res.json({ id: rowId, reused: true });
  return true;
}

// Giờ do client gửi (thao tác làm khi offline, gửi lên sau). Trả về 'YYYY-MM-DD HH:MM:SS' UTC như
// CURRENT_TIMESTAMP, hoặc null nếu không có/không hợp lệ/ở tương lai/quá cũ.
function clientTime(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(value)) return null;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return null;
  const now = Date.now();
  if (ms > now + 5 * 60 * 1000 || ms < now - 365 * 24 * 60 * 60 * 1000) return null;
  return new Date(Math.min(ms, now)).toISOString().slice(0, 19).replace('T', ' ');
}

function ownedId(table, id, userId) {
  const value = Number(id);
  return value && one(`SELECT id FROM ${table} WHERE id = ? AND user_id = ?`, [value, userId]) ? value : null;
}

// Các bài mà số kg là mức trợ lực (JSON id, dùng với json_each để loại khỏi tổng khối lượng tạ)
function assistedExerciseIds(userId) {
  return all(`
    SELECT DISTINCT e.id, e.name, en.load_direction
    FROM workout_logs wl
    JOIN exercises e ON e.id = wl.exercise_id
    LEFT JOIN exercise_notes en ON en.user_id = wl.user_id AND en.exercise_id = wl.exercise_id
    WHERE wl.user_id = ?
  `, [userId]).filter((row) => isAssistedExercise(row, row.load_direction || 'auto')).map((row) => row.id);
}
const LOAD_VOLUME_SQL = 'CASE WHEN wl.set_type = \'warmup\' OR wl.exercise_id IN (SELECT value FROM json_each(?)) THEN 0 ELSE wl.weight_kg * wl.reps END';

function one(sql, params = []) {
  return db.prepare(sql).get(...params);
}

function all(sql, params = []) {
  return db.prepare(sql).all(...params);
}

function assetUrl(value) {
  if (!value) return null;
  if (String(value).startsWith('/')) return value;
  return `/media/${value}`;
}

function publicUserWithSettings(userId) {
  const user = one('SELECT * FROM users WHERE id = ?', [userId]);
  return publicUser(user);
}

function requireBody(fields, body) {
  for (const field of fields) {
    if (body[field] === undefined || body[field] === null || body[field] === '') {
      const error = new Error(`Missing field: ${field}`);
      error.status = 400;
      throw error;
    }
  }
}

const METRIC_KEYS = new Set(['duration_seconds', 'duration_unit', 'distance', 'distance_unit', 'weight_kg', 'weight_unit', 'metric_reps', 'extra_duration_seconds', 'extra_duration_unit', 'extra_distance', 'extra_distance_unit', 'extra_weight_kg', 'extra_weight_unit', 'extra_metric_reps', 'side', 'extra_side', 'speed', 'pace', 'calories', 'heart_rate', 'incline', 'resistance', 'level', 'steps', 'rpe', 'rounds', 'custom', 'floors', 'cadence', 'watts', 'strides', 'spm']);

function safeJsonParse(value, fallback) {
  try {
    if (value === null || value === undefined || value === '') return fallback;
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function normalizeMetricSchema(value, template = null) {
  const source = Array.isArray(value) ? value : safeJsonParse(value, []);
  if (!Array.isArray(source)) return [];
  // A template's own primary fields (templateDefaultMetrics) are never valid entries in the
  // user-added metric schema — enforced here too, not just in the client UI, so the primary/secondary
  // boundary holds even for requests that bypass the normal "Add metric" flow.
  const primaryKeys = template ? new Set(templateDefaultMetrics(template)) : new Set();
  return [...new Set(source.map((item) => String(item || '').trim()).filter((item) => item && (METRIC_KEYS.has(item) || item.startsWith('custom:')) && !primaryKeys.has(item)))].slice(0, 12);
}

function normalizeWeightMode(value, fallback = 'KG') {
  const mode = String(value || fallback || 'KG').toUpperCase();
  return ['KG', 'LB', 'MANUAL'].includes(mode) ? mode : 'KG';
}

function normalizeWeightUnit(value, fallback = 'kg') {
  const unit = String(value || fallback || 'kg').toLowerCase();
  return ['kg', 'lb'].includes(unit) ? unit : 'kg';
}

function normalizeDurationUnit(value, fallback = 'sec') {
  const unit = String(value || fallback || 'sec').toLowerCase();
  return ['sec', 'min'].includes(unit) ? unit : 'sec';
}

function normalizeDistanceUnit(value, fallback = 'km') {
  const unit = String(value || fallback || 'km').toLowerCase();
  return ['km', 'mile', 'm'].includes(unit) ? unit : 'km';
}

function normalizeInputOptions(value, fallback = {}) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : safeJsonParse(value, {});
  const baseTemplate = fallback.template || {};
  const normalized = {
    template: {
      weightMode: normalizeWeightMode(source?.template?.weightMode, baseTemplate.weightMode || 'KG'),
      manualUnit: normalizeWeightUnit(source?.template?.manualUnit, baseTemplate.manualUnit || 'kg'),
      durationUnit: normalizeDurationUnit(source?.template?.durationUnit, baseTemplate.durationUnit || 'sec'),
      distanceUnit: normalizeDistanceUnit(source?.template?.distanceUnit, baseTemplate.distanceUnit || 'km')
    },
    metrics: {}
  };
  const fallbackMetrics = fallback.metrics || {};
  const sourceMetrics = source?.metrics && typeof source.metrics === 'object' ? source.metrics : {};
  const metricKeys = new Set([...Object.keys(fallbackMetrics), ...Object.keys(sourceMetrics)].filter((key) => METRIC_KEYS.has(key) || key.startsWith('custom:')));
  for (const key of metricKeys) {
    const item = sourceMetrics[key] || {};
    const fallbackItem = fallbackMetrics[key] || {};
    normalized.metrics[key] = {
      weightMode: normalizeWeightMode(item.weightMode, fallbackItem.weightMode || normalized.template.weightMode),
      manualUnit: normalizeWeightUnit(item.manualUnit, fallbackItem.manualUnit || normalized.template.manualUnit),
      durationUnit: normalizeDurationUnit(item.durationUnit, fallbackItem.durationUnit || normalized.template.durationUnit),
      distanceUnit: normalizeDistanceUnit(item.distanceUnit, fallbackItem.distanceUnit || normalized.template.distanceUnit)
    };
  }
  return normalized;
}

function normalizeMetrics(value) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : safeJsonParse(value, {});
  const metrics = {};
  for (const [key, raw] of Object.entries(source || {})) {
    const cleanKey = String(key || '').trim();
    if (!cleanKey || (!METRIC_KEYS.has(cleanKey) && !cleanKey.startsWith('custom:'))) continue;
    if (raw === '' || raw === null || raw === undefined) continue;
    if (['duration_unit', 'distance_unit', 'weight_unit', 'extra_duration_unit', 'extra_distance_unit', 'extra_weight_unit', 'side', 'extra_side', 'custom'].includes(cleanKey) || cleanKey.startsWith('custom:')) {
      metrics[cleanKey] = String(raw).slice(0, 80);
    } else {
      const numeric = Number(raw);
      if (Number.isFinite(numeric)) metrics[cleanKey] = numeric;
    }
  }
  return metrics;
}

function logRow(row) {
  if (!row) return row;
  const metrics = normalizeMetrics(row.metrics_json || row.metrics || {});
  return { ...row, metrics, metrics_json: JSON.stringify(metrics) };
}

function estimateOneRepMax(weightKg, reps) {
  const weight = Number(weightKg || 0);
  const repCount = Number(reps || 0);
  if (weight <= 0 || repCount <= 0) return 0;
  return weight * (1 + repCount / 30);
}

function higherPr(current, candidate) {
  if (!candidate || !Number.isFinite(Number(candidate.value)) || Number(candidate.value) <= 0) return current;
  if (!current || Number(candidate.value) > Number(current.value || 0)) return candidate;
  return current;
}

const LOWER_IS_BETTER_METRIC_KEYS = new Set(['pace']);

function lowerPr(current, candidate) {
  if (!candidate || !Number.isFinite(Number(candidate.value)) || Number(candidate.value) <= 0) return current;
  if (!current || Number(candidate.value) < Number(current.value || Infinity)) return candidate;
  return current;
}

function prBase(row, value, extra = {}) {
  return {
    value: Number(value || 0),
    logId: row.id,
    sessionId: row.session_id,
    setIndex: row.set_index,
    completedAt: row.completed_at,
    ...extra
  };
}

// Kỷ lục của bài trợ lực: mức trợ lực thấp nhất, bằng nhau thì nhiều reps hơn. 0 kg là hợp lệ (tự làm hoàn toàn).
function assistPr(rows) {
  let best = null;
  for (const row of rows) {
    const weightKg = Number(row.weight_kg || 0);
    const reps = Number(row.reps || 0);
    if (reps <= 0) continue;
    if (!best || weightKg < best.value || (weightKg === best.value && reps > best.reps)) {
      best = prBase(row, weightKg, { kind: 'assist', unit: row.weight_unit || 'kg', reps });
    }
  }
  return best;
}

function buildPrStats(rows = [], template = 'strength', assisted = false) {
  const stats = { template: {}, metrics: {}, metricOneRm: null, paceByDistance: {} };
  rows = rows.filter((row) => !isWarmup(row));
  for (const raw of rows) {
    const row = logRow(raw);
    const metrics = row.metrics || {};
    const weightKg = Number(row.weight_kg || 0);
    const reps = Number(row.reps || 0);
    const oneRm = estimateOneRepMax(weightKg, reps);
    const volume = weightKg * reps;
    const distance = Number(metrics.distance || 0);
    const seconds = Number(metrics.duration_seconds || 0);
    const metricWeightKg = Number(metrics.extra_weight_kg || 0);
    const metricReps = Number(metrics.extra_metric_reps || 0);
    const metricDistance = Number(metrics.extra_distance || 0);
    const metricSeconds = Number(metrics.extra_duration_seconds || 0);
    const metricOneRm = estimateOneRepMax(metricWeightKg, metricReps);

    if (oneRm > 0) stats.template.oneRm = higherPr(stats.template.oneRm, prBase(row, oneRm, { kind: 'one_rm', weightKg, reps }));
    if (weightKg > 0) stats.template.weight = higherPr(stats.template.weight, prBase(row, weightKg, { kind: 'weight', unit: row.weight_unit || 'kg' }));
    if (reps > 0) stats.template.reps = higherPr(stats.template.reps, prBase(row, reps, { kind: 'reps' }));
    if (volume > 0) stats.template.volume = higherPr(stats.template.volume, prBase(row, volume, { kind: 'volume', weightKg, reps }));
    if (distance > 0) stats.template.distance = higherPr(stats.template.distance, prBase(row, distance, { kind: 'distance', unit: metrics.distance_unit || 'km' }));
    if (seconds > 0) stats.template.duration = higherPr(stats.template.duration, prBase(row, seconds, { kind: 'duration', unit: metrics.duration_unit || 'sec' }));
    if (distance > 0 && seconds > 0) {
      stats.template.pace = lowerPr(stats.template.pace, prBase(row, seconds / distance, { kind: 'pace', distance, seconds }));
      const bucket = distanceBucket(distance);
      stats.paceByDistance[bucket] = lowerPr(stats.paceByDistance[bucket], prBase(row, seconds / distance, { kind: 'pace', distance, seconds, bucket }));
    }

    if (metricWeightKg > 0) stats.metrics.weight_kg = higherPr(stats.metrics.weight_kg, prBase(row, metricWeightKg, { kind: 'metric_weight', unit: metrics.extra_weight_unit || 'kg' }));
    if (metricReps > 0) stats.metrics.metric_reps = higherPr(stats.metrics.metric_reps, prBase(row, metricReps, { kind: 'metric_reps' }));
    if (metricOneRm > 0) stats.metricOneRm = higherPr(stats.metricOneRm, prBase(row, metricOneRm, { kind: 'metric_one_rm', weightKg: metricWeightKg, reps: metricReps, unit: metrics.extra_weight_unit || 'kg' }));
    if (metricDistance > 0) stats.metrics.distance = higherPr(stats.metrics.distance, prBase(row, metricDistance, { kind: 'metric_distance', unit: metrics.extra_distance_unit || 'km' }));
    if (metricSeconds > 0) stats.metrics.duration_seconds = higherPr(stats.metrics.duration_seconds, prBase(row, metricSeconds, { kind: 'metric_duration', unit: metrics.extra_duration_unit || 'sec' }));
    if (metricDistance > 0 && metricSeconds > 0) stats.metrics.pace = lowerPr(stats.metrics.pace, prBase(row, metricSeconds / metricDistance, { kind: 'metric_pace', distance: metricDistance, seconds: metricSeconds }));

    for (const [key, value] of Object.entries(metrics)) {
      if (['weight_kg', 'weight_unit', 'metric_reps', 'distance', 'distance_unit', 'duration_seconds', 'duration_unit', 'extra_weight_kg', 'extra_weight_unit', 'extra_metric_reps', 'extra_distance', 'extra_distance_unit', 'extra_duration_seconds', 'extra_duration_unit'].includes(key)) continue;
      const numeric = Number(value);
      if (!Number.isFinite(numeric)) continue;
      // 'pace' is lower-is-better (seconds/km), same as the derived pace above — keep the comparison direction consistent
      // whether the value came from a manually-entered pace metric or the extra_distance/extra_duration_seconds calculation.
      const pick = LOWER_IS_BETTER_METRIC_KEYS.has(key) ? lowerPr : higherPr;
      stats.metrics[key] = pick(stats.metrics[key], prBase(row, numeric, { kind: `metric_${key}` }));
    }
  }

  stats.primary = null;
  if (assisted && templateHasWeight(template)) {
    stats.primary = assistPr(rows);
    return stats;
  }
  for (const kind of templatePrimaryChain(template)) {
    const value = kind.startsWith('metrics:') ? stats.metrics[kind.slice('metrics:'.length)] : stats.template[kind];
    if (value) { stats.primary = value; break; }
  }
  return stats;
}

function saveUploadedDataUrl(dataUrl, prefix) {
  if (!dataUrl) return null;
  if (typeof dataUrl === 'string' && dataUrl.startsWith('/uploads/')) return dataUrl;
  const match = String(dataUrl).match(/^data:(image\/(?:png|jpe?g|gif|webp));base64,(.+)$/i);
  if (!match) {
    const error = new Error('File upload không hợp lệ');
    error.status = 400;
    throw error;
  }
  const ext = match[1].split('/')[1].replace('jpeg', 'jpg');
  const bytes = Buffer.from(match[2], 'base64');
  if (bytes.length > 8 * 1024 * 1024) {
    const error = new Error('Ảnh/GIF tối đa 8MB');
    error.status = 400;
    throw error;
  }
  const dir = path.join(uploadDir, 'exercises');
  fs.mkdirSync(dir, { recursive: true });
  const filename = `${prefix}-${Date.now()}-${Math.random().toString(16).slice(2)}.${ext}`;
  fs.writeFileSync(path.join(dir, filename), bytes);
  return `/uploads/exercises/${filename}`;
}

function htmlEscape(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function xmlEscape(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

const crcTable = Array.from({ length: 256 }, (_, index) => {
  let value = index;
  for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  return value >>> 0;
});

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function zipStored(files) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const file of files) {
    const name = Buffer.from(file.name);
    const data = Buffer.isBuffer(file.data) ? file.data : Buffer.from(file.data);
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, name, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, name);
    offset += local.length + name.length + data.length;
  }
  const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);
  return Buffer.concat([...localParts, ...centralParts, end]);
}

function buildXlsx(headers, rows) {
  const sheetRows = [headers.map(([, label]) => label), ...rows.map((row) => headers.map(([key]) => row[key] ?? ''))];
  const cell = (value) => {
    if (typeof value === 'number' && Number.isFinite(value)) return `<c><v>${value}</v></c>`;
    return `<c t="inlineStr"><is><t>${xmlEscape(value)}</t></is></c>`;
  };
  const sheetData = sheetRows.map((row, index) => `<row r="${index + 1}">${row.map(cell).join('')}</row>`).join('');
  const sheet = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${sheetData}</sheetData></worksheet>`;
  const workbook = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Workout Log" sheetId="1" r:id="rId1"/></sheets></workbook>`;
  const workbookRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`;
  const rootRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`;
  const types = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>`;
  return zipStored([
    { name: '[Content_Types].xml', data: types },
    { name: '_rels/.rels', data: rootRels },
    { name: 'xl/workbook.xml', data: workbook },
    { name: 'xl/_rels/workbook.xml.rels', data: workbookRels },
    { name: 'xl/worksheets/sheet1.xml', data: sheet }
  ]);
}

function htmlUnescape(value) {
  return String(value ?? '')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function splitDateTime(value) {
  if (!value) return { date: '', time: '' };
  const text = String(value).replace('T', ' ');
  const [date, time = ''] = text.split(' ');
  return { date, time: time.slice(0, 8) };
}

function makeExcelRow(index, type, title, detail, dateTime, data = {}, fields = {}) {
  const { date, time } = splitDateTime(dateTime);
  return {
    stt: index,
    date,
    time,
    type,
    title,
    detail,
    ...fields,
    json: JSON.stringify(data)
  };
}

function readExportTables(userId) {
  return {
    user: one('SELECT id, username, name, avatar, role, created_at FROM users WHERE id = ?', [userId]),
    settings: one('SELECT * FROM user_settings WHERE user_id = ?', [userId]),
    customExercises: all('SELECT * FROM exercises WHERE custom_user_id = ? AND is_custom = 1 ORDER BY name', [userId]),
    groups: all('SELECT * FROM custom_groups WHERE user_id = ? ORDER BY order_index, id', [userId]),
    groupExercises: all('SELECT ge.* FROM group_exercises ge JOIN custom_groups cg ON cg.id = ge.group_id WHERE cg.user_id = ? ORDER BY ge.group_id, ge.order_index', [userId]),
    routines: all('SELECT * FROM routines WHERE user_id = ? ORDER BY order_index, id', [userId]),
    routineGroups: all('SELECT rg.* FROM routine_groups rg JOIN routines r ON r.id = rg.routine_id WHERE r.user_id = ? ORDER BY rg.routine_id, rg.order_index', [userId]),
    scheduleRules: all('SELECT * FROM routine_schedule_rules WHERE user_id = ? ORDER BY mode, day_of_week, order_index', [userId]),
    sessions: all(`
      SELECT ws.*, r.name AS routine_name, cg.name AS group_name
      FROM workout_sessions ws
      LEFT JOIN routines r ON r.id = ws.routine_id
      LEFT JOIN custom_groups cg ON cg.id = ws.group_id
      WHERE ws.user_id = ?
      ORDER BY ws.started_at
    `, [userId]),
    logs: all(`
      SELECT wl.*, e.name AS exercise_name
      FROM workout_logs wl
      JOIN exercises e ON e.id = wl.exercise_id
      WHERE wl.user_id = ?
      ORDER BY wl.completed_at, wl.session_id, wl.set_index
    `, [userId]),
    exerciseNotes: all('SELECT * FROM exercise_notes WHERE user_id = ? ORDER BY exercise_id', [userId]),
    bodyWeights: all('SELECT * FROM body_weight_logs WHERE user_id = ? ORDER BY logged_at', [userId]),
    bodyCompositions: all('SELECT * FROM body_composition_logs WHERE user_id = ? ORDER BY logged_at', [userId]),
    bodyMetricRanges: all('SELECT * FROM body_metric_ranges WHERE user_id = ?', [userId]),
    manualSets: all('SELECT * FROM exercise_set_manual WHERE user_id = ? ORDER BY exercise_id, set_index', [userId]),
    exerciseParts: all('SELECT * FROM exercise_parts WHERE user_id = ?', [userId]),
    uploads: readUserUploadedFiles(userId)
  };
}

function tableRows(table, where = '', params = []) {
  return all(`SELECT * FROM ${table}${where ? ` ${where}` : ''}`, params);
}

function tableColumns(table) {
  return all(`PRAGMA table_info(${table})`).map((column) => column.name);
}

function insertRows(table, rows = []) {
  const columns = tableColumns(table);
  for (const row of rows || []) {
    const keys = Object.keys(row || {}).filter((key) => columns.includes(key) && /^[a-z0-9_]+$/i.test(key));
    if (!keys.length) continue;
    db.prepare(`INSERT OR REPLACE INTO ${table} (${keys.map((key) => `"${key}"`).join(', ')}) VALUES (${keys.map((key) => `@${key}`).join(', ')})`).run(row);
  }
}

function mimeForFile(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.gif') return 'image/gif';
  if (ext === '.webp') return 'image/webp';
  return 'application/octet-stream';
}

function readUploadedFiles() {
  const files = [];
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, item.name);
      if (item.isDirectory()) {
        walk(fullPath);
      } else if (item.isFile()) {
        const relativePath = path.relative(uploadDir, fullPath).replace(/\\/g, '/');
        files.push({
          path: relativePath,
          mime: mimeForFile(fullPath),
          base64: fs.readFileSync(fullPath).toString('base64')
        });
      }
    }
  };
  walk(uploadDir);
  return files;
}

function uploadedPathFromUrl(value) {
  const text = String(value || '');
  if (!text.startsWith('/uploads/')) return null;
  return text.slice('/uploads/'.length).replace(/\\/g, '/');
}

function readUploadFileByRelativePath(relativePath) {
  const clean = String(relativePath || '').replace(/\\/g, '/');
  if (!clean || clean.includes('..') || path.isAbsolute(clean)) return null;
  const fullPath = path.join(uploadDir, clean);
  if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) return null;
  return {
    path: clean,
    mime: mimeForFile(fullPath),
    base64: fs.readFileSync(fullPath).toString('base64')
  };
}

function readUserUploadedFiles(userId) {
  const paths = new Set();
  const user = one('SELECT avatar FROM users WHERE id = ?', [userId]);
  const avatarPath = uploadedPathFromUrl(user?.avatar);
  if (avatarPath) paths.add(avatarPath);
  for (const exercise of all('SELECT image_path, gif_path FROM exercises WHERE custom_user_id = ? AND is_custom = 1', [userId])) {
    const imagePath = uploadedPathFromUrl(exercise.image_path);
    const gifPath = uploadedPathFromUrl(exercise.gif_path);
    if (imagePath) paths.add(imagePath);
    if (gifPath) paths.add(gifPath);
  }
  for (const row of all('SELECT photo_path FROM body_composition_logs WHERE user_id = ? AND photo_path IS NOT NULL', [userId])) {
    const photoPath = uploadedPathFromUrl(row.photo_path);
    if (photoPath) paths.add(photoPath);
  }
  return [...paths].map(readUploadFileByRelativePath).filter(Boolean);
}

function restoreUploadedFiles(files = []) {
  for (const file of files || []) {
    const relativePath = String(file.path || '').replace(/\\/g, '/');
    if (!relativePath || relativePath.includes('..') || path.isAbsolute(relativePath)) continue;
    const targetPath = path.join(uploadDir, relativePath);
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.writeFileSync(targetPath, Buffer.from(String(file.base64 || ''), 'base64'));
  }
}

function readAdminExportTables() {
  const adminIds = all("SELECT id FROM users WHERE role = 'ADMIN' ORDER BY id").map((user) => user.id);
  const adminData = adminIds.map((adminId) => ({ userId: adminId, data: readExportTables(adminId) }));
  return {
    users: all('SELECT id, username, name, password_hash, role, created_at FROM users ORDER BY id'),
    adminData,
    uploads: [...new Map(adminData.flatMap((item) => item.data.uploads || []).map((file) => [file.path, file])).values()]
  };
}

function excelRowsForUser(userId) {
  return all(`
    SELECT
      e.name AS exercise_name,
      COALESCE(e.target, e.body_part, e.muscle_group, 'Khác') AS muscle_group,
      date(wl.completed_at, 'localtime') AS log_date,
      wl.set_index,
      wl.weight_kg AS kg,
      wl.weight_kg * 2.2046226218 AS lb,
      wl.reps AS reps,
      COALESCE(en.note, '') AS note
    FROM workout_logs wl
    JOIN exercises e ON e.id = wl.exercise_id
    LEFT JOIN exercise_notes en ON en.user_id = wl.user_id AND en.exercise_id = wl.exercise_id
    WHERE wl.user_id = ?
    ORDER BY muscle_group, e.name, log_date, wl.set_index, wl.id
  `, [userId]).map((row) => ({
    exerciseName: row.exercise_name,
    date: row.log_date,
    sets: row.set_index,
    kg: row.kg === null ? '' : Number(row.kg).toFixed(1),
    lb: row.lb === null ? '' : Number(row.lb).toFixed(1),
    reps: row.reps,
    note: row.note,
    muscleGroup: row.muscle_group
  }));
}

function parseExcelHtmlRows(content) {
  const rowMatches = [...String(content || '').matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)];
  if (rowMatches.length < 2) return [];
  const headerCells = [...rowMatches[0][1].matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)].map((match) => htmlUnescape(match[1].replace(/<[^>]+>/g, '')).trim());
  return rowMatches.slice(1).map((row) => {
    const cells = [...row[1].matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)].map((match) => htmlUnescape(match[1].replace(/<[^>]+>/g, '')).trim());
    return Object.fromEntries(headerCells.map((header, index) => [header, cells[index] || '']));
  });
}

function importExcelRows(userId, rows) {
  const settingColumns = new Set(all('PRAGMA table_info(user_settings)').map((column) => column.name));
  const payloads = rows.map((row) => {
    try {
      return row['Dữ liệu JSON'] ? { type: row['Loại dữ liệu'], data: JSON.parse(row['Dữ liệu JSON']) } : null;
    } catch {
      return null;
    }
  }).filter(Boolean);
  const counts = {};
  const bump = (key) => { counts[key] = (counts[key] || 0) + 1; };
  const tx = db.transaction(() => {
    for (const { type, data } of payloads) {
      if (type === 'Cài đặt') {
        const columns = Object.keys(data).filter((key) => key !== 'user_id' && settingColumns.has(key) && /^[a-z0-9_]+$/i.test(key));
        if (columns.length) {
          db.prepare(`UPDATE user_settings SET ${columns.map((key) => `"${key}" = ?`).join(', ')} WHERE user_id = ?`).run(...columns.map((key) => data[key]), userId);
          bump(type);
        }
      } else if (type === 'Người dùng') {
        db.prepare('UPDATE users SET name = ?, username = COALESCE(?, username), avatar = COALESCE(?, avatar) WHERE id = ?').run(data.name || data.username || 'User', data.username || null, data.avatar || null, userId);
        bump(type);
      } else if (type === 'Bài tập riêng') {
        db.prepare(`
          INSERT OR REPLACE INTO exercises (
            id, name, category, body_part, equipment, target, muscle_group,
            secondary_muscles_json, instructions_en, instruction_steps_json,
            image_path, gif_path, custom_user_id, is_custom, is_hidden, custom_icon, display_media, source_created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)
        `).run(
          data.id, data.name, data.category || 'custom', data.body_part, data.equipment, data.target, data.muscle_group,
          data.secondary_muscles_json || '[]', data.instructions_en || '', data.instruction_steps_json || '[]',
          data.image_path || null, data.gif_path || null, userId, data.is_hidden ? 1 : 0, data.custom_icon || '🏋️', data.display_media || 'auto', data.source_created_at || null
        );
        bump(type);
      } else if (type === 'Group bài tập') {
        db.prepare('INSERT OR REPLACE INTO custom_groups (id, user_id, name, icon, color_hex, order_index, is_superset, superset_rounds, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(data.id, userId, data.name, data.icon, data.color_hex, data.order_index || data.id || 1, data.is_superset || 0, data.superset_rounds || 1, data.created_at);
        bump(type);
      } else if (type === 'Bài trong group') {
        db.prepare('INSERT OR REPLACE INTO group_exercises (id, group_id, exercise_id, icon, order_index) VALUES (?, ?, ?, ?, ?)').run(data.id, data.group_id, data.exercise_id, data.icon, data.order_index);
        bump(type);
      } else if (type === 'Group buổi tập') {
        db.prepare('INSERT OR REPLACE INTO routines (id, user_id, name, color_hex, order_index, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(data.id, userId, data.name, data.color_hex, data.order_index || data.id || 1, data.created_at);
        bump(type);
      } else if (type === 'Group bài trong buổi') {
        db.prepare('INSERT OR REPLACE INTO routine_groups (id, routine_id, group_id, order_index, is_superset, superset_rounds) VALUES (?, ?, ?, ?, ?, ?)').run(data.id, data.routine_id, data.group_id, data.order_index, data.is_superset || 0, data.superset_rounds || 1);
        bump(type);
      } else if (type === 'Lịch tập') {
        db.prepare('INSERT OR REPLACE INTO routine_schedule_rules (id, user_id, routine_id, mode, day_of_week, order_index) VALUES (?, ?, ?, ?, ?, ?)').run(data.id, userId, data.routine_id, data.mode, data.day_of_week, data.order_index);
        bump(type);
      } else if (type === 'Buổi tập') {
        db.prepare('INSERT OR REPLACE INTO workout_sessions (id, user_id, routine_id, group_id, schedule_mode, status, started_at, completed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(data.id, userId, data.routine_id, data.group_id, data.schedule_mode, data.status, data.started_at, data.completed_at);
        bump(type);
      } else if (type === 'Set tập') {
        db.prepare('INSERT OR REPLACE INTO workout_logs (id, session_id, user_id, exercise_id, set_index, weight_kg, weight_unit, reps, metrics_json, completed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(data.id, data.session_id, userId, data.exercise_id, data.set_index, data.weight_kg, data.weight_unit || 'kg', data.reps, JSON.stringify(normalizeMetrics(data.metrics_json || data.metrics || {})), data.completed_at);
        bump(type);
      } else if (type === 'Ghi chú bài tập') {
        const restoredTemplate = normalizeLogTemplate(data.log_template || 'strength');
        db.prepare('INSERT OR REPLACE INTO exercise_notes (user_id, exercise_id, note, target_sets, weight_mode, manual_weight_kg, default_reps, default_weight_kg, log_template, metric_schema_json, input_options_json, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(userId, data.exercise_id, data.note || '', data.target_sets || 3, data.weight_mode || 'KG', data.manual_weight_kg ?? null, data.default_reps ?? null, data.default_weight_kg ?? null, restoredTemplate, JSON.stringify(normalizeMetricSchema(data.metric_schema_json || data.metricSchema || [], restoredTemplate)), JSON.stringify(normalizeInputOptions(data.input_options_json || data.inputOptions || {})), data.updated_at);
        bump(type);
      } else if (type === 'Cân nặng cơ thể') {
        db.prepare('INSERT OR REPLACE INTO body_weight_logs (id, user_id, weight, unit, logged_at) VALUES (?, ?, ?, ?, ?)').run(data.id, userId, data.weight, data.unit || 'kg', data.logged_at);
        bump(type);
      }
    }
  });
  tx();
  return counts;
}

function getRoutine(routineId, userId) {
  const routine = one('SELECT * FROM routines WHERE id = ? AND user_id = ?', [routineId, userId]);
  if (!routine) return null;

  const groups = all(`
    SELECT cg.*, rg.id AS routine_group_id, rg.order_index AS routine_group_order, rg.is_superset AS routine_is_superset, rg.superset_rounds AS routine_superset_rounds
    FROM routine_groups rg
    JOIN custom_groups cg ON cg.id = rg.group_id
    WHERE rg.routine_id = ?
    ORDER BY rg.order_index, cg.name
  `, [routineId]).map((group) => ({
    ...group,
    routineGroupId: group.routine_group_id,
    isSuperset: Boolean(group.routine_is_superset || group.is_superset),
    supersetRounds: Math.max(1, Number((group.routine_is_superset ? group.routine_superset_rounds : group.superset_rounds) || group.routine_superset_rounds || 1)),
    exercises: getGroupExercises(group.id)
  }));

  return {
    id: routine.id,
    userId: routine.user_id,
    name: routine.name,
    colorHex: routine.color_hex,
    groups,
    exercises: groups.flatMap((group) => group.exercises.map((exercise) => ({
      ...exercise,
      groupName: group.name,
      groupId: group.id,
      routineGroupId: group.routineGroupId,
      isSuperset: group.isSuperset,
      supersetRounds: group.supersetRounds
    })))
  };
}

function getGroupExercises(groupId) {
  return all(`
    SELECT e.*, ge.order_index, ge.icon AS group_icon
    FROM group_exercises ge
    JOIN exercises e ON e.id = ge.exercise_id
    WHERE ge.group_id = ?
    ORDER BY ge.order_index, e.name
  `, [groupId]).map((row) => ({ ...publicExercise(row), icon: row.group_icon || '🏋️' }));
}

function cleanupEmptyRoutines(userId) {
  db.prepare(`
    DELETE FROM routine_schedule_rules
    WHERE user_id = ?
      AND routine_id IN (
        SELECT id
        FROM routines
        WHERE user_id = ?
          AND id NOT IN (SELECT DISTINCT routine_id FROM routine_groups)
      )
  `).run(userId, userId);
  db.prepare(`
    DELETE FROM routines
    WHERE user_id = ?
      AND id NOT IN (SELECT DISTINCT routine_id FROM routine_groups)
  `).run(userId);
}

function getTodayDow() {
  const jsDay = new Date().getDay();
  return jsDay === 0 ? 6 : jsDay - 1;
}

// `date.toISOString().slice(0, 10)` reads the date back in UTC — for a `date` built from local
// year/month/day (as getWeekStartIso does below), that silently reinterprets local midnight through
// the server's own timezone offset, landing on the wrong calendar day whenever TZ is anything but
// UTC (e.g. a positive offset like Asia/Ho_Chi_Minh rolls local midnight back to the previous UTC
// day). This reads the LOCAL date components directly instead, so the string always matches what
// the server's own clock considers "today" regardless of its configured TZ.
function localIsoDate(date) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

// Tính ISO date của ngày đầu chu kỳ tuần hiện tại theo resetDay (0=Mon..6=Sun)
function getWeekStartIso(resetDay = 0) {
  const today = new Date();
  const dow = getTodayDow(); // 0=Mon..6=Sun
  const reset = Math.max(0, Math.min(6, Number(resetDay) || 0));
  // diff = số ngày từ resetDay đến hôm nay (mod 7)
  const diff = (dow - reset + 7) % 7;
  const start = new Date(today.getFullYear(), today.getMonth(), today.getDate() - diff);
  return localIsoDate(start);
}

// completed_at lưu UTC. Mốc tuần là ngày giờ địa phương (hoặc ISO UTC của lần reset tay),
// đổi sang chuỗi UTC 'YYYY-MM-DD HH:MM:SS' để so sánh đúng.
function sqlBoundary(value) {
  if (!value) return value;
  const text = String(value);
  let date;
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    const [y, m, d] = text.split('-').map(Number);
    date = new Date(y, m - 1, d);
  } else {
    date = new Date(text);
  }
  if (Number.isNaN(date.getTime())) return text;
  return date.toISOString().slice(0, 19).replace('T', ' ');
}

function addDaysIso(value, days) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  date.setDate(date.getDate() + Number(days || 0));
  return date.toISOString().slice(0, 10);
}

// Lấy danh sách routine + count completed trong tuần hiện tại
function getRollingWeeklyStatus(userId) {
  const settings = one('SELECT * FROM user_settings WHERE user_id = ?', [userId]);
  const resetDay = Number(settings?.weekly_reset_day || 0);
  const naturalStart = getWeekStartIso(resetDay);
  const manualReset = settings?.weekly_last_reset_at || null;
  // Lấy mốc gần nhất (manual reset luôn ưu tiên nếu đứng sau natural week start)
  const weekStartIso = manualReset && String(manualReset) > naturalStart ? String(manualReset) : naturalStart;
  const weekEndIso = addDaysIso(weekStartIso, 7);
  // Lấy list routine_ids từ rolling rules (giữ ngữ nghĩa cũ)
  const rules = all(`
    SELECT routine_id FROM routine_schedule_rules
    WHERE user_id = ? AND mode = 'ROLLING'
    ORDER BY order_index
  `, [userId]);
  return rules.map((rule) => {
    const routine = getRoutine(rule.routine_id, userId);
    if (!routine) return null;
    // 1) Sessions tập trực tiếp routine này (routine_id match)
    const directRow = one(`
      SELECT COUNT(*) AS n FROM workout_sessions
      WHERE user_id = ? AND routine_id = ? AND status = 'COMPLETED'
        AND completed_at >= ?
        AND completed_at < ?
    `, [userId, rule.routine_id, sqlBoundary(weekStartIso), sqlBoundary(weekEndIso)]);
    const directCount = Number(directRow?.n || 0);
    // 2) Coverage qua group sessions: với mỗi group thuộc routine,
    //    đếm số session COMPLETED có group_id đó trong tuần.
    //    Số "bouts" routine được cover = min(các group count).
    let groupCoverage = 0;
    const groups = routine.groups || [];
    if (groups.length > 0) {
      const counts = groups.map((g) => {
        const r = one(`
          SELECT COUNT(*) AS n FROM workout_sessions
          WHERE user_id = ? AND group_id = ? AND status = 'COMPLETED'
            AND completed_at >= ?
            AND completed_at < ?
        `, [userId, g.id, sqlBoundary(weekStartIso), sqlBoundary(weekEndIso)]);
        return Number(r?.n || 0);
      });
      groupCoverage = Math.min(...counts);
    }
    // 3) Stats buổi tập trong tuần này (sets, volume)
    const thisWeekStats = one(`
      SELECT
        COUNT(DISTINCT ws.id) AS sessions,
        COALESCE(SUM(wl.reps), 0) AS total_reps,
        COALESCE(COUNT(wl.id), 0) AS total_sets,
        COALESCE(SUM(wl.weight_kg * wl.reps), 0) AS volume_kg,
        COALESCE(MAX(wl.weight_kg), 0) AS max_weight
      FROM workout_sessions ws
      LEFT JOIN workout_logs wl ON wl.session_id = ws.id AND wl.user_id = ws.user_id
      WHERE ws.user_id = ? AND ws.routine_id = ? AND ws.status = 'COMPLETED'
        AND ws.completed_at >= ? AND ws.completed_at < ?
    `, [userId, rule.routine_id, sqlBoundary(weekStartIso), sqlBoundary(weekEndIso)]);

    // 4) Stats tuần trước để tính tăng/giảm
    const prevWeekStart = addDaysIso(weekStartIso, -7);
    const prevWeekStats = one(`
      SELECT
        COALESCE(SUM(wl.weight_kg * wl.reps), 0) AS volume_kg,
        COALESCE(COUNT(wl.id), 0) AS total_sets
      FROM workout_sessions ws
      LEFT JOIN workout_logs wl ON wl.session_id = ws.id AND wl.user_id = ws.user_id
      WHERE ws.user_id = ? AND ws.routine_id = ? AND ws.status = 'COMPLETED'
        AND ws.completed_at >= ? AND ws.completed_at < ?
    `, [userId, rule.routine_id, sqlBoundary(prevWeekStart), sqlBoundary(weekStartIso)]);

    const thisVolume = Number(thisWeekStats?.volume_kg || 0);
    const prevVolume = Number(prevWeekStats?.volume_kg || 0);
    const volumeDiff = prevVolume > 0 ? Math.round(((thisVolume - prevVolume) / prevVolume) * 100) : null;

    // 5) Per-exercise breakdown trong tuần này
    const exerciseBreakdown = all(`
      SELECT
        e.id AS exercise_id,
        e.name AS exercise_name,
        COALESCE(e.gif_path, e.image_path) AS image_path,
        COUNT(wl.id) AS total_sets,
        COALESCE(SUM(wl.reps), 0) AS total_reps,
        COALESCE(SUM(wl.weight_kg * wl.reps), 0) AS volume_kg,
        COALESCE(MAX(wl.weight_kg), 0) AS max_weight
      FROM workout_logs wl
      JOIN exercises e ON e.id = wl.exercise_id
      JOIN workout_sessions ws ON ws.id = wl.session_id
      WHERE wl.user_id = ? AND ws.routine_id = ? AND ws.status = 'COMPLETED'
        AND ws.completed_at >= ? AND ws.completed_at < ?
      GROUP BY e.id
      ORDER BY volume_kg DESC
    `, [userId, rule.routine_id, sqlBoundary(weekStartIso), sqlBoundary(weekEndIso)]).map((row) => ({
      id: row.exercise_id,
      name: row.exercise_name,
      imageUrl: row.image_path ? `/media/${row.image_path}` : null,
      totalSets: Number(row.total_sets || 0),
      totalReps: Number(row.total_reps || 0),
      volumeKg: Math.round(Number(row.volume_kg || 0)),
      maxWeight: Number(row.max_weight || 0)
    }));

    return {
      ...routine,
      completedCount: directCount + groupCoverage,
      directCount,
      groupCoverage,
      weekStartIso,
      weekEndIso,
      weekStats: {
        sessions: Number(thisWeekStats?.sessions || 0),
        totalSets: Number(thisWeekStats?.total_sets || 0),
        totalReps: Number(thisWeekStats?.total_reps || 0),
        volumeKg: Math.round(thisVolume),
        maxWeight: Number(thisWeekStats?.max_weight || 0),
        volumeDiffPct: volumeDiff,
        prevVolumeKg: Math.round(prevVolume),
        exercises: exerciseBreakdown
      }
    };
  }).filter(Boolean);
}

function getWeeklyWindow(userId) {
  const settings = one('SELECT * FROM user_settings WHERE user_id = ?', [userId]);
  const resetDay = Number(settings?.weekly_reset_day || 0);
  const weekStartIso = getWeekStartIso(resetDay);
  const weekEndIso = addDaysIso(weekStartIso, 7);
  return { weekStartIso, weekEndIso, resetDay };
}

function getWeeklyStats(userId) {
  const week = getWeeklyWindow(userId);
  const assistedIds = JSON.stringify(assistedExerciseIds(userId));
  const rows = all(`
    SELECT
      ws.id,
      ws.routine_id,
      ws.group_id,
      ws.schedule_mode,
      ws.started_at,
      ws.completed_at,
      CAST((julianday(ws.completed_at) - julianday(ws.started_at)) * 86400 AS INTEGER) AS duration_seconds,
      COALESCE(r.name, cg.name, 'Free workout') AS activity_name,
      r.name AS routine_name,
      cg.name AS group_name,
      COUNT(wl.id) AS sets,
      COUNT(DISTINCT wl.exercise_id) AS exercises,
      COALESCE(SUM(wl.reps), 0) AS reps,
      COALESCE(SUM(${LOAD_VOLUME_SQL}), 0) AS volume,
      (
        SELECT COALESCE(e.gif_path, e.image_path)
        FROM workout_logs wl2
        JOIN exercises e ON e.id = wl2.exercise_id
        WHERE wl2.session_id = ws.id
        ORDER BY wl2.set_index ASC, wl2.id ASC
        LIMIT 1
      ) AS image_path
    FROM workout_sessions ws
    LEFT JOIN routines r ON r.id = ws.routine_id
    LEFT JOIN custom_groups cg ON cg.id = ws.group_id
    LEFT JOIN workout_logs wl ON wl.session_id = ws.id
    WHERE ws.user_id = ? AND ws.status = 'COMPLETED'
      AND ws.completed_at >= ?
      AND ws.completed_at < ?
    GROUP BY ws.id
    ORDER BY ws.completed_at DESC
  `, [assistedIds, userId, sqlBoundary(week.weekStartIso), sqlBoundary(week.weekEndIso)]).map((row) => ({
    ...row,
    imageUrl: assetUrl(row.image_path),
    duration_minutes: formatMinutes(row.duration_seconds)
  }));

  const byActivityMap = new Map();
  for (const row of rows) {
    const name = row.activity_name || row.routine_name || row.group_name || 'Free workout';
    const current = byActivityMap.get(name) || {
      name,
      sessions: 0,
      sets: 0,
      exercises: 0,
      minutes: 0,
      reps: 0,
      volume: 0,
      imageUrl: row.imageUrl || ''
    };
    current.sessions += 1;
    current.sets += Number(row.sets || 0);
    current.exercises += Number(row.exercises || 0);
    current.minutes += Number(row.duration_minutes || 0);
    current.reps += Number(row.reps || 0);
    current.volume += Number(row.volume || 0);
    if (!current.imageUrl && row.imageUrl) current.imageUrl = row.imageUrl;
    if (!current.sessionIds) current.sessionIds = [];
    current.sessionIds.push(row.id);
    byActivityMap.set(name, current);
  }

  // Per-exercise breakdown per activity
  for (const [, item] of byActivityMap) {
    if (!item.sessionIds?.length) continue;
    const placeholders = item.sessionIds.map(() => '?').join(',');
    const exRows = all(`
      SELECT e.id, e.name, e.target, e.muscle_group, e.secondary_muscles_json,
        COALESCE(e.gif_path, e.image_path) AS image_path,
        COUNT(wl.id) AS total_sets,
        COALESCE(SUM(wl.reps), 0) AS total_reps,
        COALESCE(SUM(${LOAD_VOLUME_SQL}), 0) AS volume_kg,
        COALESCE(MAX(wl.weight_kg), 0) AS max_weight
      FROM workout_logs wl
      JOIN exercises e ON e.id = wl.exercise_id
      WHERE wl.session_id IN (${placeholders}) AND wl.user_id = ?
      GROUP BY e.id
      ORDER BY volume_kg DESC
    `, [assistedIds, ...item.sessionIds, userId]).map((r) => ({
      id: r.id, name: r.name,
      target: r.target,
      muscleGroup: r.muscle_group,
      secondaryMuscles: JSON.parse(r.secondary_muscles_json || '[]'),
      imageUrl: assetUrl(r.image_path),
      totalSets: Number(r.total_sets || 0),
      totalReps: Number(r.total_reps || 0),
      volumeKg: Math.round(Number(r.volume_kg || 0)),
      maxWeight: Number(r.max_weight || 0)
    }));
    item.exercises_detail = exRows;
    item.volume = Math.round(item.volume || 0);
    delete item.sessionIds;
  }

  const byDay = Array.from({ length: 7 }, (_, index) => {
    // completed_at lưu UTC: phải đổi sang ngày địa phương, nếu không buổi tập sáng sớm (UTC+7) rơi vào hôm trước
    const [year, month, date] = week.weekStartIso.split('-').map(Number);
    const day = localIsoDate(new Date(year, month - 1, date + index));
    const dayRows = rows.filter((row) => row.completed_at && localIsoDate(new Date(`${row.completed_at.replace(' ', 'T')}Z`)) === day);
    return {
      day,
      sessions: dayRows.length,
      sets: dayRows.reduce((sum, row) => sum + Number(row.sets || 0), 0),
      exercises: dayRows.reduce((sum, row) => sum + Number(row.exercises || 0), 0),
      minutes: dayRows.reduce((sum, row) => sum + Number(row.duration_minutes || 0), 0),
      images: dayRows.map((row) => row.imageUrl).filter(Boolean).slice(0, 4)
    };
  });

  return {
    ...week,
    totalSessions: rows.length,
    totalSets: rows.reduce((sum, row) => sum + Number(row.sets || 0), 0),
    totalExercises: rows.reduce((sum, row) => sum + Number(row.exercises || 0), 0),
    totalMinutes: rows.reduce((sum, row) => sum + Number(row.duration_minutes || 0), 0),
    totalReps: rows.reduce((sum, row) => sum + Number(row.reps || 0), 0),
    totalVolume: Math.round(rows.reduce((sum, row) => sum + Number(row.volume || 0), 0)),
    activities: rows.slice(0, 12),
    byActivity: [...byActivityMap.values()].sort((a, b) => b.sessions - a.sessions || b.sets - a.sets).slice(0, 8),
    byDay
  };
}

function publicUser(user) {
  return user ? { id: user.id, name: user.name, username: user.username, avatar: user.avatar, role: user.role, authVersion: authVersion(user.password_hash) } : null;
}

function assertAdmin(userId) {
  const user = one('SELECT role FROM users WHERE id = ?', [userId]);
  if (!user || user.role !== 'ADMIN') {
    const error = new Error('Chỉ admin mới được thực hiện thao tác này');
    error.status = 403;
    throw error;
  }
}

function formatMinutes(seconds) {
  return Math.max(1, Math.round(Number(seconds || 0) / 60));
}

function advanceRollingSchedule(userId) {
  const settings = one('SELECT * FROM user_settings WHERE user_id = ?', [userId]);
  const maxIndex = one("SELECT COALESCE(MAX(order_index), 0) AS max_index FROM routine_schedule_rules WHERE user_id = ? AND mode = 'ROLLING'", [userId]).max_index;
  if (settings && maxIndex > 0) {
    const nextIndex = settings.current_rolling_index >= maxIndex ? 1 : settings.current_rolling_index + 1;
    db.prepare('UPDATE user_settings SET current_rolling_index = ? WHERE user_id = ?').run(nextIndex, userId);
  }
}

// Buổi tập bị bỏ quên: đã sang ngày khác VÀ không ghi set nào trong 4 giờ gần đây (tập qua nửa đêm vẫn chạy tiếp).
// Buổi tập offline đang được đồng bộ (synced_at mới) thì chưa đụng tới: các set của nó còn đang trên đường gửi lên.
function cleanupStaleActiveSessions(userId) {
  const staleSessions = all(`
    SELECT ws.*, COUNT(wl.id) AS log_count, MAX(wl.completed_at) AS last_log_at
    FROM workout_sessions ws
    LEFT JOIN workout_logs wl ON wl.session_id = ws.id AND wl.user_id = ws.user_id
    WHERE ws.user_id = ?
      AND ws.status = 'ACTIVE'
      AND date(ws.started_at, 'localtime') < date('now', 'localtime')
      AND (ws.synced_at IS NULL OR ws.synced_at < datetime('now', '-6 hours'))
    GROUP BY ws.id
    HAVING MAX(ws.started_at, COALESCE(MAX(wl.completed_at), ws.started_at)) < datetime('now', '-4 hours')
    ORDER BY ws.started_at ASC
  `, [userId]);

  if (!staleSessions.length) return { completed: 0, deleted: 0 };

  const summary = { completed: 0, deleted: 0 };
  const tx = db.transaction(() => {
    for (const session of staleSessions) {
      if (Number(session.log_count || 0) > 0 && session.last_log_at) {
        db.prepare(`
          UPDATE workout_sessions
          SET status = 'COMPLETED', completed_at = ?
          WHERE id = ? AND user_id = ? AND status = 'ACTIVE'
        `).run(session.last_log_at, session.id, userId);
        // Weekly Goal: không advance, chỉ đếm completed_at trong tuần
        summary.completed += 1;
      } else {
        db.prepare('DELETE FROM workout_sessions WHERE id = ? AND user_id = ? AND status = \'ACTIVE\'').run(session.id, userId);
        summary.deleted += 1;
      }
    }
  });
  tx();
  return summary;
}

function smartSuggestion(userId) {
  const settings = one('SELECT * FROM user_settings WHERE user_id = ?', [userId]);
  if (!settings || settings.schedule_mode !== 'FIXED') {
    return { mode: 'FREE', title: 'Tập tự do', routine: null };
  }

  if (settings.schedule_mode === 'FIXED') {
    const dow = getTodayDow();
    const rule = one(`
      SELECT * FROM routine_schedule_rules
      WHERE user_id = ? AND mode = 'FIXED' AND day_of_week = ?
    `, [userId, dow]);
    return {
      mode: 'FIXED',
      dayOfWeek: dow,
      title: rule ? 'Buổi tập hôm nay' : 'Hôm nay chưa gán lịch',
      routine: rule ? getRoutine(rule.routine_id, userId) : null
    };
  }

  const rule = one(`
    SELECT * FROM routine_schedule_rules
    WHERE user_id = ? AND mode = 'ROLLING' AND order_index = ?
  `, [userId, settings.current_rolling_index]);

  // Weekly Goal mode: trả về danh sách routines + completedCount
  const weekly = getRollingWeeklyStatus(userId);
  const total = weekly.length;
  const done = weekly.filter((r) => r.completedCount > 0).length;
  return {
    mode: 'ROLLING',
    weekly,
    weeklyResetDay: Number(settings.weekly_reset_day || 0),
    title: total === 0 ? 'Chưa có buổi nào trong tuần' : `${done}/${total} buổi tập tuần này`,
    // Backward compat
    rollingIndex: settings.current_rolling_index,
    routine: rule ? getRoutine(rule.routine_id, userId) : null
  };
}

function healthResponse(req, res) {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  if (req.method === 'HEAD') return res.status(204).end();
  res.json({ ok: true, serverTime: new Date().toISOString(), schemaVersion: SCHEMA_VERSION });
}

app.head('/api/health', healthResponse);
app.get('/api/health', healthResponse);

app.get('/api/events', (req, res) => {
  const userId = getUserId(req);
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no'); // disable Nginx buffering
  res.flushHeaders();
  res.write(':connected\n\n');

  if (!sseClients.has(userId)) sseClients.set(userId, new Set());
  sseClients.get(userId).add(res);

  const heartbeat = setInterval(() => { try { res.write(':heartbeat\n\n'); } catch {} }, 25000);

  req.on('close', () => {
    clearInterval(heartbeat);
    sseClients.get(userId)?.delete(res);
    if (sseClients.get(userId)?.size === 0) sseClients.delete(userId);
  });
});

app.get('/api/bootstrap', (req, res) => {
  const userId = getUserId(req);
  cleanupStaleActiveSessions(userId);
  const users = all('SELECT id, name, username, avatar, role, password_hash FROM users ORDER BY id');
  const activeUser = users.find((user) => user.id === userId);
  if (!activeUser) return res.status(404).json({ error: 'User not found' });
  const settings = one('SELECT * FROM user_settings WHERE user_id = ?', [userId]);
  const exerciseCount = one('SELECT COUNT(*) AS total FROM exercises').total;
  res.json({
    users: (activeUser.role === 'ADMIN' ? users : [activeUser]).map(publicUser),
    activeUser: publicUser(activeUser),
    storeLooksEmpty: !one('SELECT (SELECT COUNT(*) FROM workout_sessions) + (SELECT COUNT(*) FROM body_weight_logs) AS n').n && backups.status().count > 0,
    settings,
    exerciseCount,
    suggestion: smartSuggestion(userId)
  });
});

app.post('/api/login', (req, res) => {
  requireBody(['username', 'password'], req.body);
  const key = loginKey(req);
  if (loginBlocked(key)) return res.status(429).json({ error: 'Đăng nhập sai quá nhiều lần, thử lại sau ít phút' });
  const user = one('SELECT * FROM users WHERE username = ?', [String(req.body.username).trim()]);
  if (!user || !verifyPassword(String(req.body.password), user.password_hash)) {
    loginFailed(key);
    return res.status(401).json({ error: 'Sai tài khoản hoặc mật khẩu' });
  }
  if (user.disabled || user.deleted_at) return res.status(403).json({ error: 'Tài khoản đang bị khoá' });
  loginFailures.delete(key);
  // Mỗi lần đăng nhập là một thiết bị riêng, các thiết bị khác vẫn dùng tiếp được
  const sessionId = newSessionId();
  db.prepare('INSERT INTO user_sessions (sid, user_id, device) VALUES (?, ?, ?)').run(sessionId, user.id, deviceName(req.headers['user-agent']));
  db.prepare('UPDATE users SET session_id = ?, last_login_at = CURRENT_TIMESTAMP WHERE id = ?').run(sessionId, user.id);
  res.json({ user: publicUser(user), token: issueToken({ ...user, session_id: sessionId }) });
});

app.post('/api/users', (req, res) => {
  assertAdmin(getUserId(req));
  requireBody(['name', 'username', 'password'], req.body);
  const initials = req.body.name.trim().slice(0, 2).toUpperCase();
  try {
    const result = db.prepare('INSERT INTO users (name, username, password_hash, role, avatar) VALUES (?, ?, ?, ?, ?)').run(
      req.body.name.trim(),
      req.body.username.trim(),
      hashPassword(req.body.password),
      'MEMBER',
      initials
    );
    createSettings(result.lastInsertRowid, getUserId(req));
    res.status(201).json({ id: result.lastInsertRowid, name: req.body.name.trim(), username: req.body.username.trim(), avatar: initials });
  } catch (error) {
    if (String(error.message).includes('UNIQUE')) return res.status(409).json({ error: 'Tên đăng nhập đã tồn tại' });
    throw error;
  }
});

app.patch('/api/users/:id', (req, res) => {
  const requesterId = getUserId(req);
  const targetId = Number(req.params.id);
  if (requesterId !== targetId) assertAdmin(requesterId);

  if (req.body.name) {
    const initials = req.body.name.trim().slice(0, 2).toUpperCase();
    const current = one('SELECT avatar FROM users WHERE id = ?', [targetId]);
    const nextAvatar = current?.avatar?.startsWith('data:') || current?.avatar?.startsWith('/uploads/') ? current.avatar : initials;
    db.prepare('UPDATE users SET name = ?, avatar = ? WHERE id = ?').run(req.body.name.trim(), nextAvatar, targetId);
  }
  let newToken = null;
  if (req.body.password) {
    if (requesterId === targetId) {
      const self = one('SELECT password_hash FROM users WHERE id = ?', [targetId]);
      if (!verifyPassword(String(req.body.currentPassword || ''), self?.password_hash)) {
        return res.status(403).json({ error: 'Mật khẩu hiện tại không đúng' });
      }
    }
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(String(req.body.password)), targetId);
    if (requesterId === targetId) newToken = issueToken({ ...one('SELECT * FROM users WHERE id = ?', [targetId]), session_id: req.authSessionId });
  }
  if (req.body.avatar !== undefined) {
    if (typeof req.body.avatar !== 'string' || req.body.avatar.length > 2_000_000) {
      return res.status(400).json({ error: 'Avatar không hợp lệ hoặc quá lớn' });
    }
    db.prepare('UPDATE users SET avatar = ? WHERE id = ?').run(req.body.avatar || null, targetId);
  }
  res.json({ ...publicUser(one('SELECT * FROM users WHERE id = ?', [targetId])), ...(newToken ? { token: newToken } : {}) });
});

app.patch('/api/settings', (req, res) => {
  const userId = getUserId(req);
  const updates = [];
  const params = [];
  const addUpdate = (column, value) => {
    updates.push(`${column} = ?`);
    params.push(value);
  };
  const normalizeWeightSteps = (value, unit) => {
    const source = Array.isArray(value) ? value : [];
    const max = unit === 'lb' ? 1000 : 500;
    const step = unit === 'lb' ? 0.5 : 0.25;
    const list = [...new Set(source
      .map((item) => Number(item))
      .filter((item) => Number.isFinite(item) && item >= 0 && item <= max)
      .map((item) => Number((Math.round(item / step) * step).toFixed(2))))].sort((a, b) => a - b);
    if (!list.includes(0)) list.unshift(0);
    return JSON.stringify(list.slice(0, 250));
  };

  if (req.body.scheduleMode !== undefined) {
    if (!['FREE', 'FIXED'].includes(req.body.scheduleMode)) {
      return res.status(400).json({ error: 'Invalid scheduleMode' });
    }
    addUpdate('schedule_mode', req.body.scheduleMode);
  }

  if (req.body.timezone !== undefined) {
    if (typeof req.body.timezone !== 'string' || req.body.timezone.length > 80) {
      return res.status(400).json({ error: 'Invalid timezone' });
    }
    addUpdate('timezone', req.body.timezone);
  }

  if (req.body.locale !== undefined) {
    if (typeof req.body.locale !== 'string' || req.body.locale.length > 20) {
      return res.status(400).json({ error: 'Invalid locale' });
    }
    addUpdate('locale', req.body.locale);
  }

  if (req.body.heightCm !== undefined) {
    const heightCm = req.body.heightCm === null || req.body.heightCm === '' ? null : Number(req.body.heightCm);
    if (heightCm !== null && (!Number.isFinite(heightCm) || heightCm < 50 || heightCm > 260)) {
      return res.status(400).json({ error: 'Invalid heightCm' });
    }
    addUpdate('height_cm', heightCm);
  }

  if (req.body.defaultWeightUnit !== undefined) {
    if (!['kg', 'lb'].includes(req.body.defaultWeightUnit)) {
      return res.status(400).json({ error: 'Invalid defaultWeightUnit' });
    }
    addUpdate('default_weight_unit', req.body.defaultWeightUnit);
  }

  if (req.body.gender !== undefined) addUpdate('gender', req.body.gender || null);
  if (req.body.birthDate !== undefined) addUpdate('birth_date', req.body.birthDate || null);
  if (req.body.heightUnit !== undefined && ['cm', 'ft-in'].includes(req.body.heightUnit)) addUpdate('height_unit', req.body.heightUnit);
  if (req.body.weeklyResetDay !== undefined) addUpdate('weekly_reset_day', Math.max(0, Math.min(6, Number(req.body.weeklyResetDay || 0))));
  if (req.body.distanceUnit !== undefined && ['km', 'mile'].includes(req.body.distanceUnit)) addUpdate('distance_unit', req.body.distanceUnit);
  if (req.body.energyUnit !== undefined && ['kcal', 'kJ'].includes(req.body.energyUnit)) addUpdate('energy_unit', req.body.energyUnit);
  if (req.body.clockFormat !== undefined && ['12h', '24h'].includes(req.body.clockFormat)) addUpdate('clock_format', req.body.clockFormat);
  if (req.body.defaultSets !== undefined) addUpdate('default_sets', Math.max(1, Math.min(20, Number(req.body.defaultSets || 3))));
  if (req.body.defaultReps !== undefined) addUpdate('default_reps', Math.max(1, Math.min(100, Number(req.body.defaultReps || 12))));
  if (req.body.weightStepsKg !== undefined) addUpdate('weight_steps_kg', normalizeWeightSteps(req.body.weightStepsKg, 'kg'));
  if (req.body.weightStepsLb !== undefined) addUpdate('weight_steps_lb', normalizeWeightSteps(req.body.weightStepsLb, 'lb'));
  if (req.body.restSeconds !== undefined) addUpdate('rest_seconds', Math.max(10, Math.min(600, Number(req.body.restSeconds || 60))));
  if (req.body.notifyWorkoutTime !== undefined && /^\d{2}:\d{2}$/.test(req.body.notifyWorkoutTime)) addUpdate('notify_workout_time', req.body.notifyWorkoutTime);
  if (req.body.notifyMissedWorkoutTime !== undefined && /^\d{2}:\d{2}$/.test(req.body.notifyMissedWorkoutTime)) addUpdate('notify_missed_workout_time', req.body.notifyMissedWorkoutTime);
  if (req.body.notifyUnfinishedAfterMinutes !== undefined) addUpdate('notify_unfinished_after_minutes', Math.max(15, Math.min(720, Number(req.body.notifyUnfinishedAfterMinutes || 180))));
  if (req.body.notifyWeighFrequency !== undefined && ['off', 'daily', 'weekly'].includes(req.body.notifyWeighFrequency)) addUpdate('notify_weigh_frequency', req.body.notifyWeighFrequency);
  if (req.body.notifyWeighTime !== undefined && /^\d{2}:\d{2}$/.test(req.body.notifyWeighTime)) addUpdate('notify_weigh_time', req.body.notifyWeighTime);
  if (req.body.notifyProgressPhotoFrequency !== undefined && ['off', 'weekly', 'monthly'].includes(req.body.notifyProgressPhotoFrequency)) addUpdate('notify_progress_photo_frequency', req.body.notifyProgressPhotoFrequency);
  if (req.body.notifyDays !== undefined) addUpdate('notify_days', [...new Set((Array.isArray(req.body.notifyDays) ? req.body.notifyDays : []).map(Number).filter((d) => d >= 0 && d <= 6))].join(','));
  if (req.body.repRangeMin !== undefined) addUpdate('rep_range_min', Math.max(0, Math.min(100, Math.round(Number(req.body.repRangeMin) || 0))));
  const booleanMap = {
    progressiveOverload: 'progressive_overload',
    soundRestDone: 'sound_rest_done',
    vibrateRestDone: 'vibrate_rest_done',
    notifyRestDone: 'notify_rest_done',
    countdown3s: 'countdown_3s',
    autoNextSet: 'auto_next_set',
    keepScreenAwake: 'keep_screen_awake',
    notifyWorkout: 'notify_workout',
    notifyWeigh: 'notify_weigh',
    notifyProgressPhoto: 'notify_progress_photo',
    notifyWater: 'notify_water',
    notifyRecovery: 'notify_recovery',
    notifyMissedWorkout: 'notify_missed_workout',
    privacyPinLock: 'privacy_pin_lock',
    privacyHideProgressPhotos: 'privacy_hide_progress_photos'
  };
  for (const [bodyKey, column] of Object.entries(booleanMap)) {
    if (req.body[bodyKey] !== undefined) addUpdate(column, req.body[bodyKey] ? 1 : 0);
  }
  if (req.body.themeMode !== undefined && ['light', 'dark'].includes(req.body.themeMode)) addUpdate('theme_mode', req.body.themeMode);
  if (req.body.primaryColor !== undefined && /^#[0-9a-fA-F]{6}$/.test(req.body.primaryColor)) addUpdate('primary_color', req.body.primaryColor);

  if (updates.length) {
    params.push(userId);
    db.prepare(`UPDATE user_settings SET ${updates.join(', ')} WHERE user_id = ?`).run(...params);
  }
  res.json(one('SELECT * FROM user_settings WHERE user_id = ?', [userId]));
});

app.get('/api/exercises', (req, res) => {
  const userId = getUserId(req);
  const rawSearch = String(req.query.q || '').trim();
  const search = `%${rawSearch}%`;
  const normalizedSearch = rawSearch.toLocaleLowerCase('vi-VN');
  const target = req.query.target;
  const params = [userId];
  const where = ['COALESCE(is_hidden, 0) = 0', '(custom_user_id IS NULL OR custom_user_id = ?)'];
  if (req.query.q && /^[\x00-\x7F]+$/.test(rawSearch)) {
    where.push('(name LIKE ? OR equipment LIKE ? OR target LIKE ? OR body_part LIKE ?)');
    params.push(search, search, search, search);
  }
  if (target) {
    where.push('target = ?');
    params.push(target);
  }
  const rows = all(`
    SELECT * FROM exercises
    ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
    ORDER BY is_custom DESC, name
  `, params);
  const filteredRows = rawSearch
    ? rows.filter((row) => {
        const translation = getExerciseTranslation(row.id);
        const text = [
          row.name,
          row.equipment,
          row.target,
          row.body_part,
          translation?.nameVi,
          translation?.bodyPartVi,
          translation?.equipmentVi,
          translation?.targetVi,
          translation?.muscleGroupVi,
          translation?.searchVi,
          ...(translation?.quickSearchVi || [])
        ].join(' ').toLocaleLowerCase('vi-VN');
        return text.includes(normalizedSearch);
      })
    : rows;
  res.json(filteredRows.map(publicExercise));
});

app.get('/api/exercises/meta', (req, res) => {
  const userId = getUserId(req);
  const visibleRows = all('SELECT id, target, equipment, body_part FROM exercises WHERE COALESCE(is_hidden, 0) = 0 AND (custom_user_id IS NULL OR custom_user_id = ?) ORDER BY name', [userId]);
  const translated = visibleRows.map((row) => ({ row, translation: getExerciseTranslation(row.id) }));
  res.json({
    targets: [...new Set(visibleRows.map((r) => r.target).filter(Boolean))].sort(),
    equipment: [...new Set(visibleRows.map((r) => r.equipment).filter(Boolean))].sort(),
    bodyParts: [...new Set(visibleRows.map((r) => r.body_part).filter(Boolean))].sort(),
    targetsVi: [...new Set(translated.map(({ translation }) => translation?.targetVi).filter(Boolean))].sort(),
    equipmentVi: [...new Set(translated.map(({ translation }) => translation?.equipmentVi).filter(Boolean))].sort(),
    bodyPartsVi: [...new Set(translated.map(({ translation }) => translation?.bodyPartVi).filter(Boolean))].sort(),
    quickSearchVi: [
      'ngực',
      'lưng',
      'xô',
      'vai',
      'tay trước',
      'tay sau',
      'cẳng tay',
      'chân',
      'đùi trước',
      'đùi sau',
      'mông',
      'bắp chân',
      'bụng',
      'tim mạch',
      'giãn cơ',
      'thanh đòn',
      'tạ đơn',
      'cáp',
      'máy',
      'dây kháng lực',
      'trọng lượng cơ thể'
    ]
  });
});

function normalizeCustomExerciseBody(req, existing = {}) {
  requireBody(['name', 'target', 'equipment'], req.body);
  const steps = Array.isArray(req.body.steps)
    ? req.body.steps.map((step) => String(step || '').trim()).filter(Boolean)
    : String(req.body.instructions || '').split(/\n+/).map((step) => step.trim()).filter(Boolean);
  const secondary = Array.isArray(req.body.secondaryMuscles)
    ? req.body.secondaryMuscles
    : String(req.body.secondaryMuscles || '').split(',').map((item) => item.trim()).filter(Boolean);
  return {
    name: String(req.body.name).trim(),
    category: 'custom',
    body_part: String(req.body.bodyPart || req.body.target || '').trim(),
    equipment: String(req.body.equipment || '').trim(),
    target: String(req.body.target || '').trim(),
    muscle_group: String(req.body.muscleGroup || req.body.target || '').trim(),
    secondary_muscles_json: JSON.stringify(secondary),
    instructions_en: String(req.body.instructions || steps.join('\n') || '').trim(),
    instruction_steps_json: JSON.stringify(steps),
    custom_icon: String(req.body.customIcon || existing.custom_icon || '🏋️').slice(0, 8),
    display_media: ['auto', 'image', 'gif', 'icon'].includes(req.body.displayMedia) ? req.body.displayMedia : (existing.display_media || 'auto'),
    image_path: req.body.imageDataUrl !== undefined ? saveUploadedDataUrl(req.body.imageDataUrl, 'image') : existing.image_path,
    gif_path: req.body.gifDataUrl !== undefined ? saveUploadedDataUrl(req.body.gifDataUrl, 'gif') : existing.gif_path
  };
}

app.post('/api/exercises/custom', (req, res) => {
  const userId = getUserId(req);
  const data = normalizeCustomExerciseBody(req);
  const id = `custom-${userId}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  db.prepare(`
    INSERT INTO exercises (
      id, name, category, body_part, equipment, target, muscle_group,
      secondary_muscles_json, instructions_en, instruction_steps_json,
      image_path, gif_path, custom_user_id, is_custom, is_hidden, custom_icon, display_media
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, ?, ?)
  `).run(
    id, data.name, data.category, data.body_part, data.equipment, data.target, data.muscle_group,
    data.secondary_muscles_json, data.instructions_en, data.instruction_steps_json,
    data.image_path, data.gif_path, userId, data.custom_icon, data.display_media
  );
  res.status(201).json(publicExercise(one('SELECT * FROM exercises WHERE id = ?', [id])));
});

app.patch('/api/exercises/:id/custom', (req, res) => {
  const userId = getUserId(req);
  const current = one('SELECT * FROM exercises WHERE id = ? AND custom_user_id = ? AND is_custom = 1', [req.params.id, userId]);
  if (!current) return res.status(404).json({ error: 'Không tìm thấy bài tập tự tạo' });
  const data = normalizeCustomExerciseBody(req, current);
  db.prepare(`
    UPDATE exercises
    SET name = ?, body_part = ?, equipment = ?, target = ?, muscle_group = ?,
        secondary_muscles_json = ?, instructions_en = ?, instruction_steps_json = ?,
        image_path = ?, gif_path = ?, custom_icon = ?, display_media = ?
    WHERE id = ? AND custom_user_id = ?
  `).run(
    data.name, data.body_part, data.equipment, data.target, data.muscle_group,
    data.secondary_muscles_json, data.instructions_en, data.instruction_steps_json,
    data.image_path, data.gif_path, data.custom_icon, data.display_media, req.params.id, userId
  );
  res.json(publicExercise(one('SELECT * FROM exercises WHERE id = ?', [req.params.id])));
});

app.delete('/api/exercises/:id/custom', (req, res) => {
  const userId = getUserId(req);
  const current = one('SELECT * FROM exercises WHERE id = ? AND custom_user_id = ? AND is_custom = 1', [req.params.id, userId]);
  if (!current) return res.status(404).json({ error: 'Không tìm thấy bài tập tự tạo' });
  const tx = db.transaction(() => {
    db.prepare('DELETE FROM group_exercises WHERE exercise_id = ? AND group_id IN (SELECT id FROM custom_groups WHERE user_id = ?)').run(req.params.id, userId);
    db.prepare('UPDATE exercises SET is_hidden = 1 WHERE id = ? AND custom_user_id = ?').run(req.params.id, userId);
  });
  tx();
  res.json({ ok: true });
});

app.get('/api/groups', (req, res) => {
  const userId = getUserId(req);
  const groups = all('SELECT * FROM custom_groups WHERE user_id = ? ORDER BY order_index, id', [userId]).map((group) => ({
    id: group.id,
    name: group.name,
    icon: group.icon,
    colorHex: group.color_hex,
    isSuperset: Boolean(group.is_superset),
    supersetRounds: Math.max(1, Number(group.superset_rounds || 1)),
    exercises: getGroupExercises(group.id)
  }));
  res.json(groups);
});

app.post('/api/groups', (req, res) => {
  const userId = getUserId(req);
  requireBody(['name'], req.body);
  if (reuseByClientId(req, res, 'groups', 'custom_groups', userId)) return;
  const result = db.prepare('INSERT INTO custom_groups (user_id, name, icon, color_hex, is_superset, superset_rounds) VALUES (?, ?, ?, ?, ?, ?)').run(userId, req.body.name.trim(), req.body.icon || '\u{1F4AA}', req.body.colorHex || '#78e0a6', req.body.isSuperset ? 1 : 0, Math.max(1, Math.min(20, Number(req.body.supersetRounds || 1))));
  const nextOrder = one('SELECT COALESCE(MAX(order_index), 0) + 1 AS next_order FROM custom_groups WHERE user_id = ? AND id <> ?', [userId, result.lastInsertRowid]).next_order;
  db.prepare('UPDATE custom_groups SET order_index = ? WHERE id = ? AND user_id = ?').run(nextOrder, result.lastInsertRowid, userId);
  if (clientIdOf(req)) clientRefs.remember(userId, clientIdOf(req), 'groups', result.lastInsertRowid);
  res.status(201).json({ id: result.lastInsertRowid });
});

app.patch('/api/groups-order', (req, res) => {
  const userId = getUserId(req);
  const groupIds = Array.isArray(req.body.groupIds) ? req.body.groupIds.map(Number).filter(Boolean) : [];
  if (!groupIds.length) return res.status(400).json({ error: 'Missing groupIds' });
  const owned = new Set(all('SELECT id FROM custom_groups WHERE user_id = ?', [userId]).map((row) => Number(row.id)));
  if (groupIds.some((groupId) => !owned.has(groupId))) return res.status(404).json({ error: 'Group not found' });
  const update = db.prepare('UPDATE custom_groups SET order_index = ? WHERE id = ? AND user_id = ?');
  const tx = db.transaction(() => {
    groupIds.forEach((groupId, index) => update.run(index + 1, groupId, userId));
  });
  tx();
  res.json({ ok: true });
});

app.patch('/api/groups/:id', (req, res) => {
  const userId = getUserId(req);
  const groupId = Number(req.params.id);
  const group = one('SELECT * FROM custom_groups WHERE id = ? AND user_id = ?', [groupId, userId]);
  if (!group) return res.status(404).json({ error: 'Không tìm thấy Group Bài tập' });
  const name = req.body.name === undefined ? group.name : (req.body.name || group.name);
  const icon = req.body.icon === undefined ? group.icon : (req.body.icon || group.icon);
  const isSuperset = req.body.isSuperset === undefined ? group.is_superset : (req.body.isSuperset ? 1 : 0);
  const rounds = req.body.supersetRounds === undefined ? group.superset_rounds : Math.max(1, Math.min(20, Number(req.body.supersetRounds || 1)));
  const tx = db.transaction(() => {
    db.prepare('UPDATE custom_groups SET name = ?, icon = ?, is_superset = ?, superset_rounds = ? WHERE id = ? AND user_id = ?').run(name, icon, isSuperset, rounds, groupId, userId);
    db.prepare('UPDATE routine_groups SET is_superset = ?, superset_rounds = ? WHERE group_id = ? AND routine_id IN (SELECT id FROM routines WHERE user_id = ?)').run(isSuperset, rounds, groupId, userId);
  });
  tx();
  res.json({ ok: true });
});

app.delete('/api/groups/:id', (req, res) => {
  const userId = getUserId(req);
  const groupId = Number(req.params.id);
  const group = one('SELECT id FROM custom_groups WHERE id = ? AND user_id = ?', [groupId, userId]);
  if (!group) return res.status(404).json({ error: 'Group not found' });

  const tx = db.transaction(() => {
    db.prepare('DELETE FROM group_exercises WHERE group_id = ?').run(groupId);
    db.prepare('DELETE FROM routine_groups WHERE group_id = ?').run(groupId);
    db.prepare('DELETE FROM custom_groups WHERE id = ? AND user_id = ?').run(groupId, userId);
    cleanupEmptyRoutines(userId);
  });
  tx();
  res.json({ ok: true });
});

app.post('/api/groups/:id/exercises', (req, res) => {
  requireBody(['exerciseId'], req.body);
  const groupId = ownedId('custom_groups', req.params.id, getUserId(req));
  if (!groupId) return res.status(404).json({ error: 'Group not found' });
  const nextOrder = one('SELECT COALESCE(MAX(order_index), 0) + 1 AS next_order FROM group_exercises WHERE group_id = ?', [groupId]).next_order;
  db.prepare('INSERT OR IGNORE INTO group_exercises (group_id, exercise_id, icon, order_index) VALUES (?, ?, ?, ?)').run(groupId, req.body.exerciseId, req.body.icon || '🏋️', nextOrder);
  res.status(201).json({ ok: true });
});

app.patch('/api/groups/:id/exercises-order', (req, res) => {
  const userId = getUserId(req);
  const groupId = Number(req.params.id);
  const exerciseIds = Array.isArray(req.body.exerciseIds) ? req.body.exerciseIds.map(String) : [];
  const group = one('SELECT id FROM custom_groups WHERE id = ? AND user_id = ?', [groupId, userId]);
  if (!group) return res.status(404).json({ error: 'Group not found' });
  if (!exerciseIds.length) return res.status(400).json({ error: 'Missing exerciseIds' });

  const update = db.prepare('UPDATE group_exercises SET order_index = ? WHERE group_id = ? AND exercise_id = ?');
  const tx = db.transaction(() => {
    exerciseIds.forEach((exerciseId, index) => update.run(index + 1, groupId, exerciseId));
  });
  tx();
  res.json({ ok: true });
});

app.patch('/api/groups/:groupId/exercises/:exerciseId', (req, res) => {
  const userId = getUserId(req);
  const groupId = Number(req.params.groupId);
  const exerciseId = req.params.exerciseId;
  const group = one('SELECT id FROM custom_groups WHERE id = ? AND user_id = ?', [groupId, userId]);
  if (!group) return res.status(404).json({ error: 'Group not found' });
  if (req.body.icon !== undefined) {
    db.prepare('UPDATE group_exercises SET icon = ? WHERE group_id = ? AND exercise_id = ?').run(req.body.icon || '🏋️', groupId, exerciseId);
  }
  if (req.body.direction) {
    const current = one('SELECT * FROM group_exercises WHERE group_id = ? AND exercise_id = ?', [groupId, exerciseId]);
    if (current) {
      const op = req.body.direction === 'up' ? '<' : '>';
      const sort = req.body.direction === 'up' ? 'DESC' : 'ASC';
      const other = one(`SELECT * FROM group_exercises WHERE group_id = ? AND order_index ${op} ? ORDER BY order_index ${sort} LIMIT 1`, [groupId, current.order_index]);
      if (other) {
        const tx = db.transaction(() => {
          db.prepare('UPDATE group_exercises SET order_index = ? WHERE id = ?').run(other.order_index, current.id);
          db.prepare('UPDATE group_exercises SET order_index = ? WHERE id = ?').run(current.order_index, other.id);
        });
        tx();
      }
    }
  }
  res.json({ ok: true });
});

app.delete('/api/groups/:groupId/exercises/:exerciseId', (req, res) => {
  const userId = getUserId(req);
  const groupId = Number(req.params.groupId);
  const group = one('SELECT id FROM custom_groups WHERE id = ? AND user_id = ?', [groupId, userId]);
  if (!group) return res.status(404).json({ error: 'Group not found' });
  db.prepare('DELETE FROM group_exercises WHERE group_id = ? AND exercise_id = ?').run(groupId, req.params.exerciseId);
  res.json({ ok: true });
});

app.get('/api/routines', (req, res) => {
  const userId = getUserId(req);
  const routines = all('SELECT id FROM routines WHERE user_id = ? ORDER BY order_index, id', [userId]).map((row) => getRoutine(row.id, userId));
  const rules = all(`
    SELECT rsr.*, r.name AS routine_name
    FROM routine_schedule_rules rsr
    JOIN routines r ON r.id = rsr.routine_id
    WHERE rsr.user_id = ?
    ORDER BY rsr.mode, COALESCE(rsr.day_of_week, rsr.order_index)
  `, [userId]);
  res.json({ routines, rules });
});

app.post('/api/routines', (req, res) => {
  const userId = getUserId(req);
  requireBody(['name'], req.body);
  if (clientIdOf(req)) {
    const existingId = clientRefs.lookup(userId, clientIdOf(req), 'routines');
    if (existingId != null && one('SELECT id FROM routines WHERE id = ? AND user_id = ?', [existingId, userId])) {
      return res.json(getRoutine(existingId, userId));
    }
  }
  const result = db.prepare('INSERT INTO routines (user_id, name, color_hex) VALUES (?, ?, ?)').run(userId, req.body.name.trim(), req.body.colorHex || '#c8ff2e');
  const nextOrder = one('SELECT COALESCE(MAX(order_index), 0) + 1 AS next_order FROM routines WHERE user_id = ? AND id <> ?', [userId, result.lastInsertRowid]).next_order;
  db.prepare('UPDATE routines SET order_index = ? WHERE id = ? AND user_id = ?').run(nextOrder, result.lastInsertRowid, userId);
  const addGroup = db.prepare('INSERT OR IGNORE INTO routine_groups (routine_id, group_id, order_index, is_superset, superset_rounds) VALUES (?, ?, ?, ?, ?)');
  (req.body.groupIds || []).filter((groupId) => ownedId('custom_groups', groupId, userId)).forEach((groupId, index) => addGroup.run(result.lastInsertRowid, groupId, index + 1, 0, 1));
  if (clientIdOf(req)) clientRefs.remember(userId, clientIdOf(req), 'routines', result.lastInsertRowid);
  res.status(201).json(getRoutine(result.lastInsertRowid, userId));
});

app.patch('/api/routines-order', (req, res) => {
  const userId = getUserId(req);
  const routineIds = Array.isArray(req.body.routineIds) ? req.body.routineIds.map(Number).filter(Boolean) : [];
  if (!routineIds.length) return res.status(400).json({ error: 'Missing routineIds' });
  const owned = new Set(all('SELECT id FROM routines WHERE user_id = ?', [userId]).map((row) => Number(row.id)));
  if (routineIds.some((routineId) => !owned.has(routineId))) return res.status(404).json({ error: 'Routine not found' });
  const update = db.prepare('UPDATE routines SET order_index = ? WHERE id = ? AND user_id = ?');
  const tx = db.transaction(() => {
    routineIds.forEach((routineId, index) => update.run(index + 1, routineId, userId));
  });
  tx();
  res.json({ ok: true });
});

app.delete('/api/routines/:id', (req, res) => {
  const userId = getUserId(req);
  const routineId = Number(req.params.id);
  const routine = one('SELECT id FROM routines WHERE id = ? AND user_id = ?', [routineId, userId]);
  if (!routine) return res.status(404).json({ error: 'Routine not found' });

  const tx = db.transaction(() => {
    db.prepare('DELETE FROM routine_schedule_rules WHERE routine_id = ? AND user_id = ?').run(routineId, userId);
    db.prepare('DELETE FROM routine_groups WHERE routine_id = ?').run(routineId);
    db.prepare('DELETE FROM routines WHERE id = ? AND user_id = ?').run(routineId, userId);
  });
  tx();
  res.json({ ok: true });
});

app.post('/api/routines/:id/groups', (req, res) => {
  const userId = getUserId(req);
  const routineId = Number(req.params.id);
  const groupId = Number(req.body.groupId);
  const routine = one('SELECT id FROM routines WHERE id = ? AND user_id = ?', [routineId, userId]);
  const group = one('SELECT id FROM custom_groups WHERE id = ? AND user_id = ?', [groupId, userId]);
  if (!routine) return res.status(404).json({ error: 'Routine not found' });
  if (!group) return res.status(404).json({ error: 'Group not found' });

  const nextOrder = one('SELECT COALESCE(MAX(order_index), 0) + 1 AS next_order FROM routine_groups WHERE routine_id = ?', [routineId]).next_order;
  db.prepare('INSERT OR IGNORE INTO routine_groups (routine_id, group_id, order_index, is_superset, superset_rounds) VALUES (?, ?, ?, ?, ?)').run(routineId, groupId, nextOrder, req.body.isSuperset ? 1 : 0, Math.max(1, Math.min(20, Number(req.body.supersetRounds || 1))));
  res.status(201).json(getRoutine(routineId, userId));
});

app.delete('/api/routines/:routineId/groups/:groupId', (req, res) => {
  const userId = getUserId(req);
  const routineId = Number(req.params.routineId);
  const groupId = Number(req.params.groupId);
  const routine = one('SELECT id FROM routines WHERE id = ? AND user_id = ?', [routineId, userId]);
  if (!routine) return res.status(404).json({ error: 'Routine not found' });

  const tx = db.transaction(() => {
    db.prepare('DELETE FROM routine_groups WHERE routine_id = ? AND group_id = ?').run(routineId, groupId);
    cleanupEmptyRoutines(userId);
  });
  tx();
  res.json({ ok: true });
});

app.patch('/api/routines/:routineId/groups/:groupId', (req, res) => {
  const userId = getUserId(req);
  const routineId = Number(req.params.routineId);
  const groupId = Number(req.params.groupId);
  const routine = one('SELECT id FROM routines WHERE id = ? AND user_id = ?', [routineId, userId]);
  if (!routine) return res.status(404).json({ error: 'Routine not found' });
  const row = one('SELECT id FROM routine_groups WHERE routine_id = ? AND group_id = ?', [routineId, groupId]);
  if (!row) return res.status(404).json({ error: 'Group not found in routine' });
  const isSuperset = req.body.isSuperset === undefined ? undefined : (req.body.isSuperset ? 1 : 0);
  const rounds = req.body.supersetRounds === undefined ? undefined : Math.max(1, Math.min(20, Number(req.body.supersetRounds || 1)));
  if (isSuperset === undefined && rounds === undefined) return res.json({ ok: true, routine: getRoutine(routineId, userId) });
  const updates = [];
  const values = [];
  if (isSuperset !== undefined) {
    updates.push('is_superset = ?');
    values.push(isSuperset);
  }
  if (rounds !== undefined) {
    updates.push('superset_rounds = ?');
    values.push(rounds);
  }
  values.push(routineId, groupId);
  db.prepare(`UPDATE routine_groups SET ${updates.join(', ')} WHERE routine_id = ? AND group_id = ?`).run(...values);
  res.json({ ok: true, routine: getRoutine(routineId, userId) });
});

app.patch('/api/routines/:id', (req, res) => {
  const userId = getUserId(req);
  const routineId = Number(req.params.id);
  const routine = one('SELECT * FROM routines WHERE id = ? AND user_id = ?', [routineId, userId]);
  if (!routine) return res.status(404).json({ error: 'Routine not found' });
  const name = (req.body.name || '').trim();
  if (!name) return res.status(400).json({ error: 'Tên không được để trống' });
  db.prepare('UPDATE routines SET name = ? WHERE id = ? AND user_id = ?').run(name, routineId, userId);
  res.json({ ok: true });
});

app.patch('/api/routines/:id/groups-order', (req, res) => {
  const userId = getUserId(req);
  const routineId = Number(req.params.id);
  const groupIds = Array.isArray(req.body.groupIds) ? req.body.groupIds.map(Number) : [];
  const routine = one('SELECT id FROM routines WHERE id = ? AND user_id = ?', [routineId, userId]);
  if (!routine) return res.status(404).json({ error: 'Routine not found' });
  if (!groupIds.length) return res.status(400).json({ error: 'Missing groupIds' });

  const update = db.prepare('UPDATE routine_groups SET order_index = ? WHERE routine_id = ? AND group_id = ?');
  const tx = db.transaction(() => {
    groupIds.forEach((groupId, index) => update.run(index + 1, routineId, groupId));
  });
  tx();
  res.json({ ok: true });
});

app.post('/api/schedule-rules', (req, res) => {
  const userId = getUserId(req);
  requireBody(['routineId', 'mode'], req.body);
  const mode = req.body.mode;
  if (!['FIXED'].includes(mode)) return res.status(400).json({ error: 'Invalid mode' });
  if (mode === 'FIXED') requireBody(['dayOfWeek'], req.body);
  if (mode === 'ROLLING') requireBody(['orderIndex'], req.body);
  if (!one('SELECT id FROM routines WHERE id = ? AND user_id = ?', [Number(req.body.routineId), userId])) {
    return res.status(404).json({ error: 'Routine not found' });
  }
  if (reuseByClientId(req, res, 'rules', 'routine_schedule_rules', userId)) return;
  if (mode === 'FIXED' && !(Number.isInteger(Number(req.body.dayOfWeek)) && Number(req.body.dayOfWeek) >= 0 && Number(req.body.dayOfWeek) <= 6)) {
    return res.status(400).json({ error: 'Invalid dayOfWeek' });
  }

  let inserted;
  if (mode === 'ROLLING') {
    db.prepare('DELETE FROM routine_schedule_rules WHERE user_id = ? AND mode = ? AND order_index = ?').run(userId, mode, req.body.orderIndex);
    inserted = db.prepare('INSERT INTO routine_schedule_rules (user_id, routine_id, mode, order_index) VALUES (?, ?, ?, ?)').run(userId, req.body.routineId, mode, req.body.orderIndex);
  } else {
    db.prepare('DELETE FROM routine_schedule_rules WHERE user_id = ? AND mode = ? AND day_of_week = ?').run(userId, mode, req.body.dayOfWeek);
    inserted = db.prepare('INSERT INTO routine_schedule_rules (user_id, routine_id, mode, day_of_week) VALUES (?, ?, ?, ?)').run(userId, req.body.routineId, mode, req.body.dayOfWeek);
  }
  if (clientIdOf(req)) clientRefs.remember(userId, clientIdOf(req), 'rules', inserted.lastInsertRowid);

  res.status(201).json({ ok: true, id: inserted.lastInsertRowid });
});

app.delete('/api/schedule-rules/:id', (req, res) => {
  const userId = getUserId(req);
  db.prepare('DELETE FROM routine_schedule_rules WHERE id = ? AND user_id = ?').run(Number(req.params.id), userId);
  res.json({ ok: true });
});

function getRecentHistory(userId, limit = 20, offset = 0, name = '') {
  return all(`
    SELECT
      ws.id,
      ws.routine_id,
      ws.group_id,
      ws.schedule_mode,
      ws.started_at,
      ws.completed_at,
      CAST((julianday(ws.completed_at) - julianday(ws.started_at)) * 86400 AS INTEGER) AS duration_seconds,
      r.name AS routine_name,
      cg.name AS group_name,
      ws.used_superset AS is_superset,
      COUNT(wl.id) AS sets,
      COUNT(DISTINCT wl.exercise_id) AS exercises,
      (
        SELECT COALESCE(e.gif_path, e.image_path)
        FROM workout_logs wl2
        JOIN exercises e ON e.id = wl2.exercise_id
        WHERE wl2.session_id = ws.id
        ORDER BY wl2.set_index ASC, wl2.id ASC
        LIMIT 1
      ) AS image_path
    FROM workout_sessions ws
    LEFT JOIN routines r ON r.id = ws.routine_id
    LEFT JOIN custom_groups cg ON cg.id = ws.group_id
    LEFT JOIN workout_logs wl ON wl.session_id = ws.id
    WHERE ws.user_id = ? AND ws.status = 'COMPLETED'
      AND (? = '' OR COALESCE(r.name, cg.name, '') = ?)
    GROUP BY ws.id
    ORDER BY ws.completed_at DESC
    LIMIT ? OFFSET ?
  `, [userId, name, name, limit, offset]).map((row) => ({
    ...row,
    isSuperset: Boolean(row.is_superset),
    imageUrl: assetUrl(row.image_path),
    duration_minutes: formatMinutes(row.duration_seconds)
  }));
}

app.post('/api/weekly/reset', (req, res) => {
  const userId = getUserId(req);
  const nowIso = new Date().toISOString();
  db.prepare('UPDATE user_settings SET weekly_last_reset_at = ? WHERE user_id = ?').run(nowIso, userId);
  res.json({ ok: true, weeklyLastResetAt: nowIso, suggestion: smartSuggestion(userId) });
});

// 7 ngày gần nhất so với 7 ngày trước đó, kèm cơ đã tập để Trang chủ và hình người dùng chung
function lastSevenDays(userId) {
  const counts = (from, to) => one(`
    SELECT COUNT(DISTINCT ws.id) AS sessions, COUNT(wl.id) AS sets
    FROM workout_sessions ws
    LEFT JOIN workout_logs wl ON wl.session_id = ws.id
    WHERE ws.user_id = ? AND ws.status = 'COMPLETED'
      AND date(ws.completed_at, 'localtime') BETWEEN date('now', 'localtime', ?) AND date('now', 'localtime', ?)
  `, [userId, from, to]);
  const minutes = (from, to) => formatMinutes(one(`
    SELECT COALESCE(SUM((julianday(completed_at) - julianday(started_at)) * 86400), 0) AS seconds
    FROM workout_sessions
    WHERE user_id = ? AND status = 'COMPLETED'
      AND date(completed_at, 'localtime') BETWEEN date('now', 'localtime', ?) AND date('now', 'localtime', ?)
  `, [userId, from, to]).seconds);
  const exercises = all(`
    SELECT e.id, e.name, e.target, e.muscle_group, e.secondary_muscles_json, e.image_path, e.gif_path, COUNT(wl.id) AS sets
    FROM workout_logs wl
    JOIN workout_sessions ws ON ws.id = wl.session_id
    JOIN exercises e ON e.id = wl.exercise_id
    WHERE wl.user_id = ? AND ws.status = 'COMPLETED' AND wl.set_type <> 'warmup'
      AND date(ws.completed_at, 'localtime') >= date('now', 'localtime', '-6 days')
    GROUP BY e.id
    ORDER BY sets DESC
  `, [userId]).map((row) => ({
    id: row.id,
    name: row.name,
    target: row.target,
    muscleGroup: row.muscle_group,
    secondaryMuscles: safeJsonParse(row.secondary_muscles_json, []),
    imageUrl: assetUrl(row.image_path),
    gifUrl: assetUrl(row.gif_path),
    sets: row.sets
  }));
  return {
    current: { ...counts('-6 days', '+0 days'), minutes: minutes('-6 days', '+0 days') },
    previous: { ...counts('-13 days', '-7 days'), minutes: minutes('-13 days', '-7 days') },
    exercises
  };
}

app.get('/api/dashboard', (req, res) => {
  const userId = getUserId(req);
  cleanupStaleActiveSessions(userId);
  const calendar = all(`
    SELECT
      date(completed_at, 'localtime') AS day,
      COUNT(*) AS total,
      CAST(SUM((julianday(completed_at) - julianday(started_at)) * 86400) AS INTEGER) AS duration_seconds
    FROM workout_sessions
    WHERE user_id = ? AND status = 'COMPLETED' AND date(completed_at, 'localtime') >= date('now', 'localtime', '-27 days')
    GROUP BY date(completed_at, 'localtime')
    ORDER BY day ASC
  `, [userId]);

  const recentHistory = getRecentHistory(userId, 60, 0);
  const previousPeriodSessions = one(`
    SELECT COUNT(*) AS n FROM workout_sessions
    WHERE user_id = ? AND status = 'COMPLETED'
      AND date(completed_at, 'localtime') BETWEEN date('now', 'localtime', '-55 days') AND date('now', 'localtime', '-28 days')
  `, [userId]).n;
  const last7 = lastSevenDays(userId);

  const todaySummary = all(`
    SELECT
      l.exercise_id,
      e.name,
      COUNT(*) AS sets,
      MAX(l.weight_kg) AS max_weight,
      SUM(l.reps) AS total_reps,
      (
        SELECT printf('%g kg x %d', wl2.weight_kg, wl2.reps)
        FROM workout_logs wl2
        WHERE wl2.user_id = l.user_id
          AND wl2.exercise_id = l.exercise_id
          AND date(wl2.completed_at, 'localtime') < date('now', 'localtime')
        ORDER BY wl2.completed_at DESC
        LIMIT 1
      ) AS previous_best
    FROM workout_logs l
    JOIN exercises e ON e.id = l.exercise_id
    WHERE l.user_id = ? AND date(l.completed_at, 'localtime') = date('now', 'localtime')
    GROUP BY l.exercise_id
  `, [userId]);

  res.json({ suggestion: smartSuggestion(userId), weeklyStats: getWeeklyStats(userId), activityCalendar: calendar, recentHistory, todaySummary, previousPeriodSessions, last7, lastDone: Object.fromEntries(lastDoneByExercise(userId)) });
});

app.get('/api/history', (req, res) => {
  const userId = getUserId(req);
  cleanupStaleActiveSessions(userId);
  const limit = Math.max(1, Math.min(50, Number(req.query.limit || 20)));
  const offset = Math.max(0, Number(req.query.offset || 0));
  const rows = getRecentHistory(userId, limit, offset, String(req.query.name || ''));
  const names = all(`
    SELECT DISTINCT COALESCE(r.name, cg.name) AS name
    FROM workout_sessions ws
    LEFT JOIN routines r ON r.id = ws.routine_id
    LEFT JOIN custom_groups cg ON cg.id = ws.group_id
    WHERE ws.user_id = ? AND ws.status = 'COMPLETED' AND COALESCE(r.name, cg.name) IS NOT NULL
    ORDER BY name
  `, [userId]).map((row) => row.name);
  res.json({ rows, names, hasMore: rows.length === limit });
});

app.post('/api/sessions', (req, res) => {
  const userId = getUserId(req);
  if (reuseByClientId(req, res, 'sessions', 'workout_sessions', userId)) return;
  cleanupStaleActiveSessions(userId);
  const settings = one('SELECT * FROM user_settings WHERE user_id = ?', [userId]);
  const scheduleMode = ['FREE', 'FIXED'].includes(req.body.scheduleMode) ? req.body.scheduleMode : (settings.schedule_mode === 'FIXED' ? 'FIXED' : 'FREE');
  // Lịch/nhóm đã bị xoá (hoặc của người khác): vẫn giữ buổi tập, chỉ bỏ liên kết
  const routineId = ownedId('routines', req.body.routineId, userId);
  const groupId = ownedId('custom_groups', req.body.groupId, userId);
  const startedAt = clientTime(req.body.startedAt);
  const existing = routineId
    ? one(`
        SELECT id
        FROM workout_sessions
        WHERE user_id = ?
          AND status = 'ACTIVE'
          AND routine_id = ?
          AND ABS(julianday(started_at) - julianday(COALESCE(?, 'now'))) < 0.5
        ORDER BY started_at DESC
        LIMIT 1
      `, [userId, routineId, startedAt])
    : groupId
      ? one(`
          SELECT id
          FROM workout_sessions
          WHERE user_id = ?
            AND status = 'ACTIVE'
            AND group_id = ?
            AND ABS(julianday(started_at) - julianday(COALESCE(?, 'now'))) < 0.5
          ORDER BY started_at DESC
          LIMIT 1
        `, [userId, groupId, startedAt])
      : null;
  if (existing) {
    // Session đang chạy được dùng lại: clientId của lần tạo này cũng trỏ vào nó
    if (clientIdOf(req)) clientRefs.remember(userId, clientIdOf(req), 'sessions', existing.id);
    res.json({ id: existing.id, reused: true });
    return;
  }
  const result = db.prepare(`
    INSERT INTO workout_sessions (user_id, routine_id, group_id, schedule_mode, started_at, synced_at)
    VALUES (?, ?, ?, ?, COALESCE(?, CURRENT_TIMESTAMP), CASE WHEN ? IS NULL THEN NULL ELSE CURRENT_TIMESTAMP END)
  `).run(userId, routineId, groupId, scheduleMode, startedAt, startedAt);
  if (clientIdOf(req)) clientRefs.remember(userId, clientIdOf(req), 'sessions', result.lastInsertRowid);
  res.status(201).json({ id: result.lastInsertRowid });
});

// Nhóm nhiều bài (hơn 7, không phải superset): bài lâu chưa tập lên trước
function lastDoneByExercise(userId, before = null) {
  return new Map(all(`
    SELECT wl.exercise_id, MAX(ws.completed_at) AS last
    FROM workout_logs wl
    JOIN workout_sessions ws ON ws.id = wl.session_id
    WHERE wl.user_id = ? AND ws.status = 'COMPLETED' AND (? IS NULL OR ws.completed_at < ?)
    GROUP BY wl.exercise_id
  `, [userId, before, before]).map((row) => [row.exercise_id, row.last]));
}

function staleFirst(userId, session, group, exercises) {
  if (session.routine_id || !group || group.isSuperset || exercises.length <= 7) return exercises;
  const last = lastDoneByExercise(userId, session.started_at);
  return [...exercises].sort((a, b) => String(last.get(a.id) || '').localeCompare(String(last.get(b.id) || '')));
}

app.get('/api/sessions/active', (req, res) => {
  const userId = getUserId(req);
  cleanupStaleActiveSessions(userId);
  const sessions = all(`
    SELECT *
    FROM workout_sessions
    WHERE user_id = ? AND status = 'ACTIVE'
    ORDER BY started_at DESC
  `, [userId]);
  if (!sessions.length) return res.json(null);
  const payload = sessions.map((session) => {
    const routine = session.routine_id ? getRoutine(session.routine_id, userId) : null;
    const group = session.group_id ? (() => {
      const row = one('SELECT name, is_superset, superset_rounds FROM custom_groups WHERE id = ? AND user_id = ?', [session.group_id, userId]);
      return {
        id: session.group_id,
        name: row?.name,
        isSuperset: Boolean(row?.is_superset),
        supersetRounds: Math.max(1, Number(row?.superset_rounds || 1)),
        exercises: getGroupExercises(session.group_id)
      };
    })() : null;
    const counts = all('SELECT exercise_id, COUNT(*) AS completed_sets FROM workout_logs WHERE session_id = ? AND user_id = ? GROUP BY exercise_id', [session.id, userId]);
    const countByExercise = new Map(counts.map((row) => [row.exercise_id, row.completed_sets]));
    const exercises = staleFirst(userId, session, group, routine?.exercises || group?.exercises || []).map((exercise) => ({ ...exercise, completedSets: countByExercise.get(exercise.id) || 0 }));
    return { session, routine, group, exercises };
  });
  res.json({ session: payload[0].session, routine: payload[0].routine, group: payload[0].group, exercises: payload[0].exercises, sessions: payload });
});

app.get('/api/sessions/:id', (req, res) => {
  const userId = getUserId(req);
  const session = one('SELECT * FROM workout_sessions WHERE id = ? AND user_id = ?', [Number(req.params.id), userId]);
  if (!session) return res.status(404).json({ error: 'Session not found' });
  const routine = session.routine_id ? getRoutine(session.routine_id, userId) : null;
  const groupRow = session.group_id ? one('SELECT id, name, is_superset, superset_rounds FROM custom_groups WHERE id = ? AND user_id = ?', [session.group_id, userId]) : null;
  const group = groupRow ? {
    id: groupRow.id,
    name: groupRow.name,
    isSuperset: Boolean(groupRow.is_superset),
    supersetRounds: Math.max(1, Number(groupRow.superset_rounds || 1)),
    exercises: getGroupExercises(session.group_id)
  } : null;
  const counts = all('SELECT exercise_id, COUNT(*) AS completed_sets FROM workout_logs WHERE session_id = ? AND user_id = ? GROUP BY exercise_id', [session.id, userId]);
  const countByExercise = new Map(counts.map((row) => [row.exercise_id, row.completed_sets]));
  const exercises = staleFirst(userId, session, group, routine?.exercises || group?.exercises || []).map((exercise) => ({ ...exercise, completedSets: countByExercise.get(exercise.id) || 0 }));
  res.json({ session, routine, group, exercises });
});

app.get('/api/sessions/:id/detail', (req, res) => {
  const userId = getUserId(req);
  const sessionId = Number(req.params.id);
  const session = one(`
    SELECT
      ws.*,
      CAST((julianday(ws.completed_at) - julianday(ws.started_at)) * 86400 AS INTEGER) AS duration_seconds,
      r.name AS routine_name,
      cg.name AS group_name
    FROM workout_sessions ws
    LEFT JOIN routines r ON r.id = ws.routine_id
    LEFT JOIN custom_groups cg ON cg.id = ws.group_id
    WHERE ws.id = ? AND ws.user_id = ?
  `, [sessionId, userId]);
  if (!session) return res.status(404).json({ error: 'Session not found' });

  const rows = all(`
    SELECT
      wl.*,
      e.name,
      e.target,
      e.equipment,
      e.category,
      e.image_path,
      e.gif_path,
      en.log_template,
      en.load_direction
    FROM workout_logs wl
    JOIN exercises e ON e.id = wl.exercise_id
    LEFT JOIN exercise_notes en ON en.user_id = wl.user_id AND en.exercise_id = wl.exercise_id
    WHERE wl.session_id = ? AND wl.user_id = ?
    ORDER BY wl.completed_at, wl.id
  `, [sessionId, userId]);

  const byExercise = new Map();
  for (const row of rows) {
    if (!byExercise.has(row.exercise_id)) {
      const previousSession = one(`
        SELECT ws.id, ws.completed_at
        FROM workout_sessions ws
        JOIN workout_logs wl ON wl.session_id = ws.id
        WHERE wl.user_id = ?
          AND wl.exercise_id = ?
          AND ws.status = 'COMPLETED'
          AND ws.id <> ?
          AND ws.completed_at <= ?
        ORDER BY ws.completed_at DESC, ws.id DESC
        LIMIT 1
      `, [userId, row.exercise_id, sessionId, session.completed_at || session.started_at]);
      const template = normalizeLogTemplate(row.log_template || 'strength');
      const assisted = templateHasWeight(template) && isAssistedExercise(row, row.load_direction || 'auto');
      const priorRows = all(`
        SELECT wl.*
        FROM workout_logs wl
        JOIN workout_sessions ws ON ws.id = wl.session_id
        WHERE wl.user_id = ? AND wl.exercise_id = ? AND ws.status = 'COMPLETED' AND ws.id <> ? AND ws.completed_at <= ?
      `, [userId, row.exercise_id, sessionId, session.completed_at || session.started_at]);
      const previous = all(`
        SELECT wl.id, wl.set_index, wl.weight_kg, wl.weight_unit, wl.reps, wl.metrics_json, wl.completed_at, wl.set_type
        FROM workout_logs wl
        WHERE wl.user_id = ?
          AND wl.exercise_id = ?
          AND wl.session_id = ?
        ORDER BY wl.set_index ASC
      `, [userId, row.exercise_id, previousSession?.id || 0]).map((set) => ({
        id: set.id,
        setIndex: set.set_index,
        weightKg: set.weight_kg,
        weightUnit: set.weight_unit || 'kg',
        reps: set.reps,
        setType: set.set_type,
        metrics: normalizeMetrics(set.metrics_json || {}),
        completedAt: set.completed_at
      }));
      byExercise.set(row.exercise_id, {
        id: row.exercise_id,
        name: row.name,
        target: row.target,
        equipment: row.equipment,
        imageUrl: assetUrl(row.image_path),
        gifUrl: assetUrl(row.gif_path),
        logTemplate: template,
        assisted,
        priorPr: buildPrStats(priorRows, template, assisted).primary,
        rows: [],
        sets: [],
        previous,
        previousCompletedAt: previousSession?.completed_at || null
      });
    }
    byExercise.get(row.exercise_id).rows.push(row);
    byExercise.get(row.exercise_id).sets.push({
      id: row.id,
      setIndex: row.set_index,
      weightKg: row.weight_kg,
      weightUnit: row.weight_unit || 'kg',
      reps: row.reps,
      setType: row.set_type,
      metrics: normalizeMetrics(row.metrics_json || {}),
      completedAt: row.completed_at
    });
  }

  const exercises = Array.from(byExercise.values()).map(({ rows: exerciseRows, priorPr, ...exercise }) => {
    // Bài trợ lực không có "khối lượng tạ"; mức tốt nhất của nó là trợ lực thấp nhất
    const volumeOf = (sets) => (exercise.assisted ? 0 : Math.round(sets.filter((set) => !isWarmup(set)).reduce((sum, set) => sum + Number(set.weightKg || 0) * Number(set.reps || 0), 0) * 100) / 100);
    const bestOf = (list) => {
      const sets = list.filter((set) => !isWarmup(set));
      if (!sets.length) return 0;
      const weights = sets.map((set) => Number(set.weightKg || 0));
      return exercise.assisted ? Math.min(...weights) : Math.max(...weights);
    };
    const currentPr = buildPrStats(exerciseRows, exercise.logTemplate, exercise.assisted).primary;
    const isPr = Boolean(priorPr && currentPr && priorPr.kind === currentPr.kind
      && (['assist', 'pace'].includes(currentPr.kind) ? currentPr.value < priorPr.value : currentPr.value > priorPr.value));
    return {
      ...exercise,
      volume: volumeOf(exercise.sets),
      previousVolume: volumeOf(exercise.previous),
      maxWeight: bestOf(exercise.sets),
      previousMaxWeight: bestOf(exercise.previous),
      progress: compareProgress({ template: exercise.logTemplate, assisted: exercise.assisted, sets: exercise.sets, previous: exercise.previous }),
      isPr
    };
  });

  const totalSets = exercises.reduce((sum, exercise) => sum + exercise.sets.length, 0);
  const totalVolume = exercises.reduce((sum, exercise) => sum + exercise.volume, 0);
  const previousTotalVolume = exercises.reduce((sum, exercise) => sum + exercise.previousVolume, 0);
  // Bài tập lần đầu chưa có gì để so nên không tính vào tỉ lệ tiến bộ
  const comparableCount = exercises.filter((exercise) => exercise.progress !== 'first').length;
  const improvedCount = exercises.filter((exercise) => exercise.progress === 'improved').length;
  const isFirstSession = !one("SELECT 1 AS x FROM workout_sessions WHERE user_id = ? AND status = 'COMPLETED' AND id <> ? AND completed_at <= ?", [userId, sessionId, session.completed_at || session.started_at]);
  res.json({
    session: { ...session, duration_minutes: formatMinutes(session.duration_seconds) },
    isFirstSession,
    exercises,
    summary: {
      totalSets,
      totalVolume,
      previousTotalVolume,
      improvedCount,
      comparableCount,
      exerciseCount: exercises.length,
      effectiveness: comparableCount ? Math.round((improvedCount / comparableCount) * 100) : 0
    }
  });
});

// Ghi bù buổi cũ và sửa buổi đã lưu: nhận cả danh sách set một lần
function normalizeSetType(value) {
  return ['warmup', 'drop', 'failure'].includes(value) ? value : 'normal';
}

function readSessionBody(userId, body) {
  const fail = (message) => { throw Object.assign(new Error(message), { status: 400 }); };
  const startedAt = clientTime(body.startedAt);
  const completedAt = clientTime(body.completedAt);
  if (!startedAt || !completedAt || completedAt < startedAt) fail('Invalid time');
  const exercises = Array.isArray(body.exercises) ? body.exercises : [];
  let total = 0;
  for (const item of exercises) {
    if (!one('SELECT id FROM exercises WHERE id = ? AND (custom_user_id IS NULL OR custom_user_id = ?)', [item.exerciseId, userId])) fail('Unknown exercise');
    for (const set of item.sets || []) {
      const weight = Number(set.weightKg || 0);
      const reps = Number(set.reps || 0);
      if (!Number.isFinite(weight) || weight < 0 || weight > 5000 || !Number.isFinite(reps) || reps < 0 || reps > 100000) fail('Invalid set');
      total += 1;
    }
  }
  if (!total || total > 500) fail('Invalid number of sets');
  return { startedAt, completedAt, exercises };
}

function writeSessionLogs(userId, sessionId, { completedAt, exercises }) {
  const existing = new Map(all('SELECT * FROM workout_logs WHERE session_id = ? AND user_id = ?', [sessionId, userId]).map((row) => [row.id, row]));
  db.prepare('DELETE FROM workout_logs WHERE session_id = ? AND user_id = ?').run(sessionId, userId);
  const insert = db.prepare(`INSERT INTO workout_logs (session_id, user_id, exercise_id, set_index, weight_kg, weight_unit, reps, metrics_json, client_id, completed_at, set_type)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const index = new Map();
  for (const item of exercises) {
    for (const set of item.sets || []) {
      const old = existing.get(Number(set.id));
      const next = (index.get(item.exerciseId) || 0) + 1;
      index.set(item.exerciseId, next);
      // Set cũ giữ đơn vị, số đo phụ và mã đồng bộ
      insert.run(sessionId, userId, item.exerciseId, next, Number(set.weightKg || 0), old?.weight_unit || 'kg', Number(set.reps || 0), old?.metrics_json || '{}', old?.client_id || null, completedAt, normalizeSetType(set.setType));
    }
  }
}

app.post('/api/sessions/backfill', (req, res) => {
  const userId = getUserId(req);
  const body = readSessionBody(userId, req.body);
  const id = db.transaction(() => {
    const sessionId = db.prepare("INSERT INTO workout_sessions (user_id, schedule_mode, status, started_at, completed_at) VALUES (?, 'FREE', 'COMPLETED', ?, ?)")
      .run(userId, body.startedAt, body.completedAt).lastInsertRowid;
    writeSessionLogs(userId, sessionId, body);
    return sessionId;
  })();
  res.status(201).json({ id });
});

app.put('/api/sessions/:id/edit', (req, res) => {
  const userId = getUserId(req);
  const sessionId = Number(req.params.id);
  if (!one("SELECT id FROM workout_sessions WHERE id = ? AND user_id = ? AND status = 'COMPLETED'", [sessionId, userId])) {
    return res.status(404).json({ error: 'Session not found' });
  }
  const body = readSessionBody(userId, req.body);
  db.transaction(() => {
    db.prepare('UPDATE workout_sessions SET started_at = ?, completed_at = ? WHERE id = ?').run(body.startedAt, body.completedAt, sessionId);
    writeSessionLogs(userId, sessionId, body);
  })();
  res.json({ ok: true });
});

app.delete('/api/sessions/:id', (req, res) => {
  const userId = getUserId(req);
  const sessionId = Number(req.params.id);
  const session = one('SELECT id FROM workout_sessions WHERE id = ? AND user_id = ?', [sessionId, userId]);
  if (!session) return res.status(404).json({ error: 'Session not found' });
  const tx = db.transaction(() => {
    db.prepare('DELETE FROM workout_logs WHERE session_id = ? AND user_id = ?').run(sessionId, userId);
    db.prepare('DELETE FROM workout_sessions WHERE id = ? AND user_id = ?').run(sessionId, userId);
  });
  tx();
  res.json({ ok: true });
});

app.post('/api/sessions/:id/logs', (req, res) => {
  const userId = getUserId(req);
  requireBody(['exerciseId'], req.body);
  const sessionId = Number(req.params.id);
  if (!one('SELECT id FROM workout_sessions WHERE id = ? AND user_id = ?', [sessionId, userId])) {
    return res.status(404).json({ error: 'Session not found' });
  }
  for (const [field, max] of [['weightKg', 5000], ['reps', 100000]]) {
    if (req.body[field] === undefined || req.body[field] === null || req.body[field] === '') continue;
    const n = Number(req.body[field]);
    if (!Number.isFinite(n) || n < 0 || n > max) return res.status(400).json({ error: `Invalid ${field}` });
  }
  const exercisePref = one('SELECT log_template FROM exercise_notes WHERE user_id = ? AND exercise_id = ?', [userId, req.body.exerciseId]);
  const logTemplate = normalizeLogTemplate(exercisePref?.log_template || 'strength');
  if (templateHasWeight(logTemplate)) requireBody(['weightKg'], req.body);
  if (templateHasReps(logTemplate)) requireBody(['reps'], req.body);
  const rawMetrics = normalizeMetrics(req.body.metrics || {});
  const metrics = {};
  for (const key of normalizeMetricSchema(Object.keys(rawMetrics), logTemplate)) {
    metrics[key] = rawMetrics[key];
  }
  if (!templateHasWeight(logTemplate) && !templateHasReps(logTemplate) && Object.keys(metrics).length === 0) {
    const error = new Error(`Missing metrics for log template: ${logTemplate}`);
    error.status = 400;
    throw error;
  }
  const weightUnit = ['kg', 'lb'].includes(req.body.weightUnit) ? req.body.weightUnit : 'kg';
  const clientId = req.body.clientId ? String(req.body.clientId).slice(0, 80) : null;
  if (clientId) {
    const duplicate = one('SELECT id, set_index FROM workout_logs WHERE user_id = ? AND client_id = ?', [userId, clientId]);
    if (duplicate) return res.status(200).json({ id: duplicate.id, setIndex: duplicate.set_index, duplicate: true });
  }
  const setIndex = one('SELECT COALESCE(MAX(set_index), 0) + 1 AS next_set FROM workout_logs WHERE session_id = ? AND exercise_id = ?', [sessionId, req.body.exerciseId]).next_set;
  const result = db.prepare(`
    INSERT INTO workout_logs (session_id, user_id, exercise_id, set_index, weight_kg, weight_unit, reps, metrics_json, client_id, completed_at, set_type)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, CURRENT_TIMESTAMP), ?)
  `).run(sessionId, userId, req.body.exerciseId, setIndex, Number(req.body.weightKg || 0), weightUnit, Number(req.body.reps || 0), JSON.stringify(metrics), clientId, clientTime(req.body.completedAt), normalizeSetType(req.body.setType));
  if (req.body.isSuperset) {
    db.prepare('UPDATE workout_sessions SET used_superset = 1 WHERE id = ? AND user_id = ?').run(sessionId, userId);
  }
  res.status(201).json({ id: result.lastInsertRowid, setIndex });
});

app.delete('/api/logs/:id', (req, res) => {
  const userId = getUserId(req);
  const logId = Number(req.params.id);
  const log = one('SELECT * FROM workout_logs WHERE id = ? AND user_id = ?', [logId, userId]);
  if (!log) return res.status(404).json({ error: 'Không tìm thấy set' });

  db.transaction(() => {
    // 1. Xoá log
    db.prepare('DELETE FROM workout_logs WHERE id = ? AND user_id = ?').run(logId, userId);

    // 2. Re-number set_index cho các log còn lại của exercise trong session (tránh gap)
    const remaining = all(
      'SELECT id FROM workout_logs WHERE session_id = ? AND exercise_id = ? AND user_id = ? ORDER BY set_index ASC',
      [log.session_id, log.exercise_id, userId]
    );
    remaining.forEach((row, i) => {
      db.prepare('UPDATE workout_logs SET set_index = ? WHERE id = ?').run(i + 1, row.id);
    });

    // 3. Revert exercise_notes default_reps/default_weight_kg về set liền trước (nếu còn)
    const prevSet = remaining.length > 0
      ? one('SELECT weight_kg, reps FROM workout_logs WHERE id = ?', [remaining[remaining.length - 1].id])
      : null;

    if (prevSet) {
      db.prepare(`
        UPDATE exercise_notes SET default_reps = ?, default_weight_kg = ?
        WHERE user_id = ? AND exercise_id = ?
      `).run(prevSet.reps, prevSet.weight_kg, userId, log.exercise_id);
    }
  })();

  res.json({ ok: true });
});

app.patch('/api/logs/:id', (req, res) => {
  const userId = getUserId(req);
  const logId = Number(req.params.id);
  const log = one('SELECT * FROM workout_logs WHERE id = ? AND user_id = ?', [logId, userId]);
  if (!log) return res.status(404).json({ error: 'Không tìm thấy set' });
  if (req.body.weightKg === undefined && req.body.reps === undefined && req.body.metrics === undefined && req.body.setType === undefined) {
    const error = new Error('No fields to update');
    error.status = 400;
    throw error;
  }
  for (const [field, max] of [['weightKg', 5000], ['reps', 100000]]) {
    if (req.body[field] === undefined) continue;
    const n = Number(req.body[field]);
    if (!Number.isFinite(n) || n < 0 || n > max) return res.status(400).json({ error: `Invalid ${field}` });
  }
  const exercisePref = one('SELECT log_template FROM exercise_notes WHERE user_id = ? AND exercise_id = ?', [userId, log.exercise_id]);
  const logTemplate = normalizeLogTemplate(exercisePref?.log_template || 'strength');
  const weightUnit = ['kg', 'lb'].includes(req.body.weightUnit) ? req.body.weightUnit : log.weight_unit || 'kg';
  const rawMetrics = req.body.metrics === undefined ? normalizeMetrics(log.metrics_json || {}) : normalizeMetrics(req.body.metrics || {});
  const metrics = normalizeMetricSchema(Object.keys(rawMetrics), logTemplate).reduce((acc, key) => {
    acc[key] = rawMetrics[key];
    return acc;
  }, {});
  db.prepare('UPDATE workout_logs SET weight_kg = ?, weight_unit = ?, reps = ?, metrics_json = ?, set_type = ? WHERE id = ? AND user_id = ?')
    .run(
      req.body.weightKg === undefined ? Number(log.weight_kg || 0) : Number(req.body.weightKg || 0),
      weightUnit,
      req.body.reps === undefined ? Number(log.reps || 0) : Number(req.body.reps || 0),
      JSON.stringify(metrics),
      req.body.setType === undefined ? log.set_type : normalizeSetType(req.body.setType),
      logId,
      userId
    );
  res.json({ ok: true });
});

// Dữ liệu màn hình ghi set của một bài: set của buổi này, buổi trước, kỷ lục và tuỳ chọn của bài
function exerciseSetsPayload(userId, sessionId, exerciseId) {
  const current = all(`
    SELECT id, set_index, weight_kg, weight_unit, reps, metrics_json, completed_at, set_type
    FROM workout_logs
    WHERE user_id = ? AND session_id = ? AND exercise_id = ?
    ORDER BY set_index
  `, [userId, sessionId, exerciseId]);
  const previous = all(`
    SELECT wl.set_index, wl.weight_kg, wl.weight_unit, wl.reps, wl.metrics_json, wl.completed_at, wl.set_type
    FROM workout_logs wl
    JOIN workout_sessions ws ON ws.id = wl.session_id
    WHERE wl.user_id = ?
      AND wl.exercise_id = ?
      AND wl.session_id <> ?
      AND ws.status = 'COMPLETED'
      AND ws.completed_at = (
        SELECT MAX(ws2.completed_at)
        FROM workout_logs wl2
        JOIN workout_sessions ws2 ON ws2.id = wl2.session_id
        WHERE wl2.user_id = wl.user_id
          AND wl2.exercise_id = wl.exercise_id
          AND wl2.session_id <> ?
          AND ws2.status = 'COMPLETED'
      )
    ORDER BY wl.set_index
  `, [userId, exerciseId, sessionId, sessionId]);
  const preference = one('SELECT note, target_sets, weight_mode, manual_weight_kg, manual_weight_lb, manual_unit, default_reps, default_weight_kg, log_template, metric_schema_json, input_options_json, default_duration_unit, default_distance_unit, target_reps, load_direction FROM exercise_notes WHERE user_id = ? AND exercise_id = ?', [userId, exerciseId]);
  const loadDirection = normalizeLoadDirection(preference?.load_direction);
  const assisted = isAssistedExercise(one('SELECT name FROM exercises WHERE id = ?', [exerciseId]), loadDirection);
  const manualSetRows = all('SELECT set_index, manual_weight_kg, manual_weight_lb FROM exercise_set_manual WHERE user_id = ? AND exercise_id = ? ORDER BY set_index', [userId, exerciseId]);
  const manualSets = manualSetRows.map((row) => ({ setIndex: row.set_index, manualWeightKg: row.manual_weight_kg ?? null, manualWeightLb: row.manual_weight_lb ?? null }));
  const settings = one('SELECT default_sets, default_reps FROM user_settings WHERE user_id = ?', [userId]) || {};
  const completedRows = all(`
    SELECT wl.id, wl.session_id, wl.set_index, wl.weight_kg, wl.weight_unit, wl.reps, wl.metrics_json, wl.completed_at, wl.set_type
    FROM workout_logs wl
    JOIN workout_sessions ws ON ws.id = wl.session_id
    WHERE wl.user_id = ?
      AND wl.exercise_id = ?
      AND ws.status = 'COMPLETED'
    ORDER BY wl.completed_at, wl.id
  `, [userId, exerciseId]);
  const prStats = {
    ...buildPrStats(completedRows, normalizeLogTemplate(preference?.log_template || 'strength'), assisted),
    exerciseId
  };
  // All-time PR (legacy field): reuses the one-rep-max already derived above, no extra query needed.
  const allTimePR = assisted ? 0 : Number(prStats.template?.oneRm?.value || 0);
  const inputOptions = normalizeInputOptions(preference?.input_options_json || '{}', {
    template: {
      weightMode: preference?.weight_mode || 'KG',
      manualUnit: preference?.manual_unit || 'kg',
      durationUnit: preference?.default_duration_unit || 'sec',
      distanceUnit: preference?.default_distance_unit || 'km'
    }
  });

  return {
    exerciseId,
    current: current.map(logRow),
    previous: previous.map(logRow),
    allTimePR,
    prStats,
    note: preference?.note || '',
    targetSets: preference?.target_sets || settings.default_sets || 3,
    defaultReps: preference?.default_reps || settings.default_reps || 12,
    targetReps: preference?.target_reps || settings.default_reps || 12,
    loadDirection,
    assisted,
    defaultWeightKg: preference?.default_weight_kg ?? null,
    weightMode: preference?.weight_mode || 'KG',
    manualWeightKg: preference?.manual_weight_kg ?? null,
    manualWeightLb: preference?.manual_weight_lb ?? null,
    manualUnit: preference?.manual_unit || 'kg',
    logTemplate: preference ? normalizeLogTemplate(preference.log_template || 'strength') : null,
    metricSchema: normalizeMetricSchema(preference?.metric_schema_json || '[]', normalizeLogTemplate(preference?.log_template || 'strength')),
    inputOptions,
    defaultDurationUnit: ['sec', 'min'].includes(preference?.default_duration_unit) ? preference.default_duration_unit : 'sec',
    defaultDistanceUnit: ['km', 'mile', 'm'].includes(preference?.default_distance_unit) ? preference.default_distance_unit : 'km',
    manualSets
  };
}

app.get('/api/sessions/:id/exercises/:exerciseId/sets', (req, res) => {
  res.json(exerciseSetsPayload(getUserId(req), Number(req.params.id), req.params.exerciseId));
});

// Tải sẵn cho buổi tập tạo khi offline: mọi bài trong các nhóm của người dùng, chưa gắn với buổi nào
app.get('/api/offline-sets', (req, res) => {
  const userId = getUserId(req);
  const ids = all(`
    SELECT DISTINCT ge.exercise_id AS id
    FROM group_exercises ge
    JOIN custom_groups cg ON cg.id = ge.group_id
    WHERE cg.user_id = ?
    LIMIT 200
  `, [userId]).map((row) => row.id);
  res.json(Object.fromEntries(ids.map((id) => [id, exerciseSetsPayload(userId, 0, id)])));
});

app.put('/api/exercises/:id/manual-set', (req, res) => {
  const userId = getUserId(req);
  const setIndex = Math.max(1, Math.min(50, Number(req.body.setIndex || 1)));
  const manualWeightKg = req.body.manualWeightKg === null || req.body.manualWeightKg === undefined || req.body.manualWeightKg === ''
    ? null : Number(req.body.manualWeightKg);
  const manualWeightLb = req.body.manualWeightLb === null || req.body.manualWeightLb === undefined || req.body.manualWeightLb === ''
    ? null : Number(req.body.manualWeightLb);
  db.prepare(`
    INSERT INTO exercise_set_manual (user_id, exercise_id, set_index, manual_weight_kg, manual_weight_lb, updated_at)
    VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(user_id, exercise_id, set_index) DO UPDATE SET
      manual_weight_kg = COALESCE(excluded.manual_weight_kg, exercise_set_manual.manual_weight_kg),
      manual_weight_lb = COALESCE(excluded.manual_weight_lb, exercise_set_manual.manual_weight_lb),
      updated_at = CURRENT_TIMESTAMP
  `).run(userId, req.params.id, setIndex, manualWeightKg, manualWeightLb);
  res.json({ ok: true, setIndex, manualWeightKg, manualWeightLb });
});

// Phần cơ người dùng tự sửa cho từng bài, kèm mức tạ gần nhất để hiện trong danh sách bài theo phần cơ
app.get('/api/exercise-parts', (req, res) => {
  const userId = getUserId(req);
  const overrides = Object.fromEntries(all('SELECT exercise_id, parts FROM exercise_parts WHERE user_id = ?', [userId])
    .map((row) => [row.exercise_id, safeJsonParse(row.parts, [])]));
  const last = {};
  for (const row of all(`
    SELECT wl.exercise_id, wl.weight_kg, wl.weight_unit, wl.reps, wl.completed_at
    FROM workout_logs wl WHERE wl.user_id = ? AND wl.set_type <> 'warmup'
    ORDER BY wl.completed_at, wl.id
  `, [userId])) last[row.exercise_id] = { weightKg: row.weight_kg, unit: row.weight_unit, reps: row.reps, at: row.completed_at };
  res.json({ overrides, last });
});

app.put('/api/exercises/:id/parts', (req, res) => {
  const userId = getUserId(req);
  if (!one('SELECT id FROM exercises WHERE id = ? AND (custom_user_id IS NULL OR custom_user_id = ?)', [req.params.id, userId])) return res.status(404).json({ error: 'Not found' });
  const parts = cleanParts(req.body.parts);
  if (parts.length) db.prepare('INSERT OR REPLACE INTO exercise_parts (user_id, exercise_id, parts) VALUES (?, ?, ?)').run(userId, req.params.id, JSON.stringify(parts));
  else db.prepare('DELETE FROM exercise_parts WHERE user_id = ? AND exercise_id = ?').run(userId, req.params.id);
  res.json({ ok: true, parts });
});

function cleanParts(value) {
  const list = typeof value === 'string' ? safeJsonParse(value, []) : value;
  return [...new Set((Array.isArray(list) ? list : []).map(String).filter((id) => /^[a-z]+\.[a-z]+$/.test(id)))].slice(0, 8);
}

function restoreExerciseParts(userId, rows) {
  for (const row of rows || []) {
    const parts = cleanParts(row.parts);
    if (!parts.length || !one('SELECT id FROM exercises WHERE id = ?', [row.exercise_id])) continue;
    db.prepare('INSERT OR IGNORE INTO exercise_parts (user_id, exercise_id, parts) VALUES (?, ?, ?)').run(userId, row.exercise_id, JSON.stringify(parts));
  }
}

app.put('/api/exercises/:id/note', (req, res) => {
  const userId = getUserId(req);
  db.prepare(`
    INSERT INTO exercise_notes (user_id, exercise_id, note, target_sets, weight_mode, manual_weight_kg, default_reps, default_weight_kg, updated_at)
    VALUES (
      ?, ?, ?,
      COALESCE((SELECT target_sets FROM exercise_notes WHERE user_id = ? AND exercise_id = ?), 3),
      COALESCE((SELECT weight_mode FROM exercise_notes WHERE user_id = ? AND exercise_id = ?), 'KG'),
      (SELECT manual_weight_kg FROM exercise_notes WHERE user_id = ? AND exercise_id = ?),
      (SELECT default_reps FROM exercise_notes WHERE user_id = ? AND exercise_id = ?),
      (SELECT default_weight_kg FROM exercise_notes WHERE user_id = ? AND exercise_id = ?),
      CURRENT_TIMESTAMP
    )
    ON CONFLICT(user_id, exercise_id) DO UPDATE SET note = excluded.note, updated_at = CURRENT_TIMESTAMP
  `).run(userId, req.params.id, req.body.note || '', userId, req.params.id, userId, req.params.id, userId, req.params.id, userId, req.params.id, userId, req.params.id);
  res.json({ ok: true });
});

app.put('/api/exercises/:id/preferences', (req, res) => {
  const userId = getUserId(req);
  const previous = one('SELECT note, target_sets, weight_mode, manual_weight_kg, manual_weight_lb, manual_unit, default_reps, default_weight_kg, log_template, metric_schema_json, input_options_json, default_duration_unit, default_distance_unit, target_reps, load_direction FROM exercise_notes WHERE user_id = ? AND exercise_id = ?', [userId, req.params.id]) || {};
  const targetReps = req.body.targetReps === undefined
    ? (previous.target_reps ?? null)
    : (Number(req.body.targetReps) > 0 ? Math.min(100, Math.round(Number(req.body.targetReps))) : null);
  const loadDirection = normalizeLoadDirection(req.body.loadDirection === undefined ? previous.load_direction : req.body.loadDirection);
  const targetSets = req.body.targetSets === undefined ? Number(previous.target_sets || 3) : Math.max(1, Math.min(20, Number(req.body.targetSets || 3)));
  const requestedMode = String(req.body.weightMode || previous.weight_mode || 'KG').toUpperCase();
  const weightMode = ['KG', 'LB', 'MANUAL'].includes(requestedMode) ? requestedMode : 'KG';
  const manualWeightKg = req.body.manualWeightKg === undefined
    ? previous.manual_weight_kg ?? null
    : (req.body.manualWeightKg === null || req.body.manualWeightKg === '' ? null : Number(req.body.manualWeightKg));
  const manualWeightLb = req.body.manualWeightLb === undefined
    ? previous.manual_weight_lb ?? null
    : (req.body.manualWeightLb === null || req.body.manualWeightLb === '' ? null : Number(req.body.manualWeightLb));
  const requestedUnit = String(req.body.manualUnit || previous.manual_unit || 'kg').toLowerCase();
  const manualUnit = ['kg', 'lb'].includes(requestedUnit) ? requestedUnit : 'kg';
  const defaultReps = req.body.defaultReps === undefined
    ? (previous.default_reps ?? null)
    : Math.max(1, Math.min(100, Number(req.body.defaultReps || 12)));
  const defaultWeightKg = req.body.defaultWeightKg === undefined
    ? (previous.default_weight_kg ?? null)
    : (req.body.defaultWeightKg === null || req.body.defaultWeightKg === '' ? null : Number(req.body.defaultWeightKg));
  const logTemplate = req.body.logTemplate === undefined
    ? normalizeLogTemplate(previous.log_template || 'strength')
    : normalizeLogTemplate(req.body.logTemplate);
  const metricSchema = req.body.metricSchema === undefined
    ? normalizeMetricSchema(previous.metric_schema_json || '[]', logTemplate)
    : normalizeMetricSchema(req.body.metricSchema || [], logTemplate);
  const defaultDurationUnit = req.body.defaultDurationUnit === undefined
    ? (['sec', 'min'].includes(previous.default_duration_unit) ? previous.default_duration_unit : 'sec')
    : (['sec', 'min'].includes(req.body.defaultDurationUnit) ? req.body.defaultDurationUnit : 'sec');
  const defaultDistanceUnit = req.body.defaultDistanceUnit === undefined
    ? (['km', 'mile', 'm'].includes(previous.default_distance_unit) ? previous.default_distance_unit : 'km')
    : (['km', 'mile', 'm'].includes(req.body.defaultDistanceUnit) ? req.body.defaultDistanceUnit : 'km');
  const inputOptions = req.body.inputOptions === undefined
    ? normalizeInputOptions(previous.input_options_json || '{}', {
      template: { weightMode, manualUnit, durationUnit: defaultDurationUnit, distanceUnit: defaultDistanceUnit }
    })
    : normalizeInputOptions(req.body.inputOptions, {
      template: { weightMode, manualUnit, durationUnit: defaultDurationUnit, distanceUnit: defaultDistanceUnit }
    });
  db.prepare(`
    INSERT INTO exercise_notes (user_id, exercise_id, note, target_sets, weight_mode, manual_weight_kg, manual_weight_lb, manual_unit, default_reps, default_weight_kg, log_template, metric_schema_json, input_options_json, default_duration_unit, default_distance_unit, target_reps, load_direction, updated_at)
    VALUES (?, ?, COALESCE(?, ''), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(user_id, exercise_id) DO UPDATE SET
      target_sets = excluded.target_sets,
      weight_mode = excluded.weight_mode,
      manual_weight_kg = excluded.manual_weight_kg,
      manual_weight_lb = excluded.manual_weight_lb,
      manual_unit = excluded.manual_unit,
      default_reps = excluded.default_reps,
      default_weight_kg = excluded.default_weight_kg,
      log_template = excluded.log_template,
      metric_schema_json = excluded.metric_schema_json,
      input_options_json = excluded.input_options_json,
      default_duration_unit = excluded.default_duration_unit,
      default_distance_unit = excluded.default_distance_unit,
      target_reps = excluded.target_reps,
      load_direction = excluded.load_direction,
      updated_at = CURRENT_TIMESTAMP
  `).run(userId, req.params.id, previous.note || '', targetSets, weightMode, manualWeightKg, manualWeightLb, manualUnit, defaultReps, defaultWeightKg, logTemplate, JSON.stringify(metricSchema), JSON.stringify(inputOptions), defaultDurationUnit, defaultDistanceUnit, targetReps, loadDirection);
  res.json({ ok: true, targetReps, loadDirection, targetSets, weightMode, manualWeightKg, manualWeightLb, manualUnit, defaultReps, defaultWeightKg, logTemplate, metricSchema, inputOptions, defaultDurationUnit, defaultDistanceUnit });
});

app.get('/api/exercises/:id/last-log', (req, res) => {
  const userId = getUserId(req);
  const row = one(`
    SELECT weight_kg, reps, completed_at
    FROM workout_logs
    WHERE user_id = ? AND exercise_id = ?
    ORDER BY completed_at DESC
    LIMIT 1
  `, [userId, req.params.id]);
  res.json(row || null);
});

app.post('/api/sessions/:id/complete', (req, res) => {
  const userId = getUserId(req);
  const session = one('SELECT * FROM workout_sessions WHERE id = ? AND user_id = ?', [Number(req.params.id), userId]);
  if (!session) return res.status(404).json({ error: 'Session not found' });
  const logCount = one('SELECT COUNT(*) AS total FROM workout_logs WHERE session_id = ? AND user_id = ?', [session.id, userId]).total;
  if (logCount === 0) {
    db.prepare('DELETE FROM workout_sessions WHERE id = ? AND user_id = ?').run(session.id, userId);
    res.json({ ok: true, discarded: true, suggestion: smartSuggestion(userId) });
    return;
  }

  const tx = db.transaction(() => {
    db.prepare("UPDATE workout_sessions SET status = 'COMPLETED', completed_at = MAX(started_at, COALESCE(?, CURRENT_TIMESTAMP)) WHERE id = ?").run(clientTime(req.body?.completedAt), session.id);
    // Weekly Goal mode: không advance, đếm theo completed_at trong tuần
  });
  tx();
  res.json({ ok: true, suggestion: smartSuggestion(userId) });
});

app.get('/api/analytics', (req, res) => {
  const userId = getUserId(req);
  cleanupStaleActiveSessions(userId);
  const assistedList = assistedExerciseIds(userId);
  const assistedSet = new Set(assistedList);
  const assistedIds = JSON.stringify(assistedList);
  const exerciseRows = all(`
    SELECT
      e.name,
      l.exercise_id,
      date(l.completed_at, 'localtime') AS day,
      MAX(l.weight_kg) AS max_weight,
      MIN(CASE WHEN l.reps > 0 THEN l.weight_kg END) AS min_weight,
      GROUP_CONCAT(DISTINCT COALESCE(l.weight_unit, 'kg')) AS weight_units,
      SUM(l.weight_kg * l.reps) AS volume,
      COUNT(*) AS sets,
      SUM(l.reps) AS reps
    FROM workout_logs l
    JOIN exercises e ON e.id = l.exercise_id
    WHERE l.user_id = ? AND l.set_type <> 'warmup'
    GROUP BY l.exercise_id, date(l.completed_at, 'localtime')
    ORDER BY day ASC, e.name ASC
  `, [userId]).map(({ min_weight: minWeight, ...row }) => (assistedSet.has(row.exercise_id)
    ? { ...row, assisted: true, max_weight: minWeight ?? row.max_weight, volume: 0 }
    : row));
  const sessionRows = all(`
    SELECT
      ws.id,
      COALESCE(r.name, cg.name, 'Buổi tập tự do') AS name,
      ws.completed_at,
        date(ws.completed_at, 'localtime') AS day,
        CAST((julianday(ws.completed_at) - julianday(ws.started_at)) * 86400 AS INTEGER) AS duration_seconds,
        COUNT(wl.id) AS sets,
        COALESCE(SUM(wl.reps), 0) AS reps,
        COALESCE(MAX(wl.weight_kg), 0) AS max_weight,
        COALESCE(SUM(${LOAD_VOLUME_SQL}), 0) AS volume
    FROM workout_sessions ws
    LEFT JOIN routines r ON r.id = ws.routine_id
    LEFT JOIN custom_groups cg ON cg.id = ws.group_id
    LEFT JOIN workout_logs wl ON wl.session_id = ws.id
    WHERE ws.user_id = ? AND ws.status = 'COMPLETED'
    GROUP BY ws.id
    ORDER BY ws.completed_at ASC
  `, [assistedIds, userId]).map((row) => ({
    ...row,
    duration_minutes: formatMinutes(row.duration_seconds)
  }));
  const exercises = all(`
    SELECT DISTINCT e.id, e.name, e.image_path, e.gif_path
    FROM workout_logs wl
    JOIN exercises e ON e.id = wl.exercise_id
    WHERE wl.user_id = ?
    ORDER BY e.name
  `, [userId]).map((row) => ({ id: row.id, name: row.name, imageUrl: assetUrl(row.image_path), gifUrl: assetUrl(row.gif_path) }));
  const routines = all(`
    SELECT DISTINCT COALESCE(r.id, -ws.group_id, 0) AS id, COALESCE(r.name, cg.name, 'Buổi tập tự do') AS name
    FROM workout_sessions ws
    LEFT JOIN routines r ON r.id = ws.routine_id
    LEFT JOIN custom_groups cg ON cg.id = ws.group_id
    WHERE ws.user_id = ? AND ws.status = 'COMPLETED'
    ORDER BY name
  `, [userId]);
  res.json({ exercises, exerciseRows, routines, sessionRows });
});

app.get('/api/body-weight', (req, res) => {
  const userId = getUserId(req);
  res.json(all('SELECT * FROM body_weight_logs WHERE user_id = ? ORDER BY logged_at ASC', [userId]));
});

app.get('/api/body-weight/recent', (req, res) => {
  const userId = getUserId(req);
  // Previously grouped by calendar day (5 most recent days, one row per day) — but a multi-photo
  // scan batch (see POST /api/body-composition/scan, up to 10 at once) is explicitly meant for
  // backfilling several past weigh-ins at once, which routinely means more than 5 distinct days
  // and/or more than one entry on the same day. That grouping silently dropped every row it didn't
  // keep, with nothing in the UI indicating anything was hidden — indistinguishable from the save
  // having failed. Plain "most recent N rows" shows everything that was actually saved.
  //
  // No LIMIT: the client list already scrolls its own fixed-height container instead of paging, so
  // a row count cap here only meant a save could look "missing" again whenever a misdated entry (or
  // just a long history) pushed something past the cutoff — same failure mode the switch away from
  // day-grouping was fixing, just with a fixed number instead.
  res.json(all('SELECT * FROM body_weight_logs WHERE user_id = ? ORDER BY logged_at DESC', [userId]));
});

function checkBodyWeight({ weight, unit }) {
  const value = Number(weight);
  if (!Number.isFinite(value) || value <= 0 || value > 1500 || !['kg', 'lb'].includes(unit)) throw Object.assign(new Error('Cân nặng không hợp lệ'), { status: 400 });
}

app.post('/api/body-weight', (req, res) => {
  const userId = getUserId(req);
  requireBody(['weight', 'unit'], req.body);
  checkBodyWeight(req.body);
  if (reuseByClientId(req, res, 'bodyweight', 'body_weight_logs', userId)) return;
  const result = db.prepare('INSERT INTO body_weight_logs (user_id, weight, unit, logged_at) VALUES (?, ?, ?, COALESCE(?, CURRENT_TIMESTAMP))').run(userId, Number(req.body.weight), req.body.unit, clientTime(req.body.loggedAt));
  if (clientIdOf(req)) clientRefs.remember(userId, clientIdOf(req), 'bodyweight', result.lastInsertRowid);
  res.status(201).json({ id: result.lastInsertRowid });
});

// Lets the confirm-form-free "auto-filled" weight entries created alongside a scan (see POST
// /api/body-composition below) be corrected in place — OCR can misread the weight, and re-scanning
// isn't the only way to fix that.
app.patch('/api/body-weight/:id', (req, res) => {
  const userId = getUserId(req);
  requireBody(['weight', 'unit'], req.body);
  checkBodyWeight(req.body);
  const result = db.prepare('UPDATE body_weight_logs SET weight = ?, unit = ? WHERE id = ? AND user_id = ?')
    .run(Number(req.body.weight), req.body.unit, Number(req.params.id), userId);
  if (result.changes === 0) {
    const error = new Error('Not found');
    error.status = 404;
    throw error;
  }
  res.json({ ok: true });
});

// Removes only this weight-tracker entry — if it came from a scan (source_composition_id set),
// the underlying body_composition_logs report is untouched and still reachable via "view latest
// scan"; deleting the full report is a separate action on the report page itself
// (DELETE /api/body-composition/:id below).
app.delete('/api/body-weight/:id', (req, res) => {
  const userId = getUserId(req);
  db.prepare('DELETE FROM body_weight_logs WHERE id = ? AND user_id = ?').run(Number(req.params.id), userId);
  res.json({ ok: true });
});

const BODY_COMPOSITION_FIELDS = [
  'weight_kg', 'weight_grade', 'body_score', 'bmi', 'bmi_grade', 'body_fat_percent', 'body_fat_grade',
  'body_water_mass_kg', 'fat_mass_kg', 'bone_mineral_mass_kg', 'protein_mass_kg',
  'muscle_mass_kg', 'muscle_mass_grade', 'muscle_percent', 'muscle_percent_grade',
  'body_water_percent', 'body_water_percent_grade', 'protein_percent', 'protein_percent_grade',
  'bone_mineral_percent', 'bone_mineral_percent_grade', 'skeletal_muscle_kg', 'skeletal_muscle_grade',
  'visceral_fat_rating', 'visceral_fat_grade', 'bmr_kcal', 'bmr_grade', 'waist_hip_ratio', 'waist_hip_grade',
  'body_age', 'fat_free_weight_kg', 'heart_rate_bpm', 'heart_rate_grade', 'body_type_zone',
  'standard_weight_kg', 'weight_control_kg', 'fat_control_kg', 'muscle_control_text'
];

app.get('/api/body-composition', (req, res) => {
  const userId = getUserId(req);
  res.json(all('SELECT * FROM body_composition_logs WHERE user_id = ? ORDER BY logged_at ASC', [userId]));
});

// OCR the uploaded scale-report screenshot and return the extracted fields as a draft —
// nothing is written to body_composition_logs here, the client shows an editable confirm
// form first since OCR on this many fields will sometimes miss or misread a value.
app.post('/api/body-composition/scan', async (req, res) => {
  requireBody(['photo'], req.body);
  const photoPath = saveUploadedDataUrl(req.body.photo, 'bodycomp');
  const absolutePath = path.join(uploadDir, photoPath.replace(/^\/uploads\//, ''));
  const { fields, rawText, rawRegionText } = await ocrBodyCompositionImage(absolutePath);
  res.json({ photoPath, fields, rawText, rawRegionText });
});

app.post('/api/body-composition', (req, res) => {
  const userId = getUserId(req);
  const columns = ['user_id', 'photo_path', 'logged_at'];
  const values = [userId, req.body.photoPath || null, req.body.loggedAt || new Date().toISOString()];
  for (const field of BODY_COMPOSITION_FIELDS) {
    if (req.body[field] === undefined) continue;
    columns.push(field);
    values.push(req.body[field]);
  }
  const placeholders = columns.map(() => '?').join(', ');
  const result = db.prepare(`INSERT INTO body_composition_logs (${columns.join(', ')}) VALUES (${placeholders})`).run(...values);
  // Auto-fills the plain body-weight tracker from the scan's weight reading too, so the user
  // doesn't have to separately re-type the same number there — kept as its own row (not just
  // read off body_composition_logs at display time) so it can be corrected independently if OCR
  // misread the weight, via PATCH /api/body-weight/:id.
  if (req.body.weight_kg !== undefined && req.body.weight_kg !== null) {
    db.prepare('INSERT INTO body_weight_logs (user_id, weight, unit, logged_at, source_composition_id) VALUES (?, ?, ?, ?, ?)')
      .run(userId, Number(req.body.weight_kg), 'kg', req.body.loggedAt || new Date().toISOString(), result.lastInsertRowid);
  }
  res.status(201).json({ id: result.lastInsertRowid });
});

app.delete('/api/body-composition/:id', (req, res) => {
  const userId = getUserId(req);
  db.prepare('DELETE FROM body_composition_logs WHERE id = ? AND user_id = ?').run(Number(req.params.id), userId);
  res.json({ ok: true });
});

// Reference ranges (the Under/Standard/Good boundary numbers shown on each metric's detail
// popup) come from the scale's own algorithm based on the user's age/gender/height, so they're
// captured once per metric rather than re-extracted on every weigh-in scan.
app.get('/api/body-composition/ranges', (req, res) => {
  const userId = getUserId(req);
  const rows = all('SELECT metric_key, boundaries_json FROM body_metric_ranges WHERE user_id = ?', [userId]);
  const ranges = {};
  for (const row of rows) {
    ranges[row.metric_key] = safeJsonParse(row.boundaries_json, []);
  }
  res.json(ranges);
});

app.put('/api/body-composition/ranges/:metricKey', (req, res) => {
  const userId = getUserId(req);
  const metricKey = req.params.metricKey;
  if (!BODY_COMPOSITION_METRIC_DEFS.some((def) => def.key === metricKey)) {
    const error = new Error('Unknown metric');
    error.status = 400;
    throw error;
  }
  const boundaries = Array.isArray(req.body.boundaries) ? req.body.boundaries : [];
  db.prepare(`
    INSERT INTO body_metric_ranges (user_id, metric_key, boundaries_json, updated_at)
    VALUES (?, ?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(user_id, metric_key) DO UPDATE SET boundaries_json = excluded.boundaries_json, updated_at = CURRENT_TIMESTAMP
  `).run(userId, metricKey, JSON.stringify(boundaries));
  res.json({ ok: true });
});

function importBackupData(userId, backup) {
  const data = backup?.data || backup;
  if (!data || typeof data !== 'object') {
    const error = new Error('File backup không hợp lệ');
    error.status = 400;
    throw error;
  }
  // Bỏ qua data.user (tên/avatar/pass) — giữ nguyên thông tin user hiện tại
  const settingColumns = new Set(all('PRAGMA table_info(user_settings)').map((col) => col.name));
  const tx = db.transaction(() => {
    restoreUploadedFiles(data.uploads);
    if (data.user) {
      db.prepare('UPDATE users SET name = COALESCE(?, name), avatar = COALESCE(?, avatar) WHERE id = ?').run(data.user.name || null, data.user.avatar || null, userId);
    }
    if (data.settings) {
      const columns = Object.keys(data.settings).filter((key) =>
        key !== 'user_id' && settingColumns.has(key) && /^[a-z0-9_]+$/i.test(key)
      );
      if (columns.length) {
        db.prepare(`UPDATE user_settings SET ${columns.map((key) => `"${key}" = ?`).join(', ')} WHERE user_id = ?`)
          .run(...columns.map((key) => data.settings[key]), userId);
      }
    }
    for (const exercise of data.customExercises || []) {
      db.prepare(`
        INSERT OR IGNORE INTO exercises (
          id, name, category, body_part, equipment, target, muscle_group,
          secondary_muscles_json, instructions_en, instruction_steps_json,
          image_path, gif_path, custom_user_id, is_custom, is_hidden, custom_icon, display_media, source_created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)
      `).run(
        exercise.id, exercise.name, exercise.category || 'custom', exercise.body_part, exercise.equipment, exercise.target, exercise.muscle_group,
        exercise.secondary_muscles_json || '[]', exercise.instructions_en || '', exercise.instruction_steps_json || '[]',
        exercise.image_path || null, exercise.gif_path || null, userId, exercise.is_hidden ? 1 : 0, exercise.custom_icon || '🏋️', exercise.display_media || 'auto', exercise.source_created_at || null
      );
    }
    // Id trong file có thể đã được dùng trên server này (bởi người khác, hoặc bản ghi khác). Trước đây các dòng đó
    // bị bỏ qua âm thầm. Giờ: trùng đúng bản ghi thì giữ bản đang có, còn lại thì cấp id mới và đổi tham chiếu.
    const groupIds = new Map();
    const routineIds = new Map();
    const sessionIds = new Map();
    const compositionIds = new Map();
    const place = (table, row, keys, map) => {
      const where = keys.map((key) => `${key} IS ?`).join(' AND ');
      const values = keys.map((key) => row[key] ?? null);
      const same = one(`SELECT id FROM ${table} WHERE user_id = ? AND ${where} ORDER BY id = ? DESC LIMIT 1`, [userId, ...values, row.id ?? null]);
      if (same) { map?.set(Number(row.id), same.id); return { exists: true, id: same.id }; }
      const taken = one(`SELECT id FROM ${table} WHERE id = ?`, [row.id ?? null]);
      return { exists: false, id: taken ? null : (row.id ?? null) };
    };
    const insert = (table, row) => {
      const columns = tableColumns(table);
      const keys = Object.keys(row).filter((key) => columns.includes(key) && row[key] !== undefined);
      return db.prepare(`INSERT INTO ${table} (${keys.map((key) => `"${key}"`).join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`)
        .run(...keys.map((key) => row[key])).lastInsertRowid;
    };
    const mapped = (map, id) => (id === null || id === undefined ? null : map.get(Number(id)) ?? null);

    for (const group of data.groups || []) {
      const spot = place('custom_groups', group, group.created_at ? ['created_at', 'name'] : ['name'], groupIds);
      if (spot.exists) continue;
      groupIds.set(Number(group.id), insert('custom_groups', {
        id: spot.id, user_id: userId, name: group.name, icon: group.icon || '\u{1F4AA}', color_hex: group.color_hex || '#78e0a6',
        created_at: group.created_at || undefined, order_index: group.order_index ?? 1, is_superset: group.is_superset || 0, superset_rounds: group.superset_rounds || 1
      }));
    }
    for (const item of data.groupExercises || []) {
      const groupId = mapped(groupIds, item.group_id);
      if (!groupId || !one('SELECT id FROM exercises WHERE id = ?', [item.exercise_id])) continue;
      db.prepare('INSERT OR IGNORE INTO group_exercises (group_id, exercise_id, icon, order_index) VALUES (?, ?, ?, ?)').run(groupId, item.exercise_id, item.icon || '🏋️', item.order_index || 1);
    }
    for (const routine of data.routines || []) {
      const spot = place('routines', routine, routine.created_at ? ['created_at', 'name'] : ['name'], routineIds);
      if (spot.exists) continue;
      routineIds.set(Number(routine.id), insert('routines', {
        id: spot.id, user_id: userId, name: routine.name, color_hex: routine.color_hex || '#c8ff2e', created_at: routine.created_at || undefined, order_index: routine.order_index ?? 1
      }));
    }
    for (const item of data.routineGroups || []) {
      const routineId = mapped(routineIds, item.routine_id);
      const groupId = mapped(groupIds, item.group_id);
      if (!routineId || !groupId || one('SELECT id FROM routine_groups WHERE routine_id = ? AND group_id = ?', [routineId, groupId])) continue;
      db.prepare('INSERT OR IGNORE INTO routine_groups (routine_id, group_id, order_index, is_superset, superset_rounds) VALUES (?, ?, ?, ?, ?)').run(routineId, groupId, item.order_index || 1, item.is_superset || 0, item.superset_rounds || 1);
    }
    for (const rule of data.scheduleRules || []) {
      const routineId = mapped(routineIds, rule.routine_id);
      if (!routineId || one('SELECT id FROM routine_schedule_rules WHERE user_id = ? AND mode = ? AND day_of_week IS ? AND order_index IS ?', [userId, rule.mode, rule.day_of_week ?? null, rule.order_index ?? null])) continue;
      db.prepare('INSERT OR IGNORE INTO routine_schedule_rules (user_id, routine_id, mode, day_of_week, order_index) VALUES (?, ?, ?, ?, ?)').run(userId, routineId, rule.mode, rule.day_of_week ?? null, rule.order_index ?? null);
    }
    for (const session of data.sessions || []) {
      const spot = place('workout_sessions', session, ['started_at', 'completed_at'], sessionIds);
      if (spot.exists) continue;
      sessionIds.set(Number(session.id), insert('workout_sessions', {
        id: spot.id, user_id: userId, routine_id: mapped(routineIds, session.routine_id), group_id: mapped(groupIds, session.group_id),
        schedule_mode: session.schedule_mode || 'FREE', status: session.status, started_at: session.started_at, completed_at: session.completed_at ?? null, used_superset: session.used_superset ? 1 : 0
      }));
    }
    for (const log of data.logs || []) {
      const sessionId = mapped(sessionIds, log.session_id);
      if (!sessionId || !one('SELECT id FROM exercises WHERE id = ?', [log.exercise_id])) continue;
      if (one('SELECT id FROM workout_logs WHERE session_id = ? AND exercise_id = ? AND set_index = ?', [sessionId, log.exercise_id, log.set_index])) continue;
      db.prepare('INSERT INTO workout_logs (session_id, user_id, exercise_id, set_index, weight_kg, weight_unit, reps, metrics_json, completed_at, set_type) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(sessionId, userId, log.exercise_id, log.set_index, log.weight_kg, log.weight_unit || 'kg', log.reps, JSON.stringify(normalizeMetrics(log.metrics_json || log.metrics || {})), log.completed_at, normalizeSetType(log.set_type));
    }
    for (const note of data.exerciseNotes || []) {
      if (!one('SELECT id FROM exercises WHERE id = ?', [note.exercise_id])) continue;
      if (one('SELECT 1 AS ok FROM exercise_notes WHERE user_id = ? AND exercise_id = ?', [userId, note.exercise_id])) continue;
      const restoredTemplate = normalizeLogTemplate(note.log_template || 'strength');
      insert('exercise_notes', {
        user_id: userId, exercise_id: note.exercise_id, note: note.note || '', target_sets: note.target_sets || 3, weight_mode: note.weight_mode || 'KG',
        manual_weight_kg: note.manual_weight_kg ?? null, manual_weight_lb: note.manual_weight_lb ?? null, manual_unit: note.manual_unit === 'lb' ? 'lb' : 'kg',
        default_reps: note.default_reps ?? null, default_weight_kg: note.default_weight_kg ?? null, log_template: restoredTemplate,
        metric_schema_json: JSON.stringify(normalizeMetricSchema(note.metric_schema_json || note.metricSchema || [], restoredTemplate)),
        input_options_json: JSON.stringify(normalizeInputOptions(note.input_options_json || note.inputOptions || {})),
        default_duration_unit: note.default_duration_unit === 'min' ? 'min' : 'sec',
        default_distance_unit: ['km', 'mile', 'm'].includes(note.default_distance_unit) ? note.default_distance_unit : 'km',
        target_reps: note.target_reps ?? null, load_direction: normalizeLoadDirection(note.load_direction), updated_at: note.updated_at || undefined
      });
    }
    restoreExerciseParts(userId, data.exerciseParts);
    for (const row of data.manualSets || []) {
      if (!one('SELECT id FROM exercises WHERE id = ?', [row.exercise_id])) continue;
      db.prepare('INSERT OR IGNORE INTO exercise_set_manual (user_id, exercise_id, set_index, manual_weight_kg, manual_weight_lb) VALUES (?, ?, ?, ?, ?)').run(userId, row.exercise_id, row.set_index, row.manual_weight_kg ?? null, row.manual_weight_lb ?? null);
    }
    for (const row of data.bodyCompositions || []) {
      const spot = place('body_composition_logs', row, ['logged_at'], compositionIds);
      if (spot.exists) continue;
      compositionIds.set(Number(row.id), insert('body_composition_logs', { ...row, id: spot.id, user_id: userId }));
    }
    for (const row of data.bodyMetricRanges || []) {
      db.prepare('INSERT OR IGNORE INTO body_metric_ranges (user_id, metric_key, boundaries_json) VALUES (?, ?, ?)').run(userId, row.metric_key, row.boundaries_json || '[]');
    }
    for (const weight of data.bodyWeights || []) {
      const spot = place('body_weight_logs', weight, ['logged_at', 'weight']);
      if (spot.exists) continue;
      insert('body_weight_logs', { id: spot.id, user_id: userId, weight: weight.weight, unit: weight.unit || 'kg', logged_at: weight.logged_at, source_composition_id: mapped(compositionIds, weight.source_composition_id) });
    }
  });
  tx();
}

function restoreAdminBackup(requesterId, backup) {
  assertAdmin(requesterId);
  const data = backup?.data || backup;
  if (!data || typeof data !== 'object' || !Array.isArray(data.users)) {
    const error = new Error('Invalid admin backup file');
    error.status = 400;
    throw error;
  }
  const tx = db.transaction(() => {
    db.pragma('foreign_keys = OFF');
    try {
      for (const table of [
        'body_weight_logs',
        'exercise_notes',
        'exercise_parts',
        'workout_logs',
        'workout_sessions',
        'routine_schedule_rules',
        'routine_groups',
        'routines',
        'group_exercises',
        'custom_groups',
        'user_settings',
        'users'
      ]) {
        db.prepare(`DELETE FROM ${table}`).run();
      }
      db.prepare('DELETE FROM exercises WHERE is_custom = 1').run();

      insertRows('users', data.users);
      db.prepare('INSERT OR IGNORE INTO user_settings (user_id) SELECT id FROM users').run();
      restoreUploadedFiles(data.uploads);
      for (const adminItem of data.adminData || []) {
        importBackupData(Number(adminItem.userId), { data: adminItem.data });
        restoreExerciseParts(Number(adminItem.userId), adminItem.data?.exerciseParts);
      }
    } finally {
      db.pragma('foreign_keys = ON');
    }
  });
  tx();
}

app.get('/api/backup', (req, res) => {
  const userId = getUserId(req);
  const scope = req.query.scope === 'admin' ? 'admin' : 'user';
  const today = new Date().toISOString().slice(0, 10);
  if (scope === 'admin') {
    assertAdmin(userId);
    res.setHeader('Content-Disposition', `attachment; filename="gym-note-admin-backup-${today}.json"`);
    res.json({
      app: 'Gym Note',
      version: 2,
      scope: 'admin',
      exportedAt: new Date().toISOString(),
      note: 'Admin backup includes login records and password_hash values for all users, plus admin-owned training data/uploads only. Other users must export their own backups. Passwords are not decrypted; hashes are restored directly.',
      data: readAdminExportTables()
    });
    return;
  }
  res.setHeader('Content-Disposition', `attachment; filename="gym-note-user-backup-${userId}-${today}.json"`);
  res.json({ app: 'Gym Note', version: 2, scope: 'user', userId, exportedAt: new Date().toISOString(), data: readExportTables(userId) });
});

app.post('/api/backup/import', (req, res) => {
  const userId = getUserId(req);
  requireBody(['backup'], req.body);
  const scope = req.body.scope || req.body.backup?.scope || 'user';
  if (scope === 'admin') assertAdmin(userId);
  backups.snapshot('pre-restore');
  if (scope === 'admin') restoreAdminBackup(userId, req.body.backup);
  else importBackupData(userId, req.body.backup);
  res.json({ ok: true });
});

app.get('/api/export/excel', async (req, res) => {
  const userId = getUserId(req);
  const rows = excelRowsForUser(userId);
  const today = new Date().toISOString().slice(0, 10);

  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Workout Log');

  // Columns: Nhóm cơ | Bài tập | Ngày | Set# | Kg | Lb | Reps | Ghi chú
  ws.columns = [
    { key: 'muscleGroup', width: 22 },
    { key: 'exerciseName', width: 30 },
    { key: 'date', width: 14 },
    { key: 'sets', width: 8 },
    { key: 'kg', width: 8 },
    { key: 'lb', width: 8 },
    { key: 'reps', width: 8 },
    { key: 'note', width: 35 },
  ];

  const fullBorder = (color = 'FF000000', style = 'thin') => ({
    top: { style, color: { argb: color } },
    left: { style, color: { argb: color } },
    bottom: { style, color: { argb: color } },
    right: { style, color: { argb: color } },
  });

  // Header row
  const headerRow = ws.addRow(['Nhóm cơ', 'Bài tập', 'Ngày', 'Set #', 'Kg', 'Lb', 'Reps', 'Ghi chú']);
  headerRow.eachCell((cell) => {
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF2D6A4F' } };
    cell.alignment = { vertical: 'middle', horizontal: 'center' };
    cell.border = fullBorder('FF1B4332', 'medium');
  });
  ws.getRow(1).height = 22;

  // Colors: alternating light blue / white per (exercise+date) block
  const COLOR_A = 'FFE8F4FD'; // xanh dương nhạt
  const COLOR_B = 'FFFFFFFF'; // trắng

  let colorToggle = false;
  let lastGroupKey = null;

  const dataStartRow = 2;
  rows.forEach((row) => {
    const groupKey = row.exerciseName + '||' + row.date;
    if (groupKey !== lastGroupKey) {
      colorToggle = !colorToggle;
      lastGroupKey = groupKey;
    }
    const bgColor = colorToggle ? COLOR_A : COLOR_B;
    const excelRow = ws.addRow([row.muscleGroup, row.exerciseName, row.date, row.sets, row.kg === '' ? null : Number(row.kg), row.lb === '' ? null : Number(row.lb), row.reps, row.note]);
    excelRow.eachCell({ includeEmpty: true }, (cell) => {
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: bgColor } };
      cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: false };
      cell.border = fullBorder('FFAAAAAA', 'thin');
    });
    // note left-align
    excelRow.getCell(8).alignment = { vertical: 'middle', horizontal: 'left' };
  });

  // Merge same consecutive values for muscleGroup (col 1), exerciseName (col 2), date (col 3)
  const totalRows = rows.length;
  const mergeCols = [
    { colIdx: 1, keyFn: (r) => r.muscleGroup },
    { colIdx: 2, keyFn: (r) => r.muscleGroup + '||' + r.exerciseName },
    { colIdx: 3, keyFn: (r) => r.muscleGroup + '||' + r.exerciseName + '||' + r.date },
  ];
  for (const { colIdx, keyFn } of mergeCols) {
    let startRow = dataStartRow;
    let currentKey = rows.length ? keyFn(rows[0]) : null;
    for (let i = 1; i <= totalRows; i++) {
      const key = i < totalRows ? keyFn(rows[i]) : null;
      if (key !== currentKey) {
        const endRow = startRow + (i - 1 - (startRow - dataStartRow));
        if (endRow > startRow) {
          ws.mergeCells(startRow, colIdx, endRow, colIdx);
        }
        const cell = ws.getCell(startRow, colIdx);
        cell.alignment = { vertical: 'middle', horizontal: 'center' };
        cell.border = fullBorder('FFAAAAAA', 'thin');
        startRow = dataStartRow + i;
        currentKey = key;
      }
    }
  }

  // Freeze header
  ws.views = [{ state: 'frozen', ySplit: 1 }];

  const buf = await wb.xlsx.writeBuffer();
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="gym-workout-${today}.xlsx"`);
  res.send(buf);
});

function createSettings(userId, fromUserId) {
  db.prepare('INSERT OR IGNORE INTO user_settings (user_id) VALUES (?)').run(userId);
  const from = one('SELECT timezone, locale, default_weight_unit, clock_format FROM user_settings WHERE user_id = ?', [fromUserId]);
  if (from) db.prepare('UPDATE user_settings SET timezone = ?, locale = ?, default_weight_unit = ?, clock_format = ? WHERE user_id = ?').run(from.timezone, from.locale, from.default_weight_unit, from.clock_format, userId);
}

installAccountRoutes(app, { db, one, all, getUserId, assertAdmin, publicUser, issueToken, hashPassword, newSessionId, closeUserEventStreams, broadcastToUser, backups, reminders, readExportTables, importBackupData, createSettings, dataDir });

// Mô hình 3D lớn: nén một lần rồi giữ trong bộ nhớ
let bodyModelGzip = null;
app.get('/body3d.json', (req, res, next) => {
  const file = path.join(rootDir, 'dist', 'body3d.json');
  if (!req.acceptsEncodings('gzip') || !fs.existsSync(file)) return next();
  bodyModelGzip ||= zlib.gzipSync(fs.readFileSync(file), { level: 9 });
  res.set({ 'Content-Type': 'application/json', 'Content-Encoding': 'gzip', 'Cache-Control': 'public, max-age=2592000', Vary: 'Accept-Encoding' });
  res.send(bodyModelGzip);
});

app.use(express.static(path.join(rootDir, 'dist'), {
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('index.html') || filePath.endsWith('sw.js')) {
      res.setHeader('Cache-Control', 'no-cache');
    }
  }
}));
app.get(/.*/, (req, res) => {
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(path.join(rootDir, 'dist', 'index.html'));
});

app.use((error, req, res, next) => {
  writeServerLog('error', error.message || 'Server error', {
    method: req.method,
    path: req.originalUrl,
    status: error.status || 500,
    stack: error.stack
  });
  console.error(error);
  res.status(error.status || 500).json({ error: error.message || 'Server error' });
});

backups.start();
reminders.start();

app.listen(port, () => {
  writeServerLog('info', `Gym Note listening on http://localhost:${port}`);
  console.log(`Gym Note listening on http://localhost:${port}`);
});
