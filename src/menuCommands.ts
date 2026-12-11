import type { MenuCommand } from '@shared/menu'
import { useOnboardingStore } from './onboarding/store'
import { useUiStore } from './store/ui'

/**
 * 顶栏的「设置」按钮此刻点不点得到。
 *
 * 菜单栏的「设置…」（⌘,）和它是同一个入口，规矩也该一样：按钮被锁住（引导期间的 inert）、
 * 被盖住（启动画面、确认框、设置浮层自己的遮罩）时，菜单也不响应。
 * 直接问按钮本身，而不是把"哪些东西会挡住它"再列一遍——以后多一种遮罩，这里不用跟着改。
 */
function settingsButtonReachable(): boolean {
  const btn = document.querySelector<HTMLElement>('[data-testid="settings-open"]')
  if (!btn || btn.closest('[inert]')) return false
  const r = btn.getBoundingClientRect()
  if (r.width === 0 || r.height === 0) return false
  const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
  return hit !== null && btn.contains(hit)
}

/** 菜单栏「设置…」：已经开着就什么都不做（不重复开，也不关） */
export function openSettingsFromMenu(): void {
  const ui = useUiStore.getState()
  if (ui.settingsOpen) return
  // 引导进行中按钮是 inert 的，这里自然不响应；走到完成页时按钮放开了，菜单也跟着放开
  if (!settingsButtonReachable()) return
  ui.openSettings()
}

/**
 * 菜单栏「重新看一遍上手引导」。引导已经在走时不响应（store 里管）；
 * 启动画面、确认框（清理录音、删视频、清零打卡这类）、「今日已练」浮层开着时也不响应：
 * 那些都在等用户做一个决定，不该被一段介绍盖掉。只开着设置浮层不算，重看会把它收掉。
 */
const REPLAY_BLOCKERS = '[data-testid="splash"], .modal-backdrop, [role="alertdialog"], [data-testid="today-panel"]'

export function replayOnboardingFromMenu(): void {
  if (document.querySelector(REPLAY_BLOCKERS)) return
  void useOnboardingStore.getState().replay()
}

export function handleMenuCommand(cmd: MenuCommand): void {
  if (cmd === 'open-settings') openSettingsFromMenu()
  else replayOnboardingFromMenu()
}
