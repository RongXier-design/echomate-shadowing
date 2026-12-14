/**
 * `scripts/run-packaged.mjs` 的闸（v2.1-M7-3，TDD §10.7）。
 *
 * 为什么要有这个脚本：打出来的 2.1.0 **直接双击打开**时不带 `SHADOW_USER_DATA`，
 * 用的是真实数据目录，第一次启动就执行升级清库（§8.3）——**当场清掉真实生词本，不可恢复**。
 * 所以 M7 期间打包版只许经这个脚本启动（§10 开头，补充 A）。
 *
 * 判断全做成函数放在这里，由 `tests/unit/run-packaged.test.ts` 逐条钉住；
 * `.mjs` 只负责把返回值变成一句拒绝 + `exit(1)`（那一层由 spawn 用例盯着——
 * 纯函数绿不等于接线对，§2.4）。
 *
 * 目录闸**复用** `dev-userdata-path.ts` 的那几个判断，不另写一份：
 * 两份迟早漂开，而漂开的那一次就是协作规则 3 要防的那一次。
 */
import { existsSync, readdirSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { containsRealUserData, expandUserPath, looksLikeRealUserData } from './dev-userdata-path.ts'

/**
 * 每次启动前（含 `--dry-run`）打印的那句话。§10 开头补充 A 要求**重复这句话**：
 * 下一次有人想直接双击，能在终端里先看到它。
 */
export const PACKAGED_WARNING =
  '⚠️ 打出来的 2.1.0（dist/ 里的 .app 和 dmg）不许直接双击打开——' +
  '直接打开会用真实数据目录，第一次启动就当场清掉生词本，不可恢复。只经 scripts/run-packaged.mjs 启动。'

/**
 * 只给单测用：让脚本到这个目录里找 `.app`，而不是仓库的 `dist/`。
 * 单测在 mkdtemp 里造一个假 `.app`，不需要（也不许）为了测脚本去打包。
 */
export const DIST_OVERRIDE_ENV = 'RUN_PACKAGED_DIST'

export interface RunArgs {
  /** 用户写的原样（还没展开 `~`） */
  dir: string
  dryRun: boolean
}

/**
 * `--offline` 暂不可用时给人看的那句话（v2.1-M7-10a，BACKLOG #73 第 1 层）。
 *
 * 为什么拒绝而不是默默忽略：忽略的结果是「以为离线、其实联网」；
 * 照旧放行的结果是 `SHADOW_NO_NETWORK=1` 让打包版在 `registerIpc` 里构造字幕源时就抛，
 * 窗口出不来，而升级清库在抛错之前已经跑完（M7-7 阶段 1 实际撞到）。
 * #73 第 2 层（字幕源闸开着时构造不抛，要改产品代码、重新打包）修好之后再放开。
 */
export const OFFLINE_REFUSED =
  '--offline 暂不可用（BACKLOG #73）：加了它，打包版启动时会在注册 IPC 时抛 NetworkBlockedError，' +
  '停在「Dock 有图标、没有窗口」的状态，而升级清库在那之前已经跑完。' +
  '要离线就先断网（关 Wi-Fi / 拔网线），再不带 --offline 启动。'

/**
 * 解析命令行。
 *
 * ⚠️ **不认识的参数一律拒绝**：`--offine` 这种手滑如果被默默忽略，
 * 结果是「以为离线、其实联网」。`--offline` 本身现在也拒绝（见 `OFFLINE_REFUSED`）。
 */
export function parseRunArgs(argv: readonly string[]): RunArgs {
  let dir: string | null = null
  let dryRun = false
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--dir') {
      const v = argv[i + 1]
      if (!v || v.startsWith('--')) throw new Error('--dir 后面要跟一个目录路径')
      dir = v
      i++
    } else if (a === '--offline') throw new Error(OFFLINE_REFUSED)
    else if (a === '--dry-run') dryRun = true
    else throw new Error(`不认识的参数：${a}（只认 --dir <目录> / --dry-run）`)
  }
  // 不设默认值：「忘了写」= 用真实目录（闸 1）
  if (dir === null) throw new Error('必须用 --dir <目录> 指定数据目录（不设默认值）')
  return { dir, dryRun }
}

/**
 * 只看路径字符串的那几条。能用返回 `null`，不能用返回给人看的理由。
 * 顺序同 `devUserDataProblem`：最要紧的那条先说。
 */
export function packagedUserDataProblem(dir: string, home = homedir()): string | null {
  if (looksLikeRealUserData(dir)) {
    return '这看起来是真实数据目录。打包版在 M7 期间只许用临时 / 副本目录（协作规则 3）。'
  }
  if (containsRealUserData(dir, home)) {
    return '这个目录套着真实数据目录。'
  }
  if (dir === '/' || dir === home || dir.split('/').filter(Boolean).length < 2) {
    return '这个目录太靠上了（/、主目录或只有一层），应用会把数据库直接写在这里。'
  }
  return null
}

/**
 * 把路径里**已经存在**的那一段换成 realpath，剩下的照原样接回去。
 *
 * 目录本身还不存在时也要解析它的上级：`--dir <指向 Application Support 的软链接>/youtube-shadow-reading`
 * 这种写法，字符串上看不出来，解析了上级才看得出来。
 */
export function resolveExisting(dir: string): string {
  const rest: string[] = []
  let cur = dir
  for (;;) {
    if (existsSync(cur)) {
      const real = realpathSync(cur)
      return rest.length ? join(real, ...rest.reverse()) : real
    }
    const parent = dirname(cur)
    if (parent === cur) return dir
    rest.push(basename(cur))
    cur = parent
  }
}

/**
 * 闸 2 + 闸 3：先按字符串判（**不碰文件系统**，给的就是真实目录时连 stat 都不做），
 * 再 realpath 一次判一遍（软链接绕过按路径分段的比对）。
 */
export function userDataProblem(dir: string, home = homedir()): string | null {
  const byString = packagedUserDataProblem(dir, home)
  if (byString) return byString
  const real = resolveExisting(dir)
  if (real !== dir) {
    // 主目录自己也可能经过软链接（macOS 的 /var → /private/var 就是一例），两边都解析了再比
    const byReal = packagedUserDataProblem(real, resolveExisting(home))
    if (byReal) return `${byReal}（软链接解析后是 ${real}）`
  }
  return null
}

/**
 * 闸 4：`dist/mac*` 下**合计**恰好一个 `.app`。
 *
 * 比 `tests/packaged/fixtures.ts` 的 `findPackagedApp` 更严：那边是逐个 `mac*` 目录找、找到就用；
 * 这里 `mac/` 和 `mac-arm64/` 各有一个也拒绝——挑一个用的话可能启动的是旧包。
 */
export function findSingleApp(dist: string): { appDir: string; executable: string } {
  if (!existsSync(dist)) {
    throw new Error(`${dist} 不存在。先打包（npm run dist:dir），打包要先问 Xixi（协作规则 4）。`)
  }
  const apps: string[] = []
  for (const d of readdirSync(dist).filter((n) => n.startsWith('mac'))) {
    for (const f of readdirSync(join(dist, d)).filter((n) => n.endsWith('.app'))) {
      apps.push(join(dist, d, f))
    }
  }
  if (apps.length === 0) {
    // npm run dist 打完 dmg 会把 dist/mac*/ 删掉（scripts/dist-clean.ts），所以"一个都没有"是常态，
    // 不能说成"清掉多余的再来"
    throw new Error(
      `${dist}/mac*/ 下没有 .app。npm run dist 打完 dmg 会把它删掉；` +
        '要直接用 .app，先跑 npm run dist:dir（打包要先问 Xixi，协作规则 4）。',
    )
  }
  if (apps.length !== 1) {
    throw new Error(
      `${dist}/mac*/ 下要恰好一个 .app，现在有 ${apps.length} 个` +
        (apps.length ? `：\n  ${apps.join('\n  ')}` : '') +
        '\n挑一个用的话可能启动的是旧包。清掉多余的再来。',
    )
  }
  const appDir = apps[0]
  const executable = join(appDir, 'Contents', 'MacOS', basename(appDir).replace(/\.app$/, ''))
  if (!existsSync(executable)) throw new Error(`.app 里找不到可执行文件：${executable}`)
  return { appDir, executable }
}

/**
 * 交给打包版的环境变量。
 *
 * 继承来的 `SHADOW_*` 和 `YTDLP_PATH` **全部去掉**，再只加这里写明的：
 * shell 里残留的 `SHADOW_FAKE_LLM` / `SHADOW_FIXTURE_CAPTIONS` 会让真机清单（§10.5）
 * 悄悄跑在替身上，`YTDLP_PATH` 会让「首次下载 yt-dlp」那一项造不出来
 * （同 `tests/packaged/fixtures.ts` 删它的理由）。
 */
export function buildLaunchEnv(
  base: Record<string, string | undefined>,
  // `offline` 只留给 #73 第 2 层修好之后用：现在命令行里的 --offline 在 parseRunArgs 就被拒绝了
  opts: { userData: string; offline?: boolean },
): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(base)) {
    if (v === undefined || k.startsWith('SHADOW_') || k === 'YTDLP_PATH') continue
    env[k] = v
  }
  env.SHADOW_USER_DATA = opts.userData
  // 闸 5：演练 / 核对时不许发出真实请求
  if (opts.offline) env.SHADOW_NO_NETWORK = '1'
  return env
}

/** 打印给人看的那几行（`--dry-run` 和真启动共用，保证两边说的是同一件事） */
export function describeLaunch(o: {
  executable: string
  userData: string
  env: Record<string, string>
  dryRun: boolean
}): string[] {
  const shadow = Object.keys(o.env)
    .filter((k) => k.startsWith('SHADOW_'))
    .sort()
    .map((k) => `    ${k}=${o.env[k]}`)
  return [
    '',
    `  ${PACKAGED_WARNING}`,
    '',
    `  数据目录：${o.userData}`,
    `  可执行文件：${o.executable}`,
    '  环境变量（SHADOW_*，其余继承自当前 shell，继承来的 SHADOW_* / YTDLP_PATH 已去掉）：',
    ...shadow,
    o.env.SHADOW_NO_NETWORK === '1'
      ? '  网络：离线（SHADOW_NO_NETWORK=1）'
      : '  网络：⚠️ 会联网。要离线就先关 Wi-Fi / 拔网线（--offline 暂不可用，BACKLOG #73）',
    o.dryRun ? '  --dry-run：只打印，不启动。' : '  启动中……',
    '',
  ]
}

/** 展开 `~` / 相对路径，导出给 `.mjs` 用 */
export { expandUserPath }
