import { describe, expect, it } from 'vitest';
import { applyLoadDelta, compareProgress, isAssistedExercise, nextLoadPlan } from '../../shared/progress.js';

const sets = (...rows) => rows.map(([weightKg, reps, metrics]) => ({ weightKg, reps, metrics }));
const cmp = (previous, now, extra = {}) => compareProgress({ previous, sets: now, ...extra });

describe('isAssistedExercise', () => {
  it('detects assistance by name, and lets the user override it', () => {
    expect(isAssistedExercise({ name: 'assisted pull-up' })).toBe(true);
    expect(isAssistedExercise({ name: 'band assisted pull-up' })).toBe(true);
    expect(isAssistedExercise({ name: 'pull-up' })).toBe(false);
    expect(isAssistedExercise({ name: 'self assisted inverse leg curl' })).toBe(false);
    expect(isAssistedExercise({ name: 'assisted motion russian twist' })).toBe(false);
    expect(isAssistedExercise({ name: 'my gravitron' }, 'down')).toBe(true);
    expect(isAssistedExercise({ name: 'assisted pull-up' }, 'up')).toBe(false);
  });
});

describe('compareProgress', () => {
  it('weights: more is better, but one token heavy rep is not', () => {
    expect(cmp(sets([60, 10]), sets([62.5, 10]))).toBe('improved');
    expect(cmp(sets([60, 10]), sets([60, 11]))).toBe('improved');
    expect(cmp(sets([60, 10]), sets([62.5, 8]))).toBe('improved');
    expect(cmp(sets([60, 10], [60, 10], [60, 10]), sets([62.5, 1]))).toBe('declined');
    expect(cmp(sets([60, 10]), sets([60, 10]))).toBe('same');
    expect(cmp(sets([60, 10]), sets([55, 10]))).toBe('declined');
    expect(cmp([], sets([60, 10]))).toBe('first');
  });
  it('assisted: less assistance is better, 0 kg is best', () => {
    const a = { assisted: true };
    expect(cmp(sets([40, 8]), sets([30, 8]), a)).toBe('improved');
    expect(cmp(sets([30, 8]), sets([45, 8]), a)).toBe('declined');
    expect(cmp(sets([5, 8]), sets([0, 8]), a)).toBe('improved');
    expect(cmp(sets([30, 8]), sets([30, 10]), a)).toBe('improved');
    expect(cmp(sets([30, 10], [30, 10], [30, 10]), sets([27.5, 10]), a)).toBe('improved');
    expect(cmp(sets([30, 10]), sets([20, 1]), a)).not.toBe('improved');
  });
  it('bodyweight ignores the body weight itself', () => {
    const b = { template: 'bodyweight' };
    expect(cmp(sets([70, 20]), sets([73, 20]), b)).toBe('same');
    expect(cmp(sets([73, 20]), sets([68, 21]), b)).toBe('improved');
  });
  it('time and distance', () => {
    expect(cmp(sets([0, 0, { duration_seconds: 60 }]), sets([0, 0, { duration_seconds: 120 }]))).toBe('improved');
    const run = (km, s) => sets([0, 0, { distance: km, duration_seconds: s }]);
    expect(cmp(run(5, 1800), run(5, 1700), { template: 'running' })).toBe('improved');
    expect(cmp(run(5, 1700), run(5, 1800), { template: 'running' })).toBe('declined');
  });
});

describe('nextLoadPlan', () => {
  const base = { targetReps: 10, targetSets: 3, stepKg: 2.5 };
  it('moves only when every planned set reached the goal', () => {
    expect(nextLoadPlan({ ...base, previous: sets([60, 10], [60, 10], [60, 11]) })).toEqual({ advance: true, deltaKg: 2.5 });
    expect(nextLoadPlan({ ...base, previous: sets([60, 10], [60, 10], [60, 8]) })).toEqual({ advance: false, deltaKg: 0 });
    expect(nextLoadPlan({ ...base, previous: sets([60, 10], [60, 10]) })).toEqual({ advance: false, deltaKg: 0 });
    expect(nextLoadPlan({ ...base, previous: [] }).advance).toBe(null);
    expect(nextLoadPlan({ ...base, enabled: false, previous: sets([60, 10], [60, 10], [60, 10]) }).advance).toBe(null);
  });
  it('reduces assistance and stops at zero', () => {
    expect(nextLoadPlan({ ...base, assisted: true, previous: sets([20, 10], [20, 10], [20, 10]) }).deltaKg).toBe(-2.5);
    expect(applyLoadDelta(20, -2.5)).toBe(17.5);
    expect(applyLoadDelta(1, -2.5)).toBe(0);
    expect(applyLoadDelta(0, 2.5)).toBe(0);
  });
});
