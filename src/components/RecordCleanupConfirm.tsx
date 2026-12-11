import { useEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import { formatBytes } from '@shared/record-config'
import { useModalFocus } from '../hooks/useModalFocus'
import { useRecordingStore } from '../store/recording'

/**
 * 「清理全部录音」的确认弹窗（v2-M4 §6.7）。
 *
 * 入口在跟读控制里那条"录音已经占满"的说明上（设计稿 Errors，见 ShadowControls）。
 * 这个组件挂在 App 那一层：录音占用是**全局**的，确认框要盖住整个窗口。
 *
 * ## 「清理」= 删除全部录音
 *
 * 不可恢复，所以先弹确认框，**沿用视频库那套整页遮罩 + 居中弹层**（§6.7）：
 * 和设置里那个原地展开的确认（`.confirm.inline`）刻意不同——
 * 那个的上下文就在"已占用 523 MB"那一行旁边，用户的视线不用离开那个数字；
 * 而这一条是从跟读控制点进来的，背后页面可能正在播视频，得先把其它操作拦住。
 *
 * 为什么只有"全删"一条路：§6.7 定的「清理」就是删除全部。按视频、按日期
 * 挑着删需要一个列表界面（选哪些、各占多少），那是另一期的事；
 * 而此刻用户要的是"马上能继续录"。设置里始终有「删除全部录音」，
 * 两处删的是同一份东西（走同一条 `recording:clear`）。
 */
export function RecordCleanupConfirm() {
  const usage = useRecordingStore((s) => s.usage)
  const confirming = useRecordingStore((s) => s.confirming)
  const cancelClear = useRecordingStore((s) => s.cancelClear)
  const clearAll = useRecordingStore((s) => s.clearAll)

  const cancelRef = useRef<HTMLButtonElement>(null)

  const dialogRef = useRef<HTMLDivElement>(null)

  // 弹窗一出来焦点落在「取消」上：回车这时按下去是取消，不是删掉全部录音
  // （和视频库那个删除确认同一条规矩）。Tab 圈在框里，关掉后焦点还给「清理录音」
  useModalFocus(confirming, dialogRef, cancelRef)

  // Esc = 取消。挂在 window 上而不是弹窗元素上：焦点可能被用户点到别处，
  // 挂在元素上的 onKeyDown 那时就收不到了，而 Esc 必须总是管用
  useEffect(() => {
    if (!confirming) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        cancelClear()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [confirming, cancelClear])

  return (
    <>
      {confirming &&
        createPortal(
          <div
            className="modal-backdrop"
            data-testid="record-cleanup-backdrop"
            // 点遮罩空白处 = 取消。只认落在遮罩自己身上的那一下，
            // 否则在弹窗里按下、拖到外面松手也会被当成点了遮罩
            onMouseDown={(e) => {
              if (e.target === e.currentTarget) cancelClear()
            }}
          >
            <div
              className="modal"
              ref={dialogRef}
              role="dialog"
              aria-modal="true"
              aria-labelledby="record-cleanup-title"
              data-testid="record-cleanup"
            >
              <p id="record-cleanup-title" data-testid="record-cleanup-text">
                要删除全部 {usage.count} 句录音（{formatBytes(usage.bytes)}）吗？
                <strong>删掉就找不回来了。</strong>
              </p>
              <p className="note" data-testid="record-cleanup-note">
                删完就能接着录。只删录音，字幕、生词和学习时长一个都不动。
              </p>
              <div className="modal-actions">
                {/* 取消**排在前面**，而且拿默认焦点：回车是取消，不是删除 */}
                <button
                  type="button"
                  ref={cancelRef}
                  data-testid="record-cleanup-cancel"
                  onClick={cancelClear}
                >
                  取消
                </button>
                <button
                  type="button"
                  className="danger"
                  data-testid="record-cleanup-ok"
                  onClick={() => void clearAll()}
                >
                  删除全部录音
                </button>
              </div>
            </div>
          </div>,
          document.body,
        )}
    </>
  )
}
