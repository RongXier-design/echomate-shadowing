import { ipcMain, type BrowserWindow } from 'electron'
import type {
  AppError,
  YtDlpEnsureResponse,
  YtDlpProgressPush,
  YtDlpStatus,
} from '@shared/types'
import { NetworkBlockedError } from '../services/no-network'
import { YtDlpProvisionError, type YtDlpProvisioner } from '../services/ytdlp-provision'
import { ytDlpVersion } from '../services/ytdlp'

/**
 * yt-dlp 的状态查询、下载（开发期的首次下载 / 手动更新）、取消。
 *
 * 这是**第二个**入口。第一个在 `YtDlpCaptionsSource.fetch()` 里（抓字幕之前），
 * 两个共用同一个 provisioner 实例，所以连点也只下一份。
 *
 * ⚠️ 这里**没有**"下载完了自动去抓字幕"这种事。两个入口各管各的：
 * 自检栏的「下载」只负责把二进制弄到位，播放页的触发由抓字幕那条路自己走。
 * 把它们串起来会让"点一下自检栏的按钮"顺手发起一次 YouTube 请求。
 */
export function registerYtDlpIpc(provisioner: YtDlpProvisioner): void {
  /** 只报现状，不联网 —— 打包用例靠它断言"第一次启动就是 ready，用的是包里那份" */
  ipcMain.handle('ytdlp:status', async (): Promise<YtDlpStatus> => {
    const status = provisioner.status()
    if (status.state !== 'ready' || !status.path) return status
    // 版本号要起子进程（约 6 秒），所以失败就算了，不影响"在位"这个结论
    try {
      return { ...status, version: await ytDlpVersion(status.path) }
    } catch {
      return { ...status, version: null }
    }
  })

  ipcMain.handle(
    'ytdlp:ensure',
    async (_e, options?: { force?: boolean }): Promise<YtDlpEnsureResponse> => {
      try {
        const path = await provisioner.ensure({ force: options?.force })
        let version: string | null = null
        try {
          version = await ytDlpVersion(path)
        } catch {
          version = null
        }
        return { ok: true, status: { state: 'ready', path, version } }
      } catch (e) {
        return { ok: false, error: toAppError(e) }
      }
    },
  )

  ipcMain.handle('ytdlp:cancel', (): void => provisioner.cancel())
}

/**
 * 进度的 sink。`index.ts` 在造 provisioner 时把它接上——
 * 推送要有窗口才能发，而 provisioner 不该知道 BrowserWindow 是什么。
 *
 * 进度是**主→渲染**推送，和 `study:suspend` 那组同向（§4.4）。
 * 节流在 provisioner 里做（37MB 按 64KB 一块是 500 多次，不节流会把 IPC 刷爆）。
 */
export function ytDlpProgressSink(getWindow: () => BrowserWindow | null) {
  return (p: YtDlpProgressPush): void => {
    // 窗口可能已经关了（用户在下载途中退出）。`isDestroyed` 不查就会抛
    const win = getWindow()
    if (win && !win.isDestroyed()) win.webContents.send('ytdlp:progress', p)
  }
}

/**
 * 三种失败三个码（§4.4）。分开的理由和 `YT_RATE_LIMITED` / `LLM_RATE_LIMIT`
 * 分开一样：**用户要做的事不同**。
 */
function toAppError(e: unknown): AppError {
  if (e instanceof YtDlpProvisionError) return { code: e.code, message: e.message }
  if (e instanceof NetworkBlockedError) return { code: 'YTDLP_NETWORK', message: e.message }
  /*
    用户主动取消。现在界面上还没有取消按钮（只开了 `ytdlp:cancel` 这条通道），
    所以这条暂时走不到；真要在界面上给取消，**它不该画成失败**。
  */
  if (e instanceof Error && e.name === 'AbortError') {
    return { code: 'YTDLP_DOWNLOAD', message: '下载已取消' }
  }
  return {
    code: 'YTDLP_DOWNLOAD',
    message: `下载 yt-dlp 失败：${e instanceof Error ? e.message : String(e)}`,
  }
}
