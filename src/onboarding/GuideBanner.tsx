import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react'
import { useOnboardingStore } from './store'
import type { GuideView } from './useGuide'

/** 停着不动多久再提醒一次，以及提醒的标记留多久（两下扩散播完） */
export const NUDGE_AFTER_MS = 6000
const NUDGE_CLEAR_MS = 2000

/**
 * 上手引导的横幅（设计稿 Guide1～5）：墨色实底的一条，紧贴在跟读按钮下面，
 * 顶上一个小三角指着这一步要按的那个按钮。
 *
 * 它是界面上**唯一没被锁住的"别的东西"**：「跳过引导」永远点得到。
 */
export function GuideBanner({ guide }: { guide: GuideView }) {
  const skip = useOnboardingStore((s) => s.skip)
  const finishToHome = useOnboardingStore((s) => s.finishToHome)
  const finishStay = useOnboardingStore((s) => s.finishStay)
  const replaying = useOnboardingStore((s) => s.replaying)

  const ref = useRef<HTMLDivElement>(null)
  /** 小三角的横向位置（相对横幅左边，像素）。null = 这一刻没有要指的按钮 */
  const [arrowX, setArrowX] = useState<number | null>(null)

  /*
    小三角对准亮着的那个按钮的正中。设计稿里是写死的百分比（58% / 34% / 30%），
    那只在 1440 宽、按钮不折行时成立——这里量真实位置，窗口变窄、按钮折行也指得准。
    每次渲染后都量一次：按钮的字会变（开始录音 → 结束录音），位置跟着变。
  */
  useLayoutEffect(() => {
    const measure = () => {
      const banner = ref.current
      const target = banner?.parentElement?.querySelector<HTMLElement>('.ob-target')
      if (!banner || !target) {
        setArrowX(null)
        return
      }
      const b = banner.getBoundingClientRect()
      const t = target.getBoundingClientRect()
      const x = Math.round(t.left + t.width / 2 - b.left)
      setArrowX((prev) => (prev === x ? prev : x))
    }
    measure()
    window.addEventListener('resize', measure)
    return () => window.removeEventListener('resize', measure)
  })

  /*
    拖窗口缩放期间小三角直接跟手，不滑（滑的话它总落在按钮后面半拍）：
    缩放时给横幅挂 data-resizing 关掉过渡，停下一会儿再摘掉。
    直接改属性而不进 state：缩放一秒触发几十次，不值得为此重渲染。
  */
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null
    const onResize = () => {
      ref.current?.setAttribute('data-resizing', '')
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => ref.current?.removeAttribute('data-resizing'), 150)
    }
    window.addEventListener('resize', onResize)
    return () => {
      if (timer) clearTimeout(timer)
      window.removeEventListener('resize', onResize)
    }
  }, [])

  /*
    换步时文字要不要"换一下"（guide-copy-swap）。小三角要滑的那几步不换——那时它是唯一在动的东西；
    小三角不动的换步（同一个按钮连着两步、没有要指的按钮）才让文字从 0.35 淡出来，
    不然会以为横幅还是上一步的说明。在渲染时就定下来（不是 effect）：属性要和新文字同一帧出现。
  */
  const [copy, setCopy] = useState({ step: guide.step, target: guide.target, swap: false })
  if (copy.step !== guide.step) {
    setCopy({
      step: guide.step,
      target: guide.target,
      swap: guide.target === null || guide.target === copy.target,
    })
  }

  /*
    停着不动 6 秒：被指的那个按钮外圈再扩散一次（设计稿 OnbMotion）。每一步只提醒这一次，之后不再催。
    直接改属性，不进 state：这只是一次性的样式，不值得重渲染。
  */
  useEffect(() => {
    if (guide.step === 'finish' || guide.target === null) return
    let off: ReturnType<typeof setTimeout> | null = null
    const on = setTimeout(() => {
      const target = ref.current?.parentElement?.querySelector<HTMLElement>('.ob-target')
      if (!target) return
      target.setAttribute('data-nudge', '')
      off = setTimeout(() => target.removeAttribute('data-nudge'), NUDGE_CLEAR_MS)
    }, NUDGE_AFTER_MS)
    return () => {
      clearTimeout(on)
      if (off) clearTimeout(off)
      ref.current?.parentElement?.querySelector('[data-nudge]')?.removeAttribute('data-nudge')
    }
  }, [guide.step, guide.target])

  if (guide.step === 'finish') {
    // 「就是这样：听一句，读一句，回放对比。」冒号后面的三段依次亮起来，把刚才做的事复述一遍
    const parts = guide.copy.title.split(/(?<=[：，])/)
    return (
      <div className="ob-banner ob-banner-done" role="status" data-testid="guide-banner" data-step="finish">
        <span className="ob-banner-label">{guide.copy.label}</span>
        {/* 完成这一步横幅整块浮上来，标题分段依次亮。之前锁住的按钮是立刻全部可用的，不做延迟 */}
        <strong className="ob-banner-done-title" data-testid="guide-done-title">
          {parts.map((p, i) =>
            i === 0 || parts.length < 3 ? (
              p
            ) : (
              <span className="ob-lit" key={i} style={{ '--i': i } as CSSProperties}>
                {p}
              </span>
            ),
          )}
        </strong>
        <span className="ob-banner-body">{guide.copy.body}</span>
        <div className="ob-banner-actions">
          {replaying ? (
            // 从菜单重看的：人是从别处过来的，只有一条路，回到刚才在练的地方
            <button type="button" className="ob-banner-btn solid" data-testid="guide-finish-back" onClick={finishStay}>
              回到刚才的地方
            </button>
          ) : (
            <>
              <button type="button" className="ob-banner-btn solid" data-testid="guide-finish-home" onClick={finishToHome}>
                换成我自己的视频
              </button>
              <button type="button" className="ob-banner-btn" data-testid="guide-finish-stay" onClick={finishStay}>
                接着练这个
              </button>
            </>
          )}
        </div>
      </div>
    )
  }

  return (
    <div
      ref={ref}
      className="ob-banner"
      role="status"
      data-testid="guide-banner"
      // 给测试的客观出口：引导认为自己在哪一步、走的是哪条路
      data-step={guide.step === 'reviewing' ? 'review' : guide.step}
      data-mic={guide.mic}
    >
      {arrowX !== null && <span className="ob-banner-arrow" aria-hidden="true" style={{ left: `${arrowX}px` }} />}
      <span className="ob-banner-label" data-testid="guide-label">
        {guide.copy.label}
      </span>
      {/* 要换字的那一步换 key，节点重挂载、动画播一次（横幅是 role=status，读屏也正好重念） */}
      <span
        className="ob-banner-text"
        key={copy.swap ? `swap-${guide.step}` : 'text'}
        data-swap={copy.swap || undefined}
      >
        <strong data-testid="guide-title">{guide.copy.title}</strong>
        <span className="ob-banner-body">{guide.copy.body}</span>
      </span>
      <button type="button" className="ob-banner-link" data-testid="guide-skip" onClick={skip}>
        跳过引导
      </button>
    </div>
  )
}

/**
 * 进了上手那一步、示例视频的字幕却还没好：先占住横幅的位置，告诉用户在等什么。
 * 字幕一到，跟读控制出现，这一条就换成真正的第一步。
 */
export function GuideLoading() {
  const active = useOnboardingStore((s) => s.stage === 'guide')
  const skip = useOnboardingStore((s) => s.skip)
  if (!active) return null

  return (
    <div className="ob-banner ob-banner-loading" role="status" data-testid="guide-banner" data-step="loading">
      <span className="ob-banner-label">上手试一次</span>
      <span className="ob-banner-text">
        <strong>正在准备示例视频的字幕，马上就好。</strong>
        <span className="ob-banner-body">准备好之后，从听第一句开始。</span>
      </span>
      <button type="button" className="ob-banner-link" data-testid="guide-skip" onClick={skip}>
        跳过引导
      </button>
    </div>
  )
}
