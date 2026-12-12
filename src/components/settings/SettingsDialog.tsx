import { useEffect, useRef } from 'react'
import { useUiStore } from '../../store/ui'
import { Icon } from '../Icon'
import { AboutMeSettings } from './AboutMeSettings'
import { AudioSettings } from './AudioSettings'
import { ExplainSettings } from './ExplainSettings'
import { GoalSettings } from './GoalSettings'
import { LlmSettings } from './LlmSettings'
import { RecordSettings } from './RecordSettings'
import { ReviewSettings } from './ReviewSettings'
import { SegmentSettings } from './SegmentSettings'

/** 浮层里 Tab 能走到的东西。禁用的、`tabindex="-1"` 的不算 */
const FOCUSABLE =
  'button:not(:disabled), a[href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])'

/**
 * 设置浮层（Settings.dc.html）。盖在当前页面上的模态面板，**不是页面**：
 * 没有顶栏、没有「返回跟读」，从哪一页打开，关掉后还在哪一页。
 *
 * 关闭有三个入口：右上角的关闭按钮、Esc、点面板外面的遮罩。
 *
 * 焦点（模态对话框的三条规矩）：
 *   · 打开时焦点进面板——落在面板本身而不是关闭按钮上，免得顺手一个回车就把它关了；
 *   · Tab / Shift+Tab 只在面板里转圈，走不到被遮住的页面上；
 *   · 关闭后焦点回到打开它的那个按钮（顶栏的「设置」或查词卡片里的「打开设置」）。
 *
 * 分三组，按"离跟读多近"排：跟读 → 查词与 AI → 复习与目标。原来 LLM 供应商排在最前，
 * 而它只是 AI 讲解和补标点要用的东西——不配置也能跟读、查词典、录音、复习。
 *
 * 每一行各认各的通道和 store，互相之间不传 props：
 *   · RecordSettings   shadow:getConfig 的 record + recording:usage / clear
 *   · SegmentSettings  shadow:getConfig 的 pauseMs
 *   · LlmSettings      settings:get / settings:save（服务商 + key）
 *   · AboutMeSettings  lookup:aboutMe:get / set
 *   · ExplainSettings  explain:count / explain:clear
 *   · AudioSettings    只读系统语音
 *   · ReviewSettings   review:getConfig
 *   · GoalSettings     study:setGoal / study:setBeep
 *
 * 「跟读录音」的开关在 v2.2 取消了：录音改成跟读时手动开始和结束。
 * 「自动跟读」v2.2 去掉、v2.3 加回来，但不在这里：开关和三个微调在跟读控制里（ShadowControls 的 AutoShadowRow）。
 *
 * 面板里只有一个主要按钮：AI 服务的「保存」。别的保存都是次要按钮。
 */
export function SettingsDialog() {
  const close = useUiStore((s) => s.closeSettings)
  const panelRef = useRef<HTMLDivElement>(null)

  /**
   * 焦点进来、出去时还回去。
   *
   * 还回去写在清理函数里：三个关闭入口最后都是卸载这个组件，只有这一处不会漏。
   * 打开它的按钮要是已经不在了（查词卡片在浮层开着时被换掉），退回顶栏的「设置」——
   * 焦点掉到 body 上的话，下一次 Tab 会从页面最顶上重新开始。
   */
  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null
    panelRef.current?.focus()
    return () => {
      const back = opener?.isConnected
        ? opener
        : document.querySelector<HTMLElement>('[data-testid="settings-open"]')
      back?.focus()
    }
  }, [])

  /**
   * Esc 关闭 + 把 Tab 圈在面板里。
   *
   * 挂在 window 的**捕获阶段**并且吃掉 Esc：底下那一页还挂着，它的浮层和确认框
   * （字幕的「更多…」、视频库的删除确认）也在听 Esc，不能一下 Esc 关两样东西。
   * 输入法正在选字时的 Esc 是"取消选字"，不关浮层。
   */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const panel = panelRef.current
      if (!panel) return

      if (e.key === 'Escape') {
        if (e.isComposing) return
        e.preventDefault()
        e.stopPropagation()
        close()
        return
      }
      if (e.key !== 'Tab') return

      // 只算看得见的：没展开的编辑框、确认框不在 DOM 里，但保险起见再按尺寸筛一遍
      const items = [...panel.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => el.getClientRects().length > 0)
      if (items.length === 0) {
        e.preventDefault()
        return
      }
      const first = items[0]
      const last = items[items.length - 1]
      const active = document.activeElement
      // 焦点在面板本身（刚打开）或者不知怎么跑到了外面：按方向落到头或尾
      const outside = !(active instanceof HTMLElement) || active === panel || !panel.contains(active)
      if (e.shiftKey && (outside || active === first)) {
        e.preventDefault()
        last.focus()
      } else if (!e.shiftKey && (outside || active === last)) {
        e.preventDefault()
        first.focus()
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [close])

  return (
    /*
      遮罩。`mousedown` 而且只认**直接点在遮罩上**的那一下：在输入框里按住鼠标拖选文字、
      拖到面板外面才松手，那一下 click 的落点是遮罩，用 click 的话浮层就被误关了。

      preventDefault：mousedown 的默认动作是"把焦点挪到点中的东西上"，它排在我们的处理之后。
      不拦的话，卸载时刚还给「设置」按钮的焦点马上又被这一下挪到 body 上。
    */
    <div
      className="settings-backdrop"
      data-testid="settings-backdrop"
      onMouseDown={(e) => {
        if (e.target !== e.currentTarget) return
        e.preventDefault()
        close()
      }}
    >
      {/*
        data-ready 是各页面共用的"可以截图了"的标记（见 tests/e2e/fixtures.ts 的 waitReady）。
        面板的骨架是同步画出来的，各行的值各自读回来、读到之前有自己的「读取中…」，所以一挂载就算就绪。

        类名仍带 settings-page：各行、分段选择、输入框的样式（shell.css）都挂在它下面。
      */}
      <div
        ref={panelRef}
        className="settings-dialog settings-page"
        data-testid="settings-panel"
        data-ready="true"
        role="dialog"
        aria-modal="true"
        aria-labelledby="settings-title"
        tabIndex={-1}
      >
        <header className="settings-head">
          <h1 id="settings-title">设置</h1>
          <div className="settings-head-side">
            <span className="settings-hint" data-testid="settings-hint">
              按 Esc 或点外面也能关闭
            </span>
            <button
              type="button"
              className="settings-x"
              data-testid="settings-close"
              aria-label="关闭设置"
              onClick={close}
            >
              <Icon name="x" />
            </button>
          </div>
        </header>

        {/* 内容比窗口高时**只有这一块滚**：标题和关闭按钮留在原地，遮罩不动 */}
        <div className="settings-body" data-testid="settings-body">
          <section className="settings-section" data-testid="settings-section-shadow">
            <h2>跟读</h2>
            <RecordSettings />
            <SegmentSettings />
          </section>

          <section className="settings-section" data-testid="settings-section-ai">
            <h2>查词与 AI</h2>
            <LlmSettings />
            {/*
              「关于我」和「AI 解词记录」紧跟 AI 服务：前者是"会随解词发给上面这个服务商的东西"，
              后者是"用它生成的东西存在哪、怎么清"，隔开放这两句话就指不到东西。
            */}
            <AboutMeSettings />
            <ExplainSettings />
            <AudioSettings />
          </section>

          <section className="settings-section" data-testid="settings-section-review">
            <h2>复习与目标</h2>
            <ReviewSettings />
            <GoalSettings />
          </section>
        </div>
      </div>
    </div>
  )
}
