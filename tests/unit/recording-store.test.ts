import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createRecordingStore, type RecordingDeps } from '../../src/store/recording'
import { WAV_SAMPLE_RATE } from '@shared/wav'
import type { RecordingInput, RecordingUsage } from '@shared/types'

/**
 * 录音片段的收集与落盘（v2-M4 §6.2）。
 *
 * 这一层拿**假通道**在 node 里跑：没有麦克风、没有 Electron，验的是
 * "片段按什么规则攒、什么时候清、编出来的 WAV 里到底是什么"。
 * 真实音频从哪儿来由 tests/e2e/recording.spec.ts 验（合成的麦克风音频流走完整条真实路径），
 * 文件和索引由 tests/unit/recordings.test.ts 验。
 */

const VIDEO = 'UF8uR6Z6KLc'
const META = { startMs: 1000, endMs: 3000, text: 'hello there', segSig: 'v6:500' }

/** 一段 n 毫秒的假音频。值用 fill 标记，便于按内容认出是哪一段 */
function audio(ms: number, value = 0.5): Float32Array {
  return new Float32Array(Math.round((ms / 1000) * WAV_SAMPLE_RATE)).fill(value)
}

/** WAV 头里 data 块的字节数 → 采样数 → 毫秒。独立解，不用编码器自己读回 */
function durationOf(bytes: Uint8Array): number {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  return Math.round((view.getUint32(40, true) / 2 / WAV_SAMPLE_RATE) * 1000)
}

const usage = (bytes: number, count: number): RecordingUsage => ({ bytes, count, maxBytes: 0 })

function setup(overrides: Partial<RecordingDeps> = {}) {
  const saved: RecordingInput[] = []
  const deps: RecordingDeps = {
    saveRecording: vi.fn(async (input: RecordingInput) => {
      saved.push(input)
      return { ok: true as const, usage: usage(input.bytes.length, saved.length) }
    }),
    getRecording: vi.fn(async () => null),
    listRecordings: vi.fn(async () => []),
    clearRecordings: vi.fn(async () => ({ removed: 0, usage: usage(0, 0) })),
    removeRecording: vi.fn(async () => ({ removed: true, usage: usage(0, 0) })),
    recordingUsage: vi.fn(async () => usage(0, 0)),
    ...overrides,
  }
  return { store: createRecordingStore(deps), deps, saved }
}

let s: ReturnType<typeof setup>

beforeEach(() => {
  s = setup()
  // 片段攒在模块级的 Map 里（它变得太频繁，不该进 state）。
  // 每条测试之间必须清掉，否则上一条的片段会漏进下一条
  s.store.getState().reset()
  s.store.getState().sandbox(null)
})

describe('一句里的多段语音', () => {
  it('按到达顺序拼成一条录音，时长是各段之和', async () => {
    const { store, saved } = s
    const r = store.getState()

    r.beginUnit(VIDEO, 0)
    r.collect(VIDEO, 0, audio(500))
    await r.commit(VIDEO, 0, META)
    r.collect(VIDEO, 0, audio(300))
    await r.commit(VIDEO, 0, META)

    // 每段来都存一次（用户可能直接退出应用，已读的必须已经在盘上）
    expect(saved).toHaveLength(2)
    expect(durationOf(saved[0].bytes)).toBe(500)
    expect(durationOf(saved[1].bytes)).toBe(800)
    // 落库的时长和字节算的是同一条录音
    expect(saved[1].durationMs).toBe(800)
  })

  it('空片段不占位（引擎偶尔给一个 0 长度的数组）', async () => {
    const { store, saved } = s
    const r = store.getState()

    r.beginUnit(VIDEO, 0)
    r.collect(VIDEO, 0, new Float32Array(0))
    await r.commit(VIDEO, 0, META)
    expect(saved).toHaveLength(0)

    r.collect(VIDEO, 0, audio(400))
    await r.commit(VIDEO, 0, META)
    expect(durationOf(saved[0].bytes)).toBe(400)
  })

  it('不同句、不同视频的片段互不串台', async () => {
    const { store, saved } = s
    const r = store.getState()

    r.beginUnit(VIDEO, 0)
    r.beginUnit(VIDEO, 1)
    r.collect(VIDEO, 0, audio(500))
    r.collect(VIDEO, 1, audio(900))
    r.collect('NQSjGEYAbJE', 0, audio(200))

    await r.commit(VIDEO, 0, META)
    await r.commit(VIDEO, 1, META)
    await r.commit('NQSjGEYAbJE', 0, META)

    expect(saved.map((x) => durationOf(x.bytes))).toEqual([500, 900, 200])
  })
})

/**
 * **同一句再读一遍必须覆盖，不能叠加**（§6.4：每句只保留最新一次）。
 *
 * 这是「重复本句」、拖回同一句再读、以及重录共同踩的那条路。
 */
describe('同一句读第二遍', () => {
  it('beginUnit 之后拼出来的只有第二遍', async () => {
    const { store, saved } = s
    const r = store.getState()

    r.beginUnit(VIDEO, 0)
    r.collect(VIDEO, 0, audio(1000))
    await r.commit(VIDEO, 0, META)

    // 用户点「重复本句」→ 状态机给 newPass → 接线层调 beginUnit
    r.beginUnit(VIDEO, 0)
    r.collect(VIDEO, 0, audio(700))
    await r.commit(VIDEO, 0, META)

    expect(durationOf(saved[1].bytes)).toBe(700)
    // 关键：**不是** 1700
    expect(durationOf(saved[1].bytes)).not.toBe(1700)
  })

  /**
   * ⚠️ **破坏验证**：把 beginUnit 这一步去掉，上面那条断言必须会变红。
   *
   * 没有这一条的话，"只有第二遍"那条用例在实现退化时也可能照常绿
   * （比如将来有人把片段改成只留最后一段，时长也会是 700）。
   * 这里正面钉住"不清空就会叠加"这个机制本身：700 + 1000 = 1700，
   * 那句话在 WAV 里出现两遍。
   */
  it('不调 beginUnit 时确实会叠加（证明上面那条不是空断言）', async () => {
    const { store, saved } = s
    const r = store.getState()

    r.beginUnit(VIDEO, 0)
    r.collect(VIDEO, 0, audio(1000))
    await r.commit(VIDEO, 0, META)

    // 故意不调 beginUnit
    r.collect(VIDEO, 0, audio(700))
    await r.commit(VIDEO, 0, META)

    expect(durationOf(saved[1].bytes)).toBe(1700)
  })

  it('换视频 / 回到等待链接之后，上一个视频攒着的片段不会续到新的上面', async () => {
    const { store, saved } = s
    const r = store.getState()

    r.beginUnit(VIDEO, 0)
    r.collect(VIDEO, 0, audio(1000))
    // 没 commit 就换视频了
    r.reset()

    r.collect(VIDEO, 0, audio(300))
    await r.commit(VIDEO, 0, META)
    expect(durationOf(saved[0].bytes)).toBe(300)
  })
})

describe('索引与占用', () => {
  it('存成了就把这一句记进索引，界面据此显示回听入口', async () => {
    const { store } = s
    const r = store.getState()

    // 索引只认"屏幕上这个视频"：先打开它
    await r.loadForVideo(VIDEO)
    r.beginUnit(VIDEO, 2)
    r.collect(VIDEO, 2, audio(1200))
    await r.commit(VIDEO, 2, META)

    const entry = store.getState().entries.get(2)
    expect(entry).toMatchObject({
      unitIndex: 2,
      durationMs: 1200,
      startMs: META.startMs,
      endMs: META.endMs,
      text: META.text,
      segSig: META.segSig,
    })
    expect(store.getState().usage.count).toBe(1)
  })

  /**
   * 存盘是异步的（v2.2：按「继续」/ 换视频的那一刻录音才交去存）。
   * 等它回来时屏幕上已经是另一个视频——文件照存、占用照更新，
   * 但**不许**把它记进新视频的索引：那会让新视频的同一个句号凭空多出一行「回听」。
   */
  it('存盘回来时已经换了视频：占用更新，但不记进新视频的索引', async () => {
    const { store } = s
    const r = store.getState()

    await r.loadForVideo(VIDEO)
    r.beginUnit(VIDEO, 2)
    r.collect(VIDEO, 2, audio(1200))
    const saving = r.commit(VIDEO, 2, META)
    // 存盘还在路上，用户已经打开了另一个视频
    await r.loadForVideo('another-vid')
    await saving

    expect(store.getState().entries.size).toBe(0)
    expect(store.getState().usage.count).toBe(1)
    expect(store.getState().saveError).toBeNull()
  })

  /** 回到首屏（reset）之后存盘才回来：同理，不往一个已经清空的索引里塞东西 */
  it('存盘回来时已经回了首屏：不往清空了的索引里塞东西', async () => {
    const { store } = s
    const r = store.getState()

    await r.loadForVideo(VIDEO)
    r.beginUnit(VIDEO, 2)
    r.collect(VIDEO, 2, audio(1200))
    const saving = r.commit(VIDEO, 2, META)
    r.reset()
    await saving

    expect(store.getState().entries.size).toBe(0)
  })

  it('打开视频时把这个视频有录音的句子读回来', async () => {
    const entry = {
      unitIndex: 5,
      bytes: 100,
      durationMs: 900,
      startMs: 1,
      endMs: 2,
      text: 't',
      segSig: null,
      createdAt: 7,
    }
    const { store } = setup({ listRecordings: vi.fn(async () => [entry]) })

    await store.getState().loadForVideo(VIDEO)
    expect(store.getState().entries.get(5)).toEqual(entry)
  })

  it('删除全部之后索引空、占用归零、攒着的片段也清掉', async () => {
    const { store } = setup({
      clearRecordings: vi.fn(async () => ({ removed: 3, usage: usage(0, 0) })),
    })
    const r = store.getState()

    await r.loadForVideo(VIDEO)
    r.beginUnit(VIDEO, 0)
    r.collect(VIDEO, 0, audio(500))
    await r.commit(VIDEO, 0, META)
    expect(store.getState().entries.size).toBe(1)

    await store.getState().clearAll()
    expect(store.getState().entries.size).toBe(0)
    expect(store.getState().usage).toEqual(usage(0, 0))

    // 片段也清了：清理之后接着读，不会把清理前那半句带回来
    r.collect(VIDEO, 0, audio(200))
    await store.getState().commit(VIDEO, 0, META)
    const last = (store.getState().entries.get(0) ?? { durationMs: -1 }).durationMs
    expect(last).toBe(200)
  })
})

/**
 * **存不上必须说出来**（§6.4 的判别联合）。
 * 录音是"读完就该在那儿"的功能，一声不响地没存上，
 * 用户下一次想回听才发现，那时已经补录不了了。
 */
describe('存不上的时候', () => {
  it('通道报失败：记下原因、索引里不假装有这一句', async () => {
    const { store } = setup({
      saveRecording: vi.fn(async () => ({
        ok: false as const,
        reason: 'io' as const,
        usage: usage(999, 9),
        error: { code: 'RECORD_IO' as const, message: '写不进去' },
      })),
    })
    const r = store.getState()

    r.beginUnit(VIDEO, 0)
    r.collect(VIDEO, 0, audio(500))
    await r.commit(VIDEO, 0, META)

    expect(store.getState().saveError).toBe('写不进去')
    expect(store.getState().entries.size).toBe(0)
    // 占用照样收下：界面要据此显示"已占用 / 上限"
    expect(store.getState().usage).toEqual(usage(999, 9))
  })

  /**
   * 失败时**片段不清**：同一句接着读下去会连着之前的一起重试。
   * "空间满了"清理完就立刻能存成，这时候把前半句扔了才是真的丢数据。
   */
  it('失败之后片段留着，下一次把整条一起重试', async () => {
    let fail = true
    const saved: RecordingInput[] = []
    const { store } = setup({
      saveRecording: vi.fn(async (input: RecordingInput) => {
        if (fail) {
          return {
            ok: false as const,
            reason: 'io' as const,
            usage: usage(0, 0),
            error: { code: 'RECORD_IO' as const, message: '写不进去' },
          }
        }
        saved.push(input)
        return { ok: true as const, usage: usage(input.bytes.length, 1) }
      }),
    })
    const r = store.getState()

    r.beginUnit(VIDEO, 0)
    r.collect(VIDEO, 0, audio(600))
    await r.commit(VIDEO, 0, META)
    expect(store.getState().saveError).toBe('写不进去')

    fail = false
    r.collect(VIDEO, 0, audio(400))
    await r.commit(VIDEO, 0, META)

    expect(durationOf(saved[0].bytes)).toBe(1000)
    expect(store.getState().saveError).toBeNull()
  })

  /**
   * ⚠️ **破坏验证**：commit 不收下回执里的占用时，上面那条必须会红。
   *
   * 没有这一条的话，"占用收下了"可能只是因为假通道的初始值恰好相等。
   * 这里正面钉住"界面显示的占用来自回执"这个机制本身。
   */
  it('回执里的占用和初始值不同（证明上面那条不是空断言）', async () => {
    const { store } = setup({
      saveRecording: vi.fn(async () => ({
        ok: false as const,
        reason: 'full' as const,
        usage: { bytes: 600, count: 9, maxBytes: 500 },
        error: { code: 'RECORD_FULL' as const, message: '录音空间已满' },
      })),
    })
    expect(store.getState().usage).toEqual({ bytes: 0, count: 0, maxBytes: 0 })
  })

  it('调用直接抛（通道没注册 / 窗口正在销毁）也不会把状态搞坏', async () => {
    const { store } = setup({
      saveRecording: vi.fn(async () => {
        throw new Error('no handler')
      }),
    })
    const r = store.getState()

    r.beginUnit(VIDEO, 0)
    r.collect(VIDEO, 0, audio(500))
    await expect(r.commit(VIDEO, 0, META)).resolves.toBeUndefined()
    expect(store.getState().saveError).toBe('录音没存上，再读一遍试试')
  })

  /**
   * 空间满那一条的回执（§6.7）。占用必须被收下——说明上那个上限就是从它来的；
   * 并且记下"撞上了"，跟读控制据此显示「录音已经占满，这一句没有录上」。
   * 这种失败有自己的说明（带清理和调上限两个出口），所以**不再**另写一条 saveError。
   */
  it('空间满：占用和上限都收下，记下撞上了，不另报一条存盘失败', async () => {
    const { store } = setup({
      saveRecording: vi.fn(async () => ({
        ok: false as const,
        reason: 'full' as const,
        usage: { bytes: 600, count: 9, maxBytes: 500 },
        error: { code: 'RECORD_FULL' as const, message: '录音空间已满' },
      })),
    })
    const r = store.getState()

    r.beginUnit(VIDEO, 0)
    r.collect(VIDEO, 0, audio(500))
    await r.commit(VIDEO, 0, META)

    expect(store.getState().usage).toEqual({ bytes: 600, count: 9, maxBytes: 500 })
    expect(store.getState().fullHit).toBe(true)
    expect(store.getState().saveError).toBeNull()
    expect(store.getState().entries.size).toBe(0)
  })

  it('读占用 / 读索引失败只是少显示一点，不抛', async () => {
    const { store } = setup({
      recordingUsage: vi.fn(async () => {
        throw new Error('db down')
      }),
      listRecordings: vi.fn(async () => {
        throw new Error('db down')
      }),
    })

    await expect(store.getState().loadUsage()).resolves.toBeUndefined()
    await expect(store.getState().loadForVideo(VIDEO)).resolves.toBeUndefined()
    expect(store.getState().entries.size).toBe(0)
  })
})

/**
 * 「录音已经占满，这一句没有录上」那条说明什么时候在（设计稿 Errors）。
 *
 * **"停止保存"这个状态不在这里**——它是主进程从"已用 ≥ 上限"算出来的
 * （tests/unit/recordings.test.ts 那一组）。这里只管一件事：`fullHit`，
 * 也就是"满了，而且用户撞上过"。只是满了、没人在录时不说——那时一句"没有录上"是假话。
 */
describe('空间满了的说明', () => {
  const full = (maxBytes = 500): RecordingUsage => ({ bytes: maxBytes + 100, count: 9, maxBytes })
  const room = (maxBytes = 500): RecordingUsage => ({ bytes: 10, count: 1, maxBytes })

  const withUsage = (usage: RecordingUsage) =>
    setup({ recordingUsage: vi.fn(async () => usage) })

  it('默认没撞上；启动时读到已经满了也不算撞上', async () => {
    expect(s.store.getState().fullHit).toBe(false)
    expect(s.store.getState().confirming).toBe(false)

    const { store } = withUsage(full())
    await store.getState().loadUsage()
    expect(store.getState().fullHit).toBe(false)
  })

  it('满着的时候按了录音：记下撞上了，占用和上限一个字不动', async () => {
    const { store } = withUsage(full())
    await store.getState().loadUsage()

    store.getState().hitFull()

    expect(store.getState().fullHit).toBe(true)
    expect(store.getState().usage).toEqual(full())
  })

  /** 还是满的：再读一次占用（设置一打开就读）不该把说明收掉 */
  it('撞上之后再读占用，还是满的就继续说', async () => {
    const { store } = withUsage(full())
    await store.getState().loadUsage()
    store.getState().hitFull()

    await store.getState().loadUsage()
    expect(store.getState().fullHit).toBe(true)
  })

  /** 「去设置调大上限」这条出路：上限调大到不满了，说明自己收掉 */
  it('不满了就复位（调大了上限，或者清理过）', async () => {
    const { store, deps } = withUsage(full(500))
    await store.getState().loadUsage()
    store.getState().hitFull()

    ;(deps.recordingUsage as ReturnType<typeof vi.fn>).mockResolvedValue(room(2000))
    await store.getState().loadUsage()

    expect(store.getState().fullHit).toBe(false)
  })

  /** 「清理全部录音」的确认框：开、关、以及清完之后自己收掉 */
  it('确认框开关；取消不收说明，清理完成后确认框和说明一起收掉', async () => {
    const { store } = setup({
      recordingUsage: vi.fn(async () => full()),
      clearRecordings: vi.fn(async () => ({ removed: 9, usage: usage(0, 0) })),
    })
    await store.getState().loadUsage()
    store.getState().hitFull()

    store.getState().askClear()
    expect(store.getState().confirming).toBe(true)

    store.getState().cancelClear()
    expect(store.getState().confirming).toBe(false)
    // 取消确认什么都没删：还是满的，说明还在
    expect(store.getState().fullHit).toBe(true)

    store.getState().askClear()
    await store.getState().clearAll()

    expect(store.getState().confirming).toBe(false)
    expect(store.getState().usage).toEqual(usage(0, 0))
    expect(store.getState().fullHit).toBe(false)
  })
})

describe('重看引导时示例视频的录音只在内存里（sandbox）', () => {
  const SAMPLE = 'RcGyVTAoXEU'
  const mine = { unitIndex: 0, bytes: 90156, durationMs: 2816, ...META, createdAt: 1 }

  it('不落盘、不碰用户原有的那条；回听读到的是内存里这一条', async () => {
    const getRecording = vi.fn(async () => new Uint8Array([1, 2, 3]))
    const listRecordings = vi.fn(async () => [mine])
    const { store, saved, deps } = setup({ getRecording, listRecordings })
    const r = store.getState()

    r.sandbox(SAMPLE)
    await r.loadForVideo(SAMPLE)
    // 引导里这个视频看起来一句都没录过，和第一次走引导一样
    expect(store.getState().entries.size).toBe(0)
    expect(listRecordings).not.toHaveBeenCalled()

    r.beginUnit(SAMPLE, 0)
    r.collect(SAMPLE, 0, audio(400))
    await r.commit(SAMPLE, 0, META)
    expect(saved).toHaveLength(0)
    expect(store.getState().entries.get(0)?.durationMs).toBe(400)
    const bytes = await r.read(SAMPLE, 0)
    expect(bytes && durationOf(bytes)).toBe(400)
    expect(getRecording).not.toHaveBeenCalled()

    // 重录：只删内存里的，不去删盘上用户自己的那条
    await r.forget(SAMPLE, 0)
    expect(deps.removeRecording).not.toHaveBeenCalled()
    expect(await r.read(SAMPLE, 0)).toBeNull()
  })

  it('收起之后内存里的丢掉，没交出去的片段也不会晚一步落盘；再打开读的是盘上的', async () => {
    const listRecordings = vi.fn(async () => [mine])
    const { store, saved } = setup({ listRecordings })
    const r = store.getState()

    r.sandbox(SAMPLE)
    await r.loadForVideo(SAMPLE)
    r.beginUnit(SAMPLE, 0)
    r.collect(SAMPLE, 0, audio(400))
    await r.commit(SAMPLE, 0, META)
    r.collect(SAMPLE, 0, audio(200))

    // 屏幕上还是示例视频（原来就在看它）：索引换回盘上用户自己的那条
    r.sandbox(null)
    await vi.waitFor(() => expect(store.getState().entries.get(0)?.bytes).toBe(90156))
    await r.commit(SAMPLE, 0, META)
    expect(saved).toHaveLength(0)
  })

  it('别的视频照常落盘（重看开始前那一句的最后一段还在路上）', async () => {
    const { store, saved } = setup()
    const r = store.getState()
    r.sandbox(SAMPLE)
    r.beginUnit(VIDEO, 2)
    r.collect(VIDEO, 2, audio(300))
    await r.commit(VIDEO, 2, META)
    expect(saved).toHaveLength(1)
    expect(saved[0].videoId).toBe(VIDEO)
  })
})
