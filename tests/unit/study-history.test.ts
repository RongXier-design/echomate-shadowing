import { describe, expect, it } from 'vitest'
import {
  cellAriaLabel,
  formatStudyTotal,
  formatStudyDuration,
  studyTier,
} from '@shared/study-history'

/**
 * 打卡面板的分档与时长写法（v2.1-M6，TDD §9.0 决定 A / C / 8）。
 *
 * 档位一律**卡在边界上**测（K6 那一刀：`<` 改成 `<=` 要在这里红）：
 * 左闭右开，15:00 整是 2 档、30:00 整是 3 档、60:00 整是最深一档。
 */

const SEC = 1_000
const MIN = 60 * SEC
const HOUR = 60 * MIN

describe('studyTier（决定 A：固定五档、左闭右开）', () => {
  it.each([
    [0, 0],
    [1, 1],
    [15 * MIN - 1, 1],
    [15 * MIN, 2],
    [30 * MIN - 1, 2],
    [30 * MIN, 3],
    [60 * MIN - 1, 3],
    [60 * MIN, 4],
    [10 * HOUR, 4],
  ])('%d ms → %d 档', (ms, tier) => {
    expect(studyTier(ms)).toBe(tier)
  })

  it('0 档只表示 ms = 0：哪怕 1ms 也是 1 档', () => {
    expect(studyTier(1)).toBe(1)
  })

  it('负数 / NaN / Infinity 按 0 算', () => {
    for (const bad of [-1, -HOUR, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(studyTier(bad)).toBe(0)
    }
  })
})

describe('formatStudyDuration（决定 C：分钟一律向下取整）', () => {
  it.each([
    [0, '0 分钟'],
    [1, '不到 1 分钟'],
    [59_999, '不到 1 分钟'],
    [MIN, '1 分钟'],
    [MIN + 59_999, '1 分钟'],
    [25 * MIN, '25 分钟'],
    [59 * MIN, '59 分钟'],
    [HOUR - 1, '59 分钟'],
    [HOUR, '1 小时'],
    [HOUR + 5 * MIN, '1 小时 5 分钟'],
    [4 * HOUR, '4 小时'],
    [4 * HOUR + 10 * MIN, '4 小时 10 分钟'],
    [4 * HOUR + 10 * MIN + 59_999, '4 小时 10 分钟'],
    [4 * HOUR + 59 * MIN + 59_999, '4 小时 59 分钟'],
    [30 * HOUR, '30 小时'],
  ])('%d ms →「%s」', (ms, text) => {
    expect(formatStudyDuration(ms)).toBe(text)
  })

  it('宁可少说不说多：差 1ms 到整点仍写成上一个分钟数', () => {
    expect(formatStudyDuration(2 * HOUR - 1)).toBe('1 小时 59 分钟')
  })

  it('负数 / NaN / Infinity 按 0 算', () => {
    for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(formatStudyDuration(bad)).toBe('0 分钟')
    }
  })
})

describe('formatStudyTotal（浮层底下累计那一行）', () => {
  it.each([
    [0, '0 分钟'],
    [59_999, '不到 1 分钟'],
    [25 * MIN, '25 分钟'],
    [HOUR - 1, '59 分钟'],
    [HOUR, '1 小时'],
    [HOUR + 5 * MIN, '1 小时 5 分'],
    [12 * HOUR + 40 * MIN, '12 小时 40 分'],
    [30 * HOUR, '30 小时'],
  ])('%d ms →「%s」', (ms, text) => {
    expect(formatStudyTotal(ms)).toBe(text)
  })

  /** 只是写法短一个字，分钟数必须和确认框里那一种同一个口径——逐秒扫一遍 0~2 小时 */
  it('和 formatStudyDuration 只差带小时时末尾那个「钟」字', () => {
    for (let ms = 0; ms <= 2 * HOUR; ms += SEC) {
      const full = formatStudyDuration(ms)
      const short = formatStudyTotal(ms)
      expect(short === full || `${short}钟` === full, `${ms}: ${short} / ${full}`).toBe(true)
    }
  })
})

/* ───────── 日历格子的读屏文字（v2.1-M6-2）───────── */

describe('cellAriaLabel（§9.2）', () => {
  it.each([
    ['2026-11-28', 41 * MIN, '11月28日 学习 41 分钟'],
    ['2026-11-30', 0, '11月30日 没有学习记录'],
    ['2026-12-01', 30 * SEC, '12月1日 学习 不到 1 分钟'],
    ['2026-12-02', HOUR + 4 * MIN, '12月2日 学习 1 小时 4 分钟'],
    ['2026-12-03', Number.NaN, '12月3日 没有学习记录'],
  ])('%s / %d ms → %s', (day, ms, label) => {
    expect(cellAriaLabel(day, ms)).toBe(label)
  })
})
