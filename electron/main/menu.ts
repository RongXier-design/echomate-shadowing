import { app, Menu, type MenuItemConstructorOptions } from 'electron'
import type { MenuCommand } from '@shared/menu'

export interface MenuOptions {
  /** 打包版不给开发者工具那几项（除非 devtools 为真） */
  isPackaged: boolean
  /** 打包版里也要开发者工具：启动时设 `SHADOW_DEVTOOLS=1`，排查问题用 */
  devtools: boolean
  /** 点了要交给渲染进程的那几项。菜单本身不判断响不响应 */
  send(cmd: MenuCommand): void
  /**
   * 「登录 YouTube…」：主进程自己开登录窗口，不经过渲染进程（和播放页错误旁边那颗按钮是同一个窗口）。
   * 放菜单里是给"还没撞上错误、想先登录"的人：登录之后嵌入播放器就带着登录状态。
   */
  openYouTubeLogin(): void
}

/**
 * 菜单栏的模板。纯函数：不碰 Electron 的运行时，单测直接看结构（tests/unit/menu.test.ts）。
 *
 * 用 role 的项照样写中文 label：不写的话 macOS 会按系统语言给英文名，
 * 而这个应用整个界面都是中文。
 *
 * 「设置…」和「重新看一遍上手引导」一直可点：它们能不能响应取决于渲染进程此刻的状态
 * （引导在不在走、有没有确认框盖着），菜单这边实时同步做不到，所以交给渲染进程去判断。
 */
export function buildMenuTemplate({ isPackaged, devtools, send, openYouTubeLogin }: MenuOptions): MenuItemConstructorOptions[] {
  const showDev = !isPackaged || devtools

  return [
    {
      label: 'EchoMate',
      submenu: [
        { role: 'about', label: '关于 EchoMate' },
        { type: 'separator' },
        { id: 'settings', label: '设置…', accelerator: 'CommandOrControl+,', click: () => send('open-settings') },
        { id: 'youtube-login', label: '登录 YouTube…', click: () => openYouTubeLogin() },
        { type: 'separator' },
        { role: 'hide', label: '隐藏 EchoMate', accelerator: 'Command+H' },
        { role: 'hideOthers', label: '隐藏其他', accelerator: 'Command+Alt+H' },
        { role: 'unhide', label: '全部显示' },
        { type: 'separator' },
        { role: 'quit', label: '退出 EchoMate', accelerator: 'Command+Q' },
      ],
    },
    {
      label: '编辑',
      // 必须有这一组：没有编辑菜单的话，输入框里的 ⌘C / ⌘V / ⌘A / ⌘Z 在 macOS 上一个都不管用
      submenu: [
        { role: 'undo', label: '撤销' },
        { role: 'redo', label: '重做' },
        { type: 'separator' },
        { role: 'cut', label: '剪切' },
        { role: 'copy', label: '拷贝' },
        { role: 'paste', label: '粘贴' },
        { role: 'selectAll', label: '全选' },
      ],
    },
    {
      label: '显示',
      submenu: [
        { role: 'togglefullscreen', label: '进入全屏' },
        ...(showDev
          ? ([
              { type: 'separator' },
              { role: 'reload', label: '重新加载' },
              { role: 'forceReload', label: '强制重新加载' },
              { role: 'toggleDevTools', label: '开发者工具' },
            ] satisfies MenuItemConstructorOptions[])
          : []),
      ],
    },
    {
      // 不挂 role: 'windowMenu' / 'help'：挂了 macOS 会往里补系统自己的项（窗口列表、帮助搜索框），
      // 应用没有中文本地化，补进来的是英文
      label: '窗口',
      submenu: [
        { role: 'minimize', label: '最小化' },
        { role: 'zoom', label: '缩放' },
        { type: 'separator' },
        { role: 'close', label: '关闭窗口', accelerator: 'Command+W' },
      ],
    },
    {
      label: '帮助',
      submenu: [{ id: 'replay-onboarding', label: '重新看一遍上手引导', click: () => send('replay-onboarding') }],
    },
  ]
}

/** 装上菜单栏。窗口创建时调用，重复调用只是换一份同样的菜单 */
export function installAppMenu(
  send: (cmd: MenuCommand) => void,
  openYouTubeLogin: () => void,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const template = buildMenuTemplate({
    isPackaged: app.isPackaged,
    devtools: env.SHADOW_DEVTOOLS === '1',
    send,
    openYouTubeLogin,
  })
  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}
