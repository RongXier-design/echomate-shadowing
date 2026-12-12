import { _electron, type ElectronApplication } from '@playwright/test'
import { resolve } from 'node:path'
import {
  CAPTIONS_FIXTURE,
  expect,
  readDb,
  shoot,
  test,
  unhover,
  loadVideo,
  nativePause,
  nativePlay,
} from './fixtures'
import type { StudyResponse, StudyToday } from '@shared/types'

/**
 * `study:add` / `study:today` / `study:setGoal` 的 IPC 契约（v2-M3 §5.4）。
 *
 * 为什么这一组是 E2E 而不是单测：要验的恰恰是**单测验不到的那几层**——
 * preload 到底有没有把这三个方法暴露出去、`ipcMain.handle` 到底有没有注册、
 * 跨进程序列化之后形状还在不在、以及"今天是哪天"在主进程里算出来的
 * 和渲染侧看到的是不是同一天。
 * services/study.ts 的 SQL 语义由 tests/unit/study.test.ts 覆盖。
 *
 * 这一组**一次网络都不打**，而且连视频都不用加载——三条通道都是纯本地查询。
 */

const ROOT = resolve(import.meta.dirname, '../..')

type Page = import('@playwright/test').Page

const addStudy = (page: Page, entries: Array<{ day: string; ms: number }>): Promise<StudyResponse> =>
  page.evaluate((e) => globalThis.window.api.addStudy(e), entries)

const studyToday = (page: Page): Promise<StudyToday> =>
  page.evaluate(() => globalThis.window.api.studyToday())

const setGoal = (page: Page, goalMs: number): Promise<StudyResponse> =>
  page.evaluate((ms) => globalThis.window.api.setStudyGoal(ms), goalMs)

/**
 * 成功时的 today；失败就让用例当场红。
 *
 * 不写成 `(res as any).today`：那样"写失败了"会表现为一条
 * `undefined` 的断言失败，看不出是通道报的失败还是数字不对。
 */
function okToday(res: StudyResponse): StudyToday {
  expect(res.ok, `期望写成功，实际 ${JSON.stringify(res)}`).toBe(true)
  if (!res.ok) throw new Error('unreachable')
  return res.today
}

/**
 * 测试这一侧的"今天"。
 *
 * 刻意**自己按本地年月日拼**，不从被测代码里 import：这条断言要证明的是
 * 主进程算出来的那一天和用户所在时区的今天是同一天，
 * 拿同一个函数去比的话，函数本身错了也照样绿。
 */
function todayHere(): string {
  const d = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

const studyRows = (userDataDir: string) =>
  readDb(userDataDir, (db) =>
    db.prepare('SELECT day, ms FROM study_days ORDER BY day').all() as Array<{
      day: string
      ms: number
    }>,
  )

/** 用同一个 userData 目录再开一次应用（验"关掉再打开还在"、或换个时区启动） */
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

test('preload 暴露了三个方法，空库返回今天 + 0 + 不设目标', async ({ window }) => {
  const types = await window.evaluate(() => ({
    add: typeof globalThis.window.api.addStudy,
    today: typeof globalThis.window.api.studyToday,
    goal: typeof globalThis.window.api.setStudyGoal,
  }))
  expect(types).toEqual({ add: 'function', today: 'function', goal: 'function' })

  const today = await studyToday(window)
  expect(today).toEqual({ day: todayHere(), ms: 0, goalMs: 0 })
})

/**
 * "今天"按**主进程所在时区**算，不是 UTC（§5.4）。
 *
 * ⚠️ 上面那条「空库返回今天」抓不住 UTC / 本地混用：本机是 LA，
 * 一天里有大半天 UTC 日期和本地日期恰好相同，那时 `toISOString().slice(0,10)`
 * 也是绿的。这里拿两个**相差 25 小时**的时区各启动一次主进程——
 * 任何时刻它们俩至少有一个和 UTC 不同日，所以这条在任何时刻都抓得住。
 *
 * 期望值用 `Intl` 在测试侧独立算，不从被测代码 import（同 todayHere 的理由）。
 */
test('今天按主进程所在时区算，不是 UTC', async ({ userDataDir }) => {
  // UTC+14 和 UTC-11：没有夏令时，相差 25 小时
  for (const tz of ['Pacific/Kiritimati', 'Pacific/Niue']) {
    const app2 = await relaunch(userDataDir, { TZ: tz })
    try {
      const w2 = await app2.firstWindow()
      await w2.waitForLoadState('domcontentloaded')

      // en-CA 的 short 日期就是 YYYY-MM-DD
      const expected = new Intl.DateTimeFormat('en-CA', {
        timeZone: tz,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).format(new Date())

      expect((await studyToday(w2)).day, tz).toBe(expected)
    } finally {
      await app2.close()
    }
  }
})

test('study:add 的返回形状：ok + 今天是哪天 / 今天多少 / 目标多少', async ({ window }) => {
  const res = await addStudy(window, [{ day: todayHere(), ms: 30_000 }])

  // 判别联合在跨进程之后还得是判别联合（v0 的 CaptionsResponse 同一形状）
  expect(Object.keys(res).sort()).toEqual(['ok', 'today'])

  const got = okToday(res)
  // 一个一个字段地钉：跨进程序列化丢字段是静默的，
  // 界面上只表现为"计时器那一格空着"
  expect(got.day).toBe(todayHere())
  expect(got.ms).toBe(30_000)
  expect(got.goalMs).toBe(0)

  // 多出来的字段也要拦住：回执背着整张表走意味着类型漂了
  expect(Object.keys(got).sort()).toEqual(['day', 'goalMs', 'ms'])
})

/**
 * **最要紧的一条。** 写成覆盖的话，每 30 秒一次的增量会让一天的累计
 * 永远停在 30 秒左右，而且一声不响。
 */
test('study:add 是累加不是覆盖，库里一天只有一行', async ({ window, userDataDir }) => {
  const day = todayHere()

  expect(okToday(await addStudy(window, [{ day, ms: 30_000 }])).ms).toBe(30_000)
  expect(okToday(await addStudy(window, [{ day, ms: 30_000 }])).ms).toBe(60_000)
  expect(okToday(await addStudy(window, [{ day, ms: 1_234 }])).ms).toBe(61_234)

  expect(studyRows(userDataDir)).toEqual([{ day, ms: 61_234 }])
})

/**
 * 跨 0 点那一跳同时带两天进来（§5.2）。这是"跨天"这件事的 IPC 那一半——
 * 拆分本身由 tests/unit/study-day.test.ts 覆盖。
 */
test('一次带两天就落两行，返回的是其中"今天"那一天', async ({ window, userDataDir }) => {
  const day = todayHere()
  const other = '2026-01-02' // 刻意不是今天

  const got = okToday(
    await addStudy(window, [
      { day: other, ms: 1_800 },
      { day, ms: 200 },
    ]),
  )

  // 回执永远只回答"今天多少"，不是这一批的总和
  expect(got.ms).toBe(200)

  expect(studyRows(userDataDir)).toEqual(
    [
      { day: other, ms: 1_800 },
      { day, ms: 200 },
    ].sort((a, b) => a.day.localeCompare(b.day)),
  )
})

/**
 * IPC 入参不是函数调用，渲染进程递过来什么都有可能。
 * 不挡的话异常会在主进程抛、在渲染侧变成一个没人接的 rejected promise——
 * 界面上表现为"计时器的数字再也不涨了"，而且没有任何线索。
 */
test('study:add 收到非数组 / 坏数据时不抛异常，也不写垃圾进库', async ({
  window,
  userDataDir,
}) => {
  const day = todayHere()
  await addStudy(window, [{ day, ms: 5_000 }])

  const notArray = await window.evaluate(() =>
    (globalThis.window.api.addStudy as unknown as (v: unknown) => Promise<StudyResponse>)('nope'),
  )
  // 库是好的，这一批只是没东西可写 —— 仍然是 ok，不是失败
  expect(okToday(notArray).ms).toBe(5_000)

  const junk = await window.evaluate(() =>
    (
      globalThis.window.api.addStudy as unknown as (v: unknown) => Promise<StudyResponse>
    )([
      { day: '2026-13-45', ms: 1_000 },
      { day: '2026-10-12', ms: -9_000 },
      { day: '2026-10-12', ms: Number.NaN },
      null,
      42,
    ]),
  )
  expect(okToday(junk).ms).toBe(5_000)

  // 库里仍然只有那一行，没有负数、没有 2026-13-45
  expect(studyRows(userDataDir)).toEqual([{ day, ms: 5_000 }])
})

test('study:setGoal 存得住、读得回来，0 = 不设目标', async ({ window }) => {
  expect(okToday(await setGoal(window, 30 * 60_000)).goalMs).toBe(30 * 60_000)
  expect((await studyToday(window)).goalMs).toBe(30 * 60_000)

  expect(okToday(await setGoal(window, 0)).goalMs).toBe(0)
  expect((await studyToday(window)).goalMs).toBe(0)
})

/**
 * 「达成目标时响一声」的开关（v2.2）。**默认关**，只认严格的 true——
 * 一个坏入参把它读成"开"，用户会在毫无准备时听到一声响。
 */
test('study:getBeep / setBeep：默认关，存得住，脏值一律当关', async ({ window }) => {
  const get = () => window.evaluate(() => globalThis.window.api.getStudyBeep())
  const set = (v: unknown) =>
    window.evaluate(
      (x) => (globalThis.window.api.setStudyBeep as unknown as (v: unknown) => Promise<boolean>)(x),
      v,
    )

  expect(await get()).toBe(false)
  expect(await set(true)).toBe(true)
  expect(await get()).toBe(true)

  for (const dirty of ['true', 1, null, {}]) {
    expect(await set(dirty), `${JSON.stringify(dirty)} 被当成了开`).toBe(false)
    expect(await get()).toBe(false)
  }
})

test('study:setGoal 的脏值被钳住，不让它进库', async ({ window, userDataDir }) => {
  const bad = await window.evaluate(() =>
    (globalThis.window.api.setStudyGoal as unknown as (v: unknown) => Promise<StudyResponse>)('abc'),
  )
  expect(okToday(bad).goalMs).toBe(0)

  const tooBig = okToday(await setGoal(window, 999 * 60 * 60 * 1000))
  expect(tooBig.goalMs).toBe(24 * 60 * 60 * 1000)

  const stored = readDb(userDataDir, (db) =>
    db.prepare("SELECT value FROM settings WHERE key = 'study.timer.goalMs'").get(),
  )
  expect(stored).toEqual({ value: String(24 * 60 * 60 * 1000) })
})

/**
 * 目标和累计都在库里，再开一次应用都还在（§5.1：今天累计接着算）。
 *
 * 和别处的重启用例一样**不关第一个实例**（WAL 允许并发读，数据早已提交）。
 * "退出那一刻正在计时的那段补写进去没有"是另一回事，由第 5 步的用例验。
 */
test('再开一次应用：今天累计和目标都还在', async ({ window, userDataDir }) => {
  const day = todayHere()
  await addStudy(window, [{ day, ms: 12_345 }])
  await setGoal(window, 20 * 60_000)

  const again = await relaunch(userDataDir)
  try {
    const w2 = await again.firstWindow()
    await w2.waitForLoadState('domcontentloaded')

    expect(await studyToday(w2)).toEqual({ day, ms: 12_345, goalMs: 20 * 60_000 })
  } finally {
    await again.close()
  }
})

// ---------------------------------------------------------------------------
// 界面：顶栏的「今日已练」和它的浮层（v2.2）
// ---------------------------------------------------------------------------

const VIDEO_URL = 'https://www.youtube.com/watch?v=UF8uR6Z6KLc'

/** 顶栏上那串时间（用户真正看见的东西） */
const shown = (page: Page) => page.getByTestId('study-elapsed').innerText()

/** 精确的今天累计（毫秒）。显示那串按秒取整，拿它比毫秒会差最多一秒 */
async function shownMs(page: Page): Promise<number> {
  return Number(await page.getByTestId('study-timer').getAttribute('data-today-ms'))
}

/**
 * 等到**可见的那串数字**真的变了。
 *
 * 刻意盯 innerText 而不是 data-today-ms：§5.5 要求"验证用户真的看得见"。
 * 只断言属性的话，哪天格式化函数崩了、界面显示 NaN，这条照样绿。
 */
async function waitShownChange(page: Page, from: string): Promise<string> {
  await expect
    .poll(() => shown(page), { timeout: 8_000, message: `计时器的数字一直停在 ${from}` })
    .not.toBe(from)
  return shown(page)
}

const running = (page: Page, on: boolean) =>
  page.locator(`[data-testid="study-timer"][data-running="${on}"]`)

/** 打开「今日已练」浮层（已经开着就不动） */
async function openToday(page: Page): Promise<void> {
  const btn = page.getByTestId('today-open')
  if ((await btn.getAttribute('data-open')) !== 'true') await btn.click()
  await expect(page.getByTestId('today-panel')).toBeVisible()
}

/**
 * 手动开表：浮层里的「继续」。
 *
 * 正常使用时表是开始播放时自动走的；这里走手动入口，是因为大多数用例要的只是
 * "表在走"，不想为此加载一个视频。自动那条路由下面「开始跟读时自动计时」单独验。
 */
async function startTimer(page: Page): Promise<void> {
  await openToday(page)
  await expect(page.getByTestId('study-toggle')).toHaveText('继续')
  await page.getByTestId('study-toggle').click()
  await expect(running(page, true)).toBeVisible()
}

async function pauseTimer(page: Page): Promise<void> {
  await openToday(page)
  await expect(page.getByTestId('study-toggle')).toHaveText('暂停')
  await page.getByTestId('study-toggle').click()
  await expect(running(page, false)).toBeVisible()
}

/** 加载替身视频并开始播放 */
async function loadAndPlay(page: Page): Promise<void> {
  await loadVideo(page, VIDEO_URL)
  // 没有应用自己的播放键：「继续」从第一句开始播
  await page.getByTestId('shadow-continue').click()
  await expect(page.locator('[data-testid="player-status"][data-status="playing"]')).toBeVisible()
}

test('「今日已练」在三个页面和设置页上都看得见', async ({ window }) => {
  for (const tab of ['play', 'vocab', 'review']) {
    await window.getByTestId(`tab-${tab}`).click()
    await expect(window.getByTestId('today-open')).toBeVisible()
    await expect(window.getByTestId('today-open')).toHaveText('今日已练 0:00')
  }
  await window.getByTestId('settings-open').click()
  await expect(window.getByTestId('settings-panel')).toBeVisible()
  await expect(window.getByTestId('today-open')).toBeVisible()
})

/**
 * **开始跟读时自动计时**（v2.2）。
 *
 * 原来要手动点顶栏的「开始学习」——它是刚启动时整个窗口里唯一的实色按钮，
 * 第一次用的人会把它当成第一步，点了之后什么都没发生。现在视频一开始播表就走。
 */
test('开始跟读时自动计时：不用点任何计时按钮，播放一开始数字就在走', async ({ window }) => {
  await expect(window.getByTestId('study-elapsed')).toHaveText('0:00')
  // 那颗主按钮没有了；手动入口只在浮层里
  await expect(window.getByTestId('study-toggle')).toHaveCount(0)

  // 光加载、还没播：表不走
  await loadVideo(window, VIDEO_URL)
  await expect(running(window, false)).toBeVisible()

  await window.getByTestId('shadow-continue').click()
  await expect(running(window, true)).toBeVisible()
  const after = await waitShownChange(window, '0:00')
  // 走的是秒，不是跳到别的什么值
  expect(after).toMatch(/^0:0[1-9]$/)
  // 再等一秒以上，继续在涨
  await waitShownChange(window, after)
})

test('浮层里点「暂停」就停住；再次播放会重新自动开始', async ({ window }) => {
  await loadAndPlay(window)
  await expect(running(window, true)).toBeVisible()
  await waitShownChange(window, '0:00')

  // 先把视频停下，再暂停计时（反过来的话视频还在播，看不出"停住"是谁的功劳）
  await nativePause(window)
  await expect(window.locator('[data-testid="player-status"][data-status="paused"]')).toBeVisible()
  await pauseTimer(window)
  const paused = await shown(window)
  const pausedMs = await shownMs(window)

  // 暂停之后等两秒，毫秒和显示都一动不动
  await window.waitForTimeout(2_000)
  expect(await shown(window)).toBe(paused)
  expect(await shownMs(window)).toBe(pausedMs)

  // 再次播放：表自己又走起来了，不用回浮层点「继续」
  await window.keyboard.press('Escape')
  await nativePlay(window)
  await expect(window.locator('[data-testid="player-status"][data-status="playing"]')).toBeVisible()
  await expect(running(window, true)).toBeVisible()
  await waitShownChange(window, paused)
})

/**
 * 表开了之后，在 EchoMate 里面**什么时候停只看用户**（切到别的应用会停，见「切走就停」那一组）。
 *
 * 切到生词本、把视频暂停，计时都照常走。
 * 哪天有人加上"切页就停表"或"只在播放时计时"，这一条当场红。
 */
test('切到生词本、视频暂停时，数字仍在走', async ({ window }) => {
  await loadAndPlay(window)
  await expect(running(window, true)).toBeVisible()

  // ① 切到生词本：换了页面，表照样走
  await window.getByTestId('tab-vocab').click()
  await expect(window.getByTestId('today-open')).toBeVisible()
  const onVocab = await shown(window)
  await waitShownChange(window, onVocab)

  // ② 回跟读页把视频暂停：视频停了，学习计时**没停**
  await window.getByTestId('tab-play').click()
  // 没有应用自己的播放键了：停视频走播放器原生的暂停键
  await nativePause(window)
  await expect(window.locator('[data-testid="player-status"][data-status="paused"]')).toBeVisible()
  await expect(running(window, true)).toBeVisible()
  const whilePaused = await shown(window)
  await waitShownChange(window, whilePaused)
})

/**
 * 状态要**如实、而且看得出来**。
 * 只断言"数字不变"是不够的：一个停住的数字和一个走得慢的数字长得一样。
 * 浮层里用"圆点 + 文字"说状态，按钮说"点我会怎样"，两样分开。
 */
test('浮层里的状态如实：已暂停 / 计时中，按钮是「继续」/「暂停」', async ({ window }) => {
  await openToday(window)

  // 一上来就是暂停态
  await expect(window.getByTestId('study-toggle')).toHaveText('继续')
  const mark = window.getByTestId('study-paused')
  await expect(mark).toHaveText('已暂停')
  // 真的占着地方、真的能看见——样式被谁改没了的话这里会红
  const box = await mark.boundingBox()
  expect(box, '「已暂停」没有占位，等于用户看不见').not.toBeNull()
  expect(box!.width).toBeGreaterThan(0)
  expect(box!.height).toBeGreaterThan(0)
  await expect(window.getByTestId('study-state')).toHaveCount(0)

  await window.getByTestId('study-toggle').click()
  await expect(window.getByTestId('study-toggle')).toHaveText('暂停')
  await expect(window.getByTestId('study-state')).toHaveText('计时中')
  // 计时中不该再说"已暂停"
  await expect(window.getByTestId('study-paused')).toHaveCount(0)

  // 浮层里的时间和顶栏上的是同一个数，一起走
  await waitShownChange(window, '0:00')
  await expect(window.getByTestId('today-elapsed')).toHaveText(await shown(window))

  await window.getByTestId('study-toggle').click()
  await expect(window.getByTestId('study-toggle')).toHaveText('继续')
  await expect(window.getByTestId('study-paused')).toBeVisible()
})

/**
 * 「暂停 / 继续」是**次要按钮**：白底描边，不是墨色实底。
 * 计时是自动走的，正常情况下不用碰它；实色主按钮一屏只留给最该点的那一个。
 */
test('「暂停 / 继续」是次要按钮，不是实色底', async ({ window }) => {
  await openToday(window)
  const look = async () => {
    await unhover(window) // BACKLOG #54
    return window.getByTestId('study-toggle').evaluate((el) => {
      const s = getComputedStyle(el)
      return { bg: s.backgroundColor, border: s.borderTopWidth, cursor: s.cursor }
    })
  }

  expect(await look(), '「继续」的长相不对').toEqual({ bg: 'rgb(255, 255, 255)', border: '1px', cursor: 'pointer' })
  await window.getByTestId('study-toggle').click()
  await expect(window.getByTestId('study-toggle')).toHaveText('暂停')
  expect((await look()).bg, '「暂停」成了实色底').toBe('rgb(255, 255, 255)')

  // 能点的东西悬停要有变化
  const before = (await look()).bg
  await window.getByTestId('study-toggle').hover()
  const hovered = await window.getByTestId('study-toggle').evaluate((el) => getComputedStyle(el).backgroundColor)
  expect(hovered, '悬停时背景没有变化').not.toBe(before)
})

/** 关掉应用再打开：累计还在，而且**是暂停态**（§5.2：不自己续计） */
test('再开一次应用：今天累计还在，状态是暂停', async ({ window, userDataDir }) => {
  await startTimer(window)
  await waitShownChange(window, '0:00')
  await pauseTimer(window)

  const stored = studyRows(userDataDir)
  expect(stored).toHaveLength(1)
  expect(stored[0].ms).toBeGreaterThan(0)

  const again = await relaunch(userDataDir)
  try {
    const w2 = await again.firstWindow()
    await w2.waitForLoadState('domcontentloaded')

    // 累计读回来了（显示的不是 0:00）
    await expect
      .poll(() => shownMs(w2), { timeout: 8_000 })
      .toBeGreaterThanOrEqual(stored[0].ms)

    // 但表是停着的，不会自己接着走
    await expect(running(w2, false)).toBeVisible()
    await openToday(w2)
    await expect(w2.getByTestId('study-toggle')).toHaveText('继续')

    const idle = await shown(w2)
    await w2.waitForTimeout(2_000)
    expect(await shown(w2)).toBe(idle)
  } finally {
    await again.close()
  }
})

/** 跨一小时显示成 h:mm:ss（§5.3 补充）。库里先塞一小时，再开应用 */
test('超过一小时显示成 h:mm:ss，不会出现 65:30', async ({ window, userDataDir }) => {
  // 直接通过通道塞，不等一小时
  await addStudy(window, [{ day: todayHere(), ms: 65 * 60_000 + 30_000 }])

  const again = await relaunch(userDataDir)
  try {
    const w2 = await again.firstWindow()
    await w2.waitForLoadState('domcontentloaded')

    await expect(w2.getByTestId('study-elapsed')).toHaveText('1:05:30')
  } finally {
    await again.close()
  }
})

/**
 * 最小窗口宽度下，「今日已练」不和报头糊在一起，也不换行。
 *
 * 量的是**最宽的那种内容**：跨十小时（`hh:mm:ss`）。平时那串 `0:05` 当然不会相交，
 * 拿它测等于什么都没测。
 */
test('最小窗口宽度下，「今日已练」和报头不相交、不换行', async ({ window, app }) => {
  await addStudy(window, [{ day: todayHere(), ms: 10 * 60 * 60_000 + 5 * 60_000 + 30_000 }])
  // 计时器只在挂载时 load 一次，所以要重新读一遍页面
  await window.reload()
  await expect(window.getByTestId('study-elapsed')).toHaveText('10:05:30')

  /**
   * 最小宽度**从应用自己那儿问**，不写死在用例里：不管 minWidth 是多少，
   * 下面的几何检查都在**它真正允许的最窄处**做。
   */
  const [declared] = await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].getMinimumSize(),
  )
  expect(declared, 'BrowserWindow 没声明 minWidth，窗口能被拖到任意窄').toBeGreaterThan(0)

  // 按到比它还窄，让 Electron 自己钳回去——钳不住的话上面那个声明只是装饰
  const [width] = await app.evaluate(({ BrowserWindow }, target) => {
    const win = BrowserWindow.getAllWindows()[0]
    win.setSize(target, 820)
    return win.getSize()
  }, Math.max(200, declared - 200))
  expect(width, 'minWidth 声明了但没钳住').toBe(declared)

  // 等布局按新宽度落定
  await expect
    .poll(() => window.evaluate(() => globalThis.window.innerWidth), { timeout: 5_000 })
    .toBe(declared)

  const today = (await window.getByTestId('today-open').boundingBox())!
  const brand = (await window.getByTestId('app-brand').boundingBox())!

  /**
   * 要求的不只是"不相交"，而是**至少留 10px**（Xixi 2026-10-13 定）。
   * 1px 余量等于没有余量：字体渲染在别的机器 / 别的系统字号下就能差这么多。
   */
  const gap = brand.x - (today.x + today.width)
  expect(gap, `最小宽度 ${declared} 下「今日已练」和报头只剩 ${Math.round(gap)}px`).toBeGreaterThanOrEqual(10)
  // 一行字的高度：12px 的字、1.6 的行高是 19px 左右，换行就会翻倍
  expect(today.height, '「今日已练」换行了').toBeLessThan(26)

  // 顺带：这个宽度下整页也不该出现横向滚动条
  const overflow = await window.evaluate(
    () => document.documentElement.scrollWidth - globalThis.window.innerWidth,
  )
  expect(overflow, '最小宽度下出现了横向滚动').toBeLessThanOrEqual(1)
})

/**
 * 数字变宽**不许推动报头和导航**。
 *
 * 报头那一行是 `minmax(0, 1fr) auto minmax(0, 1fr)`：两侧等宽，中间永远在正中。
 * 改成 space-between 之类的写法，报头会跟着左边读数的宽度左右漂——
 * 从 `0:05` 跳到 `10:05:30` 时被推一下。
 */
test('读数变宽时报头和导航不移位', async ({ window }) => {
  await expect(window.getByTestId('study-elapsed')).toHaveText('0:00')
  const brandBefore = (await window.getByTestId('app-brand').boundingBox())!
  const tabBefore = (await window.getByTestId('tab-review').boundingBox())!

  await addStudy(window, [{ day: todayHere(), ms: 10 * 60 * 60_000 + 5 * 60_000 + 30_000 }])
  await window.reload()
  await expect(window.getByTestId('study-elapsed')).toHaveText('10:05:30')

  const brandAfter = (await window.getByTestId('app-brand').boundingBox())!
  const tabAfter = (await window.getByTestId('tab-review').boundingBox())!
  expect(Math.abs(brandAfter.x - brandBefore.x), '读数变宽把报头推走了').toBeLessThanOrEqual(1)
  expect(Math.abs(tabAfter.x - tabBefore.x), '读数变宽把「复习」推走了').toBeLessThanOrEqual(1)
})

// ---------------------------------------------------------------------------
// 浮层：打开 / 关闭、今日目标
// ---------------------------------------------------------------------------

test('浮层里三样都在：今天、今日目标、近 30 天', async ({ window }) => {
  await openToday(window)
  const panel = window.getByTestId('today-panel')
  await expect(panel.getByTestId('today-elapsed')).toHaveText('0:00')
  await expect(panel.getByTestId('study-toggle')).toBeVisible()
  await expect(panel.getByTestId('study-goal-options')).toBeVisible()
  await expect(panel.locator('[data-testid="checkin-panel"][data-status="ready"]')).toBeVisible()
  await expect(panel.getByTestId('checkin-clear')).toBeVisible()
})

test('今日目标：选一档存得住、浮层不关，点外面和 Esc 都能关', async ({ window, userDataDir }) => {
  const panel = window.getByTestId('today-panel')
  await expect(panel).toHaveCount(0)

  // ① 打开 → 选 30 分钟 → 浮层**留着**（进度条当场出现，用户要看的就是它）
  await window.getByTestId('today-open').click()
  await expect(panel).toBeVisible()
  // 没设目标：进度那一段整段不出现（没有"几分之几"可言）
  await expect(window.getByTestId('study-goal')).toHaveCount(0)
  await expect(window.getByTestId('study-goal-none')).toHaveAttribute('data-on', 'true')
  await window.getByTestId('study-goal-30').click()
  // 左边是目标、右边是倒计时，和上面的大数字同一种写法
  await expect(window.getByTestId('study-goal')).toHaveText('目标 30 分钟还差 30:00')
  await expect(window.getByTestId('study-goal-left')).toHaveText('还差 30:00')
  await expect(panel).toBeVisible()
  // 选中的那一档看得出来（不然用户不知道现在设的是多少）
  await expect(window.getByTestId('study-goal-30')).toHaveAttribute('data-on', 'true')
  await expect(window.getByTestId('study-goal-30')).toHaveAttribute('aria-pressed', 'true')
  await expect(window.getByTestId('study-goal-20')).toHaveAttribute('data-on', 'false')
  // 真的落库了
  expect(
    readDb(userDataDir, (db) => db.prepare("SELECT value FROM settings WHERE key = 'study.timer.goalMs'").get()),
  ).toEqual({ value: String(30 * 60_000) })

  // ② 点外面关闭
  await window.getByTestId('tabs').click({ position: { x: 5, y: 5 } })
  await expect(panel).toHaveCount(0)

  // ③ 再点一下按钮是关（它是个开关）
  await window.getByTestId('today-open').click()
  await expect(panel).toBeVisible()
  await window.getByTestId('today-open').click()
  await expect(panel).toHaveCount(0)

  // ④ Esc 关闭
  await window.getByTestId('today-open').click()
  await expect(panel).toBeVisible()
  await window.keyboard.press('Escape')
  await expect(panel).toHaveCount(0)

  // ⑤ 「不设」把目标去掉
  await window.getByTestId('today-open').click()
  await window.getByTestId('study-goal-none').click()
  await expect(window.getByTestId('study-goal')).toHaveCount(0)
  await expect(window.getByTestId('study-progress')).toHaveCount(0)
})

test('目标重启之后还在，浮层里的档位也回显', async ({ window, userDataDir }) => {
  await openToday(window)
  await window.getByTestId('study-goal-45').click()
  await expect(window.getByTestId('study-goal')).toContainText('目标 45 分钟')

  const again = await relaunch(userDataDir)
  try {
    const w2 = await again.firstWindow()
    await w2.waitForLoadState('domcontentloaded')

    await openToday(w2)
    await expect(w2.getByTestId('study-goal')).toContainText('目标 45 分钟')
    await expect(w2.getByTestId('study-goal-45')).toHaveAttribute('data-on', 'true')
  } finally {
    await again.close()
  }
})

/**
 * 入口是个真 `<button>`：换成加了 onClick 的 `<span>` 的话，
 * 既 Tab 不到也响应不了 Enter，而它是计时、目标、打卡三样东西的唯一入口。
 */
test('「今日已练」是真按钮：键盘 Enter / 空格都能打开，手形光标，悬停变色', async ({ window }) => {
  const btn = window.getByTestId('today-open')
  const panel = window.getByTestId('today-panel')
  expect(await btn.evaluate((el) => el.tagName)).toBe('BUTTON')
  await expect(btn).toHaveAttribute('aria-expanded', 'false')

  await btn.focus()
  await expect(btn).toBeFocused()
  await window.keyboard.press('Enter')
  await expect(panel).toBeVisible()
  await expect(btn).toHaveAttribute('aria-expanded', 'true')
  await window.keyboard.press('Escape')
  await expect(panel).toHaveCount(0)

  await btn.focus()
  await window.keyboard.press(' ')
  await expect(panel).toBeVisible()
  await window.keyboard.press('Escape')

  // 它长得像一行小字，不给光标和悬停变化的话没人会去点
  expect(await btn.evaluate((el) => getComputedStyle(el).cursor)).toBe('pointer')
  /*
    ⚠️ 基线必须在**没有悬停**的状态下读（BACKLOG #54）。不清 hover 的话，
    物理光标正好压在这一段时 before 本身就是悬停色，下面那条"不相等"恒假。
  */
  await btn.blur()
  await unhover(window)
  const before = await btn.evaluate((el) => getComputedStyle(el).color)
  await btn.hover()
  const after = await btn.evaluate((el) => getComputedStyle(el).color)
  expect(after, '悬停时颜色没有变化，看不出可以点').not.toBe(before)
})

// ---------------------------------------------------------------------------
// 达成目标：进度条和数字变绿，没有横幅，声音默认关
// ---------------------------------------------------------------------------

/**
 * 把页面里的 AudioContext 换成一个只计数的替身。
 *
 * 提示音是 WebAudio 现场合成的（见 src/store/study.ts 的 playBeep），它在响的那一刻
 * 才去读 `window.AudioContext`，所以换掉全局的构造器就能数"响了几次"，不用真出声。
 */
async function countBeeps(page: Page): Promise<() => Promise<number>> {
  await page.evaluate(() => {
    const w = globalThis.window as unknown as { __beeps: number; AudioContext: unknown }
    w.__beeps = 0
    const node = () => ({
      connect: (next: unknown) => next,
      start() {},
      stop() {},
      type: '',
      frequency: { value: 0 },
      gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} },
    })
    w.AudioContext = class {
      currentTime = 0
      destination = {}
      constructor() {
        w.__beeps += 1
      }
      createOscillator = node
      createGain = node
      close() {}
    }
  })
  return () => page.evaluate(() => (globalThis.window as unknown as { __beeps: number }).__beeps)
}

/**
 * **不加测试时钟开关**：通道收的是毫秒、界面只给分钟档，
 * 所以这里直接把目标设成 2 秒，放着真的走 2 秒就到了。
 */
test('达成目标：进度条和数字变绿，不弹横幅、不响，播放和计时都没停', async ({ window }) => {
  /*
    顺序要紧：先设目标、reload 让计时器读到它，**再**加载视频。
    反过来的话 reload 会把已加载的视频冲掉（字幕和播放器都只在内存里）。
  */
  await setGoal(window, 2_000)
  await window.reload()
  const beeps = await countBeeps(window)

  /*
    "没有横幅"怎么量：顶栏下面紧接着就是页面本身。两者之间只要多出任何一条东西，
    这个缝就不是 0 了（顶栏下以前有一块专门放提示条的区域，现在整个没有了）。
  */
  const gapUnderTopbar = () =>
    window.evaluate(() => {
      const q = (id: string) => document.querySelector(`[data-testid="${id}"]`)!.getBoundingClientRect()
      return q('app-body').top - q('topbar').bottom
    })
  expect(await gapUnderTopbar()).toBe(0)

  // 开始播放 → 自动计时 → 两秒后达成
  await loadAndPlay(window)
  await expect(window.locator('[data-testid="study-timer"][data-reached="true"]')).toBeVisible({ timeout: 10_000 })

  // 反馈在浮层里：进度条满了、大数字标成已达成、右边那半句写「已达成」
  await openToday(window)
  await expect(window.getByTestId('study-goal')).toHaveAttribute('data-reached', 'true')
  await expect(window.getByTestId('study-progress')).toHaveAttribute('aria-valuenow', '100')
  await expect(window.getByTestId('today-elapsed')).toHaveAttribute('data-reached', 'true')
  await expect(window.getByTestId('study-goal-left')).toHaveText('已达成')
  await window.keyboard.press('Escape')

  // 没有横幅：顶栏和页面之间没有多出东西，那条旧的提醒也不存在
  expect(await gapUnderTopbar(), '达成目标时顶栏下面多出了一条东西').toBe(0)
  await expect(window.getByTestId('study-reminder')).toHaveCount(0)

  // 播放**没停**、计时**没停**
  await expect(window.locator('[data-testid="player-status"][data-status="playing"]')).toBeVisible()
  await expect(running(window, true)).toBeVisible()
  const atReach = await shown(window)
  await waitShownChange(window, atReach)

  // 默认关：一声都没响
  expect(await beeps(), '提示音默认应该是关的').toBe(0)
})

test('设置里打开「达成目标时响一声」：达成那一刻响一次，开关存得住', async ({ window, userDataDir }) => {
  await setGoal(window, 2_000)
  await window.reload()

  await window.getByTestId('settings-open').click()
  const sw = window.getByTestId('study-beep')
  // 默认关，而且是个真开关
  await expect(sw).toHaveAttribute('role', 'switch')
  await expect(sw).toHaveAttribute('aria-checked', 'false')
  // 没碰过就不写库
  expect(
    readDb(userDataDir, (db) => db.prepare("SELECT value FROM settings WHERE key = 'study.timer.beep'").get()),
  ).toBeUndefined()

  await sw.click()
  await expect(sw).toHaveAttribute('aria-checked', 'true')
  expect(
    readDb(userDataDir, (db) => db.prepare("SELECT value FROM settings WHERE key = 'study.timer.beep'").get()),
  ).toEqual({ value: '1' })

  // 重新加载页面：开关还开着
  await window.reload()
  await window.getByTestId('settings-open').click()
  await expect(window.getByTestId('study-beep')).toHaveAttribute('aria-checked', 'true')
  // 设置是模态浮层，盖着顶栏：先关掉才点得到「今日已练」
  await window.keyboard.press('Escape')
  await expect(window.getByTestId('settings-panel')).toHaveCount(0)

  const beeps = await countBeeps(window)
  await startTimer(window)
  await expect(window.locator('[data-testid="study-timer"][data-reached="true"]')).toBeVisible({ timeout: 10_000 })
  await expect.poll(beeps).toBe(1)

  // 继续学也只响这一次
  await window.waitForTimeout(2_500)
  expect(await beeps()).toBe(1)

  // 关掉：库里是 '0'
  await window.keyboard.press('Escape')
  await expect(window.getByTestId('today-panel')).toHaveCount(0)
  await window.getByTestId('settings-open').click()
  await window.getByTestId('study-beep').click()
  await expect(window.getByTestId('study-beep')).toHaveAttribute('aria-checked', 'false')
  expect(
    readDb(userDataDir, (db) => db.prepare("SELECT value FROM settings WHERE key = 'study.timer.beep'").get()),
  ).toEqual({ value: '0' })
})

/** 重启之后今天已达标：进度一上来就是达成的样子，而且**不补响**（§5.4） */
test('重启后今天已达标：进度是达成的样子，继续学也不响', async ({ window, userDataDir }) => {
  await setGoal(window, 60_000)
  await addStudy(window, [{ day: todayHere(), ms: 90_000 }])
  await window.evaluate(() => globalThis.window.api.setStudyBeep(true))

  const again = await relaunch(userDataDir)
  try {
    const w2 = await again.firstWindow()
    await w2.waitForLoadState('domcontentloaded')
    await expect(w2.getByTestId('study-elapsed')).toHaveText('1:30')
    const beeps = await countBeeps(w2)

    await startTimer(w2)
    await expect(w2.getByTestId('study-goal')).toHaveAttribute('data-reached', 'true')
    await w2.waitForTimeout(2_500)
    expect(await beeps(), '今天早就达成了，重启后又响了一次').toBe(0)
  } finally {
    await again.close()
  }
})

/** 设置里的「每日目标」和「今日已练」浮层里的是同一份 */
test('设置里的每日目标和「今日已练」浮层里的是同一份', async ({ window }) => {
  await window.getByTestId('settings-open').click()
  await expect(window.getByTestId('daily-goal-none')).toHaveAttribute('data-on', 'true')
  await window.getByTestId('daily-goal-60').click()
  await expect(window.getByTestId('daily-goal-60')).toHaveAttribute('data-on', 'true')
  await expect(window.getByTestId('goal-settings')).toHaveAttribute('data-goal-ms', String(60 * 60_000))

  // 两个浮层不会同时开着：设置盖住了顶栏，关掉它才点得到「今日已练」
  await window.getByTestId('settings-close').click()
  await openToday(window)
  await expect(window.getByTestId('study-goal')).toContainText('目标 60 分钟')
  await expect(window.getByTestId('study-goal-60')).toHaveAttribute('data-on', 'true')

  // 反过来：「今日已练」里改，设置里跟着变
  await window.getByTestId('study-goal-20').click()
  await window.keyboard.press('Escape')
  await expect(window.getByTestId('today-panel')).toHaveCount(0)
  await window.getByTestId('settings-open').click()
  await expect(window.getByTestId('daily-goal-20')).toHaveAttribute('data-on', 'true')
})

// ---------------------------------------------------------------------------
// §5.2 的兜底：真实主进程的 powerMonitor 与退出流程
// ---------------------------------------------------------------------------

/**
 * 这一组验的是**单测验不到的那一层**：`powerMonitor` 的事件到底有没有接上、
 * preload 到底有没有把那条推送通道暴露出去、以及**退出时那一段真的落库了没有**
 * （关库和写库的先后顺序只有真实主进程里才看得出来）。
 * 累加语义本身由 tests/unit/study-store.test.ts 覆盖。
 */

/**
 * 用**真实 Cmd+Q 的那条路**退出，并等进程真的死掉。
 *
 * ⚠️ 不用 `app.close()`：Playwright 那个方法走的是自己的一套收尾，
 * **而 Cmd+Q 走的是菜单 role 'quit' → `app.quit()` → `before-quit`**。
 * 我们在 before-quit 上挂了拦截，所以必须验的是后者那条路
 * ——而且要断言**进程真的退出了**，不是"close() 返回了"。
 * 2026-10-14 之前这里只有 `app.close()`，那是一处假绿：
 * 退出被取消（应用关不掉）时它照样绿。
 */
async function quitAndWaitExit(app: ElectronApplication, timeoutMs = 10_000): Promise<void> {
  const proc = app.process()
  const exited = new Promise<void>((resolve) => {
    if (proc.exitCode !== null) resolve()
    proc.once('exit', () => resolve())
  })

  await app.evaluate(({ app: a }) => {
    a.quit()
  })

  let timer: ReturnType<typeof setTimeout> | undefined
  const timedOut = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), timeoutMs)
  })
  const result = await Promise.race([exited.then(() => 'exited' as const), timedOut])
  clearTimeout(timer)

  expect(
    result,
    `app.quit() 之后 ${timeoutMs}ms 进程还活着——退出被取消了（应用关不掉）`,
  ).toBe('exited')
}

/** 让主进程发一条 powerMonitor 事件。它是个 EventEmitter，emit 得动 */
async function emitPower(
  app: ElectronApplication,
  event: 'suspend' | 'resume',
): Promise<void> {
  await app.evaluate(({ powerMonitor }, e) => {
    ;(powerMonitor as unknown as { emit(name: string): void }).emit(e)
  }, event)
}

/**
 * 模拟 EchoMate 的主窗口失去 / 拿到焦点（v2.3「切走就停」）。
 * BrowserWindow 的 blur / focus 会转成 app 的 browser-window-blur / -focus，主进程据此判断人在不在。
 * E2E 的窗口是藏起来的、本来就没有焦点，所以 blur 之后「没有窗口有焦点」成立。
 */
async function emitWindow(app: ElectronApplication, event: 'blur' | 'focus'): Promise<void> {
  await app.evaluate(({ BrowserWindow }, e) => {
    BrowserWindow.getAllWindows()[0].emit(e)
  }, event)
}

test.describe('切走就停（v2.3）', () => {
  test('切到别的应用：数字停住、已走的那段写进库；切回来接着走；浮层一直说「计时中」', async ({
    window,
    app,
    userDataDir,
  }) => {
    await startTimer(window)
    await waitShownChange(window, '0:00')

    await emitWindow(app, 'blur')
    // 切走那一下就把已经走的时间写出去（不用等 30 秒的节流）
    await expect.poll(() => studyRows(userDataDir).length, { timeout: 5_000 }).toBe(1)
    const stored = studyRows(userDataDir)[0].ms
    expect(stored).toBeGreaterThan(0)

    // 切走期间一秒不记
    const awayMs = await shownMs(window)
    await window.waitForTimeout(2_000)
    expect(await shownMs(window)).toBe(awayMs)
    // 用户没点暂停：回来就接着走，所以仍算「计时中」
    await expect(running(window, true)).toBeVisible()
    await expect(window.getByTestId('study-toggle')).toHaveText('暂停')

    await emitWindow(app, 'focus')
    const back = await shown(window)
    await waitShownChange(window, back)
  })

  test('点了「暂停」再切走、切回来：仍然暂停', async ({ window, app }) => {
    await startTimer(window)
    await pauseTimer(window)
    await emitWindow(app, 'blur')
    await window.waitForTimeout(300)
    await emitWindow(app, 'focus')

    await expect(running(window, false)).toBeVisible()
    await expect(window.getByTestId('study-toggle')).toHaveText('继续')
    const idle = await shown(window)
    await window.waitForTimeout(2_000)
    expect(await shown(window)).toBe(idle)
  })

  test('焦点一闪就回来（在 EchoMate 自己的窗口之间切换）：不算切走，不多写一次库', async ({
    window,
    app,
    userDataDir,
  }) => {
    await startTimer(window)
    await waitShownChange(window, '0:00')
    await emitWindow(app, 'blur')
    await emitWindow(app, 'focus')
    await window.waitForTimeout(500)
    expect(studyRows(userDataDir)).toHaveLength(0)
    await expect(running(window, true)).toBeVisible()
  })
})

test('preload 暴露了生命周期那两个方法', async ({ window }) => {
  const types = await window.evaluate(() => ({
    on: typeof globalThis.window.api.onStudyLifecycle,
    ack: typeof globalThis.window.api.studyFlushed,
  }))
  expect(types).toEqual({ on: 'function', ack: 'function' })
})

test('睡眠：suspend 停表并补写，唤醒后转为暂停', async ({ window, app, userDataDir }) => {
  await startTimer(window)
  await waitShownChange(window, '0:00')
  await expect(window.locator('[data-testid="study-timer"][data-running="true"]')).toBeVisible()

  await emitPower(app, 'suspend')

  // 停表了，而且那一段真的落库了（不是只停在内存里）
  await expect(window.locator('[data-testid="study-timer"][data-running="false"]')).toBeVisible()
  await expect(window.getByTestId('study-paused')).toBeVisible()
  await expect.poll(() => studyRows(userDataDir).length, { timeout: 5_000 }).toBe(1)
  expect(studyRows(userDataDir)[0].ms).toBeGreaterThan(0)

  // §5.2：唤醒之后**仍然是暂停**，不自己续计（要等下一次开始播放，或用户点「继续」）
  await emitPower(app, 'resume')
  await expect(window.locator('[data-testid="study-timer"][data-running="false"]')).toBeVisible()
  await expect(window.getByTestId('study-toggle')).toHaveText('继续')

  // 等两秒确认它真没自己走起来
  const idle = await shown(window)
  await window.waitForTimeout(2_000)
  expect(await shown(window)).toBe(idle)
})

/**
 * 漏掉 suspend 也不能出事：单调时钟在睡眠期间不前进，增量还在 pending 里，
 * `resume` 这一边停表 + 补写。正确性押在 resume 上。
 */
test('只收到 resume（没有 suspend）：照样停表 + 补写', async ({ window, app, userDataDir }) => {
  await startTimer(window)
  await waitShownChange(window, '0:00')

  await emitPower(app, 'resume')

  await expect(window.locator('[data-testid="study-timer"][data-running="false"]')).toBeVisible()
  await expect.poll(() => studyRows(userDataDir).length, { timeout: 5_000 }).toBe(1)
  expect(studyRows(userDataDir)[0].ms).toBeGreaterThan(0)
})

/**
 * ⚠️ **退出时正在计时的那一段必须落库。**
 *
 * 这条是第 5 步的核心，而且**只有真实主进程里才验得到**：
 * `before-quit` 本来就有一行 `db?.close()`，不拦一次就去等渲染层的话，
 * 库已经关了、增量到达时没有连接可写，而且一声不响。
 */
test('退出时正在计时：最后那一段写进了库', async ({ window, app, userDataDir }) => {
  await startTimer(window)

  // 攒够一眼能认出来的量，但别超过 30 秒（否则会走正常的节流写库，验不到退出那条路）
  await expect.poll(() => shownMs(window), { timeout: 10_000 }).toBeGreaterThan(2_000)
  const before = await shownMs(window)

  // 这一刻库里还什么都没有——不先确认这一点的话，下面那条断言会在
  // 一个本来就被节流写过的值上假绿
  expect(studyRows(userDataDir)).toEqual([])

  await quitAndWaitExit(app)

  const after = studyRows(userDataDir)
  expect(after, '退出时正在计时的那一段没写进库').toHaveLength(1)
  expect(after[0].day).toBe(todayHere())
  expect(after[0].ms).toBeGreaterThanOrEqual(2_000)
  // 不该多记：退出那一刻之后不会再涨
  expect(after[0].ms).toBeLessThanOrEqual(before + 2_000)
})

/** 退出时是暂停态：暂停那一下已经写过了，退出不该再多写一行或多加一笔 */
test('退出时已是暂停态：库里的数不变', async ({ window, app, userDataDir }) => {
  await startTimer(window)
  await expect.poll(() => shownMs(window), { timeout: 10_000 }).toBeGreaterThan(1_000)
  await pauseTimer(window)

  await expect.poll(() => studyRows(userDataDir).length, { timeout: 5_000 }).toBe(1)
  const paused = studyRows(userDataDir)[0].ms

  await quitAndWaitExit(app)

  const after = studyRows(userDataDir)
  expect(after).toHaveLength(1)
  expect(after[0].ms).toBe(paused)
})

/** 退出之后再打开：累计接着算，而且状态是暂停（§5.2） */
test('退出再打开：那一段还在，状态是暂停', async ({ window, app, userDataDir }) => {
  await startTimer(window)
  await expect.poll(() => shownMs(window), { timeout: 10_000 }).toBeGreaterThan(2_000)

  await quitAndWaitExit(app)
  const written = studyRows(userDataDir)[0].ms

  const again = await relaunch(userDataDir)
  try {
    const w2 = await again.firstWindow()
    await w2.waitForLoadState('domcontentloaded')

    await expect.poll(() => shownMs(w2), { timeout: 8_000 }).toBe(written)
    await expect(w2.locator('[data-testid="study-timer"][data-running="false"]')).toBeVisible()
  } finally {
    await again.close()
  }
})

/**
 * ⚠️ **关窗口那条路单独验。**
 *
 * macOS 上关窗口**不等于退应用**（`window-all-closed` 在 darwin 下不 quit），
 * 所以 `before-quit` 压根不会触发——但渲染进程会被销毁。
 * 不在窗口的 `close` 上补一次写库的话，"点右上角红叉"会丢掉最后那一段，
 * 而 `app.close()` 走的是退出那条路、验不到这里。
 */
test('关窗口（不退应用）：最后那一段也写进了库', async ({ window, app, userDataDir }) => {
  await startTimer(window)
  await expect.poll(() => shownMs(window), { timeout: 10_000 }).toBeGreaterThan(2_000)

  // 这一刻还没被节流写过
  expect(studyRows(userDataDir)).toEqual([])

  // 走真实的窗口关闭（不是 app.quit）
  await app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0].close()
  })

  await expect
    .poll(() => studyRows(userDataDir).length, { timeout: 5_000, message: '关窗口之后库里还是空的' })
    .toBe(1)
  expect(studyRows(userDataDir)[0].ms).toBeGreaterThanOrEqual(2_000)
})

// ---------------------------------------------------------------------------
// 目标进度条：只看得见、看不出属性的那几件事
// ---------------------------------------------------------------------------

/**
 * 这一组去量计算样式和实际尺寸。只断言 data-* 的话，
 * 属性全对而条画不出来、达成了也不变绿——测试照样绿，
 * 而用户看到的是一个没反应的控件。
 */
test.describe('目标进度条', () => {
  /** 填充那一段占整条的几分之几（量出来的，不是读属性） */
  const filled = async (page: Page) => {
    await openToday(page)
    return page.getByTestId('study-progress').evaluate((bar) => {
      const fill = bar.firstElementChild as HTMLElement
      return fill.getBoundingClientRect().width / bar.getBoundingClientRect().width
    })
  }

  test('没设目标时不画进度条，设了才画：4px 高的一条，是个 progressbar', async ({ window }) => {
    await openToday(window)
    await expect(window.getByTestId('study-progress')).toHaveCount(0)
    await expect(window.getByTestId('study-goal')).toHaveCount(0)

    await setGoal(window, 30 * 60_000)
    await window.reload()
    await openToday(window)
    const bar = window.getByTestId('study-progress')
    await expect(bar).toBeVisible()
    await expect(bar).toHaveAttribute('role', 'progressbar')
    await expect(bar).toHaveAttribute('aria-label', '今日目标进度')
    await expect(bar).toHaveAttribute('aria-valuenow', '0')
    expect((await bar.boundingBox())!.height).toBe(4)
  })

  /**
   * ⚠️ 条要**真的跟着进度走**。
   *
   * 只看"条在不在"的话，一条永远画满（或永远空）的也能过——
   * 而那正是宽度写错时最常见的样子。
   */
  test('进度条的长度真的跟着今天学了多久变，右边的倒计时和大数字加起来正好是目标', async ({ window }) => {
    await setGoal(window, 60 * 60_000)
    await addStudy(window, [{ day: todayHere(), ms: 6 * 60_000 }])
    await window.reload()
    const tenth = await filled(window)
    expect(tenth).toBeGreaterThan(0.08)
    expect(tenth).toBeLessThan(0.12)
    await expect(window.getByTestId('study-progress')).toHaveAttribute('aria-valuenow', '10')
    await expect(window.getByTestId('today-elapsed')).toHaveText('6:00')
    await expect(window.getByTestId('study-goal-left')).toHaveText('还差 54:00')

    await addStudy(window, [{ day: todayHere(), ms: 24 * 60_000 }])
    await window.reload()
    await expect(window.getByTestId('study-elapsed')).toHaveText('30:00')
    const half = await filled(window)
    expect(half, '进度涨了，条却没跟着长').toBeGreaterThan(0.48)
    expect(half).toBeLessThan(0.52)
    await expect(window.getByTestId('study-goal-left')).toHaveText('还差 30:00')
  })

  test('没达成是墨色，达成之后条和数字都变绿、右边写「已达成」', async ({ window }) => {
    const colors = async () => {
      await openToday(window)
      await unhover(window) // BACKLOG #54
      return {
        fill: await window
          .getByTestId('study-progress')
          .evaluate((bar) => getComputedStyle(bar.firstElementChild!).backgroundColor),
        time: await window.getByTestId('today-elapsed').evaluate((el) => getComputedStyle(el).color),
      }
    }

    await setGoal(window, 20 * 60_000)
    await addStudy(window, [{ day: todayHere(), ms: 5 * 60_000 }])
    await window.reload()
    await openToday(window)
    await expect(window.getByTestId('study-goal')).toHaveAttribute('data-reached', 'false')
    expect(await colors()).toEqual({ fill: 'rgb(18, 18, 18)', time: 'rgb(18, 18, 18)' }) // --text

    await addStudy(window, [{ day: todayHere(), ms: 20 * 60_000 }])
    await window.reload()
    await openToday(window)
    await expect(window.getByTestId('study-goal')).toHaveAttribute('data-reached', 'true')
    const done = await colors()
    expect(done.fill, '达成了但进度条没有变绿').toBe('rgb(47, 143, 78)') // --good
    expect(done.time, '达成了但数字没有变绿').toBe('rgb(39, 119, 63)') // --good-strong
    expect(await filled(window), '达成之后条应该是满的').toBeGreaterThan(0.99)
    await expect(window.getByTestId('study-goal-left')).toHaveText('已达成')
  })
})

// ---------------------------------------------------------------------------
// 留档截图
// ---------------------------------------------------------------------------

/** 断言只验到"图真的生成了"——长得对不对是人看的 */
test.describe('「今日已练」留档截图', () => {
  const wide = async (app: ElectronApplication) => {
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0].setSize(1440, 880)
    })
  }

  test('没设目标且暂停', async ({ window, app }) => {
    await wide(app)
    await openToday(window)
    await expect(window.getByTestId('study-paused')).toBeVisible()
    await shoot(window, 'today-1-no-goal-paused')
  })

  test('设了目标且计时中', async ({ window, app }) => {
    await wide(app)
    await setGoal(window, 30 * 60_000)
    await addStudy(window, [{ day: todayHere(), ms: 18 * 60_000 + 42_000 }])
    await window.reload()
    await startTimer(window)
    await expect(window.getByTestId('study-state')).toBeVisible()
    await expect(window.getByTestId('study-goal')).toHaveAttribute('data-reached', 'false')
    await shoot(window, 'today-2-goal-running')
  })

  test('已达成目标：绿色进度条 + 「已达成」', async ({ window, app }) => {
    await wide(app)
    await setGoal(window, 30 * 60_000)
    await addStudy(window, [{ day: todayHere(), ms: 30 * 60_000 + 2_000 }])
    await window.reload()
    await openToday(window)
    await expect(window.getByTestId('study-goal')).toHaveAttribute('data-reached', 'true')
    await expect(window.getByTestId('study-goal')).toContainText('已达成')
    await shoot(window, 'today-3-goal-reached')
  })
})
