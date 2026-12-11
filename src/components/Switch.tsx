import { useEffect, useState } from 'react'
import { createKeyEcho, KEY_ECHO_MS } from '../hooks/motion'

/**
 * 滑动开关（v2.2，组件规范「开关」）：只用于开 / 关两态，全应用同一种长相。
 *
 * 是一个真 `<button role="switch">`：键盘能 Tab 到、空格 / 回车能拨，读屏念成"开关"。
 * 旁边那行"开着会发生什么"的说明由调用方写（设置页每一行本来就有标题和说明），
 * 所以这里不带文字，用 `labelledBy` 指回那一行的标题。
 * 旁边是一个可点的 `<label htmlFor>` 时（「播放选项」浮层）给 `id`，名字就由那个 label 来。
 *
 * 只有一种尺寸：36×20 的方角框 + 12px 的方块，圆角和按钮一样是 3px，不做胶囊形。
 *
 * 拨动的那一下挂 `data-sliding`，和方块滑动一样长（--mo-fast）。底色和边框的补间只挂在它上面：
 * 写在开关本身上的话，鼠标移开时底色也会从悬停的灰慢慢褪回去，而悬停的进出都该是硬切。
 */
export function Switch({
  testId,
  id,
  on,
  disabled,
  labelledBy,
  onToggle,
}: {
  testId: string
  id?: string
  on: boolean
  disabled?: boolean
  labelledBy?: string
  onToggle: () => void
}) {
  // 每个开关一份：属性挂在按钮自己身上，卸载时把没跑完的定时器清掉
  const [sliding] = useState(() => createKeyEcho(KEY_ECHO_MS, 'data-sliding'))
  useEffect(() => sliding.clear, [sliding])
  return (
    <button
      type="button"
      id={id}
      className="slide-switch"
      data-testid={testId}
      data-on={on}
      role="switch"
      aria-checked={on}
      aria-labelledby={labelledBy}
      disabled={disabled}
      onClick={(e) => {
        // 先挂属性再换 data-on：补间用的是换完那一刻的样式
        sliding.echo(e.currentTarget)
        onToggle()
      }}
    >
      <span className="slide-switch-knob" aria-hidden="true" />
    </button>
  )
}
