/**
 * 今日目标的默认值、档位与清洗（v2-M3 §5.4）。
 *
 * 主进程（落库时钳制）和渲染进程（弹层里的档位）共用这一份，
 * 理由同 shadow-config / mask-config：两边各写一套的话，
 * 界面上选了 30 分钟、库里存的是别的值，谁都发现不了。
 */

/** 弹层里给的档位（分钟）。§5.4：只给档位，不做自由输入 */
export const STUDY_GOAL_OPTIONS_MIN = [20, 30, 45, 60] as const

/** 不设目标：只显示今天累计，不提醒（§5.1） */
export const DEFAULT_STUDY_GOAL_MS = 0

/**
 * 目标上限一天。一天本来就只有 24 小时，再大的值只能是脏数据，
 * 而一个 NaN 或天文数字的目标会让"已学 / 目标"那一行显示成乱码。
 */
export const STUDY_GOAL_MAX_MS = 24 * 60 * 60 * 1000

/**
 * 任何来路不明的输入（数据库、IPC）进来之前都要过这一道。
 *
 * ⚠️ 不能直接 `Number(raw)`：`Number(null)` 和 `Number('')` 都是 **0**——
 * 这里恰好 0 就是"不设目标"，所以不会出错，但同一个坑在
 * shared/mask-config.ts 里是会出错的，这里保持同一种写法。
 *
 * **刻意不吸附到 STUDY_GOAL_OPTIONS_MIN 那几档**：通道收的是毫秒、
 * 界面只给档位，两件事分开。E2E 要能设一个很小的目标（两秒）来验到点提醒，
 * 吸附到最近一档的话那条用例就得真等 20 分钟；以后加 15 / 90 分钟档
 * 也不用动这个函数。
 */
export function sanitizeStudyGoalMs(raw: unknown): number {
  if (raw === null || raw === undefined || raw === '') return DEFAULT_STUDY_GOAL_MS

  const n = Number(raw)
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_STUDY_GOAL_MS

  return Math.min(Math.floor(n), STUDY_GOAL_MAX_MS)
}
