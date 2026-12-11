import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { neighborsOf } from '@shared/explain-context'
import type { AiExplainInput, LookupKind } from '@shared/types'
import { DictBlock, SpeakIconButton, dictIpa, showsPron, wrapIpa } from './CardBody'
import { ExplainBlock } from './ExplainBlock'
import { Icon } from './Icon'
import { VocabCleanupNotice } from './VocabCleanupNotice'
import { FLOAT_GAP, inLookupFloat } from './lookupFloatZone'
import { useCaptionsStore } from '../store/captions'
import { useExplainStore } from '../store/explain'
import { useLookupStore } from '../store/lookup'
import { usePlayerStore } from '../store/player'
import { useSpeechStore } from '../store/speech'
import { useUiStore } from '../store/ui'

/** 卡片离窗口底边至少留这么多 */
const FLOAT_BOTTOM = 16
/** 摆在上方时，卡片离顶栏导航那条双线至少留这么多 */
const FLOAT_TOP = 8
/** 卡片最高这么高：再高就是一整屏的字，读的人找不到自己查的是什么了 */
const FLOAT_MAX = 560
/**
 * 挑上下时"下面够不够"的线：下面有这么多就放下面，不够而上面更大才放上面。
 *
 * 不按刚打开那一刻的高度比：那时卡片里往往只有一行「查词典…」，按它比几乎总是"下面放得下"，
 * 释义一到、讲解一长，已经摆在下面的卡片又不许翻上去（那也是在手底下挪东西），
 * 结果就是一张很矮、一出来就要内滚的卡片。按一张带释义的普通卡片的高度预留。
 */
const FLOAT_RESERVE = 360
/** 小三角离卡片左右边至少这么远：词贴着栏边时三角不跑到卡片的角上去 */
const ARROW_INSET = 14
/** 卡片左边让出的那 16px（.ep-lookup-float 的内边距，那条白画在这里），三角的横坐标要扣掉它才落在卡片里 */
const FLOAT_STRIP = 16

/**
 * 小三角要对准的横坐标（窗口坐标）：被查的那个词的中点。
 * 整句时对准那一句开头附近（整句的高亮从句首铺到句尾，中点可能在第三行的中间）。
 * 词组折了行就对第一行那一段的中点。找不到高亮（不该发生）就对这一句文字的开头。
 */
function anchorX(row: HTMLElement, sentence: boolean): number {
  const hit = row.querySelector<HTMLElement>('[data-testid="lookup-hit"]')
  const first = hit?.getClientRects()[0] ?? row.querySelector('[data-testid="sentence-text"]')?.getClientRects()[0]
  if (!first) return row.getBoundingClientRect().left + 24
  return sentence || !hit ? first.left + Math.min(24, first.width / 2) : first.left + first.width / 2
}

/** 被查的那一段（没有就是整句）还有没有一点露在字幕栏的可视区里 */
function anchorVisible(row: HTMLElement, viewTop: number, viewBottom: number): boolean {
  const hit = row.querySelector<HTMLElement>('[data-testid="lookup-hit"]')
  const rects = hit ? [...hit.getClientRects()] : [row.getBoundingClientRect()]
  return rects.some((r) => r.bottom > viewTop + 1 && r.top < viewBottom - 1)
}

/**
 * 把字幕里的查词卡片摆到那一句的正下方或正上方，返回收尾函数。
 *
 * 卡片（连同包着它的 `.ep-lookup-float`）在 DOM 上**仍是那一句后面的兄弟节点**——
 * Tab 顺序、读屏顺序和以前一样（那一句的重播 → 卡片里的控件 → 下一句），不用另外管焦点。
 * 只是外层 `position: fixed`：按窗口坐标摆，**不受字幕栏 overflow 的裁切**，
 * 可以伸出字幕栏、盖住下面的提示和搜索框（用户原话：「一个是高度不够」）。
 * fixed 只会被有 transform / filter / contain 的祖先截住，字幕栏往上的祖先一个都没有
 * （e2e 里有一条用例沿着祖先链逐个查，加了就会红）。
 *
 * 规则：
 *   1. 默认在那一句下面，一直可以长到离窗口底边 16px；
 *   2. 下面不到 {@link FLOAT_RESERVE} 而上面更大 → 放上面（底边对着那一句的顶），
 *      上面最高长到顶栏导航那条双线下面，不盖顶栏；
 *   3. 限高 = min(那一边的空间, 560px)，超出在卡片里滚（标题行 sticky，关闭一直够得着）。
 *
 * ⚠️ **上下只在这一次挑定**（换了词会重新调用）。之后释义到了、讲解长出来，
 * 卡片在自己那一边变高，放不下就内滚。已经摆在下面的卡片因为变高翻到上面，同样是在用户手底下挪东西。
 *
 * 跟着字幕走：字幕栏一滚（用户自己滚、视频播到下一句的自动跟随），按那一句的新位置挪卡片
 * （只改 transform，不改 top/left，不触发别的元素重排）。**被查的那个词滚出字幕栏可视区就关掉卡片**
 * （`onLost`）：fixed 的卡片不会被字幕栏裁掉，留着的话它会飘在字幕栏外面、指着一个看不见的词。
 * 窗口缩放、那一句折行变了：按挑定的那一边重算位置、宽度和限高。
 */
function placeFloating(
  float: HTMLElement,
  card: HTMLElement,
  arrow: HTMLElement,
  strip: HTMLElement,
  body: HTMLElement,
  row: HTMLElement,
  sentence: boolean,
  onLost: () => void,
): () => void {
  let side: 'below' | 'above' | null = null

  /** @param follow 是不是字幕滚动 / 尺寸变化带来的重摆（第一次摆的时候不关：那一句就是用户刚点的） */
  const place = (follow: boolean) => {
    // 播放页藏起来了（切到了生词本 / 复习）：量不出位置，也不算"滚走了"，回来时再摆
    if (body.offsetParent === null || body.clientHeight === 0) return
    const box = body.getBoundingClientRect()
    const viewTop = box.top + body.clientTop
    const viewBottom = viewTop + body.clientHeight
    if (follow && !anchorVisible(row, viewTop, viewBottom)) {
      onLost()
      return
    }

    const r = row.getBoundingClientRect()
    // 顶栏（报头 + 导航双线）的底：上方的卡片不越过它
    const ceiling = (document.querySelector('[data-testid="topbar"]')?.getBoundingClientRect().bottom ?? 0) + FLOAT_TOP
    const floor = document.documentElement.clientHeight - FLOAT_BOTTOM
    const below = floor - (r.bottom + FLOAT_GAP)
    const above = r.top - FLOAT_GAP - ceiling

    if (side === null) side = below >= FLOAT_RESERVE || below >= above ? 'below' : 'above'

    // 宽度和左右位置跟字幕栏那一列对齐（不含滚动条），和以前绝对定位时一样
    const left = box.left + body.clientLeft
    const width = body.clientWidth
    float.style.left = `${left}px`
    float.style.width = `${width}px`
    const y = side === 'below' ? r.bottom + FLOAT_GAP : r.top - FLOAT_GAP
    // 摆在上方时底边对着那一句的顶：往上长，靠近那一句的那条边不动
    float.style.transform = `translate3d(0, ${y}px, 0)${side === 'above' ? ' translateY(-100%)' : ''}`
    card.style.maxHeight = `${Math.min(Math.max(side === 'below' ? below : above, 0), FLOAT_MAX)}px`

    // 小三角：对准被查的词，夹在卡片左右两边往里一点
    const x = anchorX(row, sentence) - left
    arrow.style.left = `${Math.min(Math.max(x, FLOAT_STRIP + ARROW_INSET), width - ARROW_INSET)}px`

    /*
      左边那条白只画在卡片和字幕栏可视区重叠的那一段：它是为了盖住被压着的句子左边那条当前句竖线、
      不让点击穿到底下的句子——这两件事都只发生在字幕栏里。卡片伸出字幕栏时，伸出去那一段旁边是
      别的界面（自动字幕提示里的「换一个视频」、搜索框、字幕头），白条画过去会切掉它们一块、还挡住点击。
      用"从靠那一句的那条边量起"的偏移 + CSS 的 min(100% - 偏移, 到可视区边的距离)：
      卡片内容长高时 100% 跟着变，不用在这里量卡片有多高（滚动时少一次强制重排）。
    */
    if (side === 'below') {
      const skip = Math.max(0, viewTop - y)
      strip.style.top = `${skip}px`
      strip.style.bottom = 'auto'
      strip.style.height = `max(0px, min(calc(100% - ${skip}px), ${viewBottom - y - skip}px))`
    } else {
      const skip = Math.max(0, y - viewBottom)
      strip.style.top = 'auto'
      strip.style.bottom = `${skip}px`
      strip.style.height = `max(0px, min(calc(100% - ${skip}px), ${y - skip - viewTop}px))`
    }

    card.dataset.placement = side
    float.dataset.placement = side
  }

  place(false)
  const follow = () => place(true)
  /*
    滚动时同步挪：scroll 事件本来就是一帧一次，挪的是 fixed 元素的 transform，不引起字幕重排。
    不用 requestAnimationFrame 再推一帧——那样卡片会比字幕慢一帧，滚快了看得出在追
  */
  body.addEventListener('scroll', follow, { passive: true })
  window.addEventListener('resize', follow)
  // 字幕栏变高变矮、那一句折行变了（窗口变宽变窄）：按挑定的那一边重摆
  const ro = new ResizeObserver(follow)
  ro.observe(body)
  ro.observe(row)
  return () => {
    body.removeEventListener('scroll', follow)
    window.removeEventListener('resize', follow)
    ro.disconnect()
  }
}

/**
 * 按在卡片右边那条被字幕栏滚动条压着的地方时，不让字幕翻页。
 *
 * 字幕栏的滚动条是浮在内容上的那种（macOS 的 overlay scrollbar），右边 15px 宽、整条都接点击，
 * 而且画在它里面所有后代的上面——卡片 DOM 上在字幕栏里，fixed 也盖不过它。
 * 点在卡片最右边那一条（卡片的右内边距，空白）上，其实是点在滚动条的轨道上：字幕往下翻一页，
 * 被查的那一句翻出可视区，卡片跟着就关了——看着点的是卡片里面，结果卡片没了、字幕也跳了。
 * preventDefault 拦不住滚动条，改 overflow 也拦不住已经开始的翻页，只能翻一下就拨回去：
 * 按下到松手之后一小会儿（翻页是平滑滚动，松手时可能还没滚完），字幕一滚就拨回按下时的位置。
 * 代价：压在卡片上的那一段滚动条拖不动（拖卡片外面那一段照常）——那一段本来就被卡片挡着看不清。
 * 拨回发生在 scroll 事件里、画下一帧之前，看不到跳动；卡片跟随的那个 scroll 监听在它后面跑，量到的是拨回之后的位置。
 */
function holdScroll(scroller: HTMLElement) {
  const top = scroller.scrollTop
  const pin = () => {
    if (scroller.scrollTop !== top) scroller.scrollTop = top
  }
  const release = () => {
    document.removeEventListener('mouseup', release, true)
    setTimeout(() => scroller.removeEventListener('scroll', pin, true), 400)
  }
  scroller.addEventListener('scroll', pin, true)
  document.addEventListener('mouseup', release, true)
}

/**
 * 字幕里那张卡片怎么关：除了关闭按钮和 Esc，**在卡片外面按下鼠标也关**（用户原话：「点击外部无法直接关掉」）。
 *
 * 和两个小浮层（usePopoverDismiss）同一个思路：用 mousedown 不用 click，按下那一刻就关，
 * 那一下本身照常生效（点的是「继续」就照常继续）；卡片是浮着的，关掉不改变任何布局，第二下不会点偏。
 *
 * 和小浮层不一样的几处：
 *   · 点在字幕里的**文字**上不在这里关：那可能是在查另一个词——卡片直接换过去，不是先关再要点第二下。
 *     这一下最后没查成（点在标点、空白、被遮的词上）由字幕栏在松手时关（TranscriptPanel 的 onUp）。
 *   · 点在小浮层（播放选项 / 遮盖选项）里不关：那是盖在卡片上面的一层，在它里面操作不是"点卡片外面"。
 *   · 设置、确认框、上手引导的介绍这些模态层开着时一概不管：点的是它们里面的东西。
 *   · 窗口失焦**只在焦点进了视频（iframe）时**才关。点视频画面的鼠标事件到不了这个文档，只能这样认；
 *     切到别的应用（比如去查一下别的词典）回来卡片还在——小浮层收起来无所谓，卡片里可能是读了一半的讲解。
 * 不处理焦点：按下的那个东西自己拿焦点，和以前点关闭按钮之后一样。
 */
function useFloatingDismiss(enabled: boolean, floatRef: RefObject<HTMLElement | null>, close: () => void) {
  useEffect(() => {
    if (!enabled) return
    const onDown = (e: MouseEvent) => {
      const target = e.target as Element | null
      if (!target || !(target instanceof Element)) return
      const float = floatRef.current
      if (float?.contains(target)) return
      /*
        也按坐标认一次（见 inLookupFloat）：卡片和那一句之间那道放小三角的缝算卡片；
        卡片最右边压着字幕栏的浮动滚动条，点在那儿 target 是字幕栏——看着点的是卡片，卡片却关了
      */
      if (inLookupFloat(e.clientX, e.clientY)) {
        const scroller = float?.parentElement
        if (scroller && target === scroller) holdScroll(scroller)
        return
      }
      if (target.closest('[data-testid="sentence-text"], .ep-options')) return
      if (useUiStore.getState().settingsOpen) return
      if (target.closest('[aria-modal="true"], .modal-backdrop, .settings-backdrop, [data-testid="today-panel"]')) return
      close()
    }
    let timer: ReturnType<typeof setTimeout> | null = null
    const onBlur = () => {
      if (timer) clearTimeout(timer)
      // 等这一下在 iframe 里落定再看焦点去了哪；播放页 50ms 后会把焦点要回来，这里赶在它前面
      timer = setTimeout(() => {
        if (document.activeElement instanceof HTMLIFrameElement) close()
      }, 0)
    }
    /*
      捕获阶段：赶在 React 的处理之前看。设置、确认框的遮罩都在 React 的 onMouseDown 里关掉自己，
      冒泡到 document 时 settingsOpen 已经是 false、遮罩也卸了——点遮罩关设置会被误当成"点卡片外面"，
      卡片跟着关掉，「去设置」没了，设置关上后焦点无处可回，掉到 body 上。
      这里只读不拦（不 stopPropagation、不 preventDefault），那一下照常交给它本来的处理。
    */
    document.addEventListener('mousedown', onDown, true)
    window.addEventListener('blur', onBlur)
    return () => {
      if (timer) clearTimeout(timer)
      document.removeEventListener('mousedown', onDown, true)
      window.removeEventListener('blur', onBlur)
    }
  }, [enabled, floatRef, close])
}

const KIND_LABEL: Record<LookupKind, string> = {
  word: '单词',
  phrase: '词组',
  sentence: '句子',
}

/**
 * 查词卡片（v2.2，设计稿 Lookup）。
 *
 * ## 它在哪儿
 *
 * **浮在被查的那一句正下方**，盖在后面几句上面（`docked={false}`，由 TranscriptPanel 摆放，
 * 摆法见下面的 {@link placeFloating}）。v2.1 它在另一列的最底下，离划词的位置七百多像素，
 * 「收藏」按钮在窗口外面（评估报告 E2）。搜索框里查的词不来自任何一句，卡片就显示在
 * 搜索框上方（`docked={true}`，由 PlayPage 摆放）。两处是同一个组件、同一份状态，
 * 同一时刻只有一处会画出来。
 *
 * 字幕里那一张**不占字幕流的位置**（用户原话：「选字弹窗会改变高度，这样会导致有时候
 * 双击位置会改变」）。以前它插在字幕流里：一打开就把后面的句子往下推，词典结果到了、
 * 讲解一段段长出来又推一次，还会把自己滚进可视区——字幕在手底下移动，
 * 单击查词之后紧跟的第二下（双击一句 = 从这句播放）落到了别的句子上。
 * 现在打开、关闭、变高变矮，字幕里任何一句都不动，也不触发滚动。
 *
 * 它浮在窗口这一层（fixed），不被字幕栏的可视区限高；有投影、有指向被查的词的小三角，
 * 看得出是浮着的；点卡片外面就关（见 {@link useFloatingDismiss}）。
 *
 * ## 它有什么
 *
 * 标题行：单词、音标、朗读、类型标签、关闭。然后是词典释义，再是两个按钮：
 * 「收藏到生词本」是主要按钮，「AI 讲解」是次要按钮——词典离线、零成本、立刻就有，
 * 是这张卡片的正文；AI 是要配置、要花钱的加餐。没配置 AI 服务时在按钮下面直说，
 * 而不是等用户点了再报错。
 *
 * 卡片上**没有「原句」那一行**了：原句就在卡片正上方。这也顺带关掉了一个口子——
 * 遮盖开着时，那一行曾经要专门把同句里被遮的词再盖一遍，不然答案就从卡片里漏出去。
 *
 * ## ⚠️ 讲解不是这张卡片的一个状态（v2.1-M3-4）
 *
 * **词典块一直在，讲解块追加在它下面**（见 ExplainBlock）。
 * "AI 塌了会不会把词典带下去"不取决于谁记得写对条件——两者没有共用的状态。
 */
export function LookupCard({ docked }: { docked: boolean }) {
  const status = useLookupStore((s) => s.status)
  const dict = useLookupStore((s) => s.dict)
  const dictLoading = useLookupStore((s) => s.dictLoading)
  const pending = useLookupStore((s) => s.pending)
  const error = useLookupStore((s) => s.error)
  const saved = useLookupStore((s) => s.saved)
  const saving = useLookupStore((s) => s.saving)
  const save = useLookupStore((s) => s.save)
  const close = useLookupStore((s) => s.close)
  const contextIndex = useLookupStore((s) => s.contextIndex)
  const videoId = usePlayerStore((s) => s.videoId)
  const videoTitle = useCaptionsStore((s) => s.title)

  const explainStatus = useExplainStore((s) => s.status)
  const explainText = useExplainStore((s) => s.text)
  const startExplain = useExplainStore((s) => s.start)

  const voice = useSpeechStore((s) => s.voice)
  const openSettings = useUiStore((s) => s.openSettings)
  const settingsOpen = useUiStore((s) => s.settingsOpen)

  const open = status !== 'idle' && contextIndex < 0 === docked
  const term = pending?.term ?? ''

  /**
   * 配没配 AI 服务。卡片一打开就问一次（设置关上之后再问一次——用户可能刚配好）。
   * null = 还不知道：那时不显示"要先配置"那句话，免得闪一下。
   *
   * 只问"有没有 key"，不发任何模型请求（`settings:get` 是本地读）。
   */
  const [aiConfigured, setAiConfigured] = useState<boolean | null>(null)
  useEffect(() => {
    if (!open || settingsOpen) return
    let alive = true
    void window.api.getSettings().then((res) => {
      if (alive) setAiConfigured(res.ok ? res.settings.keySource !== 'none' : null)
    })
    return () => {
      alive = false
    }
  }, [open, settingsOpen])

  /**
   * 搜索框上方那一张（docked）：出现、变高时保证它整张看得见。
   * 它在自己那一栏里，滚的是那一栏，不碰字幕。`nearest`：已经看得全就一动不动。
   *
   * ⚠️ 字幕里那一张**不许**这样做：把自己滚进可视区就是在用户手底下挪字幕（见文件头）。
   * 它靠摆在上方 / 下方、限高内滚来保证看得见（placeFloating）。
   */
  const ref = useRef<HTMLDivElement>(null)
  /** 字幕里那一张外面包的一层（见下面 return 处的说明）。搜索框上方那张没有 */
  const floatRef = useRef<HTMLDivElement>(null)
  /** 指向被查的词的小三角，挂在外面那一层上（卡片自己限高内滚，伸出去的部分会被它裁掉） */
  const arrowRef = useRef<HTMLSpanElement>(null)
  /** 卡片左边那条白（只画在和字幕栏可视区重叠的那一段，见 placeFloating） */
  const stripRef = useRef<HTMLSpanElement>(null)
  useEffect(() => {
    if (open && docked) ref.current?.scrollIntoView({ block: 'nearest' })
  }, [open, docked, term, contextIndex, dictLoading, aiConfigured, explainStatus])

  /*
    字幕里那一张的位置：画出来之前就摆好（layout effect，不会先在错的地方闪一帧）。
    换了一个词 / 一句（pending 换了）重新挑上下；之后跟着字幕滚动、窗口尺寸重摆。
  */
  useLayoutEffect(() => {
    if (!open || docked || !pending) return
    const card = ref.current
    const float = floatRef.current
    const arrow = arrowRef.current
    const strip = stripRef.current
    const body = float?.parentElement
    const row = body?.querySelector<HTMLElement>(`[data-testid="sentence"][data-index="${contextIndex}"]`)
    if (!card || !float || !arrow || !strip || !body || !row) return
    return placeFloating(float, card, arrow, strip, body, row, pending.kind === 'sentence', close)
  }, [open, docked, pending, contextIndex, close])

  useFloatingDismiss(open && !docked, floatRef, close)

  if (!open || !pending) return null

  const kind = pending.kind
  const hasDict = !!dict && dict.entries.length > 0
  // 音标只在原样 / 大小写命中时给（见 showsPron）：词形还原命中时给的会是原形的音标
  const pron = hasDict && showsPron(dict) ? dictIpa(dict) : null

  /**
   * 这次解词交给主进程的东西。
   *
   * ⚠️ **搜索框里查的词不算"来自这个视频"**：`videoId` / `context` 都给 null。
   * DictSearch 刻意传空 context（见那边的注释），这里顺着它判断。
   * 硬塞上当前视频的话，之后在视频里查同一个词会得到一句
   * "这段讲解来自视频《当前这个》"——而它其实来自搜索框，不报错，只是在骗人。
   */
  const explainInput = (refresh: boolean): AiExplainInput | null => {
    if (!pending) return null
    const fromVideo = pending.context.trim() !== ''
    /*
      原句前后各两句（v2.1-M4-5）。点下按钮那一刻现取，不订阅 units：
      字幕在卡片开着时不会变，订阅只会让卡片多重渲染。
      ⚠️ 取的是 units[i].text——**完整原文**，不是屏幕上被遮盖之后的样子（同上面 context 的处理）。
    */
    const units = useCaptionsStore.getState().units
    const neighbors = fromVideo
      ? neighborsOf(
          units.map((u) => u.text),
          pending.unitIndex,
          pending.term,
        )
      : null
    return {
      term: pending.term,
      kind: pending.kind,
      context: fromVideo ? pending.context : null,
      videoId: fromVideo ? videoId : null,
      videoTitle: fromVideo ? videoTitle || null : null,
      neighbors,
      refresh,
    }
  }

  const runExplain = (refresh: boolean) => {
    const input = explainInput(refresh)
    if (input) void startExplain(input)
  }

  /**
   * 这一篇讲解**会不会跟着收藏存下来**（v2.1-M3-5）。
   *
   * 判据和 store 里那段**必须一致**：只有 `done` 且真的有正文（见 save()）。
   * 两边写歪了的表现是按钮说「收藏到生词本」、存下来却只有词典部分，
   * 或者反过来白写一句"讲解不会跟着存下来"——都不报错。
   */
  const explainSaves = explainStatus === 'done' && explainText.trim() !== ''

  /**
   * 讲解**不会**被收藏这件事要说出来（Xixi 2026-11-06 定，截图 24）。
   *
   * 屏幕上有半篇讲解（取消了 / 报错了）而收藏只存词典部分时才提：
   * 不说的表现是用户以为那半篇进了生词本，复习时才发现是空的。
   *
   * ⚠️ 判据里**必须带上"真的有正文"**：没配 key / key 被拒那两种情况下
   * 一个字都没生成，这时候提一句"讲解不会跟着存下来"是在说一件
   * 根本没发生的事（看截图 17 / 22 才发现的）。
   */
  const explainNotSaved = explainStatus !== 'idle' && explainText.trim() !== '' && !explainSaves

  /** 有东西可存：词典里有内容，或者有一篇跑完的讲解。和 store 的 save() 同一条判据 */
  const canSave = (!!dict && dict.entries.length > 0) || explainSaves

  const card = (
    <div
      ref={ref}
      className="ep-lookup"
      role="dialog"
      aria-label={kind === 'sentence' ? '这一句的查词结果' : `${term} 的词典释义`}
      data-testid="lookup-card"
      data-status={status}
      data-docked={docked}
      /* 字幕里那一张是浮层；摆在那一句的上方还是下方由 placeFloating 挂在 data-placement 上 */
      data-floating={!docked || undefined}
      /* 配没配 AI 服务，问到了才有值（'' = 还在问） */
      data-ai-configured={aiConfigured ?? ''}
    >
      <div className="ep-lookup-head">
        {/*
          词、音标、朗读是一组：一行放不下时音标和朗读整体折到第二行，
          不和别的挤在一起；类型和关闭始终在右上角。
        */}
        <div className="ep-lookup-main">
        {/* 整句太长，放不进 24px 的标题位：小一号、允许折行 */}
        <strong className="ep-lookup-term" data-testid="lookup-term" data-kind={kind}>
          {term}
        </strong>
        {/*
          音标只来自词典，并且标着来源（data-source）。原样 / 大小写命中时才有这一格：
          词典里有这个词但没收音标就如实说；词形还原命中时整格不出现（见 showsPron）。
        */}
        {pron && (
          <span className="ep-lookup-ipa" data-testid="lookup-pron" data-source={pron.source ?? ''}>
            {pron.ipa ? (
              <span data-testid="lookup-ipa">{wrapIpa(pron.ipa)}</span>
            ) : (
              <span data-testid="lookup-no-ipa">词典未收录音标</span>
            )}
          </span>
        )}
        {/*
          ⚠️ **读的是你选中的那个词**，不是词典命中的那个（Xixi 2026-11-05 定）：
          `stories` 读 stories 不读 story。查不到的词、整句也照样能读——朗读不依赖词典。
        */}
        <SpeakIconButton text={term} />
        </div>
        <span className="ep-lookup-kind" data-testid="lookup-kind">
          {KIND_LABEL[kind]}
        </span>
        <button
          type="button"
          className="ep-icon-btn"
          data-testid="lookup-close"
          aria-label="关闭"
          onClick={close}
        >
          <Icon name="x" />
        </button>
      </div>

      {voice === 'none' && (
        <p className="ep-lookup-note" data-testid="speak-unavailable">
          这台机器没有英语朗读语音，可以在「系统设置 → 辅助功能 → 朗读内容」里添加
        </p>
      )}

      {/*
        生词本 1,000 条清理提示（v2.1-M5-4，§8.2）。放在标题行下面：第一眼还是查的那个词。
        在排版流里、不是浮层，不挡下面的词典块；不该提示时整块 hidden、不占位。
      */}
      <VocabCleanupNotice />

      {/*
        ⚠️⚠️ **词典这一块在任何情况下都在这儿。**
        它不在讲解的状态机里：讲解正在生成 / 被取消 / 报错，这一块一个字都不动
        （§5.5 的硬要求 + §5.3e ⑤ 的教训）。
      */}
      {dictLoading && <p className="ep-lookup-note">查词典…</p>}

      {!dictLoading && hasDict && <DictBlock dict={dict} />}

      {/*
        查不到 / 整句：按 §5.3a 做成**正常的下一步**，不是报错样式。
        ⚠️ 整句本来就跳过词典（§5.3），所以它和"查不到"不走同一段文案。
      */}
      {!dictLoading && !hasDict && (
        <p className="ep-lookup-note" data-testid="dict-miss">
          {kind === 'sentence'
            ? '整句交给 AI 解析更合适。'
            : kind === 'phrase'
              ? '词典里没有这个词组，可以让 AI 解释一下。'
              : '词典里没有这个词，可以让 AI 解释一下。'}
        </p>
      )}

      {/* 词典查询自己出错（罕见）。⚠️ 和 AI 的错误块是两回事，别共用一个 testid */}
      {error && (
        <div className="alert inline" data-testid="dict-error" role="alert" data-code={error.code}>
          <p>{error.message}</p>
        </div>
      )}

      <div className="ep-lookup-actions">
        {/*
          ⚠️ **什么都没有的卡片不给收藏**（Xixi 2026-11-03 定）：收了等于往
          复习队列里塞一条空卡。判据是**有没有东西可存**（`canSave`）：
          整句和"词典查不到的词"没有词典内容，但讲解跑完了就可以收藏。
        */}
        {canSave ? (
          <button
            type="button"
            className="ep-btn primary"
            data-testid="lookup-save"
            data-saved={saved}
            data-dict-only={explainNotSaved}
            /* 快照真的会被存下来时挂出来：用例不必靠读按钮文案去推断 */
            data-with-explain={explainSaves}
            disabled={saved || saving}
            onClick={() => void save(videoId)}
          >
            {saved
              ? '已收藏 ✓'
              : saving
                ? '收藏中…'
                : explainNotSaved
                  ? '收藏（仅词典部分）'
                  : '收藏到生词本'}
          </button>
        ) : (
          <span className="ep-lookup-note" data-testid="lookup-save-blocked">
            {kind === 'sentence'
              ? '先让 AI 解析一下再收藏'
              : '词典里没有这个词，先让 AI 解释一下再收藏'}
          </span>
        )}

        {/*
          ⚠️ 「AI 讲解」只在**还没有讲解**时出现。
          讲解已经在屏幕上之后，该点的是讲解块里就近的「取消」/「重新解词」——
          这里再留一个按钮会让人分不清哪个是哪个，还会把已生成的内容冲掉。
        */}
        {explainStatus === 'idle' && (
          <button
            type="button"
            className="ep-btn"
            data-testid="lookup-ai"
            onClick={() => runExplain(false)}
          >
            AI 讲解
          </button>
        )}

        {explainNotSaved && canSave && (
          <span className="ep-lookup-note" data-testid="lookup-save-dict-only">
            {saved ? '讲解没有跟着存下来' : '讲解不会跟着存下来'}
          </span>
        )}
      </div>

      {/*
        没配置 AI 服务：在按钮下面直说，并给出去处（评估报告 E2）。
        以前主按钮就是「AI 解词」，没配置时点它只会得到一条报错。
      */}
      {aiConfigured === false && explainStatus === 'idle' && (
        <span className="ep-lookup-note" data-testid="lookup-ai-hint">
          AI 讲解要先配置 AI 服务。
          <button type="button" className="ep-link" data-testid="lookup-ai-settings" onClick={openSettings}>
            去设置
          </button>
        </span>
      )}

      {/* 讲解：在卡片里往下展开 */}
      <ExplainBlock currentVideoId={videoId} onStart={runExplain} />
    </div>
  )

  if (docked) return card

  /*
    字幕里那一张外面再包一层，由它浮起来（fixed 定位、层级都在它身上），它左边让出 16px 画一条白：
    被盖住的句子如果是当前句，它左边那条 2px 的墨色竖线会从卡片旁边露出来，像是"卡片底下那一句在播"。

    ⚠️ 这条白必须是**真的元素**，不能是卡片的影子：影子不接点击，点在那条白上
    其实点到的是底下被盖住的那一句——双击就播放了一句用户看不见的句子。
    也不能是卡片里的伪元素：卡片自己限高内滚（overflow），伸出卡片的部分会被裁掉。
    但它**只画在字幕栏可视区里那一段**（placeFloating 量）：卡片伸出字幕栏时，旁边那 16px 是别的界面，
    外面这一层本身透明、不接点击（pointer-events: none），点得到旁边的按钮。
    小三角同理挂在这一层上。TranscriptPanel 把这一层和卡片一样当成"不是句子"，单击、双击都不理；
    点外面关卡片（useFloatingDismiss）也把白条、小三角算作卡片里面。
  */
  return (
    <div ref={floatRef} className="ep-lookup-float" data-testid="lookup-float">
      <span ref={stripRef} className="ep-lookup-strip" data-testid="lookup-strip" aria-hidden="true" />
      {card}
      {/* 纯装饰：读屏从 dialog 的名字就知道查的是哪个词 */}
      <span ref={arrowRef} className="ep-lookup-arrow" data-testid="lookup-arrow" aria-hidden="true" />
    </div>
  )
}
