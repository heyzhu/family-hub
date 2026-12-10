'use strict';
/**
 * 幂等键（v5.0.9 · 第 4 项：弱网 / 手机卡顿时不重复创建内容）
 *
 * ★ 问题是什么：手机卡顿时用户点了「保存」没反应，会再点一次；或者请求其实已经到服务端、
 *   只是响应慢/丢了，前端超时后重发一次。原来的接口没有任何「同一次提交」的识别，
 *   于是同一条待办 / 记录 / 动态 / 账单会被创建两遍。
 *
 * ★ 修法：前端每次「提交意图」生成一个随机键，随请求头 X-Idempotency-Key 带上；
 *   服务端按「用户 + 路径 + 键」记住这一次的**结果**，有效期内同样的键再来就直接回放，
 *   不再执行第二次创建。
 *
 * ★ 三个必须守住的点：
 *   1. **并发也要去重**。两个请求几乎同时到达时，第二个必须等第一个的结果，
 *      而不是各自创建一条 —— 所以缓存的是 Promise，不是结果。
 *   2. **失败不缓存**。处理函数抛错（校验不过、500）时立刻清掉这一条，
 *      用户改了内容再提交仍然能成功；否则一次手滑就会被永久锁死。
 *   3. **有 TTL、有上限**。家用场景，10 分钟足够覆盖「卡顿 → 重试」；
 *      条数封顶避免长期运行后内存无限增长。
 *
 * ★ 故意只用内存、不落库：进程重启后重放窗口消失，最坏结果是「重启那一瞬间的重复提交」没被拦住 ——
 *   概率极低，而落库要引入新表、迁移与备份格式变更，代价远大于收益。
 */

const TTL_MS = 10 * 60 * 1000;
const MAX_ENTRIES = 500;

/** key -> { exp, promise } */
const store = new Map();

/** 键必须是「看起来像随机串」的东西：太长会占内存，太短容易撞 */
function normalizeKey(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s || s.length > 80) return '';
  return /^[A-Za-z0-9._:-]+$/.test(s) ? s : '';
}

/** 清理过期条目；仍然超限就按插入顺序清掉最早的一半（Map 保序） */
function prune(now) {
  for (const [k, v] of store) {
    if (v.exp <= now) store.delete(k);
  }
  if (store.size <= MAX_ENTRIES) return;
  let n = Math.ceil(store.size / 2);
  for (const k of store.keys()) {
    if (n-- <= 0) break;
    store.delete(k);
  }
}

/**
 * 带幂等的执行：同一个 key 在 TTL 内只会真正执行一次 fn，其余请求回放同一个结果。
 * @param {string} scope 已经拼好用户与路径的完整键
 * @param {() => Promise<any>} fn 真正的业务处理
 */
function run(scope, fn) {
  const now = Date.now();
  const hit = store.get(scope);
  if (hit && hit.exp > now) return hit.promise;

  const promise = Promise.resolve().then(fn);
  const entry = { exp: now + TTL_MS, promise };
  store.set(scope, entry);
  /* 失败即作废：必须挂 catch，否则 promise 没人接会报 unhandledRejection */
  promise.catch(() => {
    if (store.get(scope) === entry) store.delete(scope);
  });
  prune(now);
  return promise;
}

/** 测试与排障用：当前缓存了多少条 */
function size() {
  return store.size;
}

/** 测试用：清空（仅测试调用） */
function reset() {
  store.clear();
}

module.exports = { run, normalizeKey, size, reset, TTL_MS, MAX_ENTRIES };
