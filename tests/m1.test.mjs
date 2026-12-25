/**
 * M1（v5.3.0）HTTP 级回归 —— 启动真实服务进程，覆盖 P0-1 … P0-6 的可验证行为：
 *   P0-3 .cjs/.mjs MIME 与 gzip（HEAD / GET）
 *   P0-4 畸形 Cookie → 401（不是 500）
 *   P0-5 默认不信任 XFF（换 XFF 也锁）、frame-ancestors 默认 'self'
 *   P0-1/P0-2/P0-6 落盘备份 → 下载 tar → 改数据 → 按 id 恢复 / 归档恢复 → 字段不丢
 *   旧 JSON 通道（GET /api/backup、POST /api/restore）仍可用
 *   非管理员对备份接口 403
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import zlib from 'node:zlib';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'fh-m1-test-'));
const PORT = 3231;
const BASE = `http://127.0.0.1:${PORT}`;
let child = null;
let serverLog = '';

function rawReq(method, p, { body, headers, cookie } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(BASE + p);
    const h = { ...(headers || {}) };
    if (cookie) h.Cookie = cookie;
    let payload = null;
    if (body !== undefined) {
      if (Buffer.isBuffer(body)) payload = body;
      else if (typeof body === 'string') payload = Buffer.from(body, 'utf8');
      else {
        payload = Buffer.from(JSON.stringify(body), 'utf8');
        if (!h['Content-Type']) h['Content-Type'] = 'application/json';
      }
      h['Content-Length'] = payload.length;
    }
    const r = http.request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, method, headers: h }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        let json = null;
        try { json = JSON.parse(buf.toString('utf8')); } catch { /* 非 JSON 响应 */ }
        resolve({ status: res.statusCode, headers: res.headers, buf, json });
      });
    });
    r.on('error', reject);
    if (payload) r.write(payload);
    r.end();
  });
}

function cookieOf(res) {
  const list = res.headers['set-cookie'] || [];
  for (const c of list) {
    const m = /(fh_session=[^;]*)/.exec(c);
    if (m) return m[1];
  }
  return '';
}

async function waitReady() {
  const deadline = Date.now() + 25000;
  while (Date.now() < deadline) {
    try {
      const r = await rawReq('GET', '/api/config');
      if (r.status === 200) return true;
    } catch { /* 还没起来 */ }
    await new Promise((r) => setTimeout(r, 150));
  }
  return false;
}

before(async () => {
  const env = {
    ...process.env,
    PORT: String(PORT),
    HOST: '127.0.0.1',
    DB_PATH: path.join(TMP, 'data', 'family.db'),
    UPLOAD_DIR: path.join(TMP, 'data', 'uploads'),
    BACKUP_DIR: path.join(TMP, 'data', 'backups'),
    BACKUP_AUTO: '0',
    SESSION_TTL_HOURS: '24',
  };
  // 这几个必须「没有设置」才能验证默认值
  delete env.TRUST_PROXY;
  delete env.FRAME_ANCESTORS;
  delete env.BACKUP_TIME;
  child = spawn(process.execPath, ['server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', (d) => { serverLog += d.toString(); });
  child.stderr.on('data', (d) => { serverLog += d.toString(); });
  const ok = await waitReady();
  assert.equal(ok, true, '服务未能启动：' + serverLog.slice(-800));
});

after(() => {
  try { if (child) child.kill(); } catch { /* 忽略 */ }
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* 忽略 */ }
});

test('P0-3：.cjs 返回 text/javascript 且 gzip 压缩（HEAD 也能看到压缩后的体积）', async () => {
  const rel = '/vendor/mediabunny/mediabunny.min.cjs';
  const rawSize = fs.statSync(path.join(ROOT, 'public', 'vendor', 'mediabunny', 'mediabunny.min.cjs')).size;

  const head = await rawReq('HEAD', rel, { headers: { 'Accept-Encoding': 'gzip' } });
  assert.equal(head.status, 200);
  assert.match(String(head.headers['content-type']), /^text\/javascript/);
  assert.equal(head.headers['content-encoding'], 'gzip');
  const gzLen = Number(head.headers['content-length']);
  assert.ok(gzLen > 0 && gzLen < rawSize * 0.5, `gzip 后应明显变小：${gzLen} vs ${rawSize}`);

  const gz = await rawReq('GET', rel, { headers: { 'Accept-Encoding': 'gzip' } });
  assert.equal(gz.status, 200);
  assert.equal(gz.headers['content-encoding'], 'gzip');
  const plain = zlib.gunzipSync(gz.buf);
  assert.equal(plain.length, rawSize);
  assert.equal(plain.toString('utf8'), fs.readFileSync(path.join(ROOT, 'public', 'vendor', 'mediabunny', 'mediabunny.min.cjs'), 'utf8'));

  const id = await rawReq('GET', rel, { headers: { 'Accept-Encoding': 'identity' } });
  assert.match(String(id.headers['content-type']), /^text\/javascript/);
  assert.equal(id.headers['content-encoding'], undefined);
  assert.equal(id.buf.length, rawSize);
});

test('P0-4：畸形 Cookie 不会 500，按未登录处理返回 401', async () => {
  const r = await rawReq('GET', '/api/me', { headers: { Cookie: 'fh_session=%E0%A4%A' } });
  assert.equal(r.status, 401);
  // 同一请求带别的正常 cookie 也不受影响
  const r2 = await rawReq('GET', '/api/config', { headers: { Cookie: 'fh_session=%E0%A4%A; other=ok' } });
  assert.equal(r2.status, 200);
  assert.equal(/URIError/.test(serverLog), false, '服务端日志里不应出现 URIError');
});

test('P0-5：frame-ancestors 默认 self；默认不信任 X-Forwarded-For（换 XFF 照样锁）', async () => {
  const cfg = await rawReq('GET', '/api/config');
  const csp = String(cfg.headers['content-security-policy'] || '');
  assert.ok(csp.includes("frame-ancestors 'self'"), 'CSP 应默认 frame-ancestors \'self\'：' + csp);
  assert.equal(csp.includes('http: https:'), false);

  let last = null;
  for (let i = 1; i <= 6; i++) {
    last = await rawReq('POST', '/api/login', {
      headers: { 'X-Forwarded-For': `10.0.0.${i}` },
      body: { username: 'nobody_here', password: 'wrongpass' },
    });
    if (i < 6) assert.equal(last.status, 401, `第 ${i} 次应为 401（实际 ${last.status}）`);
  }
  assert.equal(last.status, 429, '伪造 6 个不同 XFF 后第 6 次仍应 429（默认不信任 XFF）');
});

test('P0-1/P0-2/P0-6：落盘备份、tar 流式下载、按 id 恢复、归档恢复、字段不丢、旧 JSON 兼容', async () => {
  /* 1) 注册管理员 */
  const reg = await rawReq('POST', '/api/register', {
    body: { username: 'alice', display_name: '妈妈', password: 'secret123' },
  });
  assert.equal(reg.status, 201, JSON.stringify(reg.json));
  let cookie = cookieOf(reg);
  assert.ok(cookie, '注册应签发会话 Cookie');

  /* 2) 造数据：daily 待办（含提前量）、图片 + 动态、评论 + 回复、点赞、记录、账单 */
  const todoRes = await rawReq('POST', '/api/todos', {
    cookie,
    body: {
      title: '每天吃维生素', date: '2026-12-25', repeat: 'daily',
      remindAdvanceValue: 30, remindAdvanceUnit: 'minute',
    },
  });
  assert.equal(todoRes.status, 201, JSON.stringify(todoRes.json));
  assert.equal(todoRes.json.todo.repeatRule, 'daily');
  const todoId = todoRes.json.todo.id;

  const pngHex = '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082';
  const up = await rawReq('POST', '/api/upload', {
    cookie,
    body: { dataUrl: 'data:image/png;base64,' + Buffer.from(pngHex, 'hex').toString('base64') },
  });
  assert.equal(up.status, 201, JSON.stringify(up.json));
  const imgPath = up.json.path;

  const postRes = await rawReq('POST', '/api/posts', {
    cookie,
    body: { content: '备份测试动态', images: [imgPath] },
  });
  assert.equal(postRes.status, 201, JSON.stringify(postRes.json));
  const postId = postRes.json.post.id;

  const c1 = await rawReq('POST', '/api/comments', { cookie, body: { postId, content: '顶层评论' } });
  assert.equal(c1.status, 201);
  const c2 = await rawReq('POST', '/api/comments', {
    cookie, body: { postId, content: '回复评论', parentId: c1.json.comment.id },
  });
  assert.equal(c2.status, 201);
  const like = await rawReq('POST', '/api/likes', { cookie, body: { postId, target: 'post' } });
  assert.equal(like.status, 200);

  const rec = await rawReq('POST', '/api/records', { cookie, body: { title: '房产证', content: '放在书架', category: '证件' } });
  assert.equal(rec.status, 201, JSON.stringify(rec.json));
  const bill = await rawReq('POST', '/api/bills', {
    cookie, body: { amount: 35.99, category: '餐饮', note: '晚饭', spentOn: '2026-12-25' },
  });
  assert.equal(bill.status, 201, JSON.stringify(bill.json));

  /* 3) 状态 → 立即备份 → 列表 → 校验 */
  const st0 = await rawReq('GET', '/api/backup/status', { cookie });
  assert.equal(st0.status, 200);
  assert.equal(st0.json.schedule.time, '03:30');
  assert.equal(st0.json.keep.daily, 7);

  const run = await rawReq('POST', '/api/backup/run', { cookie, body: {} });
  assert.equal(run.status, 200, JSON.stringify(run.json));
  const bk = run.json.backup;
  assert.equal(bk.status, 'ok');
  assert.equal(bk.integrity, 'ok');
  assert.ok(bk.totalBytes > 0);
  assert.equal(bk.uploadsFiles, 1);

  const list = await rawReq('GET', '/api/backup/list', { cookie });
  assert.equal(list.status, 200);
  assert.equal(list.json.backups[0].id, bk.id);

  const ver = await rawReq('POST', `/api/backup/verify/${bk.id}`, { cookie, body: {} });
  assert.equal(ver.status, 200);
  assert.equal(ver.json.ok, true);

  /* 4) 流式下载 tar：长度、类型、文件名 */
  const dl = await rawReq('GET', `/api/backup/download/${bk.id}`, { cookie });
  assert.equal(dl.status, 200, JSON.stringify(dl.json));
  assert.match(String(dl.headers['content-type']), /application\/x-tar/);
  assert.match(String(dl.headers['content-disposition']), /attachment; filename="family-hub-backup-.*\.tar"/);
  assert.equal(Number(dl.headers['content-length']), dl.buf.length);
  assert.ok(dl.buf.subarray(0, 512).toString('utf8').includes('meta.json'), 'tar 头应为 meta.json');
  const tarBuf = dl.buf;

  /* 5) 破坏数据：取消 daily 的重复、新增一条待办 */
  const patch = await rawReq('PATCH', `/api/todos/${todoId}`, { cookie, body: { repeat: '' } });
  assert.equal(patch.status, 200, JSON.stringify(patch.json));
  assert.equal(patch.json.todo.repeatRule, '');
  const extra = await rawReq('POST', '/api/todos', { cookie, body: { title: '备份之后新增' } });
  assert.equal(extra.status, 201);

  /* 6) 按服务器上的备份 id 恢复 → 字段回到备份时（repeatRule=daily 等） */
  const restored = await rawReq('POST', '/api/backup/restore', { cookie, body: { id: bk.id } });
  assert.equal(restored.status, 200, JSON.stringify(restored.json));
  assert.ok(restored.json.restored.todos >= 1);
  assert.equal(restored.json.restored.uploads, 1);

  // 恢复后旧会话全部失效
  assert.equal((await rawReq('GET', '/api/me', { cookie })).status, 401);
  const login2 = await rawReq('POST', '/api/login', { body: { username: 'alice', password: 'secret123' } });
  assert.equal(login2.status, 200, JSON.stringify(login2.json));
  cookie = cookieOf(login2);

  const listAfter = await rawReq('GET', '/api/todos', { cookie });
  const todosAfter = listAfter.json.todos;
  const daily = todosAfter.find((t) => t.id === todoId);
  assert.ok(daily, '恢复后原待办应还在');
  assert.equal(daily.repeatRule, 'daily', 'P0-1：repeat_rule 必须恢复');
  assert.equal(daily.advanceValue, 30, 'P0-1：提前提醒数值必须恢复');
  assert.equal(daily.advanceUnit, 'minute', 'P0-1：提前提醒单位必须恢复');
  assert.equal(todosAfter.some((t) => t.title === '备份之后新增'), false, '备份之后新增的待办应消失');

  const postsAfter = await rawReq('GET', '/api/posts', { cookie });
  const p0 = (postsAfter.json.posts || []).find((p) => p.id === postId);
  assert.ok(p0, '恢复后动态应还在');
  assert.equal(p0.images[0], imgPath);
  assert.equal(p0.likeCount, 1, 'P0-1：post_likes 必须恢复');
  const reply = (p0.comments || []).find((c) => c.id === c2.json.comment.id);
  assert.ok(reply && reply.parentId === c1.json.comment.id, 'P0-1：评论回复关系必须恢复');
  assert.equal(reply.replyToName, '妈妈');

  // uploads 仍可访问（需要登录 Cookie）
  const media = await rawReq('GET', imgPath, { cookie });
  assert.equal(media.status, 200);
  assert.ok(media.buf.length > 0);

  /* 7) 归档恢复：再改数据，用 tar 上传恢复 */
  const extra2 = await rawReq('POST', '/api/todos', { cookie, body: { title: '归档恢复前新增' } });
  assert.equal(extra2.status, 201);
  const upRes = await rawReq('POST', '/api/backup/restore-upload', {
    cookie,
    headers: { 'Content-Type': 'application/x-tar' },
    body: tarBuf,
  });
  assert.equal(upRes.status, 200, JSON.stringify(upRes.json));
  assert.ok(upRes.json.restored.todos >= 1);
  assert.equal((await rawReq('GET', '/api/me', { cookie })).status, 401);
  const login3 = await rawReq('POST', '/api/login', { body: { username: 'alice', password: 'secret123' } });
  cookie = cookieOf(login3);
  const t3 = await rawReq('GET', '/api/todos', { cookie });
  assert.equal(t3.json.todos.some((t) => t.title === '归档恢复前新增'), false);
  assert.equal(t3.json.todos.find((t) => t.id === todoId).repeatRule, 'daily');

  /* 8) 旧 JSON 通道：GET /api/backup 含 post_likes；POST /api/restore 仍可用 */
  const oldBk = await rawReq('GET', '/api/backup', { cookie });
  assert.equal(oldBk.status, 200);
  assert.equal(oldBk.json.format, 'family-hub-backup');
  assert.ok(Array.isArray(oldBk.json.tables.post_likes) && oldBk.json.tables.post_likes.length >= 1, '导出应包含 post_likes');
  assert.ok(oldBk.json.tables.todos[0].repeat_rule === 'daily');
  const trimmed = JSON.parse(JSON.stringify(oldBk.json));
  trimmed.tables.todos = trimmed.tables.todos.slice(0, 1);
  const oldRestore = await rawReq('POST', '/api/restore', { cookie, body: trimmed });
  assert.equal(oldRestore.status, 200, JSON.stringify(oldRestore.json));
  assert.equal(oldRestore.json.restored.todos, 1);
  assert.equal((await rawReq('GET', '/api/me', { cookie })).status, 401);

  /* 9) 权限：非管理员不能触达备份管理接口；不存在的 id 返回 404 */
  const login4 = await rawReq('POST', '/api/login', { body: { username: 'alice', password: 'secret123' } });
  cookie = cookieOf(login4);
  const open = await rawReq('POST', '/api/settings', { cookie, body: { allowRegister: true } });
  assert.equal(open.status, 200);
  const regBob = await rawReq('POST', '/api/register', {
    body: { username: 'bob', display_name: '爸爸', password: 'secret123' },
  });
  assert.equal(regBob.status, 201, JSON.stringify(regBob.json));
  const bobCookie = cookieOf(regBob);
  for (const [m, p, b] of [
    ['GET', '/api/backup/status', undefined],
    ['GET', '/api/backup/list', undefined],
    ['GET', `/api/backup/download/${bk.id}`, undefined],
    ['POST', '/api/backup/run', {}],
    ['POST', `/api/backup/verify/${bk.id}`, {}],
    ['POST', '/api/backup/restore', { id: bk.id }],
  ]) {
    const r = await rawReq(m, p, { cookie: bobCookie, body: b, headers: b ? undefined : undefined });
    assert.equal(r.status, 403, `非管理员 ${m} ${p} 应为 403，实际 ${r.status}`);
  }
  // 非管理员仍可走旧导出（403，与既有断言一致）
  assert.equal((await rawReq('GET', '/api/backup', { cookie: bobCookie })).status, 403);

  const missing = await rawReq('POST', '/api/backup/verify/bk-not-exist-000', { cookie, body: {} });
  assert.equal(missing.status, 404);
});
