import { create } from 'zustand'
import { DEFAULT_MASK_CONFIG, sanitizeMaskConfig } from '@shared/mask-config'
import type { MaskMode } from '@shared/types'

/**
 * 字幕遮盖（v2-M2 §4B）。模式和比例存库。
 *
 * v2.2 起这里**没有随机种子**：遮哪几个词是 (视频, 句号, 比例) 的纯函数
 *（shared/mask.ts），开关遮盖、切模式、重新打开视频都不会换词。
 * 以前每次选择都重新洗牌，用户的反馈是「点击字幕遮盖会一直变换遮盖的词，
 * 我希望永远遮盖的是相同的词」。
 *
 * 单独一个 store，不挂在 captions 上：captions 讲的是"当前这个视频的字幕
 * 是什么"，换视频时整份清空；遮盖设置要跨视频活着。
 */

/** 上一次用的是哪种遮盖。只为快捷键 M 记着，不落库——落库的是当前模式本身 */
let lastMasked: Exclude<MaskMode, 'none'> = 'all'

interface MaskState {
  mode: MaskMode
  ratio: number
  /** 启动时把存好的模式与比例读回来 */
  load(): Promise<void>
  setMode(mode: MaskMode): Promise<void>
  setRatio(ratio: number): Promise<void>
  /**
   * 快捷键 M：遮盖一键开 / 关（v2.2，评估报告 C2）。
   *
   * 关 = 切到「不遮盖」；开 = 回到**上一次用的那种遮盖**（没用过就是「始终遮盖」）。
   * 走的还是 `setMode`，所以照样落库。被遮的词不变。
   */
  toggle(): Promise<void>
  /**
   * 哪几句已经揭开了（§4B.3）。**只在内存里**，不落库——
   * §4B.3：关掉视频或重新打开，全部重新遮上，方便下次再练。
   */
  revealed: ReadonlySet<number>
  /**
   * 报告"第 index 句听完了"。**调用方不需要知道当前是什么模式**——
   * 播放器那边只负责陈述事实，记不记在这里决定。
   */
  revealUnit(index: number): void
  /** 清空揭开记录。重新打开视频 / 回到"等待链接"时由 captions store 调 */
  clearRevealed(): void
}

export const useMaskStore = create<MaskState>((set, get) => ({
  mode: DEFAULT_MASK_CONFIG.mode,
  ratio: DEFAULT_MASK_CONFIG.ratio,
  revealed: new Set<number>(),

  async load() {
    const saved = await window.api.getShadowConfig()
    const clean = sanitizeMaskConfig(saved.mask)
    set({ mode: clean.mode, ratio: clean.ratio })
  },

  /**
   * 先落库再改 state：反过来的话界面变了、
   * 库里没存上，下次启动又回到旧值，而用户明明看见它变过。
   */
  async setMode(mode) {
    if (mode !== 'none') lastMasked = mode
    const saved = await window.api.setShadowConfig({ mask: { mode } })
    const clean = sanitizeMaskConfig(saved.mask)
    set({ mode: clean.mode, ratio: clean.ratio })
  },

  async setRatio(ratio) {
    const saved = await window.api.setShadowConfig({ mask: { ratio } })
    const clean = sanitizeMaskConfig(saved.mask)
    set({ mode: clean.mode, ratio: clean.ratio })
  },

  async toggle() {
    const mode = get().mode
    if (mode !== 'none') {
      lastMasked = mode
      await get().setMode('none')
    } else {
      await get().setMode(lastMasked)
    }
  },

  revealUnit(index) {
    /**
     * **只在「边听边揭」模式下累积**（2026-10-11 定）。
     *
     * 不加这个判断的话：用户先在「不遮盖」下看完整个视频，再切到「边听边揭」
     * 想练一遍——整篇已经全开了，这个模式当场失效，只能重载视频。
     * 「始终遮盖」同理（§4B.3：它本来就不自动揭开）。
     *
     * 放在这里而不是放在播放器那边，是为了让 player.ts 完全不认识遮盖模式：
     * 它只说"第 N 句听完了"，是不是要记下来是遮盖这一层自己的事。
     */
    if (get().mode !== 'reveal') return
    if (index < 0) return

    const prev = get().revealed
    if (prev.has(index)) return
    // 必须换一个新 Set：zustand 靠引用比较决定要不要重渲染，
    // 原地 add 的话界面上那一句永远不会揭开（和 selected 同一个坑）
    set({ revealed: new Set(prev).add(index) })
  },

  clearRevealed() {
    if (get().revealed.size === 0) return
    set({ revealed: new Set<number>() })
  },
}))
