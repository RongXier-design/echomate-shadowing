import { create } from 'zustand'

/**
 * 给读屏用的一句话播报（全应用一个，画在 components/LiveAnnouncer）。
 *
 * 录音存上、收藏、复习做完这三件事，看得见的人靠对勾、变绿、换字知道；
 * 读屏用户只能靠这里补一句。「轮到你了」不播：每几秒一次，视频停下的安静本身就是信号。
 *
 * `seq` 每次都加一：连着两次同一句话（收藏了两个词）也要再念一遍，
 * 播报区靠它换掉里面的节点。
 */
interface AnnounceState {
  text: string
  seq: number
  announce(text: string): void
}

export const useAnnounceStore = create<AnnounceState>((set) => ({
  text: '',
  seq: 0,
  announce: (text) => set((s) => ({ text, seq: s.seq + 1 })),
}))

/** 写一句播报。store 里的动作（录音、收藏）直接调这个，不用拿组件 */
export function announce(text: string): void {
  useAnnounceStore.getState().announce(text)
}
