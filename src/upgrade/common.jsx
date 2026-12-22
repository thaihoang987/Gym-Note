import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronRight, Dumbbell, X } from 'lucide-react';
import { useLang } from '../main.jsx';

export const reducedMotion = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;

// Ảnh bài tập dùng chung: ảnh tĩnh hiện trước, ảnh động tải xong mới hiện dần lên trên.
// animate = tự chạy sau khi đứng yên trong màn hình 0.18 giây, dừng khi cuộn đi.
export function ExerciseImage({ exercise, animate = false, forcePlay = false, className = '', showName = false }) {
  const ref = useRef(null);
  const [playing, setPlaying] = useState(false);
  const [gifReady, setGifReady] = useState(false);
  const [failed, setFailed] = useState(false);
  const still = exercise?.displayMedia === 'icon' ? '' : (exercise?.imageUrl || exercise?.gifUrl || '');
  const gif = exercise?.displayMedia === 'image' || exercise?.displayMedia === 'icon' ? '' : (exercise?.gifUrl || '');

  useEffect(() => { setFailed(false); setGifReady(false); }, [still, gif]);
  useEffect(() => {
    if (!gif || !animate || reducedMotion() || !ref.current || typeof IntersectionObserver !== 'function') return undefined;
    let timer;
    const observer = new IntersectionObserver(([entry]) => {
      clearTimeout(timer);
      if (entry.isIntersecting) timer = setTimeout(() => setPlaying(true), 180);
      else { setPlaying(false); setGifReady(false); }
    }, { threshold: 0.6 });
    observer.observe(ref.current);
    return () => { clearTimeout(timer); observer.disconnect(); setPlaying(false); };
  }, [gif, animate]);

  const showGif = Boolean(gif) && (forcePlay || playing);
  return (
    <span ref={ref} className={`ex-img ${className}`}>
      {(!still || failed) ? (
        <span className="ex-img-fallback">
          {exercise?.customIcon ? <b>{exercise.customIcon}</b> : <Dumbbell />}
          {showName && <small>{exercise?.name}</small>}
        </span>
      ) : (
        <img src={still} alt={exercise?.name || ''} loading="lazy" decoding="async" onError={() => setFailed(true)} />
      )}
      {showGif && !failed && <img className={`ex-img-gif ${gifReady ? 'ready' : ''}`} src={gif} alt="" onLoad={() => setGifReady(true)} />}
    </span>
  );
}

// Bảng kéo lên từ dưới. Đóng bằng nút ×, chạm ra ngoài, Escape hoặc nút quay lại của điện thoại.
const sheetStack = [];
export function Sheet({ title, onClose, children, footer, full = false }) {
  const t = useLang();
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    const id = Symbol('sheet');
    sheetStack.push(id);
    window.history.pushState({ gymSheet: sheetStack.length }, '');
    const onPop = () => { if (sheetStack[sheetStack.length - 1] === id) { sheetStack.pop(); closeRef.current(); } };
    const onKey = (e) => { if (e.key === 'Escape' && sheetStack[sheetStack.length - 1] === id) closeRef.current(); };
    // setTimeout: sheet bên dưới không được nhận popstate do sheet vừa đóng tạo ra
    const timer = setTimeout(() => window.addEventListener('popstate', onPop), 0);
    window.addEventListener('keydown', onKey);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('popstate', onPop);
      window.removeEventListener('keydown', onKey);
      const at = sheetStack.indexOf(id);
      if (at >= 0) sheetStack.splice(at, 1);
    };
  }, []);
  return createPortal(
    <div className="usheet-back" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className={`usheet ${full ? 'full' : ''}`} role="dialog" aria-modal="true" aria-label={typeof title === 'string' ? title : undefined}>
        <div className="usheet-head">
          <h3>{title}</h3>
          <button type="button" className="usheet-x" aria-label={t('u_close')} onClick={onClose}><X size={20} /></button>
        </div>
        <div className="usheet-body">{children}</div>
        {footer && <div className="usheet-foot">{footer}</div>}
      </div>
    </div>,
    document.body
  );
}

// Thông báo ngắn ở đáy màn hình, có thể kèm Hoàn tác
export function showToast(message, onUndo, ms = 6000) {
  window.dispatchEvent(new CustomEvent('gym-toast', { detail: { message, onUndo, ms, id: Date.now() + Math.random() } }));
}
export function ToastHost() {
  const t = useLang();
  const [toast, setToast] = useState(null);
  useEffect(() => {
    const onToast = (event) => setToast(event.detail);
    window.addEventListener('gym-toast', onToast);
    return () => window.removeEventListener('gym-toast', onToast);
  }, []);
  useEffect(() => {
    if (!toast) return undefined;
    const timer = setTimeout(() => setToast(null), toast.ms);
    return () => clearTimeout(timer);
  }, [toast]);
  if (!toast) return null;
  return createPortal(
    <div className="utoast" role="status">
      <span>{toast.message}</span>
      {toast.onUndo && <button type="button" onClick={() => { toast.onUndo(); setToast(null); }}>{t('u_undo')}</button>}
    </div>,
    document.body
  );
}

export function NavRow({ icon, title, sub, onClick, right }) {
  return (
    <button type="button" className="unav-row" onClick={onClick}>
      {icon && <span className="unav-icon">{icon}</span>}
      <span className="min-w-0 flex-1"><strong>{title}</strong>{sub && <small>{sub}</small>}</span>
      {right}
      <ChevronRight size={18} className="shrink-0 text-slate-400" />
    </button>
  );
}
