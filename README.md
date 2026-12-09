# EchoMate · 影子跟读

> **English intro** — EchoMate is a macOS desktop app for practicing English by *shadowing* real YouTube videos.
> Paste a video link, and EchoMate fetches the captions, splits them into natural speaking units, and pauses after
> each one so you can repeat it out loud (or listen for your voice and continue automatically).
> Tap any word for an offline English–Chinese dictionary entry, ask your own AI provider for an in-depth explanation,
> save words to a vocabulary book and review them with spaced repetition.
> Everything stays on your Mac: no account, no server; AI features use your own API key (BYOK).
> Apple silicon Macs only. The interface is in Chinese.

EchoMate 是一个用 YouTube 视频练英语「影子跟读」（shadowing）的 macOS 桌面应用：
贴一个视频链接，它把字幕切成一句一句的「跟读单元」，播完一句就停下来等你跟读；
遇到不认识的词，点一下就能查离线词典，想深入了解再请 AI 讲解；收藏的词进生词本，按间隔重复复习。

数据只存在你自己的电脑上，没有账号、没有服务器；AI 功能用你自己的 API key。

---

## 功能

- **影子跟读**：按自然停顿把字幕切成跟读单元，播到句末自动暂停；可以重复当前句、继续下一句。
- **自动跟读**（可选）：本机语音检测（VAD）听到你读完，自动播下一句。
- **跟读录音**：每读一句录一条，可以回听「原声 → 我的」，也可以重录。
- **字幕遮盖**：不遮盖 / 始终遮盖 / 边听边揭，练听力时用。
- **离线词典**：划词先查内置的英汉词典（60,916 个词条），马上出中文释义和音标，**不联网、不花钱、不需要 API key**；认得出变形（`stories` → `story`、`went` → `go`）。也可以在搜索框里查字幕里没有的词。
- **发音**：用系统自带的离线语音朗读单词和整句；跟读时点发音，朗读期间暂停收音。
- **AI 解词**（需要 API key）：按需生成、边写边显示，讲意思、场景、搭配、易混词和「它在这个视频里是什么意思」；同一个词第二次直接用本机缓存，不再花钱。可以在设置里写一段「关于我」，让例子更贴近你的生活。
- **生词本与复习**：收藏时词典释义和 AI 讲解一起存下；按 SM-2 间隔重复复习，复习时不调用 AI、离线可用。
- **学习计时与打卡**：今日目标、近 30 天打卡日历、总累计。

## 系统要求

- macOS，**只支持 Apple 芯片（M 系列，arm64）**，没有 Intel 版，Intel 芯片的 Mac 打不开。
  - 怎么查：点屏幕左上角的苹果菜单 →「关于本机」，看「芯片」那一行：写着 Apple M1 / M2 / M3 / M4 之类就可以；如果是「处理器」一行写着 Intel，就用不了。
- 开发和测试都在 macOS 26 上进行，更早的系统版本没有验证过。
- 界面是中文。
- 加载新视频需要联网（视频和字幕都来自 YouTube）。抓字幕用的 yt-dlp 已经在安装包里，不用另外下载（见下文）。

## 安装

1. 到本仓库的 **Releases** 页面下载 `EchoMate-<版本号>-arm64.dmg`（页面上写着它的 sha256，可以用 `shasum -a 256 <文件>` 核对）。
2. 打开 dmg，把 **EchoMate** 拖进「应用程序」。
3. 打开 EchoMate。

### 被系统拦下、打不开怎么办

EchoMate 没有 Apple 开发者证书（是 ad-hoc 签名），所以第一次打开时 macOS 可能会拦下，提示「无法验证开发者」之类。按下面的顺序试：

1. 打开 **「系统设置 → 隐私与安全性」**，往下找到关于 EchoMate 的那一条，点 **「仍要打开」**，再输入登录密码确认。
2. 旧版 macOS 上也可以：在「应用程序」里**右键点 EchoMate →「打开」**，在弹出的对话框里再点「打开」。
3. 如果提示 **「EchoMate 已损坏，无法打开」**（**待确认会不会出现**）：最后的办法是打开「终端」，运行下面这条命令，再重新打开 EchoMate。
   **只对你信任来源的 App 这样做**——它会去掉系统给下载文件加的「来自互联网」标记，让系统不再拦它。

   ```zsh
   xattr -dr com.apple.quarantine /Applications/EchoMate.app
   ```

放行一次之后，以后再打开同一个版本就不会再拦。换新版本时可能要再放行一次。

### 钥匙串授权框：点「始终允许」

如果弹出**钥匙串授权框**（里面提到 `youtube-shadow-reading Safe Storage`），输入这台 Mac 的登录密码，点 **「始终允许」**（不要点「允许」，那只放行这一次）。

- 可能会**连着弹几次**，每次都这样点；点完之后不会再问。
- EchoMate 用这一条钥匙串来加密保存你的 API key。点了「拒绝」的话，AI 解词和补标点会提示没有配置 key，其他功能照常能用。
- 不要在「钥匙串访问」里删掉 `youtube-shadow-reading Safe Storage`，否则之前存下的 key 就解不开了，要重新填。

### 装好之后

- **只从「应用程序」（或程序坞）打开 EchoMate。**
- **装完记得推出 dmg**（在访达侧边栏点 dmg 旁边的推出按钮）。dmg 挂着的时候，启动台 / 聚焦搜索里可能会多出一个 EchoMate，容易点错。
- **不填 API key 也能用**：离线词典查词、跟读、录音、生词本、复习、打卡都不需要 key；只有 AI 解词和自动字幕补标点要 key（见「API key 与费用」）。
- **数据只存在本机**：只有 AI 解词、自动字幕补标点时，才会把相关文本发给你自己配置的 AI 服务商（见「隐私」）。

### 字幕工具 yt-dlp：安装包自带，后台自动更新

抓 YouTube 字幕用的是开源工具 [yt-dlp](https://github.com/yt-dlp/yt-dlp)。它**已经打在安装包里**（所以装好后的应用比 2.1.0 大了约 130 MB），装好就能用，第一次加载视频不需要先下载它。

- **装好后第一次加载视频可能要多等十几秒**：macOS 第一次运行新装的程序要检查一遍，之后每次只要零点几秒。应用启动后会在后台先把这一步做掉，所以打开应用后过一会儿再贴链接，通常感觉不到。
- **自动更新**：YouTube 改版后旧的 yt-dlp 会抓不到字幕，所以应用**最多每 7 天**在启动后向 yt-dlp 的 GitHub 发布页问一次有没有新版；有的话在后台下载（约 54 MB），校验完整性后存到数据目录，之后就用新的。整个过程不打扰你；没网或下载失败就继续用现有的那份，下次启动再试。
- 更新下来的那份存在数据目录里（`~/Library/Application Support/youtube-shadow-reading/bin/`），安装包里的那份不会被改动。两份里哪个版本新就用哪个，所以装新版 EchoMate 也会带来新的 yt-dlp。
- 已经缓存过的视频不受这些影响，离线照样能打开、回放、跟读。

**抓不到新视频的字幕、想马上更新 yt-dlp 时**：目前界面上还没有更新按钮（提示里写的 `npm run fetch:ytdlp` 是给开发者用的，装好的应用里用不了）。办法是让它不等 7 天、立刻检查一次：

1. 完全退出 EchoMate（⌘Q）；
2. 只删掉这一个文件（它只记着"上次什么时候检查过更新"），别的都不要动：
   `~/Library/Application Support/youtube-shadow-reading/bin/.update-checked`
   （没有这个文件就跳过这一步。它的名字以点开头，访达里按 ⌘⇧. 才看得见。）
3. 联网后重新打开 EchoMate，等一两分钟让它在后台下载完，再加载视频。

## API key 与费用

EchoMate 本身免费，没有订阅。**AI 解词**和**自动字幕补标点**（YouTube 自动生成的字幕没有标点，配了 key 才会自动补上）这两项要用你自己的 LLM API key（BYOK），费用由你的服务商按用量收取；不配 key 时，跟读、离线词典、生词本、复习、录音、打卡都能正常用。

- 在设置页填写：服务商类型、接口地址、模型名、API key。
  - 支持 **OpenAI 兼容接口**，设置页有一键预设：OpenAI、DeepSeek、通义千问、Kimi；
  - 也支持 **Anthropic**。
- 默认推荐模型是 OpenAI 的 `gpt-5.6-terra`（作者对比几个模型的讲解质量后选的）。它是推理型模型，第一次讲解前可能要想十几秒到半分钟，卡片上会显示「模型还在思考」。
- 费用参考：作者 2026-11 实测，用 `gpt-5.6-terra` 每次 AI 解词约 **0.03 美元**；换便宜的模型会更省。实际价格以你的服务商为准。
- 同一个词解过一次就存在本机，再看不再花钱；想重新讲一遍才点「重新解词」。
- API key 用 macOS 钥匙串加密后存在本机，不写进数据库、不写进日志。

## 隐私：数据只存在本机

- 你的视频库、字幕、生词本、复习进度、学习时长、录音，都存在本机的
  `~/Library/Application Support/youtube-shadow-reading/` 里。EchoMate 没有自己的服务器，不收集使用数据。
- 会联网的地方：
  - **YouTube**：播放视频，以及用 yt-dlp 从你自己的网络抓字幕；
  - **GitHub**：最多每 7 天检查一次 yt-dlp 有没有新版，有新版时下载它（只是普通的下载请求，不发送你的任何数据）；
  - **你配置的 LLM 服务商**（只在配了 key 之后）：
    - 点「AI 解词」时，发送你选中的词句、它所在的那句字幕和前后各两句、视频标题、你最近收藏的 20 个词，以及设置里的「关于我」（不想发就留空）；
    - 抓到的是没有标点的自动字幕时，会把这个视频的字幕文本发过去补标点。
- 卸载：把「应用程序」里的 EchoMate 拖进废纸篓；要连数据一起删，再删掉上面那个数据目录（录音、生词本都会没有，删之前想清楚）。

## 已知限制

- 只有 Apple 芯片（arm64）版本，没有 Intel 版，也没有 Windows / Linux 版。
- 没有 Apple 开发者证书（ad-hoc 签名）：每次换版本都可能要放行一次、点钥匙串授权。
- 离线词典是常用词档（60,916 个词条），很偏的词和大部分词组要靠 AI 解词。
- yt-dlp 会在后台自动更新，但暂时没有界面上的手动更新入口（办法见上文）。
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
npm run fetch:ytdlp  # 取得随包分发的 yt-dlp（从它的 GitHub 发布页下载约 54 MB，放到 resources/bin/，不进版本库）
npm run dist         # 打包出 dmg（在 dist/ 里）；没跑过上一步会报错并提示
```

- 在中国大陆 `npm install` 下载 Electron 很慢的话，可以先设 `ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/` 和 `ELECTRON_CUSTOM_DIR="{{ version }}"`（花括号原样写）。
- ⚠️ `npm run dev`（不带 `:tmp`）和直接双击 `dist/` 里打出来的 `.app` 都会使用**真实数据目录**；开发和试用请用 `npm run dev:tmp`。

## 免责声明

- 本项目是个人学习用的工具，**建议仅用于个人学习、非商业用途**（这是建议，不是许可证限制；许可证见下文）。
- EchoMate 与 YouTube、Google、OpenAI、Anthropic 以及其他任何 AI 服务商**均无关联**，也未获得它们的认可或赞助。
- 使用时请遵守 YouTube 的服务条款和所在地的法律法规；视频和字幕的版权归原作者所有，EchoMate 只在你本机播放视频、读取字幕，不下载视频。
- AI 生成的讲解可能有错误；词典释义也可能不适合具体语境。
- 软件按「现状」提供，不作任何担保（见 MIT 许可证）。

## 许可证与第三方

- 本项目以 [MIT 许可证](LICENSE) 发布，Copyright (c) 2026 Xixi Yan。
- 用到的第三方组件（Electron、React、ECDICT 离线词典、Silero VAD、onnxruntime-web、yt-dlp 等）及其许可证见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
- 安装包里附带的 yt-dlp 可执行文件是一个独立的程序，**按 GPLv3 或更高版本授权**（不是 MIT），它的许可证和源码获取方式见 THIRD_PARTY_NOTICES.md 的 1.7 节。

## 致谢

- 感谢我的先生对小白如我的答疑解惑和赞助的 Claude 会员💗
- 感谢 Anthropic 的伟大产品。
