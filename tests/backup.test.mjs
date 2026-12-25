/**
 * P0-1 回归：备份导出 → 恢复 逐表逐列对拍为 0。
 *
 * 运行：node --test tests/backup.test.mjs
 * 覆盖：全字段 todos（repeat_rule=daily 等）、带回复的评论、带封面的动态、
 *       共创封面与 updated_at、账单来源渠道、post_likes、uploads 原子替换、
 *       旧备份（缺表/缺列）兼容、恢复失败时原 uploads 不动。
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
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'fh-backup-test-'));
process.env.DB_PATH = path.join(TMP, 'data', 'family.db');
process.env.UPLOAD_DIR = path.join(TMP, 'data', 'uploads');
process.env.TRUST_PROXY = '0';

const dbmod = require(path.join(ROOT, 'src', 'db.js'));
const { db, exportAll, importAll, BACKUP_TABLES, UPLOAD_DIR } = dbmod;

const NOW = '2026-12-25T01:02:03.000Z';

function seedAll() {
  db.run(
    'INSERT INTO users (id, username, display_name, password_hash, is_admin, record_lock_enabled, record_lock_hash, '
    + 'notify_email, push_channel, push_fallback, avatar, theme, deleted, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    [1, 'alice', '妈妈', 'scrypt$fakehash', 1, 1, 'scrypt$lockhash', 'alice@example.com', 'feishu', 'mail',
      '/api/media/avatar.jpg', 'paper', 0, NOW]);
  db.run(
    'INSERT INTO users (id, username, display_name, password_hash, is_admin, created_at) VALUES (?,?,?,?,?,?)',
    [2, 'bob', '爸爸', 'scrypt$fakehash2', 0, NOW]);

  db.run(
    'INSERT INTO todos (id, user_id, owner_name, title, note, todo_date, start_time, end_time, location, participants, '
    + 'priority, repeat, repeat_rule, end_date, repeat_end_mode, repeat_end_date, repeat_end_count, repeat_sent_count, '
    + 'repeat_ended_at, done, remind, remind_advance_days, remind_advance_value, remind_advance_unit, remind_key, '
    + 'quick, record_id, urge_minutes, urge_last_at, urge_status, urge_count, urge_max_count, urge_window_start, '
    + 'urge_window_end, urge_start_at, urge_occ_date, reminded_at, visibility, visible_to, created_at, updated_at) '
    + 'VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    [1, 1, '妈妈', '每天吃维生素', '饭后一颗', '2026-12-25', '08:00', '08:10', '家里', '["妈妈","爸爸"]',
      'high', '', 'daily', '2027-12-31', 'count', '2027-06-30', 30, 2,
      '2026-12-20T00:00:00.000Z', 0, 1, 3, 30, 'minute', '2026-12-25',
      1, 7, 15, '2026-12-24T08:00:00.000Z', 'active', 2, 20, '08:00',
      '22:00', '09:00', '2026-12-25', null, 'private', ',2,', NOW, NOW]);
  db.run(
    'INSERT INTO todos (id, user_id, owner_name, title, todo_date, repeat) VALUES (?,?,?,?,?,?)',
    [2, 2, '爸爸', '一次性待办', '2026-12-26', '']);

  db.run(
    "INSERT INTO posts (id, user_id, owner_name, content, images, videos, video_covers, tags, visibility, visible_to, created_at, updated_at) "
    + "VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
    [1, 1, '妈妈', '今天做了蛋糕', '["/api/media/pic1.jpg"]', '["/api/media/clip.mp4"]',
      '{"\\/api\\/media\\/clip.mp4":"\\/api\\/media\\/clip.cover.jpg"}', '["美食","周末"]', 'family', '', NOW, NOW]);

  db.run(
    'INSERT INTO comments (id, post_id, user_id, owner_name, content, parent_id, reply_to_name, created_at) VALUES (?,?,?,?,?,?,?,?)',
    [1, 1, 2, '爸爸', '看起来真好吃', 0, '', NOW]);
  db.run(
    'INSERT INTO comments (id, post_id, user_id, owner_name, content, parent_id, reply_to_name, created_at) VALUES (?,?,?,?,?,?,?,?)',
    [2, 1, 1, '妈妈', '谢谢夸奖', 1, '爸爸', NOW]);

  db.run(
    'INSERT INTO post_contribs (id, post_id, user_id, owner_name, content, images, videos, video_covers, created_at, updated_at) '
    + 'VALUES (?,?,?,?,?,?,?,?,?,?)',
    [1, 1, 2, '爸爸', '我来加一张', '[]', '["/api/media/clip.mp4"]',
      '{"\\/api\\/media\\/clip.mp4":"\\/api\\/media\\/clip.cover.jpg"}', NOW, '2026-12-25T02:00:00.000Z']);

  db.run(
    'INSERT INTO records (id, user_id, owner_name, title, content, category, tags, images, attachments, content_json, pinned, '
    + 'archived, remind, remind_time, remind_advance_days, remind_channel, remind_at, reminded_at, visibility, visible_to, created_at, updated_at) '
    + 'VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    [1, 1, '妈妈', '房产证', '放在书架', '证件', '[]', '["/api/media/pic1.jpg"]',
      '[{"name":"扫描件.pdf","path":"/api/file/doc1.pdf","size":1234}]', '[{"type":"text","text":"放在书架"}]',
      1, 0, 1, '09:00', 2, 'wecom', '2026-12-30T01:00:00.000Z', '2026-12-20T01:00:00.000Z', 'private', ',2,', NOW, NOW]);

  db.run(
    'INSERT INTO bills (id, user_id, owner_name, kind, amount_cents, category, note, source, raw, spent_on, platform, source_channel, created_at, updated_at) '
    + 'VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    [1, 1, '妈妈', 'expense', 3599, '餐饮', '晚饭', 'ocr', '微信支付 35.99', '2026-12-25', '微信', 'wecom_image', NOW, NOW]);

  db.run('INSERT INTO bill_categories (id, kind, name, sort) VALUES (?,?,?,?)', [1, 'expense', '餐饮', 1]);
  db.run('INSERT INTO bill_budgets (category, amount_cents) VALUES (?,?)', ['餐饮', 200000]);
  db.run('INSERT INTO bill_chat (id, user_id, role, text, bill_id, created_at) VALUES (?,?,?,?,?,?)',
    [1, 1, 'user', '今天买菜 30 元', 1, NOW]);
  db.run('INSERT INTO ocr_usage (month, used) VALUES (?,?)', ['2026-12', 3]);
  db.run(
    'INSERT INTO ai_logs (id, created_at, user_id, action, model, images, prompt_tokens, completion_tokens, total_tokens, ok, error, duration_ms) '
    + 'VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
    [1, NOW, 1, 'ocr', 'qwen-vl-max', 1, 100, 20, 120, 1, '', 850]);
  db.run('INSERT INTO seen_marks (user_id, kind, seen_at) VALUES (?,?,?)', [1, 'post', NOW]);
  db.run('INSERT INTO user_prefs (user_id, key, value) VALUES (?,?,?)', [1, 'remind_enabled', '1']);
  db.run('INSERT INTO todo_done_marks (todo_id, occ_date, user_id, done_at) VALUES (?,?,?,?)',
    [1, '2026-12-24', 1, NOW]);

  db.run("INSERT INTO post_likes (id, post_id, user_id, target, target_id, created_at) VALUES (?,?,?,?,?,?)",
    [1, 1, 2, 'post', 1, NOW]);
  db.run("INSERT INTO post_likes (id, post_id, user_id, target, target_id, created_at) VALUES (?,?,?,?,?,?)",
    [2, 1, 2, 'comment', 1, NOW]);
  db.run("INSERT INTO post_likes (id, post_id, user_id, target, target_id, created_at) VALUES (?,?,?,?,?,?)",
    [3, 1, 1, 'post', 1, NOW]);

  fs.writeFileSync(path.join(UPLOAD_DIR, 'pic1.jpg'), Buffer.from('fake-jpeg-bytes-pic1'));
  fs.writeFileSync(path.join(UPLOAD_DIR, 'clip.cover.jpg'), Buffer.from('fake-jpeg-bytes-cover'));
}

/** 逐表逐行逐列对拍；有差异时指出表/行/列 */
function assertTablesEqual(actual, expected, label) {
  for (const [table] of BACKUP_TABLES) {
    const a = actual[table] || [];
    const e = expected[table] || [];
    assert.equal(a.length, e.length, `${label} 表 ${table} 行数不一致`);
    for (let i = 0; i < e.length; i++) {
      assert.deepEqual(Object.keys(a[i]).sort(), Object.keys(e[i]).sort(), `${label} 表 ${table} 第 ${i} 行列集合不一致`);
      for (const col of Object.keys(e[i])) {
        assert.deepEqual(a[i][col], e[i][col], `${label} 表 ${table} 第 ${i} 行 列 ${col} 不一致`);
      }
    }
  }
}

function uploadMap(payload) {
  const m = new Map();
  for (const f of payload.uploads || []) m.set(f.name, f.base64);
  return m;
}

after(() => {
  try { db.close(); } catch { /* 忽略 */ }
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* 忽略 */ }
});

test('exportAll → 破坏数据 → importAll：逐表逐列 diff 为 0', () => {
  seedAll();
  const before = exportAll();

  // 确认导出覆盖到 P0-1 点名的字段
  assert.equal(before.tables.todos[0].repeat_rule, 'daily');
  assert.equal(before.tables.todos[0].remind_advance_unit, 'minute');
  assert.equal(before.tables.todos[0].urge_status, 'active');
  assert.equal(before.tables.posts[0].video_covers.includes('clip.cover.jpg'), true);
  assert.equal(before.tables.comments[1].parent_id, 1);
  assert.equal(before.tables.comments[1].reply_to_name, '爸爸');
  assert.equal(before.tables.post_contribs[0].updated_at, '2026-12-25T02:00:00.000Z');
  assert.equal(before.tables.bills[0].source_channel, 'wecom_image');
  assert.equal(before.tables.post_likes.length, 3);

  // 破坏数据库与 uploads
  db.run('DELETE FROM post_likes');
  db.run("UPDATE todos SET repeat_rule = '', remind_advance_unit = 'day', urge_status = '' WHERE id = 1");
  db.run("UPDATE posts SET video_covers = '{}' WHERE id = 1");
  db.run("UPDATE comments SET parent_id = 0, reply_to_name = '' WHERE id = 2");
  db.run("UPDATE bills SET source_channel = '' WHERE id = 1");
  fs.rmSync(path.join(UPLOAD_DIR, 'pic1.jpg'));
  fs.writeFileSync(path.join(UPLOAD_DIR, 'stray-orphan.bin'), 'x');
  db.run('DELETE FROM users WHERE id = 2');

  const stats = importAll(before);
  assert.equal(stats.users, 2);
  assert.equal(stats.todos, 2);
  assert.equal(stats.posts, 1);
  assert.equal(stats.comments, 2);
  assert.equal(stats.uploads, 2);

  const after = exportAll();
  assertTablesEqual(after.tables, before.tables, '恢复后');
  assert.deepEqual(uploadMap(after), uploadMap(before));

  // uploads 原子替换后：临时目录已清理、多余的孤儿文件已消失
  assert.equal(fs.existsSync(path.join(path.dirname(UPLOAD_DIR), 'uploads.restore-tmp')), false);
  assert.equal(fs.existsSync(path.join(UPLOAD_DIR, 'stray-orphan.bin')), false);
  assert.equal(fs.readFileSync(path.join(UPLOAD_DIR, 'pic1.jpg'), 'utf8'), 'fake-jpeg-bytes-pic1');
});

test('旧备份兼容：缺表 / 缺列 / 未知列 不报错，新列取默认值，uploads 不动', () => {
  fs.writeFileSync(path.join(UPLOAD_DIR, 'keep-me.jpg'), 'keep');
  const oldPayload = {
    format: 'family-hub-backup',
    version: 1,
    exportedAt: '2025-01-01T00:00:00.000Z',
    tables: {
      users: [{
        id: 1, username: 'olduser', display_name: '旧用户', password_hash: 'scrypt$old', is_admin: 1,
        created_at: NOW, push_channel: 'auto',
      }],
      todos: [{
        id: 9, user_id: 1, owner_name: '旧用户', title: '旧待办', note: '', todo_date: '2026-01-01',
        start_time: '', end_time: '', location: '', participants: '[]', priority: 'normal', repeat: 'solar_weekly',
        done: 0, visibility: 'family', visible_to: '', created_at: NOW, updated_at: NOW,
        legacy_unknown_col: 'ignored',
      }],
      posts: [{
        id: 3, user_id: 1, owner_name: '旧用户', content: '旧动态', images: '[]', videos: '[]', tags: '[]',
        visibility: 'family', visible_to: '', created_at: NOW, updated_at: NOW,
      }],
      // 没有 post_likes / records / bills 等新表 → 跳过
    },
  };
  const out = importAll(oldPayload);
  assert.equal(out.users, 1);
  assert.equal(out.todos, 1);

  const u = db.get('SELECT * FROM users WHERE id = 1');
  assert.equal(u.push_channel, 'wecom');
  assert.equal(u.push_fallback, 'mail');
  assert.equal(u.theme, '');
  assert.equal(u.deleted, 0);

  const t = db.get('SELECT * FROM todos WHERE id = 9');
  assert.equal(t.repeat, 'solar_weekly');
  assert.equal(t.repeat_rule, '', '旧备份没有 repeat_rule → 列默认空串（读取回落到 repeat）');
  assert.equal(t.remind, 1);
  assert.equal(t.urge_max_count, 20);
  assert.equal(t.urge_window_start, '08:00');
  assert.equal(t.remind_advance_value, -1);
  assert.equal(t.remind_advance_unit, 'day');
  assert.equal(t.repeat_end_mode, 'never');
  assert.equal(t.visible_to, '');

  const p = db.get('SELECT * FROM posts WHERE id = 3');
  assert.equal(p.video_covers, '{}');
  assert.equal(p.visible_to, '');

  // 旧 payload 没有 uploads 字段 → 现有上传文件必须原样保留
  assert.equal(fs.existsSync(path.join(UPLOAD_DIR, 'keep-me.jpg')), true);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM post_likes').n, 0);
});

test('恢复失败（唯一约束冲突）：数据库回滚、原 uploads 不动、临时目录清理', () => {
  const before = exportAll();
  const bad = JSON.parse(JSON.stringify(before));
  // 多塞一个与 alice 重名的用户 → UNIQUE(username) 冲突，事务应整体回滚
  bad.tables.users.push({
    id: 3, username: 'olduser', display_name: '冒名', password_hash: 'x', is_admin: 0, created_at: NOW,
  });
  const usersBefore = db.get('SELECT COUNT(*) AS n FROM users').n;
  assert.throws(() => importAll(bad), /UNIQUE|constraint/i);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM users').n, usersBefore);
  assert.equal(db.get('SELECT username FROM users WHERE id = 1').username, 'olduser');
  assert.equal(fs.existsSync(path.join(path.dirname(UPLOAD_DIR), 'uploads.restore-tmp')), false);
  assert.equal(fs.existsSync(path.join(UPLOAD_DIR, 'keep-me.jpg')), true);
});
