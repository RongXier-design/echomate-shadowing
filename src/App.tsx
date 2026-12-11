import { useEffect } from 'react'
import { LiveAnnouncer } from './components/LiveAnnouncer'
import { RecordCleanupConfirm } from './components/RecordCleanupConfirm'
import { Splash } from './components/Splash'
import { SettingsDialog } from './components/settings/SettingsDialog'
import { handleMenuCommand } from './menuCommands'
import { Onboarding } from './onboarding/Onboarding'
import { usePlayerStore } from './store/player'
import { useSpeechStore } from './store/speech'
import { useUiStore, type Page } from './store/ui'
import { StudyTimer } from './components/StudyTimer'
import { PlayPage } from './pages/PlayPage'
import { ReviewPage } from './pages/ReviewPage'
import { VocabPage } from './pages/VocabPage'
import { useVocabStore } from './store/vocab'

/*
  testid 仍叫 tab-play：它指的是同一个页面，只是字从「播放」改成了「跟读」——
  这个应用的主线是影子跟读，「播放」说的是手段不是目的。
*/
const TABS: Array<{ id: Page; label: string }> = [
  { id: 'play', label: '跟读' },
  { id: 'vocab', label: '生词本' },
  { id: 'review', label: '复习' },
]

export function App() {
  // 在哪一页放在 ui store 里：菜单栏重看引导时要切过去、再切回来（见 store/ui.ts）
  const tab = useUiStore((s) => s.page)
  const setTab = useUiStore((s) => s.setPage)
  /*
    "设置浮层开没开"放在 store 里（v2.1-M2-4）：查词卡片在"没配好 AI"时
    要给一个「打开设置」按钮，而它在三层之下。见 src/store/ui.ts。
  */
  /*
    朗读的语音列表要在启动时取（`getVoices()` 第一次常常返回空，得等
    `voiceschanged`），卸载时把监听拆掉、正在念的停下。
  */
  const initSpeech = useSpeechStore((s) => s.init)
  useEffect(() => initSpeech(), [initSpeech])

  /*
    首屏（还没有视频）时导航里哪一项都不加粗：设计稿 Main 的三项都是灰字，
    「跟读」从加载画面起才是当前项。页面本身仍是这一页，所以 aria-current 不变。
  */
  const atHome = usePlayerStore((s) => s.videoId === null)
  const showSettings = useUiStore((s) => s.settingsOpen)
  const openSettings = useUiStore((s) => s.openSettings)
  const due = useVocabStore((s) => s.summary.due)
  const loadVocab = useVocabStore((s) => s.load)

  /**
   * 离开跟读画面（切到生词本 / 复习）或者设置盖上来时，正在录的那一句就地结束并保存。
   *
   * 播放页切走只是隐藏，不卸载；它的快捷键在看不见时又不收键——不在这里收尾的话，
   * 麦克风会一直开着，界面上却没有任何「正在录」，回车也停不掉它。
   * 保存而不是丢弃：和「继续」、换句是同一条规矩（见 player store 的 finishRecording）。
   */
  useEffect(() => {
    if (tab !== 'play' || showSettings) usePlayerStore.getState().recordStop()
  }, [tab, showSettings])

  /**
   * 复习角标的数字（v2-M5 §7.1 第 5 条）。
   *
   * 数字本身 M7 就有了，数据也是现成的（`review:overview` → summary.due）。
   * 这一行 `load()` 是补一个**真缺口**：在它之前，全仓库只有生词本页、
   * 复习页、设置页挂载时会调 load()。冷启动停在跟读页的话 summary.due
   * 一直是 0，数字**根本不显示**——而它存在的全部意义就是
   * "不点进去也知道今天有几条要复习"。
   *
   * 纯本地 SQLite 读，不联网、不碰 LLM，放在应用起来时跑一次是安全的。
   */
  useEffect(() => {
    void loadVocab()
  }, [loadVocab])

  // 菜单栏的「设置…」（⌘,）和「重新看一遍上手引导」：主进程只转达点了哪一项，响不响应在这边判断
  useEffect(() => window.api.onMenuCommand(handleMenuCommand), [])

  return (
    <div className="app">
      {/*
        顶栏（v2.2 报头）。两行：
          第一行三格 [今日已练 | EchoMate | 设置]，报头永远在正中；
          第二行是页面导航，居中，上面一条细线、下面一条双线。

        ⚠️ 整条顶栏是**拖动窗口的区域**（原生标题栏已经隐藏，见
        electron/main/index.ts）。里面每个可点的东西都必须 no-drag，
        规则写在 index.css 的 .topbar 那一段——漏掉一个的表现是
        "那个按钮点不动"，而且不报任何错。
      */}
      <header className="topbar" data-testid="topbar">
        <div className="topbar-row">
          {/*
            今日已练：计时、目标、打卡合并成的唯一入口（见 StudyTimer）。
            **挂在这一层**：三个页面都要看得见，而且切页时它不能重新挂载——
            重新挂载会 teardown ticker、再 load 一次，表会"卡一下"。
            左上角是 macOS 的红黄绿，这一格的左边距给它们让了位置（见 shell.css）。
          */}
          <div className="topbar-left">
            <StudyTimer />
          </div>

          {/* 报头。点它回到「跟读」页——和网站的 logo 回首页同一个习惯 */}
          <button type="button" className="brand" data-testid="app-brand" onClick={() => setTab('play')}>
            EchoMate
          </button>

          <div className="topbar-right">
            {/*
              设置是浮层：这个按钮只管打开。开着的时候它被遮罩盖住、点不到，
              关闭走浮层自己的三个入口；关掉后焦点回到这里（见 SettingsDialog）。
            */}
            <button
              type="button"
              className="topbar-link"
              data-testid="settings-open"
              data-open={showSettings}
              aria-haspopup="dialog"
              aria-expanded={showSettings}
              onClick={openSettings}
            >
              设置
            </button>
          </div>
        </div>

        <nav className="tabs" aria-label="页面" data-testid="tabs" data-active={tab}>
          {TABS.map((t) => {
            const on = tab === t.id
            const marked = on && !(t.id === 'play' && atHome)
            return (
              <button
                key={t.id}
                type="button"
                className={`tab ${marked ? 'on' : ''}`}
                data-testid={`tab-${t.id}`}
                data-active={on}
                aria-current={on ? 'page' : undefined}
                onClick={() => setTab(t.id)}
              >
                {t.label}
                {/* 到期数直接跟在字后面，纯数字——不点进去也知道今天有几条要复习 */}
                {t.id === 'review' && due > 0 && (
                  <span className="tab-due" data-testid="tab-due-count">
                    {due}
                  </span>
                )}
              </button>
            )
          })}
        </nav>
      </header>

      {/*
        顶栏以下的全部。**它是唯一的滚动容器**：
        生词本 / 复习页在这里面正常滚，而播放页撑满它的高度、
        由三列各自在内部滚（字幕列滚字幕、视频库滚列表）。
      */}
      <div className="app-body" data-testid="app-body">
        {/*
          播放页**永远挂着**，只是切走时隐藏。
          条件渲染会走 unmount → PlayPage 的清理把播放器销毁，
          于是"去生词本看一眼再回来"等于从头开始，进度、跟读位置全没了。

          生词本和复习页反过来：只在选中时挂载。这样它们的 DOM 不会在播放页
          上下文里出现（卡片正文是同一个组件、同一批 data-testid，
          两份同时在 DOM 里会让选择器变得含糊）。

          三页的显隐都**不看设置开没开**：设置是盖在上面的浮层，底下那一页原样留着。
        */}
        <div className="page-slot" hidden={tab !== 'play'}>
          <PlayPage />
        </div>
        {tab === 'vocab' && <VocabPage onJump={() => setTab('play')} onReview={() => setTab('review')} />}
        {tab === 'review' && <ReviewPage onJump={() => setTab('play')} />}
      </div>

      {/*
        设置浮层。挂在最外层、排在最后：遮罩要盖住整个窗口（包括顶栏），
        而底下三页一个都不卸载——关掉后还在原来那一页，播放器、滚动位置、复习到第几张都在。
      */}
      {showSettings && <SettingsDialog />}

      {/*
        首次启动引导。只在第一次启动时有东西：介绍那几屏盖住整个窗口，
        之后的上手引导长在真实的跟读界面里（见 src/onboarding/）。
      */}
      <Onboarding />

      {/* 「清理全部录音」的确认框。入口在跟读控制里，框要盖住整个窗口，所以挂在这一层 */}
      <RecordCleanupConfirm />

      {/* 读屏用的播报区：录音存上、收藏、复习做完时补一句话（见 store/announce） */}
      <LiveAnnouncer />

      {/* 每次启动的加载画面：盖在最上面，应用就绪就消失，最长 3 秒（见 Splash） */}
      <Splash />
    </div>
  )
}
