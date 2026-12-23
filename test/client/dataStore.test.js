import { describe, it, expect, beforeEach } from 'vitest';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { DataStorage, OUTBOX_PREFIX } from '../../src/data/dataStore.js';

class FakeLS {
  constructor() { this.m = new Map(); }
  get length() { return this.m.size; }
  key(i) { return [...this.m.keys()][i] ?? null; }
  getItem(k) { return this.m.has(k) ? this.m.get(k) : null; }
  setItem(k, v) { this.m.set(k, String(v)); }
  removeItem(k) { this.m.delete(k); }
}

let idb;
let ls;
const make = (overrides = {}) => new DataStorage({ name: 'gymnote-test', indexedDB: idb, IDBKeyRange, ls, ...overrides });

beforeEach(() => { idb = new IDBFactory(); ls = new FakeLS(); });

describe('DataStorage', () => {
  it('persists values across instances after flush', async () => {
    const a = make();
    await a.init();
    a.setItem('gymApiCache:/api/groups?userId=1', '[1,2]');
    a.setItem('gymApiCache:/api/x', 'x');
    a.removeItem('gymApiCache:/api/x');
    await a.flush();
    const b = make();
    await b.init();
    expect(b.getItem('gymApiCache:/api/groups?userId=1')).toBe('[1,2]');
    expect(b.getItem('gymApiCache:/api/x')).toBeNull();
  });

  it('mirrors the outbox to localStorage synchronously and to its own table', async () => {
    const a = make();
    await a.init();
    const entries = [{ opId: 'op-1', type: 'log' }, { opId: 'op-2', type: 'complete' }];
    a.setItem(`${OUTBOX_PREFIX}7`, JSON.stringify(entries));
    expect(ls.getItem(`${OUTBOX_PREFIX}7`)).toBe(JSON.stringify(entries)); // trước cả khi flush
    await a.flush();
    const rows = await a.db.outbox.where('userId').equals(7).sortBy('seq');
    expect(rows.map((r) => r.opId)).toEqual(['op-1', 'op-2']);
  });

  it('keeps the newest outbox when localStorage is full', async () => {
    const key = `${OUTBOX_PREFIX}7`;
    const ops = (n) => JSON.stringify(Array.from({ length: n }, (_, i) => ({ opId: `op-${i}`, type: 'log' })));
    const a = make();
    await a.init();
    a.setItem(key, ops(1));
    await a.flush();
    ls.setItem = () => { throw new Error('QuotaExceededError'); };
    a.setItem(key, ops(5));
    expect(a.getItem(key)).toBe(ops(5));
    await a.flush();
    const b = make();
    await b.init();
    expect(JSON.parse(b.getItem(key))).toHaveLength(5);
  });

  it('restores the outbox from IndexedDB when localStorage was evicted', async () => {
    const a = make();
    await a.init();
    a.setItem(`${OUTBOX_PREFIX}7`, JSON.stringify([{ opId: 'op-1', type: 'log' }]));
    await a.flush();
    ls = new FakeLS(); // iOS xoá localStorage
    const b = make();
    const status = await b.init();
    expect(JSON.parse(b.getItem(`${OUTBOX_PREFIX}7`))).toEqual([{ opId: 'op-1', type: 'log' }]);
    expect(status.restoredOutbox).toBe(1);
    expect(ls.getItem(`${OUTBOX_PREFIX}7`)).not.toBeNull(); // và ghi lại vào localStorage
  });

  it('prefers localStorage over a stale IndexedDB outbox and keeps an emptied queue empty', async () => {
    const a = make();
    await a.init();
    a.setItem(`${OUTBOX_PREFIX}7`, JSON.stringify([{ opId: 'op-1', type: 'log' }]));
    await a.flush();
    // ghi tiếp nhưng app bị tắt trước khi IndexedDB kịp ghi: chỉ localStorage có bản mới
    ls.setItem(`${OUTBOX_PREFIX}7`, '[]');
    const b = make();
    await b.init();
    expect(b.getItem(`${OUTBOX_PREFIX}7`)).toBe('[]');
    await b.flush();
    const rows = await b.db.outbox.where('userId').equals(7).toArray();
    expect(rows).toHaveLength(0);
  });

  it('migrates legacy localStorage data once and keeps the outbox dual-written', async () => {
    ls.setItem('gymApiCache:/api/groups?userId=1', '[1]');
    ls.setItem('gymStore:1', '{"version":1}');
    ls.setItem('familyGymUser', '{"id":1}');
    ls.setItem(`${OUTBOX_PREFIX}1`, JSON.stringify([{ opId: 'o1', type: 'log' }]));
    const a = make();
    const status = await a.init();
    expect(status.migratedKeys).toBe(2);
    expect(a.getItem('gymStore:1')).toBe('{"version":1}');
    expect(ls.getItem('gymApiCache:/api/groups?userId=1')).toBeNull();
    expect(ls.getItem('familyGymUser')).not.toBeNull(); // key không thuộc dữ liệu app: để nguyên
    expect(ls.getItem(`${OUTBOX_PREFIX}1`)).not.toBeNull();
    await a.flush();
    const b = make();
    await b.init();
    expect(b.getItem('gymStore:1')).toBe('{"version":1}');
    expect(JSON.parse(b.getItem(`${OUTBOX_PREFIX}1`))).toHaveLength(1);
  });

  it('falls back to memory + localStorage when IndexedDB is unusable', async () => {
    const broken = { open() { throw new Error('blocked'); } };
    ls.setItem('gymApiCache:/api/a', '1');
    const a = make({ indexedDB: broken });
    const status = await a.init();
    expect(status.degraded).toBe(true);
    expect(a.getItem('gymApiCache:/api/a')).toBe('1');
    expect(ls.getItem('gymApiCache:/api/a')).toBe('1'); // không xoá khi chưa có chỗ lưu thay thế
    a.setItem(`${OUTBOX_PREFIX}1`, '[{"opId":"x","type":"log"}]');
    expect(ls.getItem(`${OUTBOX_PREFIX}1`)).toContain('"op'.slice(0, 3));
    await expect(a.flush()).resolves.toBeUndefined();
  });

  it('keeps unflushed changes when a write fails and retries them', async () => {
    const a = make();
    await a.init();
    const real = a.db.transaction.bind(a.db);
    let fail = true;
    a.db.transaction = (...args) => (fail ? Promise.reject(new Error('quota')) : real(...args));
    a.setItem('gymApiCache:/api/y', 'y');
    await a.flush();
    expect(a.status.lastError).toContain('quota');
    fail = false;
    await a.flush();
    expect(a.status.lastError).toBeNull();
    const b = make();
    await b.init();
    expect(b.getItem('gymApiCache:/api/y')).toBe('y');
  });

  it('exposes Storage-like helpers used by the app', async () => {
    const a = make();
    await a.init();
    a.setItem('gymApiCache:/a', '1');
    a.setItem('gymApiCache:/b', '2');
    expect(a.length).toBe(2);
    expect(a.keys().sort()).toEqual(['gymApiCache:/a', 'gymApiCache:/b']);
    expect(a.key(0)).toBe('gymApiCache:/a');
  });
});
