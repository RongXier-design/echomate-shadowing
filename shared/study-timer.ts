import { localDayKey, splitAcrossLocalDays } from './study-day'
import type { StudyDayEntry } from './types'

/**
 * 学习计时器的累加状态机（v2-M3 §5.1 / §5.2）。
 *
 * **纯函数，时间全从事件参数进来**：
 * 这样"睡一夜算不算"、"跨 0 点怎么分"这类判断全都能在 node 里拿假时钟跑完，
 * 不需要真的等一夜、也不需要真的跨一次 0 点。
 *
 * ## 这里只认 start / pause，不认页面和播放器
 *
 * 事件集合里**故意没有**页面切换、播放状态、窗口焦点、页面可见性这些东西。
 * v2.2 起表是开始跟读时自动开的，但那是顶栏组件在视频开始播时发一个 `start`
 * （和用户在浮层里点「继续」是同一个事件）；开了之后**只有用户点「暂停」才停**。
 * 切到生词本、视频暂停、窗口放到后面，计时照常走（E2E 正面钉住了这一条）。
 *
 * 三条兜底（§5.2）防的是"把时间记错"，不是"替用户判断":
 *   · `suspend` / `resume` —— 睡眠不计入，醒来转暂停
 *   · `quit`               —— 退出前结算并补写
 *   · 跨 0 点              —— 分到两天（拆分在 study-day.ts）
 */

/** 计时中的轮询间隔。只为推进显示和到点判断，累加本身不依赖它的精度 */
export const STUDY_TICK_MS = 1000

/** 写库节流：计时中每 30 秒一次（§5.4） */
export const STUDY_FLUSH_MS = 30_000

/**
 * 单跳上限：一跳超过这么久就**整跳丢弃**（§5.2 的"睡眠不计入"副闸）。
 *
 * ⚠️ **5 分钟不是随手定的，不要往小改。** 主闸是单调时钟
 * （macOS 的 `performance.now()` 在系统睡眠期间不前进），这里是给
 * "哪天换了平台、单调时钟把睡眠时间也算进去了"留的副闸。
 *
 * 为什么不能设成几秒：§5.1 要求窗口在后台也照常计时，而 Chromium 对
 * 后台窗口的定时器**节流到大约每分钟一次**——那时一跳的 delta 合法地就是
 * 60 秒。上限设 5 秒的话，后台学的时间会被成片丢掉，而界面上只表现为
 * "我明明学了半小时，它只记了几分钟"，没有任何报错。
 *
 * 代价（接受）：真走到这条闸时，那一跳里**合法的那部分也一起丢**。
 * 宁可少记一跳，也不要合盖一夜记一夜（§5.2）。
 */
export const STUDY_MAX_STEP_MS = 5 * 60_000

export interface StudyTimerState {
  /** 表在走：开始跟读时自动开（或用户点了「继续」），而且还没点「暂停」 */
  running: boolean
  /** 上一次结算时的单调时刻。累加永远用它作差，**从不用墙钟作差**（§5.2） */
  lastMono: number
  /** 上一次结算时的墙钟。只用来回答"这一段算哪一天" */
  lastWall: number
  /** 现在是哪一天（本地）。暂停着跨 0 点也会推进，显示才会翻页 */
  today: string

  /** 库里已确认的那一天 */
  syncedDay: string
  /** 库里已确认的那一天累计了多少 */
  syncedMs: number
  /** 还没写出去的增量，按本地日期分桶 */
  pending: Readonly<Record<string, number>>
  /**
   * 已经交给 `study:add`、但还没收到回执的增量。
   *
   * 少了这一格，显示会在每次 flush 的那一瞬间**往回跳**：
   * pending 被清空了，而库里的权威值还在路上。
   */
  inFlight: Readonly<Record<string, number>>

  /** 上一次 flush 的单调时刻（节流用） */
  lastFlushMono: number
  /**
   * 哪一天已经提醒过了。**只在内存里**（§5.4：不落库）——
   * 启动时今天累计已达标就视为已提醒，所以重启不会补发一条。
   */
  remindedDay: string | null
}

export type StudyTimerEvent =
  /** 开始跟读时自动发，或用户点「继续」 */
  | { type: 'start'; mono: number; wall: number }
  /** 用户点「暂停」 */
  | { type: 'pause'; mono: number; wall: number }
  /** 计时中的轮询（STUDY_TICK_MS 一次） */
  | { type: 'tick'; mono: number; wall: number }
  /** 系统即将睡眠（主进程 powerMonitor 推过来） */
  | { type: 'suspend'; mono: number; wall: number }
  /** 系统已唤醒。**无论之前在不在计时，一律转为暂停**（§5.2） */
  | { type: 'resume'; mono: number; wall: number }
  /** 应用即将退出，结算并补写（§5.2） */
  | { type: 'quit'; mono: number; wall: number }
  /** `study:add` / `study:today` 的回执：库里现在是这个数 */
  | { type: 'synced'; today: StudyTodayLike }
  /** flush 失败，把这批增量还回来，下一次再写 */
  | { type: 'flush-failed'; entries: readonly StudyDayEntry[] }

/** 回执里用得上的那两样（和 shared/types 的 StudyToday 结构兼容） */
interface StudyTodayLike {
  day: string
  ms: number
}

export interface StudyTimerStep {
  state: StudyTimerState
  /** 这一跳要写出去的增量；null = 不用写库 */
  flush: StudyDayEntry[] | null
  /** 这一跳刚达成今日目标（每天最多一次）。v2.2 起只用来决定响不响那一声，不再弹横幅 */
  remind: boolean
}

export function initialStudyTimer(wallMs: number): StudyTimerState {
  const today = localDayKey(wallMs)
  return {
    running: false,
    lastMono: 0,
    lastWall: wallMs,
    today,
    syncedDay: today,
    syncedMs: 0,
    pending: {},
    inFlight: {},
    lastFlushMono: 0,
    remindedDay: null,
  }
}

/** 今天累计 = 库里已确认的 + 还没写出去的 + 正在路上的 */
export function studyTodayMs(state: StudyTimerState): number {
  const synced = state.syncedDay === state.today ? state.syncedMs : 0
  return synced + (state.pending[state.today] ?? 0) + (state.inFlight[state.today] ?? 0)
}

function sum(buckets: Readonly<Record<string, number>>): number {
  return Object.values(buckets).reduce((a, b) => a + b, 0)
}

function merge(
  buckets: Readonly<Record<string, number>>,
  entries: readonly StudyDayEntry[],
): Record<string, number> {
  const out: Record<string, number> = { ...buckets }
  for (const e of entries) {
    if (!Number.isFinite(e.ms) || e.ms <= 0) continue
    out[e.day] = (out[e.day] ?? 0) + e.ms
  }
  return out
}

/**
 * 把从上次结算到这一刻之间走过的时间记进 pending，并推进日期。
 *
 * 没在计时的时候它只做"推进日期和时钟"这一件事——暂停着跨 0 点，
 * 显示也该翻到新的一天。
 */
function settle(
  state: StudyTimerState,
  mono: number,
  wall: number,
): { state: StudyTimerState; dayChanged: boolean } {
  let pending = state.pending

  if (state.running && Number.isFinite(mono) && Number.isFinite(wall)) {
    const raw = mono - state.lastMono
    /**
     * 只认"往前走了、而且没走得太离谱"的那一跳。
     *   · `raw <= 0`：单调时钟本不该倒走，真倒走了就当这一跳不存在
     *   · `raw > 上限`：见 STUDY_MAX_STEP_MS 的注释
     */
    const delta = raw > 0 && raw <= STUDY_MAX_STEP_MS ? raw : 0
    if (delta > 0) {
      pending = merge(pending, splitAcrossLocalDays(state.lastWall, wall, delta))
    }
  }

  const today = Number.isFinite(wall) ? localDayKey(wall) : state.today
  return {
    state: {
      ...state,
      pending,
      today,
      lastMono: Number.isFinite(mono) ? mono : state.lastMono,
      lastWall: Number.isFinite(wall) ? wall : state.lastWall,
    },
    dayChanged: today !== state.today,
  }
}

/**
 * 收尾：决定这一跳要不要写库、要不要提醒。
 *
 * @param force 这一跳必须写（暂停 / 睡眠 / 退出 / 跨 0 点）。
 *   跨 0 点也算 force：前一天的那一桶不能等到 30 秒后再写——
 *   一旦 `today` 翻页，它在界面上就再也不显示了，写晚了只会让人以为丢了。
 */
function finish(
  state: StudyTimerState,
  goalMs: number,
  force: boolean,
  mono: number,
): StudyTimerStep {
  let next = state
  let flush: StudyDayEntry[] | null = null

  const due = state.running && Number.isFinite(mono) && mono - state.lastFlushMono >= STUDY_FLUSH_MS
  if (sum(state.pending) > 0 && (force || due)) {
    // 日期排序只为让断言和日志稳定可读（对象键序不该成为契约）
    flush = Object.keys(state.pending)
      .sort()
      .map((day) => ({ day, ms: state.pending[day] }))
    next = {
      ...next,
      pending: {},
      // 清空 pending 的同一步就挪进 inFlight：中间没有"两边都没有它"的瞬间，
      // 显示也就不会在 flush 那一刻往回跳
      inFlight: merge(next.inFlight, flush),
      lastFlushMono: Number.isFinite(mono) ? mono : next.lastFlushMono,
    }
  }

  let remind = false
  if (goalMs > 0 && studyTodayMs(next) >= goalMs && next.remindedDay !== next.today) {
    remind = true
    // 每天最多一次（§5.1）。放在这里而不是交给调用方记，
    // 是为了"提醒过了"和"算过了"必然同一时刻发生
    next = { ...next, remindedDay: next.today }
  }

  return { state: next, flush, remind }
}

/**
 * @param goalMs 今日目标毫秒数，0 = 不设目标。由调用方从 settings 读来、
 *   已经过 sanitizeStudyGoalMs 清洗（配置由调用方传进来，这里不自己去读）。
 */
export function stepStudyTimer(
  state: StudyTimerState,
  event: StudyTimerEvent,
  goalMs: number,
): StudyTimerStep {
  switch (event.type) {
    case 'start': {
      const { state: s, dayChanged } = settle(state, event.mono, event.wall)
      // 开始计时的那一刻就是节流的起点，否则刚点开始就会先写一次空库
      return finish(
        { ...s, running: true, lastFlushMono: event.mono },
        goalMs,
        dayChanged,
        event.mono,
      )
    }

    case 'pause': {
      const { state: s } = settle(state, event.mono, event.wall)
      // 暂停必定补写一次（§5.4）：用户按下暂停之后应用随时可能被关掉
      return finish({ ...s, running: false }, goalMs, true, event.mono)
    }

    case 'tick': {
      const { state: s, dayChanged } = settle(state, event.mono, event.wall)
      return finish(s, goalMs, dayChanged, event.mono)
    }

    /**
     * 睡眠前：结算 + 停表 + 补写。
     *
     * 这条消息能不能在真的挂起之前跑完是**不保证**的（系统给的窗口很短，
     * 后台节流下更悬）。不保证也没关系：单调时钟在睡眠期间不前进，
     * 增量还在 pending 里，`resume` 那一边会把它写出去。
     * 正确性押在 resume 上，suspend 这一边是尽力而为。
     */
    case 'suspend': {
      const { state: s } = settle(state, event.mono, event.wall)
      return finish({ ...s, running: false }, goalMs, true, event.mono)
    }

    /**
     * 醒来：**一律转为暂停**，用户自己再点开始（§5.2）。
     *
     * 这里照常结算一次（而不是直接丢掉这一跳）：macOS 上单调时钟在睡眠期间
     * 不前进，所以结算出来的只是"睡着之前那不到一秒"，那是用户真学的。
     * 换到单调时钟会算进睡眠的平台上，这一跳会超过单跳上限、被整跳丢弃——
     * 两条闸合起来，两种平台都不会把睡眠记成学习。
     */
    case 'resume': {
      const { state: s } = settle(state, event.mono, event.wall)
      return finish({ ...s, running: false }, goalMs, true, event.mono)
    }

    case 'quit': {
      const { state: s } = settle(state, event.mono, event.wall)
      return finish({ ...s, running: false }, goalMs, true, event.mono)
    }

    /**
     * 库里的权威值回来了。
     *
     * `inFlight` 整个清空而不是按天减：回执里的 `ms` 是主进程读完库之后的结果，
     * 已经包含了这一批——再留着就会把同一段时间显示两遍。
     *
     * §5.4：**启动时今天累计已达目标，视为已提醒**，不补发。所以这条路上
     * 只设 `remindedDay`、不发 remind；真正的"刚刚达标"由 tick 那条路抓到。
     */
    case 'synced': {
      const next: StudyTimerState = {
        ...state,
        syncedDay: event.today.day,
        syncedMs: event.today.ms,
        inFlight: {},
      }
      const reached = goalMs > 0 && studyTodayMs(next) >= goalMs
      return {
        state: reached ? { ...next, remindedDay: next.today } : next,
        flush: null,
        remind: false,
      }
    }

    /**
     * 写库失败：还回 pending，下一次再写。
     *
     * 不立刻重写（`lastFlushMono` 不动）：库写不进去往往不是一瞬间的事，
     * 每秒重试一次只会把同一个错刷满日志。时间本身一分没丢，它还在 pending 里。
     */
    case 'flush-failed': {
      return {
        state: { ...state, pending: merge(state.pending, event.entries), inFlight: {} },
        flush: null,
        remind: false,
      }
    }
  }
}
