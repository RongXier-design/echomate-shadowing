import type { ReviewPace, VocabEntry } from './types'

/**
 * 复习相关的纯逻辑。主进程和渲染进程共用——
 * 两边各写一套的话，界面上说"3 天后"、排程按 5 天算，谁都发现不了。
 */

/**
 * 界面上的三档评分。
 *
 * 刻意不让用户直接选 SM-2 的 0~5：那是算法的内部刻度，
 * 让人在"4 分还是 5 分"之间纠结，纠结出来的分数也不会更准。
 * 三档对应的是三种真实的记忆状态。
 */
export const REVIEW_GRADES = ['forgot', 'vague', 'known'] as const

/**
 * 三档 → SM-2 的 0~5。
 *
 * ⚠️ 分界线在 3：SM-2 里 < 3 才算"忘了"（重置进度、记一次失误）。
 * 「模糊」是"想起来了但费劲"，**必须** >= 3，否则间隔永远涨不上去，
 * 复习会一直在原地打转——而且这事在界面上完全看不出来。
 */
export const GRADE_SCORE = {
  forgot: 1,
  vague: 3,
  known: 5,
} as const satisfies Record<(typeof REVIEW_GRADES)[number], number>

export const GRADE_LABEL = {
  forgot: '忘了',
  vague: '模糊',
  known: '认识',
} as const satisfies Record<(typeof REVIEW_GRADES)[number], string>

/**
 * 节奏系数，乘在 SM-2 算出来的间隔上。
 *
 * ⚠️ 只influence **下次到期时间**，不写回 state.intervalDays——
 * 写回去会让缩放在每一轮上复利叠加，改回 auto 也回不来了。
 * 记忆曲线本身始终是那条曲线，用户只是选择比它更紧或更松。
 */
export const PACE_FACTOR = {
  intensive: 0.5,
  auto: 1,
  relaxed: 1.8,
} as const satisfies Record<ReviewPace, number>

export const PACE_LABEL = {
  intensive: '加强',
  auto: '按记忆曲线',
  relaxed: '轻松',
} as const satisfies Record<ReviewPace, string>

export const DEFAULT_REVIEW_CONFIG = {
  pace: 'auto' as ReviewPace,
  /** 一天最多推这么多条。队列积压时一次弹出两百条只会让人直接关掉 */
  dailyLimit: 30,
}

export function isReviewPace(v: unknown): v is ReviewPace {
  return v === 'intensive' || v === 'auto' || v === 'relaxed'
}

/** 脏数据（手改过设置表、旧版本留下的值）一律回落到默认 */
export function paceOf(v: unknown): ReviewPace {
  return isReviewPace(v) ? v : DEFAULT_REVIEW_CONFIG.pace
}

const DAY_MS = 24 * 60 * 60 * 1000

/**
 * 下次复习时间的人话说法。
 *
 * 按**跨过几个自然日**算，不是按 24 小时整除：晚上 11 点复习完、
 * 间隔 1 天，用户想知道的是"明天"，不是"0 天后"。
 */
export function describeDue(dueAt: number, now: number): string {
  if (dueAt <= now) return '已到期'

  const startOfToday = new Date(now).setHours(0, 0, 0, 0)
  const days = Math.floor((dueAt - startOfToday) / DAY_MS)

  if (days <= 0) return '今天'
  return `${days} 天后`
}

/**
 * 生词本搜索。
 *
 * 搜的范围刻意放宽到**释义和原句**，不只是词条本身：
 * "想得起中文、想不起英文"和"只记得在哪句话里见过"是查生词本最常见的两种情形，
 * 只匹配 term 的话这两种都搜不到。
 *
 * ## ⚠️ 两条路，不是一条（v2.1-M3-5）
 *
 * 优先用存下来的 `searchText`（词条 + 原句 + **词典中文释义** + 讲解全文，
 * 见 `shared/vocab-search.ts`）。v2.1 的卡片里 `senses` / `expressions` 都是空的
 * ——词典内容可重新推导、刻意不存——所以下面那段老 haystack 对新卡片
 * 只剩词条和原句，中文释义一个字都搜不到。
 *
 * `searchText` 为 null（老库刚补上这一列、启动回填还没跑到）时**退回老逻辑**，
 * 不是直接判不匹配：判不匹配的表现是"生词本突然什么都搜不出来"，
 * 而退回去的代价只是这一行搜不到中文释义。
 */
export function matchesQuery(entry: VocabEntry, query: string): boolean {
  const q = query.trim().toLowerCase()
  if (!q) return true

  if (entry.searchText) return entry.searchText.toLowerCase().includes(q)

  const haystack = [
    entry.term,
    entry.card.context ?? '',
    ...entry.card.senses.flatMap((s) => [s.zh, s.example]),
    ...entry.card.expressions.map((x) => x.text),
    entry.card.sentence?.translation ?? '',
  ]
    .join('\n')
    .toLowerCase()

  return haystack.includes(q)
}
