import React, { useState } from 'react';
import { Trash2 } from 'lucide-react';
import { api, useLang, useAppDialog, localIsoDate, parseServerDate } from '../main.jsx';
import { ExerciseImage, Sheet, showToast } from './common.jsx';

const TYPES = ['normal', 'warmup', 'drop', 'failure'];
const pad = (n) => String(n).padStart(2, '0');

// Ghi bù buổi tập cũ (date) hoặc sửa buổi đã lưu (sessionId + detail)
export default function SessionEditor({ userId, date, sessionId, detail, onClose, onSaved }) {
  const t = useLang();
  const dialog = useAppDialog();
  const started = detail ? parseServerDate(detail.session.started_at) : null;
  const [day, setDay] = useState(date || localIsoDate(started));
  const [time, setTime] = useState(started ? `${pad(started.getHours())}:${pad(started.getMinutes())}` : '18:00');
  const [minutes, setMinutes] = useState(detail?.session.duration_minutes || 45);
  const [items, setItems] = useState(() => (detail?.exercises || []).map((ex) => ({
    exercise: ex,
    sets: ex.sets.map((s) => ({ id: s.id, weight: String(s.weightKg ?? ''), reps: String(s.reps ?? ''), type: s.setType || 'normal' }))
  })));
  const [query, setQuery] = useState('');
  const [results, setResults] = useState([]);
  const [busy, setBusy] = useState(false);

  const search = async (text) => {
    setQuery(text);
    if (text.trim().length < 2) { setResults([]); return; }
    const payload = await api(`/api/exercises?q=${encodeURIComponent(text.trim())}`).catch(() => null);
    setResults(Array.isArray(payload) ? payload.slice(0, 12) : []);
  };
  const patch = (i, fn) => setItems((old) => old.map((item, k) => (k === i ? fn(item) : item)));

  const save = async () => {
    const exercises = items.map((item) => ({
      exerciseId: item.exercise.id,
      sets: item.sets.filter((s) => s.weight !== '' || s.reps !== '').map((s) => ({ id: s.id, weightKg: Number(s.weight || 0), reps: Number(s.reps || 0), setType: s.type }))
    })).filter((item) => item.sets.length);
    if (!exercises.length) { dialog.alert(t('u_need_set')); return; }
    const startedAt = new Date(`${day}T${time || '18:00'}:00`);
    const completedAt = new Date(startedAt.getTime() + Math.max(1, Number(minutes) || 1) * 60000);
    setBusy(true);
    try {
      await api(sessionId ? `/api/sessions/${sessionId}/edit` : '/api/sessions/backfill', {
        method: sessionId ? 'PUT' : 'POST',
        offlineQueue: false,
        body: JSON.stringify({ userId, startedAt: startedAt.toISOString(), completedAt: completedAt.toISOString(), exercises })
      });
      showToast(t('u_saved'));
      onSaved();
    } catch (error) {
      dialog.alert(error.message || t('u_need_online'));
      setBusy(false);
    }
  };

  return (
    <Sheet title={sessionId ? t('u_edit_session') : t('u_backfill')} onClose={onClose} full
      footer={<button type="button" className="primary w-full" disabled={busy} onClick={save}>{t('u_save_session')}</button>}>
      <div className="grid grid-cols-3 gap-2 mb-3">
        <label className="ulabel">{t('u_date')}<input className="input" type="date" max={localIsoDate(new Date())} value={day} onChange={(e) => setDay(e.target.value)} /></label>
        <label className="ulabel">{t('u_time')}<input className="input" type="time" value={time} onChange={(e) => setTime(e.target.value)} /></label>
        <label className="ulabel">{t('u_duration')}<input className="input" type="number" min="1" value={minutes} onChange={(e) => setMinutes(e.target.value)} /></label>
      </div>
      {items.map((item, i) => (
        <div key={`${item.exercise.id}-${i}`} className="edit-ex">
          <div className="flex items-center gap-2">
            <ExerciseImage exercise={item.exercise} />
            <strong className="min-w-0 flex-1">{item.exercise.name}</strong>
            <button type="button" className="icon-btn" aria-label={t('u_delete')} onClick={() => setItems((old) => old.filter((_, k) => k !== i))}><Trash2 size={16} /></button>
          </div>
          {item.sets.map((set, j) => (
            <div key={j} className="edit-set">
              <b>{j + 1}</b>
              <input className="input" type="number" step="0.5" inputMode="decimal" placeholder="kg" aria-label="kg" value={set.weight} onChange={(e) => patch(i, (it) => ({ ...it, sets: it.sets.map((s, k) => (k === j ? { ...s, weight: e.target.value } : s)) }))} />
              <input className="input" type="number" inputMode="numeric" placeholder="reps" aria-label="reps" value={set.reps} onChange={(e) => patch(i, (it) => ({ ...it, sets: it.sets.map((s, k) => (k === j ? { ...s, reps: e.target.value } : s)) }))} />
              <select className="input" value={set.type} onChange={(e) => patch(i, (it) => ({ ...it, sets: it.sets.map((s, k) => (k === j ? { ...s, type: e.target.value } : s)) }))}>
                {TYPES.map((type) => <option key={type} value={type}>{t(`u_type_${type}`)}</option>)}
              </select>
              <button type="button" className="icon-btn" aria-label={t('u_delete')} onClick={() => patch(i, (it) => ({ ...it, sets: it.sets.filter((_, k) => k !== j) }))}>×</button>
            </div>
          ))}
          <button type="button" className="ulink" onClick={() => patch(i, (it) => ({ ...it, sets: [...it.sets, { ...(it.sets[it.sets.length - 1] || { weight: '', reps: '', type: 'normal' }), id: undefined }] }))}>+ {t('u_add_set')}</button>
        </div>
      ))}
      <label className="ulabel">{t('u_added_exercise')}<input className="input" value={query} placeholder={t('u_search_exercise')} onChange={(e) => search(e.target.value)} /></label>
      <div className="ugrid mt-2">
        {results.map((ex) => (
          <button type="button" key={ex.id} className="utile" onClick={() => { setItems((old) => [...old, { exercise: ex, sets: [{ weight: '', reps: '', type: 'normal' }] }]); setQuery(''); setResults([]); }}>
            <ExerciseImage exercise={ex} showName /><span>{ex.name}</span>
          </button>
        ))}
      </div>
    </Sheet>
  );
}
