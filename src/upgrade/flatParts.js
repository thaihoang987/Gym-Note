// Chia các mảng cơ trên hình phẳng thành từng phần: dùng khung bao của mảng để vạch đường ranh,
// hoặc dùng luôn các mảnh đã vẽ rời (tay sau, mông) khi hình có sẵn.

const boxOf = (d) => {
  const n = d.match(/-?\d+(\.\d+)?/g).map(Number);
  const x = n.filter((_, i) => i % 2 === 0);
  const y = n.filter((_, i) => i % 2 === 1);
  const box = { x0: Math.min(...x), x1: Math.max(...x), y0: Math.min(...y), y1: Math.max(...y) };
  return { ...box, cx: (box.x0 + box.x1) / 2, area: (box.x1 - box.x0) * (box.y1 - box.y0) };
};

/**
 * Trả về, theo thứ tự các mảng trong hình, mảng đó gồm những miền nào:
 * [{ part: 'upper', poly: 'x,y …' | null }]. `null` = cả mảng. Mảng không chia trả về null.
 */
export function splitFigure(figure, isBack) {
  const [vx, , width] = figure.viewBox.split(' ').map(Number);
  const center = vx + width / 2;
  const boxes = figure.parts.map((p) => boxOf(p.d));
  const groups = new Map();
  figure.parts.forEach((p, i) => {
    const key = `${p.slug}|${boxes[i].cx < center ? 'l' : 'r'}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(i);
  });
  const out = figure.parts.map(() => null);

  // Đa giác trong khung bao: u đi từ phía giữa người ra ngoài, v từ trên xuống
  const region = (i, part, points) => {
    const b = boxes[i];
    const left = b.cx < center;
    const poly = points.map(([u, v]) => {
      const x = left ? b.x1 - u * (b.x1 - b.x0) : b.x0 + u * (b.x1 - b.x0);
      return `${x.toFixed(1)},${(b.y0 + v * (b.y1 - b.y0)).toFixed(1)}`;
    }).join(' ');
    return { part, poly };
  };
  const bands = (i, names, cuts, slant) => names.map((name, k) => {
    const top = k ? cuts[k - 1] : -0.3;
    const bottom = k < cuts.length ? cuts[k] : 1.3;
    return region(i, name, [[-0.3, top - slant * 0.3], [1.3, top + slant * 1.3], [1.3, bottom + slant * 1.3], [-0.3, bottom - slant * 0.3]]);
  });

  for (const [key, list] of groups) {
    const slug = key.split('|')[0];
    const inward = (i) => Math.abs(boxes[i].cx - center);
    if (slug === 'chest') {
      list.forEach((i) => { out[i] = bands(i, ['upper', 'mid', 'lower'], [0.25, 0.63], 0.14); });
    } else if (slug === 'deltoids') {
      const inner = isBack ? 'rear' : 'front';
      if (list.length > 1) {
        const sorted = [...list].sort((a, b) => inward(a) - inward(b));
        sorted.forEach((i, k) => { out[i] = [{ part: k === sorted.length - 1 ? 'side' : inner, poly: null }]; });
      } else {
        out[list[0]] = [
          region(list[0], inner, [[-0.3, -0.3], [0.56, -0.3], [0.44, 1.3], [-0.3, 1.3]]),
          region(list[0], 'side', [[0.56, -0.3], [1.3, -0.3], [1.3, 1.3], [0.44, 1.3]])
        ];
      }
    } else if (slug === 'trapezius') {
      list.forEach((i) => { out[i] = isBack ? bands(i, ['up', 'mid', 'low'], [0.3, 0.58], -0.06) : [{ part: 'up', poly: null }]; });
    } else if (slug === 'triceps') {
      // Đầu dài nằm sát thân nhất; trong hai mảnh còn lại, mảnh bắt đầu cao hơn là đầu ngoài
      const long = [...list].sort((a, b) => inward(a) - inward(b))[0];
      const rest = list.filter((i) => i !== long).sort((a, b) => boxes[a].y0 - boxes[b].y0);
      out[long] = [{ part: 'long', poly: null }];
      rest.forEach((i, k) => { out[i] = [{ part: isBack ? (k ? 'medial' : 'lateral') : 'long', poly: null }]; });
    } else if (slug === 'gluteal') {
      const big = [...list].sort((a, b) => boxes[b].area - boxes[a].area)[0];
      list.forEach((i) => { out[i] = [{ part: i === big ? 'max' : 'med', poly: null }]; });
    }
  }
  return out;
}
