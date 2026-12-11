import { ipcMain } from 'electron'
import { localDayKey, recentDayKeys } from '@shared/study-day'
import type {
  StudyClearResponse,
  StudyHistory,
  StudyResponse,
  StudyToday,
  StudyTotal,
} from '@shared/types'
import type { Db } from '../services/db'
import { readStudyBeep, writeStudyBeep } from '../services/settings'
import {
  studyAdd,
  studyClear,
  studyHistory,
  studySetGoal,
  studyToday,
  studyTotal,
} from '../services/study'

/** `study:history` 不传 / 传坏了时给几天（打卡面板就是近 30 天，§9.2） */
export const STUDY_HISTORY_DEFAULT_DAYS = 30
/** 最多回多少天：一年零一天，够闰年。再大只能是坏入参，不让它把整张表拖出来 */
export const STUDY_HISTORY_MAX_DAYS = 366

/**
 * `study:history(days)` 的参数当不可信输入（§9.0 决定 11）：
 * 不是整数（含 `undefined`、字符串、NaN、小数）→ 30；整数钳在 1~366。
 */
export function clampHistoryDays(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isInteger(raw)) return STUDY_HISTORY_DEFAULT_DAYS
  return Math.min(STUDY_HISTORY_MAX_DAYS, Math.max(1, raw))
}

/**
 * 学习计时器的 IPC（v2-M3 §5.4）。**只接线**：
 * "库没起来回什么"、"坏入参怎么办"全在 services/study.ts 里，
 * 那样它们能在 node 里直接测（这一层要 electron 才跑得起来）。
 * 唯一的例外是 v2.1-M6 的 `clampHistoryDays`：§9.5 定了钳制在这一层做
 * （它和"最近 N 天是哪 N 天"挨着），它是导出的纯函数，
 * 另由 tests/unit/study-ipc.test.ts 用 `vi.mock('electron')` 验通道契约。
 *
 * v2-M3 的三条**都是新增**，`shadow:*` 一个字没动（v2.1-M6 又加了三条，见函数末尾）。为什么目标不挂到
 * `shadow:getConfig` 上（v1/M2 那套"给已有返回值加字段"的做法）：
 * 计时器在 tab 栏、三个页面都显示，它读一个目标值不该连带取一份
 * 跟读断句 + 遮盖 + 录音的配置；而 `shadow:getConfig` 的返回形状
 * 身上压着设置页和一整组 E2E。
 *
 * 六条通道都**只读写本地库，一次网络都不打**。
 *
 * "今天是哪天"在这一层算（`localDayKey(Date.now())`），service 那边
 * 只接受一个现成的日期——时钟和时区的出处只有这一处，service 全程不认识它们。
 */
export function registerStudyIpc(getDb: () => Db | null): void {
  const today = () => localDayKey(Date.now())

  ipcMain.handle(
    'study:add',
    (_e, entries: unknown): StudyResponse => studyAdd(getDb(), entries, Date.now(), today()),
  )

  ipcMain.handle('study:today', (): StudyToday => studyToday(getDb(), today()))

  ipcMain.handle(
    'study:setGoal',
    (_e, goalMs: unknown): StudyResponse => studySetGoal(getDb(), goalMs, today()),
  )

  /**
   * v2.1-M6 打卡面板的三条（§9.2 / §9.3），只加不改：`study:today` 的形状被一组用例钉着。
   * 三条都只碰本地库、不联网。
   *
   * "最近 N 天是哪 N 天"在这一层算——时钟只在这里读，和上面的 `today()` 同一个分工；
   * 渲染进程拿到的是补满 0 的数组，自己不做日期运算。
   */
  ipcMain.handle(
    'study:history',
    (_e, days: unknown): StudyHistory =>
      studyHistory(getDb(), recentDayKeys(Date.now(), clampHistoryDays(days))),
  )

  ipcMain.handle('study:total', (): StudyTotal => studyTotal(getDb()))

  ipcMain.handle('study:clearAll', (): StudyClearResponse => studyClear(getDb()))

  /**
   * v2.2「达成目标时响一声」的开关。单独两条，不挂进 `study:today` 的快照：
   * 那个形状被一组用例钉着，而这个开关只有设置页和到点那一刻会读。
   * 库没起来时读回"关"、写了也回"关"——界面上开关弹回去，不会显示成存上了。
   */
  ipcMain.handle('study:getBeep', (): boolean => {
    const db = getDb()
    return db ? readStudyBeep(db) : false
  })

  ipcMain.handle('study:setBeep', (_e, on: unknown): boolean => {
    const db = getDb()
    return db ? writeStudyBeep(db, on) : false
  })
}
