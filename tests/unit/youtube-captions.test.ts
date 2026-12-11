import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { YouTubeAdapter } from '../../src/player/youtube'

/**
 * YouTube 自带字幕默认关掉（src/player/youtube.ts 的 turnOffCaptions）。
 *
 * 真正"画面上有没有字"只能在真实播放器里看（player-live.spec.ts 的 @live 用例）。
 * 这里守的是那条用例跑不到时也不能退回去的两件事：
 *   · 用的是 setOption('captions', 'track', {})——实测 unloadModule 在这个时机关不掉；
 *   · 每个视频只关一次，用户自己点 CC 打开之后不跟他抢。
 *     （用户点 CC 时播放器会不会再报 onApiChange，没在外层实测过；这里按"会报"来守，是更严的假设。
 *       真实播放器上用户点开后保持开着，由 player-live.spec.ts 第 3、5 步验证。）
 */

interface FakeEvents {
  onReady: () => void
  onApiChange: () => void
}

let events: FakeEvents
let options: string[]
let player: {
  getOptions: () => string[]
  setOption: ReturnType<typeof vi.fn>
  unloadModule: ReturnType<typeof vi.fn>
  loadVideoById: ReturnType<typeof vi.fn>
  setPlaybackRate: ReturnType<typeof vi.fn>
  destroy: ReturnType<typeof vi.fn>
}

beforeEach(() => {
  options = []
  player = {
    getOptions: () => options,
    setOption: vi.fn(),
    unloadModule: vi.fn(),
    loadVideoById: vi.fn(),
    setPlaybackRate: vi.fn(),
    destroy: vi.fn(),
  }
  // 只搭出 load() 用得到的那几样：YT.Player 构造时把 events 交出来，立刻就绪
  vi.stubGlobal('window', {
    YT: {
      Player: function (_el: unknown, cfg: { events: FakeEvents }) {
        events = cfg.events
        queueMicrotask(() => events.onReady())
        return player
      },
      PlayerState: { PLAYING: 1, PAUSED: 2, ENDED: 0, BUFFERING: 3 },
    },
  })
  vi.stubGlobal('document', { createElement: () => ({}) })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

async function loaded(): Promise<YouTubeAdapter> {
  const a = new YouTubeAdapter({
    container: { replaceChildren: () => {} } as unknown as HTMLElement,
    onStatus: () => {},
    onError: () => {},
    onRate: () => {},
  })
  await a.load('abc', 0)
  return a
}

describe('YouTube 自带字幕', () => {
  it('字幕模块加载出来时用 setOption 关掉（不是 unloadModule）', async () => {
    await loaded()
    options = ['captions']
    events.onApiChange()
    expect(player.setOption).toHaveBeenCalledWith('captions', 'track', {})
    expect(player.unloadModule).not.toHaveBeenCalled()
  })

  it('字幕模块还没加载时先不动，等它出来再关', async () => {
    await loaded()
    events.onApiChange()
    expect(player.setOption).not.toHaveBeenCalled()
    options = ['captions']
    events.onApiChange()
    expect(player.setOption).toHaveBeenCalledTimes(1)
  })

  it('同一个视频只关一次：用户之后自己点 CC 打开，不跟他抢', async () => {
    await loaded()
    options = ['captions']
    events.onApiChange()
    // 假设用户点 CC 时播放器又报 onApiChange（没实测过，按更严的情况守）
    events.onApiChange()
    events.onApiChange()
    expect(player.setOption).toHaveBeenCalledTimes(1)
  })

  // 复用播放器 loadVideoById 的那条路：应用眼下换视频总是重建适配器，走不到，只有这里守着
  it('换视频之后重新关一次', async () => {
    const a = await loaded()
    options = ['captions']
    events.onApiChange()
    await a.load('def', 0)
    events.onApiChange()
    expect(player.setOption).toHaveBeenCalledTimes(2)
  })
})
