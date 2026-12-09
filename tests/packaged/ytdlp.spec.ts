import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, findPackagedApp, launchPackaged, loadVideo, readDb, test } from './fixtures'

/**
 * 打包版里的 yt-dlp：包里带着一份，下载只用来更新（v2.1.1）。
 *
 * ## 这一组的前提变过
 *
 * v2.1 包里不带 yt-dlp，这个文件原来验的是"第一次启动还没下载"：状态是 missing、
 * 应用照常能用、点「下载」能把整条流程跑完。v2.1.1 把它打回了包里（理由见
 * electron-builder.yml 的 extraResources），于是**"还没有 yt-dlp"这个状态在打包版里
 * 不存在了**，这一组改成验新的承诺：
 *
 *   ① 第一次启动就是 ready，用的是包里那份；
 *   ② 用它**不联网**——`ensure` 一个请求都不发（假 GitHub 数着）；
 *   ③ 手动更新（`ensure({ force: true })`）把整条下载流程真跑一遍，下到 userData，
 *      之后用的是新下的那份；
 *   ④ 更新失败的三种情况各报各的码、不留残骸，而且**照旧能用包里那份**。
 *
 * fixtures 已经把 `YTDLP_PATH` 清掉、cwd 设成 `/`，所以这里的 ready 只可能来自包里那份。
 *
 * ## ⚠️ 这一层验不到的两件事（§2.4）
 *
 *   · **后台的"到期才检查更新"**：它由启动预热触发，而测试环境里预热整个不做
 *     （网络闸开着或下载源是替身，见 prewarmYtDlp），也没有对应的 IPC。
 *     7 天节流、有新版才下、失败静默这些全在 `tests/unit/ytdlp-provision.test.ts`。
 *     打包层能证明的是它复用的那条下载路径（③④）在打包产物里是通的。
 *   · `captions:fetch` 走到**真实** `YtDlpCaptionsSource.fetch()`：打包层的 captions source
 *     永远是 fixture（网络闸拦着真身）。它由 `tests/unit/captions-source-ytdlp.test.ts`
 *     和 `@live` 那条盯着。
 */

const VIDEO = 'https://www.youtube.com/watch?v=UF8uR6Z6KLc'

/**
 * 假 GitHub 上的"最新版"。**必须比包里那份新**：下到 userData 的那份要 tag 更新才会被用上
 * （候选顺序见 ytdlp.ts），所以取一个真实发布永远追不上的日期。
 */
const TAG = '2099.01.01'
/** 冒充下载回来的 yt-dlp：一个真能跑、会打印版本号的脚本。`--version` 自检要真过 */
const FAKE_BINARY = `#!/bin/sh\necho ${TAG}\n`
/**
 * 下载的是**文件夹版**的 zip（`yt-dlp_macos.zip`），打包版主进程会用真的 `ditto` 解开它，
 * 所以这里得给一个真的 zip：里面只有一个叫 `yt-dlp_macos` 的可执行脚本。
 * 用 `ditto -c -k` 打，和主进程解压用的是同一个工具，可执行位能原样带过去。
 */
function makeFakeZip(): Buffer {
  const src = mkdtempSync(join(tmpdir(), 'fake-ytdlp-src-'))
  writeFileSync(join(src, 'yt-dlp_macos'), FAKE_BINARY)
  chmodSync(join(src, 'yt-dlp_macos'), 0o755)
  const zip = join(mkdtempSync(join(tmpdir(), 'fake-ytdlp-zip-')), 'yt-dlp_macos.zip')
  execFileSync('/usr/bin/ditto', ['-c', '-k', src, zip])
  return readFileSync(zip)
}
const FAKE_ZIP = makeFakeZip()
const FAKE_SHA = createHash('sha256').update(FAKE_ZIP).digest('hex')

/** 包里那份（`Contents/Resources/bin/yt-dlp_macos/`） */
const BUNDLED_DIR = join(findPackagedApp().appDir, 'Contents/Resources/bin/yt-dlp_macos')
const BUNDLED_EXE = join(BUNDLED_DIR, 'yt-dlp_macos')
const BUNDLED_TAG = readFileSync(join(BUNDLED_DIR, '.tag'), 'utf8').trim()

/**
 * 先把包里那份跑热。新文件第一次运行要被系统扫一遍（实测最长 24 秒），而应用里
 * 问版本号的超时是 20 秒——不先跑一次的话，单独跑这个文件时下面断言版本号的用例
 * 会因为"这台机器刚打完包"而红。包里那份能不能跑由 slimming.spec.ts 正面断言。
 */
test.beforeAll(() => {
  spawnSync(BUNDLED_EXE, ['--version'], { timeout: 120_000, cwd: '/' })
})

type Flavor = 'ok' | 'notfound' | 'badsum' | 'truncate'

/**
 * 假 GitHub release。
 *
 * ⚠️ 它和单测里那个假 `fetch` 不是重复：那边换掉的是 `fetch` 函数本身，
 * 这边是**真的 http**，走的是打包版主进程里真实的 `fetch`、真实的流读取、
 * 真实的文件写入和 `execFile`。除了"真网络"那一下，每一步都真跑。
 */
async function startFakeGithub(
  flavor: Flavor,
): Promise<{ baseUrl: string; close: () => void; requests: string[] }> {
  /** 收到过的每一个请求。"不联网"是靠它为空来证明的 */
  const requests: string[] = []
  const server: Server = createServer((req, res) => {
    const url = req.url ?? ''
    requests.push(url)

    // 第一跳：latest/download/<asset> → 带 tag 的 URL。
    // provisioner 只看这一跳的 Location，从里面解析 tag（§4.2 的竞态修复）
    if (url.includes('/latest/download/')) {
      res.writeHead(302, { location: `/releases/download/${TAG}/yt-dlp_macos.zip` })
      res.end()
      return
    }

    if (url.endsWith('SHA2-256SUMS')) {
      const sum = flavor === 'badsum' ? 'f'.repeat(64) : FAKE_SHA
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end(`${'a'.repeat(64)}  yt-dlp.exe\n${sum}  yt-dlp_macos.zip\n`)
      return
    }

    if (url.endsWith('yt-dlp_macos.zip')) {
      if (flavor === 'notfound') {
        res.writeHead(404)
        res.end('Not Found')
        return
      }
      if (flavor === 'truncate') {
        // Content-Length 说全长，实际只给一半然后掐断 —— 典型的中途断流。
        // ⚠️ 按 §4.2 断流会**自动重试一次**，所以这个分支每次都掐，
        // 两次都断之后才该报错
        res.writeHead(200, { 'content-length': String(FAKE_ZIP.length) })
        res.write(FAKE_ZIP.subarray(0, 5))
        res.destroy()
        return
      }
      res.writeHead(200, { 'content-length': String(FAKE_ZIP.length) })
      res.end(FAKE_ZIP)
      return
    }

    res.writeHead(404)
    res.end()
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  return {
    baseUrl: `http://127.0.0.1:${port}/releases`,
    close: () => server.close(),
    requests,
  }
}

/** userData/bin 下的残骸。失败路径每一条都要查 */
function partFiles(userDataDir: string): string[] {
  const dir = join(userDataDir, 'bin')
  if (!existsSync(dir)) return []
  return readdirSync(dir).filter((f) => f.includes('.part'))
}

// ---------------------------------------------------------------------------
// ① 第一次启动：包里那份直接可用
// ---------------------------------------------------------------------------

test.describe('第一次启动：用的是包里那份', () => {
  test('应用正常起来，状态是 ready，路径在 .app 里面，版本和 .tag 一致', async ({
    window,
    userDataDir,
  }) => {
    await expect(window.getByTestId('play-page')).toBeVisible()

    const status = await window.evaluate(() => globalThis.window.api.ytdlpStatus())
    expect(status).toMatchObject({ state: 'ready', path: BUNDLED_EXE, version: BUNDLED_TAG })

    // 全新的 userData 里什么都没下
    expect(existsSync(join(userDataDir, 'bin'))).toBe(false)
  })

  /**
   * ⚠️ 这条是**正面断言文案**，不是只看 `data-ok=true`：自检栏要显示版本号，
   * 而且「未下载」和「下载」按钮都不该出现——包里带着它，再说"未下载"就是在说瞎话。
   *
   * ## ⚠️ 这条用例验的是 **markup，不是用户看得到的东西**
   *
   * **打包版里自检栏整条是 `display:none`**（#49 / v2-M6：`data-packaged='true'` 且
   * 不降级时藏起来，因为 SQLite 那一行会显示数据库完整路径）。所以：
   *   · 点不动它 —— 这里只能用 `dispatchEvent('click')` 直接派发 DOM 事件；
   *   · 断言只能用 `toBeAttached()`，不能用 `toBeVisible()`。
   */
  test('自检栏点「检查」之后是 ✓ 加版本号，没有「未下载」', async ({ window }) => {
    // ⚠️ 不能 .click()：打包版里这条栏是 display:none（见上面注释）
    await window.getByTestId('check-ytdlp-run').dispatchEvent('click')

    const row = window.locator('[data-testid="check-ytdlp"][data-probe="done"]')
    await expect(row).toBeAttached()
    await expect(row).toHaveAttribute('data-state', 'ready')
    await expect(row).toHaveAttribute('data-ok', 'true')
    await expect(row).toContainText(BUNDLED_TAG)

    await expect(window.getByTestId('check-ytdlp-missing')).toHaveCount(0)
    await expect(window.getByTestId('check-ytdlp-download')).toHaveCount(0)
  })
})

// ---------------------------------------------------------------------------
// ② 用包里那份不联网
// ---------------------------------------------------------------------------

/**
 * ⚠️ **这条是把 yt-dlp 打回包里的全部意义**：首次使用不依赖下载。
 *
 * 下载源指向假 GitHub（它数着请求），所以 provisioner 是**真身**、下载是做得到的——
 * 在这个前提下 `ensure()` 仍然一个请求都不发，才说明"不下载"是它自己的决定，
 * 而不是因为网络闸拦着。哪天 ensure 里又加回"userData 里没有就下载"，这条立刻变红。
 */
test('ensure 立刻给出包里那份，一个请求都不发，userData 里什么都没落', async ({
  userDataDir,
}) => {
  const github = await startFakeGithub('ok')
  const app = await launchPackaged(userDataDir, { ytdlpBaseUrl: github.baseUrl })
  try {
    const page = await app.firstWindow()
    await page.waitForLoadState('domcontentloaded')

    const res = await page.evaluate(() => globalThis.window.api.ensureYtdlp())
    expect(res).toMatchObject({ ok: true, status: { state: 'ready', path: BUNDLED_EXE } })

    expect(github.requests, 'ensure 不该为"第一次"联网').toEqual([])
    expect(existsSync(join(userDataDir, 'bin', 'yt-dlp_macos'))).toBe(false)
    expect(partFiles(userDataDir)).toEqual([])
  } finally {
    await app.close()
    github.close()
  }
})

/**
 * 已缓存的视频：重启之后照常打开，全程不碰下载。
 *
 * v2.1 时这条是"包里不带 yt-dlp"成立的全部前提（回播不能要求 yt-dlp）。现在包里带着，
 * 前提没那么吃紧了，但它盯的那件事仍然要成立：**打开缓存视频不该触发任何下载**——
 * 哪天有人把 provisioner 挪到 IPC 层并顺手加了"顺便更新一下"，这里会看到请求。
 */
test('已缓存的视频：重启之后照常打开，没有为它发任何下载请求', async ({ userDataDir }) => {
  const github = await startFakeGithub('ok')
  try {
    // 第一段：抓一次进库（走 fixture 替身，不碰网络）
    const first = await launchPackaged(userDataDir, { ytdlpBaseUrl: github.baseUrl })
    try {
      const page = await first.firstWindow()
      await page.waitForLoadState('domcontentloaded')
      await loadVideo(page, VIDEO)
    } finally {
      await first.close()
    }

    // 库里真的有了。不查这一步的话，下面"打开成功"可能只是又抓了一遍
    const rows = readDb(userDataDir, (db) =>
      db.prepare('select count(*) as n from videos').get() as { n: number },
    )
    expect(rows.n).toBe(1)

    // 第二段：同一个 userData 重启，从视频库点开
    const second = await launchPackaged(userDataDir, { ytdlpBaseUrl: github.baseUrl })
    try {
      const page = await second.firstWindow()
      await page.waitForLoadState('domcontentloaded')

      await page
        .locator('[data-testid="library-item"][data-video-id="UF8uR6Z6KLc"]')
        .getByTestId('library-open')
        .click()
      await expect(page.locator('[data-testid="player-status"][data-status="ready"]')).toBeVisible()

      expect(github.requests).toEqual([])
      expect(existsSync(join(userDataDir, 'bin', 'yt-dlp_macos'))).toBe(false)
      expect(partFiles(userDataDir)).toEqual([])
    } finally {
      await second.close()
    }
  } finally {
    github.close()
  }
})

// ---------------------------------------------------------------------------
// ③ 手动更新：下载流程跑完整的一遍（假服务器，真文件系统）
// ---------------------------------------------------------------------------

/**
 * 后台更新和手动更新走的是**同一条**下载路径，区别只在谁触发、推不推进度。
 * 这里用 force 把它在打包产物里真跑一遍：主进程里真实的 fetch、流式 sha256、
 * 真的 `ditto` 解压、暂存目录里自检、原子替换、写 tag。
 */
test('更新（force）：解析重定向 → 校验 sha256 → ditto 解压 → 自检 → 落到 userData，之后用新的', async ({
  userDataDir,
}) => {
  const github = await startFakeGithub('ok')
  const app = await launchPackaged(userDataDir, { ytdlpBaseUrl: github.baseUrl })
  try {
    const page = await app.firstWindow()
    await page.waitForLoadState('domcontentloaded')

    const res = await page.evaluate(() => globalThis.window.api.ensureYtdlp({ force: true }))
    expect(res).toMatchObject({ ok: true })

    const bin = join(userDataDir, 'bin', 'yt-dlp_macos', 'yt-dlp_macos')
    expect(existsSync(bin), 'yt-dlp 没落到 userData/bin 下').toBe(true)
    expect(readFileSync(bin, 'utf8')).toBe(FAKE_BINARY)
    // 可执行位：丢了就是"抓字幕永远 EACCES"，而文件明明在
    expect(statSync(bin).mode & 0o111).toBeGreaterThan(0)
    // tag 记在旁边：下次启动靠它知道这份比包里的新
    expect(readFileSync(join(userDataDir, 'bin', 'yt-dlp_macos', '.tag'), 'utf8').trim()).toBe(TAG)
    // 临时文件要清干净，不能把 .part 留在 userData 里
    expect(partFiles(userDataDir)).toEqual([])
    // 包里那份一个字节都不许动（它在应用的签名里封着）
    expect(readFileSync(join(BUNDLED_DIR, '.tag'), 'utf8').trim()).toBe(BUNDLED_TAG)

    // 之后用的是新下的那份：tag 比包里的新
    const status = await page.evaluate(() => globalThis.window.api.ytdlpStatus())
    expect(status).toMatchObject({ state: 'ready', path: bin, version: TAG })

    /*
      自检栏那一行**自己**跟着变，不用点「检查」：SelfCheck.tsx 收到进度的 `null`
      （下载结束）时 `shouldRecheckYtdlp` 自己重查。断言「没人点也已经是 ready、
      显示的是新版本号」，并且「检查」按钮不在。
      打包版里这条栏是藏着的（data-packaged），所以只能用 toBeAttached，不能 toBeVisible。
    */
    const row = page.locator('[data-testid="check-ytdlp"][data-probe="done"]')
    await expect(row).toBeAttached()
    await expect(row).toHaveAttribute('data-state', 'ready')
    await expect(row).toHaveAttribute('data-ok', 'true')
    await expect(row).toContainText(TAG)
    await expect(page.getByTestId('check-ytdlp-run')).toHaveCount(0)
  } finally {
    await app.close()
    github.close()
  }

  // 重启之后仍然用下载的那份：靠的是落在盘上的 tag，不是进程里的状态
  const again = await launchPackaged(userDataDir)
  try {
    const page = await again.firstWindow()
    await page.waitForLoadState('domcontentloaded')
    const status = await page.evaluate(() => globalThis.window.api.ytdlpStatus())
    expect(status).toMatchObject({
      state: 'ready',
      path: join(userDataDir, 'bin', 'yt-dlp_macos', 'yt-dlp_macos'),
    })
  } finally {
    await again.close()
  }
})

// ---------------------------------------------------------------------------
// ④ 更新的三种失败：各自说清楚，不留残骸，而且照旧能用包里那份
// ---------------------------------------------------------------------------

test.describe('更新失败：三种各报各的码，包里那份照旧可用', () => {
  for (const [flavor, code, hint] of [
    ['notfound', 'YTDLP_DOWNLOAD', '404：多半是上游改了资产名'],
    ['badsum', 'YTDLP_CHECKSUM', '校验不过：不自动重试，直接报错'],
    /*
      ⚠️ 断流是 `YTDLP_NETWORK` 而不是 `YTDLP_DOWNLOAD`。它走的是"抖动 → 自动重试一次 →
      两次都断"那条路，最终错误由 TransientError 转成 `YTDLP_NETWORK` 并带上
      "已自动重试一次"——对用户来说那确实是网络问题，不是"下载源出事了"。
    */
    ['truncate', 'YTDLP_NETWORK', '两次都断流之后才报错（断流会自动重试一次）'],
  ] as const) {
    test(`${flavor} → ${code}（${hint}）`, async ({ userDataDir }) => {
      const github = await startFakeGithub(flavor)
      const app = await launchPackaged(userDataDir, { ytdlpBaseUrl: github.baseUrl })
      try {
        const page = await app.firstWindow()
        await page.waitForLoadState('domcontentloaded')

        const res = await page.evaluate(() => globalThis.window.api.ensureYtdlp({ force: true }))
        expect(res).toMatchObject({ ok: false, error: { code } })

        // 失败一律**不留残骸**，而且没把半份留在目标位置上
        expect(partFiles(userDataDir)).toEqual([])
        expect(existsSync(join(userDataDir, 'bin', 'yt-dlp_macos'))).toBe(false)

        // ⚠️ 更新没成不等于没得用：状态仍然是 ready，指着包里那份
        const status = await page.evaluate(() => globalThis.window.api.ytdlpStatus())
        expect(status).toMatchObject({ state: 'ready', path: BUNDLED_EXE })
        const ensured = await page.evaluate(() => globalThis.window.api.ensureYtdlp())
        expect(ensured).toMatchObject({ ok: true, status: { path: BUNDLED_EXE } })
      } finally {
        await app.close()
        github.close()
      }
    })
  }
})
