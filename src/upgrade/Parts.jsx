// Nhãn phần cơ của bài tập, chỗ sửa nhãn và phần xem trước của một nhóm bài.
import React, { useEffect, useState } from 'react';
import { api, useLang } from '../main.jsx';
import { PARTS, mainParts, muscleFactors, muscleSets, partId, partName } from './parts.js';
import { Flat, heatValue } from './Body.jsx';

// Dùng chung một lần tải cho mọi nơi đang hiện
let cache = null;
let pending = null;
const listeners = new Set();
const EMPTY = { overrides: {}, last: {}, loaded: false };

function publish(next) {
  cache = next;
  listeners.forEach((fn) => fn(next));
}

function load() {
  pending ||= api('/api/exercise-parts')
    .then((data) => publish({ overrides: data?.overrides || {}, last: data?.last || {}, loaded: true }))
    .catch(() => publish({ ...(cache || EMPTY), loaded: true }))
    .finally(() => { pending = null; });
}

export function useParts() {
  const [state, setState] = useState(cache || EMPTY);
  useEffect(() => {
    listeners.add(setState);
    if (cache) setState(cache);
    load();
    return () => {
      listeners.delete(setState);
      // Không còn ai dùng thì bỏ bản nhớ: đổi tài khoản không thấy dữ liệu của người trước
      if (!listeners.size) cache = null;
    };
  }, []);
  return state;
}

/** Phần cơ chính của các nhóm `muscles` mà danh sách bài chưa đụng tới. */
export function missingParts(muscles, exercises, overrides) {
  const have = new Set(exercises.flatMap((ex) => mainParts(ex, overrides[ex.id])));
  return muscles.flatMap((muscle) => PARTS[muscle].map((part) => partId(muscle, part)))
    // Đầu trong tay sau ít khi có bài riêng nên không nhắc
    .filter((id) => id !== 'triceps.medial' && !have.has(id));
}

export function PartTags({ exercise, settings }) {
  const { overrides } = useParts();
  const parts = mainParts(exercise, overrides[exercise.id]);
  if (!parts.length) return null;
  return <span className="part-tags">{parts.map((id) => <span key={id}>{partName(id, settings)}</span>)}</span>;
}

export function PartEditor({ exercise, settings }) {
  const t = useLang();
  const state = useParts();
  const [editing, setEditing] = useState(false);
  const override = state.overrides[exercise.id];
  const parts = mainParts(exercise, override);
  const data = muscleSets([{ ...exercise, sets: 1 }], state.overrides);
  const colorOf = (slug, part) => {
    if (part && parts.includes(partId(slug, part))) return '#ff453a';
    // Không rõ phần nào thì tô cả nhóm chính
    return !parts.some((id) => id.startsWith(`${slug}.`)) && heatValue(data, slug, part) >= 1 ? '#ff453a' : null;
  };
  const save = async (next) => {
    const overrides = { ...state.overrides };
    if (next.length) overrides[exercise.id] = next; else delete overrides[exercise.id];
    publish({ ...state, overrides });
    await api(`/api/exercises/${exercise.id}/parts`, { method: 'PUT', body: JSON.stringify({ parts: next }) }).catch(() => {});
  };
  const toggle = (id) => save(parts.includes(id) ? parts.filter((p) => p !== id) : [...parts, id]);
  return (
    <div className="part-preview mt-3">
      <div className="flex flex-wrap items-center gap-2">
        {parts.length
          ? <span className="part-tags">{parts.map((id) => <span key={id}>{partName(id, settings)}</span>)}</span>
          : <span className="text-sm text-slate-600">{t('u_part_unknown')}</span>}
        <button type="button" className="ulink" onClick={() => setEditing(!editing)}>{t(editing ? 'u_part_done' : 'u_part_edit')}</button>
      </div>
      {editing && (
        <>
          <div className="part-chips">
            {Object.entries(PARTS).flatMap(([muscle, list]) => list.map((part) => {
              const id = partId(muscle, part);
              return <button type="button" key={id} aria-pressed={parts.includes(id)} onClick={() => toggle(id)}>{partName(id, settings)}</button>;
            }))}
          </div>
          {override && <button type="button" className="ulink" onClick={() => save([])}>{t('u_part_auto')}</button>}
        </>
      )}
      <Flat small female={settings?.gender === 'female'} colorOf={colorOf} />
    </div>
  );
}

/** Hình tô theo số set dự kiến của một nhóm bài, kèm phần cơ còn thiếu. */
export function PlanPreview({ exercises, settings }) {
  const t = useLang();
  const { overrides } = useParts();
  const data = muscleSets(exercises.map((ex) => ({ ...ex, sets: ex.targetSets || 3 })), overrides);
  const max = Math.max(1, ...Object.values(data.sets));
  const colors = ['#ffe45c', '#ffb21f', '#ff7a1a', '#ff453a'];
  const colorOf = (slug, part) => {
    const value = heatValue(data, slug, part) / max;
    return value <= 0 ? null : colors[Math.min(3, Math.floor(value * 4))];
  };
  // Chỉ nhắc thiếu ở những nhóm mà nhóm bài này nhắm tới
  const targeted = Object.keys(PARTS).filter((muscle) => ['chest', 'deltoids', 'triceps'].includes(muscle)
    && exercises.some((ex) => muscleFactors(ex).get(muscle) >= 1));
  const missing = missingParts(targeted, exercises, overrides);
  return (
    <div className="part-preview">
      <Flat small female={settings?.gender === 'female'} colorOf={colorOf} />
      {missing.length > 0 && <p className="unote">{t('u_part_missing', missing.map((id) => partName(id, settings)).join(', '))}</p>}
    </div>
  );
}
