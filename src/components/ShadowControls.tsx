import { useEffect, useRef, useState, type ReactNode } from 'react'
import { autoShadowFailureCopy, micFailureCopy } from '@shared/mic'
import { formatBytes, isRecordFull, RECORD_MAX_BYTES_LABEL } from '@shared/record-config'
import { hasValidRecording } from '@shared/recording'
import {
  formatVadKnob,
  stepVadKnob,
  VAD_LABEL,
  vadKnobAtLimit,
  type VadKnob,
} from '@shared/vad-config'
import { formatTime } from '@shared/youtube'
import { GuideBanner } from '../onboarding/GuideBanner'
import type { GuideControl } from '../onboarding/guide'
import { useGuide } from '../onboarding/useGuide'
import { ONE_SHOT_MS, useFlash } from '../hooks/motion'
import { useLookupStore } from '../store/lookup'
import { micLevel, usePlayerStore } from '../store/player'
import { useRecordingStore } from '../store/recording'
import { useUiStore } from '../store/ui'
import { Icon } from './Icon'
import { PlayOptions } from './PlayOptions'
import { StatusNote } from './StatusNote'
import { Switch } from './Switch'
import { Tip } from './Tip'

/** 按钮里标快捷键的小方框（设计稿 Components：键位直接写在对应按钮上） */
function Kbd({ children }: { children: ReactNode }) {
  return (
    <span className="ep-kbd" aria-hidden="true">
      {children}
    </span>
  )
}

/** 「已录下 3.2 秒」里的那个数 */
const seconds = (ms: number): string => (ms / 1000).toFixed(1)

/** 音量条有几根（设计稿 Shadow：六根） */
const METER_BARS = 6

/**
 * 「正在录 0:03」+ 随音量跳动的音量条（设计稿 Shadow 的"正在录"状态）。
 *
 * 音量条存在的理由是让用户**确认麦克风真的收到了声音**（评估报告 D1）：
 * 光有一个红点，录没录上还是只能猜。六根条是最近六次读到的音量，新的从右边进来。
 *
 * 音量和计时都由这个组件自己定时去读，不进 store——它们一秒变十几次，
 * 进了 store 整个跟读控制都得跟着重渲染。
 */
function RecordingLive({ startedAt }: { startedAt: number }) {
  const [levels, setLevels] = useState<number[]>(() => Array(METER_BARS).fill(0))
  const [elapsedMs, setElapsedMs] = useState(0)

  useEffect(() => {
    const tick = () => {
      setLevels((prev) => [...prev.slice(1), micLevel()])
      setElapsedMs(Date.now() - startedAt)
    }
    tick()
    const timer = setInterval(tick, 90)
    return () => clearInterval(timer)
  }, [startedAt])

  return (
    <span className="ep-rec-live" data-testid="record-live" role="status">
      <span className="ep-rec-dot" aria-hidden="true" />
      正在录 <span data-testid="record-elapsed">{formatTime(elapsedMs)}</span>
      <span
        className="ep-rec-meter"
        data-testid="record-meter"
        // 这一刻的音量（0～100）。条的高度是给人看的，这个数是给测试确认"真的在收音"的
        data-level={Math.round(levels[METER_BARS - 1] * 100)}
        aria-hidden="true"
      >
        {levels.map((v, i) => (
          <span key={i} style={{ height: `${Math.round(4 + v * 12)}px` }} />
        ))}
      </span>
    </span>
  )
}

const KNOBS: VadKnob[] = ['silenceMs', 'speechTimeoutMs', 'sensitivity']

/**
 * 自动跟读那一行（v2.3）：一个开关 + 三个「− 数值 +」微调，长得和上面那排按钮一样
 * （白底、墨色细边、3px 圆角），只是矮一档。
 *
 * 关着的时候三个微调**照样显示、变灰按不动**：一开一关时整块不长不缩，
 * 下面的回听行和视频都不会跳（2026-12-11 Xixi 定）。
 *
 * 开关拨下去立刻生效：开 = 下一次停在句末时开麦听；关 = 当场关麦、这一句交还给手动。
 */
function AutoShadowRow() {
  const vad = usePlayerStore((s) => s.vad)
  const setVadConfig = usePlayerStore((s) => s.setVadConfig)
  const vadStatus = usePlayerStore((s) => s.vadStatus)
  const on = vad.enabled

  return (
    <div
      className="ep-shadow-auto"
      data-testid="auto-shadow-row"
      data-on={on}
      // 引擎此刻怎么样（off / starting / ready / unavailable）。界面上不显示，测试和排查看它
      data-vad-status={vadStatus}
    >
      <div className="ep-auto-box ep-auto-toggle">
        <span id="auto-shadow-label" className="ep-auto-title">
          自动跟读
        </span>
        <Switch
          testId="auto-shadow-switch"
          on={on}
          labelledBy="auto-shadow-label"
          onToggle={() => void setVadConfig({ enabled: !on })}
        />
      </div>
      {KNOBS.map((knob) => {
        const value = vad[knob]
        const label = VAD_LABEL[knob]
        const step = (dir: 1 | -1) => void setVadConfig({ [knob]: stepVadKnob(value, knob, dir) })
        return (
          <div
            key={knob}
            className="ep-auto-box ep-auto-knob"
            data-testid={`auto-knob-${knob}`}
            data-value={value}
            aria-disabled={!on || undefined}
            role="group"
            aria-label={label}
          >
            <span className="ep-auto-label">{label}</span>
            <button
              type="button"
              className="ep-auto-step"
              data-testid={`auto-knob-${knob}-down`}
              aria-label={`${label}：减少`}
              disabled={!on || vadKnobAtLimit(value, knob, -1)}
              onClick={() => step(-1)}
            >
              −
            </button>
            <output className="ep-auto-value" aria-live="polite">
              {formatVadKnob(knob, value)}
            </output>
            <button
              type="button"
              className="ep-auto-step"
              data-testid={`auto-knob-${knob}-up`}
              aria-label={`${label}：增加`}
              disabled={!on || vadKnobAtLimit(value, knob, 1)}
              onClick={() => step(1)}
            >
              +
            </button>
          </div>
        )
      })}
    </div>
  )
}

/**
 * 跟读控制现在处于哪个阶段（设计稿 Shadow 的四个状态 + 读到末尾）。
 *
 * 界面上的状态行、按钮主次、提示全都从它推出来——**只有这一个出处**，
 * 所以不会出现"状态行说轮到你了、按钮却还是播放中的样子"。
 */
export type ShadowPhase =
  /** 视频没在播、也不是停在句末（刚加载完还没开始，或者在视频画面里点了暂停） */
  | 'waiting'
  /** 正在播原声 */
  | 'playing'
  /** 停在句末、这一句还没有录音 */
  | 'turn'
  /** 停在句末、麦克风开着正在录 */
  | 'recording'
  /** 停在句末、这一句已经有录音 */
  | 'done'
  /** 最后一句也「继续」过了 */
  | 'ended'

export function shadowPhaseOf(s: {
  shadowIndex: number
  pausedForShadow: boolean
  playing: boolean
  recording: boolean
  hasRecording: boolean
}): ShadowPhase {
  if (s.shadowIndex < 0) return 'ended'
  if (s.pausedForShadow) return s.recording ? 'recording' : s.hasRecording ? 'done' : 'turn'
  return s.playing ? 'playing' : 'waiting'
}

/**
 * 跟读控制（v2.2，设计稿 Shadow）。紧贴在视频正下方、上面一条 2px 墨色线。
 *
 * 跟读时眼睛在视频和字幕之间来回，要按的键以前在右上角（评估报告 C2）。
 * 现在"听"和"接下来按什么"在同一处，而且每个按钮上都标着自己的快捷键。
 *
 * 从上到下（v2.3 定的顺序，整页在 13 寸屏上一屏放下）：
 *   1. 第几句、现在轮到谁；右边是录音状态、进度和「播放选项」的入口
 *   2. 上一句 / 重复本句 / 开始录音 / 继续 / 下一句
 *   3. 一行随阶段变的提示
 *   4. 自动跟读：开关 + 三个微调
 *   （出错 / 空间满了的说明插在这里）
 *   5. 回听（只在停在这一句、而且这一句有录音时出现），放在最下面、按钮小一号
 *
 * ⚠️ 这里**没有**播放键和进度条：播放和进度用视频上的 YouTube 原生控件，
 * 用户在那边拖进度、点播放 / 暂停，跟读都接得上（见 store/player.ts）。
 */
export function ShadowControls() {
  const units = usePlayerStore((s) => s.units)
  const shadowIndex = usePlayerStore((s) => s.shadowIndex)
  const pausedForShadow = usePlayerStore((s) => s.pausedForShadow)
  const stickyUnit = usePlayerStore((s) => s.stickyUnit)
  const playing = usePlayerStore((s) => s.status === 'playing')
  const currentMs = usePlayerStore((s) => s.currentMs)
  const shadowContinue = usePlayerStore((s) => s.shadowContinue)
  const shadowRepeat = usePlayerStore((s) => s.shadowRepeat)
  const shadowPrev = usePlayerStore((s) => s.shadowPrev)
  const shadowNext = usePlayerStore((s) => s.shadowNext)
  // 播放选项的两个开关：状态行和提示要照它们说（会不会停、Space 接的是哪一句）
  const loop = usePlayerStore((s) => s.playOptions.loop)
  const pauseAtEnd = usePlayerStore((s) => s.playOptions.pauseAtEnd)

  // 字幕小喇叭点出来的那种回听不归这里管（它不绑在当前句上，见 store 的 review.fromTranscript）
  const review = usePlayerStore((s) => (s.review?.fromTranscript ? null : s.review))
  const notice = usePlayerStore((s) => s.notice)
  const recordListen = usePlayerStore((s) => s.recordListen)
  const recordCompare = usePlayerStore((s) => s.recordCompare)
  const recordStopReview = usePlayerStore((s) => s.recordStopReview)
  const attachReviewAudio = usePlayerStore((s) => s.attachReviewAudio)

  const rec = usePlayerStore((s) => s.rec)
  const micError = usePlayerStore((s) => s.micError)
  const autoError = usePlayerStore((s) => s.autoError)
  /**
   * 自动跟读此刻在不在替用户听：停在句末、开着麦等开口（还没超时、用户也没自己动手）。
   * 提示那一行据此换说法——"不录也可以，读完按 Space 继续"在这时候不对了。
   */
  const autoListening = usePlayerStore((s) => s.auto.phase === 'wait_speech')
  const silenceMs = usePlayerStore((s) => s.vad.silenceMs)
  const recordToggle = usePlayerStore((s) => s.recordToggle)

  /**
   * 这一句有没有**还算数**的录音（§6.4）：断句变过之后对不上的那些不算。
   * 回听那一行和「已录下」都看它。
   */
  const recordings = useRecordingStore((s) => s.entries)
  const entry = hasValidRecording(recordings, shadowIndex, units)
    ? (recordings.get(shadowIndex) ?? null)
    : null
  const saveError = useRecordingStore((s) => s.saveError)

  /**
   * 空间满了没有（§6.7）。**和主进程判拒用的是同一个函数**（`isRecordFull`）——
   * 各写一套的话，界面说"还能录"而每一句都被拒，用户完全看不出为什么。
   */
  const recordFull = useRecordingStore((s) => isRecordFull(s.usage))
  /** 满了，而且用户撞上过（按了录音，或者刚录的一句被拒）：这时才说"这一句没有录上" */
  const fullHit = useRecordingStore((s) => s.fullHit)
  const maxBytes = useRecordingStore((s) => s.usage.maxBytes)
  const askClear = useRecordingStore((s) => s.askClear)
  const openSettings = useUiStore((s) => s.openSettings)
  /** 「打开系统设置」点过之后主进程回的那个地址。只是给测试一个客观出口：按钮真的接上了 */
  const [micSettingsUrl, setMicSettingsUrl] = useState('')

  /** 查词卡片开着：状态行那句话换成"不会催你"（设计稿 Lookup） */
  const lookingUp = useLookupStore((s) => s.status !== 'idle')

  const audioRef = useRef<HTMLAudioElement>(null)
  /**
   * 把 `<audio>` 交给 store（它才拿着播放器）。
   * 卸载时交还 null，否则 store 还握着一个已经不在文档里的元素——
   * 播是能播，但用户看不见也停不掉。
   */
  useEffect(() => {
    attachReviewAudio(audioRef.current)
    return () => attachReviewAudio(null)
  }, [attachReviewAudio])

  const phase = shadowPhaseOf({
    shadowIndex,
    pausedForShadow,
    playing,
    recording: rec.phase === 'recording',
    hasRecording: entry !== null,
  })
  /** 回听那一行的两个按钮能不能按：停在这一句、而且这一句有录音（行本身一直在） */
  const canReview = phase === 'done' && !!entry
  const yourTurn = phase === 'turn' || phase === 'recording' || phase === 'done'
  /**
   * 「继续」是不是此刻该按的那个键。轮到用户时是；视频停着等用户开始时也是
   * （刚加载完，整屏只有它能让事情往下走）。播放中不是——
   * 连续播放、单句循环一直在播，所以那两种玩法里它一直是次要样式。
   */
  const continueWanted = yourTurn || phase === 'waiting'
  const n = shadowIndex + 1

  /**
   * 录音**刚刚**存上（对勾要画一次）。认的是这条录音的创建时间：切回一句本来就有录音的句子、
   * 切页回来时它早就是旧的，不会重播。entry 换成新对象（重录）时再判一次。
   */
  const justSaved = useFlash(entry && Date.now() - entry.createdAt < ONE_SHOT_MS * 3 ? entry : null)

  /**
   * 首次启动的上手引导（设计稿 Guide1～5）。不在引导里时是 null，下面一切照常。
   *
   * 引导是在**这套真实的控件**上走的：它不另画按钮，只做三件事——
   * 给这一步要按的那个按钮套一圈环、把其余按钮锁住、把提示行换成它的横幅。
   * `guiding` 为真 = 还在一步一步走（到了完成页就全部放开）。
   */
  const guide = useGuide()
  const guiding = guide?.running ?? false
  const ring = (control: GuideControl) =>
    guiding && guide?.target === control ? ' ob-target' : ''
  const locked = (control: GuideControl) =>
    guiding && (guide?.locked(control) ?? false)
  // 引导让用户去录音的那两步里，「继续」不是该按的键——一屏只有一个主要按钮
  const continuePrimary =
    continueWanted && !(guiding && (guide?.step === 'record' || guide?.step === 'stop'))
  /** 没有麦克风的那条路上，录音键是灰的（设计稿 GuideNoMic） */
  const guideNoMic = guiding && guide?.step === 'speak'

  const statusMain =
    phase === 'ended'
      ? '已读到末尾'
      : phase === 'waiting'
        ? // 引导的第一步：这是用户第一次见到这个界面，说"准备好了"而不是"等你开始"
          guiding
          ? `第 ${n} 句 · 准备好了`
          : `第 ${n} 句 · 等你开始`
        : phase === 'playing'
          ? `第 ${n} 句 · 正在播原声`
          : `第 ${n} 句 · 轮到你了`
  /**
   * 循环开着时 Space 接的是这一句，→ 才去下一句（最后一句没有下一句，就不提 →）。
   * 提示里说"按 Space……"的那半句跟着换。
   */
  const hasNext = shadowIndex >= 0 && shadowIndex < units.length - 1
  const spaceDoes = !loop
    ? '按 Space 继续下一句'
    : hasNext
      ? '按 Space 再听一遍，按 → 去下一句'
      : '按 Space 再听一遍'
  const statusSub =
    phase === 'ended'
      ? '按 ← 回到最后一句'
      : phase === 'waiting'
        ? guiding
          ? '先听一遍原声'
          : '按 Space 播这一句'
        : phase === 'playing'
        ? pauseAtEnd
          ? '播完会停下等你'
          : loop
            ? '单句循环中'
            : '连续播放中'
        : phase === 'recording'
          ? rec.auto
            ? '读完停一下就继续'
            : '读完按 ↩ 结束'
          : lookingUp
            ? '查完词再读也行，不会催你'
            : phase === 'done'
              ? '听一下读得怎么样'
              : guiding
                ? '照着刚才那句读一遍'
                : '跟着读一遍'
  const hint =
    phase === 'ended'
      ? '整个视频都读完了。想再练哪一句，在右边那一句的句尾点重播。'
      : phase === 'waiting'
        ? pauseAtEnd
          ? '按 Space 开始。这一句播完会自动停下，等你跟读。'
          : loop
            ? '按 Space 开始。这一句会一直重复。'
            : '按 Space 开始。会连续播下去，不会停。'
        : phase === 'playing'
        ? pauseAtEnd
          ? '这一句播完会自动停下。'
          : loop
            ? hasNext
              ? '这一句会一直重复。按 → 去下一句。'
              : '这一句会一直重复。'
            : '连续播放，不会停。想跟读，打开「播放选项」里的「每句播完停下」。'
        : phase === 'recording'
          ? rec.auto
            ? `读完停 ${formatVadKnob('silenceMs', silenceMs)}会自动保存、播下一句。想停在这一句，按 ↩ 结束录音。`
            : '麦克风开着。读完按 ↩ 结束录音，不会自动停。'
          : phase === 'turn' && autoListening
            ? '自动跟读开着：开口就开始录，读完会自动保存、播下一句。'
          : phase === 'done'
            ? loop
              ? `${spaceDoes}。不满意按 ↩ 重录。`
              : `满意就${spaceDoes}，不满意按 ↩ 重录。`
            : loop
              ? `想录下来和原声对比，按 ↩ 开始录音。不录也可以，读完${spaceDoes}。`
              : '想录下来和原声对比，按 ↩ 开始录音。不录也可以，读完按 Space 继续。'

  return (
    <section
      className="ep-shadow"
      aria-label="跟读控制"
      data-testid="shadow-bar"
      data-phase={phase}
      data-paused={pausedForShadow}
      data-index={shadowIndex}
      // 用户主动选中的那一句（重播 / 重复本句 / 上一句下一句 / 回到原句）。空 = 自动推进来的。
      // 挂出来是因为它决定"这一句停不停"，而那在界面上看不出区别
      data-sticky={stickyUnit ?? ''}
      // 精确播放位置。界面上不显示时间，测试靠它确认"真的在走 / 真的停住了"
      data-current-ms={currentMs}
      data-record-unit={entry ? shadowIndex : ''}
      data-record-full={recordFull}
      // 麦克风此刻是不是真的开着。界面上有红点和音量条，这个属性是它的客观出口
      data-rec={rec.phase}
      data-review={review ? `${review.kind}:${review.stage}` : ''}
      // 引导进行中：句末不做状态行换字，引导换步时只让小三角在动（见 play.css）
      data-guiding={guiding || undefined}
    >
      {/* ---- 第 1 行：第几句、轮到谁；右边是录音状态和进度 ---- */}
      <div className="ep-shadow-status">
        <strong className="ep-shadow-main" data-testid="shadow-state">
          {statusMain}
        </strong>
        <span className="ep-shadow-sub" data-testid="shadow-sub">
          {statusSub}
        </span>
        <span className="ep-shadow-gap" />

        {/*
          录音的三种状态画法完全不同（评估报告 D1：以前「录音开着」和「正在录」
          都是红点加一行小字，分不清）：
            · 没在录 —— 什么都不显示；
            · 正在录 —— 红色圆点 +「正在录 0:03」+ 音量条；
            · 录完了 —— 绿色对勾 +「已录下 3.2 秒」。
        */}
        {phase === 'recording' && <RecordingLive startedAt={rec.startedAt} />}

        {phase === 'done' && entry && (
          <span className="ep-rec-done" data-testid="record-done" data-just-saved={justSaved || undefined}>
            <Icon name="check" /> 已录下 {seconds(entry.durationMs)} 秒
          </span>
        )}

        {/*
          进度和「播放选项」的入口是一组，一起留在最右：窗口窄到换行时也是整组靠右，
          不会被挤成单独一行的最左。
          引导教的是默认的玩法（每句停下、一句一句往下走），入口等引导走完再出现。
        */}
        <span className="ep-shadow-tail">
          {shadowIndex >= 0 && (
            <span className="ep-shadow-progress" data-testid="shadow-progress">
              {n} / {units.length}
            </span>
          )}
          {!guide && <PlayOptions />}
        </span>
      </div>

      {/* ---- 第 2 行：按钮。快捷键以小方框标在按钮里 ---- */}
      <div className="ep-shadow-actions">
        <button
          type="button"
          className="ep-btn"
          data-testid="shadow-prev"
          inert={locked('prev')}
          onClick={shadowPrev}
        >
          上一句 <Kbd>←</Kbd>
        </button>
        <button
          type="button"
          className="ep-btn"
          data-testid="shadow-repeat"
          disabled={shadowIndex < 0}
          inert={locked('repeat')}
          onClick={shadowRepeat}
        >
          重复本句 <Kbd>↓</Kbd>
        </button>

        {/*
          录音键：没在录是「开始录音」，在录是红字红边的「结束录音」，录完是「重录」。
          **播放原声期间禁用**——那时候录进去的是视频的声音。
          红色只用在这里（正在录），不用于别的强调。
        */}
        {phase === 'recording' ? (
          <button
            type="button"
            className={`ep-btn ep-rec-stop${ring('record')}`}
            data-testid="record-toggle"
            data-rec="recording"
            inert={locked('record')}
            onClick={recordToggle}
          >
            <span className="ep-rec-square" aria-hidden="true" /> 结束录音 <Kbd>↩</Kbd>
          </button>
        ) : (
          <button
            type="button"
            className={`ep-btn${ring('record')}`}
            data-testid="record-toggle"
            data-rec={rec.phase}
            // 空间满了**不禁用**：按下去会得到一条说明（为什么没录上、怎么腾空间），禁用了反而没处问
            disabled={!yourTurn || rec.phase === 'starting' || guideNoMic}
            inert={locked('record')}
            onClick={recordToggle}
          >
            <span className="ep-rec-dot" aria-hidden="true" />{' '}
            {rec.phase === 'starting' ? '正在打开麦克风…' : phase === 'done' ? '重录' : '开始录音'}{' '}
            <Kbd>↩</Kbd>
          </button>
        )}

        {/*
          ⚠️ **只在轮到用户时才是主要按钮**（停在句末，或者视频停着等用户开始）。
          播放中它降为次要样式——那时候"该你了"还没发生，
          把它一直画成最醒目的按钮，等于把"现在轮到你"这个信号用废了。
        */}
        <button
          type="button"
          className={`ep-btn ep-shadow-continue ${continuePrimary ? 'primary' : ''}${ring('continue')}`}
          data-testid="shadow-continue"
          data-primary={continuePrimary}
          disabled={shadowIndex < 0}
          inert={locked('continue')}
          onClick={shadowContinue}
        >
          {/* 引导的第一步把这个键叫「播放这一句」：用户还没听过任何一句，"继续"无从说起 */}
          {guiding && phase === 'waiting' ? '播放这一句' : '继续'} <Kbd>Space</Kbd>
        </button>

        <button
          type="button"
          className="ep-btn"
          data-testid="shadow-next"
          disabled={shadowIndex < 0 || shadowIndex >= units.length - 1}
          inert={locked('next')}
          onClick={shadowNext}
        >
          下一句 <Kbd>→</Kbd>
        </button>
      </div>

      {/*
        引导期间，提示行让位给引导的横幅：两处同时教"接下来按什么"只会互相打架。
        没有麦克风权限的那条路上多一行去哪儿打开的指引（开麦失败的报错在下面，已经说过就不重复）。
      */}
      {guideNoMic && guide?.micDenied && !micError && (
        <p className="ob-nomic-note" data-testid="guide-nomic-note">
          录音需要麦克风权限。想打开的话，到「系统设置 › 隐私与安全性 › 麦克风」里打开 EchoMate。
        </p>
      )}
      {guide ? (
        <GuideBanner guide={guide} />
      ) : (
        <>
          <p className="ep-shadow-hint" data-testid="shadow-hint">
            {hint}
          </p>

          {/* 自动跟读：开关 + 三个微调。引导教的是手动的玩法，引导走完再出现（和「播放选项」一样） */}
          <AutoShadowRow />
        </>
      )}

      {notice && (
        <p className="ep-shadow-hint" data-testid="shadow-notice" role="status">
          {notice}
        </p>
      )}

      {/*
        麦克风没拿到（设计稿 Errors）：灰色——只是这一句没法录，跟读照常。
        没有权限时给一个直达系统设置那一页的按钮；另外两种原因的下一步就是再按 ↩。
      */}
      {micError && (
        <StatusNote
          tone="mute"
          testId="mic-error"
          code={micError}
          title={micFailureCopy(micError).title}
          actions={
            micError === 'permission' ? (
              <button
                type="button"
                className="ep-btn ex-note-btn"
                data-testid="mic-open-settings"
                data-opened-url={micSettingsUrl}
                onClick={() => void window.api.openMicSettings().then((r) => setMicSettingsUrl(r.url))}
              >
                打开系统设置
              </button>
            ) : undefined
          }
        >
          {micFailureCopy(micError).body}
        </StatusNote>
      )}

      {/*
        自动跟读开不了麦 / 起不来：灰色，说清楚"已经退回手动、读完按 Space"。
        关掉再打开自动跟读就会重试一次（store 里 setVadConfig 会清掉它）。
      */}
      {autoError && (
        <StatusNote
          tone="mute"
          testId="auto-shadow-error"
          code={autoError}
          title={autoShadowFailureCopy(autoError).title}
          actions={
            autoError === 'permission' ? (
              <button
                type="button"
                className="ep-btn ex-note-btn"
                data-testid="auto-open-settings"
                onClick={() => void window.api.openMicSettings()}
              >
                打开系统设置
              </button>
            ) : undefined
          }
        >
          {autoShadowFailureCopy(autoError).body}
        </StatusNote>
      )}

      {/*
        录音空间满了，而且刚撞上（设计稿 Errors）：黄色——说这一句没有录上，给两个出口。
        「清理全部录音」先弹确认框（删了找不回来）；「去设置调大上限」打开设置浮层。
        上限说用户选的那个档位名；测试缝把实际上限调小时说真正在生效的那个数。
      */}
      {recordFull && fullHit && (
        <StatusNote
          tone="warn"
          testId="record-full"
          title={`录音已经占满 ${RECORD_MAX_BYTES_LABEL[maxBytes] ?? formatBytes(maxBytes)}，这一句没有录上`}
          actions={
            <>
              <button type="button" className="ep-btn ex-note-btn" data-testid="record-full-clean" onClick={askClear}>
                清理全部录音
              </button>
              <button
                type="button"
                className="ep-btn ex-note-btn"
                data-testid="record-full-settings"
                onClick={openSettings}
              >
                去设置调大上限
              </button>
            </>
          }
        >
          清理后就能接着录。只删录音，字幕、生词和学习时长都不动。
        </StatusNote>
      )}

      {/* 录音存不上必须说出来（§6.4）：一声不响的话，用户下一次想回听才发现 */}
      {saveError && (
        <StatusNote tone="warn" testId="record-error" title="这一句的录音没有存上">
          {saveError}
        </StatusNote>
      )}

      {/*
        回听（§6.1）。只针对当前句。
        v2.3 挪到整块的最下面、按钮比上面那排小一号（play.css 的 .ep-shadow-review），并且**一直在**
        （2026-12-12 定）：以前只在这句有录音时出现，整块的高度跟着跳、视频忽大忽小。
        现在没录音时两个按钮变灰按不动（和自动跟读关着时的微调一样），L / O 也不起作用（store 里挡）。
      */}
      <div className="ep-shadow-review" data-testid="record-review-row" data-enabled={canReview}>
        <span className="ep-shadow-review-label">回听</span>
        <button
          type="button"
          className={`ep-btn${ring('listen')}`}
          data-testid="record-listen"
          // 正在出声的是它：底边一条静止的墨线（play.css），读屏念成"已按下"
          data-playing={review?.kind === 'mine' || undefined}
          aria-pressed={review?.kind === 'mine'}
          disabled={!canReview}
          title={canReview ? undefined : '录下这一句之后才能回听'}
          inert={locked('listen')}
          onClick={() => void recordListen()}
        >
          <Icon name="play-solid" size={12} /> 听我的 <Kbd>L</Kbd>
        </button>
        <button
          type="button"
          className={`ep-btn${ring('compare')}`}
          data-testid="record-compare"
          data-playing={review?.kind === 'compare' || undefined}
          aria-pressed={review?.kind === 'compare'}
          disabled={!canReview}
          title={canReview ? undefined : '录下这一句之后才能回听'}
          inert={locked('compare')}
          onClick={() => void recordCompare()}
        >
          <Icon name="play-solid" size={12} /> 原声接我的 <Kbd>O</Kbd>
        </button>
        {review && (
          <>
            {/* 按回听阶段换 key：从原声换到自己的录音那一下，这行字重新淡出来一次 */}
            <span
              key={`${review.kind}:${review.stage}`}
              className="ep-shadow-reviewing"
              data-testid="record-review-state"
            >
              {review.kind === 'compare' && review.stage === 'original'
                ? '正在播原声…'
                : '正在播你的录音…'}
            </span>
            <button
              type="button"
              className="ep-link"
              data-testid="record-stop"
              inert={locked('stop-review')}
              onClick={recordStopReview}
            >
              停
            </button>
          </>
        )}
      </div>

      {/*
        第一次录完音时的提示：L / O 两个键（设计稿 Tips）。看过或者回听过一次之后不再出现。
        讲的是回听那一行，所以紧跟在它下面（v2.3 回听行挪到最下面，它跟着挪）。引导期间不出。
      */}
      {!guide && phase === 'done' && entry && <Tip id="listen" />}

      {/*
        回听用的 `<audio>`。**渲染在 DOM 里**而不是 `new Audio()`：
        E2E 要能量到它真的拿到了数据、真的在播（§6.6：界面断言要验到"用户真的听得到"）。
      */}
      <audio
        data-testid="record-audio"
        ref={audioRef}
        hidden
        preload="auto"
        onEnded={recordStopReview}
      />
    </section>
  )
}
