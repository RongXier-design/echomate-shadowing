import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CaptionsResult, Cue } from '@shared/types'
import { CaptionsError } from '../../electron/main/services/captions'
import { SEG_RULE_VERSION } from '@shared/shadow-config'
import { fetchCaptionsCached } from '../../electron/main/services/captions-service'
import type { CaptionsSource } from '../../electron/main/services/captions-source'
import { openDb, type Db } from '../../electron/main/services/db'
import { LlmError, type LlmProvider } from '../../electron/main/services/llm/types'

const URL = 'https://www.youtube.com/watch?v=UF8uR6Z6KLc'
const NOW = 1_700_000_000_000

function result(over: Partial<CaptionsResult['video']> = {}): CaptionsResult {
  return {
    video: {
      videoId: 'UF8uR6Z6KLc',
      url: URL,
      title: 'Steve Jobs 2005',
      durationMs: 904_000,
      ...over,
    },
    cues: [
      { text: 'thank you', startMs: 1000, endMs: 2000, words: [{ text: 'thank', startMs: 1000 }] },
      { text: 'I am honored', startMs: 2000, endMs: 4000 },
    ],
    source: 'auto',
    hasWordTimings: false,
  }
}

/** 记录被调用次数的抓取替身 */
function stubSource(value: CaptionsResult | CaptionsError) {
  const fetch = vi.fn(async () => {
    if (value instanceof CaptionsError) throw value
    return value
  })
  return { source: { fetch } as unknown as CaptionsSource, fetch }
}

describe('fetchCaptionsCached', () => {
  let dir: string
  let db: Db

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shadow-svc-'))
    db = openDb(join(dir, 'test.db'))
  })

  afterEach(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('第一次去抓，第二次读本地库且不再碰网络', async () => {
    const { source, fetch } = stubSource(result())

    const first = await fetchCaptionsCached(db, source, URL, { now: NOW })
    expect(first).toMatchObject({ ok: true, cached: false })
    expect(fetch).toHaveBeenCalledTimes(1)

    const second = await fetchCaptionsCached(db, source, URL, { now: NOW })
    expect(second).toMatchObject({ ok: true, cached: true })
    // 关键：抓取实现没有被再次调用
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  /**
   * 回归测试。之前存库用的是抓取实现返回的 videoId（从 yt-dlp stdout 里
   * 按行号取的），查缓存用的是 parseVideoId(url)。两者一旦分叉，
   * 表现就是：数据全对、库里也有，但每次都重新联网抓，
   * cached 永远 false，界面上「读自本地库」永远不出现。
   */
  it('抓取实现返回的 videoId 与链接不一致时，缓存依然命中', async () => {
    const { source, fetch } = stubSource(result({ videoId: '[youtube] Extracting URL: ...' }))

    await fetchCaptionsCached(db, source, URL, { now: NOW })
    const second = await fetchCaptionsCached(db, source, URL, { now: NOW })

    expect(second.ok).toBe(true)
    expect(second).toMatchObject({ cached: true })
    expect(fetch).toHaveBeenCalledTimes(1)

    // 落库用的是链接解析出来的 id，不是抓取实现给的那个
    const row = db.prepare('SELECT video_id FROM videos').get() as { video_id: string }
    expect(row.video_id).toBe('UF8uR6Z6KLc')
  })

  it('同一个视频的不同链接形态共用同一份缓存', async () => {
    const { source, fetch } = stubSource(result())

    await fetchCaptionsCached(db, source, URL, { now: NOW })
    const viaShortLink = await fetchCaptionsCached(db, source, 'https://youtu.be/UF8uR6Z6KLc', {
      now: NOW,
    })

    expect(viaShortLink).toMatchObject({ ok: true, cached: true })
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('refresh 时绕过缓存重新抓', async () => {
    const { source, fetch } = stubSource(result())

    await fetchCaptionsCached(db, source, URL, { now: NOW })
    const refreshed = await fetchCaptionsCached(db, source, URL, { refresh: true, now: NOW })

    expect(refreshed).toMatchObject({ ok: true, cached: false })
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('非法链接直接返回 BAD_URL，不去抓', async () => {
    const { source, fetch } = stubSource(result())

    const res = await fetchCaptionsCached(db, source, 'https://vimeo.com/123', { now: NOW })
    expect(res).toMatchObject({ ok: false, error: { code: 'BAD_URL' } })
    expect(fetch).not.toHaveBeenCalled()
  })

  it('无字幕时返回结构化错误，且不会在库里留下半条记录', async () => {
    const { source } = stubSource(new CaptionsError('NO_CAPTIONS', '该视频无可用字幕'))

    const res = await fetchCaptionsCached(db, source, URL, { now: NOW })
    expect(res).toMatchObject({ ok: false, error: { code: 'NO_CAPTIONS' } })

    const count = db.prepare('SELECT COUNT(*) c FROM videos').get() as { c: number }
    expect(count.c).toBe(0)
  })

  it('抓取抛出非 CaptionsError 时也归一成 UNKNOWN，不让异常穿透到 IPC', async () => {
    const source = { fetch: vi.fn(async () => { throw new TypeError('boom') }) } as unknown as CaptionsSource

    const res = await fetchCaptionsCached(db, source, URL, { now: NOW })
    expect(res).toMatchObject({ ok: false, error: { code: 'UNKNOWN' } })
    expect(res.ok === false && res.error.message).toContain('boom')
  })
})

// ---------------------------------------------------------------------------
// 字幕预处理：自动字幕先补标点再断句，人工字幕走原路径
// ---------------------------------------------------------------------------

const ASR_WORDS =
  'i never graduated from college this is the closest i have ever gotten'.split(' ')

/** 自动字幕的形状：逐词有时间、词间没有明显停顿、通篇一个标点都没有 */
function asrCue(words: string[], startMs = 0, gapMs = 200): Cue {
  return {
    text: words.join(' '),
    startMs,
    endMs: startMs + words.length * gapMs,
    words: words.map((text, i) => ({ text, startMs: startMs + i * gapMs })),
  }
}

function transcriptResult(over: Partial<CaptionsResult> = {}): CaptionsResult {
  return {
    video: { videoId: 'UF8uR6Z6KLc', url: URL, title: 'Steve Jobs 2005', durationMs: 904_000 },
    cues: [asrCue(ASR_WORDS)],
    source: 'auto',
    hasWordTimings: true,
    ...over,
  }
}

/** 每 4 个词断一句的替身模型：只加标点和大小写，不动词 */
function punctuatingProvider() {
  const complete = vi.fn(async (req: { user: string }) => {
    const words = req.user.split('\n').slice(1).join('\n').split(/\s+/).filter(Boolean)
    const lines: string[] = []
    for (let i = 0; i < words.length; i += 4) {
      const group = words.slice(i, i + 4)
      group[0] = group[0].charAt(0).toUpperCase() + group[0].slice(1)
      lines.push(`${group.join(' ')}.`)
    }
    return lines.join('\n')
  })
  return {
    createProvider: () =>
      ({ kind: 'openai-compatible', model: 'fake-model', complete }) as unknown as LlmProvider,
    complete,
  }
}

describe('fetchCaptionsCached · 自动字幕的标点还原', () => {
  let dir: string
  let db: Db

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shadow-punct-svc-'))
    db = openDb(join(dir, 'test.db'))
  })

  afterEach(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('ASR 文本补完标点后能按句切开——不补的话整段只会切出一句', async () => {
    const { source } = stubSource(transcriptResult())
    const { createProvider } = punctuatingProvider()

    // 先看不补是什么样：13 个词、没标点、没停顿 → 三条规则一条都不触发
    const bare = await fetchCaptionsCached(db, source, URL, { now: NOW })
    expect(bare.ok && bare.result.units).toHaveLength(1)
    expect(bare.ok && bare.result.punctuated).toBe(false)

    const { source: s2 } = stubSource(transcriptResult())
    const res = await fetchCaptionsCached(db, s2, URL, { now: NOW, refresh: true, createProvider })

    expect(res.ok && res.result.punctuated).toBe(true)
    expect(res.ok && res.result.units.map((u) => u.text)).toEqual([
      'I never graduated from.',
      'College this is the.',
      'Closest i have ever.',
      'Gotten.',
    ])
    // 时间戳完全没动：还是原来那些词的时间
    expect(res.ok && res.result.units[0].startMs).toBe(0)
    expect(res.ok && res.result.units[1].startMs).toBe(800)
  })

  it('人工字幕走原路径：自带标点，一次模型都不碰', async () => {
    const manual: Cue[] = [
      { text: 'I never graduated from college.', startMs: 0, endMs: 2000 },
      { text: 'This is the closest I have ever gotten.', startMs: 2000, endMs: 5000 },
    ]
    const { source } = stubSource(
      transcriptResult({ cues: manual, source: 'manual', hasWordTimings: false }),
    )
    const { createProvider, complete } = punctuatingProvider()

    const res = await fetchCaptionsCached(db, source, URL, { now: NOW, createProvider })

    expect(complete).not.toHaveBeenCalled()
    expect(res.ok && res.result.punctuated).toBe(false)
    expect(res.ok && res.result.units.map((u) => u.text)).toEqual([
      'I never graduated from college.',
      'This is the closest I have ever gotten.',
    ])
  })

  it('没配 LLM 时回退到「停顿 + 词数」断句，字幕照样能打开', async () => {
    const { source } = stubSource(transcriptResult())

    const res = await fetchCaptionsCached(db, source, URL, {
      now: NOW,
      createProvider: () => {
        throw new LlmError('NO_LLM_KEY', '还没配 API key')
      },
    })

    expect(res.ok).toBe(true)
    expect(res.ok && res.result.punctuated).toBe(false)
    expect(res.ok && res.result.units.length).toBeGreaterThan(0)
    expect(res.ok && res.result.units[0].text).toBe(ASR_WORDS.join(' '))
  })

  it('模型调不通时也只是没标点，不会让抓字幕整个失败', async () => {
    const { source } = stubSource(transcriptResult())

    const res = await fetchCaptionsCached(db, source, URL, {
      now: NOW,
      createProvider: () =>
        ({
          kind: 'openai-compatible',
          model: 'fake-model',
          complete: async () => {
            throw new LlmError('LLM_NETWORK', '连不上供应商')
          },
        }) as unknown as LlmProvider,
    })

    expect(res.ok).toBe(true)
    expect(res.ok && res.result.punctuated).toBe(false)
  })

  it('补完标点的结果落库：第二次读缓存拿到的还是带标点的句子', async () => {
    const { source } = stubSource(transcriptResult())
    const { createProvider, complete } = punctuatingProvider()

    const first = await fetchCaptionsCached(db, source, URL, { now: NOW, createProvider })
    const second = await fetchCaptionsCached(db, source, URL, { now: NOW, createProvider })

    expect(second).toMatchObject({ ok: true, cached: true })
    expect(second.ok && second.result.punctuated).toBe(true)
    expect(second.ok && second.result.units.map((u) => u.text)).toEqual(
      first.ok ? first.result.units.map((u) => u.text) : [],
    )
    expect(complete).toHaveBeenCalledTimes(1)
  })

  /**
   * 回归测试。真机上报出来的那条路径，之前一条测试都没覆盖到：
   *
   * 视频在补标点功能**上线之前**就被抓过一次，库里那行 punctuated = 0。
   * 后来用户配好了 key 再打开同一个视频——缓存命中，服务层直接把旧结果端出去，
   * 于是这个视频**永远**补不上标点。表现就是「未补标点」+「读自本地库」，
   * 而且怎么重新加载都一样。
   *
   * 之前的用例全都是"先抓一次带 provider 的"，所以一直是绿的。
   */
  it('功能上线前就缓存过的视频（punctuated=0），这次配了 key 再加载会补上', async () => {
    const { source, fetch } = stubSource(transcriptResult())
    const { createProvider, complete } = punctuatingProvider()

    // 旧版本留下的那行：抓过、存了、但没补标点
    const old = await fetchCaptionsCached(db, source, URL, { now: NOW })
    expect(old.ok && old.result.punctuated).toBe(false)
    expect(old.ok && old.result.units).toHaveLength(1)

    // 现在配好了 key，重新打开同一个视频（普通加载，不是 refresh）
    const now = await fetchCaptionsCached(db, source, URL, { now: NOW, createProvider })

    expect(now).toMatchObject({ ok: true, cached: true })
    expect(now.ok && now.result.punctuated).toBe(true)
    expect(now.ok && now.result.units.length).toBeGreaterThan(1)
    expect(complete).toHaveBeenCalledTimes(1)
    // 只是补标点，不该顺手把字幕重抓一遍（那是 refresh 的事，也更慢更贵）
    expect(fetch).toHaveBeenCalledTimes(1)

    // 补完要落回库里，否则下次打开又得补一遍
    const row = db.prepare('SELECT punctuated FROM videos').get() as { punctuated: number }
    expect(row.punctuated).toBe(1)
  })

  it('补过的视频再加载不会重复补——升级只发生一次', async () => {
    const { source } = stubSource(transcriptResult())
    const { createProvider, complete } = punctuatingProvider()

    await fetchCaptionsCached(db, source, URL, { now: NOW })
    await fetchCaptionsCached(db, source, URL, { now: NOW, createProvider })
    const third = await fetchCaptionsCached(db, source, URL, { now: NOW, createProvider })

    expect(third.ok && third.result.punctuated).toBe(true)
    expect(complete).toHaveBeenCalledTimes(1)
  })

  it('旧缓存 + 仍然没配 key：原样端出来，并如实说明为什么没补', async () => {
    const { source } = stubSource(transcriptResult())

    await fetchCaptionsCached(db, source, URL, { now: NOW })
    const again = await fetchCaptionsCached(db, source, URL, { now: NOW })

    expect(again).toMatchObject({ ok: true, cached: true })
    expect(again.ok && again.result.punctuated).toBe(false)
    expect(again.ok && again.result.punctuationError?.code).toBe('NO_LLM_KEY')
  })

  /**
   * 「未补标点」必须说得出原因。不说的话，用户只能对着一个徽章猜：
   * 是没配 key？key 写错了？还是模型输出不可信？——这三件事的处理方式完全不同。
   */
  it('key 被拒绝时如实报 LLM_AUTH，而不是笼统的「未补标点」', async () => {
    const { source } = stubSource(transcriptResult())

    const res = await fetchCaptionsCached(db, source, URL, {
      now: NOW,
      createProvider: () =>
        ({
          kind: 'openai-compatible',
          model: 'fake-model',
          complete: async () => {
            throw new LlmError('LLM_AUTH', 'API key 被拒绝（401/403）')
          },
        }) as unknown as LlmProvider,
    })

    expect(res.ok).toBe(true)
    expect(res.ok && res.result.punctuated).toBe(false)
    expect(res.ok && res.result.punctuationError).toMatchObject({ code: 'LLM_AUTH' })
  })

  it('人工字幕不报"没补标点"这种错——它本来就不需要补', async () => {
    const manual: Cue[] = [{ text: 'I never graduated from college.', startMs: 0, endMs: 2000 }]
    const { source } = stubSource(
      transcriptResult({ cues: manual, source: 'manual', hasWordTimings: false }),
    )

    const res = await fetchCaptionsCached(db, source, URL, { now: NOW })
    expect(res.ok && res.result.punctuationError).toBeNull()
  })

  /**
   * 「重新处理」按钮走的这条路：连标点缓存一起绕开重补。
   * 换了模型、或者上次补出来的结果不理想时，这是唯一的出路。
   */
  it('repunctuate 绕开标点缓存重补，但不重抓字幕', async () => {
    const { source, fetch } = stubSource(transcriptResult())
    const { createProvider, complete } = punctuatingProvider()

    await fetchCaptionsCached(db, source, URL, { now: NOW, createProvider })
    expect(complete).toHaveBeenCalledTimes(1)

    const redone = await fetchCaptionsCached(db, source, URL, {
      now: NOW,
      repunctuate: true,
      createProvider,
    })

    expect(redone.ok && redone.result.punctuated).toBe(true)
    expect(complete).toHaveBeenCalledTimes(2)
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('refresh 重抓时复用标点缓存——同一个视频只补一次', async () => {
    const { source, fetch } = stubSource(transcriptResult())
    const { createProvider, complete } = punctuatingProvider()

    await fetchCaptionsCached(db, source, URL, { now: NOW, createProvider })
    const again = await fetchCaptionsCached(db, source, URL, {
      now: NOW,
      refresh: true,
      createProvider,
    })

    expect(fetch).toHaveBeenCalledTimes(2)
    // 字幕重抓了，标点没有重补
    expect(complete).toHaveBeenCalledTimes(1)
    expect(again.ok && again.result.punctuated).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// M8 断句参数改了之后，库里已有的视频要跟着重切
// ---------------------------------------------------------------------------

describe('fetchCaptionsCached · 断句参数变化', () => {
  let dir: string
  let db: Db

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shadow-seg-svc-'))
    db = openDb(join(dir, 'test.db'))
  })

  afterEach(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const sig = () =>
    (db.prepare('SELECT segment_sig FROM videos').get() as { segment_sig: string | null })
      .segment_sig

  /**
   * 一段够长、且停顿有强有弱的无标点 ASR 文本。
   *
   * 必须够长（≥ longSpanWords=30）R3 才会动手，也必须有**不同强度**的停顿，
   * 调 pauseMs 才看得出区别——原先那份 13 词的替身两样都不满足，
   * 调什么参数都只有一个单元。
   */
  const longAsr = () => {
    const words = Array.from({ length: 48 }, (_, i) => `word${i}`)
    const timed: { text: string; startMs: number }[] = []
    let t = 0
    words.forEach((w, i) => {
      timed.push({ text: w, startMs: t })
      // 词间隔 700ms、词长 5~6 字符 → 每个词后的真实静音落在 280~350ms，
      // 正好**卡在默认 pauseMs(500) 之下、调低后的 200 之上**。
      // 于是 500 时一刀都切不动（整段 48 词），200 时才切得开——
      // 这才验得到"参数真的生效"。
      t += 700
    })
    return transcriptResult({
      cues: [{ text: words.join(' '), startMs: 0, endMs: t, words: timed }],
    })
  }

  /**
   * 把库里的单元文本改成一个不可能算出来的值。
   * 之后再加载：读到这个值 = 走了缓存；读不到 = 重切过了。
   * 比数调用次数更直接——它验的是"用户看到的那份单元"本身。
   */
  const tamper = (marker: string) =>
    db.prepare('UPDATE shadow_units SET text = ? WHERE idx = 0').run(marker)

  it('新抓的视频会把断句参数指纹一起落库', async () => {
    const { source } = stubSource(transcriptResult())
    await fetchCaptionsCached(db, source, URL, { now: NOW, shadow: { pauseMs: 500 } })

    expect(sig()).toBe(`${SEG_RULE_VERSION}:500`)
  })

  /**
   * 这条是这一组的核心。用户在设置页把 maxWords 从 16 调到 5，
   * 回到看过的视频——不重切的话读到的还是 16 词的老单元，
   * 而界面上没有任何迹象说明"你看到的不是当前设置的结果"。
   */
  it('改了参数再打开老视频：按新参数重切，不重抓字幕', async () => {
    const { source, fetch } = stubSource(longAsr())

    // 默认 pauseMs=500：所有间隔都够不上，整段不切
    const before = await fetchCaptionsCached(db, source, URL, { now: NOW })
    const beforeCount = before.ok ? before.result.units.length : 0
    expect(beforeCount).toBe(1)

    // 门槛调低 → 弱停顿也算数 → 切得更细
    const after = await fetchCaptionsCached(db, source, URL, {
      now: NOW,
      shadow: { pauseMs: 200 },
    })

    expect(after).toMatchObject({ ok: true, cached: true })
    // 参数生效了：切得比之前细
    expect(after.ok && after.result.units.length).toBeGreaterThan(beforeCount)
    // ⚠️ 不断言"每个单元都 <= maxWords"：v1 规则下 maxWords 是**触发切分的条件**，
    // 不是硬上限——找不到合格落点（无从句标点、无真实间隔）时宁可留长，
    // 也不在纯词数位置硬切。这条替身字幕词间隔只有 200ms、估算发音时长就吃光了，
    // 正是那种情形。"没有落点就不切"本身由 segmenter.test.ts 专门覆盖。
    // 只是重切，不该顺手把字幕重抓一遍
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('重切的结果落回库里，指纹也跟着更新', async () => {
    const { source } = stubSource(longAsr())
    await fetchCaptionsCached(db, source, URL, { now: NOW })

    await fetchCaptionsCached(db, source, URL, {
      now: NOW,
      shadow: { pauseMs: 200 },
    })

    expect(sig()).toBe(`${SEG_RULE_VERSION}:200`)
    const rows = db.prepare('SELECT text FROM shadow_units ORDER BY idx').all() as Array<{
      text: string
    }>
    expect(rows.length).toBeGreaterThan(1)
  })

  it('参数没变时不重切——直接端出库里那份', async () => {
    const { source } = stubSource(transcriptResult())
    const shadow = { pauseMs: 500 }

    await fetchCaptionsCached(db, source, URL, { now: NOW, shadow })
    tamper('__CACHED__')

    const again = await fetchCaptionsCached(db, source, URL, { now: NOW, shadow })
    expect(again.ok && again.result.units[0].text).toBe('__CACHED__')
  })

  it('重切只发生一次：第二次用同一组参数打开走缓存', async () => {
    const { source } = stubSource(transcriptResult())
    const shadow = { pauseMs: 500 }

    await fetchCaptionsCached(db, source, URL, { now: NOW })
    await fetchCaptionsCached(db, source, URL, { now: NOW, shadow })
    tamper('__CACHED__')

    const third = await fetchCaptionsCached(db, source, URL, { now: NOW, shadow })
    expect(third.ok && third.result.units[0].text).toBe('__CACHED__')
  })

  /**
   * 「带着历史数据升级」那条路：库是 M7 时期建的，videos 行里根本没有
   * segment_sig 这一列（openDb 的 ensureColumn 会补上，值为 NULL）。
   * 那些单元确实不知道是什么参数切的，第一次打开就该重切一次。
   */
  it('M7 老库（segment_sig 为 NULL）第一次打开会重切并补上指纹', async () => {
    const { source } = stubSource(transcriptResult())
    await fetchCaptionsCached(db, source, URL, { now: NOW })

    // 手工退回到"参数还不可调"的那个年代
    db.prepare('UPDATE videos SET segment_sig = NULL').run()
    tamper('__STALE__')

    const res = await fetchCaptionsCached(db, source, URL, { now: NOW })

    expect(res).toMatchObject({ ok: true, cached: true })
    expect(res.ok && res.result.units[0].text).not.toBe('__STALE__')
    expect(sig()).toBe(`${SEG_RULE_VERSION}:500`)
  })

  /**
   * 回归护栏：补标点失败（没配 key）和断句参数是两件独立的事。
   * 早先"补不上标点就直接 return"的写法会让没配 key 的用户改了参数完全不生效，
   * 而界面给出的原因写的是标点——指向一个毫不相干的地方。
   */
  it('没配 key（标点补不上）时，断句参数照样生效', async () => {
    const { source } = stubSource(longAsr())

    const first = await fetchCaptionsCached(db, source, URL, { now: NOW })
    const firstCount = first.ok ? first.result.units.length : 0

    const res = await fetchCaptionsCached(db, source, URL, {
      now: NOW,
      shadow: { pauseMs: 200 },
    })

    expect(res.ok && res.result.punctuated).toBe(false)
    expect(res.ok && res.result.punctuationError?.code).toBe('NO_LLM_KEY')
    // 标点没补上，但参数生效了
    expect(res.ok && res.result.units.length).toBeGreaterThan(firstCount)
    expect(sig()).toBe(`${SEG_RULE_VERSION}:200`)
  })

  it('脏参数不会把指纹写成一个算不回来的值', async () => {
    const { source } = stubSource(transcriptResult())
    await fetchCaptionsCached(db, source, URL, {
      now: NOW,
      shadow: { pauseMs: NaN, maxWords: 16, maxDurationMs: 9000 } as never,
    })
    expect(sig()).toBe(`${SEG_RULE_VERSION}:500`)
  })

  it('不传 shadow 时行为与 M7 完全一致（默认参数）', async () => {
    const { source } = stubSource(transcriptResult())
    const res = await fetchCaptionsCached(db, source, URL, { now: NOW })
    expect(res.ok && res.result.units).toHaveLength(1)
    expect(sig()).toBe(`${SEG_RULE_VERSION}:500`)
  })
})

/**
 * 「要不要补标点」按**内容**判，不是只看来源（v2-M0 §2.2，BACKLOG #5）。
 *
 * 这一组的断言全部落在**模型被调用了几次**上，而不是落在结果长什么样——
 * 要防的就是"本来不该发的那次请求"：它花钱、可能触发 429（2026-10-02 真机那次），
 * 而且模型在已有标点的文本上更爱改词，对齐率掉下去反而整段被弃用。
 */
describe('fetchCaptionsCached · 自带标点的 ASR 不再送去补标点', () => {
  let dir: string
  let db: Db

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shadow-own-punct-'))
    db = openDb(join(dir, 'test.db'))
  })

  afterEach(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  /** 带标点、但来源如实报成 auto —— 正是 YouTube 新版 ASR 的样子 */
  const punctuatedAsr = (): CaptionsResult => ({
    video: { videoId: 'UF8uR6Z6KLc', url: URL, title: 'T', durationMs: 10_000 },
    cues: [
      { text: 'Thank you.', startMs: 1000, endMs: 2000 },
      { text: 'I am honored to be with you today.', startMs: 2000, endMs: 5000 },
      { text: 'Truth be told, I never graduated.', startMs: 5000, endMs: 8000 },
    ],
    source: 'auto',
    hasWordTimings: false,
  })

  /** 老式 ASR：通篇一个标点都没有 */
  const bareAsr = (): CaptionsResult => ({
    ...punctuatedAsr(),
    cues: [
      { text: 'thank you', startMs: 1000, endMs: 2000 },
      { text: 'I am honored to be with you today', startMs: 2000, endMs: 5000 },
      { text: 'truth be told I never graduated', startMs: 5000, endMs: 8000 },
    ],
  })

  it('自带标点 → 一次模型都不调，文本原样留着', async () => {
    const { source } = stubSource(punctuatedAsr())
    const { createProvider, complete } = punctuatingProvider()

    const res = await fetchCaptionsCached(db, source, URL, { now: NOW, createProvider })

    expect(complete).toHaveBeenCalledTimes(0)
    expect(res.ok && res.result.punctuated).toBe(false)
    // 没补不等于出错——这不是降级，是本来就不需要
    expect(res.ok && res.result.punctuationError).toBeNull()
    expect(res.ok && res.result.cues.map((c) => c.text)).toEqual(
      punctuatedAsr().cues.map((c) => c.text),
    )
  })

  /** 回归：真正没有标点的 ASR 照旧要补，这条路一个字都没变 */
  it('没有标点 → 照旧补', async () => {
    const { source } = stubSource(bareAsr())
    const { createProvider, complete } = punctuatingProvider()

    const res = await fetchCaptionsCached(db, source, URL, { now: NOW, createProvider })

    expect(complete).toHaveBeenCalledTimes(1)
    expect(res.ok && res.result.punctuated).toBe(true)
  })

  /** 手动那个「补标点」按钮不受这条规则管——用户明知道带标点还想再补，是他的选择 */
  it('自带标点 + 用户手动要求重补 → 照样调模型', async () => {
    const { source } = stubSource(punctuatedAsr())
    const { createProvider, complete } = punctuatingProvider()

    const res = await fetchCaptionsCached(db, source, URL, {
      now: NOW,
      createProvider,
      repunctuate: true,
    })

    expect(complete).toHaveBeenCalledTimes(1)
    expect(res.ok && res.result.punctuated).toBe(true)
  })

  /**
   * 缓存路径。**这条才是 2026-10-02 真机那次的形状**：
   * 视频早就抓过、库里 `punctuated = 0`，于是每打开一次就补一次——
   * 补标点上线前抓的、而且本来就带标点的老视频，会一直这么耗下去。
   */
  it('缓存命中 + 库里这份自带标点 → 不再每次打开都补一遍', async () => {
    const { source } = stubSource(punctuatedAsr())
    const { createProvider, complete } = punctuatingProvider()

    // 第一次：抓下来，跳过补标点，落库时 punctuated = 0
    await fetchCaptionsCached(db, source, URL, { now: NOW, createProvider })
    expect(complete).toHaveBeenCalledTimes(0)

    // 之后无论打开多少次，都不该再去问模型
    for (let i = 0; i < 3; i += 1) {
      const res = await fetchCaptionsCached(db, source, URL, { now: NOW, createProvider })
      expect(res).toMatchObject({ ok: true, cached: true })
    }
    expect(complete).toHaveBeenCalledTimes(0)
  })

  /** 回归：缓存里那份确实没标点时，补课机制仍然要补上 */
  it('缓存命中 + 库里这份没有标点 → 仍然补课', async () => {
    const { source } = stubSource(bareAsr())
    const { createProvider, complete } = punctuatingProvider()

    // 先在"没有 LLM"的情况下落一份 punctuated = 0 的缓存
    await fetchCaptionsCached(db, source, URL, { now: NOW, createProvider: null })
    // 再带着 provider 打开：这次应该补上
    const res = await fetchCaptionsCached(db, source, URL, { now: NOW, createProvider })

    expect(complete).toHaveBeenCalledTimes(1)
    expect(res.ok && res.result.punctuated).toBe(true)
  })

  it('缓存命中 + 自带标点 + 手动重补 → 照样调模型', async () => {
    const { source } = stubSource(punctuatedAsr())
    const { createProvider, complete } = punctuatingProvider()

    await fetchCaptionsCached(db, source, URL, { now: NOW, createProvider })
    const res = await fetchCaptionsCached(db, source, URL, {
      now: NOW,
      createProvider,
      repunctuate: true,
    })

    expect(complete).toHaveBeenCalledTimes(1)
    expect(res.ok && res.result.punctuated).toBe(true)
  })

  /** 人工字幕这条路一个字没变：从来就不补 */
  it('人工字幕照旧一次都不碰模型', async () => {
    const { source } = stubSource({ ...punctuatedAsr(), source: 'manual' })
    const { createProvider, complete } = punctuatingProvider()

    await fetchCaptionsCached(db, source, URL, { now: NOW, createProvider })
    expect(complete).toHaveBeenCalledTimes(0)
  })
})

/**
 * **v5 老库升级到 v6 时，"换人"那一列要真的写进 shadow_units**（v2-M1 §3.3）。
 *
 * 这一组断言的是**库里的行**，不是返回值。只看返回值的话，
 * INSERT 漏掉这一列也会绿——`segment()` 算得对、返回值带着它、
 * 落库时悄悄丢掉、下次打开读回来永远是 undefined、界面上永远没有分隔，
 * 而且没有任何报错。
 */
describe('fetchCaptionsCached · v5 老库升级到 v6', () => {
  let dir: string
  let db: Db

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shadow-v6-'))
    db = openDb(join(dir, 'test.db'))
  })
  afterEach(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  /** 带 `>>` 的 ASR（实测形态：`>>` 和下一个词同在一个 word token 里） */
  const speakerCues = () => [
    {
      text: 'Hello there. >> Hi back.',
      startMs: 0,
      endMs: 2000,
      words: [
        { text: 'Hello', startMs: 0 },
        { text: 'there.', startMs: 400 },
        { text: '>> Hi', startMs: 800 },
        { text: 'back.', startMs: 1200 },
      ],
    },
  ]

  const storedUnits = () =>
    db
      .prepare('SELECT text, speaker_change FROM shadow_units ORDER BY idx')
      .all() as Array<{ text: string; speaker_change: number }>

  it('重切之后，库里的 speaker_change 真的是 1', async () => {
    const { source } = stubSource({ ...transcriptResult(), cues: speakerCues() })

    // 先落一份 v5 的缓存（模拟老库）
    await fetchCaptionsCached(db, source, URL, { now: NOW })
    db.prepare("UPDATE videos SET segment_sig = 'v5:500'").run()
    db.prepare('UPDATE shadow_units SET speaker_change = 0').run()

    // 再打开：指纹对不上 → 用库里的 cues 重切，不重抓字幕
    const res = await fetchCaptionsCached(db, source, URL, { now: NOW })
    expect(res).toMatchObject({ ok: true, cached: true })

    const rows = storedUnits()
    expect(rows.map((r) => r.text)).toEqual(['Hello there.', 'Hi back.'])
    expect(rows.map((r) => r.speaker_change)).toEqual([0, 1])
  })

  it('重切用的是库里的 cues，不会再去抓一次字幕', async () => {
    const { source, fetch } = stubSource({ ...transcriptResult(), cues: speakerCues() })

    await fetchCaptionsCached(db, source, URL, { now: NOW })
    db.prepare("UPDATE videos SET segment_sig = 'v5:500'").run()
    await fetchCaptionsCached(db, source, URL, { now: NOW })

    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('指纹升到 v6 并落库', async () => {
    const { source } = stubSource({ ...transcriptResult(), cues: speakerCues() })
    await fetchCaptionsCached(db, source, URL, { now: NOW })
    db.prepare("UPDATE videos SET segment_sig = 'v5:500'").run()
    await fetchCaptionsCached(db, source, URL, { now: NOW })

    const sig = (db.prepare('SELECT segment_sig FROM videos').get() as { segment_sig: string })
      .segment_sig
    expect(sig).toBe(`${SEG_RULE_VERSION}:500`)
    // 至少升到 v6（之后的版本只会更大）
    expect(Number(/^v(\d+):/.exec(sig)?.[1])).toBeGreaterThanOrEqual(6)
  })
})

// ---------------------------------------------------------------------------
// v2-M2 §4A.3 最后打开时间
// ---------------------------------------------------------------------------

/**
 * `last_opened_at` 必须在**加载视频的每一条路**上更新，视频库据此排序。
 *
 * 三条路，而第三条最容易漏：
 *   1. 新抓
 *   2. 缓存命中 + 还要补课（补标点 / 重切）→ 走 saveCaptions
 *   3. 缓存命中 + **什么都不用补** → upgradeCached 里一个提前 return，
 *      **一个字都不落库**
 *
 * 第 3 条恰恰是最常见的"打开一个看过的视频"。把更新挂在 saveCaptions 上
 * （它的 UPSERT 看起来正好能顺手带一列）就会漏掉它，表现是
 * "天天看的视频在列表里一直沉在底下"，没有任何报错指向这里。
 */
describe('fetchCaptionsCached · 更新最后打开时间', () => {
  let dir: string
  let db: Db

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shadow-opened-'))
    db = openDb(join(dir, 'test.db'))
  })
  afterEach(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const lastOpenedAt = (): number | null =>
    (db.prepare('SELECT last_opened_at FROM videos').get() as
      | { last_opened_at: number | null }
      | undefined)?.last_opened_at ?? null

  /** 自带标点 + 当前指纹 → 缓存命中时既不用补标点也不用重切，走那条不落库的提前 return */
  const settled = (): CaptionsResult => ({
    video: { videoId: 'UF8uR6Z6KLc', url: URL, title: 'T', durationMs: 10_000 },
    cues: [
      { text: 'Thank you.', startMs: 1000, endMs: 2000 },
      { text: 'I am honored to be with you today.', startMs: 2000, endMs: 5000 },
      { text: 'Truth be told, I never graduated.', startMs: 5000, endMs: 8000 },
    ],
    source: 'auto',
    hasWordTimings: false,
  })

  it('新抓会记下这一次', async () => {
    const { source } = stubSource(settled())
    await fetchCaptionsCached(db, source, URL, { now: NOW })
    expect(lastOpenedAt()).toBe(NOW)
  })

  it('缓存命中、什么都不用补的那条路也会记下（最容易漏的一条）', async () => {
    const { source, fetch } = stubSource(settled())

    await fetchCaptionsCached(db, source, URL, { now: NOW })
    const again = await fetchCaptionsCached(db, source, URL, { now: NOW + 60_000 })

    // 前提：这一次真的走了"命中缓存、什么都没重算"那条路
    expect(again).toMatchObject({ ok: true, cached: true })
    expect(fetch).toHaveBeenCalledTimes(1)

    expect(lastOpenedAt()).toBe(NOW + 60_000)
  })

  it('缓存命中但要重切时也会记下', async () => {
    const { source } = stubSource(settled())
    await fetchCaptionsCached(db, source, URL, { now: NOW })
    // 伪装成老指纹切的，逼它走 saveCaptions 那条补课路径
    db.prepare("UPDATE videos SET segment_sig = 'v5:500'").run()

    await fetchCaptionsCached(db, source, URL, { now: NOW + 60_000 })
    expect(lastOpenedAt()).toBe(NOW + 60_000)
  })

  /** 抓不到字幕的视频进不了库，也不该冒泡到列表顶上 */
  it('抓取失败不算打开过', async () => {
    const { source } = stubSource(new CaptionsError('NO_CAPTIONS', '该视频无可用字幕'))
    const res = await fetchCaptionsCached(db, source, URL, { now: NOW })

    expect(res.ok).toBe(false)
    const count = db.prepare('SELECT COUNT(*) c FROM videos').get() as { c: number }
    expect(count.c).toBe(0)
  })

  /** 已经在库里、但这次重新加载失败（限流 / 断网）：不该把时间往前推 */
  it('已有缓存但这次 refresh 失败时，不更新最后打开时间', async () => {
    const { source } = stubSource(settled())
    await fetchCaptionsCached(db, source, URL, { now: NOW })

    const { source: failing } = stubSource(new CaptionsError('YT_RATE_LIMITED', '被限流了'))
    const res = await fetchCaptionsCached(db, failing, URL, { refresh: true, now: NOW + 60_000 })

    expect(res).toMatchObject({ ok: false, error: { code: 'YT_RATE_LIMITED' } })
    expect(lastOpenedAt()).toBe(NOW)
  })
})
