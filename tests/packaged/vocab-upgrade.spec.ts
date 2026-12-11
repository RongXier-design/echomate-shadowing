import type { Page } from '@playwright/test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { bulkTerm, insertBulkVocab } from '../fixtures/bulk-vocab'
import { buildV20Data, readKept, sha256, sortedDays, writeV20Library } from '../fixtures/v20-library'
import {
  expect,
  launchPackaged,
  loadVideo,
  readDb,
  selectFirstWord,
  test,
  waitReady,
  writeDb,
} from './fixtures'

/**
 * M5 的两处「动生词本」在**打包后的应用里**（v2.1-M7-2，TDD §10.3）：升级清库、1,000 条清理提示。
 *
 * ── 为什么要这一组 ──
 * 两件都**不可恢复**。逻辑在单测（migrate-v21 / vocab-cleanup / vocab-ipc），接线在源码层 e2e
 * （tests/e2e/upgrade.spec.ts / vocab-cleanup.spec.ts）。这里证的是**打包后**那一段：
 *   · 升级清库：打包版**第一次启动**真的调了它，而且只清该清的——这正是 Xixi 自己装 2.1.0
 *     那一下（§0.2 ⑱）会走的路径。打包后 `app.getPath('userData')`、asar 里的主进程、
 *     启动顺序（开库 → 清库 → 对录音 → 回填 search_text）都和 dev 不同；
 *   · 1,000 条清理：查词弹窗 → `vocab:count` / `vocab:cleanup` → 库，在打包后的 preload / CSP 下接得上。
 *
 * ── 离线、临时目录 ──
 * 全程在 mkdtemp 的临时 userData 上（fixture 或下面自己建的），一个真实请求都不发
 * （fixture 设 `SHADOW_NO_NETWORK=1`、LLM / 字幕走替身）。不打开设置页、不碰 safeStorage。
 *
 * ── 种数据的两条规矩（§0.1「带进 M7 的规矩」）──
 *   · 升级那条要的**正是没置位的旧库**：启动前 `writeV20Library` 手写 v2.0 表结构，
 *     `migration.v21.purged` 不在——这是 §10.3 写明的那个例外。
 *   · 1,000 条那条往**已经被 2.1 真实启动过**的库里写：`insertBulkVocab` 自己先断言标记在，
 *     不在就当场抛错（否则下次启动这些卡会被当成旧卡清掉）。
 *
 * ⚠️ **只写不跑**（M7-2，2026-12-03）：跑它要先 `npm run dist:dir`，红线 ③。随 M7-5（P1）的完整
 * `e2e:packaged` 一起走；跑绿之后在测试一侧各改坏一处、按 `file:line` 确认会红（§10.0 M7-5）。
 * 这里引用的 testid 由 `tests/unit/packaged-testids.test.ts`（#52）在 `npm test` 里离线扫过。
 */

const URL = 'https://www.youtube.com/watch?v=UF8uR6Z6KLc'
const MARKER = 'migration.v21.purged'

/* ───────────────────────── 升级清库 ───────────────────────── */

/**
 * 对照 tests/e2e/upgrade.spec.ts 第一条，断言逐项一致（同一份 `v20-library` 数据、同一个 `readKept`）。
 *
 * 自己建目录、自己起应用（同 packaging.spec.ts 的重启写法）：fixture 的 userData 是空的，
 * 而这里必须在**启动之前**把旧库放进去。所以不声明 `app` / `window` fixture。
 */
test('升级清库（打包版第一次启动）：旧卡片和复习进度清零；学习记录、设置、录音、视频一个不少；标记置位', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'shadow-packaged-upgrade-'))
  try {
    writeV20Library(dir)
    const data = buildV20Data()

    // 启动之前：确实是一个带旧卡、没标记的 2.0 库（这一步不成立的话，下面"清零了"什么都不说明）
    const before = readDb(dir, (db) => ({
      vocab: (db.prepare('SELECT COUNT(*) AS n FROM vocab_items').get() as { n: number }).n,
      review: (db.prepare('SELECT COUNT(*) AS n FROM review_state').get() as { n: number }).n,
      marker: db.prepare('SELECT value FROM settings WHERE key = ?').get(MARKER) ?? null,
    }))
    expect(before.vocab).toBeGreaterThan(0)
    expect(before.review).toBeGreaterThan(0)
    expect(before.marker).toBeNull()

    const app = await launchPackaged(dir)
    try {
      const w = await app.firstWindow()
      await waitReady(w)

      // ── 界面：今天的学习时长还在（种的是 23 分钟整）────────────
      await expect(w.getByTestId('study-elapsed')).toHaveText('23:00')

      // ── 界面：生词本和复习页都是空的 ────────────────────────────
      await w.getByTestId('tab-vocab').click()
      await expect(w.locator('[data-testid="vocab-page"][data-status="ready"]')).toBeVisible()
      await expect(w.getByTestId('vocab-empty')).toBeVisible()
      await expect(w.getByTestId('vocab-item')).toHaveCount(0)
      await expect(w.getByTestId('vocab-total')).toContainText('0')

      await w.getByTestId('tab-review').click()
      await expect(w.locator('[data-testid="review-page"][data-status="ready"]')).toBeVisible()
      await expect(w.getByTestId('review-done')).toContainText('生词本是空的')

      // ── 库：逐项比对（应用开着时只读打开，WAL 下看得见已提交的事务）──
      const kept = readDb(dir, (db) => readKept(db, dir))
      expect(kept.vocabCount, '旧卡片没清掉').toBe(0)
      expect(kept.reviewCount, '复习进度没清掉').toBe(0)
      expect(kept.studyDays, 'study_days 少了或变了').toEqual(sortedDays(data))
      expect(kept.settings, 'settings 丢了键 / 改了值 / 多了别的键').toEqual({
        ...data.settings,
        [MARKER]: '1',
      })
      expect(kept.recordings, '录音索引变了').toEqual(data.recordings)
      expect(kept.recordingFiles, '录音文件不在了或内容变了').toEqual(data.recordingBytes.map(sha256))
      expect(kept.counts).toEqual(data.counts)
    } finally {
      await app.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

/* ───────────────────────── 1,000 条清理提示 ───────────────────────── */

const notice = (page: Page) => page.getByTestId('vocab-cleanup')
const dueBadge = (page: Page) => page.getByTestId('tab-due-count')

function counts(userDataDir: string) {
  return readDb(userDataDir, (db) => ({
    vocab: (db.prepare('SELECT COUNT(*) AS n FROM vocab_items').get() as { n: number }).n,
    review: (db.prepare('SELECT COUNT(*) AS n FROM review_state').get() as { n: number }).n,
  }))
}

const hasTerm = (userDataDir: string, term: string): boolean =>
  readDb(userDataDir, (db) => !!db.prepare('SELECT 1 FROM vocab_items WHERE term = ?').get(term))

/**
 * 对照 tests/e2e/vocab-cleanup.spec.ts「只保留最近 300 条」那一条。
 *
 * 种卡：fixture 起的应用已经真实启动过一次（建表 + 升级清库写上标记）→ `insertBulkVocab` 直接写库 →
 * **重新加载窗口**，于是复习角标的初始值就是 1000；之后全程不切页面，
 * "角标变成 300"才能证明是清理触发的刷新。
 */
test('1,000 条清理提示（打包版）：查词弹窗出提示 →「只保留最近 300 条」→ 确认写「700 条」→ 库里剩最新的 300 条、角标跟着变', async ({
  window,
  userDataDir,
}) => {
  await waitReady(window)
  writeDb(userDataDir, (db) => insertBulkVocab(db, { count: 1000 }))
  expect(counts(userDataDir)).toEqual({ vocab: 1000, review: 1000 })

  await window.reload()
  await waitReady(window)
  await expect(dueBadge(window)).toHaveText('1000')

  await loadVideo(window, URL)
  await expect(window.locator('[data-testid="transcript"][data-status="ready"]')).toBeVisible()

  // 划词 → 查词 → 卡片就绪，提示查完条数之后是 prompt
  await selectFirstWord(window, 0)
  await expect(window.getByTestId('lookup-card')).toHaveAttribute('data-status', 'ready')
  await expect(notice(window)).toHaveAttribute('data-state', 'prompt')
  await expect(notice(window)).toBeVisible()
  await expect(window.getByTestId('vocab-cleanup-text')).toContainText('生词本已有 1,000 条')
  await expect(window.getByTestId('vocab-cleanup-warning')).toHaveText('清除不可恢复、不做备份。')

  // 二次确认：写明删几条；焦点在「取消」
  await window.getByTestId('vocab-cleanup-keep-recent').click()
  await expect(notice(window)).toHaveAttribute('data-state', 'confirm')
  // textContent 全等，不用 toHaveText（它归一化空白）
  expect(await window.getByTestId('vocab-cleanup-confirm-text').textContent()).toBe(
    '将删除 700 条，不可恢复、不做备份。',
  )
  await expect(window.getByTestId('vocab-cleanup-confirm-cancel')).toBeFocused()
  // 确认之前一行没动
  expect(counts(userDataDir)).toEqual({ vocab: 1000, review: 1000 })

  await window.getByTestId('vocab-cleanup-confirm-ok').click()
  await expect(notice(window)).toHaveAttribute('data-state', 'done')
  expect(await window.getByTestId('vocab-cleanup-done').textContent()).toBe(
    '已删除 700 条，生词本还剩 300 条。',
  )

  // 库：剩 300 条、复习进度跟着删；序号越大越新，700~999 号留下
  expect(counts(userDataDir)).toEqual({ vocab: 300, review: 300 })
  expect(hasTerm(userDataDir, bulkTerm(999))).toBe(true)
  expect(hasTerm(userDataDir, bulkTerm(700))).toBe(true)
  expect(hasTerm(userDataDir, bulkTerm(699))).toBe(false)
  // 不切页面，角标就变了：是清理触发的刷新
  await expect(dueBadge(window)).toHaveText('300')
})
