import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { realUserData } from '../../scripts/dev-userdata-path.ts'
import {
  DIST_OVERRIDE_ENV,
  OFFLINE_REFUSED,
  PACKAGED_WARNING,
  buildLaunchEnv,
  describeLaunch,
  findSingleApp,
  packagedUserDataProblem,
  parseRunArgs,
  userDataProblem,
} from '../../scripts/packaged-launch.ts'

/**
 * `scripts/run-packaged.mjs` 的闸（v2.1-M7-3，TDD §10.7）。
 *
 * 这个脚本挡的是「打出来的 2.1.0 用真实数据目录打开 → 当场清掉生词本」（§10 开头，补充 A）。
 *
 * ⚠️⚠️ 这里**一次都不碰真实数据目录**（Xixi 2026-12-03 定）：
 * - 纯函数那组只做**路径字符串**比对（`/Users/someone/...` 不是这台机器的目录）；
 * - spawn 那组把子进程的 `HOME` 换成 mkdtemp 下的假主目录，脚本眼里的「真实目录」
 *   就落在临时目录里；软链接那几条也全在临时目录里造；
 * - `.app` 是 mkdtemp 里的假包（`RUN_PACKAGED_DIST` 指过去），可执行文件是个 shell 脚本，
 *   被执行时只往临时目录写一份环境变量。`dist/` 不存在，也**不为测试去打包**。
 */

const HOME = '/Users/someone'

describe('参数：闸 1（不给 --dir 就拒绝）和不认识的参数', () => {
  it('不给 --dir → 拒绝，不设默认值', () => {
    expect(() => parseRunArgs([])).toThrow('--dir')
    expect(() => parseRunArgs(['--dry-run'])).toThrow('--dir')
  })

  it('--dir 后面没跟路径 → 拒绝', () => {
    expect(() => parseRunArgs(['--dir'])).toThrow('--dir 后面要跟')
    expect(() => parseRunArgs(['--dir', '--offline'])).toThrow('--dir 后面要跟')
  })

  it('拼错的 --offine → 拒绝（默默忽略的结果是「以为离线、其实联网」）', () => {
    expect(() => parseRunArgs(['--dir', '/tmp/x/y', '--offine'])).toThrow('不认识的参数：--offine')
  })

  /**
   * BACKLOG #73 第 1 层（v2.1-M7-10a）：`--offline` 会让打包版启动时抛错、窗口出不来，
   * 而升级清库在那之前已经跑完。暂时整个拒绝，并且说清原因和离线的办法（关 Wi-Fi）。
   */
  it('--offline → 拒绝（不管放在哪、带不带 --dry-run），说清原因和离线的办法', () => {
    for (const argv of [
      ['--dir', '/tmp/x/y', '--offline'],
      ['--offline', '--dir', '/tmp/x/y'],
      ['--dir', '/tmp/x/y', '--offline', '--dry-run'],
    ]) {
      expect(() => parseRunArgs(argv)).toThrow(OFFLINE_REFUSED)
    }
    expect(OFFLINE_REFUSED).toContain('BACKLOG #73')
    expect(OFFLINE_REFUSED).toContain('没有窗口')
    expect(OFFLINE_REFUSED).toContain('关 Wi-Fi')
  })

  it('正常解析', () => {
    expect(parseRunArgs(['--dir', '/tmp/x/y'])).toEqual({ dir: '/tmp/x/y', dryRun: false })
    expect(parseRunArgs(['--dry-run', '--dir', '~/a'])).toEqual({ dir: '~/a', dryRun: true })
  })
})

describe('闸 2：目录（只比路径字符串）', () => {
  it('真实数据目录本身 / 里面的子目录 → 拒绝', () => {
    expect(packagedUserDataProblem(realUserData(HOME), HOME)).toContain('真实数据目录')
    expect(packagedUserDataProblem(join(realUserData(HOME), 'recordings'), HOME)).toContain('真实数据目录')
    // 别人的主目录也一样：按路径分段认形状，不只认这台机器的
    expect(packagedUserDataProblem('/Users/other/Library/Application Support/youtube-shadow-reading', HOME)).toContain(
      '真实数据目录',
    )
  })

  it('套着真实数据目录 → 拒绝', () => {
    expect(packagedUserDataProblem(join(HOME, 'Library'), HOME)).toContain('套着')
    expect(packagedUserDataProblem(join(HOME, 'Library', 'Application Support'), HOME)).toContain('套着')
  })

  it('太靠上 → 拒绝', () => {
    expect(packagedUserDataProblem('/', HOME)).not.toBeNull()
    expect(packagedUserDataProblem('/tmp', HOME)).toContain('太靠上')
  })

  it('名字沾边的普通目录不误拦', () => {
    expect(packagedUserDataProblem('/tmp/my-youtube-shadow-reading-copy/x', HOME)).toBeNull()
    expect(packagedUserDataProblem(join(HOME, 'echomate-snapshots', '2026-12-03-rehearsal', 'userdata'), HOME)).toBeNull()
  })
})

/** 每条用例一个 mkdtemp；用 realpath 后的路径，免得 macOS 的 /var → /private/var 搅进断言 */
let base: string
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'shadow-runpkg-')))
})
afterEach(() => {
  rmSync(base, { recursive: true, force: true })
})

describe('闸 3：先 realpath 再判（全在临时目录里造）', () => {
  it('软链接指向（假主目录下的）真实目录 → 拒绝，字符串上看不出来也拦得住', () => {
    const home = join(base, 'home')
    const real = realUserData(home)
    mkdirSync(real, { recursive: true })
    const link = join(base, 'innocent-looking')
    symlinkSync(real, link)

    // 哨兵：只比字符串的话，这条会被放过去（证明这条用例真的需要 realpath 那一步）
    expect(packagedUserDataProblem(link, home)).toBeNull()
    expect(userDataProblem(link, home)).toContain('软链接解析后')
  })

  it('上级是软链接、目录本身还不存在 → 也拒绝', () => {
    const home = join(base, 'home')
    const support = join(home, 'Library', 'Application Support')
    mkdirSync(support, { recursive: true })
    const link = join(base, 'as')
    symlinkSync(support, link)
    const target = join(link, 'youtube-shadow-reading')

    expect(existsSync(target)).toBe(false)
    expect(packagedUserDataProblem(target, home)).toBeNull()
    expect(userDataProblem(target, home)).toContain('真实数据目录')
  })

  it('软链接指向套着真实目录的上级 → 拒绝', () => {
    const home = join(base, 'home')
    mkdirSync(join(home, 'Library'), { recursive: true })
    const link = join(base, 'lib-link')
    symlinkSync(join(home, 'Library'), link)
    expect(userDataProblem(link, home)).toContain('套着')
  })

  it('普通临时目录（存在或不存在）→ 放行', () => {
    const home = join(base, 'home')
    mkdirSync(join(base, 'ok'), { recursive: true })
    expect(userDataProblem(join(base, 'ok'), home)).toBeNull()
    expect(userDataProblem(join(base, 'not-yet', 'userdata'), home)).toBeNull()
  })
})

/** 造一个假 `.app`：可执行文件是 shell 脚本，被执行时把环境变量写进 `launched` */
function fakeApp(dist: string, sub: string, name: string, launched: string): string {
  const macos = join(dist, sub, `${name}.app`, 'Contents', 'MacOS')
  mkdirSync(macos, { recursive: true })
  const exe = join(macos, name)
  writeFileSync(exe, `#!/bin/sh\nenv > "${launched}"\n`)
  chmodSync(exe, 0o755)
  return exe
}

describe('闸 4：dist/mac*/ 下恰好一个 .app', () => {
  it('dist 不存在 → 拒绝', () => {
    expect(() => findSingleApp(join(base, 'dist'))).toThrow('不存在')
  })

  it('一个都没有 → 拒绝，并指向 npm run dist:dir（npm run dist 打完会删掉，不能说成"清掉多余的"）', () => {
    mkdirSync(join(base, 'dist', 'mac-arm64'), { recursive: true })
    expect(() => findSingleApp(join(base, 'dist'))).toThrow('下没有 .app')
    expect(() => findSingleApp(join(base, 'dist'))).toThrow('npm run dist:dir')
  })

  it('dist 里只剩 dmg（npm run dist 打完的样子）→ 同样指向 npm run dist:dir', () => {
    mkdirSync(join(base, 'dist'), { recursive: true })
    writeFileSync(join(base, 'dist', 'Rami-2.1.0-arm64.dmg'), '')
    expect(() => findSingleApp(join(base, 'dist'))).toThrow('npm run dist:dir')
  })

  it('mac/ 和 mac-arm64/ 各一个 → 拒绝（合计算，不是逐个目录找到就用）', () => {
    const dist = join(base, 'dist')
    fakeApp(dist, 'mac-arm64', 'Rami', join(base, 'l'))
    fakeApp(dist, 'mac', 'Rami', join(base, 'l'))
    expect(() => findSingleApp(dist)).toThrow('现在有 2 个')
  })

  it('同一个目录里两个（改过 productName 没清旧包）→ 拒绝', () => {
    const dist = join(base, 'dist')
    fakeApp(dist, 'mac-arm64', 'Rami', join(base, 'l'))
    fakeApp(dist, 'mac-arm64', 'Shadow Reading', join(base, 'l'))
    expect(() => findSingleApp(dist)).toThrow('现在有 2 个')
  })

  it('.app 里没有可执行文件 → 拒绝', () => {
    mkdirSync(join(base, 'dist', 'mac-arm64', 'Rami.app', 'Contents', 'MacOS'), { recursive: true })
    expect(() => findSingleApp(join(base, 'dist'))).toThrow('找不到可执行文件')
  })

  it('恰好一个 → 返回它（dmg 等别的文件不算）', () => {
    const dist = join(base, 'dist')
    const exe = fakeApp(dist, 'mac-arm64', 'Rami', join(base, 'l'))
    writeFileSync(join(dist, 'Rami-2.1.0-arm64.dmg'), '')
    expect(findSingleApp(dist).executable).toBe(exe)
  })
})

describe('闸 5：环境变量', () => {
  it('offline: true → SHADOW_NO_NETWORK=1；不给 / false 就没有（函数留给 #73 第 2 层，命令行现在不会传 true）', () => {
    expect(buildLaunchEnv({}, { userData: '/tmp/a/b', offline: true }).SHADOW_NO_NETWORK).toBe('1')
    expect(buildLaunchEnv({}, { userData: '/tmp/a/b', offline: false })).not.toHaveProperty('SHADOW_NO_NETWORK')
    expect(buildLaunchEnv({}, { userData: '/tmp/a/b' })).not.toHaveProperty('SHADOW_NO_NETWORK')
  })

  it('继承来的 SHADOW_* / YTDLP_PATH 全去掉，SHADOW_USER_DATA 用 --dir 的；其余照常继承', () => {
    const env = buildLaunchEnv(
      {
        PATH: '/usr/bin',
        SHADOW_FAKE_LLM: 'ok',
        SHADOW_USER_DATA: '/somewhere/else',
        SHADOW_NO_NETWORK: '1',
        YTDLP_PATH: '/x/yt-dlp',
      },
      { userData: '/tmp/a/b', offline: false },
    )
    expect(env).toEqual({ PATH: '/usr/bin', SHADOW_USER_DATA: '/tmp/a/b' })
  })

  it('打印的那几行：带补充 A 那句话、目录、可执行文件、联网与否', () => {
    const lines = describeLaunch({
      executable: '/d/Rami',
      userData: '/tmp/a/b',
      env: { SHADOW_USER_DATA: '/tmp/a/b' },
      dryRun: true,
    }).join('\n')
    expect(lines).toContain(PACKAGED_WARNING)
    expect(PACKAGED_WARNING).toContain('不许直接双击打开')
    expect(lines).toContain('/tmp/a/b')
    expect(lines).toContain('/d/Rami')
    expect(lines).toContain('会联网')
    // 离线的办法指向关 Wi-Fi，不再引导人去加 --offline（#73）
    expect(lines).toContain('关 Wi-Fi')
    expect(lines).not.toContain('没加 --offline')
  })
})

/**
 * ⚠️ 上面全是函数：**绿了只证明判断对，不证明脚本真的调了它**（§2.4）。
 * 这一组走真的命令行（沿用 `dev-userdata-path.test.ts` 的办法）。
 *
 * ⚠️⚠️ **死线不是摆设**（协作规则 6）：闸被改坏时脚本会一路往下走、真的去启动。
 * 这里启动的只会是假包（`RUN_PACKAGED_DIST`），但没有死线的话照样可能挂住而不是变红。
 *
 * 每条「被拒绝」的用例里，**除了被测的那一道，其余条件都是能放行的**
 * （有一个合法的假包、加了 --dry-run）：闸一坏，脚本就会 exit 0，用例红在退出码上，归因不含糊。
 */
const SCRIPT = join(import.meta.dirname, '..', '..', 'scripts', 'run-packaged.mjs')

interface Ctx {
  home: string
  dist: string
  exe: string
  launched: string
  /** 合法的数据目录，路径里**带空格**（Application Support 也带） */
  ok: string
}

function setup(): Ctx {
  const home = join(base, 'home')
  mkdirSync(home, { recursive: true })
  const dist = join(base, 'dist')
  const launched = join(base, 'launched-env.txt')
  const exe = fakeApp(dist, 'mac-arm64', 'Rami', launched)
  return { home, dist, exe, launched, ok: join(base, 'user data', 'run1') }
}

function run(
  ctx: Ctx,
  args: string[],
  extraEnv: Record<string, string> = {},
): { status: number; stdout: string; stderr: string } {
  // 父进程（vitest）带着 SHADOW_NO_NETWORK=1：不去掉的话，拿掉 --offline 那道闸也照样「绿」
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !k.startsWith('SHADOW_') && k !== DIST_OVERRIDE_ENV) env[k] = v
  }
  Object.assign(env, { HOME: ctx.home, [DIST_OVERRIDE_ENV]: ctx.dist }, extraEnv)
  try {
    const stdout = execFileSync(process.execPath, [SCRIPT, ...args], {
      encoding: 'utf8',
      stdio: 'pipe',
      timeout: 20_000,
      killSignal: 'SIGKILL',
      env,
    })
    return { status: 0, stdout, stderr: '' }
  } catch (e) {
    const err = e as { status?: number | null; stdout?: string; stderr?: string }
    return { status: err.status ?? -1, stdout: err.stdout ?? '', stderr: err.stderr ?? '' }
  }
}

describe('run-packaged.mjs 的命令行接线', () => {
  it('不给 --dir → exit 1，没启动', () => {
    const ctx = setup()
    const r = run(ctx, ['--dry-run'])
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('--dir')
    expect(existsSync(ctx.launched)).toBe(false)
  })

  it('--dir 后面没跟路径 → exit 1', () => {
    const ctx = setup()
    const r = run(ctx, ['--dir', '--dry-run'])
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('--dir 后面要跟')
  })

  it('拼错的 --offine → exit 1，没启动', () => {
    const ctx = setup()
    const r = run(ctx, ['--dir', ctx.ok, '--offine'])
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('不认识的参数')
    expect(existsSync(ctx.launched)).toBe(false)
  })

  it('--dir 是真实数据目录的形状 → exit 1，没启动（只比字符串，这个路径不存在）', () => {
    const ctx = setup()
    const r = run(ctx, ['--dir', '/Users/someone/Library/Application Support/youtube-shadow-reading', '--dry-run'])
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('真实数据目录')
    expect(r.stdout).not.toContain('可执行文件')
  })

  it('--dir 是（假主目录下的）真实目录 → exit 1', () => {
    const ctx = setup()
    const r = run(ctx, ['--dir', realUserData(ctx.home), '--dry-run'])
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('真实数据目录')
  })

  it('--dir 套着（假主目录下的）真实目录 → exit 1', () => {
    const ctx = setup()
    const r = run(ctx, ['--dir', join(ctx.home, 'Library'), '--dry-run'])
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('套着')
  })

  it('--dir 是指向真实目录的软链接 → exit 1（realpath 那一步）', () => {
    const ctx = setup()
    mkdirSync(realUserData(ctx.home), { recursive: true })
    const link = join(base, 'innocent-looking')
    symlinkSync(realUserData(ctx.home), link)
    const r = run(ctx, ['--dir', link, '--dry-run'])
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('软链接解析后')
  })

  it('dist 下两个 .app → exit 1，没启动', () => {
    const ctx = setup()
    fakeApp(ctx.dist, 'mac', 'Rami', ctx.launched)
    const r = run(ctx, ['--dir', ctx.ok, '--dry-run'])
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('恰好一个 .app')
    expect(existsSync(ctx.launched)).toBe(false)
  })

  it('--dry-run：打印补充 A 那句话、目录、可执行文件、SHADOW_USER_DATA；不启动、不建目录', () => {
    const ctx = setup()
    const r = run(ctx, ['--dir', ctx.ok, '--dry-run'])
    expect(r.status).toBe(0)
    expect(r.stdout).toContain(PACKAGED_WARNING)
    expect(r.stdout).toContain(`数据目录：${ctx.ok}`)
    expect(r.stdout).toContain(`可执行文件：${ctx.exe}`)
    expect(r.stdout).toContain(`SHADOW_USER_DATA=${ctx.ok}`)
    // 没加 --offline：没有网络闸，并且明说会联网（阳性对照）
    expect(r.stdout).not.toContain('SHADOW_NO_NETWORK')
    expect(r.stdout).toContain('会联网')
    expect(existsSync(ctx.launched)).toBe(false)
    expect(existsSync(ctx.ok)).toBe(false)
  })

  it('--offline --dry-run → exit 1，stderr 说清原因和办法，什么都没打印', () => {
    const ctx = setup()
    const r = run(ctx, ['--dir', ctx.ok, '--offline', '--dry-run'])
    expect(r.status).toBe(1)
    expect(r.stderr).toContain(OFFLINE_REFUSED)
    expect(r.stdout).not.toContain('可执行文件')
    expect(existsSync(ctx.launched)).toBe(false)
  })

  it('名字沾边的普通目录不误拦', () => {
    const ctx = setup()
    const r = run(ctx, ['--dir', join(base, 'my-youtube-shadow-reading-copy', 'x'), '--dry-run'])
    expect(r.status).toBe(0)
  })

  /**
   * 不加 --dry-run 的这两条：放行时启动的是**假包**（shell 脚本，只写一份环境变量到临时目录）。
   *
   * #73 那条（--offline）**故意不带 --dry-run、其余条件全合法**：闸一坏，假包就真被启动、
   * 留下 `launched`、退出码 0 —— 红得出来，而且红在「启动了」这件事本身上。
   */
  it('真启动（假包）+ --offline → exit 1，假包没被启动、目录没建（BACKLOG #73）', () => {
    const ctx = setup()
    const r = run(ctx, ['--dir', ctx.ok, '--offline'])
    expect(r.status).toBe(1)
    expect(r.stderr).toContain(OFFLINE_REFUSED)
    expect(existsSync(ctx.launched)).toBe(false)
    expect(existsSync(ctx.ok)).toBe(false)
  })

  it('真启动（假包）：子进程拿到 SHADOW_USER_DATA；继承来的 SHADOW_NO_NETWORK、替身开关、YTDLP_PATH 都被去掉', () => {
    const ctx = setup()
    const r = run(ctx, ['--dir', ctx.ok], { SHADOW_NO_NETWORK: '1', SHADOW_FAKE_LLM: 'ok', YTDLP_PATH: '/x/yt-dlp' })
    expect(r.status).toBe(0)
    expect(r.stdout).toContain(PACKAGED_WARNING)
    const got = readFileSync(ctx.launched, 'utf8').split('\n')
    expect(got).toContain(`SHADOW_USER_DATA=${ctx.ok}`)
    expect(got.some((l) => l.startsWith('SHADOW_NO_NETWORK='))).toBe(false)
    expect(got.some((l) => l.startsWith('SHADOW_FAKE_LLM='))).toBe(false)
    expect(got.some((l) => l.startsWith('YTDLP_PATH='))).toBe(false)
    expect(existsSync(ctx.ok)).toBe(true)
  })
})
