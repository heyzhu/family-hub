'use strict';
/**
 * 媒体文件归属映射与访问鉴权（v5.4.0 · M2/P1-5）。
 *
 * 表 media_files(name PK, owner_user_id, ref_type, ref_id, created_at)：
 *   ref_type = upload  刚上传、还没挂到任何内容上 → 仅上传者本人（与管理员）可读
 *              post    ref_id = posts.id
 *              contrib ref_id = 所属 posts.id（可见性跟随所属动态）
 *              record  ref_id = records.id
 *              avatar  ref_id = users.id（任何登录成员可读，保持既有行为）
 *              orphan  历史无归属文件（回填后仍找不到引用）→ 仅管理员可读
 *
 * 判定口径（与任务书 P1-5 一致）：
 *   · 宿主 visibility='family' → 任何登录成员可读（长缓存）
 *   · visibility='private' / 指定可见 → 作者 + visible_to 名单内成员（短缓存 private, max-age=300）
 *   · 记录本所有者开启了自己的访问密码而本会话未解锁 → 403（与 /api/records 的 recordsKey 同一把锁）
 *   · 派生文件（<id>.thumb.jpg / <id>.cover.jpg）跟随主文件归属
 *   · 宿主已删 → 仅 owner / 管理员
 */
const fs = require('node:fs');
const path = require('node:path');
const config = require('./config');
const { db } = require('./db');

const SAFE = /^[A-Za-z0-9._-]+$/;
const PREFIXES = ['/api/media/', '/api/file/'];

function safeName(n) {
  const s = String(n == null ? '' : n);
  return SAFE.test(s) ? s : '';
}

/** 把网络路径（/api/media/x.jpg 或 /api/file/x）解析成 uploads 下的文件名 */
function nameOf(p) {
  const s = String(p == null ? '' : p);
  for (const pre of PREFIXES) {
    if (s.startsWith(pre)) {
      return safeName(s.slice(pre.length).split('?')[0].split('#')[0]);
    }
  }
  return '';
}

/** 兼容 ["/api/media/x.jpg"] 与 [{name, url|path, size}] 两种引用数组 */
function namesFrom(list) {
  const out = [];
  for (const it of (Array.isArray(list) ? list : [])) {
    /* 兼容三种引用形态：纯路径字符串 / {name, url|path, size} 附件 / {src, note} 记录图片 */
    const p = (typeof it === 'string') ? it : (it && (it.url || it.path || it.src));
    const n = nameOf(p);
    if (n) out.push(n);
  }
  return out;
}

function parseArr(s) {
  try { const v = JSON.parse(s || '[]'); return Array.isArray(v) ? v : []; } catch { return []; }
}
function parseObj(s) {
  try { const v = JSON.parse(s || '{}'); return v && typeof v === 'object' && !Array.isArray(v) ? v : {}; } catch { return {}; }
}

/** 写一行归属（同 name 覆盖为最新归属） */
function put(name, ownerId, refType, refId) {
  const nm = safeName(name);
  if (!nm) return;
  db.run(
    'INSERT INTO media_files (name, owner_user_id, ref_type, ref_id, created_at) VALUES (?,?,?,?,?) '
    + 'ON CONFLICT(name) DO UPDATE SET owner_user_id = excluded.owner_user_id, '
    + 'ref_type = excluded.ref_type, ref_id = excluded.ref_id',
    [nm, Number(ownerId) || 0, String(refType || 'upload'), Number(refId) || 0, new Date().toISOString()],
  );
}

/** 把一条内容引用的全部媒体挂到宿主上（images / videos / attachments / videoCovers 的值） */
function assignContent(refType, refId, ownerId, parts) {
  const p = parts || {};
  const names = [
    ...namesFrom(p.images),
    ...namesFrom(p.videos),
    ...namesFrom(p.attachments),
  ];
  const cv = p.videoCovers || {};
  for (const k of Object.keys(cv)) {
    const n = nameOf(cv[k]);
    if (n) names.push(n);
  }
  for (const n of names) put(n, ownerId, refType, refId);
}

function canSeePrivate(me, authorId, visibleTo) {
  if (!me) return false;
  if (Number(me.id) === Number(authorId)) return true;
  const vt = String(visibleTo || '');
  return vt.includes(',' + Number(me.id) + ',');
}

/**
 * 判定某媒体/附件对当前会话是否可读。
 * @returns {{allow:boolean, cache?:'long'|'short', status?:number, locked?:boolean}}
 */
function access(name, me, recordsKey) {
  const nm = safeName(name);
  if (!nm) return { allow: false, status: 404 };
  if (!me) return { allow: false, status: 401 };

  let row = db.get('SELECT * FROM media_files WHERE name = ?', [nm]);
  if (!row) {
    /* 派生文件（缩略图 / 视频封面）跟随主文件归属 */
    const derived = /^(.*)\.(thumb|cover)\.jpg$/.exec(nm);
    if (derived) {
      row = db.get(
        "SELECT * FROM media_files WHERE name LIKE ? AND name NOT LIKE '%.thumb.jpg' AND name NOT LIKE '%.cover.jpg' LIMIT 1",
        [derived[1] + '.%'],
      );
    }
  }

  const allowLong = { allow: true, cache: 'long' };
  const allowShort = { allow: true, cache: 'short' };
  const deny = { allow: false, status: 403 };

  /* 没有任何归属行（回填后正常不会出现）：保守处理 → 仅管理员 */
  if (!row) return me.is_admin ? allowShort : deny;
  if (row.ref_type === 'avatar') return allowLong; // 头像：保留现有行为
  if (row.ref_type === 'orphan') return me.is_admin ? allowShort : deny;
  if (row.ref_type === 'upload') {
    return (Number(me.id) === Number(row.owner_user_id) || me.is_admin) ? allowShort : deny;
  }

  if (row.ref_type === 'record') {
    const rec = db.get('SELECT id, user_id, visibility, visible_to FROM records WHERE id = ?', [row.ref_id]);
    if (!rec) {
      return (Number(me.id) === Number(row.owner_user_id) || me.is_admin) ? allowShort : deny;
    }
    /* 记录本访问密码：本人开启了锁而本会话未解锁 → 403（与 guardRecords 同一判据） */
    if (me.record_lock_enabled) {
      const key = String(recordsKey || '');
      if (!key || key !== String(me.records_unlocked_key || '')) {
        return { allow: false, status: 403, locked: true };
      }
    }
    if (rec.visibility !== 'private') return allowLong;
    return (canSeePrivate(me, rec.user_id, rec.visible_to) || Number(me.id) === Number(row.owner_user_id))
      ? allowShort : deny;
  }

  if (row.ref_type === 'post' || row.ref_type === 'contrib') {
    const post = db.get('SELECT id, user_id, visibility, visible_to FROM posts WHERE id = ?', [row.ref_id]);
    if (!post) {
      return (Number(me.id) === Number(row.owner_user_id) || me.is_admin) ? allowShort : deny;
    }
    if (post.visibility !== 'private') return allowLong;
    return (canSeePrivate(me, post.user_id, post.visible_to) || Number(me.id) === Number(row.owner_user_id))
      ? allowShort : deny;
  }

  return me.is_admin ? allowShort : deny;
}

/**
 * 启动回填（幂等）：把现有 posts / post_contribs / records / users.avatar 引用的媒体
 * 写进 media_files；上传目录里仍没有归属的文件：派生文件跟随主文件，其余标为 orphan。
 */
function backfill() {
  /* 1) 动态：images / videos / video_covers 的值 */
  for (const r of db.all('SELECT id, user_id, images, videos, video_covers FROM posts', [])) {
    const imgs = parseArr(r.images);
    const vids = parseArr(r.videos);
    const covers = parseObj(r.video_covers);
    for (const n of namesFrom(imgs)) put(n, r.user_id, 'post', r.id);
    for (const n of namesFrom(vids)) put(n, r.user_id, 'post', r.id);
    for (const k of Object.keys(covers)) {
      const n = nameOf(covers[k]);
      if (n) put(n, r.user_id, 'post', r.id);
    }
  }
  /* 2) 共创：可见性跟随所属动态 → owner 取动态作者，ref_id = 动态 id */
  for (const r of db.all(
    'SELECT pc.post_id, pc.images, pc.videos, pc.video_covers, pc.user_id AS c_user, p.user_id AS p_user '
    + 'FROM post_contribs pc LEFT JOIN posts p ON p.id = pc.post_id', [])) {
    const owner = r.p_user || r.c_user;
    for (const n of namesFrom(parseArr(r.images))) put(n, owner, 'contrib', r.post_id);
    for (const n of namesFrom(parseArr(r.videos))) put(n, owner, 'contrib', r.post_id);
    const covers = parseObj(r.video_covers);
    for (const k of Object.keys(covers)) {
      const n = nameOf(covers[k]);
      if (n) put(n, owner, 'contrib', r.post_id);
    }
  }
  /* 3) 记录本：images / attachments */
  for (const r of db.all('SELECT id, user_id, images, attachments FROM records', [])) {
    for (const n of namesFrom(parseArr(r.images))) put(n, r.user_id, 'record', r.id);
    for (const n of namesFrom(parseArr(r.attachments))) put(n, r.user_id, 'record', r.id);
  }
  /* 4) 头像 */
  for (const r of db.all("SELECT id, avatar FROM users WHERE avatar IS NOT NULL AND avatar != ''", [])) {
    const n = nameOf(r.avatar);
    if (n) put(n, r.id, 'avatar', r.id);
  }
  /* 5) 上传目录里仍没有归属的文件 */
  const dir = config.uploadDir;
  if (fs.existsSync(dir)) {
    let names = [];
    try { names = fs.readdirSync(dir); } catch { names = []; }
    for (const f of names) {
      if (!safeName(f)) continue;
      let st;
      try { st = fs.statSync(path.join(dir, f)); } catch { continue; }
      if (!st.isFile()) continue;
      if (db.get('SELECT 1 AS x FROM media_files WHERE name = ?', [f])) continue;
      const derived = /^(.*)\.(thumb|cover)\.jpg$/.exec(f);
      if (derived) {
        const main = db.get(
          "SELECT * FROM media_files WHERE name LIKE ? AND name NOT LIKE '%.thumb.jpg' AND name NOT LIKE '%.cover.jpg' LIMIT 1",
          [derived[1] + '.%'],
        );
        if (main) {
          put(f, main.owner_user_id, main.ref_type, main.ref_id);
          continue;
        }
      }
      put(f, 0, 'orphan', 0);
    }
  }
}

module.exports = { put, nameOf, namesFrom, assignContent, access, backfill };
