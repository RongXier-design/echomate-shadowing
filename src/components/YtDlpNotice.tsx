import { useEffect, useState } from 'react'
import type { AppErrorCode, YtDlpProgress } from '@shared/types'
import { useCaptionsStore } from '../store/captions'

/**
 * yt-dlp 下载的提示条（v2.1-M1 §4.4）。
 *
 * ⚠️ v2.1.1 起安装包里带着 yt-dlp，**装好的应用里正常情况下见不到这一条**：
 * 后台更新不推进度、失败也不说（见 ytdlp-provision.ts 的 checkForUpdate）。
 * 它只在"抓字幕时手里一份都没有"的时候出现——开发期没跑过 `npm run fetch:ytdlp`，
 * 或者包里那份被弄丢了。所以进度那句不再说"只需要一次"。
 *
 * ## 为什么单独一个组件，不挤进 TranscriptPanel 那条通用 alert
 *
 * 那条 alert 说的是"这次抓字幕失败了"，而这里要说三件它说不了的事：
 * **进度**（37MB 要下几十秒，没有进度用户只会以为卡死了）、
 * **「重试」**（失败后不该只剩"重开应用"这一条路）、
 * 以及**"已缓存的视频照常可以回播"**——没网时那是用户唯一还能做的事，
 * 不说他会以为整个应用废了。
 *
 * 位置在布局流里（url 栏下面），**不浮在内容上**：浮层会盖住正在读的字幕。
 *
 * ⚠️ 这几句文案**断言抓不到**（空白被归一化、没人正面验过的那行字怎么写都绿）。
 * 打包用例正面断言了关键词，观感要截图自己看（§2.4）。
 */

/**
 * 这三个码归这里管；别的错误照旧走 TranscriptPanel 那条通用 alert。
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

/** 每种失败的下一步都不一样，所以分三句说，不合成一句含糊的 */
const NEXT_STEP: Partial<Record<AppErrorCode, string>> = {
  YTDLP_NETWORK: '连上网之后点「重试」。',
  YTDLP_DOWNLOAD: '可能是下载源变了。换个网络点「重试」，一直不行就要改程序。',
  YTDLP_CHECKSUM: '下载的文件校验不过，已经丢弃，没有写进任何地方。点「重试」重下一次。',
}

function sizeText(p: YtDlpProgress): string {
  const mb = (n: number) => `${(n / 1e6).toFixed(1)} MB`
  /*
    ⚠️ `totalBytes` 为 null 时**绝不编百分比**。
    编出来的百分比会卡在某个数上不动，看起来像死了——比没有百分比更糟。
  */
  return p.totalBytes === null
    ? `已下载 ${mb(p.receivedBytes)}`
    : `${mb(p.receivedBytes)} / ${mb(p.totalBytes)}`
}

export function YtDlpNotice() {
  const [progress, setProgress] = useState<YtDlpProgress | null>(null)
  const error = useCaptionsStore((s) => s.error)
  const status = useCaptionsStore((s) => s.status)
  const url = useCaptionsStore((s) => s.url)
  const fetchCaptions = useCaptionsStore((s) => s.fetch)

  /*
    ⚠️ 退订函数必须用上。不用的话 StrictMode 双挂载会留下一个永远收消息的
    旧监听——`onStudyLifecycle` 已经为这件事踩过一次（见 preload 的注释）。
  */
  useEffect(() => window.api.onYtdlpProgress(setProgress), [])

  // 抓字幕结束了就把进度收起来，不管成没成
  useEffect(() => {
    if (status !== 'loading') setProgress(null)
  }, [status])

  if (status === 'loading' && progress) {
    const pct =
      progress.totalBytes === null
        ? null
        : Math.min(100, Math.round((progress.receivedBytes / progress.totalBytes) * 100))
    return (
      <p className="note" data-testid="ytdlp-progress" data-pct={pct ?? ''}>
        正在下载最新版的字幕工具 yt-dlp（约 54 MB）… {sizeText(progress)}
      </p>
    )
  }

  if (status !== 'error' || !error || !isYtDlpError(error.code)) return null

  return (
    <div className="alert" data-testid="ytdlp-error" role="alert" data-code={error.code}>
      <p>
        没能准备好字幕工具 yt-dlp：{error.message}
        <span className="code"> [{error.code}]</span>
      </p>
      <p>{NEXT_STEP[error.code]}</p>
      {/* 这一句是这整块里最重要的：没网时回播已缓存的视频是用户唯一还能做的事 */}
      <p data-testid="ytdlp-error-cached">已经抓过的视频不受影响，在左边视频库里照常可以回播。</p>
      <button
        type="button"
        className="mini-btn"
        data-testid="ytdlp-retry"
        disabled={url === ''}
        onClick={() => void fetchCaptions(url)}
      >
        重试
      </button>
    </div>
  )
}
