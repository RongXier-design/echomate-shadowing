import type { Locator, Page } from '@playwright/test'
import {
  clickWord,
  expect,
  installFakeMic,
  loadVideo,
  openPlayOptions,
  playToEndOf,
  test,
} from './fixtures'

/**
 * 微互动规范（motion-spec）。动效本身肉眼看，这里验的是它们**不会坏事**的那几条：
 *
 *   · 一套变量：三个时长、两条缓动；「减少动态效果」下时长全部归零；
 *   · 用户亲手点出来的结果没有过渡（查词卡片、录音红色、「继续」翻黑、新的当前句）；
 *   · 进场有动画名，关闭后立刻不在 DOM（不做退场）；
 *   · 一次性属性（按键回声、刚存上）出现之后会自己摘掉，不残留成常驻样式；
 *   · 回听按钮、今日目标、读屏播报这几个新状态真的挂上了。
 *
 * 一次性属性只挂 120～300ms，Playwright 的轮询可能正好错过。所以在页面里挂一个
 * MutationObserver 把属性的增删记下来，再看记录。
 */

const URL = 'https://www.youtube.com/watch?v=UF8uR6Z6KLc'

async function open(window: Page) {
  await loadVideo(window, URL)
  await window.locator('[data-testid="transcript"][data-status="ready"]').waitFor()
}

const bar = (window: Page) => window.getByTestId('shadow-bar')

/** 某个元素此刻的计算样式里的几项 */
const motionOf = (el: Locator) =>
  el.evaluate((node) => {
    const cs = getComputedStyle(node)
    return {
      transitionDuration: cs.transitionDuration,
      animationName: cs.animationName,
      animationDuration: cs.animationDuration,
      color: cs.color,
    }
  })

/**
 * 开始记录：带 testId 的元素上 `attr` 这个属性的出现和消失（按先后），以及播报区写进的字。
 * 记录挂在 `window.__motionLog` 上，用 `motionLog()` 取。
 */
async function watchAttr(window: Page, attr: string) {
  await window.evaluate((name) => {
    const w = globalThis as unknown as { __motionLog: string[]; __motionObs?: MutationObserver }
    w.__motionObs?.disconnect()
    w.__motionLog = []
    const obs = new MutationObserver((records) => {
      for (const r of records) {
        if (r.type !== 'attributes' || r.attributeName !== name) continue
        const el = r.target as HTMLElement
        w.__motionLog.push(`${el.hasAttribute(name) ? '+' : '-'}${el.dataset.testid ?? el.className}`)
      }
    })
    obs.observe(document.body, { attributes: true, attributeFilter: [name], subtree: true })
    w.__motionObs = obs
  }, attr)
}

const motionLog = (window: Page) =>
  window.evaluate(() => (globalThis as unknown as { __motionLog: string[] }).__motionLog)

test.describe('动效变量', () => {
  test('三个时长、两条缓动都在 :root 上；「减少动态效果」下三个时长都是 0ms', async ({ window }) => {
    const tokens = () =>
      window.evaluate(() => {
        const cs = getComputedStyle(document.documentElement)
        const v = (n: string) => cs.getPropertyValue(n).trim()
        return {
          meter: v('--mo-meter'),
          fast: v('--mo-fast'),
          slow: v('--mo-slow'),
          out: v('--mo-out'),
          inout: v('--mo-inout'),
        }
      })

    expect(await tokens()).toEqual({
      meter: '80ms',
      fast: '120ms',
      slow: '200ms',
      out: 'cubic-bezier(0.2, 0, 0, 1)',
      inout: 'cubic-bezier(0.4, 0, 0.2, 1)',
    })

    await window.emulateMedia({ reducedMotion: 'reduce' })
    const reduced = await tokens()
    expect([reduced.meter, reduced.fast, reduced.slow]).toEqual(['0ms', '0ms', '0ms'])

    // 用到变量的地方真的跟着归零：开关的过渡、浮层的淡入
    await open(window)
    await openPlayOptions(window)
    const pop = window.locator('.ep-options.ep-popt')
    expect((await motionOf(pop)).animationDuration).toBe('0s')
    const sw = window.getByTestId('opt-pause')
    expect(await sw.evaluate((el) => getComputedStyle(el.querySelector('.slide-switch-knob')!).transitionDuration)).toBe(
      '0s, 0s',
    )
  })
})

test.describe('亲手点出来的结果没有过渡', () => {
  test('查词：蓝色的词和卡片都是 0ms，关掉后立刻不在', async ({ window }) => {
    await open(window)
    await clickWord(window, 'graduated')

    const card = window.locator('.ep-lookup').first()
    const m = await motionOf(card)
    expect(m.transitionDuration).toBe('0s')
    expect(m.animationName).toBe('none')
    expect((await motionOf(window.locator('.ep-hit').first())).transitionDuration).toBe('0s')

    await window.getByTestId('lookup-close').first().click()
    expect(await window.locator('.ep-hit').count()).toBe(0)
  })

  test('「继续」翻成墨色实底、录音的红色都是 0ms', async ({ window }) => {
    await open(window)
    await installFakeMic(window)
    await playToEndOf(window, 1)
    await expect(bar(window)).toHaveAttribute('data-phase', 'turn')

    const cont = window.getByTestId('shadow-continue')
    await expect(cont).toHaveAttribute('data-primary', 'true')
    expect((await motionOf(cont)).transitionDuration).toBe('0s')

    await window.keyboard.press('Enter')
    await expect(bar(window)).toHaveAttribute('data-rec', 'recording')
    const stop = window.getByTestId('record-toggle')
    const s = await motionOf(stop)
    expect(s.transitionDuration).toBe('0s')
    expect(s.color).toBe('rgb(179, 38, 30)')
    expect((await motionOf(window.getByTestId('record-live'))).transitionDuration).toBe('0s')
  })

  test('换句：新的当前句立刻是墨色，刚离开的那一句才慢半拍褪色', async ({ window }) => {
    await open(window)
    await window.keyboard.press('ArrowRight')
    await expect(bar(window)).toHaveAttribute('data-index', '1')

    const now = window.locator('[data-testid="sentence"][data-index="1"]')
    // 不等任何东西：按完键读的第一次就是终态
    const m = await motionOf(now)
    expect(m.color).toBe('rgb(18, 18, 18)')
    // 当前句那条规则把时长整个改成 0ms（两项过渡都跟着是 0）
    expect(m.transitionDuration).toBe('0s')
    const left = window.locator('[data-testid="sentence"][data-index="0"]')
    expect((await motionOf(left)).transitionDuration).toBe('0.12s, 0.12s')
    await expect.poll(async () => (await motionOf(left)).color).toBe('rgb(102, 102, 102)')
  })
})

test.describe('开关', () => {
  /**
   * 悬停进出都是硬切。底色和边框的补间只在拨动的那一下（data-sliding）：
   * 写在开关本身上的话，鼠标一移开底色会从悬停的灰褪 120ms 才回到白。
   */
  test('鼠标移开时底色立刻回去；鼠标不在上面时拨它，底色和方块一起走', async ({ window }) => {
    await open(window)
    await openPlayOptions(window)
    const sw = window.getByTestId('opt-loop')
    const bg = () => sw.evaluate((el) => getComputedStyle(el).backgroundColor)

    await sw.hover()
    expect(await bg()).toBe('rgb(244, 244, 244)')
    await window.mouse.move(5, 5)
    // 移开之后读的第一次就是白底，而且没有任何正在走的过渡
    const after = await sw.evaluate((el) => ({ bg: getComputedStyle(el).backgroundColor, t: getComputedStyle(el).transitionDuration }))
    expect(after).toEqual({ bg: 'rgb(255, 255, 255)', t: '0s' })

    await watchAttr(window, 'data-sliding')
    await window.locator('label[for="opt-loop"]').click()
    await expect(sw).toHaveAttribute('data-on', 'true')
    await expect.poll(() => motionLog(window)).toEqual(['+opt-loop', '-opt-loop'])
    // 摘掉之后又是没有过渡的
    expect((await motionOf(sw)).transitionDuration).toBe('0s')

    /*
      鼠标不在开关上时拨它（键盘的空格就是这样，这里直接调 click 代替）：拨动的同一帧里
      底色和边框带着补间，方块滑过去的同时换色。点标签不算——悬停在标签上时开关自己也算悬停，照样硬切
    */
    await window.mouse.move(5, 5)
    const during = await window.evaluate(() => {
      const el = document.querySelector('[data-testid="opt-loop"]') as HTMLElement
      el.click()
      return getComputedStyle(el).transitionDuration
    })
    expect(during).toBe('0.12s, 0.12s')
    await expect(sw).toHaveAttribute('data-on', 'false')
  })
})

test.describe('只做进场：有动画名，关掉立刻不在', () => {
  test('播放选项浮层', async ({ window }) => {
    await open(window)
    await openPlayOptions(window)
    expect((await motionOf(window.locator('.ep-options.ep-popt'))).animationName).toBe('mo-appear')
    await window.keyboard.press('Escape')
    expect(await window.getByTestId('play-options').count()).toBe(0)
  })

  test('「今日已练」浮层', async ({ window }) => {
    await window.getByTestId('today-open').click()
    expect((await motionOf(window.getByTestId('today-panel'))).animationName).toBe('mo-appear')
    await window.getByTestId('today-open').click()
    expect(await window.getByTestId('today-panel').count()).toBe(0)
  })

  test('设置的遮罩连同面板一起淡入，面板自己不动', async ({ window }) => {
    await window.getByTestId('settings-open').click()
    expect((await motionOf(window.getByTestId('settings-backdrop'))).animationName).toBe('mo-appear')
    expect((await motionOf(window.getByTestId('settings-panel'))).animationName).toBe('none')
    await window.keyboard.press('Escape')
    expect(await window.getByTestId('settings-backdrop').count()).toBe(0)
  })

  // 菜单栏「设置…」（⌘,）走的是另一条路（主进程推命令），打开的是同一个遮罩，也要淡入
  test('从菜单打开的设置同样淡入', async ({ app, window }) => {
    await expect(window.getByTestId('topbar')).toBeVisible()
    await app.evaluate(({ Menu }) => Menu.getApplicationMenu()?.getMenuItemById('settings')?.click())
    await expect(window.getByTestId('settings-backdrop')).toBeVisible()
    expect((await motionOf(window.getByTestId('settings-backdrop'))).animationName).toBe('mo-appear')
  })

  test('说明条（麦克风没拿到）淡入一次', async ({ window }) => {
    await open(window)
    await installFakeMic(window, 'denied')
    await playToEndOf(window, 1)
    await window.keyboard.press('Enter')
    const note = window.getByTestId('mic-error')
    await expect(note).toBeVisible()
    expect((await motionOf(note)).animationName).toBe('mo-appear')
    // 换句时说明跟着清掉：立刻不在
    await window.keyboard.press('ArrowRight')
    await expect(bar(window)).toHaveAttribute('data-index', '2')
    expect(await note.count()).toBe(0)
  })

  test('AI 讲解加载时是一行静止的字，没有一直呼吸的圆点', async ({ window }) => {
    await open(window)
    await clickWord(window, 'graduated')
    await expect(window.locator('.explain-dot')).toHaveCount(0)
    const css = await window.evaluate(() =>
      [...document.styleSheets].flatMap((s) => [...s.cssRules].map((r) => r.cssText)).join('\n'),
    )
    expect(css).not.toContain('explain-pulse')
  })
})

test.describe('一次性属性和新状态', () => {
  test('按键回声：← → ↓ 让对应按钮亮一下又自己熄掉；Space 和回车不亮', async ({ window }) => {
    await open(window)
    await watchAttr(window, 'data-echo')

    await window.keyboard.press('ArrowRight')
    await window.keyboard.press('ArrowDown')
    await window.keyboard.press('Space')
    await expect.poll(() => motionLog(window)).toEqual([
      '+shadow-next',
      '-shadow-next',
      '+shadow-repeat',
      '-shadow-repeat',
    ])
    await expect(window.locator('[data-echo]')).toHaveCount(0)
  })

  test('录下一句：对勾画一次（属性挂上又摘掉），读屏区说存上了；回听时正在出声的按钮带着标记', async ({
    window,
  }) => {
    await open(window)
    await installFakeMic(window)
    await playToEndOf(window, 1)
    await watchAttr(window, 'data-just-saved')

    await window.keyboard.press('Enter')
    await expect(bar(window)).toHaveAttribute('data-rec', 'recording')
    // 录长一点：后面要在回听还在出声的时候看按钮上的标记
    await window.waitForTimeout(4000)
    await window.keyboard.press('Enter')

    await expect(window.getByTestId('record-done')).toBeVisible()
    await expect.poll(() => motionLog(window)).toEqual(['+record-done', '-record-done'])
    await expect(window.getByTestId('sr-announce')).toHaveText('第 2 句的录音已存上')
    // 播报区看不见，但还在无障碍树里（不是 display:none）
    await expect(window.getByTestId('sr-announce')).toHaveAttribute('aria-live', 'polite')

    // 按 L 回听：键位回声 + 正在出声的标记
    await watchAttr(window, 'data-echo')
    const listen = window.getByTestId('record-listen')
    await window.keyboard.press('KeyL')
    await expect(listen).toHaveAttribute('data-playing', 'true')
    await expect(listen).toHaveAttribute('aria-pressed', 'true')
    await expect(window.getByTestId('record-compare')).not.toHaveAttribute('data-playing', /.*/)
    const mark = await listen.evaluate((el) => getComputedStyle(el, '::after').height)
    expect(mark).toBe('2px')
    await expect.poll(() => motionLog(window)).toEqual(['+record-listen', '-record-listen'])

    // 停下来：标记立刻没了
    await window.getByTestId('record-stop').click()
    expect(await listen.getAttribute('data-playing')).toBeNull()
    await expect(listen).toHaveAttribute('aria-pressed', 'false')
  })

  test('收藏之后读屏区说已收藏', async ({ window }) => {
    await open(window)
    await clickWord(window, 'graduated')
    await expect(window.getByTestId('lookup-card')).toHaveAttribute('data-status', 'ready')
    await window.getByTestId('lookup-save').click()
    await expect(window.getByTestId('lookup-save')).toHaveAttribute('data-saved', 'true')
    await expect(window.getByTestId('sr-announce')).toHaveText('已收藏到生词本')
  })

  test('复习：答案淡入；评完最后一张，「做完了」换字出现一次，读屏区也说一声', async ({ window }) => {
    await open(window)
    await clickWord(window, 'graduated')
    await expect(window.getByTestId('lookup-card')).toHaveAttribute('data-status', 'ready')
    await window.getByTestId('lookup-save').click()
    await expect(window.getByTestId('lookup-save')).toHaveAttribute('data-saved', 'true')

    await window.getByTestId('tab-review').click()
    await expect(window.getByTestId('review-card')).toBeVisible()
    expect((await motionOf(window.getByTestId('review-prompt'))).animationName).toBe('mo-swap')

    await window.keyboard.press('Space')
    const back = window.locator('.review-back')
    await expect(back).toBeVisible()
    expect((await motionOf(back)).animationName).toBe('mo-appear')

    await watchAttr(window, 'data-just-finished')
    await window.keyboard.press('Digit3')
    await expect(window.getByTestId('review-done')).toHaveText('今天的复习都做完了，明天再来。')
    await expect.poll(() => motionLog(window)).toEqual(['+review-done', '-review-done'])
    await expect(window.getByTestId('sr-announce')).toHaveText('今天的复习都做完了')
  })

  test('今日目标一到，顶栏的数字直接变绿', async ({ window }) => {
    const elapsed = window.getByTestId('study-elapsed')
    const day = await window.evaluate(() => {
      const d = new Date()
      const pad = (n: number) => String(n).padStart(2, '0')
      return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
    })
    await window.evaluate(() => globalThis.window.api.setStudyGoal(60_000))
    await window.evaluate((d) => globalThis.window.api.addStudy([{ day: d, ms: 58_500 }]), day)
    await window.reload()
    await expect(window.getByTestId('study-timer')).toHaveAttribute('data-reached', 'false')
    expect((await motionOf(elapsed)).color).not.toBe('rgb(39, 119, 63)')

    // 开表，走过目标的那一刻：没有过渡，直接是绿的
    await window.getByTestId('today-open').click()
    await window.getByTestId('study-toggle').click()
    await window.getByTestId('today-open').click()
    await expect(window.getByTestId('study-timer')).toHaveAttribute('data-reached', 'true', { timeout: 15_000 })
    const m = await motionOf(elapsed)
    expect(m.color).toBe('rgb(39, 119, 63)')
    expect(m.transitionDuration).toBe('0s')
  })
})
