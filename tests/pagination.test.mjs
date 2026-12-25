/**
 * v5.4.0（M2/P1-4）回归：动态游标分页 / 搜索分页 / since 增量（无变化 < 1KB）；
 * records 与 todos 的 limit/offset 分页。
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
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'fh-page-test-'));
const PORT = 3234;
const BASE = `http://127.0.0.1:${PORT}`;
let child = null;
let serverLog = '';

function req(method, p, { body, headers, cookie } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(BASE + p);
    const h = { ...(headers || {}) };
    if (cookie) h.Cookie = cookie;
    let payload = null;
    if (body !== undefined) {
      payload = Buffer.from(JSON.stringify(body), 'utf8');
      h['Content-Type'] = 'application/json';
      h['Content-Length'] = payload.length;
    }
    const r = http.request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, method, headers: h }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        let json = null;
        try { json = JSON.parse(buf.toString('utf8')); } catch { /* 非 JSON */ }
        resolve({ status: res.statusCode, headers: res.headers, buf, json });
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

let cookie = '';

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
  const reg = await req('POST', '/api/register', { body: { username: 'alice', display_name: '妈妈', password: 'secret123' } });
  assert.equal(reg.status, 201, JSON.stringify(reg.json));
  cookie = cookieOf(reg);
});

after(() => {
  try { if (child) child.kill(); } catch { /* 忽略 */ }
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* 忽略 */ }
});

test('posts 游标分页：250 条能翻到底、不重不漏；搜索可搜到最老的一条', async () => {
  for (let i = 1; i <= 250; i++) {
    const content = i === 1 ? '最老的一条 zzz-oldest' : `批量动态 第${i}条 测试`;
    const r = await req('POST', '/api/posts', { cookie, body: { content } });
    assert.equal(r.status, 201, JSON.stringify(r.json));
  }

  // 第一页（默认 100）
  const first = await req('GET', '/api/posts', { cookie });
  assert.equal(first.status, 200);
  assert.equal(first.json.posts.length, 100);
  assert.equal(first.json.hasMore, true);
  assert.ok(first.json.nextBefore > 0);
  const seen = new Set(first.json.posts.map((p) => p.id));

  // 一直翻到底
  let before = first.json.nextBefore;
  let pages = 1;
  for (;;) {
    const r = await req('GET', `/api/posts?before=${before}&limit=100`, { cookie });
    assert.equal(r.status, 200);
    for (const p of r.json.posts) {
      assert.equal(seen.has(p.id), false, '翻页不应出现重复 id：' + p.id);
      seen.add(p.id);
    }
    pages++;
    if (!r.json.hasMore) break;
    before = r.json.nextBefore;
    assert.ok(pages < 10, '翻页次数异常');
  }
  assert.equal(seen.size, 250, '应能翻完全部 250 条');
  assert.equal(pages, 3, '250 条 / 每页 100 → 3 页');

  // 最老一条在最后一页
  const lastPage = seen;
  const old = await req('GET', '/api/posts?q=' + encodeURIComponent('zzz-oldest'), { cookie });
  assert.equal(old.status, 200);
  assert.equal(old.json.posts.length, 1, '搜索应能命中最老的一条');
  assert.equal(old.json.posts[0].content, '最老的一条 zzz-oldest');
  assert.ok(lastPage.has(old.json.posts[0].id));

  // 搜索分页：q=批量动态 → 249 条，limit=50 翻页累加 = 249、无重复
  const searchSeen = new Set();
  let b = 0;
  for (let guard = 0; guard < 12; guard++) {
    const r = await req('GET', `/api/posts?q=${encodeURIComponent('批量动态')}&limit=50` + (b ? `&before=${b}` : ''), { cookie });
    assert.equal(r.status, 200);
    for (const p of r.json.posts) {
      assert.equal(searchSeen.has(p.id), false);
      searchSeen.add(p.id);
    }
    if (!r.json.hasMore) break;
    b = r.json.nextBefore;
  }
  assert.equal(searchSeen.size, 249, '搜索分页应翻完全部 249 条匹配');

  // 越界 / 非法 before 不报错（忽略游标）
  const bad = await req('GET', '/api/posts?before=999999', { cookie });
  assert.equal(bad.status, 200);
  assert.equal(bad.json.posts.length, 100);

  /* since 增量：无变化时响应体 < 1KB 且 upToDate=true */
  const meta = await req('GET', '/api/posts?limit=1', { cookie });
  const since = meta.json.now;
  const none = await req('GET', '/api/posts?since=' + encodeURIComponent(since), { cookie });
  assert.equal(none.status, 200);
  assert.equal(none.json.upToDate, true);
  assert.deepEqual(none.json.posts, []);
  assert.ok(none.buf.length < 1024, `无变化时响应体应 < 1KB，实际 ${none.buf.length}`);

  // 新增一条之后，since 应不再 upToDate 且带回新内容
  await new Promise((r) => setTimeout(r, 15));
  const add = await req('POST', '/api/posts', { cookie, body: { content: '增量新增的一条' } });
  assert.equal(add.status, 201);
  const after = await req('GET', '/api/posts?since=' + encodeURIComponent(since), { cookie });
  assert.equal(after.status, 200);
  assert.equal(after.json.upToDate, false);
  assert.ok(after.json.changed >= 1);
  assert.ok(after.json.posts.some((p) => p.content === '增量新增的一条'));
});

test('records 与 todos 的 limit / offset 分页', async () => {
  for (let i = 1; i <= 15; i++) {
    const r = await req('POST', '/api/records', { cookie, body: { title: `记录第${i}条` } });
    assert.equal(r.status, 201, JSON.stringify(r.json));
    const t = await req('POST', '/api/todos', { cookie, body: { title: `待办第${i}条`, date: '2026-12-26' } });
    assert.equal(t.status, 201, JSON.stringify(t.json));
  }

  // records: limit 10 → 10 条 + hasMore；offset 10 → 5 条 + hasMore false
  const r1 = await req('GET', '/api/records?limit=10', { cookie });
  assert.equal(r1.status, 200);
  assert.equal(r1.json.records.length, 10);
  assert.equal(r1.json.hasMore, true);
  assert.equal(r1.json.limit, 10);
  const r2 = await req('GET', '/api/records?limit=10&offset=10', { cookie });
  assert.equal(r2.json.records.length, 5);
  assert.equal(r2.json.hasMore, false);
  const ridSet = new Set([...r1.json.records, ...r2.json.records].map((x) => x.id));
  assert.equal(ridSet.size, 15, 'records 两页合起来应恰好 15 条无重复');

  // todos: limit 10 → 10 条 + hasMore + total 15；offset 10 → 5 条 hasMore false
  const t1 = await req('GET', '/api/todos?limit=10', { cookie });
  assert.equal(t1.status, 200);
  assert.equal(t1.json.todos.length, 10);
  assert.equal(t1.json.total, 15);
  assert.equal(t1.json.hasMore, true);
  assert.equal(t1.json.limit, 10);
  const t2 = await req('GET', '/api/todos?limit=10&offset=10', { cookie });
  assert.equal(t2.json.todos.length, 5);
  assert.equal(t2.json.hasMore, false);
  const tidSet = new Set([...t1.json.todos, ...t2.json.todos].map((x) => x.id));
  assert.equal(tidSet.size, 15, 'todos 两页合起来应恰好 15 条无重复');

  // 默认不传 limit 时仍按旧行为一次最多 2000 / 1000（不会因为分页改动而只剩 10 条）
  const tAll = await req('GET', '/api/todos', { cookie });
  assert.equal(tAll.json.todos.length, 15);
  const rAll = await req('GET', '/api/records', { cookie });
  assert.equal(rAll.json.records.length, 15);
});
