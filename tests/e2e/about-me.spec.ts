import type { Page } from '@playwright/test'
import {
  ABOUT_ME_CACHE_NOTE,
  ABOUT_ME_MAX_CHARS,
  ABOUT_ME_PLACEHOLDER,
  ABOUT_ME_PRIVACY,
} from '@shared/about-me'
import { PUNCTUATED_CAPTIONS_FIXTURE, expect, readDb, selectText, test, fillUrl } from './fixtures'

/**
 * 「关于我」（v2.1-M4-4，TDD §7.2）。
 *
 * ## 和单测的分工
 *
 * | 哪一组 | 验什么 |
 * |---|---|
 * | `tests/unit/about-me.test.ts` | 清理规则、拼提示词、隐私说明 ↔ 字段对照 |
 * | `tests/unit/explain-service.test.ts` | 每次现读、不进缓存键 |
 * | **这一组** | 设置页真的存得住；**存下的那段真的进了解词请求**（IPC → 设置表 → deps） |
 *
 * 第二件只有这里证得了：e2e 看不到请求本身，靠的是离线替身收到【关于我】时在讲解里
 * 回显一行（`ABOUT_ME_ECHO_PREFIX`，只在替身里，Xixi 2026-11-13 同意）。
 *
 * ⚠️ 文案的"读起来对不对"断言抓不到（§2.4），截图 27~29 给人看。
 */

const URL = 'https://www.youtube.com/watch?v=UF8uR6Z6KLc'
/** 和 fake.ts 的 ABOUT_ME_ECHO_PREFIX 同一串。fake.ts 在主进程侧，这里不 import 它 */
const ECHO = '（替身收到了「关于我」：'

test.use({ fixtureCaptions: PUNCTUATED_CAPTIONS_FIXTURE })

/** 进设置页，并点「编辑」把「关于我」原地展开（v2.2：平时收着，只有一行说明和一个按钮） */
async function openSettings(page: Page) {
  await page.getByTestId('settings-open').click()
  await expect(page.getByTestId('about-me-settings')).toHaveAttribute('data-loaded', 'true')
  await page.getByTestId('about-me-edit').click()
  await expect(page.getByTestId('about-me-editor')).toBeVisible()
}

async function closeSettings(page: Page) {
  await page.getByTestId('settings-close').click()
}

async function explainCollege(page: Page) {
  await fillUrl(page, URL)
  await page.getByTestId('load-button').click()
  await expect(page.getByTestId('transcript')).toHaveAttribute('data-status', 'ready')
  await selectText(page, 'college')
  await expect(page.getByTestId('lookup-card')).toHaveAttribute('data-status', 'ready')
  await page.getByTestId('lookup-ai').click()
  await expect(page.getByTestId('explain')).toHaveAttribute('data-status', 'done', {
    timeout: 15_000,
  })
}

function storedAboutMe(userDataDir: string): string | null {
  const row = readDb(userDataDir, (db) =>
    db.prepare("SELECT value FROM settings WHERE key = 'lookup.aboutMe'").get(),
  ) as { value: string } | undefined
  return row?.value ?? null
}

test.describe('设置页 · 关于我', () => {
  test('平时收着：一行说明 + 「编辑」，点开才原地出现输入框，再点收起', async ({ window }) => {
    await window.getByTestId('settings-open').click()
    const row = window.getByTestId('about-me-settings')
    await expect(row).toHaveAttribute('data-loaded', 'true')
    // 收着的时候也说了这段话会发给 AI、不想发就留空
    await expect(row).toContainText('不想发给 AI 就留空')
    await expect(window.getByTestId('about-me-input')).toHaveCount(0)

    const edit = window.getByTestId('about-me-edit')
    await expect(edit).toHaveText('编辑')
    await expect(edit).toHaveAttribute('aria-expanded', 'false')
    await edit.click()
    await expect(window.getByTestId('about-me-input')).toBeVisible()
    await expect(edit).toHaveAttribute('aria-expanded', 'true')
    // 输入框出现在这一行里面（原地），不是弹窗
    expect(
      await window.getByTestId('about-me-input').evaluate((el) => el.closest('[data-testid="about-me-settings"]') !== null),
    ).toBe(true)

    await edit.click()
    await expect(window.getByTestId('about-me-input')).toHaveCount(0)
  })

  test('三句文案都在：占位提示、隐私说明、改了不自动重写', async ({ window }) => {
    await openSettings(window)
    await expect(window.getByTestId('about-me-input')).toHaveAttribute(
      'placeholder',
      ABOUT_ME_PLACEHOLDER,
    )
    // ⚠️ 隐私说明在编辑期间**一直显示**，不是只写在占位提示里（占位提示一打字就没了）
    await expect(window.getByTestId('about-me-privacy')).toHaveText(ABOUT_ME_PRIVACY)
    await expect(window.getByTestId('about-me-cache-note')).toHaveText(ABOUT_ME_CACHE_NOTE)

    await window.getByTestId('about-me-input').fill('在美国生活')
    await expect(window.getByTestId('about-me-privacy')).toBeVisible()
  })

  test('填写 → 保存 → 关掉再打开，内容还在，而且真的写进了库', async ({ window, userDataDir }) => {
    await openSettings(window)
    // 没改动时保存是灰的：点了也没东西可存
    await expect(window.getByTestId('about-me-save')).toBeDisabled()

    await window.getByTestId('about-me-input').fill('  在美国生活，做软件开发  ')
    await expect(window.getByTestId('about-me-count')).toHaveText(`11 / ${ABOUT_ME_MAX_CHARS}`)
    await window.getByTestId('about-me-save').click()
    await expect(window.getByTestId('about-me-result')).toHaveText('已保存。')

    // 回填的是主进程实际存下的那份（首尾空白去掉了）
    await expect(window.getByTestId('about-me-input')).toHaveValue('在美国生活，做软件开发')
    expect(storedAboutMe(userDataDir)).toBe('在美国生活，做软件开发')

    await closeSettings(window)
    await openSettings(window)
    await expect(window.getByTestId('about-me-input')).toHaveValue('在美国生活，做软件开发')
  })

  test('清空再保存 = 不再发送，而且说清楚', async ({ window, userDataDir }) => {
    await openSettings(window)
    await window.getByTestId('about-me-input').fill('在美国生活')
    await window.getByTestId('about-me-save').click()
    await expect(window.getByTestId('about-me-result')).toHaveText('已保存。')

    await window.getByTestId('about-me-input').fill('')
    await window.getByTestId('about-me-save').click()
    await expect(window.getByTestId('about-me-result')).toContainText('不再发送「关于我」')
    expect(storedAboutMe(userDataDir)).toBe('')
  })

  /**
   * ⚠️ 超过 500 字：不让保存、也不偷偷截断（Xixi 2026-11-13 定）。
   * 要钉的是**库里一个字都没变**——只看按钮灰不灰的话，"灰了但其实存进去了一份截断的"抓不到。
   */
  test('超过 500 字：计数变色、保存变灰、给一句提示，库里一个字没动', async ({
    window,
    userDataDir,
  }) => {
    await openSettings(window)
    await window.getByTestId('about-me-input').fill('字'.repeat(ABOUT_ME_MAX_CHARS))
    await expect(window.getByTestId('about-me-count')).toHaveAttribute('data-over', 'false')
    await expect(window.getByTestId('about-me-save')).toBeEnabled()

    await window.getByTestId('about-me-input').fill('字'.repeat(ABOUT_ME_MAX_CHARS + 1))
    await expect(window.getByTestId('about-me-count')).toHaveText(
      `${ABOUT_ME_MAX_CHARS + 1} / ${ABOUT_ME_MAX_CHARS}`,
    )
    await expect(window.getByTestId('about-me-count')).toHaveAttribute('data-over', 'true')
    await expect(window.getByTestId('about-me-save')).toBeDisabled()
    await expect(window.getByTestId('about-me-over')).toContainText('删掉一些再保存')
    // 用户写的那 501 个字原样留在框里，没有被截
    await expect(window.getByTestId('about-me-input')).toHaveValue('字'.repeat(ABOUT_ME_MAX_CHARS + 1))
    expect(storedAboutMe(userDataDir)).toBeNull()
  })
})

test.describe('解词请求里带上「关于我」', () => {
  /**
   * ⚠️⚠️ 这一条证的是**整条线**：设置页 → `lookup:aboutMe:set` → settings 表 →
   * explain deps 的 `readAboutMe(db)` → `buildExplainUser` → 替身收到。
   * 单测把这几段分开都验过了，但"分开都对"不等于"接上了"（§0.1 的坑）。
   * 回显的是**内容的前 12 个字**，不只是"收到了"：读错了键、读到空串都会红。
   */
  test('设置里存了 → 替身在讲解里回显那段内容', async ({ window }) => {
    await openSettings(window)
    await window.getByTestId('about-me-input').fill('在美国生活，做软件开发，正在学 AI 工程')
    await window.getByTestId('about-me-save').click()
    await expect(window.getByTestId('about-me-result')).toHaveText('已保存。')
    await closeSettings(window)

    await explainCollege(window)
    await expect(window.getByTestId('explain-text')).toContainText(
      `${ECHO}在美国生活，做软件开发，…）`,
    )
  })

  /** 阳性对照：没填 → 一个字都不回显（回显无条件出现的话，上面那条什么都证明不了） */
  test('没填 → 讲解里没有回显', async ({ window }) => {
    await explainCollege(window)
    await expect(window.getByTestId('explain-text')).not.toContainText(ECHO)
  })
})
