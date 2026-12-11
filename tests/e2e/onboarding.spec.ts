import { resolve } from 'node:path'
import { _electron, type ElectronApplication, type Page } from '@playwright/test'
import {
  CAPTIONS_FIXTURE,
  expect,
  installFakeMic,
  micCalls,
  readDb,
  seekTo,
  test,
} from './fixtures'

/**
 * 首次启动引导（设计稿 Onb1 / Onb2 / Onb2ok / Onb2no / Guide1～5 / GuideNoMic）。
 *
 * 别的用例都把引导当作"已经走完"（fixtures 默认 `onboarded: true`）。这里反过来：
 * 每条都是一个真正第一次启动的应用，窗口一出来就是引导第 1 屏。
 *
 * ⚠️ 麦克风：点「允许使用麦克风」之前**必须**先 `installFakeMic`——不装的话走的是真实的
 * getUserMedia，会在跑测试的这台电脑上弹出系统授权框。
 */

const ROOT = resolve(import.meta.dirname, '../..')
/** 引导用来上手的示例视频（见 src/onboarding/store.ts） */
const SAMPLE = 'RcGyVTAoXEU'

const cover = (w: Page) => w.getByTestId('onboarding')
const banner = (w: Page) => w.getByTestId('guide-banner')
const bar = (w: Page) => w.getByTestId('shadow-bar')

/** 库里记没记"引导已完成" */
const doneInDb = (userDataDir: string): boolean =>
  readDb(
    userDataDir,
    (db) => db.prepare("SELECT 1 FROM settings WHERE key = 'onboarding.doneAt'").get() !== undefined,
  )

/** 走过介绍两屏、进到上手引导的第一步。mic 决定第 2 屏怎么过 */
async function enterGuide(w: Page, mic: 'granted' | 'denied' | 'later'): Promise<void> {
  await expect(cover(w)).toHaveAttribute('data-screen', 'intro')
  await w.getByTestId('onboarding-next').click()
  await expect(cover(w)).toHaveAttribute('data-screen', 'mic')
  if (mic === 'later') {
    await w.getByTestId('onboarding-mic-later').click()
  } else {
    await installFakeMic(w, mic === 'granted' ? 'tone' : 'denied')
    await w.getByTestId('onboarding-mic-allow').click()
    await expect(cover(w)).toHaveAttribute('data-screen', mic === 'granted' ? 'mic-ok' : 'mic-no')
    await w.getByTestId('onboarding-next').click()
  }
  await expect(cover(w)).toHaveCount(0)
  await expect(banner(w)).toHaveAttribute('data-step', 'listen')
}

/** 把正在播的第 1 句快进到句尾，等它自己停下 */
async function finishFirstSentence(w: Page): Promise<void> {
  const end = Number(await w.getByTestId('sentence').first().getAttribute('data-end-ms'))
  await seekTo(w, end - 500)
  await expect(bar(w)).toHaveAttribute('data-paused', 'true', { timeout: 8000 })
}

/** 用同一个 userData 再起一次应用，**不带** `SHADOW_ONBOARDED`：出不出引导只看库 */
async function relaunch(userDataDir: string): Promise<ElectronApplication> {
  const env: Record<string, string> = {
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
  }
  delete env.SHADOW_ONBOARDED
  return _electron.launch({ args: [ROOT], cwd: ROOT, env })
}

test.describe('已经走完引导的应用（其余所有用例的默认状态）', () => {
  test('不出引导，直接是首屏', async ({ window }) => {
    await expect(window.getByTestId('url-input')).toBeVisible()
    await expect(cover(window)).toHaveCount(0)
    await expect(window.getByTestId('topbar')).not.toHaveAttribute('inert')
  })
})

test.describe('第一次启动', () => {
  test.use({ onboarded: false })

  test('窗口一出来就是第 1 屏：标题、插图、三步、主要按钮', async ({ window, userDataDir }) => {
    await expect(cover(window)).toHaveAttribute('data-screen', 'intro')
    await expect(window.getByTestId('onboarding-step')).toHaveText('第 1 步，共 3 步')
    await expect(cover(window).locator('h1')).toHaveText('听一句，读一句，再和原声对比')
    await expect(cover(window).locator('.ob-step-item')).toHaveCount(3)
    await expect(window.getByTestId('onboarding-next')).toHaveText('下一步')

    // 插图真的加载出来了（打包路径错了的话 naturalWidth 是 0），而且带着说明文字
    const art = window.getByTestId('onboarding-art')
    await expect.poll(() => art.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBe(1600)
    expect(await art.getAttribute('alt')).toContain('原声波形')
    const box = (await art.boundingBox())!
    expect(box.width).toBeLessThanOrEqual(720)
    expect(Math.round(box.width / box.height)).toBe(2)

    // 还没走完：库里没有记
    expect(doneInDb(userDataDir)).toBe(false)
  })

  test('介绍盖着的时候，底下的应用点不到、键也不收', async ({ window }) => {
    await expect(cover(window)).toBeVisible()
    await expect(window.locator('.app')).toHaveAttribute('inert', '')

    // 示例视频已经在下面加载好了：空格不许让它播起来
    await expect(window.getByTestId('onboarding-tool')).toHaveAttribute('data-state', 'ready')
    await window.keyboard.press('Space')
    await window.waitForTimeout(500)
    await expect(window.getByTestId('player-status')).not.toHaveAttribute('data-status', 'playing')
    await expect(window.getByTestId('player-status')).toHaveAttribute('data-current-ms', '0')
  })

  test('示例视频从第 1 屏就开始在后台准备，底部那一行跟着变成「已就绪」', async ({ window }) => {
    const tool = window.getByTestId('onboarding-tool')
    await expect(tool).toHaveAttribute('data-state', 'ready')
    await expect(tool).toHaveText('字幕工具已就绪')
    await expect(window.getByTestId('player-status')).toHaveAttribute('data-video-id', SAMPLE)
  })

  test('第 2 屏：点按钮之前不碰麦克风，点了才请求', async ({ window }) => {
    await window.getByTestId('onboarding-next').click()
    await expect(cover(window)).toHaveAttribute('data-screen', 'mic')
    await expect(window.getByTestId('onboarding-step')).toHaveText('第 2 步，共 3 步')
    await expect(cover(window).locator('h1')).toHaveText('录音要用到麦克风')

    await installFakeMic(window)
    // 在这一屏停一会儿：什么都没点，就一次都不该请求
    await window.waitForTimeout(600)
    expect(await micCalls(window)).toBe(0)

    await window.getByTestId('onboarding-mic-allow').click()
    await expect(cover(window)).toHaveAttribute('data-screen', 'mic-ok')
    expect(await micCalls(window)).toBe(1)
  })

  test('允许之后：说明麦克风可以用了，试音的竖条真的在收音', async ({ window }) => {
    await window.getByTestId('onboarding-next').click()
    await installFakeMic(window)
    await window.getByTestId('onboarding-mic-allow').click()

    const state = window.getByTestId('onboarding-mic-state')
    await expect(state).toHaveAttribute('data-mic', 'granted')
    await expect(state).toHaveText('麦克风可以用了')
    await expect(window.getByTestId('onboarding-meter').locator('span')).toHaveCount(13)
    // 假麦克风是一段持续的 440Hz：音量读数必须大于 0，否则竖条只是摆设
    await expect
      .poll(async () => Number(await window.getByTestId('onboarding-meter').getAttribute('data-level')))
      .toBeGreaterThan(0)
    await expect(window.getByTestId('onboarding-next')).toHaveText('下一步：上手试一次')
  })

  test('被拒绝：给出去系统设置的三步，仍然可以不录音继续', async ({ window }) => {
    await window.getByTestId('onboarding-next').click()
    await installFakeMic(window, 'denied')
    await window.getByTestId('onboarding-mic-allow').click()

    await expect(cover(window)).toHaveAttribute('data-screen', 'mic-no')
    const state = window.getByTestId('onboarding-mic-state')
    await expect(state).toHaveAttribute('data-mic', 'denied')
    await expect(state).toHaveText('没有麦克风权限')
    await expect(cover(window).locator('ol li')).toHaveText([
      '打开「系统设置」',
      '进入「隐私与安全性」›「麦克风」',
      '打开 EchoMate 右边的开关',
    ])
    await expect(window.getByTestId('onboarding-next')).toHaveText('先不录音，上手试一次')

    // 「打开系统设置」接到了主进程；离线测试里它被拦下，不会真的把系统设置拉出来
    await window.getByTestId('onboarding-open-settings').click()
    const res = await window.evaluate(() => globalThis.window.api.openMicSettings())
    expect(res.opened).toBe(false)
    expect(res.url).toContain('Privacy_Microphone')
    await expect(cover(window)).toHaveAttribute('data-screen', 'mic-no')
  })

  test('没有麦克风设备：照实说没找到，不让用户去系统设置里找一个不存在的开关', async ({ window }) => {
    await window.getByTestId('onboarding-next').click()
    await installFakeMic(window, 'missing')
    await window.getByTestId('onboarding-mic-allow').click()

    await expect(window.getByTestId('onboarding-mic-state')).toHaveAttribute('data-mic', 'missing')
    await expect(window.getByTestId('onboarding-mic-state')).toHaveText('没找到可用的麦克风')
    await expect(window.getByTestId('onboarding-open-settings')).toHaveCount(0)
    await expect(window.getByTestId('onboarding-next')).toBeEnabled()
  })

  test('「以后再说」：一次都不请求麦克风，上手走没有麦克风的两步', async ({ window }) => {
    await window.getByTestId('onboarding-next').click()
    await installFakeMic(window)
    await window.getByTestId('onboarding-mic-later').click()

    await expect(banner(window)).toHaveAttribute('data-step', 'listen')
    await expect(banner(window)).toHaveAttribute('data-mic', 'false')
    await expect(window.getByTestId('guide-label')).toHaveText('上手试一次 · 1 / 2')
    expect(await micCalls(window)).toBe(0)
  })

  test('离开「允许之后」那一屏，试音的麦克风就关掉', async ({ window }) => {
    await window.getByTestId('onboarding-next').click()
    await installFakeMic(window)
    await window.evaluate(() => {
      // 记下每条音轨有没有被停掉：音轨不停，系统状态栏的"正在使用麦克风"就一直亮着
      const w = globalThis as unknown as { __tracks: MediaStreamTrack[] }
      w.__tracks = []
      const real = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices)
      navigator.mediaDevices.getUserMedia = async (c) => {
        const stream = await real(c)
        w.__tracks.push(...stream.getTracks())
        return stream
      }
    })
    await window.getByTestId('onboarding-mic-allow').click()
    await expect(cover(window)).toHaveAttribute('data-screen', 'mic-ok')
    const states = () =>
      window.evaluate(() =>
        (globalThis as unknown as { __tracks: MediaStreamTrack[] }).__tracks.map((t) => t.readyState),
      )
    expect(await states()).toEqual(['live'])

    await window.getByTestId('onboarding-next').click()
    await expect(banner(window)).toBeVisible()
    expect(await states()).toEqual(['ended'])
  })
})

test.describe('上手引导：在真实的跟读界面上，每一步等用户真的做了才前进', () => {
  test.use({ onboarded: false })

  test('第一步：只有「播放这一句」亮着，别的按钮和键都不动', async ({ window }) => {
    await enterGuide(window, 'granted')

    // 这是真实的跟读控制，不是另画的一套
    await expect(bar(window)).toHaveAttribute('data-phase', 'waiting')
    await expect(window.getByTestId('shadow-state')).toHaveText('第 1 句 · 准备好了')
    await expect(window.getByTestId('shadow-sub')).toHaveText('先听一遍原声')
    await expect(window.getByTestId('guide-label')).toHaveText('上手试一次 · 1 / 4')
    await expect(window.getByTestId('guide-title')).toHaveText('先听一句。点「播放这一句」，或者按 Space。')

    const play = window.getByTestId('shadow-continue')
    await expect(play).toContainText('播放这一句')
    await expect(play).toHaveClass(/ob-target/)
    await expect(play).not.toHaveAttribute('inert')
    for (const id of ['shadow-prev', 'shadow-repeat', 'shadow-next', 'record-toggle']) {
      await expect(window.getByTestId(id)).toHaveAttribute('inert', '')
      await expect(window.getByTestId(id)).not.toHaveClass(/ob-target/)
    }
    // 引导期间提示行让位给横幅
    await expect(window.getByTestId('shadow-hint')).toHaveCount(0)

    // 不是这一步的键：一个都不收。改键之后的新键（↓ / O）和备用键（R / C）一样锁着
    for (const key of ['Enter', 'ArrowRight', 'ArrowDown', 'KeyR', 'KeyO', 'KeyC', 'KeyL', 'KeyM']) {
      await window.keyboard.press(key)
    }
    await window.waitForTimeout(400)
    await expect(bar(window)).toHaveAttribute('data-phase', 'waiting')
    await expect(bar(window)).toHaveAttribute('data-index', '0')
    await expect(banner(window)).toHaveAttribute('data-step', 'listen')
  })

  /**
   * 第一步视频还没播时，画面正中本来是 YouTube 自己的播放键，新用户会先去看它。
   * 引导里把这块盖上我们自己的封面：写着按 Space，点它和按 Space 是同一件事。
   */
  test('第一步：视频上盖着封面，点它就播第一句；播起来封面就没了，之后不再出现', async ({ window }) => {
    await enterGuide(window, 'granted')
    const cover = window.getByTestId('play-cover')
    await expect(cover).toBeVisible()
    await expect(cover).toContainText('播放第一句')
    await expect(cover).toContainText('Space')

    // 盖住了整个视频外框（包括播放器正中）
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
    await expect(cover).toHaveCount(0)
    await expect(bar(window)).toHaveAttribute('data-index', '0')

    await finishFirstSentence(window)
    await expect(banner(window)).toHaveAttribute('data-step', 'record')
    await expect(cover).toHaveCount(0)
  })

  test('跳过引导之后封面还在，说法换成平时的「播放这一句」', async ({ window }) => {
    await enterGuide(window, 'granted')
    await expect(window.getByTestId('play-cover')).toContainText('播放第一句')
    await window.getByTestId('guide-skip').click()
    await expect(banner(window)).toHaveCount(0)
    await expect(bar(window)).toHaveAttribute('data-phase', 'waiting')
    await expect(window.getByTestId('play-cover')).toContainText('播放这一句')
  })

  test('引导期间顶栏、字幕栏、视频画面都点不到', async ({ window }) => {
    await enterGuide(window, 'granted')
    for (const id of ['topbar', 'player-stage', 'transcript-col']) {
      await expect(window.getByTestId(id)).toHaveAttribute('inert', '')
    }

    // 真的拿鼠标去点「生词本」和某一句的重播位置：页面不换、当前句不变
    const tab = (await window.getByTestId('tab-vocab').boundingBox())!
    await window.mouse.click(tab.x + tab.width / 2, tab.y + tab.height / 2)
    const row = (await window.getByTestId('sentence').nth(2).boundingBox())!
    await window.mouse.dblclick(row.x + 40, row.y + row.height / 2)
    await window.waitForTimeout(400)
    await expect(window.getByTestId('tabs')).toHaveAttribute('data-active', 'play')
    await expect(bar(window)).toHaveAttribute('data-index', '0')
    await expect(bar(window)).toHaveAttribute('data-phase', 'waiting')

    // 「跳过引导」是唯一的例外
    await expect(window.getByTestId('guide-skip')).toBeEnabled()
  })

  test('按了播放不算听完：句子播完停下，才到第二步', async ({ window }) => {
    await enterGuide(window, 'granted')
    await window.keyboard.press('Space')
    await expect(bar(window)).toHaveAttribute('data-phase', 'playing')

    // 正在播：还是第一步，而且没有哪个按钮亮着——再按空格也不会把这一句跳过去
    await expect(banner(window)).toHaveAttribute('data-step', 'listen')
    await expect(window.locator('.ob-target')).toHaveCount(0)
    await expect(window.getByTestId('shadow-continue')).toHaveAttribute('inert', '')
    await window.keyboard.press('Space')
    await window.waitForTimeout(400)
    await expect(bar(window)).toHaveAttribute('data-index', '0')
    await expect(bar(window)).toHaveAttribute('data-phase', 'playing')

    await finishFirstSentence(window)
    await expect(banner(window)).toHaveAttribute('data-step', 'record')
    await expect(window.getByTestId('guide-label')).toHaveText('上手试一次 · 2 / 4')
    await expect(window.getByTestId('shadow-sub')).toHaveText('照着刚才那句读一遍')
  })

  test('听 → 开始录 → 结束录 → 回听 → 完成：每一步都要真的做出来', { tag: '@smoke' }, async ({ window, userDataDir }) => {
    await enterGuide(window, 'granted')
    await window.getByTestId('shadow-continue').click()
    await finishFirstSentence(window)

    // ── 第二步：开始录音。「继续」不是这一步该按的，按空格不许往下走
    await expect(banner(window)).toHaveAttribute('data-step', 'record')
    const rec = window.getByTestId('record-toggle')
    await expect(rec).toHaveClass(/ob-target/)
    await expect(window.getByTestId('shadow-continue')).toHaveAttribute('inert', '')
    await expect(window.getByTestId('shadow-continue')).toHaveAttribute('data-primary', 'false')
    await window.keyboard.press('Space')
    await window.waitForTimeout(400)
    await expect(bar(window)).toHaveAttribute('data-index', '0')
    await expect(bar(window)).toHaveAttribute('data-paused', 'true')
    await expect(banner(window)).toHaveAttribute('data-step', 'record')

    await window.keyboard.press('Enter')
    await expect(bar(window)).toHaveAttribute('data-rec', 'recording')

    // ── 第三步：结束录音
    await expect(banner(window)).toHaveAttribute('data-step', 'stop')
    await expect(window.getByTestId('guide-label')).toHaveText('上手试一次 · 3 / 4')
    await expect(rec).toContainText('结束录音')
    await expect(rec).toHaveClass(/ob-target/)
    // 录一会儿再停，录音才有内容
    await window.waitForTimeout(700)
    await expect(banner(window)).toHaveAttribute('data-step', 'stop')
    await window.keyboard.press('Enter')

    // ── 第四步：回听。录音真的存下了才到这儿
    await expect(banner(window)).toHaveAttribute('data-step', 'review')
    await expect(window.getByTestId('guide-label')).toHaveText('上手试一次 · 4 / 4')
    await expect(bar(window)).toHaveAttribute('data-record-unit', '0')
    await expect(window.getByTestId('record-compare')).toHaveClass(/ob-target/)
    await expect(window.getByTestId('record-listen')).not.toHaveAttribute('inert')
    // 这时候还没回听过：不算完成，库里也没记
    await window.keyboard.press('Space')
    await window.waitForTimeout(400)
    await expect(banner(window)).toHaveAttribute('data-step', 'review')
    expect(doneInDb(userDataDir)).toBe(false)

    await window.keyboard.press('KeyO')
    await expect(bar(window)).toHaveAttribute('data-review', /^compare:/)
    // 回听正在播：还是第四步
    await expect(banner(window)).toHaveAttribute('data-step', 'review')

    // ── 完成：回听播完了
    await expect(banner(window)).toHaveAttribute('data-step', 'finish', { timeout: 30_000 })
    await expect(banner(window)).toContainText('就是这样：听一句，读一句，回放对比。')
    await expect.poll(() => doneInDb(userDataDir)).toBe(true)

    // 到了完成页，界面全部放开
    for (const id of ['topbar', 'transcript-col', 'player-stage', 'shadow-next', 'shadow-continue']) {
      await expect(window.getByTestId(id)).not.toHaveAttribute('inert')
    }
    await expect(window.locator('.ob-target')).toHaveCount(0)

    /*
      完成页的说明条最高，视频被让得最矮。每个新用户都看这一屏：视频要在满宽的深色外框里居中，
      不能缩在左边、右边空出一大块白地，外框和下面那排按钮一样宽。
    */
    const frame = (await window.getByTestId('player-status').boundingBox())!
    const stage = (await window.getByTestId('player-stage').boundingBox())!
    const controls = (await window.getByTestId('shadow-bar').boundingBox())!
    expect(Math.abs(stage.width / stage.height - 16 / 9)).toBeLessThan(0.01)
    expect(Math.round(frame.x)).toBe(Math.round(controls.x))
    expect(Math.round(frame.width)).toBe(Math.round(controls.width))
    expect(Math.abs(stage.x + stage.width / 2 - (frame.x + frame.width / 2))).toBeLessThan(1)
    expect(await window.getByTestId('player-status').evaluate((el) => getComputedStyle(el).backgroundColor)).toBe(
      'rgb(18, 18, 18)',
    )

    // 「接着练这个」：横幅收掉，留在这个视频上，提示行回来
    await window.getByTestId('guide-finish-stay').click()
    await expect(banner(window)).toHaveCount(0)
    await expect(window.getByTestId('shadow-hint')).toBeVisible()
    await expect(window.getByTestId('player-status')).toHaveAttribute('data-video-id', SAMPLE)
  })

  test('回听也可以点「听我的」；完成后「换成我自己的视频」回首屏，光标在链接框里', async ({ window }) => {
    await enterGuide(window, 'granted')
    await window.keyboard.press('Space')
    await finishFirstSentence(window)
    await window.getByTestId('record-toggle').click()
    await expect(banner(window)).toHaveAttribute('data-step', 'stop')
    await window.waitForTimeout(700)
    await window.getByTestId('record-toggle').click()
    await expect(banner(window)).toHaveAttribute('data-step', 'review')

    await window.getByTestId('record-listen').click()
    await expect(banner(window)).toHaveAttribute('data-step', 'finish', { timeout: 30_000 })

    await window.getByTestId('guide-finish-home').click()
    await expect(window.getByTestId('play-page')).toHaveAttribute('data-view', 'home')
    await expect(window.getByTestId('url-input')).toBeFocused()
    await expect(window.getByTestId('url-input')).toHaveValue('')
    // 练过的示例视频留在「最近练过」里
    await expect(window.getByTestId('library-item')).toHaveCount(1)
  })

  test('没有麦克风权限（GuideNoMic）：听完直接"开口读、按空格继续"，录音键是灰的', async ({ window, userDataDir }) => {
    await enterGuide(window, 'denied')
    await expect(window.getByTestId('guide-label')).toHaveText('上手试一次 · 1 / 2')
    await window.keyboard.press('Space')
    await finishFirstSentence(window)

    await expect(banner(window)).toHaveAttribute('data-step', 'speak')
    await expect(window.getByTestId('guide-label')).toHaveText('上手试一次 · 2 / 2')
    await expect(window.getByTestId('guide-title')).toHaveText('轮到你了。开口读一遍，读完按 Space 继续下一句。')
    await expect(window.getByTestId('guide-nomic-note')).toContainText('系统设置 › 隐私与安全性 › 麦克风')
    await expect(window.getByTestId('record-toggle')).toBeDisabled()
    await expect(window.getByTestId('shadow-continue')).toHaveClass(/ob-target/)

    // 回车不收：不会去请求一个已经被拒的权限
    const before = await micCalls(window)
    await window.keyboard.press('Enter')
    await window.waitForTimeout(400)
    expect(await micCalls(window)).toBe(before)
    await expect(banner(window)).toHaveAttribute('data-step', 'speak')
    expect(doneInDb(userDataDir)).toBe(false)

    await window.keyboard.press('Space')
    await expect(banner(window)).toHaveAttribute('data-step', 'finish')
    await expect(bar(window)).toHaveAttribute('data-index', '1')
    await expect.poll(() => doneInDb(userDataDir)).toBe(true)
  })

  test('介绍时允许了、上手按回车时系统却不给麦克风：改走没有麦克风的那条路，不卡住', async ({ window }) => {
    await enterGuide(window, 'granted')
    await window.keyboard.press('Space')
    await finishFirstSentence(window)
    await expect(banner(window)).toHaveAttribute('data-step', 'record')

    await installFakeMic(window, 'denied')
    await window.keyboard.press('Enter')
    await expect(window.getByTestId('mic-error')).toBeVisible()
    await expect(banner(window)).toHaveAttribute('data-step', 'speak')
    await expect(window.getByTestId('guide-label')).toHaveText('上手试一次 · 2 / 2')
    // 开麦失败的报错已经说了去哪儿打开，那一行指引不再重复
    await expect(window.getByTestId('guide-nomic-note')).toHaveCount(0)
  })
})

/**
 * 上手流程的进场动效（设计稿 OnbMotion）。只验"挂上了、用的是哪一个、不拦操作"，不验看起来顺不顺。
 */
test.describe('上手流程的动效', () => {
  test.use({ onboarded: false })

  const anim = (w: Page, sel: string) =>
    w.locator(sel).first().evaluate((el) => {
      const cs = getComputedStyle(el)
      return `${cs.animationName} ${cs.animationDuration} ${cs.animationDelay}`
    })

  test('第一屏：标题、线稿、三步、按钮依次进场；动效没播完按钮也点得动', async ({ window }) => {
    await expect(cover(window)).toHaveAttribute('data-screen', 'intro')
    await expect(window.locator('.ob-main')).toHaveAttribute('data-enter', 'go')
    expect(await anim(window, '.ob-title')).toBe('mo-rise 0.56s 0s')
    expect(await anim(window, '.ob-art')).toBe('mo-draw 1s 0.15s')
    expect(await anim(window, '.ob-step-item:nth-child(1)')).toBe('mo-rise 0.56s 0.6s')
    expect(await anim(window, '.ob-step-item:nth-child(3)')).toBe('mo-rise 0.56s 0.9s')
    expect(await anim(window, '.ob-primary')).toBe('mo-appear 0.56s 1.2s')

    // 不等动效：立刻点「下一步」就翻页
    await window.getByTestId('onboarding-next').click()
    await expect(cover(window)).toHaveAttribute('data-screen', 'mic')
    // 第二屏不带第一屏的进场；它有自己的：三条理由依次浮上来，「允许」外圈扩散两下
    await expect(window.locator('.ob-main')).not.toHaveAttribute('data-enter')
    expect(await anim(window, '.ob-fact:nth-child(1)')).toBe('mo-rise 0.32s 0.14s')
    expect(await anim(window, '.ob-fact:nth-child(3)')).toBe('mo-rise 0.32s 0.28s')
    expect(await anim(window, '.ob-mock .allow')).toBe('ob-pulse 0.9s 0.7s')
    await expect(window.locator('.ob-title')).toHaveCSS('opacity', '1')
  })

  test('「减少动态效果」：时长全是 0，直接到终态', async ({ window }) => {
    await window.emulateMedia({ reducedMotion: 'reduce' })
    expect(await anim(window, '.ob-title')).toBe('mo-rise 0s 0s')
    expect(await anim(window, '.ob-art')).toBe('mo-draw 0s 0s')
    await expect(window.locator('.ob-art')).toHaveCSS('opacity', '1')
  })

  test('试音：第一次真的听到声音，小标题从「说句话试试」换成「听到了」', async ({ window }) => {
    await window.getByTestId('onboarding-next').click()
    await installFakeMic(window)
    await window.getByTestId('onboarding-mic-allow').click()
    const heard = window.getByTestId('onboarding-mic-heard')
    // 假麦克风是一段持续的 440Hz
    await expect(heard).toHaveAttribute('data-heard', 'true')
    await expect(heard).toHaveText('听到了，收音正常')
  })

  test('引导：横幅浮上来，被指的按钮外圈扩散两下；走完时标题分三段依次亮', async ({ window }) => {
    await enterGuide(window, 'later')
    expect(await anim(window, '[data-testid="guide-banner"]')).toBe('mo-rise 0.32s 0s')
    expect(await anim(window, '.ob-target')).toBe('ob-ring 0.9s 0s')
    expect(await window.locator('.ob-target').evaluate((el) => getComputedStyle(el).animationIterationCount)).toBe('2')

    await window.keyboard.press('Space')
    await finishFirstSentence(window)
    await expect(banner(window)).toHaveAttribute('data-step', 'speak')
    await window.keyboard.press('Space')
    await expect(banner(window)).toHaveAttribute('data-step', 'finish')

    const title = window.getByTestId('guide-done-title')
    await expect(title).toHaveText('就是这样：听一句，读一句，回放对比。')
    await expect(title.locator('.ob-lit')).toHaveText(['听一句，', '读一句，', '回放对比。'])
    expect(await anim(window, '[data-testid="guide-done-title"] .ob-lit:nth-of-type(3)')).toBe('mo-swap 0.2s 0.63s')
    await expect(window.getByTestId('guide-finish-stay')).toBeEnabled()
  })
})

test.describe('跳过', () => {
  test.use({ onboarded: false })

  test('「跳过介绍」：直接进首屏，算走完；示例视频不留在「最近练过」里', { tag: '@smoke' }, async ({ window, userDataDir }) => {
    await expect(window.getByTestId('onboarding-tool')).toHaveAttribute('data-state', 'ready')
    await window.getByTestId('onboarding-skip').click()

    await expect(cover(window)).toHaveCount(0)
    await expect(window.getByTestId('play-page')).toHaveAttribute('data-view', 'home')
    await expect(window.locator('.app')).not.toHaveAttribute('inert')
    await expect(window.getByTestId('url-input')).toBeFocused()
    await expect.poll(() => doneInDb(userDataDir)).toBe(true)
    // 用户没练过它，首屏不该列着一个他从没打开过的视频
    await expect(window.getByTestId('library-empty')).toBeVisible()
    await expect(window.getByTestId('library-item')).toHaveCount(0)
  })

  test('「跳过引导」：横幅收掉、界面放开，人留在这个视频上', { tag: '@smoke' }, async ({ window, userDataDir }) => {
    await enterGuide(window, 'granted')
    await window.getByTestId('guide-skip').click()

    await expect(banner(window)).toHaveCount(0)
    await expect(window.getByTestId('topbar')).not.toHaveAttribute('inert')
    await expect(window.getByTestId('shadow-next')).not.toHaveAttribute('inert')
    await expect(window.getByTestId('player-status')).toHaveAttribute('data-video-id', SAMPLE)
    // 跳过之后是平常的跟读控制：文案和按钮名都回到平常的样子
    await expect(window.getByTestId('shadow-state')).toHaveText('第 1 句 · 等你开始')
    await expect(window.getByTestId('shadow-continue')).toContainText('继续')
    await expect(window.getByTestId('shadow-hint')).toBeVisible()
    await expect.poll(() => doneInDb(userDataDir)).toBe(true)

    // 而且真的能用了：→ 跳到下一句
    await window.keyboard.press('ArrowRight')
    await expect(bar(window)).toHaveAttribute('data-index', '1')
  })

  test('介绍里按 Esc：先问一句。选「继续看介绍」哪儿都不去', async ({ window, userDataDir }) => {
    await window.getByTestId('onboarding-next').click()
    await window.keyboard.press('Escape')

    const confirm = window.getByTestId('onboarding-confirm')
    await expect(confirm).toBeVisible()
    await expect(confirm).toContainText('要跳过介绍吗？')
    // 焦点在「继续」上：顺手按回车不会跳过；Tab 只在两个按钮之间走
    await expect(window.getByTestId('onboarding-confirm-stay')).toBeFocused()
    await window.keyboard.press('Tab')
    await expect(window.getByTestId('onboarding-confirm-skip')).toBeFocused()
    await window.keyboard.press('Tab')
    await expect(window.getByTestId('onboarding-confirm-stay')).toBeFocused()
    await expect(cover(window)).toHaveAttribute('inert', '')

    await window.keyboard.press('Enter')
    await expect(confirm).toHaveCount(0)
    await expect(cover(window)).toHaveAttribute('data-screen', 'mic')
    expect(doneInDb(userDataDir)).toBe(false)

    // 再按一次 Esc 打开，再按一次 Esc 也是"不跳了"
    await window.keyboard.press('Escape')
    await expect(confirm).toBeVisible()
    await window.keyboard.press('Escape')
    await expect(confirm).toHaveCount(0)
    await expect(cover(window)).toHaveAttribute('data-screen', 'mic')
  })

  test('上手引导里按 Esc：问过之后才跳过', async ({ window, userDataDir }) => {
    await enterGuide(window, 'granted')
    await window.keyboard.press('Escape')

    const confirm = window.getByTestId('onboarding-confirm')
    await expect(confirm).toContainText('要跳过引导吗？')
    // 确认框开着：引导没有结束，空格也不会让视频播起来
    await expect(banner(window)).toHaveAttribute('data-step', 'listen')
    expect(doneInDb(userDataDir)).toBe(false)

    await window.getByTestId('onboarding-confirm-skip').click()
    await expect(confirm).toHaveCount(0)
    await expect(banner(window)).toHaveCount(0)
    await expect.poll(() => doneInDb(userDataDir)).toBe(true)
    await expect(window.getByTestId('player-status')).toHaveAttribute('data-video-id', SAMPLE)
  })
})

test.describe('只出现一次', () => {
  test.use({ onboarded: false })

  test('没走完就退出：下次启动还在；走完（跳过也算）之后再启动不再出现', async ({ app, window, userDataDir }) => {
    await expect(cover(window)).toHaveAttribute('data-screen', 'intro')
    await window.getByTestId('onboarding-next').click()
    await expect(cover(window)).toHaveAttribute('data-screen', 'mic')
    await app.close()

    // 第二次启动：上次没走完，从第 1 屏重新来
    const second = await relaunch(userDataDir)
    try {
      const w = await second.firstWindow()
      await expect(cover(w)).toHaveAttribute('data-screen', 'intro')
      await w.getByTestId('onboarding-skip').click()
      await expect(cover(w)).toHaveCount(0)
      await expect.poll(() => doneInDb(userDataDir)).toBe(true)
    } finally {
      await second.close()
    }

    // 第三次启动：不再出现，直接是首屏
    const third = await relaunch(userDataDir)
    try {
      const w = await third.firstWindow()
      await expect(w.getByTestId('url-input')).toBeVisible()
      await expect(w.getByTestId('url-input')).toBeFocused()
      await expect(cover(w)).toHaveCount(0)
      await expect(w.locator('.app')).not.toHaveAttribute('inert')
    } finally {
      await third.close()
    }
  })
})

test.describe('示例视频准备不了（没有网、字幕抓不到）', () => {
  // 'none' = 字幕替身一律回"该视频无可用字幕"。测试环境不联网，抓取失败就用它来造
  test.use({ onboarded: false, fixtureCaptions: 'none' })

  test('不卡住用户：介绍照常看完，下一步直接进首屏，不进上手引导', async ({ window, userDataDir }) => {
    const tool = window.getByTestId('onboarding-tool')
    await expect(tool).toHaveAttribute('data-state', 'failed')
    await expect(tool).toHaveText('示例视频现在准备不了，上手引导先跳过')
    // 介绍本身不受影响
    await expect(cover(window)).toHaveAttribute('data-screen', 'intro')

    await window.getByTestId('onboarding-next').click()
    await installFakeMic(window)
    await window.getByTestId('onboarding-mic-allow').click()
    await expect(cover(window)).toHaveAttribute('data-screen', 'mic-ok')
    // 按钮照实说：没有"上手试一次"了
    await expect(window.getByTestId('onboarding-next')).toHaveText('开始使用')
    await window.getByTestId('onboarding-next').click()

    await expect(cover(window)).toHaveCount(0)
    await expect(banner(window)).toHaveCount(0)
    await expect(window.getByTestId('play-page')).toHaveAttribute('data-view', 'home')
    await expect(window.getByTestId('url-input')).toBeFocused()
    await expect(window.locator('.app')).not.toHaveAttribute('inert')
    await expect(window.getByTestId('topbar')).not.toHaveAttribute('inert')
    // 首屏是干净的：没有残留的报错，也没有列着示例视频
    await expect(window.getByTestId('player-error')).toHaveCount(0)
    await expect(window.getByTestId('library-item')).toHaveCount(0)
    await expect.poll(() => doneInDb(userDataDir)).toBe(true)
  })
})

test.describe('字幕来得慢', () => {
  // 示例视频的字幕 2.5 秒后才回来：足够在它到之前点完介绍两屏
  test.use({ onboarded: false, fixtureDelay: `${SAMPLE}=2500` })

  test('介绍看得比字幕快：上手那一步先显示在等什么，字幕到了接着走第一步', async ({ window }) => {
    await expect(window.getByTestId('onboarding-tool')).toHaveAttribute('data-state', 'pending')
    await expect(window.getByTestId('onboarding-tool')).toHaveText('正在准备字幕工具，马上就好')
    await window.getByTestId('onboarding-next').click()
    await window.getByTestId('onboarding-mic-later').click()

    await expect(banner(window)).toHaveAttribute('data-step', 'loading')
    await expect(banner(window)).toContainText('正在准备示例视频的字幕')
    await expect(window.getByTestId('topbar')).toHaveAttribute('inert', '')
    await expect(window.getByTestId('guide-skip')).toBeEnabled()

    await expect(banner(window)).toHaveAttribute('data-step', 'listen', { timeout: 10_000 })
    await expect(window.getByTestId('shadow-continue')).toHaveClass(/ob-target/)
  })
})
