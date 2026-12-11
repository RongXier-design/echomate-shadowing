import { MASK_MODES, MASK_MODE_LABEL, MASK_RATIOS, MASK_RATIO_LABEL } from '@shared/mask-config'
import { useMaskStore } from '../store/mask'

/**
 * 字幕遮盖的两组分段选择（设计稿 PopMask）：「字幕遮盖」选怎么遮，「遮多少」选比例。
 *
 * 三种方式的区别只在**揭不揭开**，比例管的是**遮多少**——
 * 所以「始终遮盖」不叫「全部遮盖」：后者容易被读成"和「全部」是一回事"。
 *
 * 每组下面一行灰字把最不好猜的那件事说出来：「边听边揭」是什么意思、
 * 「一半」遮的是哪一半。后一条是 v2.2 的重点——被遮的是不常见的词，
 * 而且同一个视频里固定不变（规则在 shared/mask.ts）。
 *
 * 「不遮盖」时比例**照样能选**（设计稿里两组互不置灰）：先挑好遮多少，
 * 再按 M 打开遮盖，是很自然的顺序。
 */
export function MaskControls() {
  const mode = useMaskStore((s) => s.mode)
  const ratio = useMaskStore((s) => s.ratio)
  const setMode = useMaskStore((s) => s.setMode)
  const setRatio = useMaskStore((s) => s.setRatio)

  return (
    <div className="mask-bar" data-testid="mask-bar" data-mode={mode} data-ratio={ratio}>
      <div className="mask-group">
        <span className="mask-label" id="mask-mode-label">
          字幕遮盖
        </span>
        <div className="seg" role="group" aria-labelledby="mask-mode-label">
          {MASK_MODES.map((m) => (
            <button
              key={m}
              type="button"
              className={`seg-btn ${mode === m ? 'on' : ''}`}
              data-testid={`mask-mode-${m}`}
              data-on={mode === m}
              aria-pressed={mode === m}
              onClick={() => void setMode(m)}
            >
              {MASK_MODE_LABEL[m]}
            </button>
          ))}
        </div>
        <span className="mask-hint" data-testid="mask-mode-hint">
          边听边揭：这一句读完才露出文字。
        </span>
      </div>

      <div className="mask-group">
        <span className="mask-label" id="mask-ratio-label">
          遮多少
        </span>
        <div className="seg" role="group" aria-labelledby="mask-ratio-label">
          {MASK_RATIOS.map((r) => (
            <button
              key={r}
              type="button"
              className={`seg-btn ${ratio === r ? 'on' : ''}`}
              data-testid={`mask-ratio-${r}`}
              data-on={ratio === r}
              aria-pressed={ratio === r}
              onClick={() => void setRatio(r)}
            >
              {MASK_RATIO_LABEL[r]}
            </button>
          ))}
        </div>
        <span className="mask-hint" data-testid="mask-ratio-hint">
          优先遮不常见的词。同一个视频里被遮的词是固定的。
        </span>
      </div>
    </div>
  )
}
