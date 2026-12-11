import { useEffect, useState } from 'react'
import { PACE_LABEL } from '@shared/review'
import type { ReviewPace } from '@shared/types'
import { useVocabStore } from '../../store/vocab'
import { SegGroup } from '../SegGroup'
import { SettingRow } from './SettingRow'

/** 「按记忆曲线」是默认也是推荐值，排第一 */
const PACES: ReviewPace[] = ['auto', 'intensive', 'relaxed']

/**
 * 复习节奏。
 *
 * 「按记忆曲线」就是 SM-2 原样的间隔——它本来就是照着遗忘曲线算的。
 * 另外两档不改曲线本身，只是把下次到期整体拉近或推远
 * （见 shared/review.ts 的 PACE_FACTOR）。
 *
 * 「每天最多复习」设计稿里没有画，功能保留：积压了两百条时一次全推出来，
 * 多半的结果是直接关掉页面，这个上限是它唯一的出口。
 */
export function ReviewSettings() {
  const config = useVocabStore((s) => s.config)
  const setConfig = useVocabStore((s) => s.setConfig)
  const load = useVocabStore((s) => s.load)
  const [busy, setBusy] = useState(false)

  // 设置页可能先于任何一个复习页被打开，这时 store 里还是默认值
  useEffect(() => {
    void load()
  }, [load])

  const update = async (patch: Partial<typeof config>) => {
    setBusy(true)
    try {
      await setConfig({ ...config, ...patch })
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <SettingRow
        testId="review-settings"
        title="复习节奏"
        desc="决定生词多久再出现一次。"
        attrs={{ 'data-pace': config.pace }}
      >
        <SegGroup
          label="复习节奏"
          testId="pace-options"
          value={config.pace}
          disabled={busy}
          onPick={(pace) => void update({ pace })}
          options={PACES.map((p) => ({ value: p, label: PACE_LABEL[p], testId: `pace-${p}` }))}
        />
      </SettingRow>

      <SettingRow
        testId="daily-limit-settings"
        title="每天最多复习"
        htmlFor="daily-limit"
        desc="到期的词一天最多推出这么多条，0 表示不限。"
      >
        <span className="setting-number">
          <input
            id="daily-limit"
            type="number"
            min={0}
            max={500}
            data-testid="daily-limit-input"
            value={config.dailyLimit}
            disabled={busy}
            onChange={(e) => void update({ dailyLimit: Number(e.target.value) || 0 })}
          />
          条
        </span>
      </SettingRow>
    </>
  )
}
