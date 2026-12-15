import { existsSync } from 'node:fs'
import type { Frame, Page } from '@playwright/test'
import { expect, positionMs, replaySentence, shoot, test, fillUrl } from './fixtures'

/**
 * @live —— 真实 YouTube 播放。默认 npm run verify 不跑（慢、要联网、会因别人的故障而红），
 * 用 npm run e2e:live 单独跑。
 *
 * 它验证的是假播放器验证不了的那部分：CSP 是否放行、IFrame API 能否加载、
 * file:// 这个 origin 下 YouTube 播放器能否正常工作。
 */

test.use({ fakePlayer: false })
test.describe.configure({ timeout: 120_000 })

const URL = 'https://www.youtube.com/watch?v=UF8uR6Z6KLc'

/*
  空格在播放页有两个意思：字幕还没好时是普通的播放 / 暂停；字幕好了就进入跟读，空格变成「继续」、不会暂停。
  这条要验的是播放 / 暂停，所以和 player.spec.ts 一样换上抓不到字幕的替身，让应用一直停在「字幕没好」。
  （v2.2 起字幕一好就自动进跟读，之前用默认替身字幕时第二下空格不再暂停，这条就红了。）
*/
test.describe('字幕没好时', () => {
  test.use({ fixtureCaptions: 'none' })

  test('@live 真实 YouTube 视频能加载、播放、暂停', async ({ window }) => {
    const consoleErrors: string[] = []
    window.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text())
    })

    await fillUrl(window, URL)
    await window.getByTestId('load-button').click()

    // 加载真播放器要装脚本、建 iframe、握手，给足时间
    await window
      .locator('[data-testid="player-status"][data-status="ready"]')
      .waitFor({ timeout: 60_000 })

    await expect(window.getByTestId('player-error')).toHaveCount(0)
    // 真的建出了 YouTube 的 iframe，而不是停在占位符
    await expect(window.locator('.stage iframe')).toHaveCount(1)

    /*
      应用自己不画播放键和进度条（用的是视频上的原生控件），所以这里用空格键来播 / 停：
      字幕还没好时空格就是普通的播放 / 暂停，走的是同一个播放器接口。
      位置真的在走，说明和播放器的通信是通的。
      ⚠️ 原生控件本身（点 iframe 里的播放键、拖它的进度条）这里点不到——
      那是 YouTube 的界面，位置和结构都不归我们管，只能真机上手验。
    */
    const status = window.getByTestId('player-status')
    await window.keyboard.press('Space')
    await expect(status).toHaveAttribute('data-status', 'playing', { timeout: 30_000 })
    await expect.poll(() => positionMs(window), { timeout: 30_000 }).toBeGreaterThan(1500)

    await window.keyboard.press('Space')
    await expect(status).toHaveAttribute('data-status', 'paused', { timeout: 15_000 })

    const shot = await shoot(window, 'player-live')
    expect(existsSync(shot)).toBe(true)

    // CSP 拦截会以 console error 的形式出现，很容易被忽略成"看起来能播"
    const csp = consoleErrors.filter((t) => /Content Security Policy|Refused to/i.test(t))
    expect(csp, `CSP 拦截了资源：\n${csp.join('\n')}`).toEqual([])
  })
})

/** YouTube 播放器所在的那个（跨域）iframe */
function youtubeFrame(page: Page): Frame {
  const f = page.frames().find((fr) => /youtube(-nocookie)?\.com\/embed\//.test(fr.url()))
  if (!f) throw new Error('没找到 YouTube 的 iframe')
  return f
}

/**
 * 进 iframe 里看自带字幕的真实状态。
 *
 * ⚠️ 不能在外层用 player.getOption('captions', 'track') 看：那是 iframe 推过来的缓存，
 * 关掉之后它还停在旧值。只有 iframe 里的 movie_player 和 DOM 是真的。
 * CC 键有两套皮：老的 .ytp-subtitles-button，新的（实测 2026-12 的嵌入页）.ytmClosedCaptioningButtonButton。
 */
async function nativeCaptions(page: Page): Promise<{ on: boolean; pressed: string | null; text: string }> {
  return youtubeFrame(page).evaluate(() => {
    const p = document.getElementById('movie_player') as unknown as {
      getOption?: (m: string, o: string) => { languageCode?: string } | undefined
    } | null
    const btn = document.querySelector('.ytp-subtitles-button, .ytmClosedCaptioningButtonButton')
    const segs = [...document.querySelectorAll('.ytp-caption-segment')]
    return {
      on: Boolean(p?.getOption?.('captions', 'track')?.languageCode),
      pressed: btn?.getAttribute('aria-pressed') ?? null,
      text: segs.map((s) => (s as HTMLElement).innerText).join(' ').trim(),
    }
  })
}

/**
 * iframe 里记着的"上次字幕开着没有"（yt-player-caption-persistence 的 data 字段，'true' / 'false'）。
 * 用来确认每一步开始时处在哪种状态，否则"用户在一个字幕本来就关着的视频上点 CC"这种路径根本说不清走没走到。
 */
async function captionMemory(page: Page): Promise<string | null> {
  return youtubeFrame(page).evaluate(() => {
    const raw = localStorage.getItem('yt-player-caption-persistence')
    return raw ? String((JSON.parse(raw) as { data?: unknown }).data) : null
  })
}

/** 在 iframe 里点一下 CC 键——就是用户自己点的那一下 */
async function clickNativeCC(page: Page): Promise<void> {
  await youtubeFrame(page).evaluate(() => {
    const btn = document.querySelector('.ytp-subtitles-button, .ytmClosedCaptioningButtonButton')
    if (!btn) throw new Error('没找到 CC 键')
    ;(btn as HTMLElement).click()
  })
}

/** 播到 ms 之后为止，一路上每 300ms 看一次自带字幕，返回所有采样 */
async function sampleUntil(page: Page, ms: number) {
  const samples: { at: number; on: boolean; pressed: string | null; text: string }[] = []
  const deadline = Date.now() + 40_000
  for (;;) {
    const at = await positionMs(page)
    samples.push({ at, ...(await nativeCaptions(page)) })
    if (at > ms) return samples
    if (Date.now() > deadline) throw new Error(`40 秒内没播到 ${ms}ms：${JSON.stringify(samples.slice(-3))}`)
    await page.waitForTimeout(300)
  }
}

/*
  YouTube 自带字幕默认关掉（应用右边有自己的字幕栏，画面上再叠一层会把遮盖的词露出来）。

  "会自动开字幕"的状态不用特意造：嵌入播放器第一次播放就把 yt-player-caption-persistence
  记成 true（实测全新 profile 也是），之后每个视频都自动开——用户报的就是这个。

  "换视频"这里都是重开同一个 URL：应用换视频总是整个重建播放器（store/player.ts），
  对字幕来说和换成别的视频走的是同一条路；iframe 里的记忆跨播放器保留，这才是要验的。

  替身字幕（Stanford）第一段话从 7.5s 开始，所以一路看到 9.5s：
  字幕要是开着，这时画面上一定已经有字了（"用户点 CC"那几步就是对照）。
*/
test('@live YouTube 自带字幕默认关；用户自己点 CC 打开后不跟他抢', async ({ window }) => {
  test.setTimeout(240_000)
  const status = window.getByTestId('player-status')

  async function openAndPlay() {
    await fillUrl(window, URL)
    await window.getByTestId('load-button').click()
    await window
      .locator('[data-testid="player-status"][data-status="ready"]')
      .waitFor({ timeout: 60_000 })
    await window.keyboard.press('Space')
    await expect(status).toHaveAttribute('data-status', 'playing', { timeout: 30_000 })
  }

  function expectAllOff(samples: Awaited<ReturnType<typeof sampleUntil>>, when: string) {
    const bad = samples.filter((s) => s.on || s.pressed === 'true' || s.text !== '')
    expect(bad, `${when}：自带字幕开着\n${JSON.stringify(bad.slice(0, 3))}`).toEqual([])
  }

  /** 用户点 CC 打开，之后重播、继续播都不能被我们关掉，而且画面上真的出字了 */
  async function userTurnsOnAndKeeps(when: string) {
    await clickNativeCC(window)
    await expect.poll(async () => (await nativeCaptions(window)).on).toBe(true)
    await replaySentence(window, 0)
    await expect(status).toHaveAttribute('data-status', 'playing', { timeout: 15_000 })
    const userOn = await sampleUntil(window, 9500)
    const turnedOff = userOn.filter((s) => !s.on || s.pressed === 'false')
    expect(turnedOff, `${when}：用户开的字幕被关掉了\n${JSON.stringify(turnedOff.slice(0, 3))}`).toEqual([])
    // 对照：同一段时间里字幕开着的话，画面上确实有字——别处"没有字"的断言才有分量
    expect(userOn.some((s) => s.text !== '')).toBe(true)
  }

  // 1. 打开视频播放：一路上画面上都没有自带字幕
  await openAndPlay()
  expectAllOff(await sampleUntil(window, 9500), '第一次打开')

  // 2. 从句首重播（seek + play）：还是关的
  await replaySentence(window, 0)
  await expect(status).toHaveAttribute('data-status', 'playing', { timeout: 15_000 })
  expectAllOff(await sampleUntil(window, 9500), '从句首重播')

  // 3. 在我们关过字幕的这个视频上，用户自己点 CC 打开：不跟他抢
  await userTurnsOnAndKeeps('关过之后用户点 CC')

  // 4. 换一次视频（iframe 记住的是"字幕开着"）：又默认关了，记忆也被改回 false
  await openAndPlay()
  expectAllOff(await sampleUntil(window, 9500), '用户开过 CC 之后再打开视频')
  expect(await captionMemory(window)).toBe('false')

  /*
    5. 再换一次视频：这回 iframe 记住的是"关着"，开播时字幕本来就不开。
    这是最容易抢用户的路径——要是 YouTube 等用户点 CC 才加载字幕模块，
    那一刻 turnOffCaptions 还没对这个视频关过，会把用户第一次点开的字幕关回去。
  */
  await openAndPlay()
  expect(await captionMemory(window)).toBe('false')
  expectAllOff(await sampleUntil(window, 3000), '记忆为关时打开视频')
  await userTurnsOnAndKeeps('记忆为关的视频上用户第一次点 CC')
})
