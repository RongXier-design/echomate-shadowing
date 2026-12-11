import { create, type StoreApi, type UseBoundStore } from 'zustand'
import { formatStudyDuration } from '@shared/study-history'
import type { StudyClearResponse, StudyHistory, StudyTotal } from '@shared/types'

/**
 * 打卡面板（v2.1-M6，TDD §9.1 / §9.2）。
 *
 * 这一层只管三件事：面板开没开、从库里读回来的近 30 天和总累计、
 * **把计时器 store 里"今天"的数叠上去**（§9.0 决定 1），以及清零流程（M6-3，§9.3）。
 *
 * ## 和 src/store/study.ts 的关系（§9.0 决定 2）
 *
 * **那个文件一个字不改。** 这里不 import 它：叠加用的"今天是哪天 / 今天多少"由面板组件
 * 从 `useStudyStore` 里读出来传进 `checkinView()`。这样单测不用造一个计时器 store，
 * 而且依赖方向只有一条（面板 → 两个 store），计时器那边完全不知道打卡存在。
 *
 * ## 依赖注入（照 createStudyStore）
 *
 * vitest 在 node 里跑，没有 window；浏览器那份 `browserDeps` 一行逻辑都没有。
 */

/** 面板画多少天（含今天）。§9.2：今天 + 往前 29 天 */
export const CHECKIN_DAYS = 30

export interface CheckinDeps {
  studyHistory(days: number): Promise<StudyHistory>
  studyTotal(): Promise<StudyTotal>
  studyClearAll(): Promise<StudyClearResponse>
}

export const browserDeps: CheckinDeps = {
  // 懒取 window.api：模块被 node 里的单测 import 时，顶层碰 window 会直接崩
  studyHistory: (days) => window.api.studyHistory(days),
  studyTotal: () => window.api.studyTotal(),
  studyClearAll: () => window.api.studyClearAll(),
}

/**
 * 清零要碰计时器的那几下（§9.3 流程第 2、3、5 步），由面板从 `useStudyStore` 拼出来传进来。
 *
 * 为什么不直接 import 计时器 store：M6-2 定过这个文件不认识它（依赖只有"面板 → 两个 store"一个方向），
 * 而且这样单测里塞一个假的就能把调用顺序钉死。计时器那边一个字不改（§9.0 决定 2），
 * 这里只调它现成的 `pause()` / `load()`、只读它的状态。
 */
export interface CheckinTimerPort {
  /** 此刻计时器的状态。`unsent` = 还有没写进库的时长（`hasUnsent(timer)`） */
  snapshot(): { day: string; ms: number; running: boolean; goalMs: number; unsent: boolean }
  pause(): Promise<void>
  load(): Promise<void>
}

/** 清零那几步的进度。`asking` = 点了「清零」、正在重取条数；`clearing` = 点了「确认清除」、正在清 */
export type ClearPhase = 'idle' | 'asking' | 'confirm' | 'clearing'

/** §9.0 决定 4：暂停那次写库没成功，增量还在计时器手里 */
export const CLEAR_UNSENT_MESSAGE = '刚才那段计时还没写进库，这次没有清除，请再试一次'
export const CLEAR_READ_FAILED_MESSAGE = '读学习记录失败，没有清除任何内容。'
export const CLEAR_FAILED_MESSAGE = '清除失败，这一次没有清除，请再试一次。'

export interface CheckinState {
  open: boolean
  /** idle = 还没读过；loading 只在**第一次**读时出现（之后重读保留旧数，不闪） */
  status: 'idle' | 'loading' | 'ready' | 'error'
  /** 库里的近 30 天（主进程补满 0、带 today） */
  history: StudyHistory | null
  /** 库里的总累计（含窗口外、含未来日期，§9.0 决定 10） */
  total: StudyTotal | null

  clearPhase: ClearPhase
  /** 确认框里的数：点「清零」那一刻重取、叠加计时器今天之后的（§9.0 决定 3） */
  confirm: { days: number; ms: number; goalMs: number } | null
  /** 刚清完：`clearAll` 回执里**实际删掉的**数（§9.0 决定 12）。重新打开面板时复位 */
  cleared: StudyTotal | null
  clearError: string | null

  toggle(): void
  close(): void
  /** 重读库。打开面板时调；跨午夜时由 `syncDay` 调 */
  load(): Promise<void>
  /**
   * 计时器那边的"今天"变了（跨过 0 点）而面板开着、手里的窗口还是昨天的 → 重读。
   * 面板组件每次渲染把 `timer.today` 传进来，不变时什么都不做。
   */
  syncDay(day: string): void

  /** 点「清零」：重取 history + total、叠加计时器今天，算出 X，打开确认框。**不暂停**（§9.0 决定 3） */
  askClear(timer: CheckinTimerPort): Promise<void>
  /** 点「取消」：什么都不发生 */
  cancelClear(): void
  /** 点「确认清除」：pause → 检查没写出去的时长 → clearAll → 计时器 load → 面板重读（§9.3） */
  confirmClear(timer: CheckinTimerPort): Promise<void>
}

export function createCheckinStore(deps: CheckinDeps): UseBoundStore<StoreApi<CheckinState>> {
  return create<CheckinState>((set, get) => {
    /**
     * 只认最后一次 load 的结果。
     * 连点两下开 / 关、或者跨午夜重读和打开撞在一起时，先发的那次可能后回来，
     * 不拦的话旧窗口会盖掉新窗口。
     */
    let seq = 0
    /** 正在重读的那一天，防 syncDay 在等回执期间每秒再发一次 */
    let reloadingFor: string | null = null

    return {
      open: false,
      status: 'idle',
      history: null,
      total: null,
      clearPhase: 'idle',
      confirm: null,
      cleared: null,
      clearError: null,

      toggle() {
        if (get().open) {
          get().close()
          return
        }
        // 重新打开：上一次的「已清除」/ 报错不再留着。正在清的那一次（点外面关掉之后还在走）不打断
        if (get().clearPhase === 'clearing') set({ open: true })
        else set({ open: true, clearPhase: 'idle', confirm: null, cleared: null, clearError: null })
        void get().load()
      },

      close() {
        // 确认框开着时关面板 = 取消（§9.0 决定 3 的态度：什么都没发生）。正在清的不打断，让它走完
        const phase = get().clearPhase
        if (phase === 'confirm' || phase === 'asking') set({ open: false, clearPhase: 'idle', confirm: null })
        else set({ open: false })
      },

      async load() {
        const mine = ++seq
        if (get().history === null) set({ status: 'loading' })
        try {
          const [history, total] = await Promise.all([deps.studyHistory(CHECKIN_DAYS), deps.studyTotal()])
          if (mine !== seq) return
          set({ history, total, status: 'ready' })
        } catch (e) {
          if (mine !== seq) return
          console.warn('[checkin] 读学习记录失败：', e)
          // 读不到就说读不到；不拿上一次的旧数冒充（那可能是清零之前的）
          set({ history: null, total: null, status: 'error' })
        } finally {
          if (mine === seq) reloadingFor = null
        }
      },

      syncDay(day) {
        const { open, history } = get()
        if (!open || !history || history.today === day || reloadingFor === day) return
        reloadingFor = day
        void get().load()
      },

      async askClear(timer) {
        if (get().clearPhase !== 'idle') return
        set({ clearPhase: 'asking', clearError: null, cleared: null })
        // X 当场重取（同 M5「N 点下去时重取」）。history 也要：叠加要减掉"库里今天"，只有它给得出
        await get().load()
        const { history, total, status, open } = get()
        if (!open || get().clearPhase !== 'asking') return
        if (status !== 'ready' || !history || !total) {
          set({ clearPhase: 'idle', clearError: CLEAR_READ_FAILED_MESSAGE })
          return
        }
        const t = timer.snapshot()
        const v = checkinView(history, total, { day: t.day, ms: t.ms })
        // 按钮禁用之外再拦一道：清 0 天的确认框没有意义
        if (v.total.days === 0) {
          set({ clearPhase: 'idle' })
          return
        }
        set({ clearPhase: 'confirm', confirm: { days: v.total.days, ms: v.total.ms, goalMs: t.goalMs } })
      },

      cancelClear() {
        if (get().clearPhase !== 'confirm') return
        set({ clearPhase: 'idle', confirm: null })
      },

      async confirmClear(timer) {
        if (get().clearPhase !== 'confirm' || !get().confirm) return
        set({ clearPhase: 'clearing', clearError: null })
        const fail = (message: string) => set({ clearPhase: 'idle', confirm: null, clearError: message })

        // 1. 暂停（正在计时就停；不在计时也无害）。这是"点确认"之后才做的，取消时计时器一点没动
        await timer.pause()

        // 2. 暂停那次写库失败的话增量还在 pending / inFlight 里：现在清，过几秒它会被写回来（§9.0 决定 4）
        if (timer.snapshot().unsent) {
          fail(CLEAR_UNSENT_MESSAGE)
          return
        }

        // 3. 清。失败就说失败，界面不说"已清除"
        let res: StudyClearResponse
        try {
          res = await deps.studyClearAll()
        } catch (e) {
          console.warn('[checkin] 清零调用失败：', e)
          fail(CLEAR_FAILED_MESSAGE)
          return
        }
        if (!res.ok) {
          fail(res.error.message)
          return
        }

        // 4. 计时器重读：顶栏回到 0:00，目标照样显示
        await timer.load()

        // 5. 面板原地重读成空态，加一行「已清除」（用回执里实际删掉的数）
        set({ cleared: res.removed })
        await get().load()
        set({ clearPhase: 'idle', confirm: null })
      },
    }
  })
}

export const useCheckinStore = createCheckinStore(browserDeps)

/* ───────────────────────── 叠加（纯函数） ───────────────────────── */

export interface CheckinView {
  /** 库里没有任何 ms > 0 的行、计时器今天也是 0：画空态，不画 30 个空格子（§9.2） */
  empty: boolean
  today: string
  /** 30 个，从早到晚，今天在最后 */
  days: Array<{ day: string; ms: number }>
  total: StudyTotal
}

/**
 * 把计时器的"今天"叠到库里读回来的数上（§9.0 决定 1）。
 *
 * 库里的今天最多落后 30 秒（`STUDY_FLUSH_MS`），刚点开始的前 30 秒连这一行都没有；
 * 顶栏读的是计时器 store，面板只读库的话两边对不上。所以：
 *   · 今天那格 = 计时器的今天；
 *   · 总累计 = 库里 total − 库里今天 + 计时器的今天；
 *   · 天数同理：库里今天是 0 而计时器今天 > 0 时 +1。
 *
 * ⚠️ 用 `max(计时器今天, 库里今天)` 而不是直接用计时器的数：计时器 store 启动时读库失败、
 * 或者还没读回来时 `todayMs` 是 0，直接用它会把库里明明有的今天抹成"没学"。
 * 正常情况下计时器今天 = 库里已确认的 + 还没写出去的，本来就 ≥ 库里今天，两种写法一样。
 *
 * 计时器的"今天"和窗口的今天不是同一天（刚跨过 0 点、窗口还没重读）时**不叠加**，
 * 原样显示库里的数——把今天的秒数叠到昨天那格上比少显示几秒更糟。`syncDay` 负责重读。
 */
export function checkinView(
  history: StudyHistory,
  total: StudyTotal,
  live: { day: string; ms: number },
): CheckinView {
  const idx = history.days.findIndex((d) => d.day === history.today)
  const dbToday = idx >= 0 ? history.days[idx].ms : 0
  const sameDay = live.day === history.today && idx >= 0
  const liveMs = Number.isFinite(live.ms) && live.ms > 0 ? live.ms : 0
  const todayMs = sameDay ? Math.max(liveMs, dbToday) : dbToday

  const days = history.days.map((d, i) => (i === idx ? { day: d.day, ms: todayMs } : { day: d.day, ms: d.ms }))
  const merged: StudyTotal = {
    ms: total.ms - dbToday + todayMs,
    days: total.days - (dbToday > 0 ? 1 : 0) + (todayMs > 0 ? 1 : 0),
  }
  return { empty: merged.days === 0, today: history.today, days, total: merged }
}

/* ───────────────────────── 清零的文案与判据（纯函数） ───────────────────────── */

/**
 * 「共 4 小时 10 分钟」/「共不到 1 分钟」。
 * 数字开头的留一个空格（同 §9.0 决定 D 的写法），「不到 1 分钟」紧贴着「共」（2026-12-02 Xixi 定）。
 */
export function totalPhrase(ms: number): string {
  const d = formatStudyDuration(ms)
  return /^\d/.test(d) ? `共 ${d}` : `共${d}`
}

/**
 * 确认框文案（§9.0 决定 D）。目标的写法和顶栏「/ 30 分钟」一致（60 分钟就写「60 分钟」）。
 * 没设目标时后半句换成「每日目标设置不受影响。」
 */
export function clearConfirmText(c: { days: number; ms: number; goalMs: number }): string {
  const goal =
    c.goalMs > 0 ? `每日目标（${Math.round(c.goalMs / 60_000)} 分钟）会保留。` : '每日目标设置不受影响。'
  return `将清除 ${c.days} 天、${totalPhrase(c.ms)}的学习记录，不可恢复。${goal}`
}

/** 清完那一行（§9.0 决定 12） */
export function clearedText(removed: StudyTotal): string {
  return `已清除 ${removed.days} 天、${totalPhrase(removed.ms)}。`
}

/** 计时器手里还有没写进库的时长：pending 或 inFlight 里有任何一天 > 0（§9.3 第 3 步） */
export function hasUnsent(timer: {
  pending: Readonly<Record<string, number>>
  inFlight: Readonly<Record<string, number>>
}): boolean {
  return [...Object.values(timer.pending), ...Object.values(timer.inFlight)].some((v) => v > 0)
}
