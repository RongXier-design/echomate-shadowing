import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { expect, findPackagedApp, readAsarHeader, test } from './fixtures'

/**
 * 应用瘦身的验收（v2.1-M0，PRD §9.4 / v2.1 TDD §3）。
 *
 * ⚠️ 这一组的写法有个硬规矩，写在 TDD §3.4 里：**光验体积等于没验**。
 * 每一刀都必须成对断言——「那些文件真的不在包里了」**和**「对应的功能照样好」。
 * 只验前半句的话，一刀砍掉太多反而显得更成功：
 *
 *   2026-10-26 真发生过。`electronLanguages` 当时写成 BCP-47 的 `zh-CN`，
 *   而 electron-builder 比的是目录名 `zh_CN.lproj`，于是一个都没匹配上，
 *   **220 套语言包连中文一起被砍光**。`du -sh` 看到的是"省得比预期还多"，
 *   一路绿灯。抓出它的是下面那条「zh_CN 和 en 两套都在」的**正面断言**。
 *
 * 所以这里每条用例都长成「少了什么 + 还剩什么 + 功能还在」三段。
 */

const APP = findPackagedApp().appDir
const FRAMEWORK_RESOURCES = join(
  APP,
  'Contents/Frameworks/Electron Framework.framework/Versions/A/Resources',
)

/** 目录下所有文件的字节数之和（递归） */
function bytes(dir: string): number {
  let total = 0
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) total += bytes(path)
    else if (entry.isFile()) total += statSync(path).size
  }
  return total
}

const MiB = 1024 * 1024

test.describe('第 1 刀：Chromium 语言包', () => {
  /**
   * 默认 220 个 `*.lproj/locale.pak`，合计 48.80 MiB——整个 .app 的八分之一。
   * 这里装的不是我们的界面文案（我们的字全在 React 里，跟着 JS 走），
   * 是 Chromium 自己原生界面的字：右键菜单、输入法候选、文件选择框、权限弹窗的按钮。
   */
  test('只剩 zh_CN 和 en 两套，而且两套都在', () => {
    const lproj = readdirSync(FRAMEWORK_RESOURCES).filter((f) => f.endsWith('.lproj')).sort()

    // ① 砍掉了
    expect(
      lproj.length,
      `Electron Framework 里还有 ${lproj.length} 套语言包，electronLanguages 没生效`,
    ).toBeLessThanOrEqual(2)

    // ② 剩下的是**我们要的那两套**——这一条才是抓住 zh-CN / zh_CN 那个坑的人
    expect(
      lproj,
      '中文语言包不在包里了。多半是 electronLanguages 写成了 BCP-47 的 `zh-CN`：' +
        'electron-builder 比的是目录名 `zh_CN.lproj`（下划线），' +
        '写错不报错，只会把两套一起过滤掉，而体积看起来"省得更多"。',
    ).toEqual(['en.lproj', 'zh_CN.lproj'])

    for (const dir of lproj) {
      const pak = join(FRAMEWORK_RESOURCES, dir, 'locale.pak')
      expect(existsSync(pak), `${dir} 在，但里面的 locale.pak 没了`).toBe(true)
      expect(statSync(pak).size).toBeGreaterThan(100_000)
    }

    // ③ 阳性对照：不随语言走的那几个 pak 一个都不许少。
    //    它们要是被一起过滤掉，Chromium 根本起不来——而上面两条照样是绿的。
    for (const pak of ['resources.pak', 'chrome_100_percent.pak', 'chrome_200_percent.pak']) {
      expect(existsSync(join(FRAMEWORK_RESOURCES, pak)), `${pak} 被一起砍掉了`).toBe(true)
    }
  })

  test('语言包这一块从 48.80 MiB 降到 2 MiB 以内', () => {
    const total = readdirSync(FRAMEWORK_RESOURCES)
      .filter((f) => f.endsWith('.lproj'))
      .reduce((sum, f) => sum + bytes(join(FRAMEWORK_RESOURCES, f)), 0)

    expect(total / MiB).toBeLessThan(2)
  })

  /**
   * 功能那一半。少了对应语言，Chromium 会**退回英文**，不报错也不崩——
   * 所以这里能钉住的不是"菜单是中文的"（没有 API 读得到 Chromium 的本地化串），
   * 是"locale 这套机制还活着、窗口还起得来"。
   * 真要是把 resources.pak 一起砍了，应用连窗口都出不来，这条会当场红。
   */
  test('应用照常启动，locale 机制还在', async ({ app, window }) => {
    const locale = await app.evaluate(({ app: electronApp }) => ({
      locale: electronApp.getLocale(),
      system: electronApp.getSystemLocale(),
    }))

    expect(locale.locale).not.toBe('')
    expect(locale.system).not.toBe('')
    await expect(window.getByTestId('play-page')).toBeVisible()
  })
})

test.describe('第 2 刀：better-sqlite3', () => {
  const BSQ = join(APP, 'Contents/Resources/app.asar.unpacked/node_modules/better-sqlite3')

  /**
   * 运行时真正被加载的只有一个文件：`lib/binding.js` 的 `getPrebuildPath()`
   * 拼出 `prebuilds/${process.platform}-${process.arch}.node` 然后 require 它。
   * 其余三类是"装了也没人读"：C 源码（只在从源码编译时用）、C++ 绑定源码、
   * 以及别的平台/架构的预编译二进制。
   */
  test('只带走运行时要用的那一个预编译二进制', () => {
    // ① 砍掉了
    expect(existsSync(join(BSQ, 'deps')), 'deps/（sqlite3.c，9.74 MiB）还在包里').toBe(false)
    expect(existsSync(join(BSQ, 'src')), 'src/（C++ 绑定源码）还在包里').toBe(false)
    expect(
      existsSync(join(BSQ, 'prebuilds/darwin-x64.node')),
      'darwin-x64.node 还在包里。砍它是个决定（明确放弃 Intel 包，BACKLOG #8），' +
        '它回来了说明有人改了 electron-builder.yml——改得对不对要看是不是真要出 Intel 版。',
    ).toBe(false)

    // ② 剩下的那个还在，而且是真的（不是个空壳）。
    //    这条要写在 readdirSync 前面：prebuilds/ 整个没了的时候，
    //    readdirSync 会抛一个 ENOENT，报错里看不出"少的是哪个文件、后果是什么"。
    expect(
      existsSync(join(BSQ, 'prebuilds/darwin-arm64.node')),
      '运行时真正要加载的那个 .node 不在了。lib/binding.js 找不到它会退到 ' +
        'build/Release/better_sqlite3.node，那个路径在包里不存在——' +
        '表现是应用一启动就崩在 openDb，连窗口都不出来。',
    ).toBe(true)
    expect(statSync(join(BSQ, 'prebuilds/darwin-arm64.node')).size).toBeGreaterThan(1_000_000)

    expect(readdirSync(join(BSQ, 'prebuilds'))).toEqual(['darwin-arm64.node'])
    // lib/ 必须整个留着：binding.js 要在运行时算路径，少一个文件就是启动即崩
    expect(existsSync(join(BSQ, 'lib/binding.js'))).toBe(true)
    expect(existsSync(join(BSQ, 'lib/database.js'))).toBe(true)

    expect(bytes(BSQ) / MiB).toBeLessThan(2.5)
  })

  /**
   * 功能那一半。砍错一刀的后果是**应用一启动就崩在 openDb**，连窗口都出不来：
   * `getPrebuildPath()` 找不到文件会退到 `build/Release/better_sqlite3.node`，
   * 那个路径在包里根本不存在。
   * 所以这里不满足于"能开库"，还要真的读一次写一次。
   */
  test('砍完数据库照样能开、能读写', async ({ window, userDataDir }) => {
    const health = await window.evaluate(() => globalThis.window.api.health())
    expect(health.ok).toBe(true)
    expect(health.dbPath).toBe(join(userDataDir, 'shadow.db'))
    expect(existsSync(health.dbPath)).toBe(true)

    expect(await window.evaluate(() => globalThis.window.api.ping())).toBe('pong')
  })
})

test.describe('第 3 刀：asar 里没人 require 的包', () => {
  /**
   * 判定依据不是"看着像前端包"，是打包产物里的 import 清单：
   * `out/main/index.js` + `out/preload/index.mjs` 一共只引三个外部模块
   * （electron / @anthropic-ai/sdk / better-sqlite3），`out/renderer/assets/*.js`
   * 一个裸模块都不引（Vite 全打进去了）。从那三个根算 dependencies 闭包，
   * asar 里 22 个顶层条目只有 9 个在闭包内。
   *
   * 白名单而不是黑名单：新增一个运行时依赖时这条会红，逼人回到
   * electron-builder.yml 那段注释前面想一遍"它到底要不要进包"。
   */
  const EXPECTED = [
    '@anthropic-ai', //        主进程 import Anthropic from '@anthropic-ai/sdk'
    '@babel', //               ├ @babel/runtime
    '@stablelib', //           ├ @stablelib/base64
    'fast-sha256', //          ├ standardwebhooks 的依赖
    'json-schema-to-ts', //    ├
    'standardwebhooks', //     ├
    'ts-algebra', //           ┘ 以上 6 个都是 @anthropic-ai/sdk 的传递依赖
    'better-sqlite3', //       主进程 import Database from 'better-sqlite3'
    'node-addon-api', //       └ better-sqlite3 声明的依赖（只有 C++ 头文件）
  ].sort()

  test('asar 里只有运行时真正要用的包', () => {
    const { header } = readAsarHeader(join(APP, 'Contents/Resources/app.asar'))
    const nodeModules = header.files?.['node_modules']?.files ?? {}
    const top = Object.keys(nodeModules).sort()

    expect(
      top,
      '包里的顶层依赖和白名单对不上。\n' +
        '多出来的：检查它运行时到底有没有被 import——没有就在 electron-builder.yml 里排掉。\n' +
        '少掉的：**先确认不是误删**。react / react-dom 那几个排除项的前提是' +
        '"渲染进程完全自包含"，哪天主进程直接 import 它们，包里就必须留着，' +
        '否则 dev 全绿、装完就崩。',
    ).toEqual(EXPECTED)

    // react-dom 7.69 MiB 是这一刀里最大的一块，单独点名一次
    expect(existsSync(join(APP, 'Contents/Resources/app.asar.unpacked/node_modules/react-dom'))).toBe(
      false,
    )
  })

  /**
   * 功能那一半：react / react-dom / scheduler / zustand 被砍掉之后，界面还在不在。
   * 这里真的点两次页签——切页签要 React 重渲染，而生词本页要走到
   * `data-status="ready"` 得过一遍 store 和 IPC。光看首页可见证明不了"交互还在"。
   *
   * （protobufjs / onnxruntime-common / flatbuffers / long 那一组是语音检测的依赖，
   * 只在渲染进程里用、由 Vite 打进 bundle，electron-builder.yml 把它们排除在 asar 外；
   * 自动跟读 v2.2 去掉过、v2.3 加回来。真模型在构建产物里能不能加载，由 tests/e2e/auto-shadow.spec.ts 的「真的语音检测引擎」验。）
   * @anthropic-ai/sdk 和 better-sqlite3 归下面那条「依赖是从包里解析出来的」。
   */
  test('砍完界面照样渲染，页签照样切', async ({ window }) => {
    expect(await window.evaluate(() => globalThis.window.api.isPackaged)).toBe(true)

    await expect(window.getByTestId('play-page')).toBeVisible()

    await window.getByTestId('tab-vocab').click()
    await expect(window.locator('[data-testid="vocab-page"][data-status="ready"]')).toBeVisible()
    await expect(window.getByTestId('tabs')).toHaveAttribute('data-active', 'vocab')

    await window.getByTestId('tab-play').click()
    await expect(window.getByTestId('play-page')).toBeVisible()
    await expect(window.getByTestId('tabs')).toHaveAttribute('data-active', 'play')
  })
})

/**
 * 运行时依赖必须是**从包里**解析出来的。
 *
 * ⚠️ 这条是 2026-10-26 做破坏验证时被逼出来的，起因是一个推翻我判断的结果。
 *
 * 当时想证明"@anthropic-ai/sdk 是 out/main/index.js 顶层的静态 import，
 * 不在包里主进程就加载不了、应用压根起不来"，于是故意把它也排除掉重新打包。
 * 结果**应用照常启动，整套用例只有白名单那一条红**。
 *
 * 原因是 Node 找不到 `@anthropic-ai/sdk` 时会沿目录树**一路往上找**：
 *   …/dist/mac-arm64/EchoMate.app/Contents/Resources/app.asar/out/main/
 *   → app.asar/node_modules（被排除了）→ Resources/ → Contents/ → EchoMate.app/
 *   → mac-arm64/ → dist/ → **仓库根目录的 node_modules/** ← 在这里找到了
 *
 * 也就是说：**只要 dist/ 躺在仓库里，整套打包用例就看不见"运行时依赖没打进包"**，
 * 而这正是"我这儿好好的、装到 /Applications 就打不开"最典型的成因。
 * fixtures 把 cwd 设成 '/' 防的是 yt-dlp 那种**路径解析**，模块解析不看 cwd，
 * 所以那一招在这里不管用。
 *
 * 当场验过：同一个（被破坏的）包拷到 /private/tmp 下再启动，
 * userData 目录**一个文件都没建出来**——连 Chromium 的 profile 和 shadow.db 都没有，
 * 主进程死在模块加载那一步；而在仓库里原位启动的那一份，shadow.db 正常建出来。
 *
 * 所以这条不问"能不能 import 到"，问的是"**import 到的那一份在哪**"。
 *
 * ⚠️ 用 `createRequire`（CJS 解析）当探针，而应用自己走的是 ESM 解析，两者**不等价**：
 * 同一个被破坏的包上，CJS 从 asar 内部直接报 "Cannot find module"，
 * 而真实的 ESM 加载确实一路向上在仓库的 node_modules/ 里捡到了那一份。
 * 这个差别只会让探针**更严**（包里没有就红，不管 ESM 那边能不能从外面捡到），
 * 不会放过真问题，所以留着它。下面两种失败分开报，别把两件事说成一件。
 */
const NOT_FOUND = '解析不到: '

test('运行时依赖是从 .app 里面解析出来的，不是从仓库的 node_modules 捡的', async ({ app }) => {
  const resolved = await app.evaluate(({ app: electronApp }, NOT_FOUND) => {
    /*
      ⚠️ 这里不能写 `await import('node:module')`：Playwright 把这个函数丢进
      主进程执行的那个上下文**没装 dynamic import 回调**，`import()` 会直接抛
      「A dynamic import callback was not specified」。用 `process.getBuiltinModule`
      同步拿（Node 22+ / Electron 44 都有），绕开动态 import。
    */
    const { createRequire } = process.getBuiltinModule('module')
    const { join } = process.getBuiltinModule('path')
    // 以打包后主进程那个文件为基准来解析，和它自己 import 时走的是同一棵目录树
    const req = createRequire(join(process.resourcesPath, 'app.asar', 'out', 'main', 'index.js'))
    const where = (id: string) => {
      try {
        return req.resolve(id)
      } catch (e) {
        return `${NOT_FOUND}${(e as Error).message}`
      }
    }
    return {
      resourcesPath: process.resourcesPath,
      isPackaged: electronApp.isPackaged,
      sdk: where('@anthropic-ai/sdk'),
      sqlite: where('better-sqlite3'),
    }
  }, NOT_FOUND)

  expect(resolved.isPackaged).toBe(true)

  const CONSEQUENCE =
    '后果一样：装到 /Applications 之后仓库那份不存在，' +
    '表现是**双击打不开、窗口都不出来**，而本机 dist/ 里这份照常能跑。\n' +
    '对策：别把它从 electron-builder.yml 的 files 里排除掉。'

  for (const [name, where] of [
    ['@anthropic-ai/sdk', resolved.sdk],
    ['better-sqlite3', resolved.sqlite],
  ] as const) {
    if (where.startsWith(NOT_FOUND)) {
      // 包里根本没有这个模块
      expect(where, `${name} 在 .app 里解析不到：${where}\n${CONSEQUENCE}`).toBe('')
    } else {
      // 解析到了，但要确认解析到的是包里那份，不是仓库 node_modules/ 里那份
      expect(
        where.startsWith(resolved.resourcesPath),
        `${name} 解析到了 ${where}\n这个路径不在 .app 里面。\n${CONSEQUENCE}`,
      ).toBe(true)
    }
  }
})

test.describe('第 4 刀：包里不带 yt-dlp（v2.1-M1）', () => {
  /**
   * 37 MB，整个瘦身里**单个最大的一块**。
   *
   * 理由在 TDD §4.6：**抓 YouTube 字幕本来就要联网**，所以随包带一份种子
   * 换不来任何离线能力——它只能让"要联网的那件事"在没网时失败得早一点，
   * 而那件事无论如何都做不成。真正需要离线可用的是回播已缓存的视频，
   * 而那条路完全不碰 yt-dlp。
   *
   * ⚠️ 所以这一刀的"功能还在"那一半**不在这个文件里**：
   * 它是 `tests/packaged/ytdlp.spec.ts` 整组（第一次启动照常能用、
   * 缓存视频照常回播、下载流程跑得完）。那一组红了的话，这一刀就是错的。
   */
  test('Resources/bin 整个不在包里了', () => {
    const binDir = join(APP, 'Contents/Resources/bin')

    expect(
      existsSync(binDir),
      `Contents/Resources/bin 还在包里（${existsSync(binDir) ? `${(bytes(binDir) / 1e6).toFixed(1)} MB` : ''}）。` +
        '多半是 electron-builder.yml 里 **`resources/bin` 那段 extraResources** 被加回来了。\n' +
        '⚠️ 别和 `resources/dict` 那段搞混：v2.1-M2 为了随包带词典，' +
        'extraResources 本身是**回来了的**（dict.db 不能进 asar，§5.2），' +
        '但 bin 那段仍然不许回来。\n' +
        '⚠️ 它在的后果不只是胖 37 MB：`ytDlpCandidates` 里**已经没有** ' +
        'resourcesPath 这个候选了，所以包里这份**谁也不会去读**——' +
        '纯粹是 37 MB 的死重。',
    ).toBe(false)
  })

  /**
   * 候选里**真的没有** `resourcesPath/bin` 了。
   *
   * 这条和上面那条不是重复：上面验的是"包里没有这个文件"，这条验的是
   * "代码也不再去那儿找"。两件事都得成立——只验前者的话，哪天 extraResources
   * 被加回来，代码那边会照旧捡到一份，于是**首次下载这条路在打包版里永远走不到**，
   * 而三层测试全绿（它们都靠 `YTDLP_PATH`）。
   *
   * ⚠️ 这是在**主进程里**问的，不是在 Node 里 require 一遍源码：
   * 要验的是打包产物里那份代码的行为。
   */
  test('主进程在打包版里真的找不到它（候选里没有 resourcesPath）', async ({ window }) => {
    const status = await window.evaluate(() => globalThis.window.api.ytdlpStatus())

    expect(
      status,
      '第一次启动时 yt-dlp 不该是 ready。要么包里还带着它，' +
        '要么 ytDlpCandidates 里又把 resourcesPath 那个候选加回去了。',
    ).toMatchObject({ state: 'missing', path: null })
  })
})

/**
 * 体积预算（PRD §9.4：.app 从 375MB 降到 350MB 以内）。
 *
 * ⚠️ **口径：那条 350 按访达显示的十进制 MB 算**（2026-10-26 Xixi 定，TDD §3.1）。
 * 访达报的是"所有文件的逻辑字节之和 ÷ 1e6"，所以这里也这么量——
 * 跟 `du -sk`（磁盘占用、KiB）差两层：进制不同，而且 du 还算块对齐的浪费。
 * 同一个包两套数差约 5%（M0 之后：du **302.7 MiB** / 访达 **317.2 MB**）。
 *
 * 把两套数混起来不是"差 5%"这么轻——**350 MB 十进制只相当于 333.8 MiB**，
 * 按 MiB 判会凭空多放出 16 MiB 的预算，而 M2 的词典正要在这点余量里找位置。
 * 所以断言走 MB，报错信息里把 MiB 一起写上，省得对账时还要换算。
 *
 * 这是**预算**，不是某一次的实测值：它该在超预算时红，而不该在"又省了 5MB"时
 * 要人回来改数字。M1 拿掉包里的 yt-dlp（−37 MB）、M2 塞进词典（+?），
 * 都在这条线以内折腾；真要抬高这条线，得先改 PRD §9.4。
 */
test('整个 .app 在 350MB 预算之内（访达口径）', () => {
  const mb = bytes(APP) / 1e6

  // du 只拿来在报错信息里一起写出来，不参与判定
  const du = spawnSync('du', ['-sk', APP], { encoding: 'utf8' })
  const mib = du.status === 0 ? Number(du.stdout.split('\t')[0]) / 1024 : bytes(APP) / MiB

  expect(
    mb,
    `.app 现在 ${mb.toFixed(1)} MB（访达口径）/ ${mib.toFixed(1)} MiB（du -sk），` +
      `超出 PRD §9.4 的 350MB 预算`,
  ).toBeLessThan(350)
})
