import { TIP_TEXT, type TipId } from '@shared/tips'
import { useTipsStore } from '../store/tips'

/**
 * 一条只出现一次的提示（设计稿 Tips）：墨色细框，「提示」小标签 + 一句话 +「知道了」。
 *
 * 放在哪儿就在哪儿出现；看过了（或者引导正占着屏幕）就什么都不渲染。
 * 在布局流里，不是浮层——它把下面的内容往下推一行，不盖住任何东西。
 */
export function Tip({ id }: { id: TipId }) {
  const seen = useTipsStore((s) => s.seen[id])
  const hold = useTipsStore((s) => s.hold)
  const markSeen = useTipsStore((s) => s.markSeen)

  if (seen || hold) return null

  return (
    <div className="ex-tip" data-testid={`tip-${id}`} role="note">
      <span className="ex-tip-label">提示</span>
      <span className="ex-tip-text" data-testid={`tip-${id}-text`}>
        {TIP_TEXT[id]}
      </span>
      <button type="button" className="ex-tip-ok" data-testid={`tip-${id}-ok`} onClick={() => void markSeen(id)}>
        知道了
      </button>
    </div>
  )
}
