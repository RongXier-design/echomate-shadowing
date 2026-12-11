import { create } from 'zustand'

/**
 * 跨组件的界面开关（v2.1-M2-4）。
 *
 * 两件事：**设置浮层开没开**，以及播放页那两个小浮层（「遮盖选项」「播放选项」）开着哪一个。
 *
 * 它本来是 `App.tsx` 的一个 `useState`，搬出来的原因只有一个：
 * 查词卡片在"没配好 AI"时要给一个「打开设置」按钮，而卡片在
 * `App → PlayPage → LookupCard` 三层之下。为这一个布尔值从顶上串三层回调，
 * 比一个 15 行的 store 更难读，而且下一个要用它的组件还得再串一遍。
 *
 * 设置是盖在当前页面上的**浮层**（Settings.dc.html）：打开不换页，关掉还在原来那一页。
 * 关闭的三个入口（关闭按钮 / Esc / 点遮罩）都在 SettingsDialog 里，走的都是 `closeSettings`。
 *
 * 跟读页和复习页挂在 window 上的快捷键（空格、数字键）在浮层开着时要让路，
 * 它们各自读这里的 `settingsOpen`——浮层里的按钮按空格不该让底下的视频开始播。
 *
 * ⚠️ **只放纯界面状态**。任何需要落库、需要主进程参与的东西都不属于这儿
 * ——那些有自己的 store（lookup / player / vocab …）。
 */
/** 顶栏导航的三页 */
export type Page = 'play' | 'vocab' | 'review'

/** 播放页的两个小浮层：字幕栏的「遮盖选项」、跟读控制的「播放选项」 */
export type PlayPopover = 'mask' | 'play'

interface UiState {
  /**
   * 现在在哪一页。本来是 App 里的 useState，搬进来是因为菜单栏的「重新看一遍上手引导」
   * 要先切到跟读页、走完再回到原来那一页，而引导的 store 够不着 App 的局部状态。
   */
  page: Page
  setPage(page: Page): void
  settingsOpen: boolean
  openSettings(): void
  closeSettings(): void
  /**
   * 开着的那个小浮层。**只有一个位置**：两个浮层分属两个组件，各记各的话
   * 会同时开着、互相盖住，一下 Esc 也说不清该关谁。
   */
  popover: PlayPopover | null
  /**
   * 启动画面开始揭开了没有。首次介绍的进场动效等它：启动画面还盖着的时候播，用户一帧都看不到。
   * 不显示启动画面时（测试、重看引导）一开始就是 true。
   */
  splashLeft: boolean
  markSplashLeft(): void
  /** 点入口：开着的是它就关掉，否则换成它（另一个随之收起） */
  togglePopover(which: PlayPopover): void
  closePopover(): void
}

export const useUiStore = create<UiState>((set) => ({
  page: 'play',
  setPage: (page) => set({ page }),
  settingsOpen: false,
  openSettings: () => set({ settingsOpen: true }),
  closeSettings: () => set({ settingsOpen: false }),
  splashLeft: typeof window !== 'undefined' && window.api?.splash === 'off',
  markSplashLeft: () => set((s) => (s.splashLeft ? s : { splashLeft: true })),
  popover: null,
  togglePopover: (which) => set((s) => ({ popover: s.popover === which ? null : which })),
  closePopover: () => set((s) => (s.popover === null ? s : { popover: null })),
}))
