import React, { useEffect, useState } from 'react';
import { api, useLang, readApiCache, formatDate } from '../main.jsx';
import { BODY_COMPOSITION_METRIC_DEFS } from '../../shared/bodyCompositionMetrics.js';
import BodyFigure from './Body.jsx';

// Câu kết luận đầu trang: bao nhiêu bài đang mạnh hơn so với đầu khoảng thời gian
export function progressSummary(rows) {
  const byExercise = new Map();
  for (const row of rows) {
    if (!byExercise.has(row.exercise_id)) byExercise.set(row.exercise_id, []);
    byExercise.get(row.exercise_id).push(row);
  }
  let total = 0;
  let up = 0;
  for (const list of byExercise.values()) {
    if (list.length < 2) continue;
    list.sort((a, b) => String(a.day).localeCompare(String(b.day)));
    const first = Number(list[0].max_weight || 0);
    const last = Number(list[list.length - 1].max_weight || 0);
    total += 1;
    if (list[0].assisted ? last < first : last > first) up += 1;
    else if (!first && !last && Number(list[list.length - 1].volume || 0) > Number(list[0].volume || 0)) up += 1;
  }
  return { up, total };
}

export function Conclusion({ rows }) {
  const t = useLang();
  const { up, total } = progressSummary(rows);
  return <p className="stat-conclusion">{total ? t('u_stat_stronger', up, total) : t('u_stat_not_enough')}</p>;
}

export function WeekBody({ userId, settings }) {
  const url = `/api/dashboard?userId=${userId}`;
  const [data, setData] = useState(() => readApiCache(url));
  useEffect(() => { api(url).then(setData).catch(() => {}); }, [url]);
  if (!data?.last7) return null;
  return <BodyFigure exercises={data.last7.exercises} gender={settings?.gender} settings={settings} userId={userId} />;
}

export function ExerciseHistory({ rows, unit, convert, settings }) {
  const t = useLang();
  const [all, setAll] = useState(false);
  if (!rows.length) return null;
  const list = [...rows].reverse();
  return (
    <div>
      <h4 className="uh">{t('u_stat_sessions')}</h4>
      {(all ? list : list.slice(0, 5)).map((row) => (
        <div key={row.day} className="weight-row">
          <span>{formatDate(`${String(row.day).slice(0, 10)}T12:00:00Z`, settings)}{row.isPR && <em className="stat-pr">PR</em>}</span>
          <b>{convert(row.max_weight, unit)} {unit}</b>
          <small className="text-slate-500">{row.sets} {t('u_sets')}</small>
        </div>
      ))}
      {list.length > 5 && <button type="button" className="ulink" onClick={() => setAll(!all)}>{all ? t('u_close') : t('u_view_all')}</button>}
    </div>
  );
}

// So sánh hai lần đo thành phần cơ thể
export function CompareScans({ logs, settings }) {
  const t = useLang();
  const [open, setOpen] = useState(false);
  const [a, setA] = useState(0);
  const [b, setB] = useState(0);
  if (logs.length < 2) return null;
  const sorted = [...logs].sort((x, y) => String(x.logged_at).localeCompare(String(y.logged_at)));
  const first = sorted.find((log) => log.id === a) || sorted[sorted.length - 2];
  const second = sorted.find((log) => log.id === b) || sorted[sorted.length - 1];
  const picker = (value, onChange) => (
    <select className="input" value={value.id} onChange={(e) => onChange(Number(e.target.value))}>
      {sorted.map((log) => <option key={log.id} value={log.id}>{formatDate(log.logged_at, settings)}</option>)}
    </select>
  );
  const has = (v) => v !== null && v !== undefined && v !== '';
  return (
    <div className="mt-3">
      <button type="button" className="ghost-btn w-full" aria-expanded={open} onClick={() => setOpen(!open)}>{t('u_compare')}</button>
      {open && (
        <>
          <div className="mt-2 grid grid-cols-2 gap-2">{picker(first, setA)}{picker(second, setB)}</div>
          <table className="stat-compare">
            <tbody>
              {BODY_COMPOSITION_METRIC_DEFS.filter((def) => has(first[def.valueField]) && has(second[def.valueField])).map((def) => {
                const diff = Math.round((Number(second[def.valueField]) - Number(first[def.valueField])) * 100) / 100;
                return (
                  <tr key={def.key}>
                    <th>{t(def.labelKey)}</th>
                    <td>{first[def.valueField]}</td>
                    <td>{second[def.valueField]} {def.unit}</td>
                    <td>{diff > 0 ? `+${diff}` : diff || '='}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </>
      )}
    </div>
  );
}
