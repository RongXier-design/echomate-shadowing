import type { Page } from '@playwright/test'
import {
  PUNCTUATED_CAPTIONS_FIXTURE,
  clickWord,
  expect,
  loadVideo,
  openTranscriptInfo,
  pressByKeyboard,
  playToEndOf,
  shoot,
  test,
  unhover,
} from './fixtures'

/**
 * 字幕栏（v2.2，设计稿 Shadow 的右栏）：头部、「遮盖选项」浮层、句子的样子、底部提示，
 * 以及只有自动字幕时的那段说明。
 *
 * 这一组盯的是**看得见的那几件事**，不是"有没有这个 class"：
 *
 * | 要验的 | 坏掉时用户看到的 | 怎么验 |
 * |---|---|---|
 * | 头部只有标题、一行信息、「换一个视频」和「遮盖选项」 | 常驻控件又把全文挤下去 | 逐个验在不在、可不可见 |
 * | 遮盖 / 跟随播放 / 字幕信息都在浮层里 | 搬家时漏掉一项，没人发现 | 点开逐项验 |
 * | 当前句是墨色 + 左边 2px 竖线 | 看不出读到哪了 | 量计算样式 |
 * | 自动字幕时把后果说出来 | 以为句子本来就该这么切 | 验文案和两个出路 |
 */

const URL = 'https://www.youtube.com/watch?v=UF8uR6Z6KLc'

async function openVideo(page: Page) {
  await loadVideo(page, URL)
  await expect(page.locator('[data-testid="transcript"][data-status="ready"]')).toBeVisible()
}

/** 一个 440Hz 的真 WAV。和 recording.spec 用的是同一套字节 */
function toneWav(ms = 3000): number[] {
  const rate = 16_000
  const n = Math.round((rate * ms) / 1000)
  const bytes: number[] = []
  const push32 = (v: number) => bytes.push(v & 255, (v >> 8) & 255, (v >> 16) & 255, (v >> 24) & 255)
  const push16 = (v: number) => bytes.push(v & 255, (v >> 8) & 255)
  const ascii = (t: string) => [...t].forEach((c) => bytes.push(c.charCodeAt(0)))
  ascii('RIFF')
  push32(36 + n * 2)
  ascii('WAVE')
  ascii('fmt ')
  push32(16)
  push16(1)
  push16(1)
  push32(rate)
  push32(rate * 2)
  push16(2)
  push16(16)
  ascii('data')
  push32(n * 2)
  for (let i = 0; i < n; i += 1) {
    const v = Math.round(Math.sin((2 * Math.PI * 440 * i) / rate) * 8000)
    push16(v < 0 ? v + 0x10000 : v)
  }
  return bytes
}

test.describe('头部', () => {
  test('小标签和「换一个视频」一行、视频标题、句数和字幕类型、「遮盖选项」', async ({ window }) => {
    await openVideo(window)
    const head = window.getByTestId('transcript-head')

    await expect(head.locator('.ep-label')).toHaveText('字幕')

    const title = window.getByTestId('transcript-title')
    await expect(title).toHaveText('FIXTURE UF8uR6Z6KLc')
    const font = await title.evaluate((el) => {
      const cs = getComputedStyle(el)
      return { size: cs.fontSize, weight: cs.fontWeight, serif: /serif|New York|Georgia/i.test(cs.fontFamily) }
    })
    expect(font).toEqual({ size: '22px', weight: '300', serif: true })

    await expect(window.getByTestId('transcript-summary')).toHaveText('27 句 · 自动字幕，断句可能不准')

    /*
      「换一个视频」：小标「字幕」的同一行、靠右，一个小号描边按钮（高 28、1px 墨色边、白底、
      左边一个来回箭头）。要找得到，但不是主要按钮——不是墨色实底。
    */
    const change = head.getByTestId('change-video')
    await expect(change).toHaveText('换一个视频')
    await expect(change.locator('svg')).toHaveAttribute('aria-hidden', 'true')
    await expect(change.locator('svg')).toHaveAttribute('data-icon', 'arrow-left-right')
    await unhover(window)
    const look = await change.evaluate((el) => {
      const cs = getComputedStyle(el)
      return {
        tag: el.tagName,
        height: cs.height,
        border: `${cs.borderTopWidth} ${cs.borderTopStyle} ${cs.borderTopColor}`,
        bg: cs.backgroundColor,
        color: cs.color,
        font: `${cs.fontSize} ${cs.fontWeight}`,
        deco: cs.textDecorationLine,
      }
    })
    expect(look).toEqual({
      tag: 'BUTTON',
      height: '28px',
      border: '1px solid rgb(18, 18, 18)',
      bg: 'rgb(255, 255, 255)',
      color: 'rgb(18, 18, 18)',
      font: '13px 600',
      deco: 'none',
    })
    const icon = (await change.locator('svg').boundingBox())!
    expect([Math.round(icon.width), Math.round(icon.height)]).toEqual([14, 14])

    const headBox = (await head.boundingBox())!
    const labelBox = (await head.locator('.ep-label').boundingBox())!
    const changeBox = (await change.boundingBox())!
    const titleBox = (await title.boundingBox())!
    // 和小标同一行（垂直居中对齐），在标题上面
    expect(Math.abs(labelBox.y + labelBox.height / 2 - (changeBox.y + changeBox.height / 2))).toBeLessThanOrEqual(1)
    expect(changeBox.y + changeBox.height).toBeLessThanOrEqual(titleBox.y)
    // 小标靠左、按钮靠右
    expect(Math.round(labelBox.x)).toBe(Math.round(headBox.x))
    expect(Math.abs(changeBox.x + changeBox.width - (headBox.x + headBox.width))).toBeLessThanOrEqual(1)

    // 悬停会变
    await change.hover()
    await expect
      .poll(() => change.evaluate((el) => getComputedStyle(el).backgroundColor))
      .not.toBe('rgb(255, 255, 255)')
    await unhover(window)

    // 标题下面那一行只剩「遮盖选项」：一个真的按钮，画成带下划线的文字
    await expect(head.locator('.ep-head-links button')).toHaveText(['遮盖选项'])
    const mask = await head.getByTestId('mask-options').evaluate((el) => {
      const cs = getComputedStyle(el)
      return { tag: el.tagName, deco: cs.textDecorationLine, border: cs.borderTopStyle }
    })
    expect(mask).toEqual({ tag: 'BUTTON', deco: 'underline', border: 'none' })

    await shoot(window, 'col-1-head')
  })

  test('「换一个视频」点得动：回到首屏', async ({ window }) => {
    await openVideo(window)
    await window.getByTestId('transcript-head').getByTestId('change-video').click()
    await expect(window.getByTestId('play-page')).toHaveAttribute('data-view', 'home')
    await expect(window.getByTestId('url-input')).toBeVisible()
    await expect(window.getByTestId('sentence')).toHaveCount(0)
  })

  test.describe('人工字幕', () => {
    test.use({ fixtureCaptions: PUNCTUATED_CAPTIONS_FIXTURE })

    test('写「N 句 · 人工字幕」，普通的灰色，没有那段自动字幕的说明', async ({ window }) => {
      await openVideo(window)
      const summary = window.getByTestId('transcript-summary')
      await expect(summary).toHaveText(/^\d+ 句 · 人工字幕$/)
      expect(await summary.evaluate((el) => getComputedStyle(el).color)).toBe('rgb(90, 90, 90)')
      await expect(window.getByTestId('auto-caption-note')).toHaveCount(0)
    })
  })

  /** 原来常驻在右列顶上的遮盖控件、「跟随播放 ✓」「更多…」都收进了「遮盖选项」 */
  test('遮盖控件、跟随播放、「更多…」不再常驻', async ({ window }) => {
    await openVideo(window)
    await expect(window.getByTestId('transcript-more')).toHaveCount(0)
    await expect(window.getByTestId('mask-bar')).toHaveCount(0)
    await expect(window.getByTestId('follow-toggle')).toHaveCount(0)
    await expect(window.getByTestId('transcript-info')).toHaveCount(0)
  })
})

test.describe('「遮盖选项」浮层', () => {
  /** 设计稿 PopMask：从上到下是「字幕遮盖」「遮多少」「跟随播放」、字幕信息三行；自动字幕多一项「补标点」 */
  test('里面是「字幕遮盖」「遮多少」两组分段选择、「跟随播放」开关、字幕信息和「补标点」', async ({
    window,
  }) => {
    await openVideo(window)
    await openTranscriptInfo(window)
    const pop = window.getByTestId('transcript-info')
    await expect(window.getByTestId('mask-options')).toHaveAttribute('aria-expanded', 'true')
    await expect(pop).toHaveRole('dialog')
    await expect(pop).toHaveAttribute('aria-label', '遮盖选项')

    // 遮盖：两组分段选择，各带一个小标题和一行说明
    const modes = pop.getByRole('group', { name: '字幕遮盖' })
    const ratios = pop.getByRole('group', { name: '遮多少' })
    await expect(modes.getByRole('button')).toHaveText(['不遮盖', '始终遮盖', '边听边揭'])
    await expect(ratios.getByRole('button')).toHaveText(['一半', '全部'])
    await expect(window.getByTestId('mask-mode-hint')).toHaveText('边听边揭：这一句读完才露出文字。')
    await expect(window.getByTestId('mask-ratio-hint')).toHaveText(
      '优先遮不常见的词。同一个视频里被遮的词是固定的。',
    )
    await expect(window.getByTestId('mask-mode-none')).toHaveAttribute('aria-pressed', 'true')
    // 两组互不置灰：不遮盖时也能先挑好比例
    await expect(window.getByTestId('mask-ratio-50')).toBeEnabled()
    await expect(window.getByTestId('mask-ratio-100')).toBeEnabled()
    await window.getByTestId('mask-mode-all').click()
    await expect(window.getByTestId('mask-mode-all')).toHaveAttribute('data-on', 'true')
    // 在浮层里点选不会把浮层关掉
    await expect(pop).toBeVisible()
    await window.getByTestId('mask-mode-none').click()

    // 选中的那一格是墨色实底白字，分段选择的外框是墨色描边（组件规范）
    const seg = await window.getByTestId('mask-mode-none').evaluate((el) => {
      const cs = getComputedStyle(el)
      const box = getComputedStyle(el.parentElement!)
      return { bg: cs.backgroundColor, color: cs.color, height: cs.height, border: box.borderTopColor }
    })
    expect(seg).toEqual({
      bg: 'rgb(18, 18, 18)',
      color: 'rgb(255, 255, 255)',
      height: '30px',
      border: 'rgb(18, 18, 18)',
    })

    // 跟随播放：标题在左、开关（36×20 方角）在右，默认开；下面一行说明
    const follow = window.getByTestId('follow-toggle')
    await expect(follow).toHaveRole('switch')
    await expect(follow).toHaveAccessibleName('跟随播放')
    await expect(follow).toHaveAttribute('aria-checked', 'true')
    await expect(pop).toContainText('播到哪一句，字幕就滚到哪一句。')
    const row = await follow.evaluate((el) => {
      const sw = el.getBoundingClientRect()
      const title = document.getElementById('follow-label')!.getBoundingClientRect()
      const box = el.closest('[data-testid="transcript-info"]')!.getBoundingClientRect()
      const padRight = parseFloat(getComputedStyle(el.closest('[data-testid="transcript-info"]')!).paddingRight)
      return {
        width: sw.width,
        height: sw.height,
        titleLeftOfSwitch: title.right <= sw.left,
        // 开关贴着浮层内容区的右边
        gapRight: Math.round(box.right - 1 - padRight - sw.right),
      }
    })
    expect(row).toEqual({ width: 36, height: 20, titleLeftOfSwitch: true, gapRight: 0 })
    await follow.click()
    await expect(follow).toHaveAttribute('aria-checked', 'false')
    await expect(follow).toHaveAttribute('data-on', 'false')
    await follow.click()

    // 字幕信息：设计稿的三行（句数 / 来源 / 时间精度），自动字幕多一行「标点」
    await expect(pop.locator('dl dt')).toHaveText(['句数', '来源', '时间精度', '标点'])
    await expect(window.getByTestId('unit-count')).toHaveText('27 句')
    await expect(window.getByTestId('caption-source')).toHaveText('自动字幕 (ASR)')
    await expect(window.getByTestId('word-timings')).toHaveText('每个词一个时间')
    await expect(window.getByTestId('punctuated')).toHaveText('已补标点')
    // 自动字幕时多一项：「补标点」的入口和说明
    await expect(window.getByTestId('repunctuate')).toHaveText('重新补标点')
    await expect(window.getByTestId('repunctuate-note')).toContainText('AI 服务')

    // 顺序和设计稿一致：字幕遮盖 → 遮多少 → 跟随播放 → 字幕信息 → 补标点
    const tops = await window.evaluate(() =>
      ['mask-mode-none', 'mask-ratio-50', 'follow-toggle', 'unit-count', 'repunctuate'].map(
        (id) => document.querySelector(`[data-testid="${id}"]`)!.getBoundingClientRect().top,
      ),
    )
    expect([...tops].sort((a, b) => a - b)).toEqual(tops)

    // 浮层整个在字幕栏里面，不溢出到栏外
    const geom = await window.evaluate(() => {
      const p = document.querySelector('[data-testid="transcript-info"]')!.getBoundingClientRect()
      const col = document.querySelector('[data-testid="transcript-col"]')!.getBoundingClientRect()
      return { gapRight: col.right - p.right, gapLeft: p.left - col.left, bottom: p.bottom, vh: innerHeight }
    })
    expect(geom.gapRight, '浮层溢出到了字幕栏右边').toBeGreaterThanOrEqual(0)
    expect(geom.gapLeft, '浮层溢出到了字幕栏左边').toBeGreaterThanOrEqual(0)
    expect(geom.bottom, '浮层下半截在窗口外面').toBeLessThanOrEqual(geom.vh)

    await shoot(window, 'col-4-options-popover')
  })

  test('点外面或按 Esc 收起；再点「遮盖选项」也收起', async ({ window }) => {
    await openVideo(window)
    const pop = window.getByTestId('transcript-info')

    // 点视频那一块（还没开始播，上面盖着封面）
    await openTranscriptInfo(window)
    await window.getByTestId('play-cover').click()
    await expect(pop).toHaveCount(0)

    await openTranscriptInfo(window)
    await window.keyboard.press('Escape')
    await expect(pop).toHaveCount(0)

    await openTranscriptInfo(window)
    await window.getByTestId('mask-options').click()
    await expect(pop).toHaveCount(0)
    await expect(window.getByTestId('mask-options')).toHaveAttribute('aria-expanded', 'false')
  })

  test('查词卡片和浮层同时开着：一下 Esc 只关浮层，再一下才关卡片', async ({ window }) => {
    await openVideo(window)
    await clickWord(window, 'graduated')
    await expect(window.getByTestId('lookup-card')).toBeVisible()
    // 用键盘打开：鼠标点入口就是点在卡片外面，卡片会先关
    await pressByKeyboard(window, 'mask-options')
    await expect(window.getByTestId('transcript-info')).toBeVisible()
    await expect(window.getByTestId('lookup-card')).toBeVisible()

    await window.keyboard.press('Escape')
    await expect(window.getByTestId('transcript-info')).toHaveCount(0)
    await expect(window.getByTestId('lookup-card')).toBeVisible()

    await window.keyboard.press('Escape')
    await expect(window.getByTestId('lookup-card')).toHaveCount(0)
  })

  test('自动字幕 + 最矮的窗口：浮层不伸出窗口底边，装不下的在浮层里滚', async ({ window, app }) => {
    await app.evaluate(({ BrowserWindow }) => {
      const w = BrowserWindow.getAllWindows()[0]
      const [mw, mh] = w.getMinimumSize()
      w.setSize(mw, mh)
    })
    await openVideo(window)
    await openTranscriptInfo(window)

    const box = await window.getByTestId('transcript-info').evaluate((el) => {
      const r = el.getBoundingClientRect()
      return { bottom: r.bottom, viewport: globalThis.innerHeight, scrolls: el.scrollHeight > el.clientHeight }
    })
    expect(box.bottom).toBeLessThanOrEqual(box.viewport)
    // 「补标点」那一段滚得到
    await window.getByTestId('transcript-info').evaluate((el) => el.scrollTo(0, el.scrollHeight))
    await expect(window.getByTestId('transcript-info').locator('.ep-options-punct')).toBeInViewport({ ratio: 0.9 })
  })

  /** 人工字幕没有补标点这回事：字幕信息只有设计稿的三行，没有「补标点」 */
  test.describe('人工字幕', () => {
    test.use({ fixtureSource: 'manual' })

    test('字幕信息只有句数、来源、时间精度三行，没有「补标点」', async ({ window }) => {
      await openVideo(window)
      await openTranscriptInfo(window)
      const pop = window.getByTestId('transcript-info')
      await expect(pop.locator('dl dt')).toHaveText(['句数', '来源', '时间精度'])
      await expect(window.getByTestId('caption-source')).toHaveText('人工字幕')
      await expect(window.getByTestId('punctuated')).toHaveCount(0)
      await expect(window.getByTestId('repunctuate')).toHaveCount(0)
      await expect(window.getByTestId('repunctuate-note')).toHaveCount(0)
      await shoot(window, 'col-5-options-popover-manual')
    })
  })

  /**
   * 「读自本地库」不再写在浮层里（设计稿的字幕信息里没有它）。这一次加载走没走缓存
   * 挂在字幕栏的 `data-cached` 上：界面不显示，别的用例靠它确认走的是哪条路。
   */
  test('从本地缓存加载：浮层里没有多出一行，字幕栏上标着 data-cached', async ({ window }) => {
    await openVideo(window)
    // 第一次是现抓的
    await expect(window.getByTestId('transcript')).toHaveAttribute('data-cached', 'false')

    // 第二次走缓存
    await openVideo(window)
    await expect(window.getByTestId('transcript')).toHaveAttribute('data-cached', 'true')
    await openTranscriptInfo(window)
    await expect(window.getByTestId('transcript-info')).not.toContainText('本地库')

    await shoot(window, 'col-5-options-popover-cached')
  })
})

/**
 * 只有自动字幕时**把后果说出来**（评估报告 B2）。
 *
 * 以前这里只有一句"AI 解词还没配好……词典查词不受影响"，没有说断句受了影响，
 * 用户会以为句子本来就该这么切。现在先说后果，再给出路。
 */
test.describe('只有自动字幕时的说明', () => {
  test('补过标点：说句子可能切得不准，出路是换一个有人工字幕的视频', async ({ window }) => {
    await openVideo(window)
    const note = window.getByTestId('auto-caption-note')
    await expect(note).toBeVisible()
    await expect(window.getByTestId('auto-caption-note-title')).toHaveText('这个视频只有自动字幕，句子可能切得不准')
    // 标点已经补上了，就不说"没有标点"、也不叫人去配 AI
    await expect(note).not.toContainText('没有标点')
    await expect(note).toContainText('标点是 AI 补上的')
    await expect(note).toContainText('换一个有人工字幕的视频')
    await expect(window.getByTestId('auto-caption-settings')).toHaveCount(0)

    // 它在头部下面、第一句上面
    const noteBox = (await note.boundingBox())!
    const head = (await window.getByTestId('transcript-head').boundingBox())!
    const first = (await window.getByTestId('sentence').first().boundingBox())!
    expect(noteBox.y).toBeGreaterThanOrEqual(head.y + head.height)
    expect(noteBox.y + noteBox.height).toBeLessThanOrEqual(first.y)

    // 出路一：真的回到首屏
    await window.getByTestId('auto-caption-change').click()
    await expect(window.getByTestId('play-page')).toHaveAttribute('data-view', 'home')
  })

  test.describe('没有标点、也没配 AI 服务', () => {
    test.use({ llmConfigured: false })

    test('多说一句没有标点，多给一个出路「去设置配置 AI」，并写出具体原因', async ({
      window,
    }) => {
      await openVideo(window)
      const note = window.getByTestId('auto-caption-note')
      await expect(window.getByTestId('auto-caption-note-title')).toHaveText('这个视频只有自动字幕，句子可能切得不准')
      await expect(note).toContainText(
        '自动字幕没有标点。想切得准，可以换一个有人工字幕的视频，或者配置 AI 来补标点。',
      )
      await expect(note.getByRole('button')).toHaveText(['换一个视频', '去设置配置 AI'])
      // 设计稿这一条只有标题、一句正文、两个按钮：没有第三行，屏幕上也不印错误码。
      // 错误码留在 data-code 上（「未补标点」四个字没法区分"没配 key"和"key 被拒"）
      await expect(note).toHaveAttribute('data-code', 'NO_LLM_KEY')
      await expect(note).not.toContainText('NO_LLM_KEY')
      await expect(window.getByTestId('punctuation-note')).toHaveCount(0)

      await shoot(window, 'col-6-auto-caption-note')

      // 出路二：真的把设置打开
      await window.getByTestId('auto-caption-settings').click()
      await expect(window.getByTestId('settings-open')).toHaveAttribute('data-open', 'true')
    })
  })
})

test.describe('句子', () => {
  test('衬线 19px、行高 1.55；当前句墨色 + 左边 2px 墨色竖线，其他句浅一档', async ({
    window,
  }) => {
    await openVideo(window)

    const look = (i: number) =>
      window
        .getByTestId('sentence')
        .nth(i)
        .evaluate((el) => {
          const text = el.querySelector('[data-testid="sentence-text"]')!
          const cs = getComputedStyle(el)
          const ts = getComputedStyle(text)
          return {
            color: ts.color,
            line: `${cs.borderLeftWidth} ${cs.borderLeftColor}`,
            size: ts.fontSize,
            lineHeight: Math.round((parseFloat(ts.lineHeight) / parseFloat(ts.fontSize)) * 100) / 100,
            serif: /serif|New York|Georgia/i.test(ts.fontFamily),
          }
        })

    // 刚加载完：当前句是第 1 句
    expect(await look(0)).toEqual({
      color: 'rgb(18, 18, 18)',
      line: '2px rgb(18, 18, 18)',
      size: '19px',
      lineHeight: 1.55,
      serif: true,
    })
    const other = await look(3)
    expect(other.color).toBe('rgb(102, 102, 102)')
    expect(other.line).toBe('2px rgba(0, 0, 0, 0)')
    expect(other.size).toBe('19px')
  })

  test('底部一行小字说明怎么查词、怎么重播', async ({ window }) => {
    await openVideo(window)
    await expect(window.getByTestId('transcript-foot')).toHaveText(
      '点一个词查词典，拖选查词组，双击一句从这句播放。鼠标移到某一句上，句尾会出现重播按钮。',
    )
  })

  /** 每句的录音小图标按设计稿去掉了：回听只针对当前句，在视频下面的跟读控制里 */
  test('有录音的句子旁边也没有图标', async ({ window }) => {
    await openVideo(window)
    await window.evaluate(
      async (bytes) =>
        globalThis.window.api.saveRecording({
          videoId: 'UF8uR6Z6KLc',
          unitIndex: 0,
          durationMs: 1700,
          startMs: 0,
          endMs: 1000,
          text: 'x',
          segSig: 'v6:500',
          bytes: new Uint8Array(bytes),
        } as unknown as Parameters<typeof globalThis.window.api.saveRecording>[0]),
      toneWav(500),
    )
    await openVideo(window)
    await expect(window.getByTestId('record-icon')).toHaveCount(0)
    await expect(window.locator('[data-testid="sentence"] button')).toHaveCount(27)
  })
})

/**
 * 停在句末、而且这一句有录音：状态行右边「已录下 N 秒」，多出「回听」一行。
 * 这里只验这一栏的样子；回听真的出声、原声接力那些在 recording.spec.ts。
 */
test('停在句末且这句有录音：状态行右边写「已录下」，多出「回听」一行', async ({ window }) => {
  await openVideo(window)

  // 给第 1 句预置一条录音，再重新加载一次让渲染层读到它
  const el = window.getByTestId('sentence').nth(0)
  const startMs = Number(await el.getAttribute('data-start-ms'))
  const endMs = Number(await el.getAttribute('data-end-ms'))
  const text = (await el.textContent())?.trim() ?? ''
  await window.evaluate(
    async (p) =>
      globalThis.window.api.saveRecording({
        videoId: 'UF8uR6Z6KLc',
        unitIndex: 0,
        durationMs: 1700,
        segSig: 'v6:500',
        ...p,
        bytes: new Uint8Array(p.bytes),
      } as unknown as Parameters<typeof globalThis.window.api.saveRecording>[0]),
    { bytes: toneWav(), text, startMs, endMs },
  )
  await openVideo(window)

  // 播放中：回听那一行是灰的，也不写「已录下」
  await window.getByTestId('shadow-continue').click()
  await expect(window.locator('[data-testid="shadow-bar"][data-phase="playing"]')).toBeVisible()
  await expect(window.getByTestId('record-review-row')).toHaveAttribute('data-enabled', 'false')
  await expect(window.getByTestId('record-done')).toHaveCount(0)
  await shoot(window, 'col-2-shadow-playing')

  await playToEndOf(window, 0)

  await expect(window.getByTestId('shadow-bar')).toHaveAttribute('data-phase', 'done')
  await expect(window.getByTestId('shadow-state')).toHaveText('第 1 句 · 轮到你了')
  await expect(window.getByTestId('shadow-sub')).toHaveText('听一下读得怎么样')

  // 状态：绿色对勾 + 文字，无边框
  const done = window.getByTestId('record-done')
  await expect(done).toHaveText('已录下 1.7 秒')
  await expect(done.locator('svg')).toHaveAttribute('data-icon', 'check')
  expect(await done.evaluate((el) => getComputedStyle(el).color)).toBe('rgb(39, 119, 63)')

  // 回听那一行：两个次要按钮，键位标在按钮里
  const row = window.getByTestId('record-review-row')
  await expect(row).toBeVisible()
  await expect(row).toContainText('回听')
  expect(
    await row
      .locator('button.ep-btn')
      .evaluateAll((els) => els.map((b) => (b.textContent ?? '').replace(/\s+/g, ' ').trim())),
  ).toEqual(['听我的 L', '原声接我的 O'])

  await shoot(window, 'col-3-paused-with-recording')
})
