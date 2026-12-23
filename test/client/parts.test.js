import { describe, it, expect } from 'vitest';
import { mainParts, muscleSets } from '../../src/upgrade/parts.js';
import { splitFigure } from '../../src/upgrade/flatParts.js';
import figures from '../../src/upgrade/body2d.json';

const ex = (name, target, extra = {}) => ({ id: name, name, target, secondaryMuscles: [], ...extra });

describe('phần cơ', () => {
  it('gắn bài theo tên', () => {
    const cases = [
      ['barbell bench press', 'pectorals', 'chest.mid'],
      ['barbell incline bench press', 'pectorals', 'chest.upper'],
      ['cable decline press', 'pectorals', 'chest.lower'],
      ['decline push-up', 'pectorals', 'chest.upper'],
      ['incline push-up', 'pectorals', 'chest.lower'],
      ['dumbbell lateral raise', 'delts', 'deltoids.side'],
      ['dumbbell rear lateral raise', 'delts', 'deltoids.rear'],
      ['dumbbell arnold press', 'delts', 'deltoids.front'],
      ['cable pushdown', 'triceps', 'triceps.lateral'],
      ['dumbbell standing triceps extension', 'triceps', 'triceps.long'],
      ['lever seated hip abduction', 'abductors', 'gluteal.med']
    ];
    for (const [name, target, part] of cases) expect(mainParts(ex(name, target))[0], name).toBe(part);
  });

  it('không đoán khi tên không rõ, và theo lựa chọn của người dùng', () => {
    expect(mainParts(ex('lever triceps extension', 'triceps'))).toEqual([]);
    expect(mainParts(ex('lever triceps extension', 'triceps'), ['triceps.long'])).toEqual(['triceps.long']);
  });

  it('cơ phụ tính nửa set cho phần cơ', () => {
    const data = muscleSets([{ ...ex('barbell incline bench press', 'pectorals', { secondaryMuscles: ['shoulders'] }), sets: 4 }]);
    expect(data.parts['chest.upper']).toBe(4);
    expect(data.parts['deltoids.front']).toBe(2);
  });

  it('mọi phần đều có chỗ trên hình phẳng nam', () => {
    const found = new Set();
    for (const key of ['maleFront', 'maleBack']) {
      splitFigure(figures[key], key.endsWith('Back')).forEach((regions, i) => {
        for (const r of regions || []) found.add(`${figures[key].parts[i].slug}.${r.part}`);
      });
    }
    for (const id of ['chest.upper', 'chest.mid', 'chest.lower', 'deltoids.front', 'deltoids.side', 'deltoids.rear', 'trapezius.up', 'trapezius.mid', 'trapezius.low', 'triceps.long', 'triceps.lateral', 'triceps.medial', 'gluteal.max', 'gluteal.med']) {
      expect([...found], id).toContain(id);
    }
  });
});
