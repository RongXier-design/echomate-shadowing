import { spawnSync } from 'node:child_process'
import {
  closeSync,
  existsSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  expect,
  findPackagedApp,
  launchPackaged,
  readAsarHeader,
  test,
  waitReady,
  type AsarNode,
} from './fixtures'

/**
 * 从 `app.asar` 里读出一个文件，**不落盘**。
 *
 * ⚠️ 不要用 `npx asar extract-file`：它把抽出来的文件写到**当前工作目录**，
 * 在项目根目录跑一次 `asar extract-file app.asar package.json`
 * 就会把仓库里那份 package.json 覆盖成 asar 里的精简版。
 * 2026-10-21 踩了两次（见 TDD §7C）。
 *
 * 头部怎么解析、为什么不引 `@electron/asar`，见 fixtures.ts 的 readAsarHeader。
 */
function readFromAsar(asarPath: string, entryPath: string): string | null {
  const { header, dataStart } = readAsarHeader(asarPath)
  const entry = entryPath
    .split('/')
    .reduce<AsarNode | undefined>((node, part) => node?.files?.[part], header)
  if (entry?.size === undefined || entry.offset === undefined) return null

  const fd = openSync(asarPath, 'r')
  try {
    const body = Buffer.alloc(entry.size)
    readSync(fd, body, 0, entry.size, dataStart + Number(entry.offset))
    return body.toString('utf8')
  } finally {
    closeSync(fd)
  }
}

/**
 * 仓库里当前的版本号。
 *
 * **不写死。** 写死的话每次升版本这条都会红一次，而它真正想验的
 * 不是"版本号等于某个字面量"，是"**打包出来的那个 .app 和仓库同版本**"——
 * 也就是"这个 .app 是不是当前代码打的"。从 package.json 读过来比，
 * 既表达了那个意图，也不会随版本号腐烂。
 * （v1.0.0 升级时就现场红过一次，就是写死害的。）
 */
const PKG_VERSION = (
  JSON.parse(
    readFileSync(resolve(import.meta.dirname, '../..', 'package.json'), 'utf8'),
  ) as { version: string }
).version

/**
 * 打包本身的验收（TDD §8 + §10 的"原生模块 ABI"那一行）。
 *
 * 这一组不验业务功能，只验**打包这件事有没有做对**：
 * 原生模块能不能在 Electron 的 ABI 下加载、yt-dlp 有没有进包且找得到、
 * safeStorage 在签过名的 bundle 里还能不能用、渲染进程能不能从 asar 里伺服出来。
 *
 * 这四件事在 dev 下全都是绿的，而它们恰恰是"装完打不开"的四个常见原因。
 */

test.describe('打包产物', () => {
  test('启动起来的确实是打好包的应用，不是源码', async ({ app }) => {
    const info = await app.evaluate(async ({ app: electronApp }) => ({
      isPackaged: electronApp.isPackaged,
      resourcesPath: process.resourcesPath,
      execPath: process.execPath,
      cwd: process.cwd(),
      version: electronApp.getVersion(),
      name: electronApp.getName(),
    }))

    // 没有这一条，下面所有断言都可能是在源码上跑的，全绿也说明不了任何事
    expect(info.isPackaged).toBe(true)
    expect(info.execPath).toContain('.app/Contents/MacOS/')
    expect(info.resourcesPath).toContain('.app/Contents/Resources')
    // fixtures 特意把 cwd 设成 '/'，模拟从 /Applications 启动
    expect(info.cwd).toBe('/')
    // 和仓库同版本 = 这个 .app 确实是当前代码打出来的，不是上次留在 dist/ 的旧包
    expect(info.version, 'dist/ 里那个 .app 和仓库版本对不上，八成是没重新打包').toBe(PKG_VERSION)
  })

  /**
   * better-sqlite3 是原生模块。ABI 不对的话，应用会在 openDb 那一步就崩，
   * 连窗口都出不来——所以这条能亮起来本身就已经说明一半了。
   * 再查一次 dbPath，确认库是真的建在 userData 里，不是建在某个临时位置。
   */
  test('better-sqlite3 在打包后的 Electron 里能加载并建库', async ({ window, userDataDir }) => {
    const health = await window.evaluate(() => globalThis.window.api.health())

    expect(health.ok).toBe(true)
    expect(health.dbPath).toBe(join(userDataDir, 'shadow.db'))
    expect(existsSync(health.dbPath)).toBe(true)

    // 能建表还不够，得能真的读写
    const pong = await window.evaluate(() => globalThis.window.api.ping())
    expect(pong).toBe('pong')
  })

  test('*.node 留在 asar 外面（在 asar 里 dlopen 不了）', async () => {
    const { appDir } = findPackagedApp()
    const unpacked = join(
      appDir,
      'Contents/Resources/app.asar.unpacked/node_modules/better-sqlite3/prebuilds/darwin-arm64.node',
    )
    expect(existsSync(unpacked)).toBe(true)
    expect(statSync(unpacked).size).toBeGreaterThan(0)
  })

  /*
    ⚠️ 这里原来有两条 yt-dlp 的用例（「从 process.resourcesPath 解析得到」
    和「在包里有执行权限」），**v2.1-M1 删掉了**：包里不再带 yt-dlp（TDD §4.6），
    两条的前提整个消失了。

    接替它们的是两处：
      · 「`Resources/bin` 真的不在包里了」→ slimming.spec.ts 第 4 刀
      · 「第一次启动没有它时照常能用 / 下载流程能跑完」→ ytdlp.spec.ts

    留着这段注释而不是直接删空：不然下次有人看到 packaging.spec.ts 里
    一条 yt-dlp 的用例都没有，只会以为是漏了。
  */

  /**
   * 渲染进程走本地 http 伺服（out/renderer 在 asar 里）。
   * loadFile 那条路被 YouTube 的 153 错误堵死过，所以这里既要确认页面出来了，
   * 也要确认它确实是从 http 来的——将来谁把 serveRenderer 换回 loadFile，
   * 播放会在真视频上挂掉，而所有假播放器的用例照样全绿。
   */
  test('渲染进程从 asar 里经本地 http 伺服出来（不是 file://）', async ({ window }) => {
    const origin = await window.evaluate(() => globalThis.location.origin)

    expect(origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
    await expect(window.getByTestId('play-page')).toBeVisible()
    // 样式表也得能取到，否则页面出来了但完全没排版
    const styled = await window.evaluate(
      () => getComputedStyle(document.body).backgroundColor !== 'rgba(0, 0, 0, 0)',
    )
    expect(styled).toBe(true)
  })

  /**
   * safeStorage 在 ad-hoc 签名的 bundle 里是否可用。
   * 不可用的话 keystore 会拒绝落盘（这是对的），但用户就只能用环境变量了——
   * 而设置页那条路是 M8 的验收项之一，必须在**打包后的应用**里确认一次。
   */
  test('safeStorage 在签过名的 bundle 里可用，key 能加密存下来', async ({
    app,
    window,
    userDataDir,
  }) => {
    /**
     * ⚠️ 第一次跑这条（以及**每次重新打包之后**）可能会卡住：
     * ad-hoc 签名的应用问 macOS 要它自己那把 Safe Storage 密钥时，
     * 系统会弹「"EchoMate" 想要访问你的钥匙串」。签名每次打包都会变，
     * 在系统看来就是"另一个程序"，所以会再问一次。
     *
     * 裸等的话这里只会报一个 90 秒超时，完全看不出是弹窗挡着——
     * 所以单独套一层，把话说明白。
     */
    const available = await Promise.race([
      app.evaluate(async ({ safeStorage }) => safeStorage.isEncryptionAvailable()),
      new Promise<never>((_, reject) =>
        setTimeout(
          () =>
            reject(
              new Error(
                '读 safeStorage 状态超过 30 秒没返回。\n' +
                  '多半是 macOS 正弹着「"EchoMate" 想要访问你的钥匙串」的授权框。\n' +
                  '手动点「始终允许」，这条用例之后就会一直是绿的；\n' +
                  '真实用户第一次在设置页保存 key 时看到的也是同一个框。',
              ),
            ),
          30_000,
        ),
      ),
    ])
    expect(available, '打包后的应用里 safeStorage 不可用，设置页将无法保存 key').toBe(true)

    const KEY = 'sk-packaged-donotleak-1234567890'
    await window.getByTestId('settings-open').click()
    await window.getByTestId('api-key-input').fill(KEY)
    await window.getByTestId('settings-save').click()
    await expect(window.getByTestId('key-status')).toHaveAttribute('data-source', 'stored')

    // 红线在打包后同样成立：落盘的是密文、权限 0600
    const keyFile = join(userDataDir, 'llm-key.bin')
    expect(existsSync(keyFile)).toBe(true)
    expect((statSync(keyFile).mode & 0o777).toString(8)).toBe('600')

    const { readFileSync } = await import('node:fs')
    expect(readFileSync(keyFile).includes(Buffer.from(KEY, 'utf8'))).toBe(false)
  })

  test('渲染进程仍然是隔离的（打包没把安全配置放宽）', async ({ window }) => {
    const exposure = await window.evaluate(() => ({
      hasRequire: typeof (globalThis as Record<string, unknown>).require !== 'undefined',
      hasProcess: typeof (globalThis as Record<string, unknown>).process !== 'undefined',
      hasIpcRenderer: typeof (globalThis as Record<string, unknown>).ipcRenderer !== 'undefined',
      hasApi: typeof globalThis.window.api === 'object',
      // 正常启动的应用永远不该是假播放器
      fakePlayer: globalThis.window.api.fakePlayer,
    }))

    expect(exposure.hasRequire).toBe(false)
    expect(exposure.hasProcess).toBe(false)
    expect(exposure.hasIpcRenderer).toBe(false)
    expect(exposure.hasApi).toBe(true)
    /*
      ⚠️ v2-M6 补的断言。`fakePlayer` 从 v1 起就被读进 exposure、旁边写着
      「正常启动的应用永远不该是假播放器」，**但一条断言都没有**——
      读了不验，等于那句注释承诺了一件没人检查的事（§7C ⑥ 那一类）。

      补的时候发现那句注释在这里**根本验不到**：这一组 fixtures 默认
      `fakePlayer: true`，所以它读到的必然是替身。这里能钉住的是另一件事，
      而且同样值得钉——**旗标确实从环境变量穿到了渲染层**
      （SHADOW_FAKE_PLAYER → additionalArguments → preload 读 process.argv）。
      它和 `isPackaged` 是同一条链路，这条绿着，那条才有根基。
      「正常启动时为 false」由下面单独一条用例验（那条才对得上原来那句注释）。
    */
    expect(exposure.fakePlayer, '假播放器的旗标没穿过来：fixtures 开着它，渲染层却没看见').toBe(
      true,
    )
  })

  /**
   * 原来那句注释真正想说的事：**不开替身的时候，打包版用的就是真播放器**。
   *
   * 单独起一个实例（`test.use` 把 `SHADOW_FAKE_PLAYER` 关掉），否则上面那条
   * 用例里它永远是 true——于是"会不会被焊死成 true"这件事谁也没验过。
   * 焊死了的后果很隐蔽：应用照常打开、界面一切正常，只是永远播不了真视频。
   */
  test.describe('不开替身时', () => {
    test.use({ fakePlayer: false })

    test('打包版用的是真播放器，不是假的', async ({ window }) => {
      /*
        ⚠️ **这条用例不许联网**（协作规则 2）。真播放器要 iframe_api，而那是
        www.youtube.com 上的脚本——所以这里必须说清为什么它仍然是离线的：
        `createAdapter()` 只在"加载视频"那条流程里被调用（store/player.ts），
        **本用例从头到尾没有加载任何视频**，只读了一个布尔值。
        光靠"我读过代码"不够，下面那条断言把它钉成事实：整条用例期间
        除了本地 http 伺服（127.0.0.1）之外，一个请求都不许发出去。
        哪天谁把播放器改成一启动就预加载 API，这条会当场红。
      */
      const offsite: string[] = []
      window.on('request', (r) => {
        const host = new URL(r.url()).host
        if (!host.startsWith('127.0.0.1') && !host.startsWith('localhost')) offsite.push(r.url())
      })

      expect(await window.evaluate(() => globalThis.window.api.fakePlayer)).toBe(false)

      expect(offsite, '这条用例联网了——离线是红线（协作规则 2）').toEqual([])
    })
  })

  /**
   * 自检条在打包版里不露脸（v2-M6 第 2 步，BACKLOG #49）。
   *
   * 它是 M1 建的排查用验证面，不在设计稿里，而 SQLite 那一行显示的是
   * 数据库的**完整路径**。打包版把它藏起来，但**只藏"一切正常"的那种**
   * （失败时要现身，那是唯一会说话的地方——那一侧的判定有单测）。
   *
   * **这条是三层里唯一能证明"旗标真的传到渲染层了"的**：
   * `app.isPackaged` → `additionalArguments` → preload 读 `process.argv`
   * → `window.api.isPackaged` → `data-packaged` 属性 → CSS。
   * dev 那一侧（`tests/e2e/skeleton.spec.ts`）是手动盖属性验 CSS 的，
   * 整条链路只有在打包版上才是真的。
   */
  test('自检条藏起来了，但 DOM、data-ready、完整路径都还在', async ({ window }) => {
    expect(
      await window.evaluate(() => globalThis.window.api.isPackaged),
      'preload 没收到 --shadow-packaged：主进程的 additionalArguments 那一行断了',
    ).toBe(true)

    const bar = window.locator('.selfcheck')
    await expect(bar).toHaveAttribute('data-packaged', 'true')
    await expect(bar, '打包版用户看得到自检条，#49 没生效').toBeHidden()

    const dbRow = window.locator('[data-testid="check-db"]')
    await expect(dbRow, '数据库完整路径亮给用户了（#49 要消掉的正是这个）').toBeHidden()

    // 藏起来 ≠ 删掉。下面两条是 #49 里"不能直接删组件"的理由，删了会一起坏
    await expect(dbRow, 'DOM 里也没有了——排查时读不到这条路径').toContainText('shadow.db')
    await expect(
      window.locator('[data-ready="true"]'),
      'data-ready 没置位：fixtures 的 waitReady() 和所有截图都等它',
    ).toHaveCount(1)
  })
})

/**
 * 应用身份（v2-M5 §7.1 第 8 条「改名 EchoMate」的配套，**打包版那一半**）。
 *
 * 改名只改"看得见的名字"（`CFBundleName`）。身份必须一个字不动：
 *
 *   package.json 的 name ─→ app.name ─┬─→ userData ~/Library/Application Support/<name>/
 *                                     └─→ 钥匙串   "<name> Safe Storage"
 *   （package.json 里的 productName 会**优先于** name，所以它一出现，上面两样一起变）
 *
 * 这一组和另外两条的分工：
 *   · `tests/unit/app-identity.test.ts`（npm test）—— 仓库里那份 package.json
 *     有没有被人加上 productName。最便宜、最早红。
 *   · `tests/e2e/identity.spec.ts`（npm run e2e，开发版）—— 运行时的
 *     app.getName() 和 userData 算法。
 *   · **这一组** —— 只有打包后才存在的那条路：electron-builder 会
 *     **重新生成**一份 package.json 放进 asar，那份里会不会多出 productName。
 *     dev 下压根没有 asar，所以前两条**验不到这件事**，而它恰恰是
 *     §7.3 当初最担心的那个风险。
 */
test.describe('应用身份（打包版）', () => {
  const APP_NAME = 'youtube-shadow-reading'
  const PRODUCT_NAME = 'EchoMate'

  test('打包后的 app.getName() 仍是 youtube-shadow-reading', async ({ app }) => {
    const name = await app.evaluate(({ app: electronApp }) => electronApp.getName())

    expect(
      name,
      '打包后的应用名变了。userData 目录和钥匙串条目都由它决定，' +
        '用户看到的是「API key 要重填」+「视频库 / 生词本 / 学习时长 / 录音全没了」。',
    ).toBe(APP_NAME)
  })

  /**
   * 量"**默认**的 userData 落在哪"，不读 `app.getPath('userData')`——
   * fixtures 设了 `SHADOW_USER_DATA` 把它指到临时目录，读它只会得到替身路径。
   * `appData + app.getName()` 正是 Electron 算 userData 的公式，而 appData
   * 不受那个变量影响。这样既量到了真实行为，又不碰真实数据。
   */
  test('默认的 userData 目录仍指向 youtube-shadow-reading', async ({ app }) => {
    const paths = await app.evaluate(({ app: electronApp }) => ({
      appData: electronApp.getPath('appData'),
      name: electronApp.getName(),
    }))
    const defaultUserData = join(paths.appData, paths.name)

    expect(defaultUserData.endsWith(`/${APP_NAME}`), `默认 userData 变成了 ${defaultUserData}`).toBe(
      true,
    )
    expect(defaultUserData).toContain('Application Support')
  })

  /**
   * asar 里那份 package.json 是 **electron-builder 生成的**，不是仓库里那份的拷贝
   * （scripts 和 devDependencies 都被剥掉了）。所以"仓库里没有 productName"
   * 推不出"包里也没有"——这条是唯一能回答这个问题的地方。
   */
  test('asar 里那份 package.json 没有 productName，name 也没被改写', () => {
    const { appDir } = findPackagedApp()
    const raw = readFromAsar(join(appDir, 'Contents/Resources/app.asar'), 'package.json')

    expect(raw, 'app.asar 里读不到 package.json').not.toBeNull()
    const packed = JSON.parse(raw!) as Record<string, unknown>

    expect(
      Object.hasOwn(packed, 'productName'),
      'electron-builder 把 productName 写进了 asar 里的 package.json。' +
        '这会让 app.name 变成 EchoMate，userData 和钥匙串条目一起改名。' +
        '对策：在 electron/main/index.ts 最顶上（任何 app.getPath 之前）' +
        "加 app.setName('youtube-shadow-reading')。",
    ).toBe(false)
    expect(packed.name).toBe(APP_NAME)
  })

  /**
   * 反过来钉住"改名**真的落地了**"。
   * 少了这一条，上面三条在"什么都没改"时也全是绿的——
   * 那就变成了"证明没出事"，而没有证明"事做了"。
   */
  test('用户看到的名字是 EchoMate（CFBundleName + bundle 文件名）', () => {
    const { appDir } = findPackagedApp()

    const plist = spawnSync(
      'plutil',
      ['-extract', 'CFBundleName', 'raw', join(appDir, 'Contents/Info.plist')],
      { encoding: 'utf8' },
    )
    expect(plist.status, `读 CFBundleName 失败：\n${plist.stderr}`).toBe(0)
    expect(plist.stdout.trim()).toBe(PRODUCT_NAME)

    // 访达里看到的那个名字
    expect(appDir.endsWith(`/${PRODUCT_NAME}.app`), `bundle 叫 ${appDir}`).toBe(true)

    // appId 不跟着改名动：改了 macOS 会当成新应用，麦克风要重新授权
    expect(
      spawnSync('plutil', ['-extract', 'CFBundleIdentifier', 'raw', join(appDir, 'Contents/Info.plist')], {
        encoding: 'utf8',
      }).stdout.trim(),
    ).toBe('com.xixi.shadowreading')
  })
})

/**
 * 签名。ad-hoc 而不是无签名——见 electron-builder.yml 里那段注释：
 * 「签了但没封住内容」的状态下，Resources 里的 yt-dlp 会在带隔离属性时被拦，
 * 表现是"应用开得好好的，但抓字幕一直失败"。
 */
test('bundle 签名是完整封好的，不是只继承了 Electron 的 linker 签名', async () => {
  const { appDir } = findPackagedApp()

  // ⚠️ codesign -dv 把结果写在 **stderr** 上，stdout 是空的。
  // 用 execFileSync 拿返回值（那是 stdout）只会得到空字符串，断言就成了
  // "必然失败"而不是"如实反映签名状态"。所以走 spawnSync 读 stderr。
  const probe = spawnSync('codesign', ['-dv', '--verbose=2', appDir], { encoding: 'utf8' })
  const detail = probe.stderr

  // 没有这一行就说明 Resources 没被签名覆盖
  expect(detail).toMatch(/Sealed Resources version=\d+/)
  expect(detail).toContain('Identifier=com.xixi.shadowreading')
  expect(detail).toContain('Signature=adhoc')

  // --deep --strict：连 Frameworks 和 Helpers 一起校验
  const verify = spawnSync('codesign', ['--verify', '--deep', '--strict', appDir], {
    encoding: 'utf8',
  })
  expect(verify.status, `codesign --verify 失败：\n${verify.stderr}`).toBe(0)
})

/**
 * 麦克风的**两道闸**（v1-M7）。
 *
 * macOS 拦麦克风有两处，而且**两处都是无声失败**——
 * 不报错、不弹窗，只表现成"按了开始录音，却什么都没录上"：
 *
 *   1. `Info.plist` 的 `NSMicrophoneUsageDescription`
 *      缺了它，系统连授权弹窗都不弹，直接拒绝。**现在就生效**。
 *   2. entitlements 里的 `com.apple.security.device.audio-input`
 *      只在 **hardenedRuntime 打开时**被强制执行。现在是关的
 *      （ad-hoc 签名下开着它只会挡住自己），所以这条此刻不影响运行——
 *      但对外分发要公证，公证强制要求打开强化运行时，那一刻少了它就中招。
 *
 * 所以这条用例盯的是"配置有没有退回去"，而不是"现在能不能录音"。
 * 把它写成断言，是因为**第 2 条的失效在今天完全看不出来**，
 * 只有将来某次打包时才会暴露——那时已经离改动很远了。
 */
test('麦克风的两道闸都配好了：用途说明 + audio-input entitlement', () => {
  const { appDir } = findPackagedApp()

  // ── 闸一：Info.plist ──
  const plist = spawnSync(
    'plutil',
    ['-extract', 'NSMicrophoneUsageDescription', 'raw', join(appDir, 'Contents/Info.plist')],
    { encoding: 'utf8' },
  )
  expect(plist.status, `Info.plist 里没有 NSMicrophoneUsageDescription：\n${plist.stderr}`).toBe(0)
  // 文案会原样显示在系统弹窗里，空字符串等于什么都没说
  expect(plist.stdout.trim().length).toBeGreaterThan(10)
  expect(plist.stdout).toContain('麦克风')

  // ── 闸二：entitlements ──
  const ent = spawnSync('codesign', ['-d', '--entitlements', '-', '--xml', appDir], {
    encoding: 'utf8',
  })
  const xml = ent.stdout + ent.stderr

  expect(xml, 'entitlements 里没有麦克风——打开 hardenedRuntime 后会静默拒绝').toContain(
    'com.apple.security.device.audio-input',
  )
  // 默认模板那三条一条都不能少：自己写一份 entitlements 会**整份替换**掉默认的，
  // 漏掉 disable-library-validation 就加载不了 better-sqlite3 那个 .node
  expect(xml).toContain('com.apple.security.cs.allow-jit')
  expect(xml).toContain('com.apple.security.cs.allow-unsigned-executable-memory')
  expect(xml).toContain('com.apple.security.cs.disable-library-validation')
})

/**
 * 应用图标真的进了包（v2-M6 第 5 步，BACKLOG #7）。
 *
 * ⚠️ **图标丢了是不报错的**：electron-builder 只在日志里留一句
 * `default Electron icon is used`，然后照常产出一个顶着 Electron 默认图标的包。
 * v2-M5 之前每一版都是这么出去的，而谁也没注意到日志里那行字。
 *
 * 所以这条盯三样，缺一样都说明图标这条路断了：
 *   1. `Resources/icon.icns` 在包里；
 *   2. `Info.plist` 的 `CFBundleIconFile` 指向它（文件在、plist 不指，照样不显示）；
 *   3. icns 里**确实含多个尺寸**——只塞一张的话，访达大图标视图会糊成一团，
 *      而 Dock 里看着还挺正常，人工很难发现。
 */
test('应用图标打进包了，而且是多尺寸的 icns', () => {
  const { appDir } = findPackagedApp()

  // ── ① 文件在 ──
  const icns = join(appDir, 'Contents/Resources/icon.icns')
  expect(existsSync(icns), '包里没有 icon.icns——多半又退回 Electron 默认图标了').toBe(true)
  expect(statSync(icns).size).toBeGreaterThan(10_000)

  // ── ② plist 指着它 ──
  const named = spawnSync(
    'plutil',
    ['-extract', 'CFBundleIconFile', 'raw', join(appDir, 'Contents/Info.plist')],
    { encoding: 'utf8' },
  )
  expect(named.status, `Info.plist 里没有 CFBundleIconFile：\n${named.stderr}`).toBe(0)
  expect(named.stdout.trim().replace(/\.icns$/, '')).toBe('icon')

  /*
    ── ③ 里面有哪些尺寸 ──
    icns 的格式很小，自己读比引个依赖划算（和本文件顶上那段手写 asar 读头同理）：
      [0..4)  'icns'
      [4..8)  总长度
      然后一串 [4 字节类型][4 字节长度（含这 8 字节）][数据]
    类型码对应尺寸：ic07=128 ic08=256 ic09=512 ic10=1024 ic11=32 ic12=64 ic13=256 ic14=512
  */
  const buf = readFileSync(icns)
  expect(buf.subarray(0, 4).toString('ascii')).toBe('icns')
  expect(buf.readUInt32BE(4), 'icns 头里的总长和文件大小对不上，文件是坏的').toBe(buf.length)

  const kinds = new Set<string>()
  for (let p = 8; p + 8 <= buf.length; ) {
    const type = buf.subarray(p, p + 4).toString('ascii')
    const len = buf.readUInt32BE(p + 4)
    if (len < 8) break // 坏数据，别死循环
    kinds.add(type)
    p += len
  }

  // 大图标（访达大图标 / Dock 放大）和小图标（访达列表 / 菜单栏）各要有
  for (const need of ['ic07', 'ic08', 'ic09', 'ic10', 'ic11', 'ic12']) {
    expect(kinds, `icns 里缺 ${need}，某些场合会用缩放出来的糊图`).toContain(need)
  }
  expect(kinds.size, 'icns 里尺寸太少，八成不是 npm run icon:icns 生成的那份').toBeGreaterThan(8)
})

/**
 * 词典在打包版里（v2.1-M2-4，TDD §5.6 / §5.1c 待本机执行）。
 *
 * ## 为什么这一组只有打包层能验
 *
 * `dict.db` 走 `extraResources`，主进程用 `process.resourcesPath` 解析它
 * （`electron/main/ipc/lookup.ts` 里那一行是全工程唯一读这个全局量的地方）。
 * 而**那个全局量在 dev 和单测里是 `undefined`** —— M1 破坏验证第 ⑥ 条
 * 吃过一次：故意把一个错的候选加回去，1004 条单测全绿（§2.4）。
 * 所以"词典真的在包里、路径真的解析到包内那份"只有这里看得见。
 *
 * ## 第二条为什么重要
 *
 * 打包版默认把自检条整个藏起来，只在错误态时现身。所以"自检条里有一行词典"
 * 这件事，**只有当词典不在也算错误态时才有意义**——两条合起来才是完整的。
 * 单测验判定逻辑（`selfcheck-degraded.test.ts`），这里验**打包版上真的会现身**。
 */
test.describe('词典（打包版）', () => {
  test('dict.db 真的在包里，而且自检条认得出来', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'shadow-pkg-dict-'))
    const app = await launchPackaged(dir)
    try {
      const window = await app.firstWindow()
      await waitReady(window)

      const row = window.locator('[data-testid="check-dict"]')
      await expect(row).toHaveAttribute('data-ok', 'true')
      const detail = (await row.locator('.detail').textContent()) ?? ''

      // ⚠️ 路径必须落在 .app 里面。落到仓库里那份的话，dev 下一切正常、
      // 装到别的机器上就没有词典了（和 slimming.spec 那条"从 .app 里面解析"同理）
      expect(detail).toContain('.app/Contents/Resources/dict/dict.db')
      expect(detail).toContain('档位 2')

      // 一切正常 → 自检条该是藏起来的那个状态
      await expect(window.locator('.selfcheck')).toHaveAttribute('data-degraded', 'false')
    } finally {
      await app.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('词典不在时自检条在打包版里真的现身（阳性对照配上面那条）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'shadow-pkg-nodict-'))
    const app = await launchPackaged(dir, { dictPath: '/nowhere-at-all/dict.db' })
    try {
      const window = await app.firstWindow()
      await waitReady(window)

      await expect(window.locator('[data-testid="check-dict"]')).toHaveAttribute('data-ok', 'false')
      // 这一条才是关键：打包版上自检条**不再被藏起来**
      await expect(window.locator('.selfcheck')).toHaveAttribute('data-degraded', 'true')
      await expect(window.locator('.selfcheck')).toBeVisible()
    } finally {
      await app.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
