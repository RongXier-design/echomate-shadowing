import { useEffect } from 'react'
import { formatTime } from '@shared/youtube'
import { useOnboardingStore } from '../onboarding/store'
import { useCheckinStore } from '../store/checkin'
import { usePlayerStore } from '../store/player'
import { goalReached, useStudyStore } from '../store/study'
import { TodayPanel } from './TodayPanel'

/**
 * 顶栏左上角的「今日已练 12:30」（v2.2）。
 *
 * 原来顶栏右侧常驻五样东西：计时读数、状态文字、「开始学习」、「打卡」、「设置」。
 * 首屏最醒目的于是成了一个外围功能，而真正的第一步是填链接。现在计时、目标、打卡
 * **合并成这一个文字按钮**，点开浮层再看详情（见 TodayPanel）。
 *
 * 这个组件仍然挂在 App 这一层、三个页面都看得见，而且**切页时不能重新挂载**：
 * 重新挂载会 teardown ticker、再 load 一次，表会"卡一下"。
 *
 * 时间格式复用 `formatTime`（`m:ss`，超过一小时自动变 `h:mm:ss`）：
 * 同一个格式化函数，不另写一份——两份迟早在边界上对不上。
 */
export function StudyTimer() {
  // 显示用户的选择：切走时表虽然停着，回来就接着走，所以仍算「计时中」
  const running = useStudyStore((s) => s.on)
  const todayMs = useStudyStore((s) => s.todayMs)
  const goalMs = useStudyStore((s) => s.goalMs)
  const load = useStudyStore((s) => s.load)
  const teardown = useStudyStore((s) => s.teardown)

  /*
    浮层开没开用打卡 store 的 `open`：它打开时要重读近 30 天、关掉时要把清零的
    确认框复位，这两件事已经绑在那个开关上，另起一个 useState 就得再同步一遍。
  */
  const open = useCheckinStore((s) => s.open)
  const toggle = useCheckinStore((s) => s.toggle)
  const close = useCheckinStore((s) => s.close)

  // 今天累计要在第一帧之前就位，否则会先闪一下 0:00。**只读，不开表**
  useEffect(() => {
    void load()
  }, [load])

  // 页面卸载时拆掉 ticker，别留一个没人管的 interval 每秒跑
  useEffect(() => teardown, [teardown])

  /**
   * **开始跟读时自动计时**（v2.2）。
   *
   * 只认"变成 playing"这一下：视频开始播而表没在走，就替用户开表。
   * 之后视频停了、切页了都**不会自己停**——停只有浮层里的「暂停」一个入口。
   * 用户暂停之后再次播放会重新开表，这正是"自动计时"的意思。
   *
   * 写成 store 的订阅而不是 `useEffect([status])`：要的是"这一下跳变"，
   * 而 effect 在 StrictMode 下会多跑一遍，冷启动恢复出来的 playing 会被当成一次跳变。
   */
  useEffect(
    () =>
      usePlayerStore.subscribe((s, prev) => {
        if (s.status !== 'playing' || prev.status === 'playing') return
        // 从菜单重看引导时播的是示例视频，不算学习时长（表在重看开始时停了，结束后照原样）
        if (useOnboardingStore.getState().replaying) return
        const study = useStudyStore.getState()
        if (!study.on) void study.start()
      }),
    [],
  )

  /**
   * §5.2 的两条兜底：睡眠停表 + 唤醒转暂停、退出前补写。
   *
   * 主进程推过来（`powerMonitor` 和退出时机只有它知道），这里只负责
   * 转成 store 的动作，**写完回一声 `studyFlushed`**——主进程拦着退出
   * 在等它，等不到就按 300ms 超时放行。
   *
   * 挂在这个组件上而不是 App 上：计时器本来就是这一层的事，
   * 而它在顶栏里常驻，不会因为切页被卸载。
   */
  useEffect(() => {
    const off = window.api.onStudyLifecycle((event) => {
      void (async () => {
        const s = useStudyStore.getState()
        // 切走 / 切回来：主进程不等回话
        if (event === 'away') return void (await s.leave())
        if (event === 'back') return void (await s.back())
        if (event === 'suspend') await s.suspend()
        else if (event === 'resume') await s.resume()
        else await s.quit()

        /**
         * 三条都回话，不只 quit：主进程的 suspend 那一路也在等
         * （它要尽量赶在系统真的挂起之前把写库做完）。
         * resume 那一路不等，多回一声没有坏处。
         */
        window.api.studyFlushed()
      })()
    })
    return off
  }, [])

  const reached = goalReached(todayMs, goalMs)

  return (
    <div
      className="today"
      data-testid="study-timer"
      data-running={running}
      // 精确值给 E2E 用：显示的那串是按秒取整的，拿它比毫秒会差最多一秒
      data-today-ms={todayMs}
      // 达成之后顶栏的数字当天一直是绿的（shell.css），浮层里条和大数字也变绿
      data-reached={reached}
    >
      {/*
        **是个真 `<button>`**：键盘能 Tab 到、Enter / 空格能触发、读屏念成"按钮"。
        它是计时、目标、打卡三样东西的唯一入口。
        数字单独包一层，等宽数字只给它（秒在跳的时候「今日已练」四个字不跟着抖）。
      */}
      <button
        type="button"
        className="today-btn"
        data-testid="today-open"
        data-open={open}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={toggle}
      >
        今日已练{' '}
        <span className="today-elapsed" data-testid="study-elapsed">
          {formatTime(todayMs)}
        </span>
      </button>

      {/*
        浮层挂在这一层里面：absolute 定位以按钮为参照，TodayPanel 里"点外面关闭"
        也靠这层父子关系区分"点在按钮上"和"点在别处"。
      */}
      {open && <TodayPanel onClose={close} />}
    </div>
  )
}
