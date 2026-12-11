import type { ReactNode } from 'react'
import { captionsFailureCopy } from '@shared/captions-failure'
import { Icon } from './Icon'
import { StatusNote } from './StatusNote'
import { isYtDlpError, useYtdlpProgress, ytdlpSizeText } from './YtDlpNotice'
import { useCaptionsStore } from '../store/captions'
import { playerFound, usePlayerStore } from '../store/player'

type StepState = 'done' | 'current' | 'todo'

/** 一步：左边一个圆（打勾 / 实心环 / 空心环），右边标题 + 说明 */
function Step({
  id,
  state,
  title,
  children,
}: {
  id: string
  state: StepState
  title: string
  children?: ReactNode
}) {
  return (
    <li className="ep-step" data-testid={`captions-step-${id}`} data-state={state}>
      <span className="ep-step-mark" aria-hidden="true">
        {state === 'done' && (
          <Icon name="check" />
        )}
      </span>
      <div className="ep-step-body">
        {state === 'todo' ? title : <strong>{title}</strong>}
        {children}
      </div>
    </li>
  )
}

/**
 * 字幕还没好时右栏显示的东西（v2.2，评估报告 B1）。
 *
 * 字幕实测要等约 25 秒，以前这段时间右列只有一个 11px 的「抓取中…」。
 * 现在分三步说清楚到哪了、通常要多久，并且告诉用户**视频已经能看了**
 *（用视频上的原生控件；应用自己不画播放键）。
 *
 * ⚠️ 第三步（切句）没有自己的信号：抓字幕、补标点、切句在主进程里是同一次调用，
 * 回来就是全部做完。所以它在等待期间一直是"还没到"，不编一个假的中间状态。
 *
 * 出错时是一条红色的说明（设计稿 Errors）：发生了什么、影响什么、下一步点哪里。
 * 每个错误码说什么在 shared/captions-failure.ts。下一步只有一个按钮：
 * 再试有用的给「重试」，这个视频本身不行的给「换一个视频」。
 */
export function CaptionsProgress({ onChangeVideo }: { onChangeVideo: () => void }) {
  const status = useCaptionsStore((s) => s.status)
  const error = useCaptionsStore((s) => s.error)
  const url = useCaptionsStore((s) => s.url)
  const fetchCaptions = useCaptionsStore((s) => s.fetch)
  const progress = useYtdlpProgress()

  const failed = status === 'error'
  // 播放器就绪 = 视频找到了。播放器出错（比如禁止嵌入）不算，也不打勾
  const found = usePlayerStore(playerFound)

  const copy = captionsFailureCopy(error ?? { code: 'UNKNOWN', message: '' })
  const ytdlpFailed = isYtDlpError(error?.code)

  const pct =
    progress && progress.totalBytes !== null
      ? Math.min(100, Math.round((progress.receivedBytes / progress.totalBytes) * 100))
      : null

  return (
    <div className="ep-prep" data-testid="captions-progress" data-failed={failed}>
      <span className="ep-label">字幕</span>
      <h1 className="ep-prep-title">{failed ? '字幕没有准备好' : '正在准备字幕'}</h1>

      {!failed && (
        <>
          <ol className="ep-steps">
            <Step id="found" state={found ? 'done' : 'current'} title="找到视频" />
            <Step id="fetch" state="current" title="正在抓字幕">
              <div className="ep-step-note">通常要 5 到 30 秒</div>
              {/*
                yt-dlp 首次下载的进度并在这一步里：它就是这一步慢的原因。
                总大小未知时不编百分比（编出来的会卡在某个数上，看着像死了）。
              */}
              {progress && (
                <div className="ep-step-note" data-testid="ytdlp-progress" data-pct={pct ?? ''}>
                  正在下载字幕工具 yt-dlp（第一次使用需要，约 37 MB）… {ytdlpSizeText(progress)}
                </div>
              )}
              <div
                className="ep-progress"
                role="progressbar"
                aria-label="抓字幕进度"
                aria-valuemin={0}
                aria-valuemax={100}
                {...(pct === null ? {} : { 'aria-valuenow': pct })}
                data-testid="captions-progressbar"
                data-indeterminate={pct === null}
              >
                <div className="ep-progress-fill" style={pct === null ? undefined : { width: `${pct}%` }} />
              </div>
            </Step>
            <Step id="split" state="todo" title="切成跟读的句子" />
          </ol>
          <p className="ep-prep-lead">
            视频已经可以播放。字幕准备好之前，可以先用视频上的控件看一遍，熟悉内容。
          </p>
          <p className="ep-prep-note">字幕只抓一次，之后再打开这个视频不用等。</p>
        </>
      )}

      {failed && error && (
          <StatusNote
            tone="bad"
            title={copy.title}
            // yt-dlp 自己的三个码单独一个 testid：它们说的是"工具没准备好"，不是"这次没抓到"
            testId={ytdlpFailed ? 'ytdlp-error' : 'transcript-error'}
            code={error.code}
            actions={
              copy.action === 'retry' ? (
                <button
                  type="button"
                  className="ep-btn ex-note-btn"
                  data-testid={ytdlpFailed ? 'ytdlp-retry' : 'captions-retry'}
                  disabled={url === ''}
                  onClick={() => void fetchCaptions(url)}
                >
                  重试
                </button>
              ) : (
                <button
                  type="button"
                  className="ep-btn ex-note-btn"
                  data-testid="change-video"
                  onClick={onChangeVideo}
                >
                  换一个视频
                </button>
              )
            }
          >
            {copy.body}
            {copy.detail && (
              <span className="ex-note-detail" data-testid="captions-error-detail">
                {error.message}
              </span>
            )}
          </StatusNote>
      )}

      {/* 说明里已经有「换一个视频」时不再重复一个 */}
      {!(failed && copy.action === 'change') && (
        <div className="ep-head-links">
          <button type="button" className="ep-link" data-testid="change-video" onClick={onChangeVideo}>
            换一个视频
          </button>
        </div>
      )}
    </div>
  )
}
