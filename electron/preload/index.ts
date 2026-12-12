import { contextBridge, ipcRenderer } from 'electron'
// preload 的构建没有 @shared 别名（之前只用到类型，编译时就擦掉了）；这里要运行时的函数，走相对路径
import { isMenuCommand, type MenuCommand } from '../../shared/menu'
import type { MicAccess } from '@shared/mic'
import type { TipId, TipsSeen } from '@shared/tips'
import type { EmbedDiagnosis } from '@shared/youtube-embed'
import type {
  AiExplainInput,
  AiExplainPush,
  AiExplainStartResponse,
  CaptionsResponse,
  LlmSettingsInput,
  LookupCard,
  DictLookupResponse,
  DictStatus,
  ProbeResponse,
  RecordingEntry,
  RecordingInput,
  RecordingSaveResponse,
  RecordingUsage,
  ReviewConfig,
  ReviewGrade,
  ReviewGradeResponse,
  ReviewSummary,
  SettingsResponse,
  ShadowSettings,
  ShadowSettingsPatch,
  StudyClearResponse,
  StudyDayEntry,
  StudyHistory,
  StudyResponse,
  StudyToday,
  StudyTotal,
  VideoSummary,
  VocabCleanupMode,
  VocabCleanupResponse,
  VocabCountView,
  VocabEntry,
  VocabItem,
  VocabResponse,
  YtDlpEnsureResponse,
  YtDlpProgressPush,
  YtDlpStatus,
} from '@shared/types'

/**
 * 渲染进程唯一的对外通道（TDD §2）。
 * 只暴露白名单方法，渲染进程永远拿不到 ipcRenderer 本体或 Node API。
 */
const api = {
  ping: () => ipcRenderer.invoke('app:ping'),
  health: (): Promise<{ ok: boolean; dbPath: string }> => ipcRenderer.invoke('app:health'),
  /** 单独一条通道：取版本要起子进程，不能拖慢 health */
  ytdlpVersion: (): Promise<string | null> => ipcRenderer.invoke('app:ytdlpVersion'),

  /**
   * v2.1-M1 yt-dlp 首次下载（§4.3 / §4.4）。
   *
   * ⚠️ `missing` 是**正常的首次状态**，不是故障——界面上说「未下载」而不是
   * 「未找到」，后者读起来像装坏了。
   *
   * `ensureYtdlp` 返回**判别联合**，失败必须看 `ok`：三种失败各有各的下一步
   * （`NETWORK` 等网 / `YTDLP_DOWNLOAD` 多半是上游改了资产名 / `YTDLP_CHECKSUM`
   * 重试或换网络），当成一种只能说得含糊。
   */
  ytdlpStatus: (): Promise<YtDlpStatus> => ipcRenderer.invoke('ytdlp:status'),
  ensureYtdlp: (options?: { force?: boolean }): Promise<YtDlpEnsureResponse> =>
    ipcRenderer.invoke('ytdlp:ensure', options),
  cancelYtdlp: (): Promise<void> => ipcRenderer.invoke('ytdlp:cancel'),
  /**
   * 下载进度。本期**第二组**主→渲染推送（第一组是下面的 onStudyLifecycle）。
   *
   * ⚠️ 和那一组同样的要求：**必须返回退订函数**。不返回的话 React 的
   * StrictMode 双挂载会留下一个永远收消息的旧监听，进度会被处理两遍。
   * 这不是假设——`onStudyLifecycle` 已经为这件事踩过一次。
   *
   * ⚠️ `totalBytes` 可能是 **null**（服务器没给 Content-Length）。
   * 那时**不要显示百分比**：编出来的百分比会卡在某个数上不动，看起来像死了。
   *
   * ⚠️ **整个载荷为 `null` 表示"下载结束了"**（成功失败都一样）。
   * 不收这一下的话界面上那条「下载中…」会永远挂着（§4.4）。
   */
  onYtdlpProgress: (fn: (p: YtDlpProgressPush) => void): (() => void) => {
    const handler = (_e: unknown, p: YtDlpProgressPush) => fn(p)
    ipcRenderer.on('ytdlp:progress', handler)
    return () => ipcRenderer.removeListener('ytdlp:progress', handler)
  },
  /**
   * 抓字幕并入库；已抓过的直接读库。错误以结构化返回值给出，不抛异常。
   *
   * - `refresh`：连字幕一起重抓（标点仍复用缓存）。
   * - `repunctuate`：只重补标点，绕开标点缓存，不重抓字幕。
   */
  fetchCaptions: (
    url: string,
    options?: { refresh?: boolean; repunctuate?: boolean },
  ): Promise<CaptionsResponse> => ipcRenderer.invoke('captions:fetch', url, options),

  /**
   * 流式 AI 解词（v2.1-M3-3，§6.3）。**要花钱、要联网、要配 key。**
   *
   * 用法：自己生成一个 `requestId`（`crypto.randomUUID()`）→ `startAiExplain` →
   * 用 `onAiExplain` 收分片 → 需要时 `cancelAiExplain(同一个 id)`。
   *
   * ⚠️ **requestId 由渲染进程生成**，不是主进程发回来的。
   * 主进程生成的话，id 只能靠 start 的返回值带回来，而推送**可能早于
   * invoke 的 promise resolve** 到达——第一片到了而卡片还不知道自己的 id。
   *
   * ⚠️ `start` **不抛异常**：没配 key、输入太长、库没起来都走 `{ ok: false, error }`。
   * 抛出去的话渲染进程只拿到一个字符串，错误码（NO_LLM_KEY 之类）整个丢了。
   */
  startAiExplain: (requestId: string, input: AiExplainInput): Promise<AiExplainStartResponse> =>
    ipcRenderer.invoke('lookup:ai:start', requestId, input),
  /** 取消。不认识的 id 是 no-op——卡片关掉时顺手取消一次是正常操作，不该报错 */
  cancelAiExplain: (requestId: string): Promise<void> =>
    ipcRenderer.invoke('lookup:ai:cancel', requestId),
  /**
   * 解词的分片与终结事件。本期**第三组**主→渲染推送。
   *
   * ⚠️ 和前两组同样的要求：**必须返回退订函数**。不返回的话 React 的
   * StrictMode 双挂载会留下一个永远收消息的旧监听，每一片都被处理两遍——
   * 讲解会变成"每段都重复一遍"。`onStudyLifecycle` 已经为这件事踩过一次。
   *
   * ⚠️ 回调里要**自己比 requestId**：用户连点两个词时，前一条的分片
   * 可能还在路上（主进程已经不发了，但在途的拦不住）。不比的话后到的
   * 分片会贴进当前这张卡片。
   */
  onAiExplain: (fn: (push: AiExplainPush) => void): (() => void) => {
    const handler = (_e: unknown, push: AiExplainPush) => fn(push)
    ipcRenderer.on('lookup:ai:push', handler)
    return () => ipcRenderer.removeListener('lookup:ai:push', handler)
  },

  /** 讲解缓存里有几条。设置页显示「共 N 条」，也是「清除」那条用例的阳性对照 */
  countExplains: (): Promise<number> => ipcRenderer.invoke('explain:count'),
  /**
   * 清空讲解缓存（v2.1-M3-5）。返回清掉几条。
   *
   * ⚠️ **只清缓存，生词本里已经存下来的讲解不受影响**——那是收藏时拷进
   * `card_json` 的一份快照，不是外键引用。设置页的文案必须把这件事说清楚：
   * 用户点这颗按钮之前得知道自己不会把生词本掏空。
   */
  clearExplains: (): Promise<{ cleared: number }> => ipcRenderer.invoke('explain:clear'),

  /**
   * 本地词典查词（v2.1-M2-3）。**不联网、不碰 LLM、不要 key、零成本。**
   * 这是划词之后立刻走的那条路；查不到时 `result.step === null`，不是 error。
   */
  dictLookup: (term: string): Promise<DictLookupResponse> =>
    ipcRenderer.invoke('dict:lookup', term),

  /** 词典在不在、版本、条数（给自检栏和设置页） */
  dictStatus: (): Promise<DictStatus> => ipcRenderer.invoke('dict:status'),

  /*
    在线真人发音的 dictAudio / getOnlineAudio / setOnlineAudio **v2.1-M7-5e 删了**（ADR-8）。
    朗读只走渲染进程的 speechSynthesis，不碰 IPC、不碰网络。
    `tests/e2e/lookup.spec.ts`「朗读」那组断言这三个名字不在 window.api 上。
  */

  /**
   * 「关于我」（v2.1-M4-4）。`setAboutMe` 返回**实际存下的**值（主进程清理过的）。
   * ⚠️ 它会随每次 AI 解词发给 LLM 服务商——设置页必须一直写明这件事。
   */
  getAboutMe: (): Promise<string> => ipcRenderer.invoke('lookup:aboutMe:get'),
  setAboutMe: (text: string): Promise<string> => ipcRenderer.invoke('lookup:aboutMe:set', text),

  /**
   * 读取 BYOK 设置。
   * ⚠️ 返回值里只有 keySource（配没配、从哪儿来），**没有 key 本身**——
   * 这条通道是单向的，密钥只进不出。
   */
  getSettings: (): Promise<SettingsResponse> => ipcRenderer.invoke('settings:get'),
  saveSettings: (input: LlmSettingsInput): Promise<SettingsResponse> =>
    ipcRenderer.invoke('settings:save', input),
  /** 用一次最小的真实调用确认配置是通的 */
  probeLlm: (): Promise<ProbeResponse> => ipcRenderer.invoke('settings:probe'),
  /**
   * 用户看过钥匙串说明、点了「继续」。之后主进程才会去取存着的 key
   * （在那之前，要用 key 的操作一律回 `KEYCHAIN_CONSENT`，不碰钥匙串）。
   */
  keychainConsent: (): Promise<void> => ipcRenderer.invoke('keychain:consent'),

  saveVocab: (card: LookupCard): Promise<VocabResponse> => ipcRenderer.invoke('vocab:save', card),
  listVocab: (): Promise<VocabEntry[]> => ipcRenderer.invoke('vocab:list'),
  removeVocab: (id: number): Promise<{ ok: boolean }> => ipcRenderer.invoke('vocab:remove', id),

  /**
   * v2.1-M5 生词本 1,000 条清理（§8.2）。两条都只碰本地库。
   *
   * `countVocab` 带回三种清理**各自会删几条**（`wouldRemove`），二次确认框的「将删除 N 条」用它。
   * ⚠️ `cleanupVocab` **不可恢复、不做备份**；不认识的 mode 返回 `ok: false`、一行不删。
   * `'later'`（稍后再说）一行不删，只记下当前条数。
   */
  countVocab: (): Promise<VocabCountView> => ipcRenderer.invoke('vocab:count'),
  cleanupVocab: (mode: VocabCleanupMode): Promise<VocabCleanupResponse> =>
    ipcRenderer.invoke('vocab:cleanup', mode),

  /**
   * M7 生词本 + 复习。
   * 一次把两个页面要的都取回来（列表 / 今日队列 / 汇总 / 配置），
   * 省得生词本和复习页各发一轮 IPC 再自己凑。
   */
  reviewOverview: (): Promise<{
    items: VocabItem[]
    due: VocabItem[]
    summary: ReviewSummary
    config: ReviewConfig
  }> => ipcRenderer.invoke('review:overview'),
  /** 给一条评分并推进 SM-2 排程 */
  gradeReview: (vocabId: number, grade: ReviewGrade): Promise<ReviewGradeResponse> =>
    ipcRenderer.invoke('review:grade', vocabId, grade),
  getReviewConfig: (): Promise<ReviewConfig> => ipcRenderer.invoke('review:getConfig'),
  setReviewConfig: (config: ReviewConfig): Promise<ReviewConfig> =>
    ipcRenderer.invoke('review:setConfig', config),

  /**
   * M8 跟读断句参数，连带遮盖和录音上限。
   *
   * setShadowConfig 返回的是主进程**清洗后**的值（超范围会被钳制），
   * 设置页要拿返回值回显，而不是回显自己刚发出去的那个——
   * 否则界面显示 99999ms、实际生效 2000ms，两边永远对不上。
   *
   * **不新增 channel**（TDD §5）：遮盖、录音都挂在这条已有通道上各带一个字段。
   * 入参是补丁，只写提到的那部分（见 ShadowSettingsPatch）。
   */
  getShadowConfig: (): Promise<ShadowSettings> => ipcRenderer.invoke('shadow:getConfig'),
  setShadowConfig: (patch: ShadowSettingsPatch): Promise<ShadowSettings> =>
    ipcRenderer.invoke('shadow:setConfig', patch),

  /**
   * v2-M2 视频库（§4A.3）。两条都**只读本地库，一次网络都不打**。
   *
   * `removeVideos` 返回的是**真正删掉的数量**，不是入参长度——
   * 界面要据此报数，回显入参会把"这个 id 其实不在库里"说成删成功了。
   */
  listVideos: (): Promise<VideoSummary[]> => ipcRenderer.invoke('videos:list'),
  removeVideos: (videoIds: string[]): Promise<number> =>
    ipcRenderer.invoke('videos:remove', videoIds),

  /**
   * v2-M3 学习计时器（§5.4）。三条都只读写本地库，一次网络都不打。
   *
   * 成功时都带回**同一个快照**（今天是哪天 / 今天多少 / 目标多少）：
   * 写完就拿到权威值，不用再发一轮"那现在到底多少了"。
   *
   * `addStudy` 收的是**一组**增量而不是一个数：跨 0 点的那一跳要同时
   * 记进两天（§5.2），一个数表达不了"1.8 秒记昨天、0.2 秒记今天"。
   *
   * ⚠️ 两个写操作返回**判别联合**，失败必须看 `ok`（见 StudyResponse）：
   * 渲染层拿回执当权威值、并据此清掉本地还没写出去的增量，
   * 把失败当成功会让计时器跳回 0:00、刚学的时间被悄悄丢掉。
   * `studyToday` 是读，库没起来时给零快照就够了。
   */
  addStudy: (entries: StudyDayEntry[]): Promise<StudyResponse> =>
    ipcRenderer.invoke('study:add', entries),
  studyToday: (): Promise<StudyToday> => ipcRenderer.invoke('study:today'),
  /** 毫秒入参，界面只给分钟档位（§5.4）；0 = 不设目标 */
  setStudyGoal: (goalMs: number): Promise<StudyResponse> =>
    ipcRenderer.invoke('study:setGoal', goalMs),
  /** v2.2 达成目标时响不响一声（默认关）。写的那条回落库后的值，界面拿它回显 */
  getStudyBeep: (): Promise<boolean> => ipcRenderer.invoke('study:getBeep'),
  setStudyBeep: (on: boolean): Promise<boolean> => ipcRenderer.invoke('study:setBeep', on),

  /**
   * v2.1-M6 打卡面板（§9.2 / §9.3）。三条都只碰本地库，一次网络都不打。
   *
   * `studyHistory(days)` 回含今天在内的最近 `days` 天，从早到晚、补满 0，
   * 日期在主进程算好（主进程把 `days` 钳在 1~366，不是整数按 30）。
   * `studyTotal` 的 `days` 只数学过（ms > 0）的天。
   *
   * ⚠️ `studyClearAll` 是**不可恢复**的写操作，返回判别联合，失败必须看 `ok`
   * （同 `addStudy`）；`removed` 是这一次实际删掉的。今日目标不受影响。
   */
  studyHistory: (days: number): Promise<StudyHistory> => ipcRenderer.invoke('study:history', days),
  studyTotal: (): Promise<StudyTotal> => ipcRenderer.invoke('study:total'),
  studyClearAll: (): Promise<StudyClearResponse> => ipcRenderer.invoke('study:clearAll'),

  /**
   * v2-M3 §5.2 的三条兜底：睡眠 / 唤醒 / 退出。
   *
   * 这是**主进程推给渲染进程**的唯一一组消息，方向和别的通道相反
   * （别的都是渲染进程 invoke 主进程）。理由：`powerMonitor` 只有主进程有，
   * 而退出时机也只有主进程知道——渲染进程被销毁之后拦都来不及拦。
   *
   * 回调只暴露"发生了什么"，**不暴露 ipcRenderer 本体**：
   * 和整个 preload 的白名单原则一致。
   *
   * `onStudyLifecycle` 返回一个退订函数——不返回的话，React 的
   * StrictMode 双挂载会留下一个永远收消息的旧监听，一条 suspend
   * 会被处理两遍。
   *
   * `studyFlushed` 是写完之后的回话。主进程拦着退出在等它，
   * 等不到就按超时放行（300ms），所以**漏调它的代价是退出慢 300ms**，
   * 不是卡死。
   */
  onStudyLifecycle: (
    fn: (event: 'suspend' | 'resume' | 'quit' | 'away' | 'back') => void,
  ): (() => void) => {
    const handlers: Array<[string, () => void]> = [
      ['study:suspend', () => fn('suspend')],
      ['study:resume', () => fn('resume')],
      ['study:quit', () => fn('quit')],
      // v2.3：EchoMate 不再是当前在用的应用 / 又回来了（主进程看窗口焦点，见 study-lifecycle.ts）
      ['study:away', () => fn('away')],
      ['study:back', () => fn('back')],
    ]
    for (const [channel, handler] of handlers) ipcRenderer.on(channel, handler)
    return () => {
      for (const [channel, handler] of handlers) ipcRenderer.removeListener(channel, handler)
    }
  },
  /** 告诉主进程"写完了，可以退了" */
  studyFlushed: (): void => ipcRenderer.send('study:flushed'),

  /**
   * v2-M4 跟读录音（§6.4）。五条都**只读写本地文件和库，一次网络都不打**。
   *
   * 录音的两个**配置**（开关、空间上限）不在这里——它们挂在已有的
   * `shadow:getConfig/setConfig` 上（和 mask 一样）。这五条管的是
   * **数据**：按视频按句子走，而且背着几十 KB 的音频。
   *
   * ⚠️ `saveRecording` 返回**判别联合**，失败必须看 `ok`（见 RecordingSaveResponse）：
   * 回一个"成功"的假快照会让界面显示"录上了"而磁盘上什么都没有，
   * 用户下一次想回听才发现，那时已经补录不了了。
   *
   * ⚠️ `getRecording` 给的是**字节**，不是路径、也不是 file:// URL。
   * 渲染进程自己包成 Blob 再 createObjectURL——既不让它拿到真实文件路径
   * （和 contextIsolation 的立场一致），也正好对上 CSP 的 `media-src 'self' blob:`。
   */
  saveRecording: (input: RecordingInput): Promise<RecordingSaveResponse> =>
    ipcRenderer.invoke('recording:save', input),
  getRecording: (videoId: string, unitIndex: number): Promise<Uint8Array | null> =>
    ipcRenderer.invoke('recording:get', videoId, unitIndex),
  listRecordings: (videoId: string): Promise<RecordingEntry[]> =>
    ipcRenderer.invoke('recording:list', videoId),
  clearRecordings: (): Promise<{ removed: number; usage: RecordingUsage }> =>
    ipcRenderer.invoke('recording:clear'),
  /** 「重录」要先把这一句已有的录音删掉（§6.3） */
  removeRecording: (
    videoId: string,
    unitIndex: number,
  ): Promise<{ removed: boolean; usage: RecordingUsage }> =>
    ipcRenderer.invoke('recording:remove', videoId, unitIndex),
  recordingUsage: (): Promise<RecordingUsage> => ipcRenderer.invoke('recording:usage'),

  /**
   * 是否使用假播放器。只有主进程在 SHADOW_FAKE_PLAYER=1 下启动时才为 true，
   * 供 E2E 离线验证播放控制逻辑；正常启动的应用永远是 false。
   */
  fakePlayer: process.argv.includes('--shadow-fake-player'),

  /**
   * 是否用假的语音检测（自动跟读）。只有主进程在 SHADOW_FAKE_VAD=1 下启动时才为 true：
   * E2E 用它从测试里直接发"开口 / 说完 / 误触发"，不加载模型、不靠真人对着麦克风说话。
   * 正常启动的应用永远是 false。
   */
  fakeVad: process.argv.includes('--shadow-fake-vad'),

  /**
   * 是不是打包后的应用（v2-M6，BACKLOG #49）。
   *
   * 来源是主进程的 `app.isPackaged`，经 `additionalArguments` 传过来，
   * 所以这里是**同步**的、第一帧就准——自检条据此在打包版里隐藏，
   * 不会先画出来再消失（那样数据库完整路径会闪一下）。
   *
   * ⚠️ 这不是权限边界，只是"给谁看"的开关。渲染层本来就拿不到敏感能力，
   * 真要防的东西不能靠它。
   */
  isPackaged: process.argv.includes('--shadow-packaged'),

  /**
   * 自检条要不要一直显示。默认不显示：它是排查用的验证面，上面是数据库和词典的完整路径，
   * 对用户没有意义。以前只有打包版藏，开发方式启动时一直挂在页面底部，
   * 看到的界面就和正式版不一样。启动时设 `SHADOW_SELFCHECK=1` 打开（E2E 默认打开）。
   * 出问题时它照样现身，不受这个开关影响。和 `isPackaged` 一样走旗标，第一帧就准。
   */
  showSelfCheck: process.argv.includes('--shadow-selfcheck'),

  /**
   * 网络闸开着（`SHADOW_NO_NETWORK=1`，离线测试）。
   *
   * 渲染层只有一处会自己发外网请求：首屏推荐视频的缩略图（`<img>` 指向 i.ytimg.com）。
   * 主进程那几个出口有 no-network.ts 拦着，`<img>` 拦不到——所以把闸的状态递过来，
   * 界面据此直接画占位块、不渲染那个 `<img>`。
   */
  noNetwork: process.argv.includes('--shadow-no-network'),

  /**
   * 这次启动要不要出首次启动引导。来源是主进程读的库（`onboarding.doneAt` 在不在），
   * 同样走旗标：第一帧就准，不会先画出首屏再被引导盖住。
   */
  firstRun: process.argv.includes('--shadow-first-run'),
  /** 引导走完或被跳过。只写本地库 */
  completeOnboarding: (): Promise<void> => ipcRenderer.invoke('onboarding:complete'),
  /**
   * 重看引导：示例视频是这一趟才进库的（true），或者已经收拾掉了（false）。
   * 半路关了窗口的话，主进程下次开窗口时照这一行把它拿掉
   */
  markReplaySample: (added: boolean): Promise<void> => ipcRenderer.invoke('onboarding:replay-sample', added),

  /**
   * 启动加载画面的测试缝（主进程按 `SHADOW_SPLASH` 传旗标）：
   * `'off'` 不显示，`'stall'` 让"就绪"永远不来（验 3 秒上限）。正常启动是 `'on'`。
   * 同步值：加载画面要在第一帧就知道自己画不画。
   */
  splash: (process.argv.includes('--shadow-splash=off')
    ? 'off'
    : process.argv.includes('--shadow-splash=stall')
      ? 'stall'
      : 'on') as 'on' | 'off' | 'stall',

  /** 用到时才出现的提示：每条看过没有（shared/tips.ts） */
  getTips: (): Promise<TipsSeen> => ipcRenderer.invoke('tips:get'),
  /** 记下一条提示看过了（点了「知道了」，或者用过那个功能）。返回最新的全量 */
  markTipSeen: (id: TipId): Promise<TipsSeen> => ipcRenderer.invoke('tips:seen', id),

  /** 打开 macOS「系统设置 › 隐私与安全性 › 麦克风」。测试环境下不真的打开，只回地址 */
  openMicSettings: (): Promise<{ url: string; opened: boolean }> =>
    ipcRenderer.invoke('system:openMicSettings'),
  /** 系统那一侧给没给过麦克风权限（问的是 macOS 隐私设置，不会弹授权框） */
  micAccess: (): Promise<MicAccess> => ipcRenderer.invoke('system:micAccess'),

  /**
   * 嵌入播放器报 101 / 150（不让在这里播）时问主进程：YouTube 的 iframe 里画的是
   * "要求登录确认不是机器人"（`sign-in`）、"作者禁止嵌入"（`blocked`），还是看不出来（`unknown`）。
   * 主进程会稍等重看几次，最多一秒半左右才回（见 electron/main/services/youtube-embed.ts）。
   */
  diagnoseYouTubeEmbed: (): Promise<EmbedDiagnosis> => ipcRenderer.invoke('youtube:diagnose-embed'),
  /** 「登录 YouTube」：开登录窗口；已经开着就拿到前面（`opened: false`） */
  openYouTubeLogin: (): Promise<{ opened: boolean }> => ipcRenderer.invoke('youtube:open-login'),
  /**
   * 登录窗口关了（登录完自动关的，或者用户自己关的）。播放页据此重新加载视频。
   * 和别的推送一样**返回退订函数**。
   */
  onYouTubeLoginClosed: (fn: () => void): (() => void) => {
    const handler = () => fn()
    ipcRenderer.on('youtube:login-closed', handler)
    return () => ipcRenderer.removeListener('youtube:login-closed', handler)
  },

  /**
   * 菜单栏点了「设置…」（⌘,）或「重新看一遍上手引导」。主进程推过来，响不响应由界面判断。
   * 和别的推送一样**返回退订函数**（StrictMode 双挂载会留下旧监听，一次点击被处理两遍）。
   */
  onMenuCommand: (fn: (cmd: MenuCommand) => void): (() => void) => {
    const handler = (_e: unknown, cmd: unknown) => {
      if (isMenuCommand(cmd)) fn(cmd)
    }
    ipcRenderer.on('menu:command', handler)
    return () => ipcRenderer.removeListener('menu:command', handler)
  },
}

contextBridge.exposeInMainWorld('api', api)

export type Api = typeof api
