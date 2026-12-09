import { execFile } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

type Env = Record<string, string | undefined>

/**
 * ## 为什么换成「文件夹版」（onedir）
 *
 * yt-dlp 的 macOS 发布有两种打包：
 *   · `yt-dlp_macos`：**单文件**。每次启动都要先把整个 Python 运行时解到临时目录，
 *     macOS 再把这批新文件扫一遍。实测（Apple 芯片，2026-12）每次 `--version` 约 **22 秒**，
 *     而且每次都这么慢——因为每次解出来的都是"新文件"。
 *   · `yt-dlp_macos.zip`：**文件夹版**。解压一次，之后直接运行。同一台机器上
 *     第一次运行 7～24 秒（系统扫一遍），**之后每次约 0.4 秒**。
 *
 * 抓字幕每次都要启动一遍 yt-dlp，所以单文件版让"贴链接 → 字幕出现"固定多等二十多秒。
 * 文件夹版落在 `<binDir>/yt-dlp_macos/`，可执行文件是里面的 `yt-dlp_macos`。
 * 这个 `<binDir>` 有两处：安装包里的 `Contents/Resources/bin`，和 `userData/bin`（后台更新下到这里）。
 */
export const YTDLP_DIR = 'yt-dlp_macos'
export const YTDLP_EXE = 'yt-dlp_macos'

/** 文件夹版的可执行文件 */
export function onedirBinPath(binDir: string): string {
  return join(binDir, YTDLP_DIR, YTDLP_EXE)
}

/** 2.1.0 及以前下载的单文件版。还能用，只是慢；有文件夹版可用时 provisioner 会把它删掉 */
export function legacyBinPath(binDir: string): string {
  return join(binDir, 'yt-dlp')
}

/** 平时取版本号的超时 */
export const VERSION_TIMEOUT_MS = 20_000
/**
 * **刚装好那一次**的超时。新解压出来的文件第一次运行要被系统扫一遍，
 * 实测最长 24 秒——比平时的 20 秒还长，用平时的超时会把一份好的 yt-dlp 判成"跑不起来"。
 */
export const FIRST_RUN_TIMEOUT_MS = 120_000

/**
 * 文件夹版旁边记版本号的小文件：`<binDir>/yt-dlp_macos/.tag`，内容是 release tag（`2026.12.06`）。
 *
 * 构建期的 `npm run fetch:ytdlp` 和运行时的下载都会写它。有了它才能不起子进程就知道
 * 一份 yt-dlp 是哪一版——`--version` 第一次运行要 7～24 秒，不能拿来做"谁新"的比较。
 */
export const YTDLP_TAG_FILE = '.tag'

/**
 * 读一份文件夹版的 tag。读不到给 `''`。
 *
 * ## 没有 tag 文件怎么算
 *
 * **算最旧**（空串比任何 tag 都小）。会没有 tag 的只有一种：这个分支加 tag 之前的
 * 开发版下载到 userData 的那份（没有发布过）。把"不知道多新"当成"最旧"的后果是
 * 用包里那份，并且下一次到期的更新检查会重新下载一份带 tag 的；反过来当成"最新"
 * 的话，一份来历不明的旧版会永远压着包里的新版。
 *
 * 内容不像 tag（被改坏了）同样算没有。
 */
export function readYtDlpTag(binDir: string): string {
  try {
    const tag = readFileSync(join(binDir, YTDLP_DIR, YTDLP_TAG_FILE), 'utf8').trim()
    return /^\w[\w.-]*$/.test(tag) ? tag : ''
  } catch {
    return ''
  }
}

/**
 * tag 比大小：`a` 比 `b` 新吗。
 *
 * yt-dlp 的 tag 是补零的日期（`2026.12.06`、同一天第二次发版是 `2026.12.06.1`），
 * 按字符串比较就是按时间比较。
 */
export function isNewerTag(a: string, b: string): boolean {
  return a > b
}

/** 安装包里带的那份所在的目录：`<Resources>/bin`。和 electron-builder.yml 的 extraResources 是一对 */
export function bundledBinDir(resourcesPath: string): string {
  return join(resourcesPath, 'bin')
}

/**
 * 两份文件夹版（下载到 userData 的、安装包里带的）按"先用哪份"排好。
 *
 * **谁的 tag 新用谁；一样新（包括都没有 tag）用包里那份**——它在应用的签名里封着，
 * 不会是半份，也不会被别的程序改过。只返回路径，存不存在由调用方看。
 */
function onedirCandidates(binDir?: string, bundledDir?: string): string[] {
  const user = binDir ? onedirBinPath(binDir) : undefined
  const bundled = bundledDir ? onedirBinPath(bundledDir) : undefined
  if (!user || !bundled) return [user, bundled].filter((p): p is string => !!p)
  // 包里那份不在（开发期、或者传进来的目录是空的）时不参与比较
  if (!existsSync(bundled)) return [user, bundled]
  return existsSync(user) && isNewerTag(readYtDlpTag(binDir!), readYtDlpTag(bundledDir!))
    ? [user, bundled]
    : [bundled, user]
}

/**
 * yt-dlp 二进制的定位与调用。
 *
 * ## 候选顺序，和它变过的两次
 *
 * v2：`YTDLP_PATH` → 包里（`process.resourcesPath/bin`）→ `cwd()/resources/bin`，找不到就 throw。
 * v2.1：包里不带了，中间那个候选换成 userData 下第一次使用时下载的那份，找不到返回 `null`。
 * v2.1.1（现在）：**包里重新带一份**，同时保留下载用来在后台换新版（理由见
 * electron-builder.yml 的 extraResources）。于是文件夹版有两个来源，取 tag 新的那个：
 *
 *   `YTDLP_PATH` → userData 的文件夹版 / 包里的文件夹版（**tag 新的在前**）
 *                → 旧的单文件版 → 开发期的 `resources/bin`
 *
 * ⚠️ 找不到仍然返回 `null`、不 throw：开发期没跑过 `npm run fetch:ytdlp` 是正常状态，
 * 由上层决定是触发下载还是提示用户（见 ytdlp-provision.ts）。
 */
export function ytDlpCandidates(
  binDir?: string,
  env: Env = process.env,
  /**
   * 开发期那个候选的基准目录。**只为测试留的缝**：
   * 仓库里 `resources/bin` 可能真的有一份，所以在仓库里跑的单测
   * 无论怎么设 binDir 都会捡到它，于是"一份都没有"那条路根本验不到。
   * 打包用例用的是同一招（把 cwd 设成 `/`，见 tests/packaged/fixtures.ts）。
   */
  cwd: string = process.cwd(),
  /**
   * 安装包里那份所在的目录（`bundledBinDir(process.resourcesPath)`）。
   *
   * ⚠️ **必须由调用方传进来，不许在这里读 `process.resourcesPath`**（和 local-dict.ts
   * 的 dictPathCandidates 同一个教训）：它在开发期和单测里指向 Electron 自己的目录，
   * 函数里直接读的话单测验到的是"这台机器上碰巧有什么"。只有 index.ts 在打包版里传。
   */
  bundledDir?: string,
): string[] {
  return [
    // 测试和开发期的逃生口。打包用例会**刻意清掉它**（tests/packaged/fixtures.ts），
    // 否则"包里那份到底能不能用"就验不到了
    env.YTDLP_PATH,
    ...onedirCandidates(binDir, bundledDir),
    // 2.1.0 留下的单文件。排在文件夹版**后面**：有文件夹版就用快的那份
    binDir ? legacyBinPath(binDir) : undefined,
    // **只有开发期存在**：打包后 cwd 跟项目目录没有半点关系（打包用例把 cwd 设成 '/'）。
    // `npm run fetch:ytdlp` 现在产出文件夹版；后一条是旧脚本留下的单文件，还在就接着用
    onedirBinPath(join(cwd, 'resources', 'bin')),
    join(cwd, 'resources', 'bin', 'yt-dlp'),
  ].filter((p): p is string => typeof p === 'string' && p.length > 0)
}

/** 找得到就给绝对路径，找不到给 `null`（**不抛**，理由见上） */
export function findYtDlpPath(
  binDir?: string,
  env: Env = process.env,
  cwd: string = process.cwd(),
  bundledDir?: string,
): string | null {
  for (const p of ytDlpCandidates(binDir, env, cwd, bundledDir)) {
    if (existsSync(p)) return p
  }
  return null
}

/**
 * 跑 `--version`。
 *
 * 路径是**显式传进来**的，不在函数里自己找：调用方（provisioner 的自检、
 * 自检栏的状态查询）本来就已经拿着那个路径了，让这里再找一遍只会给出
 * "校验了 A、跑的是 B"的可能。
 */
export async function ytDlpVersion(
  binPath: string,
  timeoutMs: number = VERSION_TIMEOUT_MS,
): Promise<string> {
  const { stdout } = await execFileAsync(binPath, ['--version'], {
    timeout: timeoutMs,
  })
  return stdout.trim()
}

// URL 解析搬到了 shared/youtube.ts —— 渲染进程播放时也要用同一套规则。
// 这里再导出一次，主进程这侧的调用方不用改 import。
export { parseVideoId } from '@shared/youtube'
