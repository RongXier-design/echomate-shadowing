import { describe, expect, it } from 'vitest'
import {
  continueTarget,
  DEFAULT_PLAY_OPTIONS,
  isPlayRate,
  jumpSettled,
  PLAY_RATES,
  sanitizePlayOptions,
  unitEndAction,
} from '@shared/play-options'
import type { ShadowUnit } from '@shared/types'

const unit = (text: string, extra: Partial<ShadowUnit> = {}): ShadowUnit => ({
  index: 0,
  startMs: 0,
  endMs: 2000,
  text,
  ...extra,
})

/** 一句正常的话、换人开头的两字附和、只有非语音标记的单元 */
const SPEECH = unit('I want to talk about public speaking.')
const BACKCHANNEL = unit('All right.', { speakerChange: true })
const MUSIC = unit('[Music]')

describe('默认值', () => {
  it('不循环、每句播完停下、1×', () => {
    expect(DEFAULT_PLAY_OPTIONS).toEqual({ loop: false, pauseAtEnd: true, rate: 1 })
  })

  it('三档速度是 0.75 / 1 / 1.25', () => {
    expect([...PLAY_RATES]).toEqual([0.75, 1, 1.25])
    expect(isPlayRate(1.25)).toBe(true)
    // 原生齿轮里能选到的别的值不算
    expect(isPlayRate(1.5)).toBe(false)
    expect(isPlayRate(NaN)).toBe(false)
  })
})

describe('sanitizePlayOptions', () => {
  it('老数据没有这几个字段：全部取默认值', () => {
    expect(sanitizePlayOptions({})).toEqual(DEFAULT_PLAY_OPTIONS)
    expect(sanitizePlayOptions({ loop: null, pauseAtEnd: null, rate: null })).toEqual(DEFAULT_PLAY_OPTIONS)
  })

  it('settings 表里存的是字符串：1 / 0 和数字字符串照收', () => {
    expect(sanitizePlayOptions({ loop: '1', pauseAtEnd: '0', rate: '1.25' })).toEqual({
      loop: true,
      pauseAtEnd: false,
      rate: 1.25,
    })
    expect(sanitizePlayOptions({ loop: '0', pauseAtEnd: '1', rate: '0.75' })).toEqual({
      loop: false,
      pauseAtEnd: true,
      rate: 0.75,
    })
  })

  it('IPC 过来的是布尔和数字', () => {
    expect(sanitizePlayOptions({ loop: true, pauseAtEnd: false, rate: 0.75 })).toEqual({
      loop: true,
      pauseAtEnd: false,
      rate: 0.75,
    })
  })

  /**
   * 关着的「每句播完停下」存的是 '0'，而 '0' 是真值：
   * 拿 Boolean() 读的话，用户关掉的开关重启后自己打开了。
   */
  it("'0' 读回来是关，不是开", () => {
    expect(sanitizePlayOptions({ pauseAtEnd: '0' }).pauseAtEnd).toBe(false)
  })

  it.each([
    ['空字符串', ''],
    ['乱写的字', 'abc'],
    ['数字 2', 2],
    ['undefined', undefined],
  ])('开关的脏值（%s）回默认，不靠真假值猜', (_label, bad) => {
    const clean = sanitizePlayOptions({ loop: bad, pauseAtEnd: bad })
    expect(clean.loop).toBe(false)
    expect(clean.pauseAtEnd).toBe(true)
  })

  it.each([
    ['空字符串', ''],
    ['非数字', 'abc'],
    ['0', 0],
    ['NaN', NaN],
    ['三档之外的 1.5', 1.5],
    ['负数', -1],
  ])('速度的脏值（%s）回 1×，不吸附到别的档', (_label, bad) => {
    expect(sanitizePlayOptions({ rate: bad }).rate).toBe(1)
  })
})

describe('unitEndAction：播到句末做什么', () => {
  const combos = {
    默认: { pauseAtEnd: true, loop: false },
    停下加循环: { pauseAtEnd: true, loop: true },
    连续播放: { pauseAtEnd: false, loop: false },
    只循环: { pauseAtEnd: false, loop: true },
  }

  it('停下=开，循环=关：正常的句子停下，和以前一样', () => {
    expect(unitEndAction(combos.默认, SPEECH)).toBe('pause')
  })

  it('停下=开，循环=开：句末照常停下等用户', () => {
    expect(unitEndAction(combos.停下加循环, SPEECH)).toBe('pause')
  })

  it('停下=关，循环=关：不停，接着播下一句', () => {
    expect(unitEndAction(combos.连续播放, SPEECH)).toBe('advance')
  })

  it('停下=关，循环=开：不停，从句首重播', () => {
    expect(unitEndAction(combos.只循环, SPEECH)).toBe('replay')
  })

  it('循环关着时，不停的那些单元照旧直接过（附和、非语音）', () => {
    expect(unitEndAction(combos.默认, BACKCHANNEL)).toBe('advance')
    expect(unitEndAction(combos.默认, MUSIC)).toBe('advance')
    expect(unitEndAction(combos.连续播放, BACKCHANNEL)).toBe('advance')
  })

  it('用户主动选中的附和照旧会停；停下关着时主动选中也不停', () => {
    expect(unitEndAction(combos.默认, BACKCHANNEL, true)).toBe('pause')
    expect(unitEndAction(combos.连续播放, BACKCHANNEL, true)).toBe('advance')
  })

  /**
   * 循环的是用户当前所在的这一句：把它当成主动选中的。
   * 不这样的话，循环开着停在一个两字附和上，句末会自己滑到下一句去。
   */
  it('循环开着时，附和和非语音也按"用户选中的这一句"处理，不会自己滑走', () => {
    expect(unitEndAction(combos.停下加循环, BACKCHANNEL)).toBe('pause')
    expect(unitEndAction(combos.停下加循环, MUSIC)).toBe('pause')
    expect(unitEndAction(combos.只循环, BACKCHANNEL)).toBe('replay')
    expect(unitEndAction(combos.只循环, MUSIC)).toBe('replay')
  })

  it('没有这一句时一律往下走：重播一个不存在的句子会卡死', () => {
    for (const options of Object.values(combos)) {
      expect(unitEndAction(options, undefined)).toBe('advance')
    }
  })
})

describe('continueTarget：「继续」/ 空格接哪一句', () => {
  it('循环关着是下一句，开着是这一句再来一遍', () => {
    expect(continueTarget({ loop: false })).toBe('next')
    expect(continueTarget({ loop: true })).toBe('same')
  })

  it('和停不停无关：四种组合只看循环', () => {
    for (const pauseAtEnd of [true, false]) {
      expect(continueTarget({ loop: true, pauseAtEnd } as { loop: boolean })).toBe('same')
      expect(continueTarget({ loop: false, pauseAtEnd } as { loop: boolean })).toBe('next')
    }
  })
})

describe('刚跳到句首：读到的位置能不能拿来判句末', () => {
  const U = { startMs: 121200, endMs: 121600 }

  it('位置已经在句内 → 落定了，不看时间', () => {
    expect(jumpSettled(U, 121200, 0, 1)).toBe(true)
    expect(jumpSettled(U, 121599, 10, 2)).toBe(true)
  })

  it('还在句末之外、时间还不够播完这一句 → 那是跳之前的旧位置，再等', () => {
    expect(jumpSettled(U, 121602, 0, 1)).toBe(false)
    expect(jumpSettled(U, 121602, 200, 1)).toBe(false)
    expect(jumpSettled(U, 121602, 199, 2)).toBe(false)
  })

  it('短句：过去的时间按速度已经够播完它 → 在句末之外是正常的（2× 下 400ms 的一句，一跳就到）', () => {
    expect(jumpSettled(U, 121600, 200, 2)).toBe(true)
    expect(jumpSettled(U, 121602, 400, 1)).toBe(true)
    expect(jumpSettled(U, 121650, 320, 1.25)).toBe(true)
  })

  it('长句照旧：过了句末也要等够整句的时长', () => {
    const long = { startMs: 0, endMs: 3000 }
    expect(jumpSettled(long, 3050, 200, 1)).toBe(false)
    expect(jumpSettled(long, 3050, 2400, 1.25)).toBe(true)
  })

  it('速度报上来不像话（0、NaN）时按原速算，不会永远等下去', () => {
    expect(jumpSettled(U, 121602, 400, 0)).toBe(true)
    expect(jumpSettled(U, 121602, 400, NaN)).toBe(true)
    expect(jumpSettled(U, 121602, 100, NaN)).toBe(false)
  })
})
