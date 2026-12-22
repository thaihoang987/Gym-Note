// Sao lưu tự động cả cơ sở dữ liệu: mỗi đêm một bản, giữ 7 bản ngày + 4 bản tuần
import fs from 'node:fs';
import path from 'node:path';

const AUTO = /^auto-(\d{4}-\d{2}-\d{2})\.sqlite$/;

export function createBackups({ db, dataDir, log = () => {} }) {
  const dir = path.join(dataDir, 'backups');
  fs.mkdirSync(dir, { recursive: true });

  const autoFiles = () => fs.readdirSync(dir).filter((name) => AUTO.test(name)).sort().reverse();

  const weekKey = (name) => {
    const date = new Date(`${name.match(AUTO)[1]}T00:00:00Z`);
    date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7));
    return date.toISOString().slice(0, 10);
  };

  function prune() {
    const files = autoFiles();
    const keep = new Set(files.slice(0, 7));
    const weeks = new Set();
    for (const name of files.slice(7)) {
      const week = weekKey(name);
      if (weeks.size < 4 && !weeks.has(week)) { weeks.add(week); keep.add(name); }
    }
    for (const name of files) if (!keep.has(name)) fs.rmSync(path.join(dir, name), { force: true });
    // Bản chụp trước khi khôi phục chỉ giữ 5 bản gần nhất
    fs.readdirSync(dir).filter((name) => name.startsWith('pre-restore-')).sort().reverse().slice(5)
      .forEach((name) => fs.rmSync(path.join(dir, name), { force: true }));
  }

  async function write(name) {
    const target = path.join(dir, name);
    const temp = `${target}.tmp`;
    await db.backup(temp);
    fs.renameSync(temp, target);
    return target;
  }

  // Chụp ngay (đồng bộ) trước thao tác ghi đè dữ liệu
  function snapshot(label) {
    const target = path.join(dir, `${label}-${new Date().toISOString().replace(/[:.]/g, '-')}.sqlite`);
    db.prepare('VACUUM INTO ?').run(target);
    prune();
    return target;
  }

  async function nightly() {
    const name = `auto-${new Date().toISOString().slice(0, 10)}.sqlite`;
    if (fs.existsSync(path.join(dir, name))) return;
    // Không ghi đè lịch sử tốt bằng một kho trống
    const count = db.prepare('SELECT (SELECT COUNT(*) FROM workout_sessions) + (SELECT COUNT(*) FROM body_weight_logs) AS n').get().n;
    if (!count && autoFiles().length) return;
    await write(name);
    prune();
    log('info', `Backup written: ${name}`);
  }

  function status() {
    const files = autoFiles();
    const latest = files[0] ? fs.statSync(path.join(dir, files[0])) : null;
    return { count: files.length, lastAt: latest ? latest.mtime.toISOString() : null };
  }

  function start() {
    const run = () => nightly().catch((error) => log('error', `Backup failed: ${error.message}`));
    setTimeout(run, 5000).unref();
    setInterval(run, 60 * 60 * 1000).unref();
  }

  return { dir, start, status, snapshot, nightly };
}
