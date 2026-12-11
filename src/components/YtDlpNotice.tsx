import { useEffect, useState } from 'react'
import type { AppErrorCode, YtDlpProgress } from '@shared/types'
import { useCaptionsStore } from '../store/captions'

/**
 * yt-dlp 首次下载的进度与失败（v2.1-M1 §4.4）。
 *
 * ## 为什么不挤进那条通用的"抓字幕失败"
 *
 * 那条说的是"这次抓字幕失败了"，而这里要说三件它说不了的事：
 * **进度**（37MB 要下几十秒，没有进度用户只会以为卡死了）、
 * **「重试」**（失败后不该只剩"重开应用"这一条路）、
 * 以及**"已缓存的视频照常可以回播"**——没网时那是用户唯一还能做的事，
 * 不说他会以为整个应用废了。
 *
 * v2.2 起**进度并进了「正在准备字幕」的第二步**（CaptionsProgress）：
 * 下载字幕工具就是"抓字幕"这一步慢的原因，另起一条提示会让人以为是两件事。
 * 失败时说的话和别的加载失败是同一个长相（设计稿 Errors），文案在
 * shared/captions-failure.ts，由 CaptionsProgress 画。
 * 这个文件只留两样：`useYtdlpProgress`（那一步要的数）和"哪几个码算字幕工具的失败"。
 */

/**
 * 这三个码是"字幕工具没准备好"；别的码是"这次抓字幕失败了"。两类的文案和 testid 都分开。
 *
 * ⚠️ **里面没有 `NETWORK`**，这是写完自查时改掉的一个真 bug：
 * `NETWORK` 被抓字幕那条路占着（"抓取字幕超时，检查网络后重试"），
 * 收进来的话一次普通的抓取超时会被这个组件说成
 * "没能准备好字幕工具 yt-dlp"——而用户明明已经有 yt-dlp 了。
 * 所以下载的网络失败单独一个 `YTDLP_NETWORK`（见 shared/types.ts）。
 */
const YTDLP_CODES: readonly AppErrorCode[] = [
  'YTDLP_NETWORK',
  'YTDLP_DOWNLOAD',
  'YTDLP_CHECKSUM',
]

export function isYtDlpError(code: AppErrorCode | undefined): boolean {
  return code !== undefined && YTDLP_CODES.includes(code)
}

export function ytdlpSizeText(p: YtDlpProgress): string {
  const mb = (n: number) => `${(n / 1e6).toFixed(1)} MB`
  /*
    ⚠️ `totalBytes` 为 null 时**绝不编百分比**。
    编出来的百分比会卡在某个数上不动，看起来像死了——比没有百分比更糟。
  */
  return p.totalBytes === null
    ? `已下载 ${mb(p.receivedBytes)}`
    : `${mb(p.receivedBytes)} / ${mb(p.totalBytes)}`
}

/**
 * 订阅主进程推来的下载进度。抓字幕结束（成功或失败）就清掉——
 * 否则下一次加载会先闪一下上一次的进度。
 */
export function useYtdlpProgress(): YtDlpProgress | null {
  const [progress, setProgress] = useState<YtDlpProgress | null>(null)
  const status = useCaptionsStore((s) => s.status)

  useEffect(() => window.api.onYtdlpProgress(setProgress), [])

  useEffect(() => {
    if (status !== 'loading') setProgress(null)
  }, [status])

  return status === 'loading' ? progress : null
}
