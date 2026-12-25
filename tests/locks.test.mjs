/**
 * v5.5.0（M3/P2-4）单元测试：调度租约锁（src/locks.js）——抢占 / 占用 / 过期 / withLock 跳过 / 释放。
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
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'fh-locks-test-'));
process.env.DB_PATH = path.join(TMP, 'data', 'family.db');
process.env.UPLOAD_DIR = path.join(TMP, 'data', 'uploads');

const { db } = require(path.join(ROOT, 'src', 'db.js'));
const locks = require(path.join(ROOT, 'src', 'locks.js'));

after(() => {
  try { db.close(); } catch { /* 忽略 */ }
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* 忽略 */ }
});

test('tryAcquire：首次成功，持锁期间第二个调用抢不到，释放后可再抢', () => {
  locks.list();
  const o1 = locks.tryAcquire('job-a', 60000);
  assert.ok(o1, '首次应抢到');
  assert.equal(locks.tryAcquire('job-a', 60000), '', '未过期时第二个人抢不到');
  const other = locks.tryAcquire('job-b', 60000);
  assert.ok(other, '不同任务名互不影响');
  locks.release('job-a', o1);
  const o2 = locks.tryAcquire('job-a', 60000);
  assert.ok(o2, '释放后应能再次抢到');
  assert.notEqual(o2, o1, '每次租约的 owner 应不同');
  locks.release('job-a', o2);
  locks.release('job-b', other);
});

test('租约过期后可被抢占（locked_until <= now）', async () => {
  const o1 = locks.tryAcquire('job-exp', 1000);
  assert.ok(o1);
  assert.equal(locks.tryAcquire('job-exp', 1000), '', '刚抢到时被占用');
  // 直接把租约改成已过期（模拟时间流逝）
  db.run("UPDATE scheduler_locks SET locked_until = ? WHERE name = 'job-exp'", [new Date(Date.now() - 1000).toISOString()]);
  const o2 = locks.tryAcquire('job-exp', 60000);
  assert.ok(o2, '过期租约应可被抢占');
  locks.release('job-exp', o2);
  /* 旧 owner 的释放不会误删新租约：先抢回来再验证 */
  const o3 = locks.tryAcquire('job-exp', 60000);
  locks.release('job-exp', o1); // 旧 owner 释放 → 不匹配，不应删除
  assert.equal(locks.tryAcquire('job-exp', 60000), '', '旧 owner 的 release 不应删掉新租约');
  locks.release('job-exp', o3);
});

test('withLock：抢到才执行；被占用时返回 skipped（不执行 fn）', async () => {
  let runs = 0;
  const first = locks.tryAcquire('job-with', 60000);
  assert.ok(first);
  const skipped = await locks.withLock('job-with', 60000, async () => { runs++; return 'x'; });
  assert.equal(skipped.skipped, true);
  assert.equal(runs, 0, '被占用时不应执行 fn');
  locks.release('job-with', first);

  const ok = await locks.withLock('job-with', 60000, async () => { runs++; return 42; });
  assert.equal(ok.skipped, false);
  assert.equal(ok.out, 42);
  assert.equal(runs, 1);
  /* withLock 结束后自动释放 */
  const again = locks.tryAcquire('job-with', 60000);
  assert.ok(again, 'withLock 结束后应已释放');
  locks.release('job-with', again);

  /* fn 抛错也要释放锁 */
  await assert.rejects(() => locks.withLock('job-err', 60000, async () => { throw new Error('boom'); }), /boom/);
  const afterErr = locks.tryAcquire('job-err', 60000);
  assert.ok(afterErr, 'fn 抛错后锁应已释放');
  locks.release('job-err', afterErr);
});
