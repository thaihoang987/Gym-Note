import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Camera, Dumbbell, Minus, Play, Plus, Trash2 } from 'lucide-react';
import {
  api, useLang, useAppDialog, readApiCache, useGymStore, applyOfflineGroupMutations, syncPendingBeforeCatalogLoad,
  useLiveSync, applyOfflineQueueToCachedApi, formatDate, formatDateTime, parseServerDate, localIsoDate,
  fetchHistoryDetail, stableColorForName, getMuscleNames, BodyCompositionScanModal, BodyCompositionReportPage,
  describePrimarySetByTemplate
} from '../main.jsx';
import { addMuscleScore } from '../muscleMapping.js';
import { ExerciseImage, Sheet, showToast, NavRow } from './common.jsx';
import { mainParts, partId, partName } from './parts.js';
import { PlanPreview, missingParts, useParts } from './Parts.jsx';
import SessionEditor from './SessionEditor.jsx';
import Finish from './Finish.jsx';

const rowName = (row, t) => row.routine_name || row.group_name || t('u_free');
const rowDay = (row) => { const d = parseServerDate(row.completed_at); return d ? localIsoDate(d) : ''; };

export default function Home({ userId, onStart, refresh, settings, onChanged, onNavigate }) {
  const t = useLang();
  const [data, setData] = useState(() => readApiCache(`/api/dashboard?userId=${userId}`) || null);
  const storeGroups = useGymStore(userId, (s) => s.groups || []);
  const groups = applyOfflineGroupMutations(userId, storeGroups);
  const routines = useGymStore(userId, (s) => s.routines || []);
  const [active, setActive] = useState([]);
  const [daySheet, setDaySheet] = useState(null);
  const [sessionSheet, setSessionSheet] = useState(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [editor, setEditor] = useState(null);
  const [summary, setSummary] = useState(null);
  const [hidden, setHidden] = useState(() => new Set());

  const loadAll = React.useCallback(async () => {
    await syncPendingBeforeCatalogLoad(userId);
    const [dash] = await Promise.all([
      api(`/api/dashboard?userId=${userId}`).catch(() => null),
      api(`/api/groups?userId=${userId}`).catch(() => {}),
      api(`/api/routines?userId=${userId}`).catch(() => {}),
      api(`/api/sessions/active?userId=${userId}`).then((p) => setActive(p?.sessions || (p?.session ? [p] : []))).catch(() => {})
    ]);
    if (dash) setData(dash);
    else {
      const cached = readApiCache(`/api/dashboard?userId=${userId}`);
      if (cached) setData(applyOfflineQueueToCachedApi(`/api/dashboard?userId=${userId}`, cached));
    }
  }, [userId]);
  useEffect(() => { loadAll(); }, [loadAll, refresh]);
  useLiveSync(userId, loadAll);

  const history = (data?.recentHistory || []).filter((row) => !hidden.has(row.id));

  const start = async (item, initialIndex = 0, initialView = 'list') => {
    const key = item.kind === 'routine' ? 'routine_id' : 'group_id';
    const current = await api(`/api/sessions/active?userId=${userId}`).catch(() => null);
    const existing = current?.sessions?.find((s) => s.session[key] === item.id);
    if (existing) { onStart({ sessionId: existing.session.id, initialIndex, initialView }); return; }
    const session = await api('/api/sessions', { method: 'POST', body: JSON.stringify({ userId, [item.kind === 'routine' ? 'routineId' : 'groupId']: item.id, scheduleMode: 'FREE' }) });
    onStart({ sessionId: session.id, initialIndex, initialView });
  };

  // Mọi buổi có thể tập: lịch tập và nhóm bài, kèm lần tập gần nhất
  const plans = useMemo(() => {
    const lastDone = (key, id) => history.find((row) => row[key] === id)?.completed_at || '';
    return [
      ...routines.map((r) => ({ kind: 'routine', id: r.id, name: r.name, exercises: r.exercises || [], last: lastDone('routine_id', r.id) })),
      ...groups.map((g) => {
        const list = g.exercises || [];
        // Cùng thứ tự với máy chủ: nhóm nhiều bài thì bài lâu chưa tập lên trước
        const exercises = !g.isSuperset && list.length > 7
          ? [...list].sort((a, b) => String(data?.lastDone?.[a.id] || '').localeCompare(String(data?.lastDone?.[b.id] || '')))
          : list;
        return { kind: 'group', id: g.id, name: g.name, exercises, last: lastDone('group_id', g.id) };
      })
    ].filter((p) => p.exercises.length);
  }, [routines, groups, history, data]);

  const doneToday = new Set((data?.todaySummary || []).map((row) => row.exercise_id));
  const today = useMemo(() => {
    const running = active[0];
    if (running) {
      return {
        sessionId: running.session.id,
        name: running.routine?.name || running.group?.name || t('u_free'),
        exercises: (running.exercises || []).map((ex) => ({ ...ex, done: Number(ex.completedSets || 0) > 0 }))
      };
    }
    const fixed = data?.suggestion?.mode === 'FIXED' ? data.suggestion.routine : null;
    let plan = fixed ? { kind: 'routine', id: fixed.id, name: fixed.name, exercises: fixed.exercises || [] } : null;
    if (!plan) {
      const used = plans.filter((p) => p.last).sort((a, b) => String(a.last).localeCompare(String(b.last)));
      plan = used[0] || plans[0] || null;
    }
    return plan ? { plan, name: plan.name, exercises: plan.exercises.map((ex) => ({ ...ex, done: doneToday.has(ex.id) })) } : null;
  }, [active, data, plans, t]);

  const openExercise = (index) => {
    if (!today) return;
    if (today.sessionId) onStart({ sessionId: today.sessionId, initialIndex: index, initialView: 'exercise' });
    else start(today.plan, index, 'exercise');
  };
  const doneCount = today?.exercises.filter((ex) => ex.done).length || 0;
  const nextIndex = today ? Math.max(0, today.exercises.findIndex((ex) => !ex.done)) : 0;
  const next = today?.exercises[nextIndex];
  const allDone = Boolean(today?.exercises.length) && doneCount === today.exercises.length;

  const deleteSession = (row) => {
    setSessionSheet(null);
    setHidden((old) => new Set(old).add(row.id));
    let cancelled = false;
    // Chỉ xoá thật sau khi hết thời gian Hoàn tác
    const timer = setTimeout(async () => {
      if (cancelled) return;
      await api(`/api/sessions/${row.id}`, { method: 'DELETE', body: JSON.stringify({ userId }) }).catch(() => {});
      loadAll();
      onChanged?.();
    }, 5000);
    showToast(t('u_deleted'), () => {
      cancelled = true;
      clearTimeout(timer);
      setHidden((old) => { const copy = new Set(old); copy.delete(row.id); return copy; });
    }, 5000);
  };

  const openSummary = async (row) => {
    const detail = await fetchHistoryDetail(userId, row.id).catch(() => null);
    if (detail) setSummary({ detail, sessionName: rowName(row, t) });
  };

  const openNew = (date) => {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) { showToast(t('u_need_online')); return; }
    setDaySheet(null);
    setEditor({ date });
  };

  return (
    <section className="space-y-4">
      <div className="today-card">
        <p className="today-eyebrow">{t('u_today_workout')}</p>
        {today ? (
          <>
            <h2>{today.name}</h2>
            <p className="today-sub">{allDone ? t('u_all_done') : t('u_done_of', doneCount, today.exercises.length)}</p>
            <div className="today-bar"><b style={{ width: `${(doneCount / Math.max(1, today.exercises.length)) * 100}%` }} /></div>
            {next && !allDone && (
              <button type="button" className="today-hero" onClick={() => openExercise(nextIndex)}>
                <ExerciseImage exercise={next} animate showName className="hero-pic" />
                <span><strong>{next.name}</strong><small>{next.target}</small></span>
              </button>
            )}
            <button type="button" className="primary w-full today-go" onClick={() => (today.sessionId ? onStart({ sessionId: today.sessionId, initialIndex: nextIndex, initialView: 'list' }) : start(today.plan))}>
              <Play size={16} fill="currentColor" /> {today.sessionId || doneCount ? t('u_resume') : t('u_start')}
            </button>
          </>
        ) : (
          <>
            <p className="today-sub mt-2">{t('u_nothing_today')}</p>
            <button type="button" className="primary w-full mt-3" onClick={() => onNavigate('builder')}>{t('u_go_plan')}</button>
          </>
        )}
      </div>

      {today && today.exercises.length > 0 && (
        <div>
          <h3 className="uh">{t('u_today_exercises')}</h3>
          <div className="ustrip">
            {today.exercises.map((ex, index) => (
              <button type="button" key={`${ex.id}-${index}`} className={`utile ${ex.done ? 'ok' : ''}`} onClick={() => openExercise(index)}>
                <ExerciseImage exercise={ex} showName />
                {ex.done && <em>✓</em>}
                <span>{ex.name}</span>
              </button>
            ))}
          </div>
        </div>
      )}

      {plans.length > 0 && (
        <div className="panel">
          <h2 className="section-title">{t('u_other_groups')}</h2>
          <div className="space-y-3">
            {plans.map((plan) => <PlanCard key={`${plan.kind}-${plan.id}`} plan={plan} settings={settings} onStart={start} />)}
          </div>
        </div>
      )}

      <WeightCard userId={userId} settings={settings} />

      <Calendar data={data} history={history} onDay={setDaySheet} onStats={() => onNavigate('analytics')} />

      <Week data={data} settings={settings} userId={userId} onStats={() => onNavigate('analytics')} />

      <div className="panel">
        <div className="flex items-center justify-between gap-2">
          <h2 className="section-title mb-0">{t('u_recent')}</h2>
          {history.length > 0 && <button type="button" className="ulink" onClick={() => setHistoryOpen(true)}>{t('u_view_all')}</button>}
        </div>
        {history.length === 0 && <p className="mt-2 text-sm text-slate-600">{t('u_no_history')}</p>}
        {history.slice(0, 3).map((row) => <HistoryRow key={row.id} row={row} settings={settings} onClick={() => setSessionSheet(row)} />)}
      </div>

      {daySheet && (
        <Sheet title={formatDate(daySheet.date, settings)} onClose={() => setDaySheet(null)}
          footer={daySheet.rows.length === 0 && daySheet.isToday && today
            ? <button type="button" className="primary w-full" onClick={() => { setDaySheet(null); if (today.plan) start(today.plan); else onStart({ sessionId: today.sessionId }); }}>{t('u_start')}</button>
            : <button type="button" className="ghost-btn w-full" onClick={() => openNew(daySheet.iso)}>{t('u_backfill')}</button>}>
          {daySheet.rows.length === 0 && <p className="text-sm text-slate-600">{t('u_day_rest')}</p>}
          {daySheet.rows.map((row) => <HistoryRow key={row.id} row={row} settings={settings} onClick={() => { setDaySheet(null); setSessionSheet(row); }} />)}
        </Sheet>
      )}

      {sessionSheet && (
        <SessionSheet
          userId={userId} row={sessionSheet} settings={settings} onClose={() => setSessionSheet(null)}
          onSummary={() => { const row = sessionSheet; setSessionSheet(null); openSummary(row); }}
          onRepeat={() => {
            const row = sessionSheet;
            const plan = plans.find((p) => (row.routine_id ? p.kind === 'routine' && p.id === row.routine_id : p.kind === 'group' && p.id === row.group_id));
            setSessionSheet(null);
            if (plan) start(plan);
          }}
          canRepeat={plans.some((p) => (sessionSheet.routine_id ? p.kind === 'routine' && p.id === sessionSheet.routine_id : p.kind === 'group' && p.id === sessionSheet.group_id))}
          onEdit={(detail) => { setSessionSheet(null); setEditor({ sessionId: detail.session.id, detail }); }}
          onDelete={() => deleteSession(sessionSheet)}
        />
      )}

      {historyOpen && (
        <HistorySheet userId={userId} settings={settings} hidden={hidden} initial={history} onClose={() => setHistoryOpen(false)}
          onOpen={(row) => { setHistoryOpen(false); setSessionSheet(row); }} />
      )}

      {editor && <SessionEditor userId={userId} settings={settings} {...editor} onClose={() => setEditor(null)} onSaved={() => { setEditor(null); loadAll(); onChanged?.(); }} />}

      {summary && <Finish summary={summary} settings={settings} replay onClose={() => setSummary(null)} />}
    </section>
  );
}

function PlanCard({ plan, settings, onStart }) {
  const t = useLang();
  const [open, setOpen] = useState(false);
  return (
    <div className="plan-card">
      <div className="flex items-center gap-2">
        <button type="button" className="plan-name" onClick={() => setOpen(true)}>
          <strong>{plan.name}</strong><small>{t('exercises', plan.exercises.length)}</small>
        </button>
        <button type="button" className="primary plan-go" onClick={() => onStart(plan)}>{t('u_train')}</button>
      </div>
      <button type="button" className="plan-pics" onClick={() => setOpen(true)} aria-label={plan.name}>
        {plan.exercises.slice(0, 4).map((ex, i) => <ExerciseImage key={`${ex.id}-${i}`} exercise={ex} />)}
        {plan.exercises.length > 4 && <span className="plan-more">+{plan.exercises.length - 4}</span>}
      </button>
      {open && (
        <Sheet title={plan.name} onClose={() => setOpen(false)}
          footer={<button type="button" className="primary w-full" onClick={() => { setOpen(false); onStart(plan); }}>{t('u_start')}</button>}>
          <PlanPreview exercises={plan.exercises} settings={settings} />
          <div className="ugrid">
            {plan.exercises.map((ex, i) => (
              <button type="button" key={`${ex.id}-${i}`} className="utile" onClick={() => { setOpen(false); onStart(plan, i, 'exercise'); }}>
                <ExerciseImage exercise={ex} showName /><span>{ex.name}</span>
              </button>
            ))}
          </div>
        </Sheet>
      )}
    </div>
  );
}

function HistoryRow({ row, settings, onClick }) {
  const t = useLang();
  return (
    <NavRow
      onClick={onClick}
      icon={<ExerciseImage exercise={{ imageUrl: /\.gif($|\?)/i.test(row.imageUrl || '') ? '' : row.imageUrl, gifUrl: '', name: rowName(row, t) }} />}
      title={rowName(row, t)}
      sub={`${formatDateTime(row.completed_at, settings)} · ${row.exercises || 0} ${t('u_exercises_word')} · ${row.sets} ${t('u_sets')} · ${row.duration_minutes} ${t('u_minutes_short')}`}
    />
  );
}

function SessionSheet({ userId, row, settings, onClose, onSummary, onRepeat, canRepeat, onEdit, onDelete }) {
  const t = useLang();
  const dialog = useAppDialog();
  const [detail, setDetail] = useState(null);
  const [error, setError] = useState(false);
  useEffect(() => { fetchHistoryDetail(userId, row.id).then(setDetail).catch(() => setError(true)); }, [userId, row.id]);
  return (
    <Sheet title={rowName(row, t)} onClose={onClose}
      footer={(
        <div className="grid grid-cols-2 gap-2">
          <button type="button" className="primary col-span-2" disabled={!detail} onClick={onSummary}>{t('u_summary_share')}</button>
          {canRepeat && <button type="button" className="ghost-btn" onClick={onRepeat}>{t('u_repeat')}</button>}
          <button type="button" className={`ghost-btn ${canRepeat ? '' : 'col-span-2'}`} disabled={!detail} onClick={() => (navigator.onLine === false ? showToast(t('u_need_online')) : onEdit(detail))}>{t('u_edit')}</button>
        </div>
      )}>
      <p className="text-sm text-slate-600">{formatDateTime(row.completed_at, settings)} · {row.duration_minutes} {t('u_minutes_short')} · {row.sets} {t('u_sets')}</p>
      {error && <p className="mt-3 text-sm text-amber-800">{t('offline_detail_unavailable')}</p>}
      {!detail && !error && <p className="mt-3 text-sm text-slate-500">{t('detail_loading')}</p>}
      {detail?.exercises.map((ex) => (
        <div key={ex.id} className="sess-ex">
          <ExerciseImage exercise={ex} showName />
          <div className="min-w-0 flex-1">
            <strong>{ex.name}</strong>
            <div className="sess-sets">
              {ex.sets.map((set) => <span key={set.id} className={set.setType === 'warmup' ? 'warm' : ''}>{describePrimarySetByTemplate(set, ex.logTemplate, settings)}</span>)}
            </div>
          </div>
        </div>
      ))}
      <button type="button" className="udanger" onClick={async () => { if (await dialog.confirm(t('history_confirm_delete'))) onDelete(); }}>
        <Trash2 size={16} /> {t('u_delete_session')}
      </button>
    </Sheet>
  );
}

function HistorySheet({ userId, settings, hidden, initial, onClose, onOpen }) {
  const t = useLang();
  const [rows, setRows] = useState(initial);
  const [names, setNames] = useState(() => [...new Set(initial.map((r) => r.routine_name || r.group_name).filter(Boolean))].sort());
  const [filter, setFilter] = useState('');
  const [more, setMore] = useState(false);
  const request = useRef(0);
  const load = async (offset, name) => {
    const id = ++request.current;
    try {
      const payload = await api(`/api/history?userId=${userId}&offset=${offset}&limit=30${name ? `&name=${encodeURIComponent(name)}` : ''}`);
      if (id !== request.current) return;
      setRows((old) => (offset ? [...old, ...payload.rows] : payload.rows));
      setMore(Boolean(payload.hasMore));
      if (payload.names) setNames(payload.names);
    } catch {
      setRows(name ? initial.filter((r) => (r.routine_name || r.group_name) === name) : initial);
      setMore(false);
    }
  };
  useEffect(() => { load(0, filter); }, [filter]);
  return (
    <Sheet title={t('u_history')} onClose={onClose} full>
      <select className="input mb-2" value={filter} onChange={(e) => setFilter(e.target.value)}>
        <option value="">{t('u_all')}</option>
        {names.map((name) => <option key={name} value={name}>{name}</option>)}
      </select>
      {rows.filter((r) => !hidden.has(r.id)).map((row) => <HistoryRow key={row.id} row={row} settings={settings} onClick={() => onOpen(row)} />)}
      {more && <button type="button" className="ghost-btn w-full mt-2" onClick={() => load(rows.length, filter)}>{t('history_load_more')}</button>}
    </Sheet>
  );
}

function Calendar({ data, history, onDay, onStats }) {
  const t = useLang();
  const [only, setOnly] = useState('');
  const today = new Date();
  const todayIso = localIsoDate(today);
  const start = new Date(today);
  start.setDate(today.getDate() + (today.getDay() === 0 ? -27 : 1 - today.getDay() - 21));
  const byDay = new Map();
  for (const row of history) {
    const key = rowDay(row);
    if (key) byDay.set(key, [...(byDay.get(key) || []), row]);
  }
  const counted = new Map((data?.activityCalendar || []).map((row) => [row.day, Number(row.total || 0)]));
  const cells = Array.from({ length: 28 }, (_, i) => {
    const date = new Date(start);
    date.setDate(start.getDate() + i);
    const iso = localIsoDate(date);
    return { iso, date, rows: byDay.get(iso) || [], count: counted.get(iso) || byDay.get(iso)?.length || 0 };
  });
  const names = [];
  for (const row of history) {
    const name = rowName(row, t);
    if (!names.includes(name) && rowDay(row) >= cells[0].iso) names.push(name);
  }
  const palette = ['#059669', '#f05a28', '#2563eb', '#7c3aed', '#db2777', '#ca8a04'];
  const colorFor = (name) => (names.indexOf(name) >= 0 && names.indexOf(name) < palette.length ? palette[names.indexOf(name)] : stableColorForName(name).dot);
  const total = cells.reduce((sum, c) => sum + c.count, 0);
  const prev = data?.previousPeriodSessions;
  const diff = prev === undefined || prev === null ? null : total - Number(prev);
  return (
    <div className="panel">
      <div className="flex items-baseline justify-between gap-2">
        <h2 className="section-title">{t('u_cal_title')}</h2>
      </div>
      <button type="button" className="cal-total" onClick={onStats}>
        <strong>{t('u_cal_total', total)}</strong>
        {diff !== null && <span className={diff < 0 ? 'down' : ''}>{diff > 0 ? t('u_cal_more', diff) : diff < 0 ? t('u_cal_less', -diff) : t('u_cal_same')}</span>}
      </button>
      <div className="ucal">
        {t('days').map((d) => <b key={d}>{d}</b>)}
        {cells.map((cell) => {
          const future = cell.iso > todayIso;
          const match = only ? cell.rows.find((r) => rowName(r, t) === only) : cell.rows[0];
          return (
            <button type="button" key={cell.iso} disabled={future} data-day={cell.iso}
              className={`${cell.count ? 'on' : ''} ${cell.iso === todayIso ? 'today' : ''} ${only && !match ? 'dim' : ''}`}
              aria-label={`${cell.iso}: ${cell.count} ${t('u_sessions')}`}
              onClick={() => onDay({ date: cell.date, iso: cell.iso, rows: cell.rows, isToday: cell.iso === todayIso })}>
              <span>{cell.date.getDate()}</span>
              {cell.count > 0 && <Dumbbell size={22} style={{ color: match ? colorFor(rowName(match, t)) : '#134e4a' }} />}
            </button>
          );
        })}
      </div>
      {names.length > 0 && (
        <div className="ucal-legend">
          {names.slice(0, 6).map((name) => (
            <button type="button" key={name} aria-pressed={only === name} onClick={() => setOnly(only === name ? '' : name)}>
              <i style={{ background: colorFor(name) }} />{name}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function Week({ data, settings, userId, onStats }) {
  const t = useLang();
  const [muscle, setMuscle] = useState(null);
  const [partPick, setPartPick] = useState('');
  const { overrides } = useParts();
  const week = data?.last7;
  // Phần cơ chính chưa có bài nào vào trong 7 ngày
  const missing = useMemo(() => missingParts(['chest', 'deltoids', 'triceps'], week?.exercises || [], overrides), [week, overrides]);
  const names = getMuscleNames(settings);
  const weakest = useMemo(() => {
    const scores = new Map();
    for (const ex of week?.exercises || []) {
      addMuscleScore(scores, ex.muscleGroup || ex.target, ex.sets * 1.25);
      addMuscleScore(scores, ex.target, ex.sets);
      for (const s of ex.secondaryMuscles || []) addMuscleScore(scores, s, ex.sets * 0.45);
    }
    const main = ['chest', 'upper-back', 'deltoids', 'biceps', 'triceps', 'abs', 'quadriceps', 'hamstring', 'gluteal', 'calves'];
    const value = (slug) => [...scores.entries()].filter(([k]) => k === slug || (slug === 'upper-back' && k === 'lats') || (slug === 'deltoids' && k.includes('deltoid'))).reduce((s, [, v]) => s + v, 0);
    return main.map((slug) => [slug, value(slug)]).sort((a, b) => a[1] - b[1])[0]?.[0];
  }, [week]);
  if (!week) return null;
  const tiles = [['sessions', t('u_sessions')], ['sets', t('u_sets')], ['minutes', t('u_minutes')]];
  return (
    <div className="panel">
      <h2 className="section-title">{t('u_week7')}</h2>
      <div className="week-tiles">
        {tiles.map(([key, label]) => {
          const value = Number(week.current?.[key] || 0);
          const diff = value - Number(week.previous?.[key] || 0);
          return (
            <button type="button" key={key} onClick={onStats}>
              <strong>{value}</strong><small>{label}</small>
              <span className={diff < 0 ? 'down' : ''}>{diff > 0 ? `+${diff}` : diff === 0 ? '=' : diff}</span>
            </button>
          );
        })}
      </div>
      {weakest && week.current?.sessions > 0 && (
        <NavRow title={t('u_weakest', names[weakest] || weakest)} onClick={() => setMuscle(weakest)} />
      )}
      {week.current?.sessions > 0 && missing.length > 0 && (
        <div className="part-missing">
          <span>{t('u_part_week')}</span>
          <div className="part-chips">{missing.map((id) => <button type="button" key={id} onClick={() => setPartPick(id)}>{partName(id, settings)}</button>)}</div>
        </div>
      )}
      {muscle && <MuscleExercises muscle={muscle} userId={userId} title={names[muscle] || muscle} onClose={() => setMuscle(null)} />}
      {partPick && <MuscleExercises muscle={partPick.split('.')[0]} part={partPick.split('.')[1]} userId={userId} title={partName(partPick, settings)} onClose={() => setPartPick('')} />}
    </div>
  );
}

const MUSCLE_TARGETS = {
  chest: 'pectorals', 'upper-back': 'upper back', deltoids: 'delts', biceps: 'biceps', triceps: 'triceps', abs: 'abs',
  quadriceps: 'quads', hamstring: 'hamstrings', gluteal: 'glutes', calves: 'calves', forearm: 'forearms', trapezius: 'traps',
  'lower-back': 'spine', adductors: 'adductors', obliques: 'serratus anterior'
};

export function MuscleExercises({ muscle, part, title, userId, settings, onClose }) {
  const t = useLang();
  const [items, setItems] = useState(null);
  const [groups, setGroups] = useState([]);
  const [added, setAdded] = useState({});
  const [playing, setPlaying] = useState(null);
  const { overrides, last, loaded } = useParts();
  useEffect(() => {
    if (!loaded) return;
    const id = part ? partId(muscle, part) : '';
    // Một phần cơ có thể được tập bởi bài thuộc nhóm khác (ví dụ xà kép của tay sau vào ngực dưới): lọc trên cả kho
    api(part ? '/api/exercises' : `/api/exercises?target=${encodeURIComponent(MUSCLE_TARGETS[muscle] || muscle)}`)
      .then((list) => {
        const found = (Array.isArray(list) ? list : []).filter((ex) => !id || mainParts(ex, overrides[ex.id]).includes(id));
        const when = (ex) => String(last[ex.id]?.at || '');
        setItems(found.sort((a, b) => when(b).localeCompare(when(a))).slice(0, 60));
      })
      .catch(() => setItems([]));
  }, [muscle, part, loaded, overrides]);
  useEffect(() => { if (userId) api(`/api/groups?userId=${userId}`).then((g) => setGroups(Array.isArray(g) ? g : [])).catch(() => {}); }, [userId]);
  const add = async (exerciseId, groupId) => {
    if (!groupId) return;
    await api(`/api/groups/${groupId}/exercises`, { method: 'POST', body: JSON.stringify({ userId, exerciseId }) });
    setAdded((old) => ({ ...old, [exerciseId]: true }));
    api(`/api/groups?userId=${userId}`).then((g) => setGroups(Array.isArray(g) ? g : [])).catch(() => {});
  };
  const lastText = (ex) => {
    const row = last[ex.id];
    if (!row) return '';
    const unit = row.unit === 'lb' ? 'lb' : 'kg';
    const weight = Math.round((unit === 'lb' ? row.weightKg * 2.2046226218 : row.weightKg) * 10) / 10;
    return t('u_part_last', weight ? `${weight} ${unit} × ${row.reps}` : `${row.reps} reps`);
  };
  return (
    <Sheet title={title} onClose={onClose} full>
      <p className="text-sm text-slate-600 mb-2">{t(part ? 'u_part_note' : 'u_tap_to_play')}</p>
      {!items && <p>{t('loading')}</p>}
      {items && !items.length && <p>{t('u_part_empty')}</p>}
      <div className="ugrid">
        {items?.map((ex) => (
          <div key={ex.id} className="part-item">
            <button type="button" className="utile w-full" onClick={() => setPlaying(playing === ex.id ? null : ex.id)}>
              <ExerciseImage exercise={ex} forcePlay={playing === ex.id} showName /><span>{ex.name}</span>
            </button>
            {lastText(ex) && <small>{lastText(ex)}</small>}
            {userId && groups.length > 0 && (
              <select className="input lib-add" aria-label={t('lib_add_to_group_option')} value="" onChange={(e) => add(ex.id, e.target.value)}>
                <option value="">{added[ex.id] ? t('u_part_added') : t('lib_add_to_group_option')}</option>
                {groups.filter((g) => !(g.exercises || []).some((x) => x.id === ex.id)).map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}
              </select>
            )}
          </div>
        ))}
      </div>
    </Sheet>
  );
}

const toKg = (row) => (row.unit === 'lb' ? row.weight / 2.2046226218 : row.weight);

function WeightCard({ userId, settings }) {
  const t = useLang();
  const dialog = useAppDialog();
  const [rows, setRows] = useState([]);
  const [logs, setLogs] = useState([]);
  const [value, setValue] = useState('');
  const [typing, setTyping] = useState(false);
  const [open, setOpen] = useState(false);
  const [scan, setScan] = useState(false);
  const [report, setReport] = useState(null);
  const unit = rows[0]?.unit || settings.default_weight_unit || 'kg';
  const latest = rows[0] ? Number(rows[0].weight) : null;
  const load = () => Promise.all([
    api(`/api/body-weight/recent?userId=${userId}`).then(setRows).catch(() => {}),
    api(`/api/body-composition?userId=${userId}`).then(setLogs).catch(() => {})
  ]);
  useEffect(() => { load(); }, [userId]);
  useEffect(() => { setValue(latest === null ? '' : String(latest)); }, [latest]);
  const changed = value !== '' && Number(value) > 0 && (latest === null || Number(value) !== latest || typing);
  const step = (d) => setValue((v) => String(Math.round((Number(v || latest || 0) + d) * 10) / 10));
  const save = async () => {
    const weight = Number(value);
    if (!weight || weight <= 0) return;
    const sameDay = rows[0] && localIsoDate(parseServerDate(rows[0].logged_at)) === localIsoDate(new Date());
    let undo;
    if (sameDay && typeof rows[0].id === 'number' && await dialog.confirm(t('u_replace_weight', `${rows[0].weight} ${rows[0].unit}`))) {
      const old = rows[0];
      await api(`/api/body-weight/${old.id}`, { method: 'PATCH', body: JSON.stringify({ weight, unit }) });
      undo = async () => { await api(`/api/body-weight/${old.id}`, { method: 'PATCH', body: JSON.stringify({ weight: old.weight, unit: old.unit }) }); load(); };
    } else {
      const made = await api('/api/body-weight', { method: 'POST', body: JSON.stringify({ userId, weight, unit }) });
      if (typeof made?.id === 'number') undo = async () => { await api(`/api/body-weight/${made.id}`, { method: 'DELETE' }); load(); };
    }
    setTyping(false);
    await load();
    showToast(t('u_saved_weight', `${weight} ${unit}`), undo);
  };
  const openReport = (id) => { const i = logs.findIndex((r) => r.id === id); if (i >= 0) setReport(i); };
  return (
    <div className="panel">
      <div className="flex items-center justify-between gap-2">
        <h2 className="section-title mb-0">{t('u_weight')}</h2>
        {rows.length > 0 && <button type="button" className="ulink" onClick={() => setOpen(true)}>{t('u_history_view')}</button>}
      </div>
      <div className="weight-step">
        <button type="button" aria-label="-0.1" onClick={() => step(-0.1)} disabled={!value}><Minus /></button>
        {typing
          ? <input className="input weight-input" type="number" step="0.1" inputMode="decimal" autoFocus value={value} aria-label={t('u_enter_weight')} onChange={(e) => setValue(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && save()} />
          : <button type="button" className="weight-value" data-testid="weight-value" onClick={() => setTyping(true)}>{value || '—'} <small>{unit}</small></button>}
        <button type="button" aria-label="+0.1" onClick={() => step(0.1)} disabled={!value}><Plus /></button>
      </div>
      {rows.length === 0 && <p className="text-sm text-slate-600">{t('u_no_weight')}</p>}
      {changed && <button type="button" className="primary w-full" onClick={save}>{t('u_save')} {value} {unit}</button>}
      <button type="button" className="ghost-btn w-full mt-2 flex items-center justify-center gap-2" onClick={() => setScan(true)}><Camera size={18} /> {t('u_scan')}</button>
      {open && <WeightSheet rows={rows} settings={settings} onClose={() => setOpen(false)} onChanged={load} onReport={openReport} />}
      {scan && <BodyCompositionScanModal userId={userId} onClose={() => setScan(false)} onSaved={load} />}
      {report !== null && logs[report] && (
        <BodyCompositionReportPage userId={userId} settings={settings} logs={logs} index={report} onNavigate={setReport} onClose={() => setReport(null)} onDeleted={() => { setReport(null); load(); }} />
      )}
    </div>
  );
}

function WeightSheet({ rows, settings, onClose, onChanged, onReport }) {
  const t = useLang();
  const dialog = useAppDialog();
  const [edit, setEdit] = useState(null);
  const points = [...rows].reverse().map(toKg);
  // Trục ôm sát số liệu thay vì bắt đầu từ 0
  const lo = Math.min(...points) - 0.5;
  const hi = Math.max(...points) + 0.5;
  const path = points.map((v, i) => `${i ? 'L' : 'M'}${(points.length > 1 ? (i / (points.length - 1)) * 300 : 150).toFixed(1)} ${(90 - ((v - lo) / (hi - lo)) * 80).toFixed(1)}`).join('');
  return (
    <Sheet title={t('u_weight')} onClose={onClose} full>
      {points.length > 1 && (
        <figure className="weight-chart">
          <svg viewBox="0 0 300 100" preserveAspectRatio="none"><path d={path} /></svg>
          <figcaption><span>{(hi - 0.5).toFixed(1)} kg</span><span>{(lo + 0.5).toFixed(1)} kg</span></figcaption>
        </figure>
      )}
      {rows.map((row) => (
        <div key={row.id} className="weight-row">
          <span>{formatDate(row.logged_at, settings)}</span>
          {edit?.id === row.id ? (
            <>
              <input className="input compact-input w-24" type="number" step="0.1" autoFocus value={edit.value} onChange={(e) => setEdit({ id: row.id, value: e.target.value })} />
              <button type="button" className="ulink" onClick={async () => {
                if (Number(edit.value) > 0) await api(`/api/body-weight/${row.id}`, { method: 'PATCH', body: JSON.stringify({ weight: Number(edit.value), unit: row.unit }) });
                setEdit(null); onChanged();
              }}>{t('u_save')}</button>
              <button type="button" className="ulink danger" onClick={async () => {
                if (!(await dialog.confirm(t('bw_confirm_delete')))) return;
                await api(`/api/body-weight/${row.id}`, { method: 'DELETE' });
                setEdit(null); onChanged();
              }}>{t('u_delete')}</button>
            </>
          ) : (
            <>
              <b>{row.weight} {row.unit}</b>
              {row.source_composition_id ? <button type="button" className="ulink" onClick={() => onReport(row.source_composition_id)}>{t('u_view_report')}</button> : null}
              <button type="button" className="ulink" onClick={() => setEdit({ id: row.id, value: String(row.weight) })}>{t('u_edit')}</button>
            </>
          )}
        </div>
      ))}
    </Sheet>
  );
}
