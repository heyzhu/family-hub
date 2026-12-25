/**
 * v5.4.0（M2/P1-6）冒烟：启动临时实例，走一遍主链路
 *   注册 → 登录 → 建待办 → 发动态 → 评论 → 记账 → 建记录 → 备份（落盘）→ 改数据 → 恢复 → 复核。
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'fh-smoke-'));
const PORT = 3236;
const BASE = `http://127.0.0.1:${PORT}`;
let child = null;
let serverLog = '';

function req(method, p, { body, cookie } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(BASE + p);
    const headers = {};
    if (cookie) headers.Cookie = cookie;
    let payload = null;
    if (body !== undefined) {
      payload = Buffer.from(JSON.stringify(body), 'utf8');
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = payload.length;
    }
    const r = http.request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        let json = null;
        try { json = JSON.parse(buf.toString('utf8')); } catch { /* 非 JSON */ }
        resolve({ status: res.statusCode, headers: res.headers, json });
      });
    });
    r.on('error', reject);
    if (payload) r.write(payload);
    r.end();
  });
}
function cookieOf(res) {
  for (const c of (res.headers['set-cookie'] || [])) {
    const m = /(fh_session=[^;]*)/.exec(c);
    if (m) return m[1];
  }
  return '';
}
async function waitReady() {
  const deadline = Date.now() + 25000;
  while (Date.now() < deadline) {
    try { if ((await req('GET', '/api/config')).status === 200) return true; } catch { /* 未就绪 */ }
    await new Promise((r) => setTimeout(r, 150));
  }
  return false;
}

before(async () => {
  const env = {
    ...process.env,
    PORT: String(PORT), HOST: '127.0.0.1',
    DB_PATH: path.join(TMP, 'data', 'family.db'),
    UPLOAD_DIR: path.join(TMP, 'data', 'uploads'),
    BACKUP_DIR: path.join(TMP, 'data', 'backups'),
    BACKUP_AUTO: '0',
  };
  child = spawn(process.execPath, ['server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', (d) => { serverLog += d.toString(); });
  child.stderr.on('data', (d) => { serverLog += d.toString(); });
  assert.equal(await waitReady(), true, '服务未能启动：' + serverLog.slice(-800));
});
after(() => {
  try { if (child) child.kill(); } catch { /* 忽略 */ }
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* 忽略 */ }
});

test('注册 → 登录 → 待办 → 动态 → 评论 → 记账 → 记录 → 备份 → 恢复', async () => {
  /* 注册（首位自动管理员）→ 拿到会话 */
  const reg = await req('POST', '/api/register', {
    body: { username: 'smoke', display_name: '冒烟', password: 'secret123' },
  });
  assert.equal(reg.status, 201, JSON.stringify(reg.json));
  const first = cookieOf(reg);
  assert.ok(first);

  /* 退出后用密码重新登录 */
  assert.equal((await req('POST', '/api/logout', { cookie: first })).status, 200);
  const login = await req('POST', '/api/login', { body: { username: 'smoke', password: 'secret123' } });
  assert.equal(login.status, 200, JSON.stringify(login.json));
  const cookie = cookieOf(login);
  assert.ok(cookie);

  /* 待办（带重复规则与提前提醒） */
  const todo = await req('POST', '/api/todos', {
    cookie,
    body: { title: '冒烟待办', date: '2026-12-26', repeat: 'daily', remindAdvanceValue: 30, remindAdvanceUnit: 'minute' },
  });
  assert.equal(todo.status, 201, JSON.stringify(todo.json));
  assert.equal(todo.json.todo.repeatRule, 'daily');

  /* 动态 + 评论 + 回复 */
  const post = await req('POST', '/api/posts', { cookie, body: { content: '冒烟动态' } });
  assert.equal(post.status, 201);
  const postId = post.json.post.id;
  const c1 = await req('POST', '/api/comments', { cookie, body: { postId, content: '第一条评论' } });
  assert.equal(c1.status, 201);
  const c2 = await req('POST', '/api/comments', { cookie, body: { postId, content: '回复一下', parentId: c1.json.comment.id } });
  assert.equal(c2.status, 201);

  /* 记账 */
  const bill = await req('POST', '/api/bills', {
    cookie, body: { amount: 35.99, category: '餐饮', note: '午饭', spentOn: '2026-12-25' },
  });
  assert.equal(bill.status, 201, JSON.stringify(bill.json));

  /* 记录本 */
  const rec = await req('POST', '/api/records', { cookie, body: { title: '冒烟记录', content: '正文', category: '证件' } });
  assert.equal(rec.status, 201, JSON.stringify(rec.json));

  /* 备份（落盘）→ 校验 */
  const run = await req('POST', '/api/backup/run', { cookie, body: {} });
  assert.equal(run.status, 200, JSON.stringify(run.json));
  assert.equal(run.json.backup.status, 'ok');
  const bkId = run.json.backup.id;
  const ver = await req('POST', `/api/backup/verify/${bkId}`, { cookie, body: {} });
  assert.equal(ver.status, 200);
  assert.equal(ver.json.ok, true);

  /* 改数据：删掉待办、改动态 */
  assert.equal((await req('DELETE', `/api/todos/${todo.json.todo.id}`, { cookie })).status, 200);
  assert.equal((await req('PATCH', `/api/posts/${postId}`, { cookie, body: { content: '被改过的动态' } })).status, 200);

  /* 恢复备份 → 旧会话失效 → 重新登录复核 */
  const restored = await req('POST', '/api/backup/restore', { cookie, body: { id: bkId } });
  assert.equal(restored.status, 200, JSON.stringify(restored.json));
  assert.equal((await req('GET', '/api/me', { cookie })).status, 401);
  const login2 = await req('POST', '/api/login', { body: { username: 'smoke', password: 'secret123' } });
  const ck = cookieOf(login2);

  const todos = await req('GET', '/api/todos', { cookie: ck });
  assert.equal(todos.json.todos.length, 1);
  assert.equal(todos.json.todos[0].title, '冒烟待办');
  assert.equal(todos.json.todos[0].repeatRule, 'daily', '恢复后重复规则仍在');

  const posts = await req('GET', '/api/posts', { cookie: ck });
  assert.equal(posts.json.posts[0].content, '冒烟动态', '恢复后动态回到备份时');
  assert.ok(posts.json.posts[0].comments.some((c) => c.content === '回复一下' && c.replyToName), '恢复后回复关系仍在');

  const bills = await req('GET', '/api/bills?from=2026-12-01&to=2026-12-31', { cookie: ck });
  assert.equal((bills.json.bills || []).length, 1);
  assert.equal(bills.json.bills[0].amountCents, 3599);

  const records = await req('GET', '/api/records', { cookie: ck });
  assert.ok((records.json.records || []).some((r) => r.title === '冒烟记录'));

  /* 首屏聚合接口也正常 */
  const boot = await req('GET', '/api/bootstrap', { cookie: ck });
  assert.equal(boot.status, 200);
  assert.equal(boot.json.me.username, 'smoke');
});
