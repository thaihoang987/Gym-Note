// Luật "thế nào là tiến bộ" và gợi ý mức tạ buổi sau. Dùng chung cho server/index.js và src/main.jsx.
//
// Với đa số bài, tạ tăng là tiến bộ. Với bài có máy/dây trợ lực (assisted pull-up, assisted dip...),
// số kg ghi lại là mức TRỢ LỰC, nên giảm mới là tiến bộ và 0 kg nghĩa là tự làm được hoàn toàn.
import { normalizeLogTemplate, templatePrimaryChain } from './logTemplates.js';

export const LOAD_DIRECTIONS = ['auto', 'up', 'down'];
export const normalizeLoadDirection = (value) => (LOAD_DIRECTIONS.includes(value) ? value : 'auto');

const ASSISTED_NAME = /\bassisted\b|trợ lực/i;
// "self assisted": tự đỡ bằng tay, không có số kg trợ lực. "assisted motion": tạ vẫn là tải bình thường.
const NOT_ASSIST_LOAD = /\bself[- ]assisted\b|\bassisted motion\b/i;

// `direction` là lựa chọn của người dùng cho bài đó; 'auto' thì đoán theo tên bài.
export function isAssistedExercise(exercise, direction = 'auto') {
  if (direction === 'down') return true;
  if (direction === 'up') return false;
  const name = String(exercise?.name || '');
  return ASSISTED_NAME.test(name) && !NOT_ASSIST_LOAD.test(name);
}

const num = (value) => Number(value || 0);
const weightOf = (set) => num(set?.weightKg ?? set?.weight_kg);
const sum = (list) => list.reduce((total, value) => total + value, 0);
const max = (list) => (list.length ? Math.max(...list) : 0);
const EPS = 1e-6;
// Set khởi động không tính vào tiến bộ, kỷ lục và gợi ý
export const isWarmup = (set) => (set?.setType ?? set?.set_type) === 'warmup';
const workingOnly = (sets) => sets.filter((set) => !isWarmup(set));

// Công thức Epley sai lệch lớn khi reps cao, nên chỉ tính tối đa 15 reps
const oneRm = (set) => (weightOf(set) > 0 && num(set.reps) > 0 ? weightOf(set) * (1 + Math.min(15, num(set.reps)) / 30) : 0);

function facts(sets) {
  const reps = sets.map((set) => num(set.reps));
  const metric = (key) => sets.map((set) => num(set.metrics?.[key]));
  const paces = sets
    .filter((set) => num(set.metrics?.distance) > 0 && num(set.metrics?.duration_seconds) > 0)
    .map((set) => num(set.metrics.duration_seconds) / num(set.metrics.distance));
  const lightest = sets.length ? Math.min(...sets.map(weightOf)) : 0;
  return {
    maxWeight: max(sets.map(weightOf)),
    minWeight: lightest,
    repsAtMin: max(sets.filter((set) => weightOf(set) <= lightest + EPS).map((set) => num(set.reps))),
    oneRm: max(sets.map(oneRm)),
    volume: sum(sets.map((set) => weightOf(set) * num(set.reps))),
    reps: sum(reps),
    maxReps: max(reps),
    duration: sum(metric('duration_seconds')),
    maxDuration: max(metric('duration_seconds')),
    distance: sum(metric('distance')),
    maxDistance: max(metric('distance')),
    steps: sum(metric('steps')),
    pace: paces.length ? Math.min(...paces) : 0
  };
}

// Mỗi luật chỉ trả lời "a có hơn b không"; "kém đi" là luật đó với hai vế đổi chỗ.
const RULES = {
  // So set tốt nhất với set tốt nhất: tập ít set hơn nhưng trợ lực thấp hơn vẫn là tiến bộ
  assisted: (a, b) => a.reps > 0 && ((a.minWeight < b.minWeight - EPS && a.repsAtMin >= b.repsAtMin * 0.7) || (a.reps > b.reps && a.minWeight <= b.minWeight + EPS)),
  weight: (a, b) => a.oneRm > b.oneRm + EPS
    || (a.maxWeight > b.maxWeight + EPS && a.volume >= b.volume * 0.8)
    || (a.volume > b.volume + EPS && a.maxWeight >= b.maxWeight - EPS),
  reps: (a, b) => a.reps > b.reps || (a.maxReps > b.maxReps && a.reps >= b.reps * 0.7),
  duration: (a, b) => a.duration > b.duration + EPS || a.maxDuration > b.maxDuration + EPS || (a.steps > b.steps && a.duration >= b.duration - EPS),
  distance: (a, b) => a.distance > b.distance + EPS || a.maxDistance > b.maxDistance + EPS
    || (a.pace > 0 && b.pace > 0 && a.pace < b.pace - EPS && a.maxDistance >= b.maxDistance * 0.95),
  carry: (a, b) => (a.maxWeight > b.maxWeight + EPS && a.distance >= b.distance * 0.7) || (a.distance > b.distance + EPS && a.maxWeight >= b.maxWeight - EPS)
};

export function progressRule(template, assisted, sets = []) {
  const normalized = normalizeLogTemplate(template);
  const f = facts(sets);
  if (['strength', 'custom'].includes(normalized)) {
    if (assisted) return 'assisted';
    if (f.maxWeight > 0) return 'weight';
    if (f.reps > 0) return 'reps';
    if (f.distance > 0) return 'distance';
    return f.duration > 0 ? 'duration' : 'reps';
  }
  if (normalized === 'bodyweight') return 'reps'; // cân nặng cơ thể không phải mức tạ
  if (normalized === 'carry') return 'carry';
  return templatePrimaryChain(normalized)[0] === 'distance' ? 'distance' : 'duration';
}

// 'first' (chưa có buổi trước để so) | 'improved' | 'same' | 'declined'
export function compareProgress({ template = 'strength', assisted = false, sets: allSets = [], previous: allPrevious = [] }) {
  const sets = workingOnly(allSets);
  const previous = workingOnly(allPrevious);
  if (!previous.length || !sets.length) return 'first';
  const better = RULES[progressRule(template, assisted, [...sets, ...previous])];
  const now = facts(sets);
  const before = facts(previous);
  if (better(now, before)) return 'improved';
  return better(before, now) ? 'declined' : 'same';
}

// Gợi ý cho buổi sau: khi MỌI set buổi trước đều đạt số rep mục tiêu thì đổi mức tạ một nấc
// (tăng, hoặc giảm trợ lực); chưa đạt thì giữ nguyên. `advance` null = không áp dụng.
export function nextLoadPlan({ previous = [], targetReps = 12, targetSets = 1, stepKg = 2.5, assisted = false, enabled = true }) {
  const working = previous.filter((set) => num(set.reps) > 0 && !isWarmup(set));
  if (!enabled || !working.length) return { advance: null, deltaKg: 0 };
  const reached = working.length >= Math.max(1, Math.min(num(targetSets), 20)) && working.every((set) => num(set.reps) >= num(targetReps));
  // Hết trợ lực rồi thì không giảm thêm được; bài không dùng tạ thì không tự thêm tạ
  const canMove = working.some((set) => weightOf(set) > 0);
  if (!reached || !canMove) return { advance: false, deltaKg: 0 };
  return { advance: true, deltaKg: assisted ? -stepKg : stepKg };
}

export function applyLoadDelta(weightKg, deltaKg) {
  if (!(num(weightKg) > 0)) return num(weightKg);
  return Math.max(0, Number((num(weightKg) + num(deltaKg)).toFixed(3)));
}
