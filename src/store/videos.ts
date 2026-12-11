import { create } from 'zustand'
import type { VideoSummary } from '@shared/types'
import { useRecordingStore } from './recording'

/**
 * 练过的视频（v2-M2 §4A；v2.2 起显示在首屏的「最近练过」）。只读本地库，**一次网络都不打**。
 *
 * 为什么单独一个 store 而不是挂在 captions store 上：captions 讲的是
 * "当前这个视频的字幕是什么"，整份东西在换视频时会被清空（见它的 EMPTY）。
 * 这份列表恰恰相反——它要在换视频、甚至没有视频的时候都还在。
 */

export type VideosStatus = 'idle' | 'loading' | 'ready'

interface VideosState {
  status: VideosStatus
  items: VideoSummary[]
  /**
   * 正在确认要不要删的那一个视频；null = 确认框没开。
   *
   * v2.2 之前是"勾选若干个再点删除所选"。左侧那一列去掉之后，每行自己带一个「删除」，
   * 于是确认框问的永远是**这一个**视频——存 id 就够了，不需要一组勾选。
   * app 内对话框，不用原生 confirm（阻塞主进程、E2E 也难测）。
   */
  removing: string | null

  /** 刷新列表。时机：app 启动、加载完一个视频、删除之后（§4A.3） */
  load(): Promise<void>
  askRemove(videoId: string): Promise<void>
  cancelRemove(): void
  /** 真的删（确认框里点了「删除」） */
  remove(): Promise<void>
}

export const useVideosStore = create<VideosState>((set, get) => ({
  status: 'idle',
  items: [],
  removing: null,

  async load() {
    set({ status: 'loading' })
    const items = await window.api.listVideos()
    set((s) => ({
      status: 'ready',
      items,
      // 列表里已经没有它了（别处删掉了）：确认框跟着收掉，否则会去删一个不存在的视频
      removing: s.removing && items.some((v) => v.videoId === s.removing) ? s.removing : null,
    }))
  },

  async askRemove(videoId) {
    /**
     * 开框之前**先把列表读一遍**，为的是 `vocabCount`。
     *
     * §4A.3 列的刷新时机是「启动 / 加载完一个视频 / 删除之后」，
     * 中间用户完全可能收藏好几个生词——那时列表里的 vocabCount 是旧的，
     * 确认框会少报条数。而这个数字存在的唯一理由就是让用户知道
     * "这次牵涉到我多少条生词"，报错了比不报更糟。
     * 本地 SQLite 读一次，没有网络开销。
     */
    await get().load()
    if (get().items.some((v) => v.videoId === videoId)) set({ removing: videoId })
  },

  cancelRemove() {
    set({ removing: null })
  },

  async remove() {
    const id = get().removing
    if (!id) return

    await window.api.removeVideos([id])
    set({ removing: null })
    await get().load()
    /**
     * 录音占用跟着重读一次（v2-M4 §6.7，第 7 步）。
     *
     * 删视频会连带删掉它的录音（主进程那一侧），而**占用是全局的**：
     * 不重读的话，设置页还显示着删掉的那些字节，而"满了没有"也还按旧数算——
     * 原来已满的话，删完明明已经低于上限，界面上却还挂着"录音空间已满"。
     * 重读之后那条提示条自己就消失了（store/recording.ts 的 applyUsage）。
     *
     * 放在**这里**而不是组件里：删视频只有这一条路，
     * 搁在组件里的话，哪天多一个入口就会漏掉——而漏掉不报错。
     */
    await useRecordingStore.getState().loadUsage()
  },
}))
