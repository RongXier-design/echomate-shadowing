import { describe, expect, it } from 'vitest'
import { countWords, maskOrder, maskedWordIndices, splitWords } from '@shared/mask'
import { difficultyTier, wordDifficulty } from '@shared/word-difficulty'
import { DEFAULT_MASK_CONFIG, MASK_RATIOS, sanitizeMaskConfig } from '@shared/mask-config'
import type { ShadowUnit } from '@shared/types'

const VIDEO = 'H14bBuluwB8'

/** 这一句被遮住的那几个词的原文，按原文顺序 */
function maskedWords(text: string, ratio: number, sentenceIndex = 0, videoKey = VIDEO): string[] {
  const picked = maskedWordIndices(text, ratio, videoKey, sentenceIndex)
  return splitWords(text)
    .filter((s) => s.wordIndex >= 0 && picked.has(s.wordIndex))
    .map((s) => s.text)
}

describe('splitWords 分词', () => {
  /** 最要紧的一条：铺出去的片段拼回来必须和原文逐字相同，不丢不多 */
  it('片段拼起来等于原文', () => {
    for (const text of [
      "Truth be told, I never graduated.",
      '  leading and trailing  ',
      '>> not here anyway',
      '',
      '…',
      "Don't — well-known, isn't it? (Yes.)",
    ]) {
      expect(splitWords(text).map((s) => s.text).join('')).toBe(text)
    }
  })

  it("标点不算进词里：don't, 只有 don't 是词，逗号单独一段", () => {
    const segs = splitWords("don't,")
    expect(segs.filter((s) => s.wordIndex >= 0).map((s) => s.text)).toEqual(["don't"])
    expect(segs.filter((s) => s.wordIndex < 0).map((s) => s.text)).toEqual([','])
  })

  it('撇号和连字符在词中间时不切开', () => {
    expect(splitWords("well-known rock'n'roll").filter((s) => s.wordIndex >= 0).map((s) => s.text))
      .toEqual(['well-known', "rock'n'roll"])
  })

  it('两端的引号括号破折号都不算词的一部分', () => {
    const words = splitWords('“(hello)” — world!').filter((s) => s.wordIndex >= 0)
    expect(words.map((s) => s.text)).toEqual(['hello', 'world'])
  })

  it('词序号从 0 连续编号', () => {
    const words = splitWords('one, two. three').filter((s) => s.wordIndex >= 0)
    expect(words.map((s) => s.wordIndex)).toEqual([0, 1, 2])
  })

  it('空句和纯标点句不崩，词数为 0', () => {
    expect(countWords('')).toBe(0)
    expect(countWords('  ')).toBe(0)
    expect(countWords('… — ,')).toBe(0)
    expect(splitWords('')).toEqual([])
  })

  /** 带 /g 的正则 lastIndex 是有状态的，连着调两次必须给一样的结果 */
  it('连续调用不受上一次匹配位置影响', () => {
    const a = splitWords('one two three')
    const b = splitWords('one two three')
    expect(b).toEqual(a)
    expect(countWords('one two three')).toBe(3)
    expect(countWords('one two three')).toBe(3)
  })

  /** 已知边界，写下来免得以后当成 bug 查半天 */
  it('3.14 会被切成两个词（句点不是连接符，否则 "end. Next" 会连起来）', () => {
    expect(splitWords('3.14').filter((s) => s.wordIndex >= 0).map((s) => s.text)).toEqual([
      '3',
      '14',
    ])
  })
})

describe('wordDifficulty 难不难', () => {
  it('功能词是最低一档：冠词、代词、介词、助动词、语气词', () => {
    for (const w of ['the', 'a', 'of', 'to', 'I', 'you', 'is', 'would', 'and', 'Yeah', 'THE']) {
      expect(difficultyTier(w), w).toBe(0)
    }
  })

  it("缩写跟着前半截走：don't / I'm / it's 是功能词，弯撇号也认", () => {
    for (const w of ["don't", "I'm", "it's", "they've", "wouldn't", 'don’t', 'we’ll']) {
      expect(difficultyTier(w), w).toBe(0)
    }
  })

  it('常用实词是中间一档，变形也认（walked / stories / stopped / bigger）', () => {
    for (const w of ['people', 'think', 'good', 'walked', 'stories', 'stopped', 'bigger', 'making', "friend's", '2005']) {
      expect(difficultyTier(w), w).toBe(1)
    }
  })

  it('不在两张表里的词是难词', () => {
    for (const w of ['grit', 'perseverance', 'graduated', 'calligraphy', 'well-known']) {
      expect(difficultyTier(w), w).toBe(2)
    }
  })

  it('档位压过长度：短的难词也比长的常用词难', () => {
    expect(wordDifficulty('grit')).toBeGreaterThan(wordDifficulty('everything'))
    expect(wordDifficulty('people')).toBeGreaterThan(wordDifficulty('themselves'))
  })

  it('同一档里字母多的更难；连字符和撇号不算字母', () => {
    expect(wordDifficulty('perseverance')).toBeGreaterThan(wordDifficulty('grit'))
    expect(wordDifficulty('co-op')).toBe(wordDifficulty('coop'))
  })
})

describe('maskedWordIndices 遮哪几个', () => {
  const TEXT = 'The psychologist explained that perseverance matters more than talent'
  /** 档位全一样的一句：只剩哈希在定序 */
  const FLAT = 'w0 w1 w2 w3 w4 w5 w6 w7'

  /** 用户的原话：「我希望永远遮盖的是相同的词」 */
  it('同一个视频、同一句、同一个比例，结果永远一样', () => {
    const a = maskedWords(TEXT, 50)
    for (let i = 0; i < 20; i++) expect(maskedWords(TEXT, 50)).toEqual(a)
    const b = maskedWords(FLAT, 50)
    for (let i = 0; i < 20; i++) expect(maskedWords(FLAT, 50)).toEqual(b)
  })

  /**
   * 「切换开关前后不变」：函数的入参里根本没有"第几次选择"——
   * 中间穿插别的比例、别的句子、别的视频，回来还是那一批。
   */
  it('中间算过别的比例、别的视频，再回来还是同一批词', () => {
    const before = maskedWords(TEXT, 50)
    maskedWords(TEXT, 100)
    maskedWords(TEXT, 0)
    maskedWords(FLAT, 50, 3, 'another-video')
    expect(maskedWords(TEXT, 50)).toEqual(before)
  })

  it('难词优先：一半的名额先给不常见的词', () => {
    // 9 个词遮 5 个：5 个难词正好全进，功能词和常用词都露着
    expect(maskedWords(TEXT, 50)).toEqual([
      'psychologist',
      'explained',
      'perseverance',
      'matters',
      'talent',
    ])
  })

  it('功能词在比例允许时不遮', () => {
    // 7 个词遮 4 个，实词正好 4 个：the / in 一个都轮不到
    const text = 'The kids in the village practiced calligraphy'
    expect(maskedWords(text, 50)).toEqual(['kids', 'village', 'practiced', 'calligraphy'])
    // 换个视频、换一句也一样：功能词排在最后不是哈希碰巧
    for (let v = 0; v < 10; v++) {
      expect(maskedWords(text, 50, v, `video-${v}`).filter((w) => difficultyTier(w) === 0)).toEqual([])
    }
  })

  it('名额比实词多时才轮到功能词，而且实词一个不落', () => {
    // 12 个词遮 6 个，实词只有 5 个
    const masked = maskedWords('I want to be the kind of person that people believe in', 50)
    expect(masked).toHaveLength(6)
    expect(masked).toEqual(expect.arrayContaining(['want', 'kind', 'person', 'people', 'believe']))
  })

  it('名额比难词少时，留下的是更长的难词', () => {
    // 4 个词遮 2 个，3 个难词里取最长的两个
    expect(maskedWords('grit beats extraordinary intelligence', 50)).toEqual([
      'extraordinary',
      'intelligence',
    ])
  })

  it('全是功能词的句子，该遮几个还是遮几个', () => {
    expect(maskedWords('It is what it is', 50)).toHaveLength(3)
  })

  /** 比例调大时，原来被遮的词仍然被遮 */
  it('换比例是单调的：小比例遮的词是大比例的子集', () => {
    const texts = [TEXT, FLAT, 'Yeah.', 'I want to be the kind of person that people believe in', 'one two']
    for (const text of texts) {
      let prev = new Set<number>()
      for (let ratio = 0; ratio <= 100; ratio += 5) {
        const cur = maskedWordIndices(text, ratio, VIDEO, 2)
        for (const i of prev) expect(cur.has(i), `${text} @${ratio}% 丢了第 ${i} 个词`).toBe(true)
        expect(cur.size).toBeGreaterThanOrEqual(prev.size)
        prev = new Set(cur)
      }
    }
  })

  it('maskOrder 和比例无关，遮的就是它的前 k 个', () => {
    const order = maskOrder(TEXT, VIDEO, 0)
    expect([...order].sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8])
    expect([...maskedWordIndices(TEXT, 50, VIDEO, 0)].sort()).toEqual(order.slice(0, 5).sort())
  })

  it('一样难的词之间，不同的句子挖的位置不同（整篇不会每句都挖同样的位置）', () => {
    const patterns = Array.from({ length: 10 }, (_, s) => maskedWords(FLAT, 50, s).join('|'))
    expect(new Set(patterns).size).toBeGreaterThan(1)
  })

  it('一样难的词之间，不同的视频挖的位置不同', () => {
    const patterns = Array.from({ length: 10 }, (_, v) => maskedWords(FLAT, 50, 0, `video-${v}`).join('|'))
    expect(new Set(patterns).size).toBeGreaterThan(1)
  })

  it('100% 时每个词都遮', () => {
    expect(maskedWords(TEXT, 100)).toEqual(TEXT.split(' '))
  })

  it('50% 时每句恰好 round(词数 / 2) 个', () => {
    for (let n = 1; n <= 12; n++) {
      const text = Array.from({ length: n }, (_, i) => `w${i}`).join(' ')
      expect(maskedWords(text, 50), `${n} 个词`).toHaveLength(Math.round(n / 2))
    }
  })

  /**
   * 2026-10-10 定：只有一个词的句子在 50% 时**也遮**。
   * 这类句子多半是附和（`Yeah.` `Wow.`）；不遮的话满屏色块里会规律地
   * 露出一串单词短句，读起来像提示而不像练习。
   */
  it('只有一个词的句子，50% 时也遮', () => {
    expect(maskedWords('Yeah.', 50)).toEqual(['Yeah'])
  })

  it('没有词的句子一个都不遮，也不崩', () => {
    expect(maskedWordIndices('', 100, VIDEO, 0).size).toBe(0)
    expect(maskedWords('… —', 100)).toEqual([])
  })

  /** §4B.2：按单词遮，标点保留 */
  it('遮的永远是词核，标点一个都不在里面', () => {
    const text = "Truth be told, I never graduated. (Really!)"
    for (const ratio of MASK_RATIOS) {
      for (const w of maskedWords(text, ratio)) {
        expect(w, `"${w}" 里混进了标点`).toMatch(/^[\p{L}\p{N}]+(?:['’-][\p{L}\p{N}]+)*$/u)
      }
    }
  })

  it('比例越界时按 0~100 钳住，不抛', () => {
    expect(maskedWordIndices('a b c d', -50, VIDEO, 0).size).toBe(0)
    expect(maskedWordIndices('a b c d', 500, VIDEO, 0).size).toBe(4)
  })
})

/**
 * §4B.6：**遮盖不能改 `unit.text`**。
 *
 * 那段文本同时是断句词数、查词上下文和生词本 context 的来源，
 * 掺进去三处都会错、而且都不报错（M1 的 `>>` 已经踩过一次）。
 */
describe('遮盖不改 unit.text', () => {
  it('跑完整篇遮盖之后，units 逐字不变', () => {
    const units: ShadowUnit[] = [
      { index: 0, text: "Truth be told, I never graduated.", startMs: 0, endMs: 1000 },
      { index: 1, text: 'Wow.', startMs: 1000, endMs: 1500, speakerChange: true },
    ]
    const before = JSON.parse(JSON.stringify(units))

    for (const [i, u] of units.entries()) {
      maskedWordIndices(u.text, 50, 'vid', i)
      splitWords(u.text)
    }

    expect(units).toEqual(before)
  })
})

describe('sanitizeMaskConfig', () => {
  it('什么都没存过时回默认：不遮盖 / 100%', () => {
    expect(sanitizeMaskConfig({})).toEqual({ mode: 'none', ratio: 100 })
    expect(DEFAULT_MASK_CONFIG).toEqual({ mode: 'none', ratio: 100 })
  })

  it('三种模式都认', () => {
    for (const mode of ['none', 'all', 'reveal'] as const) {
      expect(sanitizeMaskConfig({ mode }).mode).toBe(mode)
    }
  })

  it('认识的两档比例原样留下，数字字符串也认（库里存的是文本）', () => {
    expect(sanitizeMaskConfig({ ratio: 50 }).ratio).toBe(50)
    expect(sanitizeMaskConfig({ ratio: '50' }).ratio).toBe(50)
    expect(sanitizeMaskConfig({ ratio: '100' }).ratio).toBe(100)
  })

  /**
   * ⚠️ `Number(null)` 和 `Number('')` 都是 0，而 0 是个有限数。
   * 直接 Number() 的话"这个键从没存过"会被当成"用户选了 0%"。
   */
  it('null / undefined / 空串一律回默认，不会变成 0', () => {
    for (const ratio of [null, undefined, '']) {
      expect(sanitizeMaskConfig({ ratio }).ratio).toBe(100)
    }
  })

  it('脏值和没见过的档位回默认，不吸附到最接近的一档', () => {
    for (const ratio of ['abc', Number.NaN, -1, 0, 37, 75, 1e9]) {
      expect(sanitizeMaskConfig({ ratio }).ratio).toBe(100)
    }
    for (const mode of ['', 'hidden', 42, null, undefined]) {
      expect(sanitizeMaskConfig({ mode }).mode).toBe('none')
    }
  })

  it('模式脏了也不影响比例，反过来也一样', () => {
    expect(sanitizeMaskConfig({ mode: 'nope', ratio: 50 })).toEqual({ mode: 'none', ratio: 50 })
    expect(sanitizeMaskConfig({ mode: 'all', ratio: 'nope' })).toEqual({ mode: 'all', ratio: 100 })
  })
})
