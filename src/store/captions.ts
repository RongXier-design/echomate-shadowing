import { create } from 'zustand'
import type { AppError, Cue, ShadowUnit } from '@shared/types'
import { useMaskStore } from './mask'
import { usePlayerStore } from './player'

export type CaptionsStatus = 'idle' | 'loading' | 'ready' | 'error'

interface CaptionsState {
  status: CaptionsStatus
  title: string
  cues: Cue[]
  /** 断句后的跟读单元；全文视图按它排版 */
  units: ShadowUnit[]
  source: 'manual' | 'auto' | null
  hasWordTimings: boolean
  /** 自动字幕是否经过 LLM 标点还原。false 时断句走的是「停顿 + 词数」那条回退路径 */
  punctuated: boolean
  /** 没补上标点的原因；补上了是 null。界面靠它把「未补标点」说成人话 */
  punctuationError: AppError | null
  /** 这次结果是从本地库读的还是刚抓的 */
  cached: boolean
  error: AppError | null
  /**
   * 这份字幕**属于哪个视频**（v2.1-M7-5b）。取自**返回结果**，不是请求时的 `url`。
   *
   * ⚠️ 不能从 `url` 算：`url` 在请求发出时就写好了，过期结果盖进来时它不会变——
   * 拿它判断"现在显示的是谁的字幕"，会和串台 bug 一起绿。
   * 字幕区的 `data-video-id` 读的就是它。
   */
  videoId: string | null

  /** 最近一次加载用的链接，「重新处理」要拿它再发一次 */
  url: string

  fetch(url: string, options?: { refresh?: boolean; repunctuate?: boolean }): Promise<void>
  /** 重新补标点：绕开标点缓存重问模型，不重抓字幕 */
  repunctuate(): Promise<void>
  reset(): void
}

const EMPTY = {
  status: 'idle' as CaptionsStatus,
  title: '',
  cues: [] as Cue[],
  units: [] as ShadowUnit[],
  source: null,
  hasWordTimings: false,
  punctuated: false,
  punctuationError: null,
  cached: false,
  error: null,
  videoId: null as string | null,
}

/**
 * 最近一次 `fetch()` / `reset()` 的编号（v2.1-M7-5b，BACKLOG #77）。
 *
 * ## 为什么要有它
 *
 * 用户在 A 的字幕还没抓完时打开了 B，A 的结果晚到，原先会**直接盖掉 B**：
 * 播放器放着 B、字幕栏却是 A 的。M7-7 真机上撞到过（第一次用要先下 37MB 的 yt-dlp，
 * 而单飞下载会让所有在等的请求**同时放行**，A、B 真的在赛跑）。2.0 就有，只是更难撞上。
 *
 * 错着的时候不只是看着不对：收藏的词会记成「B 的视频 + A 的例句」，
 * 跟读录音会按 A 的句号存进 B 名下、覆盖 B 原来那一句的录音。
 *
 * ## 怎么用
 *
 * 每次 `fetch()` 领一个号，await 回来先比号：不是最新的就**整个丢掉**——
 * 成功和失败都丢（晚到的失败同样不该把 B 的字幕换成 A 的报错）。
 * `reset()` 也加一：删掉正在播的视频回到「等待链接」后，在途的结果不许把字幕写回来。
 *
 * 只管**显示**。主进程照旧存库：A 抓完照样进视频库，下次打开直接读缓存。
 *
 * 用计数而不是比 URL：同一个链接的「重新补标点」和再次加载也会赛跑，计数一并管住。
 */
let latest = 0

export const useCaptionsStore = create<CaptionsState>((set, get) => ({
  ...EMPTY,
  url: '',

  async fetch(url, options = {}) {
    const mine = ++latest
    set({ ...EMPTY, url, status: 'loading' })
    // 旧视频的单元边界要先清掉，否则新视频加载期间跟读会停在错误的位置
    usePlayerStore.getState().setUnits([])
    /**
     * 重新打开视频**不换被遮的词**（v2.2）：遮哪几个只看视频和比例（shared/mask.ts）。
     * 清的只是揭开记录。
     */
    // 揭开记录跟着清空（§4B.3：关掉视频或重新打开，全部重新遮上，方便下次再练）。
    // 从视频库点开走的也是这条路（PlayPage 的 openVideo → fetchCaptions）
    useMaskStore.getState().clearRevealed()

    const res = await window.api.fetchCaptions(url, options)
    // 过期：等的这段时间里用户已经换了视频（或回到了「等待链接」）。见 `latest` 的注释
    if (mine !== latest) return
    if (!res.ok) {
      set({ status: 'error', error: res.error })
      return
    }

    // 边界暂停在播放器的 200ms 轮询里判断，单元必须推给播放器
    usePlayerStore.getState().setUnits(res.result.units)

    set({
      status: 'ready',
      title: res.result.video.title,
      cues: res.result.cues,
      units: res.result.units,
      source: res.result.source,
      hasWordTimings: res.result.hasWordTimings,
      punctuated: res.result.punctuated,
      punctuationError: res.result.punctuationError,
      cached: res.cached,
      error: null,
      videoId: res.result.video.videoId,
    })
  },

  async repunctuate() {
    const url = get().url
    if (!url) return
    await get().fetch(url, { repunctuate: true })
  },

  reset() {
    // 在途的那次作废：回到「等待链接」之后它不许再把字幕写回来
    latest++
    set({ ...EMPTY, url: '' })
    usePlayerStore.getState().setUnits([])
    // 回到"等待链接"（删掉了正在播的视频）同样算一次关掉视频
    useMaskStore.getState().clearRevealed()
  },
}))
