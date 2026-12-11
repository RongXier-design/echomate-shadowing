import type { BrowserWindow } from 'electron'
import type { MenuCommand } from '@shared/menu'

/**
 * 菜单栏点了要交给界面的那几项（主 → 渲染，`menu:command`）。
 *
 * 发给应用自己的那个窗口，而不是"当前聚焦的窗口"：菜单项被点时窗口可能不在前台
 * （比如刚从别的应用切回来、窗口最小化着），那时没有聚焦的窗口，命令就丢了。
 */
export function menuCommandSink(getWindow: () => BrowserWindow | null) {
  return (cmd: MenuCommand): void => {
    const win = getWindow()
    if (win && !win.isDestroyed()) win.webContents.send('menu:command', cmd)
  }
}
