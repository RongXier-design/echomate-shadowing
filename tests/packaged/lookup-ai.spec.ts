import type { Page } from '@playwright/test'
import type { AiExplainInput, AiExplainPush } from '@shared/types'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
 * 查词的 M2 搜索框、M3 流式 AI 解词、M4「关于我」在**打包后的应用里**（v2.1-M7-2，TDD §10.3）。
 *
 * ── 为什么要这一组 ──
 * 三样东西在源码层（`tests/e2e/lookup.spec.ts` / `explain.spec.ts` / `explain-card.spec.ts` /
 * `about-me.spec.ts`）都验过了，但那些跑的是 `electron .` + `out/`。流式解词是本期**第三组**
 * 主进程 → 渲染进程推送，它要穿过打包后的 preload + contextIsolation + CSP；
 * 「关于我」要落进打包后 `app.getPath('userData')` 下的库、重启还在。这一组证的是这几段**在 .app 里**接得上。
 * 第 2 条把 §0.2 ⑮（「流式分片在打包版渲染进程收得到」）变成了自动化。
 *
 * ── 离线、不碰钥匙串 ──
 * 全走 fixture 的替身：`SHADOW_FAKE_LLM=ok`（`createLlmProvider` 运行时读，打包版照认，M7-2 核过）、
 * 字幕替身、`SHADOW_NO_NETWORK=1`。一个真实请求都不发。
 * **刻意不打开设置页**：设置页一打开就 `settings:get` → `keystore.available()` → safeStorage，
 * 可能弹钥匙串框（§10.2「待 M7-5 观察的推测」）。「关于我」直接调 `window.api.setAboutMe` 写。
 * 替身 LLM 不需要 key：`keystore.read()` 在 `llm-key.bin` 不存在时直接返回 null、不碰 cipher（M7-1 核过）。
 *
 * ── 词典 ──
 * 打包版的 `dict:lookup` 走包里真的 `dict.db`、不看 `SHADOW_FAKE_DICT`（electron/main/ipc/lookup.ts）。
 * `serendipity` 在 dict.db 里是**小写原样**收的一行（`sqlite3 -readonly resources/dict/dict.db` 查过），
 * 所以搜索框那条走 `exact`。
 *
 * ⚠️ **只写不跑**（M7-2，2026-12-03）：跑它要先 `npm run dist:dir`，红线 ③。随 M7-5（P1）的完整
 * `e2e:packaged` 一起走；跑绿之后在测试一侧各改坏一处、按 `file:line` 确认会红（§10.0 M7-5）。
 * 这里引用的 testid 由 `tests/unit/packaged-testids.test.ts`（#52）在 `npm test` 里离线扫过。
 */

const URL = 'https://www.youtube.com/watch?v=UF8uR6Z6KLc'

/** 和 electron/main/services/llm/fake.ts 的 ABOUT_ME_ECHO_PREFIX 同一串。fake.ts 在主进程侧，这里不 import 它 */
const ABOUT_ME_ECHO = '（替身收到了「关于我」：'

/* ───────────────────────── 收集推送（同 tests/e2e/explain.spec.ts）───────────────────────── */

/**
 * 在页面上挂一个 `onAiExplain` 收集器。卡片自己的 store 也在收，两者互不干扰（`ipcRenderer.on` 可挂多个）。
 * ⚠️ 先退订上一个，否则第二次调用后每条推送被记两遍（e2e 那边踩过）。
 */
async function collect(page: Page): Promise<void> {
  await page.evaluate(() => {
    const w = window as unknown as { __pushes: AiExplainPush[]; __off?: () => void }
    w.__off?.()
    w.__pushes = []
    w.__off = window.api.onAiExplain((push) => w.__pushes.push(push))
  })
}

function pushes(page: Page): Promise<AiExplainPush[]> {
  return page.evaluate(() => (window as unknown as { __pushes: AiExplainPush[] }).__pushes)
}

const chunkText = (p: AiExplainPush): string => (p.type === 'chunk' ? p.text : '')

function explainRows(userDataDir: string) {
  return readDb(userDataDir, (db) => db.prepare('SELECT term, text FROM ai_explains').all()) as Array<{
    term: string
    text: string
  }>
}

function savedExplainText(userDataDir: string): string | null {
  const row = readDb(userDataDir, (db) => db.prepare('SELECT card_json FROM vocab_items').get()) as
    | { card_json: string }
    | undefined
  if (!row) return null
  return (JSON.parse(row.card_json).explain?.text as string | undefined) ?? null
}

/** 划第一句第一个词 → 点「查词」→ 等卡片就绪 */
async function openFirstWord(page: Page): Promise<void> {
  const term = await selectFirstWord(page, 0)
  // 替身补标点把句首字母大写（fake.ts 的 fakePunctuate），同 features.spec.ts:95
  expect(term).toBe('This')
  await expect(page.getByTestId('lookup-card')).toHaveAttribute('data-status', 'ready')
}

/* ───────────────────────── 用例 ───────────────────────── */

test.describe('打包后的应用 · 搜索框 / AI 解词 / 关于我', () => {
  /**
   * M2 搜索框（对照 tests/e2e/lookup.spec.ts「搜索框：字幕里没有的词也能查」）。
   * 字幕里没有 serendipity，所以这张卡只可能来自搜索框 → `dict:lookup` → 包里的 dict.db。
   */
  test('搜索框：输入字幕里没有的词 → 出词典卡片（包里的 dict.db、exact 命中、没有原句）', async ({
    window,
  }) => {
    await loadVideo(window, URL)
    await expect(window.locator('[data-testid="transcript"][data-status="ready"]')).toBeVisible()

    // v2.2：搜索框在字幕栏最底下，只有一条输入框，回车就查。空着回车什么都不发生
    await window.getByTestId('dict-search-input').press('Enter')
    await expect(window.getByTestId('lookup-card')).toHaveCount(0)
    await window.getByTestId('dict-search-input').fill('serendipity')
    await window.getByTestId('dict-search-input').press('Enter')

    await expect(window.getByTestId('lookup-card')).toHaveAttribute('data-status', 'ready')
    await expect(window.getByTestId('lookup-term')).toHaveText('serendipity')
    await expect(window.getByTestId('dict-block')).toHaveAttribute('data-step', 'exact')
    // dict.db 里那一行：「n. 偶然发现珍宝的运气/才能, …」
    await expect(window.getByTestId('dict-translation').first()).toContainText('偶然')
    // 搜索框里的词不来自任何一句字幕，所以不该显示「原句」
    await expect(window.getByTestId('lookup-context')).toHaveCount(0)
    // AI 入口在、还没点所以没有 AI 内容
    await expect(window.getByTestId('lookup-ai')).toBeVisible()
    await expect(window.getByTestId('ai-generated')).toHaveCount(0)
  })

  /**
   * M3 流式 / 缓存 / 收藏拷贝快照，一条走完（对照 tests/e2e/explain.spec.ts 与 explain-card.spec.ts）。
   *
   * ⚠️⚠️ 缓存和"快照是拷贝"这两件事，确定性替身**光比内容证明不了**（两次生成一字不差，§6.9 (a)）。
   * 办法同 e2e：收藏之后把 `ai_explains` 那行**改成标记串**，再解一次——
   *   · 屏幕上出现标记串、只来 1 片 = 真是从缓存取的（没去调替身）；
   *   · 生词本里还是原文 = 收藏存的是**拷贝**，不是指向缓存的引用。
   * 命中缓存不会同步生词本（`syncVocabExplain` 只在模型真生成完之后调，explain-service.ts），
   * 所以第二个断言是确定的，不是碰巧。
   */
  test('AI 解词：渲染进程收到多片 → 缓存一行 → 收藏带讲解快照 → 再解命中缓存、生词本不跟着变', async ({
    window,
    userDataDir,
  }) => {
    await loadVideo(window, URL)
    await expect(window.locator('[data-testid="transcript"][data-status="ready"]')).toBeVisible()
    await openFirstWord(window)

    // 1. 第一次：走替身模型，流式
    await collect(window)
    await window.getByTestId('lookup-ai').click()
    await expect(window.getByTestId('explain')).toHaveAttribute('data-status', 'done', {
      timeout: 15_000,
    })

    const first = await pushes(window)
    const chunks = first.filter((p) => p.type === 'chunk')
    const ends = first.filter((p) => p.type !== 'chunk')
    // ⚠️ **真的是多片**：一片就给完的话"边生成边显示"在打包版上就没被证明（§0.2 ⑮）
    expect(chunks.length).toBeGreaterThan(1)
    expect(ends).toHaveLength(1)
    expect(ends[0].type).toBe('done')
    // 同一次请求：判别联合穿过打包后的 contextIsolation，形状还在
    expect(new Set(first.map((p) => p.requestId)).size).toBe(1)

    const full = ends[0].type === 'done' ? ends[0].text : ''
    // done 的全文和分片拼接一致——漏发一片时这一条会红
    expect(full).toBe(chunks.map(chunkText).join(''))
    expect(full.length).toBeGreaterThan(20)
    // 阳性对照（给第 3 条用）：没填「关于我」→ 替身一个字都不回显
    expect(full).not.toContain(ABOUT_ME_ECHO)

    await expect(window.getByTestId('ai-generated')).toBeVisible()
    await expect(window.getByTestId('explain-text')).not.toBeEmpty()

    // 落缓存：恰好一行，正文就是这一篇
    const cached = explainRows(userDataDir)
    expect(cached).toHaveLength(1)
    expect(cached[0].text).toBe(full)

    // 2. 收藏：讲解跟着拷进 card_json
    await expect(window.getByTestId('lookup-save')).toHaveAttribute('data-with-explain', 'true')
    await window.getByTestId('lookup-save').click()
    await expect(window.getByTestId('lookup-save')).toHaveAttribute('data-saved', 'true')
    expect(savedExplainText(userDataDir)).toBe(full)

    // 3. 阳性对照：缓存那一行改成标记串
    const STAMP = '【打包版缓存标记·不可能由替身生成】'
    const changed = writeDb(userDataDir, (db) =>
      db.prepare('UPDATE ai_explains SET text = ?').run(STAMP),
    )
    expect(changed.changes).toBe(1)

    // 4. 关掉卡片、同一个词再解一次
    await window.getByTestId('lookup-close').click()
    await expect(window.getByTestId('lookup-card')).toHaveCount(0)
    await openFirstWord(window)

    await collect(window)
    await window.getByTestId('lookup-ai').click()
    await expect(window.getByTestId('explain')).toHaveAttribute('data-status', 'done', {
      timeout: 15_000,
    })

    const second = await pushes(window)
    // 命中缓存：一片给完（explain-service.ts 的 oneChunk），内容就是库里那一行
    expect(second.filter((p) => p.type === 'chunk')).toHaveLength(1)
    const done2 = second.find((p) => p.type === 'done')
    expect(done2?.type === 'done' && done2.text).toBe(STAMP)
    await expect(window.getByTestId('explain-text')).toHaveText(STAMP)
    // 没多出一行
    expect(explainRows(userDataDir)).toHaveLength(1)

    // 生词本里那份是收藏时的拷贝：缓存被改了，它不跟着变
    expect(savedExplainText(userDataDir)).toBe(full)
  })

  /**
   * M4「关于我」：写进去 → 重启还在 → 真的进了解词请求（对照 tests/e2e/about-me.spec.ts）。
   *
   * 「真的进了请求」靠替身的回显：替身收到 user 消息里的【关于我】时，在讲解末尾回显内容前 12 个字
   * （fake.ts 的 `aboutMeEcho`，只在替身里）。读错了键、读到空串、重启后丢了，都会红。
   * 阳性对照（没填 → 不回显）在第 2 条里。
   *
   * 自己起两次应用（同 packaging.spec.ts 的重启写法），所以不声明 `app` / `window` fixture。
   * 解词直接走 `window.api.startAiExplain`：界面那段第 2 条已经走过，这里只证「关于我」这条线。
   */
  test('关于我：setAboutMe 写入 → 重启后 getAboutMe 读回 → 解词请求里带着它（替身回显）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'shadow-packaged-aboutme-'))
    const ABOUT = '在美国生活，做软件开发，正在学 AI 工程'
    try {
      // 第一次启动：写入
      const first = await launchPackaged(dir)
      try {
        const w = await first.firstWindow()
        await waitReady(w)
        const stored = await w.evaluate((t) => window.api.setAboutMe(t), `  ${ABOUT}  `)
        // 返回的是主进程清理过、实际存下的那份（首尾空白去掉）
        expect(stored).toBe(ABOUT)
      } finally {
        await first.close()
      }

      // 两次启动之间：库里真的有
      expect(
        readDb(dir, (db) => db.prepare("SELECT value FROM settings WHERE key = 'lookup.aboutMe'").get()),
      ).toEqual({ value: ABOUT })

      // 第二次启动：读回 + 解词
      const second = await launchPackaged(dir)
      try {
        const w = await second.firstWindow()
        await waitReady(w)
        expect(await w.evaluate(() => window.api.getAboutMe())).toBe(ABOUT)

        await collect(w)
        const input: AiExplainInput = {
          term: 'resilient',
          kind: 'word',
          videoId: 'UF8uR6Z6KLc',
          videoTitle: '乔布斯斯坦福演讲',
          context: 'She was resilient about it.',
        }
        const res = await w.evaluate((i) => window.api.startAiExplain('req-aboutme', i), input)
        expect(res.ok).toBe(true)
        // 新库、第一次解这个词：一定是模型（替身）生成，不是缓存——缓存里的讲解不带这次的「关于我」
        expect(res.ok && res.source).toBe('model')

        await expect
          .poll(async () => (await pushes(w)).filter((p) => p.type !== 'chunk').length, {
            timeout: 15_000,
          })
          .toBe(1)
        const done = (await pushes(w)).find((p) => p.type !== 'chunk')
        expect(done?.type).toBe('done')
        // 回显的是内容的前 12 个字
        expect(done?.type === 'done' && done.text).toContain(`${ABOUT_ME_ECHO}在美国生活，做软件开发，…）`)
      } finally {
        await second.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
