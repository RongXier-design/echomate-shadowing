import { join } from 'node:path'
import { BrowserWindow, ipcMain, shell } from 'electron'
import { YOUTUBE_LOGIN_TITLE, type EmbedDiagnosis } from '@shared/youtube-embed'
import { createYouTubeLogin, diagnoseEmbed, type YouTubeLogin } from '../services/youtube-embed'

/**
 * 嵌入播放器那几条通道（shared/youtube-embed.ts 讲了为什么要有）：
 *
 *   · `youtube:diagnose-embed` —— 播放器报 101 / 150 时，渲染进程问一句：
 *     YouTube 的 iframe 里是"要求登录"还是"作者禁止嵌入"。iframe 跨源，只有主进程读得到。
 *     看的是**发问的那个页面**里的 frame，不是随便哪个窗口；
 *   · `youtube:open-login` —— 「登录 YouTube」按钮。开一个普通窗口去 Google 登录；
 *   · `youtube:login-closed`（主 → 渲染）—— 登录窗口关了，播放页据此重新加载视频。
 *
 * 登录窗口和主窗口用**同一个 session**（默认 session，两边都不设 partition）：
 * 登录写下的 cookie 嵌入播放器才带得上。应用里没有任何地方改 cookie / 第三方 cookie 的设置。
 */
export function registerYouTubeIpc(getMainWindow: () => BrowserWindow | null): YouTubeLogin {
  const login = createYouTubeLogin({
    createWindow: () => {
      const win = new BrowserWindow({
        width: 520,
        height: 720,
        title: YOUTUBE_LOGIN_TITLE,
        // 先不显示，造好、接好事件再 show（见 createYouTubeLogin）
        show: false,
        autoHideMenuBar: true,
        webPreferences: {
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
          /*
            这个窗口专用的 preload：让通行密钥请求立刻失败（shared/passkey-block.ts 讲了为什么）。
            只在这个窗口里：主窗口、播放器的 iframe 都不受影响。
            为什么不用别的办法：
              · Electron 没有"在某个窗口里关掉 WebAuthn"的开关。命令行 / 特性开关是整个应用的，主窗口也会跟着变；
                session 级别也没有处理 WebAuthn 请求的回调，而这个窗口和主窗口必须同一个 session（要共用登录 cookie）；
                app.configureWebAuthn 只能开 Touch ID 那种存在本机的密钥，用户 iCloud / 手机里的通行密钥照样用不上。
              · webContents.debugger 注入（Page.addScriptToEvaluateOnNewDocument）也能做到页面脚本之前，
                但跨源 iframe 要另外逐个接、和用户打开的开发者工具抢同一个调试通道、关窗还得收拾；
                preload 是 Electron 本来就为"页面脚本之前跑一段"准备的，每次跳页、每个 iframe 自动重跑，窗口关了就没了。
          */
          preload: join(__dirname, '../preload/youtube-login.cjs'),
          // 开着 sandbox 时它只是让 preload 也在 iframe 里跑（iframe 里一样没有 Node）：iframe 里发起的也拦
          nodeIntegrationInSubFrames: true,
          // 不设 partition：和主窗口同一个默认 session
        },
      })
      // preload 没跑起来就等于没拦：留个记录，不然又是"卡住不动"而且无从查起
      win.webContents.on('preload-error', (_e, path, err) => {
        console.error('[youtube-login] preload 出错：', path, err)
      })
      return win
    },
    openExternal: (url) => void shell.openExternal(url),
    onClosed: () => {
      const win = getMainWindow()
      if (win && !win.isDestroyed()) win.webContents.send('youtube:login-closed')
    },
  })

  ipcMain.handle('youtube:diagnose-embed', (e): Promise<EmbedDiagnosis> => {
    const wc = e.sender
    return diagnoseEmbed(() => (wc.isDestroyed() ? [] : wc.mainFrame.framesInSubtree))
  })

  ipcMain.handle('youtube:open-login', (): { opened: boolean } => login.open())

  return login
}
