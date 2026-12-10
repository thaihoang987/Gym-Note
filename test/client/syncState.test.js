import { describe, it, expect } from 'vitest';
import { deriveSyncState, discardFailedEntries, retryFailedEntries, discardEntry, entryLabelKey, exportOutboxJson } from '../../src/data/syncState.js';

const e = (over) => ({ opId: Math.random().toString(36), type: 'log', ...over });

describe('deriveSyncState', () => {
  it('is ok with an empty queue', () => {
    expect(deriveSyncState({ online: true, entries: [] }).state).toBe('ok');
  });
  it('prioritises auth over everything else', () => {
    expect(deriveSyncState({ online: false, flushing: true, authBlocked: 'SESSION_REPLACED', entries: [e()] }).state).toBe('auth');
  });
  it('reports offline, syncing, error, pending in that order', () => {
    const entries = [e(), e({ syncStatus: 'failed' })];
    expect(deriveSyncState({ online: false, entries }).state).toBe('offline');
    expect(deriveSyncState({ online: true, flushing: true, entries }).state).toBe('syncing');
    expect(deriveSyncState({ online: true, entries }).state).toBe('error');
    expect(deriveSyncState({ online: true, entries: [e()] }).state).toBe('pending');
  });
  it('splits counts into pending and failed', () => {
    const r = deriveSyncState({ online: true, entries: [e(), e(), e({ syncStatus: 'failed' })] });
    expect(r).toMatchObject({ pending: 2, failed: 1, total: 3 });
  });
});

describe('discardFailedEntries', () => {
  it('drops failed entries and what depends on what they created', () => {
    const q = [
      e({ type: 'createSession', sessionId: 100, syncStatus: 'failed' }),
      e({ type: 'log', sessionId: 100 }),
      e({ type: 'complete', sessionId: 100 }),
      e({ type: 'createGroup', groupId: 'offline_group_1', syncStatus: 'failed' }),
      e({ type: 'addGroupExercise', groupId: 'offline_group_1' }),
      e({ type: 'routineOp', op: 'create', routineId: 'offline_r1', groupIds: ['offline_group_1'] }),
      e({ type: 'routineOp', op: 'create', routineId: 'offline_r2', groupIds: [], syncStatus: 'failed' }),
      e({ type: 'routineOp', op: 'rename', routineId: 'offline_r2' }),
      e({ type: 'assignScheduleRule', ruleId: 'offline_rule', routineId: 'offline_r2' }),
      e({ type: 'settingsUpdate' }),
      e({ type: 'log', sessionId: 5 })
    ];
    const kept = discardFailedEntries(q).map((x) => x.type + (x.sessionId ?? ''));
    expect(kept).toEqual(['settingsUpdate', 'log5']);
  });
  it('keeps unrelated entries untouched', () => {
    const q = [e({ type: 'log', sessionId: 5 }), e({ type: 'exerciseNote', exerciseId: 'x' })];
    expect(discardFailedEntries(q)).toEqual(q);
  });
});

describe('retry / discard single entries', () => {
  it('retryFailedEntries resets failed entries only, or one entry by opId', () => {
    const a = e({ opId: 'a', syncStatus: 'failed', attempts: 5, lastError: 'x' });
    const b = e({ opId: 'b', syncStatus: 'failed', attempts: 5 });
    const all = retryFailedEntries([a, b]);
    expect(all.every((x) => x.syncStatus === 'pending' && x.attempts === 0)).toBe(true);
    const one = retryFailedEntries([a, b], 'a');
    expect(one[0].syncStatus).toBe('pending');
    expect(one[1].syncStatus).toBe('failed');
  });
  it('discardEntry removes the entry and its dependents', () => {
    const q = [e({ opId: 'c', type: 'createGroup', groupId: 'offline_g' }), e({ opId: 'd', type: 'updateGroup', groupId: 'offline_g' }), e({ opId: 'f', type: 'settingsUpdate' })];
    expect(discardEntry(q, 'c').map((x) => x.opId)).toEqual(['f']);
    expect(discardEntry(q, 'nope')).toBe(q);
  });
});

describe('labels and export', () => {
  it('builds i18n keys with and without sub-operation', () => {
    expect(entryLabelKey({ type: 'log' })).toBe('sync_op_log');
    expect(entryLabelKey({ type: 'routineOp', op: 'create' })).toBe('sync_op_routineOp_create');
  });
  it('exports the queue as JSON', () => {
    const json = JSON.parse(exportOutboxJson([e({ opId: 'z' })], { userId: 1 }));
    expect(json.userId).toBe(1);
    expect(json.entries[0].opId).toBe('z');
    expect(json.exportedAt).toBeTruthy();
  });
});
