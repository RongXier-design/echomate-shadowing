import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  classifyYtDlpError,
  hasWordTimings,
  parseJson3,
  parsePrintedFields,
  pickAutoCaptionLang,
} from '../../electron/main/services/captions'

/**
 * fixture 是从真实 YouTube 视频（Steve Jobs 2005 Stanford）用 yt-dlp 抓下来的
 * 前 80 个 json3 event，保留了所有真实世界的怪癖：
 * 窗口定义 event（无 segs）、aAppend 滚动重复、纯换行 seg、缺 tOffsetMs 的 seg。
 */
const raw = readFileSync(join(import.meta.dirname, '../fixtures/stanford-en.json3'), 'utf8')
const cues = parseJson3(raw)

describe('parseJson3', () => {
  it('能从真实字幕解析出 cue', () => {
    expect(cues.length).toBeGreaterThan(10)
  })

  it('跳过无 segs 的窗口定义 event', () => {
    // fixture 第一个 event 是 tStartMs=0 的窗口定义，不该变成 cue
    expect(cues.every((c) => c.text.length > 0)).toBe(true)
    expect(cues[0].startMs).toBeGreaterThan(0)
  })

  it('跳过 aAppend 滚动重复事件，正文不含裸换行', () => {
    expect(cues.some((c) => c.text.includes('\n'))).toBe(false)
    expect(cues.some((c) => c.text.trim() === '')).toBe(false)
  })

  it('时间轴单调递增且时长非负', () => {
    for (const c of cues) {
      expect(c.endMs).toBeGreaterThanOrEqual(c.startMs)
    }
    for (let i = 1; i < cues.length; i++) {
      expect(cues[i].startMs).toBeGreaterThanOrEqual(cues[i - 1].startMs)
    }
  })

  it('词级时间是绝对时间，且落在所属 cue 区间内', () => {
    const withWords = cues.filter((c) => c.words && c.words.length > 1)
    expect(withWords.length).toBeGreaterThan(0)
    for (const c of withWords) {
      for (const w of c.words!) {
        expect(w.startMs).toBeGreaterThanOrEqual(c.startMs)
        expect(w.startMs).toBeLessThanOrEqual(c.endMs)
      }
    }
  })

  it('非法 JSON 抛出可识别的错误', () => {
    expect(() => parseJson3('not json')).toThrow(/json3/)
  })

  it('空字幕返回空数组而不是崩溃', () => {
    expect(parseJson3('{"events":[]}')).toEqual([])
    expect(parseJson3('{}')).toEqual([])
  })
})

/**
 * 之前这些字段是按 stdout 行号取的。stdout 上多出任何一行就整体错位，
 * 而且不报错——错的 videoId 会被当成缓存 key 存进去，导致缓存永远不命中。
 */
describe('parsePrintedFields', () => {
  const clean = [
    'shadow.id=UF8uR6Z6KLc',
    'shadow.title=Steve Jobs 2005 Stanford Commencement Address',
    'shadow.duration=904',
    'shadow.manualExt=NA',
  ].join('\n')

  it('解析正常输出', () => {
    expect(parsePrintedFields(clean)).toEqual({
      id: 'UF8uR6Z6KLc',
      title: 'Steve Jobs 2005 Stanford Commencement Address',
      duration: '904',
    })
  })

  it('stdout 前后混进别的行也不会错位', () => {
    const noisy = [
      '[youtube] Extracting URL: https://www.youtube.com/watch?v=UF8uR6Z6KLc',
      '[youtube] UF8uR6Z6KLc: Downloading webpage',
      clean,
      '[info] Writing video subtitles to: UF8uR6Z6KLc.en.json3',
      '[download] 100% of 241.04KiB',
    ].join('\n')

    expect(parsePrintedFields(noisy).id).toBe('UF8uR6Z6KLc')
    expect(parsePrintedFields(noisy).duration).toBe('904')
  })

  it('字段顺序变了也照样认', () => {
    const shuffled = ['shadow.duration=904', 'shadow.id=abc12345678'].join('\n')
    expect(parsePrintedFields(shuffled)).toEqual({ id: 'abc12345678', duration: '904' })
  })

  it('NA 和空值当作缺失，不会变成字面量 "NA"', () => {
    const r = parsePrintedFields('shadow.id=abc12345678\nshadow.title=NA\nshadow.manualExt=')
    expect(r.title).toBeUndefined()
    expect(r.manualExt).toBeUndefined()
  })

  it('有人工字幕时 manualExt 有值', () => {
    expect(parsePrintedFields('shadow.manualExt=json3').manualExt).toBe('json3')
  })

  it('标题里带等号不会被截断', () => {
    expect(parsePrintedFields('shadow.title=a=b=c').title).toBe('a=b=c')
  })

  it('完全没有可识别字段时返回空对象而不是崩溃', () => {
    expect(parsePrintedFields('')).toEqual({})
    expect(parsePrintedFields('[youtube] nothing useful')).toEqual({})
  })
})

/**
 * 没有人工字幕时挑哪条自动字幕（BACKLOG #94）。
 * 链接的样子照 2026-12-15 真实那次（t_uItN2QMq8，带多语言配音）缩写：
 * 原版不带 tlang，翻译版带 `tlang=en`，`en` 底下两种混在一起。
 */
describe('pickAutoCaptionLang', () => {
  const orig = (lang: string) => ({ ext: 'json3', url: `https://www.youtube.com/api/timedtext?v=x&lang=${lang}&fmt=json3` })
  const translated = (from: string) => ({
    ext: 'json3',
    url: `https://www.youtube.com/api/timedtext?v=x&lang=${from}&tlang=en&fmt=json3`,
  })

  it('带多语言配音：en 底下混着翻译版时，挑 en-orig', () => {
    expect(
      pickAutoCaptionLang({
        en: [translated('uk'), orig('en'), translated('ja')],
        'en-orig': [orig('en')],
        'uk-orig': [orig('uk')],
        uk: [orig('uk')],
      }),
    ).toBe('en-orig')
  })

  it('原声被识别成地区英语时，挑 en-XX-orig', () => {
    expect(pickAutoCaptionLang({ en: [translated('en-GB')], 'en-GB-orig': [orig('en-GB')] })).toBe(
      'en-GB-orig',
    )
  })

  it('没有 -orig 名、但 en 里一条翻译版都没有时，en 就是原版', () => {
    expect(pickAutoCaptionLang({ en: [orig('en'), orig('en')] })).toBe('en')
  })

  it('英文只有翻译版（视频说的不是英语）：一条都不挑', () => {
    expect(pickAutoCaptionLang({ en: [translated('uk')], 'uk-orig': [orig('uk')] })).toBeNull()
  })

  it('en 里只要混着一条翻译版就不挑 en —— yt-dlp 挑中哪条全看顺序', () => {
    expect(pickAutoCaptionLang({ en: [orig('en'), translated('uk')] })).toBeNull()
  })

  it('空的、坏的输入不崩，当没有', () => {
    expect(pickAutoCaptionLang(undefined)).toBeNull()
    expect(pickAutoCaptionLang(null)).toBeNull()
    expect(pickAutoCaptionLang('x')).toBeNull()
    expect(pickAutoCaptionLang({})).toBeNull()
    expect(pickAutoCaptionLang({ 'en-orig': [] })).toBeNull()
    expect(pickAutoCaptionLang({ en: [{ ext: 'json3' }] })).toBeNull()
  })
})

describe('hasWordTimings', () => {
  it('这份自动字幕带词级时间', () => {
    expect(hasWordTimings(cues)).toBe(true)
  })

  it('只有整句时间时为 false（人工字幕通常是这样）', () => {
    expect(
      hasWordTimings([
        { text: "That's nothing.", startMs: 21_762, endMs: 24_027 },
        { text: 'Really.', startMs: 24_027, endMs: 25_000, words: [{ text: 'Really.', startMs: 24_027 }] },
      ]),
    ).toBe(false)
  })

  it('空输入为 false', () => {
    expect(hasWordTimings([])).toBe(false)
  })
})

/**
 * 真实触发这些分支需要各种受限/私有视频，测不起也不稳定，
 * 所以把归类逻辑做成纯函数，用真实 stderr 片段覆盖。
 */
describe('classifyYtDlpError', () => {
  it.each([
    ['ERROR: [youtube] xx: Private video. Sign in if you\'ve been granted access', 'VIDEO_RESTRICTED'],
    ['ERROR: [youtube] xx: Sign in to confirm your age', 'VIDEO_RESTRICTED'],
    ['ERROR: [youtube] xx: Join this channel to get access to members-only content', 'VIDEO_RESTRICTED'],
    ['ERROR: [youtube] aaaaaaaaaaa: This video is unavailable', 'VIDEO_UNAVAILABLE'],
    ['ERROR: unable to download video data: <urlopen error timed out>', 'NETWORK'],
    ['ERROR: [youtube] xx: Unable to extract player response; please report this issue', 'YTDLP_OUTDATED'],
    ['ERROR: [youtube] xx: Some brand new failure nobody has seen', 'UNKNOWN'],
  ])('%s → %s', (stderr, code) => {
    expect(classifyYtDlpError(stderr).code).toBe(code)
  })

  it('每种错误都给出中文提示，不把 stderr 原样丢给用户', () => {
    const e = classifyYtDlpError('ERROR: [youtube] xx: Private video')
    expect(e.message).toContain('登录')
    expect(e.message).not.toContain('ERROR:')
  })

  it('未知错误保留首条 ERROR 行，便于排查', () => {
    const e = classifyYtDlpError('[youtube] warming up\nERROR: something odd happened\nmore noise')
    expect(e.code).toBe('UNKNOWN')
    expect(e.message).toContain('something odd happened')
  })

  it('yt-dlp 需要更新时提示可执行的动作', () => {
    const e = classifyYtDlpError('ERROR: Unable to extract nsig function')
    expect(e.code).toBe('YTDLP_OUTDATED')
    expect(e.message).toContain('fetch:ytdlp')
  })

  /**
   * YouTube 按**网络 IP** 限流（v2-M0 §2.3，BACKLOG #11）。
   *
   * 2026-09-30 真遇到过：家里的公网 IP 被限，新视频一个都抓不到，
   * 换手机热点立刻恢复。在这之前它掉进 `UNKNOWN`，界面上只有一行原始报错，
   * 完全看不出"这不是应用的问题、换个网络就好"。
   */
  describe('IP 被限流', () => {
    const RATE_LIMITED_TEXT =
      'YouTube 临时限流了你的网络 IP（不是应用问题）。换个网络（如手机热点）或过一会儿再试；已缓存的视频不受影响。'

    /**
     * 第一种形态。这句的格式是从**打包进应用的那个 yt-dlp 二进制**里核实的，
     * 不是编的：模板 `Unable to download video subtitles for %r` +
     * urllib 的 `HTTP Error {code}: {reason}`，429 的 reason 是 `Too Many Requests`。
     */
    it('真实的 429 stderr → YT_RATE_LIMITED', () => {
      const stderr =
        "ERROR: Unable to download video subtitles for 'en': HTTP Error 429: Too Many Requests"
      expect(classifyYtDlpError(stderr).code).toBe('YT_RATE_LIMITED')
    })

    /** 判据认两个关键词，对措辞变体天然容忍——各缺一个也要认得出来 */
    it.each([
      ['只有 429、没有 Too Many Requests', 'ERROR: [download] Got error: HTTP Error 429'],
      ['只有 Too Many Requests、没有 429', 'ERROR: [youtube] xx: Too Many Requests'],
    ])('%s → 仍判为限流', (_label, stderr) => {
      expect(classifyYtDlpError(stderr).code).toBe('YT_RATE_LIMITED')
    })

    /**
     * 第二种形态。⚠️ 这句来自 **YouTube 服务器返回的文本**，不在 yt-dlp 源码里，
     * 所以无法像 429 那条一样从二进制离线核实——它是 2026-09-30 真机遇到的形态。
     *
     * 撇号不参与匹配：YouTube 时而用 `'` 时而用 `’`。
     */
    it.each([
      [
        '直撇号',
        "ERROR: [youtube] abc123: Sign in to confirm you're not a bot. This helps protect our community.",
      ],
      [
        '弯撇号',
        'ERROR: [youtube] abc123: Sign in to confirm you’re not a bot. This helps protect our community.',
      ],
      [
        '2026-12 的新说法 you’re human',
        "ERROR: [youtube] RcGyVTAoXEU: Sign in to confirm you're human. This helps protect our community from bots. Use --cookies-from-browser or --cookies for the authentication.",
      ],
      ['you are human', 'ERROR: [youtube] xx: Sign in to confirm you are human.'],
    ])('"not a bot" / "you’re human"（%s）→ YT_RATE_LIMITED，而不是 VIDEO_RESTRICTED', (_label, stderr) => {
      expect(classifyYtDlpError(stderr).code).toBe('YT_RATE_LIMITED')
    })

    /**
     * 回归：限流分支排在 VIDEO_RESTRICTED 之前，但不许把**真正的**"确认年龄"
     * 吞掉——那两句都以 "Sign in to confirm" 开头，差别只在后半截。
     */
    it('"Sign in to confirm your age" 仍是 VIDEO_RESTRICTED', () => {
      const e = classifyYtDlpError('ERROR: [youtube] xx: Sign in to confirm your age')
      expect(e.code).toBe('VIDEO_RESTRICTED')
      expect(e.message).toContain('登录')
    })

    /**
     * 排在最前面的另一个理由：429 打到 player API 时，stderr 里会同时冒出
     * `Unable to extract player response` / `please report this issue`。
     * 顺序错了就会被 YTDLP_OUTDATED 截走，提示变成"去更新 yt-dlp"，
     * 而真正该做的是换个网络——用户会朝完全错误的方向折腾。
     */
    it('429 和 "please report this issue" 同时出现时，限流优先', () => {
      const stderr = [
        'ERROR: [youtube] xx: Unable to extract player response; please report this issue',
        "ERROR: Unable to download video subtitles for 'en': HTTP Error 429: Too Many Requests",
      ].join('\n')
      expect(classifyYtDlpError(stderr).code).toBe('YT_RATE_LIMITED')
    })

    /** 文案逐字用 BACKLOG #11 定的那句，而且绝不把 stderr 原样丢给用户 */
    it.each([
      ["429", "ERROR: Unable to download video subtitles for 'en': HTTP Error 429: Too Many Requests"],
      ['not a bot', "ERROR: [youtube] xx: Sign in to confirm you're not a bot."],
    ])('%s 这一种也给的是人话，不是原始 stderr', (_label, stderr) => {
      const e = classifyYtDlpError(stderr)
      expect(e.message).toBe(RATE_LIMITED_TEXT)
      for (const leak of ['ERROR:', 'HTTP Error', 'yt-dlp', '429', 'bot']) {
        expect(e.message).not.toContain(leak)
      }
    })
  })
})
