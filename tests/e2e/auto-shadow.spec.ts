import type { Page } from '@playwright/test'
import { expect, installFakeMic, loadVideo, playToEndOf, readDb, test } from './fixtures'

/**
 * 自动跟读（v2.3 加回来，设计见 store/player.ts 顶上「自动跟读」一节和 shared/shadow-vad.ts）。
 *
 * 语音检测是假的（fixtures 默认 fakeVad: true，见 src/vad/engine.ts 的 createFakeVad）：
 * 测试从页面上的 `window.__vad` 直接发"开口 / 说完 / 误触发"，其余全走真实路径——
 * 状态机、录音状态、WAV 编码、IPC 落盘、自动续播、界面。
 * 真模型和 wasm 加载不加载得起来（CSP、资源路径）在最后一组单独用真引擎验。
 *
 * 界面上**不另外显示**自动跟读的状态（2026-12-11 定）：开口后复用手动录音的「正在录」，
 * 存下后是「已录下」，然后自动播下一句。所以这里断言的都是用户看得见的那几样。
 */

const URL = 'https://www.youtube.com/watch?v=UF8uR6Z6KLc'
const VIDEO = 'UF8uR6Z6KLc'

const bar = (page: Page) => page.getByTestId('shadow-bar')
const vad = (page: Page) =>
  page.evaluate(() => {
    const v = (globalThis as unknown as { __vad?: { armed: boolean; arms: number } }).__vad
    return v ? { armed: v.armed, arms: v.arms } : null
  })
const speak = (page: Page, what: 'start' | 'misfire') =>
  page.evaluate((w) => {
    const v = (globalThis as unknown as { __vad: { speechStart(): void; misfire(): void } }).__vad
    if (w === 'start') v.speechStart()
    else v.misfire()
  }, what)
const stopSpeaking = (page: Page, seconds = 1.2) =>
  page.evaluate((s) => (globalThis as unknown as { __vad: { speechEnd(s: number): void } }).__vad.speechEnd(s), seconds)

async function open(page: Page) {
  await loadVideo(page, URL)
  await expect(page.locator('[data-testid="transcript"][data-status="ready"]')).toBeVisible()
}

async function turnOn(page: Page) {
  await page.getByTestId('auto-shadow-switch').click()
  await expect(page.getByTestId('auto-shadow-row')).toHaveAttribute('data-vad-status', 'ready')
}

const recordings = (page: Page) =>
  page.evaluate((v) => globalThis.window.api.listRecordings(v), VIDEO)

test.describe('自动跟读那一行', () => {
  test('默认关着：开关在、三个微调变灰按不动；停在句末也不开麦', async ({ window }) => {
    await open(window)
    const row = window.getByTestId('auto-shadow-row')
    await expect(row).toBeVisible()
    await expect(row).toHaveAttribute('data-on', 'false')
    await expect(window.getByTestId('auto-shadow-switch')).toHaveAttribute('aria-checked', 'false')
    for (const k of ['silenceMs', 'speechTimeoutMs', 'sensitivity']) {
      await expect(window.getByTestId(`auto-knob-${k}`)).toHaveAttribute('aria-disabled', 'true')
      await expect(window.getByTestId(`auto-knob-${k}-up`)).toBeDisabled()
      await expect(window.getByTestId(`auto-knob-${k}-down`)).toBeDisabled()
    }
    await expect(window.getByTestId('auto-knob-silenceMs')).toContainText('1.0 秒')
    await expect(window.getByTestId('auto-knob-speechTimeoutMs')).toContainText('8 秒')
    await expect(window.getByTestId('auto-knob-sensitivity')).toContainText('50')

    await playToEndOf(window, 1)
    // 关着时引擎压根不建、不碰麦克风
    expect(await vad(window)).toBeNull()
    await expect(row).toHaveAttribute('data-vad-status', 'off')
    await expect(window.getByTestId('shadow-hint')).toContainText('按 ↩ 开始录音')
  })

  test('开关和微调记住了（落在 v2.1 那几个键上），一开一关整行不长不缩', async ({ window, userDataDir }) => {
    await open(window)
    const row = window.getByTestId('auto-shadow-row')
    const before = await row.boundingBox()
    await turnOn(window)
    expect((await row.boundingBox())!.height).toBe(before!.height)

    await window.getByTestId('auto-knob-silenceMs-up').click()
    await window.getByTestId('auto-knob-silenceMs-up').click()
    await window.getByTestId('auto-knob-speechTimeoutMs-down').click()
    await window.getByTestId('auto-knob-sensitivity-up').click()
    await expect(window.getByTestId('auto-knob-silenceMs')).toContainText('1.2 秒')
    await expect(window.getByTestId('auto-knob-speechTimeoutMs')).toContainText('7 秒')
    await expect(window.getByTestId('auto-knob-sensitivity')).toContainText('60')

    await expect
      .poll(() =>
        readDb(userDataDir, (db) =>
          Object.fromEntries(
            (db.prepare("SELECT key, value FROM settings WHERE key LIKE 'shadow.vad.%'").all() as Array<{
              key: string
              value: string
            }>).map((r) => [r.key, r.value]),
          ),
        ),
      )
      .toEqual({
        'shadow.vad.enabled': '1',
        'shadow.vad.silenceMs': '1200',
        'shadow.vad.speechTimeoutMs': '7000',
        'shadow.vad.sensitivity': '60',
      })

    // 重新读一遍配置（等同重开应用）：还是刚才那样
    await window.evaluate(() => globalThis.window.api.getShadowConfig()).then((c) =>
      expect(c.vad).toEqual({ enabled: true, silenceMs: 1200, speechTimeoutMs: 7000, sensitivity: 60 }),
    )
  })
})

test.describe('一句一句地自动跟读', () => {
  test('停下就开麦等你；开口 → 正在录；读完静下来 → 自动存下并播下一句', async ({ window }) => {
    await open(window)
    await turnOn(window)
    await playToEndOf(window, 1)

    await expect.poll(async () => (await vad(window))?.armed).toBe(true)
    await expect(bar(window)).toHaveAttribute('data-phase', 'turn')
    await expect(window.getByTestId('shadow-hint')).toContainText('开口就开始录')

    await speak(window, 'start')
    // 和手动录音一模一样的「正在录」：红点、计时、音量条、「结束录音」
    await expect(bar(window)).toHaveAttribute('data-phase', 'recording')
    await expect(window.getByTestId('record-live')).toBeVisible()
    await expect(window.getByTestId('record-toggle')).toContainText('结束录音')
    await expect(window.getByTestId('shadow-sub')).toHaveText('读完停一下就继续')
    await expect(window.getByTestId('shadow-hint')).toContainText('会自动保存、播下一句')
    await expect.poll(async () => Number(await window.getByTestId('record-meter').getAttribute('data-level'))).toBeGreaterThan(0)

    await stopSpeaking(window, 1.5)
    // 倒计时里仍是「正在录」
    await expect(bar(window)).toHaveAttribute('data-phase', 'recording')
    // 倒计时（默认 1 秒，扣掉库自己的 0.4 秒）到了：存下、自动播下一句
    await expect(bar(window)).toHaveAttribute('data-index', '2', { timeout: 4000 })
    await expect(bar(window)).toHaveAttribute('data-phase', 'playing')
    expect((await vad(window))?.armed, '播原声的时候麦得关着').toBe(false)

    const saved = await recordings(window)
    expect(saved.map((r) => r.unitIndex)).toEqual([1])
    expect(saved[0].durationMs).toBeGreaterThanOrEqual(1400)

    // 字幕里第 2 句（index 1）句尾出现了小喇叭
    await expect(window.locator('[data-testid="sentence-listen"][data-index="1"]')).toBeVisible()
  })

  test('咳一声（误触发）：没开口时不算；已经读了半句时界面继续是「正在录」', async ({ window }) => {
    await open(window)
    await turnOn(window)
    await playToEndOf(window, 1)
    await expect.poll(async () => (await vad(window))?.armed).toBe(true)

    await speak(window, 'start')
    await speak(window, 'misfire')
    await expect(bar(window)).toHaveAttribute('data-phase', 'turn')

    await speak(window, 'start')
    await stopSpeaking(window, 1)
    await speak(window, 'start')
    await speak(window, 'misfire')
    await expect(bar(window)).toHaveAttribute('data-phase', 'recording')
    await expect(bar(window)).toHaveAttribute('data-index', '2', { timeout: 4000 })
  })

  test('等太久没开口：关麦、停在这一句不动，提示换回手动的说法', async ({ window }) => {
    await open(window)
    await turnOn(window)
    // 等开口调到最短（3 秒）
    for (let i = 0; i < 5; i++) await window.getByTestId('auto-knob-speechTimeoutMs-down').click()
    await expect(window.getByTestId('auto-knob-speechTimeoutMs')).toContainText('3 秒')
    await playToEndOf(window, 1)
    await expect.poll(async () => (await vad(window))?.armed).toBe(true)

    await expect.poll(async () => (await vad(window))?.armed, { timeout: 6000 }).toBe(false)
    await expect(bar(window)).toHaveAttribute('data-index', '1')
    await expect(bar(window)).toHaveAttribute('data-phase', 'turn')
    await expect(window.getByTestId('shadow-hint')).toContainText('按 ↩ 开始录音')
    // 之后再出声也不算（本句不再等）
    await speak(window, 'start')
    await expect(bar(window)).toHaveAttribute('data-phase', 'turn')
  })

  test('录着的时候按 ↩（结束录音）：存下、停在这一句，不自动播下一句', async ({ window }) => {
    await open(window)
    await turnOn(window)
    await playToEndOf(window, 1)
    await expect.poll(async () => (await vad(window))?.armed).toBe(true)
    await speak(window, 'start')
    await expect(bar(window)).toHaveAttribute('data-phase', 'recording')
    await window.waitForTimeout(600)

    await window.keyboard.press('Enter')
    // 说到一半的那段照样交回来存下
    await expect(bar(window)).toHaveAttribute('data-phase', 'done')
    await expect(window.getByTestId('record-done')).toBeVisible()
    await expect(window.getByTestId('record-review-row')).toHaveAttribute('data-enabled', 'true')
    await window.waitForTimeout(1500)
    await expect(bar(window)).toHaveAttribute('data-index', '1')
    expect((await vad(window))?.armed).toBe(false)
    expect((await recordings(window)).map((r) => r.unitIndex)).toEqual([1])
  })

  test('等开口时自己按 ↩：走手动录音（自动跟读让出麦克风），之后照手动的规矩', async ({ window }) => {
    await open(window)
    await turnOn(window)
    await installFakeMic(window)
    await playToEndOf(window, 1)
    await expect.poll(async () => (await vad(window))?.armed).toBe(true)

    await window.keyboard.press('Enter')
    await expect(bar(window)).toHaveAttribute('data-phase', 'recording')
    expect((await vad(window))?.armed, '自动跟读该让出麦克风').toBe(false)
    // 手动录音不会自动停，提示还是手动那句
    await expect(window.getByTestId('shadow-hint')).toContainText('不会自动停')
    await window.waitForTimeout(700)
    await window.keyboard.press('Enter')
    await expect(bar(window)).toHaveAttribute('data-phase', 'done')
    await window.waitForTimeout(1500)
    await expect(bar(window)).toHaveAttribute('data-index', '1')
  })

  test('按 Space 继续也会存下说到一半的那段（离开这一句是保存，不是丢弃）', async ({ window }) => {
    await open(window)
    await turnOn(window)
    await playToEndOf(window, 1)
    await expect.poll(async () => (await vad(window))?.armed).toBe(true)
    await speak(window, 'start')
    await window.waitForTimeout(500)
    await window.keyboard.press('Space')
    await expect(bar(window)).toHaveAttribute('data-index', '2')
    await expect.poll(async () => (await recordings(window)).map((r) => r.unitIndex)).toEqual([1])
  })

  test('停在句末时关掉自动跟读：当场关麦，这一句交还手动', async ({ window }) => {
    await open(window)
    await turnOn(window)
    await playToEndOf(window, 1)
    await expect.poll(async () => (await vad(window))?.armed).toBe(true)
    await window.getByTestId('auto-shadow-switch').click()
    await expect(window.getByTestId('auto-shadow-row')).toHaveAttribute('data-vad-status', 'off')
    expect((await vad(window))?.armed).toBe(false)
    await expect(window.getByTestId('shadow-hint')).toContainText('按 ↩ 开始录音')
  })

  test('麦克风中途出事：退回手动并说清楚；关掉再打开就重试', async ({ window }) => {
    await open(window)
    await turnOn(window)
    await playToEndOf(window, 1)
    await expect.poll(async () => (await vad(window))?.armed).toBe(true)
    await window.evaluate(() =>
      (globalThis as unknown as { __vad: { fail(k: string): void } }).__vad.fail('permission'),
    )
    const note = window.getByTestId('auto-shadow-error')
    await expect(note).toBeVisible()
    await expect(note).toContainText('没有麦克风权限，自动跟读用不了')
    await expect(note).toContainText('读完按 Space 继续')
    await expect(window.getByTestId('auto-shadow-row')).toHaveAttribute('data-vad-status', 'unavailable')

    await window.getByTestId('auto-shadow-switch').click()
    await expect(note).toBeHidden()
    await turnOn(window)
    await expect.poll(async () => (await vad(window))?.armed).toBe(true)
  })
})

test.describe('回听那一行（v2.3：一直在最下面）', () => {
  test('没录音时也在、两个按钮是灰的；按 L / O 什么都不做，不会把自动跟读的这一句收走；录下后变能按', async ({
    window,
  }) => {
    await open(window)
    const row = window.getByTestId('record-review-row')
    // 刚加载完、还没开始：行就在，按钮灰着
    await expect(row).toBeVisible()
    await expect(row).toHaveAttribute('data-enabled', 'false')
    await expect(window.getByTestId('record-listen')).toBeDisabled()
    await expect(window.getByTestId('record-compare')).toBeDisabled()
    const h = (await window.getByTestId('shadow-bar').boundingBox())!.height

    await turnOn(window)
    await playToEndOf(window, 1)
    await expect.poll(async () => (await vad(window))?.armed).toBe(true)
    await window.keyboard.press('KeyL')
    await window.keyboard.press('KeyO')
    // 自动跟读还在听这一句
    await window.waitForTimeout(300)
    expect((await vad(window))?.armed).toBe(true)
    await expect(window.getByTestId('record-audio')).not.toHaveAttribute('src', /blob:/)

    await speak(window, 'start')
    await window.keyboard.press('Enter')
    await expect(row).toHaveAttribute('data-enabled', 'true')
    await expect(window.getByTestId('record-listen')).toBeEnabled()
    // 有没有录音，整块的高度都不跳
    expect((await window.getByTestId('shadow-bar').boundingBox())!.height).toBe(h)
  })
})

test.describe('字幕里的小喇叭', () => {
  test('有录音的句子才有；点它播这一句自己的录音，不跳视频、不换当前句；再点一次是停', async ({ window }) => {
    await open(window)
    await turnOn(window)
    await playToEndOf(window, 1)
    await expect.poll(async () => (await vad(window))?.armed).toBe(true)
    await speak(window, 'start')
    await stopSpeaking(window, 1)
    await expect(bar(window)).toHaveAttribute('data-index', '2', { timeout: 4000 })
    await playToEndOf(window, 2)
    // 停在第 3 句等开口；先把自动跟读关了，免得它替我们翻页
    await window.getByTestId('auto-shadow-switch').click()

    await expect(window.getByTestId('sentence-listen')).toHaveCount(1)
    const icon = window.locator('[data-testid="sentence-listen"][data-index="1"]')
    const pos = await window.getByTestId('player-status').getAttribute('data-current-ms')

    await icon.click()
    await expect(icon).toHaveAttribute('data-playing', 'true')
    await expect(icon).toHaveAttribute('aria-pressed', 'true')
    await expect
      .poll(() => window.getByTestId('record-audio').evaluate((el: HTMLAudioElement) => !el.paused && el.currentSrc.startsWith('blob:')))
      .toBe(true)
    // 跟读状态和播放位置一点没动
    await expect(bar(window)).toHaveAttribute('data-index', '2')
    await expect(bar(window)).toHaveAttribute('data-paused', 'true')
    expect(await window.getByTestId('player-status').getAttribute('data-current-ms')).toBe(pos)
    // 跟读控制那一行的回听不被它带亮
    await expect(bar(window)).toHaveAttribute('data-review', '')

    await icon.click()
    await expect(icon).not.toHaveAttribute('data-playing')
    expect(await window.getByTestId('record-audio').evaluate((el: HTMLAudioElement) => el.paused)).toBe(true)
  })
})

/**
 * 真的语音检测：模型（public/vad/）、AudioWorklet、ort 的 wasm（Vite ?url）在构建产物里
 * 都加载得起来、CSP 放行了 wasm 编译。假麦克风是一段 440Hz 的音，不是人声——
 * 这里不验"认不认得出人声"（Electron 下的假采集恒为静音，那一步只能真机），只验引擎能建起来、能开麦。
 */
test.describe('真的语音检测引擎', () => {
  test.use({ fakeVad: false })

  test('打开自动跟读：模型和 wasm 加载起来（ready），停在句末时开麦不报错', async ({ window }) => {
    const errors: string[] = []
    window.on('console', (m) => {
      if (m.type() === 'error') errors.push(m.text())
    })
    await open(window)
    await installFakeMic(window)
    await window.getByTestId('auto-shadow-switch').click()
    await expect(window.getByTestId('auto-shadow-row')).toHaveAttribute('data-vad-status', 'ready', {
      timeout: 30_000,
    })
    await playToEndOf(window, 1)
    await window.waitForTimeout(1500)
    await expect(window.getByTestId('auto-shadow-row')).toHaveAttribute('data-vad-status', 'ready')
    await expect(window.getByTestId('auto-shadow-error')).toBeHidden()
    expect(errors.filter((e) => /wasm|onnx|Content Security|vad/i.test(e))).toEqual([])
  })
})
