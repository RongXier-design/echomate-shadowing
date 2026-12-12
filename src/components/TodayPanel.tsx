import { useEffect, useRef } from 'react'
import { STUDY_GOAL_OPTIONS_MIN } from '@shared/study-config'
import { formatTime } from '@shared/youtube'
import { goalReached, useStudyStore } from '../store/study'
import { CheckinPanel } from './CheckinPanel'
import { SegGroup } from './SegGroup'

/**
 * 今日目标那一段：一行「目标 30 分钟 ……… 还差 17:30」，下面一条 4px 的进度条。
 *
 * 右边那半句是**倒计时**，和上面的大数字同一种写法（`m:ss`）：两个数加起来正好是目标，
 * 一个按分钟取整、一个按秒走的话，用户会发现它们对不上。
 * 达成之后条和字变绿、右边写「已达成」——**这就是达成的全部反馈**（v2.2 去掉了全宽横幅）。
 */
function GoalProgress({ todayMs, goalMs }: { todayMs: number; goalMs: number }) {
  const reached = goalReached(todayMs, goalMs)
  const percent = Math.min(100, Math.floor((todayMs / goalMs) * 100))
  // 大数字是向下取整到秒显示的，剩余就得按那个整秒数来减，两边才对得上
  const leftMs = goalMs - Math.floor(todayMs / 1000) * 1000

  return (
    <section className="today-progress" data-testid="study-goal" data-reached={reached}>
      <div className="today-progress-line">
        <span>目标 {Math.round(goalMs / 60_000)} 分钟</span>
        <span className="today-progress-left" data-testid="study-goal-left">
          {reached ? '已达成' : `还差 ${formatTime(leftMs)}`}
        </span>
      </div>
      <div
        className="today-bar"
        data-testid="study-progress"
        role="progressbar"
        aria-label="今日目标进度"
        aria-valuenow={percent}
        aria-valuemin={0}
        aria-valuemax={100}
      >
        <div className="today-bar-fill" style={{ width: `${percent}%` }} />
      </div>
    </section>
  )
}

/**
 * 「今日已练」浮层（PopToday.dc.html）。把原来分散在顶栏的几样东西收进一处，从上到下：
 *
 *   ① 今天练了多久（大数字）+ 计时状态 +「暂停 / 继续」；
 *   ② 今日目标的进度（没设目标时整段不出现——没有"几分之几"可言）；
 *   ③ 每日目标的档位（每天都可能改，和进度放在一处才顺手）；
 *   ④ 近 30 天的打卡格子、累计、清零（CheckinPanel）。
 *
 * 「暂停 / 继续」是**次要按钮**：计时是开始跟读时自动走的，正常情况下不用碰它。
 * §5.1 明确不做重置（误点会清掉一天的记录）；要清走底下的「清零」，那里有二次确认。
 *
 * 点外面或按 Esc 关闭。清零的确认框开着时这样关掉 = 取消（打卡 store 的 `close` 里复位）。
 */
export function TodayPanel({ onClose }: { onClose: () => void }) {
  // 「计时中 / 暂停」按用户的选择显示（切走时表停着，但回来就接着走）
  const running = useStudyStore((s) => s.on)
  const todayMs = useStudyStore((s) => s.todayMs)
  const goalMs = useStudyStore((s) => s.goalMs)
  const start = useStudyStore((s) => s.start)
  const pause = useStudyStore((s) => s.pause)
  const setGoal = useStudyStore((s) => s.setGoal)
  const goalError = useStudyStore((s) => s.goalError)
  const ref = useRef<HTMLDivElement>(null)

  /**
   * 点外面关 + Esc 关。
   *
   * ⚠️ 用 `mousedown` 而不是 `click`：点「今日已练」按钮本身时，click 会在按钮的
   * onClick 之后冒泡到 document，于是浮层刚被打开又被这一下关掉——看起来就是
   * "点了没反应"。mousedown 发生在 onClick 之前，配合下面那个 contains 判断就不会误关。
   */
  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      const el = ref.current
      if (!el) return
      const target = e.target as Node | null
      // 点在浮层里、或者点在那个开关按钮上，都不关（按钮自己会 toggle）
      if (target && (el.contains(target) || el.parentElement?.contains(target))) return
      onClose()
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        onClose()
      }
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [onClose])

  const hasGoal = goalMs > 0
  const reached = goalReached(todayMs, goalMs)

  return (
    <div className="today-pop" data-testid="today-panel" ref={ref} role="dialog" aria-label="今日已练">
      <section className="today-now">
        <div className="today-figures">
          <span className="today-label">今日已练</span>
          {/* 达成后数字跟着进度条一起变绿 */}
          <span className="today-time" data-testid="today-elapsed" data-reached={reached}>
            {formatTime(todayMs)}
          </span>
        </div>

        {/*
          状态和按钮**分开**：按钮说的是"点我会怎样"，这一段说的是"现在是什么状态"。
          圆点 + 文字，不靠颜色单独表达。
        */}
        <div className="today-side">
          {running ? (
            <span className="today-state on" data-testid="study-state">
              <span className="today-dot" aria-hidden="true" />
              计时中
            </span>
          ) : (
            <span className="today-state" data-testid="study-paused">
              <span className="today-dot" aria-hidden="true" />
              已暂停
            </span>
          )}

          <button
            type="button"
            className="badge"
            data-testid="study-toggle"
            onClick={() => void (running ? pause() : start())}
            title={running ? '暂停计时（今天的累计不会清掉）' : '继续计时，记进今天的学习时长'}
          >
            {running ? '暂停' : '继续'}
          </button>
        </div>
      </section>

      {hasGoal && <GoalProgress todayMs={todayMs} goalMs={goalMs} />}

      <section className="today-section today-goal-row">
        <span className="today-label">每日目标</span>
        {/* 只给档位、不做自由输入（§5.4）。选完不关浮层：进度条当场跟着变，用户要看的就是它 */}
        <SegGroup
          label="每日目标"
          testId="study-goal-options"
          value={goalMs}
          onPick={(ms) => void setGoal(ms)}
          options={[
            ...STUDY_GOAL_OPTIONS_MIN.map((min) => ({
              value: min * 60_000,
              label: `${min} 分钟`,
              testId: `study-goal-${min}`,
            })),
            { value: 0, label: '不设', testId: 'study-goal-none' },
          ]}
        />
        {goalError && (
          <p className="today-error" data-testid="study-goal-error" role="alert">
            {goalError}
          </p>
        )}
      </section>

      <CheckinPanel />
    </div>
  )
}
