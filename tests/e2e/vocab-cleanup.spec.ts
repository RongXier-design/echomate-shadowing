import type { Page } from '@playwright/test'
import { bulkTerm, insertBulkVocab, type BulkVocabOptions } from '../fixtures/bulk-vocab'
import {
  expect,
  expectNoFocusRing,
  expectVisibleFocusRing,
  readDb,
  selectFirstWord,
  test,
  waitReady,
  writeDb,
  fillUrl,
} from './fixtures'

/**
 * 生词本 1,000 条清理的**接线**（v2.1-M5-3，TDD §8.2）。
 *
 * 阈值、三种清理的口径、「稍后」记录都在单测里（vocab-cleanup.test.ts / vocab-ipc.test.ts）。
 * 但那两份单测是**自己调的** `registerVocabIpc`——`index.ts` 漏了这一行调用、或者
 * preload 没暴露 `countVocab` / `cleanupVocab`，单测一条都不会红
 * （M4 "分开都对、接线断了全绿"那条教训）。这一条走真实应用的 `window.api` 把整条路跑一遍。
 *
 * 不种 1,000 条：阈值逻辑不用在这一层再证一遍。
 */

function card(term: string) {
  return {
    term,
    kind: 'word' as const,
    context: null,
    videoId: null,
    pronunciation: { ipa: null, audioUrl: null, source: null },
    senses: [],
    expressions: [],
    sentence: null,
    ai: null,
    explain: null,
    createdAt: Date.now(),
  }
}

test('countVocab / cleanupVocab 经 preload → 主进程 → 库走通', async ({ window: page, userDataDir }) => {
  for (const term of ['alpha', 'bravo', 'charlie']) {
    const res = await page.evaluate((c) => window.api.saveVocab(c), card(term))
    expect(res.ok, `收藏 ${term} 失败，下面的计数就没有意义`).toBe(true)
  }

  // 刚收藏的卡 interval_days = 0，都不算已掌握；不到 300 条，「只留最近」也删不到
  expect(await page.evaluate(() => window.api.countVocab())).toEqual({
    total: 3,
    shouldPrompt: false,
    wouldRemove: { keepRecent: 0, mastered: 0, all: 3 },
  })

  // 稍后再说：一行不删，只记条数
  expect(await page.evaluate(() => window.api.cleanupVocab('later'))).toEqual({
    ok: true,
    removed: 0,
    total: 3,
  })
  expect(
    readDb(userDataDir, (db) =>
      db.prepare("SELECT value FROM settings WHERE key = 'vocab.cleanupNoticeAt'").get(),
    ),
  ).toEqual({ value: '3' })

  // 全部清除：连同复习进度；条数 < 1000，「稍后」记录作废
  expect(await page.evaluate(() => window.api.cleanupVocab('all'))).toEqual({
    ok: true,
    removed: 3,
    total: 0,
  })
  const after = readDb(userDataDir, (db) => ({
    vocab: (db.prepare('SELECT COUNT(*) AS n FROM vocab_items').get() as { n: number }).n,
    review: (db.prepare('SELECT COUNT(*) AS n FROM review_state').get() as { n: number }).n,
    notice: db.prepare("SELECT value FROM settings WHERE key = 'vocab.cleanupNoticeAt'").get() ?? null,
  }))
  expect(after).toEqual({ vocab: 0, review: 0, notice: null })

  // 生词本 / 复习页那条老通道看到的也是空的
  const overview = await page.evaluate(() => window.api.reviewOverview())
  expect(overview.summary.total).toBe(0)
  expect(await page.evaluate(() => window.api.countVocab())).toMatchObject({ total: 0 })
})

/* ───────────────────────── M5-4 查词弹窗里的提示 ───────────────────────── */

/**
 * 查词弹窗里的 1,000 条清理提示（v2.1-M5-4，TDD §8.2）。
 *
 * ## 卡怎么种
 *
 * 应用真实启动一次（建表 + M5-1 升级清库写上标记）→ `insertBulkVocab` 直接写库 → **重新加载窗口**。
 * 重新加载那一下不是多余的：App 启动时 `load()` 一次，重新加载之后复习角标的**初始值**就是种进去的条数，
 * "清理之后角标跟着变"才能证明是清理触发了刷新——而不是切页面时页面自己重新 `load()`
 * （所以这组用例全程**不切页面**）。
 *
 * ## 断言"没有提示"之前先等它查完
 *
 * 条数是异步取的。`data-state` 离开 `checking` 之前，"还没取回来"和"不该提示"长得一样，
 * 直接断言"看不见"是空断言。`settled()` 用的是**正向**断言（元素必须在、state 必须是终态之一），
 * 组件没挂上的话这里当场红，而不是顺手绿过去。
 */
const URL = 'https://www.youtube.com/watch?v=UF8uR6Z6KLc'

function seed(userDataDir: string, opts: BulkVocabOptions) {
  writeDb(userDataDir, (db) => insertBulkVocab(db, opts))
}

/** 种卡 → 重新加载 → 载入视频（查词要有全文可选） */
async function start(page: Page, userDataDir: string, opts: BulkVocabOptions) {
  seed(userDataDir, opts)
  await page.reload()
  await waitReady(page)
  await fillUrl(page, URL)
  await page.getByTestId('load-button').click()
  await expect(page.locator('[data-testid="transcript"][data-status="ready"]')).toBeVisible()
}

const notice = (page: Page) => page.getByTestId('vocab-cleanup')

async function settled(page: Page) {
  await expect(notice(page)).toHaveAttribute('data-state', /^(none|prompt)$/)
}

/** 划词 → 点「查词」→ 等卡片和提示都就绪 */
async function openLookup(page: Page, index = 0) {
  await selectFirstWord(page, index)
  await expect(page.getByTestId('lookup-card')).toHaveAttribute('data-status', 'ready')
  await settled(page)
}

async function closeLookup(page: Page) {
  await page.getByTestId('lookup-close').click()
  await expect(page.getByTestId('lookup-card')).toHaveCount(0)
}

function rows(userDataDir: string) {
  return readDb(userDataDir, (db) => ({
    vocab: (db.prepare('SELECT COUNT(*) AS n FROM vocab_items').get() as { n: number }).n,
    review: (db.prepare('SELECT COUNT(*) AS n FROM review_state').get() as { n: number }).n,
    notice:
      (
        db.prepare("SELECT value FROM settings WHERE key = 'vocab.cleanupNoticeAt'").get() as
          | { value: string }
          | undefined
      )?.value ?? null,
  }))
}

function hasTerm(userDataDir: string, term: string): boolean {
  return readDb(userDataDir, (db) => !!db.prepare('SELECT 1 FROM vocab_items WHERE term = ?').get(term))
}

/** 确认框那一句。用 textContent 全等，不用 toHaveText（它归一化空白） */
async function confirmText(page: Page): Promise<string | null> {
  return page.getByTestId('vocab-cleanup-confirm-text').textContent()
}

const dueBadge = (page: Page) => page.getByTestId('tab-due-count')

/** 查词卡片的正文那一块：词典释义 */
const cardBody = (page: Page) => page.getByTestId('lookup-card').getByTestId('dict-block')

test.describe('查词弹窗里的清理提示（M5-4）', () => {
  test('999 条不提示；到 1,000 条，下一次查词弹窗里出现提示，写明不可恢复，不挡查词结果', async ({
    window: page,
    userDataDir,
  }) => {
    await start(page, userDataDir, { count: 999 })
    await openLookup(page, 0)
    await expect(notice(page)).toHaveAttribute('data-state', 'none')
    await expect(notice(page)).toBeHidden()
    await closeLookup(page)

    // 第 1,000 张：库里多一张，**不重新加载**——提示靠的是弹窗打开时现取条数
    seed(userDataDir, { count: 1, from: 999 })
    await openLookup(page, 1)
    await expect(notice(page)).toHaveAttribute('data-state', 'prompt')
    await expect(notice(page)).toBeVisible()
    await expect(page.getByTestId('vocab-cleanup-text')).toContainText('生词本已有 1,000 条')
    await expect(notice(page)).toContainText('不可恢复')
    await expect(page.getByTestId('vocab-cleanup-warning')).toHaveText('清除不可恢复、不做备份。')
    for (const [id, text] of [
      ['vocab-cleanup-keep-recent', '只保留最近 300 条'],
      ['vocab-cleanup-mastered', '清除已掌握的（复习间隔超过 60 天）'],
      ['vocab-cleanup-all', '全部清除'],
      ['vocab-cleanup-later', '稍后再说'],
    ]) {
      await expect(page.getByTestId(id)).toHaveText(text)
    }

    // 不挡查词结果：标题行在它上面，查词正文在它下面、照常显示
    // 三个位置在同一帧里量：卡片一打开，字幕栏会平滑滚动把它带进视野，
    // 分三次 boundingBox 量的话，两次之间卡片已经挪了几像素，比出来的上下关系是假的
    await expect(cardBody(page)).toBeVisible()
    const { head, box, body } = await page.evaluate(() => {
      const rect = (sel: string) => {
        const r = document.querySelector(sel)!.getBoundingClientRect()
        return { top: r.top, bottom: r.bottom, height: r.height }
      }
      return {
        head: rect('.ep-lookup-head'),
        box: rect('[data-testid="vocab-cleanup"]'),
        body: rect('[data-testid="lookup-card"] [data-testid="dict-block"]'),
      }
    })
    expect(box.height).toBeGreaterThan(0)
    expect(box.top).toBeGreaterThanOrEqual(head.bottom)
    expect(body.top).toBeGreaterThanOrEqual(box.bottom)
  })

  test('稍后再说：不弹确认、一行不删、记下条数；再查词不出现，补到 1,100 条才再提醒', async ({
    window: page,
    userDataDir,
  }) => {
    await start(page, userDataDir, { count: 1000 })
    await openLookup(page, 0)
    await expect(notice(page)).toHaveAttribute('data-state', 'prompt')

    await page.getByTestId('vocab-cleanup-later').click()
    // 弹了确认框的话 state 会是 confirm，这里当场红
    await expect(notice(page)).toHaveAttribute('data-state', 'none')
    await expect(page.getByTestId('vocab-cleanup-confirm')).toHaveCount(0)
    expect(rows(userDataDir)).toEqual({ vocab: 1000, review: 1000, notice: '1000' })
    await closeLookup(page)

    await openLookup(page, 1)
    await expect(notice(page)).toHaveAttribute('data-state', 'none')
    await closeLookup(page)

    seed(userDataDir, { count: 99, from: 1000 })
    await openLookup(page, 2)
    await expect(notice(page)).toHaveAttribute('data-state', 'none')
    await closeLookup(page)

    seed(userDataDir, { count: 1, from: 1099 })
    await openLookup(page, 3)
    await expect(notice(page)).toHaveAttribute('data-state', 'prompt')
    // 数字是实际条数、按千分位（Xixi 2026-11-30 定）
    await expect(page.getByTestId('vocab-cleanup-text')).toContainText('生词本已有 1,100 条')
  })

  test('只保留最近 300 条：确认框写明删 700 条；取消一行不删；确认后留下最新的 300 条，角标跟着变', async ({
    window: page,
    userDataDir,
  }) => {
    await start(page, userDataDir, { count: 1000 })
    await expect(dueBadge(page)).toHaveText('1000')
    await openLookup(page, 0)

    await page.getByTestId('vocab-cleanup-keep-recent').click()
    await expect(notice(page)).toHaveAttribute('data-state', 'confirm')
    expect(await confirmText(page)).toBe('将删除 700 条，不可恢复、不做备份。')
    // 焦点在「取消」上：回车按下去是取消
    await expect(page.getByTestId('vocab-cleanup-confirm-cancel')).toBeFocused()
    // 而且看得出来、「确认删除」没有框（M7-5c，BACKLOG #76；鼠标点开的，F2 在这里红）
    await expectVisibleFocusRing(page.getByTestId('vocab-cleanup-confirm-cancel'))
    await expectNoFocusRing(page.getByTestId('vocab-cleanup-confirm-ok'))

    await page.getByTestId('vocab-cleanup-confirm-cancel').click()
    await expect(notice(page)).toHaveAttribute('data-state', 'prompt')
    expect(rows(userDataDir)).toEqual({ vocab: 1000, review: 1000, notice: null })

    await page.getByTestId('vocab-cleanup-keep-recent').click()
    await page.getByTestId('vocab-cleanup-confirm-ok').click()
    await expect(notice(page)).toHaveAttribute('data-state', 'done')
    expect(await page.getByTestId('vocab-cleanup-done').textContent()).toBe(
      '已删除 700 条，生词本还剩 300 条。',
    )
    expect(rows(userDataDir)).toEqual({ vocab: 300, review: 300, notice: null })
    // 序号越大越新：700~999 号留下，699 号及以前没了
    expect(hasTerm(userDataDir, bulkTerm(999))).toBe(true)
    expect(hasTerm(userDataDir, bulkTerm(700))).toBe(true)
    expect(hasTerm(userDataDir, bulkTerm(699))).toBe(false)
    // 不切页面，角标就变了：是清理触发的刷新
    await expect(dueBadge(page)).toHaveText('300')
    await expect(cardBody(page)).toBeVisible()

    await page.getByTestId('vocab-cleanup-dismiss').click()
    await expect(notice(page)).toBeHidden()
  })

  test('清除已掌握的：只删间隔超过 60 天的，刚好 60 天的留下；角标跟着变', async ({
    window: page,
    userDataDir,
  }) => {
    await start(page, userDataDir, { count: 1000, mastered: 150, at60: 10 })
    await expect(dueBadge(page)).toHaveText('1000')
    await openLookup(page, 0)

    await expect(page.getByTestId('vocab-cleanup-mastered')).toBeEnabled()
    await page.getByTestId('vocab-cleanup-mastered').click()
    expect(await confirmText(page)).toBe('将删除 150 条，不可恢复、不做备份。')
    await page.getByTestId('vocab-cleanup-confirm-ok').click()
    await expect(notice(page)).toHaveAttribute('data-state', 'done')
    expect(await page.getByTestId('vocab-cleanup-done').textContent()).toBe(
      '已删除 150 条，生词本还剩 850 条。',
    )

    expect(rows(userDataDir)).toEqual({ vocab: 850, review: 850, notice: null })
    const intervals = readDb(userDataDir, (db) => ({
      over60: (db.prepare('SELECT COUNT(*) AS n FROM review_state WHERE interval_days > 60').get() as { n: number }).n,
      at60: (db.prepare('SELECT COUNT(*) AS n FROM review_state WHERE interval_days = 60').get() as { n: number }).n,
    }))
    expect(intervals).toEqual({ over60: 0, at60: 10 })
    await expect(dueBadge(page)).toHaveText('850')
  })

  test('清除已掌握的之后还剩 ≥ 1,000 条：按「稍后」记下，下一次查词不再弹', async ({
    window: page,
    userDataDir,
  }) => {
    await start(page, userDataDir, { count: 1100, mastered: 50 })
    await openLookup(page, 0)
    await expect(page.getByTestId('vocab-cleanup-text')).toContainText('生词本已有 1,100 条')

    await page.getByTestId('vocab-cleanup-mastered').click()
    expect(await confirmText(page)).toBe('将删除 50 条，不可恢复、不做备份。')
    await page.getByTestId('vocab-cleanup-confirm-ok').click()
    await expect(notice(page)).toHaveAttribute('data-state', 'done')
    expect(rows(userDataDir)).toEqual({ vocab: 1050, review: 1050, notice: '1050' })
    await closeLookup(page)

    await openLookup(page, 1)
    await expect(notice(page)).toHaveAttribute('data-state', 'none')
  })

  test('全部清除：N 是点下去那一刻重新算的（含刚收藏的那张）；清完角标消失、收藏按钮复位', async ({
    window: page,
    userDataDir,
  }) => {
    await start(page, userDataDir, { count: 1000 })
    await expect(dueBadge(page)).toHaveText('1000')
    await openLookup(page, 0)
    await expect(notice(page)).toHaveAttribute('data-state', 'prompt')

    // 弹窗开着时先收藏这个词：库里变成 1,001 条（走 AI 解词，替身离线，保证有东西可收藏）
    await page.getByTestId('lookup-ai').click()
    await expect(page.getByTestId('explain')).toHaveAttribute('data-status', 'done', { timeout: 15_000 })
    await page.getByTestId('lookup-save').click()
    await expect(page.getByTestId('lookup-save')).toHaveAttribute('data-saved', 'true')
    expect(rows(userDataDir).vocab).toBe(1001)

    await page.getByTestId('vocab-cleanup-all').click()
    expect(await confirmText(page)).toBe('将删除 1,001 条，不可恢复、不做备份。')
    await page.getByTestId('vocab-cleanup-confirm-ok').click()
    await expect(notice(page)).toHaveAttribute('data-state', 'done')
    expect(await page.getByTestId('vocab-cleanup-done').textContent()).toBe(
      '已删除 1,001 条，生词本还剩 0 条。',
    )

    expect(rows(userDataDir)).toEqual({ vocab: 0, review: 0, notice: null })
    await expect(dueBadge(page)).toHaveCount(0)
    // 刚收藏的那张也被删了，按钮不能还写着「已收藏 ✓」
    await expect(page.getByTestId('lookup-save')).toHaveAttribute('data-saved', 'false')
    await expect(page.getByTestId('lookup-save')).toBeEnabled()
    await expect(page.getByTestId('lookup-save')).not.toHaveText(/已收藏/)
  })

  test('一张已掌握的都没有：「清除已掌握的」禁用，而且看得出是禁用的（#62）', async ({
    window: page,
    userDataDir,
  }) => {
    await start(page, userDataDir, { count: 1000, at60: 5 })
    await openLookup(page, 0)
    await expect(notice(page)).toHaveAttribute('data-state', 'prompt')

    const mastered = page.getByTestId('vocab-cleanup-mastered')
    await expect(mastered).toBeDisabled()
    await expect(page.getByTestId('vocab-cleanup-mastered-none')).toHaveText(
      '还没有复习间隔超过 60 天的卡。',
    )

    // 读实际显示出来的样式，不只看 disabled 属性：#62 的问题恰恰是"属性对、看起来不对"
    const style = (testId: string) =>
      page.getByTestId(testId).evaluate((el) => {
        const s = getComputedStyle(el)
        return { opacity: Number(s.opacity), cursor: s.cursor }
      })
    const off = await style('vocab-cleanup-mastered')
    expect(off.opacity).toBeLessThan(0.6)
    expect(off.cursor).toBe('not-allowed')
    // 阳性对照：能点的那几个是正常样子
    const on = await style('vocab-cleanup-keep-recent')
    expect(on.opacity).toBe(1)
    expect(on.cursor).toBe('pointer')
  })
})
