import type { ReactNode } from 'react'

/**
 * 出错和提醒的统一长相（设计稿 Errors）。每一条都说三件事：
 * 发生了什么（圆点 + 粗体一句）、影响什么（一句正文）、下一步点哪里（按钮）。
 *
 * 颜色只表示严重程度：
 *   · `bad`  红——做不下去（字幕没加载出来）；
 *   · `warn` 黄——提醒（只有自动字幕、录音空间满了）；
 *   · `mute` 灰——不影响主要功能（没有麦克风权限，跟读照常）。
 */
export type NoteTone = 'bad' | 'warn' | 'mute'

export function StatusNote({
  tone,
  title,
  children,
  actions,
  testId,
  code,
  role = 'alert',
}: {
  tone: NoteTone
  title: string
  /** 正文：影响什么 */
  children?: ReactNode
  /** 下一步：一到两个次要按钮（`.ep-btn.ex-note-btn`） */
  actions?: ReactNode
  testId: string
  /** 错误码。界面上不显示，挂在 `data-code` 上给测试和排查用 */
  code?: string
  role?: 'alert' | 'status' | 'note'
}) {
  return (
    <div className="ex-note" data-tone={tone} data-testid={testId} data-code={code} role={role}>
      <span className="ex-note-title" data-testid={`${testId}-title`}>
        <span className="ex-note-dot" aria-hidden="true" />
        {title}
      </span>
      {children && <span className="ex-note-body">{children}</span>}
      {actions && <div className="ex-note-actions">{actions}</div>}
    </div>
  )
}
