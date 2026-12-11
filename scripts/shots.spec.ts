/**
 * `npm run shots`：把界面的每个画面截成图，对着设计稿（echomate-design 的每块画板）用眼睛核。
 *
 * 文案和层次只能靠眼睛验，断言抓不到"那行字写得别扭"。截图要能复现、能发给不在机器前的人看，
 * 所以写成脚本，不靠手点。
 *
 * ## 怎么跑
 *
 *   npm run shots                    # 构建、打不显示窗口的补丁，两个尺寸全部重截
 *   npm run shots -- -g 08           # 只截名字里带 08 的
 *   npm run shots -- --project min   # 只截最小窗口
 *
 * 补丁是 scripts/hide-windows.mjs（`npm run hide-windows`），只改 out/main/index.js。
 * 绕过 npm 脚本直接跑 playwright 时，产物上没有补丁会被 playwright.shots.config.ts 拒掉：
 * 几十次启动每次都弹窗口，人没法用这台电脑。
 *
 * ## 输出
 *
 * `artifacts/shots/<尺寸>/<编号>-<名字>.png`，尺寸是 `default`（应用默认开出来的窗口）和
 * `min`（应用自己声明的最小窗口，从 getMinimumSize() 现问，不写死）。artifacts/ 不进版本库。
 *
 * ## 和端到端测试的关系
 *
 * 启动、种数据、点词这些全用 tests/e2e/fixtures.ts，不另写一套：每张图一个全新的应用和临时目录，
 * 离线替身字幕、假播放器、假麦克风、假模型。不同的是这里用**真词典**（看得到真释义）、
 * 关掉自检条（截的是用户看到的样子），这里也不做断言，只等到画面就位。
 */
import { writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { ElectronApplication, Page, TestInfo } from '@playwright/test'
import {
  CAPTIONS_FIXTURE,
  PUNCTUATED_CAPTIONS_FIXTURE,
  clickWord,
  goHome,
  installFakeMic,
  loadVideo,
  openPlayOptions,
  openTranscriptInfo,
  playToEndOf,
  seekTo,
  test as base,
} from '../tests/e2e/fixtures'

const OUT = resolve(import.meta.dirname, '..', 'artifacts', 'shots')
const URL = 'https://www.youtube.com/watch?v=UF8uR6Z6KLc'

/** 每张图开头把窗口调到这个 project 的尺寸 */
const test = base.extend<{ sized: void }>({
  sized: [
    async ({ app, window }, use, info) => {
      if (info.project.name === 'min') {
        const [w, h] = await app.evaluate(({ BrowserWindow }) => {
          const win = BrowserWindow.getAllWindows()[0]
          const [mw, mh] = win.getMinimumSize()
          win.setSize(mw, mh)
          return [mw, mh]
        })
        await window.waitForFunction(([ww, hh]) => innerWidth === ww && innerHeight === hh, [w, h])
      }
      await use()
    },
    { auto: true },
  ],
})

test.use({
  selfCheck: false,
  // null = 不设 SHADOW_FAKE_DICT，查的是仓库里那份真词典
  fakeDict: null,
  fixtureCaptions: PUNCTUATED_CAPTIONS_FIXTURE,
  fixtureTitle: 'Steve Jobs 2005 Stanford Commencement Address',
})

/**
 * 等画面停稳再截：字体到位、微互动（淡入、展开，都在 1 秒以内）播完。
 * 循环动画（录音圆点）永远不会结束；进度线这种几秒长的动画本身就是画面的一部分
 * （加载画面的进度线要走 2.8 秒，等它走完加载画面已经开始淡出了）。这两种都不等。
 */
async function settle(page: Page): Promise<void> {
  await page.evaluate(async () => {
    await document.fonts.ready
    const finite = document
      .getAnimations()
      .filter((a) => Number(a.effect?.getComputedTiming().endTime) <= 1000)
    await Promise.all(finite.map((a) => a.finished.catch(() => undefined)))
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
  })
}

/** 截整个窗口，存到 artifacts/shots/<尺寸>/<name>.png */
async function snap(page: Page, info: TestInfo, name: string): Promise<void> {
  await settle(page)
  await page.screenshot({ path: join(OUT, info.project.name, `${name}.png`) })
}

const bar = (page: Page) => page.getByTestId('shadow-bar')

/** 贴链接、加载，等字幕就绪 */
async function open(page: Page): Promise<void> {
  await loadVideo(page, URL)
  await page.locator('[data-testid="transcript"][data-status="ready"]').waitFor()
}

/** 录下第 index 句（假麦克风），停在"已录下" */
async function recordUnit(page: Page, index = 1): Promise<void> {
  await installFakeMic(page, 'tone')
  await playToEndOf(page, index)
  await page.keyboard.press('Enter')
  await page.locator('[data-testid="shadow-bar"][data-rec="recording"]').waitFor()
  await page.waitForTimeout(800)
  await page.keyboard.press('Enter')
  await page.locator('[data-testid="shadow-bar"][data-phase="done"]').waitFor()
}

/** 查一个词（真词典），等卡片就绪 */
async function lookUp(page: Page, word: string): Promise<void> {
  await clickWord(page, word)
  await page.locator('[data-testid="lookup-card"][data-status="ready"]').waitFor()
}

/** 只收藏词典部分，收完关掉卡片 */
async function save(page: Page, word: string): Promise<void> {
  await lookUp(page, word)
  await page.getByTestId('lookup-save').click()
  await page.locator('[data-testid="lookup-save"][data-saved="true"]').waitFor()
  await page.getByTestId('lookup-close').click()
}

/** 本地日期 YYYY-MM-DD，back = 几天前 */
function localDay(back: number): string {
  const d = new Date(Date.now() - back * 86_400_000)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

// ---------------------------------------------------------------------------
// 1 首屏 · 2 加载中 · 3 跟读
// ---------------------------------------------------------------------------

test('01-home-empty', async ({ window }, info) => {
  await window.getByTestId('url-input').waitFor()
  await snap(window, info, '01-home-empty')
})

test('02-home-recent', async ({ window }, info) => {
  await open(window)
  await goHome(window)
  await window.getByTestId('library-item').first().waitFor()
  await snap(window, info, '02-home-recent')
})

test.describe(() => {
  // 替身默认瞬间返回，看不到加载画面：让字幕晚一会儿回来
  test.use({ fixtureDelay: 'UF8uR6Z6KLc=8000' })
  test('03-loading', async ({ window }, info) => {
    await window.getByTestId('url-input').fill(URL)
    await window.getByTestId('load-button').click()
    await window.locator('[data-testid="captions-step-fetch"][data-state="current"]').waitFor()
    await snap(window, info, '03-loading')
  })
})

test('04-shadow-playing', async ({ window }, info) => {
  await open(window)
  await window.keyboard.press('Space')
  await bar(window).and(window.locator('[data-phase="playing"]')).waitFor()
  await snap(window, info, '04-shadow-playing')
})

test('05~07 跟读：轮到你、正在录、已录下', async ({ window }, info) => {
  await open(window)
  await installFakeMic(window, 'tone')
  await playToEndOf(window, 1)
  await window.locator('[data-testid="shadow-bar"][data-phase="turn"]').waitFor()
  await snap(window, info, '05-shadow-turn')

  await window.keyboard.press('Enter')
  await window.locator('[data-testid="shadow-bar"][data-rec="recording"]').waitFor()
  // 录一会儿：计时和音量条要有读数
  await window.waitForTimeout(1200)
  await snap(window, info, '06-shadow-recording')

  await window.keyboard.press('Enter')
  await window.locator('[data-testid="shadow-bar"][data-phase="done"]').waitFor()
  await snap(window, info, '07-shadow-recorded')
})

// ---------------------------------------------------------------------------
// 4 查词
// ---------------------------------------------------------------------------

test('08~09 查词：词典、AI 讲解', async ({ window }, info) => {
  await open(window)
  await lookUp(window, 'college')
  await snap(window, info, '08-lookup-dict')
  await window.getByTestId('lookup-ai').click()
  await window.locator('[data-testid="explain"][data-status="done"]').waitFor()
  // 讲解在卡片下半截，滚到它露出来
  await window.getByTestId('explain-text').scrollIntoViewIfNeeded()
  await snap(window, info, '09-lookup-ai')
})

test.describe(() => {
  test.use({ fakeLlm: 'auth' })
  test('10-lookup-error', async ({ window }, info) => {
    await open(window)
    await lookUp(window, 'college')
    await window.getByTestId('lookup-ai').click()
    await window.locator('[data-testid="explain"][data-status="error"]').waitFor()
    await snap(window, info, '10-lookup-error')
  })
})

// ---------------------------------------------------------------------------
// 浮层：播放选项、遮盖选项和几种遮盖、今日已练
// ---------------------------------------------------------------------------

test('11-pop-play', async ({ window }, info) => {
  await open(window)
  await openPlayOptions(window)
  await snap(window, info, '11-pop-play')
})

test('12~14 遮盖选项和两种遮盖', async ({ window }, info) => {
  await open(window)
  await openTranscriptInfo(window)
  await snap(window, info, '12-pop-mask')

  // 始终遮盖（遮一半）：浮层收起来看字幕本身
  await window.getByTestId('mask-mode-all').click()
  await window.getByTestId('mask-ratio-50').click()
  await window.keyboard.press('Escape')
  await window.getByTestId('transcript-info').waitFor({ state: 'detached' })
  await window.getByTestId('masked-word').first().waitFor()
  await snap(window, info, '13-mask-all')

  // 边听边揭：播到第 3 句，前面的揭开、后面的还遮着
  await openTranscriptInfo(window)
  await window.getByTestId('mask-mode-reveal').click()
  await window.keyboard.press('Escape')
  await window.getByTestId('transcript-info').waitFor({ state: 'detached' })
  await playToEndOf(window, 2)
  await snap(window, info, '14-mask-reveal')
})

test('15-pop-today', async ({ window }, info) => {
  // 最近 12 天里 7 天有记录，今天 23 分钟、目标 30 分钟
  const minutes: Record<number, number> = { 0: 23, 1: 41, 3: 12, 4: 58, 6: 35, 8: 17, 11: 64 }
  const entries = Object.entries(minutes).map(([back, m]) => ({ day: localDay(Number(back)), ms: m * 60_000 }))
  await window.evaluate((e) => globalThis.window.api.addStudy(e), entries)
  await window.evaluate(() => globalThis.window.api.setStudyGoal(30 * 60_000))
  // 计时器只在挂载时读一次库
  await window.reload()
  await window.locator('[data-testid="study-elapsed"]', { hasText: '23:00' }).waitFor()
  await window.getByTestId('today-open').click()
  await window.locator('[data-testid="checkin-panel"][data-status="ready"]').waitFor()
  await snap(window, info, '15-pop-today')
})

// ---------------------------------------------------------------------------
// 7 设置
// ---------------------------------------------------------------------------

test('16~17 设置：上半、下半', async ({ window }, info) => {
  await open(window)
  await window.getByTestId('settings-open').click()
  await window.getByTestId('settings-panel').waitFor()
  await snap(window, info, '16-settings-top')
  await window.getByTestId('settings-body').evaluate((el) => {
    el.scrollTop = el.scrollHeight
  })
  await snap(window, info, '17-settings-bottom')
})

// ---------------------------------------------------------------------------
// 5 生词本 · 6 复习
// ---------------------------------------------------------------------------

test('18-vocab-empty', async ({ window }, info) => {
  await window.getByTestId('tab-vocab').click()
  await window.getByTestId('vocab-empty').waitFor()
  await snap(window, info, '18-vocab-empty')
})

test('19~20 生词本：有内容、展开详情', async ({ window }, info) => {
  await open(window)
  for (const w of ['college', 'graduated', 'stories']) await save(window, w)
  await window.getByTestId('tab-vocab').click()
  await window.locator('[data-testid="vocab-page"][data-status="ready"]').waitFor()
  await window.getByTestId('vocab-item').nth(2).waitFor()
  await snap(window, info, '19-vocab-list')
  await window.getByTestId('vocab-open').first().click()
  await window.getByTestId('vocab-detail').waitFor()
  await snap(window, info, '20-vocab-detail')
})

test('21~23 复习：题面、答案、做完', async ({ window }, info) => {
  await open(window)
  for (const w of ['college', 'graduated']) await save(window, w)
  await window.getByTestId('tab-review').click()
  await window.locator('[data-testid="review-page"][data-status="ready"]').waitFor()
  await window.getByTestId('review-reveal').waitFor()
  await snap(window, info, '21-review-prompt')
  await window.getByTestId('review-reveal').click()
  await window.getByTestId('review-answer').waitFor()
  await snap(window, info, '22-review-answer')
  // 两张都答「记得」，做完这一轮
  for (let i = 0; i < 2; i += 1) {
    if (!(await window.getByTestId('review-answer').isVisible())) await window.keyboard.press('Space')
    await window.getByTestId('review-answer').waitFor()
    await window.keyboard.press('3')
    await window.waitForFunction(() => !document.querySelector('[data-testid="review-answer"]'))
  }
  await window.getByTestId('review-done').waitFor()
  await snap(window, info, '23-review-done')
})

// ---------------------------------------------------------------------------
// 10~13 首次启动 · 14~18 上手引导
// ---------------------------------------------------------------------------

test.describe(() => {
  test.use({ onboarded: false })
  const cover = (p: Page) => p.getByTestId('onboarding')

  test('24~25 首次启动两屏', async ({ window }, info) => {
    await cover(window).and(window.locator('[data-screen="intro"]')).waitFor()
    await window.locator('[data-testid="onboarding-tool"][data-state="ready"]').waitFor()
    await snap(window, info, '24-onb-intro')
    await window.getByTestId('onboarding-next').click()
    await cover(window).and(window.locator('[data-screen="mic"]')).waitFor()
    await snap(window, info, '25-onb-mic')
  })

  for (const [name, mode, state] of [
    ['26-onb-mic-ok', 'tone', 'granted'],
    ['27-onb-mic-denied', 'denied', 'denied'],
    ['28-onb-mic-missing', 'missing', 'missing'],
  ] as const) {
    test(name, async ({ window }, info) => {
      await window.getByTestId('onboarding-next').click()
      // 先装假麦克风：不装的话点「允许」会在这台电脑上弹系统授权框
      await installFakeMic(window, mode)
      await window.getByTestId('onboarding-mic-allow').click()
      await window.locator(`[data-testid="onboarding-mic-state"][data-mic="${state}"]`).waitFor()
      if (mode === 'tone') {
        // 等竖条真的跳起来
        await window.waitForFunction(
          () => Number(document.querySelector('[data-testid="onboarding-meter"]')?.getAttribute('data-level')) > 0,
        )
      }
      await snap(window, info, name)
    })
  }

  /** 走过介绍两屏、进到上手第一步 */
  async function enterGuide(w: Page, mic: 'tone' | 'denied'): Promise<void> {
    await w.getByTestId('onboarding-next').click()
    await installFakeMic(w, mic)
    await w.getByTestId('onboarding-mic-allow').click()
    await cover(w).and(w.locator(`[data-screen="${mic === 'tone' ? 'mic-ok' : 'mic-no'}"]`)).waitFor()
    await w.getByTestId('onboarding-next').click()
    await w.locator('[data-testid="guide-banner"][data-step="listen"]').waitFor()
  }

  /** 把正在播的第 1 句快进到句尾，等它停下 */
  async function finishFirst(w: Page): Promise<void> {
    const end = Number(await w.getByTestId('sentence').first().getAttribute('data-end-ms'))
    await seekTo(w, end - 500)
    await w.locator('[data-testid="shadow-bar"][data-paused="true"]').waitFor({ timeout: 8000 })
  }

  const step = (w: Page, s: string, timeout?: number) =>
    w.locator(`[data-testid="guide-banner"][data-step="${s}"]`).waitFor({ timeout })

  test('29~33 上手引导五步', async ({ window }, info) => {
    await enterGuide(window, 'tone')
    await snap(window, info, '29-guide-listen')
    await window.keyboard.press('Space')
    await finishFirst(window)
    await step(window, 'record')
    await snap(window, info, '30-guide-record')
    await window.keyboard.press('Enter')
    await step(window, 'stop')
    await window.waitForTimeout(1000)
    await snap(window, info, '31-guide-stop')
    await window.keyboard.press('Enter')
    await step(window, 'review')
    await snap(window, info, '32-guide-review')
    await window.keyboard.press('KeyO')
    await step(window, 'finish', 30_000)
    await snap(window, info, '33-guide-finish')
  })

  test('34-guide-nomic', async ({ window }, info) => {
    await enterGuide(window, 'denied')
    await window.keyboard.press('Space')
    await finishFirst(window)
    await step(window, 'speak')
    await snap(window, info, '34-guide-nomic')
  })
})

// ---------------------------------------------------------------------------
// 19 加载画面 · 22 用到时的提示
// ---------------------------------------------------------------------------

test.describe(() => {
  // 「就绪」永远不来：加载画面停满 3 秒，够截
  test.use({ splash: 'stall' })
  test('35-splash', async ({ window }, info) => {
    /*
      加载画面最多挂 3 秒，机器忙时截图可能正好赶上它开始淡出，拍到半透明的一层。
      截完再看一眼还在不在 show，不在就重新加载再截。
    */
    for (let i = 0; i < 3; i += 1) {
      await window.reload()
      await window.locator('[data-testid="splash"][data-phase="show"]').waitFor()
      await snap(window, info, '35-splash')
      const phase = await window.evaluate(
        () => document.querySelector('[data-testid="splash"]')?.getAttribute('data-phase') ?? null,
      )
      if (phase === 'show') return
    }
    throw new Error('加载画面三次都没赶在淡出之前截到')
  })
})

test.describe(() => {
  test.use({ tips: true })
  test('36~37 提示：查词、回听', async ({ window }, info) => {
    await open(window)
    await window.getByTestId('tip-lookup').waitFor()
    await snap(window, info, '36-tip-lookup')
    await recordUnit(window)
    await window.getByTestId('tip-listen').waitFor()
    await snap(window, info, '37-tip-listen')
  })
})

// ---------------------------------------------------------------------------
// 24 出错和提醒
// ---------------------------------------------------------------------------

for (const [name, captions] of [
  ['38-error-network', 'fail:NETWORK'],
  ['39-error-no-captions', 'none'],
  ['40-error-login', 'fail:VIDEO_RESTRICTED'],
] as const) {
  test.describe(() => {
    test.use({ fixtureCaptions: captions })
    test(name, async ({ window }, info) => {
      await window.getByTestId('url-input').fill(URL)
      await window.getByTestId('load-button').click()
      await window.locator('[data-testid="captions-progress"][data-failed="true"]').waitFor()
      await window.getByTestId('transcript-error').waitFor()
      await snap(window, info, name)
    })
  })
}

test.describe(() => {
  // 只有自动字幕、没配 AI 补标点：用自动字幕那份替身
  test.use({ fixtureCaptions: CAPTIONS_FIXTURE, punctuate: false })
  test('41-note-auto-captions', async ({ window }, info) => {
    await open(window)
    await window.getByTestId('auto-caption-note').waitFor()
    await snap(window, info, '41-note-auto-captions')
  })
})

test('42-error-mic', async ({ window }, info) => {
  await open(window)
  await installFakeMic(window, 'denied')
  await playToEndOf(window, 1)
  await window.keyboard.press('Enter')
  await window.getByTestId('mic-error').waitFor()
  await snap(window, info, '42-error-mic')
})

test.describe(() => {
  // 最小档缩成 20KB，启动前种 3 条 × 8KB：一启动就是满的
  test.use({
    recordMaxBytes: '20480,40960,81920,0',
    seedRecordings: { files: 3, bytesEach: 8192, maxBytes: 100 * 1024 * 1024 },
  })
  test('43~44 录音满了、清理确认', async ({ window }, info) => {
    await open(window)
    await installFakeMic(window, 'tone')
    await playToEndOf(window, 1)
    await window.keyboard.press('Enter')
    await window.getByTestId('record-full').waitFor()
    await snap(window, info, '43-note-record-full')
    await window.getByTestId('record-full-clean').click()
    await window.getByTestId('record-cleanup').waitFor()
    await snap(window, info, '44-record-cleanup-confirm')
  })
})

// ---------------------------------------------------------------------------
// 23 钥匙串说明
// ---------------------------------------------------------------------------

/**
 * 把主进程的 safeStorage 换成不碰钥匙串的假货。截图只要说明那一屏，
 * 万一哪条路真去加解密，也不能在这台电脑上弹出系统的钥匙串框。
 */
async function stubKeychain(app: ElectronApplication): Promise<void> {
  await app.evaluate(({ safeStorage }) => {
    safeStorage.isEncryptionAvailable = () => true
    safeStorage.encryptString = (s: string) => Buffer.from(s)
    safeStorage.decryptString = (b: Buffer) => b.toString()
  })
}

test('45-keychain-save', async ({ window, app }, info) => {
  await stubKeychain(app)
  await window.getByTestId('settings-open').click()
  await window.getByTestId('api-key-input').fill('sk-shots-not-a-real-key')
  const notice = window.getByTestId('keychain-notice')
  await notice.waitFor()
  await notice.scrollIntoViewIfNeeded()
  await snap(window, info, '45-keychain-save')
})

test('46-keychain-use', async ({ window, app, userDataDir }, info) => {
  await stubKeychain(app)
  // "存过 key"只看密文文件在不在；库里没有"这一版访问过钥匙串"的记录 = 刚更新过 app
  writeFileSync(join(userDataDir, 'llm-key.bin'), 'sk-shots-not-a-real-key')
  await open(window)
  await lookUp(window, 'college')
  await window.getByTestId('lookup-ai').click()
  await window.locator('[data-testid="keychain-notice"][data-kind="use"]').waitFor()
  await snap(window, info, '46-keychain-use')
})
