import { describe, expect, it } from 'vitest'
import {
  initialShadowIndex,
  isSpeechUnit,
  nextUnitIndex,
  reachedUnitEnd,
} from '@shared/shadow'
import type { ShadowUnit } from '@shared/types'

function u(index: number, startMs: number, endMs: number): ShadowUnit {
  return { index, text: `s${index}`, startMs, endMs }
}

// 三句，中间留了空隙（2000-2500、4000-5000 没人说话）
const units = [u(0, 0, 2000), u(1, 2500, 4000), u(2, 5000, 7000)]

describe('reachedUnitEnd', () => {
  it('还没到末尾时不触发', () => {
    expect(reachedUnitEnd(units, 0, 0)).toBe(false)
    expect(reachedUnitEnd(units, 0, 1999)).toBe(false)
  })

  it('到达或越过末尾时触发', () => {
    expect(reachedUnitEnd(units, 0, 2000)).toBe(true)
    // 200ms 轮询必然会越过一点，越过也要算到
    expect(reachedUnitEnd(units, 0, 2180)).toBe(true)
  })

  it('index 为 -1（没在跟读）时永远不触发', () => {
    expect(reachedUnitEnd(units, -1, 999_999)).toBe(false)
  })

  it('index 越界时不崩溃也不触发', () => {
    expect(reachedUnitEnd(units, 99, 999_999)).toBe(false)
    expect(reachedUnitEnd([], 0, 999_999)).toBe(false)
  })
})

describe('nextUnitIndex', () => {
  it('推进到下一句', () => {
    expect(nextUnitIndex(units, 0)).toBe(1)
    expect(nextUnitIndex(units, 1)).toBe(2)
  })

  it('最后一句之后返回 -1，表示不再拦截', () => {
    expect(nextUnitIndex(units, 2)).toBe(-1)
  })

  it('从"没在跟读"推进到第一句', () => {
    expect(nextUnitIndex(units, -1)).toBe(0)
  })

  it('空文本返回 -1', () => {
    expect(nextUnitIndex([], 0)).toBe(-1)
  })
})

describe('initialShadowIndex', () => {
  it('从当前位置所在的句子开始跟读', () => {
    expect(initialShadowIndex(units, 1000)).toBe(0)
    expect(initialShadowIndex(units, 3000)).toBe(1)
    expect(initialShadowIndex(units, 6000)).toBe(2)
  })

  it('句间空隙里算作上一句，不会跳过没读完的那句', () => {
    expect(initialShadowIndex(units, 2200)).toBe(0)
  })

  /**
   * 回归点：第一句开始前（片头音乐）位置解析出来是 -1，
   * 直接拿去做边界判断会永远不成立——开了跟读模式却毫无反应。
   */
  it('位置还在第一句之前时落到第 0 句，而不是 -1', () => {
    expect(initialShadowIndex([u(0, 1570, 5000)], 0)).toBe(0)
    expect(initialShadowIndex([u(0, 1570, 5000)], 1569)).toBe(0)
  })

  it('没有字幕时返回 -1', () => {
    expect(initialShadowIndex([], 1000)).toBe(-1)
  })
})

/**
 * BACKLOG 第 14 条（设计原则）：跟读只在**有英语语音**处停顿。
 * 自动跟读时尤其要紧——非语音段停下来等开口，等的是一个永远不会来的跟读。
 */
describe('isSpeechUnit', () => {
  const unit = (text: string): ShadowUnit => ({ index: 0, text, startMs: 0, endMs: 1 })

  it('正常句子算有语音', () => {
    expect(isSpeechUnit(unit('And that is how it started.'))).toBe(true)
  })

  it.each(['[Music]', '[Applause]', '(Laughter)', '♪ ♪', '♪♪♪', '>>', '[Applause] [Music]'])(
    '只有非语音标记的单元（%s）不算有语音',
    (text) => {
      expect(isSpeechUnit(unit(text))).toBe(false)
    },
  )

  it('句子里夹着标记时仍算有语音——话还在，不能整句跳过', () => {
    expect(isSpeechUnit(unit('[Music] Stay hungry, stay foolish.'))).toBe(true)
    expect(isSpeechUnit(unit('>> So I went back.'))).toBe(true)
  })

  it('空文本和不存在的单元都不算有语音', () => {
    expect(isSpeechUnit(unit(''))).toBe(false)
    expect(isSpeechUnit(unit('   '))).toBe(false)
    expect(isSpeechUnit(undefined)).toBe(false)
  })

  it('只剩标点的单元不算有语音', () => {
    expect(isSpeechUnit(unit('—'))).toBe(false)
    expect(isSpeechUnit(unit('...'))).toBe(false)
  })
})

describe('跟读一整轮的推进顺序', () => {
  it('逐句推进，到末尾后停止拦截', () => {
    let index = initialShadowIndex(units, 0)
    const visited: number[] = []

    // 模拟：播到句末 → 继续 → 播到句末 → …
    while (index >= 0) {
      visited.push(index)
      expect(reachedUnitEnd(units, index, units[index].endMs)).toBe(true)
      index = nextUnitIndex(units, index)
    }

    expect(visited).toEqual([0, 1, 2])
  })
})
