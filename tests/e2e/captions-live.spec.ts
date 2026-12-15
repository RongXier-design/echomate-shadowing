import { existsSync } from 'node:fs'
import {
  closeTranscriptInfo,
  expect,
  fillUrl,
  openTranscriptInfo,
  readDb,
  shoot,
  test,
} from './fixtures'

/**
 * @live —— 真实 yt-dlp 抓字幕。默认 verify 不跑，用 npm run e2e:live。
 *
 * 播放器仍用假实现：这条测试只想验证"抓字幕"这一个真实依赖，
 * 一次只放一个变量进来，红了才知道是谁的问题。
 */

test.use({ fixtureCaptions: null })
test.describe.configure({ timeout: 180_000 })

// 这个视频只有自动字幕（ASR），带词级时间
const AUTO_ONLY = 'https://www.youtube.com/watch?v=UF8uR6Z6KLc'
// 这个 TED 演讲有人工字幕，实测只有整句时间
const MANUAL = 'https://www.youtube.com/watch?v=8S0FDjFBj8o'

test('@live 真实抓到自动字幕并入库', async ({ window, userDataDir }) => {
  await fillUrl(window, AUTO_ONLY)
  await window.getByTestId('load-button').click()

  await window
    .locator('[data-testid="transcript"][data-status="ready"]')
    .waitFor({ timeout: 120_000 })

  // 实测：这个视频 341 条字幕断成 135 句
  const sentences = await window.getByTestId('sentence').count()
  expect(sentences).toBeGreaterThan(50)

  // v2.2 起字幕来源、词级时间收进了「更多…」浮层，先点开再验（同 captions.spec.ts）
  await openTranscriptInfo(window)
  await expect(window.getByTestId('caption-source')).toHaveText('自动字幕 (ASR)')
  await expect(window.getByTestId('word-timings')).toHaveText('每个词一个时间')
  await closeTranscriptInfo(window)

  // 真的抓到了这段演讲的内容
  await expect(window.getByTestId('transcript-body')).toContainText(/thank you|honored|stanford/i)

  // 直接查库，把"入库了吗"和"缓存命中了吗"拆成两个能分别失败的断言。
  // 之前只断言界面上的「读自本地库」标记，这两种情况的失败长得一模一样。
  const stored = readDb(userDataDir, (db) => ({
    videos: db.prepare('SELECT video_id, caption_source FROM videos').all() as Array<{
      video_id: string
      caption_source: string
    }>,
    cues: (db.prepare('SELECT COUNT(*) n FROM cues').get() as { n: number }).n,
    units: (db.prepare('SELECT COUNT(*) n FROM shadow_units').get() as { n: number }).n,
  }))
  expect(stored.videos, '字幕没有入库').toHaveLength(1)
  expect(
    stored.videos[0].video_id,
    '落库用的 video_id 必须和查缓存用的一致，否则缓存永远不命中',
  ).toBe('UF8uR6Z6KLc')
  expect(stored.cues).toBeGreaterThan(100)
  // 界面上显示的句子数 = 库里存的跟读单元数
  expect(stored.units).toBe(sentences)

  const shot = await shoot(window, 'captions-live')
  expect(existsSync(shot)).toBe(true)

  // 再加载一次应该走本地库，秒回。v2.2 起加载按钮在首屏，要先回首屏重新贴链接（同 captions.spec.ts）
  await fillUrl(window, AUTO_ONLY)
  await window.getByTestId('load-button').click()
  await expect(
    window.getByTestId('transcript'),
    '第二次加载没有走本地库：上面已确认数据在库里，所以问题在查缓存那一侧',
  ).toHaveAttribute('data-cached', 'true', { timeout: 10_000 })
  expect(await window.getByTestId('sentence').count()).toBe(sentences)
})

test('@live 有人工字幕时优先用人工字幕', async ({ window }) => {
  await fillUrl(window, MANUAL)
  await window.getByTestId('load-button').click()

  await window
    .locator('[data-testid="transcript"][data-status="ready"]')
    .waitFor({ timeout: 120_000 })

  await openTranscriptInfo(window)
  await expect(window.getByTestId('caption-source')).toHaveText('人工字幕')
  // 实测：人工字幕只有整句时间。这条断言就是用来盯住这个事实的——
  // 哪天 YouTube 给人工字幕也加上词级时间，它会红，那是好消息。
  await expect(window.getByTestId('word-timings')).toHaveText('每行一个时间')
  // 实测：128 条人工字幕断成 40 句
  expect(await window.getByTestId('sentence').count()).toBeGreaterThan(20)
})
