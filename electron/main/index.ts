import { app, BrowserWindow, ipcMain, session, shell } from 'electron'
import { join } from 'node:path'
import { registerCaptionsIpc } from './ipc/captions'
import { registerExplainIpc } from './ipc/explain'
import { registerLookupIpc } from './ipc/lookup'
import { registerRecordingIpc } from './ipc/recording'
import { registerReviewIpc } from './ipc/review'
import { registerStudyIpc } from './ipc/study'
import { registerVideosIpc } from './ipc/videos'
import { registerVocabIpc } from './ipc/vocab'
import { registerYtDlpIpc, ytDlpProgressSink } from './ipc/ytdlp'
import { openDb, type Db } from './services/db'
import type { DictService } from './services/dict-service'
import type { ExplainRunner } from './services/explain-runner'
import { backfillSearchText } from './services/vocab'
import { purgeLegacyVocabOnce } from './services/migrate-v21'
import { reconcileRecordings } from './services/recordings'
import { runShutdown } from './services/shutdown'
import { flushStudy, registerStudyLifecycle, type StudyLifecycle } from './services/study-lifecycle'
import { LlmAccess } from './services/llm/access'
import { serveRenderer, type RendererServer } from './services/renderer-server'
import { bundledBinDir, ytDlpVersion } from './services/ytdlp'
import { createYtDlpProvisioner, prewarmYtDlp } from './services/ytdlp-provision'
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

function registerIpc(): { dictService: DictService } {
  // API key 只在主进程里存在：加密文件放 userData，渲染进程拿不到它。
  // 查词和抓字幕（自动字幕的标点还原）共用**同一个** LlmAccess，
  // 所以"查词能用但补标点读不到 key"这种事在结构上就不可能发生。
  const llm = new LlmAccess(app.getPath('userData'))

  /*
    yt-dlp：安装包里带一份（Contents/Resources/bin），后台更新下到 userData/bin，
    用两份里新的那个（v2.1.1，见 services/ytdlp.ts 的候选顺序）。

    ⚠️ 包里那份的目录**只在打包版里传**：开发期 process.resourcesPath 指向 Electron
    自己的 Resources，和我们的包没有关系；开发期走的是 cwd()/resources/bin。

    ⚠️ **只造一个实例**，同时交给 captions source 和 IPC 层。
    provisioner 的单飞是实例级的，各造一个的话两个入口就各下一份 54MB，
    而且两份都往同一个目标改名。
  */
  const ytdlp = createYtDlpProvisioner(
    join(app.getPath('userData'), 'bin'),
    process.env,
    ytDlpProgressSink(() => mainWindow),
    app.isPackaged ? bundledBinDir(process.resourcesPath) : undefined,
  )
  registerYtDlpIpc(ytdlp)
  /*
    启动后在后台把 yt-dlp 跑热，并在到期时检查一次更新，别等用户第一次贴链接时才开始。
    晚 1.5 秒再动：让窗口先出来，不和启动抢资源。理由和边界见 prewarmYtDlp 的注释。
  */
  setTimeout(() => void prewarmYtDlp(ytdlp), 1500)
  registerCaptionsIpc(() => db, llm, createCaptionsSource(process.env, ytdlp))
  const { dictService } = registerLookupIpc(() => db, llm)
  /*
    v2.1-M3-3 流式 AI 解词。**和查词共用同一个 dictService**（词形折叠要问它），
    理由见 ipc/lookup.ts 结尾那段：词典的 resourcesPath 只许读一个地方。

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

  ipcMain.handle('app:ping', () => 'pong')

  // 只报进程内状态，立刻返回。不要在这里塞任何要 spawn 子进程的东西——
  // 之前把 yt-dlp 版本也放进来，结果秒回的 DB/IPC 检查被拖到十几秒。
  ipcMain.handle('app:health', () => ({ ok: db !== null, dbPath }))

  /*
    yt-dlp 版本要起子进程（约 6 秒），单独一条通道，结果缓存。

    找不到（开发期没跑过 `npm run fetch:ytdlp`）不是"装坏了"，所以：
      · 找不到 → 不起子进程，直接 `null`，自检栏显示「未下载」+「下载」按钮；
      · 找到了但跑不起来 → 还是 `null`，那才是真的坏了。
    两者在这条通道上长得一样，分辨靠 `ytdlp:status` 的 `state`。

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
  const win = new BrowserWindow({
    /**
     * 默认窗口大小。**v2-M5 从 1200×800 改成 1440×880。**
     *
     * 1200 是旧的单列布局挑的，放在新布局里是个坏默认值：三列要求 1280
     * 才完整展开，1200 正好落在 1100–1280 那个"视频库自动收成窄条"的区间里——
     * 于是第一次打开应用，视频库是收着的，而用户没做过任何事。
     *
     * 1440×880 就是交接包的基准画布（1440×900 减掉菜单栏的余量）。
     */
    width: 1440,
    height: 880,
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
     * 一点点量出来的，算法和实测值留在 git 历史里。新布局是固定宽度的
     * 三列（视频库 220 + 中列 + 字幕列 460），760 下三列根本排不开。
     *
     * 1100 是交接包定的：≥1280 正常三列，1100–1280 之间视频库自动收成
     * 48px 窄条，再窄就不允许了。
     *
     * tests/e2e/study.spec.ts 的「最小窗口宽度下，计时器和 tab 标签不相交」
     * **不用改也跟得上**——它是从应用自己问 getMinimumSize()，
     * 而不是把数字写死在用例里。
     *
     */
    minWidth: 1100,
    /**
     * 最矮能缩到多少（BACKLOG #38，v2-M5 收尾实测后定）。
     *
     * 判据和 minWidth 同一套（§5C ⑨）：内容不被挤压、不被切掉、不出现
     * 为了装下而冒出来的滚动条。**逐页量，取最大值**：
     *
     * | 页面 | 临界高度 | 再矮一档 |
     * |---|---|---|
     * | 播放页（带视频 + 字幕 + 跟读开）| **682** | 680 → 中列出纵向滚动条，视频被挤成 553×311（本来 568×320）|
     * | 设置页（五组全展开）| ≤420 | 量到 420 都没有够不着的内容 |
     * | 生词本（带数据、展开卡片）| ≤420 | 同上 |
     * | 复习（带数据、翻开答案）| ≤420 | 同上 |
     *
     * 后三页**整列自己会滚**，矮下去只是要多滚两下，没有内容被切掉；
     * 播放页不一样——视频是 16:9 固定比例，中列一旦装不下就出滚动条，
     * 滚动条吃掉宽度、视频跟着变小，于是"窗口变矮"的表现是**视频变小**。
     * 所以约束方是播放页的 682，取整到 **700**（18px 余量，和 minWidth
     * 留 10px 是同一个理由：字体渲染在别的机器 / 别的系统字号下会差出几像素）。
     *
     * ⚠️ **没有**为提示条留高度。实测提示条一条 40px，有它时临界高度抬到
     * 722（量到 725 好、720 开始挤）。但到点提醒和录音已满都是**临时状态**，
     * 为它们把下限抬到 770 等于让用户平时永远缩不到 700；而且那时的退化只是
     * 中列滚动 + 视频小 9px，**没有任何内容够不着**，提示条一关就复原。
     *
     * ⚠️ 量的时候重复踩了 §5C ⑨ 的坑：**第一版在空库上量**后三页，
     * 一路绿到 480 等于没量。还踩了一个新的——第一版判据用"文档纵向溢出"，
     * 而三列布局是满高 + 内部滚动，`document` 永远不溢出，所有采样都是 0。
     * 高度这一侧真正会退化的是"内容被挤"，不是"页面变长"。
     */
    /*
      ⚠️ **v2.1-M2-4 从 700 抬到 740。**

      查词搜索框（§5.5）加在中列、卡片正上方，它**常驻**，实测吃掉 39px。

      ⚠️ 临界点是 **750 不是 740**：光看"中列溢出"会得到 740，但那个高度下
      视频已经被挤小了（320 → 311）——中列不溢出是**因为**视频让出了 9px。
      layout.spec 那条用例把这两件事写成"同一件事的两面"，正是为了防这个。
      从 880 往下量：740 → stage 311 / 溢出 0；**750 → stage 320 / 溢出 0**。

      这和上面那段"不为提示条抬高度"**不矛盾，正相反**：提示条是临时状态
      （到点提醒、录音已满），为它抬下限等于让用户平时永远缩不到 700；
      而搜索框是**永远在那儿**的，不给它留高度就等于把下限定在一个
      "一打开就溢出"的值上。永久元素占的高度要算进下限，临时状态不算。

      是 layout.spec 的「在它允许的最矮处…中列也不出滚动条」当场抓出来的——
      加搜索框时完全没想到会动到窗口下限。
    */
    minHeight: 750,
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
       * - `--shadow-packaged`：打包版隐藏自检条用（v2-M6，BACKLOG #49）。
       *   **走旗标而不是新开一条 IPC**，图的就是"同步"：异步问一次的话，
       *   自检条会先画出来再消失，打包版用户仍然会看到一闪的数据库完整路径，
       *   而那正是 #49 要消掉的东西。真相只有一个来源，就是这里的 `app.isPackaged`。
       */
      additionalArguments: [
        ...(process.env.SHADOW_FAKE_PLAYER === '1' ? ['--shadow-fake-player'] : []),
        ...(app.isPackaged ? ['--shadow-packaged'] : []),
      ],
    },
  })

  mainWindow = win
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
 * 麦克风权限（v1 VAD）。
 *
 * Electron 默认**拒绝**渲染进程的所有权限请求，而且是**静默**拒绝：
 * `getUserMedia` 直接 reject，界面上什么都看不到，很容易误判成"VAD 挂了"。
 *
 * 只放行 `media`，其余一律拒绝——白名单而不是黑名单：
 * 将来 Electron 加了新权限类型，默认不会被顺手放进来。
 *
 * ⚠️ 这只是**应用内**的那道闸。macOS 系统那道闸另算：
 * Info.plist 里必须有 NSMicrophoneUsageDescription（见 electron-builder.yml），
 * 缺了的话系统连授权弹窗都不弹，直接拒绝。
 */
function allowMicrophone(): void {
  session.defaultSession.setPermissionRequestHandler((_wc, permission, callback) => {
    callback(permission === 'media')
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
  session.defaultSession.setPermissionCheckHandler((_wc, permission) => permission === 'media')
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

  allowMicrophone()
  const { dictService } = registerIpc()

  /**
   * 给老行补上 `search_text`（v2.1-M3-5 §6.8）。
   *
   * `ensureColumn` 只把列补出来，老行的值是 NULL。不补的表现是**升级之前
   * 收藏的词按中文一个都搜不到**，而界面上只显示"没有匹配"——
   * 看不出是数据没补，还会让人以为搜索本身坏了。
   *
   * 放在这里（不是开库那一步）是因为它要**词典**，而词典实例的唯一出处是
   * `registerLookupIpc`（词典唯一读 resourcesPath 的地方，见那边的注释）。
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
