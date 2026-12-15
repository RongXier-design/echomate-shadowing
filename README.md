# Rami: Repeat after me · 影子跟读

> **English intro** — Rami: Repeat after me is a macOS desktop app for practicing English by *shadowing* real YouTube videos.
> Paste a video link, and Rami fetches the captions, splits them into natural speaking units, and pauses after
> each one so you can repeat it out loud; press a key to record yourself and compare with the original.
> Tap any word for an offline English–Chinese dictionary entry, ask your own AI provider for an in-depth explanation,
> save words to a vocabulary book and review them with spaced repetition.
> Everything stays on your Mac: no account, no server; AI features use your own API key (BYOK).
> Apple silicon Macs only. The interface is in Chinese.

<details>
<summary><b>English quick start</b>: requirements, install, first launch (click to expand)</summary>

**Requirements**
- A Mac with Apple silicon (M1 or later). Intel Macs are not supported. Developed and tested on macOS 26; earlier versions are untested.
- The interface is in Chinese.
- Internet access the first time you load a video, and a network that can reach YouTube.

**Install**
1. Download `Rami-<version>-arm64.dmg` from the [latest release](https://github.com/RongXier-design/rami-repeat-after-me/releases/latest). The release page lists its sha256 (`shasum -a 256 <file>` to check).
2. Open the dmg, drag **Rami** into Applications, then eject the dmg.
3. Open Rami from Applications.

**If macOS blocks it**: Rami is not signed with an Apple Developer ID (it is ad-hoc signed), so macOS may refuse to open it the first time. Go to **System Settings → Privacy & Security**, find the message about Rami and click **Open Anyway**, then confirm with your login password. You may need to do this again after updating to a new version.
As a last resort, if macOS says the app "is damaged", run `xattr -dr com.apple.quarantine /Applications/Rami.app` in Terminal and open it again. Only do this for apps from sources you trust.

**Keychain prompt**: if macOS asks about `youtube-shadow-reading Safe Storage`, enter your login password and click **Always Allow** (it may ask a few times). Rami uses it to encrypt your API key; if you deny it, only the AI features stop working.

**First video**: Rami downloads [yt-dlp](https://github.com/yt-dlp/yt-dlp) (about 37 MB) from its GitHub releases to fetch captions. Videos you have loaded before keep working offline.

**API key (optional)**: everything except AI word explanations and punctuation for auto-generated captions works without one. In Settings, use any OpenAI-compatible provider (presets for OpenAI, DeepSeek, Qwen and Kimi) or Anthropic. Your provider bills you directly; with `gpt-4o` one explanation cost about US$0.01 in the author's tests (November 2026).

**Keys while shadowing**: Space continue · Enter record / stop · ← → previous / next · ↓ repeat · O original, then yours · M hide captions.

**Good to know**
- Your data stays in `~/Library/Application Support/youtube-shadow-reading/` on your Mac.
- Members-only, age-restricted and sign-in-only videos may not have captions Rami can fetch.
- If new videos suddenly fail to load captions, quit Rami, delete `~/Library/Application Support/youtube-shadow-reading/bin/yt-dlp` (only that file) and open Rami again; it downloads the latest yt-dlp.
- Rami is not affiliated with YouTube, Google, OpenAI, Anthropic or any AI provider. MIT licensed.

</details>

**Rami: Repeat after me**（简称 Rami）是一个用 YouTube 视频练英语「影子跟读」（shadowing）的 macOS 桌面应用：
贴一个视频链接，它把字幕切成一句一句的「跟读单元」，播完一句就停下来等你跟读；
遇到不认识的词，点一下就能查离线词典，想深入了解再请 AI 讲解；收藏的词进生词本，按间隔重复复习。

数据只存在你自己的电脑上，没有账号、没有服务器；AI 功能用你自己的 API key。

---

## 功能

- **影子跟读**：按自然停顿把字幕切成跟读单元，播到句末自动暂停；可以重复当前句、继续下一句。
- **跟读录音**：轮到你时按回车开始录、再按一次结束，可以回听「原声 → 我的」，也可以重录。
- **自动跟读**（可选，默认关）：开口自动录，读完静下来自动存下并播下一句；语音检测在本机运行，录音不上传。
- **字幕遮盖**：不遮盖 / 始终遮盖 / 边听边揭，练听力时用。
- **离线词典**：划词先查内置的英汉词典（60,916 个词条），马上出中文释义和音标，**不联网、不花钱、不需要 API key**；认得出变形（`stories` → `story`、`went` → `go`）。也可以在搜索框里查字幕里没有的词。
- **发音**：用系统自带的离线语音朗读单词和整句。
- **AI 解词**（需要 API key）：按需生成、边写边显示，讲意思、场景、搭配、易混词和「它在这个视频里是什么意思」；同一个词第二次直接用本机缓存，不再花钱。可以在设置里写一段「关于我」，让例子更贴近你的生活。
- **生词本与复习**：收藏时词典释义和 AI 讲解一起存下；按 SM-2 间隔重复复习，复习时不调用 AI、离线可用。
- **学习计时与打卡**：今日目标、近 30 天打卡日历、总累计；切到别的应用时计时自动停，切回来接着走。

### 快捷键和菜单

跟读时手不用离开键盘，键位也写在对应的按钮上：

| 键 | 做什么 |
|---|---|
| Space | 继续（播放这一句 / 下一句） |
| ↩ | 开始录音，再按一次结束 |
| ← → | 上一句 / 下一句 |
| ↓ | 重复本句 |
| L | 听我的 |
| O | 原声接我的 |
| M | 切换遮盖 |
| ⌘, | 打开设置 |

菜单栏里还有：

- **Rami › 设置…**（⌘,）：和顶栏的「设置」一样。
- **帮助 › 重新看一遍上手引导**：把第一次打开时的介绍和上手引导再走一遍。用的是引导自己的示例视频，走完或跳过后回到你原来的页面、视频和那一句；学习时长、生词、录音、设置都不受影响。

## 系统要求

- macOS，**只支持 Apple 芯片（M 系列，arm64）**，没有 Intel 版，Intel 芯片的 Mac 打不开。
  - 怎么查：点屏幕左上角的苹果菜单 →「关于本机」，看「芯片」那一行：写着 Apple M1 / M2 / M3 / M4 之类就可以；如果是「处理器」一行写着 Intel，就用不了。
- 开发和测试都在 macOS 26 上进行，更早的系统版本没有验证过。
- 界面是中文。
- 第一次加载视频需要联网（会自动下载约 37 MB 的 yt-dlp，见下文）。

## 安装

1. 到 **[Releases 最新版](https://github.com/RongXier-design/rami-repeat-after-me/releases/latest)** 页面下载 `Rami-<版本号>-arm64.dmg`（页面上写着它的 sha256，可以用 `shasum -a 256 <文件>` 核对）。2.1.0 及更早的版本还叫 EchoMate，文件名是 `EchoMate-<版本号>-arm64.dmg`。
2. 打开 dmg，把 **Rami** 拖进「应用程序」。
3. 打开 Rami。

### 以前装过 EchoMate

应用 2026-12 从 EchoMate 改名为 Rami。装好 Rami 之后，「应用程序」里的旧 EchoMate 不会自动消失，**把它拖进废纸篓就行**。
视频库、生词本、录音、学习时长和存下的 API key 都在原来的数据目录里，Rami 会接着用，不用重新设置。

### 被系统拦下、打不开怎么办

Rami 没有 Apple 开发者证书（是 ad-hoc 签名），所以第一次打开时 macOS 可能会拦下，提示「无法验证开发者」之类。按下面的顺序试：

1. 打开 **「系统设置 → 隐私与安全性」**，往下找到关于 Rami 的那一条，点 **「仍要打开」**，再输入登录密码确认。
2. 旧版 macOS 上也可以：在「应用程序」里**右键点 Rami →「打开」**，在弹出的对话框里再点「打开」。
3. 少数情况下可能提示 **「Rami 已损坏，无法打开」**：这时最后的办法是打开「终端」，运行下面这条命令，再重新打开 Rami。
   **只对你信任来源的 App 这样做**——它会去掉系统给下载文件加的「来自互联网」标记，让系统不再拦它。

   ```zsh
   xattr -dr com.apple.quarantine /Applications/Rami.app
   ```

放行一次之后，以后再打开同一个版本就不会再拦。换新版本时可能要再放行一次。

### 钥匙串授权框：点「始终允许」

如果弹出**钥匙串授权框**（里面提到 `youtube-shadow-reading Safe Storage`），输入这台 Mac 的登录密码，点 **「始终允许」**（不要点「允许」，那只放行这一次）。

- 可能会**连着弹几次**，每次都这样点；点完之后不会再问。
- Rami 用这一条钥匙串来加密保存你的 API key。点了「拒绝」的话，AI 解词和补标点会提示没有配置 key，其他功能照常能用。
- 不要在「钥匙串访问」里删掉 `youtube-shadow-reading Safe Storage`，否则之前存下的 key 就解不开了，要重新填。

### 装好之后

- **只从「应用程序」（或程序坞）打开 Rami。**
- **装完记得推出 dmg**（在访达侧边栏点 dmg 旁边的推出按钮）。dmg 挂着的时候，启动台 / 聚焦搜索里可能会多出一个 Rami，容易点错。
- **不填 API key 也能用**：离线词典查词、跟读、录音、生词本、复习、打卡都不需要 key；只有 AI 解词和自动字幕补标点要 key（见「API key 与费用」）。
- **数据只存在本机**：只有 AI 解词、自动字幕补标点时，才会把相关文本发给你自己配置的 AI 服务商（见「隐私」）。

### 第一次加载视频：自动下载 yt-dlp

抓 YouTube 字幕用的是开源工具 [yt-dlp](https://github.com/yt-dlp/yt-dlp)。它**不打进安装包**，第一次加载视频时会自动从 yt-dlp 的 GitHub 发布页下载（约 37 MB，需要联网），顶部会显示进度，下载完会校验完整性。

- 没网、下载失败、校验不通过时，会分别说明原因，并带一个「重试」按钮。
- 已经缓存过的视频不受影响，离线照样能打开、回放、跟读。
- yt-dlp 存在数据目录里，**重新安装 App 不会更新它**。

**yt-dlp 太旧、抓不到新视频的字幕时**：目前界面上还没有更新按钮（提示里写的 `npm run fetch:ytdlp` 是给开发者用的，装好的应用里用不了）。办法是：

1. 完全退出 Rami（⌘Q）；
2. 只删掉这一个文件，别的都不要动：
   `~/Library/Application Support/youtube-shadow-reading/bin/yt-dlp`
3. 重新打开 Rami，加载一个新视频，它就会重新下载最新版（需要联网）。

## API key 与费用

Rami 本身免费，没有订阅。**AI 解词**和**自动字幕补标点**（YouTube 自动生成的字幕没有标点，配了 key 才会自动补上）这两项要用你自己的 LLM API key（BYOK），费用由你的服务商按用量收取；不配 key 时，跟读、离线词典、生词本、复习、录音、打卡都能正常用。

- 在设置页填写：服务商类型、接口地址、模型名、API key。
  - 支持 **OpenAI 兼容接口**，设置页有一键预设：OpenAI、DeepSeek、通义千问、Kimi；
  - 也支持 **Anthropic**。
- 默认推荐模型是 OpenAI 的 `gpt-4o`（作者实际用下来，讲解出得快、效果够用）。
- 想要更细的讲解，可以在设置页把模型名换成 `gpt-5.6-terra`：它是推理型模型，每次讲解前要先想十几秒（卡片上会显示「模型还在思考」），费用约是 `gpt-4o` 的 3 倍。
- 费用参考：作者 2026-11 实测，用 `gpt-4o` 每次 AI 解词约 **0.01 美元**（`gpt-5.6-terra` 约 0.03 美元）。实际价格以你的服务商为准。
- 同一个词解过一次就存在本机，再看不再花钱；想重新讲一遍才点「重新解词」。
- API key 用 macOS 钥匙串加密后存在本机，不写进数据库、不写进日志。

## 隐私：数据只存在本机

- 你的视频库、字幕、生词本、复习进度、学习时长、录音，都存在本机的
  `~/Library/Application Support/youtube-shadow-reading/` 里。Rami 没有自己的服务器，不收集使用数据。
- 会联网的地方：
  - **YouTube**：播放视频，以及用 yt-dlp 从你自己的网络抓字幕；
  - **GitHub**：第一次加载视频时下载 yt-dlp；
  - **你配置的 LLM 服务商**（只在配了 key 之后）：
    - 点「AI 解词」时，发送你选中的词句、它所在的那句字幕和前后各两句、视频标题、你最近收藏的 20 个词，以及设置里的「关于我」（不想发就留空）；
    - 抓到的是没有标点的自动字幕时，会把这个视频的字幕文本发过去补标点。
- 卸载：把「应用程序」里的 Rami 拖进废纸篓；要连数据一起删，再删掉上面那个数据目录（录音、生词本都会没有，删之前想清楚）。

## 已知限制

- 只有 Apple 芯片（arm64）版本，没有 Intel 版，也没有 Windows / Linux 版。
- 没有 Apple 开发者证书（ad-hoc 签名）：每次换版本都可能要放行一次、点钥匙串授权。
- 离线词典是常用词档（60,916 个词条），很偏的词和大部分词组要靠 AI 解词。
- 第一次加载视频需要联网下载 yt-dlp；yt-dlp 暂时没有界面上的更新入口（办法见上文）。
- 年龄限制、会员专属、需要登录的视频可能抓不到字幕。
- 发音用系统语音，音色取决于你的 Mac 装了哪些英语语音。
- AI 讲解由模型生成，可能有错，请自行判断。

## 从源码构建

需要 Node.js 24 或以上、Apple 芯片的 Mac。

```zsh
npm install
npm run dev:tmp      # 用临时数据目录启动开发版（带测试种子数据，不碰你的真实数据）
npm test             # 单元测试（离线）
npm run e2e          # 端到端测试（离线，用替身字幕，不访问 YouTube）
npm run dist         # 打包出 dmg（在 dist/ 里；打完会删掉 dist 里那份未压缩的 Rami.app）
npm run dist:dir     # 只打 Rami.app、不打 dmg（打包版测试用它）
npm run shots        # 把每个画面截成图，默认窗口和最小窗口各一套（在 artifacts/shots/ 里）
```

### 端到端测试怎么跑

端到端有 600 多条，完整跑一轮要几分钟。下面三种跑法按改动大小选：

| 跑法 | 命令 | 什么时候用 | 大约多久 |
|---|---|---|---|
| 冒烟 | `npm run e2e:smoke` | 每次小改动之后先跑它。35 条，每个页面和主流程各一两条 | 约 30 秒 |
| 分组 | `npm run e2e:play` 等 | 改了哪一块就跑哪一组（见下） | 1 到 3 分钟：data 约 50 秒、onboard 约 1 分钟、lookup 约 1.5 分钟、shell 约 2.5 分钟、play 约 2.5 分钟 |
| 完整 | `npm run e2e` | 提 PR 前、合并分支后；改了 `src/store/player.ts`、`tests/e2e/fixtures.ts`、全局样式 `src/index.css` 或顶栏时 | 约 6 分钟（另加构建） |

分组：

- `e2e:play`：跟读、播放器、录音、播放选项、字幕栏、遮盖
- `e2e:lookup`：查词、AI 讲解、生词本、复习
- `e2e:shell`：顶栏、设置、今日已练、菜单、布局、骨架、动效
- `e2e:onboard`：首次引导、用到时才出现的提示、出错说明、钥匙串、启动画面
- `e2e:data`：视频库、升级、清理、抓字幕

注意：

- `npm run e2e` 会先构建；冒烟和分组命令**不构建**，跑的是 `out/` 里现成的产物。改了代码先 `npm run build`，不然测的是旧代码。
- 每个 spec 文件恰好属于一组，新加 spec 要写进 `package.json` 的某一组，`tests/unit/e2e-groups.test.ts` 会检查。想把一条用例放进冒烟，就在它上面加 `{ tag: '@smoke' }`。
- 默认 4 条同时跑。机器忙、或者在查偶发失败时，加 `E2E_WORKERS=1` 一条一条跑，比如 `E2E_WORKERS=1 npm run e2e:smoke`。
- 跑之前把声音的输入和输出都切回 Mac 自带的麦克风和扬声器。默认设备是蓝牙耳机时，录音相关的几条会失败（实测 8 条）（测试里模拟的麦克风录出来偏短），不是代码的问题。

- 在中国大陆 `npm install` 下载 Electron 很慢的话，可以先设 `ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/` 和 `ELECTRON_CUSTOM_DIR="{{ version }}"`（花括号原样写）。
- ⚠️ `npm run dev`（不带 `:tmp`）和直接双击 `dist/` 里打出来的 `.app` 都会使用**真实数据目录**；开发和试用请用 `npm run dev:tmp`。
- `npm run shots` 把每个画面截成图（输出在 `artifacts/shots/`，说明在 `scripts/shots.spec.ts` 文件头）。它会先构建，再给 `out/main/index.js` 打"不显示窗口"的补丁（`scripts/hide-windows.mjs`），几十次启动都不弹窗口。跑端到端测试时也不想看到窗口的话，`npm run build && npm run hide-windows` 之后再跑分组命令。补丁只改构建产物，正常启动的应用照常显示窗口。

## 免责声明

- 本项目是个人学习用的工具，**建议仅用于个人学习、非商业用途**（这是建议，不是许可证限制；许可证见下文）。
- Rami 与 YouTube、Google、OpenAI、Anthropic 以及其他任何 AI 服务商**均无关联**，也未获得它们的认可或赞助。
- 使用时请遵守 YouTube 的服务条款和所在地的法律法规；视频和字幕的版权归原作者所有，Rami 只在你本机播放视频、读取字幕，不下载视频。
- AI 生成的讲解可能有错误；词典释义也可能不适合具体语境。
- 软件按「现状」提供，不作任何担保（见 MIT 许可证）。

## 许可证与第三方

- 本项目以 [MIT 许可证](LICENSE) 发布，Copyright (c) 2026 Xixi Yan。
- 用到的第三方组件（Electron、React、ECDICT 离线词典、yt-dlp 等）及其许可证见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

## 致谢

- 感谢我的先生对小白如我的答疑解惑和赞助的 Claude 会员💗
- 感谢 Anthropic 的伟大产品。
