import type { Page } from '@playwright/test'
import { PUNCTUATED_CAPTIONS_FIXTURE, expect, selectText, test, fillUrl } from './fixtures'

/**
 * 最近收藏的词真的进了解词请求（v2.1-M4-6，TDD §7.3）。
 *
 * 取词（`recentVocabTerms`）、清理、拼进提示词、服务层排除当前词——单测里各自都验过了，
 * 但 IPC 那里把 `recentVocab` 接成"永远空列表"的话，那几段单测**一条都不红**。
 * 这一组走真路径：**在界面上收藏** → 生词本表 → explain deps → 请求，
 * 靠离线替身回显"N 个，第一个是 X"（`RECENT_VOCAB_ECHO_PREFIX`，只在替身里）。
 * 条数看得出"当前词有没有被排除"，第一个看得出"顺序是不是最新的在前"。
 */

const URL = 'https://www.youtube.com/watch?v=UF8uR6Z6KLc'
/** 和 fake.ts 的 RECENT_VOCAB_ECHO_PREFIX 同一串（fake.ts 在主进程侧，这里不 import 它） */
const ECHO = '（替身收到了【我最近收藏的词】：'

test.use({ fixtureCaptions: PUNCTUATED_CAPTIONS_FIXTURE })

async function loadTranscript(page: Page) {
  await fillUrl(page, URL)
  await page.getByTestId('load-button').click()
  await expect(page.getByTestId('transcript')).toHaveAttribute('data-status', 'ready')
}

async function openCard(page: Page, needle: string) {
  await selectText(page, needle)
  await expect(page.getByTestId('lookup-card')).toHaveAttribute('data-status', 'ready')
}

/** 只收藏词典部分（不点 AI）：收藏这件事本身就够让它进"最近收藏的词" */
async function save(page: Page, needle: string) {
  await openCard(page, needle)
  await page.getByTestId('lookup-save').click()
  await expect(page.getByTestId('lookup-save')).toHaveAttribute('data-saved', 'true')
  await page.getByTestId('lookup-close').click()
}

async function explain(page: Page, needle: string) {
  await openCard(page, needle)
  await page.getByTestId('lookup-ai').click()
  await expect(page.getByTestId('explain')).toHaveAttribute('data-status', 'done', {
    timeout: 15_000,
  })
}

test.describe('解词请求里带上最近收藏的词', () => {
  test('收藏了两个词，再查第三个：两个都到了，最新收藏的排第一', async ({ window }) => {
    await loadTranscript(window)
    await save(window, 'college')
    await save(window, 'hungry')

    await explain(window, 'foolish')
    await expect(window.getByTestId('explain-text')).toContainText(`${ECHO}2 个，第一个是 hungry）`)
  })

  test('查一个已经收藏过的词：它自己不在列表里', async ({ window }) => {
    await loadTranscript(window)
    await save(window, 'college')
    await save(window, 'hungry')

    await explain(window, 'hungry')
    await expect(window.getByTestId('explain-text')).toContainText(`${ECHO}1 个，第一个是 college）`)
  })

  /** 阳性对照：生词本是空的 → 一个字都不回显（回显无条件出现的话，上面两条什么都证明不了） */
  test('生词本是空的：没有这一段', async ({ window }) => {
    await loadTranscript(window)
    await explain(window, 'foolish')
    await expect(window.getByTestId('explain-text')).not.toContainText(ECHO)
  })
})
