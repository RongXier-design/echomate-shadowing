import { useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { PLAY_RATES } from '@shared/play-options'
import { useModalFocus } from '../hooks/useModalFocus'
import { usePopoverDismiss } from '../hooks/usePopoverDismiss'
import { usePlayerStore } from '../store/player'
import { useUiStore } from '../store/ui'
import { SegGroup } from './SegGroup'
import { Switch } from './Switch'

const RATE_OPTIONS = PLAY_RATES.map((rate) => ({
  value: rate as number,
  label: `${rate}×`,
  testId: `opt-rate-${rate}`,
}))

/** 浮层和入口之间的缝（像素）。和 play.css 里 `.ep-popt` 的 8px 是同一个数 */
const GAP = 8
/** 浮层离左栏下边缘至少留这么多（像素）。play.css 里 `.ep-shadow` 的 min-height 按它算 */
const EDGE = 8

/**
 * 「播放选项」（设计稿 PopPlay）：跟读控制状态行最右边的入口 + 点开的小浮层。
 * 里面三行：单句循环、每句播完停下、速度。
 *
 * 这三项是偶尔才调的。常驻在按钮下面会分散注意力，所以收起来，
 * 跟读控制只留每一句都要按的键。改了就记住（存进跟读配置），下次打开还是这样。
 * 不打开也知道现在是什么玩法：状态行会写「单句循环中」「连续播放中」。
 *
 * 开没开记在界面 store 里：它和字幕栏的「遮盖选项」同一时间只开一个。
 */
export function PlayOptions() {
  const open = useUiStore((s) => s.popover === 'play')
  const togglePopover = useUiStore((s) => s.togglePopover)
  const closePopover = useUiStore((s) => s.closePopover)
  const triggerRef = useRef<HTMLButtonElement>(null)

  return (
    <span className="ep-popt-anchor">
      <button
        ref={triggerRef}
        type="button"
        className="ep-link"
        data-testid="play-options-toggle"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => togglePopover('play')}
      >
        播放选项
      </button>
      {open && <PlayOptionsPopover triggerRef={triggerRef} onClose={closePopover} />}
    </span>
  )
}

/**
 * 浮层本身。两个开关怎么组合不在这里判断——见 shared/play-options.ts。
 *
 * 速度显示的是播放器**此刻真正的**速度：用户在原生齿轮里选了三档之外的值时，
 * 分段选择一项都不选中，而不是假装还停在上次那一档。
 */
function PlayOptionsPopover({
  triggerRef,
  onClose,
}: {
  triggerRef: RefObject<HTMLButtonElement | null>
  onClose: () => void
}) {
  const options = usePlayerStore((s) => s.playOptions)
  const rate = usePlayerStore((s) => s.rate)
  const setPlayOption = usePlayerStore((s) => s.setPlayOption)

  const ref = useRef<HTMLDivElement>(null)
  // 点外面 / 按 Esc / 点视频关掉；Tab 在浮层里转，关掉后焦点回到入口。和「遮盖选项」同一套
  usePopoverDismiss(ref, triggerRef, onClose)
  useModalFocus(true, ref, triggerRef)

  /*
    照设计稿从入口下方弹出，不朝上翻（朝上会盖住视频右下角）。
    三行在默认窗口和最小窗口里都整块放得下；这里量一下只是兜底：
    真装不下时（比如跟读控制下面多了出错说明）在浮层自己里面滚。
    下边界是左栏（它自己带滚动，伸出去会撑出滚动条）。
  */
  const [maxHeight, setMaxHeight] = useState<number | null>(null)
  useLayoutEffect(() => {
    const measure = () => {
      const el = ref.current
      const trigger = triggerRef.current
      if (!el || !trigger) return
      const column = el.closest('.ep-play-main')?.getBoundingClientRect()
      const bottom = Math.min(window.innerHeight, column?.bottom ?? window.innerHeight)
      setMaxHeight(Math.floor(bottom - trigger.getBoundingClientRect().bottom - GAP - EDGE))
    }
    measure()
    window.addEventListener('resize', measure)
    return () => window.removeEventListener('resize', measure)
  }, [triggerRef])

  return (
    <div
      ref={ref}
      className="ep-options ep-popt"
      role="dialog"
      aria-label="播放选项"
      data-testid="play-options"
      style={maxHeight !== null ? { maxHeight: `${maxHeight}px` } : undefined}
    >
      {/* 每项一行，不带说明（设计稿 PopPlay）：入口下面只有两百像素左右，三行正好放下不用滚 */}
      <div className="ep-options-row">
        <label htmlFor="opt-loop" className="ep-options-row-title">
          单句循环
        </label>
        <Switch
          id="opt-loop"
          testId="opt-loop"
          on={options.loop}
          onToggle={() => void setPlayOption({ loop: !options.loop })}
        />
      </div>

      <div className="ep-options-row">
        <label htmlFor="opt-pause" className="ep-options-row-title">
          每句播完停下
        </label>
        <Switch
          id="opt-pause"
          testId="opt-pause"
          on={options.pauseAtEnd}
          onToggle={() => void setPlayOption({ pauseAtEnd: !options.pauseAtEnd })}
        />
      </div>

      <div className="ep-options-row">
        <span className="ep-options-row-title">速度</span>
        <SegGroup
          label="播放速度"
          testId="opt-rate"
          options={RATE_OPTIONS}
          value={rate}
          onPick={(value) => void setPlayOption({ rate: value })}
        />
      </div>
    </div>
  )
}
