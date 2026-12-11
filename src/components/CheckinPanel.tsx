import { useEffect, useRef } from 'react'
import { cellAriaLabel, formatStudyTotal, studyTier } from '@shared/study-history'
import {
  checkinView,
  clearConfirmText,
  clearedText,
  hasUnsent,
  useCheckinStore,
  type CheckinTimerPort,
} from '../store/checkin'
import { useStudyStore } from '../store/study'

/** 图例（决定 A 的五档）。写成「X 起」而不是「15–30 分」：左闭右开，30 落在哪一档不会被读歧义 */
const LEGEND: Array<{ tier: number; label: string }> = [
  { tier: 0, label: '没学' },
  { tier: 1, label: '不到 15 分' },
  { tier: 2, label: '15 分起' },
  { tier: 3, label: '30 分起' },
  { tier: 4, label: '1 小时起' },
]

/**
 * 清零碰计时器的那几下（§9.3）。每次都从 `getState()` 现取：确认框开着的时候计时器还在走，
 * 不能拿打开那一刻的快照。计时器 store 一个字不改（§9.0 决定 2），只调 pause / load、只读状态。
 */
const timerPort: CheckinTimerPort = {
  snapshot() {
    const s = useStudyStore.getState()
    return { day: s.timer.today, ms: s.todayMs, running: s.timer.running, goalMs: s.goalMs, unsent: hasUnsent(s.timer) }
  },
  pause: () => useStudyStore.getState().pause(),
  load: () => useStudyStore.getState().load(),
}

/**
 * 打卡日历（v2.1-M6-2，TDD §9.2；清零 M6-3，§9.3）。
 *
 * v2.2 起它不再是单独的浮层，而是「今日已练」浮层（TodayPanel）的下半截：
 * 开关、点外面 / Esc 关闭都由那一层管，这里只画内容。
 *
 * 近 30 天 = 30 个小方格，一行 10 个、时间从左到右从上到下，**最后一格是今天**（PopToday.dc.html）。
 * 格子里不写字，深浅表示学了多久；具体哪天、多久在悬停提示和 `aria-label` 里，另有图例。
 * 没有任何记录时只给一句话。
 * 今天那格和总累计叠加计时器 store 的今天（§9.0 决定 1），面板开着时每秒跟着走——
 * 订阅 `todayMs` 就是为了这个。
 *
 * ## 清零（§9.3）
 *
 * 累计那一行的右边一个红字的文字按钮「清零」：危险操作用红字，但不是实底按钮，点了还要再确认一次。
 * 没有可清的记录时禁用 + 下面一行灰字（决定 F）；**刚清完那一刻不显示这行灰字**，
 * 那时候显示的是「已清除 X 天、共 Y。」（2026-12-02 Xixi 定）。
 * 确认框就地展开（同 M5-4），焦点默认在「取消」上（决定 H）。
 */
export function CheckinPanel() {
  const status = useCheckinStore((s) => s.status)
  const history = useCheckinStore((s) => s.history)
  const total = useCheckinStore((s) => s.total)
  const syncDay = useCheckinStore((s) => s.syncDay)
  // 只读计时器 store（§9.0 决定 2：study.ts 一个字不改，只读它的 todayMs / timer.today）
  const liveDay = useStudyStore((s) => s.timer.today)
  const liveMs = useStudyStore((s) => s.todayMs)
  const running = useStudyStore((s) => s.timer.running)

  const clearPhase = useCheckinStore((s) => s.clearPhase)
  const confirm = useCheckinStore((s) => s.confirm)
  const cleared = useCheckinStore((s) => s.cleared)
  const clearError = useCheckinStore((s) => s.clearError)
  const askClear = useCheckinStore((s) => s.askClear)
  const cancelClear = useCheckinStore((s) => s.cancelClear)
  const confirmClear = useCheckinStore((s) => s.confirmClear)
  const cancelRef = useRef<HTMLButtonElement>(null)

  // 决定 H：确认框一出来，焦点落在「取消」上——回车按下去是取消、不是清除
  useEffect(() => {
    if (clearPhase === 'confirm') cancelRef.current?.focus()
  }, [clearPhase])

  // 跨过 0 点：计时器的"今天"翻页了，窗口跟着重读（§9.2）
  useEffect(() => {
    syncDay(liveDay)
  }, [liveDay, syncDay])

  const view = history && total ? checkinView(history, total, { day: liveDay, ms: liveMs }) : null
  /** 没有可清的记录（决定 F）。和空态同一个判据：叠加计时器今天之后一天都没有 */
  const nothing = view !== null && view.total.days === 0
  const showConfirm = (clearPhase === 'confirm' || clearPhase === 'clearing') && confirm !== null

  return (
    <section className="today-section today-checkin" data-testid="checkin-panel" data-status={status} aria-label="学习打卡">
      <span className="today-label">近 30 天</span>

      {status === 'loading' && <p className="checkin-note">读取中…</p>}
      {status === 'error' && (
        <p className="checkin-note" data-testid="checkin-load-error">
          没读到学习记录，关掉再打开试一次。
        </p>
      )}

      {view && view.empty && (
        <p className="checkin-empty" data-testid="checkin-empty">
          还没有学习记录。开始跟读时会自动计时，学过的每一天会在这里亮起来。
        </p>
      )}

      {view && !view.empty && (
        <>
          <div className="checkin-grid" data-testid="checkin-grid">
            {view.days.map((d) => {
              const label = cellAriaLabel(d.day, d.ms)
              return (
                <span
                  key={d.day}
                  className="checkin-cell"
                  role="img"
                  data-testid="checkin-cell"
                  data-day={d.day}
                  data-ms={d.ms}
                  data-tier={studyTier(d.ms)}
                  data-today={d.day === view.today}
                  aria-label={label}
                  // 格子里不写字，鼠标停上去才知道是哪天、学了多久
                  title={label}
                />
              )
            })}
          </div>

          <div className="checkin-legend" data-testid="checkin-legend">
            {LEGEND.map((l) => (
              <span key={l.tier} className="checkin-legend-item">
                <span className="checkin-swatch" data-tier={l.tier} aria-hidden="true" />
                {l.label}
              </span>
            ))}
          </div>
        </>
      )}

      {view && (
        <div className="checkin-foot">
          {/*
            累计在左、清零在右，同一行。一天都没有时左边空着（上面那句话已经说了"还没有学习记录"），
            清零仍在、只是禁用——位置不跳。确认框展开时这一行让给确认框。
          */}
          {!(showConfirm && confirm) && (
            <div className="checkin-total-row">
              {view.empty ? (
                <span />
              ) : (
                <span
                  className="checkin-total"
                  data-testid="checkin-total"
                  data-ms={view.total.ms}
                  data-days={view.total.days}
                >
                  累计 {formatStudyTotal(view.total.ms)} · 共 {view.total.days} 天
                </span>
              )}
              <button
                type="button"
                className="text-btn danger"
                data-testid="checkin-clear"
                disabled={nothing || clearPhase !== 'idle'}
                onClick={() => void askClear(timerPort)}
              >
                清零
              </button>
            </div>
          )}

          {cleared && (
            <p className="checkin-cleared" data-testid="checkin-cleared">
              {clearedText(cleared)}
            </p>
          )}

          {clearError && (
            <p className="checkin-error" data-testid="checkin-error" role="alert">
              {clearError}
            </p>
          )}

          {showConfirm && confirm && (
            <div className="confirm inline" data-testid="checkin-confirm" role="alertdialog" aria-label="确认清零">
              <p data-testid="checkin-confirm-text">{clearConfirmText(confirm)}</p>
              {running && <p data-testid="checkin-confirm-running">正在计时，确认后会先暂停再清除。</p>}
              <div className="checkin-confirm-actions">
                <button
                  ref={cancelRef}
                  type="button"
                  className="badge"
                  data-testid="checkin-confirm-cancel"
                  disabled={clearPhase === 'clearing'}
                  onClick={cancelClear}
                >
                  取消
                </button>
                <button
                  type="button"
                  className="badge danger"
                  data-testid="checkin-confirm-ok"
                  disabled={clearPhase === 'clearing'}
                  onClick={() => void confirmClear(timerPort)}
                >
                  确认清除
                </button>
              </div>
            </div>
          )}

          {nothing && !cleared && (
            <p className="checkin-clear-none" data-testid="checkin-clear-none">
              还没有可清除的记录
            </p>
          )}
        </div>
      )}
    </section>
  )
}
