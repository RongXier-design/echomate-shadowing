import { existsSync } from 'node:fs'
import type { Page } from '@playwright/test'
import {
  closePlayOptions,
  expect,
  loadVideo,
  nativePause,
  nativePlay,
  openPlayOptions,
  playToEndOf,
  positionMs,
  replaySentence,
  seekTo,
  shoot,
  test,
} from './fixtures'

/**
 * 逐句跟读的 E2E（v2.2，设计稿 Shadow）。跑在假播放器 + 本地字幕替身上。
 *
 * 假播放器按真实时钟推进，所以"播到句末真的会自动停下"是被真验证的，
 * 只是不用等真视频、也不联网。
 *
 * ## 和 v2.1 的区别
 *
 * 没有「跟读模式」开关了：**字幕就绪后就是逐句暂停**。「自动跟读」v2.2 删掉过，
 * v2.3 作为默认关的可选开关加回来（tests/e2e/auto-shadow.spec.ts），这一组都在它关着时验。
 * 跟读控制在视频正下方，每个按钮上标着自己的快捷键。应用自己**不画**播放键和进度条：
 * 播放和进度用视频上的 YouTube 原生控件，用户在那边拖进度、点播放 / 暂停时
 * 跟读要接得上（最后一组）。
 * 换句靠 上一句 / 下一句 / 句尾的重播按钮——点句子的文字不再重播。
 */

const URL = 'https://www.youtube.com/watch?v=UF8uR6Z6KLc'

async function open(window: Page) {
  await loadVideo(window, URL)
  await window.locator('[data-testid="transcript"][data-status="ready"]').waitFor()
}

const bar = (window: Page) => window.getByTestId('shadow-bar')
const playing = (window: Page) =>
  window.locator('[data-testid="player-status"][data-status="playing"]')

/** 读某句的起止时间 */
async function bounds(window: Page, index: number) {
  const s = window.getByTestId('sentence').nth(index)
  return {
    start: Number(await s.getAttribute('data-start-ms')),
    end: Number(await s.getAttribute('data-end-ms')),
  }
}

/**
 * 还没开始播时，播放器上盖着我们自己的封面（PlayCover）：画面正中本来是 YouTube 的红色播放键，
 * 而要用户按的是 Space。点封面和按 Space 是同一件事；播过之后这次打开期间不再出现。
 */
test.describe('还没开始播时的封面', () => {
  test('打开视频：封面盖住整个播放器，写着按 Space；点它就播当前句', { tag: '@smoke' }, async ({ window }) => {
    await open(window)
    const cover = window.getByTestId('play-cover')
    await expect(cover).toBeVisible()
    await expect(cover).toContainText('Space')
    await expect(cover).toContainText('播放这一句')
    const geo = await window.evaluate(() => {
      const r = (id: string) => document.querySelector(`[data-testid="${id}"]`)!.getBoundingClientRect()
      const [c, w] = [r('play-cover'), r('player-status')]
      const mid = document.elementFromPoint(w.left + w.width / 2, w.top + w.height / 2)
      return {
        same: Math.abs(c.width - w.width) < 1 && Math.abs(c.height - w.height) < 1,
        onTop: !!mid?.closest('[data-testid="play-cover"]'),
      }
    })
    expect(geo).toEqual({ same: true, onTop: true })

    await cover.click()
    await expect(bar(window)).toHaveAttribute('data-phase', 'playing')
    await expect(bar(window)).toHaveAttribute('data-index', '0')
    await expect(cover).toHaveCount(0)
  })

  test('按 Space 开始也一样；之后停在句末、暂停、切页回来都不再盖', async ({ window }) => {
    await open(window)
    const cover = window.getByTestId('play-cover')
    await expect(cover).toBeVisible()
    await window.keyboard.press('Space')
    await expect(playing(window)).toBeVisible()
    await expect(cover).toHaveCount(0)

    // 停在句末
    const b = await bounds(window, 0)
    await seekTo(window, b.end - 600)
    await expect(window.locator('[data-testid="shadow-bar"][data-paused="true"]')).toBeVisible({ timeout: 8000 })
    await expect(cover).toHaveCount(0)

    // 切到生词本再回来
    await window.getByTestId('tab-vocab').click()
    await window.getByTestId('tab-play').click()
    await expect(bar(window)).toBeVisible()
    await expect(cover).toHaveCount(0)
  })

  test('字幕还没好时不盖：那时用原生控件先看一遍', async ({ window }) => {
    await loadVideo(window, URL)
    // 字幕就绪之前的任何一刻，封面都不该在；就绪之后才出现
    const seen = await window.evaluate(async () => {
      const t = document.querySelector('[data-testid="transcript"]')
      const ready = () => t?.getAttribute('data-status') === 'ready'
      let early = false
      for (let i = 0; i < 100 && !ready(); i++) {
        if (document.querySelector('[data-testid="play-cover"]')) early = true
        await new Promise((r) => setTimeout(r, 20))
      }
      return early
    })
    expect(seen).toBe(false)
    await expect(window.getByTestId('play-cover')).toBeVisible()
  })
})

test.describe('字幕就绪就是跟读', () => {
  test('没有「跟读模式」开关；「自动跟读」默认关着；跟读控制直接在视频下面', async ({ window }) => {
    await open(window)

    await expect(window.getByTestId('shadow-toggle')).toHaveCount(0)
    await expect(window.getByTestId('auto-shadow-toggle')).toHaveCount(0)
    // 逐句暂停是默认的：「播放选项」里「每句播完停下」开着
    await openPlayOptions(window)
    await expect(window.getByTestId('opt-pause')).toHaveAttribute('aria-checked', 'true')
    await closePlayOptions(window)
    // 自动跟读 v2.3 加回来了，但默认关着：停在句末也是等用户自己按 Space（详见 auto-shadow.spec.ts）
    await expect(window.getByTestId('auto-shadow-row')).toHaveAttribute('data-on', 'false')
    await expect(window.getByTestId('auto-shadow-switch')).toHaveAttribute('aria-checked', 'false')

    await expect(bar(window)).toBeVisible()
    await expect(bar(window)).toHaveAttribute('data-index', '0')
    await expect(window.getByTestId('shadow-progress')).toHaveText('1 / 27')

    // 紧贴在视频正下方，上面一条 2px 墨色线
    const stage = (await window.getByTestId('player-stage').boundingBox())!
    const panel = (await bar(window).boundingBox())!
    expect(panel.y).toBeGreaterThanOrEqual(stage.y + stage.height)
    expect(panel.y - (stage.y + stage.height)).toBeLessThan(40)
    // 和视频的深色外框左右对齐（窗口不够高时视频在外框里居中缩窄，外框始终满宽）
    const frame = (await window.getByTestId('player-status').boundingBox())!
    expect(Math.round(panel.x)).toBe(Math.round(frame.x))
    expect(Math.round(panel.x + panel.width)).toBe(Math.round(frame.x + frame.width))
    const line = await bar(window).evaluate((el) => {
      const cs = getComputedStyle(el)
      return `${cs.borderTopWidth} ${cs.borderTopColor}`
    })
    expect(line).toBe('2px rgb(18, 18, 18)')
  })

  test('跟读视图里没有普通播放条：没有大播放键，没有进度条', async ({ window }) => {
    await open(window)
    await expect(window.getByTestId('play-toggle')).toHaveCount(0)
    await expect(window.getByTestId('seek')).toHaveCount(0)
    await expect(window.locator('[data-testid="play-body"] input[type="range"]')).toHaveCount(0)
  })

  test('五个按钮按设计稿的顺序排，快捷键以小方框标在按钮里', async ({ window }) => {
    await open(window)

    const labels = await bar(window)
      .locator('.ep-shadow-actions button')
      .evaluateAll((els) => els.map((el) => (el.textContent ?? '').replace(/\s+/g, ' ').trim()))
    expect(labels).toEqual(['上一句 ←', '重复本句 ↓', '开始录音 ↩', '继续 Space', '下一句 →'])

    // 键位是按钮**里面**的一个带边框的小方框，不是悬停提示
    for (const id of ['shadow-prev', 'shadow-repeat', 'record-toggle', 'shadow-continue', 'shadow-next']) {
      const kbd = window.getByTestId(id).locator('.ep-kbd')
      await expect(kbd).toBeVisible()
      expect(await kbd.evaluate((el) => getComputedStyle(el).borderTopStyle)).toBe('solid')
      await expect(window.getByTestId(id)).not.toHaveAttribute('title', /.+/)
    }

    // 按钮下面什么都不再跟：播放选项收进了状态行最右的入口（细节在 play-options.spec.ts）
    await expect(window.getByTestId('shadow-note')).toHaveCount(0)
    await expect(window.getByTestId('play-options')).toHaveCount(0)
    await expect(window.getByTestId('play-options-toggle')).toBeVisible()
    expect(
      await window.getByTestId('play-main').evaluate((el) => el.lastElementChild?.getAttribute('data-testid')),
      '跟读控制下面还有东西',
    ).toBe('shadow-bar')
  })

  test('刚加载完视频停着：状态说等你开始，按 Space 从第 1 句播起', { tag: '@smoke' }, async ({ window }) => {
    await open(window)

    await expect(bar(window)).toHaveAttribute('data-phase', 'waiting')
    await expect(window.getByTestId('shadow-state')).toHaveText('第 1 句 · 等你开始')
    await expect(window.getByTestId('shadow-sub')).toHaveText('按 Space 播这一句')

    await window.keyboard.press('Space')

    await expect(playing(window)).toBeVisible()
    await expect(bar(window)).toHaveAttribute('data-phase', 'playing')
    await expect(bar(window)).toHaveAttribute('data-index', '0')
    await expect(window.getByTestId('shadow-state')).toHaveText('第 1 句 · 正在播原声')
    await expect(window.getByTestId('shadow-sub')).toHaveText('播完会停下等你')
    await expect(window.getByTestId('shadow-hint')).toHaveText('这一句播完会自动停下。')
  })

  test.describe('没有字幕', () => {
    test.use({ fixtureCaptions: 'none' })

    test('没有跟读控制，应用也不另画播放键：视频下面什么按钮都没有', async ({ window }) => {
      await loadVideo(window, URL)
      await expect(window.getByTestId('transcript-error')).toBeVisible()
      await expect(bar(window)).toHaveCount(0)
      await expect(window.getByTestId('play-toggle')).toHaveCount(0)
      await expect(window.locator('[data-testid="play-main"] button')).toHaveCount(0)
      // 右栏说清为什么没有：这个视频没有字幕，没法切成一句一句
      await expect(window.getByTestId('captions-progress')).toContainText(
        '没有字幕就没法切成一句一句。',
      )
    })
  })
})

test.describe('逐句暂停', () => {
  test('播到当前句末尾会自动暂停，状态变成「轮到你了」', { tag: '@smoke' }, async ({ window }) => {
    await open(window)

    const b = await bounds(window, 1)
    await replaySentence(window, 1)
    await seekTo(window, b.end - 1500)
    await expect(playing(window)).toBeVisible()

    // 轮询是 200ms 一次，越过句末后很快就该停
    await expect(window.locator('[data-testid="shadow-bar"][data-paused="true"]')).toBeVisible({
      timeout: 6000,
    })
    await expect(playing(window)).toHaveCount(0)
    await expect(bar(window)).toHaveAttribute('data-phase', 'turn')
    await expect(window.getByTestId('shadow-state')).toHaveText('第 2 句 · 轮到你了')
    await expect(window.getByTestId('shadow-sub')).toHaveText('跟着读一遍')
    await expect(window.getByTestId('shadow-progress')).toHaveText('2 / 27')

    // 确实停在了这句末尾之后，而不是别的地方
    const at = await positionMs(window)
    expect(at).toBeGreaterThanOrEqual(b.end)
    expect(at).toBeLessThan(b.end + 1500)
    // 真的停住了
    await window.waitForTimeout(600)
    expect(await positionMs(window)).toBe(at)

    const shot = await shoot(window, 'shadow-paused')
    expect(existsSync(shot)).toBe(true)
  })

  /**
   * 「继续」**只在轮到用户时才是主要按钮**。播放中它是次要样式——
   * 一直画成最醒目的按钮，等于把"现在轮到你"这个信号用废了。
   * 量的是真实的底色，不是 class。
   */
  test('「继续」播放中是次要按钮，停在句末时变成这一屏唯一的主要按钮', async ({ window }) => {
    await open(window)
    const btn = window.getByTestId('shadow-continue')
    const bg = () => btn.evaluate((el) => getComputedStyle(el).backgroundColor)

    await replaySentence(window, 1)
    await expect(playing(window)).toBeVisible()
    await expect(btn).toHaveAttribute('data-primary', 'false')
    expect(await bg()).toBe('rgb(255, 255, 255)')
    await expect(window.locator('[data-testid="play-body"] button.ep-btn.primary')).toHaveCount(0)

    await playToEndOf(window, 1)
    await expect(btn).toHaveAttribute('data-primary', 'true')
    expect(await bg()).toBe('rgb(18, 18, 18)')
    await expect(window.locator('[data-testid="play-body"] button.ep-btn.primary')).toHaveCount(1)
  })

  test('停在句末时当前句的标记仍停在这一句，不会提前跳到下一句', async ({ window }) => {
    await open(window)
    await playToEndOf(window, 1)

    // 此刻播放位置已经越过第 2 句末尾、落进第 3 句的区间了，
    // 按播放位置标记就会提前跳走——这里必须还是第 2 句。
    await expect(window.locator('[data-testid="transcript"]')).toHaveAttribute(
      'data-active-index',
      '1',
    )
    await expect(window.getByTestId('sentence').nth(1)).toHaveAttribute('data-active', 'true')
  })

  test('按「继续」播下一句', { tag: '@smoke' }, async ({ window }) => {
    await open(window)
    await playToEndOf(window, 1)

    const next = await bounds(window, 2)
    await window.getByTestId('shadow-continue').click()

    await expect(playing(window)).toBeVisible()
    await expect(bar(window)).toHaveAttribute('data-paused', 'false')
    await expect(window.getByTestId('shadow-state')).toHaveText('第 3 句 · 正在播原声')
    // 自动推进来的，不是用户点名的
    await expect(bar(window)).toHaveAttribute('data-sticky', '')

    const at = await positionMs(window)
    expect(at).toBeGreaterThanOrEqual(next.start)
    expect(at).toBeLessThan(next.start + 2000)
  })

  test('读到最后一句后「继续」不会卡住', async ({ window }) => {
    await open(window)

    const count = await window.getByTestId('sentence').count()
    await replaySentence(window, count - 1)
    await expect(bar(window)).toHaveAttribute('data-index', String(count - 1))
    // 最后一句上没有下一句
    await expect(window.getByTestId('shadow-next')).toBeDisabled()

    await window.getByTestId('shadow-continue').click()

    // 不再拦截，继续正常播放
    await expect(window.getByTestId('shadow-state')).toHaveText('已读到末尾')
    await expect(bar(window)).toHaveAttribute('data-phase', 'ended')
    await expect(playing(window)).toBeVisible()

    // 「上一句」能回到最后一句
    await window.getByTestId('shadow-prev').click()
    await expect(bar(window)).toHaveAttribute('data-index', String(count - 1))
  })

  /**
   * 「继续」按钮在读到末尾后是禁用的，空格走的是同一个动作，得是同一条规矩。
   * 不拦的话"-1 的下一句"算出来是第 0 句：整个视频跳回开头重播，进度丢了。
   */
  test('已读到末尾后再按空格：没有反应，不会跳回第 1 句', async ({ window }) => {
    await open(window)
    const count = await window.getByTestId('sentence').count()
    await replaySentence(window, count - 1)
    const last = await bounds(window, count - 1)

    await window.keyboard.press('Space')
    await expect(bar(window)).toHaveAttribute('data-phase', 'ended')
    await expect(window.getByTestId('shadow-continue')).toBeDisabled()

    await window.keyboard.press('Space')
    await window.waitForTimeout(400)
    await expect(bar(window)).toHaveAttribute('data-phase', 'ended')
    await expect(bar(window)).toHaveAttribute('data-index', '-1')
    expect(await positionMs(window)).toBeGreaterThanOrEqual(last.start)
  })
})

test.describe('快捷键', () => {
  test('Space = 继续', { tag: '@smoke' }, async ({ window }) => {
    await open(window)
    await playToEndOf(window, 1)

    const next = await bounds(window, 2)
    await window.keyboard.press('Space')

    await expect(playing(window)).toBeVisible()
    await expect(window.getByTestId('shadow-state')).toHaveText('第 3 句 · 正在播原声')
    expect(await positionMs(window)).toBeGreaterThanOrEqual(next.start)
  })

  test('↓ = 重复本句：回到本句开头重播，不推进', { tag: '@smoke' }, async ({ window }) => {
    await open(window)

    const b = await bounds(window, 1)
    await replaySentence(window, 1)
    await seekTo(window, b.end - 1500)
    await expect.poll(() => positionMs(window)).toBeGreaterThan(b.start + 500)

    await window.keyboard.press('ArrowDown')

    await expect.poll(() => positionMs(window)).toBeLessThan(b.start + 1200)
    expect(await positionMs(window)).toBeGreaterThanOrEqual(b.start)
    await expect(playing(window)).toBeVisible()
    await expect(window.getByTestId('shadow-state')).toHaveText('第 2 句 · 正在播原声')

    // 按钮和键是同一件事：停在句末后点「重复本句」也回到句首
    await playToEndOf(window, 1)
    await window.getByTestId('shadow-repeat').click()
    await expect(bar(window)).toHaveAttribute('data-paused', 'false')
    await expect(bar(window)).toHaveAttribute('data-index', '1')
    await expect.poll(() => positionMs(window)).toBeLessThan(b.start + 1200)
  })

  test('← / → = 上一句 / 下一句：从那一句的开头播起', { tag: '@smoke' }, async ({ window }) => {
    await open(window)
    await replaySentence(window, 3)
    await expect(bar(window)).toHaveAttribute('data-index', '3')

    await window.keyboard.press('ArrowRight')
    await expect(bar(window)).toHaveAttribute('data-index', '4')
    const four = await bounds(window, 4)
    await expect.poll(() => positionMs(window)).toBeGreaterThanOrEqual(four.start)
    expect(await positionMs(window)).toBeLessThan(four.start + 1500)
    await expect(playing(window)).toBeVisible()
    // 用户点名要的那一句：哪怕按规则本该跳过也照常停
    await expect(bar(window)).toHaveAttribute('data-sticky', '4')

    await window.keyboard.press('ArrowLeft')
    await window.keyboard.press('ArrowLeft')
    await expect(bar(window)).toHaveAttribute('data-index', '2')
    const two = await bounds(window, 2)
    await expect.poll(() => positionMs(window)).toBeLessThan(two.start + 1500)

    // 按钮同理
    await window.getByTestId('shadow-next').click()
    await expect(bar(window)).toHaveAttribute('data-index', '3')
    await window.getByTestId('shadow-prev').click()
    await expect(bar(window)).toHaveAttribute('data-index', '2')

    // 第一句上再「上一句」就是重播第一句，不会跑到 -1
    await replaySentence(window, 0)
    await window.keyboard.press('ArrowLeft')
    await expect(bar(window)).toHaveAttribute('data-index', '0')
  })

  /** 停在句末时按 → 是**跳过**，不是"读完了"：和「继续」不一样，它不揭开遮盖（见 mask.spec） */
  test('停在句末时 → 也能走', async ({ window }) => {
    await open(window)
    await playToEndOf(window, 1)
    await window.keyboard.press('ArrowRight')
    await expect(bar(window)).toHaveAttribute('data-index', '2')
    await expect(bar(window)).toHaveAttribute('data-paused', 'false')
  })

  test('M = 切换遮盖：一下遮上，再一下回到不遮盖', async ({ window }) => {
    await open(window)
    const first = window.getByTestId('sentence').first()
    await expect(first).toHaveAttribute('data-masked', 'false')

    await window.keyboard.press('m')
    await expect(first).toHaveAttribute('data-masked', 'true')
    await expect(first.getByTestId('masked-word').first()).toBeVisible()

    await window.keyboard.press('m')
    await expect(first).toHaveAttribute('data-masked', 'false')
    await expect(window.getByTestId('masked-word')).toHaveCount(0)
  })

  /**
   * 在输入框里打字时不抢键。跟读视图里有一个输入框（字幕栏底部的手动查词）：
   * 在里面打 r / l / c / m / 空格 / 方向键，都只是打字。
   */
  test('在输入框里打字时一个键都不抢', async ({ window }) => {
    await open(window)
    await replaySentence(window, 2)
    await expect(bar(window)).toHaveAttribute('data-index', '2')

    const input = window.getByTestId('dict-search-input')
    await input.click()
    await window.keyboard.type('r l c m')
    await window.keyboard.press('ArrowLeft')
    await window.keyboard.press('ArrowRight')

    await expect(input).toHaveValue('r l c m')
    await expect(bar(window)).toHaveAttribute('data-index', '2')
    await expect(bar(window)).toHaveAttribute('data-sticky', '2')
    await expect(window.getByTestId('sentence').first()).toHaveAttribute('data-masked', 'false')
  })

  /** ⌘R 是刷新、⌘C 是复制——带修饰键的组合不是我们的 */
  test('带 ⌘ / Ctrl 的组合键不当快捷键', async ({ window }) => {
    await open(window)
    await replaySentence(window, 2)
    const b = await bounds(window, 2)
    // 这一句正好 2000ms 长：挪到句子中间，别挪到句末（落在句末会被认成拖到了下一句）
    await seekTo(window, b.start + 300)

    await window.keyboard.press('Control+m')
    await window.keyboard.press('Control+ArrowRight')

    await expect(bar(window)).toHaveAttribute('data-index', '2')
    await expect(window.getByTestId('sentence').first()).toHaveAttribute('data-masked', 'false')
  })

  /**
   * 刚用鼠标点过「继续」，焦点还留在那个按钮上，这时按空格：要的是"再继续一句"。
   * 不处理的话浏览器会把空格当成"再点一次有焦点的按钮"，和快捷键叠在一起**一次走两句**。
   */
  test('鼠标点过「继续」之后再按空格，只往下走一句', async ({ window }) => {
    await open(window)
    await playToEndOf(window, 1)
    await window.getByTestId('shadow-continue').click()
    await expect(bar(window)).toHaveAttribute('data-index', '2')

    const b = await bounds(window, 2)
    await seekTo(window, b.end - 600)
    await expect(
      window.locator('[data-testid="shadow-bar"][data-paused="true"][data-index="2"]'),
    ).toBeVisible({ timeout: 8000 })

    await window.keyboard.press('Space')
    await expect(bar(window)).toHaveAttribute('data-index', '3')
    await window.waitForTimeout(400)
    await expect(bar(window)).toHaveAttribute('data-index', '3')
  })

  /** 系统的按键重复（按住不放）不算数：一次按键是一个动作 */
  test('按住空格不放：只往下走一句，不会一路跳下去', async ({ window }) => {
    await open(window)
    await playToEndOf(window, 1)

    // 键已经按下时再 down 一次，发出的就是 repeat=true 的 keydown
    await window.keyboard.down('Space')
    await expect(bar(window)).toHaveAttribute('data-index', '2')
    await expect(playing(window)).toBeVisible()
    for (let i = 0; i < 6; i++) {
      await window.keyboard.down('Space')
      await window.waitForTimeout(40)
    }
    await window.keyboard.up('Space')

    await expect(bar(window)).toHaveAttribute('data-index', '2')
  })

  /**
   * 浮层关掉时焦点会还给「设置」按钮。那是程序放回去的焦点，不是用户用 Tab 走过去的：
   * 鼠标用户接着按空格要的是「继续」，而不是把设置再打开一次。
   */
  for (const how of ['Esc', '关闭按钮'] as const) {
    test(`鼠标点开设置、用${how}关掉之后，空格仍是「继续」，回车不会再打开设置`, async ({ window }) => {
      await open(window)
      await playToEndOf(window, 1)

      await window.getByTestId('settings-open').click()
      await expect(window.getByTestId('settings-panel')).toBeVisible()
      if (how === 'Esc') await window.keyboard.press('Escape')
      else await window.getByTestId('settings-close').click()
      await expect(window.getByTestId('settings-panel')).toHaveCount(0)
      await expect(window.getByTestId('settings-open')).toBeFocused()

      await window.keyboard.press('Space')
      await expect(bar(window)).toHaveAttribute('data-index', '2')
      await expect(window.getByTestId('settings-panel')).toHaveCount(0)
    })
  }

  test('全程用键盘的人：Tab 到「设置」按空格是打开设置，不是「继续」', async ({ window }) => {
    await open(window)
    await playToEndOf(window, 1)

    await window.getByTestId('app-brand').focus()
    await window.keyboard.press('Tab')
    await expect(window.getByTestId('settings-open')).toBeFocused()
    await window.keyboard.press('Space')

    await expect(window.getByTestId('settings-panel')).toBeVisible()
    await expect(bar(window)).toHaveAttribute('data-index', '1')
  })

  test('R 是不显示的备用键：按了仍然重复本句', async ({ window }) => {
    await open(window)
    await expect(window.getByTestId('shadow-repeat')).not.toContainText('R')

    const b = await bounds(window, 1)
    await replaySentence(window, 1)
    await seekTo(window, b.end - 1500)
    await expect.poll(() => positionMs(window)).toBeGreaterThan(b.start + 500)

    await window.keyboard.press('r')

    await expect.poll(() => positionMs(window)).toBeLessThan(b.start + 1200)
    expect(await positionMs(window)).toBeGreaterThanOrEqual(b.start)
    await expect(playing(window)).toBeVisible()
    await expect(bar(window)).toHaveAttribute('data-index', '1')
  })

  /**
   * ↓ 本来是滚动键。被跟读用掉之后不能两件事一起发生：重播了这一句，页面又被滚走一截。
   * 字幕栏自己会跟着播放滚，量它的 scrollTop 分不出是谁滚的——所以量的是这一下按键
   * 有没有被应用吃掉（preventDefault）。↑ 没被用，应用不该碰它。
   */
  test('↓ 被跟读用掉：这一下不再交给浏览器去滚页面；↑ 不受影响', async ({ window }) => {
    await open(window)
    await playToEndOf(window, 0)

    // 晚于应用注册，所以跑在它后面：读得到应用有没有 preventDefault
    await window.evaluate(() => {
      const seen: Record<string, boolean> = {}
      ;(globalThis as unknown as { __arrows: Record<string, boolean> }).__arrows = seen
      globalThis.addEventListener('keydown', (e: KeyboardEvent) => {
        seen[e.code] = e.defaultPrevented
      })
    })

    await window.keyboard.press('ArrowUp')
    await window.waitForTimeout(300)
    // 跟读没有因为 ↑ 动
    await expect(bar(window)).toHaveAttribute('data-paused', 'true')
    await expect(playing(window)).toHaveCount(0)

    await window.keyboard.press('ArrowDown')
    await expect(playing(window)).toBeVisible()
    await expect(bar(window)).toHaveAttribute('data-index', '0')
    expect(await window.evaluate(() => (globalThis as unknown as { __arrows: Record<string, boolean> }).__arrows)).toEqual({
      ArrowUp: false,
      ArrowDown: true,
    })
    expect(
      await window.evaluate(() => [
        globalThis.scrollY,
        (document.querySelector('[data-testid="app-body"]') as HTMLElement).scrollTop,
        (document.querySelector('[data-testid="play-main"]') as HTMLElement).scrollTop,
      ]),
      '页面被滚动了',
    ).toEqual([0, 0, 0])
  })

  test('在输入框里按 ↓：是输入框自己的键，不重播', async ({ window }) => {
    await open(window)
    await playToEndOf(window, 0)

    const input = window.getByTestId('dict-search-input')
    await input.click()
    await input.fill('grit')
    await window.keyboard.press('ArrowDown')
    await window.keyboard.press('r')
    await window.keyboard.press('o')
    await window.waitForTimeout(400)

    await expect(bar(window)).toHaveAttribute('data-paused', 'true')
    await expect(playing(window)).toHaveCount(0)
    // 字母照常打进了输入框
    await expect(input).toHaveValue('gritro')
  })

  test('用 Tab 走到某个按钮上再按 ↓：重复本句，键盘焦点还在那个按钮上', async ({ window }) => {
    await open(window)
    await playToEndOf(window, 2)

    await window.getByTestId('shadow-prev').focus()
    await window.keyboard.press('Tab')
    const focused = () => window.evaluate(() => document.activeElement?.getAttribute('data-testid'))
    const before = await focused()
    expect(before).not.toBe('shadow-prev')
    expect(before).toBeTruthy()

    await window.keyboard.press('ArrowDown')
    await expect(playing(window)).toBeVisible()
    await expect(bar(window)).toHaveAttribute('data-index', '2')
    expect(await focused()).toBe(before)
  })

  test('「今日已练」浮层开着时方向键不动跟读', async ({ window }) => {
    await open(window)
    await replaySentence(window, 2)
    await window.getByTestId('today-open').click()
    await expect(window.getByTestId('today-panel')).toBeVisible()

    await window.keyboard.press('ArrowRight')
    await window.keyboard.press('ArrowDown')
    await window.keyboard.press('r')
    await window.waitForTimeout(300)
    await expect(bar(window)).toHaveAttribute('data-index', '2')
    await expect(window.getByTestId('today-panel')).toBeVisible()

    // 关掉之后照常
    await window.keyboard.press('Escape')
    await expect(window.getByTestId('today-panel')).toHaveCount(0)
    await window.keyboard.press('ArrowRight')
    await expect(bar(window)).toHaveAttribute('data-index', '3')
  })

  test('切到生词本时快捷键不动跟读', async ({ window }) => {
    await open(window)
    await replaySentence(window, 2)
    await window.getByTestId('tab-vocab').click()
    await window.evaluate(() => (document.activeElement as HTMLElement | null)?.blur())

    await window.keyboard.press('ArrowRight')
    await window.keyboard.press('m')

    await window.getByTestId('tab-play').click()
    await expect(bar(window)).toHaveAttribute('data-index', '2')
    await expect(window.getByTestId('sentence').first()).toHaveAttribute('data-masked', 'false')
  })
})

test.describe('句尾的重播按钮', () => {
  test('鼠标移到某一句上才显出来；点它就从那一句的开头播起', async ({ window }) => {
    await open(window)
    const row = window.getByTestId('sentence').nth(5)
    const btn = row.getByTestId('sentence-replay')
    const opacity = () => btn.evaluate((el) => getComputedStyle(el).opacity)

    // 位置一直留着（26×26），平时只是透明：显出来不许动这一句的排版
    const size = () => btn.evaluate((el) => [el.getBoundingClientRect().width, el.getBoundingClientRect().height])
    const textBox = () =>
      row.getByTestId('sentence-text').evaluate((el) => {
        const r = el.getBoundingClientRect()
        return [r.width, r.height]
      })
    expect(await opacity()).toBe('0')
    expect(await size()).toEqual([26, 26])
    const before = await textBox()
    await row.hover()
    await expect.poll(opacity).toBe('1')
    expect(await size()).toEqual([26, 26])
    expect(await textBox()).toEqual(before)
    // 里面是 16px 的 Lucide「rotate-ccw」
    const icon = btn.locator('svg')
    await expect(icon).toHaveAttribute('data-icon', 'rotate-ccw')
    expect(await icon.evaluate((el) => [el.getBoundingClientRect().width, el.getBoundingClientRect().height])).toEqual([16, 16])

    const target = await bounds(window, 5)
    await btn.click()

    await expect(window.getByTestId('shadow-state')).toHaveText('第 6 句 · 正在播原声')
    await expect(bar(window)).toHaveAttribute('data-index', '5')
    await expect(bar(window)).toHaveAttribute('data-sticky', '5')
    await expect.poll(() => positionMs(window)).toBeGreaterThanOrEqual(target.start)
  })

  test('键盘能聚焦到它，聚焦时也显出来，回车就重播', async ({ window }) => {
    await open(window)
    const btn = window.getByTestId('sentence').nth(4).getByTestId('sentence-replay')

    expect(await btn.evaluate((el) => (el as HTMLButtonElement).tabIndex)).toBe(0)
    await expect(btn).toHaveAttribute('aria-label', '从第 5 句重播')

    // 用键盘走到它（Tab），而不是 focus()：:focus-visible 只认键盘来的焦点
    await window.getByTestId('sentence').nth(3).getByTestId('sentence-replay').focus()
    await window.keyboard.press('Tab')
    await expect(btn).toBeFocused()
    await expect.poll(() => btn.evaluate((el) => getComputedStyle(el).opacity)).toBe('1')

    await window.keyboard.press('Enter')
    await expect(bar(window)).toHaveAttribute('data-index', '4')
  })

  test('句子前面没有任何图标；重播按钮不进句子的文本', async ({ window }) => {
    await open(window)
    const row = window.getByTestId('sentence').nth(2)
    const info = await row.evaluate((el) => ({
      first: (el.firstElementChild as HTMLElement).dataset.testid,
      text: el.textContent,
      inner: (el.querySelector('[data-testid="sentence-text"]') as HTMLElement).textContent,
      before: getComputedStyle(el.querySelector('[data-testid="sentence-text"]')!, '::before').content,
    }))
    expect(info.first).toBe('sentence-text')
    expect(info.text).toBe(info.inner)
    expect(info.before).toBe('none')
  })

  /**
   * 点句子的**文字**不再重播（评估报告 E1）：文字区域是用来选词的，
   * 以前选词的第一下点击会先把视频跳走。
   */
  test('点句子的文字不会重播、不会换句', async ({ window }) => {
    await open(window)
    await replaySentence(window, 2)
    await expect(bar(window)).toHaveAttribute('data-index', '2')

    await window.getByTestId('sentence').nth(6).getByTestId('sentence-text').click()
    await window.waitForTimeout(400)

    await expect(bar(window)).toHaveAttribute('data-index', '2')
    await expect(bar(window)).toHaveAttribute('data-sticky', '2')
    expect(
      await window
        .getByTestId('sentence-text')
        .first()
        .evaluate((el) => getComputedStyle(el).cursor),
    ).toBe('text')
  })
})

/**
 * 播放和进度用的是视频上的 YouTube 原生控件，用户会**绕过应用**直接操作播放器。
 * 应用那一侧只看得到两种现象：位置跳了、状态变了。这一组用假播放器的测试缝
 * （fixtures 的 seekTo / nativePlay / nativePause）造出这两种现象，验跟读接得上。
 *
 * ⚠️ 验到的是"应用看到这些现象之后怎么反应"。真实的 YouTube 播放器在这些操作下
 * 报状态的先后和时机，假播放器学不了——那一半只能真机上手点。
 */
test.describe('用视频上的原生控件操作时跟读接得上', () => {
  test('播放中拖进度条到另一句：当前句切到落点那一句，从落点接着播，到句末照常停', async ({
    window,
  }) => {
    await open(window)
    await replaySentence(window, 1)
    await expect(playing(window)).toBeVisible()

    // 往后拖：落在第 6 句的后半段
    const target = await bounds(window, 5)
    const landing = Math.max(target.start + 200, target.end - 1500)
    await seekTo(window, landing)

    await expect(bar(window)).toHaveAttribute('data-index', '5')
    await expect(bar(window)).toHaveAttribute('data-paused', 'false')
    await expect(window.getByTestId('shadow-state')).toHaveText('第 6 句 · 正在播原声')
    await expect(window.getByTestId('sentence').nth(5)).toHaveAttribute('data-active', 'true')
    await expect(playing(window)).toBeVisible()
    // 是从落点接着播的，没有被拉回这一句的开头
    expect(await positionMs(window)).toBeGreaterThanOrEqual(landing)

    // 到这一句的句末照常停下等用户
    await expect(
      window.locator('[data-testid="shadow-bar"][data-paused="true"][data-index="5"]'),
    ).toBeVisible({ timeout: 6000 })
    await expect(window.getByTestId('shadow-state')).toHaveText('第 6 句 · 轮到你了')
    const at = await positionMs(window)
    expect(at).toBeGreaterThanOrEqual(target.end)
    expect(at).toBeLessThan(target.end + 1500)
  })

  test('停在句末时往回拖进度条：切到落点那一句并播起来，不算「继续」', async ({ window }) => {
    await open(window)
    await playToEndOf(window, 4)

    const target = await bounds(window, 2)
    const landing = target.start + 200
    await seekTo(window, landing)

    await expect(bar(window)).toHaveAttribute('data-index', '2')
    await expect(bar(window)).toHaveAttribute('data-paused', 'false')
    await expect(playing(window)).toBeVisible()
    const at = await positionMs(window)
    expect(at).toBeGreaterThanOrEqual(landing)
    expect(at).toBeLessThan(target.end + 1500)
    // 拖到哪句就练哪句：是用户点名的那一句
    await expect(bar(window)).toHaveAttribute('data-sticky', '2')
  })

  test('拖到两句之间的空隙里：当前句是接下来要听到的那一句', async ({ window }) => {
    await open(window)
    await replaySentence(window, 1)

    // 找一处前一句已经结束、后一句还没开始的空隙；这份字幕里没有就拖到某一句的正开头
    const rows = await window.getByTestId('sentence').evaluateAll((els) =>
      els.map((el) => ({
        start: Number((el as HTMLElement).dataset.startMs),
        end: Number((el as HTMLElement).dataset.endMs),
      })),
    )
    let k = rows.findIndex((r, i) => i >= 3 && r.start - rows[i - 1].end >= 100)
    const inGap = k >= 0
    if (!inGap) k = 6
    const landing = inGap ? Math.round((rows[k - 1].end + rows[k].start) / 2) : rows[k].start
    await seekTo(window, landing)

    await expect(bar(window)).toHaveAttribute('data-index', String(k))
    await expect(playing(window)).toBeVisible()
  })

  test('停在句末时点原生的播放键：等同「继续」，从下一句的开头播，和空格一致', async ({ window }) => {
    await open(window)
    await playToEndOf(window, 1)
    const next = await bounds(window, 2)

    await nativePlay(window)

    await expect(playing(window)).toBeVisible()
    await expect(bar(window)).toHaveAttribute('data-index', '2')
    await expect(bar(window)).toHaveAttribute('data-paused', 'false')
    await expect(window.getByTestId('shadow-state')).toHaveText('第 3 句 · 正在播原声')
    // 和「继续」一样是自动推进，不是用户点名
    await expect(bar(window)).toHaveAttribute('data-sticky', '')
    const at = await positionMs(window)
    expect(at).toBeGreaterThanOrEqual(next.start)
    expect(at).toBeLessThan(next.start + 2000)

    // 没有一路播下去：下一句的句末照常停
    await seekTo(window, next.end - 600)
    await expect(
      window.locator('[data-testid="shadow-bar"][data-paused="true"][data-index="2"]'),
    ).toBeVisible({ timeout: 6000 })
  })

  test('播放中点原生的暂停是普通暂停；再点播放从原位置接着播，到句末照常停', async ({ window }) => {
    await open(window)

    // 挑一句够长的（4 秒以上），中途停得住
    const rows = await window.getByTestId('sentence').evaluateAll((els) =>
      els.map((el) => Number((el as HTMLElement).dataset.endMs) - Number((el as HTMLElement).dataset.startMs)),
    )
    const i = rows.findIndex((ms, k) => k >= 1 && ms >= 4000)
    expect(i, '这份字幕里没有 4 秒以上的句子，这条用例验不了').toBeGreaterThan(0)
    const b = await bounds(window, i)

    await replaySentence(window, i)
    await expect.poll(() => positionMs(window)).toBeGreaterThan(b.start + 300)

    await nativePause(window)
    await expect(window.getByTestId('player-status')).toHaveAttribute('data-status', 'paused')
    // 不是"轮到你了"：这一句还没听完
    await expect(bar(window)).toHaveAttribute('data-paused', 'false')
    await expect(bar(window)).toHaveAttribute('data-index', String(i))
    await expect(bar(window)).toHaveAttribute('data-phase', 'waiting')
    // 界面上的位置是轮询写回的，等它追上暂停那一刻的真实位置再记
    await window.waitForTimeout(450)
    const atPause = await positionMs(window)
    expect(atPause).toBeLessThan(b.end)
    await window.waitForTimeout(600)
    expect(await positionMs(window)).toBe(atPause)

    await nativePlay(window)
    await expect(playing(window)).toBeVisible()
    // 还是这一句，从停下的地方接着播——没有跳到下一句，也没有回到句首
    await expect(bar(window)).toHaveAttribute('data-index', String(i))
    const resumed = await positionMs(window)
    expect(resumed).toBeGreaterThanOrEqual(atPause)
    expect(resumed).toBeLessThan(atPause + 1500)

    // 不快进，等它自己播到句末：照常停
    await expect(
      window.locator(`[data-testid="shadow-bar"][data-paused="true"][data-index="${i}"]`),
    ).toBeVisible({ timeout: b.end - resumed + 4000 })
  })

  /**
   * 视频是一个 iframe：鼠标点它之后键盘焦点进到 iframe 里，外层页面的快捷键收不到。
   * 应用要把焦点要回来（PlayPage）。假播放器的画面也是一个真的 iframe，
   * 所以"点下去焦点真的被拿走"这一步是真的发生了的——用例先确认这一点，再验要得回来。
   */
  test('点过视频画面（焦点进了 iframe）之后按空格仍是「继续下一句」', async ({ window }) => {
    await open(window)
    await playToEndOf(window, 1)

    // 记下焦点落进过哪些元素：iframe 拿走焦点时，外层的 activeElement 就是它
    await window.evaluate(() => {
      const seen: string[] = []
      ;(globalThis as unknown as { __focusSeen: string[] }).__focusSeen = seen
      const timer = setInterval(() => seen.push(document.activeElement?.tagName ?? ''), 20)
      setTimeout(() => clearInterval(timer), 3000)
    })
    await window.getByTestId('fake-player-frame').click()

    // 前提：焦点确实进过 iframe（否则下面那一步怎么写都会过）
    await expect
      .poll(() =>
        window.evaluate(() => (globalThis as unknown as { __focusSeen: string[] }).__focusSeen.includes('IFRAME')),
      )
      .toBe(true)
    // 应用把它要回来了
    await expect.poll(() => window.evaluate(() => document.activeElement?.tagName)).not.toBe('IFRAME')

    await window.keyboard.press('Space')

    await expect(playing(window)).toBeVisible()
    await expect(bar(window)).toHaveAttribute('data-index', '2')
    await expect(window.getByTestId('shadow-state')).toHaveText('第 3 句 · 正在播原声')
  })
})
