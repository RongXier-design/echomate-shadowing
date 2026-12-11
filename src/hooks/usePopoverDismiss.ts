import { useEffect, type RefObject } from 'react'

/**
 * 小浮层（「遮盖选项」「播放选项」）怎么关：点外面、按 Esc、点视频。两个浮层同一套。
 *
 * `triggerRef` 是打开它的那个入口按钮：它不算"外面"，否则点它会关一次又开一次。
 * 关掉后焦点回到它上面（Esc 和再点一次入口那两条路由 useModalFocus 管）。
 */
export function usePopoverDismiss(
  popoverRef: RefObject<HTMLElement | null>,
  triggerRef: RefObject<HTMLElement | null>,
  onClose: () => void,
): void {
  useEffect(() => {
    /*
      用 mousedown 而不是 click——点在别的按钮上时先关浮层，
      那个按钮照常响应；用 click 的话顺序反过来，用户会觉得"第一下只是关浮层"。
    */
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node | null
      if (!target) return
      if (popoverRef.current?.contains(target)) return
      if (triggerRef.current?.contains(target)) return
      onClose()
      /*
        点在一块不能聚焦的地方（空白、文字）时，浏览器会把焦点清到 body 上。
        等这一下按完再看：焦点真的没了，就还给入口按钮；点的是别的按钮，焦点归那个按钮。
      */
      setTimeout(() => {
        if (document.activeElement === document.body) triggerRef.current?.focus()
      }, 0)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        /*
          不往 window 传：播放页在那儿听 Esc 关查词卡片。一下 Esc 只关最上面这一层。
          （靠"浮层还在不在 DOM 里"来判断行不通——事件冒到 window 之前 React 已经把它卸了。）
        */
        e.stopPropagation()
        onClose()
      }
    }
    /**
     * 点视频也算"点外面"。视频是一个 iframe，点在它里面的鼠标事件到不了这个文档——
     * 能看到的只有窗口失去焦点（焦点进了 iframe）。切到别的应用时也会收起，无妨。
     */
    window.addEventListener('blur', onClose)
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('blur', onClose)
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [popoverRef, triggerRef, onClose])
}
