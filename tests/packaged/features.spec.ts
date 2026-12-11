import {
  closeTranscriptInfo,
  expect,
  loadVideo,
  openTranscriptInfo,
  PUNCTUATED_CAPTIONS_FIXTURE,
  readDb,
  selectFirstWord,
  shoot,
  test,
} from './fixtures'

/**
 * 五大功能在**打包后的应用里**跑一遍（M8 验收）。
 *
 * 和 tests/e2e 那一组的断言重叠是故意的：重叠的部分不是重复劳动，
 * 而是"同一件事在另一种加载方式下还成不成立"。dev 下从 out/ 直接读文件，
 * 打包后从 asar 读、原生模块在 asar 外、二进制在 Resources 里——
 * 每一处都可能单独坏掉，而 dev 那一组一个都发现不了。
 *
 * 抓字幕在这一组里走替身（要确定性）；真实 yt-dlp 由 live.spec.ts 覆盖。
 */

const URL = 'https://www.youtube.com/watch?v=UF8uR6Z6KLc'

test.describe('打包后的应用 · 功能链路', () => {
  test('抓字幕 → 断句 → 句尾重播能回切', async ({ window, userDataDir }) => {
    await loadVideo(window, URL)
    await window.locator('[data-testid="transcript"][data-status="ready"]').waitFor()

    const units = await window.getByTestId('sentence').count()
    expect(units).toBeGreaterThan(1)

    // 真的落库了，而不是只在内存里
    const counts = readDb(userDataDir, (db) => ({
      videos: (db.prepare('SELECT COUNT(*) c FROM videos').get() as { c: number }).c,
      cues: (db.prepare('SELECT COUNT(*) c FROM cues').get() as { c: number }).c,
      units: (db.prepare('SELECT COUNT(*) c FROM shadow_units').get() as { c: number }).c,
    }))
    expect(counts.videos).toBe(1)
    expect(counts.cues).toBeGreaterThan(0)
    expect(counts.units).toBe(units)

    // 点第三句句尾的重播 → 播放位置跳到那一句的起点（v2.2：点句子的文字不再重播）
    const third = window.getByTestId('sentence').nth(2)
    const startMs = Number(await third.getAttribute('data-start-ms'))
    await third.hover()
    await third.getByTestId('sentence-replay').click()
    await expect
      .poll(async () => Number(await window.getByTestId('shadow-bar').getAttribute('data-current-ms')))
      .toBeGreaterThanOrEqual(startMs - 500)

    await shoot(window, 'packaged-transcript')
  })

  test('跟读：播到句末自动停下，「继续」进下一句', async ({ window }) => {
    await loadVideo(window, URL)
    await window.locator('[data-testid="transcript"][data-status="ready"]').waitFor()

    /*
      v2.2：没有「跟读模式」开关，字幕就绪就是逐句暂停；也没有进度条，
      所以这里从头把第一句听完（替身的第一句只有几秒）。
    */
    await expect(window.getByTestId('shadow-bar')).toHaveAttribute('data-index', '0')
    await window.getByTestId('shadow-continue').click()
    await expect(window.locator('[data-testid="player-status"][data-status="playing"]')).toBeVisible()

    await expect(
      window.locator('[data-testid="shadow-bar"][data-paused="true"][data-index="0"]'),
    ).toBeVisible({ timeout: 30_000 })
    // 停下来了 = 播放器真的被暂停，不只是界面上换了个字
    await expect(window.getByTestId('player-status')).toHaveAttribute('data-status', 'paused')

    await window.getByTestId('shadow-continue').click()
    await expect(window.getByTestId('shadow-bar')).toHaveAttribute('data-paused', 'false')
    await expect(window.getByTestId('shadow-bar')).toHaveAttribute('data-index', '1')
    await expect(window.getByTestId('player-status')).toHaveAttribute('data-status', 'playing')
  })

  /**
   * ⚠️ v2.1-M7-1 改写（2026-12-03）。原来第 92 行断言 `ai-generated` 可见——
   * 那是 v2 的流程（查词直接出 LLM 卡片）。v2.1-M2-3 起划词**只查本地词典**，
   * 「AI 解词」要用户再点一下；没点之前「由 AI 生成」那句话根本不渲染
   * （`ExplainBlock.tsx` 要有正文才显示，`CardBody.tsx` 只给存下来的卡片显示），
   * 于是这条在打包版上会一直等到超时。testid 还在，#52 拦不住
   * （「元素还在、流程变了」正是 #52 写明的盲区）。
   *
   * 现在验的是打包版上**词典这条路**：包里那份 `dict.db` 真的查得出中文释义和音标
   * （`dict:lookup` 不看 `SHADOW_FAKE_DICT`，见 electron/main/ipc/lookup.ts），
   * 没点 AI 之前没有 AI 内容，纯词典结果收藏后落库。对照源码层
   * tests/e2e/lookup.spec.ts「查词 · 词典优先」那一组。
   */
  test('查词 → 词典卡片 → 收藏进生词本', async ({ window, userDataDir }) => {
    await loadVideo(window, URL)
    await window.locator('[data-testid="transcript"][data-status="ready"]').waitFor()

    const term = await selectFirstWord(window, 0)
    /*
      第一句第一个词是 "This"：替身补标点把句首字母大写（electron/main/services/llm/fake.ts
      的 fakePunctuate）。写死它是因为下面 `data-step` 的期望值取决于它。
    */
    expect(term).toBe('This')

    await expect(window.getByTestId('lookup-card')).toHaveAttribute('data-status', 'ready')

    /*
      ⚠️ 是 `case` 不是 `exact`：dict.db 只收了小写的 `this`，句首大写的 "This"
      走的是大小写那一级（同 tests/e2e/lookup.spec.ts「句首大写的词靠四种大小写查到」）。
      大小写命中时音标照常显示——命中的还是你查的那个词。
    */
    await expect(window.getByTestId('dict-block')).toHaveAttribute('data-step', 'case')
    await expect(window.getByTestId('dict-translation').first()).toContainText('这')
    await expect(window.getByTestId('lookup-ipa')).toBeVisible()

    // 还没点「AI 解词」：不该出现「由 AI 生成」那句话，AI 入口在
    await expect(window.getByTestId('ai-generated')).toHaveCount(0)
    await expect(window.getByTestId('lookup-ai')).toBeVisible()

    await window.getByTestId('lookup-save').click()
    await expect(window.getByTestId('lookup-save')).toHaveAttribute('data-saved', 'true')

    const saved = readDb(userDataDir, (db) =>
      db.prepare('SELECT term, card_json FROM vocab_items').all(),
    ) as Array<{ term: string; card_json: string }>
    // 大小写按原文存（选的是句首的 "This" 就存 "This"），比对时不计较
    expect(saved.map((r) => r.term.toLowerCase())).toContain(term.toLowerCase())
    // 纯词典结果收藏：没有 AI 那一半（同 tests/e2e/lookup.spec.ts「纯词典结果也能收藏」）
    expect(JSON.parse(saved[0].card_json).ai).toBeNull()

    await shoot(window, 'packaged-lookup')
  })

  test('复习：收藏的词条进今日队列，评分后落库', async ({ window, userDataDir }) => {
    await loadVideo(window, URL)
    await window.locator('[data-testid="transcript"][data-status="ready"]').waitFor()
    await selectFirstWord(window, 0)
    await window.getByTestId('lookup-save').click()
    await expect(window.getByTestId('lookup-save')).toHaveAttribute('data-saved', 'true')

    await window.getByTestId('tab-review').click()
    await expect(window.getByTestId('review-card')).toBeVisible()

    // 必须先看答案才能评分
    await expect(window.getByTestId('review-grades')).toHaveCount(0)
    await window.getByTestId('review-reveal').click()
    await window.getByTestId('review-grade-known').click()

    const state = readDb(userDataDir, (db) =>
      db.prepare('SELECT repetitions, due_at FROM review_state').get(),
    ) as { repetitions: number; due_at: number } | undefined

    expect(state?.repetitions).toBe(1)
    expect(state?.due_at).toBeGreaterThan(Date.now())

    await shoot(window, 'packaged-review')
  })

  /**
   * ⚠️ 这条用例在 v1-M7 之前**一直是坏的**，而且坏了好几周没人知道：
   * 它拖的是 `shadow-maxWords`，那个旋钮在 v1-M1「断句统一为单一路径」时
   * 连同"按词数硬切"一起删掉了（见 shared/shadow-config.ts 的 v4→v5）。
   * `npm run e2e:packaged` 不在 `npm run verify` 里，于是这一组没有跟着改。
   *
   * 记在这儿是因为这正是这一层的**结构性风险**：它不在主验证链路上，
   * 所以每次改界面都可能把它放旧。改 `data-testid` 时要记得回来看一眼。
   */
  test('设置：跟读参数能调、能存、当场重新断句', async ({ window, userDataDir }) => {
    await loadVideo(window, URL)
    await window.locator('[data-testid="transcript"][data-status="ready"]').waitFor()

    const sigBefore = readDb(userDataDir, (db) =>
      db.prepare('SELECT segment_sig FROM videos').get(),
    ) as { segment_sig: string }

    await window.getByTestId('settings-open').click()
    await window.getByTestId('shadow-pauseMs').fill('900')
    await expect(window.getByTestId('shadow-settings')).toHaveAttribute('data-pause-ms', '900')
    await window.getByTestId('shadow-apply').click()
    // 设置是独立页面（v2.2），跟读页此时是隐藏的：先回去再等字幕
    await window.getByTestId('settings-close').click()
    await window.locator('[data-testid="transcript"][data-status="ready"]').waitFor()

    // 落库了
    const rows = readDb(userDataDir, (db) =>
      db.prepare("SELECT key, value FROM settings WHERE key LIKE 'shadow.%'").all(),
    ) as Array<{ key: string; value: string }>
    expect(Object.fromEntries(rows.map((r) => [r.key, r.value]))['shadow.pauseMs']).toBe('900')

    /**
     * 断句真的按新参数重跑了一遍。
     *
     * 断言指纹而不是"单元数变了"：补过标点的文本里 R1/R2 已经把句子切得够短，
     * pauseMs 只是 R3 的门槛、基本用不上，句数很可能一个都不变——
     * 那种断言会时灵时不灵。指纹变了才是"重切过"的确证（见 §2.4）。
     */
    const sigAfter = readDb(userDataDir, (db) =>
      db.prepare('SELECT segment_sig FROM videos').get(),
    ) as { segment_sig: string }

    expect(sigAfter.segment_sig).not.toBe(sigBefore.segment_sig)
    expect(sigAfter.segment_sig).toContain(':900')

    // 库里那份和界面上显示的逐句一致——重切之后两边没有跑偏
    const onScreen = await window.getByTestId('sentence').allInnerTexts()
    const stored = readDb(userDataDir, (db) =>
      db.prepare('SELECT text FROM shadow_units ORDER BY idx').all(),
    ) as Array<{ text: string }>
    expect(stored.map((r) => r.text)).toEqual(onScreen.map((t) => t.trim()))

    await shoot(window, 'packaged-settings')
  })

  /** 人工字幕那条路（自带标点，不走补标点）在包里也得对 */
  test.describe('人工字幕', () => {
    test.use({ fixtureCaptions: PUNCTUATED_CAPTIONS_FIXTURE })

    test('自带标点的字幕原样呈现，不去调模型补标点', async ({ window }) => {
      await loadVideo(window, URL)
      await window.locator('[data-testid="transcript"][data-status="ready"]').waitFor()

      /*
        ⚠️ v2-M5 第 4 步把字幕头上那排徽章收进了「更多…」浮层，这一组
        **当时没跟着改**——它不在 npm run verify 里，本轮直到收尾跑
        e2e:packaged 才红。正是这个文件头上那条注释警告过的结构性风险。

        改的只是"怎么找到元素"：testid、文案、data-* 都和搬家前一字不差，
        下面三条断言一条都没放宽。
      */
      await openTranscriptInfo(window)
      await expect(window.getByTestId('caption-source')).toContainText('人工')
      // 人工字幕不该出现「补标点」按钮——它本来就有标点
      await expect(window.getByTestId('repunctuate')).toHaveCount(0)
      await closeTranscriptInfo(window)

      expect(await window.getByTestId('sentence').count()).toBeGreaterThan(0)
    })
  })

  /** 没配 LLM 的用户（大多数人的第一次）在包里必须也能用 */
  test.describe('没配 LLM', () => {
    test.use({ fakeLlm: null, punctuate: false })

    // 标题 v2.1-M7-1 改过：原来写「只是没有标点和查词」，M2 之后没配 LLM 也能用词典查词
    test('抓字幕、断句、跟读照常，只是没有标点', async ({ window }) => {
      await loadVideo(window, URL)
      await window.locator('[data-testid="transcript"][data-status="ready"]').waitFor()

      expect(await window.getByTestId('sentence').count()).toBeGreaterThan(0)

      // 徽章搬进了「更多…」浮层（见上一条的注释）
      await openTranscriptInfo(window)
      await expect(window.getByTestId('punctuated')).toContainText('未补标点')
      await closeTranscriptInfo(window)

      // 原因要说得出来，不能只给一个徽章。这一条**仍然在工具区里**，
      // 没跟着搬进浮层——提示要一眼看见，不能藏在要点开的地方
      await expect(window.getByTestId('auto-caption-note')).toBeVisible()
      await expect(window.getByTestId('auto-caption-note')).toHaveAttribute('data-code', 'NO_LLM_KEY')
    })
  })
})
