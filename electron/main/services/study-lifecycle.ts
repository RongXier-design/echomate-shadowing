import { app, BrowserWindow, powerMonitor } from 'electron'
import { runQuitSequence } from './shutdown'

/**
 * 学习计时器的三条生命周期兜底（v2-M3 §5.2）。
 *
 * 它们防的是**把时间记错**，不是替用户判断"什么算学习"（§5.1 那条仍然
 * 只看开始 / 暂停）：
 *
 *   1. **睡眠**：`suspend` 时让渲染层停表 + 补写；`resume` 时转为暂停。
 *   2. **退出**：退出前要渲染层把最后那一段写出去，等它写完再真的退。
 *   3. 跨 0 点在渲染层，和主进程无关。
 *   4. **切走**（v2.3，2026-12-12 定）：EchoMate 不是当前在用的应用时（切到别的应用、最小化、Cmd+H）
 *      停表，切回来接着走。用户自己点的「暂停」不受影响——那是渲染层的事，这里只报"人在不在"。
 *
 * ## 为什么这三条非得在主进程
 *
 * `powerMonitor` 只有主进程有——渲染进程拿不到 suspend / resume。
 * 退出也一样：`before-quit` 之后渲染进程随时会被销毁，拦都来不及拦。
 *
 * ## 可靠性押在哪一边
 *
 * `suspend` 那条消息**不保证**在真的挂起之前跑完（系统给的窗口很短，
 * 后台节流下更悬）。不保证也没关系：单调时钟在睡眠期间不前进，
 * 增量还在渲染层的 pending 里，`resume` 那一边会把它写出去。
 * **正确性押在 resume 和 quit 上，suspend 只是尽力而为。**
 */

/** 等渲染层把最后一段写完，最多等这么久 */
export const FLUSH_TIMEOUT_MS = 300

/** 窗口失焦后等这么久再判"人走了"：在 EchoMate 自己的两个窗口之间切换不算 */
export const AWAY_SETTLE_MS = 100

/** 渲染层写完之后回的那一声 */
const ACK = 'study:flushed'

/**
 * 让渲染层立刻把还没写出去的增量写掉，并等它回话（或者超时）。
 *
 * 退出（`before-quit`）、关窗口（`close`）、睡眠（`suspend`）三条路共用它。
 *
 * **超时必须有**：渲染进程可能正忙、正崩、或者压根没挂这个监听
 * （E2E 里有只开主进程的用例）。没有超时的话整个退出流程会卡死，
 * 用户只看到"应用关不掉"——比丢掉最后 30 秒严重得多。
 */
export async function flushStudy(win: BrowserWindow | null, channel: string): Promise<void> {
  if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return

  await new Promise<void>((resolve) => {
    let done = false
    const finish = () => {
      if (done) return
      done = true
      /**
       * ⚠️ **收尾这几步各自包起来，而且 `resolve()` 放最后也要保证执行。**
       *
       * `finish` 有两个调用方：ack 到了，以及 300ms 定时器。
       * 定时器那条路上抛出去是**没人接的异常**，promise 永远不 settle——
       * 退出就卡在那儿了（见 shutdown.ts 文件头 ②）。
       */
      try {
        clearTimeout(timer)
        if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
          win.webContents.ipc.removeListener(ACK, finish)
        }
      } catch (e) {
        console.warn('[study] 清理 flush 监听时出错（不影响退出）', e)
      }
      resolve()
    }

    const timer = setTimeout(finish, FLUSH_TIMEOUT_MS)
    /**
     * ⚠️ 这两行都可能抛（webContents 在这一刻被销毁、`ipc` 不存在…）。
     * 抛出去的话 promise 会 **reject**，而调用方那一侧
     * `await` 会跟着抛——`runQuitSequence` 的 try/finally 兜住了它，
     * 但这里仍然自己收一次：抛了就当"没等到回话"，立刻按超时放行，
     * 不用白等那 300ms。
     */
    try {
      win.webContents.ipc.once(ACK, finish)
      win.webContents.send(channel)
    } catch (e) {
      console.warn('[study] 发不出 flush 请求，不等回话了', e)
      finish()
    }
  })
}

export interface StudyLifecycle {
  /** 这一刻可以关库了吗（退出流程走到最后才为 true） */
  readonly quitting: boolean
  /**
   * 退出流程已经开始了吗（第一次 `before-quit` 起就是 true）。
   *
   * ⚠️ 窗口的 `close` 处理函数**必须看它**：退出过程中 Electron 会去关窗口，
   * 那一下要是也被 `preventDefault()` 拦住，**整个退出会被取消**——
   * 表现出来是应用关不掉、`app.close()` 永远不返回。
   * 第一版就是这么死锁的（两处拦截打架）。
   */
  readonly quitRequested: boolean
  dispose(): void
}

/**
 * 挂上三条兜底。返回的 `quitting` 给 `before-quit` 里关库那一步看。
 *
 * @param getWindow 当前那个窗口；没有窗口时（都关了）不发消息也不等。
 */
export function registerStudyLifecycle(getWindow: () => BrowserWindow | null): StudyLifecycle {
  let quitting = false
  let quitRequested = false

  const onSuspend = () => void flushStudy(getWindow(), 'study:suspend')
  const onResume = () => {
    const win = getWindow()
    if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return
    // 不用等 ack：唤醒之后应用还活着，渲染层自己慢慢写就行
    win.webContents.send('study:resume')
  }

  powerMonitor.on('suspend', onSuspend)
  powerMonitor.on('resume', onResume)

  /**
   * 人在不在 EchoMate 里：**任何一个** EchoMate 窗口有焦点就算在（YouTube 登录窗口也是 EchoMate）。
   *
   * 看的是窗口级焦点（`browser-window-blur / -focus`），不是渲染层的 `window.onblur`：
   * 后者在用户点进 YouTube 播放器（跨源 iframe）时也会触发，那会把"正在看视频"判成"走了"。
   *
   * blur 之后**等一下再看**：从主窗口切到登录窗口是先 blur 后 focus，中间那一瞬间没有窗口有焦点，
   * 立刻判的话会多出一次"走了又回来"（多写一次库，表停一下又开）。
   */
  let away = false
  let blurTimer: ReturnType<typeof setTimeout> | null = null
  const report = (next: boolean) => {
    if (next === away) return
    away = next
    const win = getWindow()
    if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return
    win.webContents.send(away ? 'study:away' : 'study:back')
  }
  const onWindowBlur = () => {
    if (blurTimer) clearTimeout(blurTimer)
    blurTimer = setTimeout(() => {
      blurTimer = null
      if (!BrowserWindow.getFocusedWindow()) report(true)
    }, AWAY_SETTLE_MS)
  }
  const onWindowFocus = () => {
    if (blurTimer) {
      clearTimeout(blurTimer)
      blurTimer = null
    }
    report(false)
  }
  app.on('browser-window-blur', onWindowBlur)
  app.on('browser-window-focus', onWindowFocus)

  /**
   * 退出前把最后一段写出去。
   *
   * ⚠️ **必须拦一次再放行**，而且 `quitting` 这个标志是必须的：
   * `before-quit` 里本来就有一行 `db?.close()`。直接在同一次事件里
   * `preventDefault()` 并去等渲染层的话，**库已经被关掉了**——
   * 渲染层的增量到达时没有连接可写，而且一声不响。
   * 所以第一趟只等写库、不关库；`app.quit()` 再触发一次 before-quit，
   * 那一趟 `quitting` 为真，才真的关库。
   *
   * macOS 上**关窗口不等于退应用**（window-all-closed 在 darwin 下不 quit），
   * 但渲染进程会被销毁，所以窗口的 `close` 也要走同一套（见 index.ts）。
   */
  const onBeforeQuit = (e: Electron.Event) => {
    if (quitting) return
    // 先立起这个标志，**再** preventDefault：下面那次 app.quit() 会让
    // Electron 去关窗口，窗口的 close 处理函数要靠它知道"别再拦了"
    quitRequested = true
    e.preventDefault()

    /**
     * 时序本体在 shutdown.ts 的 `runQuitSequence` 里（那边不 import electron，
     * 所以"flush 抛了也照样退"能用单测钉住）。
     *
     * 原来这里写的是 `flushStudy(...).then(() => { quitting = true; app.quit() })`
     * ——flush 一 reject，`.then()` 就不跑，应用**永久关不掉**。
     */
    void runQuitSequence({
      flush: () => flushStudy(getWindow(), 'study:quit'),
      markQuitting: () => {
        quitting = true
      },
      quit: () => app.quit(),
      exit: () => app.exit(0),
      /**
       * ⚠️ **这道兜底只是尽力而为，不能指望它。** 2026-10-14 实测：
       * 人为让 `before-quit` 抛异常（退出被取消）之后，这个定时器
       * **只有大约三分之一的概率会触发**——那个状态下 Electron 不保证
       * 去泵 Node 的事件循环。换成 `setInterval` 更差（四次全不触发）。
       *
       * 所以真正的保护是另外三条，它们保证"退出被取消"压根不会发生：
       *   ① `flushStudy` 永不 reject；
       *   ② `runQuitSequence` 用 try/finally，退出一定走完；
       *   ③ `runShutdown` 每步各自 try/catch，`before-quit` 里永不抛。
       * 这三条都有单测钉着（tests/unit/shutdown.test.ts）。
       *
       * 留着它是因为代价为零：真有哪天被取消了，三分之一的机会好过零。
       * **不要 `.unref()`**——第一版加了，兜底一次都没触发过。
       */
      schedule: (fn, ms) => {
        setTimeout(fn, ms)
      },
      warn: (m, d) => console.warn(m, d),
    })
  }

  app.on('before-quit', onBeforeQuit)

  return {
    get quitting() {
      return quitting
    },
    get quitRequested() {
      return quitRequested
    },
    dispose() {
      powerMonitor.removeListener('suspend', onSuspend)
      powerMonitor.removeListener('resume', onResume)
      app.removeListener('browser-window-blur', onWindowBlur)
      app.removeListener('browser-window-focus', onWindowFocus)
      if (blurTimer) clearTimeout(blurTimer)
      app.removeListener('before-quit', onBeforeQuit)
    },
  }
}
