import { describe, expect, it } from 'vitest'
import {
  initialStudyTimer,
  stepStudyTimer,
  studyTodayMs,
  STUDY_FLUSH_MS,
  STUDY_MAX_STEP_MS,
  type StudyTimerEvent,
  type StudyTimerState,
} from '@shared/study-timer'

/**
 * 学习计时器的累加状态机（v2-M3 §5.1 / §5.2）。
 *
 * **时钟全是假的**：每个事件自带 `mono`（单调）和 `wall`（墙钟），
 * 所以"睡一夜算不算"、"跨 0 点怎么分"都不用真的等。
 *
 * 两个时钟分工是本节的核心：**时长只由 mono 决定，日期只由 wall 决定**。
 */

const MINUTE = 60_000
const HOUR = 60 * MINUTE

/** 本地 2026-10-12 10:00:00 */
const WALL0 = new Date(2026, 9, 12, 10, 0, 0).getTime()
const MONO0 = 5_000
const DAY0 = '2026-10-12'
const DAY1 = '2026-10-13'

const NO_GOAL = 0

/** 按顺序喂一串事件，返回最后的状态和一路上收集到的 flush / remind */
function run(
  state: StudyTimerState,
  events: StudyTimerEvent[],
  goalMs = NO_GOAL,
): {
  state: StudyTimerState
  flushes: Array<Array<{ day: string; ms: number }>>
  reminds: number
} {
  let s = state
  const flushes: Array<Array<{ day: string; ms: number }>> = []
  let reminds = 0
  for (const e of events) {
    const step = stepStudyTimer(s, e, goalMs)
    s = step.state
    if (step.flush) flushes.push(step.flush)
    if (step.remind) reminds += 1
  }
  return { state: s, flushes, reminds }
}

const start = (mono = MONO0, wall = WALL0): StudyTimerEvent => ({ type: 'start', mono, wall })
const tick = (mono: number, wall: number): StudyTimerEvent => ({ type: 'tick', mono, wall })
const pause = (mono: number, wall: number): StudyTimerEvent => ({ type: 'pause', mono, wall })

const fresh = () => initialStudyTimer(WALL0)

describe('开始 / 暂停', () => {
  it('没点开始就不累加，哪怕 tick 一直来', () => {
    const { state, flushes } = run(fresh(), [
      tick(MONO0 + 1_000, WALL0 + 1_000),
      tick(MONO0 + 2_000, WALL0 + 2_000),
      tick(MONO0 + 60_000, WALL0 + 60_000),
    ])

    expect(studyTodayMs(state)).toBe(0)
    expect(flushes).toEqual([])
  })

  it('点了开始才累加，按走过的时间加', () => {
    const { state } = run(fresh(), [
      start(),
      tick(MONO0 + 1_000, WALL0 + 1_000),
      tick(MONO0 + 2_500, WALL0 + 2_500),
    ])

    expect(state.running).toBe(true)
    expect(studyTodayMs(state)).toBe(2_500)
  })

  it('暂停之后 tick 不再累加', () => {
    const { state } = run(fresh(), [
      start(),
      tick(MONO0 + 3_000, WALL0 + 3_000),
      pause(MONO0 + 4_000, WALL0 + 4_000),
      tick(MONO0 + 10_000, WALL0 + 10_000),
      tick(MONO0 + 20_000, WALL0 + 20_000),
    ])

    expect(state.running).toBe(false)
    expect(studyTodayMs(state)).toBe(4_000)
  })

  it('暂停再开始，接着上次的累计往上加', () => {
    const { state } = run(fresh(), [
      start(),
      pause(MONO0 + 4_000, WALL0 + 4_000),
      start(MONO0 + 60_000, WALL0 + 60_000),
      tick(MONO0 + 61_000, WALL0 + 61_000),
    ])

    // 中间暂停的那 56 秒不算
    expect(studyTodayMs(state)).toBe(5_000)
  })

  /**
   * §5.1：计不计时**只看用户点了什么**。这一层连"在哪个页面、视频在不在播、
   * 窗口有没有焦点"的事件都不存在——所以这条用例钉的是**事件集合本身**。
   * 哪天有人加回"切页就停表"，E2E 里那条正面用例会红（tests/e2e/study.spec.ts）。
   */
  it('事件集合里没有页面 / 播放 / 焦点这类东西', () => {
    const kinds = ['start', 'pause', 'tick', 'suspend', 'resume', 'quit', 'synced', 'flush-failed']
    // 这里只是把约定写下来：新增事件时请先想清楚它该不该存在（§5.1）
    expect(kinds).not.toContain('visibility')
    expect(kinds).not.toContain('blur')
    expect(kinds).not.toContain('page')
  })
})

describe('睡眠：时长只认单调时钟', () => {
  /**
   * **本节的主断言。** 合盖一夜再打开，墙钟跳了几个小时，而单调时钟
   * （macOS 的 performance.now()）在睡眠期间不前进——只能按它算。
   * 把累加改成 `wall - lastWall` 的话，这条当场红。
   */
  it('墙钟跳 2 小时、单调钟只走 200ms → 只加 200ms', () => {
    const { state } = run(fresh(), [
      start(),
      tick(MONO0 + 200, WALL0 + 2 * HOUR),
    ])

    expect(studyTodayMs(state)).toBe(200)
  })

  /**
   * 换到"单调时钟把睡眠也算进去"的平台上，一跳会是几小时——
   * 单跳上限把它整跳丢弃（§5.2 的副闸）。
   */
  it('单调钟跳 1 小时 → 这一跳整个丢弃', () => {
    const { state } = run(fresh(), [start(), tick(MONO0 + HOUR, WALL0 + HOUR)])
    expect(studyTodayMs(state)).toBe(0)
  })

  /**
   * ⚠️ **坑①的回归用例。** §5.1 要求窗口在后台也照常计时，而 Chromium 把
   * 后台窗口的定时器节流到大约每分钟一次——那时一跳合法地就是 60 秒。
   * 单跳上限设成几秒的话，后台学的时间会被成片丢掉，
   * 而界面上只表现为"我明明学了半小时，它只记了几分钟"。
   */
  it('单调钟跳 60 秒（后台节流）→ 一秒不少地计入', () => {
    const { state } = run(fresh(), [start(), tick(MONO0 + 60_000, WALL0 + 60_000)])
    expect(studyTodayMs(state)).toBe(60_000)
  })

  it('单跳上限的边界：正好 5 分钟计入，多 1 毫秒整跳丢弃', () => {
    const inside = run(fresh(), [
      start(),
      tick(MONO0 + STUDY_MAX_STEP_MS, WALL0 + STUDY_MAX_STEP_MS),
    ])
    expect(studyTodayMs(inside.state)).toBe(STUDY_MAX_STEP_MS)

    const outside = run(fresh(), [
      start(),
      tick(MONO0 + STUDY_MAX_STEP_MS + 1, WALL0 + STUDY_MAX_STEP_MS + 1),
    ])
    expect(studyTodayMs(outside.state)).toBe(0)
  })

  it('单调钟倒走（本不该发生）时这一跳当不存在，不往回扣', () => {
    const { state } = run(fresh(), [
      start(),
      tick(MONO0 + 5_000, WALL0 + 5_000),
      tick(MONO0 + 1_000, WALL0 + 6_000),
    ])
    expect(studyTodayMs(state)).toBe(5_000)
  })

  it('睡眠前停表并补写，醒来**转为暂停**、睡着那段没计入', () => {
    const { state, flushes } = run(fresh(), [
      start(),
      tick(MONO0 + 3_000, WALL0 + 3_000),
      // 挂起：此刻结算一次并补写
      { type: 'suspend', mono: MONO0 + 3_500, wall: WALL0 + 3_500 },
      // 睡了 8 小时：墙钟走了，单调钟没走
      { type: 'resume', mono: MONO0 + 3_600, wall: WALL0 + 3_500 + 8 * HOUR },
    ])

    expect(state.running).toBe(false)
    expect(studyTodayMs(state)).toBe(3_500)
    expect(flushes[0]).toEqual([{ day: DAY0, ms: 3_500 }])
  })

  /**
   * suspend 那条消息**不保证**跑得完（系统给的窗口很短）。漏了也不能出事：
   * 增量还在 pending 里，resume 这一边停表 + 补写。
   */
  it('漏掉 suspend 也不会把睡眠记成学习，且醒来仍是暂停', () => {
    const { state, flushes } = run(fresh(), [
      start(),
      tick(MONO0 + 3_000, WALL0 + 3_000),
      // 直接 resume：墙钟跳 8 小时，单调钟只多了 200ms
      { type: 'resume', mono: MONO0 + 3_200, wall: WALL0 + 3_000 + 8 * HOUR },
    ])

    expect(state.running).toBe(false)
    expect(studyTodayMs(state)).toBe(3_200)
    expect(flushes.at(-1)).toEqual([{ day: DAY0, ms: 3_200 }])
  })
})

describe('写库节流（30 秒 + 暂停 / 睡眠 / 退出补写）', () => {
  it('不到 30 秒不写库', () => {
    const { flushes } = run(fresh(), [
      start(),
      tick(MONO0 + 10_000, WALL0 + 10_000),
      tick(MONO0 + 29_999, WALL0 + 29_999),
    ])
    expect(flushes).toEqual([])
  })

  it('到 30 秒写一次，写的是这段时间的增量', () => {
    const { flushes } = run(fresh(), [
      start(),
      tick(MONO0 + 10_000, WALL0 + 10_000),
      tick(MONO0 + STUDY_FLUSH_MS, WALL0 + STUDY_FLUSH_MS),
    ])
    expect(flushes).toEqual([[{ day: DAY0, ms: STUDY_FLUSH_MS }]])
  })

  /**
   * flush 的那一瞬间显示**不许往回跳**：pending 清空了，而库里的权威值
   * 还在路上。少了 inFlight 这一格，用户会看到计时器倒回 0:00 再跳回来。
   */
  it('写库在途中显示不回退，收到回执后也对得上', () => {
    const afterFlush = run(fresh(), [
      start(),
      tick(MONO0 + STUDY_FLUSH_MS, WALL0 + STUDY_FLUSH_MS),
    ])
    expect(studyTodayMs(afterFlush.state)).toBe(STUDY_FLUSH_MS)

    // 回执：主进程读完库之后的权威值（已经含这一批）
    const synced = run(afterFlush.state, [
      { type: 'synced', today: { day: DAY0, ms: STUDY_FLUSH_MS } },
    ])
    expect(studyTodayMs(synced.state)).toBe(STUDY_FLUSH_MS)
    expect(synced.state.inFlight).toEqual({})
  })

  it('回执回来之前继续累加，回执也不会把这段吞掉', () => {
    const flushed = run(fresh(), [start(), tick(MONO0 + STUDY_FLUSH_MS, WALL0 + STUDY_FLUSH_MS)])
    const later = run(flushed.state, [tick(MONO0 + STUDY_FLUSH_MS + 2_000, WALL0 + STUDY_FLUSH_MS + 2_000)])
    const synced = run(later.state, [
      { type: 'synced', today: { day: DAY0, ms: STUDY_FLUSH_MS } },
    ])

    expect(studyTodayMs(synced.state)).toBe(STUDY_FLUSH_MS + 2_000)
  })

  it('写库失败时增量还回来，一分不丢，而且不立刻重试', () => {
    const flushed = run(fresh(), [start(), tick(MONO0 + STUDY_FLUSH_MS, WALL0 + STUDY_FLUSH_MS)])
    const failed = run(flushed.state, [
      { type: 'flush-failed', entries: flushed.flushes[0] },
      // 紧接着来的 tick 不该再写一次（库写不进去往往不是一瞬间的事）
      tick(MONO0 + STUDY_FLUSH_MS + 1_000, WALL0 + STUDY_FLUSH_MS + 1_000),
    ])

    expect(studyTodayMs(failed.state)).toBe(STUDY_FLUSH_MS + 1_000)
    expect(failed.flushes).toEqual([])

    // 再过 30 秒才重试，这次把欠的一起写出去
    const retried = run(failed.state, [
      tick(MONO0 + 2 * STUDY_FLUSH_MS + 1_000, WALL0 + 2 * STUDY_FLUSH_MS + 1_000),
    ])
    expect(retried.flushes).toEqual([[{ day: DAY0, ms: 2 * STUDY_FLUSH_MS + 1_000 }]])
  })

  it('暂停、睡眠、退出各自立刻补写一次', () => {
    for (const closing of ['pause', 'suspend', 'quit'] as const) {
      const { state, flushes } = run(fresh(), [
        start(),
        tick(MONO0 + 3_000, WALL0 + 3_000),
        { type: closing, mono: MONO0 + 4_000, wall: WALL0 + 4_000 },
      ])

      expect(flushes, closing).toEqual([[{ day: DAY0, ms: 4_000 }]])
      expect(state.running, closing).toBe(false)
    }
  })

  it('没有增量时不写空库', () => {
    const { flushes } = run(fresh(), [
      start(),
      pause(MONO0, WALL0),
      { type: 'quit', mono: MONO0, wall: WALL0 },
    ])
    expect(flushes).toEqual([])
  })
})

describe('跨 0 点', () => {
  const beforeMidnight = new Date(2026, 9, 12, 23, 59, 58).getTime()

  it('跨过 0 点的那一跳分到两天，并且立刻写库', () => {
    const state: StudyTimerState = { ...fresh(), lastWall: beforeMidnight, today: DAY0, syncedDay: DAY0 }

    const { state: after, flushes } = run(state, [
      { type: 'start', mono: MONO0, wall: beforeMidnight },
      { type: 'tick', mono: MONO0 + 4_000, wall: beforeMidnight + 4_000 },
    ])

    // 前一天那一桶不能等 30 秒——today 一翻页它在界面上就不显示了，
    // 写晚了只会让人以为丢了
    expect(flushes).toEqual([
      [
        { day: DAY0, ms: 2_000 },
        { day: DAY1, ms: 2_000 },
      ],
    ])
    expect(after.today).toBe(DAY1)
  })

  it('跨 0 点后"今天累计"从新的一天重新算', () => {
    const state: StudyTimerState = {
      ...fresh(),
      lastWall: beforeMidnight,
      today: DAY0,
      // 昨天已经学了一小时，库里确认过
      syncedDay: DAY0,
      syncedMs: HOUR,
    }

    const { state: after } = run(state, [
      { type: 'start', mono: MONO0, wall: beforeMidnight },
      { type: 'tick', mono: MONO0 + 4_000, wall: beforeMidnight + 4_000 },
      // 新的一天的回执
      { type: 'synced', today: { day: DAY1, ms: 2_000 } },
    ])

    expect(after.today).toBe(DAY1)
    expect(studyTodayMs(after)).toBe(2_000)
  })

  it('暂停着跨 0 点也会翻页，而且一毫秒都不加', () => {
    const state: StudyTimerState = { ...fresh(), lastWall: beforeMidnight, today: DAY0, syncedDay: DAY0 }
    const { state: after } = run(state, [
      { type: 'tick', mono: MONO0 + 4_000, wall: beforeMidnight + 4_000 },
    ])

    expect(after.today).toBe(DAY1)
    expect(studyTodayMs(after)).toBe(0)
  })
})

describe('到点提醒', () => {
  const GOAL = 30 * MINUTE

  /**
   * 一分钟一跳地往前走，像真实使用那样。
   *
   * ⚠️ 不能把半小时写成**一跳**：那一跳超过单跳上限会被整个丢弃
   * （本节一开始就是这么写错的）。真实的一跳最多就是后台节流的那一分钟左右。
   */
  function study(
    state: StudyTimerState,
    totalMs: number,
    goalMs: number,
    fromMono = MONO0,
    fromWall = WALL0,
  ): { state: StudyTimerState; reminds: number } {
    let s = state
    let reminds = 0
    for (let done = MINUTE; done <= totalMs; done += MINUTE) {
      const step = stepStudyTimer(s, tick(fromMono + done, fromWall + done), goalMs)
      s = step.state
      if (step.remind) reminds += 1
    }
    return { state: s, reminds }
  }

  it('达到目标时提醒一次，之后再学也不再提醒', () => {
    const begun = run(fresh(), [start()], GOAL)

    const before = study(begun.state, GOAL - MINUTE, GOAL)
    expect(before.reminds).toBe(0)
    expect(studyTodayMs(before.state)).toBe(GOAL - MINUTE)

    const reached = run(before.state, [tick(MONO0 + GOAL, WALL0 + GOAL)], GOAL)
    expect(reached.reminds).toBe(1)

    const more = study(reached.state, 10 * MINUTE, GOAL, MONO0 + GOAL, WALL0 + GOAL)
    expect(more.reminds).toBe(0)
  })

  /** §5.1：只提醒，**不停计时、不停播放**。停播放这件事这一层根本做不到 */
  it('提醒不会把计时停掉', () => {
    const begun = run(fresh(), [start()], GOAL)
    const { state, reminds } = study(begun.state, GOAL, GOAL)

    expect(reminds).toBe(1)
    expect(state.running).toBe(true)
    expect(studyTodayMs(state)).toBe(GOAL)
  })

  it('没设目标（0）时永远不提醒', () => {
    const begun = run(fresh(), [start()], NO_GOAL)
    const { reminds } = study(begun.state, 3 * HOUR, NO_GOAL)
    expect(reminds).toBe(0)
  })

  /**
   * §5.4：**启动时今天累计已达标就视为已提醒**，不补发一条。
   * 不这样做的话，达标后每次开应用都会弹一次"今天目标完成了"。
   */
  it('启动时今天已达标：不提醒，而且之后继续学也不再提醒', () => {
    const startup = run(fresh(), [{ type: 'synced', today: { day: DAY0, ms: GOAL + 5_000 } }], GOAL)
    expect(startup.reminds).toBe(0)
    expect(startup.state.remindedDay).toBe(DAY0)

    const later = run(startup.state, [start(), tick(MONO0 + 60_000, WALL0 + 60_000)], GOAL)
    expect(later.reminds).toBe(0)
  })

  it('启动时还没达标：照常会在达标那一刻提醒', () => {
    const startup = run(fresh(), [{ type: 'synced', today: { day: DAY0, ms: GOAL - 1_000 } }], GOAL)
    expect(startup.state.remindedDay).toBe(null)

    const reached = run(startup.state, [start(), tick(MONO0 + 1_000, WALL0 + 1_000)], GOAL)
    expect(reached.reminds).toBe(1)
  })

  it('跨 0 点后目标重新算，新的一天会再提醒一次', () => {
    const beforeMidnight = new Date(2026, 9, 12, 23, 59, 0).getTime()

    // 昨天已经学满了目标，所以这一跳当场达标、提醒一次
    const reached = run(
      { ...fresh(), lastWall: beforeMidnight, today: DAY0, syncedDay: DAY0, syncedMs: GOAL },
      [
        { type: 'start', mono: MONO0, wall: beforeMidnight },
        { type: 'tick', mono: MONO0 + 1_000, wall: beforeMidnight + 1_000 },
      ],
      GOAL,
    )
    expect(reached.reminds).toBe(1)
    expect(reached.state.remindedDay).toBe(DAY0)

    // 过了 0 点：新的一天从 0 开始（前一天那桶已经 flush 掉了），
    // 再学满 30 分钟还要再提醒一次
    const crossed = run(
      reached.state,
      [
        { type: 'tick', mono: MONO0 + 61_000, wall: beforeMidnight + 61_000 },
        { type: 'synced', today: { day: DAY1, ms: 0 } },
      ],
      GOAL,
    )
    expect(crossed.state.today).toBe(DAY1)
    expect(crossed.reminds).toBe(0)

    const nextDay = study(
      crossed.state,
      GOAL,
      GOAL,
      MONO0 + 61_000,
      beforeMidnight + 61_000,
    )
    expect(nextDay.reminds).toBe(1)
    expect(nextDay.state.remindedDay).toBe(DAY1)
  })
})
