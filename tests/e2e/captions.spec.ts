import { _electron } from '@playwright/test'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  closeTranscriptInfo,
  CAPTIONS_FIXTURE,
  PUNCTUATED_CAPTIONS_FIXTURE,
  expect,
  openTranscriptInfo,
  readDb,
  shoot,
  test,
  fillUrl,
  nativePlay,
  positionMs,
} from './fixtures'

/** 手动再起一个 Electron 实例时要用（验证"关掉应用、换个配置再打开"这类场景） */
const E2E_ROOT = resolve(import.meta.dirname, '../..')

/**
 * M3 抓字幕的 E2E。字幕来源用本地 json3 替身：离线、确定性。
 * 真实 yt-dlp 抓取见 captions-live.spec.ts（npm run e2e:live）。
 * 全文视图的交互（高亮/回切/滚动）在 transcript.spec.ts。
 */

const URL = 'https://www.youtube.com/watch?v=UF8uR6Z6KLc'

test('抓到字幕后在界面上显示出来', async ({ window }) => {
  await fillUrl(window, URL)
  await window.getByTestId('load-button').click()

  await expect(window.locator('[data-testid="transcript"][data-status="ready"]')).toBeVisible()

  const sentences = window.getByTestId('sentence')
  await expect(sentences.first()).toBeVisible()
  expect(await sentences.count()).toBeGreaterThan(5)

  // 显示的得是真字幕文本，不是占位符
  await expect(sentences.first()).toContainText(/\w/)
  await expect(window.getByTestId('transcript-error')).toHaveCount(0)

  const shot = await shoot(window, 'captions-ready')
  expect(existsSync(shot)).toBe(true)
})

test('标出字幕来源与是否带词级时间', async ({ window }) => {
  await fillUrl(window, URL)
  await window.getByTestId('load-button').click()
  await expect(window.locator('[data-testid="transcript"][data-status="ready"]')).toBeVisible()

  // fixture 是自动字幕，带词级时间
  // v2-M5：这些信息搬进了「更多…」浮层（§7.1 第 7 条），先点开再验。
  // 验的是同一批元素、同一句文案，只是多了一步「怎么找到它」。
  await openTranscriptInfo(window)
  await expect(window.getByTestId('caption-source')).toHaveText('自动字幕 (ASR)')
  await expect(window.getByTestId('word-timings')).toHaveText('每个词一个时间')
})

test('句子数与字幕条数都如实标出来', async ({ window }) => {
  await fillUrl(window, URL)
  await window.getByTestId('load-button').click()
  await expect(window.locator('[data-testid="transcript"][data-status="ready"]')).toBeVisible()

  const panel = window.locator('[data-testid="transcript"]')
  const units = Number(await panel.getAttribute('data-unit-count'))
  const cues = Number(await panel.getAttribute('data-cue-count'))

  expect(units).toBeGreaterThan(0)
  expect(await window.getByTestId('sentence').count()).toBe(units)
  // v2-M5：这些信息搬进了「更多…」浮层（§7.1 第 7 条），先点开再验。
  // 验的是同一批元素、同一句文案，只是多了一步「怎么找到它」。
  await openTranscriptInfo(window)
  await expect(window.getByTestId('unit-count')).toHaveText(`${units} 句`)
  // 字幕条数不再显示（设计稿 PopMask 的字幕信息只有三行），只挂在字幕栏的属性上
  expect(cues).toBeGreaterThan(0)
})

test('第二次贴同一个链接直接读本地库', async ({ window }) => {
  await fillUrl(window, URL)
  await window.getByTestId('load-button').click()
  await expect(window.locator('[data-testid="transcript"][data-status="ready"]')).toBeVisible()
  // 第一次是现抓的
  // v2-M5：这些信息搬进了「更多…」浮层（§7.1 第 7 条），先点开再验。
  // 验的是同一批元素、同一句文案，只是多了一步「怎么找到它」。
  await openTranscriptInfo(window)
  await expect(window.getByTestId('transcript')).toHaveAttribute('data-cached', 'false')
  const units = await window.getByTestId('sentence').count()

  await fillUrl(window, URL)
  await window.getByTestId('load-button').click()
  // 点「加载」那一下落在浮层外面，浮层会收起来（和点别处一样），所以再点开
  await openTranscriptInfo(window)
  await expect(window.getByTestId('transcript')).toHaveAttribute('data-cached', 'true')
  // 读缓存也要有同样的内容，不能只是标记变了
  expect(await window.getByTestId('sentence').count()).toBe(units)
})

// test.use 只能在文件/describe 层级用，不能写在用例体里
test.describe('没有字幕的视频', () => {
  test.use({ fixtureCaptions: 'none' })

  test('给出明确提示而不是空白', async ({ window }) => {
    await fillUrl(window, URL)
    await window.getByTestId('load-button').click()

    await expect(window.getByTestId('transcript-error')).toContainText('这个视频没有英文字幕')
    await expect(window.getByTestId('sentence')).toHaveCount(0)
  })
})

test('非法链接不会去抓字幕', async ({ window }) => {
  await fillUrl(window, 'https://vimeo.com/12345')
  await window.getByTestId('load-button').click()

  // 链接不对时人还在首屏（v2.2），错误就说在输入框下面；播放视图不会打开
  await expect(window.getByTestId('player-error')).toContainText('YouTube')
  await expect(window.getByTestId('play-page')).toHaveAttribute('data-view', 'home')
  await expect(window.getByTestId('captions-progress')).not.toBeVisible()
  await expect(window.getByTestId('sentence')).toHaveCount(0)
})

/**
 * 字幕预处理：自动字幕先补标点再断句，人工字幕走原路径。
 *
 * 用的是离线假模型（SHADOW_FAKE_LLM）。它当然不懂英语，但它严格遵守
 * 我们对真实模型的那条硬性要求——一个词都不改。这里要验的正是链路：
 * 补标点 → 贴回带时间戳的词 → 按标点断句 → 落库 → 第二次不再补。
 */
test.describe('字幕预处理 · 自动字幕补标点', () => {
  test('ASR 字幕补完标点后，全文里真的出现了句子', async ({ window }) => {
    await fillUrl(window, URL)
    await window.getByTestId('load-button').click()
    await expect(window.locator('[data-testid="transcript"][data-status="ready"]')).toBeVisible()

    // v2-M5：这些信息搬进了「更多…」浮层（§7.1 第 7 条），先点开再验。
    // 验的是同一批元素、同一句文案，只是多了一步「怎么找到它」。
    await openTranscriptInfo(window)
    await expect(window.getByTestId('caption-source')).toHaveText('自动字幕 (ASR)')
    await expect(window.getByTestId('punctuated')).toHaveText('已补标点')

    // 原始 ASR 通篇没有一个句号；现在每一句都该是以句末标点收尾的
    const texts = await window.getByTestId('sentence').allTextContents()
    expect(texts.length).toBeGreaterThan(1)
    expect(texts.filter((t) => /[.!?]$/.test(t.trim())).length).toBeGreaterThan(texts.length / 2)

    await shoot(window, 'captions-punctuated')
  })

  test('补标点的结果按视频存进库，同一个视频只补一次', async ({ window, userDataDir }) => {
    await fillUrl(window, URL)
    await window.getByTestId('load-button').click()
    await expect(window.locator('[data-testid="transcript"][data-status="ready"]')).toBeVisible()

    const rows = readDb(userDataDir, (db) =>
      db.prepare('SELECT video_id, source_hash, text FROM punctuation').all(),
    ) as Array<{ video_id: string; source_hash: string; text: string }>

    expect(rows).toHaveLength(1)
    expect(rows[0].video_id).toBe('UF8uR6Z6KLc')
    expect(rows[0].source_hash).not.toBe('')
    expect(rows[0].text).toMatch(/[.!?]/)

    // 再贴一次同一个链接：读本地库，带标点的句子一字不差地回来
    const before = await window.getByTestId('sentence').allTextContents()
    await fillUrl(window, URL)
    await window.getByTestId('load-button').click()
    // v2-M5：这些信息搬进了「更多…」浮层（§7.1 第 7 条），先点开再验。
    // 验的是同一批元素、同一句文案，只是多了一步「怎么找到它」。
    await openTranscriptInfo(window)
    await expect(window.getByTestId('transcript')).toHaveAttribute('data-cached', 'true')
    await expect(window.getByTestId('punctuated')).toHaveText('已补标点')
    expect(await window.getByTestId('sentence').allTextContents()).toEqual(before)
  })

  test.describe('没配 LLM（离线回退）', () => {
    test.use({ punctuate: false })

    test('照样抓得到、断得了句，只是标出"未补标点"', async ({ window }) => {
      await fillUrl(window, URL)
      await window.getByTestId('load-button').click()
      await expect(window.locator('[data-testid="transcript"][data-status="ready"]')).toBeVisible()

      await expect(window.getByTestId('transcript-error')).toHaveCount(0)
      // v2-M5：这些信息搬进了「更多…」浮层（§7.1 第 7 条），先点开再验。
      // 验的是同一批元素、同一句文案，只是多了一步「怎么找到它」。
      await openTranscriptInfo(window)
      await expect(window.getByTestId('punctuated')).toHaveText('未补标点')
      expect(await window.getByTestId('sentence').count()).toBeGreaterThan(5)

      // 降级也要看得见：说明里要有可行动的出路，不是只给一个徽章。
      // 「还没配 AI」这一种不另起一行原因（正文和按钮说的就是它），错误码在 data-code 上
      await closeTranscriptInfo(window)
      await expect(window.getByTestId('auto-caption-note')).toHaveAttribute('data-code', 'NO_LLM_KEY')
      await expect(window.getByTestId('auto-caption-settings')).toHaveText('去设置配置 AI')
      await expect(window.getByTestId('punctuation-note')).toHaveCount(0)
      await shoot(window, 'captions-not-punctuated')
    })
  })

  test.describe('补标点的模型调不通', () => {
    test.use({ fakeLlm: 'auth' })

    test('key 报错时安静回退，字幕不能因此打不开', async ({ window, userDataDir }) => {
      await fillUrl(window, URL)
      await window.getByTestId('load-button').click()
      await expect(window.locator('[data-testid="transcript"][data-status="ready"]')).toBeVisible()

      await expect(window.getByTestId('transcript-error')).toHaveCount(0)
      // v2-M5：这些信息搬进了「更多…」浮层（§7.1 第 7 条），先点开再验。
      // 验的是同一批元素、同一句文案，只是多了一步「怎么找到它」。
      await openTranscriptInfo(window)
      await expect(window.getByTestId('punctuated')).toHaveText('未补标点')
      expect(await window.getByTestId('sentence').count()).toBeGreaterThan(5)

      // 失败的结果绝不能进缓存——进去了就永远没有重试的机会
      const rows = readDb(userDataDir, (db) => db.prepare('SELECT * FROM punctuation').all())
      expect(rows).toHaveLength(0)
    })
  })

  test.describe('人工字幕', () => {
    test.use({ fixtureCaptions: PUNCTUATED_CAPTIONS_FIXTURE })

    test('自带标点，走原路径，界面上不出现补标点这件事', async ({ window, userDataDir }) => {
      await fillUrl(window, URL)
      await window.getByTestId('load-button').click()
      await expect(window.locator('[data-testid="transcript"][data-status="ready"]')).toBeVisible()

      // v2-M5：这些信息搬进了「更多…」浮层（§7.1 第 7 条），先点开再验。
      // 验的是同一批元素、同一句文案，只是多了一步「怎么找到它」。
      await openTranscriptInfo(window)
      await expect(window.getByTestId('caption-source')).toHaveText('人工字幕')
      await expect(window.getByTestId('punctuated')).toHaveCount(0)
      await expect(window.getByTestId('sentence').first()).toHaveText(
        'Today I want to tell you three stories from my life.',
      )

      // 一次模型都没碰
      const rows = readDb(userDataDir, (db) => db.prepare('SELECT * FROM punctuation').all())
      expect(rows).toHaveLength(0)
    })
  })

  /**
   * **自带标点的自动字幕**（v2-M0 §2.2，BACKLOG #5）。
   *
   * YouTube 新版 ASR 已经自带标点和大小写，但来源仍如实报成 `auto`。
   * 老判据只看来源，于是这类字幕每次打开都被送去补一遍——
   * 白花钱，而且模型在已有标点的文本上更爱改词，实测某视频对齐率掉到 33%、
   * 整段被 `LLM_BAD_OUTPUT` 弃用，**反而不如不补**。2026-10-02 那次 OpenAI 429
   * 也是这么攒出来的：那批请求本来就不该发。
   *
   * ⚠️ 这个组合替身自己凑不出来：v2-M0 之后"按内容推断来源"和"自带标点"
   * 是同一个函数，判成 auto 就意味着标点不够。所以显式指定 source。
   */
  test.describe('自带标点的自动字幕', () => {
    test.use({ fixtureCaptions: PUNCTUATED_CAPTIONS_FIXTURE, fixtureSource: 'auto' })

    test('如实标成自动字幕，但不去补标点，徽章显示「自带标点」', async ({
      window,
      userDataDir,
    }) => {
      await fillUrl(window, URL)
      await window.getByTestId('load-button').click()
      await expect(window.locator('[data-testid="transcript"][data-status="ready"]')).toBeVisible()

      // source 如实保留（这是 ASR），只是不送去补标点
      // v2-M5：这些信息搬进了「更多…」浮层（§7.1 第 7 条），先点开再验。
      // 验的是同一批元素、同一句文案，只是多了一步「怎么找到它」。
      await openTranscriptInfo(window)
      await expect(window.getByTestId('caption-source')).toHaveText('自动字幕 (ASR)')
      await expect(window.getByTestId('punctuated')).toHaveText('自带标点')
      await expect(window.getByTestId('punctuated')).toHaveAttribute(
        'data-own-punctuation',
        'true',
      )
      await expect(window.getByTestId('punctuated')).toHaveAttribute(
        'title',
        'YouTube 字幕已带标点，无需 AI 补标点',
      )

      // 不是降级，所以不该出现那条解释"为什么没有标点"的提示
      await expect(window.getByTestId('punctuation-note')).toHaveCount(0)

      /**
       * 「补标点」按钮仍然在，而且能点。
       *
       * 这条规则是**替用户省钱**，不是**替用户做主**：判错的时候
       * （比如字幕标点其实很烂、但密度够了）用户得有办法强制再补一次。
       * 没有这个出口的话，一旦判错就彻底没救了。
       */
      await expect(window.getByTestId('repunctuate')).toBeVisible()
      await expect(window.getByTestId('repunctuate')).toBeEnabled()
      await expect(window.getByTestId('repunctuate')).toHaveText('补标点')

      // 文本原样留着，没被模型改过
      await expect(window.getByTestId('sentence').first()).toHaveText(
        'Today I want to tell you three stories from my life.',
      )

      // 最要紧的一条：一次模型都没碰（替身 LLM 是开着的，有机会被调用）
      const rows = readDb(userDataDir, (db) => db.prepare('SELECT * FROM punctuation').all())
      expect(rows).toHaveLength(0)
    })

    /**
     * 手动那个按钮不受这条规则管——用户明知道带标点还想再补，是他的选择。
     *
     * ⚠️ 这条**没有**在 E2E 里验，是因为手头没有合适的替身：
     * `punctuated-en.json3` 每个 cue 只有**一个"词"=整句**（它代表的是
     * 人工字幕那种"整句时间、没有词级时间"），逐词贴回时一个都对不上、
     * 覆盖率恒为 0，补标点必然以 `LLM_BAD_OUTPUT` 告终。
     * 那是替身的形状决定的，和「force 绕不绕过规则」没有关系。
     *
     * 这条行为由 `tests/unit/captions-service.test.ts` 里两条用例覆盖，
     * 而且**比 E2E 更严密**——它们直接数模型被调用了几次。
     * 真要补一条 E2E，得先造一份"带词级时间 + 自带标点"的 ASR 形状替身。
     */
  })
})

/**
 * 真机上报出来的那条路径。之前所有用例都是"一上来就带着 LLM 抓"，
 * 所以这条一直没走到：
 *
 *   补标点功能上线**之前**就抓过的视频 → 库里 punctuated = 0
 *   → 后来配好了 key 再打开 → 缓存命中、直接端出旧结果
 *   → 「未补标点」+「读自本地库」，重载多少次都一样。
 *
 * 这里用两个 Electron 实例共用同一个 userData 来复现：
 * 第一个关掉补标点（= 老版本），第二个打开（= 现在）。
 */
test.describe('字幕预处理 · 旧缓存补课', () => {
  test.use({ punctuate: false })

  test('功能上线前就缓存过的视频，配好 key 再打开会自动补上标点', async ({
    window,
    userDataDir,
  }) => {
    // ① 老版本：抓过、存了、没补标点
    await fillUrl(window, URL)
    await window.getByTestId('load-button').click()
    await expect(window.locator('[data-testid="transcript"][data-status="ready"]')).toBeVisible()
    // v2-M5：这些信息搬进了「更多…」浮层（§7.1 第 7 条），先点开再验。
    // 验的是同一批元素、同一句文案，只是多了一步「怎么找到它」。
    await openTranscriptInfo(window)
    await expect(window.getByTestId('punctuated')).toHaveText('未补标点')

    const before = await window.getByTestId('sentence').allTextContents()
    expect(readDb(userDataDir, (db) => db.prepare('SELECT * FROM punctuation').all())).toHaveLength(
      0,
    )

    // ② 现在：同一个 userData，补标点开着
    const env: Record<string, string> = {
      ...Object.fromEntries(
        Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined),
      ),
      SHADOW_USER_DATA: userDataDir,
      SHADOW_FAKE_PLAYER: '1',
      SHADOW_FAKE_LLM: 'ok',
      SHADOW_FAKE_DICT: '1',
      SHADOW_FIXTURE_CAPTIONS: CAPTIONS_FIXTURE,
      SHADOW_PUNCTUATE: '1',
      NODE_ENV: 'test',
    }

    const app2 = await _electron.launch({ args: [E2E_ROOT], cwd: E2E_ROOT, env })
    try {
      const w2 = await app2.firstWindow()
      await w2.waitForLoadState('domcontentloaded')

      await fillUrl(w2, URL)
      await w2.getByTestId('load-button').click()
      await expect(w2.locator('[data-testid="transcript"][data-status="ready"]')).toBeVisible()

      // 缓存命中（没重抓字幕），但这次把欠的标点补上了
      // v2-M5：这些信息搬进了「更多…」浮层（§7.1 第 7 条），先点开再验。
      // 验的是同一批元素、同一句文案，只是多了一步「怎么找到它」。
      await openTranscriptInfo(w2)
      await expect(w2.getByTestId('transcript')).toHaveAttribute('data-cached', 'true')
      await expect(w2.getByTestId('punctuated')).toHaveText('已补标点')
      await expect(w2.getByTestId('punctuation-note')).toHaveCount(0)

      const after = await w2.getByTestId('sentence').allTextContents()
      expect(after).not.toEqual(before)
      expect(after.filter((t) => /[.!?]$/.test(t.trim())).length).toBeGreaterThan(after.length / 2)

      // 补完要落回库，否则下次打开还得再补一遍
      const rows = readDb(userDataDir, (db) =>
        db.prepare('SELECT punctuated FROM videos').all(),
      ) as Array<{ punctuated: number }>
      expect(rows[0].punctuated).toBe(1)
      expect(
        readDb(userDataDir, (db) => db.prepare('SELECT * FROM punctuation').all()),
      ).toHaveLength(1)
    } finally {
      await app2.close()
    }
  })

  test('还是没配 LLM 时，如实说出原因而不是只给一个徽章', async ({ window }) => {
    await fillUrl(window, URL)
    await window.getByTestId('load-button').click()
    await expect(window.locator('[data-testid="transcript"][data-status="ready"]')).toBeVisible()

    // 第二次加载（缓存命中）也要说得出为什么还是没标点
    await fillUrl(window, URL)
    await window.getByTestId('load-button').click()
    // v2-M5：这些信息搬进了「更多…」浮层（§7.1 第 7 条），先点开再验。
    // 验的是同一批元素、同一句文案，只是多了一步「怎么找到它」。
    await openTranscriptInfo(window)
    await expect(window.getByTestId('transcript')).toHaveAttribute('data-cached', 'true')
    await expect(window.getByTestId('punctuated')).toHaveText('未补标点')
    await closeTranscriptInfo(window)
    await expect(window.getByTestId('auto-caption-note')).toHaveAttribute('data-code', 'NO_LLM_KEY')
    await expect(window.getByTestId('auto-caption-note')).toContainText('配置 AI 来补标点')
    // 错误码不印在屏幕上
    await expect(window.getByTestId('auto-caption-note')).not.toContainText('NO_LLM_KEY')
  })
})

test.describe('字幕预处理 · 重新补标点', () => {
  test('「重新补标点」绕开标点缓存重问模型，不重抓字幕', async ({ window, userDataDir }) => {
    await fillUrl(window, URL)
    await window.getByTestId('load-button').click()
    await expect(window.locator('[data-testid="transcript"][data-status="ready"]')).toBeVisible()
    // v2-M5：这些信息搬进了「更多…」浮层（§7.1 第 7 条），先点开再验。
    // 验的是同一批元素、同一句文案，只是多了一步「怎么找到它」。
    await openTranscriptInfo(window)
    await expect(window.getByTestId('punctuated')).toHaveText('已补标点')

    const first = readDb(userDataDir, (db) =>
      db.prepare('SELECT created_at FROM punctuation').get(),
    ) as { created_at: number }

    await window.getByTestId('repunctuate').click()
    await expect(window.locator('[data-testid="transcript"][data-status="ready"]')).toBeVisible()
    await expect(window.getByTestId('punctuated')).toHaveText('已补标点')

    // 仍然只有一行标点缓存（覆盖式写入），而且是重新写过的
    const rows = readDb(userDataDir, (db) =>
      db.prepare('SELECT created_at FROM punctuation').all(),
    ) as Array<{ created_at: number }>
    expect(rows).toHaveLength(1)
    expect(rows[0].created_at).toBeGreaterThanOrEqual(first.created_at)
  })
})

/**
 * 正在准备字幕（v2.2，设计稿 Loading，评估报告 B1）。
 *
 * 字幕实测要等约 25 秒，以前这段时间右列只有一个 11px 的「抓取中…」。
 * 现在右栏分三步说到哪了，并且告诉用户可以先用视频上的控件看一遍。
 * 替身默认瞬间返回，看不到这个画面，所以让它晚 3 秒回来。
 */
test.describe('正在准备字幕', () => {
  test.use({ fixtureDelay: 'UF8uR6Z6KLc=3000' })

  test('右栏是三步：找到视频（打勾）/ 正在抓字幕（当前，有进度条）/ 切成跟读的句子', async ({
    window,
  }) => {
    await fillUrl(window, URL)
    await window.getByTestId('load-button').click()

    const panel = window.getByTestId('captions-progress')
    await expect(panel).toBeVisible()
    await expect(window.getByTestId('play-page')).toHaveAttribute('data-view', 'loading')
    await expect(panel).toContainText('正在准备字幕')

    // 第一步：播放器就绪后打勾
    const found = window.getByTestId('captions-step-found')
    await expect(found).toHaveAttribute('data-state', 'done')
    await expect(found).toContainText('找到视频')
    await expect(found.locator('svg')).toHaveAttribute('data-icon', 'check')

    // 第二步：当前步，写明通常要多久，有一条真的进度条
    const fetching = window.getByTestId('captions-step-fetch')
    await expect(fetching).toHaveAttribute('data-state', 'current')
    await expect(fetching).toContainText('正在抓字幕')
    await expect(fetching).toContainText('通常要 5 到 30 秒')
    const bar = fetching.getByRole('progressbar')
    await expect(bar).toBeVisible()
    await expect(bar).toHaveAttribute('aria-label', '抓字幕进度')
    // 不知道进度时不编百分比
    await expect(bar).not.toHaveAttribute('aria-valuenow', /.*/)
    const barBox = (await bar.boundingBox())!
    expect(barBox.width).toBeGreaterThan(100)
    expect(Math.round(barBox.height)).toBe(6)

    // 第三步：还没到
    const split = window.getByTestId('captions-step-split')
    await expect(split).toHaveAttribute('data-state', 'todo')
    await expect(split).toContainText('切成跟读的句子')

    // 下面两行说明
    await expect(panel).toContainText(
      '视频已经可以播放。字幕准备好之前，可以先用视频上的控件看一遍，熟悉内容。',
    )
    await expect(panel).toContainText('字幕只抓一次，之后再打开这个视频不用等。')

    await shoot(window, 'captions-loading')
  })

  test('等字幕的时候视频真的能播（用原生控件）；字幕一好，视频下面出现跟读控制', async ({
    window,
  }) => {
    await fillUrl(window, URL)
    await window.getByTestId('load-button').click()
    await window.locator('[data-testid="player-status"][data-status="ready"]').waitFor()

    // 视频下面什么都没有：应用自己不画播放键，跟读控制要等字幕
    await expect(window.getByTestId('shadow-bar')).toHaveCount(0)
    await expect(window.getByTestId('play-toggle')).toHaveCount(0)

    await nativePlay(window)
    await expect(window.getByTestId('player-status')).toHaveAttribute('data-status', 'playing')
    await expect.poll(() => positionMs(window)).toBeGreaterThan(300)

    // 字幕回来：三步让位给全文，视频下面出现跟读控制
    await expect(window.locator('[data-testid="transcript"][data-status="ready"]')).toBeVisible({
      timeout: 15_000,
    })
    await expect(window.getByTestId('captions-progress')).toHaveCount(0)
    await expect(window.getByTestId('shadow-bar')).toBeVisible()
    await expect(window.getByTestId('play-page')).toHaveAttribute('data-view', 'shadow')
    // 已经看了一段：跟读从正在播的那一句接上，而且还在播
    await expect(window.getByTestId('shadow-bar')).toHaveAttribute('data-phase', 'playing')
  })

  test('等不及可以直接「换一个视频」回首屏', async ({ window }) => {
    await fillUrl(window, URL)
    await window.getByTestId('load-button').click()
    await expect(window.getByTestId('captions-progress')).toBeVisible()

    await window.getByTestId('change-video').click()
    await expect(window.getByTestId('play-page')).toHaveAttribute('data-view', 'home')
    // 晚到的字幕不会把人又拽回播放视图
    await window.waitForTimeout(3500)
    await expect(window.getByTestId('play-page')).toHaveAttribute('data-view', 'home')
    await expect(window.getByTestId('sentence')).toHaveCount(0)
  })
})

test.describe('字幕没抓到', () => {
  test.use({ fixtureCaptions: 'none' })

  /** 每种失败各说什么、给哪个按钮，在 extras.spec.ts 里逐条验；这里只验这一栏的骨架 */
  test('右栏换成「字幕没有准备好」+ 一条说明，三步不再画；下一步点得动', async ({ window }) => {
    await fillUrl(window, URL)
    await window.getByTestId('load-button').click()

    const panel = window.getByTestId('captions-progress')
    await expect(panel).toHaveAttribute('data-failed', 'true')
    await expect(panel).toContainText('字幕没有准备好')
    await expect(window.getByTestId('transcript-error')).toHaveAttribute('data-code', 'NO_CAPTIONS')
    await expect(window.getByTestId('transcript-error')).toContainText('这个视频没有英文字幕')
    // 三步不再画——那会让人以为还在抓
    await expect(window.getByTestId('captions-step-fetch')).toHaveCount(0)

    // 这个视频本身没有字幕：重试多少次都一样，所以只给「换一个视频」
    await expect(window.getByTestId('captions-retry')).toHaveCount(0)
    await window.getByTestId('change-video').click()
    await expect(window.getByTestId('play-page')).toHaveAttribute('data-view', 'home')
  })
})
