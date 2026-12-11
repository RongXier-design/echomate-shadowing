import type { ElectronApplication, Locator, Page } from '@playwright/test'
import { existsSync } from 'node:fs'
import {
  PUNCTUATED_CAPTIONS_FIXTURE,
  expect,
  readDb,
  selectFirstWord,
  selectText,
  shoot,
  test,
  writeDb,
  fillUrl,
} from './fixtures'

/**
 * M7 生词本 + 复习的端到端。
 *
 * 全部离线：字幕、播放器、LLM、词典都是替身。这一层要验的是
 * 「收藏 → 在生词本里找得到 → 看得回卡片 → 跳得回原句 → 复习排程真的在动」
 * 这条链路，不是模型答得好不好。
 */

const URL = 'https://www.youtube.com/watch?v=UF8uR6Z6KLc'

/** 划一个词、查、收藏。返回收藏下来的词条文本 */
/**
 * 点「查词」之后再点「AI 解词」，等讲解跑完。
 *
 * ⚠️ **v2.1-M2-3 起这是两步**：划词只查本地词典（离线、零成本），
 * AI 解词按需触发（§5.3c）。
 *
 * ⚠️⚠️ **v2.1-M3-5 起，跑完的那篇讲解会跟着收藏存进卡片**（`card.explain`）。
 * 词典内容仍然**不入库**（A 方案：显示时重查），所以生词本里的一张卡
 * = 重查来的词典内容 + 存下来的讲解快照。
 * （M3-4 期间讲解一个字都不存，那一版的断言正好相反。）
 */
async function aiExplain(page: Page) {
  await expect(page.getByTestId('lookup-card')).toHaveAttribute('data-status', 'ready')
  await page.getByTestId('lookup-ai').click()
  await expect(page.getByTestId('explain')).toHaveAttribute('data-status', 'done', {
    timeout: 15_000,
  })
}

async function saveWord(page: Page, index = 0): Promise<string> {
  await fillUrl(page, URL)
  await page.getByTestId('load-button').click()
  await expect(page.locator('[data-testid="transcript"][data-status="ready"]')).toBeVisible()

  const term = await selectFirstWord(page, index)
  await aiExplain(page)
  await expect(page.getByTestId('lookup-card')).toHaveAttribute('data-status', 'ready')
  await page.getByTestId('lookup-save').click()
  await expect(page.getByTestId('lookup-save')).toHaveAttribute('data-saved', 'true')
  await page.getByTestId('lookup-close').click()
  return term
}

async function openVocab(page: Page) {
  await page.getByTestId('tab-vocab').click()
  await expect(page.locator('[data-testid="vocab-page"][data-status="ready"]')).toBeVisible()
}

async function openReview(page: Page) {
  await page.getByTestId('tab-review').click()
  await expect(page.locator('[data-testid="review-page"][data-status="ready"]')).toBeVisible()
}

test.describe('生词本', () => {
  test('收藏过的词条列在生词本里，展开能看回整张卡片', { tag: '@smoke' }, async ({ window, userDataDir }) => {
    const term = await saveWord(window)
    await openVocab(window)

    const item = window.getByTestId('vocab-item').filter({ has: window.getByText(term) })
    await expect(item).toHaveCount(1)

    // 展开前不该有卡片正文——列表长了之后全都展开就没法看了
    await expect(window.getByTestId('vocab-detail')).toHaveCount(0)

    await item.getByTestId('vocab-open').click()
    const detail = window.getByTestId('vocab-detail')
    await expect(detail).toBeVisible()
    /*
      展开看到的两样东西，来路不同，都要在：
        · **词典内容** —— 卡里不存，显示时重查（A 方案，见 DictLookupResult 的注释）；
        · **讲解快照** —— 收藏时拷进卡片的那一篇（v2.1-M3-5），不可重现，所以存。
      ⚠️ 「AI 生成」那一条**只在真的有讲解时**显示：没有讲解还印一句
      "以下讲解由 AI 生成"是说谎（M3-4 那一版这里断言的是 count 0）。
    */
    await expect(detail.getByTestId('dict-translation').first()).toBeVisible()
    await expect(detail.getByTestId('ai-generated')).toHaveCount(1)

    /*
      ⚠️⚠️ **存下来的讲解要和当时屏幕上那篇一字不差**，不是"有东西就算"。

      断言方式和查词卡片那一侧同一个路子（lookup.spec 的 expectShownTextIsStored）：
      界面文本 === 库里存的那段去掉 `**` 粗体标记。
      松成 `toContainText('讲解')` 的话，"只存了前半截""存成了别的词那篇"
      这两种缺陷都抓不到——而它们都不报错。
    */
    const stored = readDb(userDataDir, (db) =>
      db.prepare('SELECT card_json FROM vocab_items').get(),
    ) as { card_json: string }
    const snapshot = JSON.parse(stored.card_json).explain as {
      text: string
      model: string
      promptVersion: number
    }
    expect(snapshot.text.length).toBeGreaterThan(0)
    expect(await detail.getByTestId('saved-explain-text').textContent()).toBe(
      snapshot.text.replace(/\*\*/g, ''),
    )
    // 哪个模型生成的必须和「AI 生成」标在一起（产品硬要求）
    await expect(detail.getByTestId('ai-generated')).toContainText(snapshot.model)

    // 再点一次收起来
    await item.getByTestId('vocab-open').click()
    await expect(window.getByTestId('vocab-detail')).toHaveCount(0)

    await shoot(window, 'vocab-list')
  })

  test('搜索能按词条本身筛，也能按原句筛', async ({ window, userDataDir }) => {
    const term = await saveWord(window)
    await openVocab(window)
    await expect(window.getByTestId('vocab-item')).toHaveCount(1)

    // 词条本身
    await window.getByTestId('vocab-search').fill(term.slice(0, 3))
    await expect(window.getByTestId('vocab-item')).toHaveCount(1)

    // 中文释义 / 讲解全文那两条在下面「按中文释义和讲解全文都搜得到」里单独验
    const saved = readDb(userDataDir, (db) =>
      db.prepare('SELECT card_json FROM vocab_items').get(),
    ) as { card_json: string }
    const context: string = JSON.parse(saved.card_json).context
    // 取原句里一个不等于词条本身的词，不然验的还是"按词条筛"
    const other = context
      .split(/\s+/)
      .map((w) => w.replace(/[^A-Za-z']/g, ''))
      .find((w) => w.length > 3 && w.toLowerCase() !== term.toLowerCase())
    expect(other, '原句里挑不出第二个词，这条用例的前提就不成立').toBeTruthy()

    await window.getByTestId('vocab-search').fill(other!)
    await expect(window.getByTestId('vocab-item')).toHaveCount(1)

    // 搜不到时明说，而不是给一个空白页
    await window.getByTestId('vocab-search').fill('zzzznotfound')
    await expect(window.getByTestId('vocab-item')).toHaveCount(0)
    await expect(window.getByTestId('vocab-no-match')).toBeVisible()
  })

  /**
   * ⚠️⚠️ **按中文搜到新收藏的词**（v2.1-M3-5，Xixi 2026-11-06 拍板的那条）。
   *
   * ## 为什么它单独一条
   *
   * M3-4 期间这是一个**真实的缺口**：可搜文本是现拼的
   * `term + 原句 + card.senses/expressions`，而 v2.1 的卡片里 `senses` 是空的
   * （词典内容按 A 方案不入库）。于是新收藏的词**按中文一个都搜不到**，
   * 而输入框的 placeholder 写着"搜词条、中文释义或原句"——不报错，只是搜了没有。
   *
   * M3-5 的办法是收藏时在主进程拼一份 `search_text` 存下来
   * （词条 + 原句 + **词典中文释义** + 讲解全文，见 shared/vocab-search.ts）。
   *
   * ⚠️ 中文释义取自**真实 dict.db**（替身只影响 AI 卡那条路），所以这条用例
   * 先问一次词典拿到真释义、再拿它去搜——写死一个中文词的话，换词典版本就红，
   * 而且红得莫名其妙。
   *
   * ⚠️ 这条用例把 fixture 改名成 `page`：`window` 这个名字会**盖住 DOM 全局**，
   * 而下面 `page.evaluate` 里要用真的 `window.api`（lookup.spec 踩过同一处）。
   */
  test('按中文释义和讲解全文都搜得到（search_text）', async ({ window: page, userDataDir }) => {
    const term = await saveWord(page)

    /*
      这个词的**真实**中文释义。直接问主进程那本词典，和收藏时拼 search_text
      用的是同一本（同一个 DictService 实例）。
    */
    const translation = await page.evaluate(async (t) => {
      const res = await window.api.dictLookup(t)
      return res.ok ? (res.result.entries[0]?.translation ?? '') : ''
    }, term)
    const zh = translation.match(/[\u4e00-\u9fa5]{2,}/)?.[0]
    expect(zh, `词典里 ${term} 没有中文释义，这条用例的前提不成立`).toBeTruthy()

    await openVocab(page)
    await expect(page.getByTestId('vocab-item')).toHaveCount(1)

    // ① 按词典中文释义
    await page.getByTestId('vocab-search').fill(zh!)
    await expect(page.getByTestId('vocab-item')).toHaveCount(1)

    /*
      ② 按**讲解全文**里的说法。'容易混的词' 是离线替身讲解里的小标题
      （见 llm/fake.ts 的 fakeExplainText），词条和原句里都不会出现它——
      所以搜到了只能是因为讲解进了可搜文本。
    */
    await page.getByTestId('vocab-search').fill('容易混的词')
    await expect(page.getByTestId('vocab-item')).toHaveCount(1)

    // 阳性对照：库里那一列真的有这些内容，不是搜索框把什么都放过去了
    const row = readDb(userDataDir, (db) =>
      db.prepare('SELECT search_text FROM vocab_items').get(),
    ) as { search_text: string | null }
    expect(row.search_text).toContain(zh!)
    expect(row.search_text).toContain('容易混的词')

    await page.getByTestId('vocab-search').fill('zzzznotfound')
    await expect(page.getByTestId('vocab-no-match')).toBeVisible()
  })

  test('删除会真的从库里删掉，不只是列表上消失', async ({ window, userDataDir }) => {
    await saveWord(window)
    await openVocab(window)
    await expect(window.getByTestId('vocab-item')).toHaveCount(1)

    /*
      删除要点两下（v2.2）：第一下只是把按钮换成「确认删除 / 取消」。
      它不可恢复、复习进度跟着一起没，而且就挨着「回到原句」。
    */
    await window.getByTestId('vocab-remove').first().click()
    await expect(window.getByTestId('vocab-item'), '只点一下就删掉了').toHaveCount(1)
    expect(
      readDb(userDataDir, (db) => db.prepare('SELECT * FROM vocab_items').all()),
      '还没确认，库里就少了',
    ).toHaveLength(1)

    await window.getByTestId('vocab-remove-confirm').click()
    await expect(window.getByTestId('vocab-item')).toHaveCount(0)
    await expect(window.getByTestId('vocab-empty')).toBeVisible()

    // "界面上没了"和"库里删了"是两回事，必须分别断言
    const rows = readDb(userDataDir, (db) => db.prepare('SELECT * FROM vocab_items').all())
    expect(rows).toHaveLength(0)
    // 复习状态跟着一起走（外键级联）
    const states = readDb(userDataDir, (db) => db.prepare('SELECT * FROM review_state').all())
    expect(states).toHaveLength(0)
  })

  test('删除点了「取消」就什么都不发生，按钮回到原样', async ({ window, userDataDir }) => {
    await saveWord(window)
    await openVocab(window)

    await window.getByTestId('vocab-remove').click()
    // 默认焦点在「取消」上：手快连按两下回车不该把词删掉
    await expect(window.getByTestId('vocab-remove-cancel')).toBeFocused()
    await window.keyboard.press('Enter')

    await expect(window.getByTestId('vocab-remove-confirm')).toHaveCount(0)
    await expect(window.getByTestId('vocab-remove')).toHaveText('删除')
    await expect(window.getByTestId('vocab-item')).toHaveCount(1)
    expect(
      readDb(userDataDir, (db) => db.prepare('SELECT * FROM vocab_items').all()),
    ).toHaveLength(1)
  })

  /**
   * 列表一行的长相（v2.2，设计稿 Vocab）。
   *
   * 这次改版的起因是"标签和按钮长得一样，只能靠试点来分"。所以这里验的不是像素，
   * 是**角色**：哪些是字、哪些是按钮、主要按钮是不是只有一个。
   */
  test('一行里有什么：词条、类型、中文摘要、到期状态，两个按钮', async ({ window: page }) => {
    const term = await saveWord(page)
    // 摘要那一行应该等于词典释义的第一行（和收藏时看到的是同一本词典）
    const firstLine = await page.evaluate(async (t) => {
      const res = await window.api.dictLookup(t)
      const tr = res.ok ? (res.result.entries[0]?.translation ?? '') : ''
      return tr.split(/\\n|\n/)[0].trim()
    }, term)
    expect(firstLine, `词典里 ${term} 没有释义，这条用例的前提不成立`).not.toBe('')

    await openVocab(page)
    const item = page.getByTestId('vocab-item')

    // 标题行：一行字，不是两个胶囊
    await expect(page.getByTestId('vocab-summary')).toHaveText('共 1 条 · 今天要复习 1 条')
    expect(
      await page.getByTestId('vocab-summary').evaluate((el) => {
        const s = getComputedStyle(el)
        return [s.borderTopWidth, s.backgroundColor]
      }),
    ).toEqual(['0px', 'rgba(0, 0, 0, 0)'])

    await expect(item.getByTestId('vocab-open')).toHaveText(term)
    await expect(item.getByTestId('vocab-open')).toHaveCSS('font-size', '22px')
    await expect(item.getByTestId('vocab-kind')).toHaveText('单词')
    await expect(item.getByTestId('vocab-gloss')).toHaveText(firstLine)

    // 刚收藏的词今天就到期：状态（圆点 + 加粗），不是灰字
    const due = item.getByTestId('vocab-next-due')
    await expect(due).toHaveText('今天到期')
    await expect(due).toHaveAttribute('data-due', 'true')
    await expect(due.locator('.status-dot')).toBeVisible()
    expect(Number(await due.evaluate((el) => getComputedStyle(el).fontWeight))).toBeGreaterThanOrEqual(600)

    // 能点的都是真按钮；静态信息不是
    for (const id of ['vocab-open', 'vocab-jump', 'vocab-remove']) {
      expect(await item.getByTestId(id).evaluate((el) => el.tagName)).toBe('BUTTON')
    }
    for (const id of ['vocab-kind', 'vocab-gloss', 'vocab-next-due']) {
      expect(await item.getByTestId(id).evaluate((el) => el.tagName)).toBe('SPAN')
    }
    await expect(item.getByTestId('vocab-jump')).toHaveText('回到原句')
    await expect(item.getByTestId('vocab-remove')).toHaveText('删除')

    // 行与行之间是细线，没有卡片盒子
    expect(
      await item.evaluate((el) => {
        const s = getComputedStyle(el)
        return [s.borderTopWidth, s.borderLeftWidth, s.borderRightWidth, s.borderBottomWidth]
      }),
    ).toEqual(['1px', '0px', '0px', '0px'])

    // 墨色实底的主要按钮这一屏只有一个：「开始复习」
    const solid = await page.getByTestId('vocab-page').evaluate((root) => {
      const ink = getComputedStyle(document.documentElement).getPropertyValue('--primary').trim()
      const probe = document.createElement('i')
      probe.style.color = ink
      root.appendChild(probe)
      const inkRgb = getComputedStyle(probe).color
      probe.remove()
      return [...root.querySelectorAll('button')]
        .filter((b) => getComputedStyle(b).backgroundColor === inkRgb)
        .map((b) => b.textContent)
    })
    expect(solid).toEqual(['开始复习'])

    await shoot(page, 'vocab-row')
  })

  test('还没到期的词写「N 天后复习」，是灰字不是状态', async ({ window, userDataDir }) => {
    await saveWord(window)
    // 把到期时间推到 3 天后的正午（避开"差几分钟跨天"的边界）
    const dueAt = new Date()
    dueAt.setDate(dueAt.getDate() + 3)
    dueAt.setHours(12, 0, 0, 0)
    expect(
      writeDb(userDataDir, (db) =>
        db.prepare('UPDATE review_state SET due_at = ?').run(dueAt.getTime()).changes,
      ),
    ).toBe(1)

    await openVocab(window)
    const due = window.getByTestId('vocab-next-due')
    await expect(due).toHaveText('3 天后复习')
    await expect(due).toHaveAttribute('data-due', 'false')
    await expect(due.locator('.status-dot')).toHaveCount(0)
    await expect(due).toHaveCSS('font-weight', '400')

    /*
      今天没有要复习的词：「开始复习」降成禁用的次要按钮，原因写在按钮上。
      点进去只会看到"做完了"，留一个能点的主要按钮是骗人往里走。
    */
    await expect(window.getByTestId('vocab-summary')).toHaveText('共 1 条 · 今天要复习 0 条')
    const start = window.getByTestId('vocab-start-review')
    await expect(start).toBeDisabled()
    await expect(start).toHaveText('今天没有要复习的')
    await expect(start).toHaveCSS('background-color', 'rgb(255, 255, 255)')
  })

  /**
   * ⚠️ 这一条依赖 App.tsx 把 `onReview` 接到切标签页上
   * （`<VocabPage … onReview={() => setTab('review')} />`）。
   */
  test('点「开始复习」切到复习页，第一张卡已经摆好', { tag: '@smoke' }, async ({ window }) => {
    const term = await saveWord(window)
    await openVocab(window)

    await window.getByTestId('vocab-start-review').click()

    await expect(window.getByTestId('tab-review')).toHaveAttribute('data-active', 'true')
    await expect(window.getByTestId('vocab-page')).toHaveCount(0)
    await expect(window.getByTestId('review-card')).toHaveAttribute('data-term', term)
  })

  test('生词本是空的时候给出下一步该做什么，而不是一片空白', async ({ window }) => {
    await openVocab(window)
    await expect(window.getByTestId('vocab-empty')).toContainText('划选')
    await expect(window.getByTestId('vocab-summary')).toHaveText('共 0 条 · 今天要复习 0 条')
    await expect(window.getByTestId('vocab-start-review')).toBeDisabled()
  })

  /**
   * 长词条在列表里的截断（BACKLOG #36 的配套）。
   *
   * 收藏整句时词条会很长，列表里必须**单行截断**，不能折行把整行撑爆。
   * 这件事**之前一条用例都没有**——侧栏那边（`library.spec` 的
   * 「侧栏里省略显示」）验得很细，生词本这边是空的。
   * #36 把这三条截断样式抽成了公用的 `.truncate`，而"抽走了没接回来"
   * 恰恰是不会报错、只会悄悄变丑的那种改动，所以补上。
   */
  test.describe('长词条', () => {
    test.use({ fixtureCaptions: PUNCTUATED_CAPTIONS_FIXTURE })

    const LONG = "Your time is limited, so do not waste it living someone else's life."

    /**
     * ⚠️ **这条用例从 M3-4 起不走界面那条收藏路**，原因要写清楚：
     *
     * 整句收藏需要卡里有讲解（§「句子没有 AI 讲解时不给收藏」），
     * 而 M3-4 里讲解**还没拷进生词本**（那是 M3-5）——于是整句在界面上
     * 一律收不了，这条路暂时走不通。
     *
     * 它验的本来就是**列表那一行的截断样式**，不是收藏链路（收藏链路有自己的
     * 用例）。所以这里直接用 `vocab:save` 这条真 IPC 塞一张长词条的卡进去：
     * 行是真的、渲染是真的，只是不经过卡片界面。
     * M3-5 之后可以改回划选整句。
     */
    test('长词条在列表里单行省略，不折行也不撑爆', async ({ window: page }) => {
      await fillUrl(page, URL)
      await page.getByTestId('load-button').click()
      await expect(page.locator('[data-testid="transcript"][data-status="ready"]')).toBeVisible()

      const res = await page.evaluate(
        (term) =>
          window.api.saveVocab({
            term,
            kind: 'sentence',
            context: term,
            videoId: 'UF8uR6Z6KLc',
            pronunciation: { ipa: null, audioUrl: null, source: null },
            senses: [],
            expressions: [],
            sentence: null,
            ai: null,
            explain: null,
            createdAt: Date.now(),
          }),
        LONG,
      )
      expect(res.ok, '塞不进去的话下面量的就是空列表').toBe(true)

      await openVocab(page)
      const term = page.getByTestId('vocab-open').first()
      await expect(term).toBeVisible()

      /*
        ⚠️ **先把那一行压窄，让它真的放不下。**

        第一版直接量，`overflowing` 是 false 就红了——生词本页宽 920，
        这句 68 个字符在 22px 下也就六百多像素，根本溢不出来。那样下面几条
        就全是"条件不成立时的空话"（§7C ⑥ 抓到过同一类）。

        真实情况里这条路是**走得到**的：真实字幕的整句远比替身里这句长，
        窗口还能拖到 1100。但替身字幕里没有那么长的句子，所以这里**把容器
        压窄**来构造那个条件——量的仍然是真实的 CSS（截断三条属性是不是
        接上了、结果是不是单行省略），只是把"放不下"这个前提做实。
      */
      await term.evaluate((el) => {
        ;(el.parentElement as HTMLElement).style.width = '240px'
      })

      const measured = await term.evaluate((el) => {
        const s = getComputedStyle(el)
        return {
          overflowing: el.scrollWidth > el.clientWidth,
          lines: el.getClientRects().length,
          textOverflow: s.textOverflow,
          whiteSpace: s.whiteSpace,
          overflowX: s.overflowX,
          textAlign: s.textAlign,
          fontSize: s.fontSize,
        }
      })

      // 真的放不下——没有这一条，下面几条都是空话（§7C ⑥）
      expect(measured.overflowing).toBe(true)
      expect(measured.lines, '折行了，说明 nowrap 没生效').toBe(1)
      expect(measured.textOverflow).toBe('ellipsis')
      expect(measured.whiteSpace).toBe('nowrap')
      expect(measured.overflowX).toBe('hidden')
      // 按钮默认居中，抹不掉的话这一列的字会莫名其妙居中
      expect(measured.textAlign).toBe('left')
      // 公用类里的 `font: inherit` 不能把这里的字号也一起吃掉
      expect(measured.fontSize).toBe('22px')

      // 完整文本仍然在 DOM 里，读屏拿得到（截断只发生在显示层）
      await expect(term).toHaveAccessibleName(LONG)
      // 整页没有被撑出横向滚动
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= document.documentElement.clientWidth,
        ),
      ).toBe(true)
    })
  })

  test.describe('跳回原句', () => {
    test.use({ fixtureCaptions: PUNCTUATED_CAPTIONS_FIXTURE })

    test('点「回到原句」跳回播放页，并定位到那一句', async ({ window }) => {
      await fillUrl(window, URL)
      await window.getByTestId('load-button').click()
      await expect(window.locator('[data-testid="transcript"][data-status="ready"]')).toBeVisible()

      // 收藏第 2 句里的一个词，这样"跳回去"才有明确的目标
      const term = await selectText(window, 'graduated')
      await aiExplain(window)
      await expect(window.getByTestId('lookup-card')).toHaveAttribute('data-status', 'ready')
      await window.getByTestId('lookup-save').click()
      await expect(window.getByTestId('lookup-save')).toHaveAttribute('data-saved', 'true')
      await window.getByTestId('lookup-close').click()
      expect(term).toBe('graduated')

      await openVocab(window)
      await window.getByTestId('vocab-jump').first().click()

      // 回到播放页
      await expect(window.getByTestId('tab-play')).toHaveAttribute('data-active', 'true')
      await expect(window.locator('[data-testid="transcript"][data-status="ready"]')).toBeVisible()

      // 高亮停在含这个词的那一句上——不是默默跳回第一句
      const active = window.locator('[data-testid="sentence"][data-active="true"]')
      await expect(active).toHaveCount(1)
      await expect(active).toContainText('graduated')
    })
  })
})

test.describe('复习', () => {
  test('刚收藏的词条立刻出现在今日队列里', async ({ window }) => {
    const term = await saveWord(window)
    await openReview(window)

    await expect(window.getByTestId('review-card')).toHaveAttribute('data-term', term)
    await expect(window.getByTestId('review-remaining')).toHaveText('还剩 1 条')
    // 分页上也要看得到，不然复习页等于不存在
    await expect(window.getByTestId('tab-due-count')).toHaveText('1')
  })

  /**
   * 复习的核心约束：**没翻开答案就不能评分**。
   * 能直接评分的话，「认识」就变成了"我猜我认识"，
   * 整个排程会建立在一堆没被验证过的自我感觉上。
   */
  test('必须先看答案才能评分', async ({ window }) => {
    await saveWord(window)
    await openReview(window)

    await expect(window.getByTestId('review-grades')).toHaveCount(0)
    await expect(window.getByTestId('review-answer')).toHaveCount(0)

    await window.getByTestId('review-reveal').click()

    await expect(window.getByTestId('review-answer')).toBeVisible()
    await expect(window.getByTestId('review-grades')).toBeVisible()
    await shoot(window, 'review-card')
  })

  test('评「认识」→ 这条从队列消失，下次到期推到明天（真的落库了）', async ({
    window,
    userDataDir,
  }) => {
    await saveWord(window)
    await openReview(window)

    const before = readDb(userDataDir, (db) =>
      db.prepare('SELECT repetitions, due_at FROM review_state').get(),
    ) as { repetitions: number; due_at: number }
    expect(before.repetitions).toBe(0)

    await window.getByTestId('review-reveal').click()
    await window.getByTestId('review-grade-known').click()

    await expect(window.getByTestId('review-done')).toBeVisible()
    await expect(window.getByTestId('review-remaining')).toHaveText('还剩 0 条')

    const after = readDb(userDataDir, (db) =>
      db.prepare('SELECT repetitions, interval_days, due_at FROM review_state').get(),
    ) as { repetitions: number; interval_days: number; due_at: number }

    expect(after.repetitions).toBe(1)
    expect(after.interval_days).toBe(1)
    // SM-2 第一轮答对就是 1 天后
    expect(after.due_at).toBeGreaterThan(before.due_at + 20 * 60 * 60 * 1000)
  })

  test('评「忘了」→ 记一次失误，明天重来', async ({ window, userDataDir }) => {
    await saveWord(window)
    await openReview(window)

    await window.getByTestId('review-reveal').click()
    await window.getByTestId('review-grade-forgot').click()
    await expect(window.getByTestId('review-done')).toBeVisible()

    const state = readDb(userDataDir, (db) =>
      db.prepare('SELECT repetitions, lapses FROM review_state').get(),
    ) as { repetitions: number; lapses: number }

    expect(state.lapses).toBe(1)
    expect(state.repetitions).toBe(0)
  })

  test('队列多于一条时逐条推进，答案每次都盖回去', async ({ window }) => {
    await saveWord(window, 0)
    await saveWord(window, 3)
    await openReview(window)
    await expect(window.getByTestId('review-remaining')).toHaveText('还剩 2 条')

    const first = await window.getByTestId('review-card').getAttribute('data-term')
    await window.getByTestId('review-reveal').click()
    await window.getByTestId('review-grade-known').click()

    await expect(window.getByTestId('review-remaining')).toHaveText('还剩 1 条')
    // 换了一条，而且答案是盖着的——不盖回去的话下一条一上来就揭晓了
    await expect(window.getByTestId('review-card')).not.toHaveAttribute('data-term', first ?? '')
    await expect(window.getByTestId('review-grades')).toHaveCount(0)
    await expect(window.getByTestId('review-reveal')).toBeVisible()
  })

  test('生词本空时复习页说清楚下一步，而不是显示"做完了"', async ({ window }) => {
    await openReview(window)
    await expect(window.getByTestId('review-done')).toContainText('生词本是空的')
  })
})

/**
 * 在**主进程**里给 `lookup:ai:start` 装一个计数器（v2.1-M5-2，§8.1「复习全程 AI 调用 0 次」）。
 *
 * 为什么数主进程、不数渲染进程：渲染侧"有没有点按钮 / 有没有调 preload"都只是间接证据，
 * 真正花钱的是主进程收到的那一次 invoke。数在这里，任何一条路（effect 里自动调、
 * 别的组件顺手调、preload 换了名字）只要真的发起了解词，都逃不掉。
 *
 * 做法：把已经注册好的处理函数**原样包一层**——先 +1，再交给原函数，返回值一个字不改。
 * 所以装上计数器之后，解词照常工作（这正是阳性对照能成立的前提）。
 *
 * ⚠️ `_invokeHandlers` 是 Electron 的**内部字段**，没有公开 API 能拿到已注册的处理函数
 * （`ipcMain.handle` 重复注册会抛、`removeHandler` 之后就拿不回原函数了）。
 * 只在测试里用；哪天 Electron 改了内部结构，这里**当场抛错**，不会退化成"永远数到 0"。
 *
 * ⚠️ 只装一次、只在本条用例的那个 app 实例里：fixture 每条用例都起一个新的 Electron。
 */
async function countAiStarts(app: ElectronApplication): Promise<() => Promise<number>> {
  await app.evaluate(({ ipcMain }) => {
    type Handler = (...args: unknown[]) => unknown
    const handlers = (ipcMain as unknown as { _invokeHandlers?: Map<string, Handler> })
      ._invokeHandlers
    if (!(handlers instanceof Map) || !handlers.has('lookup:ai:start')) {
      throw new Error('找不到 lookup:ai:start 的处理函数：Electron 内部结构变了，计数器装不上')
    }
    const g = globalThis as unknown as { __m52AiStarts?: number }
    if (g.__m52AiStarts !== undefined) throw new Error('lookup:ai:start 计数器装了两次')
    g.__m52AiStarts = 0
    const original = handlers.get('lookup:ai:start') as Handler
    handlers.set('lookup:ai:start', (...args: unknown[]) => {
      g.__m52AiStarts = (g.__m52AiStarts ?? 0) + 1
      return original(...args)
    })
  })
  return () =>
    app.evaluate(() => (globalThis as unknown as { __m52AiStarts: number }).__m52AiStarts)
}

/**
 * 复习页上不许有**任何**能发起 AI 解词的入口（§8.1：复习要离线、要快，不现场调 AI）。
 *
 * 列的是查词卡片上所有会触发解词的 testid（「AI 解词」、讲解块里的「重新解词 /
 * 针对当前视频重新解词 / 重新生成 / 重试」），再加一条按文案兜底——
 * 哪天换了 testid，按钮上的字总还得写「AI」「解词」或「重新生成」。
 */
async function expectNoAiEntry(reviewPage: Locator) {
  for (const id of [
    'lookup-ai',
    'explain',
    'explain-regenerate',
    'explain-regenerate-here',
    'lookup-retry',
  ]) {
    await expect(reviewPage.getByTestId(id), `复习页上出现了 AI 入口：${id}`).toHaveCount(0)
  }
  await expect(reviewPage.getByRole('button', { name: /AI|解词|重新生成/ })).toHaveCount(0)
}

/**
 * 复习时显示什么（v2.1-M5-2，§8.1）。**只补用例钉住现状，不改 `CardBody` / `ReviewPage`。**
 *
 * - 有讲解的卡：显示**讲解全文**（全文相等，不是包含）+ 词典块（2026-11-28 Xixi 定：两块一起，和查词卡片一致）；
 * - 没讲解的卡：显示词典块，**一个「AI 生成」都没有**（没讲解还印"由 AI 生成"是说谎）；
 * - 复习全程主进程收到的 `lookup:ai:start` = 0 次，页面上也没有 AI 入口。
 */
test.describe('复习 · 显示什么（M5-2）', () => {
  /*
    写进生词本快照的讲解（标记串）。

    ⚠️ 为什么要改库、不直接用替身生成的那篇：
    ① 确定性替身生成的文本，"从快照来"和"现场又生成了一篇"在屏幕上一模一样，
       证明不了复习页读的是快照（§6.9 (a) 的老办法：改库里那一行成标记串）；
    ② 期望值要**写死在用例里**，不能拿库里读出来的那份去比——那样两边错成一样也是绿的。

    刻意做成**多段 + 列表 + 结尾标记**：只显示第一段、截断成摘要、把换行吃掉，
    这三种"看着像显示了"的缺陷，"包含核心意思"那种断言一个都抓不住。
  */
  const EXPLAIN_RAW = [
    '**核心意思**：M5-2 写进生词本的讲解快照（标记串 #A1）。',
    '',
    '**在这句里**：第二段——复习页要把它原样显示出来，不是只给第一段。',
    '',
    '**常见搭配**',
    '· 第一条搭配（标记串 #B2）',
    '· 第二条搭配',
    '',
    '**提醒**：最后一段，到这里才完（标记串 #END）。',
  ].join('\n')

  /** 屏幕上应该看到的：`**` 变成粗体、标记本身不印出来，其余一个字符不差（含换行） */
  const EXPLAIN_SHOWN = [
    '核心意思：M5-2 写进生词本的讲解快照（标记串 #A1）。',
    '',
    '在这句里：第二段——复习页要把它原样显示出来，不是只给第一段。',
    '',
    '常见搭配',
    '· 第一条搭配（标记串 #B2）',
    '· 第二条搭配',
    '',
    '提醒：最后一段，到这里才完（标记串 #END）。',
  ].join('\n')

  test('有讲解的卡：讲解全文 + 词典块一起显示，复习全程不调 AI', async ({
    app,
    window,
    userDataDir,
  }) => {
    const aiStarts = await countAiStarts(app)

    const term = await saveWord(window)
    // ⚠️ 阳性对照：收藏前那次「AI 解词」**必须**被数到。数不到的话，后面那句"复习时 0 次"什么都没证明
    expect(await aiStarts(), '计数器没数到收藏前那次 AI 解词').toBe(1)

    // 把快照里的讲解换成标记串（理由见 EXPLAIN_RAW 的注释）
    const changed = writeDb(userDataDir, (db) => {
      const rows = db.prepare('SELECT id, card_json FROM vocab_items').all() as Array<{
        id: number
        card_json: string
      }>
      expect(rows).toHaveLength(1)
      const card = JSON.parse(rows[0].card_json)
      // 前提：讲解真的跟着收藏存进来了。没有的话这条用例验的是另一种卡
      expect(card.explain?.text, '收藏时讲解没有存进卡片').toBeTruthy()
      card.explain.text = EXPLAIN_RAW
      return db
        .prepare('UPDATE vocab_items SET card_json = ? WHERE id = ?')
        .run(JSON.stringify(card), rows[0].id).changes
    })
    expect(changed).toBe(1)

    await openReview(window)
    const page = window.getByTestId('review-page')
    await expect(window.getByTestId('review-card')).toHaveAttribute('data-term', term)
    await expectNoAiEntry(page)

    await window.getByTestId('review-reveal').click()
    const answer = window.getByTestId('review-answer')
    const text = answer.getByTestId('saved-explain-text')

    // ① 讲解全文：先等它出现，再按**字符串全等**比（toHaveText 会把空白归一化，换行丢了也是绿的）
    await expect(text).toContainText('#END')
    expect(await text.textContent()).toBe(EXPLAIN_SHOWN)
    // `**` 真的变成了粗体，而不是被删掉了事
    await expect(text.locator('strong')).toHaveText(['核心意思', '在这句里', '常见搭配', '提醒'])
    await expect(answer.getByTestId('ai-generated')).toHaveCount(1)

    // ② 词典块也在（和查词卡片一致，不是二选一），而且真有释义
    await expect(answer.getByTestId('dict-block')).toBeVisible()
    expect(await answer.getByTestId('dict-entry').count()).toBeGreaterThan(0)

    // ③ 翻开答案之后也没有 AI 入口
    await expectNoAiEntry(page)

    await window.getByTestId('review-grade-known').click()
    await expect(window.getByTestId('review-done')).toBeVisible()

    // ④ 复习全程（进复习页 → 看答案 → 评分 → 做完）主进程一次解词都没收到
    expect(await aiStarts(), '复习期间主进程收到了 lookup:ai:start').toBe(1)
  })

  test('没讲解的卡：只显示词典块，没有「AI 生成」字样，复习全程不调 AI', async ({
    app,
    window,
    userDataDir,
  }) => {
    const aiStarts = await countAiStarts(app)

    // 划词 → 查词典 → **不点 AI 解词**直接收藏
    await fillUrl(window, URL)
    await window.getByTestId('load-button').click()
    await expect(window.locator('[data-testid="transcript"][data-status="ready"]')).toBeVisible()
    const term = await selectFirstWord(window, 0)
    await expect(window.getByTestId('lookup-card')).toHaveAttribute('data-status', 'ready')
    await expect(window.getByTestId('dict-block')).toBeVisible()
    await window.getByTestId('lookup-save').click()
    await expect(window.getByTestId('lookup-save')).toHaveAttribute('data-saved', 'true')
    await window.getByTestId('lookup-close').click()

    // 前提：库里这张卡真的没有讲解、也没有旧格式的 AI 部分
    const card = readDb(userDataDir, (db) =>
      JSON.parse((db.prepare('SELECT card_json FROM vocab_items').get() as { card_json: string }).card_json),
    )
    expect(card.explain ?? null).toBeNull()
    expect(card.ai).toBeNull()
    expect(await aiStarts()).toBe(0)

    await openReview(window)
    const page = window.getByTestId('review-page')
    await expect(window.getByTestId('review-card')).toHaveAttribute('data-term', term)
    await expectNoAiEntry(page)

    await window.getByTestId('review-reveal').click()
    const answer = window.getByTestId('review-answer')

    // ① 词典块在，而且真有释义（不是一个空壳）
    await expect(answer.getByTestId('dict-block')).toBeVisible()
    expect(await answer.getByTestId('dict-entry').count()).toBeGreaterThan(0)

    // ② 一个「AI 生成」都没有：标记块不在、讲解块不在、整页文字里也没有这几个字
    await expect(answer.getByTestId('ai-generated')).toHaveCount(0)
    await expect(answer.getByTestId('saved-explain-text')).toHaveCount(0)
    expect(await page.textContent()).not.toContain('AI 生成')

    // ③ 没有 AI 入口（没讲解的卡最容易让人想"顺手补一个按钮"）
    await expectNoAiEntry(page)

    await window.getByTestId('review-grade-known').click()
    await expect(window.getByTestId('review-done')).toBeVisible()
    expect(await aiStarts(), '复习期间主进程收到了 lookup:ai:start').toBe(0)

    /*
      ⚠️ 阳性对照放在最后：同一个 app 实例里真点一次「AI 解词」，计数器必须变成 1。
      这条用例从头到尾没有 AI 调用，不做这一步的话，"0 次"也可能只是计数器根本没接上。
    */
    await window.getByTestId('tab-play').click()
    await selectFirstWord(window, 3)
    await aiExplain(window)
    expect(await aiStarts(), '计数器没数到这次 AI 解词').toBe(1)
  })
})

test.describe('复习设置', () => {
  test('节奏和每日上限能在设置里调，并且存得住', async ({ window, userDataDir }) => {
    await window.getByTestId('settings-open').click()
    await expect(window.getByTestId('review-settings')).toBeVisible()

    // 默认是按记忆曲线
    await expect(window.getByTestId('pace-auto')).toHaveAttribute('data-selected', 'true')

    await window.getByTestId('pace-relaxed').click()
    await expect(window.getByTestId('pace-relaxed')).toHaveAttribute('data-selected', 'true')
    await window.getByTestId('daily-limit-input').fill('5')
    await expect(window.locator('[data-testid="review-settings"][data-pace="relaxed"]')).toBeVisible()

    const rows = readDb(userDataDir, (db) =>
      db.prepare("SELECT key, value FROM settings WHERE key LIKE 'review.%'").all(),
    ) as Array<{ key: string; value: string }>
    const map = Object.fromEntries(rows.map((r) => [r.key, r.value]))

    expect(map['review.pace']).toBe('relaxed')
    expect(map['review.dailyLimit']).toBe('5')
  })

  test('每日上限真的截断今日队列', async ({ window }) => {
    await saveWord(window, 0)
    await saveWord(window, 3)

    await window.getByTestId('settings-open').click()
    await window.getByTestId('daily-limit-input').fill('1')
    await window.getByTestId('settings-close').click()

    await openReview(window)
    await expect(window.getByTestId('review-remaining')).toHaveText('还剩 1 条')
  })
})

test('切到生词本再切回来，播放页的状态还在（播放器没被重建）', async ({ window }) => {
  await fillUrl(window, URL)
  await window.getByTestId('load-button').click()
  await expect(window.locator('[data-testid="player-status"][data-status="ready"]')).toBeVisible()
  const units = await window.getByTestId('sentence').count()

  await window.getByTestId('tab-vocab').click()
  await expect(window.getByTestId('vocab-page')).toBeVisible()
  await window.getByTestId('tab-play').click()

  // 视频还在、字幕还在——不然"去生词本看一眼"等于从头开始
  await expect(window.locator('[data-testid="player-status"][data-status="ready"]')).toBeVisible()
  expect(await window.getByTestId('sentence').count()).toBe(units)
  expect(existsSync(await shoot(window, 'tabs-back-to-play'))).toBe(true)
})

/**
 * **从没有 `search_text` 列的旧库起跑**（v2.1-M3-5 §6.8，Xixi 2026-11-06 要求覆盖）。
 *
 * 记忆点：**测试要覆盖库里已有的旧数据**——每条用例都从空库开始的话，
 * "带着历史数据升级"这条真实路径一次都没被走过。而这一步要做两件事：
 *   ① `ensureColumn` 把列补出来（少了 → 应用一碰生词本就 `no such column` 崩）；
 *   ② `backfillSearchText` 把老行填上（少了 → **以前收藏的词按中文一个都搜不到**，
 *      界面上只显示"没有匹配"，看不出是数据没补）。
 *
 * 单测里两步都逐条验过（db.test.ts / vocab.test.ts），但那盖不住**启动时到底跑没跑**
 * ——真实启动顺序只有 e2e 看得见（§2.4）。
 *
 * `college` 这个词选得刻意：真实 dict.db 里有它的中文释义（"大学"），
 * 而老卡片里**一个中文都没有**（senses 是空的），所以"搜得到中文"只可能来自回填。
 */
test.describe('老库升级：search_text 回填', () => {
  test.use({
    seedLegacyVocab: {
      term: 'college',
      context: 'I never graduated from college.',
      explainText: '**核心意思**：泛指高等院校（老库里存下来的那一篇）。',
    },
  })

  test('启动时补列 + 回填：老词按中文搜得到，复习进度一个字没动', async ({
    window,
    userDataDir,
  }) => {
    await openVocab(window)
    // 老行还在（升级没把它弄丢）
    await expect(window.getByTestId('vocab-item')).toHaveCount(1)
    await expect(window.getByTestId('vocab-item').first()).toContainText('college')

    /*
      ⚠️ 阳性对照：这一列真的被填上了。
      只看界面搜得到是不够的——`matchesQuery` 对 null 会**退回老逻辑**
      （拼 term + 原句），而 'college' 本身在词条里，于是"回填根本没跑"
      这个缺陷在"按词条搜"那条断言上照样是绿的。
    */
    const row = readDb(userDataDir, (db) =>
      db.prepare('SELECT search_text FROM vocab_items').get(),
    ) as { search_text: string | null }
    expect(row.search_text, '启动时没有回填 search_text').not.toBeNull()
    expect(row.search_text).toContain('大学')
    // 老卡片里存着的那篇讲解也要拼进去
    expect(row.search_text).toContain('高等院校')

    // ① 按词典中文释义搜得到（这是 M3-4 期间搜不到的那一种）
    await window.getByTestId('vocab-search').fill('大学')
    await expect(window.getByTestId('vocab-item')).toHaveCount(1)

    // ② 按老讲解里的说法也搜得到
    await window.getByTestId('vocab-search').fill('高等院校')
    await expect(window.getByTestId('vocab-item')).toHaveCount(1)

    await window.getByTestId('vocab-search').fill('zzzznotfound')
    await expect(window.getByTestId('vocab-no-match')).toBeVisible()

    /*
      ⚠️⚠️ 补列 + 回填**一个字都不许碰复习进度**。
      动了的表现是：用户升级一次，攒了几个月的间隔回到第一天，不报错。
    */
    const state = readDb(userDataDir, (db) =>
      db.prepare('SELECT interval_days, repetitions, due_at FROM review_state').get(),
    ) as { interval_days: number; repetitions: number; due_at: number }
    expect(state).toEqual({
      interval_days: 15,
      repetitions: 3,
      due_at: 1_900_000_000_000,
    })
  })

  /** 老卡片里存着的讲解，展开要看得见（字段名没对上的话这里会空） */
  test('老卡片里的讲解快照照样显示得出来', async ({ window }) => {
    await openVocab(window)
    await window.getByTestId('vocab-open').first().click()

    const detail = window.getByTestId('vocab-detail')
    await expect(detail.getByTestId('saved-explain-text')).toContainText('泛指高等院校')
    // 粗体标记不许原样印出来
    expect(await detail.getByTestId('saved-explain-text').textContent()).not.toContain('**')
    await expect(detail.getByTestId('ai-generated')).toContainText('old-model')
  })
})
