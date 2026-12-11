import { useEffect, useRef, type ReactNode } from 'react'

/**
 * 钥匙串说明（设计稿 Keychain.dc.html）。
 *
 * macOS 的钥匙串对话框只说「xxx 想要使用钥匙串里的机密信息」，不说为什么——
 * 用户第一次见到它时完全不知道该不该输密码。所以**系统的框弹出之前，界面上
 * 一定先有这一块**：它用来做什么、为什么要输密码、该点哪个按钮。
 *
 * 只出现在真的会访问钥匙串的两个地方：设置里填 AI 密钥时、第一次要用存着的密钥时。
 * 要不要显示由主进程说了算（`keychainNotice` / `KEYCHAIN_CONSENT`），这里只管长相。
 */

/** 两处说明的文案。和设计稿逐字一致，集中在这儿免得三个调用方各抄一份、漂开 */
export const KEYCHAIN_COPY = {
  save: {
    title: '保存时，macOS 可能会问一次这台 Mac 的登录密码',
    body: '密钥要加密后才存到这台电脑上，加密用的钥匙放在系统的钥匙串里。请点「始终允许」，以后就不再问。',
  },
  use: {
    title: '要用你保存的 AI 密钥，macOS 会先问一次登录密码',
    body: '更新 app 之后，系统要重新确认一次。请点「始终允许」。',
  },
} as const

export interface KeychainNoticeProps {
  kind: keyof typeof KEYCHAIN_COPY
  testId?: string
  /** 「继续」那颗按钮的字和动作。设置页不给：那里的「保存」就是继续 */
  continueLabel?: string
  onContinue?: () => void
  /** 「这次不用」。不给就不显示 */
  onSkip?: () => void
}

export function KeychainNotice({
  kind,
  testId = 'keychain-notice',
  continueLabel,
  onContinue,
  onSkip,
}: KeychainNoticeProps): ReactNode {
  const copy = KEYCHAIN_COPY[kind]
  const hasActions = Boolean(onContinue || onSkip)

  /**
   * 带按钮的那一种（第一次要用存着的密钥时）是点了「AI 讲解」/ 加载视频之后才冒出来的，
   * 而且长在一个会滚动的栏里（查词卡片的最底下）。不把它带进可视区，用户看到的就是
   * "点了没反应"——说明和「继续」都在下面看不见的地方。
   * `nearest`：本来就看得全时一动不动。
   *
   * 等一帧再滚：搜索框上方那张查词卡片在同一轮里也会把自己对进可视区（LookupCard），
   * 而卡片比那一栏还高时它对的是卡片的顶——后滚的那个说了算，所以让这一块排在后面。
   *
   * ⚠️ 在字幕里那张浮着的查词卡片里时**只滚卡片自己**：`scrollIntoView` 会连字幕栏一起滚，
   * 那正是浮层要避免的"字幕在手底下移动"。卡片本来就摆在可视区里、限高内滚，滚它就够了。
   */
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!hasActions) return
    const raf = requestAnimationFrame(() => {
      const el = ref.current
      if (!el) return
      const card = el.closest<HTMLElement>('.ep-lookup[data-floating]')
      if (!card) {
        el.scrollIntoView({ block: 'nearest' })
        return
      }
      const box = card.getBoundingClientRect()
      const r = el.getBoundingClientRect()
      // 卡片顶上那一行标题是 sticky 的，会盖住滚上去的东西：可用的顶边在它下面
      const head = card.querySelector<HTMLElement>('.ep-lookup-head')?.offsetHeight ?? 0
      const overflow = r.bottom - box.bottom
      // 露出底边，但不把它自己的顶滚到标题行下面去（说明比卡片还高时先看开头）
      if (overflow > 0) card.scrollTop += Math.min(overflow, r.top - box.top - head)
    })
    return () => cancelAnimationFrame(raf)
  }, [hasActions])

  return (
    // status 而不是 alert：这是事先的说明，不是出了什么事
    <div className="keychain-notice" data-testid={testId} data-kind={kind} role="status" ref={ref}>
      <strong data-testid="keychain-notice-title">{copy.title}</strong>
      <span className="keychain-notice-body">{copy.body}</span>
      {hasActions && (
        <div className="keychain-notice-actions">
          {onContinue && (
            <button
              type="button"
              className="keychain-continue"
              data-testid="keychain-continue"
              onClick={onContinue}
            >
              {continueLabel}
            </button>
          )}
          {onSkip && (
            <button type="button" className="keychain-skip" data-testid="keychain-skip" onClick={onSkip}>
              这次不用
            </button>
          )}
        </div>
      )}
    </div>
  )
}
