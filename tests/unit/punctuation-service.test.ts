import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Cue } from '@shared/types'
import { openDb, type Db } from '../../electron/main/services/db'
import { LlmError, type LlmProvider } from '../../electron/main/services/llm/types'
import {
  punctuateCues,
  restorePunctuatedText,
} from '../../electron/main/services/punctuation-service'
import { findPunctuation } from '../../electron/main/services/videos'

const VIDEO_ID = 'UF8uR6Z6KLc'
const NOW = 1_700_000_000_000

/** 造一条带词级时间、通篇没标点的 cue —— 自动字幕就长这样 */
function cueOf(words: string[], startMs: number, gapMs = 300): Cue {
  return {
    text: words.join(' '),
    startMs,
    endMs: startMs + words.length * gapMs,
    words: words.map((text, i) => ({ text, startMs: startMs + i * gapMs })),
  }
}

/**
 * 一个"真的会补标点"的替身：每 N 个词加一个句号并首字母大写。
 * 不改词、不增删，正好模拟出我们对真实模型的要求。
 */
function punctuatingProvider(everyN = 4) {
  const complete = vi.fn(async (req: { user: string }) => {
    const text = req.user.split('\n').slice(1).join('\n')
    const words = text.split(/\s+/).filter(Boolean)
    const lines: string[] = []
    for (let i = 0; i < words.length; i += everyN) {
      const group = words.slice(i, i + everyN)
      group[0] = group[0].charAt(0).toUpperCase() + group[0].slice(1)
      lines.push(`${group.join(' ')}.`)
    }
    return lines.join('\n')
  })
  return { provider: { kind: 'openai-compatible', model: 'fake', complete } as unknown as LlmProvider, complete }
}

function throwingProvider(err: unknown) {
  const complete = vi.fn(async () => {
    throw err
  })
  return { provider: { kind: 'openai-compatible', model: 'fake', complete } as unknown as LlmProvider, complete }
}

describe('restorePunctuatedText', () => {
  it('按块调用模型，结果按原顺序拼回来', async () => {
    const { provider, complete } = punctuatingProvider(2)
    const plain = 'a b c d e f'

    const r = await restorePunctuatedText(provider, plain, { chunkSize: 4, concurrency: 1 })

    expect(complete).toHaveBeenCalledTimes(2)
    expect(r.total).toBe(2)
    expect(r.succeeded).toBe(2)
    expect(r.covered).toBe(1)
    // 换行不再由模型的排版决定：对齐之后按词重拼，句子边界靠句末标点带着
    expect(r.text).toBe('A b. C d.\nE f.')
  })

  it('输出不像那么回事时重试一次', async () => {
    let calls = 0
    const provider = {
      kind: 'openai-compatible',
      model: 'fake',
      complete: async (req: { user: string }) => {
        calls++
        if (calls === 1) return '抱歉，我不能处理这个请求。'
        return req.user.split('\n').slice(1).join('\n').toUpperCase()
      },
    } as unknown as LlmProvider

    const r = await restorePunctuatedText(provider, 'hello there friend', { concurrency: 1 })

    expect(calls).toBe(2)
    expect(r.succeeded).toBe(1)
    expect(r.text).toBe('HELLO THERE FRIEND')
  })

  it('某一块两次都失败时用这块的原文顶上，其余块照常补——一块坏不该让整篇没标点', async () => {
    let chunk = 0
    const provider = {
      kind: 'openai-compatible',
      model: 'fake',
      complete: async (req: { user: string }) => {
        const body = req.user.split('\n').slice(1).join('\n')
        // 第二块（含 "c"）永远给垃圾
        if (body.includes('c')) return '我没法回答。'
        chunk++
        return `${body}.`
      },
    } as unknown as LlmProvider

    const r = await restorePunctuatedText(provider, 'a b c d', { chunkSize: 2, concurrency: 1 })

    expect(r.total).toBe(2)
    expect(r.succeeded).toBe(1)
    expect(r.text).toBe('a b.\nc d')
  })

  /**
   * 回归测试。这条盯的是**发出去的请求形状**，不是模型的回答。
   *
   * 补标点要的是纯文本。用默认的 JSON 模式发出去，OpenAI 会因为
   * "messages 里没有 json 这个词" 直接 400——真机上 8 块全军覆没就是这么来的，
   * 而所有离线用例都绿着，因为假供应商根本不发 HTTP 请求。
   */
  it('发出去的请求必须声明要纯文本，不能走 JSON 模式', async () => {
    const seen: Array<{ format?: string }> = []
    const provider = {
      kind: 'openai-compatible',
      model: 'fake',
      complete: async (req: { user: string; format?: string }) => {
        seen.push({ format: req.format })
        return req.user.split('\n').slice(1).join('\n')
      },
    } as unknown as LlmProvider

    await restorePunctuatedText(provider, 'hello there friend', { concurrency: 1 })

    expect(seen).toHaveLength(1)
    expect(seen[0].format).toBe('text')
  })

  it('key 不对时立刻停，不拿同一把坏 key 把每一块都打一遍', async () => {
    const { provider, complete } = throwingProvider(new LlmError('LLM_AUTH', 'API key 被拒绝'))

    await expect(
      restorePunctuatedText(provider, 'a b c d e f g h', { chunkSize: 2, concurrency: 1 }),
    ).rejects.toBeInstanceOf(LlmError)

    // 4 块，但只打了 1 次（而且没有重试）
    expect(complete).toHaveBeenCalledTimes(1)
  })
})

describe('punctuateCues', () => {
  let dir: string
  let db: Db

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shadow-punct-'))
    db = openDb(join(dir, 'test.db'))
  })

  afterEach(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const cues = () => [
    cueOf(['i', 'never', 'graduated', 'from'], 0, 200),
    cueOf(['college', 'this', 'is', 'true'], 1000, 200),
  ]

  it('补完标点后贴回 cues，时间不动', async () => {
    const { provider } = punctuatingProvider(4)

    const r = await punctuateCues(db, () => provider, VIDEO_ID, cues(), { now: NOW })

    expect(r.punctuated).toBe(true)
    expect(r.cues[0].text).toBe('I never graduated from.')
    expect(r.cues[0].words?.[0]).toEqual({ text: 'I', startMs: 0 })
    expect(r.cues[1].words?.[0]).toEqual({ text: 'College', startMs: 1000 })
  })

  it('结果按视频缓存：同一个视频只补一次，第二次一次模型都不碰', async () => {
    const { provider, complete } = punctuatingProvider(4)

    await punctuateCues(db, () => provider, VIDEO_ID, cues(), { now: NOW })
    expect(complete).toHaveBeenCalledTimes(1)

    const second = await punctuateCues(db, () => provider, VIDEO_ID, cues(), { now: NOW })

    expect(second.punctuated).toBe(true)
    expect(second.cues[0].text).toBe('I never graduated from.')
    expect(complete).toHaveBeenCalledTimes(1)

    const cached = findPunctuation(db, VIDEO_ID)
    expect(cached?.text).toContain('I never graduated from.')
  })

  it('ASR 原文变了（视频重新转写过）就重新补，不拿旧标点硬贴', async () => {
    const { provider, complete } = punctuatingProvider(4)

    await punctuateCues(db, () => provider, VIDEO_ID, cues(), { now: NOW })
    await punctuateCues(db, () => provider, VIDEO_ID, [cueOf(['something', 'else', 'now'], 0)], {
      now: NOW,
    })

    expect(complete).toHaveBeenCalledTimes(2)
  })

  it('没配 LLM 时原样返回，功能不挂', async () => {
    const r = await punctuateCues(db, null, VIDEO_ID, cues(), { now: NOW })

    expect(r.punctuated).toBe(false)
    expect(r.cues[0].text).toBe('i never graduated from')
    expect(findPunctuation(db, VIDEO_ID)).toBeNull()
  })

  it('建 provider 就抛（key 没配全）时原样返回', async () => {
    const r = await punctuateCues(
      db,
      () => {
        throw new LlmError('NO_LLM_KEY', '还没配 API key')
      },
      VIDEO_ID,
      cues(),
      { now: NOW },
    )

    expect(r.punctuated).toBe(false)
    expect(r.cues[0].text).toBe('i never graduated from')
  })

  it('调模型失败时原样返回，且不把失败结果写进缓存', async () => {
    const { provider } = throwingProvider(new LlmError('LLM_NETWORK', '连不上'))

    const r = await punctuateCues(db, () => provider, VIDEO_ID, cues(), { now: NOW })

    expect(r.punctuated).toBe(false)
    expect(r.cues[0].text).toBe('i never graduated from')
    expect(findPunctuation(db, VIDEO_ID)).toBeNull()
  })

  it('模型跑飞、对不上原词时整段回退，也不写缓存', async () => {
    const provider = {
      kind: 'openai-compatible',
      model: 'fake',
      // 词数对得上，但全是别的词——最坏的那种"看起来正常"的输出
      complete: async () => 'one two three four five six seven eight.',
    } as unknown as LlmProvider

    const r = await punctuateCues(db, () => provider, VIDEO_ID, cues(), { now: NOW })

    expect(r.punctuated).toBe(false)
    expect(r.cues[0].text).toBe('i never graduated from')
    expect(findPunctuation(db, VIDEO_ID)).toBeNull()
  })

  /**
   * 真机上最常见的一种失败：模型被截断，只补了前半段。
   * （gpt-4o 做长篇逐字转写会被 content_filter 中途掐断，实测过。）
   *
   * 已经补好的那半段是**对的**，必须留下；没补到的尾巴原词原样接上。
   * 整块判废等于把花过钱、而且是正确的那一半也扔掉——原来就是这么
   * 导致"8 块全部失败"的。
   */
  it('模型被截断时保住已补好的部分，没补到的原词原样接上', async () => {
    let calls = 0
    const provider = {
      kind: 'openai-compatible',
      model: 'fake',
      // 每次只还回来 5 个词就"被掐断"，而且续问时还是只还 5 个
      complete: async (req: { user: string }) => {
        calls++
        const rest = req.user.split('\n').slice(1).join(' ').split(/\s+/).filter(Boolean)
        return rest
          .slice(0, 5)
          .map((w, i) => (i === 0 ? w.charAt(0).toUpperCase() + w.slice(1) : w))
          .join(' ') + '.'
      },
    } as unknown as LlmProvider

    const r = await punctuateCues(db, () => provider, VIDEO_ID, cues(), { now: NOW })

    expect(r.punctuated).toBe(true)
    // 前 5 个词补上了标点
    expect(r.cues[0].text).toBe('I never graduated from')
    // 后面的续问也补上了（同一块里接着问）。
    // 'college' 保持小写是对的——它是上一轮那句的末尾，不是新句开头。
    expect(r.cues[1].text).toBe('college. This is true.')
    // 一个词都没少
    expect(calls).toBeGreaterThan(1)
  })

  it('模型整段瞎写时一个字都不采纳，宁可没标点也不能让它改写原文', async () => {
    const provider = {
      kind: 'openai-compatible',
      model: 'fake',
      // 词数对得上，但全是别的词
      complete: async () => 'alpha beta gamma delta epsilon zeta eta theta.',
    } as unknown as LlmProvider

    const r = await punctuateCues(db, () => provider, VIDEO_ID, cues(), { now: NOW })

    expect(r.punctuated).toBe(false)
    expect(r.cues[0].text).toBe('i never graduated from')
    expect(r.cues[1].text).toBe('college this is true')
    expect(findPunctuation(db, VIDEO_ID)).toBeNull()
  })

  it('一条字幕都没有时直接返回，不去打模型', async () => {
    const { provider, complete } = punctuatingProvider()

    const r = await punctuateCues(db, () => provider, VIDEO_ID, [], { now: NOW })

    expect(r.punctuated).toBe(false)
    expect(complete).not.toHaveBeenCalled()
  })
})

/**
 * 被 LLM 限流时怎么办（v2-M0 §2.4）。
 *
 * 2026-10-02 真机：1669 条字幕的长视频补标点，120 词一块、3 块并发，
 * 一口气把 OpenAI 每分钟 30000 token 的额度打满，回 429
 * （`Rate limit reached … Please try again in 398ms`）。
 * 当时 `LLM_RATE_LIMIT` 被当成致命错误，一块 429 就把整篇标点放弃了。
 *
 * ⚠️ 这一组**一秒都不会真等**：等待实现是注入的，额度按"请求的等待毫秒数"
 * 记账而不读时钟，所以"一直 429 直到 60 秒上限"那条也是瞬间跑完、完全确定。
 */
describe('限流（LLM 429）', () => {
  let dir: string
  let db: Db

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shadow-rate-'))
    db = openDb(join(dir, 'test.db'))
  })

  afterEach(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  /** 只记录被要求等多久、立刻 resolve 的假 sleep */
  function fakeSleep() {
    const waits: number[] = []
    return {
      waits,
      sleep: async (ms: number) => {
        waits.push(ms)
      },
    }
  }

  const rateLimit = (retryAfterMs?: number) =>
    new LlmError('LLM_RATE_LIMIT', 'OpenAI 限流了', retryAfterMs)

  /** 前 n 次抛限流，之后正常补标点 */
  function flakyProvider(failures: number, err: () => unknown = () => rateLimit(500)) {
    let seen = 0
    const inner = punctuatingProvider(4)
    const complete = vi.fn(async (req: { user: string }) => {
      if (seen++ < failures) throw err()
      return (inner.complete as unknown as (r: { user: string }) => Promise<string>)(req)
    })
    return {
      provider: { kind: 'openai-compatible', model: 'fake', complete } as unknown as LlmProvider,
      complete,
    }
  }

  const words = (n: number) => Array.from({ length: n }, (_, i) => `w${i}`).join(' ')

  it('限流两次后成功 → 整段照常补完，按供应商说的时长等待', async () => {
    const { provider, complete } = flakyProvider(2, () => rateLimit(500))
    const { waits, sleep } = fakeSleep()

    const r = await restorePunctuatedText(provider, words(8), { chunkSize: 8, sleep })

    expect(r.succeeded).toBe(1)
    expect(r.rateLimited).toBe(false)
    expect(waits).toEqual([500, 500])
    // 两次失败 + 一次成功
    expect(complete).toHaveBeenCalledTimes(3)
  })

  /** 供应商没说等多久时自己退避：1s → 2s → 4s… */
  it('没给 retry-after 时按指数退避，从 1 秒起', async () => {
    const { provider } = flakyProvider(3, () => rateLimit(undefined))
    const { waits, sleep } = fakeSleep()

    await restorePunctuatedText(provider, words(8), { chunkSize: 8, sleep })
    expect(waits).toEqual([1000, 2000, 4000])
  })

  /** 服务端说等 10 分钟也不能真等——那是在替用户做决定 */
  it('单次等待有上限，服务端说等再久也不照办', async () => {
    const { provider } = flakyProvider(1, () => rateLimit(600_000))
    const { waits, sleep } = fakeSleep()

    await restorePunctuatedText(provider, words(8), {
      chunkSize: 8,
      sleep,
      // 把总额度放大，确保这条验的是**单次**上限而不是总额度
      maxRateLimitWaitMs: 10_000_000,
    })
    expect(waits).toEqual([20_000])
  })

  /**
   * **一直 429**。这条是"别写成死循环等待"的保险（v2 §12 风险表第一条）。
   * 断言两件事：累计等待不超过总额度；用例瞬间跑完（没有真的 sleep）。
   */
  it('一直被限流 → 等到总额度上限就放弃，不会无限等下去', async () => {
    const { provider } = flakyProvider(Number.MAX_SAFE_INTEGER, () => rateLimit(5_000))
    const { waits, sleep } = fakeSleep()

    const r = await restorePunctuatedText(provider, words(8), { chunkSize: 8, sleep })

    const total = waits.reduce((a, b) => a + b, 0)
    expect(total).toBeLessThanOrEqual(60_000)
    expect(total).toBeGreaterThan(0)
    // 放弃的那块用原文顶上，并且记下"是限流导致的"
    expect(r.rateLimited).toBe(true)
    expect(r.succeeded).toBe(0)
  })

  /**
   * 所需等待超过**剩余**额度时直接放弃，而不是截断到剩余额度再去碰——
   * 那必然还是被拒，白发一个请求、还把限流续命。
   */
  it('剩余额度不够塞下这次等待时，立刻放弃而不是少等一会儿再试', async () => {
    const { provider, complete } = flakyProvider(Number.MAX_SAFE_INTEGER, () => rateLimit(20_000))
    const { waits, sleep } = fakeSleep()

    await restorePunctuatedText(provider, words(8), {
      chunkSize: 8,
      sleep,
      maxRateLimitWaitMs: 30_000,
    })

    // 只等得起一次 20s，第二次 20s 塞不进剩余的 10s → 放弃
    expect(waits).toEqual([20_000])
    expect(complete).toHaveBeenCalledTimes(2)
  })

  /**
   * **并发真的降到 1**。三个 worker 一起撞限流正是把额度打满的原因。
   * 这里数的是"同时在飞的请求数"的峰值。
   */
  it('第一次限流之后并发降到 1', async () => {
    let inFlight = 0
    const peaks: number[] = []
    let seen = 0
    const inner = punctuatingProvider(4)

    const complete = vi.fn(async (req: { user: string }) => {
      inFlight++
      peaks.push(inFlight)
      try {
        // 让所有 worker 都先起飞，再决定谁被限流
        await new Promise((r) => setTimeout(r, 0))
        if (seen++ === 0) throw rateLimit(100)
        return await (inner.complete as unknown as (r: { user: string }) => Promise<string>)(req)
      } finally {
        inFlight--
      }
    })
    const provider = { kind: 'openai-compatible', model: 'fake', complete } as unknown as LlmProvider
    const { sleep } = fakeSleep()

    // 6 块、并发 3
    await restorePunctuatedText(provider, words(24), { chunkSize: 4, concurrency: 3, sleep })

    // 起飞阶段峰值到过 3（否则这条用例什么都没验到）
    expect(Math.max(...peaks)).toBe(3)

    /**
     * 降并发是**下一轮**生效，不是立刻掐断——已经发出去的请求取消不掉
     * （服务端早就收到了），硬断只会让那块白跑。所以初始的 3 个之后，
     * 还会有 **1 次** worker 0 自己的限流重试和它们重叠，那是对的。
     * 从第 5 次请求起，必须严格只有一个在飞。
     */
    const afterInFlightLanded = peaks.slice(3 + 1)
    expect(afterInFlightLanded.length).toBeGreaterThan(0)
    expect(afterInFlightLanded.every((p) => p === 1)).toBe(true)
  })

  /**
   * 限流重试**单独计数**，不占 `maxAttemptsPerChunk`。
   * 共用一本账的话会出现"被限流两次之后，这块连一次像样的尝试机会都没有"。
   */
  it('限流重试不消耗"一块最多问几次"的额度', async () => {
    const { provider, complete } = flakyProvider(2, () => rateLimit(100))
    const { sleep } = fakeSleep()

    // maxAttemptsPerChunk 只给 1：限流重试要是占这个额度，这块必然补不成
    const r = await restorePunctuatedText(provider, words(8), {
      chunkSize: 8,
      maxAttemptsPerChunk: 1,
      sleep,
    })

    expect(r.succeeded).toBe(1)
    expect(complete).toHaveBeenCalledTimes(3)
  })

  it('额度用完（LLM_QUOTA）→ 立刻整段放弃，不重试也不等待', async () => {
    const { provider, complete } = throwingProvider(new LlmError('LLM_QUOTA', '余额用完了'))
    const { waits, sleep } = fakeSleep()

    await expect(
      restorePunctuatedText(provider, words(24), { chunkSize: 4, concurrency: 1, sleep }),
    ).rejects.toMatchObject({ code: 'LLM_QUOTA' })

    expect(waits).toEqual([])
    // 第一块就放弃，不会把每一块都打一遍
    expect(complete).toHaveBeenCalledTimes(1)
  })

  describe('限流留下的半成品不许入缓存', () => {
    const cues = () => [
      cueOf(['i', 'never', 'graduated', 'from'], 0, 200),
      cueOf(['college', 'this', 'is', 'true'], 1000, 200),
    ]

    /**
     * **这条是整组的重点。**
     *
     * 限流是暂时的。把半成品标成"已补标点"写进缓存，等于把一次网络状况
     * 永久固化：这个视频从此显示"已补标点"，而后半截永远没有标点、
     * 再也不会重试。模型输出不对那条路不一样——那不是暂时状态，
     * 覆盖率够的半成品值得留下（见上面"保住已补好的部分"那条）。
     */
    it('因限流放弃过 → 不标 punctuated、不写缓存，并说清楚可以重试', async () => {
      const { provider } = flakyProvider(Number.MAX_SAFE_INTEGER, () => rateLimit(60_000))
      const { sleep } = fakeSleep()

      const r = await punctuateCues(db, () => provider, VIDEO_ID, cues(), {
        now: NOW,
        chunkSize: 4,
        concurrency: 1,
        sleep,
      })

      expect(r.punctuated).toBe(false)
      expect(r.error?.code).toBe('LLM_RATE_LIMIT')

      /**
       * 这句会原样出现在界面的 `punctuation-note` 上（错误码不印，留在 data-code 上）。
       * 必须说清**下一步按哪个按钮**——"稍后重试"这种话等于没说，
       * 用户不知道去哪儿重试，只会以为这个视频就这样了。
       * 「补标点」是全文工具栏上那个按钮在未补标点时的字面文案。
       */
      expect(r.error?.message).toBe('补标点因供应商限流没能完成，稍后点「补标点」重试。')

      // 没写进标点缓存 → 下次打开会自然重来
      expect(findPunctuation(db, VIDEO_ID)).toBeNull()
    })

    /**
     * ⚠️ 返回的必须是**原始 cues**，不能是补了一半的那份。
     *
     * 半成品会被 saveCaptions 写进 cues 表，而 v2-M0 §2.2 新加的
     * `hasOwnPunctuation` 一看标点密度够了就**以后永远跳过补标点**——
     * "限流一次，这个视频再也补不上"，而且界面上没有任何迹象。
     */
    it('返回的是原始 cues，不是补了一半的那份', async () => {
      // 第一块补得成、第二块一直限流 → 正是"半成品"的形状
      let seen = 0
      const inner = punctuatingProvider(4)
      const complete = vi.fn(async (req: { user: string }) => {
        if (seen++ === 0) {
          return (inner.complete as unknown as (r: { user: string }) => Promise<string>)(req)
        }
        throw rateLimit(60_000)
      })
      const provider = {
        kind: 'openai-compatible',
        model: 'fake',
        complete,
      } as unknown as LlmProvider
      const { sleep } = fakeSleep()

      const original = cues()
      const r = await punctuateCues(db, () => provider, VIDEO_ID, original, {
        now: NOW,
        chunkSize: 4,
        concurrency: 1,
        sleep,
      })

      expect(r.punctuated).toBe(false)
      // 一个标点都不许漏到返回值里
      expect(r.cues.map((c) => c.text)).toEqual(original.map((c) => c.text))
      expect(r.cues[0].text).not.toContain('.')
    })
  })
})
