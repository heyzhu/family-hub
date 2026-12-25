/**
 * v5.4.0（M2/P1-6）单元测试：认证核心（src/auth.js）—— scrypt 哈希/校验、登录退避、Cookie 解析容错。
 * 使用独立临时数据库（在 require 之前设置环境变量）。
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
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'fh-auth-test-'));
process.env.DB_PATH = path.join(TMP, 'data', 'family.db');
process.env.UPLOAD_DIR = path.join(TMP, 'data', 'uploads');
process.env.TRUST_PROXY = '0';

const config = require(path.join(ROOT, 'src', 'config.js'));
const auth = require(path.join(ROOT, 'src', 'auth.js'));
const { db } = require(path.join(ROOT, 'src', 'db.js'));

after(() => {
  try { db.close(); } catch { /* 忽略 */ }
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* 忽略 */ }
});

test('scrypt 哈希：格式 scrypt$…，加盐（两次不同），校验正确/错误/畸形输入', async () => {
  const h1 = await auth.hashPassword('secret123');
  const h2 = await auth.hashPassword('secret123');
  assert.match(h1, /^scrypt\$/);
  assert.ok(h1.length > 40, '哈希串应包含参数 + 盐 + 摘要');
  assert.notEqual(h1, h2, '同一密码两次哈希应不同（随机盐）');
  assert.equal(await auth.verifyPassword('secret123', h1), true);
  assert.equal(await auth.verifyPassword('wrongpass', h1), false);
  assert.equal(await auth.verifyPassword('', h1), false);
  assert.equal(await auth.verifyPassword('secret123', h2), true);
  assert.equal(await auth.verifyPassword('secret123', 'not-a-valid-hash'), false, '畸形哈希应返回 false 而不是抛错');
  assert.equal(await auth.verifyPassword('secret123', ''), false);
  assert.equal(await auth.verifyPassword('secret123', 'scrypt$16384$8$1$bad'), false);
});

test('登录退避：同用户名 + 同 IP 连续 5 次失败 → 第 6 次 429 LOGIN_LOCKED；换 IP 不受影响', async () => {
  config.allowRegister = true;
  auth.resetLoginFail();
  const reg = await auth.register({ username: 'locky', display_name: '锁头', password: 'secret123' });
  assert.equal(reg.username, 'locky');

  for (let i = 1; i <= 5; i++) {
    await assert.rejects(
      () => auth.login({ username: 'locky', password: 'badpass' }, '10.0.0.1'),
      (e) => e && e.status === 401,
      `第 ${i} 次应为 401`,
    );
  }
  await assert.rejects(
    () => auth.login({ username: 'locky', password: 'secret123' }, '10.0.0.1'),
    (e) => e && e.status === 429 && e.code === 'LOGIN_LOCKED',
    '第 6 次（即使密码正确）也应是 429 LOGIN_LOCKED',
  );
  /* 用户名大小写不影响分组键（统一小写） */
  await assert.rejects(
    () => auth.login({ username: 'LOCKY', password: 'secret123' }, '10.0.0.1'),
    (e) => e && e.status === 429,
  );
  /* 另一个 IP 的同一用户名不受这把锁影响 */
  const fromOther = await auth.login({ username: 'locky', password: 'secret123' }, '10.0.0.99');
  assert.equal(fromOther.username, 'locky');

  /* 清除失败计数后恢复 */
  auth.clearLoginFailFor('locky');
  const ok = await auth.login({ username: 'locky', password: 'secret123' }, '10.0.0.1');
  assert.equal(ok.username, 'locky');
});

test('Cookie 解析容错：畸形百分号编码按空值处理（不抛 URIError）', () => {
  const a = auth.parseCookies('fh_session=%E0%A4%A; other=ok%20x');
  assert.equal(a.fh_session, '', '畸形值应按空串处理（视同未登录）');
  assert.equal(a.other, 'ok x');
  const b = auth.parseCookies('fh_session=abc123; x=%E0%A4%A; y=1');
  assert.equal(b.fh_session, 'abc123');
  assert.equal(b.x, '');
  assert.equal(b.y, '1');
  assert.deepEqual({ ...auth.parseCookies('') }, {});
  assert.deepEqual({ ...auth.parseCookies('novalue; =x; k=') }, { k: '' });
  assert.equal(auth.cookieValue({ headers: { cookie: 'fh_session=%E0%A4%A' } }), '');
  assert.equal(auth.cookieValue({ headers: { cookie: 'fh_session=abc123' } }), 'abc123');
  assert.equal(auth.cookieValue({ headers: {} }), '');
});
