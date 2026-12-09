import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { createWriteStream, existsSync } from 'node:fs'
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { once } from 'node:events'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import type { AppErrorCode, YtDlpProgress, YtDlpStatus } from '@shared/types'
import { networkBlocked, NetworkBlockedError } from './no-network'
import {
  FIRST_RUN_TIMEOUT_MS,
  YTDLP_DIR,
  YTDLP_EXE,
  YTDLP_TAG_FILE,
  findYtDlpPath,
  isNewerTag,
  legacyBinPath,
  onedirBinPath,
  readYtDlpTag,
  ytDlpVersion,
} from './ytdlp'

/**
 * yt-dlp 的下载：现在主要用来**在后台换成新版**（v2.1.1）。
 *
 * ## 安装包里已经带了一份，为什么还留着下载
 *
 * v2.1 把 yt-dlp 从包里拿掉、改成第一次使用时下载，理由是"抓字幕本来就要联网，
 * 带一份换不来离线能力"。那个理由没错，但漏算了**等待**：全新安装后第一次贴链接要等
 * 下载 54MB + 新文件首次运行，实测约 34 秒，而且 GitHub 连不上时第一步就走不下去。
 * v2.1.1 把它重新打进包（见 electron-builder.yml 的 extraResources），首次使用只剩预热。
 *
 * 但包里那份会**过时**：yt-dlp 发版很勤，YouTube 一改版旧版就抓不到字幕，而用户不会
 * 为此重装应用。所以下载逻辑整套留着，换了个用途：
 *   · {@link GithubYtDlpProvisioner.checkForUpdate}：最多每 7 天问一次有没有新版，有就下到 userData；
 *   · `ensure({ force: true })`：手动更新；
 *   · 一份文件夹版都没有时（开发期没跑过 `npm run fetch:ytdlp`）照旧是"首次下载"。
 * 用哪一份由 ytdlp.ts 的候选顺序决定：userData 那份和包里那份里 tag 新的。
 *
 * ## 为什么不和 scripts/fetch-ytdlp.mjs 共用一份实现
 *
 * 两边做的是同一件事（解析 tag、校验、ditto 解压、写 tag），但构建脚本是一次性的、
 * 失败就退出；运行时这份要面对真实用户的网络：进度、取消、重试、不留残骸、不动原有那份。
 * 两者共享的只有资产名和目录结构。
 */

/** GitHub release 的根。资产名是**硬编码的字符串**，上游改名就会 404 —— 所以报错里要带上试过的 URL */
export const GITHUB_RELEASES = 'https://github.com/yt-dlp/yt-dlp/releases'
/** 文件夹版（onedir）。为什么不用单文件的 `yt-dlp_macos`，见 ytdlp.ts 开头 */
export const YTDLP_ASSET = 'yt-dlp_macos.zip'
export const SUMS_ASSET = 'SHA2-256SUMS'

/** 进度推送的节流：37MB 按 64KB 一块是 500 多次，不节流会把 IPC 刷爆 */
const PROGRESS_INTERVAL_MS = 150

/**
 * 下载**卡住**多久就放弃（不是"总共下多久"，见 streamToFile 的注释）。
 * 这个值和下面的重试次数是 2026-10-28 真实下载实测之后可以调的旋钮。
 */
const STALL_TIMEOUT_MS = 60_000

/** 两个小请求（探 tag、取 SUMS）的超时。它们只有几百字节，慢成这样就是不通 */
const SMALL_REQUEST_TIMEOUT_MS = 30_000

type Env = Record<string, string | undefined>
type FetchImpl = typeof globalThis.fetch
/** 把下载好的 zip 解到 `destDir`（目录不存在时由它创建） */
type ExtractImpl = (zipPath: string, destDir: string) => Promise<void>

const execFileAsync = promisify(execFile)

/**
 * 用系统自带的 `ditto` 解压。
 *
 * 不引第三方 zip 库：应用只跑在 macOS 上，`/usr/bin/ditto` 一定在，
 * 而且它保留可执行位和压缩包里 Python.framework 的符号链接——
 * 这两样丢了任何一个，解出来的 yt-dlp 都跑不起来。
 */
const dittoExtract: ExtractImpl = async (zipPath, destDir) => {
  await execFileAsync('/usr/bin/ditto', ['-x', '-k', zipPath, destDir], { timeout: 120_000 })
}

export class YtDlpProvisionError extends Error {
  constructor(
    readonly code: AppErrorCode,
    message: string,
  ) {
    super(message)
    this.name = 'YtDlpProvisionError'
  }
}

export interface EnsureOptions {
  /** 已经在位时也重下一遍（「更新 yt-dlp」走这条，顺带收掉 #10a） */
  force?: boolean
}

export interface YtDlpProvisioner {
  /** 确保二进制在位并返回绝对路径。**已在位时一个请求都不发。** */
  ensure(options?: EnsureOptions): Promise<string>
  /** 只报现状，不联网、不下载 */
  status(): YtDlpStatus
  /** 取消正在进行的下载。没有在下载时什么都不做 */
  cancel(): void
  /** 等后台的下载 / 升级收尾（没有在飞的就立刻返回）。可选：只有真会下载的实现才需要 */
  whenIdle?(): Promise<void>
  /** 到期了才问一次有没有新版，有就在后台下载。可选，理由同上。**从不抛** */
  checkForUpdate?(now?: number): Promise<UpdateCheckResult>
}

/**
 * 后台更新检查的结果（只给日志和测试看，界面不显示）：
 *   · `throttled` 距离上次检查不到 7 天，一个请求都没发；
 *   · `current`   问过了，本机最好的那份不比最新版旧；
 *   · `updated`   下载并换上了新版；
 *   · `failed`    问不到或者下载失败——下次启动再试。
 */
export type UpdateCheckResult = 'throttled' | 'current' | 'updated' | 'failed'

/** 两次更新检查之间至少隔多久 */
export const UPDATE_CHECK_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000
/** 记"上次检查是什么时候"的小文件，在 `userData/bin` 下，内容是毫秒时间戳 */
export const UPDATE_CHECK_STAMP = '.update-checked'

/**
 * 真实实现：从 GitHub release 下载、校验 sha256、原子落地。
 *
 * `baseUrl` / `fetchImpl` 都是注入的，所以打包用例能拿一个本地 http server
 * 把**除了"真网络"以外的每一步**（解析重定向、流式 sha256、原子改名、chmod、
 * `--version` 自检）都真跑一遍（TDD §4.5 用例 ④⑤）。
 */
export class GithubYtDlpProvisioner implements YtDlpProvisioner {
  private readonly binDir: string
  private readonly baseUrl: string
  private readonly fetchImpl: FetchImpl
  private readonly env: Env
  private readonly cwd: string
  private readonly bundledDir?: string
  private readonly stallTimeoutMs: number
  private readonly extract: ExtractImpl
  /** 这次运行里把旧的单文件版换成文件夹版已经失败过一次。失败过就不再试，免得每抓一次字幕都去敲一次 GitHub */
  private upgradeFailed = false
  private readonly onProgress?: (p: YtDlpProgress | null) => void
  /**
   * 单飞。两个入口（抓字幕前、自检栏的「下载」）+ 用户连点，
   * 不去重就会同时下两份 37MB，而且两份都往同一个目标改名。
   *
   * ⚠️ 单飞只有在**两个入口共用同一个实例**时才成立——所以 provisioner
   * 在 `index.ts` 里造一个，同时交给 captions source 和 IPC 层（§4.3）。
   */
  private inFlight: Promise<string> | null = null
  private controller: AbortController | null = null
  /**
   * 在飞的这次下载是不是**后台更新**。是的话不推进度、`status()` 也照旧报 ready：
   * 用户手里那份好好的能用，这时候在界面上显示"正在下载 yt-dlp"只会让人以为
   * 抓字幕在等它。有人显式要下载（force / 一份都没有）并撞上这次在飞的，就转成前台。
   */
  private quiet = false

  constructor(opts: {
    /** 放二进制的目录，通常是 `userData/bin` */
    binDir: string
    baseUrl?: string
    fetchImpl?: FetchImpl
    env?: Env
    /** 开发期候选的基准目录。只为测试留的缝，见 ytdlp.ts 的 ytDlpCandidates */
    cwd?: string
    /** 安装包里那份所在的目录。见 ytdlp.ts 的 ytDlpCandidates：必须由调用方传，不在里面读 resourcesPath */
    bundledDir?: string
    /**
     * 下载**卡住**多久放弃，默认 {@link STALL_TIMEOUT_MS}。
     *
     * 做成可注入的有两个用处：单测里调到 100ms 才验得到这条路（真等 60 秒
     * 没人会跑），而且 2026-10-28 那次真实下载之后要调的就是这个值。
     */
    stallTimeoutMs?: number
    /** 解压的实现。**只为测试留的缝**：单测里没有真的 zip，换成一个拷文件的替身 */
    extract?: ExtractImpl
    /**
     * 进度的**唯一**出口，构造时给一次。
     *
     * 刻意不做成 `ensure()` 的参数：那样每个调用点都要记着传，
     * 而漏传的表现是"下载时界面一动不动"——看起来像卡死，排查起来却毫无线索。
     * 窗口本来就只有一个，一个 sink 够了。
     */
    onProgress?: (p: YtDlpProgress | null) => void
  }) {
    this.binDir = opts.binDir
    this.baseUrl = opts.baseUrl ?? GITHUB_RELEASES
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch
    this.env = opts.env ?? process.env
    this.cwd = opts.cwd ?? process.cwd()
    this.bundledDir = opts.bundledDir
    this.stallTimeoutMs = opts.stallTimeoutMs ?? STALL_TIMEOUT_MS
    this.extract = opts.extract ?? dittoExtract
    this.onProgress = opts.onProgress
  }

  private find(): string | null {
    return findYtDlpPath(this.binDir, this.env, this.cwd, this.bundledDir)
  }

  /** 这条路径是不是文件夹版（不管是 userData 的、包里的还是开发期的） */
  private isOnedir(path: string): boolean {
    return path.endsWith(join(YTDLP_DIR, YTDLP_EXE))
  }

  status(): YtDlpStatus {
    if (this.inFlight && !this.quiet) return { state: 'downloading', path: null }
    const path = this.find()
    return path ? { state: 'ready', path } : { state: 'missing', path: null }
  }

  async ensure(options: EnsureOptions = {}): Promise<string> {
    if (!options.force) {
      const existing = this.find()
      if (existing) {
        const isLegacy = !!this.binDir && existing === legacyBinPath(this.binDir)
        if (!isLegacy) {
          /*
            ## 有一份能用的就立刻返回，**不为"第一次"联网**

            装好的应用里永远走这条：包里带着一份文件夹版。换新版是 checkForUpdate 的事，
            不在这里做——这里是抓字幕的必经之路，不能让它等网络。

            顺手把 2.1.0 留下的单文件版清掉：有文件夹版可用之后候选顺序里轮不到它了，
            留着只是 37MB 的死重。不等它、删不掉也不影响使用。
          */
          if (this.binDir && this.isOnedir(existing)) {
            void rm(legacyBinPath(this.binDir), { force: true }).catch(() => {})
          }
          return existing
        }
        /*
          ## 只有旧的单文件版：能用，先用着，后台换掉

          只会出现在**没有包里那份**的环境（开发期）里：2.1.0 下载的单文件版每次启动
          6～22 秒，要主动换成文件夹版。

          ⚠️ **不让调用方等这次升级**：下载 54MB 加首次运行要几十秒，让正在等字幕的人
          为"以后会快"多等这么久是本末倒置。这一次照旧用旧的，换好之后下一次自然用新的
          （候选顺序里文件夹版在前）。换不成（没网等）就一直用旧的，这次运行里不再试。
        */
        if (!this.upgradeFailed) this.upgradeInBackground()
        return existing
      }
    }
    return this.startDownload()
  }

  /** 等后台的下载 / 升级收尾。没有在飞的就立刻返回。给启动预热和测试用 */
  async whenIdle(): Promise<void> {
    await this.inFlight?.catch(() => {})
  }

  /**
   * 后台更新：**到期了才问**，问到有新版才下载。
   *
   * ## 为什么要有它
   *
   * 包里那份 yt-dlp 的版本停在打包那天，而 YouTube 一改版旧版就抓不到字幕。
   * 不主动换的话，用户看到的是"字幕突然抓不到了"，而唯一的办法是等应用发新版。
   *
   * ## 节流
   *
   * 距离上次检查不到 {@link UPDATE_CHECK_INTERVAL_MS}（7 天）就**一个请求都不发**。
   * 时间戳落在 `<binDir>/.update-checked`。它只在**得出结论**（已是最新 / 换好了）时才写：
   * 问不到、下载失败都不写，下次启动再试——没网的那次不该让更新平白晚七天。
   * 代价是上游的资产真坏了的时候每次启动都会试一次下载；启动是人发起的，次数有限。
   *
   * ## 到期之后
   *
   * 解析最新 tag（一次重定向请求，几百字节），和本机最好的那份（userData 的和包里的
   * 取新的）比。不比它新就结束。新的话走和手动下载**同一条路**（校验 sha256、暂存目录里
   * 自检、原子替换）下到 userData，只是不推进度（见 quiet）。
   *
   * ⚠️ 本机一份文件夹版都没有（只有旧单文件版、或者什么都没有）时不归这里管：
   * 那是 ensure 的事。`YTDLP_PATH` 指着别处时也不动——那是有人明确说了"用这份"。
   *
   * **从不抛**：这是后台的事，失败不该以任何形式打扰用户。
   */
  async checkForUpdate(now: number = Date.now()): Promise<UpdateCheckResult> {
    if (!this.binDir) return 'failed'
    const stampPath = join(this.binDir, UPDATE_CHECK_STAMP)
    try {
      const last = Number((await readFile(stampPath, 'utf8')).trim())
      // 时间戳在未来（改过系统时间）不算数，否则会把检查无限期推后
      if (Number.isFinite(last) && last <= now && now - last < UPDATE_CHECK_INTERVAL_MS) {
        return 'throttled'
      }
    } catch {
      // 没有这个文件 = 从来没检查过
    }

    try {
      const existing = this.find()
      if (!existing || !this.isOnedir(existing) || existing === this.env.YTDLP_PATH) return 'failed'
      if (this.inFlight) return 'failed'

      const latest = await this.resolveTag()
      // find() 给的就是本机最好的那份（候选顺序里 tag 新的在前），它的 tag 在可执行文件旁边。
      // 没有 tag 文件读出来是 ''，比任何 tag 都旧（见 readYtDlpTag）——于是会下载一份带 tag 的
      const local = readYtDlpTag(dirname(dirname(existing)))
      let result: UpdateCheckResult = 'current'
      if (isNewerTag(latest, local)) {
        await this.startDownload({ tag: latest, quiet: true })
        result = 'updated'
      }
      await mkdir(this.binDir, { recursive: true })
      await writeFile(stampPath, `${now}\n`)
      return result
    } catch (e) {
      console.warn('[yt-dlp] 后台更新没成，继续用现有的那份：', e)
      return 'failed'
    }
  }

  private upgradeInBackground(): void {
    if (this.inFlight) return
    void this.startDownload().catch((e) => {
      this.upgradeFailed = true
      console.warn('[yt-dlp] 没能换成文件夹版，继续用旧的单文件版（会慢）：', e)
    })
  }

  private startDownload(opts: { tag?: string; quiet?: boolean } = {}): Promise<string> {
    if (!this.inFlight) {
      this.controller = new AbortController()
      this.quiet = opts.quiet ?? false
      this.inFlight = this.download(this.controller.signal, opts.tag).finally(() => {
        const wasQuiet = this.quiet
        this.inFlight = null
        this.controller = null
        this.quiet = false
        // 结束推一个 null：成功和失败都推，界面靠它把进度条收起来
        if (!wasQuiet) this.onProgress?.(null)
      })
    } else if (!opts.quiet) {
      // 有人显式要这次下载的结果了：后台更新转成前台，进度开始往外推
      this.quiet = false
    }
    return this.inFlight
  }

  cancel(): void {
    this.controller?.abort()
  }

  /**
   * ## 为什么先解析 tag，再让两个文件都从那个 tag 取
   *
   * `latest/download/<asset>` 有**竞态**：二进制和 SUMS 是两次请求，
   * 中间要是发了新版本，拿到的就是"新二进制 + 旧校验和"，**校验必然不过**。
   * yt-dlp 发版很勤，这不是理论风险。
   *
   * 不走 `api.github.com`：它有 60 次/小时的未认证限流，而 release 页面的重定向没有。
   */
  private async download(signal: AbortSignal, knownTag?: string): Promise<string> {
    /*
      ⚠️ `binDir` 为空 = 这个实例是"只认已经在位的那份"（smoke / seg:report 那条路）。
      走到这里说明有人指望它下载，但它不知道该下到哪儿。
      **宁可在这里响亮失败**，也不要 mkdir('') 抛一个 ENOENT 让人去猜。
    */
    if (!this.binDir) {
      throw new YtDlpProvisionError(
        'YTDLP_DOWNLOAD',
        '这个 yt-dlp provisioner 没配下载目录（binDir 是空的），下载不了。' +
          '要能下载的话，用 createYtDlpProvisioner(join(userData, "bin")) 造一个。',
      )
    }
    // 后台更新已经为了比较解析过一次 tag，直接用，不再多发一次请求
    const tag = knownTag ?? (await this.resolveTag(signal))
    const binUrl = `${this.baseUrl}/download/${tag}/${YTDLP_ASSET}`
    const sumsUrl = `${this.baseUrl}/download/${tag}/${SUMS_ASSET}`

    const expected = await this.expectedSha256(sumsUrl, signal)

    await mkdir(this.binDir, { recursive: true })
    const finalDir = join(this.binDir, YTDLP_DIR)
    // 临时文件和目标**同目录**：rename 才是原子的（跨文件系统会退化成拷贝）
    const rand = randomBytes(6).toString('hex')
    const zipTmp = join(this.binDir, `${YTDLP_DIR}.${rand}.zip.part`)
    const staging = join(this.binDir, `${YTDLP_DIR}.${rand}.part`)

    try {
      const actual = await this.streamToFile(binUrl, zipTmp, signal)
      if (actual !== expected) {
        throw new YtDlpProvisionError(
          'YTDLP_CHECKSUM',
          `下载的 yt-dlp 校验不过，已丢弃。期望 ${expected.slice(0, 12)}…，实际 ${actual.slice(0, 12)}…`,
        )
      }

      // 校验的是 zip 本身（SUMS 里就是 zip 的哈希），**校验过了才解压**
      await this.extract(zipTmp, staging)
      const stagedExe = join(staging, YTDLP_EXE)
      if (!existsSync(stagedExe)) {
        throw new YtDlpProvisionError(
          'YTDLP_DOWNLOAD',
          `yt-dlp 的压缩包解开后没有 ${YTDLP_EXE}，可能是上游改了包里的结构，已丢弃`,
        )
      }
      // 0o755 而不是 0o777：只有自己要写它
      await chmod(stagedExe, 0o755)

      /*
        自检：能跑出版本号才算装上了。下得对但跑不起来（架构不符、被 Gatekeeper 拦）
        在这里暴露，而不是等用户贴链接时表现成一条莫名的抓取失败。

        ⚠️ 两件事和以前不一样：
          · **在暂存目录里自检，过了才换上去**。以前是先换再检，检不过就删——
            那样 force 更新失败时连原来那份好的也没了。
          · 超时用 FIRST_RUN_TIMEOUT_MS。新解压的文件第一次运行要被系统扫一遍，
            实测最长 24 秒；这一次顺带把它"跑热"，之后每次启动约 0.4 秒。
            （改名不会让系统重扫，实测改名后仍是 0.5 秒。）
      */
      try {
        await ytDlpVersion(stagedExe, FIRST_RUN_TIMEOUT_MS)
      } catch (e) {
        throw new YtDlpProvisionError(
          'YTDLP_DOWNLOAD',
          `yt-dlp 下载完了但跑不起来，已删除：${e instanceof Error ? e.message : String(e)}`,
        )
      }

      // tag 记在旁边：以后和包里那份比新旧靠它（见 ytdlp.ts 的 readYtDlpTag）。
      // 写在换上去**之前**，换上去的就已经是完整的一份
      await writeFile(join(staging, YTDLP_TAG_FILE), `${tag}\n`)

      await rm(finalDir, { recursive: true, force: true })
      await rename(staging, finalDir)
    } catch (e) {
      // ⚠️ 失败一律**不留残骸**，而且原有那份（如果有）一个字节没动——
      // 换上去是最后一步，在它之前出错 finalDir 根本没被碰过。
      await rm(zipTmp, { force: true })
      await rm(staging, { recursive: true, force: true })
      throw e
    }

    await rm(zipTmp, { force: true })
    // 刚下到的就是最新版，等于检查过一次更新：记下时间，免得紧接着的更新检查再问一遍
    await writeFile(join(this.binDir, UPDATE_CHECK_STAMP), `${Date.now()}\n`).catch(() => {})
    // 旧的单文件版用不着了（候选顺序里文件夹版在前）。删掉省 37MB；删不掉也不影响使用
    await rm(legacyBinPath(this.binDir), { force: true }).catch(() => {})
    return onedirBinPath(this.binDir)
  }

  /**
   * 从 `latest/download` 的重定向里取出 tag。只看**第一跳**：
   * GitHub 一共跳两次（github.com → release-assets.githubusercontent.com），
   * 第一跳的 Location 就已经带着 tag 了。
   */
  private async resolveTag(signal?: AbortSignal): Promise<string> {
    const url = `${this.baseUrl}/latest/download/${YTDLP_ASSET}`
    const res = await this.transient(() =>
      this.fetchImpl(url, { redirect: 'manual', signal: small(signal) }),
    )
    const location = res.headers.get('location')
    const tag = location?.match(/\/releases\/download\/([^/]+)\//)?.[1]
    if (!tag) {
      throw new YtDlpProvisionError(
        'YTDLP_DOWNLOAD',
        `没能从 GitHub 的重定向里认出版本号（${url} 回了 ${res.status}）。` +
          `可能是上游改了资产名 ${YTDLP_ASSET}。`,
      )
    }
    /*
      ⚠️ tag 来自**响应头**，要当不可信输入校验。
      最终的 URL 主机名永远来自我们自己的 baseUrl 常量（下面是拼 `${baseUrl}/download/${tag}/…`），
      所以攻击面只剩路径：tag 里塞 `../..` 能把请求拐到同主机的别处去。
      只放行 release tag 真正用得到的字符。

      ⚠️ 光写 `/^[\w.-]+$/` **不够**，这是写完被自己的用例抓出来的：
      Location 里塞 `/releases/download/../../../etc/yt-dlp_macos` 时，
      正则 `([^/]+)` 捕到的是 `..`，而 `..` 由纯 `.` 组成、**完全通过**那个字符白名单。
      所以还要显式挡住 `..`，并要求第一个字符是字母数字。
      （真实的 tag 长这样：`2026.10.26`、`2023.07.06.dev0`。）
    */
    if (!/^\w[\w.-]*$/.test(tag) || tag.includes('..')) {
      throw new YtDlpProvisionError('YTDLP_DOWNLOAD', `GitHub 给的版本号不像版本号：${tag}`)
    }
    return tag
  }

  /** 取 SUMS 里 `yt-dlp_macos` 那一行。文件才 1.6KB，整个读进来没问题 */
  private async expectedSha256(url: string, signal?: AbortSignal): Promise<string> {
    const res = await this.transient(() => this.fetchImpl(url, { signal: small(signal) }))
    if (!res.ok) {
      throw new YtDlpProvisionError(
        'YTDLP_DOWNLOAD',
        `取校验和失败（HTTP ${res.status}）：${url}`,
      )
    }
    const text = await res.text()
    for (const line of text.split('\n')) {
      // 格式是 `<64 位十六进制>  <文件名>`
      const m = line.trim().match(/^([0-9a-f]{64})\s+(\S+)$/i)
      if (m && m[2] === YTDLP_ASSET) return m[1].toLowerCase()
    }
    throw new YtDlpProvisionError(
      'YTDLP_CHECKSUM',
      `${SUMS_ASSET} 里没有 ${YTDLP_ASSET} 这一行，没法校验，已放弃`,
    )
  }

  /**
   * 边下边算 sha256，不先整个落盘再读第二遍（37MB 读两遍纯属浪费）。
   * 返回算出来的十六进制摘要。
   */
  private async streamToFile(url: string, tmp: string, signal: AbortSignal): Promise<string> {
    return this.transient(async () => {
      /*
        ## 超时按"卡住多久"算，不按"总共多久"算

        37MB 在慢网上下十分钟是正常的，所以**总时长不能当超时**——
        那只会在网慢的时候误杀。真正该放弃的情况是**一个字节都不来了**：
        连接挂着、对面不回，没有这个判断的话界面会永远停在某个进度上，
        而用户除了强退没有别的办法（2026-10-28 Xixi 说他这台机器访问部分外网
        不稳定，所以这条不是理论风险）。

        超时触发时**不当成取消**，而是抛 TransientError —— 卡住是抖动，
        按 §4.2 该自动重试一次。真正的用户取消走的是外面那个 signal。
      */
      const stall = new AbortController()
      let timer: NodeJS.Timeout | undefined
      const resetStall = () => {
        clearTimeout(timer)
        timer = setTimeout(() => stall.abort(), this.stallTimeoutMs)
      }
      resetStall()
      const combined = AbortSignal.any([signal, stall.signal])

      try {
        return await this.readStream(url, tmp, combined, stall, resetStall)
      } finally {
        clearTimeout(timer)
      }
    })
  }

  private async readStream(
    url: string,
    tmp: string,
    combined: AbortSignal,
    stall: AbortController,
    resetStall: () => void,
  ): Promise<string> {
    const signal = combined
    {
      const res = await this.fetchImpl(url, { signal })
      if (!res.ok || !res.body) {
        throw new YtDlpProvisionError(
          'YTDLP_DOWNLOAD',
          `下载 yt-dlp 失败（HTTP ${res.status}）：${url}`,
        )
      }

      /*
        ⚠️ Content-Length **可能没有**。那时界面只显示已下载字节数，
        **绝不编一个百分比**：编出来的百分比会卡在某个数上不动，看起来像死了，
        比"没有百分比"更糟。所以这里如实传 null，由界面决定怎么说。
      */
      const len = Number(res.headers.get('content-length'))
      const totalBytes = Number.isFinite(len) && len > 0 ? len : null

      const hash = createHash('sha256')
      const out = createWriteStream(tmp)
      const reader = res.body.getReader()
      let received = 0
      let lastReport = 0

      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          // 来了字节就把"卡住"的计时重新开始
          resetStall()
          hash.update(value)
          received += value.byteLength
          if (!out.write(value)) await once(out, 'drain')
          const now = Date.now()
          if (now - lastReport >= PROGRESS_INTERVAL_MS) {
            lastReport = now
            if (!this.quiet) this.onProgress?.({ receivedBytes: received, totalBytes })
          }
        }
        // 最后报一次，否则进度条会停在"差一点"
        if (!this.quiet) this.onProgress?.({ receivedBytes: received, totalBytes })
      } catch (e) {
        // 卡住导致的 abort 要还原成"抖动"，而不是"用户取消了"
        if (stall.signal.aborted) {
          throw new TransientError(
            `下载卡住了：${this.stallTimeoutMs / 1000} 秒一个字节都没来（已收到 ${received}）`,
          )
        }
        throw e
      } finally {
        await new Promise<void>((resolve, reject) => {
          out.end((err: Error | null | undefined) => (err ? reject(err) : resolve()))
        })
      }

      /*
        说出来的长度和真收到的不一致 = 中途断流。
        单靠 sha256 也能发现，但错误码会变成"校验不过"，
        而断流是**抖动**、该自动重试一次，两者的处理方式正好相反（§4.2）。
      */
      if (totalBytes !== null && received !== totalBytes) {
        throw new TransientError(`下载中断：收到 ${received} 字节，说好是 ${totalBytes}`)
      }
      return hash.digest('hex')
    }
  }

  /**
   * ## 重试策略：只重试抖动，不重试校验不过（TDD §4.2）
   *
   * - **断流 / 超时 / DNS**：自动重试一次。37MB 的下载中途断一次很常见。
   * - **校验不过**：不重试。竞态已经被 tag 的做法消掉了，剩下的原因
   *   （代理篡改、磁盘写坏）重试只是把同一个错误再做一遍，还让人以为在正常工作。
   * - **HTTP 4xx/5xx**：不重试。多半是资产改名或上游出问题，重试解决不了。
   * - **用户取消**：当然不重试。
   */
  private async transient<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run()
    } catch (e) {
      if (!isTransient(e)) throw toProvisionError(e)
      try {
        return await run()
      } catch (again) {
        throw toProvisionError(again)
      }
    }
  }
}

/** 收到的字节数和 Content-Length 对不上 —— 当抖动处理 */
class TransientError extends Error {}

function isTransient(e: unknown): boolean {
  if (e instanceof YtDlpProvisionError) return false
  if (e instanceof TransientError) return true
  if (e instanceof Error) {
    if (e.name === 'AbortError') return false
    /*
      fetch 自己的失败（DNS、连接重置、对面掐断）一律是 `TypeError: fetch failed`，
      真正的原因挂在 `cause` 上。

      ⚠️ **刻意不把裸 `Error` 也算抖动**（第一版这么写过）。
      那样会把"磁盘满了写不进去"这类根本不该重试的错也重试一遍——
      白等一轮，而且错误信息里完全看不出重试过。
    */
    return e.name === 'TypeError' || e.name === 'FetchError'
  }
  return false
}

/** 小请求的超时：和用户的取消信号合成一个 */
function small(signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(SMALL_REQUEST_TIMEOUT_MS)
  return signal ? AbortSignal.any([signal, timeout]) : timeout
}

function toProvisionError(e: unknown): Error {
  if (e instanceof YtDlpProvisionError) return e
  if (e instanceof NetworkBlockedError) return e
  if (e instanceof Error && e.name === 'AbortError') return e
  /*
    断流 / 卡住，而且**已经自动重试过一次了**。
    这一句要说出"重试过"，否则用户以为点一下「重试」就好——
    实际上程序已经替他试过一遍了。
  */
  if (e instanceof TransientError) {
    return new YtDlpProvisionError('YTDLP_NETWORK', `${e.message}（已自动重试一次）`)
  }
  return new YtDlpProvisionError(
    'YTDLP_NETWORK',
    `连不上网，没能下载 yt-dlp：${e instanceof Error ? e.message : String(e)}`,
  )
}

/**
 * 网络闸开着时的替身（见 no-network.ts）。
 *
 * ⚠️ 它**不在构造时抛**，而是在 `ensure()` 时抛。别的真实出口（`YtDlpCaptionsSource`、
 * `createLlmProvider`）都是一构造就抛，这里刻意不一样：provisioner 是在 IPC 注册时
 * 造出来的，构造就抛会让**所有**离线测试里的应用在启动阶段崩掉——
 * 而"没有 yt-dlp 时应用照常启动"恰好是 M1 要验的事。
 *
 * `status()` 照常工作：报现状不需要网络。
 */
class BlockedYtDlpProvisioner implements YtDlpProvisioner {
  constructor(
    private readonly binDir: string,
    private readonly env: Env,
    private readonly bundledDir?: string,
  ) {}

  status(): YtDlpStatus {
    const path = findYtDlpPath(this.binDir, this.env, process.cwd(), this.bundledDir)
    return path ? { state: 'ready', path } : { state: 'missing', path: null }
  }

  /**
   * 已经有一份能用的（包里带的、`YTDLP_PATH` 指的）时照常给出来：**那不需要网络**。
   * 只有真的要下载（一份都没有 / force）才是闸该拦的事。
   */
  async ensure(options: EnsureOptions = {}): Promise<string> {
    const existing = options.force ? null : this.status().path
    if (existing) return existing
    throw new NetworkBlockedError('下载 yt-dlp（会真的请求 GitHub）')
  }

  cancel(): void {
    // 没有在下载，没什么可取消的
  }
}

/**
 * 工厂 —— 也是"真身 vs 替身"的决策点，所以网络闸查在这里（和 `createLlmProvider` 同一个路子）。
 *
 * `SHADOW_YTDLP_BASE_URL` 指向本地 http server 时**不是**真实网络出口
 * （和 `SHADOW_FAKE_LLM` 是同一类旋钮），闸不该拦——打包用例 ④⑤ 就靠它
 * 把整条下载流程真跑一遍。
 */
export function createYtDlpProvisioner(
  binDir: string,
  env: Env = process.env,
  onProgress?: (p: YtDlpProgress | null) => void,
  /** 安装包里那份所在的目录，只有打包版传（见 index.ts） */
  bundledDir?: string,
): YtDlpProvisioner {
  const base = env.SHADOW_YTDLP_BASE_URL
  if (!base && networkBlocked(env)) return new BlockedYtDlpProvisioner(binDir, env, bundledDir)
  return new GithubYtDlpProvisioner({
    binDir,
    baseUrl: base || GITHUB_RELEASES,
    env,
    bundledDir,
    onProgress,
  })
}

/**
 * 启动时在后台把 yt-dlp 准备好（v2.1.1）。
 *
 * ## 做两件事
 *
 * 1. **预热**：跑一次 `--version`。安装包里那份 yt-dlp 在新装（或应用更新）之后第一次
 *    运行要被系统扫一遍，实测 7～24 秒；之后每次约 0.4 秒。把这一次挪到启动时后台做，
 *    用户找视频、复制链接的那段时间就把这笔账付掉了。
 *    （开发期一份都没有时，这一步会先把它下载下来。）
 * 2. **到期才检查更新**：见 {@link GithubYtDlpProvisioner.checkForUpdate}。排在预热后面，
 *    不和它抢——用户马上要用的是手里这份。
 *
 * ⚠️ **做不到"任何情况下都在几秒内"**：装好后几秒钟内就贴链接的话，预热还没完，
 * 这一次抓字幕仍然要自己付首次运行的那十几秒。
 *
 * ## 什么时候不做
 *
 * 测试环境一律不做（网络闸开着，或者下载源被换成了替身）：那些用例要自己决定
 * 什么时候下载、什么时候检查更新，启动时偷偷做掉就验不到了。
 *
 * 失败一律吞掉：这是后台的事，不是用户发起的操作。
 */
export async function prewarmYtDlp(
  provisioner: YtDlpProvisioner,
  env: Env = process.env,
): Promise<void> {
  if (networkBlocked(env) || env.SHADOW_YTDLP_BASE_URL) return
  try {
    const path = await provisioner.ensure()
    // 跑一次把它"跑热"。用首次运行的超时：包里那份第一次跑最长要 24 秒，平时的 20 秒不够
    await ytDlpVersion(path, FIRST_RUN_TIMEOUT_MS).catch(() => {})
    await provisioner.whenIdle?.()
    await provisioner.checkForUpdate?.()
  } catch {
    // 见上：后台的事失败了不打扰用户
  }
}
