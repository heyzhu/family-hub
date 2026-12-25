/**
 * v5.5.0（M3/P2-4）回归：/api/health、审计日志 /api/audit、结构化 JSON 日志（按天文件）
 * 附带 P2-1 / P2-2 / P2-3 的静态契约断言（读屏 / 焦点 / 命令面板 / hash 路由 / 动效令牌 / muted 对比度）。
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
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'fh-p2-test-'));
const PORT = 3237;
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

test('GET /api/health：未登录可访问，只回状态（DB 可写 / 磁盘 / 最近备份 / 调度心跳 / 推送通道）', async () => {
  const r = await req('GET', '/api/health');
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const h = r.json;
  assert.equal(h.ok, true);
  assert.match(String(h.version), /^\d+\.\d+\.\d+$/);
  assert.equal(h.db.writable, true);
  assert.equal(typeof h.db.kind, 'string');
  assert.ok(typeof h.diskFreeMb === 'number');
  assert.equal(h.lastBackup, null, '新库还没备份过');
  for (const k of ['remind', 'notify', 'bills', 'backup']) {
    assert.ok(h.scheduler && typeof h.scheduler[k] === 'object' && h.scheduler[k] !== null, '缺少调度心跳 ' + k);
  }
  assert.equal(h.scheduler.backup.running, false);
  assert.ok(Array.isArray(h.push.configured));
  /* 不泄露敏感信息 */
  const text = r.buf.toString('utf8');
  assert.equal(/password|smtp_pass|smtp_user|smtp_host|secret|Bearer|@/.test(text), false,
    'health 不应包含密码/邮箱/令牌等明细：' + text.slice(0, 200));
});

test('审计日志：登录 / 设置 / 备份 / 成员启停都有记录；非管理员不可读', async () => {
  const reg = await req('POST', '/api/register', { body: { username: 'alice', display_name: '妈妈', password: 'secret123' } });
  assert.equal(reg.status, 201, JSON.stringify(reg.json));
  let alice = cookieOf(reg);
  assert.equal((await req('POST', '/api/logout', { cookie: alice })).status, 200);
  const login = await req('POST', '/api/login', { body: { username: 'alice', password: 'secret123' } });
  assert.equal(login.status, 200);
  alice = cookieOf(login);

  assert.equal((await req('POST', '/api/settings', { cookie: alice, body: { allowRegister: true } })).status, 200);
  const run = await req('POST', '/api/backup/run', { cookie: alice, body: {} });
  assert.equal(run.status, 200, JSON.stringify(run.json));
  const bkId = run.json.backup.id;

  // 备份之后 health 的 lastBackup 也跟上
  const h2 = (await req('GET', '/api/health')).json;
  assert.ok(h2.lastBackup && h2.lastBackup.id === bkId && h2.lastBackup.integrity === 'ok');
  assert.equal(h2.scheduler.backup.lastStatus, 'ok');

  // 成员停用 / 启用
  const regBob = await req('POST', '/api/register', { body: { username: 'bob', display_name: '爸爸', password: 'secret123' } });
  assert.equal(regBob.status, 201, JSON.stringify(regBob.json));
  const bobId = regBob.json.user.id;
  assert.equal((await req('DELETE', `/api/members/${bobId}`, { cookie: alice })).status, 200);
  assert.equal((await req('POST', `/api/members/${bobId}/enable`, { cookie: alice, body: {} })).status, 200);
  const bobLogin = await req('POST', '/api/login', { body: { username: 'bob', password: 'secret123' } });
  assert.equal(bobLogin.status, 200, JSON.stringify(bobLogin.json));
  const bob = cookieOf(bobLogin);

  // 审计：管理员可读，非管理员 403
  assert.equal((await req('GET', '/api/audit', { cookie: bob })).status, 403);
  const au = await req('GET', '/api/audit?limit=100', { cookie: alice });
  assert.equal(au.status, 200, JSON.stringify(au.json));
  const actions = (au.json.logs || []).map((x) => x.action);
  for (const need of ['register', 'login', 'settings.save', 'backup.run', 'member.disable', 'member.enable']) {
    assert.ok(actions.includes(need), `审计缺动作 ${need}；实际：${actions.join(',')}`);
  }
  const logRow = au.json.logs.find((x) => x.action === 'login' && x.username === 'alice');
  assert.ok(logRow, '应有 alice 的登录审计');
  assert.ok(logRow.at && logRow.ip, '审计行应带时间与来源 IP');

  // 备份恢复也记审计
  assert.equal((await req('POST', '/api/backup/restore', { cookie: alice, body: { id: bkId } })).status, 200);
  const relog = await req('POST', '/api/login', { body: { username: 'alice', password: 'secret123' } });
  const alice2 = cookieOf(relog);
  const au2 = await req('GET', '/api/audit?limit=100', { cookie: alice2 });
  assert.ok((au2.json.logs || []).some((x) => x.action === 'backup.restore'));
});

test('结构化 JSON 日志：按天文件存在，每行都是 JSON（含 ts / level / event）', () => {
  const logDir = path.join(TMP, 'data', 'logs');
  assert.equal(fs.existsSync(logDir), true, '日志目录应已创建：' + logDir);
  const files = fs.readdirSync(logDir).filter((f) => /^app-\d{4}-\d{2}-\d{2}\.log$/.test(f));
  assert.ok(files.length >= 1, '应有按天命名的日志文件');
  const lines = fs.readFileSync(path.join(logDir, files[0]), 'utf8').trim().split('\n').filter(Boolean);
  assert.ok(lines.length >= 1);
  let sawStart = false;
  for (const ln of lines) {
    const rec = JSON.parse(ln);
    assert.ok(rec.ts && rec.level && rec.event, '每行应为 {ts, level, event, ...}：' + ln);
    if (rec.event === 'server.start') {
      sawStart = true;
      assert.ok(rec.version && rec.port, 'server.start 应带 version / port');
    }
  }
  assert.equal(sawStart, true, '应包含 server.start 事件');
});

test('P2-1 / P2-2 / P2-3 静态契约：读屏属性、命令面板、hash 路由、View Transitions、动效令牌、muted 对比度 ≥ 4.5', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  const app = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
  const tokens = fs.readFileSync(path.join(ROOT, 'public', 'tokens.css'), 'utf8');
  const css = fs.readFileSync(path.join(ROOT, 'public', 'styles.css'), 'utf8');

  /* P2-1 */
  assert.match(html, /id="toast-root"[^>]*role="status"[^>]*aria-live="polite"/, 'toast 容器应有 role=status 与 aria-live=polite');
  assert.ok(app.includes("setAttribute('aria-current', 'page')") || app.includes('setAttribute(\'aria-current\''));
  assert.ok(app.includes('function openCommandPalette()'));
  assert.ok(app.includes('function focusPageSearch()'));
  assert.ok(app.includes('lastModalFocus'), '弹窗焦点归还');
  assert.ok(app.includes("e.key === 'Tab' && document.querySelector('#modal-layer')"), '弹窗 Tab 焦点陷阱');
  assert.ok(/if \(e\.key === 'Escape'\) \{[\s\S]{0,260}closeModal\(\)/.test(app), 'Esc 关闭弹窗（closeModal 保留草稿）');
  assert.match(css, /\.cmd-list\s*\{/, '命令面板样式');

  /* P2-2 */
  assert.ok(app.includes('function syncHash()'));
  assert.ok(app.includes('function applyHash()'));
  assert.ok(app.includes('function hashOfState()'));
  const hashMap = /const HASH_TAB = \{([^}]*)\}/.exec(app);
  assert.ok(hashMap, 'HASH_TAB 映射');
  for (const seg of ['home', 'todos', 'moments', 'records', 'bills', 'me']) {
    assert.ok(new RegExp('\\b' + seg + ':').test(hashMap[1]), 'hash 路由应包含 ' + seg);
  }
  assert.ok(app.includes("addEventListener('hashchange'"), 'hashchange 监听');
  assert.ok(app.includes('#/moments/'), '详情页 hash');
  assert.ok(app.includes('#/records/'), '记录详情 hash');

  /* P2-3 */
  assert.ok(app.includes('function withViewTransition'));
  assert.ok(app.includes('startViewTransition'));
  assert.ok(/toggleLike[\s\S]{0,1200}乐观更新/.test(app), '点赞乐观更新');
  assert.match(tokens, /--t-fast:\s*120ms;/);
  assert.match(tokens, /--t-base:\s*200ms;/);

  /* --muted 对比度 ≥ 4.5（四套主题各算一遍；断言不写死色值） */
  const lum = (hex) => {
    const n = hex.replace('#', '');
    const a = [0, 2, 4].map((i) => parseInt(n.slice(i, i + 2), 16) / 255)
      .map((v) => (v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)));
    return 0.2126 * a[0] + 0.7152 * a[1] + 0.0722 * a[2];
  };
  const ratio = (a, b) => { const x = lum(a); const y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
  for (const id of ['qinghe', 'paper', 'ocean', 'night']) {
    const start = tokens.indexOf(':root[data-theme="' + id + '"] {');
    assert.ok(start >= 0, 'tokens.css 缺主题块 ' + id);
    const block = tokens.slice(start, tokens.indexOf('\n}', start));
    const m = /--muted:\s*(#[0-9a-f]{6})/i.exec(block);
    const p = /--paper:\s*(#[0-9a-f]{6})/i.exec(block);
    assert.ok(m && p, id + ' 缺 --muted / --paper');
    const r = ratio(m[1], p[1]);
    assert.ok(r >= 4.5, `${id} 的 --muted ${m[1]} 在 ${p[1]} 上对比度 ${r.toFixed(2)} < 4.5`);
  }
});
