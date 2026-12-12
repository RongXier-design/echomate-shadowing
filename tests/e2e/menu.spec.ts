import type { ElectronApplication, Page } from '@playwright/test'
import { expect, goHome, installFakeMic, loadVideo, openPlayOptions, playToEndOf, readDb, seekTo, setPlayOption, test } from './fixtures'

/**
 * 菜单栏（electron/main/menu.ts）：中文的五个菜单、「设置…」（⌘,）、「重新看一遍上手引导」。
 *
 * ⚠️ 测试窗口是藏起来的（不显示、不进 Dock），真实的 ⌘, 走的是 macOS 的菜单快捷键，
 * 发不到一个从没显示过的窗口上；Playwright 的按键又是直接投给网页的，绕过了菜单。
 * 所以这里一律在主进程里调菜单项的 click——和用户点菜单 / 按 ⌘, 走的是同一个回调。
 * ⌘, 绑没绑上由单测看模板（tests/unit/menu.test.ts），这里再从真实菜单上读一遍 accelerator。
 */

const URL = 'https://www.youtube.com/watch?v=UF8uR6Z6KLc'
const VIDEO = 'UF8uR6Z6KLc'
/** 引导的示例视频（src/onboarding/store.ts） */
const SAMPLE = 'RcGyVTAoXEU'

/** 点一下菜单项（按 id 找） */
async function clickMenu(app: ElectronApplication, id: 'settings' | 'replay-onboarding'): Promise<void> {
  await app.evaluate(({ Menu }, itemId) => {
    const item = Menu.getApplicationMenu()?.getMenuItemById(itemId)
    if (!item) throw new Error(`菜单里没有 ${itemId}`)
    item.click()
  }, id)
}

/**
 * 系统那一侧的麦克风权限换成指定值。不换的话读的是跑测试这台电脑的真实设置，
 * 结果因机器而异（给过权限的机器上还会去开真的麦克风）。
 */
async function setMicAccess(app: ElectronApplication, value: 'granted' | 'not-determined'): Promise<void> {
  await app.evaluate(({ ipcMain }, v) => {
    ipcMain.removeHandler('system:micAccess')
    ipcMain.handle('system:micAccess', () => v)
  }, value)
}

const settingsPanel = (w: Page) => w.getByTestId('settings-panel')
const cover = (w: Page) => w.getByTestId('onboarding')
const banner = (w: Page) => w.getByTestId('guide-banner')
const bar = (w: Page) => w.getByTestId('shadow-bar')
const timer = (w: Page) => w.getByTestId('study-timer')

function card(term: string) {
  return {
    term,
    kind: 'word' as const,
    context: null,
    videoId: null,
    pronunciation: { ipa: null, audioUrl: null, source: null },
    senses: [],
    expressions: [],
    sentence: null,
    ai: null,
    explain: null,
    createdAt: Date.now(),
  }
}

const vocabCount = (dir: string) =>
  readDb(dir, (db) => (db.prepare('SELECT COUNT(*) AS n FROM vocab_items').get() as { n: number }).n)
const studyMs = (dir: string) =>
  readDb(dir, (db) => (db.prepare('SELECT COALESCE(SUM(ms), 0) AS ms FROM study_days').get() as { ms: number }).ms)
const hasVideo = (dir: string, id: string) =>
  readDb(dir, (db) => db.prepare('SELECT 1 FROM videos WHERE video_id = ?').get(id) !== undefined)
/** 某个视频某一句的录音，用来认出"还是不是原来那一条" */
const recordingRow = (dir: string, id: string, unit: number) =>
  readDb(dir, (db) =>
    db
      .prepare('SELECT file, bytes, duration_ms AS ms, created_at AS at FROM recordings WHERE video_id = ? AND unit_index = ?')
      .get(id, unit) as { file: string; bytes: number; ms: number; at: number } | undefined,
  )
const recordingUnits = (dir: string, id: string) =>
  readDb(dir, (db) =>
    (db.prepare('SELECT unit_index AS i FROM recordings WHERE video_id = ? ORDER BY unit_index').all(id) as Array<{
      i: number
    }>).map((r) => r.i),
  )

test('菜单栏是中文的五个菜单，设置… 绑在 ⌘, 上；开发版带开发者工具', async ({ app, window }) => {
  // 菜单跟着窗口装：等界面出来再读，否则读到的是 Electron 自带的那份英文默认菜单
  await expect(window.getByTestId('topbar')).toBeVisible()
  const menu = await app.evaluate(({ Menu }) =>
    Menu.getApplicationMenu()!.items.map((m) => ({
      label: m.label,
      items: m.submenu!.items.map((i) => (i.type === 'separator' ? '—' : i.label)),
    })),
  )
  expect(menu).toEqual([
    {
      label: 'EchoMate',
      items: ['关于 EchoMate', '—', '设置…', '登录 YouTube…', '—', '隐藏 EchoMate', '隐藏其他', '全部显示', '—', '退出 EchoMate'],
    },
    { label: '编辑', items: ['撤销', '重做', '—', '剪切', '拷贝', '粘贴', '全选'] },
    // 测试跑的是没打包的应用：显示菜单里有开发用的三项
    { label: '显示', items: ['进入全屏', '—', '重新加载', '强制重新加载', '开发者工具'] },
    { label: '窗口', items: ['最小化', '缩放', '—', '关闭窗口'] },
    { label: '帮助', items: ['重新看一遍上手引导'] },
  ])

  const accel = await app.evaluate(({ Menu }) => Menu.getApplicationMenu()!.getMenuItemById('settings')!.accelerator)
  expect(accel).toBe('CommandOrControl+,')
})

test('设置…：打开设置浮层；已经开着时再点一次，还是那一个，不关也不多开', { tag: '@smoke' }, async ({ app, window }) => {
  await expect(settingsPanel(window)).toHaveCount(0)
  await clickMenu(app, 'settings')
  await expect(settingsPanel(window)).toBeVisible()
  await expect(window.getByTestId('settings-open')).toHaveAttribute('data-open', 'true')

  await clickMenu(app, 'settings')
  await window.waitForTimeout(300)
  await expect(settingsPanel(window)).toHaveCount(1)
  await expect(settingsPanel(window)).toBeVisible()

  // 关掉之后菜单照样能再打开
  await window.keyboard.press('Escape')
  await expect(settingsPanel(window)).toHaveCount(0)
  await clickMenu(app, 'settings')
  await expect(settingsPanel(window)).toBeVisible()
})

test('删视频的确认框开着：顶栏按钮点不到，菜单也不开设置、不重看引导', async ({ app, window }) => {
  await loadVideo(window, URL)
  await goHome(window)
  await window.getByTestId('library-remove').first().click()
  await expect(window.getByTestId('library-confirm')).toBeVisible()

  await clickMenu(app, 'settings')
  await clickMenu(app, 'replay-onboarding')
  await window.waitForTimeout(400)
  await expect(settingsPanel(window)).toHaveCount(0)
  await expect(cover(window)).toHaveCount(0)
  await expect(window.getByTestId('library-confirm')).toBeVisible()
})

test.describe('启动画面还盖着时', () => {
  test.use({ splash: 'stall' })

  test('菜单不开设置；画面收掉之后就能开', async ({ app, window }) => {
    await expect(window.getByTestId('splash')).toBeVisible()
    await clickMenu(app, 'settings')
    await window.waitForTimeout(300)
    await expect(settingsPanel(window)).toHaveCount(0)

    await expect(window.getByTestId('splash')).toHaveCount(0, { timeout: 5000 })
    await clickMenu(app, 'settings')
    await expect(settingsPanel(window)).toBeVisible()
  })
})

test.describe('第一次启动的引导进行中', () => {
  test.use({ onboarded: false })

  test('介绍和上手引导期间，设置… 和重看引导都不响应', async ({ app, window }) => {
    await expect(cover(window)).toHaveAttribute('data-screen', 'intro')
    await clickMenu(app, 'settings')
    await clickMenu(app, 'replay-onboarding')
    await window.getByTestId('onboarding-next').click()
    await expect(cover(window)).toHaveAttribute('data-screen', 'mic')
    await clickMenu(app, 'replay-onboarding')
    await window.waitForTimeout(300)
    // 重看没有把人拽回第 1 屏
    await expect(cover(window)).toHaveAttribute('data-screen', 'mic')
    await expect(settingsPanel(window)).toHaveCount(0)

    await window.getByTestId('onboarding-mic-later').click()
    await expect(banner(window)).toHaveAttribute('data-step', 'listen')
    await clickMenu(app, 'settings')
    await clickMenu(app, 'replay-onboarding')
    await window.waitForTimeout(300)
    await expect(settingsPanel(window)).toHaveCount(0)
    await expect(cover(window)).toHaveCount(0)
    await expect(banner(window)).toHaveAttribute('data-step', 'listen')
  })
})

test.describe('重新看一遍上手引导', () => {
  test('从头走一遍，用示例视频；跳过后回到原来的视频和句子，学习时长、生词、录音都没变', async ({
    app,
    window,
    userDataDir,
  }) => {
    await setMicAccess(app, 'not-determined')
    for (const term of ['alpha', 'bravo']) {
      expect((await window.evaluate((c) => globalThis.window.api.saveVocab(c), card(term))).ok).toBe(true)
    }

    // 原来的样子：在看一个视频，读到第 4 句、停在句末等着；表在走（播放时自动开的）
    await loadVideo(window, URL)
    await playToEndOf(window, 3)
    await expect(timer(window)).toHaveAttribute('data-running', 'true')
    const recBefore = recordingUnits(userDataDir, VIDEO)

    await clickMenu(app, 'replay-onboarding')
    await expect(cover(window)).toHaveAttribute('data-screen', 'intro')
    await expect(window.getByTestId('onboarding-step')).toHaveText('第 1 步，共 3 步')
    await expect(window.getByTestId('player-status')).toHaveAttribute('data-video-id', SAMPLE)
    // 表停了：停的那一下把之前的时间照常记下
    await expect(timer(window)).toHaveAttribute('data-running', 'false')
    const msAtStart = Number(await timer(window).getAttribute('data-today-ms'))
    await expect.poll(() => studyMs(userDataDir)).toBe(msAtStart)

    // 介绍两屏 → 上手：示例视频真的播了一句
    await window.getByTestId('onboarding-next').click()
    await expect(cover(window)).toHaveAttribute('data-screen', 'mic')
    await window.getByTestId('onboarding-mic-later').click()
    await expect(banner(window)).toHaveAttribute('data-step', 'listen')
    await window.keyboard.press('Space')
    await expect(bar(window)).toHaveAttribute('data-phase', 'playing')
    const end = Number(await window.getByTestId('sentence').first().getAttribute('data-end-ms'))
    await seekTo(window, end - 500)
    await expect(banner(window)).toHaveAttribute('data-step', 'speak', { timeout: 8000 })

    // 引导里播的那一句不算学习时长：表一直没开
    await expect(timer(window)).toHaveAttribute('data-running', 'false')
    expect(Number(await timer(window).getAttribute('data-today-ms'))).toBe(msAtStart)

    // 跳过的确认框说的是"回到刚才的地方"，不是"进入首屏"
    await window.keyboard.press('Escape')
    await expect(window.getByTestId('onboarding-confirm')).toContainText('跳过后回到你刚才的地方。')
    await window.getByTestId('onboarding-confirm-skip').click()

    // 回到原来的视频、原来的那一句，还停在句末等着
    await expect(banner(window)).toHaveCount(0)
    await expect(window.getByTestId('player-status')).toHaveAttribute('data-video-id', VIDEO)
    await expect(bar(window)).toHaveAttribute('data-index', '3')
    await expect(bar(window)).toHaveAttribute('data-paused', 'true')
    await expect(window.getByTestId('tabs')).toHaveAttribute('data-active', 'play')
    // 表照原样接着走
    await expect(timer(window)).toHaveAttribute('data-running', 'true')

    // 用户的数据：生词两条、学习时长只有自己练的那些、原视频的录音一条没动、示例视频没留在库里
    expect(vocabCount(userDataDir)).toBe(2)
    expect(studyMs(userDataDir)).toBeLessThanOrEqual(Number(await timer(window).getAttribute('data-today-ms')))
    expect(recordingUnits(userDataDir, VIDEO)).toEqual(recBefore)
    await expect.poll(() => hasVideo(userDataDir, SAMPLE), { timeout: 5000 }).toBe(false)
    expect(hasVideo(userDataDir, VIDEO)).toBe(true)
  })

  test('引导期间再点一次重看：不响应，不会被拽回第 1 屏', async ({ app, window }) => {
    await setMicAccess(app, 'not-determined')
    await clickMenu(app, 'replay-onboarding')
    await expect(cover(window)).toHaveAttribute('data-screen', 'intro')
    await window.getByTestId('onboarding-next').click()
    await expect(cover(window)).toHaveAttribute('data-screen', 'mic')
    await clickMenu(app, 'replay-onboarding')
    await clickMenu(app, 'settings')
    await window.waitForTimeout(400)
    await expect(cover(window)).toHaveAttribute('data-screen', 'mic')
    await expect(settingsPanel(window)).toHaveCount(0)
  })

  test('麦克风早就给过：第 2 屏直接是「可以用了」；从生词本进来，跳过后回到生词本', async ({ app, window }) => {
    await setMicAccess(app, 'granted')
    await installFakeMic(window)
    await window.getByTestId('tab-vocab').click()
    await expect(window.getByTestId('tabs')).toHaveAttribute('data-active', 'vocab')

    await clickMenu(app, 'replay-onboarding')
    await expect(cover(window)).toHaveAttribute('data-screen', 'intro')
    // 引导在跟读页上走
    await expect(window.getByTestId('tabs')).toHaveAttribute('data-active', 'play')

    await window.getByTestId('onboarding-next').click()
    await expect(cover(window)).toHaveAttribute('data-screen', 'mic-ok')
    await expect(window.getByTestId('onboarding-mic-state')).toHaveText('麦克风可以用了')
    await expect(window.getByTestId('onboarding-mic-allow')).toHaveCount(0)

    await window.getByTestId('onboarding-skip').click()
    await expect(cover(window)).toHaveCount(0)
    await expect(window.getByTestId('tabs')).toHaveAttribute('data-active', 'vocab')
    // 原来没有在看的视频：跟读页回到首屏，而不是留着示例视频
    await expect(window.getByTestId('player-status')).toHaveAttribute('data-video-id', '')
  })

  test('走到完成页：只有一个「回到刚才的地方」；设置开着时点重看，设置先收掉', async ({ app, window }) => {
    await setMicAccess(app, 'not-determined')
    await loadVideo(window, URL)
    await playToEndOf(window, 2)

    await clickMenu(app, 'settings')
    await expect(settingsPanel(window)).toBeVisible()
    await clickMenu(app, 'replay-onboarding')
    await expect(cover(window)).toHaveAttribute('data-screen', 'intro')
    await expect(settingsPanel(window)).toHaveCount(0)

    await window.getByTestId('onboarding-next').click()
    await window.getByTestId('onboarding-mic-later').click()
    await window.keyboard.press('Space')
    const end = Number(await window.getByTestId('sentence').first().getAttribute('data-end-ms'))
    await seekTo(window, end - 500)
    await expect(banner(window)).toHaveAttribute('data-step', 'speak', { timeout: 8000 })
    await window.keyboard.press('Space')
    await expect(banner(window)).toHaveAttribute('data-step', 'finish')
    await expect(window.getByTestId('guide-finish-home')).toHaveCount(0)
    await expect(window.getByTestId('guide-finish-stay')).toHaveCount(0)
    await expect(window.getByTestId('guide-finish-back')).toHaveText('回到刚才的地方')

    await window.getByTestId('guide-finish-back').click()
    await expect(banner(window)).toHaveCount(0)
    await expect(window.getByTestId('player-status')).toHaveAttribute('data-video-id', VIDEO)
    await expect(bar(window)).toHaveAttribute('data-index', '2')
    await expect(bar(window)).toHaveAttribute('data-paused', 'true')
  })

  test('正在录音时点重看：这一句就地结束并存下来', async ({ app, window, userDataDir }) => {
    await setMicAccess(app, 'not-determined')
    await installFakeMic(window)
    await loadVideo(window, URL)
    await playToEndOf(window, 1)
    await window.keyboard.press('Enter')
    await expect(bar(window)).toHaveAttribute('data-rec', 'recording')
    // 让麦克风真的收进来一段声音（音频管线起来要一会儿，录到的是空的就什么都不存）
    await window.waitForTimeout(1500)

    await clickMenu(app, 'replay-onboarding')
    await expect(cover(window)).toHaveAttribute('data-screen', 'intro')
    await expect.poll(() => recordingUnits(userDataDir, VIDEO)).toEqual([1])

    await window.getByTestId('onboarding-skip').click()
    await expect(window.getByTestId('player-status')).toHaveAttribute('data-video-id', VIDEO)
    await expect(bar(window)).toHaveAttribute('data-index', '1')
    await expect(bar(window)).toHaveAttribute('data-rec', 'idle')
    expect(recordingUnits(userDataDir, VIDEO)).toEqual([1])
  })
  /**
   * 引导的「先听一句」要等句末停下才往下走。用户自己关了「每句播完停下」时，
   * 重看要借默认的播放选项（只在内存里），不然会一直卡在第一步；结束后换回用户的那一份，库里也没被改。
   */
  test('关了「每句播完停下」也能走完：引导里句末照样停，结束后还是关着', async ({ app, window, userDataDir }) => {
    await setMicAccess(app, 'not-determined')
    await loadVideo(window, URL)
    await setPlayOption(window, 'opt-pause')
    const savedPause = () =>
      readDb(userDataDir, (db) =>
        (db.prepare("SELECT value FROM settings WHERE key = 'shadow.play.pauseAtEnd'").get() as { value: string } | undefined)
          ?.value,
      )
    await expect.poll(savedPause).toBe('0')

    await clickMenu(app, 'replay-onboarding')
    await expect(cover(window)).toHaveAttribute('data-screen', 'intro')
    await window.getByTestId('onboarding-next').click()
    await window.getByTestId('onboarding-mic-later').click()
    await expect(banner(window)).toHaveAttribute('data-step', 'listen')
    await window.keyboard.press('Space')
    await expect(bar(window)).toHaveAttribute('data-phase', 'playing')
    const end = Number(await window.getByTestId('sentence').first().getAttribute('data-end-ms'))
    await seekTo(window, end - 500)
    // 句末停在第 1 句上，引导走到下一步；没有一句一句往下播
    await expect(banner(window)).toHaveAttribute('data-step', 'speak', { timeout: 8000 })
    await expect(bar(window)).toHaveAttribute('data-index', '0')
    await expect(bar(window)).toHaveAttribute('data-paused', 'true')

    await window.keyboard.press('Escape')
    await window.getByTestId('onboarding-confirm-skip').click()
    await expect(banner(window)).toHaveCount(0)
    await expect(window.getByTestId('player-status')).toHaveAttribute('data-video-id', VIDEO)
    await openPlayOptions(window)
    await expect(window.getByTestId('opt-pause')).toHaveAttribute('data-on', 'false')
    expect(savedPause()).toBe('0')
  })

  /**
   * 示例视频也在「从这些开始」里，用户可能早就在上面录过第 1 句。
   * 引导里录的那一遍只放在内存里，不能把他自己的那条覆盖掉（一句只留一条）。
   */
  test('示例视频的第 1 句早就录过：引导里再录一遍，原来那条一个字节都不变', async ({ app, window, userDataDir }) => {
    await setMicAccess(app, 'granted')
    await installFakeMic(window)
    await loadVideo(window, `https://www.youtube.com/watch?v=${SAMPLE}`)
    await playToEndOf(window, 0)
    await window.keyboard.press('Enter')
    await expect(bar(window)).toHaveAttribute('data-rec', 'recording')
    await window.waitForTimeout(1500)
    await window.keyboard.press('Enter')
    await expect.poll(() => recordingRow(userDataDir, SAMPLE, 0)).toBeTruthy()
    // 存盘是一段一段来的，等它不再变
    await window.waitForTimeout(1200)
    const mine = recordingRow(userDataDir, SAMPLE, 0)!

    await loadVideo(window, URL)
    await clickMenu(app, 'replay-onboarding')
    await expect(cover(window)).toHaveAttribute('data-screen', 'intro')
    await window.getByTestId('onboarding-next').click()
    await expect(cover(window)).toHaveAttribute('data-screen', 'mic-ok')
    await window.getByTestId('onboarding-next').click()
    await expect(banner(window)).toHaveAttribute('data-step', 'listen')
    // 引导里这个视频看起来没录过：回听那一行是灰的
    await expect(window.getByTestId('record-review-row')).toHaveAttribute('data-enabled', 'false')

    await window.keyboard.press('Space')
    const end = Number(await window.getByTestId('sentence').first().getAttribute('data-end-ms'))
    await seekTo(window, end - 500)
    await expect(banner(window)).toHaveAttribute('data-step', 'record', { timeout: 8000 })
    await window.keyboard.press('Enter')
    await expect(banner(window)).toHaveAttribute('data-step', 'stop')
    await window.waitForTimeout(700)
    await window.keyboard.press('Enter')
    // 录下了（在内存里），引导照样走到回听；能真的听到刚录的那一遍
    await expect(banner(window)).toHaveAttribute('data-step', 'review')
    await window.keyboard.press('KeyL')
    await expect(bar(window)).toHaveAttribute('data-review', /^mine:/)

    await window.keyboard.press('Escape')
    await window.getByTestId('onboarding-confirm-skip').click()
    await expect(window.getByTestId('player-status')).toHaveAttribute('data-video-id', VIDEO)
    // 等引导里最后一段该交的都交完（重看收尾时会等一秒）
    await window.waitForTimeout(2000)
    expect(recordingRow(userDataDir, SAMPLE, 0)).toEqual(mine)
    expect(recordingUnits(userDataDir, SAMPLE)).toEqual([0])
  })

  /**
   * 重看的"原处"只在渲染层的内存里。半路关了窗口（macOS 上应用还在，点 Dock 再开一个），
   * 那一趟加进库的示例视频要由主进程在开新窗口时拿掉，不能一直留在「最近练过」里。
   */
  test('半路关了窗口再打开：示例视频不留在「最近练过」里，也不再出引导', async ({ app, window, userDataDir }) => {
    await setMicAccess(app, 'not-determined')
    await loadVideo(window, URL)
    await clickMenu(app, 'replay-onboarding')
    await window.getByTestId('onboarding-next').click()
    await window.getByTestId('onboarding-mic-later').click()
    await expect(banner(window)).toHaveAttribute('data-step', 'listen')
    await expect.poll(() => hasVideo(userDataDir, SAMPLE)).toBe(true)

    const next = app.waitForEvent('window')
    await app.evaluate(({ app: a, BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0].close()
      setTimeout(() => a.emit('activate'), 300)
    })
    const w2 = await next
    await expect(w2.getByTestId('topbar')).toBeVisible()
    await expect(w2.getByTestId('onboarding')).toHaveCount(0)
    await expect(w2.getByTestId('guide-banner')).toHaveCount(0)
    expect(hasVideo(userDataDir, SAMPLE)).toBe(false)
    expect(hasVideo(userDataDir, VIDEO)).toBe(true)
    await expect(w2.getByTestId('library-item')).toHaveCount(1)
  })
})
