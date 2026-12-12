import { describe, expect, it } from 'vitest'
import { MIC_LOST_MESSAGE, autoShadowFailureCopy, micFailureCopy, type MicFailureKind } from '@shared/mic'

/**
 * 麦克风拿不到时的文案（设计稿 Errors：按回车录音 · 没有权限）。
 *
 * 这几句话是按下「开始录音」却没录上时用户能看到的全部。说错的代价很具体：
 * 以为录了其实没录，下一次想回听才发现——那时已经补录不了了。
 * 所以每一条的标题都必须说清**原因**和**这一句没法录**，正文说**下一步**，
 * 并且说明跟读不受影响（麦克风只管录音）。
 */

const KINDS: MicFailureKind[] = ['permission', 'device', 'init']

describe('micFailureCopy', () => {
  it('没有权限：和设计稿一字不差', () => {
    expect(micFailureCopy('permission')).toEqual({
      title: '没有麦克风权限，这一句没法录',
      body: '到「系统设置 › 隐私与安全性 › 麦克风」里打开 EchoMate 的开关。跟读不受影响。',
    })
  })

  it('三种原因各说各的，不合成一句含糊的', () => {
    expect(micFailureCopy('device').title).toContain('没找到可用的麦克风')
    expect(micFailureCopy('init').title).toContain('麦克风没能启动')
    expect(new Set(KINDS.map((k) => micFailureCopy(k).title)).size).toBe(3)
    expect(new Set(KINDS.map((k) => micFailureCopy(k).body)).size).toBe(3)
  })

  it('每一条的标题都明说"这一句没法录"，正文都说跟读不受影响', () => {
    for (const kind of KINDS) {
      expect(micFailureCopy(kind).title, kind).toContain('这一句没法录')
      expect(micFailureCopy(kind).body, kind).toContain('跟读不受影响')
    }
  })

  it('设备和启动失败的下一步是再按 ↩', () => {
    expect(micFailureCopy('device').body).toContain('按 ↩。')
    expect(micFailureCopy('init').body).toContain('再按一次 ↩ 试试')
  })

  /**
   * 这一组是**手动录音**开麦失败的文案：不提自动跟读，也不说"已切换为手动"。
   * 自动跟读（v2.3 加回来）自己出错时的文案在 AUTO_COPY，见下面那一组。
   */
  it('手动录音的文案不提自动跟读', () => {
    const all = [...KINDS.flatMap((k) => [micFailureCopy(k).title, micFailureCopy(k).body]), MIC_LOST_MESSAGE]
    for (const msg of all) {
      expect(msg).not.toContain('自动跟读')
      expect(msg).not.toContain('切换为手动')
    }
  })

  it('中途断开：说到此为止，并且说已经录到的部分保存了', () => {
    expect(MIC_LOST_MESSAGE).toContain('断开')
    expect(MIC_LOST_MESSAGE).toContain('保存')
  })
})

/**
 * 自动跟读（v2.3）开麦失败的文案。它出错时**不**影响手动：退回手动，读完按 Space 继续。
 * 标题说清原因和"自动跟读用不了"，正文说下一步。
 */
describe('自动跟读开麦失败的文案', () => {
  const KINDS: MicFailureKind[] = ['permission', 'device', 'init']

  it('每一种都说清是自动跟读用不了，并告诉用户现在怎么继续', () => {
    for (const k of KINDS) {
      const c = autoShadowFailureCopy(k)
      expect(c.title, k).toContain('自动跟读')
      expect(c.body, k).toContain('现在读完按 Space 继续。')
    }
  })

  it('三种原因各说各的，不混成一句', () => {
    expect(autoShadowFailureCopy('permission').title).toContain('没有麦克风权限')
    expect(autoShadowFailureCopy('permission').body).toContain('系统设置')
    expect(autoShadowFailureCopy('device').title).toContain('没找到可用的麦克风')
    expect(autoShadowFailureCopy('init').title).toContain('没能启动')
  })
})
