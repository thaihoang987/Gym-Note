// Nhắc tập, nhắc cân qua Web Push. Trình duyệt chỉ cho đăng ký khi mở bằng HTTPS.
import fs from 'node:fs';
import path from 'node:path';
import webpush from 'web-push';

const TEXT = {
  vi: {
    workout: ['Đến giờ tập', 'Hôm nay là ngày tập. Vào làm một buổi nhé.'],
    missed: ['Hôm nay chưa tập', 'Vẫn còn kịp một buổi ngắn.'],
    weigh: ['Nhắc cân', 'Cân rồi ghi lại để theo dõi.'],
    unfinished: ['Buổi tập chưa kết thúc', 'Mở lại để hoàn thành hoặc kết thúc buổi.'],
    test: ['Gym Note', 'Thông báo thử đã tới.']
  },
  en: {
    workout: ['Time to train', 'Today is a training day.'],
    missed: ['No workout yet today', 'There is still time for a short one.'],
    weigh: ['Weigh-in', 'Step on the scale and log it.'],
    unfinished: ['Workout still open', 'Open it to finish or end the session.'],
    test: ['Gym Note', 'Test notification received.']
  }
};
const textFor = (locale, kind) => (String(locale || '').startsWith('vi') ? TEXT.vi : TEXT.en)[kind];

export function localParts(timezone, at = new Date()) {
  let parts;
  try {
    parts = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(at);
  } catch {
    return localParts('UTC', at);
  }
  const get = (type) => parts.find((p) => p.type === type).value;
  const day = `${get('year')}-${get('month')}-${get('day')}`;
  return { day, minutes: Number(get('hour')) * 60 + Number(get('minute')), weekday: new Date(`${day}T00:00:00Z`).getUTCDay() };
}

const toMinutes = (value) => {
  const [h, m] = String(value || '').split(':').map(Number);
  return Number.isFinite(h) && Number.isFinite(m) ? h * 60 + m : null;
};
export const trainingDays = (settings) => String(settings?.notify_days ?? '1,2,3,4,5').split(',').filter((x) => x !== '').map(Number);

// Những lời nhắc sẽ gửi trong một ngày, theo cài đặt
export function plannedFor(settings, weekday) {
  const list = [];
  const training = trainingDays(settings).includes(weekday);
  if (training && settings.notify_workout) list.push({ kind: 'workout', time: settings.notify_workout_time || '18:30' });
  if (training && settings.notify_missed_workout) list.push({ kind: 'missed', time: settings.notify_missed_workout_time || '21:00' });
  const weigh = settings.notify_weigh_frequency;
  if (weigh === 'daily' || (weigh === 'weekly' && weekday === 1)) list.push({ kind: 'weigh', time: settings.notify_weigh_time || '07:00' });
  return list.sort((a, b) => a.time.localeCompare(b.time));
}

export function createReminders({ db, dataDir, log = () => {} }) {
  const file = path.join(dataDir, 'vapid.json');
  let keys;
  try {
    keys = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    keys = webpush.generateVAPIDKeys();
    fs.writeFileSync(file, JSON.stringify(keys), { mode: 0o600 });
  }
  const subject = process.env.VAPID_SUBJECT || 'mailto:gym-note@localhost.invalid';
  webpush.setVapidDetails(subject, keys.publicKey, keys.privateKey);

  async function send(userId, payload) {
    const subs = db.prepare('SELECT * FROM push_subscriptions WHERE user_id = ?').all(userId);
    let sent = 0;
    for (const sub of subs) {
      try {
        await webpush.sendNotification({ endpoint: sub.endpoint, keys: JSON.parse(sub.keys_json) }, JSON.stringify(payload), { TTL: 3600, timeout: 10000 });
        sent += 1;
      } catch (error) {
        if (error.statusCode === 404 || error.statusCode === 410) db.prepare('DELETE FROM push_subscriptions WHERE id = ?').run(sub.id);
        else log('error', `Push failed: ${error.message}`);
      }
    }
    return sent;
  }

  // Ghi nhận trước khi gửi để mỗi lời nhắc chỉ đi một lần
  const claim = (userId, kind, key) => db.prepare('INSERT OR IGNORE INTO push_sent (user_id, kind, day) VALUES (?, ?, ?)').run(userId, kind, key).changes > 0;

  async function tick(now = new Date()) {
    const users = db.prepare(`
      SELECT us.*, u.id AS uid FROM user_settings us JOIN users u ON u.id = us.user_id
      WHERE u.disabled = 0 AND u.deleted_at IS NULL AND EXISTS (SELECT 1 FROM push_subscriptions p WHERE p.user_id = u.id)
    `).all();
    for (const settings of users) {
      const userId = settings.uid;
      const { day, minutes, weekday } = localParts(settings.timezone, now);
      const recent = db.prepare("SELECT completed_at FROM workout_sessions WHERE user_id = ? AND status = 'COMPLETED' ORDER BY completed_at DESC LIMIT 5").all(userId);
      const trained = recent.some((row) => row.completed_at && localParts(settings.timezone, new Date(`${row.completed_at.replace(' ', 'T')}Z`)).day === day);
      const weighedRow = db.prepare('SELECT logged_at FROM body_weight_logs WHERE user_id = ? ORDER BY logged_at DESC LIMIT 1').get(userId);
      const weighed = weighedRow && localParts(settings.timezone, new Date(`${String(weighedRow.logged_at).replace(' ', 'T').replace(/Z$/, '')}Z`)).day === day;
      for (const item of plannedFor(settings, weekday)) {
        const at = toMinutes(item.time);
        if (at === null || minutes < at || minutes > at + 60) continue;
        if ((item.kind !== 'weigh' && trained) || (item.kind === 'weigh' && weighed)) continue;
        if (!claim(userId, item.kind, day)) continue;
        const [title, body] = textFor(settings.locale, item.kind);
        await send(userId, { title, body, url: '/' });
      }
      if (settings.notify_recovery) {
        const limit = Number(settings.notify_unfinished_after_minutes || 180);
        const open = db.prepare("SELECT id FROM workout_sessions WHERE user_id = ? AND status = 'ACTIVE' AND (julianday('now') - julianday(started_at)) * 1440 >= ?").get(userId, limit);
        if (open && claim(userId, 'unfinished', String(open.id))) {
          const [title, body] = textFor(settings.locale, 'unfinished');
          await send(userId, { title, body, url: '/' });
        }
      }
    }
  }

  function preview(settings, now = new Date()) {
    const today = localParts(settings.timezone, now);
    const days = [];
    for (let i = 0; i < 7; i += 1) {
      const date = new Date(`${today.day}T12:00:00Z`);
      date.setUTCDate(date.getUTCDate() + i);
      days.push({
        day: date.toISOString().slice(0, 10),
        items: plannedFor(settings, date.getUTCDay()).filter((item) => i > 0 || toMinutes(item.time) > today.minutes)
      });
    }
    return days;
  }

  function start() {
    setInterval(() => tick().catch((error) => log('error', `Reminder tick failed: ${error.message}`)), 60 * 1000).unref();
  }

  return {
    publicKey: keys.publicKey,
    start,
    tick,
    preview,
    test: (userId, locale) => { const [title, body] = textFor(locale, 'test'); return send(userId, { title, body, url: '/' }); }
  };
}
