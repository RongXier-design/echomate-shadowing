/**
 * 菜单栏发给渲染进程的命令（主 → 渲染，通道 `menu:command`）。
 *
 * 菜单只管"用户点了哪一项"，响不响应由渲染进程判断：设置能不能开、引导是不是正在走，
 * 这些状态都在渲染进程里，菜单项的可用状态跟它实时同步做不到（见 electron/main/menu.ts）。
 */
export type MenuCommand = 'open-settings' | 'replay-onboarding'

export const MENU_COMMANDS: readonly MenuCommand[] = ['open-settings', 'replay-onboarding']

export function isMenuCommand(x: unknown): x is MenuCommand {
  return typeof x === 'string' && (MENU_COMMANDS as readonly string[]).includes(x)
}
