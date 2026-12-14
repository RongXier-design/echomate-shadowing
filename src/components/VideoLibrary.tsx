import { useEffect, useRef, useState } from 'react'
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
 *
 * **高度固定**（2026-12-14，用户要求）：以前每加一个视频这一栏就长一截，把下面的
 * 「从这些开始」越顶越远。现在列表区永远是四行那么高（起初定的三行，用户看了嫌矮，改成四行）——
 * 视频少于四个也一样高，0 个时在里面写一句「还没有视频」。超过四个时第四行下面出现「更多」：
 *   · 收起时只渲染前四个（不是渲染全部再裁掉——裁掉的行还能被 Tab 走到、被滚轮滚出来）；
 *   · 点「更多」后渲染全部，列表区高度不变，右边出现滚动条；按钮变成「收起」；
 *   · 「更多 / 收起」那一行的位置**一直留着**，四个以内时是空的——
 *     否则第五个视频进来、按钮出现的那一刻，下面的内容又会被推下去一行；
 *   · 离开首页（去跟读了）就收起，下次回来还是前四个；删到四个以内也自动收起。
 * 每行的标题最多两行，超出用省略号、悬停看完整标题，这样每行一样高，不会有半截的行。
 */
export const RECENT_VISIBLE = 4

export function RecentVideos({ onOpen, atHome }: { onOpen: (url: string) => void; atHome: boolean }) {
  const status = useVideosStore((s) => s.status)
  const items = useVideosStore((s) => s.items)
  const removing = useVideosStore((s) => s.removing)
  const load = useVideosStore((s) => s.load)
  const askRemove = useVideosStore((s) => s.askRemove)
  const cancelRemove = useVideosStore((s) => s.cancelRemove)
  const remove = useVideosStore((s) => s.remove)

  const cancelRef = useRef<HTMLButtonElement>(null)

  const [expanded, setExpanded] = useState(false)
  // 离开首页就收起：回来时又是前四个，滚动位置也从头开始
  useEffect(() => {
    if (!atHome) setExpanded(false)
  }, [atHome])
  const hasMore = items.length > RECENT_VISIBLE
  // 删到四个以内时 hasMore 变 false，自然就收起了；不用再单独清 expanded
  const open = expanded && hasMore
  const shown = open ? items : items.slice(0, RECENT_VISIBLE)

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

      <div className="ep-recent-box" id="recent-videos-box" data-testid="recent-box" data-expanded={open}>
        {status === 'ready' && items.length === 0 && (
          <p className="ep-recent-empty" data-testid="library-empty">
            还没有视频，快来学习吧😊
          </p>
        )}

        <ul className="ep-recent-list" data-testid="library-list">
          {shown.map((item) => {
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
                    // 标题最多显示两行，长标题被省略号截掉，悬停看全名
                    title={item.title}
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
      </div>

      <div className="ep-recent-more" data-testid="recent-more-row">
        {hasMore && (
          <button
            type="button"
            className="ep-link"
            data-testid="recent-more"
            aria-expanded={open}
            aria-controls="recent-videos-box"
            onClick={() => setExpanded(!open)}
          >
            {open ? '收起' : '更多'}
          </button>
        )}
      </div>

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
