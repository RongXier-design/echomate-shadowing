import { existsSync } from 'node:fs'
import {
  expect,
  LONG_CAPTIONS_FIXTURE,
  loadVideo,
  closeTranscriptInfo,
  openTranscriptInfo,
  playToEndOf,
  positionMs,
  replaySentence,
  shoot,
  test,
} from './fixtures'

/**
 * 全文视图：按句排版、当前句的标记、句尾重播回切、自动滚动。
 * 跑在假播放器 + 本地字幕替身上：离线、确定性。
 */

const URL = 'https://www.youtube.com/watch?v=UF8uR6Z6KLc'

/** 加载视频并等全文视图就绪 */
async function open(window: Parameters<typeof loadVideo>[0]) {
  await loadVideo(window, URL)
  await window.locator('[data-testid="transcript"][data-status="ready"]').waitFor()
}

/**
 * **不滚动字幕栏**，把当前句换到最后一句：直接对最后一句的重播按钮发一次 click。
 * （用鼠标去点的话 Playwright 会先把那一句滚进视野，那就验不到"自动滚"了。）
 */
async function jumpToLast(window: Parameters<typeof loadVideo>[0]) {
  const count = await window.getByTestId('sentence').count()
  await window
    .getByTestId('sentence')
    .last()
    .getByTestId('sentence-replay')
    .evaluate((el) => (el as HTMLButtonElement).click())
  await window.locator(`[data-testid="shadow-bar"][data-index="${count - 1}"]`).waitFor()
}

/** 当前高亮句是否完整落在滚动容器的可见区域内 */
function activeVisible(window: Parameters<typeof loadVideo>[0]) {
  return window.evaluate(() => {
    const box = document.querySelector('[data-testid="transcript-body"]')
    const el = box?.querySelector('[data-active="true"]')
    if (!box || !el) return null
    const b = box.getBoundingClientRect()
    const e = el.getBoundingClientRect()
    return e.top >= b.top - 1 && e.bottom <= b.bottom + 1
  })
}

test('全文按句排版，而不是原样列出字幕条', async ({ window }) => {
  await open(window)

  const panel = window.locator('[data-testid="transcript"]')
  const units = Number(await panel.getAttribute('data-unit-count'))
  const cues = Number(await panel.getAttribute('data-cue-count'))

  // 断句把碎片化的字幕合成了句子，所以句子数明显少于字幕条数
  expect(units).toBeGreaterThan(0)
  expect(units).toBeLessThan(cues)
  expect(await window.getByTestId('sentence').count()).toBe(units)

  // 句子是成句的文本，不是 "thank" 这种碎片
  const first = (await window.getByTestId('sentence').first().textContent()) ?? ''
  expect(first.trim().split(/\s+/).length).toBeGreaterThan(5)

  const shot = await shoot(window, 'transcript-view')
  expect(existsSync(shot)).toBe(true)
})

test('点某一句句尾的重播，跳到那句的起始时间并从那里播', async ({ window }) => {
  await open(window)

  const target = window.getByTestId('sentence').nth(4)
  const startMs = Number(await target.getAttribute('data-start-ms'))
  expect(startMs).toBeGreaterThan(0)

  await replaySentence(window, 4)

  // 跳过去了
  await expect.poll(() => positionMs(window)).toBeGreaterThanOrEqual(startMs)
  expect(await positionMs(window)).toBeLessThan(startMs + 3000)
  // 并且真的开始播了（"回切重播"，不是只把位置挪过去）
  await expect(window.getByTestId('player-status')).toHaveAttribute('data-status', 'playing')
  // 被点的那句成为当前句
  await expect(target).toHaveAttribute('data-active', 'true')
})

test('重播靠后的句子再重播靠前的句子，能真的回切', async ({ window }) => {
  await open(window)

  await replaySentence(window, 8)
  const laterStart = Number(
    await window.getByTestId('sentence').nth(8).getAttribute('data-start-ms'),
  )
  await expect.poll(() => positionMs(window)).toBeGreaterThanOrEqual(laterStart)

  const earlier = window.getByTestId('sentence').nth(1)
  const earlierStart = Number(await earlier.getAttribute('data-start-ms'))
  await replaySentence(window, 1)

  await expect.poll(() => positionMs(window)).toBeLessThan(laterStart)
  expect(await positionMs(window)).toBeGreaterThanOrEqual(earlierStart)
  await expect(earlier).toHaveAttribute('data-active', 'true')
})

test('「继续」往下走时，当前句的标记跟着换到下一句', async ({ window }) => {
  await open(window)
  const panel = window.locator('[data-testid="transcript"]')

  await playToEndOf(window, 2)
  await expect(panel).toHaveAttribute('data-active-index', '2')

  await window.getByTestId('shadow-continue').click()
  await expect(panel).toHaveAttribute('data-active-index', '3')
  await expect(window.getByTestId('sentence').nth(3)).toHaveAttribute('data-active', 'true')
  await expect(window.locator('[data-testid="sentence"][data-active="true"]')).toHaveCount(1)
})

/**
 * 字幕一就绪，当前句就是播放位置所在的那一句——刚加载完是第 1 句
 * （v2.1 之前第一句开始前不标任何句子；现在字幕就绪即进入逐句跟读，总有一句是"当前"）。
 */
test('刚加载完，当前句就是第 1 句', async ({ window }) => {
  await open(window)

  const panel = window.locator('[data-testid="transcript"]')
  await expect(panel).toHaveAttribute('data-active-index', '0')
  await expect(window.locator('[data-testid="sentence"][data-active="true"]')).toHaveCount(1)
  await expect(window.getByTestId('sentence').first()).toHaveAttribute('data-active', 'true')
})

/**
 * 滚动相关用例用更长的字幕：默认那份只溢出几十像素，
 * 当前句永远在可见区内，自动滚动根本不会触发——验了个寂寞。
 */
test.describe('长文本的滚动', () => {
  test.use({ fixtureCaptions: LONG_CAPTIONS_FIXTURE })

  test('内容确实超出容器，需要滚动才能读完', async ({ window }) => {
    await open(window)
    const box = window.getByTestId('transcript-body')
    const geo = await box.evaluate((el) => ({
      scrollable: el.scrollHeight - el.clientHeight,
      client: el.clientHeight,
    }))
    // 至少能滚一屏，否则下面两条用例验不到东西
    expect(geo.scrollable, '文本不够长，滚动用例验不到东西').toBeGreaterThan(geo.client)
  })

  test('开着跟随时，当前句会自动滚进可见区', async ({ window }) => {
    await open(window)
    const box = window.getByTestId('transcript-body')
    await openTranscriptInfo(window)
    await expect(window.getByTestId('follow-toggle')).toHaveAttribute('data-on', 'true')
    await closeTranscriptInfo(window)

    // 先滚回顶部，再跳到最后一句——不自动滚的话它会留在视野之外
    await box.evaluate((el) => el.scrollTo({ top: 0, behavior: 'auto' }))
    await jumpToLast(window)

    await expect.poll(() => activeVisible(window), { timeout: 5000 }).toBe(true)
    expect(await box.evaluate((el) => el.scrollTop)).toBeGreaterThan(0)
  })

  test('关掉跟随后就不再自动滚', async ({ window }) => {
    await open(window)
    const box = window.getByTestId('transcript-body')

    await openTranscriptInfo(window)
    await window.getByTestId('follow-toggle').click()
    await expect(window.getByTestId('follow-toggle')).toHaveAttribute('data-on', 'false')
    await closeTranscriptInfo(window)

    await box.evaluate((el) => el.scrollTo({ top: 0, behavior: 'auto' }))
    await jumpToLast(window)

    // 高亮照样跟着走，只是不再动滚动条
    await expect(window.locator('[data-testid="sentence"][data-active="true"]')).toHaveCount(1)
    await window.waitForTimeout(800)
    expect(await box.evaluate((el) => el.scrollTop)).toBe(0)
  })
})
