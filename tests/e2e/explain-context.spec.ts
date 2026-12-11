import type { Page } from '@playwright/test'
import { PUNCTUATED_CAPTIONS_FIXTURE, expect, selectText, test, fillUrl } from './fixtures'

/**
 * 「在这个视频里」的上下文真的从渲染进程带到了主进程（v2.1-M4-5，TDD §7.5）。
 *
 * ## 为什么非要有这一组
 *
 * 取前后句（`neighborsOf`）、清理（`sanitizeNeighbors`）、拼进提示词（`buildExplainUser`）、
 * 服务层传下去——四段在单测里各自都验过了。但"分开都对"不等于"接上了"（§0.1 的坑）：
 * `LookupCard` 不传 `neighbors`，四段单测**一条都不红**。
 *
 * e2e 看不到请求本身，靠的是离线替身收到【视频】【前后】时在讲解里回显
 * （`VIDEO_ECHO_PREFIX` / `NEIGHBORS_ECHO_PREFIX`，只在替身里）。
 * 前后句回显的是**条数**：开头那句取几句、差一位（off-by-one），只有条数看得出来。
 */

const URL = 'https://www.youtube.com/watch?v=UF8uR6Z6KLc'
const TITLE = 'Steve Jobs Stanford Commencement Speech'
/** 和 fake.ts 里那两个前缀同一串（fake.ts 在主进程侧，这里不 import 它） */
const VIDEO_ECHO = '（替身收到了【视频】：'
const NEIGHBORS_ECHO = '（替身收到了【前后】：'

test.use({ fixtureCaptions: PUNCTUATED_CAPTIONS_FIXTURE, fixtureTitle: TITLE })

async function loadTranscript(page: Page) {
  await fillUrl(page, URL)
  await page.getByTestId('load-button').click()
  await expect(page.getByTestId('transcript')).toHaveAttribute('data-status', 'ready')
}

async function explain(page: Page, needle: string) {
  await selectText(page, needle)
  await expect(page.getByTestId('lookup-card')).toHaveAttribute('data-status', 'ready')
  await page.getByTestId('lookup-ai').click()
  await expect(page.getByTestId('explain')).toHaveAttribute('data-status', 'done', {
    timeout: 15_000,
  })
}

/**
 * 这个词所在那句的下标、以及字幕一共几句——**从界面上读**，不按 fixture 文本手算：
 * 断句规则（补标点、换讲话人必断……）改了，句子怎么切会变，手算的期望值就跟着错。
 */
async function positionOf(page: Page, needle: string): Promise<{ index: number; total: number }> {
  const sentences = page.getByTestId('sentence')
  const total = await sentences.count()
  for (let i = 0; i < total; i++) {
    const el = sentences.nth(i)
    if (((await el.textContent()) ?? '').includes(needle)) {
      return { index: Number(await el.getAttribute('data-index')), total }
    }
  }
  throw new Error(`字幕里找不到 ${needle}`)
}

const expectedEcho = ({ index, total }: { index: number; total: number }) =>
  `${NEIGHBORS_ECHO}前 ${Math.min(2, index)} 句、后 ${Math.min(2, total - 1 - index)} 句）`

test.describe('解词请求里带上视频标题 + 前后句', () => {
  test('字幕中间的词：前后各两句、标题都到了主进程', async ({ window }) => {
    await loadTranscript(window)
    const pos = await positionOf(window, 'college')
    // 前提：这个词真的在中间。否则下面那条断言验的就是边界、不是"中间"
    expect(pos.index).toBeGreaterThanOrEqual(2)
    expect(pos.total - 1 - pos.index).toBeGreaterThanOrEqual(2)

    await explain(window, 'college')
    const text = window.getByTestId('explain-text')
    await expect(text).toContainText(`${VIDEO_ECHO}${Array.from(TITLE).slice(0, 12).join('')}…）`)
    await expect(text).toContainText(expectedEcho(pos))
    await expect(text).toContainText(`${NEIGHBORS_ECHO}前 2 句、后 2 句）`)
  })

  test('第一句里的词：前面一句都没有（边界不许差一位）', async ({ window }) => {
    await loadTranscript(window)
    const pos = await positionOf(window, 'stories')
    expect(pos.index).toBe(0)

    await explain(window, 'stories')
    await expect(window.getByTestId('explain-text')).toContainText(expectedEcho(pos))
    await expect(window.getByTestId('explain-text')).toContainText(`${NEIGHBORS_ECHO}前 0 句`)
  })

  /**
   * 阳性对照：搜索框里查的词不算"来自这个视频"——标题、前后句一样都不许带。
   * 回显无条件出现的话，上面两条什么都证明不了。
   */
  test('搜索框里查的词：没有【视频】也没有【前后】', async ({ window }) => {
    await loadTranscript(window)
    await window.getByTestId('dict-search-input').fill('college')
    await window.getByTestId('dict-search-input').press('Enter')
    await expect(window.getByTestId('lookup-card')).toHaveAttribute('data-status', 'ready')
    await window.getByTestId('lookup-ai').click()
    await expect(window.getByTestId('explain')).toHaveAttribute('data-status', 'done', {
      timeout: 15_000,
    })
    const text = window.getByTestId('explain-text')
    await expect(text).not.toContainText(VIDEO_ECHO)
    await expect(text).not.toContainText(NEIGHBORS_ECHO)
  })
})
