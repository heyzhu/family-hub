Mediabunny 1.66.8
=================

文件：
  - mediabunny.min.cjs   （单文件、已压缩，750KB；暴露全局变量 Mediabunny）
  - mediabunny.worker.js （单文件，7.5KB；同源 worker，规避 CSP 的 blob: 限制）
来源：https://github.com/Vanilagy/mediabunny
协议：Mozilla Public License 2.0（MPL-2.0）
版权：Copyright (c) 2026-present, Vanilagy and contributors

MPL-2.0 全文：https://mozilla.org/MPL/2.0/
本仓库对本库源码未作任何修改，仅按上游构建产物原样引入。

为什么把这两份文件放进仓库（而不是用 npm / CDN）：
  1. 页面 CSP 是 `script-src 'self'` —— 外部 CDN 一律被浏览器拒绝执行；
  2. 本项目对外承诺零运行时依赖、源码拷进去就能跑，不在容器里做 npm install；
  3. 这是家用 NAS / 内网部署，出网可能根本不通；
  4. Mediabunny 默认用 `blob:` URL 创建 worker，会被本项目 CSP 拒绝；
     改用同源托管的 mediabunny.worker.js，并在 app.js 里设置
     `globalThis[Symbol.for('mediabunny:workerUrl')]`，可绕过该限制。

用途（v5.2.1）：
  - 上传前在浏览器端把 HEVC / 其它非 H.264 视频转成 H.264（avc）+ AAC，
    同时输出 fastStart 前置索引的 MP4，缩短起播等待；
  - 存量视频的批量转换复用同一条转码通道；
  - 服务端不参与解码与转码，单核 NAS 只做字节搬运。

授权合规说明：
  MPL-2.0 属弱 copyleft，允许商业与闭源使用；义务是「若修改了本库的源码并分发，
  须以 MPL-2.0 公开修改」。本项目不修改其源码，故只需保留本 NOTICE 与文件头注释，
  不需公开自身源码。LICENSE 全文随上游文件头指向的 URL 提供。

升级方式（保持版本号与文件同步更新）：
  npm pack mediabunny@1.66.8
  # 从 tarball 的 dist/bundles/ 里取 mediabunny.min.cjs 与 mediabunny.worker.js
  # 替换后跑 http://localhost:3455 上传一段 HEVC 视频验证封面与播放。
