import { useEffect, useState } from 'react'
import { useTipsStore } from '../store/tips'
import { useUiStore } from '../store/ui'

/** 加载画面最长显示多久（毫秒）。到点无论如何都收掉——不能把用户挡在外面 */
export const SPLASH_MAX_MS = 3000
/** 淡出用时。算在 3 秒以内：到 3 秒时画面已经完全没了 */
const FADE_MS = 200

/**
 * 应用就绪：设置读得到、数据库可用、首屏画得出来。
 *
 * 每一项都自己兜住失败——哪一项坏了也只是"不再等它"，加载画面照样收掉，
 * 真正的报错由首屏上各自的位置去说。
 */
async function appReady(): Promise<void> {
  await Promise.all([
    // 设置：提示看过没有（settings 表）。顺带把它装进 store，首屏第一帧就是对的
    useTipsStore.getState().load(),
    // 数据库
    window.api.health().catch(() => null),
  ])
  /*
    首屏：这个函数是在加载画面自己的 effect 里调的，那时首屏已经和它在同一次提交里挂上了。
    不等 requestAnimationFrame——窗口没在前台（最小化着启动）时它根本不触发，
    加载画面就会白白挂满 3 秒。
  */
}

/**
 * 每次启动的加载画面（设计稿 Splash）：白底正中一个报头、一条 2px 的进度线、一行小字。
 *
 * 盖在整个窗口上（包括顶栏）。应用就绪就淡出；最长 3 秒，到点无论如何都消失。
 * 底下的界面照常挂载、照常取数——它只是盖着，不拖慢任何东西。
 *
 * ## 那行字为什么是「正在准备字幕工具」
 *
 * 启动时主进程在后台把抓字幕的工具（yt-dlp）跑热、到期时检查更新（`prewarmYtDlp`，
 * 在另一条分支上）。那件事**不归这里等**：它可能要几十秒，而加载画面等的只是界面就绪。
 * 工具没准备好时贴链接照样能用，「正在准备字幕」那一栏会说明在等什么。
 *
 * ## 测试缝
 *
 * `window.api.splash`：`'off'` 不显示；`'stall'` 让"就绪"永远不来，用来验 3 秒上限。
 */
export function Splash() {
  const mode = window.api.splash
  const [phase, setPhase] = useState<'show' | 'leaving' | 'gone'>(mode === 'off' ? 'gone' : 'show')

  useEffect(() => {
    if (mode === 'off') {
      // 不显示加载画面时，原本由它顺带做的那次读取照样要做
      void useTipsStore.getState().load()
      return
    }
    let alive = true
    const leave = () => {
      if (alive) setPhase((p) => (p === 'show' ? 'leaving' : p))
    }
    const cap = setTimeout(leave, SPLASH_MAX_MS - FADE_MS)
    if (mode === 'stall') void useTipsStore.getState().load()
    else void appReady().then(leave, leave)
    return () => {
      alive = false
      clearTimeout(cap)
    }
  }, [mode])

  // 淡出完就从 DOM 里拿掉。用定时器而不是 transitionend：
  // 「减少动态效果」下没有过渡，transitionend 根本不会来
  // 开始揭开的那一刻告诉别人（首次介绍的进场动效从这时起播）
  useEffect(() => {
    if (phase !== 'show') useUiStore.getState().markSplashLeft()
  }, [phase])

  useEffect(() => {
    if (phase !== 'leaving') return
    const t = setTimeout(() => setPhase('gone'), FADE_MS)
    return () => clearTimeout(t)
  }, [phase])

  if (phase === 'gone') return null

  return (
    <div className="ex-splash" data-testid="splash" data-phase={phase} aria-busy={phase === 'show'}>
      <span className="ex-splash-brand">Rami: Repeat after me</span>
      <div className="ex-splash-status">
        {/* 没有 aria-valuenow：这是一条"正在进行"的线，不是真的量出来的百分比 */}
        <div className="ex-splash-bar" role="progressbar" aria-label="正在启动" data-testid="splash-bar">
          <div className="ex-splash-fill" />
        </div>
        <span className="ex-splash-text" data-testid="splash-text">
          正在准备字幕工具
        </span>
      </div>
    </div>
  )
}
