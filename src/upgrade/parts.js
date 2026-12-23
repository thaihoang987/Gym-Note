// Phần cơ (ngực trên/giữa/dưới, vai trước/giữa/sau…) và cách gắn bài tập vào phần cơ.
// Gắn theo tên và kiểu động tác: chỉ có nghĩa "ăn nhiều vào", không phải cô lập. Không rõ thì để trống.
import { addMuscleScore } from '../muscleMapping.js';

export const PARTS = {
  chest: ['upper', 'mid', 'lower'],
  deltoids: ['front', 'side', 'rear'],
  trapezius: ['up', 'mid', 'low'],
  triceps: ['long', 'lateral', 'medial'],
  gluteal: ['max', 'med']
};

const NAMES = {
  vi: {
    chest: { upper: 'Ngực trên', mid: 'Ngực giữa', lower: 'Ngực dưới' },
    deltoids: { front: 'Vai trước', side: 'Vai giữa', rear: 'Vai sau' },
    trapezius: { up: 'Cầu vai trên', mid: 'Cầu vai giữa', low: 'Cầu vai dưới' },
    triceps: { long: 'Tay sau đầu dài', lateral: 'Tay sau đầu ngoài', medial: 'Tay sau đầu trong' },
    gluteal: { max: 'Mông lớn', med: 'Mông nhỡ' }
  },
  en: {
    chest: { upper: 'Upper chest', mid: 'Middle chest', lower: 'Lower chest' },
    deltoids: { front: 'Front delt', side: 'Side delt', rear: 'Rear delt' },
    trapezius: { up: 'Upper traps', mid: 'Middle traps', low: 'Lower traps' },
    triceps: { long: 'Triceps long head', lateral: 'Triceps lateral head', medial: 'Triceps medial head' },
    gluteal: { max: 'Gluteus maximus', med: 'Gluteus medius' }
  }
};

export const partId = (muscle, part) => `${muscle}.${part}`;
export function partName(id, settings) {
  const [muscle, part] = String(id).split('.');
  const table = NAMES[settings?.language === 'en' ? 'en' : 'vi'];
  return table[muscle]?.[part] || id;
}

// Nhóm nhỏ gộp vào vùng có trên hình
const PARENT = {
  'upper-chest': 'chest', 'lower-chest': 'chest', 'inner-quad': 'quadriceps', 'outer-quad': 'quadriceps',
  'front-deltoid': 'deltoids', 'rear-deltoid': 'deltoids', 'upper-trapezius': 'trapezius', 'lower-trapezius': 'trapezius',
  rhomboids: 'upper-back', 'rotator-cuff': 'upper-back', serratus: 'obliques', 'upper-abs': 'abs', 'lower-abs': 'abs'
};

/** Mức tính của từng nhóm cơ cho một bài: cơ chính 1, cơ phụ 0.5. */
export function muscleFactors(ex) {
  const scores = new Map();
  const add = (source, factor) => {
    const found = new Map();
    addMuscleScore(found, source, 1);
    for (const slug of found.keys()) {
      const key = PARENT[slug] || slug;
      scores.set(key, Math.max(scores.get(key) || 0, factor));
    }
  };
  add(ex.target, 1);
  add(ex.muscleGroup, 0.5);
  for (const secondary of ex.secondaryMuscles || []) add(secondary, 0.5);
  return scores;
}

// Trả về { phần: hệ số } cho một nhóm cơ; {} nghĩa là tên bài không đủ để biết.
const RULES = {
  chest(name, target) {
    const pushUp = /push[- ]?up/.test(name);
    // Chống đẩy ngược với ghế: chân cao (decline) vào ngực trên, tay cao (incline) vào ngực dưới
    if (pushUp && /decline/.test(name)) return { upper: 1 };
    if (pushUp && /incline/.test(name)) return { lower: 1 };
    if (/decline|\bdips?\b|high to low/.test(name)) return { lower: 1 };
    if (/incline|upper chest|low fly|low to high/.test(name)) return { upper: 1 };
    if (/pullover/.test(name)) return {};
    if (/press|fly|flye|push|crossover|cross-over|breeding/.test(name)) return { mid: 1 };
    return target === 'pectorals' ? {} : { mid: 1 };
  },
  deltoids(name, target) {
    if (/rotation/.test(name)) return {};
    if (/rear|reverse fly|revers fly|reverse flye|high reverse/.test(name)) return { rear: 1 };
    if (/lateral to front/.test(name)) return { side: 1, front: 1 };
    if (/front.*raise|forward raise|front lateral/.test(name)) return { front: 1 };
    if (/lateral raise|upright row|side raise|one hand raise/.test(name)) return { side: 1 };
    if (/y-raise|t-raise/.test(name)) return { rear: 1 };
    if (/press|jerk|thruster/.test(name)) {
      if (target === 'delts') return { front: 1, side: 0.5 };
      return { front: 1 };
    }
    if (target === 'pectorals' || /push|dip|fly/.test(name)) return { front: 1 };
    if (/row|pull[- ]?down|pull[- ]?up|chin/.test(name)) return { rear: 1 };
    return {};
  },
  trapezius(name) {
    if (/shrug|deadlift|high pull/.test(name)) return { up: 1 };
    if (/y-raise|t-raise|scapular pull|scapula dips/.test(name)) return { low: 1 };
    if (/upright row/.test(name)) return { up: 1 };
    if (/row|reverse fly|rear delt/.test(name)) return { mid: 1 };
    return {};
  },
  triceps(name) {
    if (/stretch/.test(name)) return {};
    if (/reverse[- ]grip.*(pushdown|push-down)/.test(name)) return { medial: 1, lateral: 0.5 };
    if (/pushdown|push-down|kickback/.test(name)) return { lateral: 1, medial: 0.5 };
    if (/overhead|french|behind|skull|(seated|lying|standing|incline).*extension/.test(name)) return { long: 1 };
    if (/close[- ]grip|dips?\b|diamond|jm /.test(name)) return { lateral: 1, medial: 0.5 };
    return {};
  },
  gluteal(name) {
    if (/stretch/.test(name)) return {};
    if (/abduction|monster walk|clam/.test(name)) return { med: 1 };
    if (/thrust|bridge|squat|lunge|leg (wide )?press|deadlift|step[- ]?up|hip extension|pull[- ]through|good morning|swing/.test(name)) return { max: 1 };
    return {};
  }
};

/** Phần cơ của một nhóm mà bài này tác động: { phần: hệ số }. `override` là lựa chọn của người dùng. */
export function partsFor(ex, muscle, override) {
  if (!RULES[muscle]) return {};
  const mine = (override || []).filter((id) => id.startsWith(`${muscle}.`));
  if (mine.length) return Object.fromEntries(mine.map((id) => [id.split('.')[1], 1]));
  return RULES[muscle](String(ex.name || '').toLowerCase(), String(ex.target || '').toLowerCase());
}

/** Phần cơ chính của một bài (theo nhóm cơ đích), dạng ['chest.upper']. */
export function mainParts(ex, override) {
  if (override?.length) return override;
  const out = [];
  for (const [muscle, factor] of muscleFactors(ex)) {
    if (factor < 1) continue;
    const found = partsFor(ex, muscle);
    for (const [part, weight] of Object.entries(found)) if (weight >= 1) out.push(partId(muscle, part));
  }
  return out;
}

/** Số set theo nhóm cơ và theo phần cơ của một danh sách bài (ex.sets). */
export function muscleSets(exercises = [], overrides = {}) {
  const sets = {};
  const parts = {};
  const names = {};
  for (const ex of exercises) {
    const count = Number(ex.sets || 0);
    const override = overrides[ex.id];
    const factors = muscleFactors(ex);
    for (const id of override || []) {
      const muscle = id.split('.')[0];
      factors.set(muscle, Math.max(factors.get(muscle) || 0, 1));
    }
    for (const [muscle, factor] of factors) {
      sets[muscle] = (sets[muscle] || 0) + count * factor;
      (names[muscle] ||= []).push(ex);
      for (const [part, weight] of Object.entries(partsFor(ex, muscle, override))) {
        const id = partId(muscle, part);
        parts[id] = (parts[id] || 0) + count * factor * weight;
        (names[id] ||= []).push(ex);
      }
    }
  }
  return { sets, parts, names };
}
