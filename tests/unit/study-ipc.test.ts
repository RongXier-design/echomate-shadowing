import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { localDayKey } from '@shared/study-day'
import { openDb, type Db } from '../../electron/main/services/db'
import { addStudyMs } from '../../electron/main/services/study'
import { writeStudyGoalMs } from '../../electron/main/services/settings'
import { clampHistoryDays, registerStudyIpc } from '../../electron/main/ipc/study'

/**
 * `study:history` / `study:total` / `study:clearAll` 的通道契约（v2.1-M6-1，TDD §9.5）。
 *
 * 照 tests/unit/vocab-ipc.test.ts：把 `ipcMain` 换成一个只收集处理函数的替身，
 * 注册之后直接调——通道名、`days` 的钳制、返回形状、库没起来，毫秒级验掉。
 *
 * ⚠️ 这里**验不到接线**：`index.ts` 有没有调用 `registerStudyIpc`、preload 有没有暴露，
 * 本文件都看不见（这里是自己调的 register）。那一段归 tests/e2e/checkin.spec.ts。
 *
 * "今天"由 ipc 层读 `Date.now()`，这里不假造时钟：期望值用同一时刻的本地日期，
 * 跑在午夜那一瞬间的话前后两次读可能差一天——所以凡是比日期的断言都在调用前后各读一次，
 * 落在两者之一即可。
 */

type Handler = (event: unknown, ...args: unknown[]) => unknown
const handlers = vi.hoisted(() => new Map<string, Handler>())

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: Handler) => {
      if (handlers.has(channel)) throw new Error(`重复注册 ${channel}`)
      handlers.set(channel, fn)
    },
  },
}))

let dir: string
let db: Db | null

function invoke(channel: string, ...args: unknown[]): unknown {
  const fn = handlers.get(channel)
  if (!fn) throw new Error(`没有注册 ${channel}`)
  return fn({}, ...args)
}

type History = { today: string; days: Array<{ day: string; ms: number }> }

beforeEach(() => {
  handlers.clear()
  dir = mkdtempSync(join(tmpdir(), 'shadow-study-ipc-'))
  db = openDb(join(dir, 'test.db'))
  registerStudyIpc(() => db)
})
afterEach(() => {
  db?.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('study IPC 契约', () => {
  it('八条都注册了：v2-M3 的三条 + M6 的三条 + v2.2 提示音开关的两条', () => {
    expect([...handlers.keys()].sort()).toEqual([
      'study:add',
      'study:clearAll',
      'study:getBeep',
      'study:history',
      'study:setBeep',
      'study:setGoal',
      'study:today',
      'study:total',
    ])
  })

  it('study:history 返回 { today, days }，含今天、从早到晚、补满 0', () => {
    const before = localDayKey(Date.now())
    const res = invoke('study:history', 30) as History
    const after = localDayKey(Date.now())

    expect(Object.keys(res).sort()).toEqual(['days', 'today'])
    expect([before, after]).toContain(res.today)
    expect(res.days).toHaveLength(30)
    expect(res.days.at(-1)?.day).toBe(res.today)
    expect(res.days.every((d) => d.ms === 0)).toBe(true)
    const keys = res.days.map((d) => d.day)
    expect([...keys].sort()).toEqual(keys)
    expect(new Set(keys).size).toBe(30)
  })

  it('study:history 读得到今天写进去的数', () => {
    const today = localDayKey(Date.now())
    addStudyMs(db!, [{ day: today, ms: 90_000 }], Date.now())
    const res = invoke('study:history', 30) as History
    // 午夜那一瞬间跑的话今天可能已经换了；只在没换时断言值
    if (res.today === today) expect(res.days.at(-1)).toEqual({ day: today, ms: 90_000 })
  })

  it('study:today 的 day 和 study:history 的 today 是同一天', () => {
    const t = invoke('study:today') as { day: string }
    const h = invoke('study:history', 30) as History
    const t2 = invoke('study:today') as { day: string }
    expect([t.day, t2.day]).toContain(h.today)
  })

  /**
   * 标题自己写，不用 `%j`：JSON 把 NaN / Infinity / null 都写成 `null`，
   * 红了的时候三条长得一模一样，分不清是哪一个输入（M6-1 破坏验证 K7 时发现）。
   */
  it.each([
    ['1', 1, 1],
    ['7', 7, 7],
    ['30', 30, 30],
    ['366', 366, 366],
    ['0', 1, 0],
    ['-5', 1, -5],
    ['367', 366, 367],
    ['100000', 366, 100_000],
    ['2.5', 30, 2.5],
    ['NaN', 30, Number.NaN],
    ['Infinity', 30, Number.POSITIVE_INFINITY],
    ["字符串 '30'", 30, '30'],
    ["字符串 '7'", 30, '7'],
    ['undefined', 30, undefined],
    ['null', 30, null],
    ['对象 { days: 7 }', 30, { days: 7 }],
  ] as const)('days = %s 被钳成 %d 天', (_label, n, raw) => {
    expect((invoke('study:history', raw) as History).days).toHaveLength(n)
  })

  it('clampHistoryDays 本身（纯函数）', () => {
    expect(clampHistoryDays(30)).toBe(30)
    expect(clampHistoryDays(0)).toBe(1)
    expect(clampHistoryDays(999)).toBe(366)
    expect(clampHistoryDays(1.5)).toBe(30)
    expect(clampHistoryDays('x')).toBe(30)
  })

  it('study:total 返回 { days, ms }，days 只数 ms > 0', () => {
    addStudyMs(
      db!,
      [
        { day: '2026-11-01', ms: 60_000 },
        { day: '2026-11-02', ms: 0.5 }, // 落成 0
        { day: '2020-01-01', ms: 1_000 },
      ],
      Date.now(),
    )
    expect(invoke('study:total')).toEqual({ days: 2, ms: 61_000 })
  })

  it('study:clearAll 返回 { ok, removed }，删光 study_days、目标还在', () => {
    writeStudyGoalMs(db!, 30 * 60_000)
    addStudyMs(
      db!,
      [
        { day: '2026-11-01', ms: 60_000 },
        { day: '2026-11-02', ms: 120_000 },
      ],
      Date.now(),
    )
    expect(invoke('study:clearAll')).toEqual({ ok: true, removed: { days: 2, ms: 180_000 } })
    expect(db!.prepare('SELECT COUNT(*) AS n FROM study_days').get()).toEqual({ n: 0 })
    expect((invoke('study:today') as { goalMs: number }).goalMs).toBe(30 * 60_000)
  })

  it('库没起来：history 给一串 0、total 给 0、clearAll 报错', () => {
    db!.close()
    db = null
    const h = invoke('study:history', 30) as History
    expect(h.days).toHaveLength(30)
    expect(h.days.every((d) => d.ms === 0)).toBe(true)
    expect(h.days.at(-1)?.day).toBe(h.today)
    expect(invoke('study:total')).toEqual({ days: 0, ms: 0 })
    expect(invoke('study:clearAll')).toMatchObject({ ok: false, error: { code: 'UNKNOWN' } })
  })
})
