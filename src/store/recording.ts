import { create, type StoreApi, type UseBoundStore } from 'zustand'
import { isRecordFull } from '@shared/record-config'
import { encodeWav, wavDurationMs } from '@shared/wav'
import type { RecordingEntry, RecordingSaveResponse, RecordingUsage } from '@shared/types'
import { announce } from './announce'

/**
 * 跟读录音的**数据**那一侧（v2-M4 §6）：片段收集、落盘、索引、占用。
 *
 * ## 它不负责什么
 *
 * · **录音的配置**（空间上限）不在这里，在 `player.ts`——开麦、收麦也在那边，
 *   配置和引擎住在一起。
 * · **什么时候该收集**由 `player.ts` 说（它认识跟读状态机）。
 *   这里只提供 `beginUnit / collect / commit` 三个动作，自己不做任何判断。
 * · **播放**（回听、原声→我的）也在 `player.ts`：那要操作播放器。
 *   这里只管把字节取回来、包成一个 `blob:` URL。
 *
 * ## 单向依赖
 *
 * `player.ts` → 这里，**绝不反向**（和 `useMaskStore` 同一个形状）。
 * 反向调一次就得处理循环依赖，而且"谁在驱动谁"从代码上再也读不出来。
 */

/**
 * 注入点。存在的理由只有一个：让这个 store 能在 node 里拿假 IPC 跑单测
 *（vitest 是 node 环境，没有 window，更没有真的 Electron 通道）。
 *
 * **浏览器那一份实现（browserDeps）故意写得没有一行逻辑**——
 * 单测跑的和真实跑的是同一段代码，差别只在通道从哪儿来。
 * 和 `store/study.ts` 的 StudyDeps 一个套路。
 */
export interface RecordingDeps {
  saveRecording: typeof window.api.saveRecording
  getRecording: typeof window.api.getRecording
  listRecordings: typeof window.api.listRecordings
  clearRecordings: typeof window.api.clearRecordings
  removeRecording: typeof window.api.removeRecording
  recordingUsage: typeof window.api.recordingUsage
}

export const browserDeps: RecordingDeps = {
  // 懒取 window.api：模块被 node 里的单测 import 时，顶层碰 window 会直接崩
  saveRecording: (input) => window.api.saveRecording(input),
  getRecording: (videoId, unitIndex) => window.api.getRecording(videoId, unitIndex),
  listRecordings: (videoId) => window.api.listRecordings(videoId),
  clearRecordings: () => window.api.clearRecordings(),
  removeRecording: (videoId, unitIndex) => window.api.removeRecording(videoId, unitIndex),
  recordingUsage: () => window.api.recordingUsage(),
}

/** 落库时要一起记下来的"这一句录的时候什么样"（§6.4 最后一条） */
export interface RecordingMeta {
  startMs: number
  endMs: number
  text: string
  segSig: string | null
}

const EMPTY_USAGE: RecordingUsage = { bytes: 0, count: 0, maxBytes: 0 }

export interface RecordingState {
  /**
   * 当前视频里**哪几句有录音**，key 是句号。
   *
   * 用 Map 而不是数组：界面问的永远是"第 i 句有没有"，而真实视频有几百句、
   * 有录音的可能只有十几句。换视频时整份换掉（`setEntries` 用新 Map，
   * zustand 靠引用比较决定重渲染）。
   */
  entries: ReadonlyMap<number, RecordingEntry>
  usage: RecordingUsage
  /**
   * 上一次存录音失败的原因。null = 没出过事。
   *
   * **必须有这个字段**：录音是"读完就该在那儿"的功能，存不上而界面一声不响，
   * 用户下一次想回听才发现，那时已经补录不了了（§6.4 的判别联合就是为此）。
   */
  saveError: string | null

  /**
   * 空间满了，而且用户**撞上过**：按了录音却没开麦，或者刚录的那一句被主进程拒了。
   *
   * ⚠️ **它不是"停止保存"**——那个状态压根不存在，由"已用 ≥ 上限"算出来（`isRecordFull`）。
   * 这里只记一个事实："有一句没录上，得告诉他"。跟读控制据此显示那条黄色的说明
   * （设计稿 Errors：录音已经占满，这一句没有录上）。
   *
   * 只是满了、还没撞上时不说：用户没在录音，一条"这一句没有录上"是假话。
   * 不满了（清理过、调大了上限）就自动复位。
   */
  fullHit: boolean
  /**
   * 「清理」的确认框开着（§6.7：不可恢复，所以先确认一次）。
   * 放在 store 里：确认框挂在 App 那一层，而「清理全部录音」的按钮在跟读控制里。
   */
  confirming: boolean

  /** 空间满着的时候按了录音 */
  hitFull(): void
  /** 点「清理」：先弹确认框，不立刻删 */
  askClear(): void
  cancelClear(): void

  /** 启动时读一次占用（§6.7：启动时也要判一次有没有超出上限） */
  loadUsage(): Promise<void>
  /** 打开一个视频、字幕就绪之后：问一遍这个视频哪几句有录音 */
  loadForVideo(videoId: string): Promise<void>

  /**
   * 第 unitIndex 句**开始新的一次跟读**：把这一句在内存里攒着的片段清掉。
   *
   * ⚠️ **漏调它的后果**：同一句读第二遍时，新片段会接在上一遍后面，
   * 拼出来的 WAV 里那句话出现两遍（时长翻倍）。而"每句只保留最新一次"
   * （§6.4）在用户眼里是"重读一遍就该覆盖掉"。
   * 「重复本句」、拖回同一句、重录走的都是这条路。
   */
  beginUnit(videoId: string, unitIndex: number): void
  /**
   * 收下一段语音（§6.2）。一句里可能有好几段，**按到达顺序**攒着。
   * 这个函数只往内存里放，不碰磁盘——落盘由 commit 决定。
   */
  collect(videoId: string, unitIndex: number, audio: Float32Array): void
  /**
   * 把这一句**到目前为止**的所有片段编成 WAV 存下去。
   *
   * 每收到一段就调一次（不是等这一句结束）：
   *   · 用户可能直接退出应用，已经读出来的东西必须已经在盘上；
   *   · 文件整体覆盖，所以"多段"和"一段"走的是同一条路，没有追加逻辑。
   */
  commit(videoId: string, unitIndex: number, meta: RecordingMeta): Promise<void>

  /** 一句录音的字节；没有就 null。回听用（§6.1） */
  read(videoId: string, unitIndex: number): Promise<Uint8Array | null>
  /**
   * 删掉一句录音（「重录」，§6.3）。
   *
   * 同时清掉这一句**还没落盘的片段**：不清的话，重录读到一半又改主意时，
   * 旧的那半句会接在新片段前面（和 beginUnit 同一个坑）。
   */
  forget(videoId: string, unitIndex: number): Promise<void>
  /** 删除全部录音（设置页的一键删除 / §6.7 的「清理」） */
  clearAll(): Promise<void>
  /** 换视频 / 回到"等待链接"：清掉索引、占用照旧（占用是全局的） */
  reset(): void
  /**
   * 重看上手引导时，这个视频的录音只放在内存里、不落盘；传 null 收起，内存里那几条一起丢掉。
   *
   * 示例视频也在「从这些开始」里，用户可能早就录过引导要录的第 1 句。一句只留一条，
   * 引导里那一遍照常存的话会把他自己的那条覆盖掉，事后也找不回来。
   * 引导期间这个视频看起来是"一句都没录过"，和第一次走引导时一样。
   */
  sandbox(videoId: string | null): void
}

/**
 * 还没落盘的片段，key 是 `videoId:unitIndex`。
 *
 * 放在模块级而不是 state 里：它每 400ms~1 秒就变一次，而且没有任何界面
 * 需要看见它。放进 state 会让整个播放页跟着音频片段的节奏重渲染。
 */
const pending = new Map<string, Float32Array[]>()

const keyOf = (videoId: string, unitIndex: number) => `${videoId}:${unitIndex}`

/**
 * `entries` 现在装的是哪个视频的索引（null = 没有视频）。
 *
 * 存盘是异步的：按「继续」/ 换视频的那一刻录音才交去存，等它回来时
 * 屏幕上可能已经是另一个视频了。不认一下的话，上一个视频第 5 句的录音
 * 会被记到新视频的第 5 句名下——界面上凭空多出一行「回听」，播出来是别的话。
 */
let indexedVideo: string | null = null

/** 录音只放在内存里的那个视频（见 sandbox），和它在内存里的录音，key 是句号 */
let sandboxVideo: string | null = null
const sandboxed = new Map<number, { bytes: Uint8Array; entry: RecordingEntry }>()

export function createRecordingStore(
  deps: RecordingDeps,
): UseBoundStore<StoreApi<RecordingState>> {
  return create<RecordingState>((set, get) => {
    /**
     * 收下一份新的占用。**所有占用都走这里**（读、存、删、清理），
     * 因为"那条说明还该不该在"这个判断只该有一处：不满了就收掉。
     */
    const applyUsage = (next: RecordingUsage, extra: Partial<RecordingState> = {}) => {
      set({ usage: next, ...(isRecordFull(next) ? {} : { fullHit: false }), ...extra })
    }

    return {
      entries: new Map(),
      usage: EMPTY_USAGE,
      saveError: null,
      fullHit: false,
      confirming: false,

      hitFull() {
        set({ fullHit: true })
      },

      askClear() {
        set({ confirming: true })
      },

      cancelClear() {
        set({ confirming: false })
      },

      async loadUsage() {
        try {
          applyUsage(await deps.recordingUsage())
        } catch (e) {
          // 读不到占用只是少显示一点，不该让播放页白屏
          console.warn('[record] 读占用失败：', e)
        }
      },

      async loadForVideo(videoId) {
        indexedVideo = videoId
        if (videoId === sandboxVideo) {
          set({ entries: new Map([...sandboxed].map(([i, r]) => [i, r.entry])) })
          return
        }
        try {
          const list = await deps.listRecordings(videoId)
          set({ entries: new Map(list.map((e) => [e.unitIndex, e])) })
        } catch (e) {
          console.warn('[record] 读录音索引失败：', e)
          set({ entries: new Map() })
        }
      },

      beginUnit(videoId, unitIndex) {
        pending.delete(keyOf(videoId, unitIndex))
      },

      collect(videoId, unitIndex, audio) {
        if (audio.length === 0) return
        const key = keyOf(videoId, unitIndex)
        const segments = pending.get(key)
        if (segments) segments.push(audio)
        else pending.set(key, [audio])
      },

      async commit(videoId, unitIndex, meta) {
        const segments = pending.get(keyOf(videoId, unitIndex))
        if (!segments || segments.length === 0) return

        const bytes = encodeWav(segments)
        if (!bytes) return

        if (videoId === sandboxVideo) {
          const entry: RecordingEntry = {
            unitIndex,
            bytes: bytes.length,
            durationMs: wavDurationMs(segments),
            ...meta,
            createdAt: Date.now(),
          }
          sandboxed.set(unitIndex, { bytes, entry })
          if (videoId === indexedVideo) {
            set({ saveError: null, entries: new Map(get().entries).set(unitIndex, entry) })
            announce(`第 ${unitIndex + 1} 句的录音已存上`)
          }
          return
        }

        let res: RecordingSaveResponse
        try {
          res = await deps.saveRecording({
            videoId,
            unitIndex,
            bytes,
            durationMs: wavDurationMs(segments),
            startMs: meta.startMs,
            endMs: meta.endMs,
            text: meta.text,
            segSig: meta.segSig,
          })
        } catch (e) {
          // 通道没注册、窗口正在销毁。片段留在内存里，下一段来了会连着一起再试
          console.warn('[record] 存录音的调用失败：', e)
          set({ saveError: '录音没存上，再读一遍试试' })
          return
        }

        applyUsage(res.usage)

        if (!res.ok) {
          /**
           * ⚠️ **失败必须说出来**（§6.4 的判别联合）。
           * 片段**不清**：同一句接着读下去时会连着之前的一起重试，
           * 而"空间满了"那种失败清理之后立刻就能成。
           */
          console.warn('[record] 存录音被拒：', res.reason, res.error.message)
          // 空间满了有自己的那条说明（带清理和调上限两个出口），不再另说一遍
          if (res.reason === 'full') set({ fullHit: true, saveError: null })
          else set({ saveError: res.error.message })
          return
        }

        // 屏幕上已经是别的视频了：文件存下了、占用也更新了，但索引不是它的
        if (videoId !== indexedVideo) {
          set({ saveError: null })
          return
        }

        // 存成了：索引里补上这一句（界面据此显示「已录下」和回听那一行）
        const entry: RecordingEntry = {
          unitIndex,
          bytes: bytes.length,
          durationMs: wavDurationMs(segments),
          startMs: meta.startMs,
          endMs: meta.endMs,
          text: meta.text,
          segSig: meta.segSig,
          createdAt: Date.now(),
        }
        set({ saveError: null, entries: new Map(get().entries).set(unitIndex, entry) })
        // 看得见的人有绿色对勾，读屏用户靠这一句
        announce(`第 ${unitIndex + 1} 句的录音已存上`)
      },

      read(videoId, unitIndex) {
        if (videoId === sandboxVideo) return Promise.resolve(sandboxed.get(unitIndex)?.bytes ?? null)
        return deps.getRecording(videoId, unitIndex).catch((e) => {
          console.warn('[record] 取录音失败：', e)
          return null
        })
      },

      async forget(videoId, unitIndex) {
        pending.delete(keyOf(videoId, unitIndex))
        const next = new Map(get().entries)
        next.delete(unitIndex)
        set({ entries: next, saveError: null })
        if (videoId === sandboxVideo) {
          sandboxed.delete(unitIndex)
          return
        }

        try {
          const res = await deps.removeRecording(videoId, unitIndex)
          applyUsage(res.usage)
        } catch (e) {
          // 界面上那一句已经按"没有录音"显示了。删文件失败的后果是它还占着空间，
          // 下次打开视频时又会出现在索引里——比"点了重录界面没反应"好
          console.warn('[record] 删这一句的录音失败：', e)
        }
      },

      /**
       * 删除全部录音（设置页的一键删除 / §6.7 的「清理」）。
       *
       * 确认框自己收掉：两个入口（提示条、徽标）都是点完就走，
       * 各自记得关的话，从徽标清理完会留一个空确认框挂在屏幕中间。
       */
      async clearAll() {
        const res = await deps.clearRecordings()
        pending.clear()
        sandboxed.clear()
        applyUsage(res.usage, { entries: new Map(), saveError: null, confirming: false })
      },

      reset() {
        indexedVideo = null
        pending.clear()
        if (get().entries.size > 0) set({ entries: new Map() })
      },

      sandbox(videoId) {
        const prev = sandboxVideo
        if (prev === videoId) return
        sandboxVideo = videoId
        sandboxed.clear()
        if (prev === null) {
          // 屏幕上正是这个视频：盘上那几条先不显示，引导里它是"一句都没录过"
          if (indexedVideo === videoId) set({ entries: new Map() })
          return
        }
        // 收起时丢掉引导里还没交出去的片段，不让它们晚一步落到真的录音里
        for (const key of [...pending.keys()]) if (key.startsWith(`${prev}:`)) pending.delete(key)
        // 屏幕上还是这个视频的话（原来就在看示例视频），索引里那几条是内存里的：换回盘上的
        if (indexedVideo === prev) void get().loadForVideo(prev)
      },
    }
  })
}

export const useRecordingStore = createRecordingStore(browserDeps)
