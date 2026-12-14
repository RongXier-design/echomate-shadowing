# 架构决策记录（ADR）— YouTube 影子跟读应用

> 文档性质：架构决策记录（Architecture Decision Record）。记录关键技术选型、依据、已知风险与待决问题，作为后续开发的依据。
> 最后更新：2026-12-14（ADR-9 补记：换上 R 标志和品牌字 Bodoni Moda）；此前 2026-12-13（新增 ADR-9：产品改名为「Rami: Repeat after me」）；此前 2026-12-11（ADR-4 恢复：v2.3 把自动跟读加回来，可选、默认关）；此前 2026-12-09（ADR-4 废止：v2.2 去掉自动跟读和 VAD）； 2026-12-04（新增 ADR-8：发音只用系统朗读，推翻 v2.1 TDD §5.4 的「A 增强」）、2026-09-15
> 来源：与 AI 的多轮技术讨论。
> 说明：文中引用的 TDD / BACKLOG 编号是内部设计文档，未公开。

---

## 0. 一句话总纲

在"**开源** + **不自建/不运维服务器**"两个硬约束下，本应用采用 **桌面应用（Electron 或 Tauri）** 形态，
把「抓字幕、断句、语音检测」三块难点全部用开源工具在**用户本机**跑完，
AI 能力用 **BYOK（用户自带 API Key）**，数据用**本地 SQLite**，从而实现**零服务器**运维。

---

## 1. 背景与目标（Context）

要做一个帮助英语学习者用 YouTube 视频（尤其 vlog）做"影子跟读"的应用。核心功能：
1. 播放视频时生成字幕，并按 native 讲话习惯断句、暂停，方便跟读；
2. 影子跟读模式：自动暂停，检测到用户跟读完成后继续播放；支持点任意一句**回切重播**；
3. 全程**不下载视频**；
4. 跟读后仍可看全文，可选中查词/词组/句子 → AI 返回发音、中文释义、每个释义下的例句与常见表达（标注使用场合），可收藏；
5. 复习模式：按记忆曲线/用户设定的频率，推送并展示学习内容；
6. 练习模式：基于用户学过的语料（视频文本 + 收藏内容）做 role-play；
7. 用户也可自定义 role-play 主题（如租房），结合用户信息与已学语料生成贴近现实的对话/答复；
8. "学过的语料" = YouTube 视频文本 + 搜索并收藏的内容；
9. 形态可从插件/网页起步，后期考虑桌面应用。

### 两个硬约束（本 ADR 的决策前提）
- **开源**：代码公开。→ 不能在代码里内置任何私有密钥。
- **作者不运维服务器**：不承担云服务器成本与运维。

---

## 2. 已定决策（Decisions）

### ADR-1：应用形态 = 桌面应用（Electron 或 Tauri）  ✅ 已定
**决策**：采用桌面应用形态，而非浏览器扩展或纯网页。

**依据**：
- 只有桌面应用能**本地打包并调用外部开源工具**（尤其 yt-dlp），这是抓字幕最稳的路径；扩展和网页都做不到。
- 开源 + 无服务器的目标，天然适合"全部在用户本机运行"的桌面形态。
- 桌面应用**没有应用商店审核**这道坎（抓字幕逻辑放 Chrome Web Store 很可能被拒）；GitHub 直接发布即可。
- 纯网页因 **CORS** 根本抓不到 YouTube 字幕（见 ADR-2），首先被排除。

**Electron vs Tauri**（✅ 已定：Electron，2026-09-15）：
- Electron = Chromium + Node.js，生态直接、与现有 React/Node 知识最近、安装包较大。
- Tauri = 系统 WebView + Rust 后端层，安装包更小、更省资源，但深入 native 能力时会碰到 Rust。
- **决定用 Electron**：复用现有 React/Node 技术栈、零额外语言成本；调用 yt-dlp 子进程用 Node `child_process` 最顺手；安装包体积非当前优先级。Tauri 瘦身留作 v3 备选（不丢）。

**被放弃的方案**：
- 纯网页：CORS 挡住字幕获取，出局。
- 浏览器扩展：唯一不可替代的价值是"在真·YouTube 页面上叠加跟读层"；若不执着于此，桌面更省心，且能打包 yt-dlp。作为**未来可选前端**保留，但非主线。

---

### ADR-2：字幕获取 = 本机调用 yt-dlp（用户 IP，不下载视频）  ✅ 已定
**决策**：桌面应用打包/调用 **yt-dlp**，从**用户本机、用用户住宅 IP**获取字幕；只取字幕、不下载视频。

**依据**：
- **CORS 事实**：纯网页 `fetch` youtube.com 的 timedtext 会被浏览器 CORS 拦截、读不到返回；扩展（有 host_permissions）和桌面（Electron main / Tauri Rust 发的非浏览器请求）不受此限。→ 网页出局，桌面可行。
- **住宅 IP 优势**：请求从用户自己的网络发出，分散在各用户的住宅 IP，显著降低"数据中心 IP 被 429/封锁"的风险（对比：所有请求集中经作者的一台云服务器 → 一个 IP 高频 → 易被风控）。
- **yt-dlp 的价值**：抓 YouTube 内容的开源事实标准，社区活跃、修复快；**内部已处理 pot token / 播放器签名**这套脏活（自己拼 timedtext URL 很脆，还常因缺 token 返回空）。
- **不下载视频**：`yt-dlp --write-auto-subs --skip-download`（配合 `--sub-format`）只拉字幕轨，满足约束。
- 自动字幕（ASR，kind="asr"）与人工上传字幕**都能取**，英语 vlog 覆盖率高。

**已知风险（未被完全消除，见第 4 节）**：
- 接口脆弱性：YouTube 偶尔仍会搞挂 yt-dlp → 需定期更新打包版本或支持自更新（风险从"自写代码天天崩"降为"跟随上游更新"）。
- 受限视频：年龄限制/会员专属/需登录的可能仍取不到。
- 429/IP：个人使用量级基本不触发，但非绝对为零。
- 合规：使用 yt-dlp 合法（Unlicense）；抓字幕在 YouTube ToS 上仍属灰色，个人/开源工具属常态。

---

### ADR-3：断句 = SaT / wtpsplit，本地 ONNX 运行  ✅ 已定
**决策**：用 **SaT（wtpsplit）** 做"跟读单元切分"，模型以 **ONNX** 形式打包进桌面应用，**本地运行**。

**依据**：
- 自动字幕**无标点、无句子边界**，且字幕 chunk 是按屏幕显示/时间切的，≠ 自然句；不能简单 `split(".")`。
- SaT 预测"某位置是否自然句边界"，**不依赖已有标点**、面向多语言、适合 ASR 风格文本；其 **length-constrained segmentation** 能加 min/max/目标长度约束，非常契合跟读单元。
- 产品目标不是传统"句子切分"，而是 **Shadowing Unit 切分 = 语言自然度 + 从句边界 + 停顿 + 时长 + 单词数量**。
- 放本机运行 → 无服务器；把纯文本喂给本地模型，**不涉及向 YouTube 发请求，因此不重新引入 IP 问题**。

**工程要点（务必落实）**：
- **请求字幕时要"词级（word-level）时间戳"**，不要只用块级时间戳。SaT 重组出的句子边界要对回时间戳才知道在哪暂停；词级时间戳让"映射回时间戳"这一步干净得多，暂停点才准（否则会出现"断点卡在半句"）。
- "映射回原始 timestamps"是本模块最 fiddly 的工程点，需重点测试。

**备选/后续**：
- 标点恢复模型（Punctuation Restoration）：让显示更自然，第二阶段按需加入。
- LLM 断句：语义强、规则灵活，但有 token 成本/延迟、且可能改写原词 → 不作为 MVP 主力，仅小范围兜底/评估。
- WhisperX 重新 ASR：能拿词级时间戳，但既然已有 YouTube transcript，再全量跑 ASR 成本与复杂度高 → 暂不优先。

---

### ADR-4：跟读检测 = Silero VAD，本地运行  ✅ 已定（v2.2 废止过，2026-12-11 v2.3 恢复）
**v2.3 恢复说明（2026-12-11）**：自动跟读作为一个**可选、默认关**的开关加回来，放在跟读控制里按钮下面那一行（开关 + 「静多久算读完 / 最多等你开口 / 灵敏度」三个微调）。技术上照 v2.1 的做法原样恢复：`@ricky0123/vad-web`（Silero v5 + onnxruntime-web）、`shared/shadow-vad.ts` 的状态机、`shared/vad-config.ts`、`src/vad/engine.ts`，设置键名和 v2.1 一字不差（`shadow.vad.*`），用过 v2.1 的库里的设置原样接上。和 v2.1 不同的是界面：**不另外显示**"等你开口 / 正在听 / 静音倒计时"这些状态——开口就复用手动录音的「正在录」，读完静下来自动存下（「已录下」）并播下一句；等太久没开口就停在这一句、退回手动。用户自己动手（按回车录音、结束录音、回听）时自动跟读把这一句交给用户。

**v2.2 废止说明（2026-12-09，留作记录）**：v2.2 按界面重做的设计稿把「自动跟读」整个去掉了——每句播完都停下，由用户按空格继续；录音也改成用户按回车开始和结束。当时 `@ricky0123/vad-web`、Silero 模型、onnxruntime-web、`src/vad/`、`shared/shadow-vad.ts`、`shared/vad-config.ts`、设置里的那一组都删掉了。

**决策**：用 **Silero VAD**（MIT）做"用户是否在说话"的检测，本地运行；MVP 先做"暂停 + 手动继续"，再加"VAD 自动继续"。

**依据 / 选型**：
- VAD 只回答"何时有人在说话"，配合 ADR-3 的语义边界，共同决定跟读节奏。
- Silero VAD：模型极小、准确度好、ONNX。
  - Electron/前端：用 `@ricky0123/vad-web`（底层 Silero + onnxruntime-web），开箱即用。
  - Tauri：onnxruntime 的 Rust 绑定跑同一模型。
- 备选：WebRTC VAD（`py-webrtcvad`）更轻但抗噪差，作兜底。

**必须处理的两个真实风险（否则体验会崩）**：
- **回声串扰**：视频原声漏进麦克风会被误判为"用户在说话"。→ **强制/提示戴耳机** + 麦克风音量校准。
- **状态机**：不能"暂停后 N 秒静音就继续"。正确逻辑：
  1. 暂停 → 先等**检测到用户开口**（speech onset）；
  2. 开口后再启动"静音计时器"（用户可设，如 3s 静音 → 判定念完 → 继续）；
  3. 加"最长等待"兜底（如 15s 未开口 → 自动继续或提示）。
- **回切重播**：字幕整段带时间戳一次性取得，点任意一句即可 `seek` 回播，零风险，MVP 即可做。

**远期**：用 `whisper.cpp`（MIT，本地离线）做"念得对不对"的 ASR 校验。**MVP 不做**（学习者口音识别不准，易误判、体验挫败）。

---

### ADR-5：AI 能力 = BYOK（用户自带 API Key）  ✅ 已定
**决策**：查词卡片、role-play 等 LLM 能力，采用 **BYOK**：用户在设置里填自己的 LLM API Key，请求**从桌面应用直接发给模型厂商**，作者不经手、不付费、不运维。

**依据**：
- **开源被迫且正确**：开源代码不能内置作者的 API Key（一开源即被扒出盗刷）。BYOK 是开源 AI 应用的标准做法。
- 无服务器：请求直连厂商（OpenAI / Anthropic / DeepSeek 等），作者零成本。
- 成本与限额由用户自己的 key 承担。

**产品实现要点**：
- 发音**不要用 LLM 生成**（IPA 常错）：改用词典 API（如 Free Dictionary / Merriam-Webster）+ TTS 发音；释义/例句/使用场合用 LLM。
- 查词返回用**结构化输出（JSON schema）**保证卡片字段稳定（发音、中文释义、每释义例句、常见表达+使用场合标签）。
- 把"显示要求"写进 LLM 的 system context（用户在需求里明确的格式）。
- 防幻觉：例句/使用场合可能"貌似合理实则错"，对学习者是隐性伤害，需提示或校验。

**可选**：接本地大模型（Ollama / llama.cpp）给追求离线/免费的用户；代价是小模型释义、例句质量差、吃本机性能。作为可选项。

---

### ADR-6：数据存储 = 本地 SQLite；同步交给用户网盘  ✅ 已定
**决策**：收藏、复习进度、已学语料等全部存**本地 SQLite**；跨设备同步（若做）交给**用户自己的网盘**（iCloud / Dropbox / 坚果云），作者不建同步服务器。

**依据**：
- 无服务器、数据归用户所有、符合开源与隐私。
- 复习"推送" = 桌面应用发**本地系统通知**（不需要远程 push 服务器）。
- 间隔重复算法（SM-2 / FSRS）成熟，本地即可算。

**待决**：多设备同步是唯一真正"想要"服务器的功能。MVP 可先不做；要做则用"数据库/JSON 放进用户会同步的文件夹"，或提供**可选的自建同步**给愿意部署的用户。

---

### ADR-7：统一语料库（Learned Corpus）  ✅ 已定
**决策**：建立统一数据模型，"已学语料" = YouTube 视频文本 + 收藏内容，供复习与练习（role-play）检索。

**要点**：
- role-play 要"基于用户学过的内容"，语料多了会超上下文 → 需检索（embedding/RAG）。本地可用轻量向量方案（如 sqlite-vec / 本地 embedding 模型）保持无服务器。
- 数据模型统一存 SQLite（ADR-6）。

---

### ADR-8：发音 = 只用系统朗读（离线）  ✅ 已定（2026-12-04，v2.1-M7-5e）
**决策**：查词卡片上的发音**只用 macOS 系统朗读**（渲染进程 `speechSynthesis`，离线、不联网）。**删除「在线真人发音」整个功能**：设置页开关、主进程取音频地址 / 选口音 / 地址过滤 / 熔断、三条 IPC（`dict:audio` / `dict:onlineAudio:get` / `:set`）、渲染进程的预取与播放分支；CSP 的 `media-src` 收回到 `'self' blob:`。

**推翻了什么**：v2.1 TDD §5.4（2026-10-25 定）「**B 保底 + A 增强**」里 **A 那一半**（在线真人音频作为默认关的增强）。B（离线朗读）原样保留，现在是唯一的一条路。ADR-5「产品实现要点」里「词典 API + TTS 发音」那句，落到 v2.1 就是：音标来自本地词典，声音只来自 TTS。

**依据**（M7-7 ⑬ 在 P4 上真机实测，作者，2026-12-04）：
- M7-5d 放行 CSP 之后，开着「在线真人发音」查 `college` 点 🔊：Console 不再报 CSP 拦截（请求确实发出去了），但 Network 里 `college-us.mp3` 是 `(failed) net::ERR_BLOCKED…`、0.0 kB、type media；
- 在浏览器里直接打开 `https://api.dictionaryapi.dev/media/pronunciations/en/college-us.mp3` 和 `…/hello-au.mp3`，**两个都是 404 页面**（HTML，「Sorry, the page you visited does not exist」）；
- 也就是说 dictionaryapi.dev 给出的录音地址**在它自己的服务器上不存在**，返回的 HTML 被 Chromium 当作非音频拦下，回退系统朗读。**在线真人发音实际不可用**，这个功能没有留着的价值。

**以后要恢复真人发音的前提**：① 先有一个**确实能用**的录音来源（地址真的能取到音频）；② 在打包版上**真机证过播得出来**（离线用例证不了——M2-5 ~ M7-5d 的用例全用假地址 + 假播放函数，一条都没红过）；③ 改 CSP 之前看 `tests/unit/csp.test.ts`，它钉着 `media-src` 恰好 `'self' blob:`。

**遗留**：库里旧的 settings 键 `dict.onlineAudio` 不迁移、不删、没人再读（v2.1 TDD §11）。旧的在线查词路 `FreeDictionarySource`（只有 `npm run smoke` 会走到）这次不动。

---

### ADR-9：产品名 = 「Rami: Repeat after me」（替换 EchoMate）  ✅ 已定（2026-12-13）
**决策**：产品由 EchoMate 改名为 **Rami**，对外全称写作 **「Rami: Repeat after me」**。Rami 由 Repeat after me 的首字母 RAM 加尾音 i 而来，作为昵称式品牌名。

**写法**：用句子式大小写 **Repeat after me**（只有首字母大写），不用标题式的 Repeat After Me。句子式让它读起来像 Rami 开口说的一句话，而不是一个标题，正好强化"Rami 在领读"的设定。

**"me" 指谁**（2026-12-13 讨论过）：
- 英语里 "Repeat after me" 是领读的人对跟读的人说的话：me 是领读方，省略的主语 you 是跟读方。放到本应用里，me = 视频 / Rami，you = 用户，跟实际流程一致：视频先播一句，用户跟读。
- 潜在歧义：很多应用名里的 me 指用户自己（Remind Me、Wake Me Up），扫一眼可能被理解成"应用重复用户的话"。
- 化解办法：把 **Rami 设定成领读的角色**，"Rami:" 前缀像是 Rami 在开口说话，me 自然就指 Rami。界面文案、介绍页都沿用这个设定。
- 备选（没选）：Repeat And Mimic It（首字母正好 R-A-M-I、没有 me 的歧义，但读起来像功能说明，没有画面感）。

**依据**：
- "Repeat after me" 是老师领读时的口头语，直接点出影子跟读这个核心功能；比 "Video Shadowing Companion" 这类功能描述更有温度。
- 只描述**已经做出来**的功能（跟读），不依赖还没做的 role-play，以后加功能也不会名不副实。
- Rami 两个音节，中英文用户都好念，像人名，延续了 EchoMate 里 "Mate" 的陪伴感。
- 被放弃的候选：Video Shadowing Companion（缩写 VSC 撞 VS Code / 车身稳定控制）、Vlog Shadowing Studio（缩写 VSS 撞 Windows 的 Volume Shadow Copy Service）、ViSCo、Shadio。直接用 RAM 会撞电脑内存和 Ram 皮卡。

**撞名核查**（2026-12-13，只查了应用商店和网上同名产品，**没查正式商标数据库**）：
- 语言学习类里没有叫 Rami 的应用。App Store 里的 Rami 大多是纸牌游戏（法语里 rummy 叫 rami），另有一个习惯养成类的 Rami The App。→ **单写 "Rami" 很难被搜到，对外一律带全称或后缀**。
- Product Hunt 上有一个小产品叫 "Repeat After Me!"，同样做英语 speech shadowing。→ 对外不要只用 "Repeat after me"，用 "Rami: Repeat after me"。
- RamLingo 也是跟读应用，宣传语里有 repeat-after-me，名字发音接近，可能被混淆，记一笔。
- 拿 YouTube 视频做跟读的竞品已经不少（Speak Pro、ShadowingGO 等），差异化要靠智能断句、AI 讲解、复习和后续的 role-play。

**落地时要注意**：
- 改名只改**显示名**（窗口标题、菜单、dmg 名、关于页等）。数据目录 `youtube-shadow-reading`、钥匙串条目 `youtube-shadow-reading Safe Storage` 和 appId 这类**内部标识先不要动**：Electron 的数据目录和 safeStorage 钥匙串条目都跟应用名挂钩，一改就可能读不到旧数据库、解不开已存的 API key（`llm-key.bin`）。真要改，得先设计迁移方案，按发版流程在测试库上验过。
- 正式发布或收费之前，再查一遍商标数据库（美国 USPTO、台湾智慧局等）。

**落地（2026-12-13）**：
- 应用名（`CFBundleName` / bundle 文件名 `Rami.app`）、菜单（关于 / 隐藏 / 退出 Rami）、安装包名 `Rami-<版本>-<arch>.dmg`、麦克风授权文案、顶栏报头用短名 **Rami**。macOS 文件名里不能有冒号，所以凡是会变成文件名的地方都不能用全称。
- 窗口标题、启动页、上手引导的报头、README 标题用全称 **Rami: Repeat after me**。
- `package.json` 的 `name`（`youtube-shadow-reading`）和 `appId`（`com.xixi.shadowreading`）没动，`tests/unit/app-identity.test.ts` 继续钉着；数据目录、钥匙串条目、麦克风授权都接着用。
- 没改的：git 历史和已发布的 2.1.0（安装包里叫 EchoMate，留作历史）；开发用的本机目录 `~/.echomate-dev`（只有开发脚本用，改了要连本机文件夹一起挪）。
- 装过 EchoMate 的用户：装好 Rami 后旧的 EchoMate.app 不会自动消失，手动拖进废纸篓即可，数据不受影响（README「以前装过 EchoMate」）。

**标志和品牌字（2026-12-14）**：
- 照「Rami 标志设计稿 · Bodoni Moda」换上 R 标志（浅灰 Bodoni Moda Bold 的 R，叠一层墨黑断线和圆点，纸白底板）。设计稿只有一张图，图标按它的 4800px 原图逐条量成矢量 `build/icon.svg`，再渲染出 png / icns。
- 品牌字（顶栏报头、启动页、上手引导里的应用名）从系统的 Bodoni 72 换成 **Bodoni Moda Bold**（opsz 11，和设计稿一致）。它不是 macOS 自带字体，所以随应用打包一个约 45 KB 的拉丁字符子集，OFL-1.1，不联网。正文字体不变。
- 报头只换字体，没有加 R 标志：标志里的断线在 30px 上下会糊成一团。

---

## 3. 推荐数据流（Pipeline）

```
用户本机（桌面应用内）：
  yt-dlp 取字幕（用户 IP，不下载视频，词级时间戳）
      ↓
  保留原始文本 + timestamps
      ↓
  合并 caption chunks 成连续文本
      ↓
  SaT / wtpsplit 预测自然边界（本地 ONNX）
      ↓
  应用 shadowing 长度规则（min/max/目标：时长+单词数）
      ↓
  映射回原始 timestamps（用词级时间戳对齐）
      ↓
  生成可播放 / 可重复 / 可回切的 Shadowing Units
      ↓
  跟读模式：到边界暂停 → 用户按键继续；开了「自动跟读」时 VAD 等开口 → 静音计时 → 自动继续（v2.2 去掉过，v2.3 恢复，见 ADR-4）
      ↓
  文本入本地 SQLite（统一语料库）→ 查词(BYOK LLM)/收藏/复习/练习
```

**服务器流量分类（牢记）**：
| 流量 | 是否走作者服务器 | 说明 |
|---|---|---|
| 向 YouTube 要字幕 | ❌ 不走 | 本机 yt-dlp + 用户住宅 IP |
| 断句 / 自动跟读 | ❌ 不走 | 本地规则；VAD 本地运行，音频不出本机（见 ADR-4）|
| AI 查词 / role-play | ⚠️ 直连厂商 | BYOK，作者不经手 |
| 收藏 / 复习数据 | ❌ 不走 | 本地 SQLite |
| 复习提醒 | ❌ 不走 | 本地系统通知 |
| 多设备同步 | ⚠️ 唯一想要服务器 | 交给用户网盘，或可选自建 |

**结论：作者可实现零服务器运维。**

---

## 4. 已知风险与缓解（Risks）

| 风险 | 等级 | 缓解 |
|---|---|---|
| yt-dlp 被 YouTube 改动搞挂 | 中 | 跟随上游更新 / 支持自更新；风险从"自写脆弱代码"降为"更新依赖" |
| 受限视频（年龄/会员/登录）取不到字幕 | 中 | 支持可选 cookie 登录；否则明确提示不支持 |
| 429 / IP 限流 | 低 | 住宅 IP + 个人量级基本不触发 |
| 断句边界对不回时间戳（跟读断点不准）| 中高 | **必须用词级时间戳**；建真实视频测试集专项测这步 |
| VAD 回声/噪音误触发 | 中 | 自动跟读默认关；灵敏度可调；用户随时按回车 / Space 接手（见 ADR-4）|
| LLM 释义/例句幻觉 | 中 | 发音走词典 API；结构化输出；必要时校验/提示 |
| BYOK 门槛（用户不会配 key）| 中 | 引导式设置 + 本地模型可选 |
| ToS/合规灰色 | 低-中 | 桌面开源工具属常态；不做商业分发规避审核问题 |

---

## 5. 待决问题（Open Questions）

- **Q1｜Electron vs Tauri**：✅ **已定 = Electron**（2026-09-15）。理由：复用 React/Node、调 yt-dlp 子进程方便、体积非当前优先级。Tauri 留 v3 备选。
- **Q2｜是否保留浏览器扩展前端**：唯一不可替代价值是"在真·YouTube 页面叠加"。是否做，取决于你是否重视原生页面内体验。默认：非主线，后期可选。
- **Q3｜多设备同步**：MVP 是否需要？默认先不做，靠网盘兜底。
- **Q4｜本地大模型支持优先级**：作为可选项，非 MVP。

---

## 6. MVP 分期（v0 详细 / v1-v3 概要）

### v0 = MVP（Electron；跑通"看视频 → 跟读 → 查词 → 收藏 → 复习"闭环）

**纳入（必做）**
- **F0 应用外壳**：Electron + React；贴 YouTube URL 播放（IFrame Player API：play/pause/seek/currentTime；不下载视频）。
- **F1 字幕获取**：打包 yt-dlp，子进程抓字幕（词级时间戳，`--skip-download`）。
- **F2 全文文本视图**：显示整段文本；播放时高亮当前句；**点任意一句 seek 回切重播**。
- **F3 断句 → 跟读单元**：SaT/wtpsplit 本地切分（规则兜底）；词级时间戳对齐。
- **F4 手动影子跟读**：到单元边界暂停 → 空格/按钮继续；可重复当前句。（信号功能的轻量版；**不含 VAD 自动检测**）
- **F5 选中查词 → AI 卡片（BYOK）**：发音（词典 API + TTS）+ 中文释义 + 每释义例句 + 常见表达（标使用场合）；结构化 JSON。
- **F6 收藏**：查词结果存本地 SQLite。
- **F7 基础复习**：SM-2 排程 + "今日到期"列表，应用内展示（**无系统推送**）。
- **F8 BYOK 设置**：填/存 API key（Electron safeStorage 安全存储）、选厂商/模型。

**明确不做（防范围膨胀）**
- VAD 自动检测跟读完成 → v1
- role-play 练习（需求 6/7）→ v2
- 复习系统推送通知 → v3（v0 仅应用内看今日到期）
- 多设备同步 → v3
- 本地大模型、浏览器扩展前端、whisper 发音评测 → 可选/远期

**v0 已知取舍**
- 部分视频禁止嵌入播放（IFrame API 限制）→ v0 先提示不支持，后期可用内嵌 webview 兜底。
- SaT 若集成偏重，可先上"合并字幕 cue + 规则断句"，SaT 随后替换。

### v1｜跟读增强
VAD 自动继续（Silero + 用户可设静音间隔 + 正确状态机 + 耳机/校准）。——做过，v2.2 去掉，v2.3 作为可选开关加回来（见 ADR-4）。

### v2｜练习
role-play（统一语料库 + RAG）；用户自定义主题。

### v3｜打磨与扩展
标点恢复提升断句、系统通知复习、多设备同步、Tauri 瘦身评估、浏览器扩展前端（可选）。

---

## 附：术语与开源工具索引

| 项 | 说明 / 协议 | 用途 |
|---|---|---|
| Electron | Chromium + Node.js | 桌面应用框架（起步倾向）|
| Tauri | 系统 WebView + Rust | 桌面应用框架（瘦身备选）|
| yt-dlp | Unlicense，github.com/yt-dlp/yt-dlp | 抓字幕（不下载视频）|
| SaT / wtpsplit | MIT，github.com/segment-any-text/wtpsplit | 无标点断句 / Shadowing Unit 切分 |
| Silero VAD | MIT，github.com/snakers4/silero-vad | 语音活动检测（自动跟读，v2.3 恢复，见 ADR-4）|
| @ricky0123/vad-web | Silero 的 web 封装 | 前端/Electron 里跑 VAD（v2.3 恢复，见 ADR-4）|
| whisper.cpp | MIT | 远期：本地 ASR 校验"念得对不对" |
| BYOK | Bring Your Own Key | 用户自带 LLM key，作者零成本/零运维 |
| SM-2 / FSRS | 间隔重复算法 | 复习排程（本地）|
| CORS | 浏览器跨域限制 | 纯网页抓不到字幕的根因 |
| pot token | YouTube proof-of-origin token | timedtext 常需，yt-dlp 已处理 |
