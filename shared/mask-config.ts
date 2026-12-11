import type { MaskConfig, MaskMode } from './types'

/**
 * 字幕遮盖的设置（v2-M2 §4B.1）——默认值、可选项、清洗。
 *
 * 主进程（落库时钳制）和渲染进程（控件选项）共用这一份，
 * 理由同 shadow-config：两边各写一套的话，
 * 界面上选了 50%、库里存的是别的值，谁都发现不了。
 */

export const MASK_MODES = ['none', 'all', 'reveal'] as const

export const MASK_MODE_LABEL: Record<MaskMode, string> = {
  none: '不遮盖',
  all: '始终遮盖',
  reveal: '边听边揭',
}

/**
 * 两档比例（§4B.1，Xixi 举例的两档）。
 * 0% 由「不遮盖」那个按钮承担，不放进比例里——
 * 否则"模式选了始终遮盖、比例选了 0%"是个自相矛盾的组合。
 * 以后想加 25% / 75% 只改这一个常量。
 */
export const MASK_RATIOS = [50, 100] as const

/** 界面上不写百分比（设计稿 PopMask）：「一半」「全部」比 50% / 100% 少一步换算 */
export const MASK_RATIO_LABEL: Record<(typeof MASK_RATIOS)[number], string> = {
  50: '一半',
  100: '全部',
}

export const DEFAULT_MASK_CONFIG: MaskConfig = {
  // 默认不遮盖：遮盖是练听力时主动开的，不该是打开应用就看不见字幕
  mode: 'none',
  ratio: 100,
}

function isMaskMode(raw: unknown): raw is MaskMode {
  return typeof raw === 'string' && (MASK_MODES as readonly string[]).includes(raw)
}

/**
 * 任何来路不明的输入（数据库、IPC）进来之前都要过这一道。
 *
 * ⚠️ 不能直接 `Number(raw)`：`Number(null)` 和 `Number('')` 都是 **0**，
 * 于是"这个键从没存过"会被当成"用户选了 0%"。shared/shadow-config.ts
 * 已经踩过这个坑——这里不是照抄，是同一条规则的同一种写法。
 */
export function sanitizeMaskConfig(raw: Partial<Record<keyof MaskConfig, unknown>>): MaskConfig {
  const mode = isMaskMode(raw.mode) ? raw.mode : DEFAULT_MASK_CONFIG.mode

  const rawRatio = raw.ratio
  if (rawRatio === null || rawRatio === undefined || rawRatio === '') {
    return { mode, ratio: DEFAULT_MASK_CONFIG.ratio }
  }
  const n = Number(rawRatio)
  // 不在那两档里的一律回默认，不做"最接近的那一档"——
  // 脏值被悄悄吸附到一个合法值，比回默认更难查
  const ratio = (MASK_RATIOS as readonly number[]).includes(n) ? n : DEFAULT_MASK_CONFIG.ratio

  return { mode, ratio }
}
