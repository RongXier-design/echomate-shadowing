import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { SEG_RULE_VERSION, shadowSignature, DEFAULT_SHADOW_CONFIG } from '@shared/shadow-config'
import type { Cue } from '@shared/types'
import { parseJson3 } from '../../electron/main/services/captions'
import { segment, toTokens } from '../../electron/main/services/segmenter'

/**
 * **R0：换讲话人必断**（v2-M1 §3.1）。
 *
 * YouTube 的 ASR 用 `>>` 标出换人。改之前它原样留在句子中间，一个跟读单元里
 * 会塞着两三个人的话——真实视频 `NQSjGEYAbJE` 的 593 个单元里有 47 个含 `>>`，
 * 其中 42 个卡在句子中间：
 *
 *     "Freddy, >> you want a banana? >> Yeah."
 *     "Yummy. >> All right. >> All right."
 *
 * R0 的实现方式是**先按讲话人把 token 流切成段，R1/R2/R3 只在段内跑**。
 * 所以"不得跨越 R0 边界"是结构上成立的，不是靠在每个合并点加一个 if。
 */

/** 带词级时间的 cue。`>>` 按**实测形态**写：和下一个词同在一个 word token 里 */
function cue(words: string[], startMs = 0, gapMs = 400): Cue {
  return {
    text: words.join(' '),
    startMs,
    endMs: startMs + words.length * gapMs,
    words: words.map((w, i) => ({ text: w, startMs: startMs + i * gapMs })),
  }
}

const texts = (cues: Cue | Cue[]) =>
  segment(Array.isArray(cues) ? cues : [cues], DEFAULT_SHADOW_CONFIG).map((u) => u.text)

describe('R0 · 基本切分', () => {
  it('换人处必断，`>>` 不出现在任何单元里', () => {
    const out = texts(cue(['Hello', 'there.', '>> Hi', 'back.']))
    expect(out).toEqual(['Hello there.', 'Hi back.'])
    expect(out.join(' ')).not.toContain('>>')
  })

  /**
   * 实测形态：`>>` 和后面那个词挤在**同一个 word token** 里、中间一个空格。
   * 两个真实视频 96 个含 `>>` 的 token，100% 是这一种。
   */
  it('实测形态 ">> 词" 能被识别并剥干净', () => {
    const tokens = toTokens([cue(['>> you', 'want', 'a', 'banana?'])])
    expect(tokens.map((t) => t.text)).toEqual(['you', 'want', 'a', 'banana?'])
    expect(tokens[0].speakerChange).toBe(true)
    expect(tokens[1].speakerChange).toBeUndefined()
  })

  it('单独一个 ">>" token 也认（设计时推测的形态，实测没见过，留着兜底）', () => {
    const tokens = toTokens([cue(['>>', 'Hi', 'there.'])])
    expect(tokens.map((t) => t.text)).toEqual(['Hi', 'there.'])
    expect(tokens[0].speakerChange).toBe(true)
  })

  it('同一个人连说两句时不切（没有标记就不是换人）', () => {
    expect(texts(cue(['>> One.', 'Two.', 'Three.']))).toEqual(['One.', 'Two.', 'Three.'])
  })

  it('开头就带 `>>` 时不产生空单元', () => {
    const out = segment([cue(['>> Hello', 'world.'])], DEFAULT_SHADOW_CONFIG)
    expect(out).toHaveLength(1)
    expect(out[0].text).toBe('Hello world.')
    expect(out[0].speakerChange).toBe(true)
  })
})

/**
 * R0 的边界**不得被下游任何一条规则跨越**。
 * 四条下游规则各有一种"把相邻片段粘回去"的能力，逐条钉住。
 */
describe('R0 · 边界不被 R1/R2/R3 跨越', () => {
  it('R1：换人后只有一个词，也不并进上一个人的句子', () => {
    expect(texts(cue(['I', 'went', 'to', 'the', 'store.', '>> Yeah.']))).toEqual([
      'I went to the store.',
      'Yeah.',
    ])
  })

  /**
   * R2 的规则是"句中标点前不足 minClauseWords(5) 个词就不切、与后半句合并"。
   * 如果它看得见上一个讲话人的 token，这里就会把两个人的话合成一句。
   */
  it('R2：换人后以"短句 + 逗号"开头，不与上一个人合并', () => {
    expect(texts(cue(['He', 'said', 'that.', '>> Well,', 'maybe', 'not.']))).toEqual([
      'He said that.',
      'Well, maybe not.',
    ])
  })

  /** R3 在段内递归切最大停顿；它的"两侧不过短"同样够不着别人的段 */
  it('R3：换人后的长段自己切自己，不把上一个人的词算进来', () => {
    const long = Array.from({ length: 40 }, (_, i) => `w${i}`)
    const out = texts(cue(['Short.', `>> ${long[0]}`, ...long.slice(1)]))
    expect(out[0]).toBe('Short.')
    expect(out.slice(1).join(' ')).not.toContain('Short')
  })

  /**
   * 收尾的碎尾巴合并（`mergeStrandedTails`）是最容易漏的一处：
   * 它把过短的最后一个片段并进**前一个**片段。放在段内调用之后，
   * 它够不着上一个讲话人的最后一句。
   */
  it('收尾合并：换人后的碎尾巴不被并进上一个人的话', () => {
    const out = texts(cue(['This', 'is', 'a', 'full', 'sentence', 'here.', '>> ok']))
    expect(out[0]).toBe('This is a full sentence here.')
    expect(out[out.length - 1]).toBe('ok')
  })
})

/**
 * ⚠️ 换人标记**不能跟着非语音一起被丢掉**。
 *
 * `">> [laughter]"` 整条都是非语音、该剔除，但"这里换人了"是真的。
 * 标记要是跟着它一起没了，下一个人的话会被接到上一个人后面，
 * **而且界面上完全看不出来**——这正是最难查的那类问题。
 */
describe('R0 · 换人标记在非语音剔除中要存活', () => {
  it('">> [laughter]" 被剔掉时，换人标记传给下一个说话 token', () => {
    const tokens = toTokens([cue(['>> [laughter]', 'Next', 'speaker', 'here.'])])
    expect(tokens.map((t) => t.text)).toEqual(['Next', 'speaker', 'here.'])
    expect(tokens[0].speakerChange).toBe(true)
  })

  it('整条换人的笑声不产生跟读单元，但后面那句仍单独成段（第 17 条）', () => {
    const out = segment(
      [cue(['Previous', 'speaker', 'talking.']), cue(['>> [laughter]'], 2000), cue(['New', 'one.'], 4000)],
      DEFAULT_SHADOW_CONFIG,
    )
    expect(out.map((u) => u.text)).toEqual(['Previous speaker talking.', 'New one.'])
    expect(out[1].speakerChange).toBe(true)
  })

  it('连着两个非语音也能把标记一路传下去', () => {
    const tokens = toTokens([cue(['>> [music]', '[laughter]', 'Finally', 'words.'])])
    expect(tokens.map((t) => t.text)).toEqual(['Finally', 'words.'])
    expect(tokens[0].speakerChange).toBe(true)
  })

  /** 回归：不带 `>>` 的非语音照旧只是被剔掉，不会凭空产生换人标记 */
  it('普通非语音不会被误判成换人', () => {
    const tokens = toTokens([cue(['Talking', '[laughter]', 'more', 'talking.'])])
    expect(tokens.map((t) => t.text)).toEqual(['Talking', 'more', 'talking.'])
    expect(tokens.every((t) => t.speakerChange === undefined)).toBe(true)
  })
})

/**
 * 兜底：`>>` 出现在 token **中间**。实测 0 次（96 个 token 全是开头），
 * 但别的视频未必。**不拆分、不打换人标记**——没有数据支撑的拆分逻辑
 * 写出来也验证不了，按词数比例估时间戳更是凭空发明。
 * 但 `>>` 绝不能漏到界面上。
 */
describe('R0 · `>>` 在 token 中间的兜底', () => {
  it('从文本里去掉，但不拆分、不当成换人', () => {
    const tokens = toTokens([{ text: 'hello >> world', startMs: 0, endMs: 1000 }])
    expect(tokens).toHaveLength(1)
    expect(tokens[0].text).toBe('hello world')
    expect(tokens[0].speakerChange).toBeUndefined()
  })

  it('整篇文本里一个 `>>` 都不许漏出去', () => {
    const out = texts([{ text: 'a >> b and >> c', startMs: 0, endMs: 2000 }])
    expect(out.join(' ')).not.toContain('>')
  })
})

describe('R0 · 规则版本', () => {
  it('至少升到 v6——不升的话老视频永远读到 `>>` 还在句子里的旧单元', () => {
    expect(Number(SEG_RULE_VERSION.slice(1))).toBeGreaterThanOrEqual(6)
    expect(shadowSignature(DEFAULT_SHADOW_CONFIG).startsWith(`${SEG_RULE_VERSION}:`)).toBe(true)
  })
})

/**
 * 真实数据上的验收指标。改之前：593 个单元里 47 个含 `>>`、42 个卡在句子中间。
 * 这里用那份从真实视频截下来的替身（同样的 `">> 词"` 形态）跑一遍。
 */
describe('R0 · 真实形态的替身', () => {
  const cues = parseJson3(readFileSync('tests/fixtures/speaker-change-en.json3', 'utf8'))

  it('整篇没有一个 `>>` 漏进单元', () => {
    expect(texts(cues).join(' ')).not.toContain('>>')
  })

  it('每一处换人都切开了，而且标在单元上', () => {
    const units = segment(cues, DEFAULT_SHADOW_CONFIG)
    const marked = units.filter((u) => u.speakerChange)
    // 替身里有 4 处 `>>`，其中 ">> [laughter]" 的标记传给了后面那句，
    // 而它后面紧跟的 ">> All right." 自己也带标记 —— 两者合成一处
    expect(marked.length).toBeGreaterThanOrEqual(3)
    expect(marked.every((u) => u.text.length > 0)).toBe(true)
  })

  it('同一说话人的 ≤2 词短句不会被标成换人（对照组）', () => {
    const units = segment(cues, DEFAULT_SHADOW_CONFIG)
    for (const t of ['Wow.', 'Yummy.']) {
      const u = units.find((x) => x.text === t)
      expect(u, `替身里应该有独立的 "${t}"`).toBeDefined()
      expect(u!.speakerChange).toBeUndefined()
    }
  })
})
