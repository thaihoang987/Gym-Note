// Lưu trữ dữ liệu app (cache API, store offline, hàng đợi outbox) bằng IndexedDB (Dexie).
//
// API đồng bộ giống localStorage (getItem/setItem/removeItem/keys) để code hiện có không phải đổi sang
// async: dữ liệu nằm trong bộ nhớ, ghi ngầm xuống IndexedDB (write-behind), đọc nạp lại một lần lúc khởi động.
//
// Riêng hàng đợi outbox (`gymOfflineQueue:<userId>`) là dữ liệu duy nhất không tái tạo được từ server,
// nên: lưu ở bảng `outbox` (mỗi thao tác một dòng), VÀ ghi đồng bộ vào localStorage (chế độ dual).
// Lúc khởi động localStorage thắng nếu có (luôn mới nhất); nếu iOS đã xoá nó thì khôi phục từ IndexedDB.
import Dexie from 'dexie';

export const OUTBOX_PREFIX = 'gymOfflineQueue:';
// Các key trước đây nằm trong localStorage và cần chuyển sang IndexedDB một lần
const LEGACY_PREFIXES = ['gymApiCache:', 'gymStore:', 'gymDashboardSnapshot:', 'familyGymBoot:', 'gymHistoryDetail:', OUTBOX_PREFIX];
const FLUSH_DELAY_MS = 40;

function parseOutbox(raw) {
  try {
    const value = JSON.parse(raw || '[]');
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
}

export class DataStorage {
  constructor({ name = 'gymnote', indexedDB, IDBKeyRange, ls } = {}) {
    this.name = name;
    this.dexieOptions = indexedDB ? { indexedDB, IDBKeyRange } : {};
    this.ls = ls === undefined ? (typeof localStorage !== 'undefined' ? localStorage : null) : ls;
    this.map = new Map();
    this.dirty = new Map(); // key -> string | null (null = xoá)
    this.timer = null;
    this.inFlight = Promise.resolve();
    this.db = null;
    this.status = { ready: false, degraded: false, lastError: null, restoredOutbox: 0, migratedKeys: 0 };
  }

  lsGet(key) { try { return this.ls ? this.ls.getItem(key) : null; } catch { return null; } }
  lsSet(key, value) { try { this.ls?.setItem(key, value); return true; } catch { return false; } }
  lsRemove(key) { try { this.ls?.removeItem(key); } catch {} }
  lsKeys() {
    const out = [];
    try { for (let i = 0; i < (this.ls?.length || 0); i += 1) out.push(this.ls.key(i)); } catch {}
    return out;
  }

  async init() {
    try {
      const db = new Dexie(this.name, this.dexieOptions);
      db.version(1).stores({
        kv: 'key',
        outbox: 'opId, userId, seq',
        meta: 'key'
      });
      await db.open();
      this.db = db;
      const rows = await db.kv.toArray();
      for (const row of rows) this.map.set(row.key, row.value);
      await this.hydrateOutbox(db);
    } catch (error) {
      // IndexedDB không dùng được (chế độ riêng tư, hỏng...): chạy bằng bộ nhớ + localStorage
      this.db = null;
      this.status.degraded = true;
      this.status.lastError = String(error?.message || error);
    }
    this.migrateLegacy();
    this.status.ready = true;
    return this.status;
  }

  async hydrateOutbox(db) {
    const rows = await db.outbox.orderBy('seq').toArray();
    const byUser = new Map();
    for (const row of rows) {
      if (!byUser.has(row.userId)) byUser.set(row.userId, []);
      byUser.get(row.userId).push(row.entry);
    }
    const userIds = new Set(byUser.keys());
    for (const key of this.lsKeys()) if (key?.startsWith(OUTBOX_PREFIX)) userIds.add(Number(key.slice(OUTBOX_PREFIX.length)));
    for (const userId of userIds) {
      const key = OUTBOX_PREFIX + userId;
      const fromLs = this.lsGet(key);
      if (fromLs !== null) {
        // localStorage luôn được ghi đồng bộ nên mới hơn IndexedDB
        this.map.set(key, fromLs);
        this.markDirty(key, fromLs);
      } else if (byUser.get(userId)?.length) {
        const json = JSON.stringify(byUser.get(userId));
        this.map.set(key, json);
        this.lsSet(key, json);
        this.status.restoredOutbox += byUser.get(userId).length;
      }
    }
  }

  // Chuyển dữ liệu cũ từ localStorage sang IndexedDB một lần (trừ outbox: giữ bản dual)
  migrateLegacy() {
    for (const key of this.lsKeys()) {
      if (!key || !LEGACY_PREFIXES.some((prefix) => key.startsWith(prefix))) continue;
      if (key.startsWith(OUTBOX_PREFIX)) continue;
      const value = this.lsGet(key);
      if (value === null) continue;
      if (!this.map.has(key)) {
        this.map.set(key, value);
        this.markDirty(key, value);
        this.status.migratedKeys += 1;
      }
      if (!this.status.degraded) this.lsRemove(key);
    }
  }

  getItem(key) {
    return this.map.has(key) ? this.map.get(key) : null;
  }

  setItem(key, value) {
    const text = String(value);
    this.map.set(key, text);
    const mirrored = !key.startsWith(OUTBOX_PREFIX) || this.lsSet(key, text);
    this.markDirty(key, text);
    if (!mirrored && this.db) {
      // localStorage đầy: bản cũ còn nằm đó sẽ đè hàng đợi mới ở lần mở sau, nên bỏ nó và ghi IndexedDB ngay
      this.lsRemove(key);
      this.flush();
    }
  }

  removeItem(key) {
    this.map.delete(key);
    if (key.startsWith(OUTBOX_PREFIX)) this.lsRemove(key);
    this.markDirty(key, null);
  }

  keys() {
    return [...this.map.keys()];
  }

  get length() { return this.map.size; }
  key(index) { return this.keys()[index] ?? null; }

  markDirty(key, value) {
    this.dirty.set(key, value);
    if (!this.db || this.timer) return;
    this.timer = setTimeout(() => { this.timer = null; this.flush(); }, FLUSH_DELAY_MS);
  }

  // Ghi mọi thay đổi đang chờ xuống IndexedDB. Có thể gọi lúc pagehide/visibilitychange.
  flush() {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    if (!this.db || this.dirty.size === 0) return this.inFlight;
    const batch = this.dirty;
    this.dirty = new Map();
    const db = this.db;
    this.inFlight = this.inFlight.then(async () => {
      try {
        const putKv = [];
        const delKv = [];
        const outboxUsers = new Map();
        for (const [key, value] of batch) {
          if (key.startsWith(OUTBOX_PREFIX)) {
            outboxUsers.set(Number(key.slice(OUTBOX_PREFIX.length)), value);
          } else if (value === null) {
            delKv.push(key);
          } else {
            putKv.push({ key, value });
          }
        }
        await db.transaction('rw', db.kv, db.outbox, async () => {
          if (delKv.length) await db.kv.bulkDelete(delKv);
          if (putKv.length) await db.kv.bulkPut(putKv);
          for (const [userId, value] of outboxUsers) {
            await db.outbox.where('userId').equals(userId).delete();
            const entries = value === null ? [] : parseOutbox(value);
            const rows = entries.map((entry, seq) => ({ opId: String(entry.opId || `${userId}-${seq}-${entry.tempId || ''}`), userId, seq, entry }));
            if (rows.length) await db.outbox.bulkPut(rows);
          }
        });
        this.status.lastError = null;
      } catch (error) {
        // Ghi lại để thử lại ở lần flush sau, không làm mất thay đổi
        for (const [key, value] of batch) if (!this.dirty.has(key)) this.dirty.set(key, value);
        this.status.lastError = String(error?.message || error);
      }
    });
    return this.inFlight;
  }

  async estimate() {
    try {
      if (navigator.storage?.estimate) {
        const { usage = 0, quota = 0 } = await navigator.storage.estimate();
        return { usage, quota, ratio: quota ? usage / quota : 0 };
      }
    } catch {}
    return { usage: 0, quota: 0, ratio: 0 };
  }

  async requestPersistence() {
    try {
      if (navigator.storage?.persist) {
        if (await navigator.storage.persisted?.()) return true;
        return await navigator.storage.persist();
      }
    } catch {}
    return false;
  }
}

// Instance dùng chung của app
export const dataStore = new DataStorage();

export async function initDataStorage() {
  const status = await dataStore.init();
  dataStore.requestPersistence();
  if (typeof window !== 'undefined') {
    const flush = () => { dataStore.flush(); };
    window.addEventListener('pagehide', flush);
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flush(); });
  }
  return status;
}
