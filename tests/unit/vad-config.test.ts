import { describe, expect, it } from 'vitest'
import {
  DEFAULT_VAD_CONFIG,
  formatVadKnob,
  isDefaultVadConfig,
  sanitizeVadConfig,
  stepVadKnob,
  toVadEngineOptions,
  VAD_LIMITS,
  VAD_MIN_SPEECH_MS,
  VAD_REDEMPTION_MS,
  vadKnobAtLimit,
  vadSilenceCountdownMs,
} from '@shared/vad-config'

describe('sanitizeVadConfig', () => {
  it('什么都没存时给默认值', () => {
    expect(sanitizeVadConfig({})).toEqual(DEFAULT_VAD_CONFIG)
  })

  it('数字字符串照收——settings 表里存的就是字符串', () => {
    expect(sanitizeVadConfig({ silenceMs: '1200' }).silenceMs).toBe(1200)
  })

  /**
   * 布尔值这一组单独列，因为 `Boolean('false')` 是 **true**——
   * 直接转的话"自动跟读怎么关不掉"，而设置页显示的是关着的。
   */
  it.each([
    ['1', true],
    ['true', true],
    ['0', false],
    ['false', false],
    [true, true],
    [false, false],
  ])('enabled 存成 %s 时读回 %s', (raw, expected) => {
    expect(sanitizeVadConfig({ enabled: raw }).enabled).toBe(expected)
  })

  it.each([
    ['null', null],
    ['空字符串', ''],
    ['非数字', 'abc'],
    ['NaN', NaN],
    ['Infinity', Infinity],
    ['undefined', undefined],
  ])('脏数据（%s）回落到默认，而不是 0', (_label, bad) => {
    expect(sanitizeVadConfig({ silenceMs: bad, speechTimeoutMs: bad, sensitivity: bad })).toEqual(
      DEFAULT_VAD_CONFIG,
    )
  })

  /**
   * 这条最要紧：`speechTimeoutMs` 变成 0 的话，每一句一停下就立刻超时，
   * 自动跟读表现为"完全不工作"，而界面上没有任何报错。
   */
  it('超出范围的钳到上下限，不是丢弃', () => {
    const low = sanitizeVadConfig({ silenceMs: -999, speechTimeoutMs: 0, sensitivity: -5 })
    expect(low.silenceMs).toBe(VAD_LIMITS.silenceMs.min)
    expect(low.speechTimeoutMs).toBe(VAD_LIMITS.speechTimeoutMs.min)
    expect(low.sensitivity).toBe(VAD_LIMITS.sensitivity.min)

    const high = sanitizeVadConfig({ silenceMs: 99_999, speechTimeoutMs: 10 ** 9, sensitivity: 999 })
    expect(high.silenceMs).toBe(VAD_LIMITS.silenceMs.max)
    expect(high.speechTimeoutMs).toBe(VAD_LIMITS.speechTimeoutMs.max)
    expect(high.sensitivity).toBe(VAD_LIMITS.sensitivity.max)
  })

  it('默认值本身落在自己的上下限之内', () => {
    for (const k of ['silenceMs', 'speechTimeoutMs', 'sensitivity'] as const) {
      expect(DEFAULT_VAD_CONFIG[k]).toBeGreaterThanOrEqual(VAD_LIMITS[k].min)
      expect(DEFAULT_VAD_CONFIG[k]).toBeLessThanOrEqual(VAD_LIMITS[k].max)
    }
  })

  it('isDefaultVadConfig 只看三个旋钮，不看总开关', () => {
    expect(isDefaultVadConfig(DEFAULT_VAD_CONFIG)).toBe(true)
    // 开着自动跟读不等于"改过参数"，「恢复默认」不该因此亮起来
    expect(isDefaultVadConfig({ ...DEFAULT_VAD_CONFIG, enabled: true })).toBe(true)
    expect(isDefaultVadConfig({ ...DEFAULT_VAD_CONFIG, silenceMs: 2000 })).toBe(false)
  })
})

/**
 * 常数之间的**隐含约束**。
 *
 * v1 TDD §7 记着断句那边的教训：`clausePauseBonusMs < softPauseMs` 破了之后，
 * 逗号永远当不成气口，而没有任何报错。VAD 这边有同一类约束，
 * 所以每条都配一条测试——破了要在这里红，而不是在真机上表现为"旋钮没用"。
 */
describe('隐含约束', () => {
  it('silenceMs 的下限不低于 vad-web 的宽限期，否则倒计时恒为 0、旋钮下半程失效', () => {
    expect(VAD_LIMITS.silenceMs.min).toBeGreaterThanOrEqual(VAD_REDEMPTION_MS)
  })

  it('默认的 silenceMs 严格大于宽限期，默认配置下倒计时必须真的存在', () => {
    expect(DEFAULT_VAD_CONFIG.silenceMs).toBeGreaterThan(VAD_REDEMPTION_MS)
    expect(vadSilenceCountdownMs(DEFAULT_VAD_CONFIG.silenceMs)).toBeGreaterThan(0)
  })

  it('等开口的时间必须比"读完一句"的判定长，否则一开口就先超时了', () => {
    expect(VAD_LIMITS.speechTimeoutMs.min).toBeGreaterThanOrEqual(VAD_LIMITS.silenceMs.max)
  })

  it('倒计时把宽限期扣掉了——silenceMs 是"总"时长，不能把同一段静音数两遍', () => {
    expect(vadSilenceCountdownMs(1000)).toBe(1000 - VAD_REDEMPTION_MS)
    expect(vadSilenceCountdownMs(VAD_REDEMPTION_MS - 100)).toBe(0)
  })
})

describe('灵敏度 → vad-web 参数', () => {
  it('默认灵敏度落在 vad-web 自己的默认阈值上（M4 就是按这个验过的）', () => {
    const o = toVadEngineOptions(DEFAULT_VAD_CONFIG)
    expect(o.positiveSpeechThreshold).toBe(0.3)
    expect(o.negativeSpeechThreshold).toBe(0.15)
  })

  it('调高灵敏度 = 阈值变低 = 更小的声音也算说话', () => {
    const low = toVadEngineOptions({ ...DEFAULT_VAD_CONFIG, sensitivity: 0 })
    const high = toVadEngineOptions({ ...DEFAULT_VAD_CONFIG, sensitivity: 100 })
    expect(high.positiveSpeechThreshold).toBeLessThan(low.positiveSpeechThreshold)
  })

  it('阈值始终在 (0,1) 内，且静音阈值严格低于人声阈值', () => {
    for (let s = VAD_LIMITS.sensitivity.min; s <= VAD_LIMITS.sensitivity.max; s += 5) {
      const o = toVadEngineOptions({ ...DEFAULT_VAD_CONFIG, sensitivity: s })
      expect(o.positiveSpeechThreshold).toBeGreaterThan(0)
      expect(o.positiveSpeechThreshold).toBeLessThan(1)
      // 两者相等会让概率在阈值附近抖动时疯狂 start/end
      expect(o.negativeSpeechThreshold).toBeLessThan(o.positiveSpeechThreshold)
      expect(o.negativeSpeechThreshold).toBeGreaterThan(0)
    }
  })

  /**
   * M4 真机验过"键盘声不会误触发"，靠的就是 minSpeechMs——
   * 敲键盘是几十毫秒的脉冲，够不着这个门槛。调小它等于把那次验证作废。
   */
  it('最短说话时长保持 400ms，灵敏度怎么调都不变', () => {
    for (const s of [0, 50, 100]) {
      expect(toVadEngineOptions({ ...DEFAULT_VAD_CONFIG, sensitivity: s }).minSpeechMs).toBe(
        VAD_MIN_SPEECH_MS,
      )
    }
  })

  it('脏配置也能算出合法参数（映射自己先清洗一遍）', () => {
    const o = toVadEngineOptions({ ...DEFAULT_VAD_CONFIG, sensitivity: NaN })
    expect(o).toEqual(toVadEngineOptions(DEFAULT_VAD_CONFIG))
  })
})

describe('「− 数值 +」（v2.3：跟读区那一行的三个微调）', () => {
  it('按一下走一步，到头了停在头上', () => {
    expect(stepVadKnob(1000, 'silenceMs', 1)).toBe(1100)
    expect(stepVadKnob(1000, 'silenceMs', -1)).toBe(900)
    expect(stepVadKnob(8000, 'speechTimeoutMs', 1)).toBe(9000)
    expect(stepVadKnob(50, 'sensitivity', 1)).toBe(60)
    expect(stepVadKnob(VAD_LIMITS.silenceMs.max, 'silenceMs', 1)).toBe(VAD_LIMITS.silenceMs.max)
    expect(stepVadKnob(VAD_LIMITS.sensitivity.min, 'sensitivity', -1)).toBe(VAD_LIMITS.sensitivity.min)
  })

  it('库里是 v2.1 滑块留下的、不在步长上的值：先走到这个方向上最近的那一格，回得到默认值', () => {
    expect(stepVadKnob(55, 'sensitivity', -1)).toBe(50)
    expect(stepVadKnob(55, 'sensitivity', 1)).toBe(60)
    expect(stepVadKnob(1050, 'silenceMs', -1)).toBe(1000)
  })

  it('到没到头：按钮据此变灰', () => {
    expect(vadKnobAtLimit(VAD_LIMITS.speechTimeoutMs.max, 'speechTimeoutMs', 1)).toBe(true)
    expect(vadKnobAtLimit(VAD_LIMITS.speechTimeoutMs.max, 'speechTimeoutMs', -1)).toBe(false)
    expect(vadKnobAtLimit(VAD_LIMITS.silenceMs.min, 'silenceMs', -1)).toBe(true)
  })

  it('显示：静音一位小数的秒，等开口整秒，灵敏度一个数', () => {
    expect(formatVadKnob('silenceMs', 1000)).toBe('1.0 秒')
    expect(formatVadKnob('silenceMs', 400)).toBe('0.4 秒')
    expect(formatVadKnob('speechTimeoutMs', 8000)).toBe('8 秒')
    expect(formatVadKnob('sensitivity', 50)).toBe('50')
  })

  it('默认值都落在步长上（一开始就在格子上，按几下能精确回来）', () => {
    for (const k of ['silenceMs', 'speechTimeoutMs', 'sensitivity'] as const) {
      const { min, step } = VAD_LIMITS[k]
      expect(Number.isInteger((DEFAULT_VAD_CONFIG[k] - min) / step), k).toBe(true)
    }
  })
})
