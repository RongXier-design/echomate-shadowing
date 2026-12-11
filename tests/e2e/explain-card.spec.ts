import type { Page } from '@playwright/test'
import { PROMPT_VERSION } from '@shared/prompt-version'
import {
  PUNCTUATED_CAPTIONS_FIXTURE,
  expect,
  readDb,
  selectText,
  test,
  writeDb,
  fillUrl,
} from './fixtures'

/**
 * 查词卡片上的「AI 讲解」那一块（v2.1-M3-4，TDD §6.7）。
 *
 * ## 和另外两组的分工
 *
 * | 哪一组 | 验什么 |
 * |---|---|
 * | `tests/unit/explain-store.test.ts` | 时序：requestId 比对、done 覆盖、回话晚到 —— e2e 看不见 |
 * | `tests/e2e/explain.spec.ts` | IPC 接线：preload 表面、推送穿过 contextIsolation |
 * | **这一组** | **界面真的接上了没有**：点了有没有反应、那几行字出不出现、出现在对的时候 |
 *
 * ⚠️ 纯函数（`shared/explain-notice.ts`）全绿**不等于接线对了**：
 * 组件有没有真的调它、调的时机对不对，只有这一组和截图看得见（§2.4）。
 *
 * ⚠️ 讲解正文来自 M3 的**占位 prompt**：内容是占位的，风格在 M4（§7.1）。
 */

const URL = 'https://www.youtube.com/watch?v=UF8uR6Z6KLc'
const VIDEO_ID = 'UF8uR6Z6KLc'

test.use({ fixtureCaptions: PUNCTUATED_CAPTIONS_FIXTURE })

async function loadTranscript(page: Page) {
  await fillUrl(page, URL)
  await page.getByTestId('load-button').click()
  await expect(page.getByTestId('transcript')).toHaveAttribute('data-status', 'ready')
}

/** 划词 → 点「AI 解词」→ 等到终态 */
async function explain(page: Page, needle: string, settle: 'done' | 'error' | 'none' = 'done') {
  await selectText(page, needle)
  await expect(page.getByTestId('lookup-card')).toHaveAttribute('data-status', 'ready')
  await page.getByTestId('lookup-ai').click()
  if (settle !== 'none') {
    await expect(page.getByTestId('explain')).toHaveAttribute('data-status', settle, {
      timeout: 15_000,
    })
  }
}

/**
 * 往库里塞一篇"别的视频生成的"讲解。
 *
 * ⚠️ `prompt_version` 必须是 1（当前版本），否则按未命中处理——
 * 塞成别的版本的话这组用例会"莫名其妙重新生成"，而那其实是对的行为。
 */
function seedExplain(
  userDataDir: string,
  row: {
    key: string
    kind?: string
    term?: string
    videoId: string | null
    videoTitle: string | null
    context: string | null
    text: string
  },
): void {
  const n = writeDb(userDataDir, (db) =>
    db
      .prepare(
        `INSERT INTO ai_explains (key, kind, term, video_id, video_title, context, provider, model, prompt_version, text, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'openai-compatible', 'seeded-model', ?, ?, ?)`,
      )
      .run(
        row.key,
        row.kind ?? 'word',
        row.term ?? row.key,
        row.videoId,
        row.videoTitle,
        row.context,
        // ⚠️ 不许写死：版本对不上就按未命中处理，这几条"命中缓存"的用例会整组变红
        // （v2.1-M4-2 把它从 1 加到 2 时真的红了一轮）
        PROMPT_VERSION,
        row.text,
        Date.now(),
      ),
  )
  expect(n.changes).toBe(1)
}

function explainCount(userDataDir: string): number {
  return (
    readDb(userDataDir, (db) => db.prepare('SELECT COUNT(*) n FROM ai_explains').get()) as {
      n: number
    }
  ).n
}

test.describe('讲解 · 来源提示', () => {
  /**
   * ⚠️⚠️ Xixi 2026-11-06 定的那一条：来源视频 ≠ 当前视频时，
   * 「针对当前视频重新解词」要**就近**放在那句提示旁边，一眼可见。
   * 放远了（比如 footer 里）就得自己找——而这个念头恰恰是读到那句话时冒出来的。
   */
  test('跨视频命中：说清来自哪个视频的哪一句，旁边就是「针对当前视频重新解词」', async ({
    window,
    userDataDir,
  }) => {
    await loadTranscript(window)
    seedExplain(userDataDir, {
      key: 'college',
      videoId: 'another-video-id',
      videoTitle: '另一个视频的标题',
      context: 'This sentence came from a completely different video about college life.',
      text: '【别的视频那一篇】',
    })

    await explain(window, 'college')

    const origin = window.getByTestId('explain-origin')
    await expect(origin).toContainText('这段讲解来自视频《另一个视频的标题》中的这句：')
    // 原句要截断，整句讲解时不能占掉半张卡片（Xixi 2026-11-06 定）
    const quote = (await window.getByTestId('explain-origin-quote').textContent()) ?? ''
    expect(quote.length).toBeLessThanOrEqual(62)
    expect(quote).toContain('This sentence came from')
    expect(quote.endsWith('…')).toBe(true)

    // 就近：按钮在同一段提示里，不是 footer 里的大按钮
    await expect(origin.getByTestId('explain-regenerate-here')).toBeVisible()
    await expect(window.getByTestId('explain-text')).toHaveText('【别的视频那一篇】')

    // 点它 → 针对当前视频重新生成，提示随之消失（这次就是本视频的了）
    await window.getByTestId('explain-regenerate-here').click()
    await expect(window.getByTestId('explain')).toHaveAttribute('data-status', 'done', {
      timeout: 15_000,
    })
    await expect(window.getByTestId('explain-origin')).toHaveCount(0)

    const rows = readDb(userDataDir, (db) =>
      db.prepare('SELECT video_id, video_title, text FROM ai_explains').all(),
    ) as Array<{ video_id: string; video_title: string; text: string }>
    // 覆盖原行，不是多出一条（§6.5 的 UPSERT）
    expect(rows).toHaveLength(1)
    expect(rows[0].video_id).toBe(VIDEO_ID)
    expect(rows[0].text).not.toBe('【别的视频那一篇】')
  })

  /**
   * ⚠️ 同一个视频里反复查同一个词是**最常见**的情形。
   * 每次都提示一句"这段讲解来自视频《你正在看的这个》"纯属噪音，
   * 还会让人以为哪里不对（Xixi 2026-11-06 定）。
   */
  test('同一个视频命中：一个字的来源提示都不显示', async ({ window, userDataDir }) => {
    await loadTranscript(window)
    seedExplain(userDataDir, {
      key: 'college',
      videoId: VIDEO_ID,
      videoTitle: 'FIXTURE UF8uR6Z6KLc',
      context: 'I never graduated from college.',
      text: '【本视频那一篇】',
    })

    await explain(window, 'college')

    // 阳性对照：确实命中了缓存（屏幕上是种进去的那一篇），只是不提示来源
    await expect(window.getByTestId('explain-text')).toHaveText('【本视频那一篇】')
    await expect(window.getByTestId('explain-origin')).toHaveCount(0)
  })

  /**
   * ⚠️⚠️ Xixi 2026-11-06 定：来源是**搜索框**（没有 video_title / context）时，
   * 提示要写「这段讲解来自搜索」，**不能**出现"来自视频《》"。
   * 书名号里空着那一版不报错、照常显示，看上去像数据坏了。
   */
  test('来源是搜索框：写「来自搜索」，不出现空书名号', async ({ window, userDataDir }) => {
    await loadTranscript(window)
    seedExplain(userDataDir, {
      key: 'college',
      videoId: null,
      videoTitle: null,
      context: null,
      text: '【搜索框里生成的那一篇】',
    })

    await explain(window, 'college')

    const origin = window.getByTestId('explain-origin')
    await expect(origin).toContainText('这段讲解来自搜索')
    await expect(origin).not.toContainText('《')
    // ⚠️ 只盯那句提示本身："针对当前视频重新解词"这个按钮里当然有"视频"两个字
    await expect(origin).not.toContainText('来自视频')
    await expect(origin.getByTestId('explain-regenerate-here')).toBeVisible()
    await expect(window.getByTestId('explain-text')).toHaveText('【搜索框里生成的那一篇】')
  })

  /**
   * 反过来的那一半：在**搜索框**里查词时，讲解不该被记成"这个视频里的"。
   * 记上的表现是之后在视频里查同一个词，界面说"这段讲解来自视频《当前这个》"——
   * 不报错，只是在骗人。
   */
  test('搜索框里查的词不算这个视频的：入库时 video_id 为空', async ({ window, userDataDir }) => {
    await loadTranscript(window)
    await window.getByTestId('dict-search-input').fill('serendipity')
    await window.getByTestId('dict-search-input').press('Enter')
    await expect(window.getByTestId('lookup-card')).toHaveAttribute('data-status', 'ready')
    await window.getByTestId('lookup-ai').click()
    await expect(window.getByTestId('explain')).toHaveAttribute('data-status', 'done', {
      timeout: 15_000,
    })

    const rows = readDb(userDataDir, (db) =>
      db.prepare('SELECT video_id, video_title, context FROM ai_explains').all(),
    ) as Array<{ video_id: string | null; video_title: string | null; context: string | null }>
    expect(rows).toHaveLength(1)
    expect(rows[0].video_id).toBeNull()
    expect(rows[0].video_title).toBeNull()
    expect(rows[0].context).toBeNull()
  })
})

test.describe('讲解 · 词形折叠', () => {
  // ⚠️ 真 dict.db：折叠规则是从真库里数出来的，替身只有固定音标（§6.4）
  test.use({ fakeDict: null })

  /**
   * 「你查的是 went（go 的过去式）」那一行（截图 23）。
   *
   * ⚠️ 中文名在主进程就翻译好了（`AiExplainFolding.kindLabel`）：
   * 界面拿不到 ECDICT 的原始键 `p`，也就印不出"go 的 p"这种东西。
   */
  test('查 went：讲解挂在 go 上，界面说清这层关系', async ({ window, userDataDir }) => {
    await loadTranscript(window)
    await window.getByTestId('dict-search-input').fill('went')
    await window.getByTestId('dict-search-input').press('Enter')
    await expect(window.getByTestId('lookup-card')).toHaveAttribute('data-status', 'ready')
    await window.getByTestId('lookup-ai').click()
    await expect(window.getByTestId('explain')).toHaveAttribute('data-status', 'done', {
      timeout: 15_000,
    })

    const folded = window.getByTestId('explain-folded')
    await expect(folded).toContainText('你查的是 went（go 的过去式）')
    // 原始变形键不许出现在屏幕上
    await expect(folded).not.toContainText('（go 的 p）')

    // 入库的是**原型**那一条：下次查 goes / going 也命中它（§6.4 ④）
    const rows = readDb(userDataDir, (db) =>
      db.prepare('SELECT key, term FROM ai_explains').all(),
    ) as Array<{ key: string; term: string }>
    expect(rows).toHaveLength(1)
    expect(rows[0].key).toBe('go')
    expect(rows[0].term).toBe('go')
  })
})

test.describe('讲解 · 边生成边显示', () => {
  /*
    ⚠️ 没有这条缝，这一组会**全绿但什么都没验到**：0 延迟的替身在一个 tick 里
    把全文吐完，于是"中途取消"永远赶不上、中间态根本不存在（见 fakeStreamMs）。
  */
  test.use({ fakeStreamMs: 120 })

  test('取消：已经生成的部分留在屏幕上，但一个字都不入库', async ({ window, userDataDir }) => {
    await loadTranscript(window)
    await explain(window, 'college', 'none')

    // 等到确实出了字（这才是"中途"）
    await expect(window.getByTestId('explain-text')).not.toBeEmpty()
    await expect(window.getByTestId('explain-progress')).toBeVisible()
    const partial = (await window.getByTestId('explain-text').textContent()) ?? ''

    await window.getByTestId('explain-cancel').click()
    await expect(window.getByTestId('explain')).toHaveAttribute('data-status', 'cancelled')

    // 已经读到的那半篇不该被抹掉——界面是它唯一还存在的地方
    await expect(window.getByTestId('explain-cancelled')).toContainText('没有保存')
    const after = (await window.getByTestId('explain-text').textContent()) ?? ''
    expect(after.startsWith(partial)).toBe(true)

    /*
      ⚠️⚠️ 半截讲解进了库**命中之后不报错**，表现是"这个词的讲解永远是断的"（§6.5）。
      这一条就是那件事在真实链路上的正面证据。
    */
    expect(explainCount(userDataDir)).toBe(0)

    // 取消之后还能重新生成，这次让它跑完
    await window.getByTestId('explain-regenerate').click()
    await expect(window.getByTestId('explain')).toHaveAttribute('data-status', 'done', {
      timeout: 20_000,
    })
    expect(explainCount(userDataDir)).toBe(1)
  })

  /**
   * ⚠️⚠️ **半截的 `**` 不许露在屏幕上**（Xixi 2026-11-06 看截图 24 发现的）。
   *
   * 分片按字数切，`**按场景分**` 很容易被切成 `**按` + `场景分**`，
   * 配不上对的那个标记会原样显示：每生成一个小标题闪一次 `**按`。
   * 切点在哪儿由分片决定，所以这里**一帧一帧地看**，而不是只看最终结果——
   * 只断言终态的话这个缺陷一次都抓不到（终态的标记总是成对的）。
   */
  test('流到一半不露出字面星号，跑完之后该粗的真的粗了', async ({ window, userDataDir }) => {
    await loadTranscript(window)
    await explain(window, 'college', 'none')

    const body = window.getByTestId('explain-text')
    await expect(body).not.toBeEmpty()

    // 盯着中间态看若干帧，任何一帧都不许出现星号
    for (let i = 0; i < 40; i++) {
      const now = (await body.textContent()) ?? ''
      expect(now, '生成过程中屏幕上出现了字面星号').not.toContain('*')
      const status = await window.getByTestId('explain').getAttribute('data-status')
      if (status !== 'streaming') break
      await window.waitForTimeout(100)
    }

    await expect(window.getByTestId('explain')).toHaveAttribute('data-status', 'done', {
      timeout: 20_000,
    })

    // 跑完之后：该粗的是真的 <strong>，而且标记一个都不剩
    const strongs = await window.locator('[data-testid="explain-text"] strong').allTextContents()
    expect(strongs).toContain('核心意思')
    const shown = (await body.textContent()) ?? ''
    expect(shown).not.toContain('*')

    // 界面上的最终文本仍然 === 库里存的那段（只差一层 ** 标记）
    const row = readDb(userDataDir, (db) =>
      db.prepare('SELECT text FROM ai_explains').get(),
    ) as { text: string }
    expect(shown).toBe(row.text.replace(/\*\*/g, ''))
  })

  /**
   * ⚠️ 生成中点收藏：**只存词典部分**，而且界面要让人看出来
   * （Xixi 2026-11-06 定，截图 24）。不说清的表现是用户以为那半篇讲解
   * 跟着收藏进去了，复习时才发现是空的。
   */
  test('生成中点收藏：只收词典部分，按钮和提示都说得出来', async ({ window, userDataDir }) => {
    await loadTranscript(window)
    await explain(window, 'college', 'none')
    await expect(window.getByTestId('explain-text')).not.toBeEmpty()

    await expect(window.getByTestId('lookup-save')).toHaveText('收藏（仅词典部分）')
    await expect(window.getByTestId('lookup-save-dict-only')).toContainText('讲解不会跟着存下来')

    await window.getByTestId('lookup-save').click()
    await expect(window.getByTestId('lookup-save')).toHaveAttribute('data-saved', 'true')

    const rows = readDb(userDataDir, (db) =>
      db.prepare('SELECT card_json FROM vocab_items').all(),
    ) as Array<{ card_json: string }>
    expect(rows).toHaveLength(1)
    expect(JSON.parse(rows[0].card_json).ai).toBeNull()
  })

  /**
   * ⚠️ 换一个词时，上一个词的讲解必须从屏幕上消失。
   * 不消失的表现是：新词的词典释义下面挂着**上一个词的讲解**——
   * 两块内容各自都对，合起来是错的，而且不报错。
   */
  test('生成中换一个词：上一个词的讲解不留在新卡片上', async ({ window }) => {
    await loadTranscript(window)
    await explain(window, 'college', 'none')
    await expect(window.getByTestId('explain-text')).not.toBeEmpty()

    await selectText(window, 'graduated')
    await expect(window.getByTestId('lookup-term')).toHaveText('graduated')

    // 新卡片上讲解块整个不在（还没点 AI 解词），AI 入口回到初始态
    await expect(window.getByTestId('explain')).toHaveCount(0)
    await expect(window.getByTestId('lookup-ai')).toBeVisible()
  })
})

/**
 * 「还在等供应商回应（已 Xs）」—— §14 那条风险的正面出口。
 *
 * ⚠️ 这种情形**真实网络上撞不到**：连上了、也出了几个字，然后供应商不说话了。
 * 替身的 `stallAfter` 就是为它造的。
 *
 * ⚠️ 纯函数（`stallNotice`）在单测里逐条验过了，**但那盖不住接线**：
 * 组件有没有真的调它、是不是每秒在走，只有这条看得见（§2.4）。
 */
test.describe('讲解 · 供应商挂住了', () => {
  test.use({ fakeStreamMs: 120, fakeStreamStall: 3 })

  test('出了几个字之后供应商不说话：告诉用户还在等，而不是干转圈', async ({ window }) => {
    await loadTranscript(window)
    await explain(window, 'college', 'none')

    // 阈值 8 秒（STALL_NOTICE_MS）。30 秒才算失败（STREAM_STALL_MS），所以这时还在飞
    await expect(window.getByTestId('explain-stall')).toHaveText(/还在等供应商回应（已 \d+ 秒）/, {
      timeout: 20_000,
    })
    // v2.1-M4-7 的阳性对照：不是推理型模型 → 照旧是提醒色（橙），不是「模型还在思考」的中性灰
    await expect(window.getByTestId('explain-stall')).toHaveAttribute('data-tone', 'waiting')
    await expect(window.getByTestId('explain-stall')).toHaveCSS('color', 'rgb(138, 90, 0)')
    await expect(window.getByTestId('explain')).toHaveAttribute('data-status', 'streaming')
    // 已经出来的那几个字还在屏幕上
    await expect(window.getByTestId('explain-text')).not.toBeEmpty()

    // 卡住时用户唯一能做的事必须还能做：取消
    await window.getByTestId('explain-cancel').click()
    await expect(window.getByTestId('explain')).toHaveAttribute('data-status', 'cancelled')
  })
})

/**
 * 推理型模型先"想"（v2.1-M4-7，Xixi 2026-11-27 定）。
 *
 * M4-7 第二轮真调：gpt-5.6-terra 首片中位 15.9 秒、最长 25 秒。8 秒的「还在等供应商回应」会出现在大部分请求上，
 * 读起来像出了故障——推理分支改成中性灰的「模型还在思考（已 X 秒）」。
 *
 * ⚠️ 这一组证的是**接线**：provider 回调 onThinking → explain-service → runner 推 `thinking` → IPC → store → 卡片。
 * 纯函数（`waitNotice`）和判据（什么时候算推理分支、90 秒）都在单测里；service / runner 那两段也有单测，
 * 但 IPC → 渲染进程这一段**只有这里**看得见（M4 里"分开都对、接线断了全绿"已经三次了）。
 * 替身的 `thinkMs` 模拟的是"provider 已经判出是推理分支"之后的样子。
 */
test.describe('讲解 · 推理型模型先想', () => {
  test.use({ fakeStreamThink: 11_000 })

  test('首片之前：显示「模型还在思考（已 X 秒）」，中性灰；写出来之后照常完成', async ({ window }) => {
    await loadTranscript(window)
    await explain(window, 'college', 'none')

    const notice = window.getByTestId('explain-stall')
    await expect(notice).toHaveText(/模型还在思考（已 \d+ 秒）/, { timeout: 10_500 })
    await expect(notice).toHaveAttribute('data-tone', 'thinking')
    // 读计算后的颜色：只断言属性的话，CSS 没生效照样绿（同截断那条的做法）
    await expect(notice).toHaveCSS('color', 'rgb(90, 90, 90)') // --muted #5a5a5a
    await expect(notice).toHaveCSS('background-color', 'rgb(244, 244, 244)') // --surface-sunken #f4f4f4
    // 还一个字都没写：正文块根本没渲染（有字才渲染）。⚠️ 别用 toBeEmpty——它会等元素出现，等到的是写完之后
    await expect(window.getByTestId('explain-text')).toHaveCount(0)

    // 想完了照常写完，提示消失
    await expect(window.getByTestId('explain')).toHaveAttribute('data-status', 'done', { timeout: 15_000 })
    await expect(window.getByTestId('explain-stall')).toHaveCount(0)
    await expect(window.getByTestId('explain-text')).not.toBeEmpty()
  })
})

/**
 * 推理型模型想满了 90 秒还没开始写（v2.1-M4-7）：**不自动重试**，卡片上给「重新生成」让用户自己决定（Xixi 2026-11-27）。
 * "不自动重试"本身在单测里钉着（`isRetryableStreamError` + 经过 streamWithRetry 只开一次流 + runner 只开一次）；
 * 这里钉卡片上看得见的那一半。
 */
test.describe('讲解 · 推理型模型想满了', () => {
  // 先"想" 1.5 秒再报：点「重新生成」之后看得到卡片回到"正在生成"那一段
  test.use({ fakeStreamThinkTimeout: true, fakeStreamThink: 1_500 })

  test('提醒样式 + 说清没有自动再试 + 按钮叫「重新生成」，点了真的再生成一次', async ({ window }) => {
    await loadTranscript(window)
    await explain(window, 'college', 'none')

    const err = window.getByTestId('lookup-error')
    await expect(err).toHaveAttribute('data-code', 'LLM_THINKING_TIMEOUT')
    await expect(err).toContainText('没有自动再试')
    await expect(err).toHaveAttribute('data-tone', 'warn')
    await expect(window.getByTestId('lookup-error-title')).toHaveCSS('color', 'rgb(138, 90, 0)')
    await expect(err).toHaveAttribute('role', 'status')
    const regen = window.getByTestId('lookup-retry')
    await expect(regen).toHaveText('重新生成')

    // 点了真的再走一遍：卡片回到"正在生成"（错误块消失），1.5 秒后替身再报同一个错
    await regen.click()
    await expect(window.getByTestId('explain')).toHaveAttribute('data-status', 'streaming')
    await expect(window.getByTestId('lookup-error')).toHaveCount(0)
    await expect(window.getByTestId('lookup-error')).toHaveAttribute('data-code', 'LLM_THINKING_TIMEOUT')
  })
})

/**
 * 讲解写到一半撞上长度上限（v2.1-M4-3）。
 *
 * ⚠️ 这一条证的是**接线**，判据（认哪几个 finish_reason / stop_reason）在
 * `tests/unit/llm-stream.test.ts` 里。替身的 `truncateAfter` 模拟的是
 * "provider 已经判出来了"之后的样子：分片交完、再抛 `LLM_TRUNCATED`。
 *
 * 要钉的三件，任何一件松了都是"全绿但是错的"：
 *   · 半篇**留在屏幕上**（§6.5「保留已生成的部分」）；
 *   · 错误码是 `LLM_TRUNCATED`，不是笼统的失败；
 *   · **库里没有这一行**——这是整件事的目的，不入库才不会"永远是断的"。
 */
test.describe('讲解 · 写到一半被截断', () => {
  test.use({ fakeStreamTruncate: 3 })

  test('半篇留在屏幕上、说清没保存、按钮叫「重新生成」，缓存和生词本都没写', async ({
    window,
    userDataDir,
  }) => {
    await loadTranscript(window)
    await explain(window, 'college', 'error')

    const err = window.getByTestId('lookup-error')
    await expect(err).toHaveAttribute('data-code', 'LLM_TRUNCATED')
    // Xixi 2026-11-13 定的原文：只陈述发生了什么，不暗示重新生成就能好
    await expect(err).toContainText('讲解太长，写到一半被截断了，已显示的部分没有保存。')
    await expect(window.getByTestId('lookup-retry')).toHaveText('重新生成')

    /*
      ⚠️ 提醒样式，不是报错样式（Xixi 2026-11-23 定）。
      两层都要钉：`data-tone` 管"组件判对了"，计算后的颜色管"CSS 真的生效了"——
      只看 class / attribute 的话，样式表里那条规则被删掉也照样绿。
      长相是出错说明的统一样子（设计稿 Errors）：圆点 + 粗体标题带颜色，没有底色块。
      标题是 --warn #8a5a00；报错的 --bad 是 #b3261e（阳性对照在 lookup.spec 的 key 不对那条）。
    */
    await expect(err).toHaveAttribute('data-tone', 'warn')
    await expect(window.getByTestId('lookup-error-title')).toHaveText('这篇讲解没有写完')
    await expect(window.getByTestId('lookup-error-title')).toHaveCSS('color', 'rgb(138, 90, 0)')
    await expect(err).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
    await expect(err).toHaveAttribute('role', 'status')

    // 半篇还在：替身每片 12 字、第 3 片后截断，所以是非空、但不是整篇
    const shown = (await window.getByTestId('explain-text').textContent()) ?? ''
    expect(shown.length).toBeGreaterThan(0)
    expect(shown).not.toContain('在这个视频里')

    // ⚠️ 整件事的目的：断掉的那篇不入缓存
    expect(explainCount(userDataDir)).toBe(0)

    // 收藏只能收词典部分，和取消之后同一个口径
    await expect(window.getByTestId('lookup-save')).toHaveText('收藏（仅词典部分）')
  })
})

/**
 * 讲解随收藏存入生词本（v2.1-M3-5 §6.8）。
 *
 * ## 这一组和 store 层那一组的分工
 *
 * `tests/unit/lookup-store.test.ts` 数的是"`saveVocab` 收到的那张卡里有没有讲解"
 * ——那是**规则**。这一组走的是真路径：按钮文案、真的写进了 SQLite、
 * 存进去的内容和屏幕上那篇一字不差。
 *
 * ⚠️ 两边都要有：规则对了而接线没接上（比如界面 disabled 把按钮挡住了），
 * store 层那一组照样全绿。
 */
test.describe('讲解 · 随收藏存入', () => {
  /** 读出生词本里那一条的讲解快照 */
  function savedExplain(userDataDir: string): {
    text: string
    model: string
    promptVersion: number
  } | null {
    const row = readDb(userDataDir, (db) =>
      db.prepare('SELECT card_json FROM vocab_items').get(),
    ) as { card_json: string } | undefined
    if (!row) return null
    return JSON.parse(row.card_json).explain ?? null
  }

  test('跑完之后收藏：按钮回到普通「收藏到生词本」，讲解跟着存进去', async ({
    window,
    userDataDir,
  }) => {
    await loadTranscript(window)
    await explain(window, 'college')

    /*
      ⚠️⚠️ Xixi 2026-11-06 定：`done` 之后按钮**恢复成普通的「收藏到生词本」**，
      旁边那句"讲解不会跟着存下来"要消失。
      M3-4 期间它一直写着「收藏（仅词典部分）」——那时讲解真的没存，
      文案是诚实的；现在存了，还写着那句就是在骗人（反过来的那种骗）。
    */
    await expect(window.getByTestId('lookup-save')).toHaveText('收藏到生词本')
    await expect(window.getByTestId('lookup-save')).toHaveAttribute('data-with-explain', 'true')
    await expect(window.getByTestId('lookup-save-dict-only')).toHaveCount(0)

    const shown = await window.getByTestId('explain-text').textContent()
    await window.getByTestId('lookup-save').click()
    await expect(window.getByTestId('lookup-save')).toHaveAttribute('data-saved', 'true')

    /*
      存下来的那一篇要和**屏幕上那一篇**一字不差（去掉 `**` 粗体标记）。
      松成"存了点东西"的话，"只存了前半截""存成了别的词那篇"都抓不到。
    */
    const snapshot = savedExplain(userDataDir)
    expect(snapshot).not.toBeNull()
    expect(snapshot!.text.replace(/\*\*/g, '')).toBe(shown)
    // 和缓存里那一行也是同一篇（两边各存各的话，重新解词之后就对不上了）
    const cached = readDb(userDataDir, (db) =>
      db.prepare('SELECT text, model, prompt_version FROM ai_explains').get(),
    ) as { text: string; model: string; prompt_version: number }
    expect(snapshot!.text).toBe(cached.text)
    expect(snapshot!.model).toBe(cached.model)
    expect(snapshot!.promptVersion).toBe(cached.prompt_version)
  })

  /**
   * ⚠️⚠️ **取消留下的半篇一个字都不许进生词本。**
   *
   * 这一边比缓存那一边更难发现：生词本里的半篇是**复习时**才翻到的，
   * 那时早就没人记得当初点过取消——看上去就是"这个词的讲解本来就这么短"。
   */
  test.describe('取消之后收藏', () => {
    test.use({ fakeStreamMs: 120 })

    test('半截讲解不进生词本，按钮和提示都说得出来', async ({ window, userDataDir }) => {
      await loadTranscript(window)
      await explain(window, 'college', 'none')
      await expect(window.getByTestId('explain-text')).not.toBeEmpty()
      await window.getByTestId('explain-cancel').click()
      await expect(window.getByTestId('explain')).toHaveAttribute('data-status', 'cancelled')

      await expect(window.getByTestId('lookup-save')).toHaveText('收藏（仅词典部分）')
      await expect(window.getByTestId('lookup-save-dict-only')).toContainText('讲解不会跟着存下来')

      await window.getByTestId('lookup-save').click()
      await expect(window.getByTestId('lookup-save')).toHaveAttribute('data-saved', 'true')
      await expect(window.getByTestId('lookup-save-dict-only')).toContainText('讲解没有跟着存下来')

      expect(savedExplain(userDataDir)).toBeNull()
      // 缓存也没写（§6.5 那条，这里顺手再钉一遍）
      expect(explainCount(userDataDir)).toBe(0)
    })
  })

  /**
   * 整句和"词典查不到的词"重新可收藏（v2.1-M3-5）。
   *
   * M3-4 期间它们一律收不了——那会儿讲解还没拷进来，收了就是一张空卡
   * （Xixi 当时接受了这个代价，M3-5 恢复）。
   */
  test('整句：有讲解之后收得了，存下来的是讲解那一篇', async ({ window, userDataDir }) => {
    await loadTranscript(window)
    const sentence = 'I never graduated from college.'

    await selectText(window, sentence)
    await expect(window.getByTestId('lookup-kind')).toHaveText('句子')
    // 还没解析时不给收藏，提示说清下一步该干什么
    await expect(window.getByTestId('lookup-save-blocked')).toContainText('先让 AI 解析')
    await expect(window.getByTestId('lookup-save')).toHaveCount(0)

    await window.getByTestId('lookup-ai').click()
    await expect(window.getByTestId('explain')).toHaveAttribute('data-status', 'done', {
      timeout: 15_000,
    })

    await expect(window.getByTestId('lookup-save')).toHaveText('收藏到生词本')
    await window.getByTestId('lookup-save').click()
    await expect(window.getByTestId('lookup-save')).toHaveAttribute('data-saved', 'true')

    const row = readDb(userDataDir, (db) =>
      db.prepare('SELECT kind, card_json FROM vocab_items').get(),
    ) as { kind: string; card_json: string }
    expect(row.kind).toBe('sentence')
    expect(JSON.parse(row.card_json).explain.text.length).toBeGreaterThan(0)
  })
})

/**
 * 重新解词 → 生词本里那份快照跟着更新（v2.1-M3-5，Xixi 2026-11-06 定：
 * "我主动重新解词，说明要新的"）。
 *
 * ## ⚠️⚠️ 这一组必须有阳性对照
 *
 * 离线替身是**确定性**的：重新生成一次，文本和原来那篇**一模一样**。
 * 所以"生词本里那份更新了"这件事，光比内容是证明不了的——
 * 不更新的那个版本照样全绿（v2 §11a 的教训）。
 * 办法：收藏之后**把库里那一份改成标记串**，再重新解词：
 * 生词本里的标记串消失了 = 它真的被新生成的那一篇换掉了。
 */
test.describe('讲解 · 重新解词更新生词本', () => {
  /** 把生词本里那条的讲解正文改成一个标记串（阳性对照，见 fixtures 的 writeDb） */
  function stampVocabExplain(userDataDir: string, stamp: string): void {
    const n = writeDb(userDataDir, (db) => {
      const row = db.prepare('SELECT id, card_json FROM vocab_items').get() as {
        id: number
        card_json: string
      }
      const card = JSON.parse(row.card_json)
      card.explain = { ...card.explain, text: stamp }
      return db
        .prepare('UPDATE vocab_items SET card_json = ? WHERE id = ?')
        .run(JSON.stringify(card), row.id)
    })
    expect(n.changes).toBe(1)
  }

  function vocabRow(userDataDir: string): {
    id: number
    created_at: number
    kind: string
    context: string | null
    search_text: string | null
    card: { explain: { text: string } | null }
  } {
    const row = readDb(userDataDir, (db) =>
      db
        .prepare('SELECT id, created_at, kind, context, search_text, card_json FROM vocab_items')
        .get(),
    ) as {
      id: number
      created_at: number
      kind: string
      context: string | null
      search_text: string | null
      card_json: string
    }
    return { ...row, card: JSON.parse(row.card_json) }
  }

  test('已收藏的词重新解词：生词本里那份换成新的，复习进度一个字不动', async ({
    window,
    userDataDir,
  }) => {
    await loadTranscript(window)
    await explain(window, 'college')
    await window.getByTestId('lookup-save').click()
    await expect(window.getByTestId('lookup-save')).toHaveAttribute('data-saved', 'true')

    // 装作这条已经复习过几轮：下面要证明重新解词没动它
    writeDb(userDataDir, (db) =>
      db
        .prepare(
          'UPDATE review_state SET easiness = 2.8, interval_days = 15, repetitions = 3, due_at = ?',
        )
        .run(1_900_000_000_000),
    )
    const before = vocabRow(userDataDir)

    // 阳性对照：把生词本里那篇改成一个不可能被生成出来的标记串
    stampVocabExplain(userDataDir, '【旧快照·如果这串还在就说明没更新】')

    // 重新解词（卡片还开着，走讲解块里那颗按钮）
    await window.getByTestId('explain-regenerate').click()
    await expect(window.getByTestId('explain')).toHaveAttribute('data-status', 'done', {
      timeout: 15_000,
    })

    const shown = await window.getByTestId('explain-text').textContent()
    await expect
      .poll(() => vocabRow(userDataDir).card.explain?.text, { timeout: 5000 })
      .not.toContain('【旧快照')

    const after = vocabRow(userDataDir)
    // 换成的是**这次屏幕上这一篇**，不是随便换了点什么
    expect(after.card.explain!.text.replace(/\*\*/g, '')).toBe(shown)
    // 还是同一条（不许多出一行）
    expect(
      readDb(userDataDir, (db) => db.prepare('SELECT COUNT(*) n FROM vocab_items').get()),
    ).toEqual({ n: 1 })
    expect(after.id).toBe(before.id)
    expect(after.created_at).toBe(before.created_at)
    expect(after.kind).toBe(before.kind)
    expect(after.context).toBe(before.context)

    /*
      ⚠️⚠️ **复习进度一个字都不许动。**
      动了的表现是：补一篇讲解把攒了三个月的间隔清回第一天，不报错，
      而且要等到下一次复习才看得出来——那时谁都不会想到是解词干的。
    */
    expect(
      readDb(userDataDir, (db) =>
        db.prepare('SELECT easiness, interval_days, repetitions, due_at FROM review_state').get(),
      ),
    ).toEqual({ easiness: 2.8, interval_days: 15, repetitions: 3, due_at: 1_900_000_000_000 })

    // search_text 跟着重算：词典释义不许在这一步丢掉
    expect(after.search_text).toContain('大学')
  })

  /** 没收藏过的词解一次 → 生词本里不许凭空多出一条 */
  test('没收藏过的词重新解词：生词本仍然是空的', async ({ window, userDataDir }) => {
    await loadTranscript(window)
    await explain(window, 'college')
    await window.getByTestId('explain-regenerate').click()
    await expect(window.getByTestId('explain')).toHaveAttribute('data-status', 'done', {
      timeout: 15_000,
    })

    expect(
      readDb(userDataDir, (db) => db.prepare('SELECT COUNT(*) n FROM vocab_items').get()),
    ).toEqual({ n: 0 })
  })

  test.describe('词形折叠过的词', () => {
    // ⚠️ 真 dict.db：折叠规则是从真库里数出来的（同「讲解 · 词形折叠」那一组）
    test.use({ fakeDict: null })

    test('went 收藏、讲解挂在 go 上：重新解词照样更新得到', async ({ window, userDataDir }) => {
      await loadTranscript(window)
      /*
        ⚠️ 从**搜索框**查，不是划词：字幕替身里没有 "went" 这个词形，
        划词那条路会直接报"全文里找不到"。搜索框那条路同样走完整的折叠逻辑。
      */
      await window.getByTestId('dict-search-input').fill('went')
      await window.getByTestId('dict-search-input').press('Enter')
      await expect(window.getByTestId('lookup-card')).toHaveAttribute('data-status', 'ready')
      await window.getByTestId('lookup-ai').click()
      await expect(window.getByTestId('explain')).toHaveAttribute('data-status', 'done', {
        timeout: 15_000,
      })

      expect(
        readDb(userDataDir, (db) => db.prepare('SELECT key, term FROM ai_explains').get()),
      ).toEqual({ key: 'go', term: 'go' })

      await window.getByTestId('lookup-save').click()
      await expect(window.getByTestId('lookup-save')).toHaveAttribute('data-saved', 'true')
      /*
        ⚠️⚠️ 生词本里存的是**用户查的那个词形**（went），缓存里存的是原型（go）。
        两边不一样，这正是"拿谁去找生词本"的全部难点——拿原型去找的表现是
        什么都不做、不报错。
      */
      expect(
        readDb(userDataDir, (db) => db.prepare('SELECT term FROM vocab_items').get()),
      ).toEqual({ term: 'went' })

      stampVocabExplain(userDataDir, '【旧快照·折叠路径】')
      await window.getByTestId('explain-regenerate').click()
      await expect(window.getByTestId('explain')).toHaveAttribute('data-status', 'done', {
        timeout: 15_000,
      })

      await expect
        .poll(() => vocabRow(userDataDir).card.explain?.text, { timeout: 5000 })
        .not.toContain('【旧快照')
    })
  })
})

/**
 * 设置页「清除全部 AI 解词记录」（v2.1-M3-5 §6.5）。
 *
 * ## ⚠️⚠️ 阳性对照是这一组的全部要点（Xixi 2026-11-06 要求）
 *
 * "清完 0 行"这件事，在**一行都没有的库**上永远成立——于是"清除根本没生效"
 * 这个缺陷照样全绿（v2 §11a 的教训）。所以每条都要：
 * 清之前 `ai_explains` **有行**、清完 **0 行**、而且**生词本里那篇讲解
 * 还在、一字不变**。
 */
test.describe('设置页 · 清除 AI 解词记录', () => {
  async function openSettings(page: Page) {
    await page.getByTestId('settings-open').click()
    await expect(page.getByTestId('explain-settings')).toBeVisible()
  }

  test('清掉缓存，生词本里那篇讲解一字不变', async ({ window, userDataDir }) => {
    await loadTranscript(window)
    await explain(window, 'college')
    await window.getByTestId('lookup-save').click()
    await expect(window.getByTestId('lookup-save')).toHaveAttribute('data-saved', 'true')
    await window.getByTestId('lookup-close').click()

    // 清之前：缓存里**有**行，生词本里那篇讲解记下来
    expect(explainCount(userDataDir)).toBe(1)
    const before = readDb(userDataDir, (db) =>
      db.prepare('SELECT card_json, search_text FROM vocab_items').get(),
    ) as { card_json: string; search_text: string }
    const savedText: string = JSON.parse(before.card_json).explain.text
    expect(savedText.length).toBeGreaterThan(0)

    await openSettings(window)
    await expect(window.getByTestId('explain-settings')).toHaveAttribute('data-count', '1')
    await expect(window.getByTestId('explain-cache-usage')).toContainText('1 条讲解')

    /*
      ⚠️ 二次确认：一颗按钮点一下就把花过钱的东西清光，不该这么轻易。
      而且确认框里**必须**写明"生词本不受影响"——用户赌的是自己攒了几个月的生词本，
      不说清的后果不是数据丢了，是没人敢点（这个出口等于不存在）。
    */
    await window.getByTestId('explain-clear').click()
    await expect(window.getByTestId('explain-confirm')).toBeVisible()
    await expect(window.getByTestId('explain-confirm-vocab-safe')).toContainText('生词本不受影响')
    // 缓存这时候还一行没动（确认之前什么都不许发生）
    expect(explainCount(userDataDir)).toBe(1)

    await window.getByTestId('explain-confirm-ok').click()
    await expect(window.getByTestId('explain-cleared')).toContainText('已清除 1 条')

    // 清完：0 行
    await expect.poll(() => explainCount(userDataDir), { timeout: 5000 }).toBe(0)
    await expect(window.getByTestId('explain-settings')).toHaveAttribute('data-count', '0')

    /*
      ⚠️⚠️ **生词本里那篇讲解还在，而且一字不变。**
      比的是字符串本身，不是"还有东西"：靠外键引用实现的那个版本会让
      生词本整个掏空，而只删了一半的版本会让它变成半篇——两种都要抓到。
    */
    const after = readDb(userDataDir, (db) =>
      db.prepare('SELECT card_json, search_text FROM vocab_items').get(),
    ) as { card_json: string; search_text: string }
    expect(JSON.parse(after.card_json).explain.text).toBe(savedText)
    expect(after.search_text).toBe(before.search_text)
  })

  test('取消确认 → 一行都不删', async ({ window, userDataDir }) => {
    await loadTranscript(window)
    await explain(window, 'college')
    await window.getByTestId('lookup-close').click()
    expect(explainCount(userDataDir)).toBe(1)

    await openSettings(window)
    await window.getByTestId('explain-clear').click()
    await window.getByTestId('explain-confirm-cancel').click()

    await expect(window.getByTestId('explain-confirm')).toHaveCount(0)
    expect(explainCount(userDataDir)).toBe(1)
    await expect(window.getByTestId('explain-cleared')).toHaveCount(0)
  })

  /** 一条都没有时按钮是禁用的：点下去什么都不会发生，还让人以为清过了 */
  test('缓存为空时按钮禁用', async ({ window }) => {
    await openSettings(window)
    await expect(window.getByTestId('explain-settings')).toHaveAttribute('data-count', '0')
    await expect(window.getByTestId('explain-clear')).toBeDisabled()
  })

  /**
   * 清掉之后再查同一个词：**重新生成**（不是报错、也不是空白）。
   * 阳性对照：清之前先把库里那篇改成标记串，清完重新解词时它不该再出现。
   */
  test('清掉之后再查同一个词：重新生成一篇', async ({ window, userDataDir }) => {
    await loadTranscript(window)
    await explain(window, 'college')
    const n = writeDb(userDataDir, (db) =>
      db.prepare("UPDATE ai_explains SET text = '【被清掉的那一篇】'").run(),
    )
    expect(n.changes).toBe(1)
    await window.getByTestId('lookup-close').click()

    await openSettings(window)
    await window.getByTestId('explain-clear').click()
    await window.getByTestId('explain-confirm-ok').click()
    await expect(window.getByTestId('explain-cleared')).toBeVisible()
    await window.getByTestId('settings-close').click()

    await explain(window, 'college')
    await expect(window.getByTestId('explain-text')).not.toContainText('【被清掉的那一篇】')
    await expect(window.getByTestId('explain-text')).not.toBeEmpty()
    // 新生成的那一篇又入库了
    expect(explainCount(userDataDir)).toBe(1)
  })
})
