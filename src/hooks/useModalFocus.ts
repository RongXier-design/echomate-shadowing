import { useEffect, type RefObject } from 'react'

const FOCUSABLE = 'button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

/**
 * 模态确认框的焦点规矩（`aria-modal="true"` 说的就是这三条）：
 *   · 打开时焦点落到 `initialRef` 上（不可恢复的操作落在「取消」上，回车是"不做"）；
 *   · Tab 只在框里转，不漏到遮罩后面那些看不见却按得动的控件上；
 *   · 关掉后焦点回到打开它的那个按钮；那个按钮已经不在了（那一行刚被删掉）就不管。
 *     焦点已经进了 iframe（点视频把浮层关掉的那种情况）也不管，原因见清理函数。
 *
 * Tab 挂在 window 的捕获阶段：焦点万一已经跑到框外，挂在框上的 onKeyDown 收不到。
 */
export function useModalFocus(
  open: boolean,
  dialogRef: RefObject<HTMLElement | null>,
  initialRef: RefObject<HTMLElement | null>,
): void {
  useEffect(() => {
    if (!open) return
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null
    initialRef.current?.focus()

    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Tab') return
      const dialog = dialogRef.current
      if (!dialog) return
      const items = [...dialog.querySelectorAll<HTMLElement>(FOCUSABLE)]
      if (items.length === 0) {
        e.preventDefault()
        return
      }
      const first = items[0]
      const last = items[items.length - 1]
      const active = document.activeElement
      const outside = !(active instanceof HTMLElement) || !dialog.contains(active)
      if (e.shiftKey && (outside || active === first)) {
        e.preventDefault()
        last.focus()
      } else if (!e.shiftKey && (outside || active === last)) {
        e.preventDefault()
        first.focus()
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => {
      window.removeEventListener('keydown', onKey, true)
      /*
        点视频关掉浮层时，键盘焦点已经在视频的 iframe 里了。这时再 focus 入口按钮，
        只会把外层文档的 activeElement 改成按钮，真正的焦点还留在 iframe 里；
        播放页靠"activeElement 是 iframe"认出这种情况再把焦点要回来（PlayPage 的 reclaim），
        被这么一改就认不出来，之后快捷键全都收不到。所以这种情况不碰焦点，交给它。
      */
      if (document.activeElement instanceof HTMLIFrameElement) return
      if (opener?.isConnected) opener.focus()
    }
  }, [open, dialogRef, initialRef])
}
