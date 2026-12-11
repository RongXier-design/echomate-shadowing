import type { ReactNode } from 'react'

/**
 * 设置页的一行（v2.2）：左边标题 + 一行说明，右边控件。
 *
 * 全页每一项都长这样，所以抽出来——各组自己拼的话，迟早有一行的说明字号、
 * 行距和别的不一样。控件放不下时整行换行（`flex-wrap`），更大的东西
 * （输入框、确认框）用 `.setting-wide` 占满一整行。
 *
 * `attrs` 是给用例读状态用的 `data-*`（比如录音那一行的占用、上限），原样挂在这一行上。
 */
export function SettingRow({
  testId,
  title,
  titleId,
  htmlFor,
  desc,
  attrs,
  children,
}: {
  testId: string
  title: string
  /** 给开关、分段选择用 aria-labelledby 指回标题 */
  titleId?: string
  /** 右边是原生表单控件时，标题就是它的 `<label>` */
  htmlFor?: string
  desc: ReactNode
  attrs?: Record<`data-${string}`, string | number | boolean>
  children: ReactNode
}) {
  return (
    <div className="setting-row" data-testid={testId} {...attrs}>
      <div className="setting-text">
        {htmlFor ? (
          <label className="setting-title" htmlFor={htmlFor} id={titleId}>
            {title}
          </label>
        ) : (
          <span className="setting-title" id={titleId}>
            {title}
          </span>
        )}
        <span className="setting-desc">{desc}</span>
      </div>
      {children}
    </div>
  )
}
