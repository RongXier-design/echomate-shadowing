import { useAnnounceStore } from '../store/announce'

/**
 * 视觉上藏起来的 aria-live 区域（见 store/announce）。挂在 App 最外层，全应用只有这一个。
 *
 * polite：等读屏念完手头的再说，不打断。里面的节点按 seq 换掉，同一句话也会被再念一遍。
 */
export function LiveAnnouncer() {
  const text = useAnnounceStore((s) => s.text)
  const seq = useAnnounceStore((s) => s.seq)
  return (
    <div className="sr-live" aria-live="polite" data-testid="sr-announce">
      {text && <span key={seq}>{text}</span>}
    </div>
  )
}
