# 第三方字体声明

本目录的字体内嵌在应用中，随应用一起分发，不依赖外部 CDN（家庭 NAS 常在离线或内网环境使用）。

| 文件 | 字体 | 来源 | 许可证 |
|---|---|---|---|
| `epilogue-latin.woff2` | Epilogue（可变字重 400–700，Latin 子集） | https://fonts.google.com/specimen/Epilogue | SIL Open Font License 1.1 |
| `jetbrainsmono-latin.woff2` | JetBrains Mono（可变字重 400–500，Latin 子集） | https://fonts.google.com/specimen/JetBrains+Mono | SIL Open Font License 1.1 |

两份字体均从 Google Fonts 官方 `fonts.gstatic.com` 下载原始 woff2 文件，未作修改。
字体仅用于拉丁字母与数字（日期、时间、金额、角标），中文由系统字体渲染；`unicode-range` 已限制为 Latin 子集。

SIL Open Font License 1.1 全文：https://openfontlicense.org/
