import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { CaptionsResponse, ShadowUnit } from '@shared/types'
import { useCaptionsStore } from '../../src/store/captions'

/**
 * 字幕 store 丢弃过期结果（v2.1-M7-5b，BACKLOG #77）。
 *
 * ## 为什么要这一层
 *
 * e2e（captions-race.spec.ts）管「晚到的成功不盖掉 B」。剩下两条 e2e 造不出来，只能在这里证：
 *   · **晚到的是失败**：替身要么全成功、要么全失败（`SHADOW_FIXTURE_CAPTIONS=none`），
 *     造不出「A 失败、B 成功」；
 *   · **`reset()` 作废在途请求**：要「A 加载中删掉 A」，可视频抓完才进库，
 *     第一次加载时 A 根本不在列表里，界面上删不到。
 *
 * `fetchCaptions` 换成手动控制先后的 promise：谁先回来由用例决定。
 * 播放器 store 整个换掉——这里只关心字幕 store 有没有把单元推给它（推了谁的）。
 */

// vi.mock 会被提到文件最顶上执行，所以工厂里引用的替身必须用 vi.hoisted 一起提上去
const { setUnits } = vi.hoisted(() => ({ setUnits: vi.fn<(units: ShadowUnit[]) => void>() }))
vi.mock('../../src/store/player', () => ({
  usePlayerStore: { getState: () => ({ setUnits }) },
}))

/** 手动放行的 promise：`resolve` 由用例在想要的时刻调 */
function deferred<T>() {
  let resolve!: (v: T) => void
  const promise = new Promise<T>((r) => (resolve = r))
  return { promise, resolve }
}

const urlOf = (id: string) => `https://www.youtube.com/watch?v=${id}`

function unitsOf(id: string): ShadowUnit[] {
  return [{ index: 0, text: `${id} 的第一句`, startMs: 0, endMs: 1000 }]
}

function ok(id: string): CaptionsResponse {
  return {
    ok: true,
    cached: false,
    result: {
      video: { videoId: id, url: urlOf(id), title: `标题 ${id}`, durationMs: 1000 },
      cues: [{ text: `${id} 的第一句`, startMs: 0, endMs: 1000 }],
      units: unitsOf(id),
      source: 'manual',
      hasWordTimings: false,
      punctuated: false,
      punctuationError: null,
    },
  }
}

const fail: CaptionsResponse = {
  ok: false,
  error: { code: 'NO_CAPTIONS', message: '该视频无可用字幕' },
}

/** 每个链接一个待放行的回复 */
let pending: Map<string, ReturnType<typeof deferred<CaptionsResponse>>>
const fetchCaptions = vi.fn((url: string) => {
  const d = deferred<CaptionsResponse>()
  pending.set(url, d)
  return d.promise
})

beforeEach(() => {
  pending = new Map()
  fetchCaptions.mockClear()
  setUnits.mockReset()
  ;(globalThis as unknown as { window: unknown }).window = {
    api: {
      fetchCaptions,
      // 遮盖 store 的 clearRevealed 不碰 IPC，这里不用给
    },
  }
  // store 是模块级单例，上一条用例的状态会漏到下一条
  useCaptionsStore.getState().reset()
  setUnits.mockReset()
})

/** 推给播放器的最后一批单元，属于哪个视频（空数组 = 清空） */
function lastUnitsOwner(): string | null {
  const calls = setUnits.mock.calls
  if (calls.length === 0) return null
  const units = calls[calls.length - 1][0]
  return units.length === 0 ? '(清空)' : units[0].text.split(' ')[0]
}

describe('字幕 store：过期结果丢弃（BACKLOG #77）', () => {
  it('U1 A、B 先后发出 → B 成功 → A 晚到的是**失败**：B 的字幕不被换成 A 的报错', async () => {
    const s = useCaptionsStore.getState()
    const a = s.fetch(urlOf('AAAAAAAAAAA'))
    const b = s.fetch(urlOf('BBBBBBBBBBB'))

    pending.get(urlOf('BBBBBBBBBBB'))!.resolve(ok('BBBBBBBBBBB'))
    await b
    pending.get(urlOf('AAAAAAAAAAA'))!.resolve(fail)
    await a

    const st = useCaptionsStore.getState()
    expect(st.status).toBe('ready')
    expect(st.videoId).toBe('BBBBBBBBBBB')
    expect(st.error).toBeNull()
    expect(st.cues[0].text).toBe('BBBBBBBBBBB 的第一句')
    expect(lastUnitsOwner()).toBe('BBBBBBBBBBB')
  })

  it('U2 A、B 先后发出 → B 成功 → A 晚到的成功：仍是 B，播放器拿到的最后一批单元也是 B 的', async () => {
    const s = useCaptionsStore.getState()
    const a = s.fetch(urlOf('AAAAAAAAAAA'))
    const b = s.fetch(urlOf('BBBBBBBBBBB'))

    pending.get(urlOf('BBBBBBBBBBB'))!.resolve(ok('BBBBBBBBBBB'))
    await b
    pending.get(urlOf('AAAAAAAAAAA'))!.resolve(ok('AAAAAAAAAAA'))
    await a

    const st = useCaptionsStore.getState()
    expect(st.status).toBe('ready')
    expect(st.videoId).toBe('BBBBBBBBBBB')
    expect(st.title).toBe('标题 BBBBBBBBBBB')
    expect(lastUnitsOwner()).toBe('BBBBBBBBBBB')
  })

  it('U3 A 在途 → reset()（删掉了正在播的视频）→ A 晚到：仍是「等待链接」，单元没推给播放器', async () => {
    const s = useCaptionsStore.getState()
    const a = s.fetch(urlOf('AAAAAAAAAAA'))
    s.reset()

    pending.get(urlOf('AAAAAAAAAAA'))!.resolve(ok('AAAAAAAAAAA'))
    await a

    const st = useCaptionsStore.getState()
    expect(st.status).toBe('idle')
    expect(st.cues).toHaveLength(0)
    expect(st.videoId).toBeNull()
    expect(st.url).toBe('')
    // 只有 fetch 开头和 reset 的两次清空，A 的单元一次都没推过去
    expect(setUnits.mock.calls.every(([u]) => u.length === 0)).toBe(true)
  })

  it('U4 哨兵：只有一个请求时，它的结果照常显示（防止"什么都丢"也让上面三条绿）', async () => {
    const a = useCaptionsStore.getState().fetch(urlOf('AAAAAAAAAAA'))
    expect(useCaptionsStore.getState().status).toBe('loading')

    pending.get(urlOf('AAAAAAAAAAA'))!.resolve(ok('AAAAAAAAAAA'))
    await a

    const st = useCaptionsStore.getState()
    expect(st.status).toBe('ready')
    expect(st.videoId).toBe('AAAAAAAAAAA')
    expect(lastUnitsOwner()).toBe('AAAAAAAAAAA')

    // 失败也照常显示
    const b = useCaptionsStore.getState().fetch(urlOf('BBBBBBBBBBB'))
    pending.get(urlOf('BBBBBBBBBBB'))!.resolve(fail)
    await b
    expect(useCaptionsStore.getState().status).toBe('error')
    expect(useCaptionsStore.getState().error?.code).toBe('NO_CAPTIONS')
  })
})
