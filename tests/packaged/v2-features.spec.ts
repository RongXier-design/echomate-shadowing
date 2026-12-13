import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { localDayKey } from '@shared/study-day'
import type { RecordingEntry, RecordingSaveResponse } from '@shared/types'
import {
  closeTranscriptInfo,
  expect,
  launchPackaged,
  loadVideo,
  openTranscriptInfo,
  readDb,
  test,
  waitReady,
} from './fixtures'

/**
 * v2 新增的三个功能在**打包后的应用里**跑一遍（v2-M6 第 3 步，TDD §8）。
 *
 * ── 为什么非补不可 ──
 * `tests/packaged` 这一组是 v1 时代建的，M2 遮盖、M3 计时器、M4 录音
 * **一条用例都没有**。也就是说这三个功能做完之后，从来没有在打包产物上
 * 验证过，而它们恰恰都踩在"dev 和打包后不是同一条路"的地方：
 *   · 录音落盘  走 `app.getPath('userData')`，打包后那个路径由别的东西算出来
 *   · 计时器    写入跨渲染层（状态机 + 节流）→ IPC → 主进程 SQLite 三层，
 *               三层在打包后的加载方式都和 dev 不一样
 *   · 遮盖设置  要跨一次真正的重启才算"存住了"
 * §8 点名要前两件；计时器那条是 2026-10-22 真机核对时发现的空洞（BACKLOG #53）。
 *
 * ── 读库的方式 ──
 * 全都用 `readDb()`，**在应用还开着的时候正常打开那个库**（只读连接），
 * 不复制 `.db` 文件出去读。库是 WAL 模式（`db.ts` 的 `journal_mode = WAL`），
 * 只复制主库文件会漏掉还在 WAL 里、尚未 checkpoint 的那部分，
 * 表现是"刚写的数据查不到"——2026-10-22 核对真机数据时正是在这上面绕了一圈
 * （TDD §11g）。只读连接能看见运行中进程已提交的事务。
 */

const URL = 'https://www.youtube.com/watch?v=UF8uR6Z6KLc'

/* ─────────────────── M3 学习计时器（BACKLOG #53）─────────────────── */

test.describe('学习计时器（打包版）', () => {
  /** 实际跑表的时长。区间的两头都以它为基准 */
  const RUN_MS = 2_500

  /**
   * 下限 2000ms（比实际跑的 2500 略松一点）、上限 60000ms。
   *
   * ⚠️ 这是**区间**不是精确值，理由见 BACKLOG #51/#53：计时器算的是真实
   * 流逝的时间，机器忙的时候这一段只会**变长**，不会变短——所以收紧下限是
   * 安全的（它能抓住"只写进去一点点"这种真缺陷），放宽上限是必要的
   * （它只为挡住"把整台机器的运行时长算进来"这种离谱值）。
   */
  const MIN_MS = 2_000
  const MAX_MS = 60_000

  test('点开始 / 暂停，时长真的落进打包后应用的库里', async ({ window, userDataDir }) => {
    await waitReady(window)
    await expect(window.getByTestId('study-elapsed')).toHaveText('0:00')

    // 计时的手动入口在「今日已练」浮层里（v2.2）；浮层开着，下面第二次点的还是同一颗按钮
    await window.getByTestId('today-open').click()
    await window.getByTestId('study-toggle').click()
    await expect(window.locator('[data-testid="study-timer"][data-running="true"]')).toBeVisible()

    /*
      这里是整条用例唯一一处"等真实时间"，而且它**必然会结束**——
      不是在等某个取决于真实时间的状态出现（BACKLOG #51 那几条偶发就是那种形状：
      超时是固定的，被等的事却取决于时间真的走完）。
    */
    await window.waitForTimeout(RUN_MS)

    await window.getByTestId('study-toggle').click()
    await expect(window.locator('[data-testid="study-timer"][data-running="true"]')).toHaveCount(0)

    /*
      暂停会立刻 flush（store 的 pause 里 await 的就是那一次写库，
      不用等 STUDY_FLUSH_MS 那 30 秒）。poll 等的是 IPC 往返这个**状态**，
      给足余量；它和上面那段真实时间没有关系。
    */
    const today = localDayKey(Date.now())
    await expect
      .poll(
        () =>
          readDb(userDataDir, (db) =>
            db.prepare('SELECT ms FROM study_days WHERE day = ?').get(today),
          ) as { ms: number } | undefined,
        {
          timeout: 10_000,
          message:
            '打包后的应用没把学习时长写进库。这条路跨了渲染层 / IPC / 主进程三层，' +
            '而写不进去的时候界面照常走秒——用户要到第二天才会发现昨天的时间没了',
        },
      )
      .not.toBeUndefined()

    const ms = (
      readDb(userDataDir, (db) =>
        db.prepare('SELECT ms FROM study_days WHERE day = ?').get(today),
      ) as { ms: number }
    ).ms

    expect(ms, `库里只有 ${ms}ms，但表跑了 ${RUN_MS}ms——写进去的不是真实时长`).toBeGreaterThan(
      MIN_MS,
    )
    expect(ms, `库里是 ${ms}ms，远超这次跑表的 ${RUN_MS}ms`).toBeLessThan(MAX_MS)

    // 只应该有今天这一行，别把别的日期也顺手写了
    const rows = readDb(userDataDir, (db) =>
      db.prepare('SELECT day FROM study_days').all(),
    ) as Array<{ day: string }>
    expect(rows.map((r) => r.day)).toEqual([today])
  })
})

/* ─────────────────── M4 录音落盘（TDD §8）─────────────────── */

test.describe('跟读录音（打包版）', () => {
  const VIDEO_ID = 'UF8uR6Z6KLc'

  /**
   * 手拼一个最小的合法 WAV（44 字节头 + 一小段静音 PCM）。
   *
   * **不走麦克风**：打包版这一侧不给页面装假麦克风（那一层由 tests/e2e/recording.spec.ts 验），
   * 从 `recording:save` 这个 IPC 入口进——而这恰好就是 §8 要验的那件事：
   * 字节到了主进程之后，**到底写没写进应用数据目录**。
   */
  function wavBytes(samples = 160): number[] {
    const dataLen = samples * 2
    const buf = Buffer.alloc(44 + dataLen)
    buf.write('RIFF', 0)
    buf.writeUInt32LE(36 + dataLen, 4)
    buf.write('WAVE', 8)
    buf.write('fmt ', 12)
    buf.writeUInt32LE(16, 16) // fmt 块长度
    buf.writeUInt16LE(1, 20) // PCM
    buf.writeUInt16LE(1, 22) // 单声道
    buf.writeUInt32LE(16_000, 24) // 采样率
    buf.writeUInt32LE(32_000, 28) // 字节率
    buf.writeUInt16LE(2, 32) // 块对齐
    buf.writeUInt16LE(16, 34) // 位深
    buf.write('data', 36)
    buf.writeUInt32LE(dataLen, 40)
    return [...buf]
  }

  test('录音真的写进应用数据目录，索引和磁盘对得上', async ({ window, userDataDir }) => {
    await waitReady(window)

    const bytes = wavBytes()
    const saved = (await window.evaluate(async (raw: number[]) => {
      return globalThis.window.api.saveRecording({
        videoId: 'UF8uR6Z6KLc',
        unitIndex: 0,
        bytes: new Uint8Array(raw),
        durationMs: 10,
        startMs: 1_000,
        endMs: 1_010,
        text: '打包版写盘用例',
        segSig: null,
      })
    }, bytes)) as RecordingSaveResponse

    expect(saved.ok, `存录音被拒了：${JSON.stringify(saved)}`).toBe(true)

    /*
      落盘路径是主进程用 app.getPath('userData') 算的，dev 和打包后不是
      同一个入口——这正是"dev 正常、打包后才出问题"的老地方（TDD §12）。
    */
    const file = join(userDataDir, 'recordings', VIDEO_ID, '0.wav')
    expect(existsSync(file), `应用数据目录里没有这个文件：${file}`).toBe(true)

    // 不只是"有个文件"：字节要原样落下去
    const onDisk = readFileSync(file)
    expect(statSync(file).size).toBe(bytes.length)
    expect(onDisk.subarray(0, 4).toString()).toBe('RIFF')
    expect(onDisk.subarray(8, 12).toString()).toBe('WAVE')

    // 索引和磁盘对得上（对不上的两种残留都是静默的，见 reconcileRecordings）
    const row = readDb(userDataDir, (db) =>
      db
        .prepare('SELECT video_id, unit_index, file, bytes, text FROM recordings')
        .get(),
    ) as { video_id: string; unit_index: number; file: string; bytes: number; text: string }

    expect(row.video_id).toBe(VIDEO_ID)
    expect(row.unit_index).toBe(0)
    expect(row.file).toBe(`${VIDEO_ID}/0.wav`)
    expect(row.bytes).toBe(bytes.length)
    expect(row.text).toBe('打包版写盘用例')

    // 渲染层读得回来（存 → 取这条闭环在打包后也成立）
    const listed = (await window.evaluate(
      (id: string) => globalThis.window.api.listRecordings(id),
      VIDEO_ID,
    )) as RecordingEntry[]
    expect(listed).toHaveLength(1)
    expect(listed[0].unitIndex).toBe(0)
  })
})

/* ─────────────────── M2 遮盖设置跨重启（TDD §8）─────────────────── */

/**
 * 这一条**不声明 `app` / `window` fixture**，自己起两次、自己关。
 * 声明了的话 fixture 也会起一个实例、结束时也会去关，一个用例里两个实例打架。
 */
test.describe('字幕遮盖（打包版）', () => {
  test('遮盖模式和比例重启之后还在', async ({ userDataDir }) => {
    const first = await launchPackaged(userDataDir)
    try {
      const page = await first.firstWindow()
      await page.waitForLoadState('domcontentloaded')
      await waitReady(page)
      await loadVideo(page, URL)

      // 遮盖控件收在字幕栏的「遮盖选项」浮层里（v2.2 界面改版），要先打开
      await openTranscriptInfo(page)
      await page.getByTestId('mask-mode-all').click()
      await page.getByTestId('mask-ratio-50').click()
      await expect(page.locator('[data-testid="mask-bar"]')).toHaveAttribute('data-mode', 'all')
      await expect(page.locator('[data-testid="mask-bar"]')).toHaveAttribute('data-ratio', '50')
      await closeTranscriptInfo(page)

      // 先确认真的落库了，否则下面"重启还在"可能只是因为界面默认值碰巧一样
      const stored = Object.fromEntries(
        (
          readDb(userDataDir, (db) =>
            db.prepare("SELECT key, value FROM settings WHERE key LIKE 'shadow.mask.%'").all(),
          ) as Array<{ key: string; value: string }>
        ).map((r) => [r.key, r.value]),
      )
      expect(stored['shadow.mask.mode']).toBe('all')
      expect(stored['shadow.mask.ratio']).toBe('50')
    } finally {
      await first.close()
    }

    // ── 同一个数据目录，再起一次 ──
    const second = await launchPackaged(userDataDir)
    try {
      const page = await second.firstWindow()
      await page.waitForLoadState('domcontentloaded')
      await waitReady(page)

      // 「遮盖选项」入口在字幕栏头上，没加载视频时不存在，所以先加载视频再验
      await loadVideo(page, URL)

      // 字幕栏上挂着当前的模式和比例：不点开浮层也能看出设置读回来了
      const transcript = page.getByTestId('transcript')
      await expect(transcript, '重启之后遮盖模式回到默认值了，设置没读回来').toHaveAttribute(
        'data-mask-mode',
        'all',
      )
      await expect(transcript).toHaveAttribute('data-mask-ratio', '50')

      // 浮层里的控件也是选中的
      await openTranscriptInfo(page)
      const bar = page.locator('[data-testid="mask-bar"]')
      await expect(bar).toHaveAttribute('data-mode', 'all')
      await expect(bar).toHaveAttribute('data-ratio', '50')
      await expect(page.getByTestId('mask-mode-all')).toHaveAttribute('data-on', 'true')
      await expect(page.getByTestId('mask-ratio-50')).toHaveAttribute('data-on', 'true')
      await closeTranscriptInfo(page)

      // 不只是控件选中：字幕真的被遮着
      await expect(page.getByTestId('masked-word').first()).toBeVisible()
    } finally {
      await second.close()
    }
  })
})
