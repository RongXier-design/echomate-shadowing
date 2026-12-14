import { useCallback, useEffect, useRef, useState } from 'react'
import { DictSearch } from '../components/DictSearch'
import { LookupCard } from '../components/LookupCard'
import { PlayCover } from '../components/PlayCover'
import { GuideLoading } from '../onboarding/GuideBanner'
import { useOnboardingStore } from '../onboarding/store'
import { onboardingBlocksKey } from '../onboarding/useGuide'
import { ShadowControls } from '../components/ShadowControls'
import { SelfCheck } from '../components/SelfCheck'
import { StarterVideos } from '../components/StarterVideos'
import { TranscriptPanel } from '../components/TranscriptPanel'
import { RecentVideos } from '../components/VideoLibrary'
import { isKeyboardFocused } from '../hooks/focusModality'
import { createKeyEcho } from '../hooks/motion'
import { findUnitByText } from '@shared/transcript'
import { parseVideoId } from '@shared/youtube'
import { useCaptionsStore } from '../store/captions'
import { useLookupStore } from '../store/lookup'
import { useMaskStore } from '../store/mask'
import { playerFound, usePlayerStore } from '../store/player'
import { useUiStore } from '../store/ui'
import { useVideosStore } from '../store/videos'
import { useVocabStore } from '../store/vocab'

/**
 * 两个链接是不是同一个视频。按视频 id 比（`watch?v=` / `youtu.be/` / 带 `&t=` 都算同一个）；
 * 解析不出 id 的就比去掉首尾空白后的原文——那种链接主进程会直接回 BAD_URL，重复了也不联网。
 */
function sameVideo(a: string, b: string): boolean {
  const idA = parseVideoId(a)
  const idB = parseVideoId(b)
  if (idA && idB) return idA === idB
  return a.trim() === b.trim()
}

export function PlayPage() {
  const [url, setUrl] = useState('')
  const [checkDone, setCheckDone] = useState(false)
  const stageRef = useRef<HTMLDivElement>(null)
  const urlRef = useRef<HTMLInputElement>(null)
  const pageRef = useRef<HTMLElement>(null)

  const videoId = usePlayerStore((s) => s.videoId)
  const status = usePlayerStore((s) => s.status)
  const currentMs = usePlayerStore((s) => s.currentMs)
  const error = usePlayerStore((s) => s.error)
  const signInNeeded = usePlayerStore((s) => s.signInNeeded)
  const load = usePlayerStore((s) => s.load)
  const teardown = usePlayerStore((s) => s.teardown)
  const fetchCaptions = useCaptionsStore((s) => s.fetch)

  // 生词本点「回到原句」时留下的便条（见 store/vocab 的 JumpTarget）
  const jump = useVocabStore((s) => s.jump)
  const clearJump = useVocabStore((s) => s.clearJump)
  const units = useCaptionsStore((s) => s.units)
  const captionsStatus = useCaptionsStore((s) => s.status)

  const loadShadowConfig = usePlayerStore((s) => s.loadShadowConfig)
  const loadMaskConfig = useMaskStore((s) => s.load)

  useEffect(() => teardown, [teardown])

  // 存好的遮盖模式与比例要在第一帧字幕出来之前就位，
  // 否则用户上次选的「始终遮盖」会先闪一下完整字幕再盖上
  useEffect(() => {
    void loadMaskConfig()
  }, [loadMaskConfig])

  // 存好的跟读配置（录音上限 + 断句指纹）要在第一次录音之前就位。
  // **只读配置，不碰麦克风**——权限弹窗必须由用户按「开始录音」触发，
  // 不能应用一起来就弹。它顺带读一次录音占用（§6.7 启动时的那次判定）。
  useEffect(() => {
    void loadShadowConfig()
  }, [loadShadowConfig])

  /**
   * **加载一个视频的唯一入口。** 首屏的「加载」、「最近练过」里点标题、
   * 「从这些开始」的卡片、生词本「回到原句」四条路全走它。
   *
   * 为什么非得是一个函数：跟读状态的重置全由 `load()` 内部负责
   * （销毁旧 adapter、停 ticker、清 shadowIndex / pausedForShadow / stickyUnit、停掉回听）。
   * 各写一套的话迟早变成"从首屏换视频好好的、从「回到原句」换就残留上一句的跟读状态"——
   * 而那种不一致很难看出原因。
   *
   * 播放和抓字幕并行：即使视频禁止嵌入播放，字幕照样能抓到。
   */
  const openVideo = useCallback(
    async (target: string) => {
      /*
        加载中再点同一个视频 → **直接忽略**（v2.1-M7-5b，BACKLOG #77）。

        M7-7 真机上 Xixi 在等 yt-dlp 下载时点了两次「加载」，vlog 被抓了两遍——
        每多一次就是多一簇 YouTube 请求（协作规则 2 的 429 风险），播放器也被重建一次。
        放在这里而不是按钮上：URL 栏（按钮 / 回车）、视频库、「回到原句」三个入口一处管住，
        界面一点不变。不用"加载中禁用按钮"：那样 A 慢的时候就打不开 B 了。

        只在**同一个视频、而且字幕正在加载**时生效；加载完再点照旧重新打开。代价三条：
          ① 同一个视频卡住时（yt-dlp 最长 120 秒超时）要等它结束才能再点；
          ② 加载中再贴同一个视频带 `&t=30` 的链接会被忽略（起始时间丢掉）；
          ③ 「A → B → 马上又回 A」时，A 的第一个请求可能还在主进程里，会再抓一次——
             这里只管连点，不管这种情况。
      */
      const cur = useCaptionsStore.getState()
      if (cur.status === 'loading' && sameVideo(cur.url, target)) return

      setUrl(target)
      // 上一个视频上开着的查词卡片不带到新视频上（它贴着的那一句已经不存在了）
      useLookupStore.getState().close()
      // 「遮盖选项」「播放选项」浮层同理：换了视频就收起
      useUiStore.getState().closePopover()
      const loaded = stageRef.current ? load(target, stageRef.current) : Promise.resolve()
      await fetchCaptions(target)
      // §4A.3 的第二个刷新时机：加载完一个视频。放在 await 之后，
      // 否则读到的 last_opened_at 还是上一次的，列表顺序会慢一拍
      await useVideosStore.getState().load()
      // 播放器也就绪了才算打开完：回到原来位置（见下面引导的便条）要往播放器里 seek
      await loaded
    },
    [load, fetchCaptions],
  )

  /**
   * 「登录 YouTube」的窗口关了（登录完自动关的，或者用户自己关的）：**只重建播放器**，重新加载当前视频。
   *
   * 只在播放器报的正是"要求先登录"那个错误时做：放得好好的视频（比如从菜单栏登录的）不该被打断；
   * 别的错误（比如粘了一个不像 YouTube 的链接）登录也帮不上，重新加载反而会把那句提示冲掉。
   * 字幕不重抓——它不走嵌入播放器，登录与否和它无关；`load()` 会把跟读的句子边界清空，
   * 字幕已经在手上的话原样推回去，和 `openVideo` 里"播放器、字幕各自就位"是同一个结果。
   */
  useEffect(
    () =>
      window.api.onYouTubeLoginClosed(() => {
        const p = usePlayerStore.getState()
        const stage = stageRef.current
        if (!p.videoId || p.status !== 'error' || !p.signInNeeded || !stage) return
        const caps = useCaptionsStore.getState()
        const target = sameVideo(caps.url, `https://www.youtube.com/watch?v=${p.videoId}`)
          ? caps.url
          : `https://www.youtube.com/watch?v=${p.videoId}`
        const loaded = load(target, stage)
        if (caps.status === 'ready' && caps.videoId === p.videoId && caps.units.length > 0) {
          usePlayerStore.getState().setUnits(caps.units)
        }
        void loaded
      }),
    [load],
  )

  /**
   * 回到首屏：停播、清空全文和 URL 栏。
   * 调用方是「换一个视频」（字幕栏的头、以及字幕还没好时的那一栏）。
   *
   * **不销毁任何已缓存的东西**：字幕缓存、录音、生词都在库里原样留着，
   * 回头从「最近练过」点开还是秒开。收掉的只是屏幕上这一个播放器。
   */
  const resetToIdle = useCallback(() => {
    usePlayerStore.getState().teardown()
    useCaptionsStore.getState().reset()
    useLookupStore.getState().close()
    useUiStore.getState().closePopover()
    setUrl('')
  }, [])

  /**
   * 首次启动引导留下的便条：加载示例视频、或者回首屏。
   * 从菜单重看引导结束时，也用它回到原来的视频，并停回原来读到的那一句（`resume`）。
   * 引导不自己碰播放器——加载视频只有上面 `openVideo` 这一个入口。
   */
  const guideCommand = useOnboardingStore((s) => s.command)
  useEffect(() => {
    if (!guideCommand) return
    if (guideCommand.kind === 'home') {
      resetToIdle()
      return
    }
    const { url, resume } = guideCommand
    void openVideo(url).then(() => {
      if (!resume) return
      // 等的这段时间里人可能已经换了视频，或者字幕没抓到：那就不去挪位置
      const p = usePlayerStore.getState()
      if (p.videoId !== parseVideoId(url) || useCaptionsStore.getState().status !== 'ready') return
      p.resumeAt(resume)
    })
  }, [guideCommand, openVideo, resetToIdle])

  /**
   * 「回到原句」第一步：把目标视频加载起来。
   *
   * 已经在放这个视频就什么都不做——重新 load 会把播放器整个重建，
   * 从生词本跳回自己正在看的那一句反而先黑一下屏。
   */
  useEffect(() => {
    if (!jump) return
    const target = `https://www.youtube.com/watch?v=${jump.videoId}`
    if (usePlayerStore.getState().videoId === jump.videoId) {
      setUrl(target)
      return
    }
    void openVideo(target)
  }, [jump, openVideo])

  /**
   * 第二步：字幕就绪后再定位到那一句。
   *
   * 必须等字幕——点的那一刻 units 基本必然是空的（字幕是异步抓的），
   * 这时候去找只会找不到，然后默默跳到开头。
   */
  useEffect(() => {
    if (!jump || captionsStatus !== 'ready') return

    const index = findUnitByText(units, jump.needle)
    // 找不到也要把便条撕掉，否则它会一直挂在那儿，
    // 下次换个视频时又被这段逻辑重新消费一遍。
    if (index >= 0) usePlayerStore.getState().playUnit(index)
    clearJump()
  }, [jump, captionsStatus, units, clearJump])

  /**
   * 快捷键（v2.2，评估报告 C2）。跟读时手不用离开键盘，键位就写在对应的按钮上：
   *
   *   Space 继续 · ↓ 重复本句 · ← / → 上一句 / 下一句 · ↩ 开始 / 结束录音 ·
   *   L 听我的 · O 原声接我的 · M 切换遮盖
   *
   * R（重复本句）和 C（原声接我的）是改键之前的老键位：按钮上不再标，按了仍然有效，
   * 免得用惯了的人突然按不动。↓ 被用掉之后不再滚页面（下面统一 preventDefault）；↑ 不动。
   *
   * 字幕还没好时只有空格：普通的播放 / 暂停（和点视频上的播放键是一回事）。
   *
   * 四种情况下**不插手**：
   *   · 在输入框里打字（URL 栏、手动查词、设置页的各种输入）；
   *   · 带着 ⌘ / Ctrl / Alt 的组合键（⌘R 是刷新、⌘C 是复制，不是我们的）；
   *   · 这一页没在显示（切到了生词本 / 复习）、设置或「今日已练」浮层开着、或者有确认弹窗开着；
   *   · **用键盘**走到某个按钮上（Tab）之后按的空格 / 回车——那是在按那个按钮。
   *     鼠标点过的按钮不算：刚点过「继续」或某一句的重播，焦点还留在那个按钮上，
   *     这时按空格要的是"继续"，而不是把那个按钮再按一次
   *     （不处理的话会一次走两句，或者把刚听完的那一句又重播一遍）。
   *     怎么分辨这两种焦点见 hooks/focusModality.ts。
   *
   * 按住不放（系统的按键重复）只算一次：一次按键是一个动作。不拦的话，按住回车
   * 麦克风会反复开关，按住空格会一句没听就一路跳下去。
   */
  useEffect(() => {
    /*
      按键回声：键位印在按钮上，按了键这个按钮回应一下（见 hooks/motion 的 createKeyEcho）。
      只给按了之后自己外观不变的按钮——「继续」和录音键按下去本来就换主次、变红，不加。
    */
    const keyEcho = createKeyEcho()
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.isComposing) return

      const el = document.activeElement as HTMLElement | null
      if (
        el instanceof HTMLInputElement ||
        el instanceof HTMLTextAreaElement ||
        el instanceof HTMLSelectElement ||
        el?.isContentEditable
      ) {
        return
      }

      const page = pageRef.current
      if (!page || page.offsetParent === null) return
      // 设置浮层开着：键是给浮层里的控件用的，不能让底下的视频跟着动
      if (useUiStore.getState().settingsOpen) return
      // 「今日已练」浮层（连同里面的清零确认）同理：R、方向键不该隔着它去动视频
      if (document.querySelector('.modal-backdrop, [data-testid="today-panel"]')) return
      // 首次启动引导：介绍盖着界面时一个键都不收；上手时只收这一步要按的那个键
      if (onboardingBlocksKey(e.code)) return

      const s = usePlayerStore.getState()
      if (!s.videoId) return

      const onButton = el != null && el.matches('button, a[href], [role="button"]')
      const keyboardFocused = onButton && isKeyboardFocused(el)
      const shadowing = s.units.length > 0

      /** @param echo 这个键印在哪个按钮上（它的 data-testid）。给了就让那个按钮回应一下 */
      const run = (fn: () => void, echo?: string) => {
        e.preventDefault()
        // 按住不放的重复：键照样吃掉（不让空格滚页面），动作不再做
        if (e.repeat) return
        // 焦点留在鼠标点过的按钮上：把它放掉，不然空格松开时浏览器还会再"点"它一次。
        // 用键盘走到的按钮不放：放掉的话焦点环就没了，人不知道自己停在哪
        if (onButton && !keyboardFocused) el.blur()
        // 回声在动作之前、同一帧：按钮是不是按不了（disabled / inert）要按按键这一刻的样子判。
        // 用 Tab 停在别的按钮上时不亮：那时焦点环在别处，再亮一个会让人分不清键落在了哪
        if (echo && !keyboardFocused) {
          keyEcho.echo(page.querySelector<HTMLButtonElement>(`[data-testid="${echo}"]`))
        }
        fn()
      }

      if (e.code === 'Space') {
        if (keyboardFocused) return
        run(() => (shadowing ? s.shadowContinue() : s.toggle()))
        return
      }
      if (!shadowing) return

      switch (e.code) {
        case 'Escape':
          // 查词卡片开着：Esc 关掉它（卡片在字幕流里，不抢焦点，所以由这里统一收）
          // 「遮盖选项」「播放选项」浮层开着时 Esc 是关浮层的：浮层自己听，并且不让这一下传到这里
          if (useLookupStore.getState().status !== 'idle') run(useLookupStore.getState().close)
          break
        case 'Enter':
        case 'NumpadEnter':
          if (keyboardFocused) return
          run(s.recordToggle)
          break
        case 'ArrowDown':
        case 'KeyR':
          run(s.shadowRepeat, 'shadow-repeat')
          break
        case 'ArrowLeft':
          run(s.shadowPrev, 'shadow-prev')
          break
        case 'ArrowRight':
          run(s.shadowNext, 'shadow-next')
          break
        case 'KeyL':
          run(() => void s.recordListen(), 'record-listen')
          break
        case 'KeyO':
        case 'KeyC':
          run(() => void s.recordCompare(), 'record-compare')
          break
        case 'KeyM':
          run(() => void useMaskStore.getState().toggle())
          break
      }
    }
    // 窗口失焦、页面卸载时把亮着的那个熄掉：定时器没跑完的话它会一直灰着
    const onBlur = () => keyEcho.clear()
    window.addEventListener('keydown', onKey)
    window.addEventListener('blur', onBlur)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('blur', onBlur)
      keyEcho.clear()
    }
  }, [])

  /**
   * 点过视频之后把键盘焦点要回来。
   *
   * 视频是一个 YouTube 的 iframe。用鼠标点它（播放键、进度条、画面本身）之后，
   * 键盘焦点就进了 iframe——那是另一个文档，上面那些快捷键一个都收不到，
   * 而播放器自己的键盘控制又是关着的（disablekb），于是按什么都没反应。
   *
   * iframe 拿走焦点时，外层窗口会收到一次 blur，而 `document.activeElement` 就是那个 iframe。
   * 认出这种情况后把焦点还给页面。两个时机：
   *   · blur 之后紧接着（只让出这一轮事件，等按下那一下在 iframe 里落定。
   *     不能等久：点完视频马上按空格是很自然的动作）；
   *   · 鼠标回到 iframe 外面的时候（只有落在我们自己文档上的鼠标事件才到得了这里）。
   *     这是兜底：窗口本身不在前台时点进 iframe，外层收不到 blur。
   * 鼠标操作不受影响：点原生控件、拖进度条靠的是鼠标事件，不需要键盘焦点。
   */
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null
    const reclaim = () => {
      const el = document.activeElement
      if (!(el instanceof HTMLIFrameElement) || !stageRef.current?.contains(el)) return
      el.blur()
      window.focus()
    }
    const onBlur = () => {
      if (timer) clearTimeout(timer)
      timer = setTimeout(reclaim, 50)
    }
    window.addEventListener('blur', onBlur)
    document.addEventListener('pointermove', reclaim)
    return () => {
      if (timer) clearTimeout(timer)
      window.removeEventListener('blur', onBlur)
      document.removeEventListener('pointermove', reclaim)
    }
  }, [])

  const submit = (e: React.FormEvent) => {
    e.preventDefault()
    void openVideo(url)
  }

  const onCheckReady = useCallback(() => setCheckDone(true), [])

  /**
   * 首屏一出来，光标就落在链接输入框里（评估报告 A2）：这一屏要做的只有一件事——贴链接。
   * 回到首屏（「换一个视频」）时同样落回去。
   */
  const atHome = videoId === null
  useEffect(() => {
    if (atHome) urlRef.current?.focus()
  }, [atHome])

  const captionsReady = captionsStatus === 'ready' && units.length > 0
  // 和右栏「找到视频」打勾是同一条判据
  const playerReady = usePlayerStore(playerFound)

  return (
    <main
      ref={pageRef}
      className="page play-page"
      data-testid="play-page"
      data-ready={checkDone}
      data-view={atHome ? 'home' : captionsReady ? 'shadow' : 'loading'}
    >
      {/*
        「跟读」页有两个视图（v2.2）：**首屏**和**播放视图**。

        原来是三列常驻（视频库 / 视频 / 字幕），没加载视频时三列各自画一个空状态。
        现在没视频时整页只回答一个问题——"练哪个"：贴链接、接着练上次的、或者挑一个推荐的。

        ⚠️ 两个视图**都一直挂着**，用 `hidden` 切换，不用条件渲染：
          · 播放器的挂载点在播放视图里，`load()` 被调用的那一刻它必须已经在 DOM 里；
          · 首屏的输入框、最近练过的列表切回来时不该重新挂载一遍。
      */}
      <div className="ep-home" data-testid="home" hidden={!atHome}>
        <div className="ep-home-top">
          <section className="ep-start" aria-label="开始">
            <span className="ep-label ep-start-label" data-testid="start-label">
              开始
            </span>
            <h1 className="ep-start-title" data-testid="hero">
              贴一个 YouTube 链接，开始跟读
            </h1>
            {/*
              第二句是在回答"去哪找合适的视频"：人工字幕的视频断句才准，
              而这件事要等加载完才看得出来，所以提前说。
            */}
            <p className="ep-start-lead">
              选有人工字幕的视频，句子切得更准。在 YouTube 搜索结果的「筛选」里勾选「字幕」就能找到。
            </p>
            <form className="ep-url" onSubmit={submit}>
              <input
                ref={urlRef}
                type="text"
                className="ep-url-input"
                data-testid="url-input"
                placeholder="https://www.youtube.com/watch?v=..."
                aria-label="YouTube 链接"
                value={url}
                onChange={(e) => setUrl(e.target.value)}
              />
              {/* 这一屏唯一的主要按钮 */}
              <button
                type="submit"
                className="ep-btn primary ep-url-go"
                data-testid="load-button"
                disabled={url.trim() === ''}
              >
                加载
              </button>
            </form>
            {/* 链接不像 YouTube 的：视频没加载起来，人还在首屏，所以错误也说在这儿 */}
            {atHome && error && (
              <p className="alert" data-testid="player-error" role="alert">
                {error}
              </p>
            )}
          </section>

          <RecentVideos onOpen={(target) => void openVideo(target)} atHome={atHome} />
        </div>

        <StarterVideos onOpen={(target) => void openVideo(target)} />

        {/*
          自检条在首屏最底下——它是排查用的，不进设计稿的视觉范围，
          但**必须留在 DOM 里**（skeleton.spec 有三条用例盯着它）。打包版里它是藏着的。
          放在首屏而不是整页底部：播放视图要把高度全留给视频和跟读控制。
        */}
        <SelfCheck onReady={onCheckReady} />
      </div>

      <div className="ep-play" data-testid="play-body" hidden={atHome}>
        <div className="ep-play-main" data-testid="play-main">
          {!atHome && error && (
            <div className="alert ep-player-alert" data-testid="player-error" role="alert">
              <p>{error}</p>
              {/* YouTube 要求先登录（多半是要确认不是机器人）：登录之后嵌入播放器带上登录状态就能放（窗口关掉时自动重新加载） */}
              {signInNeeded && (
                <button
                  type="button"
                  className="ep-btn"
                  data-testid="youtube-sign-in"
                  onClick={() => void window.api.openYouTubeLogin()}
                >
                  登录 YouTube
                </button>
              )}
            </div>
          )}

          <section
            className="ep-stage-wrap"
            data-testid="player-status"
            data-status={status}
            data-video-id={videoId ?? ''}
            // 精确播放位置。应用不显示时间（原生控件上有），测试靠它确认"真的在走 / 真的停住了"
            data-current-ms={currentMs}
          >
            <div className="stage ep-stage" data-testid="player-stage">
              {/*
                播放器挂载点必须是 React 永远不放子节点的空节点。
                之前把适配器直接挂在 .stage 上，适配器 replaceChildren 抹掉了
                React 渲染的占位 <p>，React 再去移除它就抛 removeChild 把整页搞崩。
                命令式 DOM 和 React 不能共管同一个父节点。
              */}
              <div className="mount" ref={stageRef} />
            </div>
            {/*
              还没开始播时盖住 YouTube 自己的播放键，换成我们的说法（见 PlayCover）。
              放在 .ep-stage 外面：上手引导期间视频画面是锁着的（inert），封面得点得动。
            */}
            <PlayCover />
          </section>

          {/*
            视频正下方只有跟读控制（字幕就绪后才有）。播放键和进度条用的是视频上的
            YouTube 原生控件——字幕还没好时，用户就用它先看一遍。
          */}
          {captionsReady && <ShadowControls />}

          {/*
            字幕还在抓：视频下面先放一句话占住跟读控制的位置（设计稿 Loading），
            免得用户以为这一屏就长这样。只在两件事都成立时说——视频真的能播、字幕真的还在路上；
            字幕抓失败了右栏自己会说，这里不再许诺"准备好之后"。
          */}
          {/* 上手引导已经走到这儿、字幕却还没好：先说在等什么（字幕好了它长在跟读控制里） */}
          {!atHome && !captionsReady && <GuideLoading />}

          {!atHome && captionsStatus === 'loading' && playerReady && (
            <p className="ep-play-note" data-testid="loading-note">
              视频已经可以播放。字幕准备好之后，这里会出现跟读的按钮。
            </p>
          )}
        </div>

        <aside className="ep-play-side" data-testid="transcript-col">
          <TranscriptPanel onChangeVideo={resetToIdle} />
          {/*
            手动查词在字幕栏最底下、提示小字的下面（设计稿里没有单独画它，保留功能）。
            搜索框里查到的结果用同一张卡片，显示在输入框上方。
          */}
          {captionsReady && (
            <div className="ep-dock" data-testid="lookup-dock">
              <LookupCard docked />
              <DictSearch />
            </div>
          )}
        </aside>
      </div>
    </main>
  )
}
