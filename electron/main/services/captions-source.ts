import { execFile } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { hasOwnPunctuation } from '@shared/punctuation-rule'
import type { AppErrorCode, CaptionsResult, Cue } from '@shared/types'
import { parseVideoId } from '@shared/youtube'
import {
  CaptionsError,
  classifyYtDlpError,
  hasWordTimings,
  parseJson3,
  parsePrintedFields,
  pickAutoCaptionLang,
  PRINT_TEMPLATES,
} from './captions'
import { assertNetworkAllowed } from './no-network'
import { createYtDlpProvisioner, type YtDlpProvisioner } from './ytdlp-provision'

const execFileAsync = promisify(execFile)

/** 两步共用：字幕存成 <id>.<语言>.json3，视频信息存成 <id>.info.json */
const OUTPUT_TEMPLATE = '%(id)s.%(ext)s'

/** 临时目录里第一个以 `suffix` 结尾的文件名（目录是每次抓取新建的，里面只有这次的东西） */
async function findFile(dir: string, suffix: string): Promise<string | undefined> {
  return (await readdir(dir)).find((f) => f.endsWith(suffix))
}

export interface CaptionsSource {
  fetch(url: string): Promise<CaptionsResult>
}

/**
 * 真实实现：调 yt-dlp 只抓字幕、不下载视频（TDD §7.1）。
 */
export class YtDlpCaptionsSource implements CaptionsSource {
  /**
   * **一构造就查网络闸**（v2 §2.1）。不等到 `fetch()` 才拦，是因为那时
   * 请求已经在路上了；而且"构造得出来"本身就意味着这条路是通的。
   *
   * ⚠️ `createCaptionsSource()` 是在**IPC 注册时**调用的，所以闸开着又忘了设
   * `SHADOW_FIXTURE_CAPTIONS` 时，应用会在启动阶段就崩、窗口都出不来。
   * 那是闸该有的响亮失败，但表象离原因很远——错误信息里写清楚了怎么办。
   */
  constructor(
    env: Record<string, string | undefined> = process.env,
    /**
     * yt-dlp 的首次下载（v2.1-M1 §4.3）。
     *
     * ⚠️ **触发点放在这里，不能放 IPC 层。** `fetchCaptionsCached` 的顺序是
     * 先查缓存、缓存不中才 `source.fetch()`（captions-service.ts:80-86）。
     * 放 IPC 层会让**已缓存视频也要求 yt-dlp**，那恰好破掉 §4.6 成立的唯一前提。
     *
     * 放在真实 source 内部还有个好处：`FixtureCaptionsSource` 天然不碰它，
     * 三层测试里现有的用例一条都不用改。
     *
     * 默认值里的 `binDir` 是**空的**，也就是"只认已经在位的那份
     * （`YTDLP_PATH` 或开发期的 `resources/bin`），下载不了"——
     * `npm run smoke` 和 `seg:report` 走的就是这条，它们本来就不该下载。
     * 真要能下载时由 `index.ts` 传一个带 userData 的实例进来；
     * 空 `binDir` 真走到下载会**响亮失败**，不会悄悄下到奇怪的地方。
     */
    private readonly provisioner: YtDlpProvisioner = createYtDlpProvisioner('', env),
  ) {
    assertNetworkAllowed('抓字幕（yt-dlp 会真的请求 YouTube）', env)
  }

  async fetch(url: string): Promise<CaptionsResult> {
    const videoId = parseVideoId(url)
    if (!videoId) {
      throw new CaptionsError('BAD_URL', '这不像一个 YouTube 视频链接')
    }

    // 先确保有 yt-dlp 可用。已经在位时它一个请求都不发（§4.3）
    const bin = await this.provisioner.ensure()

    /*
      抓字幕分两步（BACKLOG #94，2026-12-15）。

      以前是一次 `--write-subs --write-auto-subs --sub-langs en`，没有人工字幕时
      交给 yt-dlp 去挑自动字幕的 "en"。带多语言配音的视频，
      每种配音各有一条自动字幕，yt-dlp 把它们**各自翻译成英文**的版本
      和真正的英文原版**混在同一个 "en" 名下**，挑中哪条全看排列顺序。
      2026-12-15 实测挑中的是「乌克兰语配音的字幕 → 机器翻译成英文」，
      YouTube 对翻译字幕的请求回 429，于是应用说「YouTube 限制了你的网络」——
      换网络、隔天都没用。yt-dlp 没有"只要原版"的开关
      （`youtube:skip=translated_subs` 看源码只管人工字幕的翻译，对自动字幕不起作用）。

      所以自动字幕改由我们自己挑，而且**只挑原版**（见 `pickAutoCaptionLang`）：
        第一步：打开一次视频页，只要人工英文字幕；同时把视频信息存成文件。
        第二步：只在没有人工字幕时才走。读第一步存的视频信息（不再打开视频页），
               只下载我们挑中的那一条原版英文自动字幕。
      每个视频仍然只打开一次视频页、只下载一份字幕。
    */
    const dir = await mkdtemp(join(tmpdir(), 'shadow-caps-'))
    try {
      const { stdout } = await this.run(bin, dir, [
        // ⚠️ --print 会隐含 --simulate，不加这个就只打印不写文件，
        // 而且退出码仍是 0 —— 排查起来非常费时间。
        '--no-simulate',
        '--skip-download',
        // 从播放列表里复制出来的链接常带 &list=，不加这个可能连着抓一整个列表
        '--no-playlist',
        // 第一步**只要人工字幕**。不能再带 --write-auto-subs：没有人工字幕时
        // yt-dlp 会自己去拿自动字幕的 "en"，那正是可能挑中翻译版的地方。
        '--write-subs',
        // ⚠️ 必须写 "en"。写 "en.*" 时 yt-dlp 会静默不产出文件。
        '--sub-langs', 'en',
        '--sub-format', 'json3', // 只有 json3 可能带词级时间
        // 视频信息存成 <id>.info.json，第二步要从里面挑自动字幕、并直接拿它去下载
        '--write-info-json',
        ...PRINT_TEMPLATES.flatMap((t) => ['--print', t]),
        '-o', OUTPUT_TEMPLATE,
        url,
      ])
      const fields = parsePrintedFields(stdout)

      let file = await findFile(dir, '.json3')
      // 第一步只要了人工字幕，所以第一步就有文件 = 人工字幕
      const source = file ? 'manual' : 'auto'

      if (!file) {
        const picked = await this.pickAutoLang(dir)
        if (!picked) {
          // 没有人工英文字幕，也没有原版英文自动字幕（比如视频说的不是英语）。
          // 翻译成英文的那些**不要**：和视频里说的话对不上，本来也没法跟读。
          throw new CaptionsError('NO_CAPTIONS', '该视频无可用字幕')
        }
        await this.run(bin, dir, [
          // 用第一步存下的视频信息，不再打开视频页。
          // ⚠️ 这一步下载失败时，yt-dlp 自己会回头用视频链接重新抓一遍再试（它的
          // `download_with_info_file` 就是这么写的），所以失败时请求会比成功时多。
          '--load-info-json', picked.infoFile,
          '--skip-download',
          '--write-auto-subs',
          // 挑中的是确切的名字（如 "en-orig"），不是 "en.*" 那种匹配
          '--sub-langs', picked.lang,
          '--sub-format', 'json3',
          '-o', OUTPUT_TEMPLATE,
        ])
        file = await findFile(dir, '.json3')
        if (!file) throw new CaptionsError('NO_CAPTIONS', '该视频无可用字幕')
      }

      const cues = parseJson3(await readFile(join(dir, file), 'utf8'))
      if (cues.length === 0) {
        throw new CaptionsError('NO_CAPTIONS', '该视频无可用字幕')
      }

      const duration = Number(fields.duration)

      return {
        video: {
          // ⚠️ 用 URL 解析出来的 id，不用 yt-dlp 打印的。
          // 缓存查找用的就是 parseVideoId(url)，存和查必须同源，
          // 否则缓存永远命中不了，而且表面上一切正常（数据都对、就是每次都重抓）。
          videoId,
          url,
          title: fields.title ?? videoId,
          durationMs: Number.isFinite(duration) ? duration * 1000 : 0,
        },
        cues,
        source,
        hasWordTimings: hasWordTimings(cues),
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }

  /**
   * 第一步存下的视频信息里，挑一条能用的自动字幕。没有就是 null。
   *
   * 视频信息文件可能很大：带多语言配音的视频，每条自动字幕 × 一百多种翻译语言
   * × 7 种格式，每条一个长链接。只读一次、只取 `automatic_captions`。
   */
  private async pickAutoLang(dir: string): Promise<{ infoFile: string; lang: string } | null> {
    const infoFile = await findFile(dir, '.info.json')
    // 第一步成功退出却没写视频信息，不像是会发生的事；真发生了也没法挑，当没有字幕
    if (!infoFile) return null
    let info: unknown
    try {
      info = JSON.parse(await readFile(join(dir, infoFile), 'utf8'))
    } catch {
      throw new CaptionsError('UNKNOWN', '抓取字幕失败：读不懂 yt-dlp 存下的视频信息')
    }
    const lang = pickAutoCaptionLang(
      (info as { automatic_captions?: unknown } | null)?.automatic_captions,
    )
    return lang ? { infoFile, lang } : null
  }

  private async run(bin: string, dir: string, args: string[]): Promise<{ stdout: string }> {
    try {
      const { stdout } = await execFileAsync(
        bin,
        ['--socket-timeout', '30', ...args],
        { cwd: dir, timeout: 120_000, maxBuffer: 8 * 1024 * 1024 },
      )
      return { stdout: stdout.trim() }
    } catch (e: unknown) {
      const err = e as { stderr?: string; killed?: boolean; message?: string }
      if (err.killed) {
        throw new CaptionsError('NETWORK', '抓取字幕超时，检查网络后重试')
      }
      throw classifyYtDlpError(err.stderr ?? err.message ?? '')
    }
  }
}

/**
 * 替身字幕是人工的还是自动的，按**内容**判断而不是写死。
 *
 * 判据就是 v0 时真实世界里那个区别：人工字幕自带标点，自动字幕(ASR)通篇一个都没有。
 * 写死成 'auto' 会让"带标点的那份替身"也被送去补标点——它明明是拿来
 * 冒充人工字幕的，走错路径等于验了个假的。
 *
 * ⚠️ v2-M0 起这条判据和"要不要补标点"是**同一个函数**（`hasOwnPunctuation`）。
 * 于是对替身而言，「判成 auto」和「自带标点」在构造上互斥——
 * 想复现真实世界里那个组合（yt-dlp 按 manualExt 判 auto、内容却自带标点，
 * 正是 2026-10-02 那个 bug），得用下面的 SHADOW_FIXTURE_SOURCE 显式指定。
 */
function inferSource(cues: Cue[]): 'manual' | 'auto' {
  return hasOwnPunctuation(cues) ? 'manual' : 'auto'
}

/**
 * 测试替身：直接读一个本地 json3 文件，不碰网络。
 * 只在 SHADOW_FIXTURE_CAPTIONS 设置时启用，供 E2E 确定性地验证
 * "抓到字幕 → 存库 → 显示"这条链路。值为 'none' 时模拟无字幕。
 */
export class FixtureCaptionsSource implements CaptionsSource {
  /**
   * @param forcedSource 显式指定来源，覆盖按内容的推断。
   *   **只为复现一种现实组合**：YouTube 新版 ASR 判出来是 `auto`，内容却自带标点
   *   （2026-10-02 真机那次白花钱的补标点就是它）。按内容推断永远凑不出这个组合——
   *   推断和"自带标点"用的是同一个函数，判成 auto 就意味着标点不够。
   */
  constructor(
    private readonly fixturePath: string,
    private readonly forcedSource?: 'manual' | 'auto',
    /**
     * 指定标题，覆盖默认的 `FIXTURE <videoId>`（v2-M2）。
     *
     * **只为一件事**：验视频库侧栏的"标题过长省略显示"。
     * `text-overflow: ellipsis` 在一个根本没溢出的元素上什么都不做，
     * 而默认标题只有十几个字符、在 220px 的侧栏里永远不溢出——
     * 照默认标题写断言会绿，但"长标题到底被截断没有"一个字都没验到。
     */
    private readonly forcedTitle?: string,
    /**
     * 两个只给 e2e 用的旋钮（v2.1-M7-5b，BACKLOG #77）：
     *   · `delays`：指定视频**晚回来**多少毫秒。替身默认瞬间返回，
     *     「A 还在路上就打开了 B」这个赛跑根本造不出来——不加延迟，串台用例怎么写都是空验。
     *   · `fetchLog`：每次 `fetch()` **一进来**就往这个文件追加一行 videoId。
     *     「连点两次只抓一次」只有数调用次数才证得出来；进来就记，
     *     第二个请求只要发出去了，第一个返回之前一定已经记上，不会因为没等够而假绿。
     */
    private readonly knobs: { delays?: ReadonlyMap<string, number>; fetchLog?: string } = {},
  ) {}

  async fetch(url: string): Promise<CaptionsResult> {
    const videoId = parseVideoId(url)
    if (!videoId) throw new CaptionsError('BAD_URL', '这不像一个 YouTube 视频链接')
    if (this.knobs.fetchLog) appendFileSync(this.knobs.fetchLog, `${videoId}\n`)
    const delay = this.knobs.delays?.get(videoId) ?? 0
    if (delay > 0) await new Promise((r) => setTimeout(r, delay))
    if (this.fixturePath === 'none') {
      throw new CaptionsError('NO_CAPTIONS', '该视频无可用字幕')
    }
    /*
      `fail:<错误码>`：每次都以这个码失败。断网、要登录、限流这些分支真实触发不起也不稳定，
      而界面对每个码说的话不一样（shared/captions-failure.ts），得有办法逐个摆出来看。
    */
    const fail = /^fail:([A-Z_]+)$/.exec(this.fixturePath)
    if (fail) throw new CaptionsError(fail[1] as AppErrorCode, `替身按要求失败：${fail[1]}`)

    const cues = parseJson3(await readFile(this.fixturePath, 'utf8'))
    return {
      video: {
        videoId,
        url,
        title: this.forcedTitle ?? `FIXTURE ${videoId}`,
        durationMs: cues.length > 0 ? cues[cues.length - 1].endMs : 0,
      },
      cues,
      source: this.forcedSource ?? inferSource(cues),
      hasWordTimings: hasWordTimings(cues),
    }
  }
}

/**
 * @param provisioner yt-dlp 的首次下载器（v2.1-M1 §4.3）。
 *   **要和 IPC 层用同一个实例**，否则单飞跨不过两个入口，连点就会下两份 37MB。
 *   只有真身用得到；替身那条路一行都不碰它。
 */
export function createCaptionsSource(
  env: Record<string, string | undefined> = process.env,
  provisioner: YtDlpProvisioner = createYtDlpProvisioner('', env),
): CaptionsSource {
  const fixture = env.SHADOW_FIXTURE_CAPTIONS
  // ⚠️ 真身这条路**在这一行就返回了**，所以下面那几个 SHADOW_FIXTURE_* 一个都读不到。
  // 这不是风格问题：替身专用的旋钮一旦被真实抓取路径读到，
  // 就等于给生产代码留了一个能从环境变量改标题的后门。
  if (!fixture) return new YtDlpCaptionsSource(env, provisioner)

  const forced = env.SHADOW_FIXTURE_SOURCE
  return new FixtureCaptionsSource(
    fixture,
    forced === 'auto' || forced === 'manual' ? forced : undefined,
    // 空字符串当没设：E2E 里"不设这个变量"和"设成空"应该是同一件事
    env.SHADOW_FIXTURE_TITLE || undefined,
    {
      delays: parseFixtureDelays(env.SHADOW_FIXTURE_DELAY_MS),
      fetchLog: env.SHADOW_FIXTURE_FETCH_LOG || undefined,
    },
  )
}

/**
 * `SHADOW_FIXTURE_DELAY_MS="视频id=毫秒,视频id=毫秒"` → 每个视频晚回来多少毫秒（v2.1-M7-5b）。
 *
 * 写错就**当场抛**，不悄悄当成 0：延迟没生效时串台用例会空验着绿
 * （A 在 B 之前就回来了，根本没有赛跑）。用例里另有哨兵断言兜着，这里先挡一道。
 */
export function parseFixtureDelays(raw: string | undefined): ReadonlyMap<string, number> {
  const out = new Map<string, number>()
  if (!raw) return out
  for (const part of raw.split(',')) {
    const [id, ms] = part.split('=').map((s) => s.trim())
    const n = Number(ms)
    if (!id || !Number.isFinite(n) || n < 0) {
      throw new Error(`SHADOW_FIXTURE_DELAY_MS 写错了：「${part}」，应为「视频id=毫秒」`)
    }
    out.set(id, n)
  }
  return out
}
