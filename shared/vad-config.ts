import type { ShadowVadConfig } from './types'

/**
 * VAD 自动跟读的参数（v1 TDD §3.4，v2.3 加回来）——默认值、上下限、清洗，
 * 以及到 `@ricky0123/vad-web` 那几个旋钮的**唯一一处**映射。
 *
 * 主进程（落库时钳制）和渲染进程（滑块上下限、建 MicVAD）共用这一份。
 * 两边各写一套的话，界面显示 3000ms、实际按 1500ms 跑，谁都发现不了——
 * 这个坑 shared/shadow-config.ts 已经替我们踩过一次。
 */

/**
 * **vad-web 自己的宽限期，固定常量，不给用户调。**
 *
 * `redemptionMs` 的含义是："概率掉到静音阈值以下之后，再等这么久才认定
 * 说完了"。它和我们自己的 `silenceMs` 是同一件事的两层，**会叠加**：
 * 用户停嘴 → 等 redemptionMs → `onSpeechEnd` → 等倒计时 → 自动续播。
 *
 * 所以这里必须选一个立场，否则 silenceMs 这个旋钮的读数是假的：
 *   · 用库的默认值 1400ms，那么 silenceMs 调到 1000 也要等 2.4 秒；
 *   · 把判定权收回自己手里，库只负责"盖住词与词之间的自然停顿"。
 * 取后者。400ms 的依据：BACKLOG #16 实测断点处停顿中位数 260ms，
 * 400 能盖住绝大多数连读里的小空隙，又远小于 silenceMs 的默认值，
 * 于是"还在说 / 说完了"的判定权留在我们自己的状态机里——**看得见、测得到**。
 *
 * ⚠️ 隐含约束：`VAD_LIMITS.silenceMs.min >= VAD_REDEMPTION_MS`。
 * 破了的话倒计时会被钳成 0，旋钮在下半程完全失效而界面毫无迹象。
 * 这条有测试钉着（tests/unit/vad-config.test.ts）。
 */
export const VAD_REDEMPTION_MS = 400

/**
 * 多短的"说话"算误触发，直接丢弃。
 *
 * 保持 vad-web 的默认值 400ms：M4 真机上"键盘声不会误触发"靠的就是它
 * （敲键盘是几十毫秒的脉冲，够不着这个门槛）。调小它等于把那次验证作废。
 */
export const VAD_MIN_SPEECH_MS = 400

export const DEFAULT_VAD_CONFIG: ShadowVadConfig = {
  // 默认关：开着就要请求麦克风权限，这种事必须用户自己点
  enabled: false,
  /**
   * 1000ms —— M4 真机实测"停下说话到判定说话结束"约 1 秒时的手感。
   * 扣掉上面的宽限期，真正由我们数的倒计时是 600ms。
   */
  silenceMs: 1000,
  /**
   * 8000ms —— 等用户开口的上限。
   *
   * 怎么定的：跟读一句话花的时间和原句本身相当，而断句单元的时长中位数在
   * 3~5 秒（v1 §2.2c 的五个视频复核）。用户要先听完、反应、再开口，
   * 8 秒足够从容；再长就不是"还没开口"而是"人不在电脑前了"——
   * 那时候继续等只会让应用停在那儿等一个永远不会来的跟读（BACKLOG #14 的同一条理由）。
   * 宁可偏短：超时的代价只是"退回手动、按一下空格"，而等太久的代价是应用看起来卡死了。
   */
  speechTimeoutMs: 8000,
  /** 50 → positiveSpeechThreshold 0.30，正好是 vad-web 的默认值 */
  sensitivity: 50,
}

/**
 * 界面上「− 数值 +」每按一下走多少、主进程钳制脏数据——同一份。
 * （v2.1 是滑块；v2.3 换成和跟读按钮同一种样子的加减按钮，灵敏度一步从 5 改成 10，免得要按二十下。）
 */
export const VAD_LIMITS = {
  silenceMs: { min: 400, max: 3000, step: 100 },
  speechTimeoutMs: { min: 3000, max: 30_000, step: 1000 },
  sensitivity: { min: 0, max: 100, step: 10 },
} as const satisfies Record<VadKnob, { min: number; max: number; step: number }>

export const VAD_LABEL = {
  silenceMs: '静多久算读完',
  // v2.1 叫「等你开口最多等」；v2.3 放进跟读区那一行，最窄的窗口里要和另外三格排在一行，少一个字
  speechTimeoutMs: '最多等你开口',
  sensitivity: '灵敏度',
} as const satisfies Record<VadKnob, string>

/** 数值型旋钮（enabled 是开关，不走钳制那条路） */
export type VadKnob = Exclude<keyof ShadowVadConfig, 'enabled'>

const KNOBS: VadKnob[] = ['silenceMs', 'speechTimeoutMs', 'sensitivity']

function clamp(raw: unknown, field: VadKnob): number {
  // 和 shadow-config 同一个理由：Number(null) 和 Number('') 都是 0，
  // "这个键根本没存过"会被当成"用户填了 0"，钳到下限。
  if (raw === null || raw === undefined || raw === '') return DEFAULT_VAD_CONFIG[field]

  const n = Number(raw)
  if (!Number.isFinite(n)) return DEFAULT_VAD_CONFIG[field]

  const { min, max } = VAD_LIMITS[field]
  return Math.min(max, Math.max(min, Math.round(n)))
}

/**
 * settings 表里存的是字符串，'0' / 'false' 都得当成关。
 * 直接 Boolean('false') 是 **true**——这种"配置怎么关不掉"的问题最难查。
 */
function toBool(raw: unknown, fallback: boolean): boolean {
  if (typeof raw === 'boolean') return raw
  if (raw === null || raw === undefined || raw === '') return fallback
  const s = String(raw).trim().toLowerCase()
  if (s === '1' || s === 'true') return true
  if (s === '0' || s === 'false') return false
  return fallback
}

/** 任何来路不明的输入（数据库、IPC、旧版本残留）进到 VAD 之前都要过这一道 */
export function sanitizeVadConfig(raw: Partial<Record<keyof ShadowVadConfig, unknown>>): ShadowVadConfig {
  return {
    enabled: toBool(raw.enabled, DEFAULT_VAD_CONFIG.enabled),
    silenceMs: clamp(raw.silenceMs, 'silenceMs'),
    speechTimeoutMs: clamp(raw.speechTimeoutMs, 'speechTimeoutMs'),
    sensitivity: clamp(raw.sensitivity, 'sensitivity'),
  }
}

export function isDefaultVadConfig(c: ShadowVadConfig): boolean {
  const a = sanitizeVadConfig(c)
  return KNOBS.every((k) => a[k] === DEFAULT_VAD_CONFIG[k])
}

/**
 * 我们自己要数的静音倒计时。
 *
 * `silenceMs` 对用户的承诺是"停嘴到续播一共这么久"，而这段时间里前
 * `VAD_REDEMPTION_MS` 已经被 vad-web 花掉了（它得先确认真的停了）。
 * 不扣掉就是把同一段静音数两遍，实际等待恒比读数多 0.4 秒。
 */
export function vadSilenceCountdownMs(silenceMs: number): number {
  return Math.max(0, silenceMs - VAD_REDEMPTION_MS)
}

/** 传给 `MicVAD.new` 的判定参数。灵敏度到阈值的映射只有这一处 */
export interface VadEngineOptions {
  positiveSpeechThreshold: number
  negativeSpeechThreshold: number
  redemptionMs: number
  minSpeechMs: number
}

/** 最不灵敏：得很确定是人声才算。再高就连正常音量说话都漏 */
const POSITIVE_AT_MIN_SENSITIVITY = 0.5
/** 最灵敏：轻声也算。再低就开始把呼吸和空调声当成人声 */
const POSITIVE_AT_MAX_SENSITIVITY = 0.1

export function toVadEngineOptions(config: ShadowVadConfig): VadEngineOptions {
  const c = sanitizeVadConfig(config)
  const t = c.sensitivity / VAD_LIMITS.sensitivity.max

  const positive = round2(
    POSITIVE_AT_MIN_SENSITIVITY + (POSITIVE_AT_MAX_SENSITIVITY - POSITIVE_AT_MIN_SENSITIVITY) * t,
  )

  return {
    positiveSpeechThreshold: positive,
    // Silero 作者历来把"静音阈值"定在比"人声阈值"低 0.15 —— 照抄，
    // 两者相等会让概率在阈值附近抖动时疯狂 start/end。下限 0.05 防止贴到 0。
    negativeSpeechThreshold: Math.max(0.05, round2(positive - 0.15)),
    redemptionMs: VAD_REDEMPTION_MS,
    minSpeechMs: VAD_MIN_SPEECH_MS,
  }
}

function round2(n: number): number {
  return Math.round(n * 100) / 100
}

/**
 * 「−」/「+」按一下之后的值。到头了就停在头上（按钮同时变灰，见 `vadKnobAtLimit`）。
 *
 * 先按步长对齐再走：库里存着的可能是 v2.1 滑块留下的、不在步长上的值（灵敏度 55），
 * 直接加 10 会一路停在 65、75……永远回不到 50 这个默认值上。
 */
export function stepVadKnob(value: number, knob: VadKnob, dir: 1 | -1): number {
  const { min, max, step } = VAD_LIMITS[knob]
  const k = (value - min) / step
  // 在步长上：走一步；不在：先走到这个方向上最近的那一格
  const target = Number.isInteger(k) ? k + dir : dir > 0 ? Math.ceil(k) : Math.floor(k)
  return Math.min(max, Math.max(min, min + target * step))
}

/** 这个方向上还能不能再按 */
export function vadKnobAtLimit(value: number, knob: VadKnob, dir: 1 | -1): boolean {
  const { min, max } = VAD_LIMITS[knob]
  return dir > 0 ? value >= max : value <= min
}

/** 界面上显示的那个数：「1.0 秒」「8 秒」「50」 */
export function formatVadKnob(knob: VadKnob, value: number): string {
  if (knob === 'silenceMs') return `${(value / 1000).toFixed(1)} 秒`
  if (knob === 'speechTimeoutMs') return `${Math.round(value / 1000)} 秒`
  return String(value)
}
