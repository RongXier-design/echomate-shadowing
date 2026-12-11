import { useEffect, useRef, useState } from 'react'
import {
  DEFAULT_SHADOW_CONFIG,
  isDefaultShadowConfig,
  sanitizeShadowConfig,
  SHADOW_LIMITS,
} from '@shared/shadow-config'
import type { ShadowConfig } from '@shared/types'
import { useCaptionsStore } from '../../store/captions'
import { SettingRow } from './SettingRow'

/** 0.5 秒 / 1.25 秒：去掉多余的 0，步长是 50ms 所以最多两位小数 */
const formatPause = (ms: number) => `${Number((ms / 1000).toFixed(2))} 秒`

/**
 * 长句从哪里切开（TDD §7.2 的断句停顿 pauseMs）。
 *
 * 三条硬约束：
 *
 * 1. **不在挂载时写库**。只读、不写。设置页一打开就往 settings 表写的话，
 *    "用户从没碰过这个旋钮"和"用户手动选了默认值"就再也分不出来了。
 *
 * 2. **回显用清洗后的值**，钳制逻辑来自 shared/shadow-config.ts，和主进程同一份。
 *    界面自己钳一套、主进程再钳一套的话，两边迟早对不上——
 *    表现是界面显示 2 秒、断句实际按 1.5 秒跑，谁都发现不了。
 *
 * 3. **改完要能当场看到**。断句发生在抓字幕那一刻，改参数不会让正在看的视频
 *    当场重排——所以旁边有「重新断句」：把当前视频按新参数重切一遍
 *    （命中缓存，不重新联网抓字幕、也不再花一次钱补标点）。没加载视频时它是禁用的，
 *    下次「加载」会自动按新参数切。
 */
export function SegmentSettings() {
  // 当前正在看的视频。改完参数可以就地重切给用户看，不用让他自己回去点「加载」
  const url = useCaptionsStore((s) => s.url)
  const refetch = useCaptionsStore((s) => s.fetch)
  const [config, setConfig] = useState<ShadowConfig>(DEFAULT_SHADOW_CONFIG)
  // 拖滑块时 onChange 会连着触发很多次。用 ref 记住最新值，
  // 避免闭包里读到上一帧的 config。
  const latest = useRef(config)

  const apply = (next: ShadowConfig) => {
    latest.current = next
    setConfig(next)
  }

  useEffect(() => {
    void window.api.getShadowConfig().then(apply)
  }, [])

  const commit = (patch: Partial<ShadowConfig>) => {
    const next = sanitizeShadowConfig({ ...latest.current, ...patch })
    apply(next)
    void window.api.setShadowConfig(next)
  }

  return (
    <SettingRow
      testId="shadow-settings"
      title="长句从哪里切开"
      htmlFor="shadow-pause"
      desc="句子主要按标点切。这一项只决定特别长的句子在多长的停顿处再切一刀。"
      attrs={{ 'data-pause-ms': config.pauseMs }}
    >
      <span className="setting-slider">
        <input
          id="shadow-pause"
          type="range"
          data-testid="shadow-pauseMs"
          min={SHADOW_LIMITS.pauseMs.min}
          max={SHADOW_LIMITS.pauseMs.max}
          step={SHADOW_LIMITS.pauseMs.step}
          value={config.pauseMs}
          onChange={(e) => commit({ pauseMs: Number(e.target.value) })}
        />
        <output htmlFor="shadow-pause" data-testid="shadow-pauseMs-value">
          {formatPause(config.pauseMs)}
        </output>
      </span>
      <button
        type="button"
        className="badge"
        data-testid="shadow-apply"
        disabled={url === ''}
        title={url === '' ? '还没有加载视频。下次加载时会自动按新参数断句' : '按新参数把当前视频重新断句（不重新联网）'}
        onClick={() => void refetch(url)}
      >
        重新断句
      </button>
      {/* 设计稿里没有画。只在改过之后才出现：默认值是多少用户记不住，得有一条回去的路 */}
      {!isDefaultShadowConfig(config) && (
        <button
          type="button"
          className="text-btn"
          data-testid="shadow-reset"
          onClick={() => commit(DEFAULT_SHADOW_CONFIG)}
        >
          恢复默认
        </button>
      )}
    </SettingRow>
  )
}
