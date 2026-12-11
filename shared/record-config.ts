import type { RecordConfig } from './types'

/**
 * 跟读录音的设置（v2-M4 §6.1 / §6.7）——默认值、档位、清洗。
 *
 * 主进程（落库时钳制、判上限）和渲染进程（设置页的档位按钮）共用这一份。
 * 两边各写一套的话，界面显示 500MB、主进程按别的数判，到顶时的提示
 * 和实际行为对不上——而这种不一致只会在用户真的录满时才暴露。
 */

const MB = 1024 * 1024

/**
 * 上限的四个档位（§6.7）。`0 = 不限`。
 *
 * 为什么是档位而不是滑块：这个数用户无法凭感觉判断好坏（"我该给 370MB 还是
 * 420MB？"），而四个数量级分明的档位是能判断的。顺序照界面从小到大排，
 * `0` 放最后——它是"关掉这个限制"，不是"最大的那一档"。
 */
export const RECORD_MAX_BYTES_OPTIONS = [100 * MB, 500 * MB, 1024 * MB, 0] as const

/** 档位上的中文名。界面和提示条共用，避免两处各写一套换算 */
export const RECORD_MAX_BYTES_LABEL: Record<number, string> = {
  [100 * MB]: '100 MB',
  [500 * MB]: '500 MB',
  [1024 * MB]: '1 GB',
  0: '不限',
}

export const DEFAULT_RECORD_CONFIG: RecordConfig = {
  /**
   * 500MB —— 按 §6.4 的实测体积，WAV 约 32KB/秒，一句 5 秒约 160KB，
   * 500MB 大约是 3000 句跟读。足够练很久，又不至于某天发现应用悄悄吃了几个 G。
   */
  maxBytes: 500 * MB,
}

/**
 * 上限一律吸附到**档位上的某一个值**。
 *
 * 为什么不是简单钳制：这个值只有四个合法取值，界面也只画四个按钮。
 * 让一个 370MB 活下来的话，四个按钮**没有一个是选中态**——用户看到的是
 * "我明明设过上限，但这里一个都没亮"，而且怎么点都回不到那个状态。
 *
 * 脏值（没存过 / 空串 / 'abc' / NaN / 负数）回默认 500MB，而不是回 0：
 * 回 0 的后果是"不限"——把一个坏数据静默地读成"随便存吧"，
 * 正好是这个设置存在的理由的反面。
 */
export function sanitizeRecordMaxBytes(raw: unknown): number {
  if (raw === null || raw === undefined || raw === '') return DEFAULT_RECORD_CONFIG.maxBytes

  const n = Number(raw)
  if (!Number.isFinite(n) || n < 0) return DEFAULT_RECORD_CONFIG.maxBytes
  // 0 是一个**明确的档位**（不限），不能被下面的"最近档位"逻辑挪走
  if (n === 0) return 0

  const gears = RECORD_MAX_BYTES_OPTIONS.filter((v) => v > 0)
  // 超过最大档位 = 用户想要的是"不限"以外的最宽一档，给最大的那个；
  // 其余吸附到最近的档位（相同距离时取较小的那个，宁可紧一点）
  let best = gears[0]
  for (const gear of gears) {
    if (Math.abs(gear - n) < Math.abs(best - n)) best = gear
  }
  return best
}

/** 任何来路不明的输入（数据库、IPC、旧版本残留）进到录音之前都要过这一道 */
export function sanitizeRecordConfig(
  raw: Partial<Record<keyof RecordConfig, unknown>>,
): RecordConfig {
  return {
    maxBytes: sanitizeRecordMaxBytes(raw.maxBytes),
  }
}

/**
 * 录音空间满了没有（§6.7）。
 *
 * ⚠️ **"停止保存"这个状态不单独存**（2026-10-16 Xixi 定的第 3 条）：
 * 它就是这个函数。存一个布尔的话，它和"已用 / 上限"这两个数迟早会对不上——
 * 启动时、用户改小上限时、清理完之后都得有人记得去改它，漏一处的后果是
 * "界面说还在录，其实每一句都被拒"或者反过来"清理完了还是不录"。
 *
 * 主进程拿它判拒、渲染进程拿它弹提示条和徽标，**同一个函数**：
 * 两边各写一套的话，用户看到的是"录音标记好好的，但什么都没存下来"。
 *
 * `≥` 不是 `>`：上限是"最多占这么多"，正好占满就该停。
 * `maxBytes === 0` 是「不限」——永不满，永不提示（§6.7 最后一条）。
 */
export function isRecordFull(usage: { bytes: number; maxBytes: number }): boolean {
  return usage.maxBytes > 0 && usage.bytes >= usage.maxBytes
}

/**
 * 占用多少，说人话。
 *
 * 这一句会出现在三个地方（设置页、提示条、跟读栏的徽标），所以只写一次：
 * 三处各写一套的话，同一个 523MB 会被显示成 523MB / 0.51GB / 512MB 三个数，
 * 用户会以为自己看错了。
 */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 MB'
  if (bytes < MB) return `${Math.max(1, Math.round(bytes / 1024))} KB`
  if (bytes < 1024 * MB) return `${Math.round(bytes / MB)} MB`
  return `${(bytes / (1024 * MB)).toFixed(1)} GB`
}
