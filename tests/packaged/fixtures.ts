import { test as base, _electron, type ElectronApplication, type Page } from '@playwright/test'
import Database from 'better-sqlite3'
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readSync,
  rmSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { unhover } from '../unhover'

/**
 * 启动 **dist/ 里那个打好包的 .app**，而不是仓库里的源码。
 *
 * 和 tests/e2e/fixtures.ts 长得像，但有两处刻意不一样，正是这两处
 * 决定了它能发现"dev 下好好的、装完打不开"那一类问题：
 *
 *   1. executablePath 指向 .app/Contents/MacOS/<name>，args 为空。
 *      源码那一组是 `electron <项目目录>`，走的是完全不同的加载路径
 *      （没有 asar、渲染进程从 out/ 直接读、resources 就在 cwd 底下）。
 *
 *   2. **cwd 设成 '/'，并清掉 YTDLP_PATH。**
 *      `ytDlpCandidates` 的候选是：环境变量 → userData 里下载的 / 包里带的（取新的）
 *      → `cwd()/resources/bin`。在项目目录里启动的话，cwd 那一条永远兜得住，
 *      YTDLP_PATH 更是排在最前——有这两样在，**"包里那份到底能不能用"就验不到了**：
 *      extraResources 没打进去、主进程没去 resourcesPath 找，应用都照样有 yt-dlp 可用。
 *      装到 /Applications 的应用 cwd 是 '/'，那里什么都没有。
 *
 *      （这一条的含义跟着产品变过两次：v2 防"extraResources 打没打进去验不到"；
 *      v2.1 包里不带了，防的是"还没下载这个状态造不出来"；v2.1.1 又带回来，回到第一种。）
 */

const ROOT = resolve(import.meta.dirname, '../..')
export const SCREENSHOT_DIR = join(ROOT, 'artifacts', 'screenshots')
export const CAPTIONS_FIXTURE = join(ROOT, 'tests', 'fixtures', 'stanford-en.json3')
export const PUNCTUATED_CAPTIONS_FIXTURE = join(ROOT, 'tests', 'fixtures', 'punctuated-en.json3')

/**
 * 找出打好的 .app。不写死名字：`productName` 以后可能改（v2-M5 就改了一次）。
 *
 * ⚠️ **同一个目录里出现两个 .app 必须当场报错，不能挑一个用**（v2-M5 加的）。
 * 改名那次踩到了：`productName` 从「影子跟读」改成 EchoMate 之后重新打包，
 * electron-builder 产出 `EchoMate.app`，而上一次的 `影子跟读.app` 还躺在
 * `dist/mac-arm64/` 里——原来这里是 `.find(...)` 取第一个，于是整套
 * `e2e:packaged` 有可能启动的是**那个旧包**，全绿而什么都没验到，
 * 恰恰在"验证改名有没有出事"这件事上静默失效。
 * 所以宁可红在这里，也不要绿在一个错的 bundle 上。
 */
export function findPackagedApp(): { appDir: string; executable: string } {
  const dist = join(ROOT, 'dist')
  if (!existsSync(dist)) {
    throw new Error('dist/ 不存在。先跑 npm run dist:dir（或 npm run e2e:packaged）。')
  }

  const macDirs = readdirSync(dist).filter((d) => d.startsWith('mac'))
  for (const d of macDirs) {
    const bundles = readdirSync(join(dist, d)).filter((f) => f.endsWith('.app'))
    if (bundles.length === 0) continue
    if (bundles.length > 1) {
      throw new Error(
        `${join(dist, d)} 下有 ${bundles.length} 个 .app：${bundles.join('、')}\n` +
          '多半是改过 productName、旧名字那个包没被清掉。' +
          '挑一个用的话这一整套可能是在旧包上跑的（全绿但什么都没验到）。\n' +
          '先 rm -rf dist/mac-arm64，再跑 npm run dist:dir。',
      )
    }

    const bundle = bundles[0]
    const appDir = join(dist, d, bundle)
    const name = bundle.replace(/\.app$/, '')
    const executable = join(appDir, 'Contents', 'MacOS', name)
    if (existsSync(executable)) return { appDir, executable }
  }

  throw new Error(`在 ${dist} 下找不到可执行的 .app。先跑 npm run dist:dir。`)
}

interface Options {
  fakePlayer: boolean
  /** json3 文件路径用替身；null 表示走真实 yt-dlp（@live 专用）*/
  fixtureCaptions: string | null
  fakeLlm: 'ok' | 'flaky' | 'bad' | 'auth' | null
  fakeDict: boolean | 'none' | null
  punctuate: boolean
  /**
   * 给 Chromium 一个**合成麦克风**。VAD 那组用。
   *
   * 没有它这组就是碰运气：开发机上只要没插麦克风（比如接着外接显示器的
   * Mac mini），`getUserMedia` 直接 `NotFoundError`，红的是"这台机器没麦克风"
   * 而不是"打包后 VAD 挂了"——**两者在报错里长得一模一样**。
   *
   * ⚠️ 只给**设备**不给**内容**：`--use-file-for-fake-audio-capture` 在 Electron 下
   * 不生效（M4 实测：帧照常流动，内容恒为静音）。所以这一层验得到
   * "模型和 wasm 后端在打包产物里起不起得来"，验不到"认不认得出人声"——
   * 后者只能真人对着麦克风试（见 VERIFY 的手测步骤）。
   *
   * 默认 false：其余用例保持和真实启动一字不差。
   */
  fakeMic: boolean
  /**
   * yt-dlp 的下载源换成一个**本地 http server**（手动更新那几条用例）。
   *
   * 和 `SHADOW_FAKE_LLM` / `SHADOW_FAKE_DICT` 是同一类旋钮：它一设上，
   * provisioner 就不是真实网络出口了，所以网络闸不拦它（见 no-network.ts
   * 那段"真身 vs 替身的决策点"）。
   *
   * 这是整组打包用例里分量最重的一个缝：除了"真网络"那一下，
   * **解析重定向、流式 sha256、原子改名、chmod、`--version` 自检每一步都真跑**。
   *
   * null（默认）= 不设，走真实 GitHub（而网络闸会拦住，所以默认跑法下
   * 根本不会联网）。
   */
  ytdlpBaseUrl: string | null
  /**
   * `dict.db` 的路径，设了就是**唯一**候选。
   * 指向一个不存在的文件 = 在打包版上造出"词典不在"（v2.1-M2-4）。
   */
  dictPath: string | null
}

/**
 * 起一个打包版应用实例。
 *
 * 抽出来是为了**重启**（v2-M6 第 3 步）：「设置重启后还在不在」这类用例
 * 需要在同一个 `userDataDir` 上先后起两次，而 `app` fixture 是一个用例一次。
 * 这里是那段启动逻辑的**唯一一份**——fixture 自己也调它，省得两条路慢慢长歪。
 *
 * 用它自己起的实例**要自己关**。这种用例不要再去声明 `app` / `window`
 * fixture，否则 fixture 也会起一个、也会去关，一个用例里两个实例互相打架。
 */
export async function launchPackaged(
  userDataDir: string,
  // 缺省值和下面 fixture 的 option 默认值保持一致（两处都写着同一套，改一处要看另一处）
  opts: Partial<Options> = {},
): Promise<ElectronApplication> {
  const {
    fakePlayer = true,
    fixtureCaptions = CAPTIONS_FIXTURE,
    fakeLlm = 'ok',
    fakeDict = true,
    punctuate = true,
    fakeMic = false,
    ytdlpBaseUrl = null,
    dictPath = null,
  } = opts
  const { executable } = findPackagedApp()

  const env: Record<string, string> = {
    ...Object.fromEntries(
      Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined),
    ),
    SHADOW_USER_DATA: userDataDir,
    SHADOW_FAKE_PLAYER: fakePlayer ? '1' : '0',
    SHADOW_PUNCTUATE: punctuate ? '1' : '0',
  }

  // ⚠️ 这一条是这个文件存在的一半理由，理由见文件头第 2 点。
  // 有它在，yt-dlp 永远从环境变量来，包里那份有没有、能不能用就验不到了。
  delete env.YTDLP_PATH

  if (fixtureCaptions === null) delete env.SHADOW_FIXTURE_CAPTIONS
  else env.SHADOW_FIXTURE_CAPTIONS = fixtureCaptions

  if (fakeLlm === null) delete env.SHADOW_FAKE_LLM
  else env.SHADOW_FAKE_LLM = fakeLlm

  if (fakeDict === null) delete env.SHADOW_FAKE_DICT
  else env.SHADOW_FAKE_DICT = fakeDict === 'none' ? 'none' : '1'

  /*
    词典路径（v2.1-M2-4）。设了就是**唯一**候选（见 dictPathCandidates 的注释），
    所以指向一个不存在的文件就能在打包版上造出"词典不在"——
    而那是打包后最可能真出问题的一环（extraResources + process.resourcesPath）。
  */
  if (dictPath === null) delete env.SHADOW_DICT_PATH
  else env.SHADOW_DICT_PATH = dictPath

  if (ytdlpBaseUrl === null) delete env.SHADOW_YTDLP_BASE_URL
  else env.SHADOW_YTDLP_BASE_URL = ytdlpBaseUrl

  // 代码层网络闸（v2 §2.1）。和 tests/e2e/fixtures.ts 同一条口径：
  // 只有 LIVE=1 才放行真实出口，默认跑法下真身一构造就抛
  if (process.env.LIVE === '1') delete env.SHADOW_NO_NETWORK
  else env.SHADOW_NO_NETWORK = '1'

  return _electron.launch({
    executablePath: executable,
    // 不加 --use-fake-ui-for-media-stream：授权与否交给主进程那个
    // setPermissionRequestHandler 决定，和线上同一条路
    args: fakeMic ? ['--use-fake-device-for-media-stream'] : [],
    // 装到 /Applications 之后就是这个样子：cwd 跟项目目录没有半点关系
    cwd: '/',
    env,
  })
}

export const test = base.extend<
  Options & { userDataDir: string; app: ElectronApplication; window: Page }
>({
  fakePlayer: [true, { option: true }],
  fixtureCaptions: [CAPTIONS_FIXTURE, { option: true }],
  fakeLlm: ['ok', { option: true }],
  fakeDict: [true, { option: true }],
  punctuate: [true, { option: true }],
  fakeMic: [false, { option: true }],
  ytdlpBaseUrl: [null, { option: true }],

  userDataDir: async ({}, use) => {
    const dir = mkdtempSync(join(tmpdir(), 'shadow-packaged-'))
    await use(dir)
    rmSync(dir, { recursive: true, force: true })
  },

  app: async (
    {
      fakePlayer,
      fixtureCaptions,
      fakeLlm,
      fakeDict,
      punctuate,
      fakeMic,
      ytdlpBaseUrl,
      userDataDir,
    },
    use,
  ) => {
    const app = await launchPackaged(userDataDir, {
      fakePlayer,
      fixtureCaptions,
      fakeLlm,
      fakeDict,
      punctuate,
      fakeMic,
      ytdlpBaseUrl,
    })
    await use(app)
    await app.close()
  },

  window: async ({ app }, use) => {
    const window = await app.firstWindow()
    await window.waitForLoadState('domcontentloaded')

    // 一上来就把指针挪开，理由见 ../unhover.ts（BACKLOG #54）
    await unhover(window)

    const crashes: string[] = []
    window.on('pageerror', (e) => crashes.push(e.message))

    await use(window)

    if (crashes.length > 0) {
      throw new Error(`渲染进程抛出未捕获异常：\n${crashes.join('\n')}`)
    }
  },
})

export const expect = test.expect
// 用例从 './fixtures' 一处拿齐，不用再记第二个路径
export { unhover } from '../unhover'

export async function waitReady(page: Page): Promise<void> {
  await page.locator('[data-ready="true"]:visible').first().waitFor({ state: 'visible' })
}

/**
 * 展开字幕信息「更多…」浮层（v2-M5 第 4 步把那排徽章收了进去）。
 *
 * 和 `tests/e2e/fixtures.ts` 里那个是同一份逻辑。**没有抽成共用模块**：
 * 这两套 fixtures 是刻意分开的（一套启动源码、一套启动 .app，见文件头），
 * 让它们互相 import 会把两条启动路径又绑回一起。两处各二十行，
 * 重复的代价小于耦合的代价。
 *
 * ⚠️ 这个助手改的**只是"怎么找到元素"**。浮层里的 testid、文案、data-*
 * 和搬家之前一个字不差，断言本身一条都没放宽。
 */
export async function openTranscriptInfo(page: Page): Promise<void> {
  const pop = page.getByTestId('transcript-info')
  if (await pop.isVisible()) return
  await page.getByTestId('transcript-more').click()
  await pop.waitFor()
}

/**
 * 收起浮层。
 *
 * ⚠️ **验完一定要收**：它是 absolute 定位、盖在全文右上角，开着不关的话
 * 后面点那一片的东西会被挡住，而报错只说"元素不可见"（v2-M5 第 4 步踩过）。
 */
export async function closeTranscriptInfo(page: Page): Promise<void> {
  const pop = page.getByTestId('transcript-info')
  if (!(await pop.isVisible())) return
  await page.keyboard.press('Escape')
  await pop.waitFor({ state: 'detached' })
}

export async function shoot(page: Page, name: string): Promise<string> {
  await waitReady(page)
  mkdirSync(SCREENSHOT_DIR, { recursive: true })
  const path = join(SCREENSHOT_DIR, `${name}.png`)
  await page.screenshot({ path, fullPage: true })
  return path
}

export function readDb<T>(userDataDir: string, fn: (db: Database.Database) => T): T {
  const db = new Database(join(userDataDir, 'shadow.db'), { readonly: true })
  try {
    return fn(db)
  } finally {
    db.close()
  }
}

/**
 * 应用开着时**写**库（v2.1-M7-2）。和 `tests/e2e/fixtures.ts` 的 `writeDb` 同一份写法：
 * WAL 下另开一个连接写、`busy_timeout` 等主进程那边的写锁。
 *
 * 只给两类用途：种「真实启动过一次」之后的数据（`insertBulkVocab` 会先断言
 * `migration.v21.purged = '1'`）、以及「改库里那行成标记串」的阳性对照（TDD §6.9 (a)）。
 */
export function writeDb<T>(userDataDir: string, fn: (db: Database.Database) => T): T {
  const db = new Database(join(userDataDir, 'shadow.db'))
  db.pragma('busy_timeout = 5000')
  try {
    return fn(db)
  } finally {
    db.close()
  }
}

/** `app.asar` 的头部：目录树 + 每个文件在数据区里的位置 */
export interface AsarNode {
  files?: Record<string, AsarNode>
  size?: number
  offset?: string
  /** true = 这个文件**不在 archive 里**，被放到了同级的 app.asar.unpacked/ 下 */
  unpacked?: boolean
}

/**
 * 读出 `app.asar` 的头部。**不引 `@electron/asar`**：它是 electron-builder 的
 * 传递依赖，package.json 里没声明过——拿它来验打包产物，等于用一个
 * 自己都不保证会在的东西去验。格式本身很小：
 *
 *   [0..4)   = 4
 *   [4..8)   = 头部 pickle 大小（文件数据区从 8 + 这个值开始）
 *   [12..16) = JSON 头的字节数，JSON 从 16 开始
 *   每个条目的 offset 是**相对文件数据区**的
 *
 * 实现对过账：和 `@electron/asar` 在两个文件上逐字节一致（403B 的
 * package.json 和 112KB 的 out/main/index.js）。
 */
export function readAsarHeader(asarPath: string): { header: AsarNode; dataStart: number } {
  const fd = openSync(asarPath, 'r')
  try {
    const head = Buffer.alloc(16)
    readSync(fd, head, 0, 16, 0)
    const json = Buffer.alloc(head.readUInt32LE(12))
    readSync(fd, json, 0, json.length, 16)
    return {
      header: JSON.parse(json.toString('utf8')) as AsarNode,
      dataStart: 8 + head.readUInt32LE(4),
    }
  } finally {
    closeSync(fd)
  }
}

export async function loadVideo(page: Page, url: string, timeout = 30_000): Promise<void> {
  await page.getByTestId('url-input').fill(url)
  await page.getByTestId('load-button').click()
  await page.locator('[data-testid="player-status"][data-status="ready"]').waitFor({ timeout })
}

/** 双击第 index 句的开头选中第一个词，返回实际被选中的词 */
export async function selectFirstWord(page: Page, index = 0): Promise<string> {
  const loc = page.getByTestId('sentence').nth(index)
  await loc.scrollIntoViewIfNeeded()
  const position = await loc.evaluate((el) => {
    const box = el.getBoundingClientRect()
    const first = el.getClientRects()[0]
    return { x: first.left - box.left + 4, y: first.top - box.top + first.height / 2 }
  })
  await loc.dblclick({ position })

  const trigger = page.getByTestId('lookup-trigger')
  await trigger.waitFor()
  return (await trigger.getAttribute('data-term')) ?? ''
}
