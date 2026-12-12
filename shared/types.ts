/**
 * 主进程 / 渲染进程共享的核心数据类型。
 * 对应《技术设计方案_TDD.md》第 4 节。
 */

/** 词级时间：一个词及其出现时间（绝对毫秒，非相对 cue 起点） */
export interface WordTiming {
  text: string
  startMs: number
}

/** 原始字幕片段 */
export interface Cue {
  text: string
  startMs: number
  endMs: number
  /** json3 才有；自动字幕缺失时为 undefined，断句需容错 */
  words?: WordTiming[]
}

/** 跟读单元 */
export interface ShadowUnit {
  index: number
  text: string
  startMs: number
  endMs: number
  /**
   * 本单元由**新讲话人**开头（R0，v2-M1）。
   *
   * 两处用它：全文面板在这里画一个换人分隔；跟读层据此判断
   * "换人开头的短附和不停"（`>> Yeah.` 这种，见 shared/shadow.ts）。
   *
   * 可选字段：老库里切好的单元没有它，读回来是 undefined，当 false 用。
   */
  speakerChange?: boolean
}

/**
 * 设置页可调的跟读断句参数（TDD §7.2）。
 * 默认值、上下限与清洗都在 shared/shadow-config.ts，主/渲染共用同一份。
 */
export interface ShadowConfig {
  /** 静音达到这个长度就断句 */
  pauseMs: number
}

/**
 * 字幕遮盖模式（v2-M2 §4B.1）。
 *
 * · `none`   不遮盖——全文正常显示，等同 v1 行为
 * · `all`    始终遮盖——遮住的词一直不揭开，想看答案就切回不遮盖
 * · `reveal` 边听边揭——普通播放时播完一句就揭开；跟读模式下跟读完才揭开
 */
export type MaskMode = 'none' | 'all' | 'reveal'

/**
 * 遮盖设置。默认值、可选项、清洗都在 shared/mask-config.ts，主/渲染共用。
 *
 * 只有模式和比例两项：遮哪几个词由它们和视频本身算出来（shared/mask.ts），没有别的状态要存。
 */
export interface MaskConfig {
  mode: MaskMode
  /** 遮盖比例，50 或 100。0% 由 mode: 'none' 承担，不是一档比例 */
  ratio: number
}

/**
 * `shadow:getConfig` / `shadow:setConfig` 的载荷。
 *
 * **是 ShadowConfig 的超集，不是替代**——不新增 IPC channel（§5），
 * 别的设置就挂在这条已有的通道上多带一个字段。
 * 老形状 `{ pauseMs }` 原样还在，读它的地方一行都不用改。
 *
 * v2-M2 的遮盖设置按同一条路加了 `mask`（TDD §10：**不新开 channel**）。
 */
export interface ShadowSettings extends ShadowConfig {
  /** 自动跟读（v2.3 加回来）。同样不新开 channel，挂在这条通道上 */
  vad: ShadowVadConfig
  mask: MaskConfig
  /** v2-M4 跟读录音（§6）。同样不新开 channel，挂在这条通道上 */
  record: RecordConfig
  /** 播放选项（跟读控制的「播放选项」浮层）。同样不新开 channel */
  play: PlayOptions
}

/**
 * 自动跟读的参数（v2.3 加回来，沿用 v2.1 的四个字段和 settings 表里的四个键）。
 *
 * 默认值、上下限、清洗和到 vad-web 参数的映射都在 shared/vad-config.ts。
 */
export interface ShadowVadConfig {
  /** 自动跟读总开关。默认关——开了、停在句末时才会开麦 */
  enabled: boolean
  /** 从"停止说话"到"自动续播"的**总**时长（含 vad-web 自己的宽限期） */
  silenceMs: number
  /** 等用户开口的上限；超了就退回手动，不无限等下去 */
  speechTimeoutMs: number
  /** 0~100，越大越容易把声音判成人声。映射到 vad-web 的两个阈值 */
  sensitivity: number
}

/**
 * 播放选项：单句循环、每句播完停下、速度。
 * 默认值、清洗、两个开关怎么组合都在 shared/play-options.ts，主/渲染共用。
 */
export interface PlayOptions {
  /** 单句循环：这一句之后接的还是这一句 */
  loop: boolean
  /** 每句播完停下等用户 */
  pauseAtEnd: boolean
  /** 播放速度，0.75 / 1 / 1.25 三档之一 */
  rate: number
}

/**
 * 跟读录音的设置（v2-M4 §6.1 / §6.7）。
 *
 * 默认值、档位与清洗在 shared/record-config.ts，主/渲染共用同一份。
 *
 * 只剩上限一项：录音由用户在跟读时按回车开始和结束（v2.2），没有"开着就每句都录"的开关。
 */
export interface RecordConfig {
  /**
   * 录音允许占用的最大字节数。**0 = 不限**（§6.7）。
   *
   * 存字节而不是 MB：判定发生在主进程、拿到的是真实文件大小，
   * 换算放在界面那一侧只需要一处，而反过来每次判定都要换算。
   */
  maxBytes: number
}

/**
 * 写配置时只带**改动的那部分**。
 *
 * 为什么不是整个对象：设置页"打开时不往库里写东西"是一条被 E2E 钉住的约束
 * （写了就再也分不出"用户从没碰过这个旋钮"和"用户手动选了默认值"）。
 * 拖断句滑块只该落 `shadow.pauseMs` 一行，不该顺手把别的键也写进去。
 */
export interface ShadowSettingsPatch {
  pauseMs?: number
  vad?: Partial<ShadowVadConfig>
  mask?: Partial<MaskConfig>
  record?: Partial<RecordConfig>
  play?: Partial<PlayOptions>
}

/**
 * 一条录音的索引（v2-M4 §6.4）。**不含音频字节**——
 * 列表要在打开视频时一次性取回来（哪几句有录音），背着几十 MB 的
 * 音频走 IPC 是不可接受的；字节由 `recording:get` 按需单独取。
 */
export interface RecordingEntry {
  /** 第几句。和 `shadow_units.idx` 同一个编号 */
  unitIndex: number
  durationMs: number
  bytes: number
  /**
   * 录的时候那一句是什么样（§6.4 最后一条）。
   *
   * 断句规则一变句子编号就会错位，旧录音会对不上。存着这三样，
   * 就能判出"这条录音已经失效"而不是张冠李戴地播给用户听。
   */
  startMs: number
  endMs: number
  text: string
  /** 录的时候的断句指纹（shadowSignature）。失效判定的快路 */
  segSig: string | null
  createdAt: number
}

/**
 * 存一句录音要带的东西（`recording:save` 的入参）。
 *
 * 除了字节，其余全是"**录的时候**那一句什么样"——原样存回索引，
 * 供日后判断"断句变了，这条录音已失效"（§6.4 最后一条）。
 *
 * ⚠️ 主进程那一侧把它当 `unknown` 收：IPC 入参不是函数调用，
 * 这里的类型只约束**我们自己**的调用点。
 */
export interface RecordingInput {
  videoId: string
  unitIndex: number
  /** WAV 的字节（shared/wav.ts 编好的）。渲染进程编码，主进程只负责写 */
  bytes: Uint8Array
  durationMs: number
  startMs: number
  endMs: number
  text: string
  segSig: string | null
}

/** 录音占用（§6.7）。`maxBytes` 一起带回来，界面不用再问一次配置 */
export interface RecordingUsage {
  bytes: number
  /** 有多少条录音 */
  count: number
  /** 当前上限，0 = 不限 */
  maxBytes: number
}

/**
 * `recording:save` 的返回值（v2-M4 §6.4 / §6.7）。
 *
 * ⚠️ **判别联合，失败必须看 `ok`**，理由同 `StudyResponse`：
 * 回一个"成功"的假快照会让界面显示"录上了"，而磁盘上什么都没有——
 * 用户下一次想回听才发现，那时已经没法补录了。
 *
 * `full` 和 `io` 刻意分开：一个是"去清理"，一个是"这台机器写不进去"，
 * 用户的下一步完全不同。
 */
export type RecordingSaveResponse =
  | { ok: true; usage: RecordingUsage }
  | { ok: false; reason: 'full' | 'bad-input' | 'io'; usage: RecordingUsage; error: AppError }

export interface VideoInfo {
  videoId: string
  url: string
  title: string
  durationMs: number
}

/**
 * 视频库列表里的一项（v2-M2 §4A.3）。
 *
 * 刻意不是 `VideoInfo`：列表要的是"回播和清理"所需的那几样
 * （最后打开时间、有多少关联生词），而 `VideoInfo` 是"正在播的这个视频是什么"。
 * 合成一个类型的话，列表就得背着 `url` 走，而删除确认框又得去别处凑 vocabCount。
 */
export interface VideoSummary {
  videoId: string
  title: string
  durationMs: number
  /**
   * 最后一次打开的时间。老库里这一列是 NULL，读的时候用 `created_at` 兜底，
   * 所以这里**一定是个数**——界面不用再为 null 分一条岔路。
   */
  lastOpenedAt: number
  /**
   * 生词本里有多少条来自这个视频。
   * 删除确认框要用它说出"生词保留，但回到原句要重新联网抓字幕"。
   */
  vocabCount: number
  /**
   * 这份缓存用的是哪种字幕。首屏「最近练过」据此标出"人工字幕"还是
   * "自动字幕，断句可能不准"——下次一眼看得出哪些视频的断句可靠。
   * 老库里这一列可能是 NULL。
   */
  captionSource: 'manual' | 'auto' | null
  /** 切成了多少句。0 = 不知道（老库里没存跟读单元） */
  unitCount: number
}

/**
 * 某一天学了多少（v2-M3 §5.4）。`study:add` 的入参就是一组这个。
 *
 * **存毫秒不存秒**：计时中每 30 秒写一次增量，每次都取整到秒的话，
 * 不到一秒的余数会在每一次写库时被丢掉——一天几十次，攒起来是几十秒。
 */
export interface StudyDayEntry {
  /** 本地日期 `YYYY-MM-DD`（见 shared/study-day.ts，按本地时区算） */
  day: string
  ms: number
}

/**
 * 计时器显示要的那三样（v2-M3 §5.4）：今天是哪天、今天累计、今日目标。
 *
 * `study:add` 和 `study:today` 都返回它——写完就能拿到权威值，
 * 不用再发一轮"那现在到底多少了"。
 */
export interface StudyToday {
  day: string
  ms: number
  /** 今日目标毫秒数；**0 = 不设目标**（只显示累计，不提醒） */
  goalMs: number
}

/**
 * `study:add` / `study:setGoal` 的返回值（v2-M3 §5.4）。
 *
 * ⚠️ **写操作失败必须说出来，不能回一个零快照冒充成功。**
 * 渲染层把回执当作今天的权威值、并据此清掉本地还没写出去的增量
 * （study-timer.ts 的 `synced`）——回一个 ms: 0 的假快照，
 * 表现出来是计时器当场跳回 0:00，而用户刚学的那半小时已经被丢掉了。
 * 失败时渲染层走 `flush-failed`，增量留在 pending 里下次重写。
 *
 * 形状沿用 v0 的判别联合（见 CaptionsResponse / ReviewGradeResponse）：
 * 错误也是正常返回值，不走异常。
 *
 * 读操作（`study:today`）不同：它返回零快照就够了，和 `videos:list`
 * 在库没起来时给空列表同一个理由——计时器宁可显示 0:00，也不该让 tab 栏白着。
 */
export type StudyResponse = { ok: true; today: StudyToday } | { ok: false; error: AppError }

/**
 * `study:history(days)` 的返回值（v2.1-M6 §9.2 / §12）。
 *
 * `days` 含今天、从早到晚、**补满 0**，长度就是请求的天数（钳过之后），
 * 最后一个就是 `today`。日期列表在主进程按本地日期算好——渲染进程不做日期运算，
 * 免得两边对"今天"的理解漂开。
 */
export interface StudyHistory {
  today: string
  days: StudyDayEntry[]
}

/**
 * `study:total` 的返回值，也是清零时 `removed` 的形状。
 *
 * `days` **只数 `ms > 0` 的行**（PRD 打卡标准：时长 > 0，§9.0 决定 E）；
 * `ms` 是全表之和——包括未来日期的行（系统时钟被往回调过，决定 10）。
 */
export interface StudyTotal {
  days: number
  ms: number
}

/**
 * `study:clearAll` 的返回值（v2.1-M6 §9.3）。
 *
 * ⚠️ 判别联合，理由同 `StudyResponse`：库没起来时回一个"清掉了 0 天"的成功，
 * 界面会说"已清除"，而记录其实一行没动。`removed` 是**这一次实际删掉的**，
 * 在同一个事务里先统计再删，不是调用方事先读到的数。
 */
export type StudyClearResponse = { ok: true; removed: StudyTotal } | { ok: false; error: AppError }

export interface CaptionsResult {
  video: VideoInfo
  cues: Cue[]
  /** 人工字幕还是自动字幕（ASR） */
  source: 'manual' | 'auto'
  /**
   * 是否带词级时间。
   * 实测：人工字幕通常只有整句时间，自动字幕（ASR）反而带词级时间。
   * 所以"人工字幕"和"词级时间"是两个独立维度，断句对齐精度看这个字段。
   */
  hasWordTimings: boolean
}

/**
 * 抓取结果 + 断句后的跟读单元。
 * 抓取实现只负责产出 cues；断句在服务层做，所以类型上分开：
 * CaptionsResult 是"抓到什么"，Transcript 是"加工成什么"。
 */
export interface Transcript extends CaptionsResult {
  /** 全文视图按这个排版，M5 的跟读状态机也走它 */
  units: ShadowUnit[]
  /**
   * cues 是否经过 LLM 标点还原。
   *
   * 只有自动字幕(ASR)才可能为 true——人工字幕本来就带标点，走原路径。
   * 为 false 时说明要么是人工字幕，要么是没配 LLM / 补标点失败后
   * 回退到了「停顿 + 词数」断句。界面上如实标出来，别让人以为断句质量一样。
   */
  punctuated: boolean
  /**
   * 这次**为什么**没补上标点。null = 补上了，或是人工字幕（本来就不需要）。
   *
   * 补标点失败不让抓字幕失败，所以它不走 CaptionsResponse 的 error——
   * 但也绝不能一声不吭。只给一个「未补标点」徽章的话，用户没法区分
   * "没配 key" / "key 被拒" / "模型输出不可信"，而这三件事的处理方式完全不同。
   */
  punctuationError: AppError | null
}

/** IPC 返回的判别联合：错误也是正常返回值，不走异常 */
export type CaptionsResponse =
  | { ok: true; result: Transcript; cached: boolean }
  | { ok: false; error: AppError }

/** 结构化错误码，便于 UI 给出准确提示（TDD §7.1） */
export type AppErrorCode =
  | 'NO_CAPTIONS'
  | 'VIDEO_RESTRICTED'
  /**
   * 视频不存在 / 已被删除。从 `VIDEO_RESTRICTED` 里分出来（**只加不改**）：
   * 那个是"要登录才能看"，这个是"根本没有"——界面上是两句不同的话（设计稿 Errors）。
   */
  | 'VIDEO_UNAVAILABLE'
  | 'NETWORK'
  | 'YTDLP_OUTDATED'
  | 'BAD_URL'
  /**
   * YouTube 按**网络 IP** 限流（v2-M0 §2.3，BACKLOG #11）。
   *
   * 和 `LLM_RATE_LIMIT` 刻意分成两个码：一个是 YouTube 限我们的网，
   * 一个是 LLM 供应商限我们的账号——用户要做的事完全不同
   * （换网络 vs 等额度 / 查余额）。挤在一个码里，提示就只能说得含糊。
   */
  | 'YT_RATE_LIMITED'
  // ↓ M6 查词
  /** 没配 LLM：没填 key，或供应商信息不全 */
  | 'NO_LLM_KEY'
  /** key 不对 / 没权限 */
  | 'LLM_AUTH'
  /** 限流，等会儿再试。**可恢复**——补标点会退避重试（v2-M0 §2.4） */
  | 'LLM_RATE_LIMIT'
  /**
   * 余额 / 额度用完了。
   *
   * 和 `LLM_RATE_LIMIT` 分开，是因为两者在 HTTP 上长得一模一样（都是 429），
   * 而处理方式完全相反：限流**等一下就好**，额度用完**等多久都一样**，
   * 必须立刻放弃并让用户去供应商后台充值。
   * 混成一个码的话，要么白等几十秒，要么把可恢复的限流当成死局。
   */
  | 'LLM_QUOTA'
  /** 连不上供应商（base URL 写错、断网、超时） */
  | 'LLM_NETWORK'
  /** 连上了、也回话了，但重试一次之后仍然拼不出结构化结果 */
  | 'LLM_BAD_OUTPUT'
  /**
   * 流式讲解**有内容、但没写完**：撞上 max_tokens，或被内容过滤 / 拒答中途掐断
   * （v2.1-M4-3）。**只加不改**。
   *
   * 和 `LLM_BAD_OUTPUT` 分开：那个是"一个字都没有"，这个是"有半篇"——
   * 界面上半篇留着、不入库，用例靠 `data-code` 分得清是哪一种。
   * ⚠️ 不可重试（`isRetryableStreamError` 不认它），而且它只会在**首片之后**出现，
   * 本来也轮不到短重试。
   */
  | 'LLM_TRUNCATED'
  /**
   * 推理型模型想了太久、**一个字都还没写**就到了首片死线（v2.1-M4-7，**只加不改**）。
   *
   * 只在"推理分支"出现：OpenAI 兼容 provider 发的是 `max_completion_tokens`（供应商要求过换字段）时，
   * 首片之前的卡住判定放宽到 `REASONING_FIRST_CHUNK_STALL_MS`（90 秒），到点了抛这个。
   * 和 `LLM_NETWORK`（卡住）分开：那个是可重试的抖动，这个**不自动重试**（Xixi 2026-11-27 定）——
   * 再等一个 90 秒、模型再推理一遍要不要，由用户点「重新生成」决定。
   */
  | 'LLM_THINKING_TIMEOUT'
  // ↓ 钥匙串（存着的 API key 要从 macOS 钥匙串取钥匙才解得开）。**只加不改**
  /**
   * 要用存着的 key，但这一版应用还没访问过钥匙串、用户也还没看过说明。
   * **不是故障**：主进程此时一下都没碰钥匙串，等界面说明完、用户点了继续再来。
   * 做成错误码而不是让界面自己先查一遍，是因为只有主进程知道这次会不会真的用到 key
   * （命中讲解缓存、用的是环境变量里的 key 时根本不需要说明）。
   */
  | 'KEYCHAIN_CONSENT'
  /**
   * 钥匙串没放行（用户在系统对话框里点了拒绝），或者密文解不开（换了机器、条目没了）。
   * 和 `NO_LLM_KEY` 分开：那个要去设置里填，这个多半只要再试一次并点「始终允许」。
   */
  | 'KEYCHAIN_DENIED'
  // ↓ v2-M4 跟读录音（§6）。**只加不改**，老的码一个字没动
  /**
   * 录音已达到空间上限，这一句没存（§6.7）。
   *
   * 和 `RECORD_IO` 分开：这个要用户去清理，那个是这台机器根本写不进去
   * （磁盘满、目录没权限）——提示语和下一步完全不同。
   */
  | 'RECORD_FULL'
  /** 写文件 / 读文件失败 */
  | 'RECORD_IO'
  /** 渲染进程传来的录音入参不可信（视频 id、句号、字节） */
  | 'RECORD_BAD_INPUT'
  // ↓ v2.1-M1 yt-dlp 首次下载（§4.4）。**只加不改**
  /**
   * 下载 yt-dlp 时连不上网。
   *
   * ⚠️ **刻意不复用 `NETWORK`**（TDD §4.4 原来写的是复用，2026-10-28 改掉了）。
   * `NETWORK` 已经被抓字幕那条路占着了（"抓取字幕超时，检查网络后重试"，
   * 见 captions-source.ts）。复用的话界面分不出这两件事——
   * 一次普通的抓取超时会被说成"没能准备好字幕工具 yt-dlp"，
   * 而用户明明已经有 yt-dlp 了。
   */
  | 'YTDLP_NETWORK'
  /**
   * 下载 yt-dlp 失败：HTTP 错、断流重试后仍失败、下完跑不起来。
   *
   * 和 `NETWORK`、`YTDLP_CHECKSUM` 分成三个码，理由和
   * `YT_RATE_LIMITED` / `LLM_RATE_LIMIT` 分开一样：**用户要做的事不同**。
   * 没网是等；校验不过是重试或换网络；而这个多半是上游改了资产名，得有人改代码——
   * 所以它的提示里要带上试过的 URL。
   */
  | 'YTDLP_DOWNLOAD'
  /** 下载的 yt-dlp sha256 对不上，已丢弃。**不自动重试**（§4.2） */
  | 'YTDLP_CHECKSUM'
  | 'UNKNOWN'

export interface AppError {
  code: AppErrorCode
  message: string
}

// ---------------------------------------------------------------------------
// v2.1-M1 yt-dlp 首次下载（§4）
// ---------------------------------------------------------------------------

/**
 * yt-dlp 现在在不在。
 *
 * ⚠️ `missing` 是**正常的首次状态**，不是故障——界面上要说"未下载"而不是"未找到"
 * （后者读起来像装坏了）。
 */
export interface YtDlpStatus {
  state: 'ready' | 'missing' | 'downloading'
  /** `ready` 时是二进制的绝对路径，其余是 null */
  path: string | null
  /** `ready` 且已经问过 `--version` 时才有 */
  version?: string | null
}

export interface YtDlpProgress {
  receivedBytes: number
  /**
   * 服务器没给 Content-Length 时是 **null**。
   * 这时界面**不要显示百分比**——编出来的百分比会卡住不动，看起来像死了（§4.4）。
   */
  totalBytes: number | null
}

/**
 * `ytdlp:progress` 推送的载荷。
 *
 * ⚠️ **`null` 表示"没有在下载了"**（成功或失败都一样）。
 * 第一版这条通道只能说"下了多少字节"、说不了"结束了"，于是界面上那条
 * 「下载中…」永远挂着——2026-10-28 打包用例 ④ 当场抓出来的（§4.4）。
 */
export type YtDlpProgressPush = YtDlpProgress | null

export type YtDlpEnsureResponse =
  | { ok: true; status: YtDlpStatus }
  | { ok: false; error: AppError }

/** SM-2 复习状态 */
export interface ReviewState {
  easiness: number
  intervalDays: number
  repetitions: number
  lapses: number
  dueAt: number
  lastReviewedAt: number | null
}

// ---------------------------------------------------------------------------
// M6 查词（BYOK）
// ---------------------------------------------------------------------------

/**
 * LLM 供应商模式（TDD ADR-5 BYOK）。
 * 刻意不写死成 Anthropic：openai-compatible 一种模式就覆盖了
 * OpenAI / 通义千问 / DeepSeek / Kimi 等一大票服务。
 */
export type LlmProviderKind = 'openai-compatible' | 'anthropic'

/** 供应商配置里**不含 key**——key 只存在于主进程，见 keystore.ts */
export interface LlmSettings {
  provider: LlmProviderKind
  /** OpenAI 兼容模式的接口地址，一般填到 /v1 为止；anthropic 模式忽略 */
  baseUrl: string
  model: string
}

/** 回给渲染进程的配置视图：只说"有没有 key"，永远不回传 key 本身 */
export interface LlmSettingsView extends LlmSettings {
  /** key 从哪儿来：本机加密存储 / 环境变量 / 还没配 */
  keySource: 'stored' | 'env' | 'none'
  /**
   * 下一次访问钥匙串之前，界面要不要先说明「系统会问一次登录密码」。
   *
   * true = 这一版应用还没成功访问过钥匙串（从没存过 key，或者刚更新过应用）。
   * ⚠️ 这个值是主进程**看磁盘上的记录**算的，算它本身不碰钥匙串——
   * 原来这里是 `secureStorage`（问 safeStorage 可不可用），而那一问在 macOS 上
   * 就会弹钥匙串的框：没配过 AI 的人一打开设置就被要密码。存不进去现在由保存那一下如实报错。
   */
  keychainNotice: boolean
}

export type LookupKind = 'word' | 'phrase' | 'sentence'

/**
 * 音标与发音。**只来自词典**，LLM 给的音标一律丢弃——
 * 释义错了一眼能看出来，音标错了会被直接读进嘴里。
 */
export interface Pronunciation {
  ipa: string | null
  /**
   * ⚠️ **没有任何地方会去播它**（v2.1-M7-5e 删了在线真人发音，ADR-8）。
   * 字段留着只因为生词本里存的卡片 JSON 是这个形状、`FreeDictionarySource` 仍会填它；
   * 本地词典和新收藏的卡片一律是 null。
   */
  audioUrl: string | null
  /** 词典来源（域名）；null 表示这次没查到，界面上要如实显示"无" */
  source: string | null
}

/** 一条释义 + 它自己的例句 */
export interface Sense {
  zh: string
  example: string
  exampleZh: string
}

/** 常见表达 + 使用场合（日常口语/工作/法律/医学…） */
export interface Expression {
  text: string
  register: string
  zh: string
}

/** 整句里值得单独学的一处：一个搭配、一个句式、一个语法点 */
export interface SentencePoint {
  /** 句中的原文片段 */
  text: string
  /** 这是哪一类：表达 / 搭配 / 语法 / 句式 / 词汇 */
  kind: string
  /** 中文说明：它什么意思、为什么值得学 */
  zh: string
}

/**
 * 句子卡片的内容。
 *
 * 句子和单词要的东西不一样：单词要"有哪几个义项"，
 * 句子要"这句在讲什么 + 里面有什么可以学"。所以单独一块，不去挤 senses。
 */
export interface SentenceInsight {
  /** 一句自然的中文翻译（不是逐词直译） */
  translation: string
  /** 整句意思解析：这句在讲什么、语气如何、言外之意 */
  analysis: string
  /** 句中值得学的 2~3 个表达/搭配/语法点 */
  points: SentencePoint[]
}

/** 本地词典的一条词条（`dict.db` 的 `entries` 表，三列） */
export interface DictEntryView {
  word: string
  phonetic: string
  translation: string
}

/**
 * 一次本地词典查询的结果（v2.1-M2-3）。
 *
 * ⚠️ **它不是 `LookupCard` 的一部分，也不进生词本**（2026-11-03 Xixi 定的 A 方案）。
 * 理由：词典内容是**可重新推导的**——`dict.db` 随包带、一次查询 0.003 ms、不联网。
 * 把它复制进用户数据等于给自己造一个要迁移的副本，而且换词典版本后那份副本就陈旧了。
 * AI 讲解正相反：花钱生成、不可重现，所以收藏时必须拷进 `vocab_items`（v2.1 TDD §6.5）。
 */
export interface DictLookupResult {
  term: string
  /** 命中在哪一步；`null` = 词典里没有。**这不是错误**，是正常的下一步（§5.3a） */
  step: 'exact' | 'case' | 'lemma' | 'abbrev' | null
  entries: DictEntryView[]
  /** 缩写展开式，gonna → going to；没展开就是 null */
  expandedTo: string | null
  /**
   * 展开式的一句中文说明（"将要、打算做某事"）。**手写的**。
   *
   * ⚠️ 为什么不靠逐词释义：`gonna = going to` 之后去查 `going`（去、离去）
   * 和 `to`（到、向）——两个都不是 gonna 的意思，拼起来反而误导。
   * 口语缩写的意思是**整体**的。所以卡片上显示的是这一句，不是逐词释义。
   */
  expandedNote: string | null
  /**
   * 「它也可能是某个词的变形」（v2.1-M2-4）。
   *
   * ⚠️ 只在原样 / 大小写命中之后才有值。`saw` 本身是词条（锯子），
   * 第一步就命中并返回了，于是"它是 see 的过去式"整个丢掉——
   * 实测这类高频词形有 **6,421 个**（§5.3e）。
   * 卡片把它放在主释义**下面**、样式更弱，不喧宾夺主。
   */
  also: DictAlsoView[]
}

export interface DictAlsoView {
  /** 原型 */
  word: string
  /**
   * 变形类型的**中文名**，主进程已经翻译好（"过去式" / "复数" …）。
   * ⚠️ 未知的键落到"变形"，**绝不把 ECDICT 的原始字母打到界面上**。
   */
  kindLabel: string
  phonetic: string
  /** 原型自己的释义 —— 这才是这一块的价值（词典只说关系，不说原型什么意思） */
  translation: string
}

export type DictLookupResponse =
  | { ok: true; result: DictLookupResult }
  | { ok: false; error: AppError }

/**
 * 词典本身的状态（给自检栏和设置页）。
 *
 * ⚠️ `triedPaths` 是故意带上的：词典不在时，界面要能说出**去哪儿找过了**，
 * 否则"词典不在"这条提示没法操作（#53 的教训：空洞本身不会报警）。
 */
export type DictStatus =
  | {
      present: true
      path: string
      entries: number
      lemmaRows: number
      tier: string
      sourceCommit: string
    }
  | { present: false; triedPaths: string[] }

/**
 * 收藏时**拷进生词本**的那一篇 AI 讲解（v2.1-M3-5，TDD §6.8）。
 *
 * ## 为什么是拷贝，不是指向 `ai_explains` 的引用
 *
 * 引用的话，设置页那颗「清除全部 AI 解词记录」会把生词本一起掏空——
 * 而用户只会看到自己收藏了几个月的词突然全变成空白卡片，不报错。
 * 词典内容正相反：可重新推导，所以**不**拷（见 DictLookupResult 的注释）。
 *
 * ## ⚠️ 它是快照，**不随 `promptVersion` 失效**
 *
 * 缓存那一边版本不一致按未命中处理（`getExplain`），这一边**永远不比版本**：
 * 用户收藏的是"他当时读到的那一篇"。M4 换了骨架之后拿新版去判旧快照失效，
 * 表现是生词本里几百条讲解集体消失——而那些内容是花钱生成、不可重现的。
 * `promptVersion` 存着只为日后排查（"这些是 M3 占位 prompt 生成的"）。
 */
export interface SavedExplain {
  /** 讲解全文，含 `**粗体**` 标记，和 `ai_explains.text` 一字不差 */
  text: string
  /** 当初生成它的那个模型。界面上必须和「AI 生成」标在一起 */
  model: string
  /** 生成它的提示词骨架版本。⚠️ 只为排查，**不参与任何有效性判断** */
  promptVersion: number
  createdAt: number
}

export interface LookupCard {
  term: string
  kind: LookupKind
  /** 选中时所在的那句原文，收藏后回看用 */
  context: string | null
  videoId: string | null
  pronunciation: Pronunciation
  /** word / phrase 用；sentence 为空 */
  senses: Sense[]
  /** word / phrase 用；sentence 为空 */
  expressions: Expression[]
  /**
   * sentence 专用；word / phrase 为 null。
   * 旧版本存下来的句子卡片没有这个字段，界面要按 null 容错。
   */
  sentence: SentenceInsight | null
  /**
   * 哪个模型生成的。界面上这部分必须标"AI 生成"。
   *
   * ⚠️ **`null` = 这张卡还没有 AI 讲解**（v2.1-M2-3 改成可空）。
   * v2.1 把查词倒置成"词典优先、AI 按需"之后，"没有 AI"是一种**正常状态**，
   * 不是缺失：用户看到词典释义就收藏了，讲解可以之后再补（PRD §9.3
   * "没有 AI 讲解的词也能收藏，复习时显示词典内容"）。
   *
   * 它只需要**一个方向**的容错：v2 存下来的老卡片 `ai` 都有值，走原来那条分支。
   * 词典内容**不存在卡片里**，所以不存在"老卡片缺 dict 字段"那种反向地雷
   * （见 DictLookupResult 的注释）。
   *
   * ⚠️⚠️ 这个字段还是 `lookup-service.ts` 里**缓存命中的判据**：
   * 命中生词本就不调模型那条捷径，必须要求 `ai !== null`。
   * 少了这个条件，用户先收藏一个纯词典结果、再点「AI 解词」时会拿回那张空卡、
   * **模型一次都不调**，表现是"收藏过的词永远解不出来"而且不报错。
   */
  ai: { provider: LlmProviderKind; model: string } | null
  /**
   * 收藏时拷进来的那一篇 AI 讲解（v2.1-M3-5）。`null` = 这张卡只有词典部分。
   *
   * ⚠️ **只有正常跑完（`done`）的讲解才许进这里。** 取消 / 报错留下的半篇
   * 一个字都不许存：半截讲解进了生词本，复习时**看不出它是断的**
   * （和"半截讲解不入缓存"同一条规矩，§6.5）。
   *
   * ⚠️ **老卡片里没有这个字段**，`JSON.parse` 出来是 `undefined` 而不是 `null`。
   * 所以判据一律写真假值（`card.explain &&`），**不许写 `=== null`**——
   * 写了的表现是老卡片走进"有讲解"那条分支、渲染一个 undefined.text 当场崩。
   */
  explain: SavedExplain | null
  createdAt: number
}

/*
  ✅ `LookupResponse` / `LookupInput` 已摘除（v2.1-M4-1）。

  那是 `lookup:query` 那条 JSON 老路的出入参，M3-3 起没有调用方。
  现在查词的两条路各有自己的类型：`DictLookupResponse`（词典）、
  `AiExplainInput` / `AiExplainStartResponse`（流式讲解）。

  ⚠️ `LookupCard` 本身**留着**：生词本里的存量卡片就是这个形状
  （含 `senses` / `expressions` / `sentence`），`vocab:save` 还在用它。
*/

/** 收藏进生词本的一条 */
export interface VocabEntry {
  id: number
  term: string
  kind: LookupKind
  card: LookupCard
  /**
   * 搜索用的那一团文本（v2.1-M3-5）：词条 + 原句 + **词典中文释义** + 讲解全文。
   * 拼法见 `shared/vocab-search.ts` 的 `buildSearchText`。
   *
   * ⚠️ `null` 不是"没内容"，是**这一行还没回填过**（老库刚补上这一列时所有行
   * 都是 null，启动时补一次，见 `backfillSearchText`）。搜索必须对 null
   * **退回老的拼 haystack 逻辑**（`matchesQuery`）：万一哪次回填没跑到，
   * 代价只是搜不到中文释义，而不是整个生词本搜不出任何东西。
   */
  searchText: string | null
  createdAt: number
}

// ---------------------------------------------------------------------------
// v2.1-M3 流式 AI 解词（TDD §6.3）
// ---------------------------------------------------------------------------

/** 发起一次流式解词要传的东西。和 LookupInput 刻意分开：那条是 JSON 老路（M4-1 摘） */
export interface AiExplainInput {
  term: string
  kind: LookupKind
  /** 选中时所在的整句。既用来消歧，也会随讲解入库（M4 的「在这个视频里」要用） */
  context?: string | null
  videoId?: string | null
  /** 视频标题要**单独传一份**：视频可能已经被删掉了，只存 id 的话标题就没了 */
  videoTitle?: string | null
  /**
   * 原句前后各两句（v2.1-M4-5，§7.5）。**只加不改**：老的调用方不传 = 没有。
   * 渲染进程用 `@shared/explain-context` 的 `neighborsOf` 取，主进程用 `sanitizeNeighbors` 再清一遍。
   * ⚠️ 不入库、不进缓存键——只影响这一次生成。
   */
  neighbors?: { before: string[]; after: string[] } | null
  /** 「重新解词」：绕开缓存重新生成，并覆盖原行 */
  refresh?: boolean
}

/** 命中缓存时，那一篇是什么时候、在哪个视频里生成的（给"这段讲解来自视频《XXX》"） */
export interface AiExplainOrigin {
  videoId: string | null
  videoTitle: string | null
  /** 生成时的那句原句 */
  context: string | null
  model: string
  createdAt: number
}

/**
 * `lookup:ai:start` 的回话。
 *
 * ⚠️ `source` 在**第一片之前**就定了：界面要据此决定显示"正在生成…"
 * 还是"这段讲解来自视频《XXX》"（§6.1 的状态）。
 *
 * ⚠️ `folded` 是**按这次查的词形现算的**，不是缓存里存的。
 * 「你查的是 goes（go 的第三人称单数）」那一行的数据就是它——
 * 存进缓存的话，从 goes 进来命中 went 那次生成的行时，会显示成"过去式"。
 */
export type AiExplainStartResponse =
  | {
      ok: true
      requestId: string
      source: 'cache' | 'model'
      /** 缓存主键的前一半（后一半是 kind），折叠之后的归一化键 */
      key: string
      kind: LookupKind
      /** 发给模型的那个词：折叠了就是原型 */
      term: string
      /**
       * 这一篇出自哪个模型。命中缓存时是**当初生成它的那个**，不是现在配的那个。
       *
       * ⚠️ 界面必须把它和「AI 生成」标在一起（产品硬要求）。拿现在配的那个顶替
       * 的表现是：换了模型之后，所有旧讲解都显示成新模型生成的——不报错，
       * 而且正是"这篇讲解靠不靠谱"最需要的那条信息。
       */
      model: string
      /**
       * 这一篇是哪个提示词骨架版本生成的（v2.1-M3-5）。
       *
       * 界面只做一件事：收藏时把它原样写进快照（`SavedExplain.promptVersion`）。
       * ⚠️ 版本号的**唯一来源**是主进程的 `PROMPT_VERSION`——渲染进程自己写一个
       * 常量的话，M4 加一那天会漏掉这一侧，而快照里存的版本号就开始撒谎，
       * 不报错、只在日后排查时把人带偏。
       */
      promptVersion: number
      folded: AiExplainFolding | null
      origin: AiExplainOrigin | null
    }
  | { ok: false; error: AppError }

/** 词形折叠的结果：界面靠它渲染「你查的是 went（go 的过去式）」那一行 */
export interface AiExplainFolding {
  /** 用户查的那个词形（归一化后） */
  from: string
  /** 原型 */
  to: string
  /** ECDICT 的原始变形键（`p` / `3` / `dp` …）。**给用例和排查用，界面不许印它** */
  kind: string
  /**
   * `kind` 的中文名（「过去式」「第三人称单数」…），**在主进程这一侧就翻译好**。
   *
   * ⚠️ 不让渲染进程自己查表（v2.1-M3-4 定）：原始键一旦到了界面层，
   * 漏印出来的表现就是用户看到"你查的是 went（go 的 p）"——
   * 不报错，而且比不说更糟（同 dict-service 那条「绝不把原始字母打到界面上」）。
   * 未知键在 `kindLabel()` 里已经落到「变形」，所以它**永远是一句人话**。
   */
  kindLabel: string
}

/**
 * 主进程推给渲染进程的四种消息（一条通道、判别联合）。
 *
 * 四种里**恰好一种是终结事件**（done / cancelled / error），而且每个
 * requestId 只会收到一个——界面的状态机靠这条保证（见 explain-runner）。
 *
 * ⚠️ `chunk.text` 是**增量**，`done.text` 是**权威全文**。
 * 渲染进程边收边拼，收到 done 时用全文覆盖自己拼的那份：
 * 只靠累加的话，漏发一片的表现是"讲解少一段"，不报错、没人看得出来。
 *
 * ⚠️ `cancelled` 和 `error` 必须分开：取消不是失败（§6.2）。混成一个的表现是
 * 用户点一下取消，界面给他报"连不上供应商"。
 */
export type AiExplainPush =
  | { type: 'chunk'; requestId: string; text: string }
  /**
   * 供应商是推理型模型、正在先"想"（v2.1-M4-7，**只加不改**）。一次解词最多推一次（短重试时可能再推，界面按幂等处理）。
   * 界面据此把首片之前的等待提示换成中性的「模型还在思考（已 X 秒）」，而不是橙色的「还在等供应商回应」。
   */
  | { type: 'thinking'; requestId: string }
  | { type: 'done'; requestId: string; text: string }
  | { type: 'cancelled'; requestId: string }
  | { type: 'error'; requestId: string; error: AppError }

// ---------------------------------------------------------------------------
// M7 生词本 + 复习
// ---------------------------------------------------------------------------

/**
 * 界面上的三档评分（TDD §7.5）。
 * 映射到 SM-2 的 0~5 在 shared/review.ts —— 两个进程必须用同一份映射。
 */
export type ReviewGrade = 'forgot' | 'vague' | 'known'

/** 复习节奏。auto = 原样按记忆曲线走 */
export type ReviewPace = 'intensive' | 'auto' | 'relaxed'

export interface ReviewConfig {
  pace: ReviewPace
  /** 一天最多推多少条。0 表示不限 */
  dailyLimit: number
}

/** 生词本里的一条 + 它的复习状态。两个页面用的是同一个结构 */
export interface VocabItem {
  entry: VocabEntry
  state: ReviewState
}

export interface ReviewSummary {
  /** 今天（含逾期）该复习多少条 */
  due: number
  /** 生词本总条数 */
  total: number
  /** 还没复习过一次的 */
  fresh: number
}

export type ReviewGradeResponse =
  | { ok: true; state: ReviewState }
  | { ok: false; error: AppError }

/** 设置页保存时传的东西。apiKey 是单向的：只进不出 */
export interface LlmSettingsInput extends LlmSettings {
  /** undefined = 不改动已存的 key；'' = 清除；其余 = 覆盖 */
  apiKey?: string
}

export type SettingsResponse =
  | { ok: true; settings: LlmSettingsView }
  | { ok: false; error: AppError }

export type ProbeResponse = { ok: true; model: string } | { ok: false; error: AppError }

export type VocabResponse = { ok: true; entry: VocabEntry } | { ok: false; error: AppError }

// ---------------------------------------------------------------------------
// v2.1-M5 生词本 1,000 条清理（TDD §8.2）
// ---------------------------------------------------------------------------

/**
 * 四个选项。`later`（稍后再说）**一行不删**，只记下当时的条数。
 * 阈值和判断在 `shared/vocab-cleanup.ts`。
 */
export type VocabCleanupMode = 'keep-recent' | 'mastered' | 'all' | 'later'

/** `vocab:count` 的回话 */
export interface VocabCountView {
  total: number
  /** 下一次查词弹窗要不要提示（`shouldPromptCleanup`） */
  shouldPrompt: boolean
  /**
   * 三种清理**各自会删几条**，按库里现在的数据实算。
   * 二次确认框写「将删除 N 条」用的就是它（§8.2：N 按实际算，不写死）。
   */
  wouldRemove: { keepRecent: number; mastered: number; all: number }
}

/**
 * `vocab:cleanup` 的回话。`removed` 是真删掉的条数，`total` 是删完剩下的条数。
 * ⚠️ 不认识的 mode 走 `ok: false`，**一行都不删**。
 */
export type VocabCleanupResponse =
  | { ok: true; removed: number; total: number }
  | { ok: false; error: AppError }
