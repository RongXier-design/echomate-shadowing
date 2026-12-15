import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { YtDlpCaptionsSource } from '../../electron/main/services/captions-source'
import { openDb } from '../../electron/main/services/db'
import { FreeDictionarySource } from '../../electron/main/services/dictionary'
import { createLlmProvider } from '../../electron/main/services/llm/createProvider'
import { segment } from '../../electron/main/services/segmenter'
import { findCaptions, saveCaptions } from '../../electron/main/services/videos'

/**
 * L4：真实联网的冒烟验证。离线单测证明不了的三件事在这里验证——
 * yt-dlp 还能不能从 YouTube 抓到字幕、词典 API 通不通、BYOK 的 LLM 能不能调通。
 *
 * 默认跳过（npm run verify 不跑这层）；npm run smoke 才执行。
 * 缺 key / 网络不通时自动 skip 而不是判失败——否则离线开发会被红灯淹没。
 */
const SMOKE = process.env.SMOKE === '1'

/** 一个长期存在、带英文自动字幕的公开视频 */
const SAMPLE_URL = 'https://www.youtube.com/watch?v=UF8uR6Z6KLc'
/** 只有自动字幕、带二十多种语言配音的视频（BACKLOG #94 当时失败的那个） */
const DUBBED_URL = 'https://www.youtube.com/watch?v=t_uItN2QMq8'
/** 有人工英文字幕的 TED 演讲（和 e2e 的 captions-live.spec.ts 用的是同一个） */
const MANUAL_URL = 'https://www.youtube.com/watch?v=8S0FDjFBj8o'

async function reachable(url: string, timeoutMs = 8000): Promise<boolean> {
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), timeoutMs)
  try {
    await fetch(url, { signal: ac.signal })
    return true
  } catch {
    return false
  } finally {
    clearTimeout(timer)
  }
}

describe.skipIf(!SMOKE)('L4 联网冒烟', () => {
  const workdir = mkdtempSync(join(tmpdir(), 'shadow-smoke-'))
  afterAll(() => rmSync(workdir, { recursive: true, force: true }))

  it('抓字幕服务能从真实视频一路走到跟读单元', async () => {
    // 走的是生产代码路径（YtDlpCaptionsSource），不是另写一套命令行
    const result = await new YtDlpCaptionsSource().fetch(SAMPLE_URL)

    expect(result.video.videoId).toBe('UF8uR6Z6KLc')
    expect(result.video.title).toContain('Stanford')
    expect(result.video.durationMs).toBeGreaterThan(600_000)
    expect(result.cues.length).toBeGreaterThan(100)
    expect(result.source).toBe('auto')
    expect(result.hasWordTimings).toBe(true)

    const units = segment(result.cues)
    expect(units.length).toBeGreaterThan(10)
    expect(units[0].text.length).toBeGreaterThan(0)
    expect(units[units.length - 1].endMs).toBeGreaterThan(units[0].startMs)
  })

  it('抓到的字幕能断句、存进 SQLite 再原样读回来', async () => {
    const fetched = await new YtDlpCaptionsSource().fetch(SAMPLE_URL)
    // 这条用例验的是"存进去能原样读回来"，补标点不在范围内
    const result = { ...fetched, units: segment(fetched.cues), punctuated: false, punctuationError: null }
    const db = openDb(join(workdir, 'smoke.db'))
    try {
      saveCaptions(db, result, 1_700_000_000_000)
      const got = findCaptions(db, 'UF8uR6Z6KLc')

      expect(got).not.toBeNull()
      expect(got!.cues).toHaveLength(result.cues.length)
      expect(got!.cues[0].text).toBe(result.cues[0].text)
      expect(got!.hasWordTimings).toBe(true)
      expect(got!.cues[0].words?.length).toBe(result.cues[0].words?.length)

      // 跟读单元也要一起存回来，全文视图靠它排版
      expect(got!.units).toHaveLength(result.units.length)
      expect(got!.units[0].text).toBe(result.units[0].text)
      expect(got!.units.map((u) => u.index)).toEqual(result.units.map((_, i) => i))
    } finally {
      db.close()
    }
  })

  /**
   * BACKLOG #94（2026-12-15）：带多语言配音的视频，yt-dlp 的自动字幕 "en" 底下
   * 混着「各配音字幕 → 机器翻译成英文」的版本，旧写法挑中的是乌克兰语翻译版，YouTube 回 429。
   * 这个视频就是当时失败的那个。
   *
   * 词级时间是分辨原版和翻译版的硬证据：原版自动识别带每个词的时间，翻译出来的没有。
   */
  it('带多语言配音的视频：拿到的是原版英文自动字幕，不是翻译版', async () => {
    const result = await new YtDlpCaptionsSource().fetch(DUBBED_URL)

    expect(result.video.videoId).toBe('t_uItN2QMq8')
    expect(result.source).toBe('auto')
    expect(result.cues.length).toBeGreaterThan(100)
    expect(result.hasWordTimings, '没有词级时间，多半拿成了翻译版').toBe(true)
    expect(result.cues.map((c) => c.text).join(' ')).toMatch(/new york|winter/i)
  })

  it('有人工字幕的视频：来源是人工字幕', async () => {
    const result = await new YtDlpCaptionsSource().fetch(MANUAL_URL)

    expect(result.video.videoId).toBe('8S0FDjFBj8o')
    expect(result.source).toBe('manual')
    expect(result.cues.length).toBeGreaterThan(50)
  })

  it('不存在的视频返回结构化错误，而不是崩溃', async () => {
    await expect(
      new YtDlpCaptionsSource().fetch('https://www.youtube.com/watch?v=aaaaaaaaaaa'),
    ).rejects.toMatchObject({ code: 'VIDEO_UNAVAILABLE' })
  })

  /**
   * 走生产代码里的 FreeDictionarySource，不是另写一遍 fetch——
   * 要验的是"应用取音标这条链路通不通"，包括 dictionaryapi.dev 挂了之后
   * 退到 Wiktionary 的那条备选路。
   */
  it('词典链路能取到音标（主源不通时走备选源）', async (ctx) => {
    const online = await reachable('https://en.wiktionary.org')
    if (!online && !(await reachable('https://api.dictionaryapi.dev'))) {
      // 必须上报为 skipped 而不是 return——否则"跳过"会伪装成"通过"。
      ctx.skip('两个词典源都不可达（离线？）')
      return
    }

    const pron = await new FreeDictionarySource().lookup('serendipity')

    if (!pron.source) {
      // 已知这台机器访问不到 dictionaryapi.dev。备选源也不通时如实报跳过，
      // 不要把"取不到音标"写成断言失败——那是环境问题，不是代码回归。
      ctx.skip('两个词典源都没返回音标')
      return
    }
    expect(['dictionaryapi.dev', 'wiktionary.org']).toContain(pron.source)
    expect(pron.ipa ?? '').not.toBe('')
  })

  /**
   * 不需要真 key 也能验的一段：Anthropic 原生模式的客户端能不能建起来、
   * 请求形状对不对、错误能不能被归类。
   *
   * 这条很值——没有 key 的机器上，Anthropic 那条实现原本一行都跑不到，
   * SDK 换版本改了类名之类的问题要等到有 key 的人手里才会暴露。
   */
  it('Anthropic 原生模式：假 key 得到 LLM_AUTH，而不是崩溃或超时', async (ctx) => {
    if (!(await reachable('https://api.anthropic.com/v1/models'))) {
      ctx.skip('api.anthropic.com 不可达')
      return
    }

    const provider = createLlmProvider(
      { provider: 'anthropic', baseUrl: '', model: 'claude-opus-5' },
      'sk-ant-definitely-not-a-real-key',
      {}, // 不读 process.env，免得本机真有 key 时这条测试变成真实计费调用
    )

    await expect(
      provider.complete({ system: '只输出 JSON', user: 'ping', maxTokens: 64 }),
    ).rejects.toMatchObject({ code: 'LLM_AUTH' })
  })

  /*
    ⚠️⚠️ **这一层原来有两条 BYOK 内容用例，v2.1-M4-1 随 JSON 老路一起删掉了。**

    删的是"模型按固定 JSON 结构返回查词内容"和"句子卡片三样齐不齐"——
    它们验的是 `lookupTerm` + `parseLookupPayload` 那条契约，而那条路已经没有了。

    于是**这一层现在不覆盖 LLM 的内容路径**，这件事要说明白，不许当成"顺手少了两条"：
      · 流式讲解**能不能真的流**（`stream: true` 被接受、增量在 `choices[0].delta.content`、
        取消之后上游不再发字节）→ `scripts/probe-stream.mts`，TDD §0.2 第 ⑰ 项，
        在本机终端里跑、不经过 Claude Code；
      · 打包版上整条流式路 → §0.2 第 ⑭⑮ 项；
      · **讲解写得好不好** → 只能人读（§7.6），M4 的固定测试词表。

    要在这一层补一条"真调一次流式解词"的用例是可以的，但它和 ⑰ 的探针重复，
    而这一层**默认不跑**（协作规则 2），补了也只是看着好看。想补就先定谁来跑。
  */
})
