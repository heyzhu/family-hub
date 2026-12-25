/**
 * v5.4.0（M2/P1-3）回归：首屏聚合接口 /api/bootstrap + 图片缩略图（上传 / 回退 / 列表渲染）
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
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'fh-boot-test-'));
const PORT = 3233;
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

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082', 'hex');
const JPG_THUMB = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]), Buffer.from('JFIF-fake-thumbnail-bytes')]);

test('GET /api/bootstrap：一次返回首屏全部数据（管理员完整 / 非管理员不含敏感设置）', async () => {
  const reg = await req('POST', '/api/register', { body: { username: 'alice', display_name: '妈妈', password: 'secret123' } });
  assert.equal(reg.status, 201, JSON.stringify(reg.json));
  const cookie = cookieOf(reg);

  const boot = await req('GET', '/api/bootstrap', { cookie });
  assert.equal(boot.status, 200, JSON.stringify(boot.json));
  const b = boot.json;
  assert.equal(b.me.username, 'alice');
  assert.equal(b.me.is_admin, true);
  assert.match(String(b.version), /^\d+\.\d+\.\d+$/);
  assert.ok(b.settings && b.settings.siteName, '管理员应拿到完整设置');
  assert.ok(b.publicSettings && b.publicSettings.siteName, '公开设置始终存在');
  assert.equal(b.publicSettings.smtpUser, undefined, 'publicSettings 不应含发件邮箱等配置');
  assert.equal(b.publicSettings.smtpPass, undefined);
  assert.ok(Array.isArray(b.todos.todos));
  assert.ok(Array.isArray(b.posts));
  assert.ok(Array.isArray(b.records));
  assert.ok(Array.isArray(b.members) && b.members.length === 1);
  assert.ok(b.prefs && b.prefs.prefs && b.prefs.global);
  assert.ok(b.bills && Array.isArray(b.bills.categories.expense) && Array.isArray(b.bills.categories.income));
  assert.ok(b.homeMonth && Array.isArray(b.homeMonth.days));
  assert.match(String(b.homeDay.date), /^\d{4}-\d{2}-\d{2}$/);
  assert.ok(Array.isArray(b.homeDay.bills));
  assert.ok(b.wecom !== null, '管理员应带 wecom 状态');
  assert.ok(b.systemStatus && b.systemStatus.version === b.version);
  assert.ok(b.counts && typeof b.counts.todos === 'number' && typeof b.counts.posts === 'number');
  assert.equal(b.lastBackup, null, '还没备份过 → lastBackup 为 null');

  // 非管理员：公开设置、无 wecom / 无 reports / 无 lastBackup
  const open = await req('POST', '/api/settings', { cookie, body: { allowRegister: true } });
  assert.equal(open.status, 200);
  const regBob = await req('POST', '/api/register', { body: { username: 'bob', display_name: '爸爸', password: 'secret123' } });
  assert.equal(regBob.status, 201, JSON.stringify(regBob.json));
  const bob = cookieOf(regBob);
  const bb = (await req('GET', '/api/bootstrap', { cookie: bob })).json;
  assert.equal(bb.me.username, 'bob');
  assert.equal(bb.me.is_admin, false);
  assert.equal(bb.settings.smtpUser, undefined, '非管理员不得拿到发件配置');
  assert.equal(bb.settings.hasSmtpPass, undefined);
  assert.equal(bb.settings.siteName !== undefined, true, '非管理员的 settings 为公开部分');
  assert.equal(bb.wecom, null);
  assert.equal(bb.lastBackup, null);
  assert.equal(bb.bills.reports, null);

  // 未登录 → 401
  assert.equal((await req('GET', '/api/bootstrap')).status, 401);

  // 有了成功备份之后 lastBackup 有值
  const run = await req('POST', '/api/backup/run', { cookie, body: {} });
  assert.equal(run.status, 200);
  const b2 = (await req('GET', '/api/bootstrap', { cookie })).json;
  assert.ok(b2.lastBackup && b2.lastBackup.id === run.json.backup.id && b2.lastBackup.integrity === 'ok');
});

test('缩略图：随原图上传落 <id>.thumb.jpg；不存在的缩略图按 ?t= 回退原图', async () => {
  const login = await req('POST', '/api/login', { body: { username: 'alice', password: 'secret123' } });
  const cookie = cookieOf(login);
  assert.ok(cookie);

  // ① 带 thumbDataUrl 上传
  const up1 = await req('POST', '/api/upload', {
    cookie,
    body: {
      name: 'big.png',
      dataUrl: 'data:image/png;base64,' + PNG.toString('base64'),
      thumbDataUrl: 'data:image/jpeg;base64,' + JPG_THUMB.toString('base64'),
    },
  });
  assert.equal(up1.status, 201, JSON.stringify(up1.json));
  const p1 = up1.json.path;
  assert.match(p1, /^\/api\/media\/[A-Za-z0-9_-]+\.png$/);
  const id1 = p1.slice('/api/media/'.length).replace(/\.png$/, '');
  assert.equal(up1.json.thumb, `/api/media/${id1}.thumb.jpg`);

  const th = await req('GET', up1.json.thumb, { cookie });
  assert.equal(th.status, 200);
  assert.match(String(th.headers['content-type']), /image\/jpeg/);
  assert.deepEqual(th.buf, JPG_THUMB, '缩略图请求应返回缩略图本体');

  // ② 不带 thumbDataUrl（旧图 / 小图）→ .thumb.jpg?t=png 回退原图
  const up2 = await req('POST', '/api/upload', {
    cookie,
    body: { name: 'old.png', dataUrl: 'data:image/png;base64,' + PNG.toString('base64') },
  });
  assert.equal(up2.status, 201);
  assert.equal(up2.json.thumb, undefined);
  const id2 = up2.json.path.slice('/api/media/'.length).replace(/\.png$/, '');
  const fb = await req('GET', `/api/media/${id2}.thumb.jpg?t=png`, { cookie });
  assert.equal(fb.status, 200, '缩略图不存在时应回退原图');
  assert.deepEqual(fb.buf, PNG);

  // 没有 ?t= 或 t 非法 → 404；不存在的原图 → 404
  assert.equal((await req('GET', `/api/media/${id2}.thumb.jpg`, { cookie })).status, 404);
  assert.equal((await req('GET', `/api/media/${id2}.thumb.jpg?t=exe`, { cookie })).status, 404);
  assert.equal((await req('GET', `/api/media/${id2}.thumb.jpg?t=jpg`, { cookie })).status, 404);

  // ③ thumbDataUrl 不是 JPEG（用 PNG 冒充）→ 被忽略，不影响原图上传
  const up3 = await req('POST', '/api/upload', {
    cookie,
    body: {
      name: 'bad-thumb.png',
      dataUrl: 'data:image/png;base64,' + PNG.toString('base64'),
      thumbDataUrl: 'data:image/png;base64,' + PNG.toString('base64'),
    },
  });
  assert.equal(up3.status, 201);
  assert.equal(up3.json.thumb, undefined, '非 JPEG 缩略图应被忽略');
  assert.ok(up3.json.path);
});

test('前端：enterApp 只发 /api/bootstrap；列表图用 thumbUrl（3 处），灯箱仍用原图 data-src', () => {
  const app = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
  assert.ok(app.includes("const boot = await api('/api/bootstrap');"), 'enterApp 应调用 /api/bootstrap');
  assert.equal(app.includes('const jobs = [refreshMembers(), refreshTodos(), refreshPosts(), refreshRecords(), refreshPrefs()];'), false,
    'enterApp 不应再并发发旧的 10 个首屏请求');
  assert.ok(app.includes('function thumbUrl(p)'));
  assert.equal((app.match(/thumbUrl\(src\)/g) || []).length, 3, '动态卡片（移动/PC）与记录图片 3 处列表图应走缩略图');
  assert.equal((app.match(/data-src="\$\{esc\(src\)\}"/g) || []).length >= 3, true, '灯箱 data-src 仍为原图路径');
  assert.ok(app.includes('decoding="async"'));
  assert.ok(app.includes('makeThumbDataUrl(dataUrl)'), '上传时应生成 480px 缩略图');
  assert.ok(app.includes('thumbDataUrl'));
});
