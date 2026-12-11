import { useEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import type { VideoSummary } from '@shared/types'
import { formatTime } from '@shared/youtube'
import { useModalFocus } from '../hooks/useModalFocus'
import { useVideosStore } from '../store/videos'

/**
 * 每行第二行那句小字：时长 · 字幕类型。
 *
 * 自动字幕那一种整行换成 `--warn` 色并把后果说出来——视频有没有人工字幕
 * 决定了断句准不准，而这件事以前要等加载完才看得出来（评估报告 A1）。
 * 库里没记字幕类型的老视频只写时长，**不猜**。
 */
function metaOf(item: VideoSummary): { text: string; warn: boolean } {
  if (item.captionSource === 'manual') return { text: '人工字幕', warn: false }
  if (item.captionSource === 'auto') return { text: '自动字幕，断句可能不准', warn: true }
  return { text: '', warn: false }
}

/**
 * 首屏右栏的「最近练过」（v2.2，原来是播放页左侧常驻的一列「视频库」）。
 *
 * 数据和删除能力原样搬过来：点标题从本地缓存打开（不联网），删除的是字幕缓存、
 * 生词保留。变了的只有两处：
 *   · 不再常驻——它只回答"接着练哪个"，那是首屏的问题，跟读时不该占着一列。
 *     于是"删掉了正在播的那个视频"这种情况也不存在了：能看到这份列表时，没有视频在播；
 *   · 删除从"勾选 + 删除所选"变成每行一个「删除」，确认框问的是这一个视频。
 */
export function RecentVideos({ onOpen }: { onOpen: (url: string) => void }) {
  const status = useVideosStore((s) => s.status)
  const items = useVideosStore((s) => s.items)
  const removing = useVideosStore((s) => s.removing)
  const load = useVideosStore((s) => s.load)
  const askRemove = useVideosStore((s) => s.askRemove)
  const cancelRemove = useVideosStore((s) => s.cancelRemove)
  const remove = useVideosStore((s) => s.remove)

  const cancelRef = useRef<HTMLButtonElement>(null)

  // §4A.3 的第一个刷新时机：app 启动（这个组件随播放页一直挂着）
  useEffect(() => {
    void load()
  }, [load])

  const target = removing ? (items.find((v) => v.videoId === removing) ?? null) : null

  const dialogRef = useRef<HTMLDivElement>(null)

  /**
   * 确认框一开，焦点落在「取消」上——不可恢复的操作，回车默认是"不删"。
   * Tab 圈在框里；取消后焦点回到那一行的「删除」。Esc 关掉（等于取消）。
   */
  useModalFocus(target !== null, dialogRef, cancelRef)

  useEffect(() => {
    if (!target) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        cancelRemove()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [target, cancelRemove])

  return (
    <section
      className="ep-recent"
      aria-label="最近练过"
      data-testid="recent-videos"
      data-status={status}
      data-count={items.length}
    >
      <span className="ep-label">最近练过</span>

      {status === 'ready' && items.length === 0 && (
        <p className="ep-recent-empty" data-testid="library-empty">
          还没有加载过视频。在左边粘贴一个 YouTube 链接开始。
        </p>
      )}

      <ul className="ep-recent-list" data-testid="library-list">
        {items.map((item) => {
          const meta = metaOf(item)
          return (
            <li
              key={item.videoId}
              className="ep-recent-item"
              data-testid="library-item"
              data-video-id={item.videoId}
              data-caption-source={item.captionSource ?? ''}
            >
              <div className="ep-recent-info">
                <button
                  type="button"
                  className="ep-recent-title"
                  data-testid="library-open"
                  onClick={() => onOpen(`https://www.youtube.com/watch?v=${item.videoId}`)}
                >
                  {item.title}
                </button>
                <span className="ep-recent-meta" data-testid="library-meta" data-warn={meta.warn}>
                  <span data-testid="library-duration">{formatTime(item.durationMs)}</span>
                  {meta.text && (
                    <>
                      {' · '}
                      <span data-testid="library-source">{meta.text}</span>
                    </>
                  )}
                </span>
              </div>
              <button
                type="button"
                className="ep-link danger"
                data-testid="library-remove"
                aria-label={`删除 ${item.title}`}
                onClick={() => void askRemove(item.videoId)}
              >
                删除
              </button>
            </li>
          )
        })}
      </ul>

      {target &&
        /*
          挂到 body 上：确认框是全屏的模态层，留在这一栏里会被祖先的
          overflow 和层叠上下文裁掉。
        */
        createPortal(
          <div
            className="modal-backdrop"
            data-testid="library-confirm-backdrop"
            onMouseDown={(e) => {
              // 只有点在遮罩本身才算"点外面"；点对话框里面会冒泡上来，不能当成取消
              if (e.target === e.currentTarget) cancelRemove()
            }}
          >
            <div
              className="modal"
              ref={dialogRef}
              role="dialog"
              aria-modal="true"
              aria-labelledby="library-confirm-title"
              data-testid="library-confirm"
            >
              <p id="library-confirm-title" data-testid="library-confirm-text">
                要删除「{target.title}」的字幕缓存吗？
              </p>
              {target.vocabCount > 0 && (
                <p className="note" data-testid="library-confirm-vocab">
                  生词本里有 {target.vocabCount} 条来自这个视频，删除后生词保留，
                  但点「回到原句」时需要重新联网抓字幕。
                </p>
              )}
              <div className="modal-actions">
                <button
                  type="button"
                  ref={cancelRef}
                  data-testid="library-confirm-cancel"
                  onClick={cancelRemove}
                >
                  取消
                </button>
                <button
                  type="button"
                  className="danger"
                  data-testid="library-confirm-ok"
                  onClick={() => void remove()}
                >
                  删除
                </button>
              </div>
            </div>
          </div>,
          document.body,
        )}
    </section>
  )
}
