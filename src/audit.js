'use strict';
/**
 * 审计日志（v5.5.0 · M3/P2-4）。
 *
 * audit_logs(id, at, user_id, username, action, target, detail, ip)：
 *   记录「谁在什么时候对什么做了什么」——登录、注册、改密、保存设置、备份/恢复、
 *   成员停用/启用/重置密码、记录本锁管理等敏感动作。只追加、不提供修改/删除接口
 *   （裁剪交给运维在库里做）；不进备份/恢复（描述的是这台机器的操作历史）。
 * 写失败静默 —— 审计不该把业务动作打挂。
 */
const { db } = require('./db');

function log(me, action, target, detail, ip) {
  try {
    db.run(
      'INSERT INTO audit_logs (at, user_id, username, action, target, detail, ip) VALUES (?,?,?,?,?,?,?)',
      [
        new Date().toISOString(),
        Number(me && me.id) || 0,
        String((me && me.username) || '').slice(0, 60),
        String(action || '').slice(0, 60),
        String(target == null ? '' : target).slice(0, 200),
        String(detail == null ? '' : detail).slice(0, 500),
        String(ip || '').slice(0, 64),
      ],
    );
  } catch { /* 审计写失败不影响业务 */ }
}

function list(limit) {
  const n = Math.min(Math.max(Number(limit) || 100, 1), 500);
  try { return db.all('SELECT * FROM audit_logs ORDER BY id DESC LIMIT ?', [n]); } catch { return []; }
}

function count() {
  try { return Number((db.get('SELECT COUNT(*) AS n FROM audit_logs', []) || {}).n) || 0; } catch { return 0; }
}

module.exports = { log, list, count };
