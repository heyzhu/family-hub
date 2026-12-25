/**
 * v5.3.0（M1/P0-2 + P0-6）回归：
 *   落盘备份 / 校验 / 硬链接 / tar 流式下载 / 按 id 恢复 / tar 归档恢复 /
 *   保留策略（7 日 + 4 周 + 6 月）/ 每日调度 checkDue / 损坏快照拒绝恢复。
 *
 * 运行：node --test tests/backup-run.test.mjs
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'fh-backup-run-'));
process.env.DB_PATH = path.join(TMP, 'data', 'family.db');
process.env.UPLOAD_DIR = path.join(TMP, 'data', 'uploads');
process.env.BACKUP_DIR = path.join(TMP, 'data', 'backups');
process.env.BACKUP_AUTO = '0';
process.env.TRUST_PROXY = '0';

const { db } = require(path.join(ROOT, 'src', 'db.js'));
const backup = require(path.join(ROOT, 'src', 'backup.js'));

const NOW = '2026-12-25T01:02:03.000Z';
const UP = process.env.UPLOAD_DIR;

function seed() {
  db.run(
    'INSERT INTO users (id, username, display_name, password_hash, is_admin, created_at) VALUES (?,?,?,?,?,?)',
    [1, 'alice', '妈妈', 'scrypt$fake', 1, NOW]);
  db.run(
    'INSERT INTO todos (id, user_id, owner_name, title, todo_date, repeat_rule, remind_advance_unit, created_at, updated_at) '
    + 'VALUES (?,?,?,?,?,?,?,?,?)',
    [1, 1, '妈妈', '每天吃维生素', '2026-12-25', 'daily', 'minute', NOW, NOW]);
  db.run(
    'INSERT INTO posts (id, user_id, owner_name, content, video_covers, created_at, updated_at) VALUES (?,?,?,?,?,?,?)',
    [1, 1, '妈妈', '一条动态', '{"\\/api\\/media\\/v.mp4":"\\/api\\/media\\/v.cover.jpg"}', NOW, NOW]);
  fs.writeFileSync(path.join(UP, 'photo.jpg'), Buffer.from('photo-bytes-1'));
  fs.writeFileSync(path.join(UP, 'v.cover.jpg'), Buffer.from('cover-bytes-2'));
}

function resetBackups() {
  backup.stop();
  try { db.run('DELETE FROM backup_runs', []); } catch { /* 忽略 */ }
  try { fs.rmSync(process.env.BACKUP_DIR, { recursive: true, force: true }); } catch { /* 忽略 */ }
}

async function waitIdle(timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!backup._isRunning()) return true;
    await new Promise((r) => setTimeout(r, 20));
  }
  return false;
}

after(() => {
  backup.stop();
  try { db.close(); } catch { /* 忽略 */ }
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* 忽略 */ }
});

test('落盘备份：目录结构、记录、硬链接、校验', async () => {
  seed();
  const rec = await backup.runBackup({ kind: 'manual', trigger: 'manual' });
  assert.equal(rec.status, 'ok');
  assert.equal(rec.kind, 'manual');
  assert.equal(rec.integrity, 'ok');
  assert.ok(rec.dbBytes > 0);
  assert.equal(rec.uploadsFiles, 2);
  assert.equal(rec.uploadsBytes, 'photo-bytes-1'.length + 'cover-bytes-2'.length);

  const dir = path.join(backup.DIR, rec.id);
  assert.ok(fs.existsSync(path.join(dir, 'family.db')));
  assert.ok(fs.existsSync(path.join(dir, 'meta.json')));
  assert.ok(fs.existsSync(path.join(dir, 'uploads', 'photo.jpg')));

  // 硬链接生效：快照文件与线上文件同 inode（不占第二份磁盘）
  const a = fs.statSync(path.join(UP, 'photo.jpg'));
  const b = fs.statSync(path.join(dir, 'uploads', 'photo.jpg'));
  assert.equal(a.ino, b.ino, 'uploads 快照应为硬链接');

  // status / list / verify
  const st = backup.status();
  assert.equal(st.last.id, rec.id);
  assert.equal(st.schedule.time, '03:30');
  assert.ok(backup.list().some((x) => x.id === rec.id));
  const v = backup.verify(rec.id);
  assert.equal(v.ok, true);
  assert.equal(v.detail, 'ok');
  backup.stop();
});

test('tar 流式下载：长度与流一致；按 id 恢复与归档恢复都能完整还原', async () => {
  resetBackups();
  // 重新播种（上一测试后数据仍在，但 resetBackups 只清备份记录/目录）
  const rec = await backup.runBackup({ kind: 'manual', trigger: 'manual' });
  const len = backup.tarContentLength(rec.id);
  const chunks = [];
  for await (const c of backup.tarStream(rec.id)) chunks.push(c);
  const tarBuf = Buffer.concat(chunks);
  assert.equal(tarBuf.length, len, 'tar Content-Length 必须与实际流字节数一致');
  assert.equal(tarBuf.length % 512, 0);

  const tarFile = path.join(TMP, 'dl.tar');
  fs.writeFileSync(tarFile, tarBuf);

  // 破坏当前数据：改 todo / 删动态 / 删上传文件
  db.run("UPDATE todos SET repeat_rule = '', title = '被改了' WHERE id = 1", []);
  db.run('DELETE FROM posts', []);
  fs.rmSync(path.join(UP, 'photo.jpg'), { force: true });
  fs.writeFileSync(path.join(UP, 'junk.bin'), 'junk');

  // ① 按服务器上的备份 id 恢复
  const out = backup.restoreFromId(rec.id);
  assert.equal(out.stats.todos, 1);
  assert.equal(out.stats.users, 1);
  assert.equal(db.get('SELECT title FROM todos WHERE id = 1').title, '每天吃维生素');
  assert.equal(db.get('SELECT repeat_rule FROM todos WHERE id = 1').repeat_rule, 'daily');
  assert.equal(db.get("SELECT content FROM posts WHERE id = 1").content, '一条动态');
  assert.equal(fs.readFileSync(path.join(UP, 'photo.jpg'), 'utf8'), 'photo-bytes-1');
  assert.equal(fs.existsSync(path.join(UP, 'junk.bin')), false, '恢复后 uploads 里不应残留旧垃圾文件');

  // ② 再破坏一遍，改用上传的 tar 归档恢复
  db.run('DELETE FROM todos', []);
  fs.rmSync(path.join(UP, 'photo.jpg'), { force: true });
  const out2 = await backup.restoreFromTarFile(tarFile);
  assert.equal(out2.stats.todos, 1);
  assert.equal(db.get('SELECT title FROM todos WHERE id = 1').title, '每天吃维生素');
  assert.equal(fs.readFileSync(path.join(UP, 'v.cover.jpg'), 'utf8'), 'cover-bytes-2');
  assert.equal(fs.existsSync(path.join(UP, 'junk.bin')), false);
  // 临时解包目录清理干净
  const leftovers = fs.readdirSync(backup.DIR).filter((f) => f.startsWith('.restore-'));
  assert.deepEqual(leftovers, []);
});

test('损坏快照：verify 判失败；restoreFromId 拒绝恢复', async () => {
  resetBackups();
  const rec = await backup.runBackup({ kind: 'manual', trigger: 'manual' });
  // 把快照覆盖成随机字节
  fs.writeFileSync(path.join(backup.DIR, rec.id, 'family.db'), Buffer.from('not a sqlite database'));
  const v = backup.verify(rec.id);
  assert.equal(v.ok, false);
  assert.throws(() => backup.restoreFromId(rec.id), (err) => err && err.status === 400);
  // 数据还在（没有被坏快照清空）
  assert.equal(db.get('SELECT COUNT(*) AS n FROM users').n, 1);
});

test('保留策略：7 日内全留、8–28 天按周、29–183 天按月、超龄删除', () => {
  resetBackups();
  const now = Date.UTC(2026, 11, 25, 0, 0, 0); // 2026-12-25T00:00:00Z
  const DAY = 86400000;
  const mk = (id, daysAgo, status = 'ok') => {
    const at = new Date(now - daysAgo * DAY).toISOString();
    db.run(
      'INSERT INTO backup_runs (id, kind, status, started_at, finished_at, dir, integrity) VALUES (?,?,?,?,?,?,?)',
      [id, 'auto', status, at, at, status === 'ok' ? id : '', status === 'ok' ? 'ok' : '']);
    if (status === 'ok') {
      fs.mkdirSync(path.join(backup.DIR, id), { recursive: true });
      fs.writeFileSync(path.join(backup.DIR, id, 'family.db'), 'x');
    }
  };
  // 7 天内：每天一份（0..6 天前）→ 全留
  for (let d = 0; d <= 6; d++) mk('bk-day-' + d, d);
  // 8..28 天：每天一份，但每周只留最新一份
  for (let d = 8; d <= 28; d++) mk('bk-w-' + d, d);
  // 29..183 天：每 15 天一份，每月只留最新一份
  for (let d = 30; d <= 170; d += 15) mk('bk-m-' + d, d);
  // 超过 183 天：删除
  mk('bk-old', 200);
  // 失败记录 → 删目录（不参与保留）
  mk('bk-fail-old', 1, 'failed');

  const removed = backup.prune(now);
  const left = new Set(db.all("SELECT id FROM backup_runs WHERE status = 'ok'", []).map((r) => r.id));

  // 7 天内全部保留
  for (let d = 0; d <= 6; d++) assert.ok(left.has('bk-day-' + d), `最近 ${d} 天的备份应保留`);
  // 超龄的删掉且目录清掉
  assert.equal(left.has('bk-old'), false);
  assert.equal(fs.existsSync(path.join(backup.DIR, 'bk-old')), false);
  // 8–28 天内：每个自然周（UTC 周一）只留最新的一份
  const weeks = new Map();
  for (let d = 8; d <= 28; d++) {
    const t = now - d * DAY;
    const dt = new Date(t);
    const day = (dt.getUTCDay() + 6) % 7;
    const wk = new Date(Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth(), dt.getUTCDate() - day)).toISOString().slice(0, 10);
    if (!weeks.has(wk)) weeks.set(wk, d); // 天数从小到大 = 时间从新到旧，第一个就是该周最新
  }
  const keptWeekly = [...left].filter((id) => /^bk-w-/.test(id)).map((id) => Number(id.replace('bk-w-', '')));
  assert.equal(keptWeekly.length, weeks.size, '每周恰好保留一份');
  for (const d of keptWeekly) assert.equal(weeks.get(weekKeyOf(now - d * DAY)), d);
  // 29–183 天：每月只留最新一份
  const keptMonthly = [...left].filter((id) => /^bk-m-/.test(id));
  const months = new Set(keptMonthly.map((id) => new Date(now - Number(id.replace('bk-m-', '')) * DAY).toISOString().slice(0, 7)));
  assert.equal(keptMonthly.length, months.size, '每月恰好保留一份');
  // 失败记录（90 天内）保留、无目录
  assert.ok(db.get("SELECT id FROM backup_runs WHERE id = 'bk-fail-old'"));
  assert.ok(removed.length > 0);

  function weekKeyOf(ms) {
    const dt = new Date(ms);
    const day = (dt.getUTCDay() + 6) % 7;
    return new Date(Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth(), dt.getUTCDate() - day)).toISOString().slice(0, 10);
  }
});

test('调度：过点且今天没备份 → checkDue 触发；今天已有成功备份 → 不再触发', async () => {
  resetBackups();
  // 把每日备份时间设为 00:00，保证「现在一定已过点」
  db.run("INSERT INTO settings (key, value) VALUES ('backup_time','00:00') ON CONFLICT(key) DO UPDATE SET value = excluded.value", []);
  const now = Date.now();
  const sch = backup.scheduleOf(now);
  assert.equal(sch.time, '00:00');
  assert.ok(sch.todayAtMs <= now);

  assert.equal(backup.checkDue(now), true, '今天没备份、已过点 → 应触发');
  assert.ok(await waitIdle(), '备份任务应在超时前结束');
  // 等 runBackup 的 Promise 链完成 recordRun
  await new Promise((r) => setTimeout(r, 50));
  const todayRow = db.get("SELECT id, status, kind FROM backup_runs ORDER BY started_at DESC LIMIT 1", []);
  assert.equal(todayRow.status, 'ok');
  assert.equal(todayRow.kind, 'auto');

  assert.equal(backup.checkDue(Date.now()), false, '今天已有成功备份 → 不再自动触发');

  // 恢复默认时间（避免影响其他测试）
  db.run("DELETE FROM settings WHERE key = 'backup_time'", []);
  assert.equal(backup.backupTime(), '03:30');
});
