import { describe, expect, it } from 'vitest'
import { captionsFailureCopy } from '@shared/captions-failure'
import type { AppErrorCode } from '@shared/types'

/**
 * 字幕没加载出来时说什么（设计稿 Errors）。
 *
 * 这张表错了界面照常工作，只是**说错话**——断言抓不到的那一类。
 * 设计稿画出来的三条在这里逐字钉住；没画的几条钉住"下一步给得对不对"。
 */
const copy = (code: AppErrorCode, message = '主进程的原话') => captionsFailureCopy({ code, message })

describe('captionsFailureCopy', () => {
  it('没有网：设计稿原文，下一步是重试', () => {
    expect(copy('NETWORK')).toMatchObject({
      title: '连不上网，字幕没有加载出来',
      body: '已经练过的视频不受影响，可以从首屏的「最近练过」打开。',
      action: 'retry',
    })
  })

  it('没有英文字幕：设计稿原文，下一步是换一个视频', () => {
    expect(copy('NO_CAPTIONS')).toMatchObject({
      title: '这个视频没有英文字幕',
      body: '没有字幕就没法切成一句一句。',
      action: 'change',
    })
  })

  it('需要登录：设计稿原文，下一步是换一个视频', () => {
    expect(copy('VIDEO_RESTRICTED')).toMatchObject({
      title: '这个视频要登录后才能看，抓不到字幕',
      body: '年龄限制、会员专属的视频都是这种情况。',
      action: 'change',
    })
  })

  /** "要登录"和"不存在"是两句不同的话：对着一个已删除的视频说"登录后才能看"是在指错路 */
  it('视频不存在：不说成要登录，下一步是换一个视频', () => {
    expect(copy('VIDEO_UNAVAILABLE').title).toContain('不存在')
    expect(copy('VIDEO_UNAVAILABLE').title).not.toContain('登录')
    expect(copy('VIDEO_UNAVAILABLE').action).toBe('change')
  })

  it('这个视频本身不行的三种，重试没有用；其余的都给重试', () => {
    const change: AppErrorCode[] = ['NO_CAPTIONS', 'VIDEO_RESTRICTED', 'VIDEO_UNAVAILABLE']
    const retry: AppErrorCode[] = [
      'NETWORK',
      'YT_RATE_LIMITED',
      'YTDLP_OUTDATED',
      'YTDLP_NETWORK',
      'YTDLP_DOWNLOAD',
      'YTDLP_CHECKSUM',
      'UNKNOWN',
    ]
    for (const c of change) expect(copy(c).action, c).toBe('change')
    for (const c of retry) expect(copy(c).action, c).toBe('retry')
  })

  /**
   * `NETWORK` 是抓字幕时断网，`YTDLP_NETWORK` 是字幕工具还没下下来。
   * 混成一句的话，已经有字幕工具的用户会被告知"工具没下载"。
   */
  it('抓字幕断网和字幕工具没下下来是两句话', () => {
    expect(copy('NETWORK').title).not.toContain('字幕工具')
    expect(copy('YTDLP_NETWORK').title).toContain('字幕工具')
    expect(copy('YTDLP_NETWORK').title).not.toBe(copy('NETWORK').title)
  })

  it('限流：明说不是应用的问题，并且给出换网络这条路', () => {
    expect(copy('YT_RATE_LIMITED').body).toContain('不是应用的问题')
    expect(copy('YT_RATE_LIMITED').body).toContain('换个网络')
  })

  /** 设计稿 Errors 最后一行：字幕工具更新失败平时不提示，只有旧到抓不到字幕时才在这里说明 */
  it('字幕工具太旧：说的是用户的话，不是开发命令', () => {
    expect(copy('YTDLP_OUTDATED').title).toContain('字幕工具太旧')
    expect(copy('YTDLP_OUTDATED').body).not.toContain('npm')
  })

  it('联网相关的失败都提一句：已经练过的视频不受影响', () => {
    for (const c of ['NETWORK', 'YT_RATE_LIMITED', 'YTDLP_NETWORK', 'YTDLP_DOWNLOAD', 'YTDLP_CHECKSUM'] as const) {
      expect(copy(c).body, c).toContain('已经练过的视频不受影响')
    }
  })

  it('只有我们自己也说不清原因的才附上主进程的原话', () => {
    expect(copy('UNKNOWN').detail).toBe(true)
    expect(copy('YTDLP_DOWNLOAD').detail).toBe(true)
    expect(copy('NETWORK').detail).toBe(false)
    expect(copy('NO_CAPTIONS').detail).toBe(false)
  })

  it('没见过的码走兜底，不崩也不空着', () => {
    const c = copy('RECORD_IO')
    expect(c.title).toBe('字幕没有加载出来')
    expect(c.action).toBe('retry')
  })
})
