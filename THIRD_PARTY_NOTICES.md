# 第三方组件与许可证（Third-Party Notices）

EchoMate 本身以 [MIT 许可证](LICENSE) 发布。它用到了下面这些第三方组件，各自的版权归原作者所有，按各自的许可证使用。

这份清单最初对应 **EchoMate 2.1.0**，由开发机上的 `node_modules` 整理而成（2026-12-05）。

2026-12-09 按 v2.2 的依赖更新：「自动跟读」（本机语音检测）整个去掉了，`@ricky0123/vad-web`、Silero VAD 模型、onnxruntime-web 以及它们带进来的依赖（protobuf.js、flatbuffers、long 等）**不再随安装包分发**，已从清单里删去；只为它们存在的 ISC、BSD 3-Clause、Apache 2.0 三节许可证原文也一并删去。现在的生产依赖以 `package-lock.json` 为准。

同一天界面里的图标统一换成 Lucide（第 1.5 节），ISC 许可证原文重新加了回来（第 4.4 节）。

分四类：

1. **随安装包分发的**：打进 `.app` 里、发给用户的组件；
2. **运行时下载的**：不在安装包里，应用第一次用到时从上游下载；
3. **只用于测试的**：仓库里的测试夹具，不进安装包；
4. **许可证原文**。

---

## 1. 随安装包分发的组件

### 1.1 Electron 44.3.0（以及其中的 Chromium、Node.js 等）

- 许可证：MIT。版权声明（原文见第 4.3 节）：
  - Copyright (c) Electron contributors
  - Copyright (c) 2013-2020 GitHub Inc.
- Electron 内含 Chromium、Node.js、V8、FFmpeg 等大量组件，它们的许可证汇总在 Electron 官方发布包根目录的 **`LICENSES.chromium.html`** 里（对应版本的 `electron-v44.3.0-darwin-arm64.zip`，在 <https://github.com/electron/electron/releases> 下载；装好 `electron` npm 包后也在 `node_modules/electron/dist/LICENSES.chromium.html`）。
- ⚠️ 说明：EchoMate 2.1.0 的 `.app` 里**没有**附带 Electron 的 `LICENSE` 和 `LICENSES.chromium.html`（打包工具在 macOS 上默认不带）。计划在下一次打包时把这两个文件放进 `.app`；在那之前，以本文件和上面的出处为准。

### 1.2 npm 生产依赖（15 个）

`npm ls --omit=dev --all` 列出的生产依赖树。其中打进主进程的依赖在 `app.asar` 里，渲染进程用到的依赖由构建工具打包进 `out/renderer`。
MIT / Unlicense 的许可证原文见第 4 节。

| 包 | 版本 | 许可证 | 版权声明 | 来源 |
|---|---|---|---|---|
| `@anthropic-ai/sdk` | 0.125.0 | MIT | Copyright 2023 Anthropic, PBC. | https://github.com/anthropics/anthropic-sdk-typescript |
| `@babel/runtime` | 7.29.7 | MIT | Copyright (c) 2014-present Sebastian McKenzie and other contributors | https://github.com/babel/babel |
| `@stablelib/base64` | 1.0.1 | MIT | Copyright (C) 2016 Dmitry Chestnykh | https://github.com/StableLib/stablelib |
| `@types/react` | 19.3.0 | MIT | Copyright (c) Microsoft Corporation.（仅类型声明，运行时不含它的代码） | https://github.com/DefinitelyTyped/DefinitelyTyped |
| `better-sqlite3` | 13.0.3 | MIT | Copyright (c) 2017 Joshua Wise | https://github.com/WiseLibs/better-sqlite3 |
| `csstype` | 3.2.3 | MIT | Copyright (c) 2017-2018 Fredrik Nicol（仅类型声明，运行时不含它的代码） | https://github.com/frenic/csstype |
| `fast-sha256` | 1.3.0 | Unlicense | Dmitry Chestnykh（Unlicense：作者放弃版权，进入公有领域） | https://github.com/dchest/fast-sha256-js |
| `json-schema-to-ts` | 3.1.1 | MIT | Copyright (c) 2020 Thomas Aribart | https://github.com/ThomasAribart/json-schema-to-ts |
| `node-addon-api` | 8.9.2 | MIT | Copyright (c) 2017 Node.js API collaborators | https://github.com/nodejs/node-addon-api |
| `react` | 19.3.0 | MIT | Copyright (c) Meta Platforms, Inc. and affiliates. | https://github.com/react/react |
| `react-dom` | 19.3.0 | MIT | Copyright (c) Meta Platforms, Inc. and affiliates. | https://github.com/react/react |
| `scheduler` | 0.28.0 | MIT | Copyright (c) Meta Platforms, Inc. and affiliates. | https://github.com/react/react |
| `standardwebhooks` | 1.1.1 | MIT | Standard Webhooks（npm 包里没有 LICENSE 文件，按 package.json） | https://github.com/standard-webhooks/standard-webhooks |
| `ts-algebra` | 2.0.0 | MIT | Copyright (c) 2020 Thomas Aribart | https://github.com/ThomasAribart/ts-algebra |
| `zustand` | 5.0.15 | MIT | Copyright (c) 2019 Paul Henschel | https://github.com/pmndrs/zustand |

- `better-sqlite3` 内含 **SQLite**，SQLite 属于公有领域（public domain），<https://sqlite.org/copyright.html>。

### 1.3 ECDICT（离线英汉词典，`resources/dict/dict.db`）

- 来源：<https://github.com/skywind3000/ECDICT>，取自 commit `39cfb9672c0906b63569e0453c2e6abfb9ab182a`。
- 许可证：MIT，`Copyright (c) 2025 Linwei`（MIT 原文见第 4.1 节）。
- 应用里的 `dict.db` 是用仓库里的 `scripts/build-dict.mjs` 从 ECDICT 的数据筛选、转换出来的「常用词」档（60,916 个词条），只保留释义、音标、词形变化等几列。
- ⚠️ **如实说明**：ECDICT 是一份汇编而成的词典。它的 LICENSE 是纯 MIT，没有针对词条数据的单独条款；仓库里也没有说明每条词条最初来自哪里。所以**底层词条数据的来源和授权，我们无从得知**。如果你是相关权利人、认为有问题，请提 issue 联系。

### 1.4 应用图标与界面

- 应用图标和界面设计由作者自己制作，随本项目的 MIT 许可证发布。界面里的线条图标除外，见第 1.5 节。
- 界面只使用系统自带字体（苹方、San Francisco 等），没有内嵌字体文件。
- 单词和句子的朗读使用 macOS 自带的系统语音，不随应用分发。

### 1.5 Lucide 图标（界面里的线条图标）

- 来源：<https://lucide.dev>（<https://github.com/lucide-icons/lucide>），路径抄自 `lucide-static` 1.89.0，没有装它的 npm 包。抄进来的在 `src/components/Icon.tsx`，随渲染进程的代码一起打进安装包。
- 用到的图标：`check`、`x`、`minus`、`mic`、`volume-2`、`rotate-ccw`、`arrow-left-right`。只把线宽从 2 改成了 1.5，路径没动。
- 许可证：ISC，`Copyright (c) 2026 Lucide Icons and Contributors`（原文见第 4.4 节）。
- 其中 `check`、`x`、`minus` 源自 Feather（<https://github.com/feathericons/feather>），MIT，`Copyright (c) 2013-present Cole Bemis`（MIT 原文见第 4.1 节）。
- 播放三角（`play-solid`）是作者自己画的，不属于 Lucide。

---

## 2. 运行时下载的组件

### yt-dlp

- 来源：<https://github.com/yt-dlp/yt-dlp>。
- 许可证：Unlicense（公有领域，原文见第 4.2 节）。
- **不在安装包里**：第一次抓字幕时，应用从 yt-dlp 官方的 GitHub 发布页下载当时最新的 macOS 版本，校验 sha256 后存到本机数据目录（`~/Library/Application Support/youtube-shadow-reading/bin/yt-dlp`）。EchoMate 只是在本机调用它来获取字幕。

---

## 3. 只用于测试、不进安装包的夹具

下面这些文件在仓库的 `tests/fixtures/` 里，**只给自动化测试用，不会打进安装包**。

| 文件 | 内容与来源 | 用途 |
|---|---|---|
| `stanford-en.json3`、`stanford-long-en.json3` | YouTube 上 Steve Jobs 2005 年斯坦福大学毕业典礼演讲视频的**自动生成字幕**（YouTube 的 json3 字幕格式）的一部分。演讲和字幕的版权归各自的权利人所有。 | 测试字幕解析、断句、词级时间戳等 |
| `punctuated-en.json3` | 手写的字幕替身，其中几句引用了上面那场演讲里的短句 | 测试带标点字幕的断句 |
| `speaker-change-en.json3`、`tail-en.json3`、`tail-early-en.json3` | 手写的字幕替身 | 测试换人标记、视频结尾等边界情况 |
| `dict-words.json`、`bulk-vocab.ts`、`v20-library.ts` | 手写的测试数据 | 测试词典查询、生词本、升级 |

这些夹具以后会换成完全自制的数据。

---

## 4. 许可证原文

### 4.1 MIT License

适用于第 1.2 节里标 MIT 的包，以及 ECDICT。各自的版权行见上文（「Copyright (c) <年份> <版权人>」）。

```text
Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

### 4.2 The Unlicense（fast-sha256、yt-dlp）

以下是 `fast-sha256` 包里的 LICENSE 原文；yt-dlp 使用同一份 Unlicense。

```text
This is free and unencumbered software released into the public domain.

Anyone is free to copy, modify, publish, use, compile, sell, or
distribute this software, either in source code form or as a compiled
binary, for any purpose, commercial or non-commercial, and by any
means.

In jurisdictions that recognize copyright laws, the author or authors
of this software dedicate any and all copyright interest in the
software to the public domain. We make this dedication for the benefit
of the public at large and to the detriment of our heirs and
successors. We intend this dedication to be an overt act of
relinquishment in perpetuity of all present and future rights to this
software under copyright law.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT.
IN NO EVENT SHALL THE AUTHORS BE LIABLE FOR ANY CLAIM, DAMAGES OR
OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE,
ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR
OTHER DEALINGS IN THE SOFTWARE.

For more information, please refer to <http://unlicense.org>
```

### 4.3 Electron 的 LICENSE

```text
Copyright (c) Electron contributors
Copyright (c) 2013-2020 GitHub Inc.

Permission is hereby granted, free of charge, to any person obtaining
a copy of this software and associated documentation files (the
"Software"), to deal in the Software without restriction, including
without limitation the rights to use, copy, modify, merge, publish,
distribute, sublicense, and/or sell copies of the Software, and to
permit persons to whom the Software is furnished to do so, subject to
the following conditions:

The above copyright notice and this permission notice shall be
included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE
LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION
OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION
WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
```

### 4.4 ISC License（Lucide）

```text
ISC License

Copyright (c) 2026 Lucide Icons and Contributors

Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF
OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.
```
