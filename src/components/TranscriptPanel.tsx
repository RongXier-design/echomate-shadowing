import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'
import { maskedWordIndices, splitWords } from '@shared/mask'
import { hasOwnPunctuation } from '@shared/punctuation-rule'
import { hasValidRecording } from '@shared/recording'
import { StatusNote } from './StatusNote'
import { Tip } from './Tip'
import { findActiveUnitIndex } from '@shared/transcript'
import { CaptionsProgress } from './CaptionsProgress'
import { Icon } from './Icon'
import { KeychainNotice } from './KeychainNotice'
import { LookupCard } from './LookupCard'
import { inLookupFloat } from './lookupFloatZone'
import { MaskControls } from './MaskControls'
import { Switch } from './Switch'
import { useCaptionsStore } from '../store/captions'
import { useLookupStore } from '../store/lookup'
import { useMaskStore } from '../store/mask'
import { usePlayerStore } from '../store/player'
import { useRecordingStore } from '../store/recording'
import { useUiStore } from '../store/ui'
import { useModalFocus } from '../hooks/useModalFocus'
import { usePopoverDismiss } from '../hooks/usePopoverDismiss'
import { followScrollBehavior, prefersReducedMotion, useFlash } from '../hooks/motion'

/** 一个词在这一句原文里的起止下标（左闭右开） */
interface WordSpan {
  start: number
  end: number
}

/**
 * 这一句里的词，按顺序。切词用的就是遮盖那一套（`splitWords`）：
 * don't、well-known 算一个词，两端的标点不算——所以这里的第 k 个词
 * 和遮盖说的"第 k 个词"是同一个，不用另外对下标。
 */
function wordsOf(text: string): WordSpan[] {
  const out: WordSpan[] = []
  let offset = 0
  for (const seg of splitWords(text)) {
    if (seg.wordIndex >= 0) out.push({ start: offset, end: offset + seg.text.length })
    offset += seg.text.length
  }
  return out
}

/**
 * 把一句话铺成可渲染的片段：遮盖的色块（v2-M2 §4B）+ 被查的词的高亮（v2.2）。
 *
 * 被遮的词长这样：
 *
 * ```html
 * <span class="mask"><span class="mask-ghost">don't</span></span>
 * ```
 *
 * 外层用 `::before` 画色块，内层那个"幽灵"是 `visibility: hidden` + `user-select: none`：
 *   · hidden 的文字**仍然占位** → 色块和真词**一样宽**，揭开时整行不跳动；
 *   · user-select: none → 框选整句时它不进 `Selection.toString()`，复制不出来。
 *
 * 被查的那一段包在 `<mark class="ep-hit">` 里（蓝底白字，全应用唯一的蓝色）。
 * 它**只包没被遮的文字**：被遮的词本来就点不中，也不该因为拖选扫过去就透出底色。
 *
 * ⚠️ 不管怎么包，这一句的 `textContent` 始终等于原文——
 * 点词时要靠"点在第几个字符上"反推是哪个词，多一个字少一个字都会错位。
 */
export function renderSentence(
  text: string,
  /** 这一句里被遮的词的序号（见 shared/mask.ts）。不遮就传空集 */
  masked: ReadonlySet<number>,
  hit: { start: number; end: number } | null = null,
): ReactNode[] {
  const segments = splitWords(text)

  const out: ReactNode[] = []
  /*
    高亮攒成**一整块**再输出：一个词组是一个 <mark>，中间的空格也在里面，
    不是"词、空格、词"三块拼起来（那样蓝底在词之间会有缝）。只有被遮的词会把它断开。
  */
  let marked = ''
  let markKey = 0
  const flush = () => {
    if (!marked) return
    out.push(
      <mark key={`hit-${markKey}`} className="ep-hit" data-testid="lookup-hit">
        {marked}
      </mark>,
    )
    marked = ''
  }

  let offset = 0
  segments.forEach((seg, k) => {
    const start = offset
    const end = offset + seg.text.length
    offset = end

    if (seg.wordIndex >= 0 && masked.has(seg.wordIndex)) {
      flush()
      out.push(
        <span key={k} className="mask" data-testid="masked-word">
          <span className="mask-ghost">{seg.text}</span>
        </span>,
      )
      return
    }

    // 这一段和高亮区间的交集
    const from = hit ? Math.max(start, hit.start) : end
    const to = hit ? Math.min(end, hit.end) : end
    if (from >= to) {
      flush()
      out.push(seg.text)
      return
    }
    if (from > start) {
      flush()
      out.push(seg.text.slice(0, from - start))
    }
    if (!marked) markKey = k
    marked += seg.text.slice(from - start, to - start)
    if (to < end) {
      flush()
      out.push(seg.text.slice(to - start))
    }
  })
  flush()
  return out
}

const NO_MASK: ReadonlySet<number> = new Set()

/** `node` 里第 `offset` 个字符之前，`root` 一共有多少个字符（把 DOM 位置换算成原文下标） */
function textOffsetIn(root: Node, node: Node, offset: number): number {
  const range = document.createRange()
  range.selectNodeContents(root)
  range.setEnd(node, offset)
  // Range.toString() 不看 user-select，幽灵文字也算在内——正好和原文下标对得上
  return range.toString().length
}

/** 原文的 [start, end) 这一段在屏幕上占的矩形（一个词折行时会有两个） */
function rectsOfSpan(root: Node, start: number, end: number): DOMRect[] {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  const range = document.createRange()
  let seen = 0
  let started = false
  let node: Node | null
  while ((node = walker.nextNode())) {
    const len = node.textContent?.length ?? 0
    if (!started && start < seen + len) {
      range.setStart(node, start - seen)
      started = true
    }
    if (started && end <= seen + len) {
      range.setEnd(node, end - seen)
      return [...range.getClientRects()]
    }
    seen += len
  }
  return []
}

/**
 * 鼠标在一句里的位置，按阅读顺序排成一条线上的一个格子：
 * 第 k 个词占 `2k + 1`，它前面的空隙占 `2k`（最后一个词后面是 `2n`）。
 *
 * 拖选靠它**按整词对齐**：按下的格子和当前的格子之间夹着哪些词，选区就是哪些词——
 * 鼠标碰到一个词的任何位置，这个词就整个进来；停在两个词之间的空隙里，哪个都不多带。
 * 鼠标跑到这一句的上面 / 下面（拖出了这一句）就是句首 / 句尾：选区出不了这一句。
 *
 * 量的是每个词在屏幕上的矩形，不问浏览器"光标在第几个字符"：
 * 被遮的词（幽灵文字）一样有矩形，换行、折行的词（well-known 断在连字符上）也都对。
 */
function pointerSlot(el: HTMLElement, words: WordSpan[], x: number, y: number): number {
  const box = el.getBoundingClientRect()
  if (y < box.top) return 0
  if (y > box.bottom) return words.length * 2

  const rects = words.map((w) => rectsOfSpan(el, w.start, w.end))
  // 鼠标在哪一行。行高比字高大，行与行之间有缝：取竖直方向上最近的那一行
  let lineTop = 0
  let lineBottom = 0
  let nearest = Infinity
  for (const r of rects.flat()) {
    const d = y < r.top ? r.top - y : y > r.bottom ? y - r.bottom : 0
    if (d < nearest) {
      nearest = d
      lineTop = r.top
      lineBottom = r.bottom
    }
  }
  const onLine = (r: DOMRect) => r.bottom > lineTop + 1 && r.top < lineBottom - 1

  let before = 0
  for (let k = 0; k < rects.length; k++) {
    if (rects[k].some((r) => onLine(r) && x >= r.left && x <= r.right)) return 2 * k + 1
    const last = rects[k][rects[k].length - 1]
    if (!last) continue
    // 整个词都在鼠标前面：在更上面的行，或者同一行的左边
    if (last.bottom <= lineTop + 1 || (onLine(last) && last.right < x)) before = k + 1
  }
  return before * 2
}

/** 两个格子之间夹着的词：第一个和最后一个的序号。一个词都没有就是 null */
function wordsBetween(a: number, b: number): { first: number; last: number } | null {
  const first = Math.ceil((Math.min(a, b) - 1) / 2)
  const last = Math.floor((Math.max(a, b) - 1) / 2)
  return first <= last ? { first, last } : null
}

/**
 * 「遮盖选项」浮层（v2.2，设计稿 PopMask）。点字幕栏头部的「遮盖选项」打开。
 *
 * 从上到下：遮盖方式、遮多少、「跟随播放」、字幕信息。它们都是偶尔才动一下的设置，
 * 常驻的话占着字幕栏最上面的位置，把真正要看的全文挤下去（评估报告 E3）。
 * 来源是自动字幕时多出「补标点」的入口和说明。
 */
function OptionsPopover({
  triggerRef,
  onClose,
  follow,
  onFollow,
  unitCount,
  sourceLabel,
  hasWordTimings,
  source,
  punctuated,
  ownPunctuation,
  punctLabel,
  punctuationError,
  onRepunctuate,
}: {
  /** 打开它的那个「遮盖选项」按钮 */
  triggerRef: RefObject<HTMLButtonElement | null>
  onClose: () => void
  follow: boolean
  onFollow: (next: boolean) => void
  unitCount: number
  sourceLabel: string
  hasWordTimings: boolean
  source: 'manual' | 'auto' | null
  punctuated: boolean
  ownPunctuation: boolean
  punctLabel: string
  punctuationError: { message: string; code: string } | null
  onRepunctuate: () => void
}) {
  const ref = useRef<HTMLDivElement>(null)
  // 点外面 / 按 Esc / 点视频关掉；Tab 在浮层里转，关掉后焦点回到「遮盖选项」。和「播放选项」同一套
  usePopoverDismiss(ref, triggerRef, onClose)
  useModalFocus(true, ref, triggerRef)

  return (
    <div
      className="ep-options"
      data-testid="transcript-info"
      ref={ref}
      role="dialog"
      aria-label="遮盖选项"
    >
      <MaskControls />

      {/* 开和关两态的设置一律是滑动开关（设计稿 Components）：标题在左，开关在右 */}
      <div className="ep-options-row">
        <span id="follow-label" className="ep-options-row-title">
          跟随播放
        </span>
        <Switch
          testId="follow-toggle"
          on={follow}
          labelledBy="follow-label"
          onToggle={() => onFollow(!follow)}
        />
      </div>
      <p className="ep-options-note">播到哪一句，字幕就滚到哪一句。</p>

      <dl className="info-rows">
        <dt>句数</dt>
        <dd data-testid="unit-count">{unitCount} 句</dd>

        <dt>来源</dt>
        <dd data-testid="caption-source">{sourceLabel}</dd>

        <dt>时间精度</dt>
        <dd data-testid="word-timings">{hasWordTimings ? '每个词一个时间' : '每行一个时间'}</dd>

        {source === 'auto' && (
          <>
            <dt>标点</dt>
            <dd
              data-testid="punctuated"
              data-punctuated={punctuated}
              data-own-punctuation={ownPunctuation}
              title={
                punctuated
                  ? '原文没有标点，已用你配置的模型补好标点再断句'
                  : ownPunctuation
                    ? 'YouTube 字幕已带标点，无需 AI 补标点'
                    : (punctuationError?.message ??
                      '没配 LLM 或补标点没成功，这次只能按停顿断句')
              }
            >
              {punctLabel}
            </dd>
          </>
        )}
      </dl>

      {/*
        自动字幕时多一项：「补标点」的入口和说明（设计稿 PopMask「自动字幕时多一项」）。

        「重新补标点」绕开标点缓存重问模型，不重抓字幕。没有它的话，换了模型、
        或者上次补出来的结果不理想，就彻底没有出路了——标点缓存按视频只存一份，
        而字幕缓存又让整条预处理链根本走不到。
      */}
      {source === 'auto' && (
        <div className="ep-options-punct">
          <button type="button" className="ep-link" data-testid="repunctuate" onClick={onRepunctuate}>
            {punctuated ? '重新补标点' : '补标点'}
          </button>
          <p className="ep-options-note" data-testid="repunctuate-note">
            自动字幕没有标点，句子只能按停顿切。补标点会用你配置的 AI 服务把标点补上再重新断句，不重新抓字幕。
          </p>
        </div>
      )}
    </div>
  )
}

/**
 * 字幕栏（v2.2，设计稿 Shadow 的右栏）：头部 + 按句排的全文 + 底部一行提示。
 * 跟着播放标出当前句；每句句尾有一个重播按钮；单击 / 拖选查词，双击一句从这句播放。
 */
export function TranscriptPanel({ onChangeVideo }: { onChangeVideo: () => void }) {
  const status = useCaptionsStore((s) => s.status)
  const units = useCaptionsStore((s) => s.units)
  const cueCount = useCaptionsStore((s) => s.cues.length)
  const source = useCaptionsStore((s) => s.source)
  const hasWordTimings = useCaptionsStore((s) => s.hasWordTimings)
  const punctuated = useCaptionsStore((s) => s.punctuated)
  /**
   * 字幕自己就带标点，所以这次**没去调模型**（v2-M0 §2.2）。
   *
   * 问的是和服务层**同一个** `hasOwnPunctuation`，不是另算一套——
   * 两边必然一致：补成功时 `punctuated` 为真、这个值根本用不上；
   * 跳过和失败时 cues 一个字没动，两边输入相同。
   */
  const ownPunctuation = useCaptionsStore((s) => !s.punctuated && hasOwnPunctuation(s.cues))
  const punctuationError = useCaptionsStore((s) => s.punctuationError)
  const repunctuate = useCaptionsStore((s) => s.repunctuate)
  const cached = useCaptionsStore((s) => s.cached)
  const title = useCaptionsStore((s) => s.title)
  /** 这份字幕属于哪个视频（取自返回结果，v2.1-M7-5b）。e2e 靠它分辨「字幕有没有串台」 */
  const captionsVideoId = useCaptionsStore((s) => s.videoId)

  const playUnit = usePlayerStore((s) => s.playUnit)
  /**
   * 逐句回听（v2.3，照 v2.1 的「全文里逐句回听」）：有录音的句子句尾一个小喇叭。
   * 哪几句有录音、还算不算数（断句变过就对不上了）和跟读控制看的是同一个 `hasValidRecording`。
   */
  const recordings = useRecordingStore((s) => s.entries)
  const recordListenUnit = usePlayerStore((s) => s.recordListenUnit)
  const listeningUnit = usePlayerStore((s) => (s.review?.fromTranscript ? s.review.unit : -1))

  /**
   * 遮盖（§4B）。
   *
   * `reveal`（边听边揭）比 `all`（始终遮盖）多看一个揭开记录——
   * 两者的区别只在这里，遮的位置和比例完全是同一套。
   */
  const maskMode = useMaskStore((s) => s.mode)
  const maskRatio = useMaskStore((s) => s.ratio)
  const revealed = useMaskStore((s) => s.revealed)
  const masking = maskMode === 'all' || maskMode === 'reveal'

  /**
   * 这一句现在遮不遮。
   *
   * 「始终遮盖」**永远不看揭开记录**（§4B.3：它不自动揭开，想看答案
   * 就切回「不遮盖」）——记录里有什么都不影响它。
   */
  const isMasked = (index: number) =>
    masking && !(maskMode === 'reveal' && revealed.has(index))

  /**
   * 每一句遮哪几个词（v2.2）。**只看视频、句号和比例**，不看模式、不看揭开记录——
   * 所以开关遮盖、切模式、读完一句揭开，这张表都不变：被遮的永远是同一批词。
   * 整篇算一次存着：当前句每换一次全文都要重渲染，不该每次都把每一句重排一遍。
   */
  const maskPlan = useMemo(
    () =>
      masking
        ? units.map((u, i) => maskedWordIndices(u.text, maskRatio, captionsVideoId ?? '', i))
        : [],
    [masking, units, maskRatio, captionsVideoId],
  )

  // 选择器返回的是数字，只有当前句真的换了才重渲染——
  // 播放位置每 200ms 变一次，直接订阅 currentMs 会让整篇文本疯狂重渲染。
  //
  // 跟的是 shadowIndex 而不是播放位置：停在句末等跟读时，
  // 播放位置已经越过这句末尾、落进下一句的区间了，按位置高亮会提前跳走。
  // 读到末尾之后（-1）才退回按位置找。
  const activeIndex = usePlayerStore((s) =>
    s.shadowIndex >= 0 ? s.shadowIndex : findActiveUnitIndex(units, s.currentMs),
  )

  const pending = useLookupStore((s) => s.pending)
  const lookupOpen = useLookupStore((s) => s.status !== 'idle')
  const lookupIndex = useLookupStore((s) => s.contextIndex)
  const select = useLookupStore((s) => s.select)
  const queryDict = useLookupStore((s) => s.queryDict)
  /** 正开着查词卡片的那一句里，被查的那一段（要标成蓝底白字）。没有就是 null */
  const hitSpan = lookupOpen && pending && pending.unitIndex >= 0 ? pending.span : null

  const closeLookup = useLookupStore((s) => s.close)

  /**
   * 正在拖选的那一段（原文下标），只用来**画高亮**；松手才真的去查。
   * 高亮是自己画的（和被查的词同一个蓝底），不用浏览器的文字选区——
   * 原生选区按字符走，会停在一个词的中间。
   */
  const [dragSpan, setDragSpan] = useState<{ unit: number; start: number; end: number } | null>(null)
  /** 拖选进行中：松手 / 卸载时要做的收尾（摘掉挂在 document 上的监听）。没在拖就是 null */
  const dragEnd = useRef<(() => void) | null>(null)
  /** 这一串连击的第一下按在第几句上（双击时用它，不用第二下落在哪儿）。-1 = 没按在句子上 */
  const clickUnit = useRef(-1)
  useEffect(() => () => dragEnd.current?.(), [])

  const [follow, setFollow] = useState(true)
  /**
   * 「遮盖选项」浮层开着吗。纯界面状态，**不存**。
   * 放在界面 store 里：它和跟读控制的「播放选项」同一时间只开一个。
   */
  const optionsOpen = useUiStore((s) => s.popover === 'mask')
  const togglePopover = useUiStore((s) => s.togglePopover)
  const closeOptions = useUiStore((s) => s.closePopover)
  const optionsTrigger = useRef<HTMLButtonElement>(null)
  const openSettings = useUiStore((s) => s.openSettings)
  /*
    钥匙串说明点了「这次不用」的是哪一次结果。记对象而不是记布尔：
    再点一次「补标点」会换来一个新的结果对象，说明要重新出现——否则那颗按钮点了没反应。
  */
  const [keychainSkipped, setKeychainSkipped] = useState<object | null>(null)
  /** 补标点卡在「先说明钥匙串」这一步：不是失败，是等用户点继续 */
  const needsKeychain = punctuationError?.code === 'KEYCHAIN_CONSENT'
  /*
    在「遮盖选项」里点了「补标点」、结果是要先说明钥匙串：把浮层收起来。
    说明长在字幕栏里、正好被浮层盖住——不收的话那颗按钮看起来就是点了没反应。
  */
  useEffect(() => {
    if (needsKeychain) closeOptions()
  }, [needsKeychain, punctuationError, closeOptions])
  const bodyRef = useRef<HTMLDivElement>(null)
  /**
   * 字幕刚准备好（正文要淡入一次）。key 是"就绪的是哪个视频"：从生词本切回来不变，不重播；
   * 换一个视频、或回首屏再打开同一个，都会先经过非就绪，再就绪时播一次。
   */
  const justReady = useFlash(status === 'ready' ? captionsVideoId : null)

  const sourceLabel = source === 'manual' ? '人工字幕' : '自动字幕 (ASR)'
  /**
   * 标点那一格的三种说法。只有自动字幕才谈得上补标点：补成了要标出来，
   * 没补成更要标——没补成时断句只能靠停顿，质量明显不同，
   * 不标的话用户只会觉得"今天断句怎么变差了"。
   *
   * v2-M0 多出第三种：**字幕自己就带标点**（YouTube 新版 ASR 常见）。
   * 它和"没补成"看起来都是 punctuated=false，但对用户的含义完全相反——
   * 一个是"这次降级了"，一个是"本来就不需要"。挤在同一个「未补标点」里的话，
   * 用户会反复去点「补标点」想修一个根本不存在的问题，而每点一次都是真实花费。
   */
  const punctLabel = punctuated ? '已补标点' : ownPunctuation ? '自带标点' : '未补标点'

  // 当前句换了才滚，且只在它不在可见区域内时滚——
  // 否则每句都强行居中，读起来会一直在跳。
  useEffect(() => {
    if (!follow || activeIndex < 0) return
    const box = bodyRef.current
    const el = box?.querySelector<HTMLElement>(`[data-index="${activeIndex}"]`)
    if (!box || !el) return

    // 用 getBoundingClientRect 算相对位置，不用 offsetTop：
    // offsetTop 是相对 offsetParent 的，哪天给某个祖先加了 position:relative，
    // 这段就会悄悄算错。
    const boxRect = box.getBoundingClientRect()
    const elRect = el.getBoundingClientRect()

    if (elRect.top < boxRect.top || elRect.bottom > boxRect.bottom) {
      const delta = elRect.top - boxRect.top - box.clientHeight / 3
      /*
        只有视频自己播到下一句才平滑滚；用户按键、点击换的句直接到位——
        连按十次 → 不能有一栏字幕在后面追。读到末尾之后按播放位置找的那段也是视频自己在走。
        平滑与否只在这一处决定（样式里不写 scroll-behavior）。
      */
      const p = usePlayerStore.getState()
      const auto = p.autoAdvanced || p.shadowIndex < 0
      box.scrollTo({
        top: Math.max(0, box.scrollTop + delta),
        behavior: followScrollBehavior(auto, prefersReducedMotion()),
      })
    }
  }, [activeIndex, follow])

  /**
   * 字幕还没好（或没抓到）：这一栏显示「正在准备字幕」的三步（v2.2）。
   *
   * 仍然渲染 `<section data-testid="transcript">` 并带上 data-status，
   * 这样"字幕区在不在"和"里面是什么"是两件能分开验的事。
   * 还没加载视频（idle）时整个播放视图是藏着的，这里只留一个空壳。
   */
  if (status !== 'ready') {
    return (
      <section
        className="ep-transcript"
        aria-label="字幕"
        data-testid="transcript"
        data-status={status}
        data-video-id={captionsVideoId ?? ''}
      >
        {status !== 'idle' && <CaptionsProgress onChangeVideo={onChangeVideo} />}
      </section>
    )
  }

  /** 查这一段。已经在查同一句里的同一段就不重复查（在同一个词上又点了一下） */
  const lookUp = (text: string, unitIndex: number, span: { start: number; end: number }) => {
    const cur = useLookupStore.getState()
    if (
      cur.status !== 'idle' &&
      cur.pending?.unitIndex === unitIndex &&
      cur.pending.span?.start === span.start &&
      cur.pending.span.end === span.end
    ) {
      return
    }
    /**
     * context 直接取 `units[i].text`，**不读 DOM 的 textContent**（v2-M2 §4B.6）。
     * 模型要靠完整句子消歧（bank 是银行还是河岸）、生词本也该存完整句子——
     * 这样"遮盖污染查词上下文"在结构上就不可能发生。
     */
    if (select(text, units[unitIndex]?.text ?? '', unitIndex, span)) void queryDict()
  }

  /** 事件落在哪一句的文字上。不在任何一句的文字里就是 null */
  const sentenceOf = (node: Node | null): { el: HTMLElement; index: number } | null => {
    const start = node?.nodeType === Node.TEXT_NODE ? node.parentElement : (node as HTMLElement | null)
    const el = start?.closest<HTMLElement>('[data-testid="sentence-text"]') ?? null
    const row = el?.closest<HTMLElement>('[data-testid="sentence"]')
    if (!el || !row) return null
    return { el, index: Number(row.dataset.index ?? -1) }
  }

  /**
   * 不是鼠标拖出来的选区（键盘 Shift + 方向键、辅助技术）：查选中的那一段。
   *
   * 鼠标不走这里——字幕区里的鼠标按下已经被 `onMouseDown` 接管，根本不会产生原生选区。
   */
  const lookUpSelection = () => {
    const sel = window.getSelection()
    const body = bodyRef.current
    if (!sel || sel.isCollapsed || sel.rangeCount === 0 || !body) return

    const range = sel.getRangeAt(0)
    if (!body.contains(range.commonAncestorContainer)) return

    /**
     * 选区碰到任何一个被遮的词 → **不查**（§4B.4）。否则一选中就把答案泄出去了。
     *
     * 判的是**选区和色块元素相不相交**，不是"选区文本里有没有那个词"——
     * 色块里的字是 `user-select: none` 的，根本不进选区文本，
     * 按文本判永远为假，等于没判。
     */
    for (const m of body.querySelectorAll('.mask')) {
      if (range.intersectsNode(m)) return
    }

    // 上下文取选区**起点**所在的那一句
    const at = sentenceOf(range.startContainer)
    if (!at || at.index < 0) return

    const start = textOffsetIn(at.el, range.startContainer, range.startOffset)
    // 选区拖出了这一句：高亮只标到这一句的句末
    const end = at.el.contains(range.endContainer)
      ? textOffsetIn(at.el, range.endContainer, range.endOffset)
      : (at.el.textContent?.length ?? start)
    lookUp(sel.toString(), at.index, { start, end })
  }

  /**
   * 字幕区里的鼠标：**单击一个词查这个词，拖选查词组，双击一句从这句播放**（v2.2）。
   *
   * 以前整句是个"点一下重播"的按钮，选词的第一下点击会先把视频跳走（评估报告 E1）；
   * 中间一版改成"文字只管查词"，但拖选用的是浏览器原生选区，会停在一个词的中间。
   * 现在按下那一刻起就由这里接管：
   *
   *   · **选区按整词对齐**，而且是拖的过程中就对齐（见 `pointerSlot`）：
   *     从词中间按下，起点就是这个词的开头；划过一个词的任何位置，这个词整个进来。
   *     词后面的标点不进选区。唯一的例外是把一句的词从头到尾全选上——那就是"这一句"，
   *     连句末标点一起交出去，这样它才会被判成句子而不是一个很长的词组。
   *   · **选区出不了按下时的那一句**：拖到别的句子上就停在这一句的头或尾。
   *   · 单击是它的特例：按下和松手在同一个词上。按在空白、标点上再松手，什么都不查。
   *   · 选区里有被遮的词 → 不查（§4B.4，和上面键盘那条路同一条规矩）。
   *
   * `preventDefault` 关掉了原生的拖选和"双击选中一个词"，也顺带拦住了
   * "点别处让输入框失焦"——所以手动把输入框的焦点放掉，不然快捷键还被它吞着。
   */
  const onMouseDown = (e: React.MouseEvent) => {
    if (e.button !== 0) return
    const target = e.target as HTMLElement
    // 句尾的重播按钮、查词卡片（它浮在窗口上、DOM 上仍在这个容器里）照常用：卡片里的字要能选能复制
    if (target.closest('button, .ep-lookup')) return
    /*
      卡片外面那一层露出来的只有卡片左边那条白和指向被查的词的小三角：点在上面不是点在底下
      被盖住的句子上，什么都不做。也不让它开始原生拖选——从这里拖出去会选中旁边句子的字
    */
    if (target.closest('.ep-lookup-float')) {
      e.preventDefault()
      return
    }
    /*
      卡片和那一句之间那道放小三角的缝、卡片右边压着字幕栏滚动条的那一条：底下按元素算是句子 / 字幕栏，
      看着却是卡片。和点外面关卡片那边同一个判断（inLookupFloat），一样什么都不做
    */
    if (inLookupFloat(e.clientX, e.clientY)) {
      e.preventDefault()
      return
    }

    e.preventDefault()
    window.getSelection()?.removeAllRanges()
    const focused = document.activeElement
    if (focused instanceof HTMLElement && focused.matches('input, textarea')) focused.blur()

    const row = target.closest<HTMLElement>('[data-testid="sentence"]')
    const el = row?.querySelector<HTMLElement>('[data-testid="sentence-text"]') ?? null
    const index = row && el ? Number(row.dataset.index ?? -1) : -1

    /**
     * 连击的第二下（双击）不开始新的选择：它属于"双击一句"，由 `onDoubleClick` 处理。
     * 不拦的话，第二下落在同一个词上又查一次（那个词已经在查，lookUp 会跳过）、
     * 落在旁边的词上就换成查它——用户要的是播放。
     */
    if (e.detail >= 2) return
    clickUnit.current = index

    const text = units[index]?.text
    if (!el || !text) return
    const words = wordsOf(text)
    if (words.length === 0) return

    const anchor = pointerSlot(el, words, e.clientX, e.clientY)
    let picked = wordsBetween(anchor, anchor)

    /** 这几个词在原文里的起止。从头选到尾 = 整句（见上面的说明） */
    const spanOf = (r: { first: number; last: number }) =>
      r.first === 0 && r.last === words.length - 1 && words.length > 1
        ? { start: 0, end: text.length }
        : { start: words[r.first].start, end: words[r.last].end }

    const show = () => setDragSpan(picked ? { unit: index, ...spanOf(picked) } : null)
    show()

    const onMove = (ev: MouseEvent) => {
      const next = wordsBetween(anchor, pointerSlot(el, words, ev.clientX, ev.clientY))
      if (next?.first === picked?.first && next?.last === picked?.last) return
      picked = next
      show()
    }
    const stop = () => {
      document.removeEventListener('mousemove', onMove)
      document.removeEventListener('mouseup', onUp)
      dragEnd.current = null
      setDragSpan(null)
    }
    /*
      按在字幕文字上、最后什么都没查成（松手在标点 / 空白上、选区碰到了被遮的词）：
      这一下就是"点在卡片外面"，关掉开着的卡片。点外面关卡片的那一处（LookupCard）
      不管字幕文字——按下那一刻还不知道是不是在查另一个词，查另一个词时卡片要直接换过去
    */
    const missed = () => {
      // 只关字幕里那一张：搜索框上方那张（docked，contextIndex < 0）不跟"点外面就关"，和以前一样留着
      const { status, contextIndex } = useLookupStore.getState()
      if (status !== 'idle' && contextIndex >= 0) closeLookup()
    }
    const onUp = (ev: MouseEvent) => {
      onMove(ev)
      stop()
      if (!picked) return missed()
      if (isMasked(index)) {
        const hidden = maskPlan[index]
        for (let k = picked.first; k <= picked.last; k++) if (hidden?.has(k)) return missed()
      }
      const span = spanOf(picked)
      lookUp(text.slice(span.start, span.end), index, span)
    }
    dragEnd.current?.()
    dragEnd.current = stop
    document.addEventListener('mousemove', onMove)
    document.addEventListener('mouseup', onUp)
  }

  /**
   * **双击一句 = 跳到这一句并从头播放。**
   *
   * 播放放在双击上而不是单击上：单击和拖选都是查词，手一滑就把视频带走是最烦人的误触。
   * 单击仍然是立刻查词（不为了等"会不会是双击"而拖延），所以双击的第一下会先弹出卡片——
   * 这里把它收掉：用户要的是播放，不是查词。
   *
   * 认的是**第一下按在哪一句**：卡片浮在字幕上、不推动任何一句，第二下本来就落在同一处；
   * 万一第二下落在了卡片上（卡片盖住的是别的句子，不会是这一句），也不改主意。
   */
  const onDoubleClick = (e: React.MouseEvent) => {
    if ((e.target as HTMLElement).closest('button, .ep-lookup-float, .ep-lookup')) return
    // 卡片和那一句之间的缝也算卡片（见 onMouseDown）：在那儿双击不播放
    if (inLookupFloat(e.clientX, e.clientY)) return
    const index = clickUnit.current
    if (index < 0 || !units[index]) return
    closeLookup()
    playUnit(index)
  }

  /** 自动字幕、没补上标点、自己也不带标点：断句只能按停顿切 */
  const unpunctuated = !punctuated && !ownPunctuation

  /** 第 i 句里要画成蓝底的那一段：正在拖的优先，其次是正开着卡片的那个词 */
  const markOf = (i: number) =>
    dragSpan?.unit === i ? dragSpan : hitSpan && lookupIndex === i ? hitSpan : null

  return (
    <section
      className="ep-transcript"
      aria-label="字幕"
      data-testid="transcript"
      data-status={status}
      data-video-id={captionsVideoId ?? ''}
      data-unit-count={units.length}
      data-cue-count={cueCount}
      /* 这一次加载是不是读的本地缓存。界面上不显示（设计稿的字幕信息只有三行），测试靠它分辨走了哪条路 */
      data-cached={cached}
      data-active-index={activeIndex}
      /* 遮盖控件收进了浮层，当前的模式和比例在这儿也挂一份：不点开浮层也看得出（测试同理） */
      data-mask-mode={maskMode}
      data-mask-ratio={maskRatio}
    >
      {/*
        字幕栏的头（v2.2，设计稿 Shadow）：小标签和「换一个视频」一行、视频标题、
        句数和字幕类型、「遮盖选项」。
        「换一个视频」回首屏——播放视图里没有链接输入框，这是换视频的唯一入口。
        它原先是标题下面的一个文字链接，要用的时候不好找；现在固定在这一栏的右上角，
        是个小号描边按钮：一眼找得到，又不和「继续」抢（不是墨色实底）。
      */}
      <header className="ep-transcript-title" data-testid="transcript-head">
        <div className="ep-transcript-top">
          <span className="ep-label">字幕</span>
          <button type="button" className="ep-btn ep-btn-small" data-testid="change-video" onClick={onChangeVideo}>
            <Icon name="arrow-left-right" size={14} />
            换一个视频
          </button>
        </div>
        <h1 data-testid="transcript-title">{title}</h1>
        <span className="ep-transcript-summary" data-testid="transcript-summary" data-source={source ?? ''}>
          {units.length} 句 · {source === 'auto' ? '自动字幕，断句可能不准' : sourceLabel}
        </span>
        <div className="ep-head-links">
          <button
            type="button"
            ref={optionsTrigger}
            className="ep-link"
            data-testid="mask-options"
            aria-haspopup="dialog"
            aria-expanded={optionsOpen}
            onClick={() => togglePopover('mask')}
          >
            遮盖选项
          </button>
        </div>

        {optionsOpen && (
          <OptionsPopover
            triggerRef={optionsTrigger}
            onClose={closeOptions}
            follow={follow}
            onFollow={setFollow}
            unitCount={units.length}
            sourceLabel={sourceLabel}
            hasWordTimings={hasWordTimings}
            source={source}
            punctuated={punctuated}
            ownPunctuation={ownPunctuation}
            punctLabel={punctLabel}
            punctuationError={punctuationError}
            onRepunctuate={() => void repunctuate()}
          />
        )}
      </header>

      {/*
        只有自动字幕时**把后果说出来**（v2.2，评估报告 B2）。

        断句主要靠标点。自动字幕没有标点、又没配 AI 补标点时只能按停顿切，
        句子会在词组中间断开——而以前这里只有一句"AI 解词还没配好"，
        用户会以为句子本来就该这么切。现在先说后果，再给两个出路。

        补标点失败是**可用降级**，不是错误：字幕还在、跟读照常，所以是黄色的提醒
        而不是红色（设计稿 Errors）。失败的具体原因接在正文后面——但「还没配 AI」
        这一种不接：正文和「去设置配置 AI」已经说的就是它，再来一行是重复（设计稿这一条
        只有标题、一句正文、两个按钮）。错误码留在 `data-code` 上，屏幕上不印。
      */}
      {source === 'auto' && (
        <StatusNote
          tone="warn"
          role="note"
          testId="auto-caption-note"
          code={punctuationError?.code}
          title="这个视频只有自动字幕，句子可能切得不准"
          actions={
            <>
              <button
                type="button"
                className="ep-btn ex-note-btn"
                data-testid="auto-caption-change"
                onClick={onChangeVideo}
              >
                换一个视频
              </button>
              {/* 等着钥匙串说明的那一刻 AI 服务是配好了的，不该再叫人去配置 */}
              {unpunctuated && !needsKeychain && (
                <button
                  type="button"
                  className="ep-btn ex-note-btn"
                  data-testid="auto-caption-settings"
                  onClick={openSettings}
                >
                  去设置配置 AI
                </button>
              )}
            </>
          }
        >
          {unpunctuated
            ? needsKeychain
              ? '自动字幕没有标点。想切得准，可以换一个有人工字幕的视频。'
              : '自动字幕没有标点。想切得准，可以换一个有人工字幕的视频，或者配置 AI 来补标点。'
            : punctuated
              ? '标点是 AI 补上的，个别句子仍然可能切错。想切得准，可以换一个有人工字幕的视频。'
              : '想切得准，可以换一个有人工字幕的视频。'}
          {punctuationError && !needsKeychain && punctuationError.code !== 'NO_LLM_KEY' && (
            <span className="ex-note-detail" data-testid="punctuation-note" data-code={punctuationError.code}>
              {punctuationError.message}
            </span>
          )}
        </StatusNote>
      )}

      {/*
        补标点要用存着的 AI 密钥，而这一版应用还没访问过钥匙串：主进程没碰钥匙串、
        先把字幕不带标点地给了回来。这里先说明系统会问什么（Keychain.dc.html），
        用户点了继续才真的去取密钥；「这次不用」就按现在的断句跟读，不影响别的。
      */}
      {status === 'ready' && needsKeychain && keychainSkipped !== punctuationError && (
        <KeychainNotice
          kind="use"
          testId="punctuation-keychain"
          continueLabel="继续，补标点"
          onContinue={() => void window.api.keychainConsent().then(() => repunctuate())}
          onSkip={() => setKeychainSkipped(punctuationError)}
        />
      )}

      {/* 第一次出字幕时的提示：点词能查词典（设计稿 Tips）。看过或者查过一次词之后不再出现 */}
      <Tip id="lookup" />

      {status === 'ready' && (
        <div className="ep-transcript-wrap">
          <div
            className="ep-transcript-body"
            data-testid="transcript-body"
            data-just-ready={justReady || undefined}
            ref={bodyRef}
            onMouseDown={onMouseDown}
            onDoubleClick={onDoubleClick}
            /*
              不是鼠标拖出来的选区（键盘 Shift + 方向键、辅助技术）：松手时按选区查。
              鼠标自己的那次松手挂在 document 上（拖到字幕区外面松手也要收得到），不走这里。
            */
            onMouseUp={() => {
              if (!dragEnd.current) lookUpSelection()
            }}
            onKeyUp={lookUpSelection}
          >
            {units.map((unit, i) => (
              <Fragment key={i}>
                {/*
                  **一句一行**。跟读本来就是一句一句地读，挤成一整段时当前句的标记
                  会横跨好几行、还和前后半句黏在一起。

                  文字和重播分开（v2.2，评估报告 E1）：以前整句是一个按钮，点一下从这句重播，
                  同一块文字又要支持划选查词——两个高频操作共用同一个点击区域，必然互相误触。
                  现在文字区域只管查词，重播在句尾那个小按钮上。
                */}
                <div
                  className="ep-sentence"
                  data-testid="sentence"
                  data-index={i}
                  data-active={i === activeIndex}
                  data-start-ms={unit.startMs}
                  data-end-ms={unit.endMs}
                  /*
                    本句由新讲话人开头（R0）。句首那个 `>>` 由 CSS 伪元素按这个属性画。

                    **刻意不把 `>>` 放进 unit.text**：那段文本同时是断句词数、
                    查词上下文和生词本 context 的来源，掺进记号三处都会错、且都不报错。
                  */
                  data-speaker-change={unit.speakerChange === true}
                  /* 这一句现在遮着没有（v2-M2 §4B）。界面断言仍然去量真实可见性，
                     这个属性只是让失败信息一眼看得出是哪一边错了 */
                  data-masked={isMasked(i)}
                >
                  <span className="ep-sentence-text" data-testid="sentence-text">
                    {/*
                      既不遮盖、也没有被查的词时原样铺一个字符串，不走分段渲染——
                      一百多句里绝大多数都是这种，没必要每句切一遍词。
                    */}
                    {isMasked(i) || markOf(i)
                      ? renderSentence(unit.text, isMasked(i) ? (maskPlan[i] ?? NO_MASK) : NO_MASK, markOf(i))
                      : unit.text}
                  </span>
                  {/*
                    句尾的重播按钮，在这一句右边留好的位置上。鼠标移到这一句上才显出来，键盘 Tab 到它时也显出来
                    （平时是透明的，不是不渲染——不然键盘用户根本到不了）。

                    ⚠️ 图标是 SVG、没有文字子节点：放成文字的话它会进这一句的 textContent，
                    框选整句复制时末尾多出一个字符。
                  */}
                  {/*
                    这一句自己的录音（只在有录音时出现，而且一直看得见，不用悬停）。
                    **只是播放入口**：点它不改当前句、不跳视频、不动播放器（v2.1 §6.1 的规矩）。
                    正在播的就是它时再点一次是停。
                    图标是 SVG、没有文字子节点，同样不进这一句的 textContent。
                  */}
                  {hasValidRecording(recordings, i, units) && (
                    <button
                      type="button"
                      className="ep-listen"
                      data-testid="sentence-listen"
                      data-index={i}
                      data-playing={listeningUnit === i || undefined}
                      aria-pressed={listeningUnit === i}
                      aria-label={listeningUnit === i ? `停止播放第 ${i + 1} 句的录音` : `听第 ${i + 1} 句你自己的录音`}
                      title="听你自己读的这一句（不会跳转视频）"
                      onClick={() => void recordListenUnit(i)}
                    >
                      <Icon name="volume-2" />
                    </button>
                  )}
                  <button
                    type="button"
                    className="ep-replay"
                    data-testid="sentence-replay"
                    aria-label={`从第 ${i + 1} 句重播`}
                    onClick={() => playUnit(i)}
                  >
                    <Icon name="rotate-ccw" />
                  </button>
                </div>
                {/*
                  查词结果**浮在被查的那一句正下方**（放不下就正上方），盖住旁边几句（设计稿 Lookup）。
                  查的位置和结果在同一处，「收藏」不用再去另一列的底下找。
                  DOM 上仍紧跟在那一句后面：Tab、读屏的顺序和以前一样；但它是 fixed 定位的，
                  不占字幕流的位置、也不被字幕栏裁切——开关、变高都不推动任何一句（摆法见 LookupCard 的 placeFloating）。
                */}
                {lookupOpen && lookupIndex === i && <LookupCard docked={false} />}
              </Fragment>
            ))}
          </div>
        </div>
      )}

      <p className="ep-transcript-foot" data-testid="transcript-foot">
        点一个词查词典，拖选查词组，双击一句从这句播放。鼠标移到某一句上，句尾会出现重播按钮。
      </p>
    </section>
  )
}
