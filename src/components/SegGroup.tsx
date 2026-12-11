/**
 * 分段选择（v2.2，组件规范「分段选择」）：只用于多选一，选中项墨色实底。
 *
 * 设置页和「今日已练」浮层里的多选一都走它，长相只有一个出处。
 * 每一项仍是真 `<button>`，`aria-pressed` 说选没选中；`data-on` / `data-selected`
 * 两个属性都挂，是因为原来几组按钮各用各的名字，用例分别在读。
 */
export function SegGroup<T extends string | number>({
  label,
  testId,
  options,
  value,
  disabled,
  onPick,
}: {
  /** 读屏念的组名，和那一行的标题一致 */
  label: string
  testId?: string
  options: Array<{ value: T; label: string; testId: string }>
  /** 可以不是任何一项的值（比如原生控件选了 1.5×）：那时一项都不选中 */
  value: T
  disabled?: boolean
  onPick: (value: T) => void
}) {
  return (
    <div className="seg" role="group" aria-label={label} data-testid={testId}>
      {options.map((o) => {
        const on = o.value === value
        return (
          <button
            key={String(o.value)}
            type="button"
            className={`seg-btn ${on ? 'on' : ''}`}
            data-testid={o.testId}
            data-on={on}
            data-selected={on}
            aria-pressed={on}
            disabled={disabled}
            onClick={() => onPick(o.value)}
          >
            {o.label}
          </button>
        )
      })}
    </div>
  )
}
