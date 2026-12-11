import { resolve } from 'node:path'
import { _electron, type ElectronApplication, type Page } from '@playwright/test'
import {
  CAPTIONS_FIXTURE,
  clickWord,
  closePlayOptions,
  expect,
  installFakeMic,
  loadVideo,
  openPlayOptions,
  pressByKeyboard,
  openTranscriptInfo,
  playToEndOf,
  positionMs,
  readDb,
  replaySentence,
  seekTo,
  setPlayOption,
  shoot,
  SPEAKER_CHANGE_FIXTURE,
  test,
} from './fixtures'

/**
 * 播放选项（设计稿 PopPlay）：单句循环、每句播完停下、速度。
 * 入口在跟读控制状态行的最右边，点开是一个小浮层。
 *
 * 两个开关是正交的，四种组合的判断在 shared/play-options.ts（单元测试逐格验过）。
 * 这里盯的是**接到真实播放器上之后**的那几件事：
 *
 * | 要验的 | 坏掉时用户看到的 | 怎么验 |
 * |---|---|---|
 * | 循环 + 停下：空格重播这一句，→ 才去下一句 | 开了循环，一按空格还是走了 | 句子编号不变、位置回到句首 |
 * | 停下关着：句末不停，一句一句往下走 | 关了还是停 / 高亮卡在第一句 | 编号在涨、一直在播 |
 * | 只循环：句末自己回到句首 | 播过去了，或者卡在句末反复跳 | 编号不变、位置回到句首，连着两圈 |
 * | 速度真的设到了播放器上 | 分段选择变了，听起来没变 | 假播放器自己报的倍速 + 量时间走得多快 |
 * | 三项都记得住 | 每次打开都要重新设 | 同一个数据目录再起一次应用 |
 */

const ROOT = resolve(import.meta.dirname, '../..')
const URL = 'https://www.youtube.com/watch?v=UF8uR6Z6KLc'

const bar = (w: Page) => w.getByTestId('shadow-bar')
const options = (w: Page) => w.getByTestId('play-options')
const toggle = (w: Page) => w.getByTestId('play-options-toggle')
const player = (w: Page) => w.getByTestId('fake-player')
const playing = (w: Page) => w.locator('[data-testid="player-status"][data-status="playing"]')

async function open(w: Page) {
  await loadVideo(w, URL)
  await w.locator('[data-testid="transcript"][data-status="ready"]').waitFor()
}

async function bounds(w: Page, index: number) {
  const s = w.getByTestId('sentence').nth(index)
  return {
    start: Number(await s.getAttribute('data-start-ms')),
    end: Number(await s.getAttribute('data-end-ms')),
  }
}

/** 库里存的播放选项（没存过的键不在里面） */
const saved = (userDataDir: string): Record<string, string> =>
  readDb(userDataDir, (db) =>
    Object.fromEntries(
      (
        db.prepare("SELECT key, value FROM settings WHERE key LIKE 'shadow.play.%'").all() as Array<{
          key: string
          value: string
        }>
      ).map((r) => [r.key.replace('shadow.play.', ''), r.value]),
    ),
  )

/** 模拟用户在 YouTube 原生齿轮里改了速度（假播放器的测试缝） */
async function nativeRate(w: Page, rate: number) {
  await player(w).evaluate((el, r) => el.dispatchEvent(new CustomEvent('fake-rate', { detail: r })), rate)
}

/**
 * 播放位置相对真实时间走得多快。
 * 在页面里盯着 `data-current-ms` 的每次变化记时刻，首尾两次一除——
 * 从外面隔着进程读两次的话，200ms 的轮询间隔全算进误差里。
 */
async function measuredSpeed(w: Page, spanMs = 1600): Promise<number> {
  return w.getByTestId('shadow-bar').evaluate(
    (el, span) =>
      new Promise<number>((done) => {
        let first: { at: number; ms: number } | null = null
        const seen = new MutationObserver(() => {
          const now = { at: performance.now(), ms: Number(el.getAttribute('data-current-ms')) }
          if (!first) first = now
          else if (now.at - first.at >= span) {
            seen.disconnect()
            done((now.ms - first.ms) / (now.at - first.at))
          }
        })
        seen.observe(el, { attributes: true, attributeFilter: ['data-current-ms'] })
      }),
    spanMs,
  )
}

/** 用同一个数据目录再开一次应用（验"关掉再打开还记得"） */
async function relaunch(userDataDir: string): Promise<ElectronApplication> {
  return _electron.launch({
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
      SHADOW_ONBOARDED: '1',
      SHADOW_SPLASH: '0',
      SHADOW_TIPS: '0',
      NODE_ENV: 'test',
    },
  })
}

test.describe('入口和浮层的长相', () => {
  test('入口在状态行最右、进度的右边；默认收着，跟读控制下面那一行没有了', async ({ window, userDataDir }) => {
    await open(window)

    await expect(toggle(window)).toBeVisible()
    await expect(toggle(window)).toHaveText('播放选项')
    await expect(toggle(window)).toHaveAttribute('aria-haspopup', 'dialog')
    await expect(toggle(window)).toHaveAttribute('aria-expanded', 'false')
    await expect(options(window)).toHaveCount(0)
    await expect(window.getByTestId('shadow-note')).toHaveCount(0)
    // 跟读控制是左栏的最后一样东西：下面不再有那一行和那条细线
    expect(
      await window.getByTestId('play-main').evaluate((el) => el.lastElementChild?.getAttribute('data-testid')),
    ).toBe('shadow-bar')

    // 和进度同一行，在它右边，贴着跟读控制的右缘
    const progress = (await window.getByTestId('shadow-progress').boundingBox())!
    const entry = (await toggle(window).boundingBox())!
    const shadow = (await bar(window).boundingBox())!
    const state = (await window.getByTestId('shadow-state').boundingBox())!
    expect(entry.x).toBeGreaterThanOrEqual(progress.x + progress.width)
    expect(Math.abs(entry.y + entry.height / 2 - (progress.y + progress.height / 2))).toBeLessThanOrEqual(2)
    expect(Math.abs(entry.y + entry.height / 2 - (state.y + state.height / 2))).toBeLessThanOrEqual(3)
    expect(Math.round(entry.x + entry.width)).toBe(Math.round(shadow.x + shadow.width))

    // 和字幕栏的「遮盖选项」是同一种长相：无边框、下划线的文字按钮
    const look = (testId: string) =>
      window.getByTestId(testId).evaluate((el) => {
        const cs = getComputedStyle(el)
        return [cs.borderTopWidth, cs.backgroundColor, cs.textDecorationLine, cs.fontSize, cs.color, cs.cursor]
      })
    expect(await look('play-options-toggle')).toEqual(await look('mask-options'))
    expect((await look('play-options-toggle'))[2]).toBe('underline')

    // 还没碰过：库里一个键都没写
    expect(saved(userDataDir)).toEqual({})
  })

  test('点开：三行照设计稿，贴着入口弹出、右边和入口对齐；整块露出来不用滚', async ({ window }) => {
    await open(window)
    await toggle(window).click()

    const pop = options(window)
    await expect(pop).toBeVisible()
    await expect(pop).toHaveAttribute('role', 'dialog')
    await expect(pop).toHaveAttribute('aria-label', '播放选项')
    await expect(toggle(window)).toHaveAttribute('aria-expanded', 'true')

    // 默认：循环关、停下开、速度 1×
    await expect(window.getByTestId('opt-loop')).toHaveAttribute('aria-checked', 'false')
    await expect(window.getByTestId('opt-pause')).toHaveAttribute('aria-checked', 'true')
    await expect(window.getByTestId('opt-rate').getByRole('button')).toHaveText(['0.75×', '1×', '1.25×'])
    await expect(window.getByTestId('opt-rate-1')).toHaveAttribute('aria-pressed', 'true')
    await expect(window.getByTestId('opt-rate-0.75')).toHaveAttribute('aria-pressed', 'false')
    await expect(window.getByTestId('opt-rate-1.25')).toHaveAttribute('aria-pressed', 'false')
    await expect(player(window)).toHaveAttribute('data-rate', '1')

    // 每项一行，不带说明文字
    expect(
      await pop.evaluate((el) => [...el.children].map((c) => (c.textContent ?? '').replace(/\s+/g, ''))),
    ).toEqual(['单句循环', '每句播完停下', '速度0.75×1×1.25×'])
    await expect(pop.locator('p')).toHaveCount(0)

    // 读屏念得出每个控件叫什么：开关的名字来自旁边那个 label
    await expect(pop.getByRole('switch', { name: '单句循环' })).toBeVisible()
    await expect(pop.getByRole('switch', { name: '每句播完停下' })).toBeVisible()
    await expect(pop.getByRole('group', { name: '播放速度' })).toBeVisible()

    // 位置：从入口下方弹出（隔 8px），右边对齐；宽 340～380；整个在窗口里，不用在里面滚
    const entry = (await toggle(window).boundingBox())!
    const box = (await pop.boundingBox())!
    const vw = await window.evaluate(() => [globalThis.innerWidth, globalThis.innerHeight])
    expect(Math.round(box.y - (entry.y + entry.height))).toBe(8)
    expect(Math.abs(box.x + box.width - (entry.x + entry.width))).toBeLessThanOrEqual(1)
    expect(box.width).toBeGreaterThanOrEqual(340)
    expect(box.width).toBeLessThanOrEqual(380)
    expect(box.x).toBeGreaterThanOrEqual(0)
    expect(box.y).toBeGreaterThanOrEqual(0)
    expect(box.y + box.height).toBeLessThanOrEqual(vw[1])
    expect(await pop.evaluate((el) => el.scrollHeight - el.clientHeight), '默认窗口下浮层要在里面滚').toBeLessThanOrEqual(0)
    // 三行加起来很矮：入口下面两百像素左右就放得下
    expect(box.height).toBeLessThanOrEqual(190)

    // 长相和「遮盖选项」浮层一致：墨色细边、18px 内边距、白底
    const frame = await pop.evaluate((el) => {
      const cs = getComputedStyle(el)
      return `${cs.borderTopWidth} ${cs.borderTopStyle} ${cs.borderTopColor} / ${cs.paddingTop} ${cs.paddingLeft} / ${cs.backgroundColor}`
    })
    expect(frame).toBe('1px solid rgb(18, 18, 18) / 18px 18px / rgb(255, 255, 255)')
    await openTranscriptInfo(window)
    expect(
      await window.getByTestId('transcript-info').evaluate((el) => {
        const cs = getComputedStyle(el)
        return `${cs.borderTopWidth} ${cs.borderTopStyle} ${cs.borderTopColor} / ${cs.paddingTop} ${cs.paddingLeft} / ${cs.backgroundColor}`
      }),
    ).toBe(frame)
    await toggle(window).click()

    // 行与行之间 1px 细线，线下 12px；第一行上面没有线
    const rows = await options(window).evaluate((el) =>
      [...el.children].map((c) => {
        const cs = getComputedStyle(c)
        const line = cs.borderTopWidth === '0px' ? '' : `${cs.borderTopWidth} ${cs.borderTopStyle} ${cs.borderTopColor}`
        return `${line} / ${cs.paddingTop}`
      }),
    )
    expect(rows).toEqual([
      ' / 0px',
      '1px solid rgb(223, 223, 223) / 12px',
      '1px solid rgb(223, 223, 223) / 12px',
    ])

    // 每一行都是标签在左、控件在右（贴着内边距），竖直居中；开关 36×20，分段选择每项高 30
    const inner = (await options(window).boundingBox())!
    const right = Math.round(inner.x + inner.width - 19)
    const sw = (await window.getByTestId('opt-loop').boundingBox())!
    expect([Math.round(sw.width), Math.round(sw.height)]).toEqual([36, 20])
    for (const [text, control] of [
      ['单句循环', 'opt-loop'],
      ['每句播完停下', 'opt-pause'],
      ['速度', 'opt-rate'],
    ] as const) {
      const label = (await options(window).getByText(text, { exact: true }).boundingBox())!
      const c = (await window.getByTestId(control).boundingBox())!
      expect(label.x, `${text} 的标签不在左边`).toBeLessThan(c.x)
      expect(Math.round(label.x)).toBe(Math.round(inner.x + 19))
      expect(Math.abs(label.y + label.height / 2 - (c.y + c.height / 2)), `${text} 那一行没有竖直居中`).toBeLessThanOrEqual(2)
      expect(Math.round(c.x + c.width), `${text} 的控件没有贴着右边`).toBe(right)
    }
    const seg = (await window.getByTestId('opt-rate-1').boundingBox())!
    expect(Math.round(seg.height)).toBe(30)
  })

  test('点开关旁边的文字也能拨；拨了就落库', async ({ window, userDataDir }) => {
    await open(window)
    await openPlayOptions(window)

    await options(window).getByText('单句循环').click()
    await expect(window.getByTestId('opt-loop')).toHaveAttribute('aria-checked', 'true')
    // 方块真的滑到右边去了（有一小段过渡，等它到位）
    await expect
      .poll(() =>
        window.getByTestId('opt-loop').evaluate((el) =>
          Math.round(el.querySelector('.slide-switch-knob')!.getBoundingClientRect().right - el.getBoundingClientRect().right),
        ),
      )
      .toBe(-4)

    await options(window).getByText('每句播完停下').click()
    await expect(window.getByTestId('opt-pause')).toHaveAttribute('aria-checked', 'false')
    // 拨完浮层还开着：一次可以调好几项
    await expect(options(window)).toBeVisible()

    await expect.poll(() => saved(userDataDir)).toMatchObject({ loop: '1', pauseAtEnd: '0' })
  })
})

test.describe('打开和关闭', () => {
  test('点外面、按 Esc、再点一次入口都能关；关掉后焦点回到入口', { tag: '@smoke' }, async ({ window }) => {
    await open(window)
    const focused = () => window.evaluate(() => document.activeElement?.getAttribute('data-testid') ?? '')

    // 点外面（状态行的文字，不是按钮）
    await openPlayOptions(window)
    await window.getByTestId('opt-loop').click()
    await window.getByTestId('shadow-state').click()
    await expect(options(window)).toHaveCount(0)
    await expect(toggle(window)).toHaveAttribute('aria-expanded', 'false')
    await expect.poll(focused).toBe('play-options-toggle')

    // Esc（焦点先走进浮层里）
    await openPlayOptions(window)
    await window.getByTestId('opt-rate-1').click()
    await window.keyboard.press('Escape')
    await expect(options(window)).toHaveCount(0)
    expect(await focused()).toBe('play-options-toggle')

    // 再点一次入口
    await openPlayOptions(window)
    await toggle(window).click()
    await expect(options(window)).toHaveCount(0)
    await expect(toggle(window)).toHaveAttribute('aria-expanded', 'false')
    expect(await focused()).toBe('play-options-toggle')
  })

  test('点外面的按钮：浮层关掉，那个按钮照常响应（不是"第一下只关浮层"）', async ({ window }) => {
    await open(window)
    await playToEndOf(window, 0)
    await openPlayOptions(window)

    await window.getByTestId('shadow-repeat').click()
    await expect(options(window)).toHaveCount(0)
    await expect(playing(window)).toBeVisible()
    await expect(bar(window)).toHaveAttribute('data-index', '0')
    // 焦点归刚点的那个按钮，不被入口抢回去
    expect(await window.evaluate(() => document.activeElement?.getAttribute('data-testid'))).toBe('shadow-repeat')
  })

  test('Tab 在浮层里转得通，不会漏到后面的按钮上', async ({ window }) => {
    await open(window)
    await toggle(window).click()
    await expect(options(window)).toBeVisible()

    const focused = () => window.evaluate(() => document.activeElement?.getAttribute('data-testid') ?? '')
    const order: string[] = []
    for (let i = 0; i < 6; i += 1) {
      await window.keyboard.press('Tab')
      order.push(await focused())
    }
    expect(order).toEqual(['opt-loop', 'opt-pause', 'opt-rate-0.75', 'opt-rate-1', 'opt-rate-1.25', 'opt-loop'])
    await window.keyboard.press('Shift+Tab')
    expect(await focused()).toBe('opt-rate-1.25')

    // 用键盘走到开关上按 Space：拨的是开关，视频不动
    await window.keyboard.press('Tab')
    expect(await focused()).toBe('opt-loop')
    await window.keyboard.press('Space')
    await expect(window.getByTestId('opt-loop')).toHaveAttribute('aria-checked', 'true')
    await expect(playing(window)).toHaveCount(0)

    await window.keyboard.press('Escape')
    await expect(options(window)).toHaveCount(0)
    expect(await focused()).toBe('play-options-toggle')
  })

  /**
   * 浮层开着时跟读的快捷键照常（和「遮盖选项」浮层同一个做法）：
   * 鼠标点过浮层里的东西，焦点只是留在那儿，Space 要的还是「继续」。
   */
  test('浮层开着、鼠标点过里面的开关之后按 Space：仍是「继续」，开关不被再拨一次', async ({ window }) => {
    await open(window)
    await playToEndOf(window, 0)
    await openPlayOptions(window)
    await window.getByTestId('opt-loop').click()
    await window.getByTestId('opt-loop').click()
    await expect(window.getByTestId('opt-loop')).toHaveAttribute('aria-checked', 'false')

    await window.keyboard.press('Space')
    await expect(bar(window)).toHaveAttribute('data-index', '1')
    await expect(playing(window)).toBeVisible()
    await expect(window.getByTestId('opt-loop')).toHaveAttribute('aria-checked', 'false')
  })

  test('和「遮盖选项」同一时间只开一个', async ({ window }) => {
    await open(window)

    await openPlayOptions(window)
    await window.getByTestId('mask-options').click()
    await expect(window.getByTestId('transcript-info')).toBeVisible()
    await expect(options(window)).toHaveCount(0)
    await expect(toggle(window)).toHaveAttribute('aria-expanded', 'false')

    await toggle(window).click()
    await expect(options(window)).toBeVisible()
    await expect(window.getByTestId('transcript-info')).toHaveCount(0)
    await expect(window.getByTestId('mask-options')).toHaveAttribute('aria-expanded', 'false')
  })

  test('查词卡片和浮层同时开着：一下 Esc 只关浮层，再一下才关卡片', async ({ window }) => {
    await open(window)
    await clickWord(window, 'graduated')
    await expect(window.getByTestId('lookup-card')).toBeVisible()
    // 用键盘打开：鼠标点入口就是点在卡片外面，卡片会先关
    await pressByKeyboard(window, 'play-options-toggle')
    await expect(options(window)).toBeVisible()
    await expect(window.getByTestId('lookup-card')).toBeVisible()

    await window.keyboard.press('Escape')
    await expect(options(window)).toHaveCount(0)
    await expect(window.getByTestId('lookup-card')).toBeVisible()

    await window.keyboard.press('Escape')
    await expect(window.getByTestId('lookup-card')).toHaveCount(0)
  })

  test('点视频时收起；加载新视频时也收起', async ({ window }) => {
    await open(window)

    // 还没开始播：视频上盖着封面，点它（收起浮层，同时开始播）
    await openPlayOptions(window)
    await window.getByTestId('play-cover').click()
    await expect(options(window)).toHaveCount(0)

    // 播起来之后封面不在了，点到的是视频画面本身
    await expect(window.getByTestId('play-cover')).toHaveCount(0)
    await openPlayOptions(window)
    await window.getByTestId('fake-player-frame').click()
    await expect(options(window)).toHaveCount(0)

    await openPlayOptions(window)
    await window.getByTestId('change-video').click()
    await open(window)
    await expect(toggle(window)).toBeVisible()
    await expect(options(window)).toHaveCount(0)
    await expect(toggle(window)).toHaveAttribute('aria-expanded', 'false')
  })
})

/**
 * 浮层开着时点视频：浮层收起，**之后快捷键照常能用**。
 *
 * 出过的毛病：浮层关掉时把焦点还给入口按钮，可这时键盘焦点已经在视频的 iframe 里了——
 * 外层的 activeElement 变成了按钮，播放页认不出"焦点在 iframe 里"，就不再把它要回来，
 * 之后按什么都没反应，直到用鼠标点一下页面。两个浮层用的是同一套，都要验。
 */
test.describe('浮层开着时点视频', () => {
  /** 键盘焦点还在不在视频的 iframe 里（外层的 activeElement 说了不算，要问 iframe 自己） */
  const frameHasFocus = (w: Page) =>
    w
      .getByTestId('fake-player-frame')
      .evaluate((el) => (el as HTMLIFrameElement).contentDocument?.hasFocus() ?? false)

  for (const [name, entry, popover] of [
    ['播放选项', 'play-options-toggle', 'play-options'],
    ['遮盖选项', 'mask-options', 'transcript-info'],
  ] as const) {
    test(`「${name}」开着时点视频：浮层收起，焦点要得回来，Space 和 ↓ 照常`, async ({ window }) => {
      await open(window)
      await playToEndOf(window, 1)

      await window.getByTestId(entry).click()
      await expect(window.getByTestId(popover)).toBeVisible()
      await window.getByTestId('fake-player-frame').click()
      await expect(window.getByTestId(popover)).toHaveCount(0)

      // 焦点回到了外层页面：不在 iframe 里，外层的 activeElement 也不是那个 iframe
      await expect.poll(() => frameHasFocus(window), { message: '键盘焦点一直留在视频的 iframe 里' }).toBe(false)
      await expect.poll(() => window.evaluate(() => document.activeElement?.tagName)).not.toBe('IFRAME')

      // ↓ 重播这一句：还是第 2 句，在播
      await window.keyboard.press('ArrowDown')
      await expect(bar(window)).toHaveAttribute('data-index', '1')
      await expect(bar(window)).toHaveAttribute('data-paused', 'false')

      // 播回句末停下，Space 去下一句
      await playToEndOf(window, 1)
      await window.keyboard.press('Space')
      await expect(bar(window)).toHaveAttribute('data-index', '2')
      await expect(playing(window)).toBeVisible()
    })
  }
})

test.describe('窗口大小', () => {
  const resize = async (app: ElectronApplication, w: Page, width: number, height: number) => {
    await app.evaluate(({ BrowserWindow }, [cw, ch]) => {
      BrowserWindow.getAllWindows()[0].setSize(cw, ch)
    }, [width, height])
    await expect.poll(() => w.evaluate(() => globalThis.innerWidth)).toBe(width)
  }

  /** 浮层的位置和尺寸，连同它有没有把左栏或整页撑出滚动条 */
  const measure = (w: Page) =>
    options(w).evaluate((el) => {
      const r = el.getBoundingClientRect()
      const t = document.querySelector('[data-testid="play-options-toggle"]')!.getBoundingClientRect()
      const main = document.querySelector('[data-testid="play-main"]') as HTMLElement
      const m = main.getBoundingClientRect()
      return {
        left: r.left,
        right: r.right,
        top: r.top,
        bottom: r.bottom,
        entryTop: t.top,
        entryBottom: t.bottom,
        mainBottom: m.bottom,
        vw: innerWidth,
        vh: innerHeight,
        scrolls: el.scrollHeight > el.clientHeight,
        mainOverflow: main.scrollHeight - main.clientHeight,
        docOverflow: document.documentElement.scrollHeight - document.documentElement.clientHeight,
      }
    })

  /** 窗口的最小尺寸，从应用自己问（见 electron/main/index.ts） */
  const minimum = (app: ElectronApplication) =>
    app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getMinimumSize() as [number, number])

  /**
   * 照设计稿从入口下方弹出，不朝上翻去盖视频。三行很矮：
   * 默认窗口和最小窗口下都整块露出来，不用滚，也不撑出左栏和整页的滚动条。
   */
  for (const size of ['默认', '最小'] as const) {
    test(`${size}窗口：朝下开，整块露出来、不用滚，不撑出滚动条`, async ({ window, app }) => {
      const [width, height] = size === '默认' ? [1440, 880] : await minimum(app)
      await resize(app, window, width, height)
      await open(window)
      await openPlayOptions(window)

      const m = await measure(window)
      expect(Math.round(m.top - m.entryBottom)).toBe(8)
      expect(m.left).toBeGreaterThanOrEqual(0)
      expect(m.right).toBeLessThanOrEqual(m.vw)
      expect(m.bottom).toBeLessThanOrEqual(m.vh)
      expect(m.bottom).toBeLessThanOrEqual(m.mainBottom)
      expect(m.scrolls, `${width}×${height} 下浮层要在里面滚`).toBe(false)
      expect(m.mainOverflow, '浮层把左栏撑出了滚动条').toBeLessThanOrEqual(0)
      expect(m.docOverflow).toBeLessThanOrEqual(0)
      for (const id of ['opt-loop', 'opt-pause', 'opt-rate-0.75', 'opt-rate-1.25']) {
        await expect(window.getByTestId(id)).toBeInViewport({ ratio: 1 })
      }
      await window.getByTestId('opt-rate-1.25').click()
      await expect(player(window)).toHaveAttribute('data-rate', '1.25')
      await expect(options(window)).toBeVisible()
      await shoot(window, `play-options-${width}x${height}`)
    })
  }

  /**
   * 兜底：入口下面真装不下时（这里把左栏的下边距拿掉，入口离窗口底边更近），
   * 浮层不伸出左栏和窗口，装不下的在它自己里面滚得到。
   */
  test('入口下面装不下时：不伸出窗口，在浮层里滚得到', async ({ window, app }) => {
    await resize(app, window, 1440, 880)
    await open(window)
    await window.getByTestId('play-main').evaluate((el) => {
      ;(el as HTMLElement).style.paddingBottom = '0px'
    })
    await openPlayOptions(window)

    const m = await measure(window)
    expect(Math.round(m.top - m.entryBottom)).toBe(8)
    expect(m.bottom).toBeLessThanOrEqual(m.vh)
    expect(m.bottom).toBeLessThanOrEqual(m.mainBottom)
    expect(m.scrolls, '这个布局下浮层本来就装得下，用例没验到滚动').toBe(true)
    expect(m.mainOverflow, '浮层把左栏撑出了滚动条').toBeLessThanOrEqual(0)
    expect(m.docOverflow).toBeLessThanOrEqual(0)

    // 第一行一打开就看得到；最下面那一行（速度）滚得到、点得动，点完浮层还开着
    await expect(window.getByTestId('opt-loop')).toBeInViewport({ ratio: 1 })
    await options(window).evaluate((el) => el.scrollTo(0, el.scrollHeight))
    await expect(window.getByTestId('opt-rate-1.25')).toBeInViewport({ ratio: 1 })
    await window.getByTestId('opt-rate-1.25').click()
    await expect(player(window)).toHaveAttribute('data-rate', '1.25')
    await expect(options(window)).toBeVisible()
  })

  /**
   * 状态行装不下时会换行。进度和入口是一组，换下去也是整组靠右——
   * 不能变成"入口单独掉到下一行的最左"。
   */
  test('状态行换行时：进度和入口仍然并排，贴着右缘', async ({ window, app }) => {
    const [minW, minH] = await minimum(app)
    await resize(app, window, minW, minH)
    await open(window)
    // 把状态行压窄到一定换行（真实窗口的最小宽度到不了这么窄，这里直接压容器）
    await window.locator('.ep-shadow-status').evaluate((el) => {
      ;(el as HTMLElement).style.width = '300px'
    })

    const state = (await window.getByTestId('shadow-state').boundingBox())!
    const progress = (await window.getByTestId('shadow-progress').boundingBox())!
    const entry = (await toggle(window).boundingBox())!
    const row = (await window.locator('.ep-shadow-status').boundingBox())!
    expect(entry.y, '这个宽度下状态行没有换行，用例没验到东西').toBeGreaterThan(state.y + state.height - 1)
    expect(Math.abs(entry.y + entry.height / 2 - (progress.y + progress.height / 2))).toBeLessThanOrEqual(2)
    expect(progress.x + progress.width).toBeLessThanOrEqual(entry.x)
    expect(Math.round(entry.x + entry.width)).toBe(Math.round(row.x + row.width))
  })
})

test.describe('单句循环 + 每句播完停下', () => {
  test('句末照常停下；Space 把这一句再播一遍，→ 才去下一句', { tag: '@smoke' }, async ({ window }) => {
    await open(window)
    await setPlayOption(window, 'opt-loop')

    const first = await playToEndOf(window, 0)
    await expect(bar(window)).toHaveAttribute('data-phase', 'turn')
    await expect(window.getByTestId('shadow-hint')).toHaveText(
      '想录下来和原声对比，按 ↩ 开始录音。不录也可以，读完按 Space 再听一遍，按 → 去下一句。',
    )
    // 停在句末、轮到用户：「继续」仍然是该按的键
    await expect(window.getByTestId('shadow-continue')).toHaveAttribute('data-primary', 'true')

    // Space：还是第 1 句，从句首播
    await window.keyboard.press('Space')
    await expect(bar(window)).toHaveAttribute('data-paused', 'false')
    await expect(bar(window)).toHaveAttribute('data-index', '0')
    await expect(playing(window)).toBeVisible()
    expect(await positionMs(window)).toBeLessThan(first.end - 600)
    await expect(window.getByTestId('shadow-sub')).toHaveText('播完会停下等你')

    // 播完又停在第 1 句
    await seekTo(window, first.end - 500)
    await expect(bar(window)).toHaveAttribute('data-paused', 'true', { timeout: 8000 })
    await expect(bar(window)).toHaveAttribute('data-index', '0')

    // →：去第 2 句，到了那边循环的是第 2 句
    await window.keyboard.press('ArrowRight')
    await expect(bar(window)).toHaveAttribute('data-index', '1')
    const second = await bounds(window, 1)
    await seekTo(window, second.end - 500)
    await expect(bar(window)).toHaveAttribute('data-paused', 'true', { timeout: 8000 })
    await expect(bar(window)).toHaveAttribute('data-index', '1')

    await window.getByTestId('shadow-continue').click()
    await expect(bar(window)).toHaveAttribute('data-paused', 'false')
    await expect(bar(window)).toHaveAttribute('data-index', '1')
    await expect.poll(() => positionMs(window)).toBeLessThan(second.end - 600)
    expect(await positionMs(window)).toBeGreaterThanOrEqual(second.start)
  })
})

test.describe('每句播完停下关着：连续播放', () => {
  test('句末不停，句子一句一句往下走，「继续」不是主要按钮', async ({ window }) => {
    await open(window)
    await setPlayOption(window, 'opt-pause')

    // 还没开始：提示不再说"播完会自动停下"
    await expect(window.getByTestId('shadow-hint')).toHaveText('按 Space 开始。会连续播下去，不会停。')

    await window.keyboard.press('Space')
    await expect(playing(window)).toBeVisible()
    await expect(window.getByTestId('shadow-sub')).toHaveText('连续播放中')
    await expect(window.getByTestId('shadow-hint')).toHaveText(
      '连续播放，不会停。想跟读，打开「播放选项」里的「每句播完停下」。',
    )
    await expect(window.getByTestId('shadow-continue')).toHaveAttribute('data-primary', 'false')

    const first = await bounds(window, 0)
    await seekTo(window, first.end - 400)
    await expect(bar(window)).toHaveAttribute('data-index', '1', { timeout: 8000 })
    await expect(bar(window)).toHaveAttribute('data-paused', 'false')
    await expect(playing(window)).toBeVisible()
    // 字幕的高亮跟着走
    await expect(window.getByTestId('transcript')).toHaveAttribute('data-active-index', '1')

    const second = await bounds(window, 1)
    await seekTo(window, second.end - 400)
    await expect(bar(window)).toHaveAttribute('data-index', '2', { timeout: 8000 })
    await expect(bar(window)).toHaveAttribute('data-paused', 'false')
    await expect(playing(window)).toBeVisible()
  })

  test('用户自己点了视频上的暂停，「继续」接着播，不跳句', async ({ window }) => {
    await open(window)
    await setPlayOption(window, 'opt-pause')
    await window.keyboard.press('Space')
    await expect(playing(window)).toBeVisible()

    await player(window).evaluate((el) => el.dispatchEvent(new CustomEvent('fake-pause')))
    await expect(bar(window)).toHaveAttribute('data-phase', 'waiting')
    const at = await positionMs(window)

    await window.keyboard.press('Space')
    await expect(playing(window)).toBeVisible()
    await expect(bar(window)).toHaveAttribute('data-index', '0')
    expect(await positionMs(window)).toBeGreaterThanOrEqual(at)
  })

  test('最后一句播过去就是"已读到末尾"', async ({ window }) => {
    await open(window)
    await setPlayOption(window, 'opt-pause')

    const count = await window.getByTestId('sentence').count()
    const last = await bounds(window, count - 1)
    await replaySentence(window, count - 1)
    await seekTo(window, last.end - 400)

    await expect(bar(window)).toHaveAttribute('data-phase', 'ended', { timeout: 8000 })
    await expect(window.getByTestId('shadow-state')).toHaveText('已读到末尾')
  })
})

test.describe('单句循环开、每句播完停下关', () => {
  test('这一句播完立刻从句首重播，一圈接一圈；→ 去下一句，关掉循环就往下走', async ({ window }) => {
    await open(window)
    await setPlayOption(window, 'opt-loop')
    await setPlayOption(window, 'opt-pause')

    await window.keyboard.press('Space')
    await expect(playing(window)).toBeVisible()
    await expect(window.getByTestId('shadow-sub')).toHaveText('单句循环中')
    await expect(window.getByTestId('shadow-hint')).toHaveText('这一句会一直重复。按 → 去下一句。')
    await expect(window.getByTestId('shadow-continue')).toHaveAttribute('data-primary', 'false')

    const first = await bounds(window, 0)
    // 连着两圈：快进到句尾，位置自己回到句首附近，句子编号不变，一直没停
    for (let lap = 0; lap < 2; lap += 1) {
      await seekTo(window, first.end - 400)
      await expect.poll(() => positionMs(window)).toBeGreaterThanOrEqual(first.end - 400)
      await expect
        .poll(() => positionMs(window), { timeout: 8000, intervals: [100] })
        .toBeLessThan(first.start + 1500)
      await expect(bar(window)).toHaveAttribute('data-index', '0')
      await expect(bar(window)).toHaveAttribute('data-paused', 'false')
      await expect(playing(window)).toBeVisible()
    }

    // →：换到第 2 句，循环的是第 2 句
    await window.keyboard.press('ArrowRight')
    await expect(bar(window)).toHaveAttribute('data-index', '1')
    const second = await bounds(window, 1)
    await seekTo(window, second.end - 400)
    await expect.poll(() => positionMs(window)).toBeGreaterThanOrEqual(second.end - 400)
    await expect
      .poll(() => positionMs(window), { timeout: 8000, intervals: [100] })
      .toBeLessThan(second.start + 1500)
    await expect(bar(window)).toHaveAttribute('data-index', '1')

    // 关掉循环：这一句播完就去第 3 句
    await setPlayOption(window, 'opt-loop')
    await expect(window.getByTestId('shadow-sub')).toHaveText('连续播放中')
    await seekTo(window, second.end - 400)
    await expect(bar(window)).toHaveAttribute('data-index', '2', { timeout: 8000 })
    await expect(playing(window)).toBeVisible()
  })

  test('最后一句也一样循环，不会掉进"已读到末尾"', async ({ window }) => {
    await open(window)
    await setPlayOption(window, 'opt-loop')
    await setPlayOption(window, 'opt-pause')

    const count = await window.getByTestId('sentence').count()
    const last = await bounds(window, count - 1)
    await replaySentence(window, count - 1)
    await expect(bar(window)).toHaveAttribute('data-index', String(count - 1))
    // 最后一句没有下一句，提示里不提 →
    await expect(window.getByTestId('shadow-hint')).toHaveText('这一句会一直重复。')

    await seekTo(window, last.end - 400)
    await expect.poll(() => positionMs(window)).toBeGreaterThanOrEqual(last.end - 400)
    await expect
      .poll(() => positionMs(window), { timeout: 8000, intervals: [100] })
      // 阈值要**严格在快进落点之前**：最后一句不到两秒，用 start + 1500 的话
      // 快进落点本身就满足，循环坏了这条也过
      .toBeLessThan(last.end - 600)
    await expect(bar(window)).toHaveAttribute('data-index', String(count - 1))
    await expect(bar(window)).toHaveAttribute('data-phase', 'playing')
  })
})

test.describe('很短的一句也循环得住', () => {
  test.use({ fixtureCaptions: SPEAKER_CHANGE_FIXTURE, fixtureSource: 'auto' })

  /**
   * 第 3 句 "Okay." 只有 400ms。原生齿轮选 2× 时，跳回句首后的下一跳轮询（200ms）
   * 读到的位置正好已经过了句末。只认"看到位置回到句内"才放开句末判断的话，
   * 这一圈的句末就被漏掉：视频带着同一个编号一路播过后面几句，三秒后才被拉回来。
   */
  test('2× 下 400ms 的一句：一直在这一句附近打转，不会播到后面几句去', async ({ window }) => {
    await open(window)
    await setPlayOption(window, 'opt-loop')
    await setPlayOption(window, 'opt-pause')
    await nativeRate(window, 2)
    await expect(player(window)).toHaveAttribute('data-rate', '2')

    const short = await bounds(window, 2)
    expect(short.end - short.start).toBeLessThanOrEqual(400)
    await replaySentence(window, 2)
    await expect(bar(window)).toHaveAttribute('data-index', '2')

    // 盯四秒（比三秒的兜底长）：在页面里记下每次位置变化，取最远的一次
    const seen = await bar(window).evaluate(
      (el) =>
        new Promise<{ max: number; indexes: string[] }>((done) => {
          let max = 0
          const indexes = new Set<string>()
          const watch = new MutationObserver(() => {
            max = Math.max(max, Number(el.getAttribute('data-current-ms')))
            indexes.add(el.getAttribute('data-index') ?? '')
          })
          watch.observe(el, { attributes: true, attributeFilter: ['data-current-ms', 'data-index'] })
          setTimeout(() => {
            watch.disconnect()
            done({ max, indexes: [...indexes] })
          }, 4000)
        }),
    )
    expect(seen.indexes).toEqual(['2'])
    // 一跳轮询在 2× 下走 400ms，越过句末这么多是正常的；机器忙时轮询会晚，再放宽到一秒半。
    // 坏掉时会一路播到句末之后五秒多
    expect(seen.max).toBeLessThan(short.end + 1500)
    await expect(bar(window)).toHaveAttribute('data-phase', 'playing')
  })
})

test.describe('「原声接我的」不受循环影响', () => {
  test('循环开着回听：原声播到句末接上录音，不重播、不换句', async ({ window }) => {
    await open(window)
    await installFakeMic(window)
    await setPlayOption(window, 'opt-loop')

    await playToEndOf(window, 0)
    // 录一句（假麦克风：一段合成的音），这样才有东西可回听
    await window.keyboard.press('Enter')
    await expect(bar(window)).toHaveAttribute('data-rec', 'recording')
    await window.waitForTimeout(600)
    await window.keyboard.press('Enter')
    await expect(bar(window)).toHaveAttribute('data-phase', 'done')
    await expect(window.getByTestId('shadow-hint')).toHaveText(
      '按 Space 再听一遍，按 → 去下一句。不满意按 ↩ 重录。',
    )

    await window.getByTestId('record-compare').click()
    await expect(bar(window)).toHaveAttribute('data-review', 'compare:original')
    // 这里不能快进：挪位置等于用户拖了进度，回听会跟着结束。老老实实等原声播完这一句
    await expect(bar(window)).toHaveAttribute('data-review', 'compare:mine', { timeout: 25_000 })
    await expect(bar(window)).toHaveAttribute('data-index', '0')
    await expect(bar(window)).toHaveAttribute('data-paused', 'true')
  })
})

test.describe('速度', () => {
  test('切到 1.25× / 0.75×：播放器的倍速跟着变，时间真的走得快 / 慢', async ({ window }) => {
    await open(window)
    await setPlayOption(window, 'opt-pause')
    await window.keyboard.press('Space')
    await expect(playing(window)).toBeVisible()

    await openPlayOptions(window)
    await window.getByTestId('opt-rate-1.25').click()
    await expect(window.getByTestId('opt-rate-1.25')).toHaveAttribute('aria-pressed', 'true')
    await expect(window.getByTestId('opt-rate-1')).toHaveAttribute('aria-pressed', 'false')
    await expect(player(window)).toHaveAttribute('data-rate', '1.25')
    const fast = await measuredSpeed(window)
    expect(fast).toBeGreaterThan(1.13)
    expect(fast).toBeLessThan(1.37)

    await window.getByTestId('opt-rate-0.75').click()
    await expect(player(window)).toHaveAttribute('data-rate', '0.75')
    const slow = await measuredSpeed(window)
    expect(slow).toBeGreaterThan(0.65)
    expect(slow).toBeLessThan(0.85)
  })

  test('原生齿轮里改速度，这里跟着变；选了三档之外的值时一项都不选中', async ({ window, userDataDir }) => {
    await open(window)
    await openPlayOptions(window)
    await window.getByTestId('opt-rate-1.25').click()
    await expect.poll(() => saved(userDataDir).rate).toBe('1.25')

    await nativeRate(window, 1.5)
    await expect(player(window)).toHaveAttribute('data-rate', '1.5')
    await expect(window.getByTestId('opt-rate').locator('[aria-pressed="true"]')).toHaveCount(0)
    // 三档之外的不记：下次打开还是 1.25×
    expect(saved(userDataDir).rate).toBe('1.25')

    await nativeRate(window, 0.75)
    await expect(window.getByTestId('opt-rate-0.75')).toHaveAttribute('aria-pressed', 'true')
    await expect.poll(() => saved(userDataDir).rate).toBe('0.75')
  })

  test('三项都记得住：关掉再打开，开关和速度还在，速度已经设到新的播放器上', async ({
    window,
    userDataDir,
  }) => {
    await open(window)
    await setPlayOption(window, 'opt-loop')
    await setPlayOption(window, 'opt-pause')
    await setPlayOption(window, 'opt-rate-1.25')
    await expect
      .poll(() => saved(userDataDir))
      .toEqual({ loop: '1', pauseAtEnd: '0', rate: '1.25' })

    const again = await relaunch(userDataDir)
    try {
      const w = await again.firstWindow()
      await w.waitForLoadState('domcontentloaded')
      await open(w)

      await openPlayOptions(w)
      await expect(w.getByTestId('opt-loop')).toHaveAttribute('aria-checked', 'true')
      await expect(w.getByTestId('opt-pause')).toHaveAttribute('aria-checked', 'false')
      await expect(w.getByTestId('opt-rate-1.25')).toHaveAttribute('aria-pressed', 'true')
      await expect(player(w)).toHaveAttribute('data-rate', '1.25')
      await closePlayOptions(w)

      // 不只是界面记得：真的按存下来的玩法在播（循环、不停）
      await w.keyboard.press('Space')
      await expect(w.getByTestId('shadow-sub')).toHaveText('单句循环中')
      const first = await bounds(w, 0)
      await seekTo(w, first.end - 400)
      await expect.poll(() => positionMs(w)).toBeGreaterThanOrEqual(first.end - 400)
      await expect
        .poll(() => positionMs(w), { timeout: 8000, intervals: [100] })
        .toBeLessThan(first.start + 1500)
      await expect(bar(w)).toHaveAttribute('data-index', '0')
    } finally {
      await again.close()
    }
  })
})

test.describe('首次上手引导期间', () => {
  test.use({ onboarded: false })

  test('入口不显示；跳过引导之后出现', async ({ window }) => {
    await window.getByTestId('onboarding-next').click()
    await window.getByTestId('onboarding-mic-later').click()
    await expect(window.getByTestId('guide-banner')).toHaveAttribute('data-step', 'listen')
    await expect(bar(window)).toBeVisible()

    await expect(toggle(window)).toHaveCount(0)
    await expect(options(window)).toHaveCount(0)
    // 进度还在，仍然贴着右缘
    await expect(window.getByTestId('shadow-progress')).toBeVisible()

    await window.getByTestId('guide-skip').click()
    await expect(window.getByTestId('guide-banner')).toHaveCount(0)
    await expect(toggle(window)).toBeVisible()
  })
})
