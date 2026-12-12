import { create, type StoreApi, type UseBoundStore } from 'zustand'
import {
  initialStudyTimer,
  stepStudyTimer,
  studyTodayMs,
  STUDY_TICK_MS,
  type StudyTimerEvent,
  type StudyTimerState,
} from '@shared/study-timer'
import { DEFAULT_STUDY_GOAL_MS } from '@shared/study-config'
import type { StudyDayEntry, StudyResponse, StudyToday } from '@shared/types'

/**
 * 学习计时器（v2-M3 §5.1）。累加逻辑全在 shared/study-timer.ts 里，
 * 这里只负责三件事：跑表、调 IPC、把结果喂回那个纯函数。
 *
 * ## 它**不**订阅任何东西
 *
 * 这个 store **不订阅 usePlayerStore、不认识当前在哪个 tab**。切到生词本、视频暂停，计时照常走。
 *
 * ## 切走就停（v2.3，2026-12-12 定）
 *
 * EchoMate 不是当前在用的应用时（切到别的应用、最小化）表停下，切回来接着走。
 * 「人在不在」由主进程看窗口焦点判断、推过来（`leave()` / `back()`，见 study-lifecycle.ts），
 * 这里**不听**渲染层的 blur / focus：点进 YouTube 播放器（跨源 iframe）也会让渲染层 blur。
 *
 * 两种「停」分开记：
 *   · 用户点的「暂停」：`on` 变 false，切回来也不走；
 *   · 切走造成的停：`on` 仍是 true（界面照样显示「计时中」），只是表不走，切回来自动接着走。
 * 切走期间开始播放视频（自动开表那条）也只是记下「要走」，等人回来才真的开始。
 *
 * v2.2 起表是**自动开**的：视频一开始播，顶栏的 StudyTimer 组件替用户调一次
 * `start()`（原来要手动点「开始学习」，第一次用的人会把它当成第一步）。
 * 那条订阅写在组件里，这里仍然只有 start / pause 两个入口——
 * 开了之后什么时候停，只由用户在「今日已练」浮层里点「暂停」决定，
 * 视频停了、切页了都不会自己停。E2E 里有一条正面钉住"切页仍在走"。
 *
 * 三条兜底（睡眠 / 退出 / 跨 0 点）防的是"把时间记错"，
 * 不是"替用户判断什么算学习"。
 */

/**
 * 注入点。存在的理由只有一个：让 store 能在 node 里拿假时钟和假 IPC 跑单测
 * （vitest 是 node 环境，没有 window、也没有真的 Electron 通道）。
 *
 * **浏览器那一份实现（browserDeps）故意写得没有一行逻辑**——
 * 这样单测跑的和真实跑的是同一段代码，差别只在时钟和通道从哪儿来。
 */
/**
 * 今天的目标到了没有。没设目标（0）永远不算到。
 *
 * 顶栏的数字、浮层里的进度条和大数字都看它：三处各写一遍的话，
 * 迟早出现"顶栏绿了、浮层还说还差 0:01"。启动时已经达成也是直接绿，不分"刚刚达成"——
 * 变绿本来就是 0ms 的硬切，没有要单独播的东西。
 */
export function goalReached(todayMs: number, goalMs: number): boolean {
  return goalMs > 0 && todayMs >= goalMs
}

export interface StudyDeps {
  /** 墙钟。只用来回答"这一段算哪一天" */
  now(): number
  /**
   * 单调时钟。**时长只由它决定**（§5.2：不能用墙钟差直接算）。
   *
   * 浏览器里是 `performance.now()`：它在系统睡眠期间**不前进**，
   * 所以"合盖一夜"天然就是 0 —— 这是三道闸里的主闸。
   */
  mono(): number
  addStudy(entries: StudyDayEntry[]): Promise<StudyResponse>
  studyToday(): Promise<StudyToday>
  setStudyGoal(goalMs: number): Promise<StudyResponse>
  /** 「达成目标时响一声」的开关（v2.2，默认关）。写的那条回落库后的值 */
  getStudyBeep(): Promise<boolean>
  setStudyBeep(on: boolean): Promise<boolean>
  /**
   * 到点那一声轻提示（§5.1）。
   *
   * 也走注入点：单测在 node 里跑，没有 AudioContext；
   * 而"到点有没有响"这件事本身该能被断言。
   */
  beep(): void
}

export const browserDeps: StudyDeps = {
  now: () => Date.now(),
  mono: () => performance.now(),
  // 懒取 window.api：模块被 node 里的单测 import 时，顶层碰 window 会直接崩
  addStudy: (entries) => window.api.addStudy(entries),
  studyToday: () => window.api.studyToday(),
  setStudyGoal: (goalMs) => window.api.setStudyGoal(goalMs),
  getStudyBeep: () => window.api.getStudyBeep(),
  setStudyBeep: (on) => window.api.setStudyBeep(on),
  beep: playBeep,
}

/**
 * 到点的提示音：现场合成一声短音。
 *
 * **不引音频文件**：那得进 public/、过 CSP、还要在打包里带一份。
 * 一声 880Hz 的正弦 + 150ms 的淡出，用 WebAudio 十几行就够，
 * 零依赖、零资源、CSP 一个字都不用改。
 *
 * 整段包在 try 里：提示音响不了是小事（进度环变绿才是主角），
 * 不能因为没有 AudioContext 或者浏览器拦了自动播放就把计时搞崩。
 */
function playBeep(): void {
  try {
    const Ctor = window.AudioContext ?? (window as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
    if (!Ctor) return

    const ctx = new Ctor()
    const osc = ctx.createOscillator()
    const gain = ctx.createGain()

    osc.type = 'sine'
    osc.frequency.value = 880
    // 0.08 而不是 1：这是"提示"不是"警报"，响在背景里就够了
    gain.gain.setValueAtTime(0.08, ctx.currentTime)
    gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.15)

    osc.connect(gain).connect(ctx.destination)
    osc.start()
    osc.stop(ctx.currentTime + 0.16)
    // 用完就关，否则每次提醒都漏一个 AudioContext（浏览器对同时存在的个数有上限）
    osc.onended = () => void ctx.close()
  } catch (e) {
    console.warn('[study] 提示音没响（不影响计时）：', e)
  }
}

export interface StudyState {
  /** 累加状态机的状态（shared/study-timer.ts）。`timer.running` = 表此刻真的在走 */
  timer: StudyTimerState
  /**
   * 用户要它走吗（界面上「计时中 / 暂停」看这个）。
   * 和 `timer.running` 只差在「人切走了」那一段：那时 on 为 true、表不走。
   */
  on: boolean
  /** EchoMate 此刻不是当前在用的应用（主进程推过来） */
  away: boolean
  /** 今日目标毫秒数，0 = 不设目标。权威值来自主进程的快照 */
  goalMs: number
  /** 今天累计（毫秒）= 库里已确认的 + 还没写出去的。显示就读它 */
  todayMs: number
  /**
   * 达成目标时响不响一声（v2.2）。**默认关**，设置页的开关管它。
   * 达成的反馈是进度环变绿（那是从 todayMs / goalMs 推出来的，不用另存状态）；
   * 原来那条全宽横幅已经去掉。
   */
  beepOn: boolean
  /** 改开关。存失败（库没起来）时回显主进程实际存下的值，开关会弹回去 */
  setBeep(on: boolean): Promise<void>

  /**
   * 设今日目标（毫秒，0 = 不设）。界面只给档位，通道收毫秒（§5.4）。
   *
   * 失败时**不动本地的 goalMs**：界面上那个勾还留在原来那一档，
   * 比"显示成功了其实没存上"诚实。错误原因放进 goalError 给界面说。
   */
  setGoal(goalMs: number): Promise<void>
  /** 设目标失败的原因。null = 没出过事 */
  goalError: string | null

  /** 启动时把今天累计、目标和提示音开关读回来。**不开表**——开表等视频开始播 */
  load(): Promise<void>
  start(): Promise<void>
  pause(): Promise<void>

  /** 推进一跳。ticker 调它，单测也调它（省掉等真实时间） */
  tick(): Promise<void>

  /**
   * §5.2 的两条兜底。主进程推过来（见 preload 的 onStudyLifecycle）——
   * `powerMonitor` 和退出时机只有主进程知道。
   *
   * 三条都**一定会停表**：
   *   · `suspend` 睡眠前，结算 + 补写（尽力而为，系统给的窗口很短）；
   *   · `resume`  醒来一律转暂停，等下一次开始播放（或用户点「继续」）再走；
   *   · `quit`    退出前把最后一段写出去。
   *
   * ⚠️ 它们防的是把时间**记错**，不是替用户判断什么算学习。
   */
  suspend(): Promise<void>
  resume(): Promise<void>
  quit(): Promise<void>
  /** 人切走了：表在走就停下（停的那一下把已经走的时间照常写出去），记着「回来接着走」 */
  leave(): Promise<void>
  /** 人回来了：走之前表在走，就接着走 */
  back(): Promise<void>
  /** 拆掉 ticker。页面卸载时调，别让一个没人管的 interval 继续跑 */
  teardown(): void
}

export function createStudyStore(deps: StudyDeps): UseBoundStore<StoreApi<StudyState>> {
  return create<StudyState>((set, get) => {
    let ticker: ReturnType<typeof setInterval> | null = null
    /** 用户要它走，只是人切走了，表先停着（切回来就开） */
    let held = false

    const stopTicker = () => {
      if (ticker) {
        clearInterval(ticker)
        ticker = null
      }
    }

    /**
     * ⚠️ ticker 必须是**一秒一跳的小跳**，不能偷懒做成"只在暂停时结算一次"。
     * 单跳上限是 5 分钟（STUDY_MAX_STEP_MS），一跳跨过它会被整跳丢弃——
     * 学一小时只结算一次的话，那一小时会一秒不剩。
     */
    const startTicker = () => {
      if (ticker) return
      ticker = setInterval(() => void get().tick(), STUDY_TICK_MS)
    }

    /**
     * 把一个事件喂给状态机，并执行它要求的动作。
     *
     * 返回的 promise 在这一跳的写库**落定之后**才 resolve，
     * 所以单测可以 `await store.pause()` 然后直接断言库里的结果。
     */
    const apply = async (event: StudyTimerEvent): Promise<void> => {
      const s = get()
      const step = stepStudyTimer(s.timer, event, s.goalMs)

      set({ timer: step.state, todayMs: studyTodayMs(step.state), on: step.state.running || held })

      // 达成那一跳：开关开着才响一声（默认关）。响一声就完事——
      // 不停播放、不停计时，这一层连那两件事的入口都没有
      if (step.remind && get().beepOn) deps.beep()

      // 表跟着 running 走。每次都重算，不用成对的开/关——
      // 漏一处的后果是暂停了但 ticker 还在跑（或者反过来）
      if (step.state.running) startTicker()
      else stopTicker()

      if (step.flush) await flush(step.flush)
    }

    /**
     * 写一批增量出去。
     *
     * **失败的两条路都走 `flush-failed`**（§5.4 / StudyResponse 的注释）：
     * 通道报 `ok: false`，以及调用本身抛了（通道没注册、窗口正在销毁）。
     * 两种情况下增量都回到 pending、显示一个字不变，下一次 flush 带上一起重试。
     *
     * 不这么做的后果是显示当场跳回 0:00，而用户刚学的那半小时已经没了——
     * 没有报错、没有日志、下次打开也找不回来。
     */
    const flush = async (entries: StudyDayEntry[]): Promise<void> => {
      let res: StudyResponse
      try {
        res = await deps.addStudy(entries)
      } catch (e) {
        console.warn('[study] 写库调用失败，增量留着下次再写：', e)
        await apply({ type: 'flush-failed', entries })
        return
      }

      if (!res.ok) {
        console.warn('[study] 写库报失败，增量留着下次再写：', res.error.message)
        await apply({ type: 'flush-failed', entries })
        return
      }

      await absorb(res.today)
    }

    /**
     * 收下主进程给的权威快照。
     *
     * **先落 goalMs 再 dispatch**：`synced` 那一步要用目标判断"今天是不是
     * 已经达标了"（§5.4：启动时已达标视为已提醒，不补发），
     * 用旧目标判会在刚改完目标的那一跳判错。
     */
    const absorb = async (today: StudyToday): Promise<void> => {
      set({ goalMs: today.goalMs })
      await apply({ type: 'synced', today })
    }

    return {
      timer: initialStudyTimer(deps.now()),
      on: false,
      away: false,
      goalMs: DEFAULT_STUDY_GOAL_MS,
      todayMs: 0,
      beepOn: false,
      goalError: null,

      async setBeep(on) {
        try {
          set({ beepOn: await deps.setStudyBeep(on) })
        } catch (e) {
          // 没存上就不改本地的值：开关留在原位，比"显示开了其实没存"诚实
          console.warn('[study] 提示音开关没存上：', e)
        }
      },

      async setGoal(goalMs) {
        let res: StudyResponse
        try {
          res = await deps.setStudyGoal(goalMs)
        } catch (e) {
          console.warn('[study] 设目标失败：', e)
          set({ goalError: '目标没存上，再试一次' })
          return
        }

        if (!res.ok) {
          // 本地的 goalMs 一个字不动：界面上那个勾留在原来那一档，
          // 比"显示成功了其实没存上"诚实
          set({ goalError: res.error.message })
          return
        }

        set({ goalError: null })
        /**
         * 收下新目标的同时**把"今天已提醒过"重算一遍**（absorb 里的
         * `synced` 负责）：把目标从 60 分钟改成 20 分钟、而今天已经学了
         * 30 分钟时，不该当场响一声"达标了"——用户刚刚改的是设置，
         * 不是刚刚学完。反过来把目标调高到还没达到的数，
         * 接着学到那个数时照常响。
         */
        await absorb(res.today)
      },

      async load() {
        try {
          await absorb(await deps.studyToday())
        } catch (e) {
          // 读失败就显示 0:00。**不能因此停掉计时**——表已经在走的话
          // 就该接着走；读不到历史只是少显示一点，不是把今天作废
          console.warn('[study] 读今天累计失败，先显示 0:00：', e)
        }
        try {
          set({ beepOn: await deps.getStudyBeep() })
        } catch (e) {
          // 读不到就当关着：宁可不响，也不在用户没开过的情况下响
          console.warn('[study] 读提示音开关失败，按关着算：', e)
        }
      },

      async start() {
        // 人不在 EchoMate 里（比如切走时视频还在播、开始了下一句）：先记下「要走」，回来再开
        if (get().away) {
          held = true
          set({ on: true })
          return
        }
        await apply({ type: 'start', mono: deps.mono(), wall: deps.now() })
      },

      async pause() {
        // 用户自己点的暂停：连「回来接着走」一起取消
        held = false
        await apply({ type: 'pause', mono: deps.mono(), wall: deps.now() })
      },

      async tick() {
        await apply({ type: 'tick', mono: deps.mono(), wall: deps.now() })
      },

      async suspend() {
        await apply({ type: 'suspend', mono: deps.mono(), wall: deps.now() })
      },

      async resume() {
        // 醒来一律转暂停（§5.2），切走时攒下的「回来接着走」也作废：合盖之前人早就不在了
        held = false
        await apply({ type: 'resume', mono: deps.mono(), wall: deps.now() })
      },

      async quit() {
        await apply({ type: 'quit', mono: deps.mono(), wall: deps.now() })
      },

      async leave() {
        if (get().away) return
        set({ away: true })
        if (!get().timer.running) return
        held = true
        await apply({ type: 'pause', mono: deps.mono(), wall: deps.now() })
      },

      async back() {
        if (!get().away) return
        set({ away: false })
        if (!held) return
        held = false
        await apply({ type: 'start', mono: deps.mono(), wall: deps.now() })
      },

      teardown() {
        stopTicker()
      },
    }
  })
}

export const useStudyStore = createStudyStore(browserDeps)
