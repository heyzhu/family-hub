'use strict';
/**
 * 备份安全闭环（v5.3.0 · M1 / P0-2 + P0-6 合并实现）。
 *
 * 一份备份 = BACKUP_DIR/<id>/ 目录：
 *   family.db    VACUUM INTO 产出的一致性快照（自动包含 WAL 中未落盘的数据）
 *   uploads/     上传目录的硬链接快照（跨文件系统 / 不支持硬链接时回退为拷贝）
 *   meta.json    元信息（文件数、字节数、版本、时间）
 *
 * 每日 backup_time（默认 03:30，按 tz_offset_minutes 的墙上时间）自动跑一次；
 * 保留 7 日 + 4 周 + 6 月；磁盘空间不足时停止并给管理员发告警（复用推送通道）。
 *
 * 对外接口（api.js 路由）：
 *   GET  /api/backup/status          最近一次备份 / 下一次计划 / 空间
 *   POST /api/backup/run             立即备份
 *   GET  /api/backup/list            备份记录列表
 *   POST /api/backup/verify/:id      重新校验快照完整性与 uploads 文件数
 *   GET  /api/backup/download/:id    流式下载 tar（不再把整个备份读进内存）
 *   POST /api/backup/restore         按服务器上的备份 id 恢复
 *   POST /api/backup/restore-upload  上传 tar 归档恢复（server.js 流式落到临时文件）
 *
 * 旧的 GET /api/backup（JSON 内联 base64 导出）与 POST /api/restore 保留为小数据量兼容通道。
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const config = require('./config');
const { db, BACKUP_TABLES, importTables } = require('./db');
const push = require('./push');
const locks = require('./locks'); // v5.5.0（M3/P2-4）：备份任务的调度租约锁

const DEFAULT_TIME = '03:30';
const KEEP = { daily: 7, weekly: 4, monthly: 6 };
const MIN_FREE_MB = Math.max(64, Number(process.env.BACKUP_MIN_FREE_MB) || 256);
const DIR = config.backupDir;

let running = false;
let timer = null;
let lastError = '';
let lastTarId = '';

function fail(message, status = 400, code = '') {
  const err = new Error(message);
  err.status = status;
  if (code) err.code = code;
  return err;
}

/* ── 时间：按墙上时间（tz_offset_minutes）算「今天」「03:30」 ── */

function tzOffset() {
  const n = Number(config.tzOffsetMinutes);
  return Number.isFinite(n) ? n : 480;
}

function localParts(ms) {
  const d = new Date(ms + tzOffset() * 60000);
  return {
    y: d.getUTCFullYear(), mo: d.getUTCMonth() + 1, d: d.getUTCDate(),
    h: d.getUTCHours(), mi: d.getUTCMinutes(), s: d.getUTCSeconds(),
  };
}

const pad2 = (n) => String(n).padStart(2, '0');

/** 今天的「本地零点」对应的 UTC 毫秒 */
function localDayStartMs(ms) {
  const p = localParts(ms);
  return Date.UTC(p.y, p.mo - 1, p.d, 0, 0, 0) - tzOffset() * 60000;
}

function newBackupId(nowMs) {
  const p = localParts(nowMs);
  return 'bk-' + p.y + pad2(p.mo) + pad2(p.d) + '-' + pad2(p.h) + pad2(p.mi) + pad2(p.s)
    + '-' + crypto.randomBytes(2).toString('hex');
}

function isSafeId(id) {
  return /^[A-Za-z0-9_-]{6,64}$/.test(String(id || ''));
}

/* ── 设置：每日备份时间（settings.backup_time，默认 03:30） ── */

function backupTime() {
  try {
    const row = db.get("SELECT value FROM settings WHERE key = 'backup_time'", []);
    const v = row ? String(row.value || '') : '';
    if (/^([01]\d|2[0-3]):[0-5]\d$/.test(v)) return v;
  } catch { /* 表还没建好时走默认 */ }
  const env = String(process.env.BACKUP_TIME || '').trim();
  if (/^([01]\d|2[0-3]):[0-5]\d$/.test(env)) return env;
  return DEFAULT_TIME;
}

function scheduleOf(nowMs) {
  const now = Number(nowMs) || Date.now();
  const time = backupTime();
  const [hh, mm] = time.split(':').map(Number);
  const p = localParts(now);
  const todayAtMs = Date.UTC(p.y, p.mo - 1, p.d, hh, mm, 0) - tzOffset() * 60000;
  const nextMs = todayAtMs > now ? todayAtMs : todayAtMs + 86400000;
  return { time, todayAtMs, nextAt: new Date(nextMs).toISOString() };
}

/* ── 表记录 ─────────────────────────────────────────────── */

function shape(r) {
  if (!r) return null;
  return {
    id: r.id,
    kind: r.kind,
    status: r.status,
    startedAt: r.started_at,
    finishedAt: r.finished_at,
    durationMs: r.duration_ms,
    dbBytes: r.db_bytes,
    uploadsBytes: r.uploads_bytes,
    uploadsFiles: r.uploads_files,
    totalBytes: r.total_bytes,
    dir: r.dir,
    integrity: r.integrity,
    error: r.error,
    trigger: r.trigger_src,
  };
}

function rowOf(id) {
  return db.get('SELECT * FROM backup_runs WHERE id = ?', [String(id || '')]);
}

function recordRun(r) {
  try {
    db.run(
      'INSERT INTO backup_runs (id, kind, status, started_at, finished_at, duration_ms, db_bytes, uploads_bytes, '
      + 'uploads_files, total_bytes, dir, integrity, error, trigger_src) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?) '
      + 'ON CONFLICT(id) DO UPDATE SET kind = excluded.kind, status = excluded.status, finished_at = excluded.finished_at, '
      + 'duration_ms = excluded.duration_ms, db_bytes = excluded.db_bytes, uploads_bytes = excluded.uploads_bytes, '
      + 'uploads_files = excluded.uploads_files, total_bytes = excluded.total_bytes, dir = excluded.dir, '
      + 'integrity = excluded.integrity, error = excluded.error, trigger_src = excluded.trigger_src',
      [r.id, r.kind || 'auto', r.status || 'ok', r.startedAt || '', r.finishedAt || '', r.durationMs || 0,
        r.dbBytes || 0, r.uploadsBytes || 0, r.uploadsFiles || 0, r.totalBytes || 0, r.dir || '',
        r.integrity || '', r.error || '', r.triggerSrc || ''],
    );
  } catch (err) {
    // 记录写失败不该把备份本身搅黄（例如磁盘满时 sqlite 也写不进去）
    console.error('[backup] 写入备份记录失败：', err && err.message);
  }
  return shape(rowOf(r.id)) || {
    id: r.id, kind: r.kind || 'auto', status: r.status || 'ok', startedAt: r.startedAt || '',
    finishedAt: r.finishedAt || '', durationMs: r.durationMs || 0, error: r.error || '', dir: r.dir || '',
  };
}

/* ── 只读打开快照（node:sqlite 优先，better-sqlite3 兜底） ── */

function withSnapshot(file, fn) {
  let raw;
  let close;
  if (db.kind === 'node:sqlite') {
    const { DatabaseSync } = require('node:sqlite');
    raw = new DatabaseSync(file, { readOnly: true });
    close = () => raw.close();
  } else {
    const Database = require('better-sqlite3');
    raw = new Database(file, { readonly: true });
    close = () => raw.close();
  }
  try {
    return fn((sql) => raw.prepare(sql).all());
  } finally {
    try { close(); } catch { /* 关闭失败不影响结果 */ }
  }
}

/** PRAGMA integrity_check：'ok' 才算通过 */
function checkIntegrity(file) {
  try {
    return withSnapshot(file, (all) => {
      const rows = all('PRAGMA integrity_check');
      const text = rows.map((r) => String(Object.values(r)[0])).join('; ').slice(0, 500);
      return { ok: text === 'ok', detail: text || '(空)' };
    });
  } catch (err) {
    return { ok: false, detail: String((err && err.message) || err).slice(0, 300) };
  }
}

/** 从快照文件读取全部业务表（恢复用；列顺序与导出同源） */
function readTablesFromDbFile(file) {
  const tables = {};
  withSnapshot(file, (all) => {
    for (const [table, order] of BACKUP_TABLES) {
      try {
        tables[table] = all('SELECT * FROM ' + table + ' ORDER BY ' + order);
      } catch {
        tables[table] = [];
      }
    }
  });
  return tables;
}

/* ── 文件系统小工具 ─────────────────────────────────────── */

function diskFreeMb(dir) {
  try {
    const st = fs.statfsSync(dir);
    return Math.floor((Number(st.bavail) * Number(st.bsize)) / 1048576);
  } catch {
    return -1; // 环境不支持 statfs：不拦截（交给写入失败时兜底）
  }
}

function dirSize(dir) {
  let bytes = 0;
  let files = 0;
  const walk = (d) => {
    let list = [];
    try { list = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const ent of list) {
      const p = path.join(d, ent.name);
      if (ent.isDirectory()) walk(p);
      else if (ent.isFile()) {
        try { bytes += fs.statSync(p).size; files++; } catch { /* 忽略 */ }
      }
    }
  };
  walk(dir);
  return { bytes, files };
}

function countFiles(dir) {
  try {
    return fs.readdirSync(dir).filter((f) => {
      try { return fs.statSync(path.join(dir, f)).isFile(); } catch { return false; }
    }).length;
  } catch {
    return 0;
  }
}

/** uploads 快照：顶层普通文件硬链接（不占额外磁盘；EXDEV/EPERM 回退拷贝），跳过临时目录 */
function snapshotUploads(dstDir) {
  fs.mkdirSync(dstDir, { recursive: true });
  let files = 0;
  let bytes = 0;
  if (!fs.existsSync(config.uploadDir)) return { files, bytes };
  for (const name of fs.readdirSync(config.uploadDir).sort()) {
    if (!/^[A-Za-z0-9._-]+$/.test(name)) continue; // .video-chunks 等目录 / 临时文件不参与
    const src = path.join(config.uploadDir, name);
    let st;
    try { st = fs.statSync(src); } catch { continue; }
    if (!st.isFile()) continue;
    const dst = path.join(dstDir, name);
    try {
      fs.linkSync(src, dst);
    } catch {
      fs.copyFileSync(src, dst);
    }
    files++;
    bytes += st.size;
  }
  return { files, bytes };
}

/* ── 告警：备份失败时通知管理员（复用推送通道；没有可用通道就只留日志） ── */

async function alertAdmins(subject, text) {
  try {
    const admins = db.all(
      'SELECT id, username, display_name, notify_email FROM users WHERE is_admin = 1 AND deleted = 0', []);
    const targets = admins
      .map((u) => ({
        id: Number(u.id), email: String(u.notify_email || ''), username: u.username,
        name: u.display_name || u.username,
      }))
      .filter((t) => t.id);
    if (!targets.length) return false;
    // 延迟 require：避免模块加载期的循环依赖（reminders 也会用到 push / db）
    const reminders = require('./reminders');
    const mailer = require('./mailer');
    const rs = reminders.loadRemindSettings();
    const res = await push.deliver(targets, { subject, text, html: '' }, {
      kind: 'push',
      smtpReady: !!(rs.smtpUser && rs.smtpPass),
      sendMail: ({ to, subject: s, text: t, html: h }) => mailer.sendMail({
        host: rs.smtpHost, port: rs.smtpPort, user: rs.smtpUser, pass: rs.smtpPass,
        fromName: config.siteName, to, subject: s, text: t, html: h,
      }),
    });
    return push.sentAny(res);
  } catch (err) {
    console.error('[backup] 告警发送失败：', err && err.message);
    return false;
  }
}

/* ── 执行一次备份 ───────────────────────────────────────── */

/**
 * @param {{kind?:'manual'|'auto', trigger?:string}} opts
 * 返回备份记录（camelCase，同 /api/backup/list 的形状）。
 */
async function runBackup(opts) {
  if (running) throw fail('已有备份任务正在执行，请稍后再试', 409, 'BACKUP_BUSY');
  running = true;
  /* v5.5.0（M3/P2-4）：调度租约锁 —— 多实例部署时只有一个进程真正执行备份 */
  const lockOwner = locks.tryAcquire('backup-run', 10 * 60 * 1000);
  if (!lockOwner) {
    running = false;
    throw fail('已有备份任务正在执行，请稍后再试', 409, 'BACKUP_BUSY');
  }
  const o = opts || {};
  const started = Date.now();
  const startedIso = new Date(started).toISOString();
  const id = newBackupId(started);
  const kind = o.kind === 'manual' ? 'manual' : 'auto';
  const triggerSrc = String(o.trigger || (kind === 'manual' ? 'manual' : 'schedule')).slice(0, 20);
  const dir = path.join(DIR, id);

  try {
    fs.mkdirSync(DIR, { recursive: true });

    /* ① 磁盘余量闸门：剩得太少就停，不把最后一点空间也吃掉 */
    const free = diskFreeMb(DIR);
    let dbSize = 0;
    try { dbSize = fs.statSync(config.dbPath).size; } catch { /* 首次启动还没落盘 */ }
    const needMb = Math.max(MIN_FREE_MB, Math.ceil(dbSize / 1048576) * 2);
    if (free >= 0 && free < needMb) {
      const msg = `磁盘剩余空间不足（剩余 ${free}MB，至少需要 ${needMb}MB），已停止备份`;
      lastError = msg;
      recordRun({
        id, kind, status: 'failed', startedAt: startedIso, finishedAt: new Date().toISOString(),
        durationMs: Date.now() - started, error: msg, triggerSrc, dir: '',
      });
      alertAdmins('家庭数据自动备份失败', `「${config.siteName}」的自动备份未完成：${msg}。请清理磁盘空间后再试。`).catch(() => {});
      throw fail(msg, 507, 'BACKUP_NO_SPACE');
    }

    /* ② VACUUM INTO 一致性快照 */
    fs.mkdirSync(dir, { recursive: true });
    const dbFile = path.join(dir, 'family.db');
    db.snapshotTo(dbFile);
    const dbBytes = fs.statSync(dbFile).size;

    /* ③ 快照自检：坏快照不允许写进「成功」记录 */
    const check = checkIntegrity(dbFile);
    if (!check.ok) throw fail('备份快照校验失败：' + check.detail, 500, 'BACKUP_CORRUPT');

    /* ④ uploads 硬链接快照 */
    const up = snapshotUploads(path.join(dir, 'uploads'));

    /* ⑤ meta.json */
    const meta = {
      format: 'family-hub-backup-dir',
      version: 1,
      id,
      createdAt: new Date().toISOString(),
      appVersion: config.version,
      dbBytes,
      uploadsFiles: up.files,
      uploadsBytes: up.bytes,
      tables: BACKUP_TABLES.map((x) => x[0]),
    };
    fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(meta, null, 2));

    const totalBytes = dirSize(dir).bytes;
    const rec = recordRun({
      id, kind, status: 'ok', startedAt: startedIso, finishedAt: new Date().toISOString(),
      durationMs: Date.now() - started, dbBytes, uploadsBytes: up.bytes, uploadsFiles: up.files,
      totalBytes, dir: id, integrity: 'ok', error: '', triggerSrc,
    });
    lastError = '';

    /* ⑥ 保留策略（7 日 + 4 周 + 6 月）—— 清理失败不影响本次备份 */
    try { prune(); } catch (err) { console.error('[backup] 清理旧备份失败：', err && err.message); }
    return rec;
  } catch (err) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 半成品清理失败不影响错误返回 */ }
    if (!(err && err.code === 'BACKUP_NO_SPACE')) {
      const msg = String((err && err.message) || err).slice(0, 500);
      lastError = msg;
      recordRun({
        id, kind, status: 'failed', startedAt: startedIso, finishedAt: new Date().toISOString(),
        durationMs: Date.now() - started, error: msg, triggerSrc, dir: '',
      });
      alertAdmins('家庭数据自动备份失败', `「${config.siteName}」的自动备份未完成：${msg}`).catch(() => {});
    }
    throw err;
  } finally {
    locks.release('backup-run', lockOwner);
    running = false;
  }
}

/* ── 保留策略：7 日 + 4 周 + 6 月 ─────────────────────────── */

function weekKey(ms) {
  const d = new Date(ms);
  const day = (d.getUTCDay() + 6) % 7; // 周一为一周开始
  const mon = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - day);
  return new Date(mon).toISOString().slice(0, 10);
}

function monthKey(ms) {
  return new Date(ms).toISOString().slice(0, 7);
}

/** 只清理 DIR 之内、且属于 backup_runs 的目录；返回被删掉的 id 列表 */
function prune(nowMs) {
  const now = Number(nowMs) || Date.now();
  const dayMs = 86400000;
  const rows = db.all("SELECT * FROM backup_runs WHERE status = 'ok' AND dir != '' ORDER BY started_at DESC", []);
  const keep = new Set();

  // ① 最近 7 天：全部保留
  for (const r of rows) {
    const t = Date.parse(r.started_at) || 0;
    if (t && now - t <= KEEP.daily * dayMs) keep.add(r.id);
  }
  // ② 8–28 天：每周（UTC 周一）保留最新一份 → 最多 4 周
  const seenWeek = new Set();
  for (const r of rows) {
    const t = Date.parse(r.started_at) || 0;
    if (!t) continue;
    const age = now - t;
    if (age > KEEP.daily * dayMs && age <= KEEP.weekly * 7 * dayMs) {
      const k = weekKey(t);
      if (!seenWeek.has(k)) { seenWeek.add(k); keep.add(r.id); }
    }
  }
  // ③ 29 天–6 个月（按 183 天计）：每月保留最新一份 → 最多 6 个月
  const seenMonth = new Set();
  for (const r of rows) {
    const t = Date.parse(r.started_at) || 0;
    if (!t) continue;
    const age = now - t;
    if (age > KEEP.weekly * 7 * dayMs && age <= 183 * dayMs) {
      const k = monthKey(t);
      if (!seenMonth.has(k)) { seenMonth.add(k); keep.add(r.id); }
    }
  }

  const removed = [];
  const baseResolved = path.resolve(DIR);
  for (const r of rows) {
    if (keep.has(r.id)) continue;
    const target = path.resolve(DIR, path.basename(r.dir));
    if (target.startsWith(baseResolved + path.sep)) {
      try { fs.rmSync(target, { recursive: true, force: true }); } catch { /* 目录删不掉也把记录清掉，避免每次重复尝试 */ }
    }
    db.run('DELETE FROM backup_runs WHERE id = ?', [r.id]);
    removed.push(r.id);
  }
  // 失败记录留 90 天
  const cut = new Date(now - 90 * dayMs).toISOString();
  db.run("DELETE FROM backup_runs WHERE status != 'ok' AND started_at < ?", [cut]);
  return removed;
}

/* ── 验证 / 状态 / 列表 ─────────────────────────────────── */

function verify(id) {
  const rec = rowOf(id);
  if (!rec) throw fail('备份不存在', 404);
  const dir = path.join(DIR, path.basename(rec.dir || id));
  const dbFile = path.join(dir, 'family.db');
  if (!rec.dir || !fs.existsSync(dbFile)) {
    db.run("UPDATE backup_runs SET integrity = ? WHERE id = ?", ['fail: 备份文件缺失', id]);
    return { ok: false, detail: '备份文件缺失', backup: shape(rowOf(id)) };
  }
  const check = checkIntegrity(dbFile);
  let ok = check.ok;
  let detail = check.detail;
  if (ok) {
    try {
      const meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8'));
      const files = countFiles(path.join(dir, 'uploads'));
      if (typeof meta.uploadsFiles === 'number' && files !== meta.uploadsFiles) {
        ok = false;
        detail = `uploads 文件数不一致（备份记录 ${meta.uploadsFiles} 个，实际 ${files} 个）`;
      }
    } catch {
      ok = false;
      detail = 'meta.json 缺失或损坏';
    }
  }
  db.run('UPDATE backup_runs SET integrity = ? WHERE id = ?', [ok ? 'ok' : ('fail: ' + detail).slice(0, 300), id]);
  return { ok, detail, backup: shape(rowOf(id)) };
}

function status(nowMs) {
  const now = Number(nowMs) || Date.now();
  const sch = scheduleOf(now);
  const lastOk = db.get("SELECT * FROM backup_runs WHERE status = 'ok' ORDER BY started_at DESC LIMIT 1", []);
  const lastRun = db.get('SELECT * FROM backup_runs ORDER BY started_at DESC LIMIT 1', []);
  let okCount = 0;
  let failCount = 0;
  try {
    okCount = Number((db.get("SELECT COUNT(*) AS n FROM backup_runs WHERE status = 'ok'", []) || {}).n) || 0;
    failCount = Number((db.get("SELECT COUNT(*) AS n FROM backup_runs WHERE status = 'failed'", []) || {}).n) || 0;
  } catch { /* 忽略 */ }
  let diskFree = diskFreeMb(DIR);
  if (diskFree < 0) {
    try { diskFree = diskFreeMb(path.dirname(config.dbPath)); } catch { /* 保持 -1 */ }
  }
  return {
    dir: DIR,
    schedule: { time: sch.time, todayAt: new Date(sch.todayAtMs).toISOString(), next: sch.nextAt },
    keep: KEEP,
    running,
    lastError,
    last: shape(lastOk),
    lastRun: shape(lastRun),
    counts: { ok: okCount, failed: failCount },
    diskFreeMb: diskFree,
    minFreeMb: MIN_FREE_MB,
    uploadLimitMb: config.backupUploadLimitMb,
    active: String(lastTarId || ''),
  };
}

function list(limit) {
  const n = Math.min(Math.max(Number(limit) || 50, 1), 200);
  const rows = db.all('SELECT * FROM backup_runs ORDER BY started_at DESC LIMIT ?', [n]);
  return rows.map(shape);
}

/* ── 调度：每分钟检查一次；启动后立即检查并把今天错过的补上 ── */

/**
 * 到点判定：现在已过今天的计划时刻，且今天（本地日）还没有任何成功备份 → 跑一次。
 * 手动备份成功同样算「今天已备份」，当天不会再多跑一次自动备份。
 * 返回 true 表示已发起一次备份。
 */
function checkDue(nowMs) {
  if (running) return false;
  const now = Number(nowMs) || Date.now();
  const sch = scheduleOf(now);
  if (now < sch.todayAtMs) return false;
  const dayStartIso = new Date(localDayStartMs(now)).toISOString();
  const done = db.get(
    "SELECT id FROM backup_runs WHERE status = 'ok' AND started_at >= ? ORDER BY started_at DESC LIMIT 1",
    [dayStartIso],
  );
  if (done) return false;
  runBackup({ kind: 'auto', trigger: 'schedule' }).catch((err) => {
    if (!err || err.code !== 'BACKUP_NO_SPACE') console.error('[backup] 自动备份失败：', err && err.message);
  });
  return true;
}

function start() {
  if (timer) return timer;
  /* 测试与「只要手动备份」的部署：设 BACKUP_AUTO=0 彻底关闭定时器（接口仍可手动触发） */
  if (process.env.BACKUP_AUTO === '0') return null;
  // 启动后 15 秒检查一次（等服务完全就绪，也把「今天已过点却没备份」的情况补上）
  const boot = setTimeout(() => {
    try { checkDue(Date.now()); } catch (err) { console.error('[backup] 启动补跑检查失败：', err); }
  }, 15 * 1000);
  if (boot && typeof boot.unref === 'function') boot.unref();
  timer = setInterval(() => {
    try { checkDue(Date.now()); } catch (err) { console.error('[backup] 定时检查失败：', err); }
  }, 60 * 1000);
  if (timer && typeof timer.unref === 'function') timer.unref();
  return timer;
}

function stop() {
  if (timer) { clearInterval(timer); timer = null; }
}

/* ── tar 打包（流式下载）与解包 ─────────────────────────── */

function writeTarStr(buf, str, off, len) {
  Buffer.from(String(str), 'utf8').subarray(0, len).copy(buf, off);
}

function writeTarOct(buf, num, off, len) {
  const s = Math.max(0, Math.floor(Number(num) || 0)).toString(8).padStart(len - 1, '0').slice(-(len - 1));
  buf.write(s + '\0', off, len, 'ascii');
}

function tarHeader(name, size, mtimeSec, isDir) {
  const buf = Buffer.alloc(512, 0);
  let nm = String(name);
  let prefix = '';
  if (Buffer.byteLength(nm, 'utf8') > 100) {
    for (let i = nm.length - 1; i > 0; i--) {
      if (nm[i] !== '/') continue;
      const a = nm.slice(0, i);
      const b = nm.slice(i + 1);
      if (Buffer.byteLength(a, 'utf8') <= 155 && Buffer.byteLength(b, 'utf8') <= 100) {
        prefix = a; nm = b; break;
      }
    }
  }
  writeTarStr(buf, nm, 0, 100);
  writeTarOct(buf, isDir ? 0o755 : 0o644, 100, 8);
  writeTarOct(buf, 0, 108, 8);
  writeTarOct(buf, 0, 116, 8);
  writeTarOct(buf, isDir ? 0 : size, 124, 12);
  writeTarOct(buf, mtimeSec || 0, 136, 12);
  buf.fill(0x20, 148, 156); // 校验和字段先填空格
  buf[156] = isDir ? 0x35 : 0x30; // '5' 目录 / '0' 普通文件
  writeTarStr(buf, 'ustar\0', 257, 6);
  writeTarStr(buf, '00', 263, 2);
  writeTarStr(buf, prefix, 345, 155);
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += buf[i];
  buf.write(sum.toString(8).padStart(6, '0'), 148, 6, 'ascii');
  buf[154] = 0;
  buf[155] = 0x20;
  return buf;
}

function tarEntries(dir) {
  const out = [];
  const hdr = (rel, abs, isDir) => {
    const st = fs.statSync(abs);
    out.push({ rel, abs, isDir: !!isDir, size: isDir ? 0 : st.size, mtime: Math.floor(st.mtimeMs / 1000) });
  };
  hdr('meta.json', path.join(dir, 'meta.json'));
  hdr('family.db', path.join(dir, 'family.db'));
  const up = path.join(dir, 'uploads');
  out.push({ rel: 'uploads/', abs: up, isDir: true, size: 0, mtime: Math.floor(fs.statSync(path.join(dir, 'family.db')).mtimeMs / 1000) });
  if (fs.existsSync(up)) {
    for (const f of fs.readdirSync(up).sort()) {
      if (!/^[A-Za-z0-9._-]+$/.test(f)) continue;
      const abs = path.join(up, f);
      let st; try { st = fs.statSync(abs); } catch { continue; }
      if (st.isFile()) hdr('uploads/' + f, abs, false);
    }
  }
  return out;
}

/** 归档总字节数（>=0）；用于 Content-Length，客户端可显示进度 */
function tarContentLength(id) {
  const { dir } = resolveBackup(id);
  let total = 0;
  for (const e of tarEntries(dir)) {
    total += 512;
    if (!e.isDir) total += Math.ceil(e.size / 512) * 512;
  }
  return total + 1024;
}

/** 生成 tar 的可读流（流式读文件，不把整份备份读进内存） */
function tarStream(id) {
  const { dir } = resolveBackup(id);
  const entries = tarEntries(dir);
  lastTarId = String(id);
  async function* gen() {
    for (const e of entries) {
      yield tarHeader(e.rel, e.size, e.mtime, e.isDir);
      if (e.isDir || e.size === 0) continue;
      for await (const chunk of fs.createReadStream(e.abs)) yield chunk;
      const pad = (512 - (e.size % 512)) % 512;
      if (pad) yield Buffer.alloc(pad, 0);
    }
    yield Buffer.alloc(1024, 0); // 两个全零块 = 归档结束
  }
  return Readable.from(gen());
}

function tarFileName(id) {
  return 'family-hub-backup-' + String(id || '').replace(/[^A-Za-z0-9_-]/g, '') + '.tar';
}

function cstr(buf) {
  const end = buf.indexOf(0);
  return buf.subarray(0, end < 0 ? buf.length : end).toString('utf8');
}

async function copyRange(srcFile, start, size, destFile) {
  if (size <= 0) {
    fs.writeFileSync(destFile, Buffer.alloc(0));
    return;
  }
  await pipeline(
    fs.createReadStream(srcFile, { start, end: start + size - 1 }),
    fs.createWriteStream(destFile),
  );
}

/** 把 tar 解到 destDir（只认 ustar 普通文件 / 目录；拒绝绝对路径与 .. 穿越） */
async function extractTar(tarFile, destDir) {
  const root = path.resolve(destDir);
  fs.mkdirSync(root, { recursive: true });
  const fh = await fs.promises.open(tarFile, 'r');
  try {
    const total = (await fh.stat()).size;
    let pos = 0;
    const hdr = Buffer.alloc(512);
    let guard = 0;
    while (pos + 512 <= total) {
      if (++guard > 100000) throw fail('备份归档条目过多', 400);
      await fh.read(hdr, 0, 512, pos);
      if (hdr.every((b) => b === 0)) break;
      const nameRaw = cstr(hdr.subarray(0, 100));
      const prefix = cstr(hdr.subarray(345, 500));
      const full = (prefix ? prefix + '/' : '') + nameRaw;
      const size = parseInt((cstr(hdr.subarray(124, 136)) || '0').trim(), 8) || 0;
      const type = String.fromCharCode(hdr[156] || 0x30);
      pos += 512;
      if (!full) break;
      const rel = path.posix.normalize(full.replace(/^\.\//, ''));
      if (!rel || rel === '.' || rel === '..' || rel.startsWith('../') || path.posix.isAbsolute(rel)) {
        throw fail('备份归档包含非法路径', 400);
      }
      const target = path.resolve(root, rel);
      if (target !== root && !target.startsWith(root + path.sep)) throw fail('备份归档包含非法路径', 400);
      const isDir = type === '5' || full.endsWith('/');
      if (isDir) {
        fs.mkdirSync(target, { recursive: true });
      } else if ((type === '0' || type === '\0') && size >= 0) {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        await copyRange(tarFile, pos, size, target);
      }
      pos += Math.ceil(size / 512) * 512;
      if (guard > 0 && rel === '') break;
    }
  } finally {
    await fh.close();
  }
}

/* ── 恢复 ───────────────────────────────────────────────── */

function resolveBackup(id) {
  if (!isSafeId(id)) throw fail('备份编号不合法', 400);
  const rec = rowOf(id);
  if (!rec || !rec.dir) throw fail('备份不存在', 404);
  const dir = path.join(DIR, path.basename(rec.dir));
  if (!fs.existsSync(path.join(dir, 'family.db'))) throw fail('备份文件不存在或已被清理', 404);
  return { rec, dir };
}

/** 按服务器上的备份 id 恢复：读快照 → 校验 → importTables（数据库事务 + uploads 原子替换） */
function restoreFromId(id) {
  const { rec, dir } = resolveBackup(id);
  if (rec.status !== 'ok') throw fail('这份备份没有成功完成，不能用于恢复', 400);
  const dbFile = path.join(dir, 'family.db');
  const check = checkIntegrity(dbFile);
  if (!check.ok) throw fail('备份快照损坏，无法恢复：' + check.detail, 400);
  const tables = readTablesFromDbFile(dbFile);
  const upDir = path.join(dir, 'uploads');
  const stats = importTables(tables, { uploadsDir: fs.existsSync(upDir) ? upDir : undefined });
  return { stats, backup: shape(rec) };
}

/** 上传 tar 归档恢复（server.js 已把请求体流式落到 tarPath） */
async function restoreFromTarFile(tarPath) {
  if (!tarPath || !fs.existsSync(tarPath)) throw fail('没有收到备份归档', 400);
  fs.mkdirSync(DIR, { recursive: true });
  const tmpRoot = path.join(DIR, '.restore-' + crypto.randomBytes(6).toString('hex'));
  fs.mkdirSync(tmpRoot, { recursive: true });
  try {
    await extractTar(tarPath, tmpRoot);
    const dbFile = path.join(tmpRoot, 'family.db');
    if (!fs.existsSync(dbFile)) throw fail('归档里没有 family.db，这不是有效的家庭备份', 400);
    const check = checkIntegrity(dbFile);
    if (!check.ok) throw fail('备份数据库校验失败：' + check.detail, 400);
    const tables = readTablesFromDbFile(dbFile);
    const upDir = path.join(tmpRoot, 'uploads');
    const stats = importTables(tables, { uploadsDir: fs.existsSync(upDir) ? upDir : undefined });
    return { stats };
  } finally {
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* 清理失败不影响结果 */ }
  }
}

module.exports = {
  DIR,
  KEEP,
  DEFAULT_TIME,
  backupTime,
  scheduleOf,
  start,
  stop,
  checkDue,
  runBackup,
  verify,
  status,
  list,
  prune,
  tarStream,
  tarContentLength,
  tarFileName,
  restoreFromId,
  restoreFromTarFile,
  shape,
  alertAdmins,
  // 测试用
  _isRunning: () => running,
  _resetLastError: () => { lastError = ''; },
};
