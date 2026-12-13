import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Icon } from '../components/Icon'
import { COVER_FADE_MS, prefersReducedMotion } from '../hooks/motion'
import conceptArt from '../assets/onboarding/concept-b.png'
import { useCaptionsStore } from '../store/captions'
import { usePlayerStore } from '../store/player'
import { useUiStore } from '../store/ui'
import { GUIDE_VIDEO_ID, micTestLevel, useOnboardingStore, type SampleStatus } from './store'

/**
 * 介绍盖板是不是正在揭开（淡出）。淡出时盖板仍然是刚才那一屏，只是不再收鼠标键盘——
 * 用 context 传给 Frame，而不是给每一屏的 JSX 多带一个参数。
 */
const CoverLeaving = createContext(false)

/**
 * 介绍那几屏共用的版面（设计稿 Onb1 / Onb2*）：报头一行（第几步 | Rami: Repeat after me | 跳过介绍）、
 * 中间的内容、底部一行（字幕工具的准备情况 + 这一屏的主要按钮）。
 */
function Frame({
  stepNo,
  screen,
  sample,
  actions,
  children,
}: {
  stepNo: number
  /** 这是哪一屏，给测试认 */
  screen: string
  sample: SampleStatus
  actions: ReactNode
  children: ReactNode
}) {
  const skip = useOnboardingStore((s) => s.skip)
  const confirming = useOnboardingStore((s) => s.confirming)
  const leaving = useContext(CoverLeaving)
  /*
    翻到第 2 步时正文淡入一次。第一屏首次出现时不播：那一刻启动画面正在揭开，两处一起动太乱。
    记住挂上来时是第几步，换了才算"翻过页"。
  */
  const [firstStep] = useState(stepNo)
  /*
    第一屏的进场（设计稿 OnbMotion）：标题、线稿、三步、按钮依次出来。
    启动画面还盖着时先按住不播（wait），它开始揭开的那一刻才放（go）——不然用户一帧都看不到。
    只有打开应用看到的这一屏有；按钮从第一帧起就点得动，动效不拦操作。
  */
  const splashLeft = useUiStore((s) => s.splashLeft)
  const enter = screen === 'intro' && stepNo === firstStep ? (splashLeft ? 'go' : 'wait') : undefined

  return (
    <div
      className="ob-cover"
      data-testid="onboarding"
      data-screen={screen}
      // 正在揭开：淡出期间不拦鼠标（样式），也不收键盘、读屏不再停在这里（inert）
      data-phase={leaving ? 'leaving' : undefined}
      role="dialog"
      aria-modal="true"
      aria-labelledby="ob-title"
      // 焦点落在这一屏本身（见 Onboarding 里换屏的那段）：读屏会念出标题，Tab 从第一个控件走起
      tabIndex={-1}
      // 「要跳过吗」开着时，这一屏也要让出去
      inert={confirming || leaving}
    >
      <main className="ob-main" data-enter={enter}>
        {/* 原生标题栏是藏起来的，顶栏又被这一屏盖住了——这一行同时负责"能拖动窗口" */}
        <div className="ob-masthead">
          <span className="ob-step" data-testid="onboarding-step">
            第 {stepNo} 步，共 3 步
          </span>
          <span className="ob-brand">Rami: Repeat after me</span>
          <button type="button" className="ep-link ob-skip" data-testid="onboarding-skip" onClick={skip}>
            跳过介绍
          </button>
        </div>

        {/* 按第几步给 key：翻页时正文重挂载、从右边滑进来一次；麦克风那一屏换结果时不动（只有右栏淡入） */}
        <div className="ob-body" key={stepNo} data-swapped={stepNo !== firstStep || undefined}>
          {children}
        </div>

        <div className="ob-foot">
          {/*
            示例视频（连同抓字幕要用的工具）在后台准备得怎么样了。
            设计稿只画了"正在准备"和"已就绪"；准备不了的那一句是照实补的——
            那种情况下上手引导走不了，按钮上的字也跟着换（见各屏的 actions）。
          */}
          {sample === 'ready' ? (
            <span className="ob-tool ready" data-testid="onboarding-tool" data-state="ready" role="status">
              <Icon name="check" /> 字幕工具已就绪
            </span>
          ) : (
            <span className="ob-tool" data-testid="onboarding-tool" data-state={sample} role="status">
              {sample === 'pending' ? '正在准备字幕工具，马上就好' : '示例视频现在准备不了，上手引导先跳过'}
            </span>
          )}
          {actions}
        </div>
      </main>
    </div>
  )
}

const STEPS = [
  { n: 1, title: '听一句', text: '视频按句子播放，每播完一句自动停下。' },
  { n: 2, title: '读一句', text: '跟着读出来。想录就按 ↩，读完再按一次。' },
  { n: 3, title: '回放对比', text: '先放原声，紧接着放你的录音。不像就再来。' },
]

/** 第 2 屏左半边：为什么要麦克风。三种状态（请求之前 / 允许 / 拒绝）下都一样 */
function MicReasons() {
  return (
    <div className="ob-mic-why">
      <h1 id="ob-title" className="ob-title">
        录音要用到麦克风
      </h1>
      <p className="ob-lead">录下自己的声音，才能和原声放在一起听出差别。</p>
      <div className="ob-facts">
        <div className="ob-fact">
          <strong>只在你按 ↩ 时才开始录</strong>
          <span>再按一次结束。平时麦克风是关着的。</span>
        </div>
        <div className="ob-fact">
          <strong>录音只存在这台电脑上</strong>
          <span>不会上传到任何地方。</span>
        </div>
        <div className="ob-fact">
          <strong>不允许也能跟读</strong>
          <span>只是不能录音和回放。以后想用，第一次按 ↩ 时会再问你。</span>
        </div>
      </div>
    </div>
  )
}

/** 试音的竖条有几根（设计稿 Onb2ok：十三根） */
const TEST_BARS = 13

/**
 * 「说句话试试」：十三根竖条跟着麦克风的音量跳。新的音量从右边进来。
 * 自己定时去读，不进 store——一秒变十几次。
 */
function MicMeter({ onLevel }: { onLevel(level: number): void }) {
  const [levels, setLevels] = useState<number[]>(() => Array(TEST_BARS).fill(0))

  useEffect(() => {
    const timer = setInterval(() => {
      const v = micTestLevel()
      onLevel(v)
      setLevels((prev) => [...prev.slice(1), v])
    }, 90)
    return () => clearInterval(timer)
  }, [onLevel])

  return (
    <div
      className="ob-meter"
      data-testid="onboarding-meter"
      // 这一刻的音量（0～100）。条的高度是给人看的，这个数是给测试确认"真的在收音"的
      data-level={Math.round(levels[TEST_BARS - 1] * 100)}
      aria-hidden="true"
    >
      {levels.map((v, i) => (
        <span key={i} style={{ height: `${Math.round(8 + v * 40)}px` }} />
      ))}
    </div>
  )
}

/** 连着几次读数过线才算"听到了"：一次过线可能只是碰了一下桌子 */
const HEARD_LEVEL = 0.2
const HEARD_SAMPLES = 3

/**
 * 试音那一块：小标题、竖条、说明。第一次真的听到声音时，小标题从「说句话试试」
 * 换成绿色的「听到了，收音正常」——用户不用自己判断竖条算不算在动。换了就不再换回去。
 */
function MicTest() {
  const [heard, setHeard] = useState(false)
  const streak = useRef(0)
  const onLevel = useCallback((v: number) => {
    streak.current = v >= HEARD_LEVEL ? streak.current + 1 : 0
    if (streak.current >= HEARD_SAMPLES) setHeard(true)
  }, [])

  return (
    <div className="ob-mic-test">
      <span className="ep-label" data-testid="onboarding-mic-heard" data-heard={heard} role="status">
        {heard ? '听到了，收音正常' : '说句话试试'}
      </span>
      <MicMeter onLevel={onLevel} />
      <span className="ob-mic-test-note">看到竖条跟着你的声音跳动，就说明收得到音。这里只是试音，没有在录。</span>
    </div>
  )
}

/**
 * 「要跳过吗」确认框。只由 Esc 触发：屏幕上的「跳过介绍 / 跳过引导」是用户看着字点的，
 * 不用再问一遍；Esc 是顺手一按，按错了不该把整段引导丢掉。
 */
function SkipConfirm({ inGuide }: { inGuide: boolean }) {
  const skip = useOnboardingStore((s) => s.skip)
  const cancel = useOnboardingStore((s) => s.cancelSkip)
  const replaying = useOnboardingStore((s) => s.replaying)
  const stayRef = useRef<HTMLButtonElement>(null)
  const skipRef = useRef<HTMLButtonElement>(null)

  // 焦点落在「继续」上（按回车不会误跳过）；关掉后还给原来的地方
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null
    stayRef.current?.focus()
    return () => before?.focus?.()
  }, [])

  return createPortal(
    <div
      className="modal-backdrop"
      data-testid="onboarding-confirm-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) cancel()
      }}
    >
      <div
        className="modal ob-confirm"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="ob-confirm-title"
        aria-describedby="ob-confirm-note"
        data-testid="onboarding-confirm"
        // 框里只有两个按钮：Tab 在它俩之间来回，不漏到后面的页面上
        onKeyDown={(e) => {
          if (e.key !== 'Tab') return
          e.preventDefault()
          const next = document.activeElement === stayRef.current ? skipRef.current : stayRef.current
          next?.focus()
        }}
      >
        <p id="ob-confirm-title">{inGuide ? '要跳过引导吗？' : '要跳过介绍吗？'}</p>
        <p id="ob-confirm-note" className="note">
          {replaying
            ? '跳过后回到你刚才的地方。'
            : inGuide
              ? '跳过后可以接着用这个视频练。这段引导不会再出现。'
              : '跳过后直接进入首屏。这段介绍不会再出现。'}
        </p>
        <div className="modal-actions">
          <button ref={stayRef} type="button" className="ep-btn primary" data-testid="onboarding-confirm-stay" onClick={cancel}>
            {inGuide ? '继续引导' : '继续看介绍'}
          </button>
          <button ref={skipRef} type="button" className="ep-btn" data-testid="onboarding-confirm-skip" onClick={skip}>
            跳过
          </button>
        </div>
      </div>
    </div>,
    document.body,
  )
}

/**
 * 上手引导期间锁住的区域：顶栏（换页、设置、今日已练）、视频画面、字幕栏。
 * 跟读控制里的按钮是一个一个锁的（见 ShadowControls），不在这里。
 */
const GUIDE_LOCKED = ['topbar', 'player-stage', 'transcript-col']

/**
 * 首次启动引导（设计稿 Onb1 → Onb2 / Onb2ok / Onb2no → Guide1～5）。在 App 里只挂这一处。
 *
 * 它管四件事：
 *   1. 画介绍那几屏（盖住整个窗口）；
 *   2. 盯着示例视频准备好了没有；
 *   3. 把引导之外的界面锁住（inert：点不到、Tab 不到、读屏也读不到）；
 *   4. Esc → 先问一句再跳过。
 * 上手那几步的横幅不在这里画——它长在真实的跟读控制里（GuideBanner）。
 */
export function Onboarding() {
  const stage = useOnboardingStore((s) => s.stage)
  const step = useOnboardingStore((s) => s.step)
  const sample = useOnboardingStore((s) => s.sample)
  const asking = useOnboardingStore((s) => s.asking)
  const confirming = useOnboardingStore((s) => s.confirming)
  const micFailure = useOnboardingStore((s) => s.micFailure)
  const begin = useOnboardingStore((s) => s.begin)
  const next = useOnboardingStore((s) => s.next)
  const askMic = useOnboardingStore((s) => s.askMic)
  const micLater = useOnboardingStore((s) => s.micLater)
  const enterGuide = useOnboardingStore((s) => s.enterGuide)

  const intro = stage !== 'off' && stage !== 'guide'
  const guiding = stage === 'guide' && step !== 'finish'

  /*
    介绍结束（进上手引导、或者跳过）时盖板不是立刻没了，而是淡出 200ms，"揭开"底下早已就位的界面。
    在渲染时就认出这一下（不等 effect）：要是先渲染一次空的再补回来，盖板会被卸载又重挂一遍。
    「减少动态效果」下不淡出，直接卸载。
  */
  const [leaving, setLeaving] = useState(false)
  const [wasIntro, setWasIntro] = useState(intro)
  if (wasIntro !== intro) {
    setWasIntro(intro)
    setLeaving(!intro && !prefersReducedMotion())
  }
  useEffect(() => {
    if (!leaving) return
    // 到点卸载用定时器，不等 transitionend。焦点不留在正在消失的盖板里：交给底下的页面
    const el = document.activeElement
    if (el instanceof HTMLElement && el.closest('.ob-cover')) el.blur()
    const t = setTimeout(() => setLeaving(false), COVER_FADE_MS)
    return () => clearTimeout(t)
  }, [leaving])
  /** 最后一次画出来的那一屏：淡出时还画它 */
  const lastScreen = useRef<ReactNode>(null)

  useEffect(() => begin(), [begin])

  /*
    示例视频准备好了没有。字幕就绪 = 好了；字幕抓不到、或者视频本身放不了 = 准备不了。
    只认示例视频自己的结果（用户走完引导换了别的视频之后，这里不再管）。
  */
  const captionsStatus = useCaptionsStore((s) => s.status)
  const captionsVideo = useCaptionsStore((s) => s.videoId)
  const unitCount = useCaptionsStore((s) => s.units.length)
  const playerStatus = usePlayerStore((s) => s.status)
  const playerVideo = usePlayerStore((s) => s.videoId)
  const playerSignIn = usePlayerStore((s) => s.signInNeeded)
  useEffect(() => {
    if (stage === 'off' || playerVideo !== GUIDE_VIDEO_ID) return
    const o = useOnboardingStore.getState()
    // 播放器说"YouTube 要求先登录"：引导结束但留在视频上，让登录按钮露出来（store 的 sampleSignIn）
    if (playerStatus === 'error' && playerSignIn) o.sampleFailed('sign-in')
    else if (captionsStatus === 'error' || playerStatus === 'error') o.sampleFailed()
    else if (captionsStatus === 'ready') {
      // 抓到了但一句都切不出来：同样没法上手
      if (captionsVideo === GUIDE_VIDEO_ID && unitCount > 0) o.sampleReady()
      else o.sampleFailed()
    }
  }, [stage, captionsStatus, captionsVideo, unitCount, playerStatus, playerVideo, playerSignIn])

  /*
    锁住引导之外的界面。用 `inert` 而不是盖一层透明的挡板：
    挡板只挡得住鼠标，Tab 键照样能走到后面的按钮上，读屏软件也照样读得到。
    这些都是一直挂着的节点（不随状态重建），所以直接在节点上开关属性。
  */
  useEffect(() => {
    const locked: Element[] = []
    const lock = (el: Element | null) => {
      if (!el) return
      el.setAttribute('inert', '')
      locked.push(el)
    }
    if (intro || confirming) lock(document.querySelector('.app'))
    else if (guiding) {
      for (const id of GUIDE_LOCKED) lock(document.querySelector(`[data-testid="${id}"]`))
    }
    return () => locked.forEach((el) => el.removeAttribute('inert'))
  }, [intro, guiding, confirming])

  /*
    每换一屏，焦点落到这一屏本身。不直接落在主要按钮上：
    程序给的焦点会画出焦点环，第一眼看上去像是有人已经选中了它。
  */
  const coverRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!intro || confirming) return
    coverRef.current?.querySelector<HTMLElement>('.ob-cover')?.focus()
  }, [intro, stage, confirming])

  /*
    引导结束后人在首屏：光标落回链接输入框（首屏本来的规矩，见 PlayPage）。
    等一帧：上面那个解锁要先生效，锁着的节点接不了焦点。
  */
  useEffect(() => {
    if (stage !== 'off') return
    const raf = requestAnimationFrame(() => {
      if (usePlayerStore.getState().videoId !== null) return
      document.querySelector<HTMLElement>('[data-testid="url-input"]')?.focus()
    })
    return () => cancelAnimationFrame(raf)
  }, [stage])

  // Esc：先问一句。已经在问了就是"不跳了"
  useEffect(() => {
    if (stage === 'off') return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      const o = useOnboardingStore.getState()
      if (o.stage === 'guide' && o.step === 'finish') return
      e.preventDefault()
      e.stopPropagation()
      if (o.confirming) o.cancelSkip()
      else o.askSkip()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [stage])

  if (stage === 'off' && !leaving) return null

  const confirm = confirming ? <SkipConfirm inGuide={stage === 'guide'} /> : null

  // 示例视频准备不了时上手引导走不了，按钮照实说"开始使用"
  const failed = sample === 'failed'

  let screen: ReactNode = null
  if (!intro) {
    screen = leaving ? lastScreen.current : null
  } else if (stage === 'intro') {
    screen = (
      <Frame
        stepNo={1}
        screen="intro"
        sample={sample}
        actions={
          <button type="button" className="ep-btn primary ob-primary" data-testid="onboarding-next" onClick={next}>
            下一步
          </button>
        }
      >
        <div className="ob-intro">
          <h1 id="ob-title" className="ob-title">
            听一句，读一句，再和原声对比
          </h1>
          <img
            className="ob-art"
            data-testid="onboarding-art"
            src={conceptArt}
            width={1600}
            height={800}
            alt="钢笔线稿：上面是播放三角和一段实心的原声波形，下面是麦克风和一段形状相同、稍微错后的排线波形，五条虚线把上下的峰一一对上"
          />
          <div className="ob-steps">
            {STEPS.map((s) => (
              <div className="ob-step-item" key={s.n}>
                <div className="ob-step-head">
                  <span className="ob-step-no">{s.n}</span>
                  <strong>{s.title}</strong>
                </div>
                <span className="ob-step-text">{s.text}</span>
              </div>
            ))}
          </div>
        </div>
      </Frame>
    )
  } else if (stage === 'mic') {
    screen = (
      <Frame
        stepNo={2}
        screen="mic"
        sample={sample}
        actions={
          <div className="ob-actions">
            <button type="button" className="ep-link" data-testid="onboarding-mic-later" onClick={micLater}>
              以后再说
            </button>
            {/* 点了这个按钮，系统的授权框才会出来——不在应用一启动时就要权限 */}
            <button
              type="button"
              className="ep-btn primary ob-primary"
              data-testid="onboarding-mic-allow"
              disabled={asking}
              onClick={() => void askMic()}
            >
              允许使用麦克风
            </button>
          </div>
        }
      >
        <div className="ob-mic">
          <MicReasons />
          {/* 系统授权框的示意图：告诉用户接下来会看到什么、该点哪个。纯装饰，读屏跳过 */}
          <div className="ob-mic-side ob-mock" aria-hidden="true">
            <span className="ep-label">接下来 macOS 会弹出这样一个框</span>
            <div className="ob-mock-dialog">
              <strong>“Rami”想要使用麦克风</strong>
              <span>用于录下你的跟读，方便和原声对比。</span>
              <div className="ob-mock-buttons">
                <span>不允许</span>
                <span className="allow">允许</span>
              </div>
            </div>
            <span className="ob-mock-note">点「允许」↑</span>
          </div>
        </div>
      </Frame>
    )
  } else if (stage === 'mic-ok') {
    screen = (
      <Frame
        stepNo={2}
        screen="mic-ok"
        sample={sample}
        actions={
          <button type="button" className="ep-btn primary ob-primary" data-testid="onboarding-next" onClick={enterGuide}>
            {failed ? '开始使用' : '下一步：上手试一次'}
          </button>
        }
      >
        <div className="ob-mic">
          <MicReasons />
          <div className="ob-mic-side">
            <span className="ob-mic-state ok" data-testid="onboarding-mic-state" data-mic="granted" role="status">
              <Icon name="check" /> 麦克风可以用了
            </span>
            <MicTest />
          </div>
        </div>
      </Frame>
    )
  } else {
    const noDevice = micFailure === 'device'
    screen = (
      <Frame
        stepNo={2}
        screen="mic-no"
        sample={sample}
        actions={
          <button type="button" className="ep-btn primary ob-primary" data-testid="onboarding-next" onClick={enterGuide}>
            {failed ? '先不录音，开始使用' : '先不录音，上手试一次'}
          </button>
        }
      >
        <div className="ob-mic">
          <MicReasons />
          <div className="ob-mic-side">
            <span
              className="ob-mic-state"
              data-testid="onboarding-mic-state"
              data-mic={noDevice ? 'missing' : 'denied'}
              role="status"
            >
              <Icon name="minus" /> {noDevice ? '没找到可用的麦克风' : '没有麦克风权限'}
            </span>
            <div className="ob-mic-help">
              <span>没关系，跟读照常可以用，只是暂时不能录音和回放。</span>
              {noDevice ? (
                // 没有设备不是权限的事，系统设置里没有开关可开
                <span className="ob-muted">以后接上麦克风，第一次按 ↩ 录音时会再试一次。</span>
              ) : (
                <>
                  <span className="ob-muted">以后想打开：</span>
                  <ol>
                    <li>打开「系统设置」</li>
                    <li>进入「隐私与安全性」›「麦克风」</li>
                    <li>打开 Rami 右边的开关</li>
                  </ol>
                  <button
                    type="button"
                    className="ep-btn"
                    data-testid="onboarding-open-settings"
                    onClick={() => void window.api.openMicSettings()}
                  >
                    打开系统设置
                  </button>
                </>
              )}
            </div>
          </div>
        </div>
      </Frame>
    )
  }

  if (intro) lastScreen.current = screen

  // 挂到 body 上：它要盖住整个窗口，而且 .app 被锁住（inert）时它自己不能跟着被锁。
  // 淡出时还在同一个位置上画同一屏，React 不会把它卸了重挂
  return (
    <>
      {screen &&
        createPortal(
          <CoverLeaving.Provider value={!intro}>
            <div ref={coverRef}>{screen}</div>
          </CoverLeaving.Provider>,
          document.body,
        )}
      {confirm}
    </>
  )
}
