/**
 * v5.4.0（M2/P1-1）回归：静态资源指纹 + 预压缩（brotli / gzip）
 *  - index.html 引用 8 个 <name>.<sha8>.<ext> 指纹名，不再同步引入 mediabunny
 *  - 指纹名响应 immutable 长缓存；原文件名仍可访问但只有 10 分钟缓存
 *  - 按 Accept-Encoding 优先 br，其次 gzip；ETag 带编码维度；HEAD 同样返回压缩后的长度；304 命中
 *  - 网关前缀下 meta fh-base 与指纹路径都带前缀
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'fh-static-test-'));
const PORT = 3232;
const BASE = `http://127.0.0.1:${PORT}`;
let child = null;
let serverLog = '';

function req(method, p, headers = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(BASE + p);
    const r = http.request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, buf: Buffer.concat(chunks) }));
    });
    r.on('error', reject);
    r.end();
  });
}

async function waitReady() {
  const deadline = Date.now() + 25000;
  while (Date.now() < deadline) {
    try {
      const r = await req('GET', '/api/config');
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
  };
  delete env.BASE_PATH;
  child = spawn(process.execPath, ['server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', (d) => { serverLog += d.toString(); });
  child.stderr.on('data', (d) => { serverLog += d.toString(); });
  assert.equal(await waitReady(), true, '服务未能启动：' + serverLog.slice(-800));
});

after(() => {
  try { if (child) child.kill(); } catch { /* 忽略 */ }
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* 忽略 */ }
});

test('index.html 引用指纹名；mediabunny 不再同步出现', async () => {
  const r = await req('GET', '/', { 'Accept-Encoding': 'identity' });
  assert.equal(r.status, 200);
  const html = r.buf.toString('utf8');
  assert.equal(/<script[^>]+mediabunny/.test(html), false, 'index.html 不应再同步加载 mediabunny');
  for (const ref of ['theme-boot', 'tokens', 'styles', 'ui', 'lunar', 'repeat', 'msg-tpl', 'app']) {
    const m = new RegExp('(?:src|href)="' + ref + '\\.([0-9a-f]{8})\\.(?:js|css)"').exec(html);
    assert.ok(m, `index.html 应引用 ${ref}.<sha8>.<ext>：` + html.match(/<script[^>]*>|<link[^>]*>/g).join(' '));
    // 指纹必须与源文件内容的 sha256 前 8 位一致
    const ext = ref === 'tokens' || ref === 'styles' || ref === 'ui' ? 'css' : 'js';
    const src = fs.readFileSync(path.join(ROOT, 'public', ref + '.' + ext));
    const h = crypto.createHash('sha256').update(src).digest('hex').slice(0, 8);
    assert.equal(m[1], h, ref + ' 的指纹应等于源文件 sha256 前 8 位');
  }
  assert.ok(html.includes('src="app.'), '应保留 <script src="app.<hash>.js">');
  assert.equal(html.includes('src="app.js"'), false);
});

test('指纹资源：immutable 长缓存、br 优先、gzip 次之、ETag 维度、304、HEAD', async () => {
  const html = (await req('GET', '/', { 'Accept-Encoding': 'identity' })).buf.toString('utf8');
  const appHash = /src="(app\.[0-9a-f]{8}\.js)"/.exec(html)[1];
  const appSrc = fs.readFileSync(path.join(ROOT, 'public', 'app.js'));

  // 原始文件仍可直接访问（测试/旧缓存兼容），但没有 immutable
  const plainOld = await req('GET', '/app.js', { 'Accept-Encoding': 'identity' });
  assert.equal(plainOld.status, 200);
  assert.equal(plainOld.buf.length, appSrc.length);
  assert.equal(/immutable/.test(String(plainOld.headers['cache-control'])), false);

  // 指纹名 → 源文件 + 强缓存（identity）
  const plain = await req('GET', '/' + appHash, { 'Accept-Encoding': 'identity' });
  assert.equal(plain.status, 200);
  assert.equal(plain.buf.length, appSrc.length);
  assert.match(String(plain.headers['cache-control']), /max-age=31536000/);
  assert.match(String(plain.headers['cache-control']), /immutable/);
  assert.match(String(plain.headers['content-type']), /javascript/);

  // br 优先
  const br = await req('GET', '/' + appHash, { 'Accept-Encoding': 'br, gzip' });
  assert.equal(br.headers['content-encoding'], 'br');
  assert.match(String(br.headers.vary), /accept-encoding/i);
  assert.match(String(br.headers.etag), /-br"$/);
  assert.equal(Number(br.headers['content-length']), br.buf.length);
  assert.ok(br.buf.length < appSrc.length * 0.5, 'br 应明显变小');
  assert.deepEqual(zlib.brotliDecompressSync(br.buf), appSrc);

  // 只声明 gzip → gzip（解压后与原文逐字节一致）
  const gz = await req('GET', '/' + appHash, { 'Accept-Encoding': 'gzip' });
  assert.equal(gz.headers['content-encoding'], 'gzip');
  assert.match(String(gz.headers.etag), /-gzip"$/);
  assert.deepEqual(zlib.gunzipSync(gz.buf), appSrc);
  assert.ok(gz.buf.length < appSrc.length * 0.6);

  // ETag 隔离：br 的 etag 去问 gzip → 不命中；带相同 etag + br → 304 无 body
  const c304 = await req('GET', '/' + appHash, { 'Accept-Encoding': 'br, gzip', 'If-None-Match': br.headers.etag });
  assert.equal(c304.status, 304);
  assert.equal(c304.buf.length, 0);
  const cMiss = await req('GET', '/' + appHash, { 'Accept-Encoding': 'gzip', 'If-None-Match': br.headers.etag });
  assert.equal(cMiss.status, 200);

  // HEAD：返回 br 的头部（压缩后的长度），但没有 body
  const head = await req('HEAD', '/' + appHash, { 'Accept-Encoding': 'br' });
  assert.equal(head.status, 200);
  assert.equal(head.headers['content-encoding'], 'br');
  assert.equal(Number(head.headers['content-length']), br.buf.length);
  assert.equal(head.buf.length, 0);

  // Range 请求不走压缩（回到 206 原始字节）
  const range = await req('GET', '/' + appHash, { 'Accept-Encoding': 'br, gzip', Range: 'bytes=0-99' });
  assert.equal(range.status, 206);
  assert.equal(range.headers['content-encoding'], undefined);
  assert.equal(range.buf.length, 100);

  // 编造的指纹名 → 404
  const bad = await req('GET', '/app.deadbeef.js');
  assert.equal(bad.status, 404);
});

test('index.html 自身走 br/gzip 且保持 no-cache；带网关前缀时 fh-base 与指纹路径都带前缀', async () => {
  const gz = await req('GET', '/', { 'Accept-Encoding': 'gzip' });
  assert.equal(gz.headers['content-encoding'], 'gzip');
  assert.equal(gz.headers['cache-control'], 'no-cache');
  const htmlGz = zlib.gunzipSync(gz.buf).toString('utf8');
  assert.ok(/src="app\.[0-9a-f]{8}\.js"/.test(htmlGz));

  const br = await req('GET', '/', { 'Accept-Encoding': 'br' });
  assert.equal(br.headers['content-encoding'], 'br');
  const htmlBr = zlib.brotliDecompressSync(br.buf).toString('utf8');
  assert.ok(/href="styles\.[0-9a-f]{8}\.css"/.test(htmlBr));

  // 网关前缀（autoBaseOf 识别 /app/familyhub）
  const gw = await req('GET', '/app/familyhub/', { 'Accept-Encoding': 'identity' });
  assert.equal(gw.status, 200);
  const html = gw.buf.toString('utf8');
  assert.ok(html.includes('<meta name="fh-base" content="/app/familyhub">'), '应注入 fh-base');
  const m = /src="\/app\/familyhub\/(app\.[0-9a-f]{8}\.js)"/.exec(html);
  assert.ok(m, '前缀下 app 指纹引用应带前缀');
  assert.ok(/href="\/app\/familyhub\/styles\.[0-9a-f]{8}\.css"/.test(html));

  // 前缀下的指纹资源同样可访问（回源映射不受前缀影响）
  const asset = await req('GET', '/app/familyhub/' + m[1], { 'Accept-Encoding': 'identity' });
  assert.equal(asset.status, 200);
  assert.equal(asset.buf.length, fs.statSync(path.join(ROOT, 'public', 'app.js')).size);
});
