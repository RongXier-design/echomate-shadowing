/**
 * 字幕遮盖的纯函数（v2-M2 §4B.2）。
 *
 * 整个遮盖只作用在**显示层**：这里的输入是一句话的文本，输出是
 * "这一句里哪几个词该盖住"。`unit.text` 一个字节都不改——它同时是
 * 断句词数、查词上下文和生词本 context 的来源，掺进去三处都会错、
 * 而且**都不报错**（和 M1 的 `>>` 是同一条教训，见 TDD §3.8 ③）。
 *
 * 放在 shared/ 里是为了能脱离 React 单测："遮的永远是同一批词、难词优先、
 * 比例调大时只增不减"这些性质靠点界面是验不扎实的。
 */
import { wordDifficulty } from './word-difficulty'

/** 文本切出来的一段：要么是一个词核，要么是词与词之间的东西 */
export interface Segment {
  text: string
  /** 词核在这一句里的序号（从 0 数）；非词（空白、标点）为 -1 */
  wordIndex: number
}

/**
 * **词核**：字母 / 数字，中间可以夹撇号或连字符。
 *
 * 刻意不把两端的标点算进来——§4B.2 要求"按单词遮，标点保留"，
 * 这样 `"don't,"` 只遮 `don't`、逗号露在外面，句子结构还看得出来。
 * 中间的连接符必须认，否则 `don't` 会被切成 `don` + `t` 两个词，
 * 遮一个露一个，看起来像乱码而不是挖空。
 *
 * 已知边界：`3.14` 会被切成 `3` 和 `14`（句点不在连接符里——放进去的话
 * `end. Next` 就连成一个词了）。数字极少是跟读的难点，按这个来。
 */
const WORD = /[\p{L}\p{N}]+(?:['’\-][\p{L}\p{N}]+)*/gu

/**
 * 把一句话切成"词核 / 非词"交替的片段，顺序和原文一致。
 *
 * 保证 `segments.map(s => s.text).join('') === text`——渲染层直接按这个
 * 铺出去，不会丢字也不会多字（有单测钉着）。
 */
export function splitWords(text: string): Segment[] {
  const out: Segment[] = []
  let last = 0
  let wordIndex = 0

  // 每次调用都从头匹配：WORD 带 /g，lastIndex 是有状态的
  WORD.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = WORD.exec(text)) !== null) {
    if (m.index > last) out.push({ text: text.slice(last, m.index), wordIndex: -1 })
    out.push({ text: m[0], wordIndex: wordIndex++ })
    last = m.index + m[0].length
  }
  if (last < text.length) out.push({ text: text.slice(last), wordIndex: -1 })

  return out
}

/** 这一句有几个词核 */
export function countWords(text: string): number {
  WORD.lastIndex = 0
  return text.match(WORD)?.length ?? 0
}

/**
 * 字符串 → 确定性的 32 位哈希（FNV-1a）。只用来在**一样难**的词之间定先后。
 *
 * 不用 `Math.random()`，也不用任何"这一次选择"的种子：用户的原话是
 * 「点击字幕遮盖会一直变换遮盖的词，我希望永远遮盖的是相同的词」（v2.2）。
 * 所以能进哈希的只有视频自己的东西——哪个视频、第几句、第几个词。
 */
function hash32(key: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return h >>> 0
}

const NONE: ReadonlySet<number> = new Set()

/**
 * 这一句的词按"先遮谁"排好的序号（v2.2）。**和比例无关**——这是整套规则的支点：
 * 比例只决定从这个队伍的前面取几个，所以比例调大时，原来被遮的词一定还被遮。
 *
 * 排序依据：难的在前（`wordDifficulty`：功能词 < 常用词 < 其余，同档里长的在前）。
 * 于是 the / of / to 这类功能词永远排在最后，只要比例还容得下别的词就轮不到它们。
 * 一样难的词之间按 (视频, 句号, 词序号) 的哈希定序——不按出现顺序，
 * 否则整篇每一句露出来的都是句尾那几个词，位置本身成了提示。
 */
export function maskOrder(text: string, videoKey: string, sentenceIndex: number): number[] {
  const words = splitWords(text).filter((s) => s.wordIndex >= 0)
  const ranked = words.map((w) => ({
    index: w.wordIndex,
    difficulty: wordDifficulty(w.text),
    tie: hash32(`${videoKey}\u0000${sentenceIndex}\u0000${w.wordIndex}`),
  }))
  // 最后那个 a.index - b.index 是为了结果**绝对**确定，
  // 不依赖 Array.prototype.sort 在等值时的稳定性细节
  ranked.sort((a, b) => b.difficulty - a.difficulty || a.tie - b.tie || a.index - b.index)
  return ranked.map((r) => r.index)
}

/**
 * 这一句里哪几个词该遮。纯函数：同一个视频、同一句、同一个比例，永远是同一批词。
 *
 * 没有"种子"这个参数——开关遮盖、切模式、重播、重新打开视频、重启应用，
 * 入参都不变，结果也就不变。
 *
 * **按句取整，不是每个词独立判断。** `k = round(词数 × 比例)`，取 `maskOrder` 的前 k 个，
 * 于是每句**恰好**是说好的个数：1 词→1、2 词→1、3 词→2、4 词→2、5 词→3。
 * **只有一个词的句子在 50% 时也遮**（2026-10-10 定）：这类句子多半是附和
 * （`Yeah.` `Wow.`，M1 实测 658 个单元里 82 个 ≤2 词），不遮的话满屏色块里
 * 会规律地露出一串单词短句，读起来像提示而不像练习；而 `k ≥ 1` 也保证
 * **每一句都至少有一个洞**，行与行的难度才一致。
 * 所以功能词是"比例允许时不遮"：一句话全是功能词时，该遮几个还是遮几个。
 */
export function maskedWordIndices(
  text: string,
  ratio: number,
  videoKey: string,
  sentenceIndex: number,
): ReadonlySet<number> {
  const wordCount = countWords(text)
  if (wordCount <= 0) return NONE

  const r = Math.max(0, Math.min(100, ratio)) / 100
  const k = Math.round(wordCount * r)
  if (k <= 0) return NONE
  if (k >= wordCount) return new Set(Array.from({ length: wordCount }, (_, i) => i))

  return new Set(maskOrder(text, videoKey, sentenceIndex).slice(0, k))
}
