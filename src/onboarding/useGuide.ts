import { useEffect, useMemo } from 'react'
import { hasValidRecording } from '@shared/recording'
import { usePlayerStore } from '../store/player'
import { useRecordingStore } from '../store/recording'
import {
  advanceGuide,
  guideCopy,
  guideKeyAllowed,
  guideTarget,
  guideUnlocked,
  type GuideControl,
  type GuideCopy,
  type GuideSnapshot,
  type GuideStep,
} from './guide'
import { useOnboardingStore } from './store'

/** 从两个 store 的真实状态里拼出引导要看的那一小块。按钮和快捷键读的是同一份 */
function snapshotNow(): GuideSnapshot {
  const p = usePlayerStore.getState()
  const entries = useRecordingStore.getState().entries
  return {
    paused: p.pausedForShadow,
    playing: p.status === 'playing',
    rec: p.rec.phase,
    hasRecording: hasValidRecording(entries, p.shadowIndex, p.units),
    micFailed: p.micError !== null,
    reviewing: p.review !== null,
  }
}

/**
 * 播放页的快捷键要不要让路。
 *
 * 介绍那几屏盖在界面上时一个键都不放（视频已经在下面加载好了，空格会让它播起来）；
 * 上手引导里只放这一步亮着的那个按钮的键；「要跳过吗」确认框开着时也不放。
 */
export function onboardingBlocksKey(code: string): boolean {
  const s = useOnboardingStore.getState()
  if (s.stage === 'off') return false
  if (s.stage !== 'guide' || s.confirming) return true
  return !guideKeyAllowed(code, s.step, snapshotNow())
}

/** 跟读控制在引导期间要知道的全部 */
export interface GuideView {
  step: GuideStep
  /** 走不走录音和回听那几步 */
  mic: boolean
  /** 麦克风权限被拒过：控制区要多一行去系统设置的指引（设计稿 GuideNoMic） */
  micDenied: boolean
  copy: GuideCopy
  /** 亮着的那个按钮 */
  target: GuideControl | null
  /** 这个按钮此刻锁没锁 */
  locked(control: GuideControl): boolean
  /** 还在一步一步走（没到完成页）。状态行的文案、提示行的去留看它 */
  running: boolean
}

/**
 * 上手引导接到跟读控制上的那一头。不在引导里时返回 null，跟读控制照常。
 *
 * 它同时是引导的**发动机**：盯着真实的跟读状态，状态变了就算一遍该到哪一步。
 * 放在这里而不是另起一个组件，是因为只有跟读控制挂着的时候（字幕就绪）引导才走得动。
 */
export function useGuide(): GuideView | null {
  const active = useOnboardingStore((s) => s.stage === 'guide')
  const step = useOnboardingStore((s) => s.step)
  const micState = useOnboardingStore((s) => s.mic)
  const micFailure = useOnboardingStore((s) => s.micFailure)
  const setStep = useOnboardingStore((s) => s.setStep)
  const micLost = useOnboardingStore((s) => s.micLost)

  const paused = usePlayerStore((s) => s.pausedForShadow)
  const playing = usePlayerStore((s) => s.status === 'playing')
  const rec = usePlayerStore((s) => s.rec.phase)
  const micFailed = usePlayerStore((s) => s.micError !== null)
  const reviewing = usePlayerStore((s) => s.review !== null)
  const units = usePlayerStore((s) => s.units)
  const shadowIndex = usePlayerStore((s) => s.shadowIndex)
  const entries = useRecordingStore((s) => s.entries)
  const hasRecording = hasValidRecording(entries, shadowIndex, units)

  const mic = micState === 'granted'
  const snapshot = useMemo<GuideSnapshot>(
    () => ({ paused, playing, rec, hasRecording, micFailed, reviewing }),
    [paused, playing, rec, hasRecording, micFailed, reviewing],
  )

  useEffect(() => {
    if (!active) return
    const next = advanceGuide(step, snapshot, mic)
    if (next === step) return

    // 按回车才发现系统那一侧不给麦克风：之后按没有麦克风的那条路走
    if (next === 'speak' && mic) micLost(null)

    /*
      结束录音之后，录音要过一小会儿才存好（编码 + 写盘是异步的）。
      这段时间里"没有录音"不等于"没录上"——等一下再下结论，免得横幅先跳回「开始录音」再跳到「回听」。
    */
    if (step === 'stop' && next === 'record') {
      const timer = setTimeout(() => setStep(next), 600)
      return () => clearTimeout(timer)
    }
    setStep(next)
  }, [active, step, snapshot, mic, setStep, micLost])

  return useMemo(() => {
    if (!active) return null
    const unlocked = guideUnlocked(step, snapshot)
    return {
      step,
      mic,
      micDenied: micState === 'unavailable' && micFailure !== 'device',
      copy: guideCopy(step, mic),
      target: guideTarget(step, snapshot),
      locked: (control) => !unlocked.has(control),
      running: step !== 'finish',
    }
  }, [active, step, snapshot, mic, micState, micFailure])
}
