import { app, BrowserWindow, ipcMain, screen, session, shell } from 'electron'
import { join } from 'node:path'
import { registerCaptionsIpc } from './ipc/captions'
import { registerExplainIpc } from './ipc/explain'
import { registerLookupIpc } from './ipc/lookup'
import { cleanUpInterruptedReplay, onboardingPending, registerOnboardingIpc } from './ipc/onboarding'
import { registerRecordingIpc } from './ipc/recording'
import { registerReviewIpc } from './ipc/review'
import { registerStudyIpc } from './ipc/study'
import { registerVideosIpc } from './ipc/videos'
import { registerVocabIpc } from './ipc/vocab'
import { registerYtDlpIpc, ytDlpProgressSink } from './ipc/ytdlp'
import { registerYouTubeIpc } from './ipc/youtube'
import type { YouTubeLogin } from './services/youtube-embed'
import { openDb, type Db } from './services/db'
import type { DictService } from './services/dict-service'
import type { ExplainRunner } from './services/explain-runner'
import { backfillSearchText } from './services/vocab'
import { purgeLegacyVocabOnce } from './services/migrate-v21'
import { reconcileRecordings } from './services/recordings'
import { runShutdown } from './services/shutdown'
import { flushStudy, registerStudyLifecycle, type StudyLifecycle } from './services/study-lifecycle'
import { LlmAccess } from './services/llm/access'
import { safeStorageCipher } from './services/safe-storage'
import { serveRenderer, type RendererServer } from './services/renderer-server'
import { allowAppPermission } from './services/permissions'
import { registerExtrasIpc } from './ipc/extras'
import { menuCommandSink } from './ipc/menu'
import { installAppMenu } from './menu'
import { ytDlpVersion } from './services/ytdlp'
import { createYtDlpProvisioner } from './services/ytdlp-provision'
import { createCaptionsSource } from './services/captions-source'

// E2E 测试用独立 userData 目录，避免污染真实数据库（见 tests/e2e）。
const testUserData = process.env.SHADOW_USER_DATA
if (testUserData) app.setPath('userData', testUserData)

let db: Db | null = null
let dbPath = ''
let rendererServer: RendererServer | null = null
let rendererUrl = ''
/** 当前那个窗口。学习计时器的退出 / 睡眠兜底要往它发消息（v2-M3 §5.2）*/
let mainWindow: BrowserWindow | null = null
let studyLifecycle: StudyLifecycle | null = null
/** v2.1-M3-3：在飞的流式解词。窗口没了要掐掉（见 createWindow） */
let explainRunner: ExplainRunner | null = null
/** 「登录 YouTube」的小窗口（播放页的按钮和菜单栏共用这一个，同一时间只开一个） */
let youtubeLogin: YouTubeLogin | null = null

function registerIpc(): { dictService: DictService } {
  // API key 只在主进程里存在：加密文件放 userData，渲染进程拿不到它。
  // 查词和抓字幕（自动字幕的标点还原）共用**同一个** LlmAccess，
  // 所以"查词能用但补标点读不到 key"这种事在结构上就不可能发生。
  // ⚠️ 这里只是把 safeStorage **交进去**，不调用它：启动时一下都不许碰钥匙串（见 LlmAccess 的注释）
  const llm = new LlmAccess(app.getPath('userData'), safeStorageCipher, app.getVersion())

  /*
    v2.1-M1：yt-dlp 不再随包带，第一次抓字幕时下到 userData/bin（§4.6）。

    ⚠️ **只造一个实例**，同时交给 captions source 和 IPC 层。
    provisioner 的单飞是实例级的，各造一个的话两个入口就各下一份 37MB，
    而且两份都往同一个目标改名。
  */
  const ytdlp = createYtDlpProvisioner(
    join(app.getPath('userData'), 'bin'),
    process.env,
    ytDlpProgressSink(() => mainWindow),
  )
  registerYtDlpIpc(ytdlp)
  registerCaptionsIpc(() => db, llm, createCaptionsSource(process.env, ytdlp))
  const { dictService } = registerLookupIpc(() => db, llm)
  /*
    v2.1-M3-3 流式 AI 解词。**和查词共用同一个 dictService**（词形折叠要问它），
    理由见 ipc/lookup.ts 结尾那段：resourcesPath 只许读一个地方。

    ⚠️ 这里拿到的 runner 要接到窗口的生命周期上（见 createWindow 里的 abortAll）。
  */
  explainRunner = registerExplainIpc({
    getDb: () => db,
    llm,
    dict: dictService,
    getWindow: () => mainWindow,
  })
  // M7 生词本 + 复习。纯本地数据，不碰 LLM
  registerReviewIpc(() => db)
  // v2.1-M5-3 生词本 1,000 条清理（§8.2）。纯本地数据
  registerVocabIpc(() => db)
  // v2-M2 视频库。纯本地数据，**一次网络都不打**（§4A.1）
  registerVideosIpc(() => db, app.getPath('userData'))
  // v2-M3 学习计时器。同样纯本地数据（§5.4）
  registerStudyIpc(() => db)
  // v2-M4 跟读录音。文件写在 userData 下的 recordings/，同样一次网络都不打（§6.4）
  registerRecordingIpc(() => db, app.getPath('userData'))
  // 首次启动引导：记"走完了"
  registerOnboardingIpc(() => db)
  // 用到时才出现的提示看过没有；没有麦克风权限时的「打开系统设置」
  registerExtrasIpc(() => db)
  // 嵌入播放器报「不让在这里播」时看清是谁不让；「登录 YouTube」窗口
  youtubeLogin = registerYouTubeIpc(() => mainWindow)

  ipcMain.handle('app:ping', () => 'pong')

  // 只报进程内状态，立刻返回。不要在这里塞任何要 spawn 子进程的东西——
  // 之前把 yt-dlp 版本也放进来，结果秒回的 DB/IPC 检查被拖到十几秒。
  ipcMain.handle('app:health', () => ({ ok: db !== null, dbPath }))

  /*
    yt-dlp 版本要起子进程（约 6 秒），单独一条通道，结果缓存。

    ⚠️ v2.1-M1 **行为变了**（签名没变）：以前找不到二进制时 `resolveYtDlpPath()`
    会抛，这里 catch 成 `null`，自检栏据此画一个红叉。而现在"还没下载"是
    **正常的首次状态**，红叉是在冤枉它。所以：
      · 找不到 → 不起子进程，直接 `null`，自检栏显示「未下载」+「下载」按钮；
      · 找到了但跑不起来 → 还是 `null`，那才是真的坏了。
    两者在这条通道上长得一样，分辨靠 `ytdlp:status` 的 `state`（§4.3）。

    缓存只缓存**成功**的结果：缓存 null 的话，下载完成后自检栏会一直说没有，
    直到重开应用。
  */
  let ytdlpVersionCache: string | null = null
  ipcMain.handle('app:ytdlpVersion', async () => {
    if (ytdlpVersionCache !== null) return ytdlpVersionCache
    const status = ytdlp.status()
    if (status.state !== 'ready' || !status.path) return null
    try {
      ytdlpVersionCache = await ytDlpVersion(status.path)
    } catch {
      return null
    }
    return ytdlpVersionCache
  })

  // 交出去给启动时的 search_text 回填用（见 whenReady 里那一段）
  return { dictService }
}

function createWindow(): void {
  /*
    上一个窗口是在重看引导的半路关掉的（macOS 上关窗口不退出，点 Dock 又开一个；或者直接退出了应用）：
    先把那一趟加进库的示例视频拿掉，新窗口的首屏才和重看之前一样。
  */
  try {
    cleanUpInterruptedReplay(db, app.getPath('userData'))
  } catch (e) {
    console.warn('[onboarding] 没能收拾上次没走完的重看引导：', e)
  }
  const win = new BrowserWindow({
    /**
     * 默认窗口大小。**v2-M5 从 1200×800 改成 1440×880。**
     *
     * 1440×880 是基准画布（1440×900 减掉菜单栏的余量），设计稿的每块画板也是 1440 宽。
     *
     * 当初从 1200 改过来的理由（三列布局要 1280 才完整展开、否则视频库收成窄条）
     * 已经不成立：v2.2 去掉了左侧常驻的视频库，播放页现在是两栏（视频 + 字幕）。
     * 默认值本身沿用。
     *
     * v2.3：高度不超过屏幕的可用高度。13 寸（1440×900）扣掉菜单栏和程序坞只剩约 800，
     * 按 880 开出来窗口底边会压在程序坞下面，跟读区最下面那几行看不见。
     */
    width: 1440,
    height: Math.min(880, screen.getPrimaryDisplay().workAreaSize.height),
    /**
     * 隐藏原生标题栏，把红黄绿收进应用自己的顶栏（v2-M5 §7.3）。
     *
     * 用 `'hidden'` 而不是 `'hiddenInset'`：后者的内缩是一个固定值，
     * 而我们本来就要用 trafficLightPosition 显式定位——两套规则叠在一起
     * 只会更难对齐，而且 inset 的值在不同 macOS 版本上不保证一样。
     *
     * ⚠️ 配套的两件事少一件就出事：
     *   1. 顶栏要 `-webkit-app-region: drag`，否则窗口**彻底拖不动**
     *      （原生标题栏已经没了，没有别的地方能拖）；
     *   2. 顶栏里每个可点的东西要 `no-drag`，否则它们**点不动**——
     *      drag 区域里的鼠标按下会被 AppKit 当成"拖窗口"拿走。
     * 两条都在 index.css 的 .topbar 那一段，由 tests/e2e/topbar.spec.ts 钉住。
     */
    titleBarStyle: 'hidden',
    /**
     * 红黄绿在 52px 顶栏里的位置。
     *
     * x = 19：按钮簇从 19 排到约 71（三个 12pt 的圆 + 两档 8pt 间距），
     * 顶栏左边留的是 84px（见 index.css 的 .topbar），到品牌字还剩十几 px。
     * tests/e2e/topbar.spec.ts 盯着"品牌字左边界 ≥ 80"这一侧。
     *
     * ⚠️ **y = 18 是算的，不是量的。** 这个坐标指的是按钮 NSButton **外框**
     * 的左上角，而外框比那个 12pt 的圆大一圈（现代 macOS 上约 14×16）。
     * 按外框 16 算竖直居中就是 (52 − 16) / 2 = 18，圆心正好落在 26 = 顶栏中线；
     * 要是外框其实只有 12 高，这个值该是 20，圆会偏高 2px。
     *
     * 两者差 2px，**只有人眼能分辨**：红黄绿是 AppKit 画在网页之外的，
     * Playwright 的截图里没有它们，辅助功能 API 又要额外授权。
     * 所以这个值由 Xixi 真机看一眼确认（v2-M5 第 2 步），改顶栏高度时要重看。
     */
    trafficLightPosition: { x: 19, y: 18 },
    /**
     * 窗口最窄能缩到多少。**v2-M5 从 760 提到 1100**（§7.3）。
     *
     * 760 那个数是 v2-M3 按旧布局（侧栏 + 单列正文 + tab 栏右侧的计时器）
     * 一点点量出来的，算法和实测值留在 git 历史里。
     *
     * 1100 最初是给三列布局定的（视频库 + 中列 + 字幕列）。v2.2 去掉了视频库那一列，
     * 现在是两栏（视频 + 字幕栏，字幕栏 400–520px），1100 作为下限沿用：
     * tests/e2e/layout.spec.ts 和 library.spec.ts 在这个宽度下验首屏和两栏都排得下、
     * 不出横向滚动条。
     *
     * tests/e2e/study.spec.ts 的「最小窗口宽度下，计时器和 tab 标签不相交」
     * **不用改也跟得上**——它是从应用自己问 getMinimumSize()，
     * 而不是把数字写死在用例里。
     *
     */
    /* v2.3 再抬到 1120：1100 时左栏 588 宽，跟读那一排五个按钮（约 601）放不下，「下一句」会掉到第二行。 */
    minWidth: 1120,
    /**
     * 最矮能缩到多少（BACKLOG #38）。历史：750 → 840 → 855 → **760**。
     *
     * 视频**始终 16:9**、跟读控制整块看得见、左栏不出滚动条——这三条任何高度都不能破。
     * （最早 750 时让视频把高度让出来的做法会把视频压扁，那个早就改掉了：现在是按高度反推宽度。）
     *
     * **v2.3 从 855 降到 760**（自动跟读加回来那次，2026-12-11 定）：整页要在 13 寸
     * （1440×900，扣掉菜单栏和程序坞约 800 高）里一屏放下。跟读区为此压过一轮：
     * 按钮 40 → 36、行距 12 → 8、回听那排小一号、自动跟读那一行四格在最窄处也排成一行。
     *
     * 1120 宽下实测（tests/e2e/layout.spec.ts 守着）：
     *
     * | 部分 | 高度 |
     * |---|---|
     * | 顶栏（两行）+ 左栏上边距 | 132.8 |
     * | 视频（608 宽，16:9） | 342 |
     * | 视频和跟读控制之间 | 18 |
     * | 跟读控制：已录下（有回听行）+ 自动跟读那一行 | 203 |
     * | 左栏下边距 | 40 |
     * | **合计** | **约 735** |
     *
     * 取 760，留二十几像素：字体渲染在别的机器、别的系统字号下会差出几像素。
     * 在这个高度下，最高的常见状态（已录下 + 回听行 + 自动跟读行）视频仍然满宽、16:9。
     * 再多一条出错说明（录音满了 / 麦克风没拿到，偶尔才有）时，视频按剩下的高度反推宽度让出位置，
     * 仍是 16:9、在满宽的外框里居中（见 play.css 的 .ep-stage-wrap）；跟读控制一行都不被挤出去。
     * 首次上手引导的横幅、第一次录完的提示这类偶尔出现的东西也走这条路。
     *
     * 设置浮层、生词本、复习这几页本来就在自己的列里滚，最小窗口下没有内容被切掉。
     */
    minHeight: 760,
    show: false,
    webPreferences: {
      preload: join(__dirname, '../preload/index.mjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false, // preload 需要 require('electron')；渲染进程仍然隔离
      /**
       * 传给 preload 的旗标，preload 从 `process.argv` 读成同步布尔。
       *
       * - `--shadow-fake-player`：E2E 用它切到假播放器。
       * - `--shadow-fake-vad`：E2E 用它切到假的语音检测（自动跟读）。
       * - `--shadow-packaged`：打包版隐藏自检条用（v2-M6，BACKLOG #49）。
       *   **走旗标而不是新开一条 IPC**，图的就是"同步"：异步问一次的话，
       *   自检条会先画出来再消失，打包版用户仍然会看到一闪的数据库完整路径，
       *   而那正是 #49 要消掉的东西。真相只有一个来源，就是这里的 `app.isPackaged`。
       */
      additionalArguments: [
        ...(process.env.SHADOW_FAKE_PLAYER === '1' ? ['--shadow-fake-player'] : []),
        // 自动跟读的语音检测换成假的（E2E 从测试里发事件），见 src/vad/engine.ts 的 createFakeVad
        ...(process.env.SHADOW_FAKE_VAD === '1' ? ['--shadow-fake-vad'] : []),
        ...(app.isPackaged ? ['--shadow-packaged'] : []),
        // 自检条默认不给人看（开发方式启动也一样）；排查问题和 E2E 用这个变量把它打开
        ...(process.env.SHADOW_SELFCHECK === '1' ? ['--shadow-selfcheck'] : []),
        // 网络闸开着（离线测试）：首屏推荐视频的缩略图不许真的去取，见 preload 的 noNetwork
        ...(process.env.SHADOW_NO_NETWORK === '1' ? ['--shadow-no-network'] : []),
        /*
          第一次启动：渲染层第一帧就要画引导，而不是先闪一下首屏再盖上去——
          所以和上面几条一样走旗标（同步），不另开一条要等的 IPC。
        */
        ...(onboardingPending(db) ? ['--shadow-first-run'] : []),
        /*
          启动加载画面的测试缝（见 src/components/Splash.tsx）：
          `SHADOW_SPLASH=0` 不显示（四百多条用例不该每条都先等它淡出），
          `SHADOW_SPLASH=stall` 让"就绪"永远不来（验 3 秒上限）。正常启动两个都没有。
        */
        ...(process.env.SHADOW_SPLASH === '0' ? ['--shadow-splash=off'] : []),
        ...(process.env.SHADOW_SPLASH === 'stall' ? ['--shadow-splash=stall'] : []),
      ],
    },
  })

  mainWindow = win
  /*
    菜单栏跟着窗口装：「设置…」和「重新看一遍上手引导」都是发给这个窗口的。
    不装的话用的是 Electron 的默认菜单（英文，还带着开发者工具）。
  */
  installAppMenu(menuCommandSink(() => mainWindow), () => youtubeLogin?.open())
  win.on('ready-to-show', () => win.show())
  win.on('closed', () => {
    if (mainWindow === win) mainWindow = null
  })

  /**
   * ⚠️⚠️ **界面没了就把在飞的解词掐掉**（v2.1-M3-3，2026-11-06 Xixi 定）。
   *
   * 只在推送之前查 `isDestroyed()` 是不够的：那只做到"不往一个没了的窗口发消息"，
   * **上游的请求还在跑、模型还在生成、钱还在花**，而且已经没有任何人会看到结果、
   * 也没有任何人能点取消。表现是"关掉窗口之后账单还在涨"，一点痕迹都没有。
   *
   * 三条路都要堵，因为它们是三件不同的事：
   *   · `closed` —— 用户关窗口（macOS 上关窗口不等于退应用）；
   *   · `did-start-loading` —— **页面重新加载**（开发时的热更新、Cmd-R）。
   *     新页面的监听器是新的，旧请求的分片再也没有收件人；
   *   · `render-process-gone` —— 渲染进程崩了。
   *
   * 三条都走同一个 `abortAll()`，而它是幂等的（已终结的不会再终结一次）。
   */
  win.on('closed', () => explainRunner?.abortAll())
  win.webContents.on('did-start-loading', () => explainRunner?.abortAll())
  win.webContents.on('render-process-gone', () => explainRunner?.abortAll())

  /**
   * ⚠️ macOS 上**关窗口不等于退应用**（window-all-closed 在 darwin 下不 quit），
   * 但渲染进程会被销毁——不补这一下，"关窗口"那条路会丢掉最后一段学习时间。
   *
   * 和 before-quit 共用同一条通道：拦一次、等渲染层写完、再真的关。
   *
   * 两个闸都必须有：
   *   · `studyFlushed` —— 只拦一次，否则第二趟又拦又等，窗口关不掉；
   *   · `quitRequested` —— **退出流程里的那次关窗口不许拦**。退出时
   *     Electron 会主动关窗口，那一下被拦住的话整个退出会被取消，
   *     表现出来是应用关不掉（第一版就是这么死锁的）。
   *     而且那条路上 before-quit 已经补写过了，这里再补一次是多余的。
   */
  let studyFlushed = false
  win.on('close', (e) => {
    if (studyFlushed || studyLifecycle?.quitRequested) return
    e.preventDefault()

    /**
     * ⚠️ `studyFlushed = true` + `win.close()` 必须在 **finally** 里。
     *
     * 写成 `.then()` 的话，flush 一 reject 窗口就**再也关不掉**——
     * 用户点红叉没反应，而且看不出任何原因（和 before-quit 那边同一个坑，
     * 见 shutdown.ts 文件头 ②）。
     */
    void (async () => {
      try {
        await flushStudy(win, 'study:quit')
      } catch (e) {
        console.warn('[study] 关窗口前写库失败，这一段丢了', e)
      } finally {
        studyFlushed = true
        if (!win.isDestroyed()) win.close()
      }
    })()
  })

  win.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url)
    return { action: 'deny' }
  })

  const devUrl = process.env['ELECTRON_RENDERER_URL']
  // 开发模式走 Vite（本来就是 http）；构建后走本地 http 伺服。
  // 两条路径都必须是 http origin——YouTube 拒绝 file:// 的嵌入播放（错误码 153）。
  win.loadURL(devUrl ?? rendererUrl)
}

/**
 * 麦克风权限（跟读录音）。
 *
 * Electron 默认**拒绝**渲染进程的所有权限请求，而且是**静默**拒绝：
 * `getUserMedia` 直接 reject，界面上什么都看不到，很容易误判成"录音功能挂了"。
 *
 * 只放行 `media`，其余一律拒绝——白名单而不是黑名单：
 * 将来 Electron 加了新权限类型，默认不会被顺手放进来。
 * 而且只放行**应用自己的页面**要的 `media`：同一个 session 里还有 YouTube 的 iframe、
 * 「登录 YouTube」窗口里的 Google 网页，它们要麦克风 / 摄像头一律拒绝（services/permissions.ts）。
 *
 * ⚠️ 这只是**应用内**的那道闸。macOS 系统那道闸另算：
 * Info.plist 里必须有 NSMicrophoneUsageDescription（见 electron-builder.yml），
 * 缺了的话系统连授权弹窗都不弹，直接拒绝。
 */
function allowMicrophone(appUrl: string): void {
  session.defaultSession.setPermissionRequestHandler((wc, permission, callback, details) => {
    callback(allowAppPermission(appUrl, permission, details.requestingUrl || wc.getURL()))
  })
  /**
   * 同一份白名单也要覆盖**同步检查**那条路。
   *
   * Electron 有两个口子：`setPermissionRequestHandler`（弹窗式请求）和
   * `setPermissionCheckHandler`（`navigator.permissions.query` 这类同步检查，
   * 以及某些平台上 `getUserMedia` 走的那条快路）。只设前者的话，
   * 白名单在后者那条路上就是空的——默认行为说了算，而默认行为**因平台而异**。
   * 两个给同一个答案，"只放行 media"这句话才在两条路上都成立。
   */
  session.defaultSession.setPermissionCheckHandler((_wc, permission, requestingOrigin) =>
    allowAppPermission(appUrl, permission, requestingOrigin),
  )
}

app.whenReady().then(async () => {
  dbPath = join(app.getPath('userData'), 'shadow.db')
  db = openDb(dbPath)

  /**
   * 升级到 2.1 时清掉旧生词本（v2.1-M5 §8.3）：只清 vocab_items + review_state，
   * 靠 `migration.v21.purged` 只执行一次。**刻意不放进 openDb**，理由见 migrate-v21.ts 文件头。
   *
   * 必须在 `backfillSearchText` 之前：先清掉的行就不用再回填了。
   * 出错（比如库被锁）只记一条警告、照常启动——事务回滚、标记没写，下次启动再试。
   */
  try {
    const purged = purgeLegacyVocabOnce(db)
    if (purged.ran) {
      console.warn(
        `[migrate] 第一次以 2.1 打开这个库：清掉了 ${purged.vocab} 张旧生词卡（复习进度 ${purged.review} 条）`,
      )
    }
  } catch (err) {
    console.warn('[migrate] 升级清库失败，下次启动重试：', err)
  }

  /**
   * 对一遍录音的索引和磁盘（v2-M4 §6.4）。
   *
   * 写文件和写索引之间被杀掉会留下两种残留，**都不报错**：指向不存在文件的
   * 索引（界面显示有录音、点下去没声音）、以及没有索引的孤儿文件
   * （永远占着空间，而占用算少了会让上限判不准）。开库之后立刻对一次。
   */
  const reconciled = reconcileRecordings(db, app.getPath('userData'))
  if (reconciled.rows > 0 || reconciled.files > 0) {
    console.warn('[record] 清掉了对不上的录音：', reconciled)
  }

  if (!process.env['ELECTRON_RENDERER_URL']) {
    rendererServer = await serveRenderer(join(__dirname, '../renderer'))
    rendererUrl = rendererServer.url
  }

  allowMicrophone(process.env['ELECTRON_RENDERER_URL'] ?? rendererUrl)
  const { dictService } = registerIpc()

  /**
   * 给老行补上 `search_text`（v2.1-M3-5 §6.8）。
   *
   * `ensureColumn` 只把列补出来，老行的值是 NULL。不补的表现是**升级之前
   * 收藏的词按中文一个都搜不到**，而界面上只显示"没有匹配"——
   * 看不出是数据没补，还会让人以为搜索本身坏了。
   *
   * 放在这里（不是开库那一步）是因为它要**词典**，而词典实例的唯一出处是
   * `registerLookupIpc`（全工程唯一读 resourcesPath 的地方，见那边的注释）。
   * 空库 / 已经补过的库只花一条 `WHERE search_text IS NULL` 的 SELECT。
   */
  if (db) {
    const filled = backfillSearchText(db, dictService)
    if (filled > 0) console.warn(`[vocab] 给 ${filled} 条老生词补上了搜索文本`)
  }
  // v2-M3 §5.2 的三条兜底（睡眠 / 唤醒 / 退出）。**必须在 createWindow 之前**：
  // before-quit 的监听顺序决定了关库那一行会不会抢在写库之前执行
  studyLifecycle = registerStudyLifecycle(() => mainWindow)
  createWindow()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

/**
 * 退出时关库。
 *
 * ⚠️ **必须等 studyLifecycle 说可以了才关**（v2-M3 §5.2）。
 * 学习计时器的最后一段是渲染层在 before-quit 里写回来的，
 * 这里抢先把库关掉的话，那一段到达时没有连接可写——而且一声不响。
 * registerStudyLifecycle 的第一趟只等写库、不让退；它调 app.quit() 之后
 * 再触发一次 before-quit，那时 quitting 为真，才走到下面这几行。
 */
app.on('before-quit', () => {
  if (studyLifecycle && !studyLifecycle.quitting) return

  /**
   * ⚠️ **每一步都必须自己 try/catch**（`runShutdown` 负责）。
   *
   * `before-quit` 里抛一个异常会让 **整个退出被取消**——实测过：
   * 应用继续活着、主线程空闲、再按退出也没反应，界面上一点提示都没有
   * （见 shutdown.ts 文件头 ①）。
   * 于是"`db.close()` 偶然抛一次"的后果不是"数据库没关干净"，
   * 而是**应用再也关不掉**，代价完全不成比例。
   */
  runShutdown([
    {
      name: '关闭数据库',
      run: () => {
        db?.close()
        db = null
      },
    },
    {
      name: '关闭本地伺服',
      run: () => {
        rendererServer?.close()
        rendererServer = null
      },
    },
  ])
})
