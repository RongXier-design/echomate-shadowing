import { _electron, type ElectronApplication } from '@playwright/test'
import { resolve } from 'node:path'
import { CAPTIONS_FIXTURE, expect, expectNoFocusRing, expectVisibleFocusRing, readDb, test } from './fixtures'
import type {
  StudyClearResponse,
  StudyHistory,
  StudyResponse,
  StudyToday,
  StudyTotal,
} from '@shared/types'

/**
 * 打卡面板（v2.1-M6，TDD §9）。
 *
 * ## 前半：证接线（M6-1）
 *
 * `study:history` / `study:total` / `study:clearAll` 的 SQL 语义和通道契约在单测里
 * （tests/unit/study.test.ts、study-ipc.test.ts）。这里验**单测看不见的那几层**：
 * preload 真的暴露了、`registerStudyIpc` 真的被 index.ts 调了、跨进程之后形状还在、
 * 主进程算的"今天"和渲染侧看到的是同一天、换时区启动之后也对。
 * M4 / M5 已经七次应验"接线断了单测全绿"（§0.1），这一段就是为它写的。
 *
 * 一次网络都不打，也不加载视频。种数据走 `window.api.addStudy`——`study_days` 不受升级清库影响，
 * 不需要先确认 `migration.v21.purged`（§9.4）。
 *
 * ## 后半：面板（M6-2）
 *
 * v2.2 起打卡不再有单独的顶栏按钮和浮层：它是「今日已练」浮层的下半截
 * （入口 `today-open`，浮层 `today-panel`，日历那一段仍是 `checkin-panel`）。
 * 计时的手动入口「暂停 / 继续」也在同一个浮层里。
 *
 * 种子和 dev:tmp 同一份形状（最近 12 天里 7 天有记录、留两个空档、今日目标 30 分钟），
 * 但走 IPC 种、日期按本地日历往回数（不照抄 seed-dev-db 的 `now − N × 24h`，BACKLOG #71）。
 * 最窄窗口下浮层在不在视口里，在 topbar.spec。
 *
 * ## 清零（M6-3，§9.3）
 *
 * 确认框文案逐字、默认焦点、清完库里 0 行 + 目标还在 + 顶栏回 0:00、计时中先暂停、
 * N 点下去时重取、取消什么都没发生、N = 0 禁用看得出来、「清零」低调。都是界面接线，单测看不见。
 */

const ROOT = resolve(import.meta.dirname, '../..')

type Page = import('@playwright/test').Page

const addStudy = (page: Page, entries: Array<{ day: string; ms: number }>): Promise<StudyResponse> =>
  page.evaluate((e) => globalThis.window.api.addStudy(e), entries)

const setGoal = (page: Page, goalMs: number): Promise<StudyResponse> =>
  page.evaluate((ms) => globalThis.window.api.setStudyGoal(ms), goalMs)

const studyToday = (page: Page): Promise<StudyToday> =>
  page.evaluate(() => globalThis.window.api.studyToday())

const studyHistory = (page: Page, days: number): Promise<StudyHistory> =>
  page.evaluate((n) => globalThis.window.api.studyHistory(n), days)

const studyTotal = (page: Page): Promise<StudyTotal> =>
  page.evaluate(() => globalThis.window.api.studyTotal())

const studyClearAll = (page: Page): Promise<StudyClearResponse> =>
  page.evaluate(() => globalThis.window.api.studyClearAll())

/**
 * 测试这一侧的日期：今天往前 `back` 天的本地日期。
 *
 * 刻意**自己按本地年月日拼**，不从被测代码 import（理由同 study.spec.ts 的 `todayHere`）：
 * 断言要证明的是主进程算的日期和用户所在时区的日期一致，拿同一个函数去比，函数本身错了也照样绿。
 * 测试进程和被测应用在同一台机器、同一个时区。
 */
function localDay(back = 0): string {
  const now = new Date()
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - back)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/** 某个时区此刻的日期，`YYYY-MM-DD`（en-CA 的短日期就是这个形状） */
function todayIn(timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date())
}

const studyRowCount = (userDataDir: string): number =>
  readDb(userDataDir, (db) => (db.prepare('SELECT COUNT(*) AS n FROM study_days').get() as { n: number }).n)

const goalRow = (userDataDir: string) =>
  readDb(userDataDir, (db) =>
    db.prepare("SELECT value FROM settings WHERE key = 'study.timer.goalMs'").get() as
      | { value: string }
      | undefined,
  )

/**
 * 用同一个 userData 目录再开一次应用（这里只用来换时区启动）。
 *
 * ⚠️ **复制自 tests/e2e/study.spec.ts 的 `relaunch`**（精简版，M6-1 时 Xixi 同意复制、不去改那边）。
 * 改那边的环境变量（替身开关、网络闸）时，**同步看一眼这里**——两份漂开的话，
 * 这里换时区启动的那个应用可能少了网络闸。
 */
async function relaunch(
  userDataDir: string,
  extraEnv: Record<string, string> = {},
): Promise<ElectronApplication> {
  return _electron.launch({
    args: [ROOT],
    cwd: ROOT,
    env: {
      ...Object.fromEntries(
        Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined),
      ),
      SHADOW_USER_DATA: userDataDir,
      SHADOW_FAKE_PLAYER: '1',
      SHADOW_FIXTURE_CAPTIONS: CAPTIONS_FIXTURE,
      SHADOW_FAKE_DICT: '1',
      SHADOW_FAKE_LLM: 'ok',
      SHADOW_NO_NETWORK: '1',
      NODE_ENV: 'test',
      ...extraEnv,
    },
  })
}

const MIN = 60_000

test.describe('M6-1 通道接线', () => {
  /** K8 那一刀：preload 不暴露 → 只有这里红（单测全绿） */
  test('preload 暴露了打卡的三个方法', async ({ window }) => {
    const types = await window.evaluate(() => ({
      history: typeof globalThis.window.api.studyHistory,
      total: typeof globalThis.window.api.studyTotal,
      clearAll: typeof globalThis.window.api.studyClearAll,
    }))
    expect(types).toEqual({ history: 'function', total: 'function', clearAll: 'function' })
  })

  test('带历史数据：history / total 往返一遍数字对得上，30 天、最后一个是今天', async ({
    window,
  }) => {
    const seeded = [
      { day: localDay(0), ms: 12 * MIN },
      { day: localDay(3), ms: 41 * MIN },
      { day: localDay(29), ms: 5 * MIN }, // 窗口第一天
      { day: localDay(30), ms: 20 * MIN }, // 窗口外一天
    ]
    expect((await addStudy(window, seeded)).ok).toBe(true)

    const h = await studyHistory(window, 30)
    expect(h.days).toHaveLength(30)
    expect(h.today).toBe(localDay(0))
    expect(h.days.at(-1)?.day).toBe(localDay(0))
    expect(h.days[0].day).toBe(localDay(29))
    expect(h.days.at(-1)?.ms).toBe(12 * MIN)
    expect(h.days.find((d) => d.day === localDay(3))?.ms).toBe(41 * MIN)
    expect(h.days[0].ms).toBe(5 * MIN)
    expect(h.days.map((d) => d.day)).not.toContain(localDay(30))
    expect(h.days.filter((d) => d.ms > 0)).toHaveLength(3)

    expect(await studyTotal(window)).toEqual({ days: 4, ms: (12 + 41 + 5 + 20) * MIN })
  })

  test('history.today 和 studyToday().day 是同一天', async ({ window }) => {
    const h = await studyHistory(window, 30)
    expect(h.today).toBe((await studyToday(window)).day)
  })

  /**
   * 主进程换个时区启动，"最近 30 天"的最后一天跟着变（§9.4）。
   * 两个时区相差 25 小时、都没有夏令时：任何时刻至少有一个和 UTC 不同日，
   * 所以拿 `toISOString` 拼日期的写法在任何时刻都会在其中一个上红。
   */
  test('TZ=Kiritimati / Niue 各启动一次，最后一天都等于当地今天', async ({ userDataDir }) => {
    for (const tz of ['Pacific/Kiritimati', 'Pacific/Niue']) {
      const app2 = await relaunch(userDataDir, { TZ: tz })
      try {
        const w2 = await app2.firstWindow()
        await w2.waitForLoadState('domcontentloaded')
        const h = await studyHistory(w2, 30)
        const expected = todayIn(tz)
        expect(h.today, tz).toBe(expected)
        expect(h.days.at(-1)?.day, tz).toBe(expected)
        expect(h.days, tz).toHaveLength(30)
      } finally {
        await app2.close()
      }
    }
  })

  /**
   * §9.3 / §11：清零只删 `study_days`，今日目标保留（K1 / C2 那两刀在这里红）。
   * 结果直接读库，不信通道自己的回执。
   */
  test('clearAll 之后库里 0 行、study.timer.goalMs 还在', async ({ window, userDataDir }) => {
    expect((await setGoal(window, 30 * MIN)).ok).toBe(true)
    expect(
      (
        await addStudy(window, [
          { day: localDay(1), ms: 10 * MIN },
          { day: localDay(2), ms: 15 * MIN },
        ])
      ).ok,
    ).toBe(true)
    expect(studyRowCount(userDataDir)).toBe(2)
    const goalBefore = goalRow(userDataDir)
    expect(goalBefore).toEqual({ value: String(30 * MIN) })

    expect(await studyClearAll(window)).toEqual({
      ok: true,
      removed: { days: 2, ms: 25 * MIN },
    })

    expect(studyRowCount(userDataDir)).toBe(0)
    expect(goalRow(userDataDir)).toEqual(goalBefore)
    expect((await studyToday(window)).goalMs).toBe(30 * MIN)
    expect(await studyTotal(window)).toEqual({ days: 0, ms: 0 })
  })
})

/* ───────────────────────── M6-2 面板 ───────────────────────── */

/** dev:tmp 种子的学习记录（scripts/seed-dev-db.ts）：几天前 → 分钟。2、5、7、9、10 天前是空档 */
const SEED_MINUTES: Record<number, number> = { 0: 23, 1: 41, 3: 12, 4: 58, 6: 35, 8: 17, 11: 64 }

async function seedLikeDevTmp(page: Page): Promise<void> {
  const entries = Object.entries(SEED_MINUTES).map(([back, min]) => ({ day: localDay(Number(back)), ms: min * MIN }))
  expect((await addStudy(page, entries)).ok).toBe(true)
  expect((await setGoal(page, 30 * MIN)).ok).toBe(true)
  // 计时器只在挂载时 load 一次：重新加载，让顶栏和面板都从这份库起步
  await page.reload()
  await expect(page.getByTestId('study-elapsed')).toHaveText('23:00')
}

async function openPanel(page: Page): Promise<void> {
  await page.getByTestId('today-open').click()
  await expect(page.getByTestId('today-open')).toHaveAttribute('data-open', 'true')
  await expect(page.locator('[data-testid="checkin-panel"][data-status="ready"]')).toBeVisible()
}

/** 打开浮层并手动开表（浮层里的「继续」）。浮层留着，后面的步骤接着用 */
async function openPanelAndStart(page: Page): Promise<void> {
  await openPanel(page)
  await page.getByTestId('study-toggle').click()
  await expect(page.getByTestId('study-timer')).toHaveAttribute('data-running', 'true')
}

const cell = (page: Page, back: number) => page.locator(`[data-testid="checkin-cell"][data-day="${localDay(back)}"]`)

test.describe('M6-2 面板', () => {
  test('带历史数据：正好 30 格、一行 10 个、最后一格是今天，格子里不写字，档位和读屏文字对', async ({ window }) => {
    await seedLikeDevTmp(window)
    await openPanel(window)

    const cells = window.getByTestId('checkin-cell')
    await expect(cells).toHaveCount(30)
    await expect(cells.last()).toHaveAttribute('data-day', localDay(0))
    await expect(cells.last()).toHaveAttribute('data-today', 'true')
    await expect(cells.first()).toHaveAttribute('data-day', localDay(29))

    // 空档那天：0 档。格子里不写字（PopToday.dc.html），哪天、多久在读屏文字和悬停提示里
    const gap = cell(window, 2)
    await expect(gap).toHaveAttribute('data-tier', '0')
    await expect(gap).toHaveAttribute('data-ms', '0')
    await expect(gap).toHaveText('')
    await expect(gap).toHaveAttribute('aria-label', /没有学习记录$/)

    // 41 分钟那天：3 档。格子里照样不写字，悬停提示和读屏文字是同一句
    const d41 = cell(window, 1)
    await expect(d41).toHaveAttribute('data-tier', '3')
    await expect(d41).toHaveText('')
    await expect(d41).toHaveAttribute('aria-label', /学习 41 分钟$/)
    expect(await d41.getAttribute('title')).toBe(await d41.getAttribute('aria-label'))

    // 五档都出现：12 → 1 档、17 → 2 档、64 → 4 档
    await expect(cell(window, 3)).toHaveAttribute('data-tier', '1')
    await expect(cell(window, 8)).toHaveAttribute('data-tier', '2')
    await expect(cell(window, 11)).toHaveAttribute('data-tier', '4')
    await expect(cell(window, 11)).toHaveAttribute('aria-label', /学习 1 小时 4 分钟$/)

    // 档位真的画成了不同的深浅：没学是白底，越久越深，五档五个颜色
    const shades = await Promise.all(
      [2, 3, 8, 1, 11].map((back) => cell(window, back).evaluate((el) => getComputedStyle(el).backgroundColor)),
    )
    expect(new Set(shades).size, `五档的底色有重复：${shades.join(' / ')}`).toBe(5)
    expect(shades[0]).toBe('rgb(255, 255, 255)')
    expect(shades[4]).toBe('rgb(18, 18, 18)')

    // 总累计 = 各天之和：23+41+12+58+35+17+64 = 250 分钟，7 天。带小时时分钟写「分」（设计稿的写法）
    const total = window.getByTestId('checkin-total')
    await expect(total).toHaveText('累计 4 小时 10 分 · 共 7 天')
    await expect(total).toHaveAttribute('data-ms', String(250 * MIN))

    // 一行 10 个、三行，方格；时间从左到右、从上到下，不按星期对齐
    const boxes = await cells.evaluateAll((els) =>
      els.map((el) => {
        const r = el.getBoundingClientRect()
        return { x: Math.round(r.x), y: Math.round(r.y), w: r.width, h: r.height }
      }),
    )
    expect(new Set(boxes.map((r) => r.y)).size).toBe(3)
    expect(new Set(boxes.map((r) => r.x)).size).toBe(10)
    expect(boxes[9].y).toBe(boxes[0].y)
    expect(boxes[10].y).toBeGreaterThan(boxes[0].y)
    expect(boxes[10].x).toBe(boxes[0].x)
    for (const r of boxes) expect(Math.abs(r.w - r.h)).toBeLessThan(0.6)

    await expect(window.getByTestId('checkin-legend')).toHaveText(/没学.*不到 15 分.*15 分起.*30 分起.*1 小时起/)
    await expect(window.getByTestId('checkin-empty')).toHaveCount(0)
  })

  test('空库：显示空态那句话，不画 30 个空格子', async ({ window }) => {
    await openPanel(window)
    await expect(window.getByTestId('checkin-empty')).toBeVisible()
    await expect(window.getByTestId('checkin-empty')).toContainText('还没有学习记录')
    await expect(window.getByTestId('checkin-cell')).toHaveCount(0)
    await expect(window.getByTestId('checkin-total')).toHaveCount(0)
  })

  /**
   * §9.0 决定 1：库里的今天最多落后 30 秒，刚开表的前 30 秒库里连这一行都没有。
   * 面板只读库的话今天那格是空的（D3 那一刀在这里红）。
   */
  test('计时中打开面板，今天那格跟着走，而库里今天仍是 0 行', async ({ window, userDataDir }) => {
    await openPanelAndStart(window)

    const today = cell(window, 0)
    await expect
      .poll(async () => Number(await today.getAttribute('data-ms')), { timeout: 2_000 })
      .toBeGreaterThan(0)
    const a = Number(await today.getAttribute('data-ms'))
    await expect
      .poll(async () => Number(await today.getAttribute('data-ms')), { timeout: 3_000 })
      .toBeGreaterThan(a)
    await expect(window.getByTestId('checkin-total')).toHaveAttribute('data-days', '1')

    expect(studyRowCount(userDataDir), '库里已经有行了——这条用例就证明不了"叠加"').toBe(0)
  })

  test('按钮再点一下、Esc、点外面都能关', { tag: '@smoke' }, async ({ window }) => {
    const panel = window.getByTestId('today-panel')

    await openPanel(window)
    await window.getByTestId('today-open').click()
    await expect(panel).toHaveCount(0)
    await expect(window.getByTestId('checkin-panel')).toHaveCount(0)
    await expect(window.getByTestId('today-open')).toHaveAttribute('data-open', 'false')

    await openPanel(window)
    await window.keyboard.press('Escape')
    await expect(panel).toHaveCount(0)

    await openPanel(window)
    // 点在浮层里面不关
    await panel.click({ position: { x: 20, y: 10 } })
    await expect(panel).toBeVisible()
    await window.getByTestId('app-body').click({ position: { x: 300, y: 300 } })
    await expect(panel).toHaveCount(0)
  })
})

/* ───────────────────────── M6-3 清零 ───────────────────────── */

/** 种子 7 天、共 250 分钟、目标 30 分钟时的确认框（§9.0 决定 D 逐字） */
const SEED_CONFIRM = '将清除 7 天、共 4 小时 10 分钟的学习记录，不可恢复。每日目标（30 分钟）会保留。'

async function askClear(page: Page): Promise<void> {
  await page.getByTestId('checkin-clear').click()
  await expect(page.getByTestId('checkin-confirm')).toBeVisible()
}

test.describe('M6-3 清零', () => {
  /** C4（去掉二次确认）在这里红 */
  test('带历史数据：点「清零」出确认框，文字和决定 D 逐字一致，库还没动', async ({ window, userDataDir }) => {
    await seedLikeDevTmp(window)
    await openPanel(window)
    await askClear(window)

    await expect(window.getByTestId('checkin-confirm')).toHaveAttribute('role', 'alertdialog')
    await expect(window.getByTestId('checkin-confirm-text')).toHaveText(SEED_CONFIRM)
    await expect(window.getByTestId('checkin-confirm-running')).toHaveCount(0)
    await expect(window.getByTestId('checkin-confirm-ok')).toHaveText('确认清除')
    expect(studyRowCount(userDataDir)).toBe(7)
  })

  /**
   * C10（默认焦点改到确认清除）在这里红。
   * M7-5c（BACKLOG #76）：焦点框**看得出来**、「确认清除」没有框——F1 / F3 / F5 在这里红。
   * askClear 是**鼠标**点开的，正是 :focus-visible 不亮的那条路。
   */
  test('确认框出来时焦点在「取消」上（决定 H），而且看得出来', async ({ window }) => {
    await seedLikeDevTmp(window)
    await openPanel(window)
    await askClear(window)
    await expect(window.getByTestId('checkin-confirm-cancel')).toBeFocused()
    await expect(window.getByTestId('checkin-confirm-ok')).not.toBeFocused()
    await expectVisibleFocusRing(window.getByTestId('checkin-confirm-cancel'))
    await expectNoFocusRing(window.getByTestId('checkin-confirm-ok'))
  })

  /**
   * C2（连目标一起删）、C5（清完不调 load）、C11（刚清完也显示灰字）在这里红。
   * 结果直接读库。
   */
  test('确认清除：库里 0 行、目标还在、顶栏 0:00、浮层里目标照旧，面板原地变空态 + 已清除', async ({
    window,
    userDataDir,
  }) => {
    await seedLikeDevTmp(window)
    const goalBefore = goalRow(userDataDir)
    expect(goalBefore).toEqual({ value: String(30 * MIN) })
    await openPanel(window)
    await askClear(window)
    await window.getByTestId('checkin-confirm-ok').click()

    await expect(window.getByTestId('checkin-cleared')).toHaveText('已清除 7 天、共 4 小时 10 分钟。')
    expect(studyRowCount(userDataDir)).toBe(0)
    expect(goalRow(userDataDir)).toEqual(goalBefore)

    await expect(window.getByTestId('study-elapsed')).toHaveText('0:00')
    await expect(window.getByTestId('study-goal')).toHaveText('目标 30 分钟还差 30:00')

    // 面板没关，原地变空态（决定 12）
    await expect(window.getByTestId('checkin-panel')).toBeVisible()
    await expect(window.getByTestId('checkin-empty')).toBeVisible()
    await expect(window.getByTestId('checkin-cell')).toHaveCount(0)
    await expect(window.getByTestId('checkin-confirm')).toHaveCount(0)
    // 刚清完：按钮禁用，但**不显示**「还没有可清除的记录」（2026-12-02 Xixi 定）
    await expect(window.getByTestId('checkin-clear')).toBeDisabled()
    await expect(window.getByTestId('checkin-clear-none')).toHaveCount(0)
    await expect(window.getByTestId('checkin-error')).toHaveCount(0)
  })

  /** C1（去掉 pause）在这里红：计时器不会变暂停 */
  test('计时中清零：确认框多一行，确认后计时器先暂停、库里清空且不被写回', async ({ window, userDataDir }) => {
    await openPanelAndStart(window)
    await window.waitForTimeout(1_500)
    await askClear(window)

    await expect(window.getByTestId('checkin-confirm-running')).toHaveText('正在计时，确认后会先暂停再清除。')
    // 打开确认框不暂停（决定 3）
    await expect(window.getByTestId('study-timer')).toHaveAttribute('data-running', 'true')

    await window.getByTestId('checkin-confirm-ok').click()
    await expect(window.getByTestId('checkin-cleared')).toBeVisible()
    await expect(window.getByTestId('study-timer')).toHaveAttribute('data-running', 'false')
    // 暂停那一下写进去的是不到 1 分钟的那一段——「共不到 1 分钟」紧贴（Xixi 定）
    await expect(window.getByTestId('checkin-cleared')).toHaveText('已清除 1 天、共不到 1 分钟。')
    expect(studyRowCount(userDataDir)).toBe(0)

    await window.waitForTimeout(2_000)
    expect(studyRowCount(userDataDir)).toBe(0)
    await expect(window.getByTestId('study-elapsed')).toHaveText('0:00')
  })

  /** C3（用打开面板时的旧数）在这里红 */
  test('N 点下去时重取：面板开着时背后又多了一天，确认框里算上它', async ({ window }) => {
    await seedLikeDevTmp(window)
    await openPanel(window)
    await expect(window.getByTestId('checkin-total')).toHaveAttribute('data-days', '7')

    expect((await addStudy(window, [{ day: localDay(5), ms: 10 * MIN }])).ok).toBe(true)
    await askClear(window)
    await expect(window.getByTestId('checkin-confirm-text')).toHaveText(
      '将清除 8 天、共 4 小时 20 分钟的学习记录，不可恢复。每日目标（30 分钟）会保留。',
    )
  })

  test('取消：库没动，计时中取消照样在计时', async ({ window, userDataDir }) => {
    await seedLikeDevTmp(window)
    await openPanelAndStart(window)
    await askClear(window)
    await expect(window.getByTestId('checkin-confirm-running')).toBeVisible()

    await window.getByTestId('checkin-confirm-cancel').click()
    await expect(window.getByTestId('checkin-confirm')).toHaveCount(0)
    await expect(window.getByTestId('checkin-clear')).toBeEnabled()
    await expect(window.getByTestId('study-timer')).toHaveAttribute('data-running', 'true')
    expect(studyRowCount(userDataDir)).toBe(7)
    await expect(window.getByTestId('checkin-cleared')).toHaveCount(0)
  })

  /** C6（N = 0 不禁用）、C7（删掉局部禁用样式）在这里红 */
  test('N = 0：「清零」禁用，而且看得出来；下面一行灰字', async ({ window }) => {
    await openPanel(window)
    await expect(window.getByTestId('checkin-empty')).toBeVisible()
    const btn = window.getByTestId('checkin-clear')
    await expect(btn).toBeDisabled()
    const style = await btn.evaluate((el) => {
      const cs = getComputedStyle(el)
      return { opacity: Number(cs.opacity), cursor: cs.cursor }
    })
    expect(style.opacity).toBeLessThan(1)
    expect(style.cursor).toBe('not-allowed')
    await expect(window.getByTestId('checkin-clear-none')).toBeVisible()
    await expect(window.getByTestId('checkin-clear-none')).toHaveText('还没有可清除的记录')
  })

  /** C9a（加 primary 类）、C9b（实色填充）在这里红 */
  test('「清零」低调：在面板底部、和累计同一行靠右，不是主按钮样式，字号不大于面板正文（决定 G）', async ({ window }) => {
    await seedLikeDevTmp(window)
    await openPanel(window)
    const btn = window.getByTestId('checkin-clear')
    await expect(btn).toBeEnabled()

    const b = (await btn.boundingBox())!
    const grid = (await window.getByTestId('checkin-grid').boundingBox())!
    const total = (await window.getByTestId('checkin-total').boundingBox())!
    expect(b.y).toBeGreaterThanOrEqual(grid.y + grid.height)
    // 累计在左、清零在右，同一行（PopToday.dc.html）
    expect(b.x).toBeGreaterThanOrEqual(total.x + total.width)
    expect(Math.abs(b.y + b.height / 2 - (total.y + total.height / 2))).toBeLessThan(6)
    // 危险操作：红字
    const red = await btn.evaluate((el) => {
      const probe = document.createElement('span')
      probe.style.color = 'var(--bad)'
      el.parentElement!.appendChild(probe)
      const want = getComputedStyle(probe).color
      probe.remove()
      return { want, got: getComputedStyle(el).color }
    })
    expect(red.got).toBe(red.want)

    expect(await btn.evaluate((el) => /primary/.test(el.className))).toBe(false)
    const mine = await btn.evaluate((el) => ({
      bg: getComputedStyle(el).backgroundColor,
      border: getComputedStyle(el).borderTopWidth,
      font: parseFloat(getComputedStyle(el).fontSize),
    }))
    // 没有底色也没有边框：比同一个浮层里的次要按钮「继续」还要轻，更不是墨色实底
    expect(mine.bg, '「清零」有了底色').toBe('rgba(0, 0, 0, 0)')
    expect(mine.border, '「清零」有了边框').toBe('0px')
    const secondary = await window
      .getByTestId('study-toggle')
      .evaluate((el) => getComputedStyle(el).borderTopWidth)
    expect(secondary, '对照：次要按钮是有描边的').toBe('1px')
    const panelFont = await window
      .getByTestId('checkin-panel')
      .evaluate((el) => parseFloat(getComputedStyle(el).fontSize))
    expect(mine.font).toBeLessThanOrEqual(panelFont)
  })
})
