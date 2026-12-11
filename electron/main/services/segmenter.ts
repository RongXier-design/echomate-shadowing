import type { Cue, ShadowUnit } from '@shared/types'

/**
 * v0 规则断句（TDD §7.2）。
 * 接口刻意保持为 (cues, options) => ShadowUnit[]，
 * 之后换成 wtpsplit/SaT ONNX 实现时对外契约不变。
 */

export interface SegmentOptions {
  /**
   * R3：多大的词间静音才**算得上一个停顿**。低于它的间隔不当切点。
   *
   * 这就是设置页那个「断句停顿」滑块——它是 R1/R2/R3 里唯一还由用户调的量。
   * 没有这道门槛的话，R3 会在"全段最大"的那个 20ms 间隔上切一刀，
   * 而 20ms 根本不是停顿，切出来的是随机边界。
   */
  pauseMs: number
  /**
   * R1：句末标点切出来的句子低于这么多词时，**仍然独立成句**。
   * 这个值只用来判断"一个片段算不算太短"（R3 两侧、以及收尾的碎尾巴合并）。
   */
  minWords: number
  /**
   * R2：句中标点（`, : —`）前面不足这么多词时**不切**，与后半句合并。
   * "Hi, I'm Abby" 里逗号前只有 1 个词，切了就是个碎片。
   */
  minClauseWords: number
  /**
   * R3：片段长到这个程度就递归地在最大停顿处切开。
   * 定得高是故意的——宁可留一个长单元，也不为了"看起来整齐"去切词组中间。
   */
  longSpanWords: number
}

export const DEFAULT_SEGMENT_OPTIONS: SegmentOptions = {
  pauseMs: 500,
  minWords: 3,
  minClauseWords: 5,
  longSpanWords: 30,
}

/**
 * 估算一个词的发音时长，用来推断词与词之间的静音。
 *
 * 为什么要估：YouTube 自动字幕的 cue 是**滚动窗口**，cue.endMs 往往远远
 * 越过它自己最后一个词（实测 341 个 cue 里有 331 对彼此重叠）。直接用
 * cue.endMs 当词的结束时间，算出来的"间隔"在 cue 内恒为 0、在 cue 边界为负，
 * 停顿规则永远不触发——所有句子都会落到 maxWords 上被硬切。
 */
const MS_PER_CHAR = 70
const MIN_WORD_MS = 120
const MAX_WORD_MS = 700
/**
 * 单元末尾在最后一个词讲完之后多留一点，别把尾音切掉。
 * 但**不能**一直留到下一个词开始——句末常跟着好几秒静音，
 * 留进去会让单元时长虚高，跟读时读完最后一个词还要干等静音结束才暂停。
 */
const END_PAD_MS = 250

function spokenMs(text: string): number {
  const words = text.trim().split(/\s+/).filter(Boolean).length || 1
  // 上限按词数放大：整行字幕（人工字幕的一个 token）本来就该比一个单词长
  return Math.min(MAX_WORD_MS * words, Math.max(MIN_WORD_MS, text.trim().length * MS_PER_CHAR))
}

/**
 * 换讲话人标记（R0，v2-M1 §3.1）。YouTube 的 ASR 用 `>>` 标出换人。
 *
 * **实测形态只有一种**（两个真实视频、96 个含 `>>` 的 word token，100% 命中）：
 * `>>` 和后面那个词挤在**同一个 word token** 里、中间一个空格——`">> you"`。
 * 单独的 `">>"`、紧贴的 `">>you"` 一个都没有；`>>` 也 100% 在 cue 开头、
 * 从不出现在 cue 中间、一条里从不出现两次。
 *
 * 设计阶段推测的"单独一个 token"和"`>>That's` 紧贴"都不是真的——
 * 只看 cue 文本看不出来，得查词级时间。下面三条分支按**实测**排序：
 * 第一条是唯一跑得到的，后两条是兜底。
 */
const SPEAKER_CHANGE = /^>>\s*/

export interface Token {
  text: string
  startMs: number
  /** 已钳制：不会越过下一个 token 的起点 */
  endMs: number
  /** 到下一个 token 之间的静音估计（>= 0）；最后一个 token 为 0 */
  silenceAfterMs: number
  /**
   * 这个 token 含几个词。
   * 有词级时间时恒为 1；没有时一个 token 是一整行字幕，可能十几个词——
   * 用 token 数当词数会让 maxWords 对人工字幕完全失效（实测单元长到 34 个词）。
   */
  words: number
  /**
   * 这个 token 是**新讲话人**说的第一个词（R0，v2-M1）。
   *
   * 标记挂在"换人之后的第一个**说话** token"上，而不是挂在 `>>` 自己身上——
   * 因为 `>>` 经常后面就跟着一个非语音标记（`">> [laughter]"`），
   * 那整条会被 `stripNonSpeech` 剔掉。标记要是跟着它一起没了，
   * 下一个人的话就会被接到上一个人后面，**而且界面上完全看不出来**。
   */
  speakerChange?: boolean
}

/**
 * 非语音字幕标记：`[Music]` `[Applause]` `(Laughter)` `♪…♪` `(inaudible)` 之类。
 *
 * 它们**不是话**，没法跟读。留着有两个害处：
 *   · 会变成跟读单元里的词，用户对着 "[Music]" 张嘴；
 *   · 会把单元时长撑得很长——实测片尾那句 "[Applause] [Music]" 占了 18.8 秒。
 *
 * 丢掉之后留下的时间空档会自然变成一个停顿，而掌声、音乐本来就是停顿，
 * 所以 R3 在那里切一刀恰好是对的。
 *
 * 也吃掉 YouTube 自动字幕里的 `>>`（换人说话的标记）前缀。
 */
const NON_SPEECH_ONE = /^(?:>>\s*)?(?:[[(][^\])]*[\])]|♪[^♪]*♪|♪+)$/
/** 跨多个 token 的形式：`[` `clears` `throat` `]` */
const NON_SPEECH_OPEN = /^(?:>>\s*)?[[(♪]/
const NON_SPEECH_CLOSE = /[\])♪]$/

interface RawToken {
  text: string
  startMs: number
  rawEndMs: number
  /** 这个 token 之前有换讲话人标记（R0） */
  speakerChange?: boolean
}

/**
 * 把 `>>` 从 token 文本里剥掉，并记下"下一个说话的人换了"（R0，v2-M1 §3.3）。
 *
 * 必须跑在 `stripNonSpeech` **之前**：`">> [laughter]"` 这种整条都是非语音的，
 * 剥完 `>>` 剩下 `[laughter]` 正好能被非语音那一步认出来并剔除，
 * 而换人这件事已经先记在它身上、不会跟着一起丢（后续由 stripNonSpeech 往后传）。
 */
function markSpeakerChange(raw: RawToken[]): RawToken[] {
  return raw.map((tok) => {
    const t = tok.text.trim()

    // ① 实测唯一会发生的形态：">> you" / ">> [laughter]"
    if (SPEAKER_CHANGE.test(t)) {
      return { ...tok, text: t.replace(SPEAKER_CHANGE, ''), speakerChange: true }
    }

    /**
     * ② 兜底：`>>` 出现在 token **中间**（实测 0 次，但别的视频未必）。
     *
     * **不拆分、不打换人标记**——没有数据支撑的拆分逻辑写出来也验证不了，
     * 按词数比例估时间戳更是凭空发明。但 `>>` 绝不能漏到界面上，
     * 所以至少把它从文本里去掉。
     */
    if (t.includes('>>')) {
      return { ...tok, text: t.replace(/>>/g, ' ').replace(/\s+/g, ' ').trim() }
    }

    return tok
  })
}

/**
 * 把非语音标记整段剔除（含跨 token 的）。
 *
 * ⚠️ 被剔除的 token 如果带着换人标记，**标记要往后传**给下一个幸存的 token。
 * `">> [laughter]"` 就是这种：整条是非语音、该剔掉，但"这里换人了"是真的，
 * 丢了它下一个人的话就会被接到上一个人后面。
 */
export function stripNonSpeech(raw: RawToken[]): RawToken[] {
  const out: RawToken[] = []
  let inMarker = false
  /** 被剔掉的 token 留下的换人标记，等着交给下一个幸存者 */
  let pendingSpeakerChange = false

  for (const tok of raw) {
    const t = tok.text.trim()

    const drop = () => {
      pendingSpeakerChange ||= tok.speakerChange === true
    }

    /**
     * 空 token 也要交接标记，不能直接 continue。
     *
     * 单独成 token 的 `">>"` 剥完就是空字符串——这一条最初写成了
     * `if (!t) continue`，于是换人标记在这里**无声蒸发**，
     * 下一个人的话被接到上一个人后面。和非语音那条是同一类坑，
     * 只是走的另一个出口。
     */
    if (!t) {
      drop()
      continue
    }

    if (inMarker) {
      if (NON_SPEECH_CLOSE.test(t)) inMarker = false
      drop()
      continue
    }
    if (NON_SPEECH_ONE.test(t)) {
      drop()
      continue
    }
    if (NON_SPEECH_OPEN.test(t)) {
      // 开了括号但这个 token 自己没闭合 → 后面几个 token 一起吞掉
      inMarker = !NON_SPEECH_CLOSE.test(t)
      drop()
      continue
    }

    out.push(pendingSpeakerChange ? { ...tok, speakerChange: true } : tok)
    pendingSpeakerChange = false
  }

  return out
}

/**
 * 一行字幕里的"词"：非语音标记（`[music]`、`(laughs)`、`♪ … ♪`）整个算一个，
 * 它们中间可能有空格，不能按空白拆开。
 *
 * 括号后面紧跟着的标点（`[I chose].`）一起吃进来：那样它就不是一个干净的标记，
 * 不会被剔掉。人工字幕里这种多半是作者补的一句话，剔掉的话只剩一个孤零零的句点。
 */
const LINE_WORD = /\[[^\]]*\][.,!?;:…"']*|\([^)]*\)[.,!?;:…"']*|♪[^♪]*♪|\S+/g

/**
 * 没有词级时间的一行字幕，在**行中间**的句末和非语音标记处拆成几段（v7）。
 *
 * 为什么要拆：人工字幕没有词级时间，原先整行是一个 token，R1 只看得见行尾。
 * 有的人工字幕是一句一行，那没问题；但也有**按秒数硬切**的（实测一个 vlog：
 * 每行 4～5 秒、77% 的行中间有句号、行尾几乎都是半句话），
 * 于是 R1 一刀都切不出来，R3 又因为行与行首尾相接、没有停顿而切不动，
 * 结果是 100 多个词一个单元。
 *
 * 怎么拆：
 *   · 句末——和 R1 是**同一个判断**（`endsSentenceText`），排除 `p.m.`、`Dr.` 这类假句末；
 *   · 非语音标记——单独成一段，交给 `stripNonSpeech` 剔掉，它占的时间自然变成停顿。
 * 每段的起点时间按它在这一行里的**字符位置**等比例估算。这是估的，
 * 所以只在要切的地方估：行中间没有句末、没有标记的行原样一个 token，和以前逐字相同。
 *
 * 人工字幕的 cue 有两种样子，都走这里：没有 `words`（库里读回来的），
 * 或者 `words` 只有一项、文本是整行（parseJson3 刚解析出来的）。
 */
function splitLine(text: string, startMs: number, endMs: number): RawToken[] {
  const whole: RawToken = { text, startMs, rawEndMs: endMs }
  const words = [...text.matchAll(LINE_WORD)].map((m) => ({ text: m[0], offset: m.index ?? 0 }))
  if (words.length < 2) return [whole]

  const isMarker = (w: string) => NON_SPEECH_ONE.test(w)
  const pieces: { words: string[]; offset: number }[] = [{ words: [words[0].text], offset: words[0].offset }]
  for (let i = 1; i < words.length; i++) {
    const prev = words[i - 1].text
    const cur = words[i]
    const boundary = isMarker(prev) || isMarker(cur.text) || endsSentenceText(prev, cur.text)
    if (boundary) pieces.push({ words: [cur.text], offset: cur.offset })
    else pieces[pieces.length - 1].words.push(cur.text)
  }
  if (pieces.length === 1) return [whole]

  const span = endMs - startMs
  const len = text.length || 1
  const startOf = (offset: number) => startMs + Math.round((span * offset) / len)
  return pieces.map((p, i) => ({
    text: p.words.join(' '),
    startMs: startOf(p.offset),
    rawEndMs: i + 1 < pieces.length ? startOf(pieces[i + 1].offset) : endMs,
  }))
}

/**
 * 把 cues 摊平成带时间的 token 流；无词级时间时每行字幕是一个 token
 * （行中间有句末或非语音标记时拆成几段，见 splitLine）。
 * 导出是为了能单独测"滚动窗口下的静音估计"——断句质量整个建立在它之上。
 */
export function toTokens(cues: Cue[]): Token[] {
  const raw: RawToken[] = []


  for (const cue of cues) {
    if (cue.words && cue.words.length > 0) {
      cue.words.forEach((w, i) => {
        const next = cue.words![i + 1]
        // 人工字幕解析出来也带 words，只是只有一项、文本是整行：同样要拆（见 splitLine）。
        // 真正的词级时间每项一个词，splitLine 原样还回来
        raw.push(...splitLine(w.text, w.startMs, next ? next.startMs : cue.endMs))
      })
    } else {
      raw.push(...splitLine(cue.text, cue.startMs, cue.endMs))
    }
  }

  const countWords = (t: string) => t.trim().split(/\s+/).filter(Boolean).length || 1
  // 顺序要紧：先剥 `>>` 记下换人，再剔非语音——否则 ">> [laughter]" 整条被吃掉时
  // 换人这件事会跟着一起丢（stripNonSpeech 会把标记往后传给下一个幸存 token）
  const speech = stripNonSpeech(markSpeakerChange(raw))

  return speech.map((tok, i) => {
    const next = speech[i + 1]
    const words = countWords(tok.text)
    if (!next) {
      return {
        text: tok.text,
        startMs: tok.startMs,
        ...(tok.speakerChange ? { speakerChange: true } : {}),
        // 最后一个 token 没有"下一个词"可以钳制，直接用 rawEnd 会把滚动窗口
        // 的尾巴全算进来（实测最后一句时长 22 秒）。只对单词按估算收住——
        // 整行字幕的 rawEnd 是真实行尾，截断会把最后一句的语音切掉。
        endMs:
          words === 1
            ? Math.min(tok.rawEndMs, tok.startMs + spokenMs(tok.text) + END_PAD_MS)
            : tok.rawEndMs,
        silenceAfterMs: 0,
        words,
      }
    }

    // rawEnd 没越过下一个 token 的起点 → 可信（人工字幕通常如此）
    // 越过了 → 滚动窗口，改用估算的发音时长来推静音
    const estEnd = tok.startMs + spokenMs(tok.text)
    // rawEnd 没越过下一个 token 的起点 → 看着可信（人工字幕通常如此）。
    // 但"看着可信"不够：cue.endMs 可能穿过一整段掌声，而下一个词又在更后面，
    // 于是一个单词被算成 19 秒。单词的发音时长估得准，直接按它封顶；
    // 整行字幕（人工字幕的一个 token）没法这么估，保留原始结束时间。
    const trustworthy = tok.rawEndMs <= next.startMs
    const speechEnd =
      words === 1
        ? Math.min(tok.rawEndMs, estEnd)
        : trustworthy
          ? tok.rawEndMs
          : estEnd
    const effectiveEnd = Math.min(speechEnd, next.startMs)

    return {
      text: tok.text,
      startMs: tok.startMs,
      ...(tok.speakerChange ? { speakerChange: true } : {}),
      // 讲完稍微留一点尾音，但绝不越过下一个词、也不把后面的长静音算进来
      endMs: Math.min(next.startMs, speechEnd + END_PAD_MS),
      silenceAfterMs: Math.max(0, next.startMs - effectiveEnd),
      words,
    }
  })
}

// ---------------------------------------------------------------------------
// v1 断句规则：R1 / R2 / R3。**只有这一条路**。
//
// 不再按 punctuated 分岔——R3 天然覆盖"补标点失败"的无标点文本：
// 那种文本里没有标点，R1/R2 一刀都切不出来，整段直接落到 R3，
// 由真实停顿把它切成跟读单元。
// ---------------------------------------------------------------------------

/** R1 的句末标点。分号归在这里：它在语义上就是一句话说完了 */
const SENTENCE_PUNCT = /[.!?;…]["')\]]?$/

/** R2 的句中标点 */
const CLAUSE_PUNCT = /[,:，、：—–]["')\]]?$/

/**
 * 常见缩写。它们后面那个点**不结句**，而后面又往往跟着一个大写词
 * （"Dr. Smith"、"the U.S. Government"），光靠"下一个词大写"判不出来。
 */
const ABBREVIATIONS = new Set([
  'dr', 'mr', 'mrs', 'ms', 'prof', 'sr', 'jr', 'st', 'mt', 'rev', 'gen', 'col', 'lt', 'sgt',
  'inc', 'ltd', 'co', 'corp', 'dept', 'est', 'approx', 'no', 'vol', 'fig', 'ed', 'vs',
  'etc', 'eg', 'ie', 'al', 'cf', 'pp',
  'am', 'pm', 'ad', 'bc',
  'us', 'uk', 'eu', 'ph', 'dc',
  'jan', 'feb', 'mar', 'apr', 'jun', 'jul', 'aug', 'sep', 'sept', 'oct', 'nov', 'dec',
  'mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun',
])

/** 去掉两端的引号括号，留下"词本体" */
const core = (w: string) => w.trim().replace(/^["'(\[]+/, '').replace(/["')\]]+$/, '')

const wordsOf = (part: Token[]) => part.reduce((n, t) => n + t.words, 0)

/**
 * 这个点/问号/叹号是不是**真的**结句。
 *
 * 判据（全部满足才算）：
 *   · 其后是文本末，或下一个词以大写字母/数字开头；
 *   · 本词不是常见缩写（Dr. e.g. U.S. a.m.）；
 *   · 本词不是姓名缩写（单个字母 + 点，如 "J."）。
 *
 * ⚠️ 这里**不**否决网址和数字。它们只有在词尾带句末标点时才会走到这段代码，
 * 而那种情况下那个标点**正是句号**（"visit stanford.edu. Thanks…"、
 * "…in 2026. Starting off…"）。早先按"像网址/像数字"否决，
 * 结果把真句末连同年份一起否掉了，切出过 24 词的单元。
 *
 * 分号例外：它没有这些假阳性，直接算结句。
 */
function endsSentence(tok: Token, next: Token | undefined): boolean {
  return endsSentenceText(tok.text, next?.text)
}

/**
 * `endsSentence` 的纯文本版：`text` 是句末那一段（一个词，或整行字幕），`nextText` 是紧跟着的文本。
 * splitLine 拆一行字幕时也用它，两处对"什么算句末"必须是同一个答案。
 *
 * 缩写表只看 `text` 的**最后一个词**：整行字幕是一个 token 时，
 * 拿整行去查缩写表永远查不到（"…by 6 p.m." 会被当成句末）。
 *
 * 姓名缩写（单个字母 + 点）**只在 `text` 本身就是一个词时**才判：
 * 整行字幕的行尾是 "…the HP OmniBook X." 或 "Like I..." 时，那多半就是句末，
 * 按姓名缩写否掉会把两句话并成一句（实测一个 vlog 里有这两处）。
 */
function endsSentenceText(text: string, nextText: string | undefined): boolean {
  const raw = text.trim()
  if (!SENTENCE_PUNCT.test(raw)) return false

  const body = core(raw.split(/\s+/).pop() ?? raw)
  if (/;$/.test(body)) return true

  if (nextText !== undefined) {
    const n = core(nextText)
    if (!/^[A-Z0-9]/.test(n)) return false
  }

  const withoutTail = body.replace(/[.!?…]+$/, '')
  const key = withoutTail.replace(/\./g, '').toLowerCase()
  if (ABBREVIATIONS.has(key)) return false
  if (!/\s/.test(raw) && /^[A-Za-z]$/.test(withoutTail)) return false

  return true
}

/**
 * R3：**递归**地在最大真实停顿处切，直到每段都短于 longSpanWords。
 *
 * ⚠️ 停顿强度用 `silenceAfterMs`（= 下一个词起点 − 本词起点 − 本词发音时长估计），
 * 不是裸的 start 间隔。裸间隔被词长污染：`commencement` 光念完就要 800ms，
 * 间隔很大却根本没有停顿——拿它挑切点会系统性偏向长词后面。
 *
 * 停不下来的两种情况，都**整段留着不切**：
 *   · 两侧怎么切都有一边不够 minClauseWords；
 *   · 段里没有任何达到 pauseMs 的停顿。后者是那个极端角落：
 *     **既没有标点、词级时间戳又是零间隔**（某些编程讲解视频就是这样），
 *     此时没有任何可依据的边界，宁可给一个长单元，也不在词组中间剁一刀。
 */
function splitByPause(part: Token[], opt: SegmentOptions): Token[][] {
  const total = wordsOf(part)
  if (total < opt.longSpanWords) return [part]

  let best = -1
  let bestPause = 0
  let seen = 0

  // 同分取最接近正中的：等间隔文本里所有候选同分并不罕见，
  // 取最靠前会从头削下一片片碎屑
  const mid = (part.length - 1) / 2
  let bestDist = Infinity

  for (let i = 0; i < part.length - 1; i++) {
    seen += part[i].words
    if (seen < opt.minClauseWords || total - seen < opt.minClauseWords) continue

    const pause = part[i].silenceAfterMs
    // 够不上 pauseMs 的不算停顿——20ms 的"最大间隔"只是随机边界
    if (pause < opt.pauseMs) continue

    const dist = Math.abs(i - mid)
    if (pause > bestPause || (pause === bestPause && dist < bestDist)) {
      bestPause = pause
      bestDist = dist
      best = i
    }
  }

  if (best < 0) return [part]
  return [
    ...splitByPause(part.slice(0, best + 1), opt),
    ...splitByPause(part.slice(best + 1), opt),
  ]
}

/**
 * 把**句子中间**被切出来的过短片段并回上一句。
 *
 * ⚠️ 判据是**上一段有没有结句**，不是"这段有多短"：
 *   · 上一段以句号收尾 → 这段是真正的新句子，再短也留着（"Thank you." 独立成句）
 *   · 上一段没结句 → 这段是上一句的尾巴，短了就并回去
 */
function mergeStrandedTails(parts: Token[][], opt: SegmentOptions): Token[][] {
  const out: Token[][] = []

  for (const part of parts) {
    const prev = out[out.length - 1]
    if (prev && wordsOf(part) < opt.minWords && !endsSentence(prev[prev.length - 1], part[0])) {
      prev.push(...part)
      continue
    }
    out.push([...part])
  }

  return out
}

/**
 * v1 断句（见《技术设计方案_v1_TDD.md》"断句规则"一节）。
 *
 *   R1 **逢句末必切**：`. ! ? ;`，但排除假句末（Dr. / e.g. / U.S. / J.）。
 *   R2 **句中标点**（`, : —`）：自上次断点起超过 minClauseWords 个词才切。
 *   R3 剩下仍 ≥ longSpanWords 的片段，**递归**在最大真实停顿处切开。
 *
 * **只有这一条路。** 补标点失败／没配 key／离线时文本里没有标点，
 * R1/R2 切不出任何东西，整段落到 R3，由停顿切成跟读单元——
 * 不需要第二套算法。
 *
 * 三条规则都**不看词数上限**：绝不按词数硬切，那会把词组劈开。
 */
/**
 * **R0：按讲话人把 token 流切成段**（v2-M1 §3.1）。
 *
 * 这是整条 R0 的实现方式，也是它最要紧的一点：**R1/R2/R3 只在段内跑**。
 *
 * 为什么不是"在四个合并点各加一个 if"：R1 的"太短也独立成句"、R2 的
 * "≤5 词不切"、R3 的"两侧不过短"、收尾的碎尾巴合并——四处都可能把
 * 两个人的话粘回一起，而且将来加第五处时**没人会记得也要加那个 if**。
 * 切成段之后，每一段根本看不见别人的 token，"不得跨越 R0 边界"
 * 就是结构上成立的，不靠自觉。
 */
function splitBySpeaker(tokens: Token[]): Token[][] {
  const segments: Token[][] = []
  let current: Token[] = []

  for (const tok of tokens) {
    // 第一个 token 带标记也不该切出一个空段
    if (tok.speakerChange && current.length > 0) {
      segments.push(current)
      current = []
    }
    current.push(tok)
  }
  if (current.length > 0) segments.push(current)

  return segments
}

export function segment(cues: Cue[], options: Partial<SegmentOptions> = {}): ShadowUnit[] {
  const opt = { ...DEFAULT_SEGMENT_OPTIONS, ...options }
  const tokens = toTokens(cues)
  if (tokens.length === 0) return []

  // ── R0：先按讲话人切段，后面三条规则各自只在段内工作 ──────────────
  const speakerSegments = splitBySpeaker(tokens)

  const parts: Token[][] = []

  for (const segmentTokens of speakerSegments) {
    // ── R1 + R2：一遍扫完 ────────────────────────────────────────
    const inner: Token[][] = []
    let buf: Token[] = []
    let bufWords = 0

    const cut = () => {
      if (buf.length === 0) return
      inner.push(buf)
      buf = []
      bufWords = 0
    }

    for (let i = 0; i < segmentTokens.length; i++) {
      const tok = segmentTokens[i]
      buf.push(tok)
      bufWords += tok.words

      if (endsSentence(tok, segmentTokens[i + 1])) {
        cut()
        continue
      }
      if (CLAUSE_PUNCT.test(tok.text.trim()) && bufWords > opt.minClauseWords) {
        cut()
      }
    }
    cut()

    // ── R3 + 收尾：同样只在这一段之内 ───────────────────────────
    // mergeStrandedTails 会把过短的尾巴并进前一个片段——放在段内调用，
    // 它就够不着上一个讲话人的最后一句
    parts.push(...mergeStrandedTails(inner.flatMap((p) => splitByPause(p, opt)), opt))
  }

  return parts
    .filter((p) => p.length > 0)
    .map((part, index) => ({
      index,
      text: part.map((t) => t.text).join(' ').replace(/\s+/g, ' ').trim(),
      startMs: part[0].startMs,
      endMs: part[part.length - 1].endMs,
      // 本单元由新讲话人开头。渲染层据此画分隔（M5 定样式），
      // 跟读层据此决定"换人开头的短附和不停"
      ...(part[0].speakerChange ? { speakerChange: true } : {}),
    }))
}
