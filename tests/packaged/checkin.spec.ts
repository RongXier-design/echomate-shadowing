import type { StudyResponse } from '@shared/types'
import { expect, readDb, test, waitReady } from './fixtures'

/**
 * 打卡面板的清零在**打包后的应用里**真的落进库（v2.1-M6-4，TDD §9.5 / §0.2 ㉒）。
 *
 * ── 为什么要这一条 ──
 * M6 的逻辑和界面在单测 + `tests/e2e/checkin.spec.ts` 里都验过了，但那些跑的是源码
 * （`electron .` + `out/`）。清零是 v2.1 第二处**不可恢复**的操作，它跨了渲染进程 →
 * preload → 主进程 SQLite 三层，三层在打包后的加载方式都和 dev 不一样（asar、CSP、
 * `app.getPath('userData')`）。这一条证的是：
 *   · 打包后的 CSP / preload 下，面板**渲染得出来**（3 个有颜色的格子、总累计对得上）；
 *   · `study:clearAll` 在打包后的主进程里**真的删了** `study_days`，而**今日目标还在**。
 *
 * ── 怎么种数据 ──
 * 打包版 fixtures 没有"启动前种库"的选项，走 IPC 种（`window.api.addStudy` + `setStudyGoal`），
 * 再 `reload()` 让计时器和面板从这份库起步（§9.5 M6-4：不改 fixtures）。
 * 只种**过去**的 3 天，今天那格保持 0 档——这样"有颜色的格子恰好 3 个"不受今天影响。
 * `study_days` 不受升级清库影响，不需要先确认 `migration.v21.purged`（§9.4）。
 *
 * ── 读库 ──
 * 用 `readDb()` 在应用开着时只读打开（WAL 下能看见已提交的事务，理由见 v2-features.spec.ts 文件头）。
 *
 * ⚠️ **只写不跑**（M6-4，2026-12-02）：跑它要先 `npm run dist:dir` 重新打包，红线 ③ ——
 * 什么时候打包由 Xixi 定。跑的时候按 `file:line` 单跑，随 §0.2 ① 那次完整 `e2e:packaged` 一起走。
 * 这里引用的 testid 由 `tests/unit/packaged-testids.test.ts`（#52）在 `npm test` 里离线扫过。
 */

type Page = import('@playwright/test').Page

const MIN = 60_000

/**
 * 今天往前 `back` 天的本地日期。
 * 刻意自己按本地年月日拼、不 import 被测代码（理由同 tests/e2e/checkin.spec.ts 的 `localDay`）。
 */
function localDay(back = 0): string {
  const now = new Date()
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - back)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

const addStudy = (page: Page, entries: Array<{ day: string; ms: number }>): Promise<StudyResponse> =>
  page.evaluate((e) => globalThis.window.api.addStudy(e), entries)

const setGoal = (page: Page, goalMs: number): Promise<StudyResponse> =>
  page.evaluate((ms) => globalThis.window.api.setStudyGoal(ms), goalMs)

/** 几天前 → 分钟。10 / 20 / 45 分钟正好落在 1 / 2 / 3 档（决定 A），合计 75 分钟 */
const SEED: Record<number, number> = { 1: 10, 3: 20, 6: 45 }
const SEED_DAYS = Object.keys(SEED).map((back) => localDay(Number(back))).sort()

test('打卡（打包版）：种 3 天 → 面板 3 个有颜色的格子 → 清零确认写「3 天」→ 确认后库里 0 行、目标还在', async ({
  window,
  userDataDir,
}) => {
  await waitReady(window)

  // 1. 种 3 天 + 30 分钟目标，reload 让顶栏和面板从这份库起步
  const entries = Object.entries(SEED).map(([back, min]) => ({ day: localDay(Number(back)), ms: min * MIN }))
  expect((await addStudy(window, entries)).ok).toBe(true)
  expect((await setGoal(window, 30 * MIN)).ok).toBe(true)
  await window.reload()
  await waitReady(window)
  // 今天没种：顶栏是 0:00
  await expect(window.getByTestId('study-elapsed')).toHaveText('0:00')

  // 2. 打开面板：30 格，有颜色的恰好是种的那 3 天，总累计对得上
  await window.getByTestId('today-open').click()
  // 目标在浮层上半截（v2.2：计时、目标、打卡合并进「今日已练」）
  await expect(window.getByTestId('study-goal')).toContainText('目标 30 分钟')
  await expect(window.locator('[data-testid="checkin-panel"][data-status="ready"]')).toBeVisible()
  await expect(window.getByTestId('checkin-cell')).toHaveCount(30)

  const colored = window.locator('[data-testid="checkin-cell"]:not([data-tier="0"])')
  await expect(colored).toHaveCount(3)
  const coloredDays = (await colored.evaluateAll((els) => els.map((el) => el.getAttribute('data-day')))).sort()
  expect(coloredDays).toEqual(SEED_DAYS)

  await expect(window.getByTestId('checkin-total')).toHaveText('累计 1 小时 15 分钟 · 共 3 天')
  await expect(window.getByTestId('checkin-total')).toHaveAttribute('data-ms', String(75 * MIN))

  // 3. 点「清零」：确认框逐字（决定 D），写的是「3 天」
  await window.getByTestId('checkin-clear').click()
  await expect(window.getByTestId('checkin-confirm')).toBeVisible()
  await expect(window.getByTestId('checkin-confirm-text')).toHaveText(
    '将清除 3 天、共 1 小时 15 分钟的学习记录，不可恢复。今日目标（30 分钟）会保留。',
  )

  // 4. 确认清除
  await window.getByTestId('checkin-confirm-ok').click()
  await expect(window.getByTestId('checkin-cleared')).toHaveText('已清除 3 天、共 1 小时 15 分钟。')

  // 5. 读库：study_days 0 行，study.timer.goalMs 还在、值没变
  const { rows, goal } = readDb(userDataDir, (db) => ({
    rows: (db.prepare('SELECT COUNT(*) AS n FROM study_days').get() as { n: number }).n,
    goal: db.prepare("SELECT value FROM settings WHERE key = 'study.timer.goalMs'").get() as
      | { value: string }
      | undefined,
  }))
  expect(rows).toBe(0)
  expect(goal).toEqual({ value: String(30 * MIN) })
})
