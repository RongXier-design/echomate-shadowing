import type { Page } from '@playwright/test'
import {
  PUNCTUATED_CAPTIONS_FIXTURE,
  expect,
  readDb,
  nativePause,
  selectText,
  shoot,
  test,
} from './fixtures'

/**
 * 复习页的长相和键盘（v2.2，设计稿 Review）。
 *
 * 排程、落库、"复习时不调 AI"那几条在 vocab.spec.ts 里，这里不重复。
 * 这一组只管这次改版新增的两件事：
 *   · 版面上每样东西是什么角色（一行字 / 主要按钮 / 三个等宽的次要按钮 / 文字链接）；
 *   · 快捷键真的能用，而且**不会顺手把背后的视频播起来**。
 */

const URL = 'https://www.youtube.com/watch?v=UF8uR6Z6KLc'

test.use({ fixtureCaptions: PUNCTUATED_CAPTIONS_FIXTURE })

async function loadVideo(page: Page) {
  await page.getByTestId('url-input').fill(URL)
  await page.getByTestId('load-button').click()
  await expect(page.locator('[data-testid="transcript"][data-status="ready"]')).toBeVisible()
  await expect(page.locator('[data-testid="player-status"][data-status="ready"]')).toBeVisible()
}

/** 视频在不在播：播放器状态挂在视频区上 */
const playerStatus = (page: Page) => page.getByTestId('player-status')

/** 只收藏词典部分（不点 AI）：这一组验的是复习页，卡里有没有讲解无所谓 */
async function save(page: Page, needle: string) {
  // 选中就查：没有「查词」那颗中间按钮了
  await selectText(page, needle)
  await expect(page.getByTestId('lookup-card')).toHaveAttribute('data-status', 'ready')
  await page.getByTestId('lookup-save').click()
  await expect(page.getByTestId('lookup-save')).toHaveAttribute('data-saved', 'true')
  await page.getByTestId('lookup-close').click()
}

async function openReview(page: Page) {
  await page.getByTestId('tab-review').click()
  await expect(page.locator('[data-testid="review-page"][data-status="ready"]')).toBeVisible()
}

/** 这一页上墨色实底的按钮（主要按钮）有哪些 */
async function solidButtons(page: Page): Promise<string[]> {
  return page.getByTestId('review-page').evaluate((root) => {
    const probe = document.createElement('i')
    probe.style.color = 'var(--primary)'
    root.appendChild(probe)
    const ink = getComputedStyle(probe).color
    probe.remove()
    return [...root.querySelectorAll('button')]
      .filter((b) => getComputedStyle(b).backgroundColor === ink)
      .map((b) => b.getAttribute('data-testid') ?? '')
  })
}

test.describe('复习页的版面', () => {
  test('翻开前：一行状态、词条、原句、掌握情况，一个主要按钮「看答案」', async ({ window }) => {
    await loadVideo(window)
    await save(window, 'college')
    await openReview(window)

    // 标题行右边是一行字，不是三个胶囊
    await expect(window.getByTestId('review-status')).toHaveText('还剩 1 条 · 节奏：按记忆曲线')
    expect(
      await window.getByTestId('review-status').evaluate((el) => {
        const s = getComputedStyle(el)
        return [s.borderTopWidth, s.backgroundColor]
      }),
    ).toEqual(['0px', 'rgba(0, 0, 0, 0)'])

    const card = window.getByTestId('review-card')
    // 卡片没有盒子，只有上面一条 2px 的墨线
    expect(
      await card.evaluate((el) => {
        const s = getComputedStyle(el)
        return [s.borderTopWidth, s.borderLeftWidth, s.borderRightWidth, s.borderBottomWidth]
      }),
    ).toEqual(['2px', '0px', '0px', '0px'])

    await expect(card.getByTestId('review-prompt')).toHaveText('college')
    await expect(card.getByTestId('review-prompt')).toHaveCSS('font-size', '44px')

    // 原句是提示：就是那句话本身，前面没有「出现在：」
    const context = card.getByTestId('review-context')
    await expect(context).toContainText('college')
    await expect(context).not.toContainText('出现在')
    await expect(context).toHaveCSS('font-size', '19px')

    await expect(card.getByTestId('review-meta')).toHaveText('还没复习过')

    // 键位直接写在按钮上
    const reveal = card.getByTestId('review-reveal')
    await expect(reveal).toHaveText('看答案 Space')
    await expect(reveal.locator('kbd')).toHaveText('Space')
    expect(await solidButtons(window)).toEqual(['review-reveal'])

    // 报头放不下的两个数退到卡片下面
    await expect(window.getByTestId('review-summary')).toHaveText('生词本 1 条 · 没复习过 1 条')

    await shoot(window, 'review-front')
  })

  test('翻开后：释义、「记得怎么样？」、三个等宽的次要按钮带 1 / 2 / 3', async ({ window }) => {
    await loadVideo(window)
    await save(window, 'college')
    await openReview(window)
    await window.getByTestId('review-reveal').click()

    await expect(window.getByTestId('review-answer').getByTestId('dict-translation').first()).toBeVisible()
    // 原句已经写在词条下面了，答案里不再印一遍「原句：…」
    await expect(window.getByTestId('review-answer').getByTestId('lookup-context')).toBeHidden()
    /*
      答案是一行（Review.dc.html）：释义 18px 在前，音标是跟在同一行后面的 14px 灰字。
      没有朗读按钮，没有「来源：…」。
    */
    const answer = window.getByTestId('review-answer')
    await expect(answer.getByTestId('speak')).toBeHidden()
    await expect(answer.getByTestId('lookup-pron-source')).toBeHidden()
    const zh = answer.getByTestId('dict-translation').first()
    const ipa = answer.getByTestId('lookup-ipa')
    await expect(zh).toHaveCSS('font-size', '18px')
    await expect(ipa).toHaveCSS('font-size', '14px')
    await expect(ipa).toHaveCSS('color', 'rgb(90, 90, 90)')
    const [zb, ib] = [await zh.boundingBox(), await ipa.boundingBox()]
    expect(ib!.x, '音标不在释义后面').toBeGreaterThan(zb!.x)
    expect(Math.abs(ib!.y + ib!.height - (zb!.y + zb!.height)), '音标和释义不在同一行').toBeLessThan(12)
    // 答案到「记得怎么样？」是这一栏统一的 16px，没有多出来的空
    const ask = await window.getByTestId('review-page').getByText('记得怎么样？').boundingBox()
    const body = await answer.boundingBox()
    expect(Math.round(ask!.y - (body!.y + body!.height))).toBe(16)
    await expect(window.getByTestId('review-page').getByText('记得怎么样？')).toBeVisible()

    const grades = window.getByTestId('review-grades').getByRole('button')
    await expect(grades).toHaveText(['忘了 1', '模糊 2', '认识 3'])
    await expect(grades.locator('kbd')).toHaveText(['1', '2', '3'])

    const boxes = await grades.evaluateAll((els) =>
      els.map((el) => {
        const r = el.getBoundingClientRect()
        return { w: Math.round(r.width), top: Math.round(r.top) }
      }),
    )
    expect(new Set(boxes.map((b) => b.w)).size, '三个按钮不一样宽').toBe(1)
    expect(new Set(boxes.map((b) => b.top)).size, '三个按钮不在同一排').toBe(1)
    expect(boxes[0].w).toBeGreaterThan(150)

    // 翻开之后这一屏没有主要按钮：三档是并列的，不该有一个被画成"推荐答案"
    expect(await solidButtons(window)).toEqual([])
    await expect(window.getByTestId('review-reveal')).toHaveCount(0)

    await shoot(window, 'review-back')
  })

  /**
   * ⚠️ 这一条依赖 App.tsx 把 `onJump` 接到切标签页上
   * （`<ReviewPage onJump={() => setTab('play')} />`）。
   */
  test('点「回到这个词出现的那一句」回到播放页，停在那一句上', async ({ window }) => {
    await loadVideo(window)
    await save(window, 'graduated')
    await openReview(window)

    const link = window.getByTestId('review-jump')
    await expect(link).toHaveText('回到这个词出现的那一句')
    // 文字链接：没有边框和底，有下划线
    expect(
      await link.evaluate((el) => {
        const s = getComputedStyle(el)
        return [el.tagName, s.borderTopWidth, s.textDecorationLine]
      }),
    ).toEqual(['BUTTON', '0px', 'underline'])

    await link.click()

    await expect(window.getByTestId('tab-play')).toHaveAttribute('data-active', 'true')
    const active = window.locator('[data-testid="sentence"][data-active="true"]')
    await expect(active).toHaveCount(1)
    await expect(active).toContainText('graduated')
  })
})

test.describe('复习页的快捷键', () => {
  test('空格看答案，3 评「认识」：全程不碰鼠标，而且真的落库', { tag: '@smoke' }, async ({ window, userDataDir }) => {
    await loadVideo(window)
    await save(window, 'college')
    await save(window, 'hungry')
    await openReview(window)
    const first = await window.getByTestId('review-card').getAttribute('data-term')

    /*
      ⚠️ 焦点这会儿还留在刚点过的「复习」标签上——这正是真实用户的状态。
      空格在按钮上本来是"再点它一次"，所以这里同时验了"焦点在别的按钮上也翻得开"。
    */
    await expect(window.getByTestId('tab-review')).toBeFocused()
    await window.keyboard.press('Space')
    await expect(window.getByTestId('review-answer')).toBeVisible()

    await window.keyboard.press('3')
    await expect(window.getByTestId('review-remaining')).toHaveText('还剩 1 条')
    await expect(window.getByTestId('review-card')).not.toHaveAttribute('data-term', first ?? '')
    // 下一张是盖着的
    await expect(window.getByTestId('review-answer')).toHaveCount(0)

    const graded = readDb(userDataDir, (db) =>
      db
        .prepare(
          'SELECT r.repetitions, r.lapses FROM review_state r JOIN vocab_items v ON v.id = r.vocab_id WHERE v.term = ?',
        )
        .get(first),
    ) as { repetitions: number; lapses: number }
    expect(graded).toEqual({ repetitions: 1, lapses: 0 })

    // 第二张：空格，1 =「忘了」
    await window.keyboard.press('Space')
    await expect(window.getByTestId('review-answer')).toBeVisible()
    await window.keyboard.press('1')
    await expect(window.getByTestId('review-done')).toBeVisible()

    const lapsed = readDb(userDataDir, (db) =>
      db.prepare('SELECT COUNT(*) n FROM review_state WHERE lapses = 1').get(),
    ) as { n: number }
    expect(lapsed.n).toBe(1)
  })

  test('2 是「模糊」：记一次复习、不算失误', async ({ window, userDataDir }) => {
    await loadVideo(window)
    await save(window, 'college')
    await openReview(window)

    await window.keyboard.press('Space')
    await expect(window.getByTestId('review-answer')).toBeVisible()
    await window.keyboard.press('2')
    await expect(window.getByTestId('review-done')).toBeVisible()

    const state = readDb(userDataDir, (db) =>
      db.prepare('SELECT repetitions, lapses FROM review_state').get(),
    ) as { repetitions: number; lapses: number }
    expect(state).toEqual({ repetitions: 1, lapses: 0 })
  })

  /** 没翻开答案就不能评分——键盘和鼠标是同一条规矩 */
  test('答案还盖着时按 1 / 2 / 3 什么都不发生', async ({ window, userDataDir }) => {
    await loadVideo(window)
    await save(window, 'college')
    await openReview(window)

    for (const key of ['1', '2', '3']) await window.keyboard.press(key)

    // 阳性对照：键盘监听是活的（空格翻得开），所以上面三下不是"根本没人在听"
    await window.keyboard.press('Space')
    await expect(window.getByTestId('review-answer')).toBeVisible()
    await expect(window.getByTestId('review-remaining')).toHaveText('还剩 1 条')

    const state = readDb(userDataDir, (db) =>
      db.prepare('SELECT repetitions, lapses FROM review_state').get(),
    ) as { repetitions: number; lapses: number }
    expect(state).toEqual({ repetitions: 0, lapses: 0 })
  })

  /**
   * ⚠️⚠️ **在复习页按空格，背后的视频不许动。**
   *
   * 播放页切走时只是隐藏、没有卸载，它在 window 上也听着空格。两边都响应的话，
   * 用户在这里翻一张卡，视频就在看不见的地方播起来了——没有任何报错，只有声音。
   */
  test('在复习页按空格不会把播放页的视频播起来', async ({ window }) => {
    await loadVideo(window)
    await save(window, 'college')

    // 阳性对照：在播放页，空格确实会播放——不然下面那句"没播"什么都没证明
    await window.keyboard.press('Space')
    await expect(playerStatus(window)).toHaveAttribute('data-status', 'playing')
    // 停下来用播放器原生的暂停键（应用自己没有播放键了）
    await nativePause(window)
    await expect(playerStatus(window)).toHaveAttribute('data-status', 'paused')

    await openReview(window)

    // ① 翻答案的那一下
    await window.keyboard.press('Space')
    await expect(window.getByTestId('review-answer')).toBeVisible()
    await expect(playerStatus(window)).toHaveAttribute('data-status', 'paused')

    // ② 答案已经翻开、空格没事可做的时候
    await window.keyboard.press('Space')
    // ③ 评完、整页只剩"做完了"的时候
    await window.keyboard.press('3')
    await expect(window.getByTestId('review-done')).toBeVisible()
    await window.keyboard.press('Space')

    // 给播放页那个监听一点时间（它要是收到了，状态是同步变的）
    await window.waitForTimeout(300)
    await expect(playerStatus(window)).toHaveAttribute('data-status', 'paused')

    // 回到播放页，空格重新归它：复习页的监听跟着页面一起卸掉了
    await window.getByTestId('tab-play').click()
    await window.keyboard.press('Space')
    await expect(playerStatus(window)).toHaveAttribute('data-status', 'playing')
  })

  /**
   * 复习页自己没有输入框，但设置面板可以叠在它上面打开，那里面有。
   * 这里往页面上放一个临时输入框来验那条规矩本身，不绑在设置面板的某个控件上
   * （那些控件有自己的保存逻辑，输一个字就会重新加载队列）。
   */
  test('在输入框里打字时不抢键：空格和数字都进了输入框', async ({ window, userDataDir }) => {
    await loadVideo(window)
    await save(window, 'college')
    await openReview(window)

    await window.evaluate(() => {
      const input = document.createElement('input')
      input.id = 'e2e-probe-input'
      document.body.appendChild(input)
    })
    const input = window.locator('#e2e-probe-input')

    await input.focus()
    await window.keyboard.press('Space')
    await expect(input).toHaveValue(' ')
    await expect(window.getByTestId('review-answer'), '在输入框里按空格把答案翻开了').toHaveCount(0)

    // 翻开之后在输入框里敲数字：是在打字，不是在评分
    await window.getByTestId('review-reveal').click()
    await input.focus()
    await window.keyboard.type('123')
    await expect(input).toHaveValue(' 123')
    await expect(window.getByTestId('review-remaining')).toHaveText('还剩 1 条')
    const state = readDb(userDataDir, (db) =>
      db.prepare('SELECT repetitions, lapses FROM review_state').get(),
    ) as { repetitions: number; lapses: number }
    expect(state).toEqual({ repetitions: 0, lapses: 0 })

    // 阳性对照：焦点一离开输入框，同一个键就是评分
    await input.blur()
    await window.keyboard.press('3')
    await expect(window.getByTestId('review-done')).toBeVisible()
  })

  /**
   * 空格"不管焦点在哪都看答案"只对鼠标留下的焦点成立（上面第一条）。
   * 用 Tab 走到别的按钮上再按空格，是在按那个按钮。
   */
  test('用 Tab 走到顶栏的按钮上再按空格：按下的是那个按钮，答案不翻开', async ({ window }) => {
    await loadVideo(window)
    await save(window, 'college')
    await openReview(window)

    await expect(window.getByTestId('tab-review')).toBeFocused()
    await window.keyboard.press('Shift+Tab')
    await expect(window.getByTestId('tab-vocab')).toBeFocused()
    await window.keyboard.press('Space')

    await expect(window.getByTestId('tab-vocab')).toHaveAttribute('data-active', 'true')
    await window.getByTestId('tab-review').click()
    await expect(window.getByTestId('review-reveal')).toBeVisible()
    await expect(window.getByTestId('review-answer')).toHaveCount(0)
  })

  test('「今日已练」浮层开着时：数字键不评分，空格不翻答案', async ({ window, userDataDir }) => {
    await loadVideo(window)
    await save(window, 'college')
    await openReview(window)

    // 答案盖着：浮层里按空格是按浮层的按钮，不翻底下的答案
    await window.getByTestId('today-open').click()
    await expect(window.getByTestId('today-panel')).toBeVisible()
    await window.getByTestId('study-toggle').focus()
    const label = await window.getByTestId('study-toggle').textContent()
    await window.keyboard.press('Space')
    await expect(window.getByTestId('study-toggle')).not.toHaveText(label ?? '')
    await expect(window.getByTestId('review-answer')).toHaveCount(0)
    await window.keyboard.press('Escape')
    await expect(window.getByTestId('today-panel')).toHaveCount(0)

    // 答案翻开：浮层开着时按 2 不评分
    await window.getByTestId('review-reveal').click()
    await window.getByTestId('today-open').click()
    await expect(window.getByTestId('today-panel')).toBeVisible()
    await window.keyboard.press('2')
    await window.waitForTimeout(300)
    await expect(window.getByTestId('review-remaining')).toHaveText('还剩 1 条')
    expect(
      readDb(userDataDir, (db) => (db.prepare('SELECT COUNT(*) c FROM review_state WHERE repetitions > 0 OR lapses > 0').get() as { c: number }).c),
    ).toBe(0)

    // 关掉浮层之后照常
    await window.keyboard.press('Escape')
    await window.keyboard.press('2')
    await expect(window.getByTestId('review-done')).toBeVisible()
  })

  test('翻开之后用 Tab 走到某一档再按空格，按下的就是那一档', async ({ window, userDataDir }) => {
    await loadVideo(window)
    await save(window, 'college')
    await openReview(window)
    await window.getByTestId('review-reveal').click()

    await window.getByTestId('review-grade-forgot').focus()
    await window.keyboard.press('Space')
    await expect(window.getByTestId('review-done')).toBeVisible()

    const state = readDb(userDataDir, (db) =>
      db.prepare('SELECT lapses FROM review_state').get(),
    ) as { lapses: number }
    expect(state.lapses).toBe(1)
  })
})
