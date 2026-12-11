import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { Cue } from '@shared/types'
import { parseJson3 } from '../../electron/main/services/captions'
import { DEFAULT_SEGMENT_OPTIONS, segment, toTokens } from '../../electron/main/services/segmenter'

/**
 * v1 断句规则的验收。**只有这一条路**，不再按 punctuated 分岔。
 *
 *   R1 逢句末必切，但要排除"假句末"（Dr. / e.g. / 3.14 / stanford.edu）
 *   R2 句中标点（, : —）前面超过 minClauseWords 个词才切
 *   R3 剩下仍 ≥ longSpanWords 的片段，切在最大真实停顿处；没有停顿就不切
 *
 * 无标点文本（补标点失败 / 没配 key）由 R3 覆盖，见 ② 那一组。
 */

const { minClauseWords } = DEFAULT_SEGMENT_OPTIONS

/** 带词级时间的 cue；gapMs 是词与词之间的起点间隔 */
function cue(text: string, gapMs = 400): Cue {
  const words = text.split(/\s+/).filter(Boolean)
  return {
    text: words.join(' '),
    startMs: 0,
    endMs: words.length * gapMs,
    words: words.map((w, i) => ({ text: w, startMs: i * gapMs })),
  }
}

/** 在第 pauseAfter 个词之后插入一段额外静音 */
function cueWithPause(text: string, pauseAfter: number, extraMs: number, gapMs = 400): Cue {
  const words = text.split(/\s+/).filter(Boolean)
  const timed: { text: string; startMs: number }[] = []
  let t = 0
  words.forEach((w, i) => {
    timed.push({ text: w, startMs: t })
    t += gapMs + (i === pauseAfter ? extraMs : 0)
  })
  return { text: words.join(' '), startMs: 0, endMs: t, words: timed }
}

/** 没有词级时间的 cue（整行一个 token） */
function lineCue(text: string, durationMs = 20_000): Cue {
  return { text, startMs: 0, endMs: durationMs }
}

const seg = (c: Cue | Cue[], over = {}) =>
  segment(Array.isArray(c) ? c : [c], over).map((u) => u.text)

describe('R1 逢句末必切', () => {
  it('① "Thank you." 独立成句', () => {
    expect(seg(cue('Thank you. I am honored to be here today.'))).toEqual([
      'Thank you.',
      'I am honored to be here today.',
    ])
  })

  it('问号、叹号同样结句', () => {
    expect(seg(cue('So why did I drop out? It started before I was born!'))).toEqual([
      'So why did I drop out?',
      'It started before I was born!',
    ])
  })

  it('分号也当句末（语义上就是一句说完了）', () => {
    expect(seg(cue('I dropped out; it was the best decision.'))).toEqual([
      'I dropped out;',
      'it was the best decision.',
    ])
  })

  it('文本末尾那句不需要后面跟大写词也能收尾', () => {
    expect(seg(cue('This is the end.'))).toEqual(['This is the end.'])
  })
})

describe('R1 假句末不能切', () => {
  /** ② 这一组是 R1 的核心防线 */
  it('② 网址 stanford.edu 中间的点不切', () => {
    // 句末那个点是真的，网址内部的点不是
    expect(seg(cue('Please visit us at stanford.edu. Thanks for coming.'))).toEqual([
      'Please visit us at stanford.edu.',
      'Thanks for coming.',
    ])
  })

  it('② 网址出现在句中时完全不产生切点', () => {
    expect(seg(cue('Go to stanford.edu and then click the link there now.'))).toHaveLength(1)
  })

  it('② 邮箱不切', () => {
    expect(seg(cue('Email me at steve@apple.com and I will reply soon.'))).toHaveLength(1)
  })

  it('② 缩写 e.g. / i.e. 不切', () => {
    expect(seg(cue('Use a real device e.g. iPhone when you test this feature.'))).toHaveLength(1)
    expect(seg(cue('It was cheap i.e. Free for everyone who asked nicely.'))).toHaveLength(1)
  })

  it('② 小数 3.14 不切', () => {
    expect(seg(cue('The value was 3.14 Meters across at the widest point.'))).toHaveLength(1)
    // 词尾就是小数点的形式也要挡住
    expect(seg(cue('It measured exactly 3.14. Then we moved on.'))).toEqual([
      'It measured exactly 3.14.',
      'Then we moved on.',
    ])
  })

  /**
   * 年份/编号后面的点是**真句号**，不能按"数字"一概否掉。
   * 真机上栽过：`…how to learn to code in 2026. Starting off with…`
   * 整句切不开，切出一个 24 词的单元。
   */
  it('年份 2026. 后面是真句号，要切', () => {
    expect(seg(cue('Learning to code is different in 2026. Starting off with the basics.'))).toEqual([
      'Learning to code is different in 2026.',
      'Starting off with the basics.',
    ])
  })

  it('② 称谓缩写 Dr. / Mr. 不切', () => {
    expect(seg(cue('I met Dr. Smith and Mr. Jones at the conference today.'))).toHaveLength(1)
  })

  it('② 国名缩写 U.S. 不切', () => {
    expect(seg(cue('She moved to the U.S. Government office in Washington last year.'))).toHaveLength(1)
  })

  it('② 时间缩写 a.m. / p.m. 不切', () => {
    expect(seg(cue('The meeting starts at 9 a.m. Sharp so please be early.'))).toHaveLength(1)
  })

  it('② 姓名缩写 J. K. 不切', () => {
    expect(seg(cue('The book was written by J. K. Rowling many years ago.'))).toHaveLength(1)
  })

  it('句号后面跟小写词时不算结句（多半是缩写或识别噪声）', () => {
    expect(seg(cue('I went to the store. and then I came back home again.'))).toHaveLength(1)
  })
})

describe('R2 句中标点', () => {
  it('③ "Hi, I\'m Abby" 不在逗号处切', () => {
    // 逗号前只有 1 个词，远不够 minClauseWords
    expect(seg(cue("Hi, I'm Abby and today we are going thrifting downtown."))).toHaveLength(1)
  })

  it('③ 逗号前不足 minClauseWords 时与后半句合并', () => {
    const units = seg(cue('Truth be told, I never graduated from college at all.'))
    // "Truth be told," 只有 3 个词
    expect(units).toHaveLength(1)
    expect(units[0].startsWith('Truth be told,')).toBe(true)
  })

  it('④ 正常长逗号句在逗号处切', () => {
    expect(
      seg(cue('She only relented a few months later, when my parents promised something.')),
    ).toEqual([
      'She only relented a few months later,',
      'when my parents promised something.',
    ])
  })

  /**
   * 真机 review 报出来的那句（原现象：`…I would go to | college…`）。
   * 从 segmenter-breath.test.ts 移过来——那个文件盯的是 v0 的 findBreathPoint，
   * 而那套算法已经整个不存在了。
   */
  it('④ 真机那句切在两个逗号处，不再半句硬切', () => {
    const units = seg(
      cue(
        'She only relented a few Months later, when my parents promised that I would go to ' +
          'college, and she signed the final adoption papers.',
      ),
    )

    expect(units).toEqual([
      'She only relented a few Months later,',
      'when my parents promised that I would go to college,',
      'and she signed the final adoption papers.',
    ])
    // 症状本身：没有任何单元以介词结尾
    for (const u of units) expect(u).not.toMatch(/\bgo to$/)
  })

  it('④ 冒号同样算句中标点', () => {
    expect(seg(cue('There were three things I wanted to say: the first one is this.'))).toEqual([
      'There were three things I wanted to say:',
      'the first one is this.',
    ])
  })

  it('minClauseWords 可调：调到 2 之后短从句也会切开', () => {
    const text = "Hi, I'm Abby and today we are going thrifting downtown."
    expect(seg(cue(text), { minClauseWords: 2 })).toHaveLength(1) // "Hi," 只有 1 个词，仍不切
    // 门槛是"严格大于"：minClauseWords=1 时，2 个词的从句才切得开
    expect(seg(cue('Well okay, I will go with you to the store now.'), { minClauseWords: 1 })).toEqual([
      'Well okay,',
      'I will go with you to the store now.',
    ])
  })
})

describe('R3 超长片段切在最大停顿处', () => {
  /** 造一个 R1/R2 都切不动的长句：没有标点 */
  const longText = Array.from({ length: 36 }, (_, i) => `word${i}`).join(' ')

  it('⑤ 仍 ≥ longSpanWords 且有词级时间时，切在最大停顿处', () => {
    // 第 18 个词后插一段额外停顿（控制在 hardPauseMs 以下，确保验的是 R3 而不是兜底）
    // ——它是全句最大的间隔
    const units = seg(cueWithPause(longText, 17, 600))

    expect(units.length).toBeGreaterThan(1)
    expect(units[0].endsWith('word17')).toBe(true)
    expect(units[1].startsWith('word18')).toBe(true)
  })

  it('⑤ 切点两侧都不会过短', () => {
    // 停顿放在第 2 个词后：左边只有 2 个词，不够 minClauseWords，该被跳过
    const units = seg(cueWithPause(longText, 1, 600))
    for (const u of units) {
      expect(u.split(/\s+/).length).toBeGreaterThanOrEqual(minClauseWords)
    }
  })

  it('⑥ 完全没有词级时间的 30+ 词长句，整句不切', () => {
    // 整行一个 token，没有词级时间 → 没有任何"真实间隔"可用
    const units = seg(lineCue(longText))

    expect(units).toHaveLength(1)
    expect(units[0].split(/\s+/)).toHaveLength(36)
  })

  it('⑥ 词级时间零间隔（编程讲解那类视频）同样整句不切', () => {
    // 间隔 100ms、词长 6 字符 → 估算发音时长把间隔吃光，silenceAfterMs 全为 0
    const units = seg(cue(longText, 100))
    expect(units).toHaveLength(1)
  })

  it('不足 longSpanWords 的片段不受 R3 影响，哪怕里面有大停顿', () => {
    const short = Array.from({ length: 12 }, (_, i) => `w${i}`).join(' ')
    // 停顿控制在 hardPauseMs 以下，否则触发的是"超长静音兜底"而不是 R3
    expect(seg(cueWithPause(short, 5, 600))).toHaveLength(1)
  })

  it('longSpanWords 可调：调低之后更短的片段也会被切', () => {
    const mid = Array.from({ length: 20 }, (_, i) => `w${i}`).join(' ')
    expect(seg(cueWithPause(mid, 9, 600))).toHaveLength(1)
    expect(seg(cueWithPause(mid, 9, 600), { longSpanWords: 15 })).toHaveLength(2)
  })

  it('绝不按词数硬切：没有停顿时再长也整句留着', () => {
    const veryLong = Array.from({ length: 80 }, (_, i) => `word${i}`).join(' ')
    expect(seg(cue(veryLong, 100))).toHaveLength(1)
  })
})

/** 在多个位置插入真实停顿 */
function cueWithPauses(words: string[], pauseAt: number[], extraMs = 800, gapMs = 400): Cue {
  const timed: { text: string; startMs: number }[] = []
  let t = 0
  words.forEach((w, i) => {
    timed.push({ text: w, startMs: t })
    t += gapMs + (pauseAt.includes(i) ? extraMs : 0)
  })
  return { text: words.join(' '), startMs: 0, endMs: t, words: timed }
}

describe('② 无标点文本（补标点失败 / 没配 key）由 R3 切开', () => {
  /**
   * 现在**只有一条路**：没有标点时 R1/R2 一刀都切不出来，
   * 整段直接落到 R3，由真实停顿切成跟读单元。
   * 不再有第二套"停顿 + 词数"算法。
   */
  const words = Array.from({ length: 60 }, (_, i) => `word${i}`)

  it('切成多个基于停顿的单元，而不是一个巨块', () => {
    const units = seg(cueWithPauses(words, [11, 23, 35, 47]))

    expect(units.length).toBeGreaterThan(1)
    // 没有哪一段还长得离谱
    for (const u of units) {
      expect(u.split(/\s+/).length).toBeLessThan(60)
    }
    // 文本一个词不多一个词不少
    expect(units.join(' ').split(/\s+/)).toEqual(words)
  })

  it('切点确实落在插入的停顿处', () => {
    const units = seg(cueWithPauses(words, [29]))
    expect(units[0].endsWith('word29')).toBe(true)
    expect(units[1].startsWith('word30')).toBe(true)
  })

  it('递归切：一刀之后两边仍超长的话继续切', () => {
    const long = Array.from({ length: 120 }, (_, i) => `word${i}`)
    const units = seg(cueWithPauses(long, [19, 39, 59, 79, 99]))

    expect(units.length).toBeGreaterThan(2)
    expect(units.join(' ').split(/\s+/)).toEqual(long)
  })

  it('停顿不够 pauseMs 时不算切点', () => {
    // 只有 300ms 额外间隔 → silenceAfterMs 远低于 pauseMs
    expect(seg(cueWithPauses(words, [29], 300))).toHaveLength(1)
  })
})

describe('③ 非语音标记被剔除', () => {
  const marks = ['[Music]', '[Applause]', '[Laughter]', '♪', '(inaudible)']

  it('标记不出现在任何跟读单元里', () => {
    const units = seg(
      cue('Thank you. [Music] I am honored to be here. [Applause] That is all.'),
    )
    for (const u of units) {
      for (const m of marks) expect(u).not.toContain(m)
      expect(u).not.toMatch(/[[\]♪]/)
    }
  })

  it('它们不计入词数——短句不会因为标记而"变长"', () => {
    // "Yeah. [Applause]" 里只有 1 个真词
    const units = seg(cue('Yeah. [Applause] I think that works out fine.'))
    expect(units.join(' ')).not.toContain('Applause')
  })

  it('♪…♪ 与 (inaudible) 同样剔除', () => {
    const units = seg(cue('♪ La la la ♪ We are back now. (inaudible) Okay then.'))
    expect(units.join(' ')).not.toContain('♪')
    expect(units.join(' ')).not.toContain('inaudible')
  })

  it('>> 换人标记前缀也吃掉', () => {
    expect(seg(cue('>> [Music] Welcome back to the show everyone.')).join(' ')).not.toContain('Music')
  })

  it('整段都是非语音标记时不产生任何单元', () => {
    expect(seg(cue('[Music] [Applause] ♪'))).toHaveLength(0)
  })

  it('剔除之后留下的时间空档变成停顿，正好给 R3 用', () => {
    // 掌声本来就是停顿：丢掉标记后那段时间差成了 silenceAfterMs
    const words = ['one', 'two', 'three', '[Applause]', 'four', 'five', 'six']
    const timed = words.map((w, i) => ({ text: w, startMs: i * 400 }))
    const units = seg({ text: words.join(' '), startMs: 0, endMs: 2800, words: timed })
    expect(units.join(' ')).not.toContain('Applause')
  })
})

describe('v7 人工字幕：行中间的句末和非语音标记也能切', () => {
  /**
   * 按秒数硬切的人工字幕：句号在行中间、行尾是半句话（实测一个 vlog 77% 的行是这样）。
   * 原先整行一个 token，R1 只看得见行尾，切出过 104 个词的单元。
   */
  const chunked: Cue[] = [
    {
      text: "I'm waiting for my turn. Hello guys, happy Sunday and welcome to this weekly vlog. I",
      startMs: 10_000,
      endMs: 17_600,
    },
    { text: 'have such a busy week ahead. Not going to tell you where', startMs: 17_600, endMs: 21_200 },
    { text: 'yet.', startMs: 21_200, endMs: 22_000 },
  ]
  const expected = [
    "I'm waiting for my turn.",
    'Hello guys, happy Sunday and welcome to this weekly vlog.',
    'I have such a busy week ahead.',
    'Not going to tell you where yet.',
  ]

  it('没有 words 的行（库里读回来的样子）在行中间的句号处切开', () => {
    expect(seg(chunked)).toEqual(expected)
  })

  it('words 只有一项、文本是整行（parseJson3 解析出来的样子）结果一样', () => {
    const withWords = chunked.map((c) => ({ ...c, words: [{ text: c.text, startMs: c.startMs }] }))
    expect(seg(withWords)).toEqual(expected)
  })

  it('切点的时间按字符位置估：单元首尾相接、单调、落在原来那一行里', () => {
    const units = segment(chunked)
    expect(units[0].startMs).toBe(10_000)
    for (let i = 1; i < units.length; i++) {
      expect(units[i].startMs).toBeGreaterThan(units[i - 1].startMs)
      expect(units[i].startMs).toBeGreaterThanOrEqual(units[i - 1].endMs)
    }
    // "I'm waiting for my turn." 约占第一行 30% 的字符 → 约 2.3 秒后结束
    expect(units[1].startMs).toBeGreaterThan(11_800)
    expect(units[1].startMs).toBeLessThan(12_800)
  })

  it('行中间的缩写不当句末："by 6 p.m. Happy Sunday" 不切', () => {
    const units = seg(lineCue('Upload the video by 6 p.m. Happy Sunday, guys. I have a busy day.', 6000))
    expect(units).toEqual(['Upload the video by 6 p.m. Happy Sunday, guys.', 'I have a busy day.'])
  })

  it('行尾的缩写同样不当句末（原先拿整行查缩写表，永远查不到）', () => {
    const units = seg([lineCue('We have to upload it by 6 p.m.', 3000), { ...lineCue('Today is busy.', 2000), startMs: 3000, endMs: 5000 }])
    expect(units).toEqual(['We have to upload it by 6 p.m. Today is busy.'])
  })

  it('行内的 [music] 剔掉，不出现在单元里', () => {
    const units = seg([
      { text: 'Feelings [music]', startMs: 114_500, endMs: 115_800 },
      { text: 'hidden deep down.', startMs: 115_800, endMs: 117_600 },
    ])
    expect(units).toEqual(['Feelings hidden deep down.'])
  })

  it('行中间没有句末、没有标记的行原样一个 token（和 v6 逐字相同）', () => {
    const line = 'have such a busy week ahead, but I thought it would be nice'
    expect(toTokens([lineCue(line, 4000)]).map((t) => t.text)).toEqual([line])
  })
})

describe('v7 真实的硬切人工字幕（tests/fixtures/manual-chunked-en.json3，一个 vlog 的前 25 行）', () => {
  const cues = parseJson3(readFileSync(join(import.meta.dirname, '../fixtures/manual-chunked-en.json3'), 'utf8'))
  const units = segment(cues)

  it('第一句是 "I\'m waiting for my turn."，不再是 100 多个词', () => {
    expect(units[0].text).toBe("I'm waiting for my turn.")
  })

  it('没有超长单元（原先最长 104 个词）', () => {
    const longest = Math.max(...units.map((u) => u.text.split(/\s+/).length))
    expect(longest).toBeLessThanOrEqual(35)
  })

  it('没有单元里还留着 [music]', () => {
    expect(units.some((u) => /\[music\]/i.test(u.text))).toBe(false)
  })

  it('时间戳单调、不倒挂', () => {
    for (const u of units) expect(u.endMs).toBeGreaterThanOrEqual(u.startMs)
    for (let i = 1; i < units.length; i++) expect(units[i].startMs).toBeGreaterThanOrEqual(units[i - 1].endMs)
  })
})

describe('v7 不该误伤的两种行尾（另一个人工字幕 vlog 里实测出来的）', () => {
  const lines = (...texts: string[]): Cue[] =>
    texts.map((text, i) => ({ text, startMs: i * 3000, endMs: (i + 1) * 3000 }))

  it('整行以单个字母 + 句点结尾（"OmniBook X."）仍是句末，不当成姓名缩写', () => {
    expect(seg(lines('This is the HP OmniBook X.', 'This is the laptop that I use every day.'))).toEqual([
      'This is the HP OmniBook X.',
      'This is the laptop that I use every day.',
    ])
  })

  it('整行以 "I..." 结尾同样是句末', () => {
    expect(seg(lines('Like I...', 'I am never going back there ever again.'))).toEqual([
      'Like I...',
      'I am never going back there ever again.',
    ])
  })

  it('括号后面紧跟标点的是作者补的话，不剔掉（否则只剩一个孤零零的句点）', () => {
    expect(seg(lines('I had completely forgotten what color [I chose].'))).toEqual([
      'I had completely forgotten what color [I chose].',
    ])
  })
})
