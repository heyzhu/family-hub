'use strict';
/**
 * 调度器租约锁（v5.5.0 · M3/P2-4）。
 *
 * scheduler_locks(name PK, owner, locked_until, updated_at)：一条记录 = 名为 name 的任务
 * 当前由 owner 持有租约，到 locked_until 过期（过期即可被别的进程抢占）。
 *   · 单实例部署零成本（每次 tryAcquire 仍会成功）；
 *   · 多实例（比如两台机器挂同一个库 / 蓝绿部署时）只有一个进程真正执行任务，
 *     不会重复推送提醒、重复跑备份。
 * 用法：
 *   const lock = await locks.withLock('remind-scan', 55000, () => scanOnce());
 *   if (lock.skipped) return;  // 别的实例正在跑
 */
const crypto = require('node:crypto');
const { db } = require('./db');

/** 尝试抢锁：成功返回 owner 字符串（释放时用），被占用返回 '' */
function tryAcquire(name, ttlMs) {
  const nm = String(name || '').slice(0, 80);
  if (!nm) return '';
  const now = Date.now();
  const ttl = Math.max(1000, Number(ttlMs) || 60000);
  const owner = process.pid + '-' + crypto.randomBytes(4).toString('hex');
  const nowIso = new Date(now).toISOString();
  const untilIso = new Date(now + ttl).toISOString();
  try {
    /* 原子 upsert：已存在且未过期 → WHERE 为假，changes=0（被占用）；
       不存在或已过期 → 插入/覆盖，changes=1（抢到）。 */
    const r = db.run(
      'INSERT INTO scheduler_locks (name, owner, locked_until, updated_at) VALUES (?,?,?,?) '
      + 'ON CONFLICT(name) DO UPDATE SET owner = excluded.owner, locked_until = excluded.locked_until, updated_at = excluded.updated_at '
      + 'WHERE scheduler_locks.locked_until <= ?',
      [nm, owner, untilIso, nowIso, nowIso],
    );
    return Number(r.changes) === 1 ? owner : '';
  } catch {
    return '';
  }
}

function release(name, owner) {
  if (!owner) return;
  try { db.run('DELETE FROM scheduler_locks WHERE name = ? AND owner = ?', [String(name || '').slice(0, 80), owner]); } catch { /* 忽略 */ }
}

/** 抢到锁才执行 fn；返回 { skipped: true } 表示别的实例持锁中 */
async function withLock(name, ttlMs, fn) {
  const owner = tryAcquire(name, ttlMs);
  if (!owner) return { skipped: true };
  try {
    const out = await fn();
    return { skipped: false, out };
  } finally {
    release(name, owner);
  }
}

function list() {
  try { return db.all('SELECT * FROM scheduler_locks ORDER BY name', []); } catch { return []; }
}

module.exports = { tryAcquire, release, withLock, list };
