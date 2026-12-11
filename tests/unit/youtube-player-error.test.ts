import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { EmbedDiagnosis } from '@shared/youtube-embed'
import { YouTubeAdapter } from '../../src/player/youtube'

/**
 * 真实适配器（src/player/youtube.ts）报 101 / 150 那条路：先问主进程，回来再说。
 * 守的是诊断要等一会儿（最多一秒半）带来的那件事：**等回来时视频已经换了**，旧视频的错误不能落到新视频上。
 * 假播放器（src/player/fake.ts）有自己的一份同样的保护，由端到端用例走到；这里守真身那一份。
 */

interface FakeEvents {
  onReady: () => void
  onError: (e: { data: number }) => void
}

let events: FakeEvents
let diagnose: ReturnType<typeof vi.fn<() => Promise<EmbedDiagnosis>>>

beforeEach(() => {
  const player = { destroy: vi.fn(), setPlaybackRate: vi.fn() }
  vi.stubGlobal('window', {
    YT: {
      Player: function (_el: unknown, cfg: { events: FakeEvents }) {
        events = cfg.events
        queueMicrotask(() => events.onReady())
        return player
      },
      PlayerState: { PLAYING: 1, PAUSED: 2, ENDED: 0, BUFFERING: 3 },
    },
    api: { diagnoseYouTubeEmbed: () => diagnose() },
  })
  vi.stubGlobal('document', { createElement: () => ({}) })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

function deferred<T>() {
  let resolve!: (v: T) => void
  const promise = new Promise<T>((r) => (resolve = r))
  return { promise, resolve }
}

async function loaded() {
  const statuses: string[] = []
  const errors: Array<{ message: string; needsSignIn?: boolean }> = []
  const a = new YouTubeAdapter({
    container: { replaceChildren: () => {} } as unknown as HTMLElement,
    onStatus: (s) => statuses.push(s),
    onError: (message, info) => errors.push({ message, needsSignIn: info?.needsSignIn }),
    onRate: () => {},
  })
  await a.load('abc', 0)
  return { a, statuses, errors }
}

const flush = () => new Promise((r) => setTimeout(r, 0))

describe('真实播放器报 150：先问主进程', () => {
  it('诊断回来是"要登录" → 报错误，带上登录按钮', async () => {
    diagnose = vi.fn(() => Promise.resolve<EmbedDiagnosis>('sign-in'))
    const { statuses, errors } = await loaded()
    events.onError({ data: 150 })
    await flush()
    expect(diagnose).toHaveBeenCalledTimes(1)
    expect(statuses.at(-1)).toBe('error')
    expect(errors).toHaveLength(1)
    expect(errors[0].needsSignIn).toBe(true)
    expect(errors[0].message).toContain('要求先登录')
  })

  it('诊断还没回来时播放器被拆掉（换了视频）→ 回来以后什么都不报', async () => {
    const d = deferred<EmbedDiagnosis>()
    diagnose = vi.fn(() => d.promise)
    const { a, statuses, errors } = await loaded()
    events.onError({ data: 150 })
    await flush()
    // 诊断还在路上，先什么都不说（不先报一句可能说错的话）
    expect(errors).toEqual([])
    a.destroy()
    d.resolve('sign-in')
    await flush()
    expect(errors).toEqual([])
    expect(statuses).not.toContain('error')
  })

  it('不是 101 / 150（比如 100）→ 不问主进程，直接报', async () => {
    diagnose = vi.fn(() => Promise.resolve<EmbedDiagnosis>('sign-in'))
    const { errors } = await loaded()
    events.onError({ data: 100 })
    await flush()
    expect(diagnose).not.toHaveBeenCalled()
    expect(errors).toEqual([{ message: '视频不存在或已被删除', needsSignIn: false }])
  })
})
