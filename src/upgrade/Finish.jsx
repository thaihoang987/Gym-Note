import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { api, useLang, formatDate, readApiCache } from '../main.jsx';
import { compareProgress } from '../../shared/progress.js';
import { ExerciseImage, Sheet, reducedMotion } from './common.jsx';

const fmt = (v) => (Math.round(Number(v || 0) * 10) / 10).toLocaleString();
const working = (sets) => sets.filter((set) => set.setType !== 'warmup');

// Tổng kết tính từ dữ liệu trong máy, dùng khi không gọi được server
export async function localSummary({ userId, sessionId, data, sessionName }) {
  const done = (data?.exercises || []).filter((ex) => Number(ex.completedSets || 0) > 0);
  const exercises = [];
  for (const ex of done) {
    const payload = await api(`/api/sessions/${sessionId}/exercises/${ex.id}/sets?userId=${userId}`).catch(() => null);
    const sets = payload?.current || [];
    if (!sets.length) continue;
    const previous = payload?.previous || [];
    const assisted = Boolean(payload?.assisted);
    const best = (list) => (list.length ? (assisted ? Math.min : Math.max)(...list.map((s) => Number(s.weightKg || 0))) : 0);
    const volume = (list) => (assisted ? 0 : working(list).reduce((sum, s) => sum + Number(s.weightKg || 0) * Number(s.reps || 0), 0));
    const oneRm = Math.max(0, ...working(sets).map((s) => Number(s.weightKg || 0) * (1 + Math.min(15, Number(s.reps || 0)) / 30)));
    exercises.push({
      ...ex,
      sets,
      previous,
      assisted,
      maxWeight: best(working(sets)),
      previousMaxWeight: best(working(previous)),
      volume: volume(sets),
      progress: compareProgress({ template: payload?.logTemplate || ex.logTemplate || 'strength', assisted, sets, previous }),
      isPr: !assisted && Number(payload?.allTimePR || 0) > 0 && oneRm > Number(payload.allTimePR) + 0.01
    });
  }
  const started = data?.session?.started_at ? new Date(`${String(data.session.started_at).replace(' ', 'T').replace(/Z?$/, 'Z')}`) : new Date();
  const comparable = exercises.filter((e) => e.progress !== 'first').length;
  const history = readApiCache(`/api/dashboard?userId=${userId}`)?.recentHistory || [];
  return {
    sessionName,
    detail: {
      session: { id: sessionId, started_at: data?.session?.started_at, completed_at: new Date().toISOString(), duration_minutes: Math.max(1, Math.round((Date.now() - started.getTime()) / 60000) || 1) },
      exercises,
      isFirstSession: history.filter((row) => row.id !== sessionId).length === 0,
      summary: {
        totalSets: exercises.reduce((s, e) => s + e.sets.length, 0),
        totalVolume: exercises.reduce((s, e) => s + e.volume, 0),
        exerciseCount: exercises.length,
        comparableCount: comparable,
        improvedCount: exercises.filter((e) => e.progress === 'improved').length
      }
    }
  };
}

function useCountUp(target, run) {
  const [value, setValue] = useState(run ? 0 : target);
  useEffect(() => {
    if (!run) { setValue(target); return undefined; }
    let frame;
    const start = performance.now();
    const tick = (now) => {
      const k = Math.min(1, (now - start) / 800);
      setValue(k >= 1 ? target : Math.round(target * (1 - (1 - k) ** 3)));
      if (k < 1) frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [target, run]);
  return value;
}

// Pháo giấy hình đồ tập: bánh tạ, tạ đơn, dải giấy. Tự dừng sau 2.3 giây.
function party(canvas, count) {
  const box = canvas.getBoundingClientRect();
  const q = Math.min(2, window.devicePixelRatio || 1);
  const g = canvas.getContext('2d');
  canvas.width = box.width * q;
  canvas.height = box.height * q;
  const colors = ['#f05a28', '#10b981', '#fbbf24', '#ffffff', '#38bdf8'];
  const pieces = Array.from({ length: count }, (_, i) => ({ x: box.width / 2, y: 96, vx: (Math.random() - 0.5) * 620, vy: -Math.random() * 430 - 90, r: 4 + Math.random() * 5, a: Math.random() * 6, s: (Math.random() - 0.5) * 11, c: colors[i % 5], t: i % 3 }));
  const t0 = performance.now();
  let last = t0;
  let frame;
  const step = (now) => {
    const dt = Math.max(0, Math.min(0.033, (now - last) / 1000));
    const k = (now - t0) / 2300;
    last = now;
    g.setTransform(q, 0, 0, q, 0, 0);
    g.clearRect(0, 0, box.width, box.height);
    if (k >= 1) { canvas.width = 0; return; }
    for (const o of pieces) {
      o.vy += 760 * dt; o.vx *= 0.985; o.x += o.vx * dt; o.y += o.vy * dt; o.a += o.s * dt;
      g.save();
      g.globalAlpha = Math.max(0, Math.min(1, (1 - k) * 3));
      g.translate(o.x, o.y);
      g.rotate(o.a);
      g.fillStyle = o.c;
      g.strokeStyle = o.c;
      if (o.t === 0) { g.lineWidth = o.r * 0.75; g.beginPath(); g.arc(0, 0, o.r, 0, 7); g.stroke(); }
      else if (o.t === 1) { g.fillRect(-o.r * 1.5, -1.5, o.r * 3, 3); g.fillRect(-o.r * 1.5, -o.r * 0.8, 3, o.r * 1.6); g.fillRect(o.r * 1.5 - 3, -o.r * 0.8, 3, o.r * 1.6); }
      else g.fillRect(-o.r, -o.r * 0.45, o.r * 2, o.r * 0.9);
      g.restore();
    }
    frame = requestAnimationFrame(step);
  };
  frame = requestAnimationFrame(step);
  return () => cancelAnimationFrame(frame);
}

export default function Finish({ summary, settings, onClose, replay = false, offline = false }) {
  const t = useLang();
  const { detail, sessionName } = summary;
  const { exercises = [], session = {}, summary: s = {} } = detail;
  const run = !replay && !reducedMotion();
  const canvasRef = useRef(null);
  const [sharing, setSharing] = useState(false);
  const records = exercises.filter((e) => e.isPr);
  const record = records[0];
  const improved = exercises.filter((e) => e.progress === 'improved').length;
  const comparable = exercises.filter((e) => e.progress !== 'first').length;
  const title = replay ? sessionName
    : record ? t('u_fin_pr')
      : detail.isFirstSession ? t('u_fin_first')
        : improved ? t('u_fin_stronger') : t('u_fin_keep');
  const sub = replay ? formatDate(session.completed_at || session.started_at, settings)
    : record ? `${record.name} · ${fmt(record.maxWeight)} kg`
      : comparable ? t('u_fin_up_of', improved, comparable) : sessionName;
  const volume = Math.round(Number(s.totalVolume || 0));
  const minutes = useCountUp(Number(session.duration_minutes || 0), run);
  const sets = useCountUp(Number(s.totalSets || 0), run);
  const kg = useCountUp(volume, run);
  const count = useCountUp(exercises.length, run);
  const rest = exercises.filter((e) => e !== record);

  useEffect(() => {
    document.body.classList.add('finish-open');
    let stop;
    if (run && canvasRef.current) {
      stop = party(canvasRef.current, record || detail.isFirstSession || improved ? 90 : 40);
      if (settings?.vibrate_rest_done) { try { navigator.vibrate?.([40, 60, 90]); } catch {} }
    }
    return () => { document.body.classList.remove('finish-open'); stop?.(); };
  }, []);

  const delta = (e) => {
    if (e.progress === 'first') return '';
    const diff = Number(e.maxWeight || 0) - Number(e.previousMaxWeight || 0);
    if (Math.abs(diff) >= 0.05) return `${diff > 0 ? '+' : ''}${fmt(diff)} kg`;
    return t(`progress_${e.progress || 'same'}`);
  };

  return createPortal(
    <div className="finish" data-testid="finish">
      <div className="finish-scroll">
        <header className="finish-head">
          <svg className={`finish-check ${run ? 'run' : ''}`} viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="12" /><path d="M6.5 12.5l3.7 3.7 7.3-8" /></svg>
          <h1>{title}</h1>
          <p>{sub}</p>
          {offline && <p className="finish-offline">{t('u_fin_offline')}</p>}
        </header>
        <div className="finish-stats">
          <div><b>{minutes}</b><small>{t('u_minutes_short')}</small></div>
          <div><b>{sets}</b><small>{t('u_sets')}</small></div>
          <div><b>{kg.toLocaleString()}</b><small>{t('u_kg_lifted')}</small></div>
          <div><b>{count}</b><small>{t('u_exercises_word')}</small></div>
        </div>
        {record && (
          <div className={`finish-pr ${run ? 'run' : ''}`}>
            <ExerciseImage exercise={record} animate />
            <span>
              <small>{t('u_fin_pr_label')}</small>
              <b>{record.name}</b>
              <small>{record.previousMaxWeight ? `${fmt(record.previousMaxWeight)} → ` : ''}{fmt(record.maxWeight)} kg · {t('u_fin_heaviest')}</small>
              {records.length > 1 && <small>{t('u_fin_pr_count', records.length - 1)}</small>}
            </span>
          </div>
        )}
        <div className="ustrip finish-strip">
          {rest.map((e) => (
            <div key={e.id} className="utile">
              <ExerciseImage exercise={e} showName />
              <span>{e.name}<small className={e.progress === 'improved' ? 'up' : e.progress === 'declined' ? 'down' : ''}>{delta(e)}</small></span>
            </div>
          ))}
        </div>
      </div>
      <footer className="finish-foot">
        <button type="button" className="ghost-btn" onClick={() => setSharing(true)}>{t('u_fin_share')}</button>
        <button type="button" className="primary" onClick={onClose}>{t('u_fin_done')}</button>
      </footer>
      {run && <canvas ref={canvasRef} className="finish-confetti" aria-hidden="true" />}
      {sharing && <ShareSheet summary={summary} settings={settings} record={record} onClose={() => setSharing(false)} />}
    </div>,
    document.body
  );
}

const loadImage = (src) => new Promise((resolve) => {
  if (!src) return resolve(null);
  const img = new Image();
  img.crossOrigin = 'anonymous';
  img.onload = () => resolve(img);
  img.onerror = () => resolve(null);
  img.src = src;
});

function wrapText(g, text, x, y, width, lineHeight, maxLines = 2) {
  const words = String(text).split(/\s+/);
  const lines = [''];
  for (const word of words) {
    const next = `${lines[lines.length - 1]} ${word}`.trim();
    if (g.measureText(next).width > width && lines[lines.length - 1]) lines.push(word);
    else lines[lines.length - 1] = next;
  }
  if (lines.length > maxLines) { lines.length = maxLines; lines[maxLines - 1] += '…'; }
  lines.forEach((line, i) => g.fillText(line, x, y + i * lineHeight));
  return lines.length * lineHeight;
}

// Ảnh chia sẻ kích thước cố định: 1080×1350 hoặc 1080×1920. Không ghi cân nặng cơ thể.
async function drawShare({ summary, settings, record, story, t }) {
  const { detail, sessionName } = summary;
  const W = 1080;
  const H = story ? 1920 : 1350;
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const g = canvas.getContext('2d');
  g.fillStyle = '#12252b';
  g.fillRect(0, 0, W, H);
  const top = story ? 190 : 80;
  const font = (size, weight = 700) => { g.font = `${weight} ${size}px Inter, system-ui, sans-serif`; };
  g.textBaseline = 'top';
  g.fillStyle = '#6ee7b7';
  font(34);
  g.fillText(formatDate(detail.session.completed_at || detail.session.started_at, settings), 80, top);
  g.fillStyle = '#fff';
  font(72, 900);
  const titleHeight = wrapText(g, sessionName, 80, top + 54, W - 160, 84);
  const heaviest = record || [...detail.exercises].sort((a, b) => Number(b.maxWeight || 0) - Number(a.maxWeight || 0))[0];
  const boxTop = top + 54 + titleHeight + 40;
  const size = story ? 760 : 620;
  const boxH = size + 40;
  g.fillStyle = '#fff';
  g.beginPath();
  g.roundRect ? g.roundRect(80, boxTop, W - 160, boxH, 36) : g.rect(80, boxTop, W - 160, boxH);
  g.fill();
  const image = await loadImage(heaviest?.imageUrl || heaviest?.gifUrl);
  if (image) g.drawImage(image, (W - size) / 2, boxTop + 20, size, size);
  let y = boxTop + boxH + 36;
  if (heaviest) {
    g.fillStyle = record ? '#facc15' : '#a7f3d0';
    font(32);
    g.fillText(record ? `★ ${t('u_fin_pr_label')}` : t('u_fin_heaviest'), 80, y);
    g.fillStyle = '#fff';
    font(44, 800);
    y += 44 + wrapText(g, `${heaviest.name}${heaviest.maxWeight ? ` · ${fmt(heaviest.maxWeight)} kg` : ''}`, 80, y + 44, W - 160, 54) + 30;
  }
  const stats = [
    [detail.session.duration_minutes, t('u_minutes_short')],
    [detail.summary.totalSets, t('u_sets')],
    [Math.round(detail.summary.totalVolume || 0).toLocaleString(), t('u_kg_lifted')]
  ];
  const statY = Math.max(y, H - (story ? 340 : 200));
  stats.forEach(([value, label], i) => {
    const x = 80 + i * 320;
    g.fillStyle = '#fff';
    font(70, 900);
    g.fillText(String(value), x, statY);
    g.fillStyle = '#a7f3d0';
    font(30, 600);
    g.fillText(label, x, statY + 82);
  });
  g.fillStyle = '#ffffff80';
  font(26, 600);
  g.fillText('Gym Note', W - 220, H - 54);
  return canvas;
}

function ShareSheet({ summary, settings, record, onClose }) {
  const t = useLang();
  const [story, setStory] = useState(false);
  const [image, setImage] = useState(null);
  useEffect(() => {
    let cancelled = false;
    setImage(null);
    drawShare({ summary, settings, record, story, t }).then((canvas) => {
      canvas.toBlob((blob) => { if (!cancelled && blob) setImage({ blob, url: canvas.toDataURL('image/png') }); }, 'image/png');
    });
    return () => { cancelled = true; };
  }, [story]);
  const file = useMemo(() => (image ? new File([image.blob], 'gym-note.png', { type: 'image/png' }) : null), [image]);
  const canShare = Boolean(file && navigator.canShare?.({ files: [file] }));
  const download = () => {
    const a = document.createElement('a');
    a.href = image.url;
    a.download = `gym-note-${new Date().toISOString().slice(0, 10)}.png`;
    a.click();
  };
  return (
    <Sheet title={t('u_share_preview')} onClose={onClose}
      footer={<button type="button" className="primary w-full" disabled={!image} onClick={() => (canShare ? navigator.share({ files: [file] }).catch(() => {}) : download())}>{canShare ? t('u_share_now') : t('u_download')}</button>}>
      <div className="seg mb-3">
        <button type="button" aria-pressed={!story} onClick={() => setStory(false)}>{t('u_share_feed')}</button>
        <button type="button" aria-pressed={story} onClick={() => setStory(true)}>{t('u_share_story')}</button>
      </div>
      {image ? <img src={image.url} alt={t('u_share_preview')} className="share-preview" /> : <p>{t('loading')}</p>}
    </Sheet>
  );
}
