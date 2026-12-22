import React, { useEffect, useState } from 'react';
import { api, useLang, useAppDialog, avatarContent, formatDateTime, setAuthToken } from '../main.jsx';
import { Sheet, showToast, NavRow } from './common.jsx';
import { createT } from '../i18n.js';

const send = (path, method, body) => api(path, { method, offlineQueue: false, ...(body ? { body: JSON.stringify(body) } : {}) });

export default function Members({ userId, settings, onClose }) {
  const t = useLang();
  const dialog = useAppDialog();
  const [rows, setRows] = useState(null);
  const [selected, setSelected] = useState(null);
  const [link, setLink] = useState('');
  const [log, setLog] = useState(null);
  const load = () => api('/api/members').then((list) => setRows(Array.isArray(list) ? list : [])).catch((error) => { setRows([]); dialog.alert(error.message); });
  useEffect(() => { load(); }, []);
  const run = async (action) => {
    try { await action(); await load(); } catch (error) { dialog.alert(error.message); }
  };
  const showLink = (result) => setLink(`${location.origin}${result.path}`);
  const invite = async () => {
    const name = await dialog.prompt(t('settings_name'));
    if (!name?.trim()) return;
    const username = await dialog.prompt(t('settings_username'));
    if (!username?.trim()) return;
    run(async () => showLink(await send('/api/members/invite', 'POST', { name, username })));
  };
  const when = (value) => (value ? formatDateTime(value, settings) : '—');
  const member = rows?.find((row) => row.id === selected);

  return (
    <Sheet title={t('u_set_members')} onClose={onClose} full footer={<button type="button" className="primary w-full" onClick={invite}>{t('u_invite')}</button>}>
      {!rows && <p>{t('loading')}</p>}
      {rows?.map((row) => (
        <NavRow key={row.id} onClick={() => setSelected(row.id)}
          icon={<span className="set-avatar">{avatarContent(row.avatar)}</span>}
          title={row.name}
          sub={row.deleted_at ? t('u_in_trash') : row.disabled ? t('u_suspended') : row.pending ? t('u_pending') : `${t('u_last_login')} ${when(row.last_login_at)} · ${t('u_last_workout')} ${when(row.last_workout_at)}`} />
      ))}
      <button type="button" className="ulink mt-2" onClick={() => api('/api/members/audit').then(setLog).catch((error) => dialog.alert(error.message))}>{t('u_audit')}</button>

      {member && (
        <Sheet title={member.name} onClose={() => setSelected(null)}>
          <p className="text-sm text-slate-600 mb-2">@{member.username} · {member.role === 'ADMIN' ? t('u_role_admin') : t('u_role_member')} · {t('u_devices', member.devices)}</p>
          {member.deleted_at ? (
            <button type="button" className="primary w-full" onClick={() => run(async () => { await send(`/api/members/${member.id}/restore`, 'POST'); showToast(t('u_saved')); })}>{t('u_restore_member')}</button>
          ) : (
            <div className="grid gap-2">
              <button type="button" className="ghost-btn" onClick={() => run(async () => showLink(await send(`/api/members/${member.id}/reset`, 'POST')))}>{t('u_reset_password')}</button>
              <button type="button" className="ghost-btn" onClick={() => run(async () => { await send(`/api/members/${member.id}/signout`, 'POST'); if (member.id === userId) { setAuthToken('', true); location.reload(); } else showToast(t('u_saved')); })}>{t('u_signout_devices')}</button>
              <button type="button" className="ghost-btn" onClick={() => run(async () => { await send(`/api/members/${member.id}`, 'PATCH', { role: member.role === 'ADMIN' ? 'MEMBER' : 'ADMIN' }); showToast(t('u_saved')); })}>{member.role === 'ADMIN' ? t('u_make_member') : t('u_make_admin')}</button>
              <button type="button" className="ghost-btn" onClick={() => run(async () => { await send(`/api/members/${member.id}/backup`, 'POST'); showToast(t('u_member_backed_up')); })}>{t('u_member_backup')}</button>
              <button type="button" className="ghost-btn" onClick={async () => { if (await dialog.confirm(t('u_member_restore_confirm', member.name))) run(async () => { await send(`/api/members/${member.id}/restore-backup`, 'POST'); showToast(t('u_saved')); }); }}>{t('u_member_restore')}</button>
              {member.id !== userId && (
                <>
                  <button type="button" className="ghost-btn" onClick={() => run(async () => { await send(`/api/members/${member.id}`, 'PATCH', { disabled: !member.disabled }); showToast(t('u_saved')); })}>{member.disabled ? t('u_unsuspend') : t('u_suspend')}</button>
                  <button type="button" className="udanger" onClick={async () => {
                    const typed = await dialog.prompt(t('u_delete_member_confirm', member.name));
                    if (typed === null || typed === undefined) return;
                    run(async () => { await send(`/api/members/${member.id}`, 'DELETE', { confirmName: typed }); setSelected(null); });
                  }}>{t('u_delete_member')}</button>
                </>
              )}
            </div>
          )}
        </Sheet>
      )}

      {link && (
        <Sheet title={t('u_invite_link')} onClose={() => setLink('')}
          footer={<button type="button" className="primary w-full" onClick={() => (navigator.share ? navigator.share({ url: link }).catch(() => {}) : navigator.clipboard?.writeText(link).then(() => showToast(t('u_copied'))))}>{navigator.share ? t('u_share_now') : t('u_copy')}</button>}>
          <p className="text-sm text-slate-600 mb-2">{t('u_invite_hint')}</p>
          <input className="input" readOnly value={link} onFocus={(e) => e.target.select()} />
        </Sheet>
      )}

      {log && (
        <Sheet title={t('u_audit')} onClose={() => setLog(null)} full>
          {log.length === 0 && <p className="text-sm">—</p>}
          {log.map((row) => (
            <div key={row.id} className="weight-row">
              <span>{when(row.at)}<br /><small>{row.actor || '—'} → {row.target || row.detail}</small></span>
              <b>{row.action}</b>
            </div>
          ))}
        </Sheet>
      )}
    </Sheet>
  );
}

// Trang người được mời tự đặt mật khẩu (mở bằng liên kết ?invite=...)
export function InvitePage({ token, onLogin }) {
  const fallback = useLang();
  const [invite, setInvite] = useState(null);
  // Trang mời dùng ngôn ngữ của tài khoản được mời
  const t = invite?.locale ? createT(invite.locale) : fallback;
  const [password, setPassword] = useState('');
  const [again, setAgain] = useState('');
  const [error, setError] = useState('');
  useEffect(() => { api(`/api/invite/${encodeURIComponent(token)}`).then(setInvite).catch((err) => setError(err.message)); }, [token]);
  const submit = async (event) => {
    event.preventDefault();
    if (password.length < 6) return setError(t('u_password_short'));
    if (password !== again) return setError(t('settings_password_mismatch'));
    try {
      const result = await send(`/api/invite/${encodeURIComponent(token)}`, 'POST', { password });
      onLogin(result);
    } catch (err) { setError(err.message); }
  };
  return (
    <div className="min-h-screen bg-app px-5 py-10 text-slate-950">
      <form onSubmit={submit} className="mx-auto max-w-sm rounded-lg border border-slate-200 bg-white p-5 shadow-soft">
        <h1 className="text-2xl font-bold">Gym Note</h1>
        {invite && (
          <>
            <p className="mt-1 mb-3">{t('u_invite_welcome', invite.name)} <b>@{invite.username}</b></p>
            <label className="label">{t('login_password')}</label>
            <input className="input" type="password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} />
            <label className="label mt-3">{t('settings_password_again')}</label>
            <input className="input" type="password" autoComplete="new-password" value={again} onChange={(e) => setAgain(e.target.value)} />
            <button className="primary mt-4">{t('u_invite_accept')}</button>
          </>
        )}
        {error && <p className="mt-3 text-sm font-bold text-red-700">{error}</p>}
        <a className="ulink mt-2 inline-block" href="/">{t('login_btn')}</a>
      </form>
    </div>
  );
}
