import React, { useEffect, useRef, useState } from 'react';
import { Bell, Database, Dumbbell, Globe, ListOrdered, LogOut, Minus, Plus, Timer, UserRound, Users } from 'lucide-react';
import {
  api, useLang, useAppDialog, avatarContent, localeOptions, timezoneSelectOptions, downloadAuthed, setAuthToken,
  cmToFeetInches, feetInchesToCm, formatDate, formatDateTime, getOfflineQueue, WeightStepsSettings, parseWeightSteps,
  normalizeWeightSteps, defaultKgOptions, defaultLbOptions, nearestOption, displayWeight
} from '../main.jsx';
import { Sheet, showToast, NavRow } from './common.jsx';
import Members from './Members.jsx';

const API_TO_COLUMN = {
  restSeconds: 'rest_seconds', defaultSets: 'default_sets', defaultReps: 'default_reps', repRangeMin: 'rep_range_min',
  progressiveOverload: 'progressive_overload', keepScreenAwake: 'keep_screen_awake', autoNextSet: 'auto_next_set',
  countdown3s: 'countdown_3s', notifyRestDone: 'notify_rest_done', soundRestDone: 'sound_rest_done', vibrateRestDone: 'vibrate_rest_done',
  weightStepsKg: 'weight_steps_kg', weightStepsLb: 'weight_steps_lb', gender: 'gender', birthDate: 'birth_date', heightCm: 'height_cm',
  heightUnit: 'height_unit', defaultWeightUnit: 'default_weight_unit', locale: 'locale', clockFormat: 'clock_format', timezone: 'timezone',
  weeklyResetDay: 'weekly_reset_day', notifyWorkout: 'notify_workout', notifyWorkoutTime: 'notify_workout_time',
  notifyMissedWorkout: 'notify_missed_workout', notifyMissedWorkoutTime: 'notify_missed_workout_time', notifyRecovery: 'notify_recovery',
  notifyUnfinishedAfterMinutes: 'notify_unfinished_after_minutes', notifyWeighFrequency: 'notify_weigh_frequency',
  notifyWeighTime: 'notify_weigh_time', notifyDays: 'notify_days'
};

export function Toggle({ label, sub, checked, onChange, disabled }) {
  return (
    <button type="button" role="switch" aria-checked={Boolean(checked)} disabled={disabled} className="uswitch" onClick={() => onChange(!checked)}>
      <span className="min-w-0 flex-1"><strong>{label}</strong>{sub && <small>{sub}</small>}</span>
      <i aria-hidden="true" />
    </button>
  );
}

function Stepper({ label, value, step, min, max, unit = '', onChange }) {
  return (
    <div className="ustepper">
      <strong>{label}</strong>
      <button type="button" aria-label={`${label} -`} disabled={value <= min} onClick={() => onChange(Math.max(min, value - step))}><Minus size={18} /></button>
      <b>{value}{unit}</b>
      <button type="button" aria-label={`${label} +`} disabled={value >= max} onClick={() => onChange(Math.min(max, value + step))}><Plus size={18} /></button>
    </div>
  );
}

function Segmented({ label, value, options, onChange }) {
  return (
    <div className="my-3">
      {label && <p className="ulabel mb-1">{label}</p>}
      <div className="seg">
        {options.map(([key, text]) => <button type="button" key={key} aria-pressed={value === key} onClick={() => onChange(key)}>{text}</button>)}
      </div>
    </div>
  );
}

// Ảnh đại diện tự thu nhỏ về 256px trước khi gửi
function shrinkImage(file, size = 256) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const image = new Image();
    image.onload = () => {
      const side = Math.min(image.width, image.height);
      const canvas = document.createElement('canvas');
      canvas.width = size;
      canvas.height = size;
      canvas.getContext('2d').drawImage(image, (image.width - side) / 2, (image.height - side) / 2, side, side, 0, 0, size, size);
      URL.revokeObjectURL(url);
      resolve(canvas.toDataURL('image/jpeg', 0.85));
    };
    image.onerror = () => { URL.revokeObjectURL(url); reject(new Error('Invalid image')); };
    image.src = url;
  });
}

export default function Settings({ userId, boot, onChanged, onLogout }) {
  const t = useLang();
  const dialog = useAppDialog();
  const [local, setLocal] = useState({});
  const settings = { ...(boot.settings || {}), ...local };
  const user = boot.activeUser;
  const [page, setPage] = useState('');
  const close = () => setPage('');

  // Chạm là lưu ngay, kèm Hoàn tác
  const save = async (patch, undoable = true) => {
    const before = {};
    const next = {};
    for (const [key, value] of Object.entries(patch)) {
      const column = API_TO_COLUMN[key];
      let old = settings[column];
      if (key === 'notifyDays') old = String(old ?? '1,2,3,4,5').split(',').filter(Boolean).map(Number);
      if (key === 'weightStepsKg') old = parseWeightSteps(old, defaultKgOptions, 'kg');
      if (key === 'weightStepsLb') old = parseWeightSteps(old, defaultLbOptions, 'lb');
      if (typeof value === 'boolean') old = Boolean(old);
      before[key] = old ?? (typeof value === 'number' ? 0 : '');
      next[column] = Array.isArray(value) ? (key === 'notifyDays' ? value.join(',') : JSON.stringify(value)) : typeof value === 'boolean' ? Number(value) : value;
    }
    setLocal((current) => ({ ...current, ...next }));
    try {
      await api('/api/settings', { method: 'PATCH', body: JSON.stringify({ userId, ...patch }) });
      if (patch.locale) localStorage.setItem('familyGymLocale', patch.locale);
      onChanged?.();
      if (undoable) showToast(t('u_saved'), () => save(before, false));
    } catch (error) {
      setLocal((current) => { const copy = { ...current }; Object.keys(next).forEach((key) => delete copy[key]); return copy; });
      dialog.alert(error.message || t('u_need_online'));
    }
  };

  const logout = async () => {
    const pending = (() => { try { return getOfflineQueue(userId).length; } catch { return 0; } })();
    if (pending && !(await dialog.confirm(t('sync_logout_warning', pending)))) return;
    onLogout();
  };

  const rest = Number(settings.rest_seconds || 60);
  const icon = (Icon) => <Icon size={20} className="text-teal-800" />;

  return (
    <section className="space-y-4">
      <div className="panel">
        <NavRow icon={<span className="set-avatar">{avatarContent(user.avatar)}</span>} title={user.name} sub={t('u_set_profile_sub')} onClick={() => setPage('profile')} />
      </div>
      <div className="panel">
        <Stepper label={t('u_set_rest')} value={rest} step={15} min={15} max={600} unit="s" onChange={(value) => save({ restSeconds: value })} />
        <NavRow icon={icon(Dumbbell)} title={t('u_set_training')} sub={t('u_set_training_sub', settings.default_sets || 3, settings.default_reps || 12)} onClick={() => setPage('training')} />
        <NavRow icon={icon(ListOrdered)} title={t('settings_weight_steps_title')} onClick={() => setPage('steps')} />
      </div>
      <div className="panel">
        <NavRow icon={icon(Bell)} title={t('u_set_notify')} onClick={() => setPage('notify')} />
        <NavRow icon={icon(Globe)} title={t('u_set_units')} sub={`${settings.default_weight_unit || 'kg'} · ${(localeOptions.find(([value]) => value === settings.locale) || [])[1] || settings.locale}`} onClick={() => setPage('units')} />
        <NavRow icon={icon(Database)} title={t('u_set_data')} onClick={() => setPage('data')} />
        {user.role === 'ADMIN' && <NavRow icon={icon(Users)} title={t('u_set_members')} onClick={() => setPage('members')} />}
      </div>
      <button type="button" className="udanger" onClick={logout}><LogOut size={18} /> {t('logout')}</button>

      <div className="rounded-2xl px-5 py-4 text-center" style={{ background: 'linear-gradient(135deg,#1e3a5f,#064e3b)' }}>
        <p className="text-base font-black text-white">☕ {t('donate_title')}</p>
        <p className="mt-1 text-xs text-emerald-200/80">{t('donate_desc')}</p>
        <div className="mt-3 flex gap-3">
          <a href="https://ko-fi.com/leonbell" target="_blank" rel="noreferrer" className="set-donate">☕ Ko-fi</a>
          <a href="https://paypal.me/leonbell95" target="_blank" rel="noreferrer" className="set-donate">💳 PayPal</a>
        </div>
      </div>
      <p className="text-center text-xs text-slate-500">Gym Note v{__APP_VERSION__}</p>
      <p className="pb-4 text-center text-[11px] leading-relaxed text-slate-500">{t('u_credits')}</p>

      {page === 'training' && <TrainingPage settings={settings} save={save} onClose={close} />}
      {page === 'steps' && <StepsPage userId={userId} settings={settings} save={save} onClose={close} />}
      {page === 'notify' && <NotifyPage settings={settings} save={save} onClose={close} />}
      {page === 'units' && <UnitsPage settings={settings} save={save} onClose={close} />}
      {page === 'data' && <DataPage userId={userId} user={user} settings={settings} onClose={close} />}
      {page === 'profile' && <ProfilePage userId={userId} user={user} settings={settings} save={save} onChanged={onChanged} onClose={close} onPassword={() => setPage('password')} />}
      {page === 'password' && <PasswordPage userId={userId} onClose={close} />}
      {page === 'members' && <Members userId={userId} settings={settings} onClose={close} />}
    </section>
  );
}

function TrainingPage({ settings, save, onClose }) {
  const t = useLang();
  const reps = Number(settings.default_reps || 12);
  const rangeMin = Number(settings.rep_range_min || 0);
  const sound = Boolean(settings.sound_rest_done);
  const vibrate = Boolean(settings.vibrate_rest_done);
  const alert = sound && vibrate ? 'both' : sound ? 'sound' : vibrate ? 'vibrate' : 'silent';
  return (
    <Sheet title={t('u_set_training')} onClose={onClose} full>
      <Stepper label={t('settings_default_sets_label')} value={Number(settings.default_sets || 3)} step={1} min={1} max={20} onChange={(value) => save({ defaultSets: value })} />
      <Stepper label={t('settings_default_reps_label')} value={reps} step={1} min={1} max={100} onChange={(value) => save({ defaultReps: value })} />
      <Toggle label={t('settings_progressive_label')} checked={settings.progressive_overload} onChange={(value) => save({ progressiveOverload: value })} />
      {Boolean(settings.progressive_overload) && (
        <>
          <Toggle label={t('u_set_range')} sub={t('u_set_range_sub', rangeMin || Math.max(1, reps - 4), reps)} checked={rangeMin > 0} onChange={(value) => save({ repRangeMin: value ? Math.max(1, reps - 4) : 0 })} />
          {rangeMin > 0 && <Stepper label={t('u_set_range_min')} value={rangeMin} step={1} min={1} max={Math.max(1, reps - 1)} onChange={(value) => save({ repRangeMin: value })} />}
        </>
      )}
      <Toggle label={t('settings_keep_awake_label')} checked={settings.keep_screen_awake} onChange={(value) => save({ keepScreenAwake: value })} />
      <Toggle label={t('settings_auto_next_label')} checked={settings.auto_next_set} onChange={(value) => save({ autoNextSet: value })} />
      <Toggle label={t('settings_countdown_label')} checked={settings.countdown_3s} onChange={(value) => save({ countdown3s: value })} />
      <Toggle label={t('settings_notify_rest_done_label')} checked={settings.notify_rest_done === undefined ? true : settings.notify_rest_done} onChange={(value) => save({ notifyRestDone: value })} />
      <Segmented label={t('u_set_rest_end')} value={alert} options={['silent', 'vibrate', 'sound', 'both'].map((key) => [key, t(`u_alert_${key}`)])}
        onChange={(key) => save({ soundRestDone: key === 'sound' || key === 'both', vibrateRestDone: key === 'vibrate' || key === 'both' })} />
    </Sheet>
  );
}

function StepsPage({ userId, settings, save, onClose }) {
  const t = useLang();
  const dialog = useAppDialog();
  const [draft, setDraft] = useState({ kg: '', lb: '' });
  const [locked, setLocked] = useState({ kg: [], lb: [] });
  const kg = parseWeightSteps(settings.weight_steps_kg, defaultKgOptions, 'kg');
  const lb = parseWeightSteps(settings.weight_steps_lb, defaultLbOptions, 'lb');
  // Mức tạ đang dùng trong buổi chưa kết thúc thì không cho xoá
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const active = await api(`/api/sessions/active?userId=${userId}`).catch(() => null);
      const used = { kg: [], lb: [] };
      for (const item of active?.sessions || (active?.session ? [active] : [])) {
        for (const exercise of (item.exercises || []).filter((ex) => Number(ex.completedSets || 0) > 0)) {
          const payload = await api(`/api/sessions/${item.session.id}/exercises/${exercise.id}/sets?userId=${userId}`).catch(() => null);
          for (const row of payload?.current || []) {
            const value = row.weightKg ?? row.weight_kg ?? 0;
            if (String(row.weightUnit || row.weight_unit || 'kg').toLowerCase() === 'lb') used.lb.push(nearestOption(displayWeight(value, 'lb'), lb));
            else used.kg.push(nearestOption(Number(value), kg));
          }
        }
      }
      if (!cancelled) setLocked({ kg: normalizeWeightSteps(used.kg, [], 'kg'), lb: normalizeWeightSteps(used.lb, [], 'lb') });
    })();
    return () => { cancelled = true; };
  }, [userId]);
  const list = (unit, values, key) => ({
    values,
    draft: draft[unit],
    onDraft: (value) => setDraft((old) => ({ ...old, [unit]: value })),
    onChange: (next) => save({ [key]: next }),
    lockedValues: locked[unit]
  });
  return (
    <Sheet title={t('settings_weight_steps_title')} onClose={onClose} full>
      <WeightStepsSettings t={t} kg={list('kg', kg, 'weightStepsKg')} lb={list('lb', lb, 'weightStepsLb')} onConfirm={dialog.confirm} />
    </Sheet>
  );
}

const pushSupported = () => typeof window !== 'undefined' && window.isSecureContext && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
const keyBytes = (key) => Uint8Array.from(atob((key + '='.repeat((4 - (key.length % 4)) % 4)).replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));

function NotifyPage({ settings, save, onClose }) {
  const t = useLang();
  const dialog = useAppDialog();
  const [subscription, setSubscription] = useState(null);
  const [preview, setPreview] = useState([]);
  const [busy, setBusy] = useState(false);
  const supported = pushSupported();
  const days = String(settings.notify_days ?? '1,2,3,4,5').split(',').filter(Boolean).map(Number);
  const loadPreview = () => api('/api/push/preview').then((rows) => setPreview(Array.isArray(rows) ? rows : [])).catch(() => {});

  useEffect(() => {
    if (supported) navigator.serviceWorker.ready.then((reg) => reg.pushManager.getSubscription()).then(setSubscription).catch(() => {});
  }, [supported]);
  useEffect(() => { loadPreview(); }, [JSON.stringify(settings)]);

  const setDevice = async (on) => {
    setBusy(true);
    try {
      const reg = await navigator.serviceWorker.ready;
      if (on) {
        if ((await Notification.requestPermission()) !== 'granted') { dialog.alert(t('u_push_denied')); return; }
        const { publicKey } = await api('/api/push/key');
        const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(publicKey) });
        await api('/api/push/subscribe', { method: 'POST', offlineQueue: false, body: JSON.stringify({ subscription: sub.toJSON() }) });
        setSubscription(sub);
      } else if (subscription) {
        await api('/api/push/unsubscribe', { method: 'POST', offlineQueue: false, body: JSON.stringify({ endpoint: subscription.endpoint }) });
        await subscription.unsubscribe();
        setSubscription(null);
      }
    } catch (error) {
      dialog.alert(error.message);
    } finally {
      setBusy(false);
    }
  };

  const time = (label, key, column, fallback) => (
    <label className="ulabel utime">{label}
      <input className="input" type="time" defaultValue={settings[column] || fallback} onBlur={(e) => e.target.value && e.target.value !== (settings[column] || fallback) && save({ [key]: e.target.value })} />
    </label>
  );

  return (
    <Sheet title={t('u_set_notify')} onClose={onClose} full>
      {!supported ? <p className="unote">{t('u_push_https')}</p> : (
        <>
          <Toggle label={t('u_push_device')} checked={Boolean(subscription)} disabled={busy} onChange={setDevice} />
          {subscription && (
            <button type="button" className="ghost-btn w-full my-2" onClick={async () => {
              const result = await api('/api/push/test', { method: 'POST', offlineQueue: false }).catch(() => null);
              showToast(result?.sent ? t('u_push_sent') : t('u_push_failed'));
            }}>{t('u_push_test')}</button>
          )}
          <p className="ulabel mt-3 mb-1">{t('u_push_days')}</p>
          <div className="udays">
            {t('days').map((label, i) => {
              const weekday = (i + 1) % 7;
              return (
                <button type="button" key={label} aria-pressed={days.includes(weekday)}
                  onClick={() => save({ notifyDays: days.includes(weekday) ? days.filter((d) => d !== weekday) : [...days, weekday] })}>{label}</button>
              );
            })}
          </div>
          <Toggle label={t('settings_notify_workout_label')} checked={settings.notify_workout} onChange={(value) => save({ notifyWorkout: value })} />
          {Boolean(settings.notify_workout) && time(t('settings_notify_workout_time_label'), 'notifyWorkoutTime', 'notify_workout_time', '18:30')}
          <Toggle label={t('settings_notify_missed_label')} checked={settings.notify_missed_workout} onChange={(value) => save({ notifyMissedWorkout: value })} />
          {Boolean(settings.notify_missed_workout) && time(t('settings_notify_missed_time_label'), 'notifyMissedWorkoutTime', 'notify_missed_workout_time', '21:00')}
          <Toggle label={t('settings_notify_unfinished_label')} checked={settings.notify_recovery} onChange={(value) => save({ notifyRecovery: value })} />
          <Segmented label={t('settings_notify_weigh_label')} value={settings.notify_weigh_frequency || 'off'}
            options={[['off', t('settings_notify_off')], ['daily', t('settings_notify_daily')], ['weekly', t('settings_notify_weekly')]]}
            onChange={(value) => save({ notifyWeighFrequency: value })} />
          {(settings.notify_weigh_frequency || 'off') !== 'off' && time(t('settings_notify_weigh_time_label'), 'notifyWeighTime', 'notify_weigh_time', '07:00')}
          <h4 className="uh mt-4">{t('u_push_preview')}</h4>
          {preview.map((day) => (
            <div key={day.day} className="weight-row">
              <span>{formatDate(`${day.day}T12:00:00Z`, settings, { weekday: 'short', day: '2-digit', month: '2-digit' })}</span>
              <b className="text-right">{day.items.length ? day.items.map((item) => `${item.time} ${t(`u_push_kind_${item.kind}`)}`).join(' · ') : '—'}</b>
            </div>
          ))}
        </>
      )}
    </Sheet>
  );
}

function UnitsPage({ settings, save, onClose }) {
  const t = useLang();
  const phoneZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const zones = React.useMemo(timezoneSelectOptions, []);
  return (
    <Sheet title={t('u_set_units')} onClose={onClose} full>
      <Segmented label={t('settings_weight_unit_label')} value={settings.default_weight_unit || 'kg'} options={[['kg', 'Kg'], ['lb', 'Lb']]} onChange={(value) => save({ defaultWeightUnit: value })} />
      <Segmented label={t('settings_height_unit_label')} value={settings.height_unit || 'cm'} options={[['cm', 'cm'], ['ft-in', 'ft-in']]} onChange={(value) => save({ heightUnit: value })} />
      <Segmented label={t('settings_clock_label')} value={settings.clock_format || '24h'} options={[['24h', '24h'], ['12h', '12h']]} onChange={(value) => save({ clockFormat: value })} />
      <label className="ulabel mt-3">{t('settings_language')} — Language
        <select className="input" value={settings.locale} onChange={(e) => save({ locale: e.target.value })}>
          {localeOptions.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
      </label>
      <label className="ulabel mt-3">{t('settings_timezone')}
        <select className="input" value={settings.timezone} onChange={(e) => save({ timezone: e.target.value })}>
          {!zones.some((z) => z.name === settings.timezone) && <option value={settings.timezone}>{settings.timezone}</option>}
          {zones.map((item) => <option key={item.name} value={item.name}>{item.label}</option>)}
        </select>
      </label>
      {phoneZone && phoneZone !== settings.timezone && (
        <button type="button" className="ghost-btn w-full mt-2" onClick={() => save({ timezone: phoneZone })}>{t('u_use_phone_zone', phoneZone)}</button>
      )}
      <p className="mt-2 text-sm text-slate-600">{t('settings_preview')} {formatDateTime(new Date(), settings)}</p>
      <label className="ulabel mt-3">{t('settings_weekly_reset_label')}
        <select className="input" value={Number(settings.weekly_reset_day ?? 0)} onChange={(e) => save({ weeklyResetDay: Number(e.target.value) })}>
          {[0, 1, 2, 3, 4, 5, 6].map((d) => <option key={d} value={d}>{t('days')[d]}</option>)}
        </select>
      </label>
    </Sheet>
  );
}

function describeBackup(backup) {
  const data = backup?.data || backup || {};
  if (Array.isArray(data.users)) return { admin: true, users: data.users.length, sessions: (data.adminData || []).reduce((s, x) => s + (x.data?.sessions?.length || 0), 0), sets: (data.adminData || []).reduce((s, x) => s + (x.data?.logs?.length || 0), 0) };
  const dates = (data.sessions || []).map((s) => s.started_at).filter(Boolean).sort();
  return { admin: false, sessions: data.sessions?.length || 0, sets: data.logs?.length || 0, weights: data.bodyWeights?.length || 0, from: dates[0]?.slice(0, 10), to: dates[dates.length - 1]?.slice(0, 10) };
}

function DataPage({ userId, user, settings, onClose }) {
  const t = useLang();
  const dialog = useAppDialog();
  const [status, setStatus] = useState(null);
  const [pending, setPending] = useState(null);
  const [busy, setBusy] = useState(false);
  const input = useRef(null);
  const admin = user.role === 'ADMIN';
  useEffect(() => { api('/api/backups/status').then(setStatus).catch(() => {}); }, []);
  const pick = async (file) => {
    if (!file) return;
    try {
      const backup = JSON.parse(await file.text());
      setPending({ backup, info: describeBackup(backup) });
    } catch { dialog.alert(t('u_bad_file')); }
  };
  const restore = async () => {
    const scope = pending.info.admin ? 'admin' : 'user';
    if (!(await dialog.confirm(scope === 'admin' ? t('settings_admin_import_confirm') : t('settings_import_confirm')))) return;
    setBusy(true);
    try {
      await api('/api/backup/import', { method: 'POST', offlineQueue: false, body: JSON.stringify({ userId, scope, backup: pending.backup }) });
      await dialog.alert(t('settings_import_done'));
      location.reload();
    } catch (error) { dialog.alert(error.message); setBusy(false); }
  };
  const download = (path, name) => downloadAuthed(path, name).catch(() => dialog.alert(t('settings_export_failed')));
  return (
    <Sheet title={t('u_set_data')} onClose={onClose} full>
      <p className="unote">{status?.lastAt ? t('u_backup_last', formatDateTime(status.lastAt, settings), status.count) : t('u_backup_none')}</p>
      <button type="button" className="primary w-full mt-3" onClick={() => download(`/api/backup?userId=${userId}`, 'gym-note-backup.json')}>{t('settings_export_data')}</button>
      {admin && <button type="button" className="ghost-btn w-full mt-2" onClick={() => download(`/api/backup?userId=${userId}&scope=admin`, 'gym-note-admin-backup.json')}>{t('u_backup_all')}</button>}
      <button type="button" className="ghost-btn w-full mt-2" onClick={() => download(`/api/export/excel?userId=${userId}`, 'gym-note.xlsx')}>{t('settings_export_excel')}</button>
      <button type="button" className="ghost-btn w-full mt-2" onClick={() => input.current.click()}>{t('settings_import_data')}</button>
      <input ref={input} className="hidden" type="file" accept="application/json,.json" onChange={(e) => { pick(e.target.files?.[0]); e.target.value = ''; }} />
      {pending && (
        <div className="unote mt-3">
          <strong>{t('u_restore_preview')}</strong>
          <p>{pending.info.admin ? t('u_restore_admin', pending.info.users, pending.info.sessions, pending.info.sets) : t('u_restore_user', pending.info.sessions, pending.info.sets, pending.info.weights)}</p>
          {pending.info.from && <p>{pending.info.from} → {pending.info.to}</p>}
          <p className="text-xs">{t('u_restore_safety')}</p>
          <button type="button" className="udanger" disabled={busy} onClick={restore}>{t('u_restore_go')}</button>
        </div>
      )}
      <p className="mt-3 text-sm text-slate-600">{t('settings_data_note')}</p>
    </Sheet>
  );
}

function ProfilePage({ userId, user, settings, save, onChanged, onClose, onPassword }) {
  const t = useLang();
  const dialog = useAppDialog();
  const [name, setName] = useState(user.name);
  const [avatar, setAvatar] = useState(user.avatar);
  const feet = cmToFeetInches(settings.height_cm);
  const patchUser = async (body) => {
    try {
      const updated = await api(`/api/users/${userId}`, { method: 'PATCH', offlineQueue: false, body: JSON.stringify(body) });
      const storage = localStorage.getItem('familyGymUser') ? localStorage : sessionStorage;
      const stored = JSON.parse(storage.getItem('familyGymUser') || '{}');
      storage.setItem('familyGymUser', JSON.stringify({ ...stored, name: updated.name, avatar: updated.avatar }));
      setAvatar(updated.avatar);
      onChanged?.();
      showToast(t('u_saved'));
    } catch (error) { dialog.alert(error.message || t('u_need_online')); }
  };
  return (
    <Sheet title={t('u_profile')} onClose={onClose} full>
      <div className="flex items-center gap-3 mb-3">
        <div className="avatar-preview">{avatarContent(avatar)}</div>
        <label className="ghost-btn cursor-pointer">
          {t('settings_avatar_pick')}
          <input className="hidden" type="file" accept="image/*" onChange={async (e) => {
            const file = e.target.files?.[0];
            if (file) patchUser({ avatar: await shrinkImage(file).catch(() => user.avatar) });
          }} />
        </label>
        <button type="button" className="ulink danger" onClick={() => patchUser({ avatar: name.trim().slice(0, 2).toUpperCase() })}>{t('settings_avatar_remove')}</button>
      </div>
      <label className="ulabel">{t('settings_name')}
        <input className="input" value={name} onChange={(e) => setName(e.target.value)} onBlur={() => name.trim() && name.trim() !== user.name && patchUser({ name: name.trim() })} />
      </label>
      <Segmented label={t('settings_gender')} value={settings.gender || ''} options={[['male', t('settings_gender_m')], ['female', t('settings_gender_f')], ['other', t('settings_gender_other')]]} onChange={(value) => save({ gender: value })} />
      <label className="ulabel">{t('settings_birthdate')}
        <input className="input date-input" type="date" defaultValue={settings.birth_date || ''} onBlur={(e) => e.target.value !== (settings.birth_date || '') && save({ birthDate: e.target.value })} />
      </label>
      <p className="ulabel mt-3">{t('settings_height')}</p>
      {settings.height_unit === 'ft-in' ? (
        <div className="grid grid-cols-2 gap-2" onBlur={(e) => {
          const [ft, inches] = [...e.currentTarget.querySelectorAll('input')].map((el) => el.value);
          const cm = feetInchesToCm(ft, inches);
          if (cm && !e.currentTarget.contains(e.relatedTarget) && Number(cm) !== Number(settings.height_cm)) save({ heightCm: Number(cm) });
        }}>
          <input className="input" type="number" min="1" max="8" defaultValue={feet.feet} placeholder="feet" />
          <input className="input" type="number" min="0" max="11" defaultValue={feet.inches} placeholder="inch" />
        </div>
      ) : (
        <input className="input" type="number" min="50" max="260" step="0.5" aria-label={t('settings_height')} defaultValue={settings.height_cm || ''} onBlur={(e) => Number(e.target.value) >= 50 && Number(e.target.value) !== Number(settings.height_cm) && save({ heightCm: Number(e.target.value) })} />
      )}
      <div className="mt-4">
        <NavRow icon={<UserRound size={20} />} title={t('u_set_password')} onClick={onPassword} />
        <NavRow icon={<Timer size={20} />} title={t('u_signout_others')} onClick={async () => {
          if (!(await dialog.confirm(t('u_signout_others_confirm')))) return;
          await api('/api/devices/signout-others', { method: 'POST', offlineQueue: false }).then(() => showToast(t('u_saved'))).catch((error) => dialog.alert(error.message));
        }} />
      </div>
    </Sheet>
  );
}

function PasswordPage({ userId, onClose }) {
  const t = useLang();
  const [values, setValues] = useState({ current: '', next: '', again: '' });
  const [error, setError] = useState('');
  const field = (key, label, autoComplete) => (
    <label className="ulabel mt-2">{label}
      <input className="input" type="password" autoComplete={autoComplete} value={values[key]} onChange={(e) => setValues({ ...values, [key]: e.target.value })} />
    </label>
  );
  const submit = async () => {
    if (!values.current) return setError(t('settings_current_password_required'));
    if (values.next.length < 6) return setError(t('u_password_short'));
    if (values.next !== values.again) return setError(t('settings_password_mismatch'));
    try {
      const updated = await api(`/api/users/${userId}`, { method: 'PATCH', offlineQueue: false, body: JSON.stringify({ currentPassword: values.current, password: values.next }) });
      if (updated?.token) setAuthToken(updated.token, Boolean(localStorage.getItem('familyGymUser')));
      showToast(t('u_saved'));
      onClose();
    } catch (err) { setError(err.message || t('u_need_online')); }
  };
  return (
    <Sheet title={t('u_set_password')} onClose={onClose} footer={<button type="button" className="primary w-full" onClick={submit}>{t('u_save')}</button>}>
      {field('current', t('settings_current_password'), 'current-password')}
      {field('next', t('settings_new_password_placeholder'), 'new-password')}
      {field('again', t('settings_password_again'), 'new-password')}
      {error && <p className="mt-2 text-sm font-bold text-red-700">{error}</p>}
    </Sheet>
  );
}
