'use strict';
/**
 * 结构化 JSON 日志（v5.5.0 · M3/P2-4）。
 *
 * 一行一个 JSON：{ ts, level, event, ...fields }，写到数据目录下的 logs/app-YYYY-MM-DD.log
 * （按 tz_offset_minutes 的墙上日期分天轮转；默认保留 14 天，LOG_KEEP_DAYS 可调）。
 * 写日志失败绝不抛错 —— 日志是观测手段，不能反过来把业务打挂。
 * 控制台日志照旧保留（docker logs / 终端可见），这里只是多一份可机读的落盘。
 */
const fs = require('node:fs');
const path = require('node:path');
const config = require('./config');

const DIR = path.join(path.dirname(config.dbPath), 'logs');
const KEEP_DAYS = Math.max(1, Number(process.env.LOG_KEEP_DAYS) || 14);

function tzOff() {
  const n = Number(config.tzOffsetMinutes);
  return Number.isFinite(n) ? n : 480;
}

/** 墙上日期 YYYY-MM-DD（用于文件名与轮转判断） */
function dayKey(ms) {
  const t = (ms == null ? Date.now() : ms) + tzOff() * 60000;
  return new Date(t).toISOString().slice(0, 10);
}

function fileOf(ms) {
  return path.join(DIR, 'app-' + dayKey(ms) + '.log');
}

/** 写一条结构化日志（失败静默） */
function log(level, event, fields) {
  try {
    fs.mkdirSync(DIR, { recursive: true });
    const rec = Object.assign(
      { ts: new Date().toISOString(), level: String(level || 'info'), event: String(event || '') },
      fields && typeof fields === 'object' ? fields : {},
    );
    fs.appendFileSync(fileOf(), JSON.stringify(rec) + '\n', 'utf8');
  } catch { /* 日志失败不影响业务 */ }
}

/** 清理超过保留期的日志文件（按文件名里的日期，幂等） */
function prune(nowMs) {
  try {
    const cut = dayKey((nowMs == null ? Date.now() : nowMs) - KEEP_DAYS * 86400000);
    if (!fs.existsSync(DIR)) return 0;
    let removed = 0;
    for (const f of fs.readdirSync(DIR)) {
      const m = /^app-(\d{4}-\d{2}-\d{2})\.log$/.exec(f);
      if (!m) continue;
      if (m[1] < cut) {
        try { fs.unlinkSync(path.join(DIR, f)); removed++; } catch { /* 忽略 */ }
      }
    }
    return removed;
  } catch { return 0; }
}

module.exports = { DIR, KEEP_DAYS, dayKey, fileOf, log, prune };
