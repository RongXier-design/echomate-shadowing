import {
  SPEAKER_CHANGE_FIXTURE,
  expect,
  openTranscriptInfo,
  readDb,
  selectFirstWord,
  shoot,
  test,
  fillUrl,
  replaySentence,
  playToEndOf,
} from './fixtures'

/**
 * R0 换讲话人（v2-M1）在真实界面上的表现。
 *
 * 用的是那份从真实视频截下来的替身：`>>` 的形态、时间戳都和线上一致，
 * 并且刻意包含了**对照组**——同一说话人的 ≤2 词短句（`"Wow."` / `"Yummy."`）。
 * 没有对照组的话，"只对换人生效"证明不了。
 */

const URL = 'https://www.youtube.com/watch?v=UF8uR6Z6KLc'

test.describe('换讲话人', () => {
  // 以 `auto` 身份送进来：这份替身自带标点，不会被送去补标点（v2-M0 §2.2）
  test.use({ fixtureCaptions: SPEAKER_CHANGE_FIXTURE, fixtureSource: 'auto' })

  /** 找第一句"换人开头 + ≤2 词"的附和 */
  const backchannelIndex = (window: import('@playwright/test').Page) =>
    window.evaluate(() => {
      const nodes = [...document.querySelectorAll('[data-testid="sentence"]')]
      const el = nodes.find(
        (n) =>
          n.getAttribute('data-speaker-change') === 'true' &&
          (n.textContent ?? '').trim().split(/\s+/).filter(Boolean).length <= 2,
      )
      return el ? Number(el.getAttribute('data-index')) : -1
    })

  async function open(window: import('@playwright/test').Page) {
    await fillUrl(window, URL)
    await window.getByTestId('load-button').click()
    await window.locator('[data-testid="transcript"][data-status="ready"]').waitFor()
  }

  test('全文里一个 `>>` 都不出现', async ({ window }) => {
    await open(window)
    const all = (await window.getByTestId('sentence').allInnerTexts()).join(' ')

    expect(all).not.toContain('>>')
    expect(all).not.toContain('>')
    // 替身里确实有换人标记，否则这条用例什么都没验到
    expect(all).toContain('you want a banana?')
  })

  /**
   * 换人处的记号是**句首的 `>>`**，不是横线。
   *
   * 横线在排版里表示"换内容 / 换段落"；这里要说的是"换人说话"，
   * 而 `>>` 正是字幕里表示换人的通用写法。
   *
   * 它由 CSS 伪元素画出来，所以这里只能用 getComputedStyle 的 ::before 去看——
   * 数元素是数不到的，而那恰恰是关键：伪元素的内容不进 textContent、
   * 也不进 window.getSelection()，查词上下文和生词本在结构上就不会被污染。
   *
   * 第一句是换人开头时**也显示**（和横线那套相反：线悬在全文开头上方没有意义）。
   */
  const beforeContent = (window: import('@playwright/test').Page, index: number) =>
    window.evaluate((i) => {
      // 记号画在句子**文字**那一段的前面（v2.2：句子那一行还装着句尾的重播按钮）
      const el = document.querySelector(
        `[data-testid="sentence"][data-index="${i}"] [data-testid="sentence-text"]`,
      )
      return el ? getComputedStyle(el, '::before').content : null
    }, index)

  test('换人开头的句子句首显示 `>>`，第一句也显示', async ({ window }) => {
    await open(window)

    const marked = window.locator('[data-testid="sentence"][data-speaker-change="true"]')
    const count = await marked.count()
    // 替身里确实有换人标记，否则下面的循环一次都不跑，什么都没验到
    expect(count, '替身里应该有几句换人开头的').toBeGreaterThanOrEqual(3)

    // 第一句就是换人开头（替身第一条 cue 是 ">> you want a banana?"）
    const sentences = await window.getByTestId('sentence').allInnerTexts()
    expect(sentences[0].trim()).toBe('you want a banana?')
    await expect(window.getByTestId('sentence').first()).toHaveAttribute(
      'data-speaker-change',
      'true',
    )

    // 每一句带标记的都看得见、且句首真的有 `>>`（含第一句）
    for (let n = 0; n < count; n += 1) {
      const index = Number(await marked.nth(n).getAttribute('data-index'))
      await expect(marked.nth(n)).toBeVisible()
      expect(await beforeContent(window, index), `第 ${index} 句句首该有 >>`).toBe('">> "')
    }

    // 横线那套已经删掉了
    expect(await window.getByTestId('speaker-break').count()).toBe(0)

    await shoot(window, 'speaker-change')
  })

  /** 对照组：同一说话人的 ≤2 词短句，句首不该有 `>>` */
  test('"Wow." / "Yummy." 句首没有 `>>`', async ({ window }) => {
    await open(window)

    for (const text of ['Wow.', 'Yummy.']) {
      const index = Number(
        await window
          .getByTestId('sentence')
          .filter({ hasText: text })
          .first()
          .getAttribute('data-index'),
      )
      expect(index, `替身里应该有独立的 "${text}"`).toBeGreaterThan(0)

      await expect(
        window.locator(`[data-testid="sentence"][data-index="${index}"]`),
      ).toHaveAttribute('data-speaker-change', 'false')
      expect(await beforeContent(window, index), `"${text}" 是同一个人说的，不该有 >>`).toBe('none')
    }
  })

  /**
   * **`>>` 只是显示，绝不能回到文本里。**
   *
   * unit.text 是断句词数、查词上下文和生词本 context 的共同来源
   * （查词上下文就是 .sentence 的 textContent，见 TranscriptPanel）。
   * 记号一旦掺进去："≤2 词附和"会多数一个词、查词会把 `>>` 当语境喂给模型、
   * 生词本会存下带 `>>` 的句子——**而这三处都不会报错**。
   *
   * 所以这里从一句**换人开头**的话上划词、存进生词本，直接查库里存下来的 context。
   */
  test('`>>` 不进文本：全文和生词本 context 里都没有它', async ({ window, userDataDir }) => {
    await open(window)

    const all = (await window.getByTestId('sentence').allInnerTexts()).join(' ')
    expect(all).not.toContain('>')

    const marked = window.locator('[data-testid="sentence"][data-speaker-change="true"]')
    const index = Number(await marked.first().getAttribute('data-index'))
    const sentence = (await marked.first().innerText()).trim()

    const term = await selectFirstWord(window, index)
    expect(term.length, '没选到词的话这条用例后面全是空的').toBeGreaterThan(0)
    await expect(window.getByTestId('lookup-card')).toBeVisible()
    await window.getByTestId('lookup-save').click()
    await expect(window.getByTestId('lookup-save')).toHaveAttribute('data-saved', 'true')

    const rows = readDb(userDataDir, (db) =>
      db.prepare('SELECT context FROM vocab_items').all(),
    ) as Array<{ context: string | null }>

    expect(rows).toHaveLength(1)
    // 存下来的就是那句换人开头的话本身（否则下一条可能在验一个空上下文）
    expect(rows[0].context).toBe(sentence)
    expect(rows[0].context, '生词本存的上下文里不许有 >>').not.toContain('>')
  })

  /**
   * 换人开头的 ≤2 词附和**不停**，而同一说话人的短句照常停。
   */
  test('跟读：同一人的短句照常停', async ({ window }) => {
    await open(window)

    const indexOf = async (text: string) =>
      Number(
        await window.getByTestId('sentence').filter({ hasText: text }).first().getAttribute('data-index'),
      )

    // ① 同一说话人的 "Wow." —— 照常停
    const wow = await indexOf('Wow.')
    // 这种短句只有几百毫秒，直接从句首播到句末
    await replaySentence(window, wow)
    await expect(
      window.locator(`[data-testid="shadow-bar"][data-paused="true"][data-index="${wow}"]`),
    ).toBeVisible()

    await shoot(window, 'speaker-change-paused')
  })

  /**
   * ② 换人开头的 ≤2 词附和 —— **不停**。
   *
   * 必须**自动推进**到它（点「继续」），不能直接重播它：那等于"用户主动选中"，
   * 那一句就该照常停（见下一条）。
   *
   * ⚠️ 这里**不挪播放位置**。这些附和单元只有几百毫秒（`"Yeah."` 480ms），
   * 直接让假播放器播过去，几百毫秒就到边界。
   */
  test('跟读：自动推进到换人附和时不停，直接播过去', async ({ window }) => {
    await open(window)

    const idx = await backchannelIndex(window)
    expect(idx, '替身里应该有换人开头的 ≤2 词附和').toBeGreaterThan(0)

    // 从它的**前一句**开始，让跟读自动推进过来
    await playToEndOf(window, idx - 1)
    await window.getByTestId('shadow-continue').click()
    await expect(window.locator('[data-testid="shadow-bar"]')).toHaveAttribute(
      'data-index',
      String(idx),
    )
    // 自动推进来的，不是用户选的
    await expect(window.locator('[data-testid="shadow-bar"]')).toHaveAttribute('data-sticky', '')

    // 播过这一句的末尾：**不该停**，而该直接推进到下一句
    await expect
      .poll(async () =>
        Number(await window.locator('[data-testid="shadow-bar"]').getAttribute('data-index')),
      )
      .toBeGreaterThan(idx)
    await expect(window.locator('[data-testid="shadow-bar"]')).toHaveAttribute(
      'data-paused',
      'false',
    )
  })

  /**
   * ③ 用户**主动重播**那句附和 → 照常停。
   * 他点了这句话就是想练它，自动推进和主动选择是两回事。
   */
  test('跟读：主动重播换人附和时，照常停', async ({ window }) => {
    await open(window)

    const idx = await backchannelIndex(window)
    await replaySentence(window, idx)

    // 主动点的那一句被记下来了
    await expect(window.locator('[data-testid="shadow-bar"]')).toHaveAttribute(
      'data-sticky',
      String(idx),
    )

    // 播到末尾应该停在**这一句**上，而不是被当成附和跳过去
    await expect(window.locator('[data-testid="shadow-bar"][data-paused="true"]')).toBeVisible()
    await expect(window.locator('[data-testid="shadow-bar"]')).toHaveAttribute(
      'data-index',
      String(idx),
    )
  })

  /** 「继续」是自动推进，不该把下一句也变成"用户选的" */
  test('点「继续」之后 sticky 被清掉', async ({ window }) => {
    await open(window)

    await replaySentence(window, 2)
    await expect(window.locator('[data-testid="shadow-bar"]')).toHaveAttribute('data-sticky', '2')

    await window.getByTestId('shadow-continue').click()
    await expect(window.locator('[data-testid="shadow-bar"]')).toHaveAttribute('data-sticky', '')
  })

  /**
   * M0 撤掉的那条 E2E 在这里补回来。
   *
   * 当时撤掉是因为唯一带标点的替身 `punctuated-en.json3` **每个 cue 只有
   * 一个"词"= 整句**，逐词贴回时一个都对不上、覆盖率恒为 0，补标点必然失败。
   * 这份替身有真正的词级时间，对齐得上。
   */
  test('自带标点时手动点「补标点」仍会真的调模型', async ({ window, userDataDir }) => {
    await open(window)

    // v2-M5：标点那一格搬进了「更多…」浮层（§7.1 第 7 条），先点开再验
    await openTranscriptInfo(window)
    await expect(window.getByTestId('punctuated')).toHaveText('自带标点')
    const before = readDb(userDataDir, (db) =>
      db.prepare('SELECT COUNT(*) c FROM punctuation').get(),
    ) as { c: number }
    expect(before.c).toBe(0)

    await openTranscriptInfo(window)
    await window.getByTestId('repunctuate').click()
    await expect(window.getByTestId('punctuated')).toHaveText('已补标点')

    const after = readDb(userDataDir, (db) =>
      db.prepare('SELECT COUNT(*) c FROM punctuation').get(),
    ) as { c: number }
    expect(after.c).toBe(1)
  })

  /** 补完标点之后 R0 仍然生效——`>>` 在送去补标点的那份文本里被还原回去了（v2-M1 §3.4） */
  test('补完标点之后换人记号还在，而文本里仍然没有 `>>`', async ({ window }) => {
    await open(window)
    await openTranscriptInfo(window)
    await window.getByTestId('repunctuate').click()
    await expect(window.getByTestId('punctuated')).toHaveText('已补标点')

    // 文本干净
    const all = (await window.getByTestId('sentence').allInnerTexts()).join(' ')
    expect(all).not.toContain('>')

    // 但换人仍然认得出来，而且句首仍然显示 `>>`
    const marked = window.locator('[data-testid="sentence"][data-speaker-change="true"]')
    expect(await marked.count()).toBeGreaterThan(0)
    const index = Number(await marked.first().getAttribute('data-index'))
    expect(await beforeContent(window, index)).toBe('">> "')
  })
})
