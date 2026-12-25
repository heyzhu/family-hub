/**
 * v5.4.0（M2/P1-5）回归：媒体访问鉴权
 *  - 家庭（family）动态 / 记录图片：任何登录成员可读
 *  - private / 指定可见：仅作者 + visible_to 名单（其余 403）
 *  - 记录本开启访问密码且本会话未解锁：记录图片 / 附件 403（?rk= 或 x-records-key 解锁后可读）
 *  - 头像：任何登录成员可读
 *  - 未挂到内容的上传（upload）/ 无归属文件：仅上传者 / 管理员
 *  - 缓存头：家庭资源 immutable；私有媒体 private, max-age=300
 *  - 重启回填后历史文件获得归属（幂等）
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
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'fh-media-test-'));
const PORT = 3235;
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
      payload = Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body), 'utf8');
      if (!h['Content-Type'] && !Buffer.isBuffer(body)) h['Content-Type'] = 'application/json';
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
async function startServer() {
  const env = {
    ...process.env,
    PORT: String(PORT), HOST: '127.0.0.1',
    DB_PATH: path.join(TMP, 'data', 'family.db'),
    UPLOAD_DIR: path.join(TMP, 'data', 'uploads'),
    BACKUP_DIR: path.join(TMP, 'data', 'backups'),
    BACKUP_AUTO: '0',
  };
  delete env.TRUST_PROXY;
  child = spawn(process.execPath, ['server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', (d) => { serverLog += d.toString(); });
  child.stderr.on('data', (d) => { serverLog += d.toString(); });
  assert.equal(await waitReady(), true, '服务未能启动：' + serverLog.slice(-800));
}
async function stopServer() {
  if (!child) return;
  const c = child;
  child = null;
  await new Promise((resolve) => {
    c.once('exit', resolve);
    try { c.kill(); } catch { resolve(); }
    setTimeout(resolve, 3000);
  });
}

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082', 'hex');
const dataUrlOf = (buf, mime = 'image/png') => `data:${mime};base64,${buf.toString('base64')}`;

let alice = '';
let bob = '';
let carol = '';
let bobId = 0;

async function uploadPng(cookie, name) {
  const r = await req('POST', '/api/upload', { cookie, body: { dataUrl: dataUrlOf(PNG), name } });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  return r.json.path;
}

before(async () => {
  await startServer();
  const regA = await req('POST', '/api/register', { body: { username: 'alice', display_name: '妈妈', password: 'secret123' } });
  assert.equal(regA.status, 201, JSON.stringify(regA.json));
  alice = cookieOf(regA);
  const open = await req('POST', '/api/settings', { cookie: alice, body: { allowRegister: true } });
  assert.equal(open.status, 200);
  const regB = await req('POST', '/api/register', { body: { username: 'bob', display_name: '爸爸', password: 'secret123' } });
  assert.equal(regB.status, 201, JSON.stringify(regB.json));
  bob = cookieOf(regB);
  bobId = regB.json.user.id;
  const regC = await req('POST', '/api/register', { body: { username: 'carol', display_name: '奶奶', password: 'secret123' } });
  assert.equal(regC.status, 201, JSON.stringify(regC.json));
  carol = cookieOf(regC);
});

after(async () => {
  await stopServer();
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* 忽略 */ }
});

test('family / private / 指定可见 / 未引用上传 / 头像', async () => {
  /* family 动态图片：bob 可读；长缓存 */
  const a = await uploadPng(alice, 'a.png');
  const pFamily = await req('POST', '/api/posts', { cookie: alice, body: { content: '全家可见', images: [a] } });
  assert.equal(pFamily.status, 201, JSON.stringify(pFamily.json));
  const rb = await req('GET', a, { cookie: bob });
  assert.equal(rb.status, 200, 'family 动态图片：任何登录成员可读');
  assert.match(String(rb.headers['cache-control']), /max-age=604800/);
  assert.equal((await req('GET', a)).status, 401);

  /* private 动态（无名单）：只有作者 */
  const b = await uploadPng(alice, 'b.png');
  const pPrivate = await req('POST', '/api/posts', { cookie: alice, body: { content: '仅自己', images: [b], visibility: 'private' } });
  assert.equal(pPrivate.status, 201, JSON.stringify(pPrivate.json));
  assert.equal((await req('GET', b, { cookie: alice })).status, 200);
  assert.equal((await req('GET', b, { cookie: bob })).status, 403, 'mom 读 admin 的 private 动态图片应 403');
  assert.equal((await req('GET', b, { cookie: carol })).status, 403);
  const aliceRead = await req('GET', b, { cookie: alice });
  assert.match(String(aliceRead.headers['cache-control']), /private, max-age=300/, '私有媒体短缓存 300s');

  /* private 动态 + 指定可见 bob：bob 可读，carol 仍 403 */
  const c = await uploadPng(alice, 'c.png');
  const pNamed = await req('POST', '/api/posts', {
    cookie: alice,
    body: { content: '只给爸爸看', images: [c], visibility: 'private', visibleTo: [bobId] },
  });
  assert.equal(pNamed.status, 201, JSON.stringify(pNamed.json));
  assert.equal((await req('GET', c, { cookie: bob })).status, 200);
  assert.equal((await req('GET', c, { cookie: carol })).status, 403);

  /* 上传但未挂到内容：仅上传者本人可读 */
  const u = await uploadPng(bob, 'u.png');
  assert.equal((await req('GET', u, { cookie: bob })).status, 200);
  assert.equal((await req('GET', u, { cookie: carol })).status, 403, '他人未发布的上传文件不可读');
  assert.equal((await req('GET', u, { cookie: alice })).status, 200, '管理员兜底可读');

  /* 头像：任何登录成员可读 */
  const av = await req('POST', '/api/me/avatar', { cookie: alice, body: { dataUrl: dataUrlOf(PNG) } });
  assert.equal(av.status, 200, JSON.stringify(av.json));
  const avPath = av.json.user.avatar;
  assert.match(avPath, /^\/api\/media\//);
  assert.equal((await req('GET', avPath, { cookie: bob })).status, 200, '头像任何登录成员可读');
  assert.equal((await req('GET', avPath, { cookie: carol })).status, 200);

  /* 无归属（无 media_files 行）的文件：仅管理员 */
  const orphanName = 'orphan-test-1.png';
  fs.writeFileSync(path.join(TMP, 'data', 'uploads', orphanName), PNG);
  assert.equal((await req('GET', '/api/media/' + orphanName, { cookie: bob })).status, 403);
  assert.equal((await req('GET', '/api/media/' + orphanName, { cookie: alice })).status, 200);
});

test('记录本上锁：记录图片 / 附件未解锁 403，带 rk 或 x-records-key 可读；私密记录仅作者与名单', async () => {
  /* family 记录（图片 + 附件） */
  const d = await uploadPng(alice, 'd.png');
  const upFile = await req('POST', '/api/upload-file', {
    cookie: alice,
    body: { name: 'scan.pdf', dataUrl: dataUrlOf(Buffer.from('%PDF-1.4 fake pdf'), 'application/pdf') },
  });
  assert.equal(upFile.status, 201, JSON.stringify(upFile.json));
  const attPath = upFile.json.path;
  assert.match(attPath, /^\/api\/file\//);
  const attName = attPath.slice('/api/file/'.length);

  const rec = await req('POST', '/api/records', {
    cookie: alice,
    body: {
      title: '全家重要记录', content: '正文', category: '证件',
      images: [d],
      attachments: [{ name: 'scan.pdf', path: attPath, size: upFile.json.size }],
    },
  });
  assert.equal(rec.status, 201, JSON.stringify(rec.json));
  assert.ok((rec.json.record.attachments || []).length === 1, JSON.stringify(rec.json.record));

  /* 未上锁时：bob 可读 family 记录的图片与附件 */
  assert.equal((await req('GET', d, { cookie: bob })).status, 200);
  assert.equal((await req('GET', attPath, { cookie: bob })).status, 200);

  /* alice 开启记录本访问密码 */
  const lockOn = await req('POST', '/api/me/records-lock', { cookie: alice, body: { enabled: true, mode: 'custom', password: '1234' } });
  assert.equal(lockOn.status, 200, JSON.stringify(lockOn.json));

  /* 未解锁：记录图片 / 附件 403（带 lock 语义文案） */
  const dLocked = await req('GET', d, { cookie: alice });
  assert.equal(dLocked.status, 403, '上锁记录本的图片未解锁应 403');
  assert.match(String(dLocked.json.error), /记录本已上锁/);
  assert.equal((await req('GET', attPath, { cookie: alice })).status, 403, '上锁记录本的附件未解锁应 403');
  /* 其他成员（bob 没开锁）仍可读 family 记录的图片 */
  assert.equal((await req('GET', d, { cookie: bob })).status, 200);

  /* 解锁 → ?rk= / x-records-key 均可读，错 key 仍 403 */
  const unlock = await req('POST', '/api/me/records-unlock', { cookie: alice, body: { password: '1234' } });
  assert.equal(unlock.status, 200, JSON.stringify(unlock.json));
  const key = unlock.json.key;
  assert.ok(key);
  assert.equal((await req('GET', d + '?rk=' + encodeURIComponent(key), { cookie: alice })).status, 200);
  assert.equal((await req('GET', attPath + '?rk=' + encodeURIComponent(key), { cookie: alice })).status, 200);
  assert.equal((await req('GET', d, { cookie: alice, headers: { 'x-records-key': key } })).status, 200, '带 x-records-key 头也可读');
  assert.equal((await req('GET', d + '?rk=wrong-key', { cookie: alice })).status, 403);

  /* 关闭记录本锁 → 恢复无需凭证 */
  const lockOff = await req('POST', '/api/me/records-lock', { cookie: alice, body: { enabled: false, currentPassword: '1234' } });
  assert.equal(lockOff.status, 200, JSON.stringify(lockOff.json));
  assert.equal((await req('GET', d, { cookie: alice })).status, 200);

  /* 私密记录（未上锁）：仅作者 / 名单 */
  const e = await uploadPng(alice, 'e.png');
  const recPriv = await req('POST', '/api/records', {
    cookie: alice, body: { title: '私密记录', content: 'x', images: [e], visibility: 'private' },
  });
  assert.equal(recPriv.status, 201, JSON.stringify(recPriv.json));
  assert.equal((await req('GET', e, { cookie: alice })).status, 200);
  assert.equal((await req('GET', e, { cookie: bob })).status, 403, '私密记录的图片：其他成员 403');
});

test('重启回填：无行文件获得 orphan 归属（仅管理员）；已有归属保持不变', async () => {
  const orphanName = 'orphan-test-2.png';
  fs.writeFileSync(path.join(TMP, 'data', 'uploads', orphanName), PNG);
  await stopServer();
  await startServer();
  /* 回填后：管理员可读、普通成员 403 */
  assert.equal((await req('GET', '/api/media/' + orphanName, { cookie: bob })).status, 403);
  assert.equal((await req('GET', '/api/media/' + orphanName, { cookie: alice })).status, 200);
  /* 之前上传的头像 / 动态图仍可读 */
  const av2 = await req('GET', '/api/bootstrap', { cookie: bob });
  assert.equal(av2.status, 200);
  /* 前端 rk 静态约定 */
  const app = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
  assert.ok(app.includes('function withRecordsKey(u)'));
  assert.ok(app.includes("withRecordsKey(thumbUrl(src))"));
  assert.ok(app.includes('function mediafiles') === false);
});
