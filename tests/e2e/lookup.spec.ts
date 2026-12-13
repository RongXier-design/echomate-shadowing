import { _electron } from '@playwright/test'
import { resolve } from 'node:path'
import { PROMPT_VERSION } from '@shared/prompt-version'
import {
  CAPTIONS_FIXTURE,
  PUNCTUATED_CAPTIONS_FIXTURE,
  expect,
  readDb,
  clickWord,
  playToEndOf,
  selectFirstWord,
  selectSentence,
  selectText,
  shoot,
  test,
  writeDb,
  fillUrl,
  openTranscriptInfo,
  closeTranscriptInfo,
  pressByKeyboard,
  positionMs,
  nativePause,
} from './fixtures'

/**
 * M6 查词的离线端到端验证。
 * LLM 和词典都用替身：默认 E2E 必须离线、确定性、不花钱。
 * 真实供应商由 lookup-live.spec.ts 覆盖。
 */

const URL = 'https://www.youtube.com/watch?v=UF8uR6Z6KLc'
/** 手动再起一个 Electron 实例时要用（验证"关掉应用再打开"这类场景） */
const E2E_ROOT = resolve(import.meta.dirname, '../..')

/**
 * 点「查词」之后再点「AI 解词」，等讲解走到终态。
 *
 * ⚠️ **v2.1-M2-3 起这是两步。** 划词只查本地词典（离线、零成本），
 * AI 解词要用户按需触发（§5.3c）。这一组用例大多在验讲解那一半，
 * 所以都要先走完词典那一步。
 *
 * ⚠️ **v2.1-M3-4：按钮后面接的是流式那条路**（`lookup:ai:start`），
 * 不再是 M2 那张一次性的 JSON 卡片。等的也不再是"卡片 ready"，
 * 而是讲解块自己的终态——词典那一块在这期间一个字都不会动（见 ExplainBlock）。
 */
async function aiExplain(
  page: import('@playwright/test').Page,
  settle: 'done' | 'error' | 'cancelled' | 'none' = 'done',
) {
  // 词典那一步先到位，卡片才会显示出 AI 按钮
  await expect(page.getByTestId('lookup-card')).toHaveAttribute('data-status', 'ready')
  await page.getByTestId('lookup-ai').click()
  if (settle !== 'none') {
    await expect(page.getByTestId('explain')).toHaveAttribute('data-status', settle, {
      timeout: 15_000,
    })
  }
}

interface ExplainRow {
  key: string
  kind: string
  term: string
  video_id: string | null
  video_title: string | null
  context: string | null
  model: string
  prompt_version: number
  text: string
}

function explainRows(userDataDir: string): ExplainRow[] {
  return readDb(userDataDir, (db) =>
    db
      .prepare(
        'SELECT key, kind, term, video_id, video_title, context, model, prompt_version, text FROM ai_explains ORDER BY key, kind',
      )
      .all(),
  ) as ExplainRow[]
}

/**
 * ⚠️⚠️ **这一组每条流式用例都要有这一句**（Xixi 2026-11-06 定）：
 * 断言的是「界面上的最终文本 === `ai_explains` 里存的 text」，
 * 不是"屏幕上出现了一些文字"。
 *
 * 两者只差一层 `**` 粗体标记（渲染时被吃掉了），所以这里是**精确相等**，
 * 一个字符的空白都不归一——**空白一归一，"漏了一片" / "少了一段" / "断在半句"
 * 这几类缺陷就再也抓不到了**（记忆点：界面文案的缺陷断言抓不到）。
 *
 * 讲解正文本身来自 M3 的占位 prompt：内容是占位的，风格在 M4（§7.1）。
 * 但"管道没把它弄坏"这件事和内容无关，现在就验得到。
 */
async function expectShownTextIsStored(
  page: import('@playwright/test').Page,
  userDataDir: string,
  pick?: (r: ExplainRow) => boolean,
) {
  const rows = explainRows(userDataDir).filter(pick ?? (() => true))
  expect(rows).toHaveLength(1)
  const shown = await page.getByTestId('explain-text').textContent()
  expect(shown).toBe(rows[0].text.replace(/\*\*/g, ''))
  return rows[0]
}

/**
 * 把库里那一行的正文换成一个标记串。
 *
 * **"第二次查命中了缓存"只有这样才证明得了**：离线替身是确定性的，重新生成
 * 一次拿到的文本和库里那篇一模一样，于是"缓存根本没生效"会全绿（见 writeDb）。
 */
function stampStoredText(userDataDir: string, stamp: string): void {
  const n = writeDb(userDataDir, (db) => db.prepare('UPDATE ai_explains SET text = ?').run(stamp))
  // 阳性对照的对照：真的改到了行，不是改了 0 行还往下走
  expect(n.changes).toBe(1)
}

/** 抓到字幕、全文视图出来为止 */
async function loadTranscript(page: import('@playwright/test').Page) {
  await fillUrl(page, URL)
  await page.getByTestId('load-button').click()
  await expect(page.getByTestId('transcript')).toHaveAttribute('data-status', 'ready')
}

test.describe('查词', () => {
  test('划选单词 → 词典音标 + 流式讲解，界面文本和库里存的一字不差', async ({
    window,
    userDataDir,
  }) => {
    await loadTranscript(window)

    const term = await selectFirstWord(window)
    expect(term.length).toBeGreaterThan(0)

    await aiExplain(window)

    const card = window.getByTestId('lookup-card')
    await expect(card).toHaveAttribute('data-status', 'ready')
    await expect(window.getByTestId('lookup-term')).toHaveText(term)
    await expect(window.getByTestId('lookup-kind')).toHaveText('单词')

    /*
      音标：来自**本地词典**，并且界面上标出了来源。
      ⚠️ M3-4 之前这一行读的是 AI 卡片里那份（`card.pronunciation`，来源 fixture）。
      现在卡片上只有词典那一份了——音标本来就该只有一个来源（§5.4 的 B 保底）。
    */
    await expect(window.getByTestId('lookup-ipa')).not.toBeEmpty()
    await expect(window.getByTestId('lookup-pron')).toHaveAttribute('data-source', 'ECDICT')

    // LLM 内容必须标注「AI 生成」+ 哪个模型——这是产品硬要求
    await expect(window.getByTestId('ai-generated')).toContainText('AI 生成')
    await expect(window.getByTestId('ai-generated')).toContainText('fake-model')

    /*
      ⚠️ 核心那一句：界面上的最终文本 === 库里存的 text。
      "出现了文字"这种断言抓不到漏片、少段、断句（Xixi 2026-11-06 定）。
    */
    const row = await expectShownTextIsStored(window, userDataDir)
    expect(row.kind).toBe('word')
    /*
      ⚠️ 读常量，**不写死**。写死 1 的那一版在 v2.1-M4-2 把版本加到 2 时变红了，
      而它红得有道理——它就是来提醒"骨架换了、版本要跟着加"的。
      但提醒完就该跟着改成常量：下一次换骨架时，这条再红一次只是噪音
      （真正盯"改了文案没加版本"的是 explain-service.test.ts 的哈希闸）。
    */
    expect(row.prompt_version).toBe(PROMPT_VERSION)
    // 讲解入库时带上了视频和原句，M4 的「在这个视频里」要用
    expect(row.video_id).toBe('UF8uR6Z6KLc')
    expect(row.context).not.toBeNull()

    // 同一个视频命中时不提示来源（Xixi 2026-11-06 定）——这次是刚生成的，更不该有
    await expect(window.getByTestId('explain-origin')).toHaveCount(0)

    await shoot(window, 'lookup-card')
  })

  /**
   * ⚠️ **v2.1-M3-5：跑完的那篇讲解跟着收藏存进卡片**（`card.explain`），
   * 按钮也回到普通的「收藏到生词本」。
   *
   * 词典内容仍然**不存**（A 方案：显示时重查），所以这一行里
   * `senses` / `expressions` 是空的、`ai` 是 null——那不是漏了。
   * （M3-4 期间讲解一个字都不存，按钮写着「收藏（仅词典部分）」；
   * 那一版的文案是诚实的，现在还那么写就反过来骗人了。界面那一侧
   * 在 explain-card.spec 的「随收藏存入」一组里钉着。）
   */
  test('收藏存下词典部分 + 跑完的那篇讲解，讲解也还在自己的缓存里', { tag: '@smoke' }, async ({
    window,
    userDataDir,
  }) => {
    await loadTranscript(window)
    const term = await selectFirstWord(window)
    await aiExplain(window)

    const shown = await window.getByTestId('explain-text').textContent()
    await window.getByTestId('lookup-save').click()
    await expect(window.getByTestId('lookup-save')).toHaveAttribute('data-saved', 'true')

    // 一个断言只回答一个问题：先证明生词本那一行是什么……
    const rows = readDb(userDataDir, (db) =>
      db.prepare('SELECT term, kind, card_json FROM vocab_items').all(),
    ) as Array<{ term: string; kind: string; card_json: string }>
    expect(rows).toHaveLength(1)
    expect(rows[0].term).toBe(term)
    expect(rows[0].kind).toBe('word')
    const saved = JSON.parse(rows[0].card_json)
    // 老的 JSON 骨架那一半仍然是空的（M4-1 整条摘掉）
    expect(saved.ai).toBeNull()
    expect(saved.senses).toEqual([])
    // 讲解快照和**屏幕上那一篇**一字不差（去掉 `**` 粗体标记）
    expect(saved.explain.text.replace(/\*\*/g, '')).toBe(shown)

    // 收藏即进入复习队列
    const reviews = readDb(userDataDir, (db) =>
      db.prepare('SELECT COUNT(*) n FROM review_state').get(),
    ) as { n: number }
    expect(reviews.n).toBe(1)

    // ……再单独证明讲解**确实生成过**（阳性对照：不然"没拷进去"是因为根本没有）
    expect(explainRows(userDataDir)).toHaveLength(1)
  })

  /**
   * 第二次查同一个词命中缓存，**一次模型都不调**。
   *
   * ⚠️ 判据不能是"文本一样"：离线替身是确定性的，重新生成一次拿到的
   * 和库里那篇一模一样，于是"缓存根本没生效"会全绿（v2 §11a 的教训）。
   * 所以先把库里那行的正文换成标记串——屏幕上出现标记串，才算真的从库里来。
   */
  test('再查同一个词：讲解来自库里那一行，不重新生成', async ({ window, userDataDir }) => {
    await loadTranscript(window)
    await selectFirstWord(window)
    await aiExplain(window)
    expect(explainRows(userDataDir)).toHaveLength(1)

    stampStoredText(userDataDir, '【库里那一篇】这段文字只可能来自缓存。')

    await window.getByTestId('lookup-close').click()
    await selectFirstWord(window)
    await aiExplain(window)

    await expect(window.getByTestId('explain-text')).toHaveText(
      '【库里那一篇】这段文字只可能来自缓存。',
    )
    // 命中不该多出一行，也不该把那一行覆盖回去
    await expectShownTextIsStored(window, userDataDir)
  })
})

/**
 * 验收时漏掉的就是这一组：拖选和双击的落点差一个句号，查重键就对不上，
 * 收藏过的卡片再查还是去问模型、也不显示「读自生词本」。
 *
 * 另外两份字幕替身是自动字幕，通篇没有一个句号，根本复现不出来——
 * 所以这组用带标点的那份。
 */
test.describe('查词 · 标题行', () => {
  /**
   * 词长、音标也长的时候（confession /kən'feʃən/），一行放不下：
   * 音标和朗读按钮整体折到下一行，不许叠在一起，也不许把关闭按钮挤走。
   */
  test('长词：音标和朗读按钮不叠在一起，关闭按钮还在右上角', async ({ window }) => {
    await loadTranscript(window)
    await selectFirstWord(window)
    await expect(window.getByTestId('lookup-ipa')).not.toBeEmpty()

    for (const [word, ipa] of [
      ['confession', "/kən'feʃən/"],
      ['internationalization', '/ˌɪntərˌnæʃənəlaɪˈzeɪʃən/'],
    ]) {
      const geo = await window.evaluate(
        ([w, i]) => {
          document.querySelector('[data-testid="lookup-term"]')!.textContent = w
          document.querySelector('[data-testid="lookup-ipa"]')!.textContent = i
          const r = (id: string) =>
            document.querySelector(`[data-testid="lookup-card"] [data-testid="${id}"]`)!.getBoundingClientRect()
          const ipaEl = document.querySelector('[data-testid="lookup-ipa"]') as HTMLElement
          const [term, ipaBox, speak, close, card] = [
            r('lookup-term'),
            r('lookup-ipa'),
            r('speak'),
            r('lookup-close'),
            document.querySelector('[data-testid="lookup-card"]')!.getBoundingClientRect(),
          ]
          const overlap = (a: DOMRect, b: DOMRect) =>
            a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5
          return {
            ipaClipped: ipaEl.scrollWidth > ipaEl.clientWidth + 1,
            ipaOverSpeak: overlap(ipaBox, speak),
            termOverIpa: overlap(term, ipaBox),
            closeTopRight: close.top - card.top < 40 && card.right - close.right < 40,
            inside: ipaBox.right <= card.right && speak.right <= card.right,
          }
        },
        [word, ipa],
      )
      expect(geo, word).toEqual({
        ipaClipped: false,
        ipaOverSpeak: false,
        termOverIpa: false,
        closeTopRight: true,
        inside: true,
      })
    }
  })
})

test.describe('查词 · 选区差一点也要认得出来', () => {
  test.use({ fixtureCaptions: PUNCTUATED_CAPTIONS_FIXTURE })

  test('拖选多框了一个句号，双击再查命中的是同一条讲解', async ({ window, userDataDir }) => {
    await loadTranscript(window)

    // 拖选把句号也框进去了：查的是 "college."
    const saved = await selectText(window, 'college.')
    expect(saved).toBe('college.')
    await aiExplain(window)
    // 归一化之后入库的键是 "college"，不带句号（lookupKey 的本职）
    expect(explainRows(userDataDir)[0].key).toBe('college')

    stampStoredText(userDataDir, '【同一条】多框一个句号也该命中我。')
    await window.getByTestId('lookup-close').click()

    // 这次双击选词，只选到 "college"——必须还是同一条
    const again = await selectText(window, 'college')
    expect(again).toBe('college')
    await aiExplain(window)

    await expect(window.getByTestId('explain-text')).toHaveText('【同一条】多框一个句号也该命中我。')
    expect(explainRows(userDataDir)).toHaveLength(1)
  })

  /**
   * ⚠️ **M3 起句子和词组是两条讲解**（缓存主键是 `(key, kind)`，§6.4）。
   *
   * M2 那套按文本查重、不看 kind，于是"少框一个句号"会把句子的提问
   * 塞回词组那张卡——那正是当初得加一个「重新查」按钮的原因。
   * 现在两种类型各存各的：少框句号 = 另一种东西，重新生成一篇，
   * **而且不会覆盖掉原来那篇**。
   */
  test('整句和词组各存各的：少框一个句号不会串到另一条上', async ({ window, userDataDir }) => {
    await loadTranscript(window)

    const full = 'I never graduated from college.'
    expect(await selectText(window, full)).toBe(full)
    // 类型在卡片出来的那一刻就判好了（不用等讲解）
    await expect(window.getByTestId('lookup-term')).toHaveAttribute('data-kind', 'sentence')
    await aiExplain(window)
    await expect(window.getByTestId('lookup-kind')).toHaveText('句子')
    await expectShownTextIsStored(window, userDataDir)

    stampStoredText(userDataDir, '【句子那一篇】不许被词组覆盖。')
    await window.getByTestId('lookup-close').click()

    // 这次少框了句号 → 判成词组，是另一条
    await selectText(window, 'I never graduated from college')
    await expect(window.getByTestId('lookup-term')).toHaveAttribute('data-kind', 'phrase')
    await aiExplain(window)
    await expect(window.getByTestId('lookup-kind')).toHaveText('词组')

    const rows = explainRows(userDataDir)
    expect(rows.map((r) => r.kind).sort()).toEqual(['phrase', 'sentence'])
    // 句子那一篇原样还在（没被词组这次生成覆盖）
    expect(rows.find((r) => r.kind === 'sentence')?.text).toBe('【句子那一篇】不许被词组覆盖。')
    // 屏幕上现在是词组那一篇
    await expectShownTextIsStored(window, userDataDir, (r) => r.kind === 'phrase')
  })

  /**
   * 「重新解词」：绕开缓存重新生成，并**覆盖原行**（§6.5）。
   *
   * ⚠️ 判据同样不能是"文本一样"（替身是确定性的）。先把库里那行盖成标记串，
   * 重新解词之后标记串消失 = 真的重新生成并覆盖了；行数仍是 1 = 没多出一条。
   */
  test('重新解词覆盖原行：库里仍是一行，内容是新的', async ({ window, userDataDir }) => {
    await loadTranscript(window)
    await selectText(window, 'college')
    await aiExplain(window)
    const fresh = explainRows(userDataDir)[0].text

    stampStoredText(userDataDir, '【旧的那一篇】重新解词之后我应该消失。')
    await window.getByTestId('lookup-close').click()

    // 再查一次：先命中到标记串（证明缓存这条路确实走了）
    await selectText(window, 'college')
    await aiExplain(window)
    await expect(window.getByTestId('explain-text')).toHaveText('【旧的那一篇】重新解词之后我应该消失。')

    // 点「重新解词」
    await window.getByTestId('explain-regenerate').click()
    await expect(window.getByTestId('explain')).toHaveAttribute('data-status', 'done', {
      timeout: 15_000,
    })

    const rows = explainRows(userDataDir)
    expect(rows).toHaveLength(1)
    expect(rows[0].text).toBe(fresh)
    await expectShownTextIsStored(window, userDataDir)
  })
})

test.describe('查词 · 句子', () => {
  // 句子解析的内容用带标点的字幕验才有意义
  test.use({ fixtureCaptions: PUNCTUATED_CAPTIONS_FIXTURE })

  /**
   * ⚠️ 这里**不再断言「原句/翻译/解析/要点」四块结构**：M3 的讲解是一段自由文本
   * （占位 prompt，§7.1 的真骨架是 M4-1 的事），没有 JSON 字段可验。
   * 现在能验、而且更该验的是：整句这条路照样走得通，入库的 kind 是 sentence，
   * 界面上的文本和库里那段一字不差，**而音标那条红线仍然成立**。
   */
  test('划选整句 → 整句讲解照常生成，句子卡片里一个音标都不出现', async ({
    window,
    userDataDir,
  }) => {
    await loadTranscript(window)

    await selectSentence(window, 1)
    await aiExplain(window)

    await expect(window.getByTestId('lookup-card')).toHaveAttribute('data-status', 'ready')
    await expect(window.getByTestId('lookup-kind')).toHaveText('句子')

    const row = await expectShownTextIsStored(window, userDataDir)
    expect(row.kind).toBe('sentence')

    // 整句不查词典（§5.3），所以不会有词典那一块
    await expect(window.getByTestId('dict-block')).toHaveCount(0)
    // 音标这条红线不变：句子卡片里任何地方都不会出现音标
    await expect(window.getByTestId('lookup-ipa')).toHaveCount(0)

    await expect(window.getByTestId('ai-generated')).toContainText('AI 生成')
    await shoot(window, 'lookup-sentence')
  })
})

/**
 * 查词的样子和位置（v2.2，设计稿 Lookup）。
 *
 * 单击一个词就查，没有中间那个「查『xxx』」气泡；结果是一张**紧贴在那一句下面**的卡片；
 * 被查的词蓝底白字。这一组用真的鼠标点击 / 拖动，量真实的位置和颜色。
 */
test.describe('查词 · 单击即查，卡片贴着那一句', () => {
  test.use({ fixtureCaptions: PUNCTUATED_CAPTIONS_FIXTURE })

  /** 「I never graduated from college.」这一句：下面拖选的几条都在它里面量 */
  const COLLEGE = 'I never graduated from college.'

  /**
   * 某一段文字在屏幕上的矩形（取它的第一行）。
   * 给了 `sentence` 就只在那一句里找——同一个词（from）别的句子里也有。
   *
   * **先把这一句滚到字幕栏中间再量**：拿到的坐标是要拿真鼠标去点的，词在字幕栏可视区外面的话，
   * 点下去落在别的东西上（v2.2 字幕栏底下多了一段说明之后，最后一句的 else's 就有半截被挡住，
   * 「带撇号的词」那条因此一直红着）。量完再确认这个点确实露在可视区里，不在的话当场说清楚，
   * 而不是等 10 秒报一句"找不到卡片"。
   */
  async function wordRect(page: import('@playwright/test').Page, word: string, sentence?: string) {
    return page.evaluate(
      ([w, within]) => {
        const body = document.querySelector('[data-testid="transcript-body"]')!
        const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT)
        let node: Node | null
        while ((node = walker.nextNode())) {
          const line = node.parentElement?.closest('[data-testid="sentence-text"]')
          if (!line) continue
          const text = node.textContent ?? ''
          if (within && !text.includes(within)) continue
          const idx = text.indexOf(w)
          if (idx < 0) continue
          // 瞬间滚过去（不要平滑滚动：量的时候它还在半路上）
          line.scrollIntoView({ block: 'center', behavior: 'instant' })
          const range = document.createRange()
          range.setStart(node, idx)
          range.setEnd(node, idx + w.length)
          const r = range.getClientRects()[0]
          const y = r.top + r.height / 2
          const view = body.getBoundingClientRect()
          if (y < view.top || y > view.bottom) {
            throw new Error(`${w} 不在字幕栏的可视区里（y=${y}，可视区 ${view.top}–${view.bottom}），点不到`)
          }
          return { left: r.left, right: r.right, y }
        }
        throw new Error(`找不到 ${w}`)
      },
      [word, sentence ?? ''],
    )
  }

  test('单击一个词：直接出卡片，没有中间那一步；被点的词蓝底白字', { tag: '@smoke' }, async ({ window }) => {
    await loadTranscript(window)
    await expect(window.getByTestId('lookup-card')).toHaveCount(0)

    expect(await clickWord(window, 'graduated')).toBe('graduated')

    await expect(window.getByTestId('lookup-trigger')).toHaveCount(0)
    await expect(window.getByTestId('lookup-kind')).toHaveText('单词')

    // 被查的词：只标它一个，蓝底白字（全应用唯一的蓝色）
    const hit = window.getByTestId('lookup-hit')
    await expect(hit).toHaveCount(1)
    await expect(hit).toHaveText('graduated')
    expect(
      await hit.evaluate((el) => {
        const cs = getComputedStyle(el)
        return [cs.backgroundColor, cs.color]
      }),
    ).toEqual(['rgb(26, 86, 196)', 'rgb(255, 255, 255)'])
    // 标出来不改这一句的原文
    await expect(
      window.locator('[data-testid="sentence"]:has([data-testid="lookup-hit"]) [data-testid="sentence-text"]'),
    ).toHaveText('I never graduated from college.')
  })

  test('卡片浮在被查的那一句正下方，不占字幕流的位置，墨色 1px 边框', async ({ window }) => {
    await loadTranscript(window)
    await clickWord(window, 'graduated')

    const card = window.getByTestId('lookup-card')
    await expect(card).toHaveAttribute('data-docked', 'false')
    await expect(card).toHaveAttribute('data-placement', 'below')
    // DOM 上：卡片（连同外面浮起来的那一层）仍紧跟在那一句后面（Tab、读屏顺序不变），后一个兄弟是下一句
    const around = await card.evaluate((el) => {
      const float = el.parentElement!
      return [
        float.dataset.testid,
        float.previousElementSibling?.querySelector('[data-testid="sentence-text"]')?.textContent,
        (float.nextElementSibling as HTMLElement | null)?.dataset.testid,
        (float.parentElement as HTMLElement).dataset.testid,
      ]
    })
    expect(around).toEqual(['lookup-float', 'I never graduated from college.', 'sentence', 'transcript-body'])

    // 屏幕上：就在那一句的正下方，中间只隔几个像素
    const geo = await card.evaluate((el) => {
      const row = el.parentElement!.previousElementSibling!.getBoundingClientRect()
      const next = el.parentElement!.nextElementSibling!.getBoundingClientRect()
      const r = el.getBoundingClientRect()
      return { gap: r.top - row.bottom, nextTop: next.top, rowBottom: row.bottom, cardBottom: r.bottom }
    })
    expect(geo.gap).toBeGreaterThanOrEqual(0)
    // 中间那道缝里是指向被查的词的小三角
    expect(geo.gap).toBeLessThan(16)
    // 不占字幕流的位置：下一句没有被推到卡片下面，而是紧接着那一句、被卡片盖着
    expect(geo.nextTop - geo.rowBottom).toBeLessThan(2)
    expect(geo.nextTop).toBeLessThan(geo.cardBottom)
    // 浮在窗口这一层：不被字幕栏的可视区裁切（见下面那一组）
    expect(await window.getByTestId('lookup-float').evaluate((el) => getComputedStyle(el).position)).toBe('fixed')

    expect(
      await card.evaluate((el) => {
        const cs = getComputedStyle(el)
        return `${cs.borderTopWidth} ${cs.borderTopStyle} ${cs.borderTopColor} ${cs.backgroundColor}`
      }),
    ).toBe('1px solid rgb(18, 18, 18) rgb(255, 255, 255)')

    // 整张卡片都在窗口里、不盖顶栏；放不下就限高在自己里面滚，「收藏」滚一下就到——滚的是卡片，不是字幕
    const scrollTop = await window.getByTestId('transcript-body').evaluate((el) => el.scrollTop)
    const topbar = (await window.getByTestId('topbar').boundingBox())!
    const vh = await window.evaluate(() => document.documentElement.clientHeight)
    const box = (await card.boundingBox())!
    expect(box.y).toBeGreaterThanOrEqual(topbar.y + topbar.height)
    expect(box.y + box.height).toBeLessThanOrEqual(vh)
    await window.getByTestId('lookup-save').scrollIntoViewIfNeeded()
    await expect(window.getByTestId('lookup-save')).toBeInViewport()
    expect(await window.getByTestId('transcript-body').evaluate((el) => el.scrollTop)).toBe(scrollTop)
  })

  test('卡片的标题行和按钮：单词 24px 衬线、朗读、类型、关闭；「收藏到生词本」是主要按钮', async ({
    window,
  }) => {
    await loadTranscript(window)
    await clickWord(window, 'graduated')
    await expect(window.getByTestId('lookup-card')).toHaveAttribute('data-status', 'ready')

    const term = window.getByTestId('lookup-term')
    await expect(term).toHaveText('graduated')
    expect(await term.evaluate((el) => getComputedStyle(el).fontSize)).toBe('24px')
    await expect(window.getByTestId('lookup-card').getByRole('button', { name: '朗读 graduated' })).toBeVisible()
    await expect(window.getByTestId('lookup-close')).toHaveAttribute('aria-label', '关闭')
    // 朗读和关闭都是 32×32 的图标按钮，里面一个 16px 的 Lucide 图标（线宽 1.5）
    for (const [id, name] of [
      ['speak', 'volume-2'],
      ['lookup-close', 'x'],
    ] as const) {
      const btn = window.getByTestId('lookup-card').getByTestId(id).first()
      const box = (await btn.boundingBox())!
      expect([Math.round(box.width), Math.round(box.height)], id).toEqual([32, 32])
      const icon = btn.locator('svg')
      await expect(icon).toHaveAttribute('data-icon', name)
      await expect(icon).toHaveAttribute('viewBox', '0 0 24 24')
      await expect(icon).toHaveAttribute('stroke-width', '1.5')
      const ib = (await icon.boundingBox())!
      expect([Math.round(ib.width), Math.round(ib.height)], id).toEqual([16, 16])
    }

    const bg = (id: string) =>
      window.getByTestId(id).evaluate((el) => getComputedStyle(el).backgroundColor)
    await expect(window.getByTestId('lookup-save')).toHaveText('收藏到生词本')
    expect(await bg('lookup-save')).toBe('rgb(18, 18, 18)')
    await expect(window.getByTestId('lookup-ai')).toHaveText('AI 讲解')
    expect(await bg('lookup-ai')).toBe('rgb(255, 255, 255)')
    // 卡片里只有一个主要按钮
    await expect(window.locator('[data-testid="lookup-card"] button.primary')).toHaveCount(1)

    // 原句就在卡片正上方，卡片里不再重复一遍
    await expect(window.getByTestId('lookup-context')).toHaveCount(0)
  })

  test.describe('配了 API key', () => {
    test.use({ llmKeyInEnv: true })

    test('不提"要先配置 AI 服务"', async ({ window }) => {
      await loadTranscript(window)
      await clickWord(window, 'graduated')
      await expect(window.getByTestId('lookup-ai')).toBeVisible()
      // 问设置是异步的：等它问完（卡片上挂着结果）再断言没有那句话
      await expect(window.getByTestId('lookup-card')).toHaveAttribute('data-ai-configured', 'true')
      await expect(window.getByTestId('lookup-ai-hint')).toHaveCount(0)
    })
  })

  /**
   * 拖选**按整词对齐**（用户原话：「滑词的时候一次就滑一个词，不会滑到一个词中间的几个字母」）。
   * 这几条都是真的按下、移动、松开鼠标，落点故意选在词的中间。
   */
  test('从一个词的中间按下，拖到另一个词的中间松开：查到的是完整的词组', async ({ window }) => {
    await loadTranscript(window)
    const from = await wordRect(window, 'graduated', COLLEGE)
    const to = await wordRect(window, 'from', COLLEGE)
    const mid = (r: { left: number; right: number }) => (r.left + r.right) / 2

    await window.mouse.move(mid(from), from.y)
    await window.mouse.down()
    // 按下那一刻：起点已经贴到这个词的开头，整个词亮起来
    await expect(window.getByTestId('lookup-hit')).toHaveText('graduated')

    // 拖到两个词之间的空隙里：还是只有前一个词，不多带半个
    await window.mouse.move((from.right + to.left) / 2, from.y, { steps: 3 })
    await expect(window.getByTestId('lookup-hit')).toHaveText('graduated')

    // 刚碰到下一个词的头一两个像素：这个词整个进来（高亮一次跳一个词）
    await window.mouse.move(to.left + 2, to.y)
    await expect(window.getByTestId('lookup-hit')).toHaveText('graduated from')
    await window.mouse.move(mid(to), to.y, { steps: 3 })
    await expect(window.getByTestId('lookup-hit')).toHaveText('graduated from')

    // 高亮是应用自己画的，没有浏览器的原生选区（它会停在词的中间）
    expect(await window.evaluate(() => globalThis.getSelection()?.toString() ?? '')).toBe('')
    // 还没松手：不查
    await expect(window.getByTestId('lookup-card')).toHaveCount(0)

    await window.mouse.up()

    await expect(window.getByTestId('lookup-term')).toHaveText('graduated from')
    await expect(window.getByTestId('lookup-kind')).toHaveText('词组')
    await expect(window.getByTestId('lookup-hit')).toHaveCount(1)
    await expect(window.getByTestId('lookup-hit')).toHaveText('graduated from')
    await expect(window.getByTestId('lookup-card')).toHaveCount(1)
    // 画高亮不改这一句的原文
    await expect(
      window.locator('[data-testid="sentence"]:has([data-testid="lookup-hit"]) [data-testid="sentence-text"]'),
    ).toHaveText('I never graduated from college.')
  })

  test('往回拖也一样按整词对齐', async ({ window }) => {
    await loadTranscript(window)
    const from = await wordRect(window, 'college', COLLEGE)
    const to = await wordRect(window, 'graduated', COLLEGE)

    await window.mouse.move(from.left + 3, from.y)
    await window.mouse.down()
    await window.mouse.move(to.right - 3, to.y, { steps: 6 })
    await window.mouse.up()

    await expect(window.getByTestId('lookup-term')).toHaveText('graduated from college')
    await expect(window.getByTestId('lookup-hit')).toHaveText('graduated from college')
  })

  test('拖出了这一句：选区停在这一句的句尾，句末的标点不进选区', async ({ window }) => {
    await loadTranscript(window)
    const from = await wordRect(window, 'graduated', COLLEGE)
    const row = window.locator('[data-testid="sentence"]', { hasText: COLLEGE })
    const next = (await row.locator('xpath=following-sibling::*[@data-testid="sentence"][1]').boundingBox())!

    await window.mouse.move((from.left + from.right) / 2, from.y)
    await window.mouse.down()
    // 一路拖到下一句的正中间
    await window.mouse.move(next.x + next.width / 2, next.y + next.height / 2, { steps: 8 })
    await expect(window.getByTestId('lookup-hit')).toHaveText('graduated from college')
    await window.mouse.up()

    await expect(window.getByTestId('lookup-term')).toHaveText('graduated from college')
    await expect(window.getByTestId('lookup-kind')).toHaveText('词组')
    // 只有按下时的那一句里有高亮，卡片也贴在那一句下面
    await expect(window.getByTestId('lookup-hit')).toHaveCount(1)
    const above = await window
      .getByTestId('lookup-card')
      .evaluate((el) => el.parentElement!.previousElementSibling?.querySelector('[data-testid="sentence-text"]')?.textContent)
    expect(above).toBe('I never graduated from college.')
  })

  test('带撇号的词算一个词：点在撇号后面那一半上，查到的是整个词', async ({ window }) => {
    await loadTranscript(window)
    // 找到 else's 里撇号后面那个 s 的位置
    const whole = await wordRect(window, "else's")
    const tail = await wordRect(window, "'s")
    expect(tail.left).toBeGreaterThan(whole.left)

    await window.mouse.click(tail.right - 2, tail.y)
    await expect(window.getByTestId('lookup-term')).toHaveText("else's")
    await expect(window.getByTestId('lookup-hit')).toHaveText("else's")
    await window.getByTestId('lookup-close').click()

    // 拖选时也一样：从它前一个词拖到撇号前面那一半，整个 else's 进来
    const text = (await window
      .locator('[data-testid="sentence-text"]', { hasText: "else's" })
      .first()
      .textContent())!
    const before = /([\p{L}\p{N}]+)\s+else's/u.exec(text)![1]
    const prev = await wordRect(window, `${before} else's`)
    // 重新量一次：刚才开卡片时字幕栏可能滚过，最上面量的那个位置不一定还对
    const target = await wordRect(window, "else's")
    await window.mouse.move(prev.left + 2, prev.y)
    await window.mouse.down()
    await window.mouse.move(target.left + 3, target.y, { steps: 4 })
    await window.mouse.up()
    await expect(window.getByTestId('lookup-term')).toHaveText(`${before} else's`)
  })

  test('把一句的词从头拖到尾：就是这一句，连句末标点一起，判成句子', async ({ window }) => {
    await loadTranscript(window)
    const first = await wordRect(window, 'I never', COLLEGE)
    const last = await wordRect(window, 'college', COLLEGE)

    await window.mouse.move(first.left + 1, first.y)
    await window.mouse.down()
    await window.mouse.move(last.right - 2, last.y, { steps: 6 })
    await window.mouse.up()

    await expect(window.getByTestId('lookup-term')).toHaveText('I never graduated from college.')
    await expect(window.getByTestId('lookup-kind')).toHaveText('句子')
  })

  /**
   * 双击一句 = 跳到这一句并从头播放（用户原话：「点击播放我希望改成双击，
   * 避免出现滑词的时候跳转播放」）。
   */
  test('双击一句：当前句切到这一句并从头播放，没有查词卡片留下', async ({ window }) => {
    await loadTranscript(window)
    await expect(window.getByTestId('shadow-bar')).toHaveAttribute('data-index', '0')

    const row = window.locator('[data-testid="sentence"]', { hasText: 'I never graduated from college.' })
    const index = Number(await row.getAttribute('data-index'))
    expect(index).toBeGreaterThan(0)
    const start = Number(await row.getAttribute('data-start-ms'))
    const end = Number(await row.getAttribute('data-end-ms'))

    // 双击落在一个词上：第一下会先把它查出来
    const word = await wordRect(window, 'graduated')
    await window.mouse.dblclick((word.left + word.right) / 2, word.y)

    await expect(window.getByTestId('shadow-bar')).toHaveAttribute('data-index', String(index))
    await expect(window.getByTestId('shadow-bar')).toHaveAttribute('data-paused', 'false')
    await expect(row).toHaveAttribute('data-active', 'true')
    await expect(window.getByTestId('player-status')).toHaveAttribute('data-status', 'playing')
    // 是从这一句的开头播的
    const at = Number(await window.getByTestId('player-status').getAttribute('data-current-ms'))
    expect(at).toBeGreaterThanOrEqual(start)
    expect(at).toBeLessThan(Math.min(end, start + 2500))

    // 第一下弹出的卡片收掉了，词上也没有蓝底；也没有被浏览器选中一个词
    await expect(window.getByTestId('lookup-card')).toHaveCount(0)
    await expect(window.getByTestId('lookup-hit')).toHaveCount(0)
    expect(await window.evaluate(() => globalThis.getSelection()?.toString() ?? '')).toBe('')
    // 稍等一会儿也不会再冒出来（第二下没有又查一次）
    await window.waitForTimeout(400)
    await expect(window.getByTestId('lookup-card')).toHaveCount(0)
  })

  test('单击一个词是立刻查的，不等"会不会是双击"；单击不触发播放', async ({ window }) => {
    await loadTranscript(window)
    const word = await wordRect(window, 'graduated')

    await window.mouse.move((word.left + word.right) / 2, word.y)
    await window.mouse.down()
    await window.mouse.up()
    // 远小于双击的间隔（约 500ms）就已经出来了
    await expect(window.getByTestId('lookup-card')).toBeVisible({ timeout: 250 })

    // 过了双击的间隔：视频没动，当前句也没换
    await window.waitForTimeout(700)
    await expect(window.getByTestId('shadow-bar')).toHaveAttribute('data-index', '0')
    await expect(window.getByTestId('player-status')).not.toHaveAttribute('data-status', 'playing')
    expect(Number(await window.getByTestId('player-status').getAttribute('data-current-ms'))).toBe(0)
    await expect(window.getByTestId('lookup-card')).toHaveCount(1)
  })

  test('拖选不触发播放；字幕栏底部写着三种操作', async ({ window }) => {
    await loadTranscript(window)
    const from = await wordRect(window, 'graduated', COLLEGE)
    const to = await wordRect(window, 'college', COLLEGE)
    await window.mouse.move(from.left + 4, from.y)
    await window.mouse.down()
    await window.mouse.move(to.left + 4, to.y, { steps: 5 })
    await window.mouse.up()

    await expect(window.getByTestId('lookup-term')).toHaveText('graduated from college')
    await window.waitForTimeout(600)
    await expect(window.getByTestId('shadow-bar')).toHaveAttribute('data-index', '0')
    await expect(window.getByTestId('player-status')).not.toHaveAttribute('data-status', 'playing')

    await expect(window.getByTestId('transcript-foot')).toHaveText(
      '点一个词查词典，拖选查词组，双击一句从这句播放。鼠标移到某一句上，句尾会出现重播按钮。',
    )
  })

  test('再点另一句里的词：卡片挪到那一句下面，始终只有一张', async ({ window }) => {
    await loadTranscript(window)
    /*
      卡片浮在被查那一句的下面（或上面）、盖着旁边几句，盖住的句子点不到（点到的是卡片），
      所以第二下点在卡片没盖住的句子上：先查第三句，卡片在它下面；再点第一句。
    */
    await clickWord(window, 'graduated')
    await expect(window.getByTestId('lookup-card')).toHaveAttribute('data-placement', 'below')
    await clickWord(window, 'stories')

    await expect(window.getByTestId('lookup-card')).toHaveCount(1)
    await expect(window.getByTestId('lookup-term')).toHaveText('stories')
    await expect(window.getByTestId('lookup-hit')).toHaveText('stories')
    const above = await window
      .getByTestId('lookup-card')
      .evaluate((el) => el.parentElement!.previousElementSibling?.querySelector('[data-testid="sentence-text"]')?.textContent)
    expect(above).toBe('Today I want to tell you three stories from my life.')
  })

  test('点在句子旁边的空白上不查；点句子不重播、不换句', async ({ window }) => {
    await loadTranscript(window)
    const row = window.locator('[data-testid="sentence"]', { hasText: 'I never graduated from college.' })
    const box = (await row.boundingBox())!
    const text = (await row.getByTestId('sentence-text').boundingBox())!
    expect(text.x - box.x, '这一行左边没有留白，这条用例点不到空白处').toBeGreaterThan(6)

    await window.mouse.click(box.x + 3, box.y + box.height / 2)
    await window.waitForTimeout(300)
    await expect(window.getByTestId('lookup-card')).toHaveCount(0)

    // 点词：查了，但跟读还停在原来那一句上，视频没被带走
    await clickWord(window, 'graduated')
    await expect(window.getByTestId('shadow-bar')).toHaveAttribute('data-index', '0')
    await expect(window.getByTestId('player-status')).not.toHaveAttribute('data-status', 'playing')
  })

  test('关闭按钮和 Esc 都能关；关掉之后词上的蓝底也没了', async ({ window }) => {
    await loadTranscript(window)

    await clickWord(window, 'graduated')
    await window.getByTestId('lookup-close').click()
    await expect(window.getByTestId('lookup-card')).toHaveCount(0)
    await expect(window.getByTestId('lookup-hit')).toHaveCount(0)

    await clickWord(window, 'graduated')
    await window.keyboard.press('Escape')
    await expect(window.getByTestId('lookup-card')).toHaveCount(0)
    await expect(window.getByTestId('lookup-hit')).toHaveCount(0)
  })

  test('轮到用户时开着卡片：状态行说「查完词再读也行，不会催你」', async ({ window }) => {
    await loadTranscript(window)
    await playToEndOf(window, 1)
    await expect(window.getByTestId('shadow-sub')).toHaveText('跟着读一遍')

    await clickWord(window, 'graduated')
    await expect(window.getByTestId('shadow-sub')).toHaveText('查完词再读也行，不会催你')
    // 查词不动跟读：还停在这一句上等用户
    await expect(window.getByTestId('shadow-bar')).toHaveAttribute('data-paused', 'true')
    await expect(window.getByTestId('shadow-bar')).toHaveAttribute('data-index', '1')

    await window.getByTestId('lookup-close').click()
    await expect(window.getByTestId('shadow-sub')).toHaveText('跟着读一遍')
  })

  test.describe('没配置 AI 服务', () => {
    test.use({ llmConfigured: false })

    test('按钮下面直说「AI 讲解要先配置 AI 服务」，「去设置」打开设置', async ({ window }) => {
      await loadTranscript(window)
      await clickWord(window, 'graduated')

      const hint = window.getByTestId('lookup-ai-hint')
      await expect(hint).toHaveText('AI 讲解要先配置 AI 服务。去设置')
      // 词典和收藏不受影响
      await expect(window.getByTestId('lookup-save')).toBeEnabled()

      await window.getByTestId('lookup-ai-settings').click()
      await expect(window.getByTestId('settings-panel')).toBeVisible()
    })
  })
})

/**
 * 查词卡片**浮在字幕上**（用户原话：「选字弹窗会改变高度，这样会导致有时候双击位置会改变」）。
 *
 * 以前卡片插在字幕流里：打开把后面的句子往下推，词典结果到了、讲解一段段长出来又推一次，
 * 还会把自己滚进可视区。单击查词之后紧跟的第二下落到了别的句子上。
 * 这一组守的是"字幕在手底下一动不动"：每一句的位置、滚动位置，开关和变高前后逐像素相等。
 *
 * 第二版（用户原话：「一个是高度不够；另一个是点击外部无法直接关掉；还有就是看不出来是悬浮的」）：
 * 卡片浮在窗口这一层（fixed），不再被字幕栏的可视区限高；点卡片外面就关；有投影和指向被查的词的小三角。
 *
 * 用长字幕：要有足够多的句子才摆得出"靠近底部"和"滚出可视区"。
 */
test.describe('查词 · 卡片浮在字幕上，字幕一动不动', () => {
  type Page = import('@playwright/test').Page
  type App = import('@playwright/test').ElectronApplication

  /** 字幕里每一句的 top 和滚动容器的 scrollTop */
  async function transcriptLayout(page: Page) {
    return page.getByTestId('transcript-body').evaluate((body) => ({
      scrollTop: body.scrollTop,
      tops: [...body.querySelectorAll('[data-testid="sentence"]')].map((el) => el.getBoundingClientRect().top),
    }))
  }

  /** 等两帧：滚动、缩放之后 scroll / ResizeObserver 回调都跑完了 */
  async function frames(page: Page) {
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))
  }

  /** 把窗口改成 w×h，等页面量到新尺寸 */
  async function resize(app: App, page: Page, w: number, h: number) {
    await app.evaluate(({ BrowserWindow }, [ww, hh]) => BrowserWindow.getAllWindows()[0].setSize(ww, hh), [w, h])
    await page.waitForFunction(([ww, hh]) => innerWidth === ww && innerHeight === hh, [w, h])
    await frames(page)
  }

  /**
   * 高一点的窗口（1440×1100）：字幕栏的可视区里一句下面放得下一整张卡片，上面还留着几句没被盖住。
   * 1440×880 里那一句放在可视区靠上一点，下面就不到 360px 了，卡片会摆到上面去——那是对的，只是这几条要量的是"在下面"
   */
  async function tall(app: App, page: Page) {
    await resize(app, page, 1440, 1100)
  }

  /**
   * 把第 i 句直接滚到字幕栏可视区的某个位置（不平滑），返回它第一个词正中间的坐标。
   * `at` 是那一句的顶边在可视区里的比例；'bottom' = 那一句的底边贴着可视区底边往上一点。
   */
  async function placeSentence(page: Page, i: number, at: number | 'bottom') {
    return page.getByTestId('transcript-body').evaluate(
      (body, [index, where]) => {
        const row = body.querySelectorAll<HTMLElement>('[data-testid="sentence"]')[index as number]
        const b = body.getBoundingClientRect()
        const r = row.getBoundingClientRect()
        const want =
          where === 'bottom' ? b.top + body.clientHeight - r.height - 6 : b.top + body.clientHeight * (where as number)
        body.scrollTo({ top: body.scrollTop + (r.top - want), behavior: 'instant' })
        const text = row.querySelector('[data-testid="sentence-text"]')!
        const walker = document.createTreeWalker(text, NodeFilter.SHOW_TEXT)
        let node: Node | null
        while ((node = walker.nextNode())) {
          const m = /[\p{L}\p{N}]+(?:['’\-][\p{L}\p{N}]+)*/u.exec(node.textContent ?? '')
          if (!m) continue
          const range = document.createRange()
          range.setStart(node, m.index)
          range.setEnd(node, m.index + m[0].length)
          const w = range.getClientRects()[0]
          return { x: w.left + w.width / 2, y: w.top + w.height / 2, word: m[0] }
        }
        throw new Error('这一句里没有可点的词')
      },
      [i, at] as const,
    )
  }

  /** 第 i 句里第 k 个至少 4 个字母的词的正中间（小三角要对准它；太短的词贴着栏边，三角会被夹住） */
  async function wordIn(page: Page, i: number, k = 1) {
    return page.getByTestId('transcript-body').evaluate(
      (body, [index, nth]) => {
        const text = body.querySelectorAll('[data-testid="sentence"]')[index].querySelector('[data-testid="sentence-text"]')!
        const node = document.createTreeWalker(text, NodeFilter.SHOW_TEXT).nextNode()!
        const words = [...(node.textContent ?? '').matchAll(/[\p{L}]{4,}/gu)]
        const m = words[Math.min(nth, words.length - 1)]
        const range = document.createRange()
        range.setStart(node, m.index!)
        range.setEnd(node, m.index! + m[0].length)
        const w = range.getClientRects()[0]
        return { x: w.left + w.width / 2, y: w.top + w.height / 2, word: m[0] }
      },
      [i, k] as const,
    )
  }

  /**
   * 第 i 句文字里第一个空格的正中间：点在一句的文字上、但没点中任何词。
   * 卡片开着时被查的词单独包成一段高亮，第一个文字节点可能就是那个词，所以找第一个带空格的文字节点
   */
  async function spaceIn(page: Page, i: number) {
    return page.getByTestId('transcript-body').evaluate((body, index) => {
      const text = body.querySelectorAll('[data-testid="sentence"]')[index].querySelector('[data-testid="sentence-text"]')!
      const walker = document.createTreeWalker(text, NodeFilter.SHOW_TEXT)
      let node = walker.nextNode()!
      while (!(node.textContent ?? '').includes(' ')) node = walker.nextNode()!
      const k = (node.textContent ?? '').indexOf(' ')
      const range = document.createRange()
      range.setStart(node, k)
      range.setEnd(node, k + 1)
      const r = range.getClientRects()[0]
      const x = r.left + r.width / 2
      const y = r.top + r.height / 2
      // 自证：这一点按下去，落在的确实是那一句的文字上（字幕栏的单击处理会接到它）
      const hit = document.elementFromPoint(x, y)?.closest('[data-testid="sentence"]') as HTMLElement | null
      if (hit?.dataset.index !== String(index) || !document.elementFromPoint(x, y)?.closest('[data-testid="sentence-text"]')) {
        throw new Error(`第 ${index} 句的空格 (${x}, ${y}) 上不是这一句的文字`)
      }
      return { x, y }
    }, i)
  }

  /**
   * 第 i 句那一行里一块不在文字、按钮上的空白（从那一行的右边往左找），而且落点确实在字幕栏里——
   * 不在字幕栏里的点碰不到字幕栏自己的单击处理，那就什么都没验
   */
  async function blankIn(page: Page, i: number) {
    return page.getByTestId('transcript-body').evaluate((body, index) => {
      const row = body.querySelectorAll<HTMLElement>('[data-testid="sentence"]')[index]
      const r = row.getBoundingClientRect()
      // 中线、最后一行文字、行尾的内边距：哪一条上先找到空白用哪个
      for (const y of [r.top + r.height / 2, r.bottom - 12, r.bottom - 3, r.top + 3]) {
        for (let x = r.right - 2; x > r.left; x -= 4) {
          const el = document.elementFromPoint(x, y)
          if (!el || !body.contains(el)) continue
          if (el.closest('[data-testid="sentence-text"], button, [data-testid="lookup-float"]')) continue
          if (el.closest('[data-testid="sentence"]') !== row) continue
          return { x, y }
        }
      }
      throw new Error(`第 ${index} 句那一行里找不到空白`)
    }, i)
  }

  /**
   * 点「AI 讲解」，**不经过 Playwright 的 click()**：click() 会先把按钮滚进视野，
   * 卡片限高时按钮在卡片里面的滚动区里，它可能顺手去滚别的东西——
   * 那是测试工具在动，不是应用。这里只验应用自己动没动，所以直接派发点击。
   */
  async function pressAi(page: Page, settle: 'done' | 'none' = 'done') {
    await expect(page.getByTestId('lookup-card')).toHaveAttribute('data-status', 'ready')
    await page.getByTestId('lookup-ai').dispatchEvent('click')
    if (settle === 'done') {
      await expect(page.getByTestId('explain')).toHaveAttribute('data-status', 'done', { timeout: 15_000 })
    }
  }

  /** 卡片、那一句、字幕栏可视区、窗口、顶栏、小三角、被查的词，同一刻量 */
  async function cardGeometry(page: Page) {
    return page.getByTestId('lookup-card').evaluate((card) => {
      const float = card.parentElement!
      const body = float.parentElement!
      const b = body.getBoundingClientRect()
      const row = float.previousElementSibling!.getBoundingClientRect()
      const c = card.getBoundingClientRect()
      const a = float.querySelector('[data-testid="lookup-arrow"]')!.getBoundingClientRect()
      const hit = body.querySelector('[data-testid="lookup-hit"]')!.getClientRects()[0]
      return {
        placement: (card as HTMLElement).dataset.placement,
        viewTop: b.top,
        viewBottom: b.top + body.clientHeight,
        viewHeight: body.clientHeight,
        winHeight: document.documentElement.clientHeight,
        ceiling: document.querySelector('[data-testid="topbar"]')!.getBoundingClientRect().bottom,
        rowTop: row.top,
        rowBottom: row.bottom,
        left: c.left,
        right: c.right,
        width: c.width,
        top: c.top,
        bottom: c.bottom,
        height: c.height,
        scrolls: card.scrollHeight > card.clientHeight + 1,
        arrowX: a.left + a.width / 2,
        arrowTop: a.top,
        arrowBottom: a.bottom,
        hitX: hit.left + hit.width / 2,
      }
    })
  }

  test.describe('讲解一片一片地长出来', () => {
    test.use({ fakeStreamMs: 40 })

    test('打开卡片、讲解长出来、关闭卡片：每一句的位置和滚动位置都不变', async ({ app, window }) => {
      await tall(app, window)
      await loadTranscript(window)
      const word = await placeSentence(window, 6, 0.1)
      const before = await transcriptLayout(window)

      await window.mouse.click(word.x, word.y)
      const card = window.getByTestId('lookup-card')
      await expect(card).toHaveAttribute('data-status', 'ready')
      await expect(card).toHaveAttribute('data-placement', 'below')
      expect(await transcriptLayout(window), '打开卡片').toEqual(before)

      // 量的是内容高度（scrollHeight）：卡片长到限高之后外框不一定再变
      const short = await card.evaluate((el) => el.scrollHeight)
      await pressAi(window, 'none')
      // 正在长的时候也量一次：一片一片追加的过程中也不许推动任何一句
      await expect(window.getByTestId('explain')).toHaveAttribute('data-status', 'streaming')
      expect(await transcriptLayout(window), '讲解生成中').toEqual(before)
      await expect(window.getByTestId('explain')).toHaveAttribute('data-status', 'done', { timeout: 15_000 })
      // 阳性对照：卡片确实变高了（不然"位置没变"什么都没证明）
      expect(await card.evaluate((el) => el.scrollHeight)).toBeGreaterThan(short + 40)
      expect(await transcriptLayout(window), '讲解长完').toEqual(before)

      await window.getByTestId('lookup-close').click()
      await expect(card).toHaveCount(0)
      expect(await transcriptLayout(window), '关闭卡片').toEqual(before)
    })
  })

  /**
   * 最小窗口里字幕栏的可视区只有一百多像素。以前卡片被裁在里面，点了「AI 讲解」只露出一条
   * （用户原话：「高度不够」）。现在它伸出字幕栏，盖住下面的提示和搜索框（或上面的字幕头），
   * 但不出窗口、不盖顶栏；字幕照样一动不动。
   */
  test('最小窗口里点「AI 讲解」：卡片伸出字幕栏，比字幕栏的可视区高得多，不出窗口、不盖顶栏', async ({
    app,
    window,
  }) => {
    const [mw, mh] = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getMinimumSize())
    await resize(app, window, mw, mh)
    await loadTranscript(window)
    const word = await placeSentence(window, 4, 0.3)
    const before = await transcriptLayout(window)

    await window.mouse.click(word.x, word.y)
    await pressAi(window)
    await frames(window)

    const g = await cardGeometry(window)
    expect(g.height, `卡片 ${g.height}px，字幕栏可视区 ${g.viewHeight}px`).toBeGreaterThan(g.viewHeight + 80)
    // 伸出了字幕栏（上面或下面）
    expect(g.top < g.viewTop || g.bottom > g.viewBottom).toBe(true)
    expect(g.top).toBeGreaterThanOrEqual(g.ceiling)
    expect(g.bottom).toBeLessThanOrEqual(g.winHeight)
    // 卡片里的东西真的看得见：顶上的词、底下的「收藏」（elementFromPoint 落在卡片上，不是被别的东西盖着）
    expect(
      await window.evaluate(([x, y]) => !!document.elementFromPoint(x, y)?.closest('[data-testid="lookup-card"]'), [
        g.left + 20,
        g.bottom - 6,
      ]),
    ).toBe(true)

    // 左边那条白只在字幕栏可视区里：伸出字幕栏的那一段旁边是别的界面，看得见、点得到，不被白条切掉
    const strip = (await window.getByTestId('lookup-strip').boundingBox())!
    expect(strip.height).toBeGreaterThan(0)
    expect(strip.y).toBeGreaterThanOrEqual(g.viewTop - 0.5)
    expect(strip.y + strip.height).toBeLessThanOrEqual(g.viewBottom + 0.5)
    const outsideY = g.bottom > g.viewBottom ? g.bottom - 6 : g.top + 6
    expect(
      await window.evaluate(
        ([x, y]) => {
          const el = document.elementFromPoint(x, y)
          return !!el && !el.closest('[data-testid="lookup-float"]')
        },
        [g.left - 8, outsideY],
      ),
    ).toBe(true)
    expect(await transcriptLayout(window)).toEqual(before)

    await window.getByTestId('lookup-close').click()
    expect(await transcriptLayout(window), '关闭之后').toEqual(before)
  })

  test('单击查词之后紧跟着在同一处双击：播放的还是那一句', async ({ window }) => {
    await loadTranscript(window)
    // 靠近底部的那一句：以前卡片会把自己滚进可视区，那一下字幕整体往上走，第二下落到了别的句子上
    for (const [index, at] of [
      [5, 0.25],
      [9, 'bottom'],
    ] as const) {
      const word = await placeSentence(window, index, at)
      await window.mouse.click(word.x, word.y)
      await expect(window.getByTestId('lookup-card')).toBeVisible()
      // 落点下面还是那一句
      expect(
        await window.evaluate(
          ([x, y]) =>
            (document.elementFromPoint(x, y)?.closest('[data-testid="sentence"]') as HTMLElement | null)?.dataset.index,
          [word.x, word.y],
        ),
      ).toBe(String(index))

      await window.mouse.dblclick(word.x, word.y)
      await expect(window.getByTestId('shadow-bar')).toHaveAttribute('data-index', String(index))
      await expect(window.getByTestId('lookup-card')).toHaveCount(0)
      await nativePause(window)
    }
  })

  test('靠近字幕栏底部的那一句：卡片浮在它上方，可以伸出字幕栏，但不盖顶栏', async ({ window }) => {
    await loadTranscript(window)
    const word = await placeSentence(window, 10, 'bottom')
    const before = await transcriptLayout(window)
    await window.mouse.click(word.x, word.y)
    await expect(window.getByTestId('lookup-card')).toHaveAttribute('data-status', 'ready')

    const g = await cardGeometry(window)
    expect(g.placement).toBe('above')
    // 底边对着那一句的顶，中间只隔一道放小三角的缝，不盖住那一句
    expect(g.bottom).toBeLessThanOrEqual(g.rowTop)
    expect(g.rowTop - g.bottom).toBeLessThan(16)
    expect(g.top).toBeGreaterThanOrEqual(g.ceiling)
    expect(g.bottom).toBeLessThanOrEqual(g.winHeight)
    // 没有为了露出卡片去滚字幕
    expect(await transcriptLayout(window)).toEqual(before)
    // 「收藏」点得到
    await expect(window.getByTestId('lookup-save')).toBeInViewport()
  })

  test('讲解很长：卡片限高 560、伸出字幕栏到离窗口底边 16px 为止，在自己里面滚，标题行一直在', async ({
    app,
    window,
    userDataDir,
  }) => {
    await tall(app, window)
    await loadTranscript(window)
    // 先生成一篇存进库，再把库里那一篇换成很长的一篇：再查同一个词时讲解直接读出这一篇
    const word = await placeSentence(window, 6, 0.1)
    await window.mouse.click(word.x, word.y)
    await pressAi(window)
    const long = Array.from({ length: 40 }, (_, k) => `第 ${k + 1} 段：很长的一篇讲解，用来把卡片撑得比字幕栏还高。`).join('\n\n')
    stampStoredText(userDataDir, long)
    await window.getByTestId('lookup-close').click()

    const before = await transcriptLayout(window)
    await window.mouse.click(word.x, word.y)
    await pressAi(window)
    await expect(window.getByTestId('explain-text')).toContainText('第 40 段')

    const g = await cardGeometry(window)
    expect(g.scrolls, '卡片应该限高、在自己里面滚').toBe(true)
    // 已经摆在下面的卡片变高了也不翻到上面去
    expect(g.placement).toBe('below')
    expect(g.height).toBeLessThanOrEqual(561)
    expect(g.top).toBeGreaterThanOrEqual(g.ceiling)
    expect(g.bottom).toBeLessThanOrEqual(g.winHeight - 15)
    // 伸出了字幕栏：那是以前到不了的地方
    expect(g.bottom).toBeGreaterThan(g.viewBottom)
    expect(await transcriptLayout(window)).toEqual(before)

    // 滚到卡片最底下：最后一段看得见，标题行还在顶上，关闭按钮点得到
    const card = window.getByTestId('lookup-card')
    await card.evaluate((el) => el.scrollTo(0, el.scrollHeight))
    await expect(window.getByText('第 40 段', { exact: false })).toBeInViewport()
    const head = await card.evaluate((el) => {
      const h = el.querySelector('.ep-lookup-head')!.getBoundingClientRect()
      return h.top - el.getBoundingClientRect().top
    })
    expect(head).toBeGreaterThanOrEqual(-1)
    expect(head).toBeLessThan(4)
    // 字幕本身没有被卡片里的滚动带走
    expect(await transcriptLayout(window)).toEqual(before)
    await window.getByTestId('lookup-close').click()
    await expect(card).toHaveCount(0)
    expect(await transcriptLayout(window), '关闭之后').toEqual(before)
  })

  test('卡片盖住的句子点不到（点到的是卡片），没盖住的照常能点', async ({ app, window }) => {
    await tall(app, window)
    await loadTranscript(window)
    const word = await placeSentence(window, 6, 0.2)
    await window.mouse.click(word.x, word.y)
    await expect(window.getByTestId('lookup-card')).toHaveAttribute('data-status', 'ready')
    await expect(window.getByTestId('lookup-card')).toHaveAttribute('data-placement', 'below')
    const term = await window.getByTestId('lookup-term').textContent()
    const g = await cardGeometry(window)

    // 卡片下面压着的那一句（紧跟着被查的那一句）：它的词的位置上是卡片
    const covered = await window.getByTestId('transcript-body').evaluate((body, cardBottom) => {
      const rows = [...body.querySelectorAll<HTMLElement>('[data-testid="sentence"]')]
      const row = rows[7]
      const r = row.querySelector('[data-testid="sentence-text"]')!.getBoundingClientRect()
      const y = Math.min(r.top + 12, cardBottom - 4)
      const x = r.left + 40
      return { x, y, hit: (document.elementFromPoint(x, y) as HTMLElement | null)?.closest('[data-testid]')?.getAttribute('data-testid') }
    }, g.bottom)
    expect(covered.hit).not.toBe('sentence-text')
    expect(
      await window.evaluate(
        ([x, y]) => !!document.elementFromPoint(x, y)?.closest('[data-testid="lookup-card"]'),
        [covered.x, covered.y],
      ),
    ).toBe(true)
    await window.mouse.click(covered.x, covered.y)
    await window.waitForTimeout(200)
    // 还是原来那个词：点在卡片上不查词，也不关卡片
    await expect(window.getByTestId('lookup-term')).toHaveText(term!)

    // 被查那一句上面的句子没被盖：照常能点，卡片挪过去
    const other = await wordIn(window, 5, 0)
    await window.mouse.click(other.x, other.y)
    await expect(window.getByTestId('lookup-term')).toHaveText(other.word)
    const above = await window
      .getByTestId('lookup-card')
      .evaluate((el) => (el.parentElement!.previousElementSibling as HTMLElement).dataset.index)
    expect(above).toBe('5')
  })

  test('卡片左边那条白也是卡片：在上面双击不会播放底下被盖住的那一句', async ({ app, window }) => {
    await tall(app, window)
    await loadTranscript(window)
    const word = await placeSentence(window, 6, 0.2)
    await window.mouse.click(word.x, word.y)
    await expect(window.getByTestId('lookup-card')).toHaveAttribute('data-status', 'ready')
    const g = await cardGeometry(window)

    // 卡片左边、被盖住的第 7 句那一行的高度上：卡片左边框往左 8px
    const strip = await window.getByTestId('lookup-card').evaluate((card) => {
      const c = card.getBoundingClientRect()
      const row = card.closest('[data-testid="transcript-body"]')!.querySelectorAll('[data-testid="sentence"]')[7]
      const r = row.getBoundingClientRect()
      return { x: c.left - 8, y: Math.min(r.top + r.height / 2, c.bottom - 4) }
    })
    expect(strip.y).toBeGreaterThan(g.top)
    // 这一点底下按坐标数是第 7 句，但点到的是浮起来的那一层，不是句子
    expect(
      await window.evaluate(([x, y]) => {
        const el = document.elementFromPoint(x, y)
        return [!!el?.closest('[data-testid="lookup-float"]'), !!el?.closest('[data-testid="sentence"]')]
      }, [strip.x, strip.y]),
    ).toEqual([true, false])

    const playing = await window.getByTestId('shadow-bar').getAttribute('data-index')
    await window.mouse.dblclick(strip.x, strip.y)
    await window.waitForTimeout(300)
    // 没有换句播放，卡片也还在（那条白算卡片里面，点它不关）
    expect(await window.getByTestId('shadow-bar').getAttribute('data-index')).toBe(playing)
    expect(playing).not.toBe('7')
    await expect(window.getByTestId('lookup-card')).toBeVisible()
  })

  /**
   * 卡片 fixed 定位，只会被有 transform / filter / contain 的祖先截住（截住之后 fixed 退化成相对那个祖先，
   * 而那个祖先的 overflow 又会把它裁掉——又回到"高度不够"）。祖先链上一个都不许有。
   */
  test('卡片往上的祖先没有一个会截住 fixed 定位', async ({ window }) => {
    await loadTranscript(window)
    await clickWord(window, 'graduated')
    const offenders = await window.getByTestId('lookup-float').evaluate((float) => {
      const out: string[] = []
      for (let el = float.parentElement; el; el = el.parentElement) {
        const cs = getComputedStyle(el)
        if (
          cs.transform !== 'none' ||
          cs.filter !== 'none' ||
          cs.perspective !== 'none' ||
          cs.backdropFilter !== 'none' ||
          cs.contain !== 'none' ||
          cs.containerType !== 'normal' ||
          !['auto', 'scroll-position'].includes(cs.willChange)
        ) {
          out.push(`${el.tagName}.${el.className}`)
        }
      }
      return out
    })
    expect(offenders).toEqual([])
  })

  /** 点卡片外面就关（用户原话：「点击外部无法直接关掉」）；点外面那一下本身照常生效 */
  test.describe('点卡片外面', () => {
    test('点字幕栏的空白：关；点卡片里面、那条白、小三角：不关', async ({ app, window }) => {
      await tall(app, window)
      await loadTranscript(window)
      const word = await placeSentence(window, 6, 0.2)
      await window.mouse.click(word.x, word.y)
      const card = window.getByTestId('lookup-card')
      await expect(card).toHaveAttribute('data-status', 'ready')
      // 等卡片长齐（「AI 讲解」那一行是问过设置之后才出来的）再量：不然量完它又长高，"卡片底边往上一点"点到了底下的句子
      await expect(window.getByTestId('lookup-ai')).toBeVisible()

      // 卡片里面：正文的空白处、标题上的词
      const g = await cardGeometry(window)
      // 最右边那几个像素上压着字幕栏的滚动条（浮在内容上的那种）：看着是卡片，也得算卡片，
      // 而且不许把字幕翻一页（翻了那一句就出了可视区，卡片跟着关掉）
      const scrollTop = await window.getByTestId('transcript-body').evaluate((el) => el.scrollTop)
      await window.mouse.click(g.right - 6, g.top + g.height / 2)
      await window.waitForTimeout(300)
      expect(await window.getByTestId('transcript-body').evaluate((el) => el.scrollTop)).toBe(scrollTop)
      await expect(card).toHaveCount(1)
      await window.mouse.click(g.left + g.width / 2, g.bottom - 6)
      const term = (await window.getByTestId('lookup-term').boundingBox())!
      await window.mouse.click(term.x + term.width / 2, term.y + term.height / 2)
      // 左边那条白、小三角
      await window.mouse.click(g.left - 8, g.top + 20)
      await window.mouse.click(g.arrowX, g.arrowTop + 2)
      await window.waitForTimeout(200)
      await expect(card).toHaveCount(1)

      // 卡片和那一句之间那道放小三角的缝：离三角远一点、紧挨着三角，都算卡片，不关；双击也不播放
      const playing = await window.getByTestId('shadow-bar').getAttribute('data-index')
      const gapY = (g.rowBottom + g.top) / 2
      for (const x of [g.left + 40, g.arrowX + 12]) {
        await window.mouse.click(x, gapY)
        await window.mouse.dblclick(x, gapY)
      }
      await window.waitForTimeout(300)
      await expect(card).toHaveCount(1)
      expect(await window.getByTestId('shadow-bar').getAttribute('data-index')).toBe(playing)

      // 被查那一句那一行里的空白（不在文字上、确实在字幕栏里）：关掉，也不查任何东西
      const blank = await blankIn(window, 6)
      await window.mouse.click(blank.x, blank.y)
      await expect(card).toHaveCount(0)
      await expect(window.getByTestId('lookup-hit')).toHaveCount(0)
      await window.waitForTimeout(300)
      await expect(card).toHaveCount(0)

      // 点在一句的文字上、但没点中词（两个词中间的空格）：也是点在外面
      await window.mouse.click(word.x, word.y)
      await expect(card).toHaveCount(1)
      const gap = await spaceIn(window, 6)
      await window.mouse.click(gap.x, gap.y)
      await expect(card).toHaveCount(0)
      await expect(window.getByTestId('lookup-hit')).toHaveCount(0)
    })

    test('点另一个词：卡片直接换过去，中间一帧都没有关过', async ({ app, window }) => {
      await tall(app, window)
      await loadTranscript(window)
      const word = await placeSentence(window, 6, 0.2)
      await window.mouse.click(word.x, word.y)
      await expect(window.getByTestId('lookup-card')).toHaveAttribute('data-status', 'ready')

      // 盯着：卡片只要有一次从 DOM 里消失就记下来
      await window.evaluate(() => {
        const w = window as unknown as { __cardGone: number }
        w.__cardGone = 0
        new MutationObserver(() => {
          if (!document.querySelector('[data-testid="lookup-card"]')) w.__cardGone++
        }).observe(document.body, { childList: true, subtree: true })
      })
      const other = await wordIn(window, 5, 1)
      await window.mouse.click(other.x, other.y)
      await expect(window.getByTestId('lookup-term')).toHaveText(other.word)
      await expect(window.getByTestId('lookup-card')).toHaveCount(1)
      expect(await window.evaluate(() => (window as unknown as { __cardGone: number }).__cardGone)).toBe(0)
    })

    test('点视频上的封面：卡片关了，视频照常开始播', async ({ window }) => {
      await loadTranscript(window)
      await expect(window.getByTestId('play-cover')).toBeVisible()
      await clickWord(window, 'graduated')
      await expect(window.getByTestId('lookup-card')).toHaveCount(1)

      await window.getByTestId('play-cover').click()
      await expect(window.getByTestId('lookup-card')).toHaveCount(0)
      await expect(window.getByTestId('player-status')).toHaveAttribute('data-status', 'playing')
    })

    test('点「继续」：卡片关了，跟读照常继续', async ({ window }) => {
      await loadTranscript(window)
      await clickWord(window, 'graduated')
      await expect(window.getByTestId('lookup-card')).toHaveCount(1)
      await expect(window.getByTestId('player-status')).not.toHaveAttribute('data-status', 'playing')

      await window.getByTestId('shadow-continue').click()
      await expect(window.getByTestId('lookup-card')).toHaveCount(0)
      await expect(window.getByTestId('player-status')).toHaveAttribute('data-status', 'playing')
    })

    test('点顶栏：关', async ({ window }) => {
      await loadTranscript(window)
      await clickWord(window, 'graduated')
      await expect(window.getByTestId('lookup-card')).toHaveCount(1)
      await window.getByTestId('app-brand').click()
      await expect(window.getByTestId('lookup-card')).toHaveCount(0)
    })

    test('「遮盖选项」和卡片同时开着：在浮层里点卡片不关；Esc 先关浮层；点两个之外两个都关', async ({ window }) => {
      await loadTranscript(window)
      // 查字幕栏最上面那一句：卡片在它下面，不盖住字幕头里的「遮盖选项」
      const word = await placeSentence(window, 1, 0)
      await window.mouse.click(word.x, word.y)
      await expect(window.getByTestId('lookup-card')).toHaveAttribute('data-placement', 'below')
      // 用键盘打开浮层（鼠标点「遮盖选项」本身就是点在卡片外面，卡片会先关）
      await pressByKeyboard(window, 'mask-options')
      await expect(window.getByTestId('transcript-info')).toBeVisible()
      await expect(window.getByTestId('lookup-card')).toHaveCount(1)
      await window.getByTestId('unit-count').click()
      await window.waitForTimeout(200)
      await expect(window.getByTestId('transcript-info')).toBeVisible()
      await expect(window.getByTestId('lookup-card')).toHaveCount(1)

      // 两个都开着时 Esc 先关浮层、再关卡片（原来的规矩）
      await window.keyboard.press('Escape')
      await expect(window.getByTestId('transcript-info')).toHaveCount(0)
      await expect(window.getByTestId('lookup-card')).toHaveCount(1)
      await window.keyboard.press('Escape')
      await expect(window.getByTestId('lookup-card')).toHaveCount(0)

      // 再都打开，点两个之外：两个都关
      await window.mouse.click(word.x, word.y)
      await pressByKeyboard(window, 'mask-options')
      await expect(window.getByTestId('transcript-info')).toBeVisible()
      await expect(window.getByTestId('lookup-card')).toHaveCount(1)
      await window.getByTestId('transcript-foot').click()
      await expect(window.getByTestId('transcript-info')).toHaveCount(0)
      await expect(window.getByTestId('lookup-card')).toHaveCount(0)
    })

    test.describe('没配置 AI 服务', () => {
      test.use({ llmConfigured: false })

      test('从卡片里的「去设置」打开设置，在设置里点：卡片不关', async ({ window }) => {
        await loadTranscript(window)
        await clickWord(window, 'graduated')
        await window.getByTestId('lookup-ai-settings').click()
        await expect(window.getByTestId('settings-panel')).toBeVisible()
        await window.getByTestId('settings-panel').click({ position: { x: 20, y: 20 } })
        await window.waitForTimeout(200)
        await expect(window.getByTestId('lookup-card')).toHaveCount(1)
      })

      test('点设置外面的遮罩关掉设置：卡片还在，焦点回到「去设置」', async ({ window }) => {
        await loadTranscript(window)
        await clickWord(window, 'graduated')
        await window.getByTestId('lookup-ai-settings').click()
        await expect(window.getByTestId('settings-panel')).toBeVisible()
        // 遮罩上、设置面板外面的一点（自证落点是遮罩本身）
        expect(
          await window.evaluate(() => document.elementFromPoint(8, 500)?.getAttribute('data-testid')),
        ).toBe('settings-backdrop')
        await window.mouse.click(8, 500)
        await expect(window.getByTestId('settings-panel')).toHaveCount(0)
        await window.waitForTimeout(200)
        await expect(window.getByTestId('lookup-card')).toHaveCount(1)
        await expect(window.getByTestId('lookup-ai-settings')).toBeFocused()
      })
    })

    test('搜索框上方那一张（docked）：点外面不关', async ({ window }) => {
      await loadTranscript(window)
      const input = window.getByTestId('dict-search-input')
      await input.fill('serendipity')
      await input.press('Enter')
      const card = window.getByTestId('lookup-card')
      await expect(card).toHaveAttribute('data-docked', 'true')

      // 字幕里一句的文字上、但没点中词（空格）：这一下会走到字幕栏"什么都没查成"那条路，
      // 那条路只关字幕里的卡片，不关这一张
      const space = await spaceIn(window, 1)
      await window.mouse.click(space.x, space.y)
      await window.waitForTimeout(200)
      await expect(card).toHaveCount(1)
      // 字幕栏那一行里的空白、顶栏
      const blank = await blankIn(window, 1)
      await window.mouse.click(blank.x, blank.y)
      await window.getByTestId('app-brand').click()
      await window.waitForTimeout(200)
      await expect(card).toHaveCount(1)
      await expect(card).toHaveAttribute('data-docked', 'true')
    })
  })

  /** 字幕滚动时卡片跟着那一句走；被查的词滚出字幕栏可视区就关（不然它飘在字幕栏外面，指着看不见的词） */
  test.describe('字幕滚动', () => {
    test('小幅滚动：卡片和那一句的相对位置不变；滚出可视区：关', async ({ app, window }) => {
      await tall(app, window)
      await loadTranscript(window)
      const word = await placeSentence(window, 8, 0.25)
      await window.mouse.click(word.x, word.y)
      await expect(window.getByTestId('lookup-card')).toHaveAttribute('data-status', 'ready')
      const g0 = await cardGeometry(window)
      expect(g0.placement).toBe('below')

      const body = window.getByTestId('transcript-body')
      for (const dy of [40, -70, 15]) {
        await body.evaluate((el, d) => el.scrollBy({ top: d, behavior: 'instant' }), dy)
        await frames(window)
        const g = await cardGeometry(window)
        // 那一句确实动了（阳性对照），卡片和它一起动
        expect(Math.abs(g.rowBottom - g0.rowBottom)).toBeGreaterThan(5)
        expect(g.top - g.rowBottom).toBeCloseTo(g0.top - g0.rowBottom, 0)
        expect(g.arrowX).toBeCloseTo(g0.arrowX, 0)
      }

      // 往下滚到那一句的上面去了：关
      await body.evaluate((el) => {
        const row = el.querySelectorAll('[data-testid="sentence"]')[8].getBoundingClientRect()
        el.scrollBy({ top: row.bottom - el.getBoundingClientRect().top + 10, behavior: 'instant' })
      })
      await expect(window.getByTestId('lookup-card')).toHaveCount(0)
      await expect(window.getByTestId('lookup-hit')).toHaveCount(0)
    })

    test('跟随播放把那一句滚出可视区：关', async ({ window }) => {
      await loadTranscript(window)
      const word = await placeSentence(window, 0, 0)
      await window.mouse.click(word.x, word.y)
      await expect(window.getByTestId('lookup-card')).toHaveCount(1)

      // 一句一句往后走（和视频播到下一句同一条跟随滚动），直到当前句滚出可视区、字幕跟着滚
      const body = window.getByTestId('transcript-body')
      const start = await body.evaluate((el) => el.scrollTop)
      for (let k = 0; k < 25; k++) {
        await window.keyboard.press('ArrowRight')
        if ((await body.evaluate((el) => el.scrollTop)) > start + 60) break
      }
      await frames(window)
      const firstVisible = await body.evaluate((el) => {
        const row = el.querySelectorAll('[data-testid="sentence"]')[0].getBoundingClientRect()
        return row.bottom > el.getBoundingClientRect().top
      })
      expect(firstVisible, '第一句应该已经被跟随滚动带出可视区').toBe(false)
      await expect(window.getByTestId('lookup-card')).toHaveCount(0)
    })

    test('窗口缩放：按挑定的那一边重摆，宽度跟着字幕栏', async ({ app, window }) => {
      await tall(app, window)
      await loadTranscript(window)
      const word = await placeSentence(window, 6, 0.1)
      await window.mouse.click(word.x, word.y)
      await expect(window.getByTestId('lookup-card')).toHaveAttribute('data-placement', 'below')

      await resize(app, window, 1200, 940)
      const g = await cardGeometry(window)
      const body = (await window.getByTestId('transcript-body').boundingBox())!
      expect(g.placement).toBe('below')
      expect(g.top - g.rowBottom).toBeGreaterThanOrEqual(0)
      expect(g.top - g.rowBottom).toBeLessThan(16)
      expect(g.bottom).toBeLessThanOrEqual(g.winHeight - 15)
      // 卡片右边和字幕栏的可视区右边对齐（不含滚动条），左边让出那条 16px 的白
      const clientRight = await window.getByTestId('transcript-body').evaluate((el) => el.getBoundingClientRect().left + el.clientLeft + el.clientWidth)
      expect(g.right).toBeCloseTo(clientRight, 0)
      expect(g.left).toBeCloseTo(body.x + 16, 0)
    })
  })

  /** 看得出是浮着的（用户原话：「看不出来是悬浮的」）：投影 + 指向被查的词的小三角 */
  test.describe('外观', () => {
    test('有投影；小三角在卡片顶边、尖朝上，横向对准被查的词的中点', async ({ app, window }) => {
      await tall(app, window)
      await loadTranscript(window)
      await placeSentence(window, 6, 0.2)
      const word = await wordIn(window, 6, 1)
      await window.mouse.click(word.x, word.y)
      await expect(window.getByTestId('lookup-card')).toHaveAttribute('data-placement', 'below')

      const shadow = await window.getByTestId('lookup-card').evaluate((el) => getComputedStyle(el).boxShadow)
      expect(shadow).not.toBe('none')
      // 两层
      expect(shadow.split(/,(?![^(]*\))/)).toHaveLength(2)

      const g = await cardGeometry(window)
      expect(Math.abs(g.arrowX - g.hitX), `三角 ${g.arrowX}，词 ${g.hitX}`).toBeLessThan(3)
      // 尖朝上：伸出卡片顶边，不碰那一句
      expect(g.arrowTop).toBeLessThan(g.top - 4)
      expect(g.arrowTop).toBeGreaterThanOrEqual(g.rowBottom)
      expect(g.arrowBottom).toBeGreaterThan(g.top)
      // 和卡片边框连成一体：两条边是墨线，里面白
      const arrow = window.getByTestId('lookup-arrow')
      expect(
        await arrow.evaluate((el) => {
          const cs = getComputedStyle(el)
          return [cs.borderTopColor, cs.borderLeftColor, cs.backgroundColor]
        }),
      ).toEqual(['rgb(18, 18, 18)', 'rgb(18, 18, 18)', 'rgb(255, 255, 255)'])
      // 三角正上方就是被查的那一句
      expect(
        await window.evaluate(
          ([x, y]) => (document.elementFromPoint(x, y)?.closest('[data-testid="sentence"]') as HTMLElement | null)?.dataset.index,
          [g.arrowX, g.rowBottom - 4],
        ),
      ).toBe('6')
    })

    test('卡片在上方：小三角在底边、尖朝下，对准被查的词', async ({ window }) => {
      await loadTranscript(window)
      await placeSentence(window, 10, 'bottom')
      const word = await wordIn(window, 10, 1)
      await window.mouse.click(word.x, word.y)
      await expect(window.getByTestId('lookup-card')).toHaveAttribute('data-placement', 'above')

      const g = await cardGeometry(window)
      expect(Math.abs(g.arrowX - g.hitX), `三角 ${g.arrowX}，词 ${g.hitX}`).toBeLessThan(3)
      expect(g.arrowBottom).toBeGreaterThan(g.bottom + 4)
      expect(g.arrowBottom).toBeLessThanOrEqual(g.rowTop)
      expect(g.arrowTop).toBeLessThan(g.bottom)
      expect(
        await window.getByTestId('lookup-arrow').evaluate((el) => {
          const cs = getComputedStyle(el)
          return [cs.borderBottomColor, cs.borderRightColor, cs.borderTopColor]
        }),
      ).toEqual(['rgb(18, 18, 18)', 'rgb(18, 18, 18)', 'rgba(0, 0, 0, 0)'])
    })

    test('词贴着栏边时三角夹在卡片里面；整句时对准句首附近', async ({ app, window }) => {
      await tall(app, window)
      await loadTranscript(window)
      // 每一句的第一个词：离栏边很近
      const first = await placeSentence(window, 6, 0.2)
      await window.mouse.click(first.x, first.y)
      let g = await cardGeometry(window)
      expect(g.arrowX).toBeGreaterThanOrEqual(g.left + 12)
      expect(g.arrowX).toBeLessThan(g.left + 40)
      await window.getByTestId('lookup-close').click()

      // 整句：从第一个词拖到最后一个词
      const ends = await window.getByTestId('sentence').nth(6).evaluate((row) => {
        const text = row.querySelector('[data-testid="sentence-text"]')!
        const node = document.createTreeWalker(text, NodeFilter.SHOW_TEXT).nextNode()!
        const words = [...(node.textContent ?? '').matchAll(/[\p{L}\p{N}']+/gu)]
        const at = (m: RegExpMatchArray) => {
          const range = document.createRange()
          range.setStart(node, m.index!)
          range.setEnd(node, m.index! + m[0].length)
          const rects = range.getClientRects()
          const r = rects[rects.length - 1]
          return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
        }
        return [at(words[0]), at(words[words.length - 1])]
      })
      await window.mouse.move(ends[0].x, ends[0].y)
      await window.mouse.down()
      await window.mouse.move(ends[1].x, ends[1].y, { steps: 6 })
      await window.mouse.up()
      await expect(window.getByTestId('lookup-kind')).toHaveText('句子')
      g = await cardGeometry(window)
      expect(g.arrowX).toBeGreaterThanOrEqual(g.left + 12)
      expect(g.arrowX).toBeLessThan(g.left + 60)
    })

    test('「播放选项」「遮盖选项」两个小浮层用同一个投影', async ({ window }) => {
      await loadTranscript(window)
      await clickWord(window, 'graduated')
      const cardShadow = await window.getByTestId('lookup-card').evaluate((el) => getComputedStyle(el).boxShadow)
      await window.getByTestId('lookup-close').click()

      await openTranscriptInfo(window)
      expect(await window.getByTestId('transcript-info').evaluate((el) => getComputedStyle(el).boxShadow)).toBe(cardShadow)
      await closeTranscriptInfo(window)

      await window.getByTestId('play-options-toggle').click()
      await expect(window.getByTestId('play-options')).toBeVisible()
      expect(await window.getByTestId('play-options').evaluate((el) => getComputedStyle(el).boxShadow)).toBe(cardShadow)
      // 小浮层不加三角
      await expect(window.locator('.ep-options [data-testid="lookup-arrow"], .ep-options .ep-lookup-arrow')).toHaveCount(0)
    })
  })

  /** 卡片浮在窗口这一层，但 DOM 上仍在那一句后面：键盘和读屏和以前一样 */
  test('Tab：那一句的重播 → 卡片里的控件 → 下一句；Esc 关掉，焦点留在原处', async ({ window }) => {
    await loadTranscript(window)
    await placeSentence(window, 3, 0.1)
    const word = await wordIn(window, 3, 1)
    await window.mouse.click(word.x, word.y)
    const card = window.getByTestId('lookup-card')
    await expect(card).toHaveAttribute('data-status', 'ready')
    await expect(card).toHaveAttribute('role', 'dialog')
    await expect(card).toHaveAttribute('aria-label', `${word.word} 的词典释义`)

    const replay = window.getByTestId('sentence').nth(3).getByTestId('sentence-replay')
    await replay.focus()
    const where = () =>
      window.evaluate(() => {
        const el = document.activeElement as HTMLElement | null
        if (el?.closest('[data-testid="lookup-card"]')) return `card:${el.dataset.testid ?? el.getAttribute('aria-label')}`
        const row = el?.closest<HTMLElement>('[data-testid="sentence"]')
        return row ? `row${row.dataset.index}:${el!.dataset.testid}` : (el?.tagName ?? '')
      })

    const seen: string[] = []
    for (let k = 0; k < 12; k++) {
      await window.keyboard.press('Tab')
      const at = await where()
      seen.push(at)
      if (!at.startsWith('card:')) break
    }
    expect(seen[0]).toMatch(/^card:/)
    expect(seen).toContain('card:lookup-close')
    expect(seen).toContain('card:lookup-save')
    expect(seen[seen.length - 1]).toBe('row4:sentence-replay')
    // Tab 着走一圈，字幕没被焦点带着滚走、卡片也还在
    await expect(card).toHaveCount(1)

    // 焦点在卡片里按 Esc：关掉。卡片没了，焦点也就不在任何控件上（和以前一样，不另外挪焦点）
    await window.keyboard.press('Shift+Tab')
    expect(await where()).toMatch(/^card:/)
    await window.keyboard.press('Escape')
    await expect(card).toHaveCount(0)
    expect(await where()).toBe('BODY')

    // 焦点在那一句的重播上（用键盘走到的）按 Esc：关掉，焦点还在那个按钮上
    await window.mouse.click(word.x, word.y)
    await expect(card).toHaveCount(1)
    await replay.focus()
    await window.keyboard.press('Tab')
    await window.keyboard.press('Shift+Tab')
    expect(await where()).toBe('row3:sentence-replay')
    await window.keyboard.press('Escape')
    await expect(card).toHaveCount(0)
    expect(await where()).toBe('row3:sentence-replay')
  })
})

test.describe('查词 · 与播放的关系', () => {
  test('划词时不触发回切——选中一个词，视频不能自己跳走', async ({ window }) => {
    await loadTranscript(window)
    // 先关掉跟随播放：自动滚动会让文字一直在动，双击选不稳。
    // 这测的是"划词不回切"，不是滚动，所以把滚动这个变量去掉。
    await openTranscriptInfo(window)
    await window.getByTestId('follow-toggle').click()
    await expect(window.getByTestId('follow-toggle')).toHaveAttribute('data-on', 'false')
    await closeTranscriptInfo(window)

    await window.getByTestId('shadow-continue').click()
    await window.waitForTimeout(400)

    const before = await positionMs(window)
    await selectFirstWord(window, 3)
    const after = await positionMs(window)
    await expect(window.getByTestId('shadow-bar')).toHaveAttribute('data-index', '0')

    // 第 3 句起点在 10 秒开外，真回切了这里会是个很大的负跳变
    expect(after).toBeGreaterThanOrEqual(before - 500)
  })
})

test.describe('查词 · 第一片之前断了一次', () => {
  /*
    流式替身的 `flaky` = **第一次一片都不发就抛 LLM_NETWORK，第二次正常**。
    验的是 #28 那条：短重试只在**首片之前**发生（§6.6）。
    出过字之后再断是另一回事（不重试，半截留在屏幕上），那条在单测里。
  */
  test.use({ fakeLlm: 'flaky' })

  test('首片之前断了一次 → 自动重试一次，用户只看到讲解正常出来', async ({
    window,
    userDataDir,
  }) => {
    await loadTranscript(window)
    await selectFirstWord(window)
    await aiExplain(window)

    // 用户这一侧**什么都不用做**：没有错误块，讲解照常到齐
    await expect(window.getByTestId('lookup-error')).toHaveCount(0)
    await expectShownTextIsStored(window, userDataDir)
  })
})

test.describe('查词 · 模型一个字都没产出', () => {
  // 流式替身的 `bad` = 一片都不发，然后正常结束（§6.2 的第一条约定）
  test.use({ fakeLlm: 'bad' })

  test('一个字都没有 → 报错而不是一块空白讲解，而且不许入库', async ({
    window,
    userDataDir,
  }) => {
    await loadTranscript(window)
    await selectFirstWord(window)
    await aiExplain(window, 'error')

    // ⚠️ 卡片本身**不是**错误态：词典那一块照常在（§5.5 / §5.3e ⑤）
    await expect(window.getByTestId('lookup-card')).toHaveAttribute('data-status', 'ready')
    await expect(window.getByTestId('dict-block')).toBeVisible()

    // 错误码留在 data-code 上，屏幕上不印给用户看
    await expect(window.getByTestId('lookup-error')).toHaveAttribute('data-code', 'LLM_BAD_OUTPUT')
    await expect(window.getByTestId('explain-text')).toHaveCount(0)
    // 这一类**值得重试**（下一次模型可能就正常了），所以给「重试」
    await expect(window.getByTestId('lookup-retry')).toBeVisible()

    /*
      ⚠️ 空讲解一旦进了缓存就会一直命中，表现是"这个词的讲解永远是空白"，
      再点也没用、而且不报错（§6.5）。所以这里要正面验"一行都没写"。
    */
    expect(explainRows(userDataDir)).toHaveLength(0)
  })
})

test.describe('查词 · key 不对', () => {
  test.use({ fakeLlm: 'auth' })

  test('key 被拒绝时提示去设置页，而不是笼统的"出错了"', async ({ window, userDataDir }) => {
    await loadTranscript(window)
    await selectFirstWord(window)
    await aiExplain(window, 'error')

    await expect(window.getByTestId('lookup-error')).toHaveAttribute('data-code', 'LLM_AUTH')
    await expect(window.getByTestId('lookup-error')).toContainText('设置')
    /*
      真正的错误仍然是红的（v2.1-M4-3，截断改成浅黄提醒之后的阳性对照）：
      把"提醒"判据写宽了、所有错误都变黄的话，这条会红。--bad = #b3261e。
      长相是出错说明的统一样子（设计稿 Errors）：没有底色块和左侧色条，按钮是规范里的次要按钮。
    */
    await expect(window.getByTestId('lookup-error')).toHaveAttribute('data-tone', 'bad')
    await expect(window.getByTestId('lookup-error-title')).toHaveCSS('color', 'rgb(179, 38, 30)')
    await expect(window.getByTestId('lookup-error')).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
    await expect(window.getByTestId('lookup-error')).toHaveCSS('border-left-width', '0px')
    await expect(window.getByTestId('lookup-open-settings')).toHaveCSS('height', '32px')
    await expect(window.getByTestId('lookup-open-settings')).toHaveCSS('border-top-color', 'rgb(18, 18, 18)')
    /*
      key 被拒是**配置**问题，不是偶发：同一把 key 再试还是会被拒。
      所以给「打开设置」而不是「重试」—— 给重试等于让人白点。
    */
    await expect(window.getByTestId('lookup-open-settings')).toBeVisible()
    await expect(window.getByTestId('lookup-retry')).toHaveCount(0)
    // 词典那一块仍在（§5.5），失败的只是讲解
    await expect(window.getByTestId('dict-block')).toBeVisible()
    expect(explainRows(userDataDir)).toHaveLength(0)
  })
})

test.describe('查词 · 词典不可达', () => {
  /*
    ⚠️ 这里改用 `dictPath` 指向一个不存在的文件（v2.1-M3-4）。
    原来用的是 `fakeDict: 'none'`，而那个开关管的是 `createDictionarySource`
    ——**M2-3 之后它只喂 AI 卡片那份音标和在线音频，喂不到词典块**。
    AI 卡片没了之后，`fakeDict: 'none'` 在这张卡片上什么都不改：
    词典块照样从真 `dict.db` 查出内容来，这条用例就不再是"词典不可达"了。
  */
  test.use({ dictPath: '/nowhere-at-all/dict.db' })

  /**
   * ⚠️ 这条用例的断言在 M3-4 变了，原因值得写下来：
   * 原来验的是「词典未收录音标」那一行（`lookup-no-ipa`），而那一行当时是
   * **AI 卡片**画出来的（`CardBody` 的 PronLine 读 `card.pronunciation`）。
   * 现在卡片上只有词典那一份，词典整个不可达时连那一行都不该有——
   * 该出现的是「可以让 AI 解释一下」这个**正常的下一步**（§5.3a）。
   * （`lookup-no-ipa` 本身还活着：真词典里有词条但没音标时照样显示，
   * 见 DictOnlyBody → PronLine；`lookup-live.spec.ts` 里有一条跑在真词典上。）
   */
  test('词典整个不可达时：给引导不给错误，讲解照常给出', async ({ window, userDataDir }) => {
    await loadTranscript(window)
    await selectFirstWord(window)
    await aiExplain(window)

    await expect(window.getByTestId('lookup-card')).toHaveAttribute('data-status', 'ready')
    await expect(window.getByTestId('dict-miss')).toContainText('可以让 AI 解释一下')
    await expect(window.getByTestId('lookup-ipa')).toHaveCount(0)
    // 查不到的词照样能听发音——朗读不依赖词典（§5.4）
    await expect(window.getByTestId('speak')).toBeVisible()
    await expectShownTextIsStored(window, userDataDir)
  })
})

/**
 * 讲解缓存是本地数据，读它不该依赖任何外部服务。
 * 之前 IPC 里先建 provider 再查库，于是 key 过期或换了台机器的人，
 * 连自己已经生成过的讲解都打不开，报的还是 NO_LLM_KEY
 * （`ExplainDeps.createProvider` 传工厂而不是实例，就是为了这件事）。
 *
 * 用两次启动来验：第一次配好供应商生成一篇，第二次把供应商整个拿掉再打开。
 */
test.describe('查词 · 没配供应商时', () => {
  test('已经生成过的讲解照样打得开，没生成过的才提示去配 key', async ({
    window,
    userDataDir,
  }) => {
    await loadTranscript(window)
    const term = await selectFirstWord(window)
    await aiExplain(window)
    expect(explainRows(userDataDir)).toHaveLength(1)

    // 阳性对照的那一半：屏幕上这一篇只可能来自库里（见 stampStoredText）
    stampStoredText(userDataDir, '【库里那一篇】没有 key 也该看得到我。')

    // 第二个实例：同一个 userData，但供应商全部拿掉
    const env: Record<string, string> = Object.fromEntries(
      Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined),
    )
    for (const k of [
      'SHADOW_FAKE_LLM',
      'SHADOW_LLM_PROVIDER',
      'SHADOW_LLM_BASE_URL',
      'SHADOW_LLM_MODEL',
      'SHADOW_LLM_API_KEY',
      'ANTHROPIC_API_KEY',
      'OPENAI_API_KEY',
    ]) {
      delete env[k]
    }
    Object.assign(env, {
      SHADOW_USER_DATA: userDataDir,
      SHADOW_FAKE_PLAYER: '1',
      SHADOW_FAKE_DICT: '1',
      SHADOW_FIXTURE_CAPTIONS: CAPTIONS_FIXTURE,
      NODE_ENV: 'test',
    })

    const app2 = await _electron.launch({ args: [E2E_ROOT], cwd: E2E_ROOT, env })
    try {
      const w2 = await app2.firstWindow()
      await w2.waitForLoadState('domcontentloaded')
      await loadTranscript(w2)

      // 已经生成过的：照常显示库里那一篇，一次都不碰供应商
      const t2 = await selectFirstWord(w2)
      expect(t2).toBe(term)
      await aiExplain(w2)
      await expect(w2.getByTestId('explain-text')).toHaveText('【库里那一篇】没有 key 也该看得到我。')
      await expect(w2.getByTestId('lookup-error')).toHaveCount(0)

      // 没生成过的：这时候才该提示去配 key
      await w2.getByTestId('lookup-close').click()
      await selectFirstWord(w2, 5)
      await aiExplain(w2, 'error')
      await expect(w2.getByTestId('lookup-error')).toHaveAttribute('data-code', 'NO_LLM_KEY')
    } finally {
      await app2.close()
    }
  })
})

/**
 * 词典优先（v2.1-M2-3，TDD §5.3 / §5.5）。
 *
 * 这一组和上面所有组的区别：**它们验 AI 那一半，这一组验词典那一半。**
 * 词典这条路**不碰 LLM、不碰网络、不要 key**，所以它必须在"什么都没配"的
 * 情况下照样完整可用——§5.5 把这件事写成了硬要求。
 *
 * ⚠️ 这一组**不设 SHADOW_FAKE_DICT**，走的是仓库里那份真 `dict.db`。
 * 替身给的是固定音标、没有释义，验不到"词典真的查得出中文释义"这件事。
 */
test.describe('查词 · 词典优先', () => {
  test.use({ fixtureCaptions: PUNCTUATED_CAPTIONS_FIXTURE, fakeDict: null })

  test('划词立刻出词典释义，不需要点任何 AI 按钮', { tag: '@smoke' }, async ({ window }) => {
    await loadTranscript(window)

    await selectText(window, 'college')

    const card = window.getByTestId('lookup-card')
    await expect(card).toHaveAttribute('data-status', 'ready')
    // 标题和类型在还没有 AI 卡片时也要有
    await expect(window.getByTestId('lookup-term')).toHaveText('college')
    await expect(window.getByTestId('lookup-kind')).toHaveText('单词')

    // 词典那一块：真的中文释义，来自真 dict.db
    await expect(window.getByTestId('dict-block')).toHaveAttribute('data-step', 'exact')
    await expect(window.getByTestId('dict-translation').first()).toContainText('学院')
    // 原样命中时不再印一遍词头：它和卡片标题一模一样
    await expect(window.getByTestId('dict-word')).toHaveCount(0)

    // 音标也来自本地词典
    await expect(window.getByTestId('lookup-pron')).toHaveAttribute('data-source', 'ECDICT')
    // ⚠️ 这时候**不该**出现「AI 生成」那句话 —— 这张卡还没有 AI 讲解
    await expect(window.getByTestId('ai-generated')).toHaveCount(0)

    await shoot(window, 'dict-first-card')
  })

  /** 词形还原那一步在真机上也要通：语料里是变形，库里只有原型 */
  test('变形的词靠词形还原查到原型', async ({ window }) => {
    await loadTranscript(window)
    await selectText(window, 'stories')

    await expect(window.getByTestId('lookup-card')).toHaveAttribute('data-status', 'ready')
    /*
      ⚠️ 词形还原命中时**整行音标都不显示**，连"词典未收录音标"都不印。
      那句话会说谎：不是词典没有 stories 的音标，是我们**故意不给 story 的**
      （给了就会被照着读出来）。M2-5 的离线朗读会把它补上。
    */
    await expect(window.getByTestId('lookup-pron')).toHaveCount(0)
    await expect(window.getByTestId('lookup-no-ipa')).toHaveCount(0)

    // stories 本身不是词条，靠还原到 story。
    // ⚠️ 词头要说清"你查的是 stories，这是 story 的释义"，否则用户以为自己选错了字
    await expect(window.getByTestId('dict-block')).toHaveAttribute('data-step', 'lemma')
    await expect(window.getByTestId('dict-word').first()).toHaveText('stories → story')
  })

  /** 句首大写那一级：语料里是 Today，库里存的是 today */
  test('句首大写的词靠四种大小写查到', async ({ window }) => {
    await loadTranscript(window)
    await selectText(window, 'Today')

    await expect(window.getByTestId('lookup-card')).toHaveAttribute('data-status', 'ready')
    await expect(window.getByTestId('dict-block')).toHaveAttribute('data-step', 'case')
    await expect(window.getByTestId('dict-translation').first()).toContainText('今天')
    // 阳性对照：大小写命中时音标**照常显示**（命中的还是你查的那个词）
    await expect(window.getByTestId('lookup-ipa')).toBeVisible()
    await expect(window.getByTestId('lookup-pron')).toHaveAttribute('data-source', 'ECDICT')
    // 只差一个首字母，不印词头（在标题「Today」下面再写一行「today」什么也没说明）
    await expect(window.getByTestId('dict-word')).toHaveCount(0)
  })

  /**
   * ⚠️⚠️ **界面上不许出现字面的 `\n`**（Xixi 2026-11-04 点名要的）。
   *
   * ECDICT 的释义用**字面的反斜杠 + n 两个字符**分行，不是换行符
   * （§5.1a 早就记过，但只记在 CSV 解析那一层）。界面原样打印的话，
   * `trust` 会显示成一整行、中间带着看得见的 `\n`。
   * 2026-11-04 实测 **19,882 / 60,916 条释义含它（32.6%），最多 7 行**
   * ——三成多的词都长这样，不是个别词的问题。
   */
  test('多行释义按行显示，界面上一个字面 \\n 都没有', async ({ window }) => {
    await loadTranscript(window)
    await selectText(window, 'trust')
    await expect(window.getByTestId('lookup-card')).toHaveAttribute('data-status', 'ready')

    // trust 有 5 行释义（n. / a. / vt. / vi. / [计]）
    await expect(window.getByTestId('dict-translation-line')).toHaveCount(5)

    // 整张卡片的文字里不许有字面的反斜杠 n
    const text = (await window.getByTestId('lookup-card').textContent()) ?? ''
    expect(text.length).toBeGreaterThan(0)
    expect(text, '界面上出现了字面的 \\n，释义没有按行切开').not.toContain(String.raw`\n`)

    await shoot(window, 'dict-multiline')
  })

  /**
   * ⚠️⚠️ 「它也可能是某个词的变形」（§5.3e）。
   *
   * `saw` 本身是词条（锯子），第 ① 步原样就命中并返回了，**词形还原那一步
   * 根本走不到**——于是"它是 see 的过去式"整个丢掉。实测这类高频词形
   * 有 6,421 个：saw / left / found / rose / means / lay / fell / wound / bore。
   *
   * ECDICT 自己的末行会说"see的过去式"，但**不说 see 是什么意思**，
   * 而那正是学习者要的那一句——所以这一块给的是 **see 自己的释义**。
   */
  test('saw：主释义给锯子，下面给出「也可能是 see 的过去式」+ see 的释义', async ({ window }) => {
    await loadTranscript(window)
    // 字幕里没有 saw，用搜索框查 —— 这也顺带验了搜索框走的是同一条路
    await window.getByTestId('dict-search-input').fill('saw')
    await window.getByTestId('dict-search-input').press('Enter')
    await expect(window.getByTestId('lookup-card')).toHaveAttribute('data-status', 'ready')

    // 主答案还是用户查的那个词（词头和标题一样，所以不重复印）
    await expect(window.getByTestId('lookup-term')).toHaveText('saw')
    await expect(window.getByTestId('dict-translation').first()).toContainText('锯')

    const also = window.getByTestId('dict-also')
    await expect(also).toBeVisible()
    // 类型是中文名，绝不能把 ECDICT 的原始键（p）打到界面上
    await expect(window.getByTestId('dict-also-head')).toHaveText('也可能是 see 的过去式')
    // 这一块的价值：see 自己的释义
    await expect(window.getByTestId('dict-also-line').first()).toContainText('看见')

    await shoot(window, 'dict-saw')
  })

  /**
   * ⚠️ 弯撇号（U+2019）的词，音标也要正常显示。
   *
   * 库里存的是直撇号 `it's`，而补标点那一步是 LLM 生成的文本、用哪种撇号
   * 由它决定。两边字符串不归一的话，"命中的是不是你查的那个词"会判成**不是**，
   * 于是音标被当成"别人的音标"藏掉——查得到词却没有音标，而且看不出为什么。
   */
  test('弯撇号的词：查得到，音标也照常显示', async ({ window }) => {
    await loadTranscript(window)
    await window.getByTestId('dict-search-input').fill('it’s')
    await window.getByTestId('dict-search-input').press('Enter')
    await expect(window.getByTestId('lookup-card')).toHaveAttribute('data-status', 'ready')

    await expect(window.getByTestId('dict-block')).toHaveAttribute('data-step', 'exact')
    await expect(window.getByTestId('lookup-ipa')).toBeVisible()
    await expect(window.getByTestId('lookup-pron')).toHaveAttribute('data-source', 'ECDICT')
  })

  /** 词形还原自己命中时不许再给 also —— entries 里已经是原型的词条了，重复 */
  test('词形还原命中时不出现「也可能是」那一块', async ({ window }) => {
    await loadTranscript(window)
    await selectText(window, 'stories')
    await expect(window.getByTestId('dict-block')).toHaveAttribute('data-step', 'lemma')
    await expect(window.getByTestId('dict-also')).toHaveCount(0)
  })

  test('搜索框：字幕里没有的词也能查，结果就在同一张卡片里', async ({ window }) => {
    await loadTranscript(window)
    const input = window.getByTestId('dict-search-input')

    // 它在字幕栏最底下、提示小字的下面，是一条只有底线的输入框，没有按钮
    const foot = (await window.getByTestId('transcript-foot').boundingBox())!
    const box = (await input.boundingBox())!
    expect(box.y).toBeGreaterThanOrEqual(foot.y + foot.height - 1)
    const col = (await window.getByTestId('transcript-col').boundingBox())!
    expect(col.y + col.height - (box.y + box.height)).toBeLessThan(40)
    expect(
      await input.evaluate((el) => {
        const cs = getComputedStyle(el)
        return [cs.borderTopWidth, cs.borderLeftWidth, cs.borderRightWidth, cs.borderBottomWidth]
      }),
    ).toEqual(['0px', '0px', '0px', '1px'])
    await expect(window.locator('[data-testid="dict-search"] button')).toHaveCount(0)

    // 空输入回车：什么都不发生
    await input.press('Enter')
    await expect(window.getByTestId('lookup-card')).toHaveCount(0)

    await input.fill('serendipity')
    await input.press('Enter')

    const card = window.getByTestId('lookup-card')
    await expect(card).toHaveAttribute('data-status', 'ready')
    await expect(window.getByTestId('lookup-term')).toHaveText('serendipity')
    await expect(window.getByTestId('dict-translation').first()).not.toBeEmpty()
    // 结果用的是同一张卡片，显示在输入框**上方**（不贴在任何一句下面）
    await expect(card).toHaveAttribute('data-docked', 'true')
    const cardBox = (await card.boundingBox())!
    const after = (await input.boundingBox())!
    expect(cardBox.y + cardBox.height).toBeLessThanOrEqual(after.y + 1)
    await expect(window.getByTestId('lookup-hit')).toHaveCount(0)
    // 搜索框里的词不来自任何一句字幕，所以不该显示「原句」
    await expect(window.getByTestId('lookup-context')).toHaveCount(0)
  })

  /**
   * 朗读（v2.1-M2-5，§5.4）。
   *
   * ⚠️ **验的是"调用发生了、文本对不对"，不是好不好听**（§2.4：听感断言验不到）。
   * `speechSynthesis` 在这里被换成一个记录调用的替身——既不真出声，
   * 也不依赖 CI 机器上装了哪些语音。
   */
  test.describe('朗读', () => {
    test.beforeEach(async ({ window }) => {
      await window.addInitScript(() => {
        const spoken: Array<{ text: string }> = []
        ;(globalThis as unknown as { __spoken: typeof spoken }).__spoken = spoken
        const fake = {
          getVoices: () => [{ lang: 'en-US', name: 'Fake US' }],
          speak: (u: { text: string; onend?: () => void }) => {
            spoken.push({ text: u.text })
            // 立刻结束，免得兜底定时器把这次算成"卡住了"
            setTimeout(() => u.onend?.(), 0)
          },
          cancel: () => {},
          addEventListener: () => {},
          removeEventListener: () => {},
        }
        Object.defineProperty(globalThis, 'speechSynthesis', { value: fake, configurable: true })
        // 连 utterance 构造函数一起换掉：真的那个不接受假的 voice 对象
        class FakeUtterance {
          text: string
          lang = ''
          voice: unknown = null
          onend: (() => void) | null = null
          onerror: (() => void) | null = null
          constructor(text: string) {
            this.text = text
          }
        }
        Object.defineProperty(globalThis, 'SpeechSynthesisUtterance', {
          value: FakeUtterance,
          configurable: true,
        })
      })
      await window.reload()
      await expect(window.locator('[data-ready="true"]')).toHaveCount(1)
    })

    const spoken = (page: import('@playwright/test').Page) =>
      page.evaluate(() => (globalThis as unknown as { __spoken: Array<{ text: string }> }).__spoken)

    /** ⚠️ 读的是**你选中的那个词**，不是词典命中的那个 */
    test('词形还原命中时读的是 stories，不是 story', async ({ window }) => {
      await loadTranscript(window)
      await selectText(window, 'stories')
      await window.getByTestId('speak').click()

      expect((await spoken(window)).map((s) => s.text)).toEqual(['stories'])
    })

    test('缩写读原样 gonna，不读展开式', async ({ window }) => {
      await loadTranscript(window)
      await window.getByTestId('dict-search-input').fill('gonna')
      await window.getByTestId('dict-search-input').press('Enter')
      await window.getByTestId('speak').click()

      expect((await spoken(window)).map((s) => s.text)).toEqual(['gonna'])
    })

    /** 朗读不依赖词典，所以查不到的词照样能听 */
    test('词典里查不到的词也能朗读', async ({ window }) => {
      await loadTranscript(window)
      await selectText(window, "else's")
      await expect(window.getByTestId('dict-miss')).toBeVisible()
      await window.getByTestId('speak').click()

      expect((await spoken(window)).map((s) => s.text)).toEqual(["else's"])
    })

    test('整句也能朗读', async ({ window }) => {
      await loadTranscript(window)
      await selectText(window, 'I never graduated from college.')
      await window.getByTestId('speak').click()

      expect((await spoken(window)).map((s) => s.text)).toEqual(['I never graduated from college.'])
    })

    /**
     * 单词这条路上的弯撇号**在 dict-service 里就归一了**（M2-4 那次修的），
     * 所以这条验的是端到端的结果，不是 `speechText` 本身。
     * `speechText` 真正兜住的是下面那条（走不到 dict-service 归一的路径）。
     */
    test('弯撇号的词读出来是直撇号形式', async ({ window }) => {
      await loadTranscript(window)
      await window.getByTestId('dict-search-input').fill('it’s')
      await window.getByTestId('dict-search-input').press('Enter')
      await window.getByTestId('speak').click()

      expect((await spoken(window)).map((s) => s.text)).toEqual(["it's"])
    })

    /**
     * ⚠️ 这条才是 `speechText` 的归一真正起作用的地方。
     *
     * 词组 / 整句的朗读读的是 `pending.term`——**用户选中的原样文本**，
     * 它没经过 dict-service 的归一。不在朗读这一层再归一一次的话，
     * 合成器会把 U+2019 读成 "right single quotation mark"。
     * （破坏验证 ⑦ 发现的：去掉 speechText 的归一之后，上面那条照样绿。）
     */
    test('词组里的弯撇号也要归一（这条路不经过 dict-service）', async ({ window }) => {
      await loadTranscript(window)
      await window.getByTestId('dict-search-input').fill('it’s fine')
      await window.getByTestId('dict-search-input').press('Enter')
      await expect(window.getByTestId('dict-miss')).toBeVisible()
      await window.getByTestId('speak').click()

      expect((await spoken(window)).map((s) => s.text)).toEqual(["it's fine"])
    })

    /**
     * ① 设置页**没有**在线真人发音开关（v2.1-M7-5e，ADR-8）。
     *
     * M2-5 ~ M7-5d 这里有一个「开启在线真人发音」开关，而它**一条 e2e 都没有**——
     * 删掉之后要有人盯着它别被加回来。连 preload 一起看：界面上没有按钮、
     * 但 `window.api` 上还留着那三个口子，等于把那条路虚掩着。
     */
    test('设置页没有在线真人发音开关，preload 上也没有那三个口子', async ({ window }) => {
      await window.getByTestId('settings-open').click()
      const audio = window.getByTestId('audio-settings')
      await expect(audio).toBeVisible()
      // 阳性对照：「朗读语音」这一行还在，说的是系统自带的语音
      await expect(audio).toContainText('系统自带的英语语音')

      await expect(window.getByTestId('online-audio-enabled')).toHaveCount(0)
      await expect(window.getByTestId('settings-panel')).not.toContainText('在线真人发音')
      await expect(window.getByTestId('settings-panel')).not.toContainText('真人发音')

      const leftovers = await window.evaluate(() => {
        const api = (globalThis as unknown as { api: Record<string, unknown> }).api
        // 阳性对照：api 本身拿得到（不然下面那个"一个都没有"是空验）
        if (typeof api?.dictLookup !== 'function') return ['（window.api.dictLookup 都没有）']
        return ['dictAudio', 'getOnlineAudio', 'setOnlineAudio'].filter((k) => k in api)
      })
      expect(leftovers).toEqual([])
    })

    /**
     * ② 查词点 🔊 走系统朗读，**主进程一次都不请求 dictionaryapi.dev**（v2.1-M7-5e）。
     *
     * ## 怎么数，而且一个字节都不出境（协作规则 2）
     *
     * 在主进程里把 `globalThis.fetch` 换成替身：发往 `dictionaryapi.dev` 的**只记一笔、
     * 当场回一个假 404**，根本不往外发；别的地址照常放行。主进程的代码写的是裸 `fetch(...)`，
     * 调用时才去找全局的那个，所以换掉之后它们拿到的就是替身。
     *
     * ⚠️ **哨兵在前**：先在主进程里自己调一次 `fetch('https://api.dictionaryapi.dev/__sentinel__')`，
     * 计数必须变成 1——证明替身真的接管了主进程用的那个 fetch。哨兵不过，用例在这里就停，
     * 走不到查词（破坏验证 K4 证的就是这一点）。
     *
     * 渲染进程那边另外数一遍请求（Playwright 的 request 事件），也带哨兵：
     * 去连 `http://localhost:1/`（CSP 的 connect-src 放行 localhost，端口 1 没人听，连不上、不出本机）。
     */
    test('点 🔊 走系统朗读，主进程和渲染进程都不请求 dictionaryapi.dev', async ({ app, window }) => {
      await app.evaluate(() => {
        const g = globalThis as unknown as {
          fetch: typeof fetch
          __dictHits?: string[]
          __realFetch?: typeof fetch
        }
        g.__dictHits = []
        g.__realFetch = g.fetch
        g.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
          // Request 有 .url；URL 对象转字符串就是 href（这个文件里 `URL` 被视频地址常量占了，不用 instanceof）
          const url =
            typeof input === 'string' ? input : ((input as { url?: string }).url ?? String(input))
          if (url.includes('dictionaryapi.dev')) {
            g.__dictHits!.push(url)
            return new Response('not found', { status: 404 })
          }
          return g.__realFetch!(input, init)
        }) as typeof fetch
      })
      const mainHits = () =>
        app.evaluate(() => (globalThis as unknown as { __dictHits: string[] }).__dictHits)

      // 主进程哨兵：替身接管了主进程的 fetch（这一下被替身拦下，不出境）
      await app.evaluate(async () => {
        await fetch('https://api.dictionaryapi.dev/__sentinel__')
      })
      expect(await mainHits(), '哨兵：主进程 fetch 替身没装上').toEqual([
        'https://api.dictionaryapi.dev/__sentinel__',
      ])

      // 渲染进程：数所有请求
      const rendererRequests: string[] = []
      window.on('request', (r) => rendererRequests.push(r.url()))
      await window.evaluate(() => fetch('http://localhost:1/__sentinel__').catch(() => {}))
      await expect
        .poll(() => rendererRequests.some((u) => u.startsWith('http://localhost:1/')), {
          message: '哨兵：渲染进程的 request 事件没接上',
        })
        .toBe(true)

      await loadTranscript(window)
      await selectText(window, 'college')
      await expect(window.getByTestId('lookup-card')).toHaveAttribute('data-status', 'ready')
      const speak = window.getByTestId('speak')
      await expect(speak).not.toContainText('真人发音')
      await speak.click()

      expect((await spoken(window)).map((s) => s.text)).toEqual(['college'])
      // 给可能的后台请求一点时间（原来的预取就是点之前、查词时发的）
      await window.waitForTimeout(300)
      expect(await mainHits(), '主进程请求了 dictionaryapi.dev').toEqual([
        'https://api.dictionaryapi.dev/__sentinel__',
      ])
      expect(rendererRequests.filter((u) => u.includes('dictionaryapi.dev'))).toEqual([])
    })
  })

  /**
   * §5.3a：查不到要做成**正常的下一步**，不是报错样式。
   *
   * 用 `else's` 不是随便挑的：它正是 §5.3d 量出来的那个已知缺口
   * （所有格，占 0.17 个点，BACKLOG #58 记着没做）。拿一个**真实存在的**
   * 缺口来验引导文案，比编一个 `zzzzqq` 更贴近用户真会碰到的情形。
   */
  test('查不到时给的是引导，不是错误态', async ({ window }) => {
    await loadTranscript(window)
    await selectText(window, "else's")

    const card = window.getByTestId('lookup-card')
    // 不是 error：查不到是正常的下一步
    await expect(card).toHaveAttribute('data-status', 'ready')
    await expect(window.getByTestId('lookup-error')).toHaveCount(0)

    const miss = window.getByTestId('dict-miss')
    await expect(miss).toBeVisible()
    await expect(miss).toContainText('可以让 AI 解释一下')
    // 报错那一套词一个都不许出现
    for (const bad of ['失败', '出错', '错误', '⚠', '✗']) {
      await expect(miss).not.toContainText(bad)
    }
    // AI 入口就在旁边，一次点击就能继续
    await expect(window.getByTestId('lookup-ai')).toBeVisible()
  })

  /**
   * ⚠️⚠️ **§5.5 的那条硬要求：没配 key 时查词完整可用。**
   *
   * 第二半是**阳性对照**：同一次启动里点「AI 解词」必须报 NO_LLM_KEY。
   * 少了对照，这条用例在"provider 根本没接上"时同样是绿的
   * （§6.7 记的 v2 §11a 的教训）。
   */
  test.describe('没配 key 时', () => {
    test.use({ llmConfigured: false })

    test('词典照常完整可用；阳性对照 —— 点 AI 解词才提示去设置页', async ({ window }) => {
      await loadTranscript(window)
      await selectText(window, 'college')

      // 没 key 也有完整的词典内容
      await expect(window.getByTestId('lookup-card')).toHaveAttribute('data-status', 'ready')
      await expect(window.getByTestId('dict-translation').first()).toContainText('学院')
      await expect(window.getByTestId('lookup-error')).toHaveCount(0)

      // 阳性对照：这时候点 AI 解词，才该提示去配 key
      await window.getByTestId('lookup-ai').click()
      /*
        ⚠️ 断言**用户看得到的东西**：说清缺什么 + 一个能直接去办的按钮。
        错误码只留在 data-code 上（屏幕上不印给用户看）。
      */
      const err = window.getByTestId('lookup-error')
      await expect(err).toHaveAttribute('data-code', 'NO_LLM_KEY')
      await expect(err).toContainText('AI 讲解还没配好')
      await expect(err).toContainText('API key')
      // 配置类错误给「打开设置」，不给「重试」—— 再试一百遍也还是没配
      await expect(window.getByTestId('lookup-open-settings')).toBeVisible()
      await expect(window.getByTestId('lookup-retry')).toHaveCount(0)
      // 原始错误码不许出现在屏幕上
      await expect(err).not.toContainText('NO_LLM_KEY')

      /*
        ⚠️⚠️ **而且词典内容必须还在。**
        第一版把 error 做成整张卡片的状态，AI 一报错词典那一块就整个消失，
        卡片变成一个纯错误框——和 §5.5「没配 key 时查词完整可用」正好相反。
        上面那两条断言当时是绿的（文案确实出现了），**布局塌了它们看不见**。
      */
      await expect(window.getByTestId('dict-translation').first()).toContainText('学院')
    })
  })

  test('纯词典结果也能收藏，复习时显示词典内容（PRD §9.3）', async ({ window, userDataDir }) => {
    await loadTranscript(window)
    await selectText(window, 'college')
    await expect(window.getByTestId('lookup-card')).toHaveAttribute('data-status', 'ready')

    await window.getByTestId('lookup-save').click()
    await expect(window.getByTestId('lookup-save')).toHaveAttribute('data-saved', 'true')

    // 落库的是一张 ai 为 null 的卡，而且**不含词典内容**（A 方案：显示时重查）
    const rows = readDb(userDataDir, (db) =>
      db.prepare('SELECT term, card_json FROM vocab_items').all(),
    ) as Array<{ term: string; card_json: string }>
    expect(rows).toHaveLength(1)
    const saved = JSON.parse(rows[0].card_json)
    expect(saved.ai).toBeNull()
    expect(saved.senses).toEqual([])

    // 收藏即进入复习队列
    const reviews = readDb(userDataDir, (db) =>
      db.prepare('SELECT COUNT(*) n FROM review_state').get(),
    ) as { n: number }
    expect(reviews.n).toBe(1)

    // 复习页：没有讲解 → 显示重查到的词典内容
    await window.getByTestId('lookup-close').click()
    await window.getByTestId('tab-review').click()
    await window.getByTestId('review-reveal').click()
    const answer = window.getByTestId('review-answer')
    await expect(answer.getByTestId('dict-translation').first()).toContainText('学院')
    await expect(answer.getByTestId('ai-generated')).toHaveCount(0)
  })

  /** 句子没有 AI 讲解时不给收藏（Xixi 2026-11-03 定）：复习时它什么都显示不出来 */
  /** 缩写展开：给展开式 + 那一句手写说明，**不列逐词释义**（会误导） */
  test('gonna：给展开式和一句说明，不列 going / to 的释义', async ({ window }) => {
    await loadTranscript(window)
    await window.getByTestId('dict-search-input').fill('gonna')
    await window.getByTestId('dict-search-input').press('Enter')
    await expect(window.getByTestId('lookup-card')).toHaveAttribute('data-status', 'ready')

    await expect(window.getByTestId('dict-expanded')).toContainText('gonna = going to')
    await expect(window.getByTestId('dict-expanded-note')).toHaveText('将要、打算做某事')

    // ⚠️ going（去、离去）和 to（到、向）都不是 gonna 的意思，不许印出来
    await expect(window.getByTestId('dict-entry')).toHaveCount(0)
    await expect(window.getByTestId('dict-block')).not.toContainText('离去')

    // 展开命中时也不显示音标那一行（印出来的会是 going 的音标）
    await expect(window.getByTestId('lookup-pron')).toHaveCount(0)
  })

  test('整句：不查词典，而且没有 AI 讲解时不给收藏', async ({ window }) => {
    await loadTranscript(window)
    await selectText(window, 'I never graduated from college.')

    await expect(window.getByTestId('lookup-card')).toHaveAttribute('data-status', 'ready')
    await expect(window.getByTestId('dict-block')).toHaveCount(0)
    await expect(window.getByTestId('dict-miss')).toContainText('整句交给 AI')

    // 收藏按钮整个不出现，取而代之是一句就近的提示 + AI 入口
    await expect(window.getByTestId('lookup-save')).toHaveCount(0)
    await expect(window.getByTestId('lookup-save-blocked')).toContainText('先让 AI 解析')
    await expect(window.getByTestId('lookup-ai')).toBeVisible()
  })

  /**
   * ⚠️ **词典不在时整条查词链路不许挂掉。**
   * `openLocalDict` 本来就是"找不到返回 null 不抛"，但在 M2-3 之前没人正面验过，
   * 而"查词卡片整个打不开"是最坏的那种失败。
   */
  test.describe('词典文件不在时', () => {
    test.use({ dictPath: '/nowhere-at-all/dict.db' })

    test('卡片照常打开、AI 入口照常可用', async ({ window }) => {
      await loadTranscript(window)
      await selectText(window, 'college')

      await expect(window.getByTestId('lookup-card')).toHaveAttribute('data-status', 'ready')
      await expect(window.getByTestId('dict-miss')).toBeVisible()
      await expect(window.getByTestId('lookup-ai')).toBeVisible()
    })
  })
})

test.describe('设置页', () => {
  test('能选供应商、填地址和模型，key 只进不出', async ({ window, userDataDir }) => {
    await window.getByTestId('settings-open').click()
    const panel = window.getByTestId('settings-panel')
    await expect(panel).toBeVisible()

    /*
      OpenAI 的推荐模型：2026-11-27 定为 gpt-5.6-terra（v2.1-M4-7，TDD §7.7），
      2026-12-13 Xixi 实际用过 4o 后改为 gpt-4o（快得多、效果够用，见 shared/llm-presets.ts）。
      预设和占位提示共用 RECOMMENDED_OPENAI_MODEL——这里用**字面量**断言，改了那个常量这条会红，
      逼着回头看选它的理由（常量断言常量的话，改成什么都是绿的）。
    */
    await expect(window.getByTestId('model-input')).toHaveAttribute('placeholder', 'gpt-4o')
    await window.getByTestId('preset-OpenAI').click()
    await expect(window.getByTestId('base-url-input')).toHaveValue('https://api.openai.com/v1')
    await expect(window.getByTestId('model-input')).toHaveValue('gpt-4o')

    // 预设一键填入接口地址
    await window.getByTestId('preset-DeepSeek').click()
    await expect(window.getByTestId('base-url-input')).toHaveValue('https://api.deepseek.com/v1')
    await expect(window.getByTestId('model-input')).toHaveValue('deepseek-chat')

    await window.getByTestId('api-key-input').fill('sk-e2e-secret-value')
    await window.getByTestId('settings-save').click()
    await expect(window.getByTestId('settings-message')).toHaveAttribute('data-ok', 'true')

    // key 输入框保存后立刻清空，界面上只说"配过了"
    await expect(window.getByTestId('api-key-input')).toHaveValue('')
    await expect(window.getByTestId('key-status')).toHaveAttribute('data-source', 'stored')

    // 安全红线：数据库里不能有 key 的任何影子
    const settings = readDb(userDataDir, (db) =>
      db.prepare('SELECT key, value FROM settings').all(),
    ) as Array<{ key: string; value: string }>
    /*
      v2.1-M5-1：每个库第一次被 2.1 打开时都会写上升级清库的标记（TDD §8.3），
      所以列表里多一个 `migration.v21.purged`。仍然是**整张表严格相等**、不放宽成"包含"：
      这条要证的是 settings 里除了这几个键什么都没有，key 不可能混进来。
      `secureStore.okVersion`：保存成功 = 钥匙串放行过这一版，记下的是应用版本号
      （之后不再提前说明），下面单独钉它的值只是个版本号。
    */
    expect(settings.map((r) => r.key).sort()).toEqual([
      'llm.baseUrl',
      'llm.model',
      'llm.provider',
      'migration.v21.purged',
      'secureStore.okVersion',
    ])
    expect(settings.find((r) => r.key === 'secureStore.okVersion')?.value).toMatch(/^\d+\.\d+\.\d+/)
    expect(JSON.stringify(settings)).not.toContain('sk-e2e-secret-value')

    await shoot(window, 'settings-panel')
  })

  test('切到 Anthropic 原生模式并保存，配置能留下来', async ({ window, userDataDir }) => {
    await window.getByTestId('settings-open').click()
    // 服务商是分段选择（v2.2），不是单选框
    await window.getByTestId('provider-anthropic').click()
    await expect(window.getByTestId('provider-anthropic')).toHaveAttribute('aria-pressed', 'true')
    await expect(window.getByTestId('llm-settings')).toHaveAttribute('data-provider', 'anthropic')

    // Anthropic 模式不需要填地址，模型名自动给一个默认值
    await expect(window.getByTestId('base-url-input')).toHaveCount(0)
    await expect(window.getByTestId('model-input')).toHaveValue('claude-opus-5')

    await window.getByTestId('settings-save').click()
    await expect(window.getByTestId('settings-message')).toHaveAttribute('data-ok', 'true')

    const rows = readDb(userDataDir, (db) =>
      db.prepare("SELECT key, value FROM settings WHERE key IN ('llm.provider','llm.model')").all(),
    ) as Array<{ key: string; value: string }>
    expect(Object.fromEntries(rows.map((r) => [r.key, r.value]))).toEqual({
      'llm.provider': 'anthropic',
      'llm.model': 'claude-opus-5',
    })
  })
})
