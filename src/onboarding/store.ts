import { create } from 'zustand'
import type { MicFailureKind } from '@shared/mic'
import { GUIDE_VIDEO_ID, starterUrl } from '@shared/starter-videos'
import { MicUnavailable } from '../recorder/mic'
import { useCaptionsStore } from '../store/captions'
import { useLookupStore } from '../store/lookup'
import { usePlayerStore, type ResumePoint } from '../store/player'
import { useRecordingStore } from '../store/recording'
import { useStudyStore } from '../store/study'
import { useTipsStore } from '../store/tips'
import { useUiStore, type Page } from '../store/ui'
import { useVideosStore } from '../store/videos'
import type { GuideStep } from './guide'
import { openMicTest, type MicTest } from './micTest'

// 引导用来上手的那个视频（定义在 shared/starter-videos.ts，主进程也要认它）
export { GUIDE_VIDEO_ID }
export const GUIDE_VIDEO_URL = starterUrl(GUIDE_VIDEO_ID)

/**
 * 首次启动引导走到哪儿了（设计稿 Onb1 / Onb2 / Onb2ok / Onb2no / Guide1～5）。
 *
 *   off     不在引导里（走完了、跳过了，或者这根本不是第一次启动）
 *   intro   第 1 屏：怎么用
 *   mic     第 2 屏：麦克风，还没请求
 *   mic-ok  第 2 屏：允许之后（试音）
 *   mic-no  第 2 屏：被拒绝、或者没有设备
 *   guide   上手引导：在真实的跟读界面上走（第几步见 `step`）
 */
export type OnboardingStage = 'off' | 'intro' | 'mic' | 'mic-ok' | 'mic-no' | 'guide'

/**
 * 示例视频准备得怎么样了。第 1 屏一出现就开始在后台加载，到上手那一步通常已经好了。
 * 屏幕底部那行「正在准备字幕工具 / 字幕工具已就绪」读的就是它。
 */
export type SampleStatus = 'pending' | 'ready' | 'failed'

/**
 * 交给播放页去做的事。加载视频只有 PlayPage 的 `openVideo` 一个入口（播放器的挂载点在它手里），
 * 所以引导不自己碰播放器，而是留一张便条——和生词本「回到原句」是同一个做法。
 * `id` 每次都不一样：连着两张内容相同的便条也要各执行一次。
 */
export type OnboardingCommand =
  | { kind: 'open'; url: string; resume?: ResumePoint; id: number }
  | { kind: 'home'; id: number }

/**
 * 从菜单重看引导时记下的"原来在哪儿"，结束时照着回去。
 * 只在内存里：中途关了窗口或退出应用的话，下次开窗口本来就从首屏开始。
 * 那时唯一会留下的是这一趟加进库的示例视频，所以它另外在库里记了一行（markReplaySample），
 * 主进程开窗口时照着拿掉。引导里的录音只在内存里（useRecordingStore.sandbox），播放选项也是借的，都不落库。
 */
interface ReplayOrigin {
  page: Page
  /** 原来在看的视频和读到的位置。null = 原来就在首屏 */
  video: { url: string; resume: ResumePoint } | null
  /** 「今日已练」原来在不在走。重看期间停表，结束后照原样 */
  studyRunning: boolean
  /** 示例视频是不是这一趟才进的视频库（是的话结束时整个拿掉） */
  addedSample: boolean
}

interface OnboardingState {
  stage: OnboardingStage
  step: GuideStep
  sample: SampleStatus
  /**
   * 示例视频准备不了的原因是"YouTube 要求先登录"（播放器报 150、iframe 里有登录链接）。
   * 这种情况不回首屏：留在示例视频上，让播放页那句提示和「登录 YouTube」按钮露出来
   * （首屏不显示播放器的错误，回首屏的话用户只看到引导一闪就没了，也不知道该去登录）。
   */
  sampleSignIn: boolean
  /**
   * 麦克风：还没问 / 允许了 / 拿不到（原因见 micFailure）/ 用户说以后再说。
   * 只有 granted 才走录音和回听那几步，其余都走 GuideNoMic 的两步。
   */
  mic: 'unknown' | 'granted' | 'unavailable' | 'later'
  micFailure: MicFailureKind | null
  /** 系统的授权框正开着，等用户点 */
  asking: boolean
  /** 「要跳过吗」确认框开着（Esc 触发） */
  confirming: boolean
  command: OnboardingCommand | null
  /** 这一趟是从菜单「重新看一遍上手引导」进来的（不是第一次启动） */
  replaying: boolean

  /** 第 1 屏出现时调一次：开始在后台准备示例视频 */
  begin(): void
  next(): void
  askMic(): Promise<void>
  micLater(): void
  /** 进入上手引导。示例视频没准备好（没网、字幕抓不到）就直接结束，进首屏 */
  enterGuide(): void
  setStep(step: GuideStep): void
  /** 示例视频的字幕就绪 / 失败（由 Onboarding 组件盯着 store 报上来） */
  sampleReady(): void
  /** `reason: 'sign-in'`：YouTube 要求先登录（见 sampleSignIn） */
  sampleFailed(reason?: 'sign-in'): void
  /** 把麦克风标成拿不到（上手时按回车才发现系统那一侧拒了） */
  micLost(kind: MicFailureKind | null): void

  askSkip(): void
  cancelSkip(): void
  /** 跳过：介绍阶段回首屏，上手阶段留在当前视频 */
  skip(): void
  /** 完成页的两个按钮 */
  finishToHome(): void
  finishStay(): void
  /**
   * 菜单栏「重新看一遍上手引导」：从介绍第 1 屏重新走一遍，用引导自己的示例视频。
   * 走完或跳过后回到原来的页面、视频和句子；用户的数据一样都不动（见 ReplayOrigin）。
   * 引导已经在走的时候不响应。
   */
  replay(): Promise<void>
}

let commandId = 0
/** 试音开着的那支麦克风。离开「允许之后」那一屏就关掉 */
let micTest: MicTest | null = null
/** 示例视频是不是引导自己加进视频库的（引导开始前库里没有它） */
let sampleAddedByGuide = false
/** 重看引导时记下的原处；第一次启动的引导是 null */
let origin: ReplayOrigin | null = null
/** 系统那一侧已经给过麦克风权限（只在重看时问，见 replay） */
let micGranted = false
/** replay 里有几步要等 IPC，这段时间里再点一次菜单不能再进一遍 */
let replayStarting = false

/** 结束录音之后，最后一段的编码和写盘还要几百毫秒；对账录音前等它落定 */
const SAVE_SETTLE_MS = 1000

/** 试音此刻的音量（0～1）。没在试音时是 0 */
export function micTestLevel(): number {
  return micTest?.level() ?? 0
}

function closeMicTest(): void {
  micTest?.stop()
  micTest = null
}

function markDone(): void {
  void window.api.completeOnboarding().catch((e) => {
    console.warn('[onboarding] 没能记下"引导已完成"，下次启动还会出现：', e)
  })
}

/**
 * 回首屏时把示例视频从「最近练过」里拿掉——**只在它是引导自己加进去的、而且用户没练过它时**。
 * 否则用户跳过介绍之后，首屏会列着一个他从没打开过的视频。
 * 字幕还在路上时不删：主进程抓完还会把它写回库里，删了也白删。
 */
async function forgetUnusedSample(): Promise<void> {
  if (!sampleAddedByGuide) return
  sampleAddedByGuide = false
  if (useCaptionsStore.getState().status === 'loading') return
  try {
    await window.api.removeVideos([GUIDE_VIDEO_ID])
    await useVideosStore.getState().load()
  } catch (e) {
    console.warn('[onboarding] 没能把示例视频从视频库里拿掉：', e)
  }
}

/**
 * 重看结束后把示例视频收拾干净，让用户的数据和重看之前一样。
 *
 * 先等最后一段录音交完，再收起录音的沙盒：引导里录的那几句只在内存里，收起就没了，
 * 不会晚一步落到示例视频真的录音上（用户自己录过的那几句原样留着）。
 *
 * 示例视频是这一趟才进库的：整个拿掉，再抹掉库里"这一趟加的"那一行。字幕要是还在路上，
 * 主进程抓完会把它写回库里，所以等视频库下一次刷新时看到它再删一次，那一行也等到那时才抹。
 */
async function cleanUpAfterReplay(o: ReplayOrigin, samplePending: boolean): Promise<void> {
  await new Promise((r) => setTimeout(r, SAVE_SETTLE_MS))
  useRecordingStore.getState().sandbox(null)
  if (!o.addedSample) return
  const unmark = () =>
    window.api.markReplaySample(false).catch((e) => {
      console.warn('[onboarding] 没能抹掉"示例视频是重看时加的"那一行：', e)
    })
  const removeSample = async () => {
    await window.api.removeVideos([GUIDE_VIDEO_ID])
    await useVideosStore.getState().load()
  }
  try {
    await removeSample()
    if (!samplePending) {
      await unmark()
      return
    }
    let timer: ReturnType<typeof setTimeout> | null = null
    const off = useVideosStore.subscribe((v) => {
      if (!v.items.some((x) => x.videoId === GUIDE_VIDEO_ID)) return
      off()
      if (timer) clearTimeout(timer)
      // 这期间用户自己打开了这个视频（它也在「从这些开始」里）：那是他的了，不删
      const mine = usePlayerStore.getState().videoId === GUIDE_VIDEO_ID
      void (mine ? Promise.resolve() : removeSample()).finally(unmark)
    })
    // 两分钟还没回来的字幕就不会再回来了（抓字幕自己的超时比这短）
    timer = setTimeout(() => {
      off()
      void unmark()
    }, 120_000)
  } catch (e) {
    console.warn('[onboarding] 重看引导之后没能把示例视频收拾干净：', e)
  }
}

export const useOnboardingStore = create<OnboardingState>((set, get) => {
  const send = (cmd: { kind: 'open'; url: string; resume?: ResumePoint } | { kind: 'home' }) =>
    set({ command: { ...cmd, id: ++commandId } as OnboardingCommand })

  /** 开始在后台准备示例视频（加载它，顺带看它原来在不在视频库里） */
  const loadSample = () => {
    // 没有网：视频和字幕都拿不到，不白等
    if (!navigator.onLine) {
      set({ sample: 'failed' })
      return
    }
    void window.api
      .listVideos()
      .then((list) => {
        sampleAddedByGuide = !list.some((v) => v.videoId === GUIDE_VIDEO_ID)
      })
      .catch(() => {})
    send({ kind: 'open', url: GUIDE_VIDEO_URL })
  }

  /**
   * 重看结束（走完、跳过、示例视频准备不了，哪条路都一样）：回到原来的页面、视频和句子。
   * 不往首屏去，也不留在示例视频上——用户是从别处临时过来看一眼的。
   */
  const endReplay = (o: ReplayOrigin) => {
    closeMicTest()
    origin = null
    sampleAddedByGuide = false
    micGranted = false
    const samplePending = get().sample === 'pending'
    set({ stage: 'off', confirming: false, asking: false, replaying: false })
    // 引导里正在录的那一句就地结束（只进内存的沙盒，见 cleanUpAfterReplay）
    usePlayerStore.getState().recordStop()
    // 换回用户自己的播放选项，要在打开原来的视频之前：加载时按它设速度
    usePlayerStore.getState().holdGuidePlayOptions(false)
    useUiStore.getState().setPage(o.page)
    if (o.video) send({ kind: 'open', url: o.video.url, resume: o.video.resume })
    else send({ kind: 'home' })
    if (o.studyRunning) void useStudyStore.getState().start()
    useTipsStore.getState().setFreeze(false)
    void cleanUpAfterReplay(o, samplePending)
  }

  /**
   * 示例视频要登录才放得了：结束引导，但**留在示例视频上**（不回首屏）。
   * 播放页这时显示着"YouTube 要求先登录"和「登录 YouTube」按钮；登录窗口关掉后视频会重新加载，
   * 用户接着就能在这个视频上练。算走完了引导（和「跳过」在上手阶段留在当前视频是一个做法）。
   * 重看引导时不走这里：重看结束一律回到原来的页面和视频（endReplay）。
   */
  const endOnSample = () => {
    closeMicTest()
    markDone()
    // 人留在这个视频上了：它是用户的，不再当成"引导临时加的"去删
    sampleAddedByGuide = false
    set({ stage: 'off', confirming: false, asking: false })
  }

  /** 结束引导、回首屏（跳过介绍、示例视频准备不了） */
  const endToHome = () => {
    if (origin) {
      endReplay(origin)
      return
    }
    closeMicTest()
    markDone()
    const forget = forgetUnusedSample()
    set({ stage: 'off', confirming: false, asking: false })
    send({ kind: 'home' })
    void forget
  }

  return {
    // 旗标来自主进程读的库，第一帧就准（见 preload 的 firstRun）
    stage: window.api.firstRun ? 'intro' : 'off',
    step: 'listen',
    sample: 'pending',
    sampleSignIn: false,
    mic: 'unknown',
    micFailure: null,
    asking: false,
    confirming: false,
    command: null,
    replaying: false,

    begin() {
      if (get().stage !== 'intro' || get().command) return
      loadSample()
    },

    async next() {
      if (get().stage !== 'intro' || get().asking) return
      if (!micGranted) {
        set({ stage: 'mic' })
        return
      }
      /*
        重看、而且系统那一侧早就给过权限：不再让人点一次「允许」，直接是「可以用了」那一屏。
        开试音不会弹授权框（已经授权过），开不起来（设备拔了）就照实落到「没有麦克风」那一屏。
      */
      set({ asking: true })
      try {
        const handle = await openMicTest()
        if (get().stage !== 'intro') {
          handle.stop()
          return
        }
        micTest = handle
        set({ stage: 'mic-ok', mic: 'granted', micFailure: null, asking: false })
      } catch (e) {
        if (get().stage !== 'intro') return
        const kind = e instanceof MicUnavailable ? e.kind : 'init'
        set({ stage: 'mic-no', mic: 'unavailable', micFailure: kind, asking: false })
      }
    },

    async askMic() {
      if (get().stage !== 'mic' || get().asking) return
      set({ asking: true })
      try {
        const handle = await openMicTest()
        // 等授权框的这段时间里用户可能已经跳过了
        if (get().stage !== 'mic') {
          handle.stop()
          return
        }
        micTest = handle
        set({ stage: 'mic-ok', mic: 'granted', micFailure: null, asking: false })
      } catch (e) {
        if (get().stage !== 'mic') return
        const kind = e instanceof MicUnavailable ? e.kind : 'init'
        set({ stage: 'mic-no', mic: 'unavailable', micFailure: kind, asking: false })
      }
    },

    micLater() {
      if (get().stage !== 'mic') return
      set({ mic: 'later' })
      get().enterGuide()
    },

    enterGuide() {
      const s = get()
      if (s.stage === 'off' || s.stage === 'guide') return
      closeMicTest()
      if (s.sample === 'failed') {
        if (s.sampleSignIn && !origin) endOnSample()
        else endToHome()
        return
      }
      // 上手从"第 1 句、还没开始播"起步。介绍期间视频一直压在下面没动过，这里只把步骤归位
      set({ stage: 'guide', step: 'listen', asking: false, confirming: false })
    },

    setStep(step) {
      if (get().stage !== 'guide' || get().step === step) return
      // 走到完成页就算走完了：这时候退出应用，下次也不该再出引导
      if (step === 'finish') markDone()
      set({ step })
    },

    sampleReady() {
      if (get().sample === 'pending') set({ sample: 'ready' })
    },

    sampleFailed(reason) {
      const s = get()
      if (s.stage === 'off' || s.sample === 'failed') return
      const signIn = reason === 'sign-in'
      set({ sample: 'failed', sampleSignIn: signIn })
      if (s.stage === 'guide') {
        if (s.step === 'finish') return
        // 要登录：留在示例视频上，让提示和「登录 YouTube」按钮露出来（见 sampleSignIn）
        if (signIn && !origin) endOnSample()
        // 别的原因：不卡住用户，直接进首屏（用到时的提示会接着教）
        else endToHome()
        return
      }
      // 还在介绍、而且是要登录：视频留在下面，介绍看完时停在它上面（enterGuide → endOnSample）
      if (signIn && !origin) return
      // 还在介绍：把压在下面的播放视图收掉，介绍照常看完
      void forgetUnusedSample()
      send({ kind: 'home' })
    },

    micLost(kind) {
      set({ mic: 'unavailable', micFailure: kind })
    },

    askSkip() {
      const s = get()
      if (s.stage === 'off' || (s.stage === 'guide' && s.step === 'finish')) return
      set({ confirming: true })
    },

    cancelSkip() {
      set({ confirming: false })
    },

    skip() {
      const s = get()
      if (s.stage === 'off') return
      if (origin) {
        endReplay(origin)
        return
      }
      if (s.stage === 'guide') {
        // 人已经在真实的跟读界面上了：留在这儿，想换视频有「换一个视频」
        markDone()
        sampleAddedByGuide = false
        set({ stage: 'off', confirming: false })
        return
      }
      endToHome()
    },

    finishToHome() {
      if (get().stage !== 'guide') return
      if (origin) {
        endReplay(origin)
        return
      }
      sampleAddedByGuide = false
      set({ stage: 'off' })
      send({ kind: 'home' })
    },

    finishStay() {
      if (get().stage !== 'guide') return
      if (origin) {
        endReplay(origin)
        return
      }
      sampleAddedByGuide = false
      set({ stage: 'off' })
    },

    async replay() {
      if (get().stage !== 'off' || replayStarting) return
      replayStarting = true
      try {
        // 正在录的那一句就地结束并保存（存在原来的视频名下，要在换视频之前）
        const player = usePlayerStore.getState()
        const wasRecording = player.rec.phase !== 'idle'
        player.recordStop()
        player.recordStopReview()

        const video = player.videoId
          ? {
              url: `https://www.youtube.com/watch?v=${player.videoId}`,
              resume: { index: player.shadowIndex, ms: player.currentMs, paused: player.pausedForShadow },
            }
          : null

        // 引导里播的那几句不算学习时长：先停表（停的那一下把已经走的时间照常记下），结束后照原样
        const study = useStudyStore.getState()
        const studyRunning = study.timer.running
        if (studyRunning) await study.pause()

        const [library, access] = await Promise.all([
          window.api.listVideos().catch(() => null),
          window.api.micAccess().catch(() => 'not-determined' as const),
          // 刚才那一句的最后一段还要几百毫秒才落盘；要是正好录的就是示例视频，得在沙盒收进来之前落定
          wasRecording ? new Promise((r) => setTimeout(r, SAVE_SETTLE_MS)) : null,
        ])
        // 等 IPC 的这段时间里也可能有别的东西把引导打开了（理论上没有，防一手）
        if (get().stage !== 'off') {
          if (studyRunning) void useStudyStore.getState().start()
          return
        }

        const addedSample = library !== null && !library.some((v) => v.videoId === GUIDE_VIDEO_ID)
        origin = { page: useUiStore.getState().page, video, studyRunning, addedSample }
        micGranted = access === 'granted'
        sampleAddedByGuide = addedSample
        // 半路关窗口时主进程靠这一行把示例视频拿掉（见 ReplayOrigin）。记不下也照常重看
        if (addedSample) void window.api.markReplaySample(true).catch(() => {})
        // 引导里录的只进内存，不覆盖用户在示例视频上自己录过的那几句
        useRecordingStore.getState().sandbox(GUIDE_VIDEO_ID)
        // 引导要句末停下才往下走：借默认的播放选项，用户关了「每句播完停下」也不会卡在第一步
        usePlayerStore.getState().holdGuidePlayOptions(true)

        // 盖在上面的东西都收掉：介绍要盖住整个窗口，设置、查词卡片、小浮层不该留在底下
        const ui = useUiStore.getState()
        ui.closeSettings()
        ui.closePopover()
        useLookupStore.getState().close()
        ui.setPage('play')
        // 引导期间用到的功能不算"用过"：看过哪几条提示要和重看之前一样
        useTipsStore.getState().setFreeze(true)

        set({
          stage: 'intro',
          step: 'listen',
          sample: 'pending',
          sampleSignIn: false,
          mic: 'unknown',
          micFailure: null,
          asking: false,
          confirming: false,
          replaying: true,
        })
        loadSample()
      } finally {
        replayStarting = false
      }
    },
  }
})

/*
  引导还在的时候，「用到时才出现的提示」先压住（不记成看过）：引导正带着用户一步步做，
  旁边再冒出一条别的提示只会抢注意力。引导一结束就放开，那两条提示照常等自己的时机。
*/
useTipsStore.getState().setHold(useOnboardingStore.getState().stage !== 'off')
useOnboardingStore.subscribe((s, prev) => {
  if ((s.stage === 'off') !== (prev.stage === 'off')) useTipsStore.getState().setHold(s.stage !== 'off')
})
