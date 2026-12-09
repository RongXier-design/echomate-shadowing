# 第三方组件与许可证（Third-Party Notices）

EchoMate 本身以 [MIT 许可证](LICENSE) 发布。它用到了下面这些第三方组件，各自的版权归原作者所有，按各自的许可证使用。

这份清单对应 **EchoMate 2.1.0**，由开发机上的 `node_modules` 整理而成（2026-12-05）；其中 yt-dlp 的部分（1.7 节和第 2 节）对应 2.1.0 之后把 yt-dlp 打进安装包的版本（2026-12-09 按 yt-dlp 官方仓库的说明核实）。分四类：

1. **随安装包分发的**：打进 `.app` 里、发给用户的组件；
2. **运行时下载的**：应用运行时从上游下载的（现在只有 yt-dlp 的新版本）；
3. **只用于测试的**：仓库里的测试夹具，不进安装包；
4. **许可证原文**。

---

## 1. 随安装包分发的组件

### 1.1 Electron 44.3.0（以及其中的 Chromium、Node.js 等）

- 许可证：MIT。版权声明（原文见第 4.6 节）：
  - Copyright (c) Electron contributors
  - Copyright (c) 2013-2020 GitHub Inc.
- Electron 内含 Chromium、Node.js、V8、FFmpeg 等大量组件，它们的许可证汇总在 Electron 官方发布包根目录的 **`LICENSES.chromium.html`** 里（对应版本的 `electron-v44.3.0-darwin-arm64.zip`，在 <https://github.com/electron/electron/releases> 下载；装好 `electron` npm 包后也在 `node_modules/electron/dist/LICENSES.chromium.html`）。
- ⚠️ 说明：EchoMate 2.1.0 的 `.app` 里**没有**附带 Electron 的 `LICENSE` 和 `LICENSES.chromium.html`（打包工具在 macOS 上默认不带）。计划在下一次打包时把这两个文件放进 `.app`；在那之前，以本文件和上面的出处为准。

### 1.2 npm 生产依赖（34 个）

`npm ls --omit=dev --all` 列出的生产依赖树。其中打进主进程的依赖在 `app.asar` 里，渲染进程用到的依赖由构建工具打包进 `out/renderer`。
MIT / ISC / BSD-3-Clause / Apache-2.0 / Unlicense 的许可证原文见第 4 节。

| 包 | 版本 | 许可证 | 版权声明 | 来源 |
|---|---|---|---|---|
| `@anthropic-ai/sdk` | 0.125.0 | MIT | Copyright 2023 Anthropic, PBC. | https://github.com/anthropics/anthropic-sdk-typescript |
| `@babel/runtime` | 7.29.7 | MIT | Copyright (c) 2014-present Sebastian McKenzie and other contributors | https://github.com/babel/babel |
| `@protobufjs/aspromise` | 1.1.2 | BSD-3-Clause | Copyright (c) 2016, Daniel Wirtz  All rights reserved. | https://github.com/dcodeIO/protobuf.js |
| `@protobufjs/base64` | 1.1.2 | BSD-3-Clause | Copyright (c) 2016, Daniel Wirtz  All rights reserved. | https://github.com/dcodeIO/protobuf.js |
| `@protobufjs/codegen` | 2.0.5 | BSD-3-Clause | Copyright (c) 2016, Daniel Wirtz  All rights reserved. | https://github.com/dcodeIO/protobuf.js |
| `@protobufjs/eventemitter` | 1.1.1 | BSD-3-Clause | Copyright (c) 2016, Daniel Wirtz  All rights reserved. | https://github.com/dcodeIO/protobuf.js |
| `@protobufjs/fetch` | 1.1.1 | BSD-3-Clause | Copyright (c) 2016, Daniel Wirtz  All rights reserved. | https://github.com/dcodeIO/protobuf.js |
| `@protobufjs/float` | 1.0.2 | BSD-3-Clause | Copyright (c) 2016, Daniel Wirtz  All rights reserved. | https://github.com/dcodeIO/protobuf.js |
| `@protobufjs/path` | 1.1.2 | BSD-3-Clause | Copyright (c) 2016, Daniel Wirtz  All rights reserved. | https://github.com/dcodeIO/protobuf.js |
| `@protobufjs/pool` | 1.1.0 | BSD-3-Clause | Copyright (c) 2016, Daniel Wirtz  All rights reserved. | https://github.com/dcodeIO/protobuf.js |
| `@protobufjs/utf8` | 1.1.2 | BSD-3-Clause | Copyright (c) 2016, Daniel Wirtz  All rights reserved. | https://github.com/protobufjs/protobuf.js |
| `@ricky0123/vad-web` | 0.0.31 | ISC | ricky0123（npm 包里没有 LICENSE 文件和版权行，按 package.json 的 license 字段） | https://github.com/ricky0123/vad |
| `@stablelib/base64` | 1.0.1 | MIT | Copyright (C) 2016 Dmitry Chestnykh | https://github.com/StableLib/stablelib |
| `@types/node` | 26.5.1 | MIT | Copyright (c) Microsoft Corporation.（仅类型声明，运行时不含它的代码） | https://github.com/DefinitelyTyped/DefinitelyTyped |
| `@types/react` | 19.3.0 | MIT | Copyright (c) Microsoft Corporation.（仅类型声明，运行时不含它的代码） | https://github.com/DefinitelyTyped/DefinitelyTyped |
| `better-sqlite3` | 13.0.3 | MIT | Copyright (c) 2017 Joshua Wise | https://github.com/WiseLibs/better-sqlite3 |
| `csstype` | 3.2.3 | MIT | Copyright (c) 2017-2018 Fredrik Nicol（仅类型声明，运行时不含它的代码） | https://github.com/frenic/csstype |
| `fast-sha256` | 1.3.0 | Unlicense | Dmitry Chestnykh（Unlicense：作者放弃版权，进入公有领域） | https://github.com/dchest/fast-sha256-js |
| `flatbuffers` | 25.9.23 | Apache-2.0 | The FlatBuffers project（Google）（npm 包里只有 Apache-2.0 原文，没有单独的版权行） | https://github.com/google/flatbuffers |
| `guid-typescript` | 1.0.9 | ISC | nicolas（npm 包里没有 LICENSE 文件，按 package.json） | https://github.com/NicolasDeveloper/guid-typescript |
| `json-schema-to-ts` | 3.1.1 | MIT | Copyright (c) 2020 Thomas Aribart | https://github.com/ThomasAribart/json-schema-to-ts |
| `long` | 5.3.2 | Apache-2.0 | Copyright 2009 The Closure Library Authors；Copyright 2020 Daniel Wirtz / The long.js Authors | https://github.com/dcodeIO/long.js |
| `node-addon-api` | 8.9.2 | MIT | Copyright (c) 2017 Node.js API collaborators | https://github.com/nodejs/node-addon-api |
| `onnxruntime-common` | 1.30.0 | MIT | Copyright (c) Microsoft Corporation（见源码文件头；npm 包里没有 LICENSE 文件） | https://github.com/Microsoft/onnxruntime |
| `onnxruntime-web` | 1.30.0 | MIT | Copyright (c) Microsoft Corporation（见源码文件头；npm 包里没有 LICENSE 文件） | https://github.com/Microsoft/onnxruntime |
| `platform` | 1.3.6 | MIT | Copyright 2014-2020 Benjamin Tan；Copyright 2011-2013 John-David Dalton | https://github.com/bestiejs/platform.js |
| `protobufjs` | 7.6.6 | BSD-3-Clause | Copyright (c) 2016, Daniel Wirtz  All rights reserved. | https://github.com/protobufjs/protobuf.js |
| `react` | 19.3.0 | MIT | Copyright (c) Meta Platforms, Inc. and affiliates. | https://github.com/react/react |
| `react-dom` | 19.3.0 | MIT | Copyright (c) Meta Platforms, Inc. and affiliates. | https://github.com/react/react |
| `scheduler` | 0.28.0 | MIT | Copyright (c) Meta Platforms, Inc. and affiliates. | https://github.com/react/react |
| `standardwebhooks` | 1.1.1 | MIT | Standard Webhooks（npm 包里没有 LICENSE 文件，按 package.json） | https://github.com/standard-webhooks/standard-webhooks |
| `ts-algebra` | 2.0.0 | MIT | Copyright (c) 2020 Thomas Aribart | https://github.com/ThomasAribart/ts-algebra |
| `undici-types` | 8.9.0 | MIT | Copyright (c) Matteo Collina and Undici contributors（仅类型声明，运行时不含它的代码） | https://github.com/nodejs/undici |
| `zustand` | 5.0.15 | MIT | Copyright (c) 2019 Paul Henschel | https://github.com/pmndrs/zustand |

- **Apache-2.0 的两个包**（`flatbuffers`、`long`）：许可证原文附在第 4.4 节。这两个 npm 包里**都没有 NOTICE 文件**，所以没有需要额外转载的 NOTICE 内容。
- `better-sqlite3` 内含 **SQLite**，SQLite 属于公有领域（public domain），<https://sqlite.org/copyright.html>。

### 1.3 ECDICT（离线英汉词典，`resources/dict/dict.db`）

- 来源：<https://github.com/skywind3000/ECDICT>，取自 commit `39cfb9672c0906b63569e0453c2e6abfb9ab182a`。
- 许可证：MIT，`Copyright (c) 2025 Linwei`（MIT 原文见第 4.1 节）。
- 应用里的 `dict.db` 是用仓库里的 `scripts/build-dict.mjs` 从 ECDICT 的数据筛选、转换出来的「常用词」档（60,916 个词条），只保留释义、音标、词形变化等几列。
- ⚠️ **如实说明**：ECDICT 是一份汇编而成的词典。它的 LICENSE 是纯 MIT，没有针对词条数据的单独条款；仓库里也没有说明每条词条最初来自哪里。所以**底层词条数据的来源和授权，我们无从得知**。如果你是相关权利人、认为有问题，请提 issue 联系。

### 1.4 Silero VAD（语音检测模型，`silero_vad_v5.onnx`）

- 来源：<https://github.com/snakers4/silero-vad>（模型文件随 `@ricky0123/vad-web` 一起发布，构建时拷进应用）。
- 许可证：MIT，Copyright (c) 2020-present Silero Team（MIT 原文见第 4.1 节）。
- 用途：自动跟读时在本机判断你是否读完，音频不离开你的电脑。

### 1.5 onnxruntime-web（在应用里运行上面的模型）

- 来源：<https://github.com/microsoft/onnxruntime>；应用里带的是它的 WebAssembly 运行时（`ort-wasm-simd-threaded.*`）。
- 许可证：MIT，Copyright (c) Microsoft Corporation（MIT 原文见第 4.1 节）。
- onnxruntime 自身引用的第三方组件，见上游的 `ThirdPartyNotices.txt`：<https://github.com/microsoft/onnxruntime/blob/main/ThirdPartyNotices.txt>。

### 1.6 应用图标与界面

- 应用图标和界面设计由作者自己制作，随本项目的 MIT 许可证发布。
- 界面只使用系统自带字体（苹方、San Francisco 等），没有内嵌字体文件。
- 单词和句子的朗读使用 macOS 自带的系统语音，不随应用分发。

### 1.7 yt-dlp（抓字幕用的可执行文件，`Contents/Resources/bin/yt-dlp_macos/`）

- 来源：<https://github.com/yt-dlp/yt-dlp>。安装包里带的是它官方发布的 macOS 文件夹版 `yt-dlp_macos.zip`（用 PyInstaller 打包的可执行文件，里面带着 Python 运行时和若干第三方库），打包时用 `npm run fetch:ytdlp` 从发布页下载、按官方的 `SHA2-256SUMS` 校验后解开。具体是哪个版本，见 `.app` 里的 `Contents/Resources/bin/yt-dlp_macos/.tag`（内容就是 yt-dlp 的发布版本号）。
- **未作修改**：包里的每个文件都和上游发布的逐字节相同，只多了上面那个记版本号的 `.tag`。
- **它是一个独立的程序**：EchoMate 只是在本机把它当作单独的进程运行来获取字幕，没有把它的代码并入 EchoMate。EchoMate 自己的代码仍然按 MIT 许可证发布。
- **许可证：GPLv3 或更高版本（GPLv3+）。** yt-dlp 自己的源码是 Unlicense（公有领域，原文见第 4.5 节），但这种打包好的可执行文件不是。yt-dlp 的 README「Licensing」一节（<https://github.com/yt-dlp/yt-dlp#licensing>）写明：
  > While yt-dlp is licensed under the Unlicense, many of the release files contain code from other projects with different licenses. Most notably, the PyInstaller-bundled executables include GPLv3+ licensed code, and as such the combined work is licensed under GPLv3+.
  - GPLv3 全文：<https://www.gnu.org/licenses/gpl-3.0.html>。
  - 其中各个第三方组件（Python、OpenSSL、SQLite、mutagen、curl_cffi、certifi、requests 等）的清单和许可证全文，在上游仓库的 [`THIRD_PARTY_LICENSES.txt`](https://github.com/yt-dlp/yt-dlp/blob/master/THIRD_PARTY_LICENSES.txt) 里；**同一份文件也随安装包附带**，在 `.app` 的 `Contents/Resources/bin/yt-dlp_macos/_internal/THIRD_PARTY_LICENSES.txt`，其中包含 GPLv3 的全文。
- **源码获取**：
  - yt-dlp 本身：<https://github.com/yt-dlp/yt-dlp>，和安装包里那份对应的是同名的发布标签（`https://github.com/yt-dlp/yt-dlp/releases/tag/<.tag 里的版本号>`，该页面上也有源码包 `yt-dlp.tar.gz`）。
  - 打包进去的第三方组件：上游在 `THIRD_PARTY_LICENSES.txt` 开头说明，源码可从各原项目获取（文件里列了每个项目的网址）；如果获取不到，yt-dlp 的维护者会按许可证义务提供，联系 maintainers@yt-dlp.org。
- 按 GPLv3，这个程序不附带任何担保；你可以按 GPLv3 的条款自由使用、修改和再分发它。

---

## 2. 运行时下载的组件

### yt-dlp 的新版本

- 安装包里已经带着一份 yt-dlp（见 1.7 节）。因为 YouTube 改版后旧版会抓不到字幕，应用最多每 7 天向 yt-dlp 官方的 GitHub 发布页（<https://github.com/yt-dlp/yt-dlp/releases>）检查一次；有新版时下载当时最新的 `yt-dlp_macos.zip`，校验 sha256 后存到本机数据目录（`~/Library/Application Support/youtube-shadow-reading/bin/yt-dlp_macos/`），之后用两份里版本新的那个。
- 下载下来的和安装包里带的是同一种发布文件，来源、许可证（GPLv3+）和源码获取方式都和 1.7 节相同。这一份是由你的电脑直接从上游下载的，不经过 EchoMate 的作者。

---

## 3. 只用于测试、不进安装包的夹具

下面这些文件在仓库的 `tests/fixtures/` 里，**只给自动化测试用，不会打进安装包**。

| 文件 | 内容与来源 | 用途 |
|---|---|---|
| `stanford-en.json3`、`stanford-long-en.json3` | YouTube 上 Steve Jobs 2005 年斯坦福大学毕业典礼演讲视频的**自动生成字幕**（YouTube 的 json3 字幕格式）的一部分。演讲和字幕的版权归各自的权利人所有。 | 测试字幕解析、断句、词级时间戳等 |
| `punctuated-en.json3` | 手写的字幕替身，其中几句引用了上面那场演讲里的短句 | 测试带标点字幕的断句 |
| `speaker-change-en.json3`、`tail-en.json3`、`tail-early-en.json3` | 手写的字幕替身 | 测试换人标记、视频结尾等边界情况 |
| `speech-16k.wav` | 用 macOS 自带的 `say` 命令合成的一段约 1.7 秒英语语音（`scripts/make-speech-fixture.mjs` 生成，16 kHz 单声道），**不是真人录音**。声音来自 Apple 的系统语音。 | 测试语音检测和跟读录音的整条链路 |
| `dict-words.json`、`bulk-vocab.ts`、`v20-library.ts` | 手写的测试数据 | 测试词典查询、生词本、升级 |

这些夹具以后会换成完全自制的数据。

---

## 4. 许可证原文

### 4.1 MIT License

适用于第 1.2 节里标 MIT 的包，以及 ECDICT、Silero VAD、onnxruntime-web。各自的版权行见上文（「Copyright (c) <年份> <版权人>」）。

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

### 4.2 ISC License

适用于 `@ricky0123/vad-web`、`guid-typescript`。

```text
Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF OR
IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.
```

### 4.3 BSD 3-Clause License（protobuf.js）

适用于 `protobufjs` 及 `@protobufjs/*`。以下是 `protobufjs` 包里的 LICENSE 原文：

```text
This license applies to all parts of protobuf.js except those files
either explicitly including or referencing a different license or
located in a directory containing a different LICENSE file.

---

Copyright (c) 2016, Daniel Wirtz  All rights reserved.

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are
met:

* Redistributions of source code must retain the above copyright
  notice, this list of conditions and the following disclaimer.
* Redistributions in binary form must reproduce the above copyright
  notice, this list of conditions and the following disclaimer in the
  documentation and/or other materials provided with the distribution.
* Neither the name of its author, nor the names of its contributors
  may be used to endorse or promote products derived from this software
  without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS
"AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT
LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR
A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT
OWNER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL,
SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT
LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE,
DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY
THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT
(INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.

---

Code generated by the command line utilities is owned by the owner
of the input file used when generating it. This code is not
standalone and requires a support library to be linked with it. This
support library is itself covered by the above license.
```

### 4.4 Apache License 2.0（flatbuffers、long）

`flatbuffers` 和 `long` 两个包里的 LICENSE 逐字相同，原文如下。两个包都没有 NOTICE 文件。

```text

                                 Apache License
                           Version 2.0, January 2004
                        http://www.apache.org/licenses/

   TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION

   1. Definitions.

      "License" shall mean the terms and conditions for use, reproduction,
      and distribution as defined by Sections 1 through 9 of this document.

      "Licensor" shall mean the copyright owner or entity authorized by
      the copyright owner that is granting the License.

      "Legal Entity" shall mean the union of the acting entity and all
      other entities that control, are controlled by, or are under common
      control with that entity. For the purposes of this definition,
      "control" means (i) the power, direct or indirect, to cause the
      direction or management of such entity, whether by contract or
      otherwise, or (ii) ownership of fifty percent (50%) or more of the
      outstanding shares, or (iii) beneficial ownership of such entity.

      "You" (or "Your") shall mean an individual or Legal Entity
      exercising permissions granted by this License.

      "Source" form shall mean the preferred form for making modifications,
      including but not limited to software source code, documentation
      source, and configuration files.

      "Object" form shall mean any form resulting from mechanical
      transformation or translation of a Source form, including but
      not limited to compiled object code, generated documentation,
      and conversions to other media types.

      "Work" shall mean the work of authorship, whether in Source or
      Object form, made available under the License, as indicated by a
      copyright notice that is included in or attached to the work
      (an example is provided in the Appendix below).

      "Derivative Works" shall mean any work, whether in Source or Object
      form, that is based on (or derived from) the Work and for which the
      editorial revisions, annotations, elaborations, or other modifications
      represent, as a whole, an original work of authorship. For the purposes
      of this License, Derivative Works shall not include works that remain
      separable from, or merely link (or bind by name) to the interfaces of,
      the Work and Derivative Works thereof.

      "Contribution" shall mean any work of authorship, including
      the original version of the Work and any modifications or additions
      to that Work or Derivative Works thereof, that is intentionally
      submitted to Licensor for inclusion in the Work by the copyright owner
      or by an individual or Legal Entity authorized to submit on behalf of
      the copyright owner. For the purposes of this definition, "submitted"
      means any form of electronic, verbal, or written communication sent
      to the Licensor or its representatives, including but not limited to
      communication on electronic mailing lists, source code control systems,
      and issue tracking systems that are managed by, or on behalf of, the
      Licensor for the purpose of discussing and improving the Work, but
      excluding communication that is conspicuously marked or otherwise
      designated in writing by the copyright owner as "Not a Contribution."

      "Contributor" shall mean Licensor and any individual or Legal Entity
      on behalf of whom a Contribution has been received by Licensor and
      subsequently incorporated within the Work.

   2. Grant of Copyright License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      copyright license to reproduce, prepare Derivative Works of,
      publicly display, publicly perform, sublicense, and distribute the
      Work and such Derivative Works in Source or Object form.

   3. Grant of Patent License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      (except as stated in this section) patent license to make, have made,
      use, offer to sell, sell, import, and otherwise transfer the Work,
      where such license applies only to those patent claims licensable
      by such Contributor that are necessarily infringed by their
      Contribution(s) alone or by combination of their Contribution(s)
      with the Work to which such Contribution(s) was submitted. If You
      institute patent litigation against any entity (including a
      cross-claim or counterclaim in a lawsuit) alleging that the Work
      or a Contribution incorporated within the Work constitutes direct
      or contributory patent infringement, then any patent licenses
      granted to You under this License for that Work shall terminate
      as of the date such litigation is filed.

   4. Redistribution. You may reproduce and distribute copies of the
      Work or Derivative Works thereof in any medium, with or without
      modifications, and in Source or Object form, provided that You
      meet the following conditions:

      (a) You must give any other recipients of the Work or
          Derivative Works a copy of this License; and

      (b) You must cause any modified files to carry prominent notices
          stating that You changed the files; and

      (c) You must retain, in the Source form of any Derivative Works
          that You distribute, all copyright, patent, trademark, and
          attribution notices from the Source form of the Work,
          excluding those notices that do not pertain to any part of
          the Derivative Works; and

      (d) If the Work includes a "NOTICE" text file as part of its
          distribution, then any Derivative Works that You distribute must
          include a readable copy of the attribution notices contained
          within such NOTICE file, excluding those notices that do not
          pertain to any part of the Derivative Works, in at least one
          of the following places: within a NOTICE text file distributed
          as part of the Derivative Works; within the Source form or
          documentation, if provided along with the Derivative Works; or,
          within a display generated by the Derivative Works, if and
          wherever such third-party notices normally appear. The contents
          of the NOTICE file are for informational purposes only and
          do not modify the License. You may add Your own attribution
          notices within Derivative Works that You distribute, alongside
          or as an addendum to the NOTICE text from the Work, provided
          that such additional attribution notices cannot be construed
          as modifying the License.

      You may add Your own copyright statement to Your modifications and
      may provide additional or different license terms and conditions
      for use, reproduction, or distribution of Your modifications, or
      for any such Derivative Works as a whole, provided Your use,
      reproduction, and distribution of the Work otherwise complies with
      the conditions stated in this License.

   5. Submission of Contributions. Unless You explicitly state otherwise,
      any Contribution intentionally submitted for inclusion in the Work
      by You to the Licensor shall be under the terms and conditions of
      this License, without any additional terms or conditions.
      Notwithstanding the above, nothing herein shall supersede or modify
      the terms of any separate license agreement you may have executed
      with Licensor regarding such Contributions.

   6. Trademarks. This License does not grant permission to use the trade
      names, trademarks, service marks, or product names of the Licensor,
      except as required for reasonable and customary use in describing the
      origin of the Work and reproducing the content of the NOTICE file.

   7. Disclaimer of Warranty. Unless required by applicable law or
      agreed to in writing, Licensor provides the Work (and each
      Contributor provides its Contributions) on an "AS IS" BASIS,
      WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or
      implied, including, without limitation, any warranties or conditions
      of TITLE, NON-INFRINGEMENT, MERCHANTABILITY, or FITNESS FOR A
      PARTICULAR PURPOSE. You are solely responsible for determining the
      appropriateness of using or redistributing the Work and assume any
      risks associated with Your exercise of permissions under this License.

   8. Limitation of Liability. In no event and under no legal theory,
      whether in tort (including negligence), contract, or otherwise,
      unless required by applicable law (such as deliberate and grossly
      negligent acts) or agreed to in writing, shall any Contributor be
      liable to You for damages, including any direct, indirect, special,
      incidental, or consequential damages of any character arising as a
      result of this License or out of the use or inability to use the
      Work (including but not limited to damages for loss of goodwill,
      work stoppage, computer failure or malfunction, or any and all
      other commercial damages or losses), even if such Contributor
      has been advised of the possibility of such damages.

   9. Accepting Warranty or Additional Liability. While redistributing
      the Work or Derivative Works thereof, You may choose to offer,
      and charge a fee for, acceptance of support, warranty, indemnity,
      or other liability obligations and/or rights consistent with this
      License. However, in accepting such obligations, You may act only
      on Your own behalf and on Your sole responsibility, not on behalf
      of any other Contributor, and only if You agree to indemnify,
      defend, and hold each Contributor harmless for any liability
      incurred by, or claims asserted against, such Contributor by reason
      of your accepting any such warranty or additional liability.

   END OF TERMS AND CONDITIONS

   APPENDIX: How to apply the Apache License to your work.

      To apply the Apache License to your work, attach the following
      boilerplate notice, with the fields enclosed by brackets "[]"
      replaced with your own identifying information. (Don't include
      the brackets!)  The text should be enclosed in the appropriate
      comment syntax for the file format. We also recommend that a
      file or class name and description of purpose be included on the
      same "printed page" as the copyright notice for easier
      identification within third-party archives.

   Copyright [yyyy] [name of copyright owner]

   Licensed under the Apache License, Version 2.0 (the "License");
   you may not use this file except in compliance with the License.
   You may obtain a copy of the License at

       http://www.apache.org/licenses/LICENSE-2.0

   Unless required by applicable law or agreed to in writing, software
   distributed under the License is distributed on an "AS IS" BASIS,
   WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
   See the License for the specific language governing permissions and
   limitations under the License.
```

### 4.5 The Unlicense（fast-sha256、yt-dlp 的源码）

以下是 `fast-sha256` 包里的 LICENSE 原文；yt-dlp 的源码使用同一份 Unlicense。⚠️ 安装包里带的 yt-dlp **可执行文件**不是按它授权的，而是 GPLv3+，见 1.7 节。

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

### 4.6 Electron 的 LICENSE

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
