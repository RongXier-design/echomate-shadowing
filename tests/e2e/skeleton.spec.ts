import { resolve } from 'node:path'
import { existsSync } from 'node:fs'
import { findYtDlpPath } from '../../electron/main/services/ytdlp'
import { test, expect, shoot } from './fixtures'

const ROOT = resolve(import.meta.dirname, '../..')

/**
 * 这次启动的应用**到底找不找得到** yt-dlp（2026-11-07）。
 *
 * ⚠️ 用的是主进程自己那套候选解析（`findYtDlpPath`），不是手写一个
 * `existsSync('resources/bin/yt-dlp')`：候选顺序哪天变了（比如 `YTDLP_PATH`
 * 的优先级、或者 userData/bin 那条），手写的判据会和应用漂开——
 * 于是这条用例要么该跑的时候跳过了，要么该跳过的时候红了。
 *
 * `binDir` 传 undefined：每条用例的 userData 都是新的临时目录，里面一定是空的。
 * cwd 用仓库根，和 `_electron.launch({ cwd: ROOT })` 一致。
 */
const DEV_YTDLP = findYtDlpPath(undefined, process.env, ROOT)

/**
 * L3：真实启动 Electron，断言骨架三项自检，并留下截图。
 * 这一条跑绿，就说明"窗口 / IPC / SQLite / yt-dlp"这条地基是通的。
 */

test('应用能启动并渲染播放页', { tag: '@smoke' }, async ({ window }) => {
  /*
    原来验的是播放页那个 <h1>影子跟读</h1>。v2-M5 第 2 步把它删了——
    页面标题的位置由顶栏左上角的品牌字接管，应用也改名叫 EchoMate（2026-12-13 又改名 Rami）。
    换成按 testid 找那个品牌字，断言**仍然是正面的**：它要求那行字
    真的渲染出来、而且内容对。
  */
  await expect(window.getByTestId('app-brand')).toHaveText('Rami')
  await expect(window.locator('[data-testid="error"]')).toHaveCount(0)
  const shot = await shoot(window, 'skeleton')
  expect(existsSync(shot)).toBe(true)
})

test('IPC 通道可用', async ({ window }) => {
  await expect(window.locator('[data-testid="check-ipc"]')).toHaveAttribute('data-ok', 'true')
})

test('SQLite 在 userData 下建库成功', async ({ window }) => {
  const row = window.locator('[data-testid="check-db"]')
  await expect(row).toHaveAttribute('data-ok', 'true')
  await expect(row.locator('.detail')).toContainText('shadow.db')
})

/**
 * 词典那一行（v2.1-M2-4 §5.6）。
 *
 * ⚠️ 它和下面「自检条在打包版里的可见性」那一组是**一对**：
 * 打包版默认把自检条藏起来，所以"词典不在"必须让 `data-degraded` 变 true，
 * 否则这行字在打包版里永远看不到（见 selfCheckDegraded 的注释）。
 */
test('自检条报出词典的条数、档位和路径', async ({ window }) => {
  const row = window.locator('[data-testid="check-dict"]')
  await expect(row).toHaveAttribute('data-ok', 'true')
  await expect(row.locator('.detail')).toContainText('词条')
  await expect(row.locator('.detail')).toContainText('档位 2')
  await expect(row.locator('.detail')).toContainText('dict.db')
})

test.describe('词典不在时', () => {
  test.use({ dictPath: '/nowhere-at-all/dict.db' })

  /** ⚠️ 词典不在要算**错误态**，这样打包版的自检条才会现身 */
  test('那一行报红，整条自检条进入错误态，而且说出去哪儿找过了', async ({ window }) => {
    const row = window.locator('[data-testid="check-dict"]')
    await expect(row).toHaveAttribute('data-ok', 'false')
    // 没有这句，"词典不在"这条提示没法操作（#53：空洞本身不会报警）
    await expect(row.locator('.detail')).toContainText('找过：')
    await expect(row.locator('.detail')).toContainText('/nowhere-at-all/dict.db')

    await expect(window.locator('.selfcheck')).toHaveAttribute('data-degraded', 'true')
  })
})

/**
 * ⚠️ **没有开发期那份二进制就跳过**（2026-11-07，Xixi 在新 MacBook 上发现）。
 *
 * M1 之后 yt-dlp 既不随包带也不随仓库带，`resources/bin/yt-dlp` 要靠
 * `npm run fetch:ytdlp` 下下来——**新机器上没有它是正常状态**（§4.1 / §4.6），
 * 自检栏那一行会如实显示「未下载（第一次抓字幕时会自动下载）」。
 * 在那种机器上照旧断言"可调用"，红的是环境、不是产品。
 *
 * ⚠️⚠️ **跳过的判据只有一个：应用自己解析不到任何候选。**
 * 二进制在、但跑不起来 / 版本号读不出来 / 探测按钮点了没反应，**一律照旧变红**。
 * 判据写成"探测失败就跳过"的话，这条用例就再也不会红了——
 * 而它是「窗口 / IPC / SQLite / yt-dlp 这条地基通不通」里的最后一环。
 *
 * ⚠️ 也**不许**为了让它变绿就在测试里自动下载（Xixi 2026-11-07 定）：
 * 跑一次离线套件顺手发 37MB 的网络请求，违背红线 ②。
 *
 * 跳过时丢掉的那一点覆盖在哪补着：「未下载」那个界面状态由打包层钉着
 * （`tests/packaged/ytdlp.spec.ts:143`，`check-ytdlp-missing` + 「下载」按钮）。
 */
test('yt-dlp 二进制可调用', async ({ window }) => {
  if (DEV_YTDLP === null) {
    // ⚠️ Playwright 的默认 reporter **不印** test.skip 的原因，只画一个 `-`。
    // 不自己说一声的话，"少跑了一条"和"这条本来就不存在"在终端上长得一样。
    console.warn(
      `[跳过]「yt-dlp 二进制可调用」：找不到 yt-dlp（YTDLP_PATH 没设、` +
        `${ROOT}/resources/bin/yt-dlp 不在）。M1 之后这是正常状态，要它的话跑 npm run fetch:ytdlp。`,
    )
  }
  test.skip(
    DEV_YTDLP === null,
    `找不到 yt-dlp（YTDLP_PATH 没设、${ROOT}/resources/bin/yt-dlp 不在）——` +
      `M1 之后这是正常状态，要它的话跑 npm run fetch:ytdlp`,
  )

  const row = window.locator('[data-testid="check-ytdlp"]')
  // 按需探测：启动时不查，避免每次开应用都 spawn 一个 37MB 的二进制。
  await expect(row).toHaveAttribute('data-probe', 'idle')

  await window.getByTestId('check-ytdlp-run').click()

  // 这个二进制冷启动本来就要好几秒，给它匹配实际耗时的余量——
  // 但它仍然要求真的拿到版本号，没有放水。
  const slow = { timeout: 45_000 }
  await expect(row).toHaveAttribute('data-ok', 'true', slow)
  await expect(row.locator('.detail')).toHaveText(/^\d{4}\.\d{2}\.\d{2}/, slow)
})

/**
 * 自检条在打包版里的可见性（v2-M6 第 2 步，BACKLOG #49）。
 *
 * 分三层验，这里是中间那层——**CSS 这一半**：
 *   · 判定逻辑（什么算"失败"）   `tests/unit/selfcheck-degraded.test.ts`
 *   · CSS 规则（什么时候藏）      ← 本组
 *   · 旗标真的传过去了            `tests/packaged/packaging.spec.ts`（只有打包版跑得到）
 *
 * ⚠️ 本组是**手动把 `data-packaged` 盖成 true** 来验 CSS 的，它证明不了
 * "打包时这个属性真的会是 true"——那一半只有打包版那条能证明。
 * 同样地，"真的有一项失败"在 dev 下造不出来：库打不开的话主进程连窗口
 * 都不会创建，根本没有界面可验。所以失败那一侧由单测覆盖真实逻辑，
 * 这里只负责"属性是 true 的时候 CSS 做对了没有"。
 */
test.describe('自检条默认不给人看', () => {
  test.use({ selfCheck: false })

  test('没设 SHADOW_SELFCHECK 时藏起来，但 data-ready 和内容都还在', async ({ window }) => {
    await expect(window.locator('[data-ready="true"]')).toHaveCount(1)
    const bar = window.locator('.selfcheck')
    await expect(bar).toHaveAttribute('data-show', 'false')
    await expect(bar).toHaveAttribute('data-degraded', 'false')
    await expect(bar).toBeHidden()
    // 藏起来不等于删掉：排查和等待逻辑都还靠它
    await expect(window.locator('[data-testid="check-db"]')).toContainText('shadow.db')
  })

  test('有一项失败时照样现身', async ({ window }) => {
    await expect(window.locator('[data-ready="true"]')).toHaveCount(1)
    const bar = window.locator('.selfcheck')
    await bar.evaluate((el) => el.setAttribute('data-degraded', 'true'))
    await expect(bar).toBeVisible()
  })
})

test.describe('自检条在打包版里的可见性', () => {
  const SELFCHECK = '.selfcheck'

  /** 盖属性前先等自检跑完：那之后组件不再 render，不会把盖上去的值刷掉 */
  async function settle(window: import('@playwright/test').Page) {
    await expect(window.locator('[data-ready="true"]')).toHaveCount(1)
  }

  test('dev 下 isPackaged 是 false，打开了 SHADOW_SELFCHECK，自检条照常显示', async ({ window }) => {
    expect(await window.evaluate(() => globalThis.window.api.isPackaged)).toBe(false)
    const bar = window.locator(SELFCHECK)
    await expect(bar).toBeVisible()
    await expect(bar).toHaveAttribute('data-packaged', 'false')
    await expect(bar).toHaveAttribute('data-show', 'true')
    await expect(bar).toHaveAttribute('data-degraded', 'false')
  })

  test('打包标记 + 一切正常 → 藏起来，但 DOM 里三样东西都还在', async ({ window }) => {
    await settle(window)
    await window.locator(SELFCHECK).evaluate((el) => el.setAttribute('data-packaged', 'true'))

    const bar = window.locator(SELFCHECK)
    await expect(bar).toBeHidden()

    // 藏起来 ≠ 删掉。下面三条正是 #49 里"不能直接删组件"的那三个理由
    await expect(bar).toHaveCount(1)
    // ① data-ready 照常置位（所有截图和等待逻辑都在等它）
    await expect(window.locator('[data-ready="true"]')).toHaveCount(1)
    // ② 元素还在 DOM 里，文本仍然取得到（toHaveText 读的是 textContent，不要求可见）
    await expect(window.locator('[data-testid="check-db"]')).toContainText('shadow.db')
    // ③ 用户看不到那条完整路径了——这就是这一步要的效果
    await expect(window.locator('[data-testid="check-db"]')).toBeHidden()
  })

  test('打包标记 + 有一项失败 → 照常显示，内容读得到', async ({ window }) => {
    await settle(window)
    await window.locator(SELFCHECK).evaluate((el) => {
      el.setAttribute('data-packaged', 'true')
      el.setAttribute('data-degraded', 'true')
    })

    /*
      启动失败时自检条是**唯一会说话的地方**（那条 data-testid="error" 就在
      这个 footer 里）。一律藏掉的话，打包版用户看到的是一片什么都没有的界面。
    */
    await expect(window.locator(SELFCHECK)).toBeVisible()
    const row = window.locator('[data-testid="check-db"]')
    await expect(row).toBeVisible()
    await expect(row.locator('.detail')).toContainText('shadow.db')
  })
})

test('渲染进程拿不到 Node API（contextIsolation 生效）', async ({ window }) => {
  const leaked = await window.evaluate(() => ({
    require: typeof (globalThis as Record<string, unknown>).require,
    process: typeof (globalThis as Record<string, unknown>).process,
    api: typeof (globalThis as Record<string, unknown>).api,
  }))
  expect(leaked.require).toBe('undefined')
  expect(leaked.process).toBe('undefined')
  expect(leaked.api).toBe('object')
})
