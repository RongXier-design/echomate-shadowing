import { create } from 'zustand'
import {
  initialShadowIndex,
  nextUnitIndex,
  reachedUnitEnd,
} from '@shared/shadow'
import {
  continueTarget,
  DEFAULT_PLAY_OPTIONS,
  isPlayRate,
  jumpSettled,
  sanitizePlayOptions,
  unitEndAction,
} from '@shared/play-options'
import { MIC_LOST_MESSAGE, type MicFailureKind } from '@shared/mic'
import { DEFAULT_RECORD_CONFIG, isRecordFull, sanitizeRecordConfig } from '@shared/record-config'
import { DEFAULT_SHADOW_CONFIG, shadowSignature } from '@shared/shadow-config'
import {
  IDLE_AUTO_SHADOW,
  isAutoRecording,
  isListening,
  stepAutoShadow,
  type AutoShadowEvent,
  type AutoShadowState,
} from '@shared/shadow-vad'
import { DEFAULT_VAD_CONFIG, sanitizeVadConfig } from '@shared/vad-config'
import type { PlayOptions, RecordConfig, ShadowUnit, ShadowVadConfig } from '@shared/types'
import { parseStartMs, parseVideoId } from '@shared/youtube'
import { useMaskStore } from './mask'
import { useRecordingStore } from './recording'
import { hasValidRecording } from '@shared/recording'
import { createAdapter } from '../player/createAdapter'
import type { PlayerAdapter, PlayerStatus } from '../player/types'
import { classifyMicError, MicUnavailable, startMicRecording, type MicRecording } from '../recorder/mic'
import { createVadEngine, type VadEngine } from '../vad/engine'

/** 轮询播放位置的间隔。TDD §7.3 的跟读状态机也按这个节奏判断单元边界。 */
export const TICK_MS = 200

/**
 * 我们自己发出暂停指令之后、播放器**还没回报"停了"**的这段时间里，
 * 到的"开始播放"不算用户点的。最多等这么久。
 *
 * 真实的 YouTube 播放器状态是异步回报的：句末那一下 `pauseVideo()` 发出去的时候，
 * 路上可能还有一个迟到的 PLAYING（比如刚从缓冲里出来）。把它当成"用户点了播放"
 * 会直接跳到下一句——用户一个键都没按，句子自己走了。
 *
 * 判据是"暂停确认了没有"而不是单纯数时间：播放器一回报 PAUSED，之后的 PLAYING
 * 就只可能是用户点的——句子一停就马上点原生播放键的人不该被这段宽限吞掉。
 * 时间只是兜底（万一那个 PAUSED 一直不来）。
 */
const SELF_PAUSE_GRACE_MS = 500

/**
 * 播放器 + 逐句跟读（v2.2 重写）。
 *
 * ## 没有「跟读模式」这个开关了
 *
 * v2.1 之前加载完视频是普通播放，逐句暂停要先打开一个每次启动都关着的开关，
 * 旁边还并排着一个「自动跟读」（听到你读完自动翻页）。评估下来这是进入核心循环
 * 之前最大的一道坎（C1）：一个叫影子跟读的应用，加载完就该是跟读。
 *
 * 现在**有字幕 = 逐句暂停**：`units` 非空时每句播到句末都停下等用户，
 * 「继续」/ 空格才往下走。字幕还没好时是普通播放（「先看一遍」）。
 * （句末停不停、之后接哪一句，可以用跟读控制状态行右边的「播放选项」改：
 * 两个开关的四种组合见 shared/play-options.ts，这里只照它说的做。）
 *
 * ## 手动录音由用户控制
 *
 * 轮到用户时按回车开始录，再按回车结束，**不会自动停**。
 * 没有"录音开关"：任何时候都可以录，第一次按下时才请求麦克风权限。
 * 开麦本身在 src/recorder/mic.ts，片段落盘在 store/recording.ts，
 * 这里只管"现在在不在录、录的是哪一句"。
 *
 * ## 自动跟读（v2.3 加回来，可选、默认关）
 *
 * 开着时，停在句末就开麦听：一开口自动开始录（界面和手动录音的「正在录」一模一样），
 * 读完静下来、倒计时到了就自动保存并播下一句；等太久没开口就退回手动，这一句不再等。
 * 用户任何时候自己动手（回车录音 / 结束录音、回听）都优先，这一句随即交给用户。
 *
 * v2.2 删掉它的理由是"录没录、何时结束由模型说了算，用户看不出来"（评估报告 D1 / D2）。
 * 加回来时这一条由界面解决：开口那一刻起就显示「正在录 0:03」和音量条，存下之后显示「已录下」。
 *
 * 分三层，各自不认识对方：
 *   · shared/shadow-vad.ts  纯状态机——什么时候该开麦、该续播。不认识麦克风
 *   · src/vad/engine.ts     麦克风与模型——有没有人在说话。不认识跟读单元
 *   · 这里                  把两者接起来，并把"开口了"翻译成录音状态（rec）
 *
 * ## 播放和进度用的是 YouTube 自己的控件
 *
 * 应用不再画播放键和进度条，视频上的原生控件照常可用（拖进度、调音量、倍速）。
 * 于是播放器会被**绕过我们**地操作，跟读要接得上——三种情况，都从"看到了什么"推出来，
 * 不靠播放器告诉我们"是用户点的"（它不说）：
 *
 *   · **位置跳了**（拖进度 / 点进度条）：轮询里发现位置不是连续播过来的 →
 *     当前句切到落点所在的那一句，从落点继续播，到句末照常停。
 *   · **停在句末等用户时开始播了**（点了原生的播放键）：等同「继续」，播下一句。
 *     不这么接的话它会从句末一路不停地播下去。
 *   · **播放中停了**（点了原生的暂停）：就是普通暂停。再播从原位置接着来，到句末照常停。
 *
 * 判断"是不是我们自己发的指令"靠顺序：凡是我们要播，**先改状态再发指令**
 * （`pausedForShadow` 先变成 false），所以"还停在句末却开始播了"只可能来自外面。
 */

/**
 * 自动跟读的引擎此刻怎么样。
 *   · off         没建（自动跟读关着，或者还没打开过视频）
 *   · starting    正在加载模型 / 要麦克风权限
 *   · ready       建好了，停在句末时会开麦
 *   · unavailable 建不起来或者跑着跑着坏了：退回手动，`autoError` 说原因。关掉再打开 = 重试
 */
export type VadStatus = 'off' | 'starting' | 'ready' | 'unavailable'

/** 录音现在处于什么状态。"录完了"不在这里——它由"这一句有没有录音"推出来 */
export type RecPhase =
  /** 没在录 */
  | 'idle'
  /** 按下了开始，正在等麦克风（第一次会弹系统授权） */
  | 'starting'
  /** 麦克风开着，正在录 */
  | 'recording'

/**
 * 一次录音最长多久。**这不是"自动判停"**——正常跟读一句只有几秒，永远碰不到它。
 * 它只防一件事：按了开始之后人走开了，麦克风开着录上几个小时，
 * 内存和磁盘被悄悄吃掉。到点会照常保存并说明原因。
 */
export const MAX_RECORDING_MS = 10 * 60_000

/**
 * 视频找到了、能播了吗（加载中那一屏的「找到视频」和视频下面那句话都问它）。
 *
 * 不能只看 `status`：真实播放器**缓冲**时报的也是 `loading`，
 * 用户拖一下原生进度条，「找到视频」的勾就会闪掉一下。
 * 所以 `loading` 时再看一眼"是不是已经播过 / 已经知道总长"——那就只是在缓冲。
 */
export function playerFound(s: { status: PlayerStatus; currentMs: number; durationMs: number }): boolean {
  if (s.status === 'idle' || s.status === 'error') return false
  return s.status !== 'loading' || s.currentMs > 0 || s.durationMs > 0
}
/** 一个视频里"读到哪儿了"。只在内存里，不落库 */
export interface ResumePoint {
  index: number
  ms: number
  paused: boolean
}

interface PlayerState {
  videoId: string | null
  status: PlayerStatus
  currentMs: number
  durationMs: number
  error: string | null
  /**
   * 这个错误是"YouTube 要求先登录"（多半是要确认不是机器人）：错误旁边给「登录 YouTube」按钮。
   * 只跟着 `error` 走：清掉错误时一起清掉。
   */
  signInNeeded: boolean

  /**
   * 跟读单元的边界。由字幕 store 抓到字幕后推进来——
   * 边界暂停要在 200ms 轮询里判断，播放器必须自己拿得到，
   * 不能每次 tick 去问另一个 store。
   */
  units: ShadowUnit[]
  /** 当前正在跟读哪一句；-1 表示没有（没字幕、或已读到末尾） */
  shadowIndex: number
  /** 是否停在单元边界上等用户跟读（区别于播放器自己的暂停） */
  pausedForShadow: boolean
  /**
   * 用户**主动选中**的那一句（句尾的重播按钮、「重复本句」、上一句 / 下一句、
   * 生词本「回到原句」）。
   *
   * 它只做一件事：让那一句**照常停**，哪怕按规则本该跳过
   * （换人开头的两字附和、非语音）。用户点了它就是想练它——
   * 自动推进和主动选择是两回事。自动推进到下一句时清掉。
   */
  stickyUnit: number | null
  /**
   * 当前句是不是**视频自己播过去**换来的（不停的句子直接播到了下一句）。
   * 用户按键、点击、拖进度换的句都是 false。字幕跟随滚动只在它为真时才平滑，
   * 用户自己跳句时直接到位（见 TranscriptPanel）。
   */
  autoAdvanced: boolean

  /**
   * 录音空间上限（设置页的四个档位，§6.7）。0 = 不限。
   * 录音的**数据**（哪几句有录音、占用多少、片段）在 store/recording.ts。
   */
  record: RecordConfig
  /**
   * 正在回听什么（§6.3）。null = 没在回听。**回听只针对当前句。**
   *
   * `stage` 只对「原声接我的」有意义：先播视频里的原声，到句末再接上录音。
   * 把它放进 state 而不是藏在闭包里，是因为 200ms 轮询那边要看它
   * （"原声播到句末了吗"只有 ticker 知道）。
   */
  review: {
    kind: 'mine' | 'compare'
    unit: number
    stage: 'original' | 'mine'
    /**
     * 从字幕里那一句句尾的小喇叭点出来的（v2.3，照 v2.1 的「全文里逐句回听」）。
     * 它**不绑在跟读状态上**：不改当前句、不跳视频、不动播放器，可以听任何一句。
     * 结束只有三条路：播完、再点一次喇叭（或点另一句的喇叭）、换视频 / 回首屏。
     */
    fromTranscript?: boolean
  } | null
  /** 轻提示：这条录音播不了 / 录音到了时长上限。换句时清掉 */
  notice: string | null

  /**
   * 录音的状态，以及录的是哪一句、从什么时候开始（界面据此显示「正在录 0:03」）。
   *
   * `auto` = 这一次是自动跟读录的（用户一开口就开始）。界面上和手动录音**完全一样**，
   * 区别只在背后：音频来自语音检测引擎、不是 src/recorder/mic.ts；结束由状态机或用户决定。
   */
  rec: { phase: RecPhase; unit: number; startedAt: number; auto?: boolean }
  /** 麦克风没拿到的原因（给用户看的整句话）。null = 没出过事。下一次开始录音或换句时清掉 */
  micError: MicFailureKind | null
  /**
   * 当前这份断句参数的指纹（`shadowSignature`）。
   *
   * 落录音时一起记下来（§6.4）：断句规则一变，句子编号就会错位，
   * 旧录音会对不上。它是"这条录音还算不算数"的快路判据。
   */
  segSig: string

  /**
   * 播放选项里**存下来的**那一份（单句循环、每句播完停下、上次选的速度）。
   * 句末做什么、「继续」去哪儿都问它（经 shared/play-options.ts 的两个纯函数）。
   */
  playOptions: PlayOptions
  /**
   * 播放器**此刻真正的**速度。平时等于 `playOptions.rate`；
   * 用户在原生齿轮里选了三档之外的值（比如 1.5×）时两者不同——
   * 那时分段选择一项都不选中，存着的那一档不动。
   */
  rate: number

  /** 自动跟读的开关和三个微调（存在库里）。默认关 */
  vad: ShadowVadConfig
  vadStatus: VadStatus
  /** 自动跟读开不了麦 / 起不来的原因。null = 没出过事。关掉再打开时清掉 */
  autoError: MicFailureKind | null
  /** 自动跟读的状态机（shared/shadow-vad.ts）。界面不直接显示它，测试和调试看 */
  auto: AutoShadowState

  /** 启动时把存好的跟读配置读回来（录音上限 + 断句指纹 + 播放选项 + 自动跟读）。**不碰麦克风** */
  loadShadowConfig(): Promise<void>
  /** 改播放选项里的一项并记住。速度会立刻设到播放器上 */
  setPlayOption(patch: Partial<PlayOptions>): Promise<void>
  /**
   * 重看上手引导时（`on = true`）换成默认的播放选项：句末停下、不循环、1×。
   * 引导的「先听一句」要等句末停下才往下走，用户关了「每句播完停下」的话会一直卡在第一步。
   * 只换内存里的这一份，**不落库**；`on = false` 换回用户自己的。
   */
  holdGuidePlayOptions(on: boolean): void
  /** 录音空间上限（设置页的四个档位，§6.7）。0 = 不限 */
  setRecordMaxBytes(maxBytes: number): Promise<void>
  /** 改自动跟读的开关 / 微调并记住。开关拨下去立刻生效（建引擎 / 拆引擎） */
  setVadConfig(patch: Partial<ShadowVadConfig>): Promise<void>

  // ── 回听（§6.1 / §6.3）──
  /**
   * 把那个 `<audio>` 元素交给 store 管（组件挂载时调一次）。
   *
   * 和 `adapter` 一样是**命令式媒体句柄**，所以和它一样放在模块级变量里、
   * 不进 state：它不参与渲染，放进 state 只会让每次播放都触发重渲染。
   */
  attachReviewAudio(el: HTMLAudioElement | null): void
  /** 「听我的」：播当前句的录音 */
  recordListen(): Promise<void>
  /** 「原声接我的」：先播这句原声，紧接着播录音（§6.1 定的顺序） */
  recordCompare(): Promise<void>
  /** 「停」/ 播完了：退出回听，停在当前句 */
  recordStopReview(): void
  /**
   * 字幕里句尾的小喇叭：听第 index 句自己的录音（v2.3）。只是播放——不改当前句、不跳视频。
   * 正在播的就是这一句时再点一次是停。
   */
  recordListenUnit(index: number): Promise<void>

  // ── 手动录音 ──
  /**
   * 「开始录音」/「重录」。只在**轮到用户**（停在句末）时有效：
   * 播放原声期间不能录——录进去的会是视频的声音。
   */
  recordStart(): Promise<void>
  /** 「结束录音」：停麦并把这一句存下来 */
  recordStop(): void
  /** 回车：没在录就开始，在录就结束 */
  recordToggle(): void

  load(url: string, container: HTMLElement): Promise<void>
  play(): void
  pause(): void
  /** 普通的播放 / 暂停。字幕还没好时空格键走它（平时用视频上的原生控件） */
  toggle(): void

  setUnits(units: ShadowUnit[]): void
  /** 从第 index 句开头播放（句尾的重播按钮、「回到原句」都走它） */
  playUnit(index: number): void
  /**
   * 回到之前记下的位置，**不播**：读到第几句、停在哪儿、是不是正停在句末等用户。
   * 菜单栏重看引导之后回到原来的视频用（见 onboarding/store.ts 的 ResumePoint）。
   */
  resumeAt(point: ResumePoint): void
  /** 「继续」：播下一个单元；单句循环开着时是这一句再来一遍 */
  shadowContinue(): void
  /** 「重复本句」：回到当前单元起点重播 */
  shadowRepeat(): void
  /** 「上一句」/「下一句」。和「继续」不同：它们是跳，不算"这一句读完了" */
  shadowPrev(): void
  shadowNext(): void

  teardown(): void
}

let adapter: PlayerAdapter | null = null
let ticker: ReturnType<typeof setInterval> | null = null
/**
 * 上一跳读到的播放位置和时刻，-1 = "还没读过"（刚换视频）。
 *
 * 用来认出**位置被外面改了**（见上面"播放和进度用的是 YouTube 自己的控件"）。
 * 我们自己的跳转（换句、原声接我的）不靠改它来豁免，靠下面的 `selfSeek`。
 */
let lastTickMs = -1
let lastTickAt = 0
/** 我们上一次发出暂停指令的时刻，以及播放器回报"停了"没有（见 SELF_PAUSE_GRACE_MS） */
let selfPausedAt = 0
let selfPausePending = false
/**
 * 我们自己发出、**还没在轮询里看到落定**的那次跳转：要去哪儿、从哪儿出发、什么时候发的。
 *
 * 真实播放器的跳转是异步的：`seekTo()` 之后的一两跳里读到的可能还是旧位置，
 * 然后才"跳"到新位置——看起来和用户拖了进度一模一样。所以在它落定之前：
 *   · 读到的位置在**目标**附近 → 落定了，从此恢复正常的比对；
 *   · 还在**出发点**附近 → 播放器还没动，再等一跳；
 *   · 两边都不沾 → 这不是我们那次跳转，是用户紧跟着拖了进度。
 *
 * 以前的做法是"跳转之后跳过一跳不比"，于是那 200ms 里用户拖的进度会被整个漏掉。
 */
let selfSeek: { ms: number; from: number; at: number } | null = null
const SELF_SEEK_GRACE_MS = 3000
/**
 * 我们刚跳到了哪一句的句首、位置**还没回到那一句里面**。
 *
 * 重播同一句时（单句循环、「重复本句」），跳转落定之前读到的还是句末的旧位置。
 * 不等它落定就判句末，会在每一跳里再停一次 / 再跳一次——循环会变成原地反复 seek。
 * 所以在这次跳转落定之前不判这一句的句末。怎么算落定见 `jumpSettled`
 * （短句不能只认"位置回到句内"）；SELF_SEEK_GRACE_MS 只是兜底。
 */
let landing: { index: number; at: number } | null = null
/**
 * 存好的速度已经设到这个播放器上了没有。之前播放器报上来的速度变化不往库里记——
 * 那不是用户选的，是新建的播放器自己的初始值。
 */
let rateApplied = false
/** 存好的播放选项读回来过没有（只在第一次读回来时把速度设到播放器上，见 loadShadowConfig） */
let playOptionsLoaded = false
/**
 * 重看上手引导期间被换下来的、用户自己的播放选项（见 holdGuidePlayOptions）。null = 没在换
 */
let heldPlayOptions: PlayOptions | null = null
/**
 * 回听用的 `<audio>` 元素与它当前那个 `blob:` URL（v2-M4 §6.3）。
 *
 * 和 `adapter` 一样是命令式句柄，放模块级、不进 state。
 * `reviewUrl` 必须记着：blob URL 不撤销就会一直占着那份音频内存
 * （一条五秒的 WAV 160KB，练一小时几百条）。
 */
let reviewAudio: HTMLAudioElement | null = null
let reviewUrl: string | null = null
/** 正在进行的那次录音（麦克风句柄）。和 `adapter` 一样是命令式句柄，不进 state */
let mic: MicRecording | null = null
/** 认领哪一次 recordStart 的结果：等授权的那几秒里用户可能已经走开了，旧的那次不许再开麦 */
let micEpoch = 0
let recTimer: ReturnType<typeof setTimeout> | null = null

/** 自动跟读的引擎（麦克风 + 模型）。命令式句柄，不进 state */
let engine: VadEngine | null = null
/** 认领哪一次建引擎的结果：加载模型那一两秒里用户可能已经关掉了 */
let engineEpoch = 0
/** 引擎此刻是不是开着麦。同步的闸，防止一次切换里连发两个 arm（真正的串行化在引擎里） */
let micOpen = false
/**
 * 第几遍跟读（每次状态机说 newPass 就 +1），以及这一遍是为哪一句。
 *
 * 一段话的音频要到**说完**才交回来，那时用户可能已经按了 Space 去了下一句、
 * 或者在同一句上「重复本句」开始了新的一遍。开口那一刻记下"这是哪一句的哪一遍"，
 * 交回来时据此决定记在哪句名下、还算不算数（见 onSpeechEnd）。
 */
let pass = { unit: -1, id: 0 }
let speech: { unit: number; pass: number } | null = null

/**
 * 麦克风此刻的音量，0～1；没在录时是 0。
 *
 * 不放进 state：它每几十毫秒变一次，只有那几根音量条要看——
 * 放进 state 会让整个跟读控制跟着音量的节奏重渲染。音量条自己定时来读。
 */
export function micLevel(): number {
  if (mic) return mic.level()
  // 自动跟读录着的时候，音量来自语音检测引擎（它手里有麦克风的每一帧）
  return usePlayerStore.getState().rec.auto ? (engine?.level() ?? 0) : 0
}

export const usePlayerStore = create<PlayerState>((set, get) => {
  const stopTicker = () => {
    if (ticker) {
      clearInterval(ticker)
      ticker = null
    }
  }

  /** 把回听彻底收掉：停播、撤销 blob URL、清掉 review */
  const stopReview = () => {
    if (reviewAudio) {
      reviewAudio.pause()
      // 不清 src 的话 Chromium 会继续持有那份 blob，撤销了也不释放
      reviewAudio.removeAttribute('src')
      reviewAudio.load()
    }
    if (reviewUrl) {
      URL.revokeObjectURL(reviewUrl)
      reviewUrl = null
    }
    if (get().review) set({ review: null })
  }

  const IDLE_REC = { phase: 'idle' as RecPhase, unit: -1, startedAt: 0 }

  /**
   * 结束当前这次录音并存下来。**所有"不再录了"的出口都走它**：
   * 「结束录音」/ 回车、「继续」/ 空格、换句、换视频、回首屏、时长到顶、麦克风断开。
   *
   * 离开这一句时录音是**保存**而不是丢弃：用户按了开始就是想留下这一遍，
   * 他紧接着按空格往下走，不该让刚读的那一句白读。
   *
   * 等授权的那几秒里走开（phase 还是 starting）则是作废：还一个样本都没录。
   *
   * @param note 存完之后要不要顺带说一句话（时长到顶、麦克风断开）
   */
  const finishRecording = (note: string | null = null) => {
    const s = get()
    if (recTimer) {
      clearTimeout(recTimer)
      recTimer = null
    }
    if (s.rec.phase === 'idle') return

    /**
     * 自动跟读录着的这一次：停麦就行。说到一半的那段由引擎在 disarm 时交回来，
     * 照常记在开口时那一句名下（onSpeechEnd）——离开这一句是保存，不是丢弃。
     * 状态机那一侧由调用方后面那次 syncAuto() 推出来（换句了 / 不再停在句末）。
     */
    if (s.rec.auto) {
      set({ rec: IDLE_REC, ...(note ? { notice: note } : {}) })
      closeMic()
      return
    }

    // 作废还在路上的那次 recordStart
    micEpoch += 1
    const handle = mic
    mic = null
    const { unit } = s.rec
    set({ rec: IDLE_REC, ...(note ? { notice: note } : {}) })
    if (!handle) return

    // 同步拿到音频（见 MicRecording.stop 的注释），落盘在后台做
    const audio = handle.stop()
    const videoId = s.videoId
    const info = s.units[unit]
    if (!videoId || !info || audio.length === 0) return

    const recording = useRecordingStore.getState()
    /**
     * 先清掉这一句还攒在内存里的旧片段，再放新的：每句只保留最新一次（§6.4）。
     * 漏掉这一下，上一次没存上的片段会接在这一次前面。
     */
    recording.beginUnit(videoId, unit)
    recording.collect(videoId, unit, audio)
    // 不 await：存盘慢不该卡住「继续」，失败由 recording store 自己说（saveError）
    void recording.commit(videoId, unit, {
      startMs: info.startMs,
      endMs: info.endMs,
      text: info.text,
      segSig: s.segSig,
    })
  }

  /** 取这一句的录音，包成一个 blob: URL 交给 `<audio>`。没有录音时返回 false */
  const loadReviewAudio = async (unitIndex: number): Promise<boolean> => {
    const videoId = get().videoId
    if (!videoId || !reviewAudio) return false

    const bytes = await useRecordingStore.getState().read(videoId, unitIndex)
    if (!bytes || bytes.length === 0) return false

    if (reviewUrl) URL.revokeObjectURL(reviewUrl)
    // CSP 只放行 `media-src 'self' blob:`，所以必须走 blob——
    // 这也是 IPC 那边给字节而不给文件路径的原因
    // ⚠️ 传 `bytes.buffer` 而不是 `bytes`：Uint8Array 的 buffer 在类型上
    // 可能是 SharedArrayBuffer，而 BlobPart 只接受 ArrayBuffer。
    // 这里的字节来自 IPC（结构化克隆的产物，一定是普通 ArrayBuffer），
    // 但得把这件事说给类型系统听，不然 tsc 不过。
    reviewUrl = URL.createObjectURL(
      new Blob([bytes.buffer as ArrayBuffer], { type: 'audio/wav' }),
    )
    reviewAudio.src = reviewUrl
    return true
  }

  /** 真的播起来。自动播放被拦、解码失败都不该把跟读状态搞坏 */
  const playReviewAudio = () => {
    void reviewAudio?.play().catch((e) => {
      console.warn('[record] 回听播不了：', e)
      stopReview()
      set({ notice: '这条录音播不了，重录一次试试' })
    })
  }

  /**
   * 回听该不该继续。**从播放器状态推出来，不靠成对的开关事件。**
   *
   * 条件只有一句话：**还停在当初开始回听的那一句上**。于是 §6.3 要求的退出路径
   * 全都自动成立，一条都不用单独记：
   *   · 按「继续」/ 空格、上一句 / 下一句、重播别的句子 → shadowIndex 变了（或 pausedForShadow 变 false）
   *   · 换视频 / 回首屏 → videoId 变了、units 换了
   *
   * 每个会改这几样的动作之后、以及每次轮询都调一遍——漏调的代价是
   * 录音在已经离开的那一句上继续响。
   */
  const reconcileReview = () => {
    const s = get()
    const r = s.review
    if (!r) return
    /**
     * 字幕小喇叭点出来的那种不看当前句（见 review.fromTranscript）：拿"当前跟读句"去判它的话，
     * 点第 12 句的喇叭会在下一个 200ms 轮询里被当成"离开了第 5 句"而掐掉。
     */
    if (r.fromTranscript) {
      if (s.videoId === null) stopReview()
      return
    }
    if (s.videoId !== null && s.pausedForShadow && s.shadowIndex === r.unit) return
    stopReview()
  }

  /** 我们要发暂停指令了。⚠️ 要在 `adapter.pause()` **之前**调：假播放器是同步回报状态的 */
  const markSelfPause = () => {
    selfPausedAt = Date.now()
    selfPausePending = true
  }

  /** 我们要跳转了（同样要在 `adapter.seekTo()` 之前调：出发点得是跳之前的位置） */
  const markSelfSeek = (ms: number) => {
    selfSeek = { ms, from: adapter?.currentMs() ?? 0, at: Date.now() }
  }

  // ── 自动跟读的接线 ──────────────────────────────────────────────────

  /** 引擎开着麦就关掉（说到一半的那段会经 onSpeechEnd 交回来） */
  const closeMic = () => {
    if (!micOpen) return
    micOpen = false
    void engine?.disarm()
  }

  /** 引擎跟着状态机走：该听的 phase 开麦，其余一律关 */
  const reconcileEngine = (state: AutoShadowState) => {
    const want = engine !== null && isListening(state)
    if (want === micOpen) return
    micOpen = want
    void (want ? engine?.arm() : engine?.disarm())
  }

  /**
   * 把一个事件喂给状态机，并执行它要求的事。
   *
   * 自动续播就是**调用手动的那个 `shadowContinue`**，不是另写一条路径——
   * 两条路径的话，"手动能用但自动跳错句"这种事迟早会发生，而且很难看出来。
   */
  const dispatch = (event: AutoShadowEvent) => {
    const s = get()
    const { state, action, newPass } = stepAutoShadow(s.auto, event, s.vad)

    // 这一句开始新的一遍：上一遍攒在内存里还没落盘的片段扔掉（每句只留最新一次，§6.4）
    if (newPass) {
      pass = { unit: state.unit, id: pass.id + 1 }
      if (s.videoId) useRecordingStore.getState().beginUnit(s.videoId, state.unit)
    }

    /**
     * 状态机说"用户开口了"→ 界面进「正在录」；不再是了 → 收起来。
     * 只管自动录的那一种（`rec.auto`），手动录音一根手指都不碰。
     */
    const recNow = get().rec
    if (isAutoRecording(state) && recNow.phase === 'idle') {
      set({ rec: { phase: 'recording', unit: state.unit, startedAt: Date.now(), auto: true }, notice: null })
    } else if (!isAutoRecording(state) && recNow.auto) {
      set({ rec: IDLE_REC })
    }

    if (state !== s.auto) set({ auto: state })
    reconcileEngine(state)
    if (action === 'continue') get().shadowContinue()
  }

  /**
   * 这一刻该为哪一句听。-1 = 不该听：没开自动跟读、引擎没好、没停在句末、
   * 在走上手引导（引导要一步一步按键，不能替用户翻页）。
   */
  const listenUnit = (): number => {
    const s = get()
    if (!s.vad.enabled || s.vadStatus !== 'ready' || heldPlayOptions) return -1
    if (!s.pausedForShadow || s.shadowIndex < 0 || s.units.length === 0) return -1
    return s.shadowIndex
  }

  /**
   * 每次播放器状态可能变化之后都调它（轮询里每 200ms 也调一次）。
   * **漏调的代价是残留上一句的判定**，所以不用"进入/离开"那种成对的开关，每次都重算。
   */
  const syncAuto = () => {
    const s = get()
    // 引擎还没建、而自动跟读开着、页面上有视频：补建（打开视频之后第一次需要时）
    if (s.vad.enabled && s.vadStatus === 'off' && s.videoId && !heldPlayOptions) void ensureEngine()
    dispatch({ type: 'sync', unit: listenUnit(), at: Date.now() })
  }

  /** 用户在这一句上自己动手了（回车录音、结束录音、回听）：这一句交给用户 */
  const takeover = () => {
    if (get().auto.phase !== 'idle') dispatch({ type: 'takeover', at: Date.now() })
  }

  /**
   * 一段话说完了，带着音频。**先记到开口时那一句名下、落盘，再喂给状态机**——
   * 顺序不能反：状态机这一下可能当场要求「继续」（倒计时为 0 时），
   * 当前句已经变成下一句，反过来写录音会挂到隔壁那句名下，而时长、字节、界面全都对得上。
   */
  const onSpeechEnd = (audio?: Float32Array) => {
    const s = get()
    const tag = speech
    speech = null
    /**
     * 还算不算数：开口之后，同一句上又开始了新的一遍（「重复本句」播完又停下）——
     * 那是上一遍的尾巴，不能接到新的一遍前面。换到别的句子则照常存回原来那句。
     */
    const stale = !tag || (tag.unit === pass.unit && tag.pass !== pass.id)
    const unitInfo = tag ? s.units[tag.unit] : undefined
    if (!stale && tag && unitInfo && s.videoId && audio && audio.length > 0) {
      const recording = useRecordingStore.getState()
      if (isRecordFull(recording.usage)) {
        // 空间满了存不下：照常判"读完没有"、照常续播，只是这一句没录上（和手动录音同一句提示）
        recording.hitFull()
      } else {
        recording.collect(s.videoId, tag.unit, audio)
        /**
         * **每段都存一次**，不等这一句结束：用户可能直接退出应用，已经读出来的东西必须已经在盘上。
         * 不 await——存盘慢不该让状态机等着，失败由 recording store 自己说。
         */
        void recording.commit(s.videoId, tag.unit, {
          startMs: unitInfo.startMs,
          endMs: unitInfo.endMs,
          text: unitInfo.text,
          segSig: s.segSig,
        })
      }
    }
    dispatch({ type: 'speech-end', at: Date.now() })
  }

  /** 拆掉引擎并回到"没在听"。关自动跟读、回首屏都走它 */
  const dropEngine = () => {
    engineEpoch += 1
    const dying = engine
    engine = null
    // 先关麦（说到一半的那段照常交回来存下），再拆——两步在引擎里是串行的
    if (dying && micOpen) void dying.disarm()
    micOpen = false
    void dying?.destroy()
    set({ auto: IDLE_AUTO_SHADOW, ...(get().rec.auto ? { rec: IDLE_REC } : {}) })
  }

  /** 降级：退回手动，并把原因说出来。建引擎时失败、跑着跑着权限被收回、麦克风被拔，都走这里 */
  const degrade = (kind: MicFailureKind) => {
    const dying = engine
    engine = null
    micOpen = false
    void dying?.destroy()
    set({
      vadStatus: 'unavailable',
      autoError: kind,
      auto: IDLE_AUTO_SHADOW,
      ...(get().rec.auto ? { rec: IDLE_REC } : {}),
    })
  }

  /**
   * 需要的时候才建引擎：**自动跟读开着、而且页面上有视频**。
   *
   * 不在应用启动时建：那会在用户还没表达任何跟读意图时就弹出麦克风授权，
   * 这种弹窗最容易被顺手点"拒绝"。也不拖到第一次停下来才建：模型加载要一两秒，
   * 第一句会明显干等。打开视频时建正好——那时视频正在播第一句，加载藏在里面。
   */
  const ensureEngine = async () => {
    const s = get()
    if (!s.vad.enabled || engine || s.vadStatus === 'starting' || s.vadStatus === 'unavailable') return
    const epoch = ++engineEpoch
    set({ vadStatus: 'starting', autoError: null })
    try {
      const created = await createVadEngine(get().vad, {
        onSpeechStart: () => {
          speech = { unit: pass.unit, pass: pass.id }
          dispatch({ type: 'speech-start', at: Date.now() })
        },
        onSpeechEnd,
        onMisfire: () => {
          speech = null
          dispatch({ type: 'misfire', at: Date.now() })
        },
        // vad-web 的 errored 是终态，重试没用，只能降级
        onFailure: (kind) => {
          if (epoch === engineEpoch) degrade(kind)
        },
      })
      // 加载期间用户可能已经关掉了——就地销毁，别留一个没人管的麦克风
      if (epoch !== engineEpoch) {
        void created.destroy()
        return
      }
      engine = created
      micOpen = false
      set({ vadStatus: 'ready' })
      syncAuto()
    } catch (e) {
      if (epoch !== engineEpoch) return
      console.warn('[auto-shadow] 启动失败：', e)
      // 运行期即时降级，不需要重开应用。`vad.enabled` 保持为 true（用户的意图没变）
      degrade(e instanceof MicUnavailable ? e.kind : 'init')
    }
  }

  const startTicker = () => {
    stopTicker()
    ticker = setInterval(() => {
      if (!adapter) return

      const currentMs = adapter.currentMs()
      const durationMs = adapter.durationMs()
      set({ currentMs, durationMs })

      /**
       * 位置是不是被外面改了（拖进度 / 点进度条）。
       *
       * 连续播放时两跳之间只会往前走"过去的时间 × 倍速"那么多；停着时不动。
       * 往回走、或者往前走得比这多得多，就是跳转。
       * 上限放得很宽（按 2.5 倍速再加半秒）：倍速、轮询被节流都不该被当成跳转——
       * 误判的代价是当前句被莫名其妙换掉，漏判的代价只是晚一跳才发现。
       */
      const now = Date.now()
      // 等了这么久还没落定就不等了：按正常的比对来（最坏是把它当成一次拖进度，落点是同一句）
      if (selfSeek && now - selfSeek.at >= SELF_SEEK_GRACE_MS) selfSeek = null
      if (get().units.length > 0) {
        if (selfSeek) {
          // 我们自己的跳转还没落定（见 selfSeek 的注释）
          const slack = (now - selfSeek.at) * 2.5 + 500
          const near = (base: number) => currentMs >= base - 300 && currentMs <= base + slack
          if (near(selfSeek.ms)) {
            selfSeek = null
          } else if (!near(selfSeek.from)) {
            selfSeek = null
            onExternalSeek(currentMs)
          }
        } else if (lastTickMs >= 0) {
          const moved = currentMs - lastTickMs
          const allowed = get().status === 'playing' ? (now - lastTickAt) * 2.5 + 500 : 600
          if (moved < -300 || moved > allowed) onExternalSeek(currentMs)
        }
      }
      lastTickMs = currentMs
      lastTickAt = now

      // 到了当前单元末尾就停下等用户跟读。
      // 轮询有最多一个 TICK_MS 的滞后，所以实际会略微越过 endMs——
      // 这没关系，「继续」是跳到下一句开头，不依赖停在哪个精确位置。
      const s = get()

      /**
       * **视频播完了，而这一句的句末永远等不到。**（v2-M2，2026-10-11）
       *
       * 正常那支要求 `currentMs >= endMs` **且** `status === 'playing'`，
       * 末句上这两条会一起落空：
       *   · `endMs` 不小于视频总长时 `currentMs` 根本够不着（真实字幕里很常见）；
       *   · 就算只早几毫秒，那一跳往往已经变成 `'ended'` 了（轮询 200ms 一次）。
       * 于是跟读在最后一句上**一声不响地不停**，用户只会觉得"读到最后就不管我了"。
       *
       * 两个条件只开给"确实够不着"的单元，不碰别的句子：
       *   · `endMs >= durationMs` —— 句末在总长之外；
       *   · 当前就是**最后一个单元** —— 兜住"早几毫秒、轮询没看见"那种。
       *
       * 连锁推进不可能发生：最后一个单元的 `nextUnitIndex` 返回 -1，
       * `shadowIndex` 变成 -1 之后下面那道 `>= 0` 的闸就把这支关死了。
       */
      const unit = s.units[s.shadowIndex]
      // 刚跳到这一句句首的那次跳转落定了没有（见 landing 的注释）
      if (
        landing &&
        (landing.index !== s.shadowIndex ||
          !unit ||
          now - landing.at >= SELF_SEEK_GRACE_MS ||
          (s.status !== 'ended' && jumpSettled(unit, currentMs, now - landing.at, s.rate)))
      ) {
        landing = null
      }
      const endedBeyondReach =
        s.status === 'ended' &&
        ((durationMs > 0 && (unit?.endMs ?? 0) >= durationMs) ||
          s.shadowIndex === s.units.length - 1)

      if (
        !s.pausedForShadow &&
        !landing &&
        // 没字幕时 shadowIndex 恒为 -1：这一支整个不走，就是普通播放（「先看一遍」）
        s.shadowIndex >= 0 &&
        ((s.status === 'playing' && reachedUnitEnd(s.units, s.shadowIndex, currentMs)) ||
          endedBeyondReach)
      ) {
        /**
         * 句末做什么由 `unitEndAction` 说了算（播放选项的两个开关 + `shouldPauseForUnit`）：
         * 停下等用户、从句首重播（单句循环）、或者不停接着播下一句
         * （「每句播完停下」关着，或者是非语音、换人开头的两字附和）。
         *
         * ⚠️ 不停的两支都必须让这个分支下一跳不再成立，否则每 200ms 触发一次、
         * 播放器卡在原地：推进的那支靠 `shadowIndex` 变了，重播的那支靠 `landing`。
         */
        const action = unitEndAction(s.playOptions, unit, s.shadowIndex === s.stickyUnit)
        if (action === 'pause') {
          markSelfPause()
          adapter.pause()
          set({ pausedForShadow: true })
          // 停下来了：自动跟读开着的话这就开麦等你开口（不等下一跳）
          syncAuto()
        } else if (action === 'replay') {
          // 听完一遍了，揭开它（和下面"直接播过去"同一个理由），再从句首来
          useMaskStore.getState().revealUnit(s.shadowIndex)
          goToUnit(s.shadowIndex, true)
        } else {
          // 不停的单元直接播过去了 = 这一句听完了，揭开它（§4B.3）
          useMaskStore.getState().revealUnit(s.shadowIndex)
          set({ shadowIndex: nextUnitIndex(s.units, s.shadowIndex), stickyUnit: null, autoAdvanced: true })
        }
      }

      /**
       * 「原声接我的」的接力点（§6.1）：原声播到这一句末尾 → 暂停视频 → 播录音。
       *
       * 放在轮询里而不是用 `timeupdate`：句末判断本来就是这个轮询的职责
       * （200ms 精度，和跟读停句同一个量级）。
       *
       * `status === 'ended'` 那一支是兜底：末句的 `endMs` 可能不小于视频总长，
       * `currentMs >= endMs` 永远等不到，不兜的话「原声接我的」在最后一句上
       * 会永远停在原声那一半。
       */
      const review = get().review
      if (review?.stage === 'original') {
        const reviewUnit = s.units[review.unit]
        if (!reviewUnit || currentMs >= reviewUnit.endMs || s.status === 'ended') {
          markSelfPause()
          adapter.pause()
          set({ review: { ...review, stage: 'mine' } })
          playReviewAudio()
        }
      }

      reconcileReview()

      // 自动跟读：倒计时和超时靠这一跳推进；顺便重算一次该听哪一句（漏不掉，见 syncAuto）
      dispatch({ type: 'tick', at: now })
      syncAuto()
    }, TICK_MS)
  }

  /**
   * 用户用原生控件把位置挪到了 `ms`：当前句切到落点所在的那一句，从落点继续播。
   *
   * "落点所在的那一句"取**第一句还没结束的**：落在两句之间的空隙里时，
   * 接下来要听到的是后面那一句。落在最后一句之后就是"已读到末尾"。
   *
   * 这一句算用户主动选的（sticky）：他特意拖到这儿，哪怕是按规则会跳过的短附和也照常停。
   * 不揭开遮盖——跳过去不算听过。
   */
  const onExternalSeek = (ms: number) => {
    const s = get()
    if (s.units.length === 0) return
    // 正在录 / 正在回听：都跟着这一句结束（录到的照样存）
    finishRecording()
    const index = s.units.findIndex((u) => ms < u.endMs)
    set({
      shadowIndex: index,
      autoAdvanced: false,
      pausedForShadow: false,
      stickyUnit: index >= 0 ? index : null,
      notice: null,
      micError: null,
    })
    reconcileReview()
    syncAuto()
    // 停着的时候拖的进度：从落点播起来（已经在播就不用再发指令）
    if (get().status !== 'playing' && get().status !== 'ended') adapter?.play()
  }

  /**
   * 播放器报上来的状态。除了记下来，还要认出一件事：
   * **停在句末等用户的时候，播放器自己开始播了**——那是用户点了原生的播放键，
   * 等同「继续」。不接住的话它会从句末一路不停地播下去，逐句暂停就废了。
   *
   * 两种"还停在句末却在播"是我们自己造成的，要排除：
   *   · 「原声接我的」的原声那一半（`review.stage === 'original'`）；
   *   · 我们刚发完暂停、路上还有一个迟到的 PLAYING（SELF_PAUSE_GRACE_MS）。
   */
  const onStatus = (status: PlayerStatus) => {
    const prev = get()
    set({ status })
    // 我们发的那次暂停被确认了：之后再出现的"开始播放"就是用户点的
    const lateEcho = selfPausePending && Date.now() - selfPausedAt <= SELF_PAUSE_GRACE_MS
    if (status === 'paused' || status === 'ended') selfPausePending = false
    if (
      status === 'playing' &&
      prev.status !== 'playing' &&
      prev.pausedForShadow &&
      prev.review?.stage !== 'original' &&
      !lateEcho
    ) {
      /**
       * 停在句末时点的是**进度条**而不是播放键：有的情况下播放器先报"开始播了"，
       * 位置的变化要到下一跳轮询才看得到。这时当成「继续」会跳去下一句的开头，
       * 把用户刚选的落点盖掉——所以先看一眼位置，跳了就按拖进度处理。
       */
      const at = adapter?.currentMs() ?? prev.currentMs
      const moved = lastTickMs >= 0 ? at - lastTickMs : 0
      if (moved < -300 || moved > 600) {
        lastTickMs = at
        lastTickAt = Date.now()
        onExternalSeek(at)
      } else {
        get().shadowContinue()
      }
    }
  }

  /**
   * 跳到第 index 句并播放。
   *
   * @param sticky 用户**主动选中**的 → 那一句照常停。
   *   自动推进（`shadowContinue`）传 false，否则每次续播都会变成"用户选的"，
   *   附和不停这条规则就永远不生效了。
   */
  const goToUnit = (index: number, sticky: boolean) => {
    const s = get()
    const unit = s.units[index]
    if (!adapter || !unit) return
    // 正在录：先结束并保存，再播——否则接下来的原声会被录进去
    finishRecording()
    // ⚠️ **先改状态，再发指令**：`pausedForShadow` 还是 true 的时候播放器就开始播，
    // 会被当成"用户点了原生的播放键"（见 onStatus）
    set({
      currentMs: unit.startMs,
      shadowIndex: index,
      autoAdvanced: false,
      pausedForShadow: false,
      stickyUnit: sticky ? index : null,
      notice: null,
      micError: null,
    })
    reconcileReview()
    // 要播了：自动跟读先关麦（不然视频的声音会被当成你在读）
    syncAuto()
    // 这是我们自己的跳转，不是用户拖的
    markSelfSeek(unit.startMs)
    landing = { index, at: Date.now() }
    adapter.seekTo(unit.startMs)
    adapter.play()
  }

  /**
   * 播放器报上来的速度（我们设的、用户在原生齿轮里选的都走这里）。
   * 原生选的如果正好是三档之一，就当成用户在这边选的，一起记住；
   * 三档之外的（1.5× 之类）只跟着显示，不记——下次打开还是上次在这边选的那一档。
   */
  const onRate = (rate: number) => {
    set({ rate })
    if (rateApplied && isPlayRate(rate) && rate !== get().playOptions.rate) {
      void get().setPlayOption({ rate })
    }
  }

  return {
    videoId: null,
    status: 'idle',
    currentMs: 0,
    durationMs: 0,
    error: null,
    signInNeeded: false,
    units: [],
    shadowIndex: -1,
    autoAdvanced: false,
    pausedForShadow: false,
    stickyUnit: null,

    record: DEFAULT_RECORD_CONFIG,
    playOptions: DEFAULT_PLAY_OPTIONS,
    rate: DEFAULT_PLAY_OPTIONS.rate,
    segSig: shadowSignature(DEFAULT_SHADOW_CONFIG),
    review: null,
    notice: null,
    rec: IDLE_REC,
    micError: null,
    vad: DEFAULT_VAD_CONFIG,
    vadStatus: 'off',
    autoError: null,
    auto: IDLE_AUTO_SHADOW,

    async loadShadowConfig() {
      const saved = await window.api.getShadowConfig()
      const playOptions = sanitizePlayOptions(saved.play ?? {})
      // 引导正借用着默认选项：读回来的是用户的那份，记在换下来的位置上，结束时换回
      if (heldPlayOptions) heldPlayOptions = playOptions
      set({
        ...(heldPlayOptions ? {} : { playOptions }),
        record: sanitizeRecordConfig(saved.record),
        vad: sanitizeVadConfig(saved.vad ?? {}),
        // 指纹按**主进程清洗后**的参数算，和它落库时用的是同一个函数
        segSig: shadowSignature(saved),
      })
      /**
       * 存好的速度只在**第一次**读回来时设到播放器上。
       * 这个函数设置页每次打开也会调：那时再设一遍，会把用户刚在原生齿轮里选的 1.5× 冲掉。
       * 之后每次加载视频由 `load()` 负责设。
       */
      if (!playOptionsLoaded) {
        playOptionsLoaded = true
        const rate = get().playOptions.rate
        set({ rate })
        adapter?.setRate(rate)
      }
      // 占用是全局的（不分视频），启动时读一次：§6.7 要求启动时也判一次
      // "是不是已经超出上限"，而那个判断只需要占用和上限两个数
      await useRecordingStore.getState().loadUsage()
    },

    async setRecordMaxBytes(maxBytes) {
      const saved = await window.api.setShadowConfig({ record: { maxBytes } })
      set({ record: sanitizeRecordConfig(saved.record) })
      // 上限变了，"是不是已经超出"跟着变（§6.7：改小上限要立刻生效）
      await useRecordingStore.getState().loadUsage()
    },

    async setVadConfig(patch) {
      const prev = get().vad
      // 先改界面，再落库：开关拨下去要立刻有反应，不等一次 IPC
      const next = sanitizeVadConfig({ ...prev, ...patch })
      set({ vad: next })
      engine?.setConfig(next)

      if (next.enabled !== prev.enabled) {
        if (!next.enabled) {
          dropEngine()
          set({ vadStatus: 'off', autoError: null })
        } else {
          // 关掉再打开 = 重试一次授权 / 初始化，不必重开应用（v1 TDD §3.6）
          set({ vadStatus: 'off', autoError: null })
          syncAuto()
        }
      }

      const saved = await window.api.setShadowConfig({ vad: patch })
      // 主进程清洗过的值为准（超范围被钳制）；这期间用户又按了一下的话以最新的为准，不回退
      if (get().vad === next) set({ vad: sanitizeVadConfig(saved.vad) })
    },

    async setPlayOption(patch) {
      // 先改界面和播放器，再落库：开关拨下去要立刻有反应，不等一次 IPC
      const next = sanitizePlayOptions({ ...get().playOptions, ...patch })
      set({ playOptions: next })
      if (patch.rate !== undefined) {
        set({ rate: next.rate })
        adapter?.setRate(next.rate)
      }
      // 引导借用的那份只在内存里，引导期间的改动不记，用户自己的那份原样留着
      if (heldPlayOptions) return
      await window.api.setShadowConfig({ play: patch })
    },

    holdGuidePlayOptions(on) {
      if (on === (heldPlayOptions !== null)) return
      const next = on ? DEFAULT_PLAY_OPTIONS : heldPlayOptions!
      heldPlayOptions = on ? get().playOptions : null
      set({ playOptions: next, rate: next.rate })
      adapter?.setRate(next.rate)
      // 引导期间自动跟读停用（引导要一步一步按键）；结束后照用户的开关恢复
      syncAuto()
    },

    attachReviewAudio(el) {
      reviewAudio = el
    },

    /**
     * 「听我的」（§6.1）。只在**停在某一句上**时有意义：
     * 播放原声期间再放一条录音，两个声音会叠在一起。
     */
    async recordListen() {
      const s = get()
      const index = s.shadowIndex
      // 正在录的时候不回听：放出来的声音会被麦克风收回去
      if (index < 0 || !s.pausedForShadow || s.rec.phase !== 'idle') return
      // 这一句没有录音：按钮是灰的，按 L 也什么都不做——尤其不能把自动跟读的这一句收走
      if (!hasValidRecording(useRecordingStore.getState().entries, index, s.units)) return

      /**
       * **先把上一条收掉。** 光设新 src 不够：如果上一次是「原声接我的」
       * 而且还在播原声那一半，视频正响着——不显式暂停的话，
       * 接下来会变成视频和录音一起响。
       */
      // 回听 = 用户自己动手了：自动跟读关麦（外放的录音不能被当成你在读），这一句交给用户
      takeover()
      const prev = s.review
      if (prev?.kind === 'compare' && prev.stage === 'original') adapter?.pause()
      stopReview()

      if (!(await loadReviewAudio(index))) return
      // 取字节是异步的：回来时人可能已经离开这一句了
      if (!get().pausedForShadow || get().shadowIndex !== index) return

      set({ review: { kind: 'mine', unit: index, stage: 'mine' }, notice: null })
      playReviewAudio()
    },

    /**
     * 「原声接我的」（§6.1 / §6.3）。
     *
     * 原声用的就是现有的"重复本句"能力（`seekTo(startMs)` 播到 `endMs`），
     * 不另开一条播放路径。到句末由 200ms 轮询接手（见 ticker 里那一段）。
     *
     * **先把录音准备好再播原声**：反过来的话，原声播完才去发 IPC 取字节，
     * 中间会空一下——而这个按钮的全部意义就是"紧接着"听到自己的。
     */
    async recordCompare() {
      const s = get()
      const index = s.shadowIndex
      const unit = s.units[index]
      if (index < 0 || !unit || !adapter || !s.pausedForShadow) return
      if (s.rec.phase !== 'idle') return
      // 同「听我的」：没有录音时按 O 什么都不做
      if (!hasValidRecording(useRecordingStore.getState().entries, index, s.units)) return

      takeover()
      stopReview()
      if (!(await loadReviewAudio(index))) return
      if (!adapter || !get().pausedForShadow || get().shadowIndex !== index) return

      set({ review: { kind: 'compare', unit: index, stage: 'original' }, notice: null })

      /**
       * ⚠️ **不动 `pausedForShadow`**。它仍然是 true（我们确实还停在这一句上），
       * 于是 ticker 里那个"到句末就暂停"的分支整段跳过，不会在原声播到句末时
       * 又把这一句重新"停"一遍、也不会推进 shadowIndex。
       */
      markSelfSeek(unit.startMs)
      adapter.seekTo(unit.startMs)
      adapter.play()
    },

    /**
     * 「停」/ 录音播完了。原声那一半还在响的话连视频一起停——
     * 否则「停」点下去，原声还会一直播到视频结束（那时句末的接力点已经没人管了）。
     */
    recordStopReview() {
      const r = get().review
      if (r?.stage === 'original') {
        markSelfPause()
        adapter?.pause()
      }
      stopReview()
    },

    async recordListenUnit(index) {
      const s = get()
      // 正在录的时候不放：放出来的声音会被麦克风收回去
      if (s.rec.phase !== 'idle' || index < 0) return
      const prev = s.review
      // 正在播的就是这一句：这一下是"停"
      if (prev?.fromTranscript && prev.unit === index) {
        stopReview()
        return
      }
      // 自动跟读开着麦的话先关：外放的录音不能被当成你在读（这一句随即交给你，和回听一样）
      takeover()
      if (prev?.stage === 'original') {
        markSelfPause()
        adapter?.pause()
      }
      stopReview()
      if (!(await loadReviewAudio(index))) return
      // 取字节是异步的：回来时视频可能已经换了
      if (get().videoId !== s.videoId) return
      set({ review: { kind: 'mine', unit: index, stage: 'mine', fromTranscript: true }, notice: null })
      playReviewAudio()
    },

    async recordStart() {
      const s = get()
      const index = s.shadowIndex
      // 只在轮到用户时能录；已经在录 / 正在开麦时再按一次不重复开
      if (index < 0 || !s.pausedForShadow || s.rec.phase !== 'idle') return
      /**
       * 空间满了就不开麦（§6.7）：录了也存不下（主进程会拒），
       * 而麦克风开着、界面写着「正在录」——用户只会以为录上了。
       * 判据和主进程是同一个 `isRecordFull`。
       *
       * 但不能一声不响：记一下"撞上了"，跟读控制里会说这一句没有录上、怎么腾空间。
       */
      if (isRecordFull(useRecordingStore.getState().usage)) {
        useRecordingStore.getState().hitFull()
        return
      }

      // 手动录音 = 用户自己动手了：自动跟读先关麦、这一句交给用户（两个人抢一个麦克风会录乱）
      takeover()
      // 回听正响着的话先停：不然录进去的是自己上一遍的录音（或者原声）
      const r = s.review
      if (r?.stage === 'original') adapter?.pause()
      stopReview()

      const epoch = ++micEpoch
      set({ rec: { phase: 'starting', unit: index, startedAt: 0 }, micError: null, notice: null })

      let handle: MicRecording
      try {
        handle = await startMicRecording(() => {
          // 录着录着麦克风没了：已经录到的照样存
          if (epoch === micEpoch) finishRecording(MIC_LOST_MESSAGE)
        })
      } catch (e) {
        if (epoch !== micEpoch) return
        const failure = classifyMicError(e)
        console.warn('[record] 开不了麦：', failure.detail)
        set({ rec: IDLE_REC, micError: failure.kind })
        return
      }

      // 等授权的那几秒里用户已经走开了（按了继续、换了句、回了首屏）：就地关麦，一个样本都不留
      if (epoch !== micEpoch) {
        handle.stop()
        return
      }

      mic = handle
      set({ rec: { phase: 'recording', unit: index, startedAt: Date.now() } })
      recTimer = setTimeout(
        () => finishRecording('录音到 10 分钟上限，已经自动结束并保存。'),
        MAX_RECORDING_MS,
      )
    },

    recordStop() {
      /**
       * 自动跟读录着的时候按「结束录音」：先把这一句交给用户（不再续播），再停麦存盘。
       * 结果和手动录音一样——停在这一句、显示「已录下」，按 Space 继续、按回车重录。
       */
      if (get().rec.auto) takeover()
      finishRecording()
    },

    recordToggle() {
      if (get().rec.phase === 'recording') get().recordStop()
      else void get().recordStart()
    },

    async load(url, container) {
      const videoId = parseVideoId(url)
      if (!videoId) {
        set({ error: '这不像一个 YouTube 视频链接，检查一下再试', signInNeeded: false, status: 'error' })
        return
      }

      // 正在录的那一句先存到**旧视频**名下（必须在换 videoId 之前）
      finishRecording()
      // 换视频前先拆掉旧的，避免两个播放器同时在跑
      adapter?.destroy()
      stopTicker()
      lastTickMs = -1
      selfSeek = null
      landing = null
      rateApplied = false
      selfPausePending = false
      // 重新加载同一个视频时 videoId 不变，reconcileReview 那条推导抓不到它，
      // 所以这里显式停一下：换的是哪个视频都一样，回听不该跨过"重新加载"
      stopReview()

      set({
        videoId,
        error: null,
        signInNeeded: false,
        status: 'loading',
        currentMs: 0,
        durationMs: 0,
        // 换视频了，旧字幕的单元边界不能留着
        units: [],
        shadowIndex: -1,
        autoAdvanced: false,
        pausedForShadow: false,
        stickyUnit: null,
        notice: null,
        micError: null,
      })
      // 换视频了：上一句的判定不能留着（也顺便在第一次打开视频时把引擎建起来）
      syncAuto()

      adapter = createAdapter({
        container,
        onStatus,
        onError: (message, info) =>
          set({ error: message, signInNeeded: info?.needsSignIn ?? false, status: 'error' }),
        onRate,
      })

      try {
        await adapter.load(videoId, parseStartMs(url))
        // 新建的播放器是 1×：把上次选的速度设上去，界面跟着它报回来的值走
        adapter.setRate(get().playOptions.rate)
        rateApplied = true
        set({ durationMs: adapter.durationMs(), rate: get().playOptions.rate })
        startTicker()
      } catch (e: unknown) {
        set({
          status: 'error',
          error: e instanceof Error ? e.message : String(e),
        })
      }
    },

    play() {
      set({ pausedForShadow: false })
      reconcileReview()
      syncAuto()
      adapter?.play()
    },

    pause() {
      adapter?.pause()
    },

    toggle() {
      if (get().status === 'playing') adapter?.pause()
      else get().play()
    },

    setUnits(units) {
      // 字幕整份换掉了，句子编号不再对得上：先把正在录的那一句按旧编号存下来
      finishRecording()
      const s = get()
      /**
       * 字幕就绪 = 可以问"这个视频哪几句有录音"了（回听那一行要它）。
       * 放在这里而不是 PlayPage：首屏的几个入口、生词本「回到原句」
       * 最后都汇到这个函数，挂在这儿漏不掉。
       *
       * `units` 为空是"换视频了/清空了"：那时只清掉索引，不去问。
       */
      const recording = useRecordingStore.getState()
      if (units.length > 0 && s.videoId) void recording.loadForVideo(s.videoId)
      else recording.reset()
      set({
        units,
        /**
         * **字幕一就绪就进入逐句暂停**，从当前播放位置所在的那一句开始
         * （用户可能已经「先看一遍」看了一段）。没有字幕就是 -1：普通播放。
         */
        shadowIndex: initialShadowIndex(units, s.currentMs),
        autoAdvanced: false,
        pausedForShadow: false,
        stickyUnit: null,
        notice: null,
      })
      reconcileReview()
      syncAuto()
    },

    /**
     * 跳到第 index 句并播放。**调用方全是"用户主动选的"**——
     * 句尾的重播按钮、「重复本句」、生词本「回到原句」——所以这里设 sticky，
     * 让那一句照常停，哪怕按规则本该跳过。
     *
     * 自动推进（`shadowContinue`）走的是不设 sticky 的内部路径。
     */
    playUnit(index) {
      goToUnit(index, true)
    },

    resumeAt({ index, ms, paused }) {
      const s = get()
      if (!adapter) return
      // 字幕变了（断句参数改过）编号可能越界：越界就停在开头，不编一个不存在的句子
      const ok = index >= 0 && index < s.units.length
      set({
        currentMs: ms,
        shadowIndex: ok ? index : s.shadowIndex,
        // 回到原处是一次跳句，字幕直接到位，不平滑滚过去
        autoAdvanced: false,
        pausedForShadow: ok && paused,
        stickyUnit: null,
        notice: null,
        micError: null,
      })
      reconcileReview()
      syncAuto()
      // 我们自己挪的位置，不是用户拖的进度（否则会被当成一次跳转，当前句被换掉）
      markSelfSeek(ms)
      adapter.seekTo(ms)
    },

    shadowContinue() {
      const s = get()
      if (s.units.length === 0) return
      /**
       * 已读到末尾（或者进度被拖到了最后一句之后）：没有"下一句"了。
       * 「继续」按钮这时是禁用的，空格走的也是这里，得是同一条规矩——
       * 不拦的话 `nextUnitIndex(units, -1)` 算出来是 0，整个视频跳回第 1 句重播。
       */
      if (s.shadowIndex < 0) return

      /**
       * 没停在句末、播放器自己又是停着的（比如在 YouTube 画面里点了暂停）：
       * 「继续」就是接着播这一句，而不是跳到下一句——这一句还没听完。
       */
      if (!s.pausedForShadow && s.status !== 'playing' && s.status !== 'ended') {
        if (s.shadowIndex >= 0) adapter?.play()
        return
      }

      // 正在录：先结束并保存，再继续（「继续」本来就是"这一句读完了"）
      finishRecording()

      /**
       * 「继续」= 这一句读完了 → 揭开它（§4B.3）。
       *
       * 刻意**不挂在 `goToUnit` 上**：那个函数同时被「重复本句」、上一句 / 下一句和
       * 「回到原句」调用（都不该揭开），而且下面"已经是最后一句"
       * 那个分支根本不调它——挂过去会漏掉最后一句。
       */
      useMaskStore.getState().revealUnit(s.shadowIndex)

      // 单句循环开着：「继续」是这一句再来一遍，去下一句用「下一句」/ →
      if (continueTarget(s.playOptions) === 'same' && s.shadowIndex >= 0) {
        goToUnit(s.shadowIndex, true)
        return
      }

      const next = nextUnitIndex(s.units, s.shadowIndex)
      if (next < 0) {
        // 已经是最后一句：不再拦截，让它正常播到结尾
        set({
          shadowIndex: -1,
          autoAdvanced: false,
          pausedForShadow: false,
          stickyUnit: null,
          notice: null,
          micError: null,
        })
        reconcileReview()
        syncAuto()
        /**
         * ⚠️ **视频已经播完时不要再调 play()。**
         *
         * 真实的 YouTube 播放器在 `ENDED` 状态下收到播放指令会**从头重播**
         * （假播放器不会，所以这条在 E2E 里看不出来）。用户在最后一句按一下
         * 「继续」，整个视频跳回 0 重来——而他只是想确认自己读完了。
         * 揭开最后一句之后停在结尾就够了。
         */
        if (get().status !== 'ended') adapter?.play()
        return
      }
      goToUnit(next, false)
    },

    shadowRepeat() {
      const s = get()
      if (s.shadowIndex >= 0) get().playUnit(s.shadowIndex)
    },

    shadowPrev() {
      const s = get()
      if (s.units.length === 0) return
      // 已读到末尾（-1）时「上一句」回到最后一句；第一句上再按就是重播第一句
      const from = s.shadowIndex < 0 ? s.units.length : s.shadowIndex
      goToUnit(Math.max(0, from - 1), true)
    },

    shadowNext() {
      const s = get()
      if (s.shadowIndex < 0) return
      const next = nextUnitIndex(s.units, s.shadowIndex)
      // 最后一句上没有下一句：什么都不做，不把"读到末尾"这个状态让给一次误按
      if (next >= 0) goToUnit(next, true)
    },

    teardown() {
      lastTickMs = -1
      selfSeek = null
      landing = null
      rateApplied = false
      selfPausePending = false
      // 麦克风不能跟着页面一起漏掉：不关的话系统状态栏的"正在使用麦克风"会一直亮着。
      // 正在录的那一句照常存下来（要在清 videoId 之前）
      finishRecording()
      stopTicker()
      adapter?.destroy()
      adapter = null
      // 回听也得停掉，否则页面卸载之后那条录音还在响
      stopReview()
      // 自动跟读的麦克风同理：回首屏就拆掉，下次打开视频时再建
      dropEngine()
      set({ vadStatus: get().vadStatus === 'unavailable' ? 'unavailable' : 'off' })
      useRecordingStore.getState().reset()
      set({
        videoId: null,
        status: 'idle',
        currentMs: 0,
        durationMs: 0,
        error: null,
        signInNeeded: false,
        units: [],
        shadowIndex: -1,
        autoAdvanced: false,
        pausedForShadow: false,
        stickyUnit: null,
        notice: null,
        micError: null,
      })
    },
  }
})
