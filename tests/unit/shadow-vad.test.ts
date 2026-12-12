import { describe, expect, it } from 'vitest'
import {
  IDLE_AUTO_SHADOW,
  isAutoRecording,
  isListening,
  stepAutoShadow,
  type AutoShadowEvent,
  type AutoShadowState,
} from '@shared/shadow-vad'
import { DEFAULT_VAD_CONFIG, VAD_LIMITS, vadSilenceCountdownMs } from '@shared/vad-config'

/**
 * 自动跟读的状态机（v2.3 加回来）。纯函数，拿假事件驱动：
 * 什么时候开麦、什么时候算"正在录"、什么时候替用户按「继续」、什么时候不再等。
 */
const ON = { ...DEFAULT_VAD_CONFIG, enabled: true }
const COUNTDOWN = vadSilenceCountdownMs(ON.silenceMs)

/** 依次喂一串事件，返回最后的状态和途中出现过的动作 */
function run(events: AutoShadowEvent[], config = ON, from: AutoShadowState = IDLE_AUTO_SHADOW) {
  let state = from
  const actions: string[] = []
  const newPasses: number[] = []
  for (const e of events) {
    const step = stepAutoShadow(state, e, config)
    state = step.state
    if (step.action) actions.push(step.action)
    if (step.newPass) newPasses.push(state.unit)
  }
  return { state, actions, newPasses }
}

describe('一遍完整的自动跟读', () => {
  it('停下 → 等开口 → 开口（正在录）→ 停嘴（倒计时）→ 倒计时到 → 替用户按继续', () => {
    let r = run([{ type: 'sync', unit: 3, at: 0 }])
    expect(r.state.phase).toBe('wait_speech')
    expect(isListening(r.state)).toBe(true)
    expect(isAutoRecording(r.state)).toBe(false)
    expect(r.newPasses).toEqual([3])

    r = run([{ type: 'speech-start', at: 500 }], ON, r.state)
    expect(r.state.phase).toBe('speaking')
    expect(isAutoRecording(r.state)).toBe(true)

    r = run([{ type: 'speech-end', at: 2500 }], ON, r.state)
    expect(r.state.phase).toBe('silence')
    expect(isAutoRecording(r.state), '倒计时里界面仍是「正在录」').toBe(true)

    r = run([{ type: 'tick', at: 2500 + COUNTDOWN - 1 }], ON, r.state)
    expect(r.actions).toEqual([])
    r = run([{ type: 'tick', at: 2500 + COUNTDOWN }], ON, r.state)
    expect(r.actions).toEqual(['continue'])
    expect(r.state).toEqual(IDLE_AUTO_SHADOW)
  })

  it('倒计时里又开口：回到正在听，倒计时作废', () => {
    const r = run([
      { type: 'sync', unit: 0, at: 0 },
      { type: 'speech-start', at: 100 },
      { type: 'speech-end', at: 1000 },
      { type: 'speech-start', at: 1200 },
      { type: 'tick', at: 1000 + COUNTDOWN + 50 },
    ])
    expect(r.state.phase).toBe('speaking')
    expect(r.actions).toEqual([])
  })

  it('静多久算读完调到最短（倒计时为 0）：说完当场继续，不等下一跳', () => {
    const fast = { ...ON, silenceMs: VAD_LIMITS.silenceMs.min }
    const r = run(
      [
        { type: 'sync', unit: 0, at: 0 },
        { type: 'speech-start', at: 100 },
        { type: 'speech-end', at: 900 },
      ],
      fast,
    )
    expect(r.actions).toEqual(['continue'])
  })
})

describe('误触发（咳嗽、点鼠标）', () => {
  it('还没开口时：回去等开口，等待时钟拨回零（人在电脑前，不该被判超时）', () => {
    const r = run([
      { type: 'sync', unit: 0, at: 0 },
      { type: 'speech-start', at: 7000 },
      { type: 'misfire', at: 7300 },
      { type: 'tick', at: 7300 + ON.speechTimeoutMs - 1 },
    ])
    expect(r.state.phase).toBe('wait_speech')
    expect(isAutoRecording(r.state)).toBe(false)
  })

  it('已经读过一段之后：回到倒计时，界面继续是「正在录」（刚录的那半句不能看起来像没录）', () => {
    const r = run([
      { type: 'sync', unit: 0, at: 0 },
      { type: 'speech-start', at: 100 },
      { type: 'speech-end', at: 1500 },
      { type: 'speech-start', at: 1700 },
      { type: 'misfire', at: 1900 },
    ])
    expect(r.state.phase).toBe('silence')
    expect(isAutoRecording(r.state)).toBe(true)
    // 从误触发那一刻重新数
    expect(run([{ type: 'tick', at: 1900 + COUNTDOWN }], ON, r.state).actions).toEqual(['continue'])
  })
})

describe('等太久没开口', () => {
  it('超时 → 退回手动、关麦，本句不再等；之后的 sync 不会重新开始等', () => {
    const r = run([
      { type: 'sync', unit: 2, at: 0 },
      { type: 'tick', at: ON.speechTimeoutMs },
      { type: 'sync', unit: 2, at: ON.speechTimeoutMs + 200 },
      { type: 'speech-start', at: ON.speechTimeoutMs + 400 },
    ])
    expect(r.state.phase).toBe('timed_out')
    expect(isListening(r.state)).toBe(false)
    expect(r.actions).toEqual([])
  })
})

describe('用户自己动手（回车录音 / 结束录音、回听）', () => {
  it('这一句交给用户：关麦、不续播，之后说话、倒计时都不算', () => {
    const r = run([
      { type: 'sync', unit: 1, at: 0 },
      { type: 'speech-start', at: 100 },
      { type: 'speech-end', at: 900 },
      { type: 'takeover', at: 1000 },
      { type: 'tick', at: 1000 + COUNTDOWN + 500 },
      { type: 'speech-start', at: 5000 },
      { type: 'sync', unit: 1, at: 5100 },
    ])
    expect(r.state.phase).toBe('standby')
    expect(isListening(r.state)).toBe(false)
    expect(isAutoRecording(r.state)).toBe(false)
    expect(r.actions).toEqual([])
  })

  it('没在为哪一句听的时候是空操作', () => {
    expect(run([{ type: 'takeover', at: 0 }]).state).toEqual(IDLE_AUTO_SHADOW)
  })
})

describe('sync：从播放器状态推出来，不靠成对的开关', () => {
  it('同一句反复 sync（每 200ms 一次）不重置时钟，超时照样会到', () => {
    const r = run([
      { type: 'sync', unit: 0, at: 0 },
      { type: 'sync', unit: 0, at: 200 },
      { type: 'sync', unit: 0, at: 400 },
      { type: 'tick', at: ON.speechTimeoutMs },
    ])
    expect(r.state.phase).toBe('timed_out')
    expect(r.newPasses).toEqual([0])
  })

  it('换句 = 新的一遍（上一句的半个判定不残留）；回到同一句但中间离开过 = 也是新的一遍', () => {
    const r = run([
      { type: 'sync', unit: 0, at: 0 },
      { type: 'speech-start', at: 100 },
      { type: 'sync', unit: 1, at: 200 },
      { type: 'sync', unit: -1, at: 300 },
      { type: 'sync', unit: 1, at: 400 },
    ])
    expect(r.state).toMatchObject({ phase: 'wait_speech', unit: 1, heard: false })
    expect(r.newPasses).toEqual([0, 1, 1])
  })

  it('不该听（-1）时一切事件都丢掉——上一句的尾巴不能算进下一句', () => {
    const r = run([
      { type: 'sync', unit: 0, at: 0 },
      { type: 'speech-start', at: 100 },
      { type: 'sync', unit: -1, at: 200 },
      { type: 'speech-end', at: 300 },
      { type: 'tick', at: 300 + COUNTDOWN + 10 },
    ])
    expect(r.state).toEqual(IDLE_AUTO_SHADOW)
    expect(r.actions).toEqual([])
  })
})
