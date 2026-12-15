import type { AppError, AppErrorCode, Cue, WordTiming } from '@shared/types'

/**
 * YouTube json3 字幕格式的解析（纯函数，可离线测试）。
 *
 * json3 结构：
 *   { events: [ { tStartMs, dDurationMs, segs: [ { utf8, tOffsetMs } ] } ] }
 * 其中部分 event 没有 segs（仅定义窗口），需跳过；segs 里可能有纯换行片段。
 */

interface Json3Seg {
  utf8?: string
  tOffsetMs?: number
}

interface Json3Event {
  tStartMs?: number
  dDurationMs?: number
  segs?: Json3Seg[]
  /** 滚动字幕的追加事件，内容与上一条重复，跳过 */
  aAppend?: number
}

export function parseJson3(raw: string): Cue[] {
  let doc: { events?: Json3Event[] }
  try {
    doc = JSON.parse(raw)
  } catch {
    throw new Error('json3 字幕解析失败：不是合法 JSON')
  }

  const cues: Cue[] = []
  for (const ev of doc.events ?? []) {
    if (ev.aAppend === 1) continue
    if (!ev.segs || ev.segs.length === 0) continue
    if (typeof ev.tStartMs !== 'number') continue

    const words: WordTiming[] = []
    for (const seg of ev.segs) {
      const text = seg.utf8 ?? ''
      if (text.trim() === '') continue
      words.push({ text, startMs: ev.tStartMs + (seg.tOffsetMs ?? 0) })
    }
    if (words.length === 0) continue

    const text = words
      .map((w) => w.text)
      .join('')
      .replace(/\s+/g, ' ')
      .trim()
    if (text === '') continue

    cues.push({
      text,
      startMs: ev.tStartMs,
      endMs: ev.tStartMs + (ev.dDurationMs ?? 0),
      words: words.map((w) => ({ text: w.text.trim(), startMs: w.startMs })),
    })
  }

  return cues
}

/**
 * 解析 yt-dlp `--print` 的输出。
 *
 * 不按行号取值：stdout 上多出任何一行（yt-dlp 版本变化、某个通知改走 stdout、
 * 链接展开成多个条目……）都会让按位置取的字段整体错位，而且**不会报错**，
 * 只会把错的值一路带下去。所以每个字段都带唯一前缀，按前缀找。
 */
export const PRINT_TEMPLATES = [
  'shadow.id=%(id)s',
  'shadow.title=%(title)s',
  'shadow.duration=%(duration)s',
  'shadow.manualExt=%(subtitles.en.0.ext)s',
]

export interface PrintedFields {
  id?: string
  title?: string
  duration?: string
  manualExt?: string
}

export function parsePrintedFields(stdout: string): PrintedFields {
  const out: PrintedFields = {}
  for (const line of stdout.split('\n')) {
    const m = /^shadow\.(id|title|duration|manualExt)=(.*)$/.exec(line.trim())
    if (!m) continue
    const value = m[2]
    // yt-dlp 取不到的字段会打印 "NA"，当作缺失处理
    if (value === 'NA' || value === '') continue
    out[m[1] as keyof PrintedFields] = value
  }
  return out
}

/**
 * 没有人工英文字幕时，从 yt-dlp 视频信息的 `automatic_captions` 里挑**原版**英文自动字幕。
 * 返回给 `--sub-langs` 用的名字；没有能用的就是 null（BACKLOG #94，2026-12-15）。
 *
 * yt-dlp 给自动字幕起名的规矩（读的是它 `youtube/_video.py` 的源码）：
 *   · 每条自动识别出来的字幕（视频原声一条，**每种配音再各一条**）都会额外起一个
 *     `<语言>-orig` 的名字，指的就是它自己、不经翻译。
 *   · 同时每条都会被「翻译成」一百多种语言，翻译版用不带 -orig 的名字。
 *     于是 `en` 底下混着：英文原版 + 「乌克兰语配音字幕 → 英文」+「日语 → 英文」……
 *     yt-dlp 挑哪条全看顺序。翻译版的链接带 `tlang=`，2026-12-15 实测 YouTube 对它回 429。
 *
 * 挑法，按顺序：
 *   1. `en-orig`：英文原版，最常见。
 *   2. `en-XX-orig`（如 `en-GB-orig`）：原声被识别成某个地区的英语时的名字。
 *   3. `en`，但**只在里面一条翻译版都没有时**：原版字幕不可翻译时
 *      yt-dlp 不起 -orig 名，只有 `en`，那时 `en` 就是原版。
 * 其余一律不要：翻译出来的字幕和视频里说的话对不上，本来也没法跟读。
 */
export function pickAutoCaptionLang(automaticCaptions: unknown): string | null {
  if (!automaticCaptions || typeof automaticCaptions !== 'object') return null
  const caps = automaticCaptions as Record<string, unknown>
  const nonEmpty = (k: string): boolean => Array.isArray(caps[k]) && (caps[k] as unknown[]).length > 0

  if (nonEmpty('en-orig')) return 'en-orig'
  const regional = Object.keys(caps).find((k) => /^en-[A-Za-z]+-orig$/.test(k) && nonEmpty(k))
  if (regional) return regional
  if (
    nonEmpty('en') &&
    (caps.en as unknown[]).every((f) => {
      const url = (f as { url?: unknown } | null)?.url
      return typeof url === 'string' && !/[?&]tlang=/.test(url)
    })
  ) {
    return 'en'
  }
  return null
}

/** 至少有一条 cue 带了多个词的时间点，才算真有词级时间 */
export function hasWordTimings(cues: Cue[]): boolean {
  return cues.some((c) => (c.words?.length ?? 0) > 1)
}

/** 带错误码的异常，供 IPC 层转成结构化错误返回给 UI */
export class CaptionsError extends Error {
  constructor(
    readonly code: AppErrorCode,
    message: string,
  ) {
    super(message)
    this.name = 'CaptionsError'
  }

  toAppError(): AppError {
    return { code: this.code, message: this.message }
  }
}

/**
 * 把 yt-dlp 的 stderr 归类成产品能给出准确提示的错误（TDD §7.1 第 5 条）。
 * 纯函数，离线可测——真实触发这些分支需要各种受限视频，测不起。
 */
/**
 * IP 被 YouTube 限流时给用户的话（BACKLOG #11 定稿）。
 *
 * 三件事必须说到，否则用户只会以为是应用坏了：
 *   · 这不是应用的问题（最重要的一句，2026-09-30 真遇到时就是在这儿卡住的）
 *   · 具体能做什么（换网络 / 等）
 *   · 已经抓过的视频不受影响（不至于以为整个应用废了）
 */
const RATE_LIMITED_MESSAGE =
  'YouTube 临时限流了你的网络 IP（不是应用问题）。换个网络（如手机热点）或过一会儿再试；已缓存的视频不受影响。'

export function classifyYtDlpError(stderr: string): CaptionsError {
  const s = stderr.toLowerCase()

  /**
   * **限流必须排在所有分支最前面**（v2-M0 §2.3，BACKLOG #11）。
   *
   * 两种形态，都是"YouTube 在限你这个 IP"，给用户的下一步完全一样：
   *
   * 1. `HTTP Error 429: Too Many Requests`
   *    真实格式已从打包进应用的那个 yt-dlp 二进制里核实过（PyInstaller 包，
   *    源码是 zlib 压缩的，解出来才搜得到）：模板 `Unable to download video
   *    subtitles for %r` + urllib 的 `HTTP Error {code}: {reason}`，
   *    而 429 的 reason 在它自带的 HTTPStatus 表里就是 `Too Many Requests`。
   *    完整一句长这样：
   *      ERROR: Unable to download video subtitles for 'en': HTTP Error 429: Too Many Requests
   *
   * 2. `Sign in to confirm you're not a bot.`
   *    ⚠️ 这句**来自 YouTube 服务器返回的文本，不在 yt-dlp 源码里**，
   *    所以无法像上面那条一样从二进制离线核实——它是 2026-09-30 真机遇到的形态。
   *    只匹配 `not a bot`，**不碰撇号**：YouTube 时而用 `'` 时而用 `’`。
   *
   * 为什么非得排在最前面，两条理由：
   *   · 第 2 种会被下面的 `sign in to confirm`（那是给"确认年龄"写的）吞掉，
   *     变成"该视频需要登录或有观看限制"——方向完全错了，用户会去折腾登录，
   *     而真正该做的是换个网络。
   *   · 第 1 种常和别的行同时出现：429 打到 player API 时，stderr 里会一起
   *     冒出 `Unable to extract player response` / `please report this issue`，
   *     那就会被 YTDLP_OUTDATED 截走，提示变成"去更新 yt-dlp"。
   *
   * **绝不对它自动重试**——重试只会让限流续命。现在这条路径本来就没有重试
   * （`YtDlpCaptionsSource.run` 一次 execFile，失败即抛），保持。
   */
  /*
   * 2026-12-10 又见到第三种说法（yt-dlp 2026.12.06，真机）：
   *   ERROR: [youtube] xx: Sign in to confirm you're human. This helps protect our community from bots.
   * 它同样以 "Sign in to confirm" 开头，不认的话会掉进下面的 VIDEO_RESTRICTED，
   * 告诉用户"这个视频要登录后才能看"——又是方向全错。按 "you're human" 和 "from bots" 两处认。
   */
  if (/http error 429|too many requests|not a bot|confirm you\S{0,2}re human|confirm you are human|from bots/.test(s)) {
    return new CaptionsError('YT_RATE_LIMITED', RATE_LIMITED_MESSAGE)
  }

  if (/private video|sign in to confirm|members-only|age-restricted|login required/.test(s)) {
    return new CaptionsError('VIDEO_RESTRICTED', '该视频需要登录或有观看限制，无法获取字幕')
  }
  if (/video unavailable|this video is unavailable|removed by the uploader|does not exist/.test(s)) {
    return new CaptionsError('VIDEO_UNAVAILABLE', '该视频不存在或已被删除')
  }
  if (/urlopen error|timed out|getaddrinfo|network is unreachable|connection (reset|refused)|temporary failure in name resolution/.test(s)) {
    return new CaptionsError('NETWORK', '网络连接失败，检查网络后重试')
  }
  // YouTube 改动导致的提取失败——十有八九是 yt-dlp 该更新了
  if (/unable to extract|signature extraction|nsig|player response|update yt-dlp|please report this issue/.test(s)) {
    return new CaptionsError(
      'YTDLP_OUTDATED',
      'yt-dlp 无法解析该页面，可能需要更新：npm run fetch:ytdlp',
    )
  }
  return new CaptionsError('UNKNOWN', `抓取字幕失败：${firstErrorLine(stderr)}`)
}

function firstErrorLine(stderr: string): string {
  const line = stderr
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l.startsWith('ERROR:'))
  return (line ?? stderr.trim().split('\n').pop() ?? '未知错误').slice(0, 200)
}
