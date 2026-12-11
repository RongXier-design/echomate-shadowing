import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import type { Page } from '@playwright/test'
import { expect, expectReadFromCache, readDb, test, fillUrl } from './fixtures'
import type { VideoSummary } from '@shared/types'

/**
 * `videos:list` / `videos:remove` 的 IPC 契约（v2-M2 §4A.3）。
 *
 * 为什么这一组是 E2E 而不是单测：要验的恰恰是**单测验不到的那几层**——
 * preload 到底有没有把这两个方法暴露出去、`ipcMain.handle` 到底有没有注册、
 * 跨进程序列化之后形状还在不在、以及 Electron 里那条真实数据库连接上
 * `foreign_keys` 到底开不开（级联全靠它）。
 * services/videos.ts 的 SQL 语义由 tests/unit/videos.test.ts 覆盖。
 *
 * 这一组**一次网络都不打**：字幕走 SHADOW_FIXTURE_CAPTIONS 替身，
 * 视频库本身是纯本地查询。
 */

const URL_A = 'https://www.youtube.com/watch?v=UF8uR6Z6KLc'
const URL_B = 'https://www.youtube.com/watch?v=NQSjGEYAbJE'

/** 贴链接加载，等到字幕真的就绪（视频库是在"加载完"那一刻才更新的） */
async function load(window: Page, url: string): Promise<void> {
  await fillUrl(window, url)
  await window.getByTestId('load-button').click()
  await expect(window.locator('[data-testid="transcript"][data-status="ready"]')).toBeVisible()
}

/** 通过真实的 preload 调一次 videos:list */
async function listVideos(window: Page): Promise<VideoSummary[]> {
  return window.evaluate(() => globalThis.window.api.listVideos())
}

test('preload 暴露了 listVideos / removeVideos，空库返回空列表', async ({ window }) => {
  const types = await window.evaluate(() => ({
    list: typeof globalThis.window.api.listVideos,
    remove: typeof globalThis.window.api.removeVideos,
  }))
  expect(types).toEqual({ list: 'function', remove: 'function' })

  // 还没加载过任何视频：是空数组，不是 null、不是抛错
  expect(await listVideos(window)).toEqual([])
})

test('videos:list 的返回形状：标题 + 时长 + 最后打开时间 + 关联生词数', async ({ window }) => {
  await load(window, URL_A)

  const list = await listVideos(window)
  expect(list).toHaveLength(1)

  const [item] = list
  // 一个一个字段地钉类型：跨进程序列化丢字段是静默的，
  // 界面上只表现为"时长那一栏空着"
  expect(item.videoId).toBe('UF8uR6Z6KLc')
  expect(item.title).toBe('FIXTURE UF8uR6Z6KLc')
  expect(typeof item.durationMs).toBe('number')
  expect(item.durationMs).toBeGreaterThan(0)
  expect(typeof item.lastOpenedAt).toBe('number')
  expect(item.lastOpenedAt).toBeGreaterThan(0)
  expect(item.vocabCount).toBe(0)

  // 多出来的字段也要拦住：列表背着 url / rawCaptions 走意味着类型漂了
  // v2.2：首屏「最近练过」要标字幕类型（替身默认是自动字幕）和句数
  expect(item.captionSource).toBe('auto')
  expect(item.unitCount).toBeGreaterThan(0)

  expect(Object.keys(item).sort()).toEqual([
    'captionSource',
    'unitCount',
    'durationMs',
    'lastOpenedAt',
    'title',
    'vocabCount',
    'videoId',
  ].sort())
})

/**
 * 排序按**首次缓存时间**倒序（2026-10-09 改，§4A.1）：
 * 最新加进来的在最上面，**打开一个老视频不会把它顶上去**。
 */
test('按首次缓存时间倒序；重新打开不改变顺序，但最后打开时间照常更新', async ({ window }) => {
  await load(window, URL_A)
  await load(window, URL_B)

  expect((await listVideos(window)).map((v) => v.videoId)).toEqual([
    'NQSjGEYAbJE',
    'UF8uR6Z6KLc',
  ])

  const openedBefore = (await listVideos(window)).find((v) => v.videoId === 'UF8uR6Z6KLc')!
    .lastOpenedAt

  // 再打开 A，走的是缓存那条路（不重抓）
  await load(window, URL_A)
  // v2-M5：「读自本地库」搬进了「更多…」浮层（§7.1 第 7 条），点开验完再收起来
  await expectReadFromCache(window)

  const after = await listVideos(window)
  // 顺序一点没动
  expect(after.map((v) => v.videoId)).toEqual(['NQSjGEYAbJE', 'UF8uR6Z6KLc'])
  // 但"最后打开时间"确实更新了——它只是不再参与排序，不是不记了
  expect(after.find((v) => v.videoId === 'UF8uR6Z6KLc')!.lastOpenedAt).toBeGreaterThan(
    openedBefore,
  )
})

test('videos:remove 删掉字幕缓存，连标点缓存一起删', async ({ window, userDataDir }) => {
  await load(window, URL_A)

  // 前提：这个替身是没有标点的自动字幕，所以补标点真的跑过、库里有一行。
  // 不先确认这一点的话，下面"标点被删了"会在一个本来就空的表上假绿。
  const before = readDb(userDataDir, (db) => ({
    punctuation: (db.prepare('SELECT COUNT(*) c FROM punctuation').get() as { c: number }).c,
    cues: (db.prepare('SELECT COUNT(*) c FROM cues').get() as { c: number }).c,
    units: (db.prepare('SELECT COUNT(*) c FROM shadow_units').get() as { c: number }).c,
  }))
  expect(before.punctuation).toBe(1)
  expect(before.cues).toBeGreaterThan(0)
  expect(before.units).toBeGreaterThan(0)

  const removed = await window.evaluate(() => globalThis.window.api.removeVideos(['UF8uR6Z6KLc']))
  expect(removed).toBe(1)

  const after = readDb(userDataDir, (db) => ({
    videos: (db.prepare('SELECT COUNT(*) c FROM videos').get() as { c: number }).c,
    punctuation: (db.prepare('SELECT COUNT(*) c FROM punctuation').get() as { c: number }).c,
    cues: (db.prepare('SELECT COUNT(*) c FROM cues').get() as { c: number }).c,
    units: (db.prepare('SELECT COUNT(*) c FROM shadow_units').get() as { c: number }).c,
  }))

  expect(after.videos).toBe(0)
  // punctuation 用 video_id 字符串做主键、**不随视频级联**，必须单独删。
  // 漏了的话重新加载同一视频会悄悄套用旧标点，而用户以为已经清干净了。
  expect(after.punctuation).toBe(0)
  // 这两张靠 ON DELETE CASCADE。真实连接上 foreign_keys 关着的话，
  // 它们会变成永远读不到的孤儿行——而且一声不响。
  expect(after.cues).toBe(0)
  expect(after.units).toBe(0)

  expect(await listVideos(window)).toEqual([])
})

test('videos:remove 返回真正删掉的数量', async ({ window }) => {
  await load(window, URL_A)

  const mixed = await window.evaluate(() =>
    globalThis.window.api.removeVideos(['UF8uR6Z6KLc', 'nosuchvideo']),
  )
  expect(mixed).toBe(1)

  const none = await window.evaluate(() => globalThis.window.api.removeVideos(['nosuchvideo']))
  expect(none).toBe(0)

  const empty = await window.evaluate(() => globalThis.window.api.removeVideos([]))
  expect(empty).toBe(0)
})

/**
 * IPC 入参不是函数调用，渲染进程递过来什么都有可能。
 * 不挡的话 `for...of` 会在主进程抛，在渲染侧变成一个没人接的 rejected promise——
 * 界面上表现为"点了删除什么都没发生"。
 */
test('videos:remove 收到非数组时返回 0，不让异常穿透', async ({ window }) => {
  const res = await window.evaluate(() =>
    (globalThis.window.api.removeVideos as unknown as (v: unknown) => Promise<number>)('UF8uR6Z6KLc'),
  )
  expect(res).toBe(0)

  // 视频还在：这不是"删了但没报数"，是真的什么都没删
  await load(window, URL_A)
  expect(await listVideos(window)).toHaveLength(1)
})

/**
 * 删视频要**连带删这个视频的录音**（v2-M4 §6.4 / §4A.2，第 7 步）。
 *
 * 为什么这一条也要在 E2E 这一层验（SQL 语义单测已经覆盖了）：
 * 录音文件写在**真实的 userData 目录**下，而这一层是唯一能看到
 * "主进程拿的那个根目录和写录音时用的是不是同一个"的地方——
 * 接线接错了（比如传了 cwd）单测一个字都看不出来，表现成
 * "删了视频，文件还在那儿占着空间"。
 */
test('videos:remove 连带删这个视频的录音，别的视频的录音一个都不少', async ({
  window,
  userDataDir,
}) => {
  await load(window, URL_A)
  await load(window, URL_B)

  // 给两个视频各塞一条录音（走真实的 recording:save）
  const save = (videoId: string, unitIndex: number, size: number) =>
    window.evaluate(
      ([v, i, n]) =>
        globalThis.window.api.saveRecording({
          videoId: v as string,
          unitIndex: i as number,
          bytes: new Uint8Array(n as number).fill(7),
          durationMs: 1000,
          startMs: 0,
          endMs: 1000,
          text: 'hello',
          segSig: null,
        }),
      [videoId, unitIndex, size] as [string, number, number],
    )

  expect((await save('UF8uR6Z6KLc', 0, 2048)).ok).toBe(true)
  expect((await save('UF8uR6Z6KLc', 1, 1024)).ok).toBe(true)
  expect((await save('NQSjGEYAbJE', 0, 512)).ok).toBe(true)
  expect((await window.evaluate(() => globalThis.window.api.recordingUsage())).bytes).toBe(3584)

  const removed = await window.evaluate(() => globalThis.window.api.removeVideos(['UF8uR6Z6KLc']))
  expect(removed).toBe(1)

  // 被删的那个：索引行、文件、目录都没了
  expect(await window.evaluate(() => globalThis.window.api.listRecordings('UF8uR6Z6KLc'))).toEqual(
    [],
  )
  expect(existsSync(join(userDataDir, 'recordings', 'UF8uR6Z6KLc'))).toBe(false)
  expect(
    readDb(userDataDir, (db) =>
      db.prepare("SELECT COUNT(*) c FROM recordings WHERE video_id = 'UF8uR6Z6KLc'").get(),
    ),
  ).toEqual({ c: 0 })

  // ⚠️ 另一个视频：一条都不能少（按 video_id 删，不是清空整张表）
  const kept = await window.evaluate(() => globalThis.window.api.listRecordings('NQSjGEYAbJE'))
  expect(kept.map((e) => e.unitIndex)).toEqual([0])
  expect(readdirSync(join(userDataDir, 'recordings', 'NQSjGEYAbJE'))).toEqual(['0.wav'])

  // 占用跟着降下来，只剩另一个视频那 512 字节（上限是按总占用判的，§6.7）
  const usage = await window.evaluate(() => globalThis.window.api.recordingUsage())
  expect(usage).toMatchObject({ bytes: 512, count: 1 })
})
