import type { Page } from '@playwright/test'
import { difficultyTier, wordDifficulty } from '@shared/word-difficulty'
import { _electron } from '@playwright/test'
import { resolve } from 'node:path'
import {
  CAPTIONS_FIXTURE,
  LONG_CAPTIONS_FIXTURE,
  SPEAKER_CHANGE_FIXTURE,
  TAIL_CAPTIONS_FIXTURE,
  TAIL_EARLY_CAPTIONS_FIXTURE,
  closeTranscriptInfo,
  expect,
  goHome,
  loadVideo,
  openTranscriptInfo,
  playToEndOf,
  replaySentence,
  seekTo,
  shoot,
  test,
  unhover,
} from './fixtures'

/**
 * 字幕遮盖的端到端（v2-M2 §4B.7）。
 *
 * 断言刻意不只数元素：遮没遮住要去量"这个字用户到底看不看得见"
 * （ghost 的 visibility、色块的可见性、选区里有没有那几个字）。
 * M1 那条换人分隔线就是元素数全对、CSS 不生效、测试却绿着。
 */

const ROOT = resolve(import.meta.dirname, '../..')
const URL = 'https://www.youtube.com/watch?v=UF8uR6Z6KLc'

async function load(page: Page): Promise<void> {
  await loadVideo(page, URL)
  await expect(page.locator('[data-testid="transcript"][data-status="ready"]')).toBeVisible()
}

interface WordState {
  text: string
  masked: boolean
}

/**
 * 第 index 句里每个词的原文 + 遮没遮，**按文档顺序**。
 *
 * 按 DOM 走而不是按 textContent 整体切：只有这样才分得清
 * "这个词是色块里的" 还是 "这个词就摆在那儿"。
 */
async function wordStatesOf(page: Page, index = 0): Promise<WordState[]> {
  return page
    .getByTestId('sentence-text')
    .nth(index)
    .evaluate((el) => {
      const WORD = /[\p{L}\p{N}]+(?:['’\-][\p{L}\p{N}]+)*/gu
      const out: Array<{ text: string; masked: boolean }> = []
      for (const node of el.childNodes) {
        if (node.nodeType === Node.TEXT_NODE) {
          for (const m of (node.textContent ?? '').matchAll(WORD)) {
            out.push({ text: m[0], masked: false })
          }
        } else if (node instanceof HTMLElement && node.classList.contains('mask')) {
          out.push({ text: node.textContent ?? '', masked: true })
        }
      }
      return out
    })
}

/** 第 index 句里被遮住的那些词的原文 */
async function maskedWordsOf(page: Page, index = 0): Promise<string[]> {
  return (await wordStatesOf(page, index)).filter((w) => w.masked).map((w) => w.text)
}

/** 第 index 句的全部词核，顺序和原文一致 */
async function wordsOf(page: Page, index = 0): Promise<string[]> {
  return (await wordStatesOf(page, index)).map((w) => w.text)
}

/** 把一段文字切成词元。比子串匹配靠谱：被遮的 "is" 和可见的 "This" 不能混为一谈 */
function tokens(text: string): string[] {
  return text.match(/[\p{L}\p{N}]+(?:['’\-][\p{L}\p{N}]+)*/gu) ?? []
}

/**
 * 在第 index 句里框选一个词，并派发真实的 mouseup（走组件上那个 onSelect）。
 *
 * @param pick 'masked' 选一个被遮的词（整个色块）；'plain' 选一个没被遮的词
 * @returns 浏览器自己认定的选区文本
 */
async function selectWord(page: Page, pick: 'masked' | 'plain', index = 0): Promise<string> {
  return page.evaluate(
    ({ pick, index }) => {
      const el = document.querySelectorAll('[data-testid="sentence-text"]')[index]
      const sel = window.getSelection()!
      const range = document.createRange()

      if (pick === 'masked') {
        const mask = el.querySelector('.mask')
        if (!mask) throw new Error('这一句里没有被遮的词')
        range.selectNodeContents(mask)
      } else {
        // 直系文本节点 = 没被包进 .mask 的那些，也就是没被遮的词和标点
        const node = [...el.childNodes].find(
          (n) => n.nodeType === Node.TEXT_NODE && /[\p{L}\p{N}]{2,}/u.test(n.textContent ?? ''),
        )
        if (!node) throw new Error('这一句里没有没被遮的词')
        const m = /[\p{L}\p{N}]+(?:['’\-][\p{L}\p{N}]+)*/u.exec(node.textContent ?? '')!
        range.setStart(node, m.index)
        range.setEnd(node, m.index + m[0].length)
      }

      sel.removeAllRanges()
      sel.addRange(range)
      el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))
      return sel.toString()
    },
    { pick, index },
  )
}

test('默认不遮盖：全文完整显示；比例照样能选，但选了也不遮', async ({ window }) => {
  await load(window)

  await expect(window.locator('[data-testid="transcript"][data-mask-mode="none"]')).toBeVisible()
  await openTranscriptInfo(window)
  await expect(window.getByTestId('mask-mode-none')).toHaveAttribute('data-on', 'true')
  await expect(window.getByTestId('mask-mode-none')).toHaveAttribute('aria-pressed', 'true')
  await expect(window.getByTestId('masked-word')).toHaveCount(0)

  // 设计稿 PopMask：两组互不置灰。不遮盖时先把比例挑好，是"先选遮多少、再按 M 打开"的顺序
  await expect(window.getByTestId('mask-ratio-50')).toBeEnabled()
  await expect(window.getByTestId('mask-ratio-100')).toBeEnabled()
  await window.getByTestId('mask-ratio-50').click()
  await expect(window.getByTestId('mask-ratio-50')).toHaveAttribute('aria-pressed', 'true')
  await closeTranscriptInfo(window)

  // 比例记下了，模式没被它带着变：还是一个词都不遮
  await expect(window.getByTestId('transcript')).toHaveAttribute('data-mask-ratio', '50')
  await expect(window.getByTestId('transcript')).toHaveAttribute('data-mask-mode', 'none')
  await expect(window.getByTestId('masked-word')).toHaveCount(0)

  // 按 M 打开：用的就是刚才挑的那一半
  await window.keyboard.press('m')
  await expect(window.getByTestId('transcript')).toHaveAttribute('data-mask-mode', 'all')
  const words = await wordsOf(window)
  expect(await maskedWordsOf(window)).toHaveLength(Math.round(words.length / 2))
})

/**
 * 控件上的文字。用例全靠 `data-testid` 定位，不钉一下的话
 * 文案改回去也没人会红——而这三个名字是用户唯一能看到的说明。
 *
 * 「始终遮盖」不叫「全部遮盖」：模式管的是**揭不揭开**，比例管的是
 * **遮多少**，叫「全部」容易被读成"和 100% 是一回事"。
 */
test('三种模式、两档比例的名字和说明就是用户看到的那几个字', async ({ window }) => {
  await load(window)

  await openTranscriptInfo(window)
  await expect(window.getByTestId('mask-mode-none')).toHaveText('不遮盖')
  await expect(window.getByTestId('mask-mode-all')).toHaveText('始终遮盖')
  await expect(window.getByTestId('mask-mode-reveal')).toHaveText('边听边揭')
  await expect(window.getByTestId('mask-mode-hint')).toHaveText('边听边揭：这一句读完才露出文字。')

  // 比例不写百分比（设计稿 PopMask）
  await expect(window.getByTestId('mask-ratio-50')).toHaveText('一半')
  await expect(window.getByTestId('mask-ratio-100')).toHaveText('全部')
  // 「一半」遮的是哪一半、会不会变——这一行是用户唯一能看到的说明
  await expect(window.getByTestId('mask-ratio-hint')).toHaveText(
    '优先遮不常见的词。同一个视频里被遮的词是固定的。',
  )

  // 设置值没跟着文案变（库里存的还是 'all' 和 50）
  await window.getByTestId('mask-mode-all').click()
  await window.getByTestId('mask-ratio-50').click()
  await closeTranscriptInfo(window)
  const saved = await window.evaluate(() => globalThis.window.api.getShadowConfig())
  expect(saved.mask).toEqual({ mode: 'all', ratio: 50 })
})

test('始终遮盖 100%：每个词都盖住，而且用户真的看不到那几个字', { tag: '@smoke' }, async ({ window }) => {
  await load(window)
  await openTranscriptInfo(window)
  await window.getByTestId('mask-mode-all').click()
  await closeTranscriptInfo(window)

  const sentence = window.getByTestId('sentence').first()
  const blocks = sentence.getByTestId('masked-word')

  // 100% = 每个词都遮
  const words = await wordsOf(window)
  expect(words.length).toBeGreaterThan(3)
  await expect(blocks).toHaveCount(words.length)
  expect(await maskedWordsOf(window)).toEqual(words)

  // 色块看得见，字看不见——这两条缺一个都不算遮住了
  await expect(blocks.first()).toBeVisible()
  await unhover(window) // 读色块底色之前先清 hover（BACKLOG #54）
  const measured = await blocks.first().evaluate((el) => {
    const ghost = el.querySelector('.mask-ghost')!
    const gs = getComputedStyle(ghost)
    const block = getComputedStyle(el, '::before')
    return {
      ghostVisibility: gs.visibility,
      ghostUserSelect: gs.userSelect,
      blockBg: block.backgroundColor,
      width: el.getBoundingClientRect().width,
      height: el.getBoundingClientRect().height,
    }
  })
  expect(measured.ghostVisibility).toBe('hidden')
  expect(measured.ghostUserSelect).toBe('none')
  // 色块有实际底色，不是透明的（透明 = 等于没遮）
  expect(measured.blockBg).not.toBe('rgba(0, 0, 0, 0)')
  expect(measured.width).toBeGreaterThan(0)
  expect(measured.height).toBeGreaterThan(0)

  const shot = await shoot(window, 'mask-all-100')
  expect(shot).toBeTruthy()
})

test('50% 时每句恰好遮 round(词数/2) 个，标点照常露出来', async ({ window }) => {
  await load(window)
  await openTranscriptInfo(window)
  await window.getByTestId('mask-mode-all').click()
  await window.getByTestId('mask-ratio-50').click()
  await closeTranscriptInfo(window)

  for (let i = 0; i < 5; i++) {
    const words = await wordsOf(window, i)
    const masked = await maskedWordsOf(window, i)
    expect(masked, `第 ${i} 句`).toHaveLength(Math.round(words.length / 2))
    // 被遮的必须都是词核，不能把标点吃进去
    for (const w of masked) expect(w).toMatch(/^[\p{L}\p{N}]+(?:['’-][\p{L}\p{N}]+)*$/u)
  }
})

test('被遮的字不能通过选中复制看到', async ({ window }) => {
  await load(window)
  await openTranscriptInfo(window)
  await window.getByTestId('mask-mode-all').click()
  await window.getByTestId('mask-ratio-50').click()
  await closeTranscriptInfo(window)

  const states = await wordStatesOf(window, 0)
  expect(states.some((w) => w.masked)).toBe(true)
  expect(states.some((w) => !w.masked)).toBe(true)

  // 框选一整句，读浏览器自己给出的选区文本
  const selected = await window.evaluate(() => {
    const el = document.querySelectorAll('[data-testid="sentence"]')[0]
    const range = document.createRange()
    range.selectNodeContents(el)
    const sel = globalThis.window.getSelection()!
    sel.removeAllRanges()
    sel.addRange(range)
    return sel.toString()
  })

  /**
   * 选区里的词元必须**恰好**是没被遮的那些，顺序也一样。
   *
   * 比"逐个 not.toContain(被遮的词)"强，也更准：子串匹配会把可见的
   * `This` 当成漏出了被遮的 `is`（第一版就是这么误报的），
   * 而且它只验了"没多"，验不到"没少"——把整句都变成色块同样能骗过去。
   */
  expect(tokens(selected)).toEqual(states.filter((w) => !w.masked).map((w) => w.text))
})

/**
 * 框选**整句**（必然跨过色块），返回浏览器认定的选区文本。
 *
 * 这才是 §4B.4 那道判断真正要挡的情形：选区里既有看得见的词、
 * 也盖着几个色块，`sel.toString()` 非空，不拦的话查词按钮照样会冒出来。
 *
 * ⚠️ 只选**一个色块**是验不到那道判断的——色块里的字不可选，
 * 选区文本是空串，`cleanSelection` 自己就把它挡掉了。
 * 第一版用例就是这么假绿的：把判断整段删掉，用例照样全绿。
 */
async function selectWholeSentence(page: Page, index = 0): Promise<string> {
  return page.evaluate((index) => {
    const el = document.querySelectorAll('[data-testid="sentence-text"]')[index]
    const range = document.createRange()
    range.selectNodeContents(el)
    const sel = globalThis.window.getSelection()!
    sel.removeAllRanges()
    sel.addRange(range)
    el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))
    return sel.toString()
  }, index)
}

/**
 * 第 index 句里第一个被遮的词（色块）/ 第一个没被遮的词在屏幕上的矩形。
 * 给真的鼠标操作用：v2.2 起查词是单击 / 拖选，不再经过浏览器的选区。
 */
async function wordBox(
  page: Page,
  pick: 'masked' | 'plain',
  index = 0,
): Promise<{ left: number; right: number; y: number; text: string }> {
  return page
    .getByTestId('sentence-text')
    .nth(index)
    .evaluate((el, pick) => {
      const range = document.createRange()
      let text = ''
      if (pick === 'masked') {
        const mask = el.querySelector('.mask')
        if (!mask) throw new Error('这一句里没有被遮的词')
        range.selectNodeContents(mask)
        text = mask.textContent ?? ''
      } else {
        const node = [...el.childNodes].find(
          (n) => n.nodeType === Node.TEXT_NODE && /[\p{L}\p{N}]{2,}/u.test(n.textContent ?? ''),
        )
        if (!node) throw new Error('这一句里没有没被遮的词')
        const m = /[\p{L}\p{N}]{2,}(?:['’\-][\p{L}\p{N}]+)*/u.exec(node.textContent ?? '')!
        range.setStart(node, m.index)
        range.setEnd(node, m.index + m[0].length)
        text = m[0]
      }
      const r = range.getClientRects()[0]
      return { left: r.left, right: r.right, y: r.top + r.height / 2, text }
    }, pick)
}

test('选区包含被遮的词时不查，同句没被遮的词照常能查', async ({ window }) => {
  await load(window)
  await openTranscriptInfo(window)
  await window.getByTestId('mask-mode-all').click()
  await window.getByTestId('mask-ratio-50').click()
  await closeTranscriptInfo(window)

  const states = await wordStatesOf(window, 0)
  expect(states.some((w) => w.masked)).toBe(true)
  expect(states.some((w) => !w.masked)).toBe(true)

  const card = window.getByTestId('lookup-card')
  const close = async () => {
    await window.getByTestId('lookup-close').click()
    await expect(card).toHaveCount(0)
  }

  // 先让卡片真的出现一次：否则"没出现"可能只是因为选区根本没建起来
  await selectWord(window, 'plain')
  await expect(card).toBeVisible()
  await close()

  /**
   * **跨过色块的选区**：选区文本非空（能读到那几个没被遮的词），
   * 但里面盖着答案 —— 不查。
   */
  const spanning = await selectWholeSentence(window, 0)
  expect(spanning.trim().length, '整句选区是空的，这条用例什么都没验到').toBeGreaterThan(0)
  await window.waitForTimeout(300)
  await expect(card).toHaveCount(0)

  // 只选一个色块同样不查（这条走的是"选区文本为空"那条路）
  await selectWord(window, 'masked')
  await window.waitForTimeout(300)
  await expect(card).toHaveCount(0)

  // 回到没被遮的词，又能查了
  await selectWord(window, 'plain')
  await expect(card).toBeVisible()
})

/**
 * 同一条规矩，用**真的鼠标**再验一遍（v2.2：查词是单击 / 拖选，选区由应用自己算）。
 * 遮盖状态下被遮的词是"幽灵文字"——看不见但占着位置，算词的下标时不能把它漏掉或算错。
 */
test('真的用鼠标：点色块不查，拖过色块不查，点没被遮的词查到的就是那个词', async ({ window }) => {
  await load(window)
  await openTranscriptInfo(window)
  await window.getByTestId('mask-mode-all').click()
  await window.getByTestId('mask-ratio-50').click()
  await closeTranscriptInfo(window)

  const card = window.getByTestId('lookup-card')
  const masked = await wordBox(window, 'masked')
  const plain = await wordBox(window, 'plain')
  const mid = (r: { left: number; right: number }) => (r.left + r.right) / 2

  // 点色块：不查，也不把它标成蓝底
  await window.mouse.click(mid(masked), masked.y)
  await window.waitForTimeout(300)
  await expect(card).toHaveCount(0)
  await expect(window.getByTestId('lookup-hit')).toHaveCount(0)

  // 从没被遮的词拖到色块上：选区里盖着答案，不查
  await window.mouse.move(mid(plain), plain.y)
  await window.mouse.down()
  await window.mouse.move(mid(masked), masked.y, { steps: 6 })
  await window.mouse.up()
  await window.waitForTimeout(300)
  await expect(card).toHaveCount(0)
  // 被遮的词仍然看不见
  await expectMasked(window, 0)

  // 点没被遮的词：查到的正是它（前面有几个被遮的词都不影响下标）
  await window.mouse.click(mid(plain), plain.y)
  await expect(card).toBeVisible()
  await expect(window.getByTestId('lookup-term')).toHaveText(plain.text)
  await expect(window.getByTestId('lookup-hit')).toHaveText(plain.text)
  // 标出被查的词不改这一句的原文，被遮的词也还遮着
  await expectMasked(window, 0)
})

test('不遮盖时整句照常能查（遮盖的判断没有误伤 v1 行为）', async ({ window }) => {
  await load(window)
  await expect(window.getByTestId('masked-word')).toHaveCount(0)

  await selectWholeSentence(window, 0)
  await expect(window.getByTestId('lookup-card')).toBeVisible()
})

/**
 * 遮盖开着时查词，答案不能从查词卡片里漏出去。
 *
 * v2.1 卡片上有一行「原句」，要专门把同句里被遮的词再盖一遍。
 * v2.2 卡片紧贴在那一句下面，「原句」那一行整个去掉了——这个口子在结构上就没有了。
 * 这里钉住的是：卡片上没有那一行，上面那一句也还遮着。
 */
test('遮盖开着时查一个没被遮的词：卡片里不重复原句，那一句还遮着', async ({ window }) => {
  await load(window)
  await openTranscriptInfo(window)
  await window.getByTestId('mask-mode-all').click()
  await window.getByTestId('mask-ratio-50').click()
  await closeTranscriptInfo(window)

  const masked = await maskedWordsOf(window, 0)
  expect(masked.length).toBeGreaterThan(0)

  const plain = await wordBox(window, 'plain')
  await window.mouse.click((plain.left + plain.right) / 2, plain.y)
  const card = window.getByTestId('lookup-card')
  await expect(card).toHaveAttribute('data-status', 'ready')
  await expect(window.getByTestId('lookup-term')).toHaveText(plain.text)

  // 卡片里没有「原句」，也没有任何一块遮盖（没有东西需要遮）
  await expect(window.getByTestId('lookup-context')).toHaveCount(0)
  expect(await card.evaluate((el) => el.querySelectorAll('.mask, .mask-ghost').length)).toBe(0)

  // 卡片正上方就是那一句：被遮的还是那几个词，一个都没因为查词露出来
  expect(await maskedWordsOf(window, 0)).toEqual(masked)
  await expectMasked(window, 0)
})

/**
 * 刚切到「边听边揭」时整篇都遮着——还没听过任何一句。
 *
 * （这条在 M2 第 3 步叫"表现同全部遮盖"，那时揭开逻辑还没做；
 * 第 4 步接上之后它钉的变成"起点状态"，名字跟着改了。）
 */
test('刚切到边听边揭时整篇都遮着，和始终遮盖的起点一样', async ({ window }) => {
  await load(window)

  await openTranscriptInfo(window)
  await window.getByTestId('mask-mode-all').click()
  await closeTranscriptInfo(window)
  const underAll = await maskedWordsOf(window)
  expect(underAll.length).toBeGreaterThan(0)

  await openTranscriptInfo(window)
  await window.getByTestId('mask-mode-reveal').click()
  await closeTranscriptInfo(window)
  await expect(window.locator('[data-testid="transcript"][data-mask-mode="reveal"]')).toBeVisible()

  // 整篇仍然遮着（个数相同；位置因为重新洗牌可能不同，所以只比个数）
  const underReveal = await maskedWordsOf(window)
  expect(underReveal).toHaveLength(underAll.length)
  await expect(window.getByTestId('masked-word').first()).toBeVisible()
})

/**
 * §4B.3：**切换遮盖设置时字幕停在原位**，播放器也不跳转。
 *
 * 用长字幕替身，先把全文面板滚下去、把播放位置挪到中间并暂停，
 * 再一路切模式和比例——两个数都必须**一模一样**，不是"差不多"。
 */
test.describe('切换设置不动滚动位置和播放位置', () => {
  test.use({ fixtureCaptions: LONG_CAPTIONS_FIXTURE })

  test('切模式、切比例、切回不遮盖，scrollTop 和 currentMs 都不变', async ({ window }) => {
    await load(window)

    // 跟随播放会在当前句变化时自动滚，先关掉——这条用例要验的是
    // "切遮盖不会滚"，不是和自动滚动打架
    await openTranscriptInfo(window)
    await window.getByTestId('follow-toggle').click()
    await expect(window.getByTestId('follow-toggle')).toHaveAttribute('data-on', 'false')
    await closeTranscriptInfo(window)

    // 播到中间某一句的句末停下（停住之后假播放器的时钟不走了，可以精确比对）
    await playToEndOf(window, 12)

    const body = window.getByTestId('transcript-body')
    await body.evaluate((el) => el.scrollTo({ top: 400 }))

    const snapshot = async () => ({
      scrollTop: await body.evaluate((el) => el.scrollTop),
      currentMs: Number(await window.getByTestId('shadow-bar').getAttribute('data-current-ms')),
    })

    /*
      停下的那一跳写回的位置是"发暂停指令之前读到的"，播放器真正停住的位置会晚几毫秒，
      下一跳（200ms 后）才写回来。机器忙时快照正好落在这两跳之间，差 1ms。
      所以先等位置在一整个轮询周期里不再变，再拿它当基准。
    */
    await expect
      .poll(async () => {
        const a = (await snapshot()).currentMs
        await window.waitForTimeout(300)
        return (await snapshot()).currentMs === a
      })
      .toBe(true)

    const before = await snapshot()
    expect(before.scrollTop).toBeGreaterThan(0)
    expect(before.currentMs).toBeGreaterThan(0)

    for (const id of [
      'mask-mode-all',
      'mask-ratio-50',
      'mask-ratio-100',
      'mask-mode-reveal',
      'mask-mode-none',
    ]) {
      await openTranscriptInfo(window)
      const btn = window.getByTestId(id)
      await btn.click()
      // 等这一次切换真的落到界面上，再量（不然可能量在它生效之前）
      await expect(btn).toHaveAttribute('data-on', 'true')
      await closeTranscriptInfo(window)
      expect(await snapshot(), `点了 ${id} 之后`).toEqual(before)
    }
  })
})

/**
 * "揭开时整行不跳动"（Xixi 2026-10-10 定）。
 *
 * 色块的宽度不是算出来的，是让真词自己撑出来的（ghost 用 visibility: hidden，
 * 仍然占位）。所以遮和不遮两种状态下，这一句的**行数和高度必须完全一样**，
 * 宽度只允许有亚像素级的差别（inline-block 边界上丢了字距微调）。
 */
test('遮上和揭开，句子的行数与高度完全一致，宽度几乎不变', async ({ window }) => {
  await load(window)

  const box = async () =>
    window
      .getByTestId('sentence')
      .first()
      .evaluate((el) => {
        const r = el.getBoundingClientRect()
        return { lines: el.getClientRects().length, height: r.height, width: r.width }
      })

  const plain = await box()
  await openTranscriptInfo(window)
  await window.getByTestId('mask-mode-all').click()
  await closeTranscriptInfo(window)
  await expect(window.getByTestId('masked-word').first()).toBeVisible()
  const masked = await box()

  expect(masked.lines).toBe(plain.lines)
  expect(masked.height).toBe(plain.height)
  expect(Math.abs(masked.width - plain.width)).toBeLessThan(2)
})

/**
 * 用户的原话（v2.2）：「点击字幕遮盖会一直变换遮盖的词，我希望永远遮盖的是相同的词，
 * 也就是难度较高的」。以前每次选择都换一个随机种子；现在遮哪几个词只看视频、句号和比例。
 */

/** 前几句各自被遮的词，拼成一个串——整篇的"指纹" */
async function maskPattern(page: Page, sentences = 6): Promise<string> {
  const rows: string[] = []
  for (let i = 0; i < sentences; i++) rows.push((await maskedWordsOf(page, i)).join('|'))
  return rows.join(' / ')
}

async function openHalf(page: Page): Promise<void> {
  await load(page)
  await openTranscriptInfo(page)
  await page.getByTestId('mask-mode-all').click()
  await page.getByTestId('mask-ratio-50').click()
  await closeTranscriptInfo(page)
  await expect(page.getByTestId('masked-word').first()).toBeVisible()
}

test('被遮的词是固定的：重播、换页、反复开关、切模式、切比例再切回来都不变', async ({ window }) => {
  await openHalf(window)
  const first = await maskPattern(window)
  expect(first).toMatch(/\p{L}/u)

  // 播放、句尾重播换句、切 tab 回来
  await window.getByTestId('shadow-continue').click()
  await window.waitForTimeout(300)
  expect(await maskPattern(window)).toBe(first)
  await replaySentence(window, 2)
  expect(await maskPattern(window)).toBe(first)
  await window.getByTestId('tab-vocab').click()
  await window.getByTestId('tab-play').click()
  expect(await maskPattern(window)).toBe(first)

  // 按 M 关了再开，连着五次——这正是用户报的那个动作
  for (let i = 0; i < 5; i++) {
    await window.keyboard.press('m')
    await expect(window.getByTestId('transcript')).toHaveAttribute('data-mask-mode', 'none')
    await expect(window.getByTestId('masked-word')).toHaveCount(0)
    await window.keyboard.press('m')
    await expect(window.getByTestId('transcript')).toHaveAttribute('data-mask-mode', 'all')
    expect(await maskPattern(window), `第 ${i + 1} 次按 M 重新打开`).toBe(first)
  }

  // 在浮层里点：再点一次「一半」、切到「不遮盖」再回来、换成「边听边揭」
  for (const ids of [
    ['mask-ratio-50'],
    ['mask-mode-none', 'mask-mode-all'],
    ['mask-mode-reveal'],
    ['mask-ratio-100', 'mask-ratio-50'],
  ]) {
    await openTranscriptInfo(window)
    for (const id of ids) {
      await window.getByTestId(id).click()
      await expect(window.getByTestId(id)).toHaveAttribute('data-on', 'true')
    }
    await closeTranscriptInfo(window)
    expect(await maskPattern(window), `点了 ${ids.join(' → ')} 之后`).toBe(first)
  }
})

test('重新打开同一个视频，被遮的还是同一批词', async ({ window }) => {
  await openHalf(window)
  const first = await maskPattern(window)

  for (let i = 0; i < 3; i++) {
    await load(window)
    await expect(window.getByTestId('masked-word').first()).toBeVisible()
    expect(await maskPattern(window), `第 ${i + 1} 次重开`).toBe(first)
  }
})

/**
 * 难词优先。规则本身（档位、长度）由单测钉着；这里验的是**界面上真的按它遮了**：
 * 每一句里，被遮的词没有一个比露着的词更容易。
 */
test('一半：每句遮的是更难的那些词，功能词留到最后', async ({ window }) => {
  await openHalf(window)

  let functionShown = 0
  let contentMasked = 0
  for (let i = 0; i < 8; i++) {
    const states = await wordStatesOf(window, i)
    const masked = states.filter((w) => w.masked)
    const shown = states.filter((w) => !w.masked)
    if (masked.length === 0 || shown.length === 0) continue

    const easiestMasked = Math.min(...masked.map((w) => wordDifficulty(w.text)))
    const hardestShown = Math.max(...shown.map((w) => wordDifficulty(w.text)))
    expect(
      easiestMasked,
      `第 ${i} 句：遮了 ${masked.map((w) => w.text).join(' ')}，露着 ${shown.map((w) => w.text).join(' ')}`,
    ).toBeGreaterThanOrEqual(hardestShown)

    functionShown += shown.filter((w) => difficultyTier(w.text) === 0).length
    contentMasked += masked.filter((w) => difficultyTier(w.text) > 0).length
  }
  // 不是空跑：这几句里确实有露着的功能词，也确实有被遮的实词
  expect(functionShown).toBeGreaterThan(0)
  expect(contentMasked).toBeGreaterThan(0)

  await shoot(window, 'mask-half-hard-words')
})

test('比例调大时原来被遮的词仍然被遮', async ({ window }) => {
  await openHalf(window)
  const half: string[][] = []
  for (let i = 0; i < 6; i++) {
    half.push((await wordStatesOf(window, i)).map((w, k) => (w.masked ? `${k}:${w.text}` : '')).filter(Boolean))
  }

  await openTranscriptInfo(window)
  await window.getByTestId('mask-ratio-100').click()
  await closeTranscriptInfo(window)

  for (let i = 0; i < 6; i++) {
    const all = (await wordStatesOf(window, i)).map((w, k) => (w.masked ? `${k}:${w.text}` : ''))
    for (const w of half[i]) expect(all, `第 ${i} 句`).toContain(w)
  }
})

test('遮盖不改 unit.text：被遮的句子仍然按完整文本参与断句与定位', async ({ window }) => {
  await load(window)

  const textsOf = () =>
    window.getByTestId('sentence').evaluateAll((els) => els.map((e) => e.textContent ?? ''))
  const before = await textsOf()

  await openTranscriptInfo(window)
  await window.getByTestId('mask-mode-all').click()
  await closeTranscriptInfo(window)
  await expect(window.getByTestId('masked-word').first()).toBeVisible()

  // textContent 把 ghost 里的字也算进来，所以它就是 unit.text——一个字都不该变
  expect(await textsOf()).toEqual(before)
  // 句子数和单元数也没变
  await expect(window.locator('[data-testid="transcript"]')).toHaveAttribute(
    'data-unit-count',
    String(before.length),
  )
})

test('模式和比例记得住，重开应用还在，被遮的也还是同一批词', async ({ window, userDataDir }) => {
  await load(window)
  await openTranscriptInfo(window)
  await window.getByTestId('mask-mode-reveal').click()
  await window.getByTestId('mask-ratio-50').click()
  await closeTranscriptInfo(window)
  await expect(window.locator('[data-testid="transcript"][data-mask-mode="reveal"][data-mask-ratio="50"]')).toBeVisible()
  const before = await maskPattern(window)
  expect(before).toMatch(/\p{L}/u)

  const app2 = await _electron.launch({
    args: [ROOT],
    cwd: ROOT,
    env: {
      ...Object.fromEntries(
        Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined),
      ),
      SHADOW_USER_DATA: userDataDir,
      SHADOW_FAKE_PLAYER: '1',
      SHADOW_FIXTURE_CAPTIONS: CAPTIONS_FIXTURE,
      SHADOW_FAKE_DICT: '1',
      SHADOW_FAKE_LLM: 'ok',
      SHADOW_NO_NETWORK: '1',
      NODE_ENV: 'test',
    },
  })
  try {
    const w2 = await app2.firstWindow()
    await w2.waitForLoadState('domcontentloaded')
    // 模式和比例挂在字幕栏上，得先有个视频
    await load(w2)
    await expect(
      w2.locator('[data-testid="transcript"][data-mask-mode="reveal"][data-mask-ratio="50"]'),
    ).toBeVisible()

    // 重启之后挖的洞一个没动：没有哪个"种子"需要存
    expect(await maskPattern(w2)).toBe(before)

    // settings 表里只有模式和比例两行
    const keys = await w2.evaluate(() => globalThis.window.api.getShadowConfig())
    expect(Object.keys(keys.mask).sort()).toEqual(['mode', 'ratio'])
  } finally {
    await app2.close()
  }
})

// ---------------------------------------------------------------------------
// 边听边揭的揭开时机（v2-M2 §4B.3；v2.2 起只有逐句跟读这一种播法）
// ---------------------------------------------------------------------------

/**
 * 第 index 句**用户现在看不看得见字**。
 *
 * 刻意不读 `data-masked`：那是组件自己说的话，它说错了这条断言也跟着错。
 * 这里看的是真东西——还有没有色块、ghost 是不是真的藏着。
 */
async function visuallyRevealed(page: Page, index: number): Promise<boolean> {
  return page
    .getByTestId('sentence')
    .nth(index)
    .evaluate((el) => {
      const masks = [...el.querySelectorAll('.mask')]
      if (masks.length === 0) return true
      // 还有色块，但万一它们其实是可见的（CSS 没生效），那也不算"遮着"
      return masks.every((m) => {
        const ghost = m.querySelector('.mask-ghost')
        return !ghost || getComputedStyle(ghost).visibility !== 'hidden'
      })
    })
}

/** 断言这一句**揭开了**：没有色块，而且整句文字读得出来 */
async function expectRevealed(page: Page, index: number) {
  const sentence = page.getByTestId('sentence').nth(index)
  await expect(sentence.getByTestId('masked-word')).toHaveCount(0)
  expect(await visuallyRevealed(page, index), `第 ${index} 句本该揭开`).toBe(true)
  // 选得中、读得出 = 用户真的看得见
  const text = await sentence.evaluate((el) => el.textContent ?? '')
  expect(text.trim().length).toBeGreaterThan(0)
}

/** 断言这一句**仍然遮着**：有色块，而且那些字确实藏着 */
async function expectMasked(page: Page, index: number) {
  const sentence = page.getByTestId('sentence').nth(index)
  await expect(sentence.getByTestId('masked-word').first()).toBeVisible()
  expect(await visuallyRevealed(page, index), `第 ${index} 句本该还遮着`).toBe(false)
}

/** 开到「边听边揭」+ 指定比例 */
async function openReveal(page: Page, ratio: 50 | 100 = 100): Promise<void> {
  await load(page)
  await openTranscriptInfo(page)
  await page.getByTestId('mask-mode-reveal').click()
  await page.getByTestId(`mask-ratio-${ratio}`).click()
  await closeTranscriptInfo(page)
}

/** 第 index 句的起止时间 */
async function unitTime(page: Page, index: number): Promise<{ start: number; end: number }> {
  const el = page.getByTestId('sentence').nth(index)
  return {
    start: Number(await el.getAttribute('data-start-ms')),
    end: Number(await el.getAttribute('data-end-ms')),
  }
}

/** 假播放器的视频总长（src/player/fake.ts 的 FAKE_DURATION_MS） */
const DURATION_MS = 212_000

/**
 * 揭开的规则（§4B.3）在 v2.2 之后只剩一句话：**这一句读完了才揭开**。
 *
 * "读完了"有两种：停在句末之后按「继续」/ 空格；或者这一句按规则不停
 * （换人开头的两字附和、非语音），直接播过去了。
 * 除此之外的一切——重复本句、上一句 / 下一句、句尾的重播——都是**跳**，不揭开。
 *
 * v2.1 还有"普通播放下一句播完就揭开"那一组（连同拖进度条跳过的句子仍遮着）：
 * 字幕就绪后不再有普通播放，那一组随之删掉。
 */
test.describe('边听边揭 · 逐句跟读', () => {
  test('停在句末时仍然遮着，按「继续」才揭开', { tag: '@smoke' }, async ({ window }) => {
    await openReveal(window)
    const bar = window.getByTestId('shadow-bar')

    await playToEndOf(window, 1)
    await expect(bar).toHaveAttribute('data-paused', 'true')
    // 还没跟读完 —— 绝不能提前揭开
    await expectMasked(window, 1)

    await window.getByTestId('shadow-continue').click()
    await expectRevealed(window, 1)
    // 下一句还遮着
    await expectMasked(window, 2)
  })

  test('空格和「继续」是同一件事：也揭开', async ({ window }) => {
    await openReveal(window)
    await playToEndOf(window, 1)
    await expectMasked(window, 1)

    await window.keyboard.press('Space')
    await expectRevealed(window, 1)
    await expectMasked(window, 2)
  })

  test('「重复本句」不揭开', async ({ window }) => {
    await openReveal(window)
    const bar = window.getByTestId('shadow-bar')
    await playToEndOf(window, 1)

    // 「重复本句」= 回到这一句开头重播，不算读完
    await window.getByTestId('shadow-repeat').click()
    await window.waitForTimeout(400)
    await expectMasked(window, 1)

    // 重复之后再播到末尾、按「继续」，照常揭开（不是被永久锁住了）
    await playToEndOf(window, 1)
    await expect(bar).toHaveAttribute('data-paused', 'true')
    await window.getByTestId('shadow-continue').click()
    await expectRevealed(window, 1)
  })

  /** 上一句 / 下一句是**跳**：停在句末时按 → 走掉，刚才那一句没读完，不揭开 */
  test('「下一句」「上一句」跳过去的句子不揭开', async ({ window }) => {
    await openReveal(window)
    const bar = window.getByTestId('shadow-bar')
    await playToEndOf(window, 1)

    await window.keyboard.press('ArrowRight')
    await expect(bar).toHaveAttribute('data-index', '2')
    await window.keyboard.press('ArrowRight')
    await expect(bar).toHaveAttribute('data-index', '3')
    await window.keyboard.press('ArrowLeft')
    await expect(bar).toHaveAttribute('data-index', '2')

    for (const i of [1, 2, 3]) await expectMasked(window, i)
  })

  test('句尾的重播按钮跳过去，那一句不立刻揭开；读完才揭', async ({ window }) => {
    await openReveal(window)
    await replaySentence(window, 3)
    await window.waitForTimeout(500)
    await expectMasked(window, 3)
    // 跳过去的中间那几句也没揭开
    for (const i of [0, 1, 2]) await expectMasked(window, i)

    await playToEndOf(window, 3)
    await expectMasked(window, 3)
    await window.getByTestId('shadow-continue').click()
    await expectRevealed(window, 3)
  })

  test.describe('最后一句', () => {
    test('读到最后一句，按「继续」也会揭开它', async ({ window }) => {
      await openReveal(window)

      const last = (await window.getByTestId('sentence').count()) - 1
      const bar = window.getByTestId('shadow-bar')
      await playToEndOf(window, last)
      await expectMasked(window, last)

      // 这一下走的是 nextUnitIndex 返回 -1 的那个分支
      await window.getByTestId('shadow-continue').click()
      await expect(bar).toHaveAttribute('data-index', '-1')
      await expectRevealed(window, last)
    })
  })

  /**
   * **视频播完时，最后一句也要停下来等跟读**（2026-10-11 修）。
   *
   * 原先那支要求 `currentMs >= endMs` **且** `status === 'playing'`，
   * 末句上两条会一起落空——跟读在最后一句上一声不响地不停。
   * 两种成因各一份替身：句末在总长**之外**、句末只早 **1ms**。
   */
  for (const [label, fixture] of [
    ['句末在视频总长之外', TAIL_CAPTIONS_FIXTURE],
    ['句末只比总长早 1ms（轮询看不见）', TAIL_EARLY_CAPTIONS_FIXTURE],
  ] as const) {
    test.describe(`视频播完时的最后一句 · ${label}`, () => {
      test.use({ fixtureCaptions: fixture })

      /** 从最后一句播起，把位置挪到视频快结束的地方，等它播完 */
      async function playOut(page: Page): Promise<number> {
        const last = (await page.getByTestId('sentence').count()) - 1
        const t = await unitTime(page, last)
        await replaySentence(page, last)
        await seekTo(page, Math.max(t.start, DURATION_MS - 2500))
        await expect(
          page.locator('[data-testid="player-status"][data-status="ended"]'),
        ).toBeVisible({ timeout: 15_000 })
        return last
      }

      test('停下来等跟读，而且不提前揭开', async ({ window }) => {
        await openReveal(window)
        const last = await playOut(window)

        const bar = window.getByTestId('shadow-bar')
        await expect(bar).toHaveAttribute('data-index', String(last))
        await expect(bar).toHaveAttribute('data-paused', 'true', { timeout: 5000 })
        // 还没跟读完 —— 不能提前揭开
        await expectMasked(window, last)
      })

      /**
       * 按「继续」揭开最后一句，但**不许重播**。
       *
       * 真实的 YouTube 播放器在 ENDED 状态下收到播放指令会从头开始放
       * （假播放器不会，所以这条断言盯的是"有没有调 play()"的后果：
       * 位置还在结尾、状态还是播完）。
       */
      test('按「继续」揭开最后一句，位置停在结尾、没有回到 0', async ({ window }) => {
        await openReveal(window)
        const last = await playOut(window)

        const bar = window.getByTestId('shadow-bar')
        await expect(bar).toHaveAttribute('data-paused', 'true', { timeout: 5000 })

        await window.getByTestId('shadow-continue').click()

        await expectRevealed(window, last)
        await expect(bar).toHaveAttribute('data-index', '-1')
        // 没有从头重播：位置还在结尾，状态还是播完
        await expect(
          window.locator('[data-testid="player-status"][data-status="ended"]'),
        ).toBeVisible()
        const cur = Number(await bar.getAttribute('data-current-ms'))
        expect(cur).toBeGreaterThan(DURATION_MS - 1000)

        // 再等一会儿也不会连锁推进 / 连锁揭开
        await window.waitForTimeout(1000)
        await expect(bar).toHaveAttribute('data-index', '-1')
        for (let i = 0; i < last; i++) await expectMasked(window, i)
      })
    })
  }
})

test.describe('边听边揭 · 换人附和不停的单元', () => {
  test.use({ fixtureCaptions: SPEAKER_CHANGE_FIXTURE, fixtureSource: 'auto' })

  test('不停的单元播过去就算听完了：揭开', async ({ window }) => {
    await openReveal(window)

    // 找第一句"换人开头 + ≤2 词"的附和（M1 定的那条规则：这种不停）
    const idx = await window.evaluate(() => {
      const nodes = [...document.querySelectorAll('[data-testid="sentence"]')]
      const el = nodes.find(
        (n) =>
          n.getAttribute('data-speaker-change') === 'true' &&
          (n.textContent ?? '').trim().split(/\s+/).filter(Boolean).length <= 2,
      )
      return el ? Number(el.getAttribute('data-index')) : -1
    })
    expect(idx, '这份替身里没有换人附和，用例验不到东西').toBeGreaterThan(0)
    await expectMasked(window, idx)

    // 从前一句进来，「继续」之后自动推进到这个附和并直接播过去
    await playToEndOf(window, idx - 1)
    await window.getByTestId('shadow-continue').click()

    // 附和不停、直接播过去 → 揭开
    await expect.poll(() => visuallyRevealed(window, idx), { timeout: 15_000 }).toBe(true)
    await expectRevealed(window, idx)
  })
})

test.describe('边听边揭 · 揭开记录', () => {
  /** 把第 0 句读完（播到句末 → 继续），并在第 1 句上停住。返回时第 0 句已经揭开 */
  async function revealFirst(page: Page) {
    await playToEndOf(page, 0)
    await page.getByTestId('shadow-continue').click()
    await expect.poll(() => visuallyRevealed(page, 0), { timeout: 10_000 }).toBe(true)
    await playToEndOf(page, 1)
  }

  test('切比例时保留（已揭开的句子不受新比例影响）', async ({ window }) => {
    await openReveal(window, 100)
    await revealFirst(window)

    await openTranscriptInfo(window)
    await window.getByTestId('mask-ratio-50').click()
    await closeTranscriptInfo(window)
    await expectRevealed(window, 0)
    await expectMasked(window, 2)

    await openTranscriptInfo(window)
    await window.getByTestId('mask-ratio-100').click()
    await closeTranscriptInfo(window)
    await expectRevealed(window, 0)
  })

  test('切到不遮盖再切回边听边揭，记录保留', async ({ window }) => {
    await openReveal(window)
    await revealFirst(window)

    await openTranscriptInfo(window)
    await window.getByTestId('mask-mode-none').click()
    await closeTranscriptInfo(window)
    await expectRevealed(window, 0)
    await expectRevealed(window, 2)

    await openTranscriptInfo(window)
    await window.getByTestId('mask-mode-reveal').click()
    await closeTranscriptInfo(window)
    await expectRevealed(window, 0)
    // 没读过的那些回到遮着
    await expectMasked(window, 2)
  })

  /** 快捷键 M 关掉再打开，等同切到不遮盖再切回来：回到的是「边听边揭」，记录还在 */
  test('按 M 关掉遮盖再打开：回到边听边揭，记录保留', async ({ window }) => {
    await openReveal(window)
    await revealFirst(window)

    await window.keyboard.press('m')
    await expect(window.getByTestId('transcript')).toHaveAttribute('data-mask-mode', 'none')
    await expectRevealed(window, 2)

    await window.keyboard.press('m')
    await expect(window.getByTestId('transcript')).toHaveAttribute('data-mask-mode', 'reveal')
    await expectRevealed(window, 0)
    await expectMasked(window, 2)
  })

  /**
   * 「不遮盖」期间读过去的句子**不记**进揭开记录：
   * 不然用户在不遮盖下练完整个视频，再切到边听边揭会发现整篇已经全开了。
   */
  test('不遮盖期间读过去的句子，切回边听边揭后仍然遮着', async ({ window }) => {
    await load(window)
    await expect(window.getByTestId('transcript')).toHaveAttribute('data-mask-mode', 'none')

    await playToEndOf(window, 0)
    await window.getByTestId('shadow-continue').click()
    await playToEndOf(window, 1)

    await openTranscriptInfo(window)
    await window.getByTestId('mask-mode-reveal').click()
    await closeTranscriptInfo(window)
    await expectMasked(window, 0)
  })

  test('重新加载同一个视频，全部重新遮上', async ({ window }) => {
    await openReveal(window)
    await revealFirst(window)

    await load(window)
    await expectMasked(window, 0)
  })

  test('回首屏再从「最近练过」点开，也清空揭开记录', async ({ window }) => {
    await openReveal(window)
    await revealFirst(window)

    await goHome(window)
    await window
      .locator('[data-testid="library-item"][data-video-id="UF8uR6Z6KLc"]')
      .getByTestId('library-open')
      .click()
    await expect(window.locator('[data-testid="transcript"][data-status="ready"]')).toBeVisible()

    await expectMasked(window, 0)
  })

  /**
   * 已经揭开过几句之后切到「始终遮盖」：**全都重新遮上**。
   *
   * §4B.3：始终遮盖"不自动揭开，想看答案时切到「不遮盖」"——
   * 它的含义就是字面的"全部"，不该因为之前在边听边揭下读过就露出来。
   * 记录本身保留（切回边听边揭还在），只是这个模式不看它。
   */
  test('切到「始终遮盖」时，之前揭开的也重新遮上', async ({ window }) => {
    await openReveal(window)
    await revealFirst(window)
    await expectRevealed(window, 0)

    await openTranscriptInfo(window)
    await window.getByTestId('mask-mode-all').click()
    await closeTranscriptInfo(window)
    await expectMasked(window, 0)

    // 记录没丢：切回边听边揭，那一句还是开着的
    await openTranscriptInfo(window)
    await window.getByTestId('mask-mode-reveal').click()
    await closeTranscriptInfo(window)
    await expectRevealed(window, 0)
  })

  test('「始终遮盖」下读完也一句都不揭开', async ({ window }) => {
    await load(window)
    await openTranscriptInfo(window)
    await window.getByTestId('mask-mode-all').click()
    await closeTranscriptInfo(window)

    await playToEndOf(window, 0)
    await window.getByTestId('shadow-continue').click()
    await playToEndOf(window, 1)

    await expectMasked(window, 0)
    await expectMasked(window, 1)
  })

  test('已揭开的句子整句可查词，没揭开的仍然不查', async ({ window }) => {
    await openReveal(window, 50)
    await revealFirst(window)

    const card = window.getByTestId('lookup-card')

    // 揭开了的那一句：整句选中照常查
    await selectWholeSentence(window, 0)
    await expect(card).toBeVisible()
    await window.getByTestId('lookup-close').click()
    await expect(card).toHaveCount(0)

    // 还遮着的那一句：跨过色块的选区不查
    await selectWholeSentence(window, 2)
    await window.waitForTimeout(300)
    await expect(card).toHaveCount(0)
  })

  test('真的用鼠标：揭开的句子从头拖到尾能查整句；还遮着的句子拖过色块不查', async ({ window }) => {
    await openReveal(window, 50)
    await revealFirst(window)

    const card = window.getByTestId('lookup-card')
    /** 第 index 句第一个词的左边缘、最后一个词的右边缘 */
    const ends = (index: number) =>
      window
        .getByTestId('sentence-text')
        .nth(index)
        .evaluate((el) => {
          const range = document.createRange()
          range.selectNodeContents(el)
          const rects = [...range.getClientRects()].filter((r) => r.width > 0)
          const first = rects[0]
          // 最后一个**词**所在的那一块：色块后面的句号可能单独折到下一行，那一块只有几像素宽，不能拿它当终点
          const last = rects.filter((r) => r.width > 14).pop()!
          return {
            x1: first.left + 3,
            y1: first.top + first.height / 2,
            x2: last.right - 12,
            y2: last.top + last.height / 2,
            text: el.textContent ?? '',
          }
        })

    // 揭开了的那一句：这一句已经没有色块，整句拖选就是这一句
    const open = await ends(0)
    await window.mouse.move(open.x1, open.y1)
    await window.mouse.down()
    await window.mouse.move(open.x2, open.y2, { steps: 8 })
    await window.mouse.up()
    await expect(card).toBeVisible()
    await expect(window.getByTestId('lookup-term')).toHaveText(open.text.trim())
    await window.getByTestId('lookup-close').click()
    await expect(card).toHaveCount(0)

    // 还遮着的那一句：同样的拖法，选区里盖着答案 → 不查
    await window.getByTestId('sentence').nth(2).scrollIntoViewIfNeeded()
    const shut = await ends(2)
    await window.mouse.move(shut.x1, shut.y1)
    await window.mouse.down()
    await window.mouse.move(shut.x2, shut.y2, { steps: 8 })
    await window.mouse.up()
    await window.waitForTimeout(300)
    await expect(card).toHaveCount(0)
    await expectMasked(window, 2)
  })
})
