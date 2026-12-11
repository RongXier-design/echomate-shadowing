import { shouldPauseForUnit } from './shadow'
import type { PlayOptions, ShadowUnit } from './types'

/**
 * 播放选项（跟读控制的「播放选项」浮层：单句循环 / 每句播完停下 / 速度）——
 * 默认值、清洗，以及两个开关怎么决定"句末做什么、继续去哪儿"。
 *
 * 两个开关是**正交**的，各管一件事：
 *   · `pauseAtEnd` —— 句末要不要停下等用户；
 *   · `loop`       —— 这一句之后接的是"还是这一句"还是"下一句"。
 * 四种组合全由下面两个纯函数推出来，播放器和界面都只问它们——
 * 判断散在各处的话，迟早出现"状态行说会停、实际没停"。
 *
 * 主进程（落库时清洗）和渲染进程共用这一份，理由同 mask-config / record-config。
 */

/** 分段选择里的三档速度。原生齿轮里选了别的值时，三档一个都不选中 */
export const PLAY_RATES = [0.75, 1, 1.25] as const

export const DEFAULT_PLAY_OPTIONS: PlayOptions = {
  loop: false,
  // 默认开：影子跟读就是每句停下来等你读
  pauseAtEnd: true,
  rate: 1,
}

/** 这个速度是不是三档之一（原生控件还能选 0.25 / 1.5 / 2 这些） */
export function isPlayRate(rate: number): boolean {
  return (PLAY_RATES as readonly number[]).includes(rate)
}

/**
 * 开关落库是 '1' / '0'，走 IPC 是布尔。别的值（没存过、空串、手改的 'abc'）一律回默认——
 * 不能用 `Boolean(raw)`：`'0'` 是真值，关着的开关读回来会变成开。
 */
function sanitizeFlag(raw: unknown, fallback: boolean): boolean {
  if (raw === true || raw === '1') return true
  if (raw === false || raw === '0') return false
  return fallback
}

/** 任何来路不明的输入（数据库、IPC）进来之前都要过这一道。老数据没有这几个键时取默认值 */
export function sanitizePlayOptions(raw: Partial<Record<keyof PlayOptions, unknown>>): PlayOptions {
  const rawRate = raw.rate
  // 不能直接 Number(raw)：Number(null) 和 Number('') 都是 0（同 shadow-config 踩过的坑）
  const n = rawRate === null || rawRate === undefined || rawRate === '' ? NaN : Number(rawRate)
  return {
    loop: sanitizeFlag(raw.loop, DEFAULT_PLAY_OPTIONS.loop),
    pauseAtEnd: sanitizeFlag(raw.pauseAtEnd, DEFAULT_PLAY_OPTIONS.pauseAtEnd),
    // 不在三档里的回默认，不吸附到最近的一档：存下来的只可能是分段选择点出来的值
    rate: isPlayRate(n) ? n : DEFAULT_PLAY_OPTIONS.rate,
  }
}

/** 播到句末时做什么 */
export type UnitEndAction =
  /** 停下等用户（可以录音、回听） */
  | 'pause'
  /** 从这一句句首重播 */
  | 'replay'
  /** 不停，接着播下一句 */
  | 'advance'

/**
 * 播到这一句末尾了，接下来做什么。
 *
 * 循环开着时，这一句按**用户主动选中的**算：他要反复练的就是它，
 * 哪怕是按规则会跳过的两字附和、非语音——否则循环会从这种句子上自己滑走。
 * 不停的那些单元的既有规则（`shouldPauseForUnit`）原样保留，只在循环关着时起作用。
 */
export function unitEndAction(
  options: Pick<PlayOptions, 'loop' | 'pauseAtEnd'>,
  unit: ShadowUnit | undefined,
  userChosen = false,
): UnitEndAction {
  // 没有这一句：只能往下走，重播一个不存在的句子会卡死
  if (!unit) return 'advance'
  if (options.pauseAtEnd && shouldPauseForUnit(unit, userChosen || options.loop)) return 'pause'
  return options.loop ? 'replay' : 'advance'
}

/** 「继续」/ 空格接的是哪一句：循环开着是这一句再来一遍，否则下一句。和停不停无关 */
export function continueTarget(options: Pick<PlayOptions, 'loop'>): 'same' | 'next' {
  return options.loop ? 'same' : 'next'
}

/**
 * 我们刚跳到这一句句首，现在读到的位置能不能拿来判句末了。
 *
 * 跳转落定之前读到的还是跳之前的旧位置（重播同一句时就在句末之外），拿它判句末
 * 会每一跳再停一次 / 再跳一次。所以要等到下面任意一条成立：
 *   · 位置已经在这一句里面 —— 亲眼看到落定了；
 *   · 跳完之后过去的时间按当前速度已经够播完这一句 —— 这时在句末之外是**正常的**，
 *     不是旧位置。短句（时长不超过一跳轮询走过的量，比如 2× 下 400ms 的 "Okay."）
 *     落定之后第一次读到就已经过了句末，只认上一条的话永远等不到。
 * 第二条在跳转还没落定时也可能成立（播放器跳得比这一句还慢）：代价只是多发一次
 * 同样的指令，下一跳自己纠正；反过来漏判的代价是整句的句末被放过去。
 */
export function jumpSettled(
  unit: Pick<ShadowUnit, 'startMs' | 'endMs'>,
  currentMs: number,
  sinceJumpMs: number,
  rate: number,
): boolean {
  if (currentMs < unit.endMs) return true
  const speed = Number.isFinite(rate) && rate > 0 ? rate : 1
  return sinceJumpMs * speed >= unit.endMs - unit.startMs
}
