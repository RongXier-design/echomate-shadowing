import { describe, expect, it, vi } from 'vitest'
import type { StudyClearResponse, StudyHistory, StudyTotal } from '@shared/types'
import {
  CHECKIN_DAYS,
  CLEAR_FAILED_MESSAGE,
  CLEAR_READ_FAILED_MESSAGE,
  CLEAR_UNSENT_MESSAGE,
  checkinView,
  clearConfirmText,
  clearedText,
  createCheckinStore,
  hasUnsent,
  totalPhrase,
  type CheckinDeps,
  type CheckinTimerPort,
} from '../../src/store/checkin'

/**
 * 打卡面板的 store（v2.1-M6-2，TDD §9.0 决定 1 / §9.2）。
 *
 * 三块：`checkinView` 的叠加（纯函数）、store 的读数流程（注入假通道）、
 * 清零流程（M6-3，§9.3：注入假通道 + 假计时器，把调用顺序钉死）。
 * 日期一律写字面量——这一层不做日期运算，"今天是哪天"全由主进程给（history.today）和计时器给（live.day）。
 */

const MIN = 60_000

/** 造一个 30 天的窗口：最后一天是 today，`ms` 里给了的那几天有数，其余补 0 */
function makeHistory(today: string, ms: Record<string, number> = {}): StudyHistory {
  const [y, m, d] = today.split('-').map(Number)
  const days = Array.from({ length: CHECKIN_DAYS }, (_, i) => {
    const dt = new Date(y, m - 1, d - (CHECKIN_DAYS - 1 - i))
    const key = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`
    return { day: key, ms: ms[key] ?? 0 }
  })
  return { today, days }
}

describe('checkinView：叠加计时器的今天（决定 1）', () => {
  const T = '2026-12-02'

  it('今天那格 = 计时器的今天；总累计 = 库 − 库里今天 + 计时器今天', () => {
    const h = makeHistory(T, { '2026-12-01': 41 * MIN, [T]: 10 * MIN })
    const v = checkinView(h, { days: 2, ms: 51 * MIN }, { day: T, ms: 12 * MIN })
    expect(v.days).toHaveLength(30)
    expect(v.days.at(-1)).toEqual({ day: T, ms: 12 * MIN })
    expect(v.days.at(-2)).toEqual({ day: '2026-12-01', ms: 41 * MIN })
    expect(v.total).toEqual({ days: 2, ms: 53 * MIN })
    expect(v.empty).toBe(false)
  })

  it('库里今天还没有行（刚开表的前 30 秒）、计时器今天 > 0：今天那格有数，天数 +1', () => {
    const h = makeHistory(T, { '2026-11-30': 5 * MIN })
    const v = checkinView(h, { days: 1, ms: 5 * MIN }, { day: T, ms: 3_000 })
    expect(v.days.at(-1)?.ms).toBe(3_000)
    expect(v.total).toEqual({ days: 2, ms: 5 * MIN + 3_000 })
  })

  it('空库 + 计时器今天 > 0：不是空态，只有今天一天', () => {
    const v = checkinView(makeHistory(T), { days: 0, ms: 0 }, { day: T, ms: 1_500 })
    expect(v.empty).toBe(false)
    expect(v.total).toEqual({ days: 1, ms: 1_500 })
  })

  it('空库 + 计时器今天 0：空态', () => {
    const v = checkinView(makeHistory(T), { days: 0, ms: 0 }, { day: T, ms: 0 })
    expect(v.empty).toBe(true)
  })

  it('只有窗口外的记录：不是空态（总累计里有），30 格全是 0', () => {
    const v = checkinView(makeHistory(T), { days: 1, ms: 20 * MIN }, { day: T, ms: 0 })
    expect(v.empty).toBe(false)
    expect(v.days.every((d) => d.ms === 0)).toBe(true)
    expect(v.total).toEqual({ days: 1, ms: 20 * MIN })
  })

  it('计时器还没读回来（今天 0）而库里今天有数：用库里的，不抹成"没学"', () => {
    const h = makeHistory(T, { [T]: 23 * MIN })
    const v = checkinView(h, { days: 1, ms: 23 * MIN }, { day: T, ms: 0 })
    expect(v.days.at(-1)?.ms).toBe(23 * MIN)
    expect(v.total).toEqual({ days: 1, ms: 23 * MIN })
  })

  it('计时器已经跨到明天、窗口还是今天：不叠加，原样显示库里的数', () => {
    const h = makeHistory(T, { [T]: 23 * MIN })
    const v = checkinView(h, { days: 1, ms: 23 * MIN }, { day: '2026-12-03', ms: 4_000 })
    expect(v.days.at(-1)).toEqual({ day: T, ms: 23 * MIN })
    expect(v.total).toEqual({ days: 1, ms: 23 * MIN })
  })

  it('计时器的数是 NaN / 负数：按 0 算', () => {
    const h = makeHistory(T, { [T]: 5 * MIN })
    for (const bad of [Number.NaN, -1]) {
      const v = checkinView(h, { days: 1, ms: 5 * MIN }, { day: T, ms: bad })
      expect(v.days.at(-1)?.ms).toBe(5 * MIN)
    }
  })

  it('不改传进来的 history', () => {
    const h = makeHistory(T, { [T]: MIN })
    const snapshot = JSON.stringify(h)
    checkinView(h, { days: 1, ms: MIN }, { day: T, ms: 9 * MIN })
    expect(JSON.stringify(h)).toBe(snapshot)
  })
})

/** 假通道。`hold` 打开时每次调用都挂住，等测试手动放行（造"先发后到"） */
function fakeDeps(today = '2026-12-02') {
  const pending: Array<() => void> = []
  let hold = false
  let current = today
  const history = vi.fn(async (days: number) => {
    if (hold) await new Promise<void>((r) => pending.push(r))
    return { ...makeHistory(current), requested: days } as StudyHistory & { requested: number }
  })
  const total = vi.fn(async (): Promise<StudyTotal> => ({ days: 0, ms: 0 }))
  const clearAll = vi.fn(async (): Promise<StudyClearResponse> => ({ ok: true, removed: { days: 0, ms: 0 } }))
  const deps: CheckinDeps = { studyHistory: history, studyTotal: total, studyClearAll: clearAll }
  return {
    deps,
    history,
    total,
    setToday: (d: string) => (current = d),
    hold: (v: boolean) => (hold = v),
    releaseAll: () => pending.splice(0).forEach((r) => r()),
  }
}

describe('createCheckinStore：读数', () => {
  it('打开时读 30 天 + 总累计；再点一下关掉，不再读', async () => {
    const f = fakeDeps()
    const store = createCheckinStore(f.deps)
    store.getState().toggle()
    expect(store.getState().open).toBe(true)
    await vi.waitFor(() => expect(store.getState().status).toBe('ready'))
    expect(f.history).toHaveBeenCalledWith(CHECKIN_DAYS)
    expect(f.total).toHaveBeenCalledTimes(1)
    expect(store.getState().history?.days).toHaveLength(30)

    store.getState().toggle()
    expect(store.getState().open).toBe(false)
    expect(f.history).toHaveBeenCalledTimes(1)
  })

  it('每次打开都重读（面板关着时库可能变了）', async () => {
    const f = fakeDeps()
    const store = createCheckinStore(f.deps)
    store.getState().toggle()
    await vi.waitFor(() => expect(store.getState().status).toBe('ready'))
    store.getState().close()
    store.getState().toggle()
    await vi.waitFor(() => expect(f.history).toHaveBeenCalledTimes(2))
  })

  it('读失败：status = error，不留旧数', async () => {
    const f = fakeDeps()
    const store = createCheckinStore(f.deps)
    store.getState().toggle()
    await vi.waitFor(() => expect(store.getState().status).toBe('ready'))
    f.total.mockRejectedValueOnce(new Error('boom'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await store.getState().load()
    warn.mockRestore()
    expect(store.getState().status).toBe('error')
    expect(store.getState().history).toBeNull()
  })

  it('先发的那次后回来：不覆盖后发的结果', async () => {
    const f = fakeDeps('2026-12-02')
    const store = createCheckinStore(f.deps)
    f.hold(true)
    const first = store.getState().load()
    f.hold(false)
    f.setToday('2026-12-03')
    await store.getState().load()
    expect(store.getState().history?.today).toBe('2026-12-03')
    f.releaseAll()
    await first
    expect(store.getState().history?.today).toBe('2026-12-03')
  })
})

describe('createCheckinStore：跨午夜重算窗口（syncDay）', () => {
  it('面板开着、计时器的今天变了 → 重读一次；同一天不读', async () => {
    const f = fakeDeps('2026-12-02')
    const store = createCheckinStore(f.deps)
    store.getState().toggle()
    await vi.waitFor(() => expect(store.getState().status).toBe('ready'))

    store.getState().syncDay('2026-12-02')
    expect(f.history).toHaveBeenCalledTimes(1)

    f.setToday('2026-12-03')
    store.getState().syncDay('2026-12-03')
    await vi.waitFor(() => expect(store.getState().history?.today).toBe('2026-12-03'))
    expect(f.history).toHaveBeenCalledTimes(2)
  })

  it('等回执期间每秒再调一次 syncDay：只发一次', async () => {
    const f = fakeDeps('2026-12-02')
    const store = createCheckinStore(f.deps)
    store.getState().toggle()
    await vi.waitFor(() => expect(store.getState().status).toBe('ready'))

    f.hold(true)
    f.setToday('2026-12-03')
    store.getState().syncDay('2026-12-03')
    store.getState().syncDay('2026-12-03')
    store.getState().syncDay('2026-12-03')
    expect(f.history).toHaveBeenCalledTimes(2)
    f.hold(false)
    f.releaseAll()
    await vi.waitFor(() => expect(store.getState().history?.today).toBe('2026-12-03'))
  })

  it('面板关着：不读', () => {
    const f = fakeDeps()
    const store = createCheckinStore(f.deps)
    store.getState().syncDay('2026-12-03')
    expect(f.history).not.toHaveBeenCalled()
  })
})

/* ───────────────────────── M6-3 清零 ───────────────────────── */

describe('清零的文案（§9.0 决定 D / 决定 12）', () => {
  it('确认框和决定 D 逐字一致（有目标）', () => {
    expect(clearConfirmText({ days: 7, ms: 250 * MIN, goalMs: 30 * MIN })).toBe(
      '将清除 7 天、共 4 小时 10 分钟的学习记录，不可恢复。每日目标（30 分钟）会保留。',
    )
  })

  it('没设目标：后半句换成「每日目标设置不受影响。」', () => {
    expect(clearConfirmText({ days: 2, ms: 25 * MIN, goalMs: 0 })).toBe(
      '将清除 2 天、共 25 分钟的学习记录，不可恢复。每日目标设置不受影响。',
    )
  })

  it('目标的写法同顶栏：60 分钟写「60 分钟」，不写「1 小时」', () => {
    expect(clearConfirmText({ days: 1, ms: MIN, goalMs: 60 * MIN })).toContain('每日目标（60 分钟）会保留。')
  })

  /** 2026-12-02 Xixi 定：数字开头的留空格，「不到 1 分钟」紧贴「共」 */
  it('不到 1 分钟时「共不到 1 分钟」没有空格；其余「共 X」有空格', () => {
    expect(totalPhrase(30_000)).toBe('共不到 1 分钟')
    expect(totalPhrase(59_999)).toBe('共不到 1 分钟')
    expect(totalPhrase(MIN)).toBe('共 1 分钟')
    expect(totalPhrase(60 * MIN)).toBe('共 1 小时')
    expect(clearConfirmText({ days: 1, ms: 1_500, goalMs: 0 })).toBe(
      '将清除 1 天、共不到 1 分钟的学习记录，不可恢复。每日目标设置不受影响。',
    )
    expect(clearedText({ days: 1, ms: 1_500 })).toBe('已清除 1 天、共不到 1 分钟。')
  })

  it('清完那一行', () => {
    expect(clearedText({ days: 7, ms: 250 * MIN })).toBe('已清除 7 天、共 4 小时 10 分钟。')
  })
})

describe('hasUnsent：计时器手里还有没写进库的时长', () => {
  it('pending / inFlight 都空 → false；值全是 0 也算空', () => {
    expect(hasUnsent({ pending: {}, inFlight: {} })).toBe(false)
    expect(hasUnsent({ pending: { '2026-12-02': 0 }, inFlight: {} })).toBe(false)
  })

  it('任意一边有 > 0 的一天 → true', () => {
    expect(hasUnsent({ pending: { '2026-12-02': 1 }, inFlight: {} })).toBe(true)
    expect(hasUnsent({ pending: {}, inFlight: { '2026-12-01': 500 } })).toBe(true)
  })
})

/**
 * 一个有状态的假库 + 假计时器。所有调用按发生顺序记进 `calls`，用来钉 §9.3 的顺序。
 * `pauseLeavesUnsent`：造"暂停那次写库失败、增量还在 pending 里"（决定 4）。
 */
function clearRig(
  opts: {
    db?: Record<string, number>
    live?: { ms: number; running: boolean }
    goalMs?: number
    pauseLeavesUnsent?: boolean
    clearResult?: StudyClearResponse | 'throw'
  } = {},
) {
  const T = '2026-12-02'
  const db: Record<string, number> = { ...(opts.db ?? {}) }
  const calls: string[] = []
  const live = { day: T, ms: opts.live?.ms ?? db[T] ?? 0, running: opts.live?.running ?? false }
  let unsent = false

  const totalOf = (): StudyTotal => ({
    days: Object.values(db).filter((v) => v > 0).length,
    ms: Object.values(db).reduce((a, b) => a + b, 0),
  })
  const deps: CheckinDeps = {
    studyHistory: vi.fn(async () => {
      calls.push('history')
      return makeHistory(T, db)
    }),
    studyTotal: vi.fn(async () => {
      calls.push('total')
      return totalOf()
    }),
    studyClearAll: vi.fn(async (): Promise<StudyClearResponse> => {
      calls.push('clearAll')
      if (opts.clearResult === 'throw') throw new Error('channel gone')
      if (opts.clearResult) return opts.clearResult
      const removed = totalOf()
      for (const k of Object.keys(db)) delete db[k]
      return { ok: true, removed }
    }),
  }
  const timer: CheckinTimerPort = {
    snapshot: vi.fn(() => {
      calls.push('snapshot')
      return { ...live, goalMs: opts.goalMs ?? 30 * MIN, unsent }
    }),
    pause: vi.fn(async () => {
      calls.push('pause')
      if (live.running) {
        live.running = false
        if (opts.pauseLeavesUnsent) unsent = true
        else db[T] = live.ms // 暂停强制写一次库
      }
    }),
    load: vi.fn(async () => {
      calls.push('timer.load')
      live.ms = db[T] ?? 0
    }),
  }
  const store = createCheckinStore(deps)
  return { T, db, calls, live, deps, timer, store }
}

async function openReady(store: ReturnType<typeof createCheckinStore>) {
  store.getState().toggle()
  await vi.waitFor(() => expect(store.getState().status).toBe('ready'))
}

describe('createCheckinStore：清零流程（§9.3）', () => {
  it('点「清零」：当场重取 history + total、叠加计时器今天；**不调 pause**', async () => {
    const r = clearRig({ db: { '2026-12-01': 41 * MIN, '2026-12-02': 10 * MIN }, live: { ms: 12 * MIN, running: true } })
    await openReady(r.store)
    r.calls.length = 0

    await r.store.getState().askClear(r.timer)

    expect(r.calls.filter((c) => c === 'history' || c === 'total').sort()).toEqual(['history', 'total'])
    expect(r.timer.pause).not.toHaveBeenCalled()
    expect(r.deps.studyClearAll).not.toHaveBeenCalled()
    expect(r.store.getState().clearPhase).toBe('confirm')
    // 41 + 12（计时器今天，不是库里的 10）
    expect(r.store.getState().confirm).toEqual({ days: 2, ms: 53 * MIN, goalMs: 30 * MIN })
  })

  it('点「清零」用的是那一刻的库，不是打开面板时的（C3）', async () => {
    const r = clearRig({ db: { '2026-12-01': 10 * MIN } })
    await openReady(r.store)
    r.db['2026-11-28'] = 5 * MIN // 面板开着时库变了
    await r.store.getState().askClear(r.timer)
    expect(r.store.getState().confirm).toMatchObject({ days: 2, ms: 15 * MIN })
  })

  it('点「清零」时读失败：不进确认框，给出报错', async () => {
    const r = clearRig({ db: { '2026-12-01': 10 * MIN } })
    await openReady(r.store)
    vi.mocked(r.deps.studyTotal).mockRejectedValueOnce(new Error('boom'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await r.store.getState().askClear(r.timer)
    warn.mockRestore()
    expect(r.store.getState().clearPhase).toBe('idle')
    expect(r.store.getState().confirm).toBeNull()
    expect(r.store.getState().clearError).toBe(CLEAR_READ_FAILED_MESSAGE)
  })

  it('一天都没有：不进确认框（按钮禁用之外再拦一道）', async () => {
    const r = clearRig()
    await openReady(r.store)
    await r.store.getState().askClear(r.timer)
    expect(r.store.getState().clearPhase).toBe('idle')
    expect(r.store.getState().confirm).toBeNull()
  })

  it('取消：什么都没调，回到 idle', async () => {
    const r = clearRig({ db: { '2026-12-01': 10 * MIN }, live: { ms: 0, running: true } })
    await openReady(r.store)
    await r.store.getState().askClear(r.timer)
    r.store.getState().cancelClear()
    expect(r.store.getState().clearPhase).toBe('idle')
    expect(r.store.getState().confirm).toBeNull()
    expect(r.timer.pause).not.toHaveBeenCalled()
    expect(r.deps.studyClearAll).not.toHaveBeenCalled()
  })

  it('确认清除：顺序是 pause → 检查没写出去的 → clearAll → 计时器 load → 面板重读', async () => {
    const r = clearRig({ db: { '2026-12-01': 41 * MIN }, live: { ms: 1_500, running: true } })
    await openReady(r.store)
    await r.store.getState().askClear(r.timer)
    r.calls.length = 0

    await r.store.getState().confirmClear(r.timer)

    const order = r.calls.filter((c) => c !== 'total')
    expect(order).toEqual(['pause', 'snapshot', 'clearAll', 'timer.load', 'history'])
    expect(r.calls).toContain('total')
    expect(r.calls.indexOf('total')).toBeGreaterThan(r.calls.indexOf('timer.load'))

    const s = r.store.getState()
    expect(s.clearPhase).toBe('idle')
    expect(s.confirm).toBeNull()
    expect(s.clearError).toBeNull()
    // 暂停那一下把今天的 1.5 秒写进了库，所以实际删掉的是 2 天
    expect(s.cleared).toEqual({ days: 2, ms: 41 * MIN + 1_500 })
    expect(s.total).toEqual({ days: 0, ms: 0 })
    expect(checkinView(s.history!, s.total!, { day: r.T, ms: r.live.ms }).empty).toBe(true)
  })

  it('不在计时也能清（pause 照调、无害）', async () => {
    const r = clearRig({ db: { '2026-11-30': 20 * MIN } })
    await openReady(r.store)
    await r.store.getState().askClear(r.timer)
    await r.store.getState().confirmClear(r.timer)
    expect(r.timer.pause).toHaveBeenCalledTimes(1)
    expect(r.deps.studyClearAll).toHaveBeenCalledTimes(1)
    expect(r.store.getState().cleared).toEqual({ days: 1, ms: 20 * MIN })
  })

  /** 决定 4（C8 那一刀在这里红） */
  it('暂停之后还有没写出去的时长：不调 clearAll，给出决定 4 那句', async () => {
    const r = clearRig({ db: { '2026-12-01': 10 * MIN }, live: { ms: 3_000, running: true }, pauseLeavesUnsent: true })
    await openReady(r.store)
    await r.store.getState().askClear(r.timer)
    await r.store.getState().confirmClear(r.timer)

    expect(r.timer.pause).toHaveBeenCalledTimes(1)
    expect(r.deps.studyClearAll).not.toHaveBeenCalled()
    expect(r.timer.load).not.toHaveBeenCalled()
    const s = r.store.getState()
    expect(s.clearError).toBe(CLEAR_UNSENT_MESSAGE)
    expect(s.cleared).toBeNull()
    expect(s.clearPhase).toBe('idle')
    expect(r.db['2026-12-01']).toBe(10 * MIN)
  })

  it('clearAll 回 ok: false：不进「已清除」，报主进程给的原因', async () => {
    const r = clearRig({
      db: { '2026-12-01': 10 * MIN },
      clearResult: { ok: false, error: { code: 'UNKNOWN', message: '数据库尚未初始化，这一次没有清除' } },
    })
    await openReady(r.store)
    await r.store.getState().askClear(r.timer)
    await r.store.getState().confirmClear(r.timer)
    const s = r.store.getState()
    expect(s.cleared).toBeNull()
    expect(s.clearError).toBe('数据库尚未初始化，这一次没有清除')
    expect(s.clearPhase).toBe('idle')
    expect(r.timer.load).not.toHaveBeenCalled()
  })

  it('clearAll 调用本身抛了：不进「已清除」', async () => {
    const r = clearRig({ db: { '2026-12-01': 10 * MIN }, clearResult: 'throw' })
    await openReady(r.store)
    await r.store.getState().askClear(r.timer)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await r.store.getState().confirmClear(r.timer)
    warn.mockRestore()
    expect(r.store.getState().cleared).toBeNull()
    expect(r.store.getState().clearError).toBe(CLEAR_FAILED_MESSAGE)
  })

  it('没进确认框就调 confirmClear：什么都不做', async () => {
    const r = clearRig({ db: { '2026-12-01': 10 * MIN } })
    await openReady(r.store)
    await r.store.getState().confirmClear(r.timer)
    expect(r.timer.pause).not.toHaveBeenCalled()
    expect(r.deps.studyClearAll).not.toHaveBeenCalled()
  })

  it('确认框开着时关面板 = 取消；重新打开时「已清除」不再留着', async () => {
    const r = clearRig({ db: { '2026-12-01': 10 * MIN } })
    await openReady(r.store)
    await r.store.getState().askClear(r.timer)
    r.store.getState().close()
    expect(r.store.getState().clearPhase).toBe('idle')
    expect(r.store.getState().confirm).toBeNull()

    await openReady(r.store)
    await r.store.getState().askClear(r.timer)
    await r.store.getState().confirmClear(r.timer)
    expect(r.store.getState().cleared).not.toBeNull()
    r.store.getState().close()
    r.store.getState().toggle()
    expect(r.store.getState().cleared).toBeNull()
  })
})
