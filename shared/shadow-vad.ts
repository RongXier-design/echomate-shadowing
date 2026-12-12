import type { ShadowVadConfig } from './types'
import { sanitizeVadConfig, vadSilenceCountdownMs } from './vad-config'

/**
 * 自动跟读的判断（v2.3 加回来，判断逻辑沿用 v1 TDD §3.2 / v2.1 的 shared/shadow-vad.ts）。
 *
 * ```
 * 停在句末（自动跟读开着）
 *    └─▶ WAIT_SPEECH ──检测到开口──▶ SPEAKING ◀──又出声──┐
 *            │                          │ 检测到静音       │
 *            │ 超时没开口               ▼                  │
 *            ▼                     SILENCE（倒计时）───────┘
 *        TIMED_OUT                       │ 静音持续到 silenceMs
 *     （退回手动，本句不再等）            ▼
 *                                  自动「继续」→ 下一句
 *
 *  任何一刻用户自己动手（按回车录音 / 结束录音、回听）──▶ STANDBY（本句交给用户）
 * ```
 *
 * 界面上**不另外显示**这几个状态（2026-12-11 Xixi 定）：等开口时就是平常的「轮到你了」，
 * 开口之后复用手动录音的「正在录 0:05」，读完自动保存、自动播下一句。
 * 状态机只决定"麦开不开、录到哪一句名下、什么时候替用户按「继续」"。
 *
 * **纯函数、不认识麦克风也不认识播放器**，这是刻意的：
 * 自动跟读的全部判断都要能拿假事件在 node 里跑（vitest 是 node 环境，没有 AudioContext）。
 * "模型认不认得出人声"是另一层的事（src/vad/engine.ts），两件事，两层测试。
 *
 * ## 为什么用 `sync` 而不是 `enter` / `leave`
 *
 * "现在该不该听、该为哪一句听"是**从播放器状态推出来的**，不是一串开关事件。
 * 推导比开关可靠：继续、重复本句、上一句 / 下一句、拖进度条、关自动跟读、换视频……
 * 每一条路都得记得调 `leave`，漏一条就残留上一句的判定
 * （"上一句的说话结束"把下一句直接跳过去，而界面上完全看不出为什么）。
 * 改成每次状态变化都 `sync(当前该听哪一句)`，漏不掉——句号变了就必然重置。
 */

export type VadPhase =
  /** 不在等跟读：正在播、没开自动跟读、或已降级 */
  | 'idle'
  /** 停下来了，等你开口。麦开着 */
  | 'wait_speech'
  /** 正在听你读（界面：正在录） */
  | 'speaking'
  /** 你停了，倒计时中；再出声就回 speaking（界面：仍是正在录） */
  | 'silence'
  /** 等太久没开口，退回手动。**本句内不再自动等**，麦关 */
  | 'timed_out'
  /**
   * 用户在这一句上**自己动手了**：按回车开始 / 结束录音、点了回听。麦关、不续播。
   *
   * 为什么不回 `wait_speech`：用户结束录音、或者听完自己的录音之后随口一句"嗯"，
   * 就会被当成又一遍跟读——覆盖掉刚录的那条、还顺手把视频续播走，而他只是在听。
   * 这一句交给用户：按 Space 继续、按回车重录，都是手动的那一套。
   *
   * 离开它只有 `sync` 推出"换了一句 / 不该再听"（继续、跳句、拖进度、关自动跟读、换视频）。
   */
  | 'standby'

export interface AutoShadowState {
  phase: VadPhase
  /** 进入当前 phase 的时刻（ms）。超时与静音倒计时都从它起算 */
  since: number
  /** 正在为第几句监听；-1 = 没在监听 */
  unit: number
  /**
   * 这一遍里**已经有一段话说完了**（收到过 speech-end）。
   *
   * 误触发要靠它分两种：还没开口时的咳嗽 → 回去等开口；已经读了半句、停顿里的一声咳嗽 →
   * 回到倒计时，**界面继续显示「正在录」**。不分的话，后一种会退回「轮到你了」，
   * 刚录的那半句明明存着，界面却像没录过一样，还要再等一次开口超时。
   */
  heard: boolean
}

export const IDLE_AUTO_SHADOW: AutoShadowState = { phase: 'idle', since: 0, unit: -1, heard: false }

export type AutoShadowEvent =
  /** 播放器状态变了：现在该为第 `unit` 句监听（-1 = 不该监听） */
  | { type: 'sync'; unit: number; at: number }
  /** 以下三条来自语音检测引擎 */
  | { type: 'speech-start'; at: number }
  | { type: 'speech-end'; at: number }
  | { type: 'misfire'; at: number }
  /** 播放器那个 200ms 轮询。倒计时和超时都靠它推进 */
  | { type: 'tick'; at: number }
  /** 用户在这一句上自己动手了（录音键、回听）。没在为哪一句监听时是空操作 */
  | { type: 'takeover'; at: number }

export interface AutoShadowStep {
  state: AutoShadowState
  /** 跟读完成，替用户按一下「继续」。null = 什么都不用做 */
  action: 'continue' | null
  /**
   * 这一跳**开始了新的一次跟读**：把这一句攒在内存里的录音片段扔掉（§6.2）。
   *
   * 为什么由状态机说、而不是接线层自己猜：要分清"同一次跟读里的误触发"
   * 和"真的重来一次"。`misfire` 回到 `wait_speech` 是**同一次**（咳一声不该把前半句扔掉），
   * 换一句、或回到同一句重读才是**新一次**。这个判断只有状态机做得准。
   *
   * 漏掉它的后果：同一句读第二遍时新片段接在上一遍后面，拼出来的 WAV 里那句话出现两遍，
   * 而"每句只保留最新一次"（§6.4）在用户眼里就是"重读一遍就该覆盖掉"。
   */
  newPass?: true
}

/** 这些 phase 下麦克风该是开着的；其余一律关掉（含超时之后、交给用户之后） */
export function isListening(state: AutoShadowState): boolean {
  return state.phase === 'wait_speech' || state.phase === 'speaking' || state.phase === 'silence'
}

/** 这些 phase 下界面显示「正在录」：用户已经开口了 */
export function isAutoRecording(state: AutoShadowState): boolean {
  return state.phase === 'speaking' || state.phase === 'silence'
}

const NOTHING = (state: AutoShadowState): AutoShadowStep => ({ state, action: null })
const DONE: AutoShadowStep = { state: IDLE_AUTO_SHADOW, action: 'continue' }

export function stepAutoShadow(
  state: AutoShadowState,
  event: AutoShadowEvent,
  rawConfig: ShadowVadConfig,
): AutoShadowStep {
  const config = sanitizeVadConfig(rawConfig)

  switch (event.type) {
    case 'sync': {
      if (event.unit < 0) return NOTHING(IDLE_AUTO_SHADOW)
      /**
       * 还是同一句、而且已经在监听（或已超时 / 已交给用户）→ 原样不动。
       *
       * 这条是 `sync` 能被无脑反复调用的前提：每个 tick 都会 sync 一次，
       * 不做这个判断的话 `since` 每 200ms 重置一次，超时永远不会到。
       * 超时之后也保持 `timed_out`，否则会立刻重新开始等，"不再等了"就成了空话。
       */
      if (state.unit === event.unit && state.phase !== 'idle') return NOTHING(state)
      /**
       * 走到这里一定是**新的一次跟读**：换了一句，或者回到同一句但上一刻
       * 根本没在听（phase 是 idle——「重复本句」播完又停下、关了再开）。
       */
      return {
        state: { phase: 'wait_speech', since: event.at, unit: event.unit, heard: false },
        action: null,
        newPass: true,
      }
    }

    case 'speech-start': {
      // 没在监听时来的事件一律丢掉——上一句的尾巴不能算进这一句
      if (!isListening(state)) return NOTHING(state)
      return NOTHING({ ...state, phase: 'speaking', since: event.at })
    }

    case 'speech-end': {
      // 只有"正在听"才谈得上说完了。silence 里再来一次 end 是引擎抖动，忽略
      if (state.phase !== 'speaking') return NOTHING(state)
      // silenceMs 钳到下限时倒计时是 0：不能干等下一个 tick，那会平白多出最多一个轮询周期的延迟
      if (vadSilenceCountdownMs(config.silenceMs) <= 0) return DONE
      return NOTHING({ ...state, phase: 'silence', since: event.at, heard: true })
    }

    case 'misfire': {
      /**
       * 引擎判定"这段太短，不算说话"（咳嗽、鼠标点击、椅子响）。
       *   · 这一遍还没说过话 → 回到等开口，并且**把等待时钟拨回零**——用户刚才确实发出了点动静，
       *     说明人在电脑前，这时候按原时钟把他判超时是冤枉的；
       *   · 已经说过一段了 → 回到倒计时（重新数），见 `heard` 的注释。
       */
      if (!isListening(state)) return NOTHING(state)
      return NOTHING({ ...state, phase: state.heard ? 'silence' : 'wait_speech', since: event.at })
    }

    case 'takeover': {
      if (state.phase === 'idle' || state.unit < 0) return NOTHING(state)
      return NOTHING({ ...state, phase: 'standby', since: event.at })
    }

    case 'tick': {
      if (state.phase === 'wait_speech') {
        if (event.at - state.since < config.speechTimeoutMs) return NOTHING(state)
        // 不无限等下去：人走开了就关麦，别让应用看起来卡死（TDD §3.2 超时兜底）
        return NOTHING({ ...state, phase: 'timed_out', since: event.at })
      }
      if (state.phase === 'silence') {
        if (event.at - state.since < vadSilenceCountdownMs(config.silenceMs)) return NOTHING(state)
        return DONE
      }
      return NOTHING(state)
    }
  }
}
