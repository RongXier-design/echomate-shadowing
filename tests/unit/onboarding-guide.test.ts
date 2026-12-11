import { describe, expect, it } from 'vitest'
import {
  advanceGuide,
  guideCopy,
  guideKeyAllowed,
  guideTarget,
  guideUnlocked,
  type GuideSnapshot,
  type GuideStep,
} from '../../src/onboarding/guide'

/**
 * 上手引导的规则（设计稿 Guide1～5、GuideNoMic）。
 *
 * 这套引导的全部意义是"**每一步等用户真的做了才前进**"。下面每一组都是成对的：
 * 做了 → 前进；没做成 → 留在原地（或者退回该重做的那一步）。只写前一半的话，
 * 一个"无论如何都前进"的实现也是绿的。
 */

/** 刚加载完：第 1 句，还没开始播 */
const READY: GuideSnapshot = {
  paused: false,
  playing: false,
  rec: 'idle',
  hasRecording: false,
  micFailed: false,
  reviewing: false,
}
const PLAYING: GuideSnapshot = { ...READY, playing: true }
/** 这一句播完，停下等用户 */
const TURN: GuideSnapshot = { ...READY, paused: true }
const RECORDING: GuideSnapshot = { ...TURN, rec: 'recording' }
const RECORDED: GuideSnapshot = { ...TURN, hasRecording: true }
const REVIEWING: GuideSnapshot = { ...RECORDED, reviewing: true }

describe('有麦克风：听 → 录 → 停 → 回听 → 完成', () => {
  it('第一步等的是"这一句播完停下"，不是"按了播放"', () => {
    expect(advanceGuide('listen', READY, true)).toBe('listen')
    expect(advanceGuide('listen', PLAYING, true)).toBe('listen')
    expect(advanceGuide('listen', TURN, true)).toBe('record')
  })

  it('第二步等的是麦克风真的开了：正在打开时不算', () => {
    expect(advanceGuide('record', TURN, true)).toBe('record')
    expect(advanceGuide('record', { ...TURN, rec: 'starting' }, true)).toBe('record')
    expect(advanceGuide('record', RECORDING, true)).toBe('stop')
  })

  it('第三步等的是录音真的存下了', () => {
    expect(advanceGuide('stop', RECORDING, true)).toBe('stop')
    expect(advanceGuide('stop', RECORDED, true)).toBe('review')
  })

  it('结束了但没录下来（太短、没存上）：回去再录，不停在一个没有回听按钮的"回听"上', () => {
    expect(advanceGuide('stop', TURN, true)).toBe('record')
    expect(advanceGuide('review', TURN, true)).toBe('record')
  })

  it('第四步等的是回听真的播过一次：开始播不算完，播完才算', () => {
    expect(advanceGuide('review', RECORDED, true)).toBe('review')
    expect(advanceGuide('review', REVIEWING, true)).toBe('reviewing')
    expect(advanceGuide('reviewing', REVIEWING, true)).toBe('reviewing')
    expect(advanceGuide('reviewing', RECORDED, true)).toBe('finish')
  })

  it('回听那一步里按 ↩ 重录：回到"结束录音"，录完再回听', () => {
    expect(advanceGuide('review', { ...RECORDED, rec: 'recording' }, true)).toBe('stop')
    expect(advanceGuide('reviewing', { ...RECORDED, rec: 'recording' }, true)).toBe('stop')
  })

  it('按 ↩ 才发现系统不给麦克风：改走没有麦克风的那条路，不卡住', () => {
    expect(advanceGuide('record', { ...TURN, micFailed: true }, true)).toBe('speak')
  })

  it('完成之后不再动', () => {
    for (const s of [READY, PLAYING, TURN, RECORDING, RECORDED, REVIEWING]) {
      expect(advanceGuide('finish', s, true)).toBe('finish')
    }
  })
})

describe('没有麦克风：听 → 开口读、按 Space 继续 → 完成', () => {
  it('听完直接到"开口读"，跳过录音和回听', () => {
    expect(advanceGuide('listen', TURN, false)).toBe('speak')
  })

  it('等的是用户按了继续（视频往下走了）', () => {
    expect(advanceGuide('speak', TURN, false)).toBe('speak')
    expect(advanceGuide('speak', PLAYING, false)).toBe('finish')
  })
})

describe('亮着的按钮和点得动的按钮', () => {
  const cases: Array<[GuideStep, GuideSnapshot, string | null, string[]]> = [
    ['listen', READY, 'continue', ['continue']],
    // 句子正在播：什么都不用按，也什么都按不动（按「继续」会跳过这一句）
    ['listen', PLAYING, null, []],
    ['record', TURN, 'record', ['record']],
    ['stop', RECORDING, 'record', ['record']],
    ['review', RECORDED, 'compare', ['compare', 'listen', 'record']],
    ['reviewing', REVIEWING, 'compare', ['compare', 'listen', 'record', 'stop-review']],
    ['speak', TURN, 'continue', ['continue']],
  ]

  it.each(cases)('%s：亮 %j，放行 %j', (step, snap, target, unlocked) => {
    expect(guideTarget(step, snap)).toBe(target)
    expect([...guideUnlocked(step, snap)].sort()).toEqual([...unlocked].sort())
  })

  it('亮着的那个按钮一定点得动', () => {
    for (const [step, snap] of cases) {
      const target = guideTarget(step, snap)
      if (target) expect(guideUnlocked(step, snap).has(target)).toBe(true)
    }
  })

  it('完成页全部放开，也不再有亮着的按钮', () => {
    expect(guideTarget('finish', RECORDED)).toBeNull()
    expect(guideUnlocked('finish', RECORDED).size).toBe(8)
  })
})

describe('快捷键和按钮是同一套规矩', () => {
  it('第一步只收 Space；↓ / O 和它们的备用键 R / C 一样被锁住', () => {
    expect(guideKeyAllowed('Space', 'listen', READY)).toBe(true)
    for (const code of ['Enter', 'ArrowDown', 'KeyR', 'ArrowLeft', 'ArrowRight', 'KeyL', 'KeyO', 'KeyC', 'KeyM']) {
      expect(guideKeyAllowed(code, 'listen', READY)).toBe(false)
    }
  })

  it('句子正在播时 Space 也不收：否则会把这一句跳过去', () => {
    expect(guideKeyAllowed('Space', 'listen', PLAYING)).toBe(false)
  })

  it('录音那两步只收 ↩（含小键盘的）', () => {
    expect(guideKeyAllowed('Enter', 'record', TURN)).toBe(true)
    expect(guideKeyAllowed('NumpadEnter', 'stop', RECORDING)).toBe(true)
    for (const code of ['ArrowDown', 'KeyR', 'KeyO', 'KeyC']) {
      expect(guideKeyAllowed(code, 'record', TURN), code).toBe(false)
      expect(guideKeyAllowed(code, 'stop', RECORDING), code).toBe(false)
    }
    expect(guideKeyAllowed('Space', 'record', TURN)).toBe(false)
    expect(guideKeyAllowed('Space', 'stop', RECORDING)).toBe(false)
  })

  it('回听那一步收 O（和备用键 C）、L 和 ↩，不收 Space，也不收 ↓ / R', () => {
    for (const code of ['KeyO', 'KeyC', 'KeyL', 'Enter']) {
      expect(guideKeyAllowed(code, 'review', RECORDED), code).toBe(true)
    }
    for (const code of ['ArrowDown', 'KeyR']) {
      expect(guideKeyAllowed(code, 'review', RECORDED), code).toBe(false)
    }
    expect(guideKeyAllowed('Space', 'review', RECORDED)).toBe(false)
    expect(guideKeyAllowed('ArrowRight', 'review', RECORDED)).toBe(false)
  })

  it('完成页什么键都放行（引导已经走完了）', () => {
    for (const code of ['Space', 'KeyM', 'ArrowRight', 'Escape']) {
      expect(guideKeyAllowed(code, 'finish', RECORDED)).toBe(true)
    }
  })
})

describe('横幅上的字（设计稿原文）', () => {
  it('有麦克风是四步，没有是两步', () => {
    expect(guideCopy('listen', true).label).toBe('上手试一次 · 1 / 4')
    expect(guideCopy('record', true).label).toBe('上手试一次 · 2 / 4')
    expect(guideCopy('stop', true).label).toBe('上手试一次 · 3 / 4')
    expect(guideCopy('review', true).label).toBe('上手试一次 · 4 / 4')
    expect(guideCopy('listen', false).label).toBe('上手试一次 · 1 / 2')
    expect(guideCopy('speak', false).label).toBe('上手试一次 · 2 / 2')
    expect(guideCopy('finish', true).label).toBe('上手试一次 · 完成')
  })

  it('回听正在播时，横幅上还是回听那一步的字', () => {
    expect(guideCopy('reviewing', true)).toEqual(guideCopy('review', true))
  })

  it('每一步的标题', () => {
    expect(guideCopy('listen', true).title).toBe('先听一句。点「播放这一句」，或者按 Space。')
    expect(guideCopy('record', true).title).toBe('轮到你了。按 ↩ 开始录音，然后开口读。')
    expect(guideCopy('stop', true).title).toBe('读完了，再按一次 ↩ 结束录音。')
    expect(guideCopy('review', true).title).toBe('按 O：先放原声，紧接着放你的录音。')
    expect(guideCopy('speak', false).title).toBe('轮到你了。开口读一遍，读完按 Space 继续下一句。')
    expect(guideCopy('finish', true).title).toBe('就是这样：听一句，读一句，回放对比。')
  })

  it('键位一律写 Space / ↩，不写「空格」「回车」', () => {
    for (const step of ['listen', 'record', 'stop', 'review', 'speak', 'finish'] as const) {
      for (const mic of [true, false]) {
        const copy = guideCopy(step, mic)
        expect(copy.title + copy.body, step).not.toMatch(/空格|回车/)
      }
    }
  })
})
