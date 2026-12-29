/* ═══════════════════════════════════════════════════════════
   我们一家 · 前端逻辑
   纯原生 JS，无构建、无框架。
   数据以服务端为唯一来源：写入走「乐观更新 → 请求 → 回读校验」，
   读取走「12 秒轮询 + 切回页面立即刷新」。
   ═══════════════════════════════════════════════════════════ */
(function () {
  'use strict';

  /* ── DOM 小工具 ───────────────────────────────────────── */

  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => Array.prototype.slice.call((root || document).querySelectorAll(sel));

  /* ── 接口与资源的基址（v4.20.0，审查 S-1b）────────────────────────
     飞牛统一网关把应用挂在 /app/<appname> 下时，页面地址是
     https://域名:5666/app/familyhub/，而页面里所有 `/api/...` 都是**绝对路径**，
     浏览器会把它们打到网关根目录 —— 压根到不了应用，表现为「页面能开、数据全空」。
     server.js 配了 BASE_PATH 时会注入 `<meta name="fh-base" content="/app/familyhub">`。

     ★ 为什么是 meta 而不是内联 <script>：本服务的 CSP 是 `script-src 'self'`，
       内联脚本会被浏览器**静默拒绝执行**（index.html 里就写着这条规则）。
       v4.20.0 之前注入的正是内联脚本，所以这个变量其实一直是 undefined。
     ★ 读 meta 必须发生在 DOM 解析到 head 之后 —— app.js 是放在 </body> 前的
       外链脚本，执行时 head 一定已就绪，`document.querySelector` 能拿到。
     ★ 基址为空串时（端口模式，绝大多数部署）以下全是空操作，行为一字不变。 */
  const API_BASE = (() => {
    try {
      const m = document.querySelector('meta[name="fh-base"]');
      return m ? String(m.getAttribute('content') || '').replace(/\/+$/, '') : '';
    } catch { return ''; }
  })();

  /**
   * 站内资源地址（图片 / 视频封面 / 附件）→ 带前缀的可用地址。
   * 只处理以 `/` 开头的站内绝对路径：data: / blob: / 外链一律原样返回。
   * 库里存的永远是不带前缀的 `/api/media/xxx` —— 前缀只在**写进 DOM 那一刻**加，
   * 绝不回写数据库（否则编辑一次记录就会把前缀存进去，换部署方式后全失效）。
   */
  const assetUrl = (p) => {
    const s = String(p == null ? '' : p);
    return API_BASE && s.charAt(0) === '/' ? API_BASE + s : s;
  };

  /* v5.2.1 / v5.4.0（M2/P1-1）：Mediabunny（约 750KB）不再由 index.html 同步加载 ——
     改在选视频时按需加载（见 loadMediabunny）。它用 blob: URL 创建 worker 会被本站 CSP 拒绝，
     所以加载成功后再设 globalThis[Symbol.for('mediabunny:workerUrl')] 为同源 worker 文件。 */

  /* 站点名称：v1.8.0 起由管理员在「家庭设置」里自定义，值来自服务端（/api/config 与
     /api/settings 都会下发）。这里保留一份出厂默认值，用于「恢复默认」以及
     连上老服务端 / 接口失败时兜底 —— 名称再怎么样也不能变成空白标题。 */
  const DEFAULT_APP_NAME = '我们一家';
  let APP_NAME = DEFAULT_APP_NAME;

  /* ── 界面主题（v4.11.0）─────────────────────────────────────────────
     三套色板定义在 styles.css 的 :root[data-theme=...] 里，前端只负责：
       ① 把 <html data-theme> 换成用户选的那套（CSS 变量随之整页生效）
       ② 把选择存到服务端（跟着人走，换手机/换浏览器也一样）
       ③ 本地留一份缓存，让首屏在接口回来之前就是对的（避免闪一下默认色）

     ★ 为什么「本地缓存 + 服务端」两份而不是只留服务端：
       只留服务端 → 每次打开都先按默认色画一帧，再跳成用户主题（肉眼可见的闪）。
       只留本地   → 换设备就丢了，与「跟着人走」的要求冲突。
       两份并存时**以服务端为准**：/api/me 回来后无条件按它校正一次。 */
  const THEMES = ['qinghe', 'paper', 'ocean', 'night'];
  const DEFAULT_THEME = 'qinghe';
  const THEME_KEY = 'fh_theme';
  /* v6.6.0：四套色板换成用户从 10 套预览里选的第 1 / 3 / 6 / 10 套。
     ★ 键名（qinghe / paper / ocean / night）不动：它同时存在 users.theme、
       localStorage 与服务端白名单里，换键名只会带来迁移风险，用户看不到任何区别。
       paper 这一项是 address-bar 用的 --paper 值，必须与 tokens.css 里那套的 --paper 一致。 */
  const THEME_META = {
    qinghe: { name: '赭石', desc: '暖纸 · 深赭', paper: '#faf5f3' },
    paper: { name: '勃艮第', desc: '粉灰 · 酒红', paper: '#faf5f5' },
    ocean: { name: '靛青', desc: '冷白 · 靛蓝', paper: '#f4f6fb' },
    night: { name: '炭铜', desc: '炭黑 · 铜', paper: '#150e0c' },
  };
  /* v6.0.1：老版本存过 forest（青野），并到青禾 —— 旧值继续有效，落到同一套色板 */
  const THEME_ALIAS = { forest: 'qinghe' };

  /** 脏值一律回落到默认主题：宁可显示默认色，也不要整页没有变量可用 */
  function normalizeTheme(v) {
    let t = String(v == null ? '' : v).trim().toLowerCase();
    if (THEME_ALIAS[t]) t = THEME_ALIAS[t];
    return THEMES.includes(t) ? t : DEFAULT_THEME;
  }

  /**
   * 应用主题（纯本地，不发请求）。
   * @param {string} name 主题名
   * @param {boolean} [cache] 是否写入 localStorage（服务端校正时也要写，保持一致）
   */
  function applyTheme(name, cache) {
    const t = normalizeTheme(name);
    document.documentElement.setAttribute('data-theme', t);
    state.theme = t;
    // 手机浏览器的地址栏颜色跟着主题走，否则「奶油色页面 + 白地址栏」会割裂
    const meta = document.querySelector('#theme-color');
    if (meta) meta.setAttribute('content', THEME_META[t].paper);
    // v5.2.3：安卓壳的状态栏也跟随当前主题背景色（普通浏览器里没有 FhNative，直接跳过）
    try {
      if (window.FhNative && typeof window.FhNative.setStatusBarColor === 'function') {
        window.FhNative.setStatusBarColor(THEME_META[t].paper);
      }
    } catch { /* 非安卓壳忽略 */ }
    if (cache !== false) {
      try { localStorage.setItem(THEME_KEY, t); } catch { /* 隐私模式忽略 */ }
    }
    return t;
  }

  /** 点主题卡片：先换色（立刻有反馈），再存服务端；失败回滚并提示 */
  async function pickTheme(name) {
    const next = normalizeTheme(name);
    const prev = normalizeTheme(state.theme);
    if (next === prev) return;
    applyTheme(next);
    render();
    try {
      const out = await api('/api/me/theme', { method: 'POST', body: { theme: next } });
      if (out && out.user) state.me = Object.assign({}, state.me, out.user);
      render();
    } catch (err) {
      /* 回滚：界面上是 A、库里是 B 是最难解释的状态，宁可退回原来的 */
      applyTheme(prev);
      render();
      toast((err && err.message) || '主题保存失败，已恢复原来的主题', 'err');
    }
  }

const ESC_MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ESC_MAP[c]);

  const pad = (n) => String(n).padStart(2, '0');
  const dateKey = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  /** 下一个 10 分整点的 HH:MM（v6.0.5）。
   *  一句话待办的默认提醒时间用它：「现在 21 分 → 30 分」「34 分 → 40 分」。
   *  ★ 整 10 分也往后推一档（20:20 → 20:30）—— 取当前时刻的话，
   *    点保存的瞬间提醒就可能已经到点，看起来像「刚建好就过期了」。
   *  59 分时 setMinutes(60) 自己会进位成下一小时 :00，不用单独判断。 */
  function nextTenMinuteTime() {
    const d = new Date();
    d.setSeconds(0, 0);
    d.setMinutes(d.getMinutes() + (10 - (d.getMinutes() % 10)));
    return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }
  const todayKey = () => dateKey(new Date());

  /**
   * 相对时间文案。
   *
   * ★ v4.5.0 需求 3：判断「昨天」必须按**日历日**，不能按小时差。
   *   旧实现是 `diff < 172800e3 → 昨天`，看起来等价，实际差得远：
   *   前天 20:00 到今天 08:00 只隔 36 小时，会被说成「昨天」。
   *   于是「前天发的帖、昨天有人一起写」这个场景下，用户刷新后看到帖子
   *   写着「昨天」，就以为是共创把发布时间改掉了 —— 数据一直是好的，
   *   错的是这句文案。现在前天就是「前天」，昨天的共创也改不动它。
   */
  function fmtTime(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    const now = new Date();
    const diff = now.getTime() - d.getTime();
    const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
    const dayStart = (t) => new Date(t.getFullYear(), t.getMonth(), t.getDate()).getTime();
    const dayGap = Math.round((dayStart(now) - dayStart(d)) / 86400000);

    if (dayGap <= 0) {
      if (diff < 60e3) return '刚刚';
      if (diff < 3600e3) return `${Math.floor(diff / 60e3)} 分钟前`;
      return `${Math.floor(diff / 3600e3)} 小时前`;
    }
    if (dayGap === 1) return `昨天 ${hm}`;
    if (dayGap === 2) return `前天 ${hm}`;
    if (d.getFullYear() === now.getFullYear()) {
      return `${d.getMonth() + 1}月${d.getDate()}日 ${hm}`;
    }
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }

  function humanDate(key) {
    const [y, m, d] = key.split('-').map(Number);
    const t = new Date();
    const tKey = todayKey();
    const yKey = dateKey(new Date(t.getTime() - 86400e3));
    if (key === tKey) return '今天';
    if (key === yKey) return '昨天';
    return `${y}年${m}月${d}日`;
  }

  const WEEK_CN = ['日', '一', '二', '三', '四', '五', '六'];

  function avatarColor(name) {
    let h = 0;
    const s = String(name || '?');
    for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) % 360;
    return `hsl(${h}, 46%, 52%)`;
  }

  /* v5.0.0：**所有选人场景的唯一入口** —— 已停用成员不可见不可选。
     ★ /api/members 对管理员会返回停用的人（家庭成员页要能显示并启用），
       所以参与人 / 指定可见 / 企微映射 / 草稿候选等一律走这里过滤。
       历史内容里已存在的昵称不受影响（那是从 t.participants 读的，不是从 members）。 */
  function activeMembers() {
    return (state.members || []).filter((m) => m && !m.deleted);
  }

  /* 昵称 → 自定义头像路径。动态 / 评论里只带作者昵称，所以要靠这张表把头像找回来。
     每次成员或本人数据更新后由 refreshAvatarMap() 重建。 */
  let avatarMap = new Map();
  function refreshAvatarMap() {
    const m = new Map();
    const put = (u) => { if (u && u.display_name && u.avatar) m.set(u.display_name, u.avatar); };
    (state.members || []).forEach(put);
    put(state.me);
    avatarMap = m;
  }
  const avatarPathOf = (name) => avatarMap.get(String(name || '')) || '';

  /**
   * 头像：有自定义图片就显示图片，否则回退到「昵称首字 + 按名字生成的底色」。
   * 图片加载失败（文件被删等）时由全局 error 监听把它退回首字色块（见 bindAvatarFallback）。
   */
  const avatarHtml = (name, cls) => {
    const path = avatarPathOf(name);
    const initial = esc(String(name || '?').slice(0, 1));
    if (path) {
      return `<div class="avatar img ${cls || ''}" data-initial="${initial}" data-name="${esc(String(name || ''))}" ` +
        `style="background:${avatarColor(name)}"><img src="${esc(assetUrl(path))}" alt="" referrerpolicy="no-referrer"></div>`;
    }
    return `<div class="avatar ${cls || ''}" style="background:${avatarColor(name)}">${initial}</div>`;
  };

  /** 头像图片加载失败 → 就地把该节点还原成首字色块 */
  function bindAvatarFallback() {
    document.addEventListener('error', (e) => {
      const img = e.target;
      if (!img || img.tagName !== 'IMG') return;
      const box = img.closest ? img.closest('.avatar.img') : null;
      if (!box) return;
      box.classList.remove('img');
      box.textContent = box.getAttribute('data-initial') || '?';
    }, true);
  }

  /* ── Toast ────────────────────────────────────────────── */
  /** 成功类操作给一次极短触感（8ms）。
   *  ★ 只在 toast("ok") 里调 —— 不是每次点击都震：那是噪音，也会让人以为是震动坏了。
   *  iOS Safari 没有 navigator.vibrate，静默跳过；隐私模式里调用可能抛错，一并吞掉。 */
  function haptic(ms) {
    try { if (navigator.vibrate) navigator.vibrate(ms || 8); } catch { /* 忽略 */ }
  }

  function toast(message, kind) {
    if (kind === 'ok') haptic();
    const root = $('#toast-root');
    const el = document.createElement('div');
    el.className = 'toast' + (kind ? ' ' + kind : '');
    el.textContent = message;
    root.appendChild(el);
    setTimeout(() => el.remove(), kind === 'err' ? 3600 : 2000);
  }

  /* ── API ──────────────────────────────────────────────── */

  /** 记录本解锁凭证：存在 sessionStorage，关闭页面即失效（服务端逐一校验） */
  function recordsKey() {
    try { return sessionStorage.getItem('fh-records-key') || ''; } catch { return ''; }
  }

  /** v5.4.0（M2/P1-5）：记录本解锁后，图片 / 附件由浏览器的 <img>/<a> 直接请求，带不上 x-records-key 头 ——
      把解锁凭证作为 ?rk= 附在记录类媒体地址上（服务端 /api/media 与 /api/file 同样接受它）。
      未解锁（recordsKey 为空）或非 /api/media /api/file 地址时原样返回。 */
  function withRecordsKey(u) {
    const v = String(u == null ? '' : u);
    const k = recordsKey();
    if (!k) return v;
    /* v5.6.2：thumbUrl / assetUrl 产出的地址可能已经带上部署前缀（如 /app/familyhub/api/media/…），
       先剥掉前缀再判断，否则缩略图地址认不出是记录类媒体 → 锁定时 403、预览图全裂。 */
    const rel = (API_BASE && v.indexOf(API_BASE + '/api/') === 0) ? v.slice(API_BASE.length) : v;
    if (!/^\/api\/(media|file)\//.test(rel)) return v;
    if (/[?&]rk=/.test(v)) return v;
    return v + (v.includes('?') ? '&' : '?') + 'rk=' + encodeURIComponent(k);
  }

  /* ── 提交去重（v5.0.9 · 第 4 项：弱网 / 手机卡顿不重复创建）─────
     两个层次，缺一不可：
       ① **连点**：同一次提交还在飞行中时，再点一次不该再发一个请求 ——
          这里直接复用同一个 Promise，第二次点击等于「等第一次的结果」。
       ② **超时重试**：请求其实已经到服务端、只是响应慢或丢了，用户再点一次 ——
          这时前端无法知道服务端有没有创建过，只能带**同一个幂等键**让服务端回放首次结果。
     键的生命周期：意图开始时生成；**成功**或**服务端明确回了错误**后作废（那已经是下一次意图）；
     只有「网络层失败」（fetch 抛错，结果未知）时保留，供用户重试时复用。 */
  const inflightSubmits = new Map();   // 意图 → 正在飞行的 Promise
  const idemKeys = new Map();          // 意图 → 幂等键

  function newIdemKey() {
    try {
      if (window.crypto && typeof window.crypto.randomUUID === 'function') return window.crypto.randomUUID();
    } catch { /* 老浏览器没有 randomUUID，走下面的拼串 */ }
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
  }

  /** 这个提交意图当前是否正在飞行（调用方用它跳过重复的收尾动作） */
  function isSubmitting(scope) {
    return inflightSubmits.has(scope);
  }

  /* 一次提交要发**多个**请求时（批量入账），上面的 inflight 只能管住单条请求，
     所以再给一个显式的「整段动作」锁：begin 返回 false 就说明上一击还没跑完。 */
  const submitLocks = new Set();
  function beginSubmit(scope) {
    if (submitLocks.has(scope)) return false;
    submitLocks.add(scope);
    return true;
  }
  function endSubmit(scope) {
    submitLocks.delete(scope);
  }

  /* ── 提交按钮置忙（v5.1.1 · 需求 1）──────────────────────────
     弱网 / 手机卡顿时，点一下没有反应就会连点几下。后端靠幂等键 + inflight 复用
     已经不会重复建，但**界面上**必须当场给出「已经收到了」的反馈，否则用户只会
     点得更狠。所以：写请求发出前把这颗按钮禁用 + 转圈，请求结束（成功或失败）恢复。
     ★ 认领是「一次性」的：一次点击只会挂住一颗按钮，避免多点几下之后几个按钮
       一起转圈；认领后立刻把记录清空。
     ★ 勾选 / 点赞 / 折叠 / 切页签这类「点了就该立刻见效果」的动作跳过（BUSY_SKIP），
       它们本来就快，加禁用只会让快速连勾变钝。 */
  const BUSY_SKIP = /(?:^|-)toggle$|^post-like|like$|fold$|^theme-pick$|^pick-|^seg-|^tab-/;
  const BTN_MIN_BUSY = 350;      // 最短可见时长：快到瞬时的请求也不让转圈闪一下就没
  let pendingClick = null;       // { el, at } —— 最近一次点击的控件，等写请求来认领

  function isWriteOpt(o) {
    const m = o && o.method ? String(o.method).toUpperCase() : 'GET';
    return m !== 'GET' && m !== 'HEAD';
  }

  /** 取走「刚点的那颗按钮」；不符合条件（太旧、已离屏、在跳过名单里）就当没有 */
  function claimClickBtn() {
    const p = pendingClick;
    if (!p) return null;
    pendingClick = null;                     // 一次点击只认领一颗
    if (!p.el || !p.el.isConnected) return null;
    if (Date.now() - p.at > 1500) return null;   // 早就点完了，别张冠李戴
    const act = (p.el.dataset && p.el.dataset.act) || '';
    if (BUSY_SKIP.test(act)) return null;
    return p.el;
  }

  function markBusy(el, on, immediate) {
    if (!el) return;
    if (on) {
      if (el.dataset.busy === '1') return;
      el._busyAt = Date.now();
      el._busyWasDisabled = !!el.disabled;
      el.dataset.busy = '1';
      el.setAttribute('aria-busy', 'true');
      if ('disabled' in el) el.disabled = true;
      return;
    }
    const restore = () => {
      if (!el) return;
      delete el.dataset.busy;
      el.removeAttribute('aria-busy');
      if ('disabled' in el) el.disabled = !!el._busyWasDisabled;
    };
    /* v5.1.1：失败时**立刻**恢复 —— 用户多半是要马上重试（输错密码、网断了），
       让他再等 350ms 只是白等。成功则保一个最短时长，免得快到看不见的请求闪一下。 */
    if (immediate) { restore(); return; }
    const wait = Math.max(0, BTN_MIN_BUSY - (Date.now() - (el._busyAt || 0)));
    if (wait) setTimeout(restore, wait); else restore();
  }

  async function api(path, options) {
    const opts = options || {};
    const scope = opts.idem || '';
    /* v5.1.1（需求 1）：写请求发出前认领刚点的那颗按钮 → 禁用 + 转圈 */
    const btn = isWriteOpt(opts) ? claimClickBtn() : null;
    if (btn) markBusy(btn, true);
    if (scope && inflightSubmits.has(scope)) {
      /* 同一意图已经在飞：第二次点击等于「等第一次的结果」，但它自己那颗按钮也要转 */
      const flying = inflightSubmits.get(scope);
      if (btn) { flying.then(() => markBusy(btn, false), () => markBusy(btn, false, true)); }
      return flying;
    }
    const headers = opts.body !== undefined ? { 'Content-Type': 'application/json' } : {};
    const rk = recordsKey();
    if (rk) headers['x-records-key'] = rk;
    if (scope) {
      let key = idemKeys.get(scope);
      if (!key) { key = newIdemKey(); idemKeys.set(scope, key); }
      headers['X-Idempotency-Key'] = key;
    }
    /* ★ API_BASE：网关模式下接口必须带前缀（v4.20.0，审查 S-1b）。
       所有请求都从这一个出口发出去 —— 新增接口不必再关心部署形态。 */
    const req = (async () => {
      const res = await fetch(API_BASE + path, {
        method: opts.method || 'GET',
        headers,
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
        credentials: 'same-origin',
        cache: 'no-store',
      });
      const text = await res.text();
      let data = null;
      if (text) { try { data = JSON.parse(text); } catch { data = null; } }
      if (!res.ok) {
        /* 服务端明确回了错：这次意图确定没成功，键作废，下一次点击重新生成 */
        if (scope) idemKeys.delete(scope);
        const err = new Error((data && data.error) || `请求失败（${res.status}）`);
        err.status = res.status;
        err.data = data;
        throw err;
      }
      if (scope) idemKeys.delete(scope);   // 成功：意图已完成
      return data;
    })();
    if (scope) {
      inflightSubmits.set(scope, req);
      const done = () => { if (inflightSubmits.get(scope) === req) inflightSubmits.delete(scope); };
      req.then(done, done);
    }
    /* v5.1.1：无论成功失败都把按钮解除忙碌 —— 失败也要能再点一次 */
    if (btn) { req.then(() => markBusy(btn, false), () => markBusy(btn, false, true)); }
    return req;
  }

  /* ── 带进度的上传（v2.0.0，需求 6） ──────────────────────
     ★ 为什么单独开一条通道：`fetch` 至今没有暴露「上传进度」的标准做法
       （ReadableStream 的 duplex 只在部分浏览器可用，且拿不到已发送字节数）。
       `XMLHttpRequest.upload.onprogress` 是唯一稳定可靠的路子。
       其余请求继续走上面的 fetch —— 不为了一件小事把整套网络层换掉。 */
  function xhrUpload(path, body, onProgress, idemScope) {
    /* v5.0.9（第 4 项）：上传同样带幂等键 —— 卡顿时同一张图被传两遍会白占两份磁盘，
       而文件名由服务端生成、内容一模一样，回放同一个地址没有任何副作用。 */
    const scope = idemScope || '';
    const btn = claimClickBtn();               // v5.1.1：上传同样置忙
    if (btn) markBusy(btn, true);
    if (scope && inflightSubmits.has(scope)) {
      const flying = inflightSubmits.get(scope);
      if (btn) { flying.then(() => markBusy(btn, false), () => markBusy(btn, false, true)); }
      return flying;
    }
    let key = '';
    if (scope) {
      key = idemKeys.get(scope) || newIdemKey();
      idemKeys.set(scope, key);
    }
    const req = new Promise((resolve, reject) => {
      let xhr = null;
      try { xhr = new XMLHttpRequest(); } catch { reject(new Error('当前浏览器不支持上传进度')); return; }
      xhr.open('POST', API_BASE + path, true);
      xhr.setRequestHeader('Content-Type', 'application/json');
      if (key) xhr.setRequestHeader('X-Idempotency-Key', key);
      const rk = recordsKey();
      if (rk) xhr.setRequestHeader('x-records-key', rk);
      xhr.upload.onprogress = (ev) => {
        if (onProgress && ev.lengthComputable && ev.total) onProgress(ev.loaded / ev.total);
      };
      xhr.onload = () => {
        let data = null;
        try { data = JSON.parse(xhr.responseText || 'null'); } catch { data = null; }
        if (xhr.status >= 200 && xhr.status < 300) {
          if (scope) idemKeys.delete(scope);          // 成功：这次意图已完成
          resolve(data);
          return;
        }
        if (scope) idemKeys.delete(scope);            // 服务端明确回了错：键作废
        /* v5.2.2：网关（飞牛统一网关 / Nginx）返回的 413 是 HTML，不是 JSON。
           旧代码只能显示「上传失败（413）」，用户完全不知道该做什么；
           这里把纯文本剥出来，并为 413 补上可执行的说明。 */
        const text = String(xhr.responseText || '');
        const plain = text.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 180);
        let msg = (data && data.error) || '';
        if (!msg && xhr.status === 413) {
          msg = '请求体被服务器或网关拒绝（HTTP 413）：视频体积超过了网关允许的上传大小。请压缩视频后再试，或让管理员调大网关的 client_max_body_size';
        } else if (!msg && plain) {
          msg = `服务器返回：${plain}`;
        } else if (!msg) {
          msg = `上传失败（HTTP ${xhr.status}）`;
        }
        const err = new Error(msg);
        err.status = xhr.status;
        err.data = data;
        reject(err);
      };
      /* 网络层失败（结果未知）时**保留**幂等键：用户重试时服务端能回放，不会传第二遍 */
      xhr.onerror = () => reject(new Error('网络中断，上传失败'));
      xhr.ontimeout = () => reject(new Error('上传超时'));
      xhr.onabort = () => reject(new Error('上传已取消'));
      xhr.send(JSON.stringify(body));
    });
    if (scope) {
      inflightSubmits.set(scope, req);
      const done = () => { if (inflightSubmits.get(scope) === req) inflightSubmits.delete(scope); };
      req.then(done, done);
    }
    /* v5.1.1：无论成功失败都把按钮解除忙碌 —— 失败也要能再点一次 */
    if (btn) { req.then(() => markBusy(btn, false), () => markBusy(btn, false, true)); }
    return req;
  }

  /**
   * 上传进度面板（浮在屏幕下方的一条）。返回控制器 —— 用完**必须** done()/fail()，
   * 否则那一条会一直挂在屏幕上，看起来像卡死了。
   */
  /**
   * 带进度条的操作浮层。
   * v4.3.1 需求 4：`opts.tick` 打开后标签会实时跟一个「· 已用 Ns」——
   *   截图识别是长耗时操作（模型侧 5~15s 很正常），进度条不动又没秒数，
   *   用户最容易当成「卡死了」而反复点。同一次请求耗时不变，但等待是「可见」的。
   */
  function progressPanel(label, opts) {
    const root = $('#toast-root');
    const el = document.createElement('div');
    el.className = 'uprog';
    el.innerHTML = `<div class="uprog-top"><span class="uprog-label">${esc(label)}</span>` +
      `<span class="uprog-pct">0%</span></div><div class="uprog-bar"><i></i></div>`;
    root.appendChild(el);
    const pctEl = el.querySelector('.uprog-pct');
    const labelEl = el.querySelector('.uprog-label');
    const barEl = el.querySelector('.uprog-bar > i');
    let shown = 0;
    let closed = false;
    let base = label;
    let secs = 0;
    const paint = () => { labelEl.textContent = (opts && opts.tick && secs) ? `${base} · 已用 ${secs}s` : base; };
    let timer = opts && opts.tick ? setInterval(() => { secs++; paint(); }, 1000) : null;
    const stopTimer = () => { if (timer) { clearInterval(timer); timer = null; } };
    const close = (kind, text, delay) => {
      if (closed) return;
      closed = true;
      stopTimer();                       // ★ 不停表的话，节点已移除还在被改（而且计时器会泄漏）
      el.classList.add(kind);
      if (text) labelEl.textContent = text;
      setTimeout(() => el.remove(), delay);
    };
    return {
      label(text) { base = text; paint(); },
      set(p) {
        if (closed) return;
        const v = Math.max(0, Math.min(1, Number(p) || 0));
        if (v < shown) return;                     // 进度只许前进，别因为换了个文件往回跳
        shown = v;
        pctEl.textContent = `${Math.round(v * 100)}%`;
        barEl.style.width = `${(v * 100).toFixed(1)}%`;
      },
      done(text) { this.set(1); close('done', text, 1400); },
      fail(text) { close('fail', text, 3200); },
    };
  }

  /* ── 应用状态 ─────────────────────────────────────────── */

  const PAGE_SIZES = [5, 10, 20, 50];
  function loadPageSize() {
    try {
      const n = Number(localStorage.getItem('fh-todo-page-size'));
      return PAGE_SIZES.includes(n) ? n : 5;
    } catch { return 5; }
  }

  const state = {
    config: {
      // 站点名称（siteName）也在这里 —— v1.8.0 起由服务端下发，applyConfig 会合并进来。
      allowRegister: true, hasUsers: false, version: '',
      maxUploadMb: 10, maxFileMb: 20,
      // v1.9.0：视频上限与「一条动态最多几段视频」，都由服务端下发（单一来源）
      maxVideoMb: 50, postVideoMax: 3,
    },
    me: null,
    /* v4.11.0：当前界面主题（forest / paper / ocean），来自用户偏好 */
    theme: DEFAULT_THEME,
    members: [],
    /* v4.5.0 需求 5：企业微信配置状态（只有管理员会去拉；null = 未加载/无权） */
    wecom: null,
    todos: [],
    posts: [],
    records: [],
    tab: 'home',
    cursor: { y: new Date().getFullYear(), m: new Date().getMonth() },
    selected: todayKey(),
    /* v6.0.1：首页日历。待办 / 动态本地已有全量数据，账目只有服务端按月聚合，
       所以这一组是「当前月的账目聚合 + 选中日的账单明细」两个独立缓存位。
       loaded 记的是哪一月 / 哪一天：翻月或换日时对不上就当作「还没拉回来」，
       宁可先空着，也不能把上个月的金额画在这个月的格子里。 */
    homeMonth: null,                // { month, days:[{date,expenseCents,count}], monthExpenseCents, monthCount }
    homeMonthLoaded: '',
    homeDayBills: null,             // 选中日的账单明细（null = 正在读）
    homeDayLoaded: '',
    homePostId: 0,                  // 当天聚合里点开的动态（0 = 还在聚合里）
    todoFilter: 'pending',          // 默认只看未完成，打开就是「还要做什么」
    todoQuery: '',
    todoPageSize: 5,                // v4.28.7：每页条数不再可调，固定 5 条
    todoShown: 5,                   // 当前已展开的条数（点「加载更多」每次 +5）
    todoSearchOpen: false,          // v4.28.7：搜索框默认收起，点放大镜才展开
    /* v4.20.0（审查 W-9）：服务端总数与「是否被截断」。
       列表 API 一次最多回 2000 条，超了就是静默丢 —— 这两个字段让界面能明说。 */
    todoTotal: 0,
    todoTruncated: false,
    // 「周期提醒」（v2.0.0 由「周期提醒」改名并扩到每月/每周）卡片是否展开（默认收起）
    repeatOpen: false,
    recQuery: '',
    recCategory: '全部',
    /* v4.28.9 需求 8：记录本搜索默认收起，点分类行最右的放大镜才展开。
       ★ 必须进 DATA_SIG.records —— 它是界面状态，不进指纹那次 render 会被早退，
         表现就是「点放大镜完全没反应」（v4.28.7 待办页已经踩过同一个坑）。 */
    recSearchOpen: false,
    recShowArchived: false,         // 记录本：是否切到「已归档」列表（v1.9.0）
    recHidden: [],                  // 已删除（隐藏）的分类（v1.6.0，随 /api/records 下发）
    postQuery: '',                  // 动态搜索关键词（v1.5.0）
    /* v5.4.0（M2/P1-4）：分页 / 增量 / 服务端搜索状态 */
    postHasMore: false, postNextBefore: null, postsUpdatedAt: '',
    postSearchList: null, postSearchHasMore: false, postSearchNextBefore: null,
    recHasMore: false, todoHasMore: false,
    /* v4.28.9 需求 6：动态搜索收进标签行的放大镜里，默认收起。同样必须进 DATA_SIG。 */
    postSearchOpen: false,
    postTag: '',
    /* v4.23.0 需求 3：帖子右下角「⋯」菜单的展开状态（存的是帖子 id，0 = 都收起）。
       为什么不用 DOM 上的 toggle：整页重绘（轮询同步）会把菜单冲掉，
       状态放 state 里才能「重绘后仍然开着」。 */
    postMenu: 0,
    /* 每条帖子哪些块被手动展开了：{ [postId]: { comments: true } }。
       点赞行不需要记 —— 它只看「我赞过没有 / 有没有人赞」。 */
    postOpen: {},
    /* v6.0.1：正在看哪条动态的详情（0 = 列表）。必须进 DATA_SIG.moments，
       否则「点开卡片」那次 render 会因为数据没变被早退，页面纹丝不动。 */
    postViewId: 0,
    /* v6.0.1：进详情前列表的滚动位置，返回时原地还原 */
    feedScroll: 0,
    /* v2.0.0 需求 4：发帖 / 视图切换 / 搜索 合并成一块工具条，「发帖」默认收起。
       ★ 草稿必须落在 state 里：收起后 textarea 不在 DOM 上，
         只靠 data-preserve 会直接丢掉用户敲了一半的字。 */
    composeOpen: false,
    compose: { images: [], videos: [], visibility: 'family', visibleTo: [], text: '', tags: '' },
    /* v4.3.3 需求 6：草稿恢复提示（'' = 不显示；'post' = 动态草稿已恢复）。
       记录本的恢复提示画在弹窗里，不需要 state。
       必须进 DATA_SIG.moments —— 它是界面状态，不进指纹那次 render 会被早退掉。 */
    draftNotice: '',
    /* v4.13.0（问题 4）：草稿自动保存的进度（pending=true 正在存 / at=上次落盘时间）。
       只用于「存草稿」按钮旁那行小字，不参与 DATA_SIG（用 paintDraftHint 局部更新，
       整页重绘会打断正在输入的输入法）。 */
    draftState: { pending: false, at: '' },
    /* v4.13.0（问题 4）：发帖表情面板是否展开。它是界面状态 → 必须进 DATA_SIG.moments */
    composeEmoji: false,
    /* v6.5.0：编辑动态的表情面板（与发布页同一套，各记各的开合） */
    postEditEmoji: false,
    // v1.9.0：版块红点。latest = 各版块「别人」的最新更新时间，seen = 我上次查看的时间
    seen: { latest: {}, seen: {} },
    /* v6.0.1：记录本详情前的列表滚动位置（返回时还原） */
    recScroll: 0,
    // 月份切换的入场动画方向（'left' / 'right'），由滑动手势设置、render() 消费一次后清空
    calAnim: '',
    // v5.0.8：页签 / 子视图左右滑动的入场方向，同样由 render() 消费一次后清空
    swipeAnim: '',
    /* v2.0.0：渲染指纹。「屏幕上这份内容」对应哪份数据 —— 一模一样就不再动 DOM，
       这是「同步不打断输入与视频播放」的第一道闸门。 */
    sig: { calendar: '\u0000', moments: '\u0000', records: '\u0000', me: '\u0000', bills: '\u0000' },
    prevTab: '',
    // v2.0.0：个人通知偏好（非管理员也能设）。global 是管理员那边的现状，用来显示「已被全局关掉」。
    prefs: null,
    prefsGlobal: null,
    /* v4.12.0：「我的」页分区的展开状态。除「外观主题」外默认收起
       （需求原文），收起时标题条上给一句摘要，不算藏信息。
       v4.15.0 需求 2：分区扩到 9 个，新增 ai（AI 参数）/ cat（分类与预算）——
       它们原来在「记账设置」页签里。 */
    meOpen: { profile: false, members: false, notify: false, push: false, ai: false, cat: false, backup: false, system: false },
    // v5.3.0（M1/P0-6）：「我的 → 数据备份」的状态与最近备份列表（仅管理员，null = 还没拉过）
    backup: null,
    /* v4.16.0 需求 4：推送渠道设置里各渠道配置的折叠状态。
       ★ v4.28.5 需求 2：四条通道**全部默认收起**，且各自独立。
         之前只写了 mail / wecom 两个键，飞书和钉钉因为「undefined 当作展开」默认就是开的；
         折叠处理器又把非 wecom 一律当成 mail，点钉钉会去开邮件。现在四个键写全，
         读取一律 `!!state.pushOpen[ch]`，不再有 undefined 的第三种含义。 */
    pushOpen: { mail: false, wecom: false, feishu: false, dingtalk: false },
    // v2.0.0 家庭记账
    bills: [],
    billChat: [],
    billStats: null,
    billMeta: null,                 // { categories, budgets, quota, ocrConfigured }
    billScope: 'mine',              // v5.6.1：'mine' | 公共账本 id（默认只看自己的账）
    billKind: '',                   // '' | income | expense
    billCategory: '全部',
    /* v5.6.2 需求 1：本月明细支持「按分类 + 按人」综合筛选；0 = 全部成员 */
    billPerson: 0,
    /* v5.6.2 需求 1：当前筛选条件下的消费总和与笔数（来自服务端同一 where 的 SUM/COUNT） */
    billTotalCents: 0,
    billTotalCount: 0,
    billQuery: '',
    /* v4.28.10 需求 6：明细页的搜索框收进分类行最右侧的放大镜，点开才出现。
       这个开合状态必须进 DATA_SIG，否则点放大镜时指纹没变、render 直接早退。 */
    billSearchOpen: false,
    billFrom: '',                   // CSV 导出用：起始日期（空 = 不限）
    billTo: '',
    billExportScope: 'all',
    billMonth: '',                  // 统计卡里看的月份（空 = 今天所在月）
    billDate: '',                   // 统计卡里看的日期（空 = 今天）
    billStatFrom: '',               // v4.0.0 统计：日期范围筛选起点（空 = 不启用）
    billStatTo: '',                 // v4.0.0 统计：日期范围筛选终点
    billQuick: [],                  // v4.0.0 我的快捷短语（需求 2，按人存服务端）
    billAiLogs: null,               // v4.0.0 管理端拉回来的 AI 调用日志（null = 没拉过）
    /* v6.0.2：记账只留「说一句」一屏 —— 明细与统计两个页签下线，
       明细改成点本月支出金额升起的抽屉。抽屉的开合是界面状态，
       必须进 DATA_SIG，否则「点金额」那次 render 会被指纹早退掉，抽屉永远不出现。 */
    billSheetOpen: false,
    /* v6.0.2：本月明细是否已拉过 —— 第一次升起抽屉时才请求，不在进页面时就白等一次。 */
    billListLoaded: false,
    /* v5.6.2 需求 2：推送深链 #/todos/:id —— 进入应用或 hashchange 后自动打开这条待办 */
    todoDeepId: 0,
    /* v4.12.0 需求 2：分类与预算只显示「已设预算」的分类，
       其余统一收在一个下拉框里，选了再加预算行。 */
    billBudgetPick: '',
    /* v6.4.0：分类规则默认是标签墙，切到「批量编辑」才是原来的 textarea */
    catRulesBatch: false,
    /* v5.6.4：近 180 天账单分析结果（未使用分类 + 「其他」里相似备注合并后的建议） */
    billInsight: null,
    billSending: false,
    // v4.3.1 需求 4：识别截图进行中（挡住重复提交：连点会各发一次请求 = 双倍耗时与费用）
    billOcrBusy: false,
    // v5.2.3：存量视频封面后台一次性回填是否正在跑（防止重复进入触发两次）
    videoCoverTaskRunning: false,
    // v4.3.1 需求 6：记账设置里的「识别参数」是否展开（默认收拢，交互同「周期提醒」）
    billAiParamsOpen: false,
    billOcrDraft: null,             // OCR 确认 / 编辑账单的弹窗草稿（null = 没在编辑）
    billOcrItems: null,             // v2.0.2 OCR 多条确认弹窗的草稿（null = 没在编辑）
    billDrafts: [],                 // v4.1.0 识别草稿箱（localStorage 持久，空闲时再修改入账）
    /* v4.3.2 需求 1：疑似重复入账的提示（只放内存，刷新即消失 —— 它讲的是「刚才那一下」，
       不是需要长期保留的状态）。每项 = {bill, similar}：
         bill    = 刚记上的那笔（提供「撤销这一笔」的 id）
         similar = 服务端认为高度相似的那条旧账（提供「和哪天哪笔像」的说明） */
    billDupTips: [],
    /* v4.9.0 需求 1：微信记账草稿箱（服务端）。微信端「存草稿」落库，网页端改好再提交。 */
    billServerDrafts: [],
    settings: null,                 // 管理员可改的系统设置（家庭名/注册开关/免登录时长）
    sync: 'idle',       // idle | busy | offline
    lastSyncAt: 0,
    booted: false,
  };

  /** 页签 → 内容容器 */
  const VIEW_OF = {
    home: 'view-home', calendar: 'view-calendar', moments: 'view-moments', records: 'view-records',
    me: 'view-me', bills: 'view-bills',
  };

  const REC_CATEGORIES = ['通用', '证件', '账号', '医疗', '财务', '物品', '其他'];

  /** 记录本分类：分类可自定义，所以除了预设还要把已用过的分类带出来；已删除的要扣掉 */
  function recordCategories() {
    const hidden = new Set(state.recHidden || []);
    const set = new Set(REC_CATEGORIES);
    state.records.forEach((r) => { if (r.category) set.add(r.category); });
    return Array.from(set).filter((c) => !hidden.has(c));
  }

  /* ── 展示小工具（时间 / 体积 / 附件） ─────────────────── */

  /** 距今天还有多少天（按本地日历日算，和墙上时间一致） */
  function daysFromToday(key) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(key || ''));
    if (!m) return null;
    const target = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    const n = new Date();
    const base = Date.UTC(n.getFullYear(), n.getMonth(), n.getDate());
    return Math.round((target - base) / 86400e3);
  }

  /**
   * 「下次提醒」文案：重复事项要展示的是下一次什么时候提醒，
   * 而不是当初建这条时填的那一天（那可能是好几年前）。
   *
   * v4.3.3 需求 4：**必须完整显示年月日**。
   * 旧版只显示「3月8日」，跨年的周期提醒（每年一次）看起来像下个月就要到，
   * 用户没法判断到底是今年还是明年 —— 这类误读在实际使用里很常见。
   * 「今天/明天/后天」这类友好说法保留，但降级成括号里的补充说明，
   * 主体永远是「2027年3月8日」这种无歧义写法。
   */
  function nextRemindText(key, time) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(key || ''))) return '';
    const d = daysFromToday(key);
    const full = `${key.slice(0, 4)}年${Number(key.slice(5, 7))}月${Number(key.slice(8, 10))}日`;
    let when = full;
    if (d === 0) when = `${full}（今天）`;
    else if (d === 1) when = `${full}（明天）`;
    else if (d === 2) when = `${full}（后天）`;
    else if (d !== null && d > 0 && d <= 60) when = `${full}（${d} 天后）`;
    else if (d !== null && d < 0) when = `${full}（已到期）`;
    return `${when}${time ? ' ' + time : ''}`;
  }

  function fmtBytes(n) {
    const b = Math.max(0, Number(n) || 0);
    if (b < 1024) return `${b} B`;
    if (b < 1024 * 1024) return `${(b / 1024).toFixed(0)} KB`;
    return `${(b / 1024 / 1024).toFixed(1)} MB`;
  }

  /** 按扩展名给个图标，让附件列表一眼能扫出类型。
      v4.28.16 需求 3：原来的 📕/📗/🎬 等 emoji 按系统字体渲染，
      Windows / iOS / 安卓长得都不一样，换成 icons/ui 线描图标。
      值直接是 `.ico-*` 类名后缀；图片复用已定的 ico-image（与个人资料同源）。 */
  const FILE_ICONS = {
    zip: 'file-archive', rar: 'file-archive', '7z': 'file-archive', tar: 'file-archive',
    gz: 'file-archive', bz2: 'file-archive', xz: 'file-archive',
    jpg: 'image', jpeg: 'image', png: 'image', gif: 'image', webp: 'image',
    bmp: 'image', heic: 'image', tif: 'image',
    mp3: 'file-audio', wav: 'file-audio', m4a: 'file-audio', amr: 'file-audio',
    aac: 'file-audio', ogg: 'file-audio', flac: 'file-audio',
    mp4: 'file-video', mov: 'file-video', m4v: 'file-video', webm: 'file-video',
    avi: 'file-video', mkv: 'file-video', '3gp': 'file-video',
  };
  const fileIcon = (name) => {
    const ext = String(name || '').split('.').pop().toLowerCase();
    return FILE_ICONS[ext] || 'file-text';
  };
  const fileIcoHtml = (name) => '<span class="ico ico-' + fileIcon(name) + '" aria-hidden="true"></span>';
  const attachUrl = (a) => `${a.path}?name=${encodeURIComponent(a.name || '附件')}`;

  /** 附件列表（只读展示 / 可点下载） */
  function attachListHtml(items, cls) {
    const list = Array.isArray(items) ? items.filter((a) => a && a.path) : [];
    if (!list.length) return '';
    return `<div class="attach-list ${cls || ''}">` + list.map((a) =>
      `<a class="attach" href="${esc(withRecordsKey(attachUrl(a)))}" data-act="attach-download" data-url="${esc(withRecordsKey(attachUrl(a)))}"
          title="下载 ${esc(a.name)}">${
        a.cover
          ? `<img class="att-thumb" src="${esc(withRecordsKey(assetUrl(a.cover)))}" alt="" loading="lazy">`
          : `<span class="att-ico">${fileIcoHtml(a.name)}</span>`}` +
      `<span class="att-name">${esc(a.name)}</span><span class="att-size">${esc(fmtBytes(a.size))}</span></a>`).join('') +
      '</div>';
  }

  /**
   * 全站统一的搜索条（v1.7.0）。
   * 待办 / 记录本以前直接用裸 `<input type="search">`，跟动态页那条圆角搜索条长得完全不一样；
   * 现在三处共用同一套 `.search-bar` 结构：放大镜 + 无边框输入 + 「有词才出现」的清除按钮。
   * ⚠️ `preserve` 必须沿用原来的 data-preserve 键（todo-q / rec-q / post-q）——
   *    输入态保护是按这个键找回焦点与光标的。
   */
  function searchBarHtml(o) {
    const v = String(o.value == null ? '' : o.value);
    const on = !!v.trim();
    /* ★ 「清除」按钮**总是渲染出来**，靠 `hidden` 控制显隐。
       早先是「有词才渲染、没词就不渲染」，看着更省 DOM，但它和
       「最小重绘会跳过握着焦点的子树」撞在一起就会自相矛盾：
       输入框里有词时按钮该在，可重绘被跳过了 → 按钮不出现；
       点了清除、词没了按钮该消失，重绘同样被跳过 → 按钮赖着不走。
       常驻 + 就地切 hidden 之后，显隐只由 syncSearchBar() 一处决定。 */
    return `<div class="search-bar${o.grow === false ? '' : ' grow'}${on ? ' filled' : ''}">
        <span class="sb-ico" aria-hidden="true"><span class="ico ico-search" aria-hidden="true"></span></span>
        <input class="sb-input" type="search" placeholder="${esc(o.placeholder)}"
               data-preserve="${esc(o.preserve)}" value="${esc(v)}" data-act="${esc(o.act)}"${o.id ? ` id="${esc(o.id)}"` : ''}>
        <button type="button" class="sb-clear" data-act="${esc(o.clearAct)}"${on ? '' : ' hidden'}
          title="清除搜索" aria-label="清除搜索">✕</button>
      </div>`;
  }

  /** 搜索条的「有词」标记与「清除」按钮都是从关键词派生的展示态，必须在**改关键词的地方**
   *  就地同步一次 —— 只靠渲染同步会被「最小重绘跳过聚焦子树」挡掉（见上面的注释）。 */
  function syncSearchBar(input) {
    if (!input || !input.closest) return;
    const bar = input.closest('.search-bar');
    if (!bar) return;
    const on = !!String(input.value || '').trim();
    bar.classList.toggle('filled', on);
    const btn = bar.querySelector('.sb-clear');
    if (btn) btn.hidden = !on;
  }

  /* ── 同步状态指示 ─────────────────────────────────────── */

  function setSync(kind) {
    state.sync = kind;
    const pill = $('#sync-pill');
    const text = $('#sync-text');
    if (!pill) return;
    pill.classList.toggle('busy', kind === 'busy');
    pill.classList.toggle('offline', kind === 'offline');
    if (kind === 'busy') {
      text.textContent = '同步中';
    } else if (kind === 'offline') {
      text.textContent = '离线';
    } else if (state.lastSyncAt) {
      const d = new Date(state.lastSyncAt);
      text.textContent = `已同步 ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
      pill.title = `已同步（${d.toLocaleString()}）`;
    } else {
      text.textContent = '已同步';
    }
  }

  /* ── 输入态保护：刷新渲染时不打断正在输入的内容 ───────── */

  /* 「主动清空」标记：点搜索框的「清除」按钮时，DOM 里的旧文字还在，
     若不特殊处理，captureInputs 会把它记下来、下一次渲染又填回输入框 ——
     结果是「列表已经全量显示了，输入框里还留着旧关键词」。
     置上这个键，captureInputs 就跳过它，让清空真正生效。 */
  let preserveSkip = null;

  /* 搜索框的「清除」：四个搜索框共用一套动作。
     ★ 只改 state 是不够的，必须**顺手把 DOM 里那份旧文字抹掉**：
     输入框此刻通常还是焦点所在（v2.0.0 为了「连打第二个字不断，
     重绘后会把焦点还给搜索框」），而最小重绘对「握着焦点的节点」是直接跳过的
     （见 patchNode 的 holdsFocus 分支），于是 state 里已经空了、屏幕上还写着旧关键词。
     浏览器里点按钮会把焦点移到按钮上，恰好躲过去；键盘 / 触屏 / 自动化就躲不过去。 */
  const QUERY_ACT_KEY = {
    'post-query': 'post-q', 'todo-search': 'todo-q', 'rec-query': 'rec-q', 'bill-query': 'bill-q',
  };

  function clearSearchInput(act) {
    const el = document.querySelector(`[data-act="${act}"]`);
    if (el) { el.value = ''; syncSearchBar(el); }
    if (QUERY_ACT_KEY[act]) preserveSkip = QUERY_ACT_KEY[act];
  }

  function captureInputs() {
    const saved = [];
    $$('[data-preserve]').forEach((el) => {
      const key = el.getAttribute('data-preserve');
      if (key === preserveSkip) return;
      if (el.value) saved.push({ key, value: el.value });
      if (el === document.activeElement) {
        saved.focus = key;
        try { saved.sel = [el.selectionStart, el.selectionEnd]; } catch { /* 某些类型不支持 */ }
      }
    });
    preserveSkip = null;
    return saved;
  }

  function restoreInputs(saved) {
    if (!saved || (!saved.length && !saved.focus)) return;
    $$('[data-preserve]').forEach((el) => {
      const key = el.getAttribute('data-preserve');
      const hit = saved.find((s) => s.key === key);
      if (hit && !el.value) el.value = hit.value;
    });
    if (saved.focus) {
      const target = document.querySelector(`[data-preserve="${saved.focus}"]`);
      if (target) {
        target.focus();
        if (saved.sel) { try { target.setSelectionRange(saved.sel[0], saved.sel[1]); } catch { /* 忽略 */ } }
      }
    }
  }

  /* ── 递归最小重绘（v2.0.0，需求 1：同步时不打断输入与视频播放） ────────
     旧做法是 `el.innerHTML = 新模板`。它有两个代价：
       1. 正在播放的 <video> 被整个重建 → 从头开始播；
       2. 输入框被换掉 → 焦点与光标位置都没了（手机上还会把键盘收起）。
     这里改成「对齐 + 就地更新」：
       · 先按 `data-key` 认领「同一个东西」，没写 data-key 的按「标签名 + class + 同名序号」认领；
       · 标签名不同 → 整块替换；叶子节点比 outerHTML，一致就一个字节都不动
         （<video> 在播放中 outerHTML 不变 → 它就活下来了）；
       · 有子元素 → 递归下去继续对齐（所以卡片里的视频、输入框都能被保住）；
       · 焦点所在的**那一个输入控件**、以及带 `data-keep` 的子树，一律不碰
         （★ 只是「那个节点」，不是「它所在的整棵子树」，且只保护输入类控件 ——
         否则整张卡片里的新消息、新评论、被删掉的行都会被一起冻结，见 holdsFocus 的注释）；
       · 任何一步抛异常都往外抛，由调用方回退到整片 innerHTML —— 宁可重绘，
         也不能因为一个重绘 bug 把页面搞成空白。
     ═════════════════════════════════════════════════════════ */

  const PATCH_IGNORE = new Set(['SCRIPT', 'STYLE']);

  /** 生成一个节点的对齐键。同一个容器里同名同 class 的多个节点靠序号区分 */
  function patchKey(node, counter) {
    if (node.nodeType !== 1) return '#text';
    const tag = node.tagName;
    if (PATCH_IGNORE.has(tag)) return `${tag}#${node.src || node.textContent.slice(0, 40)}`;
    const cls = node.getAttribute('class') || '';
    const dk = node.getAttribute('data-key');
    if (dk) return `${tag}.${cls}*${dk}`;
    const base = `${tag}.${cls}`;
    const n = (counter[base] || 0) + 1;
    counter[base] = n;
    return `${base}#${n}`;
  }

  /**
   * 焦点是否**正好**落在这个节点上。
   *
   * ★ v2.0.1 把语义收窄过：原来是「焦点在这棵子树里就不碰」，那会把**兄弟内容一起冻结** ——
   *   输入框必然住在某个容器里（记账卡片、动态卡片…），于是那个容器里的
   *   新消息气泡、新评论、以及**被删掉的那一行**全都不会更新，表现成
   *   「发了但没回显」「删了还在」。而真正怕被 patch 弄丢的只有输入控件自己
   *   （`value` / `checked` 是 DOM **属性**，重建节点就会丢），所以只跳它一个就够。
   *
   * ★ v2.0.2 再收窄一次：只有「装着用户输入值」的控件才值得保护。
   *   按钮被点一下也会成为 activeElement（Android Chrome 点按钮必抢焦点），
   *   但按钮没有任何用户输入态 —— 保护它毫无收益，反而把「发送中…」的
   *   禁用按钮永远冻在屏幕上回不来（需求③「发送按钮变三个点」的根因就是它）。
   */
  function holdsFocus(node) {
    const a = document.activeElement;
    if (!a || a === document.body) return false;
    if (a !== node) return false;
    const tag = node && node.tagName;
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT'
      || !!(node.hasAttribute && node.hasAttribute('data-preserve'));
  }

  /** 把 fresh 的属性同步到 old 上（少了的删掉，多了的补上） */
  function patchAttrs(oldEl, newEl) {
    for (const a of Array.from(newEl.attributes)) {
      if (oldEl.getAttribute(a.name) !== a.value) oldEl.setAttribute(a.name, a.value);
    }
    for (const a of Array.from(oldEl.attributes)) {
      if (!newEl.hasAttribute(a.name)) oldEl.removeAttribute(a.name);
    }
  }

  /** 就地更新一个已存在的节点，尽量不替换它 */
  function patchNode(oldNode, newNode) {
    if (oldNode.nodeType !== newNode.nodeType || oldNode.nodeType !== 1) {
      if (oldNode.textContent !== newNode.textContent) oldNode.textContent = newNode.textContent;
      return;
    }
    if (oldNode.hasAttribute('data-keep')) return;         // 声明「别动我」的子树
    if (holdsFocus(oldNode)) return;                       // 用户正在这里输入
    if (oldNode.tagName !== newNode.tagName) { oldNode.replaceWith(newNode); return; }
    // 叶子（没有元素子节点）直接比整段标签：属性 + 文本一次比完
    if (!oldNode.firstElementChild && !newNode.firstElementChild) {
      if (oldNode.outerHTML !== newNode.outerHTML) oldNode.replaceWith(newNode);
      return;
    }
    patchAttrs(oldNode, newNode);
    patchChildren(oldNode, Array.from(newNode.childNodes));
  }

  /** 把 parent 的子节点对齐到 freshNodes（本次渲染期望的样子） */
  function patchChildren(parent, freshNodes) {
    const fresh = freshNodes.filter((n) => n.nodeType === 1 || (n.nodeType === 3 && n.textContent.trim()));
    const old = Array.from(parent.childNodes)
      .filter((n) => n.nodeType === 1 || (n.nodeType === 3 && n.textContent.trim()));

    const oldCounter = {};
    const byKey = new Map();
    for (const n of old) {
      const k = patchKey(n, oldCounter);
      if (!byKey.has(k)) byKey.set(k, []);
      byKey.get(k).push(n);
    }

    const freshCounter = {};
    const used = new Set();
    let prev = null;
    for (const want of fresh) {
      const k = patchKey(want, freshCounter);
      const bucket = byKey.get(k) || [];
      let keep = null;
      for (const cand of bucket) { if (!used.has(cand)) { keep = cand; break; } }

      if (keep) {
        used.add(keep);
        // ★ 先把位置摆正再做内容对齐：否则 patchNode 抛异常时节点已经落在错的位置上
        const at = prev ? prev.nextSibling : parent.firstChild;
        if (keep !== at) parent.insertBefore(keep, at);
        patchNode(keep, want);
        prev = keep;
      } else {
        parent.insertBefore(want, prev ? prev.nextSibling : parent.firstChild);
        prev = want;
      }
    }
    for (const n of old) if (!used.has(n) && n.parentNode === parent) parent.removeChild(n);
  }

  /** 把容器内容更新成 html（内部走最小重绘）。失败时回退整片替换，保证「至少能看见」 */
  function patchHtml(container, html) {
    const tpl = document.createElement('template');
    tpl.innerHTML = html;
    try {
      patchChildren(container, Array.from(tpl.content.childNodes));
      container.dataset.patched = '1';
      return true;
    } catch (err) {
      console.error('[patch] 最小重绘失败，回退整片替换：', err);
      container.innerHTML = html;
      container.dataset.patched = '1';
      return false;
    }
  }

  /* ── 渲染 ─────────────────────────────────────────────── */

  /* 每个页签「屏幕上这份内容」对应的数据指纹。渲染完记下来，下一次同步时先比一遍：
     一模一样就一个字节都不动 —— 这是「同步不打断用户」最省事也最有效的一层。 */
  const DATA_SIG = {
    /* v6.0.1：首页日历 —— 三类数据 + 月光标 + 选中日 + 当天的账。
       任何一样变了屏幕内容就变了，必须进指纹；否则翻月 / 点日期那次 render 会被早退，
       表现是「点了日期，下面的聚合纹丝不动」—— 与 v4.28.7 放大镜是同一个坑。 */
    home: () => JSON.stringify([state.todos, state.posts, state.cursor, state.selected,
      state.homeMonth, state.homeMonthLoaded, state.homeDayBills, state.homeDayLoaded,
      state.homePostId,
      /* v6.0.3：首页里点开的那条动态同样带「⋯菜单 / 评论区展开」这两块界面状态。
         不进指纹的话点 ⋯ 那次 render 会因为数据没变被早退 —— 表现就是「日历里点开动态，
         右下角三个点的菜单点了没反应」，评论展开也一样（同 v4.23.0 在动态页踩过的坑）。 */
      state.postMenu, state.postOpen]),
    calendar: () => JSON.stringify([state.todos, state.todoFilter, state.todoQuery,
      state.todoShown, state.repeatOpen,
      /* v4.20.0（审查 W-9）：截断提示条是否出现也是屏幕内容，不进指纹那次 render 会早退 */
      state.todoTotal, state.todoTruncated,
      /* v4.28.7：搜索框展开/收起也是屏幕内容 —— 不进指纹那次 render 会被早退掉，
         点放大镜就完全没反应（这正是本轮 e2e 抓到的问题）。 */
      state.todoSearchOpen]),
    moments: () => JSON.stringify([state.posts, state.postQuery, state.postTag,
      /* v5.4.0（M2/P1-4）：分页 / 服务端搜索状态影响「加载更多」按钮与列表内容 */
      state.postHasMore, state.postNextBefore, state.postSearchList, state.postSearchHasMore, state.postSearchNextBefore,
      state.compose, state.composeOpen,
      /* v4.28.9 需求 6：搜索框展开 / 收起同样是屏幕内容 */
      state.postSearchOpen,
      /* v4.3.3 需求 6：草稿恢复提示条的出现/消失同样是界面状态 */
      state.draftNotice,
      /* v4.13.0（问题 4）：表情面板开合也是界面状态，不进指纹的话点「表情」不会展开 */
      state.composeEmoji,
      /* v4.23.0 需求 3：三点菜单 / 评论展开同样是界面状态，
         不进指纹的话「点⋯」那次 render 会因为数据没变被早退 */
      state.postMenu, state.postOpen,
      /* v6.0.1：进 / 出动态详情页也是界面状态（列表 ↔ 详情是两套 DOM） */
      state.postViewId]),
    records: () => JSON.stringify([state.records, state.recQuery, state.recCategory, state.recHasMore,
      /* v4.28.9 需求 8：记录本搜索框的展开 / 收起 */
      state.recSearchOpen,
      state.recShowArchived, state.recHidden,
      /* v5.1.1：锁屏显隐由「本人是否开启访问密码」决定（recordsLocked）。
         不进指纹的话，刚开启密码就切到记录本时数据没变 → render 早退 → 锁屏不出现，
         用户会看到一片空白（e2e 就是在这一步超时的）。 */
      state.me ? state.me.record_lock_enabled : null,
      /* v5.1.1：解锁凭证（sessionStorage）同样决定锁屏显隐。
         不放进指纹的话，解锁后 refreshRecords 拉回的还是空数组 → 指纹没变 → render 早退，
         锁屏就一直挂在那里（e2e「解锁后记录本渲染」超时）。 */
      recordsKey() ? 1 : 0,
      /* v6.0.1：列表 ↔ 详情页切换（recViewId 是模块级变量，见 openRecordView） */
      recViewId]),
    /* v4.11.0：state.theme 必须进指纹 —— 换主题是「界面状态」变化，
       不进的话那次 render 会因为「数据没变」被早退，卡片上的选中态不会动。 */
    me: () => JSON.stringify([state.me, state.theme, state.members, state.settings, state.prefs, state.wecom,
      /* v4.10.0：系统状态卡片（版本 / DB / AI 状态）也是屏幕内容 */
      state.systemStatus,
      /* v5.3.0（M1/P0-6）：数据备份状态与最近备份列表（立即备份 / 校验后要重绘） */
      state.backup,
      /* v4.12.0：「我的」拆成 7 个可折叠分区，哪几块展开着同样是界面状态 ——
         不进指纹的话，点「展开」那次 render 会被早退（和 v4.11.0 换主题是同一个坑）。 */
      state.meOpen, state.prefsGlobal,
      /* v6.0.4：「我的」只有一套排布（分组折叠），不再有方案切换状态。 */
      /* ★ v4.15.0 需求 2/3：AI 参数、分类预算、记账推送状态都搬进了「我的」，
         它们的数据来自 billMeta —— 不进指纹的话「我的」页会一直显示旧的预算/报表状态。 */
      state.billMeta, state.billBudgetPick, state.billAiParamsOpen, state.billAiLogs,
      /* v4.16.0 需求 4：推送渠道设置里两套配置的折叠状态（点标题收起 / 展开） */
      state.pushOpen, state.catRulesBatch,
      /* v5.6.3：账单分析结果与规则墙同屏，变化后要重绘 */
      state.billInsight]),
    bills: () => JSON.stringify([state.bills, state.billChat, state.billStats, state.billMeta,
      state.billScope, state.billQuery, state.billSheetOpen, state.billExport,
      /* v5.6.2：分类 / 按人筛选与合计都是屏幕内容，不进指纹会点不动 */
      state.billCategory, state.billPerson, state.billTotalCents, state.billTotalCount,
      /* v4.28.10 需求 6：明细页放大镜的开合（漏了这一步就是「点放大镜没反应」） */
      state.billSearchOpen,
      /* v4.0.0：快捷短语与统计范围也是「屏幕内容」，变了要重绘 */
      state.billQuick, state.billStatFrom, state.billStatTo, state.billAiLogs,
      /* v4.1.0：识别草稿箱的条数变化（存草稿 / 入账 / 删除）都要立刻反映到卡片 */
      state.billDrafts,
      /* v4.3.2 需求 1：疑似重复入账的提示条 —— 同样是界面状态，
         不进指纹的话「刚记的这笔弹出提示」那次 render 会被早退掉。 */
      state.billDupTips,
      /* v4.9.0：微信草稿箱直接决定屏幕内容 */
      state.billServerDrafts,
      /* ★ v2.0.2：billSending 必须进指纹 —— 否则发送结束时那次 render 会因为
         「数据没变」而早退，「发送中…」的禁用按钮就永远回不到「发送」（需求③的完整根因：
         reloadBillAll 的那次 render 在 billSending=true 时记下了指纹，finally 里的
         render 指纹相同被跳过）。按钮的加载态是「界面状态」而非「业务数据」，要单独进指纹。 */
      state.billSending,
      /* v4.3.1 需求 4：识别中（📷 变 ⏳ 且禁用）也是界面状态，必须进指纹 —— 
         否则识别结束那次 render 会因「数据没变」早退，按钮永远停在 ⏳。 */
      state.billOcrBusy,
      /* v4.3.1 需求 6：识别参数区的展开/收拢（同「周期提醒」的折叠态） */
      state.billAiParamsOpen,
      /* v4.12.0：预算下拉的选择（v4.15.0 起设置三块折叠搬到「我的」的 meOpen） */
      state.billBudgetPick]),
  };

  /* ═══ 多行输入框自适应高度（v4.13.0 问题 4）═══════════════════════
     为什么不用 CSS 的 `field-sizing: content`：Safari 17 以下不支持，
     表现就是「输入多了框不长大、内容被裁在框里」。用 scrollHeight 量，全端一致。
       · data-max-h：上限（超过后框内滚动），默认 320px
       · data-min-h：初始高度，默认 0（用 CSS 里的 min-height）
     ★ 必须在「值回填之后」调用（restoreInputs / 打开弹窗之后），否则量到的是空框。 */
  function autoGrow(el) {
    if (!el || el.tagName !== 'TEXTAREA') return;
    const max = Number(el.dataset.maxH) || 320;
    const min = Number(el.dataset.minH) || 0;
    el.style.height = 'auto';
    const need = el.scrollHeight + 2;
    el.style.height = `${Math.min(Math.max(need, min), max)}px`;
    el.style.overflowY = need > max ? 'auto' : 'hidden';
  }
  function growAutos(root) {
    const box = root || document;
    if (!box || typeof box.querySelectorAll !== 'function') return;
    box.querySelectorAll('textarea[data-autogrow]').forEach(autoGrow);
  }

  /* ═══ 草稿自动保存的进度指示（v4.13.0 问题 4）════════════════════
     「存草稿」按钮旁要能看出「刚才那几行字到底存没存」。
     三个状态：pending（输入中、0.8 秒计时还没到）/ saved（已落盘）/ 空（没有草稿）。
     ★ 动态 / 记录本 / 待办各一份（kind = 'post' | 'rec' | 'todo'），
       否则几边会互相刷成对方的状态。
     ★ 只改这两个节点的文字，不走 render —— 打字时整页重绘会打断输入法。 */
  function draftHintText(kind) {
    const d = ((state.draftState || {})[kind]) || {};
    if (d.pending) return '正在保存草稿…';
    if (!d.at) return '';
    const t = new Date(d.at);
    if (Number.isNaN(t.getTime())) return '草稿已保存';
    return `草稿已保存 · ${pad(t.getHours())}:${pad(t.getMinutes())}`;
  }
  /* v4.28.15：加了第四种 'pe'（post edit）—— 编辑动态与「新建动态」是两张不同的表单，
     共用 'post' 这个 key 的话，编辑页会顶着一条「新建草稿已保存」的时间，纯属误导。 */
  const DRAFT_HINT_SEL = {
    rec: '#rec-draft-hint', post: '#post-draft-hint', todo: '#todo-draft-hint', pe: '#post-edit-draft-hint',
  };
  function paintDraftHint(kind) {
    const k = draftKeyOf(kind);
    const selector = DRAFT_HINT_SEL[k];
    const text = draftHintText(k);
    const pending = !!(((state.draftState || {})[k]) || {}).pending;
    $$(selector).forEach((el) => {
      el.textContent = text;
      el.classList.toggle('hidden', !text);
      el.classList.toggle('saving', pending);
    });
  }
  /** 输入中：先把「正在保存」点亮，落盘后再变成具体时间 */
  const draftKeyOf = (kind) => (kind === 'rec' || kind === 'todo' || kind === 'pe' ? kind : 'post');
  function markDraftPending(kind) {
    const k = draftKeyOf(kind);
    const cur = state.draftState || {};
    state.draftState = Object.assign({}, cur, {
      [k]: { pending: true, at: (cur[k] || {}).at || '' },
    });
    paintDraftHint(k);
  }
  function markDraftSaved(kind) {
    const k = draftKeyOf(kind);
    const cur = state.draftState || {};
    state.draftState = Object.assign({}, cur, {
      [k]: { pending: false, at: new Date().toISOString() },
    });
    paintDraftHint(k);
  }

  /* ═══ v4.28.1：版权 / 仓库 / 反馈三行 ═════════════════════════════════
     桌面端沉在左侧导航的最底部（.rail-foot，margin-top:auto），手机端放在
     「我的」页最底部（.app-foot 里同一份 HTML）。两处共用 brandFootHtml()，
     省得版本号、年份在两处各写一遍最后对不上。
     ★ 版本号取 /api/config（package.json 唯一来源），年份取运行时当前年，
       不写死；链接一律新窗口 + rel="noopener"，避免 window.opener 反向控制。 */
  const REPO_URL = 'https://github.com/heyzhu/family-hub';
  const FEEDBACK_URL = 'https://ucnesevkt97r.feishu.cn/share/base/form/shrcnjPD0oOBFud80o3p4yqSdyh';
  /* v5.2.3：Android 客户端下载入口。文件名按「app 名称 + 客户端版本号」预填，
     指向仓库 Releases 的最新版本下载路径；把 familyhub-client-1.0.2.apk 传进
     Releases 后链接即生效，后续换客户端版本只改这里一处。 */
  const ANDROID_APP_VERSION = '1.0.2';
  const ANDROID_APP_URL = `${REPO_URL}/releases/latest/download/familyhub-client-${ANDROID_APP_VERSION}.apk`;

  function brandFootHtml() {
    const ver = (state.config && state.config.version) || '?';
    const year = new Date().getFullYear();
    return `<div class="bf-line">${esc(APP_NAME)} v${esc(ver)}</div>`
      + `<div class="bf-line">© ${year} ${esc(APP_NAME)} · AGPL-3.0</div>`
      + '<div class="bf-line bf-links">'
      + `<a href="${REPO_URL}" target="_blank" rel="noopener">GitHub 仓库</a>`
      + '<span class="bf-dot" aria-hidden="true">·</span>'
      + `<a href="${FEEDBACK_URL}" target="_blank" rel="noopener">意见反馈</a>`
      + '<span class="bf-dot" aria-hidden="true">·</span>'
      + `<a href="${ANDROID_APP_URL}" target="_blank" rel="noopener">APP 下载</a>`
      + '</div>';
  }

  /* 侧栏底栏在 #main 之外，render() 的 DOM 替换管不到它，因此单独刷一次。
     innerHTML 写入会丢 hover 态，加一道签名缓存：内容没变就不碰 DOM。 */
  let railFootSig = '';
  function paintRailFoot() {
    const html = brandFootHtml();
    if (html === railFootSig) return;
    railFootSig = html;
    const el = $('#rail-foot');
    if (el) el.innerHTML = html;
  }

  function render() {
    if (!state.me) return;
    paintRailFoot();
    /* v6.5.0：顶栏那一行的筛选控件必须跟着页签走，且**不受下面 DATA_SIG 早退影响**
       —— 它的内容由 state.tab 决定，切页签时往往数据没变，但这一行必须换。 */
    paintTopbarFilters();
    const map = VIEW_OF;
    const el = $('#' + map[state.tab]);
    if (!el) return;

    // 页签显隐与底栏高亮：即使内容没变也必须做（切页签本来就是「只换显隐」）
    $$('#main .view').forEach((v) => v.classList.toggle('hidden', v !== el));
    $$('#tabbar button').forEach((b) => {
      const on = b.dataset.tab === state.tab;
      b.classList.toggle('on', on);
      /* v5.5.0（M3/P2-1）：当前导航给读屏一个 aria-current="page" */
      if (on) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
    });
    /* v6.5.0：把玻璃胶囊挪到当前页签上（首次不播动画，见 moveTabInk 里的 placed 判断） */
    moveTabInk(true);
    /* v4.28.8：把当前页签写到 body 上 —— 待办页在桌面宽屏要「撑满整行」，
       其他页保持阅读宽度。用属性而不是 :has()，老浏览器也不会失效。 */
    document.body.dataset.tab = state.tab;

    // 月份切换动画是一次性的：在这里消费掉，免得早退分支把它吃掉
    const anim = state.calAnim;
    state.calAnim = '';
    // v5.0.8：页签 / 子视图的滑动动画同理，只播一次
    const swipeAnim = state.swipeAnim;
    state.swipeAnim = '';
    /* v6.0.2：这两块在「数据没变」的早退分支里也必须刷新 ——
       切页签时页签内容往往没变，但 ＋ 的动作用与前一个页签不同，
       顶部那颗放大镜也要按当前页换标题。放在早退之前，一次就够。 */
    paintFab(!!swipeAnim);
    if (el.classList) {
      el.classList.remove('swipe-left', 'swipe-right');
      /* 同一个元素上「先删类再同名加回」浏览器不会重启动画 —— 读一次布局强制回流。
         只有真的在滑动时才付这个代价，平时渲染不多做一次同步布局。 */
      if (swipeAnim) void el.offsetWidth;
    }

    const sig = DATA_SIG[state.tab] ? DATA_SIG[state.tab]() : '';
    if (el.dataset.patched === '1' && state.sig[state.tab] === sig) {
      if (anim) {
        const grid = el.querySelector('.cal-grid[data-cal]');
        if (grid) grid.classList.add('anim-' + anim);
      }
      if (swipeAnim) el.classList.add('swipe-' + swipeAnim);
      growAutos(el);                // 切页签回来时高度可能还没算过（幂等，很便宜）
      paintDots();
      mountArtPlayers();            // v4.26.0：切回动态页签时补挂播放器（已挂的是空操作）
      syncHash();                   // v5.5.0（M3/P2-2）：早退也要同步地址栏 hash（切回旧页签）
      return;                       // ← 数据没变：不动 DOM，播放中的视频与输入框全都不受影响
    }

    // 先抓输入态，再抓滚动位置（整片替换时两者都会丢）
    const saved = captureInputs();
    const scroller = $('#main');
    const keepScroll = state.tab === state.prevTab && scroller ? scroller.scrollTop : null;

    // 内容变化时才重绘：能最小重绘就最小重绘，不行再整片替换
    try {
      if (state.tab === 'home') patchHtml(el, homeHtml());
      if (state.tab === 'calendar') patchHtml(el, todoListHtml() + repeatListHtml());
      if (state.tab === 'moments') patchHtml(el, momentsHtml());
      if (state.tab === 'records') patchHtml(el, recordsHtml());
      if (state.tab === 'me') patchHtml(el, meHtml());
      if (state.tab === 'bills') patchHtml(el, billsHtml());
    } catch (err) {
      console.error('[render] 生成页面失败：', err);
      throw err;
    }

    restoreInputs(saved);
    if (swipeAnim) el.classList.add('swipe-' + swipeAnim);
    if (keepScroll !== null && scroller) scroller.scrollTop = keepScroll;
    if (anim) {
      const grid = el.querySelector('.cal-grid[data-cal]');
      if (grid) grid.classList.add('anim-' + anim);
    }
    state.sig[state.tab] = sig;
    state.prevTab = state.tab;
    growAutos(el);        // v4.13.0：多行输入框按内容定高（值在 restoreInputs 之后才是最终的）
    paintDots();          // 底部红点（v1.9.0）
    mountArtPlayers();    // v4.26.0：给新渲染出来的视频挂 ArtPlayer（无视频时直接返回）
    syncHash();           // v5.5.0（M3/P2-2）：地址栏 hash 与当前 tab / 详情页同步
  }

  /* ═══ v6.0.2：右下角悬浮 ＋ 与顶部菜单条 ═════════════════════
     ★ 为什么 ＋ 要单独成层：页签切换时 .view 上播的是横向位移动画，
       transform 会让其中的 position:fixed 子元素改以它为参照 —— 按钮会跟着整页滑走，
       动画结束再弹回原位。挪到 #fab-layer 后位置恒定，跳动节奏由 .hop 决定。
     ★ 为什么顶部只放搜索：各页原来的放大镜位置各不相同（分类行右端 / 工具条右端），
       手指每次都要重新找。统一收到顶部最右侧后，「搜索」永远在同一个坐标上。 */

  /** 当前页签该画哪一颗 ＋。首页与「我的」没有「新建」语义，详情页的主线是「读」，都不画。 */
  function fabHtml() {
    if (state.postViewId || recViewId != null) return '';
    if (state.tab === 'calendar') {
      return `<button type="button" class="fab" data-act="todo-new" title="添加待办" aria-label="添加待办">
          <span class="fab-plus" aria-hidden="true">＋</span>
        </button>`;
    }
    if (state.tab === 'moments') {
      /* 草稿条数角标不能丢：它挂在这个入口上，是「你有一半没写完的东西」的唯一提示 */
      const draftCount = state.compose.images.length + state.compose.videos.length
        + (String(state.compose.text || '').trim() ? 1 : 0) + (String(state.compose.tags || '').trim() ? 1 : 0);
      return `<button type="button" class="fab" data-act="post-compose" title="发布动态" aria-label="发布动态">
          <span class="fab-plus" aria-hidden="true">＋</span>
          ${draftCount ? `<span class="fab-badge">${draftCount}</span>` : ''}
        </button>`;
    }
    if (state.tab === 'records') {
      return `<button type="button" class="fab" data-act="rec-new" title="添加记录" aria-label="添加记录">
          <span class="fab-plus" aria-hidden="true">＋</span>
        </button>`;
    }
    return '';
  }

  /** 把 ＋ 画进 #fab-layer（内容没变就不动 DOM），hop=true 时让它跳一下。
   *  跳一次而不是常驻浮动：常驻会一直吸走注意力，只在「换了一屏」这个时刻抖一下才像反馈。 */
  function paintFab(hop) {
    const host = $('#fab-layer');
    if (!host) return;
    const want = fabHtml();
    if (host.dataset.sig !== want) {
      host.innerHTML = want;
      host.dataset.sig = want;
    }
    const btn = host.querySelector('.fab');
    if (!btn || !hop) return;
    /* 先摘类再同名加回，浏览器不会重启动画 —— 读一次布局强制回流（只在真要播时付这个代价） */
    btn.classList.remove('hop');
    void btn.offsetWidth;
    btn.classList.add('hop');
  }

  /* ═══ v6.5.0：导航当前项的「玻璃胶囊」 ═══════════════════════════
     用户要的是「切换时胶囊滑过去、移动中沿方向拉长、到位弹性回弹、边缘一圈细高光」。
     做法：整条导航里只放一个绝对定位的 .tab-ink（见 index.html），位移用 transform、
     拉伸用内层 i 的 scale —— 两者各走一条 transition：
       · 位移：0.44s 的减速曲线，快出慢入，像被推过去而不是匀速平移；
       · 拉伸：移动期间沿移动轴放大到 1.16，落地后靠 0.5s 的弹性曲线回到 1（会过冲一次）。
     ★ 位移和拉伸必须分两层：写在同一个 transform 上，回弹会把位置一起弹偏。
     ★ 尺寸用 width/height 而不是 scale：玻璃胶囊的圆角与描边要按真实尺寸画，
       scale 会把 1px 描边一起拉粗。 */
  let tabInkTimer = null;
  function moveTabInk(animate) {
    const ink = $('#tab-ink');
    const bar = $('#tabbar');
    if (!ink || !bar) return;
    const btn = bar.querySelector('button.on');
    if (!btn || !btn.offsetWidth) { ink.style.opacity = '0'; return; }
    const x = btn.offsetLeft;
    const y = btn.offsetTop;
    const w = btn.offsetWidth;
    const h = btn.offsetHeight;
    const placed = ink.dataset.placed === '1';
    const px = Number(ink.dataset.x || 0);
    const py = Number(ink.dataset.y || 0);
    ink.style.opacity = '1';
    ink.style.width = w + 'px';
    ink.style.height = h + 'px';
    ink.style.transform = `translate3d(${x}px, ${y}px, 0)`;
    ink.dataset.x = String(x);
    ink.dataset.y = String(y);
    ink.dataset.placed = '1';
    const dx = x - px;
    const dy = y - py;
    if (!animate || !placed) { ink.classList.remove('moving', 'v', 'h'); return; }
    /* ★ 位置没变就**别动**正在播的拉伸：切页签会连着 render 两次（一次换页签、
       一次数据回来），第二次把 moving 摘掉的话，拉伸刚起头就被收回去，等于没动画。 */
    if (!dx && !dy) return;
    /* 方向没变就别重新加类 —— remove + add 会把正在播的拉伸从头再来一遍，
       屏幕上看到的是「拉一下、缩回、再拉一下」。 */
    const want = Math.abs(dy) >= Math.abs(dx) ? 'v' : 'h';
    const cur = ink.classList.contains('moving') ? (ink.classList.contains('v') ? 'v' : 'h') : '';
    if (cur !== want) {
      ink.classList.remove('v', 'h');
      ink.classList.add('moving', want);
    }
    clearTimeout(tabInkTimer);
    tabInkTimer = setTimeout(() => ink.classList.remove('moving', 'v', 'h'), 520);
  }

  /* v6.0.3：桌面判定（≥768px 与 CSS 的断点同一口径）。
     动态 / 记录本 / 记账明细的形态都要按它分叉，只认这一个函数，别各处写 matchMedia。 */
  function isDesk() {
    /* jsdom 没有 matchMedia —— 测试环境按移动端口径（与「手机优先」一致）。
       浏览器里永远走 matchMedia，断点 768px 与 CSS 完全同口径。 */
    if (typeof window.matchMedia !== 'function') return false;
    return window.matchMedia('(min-width: 768px)').matches;
  }

  /* v6.5.0：PC 判定（≥1024）—— 这是「侧栏形态」的断点，与 isDesk（≥768）分开。
     三页的筛选行要在 PC 端并进顶栏那一行，只有 ≥1024 才是真正的「PC 版式」；
     768~1023 是平板，顶栏还在但侧栏不在，筛选行留在页面里更清楚。 */
  function isWide() {
    if (typeof window.matchMedia !== 'function') return false;
    return window.matchMedia('(min-width: 1024px)').matches;
  }

  /* v6.0.5：收起搜索框的唯一实现。
     ★ 「点一下放大镜收起」和「点别处收起」必须走同一段逻辑 ——
       否则两条路会分叉成「一边清空了关键词、一边留着」，
       表现就是「搜索框没了，列表还在按上一个词过滤」。 */
  function collapseAppSearch() {
    const cfg = APP_SEARCH[state.tab];
    if (!cfg) return;
    if (!state[cfg.flag] && !String(state[cfg.query] || '').trim()) return;
    state[cfg.flag] = false;
    if (cfg.query) state[cfg.query] = '';
    clearSearchInput(cfg.input);
    /* 待办那两个联动状态跟关键词绑定 —— 关键词没了它们必须一起归零，
       否则会出现「搜索框收起了、列表却仍停在放大后的条数 / 周期分区还展开着」。 */
    if (state.tab === 'calendar') {
      state.todoShown = state.todoPageSize;
      state.repeatOpen = false;
    }
    render();
  }

  /* 顶部菜单条那颗放大镜「搜的是哪一页」—— 首页与「我的」没有列表可搜，按钮直接不出现。 */
  const APP_SEARCH = {
    calendar: { flag: 'todoSearchOpen', query: 'todoQuery', input: 'todo-search', label: '搜索待办' },
    moments: { flag: 'postSearchOpen', query: 'postQuery', input: 'post-query', label: '搜索动态' },
    records: { flag: 'recSearchOpen', query: 'recQuery', input: 'rec-query', label: '搜索记录本' },
    bills: { flag: 'billSearchOpen', query: 'billQuery', input: 'bill-query', label: '搜索账目' },
  };


  /* ═══ 日历 ═══════════════════════════════════════════════ */

  /* 重复规则的中文标签由 repeat.js 统一提供（RULE_LABEL，含 v4.10.0 的「每天」），
     界面不再自己维护一份（加规则时不会漏改）。 */

  /* 重复规则的落点计算在 repeat.js 里，服务端提醒调度用的是同一份实现——
     两边规则必须一致，否则会出现「日历上看得见、提醒却不发」这种错位。 */
  const repeatOccurrencesInYear = (t, year) => Repeat.occurrencesInYear(t, year);
  const repeatRuleLabel = (t) => Repeat.label(t);

  /** 某条待办是否覆盖某个日期（v4.10.0 跨天：todo_date ≤ day ≤ end_date||todo_date） */
  const todoCoversDay = (t, key) => {
    if (!t.date) return false;
    if (key === t.date) return true;
    const end = t.endDate || t.date;
    return key > t.date && key <= end;
  };

  /** 日历/当日面板用的日期 → 事项映射（含重复展开），years 为需覆盖的公历年 */
  function todosByDate(years) {
    const map = new Map();
    const put = (key, t) => {
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(t);
    };
    for (const t of state.todos) {
      if (!t.date) continue;
      /* v4.28.16 需求 1：按结束条件收口的重复事项不再出现在日历上。
         主列表 / 周期卡上一版已处理，但日历走的是这条独立的数据源 ——
         漏掉它就会出现「列表里已经完成、月历圆点和当日面板还挂着」的鬼影。 */
      if (t.repeatClosed) continue;
      put(t.date, t);                           // 重复事项的基准日同样出现在日历上
      if (t.repeat || t.repeatRule) {
        for (const y of years) for (const key of repeatOccurrencesInYear(t, y)) put(key, t);
      }
      // v4.10.0：跨天待办在结束日之前的每一天都出现（文档 5.3：不是只在开始那天出现）
      if (t.endDate && t.endDate > t.date) {
        let d = Date.parse(t.date + 'T00:00:00Z') + 86400000;
        const endMs = Date.parse(t.endDate + 'T00:00:00Z');
        for (; d <= endMs; d += 86400000) {
          const key = new Date(d).toISOString().slice(0, 10);
          if (!map.has(key) || !map.get(key).includes(t)) put(key, t);
        }
      }
    }
    for (const list of map.values()) {
      list.sort((a, b) => (a.startTime || '99:99').localeCompare(b.startTime || '99:99') || a.id - b.id);
    }
    return map;
  }

  /* ── 日历跳转（v4.3.3 需求 7）────────────────────────────
     点左上角「2026年10月」→ 输入年月日，直接跳到那一天。
     为什么需要：查明年的生日、翻多年前的记录、看某个月的周期提醒，
     靠「上个月」箭头一下一下点几十次不现实。
     待办日历与动态日历共用一个弹窗，只有确认后写回的目标不同。 */

  function openDateJump(kind, y, m, d) {
    const now = new Date();
    const yy = Number(y) || now.getFullYear();
    const mm = Number(m) || now.getMonth() + 1;
    const dd = Number(d) || now.getDate();
    openModal({
      title: '跳到指定日期 · 首页日历',
      body: `
        <div class="field"><span>年</span>
          <input type="number" data-mk="jy" min="1900" max="2200" value="${yy}" inputmode="numeric"></div>
        <div class="field"><span>月</span>
          <input type="number" data-mk="jm" min="1" max="12" value="${mm}" inputmode="numeric"></div>
        <div class="field"><span>日</span>
          <input type="number" data-mk="jd" min="1" max="31" value="${dd}" inputmode="numeric"></div>
        <small class="field-hint">日填超过当月天数时，会自动夹到当月最后一天（不会跳到下个月）。</small>`,
      foot: `
        <div class="spacer"></div>
        <button type="button" class="btn-ghost" data-act="modal-close">取消</button>
        <button type="button" class="btn-primary" data-act="date-jump-ok" data-kind="${esc(kind)}">跳转</button>`,
    });
  }

  function applyDateJump(kind) {
    const y = Math.round(Number(modalValue('jy')) || 0);
    const m = Math.round(Number(modalValue('jm')) || 0);
    if (!(y >= 1900 && y <= 2200) || !(m >= 1 && m <= 12)) {
      toast('请填写正确的年份（1900–2200）与月份（1–12）', 'err');
      return;
    }
    // 夹到当月最后一天：填「2 月 31 日」跳去 3 月 3 日是最容易让人以为「跳错了」的坑
    const dim = new Date(y, m, 0).getDate();
    const d = Math.min(dim, Math.max(1, Math.round(Number(modalValue('jd')) || 1)));
    const key = `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    /* v6.0.1：只有首页一张月历了，跳完必须把「当月账目聚合 + 那天明细」一起拉回来 */
    state.cursor = { y, m: m - 1 };
    state.selected = key;
    state.homePostId = 0;
    state.homeDayLoaded = '';
    state.homeDayBills = null;
    closeModal();
    render();
    Promise.all([refreshHomeMonth(), refreshHomeDay()]).then(render).catch(() => {});
  }

  /** 动态按「哪一天发的」归堆 —— 首页日历的圆点与当天聚合都吃这一份 */
  function postsByDate() {
    const map = new Map();
    state.posts.forEach((p) => {
      const k = dateKey(new Date(p.publishedAt || p.createdAt));
      if (!map.has(k)) map.set(k, []);
      map.get(k).push(p);
    });
    return map;
  }

  /**
   * v4.5.0 需求 4：「那天写的共创」也单独归一次日。
   *
   * 共创有自己的创建时间，可能和原帖不是同一天（前天发帖、昨天补充）。
   * 只按**原帖**的 createdAt 分组的话，昨天那一格看起来「什么都没有」，
   * 共创内容在日历上彻底消失。
   *
   * ★ 只收「与原帖不同天」的共创：同一天的那条在原帖卡片里已经看得到，
   *   再列一遍就是重复内容。跨天的这条会标注「补充了 X 的动态」，
   *   既能在日历上被发现，也不会让人误以为是一篇新动态。
   */
  function contribExtrasByDate() {
    const map = new Map();
    state.posts.forEach((p) => {
      const postKey = dateKey(new Date(p.publishedAt || p.createdAt));
      for (const c of (p.contributions || [])) {
        const ck = dateKey(new Date(c.createdAt));
        if (!ck || ck === postKey) continue;
        if (!map.has(ck)) map.set(ck, []);
        map.get(ck).push({ post: p, contrib: c, postKey });
      }
    });
    return map;
  }

  /* ═══ 首页日历（v6.0.1）══════════════════════════════════════════════
     原来待办 / 动态 / 记账各有一张自己的月历，同一件「某一天发生了什么」
     要在三个页签里翻三次；三张月历长得几乎一样，却各自记着「我翻到了哪个月」。
     现在合成一张：格子上三类标记点（待办 / 动态 / 账目），下面接「当天聚合」。

     ★ 为什么复用 state.cursor / state.selected：
       这两个字段本来就是「月历光标 + 选中日」，原先只有待办日历在用。
       待办日历撤掉后正好归这里 —— 翻月、点日期、跳转这些老行为一个字都不用改。
     ★ 记账必须单独拉（GET /api/bills/calendar?month=YYYY-MM）：
       待办与动态本地已有全量数据，账目只有服务端按月聚合。而且**认月份** ——
       homeMonthLoaded 不是当前月就不画金额，否则从 11 月翻回 12 月那一瞬间，
       格子里还挂着 11 月的账，看上去像是「这个月花了这么多」。
     ═══════════════════════════════════════════════════════════════════ */

  function homeMonthKey() {
    const { y, m } = state.cursor;
    return y + '-' + String(m + 1).padStart(2, '0');
  }

  async function refreshHomeMonth() {
    const key = homeMonthKey();
    /* v5.6.2 需求 3：首页日历按「自己 + 所在公共账本全部成员」统计（没加入账本时就是自己） */
    state.homeMonth = await api('/api/bills/calendar?month=' + key + '&scope=visible');
    state.homeMonthLoaded = key;
  }

  /** 选中那天的账单明细（当月聚合里那天没有账就不发请求） */
  async function refreshHomeDay() {
    const key = state.selected || todayKey();
    if (state.homeMonthLoaded === homeMonthKey()) {
      const dm = ((state.homeMonth && state.homeMonth.days) || []).find((d) => d.date === key);
      if (!dm || !dm.count) {
        state.homeDayBills = [];
        state.homeDayLoaded = key;
        return;
      }
    }
    /* v5.6.2 需求 3：当日聚合同样按「自己 + 所在公共账本全部成员」拉取 */
    const qs = new URLSearchParams({ from: key, to: key, limit: '200', scope: 'visible' });
    const out = await api('/api/bills?' + qs.toString());
    state.homeDayBills = out.bills || [];
    state.homeDayLoaded = key;
  }

  /** 翻月 / 回今天：记账聚合要跟着重拉，否则金额与圆点还停在上一月 */
  function homeShiftMonth(delta) {
    state.cursor.m += delta;
    if (state.cursor.m < 0) { state.cursor.m = 11; state.cursor.y--; }
    if (state.cursor.m > 11) { state.cursor.m = 0; state.cursor.y++; }
    state.calAnim = delta > 0 ? 'left' : 'right';   // render() 消费一次后清空
    /* 选中日跟着落到新月份的同一天，越界夹到月末 —— 否则翻到 11 月后
       「当天聚合」还挂着 12 月 31 日，而这一屏明明是 11 月。 */
    const dim = new Date(state.cursor.y, state.cursor.m + 1, 0).getDate();
    const day = Math.min(Number(String(state.selected || '').slice(8, 10)) || 1, dim);
    state.selected = `${state.cursor.y}-${String(state.cursor.m + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    state.homePostId = 0;
    render();
    Promise.all([refreshHomeMonth(), refreshHomeDay()]).then(render).catch(() => {});
  }

  function homeToday() {
    const n = new Date();
    state.cursor = { y: n.getFullYear(), m: n.getMonth() };
    state.selected = todayKey();
    state.homePostId = 0;
    render();
    Promise.all([refreshHomeMonth(), refreshHomeDay()]).then(render).catch(() => {});
  }

  /** 点某天：换成「那一天的聚合」。日账单明细按需拉，不等它也能先画出来 */
  function homePickDate(key) {
    state.selected = key;
    state.homePostId = 0;
    state.homeDayLoaded = '';
    state.homeDayBills = null;
    render();
    refreshHomeDay().then(render).catch(() => {});
  }

  function homeHtml() {
    /* 当天聚合里点开一条动态 → 就地换成动态详情（同一页，不是弹窗也不是跳页签）。
       理由与动态页详情一致：点赞 / 评论 / 一起写全以「改完重绘整页」收尾，
       做成页内视图后重绘的就是它本身，数据天然同步。 */
    if (state.homePostId) {
      const p = state.posts.find((x) => Number(x.id) === Number(state.homePostId));
      if (p) return postDetailHtml(p, { act: 'home-post-close', title: '当天动态' });
      state.homePostId = 0;
    }
    return homeCalHtml() + homeAggHtml();
  }

  /* v6.0.4：ISO 周序号（周一为一周之始，与表头「一二三四五六日」同基准）。
     月历左侧那一列「第几周」用它 —— 不能用「本月第几周」，否则跨月的那一行
     会同时属于两个月，两个都算对、却对不上。 */
  function isoWeekNo(d) {
    const t = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
    const wd = t.getUTCDay() || 7;
    t.setUTCDate(t.getUTCDate() + 4 - wd);
    const ys = new Date(Date.UTC(t.getUTCFullYear(), 0, 1));
    return Math.ceil((((t - ys) / 86400000) + 1) / 7);
  }

  function homeCalHtml() {    const { y, m } = state.cursor;
    const byTodo = todosByDate([y - 1, y, y + 1]);   // 月视图首尾可能跨年
    const byPost = postsByDate();
    const byExtra = contribExtrasByDate();
    const billsOk = state.homeMonthLoaded === homeMonthKey();
    const byBill = new Map(((billsOk && state.homeMonth && state.homeMonth.days) || [])
      .map((d) => [d.date, d]));
    const first = new Date(y, m, 1);
    /* demo 的月历是周一起头（一 二 三 四 五 六 日）。
       老代码是周日起头 —— 同一张网格、同一个 startOffset 公式换个基准即可。 */
    const startOffset = (first.getDay() + 6) % 7;
    const daysInMonth = new Date(y, m + 1, 0).getDate();
    let nTodo = 0;
    let nPost = 0;
    /* v6.7.0 需求 4：月统计的待办按「条」算，重复事件一个月只算 1 次。
       原来是把每天格子里的条数累加 —— 一条「每天」的待办在 31 天的月份会被
       数成 31 条，数字一进月就虚高。这里用 id 去重：跨天待办、重复事项
       在本月都只贡献 1。 */
    const todoSeen = new Set();
    const cells = [];

    /* v6.0.7：按本月实际需要算行数 —— 老代码死守 42 格，2026-12 只需要 5 行，
       第 6 行整行都是下月 4–10 号，手机上一整行 50px 白占，首屏因此少看两条待办。
       通行做法：末行至少含一个本月日期，不够才补。 */
    const calRows = Math.ceil((startOffset + daysInMonth) / 7);
    for (let i = 0; i < calRows * 7; i++) {
      /* v6.0.4：每 7 格的前面插一格周号 —— 月历因此多出左侧一列「第几周」。
         含今天的那一行加 .now：扫一眼就知道现在第几周，不用自己去数。 */
      if (i % 7 === 0) {
        const rowStart = new Date(y, m, i - startOffset + 1);
        let rowHasToday = false;
        for (let k = 0; k < 7; k++) {
          if (dateKey(new Date(y, m, i - startOffset + 1 + k)) === todayKey()) { rowHasToday = true; break; }
        }
        cells.push(`<span class="cal-wk${rowHasToday ? ' now' : ''}" aria-hidden="true">${isoWeekNo(rowStart)}</span>`);
      }
      const dayNum = i - startOffset + 1;
      const d = new Date(y, m, dayNum);
      const key = dateKey(d);
      const other = dayNum < 1 || dayNum > daysInMonth;
      const nT = (byTodo.get(key) || []).length;
      const nP = (byPost.get(key) || []).length + (byExtra.get(key) || []).length;
      const bil = byBill.get(key);
      if (!other) {
        for (const t of (byTodo.get(key) || [])) {
          if (todoSeen.has(t.id)) continue;
          todoSeen.add(t.id);
          nTodo++;
        }
        nPost += nP;
      }
      const label = Lunar.dayLabel(d.getFullYear(), d.getMonth() + 1, d.getDate());
      const l = Lunar.solar2lunar(d.getFullYear(), d.getMonth() + 1, d.getDate());
      const fest = !!(l && l.festival) || /^(春节|元宵|端午|中秋|除夕|元旦|清明)$/.test(label);
      /* 三类标记点：圆点=待办 / 菱形=动态 / 圆角方=账目（三种形状，不只靠颜色区分，
         色弱和暗色主题下也分得清）。没有的那一类不画空点占位。 */
      const mark = (nT ? '<i class="d-todo"></i>' : '')
        + (nP ? '<i class="d-post"></i>' : '')
        + (bil && bil.count ? '<i class="d-bill"></i>' : '');
      cells.push(
        `<button type="button" class="cal-cell hcell${other ? ' other' : ''}` +
        `${key === todayKey() ? ' today' : ''}${key === state.selected ? ' selected' : ''}"` +
        ` data-act="pick-date" data-date="${key}"` +
        ` aria-label="${d.getDate()} 日，待办 ${nT} 条，动态 ${nP} 条">` +
        `<span class="d-num">${d.getDate()}</span>` +
        `<span class="d-sub${fest ? ' fest' : ''}">${esc(label)}</span>` +
        `<span class="dots hdots">${mark}</span>` +
        '</button>',
      );
    }

    const headLunar = Lunar.solar2lunar(y, m + 1, 15);
    const spend = billsOk && state.homeMonth ? state.homeMonth.monthExpenseCents : 0;
    /* v6.7.0 需求 4：底下那行图例改成「选中这一天」的三类计数 ——
       原来写「点日期看当天」是教程式说明（点一下就知道，不必写在卡上），
       而这块地方正好空着，用来交代「你点的这天有什么」更值。 */
    const selKey = state.selected || todayKey();
    const selTodoN = new Set((byTodo.get(selKey) || []).map((t) => t.id)).size;
    const selPostN = (byPost.get(selKey) || []).length + (byExtra.get(selKey) || []).length;
    const selBillN = Number(((byBill.get(selKey) || {}).count)) || 0;
    return `
      <div class="cal-hero hg-hero">
        <div class="ch-row">
          <button type="button" class="ch-jump" data-act="cal-jump" title="点击跳转到指定年月日">
            <h1>${m + 1} 月<small>${y}</small></h1>
          </button>
          <div class="ch-nav">
            <button type="button" class="icon-btn" data-act="cal-prev" title="上个月" aria-label="上个月">‹</button>
            <button type="button" class="btn-ghost btn-sm" data-act="cal-today">今天</button>
            <button type="button" class="icon-btn" data-act="cal-next" title="下个月" aria-label="下个月">›</button>
          </div>
        </div>
        <div class="ch-stat">
          <span><i class="lg d-todo"></i>待办 <b>${nTodo}</b></span>
          <span><i class="lg d-post"></i>动态 <b>${nPost}</b></span>
          <span><i class="lg d-bill"></i>支出 <b>¥${fmtYuan(spend)}</b></span>
        </div>
        ${headLunar ? `<div class="ch-lunar">${esc(headLunar.ganzhi)}年 · ${esc(headLunar.zodiac)}年</div>` : ''}
        <div class="cal-week"><span class="cal-wk-h" aria-hidden="true">周</span>${['一', '二', '三', '四', '五', '六', '日']
          .map((w) => `<span class="${'六日'.indexOf(w) >= 0 ? ' wk' : ''}">${w}</span>`).join('')}</div>
        <div class="cal-grid" data-cal="home">${cells.join('')}</div>
        <div class="ch-legend">
          <span><i class="lg d-todo"></i>待办 <b>${selTodoN}</b></span>
          <span><i class="lg d-post"></i>动态 <b>${selPostN}</b></span>
          <span><i class="lg d-bill"></i>账目 <b>${selBillN}</b></span>
        </div>
      </div>`;
  }

  function homeAggHtml() {
    const key = state.selected || todayKey();
    const [y, m, d] = key.split('-').map(Number);
    const lunar = Lunar.solar2lunar(y, m, d);
    const term = Lunar.solarTerm(y, m, d);
    const isToday = key === todayKey();
    const todos = todosByDate([y]).get(key) || [];
    const posts = postsByDate().get(key) || [];
    const extras = contribExtrasByDate().get(key) || [];
    const bills = state.homeDayLoaded === key ? (state.homeDayBills || []) : null;
    const spend = bills
      ? bills.filter((b) => b.kind !== 'income').reduce((s, b) => s + (b.amountCents || 0), 0)
      : 0;
    const nPost = posts.length + extras.length;
    const week = WEEK_CN[new Date(y, m - 1, d).getDay()];
    const empty = !todos.length && !nPost && bills !== null && !bills.length;

    const TODO_ROW = (t) => todoHtml(t, { showDate: false, dayKey: key });
    /* 动态那一行点开的是**原帖详情**（共创就挂在原帖下面），所以 extras 也指向 post.id */
    const POST_ROW = (p) => `
        <div class="li ag-row" data-act="home-post-open" data-id="${p.id}" role="button" tabindex="0"
             title="查看这条动态">
          ${avatarHtml(p.ownerName)}
          <div class="li-b">
            <b>${esc(p.ownerName)} 发布了动态</b>
            <small>${esc(fmtTime(p.publishedAt || p.createdAt))}${p.content
              ? ` · ${esc(p.content.slice(0, 20))}${p.content.length > 20 ? '…' : ''}` : ''}</small>
          </div>
          <span class="li-go">›</span>
        </div>`;
    const EXTRA_ROW = (it) => `
        <div class="li ag-row" data-act="home-post-open" data-id="${it.post.id}" role="button" tabindex="0"
             title="查看这条动态">
          ${avatarHtml(it.contrib.ownerName)}
          <div class="li-b">
            <b>${esc(it.contrib.ownerName)} 一起写了动态</b>
            <small>补充 ${esc(it.post.ownerName)} ${esc(humanDate(it.postKey))} 的动态 · ${esc(fmtTime(it.contrib.createdAt))}</small>
          </div>
          <span class="li-go">›</span>
        </div>`;
    const BILL_ROW = (b) => `
        <div class="li ag-row" data-act="home-bill-open" data-id="${b.id}" role="button" tabindex="0"
             title="看这笔账">
          <span class="ag-ico">${mi('receipt')}</span>
          <div class="li-b">
            <b>${esc(b.category)}<span class="money ${b.kind === 'income' ? 'in' : 'out'}">${moneySigned(b.kind, b.amountCents)}</span></b>
            <small>${esc(b.ownerName)}${b.note ? ` · ${esc(b.note)}` : ''}${b.platform ? ` · ${esc(b.platform)}` : ''}</small>
          </div>
          <span class="li-go">›</span>
        </div>`;

    return `
      <div class="card day-agg">
        <div class="da-head">
          <div class="da-date">
            <b>${m}月${d}日 星期${week}</b>
            <small>${lunar ? `${esc(lunar.monthName)}${esc(lunar.dayName)}` : ''}${term ? ` · ${esc(term)}` : ''}${isToday ? ' · 今天' : ''}</small>
          </div>
          <span class="pill">当天聚合</span>
        </div>

        <section class="ag-sec">
          <div class="ag-head">
            <h4>${mi('todo-new')}待办${todos.length ? `<span class="pill">${todos.length}</span>` : ''}</h4>
            <button type="button" class="ag-add" data-act="todo-new" data-date="${key}"
                    title="给这一天加一条待办" aria-label="给这一天加一条待办">＋</button>
          </div>
          ${todos.length ? todos.map(TODO_ROW).join('') : '<div class="ag-empty">这一天没有安排</div>'}
        </section>

        <section class="ag-sec">
          <div class="ag-head">
            <h4>${mi('post-new')}动态${nPost ? `<span class="pill">${nPost}</span>` : ''}</h4>
            <button type="button" class="ag-add" data-act="post-compose"
                    title="发一条动态" aria-label="发一条动态">＋</button>
          </div>
          ${nPost ? posts.map(POST_ROW).join('') + extras.map(EXTRA_ROW).join('')
            : '<div class="ag-empty">这一天没有动态</div>'}
        </section>

        <section class="ag-sec">
          <div class="ag-head">
            <h4>${mi('receipt')}记账${bills ? (bills.length ? `<span class="pill">${bills.length} 笔</span>` : '') : ''}</h4>
            ${bills && bills.length
              ? `<span class="ag-sum">支出 ¥${fmtYuan(spend)}</span>`
              : `<button type="button" class="ag-link" data-act="home-goto-bills">去记账 ›</button>`}
          </div>
          ${bills === null
            ? '<div class="ag-empty">正在读这一天的账…</div>'
            : (bills.length ? bills.map(BILL_ROW).join('') : '<div class="ag-empty">这一天没有记账</div>')}
        </section>

        ${empty ? '<div class="ag-foot">这一天全空着 —— 正好安排点什么。</div>' : ''}
      </div>`;
  }

  /* v4.21.0 需求 2：完成状态统一口径 ——
     一次性待办看 todos.done；重复事项看「今天这次」（doneToday，服务端按落点日算）。
     v4.28.15：按结束条件收口的重复事项（repeatClosed）一律算完成 ——
     这是「结束条件满足了就进已完成列表」的唯一判据，列表筛选、计数、排序都引用它。 */
  function todoDoneOf(t) {
    if (t.repeatClosed) return true;
    return Repeat.rule(t) ? !!t.doneToday : !!t.done;
  }

  function todoSort(list) {
    // 重复事项按「今天」排（它在列表里代表的是今天这一次），一次性待办按自己的日期
    const dk = (t) => (Repeat.rule(t) ? todayKey() : (t.date || '9999-12-31'));
    return list.slice().sort((a, b) => {
      const da = todoDoneOf(a);
      const db2 = todoDoneOf(b);
      if (da !== db2) return da ? 1 : -1;
      if (da) return dk(b).localeCompare(dk(a)) || b.id - a.id;
      return dk(a).localeCompare(dk(b)) || (a.startTime || '99:99').localeCompare(b.startTime || '99:99') || a.id - b.id;
    });
  }

  /* ── v4.28.15 需求 2：这条待办右上角有哪些角标 ────────────────────────
     返回 [{ key, label, desc }]：
       key   → 同时是 CSS 类名 .tcg-<key> 与图标文件 icons/ui/tcg-<key>.svg
       label → 角标的一句话名字（说明卡里的小标题）
       desc  → 具体含义（悬浮 title / 说明卡里的说明）

     历史（v4.28.11 需求 4）：角标 = 这条待办的「属性一览」——
       ① 纯标签型的信息（重要 / 稍后 / 仅自己）从 meta 行搬上来，
          不再和日期、参与人挤在一行；
       ② 角标是索引不是清单：具体数值（每几分钟催、提前几天、下次哪天）
          仍留在 meta 行；
       ③ 手机上最多显示 3 个，多出来的折成 +N；PC（≥1024px）全部铺开。
          ★ 渲染层一律输出全部，谁显示谁隐藏交给 CSS 断点 ——
            用 JS 按窗口宽度切片会在缩放 / 转屏后失效（还要监听 resize）。

     ★ 唯一实现：todoHtml() 画角标、openCornerSheet() 展开说明都调它。
       分成两处各写一套，迟早出现「说明卡里说 6 个、列表里只有 5 个」。 */
  function todoCorners(t) {
    const list = [];
    if (t.urgeMinutes > 0) {
      list.push({ key: 'urge', label: '催促完成', desc: `到点后每 ${t.urgeMinutes} 分钟催一次，直到你勾掉它` });
    }
    if (t.repeatRule || t.repeat) {
      list.push({
        key: 'repeat',
        label: '重复事项',
        desc: `按「${repeatRuleLabel(t) || Repeat.RULE_LABEL[t.repeatRule || t.repeat] || '重复'}」自动排下一次`,
      });
    }
    if (Number(t.advanceDays) > 0 || String(t.advanceText || '').trim()) {
      list.push({ key: 'adv', label: '提前提醒', desc: t.advanceText || `提前 ${t.advanceDays} 天提醒` });
    }
    if (Number(t.recordId) > 0) {
      list.push({ key: 'rec', label: '记录本来源', desc: '从「记录本」里带进来的事项' });
    }
    /* ★ 挑图标的标准是「18px 里认得出形状」：❗ 在 Windows 上是细红杠 → 用旗；
       💤 在 18px 会糊成色块 → 用月亮。线描 SVG 不再受各系统字体字形影响。 */
    /* v6.0.5：重要程度整体下线 —— 这两枚角标连同表单里的选择器一起去掉了。
       库里的列保留（老数据不破坏），但不再读、不再写、不再显示。 */
    if (t.visibility === 'private') list.push({ key: 'priv', label: '可见范围', desc: visBadgeText(t) });
    if (t.repeatEnded) {
      list.push({
        key: 'ended',
        label: '已结束',
        desc: t.repeatClosed
          ? '结束条件已满足，该推的提醒都推完了，不会再响'
          : '这串重复已经结束，不会再提醒',
      });
    }
    return list;
  }

  /**
   * v4.28.15 需求 2：点任意角标 → 一次把这条待办的**全部**角标与含义列出来。
   *
   * ★ 为什么不是「只解释被点的那个」：
   *   手机上没有 hover，title 永远不会显示；而用户点 ⏰ 的时候，多数是想知道
   *   「这一排图标到底都在说什么」。只解释一个，等于让他一个个点过去。
   * ★ 关闭交互按移动端设计（这是需求里明确要求的一半）：
   *   ① 底部升起 —— .modal-layer 在手机上本来就是 align-items:flex-end；
   *   ② 点遮罩关闭用 click 而不是 mousedown：触摸合成的 click 各浏览器都派发，
   *      mousedown 在部分移动浏览器里不派发（那样「点外面没反应」）；
   *   ③ 头部 ✕ 与底部「知道了」两个大按钮，都在拇指可达的位置；
   *   ④ Esc 也能关（桌面 / 键盘用户）—— 见 keydown 委托里的处理。
   */
  function openCornerSheet(t) {
    const list = todoCorners(t);
    if (!list.length) return;
    openModal({
      title: '右上角小图标说明',
      body: `
        <div class="corner-legend" data-corner-for="${Number(t.id) || 0}">
          <div class="cl-cap">这条待办右上角一共有 <b>${list.length}</b> 个小图标，含义如下：</div>
          ${list.map((c) => `
            <div class="cl-row" data-corner="${esc(c.key)}">
              <span class="tcg tcg-${c.key} tcg-ico"><span class="ico ico-tcg-${c.key}" aria-hidden="true"></span></span>
              <div class="cl-body">
                <div class="cl-name">${esc(c.label)}</div>
                <div class="cl-desc">${esc(c.desc)}</div>
              </div>
            </div>`).join('')}
        </div>`,
      foot: `${Number(t.id) ? `<button type="button" class="btn-ghost" data-act="todo-corner-edit" data-id="${Number(t.id)}">编辑这条待办</button><div class="spacer"></div>` : ''}
        <button type="button" class="btn-primary" data-act="modal-close">知道了</button>`,
      onMount: (layer) => {
        /* 点遮罩（= 弹窗外的暗色区域）关闭。移动端友好，且不必依赖 mousedown。 */
        layer.addEventListener('click', (ev) => { if (ev.target === layer) closeModal(); });
      },
    });
  }

  /* v5.0.0：待办 meta 行的线描图标（14px，随文字色）。
     ★ 全部走 icons/ui 同一套，原 emoji 全部撤掉 —— 不同平台 emoji 字形不一、
       缩放后糊成一团，和右上角已是线描的角标放一起尤其违和。 */
  const mi = (n) => `<span class="ico ico-${n} mi" aria-hidden="true"></span>`;

  function todoHtml(t, opts) {
    const o = opts || {};
    // v4.10.0：周期判定走 repeat.js 统一读取（repeat_rule 优先、repeat 回落）
    const isRepeat = !!(t.repeat || t.repeatRule);
    /* v4.21.0 需求 2 / v4.28.0 修正：重复事项也能勾 —— 但勾的是「今天这一行代表的落点」。
       提前 N 天提醒时，今天这一行代表的是 N 天后的那个落点（服务端算好放在 rowOccDate），
       所以不能再用「今天是不是落点」来判断能否勾，也不能阻止勾「将来那个落点」——
       用户此刻要表达的是「这件事今天处理完了，别再提醒我」。
       日历日面板（opts.dayKey）仍然只允许勾不晚于今天的落点。 */
    const useRowKey = !o.dayKey && !!t.rowOccDate;
    const tickDay = String(o.dayKey || (useRowKey ? t.rowOccDate : todayKey())).slice(0, 10);
    const repeatTickable = isRepeat && Repeat.isOccurrence(t, tickDay)
      && (useRowKey || tickDay <= todayKey());
    const doneNow = t.repeatClosed ? true : (isRepeat
      ? (useRowKey ? !!t.doneToday : (tickDay === todayKey() && !!t.doneToday))
      : !!t.done);
    const noTick = o.noTick != null ? o.noTick : (isRepeat && !repeatTickable);
    const meta = [];
    /* v4.28.7：一次性事项过了提醒时刻还没勾 → 标「已过期」。
       判定在服务端做（与发信同一套时区口径），前端只负责显示；
       重复事项恒为 false —— 它们每天重置，标「已过期」只会每天闪一次。 */
    if (t.expired) meta.push('<span class="badge expired" title="已过提醒时间且还没有完成">已过期</span>');
    if (t.repeat || t.repeatRule) {
      // ★ 重复事项显示「下一次提醒」而不是当初建这条时填的日期。
      //   基准日可能是好几年前（比如 2020 年建的结婚纪念日），显示出来只会让人困惑；
      //   用户真正关心的是「下一次什么时候提醒我」。数据由服务端算好下发
      //   （服务端调度用的是同一套落点与提前天数，显示与实际发信时间必然一致）。
      const key = t.nextRemindKey || t.nextOccurrence || '';
      const text = nextRemindText(key, t.nextRemindTime);
      const advance = Number(t.advanceDays) || 0;
      /* v4.28.8：系列已收口（按时间到期 / 按次数发够 / 手动结束）→ 不再显示「下次提醒」。
         否则一条结束了的每周提醒还会写着「下次提醒 下周三」，而它永远不会再响。 */
      if (t.repeatEnded) {
        /* v4.28.11：这个状态也搬到右上角角标（✅）了，这里不再重复一遍 */
      } else {
        meta.push(`<span class="next-remind" title="${esc(advance > 0
          ? `提前 ${advance} 天提醒（事项本身在 ${t.nextOccurrence || key}）`
          : '到点当天提醒')}">${mi('alarm')} 下次提醒 ${esc(text || '—')}` +
          `${advance > 0 ? `<i class="adv-tag">提前${advance}天</i>` : ''}</span>`);
      }
      /* v6.7.0 需求 1：今天这一次已经勾过 → 明确写出来。
         不写的话这一行只剩「下次提醒 明天 08:00」，用户会以为刚才那一下勾丢了
         （周期卡本身就是「它还在」的地方，必须能看出「今天已经做过」）。 */
      if (t.doneToday) {
        meta.push('<span class="badge done-today" title="今天这一次已完成，明天 / 下个周期照常提醒">✓ 今天已完成</span>');
      }
      /* v4.19.0 需求 2-1：重复事项的关键信息补全 —— 旧版只有一个短徽标（「每天」）
         和「下次提醒」，看不出「几点提醒、这个点是哪来的」。
         现在把三件事拆开讲清楚：
           ① 🔁 规则（每天 / 每周公历 星期三 / 每年公历 5月20日…）
           ② 🕐 提醒时间（本条单独设的，或跟随「待办提醒」默认时间）
           ③ ⏰ 下次提醒的具体日期与时刻（上面那条） */
    /* v4.28.7：结束重复只在重复事项上有意义 */
      const ruleName = t.repeatRule || Repeat.rule(t);
      const ruleText = repeatRuleLabel(t) || Repeat.RULE_LABEL[ruleName] || '重复';
      meta.push(`<span class="badge repeat" title="重复规则：${esc(ruleText)}，到点自动提醒">${mi('repeat')} ${esc(ruleText)}</span>`);
      /* v4.28.15：系列已经收口（不再有下一次）时，别再写「提醒时间 08:00」——
         那条信息在一条永远不会再响的事项上只会误导人。角标 ✅ 已给出结论，
         这里补一句「已结束」，让它在「已完成」列表里读起来是一条完成的记录。 */
      if (t.repeatEnded) {
        meta.push('<span class="rep-time off">' + mi('bell-off') + ' 已结束，不会再提醒</span>');
      } else if (t.remind) {
        const rt = t.remindTime || t.nextRemindTime || '';
        if (rt) {
          meta.push(`<span class="rep-time" title="${esc(t.remindTimeIsDefault
            ? '跟随消息推送设置里的「待办提醒」默认时间'
            : '这条待办单独设置的时间')}">${mi('clock')} 提醒时间 ${esc(rt)}${t.remindTimeIsDefault ? '<i class="def-tag">默认</i>' : ''}</span>`);
        }
      } else {
        meta.push('<span class="rep-time off">' + mi('bell-off') + ' 未开启提醒</span>');
      }
    } else if (o.showDate !== false) {
      if (t.endDate && t.endDate > t.date) {
        // v4.10.0：跨天待办显示「10-21 ~ 10-23 · 共 3 天」（文档 5.2-3）
        const days = Math.round((Date.parse(t.endDate + 'T00:00:00Z')
          - Date.parse(t.date + 'T00:00:00Z')) / 86400000) + 1;
        meta.push(`<span>${mi('calendar')} ${esc(t.date)} ~ ${esc(t.endDate)} · 共 ${days} 天</span>`);
      } else {
        meta.push(`<span>${mi('calendar')} ${t.date ? esc(t.date) : '待安排'}</span>`);
      }
    }
    if (t.startTime && !t.repeat && !t.repeatRule) meta.push(`<span>${mi('clock')} ${esc(t.startTime)}${t.endTime ? '–' + esc(t.endTime) : ''}</span>`);
    if (t.participants.length) meta.push(`<span>${mi('users')} ${esc(t.participants.join('、'))}</span>`);
    /* v6.0.7：创建人已经出现在参与人里时不再重复 —— 家庭场景里「妈妈 妈妈」两个并排，
       看着像渲染出了问题。只有「别人建的、我又不是参与人」时，创建人才有信息量。 */
    if (!o.hideOwner && t.ownerName && !t.participants.includes(t.ownerName)) {
      meta.push(`<span>${mi('user')} ${esc(t.ownerName)}</span>`);
    }

    // ★ v1.6.0：徽标不再单独占一行（那样每条待办的高度会随徽标数量变化），
    //   统一并进 meta 行 —— 既保证「所有信息都留了位置」，也让每条高度一致。
    // v4.19.0：重复规则已在上面的 🔁 徽标里讲清楚，这里不再重复；🔔 只留给一次性待办。
    if (t.remind && t.date && !t.repeat && !t.repeatRule) meta.push('<span class="badge repeat">' + mi('bell') + ' 提醒</span>');
    // v4.6.0 需求 3：开了「催促完成」的待办要一眼看得出来（催多少次都可能，用户得知道它在响）
    if (t.urgeMinutes > 0) {
      meta.push(`<span class="badge urge" title="到点后每 ${t.urgeMinutes} 分钟催一次，按你选的推送渠道发：企业微信里回「已完成」就停；邮件 / 群机器人请到待办里勾一下这条">${mi('alarm')} 每 ${t.urgeMinutes} 分钟催</span>`);
    }
    /* v4.28.11 需求 4：「重要 / 稍后 / 仅自己」这三个纯标签搬到右上角角标了 ——
       它们和日期、参与人挤在同一行时，一屏五条待办全是小色块，反而看不出重点。
       角标是不占布局的，挪上去腾出这一行只放「什么时候、谁」。 */

    /* ★ v4.28.15 需求 2：角标的「是什么 / 为什么」统一由 todoCorners() 产出 ——
       列表渲染与「点角标看全部含义」的说明卡共用同一份数据，
       否则两边各写一套，迟早出现「卡里说 6 个、列表只有 5 个」。 */
    const corners = todoCorners(t);
    /* 手机：前 3 个常显、其余折叠；PC：全部常显（靠 .tcg-extra 的断点显隐）。
       +N 只在「确实被折起来」时渲染，PC 上由 CSS 隐藏。
       ★ v4.28.15 需求 2：每个角标都是 <button data-act="todo-corner">——
         手机上「悬浮看 title」根本不存在，点击才是唯一能展开含义的动作。
         桌面点它也会打开同一张说明（比原来「点角标 = 打开编辑」更符合预期：
         看到图标想问「这是什么」的人，要的不是编辑表单）。标题 / 备注 / 空白区仍是「打开编辑」。 */
    const cornerShown = corners.slice(0, 3);
    const cornerMore = corners.slice(3);
    const cornerHtml = corners.length ? `<div class="todo-corner">${
      corners.map((c, i) => `<button type="button" class="tcg tcg-${c.key} tcg-ico${i >= 3 ? ' tcg-extra' : ''}"
        data-act="todo-corner" data-id="${t.id}"
        title="${esc(c.label)}：${esc(c.desc)}" aria-label="${esc(c.label)}：${esc(c.desc)}"
        ><span class="ico ico-tcg-${c.key}" aria-hidden="true"></span></button>`).join('')
    }${cornerMore.length ? `<button type="button" class="tcg tcg-more" data-act="todo-corner" data-id="${t.id}"
        title="还有 ${cornerMore.length} 个角标：${esc(cornerMore.map((c) => c.label).join('、'))}"
        aria-label="还有 ${cornerMore.length} 个角标">+${cornerMore.length}</button>` : ''}</div>` : '';

    /* v4.28.15：按结束条件收口的给一个「静态已完成」勾 ——
       它不再是可勾的落点（明天不会回来），也不该继续显示 🔁（那是「还要重复」的意思）。 */
    const tick = t.repeatClosed
      ? '<span class="tick tick-static tick-closed" title="这串重复已按结束条件完成，不会再提醒">✓</span>'
      : noTick
        ? '<span class="tick tick-static" title="重复事项：只有它到点的那一天才能勾选完成">' + mi('repeat') + '</span>'
        : (isRepeat
          ? `<button type="button" class="tick" data-act="todo-day-toggle" data-id="${t.id}" data-date="${esc(tickDay)}"
                     title="${doneNow ? '取消今天的完成' : '标记今天完成：今天不再提醒（明天/下个周期照常）'}">✓</button>`
          : `<button type="button" class="tick" data-act="todo-toggle" data-id="${t.id}" title="标记完成">✓</button>`);

    /* 三行固定结构（标题 / 元信息 / 备注）：备注为空也占位，这样每条待办高度完全一致，
       默认 5 条能稳稳落在一屏内。超出部分由 CSS 单行省略。 */
    /* v5.6.3 需求 1：由记录本创建的待办（recordId > 0）—— 点备注区域直接打开对应记录的预览页，
       不再进待办编辑表单；没有备注时给一句「查看对应记录 ›」的提示，不然空行看不出能点。 */
    const recId = Number(t.recordId) > 0 ? Number(t.recordId) : 0;
    const noteAttr = recId
      ? ` data-act="todo-rec-view" data-rec-id="${recId}" role="button" tabindex="0" title="${esc('点击查看对应记录本' + (t.note ? '\n' + String(t.note) : ''))}"`
      : (t.note ? ` title="${esc(String(t.note))}"` : '');
    const noteInner = t.note
      ? esc(String(t.note))
      : (recId ? '<span class="t-note-rec">查看对应记录 ›</span>' : '');
    return `
      <div class="todo${doneNow ? ' done' : ''}${isRepeat ? ' todo-repeat' : ''}${corners.length ? ' has-corner' : ''}">
        ${tick}
        <div class="t-body" data-act="todo-edit" data-id="${t.id}" style="cursor:pointer;--cn:${cornerShown.length + (cornerMore.length ? 1 : 0)};--cn-all:${corners.length}">
          ${cornerHtml}
          <div class="t-title">${esc(t.title)}</div>
          <div class="t-meta">${meta.join('')}</div>
          <div class="t-note${t.note ? ' has-note' : ''}${recId ? ' has-rec' : ''}"${noteAttr}>${noteInner}</div>
        </div>
      </div>`;
  }

  /** 一次性待办（参与筛选/分页/完成状态） */
  function onceTodos() {
    return state.todos.filter((t) => !Repeat.rule(t));
  }

  /**
   * v4.21.0 需求 2 / v4.28.0 修正：主列表 = 一次性待办 + **今天该处理的那一次重复事项**。
   * 为什么不把重复事项无条件塞进列表：一条「每年 5 月 20 日」的纪念日会在一年里
   * 每天都占一行、还每天出现在「未完成」里 —— 那不是混排，是噪声。
   *
   * 「今天该处理」由**服务端**算好（shapeTodo.rowOccDate）：
   *   · 今天是它的提醒日（落点 − 提前天数）→ 代表那个落点；
   *   · 或今天就是落点本身（提前 0 天时两者等价）。
   * ★ v4.28.0：勾完「今天完成」之后**直接从列表移除** —— 它只表示「今天不再提醒」，
   *   不是「这件事已完成」，所以也不该出现在「已完成」筛选里（重复事项明天/下个周期还会回来）。
   */
  function mainTodos() {
    const todayRepeats = state.todos.filter((t) => Repeat.rule(t) && t.rowOccDate && !t.doneToday);
    /* v4.28.15 需求 1：按结束条件收口的重复事项**进主列表**（= 进「已完成」筛选）。
       它已经不在「周期提醒」卡里了（见 repeatTodos / repeatListHtml），
       若不在这里接住，这条事项会从界面上彻底消失 —— 用户既看不到它曾经提醒过，
       也没法回进去改结束条件或恢复。
       ★ 它不会是 todayRepeats 的一员：系列收口后 Repeat.isOccurrence 一律 false，
         rowOccDate 恒为空，两者不可能重复。 */
    const closedRepeats = state.todos.filter((t) => t.repeatClosed && !t.quick);
    return onceTodos().concat(todayRepeats, closedRepeats);
  }

  /** 重复事项：单独列出，不参与完成筛选（它们本来就没有完成状态） */
  function repeatTodos() {
    const q = state.todoQuery.trim().toLowerCase();
    return state.todos
      .filter((t) => {
        if (!Repeat.rule(t)) return false;
        /* v4.22.0 需求 2：一句话添加的待办只在「待办列表」里，不进周期提醒卡 */
        if (t.quick) return false;
        /* v4.28.15 需求 1：按结束条件收口的已经算「完成」，从这张卡里退出（去主列表） */
        if (t.repeatClosed) return false;
        if (!q) return true;
        const hay = [t.title, t.note, t.date, t.participants.join(' ')].join(' ').toLowerCase();
        return hay.includes(q);
      })
      // ★ 按「下一次提醒的日期」排序：列表里显示的就是这一列，若还按建单日期排，
      //   排序结果和眼睛看到的日期对不上（比如 2020 年建的纪念日排在最前面）。
      .sort((a, b) => String(a.nextRemindKey || '').localeCompare(String(b.nextRemindKey || '')) || a.id - b.id);
  }

  function filteredTodos() {
    const q = state.todoQuery.trim().toLowerCase();
    return todoSort(mainTodos().filter((t) => {
      const done = todoDoneOf(t);
      if (state.todoFilter === 'pending' && done) return false;
      if (state.todoFilter === 'done' && !done) return false;
      if (q) {
        const hay = [t.title, t.note, t.date, t.participants.join(' ')].join(' ').toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    }));
  }

  /* v5.1.0：待办 / 动态两页顶部的「大标题 + 副标题」按需求撤掉 —— 页签名在
     顶栏与页签里已经交代过一次，再来一行 h1 只是把首屏内容又往下推一屏。
     「我的」页的昵称大标题保留（那是身份区，不是页名重复）。 */

  /* v6.0.1：日历统一在首页之后，这一页只剩列表 ——
     「待办列表 / 日历查看」分段连同它一起撤掉（只剩一个选项的分段不是选择，是噪音）。
     工具条里只留那颗「＋ 待办」，它原来被分段挤在右边，现在独占整行右侧。 */
  /* v6.0.2：待办页原来那张「只有一颗 ＋ 待办」的工具条卡整块删掉 ——
     一张卡只装一个按钮，既占首屏高度又让人以为下面还有内容。
     新增入口改回右下角的悬浮 ＋（与动态、记录本同一位置、同一手感）。 */

  /* ═══ 待办时间分组（v5.0.9 · 方案 C）═══════════════════════════════
     ★ 为什么分：原来一屏十几条待办平铺在一起，「昨天就该做的」和「下个月的」
       长得一模一样，全靠每条自己那行小日期扫读。分组后第一眼就知道「有几件已经拖了」。
     ★ 分组口径：
       · 已逾期 = 事项日期早于今天；
       · 今天   = 事项日期就是今天；
       · 之后   = 晚于今天，或没有日期（一句话速记那种）。
       重复事项按**今天这个落点**（rowOccDate）算 —— 它今天要处理，就该在「今天」里，
       不能因为基准日是去年就被扔进「已逾期」。
     ★ 每一组仍然包在**同一张卡**里（不用 .card）：待办页有断言按
       #view-calendar .card 的顺序定位列表卡，多出几张卡会把顺序挤歪；
       而「一张卡内多行 + 1px 线」本来就是方案 C 的骨架。
     ★ 已完成的事项不单独成组：它照自己的日期落在对应组里，
       分组回答的是「什么时候的事」，完成与否由筛选管。 */
  function todoGroups(list) {
    const today = todayKey();
    const over = [];
    const todayList = [];
    const later = [];
    for (const t of list) {
      const d = String(t.rowOccDate || t.date || '');
      if (d && d < today) over.push(t);
      else if (d && d === today) todayList.push(t);
      else later.push(t);
    }
    return [
      { key: 'over', label: '已逾期', items: over },
      { key: 'today', label: '今天', items: todayList },
      { key: 'later', label: '之后', items: later },
    ].filter((g) => g.items.length);
  }

  function todoGroupsHtml(list) {
    const groups = todoGroups(list);
    /* 只有一组时不加组标题 —— 一屏就三五条时，「今天」两个字是纯噪音。 */
    if (groups.length < 2) return list.map((t) => todoHtml(t)).join('');
    return groups.map((g) => `
      <div class="todo-group" data-group="${g.key}">
        <div class="todo-group-head">${g.label}<span class="todo-group-n">${g.items.length}</span></div>
        ${g.items.map((t) => todoHtml(t)).join('')}
      </div>`).join('');
  }

  /* v6.5.0：筛选行（全部 / 未完成 / 已完成 + 计数 + 放大镜）单独成一份 ——
     PC 端要并进顶栏那一行（与「已同步」同一行），手机 / 平板仍留在页面里，
     两处用同一段 HTML，口径不会各自跑偏。 */
  function todoToolsRowHtml() {
    const all = mainTodos();
    const undone = all.filter((t) => !todoDoneOf(t)).length;
    const searchOpen = !!state.todoSearchOpen || !!state.todoQuery.trim();
    return `
        <div class="list-tools todo-filter-row">
          <!-- v5.0.9（方案 C）：筛选从分段控件改成胶囊 —— 分段控件的「灰底 + 白块」
               是一块实心色板，在零阴影的界面上比内容还重；胶囊只在自己被选中时才铺色。
               data-act / data-filter / .on 三个钩子原样保留。 -->
          <div class="chip-row" data-act="todo-filter">
            <button type="button" class="chip${state.todoFilter === 'all' ? ' on' : ''}" data-filter="all">全部</button>
            <button type="button" class="chip${state.todoFilter === 'pending' ? ' on' : ''}" data-filter="pending">未完成</button>
            <button type="button" class="chip${state.todoFilter === 'done' ? ' on' : ''}" data-filter="done">已完成</button>
          </div>
          <span class="todo-count-mini" title="全部 ${all.length} 条，其中 ${undone} 条还没完成">未完成 ${undone} / 共 ${all.length}</span>
          <!-- v6.0.3：搜索钮回到页面内容右上角（与动态、记录本同一位置）。
               v6.0.2 曾把它统一收进顶部菜单条 —— 那条是导航，导航上不该有「操作」。 -->
          <button type="button" class="btn-icon todo-search-toggle${searchOpen ? ' on' : ''}"
                  data-act="app-search" title="搜索待办" aria-label="搜索待办"><span class="ico ico-search" aria-hidden="true"></span></button>
        </div>
`;
  }

  function todoListHtml() {
    const list = filteredTodos();
    const shown = list.slice(0, state.todoShown);
    const rest = list.length - shown.length;
    /* v4.28.8：计数回到筛选条右侧，但换成一句小字。
       口径是「列表里的全部条目」（= 一次性待办 + 今天该处理的重复事项），
       与当前筛选 / 搜索**无关** —— 切到「已完成」时它还写着「未完成 3 / 共 8」，
       才说明这三个页签各自还有多少，而不是「这一页有几条」。 */
    const all = mainTodos();
    const undone = all.filter((t) => !todoDoneOf(t)).length;
    /* v4.28.7：搜索改成「点放大镜才展开」——
       列表头部原来同时塞着计数、每页条数、快捷添加、筛选、搜索，手机上挤成一团，
       真正要用的「筛选」反而不显眼。现在只留筛选 + 计数小字 + 放大镜。 */
    const searchOpen = !!state.todoSearchOpen || !!state.todoQuery.trim();
    return `
      <div class="card card-pad todo-list-card list-only">
        ${isWide() ? '' : todoToolsRowHtml()}
        ${searchOpen ? `<div class="todo-search-row">${searchBarHtml({
          act: 'todo-search', clearAct: 'todo-q-clear', preserve: 'todo-q',
          placeholder: '搜索待办', value: state.todoQuery,
        })}</div>` : ''}
        ${shown.length
          ? todoGroupsHtml(shown)
          : '<div class="empty"><span class="em"><span class="ico ico-note" aria-hidden="true"></span></span>没有符合条件的待办</div>'}
        ${rest > 0 ? `<button type="button" class="btn-ghost btn-more" data-act="todo-more">加载更多（还有 ${rest} 条）</button>` : ''}
        ${state.todoTruncated
          ? `<div class="note-box todo-trunc">⚠️ 已加载 ${state.todos.length} / 共 ${state.todoTotal} 条待办
              <button type="button" class="btn-soft btn-sm" data-act="todos-more-server">继续加载</button></div>`
          : ''}
      </div>`;
  }

  /**
   * 周期提醒（v2.0.0 由「周期提醒」改名）：独立成卡、放在日历页最末，默认**收起**。
   * 理由：这类事项一年也就几条，展开着会白占半屏；但也不能藏没了——
   * 所以留一个带条数的标题，点一下即可展开。
   * 例外：正在搜索时自动展开。搜到了却看不见，比不提供搜索更让人困惑。
   *
   * ★ 改名不是换个字：v1.9.0 只有「每年 / 每月」，v2.0.0 又加了「每周」，
   *   「年度」这个词已经明显说小了范围，用户会以为周提醒不在这里。
   */
  function repeatListHtml() {
    /* v4.10.0：周期判定改走 repeat.js 的统一读取（repeat_rule 优先、repeat 回落），
       「每天」这种只存在于 repeat_rule 的规则也能进周期区块。
       v6.6.0 需求 8：**完结了的一律不在这里**（repeatClosed）——
       不管是按结束条件到期、还是用户手动点了「结束重复」，都移到主列表的「已完成」里；
       这里的计数也不能再算它们，否则卡片会一直写着「周期提醒 3 条」，点开却只剩 2 条。
       恢复入口在编辑页的「恢复重复」（todos.resumeRepeat）。 */
    const all = state.todos.filter((t) => !!Repeat.rule(t) && !t.quick && !t.repeatClosed);
    if (!all.length) return '';
    const open = state.repeatOpen;
    const list = repeatTodos();
    /* v6.7.0 需求 1：今天已经勾过的有几条要写在标题上。
       每天 / 每周这类事项勾完今天会从主列表消失、回到这张卡里；卡默认收起，
       只写「3 条」的话用户看不出「我刚勾的那条进来了没有」。 */
    const doneTodayN = all.filter((t) => t.doneToday).length;
    /* v4.28.9 需求 1：删掉展开后那段说明（「这些事项按周期到时间就会自动提醒…」）。
       这张卡里就是一份清单，点开是为了看 / 改 / 结束重复，不是为了读一段解释。
       ★ v6.7.0：不再强制 noTick —— 今天正好是落点的那条要能直接勾 / 取消勾。
         todoHtml 自己判得出「今天是不是它的落点」：不是落点就画静态 🔁。 */
    const body = open
      ? (list.length
        ? list.map((t) => todoHtml(t)).join('')
        : '<div class="empty" style="padding:14px"><span class="em"><span class="ico ico-search" aria-hidden="true"></span></span>没有匹配的周期提醒事项</div>')
      : '';
    return `
      <div class="card card-pad repeat-list-card list-only${open ? ' open' : ''}">
        <button type="button" class="repeat-toggle" data-act="repeat-toggle" aria-expanded="${open ? 'true' : 'false'}">
          <span class="section-title">周期提醒<span class="count-pill">${all.length} 条</span>${doneTodayN
            ? `<span class="count-pill count-ok" title="今天已经勾过的（明天 / 下个周期照常提醒）">今天已完成 ${doneTodayN}</span>`
            : ''}</span>
          <span class="repeat-caret">${open ? '收起' : '展开'}<i>${open ? '⌃' : '⌄'}</i></span>
        </button>
        ${body}
      </div>`;
  }

  /* ═══ 动态 ═══════════════════════════════════════════════ */

  function allPostTags() {
    const set = new Set();
    state.posts.forEach((p) => p.tags.forEach((t) => set.add(t)));
    return Array.from(set);
  }

  /* ── 动态内容的可复用片段（v4.6.0 需求 1）──────────────────
     动态流与「按日历查看」原本各写各的：日历那边只画了正文和图片，
     **共创、评论、点赞统统没有** —— 家人按日期回看时，这些互动像凭空消失了。
     抽成共用函数之后，两个视图用的是同一份渲染逻辑，
     以后再加互动形式也不会只出现在动态流里漏掉日历。

     ★ 评论节点必须带 data-key="cmt-<id>"：删评论 / 多人同时评论时，
       靠序号认领会把上一条的节点复用掉，若那条正握着焦点就会被整块跳过。 */

  /** 单条评论（含「回复 谁」） */
  function commentItemHtml(p, c, isReply) {
    return `
        <div class="comment${isReply ? ' reply' : ''}" data-key="cmt-${c.id}">
          ${avatarHtml(c.ownerName)}
          <div class="comment-body">
            <span class="c-name">${esc(c.ownerName)}</span>
            ${c.replyToName ? `<span class="comment-reply-to">回复 ${esc(c.replyToName)}</span>` : ''}
            <span class="c-text">${esc(c.content)}</span>
            <span class="c-time">${esc(fmtTime(c.createdAt))}</span>
            ${c.mine || p.mine ? `<button type="button" class="comment-del" data-act="comment-del" data-id="${c.id}">删除</button>` : ''}
            <div class="comment-ops">
              <button type="button" data-act="like-toggle" data-id="${p.id}" data-target="comment" data-tid="${c.id}"
                      class="${c.liked ? 'liked' : ''}" title="点赞">${c.liked ? '❤️' : '🤍'}${c.likeCount ? ' ' + c.likeCount : ''}</button>
              <button type="button" data-act="comment-reply" data-id="${p.id}" data-cid="${c.id}" data-name="${esc(c.ownerName)}">回复</button>
            </div>
          </div>
        </div>`;
  }

  /** 评论列表：顶层评论在前，它的回复紧跟其后缩进（父评论被删则子回复当顶层显示） */
  function commentsListHtml(p) {
    const all = p.comments || [];
    const isRoot = (c) => !Number(c.parentId)
      || !all.some((x) => Number(x.id) === Number(c.parentId));
    const html = all
      .filter(isRoot)
      .map((c) => commentItemHtml(p, c, false)
        + all.filter((x) => Number(x.parentId) === Number(c.id))
          .map((r) => commentItemHtml(p, r, true)).join(''))
      .join('');
    return html || '<div style="font-size:12.5px;color:var(--muted)">还没有评论，来说点什么吧</div>';
  }

  /** 点赞行（朋友圈式：❤ 已赞 + 赞过的人）。
   *  v4.23.0 需求 3：**默认不显示** —— 只有「我赞过」或「已经有人赞」时才出现。
   *  点赞入口统一收到右下角「⋯」菜单里，界面回到「只看内容」的样子。 */
  function likeRowHtml(p) {
    const show = !!p.liked || !!((p.likes && p.likes.length));
    return `
        <div class="post-like-row${show ? '' : ' hidden'}">
          <button type="button" class="like-btn${p.liked ? ' on' : ''}" data-act="like-toggle" data-id="${p.id}" data-target="post">
            ${p.liked ? '❤️ 已赞' : '🤍 点赞'}${p.likeCount ? ` ${p.likeCount}` : ''}
          </button>
          ${(p.likes && p.likes.length)
            ? `<span class="like-names">${p.likes.map((l) => esc(l.name)).join('、')} 觉得很赞</span>`
            : ''}
        </div>`;
  }

  /** 一起写（共创）区：家人往这条动态里追加的图文视频，每条留名留时间 */
  function contribsHtml(p) {
    const list = p.contributions || [];
    if (!list.length) return '';
    const items = list.map((c) => `
        <div class="contrib">
          ${avatarHtml(c.ownerName)}
          <div class="contrib-body">
            <div class="contrib-head">
              <span class="c-name">${esc(c.ownerName)}</span>
              <span class="c-time">一起写 · ${esc(fmtTime(c.createdAt))}</span>
              ${c.updatedAt ? '<span class="contrib-edited">已编辑</span>' : ''}
              ${c.mine ? `<button type="button" class="comment-del" data-act="contrib-edit" data-id="${c.id}" data-post="${p.id}">编辑</button>` : ''}
              ${c.mine || p.mine ? `<button type="button" class="comment-del" data-act="contrib-del" data-id="${c.id}">删除</button>` : ''}
            </div>
            ${c.content ? `<div class="contrib-text">${esc(c.content)}</div>` : ''}
            ${(c.images || []).length
              ? `<div class="post-imgs n${Math.min(c.images.length, 9)}" data-gal="${esc(JSON.stringify(c.images))}">${c.images
                  .map((src) => `<img src="${esc(thumbUrl(src))}" loading="lazy" decoding="async" alt="" data-act="img-view" data-src="${esc(src)}">`).join('')}</div>`
              : ''}
            ${videoPlayerHtml(c.videos || [], c.videoCovers)}
          </div>
        </div>`).join('');
    return `<div class="contribs"><div class="contrib-title">✍️ 一起写（${list.length}）</div>${items}</div>`;
  }

  /* ★ `.comments` 里刻意把评论列表单独包一层 `.comment-list`，与 `.comment-form` 平级。
     原因：最小重绘对「握着焦点的节点」是**整棵子树**跳过。提交评论后焦点还在这个输入框里
     （按 Enter 提交时更是如此），若评论列表与输入框同属一层，整层都会被跳过 ——
     表现就是「发表评论后评论显示不及时，要等焦点移开才冒出来」。
     拆成两层后，输入框那一层照旧受保护，评论列表这一层能正常增删。 */
  /* v4.23.0 需求 3：评论区**默认收起**（含已有评论与输入框）。
     点右下角「⋯ → 评论」才展开，展开后自动聚焦输入框。
     收起不等于删除 —— 已有评论还在 DOM 里（只是 hidden），搜索也照样搜得到。 */
  function commentsBlockHtml(p) {
    const open = !!((state.postOpen || {})[p.id] && state.postOpen[p.id].comments);
    return `<div class="comments${open ? '' : ' hidden'}" data-post="${p.id}">
            <div class="comment-list">${commentsListHtml(p)}</div>
            <div class="comment-form" data-post="${p.id}">
              <div class="comment-input-row">
                <input type="text" placeholder="写下你的评论…" data-preserve="comment-${p.id}" data-act="comment-input" data-id="${p.id}">
                <button type="button" data-act="emoji-toggle" data-id="${p.id}" title="插入表情" aria-label="插入表情">😊</button>
                <button type="button" data-act="comment-send" data-id="${p.id}">发送</button>
              </div>
            </div>
          </div>`;
  }

  /* v4.23.0 需求 3：把「一起写 / 编辑 / 删除 / 赞 / 评论」收进右下角「⋯」菜单。
     权限沿用原逻辑：一起写 = 可见范围允许（服务端也会校验），编辑 / 删除 = 本人。
     ★ 菜单项直接复用原来的 data-act，不再另起一套动作 ——
       否则权限、确认弹窗、成功提示都要复制一份，迟早两份逻辑走偏。 */
  function postMenuHtml(p, canContrib) {
    const id = p.id;
    /* v4.28.16 需求 2：五项图标统一成 icons/ui 线描 SVG（与全站图标同一套）。
       ★ 文字标签保留 —— 它是 e2e 的锚点，也是图标看不清时的兜底说明。
       赞 / 取消赞是同一个 heart 语义的两个状态，用 heart / heart-off 一对。 */
    const pmIco = (n) => '<span class="ico ico-' + n + '" aria-hidden="true"></span>';
    const items = [
      `<button type="button" class="post-menu-item" data-act="like-toggle" data-id="${id}" data-target="post">${pmIco(p.liked ? 'heart-off' : 'heart')}${p.liked ? '取消赞' : '赞'}</button>`,
      `<button type="button" class="post-menu-item" data-act="post-comment-open" data-id="${id}">${pmIco('comment')}评论</button>`,
      canContrib ? `<button type="button" class="post-menu-item" data-act="contrib-add" data-id="${id}">${pmIco('write')}一起写</button>` : '',
      p.mine ? `<button type="button" class="post-menu-item" data-act="post-edit" data-id="${id}">${pmIco('edit')}编辑</button>` : '',
      p.mine ? `<button type="button" class="post-menu-item danger" data-act="post-del" data-id="${id}">${pmIco('trash')}删除</button>` : '',
    ].filter(Boolean).join('');
    return `<div class="post-menu" role="menu">${items}</div>`;
  }

  /** 帖子右下角的「⋯」按钮（菜单展开时把菜单挂在它上方） */
  function postFootHtml(p, canContrib) {
    const open = Number(state.postMenu) === Number(p.id);
    return `<div class="post-foot">
        ${open ? postMenuHtml(p, canContrib) : ''}
        <button type="button" class="post-more${open ? ' on' : ''}" data-act="post-more" data-id="${p.id}"
                aria-haspopup="menu" aria-expanded="${open ? 'true' : 'false'}"
                title="点赞、评论、一起写…" aria-label="更多操作">⋯</button>
      </div>`;
  }

  /* ═══ 动态（v6.0.1 照 quad/1-核心-青禾.html 重构）═══════════════

     版式：页头（标题 + 一句）→ 标签胶囊行 → 两列瀑布流卡片 → 右下悬浮＋。
     原来是一张「工具卡」里塞了分段、发帖按钮、标签、搜索，下面每篇动态一张大卡；
     一屏只能看到一条动态，翻起来很累。现在一屏能扫四条，点进去才是全文、图片、
     视频、共创与评论。

     ★ 功能一件没少，只是「在哪」变了：
         · 发帖      → 悬浮按钮（草稿条数角标跟着搬过去）
         · 搜索      → 标签行最右的放大镜（原来就在这）
         · 动态流/日历 → 页头右侧的分段（data-act="post-view" 原样未动）
         · 全文/图片/视频/共创/点赞/评论/⋯菜单 → 详情页（postDetailHtml）
     ★ 瀑布流用 CSS columns，卡片本身是 div（不是 button）：
       里面还要放「♡ 点赞」这种真按钮，button 套 button 是非法结构。 */

  /* v6.5.0：动态的分类行（#标签胶囊 + 放大镜）。手机 / 平板用页面版，
     PC 端并进顶栏 —— 与待办、记录本同一套做法。 */
  /* v6.6.0 需求 7：inline=true 时放大镜进 chips 流（手机 / 平板），
     否则留在右端独立一列（PC 顶栏，chips 是 nowrap 横向滚动）。 */
  function postTagRowHtml(inline) {
    const tags = allPostTags();
    const postSearchOpen = !!state.postSearchOpen || !!state.postQuery.trim();
    const btn = `<button type="button" class="btn-icon post-search-toggle${postSearchOpen ? ' on' : ''}"
              data-act="app-search" title="搜索动态" aria-label="搜索动态"><span class="ico ico-search" aria-hidden="true"></span></button>`;
    return `<div class="tag-row">`
      + `<div class="tag-filter tf-with-search"><div class="tf-chips">`
      + `<button type="button" class="chip${state.postTag === '' ? ' on' : ''}" data-act="post-tag" data-tag="">全部</button>`
      + tags.map((t) =>
        `<button type="button" class="chip${state.postTag === t ? ' on' : ''}" data-act="post-tag" data-tag="${esc(t)}">#${esc(t)}</button>`).join('')
      + (inline ? btn : '')
      + `</div>`
      + (inline ? '' : btn)
      + `</div>`
      + `</div>`;
  }

  function momentsHtml() {
    /* v6.0.3：PC 端回到 v5.1.1 的版式 —— 单列大卡、点赞 / 评论 / ⋯ 全内联在卡里，
       图片按原比例铺开。移动端仍是两列瀑布流 + 点进详情页（小屏上一屏一条太浪费，
       而且手指点卡片比点「⋯」更准）。两版共用同一份数据与同一套动作。 */
    if (isDesk()) return momentsDeskHtml();
    /* ── v6.0.1：详情页 ──────────────────────────────────────
       走同一份 state.posts，所以详情里点赞 / 评论后的 render() 会自动把详情页
       一起重绘（render 不早退，因为 postViewId 进了 DATA_SIG.moments）。
       找不到 id（帖子被删了）就退回列表，不要停在一张空白页上。 */
    const vid = Number(state.postViewId) || 0;
    if (vid) {
      const one = state.posts.find((x) => Number(x.id) === vid);
      if (one) return postDetailHtml(one);
      state.postViewId = 0;
    }

    const tags = allPostTags();
    const postSearchOpen = !!state.postSearchOpen || !!state.postQuery.trim();

    /* v6.0.2：页头去掉 —— 页签名已经是「动态」，再写一遍「动态 + 家人的每一刻」
       只是占掉第一屏最上面那一条。留白的克制比一句口号更有分寸。 */
    const pgHead = '';

    /* ★ 外层这层 .post-tools 只有一个作用：保持既有测试与样式的锚点（它们是按
       「动态页有一块 .post-tools 容器」写的）。视觉上它不产生任何盒子 ——
       .post-tools 只声明了 gap，真正的排版在 .moments-body。 */
    const tagChips = isWide() ? '' : postTagRowHtml(true);

    const q = state.postQuery.trim().toLowerCase();
    /* v5.4.0（M2/P1-4）：有关键词时把服务端搜索结果（能搜到未加载的旧动态）与已加载的动态合并，
       再走同一套本地过滤（评论 / 共创也参与匹配，与既有搜索语义一致） */
    const serverQ = !!q && Array.isArray(state.postSearchList);
    let all = state.posts;
    if (serverQ) {
      const seen = new Set(state.posts.map((p) => Number(p.id)));
      all = state.posts.concat(state.postSearchList.filter((p) => !seen.has(Number(p.id))));
    }
    const list = all
      .filter((p) => !state.postTag || p.tags.includes(state.postTag))
      .filter((p) => {
        if (!q) return true;
        // 搜索范围：正文 / 标签 / 发布人 / 评论内容 / 共创内容 —— 家人常是按「谁发的」或
        // 「共创里提过的一句话」来找东西的
        const hay = [p.content, p.tags.join(' '), p.ownerName,
          p.comments.map((c) => c.content).join(' '),
          (p.contributions || []).map((c) => c.content).join(' ')].join(' ').toLowerCase();
        return hay.includes(q);
      });

    const masonry = list.length
      ? masonryHtml(list)
      : `<div class="card empty"><span class="em">${q ? '<span class="ico ico-search" aria-hidden="true"></span>' : '<span class="ico ico-image" aria-hidden="true"></span>'}</span>${
          q ? `没有匹配「${esc(state.postQuery.trim())}」的动态` : '还没有动态，发布第一条吧'}</div>`;

    const searchRow = postSearchOpen ? `<div class="rec-search-row">${searchBarHtml({
      act: 'post-query', clearAct: 'post-q-clear', preserve: 'post-q', id: 'post-q',
      placeholder: '搜索动态：内容 / 标签 / 发布人 / 评论 / 一起写…', value: state.postQuery,
    })}</div>` : '';

    const hintRow = (state.postQuery.trim() || state.postTag)
      ? `<div class="search-hint">找到 ${list.length} 条动态${state.postTag ? `（标签 #${esc(state.postTag)}）` : ''}${
          all.length > list.length ? ` · 共 ${all.length} 条` : ''}</div>`
      : '';

    /* v6.0.2：＋ 挪到 #fab-layer（见 fabHtml）—— 它得脱离视图层，
       否则页签切换的位移动画会把 position:fixed 的按钮当参照，圆会跟着整页滑走。 */
    return `<div class="post-tools moments-body">${pgHead}${tagChips}${searchRow}${hintRow}${masonry}${postsMoreHtml(q)}</div>`;
  }

  /* ═══ v6.0.3：PC 端动态（v5.1.1 版式）══════════════════════════

     宽屏不需要「一屏扫四条」的密度 —— 卡片够宽，正文与图片本来就该完整铺开；
     点赞 / 评论 / ⋯ 也就没必要再藏进一个详情页。所以桌面端直接回到 v6.0.1 之前：
     一张卡从头读到尾，卡片之间是单列纵向。

     ★ 数据与动作一个字都没变：卡芯是 postCardInnerHtml（与移动端详情页同一份），
       标签筛选、搜索、草稿条、发帖入口也都在。切换只在「列表长什么样」。
     ★ 搜索钮放在标签行最右（页面右上角），与待办、记录本同一位置。
     ═══════════════════════════════════════════════════════════ */
  function momentsDeskHtml() {
    const tags = allPostTags();
    const postSearchOpen = !!state.postSearchOpen || !!state.postQuery.trim();
    const tagChips = isWide() ? '' : postTagRowHtml(true);

    const q = state.postQuery.trim().toLowerCase();
    /* v5.4.0（M2/P1-4）：有关键词时把服务端搜索结果（能搜到未加载的旧动态）与已加载的动态合并，
       再走同一套本地过滤（评论 / 共创也参与匹配，与既有搜索语义一致） */
    const serverQ = !!q && Array.isArray(state.postSearchList);
    let all = state.posts;
    if (serverQ) {
      const seen = new Set(state.posts.map((p) => Number(p.id)));
      all = state.posts.concat(state.postSearchList.filter((p) => !seen.has(Number(p.id))));
    }
    const list = all
      .filter((p) => !state.postTag || p.tags.includes(state.postTag))
      .filter((p) => {
        if (!q) return true;
        const hay = [p.content, p.tags.join(' '), p.ownerName,
          p.comments.map((c) => c.content).join(' '),
          (p.contributions || []).map((c) => c.content).join(' ')].join(' ').toLowerCase();
        return hay.includes(q);
      });

    const feed = list.length
      ? list.map(postFullCardHtml).join('')
      : `<div class="card empty"><span class="em">${q ? '<span class="ico ico-search" aria-hidden="true"></span>' : '<span class="ico ico-image" aria-hidden="true"></span>'}</span>${
          q ? `没有匹配「${esc(state.postQuery.trim())}」的动态` : '还没有动态，发布第一条吧'}</div>`;

    const searchRow = postSearchOpen ? `<div class="rec-search-row">${searchBarHtml({
      act: 'post-query', clearAct: 'post-q-clear', preserve: 'post-q', id: 'post-q',
      placeholder: '搜索动态：内容 / 标签 / 发布人 / 评论 / 一起写…', value: state.postQuery,
    })}</div>` : '';

    const hintRow = (state.postQuery.trim() || state.postTag)
      ? `<div class="search-hint">找到 ${list.length} 条动态${state.postTag ? `（标签 #${esc(state.postTag)}）` : ''}${
          all.length > list.length ? ` · 共 ${all.length} 条` : ''}</div>`
      : '';

    return `<div class="post-tools moments-body desk-feed">${tagChips}${searchRow}${hintRow}${feed}${postsMoreHtml(q)}</div>`;
  }

  /* v6.8.2 需求 2：同一列的上下间距必须一致。
     原来用 grid 横排，行高 = 这一行里最高那张卡，于是矮卡下面凭空多出一段空白，
     看起来「左列紧、右列松」。改成 JS 分列：每列一个纵向 flex 容器，列内间距
     恒为 gap，左右列各自独立，不再互相牵制。
     ★ 分配规则仍是「按顺序轮流放」：最新一条在左上，第二条在右上，第三条回到左列
       —— 读起来还是从左到右、从上到下（v6.8.0 需求 1 的口径不变）。
     ★ 列数跟 CSS 断点同源（700px 起三列），jsdom 没有 matchMedia 时按手机两列。 */
  function masonryCols() {
    if (typeof window.matchMedia !== 'function') return 2;
    return window.matchMedia('(min-width: 700px)').matches ? 3 : 2;
  }
  function masonryHtml(list) {
    const n = masonryCols();
    const cols = [];
    for (let i = 0; i < n; i++) cols.push([]);
    list.forEach((p, i) => cols[i % n].push(mCardHtml(p)));
    return `<div class="masonry" data-cols="${n}">`
      + cols.map((c) => `<div class="mcol">${c.join('')}</div>`).join('')
      + `</div>`;
  }

  /** 瀑布流里的一张卡：有图就用第一张当封面（96px，与 demo 同高），无图则纯文字卡。 */
  function mCardHtml(p) {
    /* v6.8.0 需求 1：只有视频的动态也要有预览图 —— 拿服务端抽好的封面
       （posts.video_covers）当卡片底图；老视频没有封面时才退回原来的播放面。
       ★ 不能用 videoThumb(src) 猜图：没有侧车文件时 #t=0.1 会变成一次 404，
         比「没有封面」更难看（videoPlayerHtml 那一节的注释写过）。 */
    const v0 = (p.videos || []).length ? String(p.videos[0]) : '';
    const vposter = v0 ? posterOf(v0, p.videoCovers) : '';
    const cover = p.images.length
      ? `<div class="mimg" style="background-image:url('${esc(thumbUrl(p.images[0]))}')"></div>`
      : (p.videos || []).length
        ? `<div class="mimg mvid"${vposter ? ` style="background-image:url('${esc(assetUrl(vposter))}')"` : ''}><span class="mvid-play" aria-hidden="true">▶</span><span class="mvid-n">${p.videos.length} 段视频</span></div>`
        : '';
    const more = p.images.length > 1 ? `<span class="mimg-more">+${p.images.length - 1}</span>` : '';
    /* 正文最多 3 行（CSS 裁切）；全文在详情页 */
    const body = p.content
      ? `<p class="mtext">${esc(p.content)}</p>`
      : (!cover ? '<p class="mtext mtext-empty">（没有文字）</p>' : '');
    const tagsHtml = p.tags.length
      ? `<div class="mtags">${p.tags.slice(0, 3).map((t) => `<span>#${esc(t)}</span>`).join('')}</div>`
      : '';
    return `
      <div class="mcard post${p.mine ? ' mine' : ''}" data-act="post-open" data-id="${p.id}"
           role="button" tabindex="0" aria-label="查看 ${esc(p.ownerName)} 的动态">
        ${cover}${more}
        <div class="mbody">
          <div class="mwho post-who">
            ${avatarHtml(p.ownerName)}
            <b class="mname">${esc(p.ownerName)}</b>
            <small class="when">${esc(fmtTime(p.publishedAt || p.createdAt))}</small>
          </div>
          ${visBadgeHtml(p)}
          ${body}
          ${tagsHtml}
          <div class="mfoot">
            <button type="button" class="mact${p.liked ? ' on' : ''}" data-act="like-toggle" data-target="post" data-id="${p.id}"
                    title="${p.liked ? '取消赞' : '赞'}"><span class="mact-ico" aria-hidden="true">${p.liked ? '♥' : '♡'}</span>${p.likeCount || 0}</button>
            <span class="mact"><span class="mact-ico" aria-hidden="true">◌</span>${p.comments.length}</span>
          </div>
        </div>
      </div>`;
  }

  /* ── 动态详情页（v6.0.1）───────────────────────────────

     为什么是「页内一屏」而不是弹窗：
       评论、点赞、共创这三块的既有实现都是「改完就 render()」（在线的输入框靠
       captureInputs/restoreInputs 保住），弹窗内容不在 render 的重绘范围内，
       于是会很尴尬地停在旧数据上（点了赞数字不动）。做成页内视图，
       render() 重绘的就是它本身，数据永远同步。

     ★ 正文 / 图片 / 视频 / 标签 / 共创 / 点赞 / 评论 / ⋯ 菜单全部复用原有渲染函数，
       一行逻辑都没重写 —— 这也保证了「功能不丢失」。 */

  /**
   * 动态详情页。
   * @param {object} p 那条动态
   * @param {{act?:string,title?:string}} [back] 左上返回按钮的动作与标题。
   *   v6.0.1：首页日历的「当天聚合」里点开动态时复用这一份，
   *   只是把返回动作换成 home-post-close（回到那一天，而不是回到动态流）。
   */
  /* v6.0.3：卡片「内芯」（作者 / 正文 / 图片 / 视频 / 标签 / 共创 / 点赞 / 评论 / ⋯）
     抽成一份 —— 移动端详情页、PC 端列表卡都套它，两边的点赞、评论、菜单才能是同一套
     动作与同一套状态（state.postMenu / state.postOpen）。各写一份迟早走偏。 */
  function postCardInnerHtml(p) {
    const canContrib = p.visibility === 'family' || p.mine;
    const imgsHtml = p.images.length
      ? `<div class="post-imgs n${Math.min(p.images.length, 9)}" data-gal="${esc(JSON.stringify(p.images))}">${p.images
          .map((src) => `<img src="${esc(thumbUrl(src))}" loading="lazy" decoding="async" alt="" data-act="img-view" data-src="${esc(src)}" title="点击放大">`).join('')}</div>`
      : '';
    const tagsHtml = p.tags.length
      ? `<div class="post-tags">${p.tags.map((t) => `<span class="badge">#${esc(t)}</span>`).join('')}</div>`
      : '';
    return `
        <div class="post-head">
          ${avatarHtml(p.ownerName)}
          <div class="post-who">
            <b>${esc(p.ownerName)}</b>${visBadgeHtml(p)}
            <div class="when">发布于 ${esc(fmtTime(p.publishedAt || p.createdAt))}</div>
          </div>
        </div>
        ${p.content ? `<div class="post-content">${esc(p.content)}</div>` : ''}
        ${imgsHtml}
        ${videoPlayerHtml(p.videos, p.videoCovers)}
        ${tagsHtml}
        ${contribsHtml(p)}
        ${likeRowHtml(p)}
        ${commentsBlockHtml(p)}
        ${postFootHtml(p, canContrib)}`;
  }

  function postDetailHtml(p, back) {
    const backAct = (back && back.act) || 'post-close';
    const backTitle = (back && back.title) || '动态';
    return `
      <div class="detail-bar">
        <button type="button" class="icon-btn detail-back" data-act="${backAct}" title="返回${esc(backTitle)}" aria-label="返回${esc(backTitle)}">‹</button>
        <div class="detail-bar-t">${esc(backTitle)}</div>
        <div class="detail-bar-r">${esc(fmtTime(p.publishedAt || p.createdAt))}</div>
      </div>
      <div class="card post post-detail">${postCardInnerHtml(p)}</div>`;
  }

  /* v6.0.3：PC 端列表用的一整张卡（没有返回条、没有 post-detail 的详情样式）。 */
  function postFullCardHtml(p) {
    return `<div class="card post desk-post">${postCardInnerHtml(p)}</div>`;
  }

  /* ═══ 记录本 ═════════════════════════════════════════════ */

  function filteredRecords() {
    const q = state.recQuery.trim().toLowerCase();
    return state.records.filter((r) => {
      if (state.recCategory !== '全部' && r.category !== state.recCategory) return false;
      if (q) {
        // 标签功能已移除（v1.5.0）；搜索覆盖标题 / 正文 / 分类 / 附件名 ——
        // 「体检报告.pdf」这种按文件名找比按标签找更顺手
        const hay = [r.title, r.content, r.category,
          (r.attachments || []).map((a) => a.name).join(' ')].join(' ').toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }

  /* v6.0.3：分类行（分类胶囊 + 末尾固定的「归档」）—— 移动端与 PC 端共用一份，
     否则「归档是分类不是页签」这条口径会在两处慢慢走偏。 */
  function recChipsHtml() {
    const archOn = !!state.recShowArchived;
    return ['全部'].concat(recordCategories()).map((c) => {
      const deletable = c !== '全部' && c !== '通用';
      /* 归档视图里不点亮任何真实分类：两枚同时亮会让人以为筛选是「归档 ∩ 某个分类」 */
      const on = !archOn && state.recCategory === c;
      return `<button type="button" class="chip${on ? ' on' : ''}${deletable ? ' chip-del' : ''}"
          data-act="rec-cat" data-cat="${esc(c)}"${deletable ? ' data-longpress="rec-cat"' : ''}
          title="${deletable ? '点按筛选 · 长按删除该分类' : '点按筛选'}">${esc(c)}</button>`;
    }).join('')
      /* v6.0.2：归档固定排在分类行末尾 —— 它**不可改名、不可长按删除**：
         没有 data-longpress，也没有 chip-del 类，长按它什么都不会发生。
         要把某条记录放进来 / 拿出来，是长按那条记录（rec-archive），不是在分类上做手脚。 */
      + `<button type="button" class="chip chip-arch${archOn ? ' on' : ''}" data-act="rec-arch-chip"
          title="已归档的记录">归档</button>`;
  }

  /* v6.5.0：记录本分类行（分类胶囊 + 归档 + 放大镜）。PC 端并进顶栏。
     v6.6.0 需求 7：手机 / 平板把放大镜**放进 chips 流**——分类占满整行，
     放大镜跟在最后一行末尾（margin-left:auto 在本行内把它顶到右端）；
     PC 顶栏仍走右端独立一列（那里 chips 是 nowrap 横向滚动，
     放进去会被滚出视野）。 */
  function recChipsRowHtml(inline) {
    const searchOpen = !!state.recSearchOpen || !!state.recQuery.trim();
    const btn = `<button type="button" class="btn-icon rec-search-toggle${searchOpen ? ' on' : ''}"
                data-act="app-search" title="搜索记录本" aria-label="搜索记录本"><span class="ico ico-search" aria-hidden="true"></span></button>`;
    return `
      <div class="cats-wrap">
        <div class="chips cats-row">${recChipsHtml()}${inline ? btn : ''}</div>
        ${inline ? '' : btn}
      </div>`;
  }

  /* v6.5.0：顶栏那一行该放什么（只认 PC）。当前页没有筛选语义（日历 / 记账 / 我的）
     时返回空串 —— 那一行就只剩右边的「已同步 + 刷新」。 */
  function topbarFilterHtml() {
    if (!isWide()) return '';
    if (state.tab === 'calendar') return todoToolsRowHtml();
    if (state.tab === 'moments') return postTagRowHtml(false);
    if (state.tab === 'records') return recordsLocked() ? '' : recChipsRowHtml(false);
    return '';
  }
  let topbarFilterSig = null;
  function paintTopbarFilters(force) {
    const host = $('#topbar-filters');
    if (!host) return;
    const html = topbarFilterHtml();
    if (!force && html === topbarFilterSig) return;
    topbarFilterSig = html;
    host.innerHTML = html;
  }

  function recordsHtml() {
    /* v6.0.3：PC 端回到 v5.1.1 —— 一记录一卡（正文摘要 + 缩略图 + 分类 / 附件 / 可见性），
       点开是弹窗查看。移动端仍是紧凑行 + 页内一屏详情（小屏上一卡一条要滚两屏）。 */
    if (isDesk()) return recordsDeskHtml();
    /* ── v6.0.1：详情页（页内一屏，不再是弹窗）────────────────
       查询口径与列表一致：只认当前已加载的 state.records。
       记录被删 / 被归档到另一个页签时，退回列表，避免停在空白页。 */
    if (recViewId != null) {
      const one = state.records.find((x) => Number(x.id) === Number(recViewId));
      if (one) return recDetailHtml(one);
      recViewId = null;
    }

    /* v6.0.2：页头整块去掉 —— 大标题「记录本」与「重要的事，记在这里」是说明文案，
       每一屏都读一遍就成了噪音（页签名本来就叫记录本）。
       原来右上的「当前 / 归档」分段也不再是分段：归档变成分类行里的一枚固定分类，
       与「全部 / 家庭 / 工作…」并排 —— 归档本来就是「一类记录」，不该另立一个维度。 */
    const pgHead = '';

    if (recordsLocked()) {
      /* 锁屏保留全部能力（输入密码 → 解锁），只换造型：
         v6.8.0 去掉上方提示条与说明句，只留居中锁图标 + 密码框 + 解锁钮。
         ★ #lock-pass 与 data-act="records-unlock" 是既有锚点，不能改名。 */
      return pgHead + `
        <div class="card lock-card">
          <div class="lock-icon"><span class="ico ico-vis-private" aria-hidden="true"></span></div>
          <input type="password" id="lock-pass" maxlength="64" placeholder="访问密码 / 登录密码" autocomplete="off">
          <button type="button" class="btn-primary" data-act="records-unlock">解锁</button>
        </div>`;
    }

    const list = filteredRecords();
    /* 分类可自定义：预设 + 历史用过的分类，末尾再给一个「＋」让用户输入新分类。
       v1.6.0：分类条支持【长按删除】（手机上长按、电脑上右键）：点一下是筛选，
       长按则把该分类下的记录移到「通用」并把这个分类删掉。
       ★ v2.0.0 需求 5：去掉分类名右侧那个「×」——
         它和「点一下 = 筛选」直接冲突，手指稍微偏一点就变成删分类。 */
    const archOn = !!state.recShowArchived;
    const cats = recChipsHtml();
    const searchOpen = !!state.recSearchOpen || !!state.recQuery.trim();

    const chipsRow = `
      <div class="cats-wrap">
        <div class="chips cats-row">${cats}<button type="button" class="btn-icon rec-search-toggle${searchOpen ? ' on' : ''}"
                data-act="app-search" title="搜索记录本" aria-label="搜索记录本"><span class="ico ico-search" aria-hidden="true"></span></button></div>
      </div>`;

    const searchRow = searchOpen ? `<div class="rec-search-row">${searchBarHtml({
      act: 'rec-query', clearAct: 'rec-q-clear', preserve: 'rec-q',
      placeholder: '搜索标题 / 正文 / 附件名…', value: state.recQuery,
    })}</div>` : '';

    const listHtml = list.length
      ? `<section class="card rec-list">${list.map(recRowHtml).join('')}</section>`
      : `<div class="card empty"><span class="em">${state.recShowArchived ? '<span class="ico ico-file-archive" aria-hidden="true"></span>' : '<span class="ico ico-note" aria-hidden="true"></span>'}</span>${
          state.recShowArchived ? '还没有归档的记录（长按记录即可归档）' : '还没有记录，把重要的信息存进来吧'}</div>`;

    return pgHead + chipsRow + searchRow + listHtml + recordsMoreHtml();
  }

  /* ── 记录列表行（v6.0.1：demo 的 .li 紧凑行）───────────────
     原来一条记录一张卡，卡里再摆正文摘要与勾选框缩略 —— 五条记录就要滚两屏。
     现在一行一条：头像 + 标题 + 分类胶囊 + 一行元信息，点开才是全文。

     ★ 能力映射（一样都没少，只是换了位置）：
         · 正文摘要 / 勾选框  → 详情页（列表页本来也是只读的，不能勾）
         · 进度（☑ 2/3）      → 元信息里以「已勾 x/y」呈现，一眼看出这条做完没有
         · 附件 / 可见性 / 提醒 → 详情页
         · 长按归档           → 原样保留（data-longpress="rec-archive"）
         · 置顶                → 标题前的 ★ 与详情页的开关 */

  /** v6.4.0 需求 6：正文字数（按非空白字符数，中文一字算一个）—— 列表页的「多少字」 */
  function recWordCount(r) {
    return String((r && r.content) || '').replace(/\s+/g, '').length;
  }

  /* v6.0.3：PC 端列表用的记录卡。v6.4.0 起与手机端同一口径 ——
     列表只留「标题 + 一行元信息」，正文摘要与缩略图一律进详情页。
     原来一条记录一张 134px 高的卡（标题 + 两行正文裁切 + 两列缩略图），
     扫一屏只看到四五条；而「这条是不是我要找的」其实靠附件数 / 图片数 / 字数
     这三枚小字就能判断，不需要把正文提前漏出来。 */
  function recCardHtml(r) {
    const imgs = (r.images || []).map(recImgSrc);
    const atts = r.attachments || [];
    const imgN = imgs.length + recContentImgs(r.content).length;
    const words = recWordCount(r);
    return `
      <div class="card rec${r.archived ? ' archived' : ''}" data-act="rec-open" data-id="${r.id}"
           data-longpress="rec-archive" title="点击查看 · 长按归档">
        <div class="rec-head">
          ${r.pinned ? '<span class="pin" title="已置顶">★</span>' : ''}
          <div class="rec-title">${esc(r.title)}</div>
          ${r.archived ? '<span class="badge arch">🗄️ 已归档</span>' : ''}
        </div>
        <div class="rec-foot">
          <span class="badge cat">${esc(r.category)}</span>
          ${atts.length ? `<span class="badge att-badge" title="${esc(atts.map((a) => a.name).join('、'))}"><span class="ico ico-paperclip" aria-hidden="true"></span>${atts.length} 个附件</span>` : ''}
          ${imgN ? `<span class="badge" title="正文图片 + 图片附件"><span class="ico ico-image" aria-hidden="true"></span>${imgN} 张图片</span>` : ''}
          ${words ? `<span class="badge" title="正文非空白字符数">${words} 字</span>` : ''}
          ${visBadgeHtml(r, true)}
          ${r.remind ? `<span class="badge rec-remind" title="到 ${esc(r.remindTime || '跟随系统')} 提醒我${r.remindedAt ? '（已提醒过）' : ''}">🔔 ${r.remindedAt ? '已提醒' : '待提醒'}</span>` : ''}
          <span>${esc(r.ownerName)} · ${esc(fmtTime(r.updatedAt))}</span>
        </div>
      </div>`;
  }

  /* v6.0.3：PC 端记录本（v5.1.1 版式）。
     ★ 不含「当前 / 已归档」分段 —— v6.0.2 起归档就是分类行里的一枚固定分类，
       这一点不因屏幕变宽而改变。
     ★ 搜索钮在分类行右端（页面右上角），与待办、动态同一位置。 */
  function recordsDeskHtml() {
    if (recordsLocked()) {
      /* v6.8.0 需求 2：回到「只有一张居中解锁卡 + 锁图标」，去掉上方提示条与说明句 */
      return `
        <div class="card lock-card">
          <div class="lock-icon"><span class="ico ico-vis-private" aria-hidden="true"></span></div>
          <input type="password" id="lock-pass" maxlength="64" placeholder="访问密码 / 登录密码" autocomplete="off">
          <button type="button" class="btn-primary" data-act="records-unlock">解锁</button>
        </div>`;
    }
    const list = filteredRecords();
    const searchOpen = !!state.recSearchOpen || !!state.recQuery.trim();
    const chipsRow = isWide() ? '' : recChipsRowHtml();
    const searchRow = searchOpen ? `<div class="rec-search-row">${searchBarHtml({
      act: 'rec-query', clearAct: 'rec-q-clear', preserve: 'rec-q',
      placeholder: '搜索标题 / 正文 / 附件名…', value: state.recQuery,
    })}</div>` : '';
    const listHtml = list.length
      ? `<div class="desk-rec">${list.map(recCardHtml).join('')}</div>`
      : `<div class="card empty"><span class="em">${state.recShowArchived ? '<span class="ico ico-file-archive" aria-hidden="true"></span>' : '<span class="ico ico-note" aria-hidden="true"></span>'}</span>${
          state.recShowArchived ? '还没有归档的记录（长按记录即可归档）' : '还没有记录，把重要的信息存进来吧'}</div>`;
    /* v6.5.0：筛选行在 PC 端搬去顶栏了 —— 卡里只剩搜索框时它才值得存在，
       否则会留下一条空白的卡片边。 */
    const toolsBar = (chipsRow || searchRow)
      ? `<div class="card card-pad rec-tools-desk">${chipsRow}${searchRow}</div>` : '';
    return toolsBar + listHtml + recordsMoreHtml();
  }

  /** 正文里的勾选进度：{ done, total }；没有勾选行时 total = 0 */
  function recCheckProgress(r) {
    let done = 0, total = 0;
    for (const line of String(r.content || '').split('\n')) {
      if (/^☑ /.test(line)) { done++; total++; }
      else if (/^☐ /.test(line)) total++;
    }
    return { done, total };
  }

  function recRowHtml(r) {
    const atts = r.attachments || [];
    const imgs = (r.images || []).length + recContentImgs(r.content).length;
    const words = recWordCount(r);
    const prog = recCheckProgress(r);
    const meta = [
      esc(r.ownerName),
      `更新于 ${esc(fmtTime(r.updatedAt))}`,
      prog.total ? `已勾 ${prog.done}/${prog.total}` : '',
      atts.length ? `${atts.length} 个附件` : '',
      imgs ? `${imgs} 张图片` : '',
      words ? `${words} 字` : '',
    ].filter(Boolean).join(' · ');
    return `
      <div class="li rec${r.archived ? ' archived' : ''}" data-act="rec-open" data-id="${r.id}"
           data-longpress="rec-archive" role="button" tabindex="0" title="点击查看 · 长按归档">
        <div class="rec-who">
          ${avatarHtml(r.ownerName)}
          <span class="pill">${esc(r.category)}</span>
        </div>
        <div class="li-b">
          <b>
            ${r.pinned ? '<span class="pin" title="已置顶">★</span>' : ''}${esc(r.title)}
            ${visBadgeHtml(r, true)}
            ${r.archived ? '<span class="badge arch">🗄️ 已归档</span>' : ''}
          </b>
          <small>${meta}</small>
          ${prog.total ? `<span class="rec-prog" data-done="${prog.done}" data-total="${prog.total}" aria-label="勾选进度 ${prog.done}/${prog.total}"><i style="width:${Math.round((prog.done / prog.total) * 100)}%"></i></span>` : ''}
        </div>
        <span class="li-go" aria-hidden="true">›</span>
      </div>`;
  }

  /* ── 记录详情页（v6.0.1：从弹窗改为页内一屏）──────────────
     为什么改：记录正文经常很长（清单、证件号码、地址），弹窗在小屏上只有半屏高，
     读起来要在一个小窗口里滚。整页读才是「查看」该有的样子。

     ★ 结构与类名沿用 .rec-view / .rec-view-atts / .rec-check，只把「容器」从
       #modal-layer 换成了 #view-records —— 正文渲染、勾选、灯箱图组、附件下载
       全部原样可用，编辑表单仍然是弹窗（那里适合弹窗：填完就关）。 */

  function recDetailHtml(r) {
    return `
      <div class="detail-bar">
        <button type="button" class="icon-btn detail-back" data-act="rec-close" title="返回记录本" aria-label="返回记录本">‹</button>
        <div class="detail-bar-t">${esc(r.title || '记录')}</div>
        <div class="detail-bar-r">${esc(fmtTime(r.updatedAt))}</div>
      </div>
      <div class="rec-view-holder">${recViewBodyHtml(r)}</div>
      <div class="detail-acts">
        <button type="button" class="btn-ghost btn-sm" data-act="rec-pin-toggle" data-id="${r.id}"
                title="${r.pinned ? '取消置顶后回到正常时间顺序' : '置顶后固定排在列表最前面'}">${r.pinned ? '★ 已置顶' : '☆ 置顶'}</button>
        <div class="spacer"></div>
        <button type="button" class="btn-primary" data-act="rec-edit" data-id="${r.id}">编辑</button>
      </div>`;
  }

  /** 记录正文渲染：☐ / ☑ 开头的行渲染为待办样式勾选框，可点击切换；其余按普通文本行 */
  /**
   * 记录正文（把 `☐ xxx` / `☑ xxx` 行渲染成勾选样式）。
   * @param {object} r
   * @param {{readOnly?:boolean}} [opts]
   *   v4.3.1 需求 2：**列表页传 readOnly** —— 列表卡片本身是「点进查看页」的大按钮，
   *   里面再放可点的勾选框，滑动时很容易误触把事项勾掉/取消。列表里只做展示，
   *   勾选动作统一放到查看页 / 编辑页去做（那里才是「正在操作这一条」的上下文）。
   */
  /* ═══ 记录本正文编辑（v4.16.0 需求 5 引入，需求 4 收敛为三种能力）══════════

     需求：记录本输入框支持结构化内容。做法上有一个关键取舍 —— **不存 HTML，存 Markdown 子集**：

     ① 安全：记录本是全家共享的。存 HTML 就意味着渲染时要把它塞回 innerHTML，
        任何一个人（或任何一段被粘贴进来的内容）都能写入 `<img onerror=…>`；
        CSP 只禁脚本，禁不掉所有手法。存 Markdown 则是**先转义、再上样式**，
        用户输入里的 `<` 永远只是 `<`。
     ② 兼容：records.content 仍是纯文本 —— 搜索、导出、行模型（content_json）、
        老客户端全都照旧可用；勾选框那套 `☐ / ☑` 行约定也一个字没改。
     ③ 可读：直接看数据库也知道写的是什么，不用在 HTML 里翻。

     支持的标记（工具栏一一对应，v4.16.0 需求 4 定稿，只此三种）：
       ![图](/api/media/…)   图片 —— 文件存在服务器磁盘，正文里只存**引用路径**
       行首 ☐ / ☑            勾选框（原有语义）
       行首 `1. `            序号列表（编辑区里是 <ol>/<li>）
     加粗 / 斜体 / 下划线 / 删除线 / 高亮 / 代码 / 无序列表已全部下线：
     渲染只做纯文本转义，正文是什么就显示什么。 */
  const REC_IMG_RE = /!\[([^\]]*)\]\(([^)\s]+)\)/g;

  /* v4.17.0 需求 3：图片条目允许两种形态 ——
     老记录 / 老草稿是纯路径字符串，新记录是 {src, note}（备注显示在图下方）。
     读侧统一走这两个助手，两种形态都认，老数据零迁移。 */
  const recImgSrc = (im) => (im && typeof im === 'object' ? String(im.src || '') : String(im || ''));
  const recImgNote = (im) => (im && typeof im === 'object' ? String(im.note || '').trim() : '');

  /** 正文（Markdown 子集）里的站内图片路径列表 —— 列表页拿它做「正文图片」缩略图 */
  function recContentImgs(md) {
    const s = String(md == null ? '' : md);
    const out = [];
    const re = new RegExp(REC_IMG_RE.source, 'g');
    let m;
    while ((m = re.exec(s))) {
      if (/^\/api\//.test(m[2])) out.push(m[2]);
    }
    return out;
  }

  /** 一段正文 → HTML：先整体转义防 XSS，再还原图片；其余标记一律原样显示。
      v4.17.0 需求 2：渲染出的正文图片带 img-view 动作（详情页点击全屏放大）；
      opts.noImg = 列表页口径，图片不内联渲染（由缩略图列展示），避免被裁成半截。 */
  function recMdInline(raw, opts) {
    const s = esc(String(raw == null ? '' : raw));
    return s.replace(REC_IMG_RE, (m, alt, src) => {
      /* 只认站内 /api/ 路径，防止 javascript: / data: 之类的伪协议混进 <img src> */
      if (!/^\/api\//.test(src)) return alt || '';
      if (opts && opts.noImg) return '';
      /* v5.4.0（M2/P1-5）：记录本解锁后图片由 <img> 直接请求 → 把解锁凭证以 ?rk= 附在地址上 */
      src = withRecordsKey(src);
      return `<img class="rec-img" src="${assetUrl(src)}" alt="${alt || '图片'}" loading="lazy" `
        + `data-act="img-view" data-src="${src}" title="点击放大">`;
    });
  }

  /** 一行正文 → HTML（序号行渲染成「1. 内容」，仍留在同一个 pre-wrap 块里） */
  function recLineHtml(line, opts) {
    const s = String(line == null ? '' : line);
    const ol = /^(\d{1,2})[.)]\s+(.*)$/.exec(s);
    if (ol) return `<span class="rec-li">${ol[1]}.</span> ${recMdInline(ol[2], opts)}`;
    return recMdInline(s, opts);
  }

  /** Markdown 子集 → 编辑器里的 HTML（序号列表还原成 <ol>，其余每行一个 div） */
  function recMdToEditorHtml(md) {
    const lines = String(md == null ? '' : md).split('\n');
    const out = [];
    let inOl = false;
    const closeOl = () => { if (inOl) { out.push('</ol>'); inOl = false; } };
    for (const line of lines) {
      const ol = /^(\d{1,2})[.)]\s+(.*)$/.exec(line);
      if (ol) {
        if (!inOl) { out.push('<ol>'); inOl = true; }
        out.push(`<li>${recMdInline(ol[2]) || '&nbsp;'}</li>`);
        continue;
      }
      closeOl();
      const html = recMdInline(line);
      out.push(`<div>${html || '<br>'}</div>`);
    }
    closeOl();
    return out.join('');
  }

  /**
   * 编辑器 HTML → Markdown 子集。
   * 浏览器敲回车会生成 <div>；图片是 <img>（还原成 `![图](路径)`），
   * 序号列表是 <ol>/<li>（还原成 `1. `）。粘贴内容统一按纯文本插入
   * （见 openRecordForm 的 paste 处理），所以这里不必应付任意脏标签；
   * 真遇到未知标签也只是把文字提出来，不会变成 HTML。
   */
  function recEditorToMd(root) {
    if (!root) return '';
    const imgMd = (n) => {
      const src = String(n.getAttribute('src') || '').trim();
      return /^\/api\//.test(src) ? `![图](${src})` : '';
    };
    const inlineOf = (el) => {
      const parts = [];
      const walk = (node) => {
        for (const n of Array.from(node.childNodes || [])) {
          if (n.nodeType === 3) {
            const t = String(n.nodeValue || '').replace(/\u00a0/g, ' ');
            if (t) parts.push(t);
            continue;
          }
          if (n.nodeType !== 1) continue;
          const tag = String(n.tagName || '').toUpperCase();
          if (tag === 'BR') { parts.push('\n'); continue; }
          if (tag === 'IMG') { parts.push(imgMd(n)); continue; }
          walk(n);
        }
      };
      walk(el);
      return parts.join('');
    };
    const lines = [];
    const walkBlocks = (parent) => {
      for (const n of Array.from(parent.childNodes || [])) {
        if (n.nodeType === 3) {
          const t = String(n.nodeValue || '').replace(/\u00a0/g, ' ');
          if (t.trim()) lines.push(t.replace(/\s+$/, ''));
          continue;
        }
        if (n.nodeType !== 1) continue;
        const tag = String(n.tagName || '').toUpperCase();
        if (tag === 'OL') {
          let i = 0;
          for (const li of Array.from(n.children || [])) {
            if (String(li.tagName).toUpperCase() !== 'LI') continue;
            i++;
            const body = inlineOf(li).replace(/\n/g, ' ').trim();
            lines.push(`${i}. ${body}`);
          }
          continue;
        }
        /* 老版本产生过 <ul>：条目按普通行摊平（不留 `- ` 标记，反正也不渲染了） */
        if (tag === 'UL') {
          for (const li of Array.from(n.children || [])) {
            if (String(li.tagName).toUpperCase() !== 'LI') continue;
            const body = inlineOf(li).replace(/\n/g, ' ').trim();
            if (body) lines.push(body);
          }
          continue;
        }
        if (tag === 'IMG') {
          const md = imgMd(n);
          if (md) lines.push(md);
          continue;
        }
        if (tag === 'DIV' || tag === 'P') {
          // 粘贴/浏览器嵌套产生的多层 div 摊平成多行
          if (n.querySelector && n.querySelector('div,p,ul,ol,li')) { walkBlocks(n); continue; }
          lines.push(inlineOf(n).replace(/\n+$/, ''));
          continue;
        }
        if (tag === 'BR') { lines.push(''); continue; }
        lines.push(inlineOf(n).replace(/\n+$/, ''));
      }
    };
    walkBlocks(root);
    while (lines.length && !String(lines[lines.length - 1]).trim()) lines.pop();
    return lines.join('\n');
  }

  /** 把编辑器内容同步回隐藏的 textarea（textarea 是**唯一取值口径**：保存 / 草稿 / 测试都在读它） */
  function recSyncContent() {
    const layer = $('#modal-layer');
    if (!layer) return '';
    const ed = layer.querySelector('#rec-editor');
    const ta = layer.querySelector('[data-mk="content"]');
    if (!ed || !ta) return ta ? ta.value : '';
    ta.value = recEditorToMd(ed);
    return ta.value;
  }

  function recContentHtml(r, opts) {
    if (!r.content) return '';
    const live = !(opts && opts.readOnly);
    const noImg = !!(opts && opts.noImg);
    const lines = String(r.content).split('\n');
    const out = [];
    let textBuf = [];
    const flushText = () => {
      if (textBuf.length) {
        // v4.16.0 需求 5：逐行渲染 Markdown 子集（加粗 / 斜体 / 列表…），
        // 行与行之间仍用换行符 —— .rec-text 是 pre-wrap，不需要额外 <br>
        out.push(`<div class="rec-text">${textBuf.map((l) => recLineHtml(l, { noImg })).join('\n')}</div>`);
        textBuf = [];
      }
    };
    lines.forEach((line, i) => {
      const m = /^([☐☑]) (.*)$/.exec(line);
      if (m) {
        flushText();
        const done = m[1] === '☑';
        const attr = live
          ? ` data-act="rec-check-item" data-id="${r.id}" data-line="${i}" title="点击切换完成状态"`
          : ' title="点开这条记录后可以勾选（列表里不能勾，避免误触）"';
        out.push(
          `<div class="rec-check${done ? ' done' : ''}${live ? '' : ' ro'}"${attr}>` +
          `<span class="tick">✓</span><span class="rc-text">${recMdInline(m[2], { noImg })}</span></div>`,
        );
      } else {
        textBuf.push(line);
      }
    });
    flushText();
    return out.length ? `<div class="rec-body">${out.join('')}</div>` : '';
  }

  /**
   * 记录卡片：列表里所有条目高度一致（不因文字多少被拉长）。
   * v4.17.0 需求 2：正文里的内联图片不再塞进裁切区（之前会被裁成半截），
   * 改成**左侧「正文图片」缩略图（最多 2 张）、右侧「图片附件」缩略图（最多 2 张）**，
   * 溢出的张数用「+N」提示；各自成一组，点开灯箱可整组翻看。
   */
  /* ── 记录本：只读查看页 ─────────────────────────────────
     点条目先看，改内容要点「编辑」——避免在列表上一点就进编辑态，
     手滑改了家里的重要信息还不知道。正文里的勾选项保持可点（那是既有能力）。 */

  let recViewId = null;          // 当前查看中的记录 id（null = 没有查看页）

  function recViewBodyHtml(r) {
    const imgs = r.images || [];
    const atts = r.attachments || [];
    const badges = [
      `<span class="badge cat">${esc(r.category)}</span>`,
      r.pinned ? '<span class="badge p-high">★ 置顶</span>' : '',
      visBadgeHtml(r),
    ].filter(Boolean).join('');
    /* v4.17.0 需求 2/3：整页可看的图（正文内联 + 图片附件）合成**一个灯箱图组**，
       挂在 .rec-view 根上 —— 正文图、附件图点开都能左右翻到彼此；
       图片附件的备注（recImgNote）显示在对应图下方。 */
    const gal = recContentImgs(r.content).concat(imgs.map(recImgSrc)).map(withRecordsKey);
    const imgsHtml = imgs.length
      ? `<div class="rec-view-imgs">` + imgs.map((im) => {
          const src = recImgSrc(im);
          const note = recImgNote(im);
          return `<figure class="rec-view-fig">`
            + `<img src="${esc(withRecordsKey(thumbUrl(src)))}" loading="lazy" decoding="async" alt="${esc(note || '图片')}" data-act="img-view" data-src="${esc(withRecordsKey(src))}" title="点击放大">`
            + (note ? `<figcaption>${esc(note)}</figcaption>` : '')
            + `</figure>`;
        }).join('') + '</div>'
      : '';
    return `
      <div class="rec-view" data-rec-id="${r.id}" data-gal="${esc(JSON.stringify(gal))}">
        <div class="rec-view-meta">${badges}</div>
        ${recContentHtml(r) || '<div class="rec-body rec-empty">（无正文）</div>'}
        ${imgsHtml}
        ${atts.length ? `<div class="rec-view-atts"><div class="rva-title">附件（点一下下载）</div>${attachListHtml(atts)}</div>` : ''}
        <div class="rec-view-foot">${esc(r.ownerName)} · 更新于 ${esc(fmtTime(r.updatedAt))}</div>
      </div>`;
  }

  /* v6.0.1：点记录 → 进入页内详情（原来是一个弹窗）。
     打开前把列表的滚动位置记下来，返回时原地还原 —— 翻到第 30 条点进去再回来，
     不该又回到顶部。 */
  function openRecordView(recId) {
    const r = state.records.find((x) => Number(x.id) === Number(recId));
    if (!r) return;
    /* v6.0.3：PC 端回到弹窗（宽屏下弹窗已经够宽够高，不必整页接管；
       而且 PC 端列表是卡片，点开一个浮层更像「看一眼就走」）。 */
    if (isDesk()) { openRecModal(r); return; }
    const sc = $('#main');
    if (sc) state.recScroll = sc.scrollTop;
    recViewId = Number(r.id);
    withViewTransition(() => render());
    if (sc) sc.scrollTop = 0;
  }

  /* v6.0.3：PC 端的记录查看弹窗。与移动端的页内详情共用 recViewBodyHtml，
     所以正文、勾选、灯箱图组、附件下载全都是同一套。
     ★ recModalId 与 recViewId 分开：后者还牵动「首页聚合 / 返回栈 / FAB 显隐」几处，
       拿它兼职会让移动端那套逻辑误以为「进详情页了」。 */
  let recModalId = null;
  function openRecModal(r) {
    recModalId = Number(r.id);
    openModal({
      title: r.title || '记录',
      body: `<div class="rec-view-holder">${recViewBodyHtml(r)}</div>`,
      foot: `
        <button type="button" class="btn-ghost" data-act="modal-close">关闭</button>
        <div class="spacer"></div>
        <button type="button" class="btn-ghost btn-sm" data-act="rec-pin-toggle" data-id="${r.id}"
                title="${r.pinned ? '取消置顶后回到正常时间顺序' : '置顶后固定排在列表最前面'}">${r.pinned ? '★ 已置顶' : '☆ 置顶'}</button>
        <button type="button" class="btn-primary" data-act="rec-edit" data-id="${r.id}">编辑</button>`,
    });
  }

  function closeRecordView() {
    recViewId = null;
    render();
    const sc = $('#main');
    if (sc) sc.scrollTop = Number(state.recScroll) || 0;
  }

  /**
   * v5.6.3 需求 1：从别处（待办备注）打开某条记录的预览页。
   *   · 记录可能不在当前 state.records 里（被归档 / 被分类筛选 / 列表还没拉到）→
   *     先按 id 用 archived=all 拉一次全量再找，找到后补进 state.records，预览页才画得出来；
   *   · 桌面端走弹窗（与记录本列表一致的 openRecModal），手机端切到「记录本」页签并进入详情；
   *   · 记录本上锁时接口会报错，给出「先去解锁」的明确提示，不静默失败。
   */
  async function openRecordPreview(recId) {
    const id = Number(recId) || 0;
    if (!id) return;
    let r = (state.records || []).find((x) => Number(x.id) === id);
    if (!r) {
      try {
        const out = await api('/api/records?archived=all&limit=1000');
        const list = (out && out.records) || [];
        r = list.find((x) => Number(x.id) === id);
        if (r) {
          state.records = [r].concat((state.records || []).filter((x) => Number(x.id) !== id));
        }
      } catch (err) {
        const locked = err && err.data && err.data.code === 'RECORDS_LOCKED';
        toast(locked ? '记录本已上锁，请先到「记录本」输入访问密码解锁' : ((err && err.message) || '记录本打不开'), 'err');
        return;
      }
    }
    if (!r) { toast('对应的记录不存在或已被删除', 'err'); return; }
    if (isDesk()) { openRecModal(r); return; }
    if (state.tab !== 'records') {
      const sc0 = $('#main');
      if (sc0) state.recScroll = sc0.scrollTop;
      state.tab = 'records';
      state.postViewId = 0;
      recViewId = id;
      withViewTransition(() => render());
      if (sc0) sc0.scrollTop = 0;
      markTabSeen('records');
      syncNow({ silent: true, tabSwitch: 'records' });
      return;
    }
    recViewId = id;
    withViewTransition(() => render());
    const sc = $('#main');
    if (sc) sc.scrollTop = 0;
  }

  /** 查看页里的勾选项被点后，重新渲染查看页正文（数据已由服务端确认） */
  function recRefreshView() {
    const cur = recViewId != null ? recViewId : recModalId;
    if (cur == null) return;
    const r = state.records.find((x) => Number(x.id) === Number(cur));
    if (!r) return;
    /* v6.0.1：详情页是页内视图，render() 已经把它重绘过了；
       这里再刷一遍 holder 是为了兼容「还有别处把 .rec-view 画在弹窗里」的情况。 */
    const holder = $('#modal-layer .rec-view-holder');
    if (holder) holder.innerHTML = recViewBodyHtml(r);
  }

  /**
   * 长按删除分类（v1.6.0）。
   * 分类不是独立的一张表，它只是记录上的一个取值，所以「删除分类」= 把该分类下的
   * 记录移进「归档」+ 把分类名记进隐藏名单；**记录本身不会被删除**，这一点必须让用户知道。
   */
  async function deleteRecordCategory(cat) {
    const name = String(cat || '').trim();
    if (!name || name === '全部') return;
    if (name === '通用') { toast('「通用」是默认分类，不能删除', 'err'); return; }
    if (!window.confirm(`删除分类「${name}」？\n\n该分类下的记录会移到「归档」，记录本身不会被删除，随时可以在「归档」里翻出来。`)) return;
    try {
      const out = await api('/api/records/category/delete', { method: 'POST', body: { name } });
      if (Array.isArray(out.hiddenCategories)) state.recHidden = out.hiddenCategories;
      if (state.recCategory === name) state.recCategory = '全部';
      await refreshRecords();
      toast(`已删除分类「${name}」${out.moved ? `，${out.moved} 条记录已移到「归档」` : ''}`, 'ok');
    } catch (err) { toast(err.message || '删除分类失败', 'err'); }
  }

  /* ═══ 记账（v2.0.0，需求文档「家庭账单记录」） ═══════════

     三个视图：
       chat  聊天式记账 —— 说一句话就能记一笔（解析全在服务端）
       list  账单明细 —— 筛选个人 / 全家、编辑、删除本人账单
       stats 统计 —— 范围合计 / 分类排行 + 月历（calendar / filter 两个子视图）
     ★ v4.15.0 需求 2：原来的第四个「设置」页签已下线 —— 推送时间与月度报表搬进
       「我的 → 消息推送设置 → 记账推送」，OCR 密钥搬进「我的 → AI 参数设置」，
       分类与预算搬进「我的 → 记账分类与预算」，记账页只留上面三个。

     ★ 界面只做展示与交互，**不做任何金额解析** ——
       「一句话里哪个数字是钱」这套逻辑只在 src/billparse.js 一处实现，
       前端自己再猜一遍必然会和服务端算出两个结果。
     ═════════════════════════════════════════════════════════ */

  /* ★ v2.0.2 只记支出：收入相关的页签、分类列、示例句全部下线。
     历史收入数据保留在库里（服务端 list 已强制只返回 expense），界面上不再有任何入口。 */
  const BILL_KIND_CN = { expense: '支出' };

  /* v6.0.2：记账页的「记账 / 明细 / 统计」分段整条下线。
     · 明细 → 点本月支出金额升起的「本月明细」抽屉（billSheetHtml）；
     · 统计 → 并进本月支出卡（全家 / 我的 + 分类 top5）；
     · 老的 billView 状态一概不再读 —— 升级后进来就是这一屏，不会有「停在空页」的老毛病。 */
  /** v4.0.0 需求 2：快捷短语的出厂例句（用户没自定义过 / 清空后用它兜底）。
      与服务端 bills.DEFAULT_QUICKS 保持一致 —— 服务端是「我的短语」的唯一数据源。 */
  const DEFAULT_BILL_QUICKS = ['今天买菜 30 元', '昨天打车 26', '这个月房租 3500', '充话费 100'];

  /** 分 → 元（带正负号，支出为负、收入为正，前端展示用，不做任何算术） */
  function fmtYuan(cents) {
    const n = (Number(cents) || 0) / 100;
    return n.toFixed(2);
  }
  const moneySigned = (kind, cents) => `${kind === 'income' ? '+' : '−'}¥${fmtYuan(cents)}`;

  function billCats(kind) {
    const m = state.billMeta || {};
    const c = m.categories || {};
    return (c[kind] || []);
  }
  const allBillCats = () => billCats('expense');

  /** 预置分类名单（服务端 /api/bills/bootstrap 下发）。不在名单里的才算自定义分类、才允许长按删除。 */
  function isDefaultCat(cat) {
    const m = state.billMeta || {};
    const d = m.defaults || {};
    const all = d.expense || [];
    // 名单还没取回来时保守一点：先当成预置（不可删），避免用户手滑删掉自愈不回来的分类
    if (!all.length) return true;
    return all.indexOf(cat) >= 0;
  }

  function billsHtml() {
    if (!state.me) return '';
    const q = (state.billMeta && state.billMeta.quota) || null;
    // OCR 额度预警：不到预警线不打扰，到了就在页顶常驻一行
    const warn = q && q.warn
      ? `<div class="card card-pad bill-warn">本月已用 AI <b>${q.used}/${q.limit}</b> 次，快到上限了。达到上限后将自动转为手动录入（文字记账不受影响）。</div>`
      : (q && q.exhausted
        ? `<div class="card card-pad bill-warn">本月已用 AI 次数已达上限（${q.limit} 次），AI 识别已自动停用，下个月 1 号自动恢复。现在仍可以正常文字记账。</div>`
        : '');

    /* v4.1.0 需求 1：识别草稿箱 —— 挂在聊天页顶部，空闲时进来继续处理 */
    const drafts = state.billDrafts.length ? billDraftsHtml() : '';
    /* v4.9.0 需求 1：微信草稿箱 —— 微信端「存草稿」落库的账，回网页端改好再提交 */
    const sdrafts = state.billServerDrafts.length ? billServerDraftsHtml() : '';
    /* v4.3.2 需求 1：疑似重复入账的提示 —— 记完账人可能就在这一屏，得挂在最上面 */
    const dup = billDupNoticeHtml();
    /* v6.0.2：明细抽屉（点本月支出金额升起）。没升起来时这里什么都不画，零成本。 */
    const sheet = state.billSheetOpen ? billSheetHtml() : '';

    return billStatCardHtml() + warn + dup + sdrafts + drafts + billChatHtml() + sheet;
  }
  /* ── v4.1.0 需求 1：识别草稿箱 ──────────────────────────
     OCR 识别结果可以不当场入账，一键整批存进浏览器本地（localStorage 持久，
     跨天不清 —— 「空闲时再处理」的前提是它得还在）。每条都能打开改好再入账，
     入账成功自动从草稿箱移除；不想记了就单条删。 */

  /* ── v4.3.2 需求 1：疑似重复入账的提示 ─────────────────────
     服务端在入库后回一句「这笔与 7 天内某条高度相似」，这里把它摆成一条
     **不阻塞**的提示：账已经记上了，用户看一眼决定「留着」还是「删掉」。
     为什么不在入库前拦住：家庭账本里「同一天同金额同分类」大多是真花了两笔
     （两杯咖啡、两次买菜），每次都拦下来会把人烦到干脆关掉这个功能；
     而真正要防的「重复入账」（同一张小票识别两次、昨天记过今天又记一遍）
     给一次提示 + 一键撤销就已经够了。 */

  /** 记一条疑似重复。同一笔账只记一次；批量入账时最多并排留 5 条，避免刷屏 */
  function pushBillDupTip(bill, similar) {
    if (!bill || !similar) return;
    const id = Number(bill.id);
    if (state.billDupTips.some((t) => Number(t.bill && t.bill.id) === id)) return;
    state.billDupTips = state.billDupTips.concat([{ bill, similar }]).slice(-5);
  }

  /** 从提示条里摘掉一条（用户点了「删掉」或「保留」） */
  function dropBillDupTip(id) {
    const n = Number(id);
    state.billDupTips = state.billDupTips.filter((t) => Number(t.bill && t.bill.id) !== n);
  }

  function billDupNoticeHtml() {
    if (!state.billDupTips.length) return '';
    const rows = state.billDupTips.map((t) => {
      const b = t.bill || {};
      const s = t.similar || {};
      const mine = [b.category, b.note].filter(Boolean).join(' · ');
      const old = [s.category, s.note].filter(Boolean).join(' · ');
      // 命中原因如实写出来，用户才判断得了「到底像不像」
      const why = s.sameDay ? '同一天 · 同金额' : '同金额 · 分类或备注也相近';
      return `
      <div class="dup-row" data-key="dup-${esc(String(b.id))}">
        <div class="dup-text">
          <b>¥${esc(fmtYuan(b.amountCents))}${mine ? ` · ${esc(mine)}` : ''}</b>
          <span class="dup-sub">与 ${esc(s.spentOn || '前几天')} 的「${esc(old || '同金额一笔')}」高度相似（${esc(why)}）</span>
        </div>
        <div class="dup-ops">
          <button type="button" class="btn-soft btn-sm" data-act="bill-dup-del" data-id="${esc(String(b.id))}">删掉刚记的这笔</button>
          <button type="button" class="btn-ghost btn-sm" data-act="bill-dup-ignore" data-id="${esc(String(b.id))}">保留</button>
        </div>
      </div>`;
    }).join('');
    return `
      <div class="card card-pad bill-dup">
        <div class="sec-head"><span class="sec-ico sec-ico-svg" aria-hidden="true"><span class="ico ico-info" aria-hidden="true"></span></span>
          <span class="sec-title">可能存在重复入账</span>
          <span class="sec-note">账已经记上了，确认一下更放心</span></div>
        ${rows}
      </div>`;
  }

  function billDraftsHtml() {
    const rows = state.billDrafts.map((r) => `
      <div class="bd-row" data-key="draft-${esc(r.id)}">
        <div class="bd-main">
          <div class="bd-top"><span class="bd-note">${esc(r.note || '（未命名）')}</span>
            <span class="bd-amt">¥${esc(r.amount)}</span></div>
          <div class="bd-sub"><span>${esc(r.date || '')}</span><span>· ${esc(r.category || '其他')}</span>${
            r.platform ? `<span>· ${esc(r.platform)}</span>` : ''}</div>
        </div>
        <div class="br-ops">
          <button type="button" class="btn-soft btn-sm" data-act="bill-draft-open" data-id="${esc(r.id)}">修改入账</button>
          <button type="button" class="btn-ghost btn-sm" data-act="bill-draft-del" data-id="${esc(r.id)}">删除</button>
        </div>
      </div>`).join('');
    return `
      <div class="card card-pad bill-drafts">
        <div class="sec-head"><span class="sec-ico sec-ico-svg" aria-hidden="true"><span class="ico ico-note" aria-hidden="true"></span></span>
          <span class="sec-title">识别草稿箱（${state.billDrafts.length}）</span>
          <span class="sec-note">识别结果暂存的账，改好一笔入一笔</span></div>
        ${rows}
      </div>`;
  }

  /* ── v4.9.0 需求 1：微信记账草稿箱（服务端）──────────────
     微信里被「疑似重复」拦下后回「存草稿」的账落在这里（服务端 bill_drafts 表）。
     与上面的「识别草稿箱」（localStorage）是两个东西：
       · 识别草稿箱 = 网页 OCR 结果暂存本地；
       · 微信草稿箱 = 微信端存到服务端，**换设备也能看到**，改好一笔提交一笔。
     「修改入账」复用账单编辑弹窗（mode 'sdraft'），提交 = POST /api/bills/drafts
     （修改字段随请求带上，一步完成），成功后草稿标记 submitted 自动从列表消失。 */
  function billServerDraftsHtml() {
    const rows = state.billServerDrafts.map((r) => `
      <div class="bd-row" data-key="sdraft-${esc(r.id)}">
        <div class="bd-main">
          <div class="bd-top"><span class="bd-note">${esc(r.note || r.raw || '（未填写备注）')}</span>
            <span class="bd-amt">¥${esc(r.amount)}</span></div>
          <div class="bd-sub"><span>${esc(r.spentOn || '')}</span><span>· ${esc(r.category || '其他')}</span>${
            r.platform ? `<span>· ${esc(r.platform)}</span>` : ''}<span>· 来自微信</span></div>
        </div>
        <div class="br-ops">
          <button type="button" class="btn-soft btn-sm" data-act="bill-sdraft-open" data-id="${esc(r.id)}">修改入账</button>
          <button type="button" class="btn-ghost btn-sm" data-act="bill-sdraft-del" data-id="${esc(r.id)}">删除</button>
        </div>
      </div>`).join('');
    return `
      <div class="card card-pad bill-drafts bill-sdrafts">
        <div class="sec-head"><span class="sec-ico sec-ico-svg" aria-hidden="true"><span class="ico ico-bill-chat" aria-hidden="true"></span></span>
          <span class="sec-title">微信草稿箱（${state.billServerDrafts.length}）</span>
          <span class="sec-note">微信里「存草稿」的账，改好一笔提交一笔</span></div>
        ${rows}
      </div>`;
  }

  async function refreshBillServerDrafts() {
    const out = await api('/api/bills/drafts');
    state.billServerDrafts = out.drafts || [];
  }

  /** 从微信草稿箱打开一条进编辑弹窗（与识别草稿箱同一个弹窗，mode 不同） */
  function openBillSdraft(id) {
    const r = state.billServerDrafts.find((x) => x.id === id);
    if (!r) { toast('这条草稿不存在了', 'err'); return; }
    state.billOcrDraft = {
      mode: 'sdraft', draftId: r.id, kind: 'expense',
      amount: fmtYuan(r.amountCents), category: r.category, note: r.note || '',
      platform: r.platform || '', date: r.spentOn || todayKey(),
      text: r.raw || '', parsedOk: true,
    };
    renderBillEditModal();
  }

  /* ── 聊天式记账 ───────────────────────────────────────── */

  /* ── v6.5.0：记账引导语改成「内置 100 句 · 每次打开随机一句」 ──────────
     原来那是一整句功能说明（怎么说话、下面那排是什么、还能直接打字），
     每次进页面都读一遍就成了噪音。这里换成一句跟记账/消费有关的短句，
     位置与作用不变（空聊天记录时的第一条系统气泡）。
     ★ 随机只在**加载时取一次**（模块级常量），不放在渲染里 —— 否则每敲一个字、
       每来一次 render 就会换一句，屏幕上的字一直在跳。 */
  const BILL_GUIDE_LINES = [
    '记账不是为了省钱，是为了知道钱去哪了。',
    '一杯奶茶十五块，一个月就是四百五。',
    '买菜的钱最容易被忘，顺手记一下。',
    '外卖点三次，够买一天的菜。',
    '花得明白，才省得安心。',
    '今天这笔是必须花的，还是想要花的？',
    '月底不慌，是因为每天都记。',
    '记一笔只要三秒，月底省三小时。',
    '钱花在家人身上，值。',
    '少一次冲动，多一顿好饭。',
    '账单里藏着生活习惯。',
    '有些开销不大，但月月都有。',
    '记下来，才知道哪笔可以省。',
    '每天记一笔，像刷牙一样自然。',
    '花钱前想一秒，记账后看一眼。',
    '水电房租跑不掉，先记上。',
    '今天的菜价，明天的回忆。',
    '别把「忘了记」变成「不知道」。',
    '消费是选择，记账是复盘。',
    '一笔一笔攒出来的，是底气。',
    '这个月超了，下个月收回来。',
    '先把固定的记上，剩下的随心。',
    '早上咖啡，晚上记账。',
    '网购一时爽，对账心发慌。',
    '记得住的是快乐，记不住的是账单。',
    '花小钱不心疼，花大钱要有数。',
    '钱是家人一起花的，账一起看。',
    '记一笔，给未来的自己留个凭据。',
    '收入有限，日子可以有味道。',
    '本月花了多少，心里要有个数。',
    '谁花的、花在哪，写清楚。',
    '今天省下的，是明天想去的地方。',
    '记账不评判对错，只记录事实。',
    '一个月三十天，三十笔小账。',
    '买之前问自己：会用几次？',
    '有些钱花了不后悔，有些花了就忘。',
    '数字不骗人，人对数字的记忆会。',
    '花出去的每一块，都有去处。',
    '月底翻一翻，像看一部生活记录。',
    '记账让「差不多」变成「刚刚好」。',
    '这一笔是给孩子的，记清楚。',
    '餐馆一顿，家里三顿。',
    '攒钱不难，难的是知道花在哪。',
    '账单是家庭的一面镜子。',
    '今天花了多少，睡前一记。',
    '花钱有节奏，记账有回音。',
    '不追求抠门，只追求清楚。',
    '电费涨了，是开空调开多了。',
    '记账之后，买菜都会比价了。',
    '一次记完，不用回忆三天。',
    '早餐钱少，但也是钱。',
    '记账不是记账，是给生活留痕。',
    '人情往来也是开销，别漏。',
    '用今天的记录，改明天的习惯。',
    '钱花得值，账记得清。',
    '每月固定那几笔，列在一张纸上。',
    '花了就记，别等想起。',
    '一家人的账，一张表。',
    '记账让花钱变得有分寸。',
    '今天少喝一杯，明天多一份从容。',
    '记清楚，就不焦虑。',
    '大额支出先商量，再记上。',
    '生活是花出来的，也是算出来的。',
    '翻开账单，能看见自己的口味。',
    '一笔外卖二十，一天两笔四十。',
    '钱不够花，多半是零碎花掉的。',
    '记账是给钱包的体检。',
    '会记的人，也会花。',
    '这个月的菜钱，比上个月多了。',
    '把「随手」记下来，就不随手了。',
    '花钱要痛快，记账要认真。',
    '月初规划，月末复盘。',
    '每一笔都写清楚，别只写数字。',
    '账清了，心就清了。',
    '记账是给未来的自己省麻烦。',
    '有些支出重复了，自己都没发现。',
    '孩子的学费、家里的米，都不能忘。',
    '记下来，才知道钱够不够用。',
    '少买一个包，多一次全家出游。',
    '花自己的钱，也要记得明白。',
    '今天记三笔，比月底补三十笔轻松。',
    '记账的第一天，往往最有用。',
    '数字是冷冰冰的，背后是热腾腾的日子。',
    '每月留一点余量，遇事不慌。',
    '消费前比较三家，记账后明白一截。',
    '钱在流动，账在停留。',
    '记账像存钱，存的是清醒。',
    '这一笔花得开心，也记上。',
    '别因为钱少就不记。',
    '家里的钱，一人记，全家看。',
    '记账之后，冲动会慢半拍。',
    '花得清楚，就不怕对账。',
    '每日一记，月末不慌。',
    '生活成本在涨，账要跟着走。',
    '记账让人更懂自己的欲望。',
    '把钱花在能长久的地方。',
    '账单上的小数字，才是大问题的线索。',
    '今天想买的东西，明天再决定。',
    '记账不是为了限制，是为了自由。',
    '花完了才知道，记了就不会忘。',
  ];
  const BILL_GUIDE_LINE = BILL_GUIDE_LINES[Math.floor(Math.random() * BILL_GUIDE_LINES.length)];

  function billChatHtml() {
    const m = state.billMeta || {};
    const q = m.quota || null;
    // 额度用尽 / 管理员停用 → 自动隐藏图片识别入口（需求原文），但文字记账必须保留
    const aiOff = !!(q && q.enabled === false);
    const ocrOn = !!m.ocrConfigured && !(q && q.exhausted);
    const ocrHint = aiOff ? '（AI 功能已停用）'
      : (!m.ocrConfigured ? '（管理员还没配置）'
        : (q && q.exhausted ? '（本月额度已用完）' : ''));

    /* 气泡同样带 data-key：新消息追加后，靠序号认领会把「上一条系统回复」的节点
       复用成「下一条」，一旦那条节点正握着焦点就会被整块跳过 —— 表现为「发了但没回显」。
       按 id 认领后，新气泡必定是新增节点，一定画得出来。
       ★ v4.0.0：气泡数据来自浏览器本地缓存（仅保留当日），不再请求服务端历史。 */
    const bubbles = state.billChat.length
      ? state.billChat.map((c) => `
          <div class="bubble ${c.role === 'system' ? 'sys' : 'me'}" data-key="chat-${esc(c.id)}">
            <div class="bubble-text">${esc(c.text)}</div>
          </div>`).join('')
      : `<div class="bubble sys"><div class="bubble-text">${esc(BILL_GUIDE_LINE)}</div></div>`;

    /* v4.0.0 需求 2：快捷短语是「我的」—— 服务端按人存，可在弹窗里增删 */
    const quick = (state.billQuick && state.billQuick.length) ? state.billQuick : DEFAULT_BILL_QUICKS;

    return `
      <div class="card bill-chat-card">
        <div class="bill-chat" id="bill-chat">${bubbles}</div>
        <div class="bill-quick">
          ${quick.map((t) => `<button type="button" class="chip" data-act="bill-quick" data-text="${esc(t)}">${esc(t)}</button>`).join('')}
          <button type="button" class="chip chip-edit" data-act="bill-quick-edit" title="自定义快捷短语" aria-label="自定义快捷短语"><span class="ico ico-edit" aria-hidden="true"></span></button>
        </div>
        <div class="bill-input-row">
          <!-- v6.5.0：未配置时不再 disabled —— 点一下给句准话，比一个按不动的灰按钮有用 -->
          <button type="button" class="bill-ocr-btn${ocrOn ? '' : ' off'}" data-act="bill-ocr"
            ${state.billOcrBusy ? 'disabled' : ''} title="${ocrOn
              ? '上传账单截图自动识别' : '未配置AI识别' + esc(ocrHint)}" aria-busy="${state.billOcrBusy ? 'true' : 'false'}">${state.billOcrBusy ? '<span class="ico ico-scanning ico-ocr-scan" aria-hidden="true"></span>' : '<span class="ico ico-camera" aria-hidden="true"></span>'}</button>
          <input type="text" class="bill-input" placeholder="例如：8点早餐 12 元，午餐 25 元"
                 data-preserve="bill-text" data-act="bill-text" maxlength="500">
          <button type="button" class="btn-primary btn-sm" data-act="bill-send" ${state.billSending ? 'disabled' : ''}>${state.billSending ? '…' : '发送'}</button>
        </div>
        <div class="bill-hint" data-key="bill-hint">
          ${
    /* v4.2.0 需求 3：这一行实时显示**本月已用 AI 次数**与**消耗的 token 总额**。
       一句话记账已改为纯本地解析，所以这里只说截图识别 —— 不再有「AI 未配置
       所以文字记账降级」这种说法。两个数字都按自然月统计，跨月自动归零。 */
    aiOff
      ? 'AI 功能已停用（管理员可在「我的 → AI 参数设置」里开启）· 一句话记账是本地解析，不受影响'
      : (!m.ocrConfigured
        ? '本月已用 AI 次数：0 · token：0'
        : (q && q.exhausted
          ? `本月已用 AI 次数：${q.used || 0} · token：${q.tokens || 0}（已达上限 ${q.limit} 次，截图识别转为手动录入，下月 1 号自动清零）`
          : `本月已用 AI 次数：${(q && q.used) || 0} · token：${(q && q.tokens) || 0}`))
  }
        </div>
        <input type="file" accept="image/*" class="hidden" id="bill-ocr-file">
      </div>`;
  }

  /* ── 账单明细 ─────────────────────────────────────────── */

  /* v4.16.0 需求 6：每条账都记来源，界面用统一叫法展示。
     四种来源（+ 手动）：网页一句话 / 网页 AI / 微信一句话 / 微信 AI。
     文案分两层：徽标里只放 2–4 个字（一行里还要塞分类、记账人、备注，放长句会挤成两行），
     title 里给一句完整解释（鼠标悬停 / 长按能看到「这到底是怎么记上的」）。 */
  const BILL_SOURCE_LABEL = {
    local_text: '网页一句话',
    ai_image: '网页 AI',
    wecom_text: '微信一句话',
    wecom_image: '微信 AI',
    manual: '网页手动',
  };
  const BILL_SOURCE_DESC = {
    local_text: '在网页「记账」里打一句话记的（本地解析，不联网）',
    ai_image: '在网页上传账单截图，由 AI 识别后入账',
    wecom_text: '在企业微信里发一句话记的',
    wecom_image: '在企业微信里发账单截图，由 AI 识别后入账',
    manual: '在网页表单里逐项填写入账',
  };
  /** 一条账的来源徽标（认不出来就不画，绝不显示原始英文） */
  function billSourceBadge(b) {
    const key = String((b && b.sourceChannel) || '');
    const label = BILL_SOURCE_LABEL[key];
    if (!label) return '';
    return `<span class="badge src" title="${esc(BILL_SOURCE_DESC[key] || label)}">${esc(label)}</span>`;
  }

  /* ── v6.0.1：记账首屏的本月支出卡 ───────────────────────
     「本月」= 浏览器本地时区的当月（与 b.spentOn 同口径，服务端存的就是本地日期串）。
     金额一律走 fmtYuan（分 → 元），笔数含收入笔 —— 家庭账本里「28 笔」是总条数，
     只数支出会让人以为漏记了。 */
  /**
   * v6.6.0：本月 vs 上月的增减。
   * @returns {{text:string, dir:string}|null} null = 不显示（上月 0 且本月也 0）
   * ★ 上月为 0 而本月有账时不写「+∞%」也不写「↑100%」—— 那是把「从无到有」
   *   伪装成一个百分比。这种情况直接标「新增」。
   */
  function bsDelta(cur, prev) {
    const c = Number(cur) || 0;
    const p = Number(prev) || 0;
    if (!c && !p) return null;
    if (!p) return { text: '新增', dir: 'up' };
    const pct = Math.round(((c - p) / p) * 100);
    if (Math.abs(pct) < 1) return { text: '持平', dir: 'flat' };
    return { text: `${pct > 0 ? '↑' : '↓'}${Math.abs(pct)}%`, dir: pct > 0 ? 'up' : 'down' };
  }

  function billStatCardHtml() {
    /* v5.6.1：这张卡的口径改为「我的」+「公共账本」。
       · 默认只看自己的账；
       · 管理员建了公共账本后，这里多出账本按钮，点它查看该账本汇总（成员在账本里才看得到）；
       · 数据仍来自 /api/bills/bootstrap 的 stats（服务端把每个可访问账本都算好）。 */
    const st = state.billStats || null;
    const ledgers = (state.billMeta && state.billMeta.ledgers) || [];
    const curLedger = ledgers.find((l) => String(l.id) === String(state.billScope)) || null;
    const mine = !curLedger;
    const entry = (st && curLedger)
      ? ((st.ledgers || []).find((l) => String(l.id) === String(curLedger.id)) || null)
      : null;
    const side = mine ? (st && st.personal) : (entry && entry.month);
    const mo = (side && side.month) || side || null;
    const total = mo ? (mo.expenseCents || 0) : 0;
    const count = mo ? (mo.count || 0) : 0;
    const rank = (mine
      ? (st && st.personalCategory)
      : (entry && entry.monthByCategory)) || [];
    /* v6.5.0：PC 端本月卡改成单列铺满，排行有整行宽度可用 —— 给到 top8；
       手机上没有这条横排（仍是右侧竖排 5 行），口径不动。 */
    const top = rank.slice(0, isWide() ? 8 : 5);
    /* v6.6.0 需求 3：上月同口径（服务端一次算好，见 bills.stats 的 prevMonth）。
       总额与每一条 top 分类都拿它算「较上月」。口径跟着「我的 / 公共账本」一起切。 */
    const pv = mine ? ((st && st.prevMonth) || null) : ((entry && entry.prevMonth) || null);
    const pvSide = pv ? (mine ? pv.personal : pv.stats) : null;
    const prevTotal = pvSide ? (Number(pvSide.expenseCents) || 0) : 0;
    const pvRank = pv ? ((mine ? pv.personalCategory : pv.monthByCategory) || []) : [];
    const prevMap = new Map(pvRank.map((r) => [r.category, Number(r.amountCents) || 0]));
    /* ★ 上月一笔都没有时不画「较上月」——「新增」连着四行只会变成噪音。
       有账才谈涨跌，这是对比这件事本身的底线。 */
    const hasPrev = !!pvSide && (prevTotal > 0 || pvRank.length > 0);
    const body = top.length
      /* ★ 每一格是一颗按钮：点了就开明细抽屉并按这个分类筛选（需求 3 的前半句）。
         用 <button> 而不是给 div 挂 data-act —— 键盘与读屏都能用，且不需要额外 role。 */
      ? top.map((r) => {
        const d = hasPrev ? bsDelta(r.amountCents, prevMap.get(r.category)) : null;
        return `<button type="button" class="bs-rk" data-act="bill-cat-open" data-cat="${esc(r.category)}"
            title="查看「${esc(r.category)}」本月支出明细">
          <span class="bs-rk-n">${esc(r.category)}</span>
          <span class="bs-rk-v">¥${fmtYuan(r.amountCents)}${d ? `<i class="bs-rk-d ${d.dir}">${d.text}</i>` : ''}</span>
        </button>`;
      }).join('')
      : `<div class="bs-empty">${mine ? '我这个月还没记过账' : '这个账本本月还没有记账'}</div>`;
    const dt = hasPrev ? bsDelta(total, prevTotal) : null;
    return `
      <div class="stat-card bill-stat">
        <div class="bs-top">
          <div class="bs-l">本月支出 · <b>${count} 笔</b></div>
        </div>
        <div class="bs-main">
          <div class="bs-left">
            <button type="button" class="bs-vbtn" data-act="bill-open-sheet" title="查看本月明细">
              <span class="sc-v">¥${fmtYuan(total)}</span>
              <span class="bs-sub">${dt ? `<i class="bs-delta ${dt.dir}" title="较上月（${esc(pv ? pv.month : '')}）的支出">较上月 ${dt.text}</i>` : ''}<span class="bs-more">本月明细</span></span>
            </button>
            <!-- v5.6.1：可见范围设置去掉，切换改为「我的 / 各公共账本」；
                 没有任何公共账本时不显示切换（只统计自己的账）。
                 v6.7.0 需求 3：切换钮在手机上落到**左下角**（左列底部），
                 右侧只留 top5；PC 由 CSS 把它抬回金额右边（版式不变）。 -->
            ${ledgers.length ? `<div class="bs-seg bs-seg-ledger" data-act="bill-scope">
              <button type="button" data-scope="mine" class="${mine ? 'on' : ''}">我的</button>
              ${ledgers.map((l) => `<button type="button" data-scope="${esc(String(l.id))}" class="${!mine && curLedger && String(curLedger.id) === String(l.id) ? 'on' : ''}" title="公共账本：${esc(l.name)}">${esc(l.name)}</button>`).join('')}
            </div>` : ''}
          </div>
          <div class="bs-rank">${body}</div>
        </div>

      </div>`;
  }

  /* ── v6.0.2：本月明细抽屉 ─────────────────────────────
     从底部升起，里面就是原来的账单明细（分类筛选 + 编辑 / 删除 + 导出）。
     ★ 它不做独立页签，也不写进路由状态：关掉就回到聊天式记账，
       少一个「我现在在哪一屏」的心智负担。 */
  function billSheetHtml() {
    const ym = todayKey().slice(0, 7);
    /* v5.6.2 需求 1：笔数 / 消费总和都按当前筛选条件（分类 + 成员 + 搜索词）从服务端合计来 */
    const n = Number(state.billTotalCount) || state.bills.length;
    const totalCents = state.billTotalCents != null
      ? Number(state.billTotalCents) || 0
      : state.bills.reduce((sum, b) => sum + (Number(b.amountCents) || 0), 0);
    const filtered = (!!state.billCategory && state.billCategory !== '全部')
      || (Number(state.billPerson) > 0) || !!state.billQuery.trim();
    const billSearchOpen = !!state.billSearchOpen || !!state.billQuery.trim();
    return `
      <div class="bill-sheet">
        <div class="bs-mask" data-act="bill-sheet-close"></div>
        <div class="bs-panel" role="dialog" aria-modal="true" aria-label="本月明细">
          <div class="bs-head">
            <b>${Number(ym.slice(5, 7))} 月明细 · ${n} 笔</b>
            <div class="bs-ops">
              <!-- v6.6.0 需求 5：放大镜搬到「导出账单」左边 —— 两者都是明细的工具动作，
                   搜索在左（先找）、导出在右（再拿走），与页面上「筛选 → 操作」的顺序一致。 -->
              <button type="button" class="btn-icon bill-sheet-search${billSearchOpen ? ' on' : ''}"
                      data-act="app-search" title="搜索账目" aria-label="搜索账目"><span class="ico ico-search" aria-hidden="true"></span></button>
              <button type="button" class="btn-soft btn-sm" data-act="bill-export">导出账单</button>
              <button type="button" class="bs-x" data-act="bill-sheet-close" aria-label="关闭明细">✕</button>
            </div>
          </div>
          <div class="bs-sum" aria-live="polite">
            <span class="bs-sum-lab">${filtered ? '筛选后消费总和' : '本月消费总和'}</span>
            <b class="bs-sum-val">¥${fmtYuan(totalCents)}</b>
            <span class="bs-sum-sub">共 ${n} 笔${filtered ? '（已按条件筛选）' : ''}</span>
          </div>
          <div class="bs-body">${billListHtml()}</div>
        </div>
      </div>`;
  }
  function billListHtml() {
    const cats = ['全部'].concat(allBillCats());
    const chips = cats.map((c) =>
      `<button type="button" class="chip${state.billCategory === c ? ' on' : ''}" data-act="bill-cat" data-cat="${esc(c)}">${esc(c)}</button>`).join('');
    /* v5.6.2 需求 1：「按人」筛选只在看公共账本时出现（自己的账只有自己一个人）。
       成员名单取账本的 memberIds（管理员 + 被勾选的成员），昵称从 state.members 里查。 */
    const curLedger = state.billScope && state.billScope !== 'mine'
      ? ((state.billMeta && state.billMeta.ledgers) || []).find((l) => String(l.id) === String(state.billScope))
      : null;
    const ledgerIds = curLedger && Array.isArray(curLedger.memberIds)
      ? curLedger.memberIds.map((x) => Number(x) || 0).filter((x) => x > 0)
      : [];
    const mName = (id) => {
      const m = (state.members || []).find((x) => Number(x.id) === Number(id));
      return m ? (m.display_name || m.username || ('成员 ' + id)) : ('成员 ' + id);
    };
    const chosenUid = Number(state.billPerson) || 0;
    const personChips = ledgerIds.length ? `
        <div class="list-tools bill-tools-row bill-person-row">
          <div class="cats-wrap">
            <span class="bill-filter-lab">成员</span>
            <div class="chips cats-row">
              <button type="button" class="chip${chosenUid === 0 ? ' on' : ''}" data-act="bill-person" data-uid="0">全部</button>
              ${ledgerIds.map((id) => `<button type="button" class="chip${chosenUid === id ? ' on' : ''}" data-act="bill-person" data-uid="${id}">${esc(mName(id))}</button>`).join('')}
            </div>
          </div>
        </div>` : '';
    const hasFilter = !!(state.billQuery.trim() || state.billCategory !== '全部' || chosenUid > 0);

    /* ★ 每一行都带 data-key（按账单 id）—— 这不是样式约定，而是「删除后能立刻消失」的关键。
       最小重绘是按「标签名 + class + 同名序号」认领节点的：删掉第 2 条时，第 2 行的位置会被
       第 3 条顶上，而**第 2 行的 DOM 恰好是用户刚点过「删除」的那一行** → holdsFocus 直接跳过它，
       屏幕上留下的还是那条已经删掉的账（第 3 行的节点则被当成多余的删了）。
       带上 id 后，被删的行在新树里根本不存在 → 直接 removeChild，与焦点在哪儿无关。 */
    const rows = state.bills.map((b) => `
      <div class="bill-row" data-key="bill-${b.id}">
        <div class="br-main">
          <div class="br-top">
            <span class="br-cat">${esc(b.category)}</span>
            <span class="br-amt ${b.kind === 'income' ? 'in' : 'out'}">${moneySigned(b.kind, b.amountCents)}</span>
          </div>
          <div class="br-sub">
            <span>${esc(b.spentOn)}${b.spentTime ? ` ${esc(b.spentTime)}` : ''}</span>
            <span>· ${esc(b.ownerName)}</span>
            ${billSourceBadge(b)}
            ${b.platform ? `<span class="badge cat">${esc(b.platform)}</span>` : ''}
            ${b.note ? `<span class="br-note">${esc(b.note)}</span>` : ''}
          </div>
        </div>
        ${b.mine ? `<div class="br-ops">
          <button type="button" class="btn-ghost btn-sm" data-act="bill-edit" data-id="${b.id}">编辑</button>
          <button type="button" class="btn-ghost btn-sm" data-act="bill-del" data-id="${b.id}">删除</button>
        </div>` : '<span class="br-lock" title="只能编辑自己记的账"><span class="ico ico-vis-private" aria-hidden="true"></span></span>'}
      </div>`).join('');

    /* v4.28.10 需求 6：
       · 搜索框不再常驻一行 —— 和待办 / 动态 / 记录本统一，收进分类行最右侧的 🔍；
       · 「导出 CSV」改名「导出账单」，并跟「全家 / 只看我的」并排（同一行右侧），
         原来它和搜索框挤在工具行里，两个动作的层级分不清。 */
    /* v6.0.2：抽屉里的工具行只剩「分类筛选 + 放大镜」。
       · 全家 / 我的 不再放第二条 —— 顶上那张卡已经有一个，两处各自切换会打架；
       · v6.0.3：放大镜回到分类行右端。记账页没有列表，搜索本来就只针对「明细」，
         所以它留在这张抽屉里 —— 这也是全站唯一一颗不在页面右上角的放大镜。 */
    const billSearchOpen = !!state.billSearchOpen || !!state.billQuery.trim();
    return `
      <div class="card card-pad">
        <div class="list-tools bill-tools-row">
          <div class="cats-wrap">
            <span class="bill-filter-lab">分类</span>
            <div class="chips cats-row">${chips}</div>
          </div>
        </div>
        ${personChips}
        ${billSearchOpen ? `<div class="rec-search-row">${searchBarHtml({
          act: 'bill-query', clearAct: 'bill-q-clear', preserve: 'bill-q',
          placeholder: '搜索备注 / 分类 / 记账人…', value: state.billQuery,
        })}</div>` : ''}
      </div>
      <div class="card bill-list">
        ${rows || `<div class="empty"><span class="em"><span class="ico ico-receipt" aria-hidden="true"></span></span>${
          hasFilter ? '没有匹配的账单' : '还没有账单，去「记账」说一句话试试'}</div>`}
      </div>`;
  }

  /* ── 统计 ─────────────────────────────────────────────── */

  /* v6.0.2：统计页下线 —— 原来那套「日期范围 + 分类排行 + 我的/全家卡」全部删掉。
     它想回答的三个问题现在都更近：本月花了多少 → 首屏卡；花在哪 → 卡右侧 top5；
     我的还是全家的 → 卡上的切换。少一页，也少一次「进统计要先选日期」的犹豫。 */
  /* ── 记账设置（管理员） ───────────────────────────────── */

  /** ISO 时间 → 「YYYY-MM-DD HH:MM」（设置页多处用） */
  function fmtDateTimeCn(iso) {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso || '');
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ` +
      `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  }

  /** v4.0.0 需求 7：AI 调用日志表（管理端，点「查看日志」拉取） */
  function billAiLogsHtml() {
    const logs = state.billAiLogs || [];
    const q = (state.billMeta && state.billMeta.quota) || {};
    const rows = logs.slice(0, 30).map((l) => `
      <div class="ai-log-row${l.ok ? '' : ' err'}">
        <span class="ai-log-time">${esc(fmtDateTimeCn(l.createdAt))}</span>
        <span class="ai-log-act">${esc(l.action || '-')}</span>
        <span class="ai-log-model">${esc(l.model || '-')}</span>
        <span class="ai-log-meta">图${l.images || 0} · token ${l.totalTokens || 0} · ${l.durationMs || 0}ms</span>
        ${l.ok ? '' : `<span class="ai-log-err">${esc(l.error || '失败')}</span>`}
      </div>`).join('');
    /* v4.2.0 需求 3：日志只显示**本月**（服务端按自然月过滤），跨月自动清空；
       顶部同时给出本月次数与 token 总额，和输入框下方那行口径一致。 */
    return `
      <div class="ai-logs">
        <div class="ai-logs-sum">
          <b>${esc(q.month || '本月')}</b> 已用 <b>${Number(q.used) || 0}</b> 次 ·
          消耗 <b>${Number(q.tokens) || 0}</b> token
        </div>
        ${rows || '<div class="empty" style="padding:10px"><span class="em"><span class="ico ico-file-text" aria-hidden="true"></span></span></div>'}
        ${logs.length ? `<div class="sec-note"><small>本月最近 ${logs.length} 条（新的在上）</small></div>` : ''}
      </div>`;
  }

  /**
   * v4.15.0 需求 2/3：原来的「记账设置」页签（三块折叠）拆开搬进「我的」——
   *   · 账单推送设置 → 「消息推送设置」里的「记账推送」（需求 3，含运行状态）
   *   · AI 参数配置  → 「AI 参数设置」（仅管理员，需求 2）
   *   · 分类与预算   → 「记账分类与预算」（需求 2）
   * 记账页从此只有「记账 / 明细 / 统计」三个页签，不再有独立设置入口。
   * 三块共用的取值逻辑收在 billSetCtx() 里，避免三份各自去解析 state.billMeta。
   */
  function billSetCtx() {
    const m = state.billMeta || {};
    const r = m.reports || {};          // 非管理员这里是 null → 用 {} 兜底
    const st = r.status || {};
    const budgets = m.budgets || [];
    const bmap = new Map(budgets.map((b) => [b.category, Number(b.amountCents) || 0]));
    const fmtAt = (iso) => {
      if (!iso) return '尚未发送';
      const d = new Date(iso);
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ` +
        `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    };
    return { m, r, st, budgets, bmap, fmtAt };
  }

  /** 「记账推送」在「我的」里的摘要（折叠头右侧 / 消息提醒行内共用） */
  function billPushSummary() {
    const { r } = billSetCtx();
    if (!r || r.reportsEnabled === undefined) return '以管理员设置为准';
    return r.reportsEnabled === false
      ? '日报已关闭'
      : `每天 ${esc(r.dailyTime || '21:00')} 推送${r.monthlyReport ? ' · 月初月报' : ''}`;
  }

  /* ★ v6.4.0 需求 2：三处「推送方式」下拉（待办提醒 / 内容通知 / 记账推送）
     只列**系统已启用且配置齐全**的通道，避免选一条根本发不出去的渠道。
     原来这里写死四条（wecom / feishu / dingtalk / mail），家里只开了邮件时
     成员照样能选企微 —— 选完才发现收不到，还看不出为什么。
     数据源统一到 pushOptions()（= /api/me 里 push_channels 中 enabled 的那几条）。

     ★ 正在用、后来被管理员关掉的那条仍留在列表里并标「（未启用）」：
       直接摘掉会让下拉静默跳到第一项，用户会以为自己的设置被改了。 */
  function catChannelValues(cur) {
    const opts = pushOptions();
    if (cur && opts.indexOf(cur) < 0) opts.push(cur);
    return opts;
  }

  /** 三处渠道下拉共用的 <option> 列表（cur = 当前值） */
  function catChannelOptions(cur) {
    return catChannelValues(cur).map((v) => {
      const off = channelConfigured(v) ? '' : '（未启用）';
      /* 库里的老值（auto / both，v4.28.3 已下线）没有中文名，原样显示，别写成 undefined */
      return `<option value="${v}"${cur === v ? ' selected' : ''}>${esc(PUSH_LABEL[v] || v)}${off}</option>`;
    }).join('');
  }

  /** 一条通道都没启用时的提示 —— 否则下拉里只剩「跟随系统」，看不出是没得选还是没配好 */
  function catChannelNote() {
    return pushOptions().length ? ''
      : '<small class="field-hint">家里还没启用任何推送渠道，先到「推送配置」里开启一条。</small>';
  }
  /** 我在「记账」这一类上单独指定的通道；'' = 跟随全局 */
  function billChannelOf() {
    const v = String((state.prefs || {}).channel_bill || '');
    return v && PUSH_LABEL[v] ? v : '';
  }

  function billChannelSummary(me) {
    const v = billChannelOf();
    return v
      ? `我：${PUSH_LABEL[v]}`
      : `我：跟随推送方式（${PUSH_LABEL[pushChannelOf(me)] || '企业微信'}）`;
  }

  /** 记账渠道下拉（管理员弹窗与成员弹窗共用一份） */
  function billChannelSel() {
    const cur = billChannelOf();
    return `
      <label class="field field-sm"><span>记账推送渠道</span>
        <select data-act="bill-channel">
          <option value=""${!cur ? ' selected' : ''}>跟随推送方式设置（首选 ${esc(PUSH_LABEL[pushChannelOf(state.me)] || '企业微信')}）</option>
          ${catChannelOptions(cur)}
        </select>${catChannelNote()}</label>`;
  }

  /**
   * v4.25.0 需求 4：管理员弹窗里的「我自己收到的这一类走哪条通道」。
   * 管理员在「待办提醒 / 内容通知」里改的是**全家默认**，跟他自己收不收、走哪条通道是两件事，
   * 所以这里单独一块、写个人偏好（user_prefs），改一个下拉即时生效。
   */
  function myChannelSelect(kind) {
    const key = kind === 'notify' ? 'channel_notify' : 'channel_todo';
    const cur = String((state.prefs || {})[key] || '');
    return `
      <!-- v4.28.11 需求 6：原来那句「我自己收到的待办提醒走哪条通道（个人偏好，留空跟随…；只影响你自己）」
           一长串，读者要先解析主语才知道这是「这一类的个人通道」。四个字就够。 -->
      <label class="field field-sm"><span>我的推送方式</span>
        <select data-act="my-channel" data-kind="${kind === 'notify' ? 'notify' : 'todo'}">
          <option value=""${!cur ? ' selected' : ''}>跟随推送方式设置（首选 ${esc(PUSH_LABEL[pushChannelOf(state.me)] || '企业微信')}）</option>
          ${catChannelOptions(cur)}
        </select>${catChannelNote()}</label>`;
  }

  /** 成员也能改自己的「记账推送渠道」——报表设置那一堆仍只有管理员能改 */
  function openBillChannelForm() {
    openModal({
      title: '记账推送',
      body: `${billChannelSel()}
        <div class="note-box">
          日报 / 月报按<b>每个人</b>的通道各发一份：只影响你自己收到的汇总消息，
          不改别人的，也不影响待办提醒与内容通知（那两类在「待办提醒 / 内容通知」里单独设）。
          留空 = 跟着「推送方式」走，改了这里只对这一类生效。
        </div>
        <div class="note-box">报表的发送时间、是否附带待办等由管理员统一设置。</div>`,
      foot: `<button type="button" class="btn-ghost" data-act="modal-close">关闭</button>
        <button type="button" class="btn-primary" data-act="bill-channel-save">保存</button>`,
    });
  }

  async function saveBillChannel() {
    const sel = document.querySelector('#modal-layer [data-act="bill-channel"]');
    const val = sel ? String(sel.value || '') : '';
    try {
      const out = await api('/api/prefs', { method: 'POST', body: { channel_bill: val } });
      state.prefs = out.prefs || state.prefs;
      toast(val ? `记账推送已改为「${PUSH_LABEL[val]}」` : '记账推送已改为跟随推送方式', 'ok');
      closeModal();
      render();
    } catch (err) { toast(err.message || '保存失败', 'err'); }
  }

  /**
   * 记账推送的设置表单（v4.14.0 起不再有「推送方式」，通道统一在「推送方式」那行选）。
   * v4.16.0 需求 1：整块从「我的」内联搬进**弹窗**，与待办提醒 / 内容通知一致；
   * 需求 2：「额外抄送 UserID」配置已下线 —— 企业微信收件人只看账号映射 + 各自推送方式，
   *   这里只保留一条投递状态说明，不再提供可配置字段。
   */
  function billPushBodyHtml() {
    const { r, st, fmtAt } = billSetCtx();
    const attachOn = st.attachTodo !== false;
    /* v4.28.12：整块「企业微信收件人」按需求删掉了（小标题 + 按账号映射投递 + 去映射按钮）。
       报表到底发给谁，仍然由每个人自己的「首选 + 兜底」决定，不需要在这里再交代一遍。 */
    return `
        ${billChannelSel()}
        <div class="row-list">
          <div class="row"><div class="r-label"><b>每日日报</b></div>
            <button type="button" class="btn-soft btn-sm" data-act="bill-reports-toggle">${r.reportsEnabled ? '已开启 · 点此关闭' : '已关闭 · 点此开启'}</button></div>
          <div class="row"><div class="r-label"><b>推送时间</b></div>
            <input type="time" class="inp-compact" data-act="bill-daily-time" value="${esc(r.dailyTime || '21:00')}"></div>
          <div class="row row-stack"><div class="r-label"><b>日报口径</b></div>
            <div class="segmented seg-wrap" data-act="bill-report-when">
              <button type="button" data-val="same_day" class="${r.reportWhen === 'same_day' ? 'on' : ''}">当天发当天</button>
              <button type="button" data-val="next_day" class="${r.reportWhen !== 'same_day' ? 'on' : ''}">第二天发前一天</button>
            </div></div>
          <div class="row"><div class="r-label"><b>月初月报</b></div>
            <button type="button" class="btn-soft btn-sm" data-act="bill-monthly-toggle">${r.monthlyReport ? '已开启 · 点此关闭' : '已关闭 · 点此开启'}</button></div>
          <div class="row row-stack"><div class="r-label"><b>是否附带待办</b></div>
            <label class="check-line"><input type="checkbox" data-act="bill-attach-todo"${attachOn ? ' checked' : ''}>
              <span>随日报 / 月报附上待办</span></label></div>
          <div class="row"><div class="r-label"><b>上次发送</b>
            <small>${esc(fmtAt(st.at))} · ${esc(st.result || '尚无记录')}${
              st.errors && st.errors.length ? ` · <span class="warn-text">${esc(st.errors[0])}</span>` : ''}</small></div>
            <button type="button" class="btn-ghost btn-sm" data-act="bill-report-test">试发</button></div>
        </div>
        <!-- v5.6.1 需求 3：运行状态从「我的」页搬到对应设置项的消息模板上方 -->
        ${billPushStatusBlock(state.settings)}
        ${msgTplBlock('bill')}`;
  }

    /* —— ② AI 参数配置（沿用原来的「截图识别」整块，v4.15.0 搬进「我的」）—— */
  function billAiBodyHtml() {
    const { m, r } = billSetCtx();
    const ai = (r.ocr && r.ocr.ai) || {};
    /* ★ v4.3.2 需求 2：「自定义提示词」输入框预填**内置默认内容**。
       为什么预填而不是留空：留空时框里什么都没有，用户根本不知道内置的口径是什么，
       想微调也无从下手（只能从零写，写完还不知道对不对）。
       另外把这份默认模板另存一份到 textarea 的 data-def 上 ——
       「恢复默认」按钮直接拿它还原，不必再往返一次服务端（离线也点得动）。
       promptVal 的取值顺序：管理员存过的自定义 → 内置默认模板。 */
    const defPrompt = String(ai.defaultPrompt || '');
    const promptVal = String(ai.promptCustom || '').trim() ? String(ai.promptCustom) : defPrompt;
    const curModel = r.currentModel || {};
    const aiOpen = !!state.billAiParamsOpen;
    const q = m.quota || {};
    /* v4.28.11（图 4 / 图 8）：说明文字整体让位给控件本身 ——
       没有 hint 时连 <small> 都不渲染，免得留下一条空行把行高撑开。 */
    const rowHint = (hint) => (hint ? `<small>${hint}</small>` : '');
    const rowNum = (key, label, hint, val, min, max, step) => `
          <div class="row"><div class="r-label"><b>${label}</b>${rowHint(hint)}</div>
            <input type="number" class="inp-compact" min="${min}" max="${max}"${step ? ` step="${step}"` : ''} inputmode="decimal"
                   data-mk="${key}" value="${esc(String(val))}"></div>`;
    const rowCheck = (key, label, hint, on) => `
          <div class="row"><div class="r-label"><b>${label}</b>${rowHint(hint)}</div>
            <input type="checkbox" data-mk="${key}"${on ? ' checked' : ''}></div>`;
    const rowSel = (key, label, hint, val) => `
          <div class="row"><div class="r-label"><b>${label}</b>${rowHint(hint)}</div>
            <select class="inp-compact" data-mk="${key}">
              <option value="auto"${val !== 'strict' ? ' selected' : ''}>自动新建</option>
              <option value="strict"${val === 'strict' ? ' selected' : ''}>只用现有（归「其他」）</option>
            </select></div>`;

    return `
        <div class="row-list">
          <div class="row"><div class="r-label"><b>AI 功能</b></div>
            <button type="button" class="btn-soft btn-sm" data-act="bill-ai-toggle">${r.aiEnabled ? '已开启 · 点此停用' : '已停用 · 点此开启'}</button></div>
          <div class="row"><div class="r-label"><b>本月用量</b>
            <small>${q.used || 0} / ${q.limit || 1000} 次 · ${q.tokens || 0} token${
              q.warn ? ' · <span class="warn-text">快到上限</span>' : ''}${
              q.exhausted ? ' · <span class="warn-text">已用完</span>' : ''}</small></div>
            <input type="number" class="inp-compact" min="1" max="1000000" inputmode="numeric"
                   data-act="bill-ai-limit" value="${esc(String(r.aiMonthlyLimit || 1000))}" title="月度额度上限"></div>
          <div class="row"><div class="r-label"><b>调用日志</b></div>
            <div class="row-ops">
              <button type="button" class="btn-ghost btn-sm" data-act="bill-ai-logs-open"${state.billAiLogs ? ' disabled' : ''}>展开</button>
              <button type="button" class="btn-ghost btn-sm" data-act="bill-ai-logs-close"${state.billAiLogs ? '' : ' disabled'}>收起</button>
            </div></div>
        </div>
        ${state.billAiLogs ? billAiLogsHtml() : ''}
        <!-- v4.24.0 需求 1：通用平台三件套（接口地址 + API Key + 模型 ID），
             不再限定任何一家服务商 —— 凡提供 OpenAI 兼容端点的平台都能填。 -->
        <label class="field fld"><input class="fld-inp" type="text" data-mk="aiBaseUrl" maxlength="300"
                 value="${esc(r.aiBaseUrl || '')}" placeholder="例如 https://api.openai.com/v1"><span class="flab">接口地址</span><small class="field-hint">（OpenAI 兼容端点，以 /v1 结尾）</small></label>
        <label class="field fld"><input class="fld-inp" type="password" data-mk="aiKey" placeholder="${r.hasAiKey ? `已保存（尾号 ${esc(r.aiKeyTail || '****')}），留空不改` : '在你使用的 AI 平台控制台创建'}"><span class="flab">APIKey</span></label>
        <label class="field fld"><input class="fld-inp" type="text" data-mk="aiVlModel" maxlength="64"
                 value="${esc(r.aiVlModel || '')}" placeholder="例如 gpt-4o-mini、gemini-2.5-flash、glm-4v-flash"><span class="flab">模型ID</span><small class="field-hint">（须支持图片输入；与你填的平台匹配）</small></label>
        ${r.aiLegacy ? '<div class="note-box">检测到密钥仍保存在旧版「千问」配置里，识别照常可用。建议把上面三项重新填一遍保存，完成迁移。</div>' : ''}
        
        <!-- v4.3.1 需求 6：识别参数默认收拢，点标题展开 / 再点收拢（交互同「周期提醒」）。
             控件始终在 DOM 里（只是 hidden），保存时不会因为「没展开」把参数写回默认值。 -->
        <div class="ai-params${aiOpen ? ' open' : ''}">
          <button type="button" class="repeat-toggle" data-act="bill-ai-params-toggle" aria-expanded="${aiOpen ? 'true' : 'false'}">
            <span class="section-title">识别参数<span class="count-pill">${aiOpen ? '可调' : '极速档'}</span></span>
            <span class="repeat-caret">${aiOpen ? '收起' : '展开'}<i>${aiOpen ? '⌃' : '⌄'}</i></span>
          </button>
          <div class="row-list ai-params-body${aiOpen ? '' : ' hidden'}">
            <!-- v4.25.0 需求 3：思考模式 / 思考预算 / 最大输出 / 采样温度 四项已下线。
                 它们不是「各有偏好」而是「有唯一正确答案」：关思考、短输出、温度 0。
                 留着开关只会出现「有人把思考打开 ⇒ 一次识别 30 秒」。 -->
            ${rowNum('aiTimeoutS', '超时（秒）', '', Math.round((ai.timeoutMs || 60000) / 1000), 5, 300)}
            ${rowNum('aiRetry', '失败重试', '', ai.retry == null ? 1 : ai.retry, 0, 3)}
            ${rowCheck('aiFallback', '模型不可用时自动换默认模型', '', ai.fallback !== false)}
            ${rowSel('aiCategoryMode', '新分类的处理', '', ai.categoryMode)}
            ${rowCheck('aiImgCompress', '上传前压缩图片', '', ai.imgCompress !== false)}
            ${rowNum('aiImgEdge', '图片长边', '640–2400 像素', ai.imgEdge || 1024, 640, 2400)}
            ${rowNum('aiImgQuality', '图片质量', '0.4–0.95，越低体积越小', ai.imgQuality == null ? 0.7 : ai.imgQuality, 0.4, 0.95, 0.05)}
            ${rowNum('aiImgKb', '目标体积', '超过就继续降画质（KB）', ai.imgKb || 480, 200, 4000)}
            ${rowNum('aiCatHint', '提示词里的分类条数', '', ai.catHint == null ? 8 : ai.catHint, 0, 40)}
          </div>
          <label class="field ai-prompt-field"><span>自定义提示词<span class="field-hint">（已预填内置内容；支持 {today} 与 {categories}）</span></span>
            <textarea data-mk="aiPromptCustom" maxlength="2000" rows="5" data-def="${esc(defPrompt)}"
                      placeholder="留空即用内置默认">${esc(promptVal)}</textarea>
            <div class="ai-prompt-ops">
              <button type="button" class="btn-ghost btn-sm" data-act="bill-prompt-reset">恢复默认</button>
            </div></label>
        </div>

        <div class="status-ops">
          <button type="button" class="btn-primary btn-sm" data-act="bill-save-ai">保存</button>
          ${r.hasAiKey ? '<button type="button" class="btn-ghost btn-sm" data-act="bill-clear-ai">清空密钥</button>' : ''}
          <span class="status-hint">密钥只存在你的服务器上</span>
        </div>`;
  }

  /** AI 参数在「我的」折叠头的摘要 */
  function billAiSummary() {
    const { m, r } = billSetCtx();
    if (!r || r.aiEnabled === undefined) return '仅管理员可配置';
    if (r.aiEnabled === false) return 'AI 已停用';
    return m.ocrConfigured ? `已配置 · ${r.aiVlModel || '默认模型'}` : '未配置密钥';
  }

  /** v5.6.1：公共账本管理（仅管理员）。
   *  管理员可建多个账本，每个账本单独设置可见人员：
   *  · 管理员自己的账自动计入每个账本；
   *  · 被设为可见的成员：他的全部账自动汇总进账本，他也能查看这个账本；
   *  · 未被选中的成员仍然只能看到自己的账。 */
  function billLedgersHtml() {
    const ledgers = (state.billMeta && state.billMeta.ledgers) || [];
    const nameOf = (id) => {
      const m = (state.members || []).find((x) => Number(x.id) === Number(id));
      return m ? (m.display_name || m.username || `#${id}`) : `#${id}`;
    };
    const rows = ledgers.map((l) => `
      <div class="row">
        <div class="r-label"><b>${esc(l.name)}</b>
          <small>可见人员：${l.visibleTo.length ? l.visibleTo.map(nameOf).map(esc).join('、') : '还没有设置'}（管理员自动计入）</small></div>
        <span class="bk-acts">
          <button type="button" class="btn-ghost btn-sm" data-act="bill-ledger-edit" data-id="${l.id}">编辑</button>
          <button type="button" class="btn-ghost btn-sm" data-act="bill-ledger-del" data-id="${l.id}">删除</button>
        </span>
      </div>`).join('');
    return `
        <div class="sub-head cat-rules-head"><span>公共账本</span>
          <button type="button" class="btn-ghost btn-sm" data-act="bill-ledger-new">新建账本</button></div>
        <div class="row-list bill-ledgers">
          ${rows || '<div class="empty" style="padding:12px 0"><span class="em"><span class="ico ico-wallet" aria-hidden="true"></span></span>还没有公共账本；新建后设置可见人员，对方的账会自动汇总进来</div>'}
        </div>`;
  }

  function openBillLedgerForm(id) {
    const ledgers = (state.billMeta && state.billMeta.ledgers) || [];
    const l = id ? ledgers.find((x) => Number(x.id) === Number(id)) : null;
    if (id && !l) { toast('这个公共账本不存在了', 'err'); return; }
    const members = activeMembers().filter((m) => Number(m.id) !== Number(state.me.id));
    openModal({
      title: l ? '编辑公共账本' : '新建公共账本',
      body: `
        <label class="field fld"><input class="fld-inp" type="text" data-mk="ledgerName" maxlength="20"
          value="${esc(l ? l.name : '')}" placeholder="例如：家庭公共账本"><span class="flab">账本名称</span></label>
        <div class="field"><span>可见人员<span class="field-hint">（被选中的人记的账自动接入本账本，Ta 也能查看本账本）</span></span>
          <div class="kind-grid ledger-mems">
            ${members.length
              ? members.map((m) => `<label class="check-line"><input type="checkbox" data-ledger-mem value="${m.id}"${l && (l.visibleTo || []).map(Number).includes(Number(m.id)) ? ' checked' : ''}><span>${esc(m.display_name || m.username)}</span></label>`).join('')
              : '<span class="field-hint">还没有其他家庭成员</span>'}
          </div>
        </div>
        <div class="note-box">管理员自己的账自动计入每个公共账本；未被选中的成员仍然只能看到自己的账。</div>`,
      foot: `<button type="button" class="btn-ghost" data-act="modal-close">取消</button>
        <button type="button" class="btn-primary" data-act="bill-ledger-save" data-id="${l ? l.id : ''}">保存</button>`,
    });
  }

  async function saveBillLedger(id) {
    const name = String(modalValue('ledgerName') || '').trim();
    if (!name) { toast('请填写公共账本名称', 'err'); return; }
    const visibleTo = $$('#modal-layer [data-ledger-mem]').filter((x) => x.checked).map((x) => Number(x.value));
    try {
      if (id) {
        await api('/api/bills/ledgers/' + encodeURIComponent(id), { method: 'PATCH', body: { name, visibleTo } });
      } else {
        await api('/api/bills/ledgers', { method: 'POST', body: { name, visibleTo } });
      }
      closeModal();
      await refreshBills();
      render();
      toast(id ? '公共账本已保存' : '公共账本已建立', 'ok');
    } catch (err) { toast(err.message || '保存失败', 'err'); }
  }

  async function deleteBillLedger(id) {
    const ledgers = (state.billMeta && state.billMeta.ledgers) || [];
    const l = ledgers.find((x) => Number(x.id) === Number(id));
    if (!l) return;
    if (!window.confirm(`删除公共账本「${l.name}」？\n只删除账本本身，所有账单仍保留在各自记账人名下。`)) return;
    try {
      await api('/api/bills/ledgers/' + encodeURIComponent(id), { method: 'DELETE' });
      if (String(state.billScope) === String(id)) {
        state.billScope = 'mine';
        await refreshBillList();
      }
      await refreshBills();
      render();
      toast('公共账本已删除', 'ok');
    } catch (err) { toast(err.message || '删除失败', 'err'); }
  }

  /* —— ③ 分类与预算 ——
     v4.12.0 需求 7：页面**只展示已设预算的分类**，没设预算的统一收进下拉框；
     选中下拉里的一项 → 立刻出现一行可填的预算（填完保存即写入）。 */
  function billCatBodyHtml() {
    const { bmap } = billSetCtx();
    const cats = billCats('expense');
    const withBudget = cats.filter((c) => bmap.has(c));
    const noBudget = cats.filter((c) => !bmap.has(c));
    const pick = state.billBudgetPick && noBudget.includes(state.billBudgetPick) ? state.billBudgetPick : '';
    /* v5.6.3：预置分类也允许删除（「其他」是兜底分类保留）—— 删按钮 / 长按删除对两者一视同仁 */
    const budgetRow = (c, cents) => {
      const canDel = c !== '其他';
      return `
      <div class="budget-row"${canDel ? ` data-longpress="bill-cat-del" data-kind="expense" data-cat="${esc(c)}"` : ''}>
        <span class="bg-name">${esc(c)}${isDefaultCat(c) ? '' : '<i class="bg-tag">自定义</i>'}</span>
        <input type="text" class="cm-budget" placeholder="预算" value="${cents == null ? '' : esc(fmtYuan(cents))}"
               data-act="bill-budget" data-cat="${esc(c)}" inputmode="decimal">
        <span class="bg-unit">元/月</span>
        ${canDel ? `<button type="button" class="btn-ghost btn-sm bg-del" data-act="bill-cat-del"
          data-kind="expense" data-cat="${esc(c)}" title="删除这个分类">删</button>` : ''}
      </div>`;
    };
    /* v5.6.3 需求 2：原来预算 / 公共账本 / 分类规则三件事挤在同一个折叠里没有边界 ——
       现在拆成三块（预算 / 公共账本 / 自动识别分类规则），每块一个标题、块间用分隔线断开。 */
    return `
        <div class="cat-block" data-cat-block="budget">
          <div class="sub-head cat-rules-head"><span>预算</span><span class="cat-block-sub">月度预算 · 支出分类</span></div>
          <div class="budget-list">
            ${withBudget.length
              ? withBudget.map((c) => budgetRow(c, bmap.get(c))).join('')
              : '<div class="empty" style="padding:14px 0"><span class="em"><span class="ico ico-wallet" aria-hidden="true"></span></span>还没有设置任何预算</div>'}
            ${pick ? budgetRow(pick, null) : ''}
          </div>
          <div class="budget-add">
            <select class="inp-compact oi-cat" data-act="bill-budget-pick">
              <option value="">＋ 给某个分类设预算</option>
              ${noBudget.map((c) => `<option value="${esc(c)}"${pick === c ? ' selected' : ''}>${esc(c)}</option>`).join('')}
            </select>
          </div>
          <div class="cm-add">
            <input type="text" maxlength="12" placeholder="新增支出分类" data-mk="newcat-expense">
            <button type="button" class="btn-ghost btn-sm" data-act="bill-cat-add" data-kind="expense">添加</button>
          </div>
          <!-- v4.18.0 需求 1：「保存预算」紧挨着预算行与新增分类 -->
          <div class="status-ops">
            <button type="button" class="btn-primary btn-sm" data-act="bill-save-budgets">保存预算</button>
          </div>
        </div>
        ${state.me && state.me.is_admin ? `<div class="cat-block" data-cat-block="ledgers">${billLedgersHtml()}</div>` : ''}
        ${state.me && state.me.is_admin ? `<div class="cat-block" data-cat-block="rules">${billCatRulesHtml()}</div>` : ''}`;
  }

  /* v4.17.0 需求 5：自动识别分类规则 —— 用户可维护的「关键词 → 分类」。
     一句话记账 / 截图识别 / AI 结果归一三处共用；内置关键词表仍在，用户规则优先。
     v4.18.0 需求 2：内置规则**默认预置**（没存过自定义规则就以内置表为准），
     「恢复默认」一键还原成内置表。

     ★ v6.4.0 需求 3：关键词一多，一整块 textarea 就没法看了 ——
       十几条「餐饮：饭、餐、吃、早饭、午饭、加班餐…」挤在一个十行的框里，
       想看某条规则里到底有哪些词，只能通读全文。
       现在默认是**标签墙**：一条规则一张小卡（分类名 + 词数 + 删整条），
       关键词是一排可点掉的胶囊；加词走底部一条「分类 + 关键词」输入条，
       分类可点选已有、也可直接打新名字，关键词一次能填多个。
       要整段粘贴 / 大改时点右上「批量编辑」切回原来那个 textarea，
       格式、保存链路、恢复默认都还在那儿（服务端两种入参都认）。 */

  /** 内置规则原文（「餐饮：饭、餐、吃」）→ [{cat,kws}] —— 只给界面读，不做校验 */
  function parseCatRulesText(text) {
    return String(text || '').split('\n').map((line) => line.trim()).filter(Boolean)
      .map((line) => {
        const i = line.search(/[:：]/);
        if (i < 0) return null;
        return {
          cat: line.slice(0, i).trim(),
          kws: line.slice(i + 1).split(/[、,，;；\s]+/).map((w) => w.trim()).filter(Boolean),
        };
      })
      .filter((r) => r && r.cat && r.kws.length);
  }

  /** 规则数组 → 原文（批量编辑框的初始内容） */
  function catRulesText(rules) {
    return (rules || []).map((r) => `${r.cat}：${(r.kws || []).join('、')}`).join('\n');
  }

  /** 界面上正在生效的那份规则：服务端有就用服务端，没有就用内置表 */
  function catRulesOf() {
    const rep = (state.billMeta && state.billMeta.reports) || {};
    const rules = rep.catRules || [];
    if (rules.length) return rules;
    return parseCatRulesText(rep.catRulesBuiltin || '');
  }

  /** 存整份规则：数组直接交给服务端（parseCatRules 认数组），成功后重新拉一次 */
  async function saveCatRules(arr, okMsg) {
    try {
      await api('/api/bills/settings', { method: 'POST', body: { catRules: arr } });
      await refreshBills();
      render();
      toast(okMsg || '分类规则已保存', 'ok');
    } catch (err) { toast(err.message || '保存规则失败', 'err'); }
  }

  /** 一条规则一张小卡：分类名 + 词数 + 删整条 + 一排可删的关键词胶囊 */
  function catRuleRowHtml(r) {
    const kws = (r.kws || []).map((w) => `<span class="kw-pill">${esc(w)}<button type="button"
      class="kw-x" data-act="cat-kw-del" data-cat="${esc(r.cat)}" data-kw="${esc(w)}"
      title="删掉「${esc(w)}」" aria-label="删掉关键词 ${esc(w)}">×</button></span>`).join('');
    return `
        <div class="cat-rule">
          <div class="cat-rule-head">
            <b>${esc(r.cat)}</b>
            <span class="cat-rule-n">${(r.kws || []).length} 个词</span>
            <button type="button" class="btn-icon cat-rule-del" data-act="cat-rule-del"
              data-cat="${esc(r.cat)}" title="删掉这条规则" aria-label="删掉「${esc(r.cat)}」这条规则"><span class="ico ico-trash" aria-hidden="true"></span></button>
          </div>
          <div class="cat-kws">${kws}</div>
        </div>`;
  }

  /** v5.6.3 需求 2：近 180 天账单分析结果面板（未使用分类 / 「其他」里重复出现的备注） */
  function billInsightHtml() {
    const ins = state.billInsight;
    if (!ins) return '';
    const unused = Array.isArray(ins.unused) ? ins.unused : [];
    const notes = Array.isArray(ins.otherNotes) ? ins.otherNotes : [];
    const cats = allBillCats();
    const days = Number(ins.days) || 180;
    const rowUnused = (c) => `
          <div class="ci-row" data-cat="${esc(c.name)}">
            <div class="ci-main"><b class="ci-note">${esc(c.name)}</b>
              <span class="ci-sub">${c.isDefault ? '预置分类' : '自定义分类'} · 近 ${days} 天 0 笔${c.deletable ? '' : ' · 兜底分类保留'}</span></div>
            ${c.deletable
              ? `<button type="button" class="btn-ghost btn-sm ci-del" data-act="bill-insight-del-cat" data-cat="${esc(c.name)}">删除分类</button>`
              : '<span class="ci-keep">不可删除</span>'}
          </div>`;
    /* v5.6.4：一组相似备注合并展示 —— 标题是提炼出的共同关键词，下面列出组内各备注与次数 */
    const rowNote = (x) => {
      const intro = Array.isArray(x.notes) ? x.notes : [];
      const showVars = intro.length > 1 || (intro.length === 1 && intro[0].note !== x.keyword);
      return `
          <div class="ci-row ci-row-note" data-keyword="${esc(x.keyword)}">
            <div class="ci-main"><b class="ci-note">${esc(x.keyword)}</b>
              <span class="ci-sub">出现 ${Number(x.count) || 0} 次 · 合计 ¥${fmtYuan(x.totalCents)}${x.lastOn ? ` · 最近 ${esc(x.lastOn)}` : ''}</span>
              ${showVars ? `<div class="ci-vars">${intro.map((v) => `<span class="ci-var">${esc(v.note)}<i>×${Number(v.count) || 0}</i></span>`).join('')}</div>` : ''}</div>
            <div class="ci-ops">
              <select class="inp-compact ci-cat" data-act="bill-insight-cat" aria-label="选择要加入的分类">
                <option value="">选分类…</option>
                ${cats.map((c) => `<option value="${esc(c)}">${esc(c)}</option>`).join('')}
              </select>
              <button type="button" class="btn-primary btn-sm" data-act="bill-insight-add" data-keyword="${esc(x.keyword)}"
                title="把「${esc(x.keyword)}」加入所选分类的识别关键词">加入规则</button>
            </div>
          </div>`;
    };
    return `
        <div class="cat-insight" aria-live="polite">
          <div class="ci-head">
            <span class="ci-range">分析区间 ${esc(ins.from || '')} ~ ${esc(ins.to || '')} · 共 ${Number(ins.billCount) || 0} 笔支出</span>
          </div>
          <div class="ci-sec">
            <div class="ci-sec-t"><b>① 未使用的分类</b><span class="ci-count">${unused.length}</span>
              <small>近 ${days} 天没有记过账，建议删除</small></div>
            ${unused.length ? unused.map(rowUnused).join('') : '<div class="ci-empty">近 180 天每个分类都有在用，没有可清理的。</div>'}
          </div>
          <div class="ci-sec">
            <div class="ci-sec-t"><b>② 「其他」里多次出现的备注</b><span class="ci-count">${notes.length}</span>
              <small>相似备注（去掉金额/标点空格后相同或互相包含）合计 ≥3 次，选中分类点「加入规则」即自动提炼共同关键词</small></div>
            ${notes.length ? notes.map(rowNote).join('') : '<div class="ci-empty">「其他」里没有相似备注合计 ≥3 次的记录。</div>'}
          </div>
        </div>`;
  }

  /** v5.6.3：调服务端分析近 180 天账单（仅管理员） */
  async function runBillInsight() {
    try {
      const out = await api('/api/bills/insight?days=180');
      state.billInsight = out;
      render();
      const nUnused = (out.unused || []).length;
      const nNotes = (out.otherNotes || []).length;
      toast(`分析完成：${nUnused} 个未使用分类 · ${nNotes} 条备注建议`, 'ok');
    } catch (err) {
      toast((err && err.message) || '分析失败', 'err');
    }
  }

  /** v5.6.3：删除分析出来的未使用分类（预置分类也可删；服务端会拦「其他」） */
  async function deleteInsightCategory(name) {
    const cat = String(name || '').trim();
    if (!cat) return;
    if (!window.confirm(`确定删除未使用的分类「${cat}」吗？\n\n该分类下更早的账单会移到第一个分类，相关预算也会一并清掉。`)) return;
    try {
      const out = await api('/api/bills/categories/delete', { method: 'POST', body: { kind: 'expense', name: cat } });
      state.billMeta.categories = out.categories;
      if (state.billInsight) {
        state.billInsight.unused = (state.billInsight.unused || []).filter((x) => x.name !== cat);
      }
      if (state.billBudgetPick === cat) state.billBudgetPick = '';
      await refreshBills();
      render();
      toast(`已删除分类「${cat}」${out.moved ? `（${out.moved} 笔旧账已转到别的分类）` : ''}`, 'ok');
    } catch (err) {
      toast((err && err.message) || '删除失败', 'err');
    }
  }

  /** v5.6.4：把分析出来的「其他」相似备注组，按管理员选的分类把共同关键词加入自动识别规则 */
  async function addInsightNoteRule(btn) {
    const keyword = String((btn && btn.dataset && btn.dataset.keyword) || '').trim();
    const row = btn && btn.closest ? btn.closest('.ci-row') : null;
    const sel = row ? row.querySelector('[data-act="bill-insight-cat"]') : null;
    const cat = String((sel && sel.value) || '').trim();
    if (!keyword) return;
    if (!cat) {
      toast('先给这条备注选一个分类', 'err');
      if (sel && sel.focus) sel.focus();
      return;
    }
    const next = catRulesOf().map((r) => ({ cat: r.cat, kws: (r.kws || []).slice() }));
    let rule = next.find((r) => r.cat === cat);
    if (!rule) {
      if (next.length >= 50) { toast('分类规则最多 50 条', 'err'); return; }
      rule = { cat, kws: [] };
      next.push(rule);
    }
    if (rule.kws.indexOf(keyword) < 0) rule.kws.push(keyword);
    await saveCatRules(next, `已把「${keyword}」加入「${cat}」的识别关键词`);
    if (state.billInsight) {
      state.billInsight.otherNotes = (state.billInsight.otherNotes || []).filter((x) => x.keyword !== keyword);
      render();
    }
  }

  function billCatRulesHtml() {
    const rules = catRulesOf();
    const kwTotal = rules.reduce((n, r) => n + (r.kws || []).length, 0);
    const batch = !!state.catRulesBatch;
    const head = `
        <div class="sub-head cat-rules-head"><span>自动识别分类规则</span>
          <button type="button" class="btn-ghost btn-sm" data-act="bill-cat-rules-mode">${batch ? '标签查看' : '批量编辑'}</button></div>`;

    /* 批量模式：就是原来那个 textarea（格式 / 保存 / 恢复默认一字未改） */
    if (batch) {
      return `${head}
        <div class="row row-stack"><div class="r-label"><b>关键词 → 分类</b>
          <!-- v4.28.11（图 9）：原来那三行说明删掉，只留一行「怎么写」——
               格式不写用户没法填，其它（预置了什么、什么时候生效、兜底逻辑）都属于说明书。 -->
          <small>每行一条：分类：关键词1、关键词2（最多 50 条）</small></div>
          <textarea data-mk="cat-rules" rows="12" data-min-h="0" autocomplete="off"
            placeholder="餐饮：饭、餐、吃…">${esc(catRulesText(rules))}</textarea></div>
        <div class="status-ops">
          <button type="button" class="btn-ghost btn-sm" data-act="bill-cat-rules-save">保存规则</button>
          <button type="button" class="btn-ghost btn-sm" data-act="bill-cat-rules-reset">恢复默认</button>
        </div>`;
    }

    /* 标签模式：一行汇总 + 近 180 天账单分析 + 每类一张小卡 + 底部一个加词条 */
    return `${head}
        <div class="cat-rules-sum">${rules.length} 条规则 · ${kwTotal} 个关键词</div>
        <div class="cat-insight-bar">
          <div class="ci-bar-text"><b>账单分析</b>
            <span>从近 180 天账单里找：没用过的分类、「其他」里反复出现的备注（相似写法也归到一起）</span></div>
          <button type="button" class="btn-ghost btn-sm" data-act="bill-insight-run">${state.billInsight ? '重新分析' : '一键分析近 180 天账单'}</button>
        </div>
        ${billInsightHtml()}
        <div class="cat-rules">${rules.map(catRuleRowHtml).join('')
          || '<div class="empty" style="padding:12px 0">还没有规则，在下面加一条</div>'}</div>
        <div class="cat-rule-add">
          <input type="text" class="inp-compact" data-act="cat-kw-cat" list="cat-rule-cats"
                 placeholder="分类" maxlength="12" autocomplete="off">
          <datalist id="cat-rule-cats">${rules.map((r) => `<option value="${esc(r.cat)}"></option>`).join('')}</datalist>
          <input type="text" class="inp-compact grow" data-act="cat-kw-text"
                 placeholder="关键词，多个用、隔开" maxlength="80" autocomplete="off">
          <button type="button" class="btn-primary btn-sm" data-act="cat-kw-add">添加</button>
        </div>`;
  }

  /** 加关键词：分类可以是已有的，也可以是新名字；一次可填多个词 */
  async function addCatRuleKw() {
    const catEl = document.querySelector('[data-act="cat-kw-cat"]');
    const kwEl = document.querySelector('[data-act="cat-kw-text"]');
    const cat = String((catEl && catEl.value) || '').trim().replace(/[\s,，、]+/g, '').slice(0, 12);
    const words = String((kwEl && kwEl.value) || '').split(/[、,，;；\s]+/).map((w) => w.trim()).filter(Boolean);
    if (!cat) { toast('先填分类', 'err'); if (catEl) catEl.focus(); return; }
    if (!words.length) { toast('先填关键词', 'err'); if (kwEl) kwEl.focus(); return; }
    const bad = words.find((w) => w.length > 20 || /[:：]/.test(w));
    if (bad) { toast(`关键词「${bad}」不合适：20 字以内，且不能带冒号`, 'err'); return; }
    const next = catRulesOf().map((r) => ({ cat: r.cat, kws: (r.kws || []).slice() }));
    let rule = next.find((r) => r.cat === cat);
    if (!rule) {
      if (next.length >= 50) { toast('分类规则最多 50 条', 'err'); return; }
      rule = { cat, kws: [] };
      next.push(rule);
    }
    for (const w of words) if (rule.kws.indexOf(w) < 0) rule.kws.push(w);
    await saveCatRules(next, `已加 ${words.length} 个关键词`);
  }

/** 保存分类规则：textarea 原文直接交给服务端解析（格式错误原样报 400 里的那句话） */
  async function saveBillCatRules(msg) {
    const el = document.querySelector('#main [data-mk="cat-rules"]')
      || document.querySelector('#modal-layer [data-mk="cat-rules"]');
    if (!el) return;
    try {
      await api('/api/bills/settings', { method: 'POST', body: { catRules: String(el.value || '') } });
      await refreshBills();
      render();
      toast(msg || '分类规则已保存', 'ok');
    } catch (err) { toast(err.message || '保存规则失败', 'err'); }
  }

  /** v4.18.0 需求 2：恢复默认 —— textarea 还原成内置规则原文，再走同一条保存链路落库 */
  async function resetBillCatRules() {
    const rep = (state.billMeta && state.billMeta.reports) || {};
    const el = document.querySelector('#main [data-mk="cat-rules"]')
      || document.querySelector('#modal-layer [data-mk="cat-rules"]');
    if (!el) return;
    el.value = String(rep.catRulesBuiltin || '');
    await saveBillCatRules('已恢复内置默认规则');
  }

  /** 分类与预算在「我的」折叠头的摘要 */
  function billCatSummary() {
    const { bmap } = billSetCtx();
    const cats = billCats('expense');
    const n = cats.filter((c) => bmap.has(c)).length;
    return n ? `${n} 个分类已设预算` : '还没有设置预算';
  }

  /* ── 记账页的交互动作 ─────────────────────────────────── */

  /** 三个数据源一起回读，最后只渲染一次（少两次无用重绘） */
  async function reloadBillAll() {
    await Promise.all([refreshBills(), refreshBillList(), refreshBillChat(), refreshBillServerDrafts()]);
    /* v6.0.1：账一变，首页那张月历上「哪天有账」的圆点与当月支出合计就过期了 ——
       这里顺手标记一下，回到首页时由 refreshHomeMonth 重拉（不在这里多打一次请求）。 */
    state.homeMonthLoaded = '';
    render();
  }

  function scrollBillChatToEnd() {
    const box = $('#bill-chat');
    if (box) box.scrollTop = box.scrollHeight;
  }

  /* 账单搜索是**服务端过滤**（账单可能多到一屏放不下，本地过滤会漏掉没加载的那些）。
     所以每敲一个字就发一次请求太浪费，按键停 320ms 再发。
     输入框本身在防抖期间不会被重绘 —— 它是 document.activeElement，
     最小重绘会主动跳过焦点所在的节点。 */
  let billQueryTimer = null;
  function billQueryDebounced() {
    if (billQueryTimer) clearTimeout(billQueryTimer);
    billQueryTimer = setTimeout(async () => {
      billQueryTimer = null;
      try { await refreshBillList(); render(); }
      catch (err) { toast(err.message || '搜索失败', 'err'); }
    }, 320);
  }

  /* ★ 「发出去以后把输入框清空」必须**显式**做，不能指望重绘去清：
     v2.0.0 换成了最小重绘，而 `<input>` 的 value 是 DOM **属性（property）**、
     不是标签属性（attribute）—— 改 value 不会体现在 outerHTML 里，
     于是 patchNode 对叶子节点「只比 outerHTML」这一步判定为「没变化」，
     原样留着刚发出去的那句话。搜索框的「清除」按钮早就踩过同一个坑（那边也是显式 el.value = ''）。 */
  function clearBillInput() {
    const inp = document.querySelector('[data-act="bill-text"]');
    if (inp) inp.value = '';
    preserveSkip = 'bill-text';          // 双保险：本次重绘别再把它回填回来
  }

  /* ★ v2.0.2（需求②）：把焦点拉回记账输入框 —— 在点击/回车的手势任务里同步执行，
     手机的系统键盘就不会收起；键盘一收一放正是「界面上下跳动」的来源。
     `preventScroll` 避免浏览器为对焦把页面滚一下（又一个跳动来源）。 */
  function keepBillFocus() {
    const inp = document.querySelector('[data-act="bill-text"]');
    if (!inp) return;
    try { inp.focus({ preventScroll: true }); } catch { inp.focus(); }
  }

  /**
   * 发一句话给服务端解析并入库。
   * @param {string} text
   * @param {{confirm?:boolean}} [opts] `confirm: true` = 用户已确认过「这是一笔重复，仍要记账」
   */
  async function billSendText(text, opts) {
    const o = opts || {};
    const t = String(text || '').trim();
    if (!t) { toast('先说一句吧，比如「今天买菜 30 元」', 'err'); return; }
    if (state.billSending) return;
    state.billSending = true;
    keepBillFocus();          // ★ 先抢回焦点再进入等待：此时还在用户手势任务里，键盘不会收
    render();
    try {
      /* v5.6.1：记账可见设定已去掉 —— 每笔账默认只属于记账人自己；
         管理员在公共账本里设置可见人员后，成员的账会自动汇总进公共账本。 */
      const out = await api('/api/bills/chat', {
        method: 'POST',
        body: { text: t, confirm: !!o.confirm },
        idem: 'bill-chat',
      });

      /* ★ 防误点重复：服务端发现「短时间内刚记过一笔相同方向、相同金额」时**不入库**，
         只回一个 needConfirm，由这里问一句 —— 用户确认后带 confirm 再发一次。
         此刻**不能清输入框**：用户若点「取消」，那句话还留在框里，方便改个数字再发。
         ★ v2.0.2 改成 await 重入：以前 `return billSendText(...)` 不等待，
         外层的 finally 会在内层还在飞行时把 billSending 提前复位，状态乱套。 */
      if (out.needConfirm) {
        state.billSending = false;
        const d = out.duplicate || {};
        const what = '支出';
        const where = [d.category, d.note].filter(Boolean).join(' · ');
        /* v5.6.0：一句话多笔时，任意一笔疑似重复都先整句确认 */
        const more = Number(out.pendingCount) > 1 ? `\n这句话共有 ${Number(out.pendingCount)} 笔，确认后一起记上。` : '';
        const go = window.confirm(
          `刚刚已经记过一笔相同的${what} ¥${fmtYuan(d.amountCents || 0)}${where ? `（${where}）` : ''}。${more}\n\n确定要再记一笔吗？`,
        );
        if (!go) { render(); toast('已取消，没有重复记账'); return; }
        await billSendText(t, { confirm: true });
        return;
      }

      clearBillInput();
      // v4.0.0：本轮产生的气泡随响应带回 → 追加进本地缓存（需求 1：聊天不落库）
      appendBillChat(out.chat);
      /* v4.3.2 需求 1：服务端说这笔与旧账高度相似 → 记下提示，render 时挂到页顶
         v5.6.0：多笔时逐笔处理（out.items），单笔仍走旧字段 */
      const outs = Array.isArray(out.items) && out.items.length ? out.items : [{ bill: out.bill, similar: out.similar, alert: out.alert }];
      for (const it of outs) pushBillDupTip(it.bill, it.similar);
      if (!out.ok) {
        toast('这句话里没找到金额，换个说法试试', 'err');
      } else {
        const over = outs.map((x) => x.alert).filter((a) => a && a.over);
        if (over.length) toast(`「${over[0].category}」本月已达预算 ¥${fmtYuan(over[0].budgetCents)}`, 'err');
        else if (outs.length > 1) toast(`已记 ${outs.length} 笔`, 'ok');
      }
      if (out.notice) toast(out.notice);
      await reloadBillAll();
      scrollBillChatToEnd();
    } catch (err) {
      toast(err.message || '记账失败', 'err');
    } finally {
      state.billSending = false;
      render();
      keepBillFocus();        // ★ 发送完成立刻把焦点还给输入框 → 键盘保持弹出，能连续录
    }
  }

  /* ── 截图识别（OCR） ───────────────────────────────────── */

  /**
   * 给 OCR 用的图片预处理（v4.0.0 需求 7：**压缩**以降 token；v4.3.0 需求 1：参数可配）。
   * AI 平台按 token 计费，分辨率越高 token 越多、识别也越慢，所以默认先缩再传：
   *   长边 1280px / 质量 0.75（金额小字仍可辨认），超过目标体积再逐级降。
   * ★ v4.3.0：这三项（长边 / 质量 / 目标体积）与「是否压缩」都由管理员在设置里调，
   *   服务端通过 /api/config 的 billOcrImage 下发 —— 改完立即生效，不必等发版。
   *   浏览器解不开（HEIC 等）且原图不超 4MB 时原样上传，识别总比报错强。
   */
  async function prepareOcrImage(file, raw) {
    const LIMIT = 4 * 1024 * 1024;
    const pref = (state.config && state.config.billOcrImage) || {};
    const compress = pref.compress !== false;               // 默认压
    const edge = Math.min(2400, Math.max(640, Number(pref.edge) || 1280));
    const quality = Math.min(0.95, Math.max(0.4, Number(pref.quality) || 0.75));
    const targetBytes = Math.min(4000, Math.max(200, Number(pref.kb) || 900)) * 1024;
    const isGif = /gif/i.test(String(file.type || '')) || /\.gif$/i.test(String(file.name || ''));
    if (isGif) return raw;                      // GIF 不动（浏览器解一帧会丢动画，OCR 也不吃）
    if (!compress) {
      // 管理员在设置里关掉了压缩：原图直传。这是他的选择，但超限时必须说清楚原因
      if (dataUrlBytes(raw) <= LIMIT) return raw;
      throw new Error('这张图超过 4MB，而设置里关闭了「上传前压缩图片」；请换小一点的图，或到设置里打开压缩');
    }
    const img = await decodeImage(raw).catch(() => null);
    if (!img) {
      if (dataUrlBytes(raw) <= LIMIT) return raw;
      throw new Error('这张图浏览器解不开，请换一张（iPhone 的 HEIC 请先在相册里导出为 JPG）');
    }
    const tries = [
      { edge, q: quality },
      { edge: Math.round(edge * 0.8), q: Math.max(0.4, quality - 0.05) },
      { edge: Math.round(edge * 0.625), q: Math.max(0.4, quality - 0.1) },
      { edge: Math.max(640, Math.round(edge * 0.5)), q: Math.max(0.4, quality - 0.15) },
    ];
    let smallest = '';
    for (const t of tries) {
      let out = '';
      try { out = encodeJpeg(img, t.edge, t.q); } catch { continue; }
      if (!smallest || out.length < smallest.length) smallest = out;
      if (dataUrlBytes(out) <= targetBytes) return out;   // 达到目标体积即可：再大纯烧 token
    }
    if (smallest && dataUrlBytes(smallest) <= LIMIT) return smallest;
    throw new Error('这张截图处理失败，请换一张');
  }

  function startBillOcr() {
    /* v6.5.0：未配置 / 额度用完时按钮仍可点，点下去用一句提示说清原因 ——
       原来这里是 disabled，用户点不动也看不出为什么。 */
    const m = state.billMeta || {};
    if (!m.ocrConfigured) { toast('未配置AI识别'); return; }
    if ((m.quota || {}).exhausted) { toast('本月截图识别额度已用完', 'warn'); return; }
    const f = $('#bill-ocr-file');
    if (f) f.click();
  }

  /**
   * 识别结果 → 打开「确认后入库」的弹窗（**不**自动写账）。
   * ★ v2.0.2（需求④）：用户上传的多数是账单列表截图，服务端现在会按行提取
   *   **全部**条目（`out.items`）。≥2 条 → 多条确认弹窗（勾选 + 逐条可改）；
   *   恰好 1 条 → 仍走旧的单条弹窗，但预填值来自逐行解析（备注更完整）；
   *   0 条 → 回退旧的整段解析，还认不出就让用户手填。
   */
  function openBillOcrConfirm(out) {
    const items = (out && out.items) || [];
    const p = (out && out.parsed) || {};
    if (items.length >= 2) {
      state.billOcrItems = {
        text: (out && out.text) || '',
        skippedIncome: (out && out.skippedIncome) || 0,
        rows: items.map((it) => ({
          on: true,
          amount: fmtYuan(it.amountCents),
          category: it.category || '其他',
          date: it.dateKey || todayKey(),
          note: it.note || '',
          platform: it.platform || '',
        })),
      };
      renderBillOcrItemsModal();
      return;
    }
    if (items.length === 1) {
      const it = items[0];
      state.billOcrDraft = {
        mode: 'ocr',
        text: (out && out.text) || '',
        kind: 'expense',
        amount: fmtYuan(it.amountCents),
        category: it.category || '其他',
        date: it.dateKey || todayKey(),
        note: it.note || '',
        platform: it.platform || '',
        parsedOk: true,
      };
      renderBillEditModal();
      return;
    }
    if (p.kind === 'income') { toast('识别到的是收入记录，已跳过（本应用只记支出）', 'err'); return; }
    state.billOcrDraft = {
      mode: 'ocr',
      text: (out && out.text) || '',
      kind: 'expense',
      amount: p.amountCents ? fmtYuan(p.amountCents) : '',
      category: p.category || '',
      date: p.dateKey || todayKey(),
      note: p.note || '',
      platform: p.platform || '',
      parsedOk: !!p.ok,
    };
    renderBillEditModal();
  }

  function openBillEdit(id) {
    /* v6.0.1：首页「当天聚合」里的账可能不在 state.bills（那是最近一批明细）里，
       而是刚从 /api/bills?from&to 拉回来的那一天 —— 两处都找，否则点开没反应。 */
    const b = state.bills.filter((x) => x.id === id)[0]
      || (state.homeDayBills || []).filter((x) => x.id === id)[0];
    if (!b) return;
    state.billOcrDraft = {
      mode: 'edit',
      id: b.id,
      text: b.raw || '',
      kind: b.kind,
      amount: fmtYuan(b.amountCents),
      category: b.category,
      date: b.spentOn,
      note: b.note || '',
      platform: b.platform || '',
      parsedOk: true,
      mine: b.mine !== false,
    };
    renderBillEditModal();
  }

  /** 把弹窗里当前的输入收进草稿（切收支类型、或直接保存时都要先收一次） */
  function collectBillDraft() {
    const d = state.billOcrDraft;
    if (!d) return;
    d.amount = modalValue('amount');
    d.category = modalValue('category');
    d.date = modalValue('date');
    d.note = modalValue('note');
    d.platform = modalValue('platform');
  }

  function renderBillEditModal() {
    const d = state.billOcrDraft;
    if (!d) return;
    const cats = billCats(d.kind);
    const cat = cats.indexOf(d.category) >= 0 ? d.category : (cats[0] || '其他');
    const isOcr = d.mode === 'ocr';
    /* v4.1.0：来自识别草稿箱的一条（'draft'）；
       v4.9.0：来自微信草稿箱的一条（'sdraft'）—— 两者共用这套表单，只有来源文案不同。 */
    const isDraft = d.mode === 'draft' || d.mode === 'sdraft';
    const isSdraft = d.mode === 'sdraft';
    const title = isOcr ? '确认识别结果'
      : (isSdraft ? '确认微信草稿入账' : (isDraft ? '确认草稿入账' : '编辑账单'));
    const raw = isOcr || (isDraft && d.text);
    openModal({
      title,
      body: `
        ${isOcr ? `<div class="note-box">识别结果<b>不会自动入库</b>，核对无误后点「确认记账」。金额、分类、日期都能直接改。</div>` : ''}
        ${isSdraft ? `<div class="note-box">这条来自<b>微信草稿箱</b>（微信里「存草稿」存的），核对无误后点「确认入账」，入账成功草稿会自动移除。</div>` : ''}
        ${isDraft && !isSdraft ? `<div class="note-box">这条来自<b>识别草稿箱</b>，核对无误后点「确认入账」，入账成功草稿会自动移除。</div>` : ''}
        ${raw ? `<div class="ocr-raw">${esc(d.text || '（没有识别到文字）')}</div>` : ''}
        <label class="field fld"><input class="fld-inp" type="text" data-mk="amount" inputmode="decimal" maxlength="12"
                 value="${esc(d.amount)}" placeholder="例如 30.00"><span class="flab">金额</span></label>
        <label class="field"><span>分类</span>
          <select data-mk="category">${cats.map((c) => `<option${c === cat ? ' selected' : ''}>${esc(c)}</option>`).join('')}</select></label>
        <label class="field"><span>日期</span>
          <input type="date" data-mk="date" value="${esc(d.date)}"></label>
        <label class="field fld"><input class="fld-inp" type="text" data-mk="note" maxlength="60" value="${esc(d.note)}" placeholder="比如：超市买菜"><span class="flab">备注</span></label>
        <label class="field fld"><input class="fld-inp" type="text" data-mk="platform" maxlength="20" value="${esc(d.platform || '')}" placeholder="比如：微信 / 支付宝"><span class="flab">交易平台</span></label>
        ${!d.parsedOk ? '<div class="field-hint" style="color:var(--danger)">自动识别没找到金额，请手动填一个</div>' : ''}`,
      foot: `<button type="button" class="btn-ghost" data-act="bill-draft-cancel">取消</button>
             ${isOcr ? '<button type="button" class="btn-ghost" data-act="bill-draft-keep">存为草稿</button>' : ''}
             <button type="button" class="btn-primary" data-act="bill-draft-save">${
               isOcr ? '确认记账' : (isDraft ? '确认入账' : '保存修改')}</button>`,
    });
  }

  /** v4.1.0 需求 1：单条 OCR 结果也存进草稿箱（不入库）。 */
  function saveOcrSingleAsDraft() {
    const d = state.billOcrDraft;
    if (!d) return;
    collectBillDraft();
    appendBillDrafts([{
      amount: d.amount, category: d.category, note: d.note,
      platform: d.platform, date: d.date, text: d.text || '',
    }]);
    state.billOcrDraft = null;
    closeModal();
    render();
    toast('已存为草稿，空闲时在「识别草稿箱」里继续入账', 'ok');
  }

  /** v4.1.0 需求 1：从草稿箱打开一条草稿进编辑弹窗（确认后入账并自动删草稿）。 */
  function openBillDraft(id) {
    const r = state.billDrafts.find((x) => x.id === id);
    if (!r) { toast('这条草稿不存在了', 'err'); return; }
    state.billOcrDraft = {
      mode: 'draft', draftId: r.id, kind: 'expense',
      amount: r.amount, category: r.category, note: r.note,
      platform: r.platform || '', date: r.date || todayKey(),
      text: r.text || '', parsedOk: true,
    };
    renderBillEditModal();
  }

  async function saveBillDraft() {
    const d = state.billOcrDraft;
    if (!d) return;
    if (isSubmitting('bill-draft-save')) return;   // v5.0.9：连点保护
    collectBillDraft();
    const yuan = Number(String(d.amount).replace(/[^\d.]/g, ''));
    if (!Number.isFinite(yuan) || yuan <= 0) { toast('请填写大于 0 的金额', 'err'); return; }
    const body = {
      kind: 'expense',        // ★ v2.0.2 只记支出（服务端也会拒绝 income）
      amount: yuan,
      category: d.category,
      note: d.note,
      platform: d.platform || '',
      spentOn: d.date,
    };
    try {
      if (d.mode === 'edit') {
        const out = await api('/api/bills/' + d.id, { method: 'PATCH', body });
        if (out.alert && out.alert.over) toast(`「${out.alert.category}」本月已达预算`, 'err');
        toast('已保存修改', 'ok');
      } else if (d.mode === 'sdraft') {
        /* v4.9.0 需求 1：微信草稿确认提交 —— 修改字段随请求带上，服务端一步完成
           「改字段 + insertBill + 草稿标记 submitted」。成功后从草稿箱移除。 */
        const out = await api('/api/bills/drafts', {
          method: 'POST',
          idem: 'bill-draft-save',
          body: { id: d.draftId, amount: yuan, category: d.category, note: d.note, platform: d.platform || '', spentOn: d.date },
        });
        if (out.alert && out.alert.over) toast(`「${out.alert.category}」本月已达预算`, 'err');
        state.billServerDrafts = state.billServerDrafts.filter((x) => x.id !== d.draftId);
        toast('草稿已入账', 'ok');
      } else {
        const out = await api('/api/bills', { method: 'POST', body: { ...body, source: 'ocr', raw: d.text }, idem: 'bill-draft-save' });
        // v4.0.0：手动入库的系统气泡随响应带回 → 存进本地聊天缓存
        appendBillChat(out.chat);
        // v4.3.2 需求 1：疑似重复入账的提示（单条入账路径）
        pushBillDupTip(out.bill, out.similar);
        if (out.alert && out.alert.over) toast(`「${out.alert.category}」本月已达预算`, 'err');
        // v4.1.0：来自识别草稿箱的那条，入账成功后自动移除
        if (d.mode === 'draft') removeBillDraft(d.draftId);
        toast(d.mode === 'draft' ? '草稿已入账' : '已记账', 'ok');
      }
      state.billOcrDraft = null;
      closeModal();
      await reloadBillAll();
      scrollBillChatToEnd();
    } catch (err) { toast(err.message || '保存失败', 'err'); }
  }

  /* ── v2.0.2（需求④）：多条识别结果的确认弹窗 ─────────────── */

  /** 把弹窗里当前每行的勾选/输入收进草稿（勾选变化重绘前、保存前都要先收一次） */
  function collectOcrItems() {
    const d = state.billOcrItems;
    if (!d) return;
    d.rows.forEach((r, i) => {
      r.on = modalChecked(`oi-on-${i}`);
      r.amount = modalValue(`oi-amt-${i}`);
      r.date = modalValue(`oi-date-${i}`);
      r.note = modalValue(`oi-note-${i}`);
      r.category = modalValue(`oi-cat-${i}`);
      r.platform = modalValue(`oi-plat-${i}`);
    });
  }

  function renderBillOcrItemsModal() {
    const d = state.billOcrItems;
    if (!d) return;
    const cats = billCats('expense');
    const rows = d.rows.map((r, i) => `
      <div class="ocr-item${r.on ? '' : ' off'}">
        <label class="oi-check" title="勾选后才会计入账">
          <input type="checkbox" data-mk="oi-on-${i}" ${r.on ? 'checked' : ''}>
        </label>
        <div class="oi-main">
          <input type="text" class="oi-note" data-mk="oi-note-${i}" maxlength="60"
                 value="${esc(r.note)}" placeholder="备注（可改）">
          <div class="oi-fields">
            <input type="text" class="oi-amt" data-mk="oi-amt-${i}" inputmode="decimal" maxlength="12"
                   value="${esc(r.amount)}" placeholder="金额">
            <input type="date" class="oi-date" data-mk="oi-date-${i}" value="${esc(r.date)}">
            <select class="oi-cat" data-mk="oi-cat-${i}">${cats.map((c) => `<option${c === r.category ? ' selected' : ''}>${esc(c)}</option>`).join('')}</select>
            <input type="text" class="oi-plat" data-mk="oi-plat-${i}" maxlength="20"
                   value="${esc(r.platform || '')}" placeholder="平台">
          </div>
        </div>
      </div>`).join('');
    const n = d.rows.filter((r) => r.on).length;
    openModal({
      title: `确认识别结果（${d.rows.length} 笔）`,
      body: `
        <div class="note-box">从截图里识别到 <b>${d.rows.length}</b> 笔支出${
          d.skippedIncome ? `，另有 ${d.skippedIncome} 笔收入已跳过（只记支出）` : ''}。
          <b>不会自动入库</b>：勾选要记的、改好金额备注，再点下面的按钮一次性入账。</div>
        <div class="ocr-items">${rows}</div>
        ${d.text ? `<details class="ocr-raw-details"><summary>原始识别文字</summary><div class="ocr-raw">${esc(d.text)}</div></details>` : ''}`,
      foot: ocrItemsFootHtml(),
    });
  }

  /** 弹窗底部按钮（文案里带勾选笔数）。抽出来是为了勾选时能**原地刷新**而不是重挂弹窗 */
  function ocrItemsFootHtml() {
    const d = state.billOcrItems;
    const n = d ? d.rows.filter((r) => r.on).length : 0;
    return `<button type="button" class="btn-ghost" data-act="bill-draft-cancel">取消</button>
             <button type="button" class="btn-ghost" data-act="bill-ocr-items-draft"${n ? '' : ' disabled'}>${
               n ? `存为草稿（${n} 笔）` : '请先勾选条目'}</button>
             <button type="button" class="btn-primary" data-act="bill-ocr-items-save"${n ? '' : ' disabled'}>${
               n ? `确认记账（${n} 笔）` : '请先勾选条目'}</button>`;
  }

  /** v4.3.1 需求 3：只换底部按钮的文案/禁用态，弹窗与输入框一个都不动（消除抖动） */
  function syncOcrItemsFoot() {
    const foot = $('#modal-layer .modal-foot');
    if (foot) foot.innerHTML = ocrItemsFootHtml();
  }

  /** v4.1.0 需求 1：把勾选的条目整批存进「识别草稿箱」（不入库），空闲时再逐条修改入账。 */
  function saveBillOcrItemsAsDrafts() {
    const d = state.billOcrItems;
    if (!d) return;
    collectOcrItems();
    const rows = d.rows.filter((r) => r.on);
    if (!rows.length) { toast('先勾选要存草稿的条目', 'err'); return; }
    appendBillDrafts(rows.map((r) => ({
      amount: r.amount, category: r.category, note: r.note,
      platform: r.platform, date: r.date, text: d.text,
    })));
    state.billOcrItems = null;
    closeModal();
    render();
    toast(`已存 ${rows.length} 条草稿，空闲时在「识别草稿箱」里继续入账`, 'ok');
  }

  /** 把勾选的条目逐笔入库。逐笔而不是批量接口：复用既有的预算提醒 / 聊天气泡逻辑。 */
  async function saveBillOcrItems() {
    const d = state.billOcrItems;
    if (!d) return;
    /* v5.0.9：整批动作的连点保护（一次要发多条请求，单条去重管不住整批） */
    if (!beginSubmit('bill-ocr-batch')) return;
    try {
      await runBillOcrBatch(d);
    } finally {
      endSubmit('bill-ocr-batch');
    }
  }

  async function runBillOcrBatch(d) {
    collectOcrItems();
    const rows = d.rows.filter((r) => r.on);
    if (!rows.length) { toast('先勾选要记账的条目', 'err'); return; }
    let done = 0;
    const failed = [];
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      const yuan = Number(String(r.amount).replace(/[^\d.]/g, ''));
      if (!Number.isFinite(yuan) || yuan <= 0) { failed.push(`「${r.note || '未命名'}」金额不对`); continue; }
      try {
        /* v5.0.9：每一笔一个独立的幂等意图 —— 批量入账中途卡住再点一次，
           已经入账的那几笔会被服务端回放，不会重复入账。 */
        const out = await api('/api/bills', {
          method: 'POST',
          idem: `bill-ocr-${i}`,
          body: { kind: 'expense', amount: yuan, category: r.category, note: r.note, platform: r.platform,
            spentOn: r.date, source: 'ocr', raw: d.text },
        });
        appendBillChat(out.chat);   // v4.0.0：气泡随响应带回，存本地缓存
        // v4.3.2 需求 1：批量入账时逐条收集疑似重复 —— 提示条会把它们并排列出来
        pushBillDupTip(out.bill, out.similar);
        done++;
      } catch (err) { failed.push(`「${r.note || '未命名'}」：${err.message || '保存失败'}`); }
    }
    state.billOcrItems = null;
    closeModal();
    await reloadBillAll();
    scrollBillChatToEnd();
    if (failed.length) toast(`已入账 ${done} 笔，${failed.length} 笔失败：${failed[0]}`, 'err');
    else toast(`已一次记入 ${done} 笔支出`, 'ok');
  }

  /* ── 导出 CSV ─────────────────────────────────────────── */

  function openBillExport() {
    const ledgers = (state.billMeta && state.billMeta.ledgers) || [];
    const cur = state.billScope && state.billScope !== 'mine' ? String(state.billScope) : 'mine';
    openModal({
      title: '导出账单 CSV',
      body: `
        <div class="note-box">标准 CSV（UTF-8 带 BOM），Excel / WPS 双击打开不乱码。
          字段：日期、记账人、分类、备注、金额(元)、记账方式。</div>
        <label class="field"><span>起始日期（留空 = 不限）</span>
          <input type="date" data-mk="from" value="${esc(state.billFrom)}"></label>
        <label class="field"><span>结束日期（留空 = 不限）</span>
          <input type="date" data-mk="to" value="${esc(state.billTo)}"></label>
        <label class="field"><span>导出范围</span>
          <select data-mk="scope">
            <option value="mine"${cur === 'mine' ? ' selected' : ''}>我的账</option>
            ${ledgers.map((l) => `<option value="${esc(String(l.id))}"${cur === String(l.id) ? ' selected' : ''}>公共账本 · ${esc(l.name)}</option>`).join('')}
          </select></label>`,
      foot: `<button type="button" class="btn-ghost" data-act="modal-close">取消</button>
             <button type="button" class="btn-primary" data-act="bill-export-go">下载</button>`,
    });
  }

  function doBillExport() {
    const from = modalValue('from');
    const to = modalValue('to');
    const scope = modalValue('scope') || 'mine';
    state.billFrom = from;
    state.billTo = to;
    const qs = new URLSearchParams();
    if (from) qs.set('from', from);
    if (to) qs.set('to', to);
    if (scope && scope !== 'mine') qs.set('ledgerId', scope);
    else qs.set('scope', 'mine');
    closeModal();
    // 服务端会带 Content-Disposition: attachment，所以这个链接只会触发下载，
    // 不会把用户从当前页面带走
    const a = document.createElement('a');
    a.href = assetUrl('/api/bills/export.csv?' + qs.toString());
    a.download = '';
    document.body.appendChild(a);
    a.click();
    a.remove();
    toast('已开始下载账单 CSV', 'ok');
  }

  /* ── 管理员：分类与预算 ───────────────────────────────── */

  async function addBillCategory(kind) {
    const key = 'newcat-' + kind;
    const name = modalValue(key);
    if (!String(name || '').trim()) { toast('请先填分类名称', 'err'); return; }
    try {
      const out = await api('/api/bills/categories', { method: 'POST', body: { kind, name } });
      state.billMeta.categories = out.categories;
      clearField(key);            // 加完把输入框清空，免得看起来像「没生效」又点一次
      render();
      toast('分类已添加', 'ok');
    } catch (err) { toast(err.message || '添加失败', 'err'); }
  }

  async function delBillCategory(kind, name) {
    if (!window.confirm(`确定删除分类「${name}」吗？\n\n该分类下已记的账会被移到第一个分类，账单本身不会丢。`)) return;
    try {
      const out = await api('/api/bills/categories/delete', { method: 'POST', body: { kind, name } });
      state.billMeta.categories = out.categories;
      await refreshBills();
      render();
      toast(`已删除分类（${out.moved} 笔账单已转到别的分类）`, 'ok');
    } catch (err) { toast(err.message || '删除失败', 'err'); }
  }

  async function saveBillBudgets() {
    const inputs = $$('#main [data-act="bill-budget"]');
    try {
      for (const inp of inputs) {
        const raw = String(inp.value || '').trim();
        const n = raw === '' ? 0 : Number(raw.replace(/[^\d.]/g, ''));
        if (!Number.isFinite(n) || n < 0) throw new Error(`「${inp.dataset.cat}」的预算要填数字`);
        await api('/api/bills/budgets', { method: 'POST', body: { category: inp.dataset.cat, amount: n } });
      }
      await refreshBills();
      // 保存完把下拉的选择清掉：那一行已经变成「已设预算」，不该继续留在下拉旁的待填行
      state.billBudgetPick = '';
      render();
      toast('预算已保存', 'ok');
    } catch (err) { toast(err.message || '保存预算失败', 'err'); }
  }

    /**
   * 保存 AI 平台配置 + 识别参数（v4.3.0 需求 1；v4.24.0 通用化）。
   * 一次提交全部字段：接口地址 / 模型 ID（自由填写）、密钥（留空 = 不改），以及体验参数。
   * 数值范围交给服务端校验（前端只负责「非空就发」），非法值会当场报错而不是静默回落 ——
   * 「保存成功了但值坏了」比保存失败更糟。
   */
  async function saveBillAi() {
    const key = String(modalValue('aiKey') || '').trim();
    const vl = String(modalValue('aiVlModel') || '').trim();
    const num = (k, def) => {
      const raw = String(fieldValue(k) || '').trim();
      return raw === '' ? def : Number(raw);
    };
    const body = {
      aiVlModel: vl,
      // v4.24.0 需求 1：通用平台三件套之一 —— 接口地址（OpenAI 兼容端点）
      aiBaseUrl: String(fieldValue('aiBaseUrl') || '').trim(),
      /* v4.25.0 需求 3：思考模式 / 思考预算 / 最大输出 / 采样温度不再提交 ——
         它们已退化成服务端常量（关思考 / 1024 / 0）。 */
      aiTimeoutMs: Math.round(num('aiTimeoutS', 60) * 1000),
      aiRetry: num('aiRetry', 1),
      aiFallback: fieldChecked('aiFallback'),
      aiCategoryMode: String(fieldValue('aiCategoryMode') || 'auto'),
      aiImgCompress: fieldChecked('aiImgCompress'),
      aiImgEdge: num('aiImgEdge', 1024),
      aiImgQuality: num('aiImgQuality', 0.7),
      aiImgKb: num('aiImgKb', 480),
      // v4.3.1 需求 4：提示词两项（分类条数 + 自定义模板）
      aiCatHint: num('aiCatHint', 8),
      aiPromptCustom: String(fieldValue('aiPromptCustom') || ''),
    };
    if (key) body.aiKey = key;
    /* v4.3.1：整个「截图识别」卡片只剩一个「保存」按钮（原来模型/参数各一个，容易漏点）。
       参数永远有值可提交，所以不再拦「没填东西」—— 只改参数、不动密钥也能保存。 */
    try {
      const out = await api('/api/bills/settings', { method: 'POST', body });
      await refreshBills();
      clearField('aiKey');        // 密钥不留在屏幕上
      clearField('aiVlModel');    // 值由服务端回读重绘，免得输入框里残留旧值造成误会
      render();
      const warn = (out && out.settings && out.settings.warning) || '';
      toast(warn || '配置已保存', warn ? 'err' : 'ok');
    } catch (err) { toast(err.message || '保存失败', 'err'); }
  }

  async function clearBillAi() {
    if (!window.confirm('清空后截图识别会立刻停用（一句话记账是本地解析，不受影响）。确定吗？')) return;
    try {
      await api('/api/bills/settings', { method: 'POST', body: { clearAiKey: true } });
      await refreshBills();
      render();
      toast('已清空 API Key', 'ok');
    } catch (err) { toast(err.message || '清空失败', 'err'); }
  }

  /** @returns {Promise<boolean>} 成功 true、失败 false —— 失败时调用方要把输入框还原 */
  async function saveBillDailyTime(value) {
    try {
      await api('/api/bills/settings', { method: 'POST', body: { dailyTime: value } });
      await refreshBills();
      render();
      toast('推送时间已保存', 'ok');
      return true;
    } catch (err) { toast(err.message || '保存失败', 'err'); return false; }
  }

  async function toggleBillSetting(key, label) {
    const r = (state.billMeta && state.billMeta.reports) || {};
    const body = {};
    if (key === 'reportsEnabled') body.reportsEnabled = !r.reportsEnabled;
    if (key === 'monthlyReport') body.monthlyReport = !r.monthlyReport;
    try {
      await api('/api/bills/settings', { method: 'POST', body });
      await refreshBills();
      render();
      paintBillPushForm();          // v4.16.0：弹窗开着时就地重绘，勾完立刻看到新文案
      toast(`${label}已${(key === 'reportsEnabled' ? !r.reportsEnabled : !r.monthlyReport) ? '开启' : '关闭'}`, 'ok');
    } catch (err) { toast(err.message || '保存失败', 'err'); }
  }

  async function testBillReport() {
    try {
      const out = await api('/api/bills/report/test', { method: 'POST', body: {} });
      await refreshBills();
      render();
      paintBillPushForm();
      /* ★ v4.28.6：统计口径 = **实际送达的份数**（邮件 + 企微 + 飞书 + 钉钉）。
         旧版只看 out.mails —— 只配企微 / 群机器人的家庭明明已经发出去了，
         页面却写「已发送 0 封」，看起来像根本没发。 */
      const n = Number(out.total != null ? out.total
        : (out.mails || 0) + (out.wecom || 0) + (out.feishu || 0) + (out.dingtalk || 0));
      const bad = (out.errors || []).length;
      if (out.skipped) toast(`未发送：${out.skipped}`, 'err');
      else if (!n) toast(`没发出去：${(out.errors && out.errors[0]) || '没有可用的收件人'}`, 'err');
      else toast(`已发送 ${n} 份记账报表${bad ? `（${bad} 人未成功，见推送日志）` : ''}`, bad ? 'err' : 'ok');
    } catch (err) { toast(err.message || '发送失败', 'err'); }
  }

  /** v4.16.0 需求 4：报表额外抄送名单已下线（收件人只看账号映射 + 各自推送方式） */

  /* ═══ v4.0.0：快捷短语自定义 / AI 开关与额度 / 日报时机 / 模型列表 / 调用日志 ═══ */

  /** 快捷短语编辑弹窗：点短语删掉、输入框加新的、可一键恢复出厂例句
   *  v4.28.10 需求 5：删掉顶部那句「点一下短语就删掉…」——
   *  每个短语后面就跟着 ✕，删法写在按钮上比写在这里显眼。 */
  function openBillQuickEditor() {
    const quick = (state.billQuick && state.billQuick.length) ? state.billQuick : DEFAULT_BILL_QUICKS;
    openModal({
      title: '自定义快捷短语',
      body: `
        <div class="chips cats-row" id="quick-edit-list">
          ${quick.map((t) => `<button type="button" class="chip chip-del" data-act="bill-quick-del" data-text="${esc(t)}" title="点击删除">${esc(t)} ✕</button>`).join('')}
        </div>
        <label class="field fld"><input class="fld-inp" type="text" data-mk="new-quick" maxlength="30" placeholder="比如：停车费 15"><span class="flab">新增短语</span></label>`,
      foot: `<button type="button" class="btn-ghost" data-act="modal-close">关闭</button>
             <button type="button" class="btn-ghost" data-act="bill-quick-reset">恢复出厂例句</button>
             <button type="button" class="btn-primary" data-act="bill-quick-add">添加</button>`,
    });
  }

  async function addBillQuick() {
    const v = modalValue('new-quick');
    const list = (state.billQuick && state.billQuick.length) ? state.billQuick.slice() : DEFAULT_BILL_QUICKS.slice();
    if (!String(v || '').trim()) { toast('先输入短语内容', 'err'); return; }
    list.push(v.trim());
    await saveBillQuick(list);
    if (state.billQuick.length >= 8) toast('最多 8 条，超出的没有保存', 'err');
    openBillQuickEditor();   // 重开弹窗（列表已刷新、输入框清空）
    clearField('new-quick');
  }

  async function delBillQuick(text) {
    const list = (state.billQuick && state.billQuick.length) ? state.billQuick.filter((t) => t !== text) : [];
    await saveBillQuick(list);
    openBillQuickEditor();
  }

  async function saveBillQuick(list) {
    try {
      const out = await api('/api/bills/quick', { method: 'POST', body: { phrases: list } });
      state.billQuick = out.quick || [];
      render();
      toast('快捷短语已保存', 'ok');
    } catch (err) { toast(err.message || '保存失败', 'err'); }
  }

  /** 日报内容：当天 or 第二天发前一天 */
  async function saveBillWhen(v) {
    try {
      await api('/api/bills/settings', { method: 'POST', body: { reportWhen: v } });
      /* v4.17.0 需求 1：推送时间跟着日报口径走 ——
         「当天发当天」= 报告发出时当天的账还没记完，太早发出去必然是半天的账 → 21:00；
         「第二天发前一天」= 发的是完整的昨天，早上就能看 → 07:00。
         只在「当前值 ≠ 目标值」时才动，用户手动改过的时间只在切口径那一刻被带回。 */
      const wantTime = v === 'same_day' ? '21:00' : '07:00';
      let timeNote = '';
      {
        const cur = ((state.billMeta && state.billMeta.reports) || {}).dailyTime || '21:00';
        if (cur !== wantTime) {
          await api('/api/bills/settings', { method: 'POST', body: { dailyTime: wantTime } });
          timeNote = `，推送时间也从 ${cur} 调成 ${wantTime}`;
        }
      }
      await refreshBills();
      render();
      paintBillPushForm();
      toast((v === 'same_day' ? '日报改为「当天到点发当天的」' : '日报改为「第二天发前一天的」') + timeNote, 'ok');
    } catch (err) { toast(err.message || '保存失败', 'err'); }
  }

  /** AI 总开关 */
  async function toggleAiEnabled() {
    const r = (state.billMeta && state.billMeta.reports) || {};
    try {
      await api('/api/bills/settings', { method: 'POST', body: { aiEnabled: !r.aiEnabled } });
      await refreshBills();
      render();
      toast(!r.aiEnabled ? 'AI 功能已开启' : 'AI 功能已停用（一句话记账自动降级本地解析）', 'ok');
    } catch (err) { toast(err.message || '保存失败', 'err'); }
  }

  /** 月度额度上限（change 事件里即时保存，失败还原输入框） */
  async function saveAiLimit(value, input) {
    const old = String(((state.billMeta || {}).reports || {}).aiMonthlyLimit || 1000);
    try {
      await api('/api/bills/settings', { method: 'POST', body: { aiMonthlyLimit: Number(value) } });
      await refreshBills();
      render();
      toast('AI 月度额度已保存', 'ok');
      return true;
    } catch (err) {
      toast(err.message || '保存失败', 'err');
      if (input) input.value = old;
      return false;
    }
  }

  /** 一键获取最新模型及价格列表（需求 8） */
  /** 展开**本月** AI 调用日志（v4.2.0 需求 3：服务端按自然月过滤，跨月自动清空显示） */
  async function loadAiLogs() {
    try {
      const out = await api('/api/bills/ai-logs?limit=100');
      state.billAiLogs = out.logs || [];
      render();
      if (!state.billAiLogs.length) toast(`${out.month || '本月'}还没有调用记录`);
    } catch (err) { toast(err.message || '读取日志失败', 'err'); }
  }

  /** 收起日志面板（需求 3：展开、收起两个按钮都要有） */
  function closeAiLogs() {
    state.billAiLogs = null;
    render();
  }

  /* ═══ 我的 ═══════════════════════════════════════════════ */

  /* v2.0.0（需求 7）：通知设置的中文名与摘要文案。
     「我的」页面光给一个「设置」按钮是不够的 —— 用户必须能一眼看出
     「我现在到底收不收、什么时候会静音」，否则每次都要点进去确认。 */
  const NOTIFY_KIND_CN = { todo: '待办', post: '动态', record: '记录本', comment: '评论' };

  function kindListCn(raw) {
    const all = Object.keys(NOTIFY_KIND_CN);
    if (raw === undefined || raw === null || raw === '') return '全部类型';
    const picked = String(raw).split(',').map((s) => s.trim()).filter((s) => all.includes(s));
    if (!picked.length) return '不接收任何类型';
    return picked.map((k) => NOTIFY_KIND_CN[k]).join('、');
  }

  function quietText(s, e) {
    return (s && e) ? `免打扰 ${s}–${e}` : '未设免打扰';
  }

  /** 「待办提醒」/「内容通知」两行右侧的现状摘要 */
  function prefsSummary(which) {
    const p = state.prefs || {};
    const g = state.prefsGlobal || {};
    const no = '<span class="pref-off">已关闭</span>';

    /* v4.13.0（问题 9）：管理员的这一行显示的是**全家默认**（他自己改的就是它），
       不再出现「我的」与「家庭默认」两套说法。 */
    if (state.me && state.me.is_admin) {
      if (which === 'remind') {
        if (g.remindEnabled === false) return `${no} · 全家都不再提醒`;
        const at = String(g.remindDefaultTime || '08:00');
        const adv = Number(g.advanceDays) || 0;
        return `全家默认 · ${adv > 0 ? `提前 ${adv} 天提醒` : '当天'} ${at}`;
      }
      if (g.notifyOnChange === false) return `${no} · 全家都不再通知`;
      /* v4.14.0 需求 4：不再有「汇总到 HH:MM」，
         只剩「变更即发 / 免打扰结束后合并一封」两种。 */
      return `全家默认 · ${kindListCn(g.notifyKinds)}`
        + (g.notifyQuietStart && g.notifyQuietEnd
          ? ` · 免打扰 ${g.notifyQuietStart}–${g.notifyQuietEnd} 后合并`
          : ' · 变更即发');
    }

    if (which === 'remind') {
      if (p.remind_enabled === '0') return `${no}（仅影响我自己）`;
      const q = quietText(p.remind_quiet_start, p.remind_quiet_end);
      const base = g.remindEnabled === false
        ? '<span class="pref-off">管理员已整体关闭</span>'
        : '开启';
      const mine = p.remind_enabled === '1' ? '（我单独设为开启）' : '';
      return `${base}${mine} · ${q}`;
    }

    if (p.notify_on_change === '0') return `${no}（仅影响我自己）`;
    const base = g.notifyOnChange === false
      ? '<span class="pref-off">管理员已整体关闭</span>'
      : `开启 · ${kindListCn(p.notify_kinds)}`;
    const mine = p.notify_on_change === '1' ? '（我单独设为开启）' : '';
    return `${base}${mine} · ${quietText(p.notify_quiet_start, p.notify_quiet_end)}`;
  }

  /**
   * 主动提醒的推送通道（v4.7.0 → v4.28.3）。
   *
   * v4.28.3：拆成「首选 + 兜底」两个**具体**通道，『智能』『双渠道』已下线 ——
   * 它们是把「先发哪条、失败要不要换」交给系统猜，现在两件事都由用户选。
   * 因此这里不再需要别名表：库里的老值由服务端迁移落成具体通道。
   */
  const PUSH_LABEL = {
    wecom: '企业微信',
    feishu: '飞书群',
    dingtalk: '钉钉群',
    mail: '邮件',
  };
  /* 展示顺序：即时通道在前、邮件在后（与「首选」下拉框一致） */
  const PUSH_ORDER = ['wecom', 'feishu', 'dingtalk', 'mail'];
  function pushChannelOf(me) {
    const v = String((me && me.push_channel) || 'wecom');
    return PUSH_LABEL[v] ? v : 'wecom';
  }
  /** 兜底通道；'' = 没设兜底（首选失败就如实报错，不替用户换通道） */
  function pushFallbackOf(me) {
    const v = String((me && me.push_fallback) || '');
    return PUSH_LABEL[v] ? v : '';
  }
  /** 「企业微信 · 兜底 邮件」这样的一行摘要 */
  function pushModeText(me) {
    const p = PUSH_LABEL[pushChannelOf(me)] || '企业微信';
    const f = pushFallbackOf(me);
    return f ? `${p} · 兜底 ${PUSH_LABEL[f]}` : `${p}（无兜底）`;
  }
  /** 这个人的企业微信到底通不通 —— 状态必须写在界面上，否则「选了企微却收到邮件」没法解释 */
  function pushInfoOf(me) {
    const info = (me && me.push_info) || {};
    return { bound: !!info.bound, ready: !!info.ready, wecomUser: String(info.wecomUser || '') };
  }
  /** 这条通道「家庭级」配没配好（来自 /api/me 的 push_channels） */
  function channelConfigured(ch) {
    const pc = (state.me && state.me.push_channels) || {};
    return !!(pc[ch] && pc[ch].enabled);
  }
  /** 已启用且已配置的通道，按 PUSH_ORDER 排 —— 两个下拉框的唯一数据源 */
  function pushOptions() {
    return PUSH_ORDER.filter(channelConfigured);
  }
  function pushChannelSummary(me) {
    const ch = pushChannelOf(me);
    const fbk = pushFallbackOf(me);
    const { bound, ready } = pushInfoOf(me);
    const noMail = !(me && me.notify_email);
    const st = state.settings || null;
    const hookOk = (name) => {
      const stt = st ? (name === 'feishu' ? st.feishuStatus : st.dingtalkStatus) : null;
      return !!(stt && stt.configured);
    };
    const line = (label, note) => `${label}${note ? ` · ${note}` : ''}`;
    const parts = [];
    /* 首选到底能不能用 —— 下面两处都要用（写说明 + 判断要不要提示「会回退邮件」） */
    const chOk = ch === 'mail' ? !noMail
      : ch === 'wecom' ? !!(ready && bound)
        : hookOk(ch);
    if (ch === 'mail') parts.push(line('首选 邮件', noMail ? '还没设置收件邮箱，这类消息发不出去' : ''));
    else if (ch === 'wecom') {
      parts.push(line('首选 企业微信', ready
        ? (bound ? '已绑定' : '你还没绑定企业微信账号，这条走不通')
        : '企业微信应用未启用，这条走不通'));
    } else if (ch === 'feishu' || ch === 'dingtalk') {
      const name = ch === 'feishu' ? '飞书' : '钉钉';
      const note = !st ? '群机器人由管理员配置' : (hookOk(ch) ? `已配置${name}群机器人` : `管理员还没配置${name}群机器人`);
      parts.push(line(`首选 ${name}群`, note));
    }
    if (fbk) {
      const noMailFb = fbk === 'mail' && noMail;
      parts.push(`兜底 ${PUSH_LABEL[fbk]}${noMailFb ? '（没设收件邮箱，兜不住）' : ''}`);
    } else {
      parts.push('没有兜底');
    }
    /* 首选走不通但有邮件兜底时，把「会自动回退」明说出来 ——
       用户要知道这条消息最终从哪来，才不会以为「设了企微却收到邮件」是 bug。 */
    if (!chOk && fbk === 'mail' && !noMail) parts.push('首选发不出去会自动回退邮件');
    return `当前：${parts.join(' → ')}`;
  }

  /**
   * v4.5.0 需求 5：企业微信区块（仅管理员）。
   * 单独抽出来是为了让 meHtml 的结构一眼能看清「有哪几组设置」，
   * 而不是让企业微信的七八行把「我的」页面撑成一锅粥。
   */
  /**
   * ★ v4.28.1 需求 1：账号映射框默认把**所有家庭成员**列出来。
   *
   * 界面上的一行是「家庭账号=企业微信 UserID」—— 左边自动填好、右边留空等管理员填，
   * 打开就知道还差谁没绑；数据库里存的仍是历史上那一套 `企微UserID=家庭账号`
   * （服务端 normalizeUserMap / userMapOf 一行都没动），只有界面上的左右顺序是反的。
   *
   * 已不在家庭里的账号（成员被删过）不再列出来 —— 那种映射本来也认不到人，
   * 留着只会让人以为「这个配置还有用」。
   */
  function wecomMapText(w) {
    const bound = new Map();          // username(小写) → 企微 UserID
    for (const line of String((w && w.userMap) || '').split(/\r?\n/)) {
      const i = line.indexOf('=');
      if (i <= 0) continue;
      const wx = line.slice(0, i).trim();
      const fam = line.slice(i + 1).trim().replace(/^@/, '');
      if (wx && fam) bound.set(fam.toLowerCase(), wx);
    }
    return (activeMembers())
      .filter((m) => m && m.username)
      .map((m) => `${m.username}=${bound.get(String(m.username).toLowerCase()) || ''}`)
      .join('\n');
  }

  /* v4.12.0：企业微信从「我的页里独立一张卡」改成「推送配置」里的展开区，
     所以这里只产出内容（不带 <section> 外壳）。 */
  function wecomSectionInner() {
    const w = state.wecom;
    const statusText = !w ? '读取中…'
      : w.ready ? '已连接'
        : w.enabled ? '配置不完整' : '推送开关已关闭';
    const statusCls = w && w.ready ? 'pref-on' : 'pref-off';
    // 反代 / 飞牛网关下页面被挂在子路径上时，回调地址也要带同样的前缀，
    // 否则企业微信打过来会 404。基址来自 meta[name=fh-base]（见文件顶部 API_BASE）。
    const base = API_BASE;
    const cb = `${location.origin}${base}/api/wecom/callback`;
    const bondN = w ? Number(w.bondCount) || 0 : 0;
    /* ★ v4.16.0 需求 4：这一块按需求重排 ——
       · 没有「一句话记账」那一行了，绑定状态挪到**账号映射输入框正下方**；
       · 账号映射整块移到**回调地址上方**（它是「认人」的唯一依据，比地址更常改）；
       · 没有「默认记账账号」：记到谁名下只看映射表；
       · 没有「日报/月报同时推送到企业微信」：报表跟提醒一样遵循各自的推送方式；
       · 没有「启用企业微信接入」：推送渠道设置里的「企业微信推送」是唯一开关。 */
    return `
        <div class="row-list">
          <div class="row">
            <!-- v4.28.11（图 3）：这行参数清单删掉 —— 点「配置」进去就看得见五个字段，列在这里只是噪音 -->
            <div class="r-label"><b>接入配置</b></div>
            <div class="row-ops">
              <span class="${statusCls}">${statusText}</span>
              <button type="button" class="btn-soft btn-sm" data-act="wecom-settings">配置</button>
            </div>
          </div>
          <div class="row row-stack">
            <div class="r-label"><b>账号映射</b></div>
            <!-- ★ v4.28.1：映射框里只有登录账号（英文），管理员未必记得谁是谁 ——
                 框上面补一行「账号 = 昵称」的对照，看一眼就知道该给哪一行填。
                 位置特意在输入框**之前**：绑定状态那句仍紧贴输入框下方，不挤走它。 -->
            <div class="wecom-map-legend">${activeMembers()
              .map((m) => `${esc(m.username)} = ${esc(m.display_name)}`).join(' · ')}</div>
            <textarea class="wecom-map" data-mk="wc-map-inline" spellcheck="false"
                      rows="${Math.min(12, Math.max(3, activeMembers().length + 1))}"
                      placeholder="alice=zhangsan&#10;bob=lisi">${esc(wecomMapText(w))}</textarea>
            <div class="wecom-map-state">
              <span class="${statusCls}">${bondN ? `已绑定 ${bondN} 个账号` : '还没绑定任何账号'}</span>
              ${bondN ? '' : '<span class="wms-hint">UserID 在企业微信管理后台「通讯录 → 成员 → 账号」里看；填好保存即可。</span>'}
            </div>
            <div class="row-ops">
              <button type="button" class="btn-soft btn-sm" data-act="wecom-map-save">保存映射</button>
            </div>
          </div>
          <div class="row">
            <div class="r-label"><b>回调地址</b>
              <small class="wecom-cb">${esc(cb)}<br>需企业微信服务器能访问到（内网穿透或公网域名）</small></div>
          </div>
        </div>
        `;
  }

  /* ── v4.5.0 需求 5：企业微信配置弹窗 ─────────────────── */

  /** 拉取企业微信配置状态（仅管理员调用；失败静默，不能影响「我的」页面渲染） */
  async function refreshWecom() {
    if (!state.me || !state.me.is_admin) return;
    try {
      const out = await api('/api/wecom');
      state.wecom = out.wecom;
    } catch {
      state.wecom = null;
    }
    freshAt.wecom = Date.now();     // v5.1.1：失败也记 —— 别让弱网时每轮都重试这一项
  }

  /* v4.10.0（差异 #42）：「关于与系统状态」的数据（进「我的」页时随其它数据一起拉） */
  async function refreshSystemStatus() {
    if (!state.me) return;
    try {
      state.systemStatus = await api('/api/me/system-status');
    } catch {
      state.systemStatus = null;
    }
    freshAt.sys = Date.now();       // v5.1.1：同上，失败也记，避免弱网时反复重试
  }

  /* v5.3.0（M1/P0-6）：「我的 → 数据备份」的状态与最近备份列表（仅管理员）。
     失败也记 freshAt，避免弱网时每轮重试；页面先用上次结果兜底。 */
  async function refreshBackupInfo() {
    if (!state.me || !state.me.is_admin) return;
    try {
      const [st, ls] = await Promise.all([
        api('/api/backup/status'),
        api('/api/backup/list?limit=20'),
      ]);
      state.backup = { status: st || null, list: (ls && ls.backups) || [] };
    } catch (err) {
      state.backup = { status: null, list: [], error: (err && err.message) || '加载失败' };
    }
    freshAt.backup = Date.now();
  }

  /** v5.3.0：备份大小的人类可读写法（B / KB / MB） */
  function backupFmtSize(n) {
    const v = Number(n) || 0;
    if (v >= 1048576) return (v / 1048576).toFixed(1) + ' MB';
    if (v >= 1024) return Math.round(v / 1024) + ' KB';
    return v + ' B';
  }

  /* ── v4.5.0 需求 5：企业微信配置弹窗 ───────────────────
     v4.16.0 需求 4：这个弹窗只留**接入凭证**五项。
     账号映射、回调地址、开关都搬到页面上的「企业微信推送」折叠区里了 ——
     一个弹窗里塞七件事，改个映射还得先找到「配置」按钮，是这次要修的主要毛病。 */
  function openWecomForm() {
    const w = state.wecom || {};
    openModal({
      title: '企业微信接入',
      body: `
        <div class="note-box">
          在企业微信管理后台建一个「自建应用」，把下面这些填进去；
          <b>接收消息</b>的 URL 与账号映射在外面的折叠区里设置。
        </div>
        <label class="field fld"><input class="fld-inp" type="text" data-mk="wc-corp" maxlength="64" value="${esc(w.corpId || '')}" placeholder="ww 开头的一串字符"><span class="flab">企业ID</span></label>
        <label class="field fld"><input class="fld-inp" type="text" data-mk="wc-agent" maxlength="20" value="${esc(w.agentId || '')}" placeholder="纯数字，例如 1000002"><span class="flab">应用AgentId</span></label>
        <label class="field fld"><input class="fld-inp" type="password" data-mk="wc-secret" maxlength="128" value=""
                 placeholder="${w.hasSecret ? '' : '填应用详情里的 Secret'}"><span class="flab">应用Secret</span></label>
        <label class="field fld"><input class="fld-inp" type="text" data-mk="wc-token" maxlength="32" value="${esc(w.token || '')}" placeholder="接收消息设置里自己填的 Token"><span class="flab">Token</span></label>
        <label class="field fld"><input class="fld-inp" type="text" data-mk="wc-aes" maxlength="43" value="${esc(w.aesKey || '')}" placeholder="43 位，点「随机获取」生成"><span class="flab">EncodingAESKey</span></label>

        <!-- v4.24.0 需求 3：可信 IP 代理 —— 服务器 IP 不固定 / 在 NAT 后时，
             改走一台固定出口 IP 的中转服务器（nginx 反代，或零依赖 Node 转发脚本）。
             部署说明随「开源前整理」从仓库里移除了，界面这里也不再指向任何文档路径。 -->
        <label class="check-line" style="margin-top:10px;">
          <input type="checkbox" data-mk="wc-proxy-on"${w.proxyEnabled ? ' checked' : ''}>
          <span><b>启用可信 IP 代理</b>（把对企微 API 的请求经固定出口 IP 的中转服务器转发）</span></label>
        <label class="field fld"><input class="fld-inp" type="text" data-mk="wc-proxy-url" maxlength="300" value="${esc(w.proxyUrl || '')}"
                 placeholder="例如 https://relay.example.com/wecom"><span class="flab">代理地址</span><small class="field-hint">（中转机上的反代基址，转发到 qyapi.weixin.qq.com）</small></label>
        <label class="field fld"><input class="fld-inp" type="password" data-mk="wc-proxy-token" maxlength="128" value=""
                 placeholder="${w.hasProxyToken ? '' : '自定义一串随机字符，中转机用它校验请求'}"><span class="flab">代理鉴权Token</span></label>
        <div class="note-box">
          启用后：白名单里只需填<b>中转服务器的固定 IP</b>，家里服务器换网 / 换机都不用再动后台。
        </div>

        <div class="note-box">
          保存后回到企业微信后台点「保存」，它会立刻发一次验证请求。<br>
          回调地址必须是<b>企业微信服务器能访问到</b>的地址（公网域名或内网穿透），内网 IP 不行。
        </div>`,
      foot: `<button type="button" class="btn-ghost" data-act="modal-close">取消</button>
        <button type="button" class="btn-ghost" data-act="wecom-test">发测试消息</button>
        <button type="button" class="btn-primary" data-act="wecom-save">保存</button>`,
    });
  }

  /** 收集弹窗里的配置。Secret 留空 → 不提交（服务端也按「不修改」处理） */
  function wecomPayloadFromForm() {
    const body = {
      corpId: fieldValue('wc-corp').trim(),
      agentId: fieldValue('wc-agent').trim(),
      token: fieldValue('wc-token').trim(),
      aesKey: fieldValue('wc-aes').trim(),
      /* v4.24.0 需求 3：可信 IP 代理（开关总是提交；URL 提交现值；token 留空 = 不改） */
      proxyEnabled: fieldChecked('wc-proxy-on'),
      proxyUrl: fieldValue('wc-proxy-url').trim(),
    };
    const sec = fieldValue('wc-secret').trim();
    if (sec) body.secret = sec;
    const pt = fieldValue('wc-proxy-token').trim();
    if (pt) body.proxyToken = pt;
    return body;
  }

  /**
   * ★ v4.28.1 需求 1：把映射框（家庭账号=企微 UserID）回写成服务端要的
   * `企微UserID=家庭账号`，顺便把「填错的」挑出来。
   *
   * 为什么还要认另一种顺序：老版本界面上是「企微UserID=家庭账号」，
   * 有人从旧截图 / 旧笔记里粘过来时不该报错 —— 只要**另一边**是家庭成员就认。
   */
  function wecomMapPayload() {
    const el = document.querySelector('#main [data-mk="wc-map-inline"]');
    if (!el) return null;
    const byName = new Map();
    for (const m of activeMembers()) {
      if (m && m.username) byName.set(String(m.username).toLowerCase(), m.username);
    }
    const out = [];
    const seen = new Set();
    const bad = [];
    String(el.value).split(/\r?\n/).forEach((raw, idx) => {
      const s = raw.trim();
      if (!s || s.startsWith('#')) return;
      const i = s.indexOf('=');
      if (i < 0) { bad.push(`第 ${idx + 1} 行少了「=」：${s}`); return; }
      const left = s.slice(0, i).trim().replace(/^@/, '');
      const right = s.slice(i + 1).trim().replace(/^@/, '');
      if (!left || !right) return;     // 只填了一边 = 这个人还没绑，跳过
      let fam; let wx;
      if (byName.has(left.toLowerCase())) { fam = byName.get(left.toLowerCase()); wx = right; }
      else if (byName.has(right.toLowerCase())) { fam = byName.get(right.toLowerCase()); wx = left; }
      else { bad.push(`第 ${idx + 1} 行左边不是家庭成员：${s}`); return; }
      if (seen.has(wx)) { bad.push(`企业微信账号「${wx}」填了两次`); return; }
      seen.add(wx);
      out.push(`${wx}=${fam}`);
    });
    return { value: out.join('\n'), bad };
  }

  /** v4.16.0：账号映射单独保存（它常改，不该逼着人重填五项凭证） */
  async function saveWecomMap() {
    const picked = wecomMapPayload();
    if (!picked) return;
    if (picked.bad.length) { toast(picked.bad[0], 'err'); return; }
    try {
      const out = await api('/api/wecom', { method: 'POST', body: { userMap: picked.value } });
      state.wecom = out.wecom;
      render();
      toast(`账号映射已保存${out.wecom && out.wecom.bondCount ? `（${out.wecom.bondCount} 个）` : ''}`, 'ok');
    } catch (err) { toast(err.message, 'err'); }
  }

  async function saveWecom(opts) {
    const silent = !!(opts && opts.silent);
    try {
      const out = await api('/api/wecom', { method: 'POST', body: wecomPayloadFromForm() });
      state.wecom = out.wecom;
      if (!silent) {
        closeModal();
        render();
        toast('企业微信配置已保存', 'ok');
      }
      return true;
    } catch (err) {
      toast(err.message, 'err');
      return false;
    }
  }

  async function testWecom() {
    // 先把表单里的配置存下来，否则测的是上一次保存的旧值（最容易让人以为「配置没生效」）
    if (!(await saveWecom({ silent: true }))) return;
    try {
      // v4.16.0：报表收件人不再是必填项，测试消息发给应用可见范围内的第一个人（不传 = 服务端挑）
      await api('/api/wecom/test', { method: 'POST', body: {} });
      toast('测试消息已发出，请到企业微信里查看', 'ok');
    } catch (err) {
      toast(err.message, 'err');
    }
  }

  /* ═══ 「我的」：7 个分区（v4.12.0 重构）═══════════════════════════
     需求把这一页拆成：外观主题 / 个人资料 / 消息提醒 / 家庭成员 / 推送配置 / 数据备份 / 系统状态。
     除「外观主题」外一律默认收起 —— 理由：这一页的控件从 8 个涨到 40 多个之后，
     不折叠的话「退出登录」要滚三屏才看得到，而它恰恰是常用的那个。

     ★ 成员权限（需求原文「成员权限仅显示外观主题、个人资料、消息提醒、家庭成员、系统状态」）：
       「推送配置」和「数据备份」只对管理员出现。前者含发件凭据、后者能整体覆盖数据，
       本来就不是「每个人自己那一摊事」。
     ★ 折叠 ≠ 藏信息：收起时标题条上有摘要（昵称/账号、开启与否、成员数、通道状态…），
       不展开也能确认「现在是什么状态」。 */
function meFold(key, icon, title, note, inner, extraCls) {
const open = !!(state.meOpen && state.meOpen[key]);
const bodyOpen = open;
/* 图标已经是 HTML（<span class="ico ...">）时给容器加 sec-ico-svg：
   .sec-ico 默认 grayscale(1)+opacity .55，单类覆盖不了那两条，必须双类。 */
const svgIcon = /^<span class="ico /.test(icon);
/* v5.0.9（方案 C）：这一行不再是「一张独立的卡」，而是**一张分组卡里的一行** ——
   外层 .me-group 负责白底 / 圆角 / 描边，行与行之间只靠 1px 线分开（iOS 分组列表）。
   所以这里去掉 card 类；.me-fold 与 .fold-body 两个钩子原样保留（测试按它们定位）。 */
return `
<section class="sec me-fold${open ? ' open' : ''}${extraCls ? ' ' + extraCls : ''}">
<button type="button" class="fold-head" data-act="me-fold" data-key="${key}" aria-expanded="${open ? 'true' : 'false'}" aria-controls="me-fold-${key}">
    <span class="sec-ico${svgIcon ? ' sec-ico-svg' : ''}" aria-hidden="true">${icon}</span>
          <span class="fh-text">
            <span class="sec-title">${esc(title)}</span>
            <span class="sec-note">${esc(note)}</span>
          </span>
          <span class="fold-caret">${open ? '收起' : '展开'}<i>${open ? '⌃' : '⌄'}</i></span>
        </button>
        <div class="fold-body${bodyOpen ? '' : ' hidden'}" id="me-fold-${key}">${inner}</div>
      </section>`;
  }

  /** 通道状态的一句话（推送配置 / 系统状态都要用） */
  function pushConfigSummary() {
    const s = state.settings || {};
    const mail = s.pushMailEnabled !== false;
    const wc = s.pushWecomEnabled !== false;
    const fs = s.pushFeishuEnabled !== false;
    const dt = s.pushDingtalkEnabled !== false;
    /* v4.24.0 需求 2：飞书 / 钉钉也是正式通道，摘要里要能一眼看到开了几条 */
    const names = [];
    if (mail) names.push('邮件');
    if (wc) names.push('企业微信');
    if (fs) names.push('飞书');
    if (dt) names.push('钉钉');
    if (!names.length) return '所有通道都关着（不会推送）';
    if (mail && wc && !fs && !dt) return '邮件 + 企业微信都开着';
    return names.join(' + ') + ' 已开启';
  }

  function meHtml() {
    const me = state.me;
    /* v5.0.0：家庭成员列表是**唯一**能看到已停用账号的地方，且只有管理员看得到。
       停用的行只给「重新启用」一个操作；数据仍原样保留（待办 / 动态 / 记录 / 账单）。 */
    const members = state.members.map((m) => `
      <div class="row member-row${m.deleted ? ' member-off' : ''}">
        ${me.is_admin && !m.deleted
          ? `<button type="button" class="avatar-link" data-act="member-info" data-id="${m.id}"
                     title="查看 ${esc(m.display_name)} 的全部参数">${avatarHtml(m.display_name)}</button>`
          : avatarHtml(m.display_name)}
        <div class="r-label">
          <b class="${m.deleted ? 'off-name' : ''}">${esc(m.display_name)}${m.id === me.id ? ' <span class="badge">我</span>' : ''}${m.is_admin ? ' <span class="badge cat">管理员</span>' : ''}${m.deleted ? ' <span class="badge off">已停用</span>' : ''}</b>
          <small>@${esc(m.username)}${m.deleted ? ' · 数据已保留' : ''}</small>
        </div>
        ${me.is_admin && !m.deleted
          ? `<button type="button" class="btn-ghost btn-sm" data-act="member-info" data-id="${m.id}"
                   title="查看 ${esc(m.display_name)} 的全部参数">查看</button>` : ''}
        ${me.is_admin && m.id !== me.id ? (m.deleted
          ? `<button type="button" class="btn-soft btn-sm" data-act="member-enable" data-id="${m.id}" data-name="${esc(m.display_name)}"
                   title="恢复该账号，所有数据原样保留">启用</button>`
          : `
          <button type="button" class="btn-ghost btn-sm" data-act="member-lock" data-id="${m.id}"
                  data-name="${esc(m.display_name)}" data-lock="${m.record_lock_enabled ? '1' : '0'}"
                  title="重置或清空该成员的记录本访问密码">访问密码</button>
          <button type="button" class="btn-ghost btn-sm" data-act="member-reset" data-id="${m.id}" data-name="${esc(m.display_name)}">重置密码</button>
          <button type="button" class="btn-danger btn-sm" data-act="member-del" data-id="${m.id}" data-name="${esc(m.display_name)}"
                  title="停用该成员（数据全部保留，可随时启用）">停用</button>`) : ''}
      </div>`).join('');

    const lockOn = me.record_lock_enabled;
    const s = state.settings || null;
    // 非管理员拿不到 /api/settings，用 prefs-global 与 /api/config 兜底显示「管理员的默认值」
    const g = state.prefsGlobal || {};
    const cfg = state.config || {};
    const sysRemindOn = s ? s.remindEnabled !== false : g.remindEnabled !== false;
    const sysRemindTime = s ? (s.remindDefaultTime || '08:00') : (g.remindDefaultTime || '08:00');
    const sysNotifyOn = s ? s.notifyOnChange !== false : g.notifyOnChange !== false;
    /* v4.14.0 需求 4：notifyKinds / notifyDigestTime / quiet* 这几个局部变量
       原本是给「家庭默认」那块表单用的；表单在 v4.13.0 就撤掉了，
       这里一并删掉，避免 `s.notifyDigestTime` 这种「读了已下线的字段」的残留。 */
    // 待发队列 / 上次扫描结果由 remindStatusBlock / notifyStatusBlock 自己渲染（见「运行状态」）

    /* 分区标题统一走 .sec-head（图标 + 标题 + 右侧备注）—— 现在由 meFold 统一产出，
       高度在 CSS 里写成同一个值，不会有的高有的矮。 */
    const secHead = (icon, title, note) => `<div class="sec-head">
        <span class="sec-ico${/^<span class="ico /.test(icon) ? ' sec-ico-svg' : ''}" aria-hidden="true">${icon}</span>
        <span class="sec-title">${esc(title)}</span>
        ${note ? `<span class="sec-note">${note}</span>` : ''}
      </div>`;

    /* —— ② 个人资料：昵称 / 头像 / 记录本密码 + 登录账号 / 修改密码 / 退出登录 ——
       需求原文：「登录账号、修改密码、退出登录归入个人资料」。
       它们本来在「数据与安全」里，但账号密码属于「我是谁」，不属于「数据怎么备份」。

       ★ v4.28.1 需求 2：改成「简洁、大气」的两组清单。
       旧版六行完全同构（左边标题 + 右边一个小按钮），既分不清哪些是资料、哪些是账号安全，
       还得逐行读小字才知道「现在是什么状态」。现在：
         · 只有两个分组标题（账号 / 安全），不加多余说明；
         · 每行右边先摆**当前值**，整行可点，行尾一个 › 就是点击暗示；
         · 「退出登录」单独一条，不和「改密码」挤在一起。
       ★ 文案顺序是刻意的：「记录本访问密码」与「已开启」之间**不留空白**，
         拼起来仍是一句「记录本访问密码已开启」（界面与测试都按这句话读）。 */
    const profItem = (o) => `<button type="button" class="prof-item${o.danger ? ' danger' : ''}" data-act="${o.act}">`
      + `<span class="pi-ico" aria-hidden="true">${o.ico}</span>`
      + `<span class="pi-main"><span class="pi-head"><b>${o.label}</b>${o.badge || ''}</span>`
      + `${o.sub ? `<small>${o.sub}</small>` : ''}</span>`
      + `${o.val ? `<span class="pi-val">${o.val}</span>` : ''}`
      + '<span class="pi-go" aria-hidden="true">›</span></button>';

    const profileBody = `
        <div class="prof">
          <div class="prof-cap">账号</div>
          <div class="prof-list">
            ${profItem({ ico: '<span class="ico ico-user" aria-hidden="true"></span>', act: 'me-rename', label: '昵称',
              val: esc(me.display_name) })}
            ${profItem({ ico: '<span class="ico ico-image" aria-hidden="true"></span>', act: 'me-avatar', label: '头像',
              val: me.avatar ? '自定义' : '默认' })}
            ${profItem({ ico: '<span class="ico ico-at" aria-hidden="true"></span>', act: 'me-username', label: '登录账号',
              val: `当前：@${esc(me.username)}` })}
          </div>
          <div class="prof-cap">安全</div>
          <div class="prof-list">
            ${profItem({ ico: '<span class="ico ico-key" aria-hidden="true"></span>', act: 'record-lock', label: '记录本访问密码',
              badge: `<span class="pi-badge${lockOn ? ' on' : ''}">${lockOn ? '已开启' : '未开启'}</span>` })}
            ${profItem({ ico: '<span class="ico ico-vis-private" aria-hidden="true"></span>', act: 'me-password', label: '修改密码',
              sub: '改完本机退出，需要重新登录' })}
          </div>
          <button type="button" class="btn-ghost prof-exit" data-act="me-logout">退出登录</button>
        </div>`;

    /* —— ③ 消息提醒 ——
       v4.13.0（问题 9）：**不再有独立的「家庭默认」表单**。
       原来的结构是「我的接收方式」+「家庭默认（管理员可改）」两套控件，
       管理员要改个提醒时间得先搞清「这行是改我的还是改全家的」。
       现在只有一套入口：点「待办提醒 / 内容通知 → 设置」——
         · 管理员：弹窗里改的就是全家的默认值（写 /api/settings）；
         · 成员：弹窗里选「跟随管理员 / 开启 / 关闭」，跟随即沿用管理员那份。
       运行状态（消息到底发没发出去）留在这一块，管理员和成员都能看。 */
    const notifyBody = `
        <div class="sub-head">我的接收方式</div>
        <div class="row-list">
          <div class="row">
            <div class="r-label"><b>收件邮箱</b>
              <small>${me.notify_email ? '当前：' + esc(me.notify_email) : '未设置'}</small></div>
            <button type="button" class="btn-ghost btn-sm" data-act="notify-email">设置</button>
          </div>
          <div class="row">
            <div class="r-label"><b>推送方式</b>
              <small>${pushChannelSummary(me)}</small></div>
            <button type="button" class="btn-ghost btn-sm" data-act="push-channel">设置</button>
          </div>
          <div class="row">
            <div class="r-label"><b>待办提醒</b>
              <small>${prefsSummary('remind')}</small></div>
            <button type="button" class="btn-soft btn-sm" data-act="prefs-open" data-which="remind">设置</button>
          </div>
          <div class="row">
            <div class="r-label"><b>内容通知</b>
              <small>${prefsSummary('notify')}</small></div>
            <button type="button" class="btn-soft btn-sm" data-act="prefs-open" data-which="notify">设置</button>
          </div>
          <div class="row">
            <div class="r-label"><b>记账推送</b>
              <small>${me.is_admin ? billPushSummary() : billChannelSummary(me)}</small></div>
            <button type="button" class="btn-soft btn-sm" data-act="bill-push-open">设置</button>
          </div>
          ${me.is_admin ? `
          <!-- v4.23.0 需求 5：推送日志（管理员）。所有推送逐条留痕，可一键清空。 -->
          <div class="row">
            <div class="r-label"><b>推送日志</b>
              </div>
            <button type="button" class="btn-ghost btn-sm" data-act="push-logs-open">查看</button>
          </div>` : ''}
        </div>
        `;

    /* —— ⑤ 推送配置（仅管理员）——
       需求原文：「发件邮箱移入推送配置并支持勾选邮件／企业微信推送后展开配置」。
       两个勾选框是**家庭级总开关**（config.pushMailEnabled / pushWecomEnabled），
       勾上立刻生效（不依赖下面的保存按钮），勾上后才展开各自的详细配置。 */
    const mailOn = s ? s.pushMailEnabled !== false : true;
    const wecomOn = s ? s.pushWecomEnabled !== false : true;
    /* v4.13.0（问题 5）：上次推送 —— 排查「怎么没收到」的第一手信息。
       记的是**最近一次**主动推送（待办提醒 / 内容通知 / 报表 / 发件箱冲刷），
       由服务端 push.deliver 每次成功后写入；刷新按钮重新拉一次设置即可。 */
    const lp = (s && s.pushLast) || null;
    const lpCh = lp && Array.isArray(lp.channels) && lp.channels.length
      ? lp.channels.map((x) => ({ wecom: '企业微信', mail: '邮件', feishu: '飞书', dingtalk: '钉钉' }[x] || x)).join(' + ')
      : '';
    const lpText = !lp
      ? '还没有推送记录（有待办提醒或内容通知发出后会记在这里）'
      : `${esc(fmtTime(lp.at) || lp.at || '')} · <b>${lp.ok ? '成功' : '未送达'}</b>`
        + ` · 渠道：${esc(lpCh || '无')}`
        + `${lp.deferred ? ` · 免打扰缓发 ${Number(lp.deferred) || 0} 条` : ''}`
        + `${lp.subject ? ` · ${esc(lp.subject)}` : ''}`
        + `${(lp.errors && lp.errors.length) ? `<br><span class="warn-text">${esc(lp.errors[0])}</span>` : ''}`;
    /* ★ v4.16.0 需求 4：邮件 / 企业微信两块改成「点标题折叠配置」。
       · 标题本身是按钮（不是整行）：勾选框和标题挨在一起时，点哪儿会开关掉通道的歧义太大；
       · 开关仍然只有勾选框那一个 —— 折叠只影响**看不看得到配置**，不影响开没开；
       · 关掉的通道不必展开（配置留着，重新勾上就回来）。 */
    /* v4.28.5 需求 2：四条通道一律默认收起，点哪条只开哪条。
       ★ 读取只认「显式 true」：老写法 `!== false` 会把 undefined 当展开，
         于是没写进 state 的飞书 / 钉钉一进页面就是展开的。 */
    const isOpen = (ch) => !!(state.pushOpen && state.pushOpen[ch]);
    const mailOpen = mailOn && isOpen('mail');
    const wecomOpen = wecomOn && isOpen('wecom');
    /* v4.24.0 需求 2：飞书 / 钉钉群机器人 —— 与邮件 / 企微同一套「勾选框 + 折叠配置」交互 */
    const fsOn = s ? s.pushFeishuEnabled !== false : true;
    const dtOn = s ? s.pushDingtalkEnabled !== false : true;
    const fsOpen = fsOn && isOpen('feishu');
    const dtOpen = dtOn && isOpen('dingtalk');
    const fsSt = (s && s.feishuStatus) || {};
    const dtSt = (s && s.dingtalkStatus) || {};
    /* 一块群机器人通道的配置区（飞书 / 钉钉同构，只有文案与接口名不同）
       v4.28.11（图 1 / 图 2 / 图 6）：删掉折叠头那行「已配置 · 群机器人建在哪个群…」、
       Webhook 下的「已配置：https://…」、加签密钥左侧的解释 ——
       开没开看右边那个复选框，配没配看输入框是不是空着的。 */
    const hookBox = (which, label, open, on, st) => `
        <div class="row-list">
          <div class="row">
            <div class="r-label">
              <b><button type="button" class="fold-title" data-act="push-fold" data-which="${which}"
                         aria-expanded="${open ? 'true' : 'false'}">${label}推送</button>
                 <span class="fold-caret">${open ? '⌃' : '⌄'}</span></b></div>
            <label class="check-line"><input type="checkbox" data-act="push-${which}-toggle"${on ? ' checked' : ''}>
              <span>启用</span></label>
          </div>
        </div>
        <div class="push-sub${open ? '' : ' hidden'}" id="push-${which}-box">
          <div class="row-list">
            <div class="row row-stack">
              <div class="r-label"><b>Webhook 地址</b></div>
              <input type="text" data-mk="hook-${which}-webhook" maxlength="500"
                     value="" placeholder="${st.configured ? '' : (which === 'feishu' ? 'https://open.feishu.cn/open-apis/bot/v2/hook/…' : 'https://oapi.dingtalk.com/robot/send?access_token=…')}">
            </div>
            <div class="row"><div class="r-label"><b>加签密钥</b></div>
              <input type="password" data-mk="hook-${which}-secret" maxlength="100" value="" placeholder="留空不改"></div>
          </div>
          <div class="status-ops">
            <button type="button" class="btn-primary btn-sm" data-act="hooks-save" data-which="${which}">保存${label}配置</button>
            <button type="button" class="btn-ghost btn-sm" data-act="hooks-test" data-which="${which}">发测试消息</button>
          </div>
        </div>`;
    const pushBody = `
        <div class="row-list">
          <div class="row">
            <div class="r-label"><b>上次推送</b><small>${lpText}</small></div>
            <button type="button" class="btn-ghost btn-sm" data-act="push-last-refresh">刷新</button>
          </div>
          <div class="row">
            <div class="r-label">
              <b><button type="button" class="fold-title" data-act="push-fold" data-which="mail"
                         aria-expanded="${mailOpen ? 'true' : 'false'}">邮件推送</button>
                 <span class="fold-caret">${mailOpen ? '⌃' : '⌄'}</span></b></div>
            <label class="check-line"><input type="checkbox" data-act="push-mail-toggle"${mailOn ? ' checked' : ''}>
              <span>启用</span></label>
          </div>
        </div>
        <div class="push-sub${mailOpen ? '' : ' hidden'}" id="push-mail-box">
          <div class="row-list">
            <div class="row"><div class="r-label"><b>SMTP 服务器</b></div>
              <input type="text" class="inp-compact" data-mk="smtpHost" maxlength="100" value="${esc((s && s.smtpHost) || 'smtp.qq.com')}"></div>
            <div class="row"><div class="r-label"><b>端口</b></div>
              <input type="number" class="inp-compact" data-mk="smtpPort" min="1" max="65535" value="${Number(s && s.smtpPort) || 465}"></div>
            <div class="row"><div class="r-label"><b>发件邮箱</b></div>
              <input type="email" class="inp-compact" data-mk="smtpUser" maxlength="254" value="${esc((s && s.smtpUser) || '')}" placeholder="you@qq.com"></div>
            <div class="row"><div class="r-label"><b>授权码</b>
              ${s && s.hasSmtpPass ? '' : '<small>不是登录密码，是邮箱设置里的「授权码」</small>'}</div>
              <input type="password" class="inp-compact" data-mk="smtpPass" maxlength="200" value="" placeholder="留空不改"></div>
          </div>
          <div class="status-ops">
            <button type="button" class="btn-primary btn-sm" data-act="push-save-mail">保存邮件配置</button>
            <button type="button" class="btn-ghost btn-sm" data-act="settings-test-mail">发测试邮件</button>
          </div>
        </div>
        <div class="row-list">
          <div class="row">
            <div class="r-label">
              <b><button type="button" class="fold-title" data-act="push-fold" data-which="wecom"
                         aria-expanded="${wecomOpen ? 'true' : 'false'}">企业微信推送</button>
                 <span class="fold-caret">${wecomOpen ? '⌃' : '⌄'}</span></b>
              </div>
            <label class="check-line"><input type="checkbox" data-act="push-wecom-toggle"${wecomOn ? ' checked' : ''}>
              <span>启用</span></label>
          </div>
        </div>
        <div class="push-sub${wecomOpen ? '' : ' hidden'}" id="push-wecom-box">
          ${wecomSectionInner()}
        </div>
        ${hookBox('feishu', '飞书', fsOpen, fsOn, fsSt)}
        ${hookBox('dingtalk', '钉钉', dtOpen, dtOn, dtSt)}
        `;

    /* —— ⑥ 数据备份（仅管理员）——
       v5.3.0（M1/P0-2 + P0-6）：新增「每日自动备份（服务器落盘）/ 立即备份 / 校验 / 下载归档 /
       按归档恢复」，旧的 JSON 导出与恢复保留为小数据量兼容通道（入口不变）。 */
    const backupBody = (() => {
      const b = state.backup || null;
      const st = (b && b.status) || null;
      const bk = st && st.last;
      const list = (b && b.list) || [];
      const timeOf = (iso) => {
        try { return new Date(iso).toLocaleString('zh-CN', { hour12: false }); } catch { return String(iso || ''); }
      };
      const planTime = (st && st.schedule && st.schedule.time)
        || (state.settings && state.settings.backupTime) || '03:30';
      const lastLine = bk
        ? `最近备份：${esc(timeOf(bk.finishedAt || bk.startedAt))} · ${esc(backupFmtSize(bk.totalBytes))} · 校验${bk.integrity === 'ok' ? '通过' : '异常'}`
        : (b && b.error ? `状态读取失败：${esc(b.error)}` : (b ? '还没有备份过' : '正在读取备份状态…'));
      const bkRow = (r) => {
        const ok = r.status === 'ok';
        return `
          <div class="row">
            <div class="r-label"><b>${esc(r.kind === 'manual' ? '手动备份' : '自动备份')} · ${esc(timeOf(r.startedAt))}</b>
              <small>${ok
                ? `${esc(backupFmtSize(r.totalBytes))} · 上传文件 ${Number(r.uploadsFiles) || 0} 个 · 校验${r.integrity === 'ok' ? '通过' : '异常'}`
                : `失败：${esc(r.error || '未知原因')}`}</small></div>
            ${ok ? `<span class="bk-acts">
              <button type="button" class="btn-ghost btn-sm" data-act="backup-verify" data-id="${esc(r.id)}">校验</button>
              <button type="button" class="btn-ghost btn-sm" data-act="backup-dl-one" data-id="${esc(r.id)}">下载</button>
              <button type="button" class="btn-ghost btn-sm" data-act="backup-restore-id" data-id="${esc(r.id)}">恢复</button>
            </span>` : ''}
          </div>`;
      };
      /* v5.6.1 需求 2：不再把每一份备份都铺在页面上 —— 主界面只显示最近一份，
         其余收进折叠区「全部备份记录」；旧的 JSON 备份导出 / 恢复入口已删除。 */
      const latest = list[0] || null;
      const older = list.slice(1);
      return `
        <div class="row-list">
          <div class="row">
            <div class="r-label"><b>每日自动备份 ${esc(planTime)}</b>
              <small>${lastLine}<br>保留 7 日 + 4 周 + 6 月 · 快照与上传文件都留在服务器本地，不占第二份磁盘</small></div>
            <button type="button" class="btn-soft btn-sm" data-act="backup-run"${st && st.running ? ' disabled' : ''}>立即备份</button>
          </div>
          ${latest ? `<div class="sub-head">最近备份</div>${bkRow(latest)}` : ''}
          ${older.length ? `<details class="bk-more">
            <summary>全部备份记录（共 ${list.length} 份，点开查看）</summary>
            <div class="row-list bk-old-list">${older.map(bkRow).join('')}</div>
          </details>` : ''}
          <div class="row">
            <div class="r-label"><b>上传归档恢复</b><small>选择 .tar 备份归档（上面的「下载」得到），整体替换现有数据，不可撤销</small></div>
            <button type="button" class="btn-ghost btn-sm" data-act="backup-restore-tar">选择归档</button>
          </div>
        </div>
        <input type="file" accept="application/x-tar,.tar" class="hidden" id="restore-tar-file">`;
    })();

    /* v6.0.4：「我的」页就用方案 A（一张分组卡里折叠）。
       B（卡片墙）与 C（分段）连同临时切换条一起删掉了 —— 留着两套就等于
       两套都得跟着改，迟早分叉。 */
    return `<div class="me-plan">` + `
      <!-- v5.0.9（方案 C）：这一块就是「我的」页的大标题区 —— 昵称放大成 h1，
           身份徽章与锁状态跟在下面一行；头像、.who b、data-act 全部原样保留。 -->
      <div class="page-hero me-hero">
        <div class="me-head">
          <button type="button" class="avatar-btn" data-act="me-avatar" title="点击更换头像">
            ${avatarHtml(me.display_name, 'me-avatar')}
            <span class="avatar-pen" aria-hidden="true">✎</span>
          </button>
          <div class="who">
            <b class="hero-title">${esc(me.display_name)}</b>
            <!-- v6.8.0 需求 6：身份区不再重复展示记录本锁状态（个人资料里有入口），
                 这里只留账号与管理员徽章。 -->
            <div class="me-sub hero-sub"><span class="me-handle">@${esc(me.username)}</span>${me.is_admin
              ? '<span class="badge cat">管理员</span>' : ''}</div>
          </div>
        </div>
        <!-- v6.6.0 需求 4：外观主题搬进上面这块身份区，缩成一行小胶囊。
             它原来是一整张卡（分区标题 + 四张预览卡），在首屏占掉近两百像素，
             而它半个月也未必点一次。现在它是身份的一部分：我是谁、我用什么颜色，
             一起读。四枚胶囊仍是 [data-act="theme-pick"]，aria-pressed 照旧。 -->
        <div class="me-themes" role="group" aria-label="外观主题">
          ${THEMES.map((t) => `
            <button type="button" class="me-theme${state.theme === t ? ' on' : ''}"
                    data-act="theme-pick" data-theme="${t}" title="${esc(THEME_META[t].desc)}"
                    aria-pressed="${state.theme === t ? 'true' : 'false'}">
              <span class="theme-swatch f-${t}" aria-hidden="true"><i></i><i></i><i></i></span>
              <span class="mt-name">${THEME_META[t].name}</span>
            </button>`).join('')}
        </div>
      </div>

      <!-- v5.6.2 需求 5：「我的」页菜单按使用场景重新分组（账号 / 家庭与消息 / 记账与智能 / 数据与系统），
           每组一张 iOS 分组卡；八个分区与 key 顺序保持不变。 -->
      <div class="me-grp">
      <div class="me-grp-head"><span class="me-grp-t">账号</span><span class="me-grp-s">昵称 · 头像 · 登录与安全</span></div>
      <div class="card me-group">
      ${meFold('profile', '<span class="ico ico-user" aria-hidden="true"></span>', '个人资料',
        `${esc(me.display_name)} · @${esc(me.username)}`, profileBody)}
      </div>
      </div>

      <div class="me-grp">
      <div class="me-grp-head"><span class="me-grp-t">家庭与消息</span><span class="me-grp-s">成员 · 提醒 · 推送</span></div>
      <div class="card me-group">
      ${meFold('members', '<span class="ico ico-vis-family" aria-hidden="true"></span>', '家庭设置和成员', `${activeMembers().length} 人`, `
        ${me.is_admin && s ? `
        <div class="sub-head">家庭设置</div>
        <div class="row-list">
          <div class="row">
            <div class="r-label"><b>注册与登录</b>
              <small>注册${s.allowRegister ? '开放' : '已关闭'} · 免登录 ${s.sessionTtlHours} 小时<br>
                图片 ${esc(String(cfg.imageMaxMb || s.imageMaxMb || 10))}MB · 附件 ${esc(String(cfg.fileMaxMb || s.fileMaxMb || 20))}MB · 视频 ${esc(String(cfg.videoMaxMb || s.videoMaxMb || 50))}MB</small></div>
            <button type="button" class="btn-soft btn-sm" data-act="admin-settings">设置</button>
          </div>
        </div>` : ''}
        <div class="sub-head sub-head-row">成员（${activeMembers().length} 人）</div>
        <div class="row-list">${members}</div>${
          me.is_admin && state.members.some((m) => m.deleted)
            ? '<div class="off-hint">已停用账号仅在此处可见，数据全部保留，可随时启用。</div>' : ''}`)}

      ${meFold('notify', '<span class="ico ico-bell" aria-hidden="true"></span>', '消息推送设置',
        `${pushChannelSummary(me)} · 待办提醒${sysRemindOn ? '开' : '关'} · 内容通知${sysNotifyOn ? '开' : '关'}`,
        notifyBody)}

      ${me.is_admin ? meFold('push', '<span class="ico ico-mail" aria-hidden="true"></span>', '推送渠道设置', pushConfigSummary(), pushBody) : ''}
      </div>
      </div>

      <div class="me-grp">
      <div class="me-grp-head"><span class="me-grp-t">记账与智能</span><span class="me-grp-s">AI 识别 · 分类与预算</span></div>
      <div class="card me-group">
      ${me.is_admin ? meFold('ai', '<span class="ico ico-settings" aria-hidden="true"></span>', 'AI 参数设置', billAiSummary(), billAiBodyHtml()) : ''}

      ${meFold('cat', '<span class="ico ico-tag" aria-hidden="true"></span>', '记账分类与预算', billCatSummary(), billCatBodyHtml())}
      </div>
      </div>

      <div class="me-grp">
      <div class="me-grp-head"><span class="me-grp-t">数据与系统</span><span class="me-grp-s">备份 · 运行状态</span></div>
      <div class="card me-group">
      ${me.is_admin ? meFold('backup', '<span class="ico ico-database" aria-hidden="true"></span>', '数据备份', '导出 / 恢复', backupBody) : ''}

      ${meFold('system', '<span class="ico ico-info" aria-hidden="true"></span>', '系统状态', `v${esc((state.config && state.config.version) || '?')}`, systemStatusHtml(s, g, cfg))}
      </div>
      </div>

      <div class="app-foot">${brandFootHtml()}</div>` + '</div>';
  }

  /* ═══ 系统状态（v4.12.0：从「关于与系统状态」扩成「管理员的默认配置一览」）═══
     需求原文：系统状态展示管理员默认配置（推送方式、各内容默认推送时间、
     家庭设置、文件视频上传限制等）。成员也能看，让「为什么我收不到提醒」
     能在界面上自己找到答案，而不是只能去问管理员。
     ★ v4.15.0 需求 4：原来是一列「粗标题 + 一长串小字」的 row，七到九行读下来
       又长又糊。现在改成两张指标卡（运行环境 / 默认推送）各四个格子，
       地址型的长值（数据库、状态）压进格子里的短文案，需要细看的留在
       「家庭设置」和「推送渠道设置」各自的分区里 —— 这里只回答「是什么」。 */
  function systemStatusHtml(s, g, cfg) {
    const st = state.systemStatus;
    const me = state.me || {};
    const ver = (state.config && state.config.version) || '?';
    const pushText = s
      ? ((s.pushMailEnabled !== false && s.pushWecomEnabled !== false) ? '邮件 + 企业微信'
        : (s.pushMailEnabled !== false ? '只用邮件' : (s.pushWecomEnabled !== false ? '只用企业微信' : '两个都关着')))
      : '跟随管理员';
    const remindTime = s ? (s.remindDefaultTime || '08:00') : ((g && g.remindDefaultTime) || '08:00');
    const quietS = s ? String(s.notifyQuietStart || '') : String((g && g.notifyQuietStart) || '');
    const quietE = s ? String(s.notifyQuietEnd || '') : String((g && g.notifyQuietEnd) || '');
    const rep = (state.billMeta && state.billMeta.reports) || null;
    const billText = !rep || rep.reportsEnabled === undefined
      ? '以管理员设置为准'
      : (rep.reportsEnabled === false ? '已关闭' : `每天 ${rep.dailyTime || '21:00'}`);
    /* 环境体检：AI 与数据库两件事最容易「悄悄坏掉」，用徽标先给结论 */
    const aiOk = !!(st && st.aiConfigured) && !!st.aiEnabled;
    const envPill = !st ? rsPill('warn', '加载中')
      : (aiOk ? rsPill('ok', '运行正常') : rsPill('warn', 'AI 未就绪'));
    return `
      <div class="sys-status">
        <div class="run-state">
          <div class="rs-head"><span class="rs-title">运行环境</span>${envPill}</div>
          <div class="rs-grid">
            ${rsCell('软件版本', `v${ver}`)}
            ${rsCell('数据库', st ? `${st.dbKind} · ${st.journalMode} · ${st.dbSizeMb}MB` : '加载中…', '', true)}
            ${rsCell('AI 截图识别', st ? (st.aiConfigured ? (st.aiEnabled ? '已配置 · 启用' : '已配置 · 停用') : '未配置') : '加载中…')}
            ${rsCell('上传上限', `图片 ${esc(String(cfg.imageMaxMb || (s && s.imageMaxMb) || 10))}MB · 附件 ${esc(String(cfg.fileMaxMb || (s && s.fileMaxMb) || 20))}MB · 视频 ${esc(String(cfg.videoMaxMb || (s && s.videoMaxMb) || 50))}MB`, '', true)}
          </div>
        </div>
        <div class="run-state">
          <div class="rs-head"><span class="rs-title">默认推送</span>
            ${(s ? s.pushMailEnabled !== false || s.pushWecomEnabled !== false : true) ? rsPill('ok', '已配置') : rsPill('off', '两个通道都关着')}</div>
          <div class="rs-grid">
            ${rsCell('推送方式', pushText + ` · 我：${PUSH_LABEL[pushChannelOf(me)] || '企业微信'}`, '', true)}
            ${rsCell('待办提醒', `${s ? (s.remindEnabled !== false ? '开' : '关') : ((g && g.remindEnabled !== false) ? '开' : '关')} · 默认 ${remindTime}`, '', true)}
            ${rsCell('内容通知', (quietS && quietE) ? `免打扰 ${quietS}–${quietE} 后合并 · 上限 ${notifyMaxPerMin()}/分` : `变更即发 · 上限 ${notifyMaxPerMin()}/分`, '', true)}
            ${rsCell('记账推送', billText)}
          </div>
        </div>
        <!-- v4.28.11（图 5）：底部这行「注册已关闭 · 免登录 720 小时 · 数据保存在你自己的服务器上」删掉 ——
             前两项在上面「家庭设置」里就有开关，第三项是产品宣传，不该占系统状态的位置。 -->
        ${s ? '' : '<div class="rs-line">家庭设置仅管理员可查看</div>'}
      </div>`;
  }

  /* ═══ v4.16.0 需求 1：「记账推送」的独立弹窗 ═══════════════════
     需求原文：把记账推送改成与待办提醒、内容通知一致 —— 点设置项开独立弹窗。
     好处不只是「看起来一致」：这三个都是「一类消息发不发、什么时候发」，
     留在页面里内联展开时，一屏能同时看到三个表单，改完不知道点哪个保存是对的。
     弹窗里只有一件事，底部按钮也就只有一件事。
     ★ 弹窗开着时，里面的开关点完要**就地重绘 body**（render() 只负责主页面，
       不会碰弹窗）—— 否则勾完「每日日报」文案不变，看起来像没生效。 */
  function openBillPushForm() {
    openModal({
      title: '记账推送',
      body: billPushBodyHtml(),
      foot: `<button type="button" class="btn-ghost" data-act="modal-close">关闭</button>
        <div class="spacer"></div>
        <button type="button" class="btn-ghost" data-act="bill-report-test">试发一次</button>`,
      onMount: (layer) => { layer.dataset.modalKind = 'bill-push'; },
    });
  }

  /** 记账推送弹窗开着时，用它把表单内容刷成最新状态（不重建弹窗、不丢滚动位置） */
  function paintBillPushForm() {
    const layer = $('#modal-layer');
    if (!layer || layer.dataset.modalKind !== 'bill-push') return;
    const body = layer.querySelector('.modal-body');
    if (body) body.innerHTML = billPushBodyHtml();
  }

  /* ═══ v4.23.0 需求 5：推送日志 ═════════════════════════════
     为什么不做成页面里的一张长列表：日志是「排查时才看」的东西，
     常驻会把设置页拉得很长。放在弹窗里，查完就关。
     ★ 只展示不解释猜测：ok=false 的条目下面直接写服务端给的原因
       （没配邮箱 / 企微失败后补邮件成功 / 免打扰缓发…），不做二次翻译。 */
  const PUSH_KIND_CN = {
    remind: '待办提醒', record: '记录本提醒', notify: '内容通知',
    bill: '记账推送', outbox: '免打扰缓发', test: '测试邮件', push: '其他推送',
  };
  const PUSH_CH_CN = { mail: '邮件', wecom: '企业微信', '': '无通道' };

  function pushLogsHtml(logs) {
    if (!logs.length) {
      return '<div class="note-box">还没有推送记录。</div>';
    }
    return `<div class="push-logs">${logs.map((l) => `
        <div class="push-log${l.ok ? '' : ' fail'}">
          <div class="pl-head">
            <span class="pl-kind">${esc(PUSH_KIND_CN[l.kind] || l.kind || '推送')}</span>
            <span class="pl-who">${esc(l.userName || '—')}</span>
            <span class="pl-ch">${esc(PUSH_CH_CN[l.channel] || l.channel || '无通道')}</span>
            <span class="pl-ok">${l.ok ? '已发出' : '未送达'}</span>
          </div>
          <div class="pl-sub">${esc(fmtTime(l.at) || l.at || '')}${l.subject ? ` · ${esc(l.subject)}` : ''}</div>
          ${l.detail ? `<div class="pl-detail">${esc(l.detail)}</div>` : ''}
        </div>`).join('')}</div>`;
  }

  async function openPushLogs() {
    let logs = [];
    try {
      const out = await api('/api/settings/push-logs?limit=200');
      logs = (out && out.logs) || [];
    } catch (err) { toast(err.message, 'err'); return; }
    openModal({
      title: '推送日志',
      /* v4.28.11（图 7）：只留「最近 200 条（库里保留最近 3000 条）。」——
         「未送达下面写着原因…」那半句是在教人怎么读日志，而日志本身每一行就写着原因。 */
      body: `<div class="note-box">最近 200 条（库里保留最近 3000 条）。</div>${pushLogsHtml(logs)}`,
      foot: `<button type="button" class="btn-danger btn-sm" data-act="push-logs-clear">清除日志</button>
        <div class="spacer"></div>
        <button type="button" class="btn-ghost" data-act="modal-close">关闭</button>`,
    });
  }

  async function clearPushLogs() {
    if (!window.confirm('确定清除全部推送日志吗？\n\n只删日志，不影响任何待办、账单或提醒设置。')) return;
    try {
      const out = await api('/api/settings/push-logs/clear', { method: 'POST' });
      toast(`已清除 ${Number(out.cleared) || 0} 条推送日志`, 'ok');
      await openPushLogs();
    } catch (err) { toast(err.message, 'err'); }
  }

  /* ═══ 弹窗 ═══════════════════════════════════════════════ */

  /* v4.28.11 需求 1：移动端全屏弹窗跟随「视觉视口」高度。
     iOS 键盘弹起时 layout viewport 不变，100dvh 也不变 → 输入框会被键盘盖住；
     visualViewport.height 才是真正可见的那一块。没这个 API 的浏览器回落到 100dvh。 */
  function syncModalViewport() {
    const layer = $('#modal-layer');
    if (!layer || !layer.classList.contains('is-fullscreen')) return;
    const vv = window.visualViewport;
    const h = vv && vv.height ? vv.height : window.innerHeight;
    layer.style.setProperty('--modal-h', Math.round(h) + 'px');
  }
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', syncModalViewport);
    window.visualViewport.addEventListener('scroll', syncModalViewport);
  }

  /* v5.5.0（M3/P2-1）：弹窗焦点管理 —— 记录打开弹窗的触发元素，关闭时把焦点还回去 */
  let lastModalFocus = null;

  function openModal(opts) {
    /* 先记下触发元素再关旧弹窗（openModal 内部 closeModal(true) 不会把焦点还掉） */
    const prevFocus = (typeof document !== 'undefined') ? document.activeElement : null;
    closeModal(true);
    if (prevFocus && prevFocus !== document.body) lastModalFocus = prevFocus;
    const layer = document.createElement('div');
    layer.className = 'modal-layer';
    layer.id = 'modal-layer';
    /* ★ v4.28.11 需求 1：长表单（待办 / 发帖 / 记录）在移动端全屏。
       PC 端由 CSS 媒体查询挡住，class 挂上也不影响居中卡片。 */
    if (opts.fullscreen) layer.classList.add('is-fullscreen');
    layer.innerHTML = `
      <div class="modal" role="dialog" aria-modal="true">
        <div class="modal-head">
          <h3>${esc(opts.title)}</h3>
          <button type="button" class="icon-btn" data-act="modal-close">✕</button>
        </div>
        <div class="modal-body">${opts.body}</div>
        <div class="modal-foot">${opts.foot || '<button type="button" class="btn-ghost" data-act="modal-close">关闭</button>'}</div>
      </div>`;
    layer.addEventListener('mousedown', (e) => { if (e.target === layer) closeModal(); });
    $('#modal-root').appendChild(layer);
    if (opts.fullscreen) syncModalViewport();
    /* v5.5.0（M3/P2-1）：焦点移入弹窗里第一个可交互元素（跳过「关闭/✕」，优先输入框与主操作）；
       onMount 之后若再指定了 focus，以 onMount 为准。 */
    try {
      const f = $$('button:not([disabled]), [href], input:not([type="hidden"]):not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])', layer);
      const target = f.find((x) => {
        const act = x.getAttribute ? String(x.getAttribute('data-act') || '') : '';
        return act !== 'modal-close';
      }) || f[0];
      if (target && typeof target.focus === 'function') target.focus();
    } catch { /* 焦点移动失败不影响弹窗打开 */ }
    if (opts.onMount) opts.onMount(layer);
  }

  function closeModal(keepFocus) {
    const el = $('#modal-layer');
    /* v4.3.3 需求 6：关掉「新建记录」弹窗之前，先把当前内容落成草稿。
       不在这里兜一次的话，用户「敲完最后一句直接点取消/关掉」就白写了 ——
       0.8 秒的 debounce 还没到，DOM 已经没了，什么都读不到。
       `recCommitted` 由「保存成功 / 主动丢弃草稿」两条路径置位，
       避免刚保存完又把同一条存回草稿。
       v4.28.15：**编辑态也算**（原来只认 new）—— 用户的要求是「编辑内容时
       自动保存草稿，退出或刷新后可恢复」，点取消/✕ 正是最常见的退出方式。
       三张表单各存各的键（见 editDraftKey），互不干扰。 */
    if (el && el.dataset.recCommitted !== '1') {
      try { saveRecordDraftNow(); } catch { /* 存草稿失败不能挡住关闭 */ }
    }
    if (el && el.dataset.todoCommitted !== '1') {
      try { saveTodoDraftNow(); } catch { /* 同上 */ }
    }
    if (el && el.dataset.postCommitted !== '1') {
      try { savePostEditDraftNow(); } catch { /* 同上 */ }
    }
    if (el) el.remove();
    /* v6.0.1：记录详情已经是**页内视图**，关弹窗时一并退回列表 ——
       从详情点「编辑」、保存完正好回到列表，不用再点一次返回。
       （详情自己的返回按钮走 rec-close，不会经过这里。） */
    recViewId = null;
    /* v6.0.3：PC 端的记录查看弹窗同样要清 —— 否则关掉之后 recRefreshView
       还会拿着一个已经不存在的 id 去刷 holder（刷不到，但状态是脏的）。 */
    recModalId = null;
    /* v5.5.0（M3/P2-1）：关闭后把焦点归还给触发元素（openModal 内部调用时传 true，不归还） */
    if (keepFocus !== true && lastModalFocus) {
      const t = lastModalFocus;
      lastModalFocus = null;
      try { if (t && t.isConnected && typeof t.focus === 'function') t.focus(); } catch { /* 忽略 */ }
    }
  }

  /* ★ 取值范围是「弹窗优先，其次页面本体」。
     早先只查 `#modal-layer`，于是**记账设置页**里的两处输入框（百度 OCR 的
     API Key / Secret Key、以及「新增分类」）永远读成空字符串：
       · 保存密钥 → 「两项都空着，没有需要保存的内容」
       · 添加分类 → 「请先填分类名称」
     用户明明填了字却被告知没填，是最伤信任的一类 bug。
     这两处输入框本来就不在弹窗里（记账设置是页面里的一个视图），所以取值要覆盖页面本体。
     弹窗优先的次序不能反过来：同名 key 若同时存在于弹窗与页面，弹窗里那份才是用户正在编辑的。 */
  function fieldValue(key) {
    const el = document.querySelector(`#modal-layer [data-mk="${key}"]`)
      || document.querySelector(`#main [data-mk="${key}"]`);
    return el ? el.value : '';
  }
  function fieldChecked(key) {
    const el = document.querySelector(`#modal-layer [data-mk="${key}"]`)
      || document.querySelector(`#main [data-mk="${key}"]`);
    return !!(el && el.checked);
  }
  /* 清空某个取值字段（弹窗或页面本体）。道理同 clearBillInput：
     `<input>` 的 value 是 DOM 属性、改不动 outerHTML，最小重绘不会替你把它清掉。 */
  function clearField(key) {
    const el = document.querySelector(`#modal-layer [data-mk="${key}"]`)
      || document.querySelector(`#main [data-mk="${key}"]`);
    if (el) el.value = '';
  }

  /* 兼容旧名（调用点很多，保留薄包装而不是 `const modalValue = fieldValue`：
     函数声明会被提升，任何位置的调用都安全；const 别名有暂时性死区，
     万一以后有人在模块初始化阶段就调用它，会直接 ReferenceError）。 */
  function modalValue(key) { return fieldValue(key); }
  function modalChecked(key) { return fieldChecked(key); }

  /* ═══ 图片灯箱 ═══════════════════════════════════════════
     点开大图后可以左右切换浏览同一组图片：
       · 桌面：左右箭头按钮 / 键盘 ← → 键
       · 手机：在图片上左右滑动（横向意图明确时才拦截，不打断纵向手势）
       · 缩放：双指捏合、双击、桌面滚轮；放大后可单指/鼠标拖动查看细节
       · 动画：打开是「淡入 + 轻微放大」，切图是「滑出 + 滑入」，松手回弹带缓动
     关闭：点图片外的空白、右上角 ✕、Esc 键
     ═════════════════════════════════════════════════════════ */

  const LB_MAX_SCALE = 5;
  const LB_DBL_SCALE = 2.5;

  const lbView = {
    gallery: [], index: 0,
    scale: 1, tx: 0, ty: 0,          // 当前变换（缩放倍数 + 平移量）
    base: null,                       // 手势开始时的快照
    swiping: false, panning: false,   // 本次手势的意图
    lastTap: 0,                       // 双击判定
    closeTimer: null,                 // 「单击图片 → 延迟关闭」的定时器（能被双击取消）
  };

  const lbEl = () => $('#lightbox');
  const lbImg = () => { const el = lbEl(); return el ? el.querySelector('.lb-img') : null; };
  const lbStage = () => { const el = lbEl(); return el ? el.querySelector('.lb-stage') : null; };

  /** 把当前变换写进 style。anim 传 'none' 表示不做过渡（跟手拖动时必须瞬时） */
  function lbApply(anim) {
    const img = lbImg();
    if (!img) return;
    img.style.transition = anim === 'none'
      ? 'none'
      : 'transform .26s cubic-bezier(.22,.61,.36,1)';
    img.style.transform = `translate3d(${lbView.tx}px, ${lbView.ty}px, 0) scale(${lbView.scale})`;
  }

  /** 把平移限制在「图片边缘不跑进屏幕里」，避免拖走之后找不回来 */
  function lbClampPan() {
    const img = lbImg();
    const stage = lbStage();
    if (!img || !stage) return;
    if (lbView.scale <= 1.001) { lbView.tx = 0; lbView.ty = 0; return; }
    const r = img.getBoundingClientRect();     // 已含 scale 的实际显示尺寸
    const maxX = Math.max(0, (r.width - stage.clientWidth) / 2);
    const maxY = Math.max(0, (r.height - stage.clientHeight) / 2);
    lbView.tx = Math.max(-maxX, Math.min(maxX, lbView.tx));
    lbView.ty = Math.max(-maxY, Math.min(maxY, lbView.ty));
  }

  function lbZoomTo(scale, cx, cy, anim) {
    const stage = lbStage();
    const prev = lbView.scale;
    const next = Math.max(1, Math.min(LB_MAX_SCALE, scale));
    if (stage) {
      // 以手势中心为锚点缩放：锚点相对 stage 中心的偏移要按比例补偿
      const rect = stage.getBoundingClientRect();
      const ox = cx - (rect.left + rect.width / 2);
      const oy = cy - (rect.top + rect.height / 2);
      const k = next / prev;
      lbView.tx = ox - (ox - lbView.tx) * k;
      lbView.ty = oy - (oy - lbView.ty) * k;
    }
    lbView.scale = next;
    lbClampPan();
    lbApply(anim);
  }

  /** 从 data-gal 属性解析一组图片地址（图组由渲染时写入，用于灯箱左右切换） */
  function parseGallery(json) {
    try {
      const arr = JSON.parse(json || '[]');
      return Array.isArray(arr) ? arr.filter(Boolean) : [];
    } catch { return []; }
  }

  /** 找出图片所属的图组：同一个容器里的图片算一组 */
  function galleryOf(el) {
    const wrap = el && el.closest ? el.closest('[data-gal]') : null;
    if (wrap) {
      const gal = parseGallery(wrap.getAttribute('data-gal'));
      if (gal.length) return gal;
    }
    const one = el ? imgSrcOf(el) : '';
    return one ? [one] : [];
  }

  function ensureLightbox() {
    let el = $('#lightbox');
    if (el) return el;
    el = document.createElement('div');
    el.id = 'lightbox';
    el.innerHTML = `
        <div class="lb-inner">
          <div class="lb-stage">
            <img class="lb-img" alt="大图预览" draggable="false">
          </div>
          <button type="button" class="lb-nav lb-prev" data-act="lb-prev" title="上一张（←）" aria-label="上一张">‹</button>
          <button type="button" class="lb-nav lb-next" data-act="lb-next" title="下一张（→）" aria-label="下一张">›</button>
          <div class="lb-counter"></div>
          <div class="lb-zoom-tip">双指缩放 · 双击放大</div>
          <button type="button" class="lb-close" data-act="lb-close" title="关闭">✕</button>
        </div>`;
    /* ★ v2.0.0 修「进入全屏后再单击出现异常行为」。
       旧写法在 `mousedown` 里关灯箱。问题是：mousedown 一关，`#lightbox` 立刻
       visibility:hidden，紧接着浏览器做 **click 的命中测试**，此刻指针下面已经是
       灯箱底下的那张缩略图（`data-act="img-view"`）—— 于是「关闭」的那一下点击
       顺手把灯箱又打开了，看起来就是「关不掉 / 闪一下又弹回来」。
       现在改成：
         · 关闭走 `click`（命中测试发生在隐藏之前，目标就是灯箱自身，不会穿透）；
         · 单击图片本身延迟 260ms 关闭，给双击缩放留出取消窗口；
         · 缩放状态下单击是「准备拖动」，不关闭；
         · 左右切换 / ✕ 按钮不参与这套判定。
       另外把原先散在两个 mousedown 监听里的逻辑合到一处 ——
       同一个元素上挂两个 mousedown，读代码的人根本看不出来它们会互相影响。 */
    const lbCancelClose = () => {
      if (lbView.closeTimer) { clearTimeout(lbView.closeTimer); lbView.closeTimer = null; }
    };
    // 桌面拖动状态。放在这里（而不是下面 mousedown 的旁边）是因为它现在被
    // 上面那个合并后的 mousedown 写入、被 window 上的 mousemove/mouseup 读取。
    let lbDrag = null;

    el.addEventListener('mousedown', (e) => {
      // 只剩一件事：放大之后的拖动查看（不 preventDefault 会选中文字/触发原生拖图）
      if (lbView.scale <= 1.001 || !e.target.closest || !e.target.closest('.lb-stage')) return;
      lbDrag = { x: e.clientX, y: e.clientY, tx: lbView.tx, ty: lbView.ty };
      el.classList.add('dragging');
      e.preventDefault();
    });

    el.addEventListener('click', (e) => {
      const t = e.target;
      if (!t || !t.closest) return;
      // 翻页与关闭按钮自己会处理，别让它们顺带把灯箱关掉
      if (t.closest('.lb-nav') || t.closest('.lb-close')) { lbCancelClose(); return; }
      const onStage = !!t.closest('.lb-stage');
      if (!onStage) { lbCancelClose(); closeLightbox(); return; }
      // 放大状态下单击是拖动的前奏；双击缩放也走这里，所以不下手关闭
      if (lbView.scale > 1.001) return;
      if (lbView.closeTimer) return;
      lbView.closeTimer = setTimeout(() => { lbView.closeTimer = null; closeLightbox(); }, 260);
    });

    const touchDist = (t) => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
    const touchMid = (t) => ({ x: (t[0].clientX + t[1].clientX) / 2, y: (t[0].clientY + t[1].clientY) / 2 });

    el.addEventListener('touchstart', (e) => {
      if (e.touches.length === 2) {
        // 双指：进入缩放模式，同时取消可能已开始的横滑
        lbView.swiping = false;
        lbView.panning = false;
        lbView.base = { kind: 'pinch', dist: touchDist(e.touches), scale: lbView.scale, tx: lbView.tx, ty: lbView.ty };
        e.touches.length === 2 && lbEl().classList.add('zoomed');
        return;
      }
      if (e.touches.length !== 1) return;
      const t = e.touches[0];
      lbView.swiping = false;
      lbView.panning = lbView.scale > 1.001;
      lbView.base = {
        kind: lbView.panning ? 'pan' : 'swipe',
        x: t.clientX, y: t.clientY, tx: lbView.tx, ty: lbView.ty, scale: lbView.scale,
      };
    }, { passive: true });

    el.addEventListener('touchmove', (e) => {
      const b = lbView.base;
      if (!b) return;

      if (e.touches.length === 2 && b.kind === 'pinch') {
        const d = touchDist(e.touches);
        if (!b.dist) return;
        const scale = b.scale * (d / b.dist);
        const mid = touchMid(e.touches);
        lbZoomTo(scale, mid.x, mid.y, 'none');
        if (e.cancelable) e.preventDefault();
        return;
      }

      if (e.touches.length !== 1) return;
      const t = e.touches[0];

      if (b.kind === 'pan') {
        lbView.tx = b.tx + (t.clientX - b.x);
        lbView.ty = b.ty + (t.clientY - b.y);
        lbClampPan();
        lbApply('none');
        if (e.cancelable) e.preventDefault();
        return;
      }

      // 未放大：横向滑动切换，跟手位移 → 松手再决定切不切
      const dx = t.clientX - b.x;
      const dy = t.clientY - b.y;
      if (!lbView.swiping && Math.abs(dx) > 12 && Math.abs(dx) > Math.abs(dy) * 1.3) lbView.swiping = true;
      if (lbView.swiping) {
        // 单张图时不给位移反馈（滑了也没下一张，反馈反而让人以为能滑）
        if (lbView.gallery.length > 1) {
          lbView.tx = dx;
          lbApply('none');
        }
        if (e.cancelable) e.preventDefault();
      }
    }, { passive: false });

    el.addEventListener('touchend', (e) => {
      const b = lbView.base;
      lbView.base = null;
      if (!b) return;

      if (b.kind === 'pinch') {
        // 捏合到 1 附近就归位，避免留下一点点缩放让人难受
        if (lbView.scale < 1.12) { lbView.scale = 1; lbView.tx = 0; lbView.ty = 0; lbApply(); }
        else lbApply();
        lbEl().classList.toggle('zoomed', lbView.scale > 1.001);
        return;
      }

      if (b.kind === 'pan') { lbClampPan(); lbApply(); return; }

      const t = e.changedTouches && e.changedTouches[0];
      if (!t) return;
      const dx = t.clientX - b.x;
      const moved = lbView.swiping;
      lbView.swiping = false;
      if (moved && Math.abs(dx) > 60 && lbView.gallery.length > 1) {
        lbStepTo(dx < 0 ? 1 : -1);
      } else {
        lbView.tx = 0; lbView.ty = 0;
        if (moved) lbApply();            // 回弹
      }

      // 双击缩放：两次轻击间隔 < 300ms 且没有明显位移
      const now = Date.now();
      if (Math.abs(dx) < 12) {
        if (now - lbView.lastTap < 300) {
          lbView.lastTap = 0;
          if (lbView.scale > 1.001) { lbView.scale = 1; lbView.tx = 0; lbView.ty = 0; lbApply(); lbEl().classList.remove('zoomed'); }
          else lbZoomTo(LB_DBL_SCALE, t.clientX, t.clientY);
          lbEl().classList.toggle('zoomed', lbView.scale > 1.001);
        } else {
          lbView.lastTap = now;
        }
      }
    });

    // 桌面：双击放大 / 还原
    el.addEventListener('dblclick', (e) => {
      if (!e.target.closest('.lb-stage')) return;
      // 双击的意思是「放大」，不是「关闭」—— 先把单击排下的那次关闭取消掉
      lbCancelClose();
      if (lbView.scale > 1.001) { lbView.scale = 1; lbView.tx = 0; lbView.ty = 0; lbApply(); }
      else lbZoomTo(LB_DBL_SCALE, e.clientX, e.clientY);
      el.classList.toggle('zoomed', lbView.scale > 1.001);
    });

    // 桌面：鼠标拖动平移（放大后才有意义）
    window.addEventListener('mousemove', (e) => {
      if (!lbDrag) return;
      lbView.tx = lbDrag.tx + (e.clientX - lbDrag.x);
      lbView.ty = lbDrag.ty + (e.clientY - lbDrag.y);
      lbClampPan();
      lbApply('none');
    });
    window.addEventListener('mouseup', () => {
      if (!lbDrag) return;
      lbDrag = null;
      const box = lbEl();
      if (box) box.classList.remove('dragging');
      lbApply();
    });

    // 桌面：滚轮缩放
    el.addEventListener('wheel', (e) => {
      if (!e.target.closest('.lb-stage')) return;
      e.preventDefault();
      lbZoomTo(lbView.scale * (e.deltaY < 0 ? 1.18 : 1 / 1.18), e.clientX, e.clientY);
      el.classList.toggle('zoomed', lbView.scale > 1.001);
    }, { passive: false });

    document.body.appendChild(el);
    return el;
  }

  function lbRender() {
    const el = lbEl();
    if (!el) return;
    const n = lbView.gallery.length;
    const img = el.querySelector('.lb-img');
    if (img) {
      img.src = assetUrl(lbView.gallery[lbView.index] || '');
      img.style.opacity = '1';
    }
    el.classList.toggle('multi', n > 1);
    el.classList.toggle('zoomed', lbView.scale > 1.001);
    const counter = el.querySelector('.lb-counter');
    if (counter) counter.textContent = n > 1 ? `${lbView.index + 1} / ${n}` : '';
  }

  /** 前后翻页（循环），不带动画（键盘/按钮连续翻页时更跟手） */
  function lbStep(delta) {
    const n = lbView.gallery.length;
    if (n < 2) return;
    lbView.index = (lbView.index + delta + n) % n;
    lbView.scale = 1; lbView.tx = 0; lbView.ty = 0;
    lbRender();
    lbApply('none');
  }

  /**
   * 带过渡动画的翻页：新图从「滑来的方向」滑入并淡入，视觉上像整张图换了一张。
   *
   * ★ 下标与序号**同步**更新，不放进 setTimeout —— 这一条是刻意的：
   *   如果把下标更新推迟到动画中段，那 200ms 里「屏幕上显示的图」与
   *   「lbView.index 记录的下标」就是错位的 —— 此时再来一次手势或一次键盘翻页，
   *   就会从错位的下标继续算，翻错张（而且是那种「偶尔才复现」的偶发 bug）。
   *   状态永远只在同一帧更新，动画只负责视觉。
   * ★ 做法：先把新图瞬时放到「滑来方向」外侧 90px 并透明，强制回流，
   *   然后再让它过渡回中心 —— 两帧之间才存在过渡。
   */
  function lbStepTo(delta) {
    const n = lbView.gallery.length;
    const img = lbImg();
    if (n < 2) return;
    if (!img) { lbStep(delta); return; }
    const dir = delta > 0 ? 1 : -1;        // 1 = 看下一张（手指往左滑）

    // 1) 状态先落地：下标 / 缩放 / 平移全部归位，序号立刻跟着变
    lbView.index = (lbView.index + delta + n) % n;
    lbView.scale = 1; lbView.tx = 0; lbView.ty = 0;
    lbRender();
    lbEl().classList.remove('zoomed');

    // 2) 新图先瞬移到外侧（transition:none），回流一帧后再过渡回中心
    img.style.transition = 'none';
    img.style.transform = `translate3d(${dir * 90}px, 0, 0) scale(1)`;
    img.style.opacity = '0';
    void img.offsetWidth;                  // 强制回流，让下面那次过渡真的从这一帧开始
    img.style.transition = 'transform .24s cubic-bezier(.22,.61,.36,1), opacity .2s ease-out';
    img.style.transform = 'translate3d(0, 0, 0) scale(1)';
    img.style.opacity = '1';
  }

  /**
   * 打开大图。
   * @param {string} src 当前这张
   * @param {string[]} [gallery] 同组图片（用于左右切换）；不传则按单图处理
   */
  function openLightbox(src, gallery) {
    const el = ensureLightbox();
    let gal = Array.isArray(gallery) ? gallery.filter(Boolean) : [];
    if (!gal.length && src) gal = [src];
    // 防御：图组里没有当前图时把当前图补到最前，避免打开后显示空白
    if (src && gal.indexOf(src) < 0) gal = [src].concat(gal);
    let idx = src ? gal.indexOf(src) : 0;
    if (idx < 0) idx = 0;
    lbView.gallery = gal;
    lbView.index = idx;
    lbView.scale = 1; lbView.tx = 0; lbView.ty = 0;
    const img = el.querySelector('.lb-img');
    if (img) { img.style.transition = 'none'; img.style.transform = 'translate3d(0,0,0) scale(1)'; }
    lbRender();
    el.classList.remove('zoomed');
    el.classList.add('show');
    // 让「淡入 + 轻微放大」的入场动画真的从初始态开始播
    void el.offsetWidth;
    el.classList.add('ready');
  }

  function closeLightbox() {
    const el = lbEl();
    // 已经排下的「单击图片延迟关闭」也一并取消，避免关掉之后又被它触发一次
    if (lbView.closeTimer) { clearTimeout(lbView.closeTimer); lbView.closeTimer = null; }
    if (!el) return;
    el.classList.remove('show');
    el.classList.remove('ready');
    el.classList.remove('multi');
    el.classList.remove('zoomed');
    lbView.gallery = [];
    lbView.index = 0;
    lbView.scale = 1; lbView.tx = 0; lbView.ty = 0;
    lbView.base = null; lbView.swiping = false;
    const img = el.querySelector('.lb-img');
    if (img) { img.removeAttribute('src'); img.style.transform = ''; }
  }

  /* ═══ 图片长按：交回系统浏览器（v6.4.0 需求 5）═══════════════════
     原来长按 500ms（桌面右键）会弹项目自己的一层「查看大图 · 保存图片」菜单，
     等于替系统做了一件系统本来就做得更好的事：安卓 / iOS 长按图片自带的
     「存储图像 / 拷贝 / 分享」直接就能用，还不会和灯箱手势打架。
     现在一律不拦 —— 长按 = 系统菜单，点一下仍然是看大图（data-act="img-view"）。
     ★ 唯一例外是发帖页的缩略图（data-nomenu）：那里长按是「拖拽排序」，
       系统菜单弹出来会把手势打断，所以只对它们吃掉 contextmenu。 */

  /** 当前图片的 src（v6.4.0 起只剩图组解析在用） */
  function imgSrcOf(img) {
    return img.getAttribute('src') || img.src || '';
  }

  document.addEventListener('contextmenu', (e) => {
    const img = e.target && e.target.closest ? e.target.closest('.thumb img[data-nomenu]') : null;
    if (img) e.preventDefault();
  });

  /* ═══ 通用长按（记录本分类删除等） ═══════════════════════
     手机上长按 500ms、电脑上右键，触发 [data-longpress] 上声明的动作。
     和图片长按分开维护：两类元素可能同时存在，合在一起会互相打断计时。 */
  const lpGeneric = { timer: null, fired: false };
  const lpTarget = (e) => (e.target && e.target.closest ? e.target.closest('[data-longpress]') : null);

  function runLongPress(el) {
    if (!el) return;
    const kind = el.dataset.longpress;
    if (kind === 'rec-cat') deleteRecordCategory(el.dataset.cat);
    // v1.9.0：长按记录卡片 = 归档 / 取消归档（不是删除，记录仍在库里、仍能搜到）
    else if (kind === 'rec-archive') toggleRecordArchived(Number(el.dataset.id));
    // v2.0.0：长按账单分类 = 删除该自定义分类（预置分类不带这个属性，点不到）
    else if (kind === 'bill-cat-del') delBillCategory(el.dataset.kind, el.dataset.cat);
  }

  /** ★ v6.3.1：同一次长按只许动作一次。
     安卓长按会「先到 500ms 计时器、浏览器再补一个 contextmenu」，两条路径各跑一次，
     表现就是「点『取消』之后又弹一遍确认框」（用户实测反馈）。
     ★ 不能用时间窗口去重：confirm 是**阻塞**的，第二条事件可能被对话框拖到几十秒后，
       时间差完全不可靠。这里按「手势来源」配对：同目标 + 已执行过一次 + 开关还开着
       → 认定是这次手势的另一条路径，吃掉；空闲状态下的新长按 / 新右键照常执行。 */
  let lpJustKey = '';
  let lpJustOpen = false;       // 这一次手势已经执行过一次，正等着接住第二条路径
  let lpTouchActive = false;    // 手指还在屏上（contextmenu 先到时用它判断计时器会不会补上）
  function lpFire(el, from) {
    const key = String(el.dataset.longpress || '') + '|' + String(el.dataset.id || el.dataset.cat || '');
    /* 同一次长按的第二条路径：关掉开关、直接退场，绝不跑第二次删除 / 归档 */
    if (lpJustKey === key && lpJustOpen) { lpJustOpen = false; return; }
    runLongPress(el);
    lpJustKey = key;
    /* 触摸路径一定会跟一个补发的 contextmenu；contextmenu 路径只有在「手指还在屏上」
       时才会跟一个计时器。两者都提前把开关打开，让后到的那条被吃掉。 */
    lpJustOpen = from === 'touch' || lpTouchActive;
  }

  document.addEventListener('touchstart', (e) => {
    const el = lpTarget(e);
    if (!el || e.touches.length !== 1) return;
    lpGeneric.fired = false;
    lpTouchActive = true;
    clearTimeout(lpGeneric.timer);
    lpGeneric.timer = setTimeout(() => { lpGeneric.fired = true; lpFire(el, 'touch'); }, 500);
  }, { passive: true });
  document.addEventListener('touchmove', () => clearTimeout(lpGeneric.timer), { passive: true });
  document.addEventListener('touchend', (e) => {
    clearTimeout(lpGeneric.timer);
    lpTouchActive = false;
    // 长按已触发时吞掉随后的合成 click，避免「删除」之后又顺手做了一次筛选
    if (lpGeneric.fired) { lpGeneric.fired = false; if (e.cancelable) e.preventDefault(); }
  }, { passive: false });
  document.addEventListener('touchcancel', () => { clearTimeout(lpGeneric.timer); lpTouchActive = false; });
  document.addEventListener('contextmenu', (e) => {
    const el = lpTarget(e);
    if (!el) return;
    e.preventDefault();
    lpFire(el, 'contextmenu');
  });

  /* ═══ 记录本归档（v1.9.0） ═══════════════════════════════
     归档 ≠ 删除：记录仍在库里、仍能被搜索命中，只是默认列表不再展示。
     入口是长按（手机）/ 右键（桌面）记录卡片，与「长按删除分类」共用一套手势。 */

  async function toggleRecordArchived(id) {
    const r = state.records.find((x) => x.id === id);
    if (!r) return;
    const to = !r.archived;
    const word = to ? '归档' : '取消归档';
    if (!window.confirm(`确定${word}「${r.title}」吗？\n\n归档只是把它收起来，记录还在，搜索也照样能搜到。`)) return;
    try {
      await api('/api/records/' + id, { method: 'PATCH', body: { archived: to } });
      await refreshRecords();
      toast(to ? '已归档（切到「已归档」可查看）' : '已取消归档', 'ok');
    } catch (err) { toast(err.message, 'err'); }
  }

  /* v4.28.10 需求 3：记录置顶开关（原「添加记录」表单里的勾选框，挪到查看页） */
  async function toggleRecordPinned(id) {
    const r = state.records.find((x) => x.id === id);
    if (!r) return;
    const to = !r.pinned;
    try {
      await api('/api/records/' + id, { method: 'PATCH', body: { pinned: to } });
      await refreshRecords();
      recRefreshView();            // 徽标跟着变（查看页里的「★ 置顶」）
      const btn = $('[data-act="rec-pin-toggle"]');
      if (btn) {
        btn.textContent = to ? '★ 已置顶' : '☆ 置顶';
        btn.title = to ? '取消置顶后回到正常时间顺序' : '置顶后固定排在列表最前面';
      }
      toast(to ? '已置顶（列表最前面）' : '已取消置顶', 'ok');
    } catch (err) { toast(err.message, 'err'); }
  }

  /* ═══ 版块红点（v1.9.0） ═════════════════════════════════
     规则：某个版块里「别人」的最新更新时间 > 我上次查看该版块的时间 → 亮红点。
     与微信朋友圈一致：自己发的内容不给自己亮点。
     时间由服务端算（可见性已过滤），这里只负责比较与画角标。 */

  /* v4.10.0（差异 #20）：记账 Tab 也有红点 —— 家人记了新账，进记账页后消除 */
  const TAB_KIND = { calendar: 'todo', moments: 'post', records: 'record', bills: 'bill' };

  function unreadMap() {
    const l = (state.seen && state.seen.latest) || {};
    const s = (state.seen && state.seen.seen) || {};
    const out = {};
    Object.keys(TAB_KIND).forEach((tab) => {
      const k = TAB_KIND[tab];
      out[k] = !!l[k] && (!s[k] || String(l[k]) > String(s[k]));
    });
    return out;
  }

  function paintDots() {
    const u = unreadMap();
    $$('#tabbar button').forEach((b) => {
      const k = TAB_KIND[b.dataset.tab];
      b.classList.toggle('has-dot', !!(k && u[k]));
    });
  }

  async function refreshSeen() {
    try {
      const out = await api('/api/seen');
      state.seen = { latest: out.latest || {}, seen: out.seen || {} };
      paintDots();
    } catch { /* 红点是提示性的，拿不到就算了，不能影响主流程 */ }
  }

  async function markTabSeen(tab) {
    const kind = TAB_KIND[tab];
    if (!kind) return;
    // 先本地置为已读（立刻灭点），再异步落库；失败不回滚 —— 红点不值得打断用户
    state.seen.seen = state.seen.seen || {};
    state.seen.seen[kind] = new Date().toISOString();
    paintDots();
    try { await api('/api/seen', { method: 'POST', body: { kind } }); } catch { /* 忽略 */ }
  }

  /* ═══ 月份切换：左右滑动（v1.9.0） ═══════════════════════
     待办日历与「动态日历」共用这套手势，靠 data-cal 区分切的是哪一个月份。
     只认「明确偏横向」的滑动：纵向滚动列表时绝不拦截，
     否则最容易被投诉的就是「滑不动列表」。 */
  const calSwipe = { el: null, x: 0, y: 0, active: false };

  document.addEventListener('touchstart', (e) => {
    const grid = e.target.closest ? e.target.closest('.cal-grid[data-cal]') : null;
    if (!grid || e.touches.length !== 1) return;
    calSwipe.el = grid;
    calSwipe.x = e.touches[0].clientX;
    calSwipe.y = e.touches[0].clientY;
    calSwipe.active = false;
  }, { passive: true });

  document.addEventListener('touchmove', (e) => {
    if (!calSwipe.el || e.touches.length !== 1) return;
    const dx = e.touches[0].clientX - calSwipe.x;
    const dy = e.touches[0].clientY - calSwipe.y;
    if (!calSwipe.active && Math.abs(dx) > 14 && Math.abs(dx) > Math.abs(dy) * 1.4) calSwipe.active = true;
    if (calSwipe.active && e.cancelable) e.preventDefault();
  }, { passive: false });

  document.addEventListener('touchend', (e) => {
    const grid = calSwipe.el;
    const active = calSwipe.active;
    const x0 = calSwipe.x;
    calSwipe.el = null;
    calSwipe.active = false;
    if (!grid || !active) return;
    const t = e.changedTouches && e.changedTouches[0];
    if (!t) return;
    const dx = t.clientX - x0;
    if (Math.abs(dx) < 50) return;                  // 位移太小当成误触
    /* v6.0.1：全站只剩首页一张月历，格子上左右滑统一翻它的月 */
    homeShiftMonth(dx < 0 ? 1 : -1);                // 往左滑 = 看下个月
  });
  document.addEventListener('touchcancel', () => { calSwipe.el = null; calSwipe.active = false; });

  /* ═══ v5.0.8：左右滑动切换页签 / 子视图 ═════════════════════════
     把五个页签和它们的子视图摊平成一条「页面序列」，滑动就是在序列里前后走一格：
       待办[列表, 日历] → 动态[动态流, 日历] → 记录本[当前, 已归档]
       → 记账[记账, 明细, 统计] → 我的
     ★ 组件自身的横向手势优先：日历翻月（.cal-grid[data-cal]）、灯箱、
       弹窗、视频播放器、输入框里的滑动一律不接管 —— 用户在这些区域里
       想的是「翻这个组件」，不是「换页」。
     ★ 只监听 touch：桌面端仍用点击，避免鼠标拖拽误触发。
     ★ 纵向滚动优先：只有横向位移明显大于纵向（1.4 倍）才激活。 */
  /* v6.0.2：六个页签都只剩一屏 —— 记录本的归档变成分类行里的一枚、
     记账的明细与统计并进首屏，滑动就只是「换页签」。 */
  const SWIPE_TAB_PAGES = {
    home: [null],
    calendar: [null],
    moments: [null],
    records: [null],
    bills: [null],
    me: [null],
  };
  const TAB_ORDER = ['home', 'calendar', 'moments', 'records', 'bills', 'me'];
  const swipeNav = { x: 0, y: 0, active: false, el: null };

  /** 当前页签在序列里的「子视图值」。v6.0.2 起每个页签只有一屏，恒为 null ——
      留着这个函数是为了 swipeIndex() 的「按页签找位置」仍然成立。 */
  function swipeValueOf() {
    return null;
  }

  function swipePages() {
    const out = [];
    for (const tab of TAB_ORDER) {
      for (const value of SWIPE_TAB_PAGES[tab] || [null]) out.push({ tab, value });
    }
    return out;
  }

  function swipeIndex() {
    const pages = swipePages();
    const cur = swipeValueOf(state.tab);
    const hit = pages.findIndex((p) => p.tab === state.tab && String(p.value) === String(cur));
    return hit >= 0 ? hit : pages.findIndex((p) => p.tab === state.tab);
  }

  /** 当前手势是否应该让给组件自己处理 */
  function swipeYields(target) {
    if (!target || !target.closest) return true;
    if (document.querySelector('#modal-root .modal-layer')) return true;
    return !!target.closest([
      '#lightbox',
      '.cal-grid[data-cal]',
      '.art-video',
      'input', 'textarea', 'select', '[contenteditable="true"]',
      '[data-no-swipe]',
    ].join(','));
  }

  function applySwipePage(page, dir) {
    if (!page) return;
    state.swipeAnim = dir > 0 ? 'left' : 'right';
    state.tab = page.tab;
    /* v6.0.2：页签下已经没有子视图（归档成了分类、记账只剩一屏），
       滑动就只是换页签一件事。离开时顺手关掉详情页，切回来是列表而不是半截。 */
    if (state.tab !== 'moments') state.postViewId = 0;
    if (state.tab !== 'records') recViewId = null;
    render();
    markTabSeen(page.tab);
    syncNow({ silent: true, tabSwitch: page.tab });    // 左右滑动切页同理
  }

  function stepSwipe(dir) {
    const pages = swipePages();
    const next = swipeIndex() + dir;
    if (next < 0 || next >= pages.length) return;   // 首尾不循环：滑到头就停住，避免「怎么都滑不到底」
    applySwipePage(pages[next], dir);
  }

  document.addEventListener('touchstart', (e) => {
    if (e.touches.length !== 1 || swipeYields(e.target)) {
      swipeNav.el = null;
      swipeNav.active = false;
      return;
    }
    swipeNav.el = e.target;
    swipeNav.x = e.touches[0].clientX;
    swipeNav.y = e.touches[0].clientY;
    swipeNav.active = false;
  }, { passive: true });

  document.addEventListener('touchmove', (e) => {
    if (!swipeNav.el || e.touches.length !== 1) return;
    const dx = e.touches[0].clientX - swipeNav.x;
    const dy = e.touches[0].clientY - swipeNav.y;
    if (!swipeNav.active && Math.abs(dx) > 16 && Math.abs(dx) > Math.abs(dy) * 1.4) {
      swipeNav.active = true;
    }
    if (swipeNav.active && e.cancelable) e.preventDefault();
  }, { passive: false });

  document.addEventListener('touchend', (e) => {
    const active = swipeNav.active;
    const x0 = swipeNav.x;
    swipeNav.el = null;
    swipeNav.active = false;
    if (!active) return;
    const t = e.changedTouches && e.changedTouches[0];
    if (!t) return;
    const dx = t.clientX - x0;
    if (Math.abs(dx) < 55) return;                  // 位移太小当成误触
    stepSwipe(dx < 0 ? 1 : -1);                     // 往左滑 = 下一页
  });
  document.addEventListener('touchcancel', () => { swipeNav.el = null; swipeNav.active = false; });

  /* ═══ 动态视频（v1.9.0） ═══════════════════════════════ */

  /* v4.10.0：视频上限后台可配（settings.upload_video_max_mb 经 /api/config 下发 videoMaxMb） */
  const maxVideoMb = () => Number(state.config.videoMaxMb)
    || Number(state.config.maxVideoMb) || 50;
  const postVideoMax = () => Number(state.config.postVideoMax) || 3;

  /** 选中的文件先本地判定「是不是视频」，别拿一张图去走视频通道 */
  const looksLikeVideo = (file) =>
    /^video\//.test(String(file.type || '')) ||
    /\.(mp4|m4v|mov|webm)$/i.test(String(file.name || ''));

  /* ══════════════════════════════════════════════════════════════════
     v5.2.1：浏览器端视频预处理（转 H.264 + fastStart + 抽帧）
     ──────────────────────────────────────────────────────────────────
     目标：服务器单核、零解码；两个要求 = ① 缩略图正确 ② 起播快且流畅。
     做法：上传前在浏览器里做两件事——
       1) 编码不是 avc(H.264) 的（典型是 iPhone 录的 HEVC）用 Mediabunny
          Conversion 转成 avc + aac，并用 `fastStart: 'in-memory'` 把 moov 索引前置；
          已是 avc 的也走一次 copy 路径的 fastStart 重封装（不解码、不重编码、零画质损失）。
       2) 封面从**转码后的 avc 文件**抽帧（avc 在所有目标浏览器都能稳定解出画面），
          彻底绕开「iOS Safari 对 HEVC / 离屏 video 解码不稳定 → 一排黑框」的根因。
     ★ 能力检测：Mediabunny 未加载、WebCodecs 缺失、isConfigSupported 不支持时一律
       降级返回原文件（保留 v5.2.0 的抽帧路径），绝不让上传失败。
     ★ 只返回 dataURL：不改服务端协议、不新增接口字段，服务端仍是纯字节搬运。
     ══════════════════════════════════════════════════════════════════ */
  /* v5.4.0（M2/P1-1）：转码库按需加载 —— 选视频时才注入同源脚本（767KB 不再拖慢首屏）。
     加载成功后再设同源 worker URL：Mediabunny 默认用 blob: URL 建 worker，会被本站 CSP
     的 script-src 'self' 拒绝（表现为「转码静默失败、视频原样上传」）。
     任何失败都 reject 一个普通 Error，调用方降级为直接上传原文件。 */
  let mbLoading = null;
  function loadMediabunny() {
    if (typeof window === 'undefined' || typeof document === 'undefined') {
      return Promise.reject(new Error('当前环境不支持转码组件'));
    }
    if (window.Mediabunny) return Promise.resolve(window.Mediabunny);
    if (mbLoading) return mbLoading;
    mbLoading = new Promise((resolve, reject) => {
      try {
        const s = document.createElement('script');
        s.src = assetUrl('/vendor/mediabunny/mediabunny.min.cjs');
        s.async = true;
        s.onload = () => {
          try {
            if (window.Mediabunny) {
              if (typeof globalThis !== 'undefined' && typeof Symbol === 'function' && typeof Symbol.for === 'function') {
                globalThis[Symbol.for('mediabunny:workerUrl')] = assetUrl('/vendor/mediabunny/mediabunny.worker.js');
              }
              resolve(window.Mediabunny);
              return;
            }
          } catch { /* 落到下面的 reject */ }
          mbLoading = null;
          reject(new Error('转码组件加载失败，将直接上传原文件'));
        };
        s.onerror = () => {
          mbLoading = null;
          reject(new Error('转码组件加载失败，将直接上传原文件'));
        };
        document.head.appendChild(s);
      } catch (err) {
        mbLoading = null;
        reject(err);
      }
    });
    return mbLoading;
  }

  /**
   * v5.2.1：浏览器端转码。成功返回 { blob, name, codec, converted }，不可用/失败返回 null。
   * 调用方只把「送去服务端的文件」换成 blob，path / cover 约定与服务端协议一字不变。
   */
  async function transcodeVideo(file) {
    /* v5.4.0（M2/P1-1）：按需加载转码库；加载失败 / 不可用一律返回 null（调用方降级为原文件） */
    const lib = await loadMediabunny().catch(() => null);
    if (!lib || typeof VideoEncoder === 'undefined' || typeof VideoDecoder === 'undefined') return null;
    try {
      const input = new lib.Input({ source: new lib.BlobSource(file), formats: lib.ALL_FORMATS });
      const track = await input.getPrimaryVideoTrack();
      if (!track) return null;
      const codec = String(track.codec || '');
      const w = await track.getDisplayWidth();
      const h = await track.getDisplayHeight();
      /* 能力探测：目标 avc 配置在当前设备上能否编码。不支持就不硬转，原样上传。 */
      const probe = await VideoEncoder.isConfigSupported({
        codec: 'avc1.42001f', width: w || 1280, height: h || 720, bitrate: 4000000, framerate: 30,
      });
      if (!probe || !probe.supported) return null;
      const needTranscode = codec !== 'avc';
      const output = new lib.Output({
        format: new lib.Mp4OutputFormat({ fastStart: 'in-memory' }),
        target: new lib.BufferTarget(),
      });
      const options = { input, output, video: needTranscode ? { codec: 'avc', forceTranscode: true } : {} };
      if (needTranscode) options.audio = { codec: 'aac' };
      const conv = await lib.Conversion.init(options);
      if (!conv || !conv.isValid) return null;
      await conv.execute();
      const buf = output.target.buffer;
      if (!buf || !buf.byteLength) return null;
      const blob = new Blob([buf], { type: 'video/mp4' });
      const base = String(file.name || 'video').replace(/\.[^.]+$/, '');
      return { blob, name: base + '.mp4', codec, converted: needTranscode };
    } catch (err) {
      return null;   // 任何一步失败都降级，绝不影响上传
    }
  }

  /* ── v5.2.2：网关 413 的分片降级通道 ──────────────────────
     原通道一次发整段 base64 JSON；被网关以 413 拒绝后，改发 4MB 一片的原始字节。
     服务端只拼字节，不解码不转码，因此单核 NAS 也不会多耗 CPU。 */
  const VIDEO_CHUNK_MB = 4;
  function xhrUploadRaw(path, blob, headers, onProgress) {
    const btn = claimClickBtn();
    if (btn) markBusy(btn, true);
    const req = new Promise((resolve, reject) => {
      let xhr = null;
      try { xhr = new XMLHttpRequest(); } catch { reject(new Error('当前浏览器不支持分片上传')); return; }
      xhr.open('POST', API_BASE + path, true);
      xhr.setRequestHeader('Content-Type', 'application/octet-stream');
      const rk = recordsKey();
      if (rk) xhr.setRequestHeader('x-records-key', rk);
      Object.keys(headers || {}).forEach((k) => xhr.setRequestHeader(k, headers[k]));
      xhr.upload.onprogress = (ev) => {
        if (onProgress && ev.lengthComputable && ev.total) onProgress(ev.loaded / ev.total);
      };
      xhr.onload = () => {
        let data = null;
        try { data = JSON.parse(xhr.responseText || 'null'); } catch { data = null; }
        if (xhr.status >= 200 && xhr.status < 300) { resolve(data); return; }
        const plain = String(xhr.responseText || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 180);
        const err = new Error((data && data.error) || (plain ? `服务器返回：${plain}` : `分片上传失败（HTTP ${xhr.status}）`));
        err.status = xhr.status;
        reject(err);
      };
      xhr.onerror = () => reject(new Error('网络中断，分片上传失败'));
      xhr.ontimeout = () => reject(new Error('分片上传超时'));
      xhr.onabort = () => reject(new Error('分片上传已取消'));
      xhr.send(blob);
    });
    if (btn) { req.then(() => markBusy(btn, false), () => markBusy(btn, false, true)); }
    return req;
  }

  async function uploadVideoChunked(blob, name, coverDataUrl, onProgress) {
    const size = Number(blob.size) || 0;
    const chunkBytes = VIDEO_CHUNK_MB * 1024 * 1024;
    const count = Math.max(1, Math.ceil(size / chunkBytes));
    if (count > 500) throw new Error(`「${name}」分片数过多，请先压缩视频再上传`);
    const sess = await api('/api/upload-video-session', {
      method: 'POST', body: { name, size, chunkCount: count },
    });
    const uploadId = sess && sess.uploadId;
    if (!uploadId) throw new Error('分片上传初始化失败，服务端没有返回上传编号');
    try {
      for (let i = 0; i < count; i++) {
        const part = blob.slice(i * chunkBytes, Math.min(size, (i + 1) * chunkBytes));
        await xhrUploadRaw('/api/upload-video-chunk', part, {
          'x-upload-id': uploadId,
          'x-chunk-index': String(i),
          'x-file-name': encodeURIComponent(name),
        }, (v) => { if (onProgress) onProgress((i + v) / count); });
        if (onProgress) onProgress((i + 1) / count);
      }
      return await api('/api/upload-video-finish', {
        method: 'POST', body: { uploadId, name, cover: coverDataUrl || '' },
      });
    } catch (err) {
      try { await api('/api/upload-video-abort', { method: 'POST', body: { uploadId } }); } catch { /* 清理失败不影响报错 */ }
      throw err;
    }
  }

  /* 同一台设备上撞过一次 413 之后，后续视频直接走分片 —— 不必每次都白传一遍再失败。
     这个标记只存在浏览器本地，换设备 / 清站点数据会自然失效。 */
  const VIDEO_FORCE_CHUNK_KEY = 'fh-video-force-chunk';
  function forceVideoChunked() {
    try { return localStorage.getItem(VIDEO_FORCE_CHUNK_KEY) === '1'; } catch { return false; }
  }
  function markVideoForceChunked() {
    try { localStorage.setItem(VIDEO_FORCE_CHUNK_KEY, '1'); } catch { /* 隐私模式下忽略 */ }
  }

  /** 原协议优先；收到 413（应用层或网关）时自动改走分片，其余错误原样抛出。 */
  async function sendVideoRequest(blob, name, originalFile, coverDataUrl, onProgress) {
    const size = Number(blob.size) || (blob instanceof Blob ? blob.size : 0);
    const label = name || (originalFile && originalFile.name) || '视频';
    if (size > maxVideoMb() * 1024 * 1024) {
      throw new Error(`「${label}」有 ${fmtBytes(size)}，超过视频上限 ${maxVideoMb()}MB`);
    }
    if (forceVideoChunked()) {
      return await uploadVideoChunked(blob, name, coverDataUrl || '', onProgress);
    }
    const dataUrl = await readAsDataUrl(blob);
    const bytes = dataUrlBytes(dataUrl);
    if (bytes > maxVideoMb() * 1024 * 1024) {
      throw new Error(`「${label}」有 ${fmtBytes(bytes)}，超过视频上限 ${maxVideoMb()}MB`);
    }
    try {
      return await xhrUpload('/api/upload-video', {
        name, dataUrl, cover: coverDataUrl || '',
      }, onProgress, uploadScope('video', originalFile));
    } catch (err) {
      if (Number(err && err.status) !== 413) throw err;
      markVideoForceChunked();
      return await uploadVideoChunked(blob, name, coverDataUrl || '', onProgress);
    }
  }

  /** v5.2.1：把一份「已转码好的 blob」按原协议上传并抽帧；正常上传与存量转换共用 */
  async function uploadVideoPrepared(prepared, originalFile, onProgress) {
    /* v4.6.0 需求 4：封面跟视频一起提交，服务端落成 `<视频同名>.cover.jpg`。
       v5.2.1：抽帧对象是转码后的 avc 文件 —— avc 在所有目标浏览器都能解出画面，
       彻底绕开 iOS Safari 对 HEVC / 离屏 video 解码不稳定导致的黑框。 */
    const coverDataUrl = await captureVideoCover(prepared.blob);
    const out = await sendVideoRequest(prepared.blob, prepared.name, originalFile, coverDataUrl, onProgress);
    let cover = out && out.cover ? String(out.cover) : '';
    if (!cover && coverDataUrl) cover = await uploadVideoCover(coverDataUrl);
    if (coverDataUrl) localCovers.set(String(out.path), coverDataUrl);
    return { path: out.path, cover };
  }

  async function uploadVideo(file, onProgress) {
    /* v5.2.1：先浏览器端预处理（转码 + fastStart），再按原协议上传。
       降级：转码不可用、或转码后反而超过上限 → 一律用原文件，绝不让「原本能传的」变失败。 */
    const prepared = await transcodeVideo(file);
    if (prepared) {
      try {
        const url = await readAsDataUrl(prepared.blob);
        if (dataUrlBytes(url) <= maxVideoMb() * 1024 * 1024) {
          return await uploadVideoPrepared(prepared, file, onProgress);
        }
      } catch { /* 转码结果不可用，下面走原文件 */ }
    }
    /* 原路径（v5.2.0 行为不变）：原文件直传、原样抽帧；v5.2.2 起 413 自动分片。 */
    const coverDataUrl = await captureVideoCover(file);
    const out = await sendVideoRequest(file, file.name, file, coverDataUrl, onProgress);
    let cover = out && out.cover ? String(out.cover) : '';
    if (!cover && coverDataUrl) cover = await uploadVideoCover(coverDataUrl);
    if (coverDataUrl) localCovers.set(String(out.path), coverDataUrl);
    return { path: out.path, cover };
  }

  /**
   * v4.3.3 需求 8 / v4.6.0 需求 4：从视频文件抽第一帧，返回 dataURL（失败返回空串）。
   *
   * 为什么必须真的抽帧：`#t=0.1` 这个媒体片段技巧在桌面 Chrome 有效，
   * 但 iOS Safari 不认，部分安卓 WebView 在 preload=metadata 时也只解元数据、
   * 不绘制画面 —— 表现就是**手机上动态里的视频是一排黑框**（桌面看却正常）。
   * 只有 poster 是跨端可靠的。
   *
   * ★ v4.6.0 定位到的真正根因（移动端"仍然没有预览图"就是这么来的）：
   *   旧实现把抽帧挂在 `loadeddata` 上、同时设 `preload='metadata'`。这两件事互相矛盾 ——
   *   `loadeddata` 表示"已经解出第一帧的画面数据"，而 `preload='metadata'` 明确只让浏览器取
   *   容器元数据（时长、尺寸）。桌面 Chrome 会超额下载所以照样触发；**iOS Safari 严格遵守，
   *   只触发 `loadedmetadata`，`loadeddata` 永远不来** → 抽帧代码一次都没执行 → 没有 poster
   *   → 退回 `#t=0.1` → iOS 又不认这个片段 → 黑框。修法：
   *   ① 改挂 `loadedmetadata`（它一定会来），再由它去 seek 触发 `seeked`；
   *   ② `preload='auto'` + 显式 `load()`，让浏览器真的去解码；
   *   ③ 超时拆成两段（见下），既不拖慢没有解码能力的环境，又给真机足够时间。
   *
   * ★ 1.2 秒的整体超时是给 jsdom / 无解码环境准备的：那里既不会有 metadata 也不会有 seeked，
   *   不设超时就会永远挂住，把「上传视频」这个动作卡死。但真机上 1.2 秒远远不够 ——
   *   一段 30 秒的手机视频光定位关键帧就要几百毫秒。所以拆成：
   *   **1.2 秒内没拿到元数据 = 这个环境根本解不了，直接放弃**；
   *   **拿到元数据之后再给 6 秒**去取那一帧。jsdom 里第一段就到点退出，测试不会变慢。
   */
  function captureVideoCover(file) {
    return new Promise((resolve) => {
      let url = '';
      let done = false;
      let timer = null;
      let probe = null;
      const finish = (val) => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        try { if (url) URL.revokeObjectURL(url); } catch { /* 忽略 */ }
        // 离屏探针必须摘掉，否则每传一段视频就在 body 里留一个 1×1 的 <video>（还会占解码器）
        try { if (probe && probe.parentNode) probe.parentNode.removeChild(probe); } catch { /* 忽略 */ }
        resolve(val || '');
      };
      // 第一段：连元数据都拿不到 → 这个环境解不了视频，立刻放弃（别拖住上传）
      timer = setTimeout(() => finish(''), 1200);
      try {
        url = URL.createObjectURL(file);
        /* ★ v4.12.0：必须把 <video> 挂进文档再抽帧。
           iOS Safari 与部分安卓 WebView 对「不在文档里」的媒体元素不保证解码出画面 ——
           drawImage 抽到的是一张纯黑帧，而且不报错。这就是「封面明明抽到了，手机上还是黑图」
           的另一半根因（前一半是 v4.6.0 修的 loadeddata/preload 矛盾）。
           容器用 .media-probe：定位到视口外、1×1、opacity:0，仍然参与布局（不是 display:none，
           那样又会被当成不可见而停止解码）。 */
        probe = document.createElement('div');
        probe.className = 'media-probe';
        probe.setAttribute('aria-hidden', 'true');
        document.body.appendChild(probe);
        const v = document.createElement('video');
        v.preload = 'auto';
        v.muted = true;
        v.playsInline = true;
        v.setAttribute('playsinline', '');
        // 抽帧只需要画面，不需要声音；挂上 muted 也避免部分安卓自动播放策略拦下解码
        v.src = url;
        probe.appendChild(v);
        let cand = [];               // v4.17.0：候选抽帧时间点（见下）
        let ci = 0;
        let drew = false;
        /** 黑帧 / 纯色帧判定（v4.17.0 需求 6 方案A）：抽约 512 个采样点算亮度 ——
            整帧全黑（avg < 6）或整帧几乎同色（极差 < 3）都算「没抽到画面」。
            读不到像素（跨域 / 无解码环境）就当「有画面」，维持原有行为。 */
        const isBlankFrame = (ctx, w, h) => {
          try {
            const data = ctx.getImageData(0, 0, w, h).data;
            const step = Math.max(4, Math.floor(data.length / 4 / 512) * 4);
            let sum = 0;
            let min = 255;
            let max = 0;
            let n = 0;
            for (let i = 0; i < data.length; i += step) {
              const lum = (data[i] * 299 + data[i + 1] * 587 + data[i + 2] * 114) / 1000;
              sum += lum;
              n++;
              if (lum < min) min = lum;
              if (lum > max) max = lum;
            }
            if (!n) return true;
            const avg = sum / n;
            return avg < 6 || (max - min) < 3;
          } catch { return false; }
        };
        const seekTo = (t) => { try { v.currentTime = t; } catch { draw(); } };
        const draw = () => {
          if (drew) return;
          try {
            const w = 480;
            const ratio = (v.videoHeight || 270) / (v.videoWidth || 480);
            const c = document.createElement('canvas');
            c.width = w;
            c.height = Math.max(1, Math.round(w * ratio));
            const ctx = c.getContext('2d');
            ctx.drawImage(v, 0, 0, c.width, c.height);
            /* 抽到黑场且还有候选时间点 → 往后换一个点再抽（不再一次失败就放弃） */
            if (isBlankFrame(ctx, c.width, c.height) && ci < cand.length - 1) {
              ci++;
              seekTo(cand[ci]);
              return;
            }
            drew = true;
            /* v4.13.0（问题 3）：先编码成 **Blob**（JPEG），再读成 dataURL 提交。
               Blob 是压缩后的真实字节，避免 toDataURL 那串 base64 在内存里多存一份；
               提交接口仍收 dataURL（JSON 通道不变），服务端落成视频的 sidecar 封面。 */
            if (typeof c.toBlob === 'function') {
              c.toBlob((blob) => {
                if (!blob) { finish(''); return; }
                try {
                  const fr = new FileReader();
                  fr.onload = () => finish(String(fr.result || ''));
                  fr.onerror = () => finish('');
                  fr.readAsDataURL(blob);
                } catch { finish(''); }
              }, 'image/jpeg', 0.72);
            } else {
              finish(c.toDataURL('image/jpeg', 0.72));
            }
          } catch { drew = true; finish(''); }
        };
        v.onloadedmetadata = () => {
          if (done) return;
          // 元数据到手 = 这个环境能解码，第二段给足 6 秒去取帧
          if (timer) clearTimeout(timer);
          timer = setTimeout(() => finish(''), 6000);
          /* v4.17.0 需求 6 方案A：候选时间点序列 —— 10%（夹 0.15–1s）→ 25% → 中点。
             第 0 帧常常是黑场（很多手机录制的第一帧就是纯黑），一个点抽到黑场就往后换；
             极短视频（<0.6 秒）只用中点，否则夹取区间会超过片长本身、seek 到末尾反而拿到空帧。 */
          const dur = Number(v.duration) || 0;
          cand = dur > 0 && dur < 0.6 ? [dur / 2]
            : dur > 0 ? [
                Math.min(1, Math.max(0.15, dur * 0.1)),
                Math.min(Math.max(0.05, dur - 0.05), Math.max(0.3, dur * 0.25)),
                dur / 2,
              ].filter((t, i, arr) => arr.indexOf(t) === i)
              : [0.1];
          ci = 0;
          seekTo(cand[0]);
        };
        // 桌面浏览器常常直接有画面数据，别错过
        v.onloadeddata = () => { if (!done && v.currentTime > 0) draw(); };
        v.onseeked = draw;
        v.onerror = () => finish('');
        // 有些浏览器不设这个就不会主动去拉数据（尤其 iOS）
        if (typeof v.load === 'function') v.load();
      } catch { finish(''); }
    });
  }

  /** 兜底路径：把已经抽好的 dataURL 单独当图片传上去（服务端没接住侧车封面时才用） */
  async function uploadVideoCover(dataUrl) {
    if (!dataUrl) return '';
    try {
      const out = await xhrUpload('/api/upload', { name: 'video-cover.jpg', dataUrl });
      return out && out.path ? String(out.path) : '';
    } catch { return ''; }
  }

  /* ═══ v5.2.3：存量视频封面后台一次性回填 ══════════════════════════════
     原「数据备份 → 扫描存量视频」入口已下线，改为管理员进入应用后在后台静默跑
     一次的任务：对还没有封面映射的存量视频，在浏览器里抽一帧、把封面图上传，
     再通过 /api/videos/covers 把「视频路径 → 封面路径」补回各自的动态 / 共创。
     ★ 服务端只存映射，不读视频、不解码（单核 NAS 零算力开销）；
     ★ 只补空缺、不覆盖已有封面；逐条失败不挡其它视频；
     ★ 跑完一次后写 localStorage 标记，避免每次打开都重扫全库。 */
  const VIDEO_COVER_TASK_KEY = 'fh_video_cover_backfill_v1';

  async function runVideoCoverBackfill() {
    if (state.videoCoverTaskRunning) return;
    if (!state.me || !state.me.is_admin) return;
    try {
      if (localStorage.getItem(VIDEO_COVER_TASK_KEY) === '1') return;
    } catch { /* 存不了就每次多查一次 inventory，不影响功能 */ }
    // jsdom 测试环境没有真实解码能力：别在测试里空转等待抽帧超时
    try {
      if (/jsdom/i.test((window.navigator && window.navigator.userAgent) || '')) return;
    } catch { /* 忽略 */ }
    state.videoCoverTaskRunning = true;
    try {
      const out = await api('/api/videos/inventory');
      const list = (out && Array.isArray(out.videos)) ? out.videos : [];
      const missing = list.filter((it) => it && it.path && !it.cover);
      if (!missing.length) {
        try { localStorage.setItem(VIDEO_COVER_TASK_KEY, '1'); } catch { /* 忽略 */ }
        return;
      }
      // 同一路径可能同时挂在多条动态 / 共创里：抽一次帧，多条记录共用同一张封面
      const byPath = new Map();
      for (const it of missing) {
        if (!byPath.has(it.path)) byPath.set(it.path, []);
        byPath.get(it.path).push(it);
      }
      const updates = [];
      for (const [path, entries] of byPath) {
        try {
          const res = await fetch(assetUrl(path), { credentials: 'same-origin' });
          if (!res.ok) continue;
          const blob = await res.blob();
          const name = String(path).split('/').pop() || 'video.mp4';
          const file = new File([blob], name, { type: blob.type || 'video/mp4' });
          const dataUrl = await captureVideoCover(file);
          if (!dataUrl) continue;
          const cover = await uploadVideoCover(dataUrl);
          if (!cover) continue;
          for (const it of entries) {
            updates.push({ table: it.table, id: it.id, path, cover });
          }
          localCovers.set(path, dataUrl);
        } catch { /* 单条失败继续下一条 */ }
      }
      // 接口单次最多 500 条，分批发
      let changed = 0;
      for (let i = 0; i < updates.length; i += 500) {
        const saved = await api('/api/videos/covers', {
          method: 'POST',
          body: { updates: updates.slice(i, i + 500) },
        });
        changed += Number((saved && saved.updated) || 0);
      }
      // 一次性任务：本轮跑完就落标记（个别视频解不了也不反复重试）
      try { localStorage.setItem(VIDEO_COVER_TASK_KEY, '1'); } catch { /* 忽略 */ }
      if (changed > 0) {
        try { await refreshPosts(); render(); } catch { /* 首屏刷新失败不影响别处 */ }
      }
    } catch { /* 后台任务静默失败，下次进入再试 */ } finally {
      state.videoCoverTaskRunning = false;
    }
  }

  function scheduleVideoCoverBackfill() {
    if (!state.me || !state.me.is_admin) return;
    if (state.videoCoverTaskRunning) return;
    try {
      if (localStorage.getItem(VIDEO_COVER_TASK_KEY) === '1') return;
    } catch { /* 忽略 */ }
    // 等首屏数据与渲染先完成，别在打开应用的第一时间抢带宽
    setTimeout(() => { runVideoCoverBackfill(); }, 2000);
  }

  /* v2.0.0 需求 2：给视频列表补上缩略图。
     光写 `preload="metadata"` 是不够的 —— Safari 与部分安卓浏览器在没拿到
     播放指令时只解码元数据、并不绘制任何一帧，列表里就是一排黑框。
     在地址后面挂 `#t=0.1`（媒体片段），浏览器就会**定位到 0.1 秒并把那一帧画出来**，
     这样列表里看到的是真实画面而不是黑块。
     ⚠️ 已经带 `#` 的地址不重复追加（同一份 path 可能被复用）。 */
  /* v4.6.0 需求 4：封面一律「谁上传谁抽帧、跟着视频一起落库」。
     ★ 曾经想用「路径约定」猜封面地址（x.mp4 → x.cover.jpg），最后放弃了：
       老视频根本没有这个文件，猜出来的地址只会 404 —— 而 404 的 poster 会让浏览器
       干脆什么都不画（连 #t=0.1 那一帧也不给），比「没有封面」更糟。
       所以这里只认真实存在的映射：posts.video_covers / post_contribs.video_covers。 */
  /* v4.12.0：本会话内的「抽帧结果」封面表（path → dataURL）。
     为什么需要它：服务端那份封面地址还要再走一次网络，弱网/大图下就是
     「上传完成 → 转圈 → 才出图」（PC 上尤其明显）。抽帧本来就已经拿到了 dataURL，
     直接拿它当 poster 就能做到「上传完成的那一刻缩略图就在」。
     只在内存里，刷新页面后回落到服务端那份（不影响持久化，也不改接口）。 */
  const localCovers = new Map();

  const posterOf = (src, covers) => {
    const local = localCovers.get(String(src || ''));
    if (local) return local;
    return covers && covers[src] ? String(covers[src]) : '';
  };

  const videoThumb = (src) => {
    const s = String(src || '');
    if (!s || s.indexOf('#') >= 0) return s;
    return s + '#t=0.1';
  };

  /** v4.3.3：把 [{path, cover}] 或已经是 {path: cover} 的映射统一成映射 */
  const coverMapOf = (list) => {
    if (!list) return {};
    if (!Array.isArray(list)) return list;
    const m = {};
    for (const v of list) if (v && v.path && v.cover) m[v.path] = v.cover;
    return m;
  };

  /** 视频列表的编辑器缩略（静态首帧，不自动播放）
   *  v4.3.3 需求 8：有真实封面（poster）时优先用它，并把 `#t=0.1` 去掉 ——
   *  两个都挂着会让浏览器先按片段定位一次、再用 poster 覆盖，白费一次解码。
   *  v4.12.0：有封面时把 `preload` 降成 `none`，再叠一张 `<img>` 当缩略图。
   *  原因有两个：
   *   ① `preload="metadata"` 会真的去下载视频头部（手机上动辄几 MB）+ 再解一帧，
   *      而这两件事对「看图」毫无帮助 —— 这是 PC 端「缩略图要等一会儿才出来」的来源；
   *   ② `<video poster>` 在部分安卓 WebView / 微信内置浏览器里要等元数据才肯画，
   *      而 preload=none 时元数据永远不来 → 又变回黑框。`<img>` 的解码路径最短、最可靠。 */
  function videoChipHtml(items, delAct, boxId, covers) {
    return items.map((src, i) => {
      const poster = posterOf(src, covers);
      const attr = poster ? ` poster="${esc(assetUrl(poster))}"` : '';
      const s = poster ? String(src) : videoThumb(src);
      const preload = poster ? 'none' : 'metadata';
      // 叠层用 <img>，不吃点击（pointer-events: none 写在 CSS 里），删除按钮照旧可点
      /* ★ v4.26.0：叠层 src 也必须走 assetUrl —— 网关带前缀时 poster 属性是对的、
         这张 <img> 却打到网关根路径 404，移动端就只剩一个碎图标。 */
      const coverImg = poster ? `<img class="vchip-poster" src="${esc(assetUrl(poster))}" alt="">` : '';
      return `<div class="vchip"><video src="${esc(s)}"${attr} preload="${preload}" muted playsinline></video>${coverImg}` +
        `<span class="vchip-play" aria-hidden="true">▶</span>` +
        `<button type="button" data-act="${delAct}" data-i="${i}" data-box="${boxId}">×</button></div>`;
    }).join('');
  }

  /* 视频播放器。
     v4.6.0 需求 4：除了给 <video> 挂 poster，还在它上面叠一张 <img>（窄屏/触屏才显示）。
     为什么要多这一层：`<video poster>` 在部分安卓 WebView / 微信内置浏览器里要等元数据
     才肯把 poster 画出来，而不带 preload 的远程视频在弱网下元数据要等好几秒 ——
     用户看到的就是一块黑。`<img>` 的解码路径最短、最可靠，点它就直接开播。
     桌面端不显示这层，原生控件该有的行为一点不变。 */
  const videoPlayerHtml = (items, covers) => (items && items.length
    ? `<div class="post-videos">${items.map((src, i) => {
      const poster = posterOf(src, covers);
      const attr = poster ? ` poster="${esc(assetUrl(poster))}"` : '';
      const s = poster ? String(src) : videoThumb(src);
      // v4.12.0：有封面就不预载视频数据（一屏好几段视频时，这一条能省掉全部元数据请求）
      const preload = poster ? 'none' : 'metadata';
      const coverImg = poster
        ? `<img class="pv-poster" src="${esc(assetUrl(poster))}" alt="视频预览" loading="lazy" data-act="pv-start">`
        : '';
      /* v4.26.0（P1）：这一格是 ArtPlayer 的挂载点。
         · 空 div，HTML 里不带任何播放器内容 —— 脚本没加载 / 加载失败时它就是 0 成本；
         · data-keep：让递归最小重绘**不要碰**这个子树（里面是播放器自己建的 DOM）；
         · data-key 带上序号与地址：视频被换掉时 key 变了 → 补丁算法会换成新节点，
           旧实例在 pruneArtPlayers() 里被 destroy，不会出现「换了视频还在放旧的」。 */
      const art = `<div class="pv-art" data-keep data-key="art-${i}-${esc(src)}"`
        + ` data-art-src="${esc(src)}" data-art-poster="${esc(poster)}"></div>`;
      return `<div class="pv-wrap"><video src="${esc(s)}"${attr} controls preload="${preload}" playsinline class="post-video"></video>` +
        `${coverImg}<span class="pv-play" aria-hidden="true">▶</span>${art}</div>`;
    }).join('')}</div>`
    : '');

  /* 封面图 404（旧视频没有侧车封面）时，把这张叠层摘掉 ——
     否则移动端会显示成一个碎图标，比没有封面更难看。捕获阶段接，img 的 error 不冒泡。
     v4.26.0：发布器里的 .vchip-poster 同样要摘（以前只认 .pv-poster，编辑框里留碎图标）。 */
  document.addEventListener('error', (e) => {
    const t = e.target;
    if (t && t.classList && (t.classList.contains('pv-poster') || t.classList.contains('vchip-poster'))) {
      if (t.parentNode) t.parentNode.removeChild(t);
    }
  }, true);

  /* 「▶ 角标」在开播后要自己消失。用媒体事件而不是给 <video> 挂 data-act ——
     挂上去的话，点播放器的进度条 / 音量按钮也会走一次我们的点击处理，
     原生控件就不灵了。`play` / `pause` 不冒泡，所以必须用 capture 阶段接。 */
  document.addEventListener('play', (e) => {
    const box = e.target && e.target.closest ? e.target.closest('.pv-wrap') : null;
    if (box) box.classList.add('playing');
  }, true);
  const pvStop = (e) => {
    const box = e.target && e.target.closest ? e.target.closest('.pv-wrap') : null;
    if (box) box.classList.remove('playing');
  };
  document.addEventListener('pause', pvStop, true);
  document.addEventListener('ended', pvStop, true);

  /* ═══ v4.26.0（P1）：ArtPlayer —— 第三方播放器 ══════════════════════
   *
   * 【为什么引】原生 <video controls> 在三个端上是三套完全不同的控件：iOS 是系统浮层、
   *   安卓 Chrome 是灰色横条、微信内置又是另一套；没有倍速、没有统一的全屏、移动端
   *   手势（双击暂停 / 左右滑进度 / 长按倍速）全都得自己写。用 ~130KB 的 ArtPlayer
   *   换掉这一整摊兼容账，是我们对比 Plyr / xgplayer / Video.js 后的选择（中文文档、
   *   手势最全、MIT、零依赖、单文件）。
   *
   * 【怎么接】三条硬约束，缺一条都会变成为播放器拖累：
   *   ① 渐进增强 —— HTML 里永远先输出能播的原生 <video controls>；
   *      脚本没加载 / 加载失败 / 环境解不了，页面照常播放，只是没有花样式控件。
   *   ② 按需加载 —— 只在页面里真的出现视频时才去拉 vendor 脚本（不看不播零成本）。
   *   ③ 进入布局才挂 —— `clientWidth === 0` 说明它在一个隐藏页签里（或者根本没有布局
   *      引擎，比如 jsdom 测试环境）。这时建实例既看不见、又会占解码器，直接跳过；
   *      下次切到该页签触发 render 时会补挂。
   *
   * 【生命周期】`.pv-art[data-keep]` 是挂载点，实例存在 artLive 里：
   *   · 卡片被删 / 换页 → DOM 不在文档里 → pruneArtPlayers() 里 destroy；
   *   · 视频被换（data-key 变化）→ 补丁算法给一个新节点，旧节点同样走上面的销毁路径。
   *   不销毁的后果是每滚一次列表就多一个在后台跑定时器的实例，久了手机直接卡死。
   * ══════════════════════════════════════════════════════════════ */
  const ART_SRC = '/vendor/artplayer/artplayer.js';
  const artLive = new Map();        // .pv-art 元素 → { art, src }
  let artLoading = null;

  /** 按需加载一次（失败就是失败，不重试 —— 原生 <video> 仍然可用） */
  function ensureArtPlayer() {
    if (window.Artplayer) return Promise.resolve(window.Artplayer);
    if (artLoading) return artLoading;
    artLoading = new Promise((resolve) => {
      const s = document.createElement('script');
      s.src = assetUrl(ART_SRC);
      s.async = true;
      s.onload = () => resolve(window.Artplayer || null);
      s.onerror = () => { artLoading = null; resolve(null); };
      document.head.appendChild(s);
    });
    return artLoading;
  }

  function destroyArt(box) {
    const rec = artLive.get(box);
    if (!rec) return;
    artLive.delete(box);
    try { rec.art.destroy(); } catch { /* 实例可能已经自行销毁 */ }
    const wrap = box.parentNode;
    if (wrap && wrap.classList) wrap.classList.remove('art-on');
  }

  function pruneArtPlayers() {
    if (!artLive.size) return;
    for (const box of Array.from(artLive.keys())) {
      if (!document.body.contains(box)) destroyArt(box);
    }
  }

  /* ★ 极老 WebKit 没有 URL.revokeObjectURL（ArtPlayer 内部会调它销毁临时 blob）。
     补一个空实现，比让整个播放器初始化抛异常划算得多。 */
  if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL !== 'function') {
    URL.revokeObjectURL = () => {};
  }

  function mountArtPlayers() {
    /* 挂载点的高度靠 CSS aspect-ratio 撑（容器 0 高 → 播放器只有一条线）。
       老 WebKit（iOS 14 及更早）不支持它，这种环境就保持原生播放器 —— 能播比好看重要。 */
    if (!window.CSS || typeof CSS.supports !== 'function' || !CSS.supports('aspect-ratio', '16 / 9')) return;
    pruneArtPlayers();
    const boxes = Array.from(document.querySelectorAll('.pv-art[data-art-src]'));
    if (!boxes.length) return;
    const todo = boxes.filter((box) => {
      if (artLive.has(box)) return false;
      const wrap = box.parentNode;
      // 没进入布局（隐藏页签 / 无布局环境）就先不挂，等下次渲染
      return !!(wrap && wrap.clientWidth > 0);
    });
    if (!todo.length) return;

    ensureArtPlayer().then((AP) => {
      if (typeof AP !== 'function') return;   // 加载失败：原生播放器继续工作
      for (const box of todo) {
        if (artLive.has(box) || !document.body.contains(box)) continue;
        const wrap = box.parentNode;
        if (!wrap || !wrap.clientWidth) continue;
        const src = box.getAttribute('data-art-src') || '';
        if (!src) continue;
        const poster = box.getAttribute('data-art-poster') || '';
        try {
          /* 先让挂载点可见（.art-on 给它 16:9 的高度）再建实例：
             ArtPlayer 的高度是 100% 容器，容器 0 高的话画面只有一条线。 */
          wrap.classList.add('art-on');
          const art = new AP({
            container: box,
            url: assetUrl(src),
            poster: poster ? assetUrl(poster) : '',
            theme: '#3b7ddd',
            lang: 'zh-cn',
            autoplay: false,
            muted: false,
            volume: 0.7,
            hotkey: true,
            lock: true,
            fastForward: true,
            autoOrientation: true,
            setting: true,
            playbackRate: true,
            aspectRatio: true,
            fullscreen: true,
            fullscreenWeb: true,
            miniProgressBar: true,
            pip: true,
            airplay: true,
            // 手机端必须保留 playsinline，否则 iOS 会强行接管成全屏
            moreVideoAttr: { playsinline: true, 'webkit-playsinline': true },
          });
          artLive.set(box, { art, src });
        } catch {
          wrap.classList.remove('art-on');   // 建实例失败 → 退回原生控件，别留个空盒子
        }
      }
    });
  }

  /* ═══ 待办表单 ═══════════════════════════════════════════ */

  /* v4.28.7：「时长」下拉已删除（需求原文「删除时长」）。
     结束时间改由「跨天结束日」表达，开始时间字段改名「提醒时间」——
     它决定的是「几点提醒」，不是「几点开始」。因此 DURATION_CHOICES /
     toMin / toHHMM / addMinutes / durationFromTimes / syncTimeUI 一并移除，
     不再保留没人调用的死代码。 */


  /**
   * 待办表单。
   * ★ 打开前先拉一次成员列表：参与人是「从本家庭成员里点选」，
   *   而 state.members 平时只在「我的」页刷新，新注册的成员在这台设备上
   *   要等到切页才看得到——那会让「点选参与人」直接漏人。
   *
   * v4.12.0 按需求重排了字段顺序，理由都写在各自的位置上：
   *   ① 可见范围置顶 —— 「这件家务事给不给全家看」是动笔前就该决定的事，
   *      放在最下面往往保存完才想起来；
   *   ② 重复从一排按钮改成下拉，并和日期并排 —— 七个规则横排在手机上是两行半，
   *      而它和日期是同一个决策（「哪一天、之后怎么重复」）；
   *   ③ 常用时间点选去掉 —— 真正用的人会直接填 HH:MM，不用的人只是被多占一屏；
   *   ④ 备注收成按钮 —— 大多数待办没有备注，常驻一个空 textarea 只是视觉噪音；
   *   ⑤ 邮件提醒 + 催促合并成「提醒方式」 —— 两者本来就是「怎么提醒我」的两种强度，
   *      分成两个控件时用户会两个都填/都不填，最后谁也说不清会发生什么。
   */
  /* ═══ v4.28.2 可见范围：待办 / 动态 / 记录本三处共用的一套控件 ═══
     需求：把原来的「仅自己可见」改成「指定可见成员」——
       · 默认「全家可见」（三个创建入口的默认值都是它）；
       · 选「指定可见成员」时，默认只有自己可见，由创作者自己勾要一起看的人；
       · 没勾的人就是不可见（列表看不到、详情打不开、推送也不发给他）。
     ★ 存储口径：visibility 仍是 'family' / 'private'（不改库值，老数据零变化），
       'private' 的含义变成「我 + visible_to 里的人」；visible_to 为空 = 仅自己可见。
       所以下面这些函数都只负责**界面**与**提交字段**，判断可见性永远由服务端做。 */

  /** 除自己以外的家庭成员（自己始终可见，不出现在勾选列表里） */
  /**
   * 可见成员候选：v4.28.8 起包含**所有用户（含自己）**。
   * 需求原文「选择指定成员可见时列出所有用户，默认选择自己且不可取消」——
   * 以前这里只列「其他成员」，自己的可见性被写成一句提示文字，等于要求用户相信一句说明；
   * 现在把本人作为一个恒亮的、点不掉的成员摆出来，看得见的东西才不用解释。
   */
  function visOthers() {
    return activeMembers();
  }

  /** 可见范围选择器 + 成员勾选面板。visibleTo 是 id 数组（新数据）或逗号串（兜底）。
      opts.locked（v5.6.0）：编辑别人创建的内容时只读展示当前范围，不可修改
      （「只有创建者可以修改可见范围」—— 控件锁住，提交时也不带这两个字段）。 */
  function visPickHtml(vis, visibleTo, opts) {
    const locked = !!(opts && opts.locked);
    const priv = vis === 'private';
    const sel = new Set((Array.isArray(visibleTo) ? visibleTo : String(visibleTo || '').split(','))
      .map((x) => Number(x)).filter(Boolean));
    const meId = Number((state.me && state.me.id) || 0);
    const all = visOthers();
    const lockTip = '只有创建者可以修改可见范围';
    const chips = all.length
      ? all.map((m) => {
        const id = Number(m.id);
        const isMe = id === meId;
        /* 自己恒选中且不可取消：本人永远看得到自己的待办（服务端 VISIBLE 也是这么判的），
           所以这里不是「一个可以改的选项」，而是一个事实。 */
        const on = isMe || sel.has(id);
        return `<button type="button" class="chip vis-chip${on ? ' on' : ''}${isMe ? ' vis-self' : ''}"
            data-act="vis-member" data-vis-id="${id}"${isMe ? ' disabled title="本人始终可见"' : (locked ? ` disabled title="${lockTip}"` : '')}>${esc(m.display_name)}${isMe ? '（我）' : ''}</button>`;
      }).join('')
      : '<span class="field-hint">家里还没有其他成员</span>';
    return `
      <div class="segmented${locked ? ' is-locked' : ''}" data-act="vis-pick"${locked ? ` title="${lockTip}"` : ''}>
        <button type="button" data-vis="family" class="${priv ? '' : 'on'}"${locked ? ' disabled' : ''}><span class="ico ico-vis-family" aria-hidden="true"></span>全家可见</button>
        <button type="button" data-vis="private" class="${priv ? 'on' : ''}"${locked ? ' disabled' : ''}><span class="ico ico-vis-private" aria-hidden="true"></span>指定可见成员</button>
      </div>
      <div class="vis-members${priv ? '' : ' hidden'}" data-vis-box>
        <div class="chips">${chips}</div>
      </div>`;
  }

  /** 从弹窗当前状态读出 { visibility, visibleTo } —— 保存时统一用它，不各写一套 */
  function visReading(layer) {
    const visibility = layer && layer.dataset.visibility === 'private' ? 'private' : 'family';
    const ids = Array.from((layer || document).querySelectorAll('[data-act="vis-member"].on'))
      .map((b) => Number(b.dataset.visId)).filter(Boolean);
    return { visibility, visibleTo: visibility === 'private' ? ids : [] };
  }

  /** 可见性徽章文案（纯文本，给角标 title 等无障碍属性用）：全家可见 / 指定 N 人 / 仅自己可见 */
  function visBadgeText(t) {
    if (!t || t.visibility !== 'private') return '';
    const n = (t.visibleTo || []).length;
    return n ? `指定 ${n} 人可见` : '仅自己可见';
  }
  /** 徽章 HTML：与「指定可见成员」按钮同一把锁，全家可见时不渲染（与旧行为一致）。
      v6.8.1：移动端记录卡传 iconOnly=true —— 只留图标，文案移到 title/aria-label，
      PC 与其它列表维持原样，屏幕阅读器也不会丢信息。 */
  function visBadgeHtml(t, iconOnly) {
    const txt = visBadgeText(t);
    if (!txt) return '';
    if (iconOnly) {
      return `<span class="badge priv icon-only" title="${esc(txt)}" aria-label="${esc(txt)}"><span class="ico ico-vis-private" aria-hidden="true"></span></span>`;
    }
    return `<span class="badge priv"><span class="ico ico-vis-private" aria-hidden="true"></span>${esc(txt)}</span>`;
  }

  /**
   * 待办弹窗里的「参与人物」联动：不可见的人置灰、不可点。
   * 需求原文：「若某成员被设为不可见，则参与人物点选处该成员显示为灰色不可选状态」。
   * ★ 只对**登记在册的成员**生效；历史手输的名字（比如没账号的「奶奶」）没有 id，
   *   无法判断可见性，保持可点 —— 否则老数据会被一条规则直接锁死。
   */
  function syncPartChips(layer) {
    if (!layer) return;
    const priv = layer.dataset.visibility === 'private';
    const allow = new Set(Array.from(layer.querySelectorAll('[data-act="vis-member"].on'))
      .map((b) => Number(b.dataset.visId)));
    const meId = Number((state.me && state.me.id) || 0);
    const idOf = new Map();
    for (const m of activeMembers()) idOf.set(String(m.display_name), Number(m.id));
    const blocked = [];
    for (const chip of layer.querySelectorAll('#part-chips [data-act="part-toggle"]')) {
      const uid = idOf.get(String(chip.dataset.name || ''));
      const off = !!priv && !!uid && uid !== meId && !allow.has(uid);
      chip.classList.toggle('off', off);
      chip.disabled = off;
      chip.title = off ? '不在「指定可见成员」里，收不到这条待办的提醒' : '';
      if (off) blocked.push(String(chip.dataset.name || ''));
    }
    /* 已经选中、现在又被设成不可见的人要从参与人里摘掉：
       否则保存下去就是「参与人里有他，但他看不到这条待办」——
       服务端也不会给他发提醒（par 与可见性口径冲突），用户只会觉得「选了却没通知」。 */
    if (blocked.length) {
      const list = modalParticipants().filter((n) => !blocked.includes(n));
      if (list.length !== modalParticipants().length) setModalParticipants(list);
    }
  }

  /**
   * v4.28.6：「记录本提醒」候选（待办添加页）。
   * 只列**已勾「开启提醒」且未归档**的记录 —— 归档表示「收起来了」，即使还留着提醒勾选
   * 也不该再被翻出来当候选。数据源复用 /api/records 的默认口径（archived=0），不新增接口。
   */
  /** v5.6.2 需求 4：记录正文 → 待办备注。
      逐行过滤掉「已勾选的勾选项（☑ …）」，其余（普通文字 / 未勾选的 ☐ 项）保留；
      压缩多余空行并截到 500 字。与后端 records.update 回写待办时同一口径（src/api.js todoNoteFromRecord）。 */
  function todoNoteFromRecordContent(content) {
    const lines = String(content == null ? '' : content).replace(/\r\n?/g, '\n').split('\n');
    const kept = [];
    for (const raw of lines) {
      const line = String(raw).replace(/[ \t]+$/, '');
      if (/^\s*☑/.test(line)) continue;      // 已勾选完成的清单项不进备注
      kept.push(line);
      if (kept.length >= 80) break;
    }
    const text = kept.join('\n').replace(/\n{3,}/g, '\n\n').replace(/^\n+|\n+$/g, '');
    return text.length > 500 ? text.slice(0, 499) + '…' : text;
  }

  async function toggleTodoRecordPicker(layer) {
    const wrap = layer.querySelector('#todo-record-wrap');
    if (!wrap) return;
    if (!wrap.classList.contains('hidden')) { wrap.classList.add('hidden'); return; }
    let list = [];
    try {
      const out = await api('/api/records?archived=0');
      list = (out.records || []).filter((r) => r.remind && !r.archived);
    } catch (err) { toast(err.message || '读取记录本失败', 'err'); return; }
    if (!list.length) {
      toast('记录本里还没有「已开启提醒」且未归档的记录', 'err');
      return;
    }
    wrap.dataset.list = JSON.stringify(list.map((r) => ({
      id: r.id, title: String(r.title || ''), content: todoNoteFromRecordContent(r.content),
    })));
    wrap.innerHTML = `
      <div class="field-hint" style="margin-top:8px">点一条把它的标题与内容带进这条待办（日期、时间仍在这里设）：</div>
      <div class="chips" style="margin-top:6px">
        ${list.map((r) => `<button type="button" class="chip" data-act="todo-record-apply" data-id="${Number(r.id)}">${esc(r.title)}</button>`).join('')}
      </div>`;
    wrap.classList.remove('hidden');
  }

  /** 选中一条记录：**记录标题就是这条待办的事项，记录内容进备注**（v4.28.11 需求 3）。
      这是「从记录本里挑一件要做的事」的入口 —— 事项名照搬记录标题，才不会让人
      再想一遍怎么描述；内容作为备注留在下面当背景。
      ★ 它只是内容入口，不额外派生任何提醒逻辑：日期、时间、提醒类型都还是这条待办自己的。 */
  function applyTodoRecord(layer, recId) {
    const wrap = layer.querySelector('#todo-record-wrap');
    if (!wrap) return;
    let list = [];
    try { list = JSON.parse(wrap.dataset.list || '[]'); } catch { /* 忽略 */ }
    const rec = list.find((x) => String(x.id) === String(recId));
    if (!rec) return;
    const titleEl = layer.querySelector('[data-mk="title"]');
    if (titleEl) titleEl.value = rec.title;
    const noteWrap = layer.querySelector('#todo-note-wrap');
    const noteEl = layer.querySelector('[data-mk="note"]');
    if (noteEl) {
      const cur = String(noteEl.value || '').trim();
      /* v5.6.2 需求 4：记录里已勾选（☑）的清单项不再灌进备注，其余内容照常带入 */
      const body = todoNoteFromRecordContent(rec.content);
      if (body) noteEl.value = cur ? `${cur}\n\n${body}` : body;
    }
    if (noteWrap) noteWrap.classList.remove('hidden');
    const nb = layer.querySelector('[data-act="todo-note-open"]');
    if (nb) nb.classList.add('hidden');
    /* 记下来源：卡片右上角的「记录本」角标靠它，推送模板也据此标一句 */
    layer.dataset.recordId = String(rec.id);
    /* 记录本提醒的意义就是「要提醒我」：如果用户之前选了「不提醒」，带进来时切回系统默认，
       否则这条待办建出来根本不会响（比不提供这个入口更让人困惑）。 */
    const modeSel = layer.querySelector('[data-mk="remindMode"]');
    if (modeSel && modeSel.value === 'none') {
      modeSel.value = 'system';
      modeSel.dispatchEvent(new Event('change', { bubbles: true }));
    }
    wrap.classList.add('hidden');
    toast(`已带入记录本「${rec.title}」`, 'ok');
  }

  async function openTodoForm(todo) {
    const isEdit = !!todo;
    try { await refreshMembers(); } catch { /* 拉不到就用现有列表兜底，不阻断填写 */ }
    /* v4.28.15 需求 3：编辑态也认草稿 —— 「改了一半就关掉 / 刷新」不该白改。
       只认这一条的键（fh-todo-draft-edit-<id>），不会和新建草稿或别的待办串内容。 */
    const editDraft = isEdit ? readEditDraft('todo', todo) : null;
    const t = (() => {
      const base = todo || {
        title: '', note: '', date: state.selected, endDate: '', endTime: '',
        /* v4.17.0 需求 4：新建待办的开始时间默认 = 消息推送设置里待办提醒的默认推送时间。
           大多数「要提醒的待办」就发生在那个点上，预填比每次手敲更省事；
           不想要的人清空即可（空 = 不带时间，催促走默认提醒时间）。 */
        startTime: myRemindTime(),
        participants: [], priority: 'normal', repeat: '', repeatRule: '', visibility: 'family', done: false,
        remind: true, remindAdvanceDays: -1, urgeMinutes: 0, urgeMaxCount: 20, urgeWindowStart: '08:00', urgeWindowEnd: '22:00',
        urgeStartAt: '',
        /* v4.28.7：新建待办默认「提前 5 分钟」这一档的位置先摆好，
           但默认提醒类型仍是「到点提醒」——值在这儿只是让切换过去时不用再填一遍。 */
        advanceValue: -1, advanceUnit: 'minute',
        repeatEndMode: 'never', repeatEndDate: '', repeatEndCount: 0,
      };
      /* 草稿一律当**初值**合并进来（不做事后回填 DOM）：
         模板能一次性渲染成草稿的样子，syncRemind / syncRepeatEnd 之类的
         派生状态也跟着初值走，不会出现「看着是草稿、保存出来的却不是」。 */
      if (todo) {
        if (!editDraft) return base;
        return Object.assign({}, base, editDraft, {
          id: todo.id,
          updatedAt: todo.updatedAt,
          /* ★ 必须清掉 repeatRule：Repeat.rule() 是「repeatRule 优先、repeat 回落」，
             留着库里那条旧规则的话，草稿里改的「重复」永远不会生效。 */
          repeatRule: '',
          _draftRestored: true,
        });
      }
      const d = readTodoDraft();
      return d ? Object.assign({}, base, d, { _draftRestored: true }) : base;
    })();
    // v4.10.0：重复规则的当前值走统一读取（repeat_rule 优先、repeat 回落）
    const curRule = Repeat.rule(t);
    const myName = state.me ? state.me.display_name : '';
    // 候选 = 本家庭全部成员 +（编辑时）该事项历史里出现过的名字。
    // 后者是旧版本手输参与人留下的，保留出来才能被取消掉，不至于变成改不掉的脏数据。
    const names = Array.from(new Set([
      ...activeMembers().map((m) => m.display_name),
      ...(myName ? [myName] : []),
      ...(t.participants || []),
    ]));
    // 默认选中本人：参与人才是邮件提醒的收件人，默认空着等于默认不发
    const chosen = new Set((t.participants && t.participants.length) ? t.participants : (myName ? [myName] : []));
    /* v4.12.0：提醒方式三档（邮件提醒与催促完成合并后的产物）。
       'system' 用系统配置的提醒方式（邮件 / 企业微信 / 两者），是默认值。 */
    const urgeOn = Number(t.urgeMinutes) > 0;
    /* v4.22.0 需求 1 / v4.28.7：提前量可能是分钟 / 小时 / 天。
       ★ v4.28.9 修：这里必须读「这条待办自己设的值」（-1 = 没设、跟随家庭默认），
         不能读「实际生效值」。服务端早先把 advanceValue 下成了生效值，
         于是家庭默认设了提前天数时，**每一条待办**打开都显示成「提前提醒」，
         一保存就把家庭默认写死成这条待办自己的设置 —— 这就是
         「现有待办（含重复事项）全变成提前提醒」的根因。
         另外 0 天的提前等价于不提前，也不该算「设了提前量」。 */
    const advRaw = Number(t.advanceValue);
    const hasNewAdv = Number.isFinite(advRaw) && advRaw > 0;
    const legacyRaw = Number(t.remindAdvanceDays);
    const legacyAdv = Number.isFinite(legacyRaw) && legacyRaw > 0 && legacyRaw <= 29 ? legacyRaw : -1;
    const ownAdv = hasNewAdv ? advRaw : legacyAdv;
    /* v4.28.10 需求 4：草稿里记了用户手选的提醒类型就以它为准 ——
       只按 remind/urge/提前量反推的话，「提前提醒 + 提前 0 天」这种组合会还原成「到点提醒」。
       v4.28.15：编辑草稿同样带 remindMode，所以这里不再限制「只有新建才认」。 */
    const remindMode = t.remindMode
      ? String(t.remindMode)
      : (t.remind === false ? 'none' : (urgeOn ? 'urge' : (ownAdv > 0 ? 'advance' : 'system')));
    /* v4.28.7：新建默认「提前 5 分钟」；编辑时按库里存的单位回填 */
    let advUnit0 = hasNewAdv ? String(t.advanceUnit || 'day') : (legacyAdv > 0 ? 'day' : 'minute');
    let advValue0 = ownAdv > 0 ? ownAdv : 5;
    /* ★ v4.28.11 需求 5：每天重复的事项不能按天提前 ——「提前 1 天」等于落到上一个周期，
       提醒就永远落在「上一次的那一天」，等于白设。打开编辑页时库里如果是「每天 + 按天」，
       就地折算成小时（×24−1，封顶 23），否则下拉里那个被置灰的「天」会成为
       选不中又改不掉的死状态。 */
    if (curRule === 'daily' && advUnit0 === 'day') {
      advValue0 = Math.min(23, Math.max(1, advValue0 * 24 - 1));
      advUnit0 = 'hour';
    }
    /* v4.28.9 需求 3：「提前」是选择框（按单位封顶）。
       v4.28.11 需求 5：范围重新定为 分钟 1-59 / 小时 1-23 / 天 1-29；
       每周重复按天最多 6 —— 提前 7 天就正好压到上一次的那一天。
       ★ 已经存着的值即使超出上限也要留在选项里（否则打开编辑页会看到「1」，
         等于静默改数）；真正超范围由保存时的提示拦。 */
    const dayCapOf = (rep) => (rep === 'weekly' ? 6 : 29);
    const advCapOf = (u, rep) => (u === 'hour' ? 23
      : u === 'day' ? dayCapOf(rep === undefined ? curRule : rep) : 59);
    /* v4.28.12：库里可能存着「每周 + 提前 20 天」这类旧值 ——
       打开编辑页时就落到上限，免得下拉框里选中一个不存在的项（变成空值）。
       只改表单显示，保存前不动库；真的要改还是得点保存。 */
    advValue0 = Math.min(advValue0, advCapOf(advUnit0, curRule));
    /* v4.28.12：capIn 显式传入时严格只生成 1..cap。
       上一版为了「不静默改掉超范围的旧值」，会把选项撑到旧值那么大 ——
       于是「每周 + 按天」里出现了 7、8…29，选中就是一个必然保存失败的组合。
       现在超范围的值在打开编辑页时就落到上限（见下面的夹取），选项里不再有非法值。 */
    const advOpts = (u, cur, capIn) => {
      const cap = capIn != null ? capIn : advCapOf(u);
      const keep = Math.min(cap, Math.max(1, Math.round(Number(cur) || 1)));
      let s = '';
      for (let i = 1; i <= cap; i++) s += `<option value="${i}"${keep === i ? ' selected' : ''}>${i}</option>`;
      return s;
    };
    /* v4.28.7：新建默认简洁视图（只填「做什么」）；编辑默认详细，否则看不到已有设置 */
    /* v4.28.15：新建草稿里如果记着「详细」，就按详细打开 ——
       否则恢复出来的日期 / 重复 / 提醒设置全在隐藏区里，一保存就被「一句话待办」覆盖掉。 */
    const startDetail = isEdit || t.viewMode === 'detail';
    const repEndMode = String(t.repeatEndMode || 'never');
    /* v4.28.8：提醒时间不再在标签上写括号说明 —— 输入框里直接显示具体时刻
       （用户设过用他的，没设过用管理员的），来源由摘要那一句话交代。 */
    const tInfo = remindTimeInfo();
    /* v6.0.5：一句话待办的默认提醒时间 = 下一个 10 分整点。
       只在「新建 + 一句话 + 没有草稿」时覆盖 —— 草稿里的时间是人手动改过的，
       每次打开都重置成整点等于把那次修改吞掉。详细模式仍用「我的默认提醒时间」
       （那是用户自己在设置里定的，比凑整更有意义）。 */
    if (!isEdit && !startDetail && !t._draftRestored) t.startTime = nextTenMinuteTime();

    openModal({
      title: isEdit ? '编辑待办' : '添加待办',
      fullscreen: true,
      body: `
        ${t._draftRestored ? `<div class="draft-bar">
          <span class="grow">📝 已恢复上次未保存的内容</span>
          <button type="button" class="drop" data-act="todo-draft-drop" data-id="${isEdit ? t.id : ''}">丢弃草稿</button>
        </div>` : ''}
        <!-- ① 可见范围置顶（v4.28.8：选「指定可见成员」时列出全部用户，本人恒选中且不可取消）
             v4.28.9 需求 7：去掉「可见范围」这个标题 —— 两个按钮本身就说明了它在问什么。 -->
        <div class="field field-vis">
          ${visPickHtml(t.visibility, t.visibleTo, { locked: isEdit && t.mine === false })}
        </div>

        <!-- ② 参与提醒人物：v4.28.8 去掉括号说明 —— 摘要里会讲清「提醒谁」，
             这里再写一段解释只是噪音。 -->
        <div class="field"><span>参与提醒人物</span>
          <div class="chips" id="part-chips">
            ${names.map((n) =>
              `<button type="button" class="chip${chosen.has(n) ? ' on' : ''}" data-act="part-toggle" data-name="${esc(n)}">${esc(n)}${n === myName ? '（我）' : ''}</button>`).join('')}
          </div>
        </div>

        <!-- ③ 待办事项：v4.28.8 加高到 3 行（长一点的事项不用边打边滚）。
             记录本提醒只在详细模式出现，并且内嵌在这个框的右下角 ——
             它做的事就是「把记录本里的内容带进这个框」，跟这个框是同一件事，
             另起一行反而像是另一个字段。 -->
        <label class="field fld todo-title-field">
          <textarea class="fld-inp" data-mk="title" rows="3" maxlength="100"
                    placeholder="请输入待办事项">${esc(t.title)}</textarea>
          <span class="flab">待办事项</span>
          <button type="button" class="todo-record-inline" data-act="todo-record-pick">＋ 记录本提醒</button>
        </label>
        <div id="todo-record-wrap" class="hidden"></div>

        <!-- ④ 备注：v4.28.8 收到 1 行。大多数备注只有一句，给 3 行等于逼着人看留白；
             真要写长，textarea 自己可以往下拉。 -->
        <label class="field fld todo-note-field">
          <textarea class="fld-inp" data-mk="note" maxlength="2000" rows="1"
                    placeholder="请输入备注">${esc(t.note)}</textarea>
          <span class="flab">备注</span>
        </label>

        <!-- ⑤ 开始日期 + 提醒时间：v6.0.5 移出详细区，一句话待办也要能设。
             「哪天、几点」是这条待办最基本的两个坐标 —— 藏进详细模式等于
             逼着人先点一次「切换详细待办」才能改，而这两项恰恰是最常改的。 -->
        <div class="time-row todo-date-row todo-when">
          <label class="field field-sm"><span>开始日期</span>
            <input type="date" data-mk="date" value="${esc(t.date || todayKey())}"></label>
          <label class="field field-sm"><span>提醒时间</span>
            <input type="time" data-mk="startTime" value="${esc(t.startTime || tInfo.time)}"></label>
        </div>

        <!-- ⑥ 规则摘要：一句话模式下把自己的设置讲成一句话，不用展开也心里有数 -->
        <div class="rule-line" id="todo-rule-line"></div>

        <!-- ⑦ 详细区：重复 / 结束重复 / 提醒类型（v6.0.5 起不含日期时间、重要程度、提醒渠道） -->
        <div id="todo-detail"${startDetail ? '' : ' class="hidden"'}>
          <!-- 重复与结束重复并排：一个决定「多久一次」，一个决定「何时收手」 -->
          <div class="time-row todo-date-row">
            <label class="field field-sm"><span>重复</span>
              <select data-mk="repeat" title="选了重复就不能跨天">
                <option value=""${!curRule ? ' selected' : ''}>不重复</option>
                <option value="daily"${curRule === 'daily' ? ' selected' : ''}>每天</option>
                <option value="weekly"${curRule === 'weekly' ? ' selected' : ''}>每周</option>
                <option value="monthly_solar"${curRule === 'monthly_solar' ? ' selected' : ''}>每月（公历）</option>
                <option value="monthly_lunar"${curRule === 'monthly_lunar' ? ' selected' : ''}>每月（农历）</option>
                <option value="yearly_solar"${curRule === 'yearly_solar' ? ' selected' : ''}>每年（公历）</option>
                <option value="yearly_lunar"${curRule === 'yearly_lunar' ? ' selected' : ''}>每年（农历）</option>
              </select></label>
            <label class="field field-sm"><span>结束重复</span>
              <select data-mk="repeatEndMode">
                <option value="never"${repEndMode === 'never' ? ' selected' : ''}>永不</option>
                <option value="date"${repEndMode === 'date' ? ' selected' : ''}>按时间</option>
                <option value="count"${repEndMode === 'count' ? ' selected' : ''}>按次数</option>
              </select></label>
          </div>
          <!-- 结束重复（v4.28.8 修复）：按时间 → 日期选择；按次数 → 次数输入。
               两块各自就是一个完整的字段行，用 display 直接切；
               旧结构是「外层 hidden 包着两个各自 hidden 的 div」，
               外层一旦被判定为隐藏，里面怎么切都出不来 —— 这正是它看起来「点了没反应」的原因。 -->
          <div id="repeat-end-box" class="repeat-end-box${repEndMode === 'never' || !curRule ? ' hidden' : ''}">
            <label class="field field-sm" id="repeat-end-date-wrap">
              <span>结束日期</span>
              <input type="date" data-mk="repeatEndDate" value="${esc(t.repeatEndDate || '')}">
            </label>
            <label class="field field-sm" id="repeat-end-count-wrap">
              <span>提醒次数</span>
              <input type="number" data-mk="repeatEndCount" min="1" max="99" step="1"
                     value="${Number(t.repeatEndCount) > 0 ? Number(t.repeatEndCount) : 10}">
            </label>
            <div class="field-hint" id="repeat-end-hint"></div>
          </div>

          <!-- 提醒类型：v4.28.7 起改叫「提醒类型」（它决定的是提醒怎么发生，不是走哪条通道）。
               v4.28.8：删掉下方说明 —— 通道与默认值都写进了一句话摘要，这里再讲一遍是重复。
               v4.28.9 需求 3：它和它的两个子项（提前量 / 催促间隔）一起上移到「重要程度」上方 ——
               先定「怎么提醒」，再定「多重要」，读起来是一个决策而不是两段设置。 -->
          <label class="field field-std"><span>提醒类型</span>
            <select data-mk="remindMode">
              <option value="system"${remindMode === 'system' ? ' selected' : ''}>到点提醒</option>
              <option value="urge"${remindMode === 'urge' ? ' selected' : ''}>到点提醒 + 催促完成</option>
              <option value="advance"${remindMode === 'advance' ? ' selected' : ''}>提前提醒</option>
              <option value="none"${remindMode === 'none' ? ' selected' : ''}>不提醒</option>
            </select>
          </label>

          <!-- 提前量：v4.28.9 需求 3：「提前」从输入框改成选择框（1–99，按单位封顶），
               手机上不用弹键盘，也不会填出 0 / 负数 / 空值。 -->
          <div id="advance-box" class="field advance-box${remindMode === 'advance' ? '' : ' hidden'}">
            <span>提前量</span>
            <div class="time-row todo-date-row">
              <label class="field field-sm"><span>提前</span>
                <select data-mk="advanceValue">${advOpts(advUnit0, advValue0, advCapOf(advUnit0, curRule))}</select></label>
              <label class="field field-sm"><span>单位</span>
                <select data-mk="advanceUnit">
                  <option value="minute"${advUnit0 === 'minute' ? ' selected' : ''}>分钟</option>
                  <option value="hour"${advUnit0 === 'hour' ? ' selected' : ''}>小时</option>
                  <!-- v4.28.11 需求 5：每天重复的事项不能按天提前（一提前就跨到上一周期） -->
                  <option value="day"${advUnit0 === 'day' ? ' selected' : ''}${curRule === 'daily' ? ' disabled' : ''}>天</option>
                </select></label>
            </div>
          </div>

          <!-- 催促间隔：只有选了「催促」才出现。v4.28.8：删掉框下那三行说明，
               催促的行为（到点起催、按首选+兜底发）在摘要里一句话带过。 -->
          <div id="urge-box" class="field urge-box${remindMode === 'urge' ? '' : ' hidden'}">
            <span>催促间隔</span>
            <select data-mk="urgeMinutes">
              ${[5, 10, 15, 20, 30, 45, 60].map((m) =>
                `<option value="${m}"${Number(t.urgeMinutes) === m || (!t.urgeMinutes && m === 10) ? ' selected' : ''}>每 ${m} 分钟催一次</option>`).join('')}
            </select>
            <!-- v4.14.0 需求 5：只留「最多催几次」；开始时刻 / 静默时段不再出现在界面上。 -->
            <div class="time-row">
              <label class="field field-sm"><span>最多催几次</span>
                <input type="number" data-mk="urgeMaxCount" min="0" max="999" value="${Number(t.urgeMaxCount) || 0}"
                       title="0 = 不限次数；催够自动停"></label>
            </div>
          </div>

          <!-- v6.0.5：重要程度与提醒渠道两块已下线。
             单条待办不再分重要程度（列表角标、推送文案里的「重要程度」一并去掉），
             提醒渠道本来只是全局设置的只读回显，留在表单里只是重复。 -->
        </div>`,
      foot: `
        ${isEdit ? `<button type="button" class="btn-danger btn-sm" data-act="todo-delete" data-id="${t.id}">删除</button>` : ''}
        <!-- v4.20.0（审查 W-9）：重复事项的「收尾」入口。
             重复事项本来就没有完成状态，没有这个按钮的话它只会永久留在库里每天提醒一次。 -->
        ${isEdit && Repeat.rule(t) && !t.repeatEnded ? `<button type="button" class="btn-ghost btn-sm" data-act="todo-end-repeat" data-id="${t.id}">结束重复</button>` : ''}
        <!-- v6.6.0 需求 8：结束之后它就进了「已完成」，恢复的入口只有这里 ——
             没有这颗按钮，用户只能改结束条件来「骗」它重新开始。 -->
        ${isEdit && Repeat.rule(t) && t.repeatEnded ? `<button type="button" class="btn-soft btn-sm" data-act="todo-resume-repeat" data-id="${t.id}">恢复重复</button>` : ''}
        <div class="spacer"></div>
        <!-- v4.28.10 需求 4：草稿保存状态（v4.28.15 起编辑态也有草稿，所以两种态都显示） -->
        <span class="draft-hint hidden" id="todo-draft-hint"></span>
        ${isEdit && !Repeat.rule(t) ? `<button type="button" class="btn-ghost" data-act="todo-done" data-id="${t.id}">${t.done ? '标为未完成' : '标为已完成'}</button>` : ''}
        <!-- v4.28.8：一句话 / 详细 的切换放在保存按钮左侧 ——
             它改变的是「这个表单有多少字段」，属于提交前最后一次选择，
             摆在表单底部会让人以为那是「保存之后再说」的事。
             v4.28.9 需求 2：**编辑时不给这个按钮** ——
             编辑的对象是一条已经存在的待办，它有几个字段是既定事实，
             不存在「改成一句话待办」这回事；留着只会让人以为能把已有设置一键抹掉。 -->
        ${isEdit ? '' : '<button type="button" class="btn-ghost btn-sm" data-act="todo-mode-toggle">切换详细待办</button>'}
        <button type="button" class="btn-primary" data-act="todo-save" data-id="${isEdit ? t.id : ''}">保存</button>`,
      onMount: (layer) => {
        /* v4.28.15 需求 3：新建与编辑都存草稿，键按条目分（见 editDraftKey） */
        layer.dataset.todoMode = isEdit ? 'edit' : 'new';
        layer.dataset.todoId = isEdit ? String(t.id) : '';
        /* v5.6.0：'0' = 别人创建的待办 → 可见范围只读且不提交 */
        layer.dataset.mine = (isEdit && t.mine === false) ? '0' : '1';
        /* 打开时库里的版本号：恢复草稿前先比对，别人改过就不覆盖 */
        layer.dataset.draftUpdatedAt = isEdit ? String(t.updatedAt || '') : '';
        if (isEdit && Number(t.recordId) > 0) layer.dataset.recordId = String(Number(t.recordId));
        layer.dataset.participants = JSON.stringify(Array.from(chosen));

        layer.dataset.visibility = t.visibility;
        layer.dataset.repeat = curRule || '';
        /* v4.28.7：视图模式。新建默认简洁（只填「做什么」），编辑默认详细（否则看不到已有设置） */
        layer.dataset.mode = startDetail ? 'detail' : 'simple';
        /* v4.13.0：草稿提示的初始状态（恢复过草稿就把「已保存」的时间亮出来） */
        if (t._draftRestored) paintDraftHint('todo');

        const $mk = (k) => layer.querySelector(`[data-mk="${k}"]`);
        const val = (k) => { const el = $mk(k); return el ? String(el.value || '') : ''; };

        /* 提前量的中文短语，摘要与「提前提醒」选项文案共用 */
        const advancePhrase = () => {
          const n = Math.max(1, Math.round(Number(val('advanceValue')) || 5));
          const u = val('advanceUnit') || 'minute';
          return `${n} ${u === 'minute' ? '分钟' : u === 'hour' ? '小时' : '天'}`;
        };

        /* v4.28.8：结束重复的显隐。
           「按时间」= 一个日期选择器；「按次数」= 一个次数输入框。
           ★ 修的是 old 版的结构性 bug：两个子块各自 hidden、外层再 hidden 一次，
             外层被判定隐藏时里面怎么切都出不来（表现就是「选了按时间没反应」）。
             现在外层只管「有没有重复规则」，里层按 mode 单点切换。 */
        const syncRepeatEnd = () => {
          /* v4.28.9 需求 4：不重复就没有「结束重复」这回事 ——
             下拉置灰不可选，值归到「永不」。否则会存进「不重复 + 按时间结束」
             这种自相矛盾的组合：它永远不会生效，只会在下次打开时让人以为设置丢了。 */
          const hasRepeat = !!layer.dataset.repeat;
          const endSel = $mk('repeatEndMode');
          if (endSel) {
            endSel.disabled = !hasRepeat;
            endSel.title = hasRepeat ? '' : '选了「重复」才能设结束条件';
            if (!hasRepeat) endSel.value = 'never';
          }
          const mode = hasRepeat ? (val('repeatEndMode') || 'never') : 'never';
          const box = layer.querySelector('#repeat-end-box');
          if (box) box.classList.toggle('hidden', !hasRepeat || mode === 'never');
          const dw = layer.querySelector('#repeat-end-date-wrap');
          if (dw) dw.style.display = mode === 'date' ? '' : 'none';
          const cw = layer.querySelector('#repeat-end-count-wrap');
          if (cw) cw.style.display = mode === 'count' ? '' : 'none';
          const dateInp = $mk('repeatEndDate');
          /* 没选过结束日期时先填「开始日期 + 3 个月」：给一个能直接确认的默认值，
             而不是让用户面对一个空日期框自己算到哪天。 */
          if (dateInp && mode === 'date' && !dateInp.value) {
            const base = val('date') || todayKey();
            const d = new Date(base + 'T00:00:00Z');
            d.setUTCMonth(d.getUTCMonth() + 3);
            dateInp.value = d.toISOString().slice(0, 10);
          }
          const hint = layer.querySelector('#repeat-end-hint');
          if (hint) {
            if (mode === 'date') {
              const d = val('repeatEndDate');
              hint.textContent = d ? `时间 · ${d} 之后不再重复` : '选择结束日期后不再重复';
            } else if (mode === 'count') {
              const n = Math.round(Number(val('repeatEndCount')) || 0);
              hint.textContent = n ? `次数 · 成功提醒 ${n} 次后自动结束` : '填写 1–99 次';
            } else hint.textContent = '';
          }
        };

        /* 规则摘要（v4.28.8 按需求范本重写）：
           「本条待办将在 <设定日期>，<提醒时间> 推送，<是否催办>，<重复规则>，
             通过 <提醒渠道> <提醒方式> 推送 <参与人物>」
           后面再补一句重要程度与结束条件 —— 需求要求这些也要展示，
           但它们不是「会不会推送」的一部分，硬塞进主句只会让那句话读不懂。 */
        const syncRuleLine = () => {
          const box = layer.querySelector('#todo-rule-line');
          if (!box) return;
          /* v4.28.8：一句话模式的规则是**固定的默认**（今天起、每天重复、到点提醒、只发给自己），
             摘要必须按「保存后实际会怎样」来写 —— 否则会出现「摘要说只提醒一次、
             存进去却是每天重复」这种自相矛盾的说明。 */
          const simpleMode = layer.dataset.mode !== 'detail';
          /* v6.0.5：一句话待办不再默认「每天重复」—— 一句话速记的多半是一次性的事，
             天天提醒反而变成噪音。要重复就切详细待办。 */
          const rep = simpleMode ? '' : (layer.dataset.repeat || '');
          const m = simpleMode ? 'system' : (val('remindMode') || 'system');

          /* 日期：详细模式读输入框；一句话模式走「今天 / 已选中的那天」 */
          const dk = val('date') || state.selected || todayKey();
          const dObj = new Date(dk + 'T00:00:00Z');
          const gap = Math.round((Date.parse(dk + 'T00:00:00Z')
            - Date.parse(todayKey() + 'T00:00:00Z')) / 86400000);
          const dateText = !Number.isFinite(gap) ? dk
            : gap === 0 ? `今天（${dObj.getUTCMonth() + 1}月${dObj.getUTCDate()}日）`
              : gap === 1 ? `明天（${dObj.getUTCMonth() + 1}月${dObj.getUTCDate()}日）`
                : gap === 2 ? `后天（${dObj.getUTCMonth() + 1}月${dObj.getUTCDate()}日）`
                  : `${dObj.getUTCMonth() + 1}月${dObj.getUTCDate()}日`;

          /* 时间 + 它的来源：用户自己设过 → 本条设定；没设过 → 我的默认 / 管理员默认。
             v6.0.5：一句话模式也提交 startTime（表单里就能改），所以两种模式同口径。 */
          const rawTime = val('startTime');
          const timeVal = rawTime || tInfo.time;
          const timeSrc = rawTime
            ? '本条设定'
            : (tInfo.mine ? '我的默认' : '管理员默认');

          const urgeOn = m === 'urge';
          const urgeText = !urgeOn ? '不催办'
            : (() => {
              const mc = Number(val('urgeMaxCount')) || 0;
              const gapMin = Number(val('urgeMinutes')) || 10;
              return mc > 0 ? `每 ${gapMin} 分钟催一次，最多 ${mc} 次` : `每 ${gapMin} 分钟催一次，直到完成`;
            })();

          const ruleText = !rep ? '只提醒一次'
            : `${Repeat.RULE_LABEL[rep] || '按规则'}重复`
              + (() => {
                const em = val('repeatEndMode') || 'never';
                if (em === 'date' && val('repeatEndDate')) return `，到 ${val('repeatEndDate')} 为止`;
                if (em === 'count' && Number(val('repeatEndCount')) > 0) return `，共 ${val('repeatEndCount')} 次`;
                return '，不设结束';
              })();

          const ps = modalParticipants();
          const who = ps.length ? ps.join('、') : '';
          /* 提醒方式的中文短语（放进句子时不要再套一层「方式」，
             否则会出现「以『到点提醒』方式提醒」这种同义反复） */
          const wayText = m === 'advance' ? `提前 ${advancePhrase()}提醒`
            : m === 'urge' ? '到点提醒并按时催促'
              : '到点提醒';
          /* 渠道：摘要里只写「首选（兜底）」，不搬 pushChannelSummary 那段长解释 ——
             一句话摘要的用途是让人扫一眼确认，不是替代设置页。 */
          const channel = (() => {
            const p = PUSH_LABEL[pushChannelOf(state.me)] || '企业微信';
            const f = PUSH_LABEL[pushFallbackOf(state.me)] || '';
            return f && f !== p ? `${p}（兜底 ${f}）` : p;
          })();

          /* 按需求给的范本组织：
             「本条待办将在<设定日期>，<提醒时间>推送，<是否催办>，<重复规则>，
                通过<提醒渠道><提醒方式>推送<参与人物>」
             v6.0.5：重要程度已下线，句末不再带它。 */
          const sentence = m === 'none'
            ? `本条待办设定在${dateText}，不会推送提醒；${ruleText}。`
            : `本条待办将在${dateText}，${timeVal}（${timeSrc}）推送，${urgeText}，${ruleText}，`
              + (who
                ? `通过${channel}${wayText}，推送给${who}。`
                : `通过${channel}${wayText}，但还没选参与人（不会真的发出）。`);
          box.textContent = sentence;
        };

        /* 「提前提醒」这个选项的文案要跟着提前量走：提前提醒 · 提前5分钟 */
        const syncAdvanceOption = () => {
          const sel = $mk('remindMode');
          if (!sel) return;
          const opt = Array.from(sel.options).find((o) => o.value === 'advance');
          if (!opt) return;
          const keep = sel.value;
          opt.textContent = `提前提醒 · 提前${advancePhrase()}`;
          sel.value = keep;                 // 改 option 文本不会丢选中，这里锁一下更稳
        };

        /* v4.28.9 需求 3：「提前」改成选择框，单位一变就重建选项（v4.28.10：都到 99）。
           ★ 仍然坚持 v4.28.8 的底线 —— 不静默改用户的选择：只在真的超上限时落到上限，
             并且**说出来**（一句 toast），而不是让它悄悄变成 5。
             quiet=true 用于打开弹窗时的那一次同步（那时只是把选项补全，不该报错）。 */
        const syncAdvanceCap = (quiet) => {
          const sel = $mk('advanceValue');
          if (!sel) return;
          const u = val('advanceUnit') || 'minute';
          /* v4.28.11 需求 5：上限还要看当前重复规则（每周按天只到 6） */
          const cap = advCapOf(u, val('repeat') || '');
          /* sel.value 在「旧值超出新上限」时会读成空串（选项里没有那一项）——
             空串要回落到初始值，否则 Number('')||5 会把用户的 20 天悄悄改成 5。 */
          const had = Number(sel.value) || Number(advValue0) || 5;
          const keep = Math.min(had, cap);
          sel.innerHTML = advOpts(u, keep, cap);
          sel.value = String(keep);
          if (!quiet && keep !== had) {
            const cn = u === 'minute' ? '分钟' : u === 'hour' ? '小时' : '天';
            toast(`「提前」最多 ${cap} ${cn}，已改成 ${cap}`, 'err');
          }
        };

        /* v4.28.11 需求 5：切换重复规则时，「天」能不能选、能选到几天都要跟着变。
           已经停在「天」上又切成「每天」的，就地折算成小时并说一句为什么 ——
           留一个 disabled 的选中项在界面上，用户会以为页面坏了。 */
        const syncAdvanceRepeat = (quiet) => {
          const rep = val('repeat') || '';
          const dayOpt = layer.querySelector('[data-mk="advanceUnit"] option[value="day"]');
          if (dayOpt) dayOpt.disabled = rep === 'daily';
          const unitSel = $mk('advanceUnit');
          if (rep === 'daily' && unitSel && unitSel.value === 'day') {
            const vSel = $mk('advanceValue');
            const had = Number(vSel && vSel.value) || 1;
            const conv = Math.min(23, Math.max(1, had * 24 - 1));
            unitSel.value = 'hour';
            if (vSel) { vSel.innerHTML = advOpts('hour', conv, 23); vSel.value = String(conv); }
            toast(`每天重复不能按天提前，已改成提前 ${conv} 小时`, 'err');
            syncAdvanceCap(true);
            return;
          }
          /* 非 quiet 时才提示「已改成 N 天」：打开弹窗那一次只是初始化，不该弹红字 */
          syncAdvanceCap(quiet);
        };

        const syncRemind = (quiet) => {
          const mode = val('remindMode') || 'system';
          const urgeBox = layer.querySelector('#urge-box');
          if (urgeBox) urgeBox.classList.toggle('hidden', mode !== 'urge');
          const advBox = layer.querySelector('#advance-box');
          if (advBox) advBox.classList.toggle('hidden', mode !== 'advance');
          syncAdvanceOption();
          syncAdvanceCap(quiet);
        };

        const syncMode = () => {
          const detail = layer.dataset.mode === 'detail';
          const det = layer.querySelector('#todo-detail');
          if (det) det.classList.toggle('hidden', !detail);
          const rule = layer.querySelector('#todo-rule-line');
          if (rule) rule.classList.toggle('hidden', detail);
          /* v4.28.8：一句话模式不显示「记录本提醒」——
             一句话待办只提交标题，详细设置一个都不生效；
             留一个能点、但点了也留不住的入口，只会让人以为带进来了。 */
          const rec = layer.querySelector('.todo-record-inline');
          if (rec) rec.classList.toggle('hidden', !detail);
          if (!detail) {
            const rw = layer.querySelector('#todo-record-wrap');
            if (rw) rw.classList.add('hidden');
          }
          const btn = layer.querySelector('[data-act="todo-mode-toggle"]');
          if (btn) btn.textContent = detail ? '切换一句话待办' : '切换详细待办';
        };

        /* v6.0.5：切回「一句话待办」= 只保留「待办事项 / 备注 / 开始日期 / 提醒时间」，
           其余（重复、结束重复、提醒类型、催促与提前量、参与人、记录本来源）全部清空。
           ★ 备注和日期时间现在是**保留项**，不再算「会丢东西」——
             旧版把它们一起清掉，所以那时要把备注非空也算进 touched。 */
        const toSimple = () => {
          const ps = modalParticipants();
          const touched = !!layer.dataset.repeat || !!val('repeatEndDate')
            || (val('repeatEndMode') || 'never') !== 'never'
            || (val('remindMode') || 'system') !== 'system'
            || (Number(layer.dataset.recordId) || 0) > 0
            || (ps.length > 1 || (ps.length === 1 && ps[0] !== myName));
          if (touched && !window.confirm('切换后只保留「待办事项、备注、开始日期、提醒时间」，重复、提醒类型、参与人会清空。继续吗？')) return;
          const rw = layer.querySelector('#todo-record-wrap');
          if (rw) { rw.classList.add('hidden'); rw.innerHTML = ''; }
          layer.dataset.recordId = '0';
          const cnt = $mk('repeatEndCount'); if (cnt) cnt.value = '10';
          const rep = $mk('repeat'); if (rep) rep.value = '';
          const rem = $mk('remindMode'); if (rem) rem.value = 'system';
          const remEnd = $mk('repeatEndMode'); if (remEnd) remEnd.value = 'never';
          layer.dataset.repeat = '';
          setModalParticipants(myName ? [myName] : []);
          layer.dataset.mode = 'simple';
          syncRepeatEnd(); syncRemind(); syncMode(); syncRuleLine();
        };

        /* v4.28.10 需求 4：待办草稿的自动保存。
           v4.28.15：新建与编辑都存（scheduleTodoDraft 自己按 todoMode 选键）。
           文本 / 下拉走 input + change，按钮型控件（参与人 / 重要程度 / 可见范围）
           走下面的 click 委托 —— 它们只改 class 与 dataset，不触发 input。 */
        const draftTouch = () => { scheduleTodoDraft(); };
        layer.addEventListener('change', (ev) => {
          const mk = ev.target && ev.target.dataset ? ev.target.dataset.mk : '';
          if (mk === 'repeat') {
            layer.dataset.repeat = ev.target.value || '';
            syncRepeatEnd();
            syncAdvanceRepeat();     // v4.28.11：每天 / 每周会改变「提前」的可选范围
          } else if (mk === 'repeatEndMode') {
            syncRepeatEnd();
            /* v4.28.8：选「按时间」就把系统日期面板直接弹出来（Chromium 系支持 showPicker）；
               不支持的环境只是少一次点击，日期框本身仍然在。 */
            if (ev.target.value === 'date') {
              const di = $mk('repeatEndDate');
              if (di && typeof di.showPicker === 'function') {
                try { di.showPicker(); } catch { /* 需要用户手势，忽略 */ }
              }
            } else if (ev.target.value === 'count') {
              const ci = $mk('repeatEndCount');
              if (ci) { try { ci.focus(); ci.select(); } catch { /* 忽略 */ } }
            }
          } else if (mk === 'remindMode') {
            syncRemind();
          } else if (mk === 'advanceUnit') {
            /* v4.28.9：换单位要重建「提前」的选项（v4.28.10 起分钟 / 小时 / 天都是 1–99） */
            syncAdvanceCap();
            syncAdvanceOption();
          } else if (mk === 'advanceValue') {
            syncAdvanceOption();
          }
          syncRuleLine();
          draftTouch();
        });
        layer.addEventListener('input', (ev) => {
          const mk = ev.target && ev.target.dataset ? ev.target.dataset.mk : '';
          if (mk === 'advanceValue') syncAdvanceOption();
          syncRuleLine();
          draftTouch();
        });
        layer.addEventListener('click', (ev) => {
          const tgt = ev.target;
          if (!tgt || !tgt.closest) return;
          const toggle = tgt.closest('[data-act="todo-mode-toggle"]');
          if (toggle) {
            if (layer.dataset.mode === 'detail') { toSimple(); return; }
            layer.dataset.mode = 'detail';
            /* v4.28.8：切到详细时把两个「几乎总要用」的值补上：
               开始日期 = 今天；提醒时间 = 用户默认（没设过就管理员默认）。
               留空只会让人以为「不填就不提醒」。 */
            const dEl = $mk('date'); if (dEl && !dEl.value) dEl.value = todayKey();
            const tEl = $mk('startTime'); if (tEl && !tEl.value) tEl.value = tInfo.time;
            syncMode(); syncRepeatEnd(); syncRuleLine();
            return;
          }
          /* 参与人由全局委托改 dataset，这里延后一拍同步摘要 */
          if (tgt.closest('[data-act="part-toggle"]')) {
            setTimeout(syncRuleLine, 0);
            setTimeout(draftTouch, 0);
            return;
          }
          /* 可见范围 / 指定可见成员同样是按钮点击，也要记进草稿 */
          if (tgt.closest('[data-act="vis-pick"]') || tgt.closest('[data-act="vis-member"]')) {
            setTimeout(draftTouch, 0);
            return;
          }
          const chip = tgt.closest('[data-act="todo-record-apply"]');
          if (chip) { applyTodoRecord(layer, chip.dataset.id); setTimeout(syncRuleLine, 0); }
        });

        /* v4.28.6：「＋ 记录本提醒」—— 把记录本里「已勾提醒且未归档」的记录带进来。 */
        const recBtn = layer.querySelector('[data-act="todo-record-pick"]');
        if (recBtn) recBtn.addEventListener('click', () => toggleTodoRecordPicker(layer));

        syncRepeatEnd();
        syncRemind(true);
        syncAdvanceRepeat(true);   // v4.28.11：按当前重复规则决定「天」能不能选（初始化不弹提示）
        syncMode();
        syncRuleLine();
        /* v4.28.2：进弹窗先按当前可见范围把参与人算一遍 ——
           编辑一条「指定可见成员」的待办时，没被勾的人本来就该是灰的。 */
        syncPartChips(layer);
        /* v4.28.10：打开时若内容来自草稿，直接把「草稿已保存」点亮 ——
           否则用户看不出眼前这些字是上次写了一半自动存下来的。 */
        if (t._draftRestored) markDraftSaved('todo');
        /* v4.28.15 需求 3：记下「打开时是什么样」——
           编辑态关闭时与它一致就说明用户没改，不必留一份看不出差别的草稿。
           ★ 必须放在 syncMode / syncRemind 之后：它们会补默认值（日期、时间），
             早记一步会把「补默认值」也算成用户改动。 */
        layer.dataset.draftBase = draftSigOf(todoDraftPayload());
        if (t._draftRestored) layer.dataset.draftRestored = '1';
        const first = layer.querySelector('[data-mk="title"]');
        if (first) setTimeout(() => first.focus(), 60);
      },
    });
  }

  function modalParticipants() {
    try { return JSON.parse($('#modal-layer').dataset.participants || '[]'); } catch { return []; }
  }
  function setModalParticipants(list) {
    $('#modal-layer').dataset.participants = JSON.stringify(list);
    $$('#modal-layer [data-act="part-toggle"]').forEach((b) => b.classList.toggle('on', list.includes(b.dataset.name)));
  }

  async function saveTodo(id) {
    const layer = $('#modal-layer');
    /* v5.0.9（第 4 项）：连点保护 —— 上一击还在飞就直接忽略这一次，
       否则卡顿时用户多点一下就会多出一条待办。 */
    if (isSubmitting('todo-save')) return;
    /* v4.28.7：简洁模式 = 一句话待办。
       v6.0.5：一句话待办现在也带「开始日期 / 提醒时间 / 备注」，提交口径与详细一致，
       只是不提交重复（默认一次性提醒）。quick 标记仍由下面单独发。 */
    const simple = layer.dataset.mode !== 'detail';
    const startTime = modalValue('startTime');
    /* v4.12.0：提醒类型是一个下拉，但要落成库里的两列（remind 布尔 + urge_minutes 数字）。
         system → remind=1, urge=0
         urge   → remind=1, urge=N
         advance→ remind=1, urge=0 + 提前量
         none   → remind=0, urge=0（催促字段一并清零，否则以后打开提醒会突然开始催） */
    const remindMode = simple ? 'system' : (modalValue('remindMode') || 'system');
    const remindOn = simple ? true : remindMode !== 'none';
    const urgeMinutes = (!simple && remindMode === 'urge') ? (Number(modalValue('urgeMinutes')) || 10) : 0;
    /* v4.28.7：提前量「值 + 单位」。只有「提前提醒」才写自己的值，其余档位一律 -1（跟随家庭设置），
       这样从「提前」切回「到点」时，不会把上一次的 5 分钟偷偷留在库里。 */
    let advValue = -1;
    let advUnit = 'day';
    if (!simple && remindMode === 'advance') {
      const unit = modalValue('advanceUnit') || 'minute';
      /* v4.28.11 需求 5：分钟 1-59 / 小时 1-23 / 天 1-29（与 reminders.ADVANCE_UNIT_MAX 同源）；
         每周重复按天只到 6。★ 这里曾经写死 1440/168/5，v4.28.10 放宽上限时漏改，
         结果是「界面能选 6 天、保存却报错」—— 上限只在服务端放一处，前端从它派生。 */
      const rep = layer.dataset.repeat || '';
      const cap = unit === 'minute' ? 59 : unit === 'hour' ? 23 : (rep === 'weekly' ? 6 : 29);
      const n = Math.round(Number(modalValue('advanceValue')) || 5);
      /* v4.28.8：超范围时说清楚，不再静默夹取 —— 静默改数的结果是
         「我明明填了 30」，存进去却是 5，而且没有任何提示。 */
      if (n > cap || n < 1 || (unit === 'day' && rep === 'daily')) {
        const cn = unit === 'minute' ? '分钟' : unit === 'hour' ? '小时' : '天';
        toast(unit === 'day' && rep === 'daily'
          ? '每天重复的事项不能按天提前，请改用小时'
          : `提前量请填 1–${cap} ${cn}`, 'err');
        return;
      }
      advValue = n;
      advUnit = unit;
    }
    /* v4.28.7：结束重复只在重复事项上有意义 */
    const repMode = simple ? 'never' : (modalValue('repeatEndMode') || 'never');
    const repEndDate = repMode === 'date' ? modalValue('repeatEndDate') : '';
    const repEndCount = repMode === 'count'
      ? Math.min(99, Math.max(1, Math.round(Number(modalValue('repeatEndCount')) || 10))) : 0;
    /* v6.0.5：一句话待办默认「不重复」—— 一句话速记多为一次性的事。 */
    const repeat = simple ? '' : (layer.dataset.repeat || '');
    // 不再提交 location：界面上已经没有这个字段，服务端保留旧值不动
    // （数据库里那列留着，是为了老数据不丢、回滚旧版本也安全）
    const body = {
      /* v4.28.8：「待办事项」是三行文本框，允许在中间按回车；
         但标题是一行文本，换行到了列表里会被 CSS 折叠成看不见的空隙。
         保存前把换行压成空格，所见即所得。 */
      title: modalValue('title').replace(/\s*\n+\s*/g, ' ').trim(),
      date: modalValue('date') || state.selected || todayKey(),
      /* v4.28.8：跨天「结束日期」已从表单删除。界面不给的字段就明确提交空串，
         否则老数据里那个看不见的结束日期会一直生效。 */
      endDate: '',
      startTime,
      /* v4.28.7：界面上已经没有「时长 / 结束时间」，明确提交空串把旧值清掉 ——
         不传的话服务端会保留原值，于是列表里会出现一个「看不见却还在」的结束时间。 */
      endTime: '',
      note: modalValue('note').trim(),
      participants: modalParticipants(),
      /* v6.0.5：重要程度已从表单下线 —— 一律落成「普通」，
         同时把老数据里的 high/low 清掉（用户要求「连标记一起清」）。 */
      priority: 'normal',
      repeat,
      quick: simple ? true : undefined,
      remind: remindOn,
      // 兼容列：只有「天」才同步，分钟/小时级一律 -1（真相在 value/unit）
      remindAdvanceDays: advUnit === 'day' ? advValue : -1,
      remindAdvanceValue: advValue,
      remindAdvanceUnit: advUnit,
      repeatEndMode: repMode,
      repeatEndDate: repEndDate,
      repeatEndCount: repEndCount,
      urgeMinutes,
      // v4.14.0 需求 5：只提交「最多催几次」。
      urgeMaxCount: simple ? 0 : Math.max(0, Math.round(Number(modalValue('urgeMaxCount')) || 0)),
      /* v4.28.2：可见范围 + 指定可见成员一起提交。
         visibility='family' 时 visibleTo 传空数组，服务端也会强制清空。
         v5.6.0：编辑别人创建的待办时不提交 —— 只有创建者能改可见范围。 */
      ...(id && layer.dataset.mine === '0' ? {} : visReading(layer)),
    };
    if (!body.title) { toast('请填写「待办事项」', 'err'); return; }
    if (body.repeat && !body.date) { toast('选择重复规则需要先设置开始日期', 'err'); return; }
    if (body.endDate && !body.date) { toast('设置结束日期需要先填写开始日期', 'err'); return; }
    if (body.endDate && body.endDate < body.date) { toast('结束日期不能早于开始日期', 'err'); return; }
    if (repMode === 'date' && !repEndDate) { toast('选择「按时间结束」时请填写结束日期', 'err'); return; }
    if (repMode === 'date' && repEndDate < body.date) { toast('结束重复的日期不能早于开始日期', 'err'); return; }
    /* v4.28.11 需求 3：只有真的从记录本带进来的才提交来源；没带就不传，
       否则 PATCH 会把老待办已有的「记录本」标记清掉。 */
    const recSrc = simple ? 0 : (Number(layer.dataset.recordId) || 0);
    if (recSrc) body.recordId = recSrc;
    try {
      if (id) await api('/api/todos/' + id, { method: 'PATCH', body, idem: 'todo-save' });
      else await api('/api/todos', { method: 'POST', body, idem: 'todo-save' });
      /* v4.28.10 需求 4：存成功就清掉草稿 —— 不然下次打开又带出这条已经存过的内容。
         v4.28.15：编辑态清的是这一条自己的键（fh-todo-draft-edit-<id>）。 */
      layer.dataset.todoCommitted = '1';     // 别再被 closeModal 写回来
      dropDraft(id ? editDraftKey('todo', id) : TODO_DRAFT_KEY);
      clearDraftHint('todo');
      closeModal();
      await refreshTodos();
      // 提醒对象是参与人：勾了提醒却没选参与人，等于不会发信，必须说清楚
      if (body.remind && !body.participants.length) {
        toast('已保存。但没选参与人，这条待办不会发出提醒', 'err');
      } else {
        toast(id ? '已保存' : '已添加到待办列表', 'ok');
      }
    } catch (err) { toast(err.message, 'err'); }
  }


  /**
   * 勾选 / 取消勾选完成。
   * ★ 「已完成 → 未完成」是回退操作，容易误点（尤其是手机上一滑就点到），
   *   先弹确认再变更；「未完成 → 已完成」不打扰。
   * @returns {Promise<boolean>} 是否真的发生了变更（被用户取消则返回 false）
   */
  async function toggleTodo(id) {
    const t = state.todos.find((x) => x.id === id);
    if (!t) return false;
    const before = t.done;
    const next = !before;
    if (before === true && next === false) {
      if (!window.confirm(`确定把「${t.title}」改回「待完成」吗？`)) return false;
    }
    t.done = next;                          // 乐观更新
    render();
    try {
      const out = await api('/api/todos/' + id, { method: 'PATCH', body: { done: t.done } });
      const real = state.todos.find((x) => x.id === id);
      if (real) real.done = out.todo.done;   // 以服务端返回为准
      if (state.tab !== 'calendar') render();
      return true;
    } catch (err) {
      t.done = before;                       // 回滚
      render();
      toast(err.message || '操作失败，已回滚', 'err');
      return false;
    }
  }

  /**
   * v4.21.0 需求 2：勾选「重复事项的某一天」。
   * 与 toggleTodo 分开的理由：这是「这一次做完了」，不是「这件事从此做完了」——
   * 服务端也走不同的接口（/complete），第二天读不到今天的标记，自动回到未完成。
   */
  async function toggleTodoDay(id, dateKey) {
    const t = state.todos.find((x) => x.id === id);
    if (!t) return false;
    const day = String(dateKey || t.rowOccDate || '').slice(0, 10) || todayKey();
    /* v4.28.0：doneToday 现在表示「今天这一行代表的落点是否已完成」，
       不再要求落点必须是今天 —— 提前提醒时落点在 N 天之后。 */
    const before = !!t.doneToday;
    const next = !before;
    const isRowDay = !!t.rowOccDate && day === t.rowOccDate;
    if (!isRowDay && day !== todayKey()) {
      // 日历日面板只允许勾「今天」；提前提醒的那一行允许勾它代表的那个落点
      toast('只能勾选今天的这一次', 'err');
      return false;
    }
    if (before) {
      if (!window.confirm(`确定把「${t.title}」今天的完成改回未完成吗？`)) return false;
    }
    t.doneToday = next;                       // 乐观更新
    render();
    try {
      const out = await api('/api/todos/' + id + '/complete', {
        method: 'POST', body: { date: day, done: next },
      });
      const real = state.todos.find((x) => x.id === id);
      if (real && out.todo) {
        real.doneToday = out.todo.doneToday;
        real.rowOccDate = out.todo.rowOccDate;
        real.nextRemindKey = out.todo.nextRemindKey;
        real.nextOccurrence = out.todo.nextOccurrence;
      }
      /* v6.6.0 需求 8：重复事项勾掉今天之后会离开主列表 —— 它没有消失，是回到
         「周期提醒」那份清单里了。这里顺手把那张卡展开，让「它去哪了」当场可见，
         否则用户只看到一条待办凭空少了一行。只在**勾上**时展开，取消勾选不动。 */
      if (real && real.doneToday && (real.repeat || real.repeatRule)) state.repeatOpen = true;
      render();
      return true;
    } catch (err) {
      t.doneToday = before;                   // 回滚
      render();
      toast(err.message || '操作失败，已回滚', 'err');
      return false;
    }
  }

  /* ═══ 图片处理 ═══════════════════════════════════════════ */

  function readAsDataUrl(file) {
    return new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(fr.result);
      fr.onerror = () => reject(new Error('读取图片失败'));
      fr.readAsDataURL(file);
    });
  }

  function loadImage(src) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('图片解析失败'));
      img.src = src;
    });
  }

  /** 上传上限：由服务端 /api/config 下发，前端提前拦一下并给出准确提示
   *  v4.12.0：字段名统一成 imageMaxMb / fileMaxMb（旧名 maxUploadMb / fileMaxMb 仍下发，
   *  这里保留回落是为了「浏览器缓存了旧 app.js、服务端已升级」这种短暂的版本错配。 */
  const maxImgMb = () => Number(state.config.imageMaxMb) || Number(state.config.maxUploadMb) || 10;
  const maxFileMb = () => Number(state.config.fileMaxMb) || 20;
  const dataUrlBytes = (dataUrl) => Math.ceil(String(dataUrl || '').length * 3 / 4);

  /** 尽力解码；浏览器解不开（HEIC 等）返回 null，由调用方给出可操作提示 */
  async function decodeImage(src) {
    try {
      return await loadImage(src);
    } catch { /* 再试第二条路 */ }
    // 少数浏览器对某些格式 Image 解不了、但 createImageBitmap 可以
    if (typeof createImageBitmap === 'function') {
      try {
        const blob = await (await fetch(assetUrl(src))).blob();
        return await createImageBitmap(blob);
      } catch { /* 还是不行为止 */ }
    }
    return null;
  }

  /** v5.4.0（M2/P1-3）：把 /api/media/<id>.<ext> 换成 480px 缩略图地址（<id>.thumb.jpg?t=<ext>）。
      非站内 /api/media 路径、视频封面（.cover.jpg）与缩略图自身原样返回。
      缩略图不存在时（旧图 / 小图没生成）由服务端按 ?t= 回退到原图 —— 列表不会裂图；灯箱仍用 data-src 取原图。 */
  function thumbUrl(p) {
    const src = String(p == null ? '' : p);
    if (!/^\/api\/media\/[A-Za-z0-9._-]+$/.test(src)) return assetUrl(src);
    if (/\.(cover|thumb)\.jpg$/.test(src)) return assetUrl(src);
    const filename = src.slice('/api/media/'.length);
    const m = /^(.*)\.([A-Za-z0-9]+)$/.exec(filename);
    if (!m) return assetUrl(src);
    return API_BASE + '/api/media/' + m[1] + '.thumb.jpg?t=' + encodeURIComponent(m[2].toLowerCase());
  }

  /** v5.4.0（M2/P1-3）：为已压好的原图 dataURL 生成 480px JPEG 缩略图（失败 / 小图返回空串）。
      小图（dataURL ≤ 120KB）不值得再生成一份 —— 服务端回退会直接给原图。 */
  async function makeThumbDataUrl(dataUrl) {
    try {
      if (dataUrlBytes(dataUrl) <= 120 * 1024) return '';
      const img = await decodeImage(dataUrl);
      if (!img) return '';
      const w = img.width || img.naturalWidth || 0;
      const h = img.height || img.naturalHeight || 0;
      if (Math.max(w, h) <= 480) return '';
      return encodeJpeg(img, 480, 0.78);
    } catch { return ''; }
  }

  function encodeJpeg(img, edge, quality) {
    const w0 = img.width || img.naturalWidth || 1;
    const h0 = img.height || img.naturalHeight || 1;
    const scale = Math.min(1, edge / Math.max(w0, h0));
    const w = Math.max(1, Math.round(w0 * scale));
    const h = Math.max(1, Math.round(h0 * scale));
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    canvas.getContext('2d').drawImage(img, 0, 0, w, h);
    return canvas.toDataURL('image/jpeg', quality);
  }

  /**
   * 把用户选的图片变成可上传的 dataURL。
   *
   * ★ v1.5.0 修的「动态图片上传失败」，客户端这一半：
   *   旧版在「浏览器解不开这张图」时【静默地把原文件原样发上去】，
   *   而服务端只认四种 MIME —— 用户看到的就是一句没头没尾的
   *   「只支持 JPG / PNG / WEBP / GIF 图片」，既不知道是哪张、也不知道为什么。
   *   现在：能转码就转码（必要时多压几轮），转不了就【指名道姓说清楚】并跳过这一张，
   *   其余照片照常上传，不再「一张坏图毁掉整批」。
   *
   * @throws {Error} 带用户看得懂的说明，message 可直接 toast
   */
  async function prepareImageData(file) {
    const name = file.name || '这张图片';
    const raw = await readAsDataUrl(file);

    // GIF 保留动画不转码；但也正因为不转码，超限的 GIF 只能如实告知
    if (String(file.type || '').toLowerCase() === 'image/gif') {
      if (dataUrlBytes(raw) > maxImgMb() * 1024 * 1024) {
        throw new Error(`「${name}」有 ${fmtBytes(dataUrlBytes(raw))}，超过 ${maxImgMb()}MB；GIF 无法自动压缩，请先裁剪或压缩后再上传`);
      }
      return raw;
    }

    const img = await decodeImage(raw);
    if (!img) {
      throw new Error(`「${name}」的格式浏览器无法识别，没能上传。若是 iPhone 的 HEIC 照片，请先在相册里导出为 JPG（或截图后上传）`);
    }

    // 逐级加压：正常照片第一轮就够了，超大图才会用到后面几轮
    const tries = [{ edge: 1600, q: 0.82 }, { edge: 1280, q: 0.70 }, { edge: 1024, q: 0.60 }];
    let smallest = '';
    for (const t of tries) {
      let out = '';
      try { out = encodeJpeg(img, t.edge, t.q); } catch { continue; }
      if (!smallest || out.length < smallest.length) smallest = out;
      if (dataUrlBytes(out) <= maxImgMb() * 1024 * 1024) return out;
    }
    if (!smallest) throw new Error(`「${name}」处理失败，请换一张图片再试`);
    throw new Error(`「${name}」压缩后仍有 ${fmtBytes(dataUrlBytes(smallest))}，超过 ${maxImgMb()}MB 上限，请先裁剪或换一张`);
  }

  /** 选中的图片先本地判定「是不是图片」，避免把 PDF 当图片去转码 */
  const looksLikeImage = (file) =>
    /^image\//.test(String(file.type || '')) ||
    /\.(jpe?g|png|gif|webp|bmp|avif|heic|heif|tiff?|ico)$/i.test(String(file.name || ''));

  /** 上传去重的意图键：同名 + 同大小 + 同修改时间 = 同一个文件，算同一次上传意图。
      刻意**不**用内容哈希：几十 MB 的视频在手机上算哈希本身就要好几秒。 */
  function uploadScope(kind, file) {
    if (!file) return '';
    return `upload-${kind}-${file.name}-${file.size}-${file.lastModified || 0}`;
  }

  async function uploadImage(file, onProgress) {
    const dataUrl = await prepareImageData(file);
    /* v5.4.0（M2/P1-3）：顺带一张 480px 缩略图（失败/小图为空），服务端落成 <id>.thumb.jpg */
    const thumbDataUrl = await makeThumbDataUrl(dataUrl);
    const body = { name: file.name, dataUrl };
    if (thumbDataUrl) body.thumbDataUrl = thumbDataUrl;
    const out = await xhrUpload('/api/upload', body, onProgress, uploadScope('image', file));
    return out.path;
  }

  /**
   * 批量上传图片：逐个走，一个失败不影响其它。
   * @param {File[]} files
   * @param {(path:string)=>void} push 每成功一张就回调一次（交给调用方放进自己的列表）
   * @param {(p:number)=>void} [onProgress] 0-1 的**整批**进度
   * @returns {{ok:number, errors:string[]}} errors 是可直接展示的「文件名 + 原因」
   */
  async function uploadImages(files, push, onProgress) {
    const errors = [];
    let ok = 0;
    const total = files.length || 1;
    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      if (!looksLikeImage(f)) {
        errors.push(`「${f.name || '未命名文件'}」不是图片，已跳过`);
        if (onProgress) onProgress((i + 1) / total);
        continue;
      }
      try {
        // 整批进度 =（已完成的张数 + 当前这张的进度）/ 总张数
        push(await uploadImage(f, onProgress ? (p) => onProgress((i + p) / total) : null));
        ok++;
      } catch (err) {
        errors.push(err && err.message ? err.message : `「${f.name}」上传失败`);
      }
      if (onProgress) onProgress((i + 1) / total);
    }
    return { ok, errors };
  }

  /** 附件：不压缩、不改内容，原样上传（服务端只做类型与体积校验） */
  async function uploadAttachment(file, onProgress) {
    const dataUrl = await readAsDataUrl(file);
    const size = dataUrlBytes(dataUrl);
    if (size > maxFileMb() * 1024 * 1024) {
      throw new Error(`「${file.name}」有 ${fmtBytes(size)}，超过附件上限 ${maxFileMb()}MB`);
    }
    /* v4.13.0（问题 3）：视频附件也在**上传之前**于本地抽一帧当封面，
       和附件一起提交（服务端落成一张图片，随附件对象一起存进 records.attachments）。
       v5.2.1：抽帧前先浏览器端转成 avc（若可行），让 iOS / 安卓 WebView 也能解出画面；
       附件本身仍原样上传（附件只是下载件，不需要改容器），封面只借转码结果的 avc 流。 */
    let cover = '';
    if (looksLikeVideo(file)) {
      try {
        const prepared = await transcodeVideo(file);
        cover = await captureVideoCover(prepared ? prepared.blob : file);
      } catch { cover = ''; }
    }
    const body = { name: file.name, dataUrl };
    if (cover) body.cover = cover;
    return xhrUpload('/api/upload-file', body, onProgress, uploadScope('file', file));
  }

  /* ═══ 数据读取 ═══════════════════════════════════════════ */

  /** 增量结果合并进本地列表（技术债 G-4）。
      · 变更行按 id 覆盖；
      · ids 是服务端「现在还存在」的全集 → 本地有、ids 没有的，就是别人删掉的，直接丢；
      · doneToday 是服务端今天的完成集合 → 每行都按它校正（勾选不改 todos.updated_at）。 */
  /**
   * v4.21.0 需求 2 / v4.28.0 修正：增量合并且校正「今天这一行」的完成态。
   * · doneMarks 是服务端回的 (todoId, occDate) 二元组 —— 完成标记按落点日存，
   *   提前提醒时落点在将来，不能再用「今天的 id 集合」判断；
   * · 老服务端只回 doneToday（今天的 id 集合）时按旧口径兜底（落点就是今天）。
   */
  function mergeTodos(local, changed, ids, doneMarks, doneToday) {
    const byId = new Map();
    for (const t of (local || [])) byId.set(Number(t.id), t);
    for (const t of (changed || [])) byId.set(Number(t.id), t);
    const keep = new Set((ids || []).map(Number));
    const marks = new Map();
    for (const pair of (doneMarks || [])) {
      if (!Array.isArray(pair)) continue;
      const id = Number(pair[0]);
      if (!marks.has(id)) marks.set(id, new Set());
      marks.get(id).add(String(pair[1]));
    }
    const done = new Set((doneToday || []).map(Number));
    const out = [];
    byId.forEach((t, id) => {
      if (!keep.has(id)) return;
      const set = marks.get(id);
      const doneTodayNow = set && t.rowOccDate ? set.has(String(t.rowOccDate)) : done.has(id);
      out.push(Object.assign({}, t, { doneToday: !!doneTodayNow }));
    });
    return out;
  }

  async function refreshTodos(opts) {
    const o = opts || {};
    /* ★ v4.21.0（技术债 G-4）：自动轮询走增量（?since=游标），其余路径一律全量。
       保守起见每 5 次增量插一次全量 —— 万一哪次合并出了偏差，两分钟内自己纠正回来，
       不会出现「一直少一条」。任何异常（没有游标、服务端没回 ids、reset 标记）
       都退回全量，绝不让界面停在半份数据上。 */
    let since = '';
    if (o.incremental && !o.full && state.todoCursor) {
      state.todoIncCount = (state.todoIncCount || 0) + 1;
      if (state.todoIncCount % 5 !== 0) since = state.todoCursor;
    }
    const out = await api('/api/todos' + (since ? `?since=${encodeURIComponent(since)}` : ''));
    if (since && Array.isArray(out.ids) && !out.reset) {
      state.todos = mergeTodos(state.todos, out.todos, out.ids, out.doneMarks, out.doneToday);
    } else {
      state.todos = out.todos;
      /* 全量回来重置计数：下一次增量从「完整的一份」开始往后跟 */
      state.todoIncCount = 0;
      if (since) { await refreshTodos({ full: true }); return; }
    }
    state.todoCursor = out.now || '';
    /* v4.20.0（审查 W-9）：total 是**服务端真实条数**，不受 2000 上限影响。
       老服务端（或异常响应）没有这两个字段时按「没截断」处理，行为与升级前一致。 */
    state.todoTotal = Number(out.total) || (out.todos || []).length;
    state.todoTruncated = !!out.truncated;
    if (!since) state.todoHasMore = !!out.hasMore;
    render();
  }
  async function refreshPosts(opts) {
    const o = opts || {};
    /* v5.4.0（M2/P1-4）：轮询走 since 增量 —— 无变化时服务端只回 { upToDate: true }（<1KB），
       不重绘、不打断输入；有变化再取当前第一页。搜索状态下不走增量。 */
    if (o.incremental && state.postsUpdatedAt && !state.postQuery.trim()) {
      try {
        const out = await api('/api/posts?since=' + encodeURIComponent(state.postsUpdatedAt));
        if (out && out.upToDate) return;
        state.posts = (out && out.posts) || [];
        if (out) {
          state.postHasMore = !!out.hasMore;
          state.postNextBefore = out.nextBefore || null;
          if (out.now) state.postsUpdatedAt = out.now;
        }
        render();
        return;
      } catch { /* 增量失败回退全量 */ }
    }
    const out = await api('/api/posts');
    state.posts = out.posts || [];
    state.postHasMore = !!out.hasMore;
    state.postNextBefore = out.nextBefore || null;
    if (out.now) state.postsUpdatedAt = out.now;
    render();
  }

  /* v5.4.0（M2/P1-4）：动态分页 / 服务端搜索 / 记录本与待办的「加载更多」 */
  let postsMoreBusy = false;
  let recordsMoreBusy = false;
  let todosMoreBusy = false;
  let postSearchTimer = null;

  /** 动态列表（或搜索结果）底部的「加载更多」按钮 */
  function postsMoreHtml(q) {
    const has = q ? !!state.postSearchHasMore : !!state.postHasMore;
    return has ? '<div class="more-row"><button type="button" class="btn-soft btn-more" data-act="posts-more">加载更多动态</button></div>' : '';
  }
  function recordsMoreHtml() {
    return state.recHasMore ? '<div class="more-row"><button type="button" class="btn-soft btn-more" data-act="records-more">加载更多记录</button></div>' : '';
  }

  /** 输入防抖后调服务端搜索（/api/posts?q= 支持分页，能搜到未加载的旧动态） */
  function postSearchDebounced() {
    if (postSearchTimer) clearTimeout(postSearchTimer);
    postSearchTimer = setTimeout(() => { postSearchTimer = null; searchPostsNow(); }, 260);
  }
  async function searchPostsNow() {
    const q = state.postQuery.trim();
    if (!q) {
      state.postSearchList = null;
      state.postSearchHasMore = false;
      state.postSearchNextBefore = null;
      render();
      return;
    }
    try {
      const out = await api('/api/posts?limit=100&q=' + encodeURIComponent(q));
      state.postSearchList = out.posts || [];
      state.postSearchHasMore = !!out.hasMore;
      state.postSearchNextBefore = out.nextBefore || null;
      render();
    } catch { /* 服务端搜索失败：退回本地过滤当前已加载的动态 */ }
  }

  /** 加载更多动态（append=false 时重取第一页）。搜索状态下追加到 postSearchList。 */
  async function loadMorePosts(append) {
    if (postsMoreBusy) return;
    const q = state.postQuery.trim();
    const wantAppend = append !== false;
    let before = 0;
    if (wantAppend) {
      before = Number(q ? state.postSearchNextBefore : state.postNextBefore) || 0;
      if (!before) return;
    }
    postsMoreBusy = true;
    try {
      let url = '/api/posts?limit=100' + (q ? '&q=' + encodeURIComponent(q) : '');
      if (before) url += '&before=' + before;
      const out = await api(url);
      if (q) {
        const prev = wantAppend && Array.isArray(state.postSearchList) ? state.postSearchList : [];
        const seen = new Set(prev.map((p) => Number(p.id)));
        state.postSearchList = prev.concat((out.posts || []).filter((p) => !seen.has(Number(p.id))));
        state.postSearchHasMore = !!out.hasMore;
        state.postSearchNextBefore = out.nextBefore || null;
      } else {
        const prev = wantAppend ? state.posts : [];
        const seen = new Set(prev.map((p) => Number(p.id)));
        state.posts = prev.concat((out.posts || []).filter((p) => !seen.has(Number(p.id))));
        state.postHasMore = !!out.hasMore;
        state.postNextBefore = out.nextBefore || null;
        if (out.now && !state.postsUpdatedAt) state.postsUpdatedAt = out.now;
      }
      render();
    } catch (err) { toast(err.message || '加载更多失败', 'err'); }
    finally { postsMoreBusy = false; }
  }

  async function loadMoreRecords() {
    if (recordsMoreBusy || !state.recHasMore) return;
    recordsMoreBusy = true;
    try {
      const qs = new URLSearchParams({
        archived: state.recShowArchived ? '1' : '0',
        limit: '1000',
        offset: String(state.records.length),
      });
      const out = await api('/api/records?' + qs.toString());
      const seen = new Set(state.records.map((r) => Number(r.id)));
      state.records = state.records.concat((out.records || []).filter((r) => !seen.has(Number(r.id))));
      state.recHasMore = !!out.hasMore;
      render();
    } catch (err) { toast(err.message || '加载更多失败', 'err'); }
    finally { recordsMoreBusy = false; }
  }

  async function loadMoreTodos() {
    if (todosMoreBusy || !state.todoHasMore) return;
    todosMoreBusy = true;
    try {
      const out = await api('/api/todos?limit=2000&offset=' + state.todos.length);
      const seen = new Set(state.todos.map((t) => Number(t.id)));
      state.todos = state.todos.concat((out.todos || []).filter((t) => !seen.has(Number(t.id))));
      state.todoHasMore = !!out.hasMore;
      state.todoTotal = Number(out.total) || state.todoTotal;
      state.todoTruncated = !!state.todoHasMore;
      render();
    } catch (err) { toast(err.message || '加载更多失败', 'err'); }
    finally { todosMoreBusy = false; }
  }
  function recordsLocked() {
    // 解锁凭证只在本次打开的页面会话内有效；关闭页面再打开需重新输入密码
    return !!(state.me && state.me.record_lock_enabled && !recordsKey());
  }

  async function refreshRecords() {
    try {
      // v1.9.0：归档视图由前端显式指定，行为才可预期 ——
      // 不传参数时服务端在「搜索」场景会连归档一起搜（照顾老客户端），
      // 界面上的两个页签则各自只要自己那一半。
      const out = await api('/api/records?archived=' + (state.recShowArchived ? '1' : '0'));
      state.records = out.records;
      state.recHasMore = !!out.hasMore;
      state.recHidden = Array.isArray(out.hiddenCategories) ? out.hiddenCategories : [];
      // 当前选中的分类如果被删掉了，退回「全部」，否则列表会一直空着
      if (state.recCategory !== '全部' && state.recHidden.includes(state.recCategory)) state.recCategory = '全部';
    } catch (err) {
      if (err.data && err.data.code === 'RECORDS_LOCKED') { state.records = []; }
      else throw err;
    }
    render();
  }

  async function unlockRecords() {
    const input = document.querySelector('#lock-pass');
    const password = input ? input.value : '';
    if (!password) { toast('请输入密码', 'err'); return; }
    try {
      const out = await api('/api/me/records-unlock', { method: 'POST', body: { password } });
      try { sessionStorage.setItem('fh-records-key', out.key || ''); } catch { /* 忽略 */ }
      await refreshRecords();
      toast('记录本已解锁（本次打开期间有效）', 'ok');
    } catch (err) {
      if (input) { input.value = ''; input.focus(); }
      toast(err.message || '解锁失败', 'err');
    }
  }
  /* v5.1.1：各类数据的「上次拉到的时间」。「我的」页据此决定这一轮还要不要拉 ——
     成员、偏好这类几分钟都不变的数据没必要每 12 秒重拉一遍。 */
  const freshAt = Object.create(null);

  async function refreshMembers() {
    const out = await api('/api/members');
    state.members = out.members;
    refreshAvatarMap();
    freshAt.members = Date.now();
  }

  /* v2.0.0：个人通知偏好。所有人都能读 —— 非管理员只是不能改全局，
     但必须看得到「全局现在是什么状态」，否则他会以为自己打开的开关没生效。 */
  async function refreshPrefs() {
    const out = await api('/api/prefs');
    state.prefs = out.prefs || {};
    state.prefsGlobal = out.global || null;
    freshAt.prefs = Date.now();
  }

  /* v2.0.0：记账。bootstrap 一次拿回分类 / 预算 / 额度 / 统计 / 我的快捷短语，少发几个来回。 */
  async function refreshBills() {
    /* v4.12.0 需求 3：统计只保留「日期范围」一个口径 ——「日期」「月份」两个输入已移除。
       首次进页面默认范围 = 本月 1 号 ~ 今天，进「统计 → 筛选查看」就有内容。 */
    if (!state.billStatFrom && !state.billStatTo) {
      const n = new Date();
      const p = (x) => String(x).padStart(2, '0');
      state.billStatFrom = `${n.getFullYear()}-${p(n.getMonth() + 1)}-01`;
      state.billStatTo = todayKey();
    }
    const qs = new URLSearchParams();
    if (state.billStatFrom && state.billStatTo) { qs.set('from', state.billStatFrom); qs.set('to', state.billStatTo); }
    const out = await api('/api/bills/bootstrap' + (qs.toString() ? `?${qs}` : ''));
    state.billMeta = {
      categories: out.categories || { expense: [], income: [] },
      defaults: out.defaults || null,
      budgets: out.budgets || [],
      quota: out.quota || null,
      ocrConfigured: !!out.ocrConfigured,
      reports: out.reports || null,
      ledgers: out.ledgers || [],
    };
    /* v5.6.1：当前选中的公共账本不存在了（被删 / 自己被移出）→ 回到「我的」 */
    if (state.billScope !== 'mine' && !(out.ledgers || []).some((l) => String(l.id) === String(state.billScope))) {
      state.billScope = 'mine';
    }
    /* v5.6.2：按人筛选只在当前账本里有效 —— 回到「我的」或成员已不在账本里时重置为「全部」 */
    if (state.billScope === 'mine') {
      state.billPerson = 0;
    } else {
      const led = (out.ledgers || []).find((l) => String(l.id) === String(state.billScope));
      const ids = led && Array.isArray(led.memberIds) ? led.memberIds.map(Number) : [];
      if (Number(state.billPerson) > 0 && !ids.includes(Number(state.billPerson))) state.billPerson = 0;
    }
    state.billStats = out.stats || null;
    // v4.0.0 需求 2：我的快捷短语（服务端按人存）
    if (Array.isArray(out.quick) && out.quick.length) state.billQuick = out.quick;
    if (out.reports && out.reports.dailyTime) state.billDailyTime = out.reports.dailyTime;
    // v4.1.0：草稿箱每次同步都从 localStorage 重水合 —— 多开页签删了草稿，这边下次刷新就跟上
    loadBillDrafts();
  }

  async function refreshBillList() {
    const qs = new URLSearchParams();
    /* v6.0.2：明细就是「本月明细」—— 只拉本月 1 号到今天。
       limit 拉到 500（默认 200）：一天记十来笔的家庭，一个月就可能超过 200 条，
       抽屉里少几笔比多几个字节难解释得多。 */
    qs.set('from', todayKey().slice(0, 8) + '01');
    qs.set('to', todayKey());
    qs.set('limit', '500');
    /* v5.6.1：默认只拉自己的账；选中公共账本时按 ledgerId 拉该账本成员的账 */
    if (state.billScope && state.billScope !== 'mine') qs.set('ledgerId', String(state.billScope));
    else qs.set('scope', 'mine');
    if (state.billKind) qs.set('kind', state.billKind);
    if (state.billCategory && state.billCategory !== '全部') qs.set('category', state.billCategory);
    /* v5.6.2 需求 1：按人筛选（仅公共账本里有效；服务端会再校验该人是否在本口径可见） */
    if (Number(state.billPerson) > 0) qs.set('userId', String(Number(state.billPerson)));
    if (state.billQuery.trim()) qs.set('q', state.billQuery.trim());
    const out = await api('/api/bills?' + qs.toString());
    state.bills = out.bills || [];
    /* 消费总和 / 笔数来自服务端同一筛选条件下的 SUM/COUNT（不受 limit 截断影响） */
    state.billTotalCents = Number(out.totalCents) || 0;
    state.billTotalCount = Number(out.count != null ? out.count : state.bills.length) || 0;
    state.billListLoaded = true;
  }

  /* ═══ v4.0.0 需求 1：聊天内容只存浏览器本地缓存（仅保留当日），服务端不再落库 ═══
     POST /api/bills/chat、/api/bills、/api/bills/ocr 的响应里都会带回本轮产生的气泡
     （`chat` 数组）—— 前端把它们追加进缓存并渲染；跨天自动清空。 */

  const BILL_CHAT_LS = 'fh-bill-chat';

  function billChatDateKey() {
    const n = new Date();
    return `${n.getFullYear()}-${String(n.getMonth() + 1).padStart(2, '0')}-${String(n.getDate()).padStart(2, '0')}`;
  }

  /** 从 localStorage 读今天的聊天（存的日期不是今天就当作没有 —— 只保留当日） */
  function loadBillChatCache() {
    let msgs = [];
    try {
      const raw = localStorage.getItem(BILL_CHAT_LS);
      if (raw) {
        const v = JSON.parse(raw);
        if (v && v.date === billChatDateKey() && Array.isArray(v.msgs)) msgs = v.msgs;
      }
    } catch { /* 缓存坏了就当没有 */ }
    state.billChat = msgs.slice(-200);
  }

  function saveBillChatCache() {
    try {
      localStorage.setItem(BILL_CHAT_LS, JSON.stringify({
        date: billChatDateKey(),
        msgs: state.billChat.slice(-200),
      }));
    } catch { /* 存不了就算了（隐私模式等），聊天本来就是易失的 */ }
  }

  /** 把服务端响应里带回的气泡追加进本地缓存（空数组安全） */
  function appendBillChat(arr) {
    if (!Array.isArray(arr) || !arr.length) return;
    state.billChat = state.billChat.concat(arr.filter((c) => c && c.id)).slice(-200);
    saveBillChatCache();
  }

  /** v4.0.0 起不再请求服务端历史 —— 只按日期水合本地缓存（保留函数名兼容旧调用） */
  async function refreshBillChat() {
    loadBillChatCache();
  }

  /* ═══ v4.1.0 需求 1：识别草稿箱（localStorage 持久，跨天不清） ═══
     与聊天缓存不同：草稿的意义就是「现在没空、回头再记」，所以只设总量上限，
     不按日期清理；入账成功或手动删除才移除。 */

  const BILL_DRAFTS_LS = 'fh-bill-drafts';
  const BILL_DRAFTS_MAX = 50;

  function loadBillDrafts() {
    let arr = [];
    try {
      const raw = localStorage.getItem(BILL_DRAFTS_LS);
      if (raw) {
        const v = JSON.parse(raw);
        if (Array.isArray(v)) arr = v.filter((r) => r && typeof r === 'object' && r.id);
      }
    } catch { /* 缓存坏了就当没有 */ }
    state.billDrafts = arr.slice(-BILL_DRAFTS_MAX);
  }

  function saveBillDrafts() {
    try {
      localStorage.setItem(BILL_DRAFTS_LS, JSON.stringify(state.billDrafts.slice(-BILL_DRAFTS_MAX)));
    } catch { /* 存不了就算了（隐私模式等）：本次会话内草稿仍在内存里可用 */ }
  }

  /** 把若干条 OCR 结果追加进草稿箱（自动补 id，超上限丢最旧的）。 */
  function appendBillDrafts(rows) {
    const base = Date.now().toString(36);
    rows.forEach((r, i) => {
      state.billDrafts.push({
        id: 'd' + base + '-' + i,
        amount: String(r.amount || ''),
        category: String(r.category || '其他'),
        note: String(r.note || ''),
        platform: String(r.platform || ''),
        date: String(r.date || todayKey()),
        text: String(r.text || ''),
        savedAt: new Date().toISOString(),
      });
    });
    state.billDrafts = state.billDrafts.slice(-BILL_DRAFTS_MAX);
    saveBillDrafts();
  }

  function removeBillDraft(id) {
    state.billDrafts = state.billDrafts.filter((r) => r.id !== id);
    saveBillDrafts();
  }

  /* ── 同步（v5.1.1 · 需求 4：弱网下同步慢、而且太频繁）──────────────
     四个毛病，一起改：
       ① **太频繁**：轮询固定 12s；再加上 focus / visibilitychange / online / 切页签
          四个监听各发一轮 —— 手机切回页面时 focus 与 visibilitychange 会连着触发，
          同一秒内能把同一份数据拉三遍。
       ② **慢**：每个版块的几个接口是串行 await，弱网下一个来回 800ms，
          四个接口就叠成三四秒。它们本来互不依赖，没有理由排队。
       ③ **越点越慢**：界面没有「还要多久」的信号，用户只会反复点刷新，
          每点一次又多一轮请求。
       ④ **「我的」页最重**：每轮都要拉 6 个接口（成员/偏好/企微/系统状态/待办/红点），
          其中大半是「几分钟都不会变」的东西。
     做法：被动触发 3 秒节流 + 同一时刻只跑一轮；请求并行；轮询间隔按上一轮耗时自适应；
          「我的」页的慢数据按各自的新鲜度窗口拉。 */
  const SYNC_GAP = 3000;        // 被动触发（轮询/切页签/回到前台）的最小间隔
  let syncInFlight = null;      // 正在跑的那一轮
  let syncLastAt = 0;           // 上一轮**开始**的时间（不是结束）
  let syncLastTab = '';         // 上一轮同步的是哪一页（换页签就不节流）

  async function syncNow(opts) {
    const o = opts || {};
    if (!state.me) return;
    /* 同一时刻只跑一轮。被动触发直接搭车（省一次往返）；主动点刷新则等它跑完再来，
       否则两轮会同时改同一份 state，后写的那轮可能把刚拉到的结果覆盖成旧的。 */
    if (syncInFlight) {
      /* 只有「同一时刻的重复被动触发」才搭车（focus + visibilitychange 这种）。
         换页签与手动刷新必须等上一轮结束再**真的跑一轮** —— 搭车拿到的是上一页的数据，
         切过来会看到空屏或旧列表（记录本锁屏、账单列表都踩过）。 */
      if (!o.force && !o.tabSwitch) return syncInFlight;
      try { await syncInFlight; } catch { /* 上一轮的失败不挡这一轮 */ }
    }
    /* v5.1.1：换页签不节流 —— 拉的是另一批接口，不存在「重复发同一份请求」，
       而且用户刚点进来就该看到这一页的最新数据（否则会看到上一轮的旧列表）。
       节流只合并「同一页签、同一时刻」的重复触发（focus + visibilitychange）。 */
    const tabChanged = !!o.tabSwitch && o.tabSwitch !== syncLastTab;
    if (!o.force && !tabChanged && Date.now() - syncLastAt < SYNC_GAP) return;
    syncLastAt = Date.now();
    syncLastTab = state.tab;
    const t0 = Date.now();
    setSync('busy');
    const job = (async () => {
      try {
        if (state.tab === 'home') {
          /* 首页要看三家的数据：待办 / 动态 / 本月账目 + 选中日明细。
             四者互不依赖，并行发 —— 弱网下差距就是一个 RTT 变四个。 */
          await Promise.all([
            refreshTodos({ incremental: !!o.poll }), refreshPosts(),
            refreshHomeMonth(), refreshHomeDay(),
          ]);
          render();
        } else if (state.tab === 'calendar') await refreshTodos({ incremental: !!o.poll });
        else if (state.tab === 'moments') await refreshPosts({ incremental: !!o.poll });
        else if (state.tab === 'records') await refreshRecords();
        else if (state.tab === 'bills') {
          /* v5.1.1：四个接口互不依赖，并行发 —— 弱网下的差距就是一个 RTT 变四个 RTT */
          await Promise.all([
            refreshBills(), refreshBillList(), refreshBillChat(), refreshBillServerDrafts(),
          ]);
          render();
        } else if (state.tab === 'me') {
          /* v5.1.1：按新鲜度取，不再每轮把「几分钟都不会变」的一起拉一遍。
             成员 / 偏好 60s，管理员设置 60s，系统状态与企微 5 分钟。 */
          const jobs = [];
          const stale = (k, ms) => Date.now() - (freshAt[k] || 0) > ms;
          if (stale('members', 60000)) jobs.push(refreshMembers());
          if (stale('prefs', 60000)) jobs.push(refreshPrefs());
          if (state.me.is_admin && stale('settings', 60000)) jobs.push(refreshSettings());
          if (stale('sys', 300000)) jobs.push(refreshSystemStatus());
          if (state.me.is_admin && stale('wecom', 300000)) jobs.push(refreshWecom());
          if (state.me.is_admin && stale('backup', 15000)) jobs.push(refreshBackupInfo());
          if (jobs.length) await Promise.all(jobs);
          render();
        }
        else {
          await Promise.all([
            refreshMembers(), refreshPrefs(), refreshWecom(), refreshSystemStatus(),
            refreshTodos({ incremental: !!o.poll }),
          ]);
          render();
        }
        state.lastSyncAt = Date.now();
        setSync('idle');
        /* v1.9.0：顺手刷新红点状态；当前正在看的版块有新内容就直接标记已读
           （用户正盯着它看，亮着红点反而莫名其妙），只是别为此多发请求。
           v5.1.1：不再 await —— 红点是锦上添花，弱网下多等一个来回就是几百毫秒，
           用户等的是内容本身。 */
        refreshSeen().then(() => {
          if (unreadMap()[TAB_KIND[state.tab]]) return markTabSeen(state.tab);
          return null;
        }).catch(() => { /* 红点不重要，失败就算了 */ });
      } catch (err) {
        if (err.status === 401) { handleLogoutLocally(); return; }
        setSync('offline');
        if (!o.silent) toast(err.message || '同步失败', 'err');
      }
    })();
    syncInFlight = job;
    try { await job; } finally {
      if (syncInFlight === job) syncInFlight = null;
      adaptPollGap(Date.now() - t0);
      /* v5.1.1：轮询是 setTimeout 链，任一环「跳过」（busy / 弹窗 / 后台）都要有人接上，
         否则链就断了 —— 统一在这里兜：没有待跑的定时器、页面可见、已登录，就排下一轮。 */
      if (!pollTimer && state.me && document.visibilityState === 'visible') schedulePoll(pollGap);
    }
  }

  /* 轮询间隔自适应：本次同步超过 8 秒（弱网 / 服务端慢）就拉长一档，
     顺畅时再慢慢收回来。上下限 12s ~ 60s —— 家庭场景没必要更快，
     但也不能慢到「家人发的待办五分钟才出现」。 */
  function adaptPollGap(ms) {
    if (ms > 8000) pollGap = Math.min(POLL_MAX, Math.round(pollGap * 1.7));
    else if (ms < 1200) pollGap = Math.max(POLL_MIN, Math.round(pollGap * 0.85));
  }

  let pollTimer = null;
  let pollGap = 15000;          // 当前轮询间隔（由 adaptPollGap 自适应调整）
  const POLL_MIN = 12000;
  const POLL_MAX = 60000;

  /* v5.1.1：原来用 setInterval(12000)，间隔写死、页面隐藏也不停表。
     改成 setTimeout 链：每轮结束再排下一轮，间隔取当前自适应值 ——
     弱网下自然变慢，就不会出现「上一轮还没回来，下一轮又发出去」的叠加。 */
  function stopPolling() {
    if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
  }

  function schedulePoll(delay) {
    stopPolling();
    pollTimer = setTimeout(() => {
      pollTimer = null;
      /* 页面不可见 / 有弹窗开着：这一轮不拉数据，但过几秒再看一眼 ——
         否则关掉弹窗后要等满一个周期才恢复同步。 */
      if (document.visibilityState !== 'visible' || $('#modal-layer')) {
        schedulePoll(5000);
        return;
      }
      /* ★ v4.3.2 需求 3：上一轮还在跑就跳过，别叠加（主动刷新不受此限）。
         v5.1.1：这里**不重排** —— 由正在跑的那一轮在 finally 里接上链；
         两边都排会排出两条并行的轮询链，越跑越密。 */
      if (state.sync === 'busy') return;
      /* syncNow 自己会兜住错误（401 会走登出），链在它的 finally 里续上 */
      Promise.resolve(syncNow({ silent: true, poll: true })).catch(() => { /* 已由 syncNow 处理 */ });
    }, delay);
  }

  function startPolling() {
    schedulePoll(pollGap);
  }

  /* ═══ 登录 / 注册 / 启动 ═════════════════════════════════ */

  function showScreen(which) {
    $('#boot-screen').classList.toggle('hidden', which !== 'boot');
    $('#auth-screen').classList.toggle('hidden', which !== 'auth');
    $('#app-screen').classList.toggle('hidden', which !== 'app');
  }

  function authError(msg) {
    const el = $('#auth-error');
    if (!msg) { el.classList.add('hidden'); el.textContent = ''; return; }
    el.textContent = msg;
    el.classList.remove('hidden');
  }

  /**
   * 站点名称的唯一入口：清洗 → 兜底 → 落到 APP_NAME。
   * 服务端下发的名字是**唯一数据源**（v1.8.0 起管理员可自定义），但要：
   *   ① 用出厂默认值兜底（值为空、接口失败、连的是老服务端都可能拿到空）；
   *   ② 本地再做一次和服务端同规则的清洗 —— 名字最终会进 `document.title` 和邮件标题，
   *      多一道防线不吃亏（控制字符会把标题撑成多行）。
   * v1.6.0 那版是反过来的（前端写死、不信任服务端），现在按需求改回「信任服务端」，
   * 但保留兜底，所以两种服务端都能正确显示。
   */
  function setAppName(raw) {
    const s = String(raw == null ? '' : raw)
      .replace(/[\u0000-\u001f\u007f]/g, '')
      .trim()
      .slice(0, 20);
    APP_NAME = s || DEFAULT_APP_NAME;
    return APP_NAME;
  }

  /** 把当前名称刷到所有静态位置（标题栏、启动页、登录页、浏览器标签） */
  function refreshAppName() {
    document.title = APP_NAME;
    const boot = $('#boot-name');
    if (boot) boot.textContent = APP_NAME;
    const top = $('#topbar-title');
    if (top) top.textContent = APP_NAME;
    // v4.11.0：桌面端侧栏的品牌区也要跟着改
    const rail = $('#rail-name');
    if (rail) rail.textContent = APP_NAME;
    const auth = $('#auth-title');
    if (auth) auth.textContent = APP_NAME;
  }

  function applyConfig(cfg) {
    // ★ 合并而非整体替换：state.config 带着 maxUploadMb / maxFileMb 的兜底默认值，
    //   而旧版服务端的 /api/config 没有这两个字段；整体替换会让上传上限变 undefined，
    //   前端「这张图太大了」的本地拦截就全失效了。v1.5.0
    state.config = Object.assign({}, state.config, cfg || {});
    // ★ v1.8.0：站点名称以服务端为准。
    //   先读新字段 siteName；读不到再退回旧字段 familyName（v1.6.0 及更早只下发它）；
    //   两者都没有就保持默认值。setAppName 内部已做兜底，不会把标题刷成空。
    setAppName((state.config.siteName || state.config.familyName || ''));
    refreshAppName();
    $('#register-hint').textContent = state.config.hasUsers
      ? '注册后即可看到全家的共享内容。'
      : '你是第一位注册的家庭成员，将自动成为管理员。';
    if (!state.config.allowRegister && state.config.hasUsers) {
      $('#auth-tabs').querySelector('[data-auth-tab="register"]').classList.add('hidden');
    }
    /* v5.4.0（M2/P1-7）：登录页「X 天内免登录」按服务端 sessionTtlHours 渲染（原来写死 1 天） */
    const ttlHint = document.getElementById('login-ttl-hint');
    if (ttlHint) {
      const hrs = Number(cfg && cfg.sessionTtlHours) || 24;
      const label = hrs >= 24 && hrs % 24 === 0 ? `${hrs / 24} 天内` : `${hrs} 小时内`;
      ttlHint.innerHTML = `登录后 <b>${label}</b>再次打开本页面无需重新登录。`;
    }
  }

  async function enterApp(user) {
    state.me = user;
    /* v4.11.0：主题跟着人走 —— 先按服务端值校正一次。
       HTML 里那段内联脚本已经按本地缓存画过一帧，所以这里正常是「值没变、不闪」。 */
    applyTheme(user && user.theme);
    refreshAvatarMap();
    showScreen('app');
    refreshAppName();
    /* v6.0.2：进应用先压一条历史记录 —— 有了这一条，边缘划动 / 返回键的第一次后退
       才是「应用内退一层」而不是「离开网页」（原因见 back-stack 那段注释）。 */
    if (!navDepth) pushNavState();
    try {
      /* v5.4.0（M2/P1-3）：首屏聚合 —— 进应用只发 /api/bootstrap 一个请求
         （原来并发发 ~10 个：members / todos / posts / records / prefs / bills / homeMonth /
         homeDay / settings / wecom / system-status）。切到其它页时仍由 syncNow 的按页分支补齐。 */
      const boot = await api('/api/bootstrap');
      if (boot.me) state.me = boot.me;
      if (boot.publicSettings) {
        state.config = Object.assign({}, state.config, boot.publicSettings);
        setAppName(state.config.siteName || state.config.familyName || '');
        refreshAppName();
      }
      applyTheme(state.me && state.me.theme);
      const bt = boot.todos || null;
      if (bt) {
        state.todos = bt.todos || [];
        state.todoCursor = bt.now || '';
        state.todoTotal = Number(bt.total) || state.todos.length;
        state.todoTruncated = !!bt.truncated;
        state.todoIncCount = 0;
      }
      state.posts = boot.posts || [];
      if (boot.recordsLocked) {
        state.records = [];
      } else {
        state.records = boot.records || [];
        state.recHidden = Array.isArray(boot.hiddenCategories) ? boot.hiddenCategories : [];
        if (state.recCategory !== '全部' && state.recHidden.includes(state.recCategory)) state.recCategory = '全部';
      }
      state.members = boot.members || [];
      refreshAvatarMap();
      if (boot.prefs) {
        state.prefs = boot.prefs.prefs || {};
        state.prefsGlobal = boot.prefs.global || null;
      }
      freshAt.members = Date.now();
      freshAt.prefs = Date.now();
      if (boot.bills) {
        const out = boot.bills;
        state.billMeta = {
          categories: out.categories || { expense: [], income: [] },
          defaults: out.defaults || null,
          budgets: out.budgets || [],
          quota: out.quota || null,
          ocrConfigured: !!out.ocrConfigured,
          reports: out.reports || null,
          ledgers: out.ledgers || [],
        };
        state.billStats = out.stats || null;
        if (Array.isArray(out.quick) && out.quick.length) state.billQuick = out.quick;
        if (out.reports && out.reports.dailyTime) state.billDailyTime = out.reports.dailyTime;
        loadBillDrafts();
      }
      if (boot.homeMonth) {
        state.homeMonth = boot.homeMonth;
        state.homeMonthLoaded = homeMonthKey();
      }
      if (boot.homeDay && boot.homeDay.date && (state.selected || todayKey()) === boot.homeDay.date) {
        state.homeDayBills = boot.homeDay.bills || [];
        state.homeDayLoaded = boot.homeDay.date;
      }
      if (state.me.is_admin) {
        state.settings = boot.settings || null;
        state.wecom = boot.wecom || null;
        freshAt.settings = Date.now();
        freshAt.wecom = Date.now();
      }
      state.systemStatus = boot.systemStatus || null;
      freshAt.sys = Date.now();
      state.backup = null;
      /* 记账统计范围默认值（与 refreshBills 同一口径；bootstrap 的 stats 已按「本月 1 号→今天」算好） */
      if (!state.billStatFrom && !state.billStatTo) {
        const n0 = new Date();
        const p0 = (x) => String(x).padStart(2, '0');
        state.billStatFrom = `${n0.getFullYear()}-${p0(n0.getMonth() + 1)}-01`;
        state.billStatTo = todayKey();
      }
    } catch (err) {
      if (err.status === 401) { handleLogoutLocally(); return; }
      toast(err.message || '数据加载失败', 'err');
    }
    state.lastSyncAt = Date.now();
    setSync('idle');
    /* v4.3.3 需求 6：进主界面时先把上次没发出去的动态草稿恢复出来（并给一句提示）。
       放在 render() 之前 —— 这样首屏就是「已恢复」的样子，不会先空白再闪一下。 */
    if (restorePostDraft()) state.draftNotice = 'post';
    /* v5.5.0（M3/P2-2）：刷新 / 分享链接按 hash 还原到对应 tab 或详情页（#/todos、#/moments/12…） */
    applyHash();
    render();
    if (state.todoDeepId) setTimeout(openPendingTodoDeepLink, 0);
    startPolling();
    // v5.2.3：管理员进入后，后台静默回填一次存量视频封面（一次性，失败不影响主流程）
    scheduleVideoCoverBackfill();
  }

  async function refreshSettings() {
    try {
      const out = await api('/api/settings');
      state.settings = out.settings;
    } catch (err) {
      if (err.status !== 403) throw err;
    }
    freshAt.settings = Date.now();     // v5.1.1：供「我的」页的新鲜度判断
  }

  function handleLogoutLocally() {
    state.me = null;
    state.todos = [];
    state.posts = [];
    state.records = [];
    state.members = [];
    try { sessionStorage.removeItem('fh-records-key'); } catch { /* 忽略 */ }
    stopPolling();          // v5.1.1：轮询已改成 setTimeout 链，统一走这里
    closeModal();
    showScreen('auth');
  }

  async function boot() {
    bindAvatarFallback();
    loadBillDrafts();   // v4.1.0：草稿箱先水合，进主界面就能看到
    /* v5.0.9（C 项）：/api/config 与 /api/me **并行**。
       原来是先 await config、再 await me —— 两个请求一前一后，白白多等一个 RTT
       （弱网/穿透下每次往返都可能是几百毫秒）。config 是纯静态配置、me 是会话校验，
       两者互不依赖，没有先后约束。
       ★ 但 applyConfig 必须仍在 enterApp 之前完成：enterApp 会用到它算出的东西。
       所以这里只把「发请求」并行掉，await 完再按原顺序落地。

       ★★ 并行的代价是「rejection 可能先于 await 发生」：未登录时 /api/me 立刻 401，
       而此时我们还卡在 await cfgP 上 —— 若不立刻挂 handler，这就是一次
       unhandledrejection（浏览器控制台报错、测试进程直接崩）。
       所以 meP 用 then(onOk, onErr) 当场转成「结果对象」，Promise 永远不会 reject。 */
    const cfgP = api('/api/config').then((cfg) => { applyConfig(cfg); }, () => { /* 配置读不到也不阻塞 */ });
    const meP = api('/api/me').then(
      (out) => ({ ok: true, out }),
      (err) => ({ ok: false, err }),
    );
    try {
      await cfgP;
      // ★ 免登录关键：先验会话，成功就直接进主界面，登录页一次都不出现
      const r = await meP;
      /* ★★ v5.0.9：落地前必须先看「这期间是不是已经有人登录了」。
         并行之后 /api/me 在 t=0 就发出去了，而用户在登录页手快（或自动化脚本
         立刻提交）时，/api/login 可能**先于** /api/me 的 401 返回 ——
         这时 enterApp 已经 showScreen('app')，我们再 showScreen('auth')
         就等于把刚登录成功的人踢回登录页（表现为「登录没反应」）。
         旧代码串行时 /api/me 发得晚，这个竞态概率低但同样存在；
         并行只是把它放大到必现。state.me 由 enterApp 第一行写入，是唯一可靠信号。 */
      if (r.ok) await enterApp(r.out.user);
      else if (state.me) { /* 期间已登录成功，保持主界面不动 */ }
      else if (r.err && r.err.status === 401) showScreen('auth');
      else { showScreen('auth'); authError('无法连接服务器，请稍后重试'); }
    } catch (err) {
      if (state.me) { /* 同上：enterApp 抛错但人已经登录，别覆盖当前界面 */ }
      else if (err && err.status === 401) handleLogoutLocally();
      else { showScreen('auth'); authError('无法连接服务器，请稍后重试'); }
    }
    state.booted = true;
  }

  /* ═══ v5.5.0（M3/P2-1）：Ctrl/⌘K 命令面板 + 「/」聚焦当前页搜索 ═════════════════ */
  /** 「/」：展开并聚焦当前 tab 的搜索框（复用 APP_SEARCH 的 flag / query / input 约定） */
  function focusPageSearch() {
    const cfg = APP_SEARCH[state.tab];
    if (!cfg) return;
    if (!state[cfg.flag] && !String(state[cfg.query] || '').trim()) {
      state[cfg.flag] = true;
      if (state.tab === 'bills' && !state.billSheetOpen) state.billSheetOpen = true;
      render();
    }
    setTimeout(() => {
      const inp = document.querySelector('[data-act="' + cfg.input + '"]');
      if (inp && typeof inp.focus === 'function') inp.focus();
    }, 30);
  }

  function commandItems() {
    const items = [
      { label: '日历（首页）', hint: '页面', run: () => switchTabTo('home') },
      { label: '待办', hint: '页面', run: () => switchTabTo('calendar') },
      { label: '动态', hint: '页面', run: () => switchTabTo('moments') },
      { label: '记录本', hint: '页面', run: () => switchTabTo('records') },
      { label: '记账', hint: '页面', run: () => switchTabTo('bills') },
      { label: '我的', hint: '页面', run: () => switchTabTo('me') },
      { label: '搜索当前页', hint: '/', run: () => focusPageSearch() },
      { label: '新建待办', hint: '动作', run: () => { switchTabTo('calendar'); setTimeout(() => { try { openTodoForm(null); } catch { /* 忽略 */ } }, 30); } },
      { label: '新建记录', hint: '动作', run: () => { switchTabTo('records'); setTimeout(() => { try { openRecordForm(null); } catch { /* 忽略 */ } }, 30); } },
    ];
    if (state.me && state.me.is_admin) {
      items.push({ label: '数据备份 · 立即备份', hint: '我的', run: () => {
        switchTabTo('me');
        setTimeout(() => { const b = document.querySelector('[data-act="backup-run"]'); if (b) b.click(); }, 80);
      } });
    }
    THEMES.forEach((t) => items.push({ label: '切换主题：' + THEME_META[t].name, hint: '外观', run: () => pickTheme(t) }));
    items.push({ label: '退出登录', hint: '账号', run: () => { const b = document.querySelector('[data-act="me-logout"]'); if (b) b.click(); else switchTabTo('me'); } });
    return items;
  }

  /** Ctrl/⌘K 命令面板（复用 openModal 的样式与焦点管理；↑↓ 选择，Enter 执行，Esc 关闭） */
  function openCommandPalette() {
    if (!state.me || typeof document === 'undefined') return;
    if (document.getElementById('cmd-input')) return;   // 已经开着
    const items = commandItems();
    openModal({
      title: '命令面板',
      body: '<input type="search" id="cmd-input" class="fld-inp" placeholder="输入命令…（↑↓ 选择 · Enter 执行 · Esc 关闭）" autocomplete="off" aria-label="命令面板搜索">'
        + '<div class="cmd-list" id="cmd-list" role="listbox" aria-label="命令列表"></div>',
      foot: '<button type="button" class="btn-ghost" data-act="modal-close">关闭</button>',
      onMount(layer) {
        const inp = layer.querySelector('#cmd-input');
        const list = layer.querySelector('#cmd-list');
        let shown = items.slice();
        let idx = 0;
        const paint = () => {
          list.innerHTML = shown.length
            ? shown.map((it, i) => '<button type="button" class="cmd-item' + (i === idx ? ' on' : '')
              + '" data-i="' + i + '" role="option" aria-selected="' + (i === idx) + '"><span>' + esc(it.label)
              + '</span><em>' + esc(it.hint || '') + '</em></button>').join('')
            : '<div class="cmd-empty">没有匹配的命令</div>';
        };
        const pick = (i) => {
          const it = shown[i];
          if (!it) return;
          closeModal();
          try { it.run(); } catch { /* 单个命令失败不影响面板关闭 */ }
        };
        const filter = () => {
          const q = String(inp.value || '').trim().toLowerCase();
          shown = !q ? items.slice() : items.filter((it) => (it.label + ' ' + (it.hint || '')).toLowerCase().includes(q));
          idx = 0;
          paint();
        };
        inp.addEventListener('input', filter);
        inp.addEventListener('keydown', (e) => {
          if (e.key === 'ArrowDown') { e.preventDefault(); if (shown.length) { idx = (idx + 1) % shown.length; paint(); } }
          else if (e.key === 'ArrowUp') { e.preventDefault(); if (shown.length) { idx = (idx - 1 + shown.length) % shown.length; paint(); } }
          else if (e.key === 'Enter') { e.preventDefault(); pick(idx); }
        });
        list.addEventListener('click', (e) => {
          const b = e.target && e.target.closest ? e.target.closest('.cmd-item') : null;
          if (b) pick(Number(b.dataset.i));
        });
        paint();
        if (inp && typeof inp.focus === 'function') inp.focus();
      },
    });
  }

  /* ═══ v5.5.0（M3/P2-2）：hash 深链路由 ════════════════════════════
     #/home #/todos #/moments #/moments/:id #/records #/records/:id #/bills #/me
     · 地址栏用 replaceState 同步（不新增历史条目 —— 返回键仍走现有 popOneLayer 返回栈）；
     · 刷新 / 分享链接：enterApp 里按 hash 还原 tab 与详情页；
     · 手动改 hash（hashchange）时立即应用。 */
  const HASH_TAB = { home: 'home', todos: 'calendar', moments: 'moments', records: 'records', bills: 'bills', me: 'me' };
  const TAB_HASH = { home: 'home', calendar: 'todos', moments: 'moments', records: 'records', bills: 'bills', me: 'me' };

  function hashOfState() {
    if (!state.me) return '';
    if (state.postViewId) return '#/moments/' + Number(state.postViewId);
    if (recViewId != null) return '#/records/' + Number(recViewId);
    return '#/' + (TAB_HASH[state.tab] || 'home');
  }

  function syncHash() {
    if (typeof location === 'undefined' || !state.me) return;
    const want = hashOfState();
    if (!want) return;
    if (String(location.hash || '') === want) return;
    try { history.replaceState(history.state, '', want); } catch { /* 忽略 */ }
  }

  /** 解析当前 hash 并应用到 state；返回是否命中已知路由 */
  function applyHash() {
    if (typeof location === 'undefined') return false;
    const raw = String(location.hash || '').replace(/^#\/?/, '');
    if (!raw) return false;
    const parts = raw.split('/').filter(Boolean);
    const head = String(parts[0] || '').toLowerCase();
    const tab = HASH_TAB[head];
    if (!tab) return false;
    state.tab = tab;
    const id = Number(parts[1]) || 0;
    if (tab === 'moments') state.postViewId = id > 0 ? id : 0;
    if (tab === 'records') recViewId = id > 0 ? id : null;
    /* v5.6.2 需求 2：待办提醒推送的深链 #/todos/:id → 打开对应待办的详情 / 编辑 */
    state.todoDeepId = tab === 'todos' && id > 0 ? id : 0;
    return true;
  }

  /** v5.6.2 需求 2：数据就绪后处理 #/todos/:id 深链（找不到就停在待办列表，不报错） */
  async function openPendingTodoDeepLink() {
    const id = Number(state.todoDeepId) || 0;
    state.todoDeepId = 0;
    if (!id) return;
    const t = (state.todos || []).find((x) => Number(x.id) === id);
    if (!t) return;
    try { await openTodoForm(t); } catch { /* 忽略：深链只是快捷入口 */ }
  }

  if (typeof window !== 'undefined' && window.addEventListener) {
    window.addEventListener('hashchange', () => {
      if (!state.me) return;
      if (applyHash()) {
        render();
        syncHash();
        if (state.todoDeepId) setTimeout(openPendingTodoDeepLink, 0);
      }
    });
  }

  /* ═══ 事件绑定 ═══════════════════════════════════════════ */

  /* v5.4.0（M2/P1-4）：滚动到接近底部时自动加载下一页（动态 / 记录本 / 待办超上限） */
  (function bindScrollLoadMore() {
    const sc = $('#main');
    if (!sc || !sc.addEventListener) return;
    let tick = false;
    sc.addEventListener('scroll', () => {
      if (tick) return;
      tick = true;
      setTimeout(async () => {
        tick = false;
        if (sc.scrollTop + sc.clientHeight < sc.scrollHeight - 260) return;
        try {
          if (state.tab === 'moments' && (state.postQuery.trim() ? state.postSearchHasMore : state.postHasMore)) await loadMorePosts(true);
          else if (state.tab === 'records' && state.recHasMore) await loadMoreRecords();
          else if (state.tab === 'calendar' && state.todoHasMore) await loadMoreTodos();
        } catch { /* loadMore* 自己会 toast */ }
      }, 120);
    }, { passive: true });
  })();

  function onAuthTab(tab) {
    authError('');
    $$('#auth-tabs button').forEach((b) => b.classList.toggle('on', b.dataset.authTab === tab));
    $('#form-login').classList.toggle('hidden', tab !== 'login');
    $('#form-register').classList.toggle('hidden', tab !== 'register');
  }

  $('#auth-tabs').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-auth-tab]');
    if (btn) onAuthTab(btn.dataset.authTab);
  });

  /* ═══ v4.26.0：找回登录密码（邮箱验证码）═══════════════════════════
   *
   * 与现有登录流程的关系（三条）：
   *   ① 完全并列：入口在登录表单里，点开是一个独立弹窗，**不改动登录本身的提交逻辑**；
   *   ② 不需要会话：两个接口都在「需要登录」的边界之外，登录不进去的人才能用它；
   *   ③ 重置成功后**不自动登录** —— 关掉弹窗、把用户名填回登录框，
   *      让用户用新密码登一次。家里电脑可能共用，少一个自动进门的机会。
   *
   * 交互上刻意「一步到位」：一个弹窗里放全 用户名 / 验证码 / 新密码，
   * 而不是分两个弹窗 —— 家人操作时来回关弹窗最容易把验证码弄丢。
   * ═══════════════════════════════════════════════════════════ */
  let fpTimer = null;

  function fpMsg(text) {
    const el = document.querySelector('#modal-layer [data-mk="fpMsg"]');
    if (el) el.textContent = text || '';
  }

  function fpStopTimer() {
    if (fpTimer) { clearInterval(fpTimer); fpTimer = null; }
  }

  /** 发送成功后的重发倒计时：既防连点，也让「等邮件」这件事有反馈 */
  function fpStartCountdown(btn, secs) {
    fpStopTimer();
    let left = secs;
    btn.disabled = true;
    btn.textContent = `重新发送（${left}s）`;
    fpTimer = setInterval(() => {
      if (!document.body.contains(btn)) { fpStopTimer(); return; }   // 弹窗已关
      left -= 1;
      if (left <= 0) {
        fpStopTimer();
        btn.disabled = false;
        btn.textContent = '重新发送';
        return;
      }
      btn.textContent = `重新发送（${left}s）`;
    }, 1000);
  }

  function openForgotForm() {
    fpStopTimer();
    openModal({
      title: '找回登录密码',
      body: `
        <div class="note-box">
          填你的<b>用户名</b>，系统会给这个账号<b>绑定的邮箱</b>发一条 6 位验证码。
          验证码 15 分钟内有效、只能用一次；10 分钟内最多发 3 次。
        </div>
        <label class="field fld"><input class="fld-inp" type="text" data-mk="fpUser" autocomplete="username" placeholder="你的登录名"><span class="flab">用户名</span></label>
        <label class="field fld"><input class="fld-inp" type="text" data-mk="fpCode" inputmode="numeric" maxlength="6" autocomplete="one-time-code" placeholder="000000"><span class="flab">验证码</span></label>
        <label class="field fld"><input class="fld-inp" type="password" data-mk="fpPass" autocomplete="new-password" placeholder="至少 6 位"><span class="flab">新密码</span></label>
        <label class="field fld"><input class="fld-inp" type="password" data-mk="fpPass2" autocomplete="new-password" placeholder="再输一次"><span class="flab">确认新密码</span></label>
        <p class="field-hint" data-mk="fpMsg"></p>
        <div class="note-box">
          没有绑定邮箱、或邮件一直收不到？让家里的管理员在「我的 → 家庭成员」里重置你的密码。
        </div>`,
      foot: `<button type="button" class="btn-ghost" data-act="fp-send">发送验证码</button>
        <button type="button" class="btn-primary" data-act="fp-reset">重置密码</button>`,
      onMount: (layer) => {
        const u = layer.querySelector('[data-mk="fpUser"]');
        // 登录框里已经敲了用户名就带过来，少打一遍（这也是最常见的场景：密码错了才发现忘了）
        const typed = $('#form-login') && $('#form-login').querySelector('[name="username"]');
        if (u && typed && typed.value) u.value = String(typed.value).trim();
        if (u) u.focus();
      },
    });
  }

  async function sendForgotCode() {
    const user = String(modalValue('fpUser') || '').trim();
    if (!user) { fpMsg('请先填用户名'); return; }
    const btn = document.querySelector('#modal-layer [data-act="fp-send"]');
    if (btn) btn.disabled = true;
    fpMsg('正在发送…');
    try {
      await api('/api/forgot-password', { method: 'POST', body: { username: user } });
      /* 服务端刻意不告诉我们「这个账号存不存在 / 有没有绑邮箱」，
         所以这里的文案也必须是「如果…就已经发出」——两边口径要对得上。 */
      fpMsg('如果这个用户名绑定了邮箱，验证码已经发出。几分钟内没收到，请确认用户名是否正确。');
      if (btn) fpStartCountdown(btn, 30);
    } catch (err) {
      fpMsg(err.message);
      if (btn) btn.disabled = false;
    }
  }

  async function submitForgotReset() {
    const user = String(modalValue('fpUser') || '').trim();
    const code = String(modalValue('fpCode') || '').trim();
    const p1 = String(modalValue('fpPass') || '');
    const p2 = String(modalValue('fpPass2') || '');
    if (!user) { fpMsg('请先填用户名'); return; }
    if (!/^\d{6}$/.test(code)) { fpMsg('请输入邮件里的 6 位数字验证码'); return; }
    if (p1.length < 6) { fpMsg('新密码至少 6 位'); return; }
    if (p1 !== p2) { fpMsg('两次输入的新密码不一致'); return; }
    const btn = document.querySelector('#modal-layer [data-act="fp-reset"]');
    if (btn) btn.disabled = true;
    fpMsg('正在重置…');
    try {
      await api('/api/reset-password', { method: 'POST', body: { username: user, code, password: p1 } });
      fpStopTimer();
      closeModal();
      toast('密码已重置，请用新密码登录', 'ok');
      /* 把用户名填回登录框、密码框聚焦：用户下一步就是登录，别再让他点一遍。
         注意**不**预填密码（哪怕我们刚知道它）—— 预填等于把新密码留在 DOM 里。 */
      const form = $('#form-login');
      if (form) {
        const uEl = form.querySelector('[name="username"]');
        const pEl = form.querySelector('[name="password"]');
        if (uEl) uEl.value = user;
        if (pEl) { pEl.value = ''; pEl.focus(); }
      }
    } catch (err) {
      fpMsg(err.message);
      if (btn) btn.disabled = false;
    }
  }

  $('#form-login').addEventListener('submit', async (e) => {
    e.preventDefault();
    authError('');
    const f = e.target;
    const btn = f.querySelector('button[type="submit"]');
    btn.disabled = true;
    try {
      const data = Object.fromEntries(new FormData(f).entries());
      const out = await api('/api/login', {
        method: 'POST',
        body: { username: String(data.username || '').trim(), password: data.password },
      });
      f.reset();
      await enterApp(out.user);
      toast(`欢迎回来，${out.user.display_name}`, 'ok');
    } catch (err) {
      authError(err.message);
    } finally { btn.disabled = false; }
  });

  $('#form-register').addEventListener('submit', async (e) => {
    e.preventDefault();
    authError('');
    const f = e.target;
    const data = Object.fromEntries(new FormData(f).entries());
    if (data.password !== data.password2) { authError('两次输入的密码不一致'); return; }
    const btn = f.querySelector('button[type="submit"]');
    btn.disabled = true;
    try {
      const out = await api('/api/register', {
        method: 'POST',
        body: {
          username: String(data.username || '').trim(),
          display_name: String(data.display_name || '').trim(),
          password: data.password,
        },
      });
      f.reset();
      await enterApp(out.user);
      toast(`注册成功，欢迎 ${out.user.display_name}`, 'ok');
    } catch (err) {
      authError(err.message);
    } finally { btn.disabled = false; }
  });

  /** v5.5.0（M3/P2-3）：支持 View Transitions 时把重绘包进过渡；不支持的浏览器直接执行 */
  function withViewTransition(fn) {
    try {
      if (typeof document !== 'undefined' && typeof document.startViewTransition === 'function') {
        document.startViewTransition(() => { fn(); });
        return;
      }
    } catch { /* 忽略：走直接执行 */ }
    fn();
  }

  /** v5.5.0（M3/P2-1）：切页签（tabbar 点击与命令面板共用的唯一实现） */
  function switchTabTo(tab) {
    if (!$('#tabbar').querySelector('[data-tab="' + tab + '"]')) return;
    state.tab = tab;
    /* v6.0.1：离开时关掉详情页 —— 再切回来应该是列表，而不是「上次看到一半的那条」 */
    if (state.tab !== 'moments') state.postViewId = 0;
    if (state.tab !== 'records') recViewId = null;
    withViewTransition(() => render());
    // 点进某个版块就算「看过它了」→ 立刻灭掉它自己的红点（先本地生效，再异步落库）
    markTabSeen(state.tab);
    syncNow({ silent: true, tabSwitch: state.tab });   // v5.1.1：切页签不被 3 秒节流吞
  }

  $('#tabbar').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-tab]');
    if (!btn) return;
    switchTabTo(btn.dataset.tab);
  });

  /* v5.1.1：手动刷新是「我就要现在看到」，走 force —— 节流与「正在飞」都让路。 */
  /* v6.0.1：顶栏整条撤掉，手动刷新按钮随之消失。刷新仍有三条自动通路：
     切页签 / 回到前台 / 网络恢复，另外还有轮询兜底 —— 不需要一颗常驻按钮。
     这里保留守卫而不是直接删，是因为老页面（缓存里的 index.html）可能还带着这颗按钮。 */
  /* v6.0.1：顶栏撤掉之后，手动刷新改成一个显式入口 window.fhSync()。
     三条自动通路（切页签 / 回到前台 / 网络恢复）与轮询都还在，这里只是给
     「我就要现在拉一次」留一个明确可调的地方 —— 控制台、书签脚本、自测脚本都走它。 */
  window.fhSync = (force) => syncNow({ force: force !== false });

  /* v6.0.5 需求 2：点搜索框以外的任何地方就收起搜索框。
     · 用 click 而不是 pointerdown：那条路会在「按下」时就重绘，
       点击目标在按下与抬起之间被换掉，click 不会触发 —— 表现是「点一下没反应」。
     · 点放大镜自己不算「外面」（它有自己的开合逻辑）。
     · 弹窗里的点击一律不管：弹窗是另一层。更关键的是「点遮罩关弹窗」——
       那一刻判断 document.getElementById('modal-layer') 时它可能刚被移除，
       于是把背后的搜索词一起清了，列表重绘，弹窗里的操作对象也跟着失效。
       所以看的是**点击目标**在不在弹窗层里，而不是「此刻有没有弹窗」。 */
  document.addEventListener('click', (ev) => {
    const cfg = APP_SEARCH[state.tab];
    if (!cfg || !state[cfg.flag]) return;
    const t = ev.target;
    if (!t || !t.closest) return;
    if (t.closest('.modal-layer')) return;
    if (t.closest('.search-bar') || t.closest('[data-act="app-search"]')) return;
    /* v5.2.0：点在可操作元素上（搜索结果卡片 / 列表行 / 按钮）时**不收起**。
       原来这一下会先清词重绘，把被点的节点连同事件目标一起换掉，
       紧随其后的点击分发拿到的就是脱离文档的旧节点 —— 表现成「搜索结果点了没反应」。
       只有真的点在空白处才收起。 */
    if (t.closest('[data-act]')) return;
    collapseAppSearch();
  });

  /* ═══ v6.0.2：接管「返回」 ══════════════════════════════════
     手机浏览器的边缘划动、Android 的返回键，本质都是**浏览器后退**。
     应用内原来只有一屏（弹窗、详情、别的页签都不进历史），后退就一步跨出页面 ——
     这就是「侧边划进来变成整个网页关闭」的由来。
     现在给每一层压一条历史记录：关弹窗 → 关抽屉 → 退详情 → 回首页签，
     每吃下一次后退就再压一条，只有退无可退时才放行（否则用户会被锁死在页面里）。 */
  let navDepth = 0;
  function pushNavState() {
    try {
      navDepth++;
      history.pushState({ fh: navDepth }, '');
    } catch (e) {
      /* 隐私模式 / 老 WebView 里 history 可能不可用：退化成没有，至少不影响页面本身 */
    }
  }

  /** 应用内退一层。返回 true = 这次后退被吃掉（调用方负责再压一条回去） */
  function popOneLayer() {
    if (document.querySelector('#modal-root .modal-layer')) { closeModal(); return true; }
    if (document.querySelector('#lightbox')) { closeLightbox(); return true; }
    if (state.billSheetOpen) { state.billSheetOpen = false; render(); return true; }
    if (state.postViewId) { state.postViewId = 0; render(); return true; }
    if (recViewId != null) { recViewId = null; render(); return true; }
    if (state.homePostId) { state.homePostId = 0; render(); return true; }
    if (state.tab !== 'home') {
      state.tab = 'home';
      render();
      markTabSeen('home');
      return true;
    }
    return false;
  }

  /* ★ v6.8.0 需求 5：退无可退时给出一条**常驻确认条**（不是一闪而过的 toast），
     写明「再划一次才关闭」。用户点「取消」就收掉；只有真的再划一次才放行。
     口径仍是每划一次只退一层，确认条只在首页这一层出现。 */
  let exitGuardEl = null;
  let exitGuardOn = false;
  /* 应用层已经确认过要离开（确认条上再划一次）时，别再弹浏览器原生 dialog */
  let allowLeave = false;
  function hideExitGuard() {
    exitGuardOn = false;
    if (exitGuardEl) exitGuardEl.classList.remove('show');
  }
  function showExitGuard() {
    if (!exitGuardEl) {
      exitGuardEl = document.createElement('div');
      exitGuardEl.id = 'exit-guard';
      exitGuardEl.setAttribute('role', 'alertdialog');
      exitGuardEl.innerHTML = '<span>要关闭页面吗？从屏幕边缘再划入一次确认关闭。</span>'
        + '<button type="button" data-act="exit-guard-cancel">取消</button>';
      exitGuardEl.addEventListener('click', (ev) => {
        if (ev.target && ev.target.closest && ev.target.closest('[data-act="exit-guard-cancel"]')) hideExitGuard();
      });
      if (document.body) document.body.appendChild(exitGuardEl);
    }
    if (!exitGuardEl) return;
    exitGuardEl.classList.add('show');
    exitGuardOn = true;
  }
  window.addEventListener('popstate', () => {
    if (popOneLayer()) { pushNavState(); hideExitGuard(); return; }
    if (exitGuardOn) { allowLeave = true; history.back(); return; }
    showExitGuard();
    pushNavState();
  });

  const btnRefresh = $('#btn-refresh');
  if (btnRefresh) btnRefresh.addEventListener('click', () => syncNow({ force: true }));

  /* v6.5.0：筛选行在 PC 端属于顶栏、在窄屏属于页面 —— 跨过 1024 这一下必须**整页重绘**，
     否则会留下「顶栏有、页面也有一份」或者两边都没有。清掉指纹 = 强制重新渲染。 */
  /* v6.5.0：表情面板「点一下出现、点别的地方自动消失」。
     ★ 三处面板（发布页 / 编辑页 / 评论区）各查各的目标，不用一个全局开关：
       评论区的面板是动态插进表单的，发布页的是渲染出来的，生命周期不一样。
     ★ 点面板内部不算「别的地方」—— 否则选一个表情门就关了，等于只能点一次。 */
  document.addEventListener('click', (ev) => {
    const t = ev.target;
    if (!t || !t.closest) return;
    if (state.composeEmoji && !t.closest('#compose-emoji-box') && !t.closest('[data-act="compose-emoji"]')) {
      state.composeEmoji = false;
      const b = document.querySelector('[data-act="compose-emoji"]');
      if (b) b.classList.remove('on');
      paintCompose();
    }
    if (state.postEditEmoji && !t.closest('#post-edit-emoji-box') && !t.closest('[data-act="post-edit-emoji"]')) {
      state.postEditEmoji = false;
      const b = document.querySelector('[data-act="post-edit-emoji"]');
      if (b) b.classList.remove('on');
      const box = document.querySelector('#post-edit-emoji-box');
      if (box) box.innerHTML = '';
    }
    if (!t.closest('.emoji-panel') && !t.closest('[data-act="emoji-toggle"]')) {
      $$('.emoji-panel').forEach((p) => { if (!p.closest('#compose-emoji-box') && !p.closest('#post-edit-emoji-box')) p.remove(); });
    }
  });

  /* v6.5.0：窗口尺寸变了（手机横竖屏、拖动窗口）胶囊的坐标要重算，但不该播动画 */
  let tabInkResizeTimer = null;
  window.addEventListener('resize', () => {
    clearTimeout(tabInkResizeTimer);
    tabInkResizeTimer = setTimeout(() => moveTabInk(false), 120);
  });

  if (typeof window.matchMedia === 'function') {
    const wideMq = window.matchMedia('(min-width: 1024px)');
    const onWideChange = () => {
      state.sig = {};
      topbarFilterSig = null;
      paintTopbarFilters(true);
      if (state.me) render();
    };
    if (wideMq.addEventListener) wideMq.addEventListener('change', onWideChange);
    else if (wideMq.addListener) wideMq.addListener(onWideChange);

    /* v6.8.2：动态分列数跟着 700px 断点走，跨过去要重排一次（列容器是 JS 建的） */
    const midMq = window.matchMedia('(min-width: 700px)');
    const onMidChange = () => { if (state.me) render(); };
    if (midMq.addEventListener) midMq.addEventListener('change', onMidChange);
    else if (midMq.addListener) midMq.addListener(onMidChange);
  }

  document.addEventListener('visibilitychange', () => {
    if (!state.me) return;
    if (document.visibilityState === 'visible') {
      startPolling();                       // 回到前台先把表重新排上
      syncNow({ silent: true });            // 立刻补一次（3 秒内的重复会被节流吞掉）
    } else {
      stopPolling();                        // 后台不轮询：省流量，也省手机电
    }
  });
  /* focus / online 与 visibilitychange 在手机上经常**同时**触发，
     靠 syncNow 的 3 秒节流合并成一次，不再各发一轮。 */
  window.addEventListener('focus', () => { if (state.me) syncNow({ silent: true }); });
  window.addEventListener('online', () => { if (state.me) syncNow({ silent: true }); });
  window.addEventListener('offline', () => setSync('offline'));

  /* ═══ 输入法键盘适配 ═════════════════════════════════════
     手机上输入法弹出时，布局视口（layout viewport）不会变小，只有 visualViewport 会，
     所以仅靠 100dvh 无法保证「正在输入的内容不被键盘挡住」。这里把
     「视口被键盘顶掉的高度」写进 --kb，并加 body.kb-active，由 CSS 把弹窗整体
     上移、隐藏底部导航；再加上聚焦后把输入框滚到屏幕中间，双保险。
     ═════════════════════════════════════════════════════════ */

  function fitKeyboard() {
    const vv = window.visualViewport;
    if (!vv) return;
    const kb = Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop));
    document.documentElement.style.setProperty('--kb', `${kb}px`);
    document.body.classList.toggle('kb-active', kb > 90);
  }

  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', fitKeyboard);
    window.visualViewport.addEventListener('scroll', fitKeyboard);
    fitKeyboard();
  }
  window.addEventListener('orientationchange', () => setTimeout(fitKeyboard, 240));

  // 聚焦任意输入框：等键盘动画结束后把它滚到屏幕中间，保证正在输入的一行可见
  document.addEventListener('focusin', (e) => {
    const el = e.target;
    if (!el || !el.tagName) return;
    if (!/^(INPUT|TEXTAREA)$/.test(el.tagName)) return;
    if (['file', 'checkbox', 'radio', 'range', 'color'].includes(el.type)) return;
    setTimeout(() => {
      if (document.activeElement !== el) return;
      if (typeof el.scrollIntoView === 'function') {
        try { el.scrollIntoView({ block: 'center', behavior: 'smooth' }); } catch { el.scrollIntoView(); }
      }
    }, 280);
  });

  /* —— 统一事件委托 —— */

  /* v5.1.1（需求 1）：在**捕获阶段**统一记下「这一下点的是哪颗按钮」。
     页面里有三个 click 委托（主委托 / 「我的」页动作 / 分段控件），
     放在捕获阶段就只写一处：业务 handler 各自 await，写请求发出时由 api()
     认领并置忙，不必每个 handler 都记得自己设一遍。 */
  document.addEventListener('click', (e) => {
    const t = e.target;
    const el = t && t.closest ? t.closest('[data-act]') : null;
    pendingClick = el ? { el, at: Date.now() } : null;
  }, true);

  document.addEventListener('click', async (e) => {
    const el = e.target.closest('[data-act]');
    /* v4.23.0 需求 3：动态右下角「⋯」菜单 —— 点菜单与按钮以外的任何地方先收起。
       若这一下点的是别的动作，那次动作自己会 render，菜单随之消失；
       点的是空白（没有 data-act）则这里补一次重绘，否则菜单会一直挂着。 */
    if (state.postMenu && !e.target.closest('.post-menu') && !e.target.closest('[data-act="post-more"]')) {
      state.postMenu = 0;
      if (!el) { render(); return; }
    }
    if (!el) return;
    const act = el.dataset.act;
    const id = el.dataset.id ? Number(el.dataset.id) : null;

    switch (act) {
      /* v4.26.0：忘记密码 —— 登录页入口 + 弹窗里的「发送验证码 / 重置密码」。
         放在委托入口最前面：这三个动作在登录页也能触发，不该受「必须先登录」的逻辑影响。 */
      case 'forgot-open': openForgotForm(); break;
      case 'fp-send': await sendForgotCode(); break;
      case 'fp-reset': await submitForgotReset(); break;
      /* 日历导航 */
      /* v6.0.1：这三颗按钮现在只服务首页日历（三处旧日历已撤） */
      case 'cal-prev': homeShiftMonth(-1); break;
      case 'cal-next': homeShiftMonth(1); break;
      case 'cal-today': homeToday(); break;
      /* v4.3.3 需求 7：点左上角年月 → 自定义年月日跳转 */
      case 'cal-jump': {
        const cur = state.cursor;
        openDateJump('home', cur.y, cur.m + 1, Number(String(state.selected || '').slice(8, 10)) || 1);
        break;
      }
      case 'date-jump-ok':
        applyDateJump(el.dataset.kind === 'home' ? 'home' : 'todo');
        break;
      /* 首页日历：点某一天 → 换成那一天的聚合 */
      case 'pick-date': homePickDate(el.dataset.date); break;
      /* 当天聚合里点开一条动态 → 就地换成动态详情 */
      case 'home-post-open': {
        const pid = Number(el.dataset.id);
        if (!state.posts.some((x) => x.id === pid)) break;
        state.homePostId = pid;
        state.postMenu = 0;
        state.postOpen = Object.assign({}, state.postOpen, { [pid]: Object.assign({}, state.postOpen[pid], { comments: true }) });
        render();
        const sc = $('#main');
        if (sc) sc.scrollTop = 0;
        break;
      }
      case 'home-post-close': {
        const sc = $('#main');
        state.homePostId = 0;
        state.postMenu = 0;
        render();
        if (sc) sc.scrollTop = 0;
        break;
      }
      /* 当天聚合里的账：直接开那笔账的编辑弹窗（就地改，不跳页） */
      case 'home-bill-open': openBillEdit(Number(el.dataset.id)); break;
      case 'home-goto-bills': {
        state.tab = 'bills';
        render();
        markTabSeen('bills');
        syncNow({ silent: true, tabSwitch: 'bills' });
        break;
      }

      /* 待办 */
      case 'todo-new': state.selected = el.dataset.date || state.selected; await openTodoForm(null); break;
      case 'todo-edit': {
        const t = state.todos.find((x) => x.id === id);
        if (t) await openTodoForm(t);
        break;
      }
      /* v5.6.3 需求 1：由记录本创建的待办 —— 点备注区域打开对应记录的预览页 */
      case 'todo-rec-view': {
        await openRecordPreview(Number(el.dataset.recId) || 0);
        break;
      }
      /* v4.28.15 需求 2：点右上角任意角标 → 列出这条待办**全部**角标与含义。
         手机上 title 不显示，点击是唯一能看懂的入口；桌面也走这里（比误开编辑表单合适）。 */
      case 'todo-corner': {
        const t = state.todos.find((x) => x.id === id);
        if (t) openCornerSheet(t);
        break;
      }
      /* 说明卡里的「编辑这条待办」：先收起说明卡，再开编辑表单 */
      case 'todo-corner-edit': {
        closeModal();
        const t = state.todos.find((x) => x.id === id);
        if (t) await openTodoForm(t);
        break;
      }
      case 'todo-toggle': toggleTodo(id); break;
      /* v4.21.0 需求 2：重复事项勾的是「这一天」 */
      case 'todo-day-toggle': await toggleTodoDay(id, el.dataset.date); break;
      case 'todo-save': saveTodo(id || null); break;
      /* v4.12.0：'time-pick'（常用时间 chip）已随需求「移除常用时间点选」一并删除。
         时间只剩「开始时间输入框 + 时长下拉」两个控件，不需要额外处理器。 */
      case 'todo-delete': {
        if (!window.confirm('确定删除这条待办吗？删除后无法恢复。')) return;
        try {
          await api('/api/todos/' + id, { method: 'DELETE' });
          /* v4.28.15：条目没了，它的编辑草稿也没有意义 —— 留着只会在下次
             打开「编号恰好相同」的新条目时冒出来（虽然概率低，但那是纯脏数据）。
             todoCommitted 先挡住 closeModal 里那一次补存。 */
          const lay = $('#modal-layer');
          if (lay) lay.dataset.todoCommitted = '1';
          dropDraft(editDraftKey('todo', id));
          closeModal();
          await refreshTodos();
          toast('已删除', 'ok');
        } catch (err) { toast(err.message, 'err'); }
        break;
      }
      case 'todo-done': {
        const changed = await toggleTodo(id);
        if (!changed) break;                         // 用户在确认框里点了取消
        const t = state.todos.find((x) => x.id === id);
        const btn = $('#modal-layer [data-act="todo-done"]');
        if (btn && t) btn.textContent = t.done ? '标为未完成' : '标为已完成';
        break;
      }
      /* v4.20.0（审查 W-9）：结束重复 —— 重复事项没有「完成」状态，
         不给一个收尾入口的话它会永久留在库里每天提醒一次（v4.19 起一句话待办
         默认每天重复，这一条就成了必须）。服务端负责清 repeat_rule 并标记完成。 */
      case 'todo-end-repeat': {
        if (!window.confirm('结束这条重复提醒吗？\n结束后不再按周期提醒，这条会移到「已完成」列表；想恢复就点开它按「恢复重复」。')) return;
        try {
          await api(`/api/todos/${id}/end-repeat`, { method: 'POST' });
          /* v4.28.15：结束重复 = 表单里那些改动已经落库，草稿一律作废 */
          const lay = $('#modal-layer');
          if (lay) lay.dataset.todoCommitted = '1';
          dropDraft(editDraftKey('todo', id));
          closeModal();
          await refreshTodos();
          toast('已结束重复提醒', 'ok');
        } catch (err) { toast(err.message || '操作失败', 'err'); }
        break;
      }
      /* v6.6.0 需求 8：恢复一条已结束的重复系列（规则与结束条件原样保留） */
      case 'todo-resume-repeat': {
        try {
          await api(`/api/todos/${id}/resume-repeat`, { method: 'POST' });
          const lay = $('#modal-layer');
          if (lay) lay.dataset.todoCommitted = '1';
          dropDraft(editDraftKey('todo', id));
          closeModal();
          await refreshTodos();
          toast('已恢复，按原规则继续提醒', 'ok');
        } catch (err) { toast(err.message || '操作失败', 'err'); }
        break;
      }
      case 'todo-filter': break;
      case 'todo-more':
        state.todoShown += state.todoPageSize;
        render();
        break;
      case 'repeat-toggle':
        state.repeatOpen = !state.repeatOpen;
        render();
        break;
      case 'part-toggle': {
        const name = el.dataset.name;
        const list = modalParticipants();
        const i = list.indexOf(name);
        if (i >= 0) list.splice(i, 1); else list.push(name);
        setModalParticipants(list);
        break;
      }
      case 'vis-pick': break;
      /* v4.28.2：「指定可见成员」里逐个勾选。勾完立刻同步参与人候选的可用状态。 */
      case 'vis-member': {
        el.classList.toggle('on');
        el.setAttribute('aria-pressed', el.classList.contains('on') ? 'true' : 'false');
        syncPartChips($('#modal-layer'));
        break;
      }

      /* 动态 */
      case 'compose-pick': $('#compose-file').click(); break;
      case 'compose-vpick': $('#compose-video-file').click(); break;
      /* v4.13.0（问题 4）：发帖表情面板 —— 展开 / 收起，选项在面板里点。
         v4.28.9：面板在发帖弹窗里，用局部刷新（弹窗不在页签容器里，整页 render 碰不到它）。 */
      case 'compose-emoji': {
        state.composeEmoji = !state.composeEmoji;
        const ebtn = document.querySelector('[data-act="compose-emoji"]');
        if (ebtn) ebtn.classList.toggle('on', state.composeEmoji);
        paintCompose();
        break;
      }
      case 'compose-emoji-pick': await insertComposeEmoji(el.dataset.emoji || ''); break;
      /* v6.5.0：编辑动态的表情面板（点一下出现、点别处收起，见下面的全局监听） */
      case 'post-edit-emoji': {
        state.postEditEmoji = !state.postEditEmoji;
        const eb = document.querySelector('[data-act="post-edit-emoji"]');
        if (eb) eb.classList.toggle('on', state.postEditEmoji);
        const box = document.querySelector('#post-edit-emoji-box');
        if (box) box.innerHTML = postEditEmojiHtml();
        break;
      }
      case 'post-edit-emoji-pick': insertPostEditEmoji(el.dataset.emoji || ''); break;
      /* v2.0.0 需求 4：「发帖」面板。
         v4.28.9 需求 6：不再是页面里展开 / 收起，而是打开一个表单弹窗。
         草稿存在 state.compose 里，所以「关掉弹窗」与「收起面板」一样安全。 */
      case 'post-compose': openComposeForm(); break;
      case 'compose-del':
        state.compose.images.splice(Number(el.dataset.i), 1);
        schedulePostDraft();
        paintCompose();
        break;
      case 'compose-vdel':
        state.compose.videos.splice(Number(el.dataset.i), 1);
        schedulePostDraft();
        paintCompose();
        break;
      // v1.9.0：点一下已有标签就把它加进标签输入框（已存在就跳过，别加出两个一样的）
      case 'compose-tag-add': {
        const inp = document.querySelector('[data-act="compose-tags"]');
        if (!inp) break;
        let cur = inp.value.split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean);
        const t = el.dataset.tag || '';
        /* v4.28.5：点一下加进去，再点一下去掉 —— 按钮上有 .on 选中态，行为必须对得上 */
        if (t) cur = cur.includes(t) ? cur.filter((x) => x !== t) : [...cur, t];
        inp.value = cur.join(' ');
        /* v4.3.3 需求 6：点选标签也是内容变更，同步进 state 再排一次自动存草稿
           （否则「只点了标签」这种最容易被刷掉的半成品会丢） */
        state.compose.tags = inp.value;
        schedulePostDraft();
        paintCompose();   // 标签按钮的选中态靠局部刷新（弹窗不在页签容器里）
        const again = document.querySelector('[data-act="compose-tags"]');
        if (again) again.focus();
        break;
      }
      /* v4.3.3 需求 6：手动存草稿 / 丢弃草稿 */
      case 'draft-save': {
        /* 先把当前输入框里的最新内容读回 state —— 手动点「存草稿」时
           用户可能刚敲完还没触发 input 事件（比如输入法还在组合中）。 */
        const ta = document.querySelector('[data-act="compose-text"]');
        if (ta) state.compose.text = ta.value;
        const tg = document.querySelector('[data-act="compose-tags"]');
        if (tg) state.compose.tags = tg.value;
        if (savePostDraftNow()) toast('草稿已保存，下次打开会自动恢复', 'ok');
        else toast('还没有内容，无需保存', 'err');
        break;
      }
      case 'draft-drop': {
        dropDraft(POST_DRAFT_KEY);
        clearDraftHint('post');
        state.draftNotice = '';
        resetCompose();
        /* ★ 必须显式清 DOM：`<textarea>` 的 value 不在 outerHTML 里，
           而且它挂着 data-preserve —— 只改 state 再 render 的话，
           最小重绘会把「用户正在编辑的那份旧文字」原样保留，
           表现就是「点了丢弃草稿，字还在」。 */
        clearComposeInputs();
        paintCompose();          // 弹窗里那组缩略图 / 表情面板也要跟着清
        /* v4.28.9：草稿提示条在发帖弹窗里 —— 弹窗不在页签容器内，
           整页 render() 碰不到它，得自己摘掉。 */
        const dbar = document.querySelector('#modal-layer .draft-bar');
        if (dbar) dbar.remove();
        render();
        toast('草稿已丢弃', 'ok');
        break;
      }
      /* v4.28.15 需求 3：丢弃「编辑动态」的草稿 → 重开这张表单，内容回到库里那一版 */
      case 'post-draft-drop-edit': {
        const pid = Number(id);
        dropDraft(editDraftKey('post', pid));
        clearDraftHint('pe');
        const lay = $('#modal-layer');
        if (lay) lay.dataset.postCommitted = '1';    // 别再被 closeModal 写回来
        const post = state.posts.find((x) => x.id === pid) || null;
        closeModal();
        if (post) openPostForm(post);
        toast('草稿已丢弃', 'ok');
        break;
      }
      /* 动态共创（v1.9.0） */
      case 'contrib-add': {
        state.postMenu = 0;   // v4.23.0：从菜单进来，先收起菜单再开弹窗
        const p = state.posts.find((x) => x.id === id);
        if (p) openContribForm(p);
        break;
      }
      /* v4.3.3 需求 5：编辑自己已经写下的补充内容 */
      case 'contrib-edit': {
        const p = state.posts.find((x) => x.id === Number(el.dataset.post));
        const c = p && (p.contributions || []).find((x) => x.id === id);
        if (p && c) openContribForm(p, c);
        break;
      }
      case 'contrib-save': await saveContribution(id, Number(el.dataset.cid) || 0); break;
      case 'contrib-img-add': { const f = $('#contrib-file'); if (f) f.click(); break; }
      case 'contrib-video-add': { const f = $('#contrib-video-file'); if (f) f.click(); break; }
      case 'contrib-img-del': {
        const layer = $('#modal-layer');
        if (!layer) break;
        let imgs = [];
        try { imgs = JSON.parse(layer.dataset.images || '[]'); } catch { /* 忽略 */ }
        imgs.splice(Number(el.dataset.i), 1);
        layer.dataset.images = JSON.stringify(imgs);
        const box = document.querySelector('#contrib-imgs');
        if (box) box.innerHTML = postThumbHtml(imgs, 'contrib-img-del');
        break;
      }
      case 'contrib-video-del': {
        const layer = $('#modal-layer');
        if (!layer) break;
        let vids = [];
        let covers = {};
        try { vids = JSON.parse(layer.dataset.videos || '[]'); } catch { /* 忽略 */ }
        try { covers = JSON.parse(layer.dataset.videoCovers || '{}'); } catch { /* 忽略 */ }
        const gone = vids.splice(Number(el.dataset.i), 1)[0];
        // v4.6.0：删掉视频时把它的封面也一起摘掉，免得旧封面跟着新列表漂移
        if (gone && covers[gone]) delete covers[gone];
        layer.dataset.videos = JSON.stringify(vids);
        layer.dataset.videoCovers = JSON.stringify(covers);
        const box = document.querySelector('#contrib-videos');
        if (box) box.innerHTML = videoChipHtml(vids, 'contrib-video-del', '', covers);
        break;
      }
      case 'contrib-del': {
        if (!window.confirm('确定删除这条补充内容吗？')) return;
        try {
          await api('/api/contribs/' + id, { method: 'DELETE' });
          await refreshPosts();
          toast('已删除', 'ok');
        } catch (err) { toast(err.message, 'err'); }
        break;
      }
      /* v4.28.2 的动态发布区「全家可见 / 指定可见成员」两档按钮，
         v4.28.9 需求 6 起换成和待办 / 记录本同一套 `vis-pick` 控件 ——
         compose-vis / compose-vis-member 两个动作随之移除（不再有入口）。 */
      case 'compose-publish': await publishPost(); break;
      case 'post-edit': {
        state.postMenu = 0;   // v4.23.0：从菜单进来，先收起菜单
        const p = state.posts.find((x) => x.id === id);
        if (!p) break;
        // 服务端会再校验一次；这里只是不给非作者显示入口，顺带挡掉伪造的点击
        if (!p.mine) { toast('只能编辑自己发布的动态', 'err'); break; }
        openPostForm(p);
        break;
      }
      case 'post-save': await savePost(id); break;
      case 'post-img-add': {
        const f = $('#post-file');
        if (f) f.click();
        break;
      }
      case 'post-img-del': {
        const layer = $('#modal-layer');
        if (!layer) break;
        let imgs = [];
        try { imgs = JSON.parse(layer.dataset.images || '[]'); } catch { /* 忽略 */ }
        imgs.splice(Number(el.dataset.i), 1);
        layer.dataset.images = JSON.stringify(imgs);
        renderPostThumbs(imgs);
        break;
      }
      case 'post-video-add': { const f = $('#post-video-file'); if (f) f.click(); break; }
      case 'post-video-del': {
        const layer = $('#modal-layer');
        if (!layer) break;
        let vids = [];
        try { vids = JSON.parse(layer.dataset.videos || '[]'); } catch { /* 忽略 */ }
        vids.splice(Number(el.dataset.i), 1);
        layer.dataset.videos = JSON.stringify(vids);
        renderPostVideos(vids);
        break;
      }
      // 编辑表单里点选已有标签 → 追加到标签输入框
      case 'form-tag-add': {
        const inp = document.querySelector('#modal-layer [data-mk="tags"]');
        if (!inp) break;
        const cur = inp.value.split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean);
        const t = el.dataset.tag || '';
        if (t && !cur.includes(t)) { cur.push(t); inp.value = cur.join(' '); }
        break;
      }
      case 'post-del': {
        state.postMenu = 0;
        if (!window.confirm('确定删除这条动态吗？其下评论也会一起删除。')) return;
        try {
          dropDraft(editDraftKey('post', id));   // v4.28.15：动态没了，编辑草稿也作废
          await api('/api/posts/' + id, { method: 'DELETE' });
          if (Number(state.postViewId) === Number(id)) state.postViewId = 0;   // v6.0.1
          await refreshPosts();
          toast('已删除', 'ok');
        } catch (err) { toast(err.message, 'err'); }
        break;
      }
      case 'comment-send': await sendComment(id); break;

      /* ── v4.3.3 需求 1：点赞 / 回复 / 表情 ────────────────
         全部就地操作（改 DOM + dataset），不经过 render()：
         这块区域里始终有一个可能正在输入的评论框，整块重绘会打断输入。 */
      case 'like-toggle': await toggleLike(el); break;
      /* v4.23.0 需求 3：右下角「⋯」菜单与「评论」展开 */
      case 'post-more': {
        const pid = Number(el.dataset.id) || 0;
        state.postMenu = Number(state.postMenu) === pid ? 0 : pid;
        render();
        break;
      }
      case 'post-comment-open': {
        const pid = Number(el.dataset.id) || 0;
        state.postMenu = 0;
        state.postOpen = Object.assign({}, state.postOpen, {
          [pid]: Object.assign({}, state.postOpen[pid], { comments: true }),
        });
        render();
        // 展开后把焦点送进输入框（少一次点击）；节点可能还没挂上，等一帧
        setTimeout(() => {
          const inp = document.querySelector(`[data-act="comment-input"][data-id="${pid}"]`);
          if (inp) inp.focus();
        }, 40);
        break;
      }
      case 'comment-reply': {
        /* ★ 「回复」按钮长在评论节点里（.comment-list 内部），而输入框在它的**兄弟**层
           `.comment-form`。所以不能 closest('.comment-form')（永远是 null），
           要先上到 .comments 再取表单 —— 首跑就是这里找错了，点了没反应。 */
        const box = el.closest('.comments');
        const form = box && box.querySelector('.comment-form');
        if (!form) break;
        form.dataset.replyTo = el.dataset.cid || '';
        form.dataset.replyName = el.dataset.name || '';
        let chip = form.querySelector('.reply-chip');
        if (!chip) {
          chip = document.createElement('div');
          chip.className = 'reply-chip';
          form.insertBefore(chip, form.firstChild);
        }
        chip.innerHTML = `回复 ${esc(el.dataset.name || '')}`
          + '<button type="button" data-act="comment-reply-cancel">取消</button>';
        const input = form.querySelector('[data-act="comment-input"]');
        if (input) {
          input.placeholder = `回复 ${el.dataset.name || ''}…`;
          input.focus();
        }
        break;
      }
      case 'comment-reply-cancel': {
        const form = el.closest('.comment-form');
        if (!form) break;
        form.dataset.replyTo = '';
        form.dataset.replyName = '';
        const chip = form.querySelector('.reply-chip');
        if (chip) chip.remove();
        const input = form.querySelector('[data-act="comment-input"]');
        if (input) input.placeholder = '写下你的评论…';
        break;
      }
      case 'emoji-toggle': {
        const form = el.closest('.comment-form');
        if (!form) break;
        const exist = form.querySelector('.emoji-panel');
        if (exist) { exist.remove(); break; }
        const panel = document.createElement('div');
        panel.className = 'emoji-panel';
        panel.innerHTML = COMMENT_EMOJIS
          .map((e) => `<button type="button" data-act="emoji-pick" data-emoji="${e}">${e}</button>`).join('');
        form.appendChild(panel);
        break;
      }
      case 'emoji-pick': {
        const form = el.closest('.comment-form');
        const input = form && form.querySelector('[data-act="comment-input"]');
        if (input) {
          input.value += el.dataset.emoji || '';
          input.focus();
        }
        break;
      }
      /* v4.28.5：搜索框下面这排标签**永远只筛动态**，发帖时也不改含义。
         加进这次发布用的是发布器里那排 `compose-tag-add`，两个动作彻底分家。 */
      case 'post-tag': {
        state.postTag = el.dataset.tag || '';
        render();
        break;
      }
      case 'post-q-clear': {
        // 主动清空：连 DOM 里那份旧文字一起作废，否则会被输入态保护又填回去
        clearSearchInput('post-query');
        state.postQuery = '';
        render();
        break;
      }
      case 'todo-q-clear': {
        clearSearchInput('todo-search');
        state.todoQuery = '';
        state.todoShown = state.todoPageSize;
        state.repeatOpen = false;      // 关键词没了，「周期提醒」也跟着收起
        render();
        break;
      }
      case 'rec-q-clear': {
        clearSearchInput('rec-query');
        state.recQuery = '';
        render();
        break;
      }
      /* v4.28.9 需求 8：记录本的放大镜（分类行最右）。收起时一并清空关键词，
         否则会留下「搜索框看不见、列表却还被筛着」的鬼状态。 */
      case 'rec-search-toggle': {
        state.recSearchOpen = !state.recSearchOpen;
        if (!state.recSearchOpen) {
          state.recQuery = '';
          clearSearchInput('rec-query');
        }
        render();
        if (state.recSearchOpen) {
          setTimeout(() => {
            const inp = document.querySelector('[data-act="rec-query"]');
            if (inp) inp.focus();
          }, 30);
        }
        break;
      }
      /* v4.28.10 需求 6：记账明细页的放大镜，行为与记录本 / 动态完全一致。 */
      case 'bill-search-toggle': {
        state.billSearchOpen = !state.billSearchOpen;
        if (!state.billSearchOpen) {
          state.billQuery = '';
          clearSearchInput('bill-query');
        }
        render();
        if (state.billSearchOpen) {
          setTimeout(() => {
            const inp = document.querySelector('[data-act="bill-query"]');
            if (inp) inp.focus();
          }, 30);
        }
        break;
      }
      // 点图片：连同它所在的图组一起打开，进入灯箱后即可左右切换
      case 'img-view': openLightbox(el.dataset.src || el.getAttribute('src') || '', galleryOf(el)); break;
      /* v4.6.0 需求 4：移动端那层封面图被点 → 直接开播。
         播起来之后 .pv-wrap.playing 会把封面层藏掉（CSS 里做），原生控件就露出来了。 */
      case 'pv-start': {
        const wrap = el.closest('.pv-wrap');
        const v = wrap && wrap.querySelector('video');
        if (v) { try { const p = v.play(); if (p && p.catch) p.catch(() => {}); } catch { /* 交给原生控件 */ } }
        break;
      }
      case 'lb-close': closeLightbox(); break;
      case 'lb-prev': lbStep(-1); break;
      case 'lb-next': lbStep(1); break;
      case 'rec-att-add': { const f = $('#rec-att-file'); if (f) f.click(); break; }
      case 'rec-att-del': {
        const layer = $('#modal-layer');
        if (!layer) break;
        let atts = [];
        try { atts = JSON.parse(layer.dataset.attachments || '[]'); } catch { /* 忽略 */ }
        const removed = atts.splice(Number(el.dataset.i), 1)[0];
        layer.dataset.attachments = JSON.stringify(atts);
        renderRecordAtts(atts);
        scheduleRecordDraft();   // v4.3.3 需求 6：附件增删也算内容变更
        // 只从这条记录里摘掉引用，服务器上的文件不删：别的记录可能还在用它，
        // 而且删文件是不可逆的，家庭记录本不适合做这种「顺手清理」。
        if (removed) toast('已移除附件（点保存后生效）', 'ok');
        break;
      }
      case 'attach-download': {
        // 走「先拦住、再自己造一个 a 下载」的路子：
        // 附件链接嵌在整卡可点的记录卡里，直接放行会同时触发 rec-open 打开查看页。
        e.preventDefault();
        const url = el.dataset.url || el.getAttribute('href');
        if (!url) break;
        const a = document.createElement('a');
        a.href = url;
        a.setAttribute('download', '');
        document.body.appendChild(a);
        a.click();
        a.remove();
        break;
      }
      case 'rec-img-del': {
        const layer = $('#modal-layer');
        if (!layer) break;
        let imgs = [];
        try { imgs = JSON.parse(layer.dataset.images || '[]'); } catch { /* 忽略 */ }
        imgs.splice(Number(el.dataset.i), 1);
        layer.dataset.images = JSON.stringify(imgs);
        renderRecordThumbs(imgs);
        scheduleRecordDraft();   // v4.3.3 需求 6
        break;
      }
      case 'comment-del': {
        try {
          await api('/api/comments/' + id, { method: 'DELETE' });
          await refreshPosts();
        } catch (err) { toast(err.message, 'err'); }
        break;
      }

      /* 记录本 */
      case 'rec-new': openRecordForm(null); break;
      /* v4.3.3 需求 6：丢弃记录本草稿 → 清掉本地那份，再原地重开表单。
         v4.28.15：编辑态清这一条自己的键，重开的也是这条记录（回到库里那一版），
         不会退化成一张「新建记录」的空表。 */
      case 'rec-draft-drop': {
        const recId = Number(id) || 0;
        dropDraft(recId ? editDraftKey('record', recId) : REC_DRAFT_KEY);
        clearDraftHint('rec');
        const lay = $('#modal-layer');
        if (lay) lay.dataset.recCommitted = '1';   // 别再被 closeModal 写回来
        const keep = recId ? (state.records || []).find((x) => Number(x.id) === recId) : null;
        closeModal();
        openRecordForm(keep || null);
        toast('草稿已丢弃', 'ok');
        break;
      }
      /* v4.28.15 需求 3：丢弃待办草稿（新建 / 编辑同一套）——
         清掉本地那份后原地重开表单：新建回空白，编辑回到库里那一版。 */
      case 'todo-draft-drop': {
        const key = todoDraftKey();
        if (key) dropDraft(key);
        clearDraftHint('todo');
        const lay = $('#modal-layer');
        if (lay) lay.dataset.todoCommitted = '1';   // 别再被 closeModal 写回来
        const cur = id ? state.todos.find((x) => x.id === Number(id)) : null;
        closeModal();
        await openTodoForm(cur || null);
        toast('草稿已丢弃', 'ok');
        break;
      }
      /* v4.16.0 需求 5：勾选项。
         旧版在 textarea 上按光标切行；现在内容区的真身在 contenteditable 里，
         统一改成「读 → 改 Markdown → 写回编辑区并落到行尾」，行为可预期：
         新勾选项永远接在最后一条**未勾选**项之后（与"勾完自动下沉"配套）。 */
      case 'rec-check-insert': {
        const lay = $('#modal-layer');
        const ta = lay && lay.querySelector('[data-mk="content"]');
        const ed = lay && lay.querySelector('#rec-editor');
        if (!ta) break;
        recSyncContent();                       // 别丢最后一次输入
        const lines = String(ta.value || '').split('\n');
        let lastOpen = -1;
        lines.forEach((l, k) => { if (/^☐ /.test(l)) lastOpen = k; });
        if (lastOpen >= 0) lines.splice(lastOpen + 1, 0, '☐ ');
        else if (lines.length === 1 && !lines[0].trim()) lines[0] = '☐ ';
        else lines.push('☐ ');
        ta.value = lines.join('\n');
        if (ed) {
          ed.innerHTML = recMdToEditorHtml(ta.value);
          // 光标落到新加的勾选框后面，接着打字就是这条的内容
          const blocks = ed.querySelectorAll('div');
          const last = blocks[blocks.length - 1];
          if (last) {
            const r = document.createRange();
            r.selectNodeContents(last);
            r.collapse(false);
            const sel = window.getSelection && window.getSelection();
            if (sel) { sel.removeAllRanges(); sel.addRange(r); }
            if (typeof last.scrollIntoView === 'function') last.scrollIntoView({ block: 'nearest' });
          }
          if (typeof ed.focus === 'function') ed.focus();
        }
        scheduleRecordDraft();
        break;
      }
      /* v4.16.0 需求 4：工具栏只剩「序号列表」一种格式动作（图片 / 勾选框走各自入口）。
         用 execCommand 而不是自己实现选区 —— 它仍然是唯一「在所有浏览器里
         都能正确处理选区」的接口（已废弃但未移除）。jsdom 里没有 execCommand，
         那就只提示一句，不影响别的功能。 */
      case 'rec-fmt': {
        const lay = $('#modal-layer');
        const ed = lay && lay.querySelector('#rec-editor');
        if (!ed) break;
        const fmt = String(el.dataset.fmt || '');
        if (fmt !== 'insertOrderedList') break;   // 其余富文本格式已下线
        if (typeof document.execCommand !== 'function') {
          toast('当前环境不支持列表编辑', 'err');
          break;
        }
        if (typeof ed.focus === 'function') ed.focus();
        document.execCommand(fmt, false, null);
        recSyncContent();
        scheduleRecordDraft();
        break;
      }
      /* v4.16.0 需求 4：往正文里插一张图片 —— 打开选图框，真正的上传与插入
         在下面的 rec-inline-file change 处理里做。 */
      case 'rec-img-insert': {
        const lay = $('#modal-layer');
        const inp = lay && lay.querySelector('#rec-inline-file');
        if (inp && typeof inp.click === 'function') inp.click();
        break;
      }
      case 'records-unlock': await unlockRecords(); break;
      case 'record-lock': openRecordLockForm(); break;
      /* v2.0.0 需求 7：个人通知设置（所有人都能进） */
      /* v4.13.0（问题 9）：同一个入口，按角色给不同的弹窗 ——
         管理员改的是全家默认（原来那块独立的「家庭默认」表单已撤掉），
         成员改的是自己那份（跟随管理员 / 开启 / 关闭）。 */
      case 'prefs-open': {
        const which = el.dataset.which === 'notify' ? 'notify' : 'remind';
        if (state.me && state.me.is_admin) {
          if (which === 'notify') openAdminNotifyForm(); else openAdminRemindForm();
        } else {
          prefsDraft = null;
          openPrefsForm();
        }
        break;
      }
      case 'admin-msg-save': await saveAdminMsgForm(el.dataset.which === 'notify' ? 'notify' : 'remind'); break;
      /* v4.21.0 需求 1：消息模板逐条保存 / 恢复默认（三个板块共用同一套动作） */
      case 'msg-tpl-save': await saveMsgTpl(el.dataset.key || ''); break;
      case 'msg-tpl-reset': await resetMsgTpl(el.dataset.key || ''); break;
      case 'prefs-cancel': closePrefsForm(); break;
      case 'prefs-save': await savePrefs(); break;
      case 'prefs-clear-quiet': {
        const layer = $('#modal-layer');
        if (layer) {
          const a = layer.querySelector(`input[data-pref="${el.dataset.sk}"]`);
          const b = layer.querySelector(`input[data-pref="${el.dataset.ek}"]`);
          if (a) a.value = '';
          if (b) b.value = '';
        }
        if (prefsDraft) { prefsDraft[el.dataset.sk] = ''; prefsDraft[el.dataset.ek] = ''; }
        toast('已清空，点保存后生效', 'ok');
        break;
      }
      case 'prefs-kinds-follow': {
        if (prefsDraft) prefsDraft.notify_kinds = '';
        openPrefsForm();
        break;
      }
      /* 「自己指定」：从管理员当前那份名单起步（见 openPrefsForm 里 kindsStart 的注释）。
         ★ 没有这个入口的话，「通知内容」会永远停在「跟随管理员」上 ——
         那几个勾选框只在「自己指定」状态下才渲染，用户根本点不到，
         等于「不能自定义通知内容」，与需求 7 正面冲突。 */
      case 'prefs-kinds-pick': {
        if (prefsDraft) {
          const g = state.prefsGlobal || {};
          prefsDraft.notify_kinds = String(g.notifyKinds || '').trim()
            || Object.keys(NOTIFY_KIND_CN).join(',');
        }
        openPrefsForm();
        break;
      }
      case 'notify-email': openNotifyEmailForm(); break;
      /* v4.7.0 需求 2：推送方式（邮件 / 企业微信 / 两者）。
         保存分支在下方主 switch（与 notify-email-save 放在一起），这里只开弹窗 ——
         同一个 case 写两遍会让前一处变成死代码。 */
      case 'push-channel': openPushChannelForm(); break;
      /* v4.11.0：换主题。乐观更新在 pickTheme 里，这里只负责触发。 */
      case 'theme-pick': await pickTheme(el.dataset.theme); break;
      case 'admin-settings':
        // 先拉一次设置：提醒运行状态是「上次扫描」的快照，打开时取最新的才有诊断价值
        await refreshSettings();
        openAdminSettings();
        break;
      /* v4.5.0 需求 5：企业微信接入 */
      case 'wecom-settings':
        await refreshWecom();
        openWecomForm();
        break;
      case 'wecom-save': await saveWecom(); break;
      case 'wecom-test': await testWecom(); break;
      /* ── v6.0.1：动态详情（页内一屏）──────────────────────────
         打开时把评论块默认展开、记住列表滚动位置；返回时还原。
         评论 / 点赞都走 render()，而 testimonial 详情就在 render 的重绘范围内，
         所以数字与列表永远同步（弹窗方案在这里会停在旧数据上）。 */
      case 'post-open': {
        const pid = Number(el.dataset.id) || 0;
        if (!pid) break;
        const sc = $('#main');
        if (sc) state.feedScroll = sc.scrollTop;
        state.postMenu = 0;
        state.postOpen = Object.assign({}, state.postOpen, {
          [pid]: Object.assign({}, state.postOpen[pid], { comments: true }),
        });
        state.postViewId = pid;
        withViewTransition(() => render());
        if (sc) sc.scrollTop = 0;
        break;
      }
      case 'post-close': {
        state.postViewId = 0;
        state.postMenu = 0;
        render();
        const sc = $('#main');
        if (sc) sc.scrollTop = Number(state.feedScroll) || 0;
        break;
      }
      case 'rec-close': closeRecordView(); break;
      case 'rec-open': {
        // 先看，不直接进编辑态；要点「编辑」才进表单，避免手滑改到重要信息
        const r = state.records.find((x) => x.id === id);
        if (r) openRecordView(r.id);
        break;
      }
      case 'rec-edit': {
        const r = state.records.find((x) => x.id === id);
        if (!r) break;
        closeModal();
        openRecordForm(r);   // 编辑表单仍然是弹窗（填完就关，不占一屏）
        break;
      }
      case 'rec-pin-toggle': toggleRecordPinned(id); break;
      case 'rec-cat':
        /* v6.0.2：点任一真实分类都回到「当前」—— 归档是分类行里的一枚，
           点了别的分类就该退出归档，否则会看到「归档 ∩ 某分类」这种交不出结果的组合。 */
        state.recCategory = el.dataset.cat;
        if (state.recShowArchived) {
          state.recShowArchived = false;
          refreshRecords().catch((err) => toast(err.message || '记录本加载失败', 'err'));
        } else { render(); }
        break;
      /* v6.0.2：分类行末尾那枚「归档」—— 固定分类，不可改名、不可长按删除。 */

      case 'rec-arch-chip':
        if (!state.recShowArchived) {
          state.recShowArchived = true;
          state.recCategory = '全部';
          refreshRecords().catch((err) => toast(err.message || '记录本加载失败', 'err'));
        }
        break;
      case 'rec-check-item': {
        const r = state.records.find((x) => x.id === id);
        if (!r) break;
        const lines = String(r.content || '').split('\n');
        const i = Number(el.dataset.line);
        const line = lines[i];
        if (line == null) break;
        const m = /^([☐☑]) (.*)$/.exec(line);
        if (!m) break;
        lines[i] = `${m[1] === '☑' ? '☐' : '☑'} ${m[2]}`;
        /* v4.12.0 需求：勾选完成后自动沉到「未勾选项之后」。
           清单的阅读顺序应该是「还要做的在上、做完的在下」—— 否则勾完一条它就原地卡在
           第一屏，越往后越得翻着找。做法是**只重排 checkbox 占的那些位置**，
           普通文本行一概不动（用户排好的段落顺序不能被悄悄改掉）。 */
        const slots = [];
        lines.forEach((l, k) => { if (/^[☐☑] /.test(l)) slots.push(k); });
        const boxes = slots.map((k) => lines[k]);
        const sorted = boxes.filter((l) => l.startsWith('☐ ')).concat(boxes.filter((l) => l.startsWith('☑ ')));
        slots.forEach((k, n) => { lines[k] = sorted[n]; });
        const newContent = lines.join('\n');
        try {
          const out = await api('/api/records/' + id, { method: 'PATCH', body: { content: newContent } });
          r.content = out.record.content;
          render();
          recRefreshView();      // 勾选是在查看页里点的，查看页也要跟着变
        } catch (err) { toast(err.message, 'err'); }
        break;
      }
      case 'rec-save': await saveRecord(id || null); break;
      case 'rec-delete': {
        if (!window.confirm('确定删除这条记录吗？删除后无法恢复。')) return;
        try {
          await api('/api/records/' + id, { method: 'DELETE' });
          /* v4.28.15：记录没了，它的编辑草稿也作废（并挡住 closeModal 的补存） */
          const lay = $('#modal-layer');
          if (lay) lay.dataset.recCommitted = '1';
          dropDraft(editDraftKey('record', id));
          closeModal();
          if (Number(recViewId) === Number(id)) recViewId = null;   // v6.0.1：详情页跟着关掉
          await refreshRecords();
          toast('已删除', 'ok');
        } catch (err) { toast(err.message, 'err'); }
        break;
      }

      /* 我的 */
      /* v2.0.0 家庭记账 */
      /* v6.0.2：点本月支出金额 → 升起本月明细抽屉。
         第一次打开时才拉明细，平时不占一个请求。 */
      case 'bill-open-sheet': {
        /* v6.8.0 需求 4：从金额进来永远是「本月明细」全量 —— 之前关抽屉时
           刻意留着分类，于是点过 top 分类后再点金额还是那一类，看起来像卡住了。
           搜索词仍留着（那是用户当下在查的东西），只重置分类。 */
        const hadCat = !!state.billCategory && state.billCategory !== '全部';
        const hadPerson = Number(state.billPerson) > 0;
        state.billCategory = '全部';
        state.billSheetOpen = true;
        state.billPerson = 0;
        if (!state.billListLoaded || hadCat || hadPerson) await refreshBillList();
        render();
        break;
      }
      /* v6.6.0 需求 3：点本月卡的某条 top 分类 = 直接看这一类这个月的账。
         只带筛选条件，不回改「全家 / 我的」—— 上面那对切换是口径，这里是钻取。 */
      case 'bill-cat-open': {
        state.billCategory = el.dataset.cat || '全部';
        /* 从汇总卡钻取的是该分类的「全部成员」总额 —— 清掉上一次按人筛选，避免看起来像没数据 */
        state.billPerson = 0;
        state.billSheetOpen = true;
        await refreshBillList();
        render();
        break;
      }
      /* v6.0.2：点遮罩 / 右上角 ✕ 关掉抽屉。
         ★ 关掉时不清分类与搜索词：下次打开还是刚才看的那一类，不用重新选一遍。 */
      case 'bill-sheet-close': {
        state.billSheetOpen = false;
        render();
        break;
      }
      /* v6.0.2：顶部菜单条那颗放大镜 —— 搜的就是当前页签的内容。
         已展开时再点一下 = 收起并清空（与原来各页放大镜的手感一致）。
         ★ 记账页的搜索框在明细抽屉里：点这里先把抽屉升起来，再展开输入框。 */
      case 'app-search': {
        const cfg = APP_SEARCH[state.tab];
        if (!cfg) break;
        /* 停在详情页时先退回列表 —— 详情里没有地方摆搜索框 */
        state.postViewId = 0;
        recViewId = null;
        const open = !!state[cfg.flag] || !!String(state[cfg.query] || '').trim();
        if (open) {
          collapseAppSearch();
        } else {
          state[cfg.flag] = true;
          if (state.tab === 'bills' && !state.billSheetOpen) {
            state.billSheetOpen = true;
            if (!state.billListLoaded) await refreshBillList();
          }
          render();
          setTimeout(() => {
            const inp = document.querySelector('[data-act="' + cfg.input + '"]');
            if (inp) inp.focus();
          }, 30);
        }
        break;
      }
      /* v4.15.0 需求 2：原来「设置」页签的三块折叠已搬进「我的」，
         `bill-set-toggle` 这个动作随之删除（折叠改由 meFold 统一负责）。 */
      /* v4.12.0 需求 7：从下拉里给某个分类加预算 */
      case 'bill-budget-pick':
        state.billBudgetPick = el.value || '';
        render();
        break;
      /* v4.12.0 需求 5：是否附带待办（默认勾选） */
      case 'bill-attach-todo': {
        try {
          await api('/api/bills/settings', { method: 'POST', body: { attachTodo: !!el.checked } });
          await refreshBills();
          render();
          paintBillPushForm();
          toast(el.checked ? '日报 / 月报会附带待办' : '日报 / 月报不再附带待办', 'ok');
        } catch (err) { toast(err.message, 'err'); render(); }
        break;
      }
      case 'bill-scope': {
        const b = e.target.closest('[data-scope]');
        if (b) {
          state.billScope = b.dataset.scope === 'mine' ? 'mine' : String(b.dataset.scope || 'mine');
          /* v5.6.2：换了口径（我的 / 某个账本），按人筛选跟着清空 */
          state.billPerson = 0;
          await refreshBillList();
          render();
        }
        break;
      }
      case 'bill-ledger-new': openBillLedgerForm(0); break;
      case 'bill-ledger-edit': openBillLedgerForm(Number(el.dataset.id) || 0); break;
      case 'bill-ledger-del': await deleteBillLedger(Number(el.dataset.id) || 0); break;
      case 'bill-ledger-save': await saveBillLedger(Number(el.dataset.id) || 0); break;
      case 'bill-cat':
        state.billCategory = el.dataset.cat || '全部';
        await refreshBillList();
        render();
        break;
      /* v5.6.2 需求 1：明细抽屉按人筛选（与分类可叠加；0 = 全部成员） */
      case 'bill-person': {
        const uid = Number(el.dataset.uid) || 0;
        if ((Number(state.billPerson) || 0) === uid) break;
        state.billPerson = uid;
        await refreshBillList();
        render();
        break;
      }
      case 'bill-q-clear':
        clearSearchInput('bill-query');
        state.billQuery = '';
        await refreshBillList();
        render();
        break;
      case 'bill-send': {
        const inp = document.querySelector('[data-act="bill-text"]');
        await billSendText(inp ? inp.value : '');
        break;
      }
      case 'bill-quick': {
        const inp = document.querySelector('[data-act="bill-text"]');
        if (inp) { inp.value = el.dataset.text || ''; inp.focus(); }
        break;
      }
      case 'bill-ocr': startBillOcr(); break;
      // v2.0.2 只记支出：弹窗里的「支出/收入」切换已随收入功能一起下线
      case 'bill-draft-cancel': state.billOcrDraft = null; state.billOcrItems = null; closeModal(); break;
      case 'bill-draft-save': await saveBillDraft(); break;
      case 'bill-ocr-items-save': await saveBillOcrItems(); break;
      /* v4.1.0 需求 1：识别结果一键存为草稿（多条弹窗整批 / 单条弹窗一条） */
      case 'bill-ocr-items-draft': saveBillOcrItemsAsDrafts(); break;
      case 'bill-draft-keep': saveOcrSingleAsDraft(); break;
      case 'bill-draft-open': openBillDraft(el.dataset.id); break;
      case 'bill-draft-del':
        removeBillDraft(el.dataset.id);
        render();
        toast('草稿已删除', 'ok');
        break;
      /* v4.9.0 需求 1：微信草稿箱的打开 / 删除 */
      case 'bill-sdraft-open': openBillSdraft(Number(el.dataset.id)); break;
      case 'bill-sdraft-del': {
        if (!window.confirm('确定删除这条微信草稿吗？删除后无法恢复。')) break;
        try {
          await api('/api/bills/drafts/' + Number(el.dataset.id), { method: 'DELETE' });
          state.billServerDrafts = state.billServerDrafts.filter((x) => x.id !== Number(el.dataset.id));
          render();
          toast('草稿已删除', 'ok');
        } catch (err) { toast(err.message || '删除失败', 'err'); }
        break;
      }
      case 'bill-edit': openBillEdit(Number(el.dataset.id)); break;
      case 'bill-del': {
        if (!window.confirm('确定删除这笔账单吗？删除后无法恢复。')) break;
        try {
          await api('/api/bills/' + Number(el.dataset.id), { method: 'DELETE' });
          await reloadBillAll();
          toast('已删除', 'ok');
        } catch (err) { toast(err.message || '删除失败', 'err'); }
        break;
      }
      case 'bill-export': openBillExport(); break;
      case 'bill-export-go': doBillExport(); break;
      case 'bill-cat-add': await addBillCategory(el.dataset.kind); break;
      case 'bill-cat-rules-save': await saveBillCatRules(); break;   // v4.17.0 需求 5
      case 'bill-cat-rules-reset': await resetBillCatRules(); break; // v4.18.0 需求 2：恢复内置默认规则
      /* v6.4.0 需求 3：分类规则的标签墙 —— 切批量编辑 / 删整条 / 删单个词 / 加词 */
      case 'bill-cat-rules-mode': state.catRulesBatch = !state.catRulesBatch; render(); break;
      /* v5.6.3 需求 2：一键分析近 180 天账单 → 未使用分类删除 / 重复备注加入规则 */
      case 'bill-insight-run': await runBillInsight(); break;
      case 'bill-insight-del-cat': await deleteInsightCategory(el.dataset.cat || ''); break;
      case 'bill-insight-add': await addInsightNoteRule(el); break;
      case 'cat-rule-del': {
        const cat = String(el.dataset.cat || '');
        await saveCatRules(catRulesOf().filter((r) => r.cat !== cat), `已删掉「${cat}」这条规则`);
        break;
      }
      case 'cat-kw-del': {
        const cat = String(el.dataset.cat || '');
        const kw = String(el.dataset.kw || '');
        const next = [];
        for (const r of catRulesOf()) {
          if (r.cat !== cat) { next.push({ cat: r.cat, kws: (r.kws || []).slice() }); continue; }
          /* 一个词都不剩的规则不留 —— 服务端会以「至少要写一个关键词」整批拒掉 */
          const kws = (r.kws || []).filter((w) => w !== kw);
          if (kws.length) next.push({ cat: r.cat, kws });
        }
        await saveCatRules(next, `已删掉关键词「${kw}」`);
        break;
      }
      case 'cat-kw-add': await addCatRuleKw(); break;
      case 'bill-cat-del': await delBillCategory(el.dataset.kind, el.dataset.cat); break;
      case 'bill-save-budgets': await saveBillBudgets(); break;
      case 'bill-save-ai': await saveBillAi(); break;
      case 'bill-clear-ai': await clearBillAi(); break;
      /* ★ v4.3.2 需求 1：疑似重复提示条上的两个动作。
         「删掉刚记的这笔」走既有的 DELETE 接口（权限/可见性校验都在服务端），
         删除后连同提示条一起收掉；「保留」只是把提示条收掉，账目一字不动。 */
      case 'bill-dup-del': {
        const id = Number(el.dataset.id);
        try {
          await api('/api/bills/' + id, { method: 'DELETE' });
          toast('已删掉刚记的那笔', 'ok');
        } catch (err) { toast(err.message || '删除失败', 'err'); }
        dropBillDupTip(id);
        await reloadBillAll();
        break;
      }
      case 'bill-dup-ignore': dropBillDupTip(Number(el.dataset.id)); render(); break;
      /* ★ v4.3.2 需求 2：「恢复默认」——把自定义提示词框还原成内置默认模板。
         两点讲究：
           · 只改 DOM 的 value、**不 render()**。render 会按「已保存的配置」重建整个
             设置视图，用户刚在别的参数行里改到一半的内容会被一起冲掉；
             还原提示词是纯界面动作，就地改掉最安全。
           · 必须写 `ta.value`。光改 HTML 属性（attribute）不会反映到用户看到的框里 ——
             `<input>`/`<textarea>` 的实时值是 property，不是 attribute。
         还原后仍需用户点「保存」才落库：这里只是把内容准备好，不替用户做决定。 */
      case 'bill-prompt-reset': {
        const ta = document.querySelector('#modal-layer [data-mk="aiPromptCustom"]')
          || document.querySelector('#main [data-mk="aiPromptCustom"]');
        if (!ta) break;
        ta.value = ta.dataset.def || '';
        toast('已恢复为默认提示词，点「保存」后生效', 'ok');
        break;
      }
      case 'bill-reports-toggle': await toggleBillSetting('reportsEnabled', '日报推送'); break;
      case 'bill-monthly-toggle': await toggleBillSetting('monthlyReport', '月报推送'); break;
      case 'bill-report-test': await testBillReport(); break;
      /* v4.16.0 需求 1：记账推送改成独立弹窗（与待办提醒 / 内容通知一致） */
      case 'bill-push-open': {
        /* v4.25.0 需求 4：成员也能进这个菜单 —— 但只能改「我这一类的推送渠道」，
           报表时间 / 月报 / 附带待办那一堆仍然只有管理员能改。 */
        if (!(state.me && state.me.is_admin)) { openBillChannelForm(); break; }
        try { await refreshBills(); } catch { /* 用现有数据也能开 */ }
        try { await refreshWecom(); } catch { /* 抄送名单读不到就留空 */ }
        openBillPushForm();
        break;
      }
      case 'bill-channel-save': await saveBillChannel(); break;
      case 'bill-report-to-save': break;   // v4.16.0 需求 2：抄送名单已下线（老 client 残留事件，忽略）
      /* v4.13.0 修复（问题 1）：账单推送设置里的「配置」按钮原来只有渲染、没有动作，
         点了完全没反应。现在跳到「我的 → 推送配置」并把它展开、滚到眼前。
         非管理员看不到推送配置，给一句明确的话，别让人以为是按钮坏了。 */
      case 'open-push-config':
      case 'push-hint-goto': await gotoPushConfig(); break;
      /* ═══ v4.0.0 ═══ */
      case 'bill-quick-edit': openBillQuickEditor(); break;
      case 'bill-quick-add': await addBillQuick(); break;
      case 'bill-quick-del': await delBillQuick(el.dataset.text || ''); break;
      case 'bill-quick-reset': await saveBillQuick(DEFAULT_BILL_QUICKS); break;
      case 'bill-report-when': {
        const b = e.target.closest('[data-val]');
        if (b) await saveBillWhen(b.dataset.val === 'same_day' ? 'same_day' : 'next_day');
        break;
      }
      case 'bill-ai-toggle': await toggleAiEnabled(); break;
      /* v4.3.1 需求 6：识别参数区展开 / 收拢（交互参考「周期提醒」，默认收拢） */
      case 'bill-ai-params-toggle': state.billAiParamsOpen = !state.billAiParamsOpen; render(); break;
      /* v4.2.0 需求 3：日志面板要「展开 + 收起」两个按钮（旧名 bill-ai-logs 保留兼容） */
      case 'bill-ai-logs':
      case 'bill-ai-logs-open': await loadAiLogs(); break;
      case 'bill-ai-logs-close': closeAiLogs(); break;
      case 'bill-range-apply': await refreshBills(); render(); break;
      /* v4.15.0 需求 5：「本月」按钮已去掉（默认范围就是本月 1 号到今天，
         想回到本月清空日期即可）—— bill-range-month 这个动作随之下线。 */
      case 'bill-range-clear':
        state.billStatFrom = ''; state.billStatTo = '';
        await refreshBills(); render();
        break;

      /* v5.3.0（M1/P0-2 + P0-6）：落盘备份 / 校验 / 下载 / 按备份恢复 / 归档恢复 */
      case 'backup-run': {
        if (el.disabled) break;
        try {
          el.disabled = true;
          toast('正在备份，请稍候…');
          const out = await api('/api/backup/run', { method: 'POST', body: {} });
          const rec = out && out.backup;
          state.backup = null;
          await refreshBackupInfo();
          render();
          toast(rec ? `备份完成（${backupFmtSize(rec.totalBytes)}）` : '备份完成', 'ok');
        } catch (err) { toast(err.message || '备份失败', 'err'); }
        break;
      }
      case 'backup-verify': {
        const bid = String(el.dataset.id || '');
        try {
          const out = await api('/api/backup/verify/' + encodeURIComponent(bid), { method: 'POST', body: {} });
          await refreshBackupInfo();
          render();
          toast(out && out.ok ? '校验通过：快照完整' : ('校验失败：' + ((out && out.detail) || '未知原因')), out && out.ok ? 'ok' : 'err');
        } catch (err) { toast(err.message || '校验失败', 'err'); }
        break;
      }
      case 'backup-dl-one': {
        /* 直接让浏览器走下载地址（服务端带 Content-Disposition）—— 不经过 JS 的 Blob，大归档不占内存 */
        const bid = String(el.dataset.id || '');
        const a = document.createElement('a');
        a.href = API_BASE + '/api/backup/download/' + encodeURIComponent(bid);
        a.download = 'family-hub-backup-' + bid + '.tar';
        document.body.appendChild(a);
        a.click();
        a.remove();
        toast('已开始下载备份归档', 'ok');
        break;
      }
      case 'backup-restore-id': {
        const bid = String(el.dataset.id || '');
        if (!window.confirm('恢复这份备份会用备份时的数据整体替换当前全部数据（含图片与附件），且无法撤销。\n\n确定继续吗？')) break;
        try {
          const out = await api('/api/backup/restore', { method: 'POST', body: { id: bid } });
          const r = (out && out.restored) || {};
          toast(`恢复完成：事项 ${r.todos || 0} · 动态 ${r.posts || 0} · 评论 ${r.comments || 0} · 记录 ${r.records || 0}`, 'ok');
          window.alert('数据已恢复，需要重新登录。');
          handleLogoutLocally();
        } catch (err) { toast('恢复失败：' + (err.message || ''), 'err'); }
        break;
      }
      case 'backup-restore-tar': $('#restore-tar-file').click(); break;
      /* v5.4.0（M2/P1-4）：分页加载更多（动态 / 服务端搜索 / 记录本 / 待办超上限） */
      case 'posts-more': await loadMorePosts(true); break;
      case 'records-more': await loadMoreRecords(); break;
      case 'todos-more-server': await loadMoreTodos(); break;
      case 'me-logout': {
        if (!window.confirm('确定退出登录吗？')) return;
        try { await api('/api/logout', { method: 'POST' }); } catch { /* 忽略 */ }
        handleLogoutLocally();
        toast('已退出登录', 'ok');
        break;
      }
      case 'me-rename': openRenameForm(); break;
      case 'me-password': openPasswordForm(); break;
      case 'me-username': openUsernameForm(); break;
      case 'member-reset': openResetForm(id, el.dataset.name); break;
      /* v4.28.0：点成员头像 → 查看他的全部可配置参数（仅管理员可见的入口） */
      case 'member-info': await openMemberInfo(id); break;
      /* v5.0.0：停用成员（软删除）。★ 二次确认写清「数据保留、可启用、立即不能登录」，
         不再说「一并删除、不可恢复」——那是旧版硬删除的文案。 */
      case 'member-del': {
        const name = el.dataset.name || '该成员';
        if (!window.confirm(
          `确定停用成员「${name}」吗？\n\n`
          + '该成员会立即退出登录、不能再用原账号登录；\n'
          + '他发布的待办、动态、记录与账单等全部数据都会保留，\n'
          + '你随时可以在这里重新启用他。',
        )) break;
        try {
          await api('/api/members/' + Number(el.dataset.id), { method: 'DELETE' });
          await refreshMembers();
          render();
          toast(`已停用成员「${name}」，数据已保留`, 'ok');
        } catch (err) { toast(err.message || '停用失败', 'err'); }
        break;
      }
      /* v5.0.0：管理员在家庭成员页启用已停用账号。 */
      case 'member-enable': {
        const name = el.dataset.name || '该成员';
        if (!window.confirm(`确定重新启用「${name}」吗？\n\n他将能用原账号密码登录，之前的所有数据原样恢复可见。`)) break;
        try {
          await api(`/api/members/${Number(el.dataset.id)}/enable`, { method: 'POST', body: {} });
          await refreshMembers();
          render();
          toast(`已启用成员「${name}」`, 'ok');
        } catch (err) { toast(err.message || '启用失败', 'err'); }
        break;
      }
      case 'member-lock': openMemberLockForm(id, el.dataset.name, el.dataset.lock === '1'); break;
      /* v6.0.1：关掉弹窗后补一次 render —— 发帖草稿的角标挂在悬浮按钮上，
         不重绘的话「敲了一半就关掉」的角标要等下次数据变化才出现。
         数据没变时 render() 会因指纹一致直接早退，这一步几乎不花代价。 */
      case 'modal-close': closeModal(); render(); break;
      default: break;
    }
  });

  /* 分段控件的选中态
     ★ v5.0.9：待办筛选从 .segmented 换成了 .chip-row（方案 C 的胶囊），
       所以这里两种容器都要认 —— 漏了 .chip-row 会让三个筛选胶囊点了没反应。 */
  document.addEventListener('click', (e) => {
    const seg = e.target.closest('.segmented[data-act], .chip-row[data-act]');
    if (!seg) return;
    const btn = e.target.closest('button');
    if (!btn) return;
    const act = seg.dataset.act;
    $$('button', seg).forEach((b) => b.classList.toggle('on', b === btn));
    /* v5.6.0：记账页的可见范围控件不在弹窗里（挂在 data-vis-host 容器上） */
    const layer = $('#modal-layer') || (seg.closest ? seg.closest('[data-vis-host]') : null);

    if (act === 'vis-pick' && layer) {
      /* v4.28.2：可见范围切换。成员面板跟着显隐；参与人里的不可见成员立刻置灰。
         ★ 不在这里清空已勾的成员：从「指定」切回「全家」再切回来时，
           用户刚才勾的人应该还在（切到全家时服务端会忽略 visibleTo）。 */
      layer.dataset.visibility = btn.dataset.vis === 'private' ? 'private' : 'family';
      const box = layer.querySelector('[data-vis-box]');
      if (box) box.classList.toggle('hidden', layer.dataset.visibility !== 'private');
      syncPartChips(layer);
    }
    /* v4.12.0：「重复」已从按钮组改成弹窗内自己的 <select>，
       它的选中态与副作用（隐藏「标为已完成」）都搬去了 openTodoForm 的 change 监听里，
       这里不再有 repeat-pick 分支。 */
    /* v6.0.2：「当前 / 归档」分段下线，归档改成分类行里的一枚（动作名 rec-arch-chip），
       这里不再有 rec-arch-view 分支。 */
    if (act === 'lock-mode-pick' && layer) {
      layer.dataset.mode = btn.dataset.mode;
      const isCustom = btn.dataset.mode === 'custom';
      const changing = layer.dataset.changing === '1';
      const hint = layer.querySelector('#lock-mode-hint span');
      if (hint) {
        // 只有「首次开启」时那个唯一输入框才兼作新密码，文案得跟着变
        hint.textContent = isCustom ? '设置访问密码（至少 4 位）' : '输入登录密码以确认开启';
      }
      // 「改密码」时选自定义才展开「新访问密码」；改回复用登录密码就把它收起来
      const newPw = layer.querySelector('#lock-new-pw');
      if (newPw) newPw.classList.toggle('hidden', !(changing && isCustom));
    }
    if (act === 'set-register-pick' && layer) {
      layer.dataset.allowRegister = btn.dataset.reg === '1' ? '1' : '0';
      // 分段控件的选中态要就地跟着走（只改 dataset 的话按钮看起来没反应）
      const box = btn.parentElement;
      if (box) box.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b === btn));
    }
    /* v4.12.0：家庭设置弹窗只剩「基础配置」，set-remind-pick / set-notify-pick 两种分段控件
       随「待办提醒 / 内容通知」一起搬去了「我的 → 消息提醒」，那里用的是 <select>，不需要这里处理。 */
    if (act === 'todo-filter') { state.todoFilter = btn.dataset.filter; state.todoShown = state.todoPageSize; render(); }
  });

  /* 输入框：搜索用即时过滤，评论 Enter 发送 */
  document.addEventListener('input', (e) => {
    const t = e.target;
    /* v4.13.0（问题 4）：带 data-autogrow 的多行输入框随内容长高。
       ★ 必须写在下面那个 data-mk 的 early-return 之前 ——
         记录本弹窗里的内容框带的是 data-mk，走不到后面的主体逻辑。 */
    if (t && t.tagName === 'TEXTAREA' && t.dataset && t.dataset.autogrow !== undefined) autoGrow(t);
    // 设置弹窗里的控件带的是 data-mk 而不是 data-act。提前天数 / 默认提醒时间一改，
    // 示例文案就跟着变，管理员不必先保存就能确认「到底哪一天会发出提醒」。
    if (t && t.dataset && t.dataset.mk && t.closest && t.closest('#modal-layer')) {
      /* v4.3.3 需求 6：记录本「新建」弹窗里的标题 / 内容，
         每次输入都排一次自动存草稿（debounce 0.8 秒，不会真的频繁写 localStorage）。
         ★ 必须写在这个 early-return 之前 —— 弹窗里的输入框带的是 data-mk 而不是
         data-act，下面的主体逻辑根本走不到这里（首跑就是因为这个没存上）。 */
      if (recordDraftActive() && (t.dataset.mk === 'title' || t.dataset.mk === 'content')) {
        scheduleRecordDraft();
      }
      return;
    }
    const el = e.target.closest('[data-act]');
    if (!el) return;
    const act = el.dataset.act;
    /* v4.17.0 需求 3：编辑页图片备注 —— 输入即写回 dataset.images，
       绝不触发 render（整页重绘会重建编辑区、丢掉输入光标）。
       老数据是纯字符串路径，第一次写备注时升级成 {src, note}。 */
    if (act === 'rec-img-note') {
      const layer = $('#modal-layer');
      if (!layer) return;
      let imgs = [];
      try { imgs = JSON.parse(layer.dataset.images || '[]'); } catch { /* 忽略 */ }
      const i = Number(el.dataset.i);
      if (imgs[i] != null) {
        const src = recImgSrc(imgs[i]);
        imgs[i] = { src, note: String(el.value || '').trim().slice(0, 60) };
        layer.dataset.images = JSON.stringify(imgs);
        scheduleRecordDraft();
      }
      return;
    }
    if (act === 'todo-search') {
      syncSearchBar(el);
      state.todoQuery = el.value;
      state.todoShown = state.todoPageSize;
      // 搜索时自动展开「周期提醒」：搜到了却还藏在收起状态里，比不能搜更让人困惑
      state.repeatOpen = !!el.value.trim();
      render();
    }
    if (act === 'rec-query') { syncSearchBar(el); state.recQuery = el.value; render(); }
    /* v2.0.0 记账：搜索框 / 统计日期月份。日期与月份用的是 change 事件，
       这里只处理搜索框（边打边筛）。 */
    if (act === 'bill-query') { syncSearchBar(el); state.billQuery = el.value; billQueryDebounced(); }
    /* v2.0.0 需求 4：发帖草稿落到 state 里。
       以前草稿只活在 DOM 的 data-preserve 里，一旦「发帖」面板收起（DOM 里没有这个
       textarea 了），敲了一半的字就没了。写进 state 之后，收起 / 展开 / 切页签
       都不会丢，而且重新展开时是从 state 回填的。 */
    /* v4.3.3 需求 6：这里只改 state 不 render（重绘会打断输入），
       顺带排一次 0.8 秒的自动存草稿 —— 页面被突然刷掉时也不会丢。 */
    if (act === 'compose-text') { state.compose.text = el.value; schedulePostDraft(); }
    if (act === 'compose-tags') { state.compose.tags = el.value; schedulePostDraft(); }
    if (act === 'post-query') {
      syncSearchBar(el);
      state.postQuery = el.value;
      /* v5.4.0（M2/P1-4）：清空时丢掉服务端结果；输入时防抖请求服务端搜索（可搜到更早的动态） */
      if (!state.postQuery.trim()) {
        state.postSearchList = null;
        state.postSearchHasMore = false;
        state.postSearchNextBefore = null;
      }
      render();
      postSearchDebounced();
      // 重新渲染后光标会丢，把焦点与光标还给搜索框，否则连打第二个字就断了
      const box = document.querySelector('[data-act="post-query"]');
      if (box && document.activeElement !== box) {
        box.focus();
        try { box.setSelectionRange(box.value.length, box.value.length); } catch { /* 忽略 */ }
      }
    }
    /* v4.3.3 需求 6：记录本「新建」弹窗里的标题 / 内容 / 自定义分类，
       每次输入都排一次自动存草稿（debounce 0.8 秒，不会真的频繁写 localStorage）。 */
    if (recordDraftActive()) {
      const mk = el.dataset && el.dataset.mk;
      if (mk === 'title' || mk === 'content' || el.id === 'rec-cat-input') scheduleRecordDraft();
    }
  });

  /* 每页条数设置 / 待办时长选择 / 记账统计维度 */
  document.addEventListener('change', async (e) => {
    const el = e.target;
    /* v4.28.3：首选一变，兜底下拉里要把同一条通道摘掉（首选=兜底 等于没兜底） */
    if (el.dataset && el.dataset.act === 'push-primary') {
      syncPushFallbackOptions();
      return;
    }
    if (el.dataset && el.dataset.act === 'todo-page-size') {
      const n = Number(el.value);
      if (PAGE_SIZES.includes(n)) {
        state.todoPageSize = n;
        state.todoShown = n;
        try { localStorage.setItem('fh-todo-page-size', String(n)); } catch { /* 忽略 */ }
        render();
      }
      return;
    }
    /* v2.0.0 记账：统计卡上的日期 / 月份。
       这两个是「按日期/按月」两个视图各自的选择，改动要重新统计一次（服务端算的，
       前端算不出「家庭成员各人」的口径），所以走 refreshBills 而不是本地重算。 */
    if (el.dataset && el.dataset.act === 'bill-date') {
      const v = String(el.value || '');
      if (/^\d{4}-\d{2}-\d{2}$/.test(v)) { state.billDate = v; await refreshBills(); render(); }
      return;
    }
    if (el.dataset && el.dataset.act === 'bill-month') {
      const v = String(el.value || '');
      if (/^\d{4}-\d{2}$/.test(v)) { state.billMonth = v; await refreshBills(); render(); }
      return;
    }
    /* v4.28.10 需求 6：日期框搬到「范围合计」卡的标题行之后，
       改日期就**直接刷新**，不再点「查看」——
       日期就是这个模块的口径，改了口径还不动数据，等于让人多点一次。 */
    if (el.dataset && el.dataset.act === 'bill-stat-from') {
      const v = String(el.value || '');
      if (/^\d{4}-\d{2}-\d{2}$/.test(v)) { state.billStatFrom = v; await refreshBills(); render(); }
      return;
    }
    if (el.dataset && el.dataset.act === 'bill-stat-to') {
      const v = String(el.value || '');
      if (/^\d{4}-\d{2}-\d{2}$/.test(v)) { state.billStatTo = v; await refreshBills(); render(); }
      return;
    }
    // v4.0.0 需求 7：AI 月度额度上限，改完即时落库，失败还原
    if (el.dataset && el.dataset.act === 'bill-ai-limit') {
      await saveAiLimit(el.value, el);
      return;
    }
    // 管理员改推送时间：改完即时落库（不必再点保存），失败要把输入框还原成旧值
    if (el.dataset && el.dataset.act === 'bill-daily-time') {
      const old = (state.billMeta && state.billMeta.reports && state.billMeta.reports.dailyTime) || '21:00';
      const okTime = await saveBillDailyTime(el.value);
      if (!okTime) el.value = old;
      return;
    }
    /* v4.3.1 需求 3：OCR 多条确认里勾选/取消某一条 —— **原地更新**，不重挂弹窗。
       旧实现是「收一遍值 → renderBillOcrItemsModal()」，而 openModal 会先 closeModal
       再新建整个弹窗：弹窗重挂 + 滚动位置回到顶部 + 入场动画重放 —— 用户看到的就是
       「每点一下页面抖一下」。现在只改这一行与底部按钮，输入框的值本来就在 DOM 里，
       保存时 collectOcrItems 照旧收一遍，全程无需刷新即可生效。 */
    if (el.dataset && /^oi-on-/.test(String(el.dataset.mk || ''))) {
      const d = state.billOcrItems;
      if (d) {
        const i = Number(String(el.dataset.mk).slice('oi-on-'.length));
        const row = d.rows[i];
        if (row) row.on = !!el.checked;
        const item = el.closest('.ocr-item');
        if (item) item.classList.toggle('off', !el.checked);
        syncOcrItemsFoot();
      }
      return;
    }
    // 预算输入框不在这里提交：一张卡里十来个输入框，逐字保存会打出一串请求，
    // 由「添加分类」下方的「保存预算」一次性提交（见 saveBillBudgets）。
  });

  /* v2.0.2（需求②）：点「发送 / 快捷例句」不许把输入框的焦点抢走 ——
     手机上焦点一离开输入框，系统键盘就会收起；键盘一收一放又把布局顶一下，
     连续录入时界面就上下跳。mousedown 阶段 preventDefault 是标准做法：
     只阻止「抢焦点」，click 事件照常触发，不影响发送。 */
  document.addEventListener('mousedown', (e) => {
    if (!e.target || !e.target.closest) return;
    if (e.target.closest('[data-act="bill-send"],[data-act="bill-quick"]')) e.preventDefault();
  });

  /* v4.0.0 需求③：键盘弹出时输入框要及时「跟着上移」。
     根因：手机上键盘弹出是带动画的（约 250–300ms），布局视口收缩完成后浏览器
     不一定把焦点元素滚进可视区（尤其 sticky 输入行 + 页面本身已在底部的场景）。
     修法：聚焦记账输入框后等键盘动画结束，再把输入框 scrollIntoView 到屏幕中部，
     同时把聊天流滚到底 —— 输入框永远悬在键盘上沿，不被遮挡。 */
  document.addEventListener('focusin', (e) => {
    const el = e.target;
    if (!el || !el.dataset || el.dataset.act !== 'bill-text') return;
    setTimeout(() => {
      if (!el.isConnected) return;          // 等待期间界面可能重绘，节点已换新就别动旧节点
      // 老浏览器 / jsdom 没有 scrollIntoView：没有就只滚聊天流，不要抛异常
      if (typeof el.scrollIntoView === 'function') {
        try { el.scrollIntoView({ block: 'center', behavior: 'smooth' }); }
        catch { el.scrollIntoView(); }
      }
      const box = document.querySelector('#bill-chat');
      if (box) box.scrollTop = box.scrollHeight;
    }, 300);
  });

  document.addEventListener('keydown', (e) => {
    /* v5.5.0（M3/P2-1）：Ctrl/⌘K 打开命令面板；「/」（非输入态）聚焦当前页搜索 */
    if ((e.ctrlKey || e.metaKey) && !e.altKey && String(e.key || '').toLowerCase() === 'k') {
      e.preventDefault();
      openCommandPalette();
      return;
    }
    if (e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const tg = e.target;
      const tag = tg && tg.tagName ? String(tg.tagName).toLowerCase() : '';
      const editing = tag === 'input' || tag === 'textarea' || tag === 'select' || (tg && tg.isContentEditable);
      if (!editing && state.me) { e.preventDefault(); focusPageSearch(); return; }
    }
    /* v5.5.0（M3/P2-1）：弹窗打开时 Tab / Shift+Tab 在弹窗内循环（焦点陷阱） */
    if (e.key === 'Tab' && document.querySelector('#modal-layer')) {
      const layer = document.querySelector('#modal-layer');
      const f = $$('button:not([disabled]), [href], input:not([type="hidden"]):not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])', layer);
      if (f.length) {
        const first = f[0];
        const last = f[f.length - 1];
        const active = document.activeElement;
        if (e.shiftKey && (active === first || !layer.contains(active))) { e.preventDefault(); if (typeof last.focus === 'function') last.focus(); }
        else if (!e.shiftKey && (active === last || !layer.contains(active))) { e.preventDefault(); if (typeof first.focus === 'function') first.focus(); }
      }
      return;
    }
    // 灯箱开着时：← → 切换上/下一张（多图才生效）
    const lbEl = $('#lightbox');
    if (lbEl && lbEl.classList.contains('show')) {
      if (e.key === 'ArrowLeft') { e.preventDefault(); lbStep(-1); return; }
      if (e.key === 'ArrowRight') { e.preventDefault(); lbStep(1); return; }
    }
    /* v4.28.15：Esc 关掉「右上角小图标说明」。
       ★ 必须写在「Esc 关灯箱」之前 —— 那一句是 `if (Escape) { closeLightbox(); return; }`，
         放后面永远轮不到这里（测试里就是这么红的）。
       ★ 只关这一张：其它表单弹窗里 Esc 会丢掉正在填的内容，
         而这张说明卡是无损的、来得最快的关闭方式。 */
    if (e.key === 'Escape' && document.querySelector('#modal-layer .corner-legend')) {
      closeModal();
      return;
    }
    /* Esc：先关灯箱；没有灯箱则关闭弹窗（closeModal 会把三张表单落成草稿 —— 草稿保留） */
    if (e.key === 'Escape') {
      if (lbEl && lbEl.classList.contains('show')) { closeLightbox(); return; }
      if (document.querySelector('#modal-layer')) { closeModal(); return; }
      return;
    }
    // 记录本内容区：当前行带勾选框时，回车后下一行自动生成勾选框
    if (e.target && e.target.dataset && e.target.dataset.mk === 'content' && e.key === 'Enter' && !e.ctrlKey && !e.metaKey) {
      const ta = e.target;
      const pos = ta.selectionStart;
      const before = ta.value.slice(0, pos);
      const lineStart = before.lastIndexOf('\n') + 1;
      const curLine = before.slice(lineStart);
      if (/^[☐☑] /.test(curLine)) {
        e.preventDefault();
        if (/^[☐☑] ?$/.test(curLine)) {
          // 当前行只有勾选框没内容 → 删掉前缀，退出勾选列表
          ta.value = before.slice(0, lineStart) + ta.value.slice(pos);
          ta.setSelectionRange(lineStart, lineStart);
        } else {
          const ins = '\n☐ ';
          ta.value = before + ins + ta.value.slice(pos);
          const newPos = pos + ins.length;
          ta.setSelectionRange(newPos, newPos);
        }
        ta.dispatchEvent(new Event('input', { bubbles: true }));
        return;
      }
    }
    // 解锁输入框回车 = 解锁
    if (e.target && e.target.id === 'lock-pass' && e.key === 'Enter') {
      e.preventDefault();
      unlockRecords();
      return;
    }
    // v2.0.0 记账：输入框里回车 = 发送（聊天式记账最自然的操作就是回一下）
    if (e.target && e.target.dataset && e.target.dataset.act === 'bill-text' && e.key === 'Enter') {
      e.preventDefault();
      billSendText(e.target.value);
      return;
    }
    const el = e.target.closest ? e.target.closest('[data-act]') : null;
    if (!el) return;
    /* v6.4.0 需求 3：分类规则的加词框，回车即添加（不用先去点按钮） */
    if (e.key === 'Enter' && el.dataset.act === 'cat-kw-text') {
      e.preventDefault();
      addCatRuleKw();
      return;
    }
    if (e.key === 'Enter' && el.dataset.act === 'comment-input') {
      e.preventDefault();
      sendComment(Number(el.dataset.id));
    }
    if (e.key === 'Enter' && el.dataset.act === 'compose-text' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      publishPost();
    }
  });

  /* ═══ v2.0.0：个人通知设置弹窗里的「三态开关」与「通知内容」勾选 ═══
     这两类控件故意不带 data-act —— 它们只在弹窗里存在，而且每点一下就整体重绘弹窗，
     混进主点击分发器会把 60 多个 case 的语义搅乱。 */

  document.addEventListener('click', (e) => {
    const seg = e.target.closest ? e.target.closest('#modal-layer .prefs-tri [data-val]') : null;
    if (!seg) return;
    const wrap = seg.closest('[data-pref]');
    if (!wrap || !prefsDraft) return;
    // ★ 先把刚敲进去的免打扰时间收进草稿再重绘：重绘是用草稿出模板的，
    //   不收的话「填了时间 → 顺手点一下开关」会把刚填的时间吞掉。
    collectPrefsTimes();
    prefsDraft[wrap.dataset.pref] = seg.dataset.val;
    /* 「内容通知」选「开启」= 我要收 → 顺手把「通知内容」从「跟随」推进到「自己指定」，
       否则勾选框不渲染，用户会以为「开了却选不了类型」。 */
    if (wrap.dataset.pref === 'notify_on_change' && seg.dataset.val === '1' && !prefsDraft.notify_kinds) {
      const g = state.prefsGlobal || {};
      prefsDraft.notify_kinds = String(g.notifyKinds || '').trim() || Object.keys(NOTIFY_KIND_CN).join(',');
    }
    openPrefsForm();
  });

  document.addEventListener('change', (e) => {
    const box = e.target;
    if (!box || !box.dataset || box.dataset.pref !== 'kind' || !prefsDraft) return;
    const layer = $('#modal-layer');
    if (!layer) return;
    // 一旦手动勾选过，「跟随管理员」就自动变成「自己指定」——
    // 把当前勾选结果整份存下来（含「一个都不勾 = 明确不要」这种情形）
    const picked = $$('#modal-layer input[data-pref="kind"]').filter((x) => x.checked).map((x) => x.value);
    prefsDraft.notify_kinds = picked.length ? picked.join(',') : 'none';
  });

  /* v4.25.0 需求 4：管理员弹窗里「我自己这一类走哪条通道」的下拉，改完即时落库（个人偏好） */
  document.addEventListener('change', async (e) => {
    const el = e.target;
    if (!el || !el.dataset || el.dataset.act !== 'my-channel') return;
    const key = el.dataset.kind === 'notify' ? 'channel_notify' : 'channel_todo';
    const body = {};
    body[key] = String(el.value || '');
    try {
      const out = await api('/api/prefs', { method: 'POST', body });
      state.prefs = out.prefs || state.prefs;
      toast(el.value ? `已改为「${PUSH_LABEL[el.value]}」` : '已改为跟随推送方式', 'ok');
    } catch (err) { toast(err.message || '保存失败', 'err'); }
  });

  /* v4.25.0 需求 4：管理员「记账推送」弹窗里的渠道下拉即时生效。
     那个弹窗里的开关本来就是「点一下就落库」，没有底部保存按钮 —— 这一项跟着同样的节奏。 */
  document.addEventListener('change', async (e) => {
    const el = e.target;
    if (!el || !el.dataset || el.dataset.act !== 'bill-channel') return;
    const layer = $('#modal-layer');
    if (!layer || layer.dataset.modalKind !== 'bill-push') return;
    const val = String(el.value || '');
    try {
      const out = await api('/api/prefs', { method: 'POST', body: { channel_bill: val } });
      state.prefs = out.prefs || state.prefs;
      toast(val ? `记账推送已改为「${PUSH_LABEL[val]}」` : '记账推送已改为跟随推送方式', 'ok');
    } catch (err) { toast(err.message || '保存失败', 'err'); }
  });

  /* 文件选择 */
  document.addEventListener('change', async (e) => {
    const el = e.target;

    /** 统一的收尾提示：成功几张、失败哪张、为什么 —— 不再一句笼统的「上传失败」。
        全部成功时不弹 toast：进度条自己会显示「完成」，再弹一个是重复噪音。 */
    const report = (r, unit) => {
      if (!r.errors.length) return;
      const head = r.ok ? `${r.ok} ${unit}成功，${r.errors.length} 个失败：` : '上传失败：';
      toast(head + r.errors[0], 'err');
      if (r.errors.length > 1) r.errors.slice(1).forEach((m) => toast(m, 'err'));
    };

    /* v4.3.0 需求 1：模型 ID 改成一个可自由输入的文本框（带 datalist 预设），
       不再有「自定义模型 ID…」下拉项 —— 旧的 prompt 分支与自定义框分支一并移除。 */

    if (el.id === 'compose-file') {
      const files = Array.prototype.slice.call(el.files || []);
      el.value = '';
      if (!files.length) return;
      if (state.compose.images.length + files.length > 9) { toast('最多 9 张图片', 'err'); return; }
      const p = progressPanel(`正在处理 ${files.length} 张图片…`);
      const r = await uploadImages(files, (path) => state.compose.images.push({ path }), (v) => p.set(v));
      if (r.errors.length) p.fail(`${r.ok}/${files.length} 张成功`); else p.done('图片上传完成');
      paintCompose();          // v4.28.9：发帖在弹窗里，改局部刷新
      report(r, '张图片');
    }

    /* v1.9.0：视频不做压缩，原样上传（浏览器端压缩视频不现实，也让画质白丢）。
       上传前先在本地判大小，省得把几十 MB 传上去再被服务端拒回来。
       v2.0.0：视频是唯一「大到能看出等待」的一类，进度条在这里最有价值。 */
    if (el.id === 'compose-video-file') {
      const files = Array.prototype.slice.call(el.files || []);
      el.value = '';
      if (!files.length) return;
      if (state.compose.videos.length + files.length > postVideoMax()) {
        toast(`一条动态最多 ${postVideoMax()} 段视频`, 'err');
        return;
      }
      const p = progressPanel(`正在上传 ${files.length} 段视频…`);
      let ok = 0; const errors = []; const total = files.length;
      for (let i = 0; i < total; i++) {
        const f = files[i];
        if (!looksLikeVideo(f)) { errors.push(`「${f.name || '未命名'}」不是视频，已跳过`); p.set((i + 1) / total); continue; }
        try {
          const up = await uploadVideo(f, (v) => p.set((i + v) / total));
          state.compose.videos.push({ path: up.path, cover: up.cover || '' });
          ok++;
        } catch (err) { errors.push(err && err.message ? err.message : `「${f.name}」上传失败`); }
        p.set((i + 1) / total);
      }
      if (errors.length) p.fail(`${ok}/${total} 段成功`); else p.done('视频上传完成');
      paintCompose();          // v4.28.9：发帖在弹窗里，改局部刷新
      report({ ok, errors }, '段视频');
    }

    if (el.id === 'post-video-file') {
      const files = Array.prototype.slice.call(el.files || []);
      el.value = '';
      if (!files.length) return;
      const layer = $('#modal-layer');
      if (!layer) return;
      let vids = [];
      let covers = {};
      try { vids = JSON.parse(layer.dataset.videos || '[]'); } catch { /* 忽略 */ }
      try { covers = JSON.parse(layer.dataset.videoCovers || '{}'); } catch { /* 忽略 */ }
      if (vids.length + files.length > postVideoMax()) { toast(`最多 ${postVideoMax()} 段视频`, 'err'); return; }
      const p = progressPanel(`正在上传 ${files.length} 段视频…`);
      let ok = 0; const errors = []; const total = files.length;
      for (let i = 0; i < total; i++) {
        const f = files[i];
        if (!looksLikeVideo(f)) { errors.push(`「${f.name || '未命名'}」不是视频，已跳过`); p.set((i + 1) / total); continue; }
        try {
          // v4.6.0：封面跟着视频一起收下；编辑已有动态时也要能把新视频的封面写进去
          const up = await uploadVideo(f, (v) => p.set((i + v) / total));
          vids.push(up.path);
          if (up.cover) covers[up.path] = up.cover;
          ok++;
        } catch (err) { errors.push(err && err.message ? err.message : `「${f.name}」上传失败`); }
        p.set((i + 1) / total);
      }
      layer.dataset.videos = JSON.stringify(vids);
      layer.dataset.videoCovers = JSON.stringify(covers);
      renderPostVideos(vids, covers);
      schedulePostEditDraft();   // v4.28.15：上传完也是一次内容变更（编辑动态的草稿）
      if (errors.length) p.fail(`${ok}/${total} 段成功`); else p.done('视频上传完成');
      report({ ok, errors }, '段视频');
    }

    if (el.id === 'contrib-file') {
      const files = Array.prototype.slice.call(el.files || []);
      el.value = '';
      if (!files.length) return;
      const layer = $('#modal-layer');
      if (!layer) return;
      let imgs = [];
      try { imgs = JSON.parse(layer.dataset.images || '[]'); } catch { /* 忽略 */ }
      if (imgs.length + files.length > 9) { toast('最多 9 张图片', 'err'); return; }
      const p = progressPanel(`正在处理 ${files.length} 张图片…`);
      const r = await uploadImages(files, (path) => imgs.push(path), (v) => p.set(v));
      layer.dataset.images = JSON.stringify(imgs);
      const box = document.querySelector('#contrib-imgs');
      if (box) box.innerHTML = postThumbHtml(imgs, 'contrib-img-del');
      if (r.errors.length) p.fail(`${r.ok}/${files.length} 张成功`); else p.done('图片上传完成');
      report(r, '张图片');
    }

    if (el.id === 'contrib-video-file') {
      const files = Array.prototype.slice.call(el.files || []);
      el.value = '';
      if (!files.length) return;
      const layer = $('#modal-layer');
      if (!layer) return;
      let vids = [];
      let covers = {};
      try { vids = JSON.parse(layer.dataset.videos || '[]'); } catch { /* 忽略 */ }
      try { covers = JSON.parse(layer.dataset.videoCovers || '{}'); } catch { /* 忽略 */ }
      if (vids.length + files.length > postVideoMax()) { toast(`最多 ${postVideoMax()} 段视频`, 'err'); return; }
      const p = progressPanel(`正在上传 ${files.length} 段视频…`);
      let ok = 0; const errors = []; const total = files.length;
      for (let i = 0; i < total; i++) {
        const f = files[i];
        if (!looksLikeVideo(f)) { errors.push(`「${f.name || '未命名'}」不是视频，已跳过`); p.set((i + 1) / total); continue; }
        try {
          // v4.3.3：uploadVideo 返回 { path, cover }；v4.6.0 起封面也存进共创（移动端要 poster）
          const up = await uploadVideo(f, (v) => p.set((i + v) / total));
          vids.push(up.path);
          if (up.cover) covers[up.path] = up.cover;
          ok++;
        } catch (err) { errors.push(err && err.message ? err.message : `「${f.name}」上传失败`); }
        p.set((i + 1) / total);
      }
      layer.dataset.videos = JSON.stringify(vids);
      layer.dataset.videoCovers = JSON.stringify(covers);
      const box = document.querySelector('#contrib-videos');
      if (box) box.innerHTML = videoChipHtml(vids, 'contrib-video-del', '', covers);
      if (errors.length) p.fail(`${ok}/${total} 段成功`); else p.done('视频上传完成');
      report({ ok, errors }, '段视频');
    }

    if (el.id === 'post-file') {
      const files = Array.prototype.slice.call(el.files || []);
      el.value = '';
      if (!files.length) return;
      const layer = $('#modal-layer');
      if (!layer) return;
      let imgs = [];
      try { imgs = JSON.parse(layer.dataset.images || '[]'); } catch { /* 忽略 */ }
      if (imgs.length + files.length > 9) { toast('最多 9 张图片', 'err'); return; }
      const p = progressPanel(`正在处理 ${files.length} 张图片…`);
      const r = await uploadImages(files, (path) => imgs.push(path), (v) => p.set(v));
      layer.dataset.images = JSON.stringify(imgs);
      renderPostThumbs(imgs);
      schedulePostEditDraft();   // v4.28.15：上传完也是一次内容变更（编辑动态的草稿）
      if (r.errors.length) p.fail(`${r.ok}/${files.length} 张成功`); else p.done('图片上传完成');
      report(r, '张图片');
    }

    /* 记录本正文插图（v4.16.0 需求 4）：图片文件走 /api/upload 落在服务器磁盘
       （与动态图片同一套存储与校验），正文里只写 `![图](路径)` 这一个引用 ——
       数据库里的 content 始终是纯文本，绝不存图片字节。 */
    if (el.id === 'rec-inline-file') {
      const file = (el.files || [])[0];
      el.value = '';
      if (!file) return;
      const layer = $('#modal-layer');
      const ed = layer && layer.querySelector('#rec-editor');
      if (!ed) return;
      const p = progressPanel('正在上传图片…');
      try {
        const src = String(await uploadImage(file, (v) => p.set(v)) || '');
        if (!/^\/api\//.test(src)) throw new Error('上传返回的图片地址不合法');
        const img = document.createElement('img');
        img.className = 'rec-img';
        img.src = src;
        img.alt = '图片';
        ed.focus();
        const sel = window.getSelection && window.getSelection();
        let placed = false;
        if (sel && sel.rangeCount) {
          const range = sel.getRangeAt(0);
          range.deleteContents();
          range.insertNode(img);
          range.setStartAfter(img);
          range.collapse(true);
          sel.removeAllRanges();
          sel.addRange(range);
          placed = true;
        }
        if (!placed) ed.appendChild(img);
        p.done('图片已插入正文');
        recSyncContent();
        scheduleRecordDraft();
      } catch (err) {
        p.fail('图片上传失败');
        toast(err && err.message ? err.message : '图片上传失败', 'err');
      }
      return;
    }

    /* v6.8.1 需求 3：记录本只有一个「附件」入口。图片按原来的图片链路上传
       （本地压缩 + /api/upload + {src,note} 形态 + 缩略图备注），其余文件仍走
       /api/upload-file。两个上限各算各的，不再把图片算进 10 个附件里。 */
    if (el.id === 'rec-att-file') {
      const files = Array.prototype.slice.call(el.files || []);
      el.value = '';
      if (!files.length) return;
      const layer = $('#modal-layer');
      if (!layer) return;
      let atts = [];
      let imgs = [];
      try { atts = JSON.parse(layer.dataset.attachments || '[]'); } catch { /* 忽略 */ }
      try { imgs = JSON.parse(layer.dataset.images || '[]'); } catch { /* 忽略 */ }
      const imageFiles = files.filter(looksLikeImage);
      const otherFiles = files.filter((f) => !looksLikeImage(f));
      if (imgs.length + imageFiles.length > 9) { toast('最多 9 张图片', 'err'); return; }
      if (atts.length + otherFiles.length > 10) { toast('最多 10 个附件', 'err'); return; }
      const errors = [];
      let okImg = 0;
      let okAtt = 0;
      let done = 0;
      const total = files.length;
      const p = progressPanel(`正在上传 ${total} 个附件…`);
      for (const f of files) {
        try {
          if (looksLikeImage(f)) {
            const path = await uploadImage(f, (v) => p.set((done + v) / total));
            imgs.push({ src: path, note: '' });   // 备注稍后写在缩略图下方
            okImg++;
          } else {
            atts.push(await uploadAttachment(f, (v) => p.set((done + v) / total)));
            okAtt++;
          }
        } catch (err) { errors.push(err && err.message ? err.message : `「${f.name}」上传失败`); }
        done++;
        p.set(done / total);
      }
      layer.dataset.images = JSON.stringify(imgs);
      layer.dataset.attachments = JSON.stringify(atts);
      renderRecordThumbs(imgs);
      renderRecordAtts(atts);
      scheduleRecordDraft();   // v4.3.3 需求 6
      const ok = okImg + okAtt;
      if (errors.length) p.fail(`${ok}/${total} 个成功`); else p.done('附件上传完成');
      if (!errors.length) toast(`已添加 ${ok} 个附件`, 'ok');
      else {
        toast((ok ? `${ok} 个成功，${errors.length} 个失败：` : '上传失败：') + errors[0], 'err');
        errors.slice(1).forEach((m) => toast(m, 'err'));
      }
    }

    /* v2.0.0：账单截图识别。识别完**只是打开确认弹窗**，入库要用户点「确认记账」。
       v4.3.1 需求 4：① 识别期间按钮变 ⏳ 且禁用，重复提交直接拦掉（连点会各发一次请求，
       耗时与费用都翻倍）；② 进度条带实时秒数与阶段文案 —— 模型侧 5~15s 很正常，
       没有反馈的等待最容易被当成卡死。 */
    if (el.id === 'bill-ocr-file') {
      const file = (el.files || [])[0];
      el.value = '';
      if (!file) return;
      if (!looksLikeImage(file)) { toast('请选择一张账单截图', 'err'); return; }
      if (state.billOcrBusy) { toast('上一张还在识别中，请稍等', 'err'); return; }
      state.billOcrBusy = true;
      render();
      const p = progressPanel('正在压缩图片…', { tick: true });
      try {
        const raw = await readAsDataUrl(file);
        const dataUrl = await prepareOcrImage(file, raw);
        p.label('正在识别截图…');
        const startedAt = Date.now();
        const out = await api('/api/bills/ocr', { method: 'POST', body: { dataUrl } });
        /* v4.25.0 需求 1：把耗时如实显示出来（服务端已经算好 modelMs / totalMs）。
           为什么要显示：识别慢的时候，用户第一反应是「是不是坏了」；
           给出秒数 + 「模型 X 秒」就能分清是模型慢还是网络慢，也知道换模型有没有用。 */
        const secs = ((out.timings && out.timings.totalMs) || (Date.now() - startedAt)) / 1000;
        const secsText = secs >= 1 ? `${secs.toFixed(1)} 秒` : '不到 1 秒';
        p.done(out.cached
          ? `识别完成 · 同一张图刚识别过，直接复用（${secsText}）`
          : `识别完成 · ${secsText}${out.timings && out.timings.modelMs
            ? `（模型 ${(out.timings.modelMs / 1000).toFixed(1)} 秒）` : ''}`);
        appendBillChat(out.chat);   // v4.0.0：额度预警气泡随响应带回，存本地缓存
        if (out.notice) toast(out.notice);
        openBillOcrConfirm(out);
        // 额度用掉了 1 次，界面上的计数要立刻跟着变
        await refreshBills();
      } catch (err) {
        p.fail(err.message || '识别失败');
        toast(err.message || '识别失败', 'err');
        await refreshBills();
      } finally {
        state.billOcrBusy = false;
        render();
      }
    }

    if (el.id === 'avatar-file') {
      const file = (el.files || [])[0];
      el.value = '';
      if (!file) return;
      /* v4.28.10：选图只做预览，点「保存」才上传 */
      const layer = $('#modal-layer');
      try {
        const dataUrl = await prepareAvatarFile(file);
        if (!layer) return;
        layer.dataset.pendingAvatar = dataUrl;
        const pv = layer.querySelector('.avatar-preview');
        if (pv) pv.innerHTML = `<img class="avatar me-avatar" src="${esc(dataUrl)}" alt="头像预览">`;
        const btn = layer.querySelector('[data-act="avatar-save"]');
        if (btn) btn.disabled = false;
        toast('已选择图片，点「保存」后生效', 'ok');
      } catch (err) { toast(err.message || '这张图片读不出来', 'err'); }
    }

    if (el.id === 'restore-tar-file') {
      const file = (el.files || [])[0];
      el.value = '';
      if (!file) return;
      if (!window.confirm('恢复会用备份归档整体替换当前全部数据，且无法撤销。确定继续吗？')) return;
      try {
        toast('正在上传并恢复，请稍候…');
        const res = await fetch(API_BASE + '/api/backup/restore-upload', {
          method: 'POST', credentials: 'same-origin',
          headers: { 'Content-Type': 'application/x-tar' },
          body: file,
        });
        let out = null;
        try { out = await res.json(); } catch { out = null; }
        if (!res.ok) throw new Error((out && out.error) || `恢复失败（${res.status}）`);
        const r = (out && out.restored) || {};
        toast(`恢复完成：事项 ${r.todos || 0} · 动态 ${r.posts || 0} · 评论 ${r.comments || 0} · 记录 ${r.records || 0}`, 'ok');
        window.alert('数据已恢复，需要重新登录。');
        handleLogoutLocally();
      } catch (err) { toast('恢复失败：' + (err.message || ''), 'err'); }
    }
  });

  /* ═══ 动态相关动作 ═══════════════════════════════════════ */

  /**
   * 发布后清空输入框。
   * 注意：渲染用的是 innerHTML 整体替换 + 「输入态保护」会把旧值还原回来，
   * 所以必须在新 DOM 生成之后显式清空，否则会出现「发布成功但文字还在框里」。
   */
  /* 草稿对象只有一个来源：任何「清空草稿」的动作都必须走这里。
     ★ v2.0.0 加「草稿角标」时踩过一次：发布成功后原来是**整体替换** state.compose 的，
     替换出来的对象少了 text / tags 两个字段，而渲染时要读 state.compose.text.trim()
     算角标 → `Cannot read properties of undefined (reading 'trim')`，
     整个动态页白屏（jsdom 里表现为「发布后回显」超时，不报后端错误）。 */
  /* ═══ 草稿（v4.3.3 需求 6）══════════════════════════════

     落在 localStorage，不放服务端：
       草稿是「还没想好要不要发」的半成品，属于个人临时状态 ——
       放服务端要加表、要处理多设备冲突，更要紧的是**草稿不该被家人看到**。
       本地存最贴合语义，也与 v4.1.0 的账单草稿（fh-bill-drafts）同一套心智。

     两层保障：
       ① 手动「存草稿」：用户明确要留着；
       ② 自动保存：输入停顿 0.8 秒、图片/视频增删、页面卸载（beforeunload）各写一次。
          页面异常刷新后重新打开，内容**自动恢复**并给一句提示，不用用户做任何操作。

     ★ 空内容不写草稿（顺手清掉旧的）—— 否则用户清空输入框后，下次打开
       会被一份空草稿「恢复」成展开状态，看起来像界面自己乱动。 */

  const POST_DRAFT_KEY = 'fh-post-draft';
  const REC_DRAFT_KEY = 'fh-record-draft';
  /* ★ 两个定时器要分开：共用一个的话，在记录本里打字会把动态那边还没落盘的
     草稿计时器顶掉（反之亦然），谁先谁后被吞完全看操作顺序。 */
  let postDraftTimer = null;
  let recDraftTimer = null;

  function readDraft(key) {
    try {
      const raw = localStorage.getItem(key);
      if (!raw) return null;
      const d = JSON.parse(raw);
      return d && typeof d === 'object' ? d : null;
    } catch { return null; }
  }
  function writeDraft(key, obj) {
    try { localStorage.setItem(key, JSON.stringify(obj)); } catch { /* 配额满 / 隐私模式：不影响发布 */ }
  }
  function dropDraft(key) {
    try { localStorage.removeItem(key); } catch { /* 忽略 */ }
  }

  const composeDraftPayload = () => ({
    /* ★ uid 必须带上：这是同一台设备上全家共用的浏览器，
       不带 uid 的话换个账号登录会看到上一个人的草稿（草稿不该被家人看到）。 */
    uid: state.me ? Number(state.me.id) || 0 : 0,
    text: String(state.compose.text || ''),
    tags: String(state.compose.tags || ''),
    images: (state.compose.images || []).slice(0, 9),
    videos: (state.compose.videos || []).slice(0, 3),
    visibility: state.compose.visibility || 'family',
    /* v4.28.2：草稿也要记住「指定可见成员」—— 否则半成品被恢复后
       会悄悄变成「全家可见」，那等于把用户明确加过锁的内容放开了。 */
    visibleTo: (state.compose.visibleTo || []).slice(0, 50),
    at: new Date().toISOString(),
  });
  const draftIsEmpty = (d) => !d
    || (!String(d.text || '').trim() && !String(d.tags || '').trim()
      && !(Array.isArray(d.images) ? d.images.length : 0)
      && !(Array.isArray(d.videos) ? d.videos.length : 0));

  function savePostDraftNow() {
    if (postDraftTimer) { clearTimeout(postDraftTimer); postDraftTimer = null; }
    const d = composeDraftPayload();
    if (draftIsEmpty(d)) { dropDraft(POST_DRAFT_KEY); clearDraftHint('post'); return false; }
    writeDraft(POST_DRAFT_KEY, d);
    markDraftSaved('post');
    return true;
  }
  function schedulePostDraft() {
    if (postDraftTimer) clearTimeout(postDraftTimer);
    markDraftPending('post');
    postDraftTimer = setTimeout(() => { postDraftTimer = null; savePostDraftNow(); }, 800);
  }
  /** 清掉某一个草稿提示（丢弃草稿 / 发布成功） */
  function clearDraftHint(kind) {
    const k = draftKeyOf(kind);
    state.draftState = Object.assign({}, state.draftState, { [k]: { pending: false, at: '' } });
    paintDraftHint(k);
  }

  /** 启动时恢复动态草稿。当前已有内容时不覆盖（以免把刚写的东西冲掉）。 */
  function restorePostDraft() {
    const d = readDraft(POST_DRAFT_KEY);
    if (draftIsEmpty(d)) return false;
    /* 别人的草稿直接丢掉（同一台设备换账号登录），不提示、也不恢复 ——
       草稿本来就不该被家人看到。 */
    const myUid = state.me ? Number(state.me.id) || 0 : 0;
    if (d.uid && myUid && Number(d.uid) !== myUid) { dropDraft(POST_DRAFT_KEY); return false; }
    if (!draftIsEmpty(composeDraftPayload())) return false;
    state.compose = {
      images: (Array.isArray(d.images) ? d.images : []).filter((x) => x && x.path),
      videos: (Array.isArray(d.videos) ? d.videos : []).filter((x) => x && x.path),
      visibility: d.visibility === 'private' ? 'private' : 'family',
      visibleTo: (Array.isArray(d.visibleTo) ? d.visibleTo : []).map(Number).filter(Boolean),
      text: String(d.text || ''),
      tags: String(d.tags || ''),
    };
    /* v4.28.9：发帖变成弹窗后，恢复草稿**不再自动弹窗**（一进页面就弹一张表单太打扰）。
       草稿留在 state 里，用户点「✍️ 动态」时看到的就是它，按钮上的角标也还在。 */
    return true;
  }

  /* ═══ v4.28.15 需求 3：待办 / 记录本 / 动态的自动草稿（新建 + 编辑）══════════
     新建态的草稿 v4.3.3 起就有（记录本 / 动态），待办在 v4.28.10 补上。
     这一版把**编辑已有内容**也接上：三处改完 0.8 秒落盘，关弹窗 / 刷新后
     重新打开同一条内容自动恢复，保存或发布成功即清掉。

     ★ 键的分工（编辑态必须按条目分键）：
         新建：fh-todo-draft / fh-record-draft / fh-post-draft（动态走 state.compose）
         编辑：fh-todo-draft-edit-<id> / fh-record-draft-edit-<id> / fh-post-draft-edit-<id>
       共用一把键的话，打开 A 改一半再去编辑 B，两边的半成品会互相顶掉；
       更糟的是「新建」会把别人的半成品当成「上次没写完的新建」带出来。
     ★ 只认自己的草稿（uid）：这台设备是全家共用的浏览器，草稿不该被家人看到。
     ★ 编辑草稿带 baseUpdatedAt：库里那条在草稿之后被别人改过，就不恢复
       —— 宁可少恢复一次，也不要用一份旧副本盖掉家人刚改的内容。
     ★ 编辑态「改回原样就清掉」：与打开表单时的快照一致时顺手删除，
       否则点开再关掉会攒下一份看不出差别的草稿，下次恢复时用户以为界面在乱动。
       （新建态不比对快照：空表单本来就该什么都存不下，非空就是用户在写。） */
  const editDraftKey = (kind, id) => `fh-${kind}-draft-edit-${Number(id) || 0}`;

  /** 弹窗当前处于哪种态（'' = 没有这张表单） */
  function modalDraftMode(modeKey) {
    const layer = $('#modal-layer');
    if (!layer) return '';
    const m = layer.dataset[modeKey] || '';
    return (m === 'new' || m === 'edit') ? m : '';
  }
  /** 内容快照（不含时间戳）：判断「改没改」用 */
  function draftSigOf(payload) {
    if (!payload) return '';
    const copy = Object.assign({}, payload);
    delete copy.at;
    delete copy.baseUpdatedAt;
    try { return JSON.stringify(copy); } catch { return ''; }
  }
  function draftDirty(payload) {
    const layer = $('#modal-layer');
    /* ★ 这张表单本来就是「带着草稿打开的」：用户什么都没改也要把草稿留着 ——
       否则「打开看一眼、关掉」就把上次没保存的内容清掉了，而这正是他要恢复的东西。 */
    if (layer && layer.dataset.draftRestored === '1') return true;
    const base = layer ? String(layer.dataset.draftBase || '') : '';
    return !base || base !== draftSigOf(payload);
  }
  /** 读某一条的编辑草稿（别人的 / 已被别人改过的直接丢掉） */
  function readEditDraft(kind, item) {
    const id = Number(item && item.id) || 0;
    if (!id) return null;
    const key = editDraftKey(kind, id);
    const d = readDraft(key);
    if (!d || typeof d !== 'object') return null;
    const myUid = state.me ? Number(state.me.id) || 0 : 0;
    if (d.uid && myUid && Number(d.uid) !== myUid) { dropDraft(key); return null; }
    const base = String(d.baseUpdatedAt || '');
    const now = String((item && item.updatedAt) || '');
    if (base && now && base !== now) { dropDraft(key); return null; }
    return d;
  }

  /* ── 记录本草稿（新建 + 编辑）────────────────────────────── */
  function recordDraftKey() {
    const layer = $('#modal-layer');
    const mode = modalDraftMode('recMode');
    if (mode === 'new') return REC_DRAFT_KEY;
    if (mode === 'edit') return editDraftKey('record', layer.dataset.recId);
    return '';
  }
  /** 记录本弹窗开着且能存草稿（新建 / 编辑都算）—— 输入事件里用来判断要不要排自动保存 */
  function recordDraftActive() {
    return !!recordDraftKey();
  }

  function recordDraftPayload() {
    const layer = $('#modal-layer');
    if (!layer) return null;
    let images = [];
    let attachments = [];
    try { images = JSON.parse(layer.dataset.images || '[]'); } catch { /* 忽略 */ }
    try { attachments = JSON.parse(layer.dataset.attachments || '[]'); } catch { /* 忽略 */ }
    recSyncContent();          // v4.16.0：先让编辑器内容落到 textarea 上，草稿才不丢最后一次输入
    const vis = visReading(layer);
    const remCb = layer.querySelector('[data-mk="recRemind"]');
    return {
      uid: state.me ? Number(state.me.id) || 0 : 0,
      recId: Number(layer.dataset.recId) || 0,
      /* 打开表单时库里的 updatedAt：恢复前先比对，别人改过就不覆盖（见 readEditDraft） */
      baseUpdatedAt: String(layer.dataset.draftUpdatedAt || ''),
      title: modalValue('title').trim(),
      content: modalValue('content'),
      category: layer.dataset.category || '通用',
      images,
      attachments,
      visibility: vis.visibility,
      visibleTo: vis.visibleTo,
      pinned: layer.dataset.pinned === '1',
      remind: !!(remCb && remCb.checked),
      at: new Date().toISOString(),
    };
  }

  function saveRecordDraftNow() {
    const key = recordDraftKey();
    if (!key) return false;
    if (recDraftTimer) { clearTimeout(recDraftTimer); recDraftTimer = null; }
    const d = recordDraftPayload();
    if (!d) return false;
    /* 什么都没有 = 用户清空了表单，顺手把旧草稿删掉 ——
       否则下次打开会被一份空草稿「恢复」成有条目的样子。 */
    if (!d.title && !String(d.content || '').trim() && !d.images.length && !d.attachments.length) {
      dropDraft(key);
      clearDraftHint('rec');
      return false;
    }
    /* 编辑态：改回原样就不留草稿（新建态不比对，见上面的注释） */
    if (modalDraftMode('recMode') === 'edit' && !draftDirty(d)) {
      dropDraft(key);
      clearDraftHint('rec');
      return false;
    }
    writeDraft(key, d);
    markDraftSaved('rec');
    return true;
  }

  function scheduleRecordDraft() {
    if (!recordDraftKey()) return;
    if (recDraftTimer) clearTimeout(recDraftTimer);
    markDraftPending('rec');
    recDraftTimer = setTimeout(() => { recDraftTimer = null; saveRecordDraftNow(); }, 800);
  }

  /* ── v4.28.10 需求 4：待办草稿（与记录本 / 动态同一套机制；v4.28.15 起编辑态也存）。
     ★ 恢复方式刻意选「当成初值传进模板」而不是「打开后再回填 DOM」：
       后者要在 onMount 里重放 syncRemind / syncRepeatEnd / prior chips，
       任何一处漏了就会「看着是草稿、保存出来的却不是」。 */
  const TODO_DRAFT_KEY = 'fh-todo-draft';
  let todoDraftTimer = null;

  function todoDraftKey() {
    const layer = $('#modal-layer');
    const mode = modalDraftMode('todoMode');
    if (mode === 'new') return TODO_DRAFT_KEY;
    if (mode === 'edit') return editDraftKey('todo', layer.dataset.todoId);
    return '';
  }

  function todoDraftPayload() {
    const layer = $('#modal-layer');
    if (!layer) return null;
    const participants = Array.from(layer.querySelectorAll('#part-chips .chip.on'))
      .map((b) => b.dataset.name);
    const vis = visReading(layer);
    return {
      uid: state.me ? Number(state.me.id) || 0 : 0,
      todoId: Number(layer.dataset.todoId) || 0,
      baseUpdatedAt: String(layer.dataset.draftUpdatedAt || ''),
      title: modalValue('title').trim(),
      note: modalValue('note'),
      date: modalValue('date'),
      startTime: modalValue('startTime'),
      repeat: modalValue('repeat'),
      remindMode: modalValue('remindMode') || 'system',
      advanceValue: Number(modalValue('advanceValue')) || -1,
      advanceUnit: modalValue('advanceUnit') || 'minute',
      urgeMinutes: Number(modalValue('urgeMinutes')) || 0,
      urgeMaxCount: Math.max(0, Math.round(Number(modalValue('urgeMaxCount')) || 0)),
      repeatEndMode: modalValue('repeatEndMode') || 'never',
      repeatEndDate: modalValue('repeatEndDate'),
      repeatEndCount: Math.round(Number(modalValue('repeatEndCount')) || 0),
      /* v4.28.11 需求 3：从记录本带进来的来源也要跟着草稿走，
         否则「恢复了一份带记录本标记的草稿，保存后角标却没了」 */
      recordId: Number(layer.dataset.recordId) || 0,
      /* 一句话 / 详细：新建时默认简洁，但用户可能切到详细填了日期重复。
         不记下来的话，恢复后表单以简洁态打开，一保存这些设置就全丢了。 */
      viewMode: layer.dataset.mode === 'detail' ? 'detail' : 'simple',
      participants,
      visibility: vis.visibility,
      visibleTo: vis.visibleTo,
      at: new Date().toISOString(),
    };
  }

  function saveTodoDraftNow() {
    const key = todoDraftKey();
    if (!key) return false;
    if (todoDraftTimer) { clearTimeout(todoDraftTimer); todoDraftTimer = null; }
    const d = todoDraftPayload();
    if (!d) return false;
    /* 只写了备注、标题还空着也算「正在写」—— 不然边想边写时草稿会时有时无 */
    if (!d.title && !String(d.note || '').trim()) {
      dropDraft(key);
      clearDraftHint('todo');
      return false;
    }
    if (modalDraftMode('todoMode') === 'edit' && !draftDirty(d)) {
      dropDraft(key);
      clearDraftHint('todo');
      return false;
    }
    writeDraft(key, d);
    markDraftSaved('todo');
    return true;
  }

  function scheduleTodoDraft() {
    if (!todoDraftKey()) return;
    if (todoDraftTimer) clearTimeout(todoDraftTimer);
    markDraftPending('todo');
    todoDraftTimer = setTimeout(() => { todoDraftTimer = null; saveTodoDraftNow(); }, 800);
  }

  /** 读「新建待办」草稿：只认自己的（同一台设备换账号登录时，别人的草稿直接丢掉） */
  function readTodoDraft() {
    const d = readDraft(TODO_DRAFT_KEY);
    if (!d || typeof d !== 'object') return null;
    const myUid = state.me ? Number(state.me.id) || 0 : 0;
    if (d.uid && myUid && Number(d.uid) !== myUid) { dropDraft(TODO_DRAFT_KEY); return null; }
    if (!d.title && !String(d.note || '').trim()) return null;
    return d;
  }

  /* ── v4.28.15 需求 3：编辑动态的草稿 ────────────────────────
     动态的「新建」走 state.compose + fh-post-draft（v4.3.3 那套）；
     这里只管**编辑已有动态**这一张表单（openPostForm），按 postId 分键。 */
  let postEditDraftTimer = null;

  function postEditKey() {
    const layer = $('#modal-layer');
    if (modalDraftMode('postMode') !== 'edit') return '';
    return editDraftKey('post', layer.dataset.postId);
  }

  function postEditPayload() {
    const layer = $('#modal-layer');
    if (!layer) return null;
    let images = [];
    let videos = [];
    let videoCovers = {};
    try { images = JSON.parse(layer.dataset.images || '[]'); } catch { /* 忽略 */ }
    try { videos = JSON.parse(layer.dataset.videos || '[]'); } catch { /* 忽略 */ }
    try { videoCovers = JSON.parse(layer.dataset.videoCovers || '{}'); } catch { /* 忽略 */ }
    const vis = visReading(layer);
    return {
      uid: state.me ? Number(state.me.id) || 0 : 0,
      postId: Number(layer.dataset.postId) || 0,
      baseUpdatedAt: String(layer.dataset.draftUpdatedAt || ''),
      content: modalValue('content'),
      tags: modalValue('tags'),
      images,
      videos,
      videoCovers,
      visibility: vis.visibility,
      visibleTo: vis.visibleTo,
      at: new Date().toISOString(),
    };
  }

  function savePostEditDraftNow() {
    const key = postEditKey();
    if (!key) return false;
    if (postEditDraftTimer) { clearTimeout(postEditDraftTimer); postEditDraftTimer = null; }
    const d = postEditPayload();
    if (!d) return false;
    const empty = !String(d.content || '').trim() && !String(d.tags || '').trim()
      && !d.images.length && !d.videos.length;
    if (empty || !draftDirty(d)) {
      dropDraft(key);
      clearDraftHint('pe');
      return false;
    }
    writeDraft(key, d);
    markDraftSaved('pe');
    return true;
  }

  function schedulePostEditDraft() {
    if (!postEditKey()) return;
    if (postEditDraftTimer) clearTimeout(postEditDraftTimer);
    markDraftPending('pe');
    postEditDraftTimer = setTimeout(() => { postEditDraftTimer = null; savePostEditDraftNow(); }, 800);
  }

  /* 页面被关掉 / 刷新（含异常崩溃前的卸载）时再兜一次：
     正常情况下 0.8 秒的 debounce 已经写过了，但「敲完最后一个字立刻关页面」
     是最常见的漏写场景。
     v4.28.15：编辑态的三张表单也在这里补存（原来只有新建态）。 */
  window.addEventListener('beforeunload', (ev) => {
    savePostDraftNow();
    saveRecordDraftNow();
    saveTodoDraftNow();
    savePostEditDraftNow();
    /* v6.8.1 需求 6：边缘划入 / 浏览器后退由上面的 popstate 确认条管；
       直接关标签页、全面屏手势划掉整个浏览器则只有原生 beforeunload 能拦。
       ★ 两种路径别叠成两次确认：应用层放行时 allowLeave=true，这里就不弹。 */
    if (allowLeave) return;
    if (ev) ev.preventDefault();
    if (ev) ev.returnValue = '';
  });

  function resetCompose(visibility) {
    state.compose = {
      images: [],
      videos: [],
      visibility: visibility || state.compose.visibility || 'family',
      visibleTo: [],
      text: '',
      tags: '',
    };
  }

  function clearComposeInputs() {
    const ta = document.querySelector('[data-act="compose-text"]');
    const tg = document.querySelector('[data-act="compose-tags"]');
    if (ta) ta.value = '';
    if (tg) tg.value = '';
  }

  /* v4.13.0（问题 4）：把表情插到光标处（有选区则替换选区）。
     ★ 不 render：面板要一直开着，用户常常连点几个表情；
       写回 state 再排一次草稿保存就够了。 */
  function insertComposeEmoji(ch) {
    const e = String(ch || '');
    if (!e) return;
    const ta = document.querySelector('[data-act="compose-text"]');
    if (!ta) return;
    const start = ta.selectionStart == null ? ta.value.length : ta.selectionStart;
    const end = ta.selectionEnd == null ? start : ta.selectionEnd;
    const next = `${ta.value.slice(0, start)}${e}${ta.value.slice(end)}`;
    ta.value = next;
    state.compose.text = next;
    try {
      ta.focus();
      const at = start + e.length;
      ta.setSelectionRange(at, at);
    } catch { /* 老浏览器忽略 */ }
    autoGrow(ta);
    schedulePostDraft();
  }

  async function publishPost() {
    const layer = $('#modal-layer');
    if (isSubmitting('post-create')) return;      // v5.0.9：连点保护
    const ta = document.querySelector('[data-act="compose-text"]');
    const content = (ta ? ta.value : '').trim();
    const images = state.compose.images.map((i) => i.path);
    const videos = (state.compose.videos || []).map((v) => v.path);
    // v4.3.3 需求 8：视频封面一起提交（没有封面就不传，服务端按空对象处理）
    const videoCovers = coverMapOf(state.compose.videos);
    const tagInput = document.querySelector('[data-act="compose-tags"]');
    const tags = (tagInput ? tagInput.value : '').split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean).slice(0, 10);
    if (!content && !images.length && !videos.length) { toast('写点什么，或选张图片 / 一段视频吧', 'err'); return; }
    /* v4.28.9：发帖搬进弹窗后，可见范围从弹窗里读（与保存记录 / 保存待办同一套 visReading），
       仍然兜底到 state —— 万一哪天又从页面内联调用，不能发成「没有可见性」。 */
    const vis = layer ? visReading(layer) : {
      visibility: state.compose.visibility || 'family',
      visibleTo: (state.compose.visibleTo || []).slice(0, 50),
    };
    try {
      await api('/api/posts', {
        method: 'POST',
        idem: 'post-create',
        body: {
          content, images, videos, tags,
          videoCovers,
          visibility: vis.visibility,
          visibleTo: vis.visibleTo.slice(0, 50),
        },
      });
      /* v4.28.2：发布成功后**回到「全家可见」**，不沿用上一条的可见范围。
         沿用会很危险：上一条若是「指定可见成员」，resetCompose 会把名单清空，
         下一条就变成「private + 空名单 = 仅自己可见」，而按钮只是一行小字的变化，
         用户几乎不会察觉 —— 然后困惑「为什么没人回我」。
         默认值按需求就是全家可见，每次重新确认一次更安全。 */
      resetCompose('family');
      /* v4.3.3 需求 6：发布成功 = 草稿使命完成，删掉本地那份，
         否则下次打开会把刚发出去的内容又「恢复」成一条半成品。 */
      dropDraft(POST_DRAFT_KEY);
      clearDraftHint('post');
      state.draftNotice = '';
      state.composeEmoji = false;
      state.postTag = '';                                // 清掉标签筛选，保证刚发的动态一定能看到
      await refreshPosts();
      clearComposeInputs();
      closeModal();                                      // v4.28.9：发帖是一张表单，发完就关
      toast('已发布', 'ok');
    } catch (err) { toast(err.message, 'err'); }
  }

  /* v4.3.3 需求 1：评论里可插入的表情（零素材依赖 —— 用系统 emoji，
     不存在「贴图包没加载出来」这种失败态，也不会把图片体积算进首屏）。 */
  const COMMENT_EMOJIS = [
    '😀', '😄', '😁', '😊', '🥰', '😍', '🤩', '😘', '😎', '🤗',
    '😌', '😂', '🤣', '😅', '🙂', '😉', '😇', '🥳', '😭', '😢',
    '😤', '😡', '🤔', '😴', '🤤', '🤭', '🙃', '😬', '🤯', '🥺',
    '👍', '👎', '👏', '🙏', '💪', '🤝', '❤️', '💔', '💯', '🎉',
    '🎂', '🌹', '🌟', '🔥', '✨', '☀️', '🌙', '🍚', '🍜', '☕',
    '🎁', '🚗', '🏠', '🐶', '🐱', '🌳',
  ];
  /* v4.13.0（问题 4）：发帖输入框也用同一份表情清单 —— 零素材依赖，
     不会出现「贴图包没加载出来」的失败态，也不占首屏体积。 */
  const COMPOSE_EMOJIS = COMMENT_EMOJIS;

  async function sendComment(postId) {
    const input = document.querySelector(`[data-act="comment-input"][data-id="${postId}"]`);
    if (!input) return;
    /* v5.0.9（第 4 项）：同一条动态下的评论，飞行中不再发第二个请求 */
    const scope = `comment-${postId}`;
    if (isSubmitting(scope)) return;
    const form = input.closest('.comment-form');
    const content = input.value.trim();
    if (!content) return;
    /* v4.3.3 需求 1：回复关系挂在表单的 dataset 上（点「回复」时写入）。
       为什么不用全局 state：评论表单是就地操作的，走 state 会触发一次整块重绘，
       而重绘恰好会打断「正在输入」的输入框（最小重绘也只保护握着焦点的那个节点，
       回复条与面板会跟着一起重建）。 */
    const parentId = Number(form && form.dataset.replyTo) || 0;
    input.value = '';
    if (form) {
      form.dataset.replyTo = '';
      form.dataset.replyName = '';
      const chip = form.querySelector('.reply-chip');
      if (chip) chip.remove();
    }
    try {
      await api('/api/comments', { method: 'POST', body: { postId, content, parentId }, idem: scope });
      await refreshPosts();
    } catch (err) {
      input.value = content;
      toast(err.message, 'err');
    }
  }

  /**
   * 点赞 / 取消赞（v4.3.3 需求 1）。
   * 用接口返回的完整赞列表**局部更新** state 再 render，不整页重拉：
   * 点赞是高频操作，每点一次都拉一遍全量动态会让界面明显卡一下
   * （尤其在 NAS 上，这正是 v4.3.2 花大力气优化掉的体感）。
   */
  async function toggleLike(el) {
    const postId = Number(el.dataset.id);
    const target = el.dataset.target === 'comment' ? 'comment' : 'post';
    const targetId = target === 'comment' ? (Number(el.dataset.tid) || 0) : 0;
    /* v5.5.0（M3/P2-3）：乐观更新 —— 先翻 UI（含赞过的人名单），失败回滚并 toast。
       回包与乐观态一致时不再重绘（避免打断正在输入的评论 / 已打开的回复条）。 */
    const p0 = state.posts.find((x) => x.id === postId);
    if (!p0) return;
    const myName = (state.me && state.me.display_name) || '';
    const addMe = (arr) => (Array.isArray(arr) ? arr.slice() : []).concat(myName ? [{ name: myName, mine: true }] : []);
    const dropMe = (arr) => (Array.isArray(arr) ? arr : []).filter((x) => !(x && x.mine));
    const node = target === 'comment' ? (p0.comments || []).find((x) => x.id === targetId) : p0;
    if (!node) return;
    const snap = { likes: node.likes, likeCount: node.likeCount, liked: node.liked };
    node.liked = !node.liked;
    node.likes = node.liked ? addMe(node.likes) : dropMe(node.likes);
    node.likeCount = Math.max(0, Number(node.likeCount) || 0) + (node.liked ? 1 : -1);
    if (target !== 'comment') state.postMenu = 0;
    render();
    try {
      const r = await api('/api/likes', { method: 'POST', body: { postId, target, targetId } });
      const p = state.posts.find((x) => x.id === postId);
      if (!p) return;
      const cur = target === 'comment' ? (p.comments || []).find((x) => x.id === targetId) : p;
      if (!cur) return;
      const beforeJson = JSON.stringify([cur.liked, cur.likeCount, cur.likes]);
      cur.likes = r.likes;
      cur.likeCount = r.count;
      cur.liked = r.liked;
      if (JSON.stringify([cur.liked, cur.likeCount, cur.likes]) !== beforeJson) render();
    } catch (err) {
      const p = state.posts.find((x) => x.id === postId);
      const cur = p ? (target === 'comment' ? (p.comments || []).find((x) => x.id === targetId) : p) : null;
      if (cur) { cur.likes = snap.likes; cur.likeCount = snap.likeCount; cur.liked = snap.liked; }
      render();
      toast((err && err.message) || '操作失败，已回滚', 'err');
    }
  }

  /* ── 编辑动态（仅发布人） ───────────────────────────────
     权限在服务端硬校验（非作者一律 403），前端只负责不显示入口。 */

  function postThumbHtml(imgs, delAct) {
    const act = delAct || 'post-img-del';
    return imgs.map((src, i) =>
      `<div class="thumb"><img src="${esc(assetUrl(src))}" alt=""><button type="button" data-act="${act}" data-i="${i}">×</button></div>`).join('');
  }

  function renderPostThumbs(imgs) {
    const box = document.querySelector('#post-imgs');
    if (box) box.innerHTML = postThumbHtml(imgs);
  }

  function renderPostVideos(list, covers) {
    const box = document.querySelector('#post-videos');
    if (box) box.innerHTML = videoChipHtml(list, 'post-video-del', '', covers);
  }

  /* ═══ v4.28.9 需求 6：发帖 = 一个「添加待办」式的表单弹窗 ═══════════════
     以前发帖是在动态页里就地展开一块面板：它把整条动态流往下推、搜索与标签被挤走，
     而且「发帖」和「看动态」两件事混在同一屏。现在改成一次性表单：
     点「✍️ 动态」开弹窗，填完发布，关掉就回到列表。
     ★ 数据仍然全部落在 state.compose（草稿机制一个字没改）——
       弹窗只是它的一个视图，关闭不丢内容靠的就是这一点。 */

  function composeThumbsHtml() {
    return (state.compose.images || []).map((im, i) =>
      /* v4.28.12：data-nomenu —— 这张图只用于长按排序。
         v6.4.0 起图片长按一律交回系统浏览器，只有这一处例外：拖拽排序时
         系统菜单弹出来会打断手势，所以 contextmenu 只对 .thumb img[data-nomenu] 吃掉。 */
      `<div class="thumb"><img src="${esc(assetUrl(im.path))}" alt="" data-nomenu="1" data-act="img-view" data-src="${esc(im.path)}"><button type="button" data-act="compose-del" data-i="${i}">×</button></div>`).join('');
  }

  /* ── v4.28.11 需求 2：发帖图片长按 0.4 秒进入拖拽排序 ──────────────────
     为什么不用 HTML5 draggable：移动端根本不触发 dragstart，而且长按会先被
     系统菜单 / 滚动抢走。Pointer Events 全端统一，还能顺手处理「手指移开就取消长按」。
     ★ 数组是唯一真相：拖完从 DOM 顺序重建 state.compose.images，再 paintCompose 重绘。
       绝不能反过来「把 DOM 当数据」——缩略图随时会被整块 innerHTML 换掉。 */
  function bindComposeImgSort(layer) {
    const box = layer.querySelector('#compose-imgs');
    if (!box) return;
    let press = null;          // { el, x, y, timer, dragging, id }
    let skipClick = false;     // 拖完松手会补一个 click，别让它打开灯箱

    const cancelPress = () => {
      if (press && press.timer) clearTimeout(press.timer);
      press = null;
    };

    const beginDrag = () => {
      if (!press) return;
      press.dragging = true;
      /* v6.4.0：项目自己的图片长按菜单已下线（交回系统浏览器），
         这里不再需要去清它的计时器 —— 只保留「起拖就进拖拽态」这一件事。 */
      press.el.classList.add('thumb-drag');
      document.body.classList.add('is-img-drag');
      try { if (navigator.vibrate) navigator.vibrate(10); } catch { /* 忽略 */ }
    };

    const finishDrag = () => {
      if (!press || !press.dragging) { cancelPress(); return; }
      const el = press.el;
      el.classList.remove('thumb-drag');
      el.style.transform = '';
      document.body.classList.remove('is-img-drag');
      skipClick = true;
      setTimeout(() => { skipClick = false; }, 350);
      /* 以 DOM 的最终顺序为准重建数组（Map 保留 path 之外的其他字段） */
      const byPath = new Map((state.compose.images || []).map((x) => [x.path, x]));
      const order = Array.from(box.querySelectorAll('.thumb img'))
        .map((im) => im.getAttribute('data-src'))
        .filter(Boolean);
      press = null;
      if (order.length < 2) return;
      state.compose.images = order.map((p) => byPath.get(p) || { path: p });
      paintCompose();
      schedulePostDraft();
    };

    box.addEventListener('pointerdown', (ev) => {
      if (ev.button != null && ev.button !== 0) return;       // 只认左键 / 单指
      const thumb = ev.target && ev.target.closest ? ev.target.closest('.thumb') : null;
      if (!thumb) return;
      if (ev.target.closest('[data-act="compose-del"]')) return;   // 删除按钮不算
      cancelPress();
      press = {
        el: thumb, x: ev.clientX, y: ev.clientY, dragging: false,
        timer: setTimeout(beginDrag, 400),
      };
    });

    /* move 挂 window：拖到弹窗外面（甚至拖到分隔线外）也要跟手，挂 box 上会断 */
    window.addEventListener('pointermove', (ev) => {
      if (!press) return;
      if (!press.dragging) {
        /* 手指在 0.4 秒内就动了 → 用户是在滑页面，不是要拖图 */
        if (Math.abs(ev.clientX - press.x) > 8 || Math.abs(ev.clientY - press.y) > 8) cancelPress();
        return;
      }
      ev.preventDefault();
      const el = press.el;
      el.style.transform = `translate(${ev.clientX - press.x}px, ${ev.clientY - press.y}px)`;
      /* 找到指针当前压着的那张图 → 换位（其他图自然让位） */
      const others = Array.from(box.querySelectorAll('.thumb')).filter((t) => t !== el);
      const hit = others.find((t) => {
        const r = t.getBoundingClientRect();
        return ev.clientX >= r.left && ev.clientX <= r.right
          && ev.clientY >= r.top && ev.clientY <= r.bottom;
      });
      if (!hit) return;
      const kids = Array.from(box.children);
      const elIdx = kids.indexOf(el);
      const hitIdx = kids.indexOf(hit);
      if (elIdx < 0 || hitIdx < 0 || elIdx === hitIdx) return;
      /* 往右拖就插到目标后面，往左拖就插到目标前面 —— 视觉上就是「换到它那儿」 */
      if (elIdx < hitIdx) box.insertBefore(el, hit.nextSibling);
      else box.insertBefore(el, hit);
    });

    const onUp = (ev) => {
      if (!press) return;
      if (press.dragging && ev && ev.pointerId != null) {
        try { box.releasePointerCapture(ev.pointerId); } catch { /* 没捕获过也没关系 */ }
      }
      finishDrag();
    };
    box.addEventListener('pointerup', onUp);
    box.addEventListener('pointercancel', onUp);
    /* 手指滑出弹窗也要收尾，否则 press 会一直挂着 */
    window.addEventListener('pointerup', onUp);

    /* 拖完那次 click 要吃掉：否则松手就跳进灯箱，排序结果根本看不见 */
    box.addEventListener('click', (ev) => {
      if (skipClick) { ev.stopPropagation(); ev.preventDefault(); }
    }, true);
    /* 右键 / 长按一律吃掉浏览器菜单 —— 这个格子里只有「排序」一种语义。
       不能只在 dragging 时拦：系统菜单在按下约 500ms 就弹，那时拖拽刚起（400ms），
       两者只差 100ms，时序上经常抢在 dragstart 之前。 */
    box.addEventListener('contextmenu', (ev) => ev.preventDefault());
  }

  function composeVideosHtml() {    const vs = state.compose.videos || [];
    return vs.length ? videoChipHtml(vs.map((v) => v.path), 'compose-vdel', '', coverMapOf(vs)) : '';
  }

  function composeEmojiHtml() {
    if (!state.composeEmoji) return '';
    return `<div class="emoji-panel" id="compose-emoji">${COMPOSE_EMOJIS.map((e) =>
      `<button type="button" class="emoji-pick" data-act="compose-emoji-pick" data-emoji="${e}">${e}</button>`).join('')}</div>`;
  }

  /* v6.5.0：编辑动态的表情面板 —— 与发布页共用同一份 COMPOSE_EMOJIS，
     连面板样式都不另写（.emoji-panel）。 */
  function postEditEmojiHtml() {
    if (!state.postEditEmoji) return '';
    return `<div class="emoji-panel" id="post-edit-emoji">${COMPOSE_EMOJIS.map((e) =>
      `<button type="button" class="emoji-pick" data-act="post-edit-emoji-pick" data-emoji="${e}">${e}</button>`).join('')}</div>`;
  }
  function insertPostEditEmoji(ch) {
    const e = String(ch || '');
    if (!e) return;
    const layer = $('#modal-layer');
    const ta = layer && layer.querySelector('[data-mk="content"]');
    if (!ta) return;
    const start = ta.selectionStart == null ? ta.value.length : ta.selectionStart;
    const end = ta.selectionEnd == null ? start : ta.selectionEnd;
    ta.value = `${ta.value.slice(0, start)}${e}${ta.value.slice(end)}`;
    try {
      ta.focus();
      const at = start + e.length;
      ta.setSelectionRange(at, at);
    } catch { /* 老浏览器忽略 */ }
    autoGrow(ta);
    schedulePostEditDraft();
  }

  function composeTagChipsHtml() {
    const tags = allPostTags();
    if (!tags.length) return '';
    const list = String(state.compose.tags || '').split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean);
    return `<div class="tag-pick" id="compose-tag-pick">${tags.map((t) =>
      `<button type="button" class="chip${list.includes(t) ? ' on' : ''}"
               data-act="compose-tag-add" data-tag="${esc(t)}">#${esc(t)}</button>`).join('')}</div>`;
  }

  /** 弹窗内局部重绘（上传完成 / 删图 / 删视频 / 点标签 / 开表情）——
      不能走整页 render()：弹窗不在页签容器里，整页重绘不会碰它。 */
  function paintCompose(layer) {
    const box = layer || $('#modal-layer');
    if (!box) return;
    const ib = box.querySelector('#compose-imgs');
    if (ib) {
      ib.innerHTML = composeThumbsHtml();
      /* data-gal 与缩略图同一份数据 —— 灯箱进去还能左右翻看这一组 */
      ib.dataset.gal = JSON.stringify((state.compose.images || []).map((im) => im.path));
    }
    const vb = box.querySelector('#compose-videos');
    if (vb) vb.innerHTML = composeVideosHtml();
    const eb = box.querySelector('#compose-emoji-box');
    if (eb) eb.innerHTML = composeEmojiHtml();
    const tb = box.querySelector('#compose-tag-pick');
    const next = composeTagChipsHtml();
    if (tb && !next) tb.remove();
    else if (tb) tb.outerHTML = next;
    else if (next) {
      const anchor = box.querySelector('[data-act="compose-tags"]');
      const field = anchor && anchor.closest('label');
      if (field) field.insertAdjacentHTML('afterend', next);
    }
  }

  function openComposeForm() {
    const draftText = String(state.compose.text || '');
    const draftTags = String(state.compose.tags || '');
    openModal({
      title: '发布动态',
      fullscreen: true,
      body: `
        <div class="composer">
        ${state.draftNotice === 'post' ? `<div class="draft-bar">
          <span class="grow">📝 已恢复上次未发布的内容</span>
          <button type="button" class="drop" data-act="draft-drop">丢弃草稿</button>
        </div>` : ''}
        <!-- v4.28.9 需求 7：可见范围不写标题（两个按钮自己说明了在问什么），
             选「指定可见成员」时本人恒选中且不可取消。 -->
        <div class="compose-vis">${visPickHtml(state.compose.visibility, state.compose.visibleTo)}</div>
        <label class="field fld compose-text-field">
          <textarea class="fld-inp" rows="4" maxlength="5000" data-autogrow data-max-h="360"
                    data-act="compose-text" placeholder="记录此刻的生活…">${esc(draftText)}</textarea>
          <span class="flab">记录此刻的生活</span>
        </label>
        <div class="composer-imgs" id="compose-imgs" data-gal="${esc(JSON.stringify((state.compose.images || []).map((im) => im.path)))}">${composeThumbsHtml()}</div>
        <div class="composer-videos" id="compose-videos">${composeVideosHtml()}</div>
        <div id="compose-emoji-box">${composeEmojiHtml()}</div>
        <div class="composer-bar">
          <div class="composer-ops-left">
            <button type="button" class="btn-ghost btn-sm" data-act="compose-pick">＋ 图片</button>
            <button type="button" class="btn-ghost btn-sm" data-act="compose-vpick">＋ 视频</button>
            <button type="button" class="btn-ghost btn-sm${state.composeEmoji ? ' on' : ''}" data-act="compose-emoji">😊 表情</button>
          </div>
          <div class="composer-ops-right">
            <!-- v4.28.10 需求 4：删掉「存草稿」按钮 —— 草稿是自动存的（0.8 秒去抖），
                 这里只留一行保存状态，让人知道「已经帮我存了」。 -->
            <span class="draft-hint hidden" id="post-draft-hint"></span>
          </div>
        </div>
        <label class="field fld">
          <input class="fld-inp" type="text" maxlength="80" data-act="compose-tags"
                 placeholder="添加标签（用空格分隔）" value="${esc(draftTags)}">
          <span class="flab">标签</span>
        </label>
        ${composeTagChipsHtml()}
        <input type="file" accept="image/*" multiple class="hidden" id="compose-file">
        <input type="file" accept="video/*" multiple class="hidden" id="compose-video-file">
        </div>`,
      foot: `
        <div class="spacer"></div>
        <button type="button" class="btn-primary" data-act="compose-publish">发布</button>`,
      onMount: (layer) => {
        layer.dataset.visibility = state.compose.visibility || 'family';
        bindComposeImgSort(layer);      // v4.28.11 需求 2：图片长按拖拽排序
        /* 「指定可见成员」的勾选也要活起来：vis-pick / vis-member 由全局委托改 class，
           这里延后一拍把结果写回 state，关掉弹窗再打开才不会把名单丢掉。 */
        layer.addEventListener('click', (ev) => {
          const t = ev.target;
          if (!t || !t.closest) return;
          if (t.closest('[data-act="vis-pick"]') || t.closest('[data-act="vis-member"]')) {
            setTimeout(() => {
              const r = visReading(layer);
              state.compose.visibility = r.visibility;
              state.compose.visibleTo = r.visibleTo;
            }, 0);
          }
        });
        const ta = layer.querySelector('[data-act="compose-text"]');
        if (ta) setTimeout(() => ta.focus(), 60);
      },
    });
  }

  function openPostForm(post) {
    const p = post;
    /* v4.28.15 需求 3：编辑动态也存草稿。按动态 id 分键，只认自己的、且库里那条
       在这之后没被别人改过（readEditDraft 里比对 baseUpdatedAt）。 */
    const d = readEditDraft('post', p);
    const imgs0 = (d && Array.isArray(d.images)) ? d.images : (p.images || []);
    const vids0 = (d && Array.isArray(d.videos)) ? d.videos : (p.videos || []);
    const covers0 = (d && d.videoCovers && typeof d.videoCovers === 'object')
      ? d.videoCovers : (p.videoCovers || {});
    const content0 = d && d.content != null ? String(d.content) : String(p.content || '');
    const tags0 = d && d.tags != null ? String(d.tags) : (p.tags || []).join(' ');
    const vis0 = d ? (d.visibility === 'private' ? 'private' : 'family') : p.visibility;
    const visTo0 = d && Array.isArray(d.visibleTo)
      ? d.visibleTo.map(Number).filter(Boolean) : (p.visibleTo || []);
    state.postEditEmoji = false;
    openModal({
      title: '编辑动态',
      /* v6.5.0：与发布页同一套版式 —— 连「全屏大面板」这个形态也一致，
         否则一个像表单、一个像浮窗，同一件事两种体感。 */
      fullscreen: true,
      body: `
        ${d ? `<div class="draft-bar">
          <span class="grow">📝 已恢复上次未保存的内容</span>
          <button type="button" class="drop" data-act="post-draft-drop-edit" data-id="${p.id}">丢弃草稿</button>
        </div>` : ''}
        <!-- v6.5.0：编辑页与发布页**同一套版式** —— 可见范围在最上、正文 → 图片 → 视频 →
             表情 → 工具条 → 标签，连类名都沿用 .composer / .composer-bar。
             原来编辑页是「一行一个 field」的竖排表单，同一件事两个样子，改起来两处都得记。
             ★ 钩子一个都没动：data-mk="content" / data-mk="tags" / #post-imgs / #post-file /
               #post-videos / #post-video-file / post-img-add / post-video-add / post-video-del /
               form-tag-add —— 保存与草稿链路照旧。 -->
        <div class="composer">
        <div class="compose-vis">${visPickHtml(vis0, visTo0)}</div>
        <label class="field fld compose-text-field">
          <textarea class="fld-inp" rows="4" maxlength="5000" data-autogrow data-max-h="360"
                    data-mk="content" placeholder="记录此刻的生活…">${esc(content0)}</textarea>
          <span class="flab">记录此刻的生活</span>
        </label>
        <div class="composer-imgs" id="post-imgs">${postThumbHtml(imgs0)}</div>
        <div class="composer-videos" id="post-videos">${videoChipHtml(vids0, 'post-video-del', '', covers0)}</div>
        <div id="post-edit-emoji-box">${postEditEmojiHtml()}</div>
        <div class="composer-bar">
          <div class="composer-ops-left">
            <button type="button" class="btn-ghost btn-sm" data-act="post-img-add">＋ 图片</button>
            <button type="button" class="btn-ghost btn-sm" data-act="post-video-add">＋ 视频</button>
            <button type="button" class="btn-ghost btn-sm${state.postEditEmoji ? ' on' : ''}" data-act="post-edit-emoji">😊 表情</button>
          </div>
          <div class="composer-ops-right">
            <span class="draft-hint hidden" id="post-edit-draft-hint"></span>
          </div>
        </div>
        <label class="field fld">
          <input class="fld-inp" type="text" data-mk="tags" maxlength="80" value="${esc(tags0)}"
                 placeholder="添加标签（用空格分隔）">
          <span class="flab">标签</span>
        </label>
        ${allPostTags().length ? `<div class="tag-pick">${allPostTags().slice(0, 12).map((t) =>
          `<button type="button" class="chip" data-act="form-tag-add" data-tag="${esc(t)}">#${esc(t)}</button>`).join('')}</div>` : ''}
        <input type="file" accept="image/*" multiple class="hidden" id="post-file">
        <input type="file" accept="video/*" multiple class="hidden" id="post-video-file">
        </div>`,
      foot: `
        <div class="spacer"></div>
        <button type="button" class="btn-ghost" data-act="modal-close">取消</button>
        <button type="button" class="btn-primary" data-act="post-save" data-id="${p.id}">保存</button>`,
      onMount: (layer) => {
        layer.dataset.postMode = 'edit';
        layer.dataset.postId = String(p.id);
        layer.dataset.draftUpdatedAt = String(p.updatedAt || '');
        layer.dataset.images = JSON.stringify(imgs0);
        layer.dataset.videos = JSON.stringify(vids0);
        layer.dataset.videoCovers = JSON.stringify(covers0);
        layer.dataset.visibility = vis0;
        if (d) paintDraftHint('pe');
        /* 打开时的样子：编辑态「改回原样」就不留草稿 */
        layer.dataset.draftBase = draftSigOf(postEditPayload());
        if (d) layer.dataset.draftRestored = '1';
        /* 任何改动都排一次自动保存。
           文本 / 标签走 input；可见范围、删图删视频、点选已有标签只改 class 与
           dataset，不触发 input —— 它们在全局委托里执行，所以延后一拍再读，
           否则读到的是「改之前」的 dataset。 */
        layer.addEventListener('input', () => schedulePostEditDraft());
        layer.addEventListener('change', () => schedulePostEditDraft());
        layer.addEventListener('click', (ev) => {
          const t = ev.target;
          if (!t || !t.closest) return;
          if (t.closest('[data-act="vis-pick"]') || t.closest('[data-act="vis-member"]')
            || t.closest('[data-act="post-img-del"]') || t.closest('[data-act="post-video-del"]')
            || t.closest('[data-act="form-tag-add"]')) {
            setTimeout(() => schedulePostEditDraft(), 0);
          }
        });
      },
    });
  }

  async function savePost(id) {
    const layer = $('#modal-layer');
    let images = [];
    let videos = [];
    let videoCovers = {};
    try { images = JSON.parse(layer.dataset.images || '[]'); } catch { /* 忽略 */ }
    try { videos = JSON.parse(layer.dataset.videos || '[]'); } catch { /* 忽略 */ }
    // v4.6.0 需求 4：编辑时新加的视频也要带上封面（服务端会与旧映射合并、并剔除失效项）
    try { videoCovers = JSON.parse(layer.dataset.videoCovers || '{}'); } catch { /* 忽略 */ }
    const body = {
      content: modalValue('content').trim(),
      tags: modalValue('tags').split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean).slice(0, 10),
      images,
      videos,
      videoCovers,
      ...visReading(layer),
    };
    if (!body.content && !images.length && !videos.length) { toast('写点什么，或选张图片 / 一段视频吧', 'err'); return; }
    try {
      await api('/api/posts/' + id, { method: 'PATCH', body });
      /* v4.28.15 需求 3：保存成功 = 这份编辑草稿用完了，删掉；
         postCommitted 让 closeModal 别再把它写回来。 */
      if (layer) layer.dataset.postCommitted = '1';
      dropDraft(editDraftKey('post', id));
      clearDraftHint('pe');
      closeModal();
      await refreshPosts();
      toast('已保存', 'ok');
    } catch (err) { toast(err.message, 'err'); }
  }

  /* ═══ 动态共创（v1.9.0，需求 9） ════════════════════════
     家人对**别人的**动态追加文字 / 图片 / 视频，每条留痕。
     权限由服务端收口（私密动态不可共创、非贡献者不可删），这里只管界面。 */

  /* v4.3.3 需求 5：「一起写」支持编辑已有内容。
     传 contrib 就是编辑，不传就是追加。权限在服务端硬校验（只有作者本人能改），
     前端只负责「不给自己没权限的条目显示编辑按钮」——
     动态作者对别人的补充只有删除权，没有改写权。 */
  function openContribForm(post, contrib) {
    const p = post;
    const c = contrib || null;
    const isEdit = !!c;
    const imgs = isEdit ? (c.images || []) : [];
    const vids = isEdit ? (c.videos || []) : [];
    // v4.6.0 需求 4：共创视频的封面映射（与帖子同一套口径，服务端列名 post_contribs.video_covers）
    const covers = (isEdit && c.videoCovers) ? c.videoCovers : {};
    /* v6.6.0 需求 1：版式与发布页**完全一致** —— 用户的原话是「页面要和发帖页面一样」。
       同一套 .composer：可见范围没有（共创跟随所属动态）、正文 → 图片 → 视频 → 表情 →
       工具条 → 标签，连类名与钩子都沿用发布页那一套。
       ★ 钩子：data-mk="content" / data-mk="tags" / #contrib-imgs / #contrib-videos /
         #contrib-file / #contrib-video-file / contrib-img-add / contrib-video-add。
         上传完成后的局部重绘（见 change 委托里的 #contrib-file 分支）认的就是这两个 id。
       ★ 表情面板复用编辑动态那一套（state.postEditEmoji + #post-edit-emoji-box + 点外收起）。 */
    state.postEditEmoji = false;
    openModal({
      title: isEdit ? '编辑补充内容' : `一起写 · ${p.ownerName}的动态`,
      fullscreen: true,
      body: `
        <div class="composer">
        <label class="field fld compose-text-field">
          <textarea class="fld-inp" rows="4" maxlength="2000" data-autogrow data-max-h="360"
                    data-mk="content" placeholder="补充一段说明、续写、或者加几张照片…">${esc(isEdit ? c.content : '')}</textarea>
          <span class="flab">补充内容</span>
        </label>
        <div class="composer-imgs" id="contrib-imgs">${imgs.length ? postThumbHtml(imgs, 'contrib-img-del') : ''}</div>
        <div class="composer-videos" id="contrib-videos">${vids.length ? videoChipHtml(vids, 'contrib-video-del', '', covers) : ''}</div>
        <div id="post-edit-emoji-box">${postEditEmojiHtml()}</div>
        <div class="composer-bar">
          <div class="composer-ops-left">
            <button type="button" class="btn-ghost btn-sm" data-act="contrib-img-add">＋ 图片</button>
            <button type="button" class="btn-ghost btn-sm" data-act="contrib-video-add">＋ 视频</button>
            <button type="button" class="btn-ghost btn-sm" data-act="post-edit-emoji">😊 表情</button>
          </div>
        </div>
        <label class="field fld">
          <input class="fld-inp" type="text" data-mk="tags" maxlength="80" value=""
                 placeholder="加个标签（用空格分隔）">
          <span class="flab">标签</span>
        </label>
        ${allPostTags().length ? `<div class="tag-pick">${allPostTags().slice(0, 12).map((t) =>
          `<button type="button" class="chip" data-act="form-tag-add" data-tag="${esc(t)}">#${esc(t)}</button>`).join('')}</div>` : ''}
        <input type="file" accept="image/*" multiple class="hidden" id="contrib-file">
        <input type="file" accept="video/*" multiple class="hidden" id="contrib-video-file">
        </div>`,
      foot: `
        <div class="spacer"></div>
        <button type="button" class="btn-primary" data-act="contrib-save" data-id="${p.id}" data-cid="${isEdit ? c.id : ''}">${isEdit ? '保存修改' : '添加'}</button>`,
      onMount: (layer) => {
        layer.dataset.images = JSON.stringify(imgs);
        layer.dataset.videos = JSON.stringify(vids);
        layer.dataset.videoCovers = JSON.stringify(covers);
      },
    });
  }

  async function saveContribution(postId, contribId) {
    const layer = $('#modal-layer');
    if (!layer) return;
    if (isSubmitting('contrib-save')) return;      // v5.0.9：连点保护
    let images = [];
    let videos = [];
    let videoCovers = {};
    try { images = JSON.parse(layer.dataset.images || '[]'); } catch { /* 忽略 */ }
    try { videos = JSON.parse(layer.dataset.videos || '[]'); } catch { /* 忽略 */ }
    try { videoCovers = JSON.parse(layer.dataset.videoCovers || '{}'); } catch { /* 忽略 */ }
    const content = modalValue('content').trim();
    /* v6.6.0 需求 1：一起写加的标签并入主贴（服务端做并集，这里只负责读输入框） */
    const tags = modalValue('tags').split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean).slice(0, 10);
    if (!content && !images.length && !videos.length) { toast('写点什么，或加张图片 / 一段视频吧', 'err'); return; }
    try {
      if (contribId) {
        await api(`/api/contribs/${contribId}`, { method: 'PATCH', body: { content, images, videos, videoCovers, tags }, idem: 'contrib-save' });
        closeModal();
        await refreshPosts();
        toast('已保存修改', 'ok');
        return;
      }
      await api(`/api/posts/${postId}/contrib`, { method: 'POST', body: { content, images, videos, videoCovers, tags }, idem: 'contrib-save' });
      closeModal();
      await refreshPosts();
      toast('已添加，家人都能看到你的补充', 'ok');
    } catch (err) { toast(err.message, 'err'); }
  }

  /* ═══ 记录本表单 ═════════════════════════════════════════ */

  /* 编辑态缩略图。v4.17.0 需求 3：
     ① 图片可点击预览大图（img-view + 组容器 data-gal，旧版点了没反应）；
     ② 每张图下面有一条「备注」输入框 —— 输入即写回 dataset.images，随保存一起落库。 */
  function recThumbHtml(imgs) {
    return imgs.map((im, i) => {
      const src = recImgSrc(im);
      const note = recImgNote(im);
      return `<div class="thumb has-note">`
        + `<img src="${esc(withRecordsKey(assetUrl(src)))}" alt="" data-act="img-view" data-src="${esc(withRecordsKey(src))}" title="点击放大">`
        + `<button type="button" data-act="rec-img-del" data-i="${i}" title="移除">×</button>`
        + `<input type="text" class="thumb-note" data-act="rec-img-note" data-i="${i}" maxlength="60"`
        + ` placeholder="备注…" value="${esc(note)}" title="给这张图写点说明，会显示在查看页图片下方">`
        + `</div>`;
    }).join('');
  }

  function renderRecordThumbs(imgs) {
    const box = document.querySelector('#rec-imgs');
    if (!box) return;
    box.innerHTML = recThumbHtml(imgs);
    /* 灯箱图组要跟着列表走：增删图后重写一次（img-view 翻页看的是它） */
    box.setAttribute('data-gal', JSON.stringify(imgs.map(recImgSrc).map(withRecordsKey)));
  }

  /* ── 记录本附件（v1.5.0） ─────────────────────────────── */

  function recAttHtml(atts) {
    /* v4.28.10 需求 3：没有附件时不再渲染「还没有附件」占位 ——
       一个空的附件区本身就是「还没加附件」，写一行字只是让表单变长。 */
    if (!atts.length) return '';
    return atts.map((a, i) =>
      `<span class="attach-chip" title="${esc(a.name)}">` +
      `${a.cover ? `<img class="att-thumb" src="${esc(withRecordsKey(assetUrl(a.cover)))}" alt="" loading="lazy">` : `<span class="att-ico">${fileIcoHtml(a.name)}</span>`}` +
      `<span class="att-name">${esc(a.name)}</span>` +
      `<span class="att-size">${esc(fmtBytes(a.size))}</span>` +
      `<button type="button" class="att-del" data-act="rec-att-del" data-i="${i}" title="移除">×</button>` +
      '</span>').join('');
  }

  function renderRecordAtts(atts) {
    const box = document.querySelector('#rec-atts');
    if (box) box.innerHTML = recAttHtml(atts);
  }

  function openRecordForm(rec) {
    const isEdit = !!rec;
    /* v4.3.3 需求 6：**新建**时认本地草稿（fh-record-draft）——
       页面异常刷新后重新点「新建」，未保存的内容会自动回来，不用用户做任何操作。
       v4.28.15 需求 3：**编辑**也认，但走另一把键（fh-record-draft-edit-<id>）——
       两把键分开，编辑一条旧记录就不会把它写成「下次新建的草稿」，
       也不会出现「打开 A 改一半、再去编辑 B，两边互相顶掉」。 */
    const draft = isEdit ? null : readDraft(REC_DRAFT_KEY);
    const draftUid = draft ? Number(draft.uid) || 0 : 0;
    const myUid = state.me ? Number(state.me.id) || 0 : 0;
    /* 别人的记录本草稿同样直接丢掉（同一台设备换账号） */
    const draftOwned = !draftUid || !myUid || draftUid === myUid;
    if (draft && !draftOwned) dropDraft(REC_DRAFT_KEY);
    const draftOk = draftOwned && !!draft && (
      String(draft.title || '').trim() || String(draft.content || '').trim()
      || (Array.isArray(draft.images) && draft.images.length)
      || (Array.isArray(draft.attachments) && draft.attachments.length));
    /* 编辑草稿：只认这一条自己的，且库里那条在这之后没被别人改过 */
    const editD = isEdit ? readEditDraft('record', rec) : null;
    /* v5.2.0：在记录本里先点了某个分类、再点「＋」新建 → 这条记录默认归到那个分类。
       只认真实分类：停在「全部」或「归档」时仍按老默认「通用」；
       在别处（首页等）打开新建时不带入，免得带进上次随手点的分类。 */
    const pickedCat = (!isEdit && state.tab === 'records' && !state.recShowArchived
      && state.recCategory && state.recCategory !== '全部'
      && recordCategories().includes(state.recCategory)) ? state.recCategory : '';
    const r = isEdit
      ? (editD ? Object.assign({}, rec, {
        title: String(editD.title || ''),
        content: String(editD.content || ''),
        category: String(editD.category || rec.category || '通用'),
        images: (Array.isArray(editD.images) ? editD.images : []).filter(Boolean),
        attachments: (Array.isArray(editD.attachments) ? editD.attachments : []).filter(Boolean),
        pinned: typeof editD.pinned === 'boolean' ? editD.pinned : !!rec.pinned,
        visibility: editD.visibility === 'private' ? 'private' : 'family',
        visibleTo: (Array.isArray(editD.visibleTo) ? editD.visibleTo : []).map(Number).filter(Boolean),
        remind: typeof editD.remind === 'boolean' ? editD.remind : !!rec.remind,
        _draftRestored: true,
      }) : rec)
      : (draftOk ? {
        title: String(draft.title || ''),
        content: String(draft.content || ''),
        category: pickedCat || String(draft.category || '通用'),
        images: (Array.isArray(draft.images) ? draft.images : []).filter(Boolean),
        attachments: (Array.isArray(draft.attachments) ? draft.attachments : []).filter(Boolean),
        pinned: !!draft.pinned,
        visibility: draft.visibility === 'private' ? 'private' : 'family',
        visibleTo: (Array.isArray(draft.visibleTo) ? draft.visibleTo : []).map(Number).filter(Boolean),
        remind: !!draft.remind,
      } : {
        title: '', content: '', category: pickedCat || '通用', images: [], attachments: [],
        pinned: false, visibility: 'family', visibleTo: [],
      });
    const cats = recordCategories();
    const curCat = r.category || '通用';
    const preset = cats.includes(curCat) ? curCat : '__custom__';
    openModal({
      title: isEdit ? '编辑记录' : '添加记录',
      fullscreen: true,
      body: `
        ${draftOk || editD ? `<div class="draft-bar">
          <span class="grow">📝 已恢复上次未保存的内容</span>
          <button type="button" class="drop" data-act="rec-draft-drop" data-id="${isEdit ? rec.id : ''}">丢弃草稿</button>
        </div>` : ''}
        <!-- v4.14.0 需求 1：「谁能看到」与「提醒」搬到标题上方。
             v4.28.9 需求 7：「谁能看到」这个标题删掉 —— 两个按钮自己说明了在问什么。 -->
        <div class="rec-head-fields">
          <div class="field field-vis">
            ${visPickHtml(r.visibility, r.visibleTo, { locked: isEdit && r.mine === false })}
          </div>
          ${recRemindBlock(r)}
        </div>
        <label class="field fld"><input class="fld-inp" type="text" data-mk="title" maxlength="120" value="${esc(r.title)}" placeholder="例如：户口本存放位置"><span class="flab">标题</span></label>
        <!-- v4.28.9 需求 10：分类与内容的标题 / 括号说明 / 下方提示词全部删除，
             只剩控件本身。分类那排 chip 有选中态，一看就知道能点。 -->
        <div class="field field-bare">
          <div class="chips" id="rec-cats">
            ${cats.map((c) =>
              `<button type="button" class="chip${c === curCat ? ' on' : ''}" data-act="rec-cat-pick" data-cat="${esc(c)}">${esc(c)}</button>`).join('')}
            <button type="button" class="chip${preset === '__custom__' ? ' on' : ''}" data-act="rec-cat-pick" data-cat="__custom__"><span class="ico ico-edit" aria-hidden="true"></span>自定义</button>
          </div>
          <input type="text" id="rec-cat-input" maxlength="20" placeholder="输入新分类，如「家电」「保险」"
                 value="${preset === '__custom__' && curCat !== '通用' ? esc(curCat) : ''}"
                 class="${preset === '__custom__' ? '' : 'hidden'}" style="margin-top:8px">
        </div>
        <div class="field field-bare">
          <!-- ★ v4.16.0 需求 4：正文只保留三种结构化能力 —— 图片 / 勾选框 / 序号列表，
               其余富文本（加粗 / 斜体 / 下划线 / 删除线 / 高亮 / 代码 / 无序列表）全部下线。
               真正的取值仍走下面那个**隐藏的 textarea**（data-mk="content"）：
               保存 / 自动存草稿 / 测试脚本都只认它，编辑区每次输入就把内容同步进去。
               图片不进数据库：文件上传到服务器磁盘（与动态图片同一套存储），
               正文里只写「感叹号 + 方括号 + 圆括号路径」这一个图片引用。 -->
          <div class="rec-editor-bar">
            <button type="button" class="fmt-btn" data-act="rec-img-insert" title="插入一张图片（文件存服务器，正文里只记路径）"><span class="ico ico-image" aria-hidden="true"></span>图片</button>
            <button type="button" class="fmt-btn" data-act="rec-fmt" data-fmt="insertOrderedList" title="序号列表">1. 序号</button>
            <button type="button" class="fmt-btn" data-act="rec-check-insert" title="插入一条勾选项">☐ 勾选框</button>
            <input type="file" accept="image/*" class="hidden" id="rec-inline-file">
          </div>
          <!-- v4.28.10 需求 3：内容框也套上浮动标签（与标题框同一套外观）。
               contenteditable 没有 :placeholder-shown，浮起判据用 :not(:empty)；
               框里空着时 flab 隐藏、:empty::before 显示预置文字，和 input 表现一致。 -->
          <label class="field fld rec-content-field">
            <div id="rec-editor" class="rec-editor-rt" contenteditable="true" role="textbox"
                 aria-multiline="true" data-placeholder="把重要信息写清楚，长期保存"></div>
            <span class="flab">记录内容</span>
          </label>
          <textarea data-mk="content" maxlength="20000" class="rec-editor hidden" aria-hidden="true" tabindex="-1"></textarea>
        </div>
        <!-- v4.28.9 需求 10：图片 / 附件的标题与括号说明删除，
             大小规则直接标在按钮上 —— 规则要在「要按的地方」被读到。 -->
        <div class="field field-bare">
          <div class="composer-imgs" id="rec-imgs" data-gal="${esc(JSON.stringify((r.images || []).map(recImgSrc).map(withRecordsKey)))}">${recThumbHtml(r.images || [])}</div>
        </div>
        <!-- v6.8.1 需求 3：只留一个「附件」入口。选到图片走原来的图片上传/压缩链路，
             缩略图下面还能写备注；其它文件继续走 /api/upload-file。 -->
        <div class="field field-bare">
          <div class="attach-edit-list" id="rec-atts">${recAttHtml(r.attachments || [])}</div>
          <button type="button" class="btn-ghost btn-sm" data-act="rec-att-add" title="图片单个不超过 ${maxImgMb()}MB（自动压缩），其它附件不超过 ${maxFileMb()}MB"><span class="ico ico-paperclip" aria-hidden="true"></span>附件</button>
          <input type="file" multiple class="hidden" id="rec-att-file">
        </div>`,
      foot: `
        ${isEdit ? '<button type="button" class="btn-danger btn-sm" data-act="rec-delete" data-id="' + r.id + '">删除</button>' : ''}
        <div class="spacer"></div>
        <span class="draft-hint hidden" id="rec-draft-hint"></span>
        <button type="button" class="btn-primary" data-act="rec-save" data-id="${isEdit ? r.id : ''}">保存</button>`,
      onMount: (layer) => {
        /* v4.3.3 需求 6：标出这次弹窗是「新建」还是「编辑」——
           v4.28.15 起两种态都自动存草稿，只是键不同（见 recordDraftKey）。 */
        layer.dataset.recMode = isEdit ? 'edit' : 'new';
        layer.dataset.recId = isEdit ? String(r.id) : '';
        /* 打开时库里的版本号：恢复草稿前先比对，别人改过就不覆盖 */
        layer.dataset.draftUpdatedAt = isEdit ? String(r.updatedAt || '') : '';
        // v4.13.0：把上次的草稿保存时间显示出来（新建 / 编辑都一样）
        if (draftOk || editD) paintDraftHint('rec');
        layer.dataset.category = curCat;
        layer.dataset.visibility = r.visibility;
        /* v5.6.0：是否是本人创建的（'0' = 别人的记录 / 待办 → 可见范围只读且不提交） */
        layer.dataset.mine = (isEdit && r.mine === false) ? '0' : '1';
        layer.dataset.pinned = r.pinned ? '1' : '0';
        layer.dataset.images = JSON.stringify(r.images || []);
        layer.dataset.attachments = JSON.stringify(r.attachments || []);
        // v4.12.0：提醒开关控制三个子项显隐（默认收起，因为默认就是不提醒）
        const remCb = layer.querySelector('[data-mk="recRemind"]');
        if (remCb) {
          remCb.addEventListener('change', () => {
            const wrap = layer.querySelector('#rec-remind-wrap');
            if (wrap) wrap.classList.toggle('hidden', !remCb.checked);
            /* v4.28.15：这个开关也算内容变更（草稿要能恢复「要不要提醒」） */
            scheduleRecordDraft();
          });
        }
        /* ★ v4.16.0 需求 5：富文本编辑区的初始化。
           三件事必须在这里做（而不是写在 HTML 里）：
             ① 把已有正文（Markdown 子集）填进编辑区并镜像到 textarea；
             ② 输入 / 粘贴 / 回车都同步回 textarea，否则保存到的是上一次的内容；
             ③ 回车续勾选框 —— 原来 textarea 上靠"手写 ☐"的体验不能丢。 */
        const ed = layer.querySelector('#rec-editor');
        const ta = layer.querySelector('[data-mk="content"]');
        if (ed && ta) {
          ta.value = String(r.content || '');           // 唯一取值口径的初值
          ed.innerHTML = recMdToEditorHtml(ta.value);
          const sync = () => {
            ta.value = recEditorToMd(ed);
            scheduleRecordDraft();                      // 边写边存草稿（0.8s 去抖）
          };
          ed.addEventListener('input', sync);
          // 粘贴一律降级成纯文本：避免把外部 HTML（含样式/标签）带进可编辑区
          ed.addEventListener('paste', (ev) => {
            const cd = ev.clipboardData || window.clipboardData;
            const txt = cd ? cd.getData('text/plain') : '';
            if (txt == null) return;
            ev.preventDefault();
            if (typeof document.execCommand === 'function') document.execCommand('insertText', false, txt);
            else { ed.textContent += txt; sync(); }
          });
          // 回车续勾选框：当前行以 ☐ / ☑ 开头时，新行自动补一个 ☐
          ed.addEventListener('keydown', (ev) => {
            if (ev.key !== 'Enter' || ev.shiftKey || ev.isComposing) return;
            const sel = window.getSelection && window.getSelection();
            if (!sel || !sel.rangeCount) return;
            const node = sel.anchorNode;
            const base = node && (node.nodeType === 1 ? node : node.parentNode);
            const host = (base && base.closest && (base.closest('div,li,p') || ed)) || ed;
            if (!/^\s*[☐☑]\s/.test(String(host.textContent || ''))) return;
            ev.preventDefault();
            if (typeof document.execCommand === 'function') {
              document.execCommand('insertText', false, '\n☐ ');
              sync();
            }
          });
          /* 测试 / 老代码仍可能直接给 textarea 赋值再触发 input（setValue 就是这么干的）：
             这时把编辑区按新内容重建。真人不会往隐藏框里打字，所以不存在反向打架。 */
          ta.addEventListener('input', () => {
            ed.innerHTML = recMdToEditorHtml(ta.value);
          });
        }
        /* v4.28.15 需求 3：记下「打开时是什么样」——
           编辑态关闭时与它一致就说明用户没改，不必留一份看不出差别的草稿。
           ★ 必须放在编辑区初始化之后：那一步会把 Markdown 规整成 HTML 再转回来，
             早记一步会把「规整」当成用户改动。 */
        layer.dataset.draftBase = draftSigOf(recordDraftPayload());
        if (r._draftRestored) layer.dataset.draftRestored = '1';
      },
    });
  }

  /**
   * v4.28.6：记录本提醒只留一个开关，**不再有「提醒时间 / 提前提醒 / 提醒方式」三件套**。
   *
   * 为什么撤掉：记录本里的记录没有「到期日」，服务端只能拿「保存那一刻」当锚点，
   * 于是同一件事在「记录本」和「待办」里有两套时间语义，用户改了一处另一处还按旧值发。
   * 现在记录本这一侧只表达「我想被提醒」，真正的日期 / 时间 / 重复 / 渠道全部交给待办：
   * 勾上之后这条记录会出现在「待办 → 添加待办 → 记录本提醒」的候选里，
   * 由用户在待办里明确选日期与时间（也能顺手选重复规则）。
   */
  function recRemindBlock(r) {
    const on = !!r.remind;
    /* v4.28.9 需求 9：删掉「提醒（可选：交给我们一家的待办来提醒）」这一整行标题与括号说明，
       只留「开启提醒」一个勾选框；勾选后的说明换成需求给的那一句。 */
    return `
      <div class="field field-bare">
        <div class="rec-remind-head">
          <label class="check-line"><input type="checkbox" data-mk="recRemind"${on ? ' checked' : ''}>
            <span>开启提醒</span></label>
        </div>
        <div id="rec-remind-wrap" class="${on ? '' : 'hidden'}">
          <div class="note-box" id="rec-remind-hint">
            勾上后，这条记录会出现在「待办 → 添加待办 → 记录本提醒」的候选里。请到待办列表新建一条提醒，在那里设置日期、时间；
          </div>
        </div>
      </div>`;
  }

  /** 从表单读出分类：选了「自定义」就以输入框为准 */
  function formCategory(layer) {    const custom = layer.querySelector('#rec-cat-input');
    if (layer.dataset.category === '__custom__') {
      const v = (custom ? custom.value : '').trim();
      return v || '通用';
    }
    return layer.dataset.category || '通用';
  }

  async function saveRecord(id) {
    const layer = $('#modal-layer');
    if (isSubmitting('record-save')) return;       // v5.0.9：连点保护
    let images = [];
    let attachments = [];
    try { images = JSON.parse(layer.dataset.images || '[]'); } catch { /* 忽略 */ }
    try { attachments = JSON.parse(layer.dataset.attachments || '[]'); } catch { /* 忽略 */ }
    recSyncContent();          // v4.16.0：富文本编辑区 → 隐藏 textarea（唯一取值口径）
    const body = {
      title: modalValue('title').trim(),
      content: modalValue('content').trim(),
      category: formCategory(layer),
      // 标签功能已移除（v1.5.0）：不再提交 tags，老数据保持原样不动
      images,
      attachments,
      pinned: layer.dataset.pinned === '1',
      /* v4.28.6：只提交「想不想提醒」。时间 / 提前天数 / 渠道不再由记录本承担 ——
         它们改到「待办 → 添加待办 → 记录本提醒」里设置，服务端据此不再自动排 remind_at。 */
      remind: modalChecked('recRemind'),
    };
    /* v5.6.0：编辑别人创建的记录时不提交 visibility / visibleTo —— 只有创建者能改可见范围，
       旧版把它们一起提交会被服务端整条 403，内容改不进去。 */
    if (!id || layer.dataset.mine !== '0') Object.assign(body, visReading(layer));
    if (!body.title) { toast('请填写标题', 'err'); return; }
    if (!body.category) { toast('请填写或选择一个分类', 'err'); return; }
    try {
      if (id) await api('/api/records/' + id, { method: 'PATCH', body, idem: 'record-save' });
      else await api('/api/records', { method: 'POST', body, idem: 'record-save' });
      /* v4.3.3 需求 6：保存成功 = 草稿用完了，删掉本地的，
         否则下次新建会把刚存下的这条又「恢复」成草稿。
         v4.28.15：编辑态清的是这一条自己的键（fh-record-draft-edit-<id>）。
         `recCommitted` 让 closeModal 不要再把它写回草稿。 */
      layer.dataset.recCommitted = '1';
      dropDraft(id ? editDraftKey('record', id) : REC_DRAFT_KEY);
      clearDraftHint('rec');
      closeModal();
      await refreshRecords();
      toast(id ? '已保存' : '已添加记录', 'ok');
    } catch (err) { toast(err.message, 'err'); }
  }

  /* ═══ 我的 · 表单 ════════════════════════════════════════ */

  /* v2.0.0（需求 7）个人通知设置。
     编辑中的草稿放在 prefsDraft 里，每次改一个开关就用草稿重开一次弹窗 ——
     这样「点一下就变」而不会丢掉别人刚改的那几项（不用等保存就能看到结果）。
     保存时才 POST，成功后用服务端返回的 prefs 覆盖 state（单一事实来源）。 */
  let prefsDraft = null;

  function closePrefsForm() {
    prefsDraft = null;
    closeModal();
  }

  /* ── v4.13.0（问题 9）：管理员的「消息提醒 → 设置」──────────────
     管理员没有「我个人的提醒」这一层 —— 他改的就是全家的默认值。
     入口仍是消息提醒里那两行，弹窗内容换成家庭默认的键（写 /api/settings）。
     这样「家庭默认」这一区块可以整块撤掉，界面少一套控件、也少一个概念。 */
  /* ═══ v4.21.0 需求 1：消息模板编辑块（W-7 第一刀切片：实现在 public/msg-tpl.js）═══
     需求原文：把各类推送消息模板提取成可配置项、系统默认模板预置、支持一键恢复默认，
     并按板块归类到「待办提醒 / 内容通知 / 记账推送」三个设置弹窗里。
     ★ 为什么模板卡片自带「保存 / 恢复默认」，而不是并入弹窗底部那个「保存」：
       记账推送弹窗是**逐项即时生效**的（开关点一下就落库），底部根本没有保存按钮；
       三处统一成「卡片自己管自己」，交互才一致，也不会出现「改了模板忘了点弹窗底部」。
     ★ data-tpl 而不是 data-mk：全局的 document input 监听器只认 data-mk，
       用它的话每敲一个字都会被当成设置项处理。
     ★ 技术债 W-7：这一块的渲染 / 保存 / 恢复默认已经搬到独立外链脚本 msg-tpl.js，
       依赖用「传进去」的方式（esc / api / toast / 读写 settings），不靠闭包偷看，
       所以它是可独立测试、可继续再拆的单元。这里只留薄适配层，调用点一个都没改。 */
  const MsgTplUI = window.MsgTplUI({
    esc,
    api,
    toast,
    getTemplates: () => (state.settings && state.settings.msgTemplates) || null,
    setSettings: (next) => { state.settings = next; },
  });
  const msgTplBlock = (group) => MsgTplUI.block(group);
  const paintMsgTplCard = (key) => MsgTplUI.paint(key);
  const saveMsgTpl = (key) => MsgTplUI.save(key);
  const resetMsgTpl = (key) => MsgTplUI.reset(key);

  function openAdminRemindForm() {
    const s = state.settings || {};
    const g = state.prefsGlobal || {};
    const on = s.remindEnabled !== undefined ? s.remindEnabled !== false : g.remindEnabled !== false;
    const time = String(s.remindDefaultTime || g.remindDefaultTime || '08:00');
    /* v4.28.10 需求 1：删掉「提前提醒天数」。提前量改成每条待办自己的事
       （添加待办 → 提醒类型 → 提前提醒，按天能选 1-99），
       家庭级再放一个「全家默认提前几天」只会和每条待办的设置打架。 */
    openModal({
      title: '待办提醒 · 全家默认',
      body: `
        <!-- v4.28.11 需求 6：删掉「待办到点时是否提醒」这个总开关 ——
             它和每个人自己的「开启 / 关闭」叠在一起，用户分不清是谁覆盖谁；
             要关就在自己的待办提醒里关，关掉的语义只有一层。 -->
        <label class="field"><span>默认提醒时间<span class="field-hint">（待办没有开始时间时按这个点提醒）</span></span>
          <input type="time" data-mk="aRemindTime" value="${esc(time)}"></label>
        ${myChannelSelect('todo')}
        <!-- v5.6.1 需求 3：运行状态从「我的」页搬到对应设置项的消息模板上方 -->
        ${remindStatusBlock(state.settings)}
        ${msgTplBlock('remind')}`,
      foot: `<button type="button" class="btn-ghost" data-act="modal-close">取消</button>
        <button type="button" class="btn-primary" data-act="admin-msg-save" data-which="remind">保存</button>`,
    });
  }

  function openAdminNotifyForm() {
    const s = state.settings || {};
    const g = state.prefsGlobal || {};
    const on = s.notifyOnChange !== undefined ? s.notifyOnChange !== false : g.notifyOnChange !== false;
    const allKinds = (g.notifyKindsAll && g.notifyKindsAll.length) ? g.notifyKindsAll : Object.keys(NOTIFY_KIND_CN);
    const cur = Array.isArray(s.notifyKinds) ? s.notifyKinds
      : (Array.isArray(g.notifyKinds) ? g.notifyKinds : allKinds.slice());
    /* v4.14.0 需求 4：「汇总时间」这一项撤掉了。
       现在只有「免打扰时段」一个时间概念：
         · 留空 → 有变更就立刻提醒（限流 20 封/分 + 3 分钟同一条去重照旧）；
         · 填了 → 期间攒着，免打扰一结束就合并成一封发出去。
       少一个下拉，就少一种「设了 20:30 结果一整天没消息」的困惑。 */
    /* ★ 空值也是值（v4.26.0 修）：原来写 `s.notifyQuietStart || g.notifyQuietStart`，
       而 `g`（state.prefsGlobal）是一次 /api/prefs 的快照 —— 如果那次请求比刚才的
       「保存」更早发出、却更晚返回，它会把旧值刷回来。于是「清空免打扰 → 保存成功 →
       重开弹窗又看到 22:00–08:00」，家里人以为没清掉，再点一次保存反而把旧值写回库。
       改成按「键有没有定义」判断：settings 里定义了就以它为准，`''` 也算定义。 */
    const pickQuiet = (k) => (s[k] !== undefined && s[k] !== null)
      ? String(s[k]) : String(g[k] || '');
    const quietS = pickQuiet('notifyQuietStart');
    const quietE = pickQuiet('notifyQuietEnd');
    openModal({
      title: '内容通知 · 全家默认',
      body: `
        <label class="field"><span>家人新增 / 修改内容时是否通知</span>
          <select data-mk="aNotifyOn">
            <option value="1"${on ? ' selected' : ''}>开启通知</option>
            <option value="0"${on ? '' : ' selected'}>关闭通知（全家都不再通知）</option>
          </select></label>
        <div class="field"><span>通知哪些内容</span>
          <div class="kind-grid">
            ${allKinds.map((k) => `<label class="check-line"><input type="checkbox" data-mk="akind-${k}"${cur.includes(k) ? ' checked' : ''}><span>${esc(kindLabel(k))}</span></label>`).join('')}
          </div>
        </div>
        <div class="field"><span>免打扰时段<span class="field-hint">（留空 = 不启用）</span></span>
          <div class="time-grid">
            <label><span>开始</span><input type="time" data-mk="aQuietStart" value="${esc(quietS)}"></label>
            <label><span>结束</span><input type="time" data-mk="aQuietEnd" value="${esc(quietE)}"></label>
          </div>
          </div>
        <!-- v4.15.0 需求 8：防轰炸阈值从写死的 20 封/分改成可调。
             调大 = 短时间内允许发更多封（人多、改得勤的时候有用）；
             调小 = 更保守，宁可漏一点也不炸邮箱。 -->
        <div class="field"><span>防轰炸上限<span class="field-hint">（一分钟最多发几封，1–500）</span></span>
          <div class="row"><div class="r-label"><b>每分钟最多</b></div>
            <input type="number" class="inp-compact" data-mk="aMaxPerMin" min="1" max="500" inputmode="numeric"
                   value="${esc(String(Number(s.notifyMaxPerMin || g.notifyMaxPerMin || 20)))}"></div></div>
        ${myChannelSelect('notify')}
        <!-- v5.6.1 需求 3：运行状态从「我的」页搬到对应设置项的消息模板上方 -->
        ${notifyStatusBlock(state.settings)}
        ${msgTplBlock('notify')}`,
      foot: `<button type="button" class="btn-ghost" data-act="modal-close">取消</button>
        <button type="button" class="btn-primary" data-act="admin-msg-save" data-which="notify">保存</button>`,
    });
  }

  /** 保存管理员从「消息提醒」弹窗里改的那一组家庭默认 */
  async function saveAdminMsgForm(which) {
    const body = {};
    if (which === 'remind') {
      const t = modalValue('aRemindTime').trim();
      if (t && !timeOk(t)) { toast('提醒时间格式不正确', 'err'); return; }
      /* v4.28.11 需求 6：「待办到点时是否提醒」这个总开关已从界面删除。
         ★ 这里必须**不提交** remindEnabled —— 原来写的是
           `body.remindEnabled = modalValue('aRemindOn') !== '0'`，控件没了之后
           modalValue 返回空串，空串 !== '0' 恒为 true，等于每次点保存都替用户把提醒打开。
         不传这个键，服务端保留原值（老家庭设置里的「关闭」不会被悄悄改掉）。 */
      body.remindDefaultTime = t || '08:00';
      /* v4.28.10：不再提交 remindAdvanceDays —— 这个设置项已下线。
         服务端对缺失的键有 != null 守卫，不传就是「保持原值」。 */
    } else {
      const qs = modalValue('aQuietStart').trim();
      const qe = modalValue('aQuietEnd').trim();
      if (qs && !timeOk(qs)) { toast('免打扰开始时间格式不正确', 'err'); return; }
      if (qe && !timeOk(qe)) { toast('免打扰结束时间格式不正确', 'err'); return; }
      body.notifyOnChange = modalValue('aNotifyOn') !== '0';
      body.notifyKinds = $$('#modal-layer [data-mk^="akind-"]').filter((el) => el.checked)
        .map((el) => el.dataset.mk.slice(6));
      // v4.14.0：不再提交 notifyDigestTime（服务端也会忽略这个字段）
      body.notifyQuietStart = qs;
      body.notifyQuietEnd = qe;
      // v4.15.0 需求 8：防轰炸阈值（1–500，服务端也会再校一次）
      const mx = Number(modalValue('aMaxPerMin'));
      if (!Number.isFinite(mx) || mx < 1 || mx > 500) { toast('防轰炸上限需在 1 ~ 500 之间', 'err'); return; }
      body.notifyMaxPerMin = Math.round(mx);
    }
    try {
      const out = await api('/api/settings', { method: 'POST', body });
      state.settings = out.settings;
      freshAt.settings = Date.now();
      closeModal();
      render();
      /* v5.1.1：折叠标题上的摘要（「全家默认 · 当天 08:00」）取自 /api/prefs 的
         global 部分，不是刚回来的 settings。此前靠 12 秒轮询顺手拉一次，
         现在「我的」页的 prefs 是 60 秒才拉，保存完必须自己补一次，
         否则摘要要等一分钟才变 —— 看起来就像没保存成功。 */
      refreshPrefs().then(() => render()).catch(() => { /* 摘要没更新不影响保存结果 */ });
      toast('已保存，全家生效', 'ok');
    } catch (err) { toast(err.message, 'err'); }
  }

  function openPrefsForm() {
    const g = state.prefsGlobal || {};
    const p = state.prefs || {};
    if (!prefsDraft) prefsDraft = Object.assign({}, p);
    const d = prefsDraft;

    const tri = (key, cur) => `
      <div class="segmented seg-wrap prefs-tri" data-pref="${key}">
        <button type="button" data-val="" class="${cur === '' || cur == null ? 'on' : ''}">跟随管理员</button>
        <button type="button" data-val="1" class="${cur === '1' ? 'on' : ''}">开启</button>
        <button type="button" data-val="0" class="${cur === '0' ? 'on' : ''}">关闭</button>
      </div>`;

    const globalLine = (text, on) =>
      `<div class="prefs-global">管理员的当前设置：<b class="${on ? '' : 'pref-off'}">${esc(text)}</b></div>`;

    const quietRow = (sk, ek) => `
      <div class="prefs-quiet">
        <label class="field field-sm"><span>免打扰开始</span>
          <input type="time" data-pref="${sk}" value="${esc(d[sk] || '')}"></label>
        <span class="prefs-dash">–</span>
        <label class="field field-sm"><span>免打扰结束</span>
          <input type="time" data-pref="${ek}" value="${esc(d[ek] || '')}"></label>
        <button type="button" class="btn-ghost btn-sm" data-act="prefs-clear-quiet" data-sk="${sk}" data-ek="${ek}">清空</button>
      </div>
      <div class="field-hint">留空表示不启用。跨零点也可以，比如 22:00 – 07:00。</div>`;

    // 通知类型：只在「自己指定」时才需要选，跟随管理员时直接显示管理员的名单
    const kindsCur = d.notify_kinds;
    const kindsAll = Object.keys(NOTIFY_KIND_CN);
    /* ★ 「自己指定」的起步名单 = 管理员现在的那份（而不是空）。
       如果从「一个都不勾」起步，用户会以为设置坏了：明明只想去掉一类，却要先把四类全部勾回来。 */
    const kindsStart = String(g.notifyKinds || '').trim() || kindsAll.join(',');
    const picked = (kindsCur === undefined || kindsCur === '')
      ? null                                     // null = 跟随
      : String(kindsCur).split(',').map((s) => s.trim()).filter((s) => kindsAll.includes(s));
    const kindBoxes = kindsAll.map((k) => `
      <label class="prefs-kind"><input type="checkbox" data-pref="kind" value="${k}"
        ${picked && picked.includes(k) ? 'checked' : ''}> ${NOTIFY_KIND_CN[k]}</label>`).join('');

    /* v4.25.0 需求 4：三类内容各自的推送渠道。'' = 跟随「我的推送方式」——这就是默认行为，
       所以老用户打开看到的永远是「跟随」，除非他自己动过。 */
    const chanSel = (key, cur) => `
      <label class="field field-sm"><span>这一类的推送渠道
        <span class="field-hint">（不单独指定就跟随「推送方式」）</span></span>
        <select data-pref="${key}">
          <option value=""${!cur ? ' selected' : ''}>跟随推送方式设置（首选 ${esc(PUSH_LABEL[pushChannelOf(state.me)] || '企业微信')}）</option>
          ${catChannelOptions(cur)}
        </select>${catChannelNote()}</label>`;

    const body = `
      <div class="prefs-block">
        <div class="prefs-title">📋 待办提醒</div>
        <div class="prefs-sub">参加的待办到点时，要不要把提醒邮件发到我的收件邮箱。</div>
        ${tri('remind_enabled', d.remind_enabled)}
        ${globalLine(g.remindEnabled === false ? '已整体关闭' : '已开启', g.remindEnabled !== false)}
        <!-- v4.23.0 需求 1：个人默认提醒时间。只影响「新建待办」表单的预填，
             留空 = 跟随管理员（标签上会显示管理员设的是几点）。 -->
        <label class="field field-sm"><span>默认提醒时间
          <span class="field-hint">（新建待办时预填；留空跟随管理员 ${esc(String(g.remindDefaultTime || '08:00'))}）</span></span>
          <input type="time" data-pref="remind_default_time" value="${esc(d.remind_default_time || '')}"></label>
        ${chanSel('channel_todo', d.channel_todo)}
        ${quietRow('remind_quiet_start', 'remind_quiet_end')}
      </div>

      <div class="prefs-block">
        <div class="prefs-title">💬 内容通知</div>
        <div class="prefs-sub">家里别人新增待办 / 发动态 / 存记录本 / 评论时，要不要通知我。</div>
        ${tri('notify_on_change', d.notify_on_change)}
        ${globalLine(g.notifyOnChange === false ? '已整体关闭' : '已开启', g.notifyOnChange !== false)}
        <div class="prefs-kinds">
          <div class="prefs-kinds-head">
            <span>通知内容</span>
            <button type="button" class="btn-ghost btn-sm" data-act="prefs-kinds-follow"
              ${picked === null ? 'disabled' : ''}>跟随管理员</button>
          </div>
          ${picked === null
            ? `<div class="prefs-global">跟随管理员：<b>${esc(kindListCn(g.notifyKinds))}</b>
                 <button type="button" class="btn-ghost btn-sm" data-act="prefs-kinds-pick">自己指定</button></div>`
            : `<div class="prefs-kind-row">${kindBoxes}</div>`}
        </div>
        ${chanSel('channel_notify', d.channel_notify)}
        ${quietRow('notify_quiet_start', 'notify_quiet_end')}
        <!-- v4.15.0 需求 8：防轰炸上限是**家庭级**设置（管理员改），
             成员这边只读展示「现在是多少」，免得看到「已跳过 N 封」却不知道从哪调。 -->
        <div class="field-hint">防轰炸：内容通知一分钟最多发 <b>${notifyMaxPerMin()}</b> 封
          （管理员可在「我的 → 消息推送设置 → 内容通知 → 设置」里调整）。</div>
      </div>`;

    openModal({
      title: '通知设置',
      body,
      foot: `<button type="button" class="btn-ghost" data-act="prefs-cancel">取消</button>
             <button type="button" class="btn-primary" data-act="prefs-save">保存</button>`,
    });
  }

  /** 读一遍弹窗里的免打扰时间与渠道下拉，写回草稿（改时间不需要重开弹窗） */
  function collectPrefsTimes() {
    $$('#modal-layer [data-pref]').forEach((el) => {
      const k = el.dataset.pref;
      if (k === 'kind') return;
      if (el.tagName === 'INPUT' && el.type === 'time') prefsDraft[k] = el.value;
      // v4.25.0 需求 4：三类内容各自推送渠道的下拉框
      if (el.tagName === 'SELECT') prefsDraft[k] = el.value;
    });
  }

  async function savePrefs() {
    if (!prefsDraft) return;
    collectPrefsTimes();
    const body = {};
    /* v4.25.0 需求 4：三类内容各自的推送渠道（空串 = 删掉这一行，沿用「我的推送方式」）。
       记账那一项在「记账推送」弹窗里单独保存，不在这里提交 —— 这里传空会把人家改过的覆盖掉。 */
    ['channel_todo', 'channel_notify'].forEach((k) => {
      body[k] = prefsDraft[k] || '';
    });
    ['remind_enabled', 'notify_on_change'].forEach((k) => {
      const v = prefsDraft[k];
      body[k] = (v === '1' || v === '0') ? v : '';
    });
    ['remind_quiet_start', 'remind_quiet_end', 'notify_quiet_start', 'notify_quiet_end'].forEach((k) => {
      body[k] = prefsDraft[k] || '';
    });
    // v4.23.0 需求 1：个人默认提醒时间（空 = 跟随管理员）
    body.remind_default_time = prefsDraft.remind_default_time || '';
    // 没在「通知内容」那一栏做过选择就是跟随（空串 = 删掉这一行）
    body.notify_kinds = prefsDraft.notify_kinds === undefined ? '' : (prefsDraft.notify_kinds || '');
    try {
      const out = await api('/api/prefs', { method: 'POST', body });
      state.prefs = out.prefs || {};
      prefsDraft = null;
      closeModal();
      render();
      toast('通知设置已保存', 'ok');
    } catch (err) { toast(err.message || '保存失败', 'err'); }
  }

  function openRenameForm() {
    openModal({
      title: '修改昵称',
      body: `<label class="field fld"><input placeholder="请输入昵称" class="fld-inp" type="text" data-mk="display_name" maxlength="20" value="${esc(state.me.display_name)}"><span class="flab">昵称</span></label>`,
      foot: `<button type="button" class="btn-ghost" data-act="modal-close">取消</button>
        <button type="button" class="btn-primary" data-act="rename-save">保存</button>`,
    });
  }

  function openPasswordForm() {
    /* v4.28.10 需求 7：新密码输两遍再提交 —— 密码框看不见，
       打错一个字符就要走「忘记密码」重来，这里多一次比对能挡掉绝大多数手滑。 */
    openModal({
      title: '修改密码',
      body: `
        <label class="field fld"><input placeholder="请输入当前密码" class="fld-inp" type="password" data-mk="old_password"><span class="flab">当前密码</span></label>
        <label class="field fld"><input placeholder="请输入新密码" class="fld-inp" type="password" data-mk="new_password"><span class="flab">新密码</span></label>
        <label class="field fld"><input placeholder="请再输入一次新密码" class="fld-inp" type="password" data-mk="new_password2"><span class="flab">确认新密码</span></label>`,
      foot: `<button type="button" class="btn-ghost" data-act="modal-close">取消</button>
        <button type="button" class="btn-primary" data-act="password-save">确认修改</button>`,
    });
  }

  /* v1.9.0：修改自己的登录账号。
     ★ 必须验当前密码 —— 用户名是登录凭据的一半，光有已登录的会话不该能改它。
     ★ 改完**不踢会话**：会话表只存 user_id，用户名变了也不影响已登录的设备；
       如果这里强行退出登录，用户改完立刻被踢出去，反而像是「改坏了」。 */
  function openUsernameForm() {
    openModal({
      title: '修改登录账号',
      body: `
        <label class="field fld"><input placeholder="请输入新登录账号" class="fld-inp" type="text" data-mk="username" maxlength="20" value="${esc(state.me.username)}"
                 autocomplete="off" spellcheck="false"><span class="flab">新登录账号</span></label>
        <label class="field fld"><input placeholder="请输入当前密码" class="fld-inp" type="password" data-mk="cur_password" autocomplete="new-password"><span class="flab">当前密码</span></label>
        <div class="note-box">改完以后，其他设备下次登录要用新账号；已经登录的设备不受影响。
          如果记不住新账号，可以先用管理员账号在「家庭成员」里看 @账号。</div>`,
      foot: `<button type="button" class="btn-ghost" data-act="modal-close">取消</button>
        <button type="button" class="btn-primary" data-act="username-save">确认修改</button>`,
    });
  }

  /* ═══ v4.28.0：管理员查看某个成员的**全部可配置参数** ═══════════
     为什么需要：家人说「我收不到提醒」时，管理员过去只能隔着屏幕猜 ——
     收件邮箱填了没、推送方式选了哪条、个人是不是把提醒关了、企微绑没绑，
     每一条都在不同页面、还都是「他本人才能看到」的。
     现在点一下头像就能看到全部生效值（含「跟随全局」时实际取到了什么）。
     ★ 只读：这里是排查工具，改别人的设置仍然走各自的入口，避免误改。 */
  function memberKv(k, v, tone) {
    const text = String(v == null ? '' : v);
    return `<div class="kv-row"><span class="k">${esc(k)}</span>`
      + `<span class="v${tone ? ' ' + tone : ''}">${esc(text || '—')}</span></div>`;
  }

  function memberKvGroup(title, rows) {
    const body = rows.filter(Boolean).join('');
    if (!body) return '';
    return `<div class="sub-head">${esc(title)}</div><div class="member-kv">${body}</div>`;
  }

  async function openMemberInfo(memberId) {
    const id = Number(memberId);
    if (!id) return;
    let out;
    try {
      out = await api('/api/members/' + id);
    } catch (err) {
      toast(err.message || '读取成员参数失败', 'err');
      return;
    }
    const m = out.member || {};
    const p = out.prefs || {};
    const e = out.effective || {};
    const g = out.global || {};
    const ch = out.channelsReady || {};
    const bind = out.bind || {};
    const cnt = out.counts || {};
    const label = (v) => PUSH_LABEL[v] || PUSH_LABEL.auto;
    const yn = (v) => (v ? '开' : '关');
    const tone = (v) => (v ? 'on' : 'off');
    const themeName = m.theme && THEME_META[m.theme] ? THEME_META[m.theme].name : '默认主题';
    const kindCn = { todo: '待办', post: '动态', record: '记录本', comment: '评论' };
    const kinds = Array.isArray(e.notifyKinds) ? e.notifyKinds : [];
    const quiet = (s, en) => (s || en ? `${s || '—'} – ${en || '—'}` : '未设');
    const readyCn = (x) => (!x ? '未知' : !x.ready ? '未配置 / 未启用' : x.enabled ? '已就绪' : '已配置但被家庭开关关掉');

    openModal({
      title: `成员参数 · ${m.display_name || m.username || ''}`,
      body: `
        ${memberKvGroup('账号与身份', [
          memberKv('昵称', m.display_name),
          memberKv('登录账号', '@' + String(m.username || '')),
          memberKv('角色', m.is_admin ? '管理员' : '普通成员', m.is_admin ? 'on' : ''),
          memberKv('界面主题', themeName),
          memberKv('创建时间', m.created_at ? String(m.created_at).slice(0, 10) : ''),
          memberKv('自定义头像', m.avatar ? '已上传' : '未上传（用昵称首字）'),
        ])}
        ${memberKvGroup('登录与安全', [
          memberKv('记录本访问密码', m.record_lock_enabled
            ? `已开启（${m.record_lock_custom ? '自定义密码' : '复用登录密码'}）` : '未开启', m.record_lock_enabled ? 'on' : 'off'),
          memberKv('企业微信绑定', bind.bound ? String(bind.wecomUser || '已绑定') : '未绑定', bind.bound ? 'on' : 'off'),
          memberKv('企业微信应用', readyCn({ ready: bind.ready, enabled: ch.wecom && ch.wecom.enabled })),
        ])}
        ${memberKvGroup('推送通道', [
          memberKv('推送方式（默认通道）', label(m.push_channel)),
          memberKv('待办类通道（含记录本提醒）', label(e.channels && e.channels.todo)),
          memberKv('内容通知通道', label(e.channels && e.channels.notify)),
          memberKv('记账推送通道', label(e.channels && e.channels.bill)),
          memberKv('收件邮箱', m.notify_email || '未设置', m.notify_email ? '' : 'off'),
          memberKv('邮件通道', readyCn(ch.mail)),
          memberKv('企业微信通道', readyCn(ch.wecom)),
          memberKv('飞书通道', readyCn(ch.feishu)),
          memberKv('钉钉通道', readyCn(ch.dingtalk)),
        ])}
        ${memberKvGroup('待办提醒', [
          memberKv('全家总开关', yn(g.remindEnabled), tone(g.remindEnabled)),
          memberKv('个人开关', p.remind_enabled == null ? '跟随全家' : yn(p.remind_enabled !== '0')),
          memberKv('实际是否收提醒', yn(e.remindEnabled), tone(e.remindEnabled)),
          memberKv('默认提醒时间', e.remindDefaultTime || g.remindDefaultTime || '08:00'),
          memberKv('提前提醒（家庭设置）', Number(g.advanceDays) > 0 ? `提前 ${g.advanceDays} 天` : '当天'),
          memberKv('免打扰', quiet(e.remindQuietStart, e.remindQuietEnd)),
        ])}
        ${memberKvGroup('内容通知', [
          memberKv('全家总开关', yn(g.notifyOnChange), tone(g.notifyOnChange)),
          memberKv('个人开关', p.notify_on_change == null ? '跟随全家' : yn(p.notify_on_change !== '0')),
          memberKv('实际是否收通知', yn(e.notifyOnChange), tone(e.notifyOnChange)),
          memberKv('接收类型', kinds.length ? kinds.map((k) => kindCn[k] || k).join(' / ') : '全部（跟随全家）'),
          memberKv('免打扰', quiet(p.notify_quiet_start, p.notify_quiet_end)),
          memberKv('每分钟上限（全家）', `${Number(g.notifyMaxPerMin) || 20} 条`),
        ])}
        ${memberKvGroup('数据概览', [
          memberKv('待办', `${Number(cnt.todos) || 0} 条`),
          memberKv('记录本', `${Number(cnt.records) || 0} 条`),
          memberKv('动态', `${Number(cnt.posts) || 0} 条`),
          memberKv('账单', `${Number(cnt.bills) || 0} 笔`),
        ])}
        `,
      foot: '<button type="button" class="btn-ghost" data-act="modal-close">关闭</button>',
    });
  }

  function openResetForm(memberId, name) {
    openModal({
      title: `为 ${name} 重置密码`,
      body: `
        <div class="note-box">重置后该成员在其它设备上的登录会立即失效，请把新密码告诉他本人。</div>
        <label class="field fld"><input placeholder="请输入新密码" class="fld-inp" type="password" data-mk="new_password"><span class="flab">新密码</span></label>`,
      foot: `<button type="button" class="btn-ghost" data-act="modal-close">取消</button>
        <button type="button" class="btn-primary" data-act="member-reset-save" data-id="${memberId}">确认重置</button>`,
    });
  }

  /* —— 管理员处理家庭成员的「记录本访问密码」 ——
     场景：成员自己设了自定义访问密码又忘了，家里没有邮件服务，只能由管理员兜底。
     两种操作：重置为登录密码 / 清空并关闭。 */

  function openMemberLockForm(memberId, name, lockOn) {
    openModal({
      title: `${name} · 记录本访问密码`,
      body: `
        <div class="note-box">当前状态：${lockOn
          ? '已开启 —— 该成员打开记录本需要先输入访问密码。'
          : '未开启 —— 该成员打开记录本无需密码。'}</div>
        <div class="row-list">
          <div class="row">
            <div class="r-label"><b>重置为登录密码</b>
              <small>清掉自定义访问密码，改用 TA 自己的登录密码解锁（TA 忘记自定义密码时用这个）</small></div>
            <button type="button" class="btn-soft btn-sm" data-act="member-lock-do" data-id="${memberId}" data-action="reset">重置</button>
          </div>
          <div class="row">
            <div class="r-label"><b>清空并关闭</b>
              <small>关闭记录本访问密码，打开记录本不再需要输入密码</small></div>
            <button type="button" class="btn-danger btn-sm" data-act="member-lock-do" data-id="${memberId}" data-action="off">清空</button>
          </div>
        </div>
        <div class="note-box">两种操作都会让 TA 已登录设备上的解锁状态立即失效，需要重新输入一次密码。</div>`,
      foot: '<button type="button" class="btn-ghost" data-act="modal-close">关闭</button>',
    });
  }

  async function adminMemberLock(memberId, action) {
    const tip = action === 'reset'
      ? '确定把该成员的自定义访问密码重置为「使用登录密码」吗？'
      : '确定清空并关闭该成员的记录本访问密码吗？';
    if (!window.confirm(tip)) return;
    try {
      await api(`/api/members/${memberId}/record-lock`, { method: 'POST', body: { action } });
      closeModal();
      await refreshMembers();
      render();
      toast(action === 'reset' ? '已重置为登录密码' : '已清空并关闭访问密码', 'ok');
    } catch (err) { toast(err.message, 'err'); }
  }

  /* —— 记录本访问密码 —— */

  /**
   * 记录本访问密码弹窗（v1.7.0 重做）
   *  · 未开启：选「复用登录密码 / 自定义密码」后开启。
   *  · 已开启：同一弹窗里既能**改**（换自定义密码 / 改回复用登录密码）也能**关**。
   *    两种情况都只需填一个「当前密码」——**原访问密码或登录密码都认**（v1.7.0 起）。
   *  ⚠️ 校验用的输入框固定叫 data-mk="lockpw"（首次开启时它同时就是新密码），
   *     改密码时的「新密码」另起一个 data-mk="newlockpw"，两者别混。
   */
  function openRecordLockForm() {
    const on = !!state.me.record_lock_enabled;
    const custom = !!state.me.record_lock_custom;
    const modePicker = `
      <div class="field"><span>${on ? '修改为' : '密码方式'}</span>
        <div class="segmented" data-act="lock-mode-pick">
          <button type="button" data-mode="login" class="${custom ? '' : 'on'}">复用登录密码</button>
          <button type="button" data-mode="custom" class="${custom ? 'on' : ''}">自定义密码</button>
        </div>
      </div>`;
    /* v4.28.10 需求 7：顶部两段说明都删掉 —— 这个弹窗的每个字段名
       （当前密码 / 密码方式 / 新访问密码）已经把要做的事说清楚了。 */
    const body = on ? `
        <label class="field fld"><input placeholder="请输入当前密码" class="fld-inp" type="password" data-mk="lockpw" autocomplete="off"><span class="flab">当前密码</span></label>
        ${modePicker}
        <label class="field${custom ? '' : ' hidden'}" id="lock-new-pw"><span>新访问密码（至少 4 位）</span>
          <input type="password" data-mk="newlockpw" autocomplete="new-password"></label>`
      : `
        ${modePicker}
        <label class="field fld" id="lock-mode-hint"><input placeholder="请输入输入登录密码以确认开启" class="fld-inp" type="password" data-mk="lockpw" autocomplete="off"><span class="flab">输入登录密码以确认开启</span></label>`;
    openModal({
      title: on ? '记录本访问密码' : '开启记录本访问密码',
      body,
      foot: on
        ? `<button type="button" class="btn-ghost" data-act="modal-close">取消</button>
           <button type="button" class="btn-ghost" data-act="lock-disable-save">关闭校验</button>
           <button type="button" class="btn-primary" data-act="lock-enable-save">保存修改</button>`
        : `<button type="button" class="btn-ghost" data-act="modal-close">取消</button>
           <button type="button" class="btn-primary" data-act="lock-enable-save">开启校验</button>`,
      onMount: (layer) => {
        layer.dataset.mode = custom ? 'custom' : 'login';
        layer.dataset.changing = on ? '1' : '0';
      },
    });
  }

  async function saveRecordLock(enable) {
    const layer = $('#modal-layer');
    if (!layer) return;
    const pw = modalValue('lockpw');
    const mode = layer.dataset.mode || 'login';
    const changing = layer.dataset.changing === '1';
    let body;
    if (enable) {
      body = changing
        // 改密码：先证明「进得来」（原访问密码或登录密码），再决定改成什么
        ? { enabled: true, mode, currentPassword: pw, password: mode === 'custom' ? modalValue('newlockpw') : '' }
        // 首次开启：lockpw 本身就是「登录密码」或「新设的访问密码」
        : { enabled: true, mode, password: pw };
    } else {
      body = { enabled: false, currentPassword: pw };
    }
    if (enable && changing && mode === 'custom' && String(body.password || '').length < 4) {
      toast('新访问密码至少 4 位', 'err');
      return;
    }
    if (!enable || changing || mode === 'login') {
      if (!pw) { toast('请输入当前密码', 'err'); return; }
    }
    try {
      const out = await api('/api/me/records-lock', { method: 'POST', body });
      state.me = out.user;
      closeModal();
      render();
      toast(!enable ? '记录本访问密码已关闭'
        : changing ? '访问密码已修改' : '记录本已上锁，下次打开需先解锁', 'ok');
    } catch (err) { toast(err.message, 'err'); }
  }

  /* —— 提醒收件邮箱（管理员与普通用户都可在「我的」页配置自己的） —— */

  function openNotifyEmailForm() {
    const cur = state.me.notify_email || '';
    openModal({
      title: '收件邮箱',
      body: `
        <label class="field fld"><input class="fld-inp" type="email" data-mk="email" maxlength="254" value="${esc(cur)}" placeholder="例如：xxxx@qq.com"><span class="flab">收件邮箱</span></label>`,
      foot: `<button type="button" class="btn-ghost" data-act="modal-close">取消</button>
        <button type="button" class="btn-primary" data-act="notify-email-save">保存</button>`,
      onMount: (layer) => { const f = layer.querySelector('[data-mk="email"]'); if (f && !cur) setTimeout(() => f.focus(), 60); },
    });
  }

  async function saveNotifyEmail() {
    const email = modalValue('email').trim();
    try {
      const out = await api('/api/me/notify-email', { method: 'POST', body: { email } });
      state.me = out.user;
      closeModal();
      render();
      toast(email ? '收件邮箱已保存' : '已清除收件邮箱', 'ok');
    } catch (err) { toast(err.message, 'err'); }
  }

  /* —— v4.7.0 需求 2：推送方式（邮件 / 企业微信 / 两者） —— */

  /**
   * v4.13.0（问题 1/7）：跳到「我的 → 推送配置」并展开。
   * 三处复用：账单推送设置里的「配置」、推送方式保存后的提醒弹窗、系统状态。
   */
  async function gotoPushConfig() {
    if (!state.me || !state.me.is_admin) {
      toast('推送渠道只有管理员能修改', 'err');
      return;
    }
    state.tab = 'me';
    state.meOpen = Object.assign({}, state.meOpen, { push: true });
    render();
    const fold = document.querySelector('#view-me [data-act="me-fold"][data-key="push"]');
    const box = fold && fold.closest('.me-fold');
    if (box && typeof box.scrollIntoView === 'function') {
      try { box.scrollIntoView({ block: 'center' }); } catch { /* 老浏览器忽略 */ }
    }
  }

  /** 选完推送方式后的「配置提醒」：说清这种方式还差什么，并给一个直达入口 */
  function openPushChannelHint(ch) {
    const { bound, ready, wecomUser } = pushInfoOf(state.me);
    const needMail = ch === 'mail' || ch === 'both';
    const needWx = ch === 'wecom' || ch === 'both';
    const isHook = ch === 'feishu' || ch === 'dingtalk';
    const hookLabel = ch === 'feishu' ? '飞书' : '钉钉';
    const blocks = [];
    if (needMail) {
      blocks.push(`<div class="note-box">
        <b>邮件推送需要先配好发件邮箱</b>：服务器、端口、发件邮箱、授权码四项都要填，
        否则邮件发不出去。这项是<b>家庭级</b>配置，只有管理员能改。</div>`);
    }
    if (isHook) {
      const st = (state.settings || null);
      const hookSt = st ? (ch === 'feishu' ? st.feishuStatus : st.dingtalkStatus) : null;
      blocks.push(`<div class="note-box">
        <b>${hookLabel}群推送需要管理员先建一个群机器人</b>：在${hookLabel}群里添加「自定义机器人」，
        把 Webhook 地址填进「推送渠道设置 → ${hookLabel}推送」。<br>
        当前：${st
          ? (hookSt && hookSt.configured ? '已配置 · 消息会发到群里，全家可见' : '<span class="warn-text">还没配置 Webhook</span>')
          : '配置由管理员维护（成员看不到详情）'}。</div>`);
    }
    if (needWx) {
      blocks.push(`<div class="note-box">
        <b>企业微信推送需要两件事</b>：① 管理员启用企业微信应用（CorpID / Secret / AgentID）；
        ② 把你的企业微信 UserID 对应到你的家庭账号。<br>
        当前：${ready ? '应用已启用' : '<span class="warn-text">应用未启用</span>'} ·
        ${bound ? `已绑定（UserID：${esc(wecomUser)}）` : '<span class="warn-text">还没绑定</span>'}</div>`);
    }
    if (!blocks.length) return;
    openModal({
      title: isHook ? `还要配置${hookLabel}群机器人`
        : ch === 'mail' ? '还要配置邮件' : (ch === 'wecom' ? '还要绑定企业微信' : '两条通道都要配'),
      body: `${blocks.join('')}
        <div class="note-box">你可以先去配置，也可以先这样用 —— 没配好之前这条通道发不出消息，
        界面上会一直标注原因，不会静默丢失。</div>`,
      foot: `${state.me && state.me.is_admin ? '<button type="button" class="btn-ghost" data-act="push-hint-goto">去推送配置</button>' : ''}
        <button type="button" class="btn-primary" data-act="modal-close">知道了</button>`,
    });
  }

  /**
   * v4.28.3：通道状态只剩两种「说得清」的情况 —— 能用 / 不能用，以及为什么。
   *
   * 数据来自两处：
   *   · `state.me.push_channels`（服务端 withPushInfo 下发，成员也能拿到）—— 家庭开关 + 是否配置齐全；
   *   · `state.settings`（仅管理员）—— 用来把「未启用」细化成「总开关关着」还是「还没配」。
   * 没有 settings 时（成员）就说「由管理员配置」，不猜。
   *
   * ★ 不再有 auto / both 这两个组合值 —— 组合已经由「首选 + 兜底」表达。
   */
  function channelStatusOf(ch) {
    const pc = (state.me && state.me.push_channels) || {};
    const st = pc[ch];
    if (st && st.enabled) return { enabled: true, text: '已启用' };
    const s = state.settings || null;
    const off = (key, offText, noCfgText) => {
      if (s && s[key] === false) return `未启用：${offText}`;
      return s ? `未启用：${noCfgText}` : `未启用（由管理员配置）`;
    };
    if (ch === 'mail') return { enabled: false, text: off('pushMailEnabled', '「邮件推送」总开关关着', '还没配发件邮箱') };
    if (ch === 'wecom') return { enabled: false, text: off('pushWecomEnabled', '「企业微信推送」总开关关着', '企业微信应用未启用') };
    if (ch === 'feishu') return { enabled: false, text: off('pushFeishuEnabled', '「飞书推送」总开关关着', '还没配飞书群机器人') };
    return { enabled: false, text: off('pushDingtalkEnabled', '「钉钉推送」总开关关着', '还没配钉钉群机器人') };
  }

  /**
   * 「推送方式」弹窗：**首选** + **兜底** 两个下拉。
   *
   * 需求原话：两者的选项都必须是「已启用且已配置」的单个渠道；
   * 一个都没有时不要让人选，直接提示去配置 —— 让人先选一个空通道、
   * 再自己发现发不出去，是最差的一种交互。
   */
  function openPushChannelForm() {
    const opts = pushOptions();
    const curP = pushChannelOf(state.me);
    const curF = pushFallbackOf(state.me);

    if (!opts.length) {
      openModal({
        title: '推送方式',
        body: `<div class="note-box">
            <b>现在还没有一条能用的推送渠道</b>，所以暂时没得选。<br>
            需要先配置好至少一条：邮件（发件邮箱）、企业微信（CorpID / Secret / AgentID + 账号映射）、
            飞书群机器人或钉钉群机器人（Webhook 地址）。
          </div>
          <div class="note-box">${state.me && state.me.is_admin
            ? '你是管理员，直接去「我的 → 推送渠道设置」配好再回来选。'
            : '这件事由管理员在「推送渠道设置」里配置，配好后回来就能选。'}</div>`,
        foot: `${state.me && state.me.is_admin ? '<button type="button" class="btn-ghost" data-act="push-hint-goto">去推送配置</button>' : ''}
          <button type="button" class="btn-primary" data-act="modal-close">知道了</button>`,
      });
      return;
    }

    /* 首选下拉：只有已配置的通道。（当前值若已不可用，下面单独提示，不混进选项里） */
    const optHtml = (cur, allowEmpty) => [
      allowEmpty ? `<option value=""${!cur ? ' selected' : ''}>不设兜底（首选失败就报错）</option>` : '',
      ...opts.map((v) => `<option value="${v}"${cur === v ? ' selected' : ''}>${esc(PUSH_LABEL[v])}</option>`),
    ].join('');
    const lostP = !opts.includes(curP);
    const lostF = !!curF && !opts.includes(curF);

    openModal({
      title: '推送方式',
      body: `
        ${lostP ? `<div class="note-box warn-text">你现在选的首选「${esc(PUSH_LABEL[curP])}」已经不可用（被关掉或没配好），请重新选一个。</div>` : ''}
        ${lostF ? `<div class="note-box warn-text">你原来的兜底「${esc(PUSH_LABEL[curF])}」已经不可用，已按「不设兜底」处理。</div>` : ''}
        <!-- v4.28.11 需求 6：删掉「这里只列能真正发出去的通道…」与「首选 / 兜底」那两段说明 ——
             能选哪些通道，下拉里本身就写着；首选与兜底谁先谁后，两个标签已经说明了。 -->
        <label class="field"><span>首选推送方式</span>
          <select data-mk="pushPrimary" data-act="push-primary">${optHtml(opts.includes(curP) ? curP : opts[0], false)}</select></label>
        <label class="field"><span>兜底推送方式</span>
          <select data-mk="pushFallback">${optHtml(opts.includes(curF) ? curF : '', true)}</select></label>
        <div class="note-box">${pushInfoOf(state.me).ready
          ? (pushInfoOf(state.me).bound
            ? `已绑定企业微信账号（UserID：${esc(pushInfoOf(state.me).wecomUser)}）。`
            : '你还没绑定企业微信账号 —— 选企业微信做首选/兜底之前，需要管理员在「推送渠道设置 → 企业微信」里把你的 UserID 对应到家庭账号。')
          : '企业微信应用还没启用（管理员可在「推送渠道设置」里开启）；在那之前选企业微信不会生效。'}</div>`,
      foot: `<button type="button" class="btn-ghost" data-act="modal-close">取消</button>
        <button type="button" class="btn-primary" data-act="push-channel-save">保存</button>`,
    });
  }

  /** 首选改了以后，兜底下拉里要把同一条通道摘掉（首选=兜底 等于没兜底） */
  function syncPushFallbackOptions() {
    const layer = document.getElementById('modal-layer');
    if (!layer) return;
    const pSel = layer.querySelector('[data-mk="pushPrimary"]');
    const fSel = layer.querySelector('[data-mk="pushFallback"]');
    if (!pSel || !fSel) return;
    const p = pSel.value;
    for (const opt of Array.from(fSel.options)) {
      if (!opt.value) continue;
      const same = opt.value === p;
      opt.disabled = same;
      opt.hidden = same;
      if (same && fSel.value === opt.value) fSel.value = '';
    }
  }

  async function savePushChannel() {
    const primary = modalValue('pushPrimary');
    const fallback = modalValue('pushFallback');
    if (!primary) { toast('请先选一个首选推送方式', 'err'); return; }
    if (fallback && fallback === primary) { toast('兜底不能和首选是同一条通道', 'err'); return; }
    try {
      const out = await api('/api/me/push-channel', { method: 'POST', body: { channel: primary, fallback } });
      state.me = out.user;
      closeModal();
      render();
      toast(`推送方式已改为「${PUSH_LABEL[primary]}${fallback ? ` · 兜底 ${PUSH_LABEL[fallback]}` : ''}」`, 'ok');
      /* v4.13.0（问题 7）：选完方式就把「这种方式还差什么」摆出来 ——
         以前选完只是存了一下，用户并不知道自己还没配发件邮箱 / 还没绑定企微。 */
      openPushChannelHint(primary);
    } catch (err) { toast(err.message, 'err'); }
  }

  /* —— 自定义头像（v1.6.0） —— */

  function openAvatarForm() {
    const has = !!(state.me && state.me.avatar);
    /* v4.28.10 需求 7：
       · 删掉头像下方那段说明文字（「选一张照片作为你的头像…」）；
       · 选图不再立刻上传，先预览、点「保存」才生效 —— 选错了还来得及换，
         而不是一点文件选择框头像就已经被换掉。 */
    openModal({
      title: '更换头像',
      body: `
        <div class="avatar-preview">${avatarHtml(state.me.display_name, 'me-avatar')}</div>
        <div class="row-list">
          <div class="row">
            <div class="r-label"><b>上传新头像</b><small>支持 JPG / PNG，单张不超过 ${maxImgMb()}MB</small></div>
            <button type="button" class="btn-soft btn-sm" data-act="avatar-pick">选择图片</button>
          </div>
          ${has ? `<div class="row">
            <div class="r-label"><b>恢复默认头像</b><small>改回「昵称首字」的彩色圆</small></div>
            <button type="button" class="btn-ghost btn-sm" data-act="avatar-reset">恢复默认</button>
          </div>` : ''}
        </div>
        <input type="file" accept="image/*" class="hidden" id="avatar-file">`,
      foot: `<button type="button" class="btn-ghost" data-act="modal-close">取消</button>
        <button type="button" class="btn-primary" data-act="avatar-save" disabled>保存</button>`,
    });
  }

  /** 选图阶段：只做校验 + 编码，拿到 dataUrl 存进弹窗，等用户点「保存」 */
  async function prepareAvatarFile(file) {
    const name = file.name || '这张图片';
    if (!looksLikeImage(file)) throw new Error(`「${name}」不是图片，请选择 JPG / PNG`);
    const raw = await readAsDataUrl(file);
    const img = await decodeImage(raw);
    if (!img) throw new Error(`「${name}」浏览器无法识别，请换成 JPG / PNG（iPhone 的 HEIC 请先导出为 JPG）`);
    // 先按 256 压，个别图仍偏大时再压到 160
    let out = '';
    try { out = encodeAvatar(img, 256, 0.82); } catch { /* 交给下一档 */ }
    if (!out || dataUrlBytes(out) > maxImgMb() * 1024 * 1024) out = encodeAvatar(img, 160, 0.7);
    return out;
  }

  /** 头像专用压缩：中心裁成正方形 + 缩到 256px，体积很小，不必走通用图片通道 */
  function encodeAvatar(img, size, quality) {
    const w0 = img.width || img.naturalWidth || 1;
    const h0 = img.height || img.naturalHeight || 1;
    const side = Math.max(1, Math.min(w0, h0));
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    canvas.getContext('2d').drawImage(img, (w0 - side) / 2, (h0 - side) / 2, side, side, 0, 0, size, size);
    return canvas.toDataURL('image/jpeg', quality);
  }

  /** 点「保存」时上传已经编码好的头像（dataUrl 来自 prepareAvatarFile） */
  async function uploadAvatarData(dataUrl, onProgress) {
    if (!dataUrl) throw new Error('请先选择一张图片');
    const res = await xhrUpload('/api/me/avatar', { dataUrl }, onProgress);
    state.me = res.user;
    await refreshMembers();
    closeModal();
    render();
    toast('头像已更新', 'ok');
  }

  async function resetAvatar() {
    try {
      const out = await api('/api/me/avatar', { method: 'POST', body: {} });
      state.me = out.user;
      await refreshMembers();
      closeModal();
      render();
      toast('已恢复默认头像', 'ok');
    } catch (err) { toast(err.message, 'err'); }
  }

  /* —— 管理员家庭设置 —— */

  const TTL_CHOICES = [12, 24, 72, 168, 720, 8760];
  const ttlLabel = (h) => (h >= 24 ? `${h / 24} 天` : `${h} 小时`);

  /* 时区：待办上的日期/时间按这里选的时区理解。容器是 UTC 也不受影响 —— 提醒时刻
     不再依赖服务器本地时区（这正是不改这项会「提醒晚 8 小时」的原因）。 */
  const TZ_CHOICES = [
    [480, '东八区 · 北京时间（UTC+8）'],
    [540, '东九区 · 东京 / 首尔（UTC+9）'],
    [420, '东七区 · 曼谷 / 雅加达（UTC+7）'],
    [0, 'UTC · 伦敦（冬令时）'],
    [-300, '美国东部（UTC-5）'],
    [-480, '美国太平洋（UTC-8）'],
  ];

  /** 提醒运行状态区块：提醒是后台行为，必须把「上一轮发生了什么」摊开给管理员看。
   *  v1.7.0 精简：原来 4~5 行压到 3 行 —— 「开关」与「发件配置」并成一行、
   *  扫描时间与扫描条数并成一行、按钮旁的长说明缩成一句话。
   *  信息一条没少，整块高度约为原来的三分之二。
   *  ★ v4.14.0 需求 3：再改一次形态 —— 原来每条都是「粗标题 + 一长串小字」，
   *    行数一多就变成一大片灰字堆叠，扫读全靠逐行读。
   *    现在拆成「一行状态徽标 + 四格指标 + 最多两句补充」：
   *    时间 / 条数 / 封数 / 人数各占一格，长解释压到下面单独一行（没有就不占位）。 */
  /**
   * 运行状态的一格指标。值可能很长（日期时间），用 CSS 单行省略，
   * 不让它把栅格撑破 —— 三格变两行比「一格很宽、旁边空着」更难读。
   */
  function rsCell(label, value, tone, wide) {
    return `<div class="rs-cell${wide ? ' wide' : ''}"><span>${esc(label)}</span>`
      + `<b class="${tone || ''}" title="${esc(value)}">${esc(value)}</b></div>`;
  }

  /** 状态徽标的三种语气：正常 / 需要注意 / 已关闭 */
  const RS_PILL = {
    ok: ['ok', '正常运行'],
    warn: ['warn', '需要处理'],
    off: ['off', '已关闭'],
  };
  function rsPill(tone, text) {
    const t = RS_PILL[tone] || RS_PILL.ok;
    return `<span class="rs-pill ${t[0]}">${esc(text || t[1])}</span>`;
  }

  function remindStatusBlock(s) {
    /* ★ v4.12.0：「运行状态」从「家庭设置」弹窗搬进「我的 → 消息提醒」，
       而「我的」是**登录后第一眼就会渲染**的页面 —— 它的 s（state.settings）
       在 /api/settings 回来之前是 null。以前这段代码只在弹窗里用（那时 s 一定有值），
       搬过来后 `s.remindStatus` 会在冷启动/刚登录时抛 TypeError，
       把整个 meHtml 打断（结果是「我的」页空白，甚至卡在登录页）。这里补 null 兜底。 */
    if (!s) {
      return `<div id="remind-status" class="run-state">
          <div class="rs-head"><span class="rs-title">待办提醒</span><span class="rs-pill">加载中…</span></div>
        </div>`;
    }
    const st = s.remindStatus || {};
    const fmt = (iso) => {
      if (!iso) return '尚未扫描';
      const d = new Date(iso);
      const p = (n) => String(n).padStart(2, '0');
      return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
    };
    const smtpReady = !!(s.smtpUser && s.hasSmtpPass);
    const sent = Number(st.sent) || 0;
    const checked = Number(st.checked) || 0;
    const recipients = Number(st.recipients) || 0;
    const waiting = Number(st.waiting) || 0;
    const expired = Number(st.expired) || 0;
    const pill = !s.remindEnabled ? rsPill('off', '已关闭')
      : (smtpReady ? rsPill('ok', '正常运行') : rsPill('warn', '发件未配置'));

    // 补充说明：把「等邮箱 / 超时 / 失败」这些真需要人动手的事各占一行，没有就不渲染
    const notes = [];
    if (!smtpReady) {
      notes.push({ tone: 'warn', text: '发件邮箱还没保存，到点的提醒发不出去。到「推送配置 → 邮件推送」里填好授权码。' });
    }
    if (waiting) notes.push({ tone: '', text: `${waiting} 条在等参与人配置收件邮箱，配好后下一轮自动补发。` });
    if (expired) notes.push({ tone: '', text: `${expired} 条已超过 48 小时，不再补发。` });
    if (st.errors && st.errors.length) {
      notes.push({ tone: 'danger', text: st.errors.slice(0, 2).join('；') });
    }

    return `<div id="remind-status" class="run-state">
        <div class="rs-head">
          <span class="rs-title">待办提醒</span>
          ${pill}
        </div>
        <!-- v5.6.1 需求 3：运行状态移到「待办提醒」设置弹窗的消息模板上方，展示更多内容 -->
        <div class="rs-grid">
          ${rsCell('开关状态', s.remindEnabled === false ? '已关闭' : '已开启')}
          ${rsCell('默认提醒时间', s.remindDefaultTime || '08:00')}
          ${rsCell('上次扫描', fmt(st.at))}
          ${rsCell('检查待办', checked ? `${checked} 条` : '—')}
          ${rsCell('发出提醒', `${sent} 封`)}
          ${rsCell('送达人数', recipients ? `${recipients} 人` : '—')}
          ${rsCell('等待配置邮箱', `${waiting} 条`)}
          ${rsCell('超时未发', `${expired} 条`)}
          ${rsCell('发件配置', smtpReady ? '已配置' : '未配置', smtpReady ? '' : 'warn', true)}
        </div>
        ${notes.map((n) => `<div class="rs-line ${n.tone}">${esc(n.text)}</div>`).join('')}
        <div class="status-ops">
          <button type="button" class="btn-ghost btn-sm" data-act="settings-rescan">立即重新扫描</button>

        </div>
      </div>`;
  }

  /** 内容变更通知的运行状态：和提醒一样是后台行为，把最近结果摊开给管理员看。
   *  v1.7.0 精简：类型名单并进开关行、去掉多余换行，整块压到 3 行。
   *  ★ v4.14.0 需求 3：与提醒同款「徽标 + 四格指标 + 单行补充」，两块并排看齐。 */
  function notifyStatusBlock(s) {
    /* 同上：s 为 null 时（刚登录、/api/settings 还没回来）不能直接解引用 */
    if (!s) {
      return `<div id="notify-status" class="run-state">
          <div class="rs-head"><span class="rs-title">内容通知</span><span class="rs-pill">加载中…</span></div>
        </div>`;
    }
    const st = s.notifyStatus || {};
    const fmt = (iso) => {
      if (!iso) return '尚未发出';
      const d = new Date(iso);
      const p = (n) => String(n).padStart(2, '0');
      return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
    };
    const kinds = Array.isArray(st.kinds) && st.kinds.length
      ? st.kinds.map((k) => kindLabel(k)).join('、')
      : '全部类型';
    const sent = Number(st.sent) || 0;
    /* 待发队列 = 免打扰期间攒下的条数。全站免打扰进内存队列（pending），
       个人免打扰进发件箱（outbox），两个加起来才是「现在到底压了多少条」。 */
    const q = s.notifyQueue || {};
    const pendingN = (Number(q.pending) || 0) + (Number(q.outbox) || 0);
    const off = s.notifyOnChange === false;
    const notes = [];
    // 发送时机：v4.14.0 起只有「立即发」和「免打扰期间攒着」两种
    notes.push({ tone: '', text: `发送时机：${notifyTimingSummary(s)}` });
    if (pendingN && q.nextAt) {
      /* ★ 这里不能用 fmtTime()：它是「刚刚 / 3 小时前」这种**过去**口径，
         而此刻是「预计几点发」——未来时间会被算成负差、显示成「刚刚」。
         直接取本地 HH:MM，与设置里填的免打扰结束时刻对得上。 */
      const due = new Date(q.nextAt);
      const hhmm = Number.isNaN(due.getTime()) ? ''
        : `${String(due.getHours()).padStart(2, '0')}:${String(due.getMinutes()).padStart(2, '0')}`;
      if (hhmm) notes.push({ tone: '', text: `${pendingN} 条会合并成一封，预计 ${hhmm} 发出。` });
    }
    if (Number(st.dropped)) notes.push({ tone: 'warn', text: `超过每分钟 ${notifyMaxPerMin()} 封的上限，已跳过 ${Number(st.dropped)} 封（防轰炸，可在「内容通知 → 设置」里调整上限）。` });
    if (st.errors && st.errors.length) notes.push({ tone: 'danger', text: st.errors.slice(0, 2).join('；') });

    const timing = notifyTimingSummary(s);
    const nextDue = pendingN && q.nextAt ? new Date(q.nextAt) : null;
    const nextHhmm = nextDue && !Number.isNaN(nextDue.getTime())
      ? `${String(nextDue.getHours()).padStart(2, '0')}:${String(nextDue.getMinutes()).padStart(2, '0')}` : '—';
    return `<div id="notify-status" class="run-state">
        <div class="rs-head">
          <span class="rs-title">内容通知</span>
          ${off ? rsPill('off', '已关闭') : rsPill('ok', '已开启')}
        </div>
        <!-- v5.6.1 需求 3：搬到「内容通知」设置弹窗的消息模板上方，展示更多内容 -->
        <div class="rs-grid">
          ${rsCell('开关状态', off ? '已关闭' : '已开启')}
          ${rsCell('上次通知', fmt(st.at))}
          ${rsCell('已发出', `${sent} 封`)}
          ${rsCell('待发队列', pendingN ? `${pendingN} 条` : '无')}
          ${rsCell('通知类型', kinds, '', true)}
          ${rsCell('发送时机', timing)}
          ${rsCell('下次发送', pendingN ? nextHhmm : '—')}
          ${rsCell('已跳过', Number(st.dropped) ? `${Number(st.dropped)} 封` : '0 封', Number(st.dropped) ? 'warn' : '')}
        </div>
        ${notes.map((n) => `<div class="rs-line ${n.tone}">${esc(n.text)}</div>`).join('')}
      </div>`;
  }

  /* 内容变更通知的四种类型。后端 notify.ALL_KINDS 是权威名单（随 /api/settings 的
     notifyKindsAll 下发），这里的表只负责中文名，缺了就用英文键兜底。 */
  const KIND_LABELS = { todo: '待办事项', post: '动态', record: '记录本', comment: '评论' };
  const kindLabel = (k) => KIND_LABELS[k] || k;

  /** v4.15.0 需求 8：当前生效的防轰炸上限（管理员 settings 优先，成员读全局快照） */
  function notifyMaxPerMin() {
    const s = state.settings || null;
    const g = state.prefsGlobal || null;
    const n = Number((s && s.notifyMaxPerMin) || (g && g.notifyMaxPerMin) || 20);
    return Number.isFinite(n) && n >= 1 ? Math.round(n) : 20;
  }

  /** v4.15.0 需求 3：记账推送（账单日报 / 月报）的运行状态 —— 与上面两块同款形态。
   *  数据来自 `/api/bills/bootstrap` 的 reports（只有管理员下发），
   *  所以成员这边 `state.billMeta.reports` 是 null，整块直接不渲染。 */
  function billPushStatusBlock(s) {
    const rep = (state.billMeta && state.billMeta.reports) || null;
    if (!rep) return '';
    const st = rep.status || {};
    const on = rep.reportsEnabled !== false;
    const at = (iso) => {
      if (!iso) return '尚未发送';
      const d = new Date(iso);
      const p = (n) => String(n).padStart(2, '0');
      return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
    };
    const failed = /失败|错误|error/i.test(String(st.result || ''));
    const notes = [];
    const channels = rep.channels || {};
    const chanText = channels.mail && channels.wecom ? '邮件 + 企业微信'
      : channels.mail ? '邮件'
        : channels.wecom ? '企业微信' : '未配置';
    if (!on) notes.push({ tone: '', text: '日报已关闭，不会发出账单汇总；手动记账不受影响。' });
    if (failed) notes.push({ tone: 'danger', text: String(st.result || '') });
    if (st.errors && st.errors.length) notes.push({ tone: 'danger', text: st.errors.slice(0, 2).join('；') });
    if (on && !failed) {
      notes.push({ tone: '', text: `每天 ${esc(rep.dailyTime || '21:00')} 发一次「我的 + 公共账本」账单汇总${
        rep.monthlyReport ? '，每月 1 号另发一份月报' : ''}。` });
    }
    /* v4.16.0 需求 4：企业微信这条腿按账号映射投递，一个都没映射就等于发不出去 ——
       这是最容易「看起来开着、其实收不到」的情况，直接在运行状态里点出来。 */
    if (on && channels.wecom && !(Number(rep.wecomRecipientCount) > 0)) {
      notes.push({ tone: 'warn', text: '企业微信还没有可投递的家人：去「推送渠道设置 → 企业微信推送 → 账号映射」对应一下。' });
    }
    return `<div id="bill-push-status" class="run-state">
        <div class="rs-head">
          <span class="rs-title">记账推送</span>
          ${on ? rsPill('ok', '已开启') : rsPill('off', '已关闭')}
        </div>
        <!-- v5.6.1 需求 3：搬到「记账推送」设置弹窗的消息模板上方，展示更多内容 -->
        <div class="rs-grid">
          ${rsCell('日报开关', on ? '已开启' : '已关闭')}
          ${rsCell('推送时间', rep.dailyTime || '21:00')}
          ${rsCell('日报口径', rep.reportWhen === 'same_day' ? '当天发当天' : '第二天发前一天')}
          ${rsCell('月初月报', rep.monthlyReport ? '已开启' : '已关闭')}
          ${rsCell('附带待办', rep.attachTodo === false ? '不附带' : '附带')}
          ${rsCell('推送通道', chanText)}
          ${rsCell('企微收件人', channels.wecom ? `${Number(rep.wecomRecipientCount) || 0} 人` : '未启用')}
          ${rsCell('上次发送', at(st.at))}
          ${rsCell('发送结果', st.result || '尚无记录', failed ? 'danger' : '', true)}
        </div>
        ${notes.map((n) => `<div class="rs-line ${n.tone}">${esc(n.text)}</div>`).join('')}
      </div>`;
  }

  /* v4.28.10 需求 1：`ADVANCE_CHOICES`（0-5 天那五个档）与 `advanceLabel` 随
     「提前提醒天数」设置项一起下线 —— 家庭级不再有「提前几天」这个概念，
     每条待办的提前量由服务端算成一句话（`shapeTodo().advanceText`）后下发。 */

  /** v4.15.0 需求 7：「我的」默认提醒时间 —— 我这一侧实际生效的那个值。
   *  管理员读自己的 settings，成员读管理员下发的 prefsGlobal；都没有就 08:00。
   *  催促在「没填开始时间」时用的就是它（服务端 urge.js 读的是同一个 settings 键）。 */
  /* v4.23.0 需求 1：新建待办时表单预填的「开始时间」。
     优先级：我自己设的默认时间 → 管理员在「家庭设置 → 待办提醒」里设的默认时间 → 08:00。
     ★ 个人默认时间**只用于预填**：不参与服务端调度，同一条待办对所有参与人仍是同一时刻。
     来源（mine / admin）由 remindTimeInfo() 一并给出，标签上要如实说明「这是谁的默认值」。 */
  function remindTimeInfo() {
    const s = state.settings || null;
    const g = state.prefsGlobal || null;
    const adminRaw = s ? String(s.remindDefaultTime || '') : String((g && g.remindDefaultTime) || '');
    const admin = /^([01]\d|2[0-3]):[0-5]\d$/.test(adminRaw) ? adminRaw : '08:00';
    const mineRaw = String((state.prefs && state.prefs.remind_default_time) || '');
    const mine = /^([01]\d|2[0-3]):[0-5]\d$/.test(mineRaw) ? mineRaw : '';
    return { time: mine || admin, mine: !!mine, admin };
  }

  function myRemindTime() {
    return remindTimeInfo().time;
  }

  /** 「我的」页上的一句话摘要：让管理员不进弹窗也知道提醒会怎么发。
   *  v4.28.10：「提前提醒天数」已下线，这里不再拼「提前 N 天」——
   *  提前量现在是每条待办自己的设置，家庭默认只剩「几点提醒」。 */
  function remindSummary(s) {
    const t = (s && s.remindDefaultTime) || '08:00';
    return `${t} 提醒`;
  }

  /** 「提前提醒怎么算」的实时示例：让管理员一眼确认设置真的会按提前时间触发 */
  function advanceHint(adv, time) {
    const n = Number(adv) || 0;
    const t = String(time || '08:00');
    if (n <= 0) return `待办日期当天 ${t} 提醒（没有开始时间时按这个时间）。`;
    // 用「今天 + 20 天」举例，避免跨月造成困惑；这里只做文案示意，不参与真实计算
    const d = new Date();
    d.setDate(d.getDate() + 20 + n);
    const ev = `${d.getMonth() + 1} 月 ${d.getDate()} 日`;
    const r = new Date();
    r.setDate(r.getDate() + 20);
    const rm = `${r.getMonth() + 1} 月 ${r.getDate()} 日`;
    return `举例：待办日期是 ${ev}，就会在 ${rm} ${t} 发出提醒（提前 ${n} 天）。`;
  }

  /* —— v1.9.0：内容变更提醒的「什么时候发」 ——
     与 src/notify.js 的 nextSendMoment 保持同一套语义：两个都空 = 立即发；
     免打扰起止相同（或只填一半）= 视为未启用，避免「全天静音」这种不可见的坑。 */
  const timeOk = (v) => /^([01]\d|2[0-3]):[0-5]\d$/.test(String(v || ''));
  const quietOn = (s) => timeOk(s && s.notifyQuietStart) && timeOk(s && s.notifyQuietEnd)
    && s.notifyQuietStart !== s.notifyQuietEnd;

  /** 一句话说清「通知什么时候发」。
   *  v4.14.0 需求 4：只有两种形态 —— 变更即发 / 免打扰结束后合并一封。
   *  「汇总时间」这一档已经下线，这里不能再出现「攒到 HH:MM」。 */
  function notifyTimingSummary(s) {
    const quiet = quietOn(s) ? `${s.notifyQuietStart}–${s.notifyQuietEnd}` : '';
    if (!quiet) return '一有变更就立刻提醒';
    return `免打扰 ${quiet}`;
  }

  /* ═══ 家庭设置 = 基础配置（v4.12.0 需求 8）═══════════════════════
     需求原文：「家庭设置仅保留基础分类」。原来这里有 5 个页签
     （基础 / 待办提醒 / 内容通知 / 发件邮箱 / 运行状态），
     后四个全是「消息怎么发」的事，已经搬到「我的 → 消息提醒 / 推送配置」。
     留在这里的是「这个家叫什么名字、能不能让新人注册、文件能传多大」——
     这些才是「家庭」本身的基础配置，而且和「谁收到什么通知」互不相关。 */
  function openAdminSettings() {
    const s = state.settings || {
      // 拉设置失败时的兜底：名称沿用前端当前值，确保输入框里有东西、不会被清空
      siteName: APP_NAME,
      defaultSiteName: DEFAULT_APP_NAME,
      siteNameMax: 20,
      allowRegister: state.config.allowRegister,
      sessionTtlHours: 24,
      tzOffsetMinutes: 480,
      imageMaxMb: 10,
      fileMaxMb: 20,
      videoMaxMb: 50,
      siteUrl: '',
      siteUrlMax: 200,
    };
    /* v5.6.2 需求 2：站点访问地址 —— 推送消息里的链接前缀。
       没填过时按当前浏览器地址（含部署前缀）预填，管理员确认或改成外网域名即可。 */
    const curSite = (() => {
      try { return String(location.origin || '') + API_BASE; } catch { return ''; }
    })();
    const siteUrlVal = (s && s.siteUrl) ? s.siteUrl : curSite;
    /* v4.28.10 需求 8：这一页只留「这个家叫什么」和三个上传上限。
       · 站点名称下方那句说明删除（输入框自己说明了它是名字）；
       · 「新成员自助注册」整块下线 —— 注册开关改由首启流程 / 邀请决定，
         放在这里既容易误关，也解释不清「关了以后家里人怎么进来」；
       · 免登录有效期 / 时区 / 三个上限后的括号说明全部删除；
       · 上限的取值范围改成写在标签与预置文字里（见下），不再另起一行小字；
       · 「成员参数」入口删除 —— 入口在「我的 → 家庭成员」，点头像即可。 */
    openModal({
      title: '家庭设置 · 基础配置',
      body: `
        <div class="set-pane on" data-pane="base">
          <div class="field"><span>站点名称</span>
            <div class="part-add">
              <input type="text" data-mk="siteName" maxlength="${Number(s.siteNameMax) || 20}"
                     value="${esc(s.siteName || DEFAULT_APP_NAME)}"
                     placeholder="${esc(s.defaultSiteName || DEFAULT_APP_NAME)}">
              <button type="button" class="btn-ghost btn-sm" data-act="settings-site-reset">恢复默认</button>
            </div>
          </div>
          <!-- v5.6.2 需求 2：各渠道推送消息里的链接都以这个地址开头（打开设置时预填当前浏览器地址） -->
          <div class="field"><span>站点访问地址</span>
            <input type="url" data-mk="siteUrl" maxlength="${Number(s.siteUrlMax) || 200}"
                   value="${esc(siteUrlVal)}"
                   placeholder="https://nas.example.com:5666/app/familyhub"
                   inputmode="url" autocomplete="url" spellcheck="false">
            <div class="field-hint">推送消息里的链接会拼上这个地址（如 <code>/#/todos/12</code>）。已按当前浏览器地址预填，可改成外网域名；留空保存则推送不带链接。</div>
          </div>
          <!-- v5.0.1：首个人建成管理员后注册会自动关闭（安全默认），但界面必须留一个能重新打开的地方，
               否则家人没法自己加入。这里只放开关，不再放「新成员自助注册」那一整块。 -->
          <div class="field"><span>新成员自助注册</span>
            <div class="segmented" data-act="set-register-pick">
              <button type="button" data-reg="1" class="${s.allowRegister ? 'on' : ''}">开放</button>
              <button type="button" data-reg="0" class="${s.allowRegister ? '' : 'on'}">关闭</button>
            </div>
            <div class="field-hint">关闭时登录页不显示「注册新账号」。要让家人加入：先开放 → 家人注册 → 再关回去。</div>
          </div>
          <label class="field"><span>免登录有效期</span>
            <select data-mk="ttl">
              ${TTL_CHOICES.map((h) => `<option value="${h}"${Number(s.sessionTtlHours) === h ? ' selected' : ''}>${ttlLabel(h)}</option>`).join('')}
            </select></label>
          <label class="field"><span>时区</span>
            <select data-mk="tzOffset">
              ${TZ_CHOICES.map(([v, label]) => `<option value="${v}"${Number(s.tzOffsetMinutes) === v ? ' selected' : ''}>${label}</option>`).join('')}
            </select></label>

          <div class="sub-head">上传大小限制</div>
          <label class="field fld"><input placeholder="图片上传上限（1-100MB动态与记录本的图片）" class="fld-inp" type="number" data-mk="imageMaxMb" min="1" max="100" step="1"
                   value="${Number(s.imageMaxMb) || 10}" inputmode="numeric"><span class="flab">图片上限(1-100 MB)</span></label>
          <label class="field fld"><input placeholder="附件上传上限（1-200MB记录本的附件）" class="fld-inp" type="number" data-mk="fileMaxMb" min="1" max="200" step="1"
                   value="${Number(s.fileMaxMb) || 20}" inputmode="numeric"><span class="flab">附件上限(1-200 MB)</span></label>
          <label class="field fld"><input placeholder="视频上传上限（5-500 MB动态里单个视频文件）" class="fld-inp" type="number" data-mk="videoMaxMb" min="5" max="500" step="5"
                   value="${Number(s.videoMaxMb) || 50}" inputmode="numeric"><span class="flab">视频上限(5-500 MB)</span></label>
        </div>`,
      foot: `<button type="button" class="btn-ghost" data-act="modal-close">取消</button>
        <button type="button" class="btn-primary" data-act="settings-save">保存</button>`,
      onMount: (layer) => {
        layer.dataset.allowRegister = s.allowRegister ? '1' : '0';
        layer.dataset.tab = 'base';
      },
    });
  }

  /** 切换设置弹窗的页签：只切 CSS 可见性，绝不重建 DOM（否则表单里未保存的内容会丢） */
  function switchSetTab(name) {
    const layer = $('#modal-layer');
    if (!layer) return;
    layer.dataset.tab = name;
    layer.querySelectorAll('.set-tab').forEach((b) => {
      b.classList.toggle('on', b.dataset.tab === name);
    });
    layer.querySelectorAll('.set-pane').forEach((p) => {
      p.classList.toggle('on', p.dataset.pane === name);
    });
    const body = layer.querySelector('.modal-body');
    if (body) body.scrollTop = 0;
  }

  /* v4.12.0：updateAdvanceHint() 随「家庭设置 → 待办提醒」页签一起下线
     （那个页签已并入「我的 → 消息提醒」，用的是 <select> + 就地文案，
     不再需要在输入时刷新示例）。 */

  /* ── 「我的」页内嵌设置的两组保存逻辑（v4.12.0）──────────────
     为什么不复用 saveAdminSettings()：那个函数按「家庭设置弹窗」取整表单，
     一旦把控件搬到页面本体，它的 `layer.dataset.xxx` 就全是 undefined。
     拆成两个只提交自己那几个键的函数，服务端对每个键都有 `!= null` 守卫，
     所以「只提交一部分」是安全的（不会把别的设置覆盖成默认值）。 */

  /** 取页面本体里的控件值（#main，不是弹窗） */
  function pageValue(key) {
    const el = document.querySelector(`#main [data-mk="${key}"]`);
    return el ? el.value : '';
  }

  /* v4.14.0：`saveMessageDefaults()` 连同 `case 'msg-save'` 一起删掉了。
     v4.13.0（问题 9）撤掉「家庭默认」整块表单后，它就再也没有触发入口，
     却还在读 gRemindEnabled / gDigestTime 这些**已经不存在的控件**——
     留着就是一颗「哪天有人手滑恢复按钮就 TypeError」的雷。 */


  /** 保存「推送配置 → 邮件」：只提交 SMTP 四个键 */
  async function saveMailConfig() {
    const pass = pageValue('smtpPass');
    const body = {
      smtpHost: pageValue('smtpHost').trim() || 'smtp.qq.com',
      smtpPort: Number(pageValue('smtpPort')) || 465,
      smtpUser: pageValue('smtpUser').trim(),
    };
    if (pass) body.smtpPass = pass;          // 留空 = 不修改已保存的授权码
    try {
      const out = await api('/api/settings', { method: 'POST', body });
      state.settings = out.settings;
      // 授权码输入框要显式清空：<input> 的 value 不在 outerHTML 里，最小重绘不会替你清
      render();
      toast('发件邮箱已保存', 'ok');
    } catch (err) { toast(err.message, 'err'); }
  }

  async function saveAdminSettings() {
    const layer = $('#modal-layer');
    const body = {
      // 站点名称（v1.8.0）：空串 = 恢复默认。服务端会清洗并按上限截断。
      siteName: modalValue('siteName').replace(/[\r\n\t]/g, ' ').trim(),
      allowRegister: layer && layer.dataset.allowRegister !== '0',
      sessionTtlHours: Number(modalValue('ttl')),
      tzOffsetMinutes: Number(modalValue('tzOffset')),
      /* v4.12.0 需求 2：三个上传上限都进基础配置。
         服务端各自有范围校验（图片 1-100 / 附件 1-200 / 视频 5-500），越界会直接报错，
         前端不在这里重复判断一遍 —— 「保存成功了但没生效」比报错更糟。 */
      imageMaxMb: Number(modalValue('imageMaxMb')) || 10,
      fileMaxMb: Number(modalValue('fileMaxMb')) || 20,
      videoMaxMb: Number(modalValue('videoMaxMb')) || 50,
      /* v5.6.2 需求 2：站点访问地址（推送链接前缀；空串 = 不带链接） */
      siteUrl: modalValue('siteUrl').trim(),
    };
    try {
      const out = await api('/api/settings', { method: 'POST', body });
      state.settings = out.settings;
      state.config.allowRegister = out.settings.allowRegister;
      /* 上传上限也要就地更新 state.config：不清的话「家庭设置」里改大了，
         这一台设备上仍然按旧值在本地就拦下来，用户会以为没生效。 */
      state.config.imageMaxMb = out.settings.imageMaxMb;
      state.config.fileMaxMb = out.settings.fileMaxMb;
      state.config.videoMaxMb = out.settings.videoMaxMb;
      state.config.siteUrl = out.settings.siteUrl || '';
      // 站点名称会改到顶栏 / 页脚 / 浏览器标签等静态 DOM 上，render() 覆盖不到它们，
      // 必须在这里显式刷一次（服务端已是清洗后的最终值，再走一遍 setAppName 做兜底）。
      setAppName(out.settings.siteName);
      refreshAppName();
      closeModal();
      render();
      toast('基础配置已保存，全家生效', 'ok');
    } catch (err) { toast(err.message, 'err'); }
  }

  /** 管理端手动触发一次扫描，并把状态区块就地刷新（不丢未保存的表单内容）
   *  v4.12.0：「运行状态」从家庭设置弹窗搬到了「我的 → 消息提醒」的页面本体里，
   *  所以查找与替换都要同时覆盖 #modal-layer 与 #main。 */
  async function rescanReminders() {
    const btn = document.querySelector('#modal-layer [data-act="settings-rescan"], #main [data-act="settings-rescan"]');
    if (btn) { btn.disabled = true; btn.textContent = '扫描中…'; }
    try {
      const out = await api('/api/settings/rescan-remind', { method: 'POST', body: {} });
      state.settings = out.settings;
      const holder = document.querySelector('#modal-layer #remind-status, #main #remind-status');
      if (holder) holder.outerHTML = remindStatusBlock(out.settings);
      else render();
      const r = out.result || {};
      const tips = [];
      if (out.reset) tips.push(`放开 ${out.reset} 条待重算`);
      if (r.sent) tips.push(`已发出 ${r.sent} 封`);
      if (r.waiting) tips.push(`${r.waiting} 条等参与人配收件邮箱`);
      if (r.errors && r.errors.length) tips.push(`失败：${r.errors[0]}`);
      toast(tips.length ? `扫描完成：${tips.join('；')}` : '扫描完成：没有需要发送的提醒', r.sent ? 'ok' : 'err');
    } catch (err) { toast(err.message, 'err'); }
    const btn2 = document.querySelector('#modal-layer [data-act="settings-rescan"], #main [data-act="settings-rescan"]');
    if (btn2) { btn2.disabled = false; btn2.textContent = '立即重新扫描'; }
  }

  async function sendTestMail() {
    const btn = document.querySelector('#modal-layer [data-act="settings-test-mail"], #main [data-act="settings-test-mail"]');
    if (btn) { btn.disabled = true; btn.textContent = '发送中…'; }
    try {
      const out = await api('/api/settings/test-mail', { method: 'POST', body: {
        to: modalValue('testTo').trim(),
        host: modalValue('smtpHost').trim(),
        port: Number(modalValue('smtpPort')) || 465,
        user: modalValue('smtpUser').trim(),
        pass: modalValue('smtpPass'),        // 留空则服务端沿用已保存的授权码
      } });
      if (out.settings) {
        state.settings = out.settings;
        const holder = document.querySelector('#modal-layer #remind-status, #main #remind-status');
        if (holder) holder.outerHTML = remindStatusBlock(out.settings);
      }
      render();
      toast('测试邮件已发送，发件配置也已保存，待办提醒已生效（注意垃圾箱）', 'ok');
    } catch (err) { toast(err.message, 'err'); }
    if (btn) { btn.disabled = false; btn.textContent = '发送测试'; }
  }

  document.addEventListener('click', async (e) => {
    const el = e.target.closest('[data-act]');
    if (!el) return;
    switch (el.dataset.act) {
      case 'rename-save': {
        try {
          const out = await api('/api/me/profile', { method: 'POST', body: { display_name: modalValue('display_name').trim() } });
          state.me = out.user;
          await refreshMembers();
          closeModal();
          render();
          toast('昵称已更新', 'ok');
        } catch (err) { toast(err.message, 'err'); }
        break;
      }
      case 'password-save': {
        const pw1 = modalValue('new_password');
        const pw2 = modalValue('new_password2');
        if (!pw1) { toast('请输入新密码', 'err'); break; }
        if (pw1 !== pw2) { toast('两次输入的新密码不一致', 'err'); break; }
        try {
          await api('/api/me/password', { method: 'POST', body: { old_password: modalValue('old_password'), new_password: pw1 } });
          closeModal();
          toast('密码已修改，请重新登录', 'ok');
          window.alert('密码已修改，需要重新登录。');
          handleLogoutLocally();
        } catch (err) { toast(err.message, 'err'); }
        break;
      }
      case 'username-save': {
        const next = modalValue('username').trim();
        const pass = modalValue('cur_password');
        if (!next) { toast('请输入新的登录账号', 'err'); break; }
        if (!pass) { toast('请输入当前密码以确认身份', 'err'); break; }
        try {
          const out = await api('/api/me/username', { method: 'POST', body: { username: next, password: pass } });
          // 服务端返回的是清洗后的最终值（trim + 大小写按用户输入原样保留）
          if (out.user) state.me = out.user;
          // 成员列表里也带着 @账号，一起刷新，免得「我的」页显示新账号、成员列表还是旧的
          await refreshMembers();
          closeModal();
          render();
          toast(`登录账号已改为 @${state.me.username}`, 'ok');
        } catch (err) { toast(err.message, 'err'); }
        break;
      }
      case 'member-reset-save': {
        try {
          await api(`/api/members/${el.dataset.id}/reset-password`, { method: 'POST', body: { new_password: modalValue('new_password') } });
          closeModal();
          toast('密码已重置，请告知本人', 'ok');
        } catch (err) { toast(err.message, 'err'); }
        break;
      }
      case 'member-lock-do': await adminMemberLock(Number(el.dataset.id), el.dataset.action); break;
      case 'me-avatar': openAvatarForm(); break;
      case 'avatar-pick': { const f = $('#modal-layer #avatar-file'); if (f) f.click(); break; }
      case 'avatar-save': {
        const layer = $('#modal-layer');
        const dataUrl = layer && layer.dataset.pendingAvatar;
        if (!dataUrl) { toast('请先选择一张图片', 'err'); break; }
        const p = progressPanel('正在保存头像…');
        try { await uploadAvatarData(dataUrl, (v) => p.set(v)); p.done('头像已更新'); }
        catch (err) { p.fail(err.message || '头像保存失败'); toast(err.message || '头像保存失败', 'err'); }
        break;
      }
      case 'avatar-reset': await resetAvatar(); break;
      case 'lock-enable-save': await saveRecordLock(true); break;
      case 'lock-disable-save': await saveRecordLock(false); break;
      case 'notify-email-save': await saveNotifyEmail(); break;
      case 'push-channel-save': await savePushChannel(); break;
      /* v4.23.0 需求 5：推送日志（管理员查看 / 清除） */
      case 'push-logs-open': await openPushLogs(); break;
      case 'push-logs-clear': await clearPushLogs(); break;
      /* v4.13.0（问题 5）：重新拉一次「上次推送」——它每发一条就变，页面不会自己更新 */
      case 'push-last-refresh':
        await refreshSettings();
        render();
        toast('已刷新上次推送状态', 'ok');
        break;
      case 'settings-site-reset': {
        // 「恢复默认」= 把输入框清空（placeholder 会显示默认名），
        // 真正的重置发生在保存时：空串 → 服务端把 site_name 写成空值。
        // 这里**不立即保存**，跟其它表单项一样，点了「保存」才生效。
        const input = document.querySelector('#modal-layer [data-mk="siteName"]');
        if (input) { input.value = ''; input.focus(); }
        toast('已填入默认名称，点「保存」后生效', 'ok');
        break;
      }
      case 'settings-save': await saveAdminSettings(); break;

      /* v4.12.0： 「我的」页各分区的折叠切换（外观主题不折叠，所以没有它）
         v4.15.0：分区扩到 9 个；展开「AI 参数 / 分类预算 / 消息推送」时顺手重拉一次
         记账 bootstrap —— 预算和报表状态可能是别人刚改的，避免展开看到旧值。 */
      case 'me-fold': {
        const k = el.dataset.key || '';
        if (!k) break;
        const willOpen = !state.meOpen[k];
        state.meOpen = Object.assign({}, state.meOpen, { [k]: willOpen });
        if (willOpen && (k === 'ai' || k === 'cat' || k === 'notify')) {
          try { await refreshBills(); } catch { /* 拉不到就用现有数据渲染 */ }
        }
        render();
        break;
      }
      /* v4.28.5 需求 2：点哪条推送渠道的标题，只切那一条的**显示**，互不影响。
         ★ 旧代码 `el.dataset.which === 'wecom' ? 'wecom' : 'mail'` 是串台的根源：
           飞书 / 钉钉传进来的 which 被强制改成了 mail，点钉钉反而展开邮件。
         开关仍在右边的勾选框上，折叠绝不动 pushXxxEnabled。 */
      case 'push-fold': {
        const which = String(el.dataset.which || '');
        if (!['mail', 'wecom', 'feishu', 'dingtalk'].includes(which)) break;
        state.pushOpen = Object.assign({}, state.pushOpen,
          { [which]: !(state.pushOpen && state.pushOpen[which]) });
        render();
        break;
      }
      /* v4.16.0 需求 4：账号映射单独保存（常改的一项，不该逼着人重填五项凭证） */
      case 'wecom-map-save': await saveWecomMap(); break;
      /* v4.12.0：推送配置的两个家庭级总开关。勾上/取消**立刻生效**并展开配置区，
         不等下面的「保存」——「勾了没反应」是最容易让人重复操作的一种体验。 */
      case 'push-mail-toggle':
      case 'push-wecom-toggle':
      case 'push-feishu-toggle':
      case 'push-dingtalk-toggle': {
        const act = el.dataset.act;
        const which = { 'push-mail-toggle': 'mail', 'push-wecom-toggle': 'wecom',
          'push-feishu-toggle': 'feishu', 'push-dingtalk-toggle': 'dingtalk' }[act];
        const key = { mail: 'pushMailEnabled', wecom: 'pushWecomEnabled',
          feishu: 'pushFeishuEnabled', dingtalk: 'pushDingtalkEnabled' }[which];
        const body = { [key]: !!el.checked };
        try {
          const out = await api('/api/settings', { method: 'POST', body });
          state.settings = out.settings;
          /* 勾上时顺手展开配置区：用户下一步一定是去填参数（关掉时保持折叠，省屏幕） */
          if (el.checked) {
            state.pushOpen = Object.assign({}, state.pushOpen, { [which]: true });
          }
          /* 企业微信的开关同时就是接入开关，状态徽标要跟着变 */
          if (which === 'wecom') { try { await refreshWecom(); } catch { /* 拉不到就先渲染现有状态 */ } }
          render();
          const label = { mail: '邮件', wecom: '企业微信', feishu: '飞书', dingtalk: '钉钉' }[which];
          const extra = which === 'wecom'
            ? (el.checked ? '' : '（回消息与推送都停）')
            : (el.checked ? '' : '（配置保留）');
          toast(`${label}推送已${el.checked ? '开启' : '关闭'}${extra}`, 'ok');
        } catch (err) { toast(err.message, 'err'); }
        break;
      }
      /* v4.24.0 需求 2：保存 / 测试飞书与钉钉的群机器人配置。
         secret 走「留空 = 不修改」，与企微 Secret 同一套约定。 */
      case 'hooks-save': {
        const which = el.dataset.which;
        const body = {};
        const wh = String(fieldValue(`hook-${which}-webhook`) || '').trim();
        const sec = String(fieldValue(`hook-${which}-secret`) || '').trim();
        if (wh) body.webhook = wh;
        if (sec) body.secret = sec;
        try {
          const out = await api(`/api/hooks/${which}`, { method: 'POST', body });
          const stKey = which === 'feishu' ? 'feishuStatus' : 'dingtalkStatus';
          state.settings = Object.assign({}, state.settings, { [stKey]: out[which] });
          clearField(`hook-${which}-webhook`);
          clearField(`hook-${which}-secret`);
          render();
          toast(`${which === 'feishu' ? '飞书' : '钉钉'}配置已保存`, 'ok');
        } catch (err) { toast(err.message || '保存失败', 'err'); }
        break;
      }
      case 'hooks-test': {
        const which = el.dataset.which;
        const label = which === 'feishu' ? '飞书' : '钉钉';
        try {
          el.disabled = true;
          await api(`/api/hooks/${which}/test`, { method: 'POST', body: {} });
          toast(`${label}测试消息已发送，到群里看看`, 'ok');
        } catch (err) { toast(err.message || '发送失败', 'err'); }
        finally { el.disabled = false; }
        break;
      }
      /* 推送配置里的「保存邮件配置」：只提交 SMTP 那几个键，不动别的设置 */
      case 'push-save-mail': await saveMailConfig(); break;

      case 'settings-test-mail': await sendTestMail(); break;
      case 'settings-rescan': await rescanReminders(); break;
      case 'set-tab': switchSetTab(el.dataset.tab); break;
      case 'notify-kind-all':
      case 'notify-kind-none': {
        // 只改复选框状态，不动 DOM 结构：这样「全不选」之后仍能再勾回来
        // v4.12.0：通知类型已从「家庭设置弹窗」移到「我的 → 消息提醒」，所以要同时覆盖两处
        const on = el.dataset.act === 'notify-kind-all';
        $$('#modal-layer [data-mk^="kind-"], #main [data-mk^="kind-"]').forEach((c) => { c.checked = on; });
        break;
      }
      case 'rec-cat-pick': {
        const layer = $('#modal-layer');
        if (!layer) break;
        const cat = el.dataset.cat;
        layer.dataset.category = cat;
        $$('#rec-cats .chip').forEach((c) => c.classList.toggle('on', c === el));
        // 选「自定义」才显示输入框，并聚焦；选预设分类则收起输入框
        const input = layer.querySelector('#rec-cat-input');
        if (input) {
          const custom = cat === '__custom__';
          input.classList.toggle('hidden', !custom);
          if (custom) setTimeout(() => input.focus(), 40);
        }
        break;
      }
      default: break;
    }
  });

  document.addEventListener('click', (e) => {
    /* v4.28.2：可见范围统一走 `vis-pick`（上面那个通用处理器）；
       这里只剩「置顶」这一组分段按钮 —— 旧的 rec-vis-pick / post-vis-pick 已合并掉。 */
    const seg = e.target.closest('.segmented[data-act="rec-pin-pick"]');
    if (!seg) return;
    const btn = e.target.closest('button');
    if (!btn) return;
    const layer = $('#modal-layer');
    if (!layer) return;
    layer.dataset.pinned = btn.dataset.pin;
  });

  /* ── 启动 ─────────────────────────────────────────────── */

  boot();
})();
