import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Page } from '@playwright/test'
import {
  SCREENSHOT_DIR,
  clickWord,
  expect,
  installFakeMic,
  loadVideo,
  micCalls,
  playToEndOf,
  readDb,
  test,
} from './fixtures'

/**
 * 启动加载画面、用到时才出现的提示、出错和提醒（设计稿 Splash / Tips / Errors）。
 *
 * 这三样在别的用例里默认都是关着的（见 fixtures 的 `splash` / `tips`）：
 * 加载画面盖着整个窗口，提示会把字幕往下推一行——开着的话四百多条用例都要为它们让路。
 * 所以它们自己的行为集中在这个文件里验。
 */

const URL = 'https://www.youtube.com/watch?v=UF8uR6Z6KLc'

/** 截图目录。平时进 artifacts；想单独看一遍时用 EXTRAS_SHOTS 指到别处 */
const SHOTS = process.env.EXTRAS_SHOTS ?? join(SCREENSHOT_DIR, 'extras')

async function shot(window: Page, name: string): Promise<void> {
  mkdirSync(SHOTS, { recursive: true })
  await window.screenshot({ path: join(SHOTS, `${name}.png`) })
}

const bar = (window: Page) => window.getByTestId('shadow-bar')
const ready = (window: Page) => window.locator('[data-testid="transcript"][data-status="ready"]')
const rgb = (window: Page, testId: string) =>
  window.getByTestId(testId).evaluate((el) => getComputedStyle(el).color)

/** settings 表里以某个前缀开头的行 */
const settingsRows = (userDataDir: string, prefix: string) =>
  readDb(userDataDir, (db) =>
    db.prepare('SELECT key, value FROM settings WHERE key LIKE ? ORDER BY key').all(`${prefix}%`),
  ) as Array<{ key: string; value: string }>

// ---------------------------------------------------------------------------
// 启动加载画面
// ---------------------------------------------------------------------------

/**
 * 加载画面只在启动那一下出现，用例拿到窗口时它多半已经没了。
 * 所以先装一个记录器，再**重新加载页面**（等于再启动一次界面）：
 * 记录器在页面自己的脚本之前就位，把加载画面"什么时候出现、长什么样、什么时候消失"记下来。
 */
interface SplashLog {
  appearedAt: number | null
  goneAt: number | null
  html: string
  /** 出现时底下的应用界面在不在（它只是盖着，不是替换） */
  appUnderneath: boolean
}

async function recordSplash(window: Page): Promise<void> {
  await window.addInitScript(() => {
    const log = { appearedAt: null as number | null, goneAt: null as number | null, html: '', appUnderneath: false }
    ;(globalThis as unknown as { __splash: typeof log }).__splash = log
    const check = () => {
      const el = document.querySelector('[data-testid="splash"]')
      if (el && log.appearedAt === null) {
        log.appearedAt = performance.now()
        log.html = el.outerHTML
        log.appUnderneath = document.querySelector('[data-testid="topbar"]') !== null
      }
      if (!el && log.appearedAt !== null && log.goneAt === null) log.goneAt = performance.now()
    }
    new MutationObserver(check).observe(document, { childList: true, subtree: true })
  })
  await window.reload()
  await window.waitForLoadState('domcontentloaded')
}

const splashLog = (window: Page) =>
  window.evaluate(() => (globalThis as unknown as { __splash: SplashLog }).__splash)

test.describe('启动加载画面', () => {
  test('别的用例默认不显示它', async ({ window }) => {
    await recordSplash(window)
    await expect(window.getByTestId('url-input')).toBeVisible()
    expect((await splashLog(window)).appearedAt).toBeNull()
  })

  test.describe('正常启动', () => {
    test.use({ splash: 'on' })

    test('每次启动都显示；应用就绪就消失，远不到 3 秒', { tag: '@smoke' }, async ({ window }) => {
      await recordSplash(window)
      await expect(window.getByTestId('splash')).toHaveCount(0, { timeout: 5000 })

      const log = await splashLog(window)
      expect(log.appearedAt, '加载画面根本没出现过').not.toBeNull()
      expect(log.goneAt).not.toBeNull()
      // 就绪只是几次本地 IPC：加上 0.2 秒淡出也该在 1.5 秒以内。等满 3 秒才走说明"就绪"没接上
      expect(log.goneAt! - log.appearedAt!).toBeLessThan(1500)

      // 长相（设计稿 Splash）：报头、一条进度线、一行小字
      expect(log.html).toContain('Rami: Repeat after me')
      expect(log.html).toContain('正在准备字幕工具')
      expect(log.html).toContain('role="progressbar"')
      expect(log.html).toContain('aria-label="正在启动"')
      // 它是盖在应用上面的，不是替换：应用同时在底下挂载、取数
      expect(log.appUnderneath).toBe(true)

      // 消失之后应用照常能用，光标在链接输入框里
      await expect(window.getByTestId('url-input')).toBeFocused()
      await loadVideo(window, URL)
      await expect(ready(window)).toBeVisible()
    })
  })

  test.describe('就绪一直不来', () => {
    test.use({ splash: 'stall' })

    test('最长 3 秒：到点无论如何都消失，不把用户挡在外面', async ({ window }) => {
      await recordSplash(window)
      const splash = window.getByTestId('splash')

      // 1.5 秒时还在，而且盖住了整个窗口（包括顶栏）
      await window.waitForTimeout(1500)
      await expect(splash).toHaveAttribute('data-phase', 'show')
      const box = await splash.boundingBox()
      const viewport = await window.evaluate(() => ({ w: innerWidth, h: innerHeight }))
      expect(box).toEqual({ x: 0, y: 0, width: viewport.w, height: viewport.h })
      const covered = await window.evaluate(() => {
        const r = document.querySelector('[data-testid="settings-open"]')!.getBoundingClientRect()
        const top = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)
        return top?.closest('[data-testid="splash"]') !== null
      })
      expect(covered, '加载画面没有盖住顶栏').toBe(true)
      await shot(window, 'splash')

      await expect(splash).toHaveCount(0, { timeout: 5000 })
      const log = await splashLog(window)
      const shown = log.goneAt! - log.appearedAt!
      // 不早走（就绪没来），也绝不超过 3 秒（留一点定时器的误差）
      expect(shown).toBeGreaterThan(2500)
      expect(shown).toBeLessThan(3200)

      // 就绪始终没来，应用照样能用
      await loadVideo(window, URL)
      await expect(ready(window)).toBeVisible()
    })

    test('版式：报头 64px 居中，进度线 240×2，小字 12px 灰色', async ({ window }) => {
      await recordSplash(window)
      await expect(window.getByTestId('splash')).toBeVisible()

      const m = await window.evaluate(() => {
        const q = (s: string) => document.querySelector(s)!
        const brand = q('.ex-splash-brand')
        const barEl = q('[data-testid="splash-bar"]')
        const text = q('[data-testid="splash-text"]')
        const b = brand.getBoundingClientRect()
        const r = barEl.getBoundingClientRect()
        return {
          brandSize: getComputedStyle(brand).fontSize,
          brandWeight: getComputedStyle(brand).fontWeight,
          brandCenter: Math.round(b.x + b.width / 2),
          barCenter: Math.round(r.x + r.width / 2),
          windowCenter: Math.round(innerWidth / 2),
          barW: r.width,
          barH: r.height,
          gap: Math.round(r.y - (b.y + b.height)),
          textSize: getComputedStyle(text).fontSize,
          textColor: getComputedStyle(text).color,
          textGap: Math.round(text.getBoundingClientRect().y - (r.y + r.height)),
          bg: getComputedStyle(q('[data-testid="splash"]')).backgroundColor,
          // 进度线在走（有动画）
          animated: getComputedStyle(q('.ex-splash-fill')).animationName,
        }
      })
      expect(m.brandSize).toBe('64px')
      // 品牌字 Bodoni Moda Bold（2026-12-14 起；以前是系统 Bodoni 72 的 800）
      expect(m.brandWeight).toBe('700')
      expect(Math.abs(m.brandCenter - m.windowCenter)).toBeLessThanOrEqual(1)
      expect(Math.abs(m.barCenter - m.windowCenter)).toBeLessThanOrEqual(1)
      expect(m.barW).toBe(240)
      expect(m.barH).toBe(2)
      expect(m.gap).toBe(22)
      expect(m.textSize).toBe('12px')
      expect(m.textColor).toBe('rgb(90, 90, 90)')
      expect(m.bg).toBe('rgb(255, 255, 255)')
      expect(m.animated).toBe('ex-splash-progress')
    })

    test('减少动态效果：进度线停在 45% 不动，也不淡出', async ({ window }) => {
      await window.emulateMedia({ reducedMotion: 'reduce' })
      await recordSplash(window)
      await expect(window.getByTestId('splash')).toBeVisible()

      const m = await window.evaluate(() => {
        const fill = document.querySelector('.ex-splash-fill')!
        const track = document.querySelector('[data-testid="splash-bar"]')!
        return {
          animation: getComputedStyle(fill).animationName,
          ratio: fill.getBoundingClientRect().width / track.getBoundingClientRect().width,
          transition: getComputedStyle(document.querySelector('[data-testid="splash"]')!).transitionDuration,
        }
      })
      expect(m.animation).toBe('none')
      expect(m.ratio).toBeCloseTo(0.45, 2)
      expect(m.transition).toBe('0s')

      // 上限照旧
      await expect(window.getByTestId('splash')).toHaveCount(0, { timeout: 5000 })
    })
  })
})

// ---------------------------------------------------------------------------
// 用到时才出现的提示
// ---------------------------------------------------------------------------

test.describe('用到时才出现的提示', () => {
  test('别的用例默认当作都看过：加载视频后没有提示', async ({ window }) => {
    await loadVideo(window, URL)
    await expect(ready(window)).toBeVisible()
    await expect(window.getByTestId('tip-lookup')).toHaveCount(0)
    await expect(window.getByTestId('tip-listen')).toHaveCount(0)
  })

  test.describe('全新安装', () => {
    test.use({ tips: true })

    /** 录下第 index 句（假麦克风），停在"录完了" */
    async function recordUnit(window: Page, index = 1) {
      await installFakeMic(window, 'tone')
      await playToEndOf(window, index)
      await expect(bar(window)).toHaveAttribute('data-phase', 'turn')
      await window.keyboard.press('Enter')
      await expect(bar(window)).toHaveAttribute('data-rec', 'recording')
      await window.waitForTimeout(600)
      await window.keyboard.press('Enter')
      await expect(bar(window)).toHaveAttribute('data-phase', 'done')
    }

    test('不会一次全弹：首屏一条没有；出了字幕只有查词那条；录完音才有回听那条', async ({ window }) => {
      // 首屏：还没有字幕也没有录音，讲了也记不住
      await expect(window.getByTestId('url-input')).toBeVisible()
      await expect(window.locator('.ex-tip')).toHaveCount(0)

      await loadVideo(window, URL)
      await expect(ready(window)).toBeVisible()
      const lookup = window.getByTestId('tip-lookup')
      await expect(lookup).toBeVisible()
      await expect(window.getByTestId('tip-lookup-text')).toHaveText(
        '点任意一个词可以查词典，查到后可以收藏。拖选能查词组。',
      )
      await expect(lookup).toContainText('提示')
      await expect(window.getByTestId('tip-lookup-ok')).toHaveText('知道了')
      await expect(window.getByTestId('tip-listen')).toHaveCount(0)

      // 位置：在字幕上方、字幕栏里
      const tipBox = (await lookup.boundingBox())!
      const bodyBox = (await window.getByTestId('transcript-body').boundingBox())!
      const headBox = (await window.getByTestId('transcript-head').boundingBox())!
      expect(tipBox.y).toBeGreaterThanOrEqual(headBox.y + headBox.height)
      expect(tipBox.y + tipBox.height).toBeLessThanOrEqual(bodyBox.y)
      await shot(window, 'tip-lookup')

      await recordUnit(window)
      const listen = window.getByTestId('tip-listen')
      await expect(listen).toBeVisible()
      await expect(window.getByTestId('tip-listen-text')).toHaveText(
        '按 L 听自己的。按 O 先放原声，紧接着放你的。',
      )
      // 位置：回听那一行下面
      const rowBox = (await window.getByTestId('record-review-row').boundingBox())!
      const listenBox = (await listen.boundingBox())!
      expect(listenBox.y).toBeGreaterThanOrEqual(rowBox.y + rowBox.height)
      await shot(window, 'tip-listen')
    })

    test('长相：1px 墨色细框，「提示」是 11px 粗体小标签，「知道了」是带下划线的文字按钮', async ({ window }) => {
      await loadVideo(window, URL)
      const m = await window.getByTestId('tip-lookup').evaluate((el) => {
        const cs = getComputedStyle(el)
        const label = getComputedStyle(el.querySelector('.ex-tip-label')!)
        const ok = getComputedStyle(el.querySelector('button')!)
        return {
          border: `${cs.borderTopWidth} ${cs.borderTopStyle} ${cs.borderTopColor}`,
          padding: cs.padding,
          radius: cs.borderRadius,
          labelSize: label.fontSize,
          labelWeight: label.fontWeight,
          okDecoration: ok.textDecorationLine,
          okSize: ok.fontSize,
          okBorder: ok.borderTopWidth,
        }
      })
      expect(m).toEqual({
        border: '1px solid rgb(18, 18, 18)',
        padding: '12px 14px',
        radius: '0px',
        labelSize: '11px',
        labelWeight: '700',
        okDecoration: 'underline',
        okSize: '13px',
        okBorder: '0px',
      })
    })

    test('点「知道了」：当场消失，记进设置；换视频、重新打开界面都不再出现', async ({ window, userDataDir }) => {
      await loadVideo(window, URL)
      await expect(window.getByTestId('tip-lookup')).toBeVisible()
      expect(settingsRows(userDataDir, 'tips.')).toEqual([])

      await window.getByTestId('tip-lookup-ok').click()
      await expect(window.getByTestId('tip-lookup')).toHaveCount(0)
      await expect
        .poll(() => settingsRows(userDataDir, 'tips.'))
        .toEqual([{ key: 'tips.seen.lookup', value: '1' }])

      // 换一个视频
      await loadVideo(window, 'https://www.youtube.com/watch?v=dQw4w9WgXcQ')
      await expect(ready(window)).toBeVisible()
      await expect(window.getByTestId('tip-lookup')).toHaveCount(0)

      // 界面整个重来一遍（读的是库里记的那一行，不是内存里的）
      await window.reload()
      await loadVideo(window, URL)
      await expect(ready(window)).toBeVisible()
      await expect(window.getByTestId('sentence').first()).toBeVisible()
      await expect(window.getByTestId('tip-lookup')).toHaveCount(0)
    })

    test('没点「知道了」但查过一次词：查词那条不再出现，另一条不受影响', async ({ window, userDataDir }) => {
      await loadVideo(window, URL)
      await expect(window.getByTestId('tip-lookup')).toBeVisible()

      const word = await window.getByTestId('sentence-text').first().innerText()
      await clickWord(window, word.trim().split(/\s+/)[0].replace(/[^\w'-]/g, ''))
      await expect(window.getByTestId('lookup-card').first()).toBeVisible()

      await expect(window.getByTestId('tip-lookup')).toHaveCount(0)
      await expect
        .poll(() => settingsRows(userDataDir, 'tips.'))
        .toEqual([{ key: 'tips.seen.lookup', value: '1' }])

      // 回听那条还没轮到，也没被顺手记成看过
      await window.keyboard.press('Escape')
      await recordUnit(window)
      await expect(window.getByTestId('tip-listen')).toBeVisible()
    })

    test('回听那条：按 L 听过一次就不再出现', async ({ window, userDataDir }) => {
      await loadVideo(window, URL)
      await recordUnit(window)
      await expect(window.getByTestId('tip-listen')).toBeVisible()

      await window.keyboard.press('KeyL')
      await expect(bar(window)).toHaveAttribute('data-review', /mine/)
      await expect(window.getByTestId('tip-listen')).toHaveCount(0)
      await expect
        .poll(() => settingsRows(userDataDir, 'tips.seen.listen'))
        .toEqual([{ key: 'tips.seen.listen', value: '1' }])

      // 下一句录完也不再出现
      await window.getByTestId('record-stop').click()
      await recordUnit(window, 2)
      await expect(window.getByTestId('record-review-row')).toHaveAttribute('data-enabled', 'true')
      await expect(window.getByTestId('tip-listen')).toHaveCount(0)
    })

    test('回听那条：点「知道了」也一样；它只在有回听那一行时出现', async ({ window, userDataDir }) => {
      await loadVideo(window, URL)
      await recordUnit(window)
      await window.getByTestId('tip-listen-ok').click()
      await expect(window.getByTestId('tip-listen')).toHaveCount(0)
      await expect
        .poll(() => settingsRows(userDataDir, 'tips.seen.listen'))
        .toEqual([{ key: 'tips.seen.listen', value: '1' }])
      // 查词那条没被连带记掉
      await expect(window.getByTestId('tip-lookup')).toBeVisible()
    })
  })
})

// ---------------------------------------------------------------------------
// 出错和提醒
// ---------------------------------------------------------------------------

const RED = 'rgb(179, 38, 30)'
const AMBER = 'rgb(138, 90, 0)'
const GREY = 'rgb(90, 90, 90)'

/** 贴链接、点加载，等到右栏说"字幕没有准备好" */
async function loadFailing(window: Page) {
  await window.getByTestId('url-input').fill(URL)
  await window.getByTestId('load-button').click()
  await expect(window.getByTestId('captions-progress')).toHaveAttribute('data-failed', 'true')
}

test.describe('出错和提醒 · 加载视频', () => {
  test.describe('没有网', () => {
    test.use({ fixtureCaptions: 'fail:NETWORK', fixtureFetchLog: true })

    test('红色：连不上网；说已经练过的不受影响；「重试」真的再抓一次', async ({ window, fetchLogPath }) => {
      await loadFailing(window)

      const note = window.getByTestId('transcript-error')
      await expect(note).toHaveAttribute('data-code', 'NETWORK')
      await expect(note).toHaveAttribute('data-tone', 'bad')
      await expect(window.getByTestId('transcript-error-title')).toHaveText('连不上网，字幕没有加载出来')
      expect(await rgb(window, 'transcript-error-title')).toBe(RED)
      await expect(note).toContainText('已经练过的视频不受影响，可以从首屏的「最近练过」打开。')
      // 错误码和主进程的原话不摆给用户看
      await expect(note).not.toContainText('NETWORK')
      await expect(note).not.toContainText('替身')

      // 下一步只有一个按钮：重试。「换一个视频」还在底下那行文字按钮里
      await expect(note.getByRole('button')).toHaveText(['重试'])
      await expect(window.getByTestId('change-video')).toHaveCount(1)
      await shot(window, 'error-network')

      const fetches = () => readFileSync(fetchLogPath, 'utf8').trim().split('\n').length
      expect(fetches()).toBe(1)
      await window.getByTestId('captions-retry').click()
      await expect.poll(fetches).toBe(2)
      await expect(window.getByTestId('transcript-error-title')).toHaveText('连不上网，字幕没有加载出来')
    })
  })

  test.describe('没有英文字幕', () => {
    test.use({ fixtureCaptions: 'none' })

    test('红色：这个视频没有英文字幕；下一步是「换一个视频」，没有重试', async ({ window }) => {
      await loadFailing(window)

      const note = window.getByTestId('transcript-error')
      await expect(note).toHaveAttribute('data-code', 'NO_CAPTIONS')
      await expect(window.getByTestId('transcript-error-title')).toHaveText('这个视频没有英文字幕')
      expect(await rgb(window, 'transcript-error-title')).toBe(RED)
      await expect(note).toContainText('没有字幕就没法切成一句一句。')
      await expect(note.getByRole('button')).toHaveText(['换一个视频'])
      await expect(window.getByTestId('captions-retry')).toHaveCount(0)
      // 「换一个视频」只有说明里那一个，不在底下再重复一遍
      await expect(window.getByTestId('change-video')).toHaveCount(1)
      await shot(window, 'error-no-captions')

      await window.getByTestId('change-video').click()
      await expect(window.getByTestId('play-page')).toHaveAttribute('data-view', 'home')
      await expect(window.getByTestId('url-input')).toBeFocused()
    })
  })

  test.describe('需要登录', () => {
    test.use({ fixtureCaptions: 'fail:VIDEO_RESTRICTED' })

    test('红色：要登录后才能看；下一步是「换一个视频」', async ({ window }) => {
      await loadFailing(window)

      const note = window.getByTestId('transcript-error')
      await expect(window.getByTestId('transcript-error-title')).toHaveText('这个视频要登录后才能看，抓不到字幕')
      await expect(note).toContainText('年龄限制、会员专属的视频都是这种情况。')
      await expect(note.getByRole('button')).toHaveText(['换一个视频'])
      await shot(window, 'error-login')
    })
  })

  test.describe('字幕工具太旧', () => {
    test.use({ fixtureCaptions: 'fail:YTDLP_OUTDATED' })

    /** 字幕工具在后台更新失败平时不提示；只有它旧到抓不到字幕时，才在加载失败这里说明 */
    test('在加载失败的提示里说明，不甩开发命令', async ({ window }) => {
      await loadFailing(window)
      const note = window.getByTestId('transcript-error')
      await expect(window.getByTestId('transcript-error-title')).toHaveText('字幕工具太旧，抓不到这个视频的字幕')
      await expect(note).not.toContainText('npm')
      await expect(note.getByRole('button')).toHaveText(['重试'])
    })
  })

  test.describe('字幕工具没下下来', () => {
    test.use({ fixtureCaptions: 'fail:YTDLP_NETWORK' })

    test('和"抓字幕时断网"是两句话，重试按钮接在同一条路上', async ({ window }) => {
      await loadFailing(window)
      const note = window.getByTestId('ytdlp-error')
      await expect(note).toHaveAttribute('data-code', 'YTDLP_NETWORK')
      await expect(window.getByTestId('ytdlp-error-title')).toHaveText('连不上网，字幕工具没有下载下来')
      await expect(note).toContainText('已经练过的视频不受影响')
      await expect(window.getByTestId('ytdlp-retry')).toBeEnabled()
      await expect(window.getByTestId('transcript-error')).toHaveCount(0)
    })
  })

  test.describe('说不清原因的失败', () => {
    test.use({ fixtureCaptions: 'fail:UNKNOWN' })

    test('兜底：说字幕没有加载出来，把原话附在后面的小字里', async ({ window }) => {
      await loadFailing(window)
      await expect(window.getByTestId('transcript-error-title')).toHaveText('字幕没有加载出来')
      await expect(window.getByTestId('captions-error-detail')).toContainText('替身按要求失败')
      await expect(window.getByTestId('captions-retry')).toBeEnabled()
    })
  })
})

test.describe('出错和提醒 · 只有自动字幕', () => {
  test.describe('没配 AI', () => {
    test.use({ punctuate: false })

    test('黄色提醒：说后果，给「换一个视频」和「去设置配置 AI」两个出口', async ({ window }) => {
      await loadVideo(window, URL)
      await expect(ready(window)).toBeVisible()

      const note = window.getByTestId('auto-caption-note')
      await expect(note).toHaveAttribute('data-tone', 'warn')
      await expect(window.getByTestId('auto-caption-note-title')).toHaveText(
        '这个视频只有自动字幕，句子可能切得不准',
      )
      expect(await rgb(window, 'auto-caption-note-title')).toBe(AMBER)
      await expect(note).toContainText(
        '自动字幕没有标点。想切得准，可以换一个有人工字幕的视频，或者配置 AI 来补标点。',
      )
      await expect(note.getByRole('button')).toHaveText(['换一个视频', '去设置配置 AI'])
      // 是提醒不是报错：字幕照常在下面
      expect(await window.getByTestId('sentence').count()).toBeGreaterThan(5)
      await shot(window, 'note-auto-captions')

      await window.getByTestId('auto-caption-settings').click()
      await expect(window.getByTestId('settings-panel')).toBeVisible()
      await window.keyboard.press('Escape')
      await expect(window.getByTestId('settings-panel')).toHaveCount(0)

      await window.getByTestId('auto-caption-change').click()
      await expect(window.getByTestId('play-page')).toHaveAttribute('data-view', 'home')
    })

    test('按钮是 32px 高的次要按钮（白底墨色描边），一个主要按钮都没有', async ({ window }) => {
      await loadVideo(window, URL)
      const m = await window.getByTestId('auto-caption-change').evaluate((el) => {
        const cs = getComputedStyle(el)
        return { h: cs.height, bg: cs.backgroundColor, border: cs.borderTopColor, radius: cs.borderRadius }
      })
      expect(m).toEqual({ h: '32px', bg: 'rgb(255, 255, 255)', border: 'rgb(18, 18, 18)', radius: '3px' })
      await expect(window.locator('[data-testid="auto-caption-note"] .primary')).toHaveCount(0)
    })
  })
})

test.describe('出错和提醒 · 按回车录音', () => {
  test('没有权限：灰色，说跟读不受影响；「打开系统设置」指向麦克风那一页', async ({ window }) => {
    await loadVideo(window, URL)
    await installFakeMic(window, 'denied')
    await playToEndOf(window, 1)
    await window.keyboard.press('Enter')

    const note = window.getByTestId('mic-error')
    await expect(note).toHaveAttribute('data-tone', 'mute')
    await expect(window.getByTestId('mic-error-title')).toHaveText('没有麦克风权限，这一句没法录')
    expect(await rgb(window, 'mic-error-title')).toBe(GREY)
    await expect(note).toContainText(
      '到「系统设置 › 隐私与安全性 › 麦克风」里打开 Rami 的开关。跟读不受影响。',
    )
    await expect(note.getByRole('button')).toHaveText(['打开系统设置'])
    await shot(window, 'error-mic')

    // 测试环境下主进程不真的打开系统设置，只把要打开的地址回过来
    const open = window.getByTestId('mic-open-settings')
    await expect(open).toHaveAttribute('data-opened-url', '')
    await open.click()
    await expect(open).toHaveAttribute('data-opened-url', /^x-apple\.systempreferences:.*Privacy_Microphone$/)

    // 跟读真的不受影响
    await window.keyboard.press('Space')
    await expect(bar(window)).toHaveAttribute('data-index', '2')
  })

  test('没有麦克风：同一个长相，但没有「打开系统设置」（那不是权限问题）', async ({ window }) => {
    await loadVideo(window, URL)
    await installFakeMic(window, 'missing')
    await playToEndOf(window, 1)
    await window.keyboard.press('Enter')

    await expect(window.getByTestId('mic-error-title')).toHaveText('没找到可用的麦克风，这一句没法录')
    await expect(window.getByTestId('mic-error')).toContainText('跟读不受影响')
    await expect(window.getByTestId('mic-open-settings')).toHaveCount(0)
  })

  test.describe('空间满了', () => {
    // 100MB 那一档缩成 20KB；种 3 条 × 8KB = 24KB，一启动就是满的
    test.use({
      recordMaxBytes: '20480,40960,81920,0',
      seedRecordings: { files: 3, bytesEach: 8192, maxBytes: 100 * 1024 * 1024 },
    })

    test('只是满了不说话；按了回车才说这一句没有录上，而且不开麦', async ({ window }) => {
      await loadVideo(window, URL)
      await installFakeMic(window, 'tone')
      await playToEndOf(window, 5)
      await expect(bar(window)).toHaveAttribute('data-record-full', 'true')
      // 还没撞上：没人在录音，这时说"这一句没有录上"是假话
      await expect(window.getByTestId('record-full')).toHaveCount(0)
      // 录音键不禁用——禁用了按下去没反应，反而没处问为什么
      await expect(window.getByTestId('record-toggle')).toBeEnabled()

      await window.keyboard.press('Enter')

      const note = window.getByTestId('record-full')
      await expect(note).toHaveAttribute('data-tone', 'warn')
      await expect(window.getByTestId('record-full-title')).toHaveText('录音已经占满 20 KB，这一句没有录上')
      expect(await rgb(window, 'record-full-title')).toBe(AMBER)
      await expect(note).toContainText('清理后就能接着录。只删录音，字幕、生词和学习时长都不动。')
      await expect(note.getByRole('button')).toHaveText(['清理全部录音', '去设置调大上限'])
      await shot(window, 'note-record-full')

      // 麦克风一下都没开，界面也没有假装在录
      expect(await micCalls(window)).toBe(0)
      await expect(bar(window)).toHaveAttribute('data-rec', 'idle')
      await expect(window.getByTestId('record-live')).toHaveCount(0)
    })

    test('「去设置调大上限」打开设置；调到不满了，说明自己收掉，又能录了', async ({ window }) => {
      await loadVideo(window, URL)
      await installFakeMic(window, 'tone')
      await playToEndOf(window, 5)
      await window.keyboard.press('Enter')
      await expect(window.getByTestId('record-full')).toBeVisible()

      await window.getByTestId('record-full-settings').click()
      await expect(window.getByTestId('record-settings')).toBeVisible()
      await window.getByTestId('record-max-0').click()
      await window.keyboard.press('Escape')
      await expect(window.getByTestId('settings-panel')).toHaveCount(0)

      await expect(window.getByTestId('record-full')).toHaveCount(0)
      await expect(bar(window)).toHaveAttribute('data-record-full', 'false')
      await window.getByTestId('record-toggle').click()
      await expect(bar(window)).toHaveAttribute('data-rec', 'recording')
    })

    test('「清理全部录音」先确认；取消什么都不动，确认后说明收掉、又能录了', async ({ window }) => {
      await loadVideo(window, URL)
      await installFakeMic(window, 'tone')
      await playToEndOf(window, 5)
      await window.keyboard.press('Enter')

      await window.getByTestId('record-full-clean').click()
      await expect(window.getByTestId('record-cleanup')).toBeVisible()
      await expect(window.getByTestId('record-cleanup-text')).toContainText('3 句录音')
      await shot(window, 'record-cleanup-confirm')
      // 焦点在「取消」上：回车是取消，不是删除
      await expect(window.getByTestId('record-cleanup-cancel')).toBeFocused()
      await window.keyboard.press('Enter')
      await expect(window.getByTestId('record-cleanup')).toHaveCount(0)
      await expect(window.getByTestId('record-full')).toBeVisible()

      await window.getByTestId('record-full-clean').click()
      await window.getByTestId('record-cleanup-ok').click()
      await expect(window.getByTestId('record-cleanup')).toHaveCount(0)
      await expect(window.getByTestId('record-full')).toHaveCount(0)
      expect(await window.evaluate(() => globalThis.window.api.recordingUsage())).toMatchObject({ bytes: 0, count: 0 })

      await window.keyboard.press('Enter')
      await expect(bar(window)).toHaveAttribute('data-rec', 'recording')
    })
  })
})
