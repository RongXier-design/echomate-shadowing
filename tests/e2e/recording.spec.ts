import { existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import type { Page } from '@playwright/test'
import {
  SCREENSHOT_DIR,
  expect,
  expectNoFocusRing,
  expectReadFromCache,
  expectVisibleFocusRing,
  goHome,
  installFakeMic,
  loadVideo,
  micCalls,
  playToEndOf,
  positionMs,
  readDb,
  replaySentence,
  test,
} from './fixtures'
import type { RecordingEntry, RecordingSaveResponse, RecordingUsage } from '@shared/types'

/**
 * `recording:*` 五条通道的 IPC 契约（v2-M4 §6.4）。
 *
 * 为什么这一组是 E2E 而不是单测：要验的恰恰是**单测验不到的那几层**——
 * preload 到底有没有把这五个方法暴露出去、`ipcMain.handle` 到底有没有注册、
 * 以及**跨进程序列化之后 Uint8Array 还是不是 Uint8Array**。
 * 最后那一条尤其要紧：结构化克隆把它退化成普通对象是**静默**的，
 * 落到磁盘上就是一个点开没声音的垃圾文件。
 * services/recordings.ts 的文件与 SQL 语义由 tests/unit/recordings.test.ts 覆盖。
 *
 * 这一组（IPC 契约、回听、空间上限）**不需要麦克风**：字节是渲染进程自己造的。
 * "按回车真的把声音录下来了"在下面「手动录音」那一组验——那里给页面装一支假麦克风
 * （合成的音频流，见 fixtures 的 installFakeMic），其余全走真实路径。
 *
 * 一次网络都不打。
 */

const VIDEO = 'UF8uR6Z6KLc'

/**
 * 通过真实的 preload 存一句录音。字节由测试给（内容可认），
 * 其余字段给一组有意义的默认值。
 *
 * `patch` 里几个字段故意是 `unknown`：坏入参那条用例要送非法类型进去，
 * 而**那正是这条通道要挡住的东西**——类型只约束我们自己的调用点，
 * 挡不住跨进程边界（见 services/recordings.ts 的注释）。
 */
interface SavePatch {
  videoId?: unknown
  unitIndex?: unknown
  /** 普通数组进页面，页面里再包成 Uint8Array（结构化克隆不传类型化数组的意图） */
  bytes?: number[]
  text?: string
  startMs?: number
  endMs?: number
}

async function save(window: Page, patch: SavePatch = {}): Promise<RecordingSaveResponse> {
  return window.evaluate(async (p: SavePatch) => {
    const input = {
      videoId: 'UF8uR6Z6KLc',
      unitIndex: 0,
      durationMs: 1700,
      startMs: 1000,
      endMs: 3000,
      text: 'hello there',
      segSig: 'v6:500',
      ...p,
      bytes: new Uint8Array(p.bytes ?? [82, 73, 70, 70, 1, 2, 3, 4]),
    }
    return globalThis.window.api.saveRecording(
      input as unknown as Parameters<typeof globalThis.window.api.saveRecording>[0],
    )
  }, patch)
}

const list = (window: Page, videoId = VIDEO): Promise<RecordingEntry[]> =>
  window.evaluate((v) => globalThis.window.api.listRecordings(v), videoId)

const usage = (window: Page): Promise<RecordingUsage> =>
  window.evaluate(() => globalThis.window.api.recordingUsage())

/** 取回字节。IPC 那头给的是 Uint8Array，这里转成普通数组好比对 */
const read = (window: Page, unitIndex = 0, videoId = VIDEO): Promise<number[] | null> =>
  window.evaluate(
    async ([v, i]) => {
      const bytes = await globalThis.window.api.getRecording(v as string, i as number)
      return bytes ? Array.from(bytes) : null
    },
    [videoId, unitIndex] as [string, number],
  )

const recordingsDir = (userDataDir: string) => join(userDataDir, 'recordings')

// ── 回听那几组共用的夹具（§6.1 / §6.3）。放模块级：第 5 步那组也要用 ──

/**
 * 一段能被浏览器解码的真 WAV（16kHz 单声道 440Hz）。空壳字节解不出来。
 *
 * 默认 3 秒而不是零点几秒：太短的话录音在断言跑到之前就播完了、
 * 回听已经退出（src 被收掉、readyState 归 0），用例会以"没播"的样子变红——
 * 而实际上它播完了。时长是这一层的夹具参数，不是产品行为。
 */
function toneWav(ms = 3000): number[] {
  const rate = 16_000
  const n = Math.round((rate * ms) / 1000)
  const bytes: number[] = []
  const push32 = (v: number) => bytes.push(v & 255, (v >> 8) & 255, (v >> 16) & 255, (v >> 24) & 255)
  const push16 = (v: number) => bytes.push(v & 255, (v >> 8) & 255)
  const ascii = (t: string) => [...t].forEach((c) => bytes.push(c.charCodeAt(0)))

  ascii('RIFF'); push32(36 + n * 2); ascii('WAVE')
  ascii('fmt '); push32(16); push16(1); push16(1); push32(rate); push32(rate * 2); push16(2); push16(16)
  ascii('data'); push32(n * 2)
  for (let i = 0; i < n; i += 1) {
    const v = Math.round(Math.sin((2 * Math.PI * 440 * i) / rate) * 8000)
    push16(v < 0 ? v + 0x10000 : v)
  }
  return bytes
}

/**
 * 盯住 `<audio>` 的**整个播放过程**，而不是在某一刻取一次样。
 *
 * 取样是会骗人的：录音播完之后回听会退出、`src` 被收掉、`readyState` 归 0，
 * 于是"真的播过"和"从来没播"在事后看起来一模一样。这里在点击**之前**
 * 挂上监听，记下过程中见过的最大值 —— 那才是"用户真的听到了"的证据。
 */
async function watchAudio(window: Page) {
  await window.evaluate(() => {
    const el = document.querySelector('[data-testid="record-audio"]') as HTMLAudioElement
    const log = {
      playing: false,
      maxReadyState: 0,
      maxCurrentTime: 0,
      duration: -1,
      src: '',
      error: null as string | null,
      ended: false,
    }
    ;(window as unknown as { __audioLog: typeof log }).__audioLog = log

    const snap = () => {
      log.maxReadyState = Math.max(log.maxReadyState, el.readyState)
      log.maxCurrentTime = Math.max(log.maxCurrentTime, el.currentTime)
      if (Number.isFinite(el.duration)) log.duration = el.duration
      if (el.currentSrc || el.getAttribute('src')) log.src = el.currentSrc || el.getAttribute('src') || ''
    }
    el.addEventListener('loadedmetadata', snap)
    el.addEventListener('playing', () => {
      log.playing = true
      snap()
    })
    el.addEventListener('timeupdate', snap)
    el.addEventListener('ended', () => {
      log.ended = true
      snap()
    })
    el.addEventListener('error', () => {
      log.error = `code ${el.error?.code ?? '?'}`
    })
  })
}

const audioLog = (window: Page) =>
  window.evaluate(
    () =>
      (
        window as unknown as {
          __audioLog: {
            playing: boolean
            maxReadyState: number
            maxCurrentTime: number
            duration: number
            src: string
            error: string | null
            ended: boolean
          }
        }
      ).__audioLog,
  )

/** `<audio>` 此刻的状态。只用于"停下来了没有"这类事后断言 */
const audioState = (window: Page) =>
  window.evaluate(() => {
    const el = document.querySelector('[data-testid="record-audio"]') as HTMLAudioElement | null
    if (!el) return null
    return {
      src: el.currentSrc || el.getAttribute('src') || '',
      readyState: el.readyState,
      paused: el.paused,
      currentTime: el.currentTime,
      duration: Number.isFinite(el.duration) ? el.duration : -1,
    }
  })


test('preload 暴露了五个方法，空库的返回值是空值而不是 null / 抛错', async ({ window }) => {
  const types = await window.evaluate(() => ({
    save: typeof globalThis.window.api.saveRecording,
    get: typeof globalThis.window.api.getRecording,
    list: typeof globalThis.window.api.listRecordings,
    clear: typeof globalThis.window.api.clearRecordings,
    usage: typeof globalThis.window.api.recordingUsage,
  }))
  expect(types).toEqual({
    save: 'function',
    get: 'function',
    list: 'function',
    clear: 'function',
    usage: 'function',
  })

  expect(await list(window)).toEqual([])
  expect(await read(window)).toBeNull()
  // 默认上限 500MB 一起带回来，界面不用再问一次配置
  expect(await usage(window)).toEqual({ bytes: 0, count: 0, maxBytes: 500 * 1024 * 1024 })
})

/**
 * ⚠️ 这条是本组的重点：**字节逐字节往返**。
 *
 * 跨进程把 Uint8Array 退化成 `{0:82,1:73,…}` 是静默的，
 * 而后果是磁盘上一个存得下、列得出、点开没声音的文件。
 */
test('存一句再取回来，字节逐字节相同', async ({ window, userDataDir }) => {
  const bytes = [82, 73, 70, 70, 9, 8, 7, 6, 5, 0, 255]
  const res = await save(window, { unitIndex: 3, bytes })

  expect(res.ok).toBe(true)
  if (res.ok) expect(res.usage).toEqual({ bytes: bytes.length, count: 1, maxBytes: 500 * 1024 * 1024 })

  expect(await read(window, 3)).toEqual(bytes)
  // 文件真的在那儿，而且名字就是约定的那个（§6.4）
  expect(readdirSync(join(recordingsDir(userDataDir), VIDEO))).toEqual(['3.wav'])
})

test('recording:list 的返回形状：句号 + 时长 + 字节 + 录的时候那一句什么样', async ({
  window,
}) => {
  await save(window, { unitIndex: 2, text: 'this is the sentence' })

  const [entry] = await list(window)
  // 一个一个字段地钉类型：跨进程序列化丢字段是静默的，
  // 界面上只表现为"那一句的回听按钮莫名其妙不出现"
  expect(entry.unitIndex).toBe(2)
  expect(entry.durationMs).toBe(1700)
  expect(entry.bytes).toBe(8)
  expect(entry.startMs).toBe(1000)
  expect(entry.endMs).toBe(3000)
  expect(entry.text).toBe('this is the sentence')
  expect(entry.segSig).toBe('v6:500')
  expect(typeof entry.createdAt).toBe('number')
  expect(entry.createdAt).toBeGreaterThan(0)

  // 多出来的字段也要拦住：索引背着音频字节走意味着类型漂了（§6.4：list 不带字节）
  expect(Object.keys(entry).sort()).toEqual(
    ['bytes', 'createdAt', 'durationMs', 'endMs', 'segSig', 'startMs', 'text', 'unitIndex'].sort(),
  )
})

test('每句只保留最新一次：同一句再存一次是覆盖，占用不叠加', async ({ window, userDataDir }) => {
  await save(window, { unitIndex: 1, bytes: [1, 2, 3] })
  await save(window, { unitIndex: 1, bytes: [9, 9, 9, 9, 9, 9, 9] })

  expect(await list(window)).toHaveLength(1)
  expect((await usage(window)).bytes).toBe(7)
  expect(await read(window, 1)).toEqual([9, 9, 9, 9, 9, 9, 9])
  expect(readdirSync(join(recordingsDir(userDataDir), VIDEO))).toEqual(['1.wav'])

  // 落库的索引也只有一行（主键是 videoId + 句号）
  const rows = readDb(userDataDir, (db) =>
    db.prepare('SELECT video_id, unit_index, bytes FROM recordings').all(),
  )
  expect(rows).toEqual([{ video_id: VIDEO, unit_index: 1, bytes: 7 }])
})

/**
 * 坏入参不许把主进程打挂：`ipcMain.handle` 里抛出来的异常会在渲染侧
 * 变成一个没人接的 rejected promise，界面上只表现为"录音有时候就是不工作"。
 */
test('坏入参一律得到 ok:false，而且磁盘上什么都没多', async ({ window, userDataDir }) => {
  const cases: Array<[string, Parameters<typeof save>[1]]> = [
    ['路径穿越', { videoId: '../../escaped' }],
    ['videoId 不是字符串', { videoId: 42 }],
    ['句号是负数', { unitIndex: -1 }],
    ['句号不是数字', { unitIndex: 'first' }],
    ['没有字节', { bytes: [] }],
  ]

  for (const [name, patch] of cases) {
    const res = await save(window, patch)
    expect(res.ok, `${name} 应该被拒`).toBe(false)
    if (!res.ok) expect(res.reason).toBe('bad-input')
  }

  expect(existsSync(recordingsDir(userDataDir))).toBe(false)
  expect((await usage(window)).count).toBe(0)
})

test('删除全部：表清空、目录没了、占用归零，返回删掉的条数', async ({ window, userDataDir }) => {
  await save(window, { unitIndex: 0 })
  await save(window, { unitIndex: 1 })
  await save(window, { videoId: 'NQSjGEYAbJE', unitIndex: 0 })
  expect((await usage(window)).count).toBe(3)

  const res = await window.evaluate(() => globalThis.window.api.clearRecordings())
  expect(res.removed).toBe(3)
  expect(res.usage.bytes).toBe(0)
  expect(res.usage.count).toBe(0)

  expect(await list(window)).toEqual([])
  expect(existsSync(recordingsDir(userDataDir))).toBe(false)
  expect(readDb(userDataDir, (db) => db.prepare('SELECT COUNT(*) n FROM recordings').get())).toEqual(
    { n: 0 },
  )
})

/**
 * 设置里「录音最多占用」那一行（§6.1 / §6.5 / §6.7）。
 *
 * v2.2 去掉了这里的「开启跟读录音」开关：录音改成跟读时按回车手动开始，
 * 任何时候都可以录，不需要先来设置页打开什么。这一组剩下的是上限档位、
 * 占用和删除、隐私说明。
 */
test.describe('设置页 · 录音最多占用', () => {
  const open = async (window: Page) => {
    await window.getByTestId('settings-open').click()
    await expect(window.getByTestId('record-settings')).toBeVisible()
  }

  test('没有开关；上限默认 500MB，占用显示 0', async ({ window }) => {
    await open(window)

    const group = window.getByTestId('record-settings')
    await expect(window.getByTestId('record-enabled')).toHaveCount(0)
    await expect(group).toHaveAttribute('data-max-bytes', String(500 * 1024 * 1024))
    await expect(group).toContainText('已用 0 MB')
    await expect(window.getByTestId('record-usage')).toHaveText('0 MB')
    await expect(window.getByTestId(`record-max-${500 * 1024 * 1024}`)).toHaveAttribute(
      'data-selected',
      'true',
    )
  })

  /**
   * 这一行的说明只有设计稿（Settings.dc.html）那一句：什么时候才录、用了多少、满了怎么办。
   * 「只存在本机、不会上传」那句承诺设计稿放在首次启动的麦克风那一屏（onboarding.spec 验），不在这里重复。
   */
  test('说明只有一句：按了才录、已用多少、满了会提醒；旁边就能一键清理', async ({ window }) => {
    await open(window)

    const desc = window.getByTestId('record-settings').locator('.setting-desc')
    expect((await desc.textContent())?.replace(/\s+/g, ' ').trim()).toBe(
      '录音由你在跟读时按 ↩ 开始和结束。已用 0 MB，满了会提醒你清理。',
    )
    await expect(window.getByTestId('record-privacy')).toHaveCount(0)
    // "怎么删"由同一行里的按钮回答
    await expect(window.getByTestId('record-settings').getByTestId('record-clear')).toHaveText('清理全部录音')
    await expect(window.getByTestId('record-settings')).toContainText('按 ↩ 开始和结束')
  })

  test('档位存得住：关掉再打开设置页还是刚选的那一档', async ({ window }) => {
    await open(window)

    await window.getByTestId(`record-max-${100 * 1024 * 1024}`).click()
    await expect(window.getByTestId('record-settings')).toHaveAttribute(
      'data-max-bytes',
      String(100 * 1024 * 1024),
    )

    await window.getByTestId('settings-close').click()
    await open(window)

    await expect(window.getByTestId(`record-max-${100 * 1024 * 1024}`)).toHaveAttribute(
      'data-selected',
      'true',
    )
  })

  /** 改一下上限只落这一个键（§9 的补丁式写入）；已经没有 shadow.record.enabled 和 shadow.vad.* 了 */
  test('改上限时，库里只多一行 shadow.record.maxBytes', async ({ window, userDataDir }) => {
    await open(window)
    await window.getByTestId(`record-max-${100 * 1024 * 1024}`).click()
    await expect(window.getByTestId('record-settings')).toHaveAttribute(
      'data-max-bytes',
      String(100 * 1024 * 1024),
    )

    const keys = readDb(userDataDir, (db) =>
      (
        db.prepare("SELECT key FROM settings WHERE key LIKE 'shadow.%' ORDER BY key").all() as Array<{
          key: string
        }>
      ).map((r) => r.key),
    )
    expect(keys).toEqual(['shadow.record.maxBytes'])
  })

  test('占用和删除按钮始终显示；删除前先确认，确认后归零', async ({ window, userDataDir }) => {
    await save(window, { unitIndex: 0, bytes: new Array(2048).fill(7) })
    await save(window, { unitIndex: 1, bytes: new Array(1024).fill(7) })

    await open(window)
    // 读回来的占用是真实字节数（3KB → 显示 3 KB）
    await expect(window.getByTestId('record-settings')).toHaveAttribute('data-used-bytes', '3072')
    await expect(window.getByTestId('record-settings')).toHaveAttribute('data-count', '2')

    // 不可恢复的操作：先确认
    await window.getByTestId('record-clear').click()
    // 句数在确认框里说（那一行的说明只写占了多大）
    await expect(window.getByTestId('record-confirm-text')).toContainText('全部 2 句录音')
    await expect(window.getByTestId('record-confirm-text')).toContainText('找不回来')

    // 先点取消：什么都不该少
    await window.getByTestId('record-confirm-cancel').click()
    await expect(window.getByTestId('record-confirm')).toHaveCount(0)
    expect((await usage(window)).count).toBe(2)

    await window.getByTestId('record-clear').click()
    await window.getByTestId('record-confirm-ok').click()

    await expect(window.getByTestId('record-settings')).toHaveAttribute('data-used-bytes', '0')
    await expect(window.getByTestId('record-usage')).toContainText('0 MB')
    expect(existsSync(recordingsDir(userDataDir))).toBe(false)
    // 没东西可删时按钮变灰：点一个什么都不会发生的按钮、再弹一个
    // "要删除全部 0 句吗"，只会让人以为点错了
    await expect(window.getByTestId('record-clear')).toBeDisabled()
  })
})

const URL_A = 'https://www.youtube.com/watch?v=UF8uR6Z6KLc'

const bar = (window: Page) => window.locator('[data-testid="shadow-bar"]')

async function openA(window: Page) {
  await loadVideo(window, URL_A)
  await expect(window.locator('[data-testid="transcript"][data-status="ready"]')).toBeVisible()
}

/**
 * 手动录音（v2.2，设计稿 Shadow 的「轮到你 / 正在录 / 录完了」三个状态）。
 *
 * 录音**完全由用户控制**：轮到用户时按「开始录音」或回车开始，再按一次结束，不会自动停。
 * 没有录音开关——第一次按下时才请求麦克风权限。
 *
 * 麦克风是假的（installFakeMic：一个 440Hz 的合成音频流顶替 getUserMedia），
 * 其余全是真实路径：AudioContext 采样 → 攒 PCM → 编 WAV → IPC 落盘 → 读回来播放。
 * 所以这一组验得到"文件真的在盘上、真的是一段有声音的 WAV"。
 */
test.describe('手动录音', () => {
  /** 加载视频、装上假麦克风、停在第 index 句的句末（轮到用户） */
  async function yourTurn(window: Page, index = 1, mode: 'tone' | 'denied' | 'missing' = 'tone') {
    await openA(window)
    await installFakeMic(window, mode)
    await playToEndOf(window, index)
    await expect(bar(window)).toHaveAttribute('data-phase', 'turn')
  }

  const toggle = (window: Page) => window.getByTestId('record-toggle')

  /** 读盘上那个 WAV：头是不是对的、采样率、有没有声音 */
  function inspectWav(userDataDir: string, unitIndex: number) {
    const file = join(recordingsDir(userDataDir), VIDEO, `${unitIndex}.wav`)
    const buf = readFileSync(file)
    const samples = new Int16Array(buf.buffer, buf.byteOffset + 44, (buf.length - 44) >> 1)
    let peak = 0
    for (const v of samples) peak = Math.max(peak, Math.abs(v))
    return {
      riff: buf.toString('ascii', 0, 4),
      wave: buf.toString('ascii', 8, 12),
      sampleRate: buf.readUInt32LE(24),
      channels: buf.readUInt16LE(22),
      seconds: samples.length / buf.readUInt32LE(24),
      peak,
    }
  }

  test('没在录时什么录音标记都不显示；按钮是「开始录音 ↩」，不碰麦克风', async ({ window }) => {
    await yourTurn(window)

    await expect(window.getByTestId('record-live')).toHaveCount(0)
    await expect(window.getByTestId('record-done')).toHaveCount(0)
    await expect(window.getByTestId('record-full')).toHaveCount(0)
    await expect(bar(window)).toHaveAttribute('data-rec', 'idle')

    await expect(toggle(window)).toBeEnabled()
    expect((await toggle(window).textContent())?.replace(/\s+/g, ' ').trim()).toBe('开始录音 ↩')
    await expect(window.getByTestId('shadow-hint')).toHaveText(
      '想录下来和原声对比，按 ↩ 开始录音。不录也可以，读完按 Space 继续。',
    )
    // 录音键排在「重复本句」和「继续」之间
    expect(
      await bar(window)
        .locator('.ep-shadow-actions button')
        .evaluateAll((els) => els.map((b) => b.getAttribute('data-testid'))),
    ).toEqual(['shadow-prev', 'shadow-repeat', 'record-toggle', 'shadow-continue', 'shadow-next'])

    // 到这一步为止一次麦克风都没要过：权限弹窗只在第一次按下时出现
    expect(await micCalls(window)).toBe(0)
  })

  /** 播放原声期间录进去的会是视频的声音，所以按钮是禁用的，回车也不起作用 */
  test('播放原声期间不能开始录音：按钮禁用，回车也不开麦', async ({ window }) => {
    await openA(window)
    await installFakeMic(window)
    await replaySentence(window, 1)
    await expect(bar(window)).toHaveAttribute('data-phase', 'playing')

    await expect(toggle(window)).toBeDisabled()
    await window.evaluate(() => (document.activeElement as HTMLElement | null)?.blur())
    await window.keyboard.press('Enter')
    await window.waitForTimeout(300)

    await expect(bar(window)).toHaveAttribute('data-rec', 'idle')
    expect(await micCalls(window)).toBe(0)
  })

  test('按回车开始：红色圆点 +「正在录 0:0N」+ 音量条，按钮变成红字红边的「结束录音」', { tag: '@smoke' }, async ({
    window,
  }) => {
    await yourTurn(window)
    await window.keyboard.press('Enter')

    await expect(bar(window)).toHaveAttribute('data-rec', 'recording')
    await expect(bar(window)).toHaveAttribute('data-phase', 'recording')
    expect(await micCalls(window)).toBe(1)

    // 状态：圆点 + 文字 + 音量条，都是红色
    const live = window.getByTestId('record-live')
    await expect(live).toContainText('正在录')
    expect(await live.evaluate((el) => getComputedStyle(el).color)).toBe('rgb(179, 38, 30)')
    expect(
      await live.locator('.ep-rec-dot').evaluate((el) => {
        const cs = getComputedStyle(el)
        return `${cs.backgroundColor} ${cs.borderRadius} ${cs.width}`
      }),
    ).toBe('rgb(179, 38, 30) 50% 10px')

    // 时间真的在走
    await expect(window.getByTestId('record-elapsed')).toHaveText('0:01', { timeout: 5000 })

    // 音量条：六根，而且**真的在收音**（假麦克风一直在响，音量不该是 0）
    const meter = window.getByTestId('record-meter')
    await expect(meter.locator('span')).toHaveCount(6)
    await expect
      .poll(async () => Number(await meter.getAttribute('data-level')))
      .toBeGreaterThan(10)
    const heights = await meter
      .locator('span')
      .evaluateAll((els) => els.map((el) => el.getBoundingClientRect().height))
    expect(Math.max(...heights)).toBeGreaterThan(8)

    // 按钮
    const btn = toggle(window)
    expect((await btn.textContent())?.replace(/\s+/g, ' ').trim()).toBe('结束录音 ↩')
    expect(
      await btn.evaluate((el) => {
        const cs = getComputedStyle(el)
        return `${cs.color} ${cs.borderTopColor}`
      }),
    ).toBe('rgb(179, 38, 30) rgb(179, 38, 30)')

    await expect(window.getByTestId('shadow-sub')).toHaveText('读完按 ↩ 结束')
    await expect(window.getByTestId('shadow-hint')).toHaveText(
      '麦克风开着。读完按 ↩ 结束录音，不会自动停。',
    )
    // 录的时候回听那一行是灰的
    await expect(window.getByTestId('record-review-row')).toHaveAttribute('data-enabled', 'false')

    mkdirSync(SCREENSHOT_DIR, { recursive: true })
    await window.screenshot({ path: join(SCREENSHOT_DIR, 'record-recording.png') })
  })

  /** 按住回车（很多人会当成"按住说话"）不该让麦克风反复开关：按键重复不算数 */
  test('按住回车不放：只开一次麦，一直录着，松开再按一次才结束', async ({ window }) => {
    await yourTurn(window)

    await window.keyboard.down('Enter')
    await expect(bar(window)).toHaveAttribute('data-rec', 'recording')
    // 键已经按下时再 down，发出的是 repeat=true 的 keydown
    for (let i = 0; i < 8; i++) {
      await window.keyboard.down('Enter')
      await window.waitForTimeout(40)
    }
    await window.keyboard.up('Enter')

    await expect(bar(window)).toHaveAttribute('data-rec', 'recording')
    expect(await micCalls(window)).toBe(1)

    await window.keyboard.press('Enter')
    await expect(bar(window)).toHaveAttribute('data-rec', 'idle')
    expect(await micCalls(window)).toBe(1)
  })

  /**
   * 跟读页切走只是隐藏，它的快捷键在看不见时不收键：不在离开时收尾的话，
   * 麦克风一直开着，界面上却没有「正在录」，回车也停不掉。
   */
  for (const where of ['生词本', '复习', '设置'] as const) {
    test(`录着的时候去${where}：录音就地结束并保存，不会一直开着麦`, async ({ window, userDataDir }) => {
      await yourTurn(window)
      await window.keyboard.press('Enter')
      await expect(bar(window)).toHaveAttribute('data-rec', 'recording')
      await window.waitForTimeout(800)

      if (where === '设置') await window.getByTestId('settings-open').click()
      else await window.getByTestId(where === '生词本' ? 'tab-vocab' : 'tab-review').click()

      await expect(bar(window)).toHaveAttribute('data-rec', 'idle')
      // 是保存，不是丢弃：这一句的录音在盘上
      await expect.poll(() => existsSync(join(recordingsDir(userDataDir), VIDEO, '1.wav'))).toBe(true)

      if (where === '设置') await window.keyboard.press('Escape')
      else await window.getByTestId('tab-play').click()
      await expect(bar(window)).toHaveAttribute('data-phase', 'done')
      await expect(bar(window)).toHaveAttribute('data-index', '1')
    })
  }

  /** 不会自动停：一直不出声、一直不按键，它就一直录着 */
  test('不会自动停：等上几秒还在录，句子也没有自己往下走', async ({ window }) => {
    await yourTurn(window)
    await toggle(window).click()
    await expect(bar(window)).toHaveAttribute('data-rec', 'recording')

    await window.waitForTimeout(3500)

    await expect(bar(window)).toHaveAttribute('data-rec', 'recording')
    await expect(bar(window)).toHaveAttribute('data-index', '1')
    await expect(bar(window)).toHaveAttribute('data-paused', 'true')
    await expect(window.getByTestId('record-elapsed')).toHaveText(/0:0[3-9]/)
  })

  test('再按回车结束：绿色对勾 +「已录下 N 秒」，按钮变「重录」，多出「回听」一行；盘上是一段有声音的 WAV', { tag: '@smoke' }, async ({
    window,
    userDataDir,
  }) => {
    await yourTurn(window)
    await window.keyboard.press('Enter')
    await expect(bar(window)).toHaveAttribute('data-rec', 'recording')
    // 机器忙时麦克风真正开始收音会比界面变红晚几百毫秒：多录一会儿，下面「大于 1 秒」才不会卡在边上
    await window.waitForTimeout(2200)
    await window.keyboard.press('Enter')

    await expect(bar(window)).toHaveAttribute('data-rec', 'idle')
    await expect(bar(window)).toHaveAttribute('data-phase', 'done')
    await expect(bar(window)).toHaveAttribute('data-record-unit', '1')

    const done = window.getByTestId('record-done')
    await expect(done).toHaveText(/^\s*已录下 \d\.\d 秒$/)
    const shown = Number(((await done.textContent()) ?? '').match(/[\d.]+/)![0])
    expect(shown).toBeGreaterThan(1)
    expect(shown).toBeLessThan(4)
    expect(await done.evaluate((el) => getComputedStyle(el).color)).toBe('rgb(39, 119, 63)')
    await expect(done.locator('svg')).toHaveAttribute('data-icon', 'check')
    // 回听的两个按钮带实心的播放三角，不是 Lucide 的空心 play
    for (const id of ['record-listen', 'record-compare']) {
      const tri = window.getByTestId(id).locator('svg')
      await expect(tri).toHaveAttribute('data-icon', 'play-solid')
      await expect(tri).toHaveAttribute('fill', 'currentColor')
    }

    expect((await toggle(window).textContent())?.replace(/\s+/g, ' ').trim()).toBe('重录 ↩')
    await expect(window.getByTestId('record-review-row')).toHaveAttribute('data-enabled', 'true')
    await expect(window.getByTestId('record-listen')).toBeEnabled()
    await expect(window.getByTestId('record-compare')).toBeEnabled()
    await expect(window.getByTestId('shadow-sub')).toHaveText('听一下读得怎么样')
    await expect(window.getByTestId('shadow-hint')).toHaveText(
      '满意就按 Space 继续下一句，不满意按 ↩ 重录。',
    )
    // 还停在这一句上，没有自己往下走
    await expect(bar(window)).toHaveAttribute('data-index', '1')
    await expect(bar(window)).toHaveAttribute('data-paused', 'true')

    // 索引：记在这一句名下，带着这一句当时的文本和起止时间
    const entries = await list(window)
    expect(entries.map((e) => e.unitIndex)).toEqual([1])
    const row = window.getByTestId('sentence').nth(1)
    expect(entries[0].text).toBe(((await row.textContent()) ?? '').trim())
    expect(entries[0].startMs).toBe(Number(await row.getAttribute('data-start-ms')))
    expect(Math.abs(entries[0].durationMs / 1000 - shown)).toBeLessThan(0.11)

    // 盘上：真的是一个 16kHz 单声道 WAV，时长对得上，而且**有声音**
    const wav = inspectWav(userDataDir, 1)
    expect(wav.riff + wav.wave).toBe('RIFFWAVE')
    expect(wav.sampleRate).toBe(16_000)
    expect(wav.channels).toBe(1)
    expect(Math.abs(wav.seconds - entries[0].durationMs / 1000)).toBeLessThan(0.1)
    expect(wav.peak, '录下来的是一段静音').toBeGreaterThan(2000)

    await window.screenshot({ path: join(SCREENSHOT_DIR, 'record-done.png') })
  })

  test('录完马上能听：「听我的」播的就是刚录的那一段', async ({ window }) => {
    await yourTurn(window)
    await toggle(window).click()
    await window.waitForTimeout(1200)
    await toggle(window).click()
    await expect(window.getByTestId('record-listen')).toBeEnabled()

    await watchAudio(window)
    await window.keyboard.press('l')

    await expect.poll(async () => (await audioLog(window)).playing, { timeout: 10_000 }).toBe(true)
    const log = await audioLog(window)
    expect(log.error).toBeNull()
    expect(log.src.startsWith('blob:')).toBe(true)
    await expect.poll(async () => (await audioLog(window)).duration).toBeGreaterThan(0.8)
  })

  test('「重录」：再录一遍覆盖掉上一遍，每句只留最新一次', async ({ window, userDataDir }) => {
    await yourTurn(window)
    await toggle(window).click()
    await window.waitForTimeout(2200)
    await toggle(window).click()
    await expect(window.getByTestId('record-done')).toBeVisible()
    const first = (await list(window))[0]
    expect(first.durationMs).toBeGreaterThan(1800)

    // 重录：明显短一些的一遍
    await window.keyboard.press('Enter')
    await expect(bar(window)).toHaveAttribute('data-rec', 'recording')
    // 重录的时候回听那一行变灰（放出来的声音会被录进去）
    await expect(window.getByTestId('record-review-row')).toHaveAttribute('data-enabled', 'false')
    await window.waitForTimeout(700)
    await window.keyboard.press('Enter')

    await expect
      .poll(async () => (await list(window))[0]?.durationMs ?? 0)
      .toBeLessThan(first.durationMs - 500)
    const entries = await list(window)
    expect(entries).toHaveLength(1)
    // 不是把两遍接在一起：盘上那个文件的时长就是第二遍的
    expect(inspectWav(userDataDir, 1).seconds).toBeLessThan(first.durationMs / 1000 - 0.5)
    expect(readdirSync(join(recordingsDir(userDataDir), VIDEO))).toEqual(['1.wav'])
  })

  /** 按「继续」/ 空格时如果正在录：先结束并保存，再继续 */
  test('正在录的时候按空格：先结束并保存这一句，再播下一句', async ({ window }) => {
    await yourTurn(window)
    await window.keyboard.press('Enter')
    await expect(bar(window)).toHaveAttribute('data-rec', 'recording')
    await window.waitForTimeout(1000)

    await window.keyboard.press('Space')

    await expect(bar(window)).toHaveAttribute('data-index', '2')
    await expect(bar(window)).toHaveAttribute('data-rec', 'idle')
    await expect(window.getByTestId('record-live')).toHaveCount(0)
    // 存在**上一句**名下，不是新的这一句
    await expect.poll(async () => (await list(window)).map((e) => e.unitIndex)).toEqual([1])
    expect((await list(window))[0].durationMs).toBeGreaterThan(700)

    // 回到那一句：录音在，能回听
    await playToEndOf(window, 1)
    await expect(window.getByTestId('record-done')).toBeVisible()
  })

  test('正在录的时候点「上一句」或回首屏：录到的那一段照样存下来，麦克风关掉', async ({
    window,
  }) => {
    await yourTurn(window, 2)
    await toggle(window).click()
    await expect(bar(window)).toHaveAttribute('data-rec', 'recording')
    await window.waitForTimeout(800)
    await window.getByTestId('shadow-prev').click()

    await expect(bar(window)).toHaveAttribute('data-index', '1')
    await expect(bar(window)).toHaveAttribute('data-rec', 'idle')
    await expect.poll(async () => (await list(window)).map((e) => e.unitIndex)).toEqual([2])

    await playToEndOf(window, 1)
    await toggle(window).click()
    await expect(bar(window)).toHaveAttribute('data-rec', 'recording')
    await window.waitForTimeout(800)
    await goHome(window)

    await expect.poll(async () => (await list(window)).map((e) => e.unitIndex)).toEqual([1, 2])
  })

  test('录完一句再录下一句：各记各的', async ({ window }) => {
    await yourTurn(window, 0)
    await window.keyboard.press('Enter')
    await window.waitForTimeout(600)
    await window.keyboard.press('Enter')
    await expect(window.getByTestId('record-done')).toBeVisible()

    await playToEndOf(window, 1)
    // 新的一句还没录：回到「开始录音」，没有「已录下」
    await expect(bar(window)).toHaveAttribute('data-phase', 'turn')
    await expect(window.getByTestId('record-done')).toHaveCount(0)
    await window.keyboard.press('Enter')
    await window.waitForTimeout(600)
    await window.keyboard.press('Enter')

    await expect.poll(async () => (await list(window)).map((e) => e.unitIndex)).toEqual([0, 1])
  })

  test.describe('麦克风拿不到', () => {
    test('权限被拒：说清原因、这一句没法录、去哪儿开；状态回到「开始录音」', async ({ window }) => {
      await yourTurn(window, 1, 'denied')
      await window.keyboard.press('Enter')

      const error = window.getByTestId('mic-error')
      await expect(error).toBeVisible()
      await expect(error).toContainText('没有麦克风权限')
      await expect(error).toContainText('这一句没法录')
      await expect(error).toContainText('系统设置')
      await expect(window.getByTestId('mic-open-settings')).toBeVisible()
      expect(await micCalls(window)).toBe(1)

      await expect(bar(window)).toHaveAttribute('data-rec', 'idle')
      await expect(bar(window)).toHaveAttribute('data-phase', 'turn')
      await expect(window.getByTestId('record-live')).toHaveCount(0)
      expect(await list(window)).toEqual([])
      // 跟读照常：空格还能继续，提示跟着这一句一起收掉
      await window.keyboard.press('Space')
      await expect(bar(window)).toHaveAttribute('data-index', '2')
      await expect(error).toHaveCount(0)
    })

    test('没有麦克风：说没找到可用的麦克风', async ({ window }) => {
      await yourTurn(window, 1, 'missing')
      await toggle(window).click()

      await expect(window.getByTestId('mic-error')).toContainText('没找到可用的麦克风')
      await expect(window.getByTestId('mic-error')).toContainText('这一句没法录')
      await expect(bar(window)).toHaveAttribute('data-rec', 'idle')
    })

    /** 被拒之后去系统设置里开了权限，回来再按一次就该能录——不用重开应用 */
    test('被拒之后再按一次会重新去要麦克风，拿到了就照常录', async ({ window }) => {
      await yourTurn(window, 1, 'denied')
      await window.keyboard.press('Enter')
      await expect(window.getByTestId('mic-error')).toBeVisible()

      await installFakeMic(window, 'tone')
      await window.keyboard.press('Enter')

      await expect(bar(window)).toHaveAttribute('data-rec', 'recording')
      await expect(window.getByTestId('mic-error')).toHaveCount(0)
    })
  })
})

/**
 * 回听：「听我的」/「原声接我的」（§6.1 / §6.3）。**只针对当前句**。
 *
 * 这一组的录音直接通过 `recording:save` 预置进去，等价于"这一句以前录过了"——
 * 于是"按钮出不出现、播不播得响、几条退出路径干不干净"都验得到，时长也是确定的。
 *
 * ⚠️ 界面断言必须量到**用户真的听得到**：光看按钮状态会在
 * "src 没设上 / 字节坏了 / 自动播放被拦"这三种情况下全部假绿。
 */
test.describe('回听', () => {
  /**
   * 加载视频、给第 index 句预置一条录音、停在那一句的句末。
   *
   * ⚠️ 预置完要**再加载一次**。"哪几句有录音"是在字幕就绪那一刻读回来的
   * （player 的 setUnits → recording.loadForVideo），所以绕过界面直接写进库
   * 之后，渲染层并不知道。第二次加载走的是"读本地库"那条路（不联网）。
   *
   * 录音的 meta 用的是**那一句真实的** startMs / endMs / 文本：
   * "断句变了就判失效"要拿它和当前单元比，预置一份假的会让那组用例验的是另一回事。
   */
  async function pausedWithRecording(window: Page, index = 0) {
    await openA(window)

    const el = window.getByTestId('sentence').nth(index)
    const startMs = Number(await el.getAttribute('data-start-ms'))
    const endMs = Number(await el.getAttribute('data-end-ms'))
    const text = (await el.textContent())?.trim() ?? ''
    await save(window, { unitIndex: index, bytes: toneWav(), text, startMs, endMs })

    await openA(window)
    // 「读自本地库」= 第二次加载真的走完了（第一次是现抓的，没有它）
    await expectReadFromCache(window)

    await playToEndOf(window, index)
    return { startMs, endMs }
  }

  const playing = (window: Page) =>
    window.locator('[data-testid="player-status"][data-status="playing"]')

  test('这一句有录音时才出现回听那一行；没录过的句子上没有', async ({ window }) => {
    await pausedWithRecording(window, 0)

    await expect(window.getByTestId('record-listen')).toBeEnabled()
    await expect(window.getByTestId('record-compare')).toBeEnabled()
    await expect(window.getByTestId('record-done')).toBeVisible()
    // 「重录」是第二行那个录音键，不在回听这一行里
    await expect(window.getByTestId('record-toggle')).toContainText('重录')

    // 换到没录过的下一句：整行变灰
    await playToEndOf(window, 1)
    await expect(window.getByTestId('record-review-row')).toHaveAttribute('data-enabled', 'false')
    await expect(window.getByTestId('record-done')).toHaveCount(0)
    await expect(window.getByTestId('record-toggle')).toContainText('开始录音')
  })

  /**
   * ⚠️ 本组最重要的一条：**用户真的听得到**。
   * `src` 是个 blob:、解码出了时长、而且 currentTime 真的在走。
   */
  test('「听我的」：audio 真的拿到了录音数据并且播起来了', { tag: '@smoke' }, async ({ window }) => {
    await pausedWithRecording(window, 0)
    await watchAudio(window)
    await window.getByTestId('record-listen').click()

    await expect(bar(window)).toHaveAttribute('data-review', 'mine:mine')
    await expect(window.getByTestId('record-review-state')).toContainText('你的录音')

    // 真的开始播了（playing 事件），而且走了一段时间
    await expect.poll(async () => (await audioLog(window)).playing, { timeout: 10_000 }).toBe(true)
    await expect
      .poll(async () => (await audioLog(window)).maxCurrentTime, { timeout: 10_000 })
      .toBeGreaterThan(0.1)

    const log = await audioLog(window)
    expect(log.error, '解码/加载不该报错').toBeNull()
    expect(log.src.startsWith('blob:'), `src 应该是 blob:，实际 ${log.src}`).toBe(true)
    // 解出了时长 = 字节真的是一段能播的音频，不是一坨坏数据
    expect(log.duration).toBeGreaterThan(0.2)
    expect(log.maxReadyState).toBeGreaterThanOrEqual(2)
  })

  test('L 键 = 听我的', async ({ window }) => {
    await pausedWithRecording(window, 0)
    await watchAudio(window)
    await window.keyboard.press('l')
    await expect.poll(async () => (await audioLog(window)).playing, { timeout: 10_000 }).toBe(true)
    await expect(bar(window)).toHaveAttribute('data-review', 'mine:mine')
  })

  /** 播完之后**停在当前句**（§6.3）：视频没被往下带，回听那一行还在，可以再听一次 */
  test('播完停在当前句：视频不往下走，可以再听一次', async ({ window }) => {
    await pausedWithRecording(window, 0)
    await window.getByTestId('record-listen').click()
    await expect(bar(window)).toHaveAttribute('data-review', 'mine:mine')

    // 3 秒的录音，播完之后退出回听
    await expect(bar(window)).toHaveAttribute('data-review', '', { timeout: 10_000 })
    await expect(bar(window)).toHaveAttribute('data-index', '0')
    await expect(bar(window)).toHaveAttribute('data-paused', 'true')
    await expect(window.getByTestId('record-listen')).toBeEnabled()
    await expect(playing(window)).toHaveCount(0)
  })

  test('「原声接我的」按钮上标的是 O；C 是不显示的备用键，按了仍然有效', async ({ window }) => {
    await pausedWithRecording(window, 0)
    expect((await window.getByTestId('record-compare').textContent())?.replace(/\s+/g, ' ').trim()).toBe(
      '原声接我的 O',
    )
    expect((await window.getByTestId('record-listen').textContent())?.replace(/\s+/g, ' ').trim()).toBe('听我的 L')

    await window.keyboard.press('c')
    await expect(bar(window)).toHaveAttribute('data-review', 'compare:original')
    await expect(playing(window)).toBeVisible()
  })

  test('「原声接我的」（O 键）：先回到句首播原声，到句末自动接上录音', { tag: '@smoke' }, async ({ window }) => {
    const { startMs } = await pausedWithRecording(window, 0)
    await watchAudio(window)
    await window.keyboard.press('o')

    // 原声这一半：播放器回到句首并且在播。
    // 位置要 poll——seek 是发出去了，但 data-current-ms 要等下一次 200ms 轮询才回写
    await expect(window.getByTestId('record-review-state')).toContainText('原声')
    await expect(bar(window)).toHaveAttribute('data-review', 'compare:original')
    await expect(playing(window)).toBeVisible()
    await expect
      .poll(async () => Math.abs((await positionMs(window)) - startMs), { timeout: 10_000 })
      .toBeLessThan(1500)
    // 仍然算"停在这一句上"：不会因为原声在播就变成「正在播原声」、也不会往下走
    await expect(bar(window)).toHaveAttribute('data-paused', 'true')
    await expect(bar(window)).toHaveAttribute('data-index', '0')

    // 到句末 → 暂停视频、接上我的录音
    await expect(window.getByTestId('record-review-state')).toContainText('你的录音', {
      timeout: 20_000,
    })
    await expect(playing(window)).toHaveCount(0)
    await expect
      .poll(async () => (await audioLog(window)).maxCurrentTime, { timeout: 10_000 })
      .toBeGreaterThan(0.1)
  })

  /**
   * **退出路径**（§6.3）。每条都要求：回听停下来、`<audio>` 真的不响了、状态不残留。
   * 靠的是"还停在当初开始回听的那一句上吗"这一条推导，不是各自记得清。
   */
  test.describe('退出回听', () => {
    async function listening(window: Page) {
      await pausedWithRecording(window, 0)
      await window.getByTestId('record-listen').click()
      await expect.poll(async () => (await audioState(window))?.paused).toBe(false)
    }

    test('按「继续」：录音停下，跟读走到下一句', async ({ window }) => {
      await listening(window)
      await window.getByTestId('shadow-continue').click()

      await expect.poll(async () => (await audioState(window))?.paused).toBe(true)
      await expect(bar(window)).toHaveAttribute('data-index', '1')
      await expect(bar(window)).toHaveAttribute('data-review', '')
    })

    test('按 → 跳到下一句：录音停下', async ({ window }) => {
      await listening(window)
      await window.keyboard.press('ArrowRight')

      await expect.poll(async () => (await audioState(window))?.paused).toBe(true)
      await expect(bar(window)).toHaveAttribute('data-review', '')
      await expect(window.getByTestId('record-listen')).toBeDisabled()
    })

    test('「重复本句」：录音停下，原声从句首播起', async ({ window }) => {
      await listening(window)
      await window.keyboard.press('ArrowDown')

      await expect.poll(async () => (await audioState(window))?.paused).toBe(true)
      await expect(bar(window)).toHaveAttribute('data-review', '')
      await expect(bar(window)).toHaveAttribute('data-index', '0')
      await expect(playing(window)).toBeVisible()
    })

    test('换视频：录音停下，新视频上没有残留的回听状态', async ({ window }) => {
      await listening(window)

      await loadVideo(window, 'https://www.youtube.com/watch?v=NQSjGEYAbJE')
      await expect(window.locator('[data-testid="transcript"][data-status="ready"]')).toBeVisible()

      await expect.poll(async () => (await audioState(window))?.paused).toBe(true)
      await expect(bar(window)).toHaveAttribute('data-review', '')
      await expect(window.getByTestId('record-listen')).toBeDisabled()
    })

    test('点「停」：立刻停在当前句', async ({ window }) => {
      await listening(window)
      await window.getByTestId('record-stop').click()

      await expect.poll(async () => (await audioState(window))?.paused).toBe(true)
      await expect(bar(window)).toHaveAttribute('data-review', '')
      await expect(bar(window)).toHaveAttribute('data-index', '0')
      await expect(bar(window)).toHaveAttribute('data-paused', 'true')
    })

    /** 原声那一半还在响的时候点「停」：视频也得停，不然它会一直播到结束 */
    test('「原声接我的」播原声时点「停」：视频也停下', async ({ window }) => {
      await pausedWithRecording(window, 0)
      await window.getByTestId('record-compare').click()
      await expect(playing(window)).toBeVisible()

      await window.getByTestId('record-stop').click()

      await expect(playing(window)).toHaveCount(0)
      await expect(bar(window)).toHaveAttribute('data-review', '')
      await expect(bar(window)).toHaveAttribute('data-paused', 'true')
    })
  })

  /** 播放原声期间 L / O 不起作用：两个声音会叠在一起 */
  test('播放原声期间按 L 不会放录音', async ({ window }) => {
    await pausedWithRecording(window, 0)
    await window.keyboard.press('ArrowDown')
    await expect(playing(window)).toBeVisible()

    await window.keyboard.press('l')
    await window.waitForTimeout(400)
    await expect(bar(window)).toHaveAttribute('data-review', '')
    expect((await audioState(window))?.paused).toBe(true)
  })

  /**
   * 断句变了之后对不上的录音不算数（§6.4）：停到那一句上，没有「已录下」、没有回听。
   * 录音本身不删——判失效是"判断"，不是"清理"。
   */
  test('对不上的录音：停到那一句上不出现回听，录音键还是「开始录音」', async ({ window }) => {
    await openA(window)
    const texts = await window
      .getByTestId('sentence')
      .evaluateAll((els) =>
        els.slice(0, 4).map((el) => ({
          text: (el.textContent ?? '').trim(),
          startMs: Number(el.getAttribute('data-start-ms')),
          endMs: Number(el.getAttribute('data-end-ms')),
        })),
      )
    await save(window, { unitIndex: 1, bytes: toneWav(500), ...texts[1] }) // 有效
    await save(window, {
      unitIndex: 2,
      bytes: toneWav(500),
      ...texts[2],
      text: '这一句在录的时候完全是另一段话', // 文本对不上 → 失效
    })
    await save(window, { unitIndex: 3, bytes: toneWav(500), ...texts[3], startMs: 999_999 }) // 起点对不上 → 失效
    await openA(window)
    expect((await list(window)).map((e) => e.unitIndex)).toEqual([1, 2, 3])

    await playToEndOf(window, 1)
    await expect(window.getByTestId('record-review-row')).toHaveAttribute('data-enabled', 'true')

    for (const i of [2, 3]) {
      await playToEndOf(window, i)
      await expect(bar(window)).toHaveAttribute('data-phase', 'turn')
      await expect(window.getByTestId('record-review-row')).toHaveAttribute('data-enabled', 'false')
      await expect(window.getByTestId('record-done')).toHaveCount(0)
      await expect(window.getByTestId('record-toggle')).toContainText('开始录音')
    }
    // 一条都没被删
    expect((await list(window)).length).toBe(3)
  })

  test('换视频之后，上一个视频的回听入口不残留', async ({ window }) => {
    await pausedWithRecording(window, 0)
    await loadVideo(window, 'https://www.youtube.com/watch?v=NQSjGEYAbJE')
    await expect(window.locator('[data-testid="transcript"][data-status="ready"]')).toBeVisible()

    await playToEndOf(window, 0)
    await expect(window.getByTestId('record-review-row')).toHaveAttribute('data-enabled', 'false')
    await expect(bar(window)).toHaveAttribute('data-record-unit', '')
  })
})

/**
 * 录音空间上限（v2-M4 §6.7，第 6 步）。
 *
 * ## 为什么这一组能跑得起来
 *
 * 靠 `recordMaxBytes` 这条**只有主进程读**的测试缝把四个档位缩到 KB 量级
 * （见 tests/e2e/fixtures.ts）。不缩的话，验"到顶"要真的写满 100MB，
 * 一条用例几十秒，于是这条路实际上就不会被自动验。
 * 档位的**换算关系**保持原样：100MB → 4KB、500MB → 20KB、1GB → 40KB、不限 → 不限，
 * 所以"在设置页点一下小档位就满了"这条（§6.7 最后一行）也验得到。
 *
 * ## 这一层验什么、不验什么
 *
 * · 验**契约**：到顶之后 `recording:save` 回 `ok:false / reason:'full'`，
 *   而且磁盘上一个字节都没多（§6.7 第 1 条）。
 * · 验**界面**：按了录音才出现的那条「这一句没有录上」、「清理全部录音」的确认框、
 *   改小上限立刻生效（§6.7 第 4、5 条）。
 * · **不**验"真的录到了一半然后被拒"——那要真实麦克风和真实语音，归 tests/dev。
 *
 * 一次网络都不打。
 */
test.describe('录音空间上限', () => {
  // 100MB → 4KB、500MB → 20KB（默认档）、1GB → 40KB、不限 → 不限
  test.use({ recordMaxBytes: '4096,20480,40960,0' })

  const LIMIT_500MB = 20_480
  /** n 个字节的"录音"。内容不重要，这一组验的全是字节数 */
  const blob = (n: number) => new Array(n).fill(7)

  /**
   * 加载视频并打开设置页。界面那几条用例的起点。
   * 占用是全局的，加载视频时不会重读——直接走 IPC 存进去的字节，
   * 界面要等打开设置页（它挂载时读一次占用）才知道。
   */
  async function armRecording(window: Page) {
    await openA(window)
    await window.getByTestId('settings-open').click()
    await expect(window.getByTestId('record-settings')).toBeVisible()
  }

  /**
   * ⚠️ 本组重点一：**到顶之后一个字节都不写**（§6.7 第 1 条）。
   *
   * "拒了但顺手留下一个文件"比不拒更糟：它永远占着空间，而索引里找不到它，
   * 用户点「删除全部」之后占用也降不到 0。
   */
  test('到顶之后下一句被拒（reason full），磁盘上一个字节都没多', async ({
    window,
    userDataDir,
  }) => {
    // 这一句越线（见下一条：越线那一句要让它录完）
    expect((await save(window, { unitIndex: 0, bytes: blob(LIMIT_500MB + 500) })).ok).toBe(true)

    const res = await save(window, { unitIndex: 1, bytes: blob(1000) })

    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.reason).toBe('full')
      // 说清楚"去清理"，不然用户只知道没录上、不知道该干什么
      expect(res.error.message).toContain('清理')
      // 占用一起带回来，界面不用再问一遍
      expect(res.usage.bytes).toBe(LIMIT_500MB + 500)
      expect(res.usage.maxBytes).toBe(LIMIT_500MB)
    }

    expect(readdirSync(join(recordingsDir(userDataDir), VIDEO))).toEqual(['0.wav'])
    expect((await usage(window)).count).toBe(1)
  })

  /**
   * ⚠️ 本组重点二：**越线那一句让它录完**（§6.7 第 2 条，2026-10-14 Xixi 定）。
   *
   * 一句跟读会分好几段到达（§6.2），每段都把整条重编一遍发来。
   * 判"下一段也拒"的话，盘上留下的是**半句**——而界面上它是一条有录音、
   * 点开能播的句子，听起来就是自己读了一半。
   */
  test('越线的那一句继续存，下一句才开始拒', async ({ window }) => {
    // 第一段还没到顶
    expect((await save(window, { unitIndex: 3, bytes: blob(6000) })).ok).toBe(true)
    // 第二段把整条重写，这一下越过了上限 —— 仍然要收下
    expect((await save(window, { unitIndex: 3, bytes: blob(25_000) })).ok).toBe(true)
    expect((await usage(window)).bytes).toBe(25_000)

    const next = await save(window, { unitIndex: 4, bytes: blob(100) })
    expect(next.ok).toBe(false)
    if (!next.ok) expect(next.reason).toBe('full')
  })

  /**
   * 「不限」**永不提示、永不停止**（§6.7 最后一条）。
   *
   * 这一条走的是**界面上那个档位按钮**，不是直接改环境变量：
   * "点了「不限」之后主进程真的不再判了"正是要验的那一步。
   */
  test('选了「不限」：存到多大都不拒，设置里也不说满了', async ({ window }) => {
    await armRecording(window)
    await window.getByTestId('record-max-0').click()
    await expect(window.getByTestId('record-settings')).toHaveAttribute('data-max-bytes', '0')

    for (const i of [0, 1, 2]) {
      expect((await save(window, { unitIndex: i, bytes: blob(50_000) })).ok, `第 ${i} 句`).toBe(true)
    }
    expect((await usage(window)).bytes).toBe(150_000)
    expect((await usage(window)).maxBytes).toBe(0)

    // 占用远超任何限额档位，但「不限」下既不满也不提示
    await expect(window.getByTestId('record-settings')).toHaveAttribute('data-full', 'false')
    await expect(window.getByTestId('record-full-hint')).toHaveCount(0)
  })

  /**
   * ⚠️ 本组重点三：**满了之后按录音，必须有话说**（§6.7 第 5 条 + 设计稿 Errors）。
   *
   * 满了之后每一句都会被拒。按了回车界面一切如常的话，用户以为自己在录，回头发现什么都没有。
   * 所以：不开麦（录了也存不下），并且当场说"这一句没有录上"、怎么腾空间。
   * 只是满了、还没人按录音时不说——那时这句话是假的。
   */
  test('到顶之后：设置里说满了；跟读时按回车不开麦，当场说这一句没有录上', async ({ window }) => {
    // 先把空间占满
    await save(window, { unitIndex: 0, bytes: blob(LIMIT_500MB + 500) })
    await armRecording(window)

    // 设置里那一组说了一句（用户来设置多半正是因为"怎么不录了"）
    await expect(window.getByTestId('record-settings')).toHaveAttribute('data-full', 'true')
    await expect(window.getByTestId('record-full-hint')).toBeVisible()
    await window.getByTestId('settings-close').click()

    await expect(bar(window)).toHaveAttribute('data-record-full', 'true')
    await installFakeMic(window)
    await playToEndOf(window, 1)
    // 还没撞上：不说话；录音键不禁用（禁用了按下去没反应，没处问为什么）
    await expect(window.getByTestId('record-full')).toHaveCount(0)
    await expect(window.getByTestId('record-toggle')).toBeEnabled()

    await window.keyboard.press('Enter')
    const note = window.getByTestId('record-full')
    await expect(note).toBeVisible()
    await expect(note).toContainText('这一句没有录上')
    // 回车没有开麦：录了也存不下，而界面会写着「正在录」
    await expect(bar(window)).toHaveAttribute('data-rec', 'idle')
    expect(await micCalls(window)).toBe(0)

    // 说明一直在（换一句也在），而且主进程照旧拒
    await window.keyboard.press('Space')
    await expect(bar(window)).toHaveAttribute('data-index', '2')
    await expect(note).toBeVisible()
    const res = await save(window, { unitIndex: 1, bytes: blob(100) })
    expect(res.ok).toBe(false)
  })

  /**
   * ⚠️ 本组重点四：**「清理全部录音」走确认框，确认后录音恢复**（§6.7 第 4 条）。
   */
  test('说明上的「清理全部录音」→ 确认框 → 确认后删掉全部录音，又能录了', async ({ window, userDataDir }) => {
    await save(window, { unitIndex: 0, bytes: blob(LIMIT_500MB + 500) })
    await armRecording(window)
    await window.getByTestId('settings-close').click()
    await playToEndOf(window, 1)
    await window.getByTestId('record-toggle').click()
    await expect(window.getByTestId('record-full')).toBeVisible()

    // 先走一遍"取消确认"：什么都不该少
    await window.getByTestId('record-full-clean').click()
    await expect(window.getByTestId('record-cleanup')).toBeVisible()
    // 默认焦点在「取消」上、看得出来（M7-5c，BACKLOG #76）：鼠标点开的，F4 在这里红
    await expectVisibleFocusRing(window.getByTestId('record-cleanup-cancel'))
    await expectNoFocusRing(window.getByTestId('record-cleanup-ok'))
    await expect(window.getByTestId('record-cleanup-text')).toContainText('找不回来')
    await window.getByTestId('record-cleanup-cancel').click()
    await expect(window.getByTestId('record-cleanup')).toHaveCount(0)
    expect((await usage(window)).count).toBe(1)
    await expect(window.getByTestId('record-full')).toBeVisible()

    // 这一次确认
    await window.getByTestId('record-full-clean').click()
    await window.getByTestId('record-cleanup-ok').click()

    // 真的删了：索引、文件、占用三处一致
    await expect(window.getByTestId('record-cleanup')).toHaveCount(0)
    await expect.poll(async () => (await usage(window)).count).toBe(0)
    expect(existsSync(recordingsDir(userDataDir))).toBe(false)

    // 不满了：说明自己收掉，而且**真的又存得进去**
    await expect(bar(window)).toHaveAttribute('data-record-full', 'false')
    await expect(window.getByTestId('record-full')).toHaveCount(0)
    await expect(window.getByTestId('record-toggle')).toBeEnabled()
    expect((await save(window, { unitIndex: 5, bytes: blob(100) })).ok).toBe(true)
  })

  /**
   * ⚠️ 本组重点五：**改小上限立刻生效**（§6.7 最后一行）。
   *
   * 8KB 的占用在 500MB 那一档（缩成 20KB）还没满，在 100MB 那一档（4KB）就满了。
   * 点一下档位按钮，设置里当场说满了、主进程当场开始拒——
   * 不用重开应用、也不用等下一句。
   */
  test('改小上限：设置里当场说满了，下一句当场被拒', async ({ window }) => {
    await save(window, { unitIndex: 0, bytes: blob(8000) })
    await armRecording(window)

    // 500MB 这一档下还有空间
    await expect(window.getByTestId('record-settings')).toHaveAttribute('data-full', 'false')
    await expect(window.getByTestId('record-full-hint')).toHaveCount(0)

    await window.getByTestId(`record-max-${100 * 1024 * 1024}`).click()

    await expect(window.getByTestId('record-full-hint')).toBeVisible()
    await expect(window.getByTestId('record-settings')).toHaveAttribute('data-full', 'true')
    const res = await save(window, { unitIndex: 1, bytes: blob(100) })
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.reason).toBe('full')

    // 反过来也成立：改回大档位，马上又能存（§6.7 没要求"清理才能恢复"——
    // 停止保存是"已用 ≥ 上限"算出来的，上限变大就自然不满了）
    await window.getByTestId(`record-max-${1024 * 1024 * 1024}`).click()
    await expect(window.getByTestId('record-full-hint')).toHaveCount(0)
    expect((await save(window, { unitIndex: 1, bytes: blob(100) })).ok).toBe(true)
  })

  /**
   * ⚠️ 本组重点六：**删掉那个视频，占用立刻跟着降，"满了"的状态自己消失**
   * （§6.4 的保留策略 + §6.7，第 7 步）。
   *
   * 这是"清理"之外的第二条让空间降下来的路，而它**不经过录音那一侧的任何界面**——
   * 用户删的是视频。不重读占用的话，删完明明已经低于上限，界面还当它是满的
   * （store/videos.ts 的 remove 里那一下 loadUsage 就是为此）。
   */
  test('在「最近练过」里删掉那个视频：占用立刻降下来，不再算满，又能存了', async ({
    window,
    userDataDir,
  }) => {
    // A 上塞满录音，B 上也放一条（删 A 不该把 B 的带走）
    await openA(window)
    // ⚠️ 先存 B 那条小的，再用 A 那条大的把空间顶满——反过来的话
    // B 这一句会被当成"越线之后的下一句"而拒掉（§6.7），
    // 于是"别的视频的录音一个都不少"验的是一个压根不存在的文件
    await save(window, { videoId: 'NQSjGEYAbJE', unitIndex: 0, bytes: blob(200) })
    await save(window, { unitIndex: 0, bytes: blob(LIMIT_500MB + 500) })

    await loadVideo(window, 'https://www.youtube.com/watch?v=NQSjGEYAbJE')
    await expect(window.locator('[data-testid="transcript"][data-status="ready"]')).toBeVisible()

    await window.getByTestId('settings-open').click()
    await expect(window.getByTestId('record-settings')).toHaveAttribute('data-full', 'true')
    await window.getByTestId('settings-close').click()
    await expect(bar(window)).toHaveAttribute('data-record-full', 'true')

    // 回首屏，在「最近练过」里删掉 A（走确认框那条真实的路）
    await goHome(window)
    await expect(window.getByTestId('library-item')).toHaveCount(2)
    await window
      .locator('[data-testid="library-item"][data-video-id="UF8uR6Z6KLc"]')
      .getByTestId('library-remove')
      .click()
    await window.getByTestId('library-confirm-ok').click()
    await expect(window.getByTestId('library-item')).toHaveCount(1)

    // A 的录音没了，B 的还在
    expect(existsSync(join(recordingsDir(userDataDir), VIDEO))).toBe(false)
    expect(readdirSync(join(recordingsDir(userDataDir), 'NQSjGEYAbJE'))).toEqual(['0.wav'])

    // 占用立刻降到只剩 B 那条 → 不满了 → 又存得进去；再打开视频，跟读控制也不再当它是满的
    await expect.poll(async () => (await usage(window)).bytes).toBe(200)
    expect((await save(window, { videoId: 'NQSjGEYAbJE', unitIndex: 1, bytes: blob(100) })).ok).toBe(
      true,
    )
    await loadVideo(window, 'https://www.youtube.com/watch?v=NQSjGEYAbJE')
    await expect(bar(window)).toHaveAttribute('data-record-full', 'false')
  })
})

/**
 * **带着历史数据启动**（v2-M4 §6.7 的"启动时也检查一次"）。
 *
 * 这一组和上面那些的区别只有一个，但很要紧：录音是在**应用启动之前**就
 * 躺在 userData 里的（`seedRecordings`，见 fixtures.ts）。
 * 上面那些用例都是"先存、再打开设置页"，走的是**设置页挂载时顺带读占用**
 * 那条路；而真实用户是昨天录满的、今天打开应用——那条路上什么都没被点过，
 * 占用只能来自启动时那一次读（player.ts 的 loadShadowConfig）。
 *
 * 漏了这条路的后果：用户打开应用，界面上一切如常，按回车录了一句，
 * 而那一句被主进程拒掉了。
 */
test.describe('一启动就已经满了', () => {
  // 上限 100MB 那一档缩成 20KB；种 3 条 × 8KB = 24KB
  test.use({
    recordMaxBytes: '20480,40960,81920,0',
    seedRecordings: { files: 3, bytesEach: 8192, maxBytes: 100 * 1024 * 1024 },
  })

  test('什么开关都不碰：新录音从第一句起就存不进去', async ({ window }) => {
    // ⚠️ 这一条的全部重点是"没有任何前置操作"——没开设置、没加载视频
    await expect(window.getByTestId('url-input')).toBeVisible()

    // 主进程那一侧从第一句就拒（放行记号不过夜，§6.7）
    const res = await save(window, { unitIndex: 99, bytes: [1, 2, 3, 4] })
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.reason).toBe('full')
    expect(await usage(window)).toMatchObject({ bytes: 24_576, maxBytes: 20_480 })

    // 种进去的三条一条不少（启动时的对账没把它们当成残留清掉）
    expect((await usage(window)).count).toBe(3)
    expect((await list(window)).map((e) => e.unitIndex)).toEqual([0, 1, 2])
  })

  /**
   * 界面知道"满了"靠的是启动时那一次读占用：没读到的话，按回车会真的开麦、录完才被拒。
   * 这里什么设置都没碰过，所以 `data-record-full` 只能来自启动时那一次。
   */
  test('跟读控制一起来就知道满了：按录音不开麦，说这一句没有录上', async ({ window }) => {
    await openA(window)
    await installFakeMic(window)
    await playToEndOf(window, 5)

    await expect(bar(window)).toHaveAttribute('data-record-full', 'true')
    await expect(window.getByTestId('record-full')).toHaveCount(0)

    await window.getByTestId('record-toggle').click()
    await expect(window.getByTestId('record-full')).toContainText('录音已经占满 20 KB，这一句没有录上')
    expect(await micCalls(window)).toBe(0)
    await expect(window.getByTestId('record-live')).toHaveCount(0)
  })
})

/**
 * 断句真的变了之后，旧录音的入口消失（§6.4 最后一条，第 5 步的失效判定）。
 *
 * 上面「回听」那一组里有一条是**假装**断句变了（存录音的时候就把 text
 * 写成别的内容）。这一条走的是**真实那条路**：在设置页改「断句停顿」，
 * 重新加载视频 → 主进程拿新参数重切 → 句子编号和文本整体错位。
 * 两条都要有：假装那条能精确地只错一句（验判据本身），真实这条验的是
 * "这条路真的会让它失效"——而真机上用户就是这么触发的（调参数 / 重新补标点）。
 */
test.describe('断句参数改了之后', () => {
  /**
   * ⚠️ **这一组必须用没补标点的字幕**（实测，2026-10-16）。
   *
   * 同一份替身，把「断句停顿」从 150 调到 2000：
   *   · 补过标点 → 150/500/1000/2000 **全是 27 句**（断句由标点主导，
   *     pauseMs 只在"一个长句需要切开"时才用得到）；
   *   · 没补标点 → 150→14、500→14、1000→**7**、2000→5。
   *
   * 也就是说：**真机上对一个已补标点的视频调 pauseMs，旧录音不会失效**
   * （断句压根没变，回听照常在——而这是对的，§6C ⑪：这一句没变就仍然有效）。
   * 想在真机上触发失效判定，得点「重新补标点」让文本本身变。
   * 用补过标点的替身写这一组的话，断言会在一个什么都没重切的视频上假绿。
   */
  test.use({ punctuate: false })

  /** 把断句停顿设成 pauseMs，重新加载，返回当前所有单元 */
  async function segmentAt(window: Page, pauseMs: number) {
    await window.getByTestId('settings-open').click()
    await window.getByTestId('shadow-pauseMs').fill(String(pauseMs))
    await expect(window.getByTestId('shadow-settings')).toHaveAttribute(
      'data-pause-ms',
      String(pauseMs),
    )
    await window.getByTestId('settings-close').click()
    await openA(window)
    return window.getByTestId('sentence').evaluateAll((els) =>
      els.map((el) => ({
        startMs: Number(el.getAttribute('data-start-ms')),
        endMs: Number(el.getAttribute('data-end-ms')),
        text: (el.textContent ?? '').trim(),
      })),
    )
  }

  /**
   * 这一句的录音**现在还算不算数**：停到它的句末，看回听那一行能不能按。
   * （v2.2 之前看的是全文里那个麦克风图标；图标去掉了，回听只针对当前句。）
   */
  async function hasReview(window: Page, index: number): Promise<boolean> {
    await playToEndOf(window, index)
    return (await window.getByTestId('record-review-row').getAttribute('data-enabled')) === 'true'
  }

  /**
   * ⚠️ 这条用例**自己算出**哪些编号真的错位了、哪些恰好没变，
   * 然后两边各钉一条。写死编号的话（比如"第 0 句该失效"）会很脆：
   * 实测把 500 调到 1000 之后，**前四句一个字都没变**（合并发生在后面），
   * 于是"图标全消失"那种断言会红，而产品行为完全正确（§6C ⑪：
   * 这一句没变就仍然有效，不该因为参数动过就把好录音一律作废）。
   */
  test('改断句停顿 → 重新加载：对不上的那几句没有回听了，恰好没变的那一句还在', async ({ window }) => {
    await openA(window)
    const before = await segmentAt(window, 500)
    const after = await segmentAt(window, 1000)

    // 断句真的变了（14 → 7）。不验这一步，后面的断言会在一个
    // 什么都没重切的视频上假绿
    expect(after.length, '断句参数改了之后单元数该变').not.toBe(before.length)

    const stillSame = (i: number) =>
      after[i]?.text === before[i].text && after[i]?.startMs === before[i].startMs
    const changed = before.map((_, i) => i).filter((i) => !stillSame(i))
    const same = before.map((_, i) => i).filter(stillSame)
    // 两边都得有东西，否则这条用例只验到一半
    expect(changed.length, '该有错位的句子').toBeGreaterThan(0)
    expect(same.length, '该有恰好没变的句子').toBeGreaterThan(0)

    const [badA, badB] = [changed[0], changed[1] ?? changed[0]]
    const good = same[0]

    // 回到 500，按"用户当时录的那一句"存三条（两条将来会失效、一条不会）
    await segmentAt(window, 500)
    for (const i of new Set([badA, badB, good])) {
      await save(window, {
        unitIndex: i,
        bytes: [82, 73, 70, 70, 1, 2, 3, 4],
        text: before[i].text,
        startMs: before[i].startMs,
        endMs: before[i].endMs,
      })
    }
    // 重新加载一次让索引被读回来，三条都该能回听
    await openA(window)
    expect(await hasReview(window, badA)).toBe(true)
    expect(await hasReview(window, good)).toBe(true)

    const now = await segmentAt(window, 1000)

    // 错位的那两条：停到那一句上没有回听（编号还在范围内的才停得上去）
    for (const i of new Set([badA, badB])) {
      if (i < now.length) expect(await hasReview(window, i), `第 ${i} 句`).toBe(false)
    }
    // 恰好没变的那一条：照常能听（§6C ⑪）
    expect(await hasReview(window, good)).toBe(true)

    // ⚠️ 录音**一条都没被删**：失效是"判断"，不是"清理"。
    // 用户把参数调回去还能听回来（下面那一步就验这个）
    expect((await list(window)).length).toBe(new Set([badA, badB, good]).size)

    // 调回 500 → 又对得上了
    await segmentAt(window, 500)
    expect(await hasReview(window, badA)).toBe(true)
    expect(await hasReview(window, badB)).toBe(true)
    expect(await hasReview(window, good)).toBe(true)
  })
})

/**
 * 文案与版面截图（v2-M4 §6.1 / §6.5 / §6.7）。
 *
 * 三处要给人读的地方：设置里那一组（含隐私说明、四档上限、已占用）、
 * 跟读控制里那条「录音已经占满」的说明、「清理全部录音」的确认弹窗。
 *
 * ## 为什么这一组**不用** SHADOW_RECORD_MAX_BYTES
 *
 * 测试缝会把上限缩成 KB 量级，于是说明上写的是"录音已经占满 4 KB"，
 * 而设置页那四个档位高亮的仍是「500 MB」——截图上这两个数**互相打脸**，
 * 读文案的人没法判断哪个才是产品真实的样子。
 *
 * 所以这里反过来：**种 105 MB 真录音 + 上限选 100 MB 那一档**（都是真实值），
 * 一个测试缝都不用。写 105MB 进临时目录只要几百毫秒，而截图上每一个数
 * 都是用户真会看到的（"已占用 105 MB（21 句）"、"录音已经占满 100 MB"）。
 *
 * 断言和截图一起留着：光截图的用例退化成"永远绿"，而这几句话是
 * §6.5 的隐私承诺和 §6.7 的上限说明，改坏了必须有人拦住。
 */
test.describe('文案截图', () => {
  test.use({
    // 21 × 5MB = 105MB，刚好越过 100MB 那一档
    seedRecordings: { files: 21, bytesEach: 5 * 1024 * 1024, maxBytes: 100 * 1024 * 1024 },
  })

  /** 把某个元素单独截下来（整页截图里这些控件太小，读不清文字） */
  async function shotOf(window: Page, testId: string, name: string) {
    mkdirSync(SCREENSHOT_DIR, { recursive: true })
    const path = join(SCREENSHOT_DIR, `${name}.png`)
    await window.getByTestId(testId).screenshot({ path })
    return path
  }

  test('设置 / 空间已满的说明 / 确认弹窗：文案与版面', async ({ window }) => {
    // ── 1. 设置里「录音最多占用」那一行 ──
    await window.getByTestId('settings-open').click()
    const group = window.getByTestId('record-settings')
    await expect(group).toBeVisible()
    await expect(group).toContainText('录音由你在跟读时按 ↩ 开始和结束')
    await expect(window.getByTestId('record-usage')).toHaveText('105 MB')
    await expect(group).toHaveAttribute('data-count', '21')
    await expect(window.getByTestId('record-full-hint')).toContainText('新录音不会再保存')
    await expect(window.getByTestId(`record-max-${100 * 1024 * 1024}`)).toHaveAttribute(
      'data-selected',
      'true',
    )
    await shotOf(window, 'record-settings', 'record-settings-group')
    await window.getByTestId('settings-close').click()

    // ── 2. 跟读时按了录音：说这一句没有录上（设计稿 Errors）──
    await openA(window)
    await playToEndOf(window, 1)
    await window.getByTestId('record-toggle').click()
    const note = window.getByTestId('record-full')
    // 上限说的是用户选的那个档位名
    await expect(window.getByTestId('record-full-title')).toHaveText('录音已经占满 100 MB，这一句没有录上')
    await expect(note).toContainText('清理后就能接着录。只删录音，字幕、生词和学习时长都不动。')
    await shotOf(window, 'shadow-bar', 'record-full-note')

    // ── 3. 「清理全部录音」的确认弹窗 ──
    await window.getByTestId('record-full-clean').click()
    const modal = window.getByTestId('record-cleanup')
    await expect(modal).toBeVisible()
    await expect(window.getByTestId('record-cleanup-text')).toContainText('全部 21 句录音（105 MB）')
    await expect(window.getByTestId('record-cleanup-text')).toContainText('找不回来')
    await expect(window.getByTestId('record-cleanup-note')).toContainText('只删录音')
    await shotOf(window, 'record-cleanup', 'record-cleanup-modal')
    // 不真删：这条用例是来读文案的
    await window.getByTestId('record-cleanup-cancel').click()
    await expect(modal).toHaveCount(0)
    await expect(note).toBeVisible()
  })
})
