# 设计令牌与主题生成（v5.4.0）

> 这份文档补记 `_design/` 设计源的令牌契约与生成方式（`_design/` 在仓库根目录、不在 `family-hub-601/` 内）。
> 改主题色 / 令牌时以这里写的链路为准，**不要手改 `public/tokens.css` 的色板块或 `public/ui.css`**。

## 四套主题（键名沿用历史，显示名是 v6.6.0 选定的）

| 键名 | 显示名 | `--paper` | `--ink` | `--primary` | `--accent` | `--grad` |
| --- | --- | --- | --- | --- | --- | --- |
| `qinghe` | 赭石 | `#faf5f3` | `#251c16` | `#9f5830` | `#895e3c` | `linear-gradient(150deg, #412516, #9f5830)` |
| `paper` | 勃艮第 | `#faf5f5` | `#261b1b` | `#a84d45` | `#79681b` | `linear-gradient(150deg, #44201d, #a84d45)` |
| `ocean` | 靛青 | `#f4f6fb` | `#1a1e27` | `#566ba1` | `#596a81` | `linear-gradient(150deg, #232c41, #566ba1)` |
| `night` | 炭铜（唯一暗色） | `#150e0c` | `#efe8e6` | `#d0973c` | `#91becf` | `linear-gradient(150deg, #2d1d04, #63471e)` |

- 键名（`qinghe / paper / ocean / night`）同时存在于 `users.theme`、`localStorage`、`src/auth.js` 白名单、
  `app.js` 的 `THEME_META`、`theme-boot.js` 的 `BAR`、`index.html` 的 `meta#theme-color` 与 `styles.css` 的 `.theme-swatch.f-*`，
  改名要迁移一堆地方且用户无感 —— **刻意保留旧键名**。
- 暗色靠 `--ink-inverse` 翻转、零组件特例；四个不翻转：`--on-solid` / `--on-primary-wash` / `--glass` + `--glass-ink`。
- 渐变块彩度 26–48%，暗色渐变终点 L 0.42。

## 令牌分层

1. `public/tokens.css`
   - §0.1–0.2：非颜色令牌（字体、圆角、动效、阴影尺度）/ 基础语义令牌。
   - §0.3–0.6：四套色板（由脚本生成，见下）。
   - 面板类半透明令牌：`--panel-glass` / `--panel-glass-2`（按 `--panel` 的 rgba .66 / .52 生成）、
     `--panel-gloss` / `--panel-edge`（暗色 .12 / .22）与 `--fab-glass` / `--fab-glass-2` / `--fab-edge`，均由生成脚本输出。
2. `public/styles.css`：组件样式（§1–§7）。
3. `public/ui.css`：Tailwind 编译产物（**只由 `_design/build.mjs` 生成，不手改**；不定义令牌、不写裸色值）。
4. `_design/src/*.css`：视觉层源码（`00-head` / `01-fonts` / `10-shell` / `20-primitives` / `30-home` / `40-todos` /
   `50-feed` / `60-bill` / `70-me` / `80-overlays` / `96-taste` 等），改完执行 `node _design/build.mjs` 重新编译 `ui.css`。

## 生成链（改色改脚本，别手改）

```
_design/palettes/_gen-themes.mjs   →   _themes.css（贴进 public/tokens.css 的 §0.3–0.6）
_design/build.mjs                  →   public/ui.css（Tailwind 编译）
```

- `_gen-themes.mjs` 输入为 4 套配色（预览页 p1 / p3 / p6 / p10），在 OKLCH 空间按规则派生 40 多个语义令牌
  （paper / surface / line / primary 家族 / grad / dot-* / panel-* / fab-* …），名字与 `tokens.css` 现有契约一一对应。
- 校验：`node _verify-601/_token-lint.js`（拦组件层裸色值与令牌重定义）与 `_css-lint.js`。

## 硬约束（改动前先读）

- 组件层禁止写裸色值、禁止重定义令牌（`_token-lint` 会拦）。
- 主题色只留小面积实心块；`--grad` 只给登录头与导航。
- 断言不许写死色值（用解析 + 亮度/对比度判断）。
- 加/改主题色板同步五处：`tokens.css` 色板块 / `theme-boot.js` 的 `BAR` / `app.js` 的 `THEME_META` /
  `index.html` 的 `meta#theme-color` / `styles.css` 的 `.theme-swatch.f-*`。
- v6.8.1 起日历头 / 本月支出 / 我的身份卡 = 增强毛玻璃中间色面板（`--panel-gloss` + `--panel-glass` + `--panel-edge`），
  块内字/线/涨跌逐条用 `--panel-ink` / `--panel-ink-2` / `--panel-accent` / `--panel-up` / `--panel-down`。
