import { create } from 'zustand'
import { ALL_TIPS_SEEN, type TipId, type TipsSeen } from '@shared/tips'
import { useLookupStore } from './lookup'
import { usePlayerStore } from './player'

/**
 * 用到时才出现的提示（设计稿 Tips，文案和两条提示各自的时机见 shared/tips.ts）。
 *
 * 这里只管一件事：**每条看过没有**。在哪儿出现由放 `<Tip>` 的地方决定
 * （字幕上方、回听那一行下面），所以两条不会一起弹出来——各等各的时机。
 *
 * 读回来之前一律当"看过"：先画出来再收回去的话，老用户每次启动都会看到提示闪一下。
 */
interface TipsState {
  seen: TipsSeen
  /**
   * 暂时一条都不显示，但**不记成看过**。给首次启动的引导用：
   * 引导正带着用户一步步做的时候，不该同时再冒出别的提示；引导结束后放开，提示照常等自己的时机。
   */
  hold: boolean
  /**
   * 用了功能也不记成看过。从菜单重看引导时用：引导会带着人点词、回听，
   * 但那是在示例视频上演示，不该把他还没看过的提示顺手消掉（重看不动用户的任何状态）。
   */
  freeze: boolean
  load(): Promise<void>
  /** 点了「知道了」，或者用过那个功能：以后不再出现 */
  markSeen(id: TipId): Promise<void>
  setHold(hold: boolean): void
  setFreeze(freeze: boolean): void
}

export const useTipsStore = create<TipsState>((set, get) => ({
  seen: ALL_TIPS_SEEN,
  hold: false,
  freeze: false,

  async load() {
    try {
      set({ seen: await window.api.getTips() })
    } catch (e) {
      // 读不到就不提示：比每次启动都弹一遍好
      console.warn('[tips] 读提示状态失败：', e)
    }
  },

  async markSeen(id) {
    if (get().seen[id]) return
    // 先在界面上收掉，再落库：点「知道了」不该等一次 IPC 才有反应
    set({ seen: { ...get().seen, [id]: true } })
    try {
      await window.api.markTipSeen(id)
    } catch (e) {
      console.warn('[tips] 记提示状态失败：', e)
    }
  },

  setHold(hold) {
    set({ hold })
  },

  setFreeze(freeze) {
    set({ freeze })
  },
}))

/*
  "用过那个功能之后就不再出现"。在这里订阅另外两个 store，而不是到它们里面各插一行：
  查词和回听不该知道有提示这回事。

    · 查了任何一个词（点词、拖选、底下的搜索框）→ 点词查词那条不再出现；
    · 回听过一次（「听我的」或「原声接我的」，按键或点按钮）→ 快捷键那条不再出现。
*/
useLookupStore.subscribe((s, prev) => {
  if (useTipsStore.getState().freeze) return
  if (s.status !== 'idle' && prev.status === 'idle') void useTipsStore.getState().markSeen('lookup')
})
usePlayerStore.subscribe((s, prev) => {
  if (useTipsStore.getState().freeze) return
  if (s.review && !prev.review) void useTipsStore.getState().markSeen('listen')
})
