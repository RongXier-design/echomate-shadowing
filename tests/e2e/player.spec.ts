import { existsSync } from 'node:fs'
import {
  clickVideo,
  expect,
  fillUrl,
  loadVideo,
  nativePause,
  nativePlay,
  positionMs,
  seekTo,
  shoot,
  test,
} from './fixtures'

/**
 * 播放器本身的 E2E：加载、普通播放 / 暂停、换视频。跑在假播放器上：离线、确定性、几秒跑完。
 * 假播放器按真实时钟推进，所以"点播放进度真的在走""暂停后真的停住"
 * 这些是被真验证的，只是不依赖 YouTube。
 * 真实 YouTube 播放见 player-live.spec.ts（npm run e2e:live）。
 *
 * ## 播放键和进度条在哪儿
 *
 * **应用自己不画**。播放和进度用的是视频上的 YouTube 原生控件（拖进度、音量、倍速、全屏）。
 * 字幕一就绪就是逐句跟读（shadow.spec.ts，原生控件和跟读怎么配合也在那边）；
 * 字幕还没好时，用户就用原生控件先看一遍。
 *
 * 这一组跑的是假播放器，没有真的原生控件。"用户点了原生的播放 / 暂停、拖了进度条"
 * 用假播放器的测试缝来造（fixtures 的 nativePlay / nativePause / seekTo）——
 * 应用那一侧看到的现象和真实播放器一样：状态变了、位置跳了。
 * 所以这一组里和播放有关的用例都停在"字幕没好"的状态上——
 * 用一份抓不到字幕的替身（`fixtureCaptions: 'none'`）。
 */

const URL = 'https://www.youtube.com/watch?v=UF8uR6Z6KLc'

test('非法链接给出明确提示，人还留在首屏，不会进入播放视图', { tag: '@smoke' }, async ({ window }) => {
  await fillUrl(window, 'https://vimeo.com/12345')
  await window.getByTestId('load-button').click()

  await expect(window.getByTestId('player-error')).toContainText('YouTube')
  await expect(window.getByTestId('play-page')).toHaveAttribute('data-view', 'home')
  // 播放视图没打开：视频区看不见，自然也点不到
  await expect(window.getByTestId('player-stage')).not.toBeVisible()
  // 输入框里的东西还在，改一改就能再试
  await expect(window.getByTestId('url-input')).toHaveValue('https://vimeo.com/12345')
})

test('链接为空时加载按钮不可点，但长相仍是墨色实底（设计稿首屏的输入框就是空的）', async ({ window }) => {
  await expect(window.getByTestId('load-button')).toBeDisabled()
  await expect(window.getByTestId('load-button')).toHaveCSS('opacity', '1')
  await expect(window.getByTestId('load-button')).toHaveCSS('background-color', 'rgb(18, 18, 18)')
  await fillUrl(window, URL)
  await expect(window.getByTestId('load-button')).toBeEnabled()
})

test('粘贴链接后进入播放视图，播放器就绪并带着视频 id', { tag: '@smoke' }, async ({ window }) => {
  await loadVideo(window, URL)

  await expect(window.locator('[data-testid="player-status"]')).toHaveAttribute(
    'data-video-id',
    'UF8uR6Z6KLc',
  )
  await expect(window.getByTestId('player-stage')).toBeVisible()
  await expect(window.getByTestId('home')).not.toBeVisible()
  await expect(window.getByTestId('player-error')).toHaveCount(0)
  // 有了视频，导航里「跟读」才是加粗的当前项（首屏时不加粗，见 topbar.spec）
  await expect(window.getByTestId('tab-play')).toHaveCSS('font-weight', '700')

  const shot = await shoot(window, 'player-ready')
  expect(existsSync(shot)).toBe(true)
})

test.describe('字幕还没好时：用视频上的原生控件看', () => {
  test.use({ fixtureCaptions: 'none' })

  const status = (window: import('@playwright/test').Page) => window.getByTestId('player-status')

  test('应用自己不画播放键、进度条和时间', async ({ window }) => {
    await loadVideo(window, URL)

    await expect(window.getByTestId('play-page')).toHaveAttribute('data-view', 'loading')
    await expect(window.getByTestId('play-toggle')).toHaveCount(0)
    await expect(window.getByTestId('controls')).toHaveCount(0)
    await expect(window.getByTestId('seek')).toHaveCount(0)
    await expect(window.getByTestId('time-current')).toHaveCount(0)
    await expect(window.locator('[data-testid="play-main"] input[type="range"]')).toHaveCount(0)
    // 视频下面什么按钮都没有：字幕没好之前没有跟读控制，播放用的是视频上的控件
    await expect(window.locator('[data-testid="play-main"] button')).toHaveCount(0)
  })

  test('点原生的播放键后进度真的在前进，点暂停后真的停住', async ({ window }) => {
    await loadVideo(window, URL)
    expect(await positionMs(window)).toBe(0)

    await nativePlay(window)
    await expect(status(window)).toHaveAttribute('data-status', 'playing')

    // 等进度越过 1 秒，证明它真的在走而不是状态变了而已
    await expect.poll(() => positionMs(window), { timeout: 5000 }).toBeGreaterThan(1000)

    await nativePause(window)
    await expect(status(window)).toHaveAttribute('data-status', 'paused')

    const atPause = await positionMs(window)
    await window.waitForTimeout(1000)
    // 暂停后不允许再前进（留 300ms 容差给最后一次轮询）
    expect(await positionMs(window)).toBeLessThanOrEqual(atPause + 300)

    const shot = await shoot(window, 'player-native-controls')
    expect(existsSync(shot)).toBe(true)
  })

  test('拖原生进度条：位置跟着走，没有字幕时不影响别的', async ({ window }) => {
    await loadVideo(window, URL)
    await nativePlay(window)
    await seekTo(window, 120_000)

    await expect.poll(() => positionMs(window)).toBeGreaterThanOrEqual(120_000)
    expect(await positionMs(window)).toBeLessThan(123_000)
    await expect(status(window)).toHaveAttribute('data-status', 'playing')
  })

  test('空格键切换播放/暂停', async ({ window }) => {
    await loadVideo(window, URL)

    await window.keyboard.press('Space')
    await expect(status(window)).toHaveAttribute('data-status', 'playing')

    await window.keyboard.press('Space')
    await expect(status(window)).toHaveAttribute('data-status', 'paused')
  })

  /**
   * 用鼠标点过视频之后，快捷键仍然有效。
   *
   * 真实的播放器是一个 iframe，点它之后键盘焦点会进到 iframe 里；
   * 应用会把焦点要回来（PlayPage 里那段）。假播放器的画面也是一个真的 iframe，
   * 所以"焦点被拿走、再要回来"在这里是真的发生了的（clickVideo 等的就是这个）。
   * 跟读状态下的同一件事见 shadow.spec.ts 最后一组。
   */
  test('点过视频画面之后按空格仍然有效', async ({ window }) => {
    await loadVideo(window, URL)
    await clickVideo(window)

    await window.keyboard.press('Space')
    await expect(status(window)).toHaveAttribute('data-status', 'playing')
  })

  /**
   * **有视频时应用确实接管了空格**（下面"首屏不插手"那条的对照组）。
   *
   * 没有这一条，那边的 `[false]` 在"空格处理器整个被删掉"时也成立——
   * 那就变成了只证明"没出事"。
   */
  test('对照：有视频时空格键确实被应用接管', async ({ window }) => {
    await loadVideo(window, URL)
    await clickVideo(window)

    await window.evaluate(() => {
      const seen: boolean[] = []
      ;(globalThis as unknown as { __space: boolean[] }).__space = seen
      // ⚠️ 这里必须写 globalThis：这个文件里的 `window` 是 Playwright 的
      // Page 夹具，在 evaluate 里会把类型指到错的东西上（typecheck 当场报错）
      globalThis.addEventListener('keydown', (e: KeyboardEvent) => {
        if (e.code === 'Space') seen.push(e.defaultPrevented)
      })
    })

    await window.keyboard.press('Space')

    expect(
      await window.evaluate(() => (globalThis as unknown as { __space: boolean[] }).__space),
    ).toEqual([true])
    await expect(status(window)).toHaveAttribute('data-status', 'playing')
  })

  test('链接里的时间戳会被当作起播位置', async ({ window }) => {
    await loadVideo(window, `${URL}&t=1m30s`)
    await expect.poll(() => positionMs(window)).toBe(90_000)
  })

  test('换一个视频会重置进度，不会两个播放器同时跑', async ({ window }) => {
    await loadVideo(window, `${URL}&t=60s`)
    // 位置由 200ms 的轮询写回，所以等它，而不是立刻读一次
    await expect.poll(() => positionMs(window)).toBeGreaterThan(0)

    await loadVideo(window, 'https://youtu.be/jNQXAC9IVRw')

    await expect(window.locator('[data-testid="player-status"]')).toHaveAttribute(
      'data-video-id',
      'jNQXAC9IVRw',
    )
    await expect.poll(() => positionMs(window)).toBe(0)
    await expect(window.getByTestId('fake-player')).toHaveCount(1)
  })
})

test.describe('首屏（没加载视频）时的键盘', () => {
  test('在链接输入框里按空格就是打空格', async ({ window }) => {
    const input = window.getByTestId('url-input')
    await input.click()
    await window.keyboard.type('a b')
    await expect(input).toHaveValue('a b')
  })

  test('没视频时按空格不触发任何动作，应用也不插手这个按键', async ({ window }) => {
    /*
      ⚠️ 先把焦点移出输入框。键盘处理器对输入框是直接放行的
      （在输入框里打空格就该是打空格），而首屏一打开光标就在输入框里——
      焦点留在那儿的话，这条用例无论应用怎么写都会绿：它验的就成了"输入框豁免"，
      而不是"没视频时不动作"。
    */
    await window.getByTestId('hero').click()
    await window.evaluate(() => (document.activeElement as HTMLElement | null)?.blur())
    expect(
      await window.evaluate(() => document.activeElement?.tagName ?? ''),
      '焦点在输入框里，这条用例验不到想验的东西',
    ).not.toMatch(/^(INPUT|TEXTAREA)$/)

    /*
      ⚠️ 光验"状态没变"**验不到这件事**（破坏验证当场抓到的）：
      把处理器里那句 `if (!s.videoId) return` 删掉，外面一点区别都看不出来——
      没视频时走到 `adapter?.play()` 本来就是空操作。
      有区别的地方是 **preventDefault**：带着那道闸时应用在 videoId 这一步
      就返回了，压根不会 preventDefault；闸没了就会。所以再挂一个监听器
      读 `defaultPrevented`——它**晚于**应用那个注册，所以跑在它后面。
    */
    await window.evaluate(() => {
      const seen: boolean[] = []
      ;(globalThis as unknown as { __space: boolean[] }).__space = seen
      globalThis.addEventListener('keydown', (e: KeyboardEvent) => {
        if (e.code === 'Space') seen.push(e.defaultPrevented)
      })
    })

    await window.keyboard.press('Space')

    expect(
      await window.evaluate(() => (globalThis as unknown as { __space: boolean[] }).__space),
      '没视频时应用不该插手空格键（它 preventDefault 了，说明那道闸没拦住）',
    ).toEqual([false])

    // 外在表现同样不许变
    await expect(window.getByTestId('play-page')).toHaveAttribute('data-view', 'home')
    await expect(window.getByTestId('player-status')).toHaveAttribute('data-status', 'idle')
  })
})
