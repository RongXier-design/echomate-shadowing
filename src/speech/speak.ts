/**
 * 离线朗读（v2.1-M2-5，TDD §5.4 的「B 保底」）。
 *
 * `speechSynthesis` 在渲染进程直接可用：**不新增依赖、不新增 IPC、不联网**。
 * 词典里 60,916 个词条一条音频都没有（§5.1），所以"能出声"这件事 100% 靠它。
 * **发音只有这一条路**：M2-5 曾加过在线真人音频，v2.1-M7-5e 整个删掉了
 * （dictionaryapi.dev 给的录音地址是 404，ADR-8）。
 *
 * 这个文件里**只有纯函数和一个很薄的控制器**。判断（选哪个语音、读什么文本、
 * 等多久算卡住）全部抽成纯函数，因为它们出错的表现都是"听起来不对"
 * ——而听感断言验不到（§2.4），只能靠把判断本身验住。
 */

/**
 * 挑一个英文语音。
 *
 * 顺序：`en-US` → `en-GB` → 任何 `en-*` → `null`（这台机器没有英语语音）。
 *
 * ⚠️ **`null` 要如实告诉用户，不许静默失败。** §5.4 写过：静默失败的表现是
 * "点了没反应"，那是最难查的一种。
 */
export function pickVoice(voices: SpeechSynthesisVoice[]): SpeechSynthesisVoice | null {
  const en = voices.filter((v) => v.lang.toLowerCase().startsWith('en'))
  if (en.length === 0) return null
  const norm = (v: SpeechSynthesisVoice) => v.lang.toLowerCase().replace('_', '-')
  return (
    en.find((v) => norm(v).startsWith('en-us')) ??
    en.find((v) => norm(v).startsWith('en-gb')) ??
    en[0]
  )
}

/**
 * 要读出来的文本。
 *
 * ⚠️ **弯撇号要归一成直撇号。** 合成器对 U+2019 的处理不一致，
 * 有的会把 `it’s` 读成 "it right single quotation mark s"。
 * 这和查询路径那边归一是同一个理由，只是那边为了查得到、这边为了读得对。
 */
export function speechText(term: string): string {
  return term.replace(/[’ʼ]/g, "'").replace(/\s+/g, ' ').trim()
}

/** 兜底等待的下限和上限（毫秒） */
const MIN_FALLBACK_MS = 1_500
const MAX_FALLBACK_MS = 60_000
/** 每个字符按多少毫秒估。约 8 字符/秒，比正常语速慢一截——故意估宽 */
const MS_PER_CHAR = 120

/**
 * 「`onend` 没来」的兜底等待时长，**按文本长度估**。
 *
 * ## 为什么不能用固定时长
 *
 * macOS 的 `speechSynthesis` 有 utterance 卡住不触发 `onend` 的已知毛病，
 * 所以必须有兜底把麦克风恢复回来。但兜底**估短了比没有还糟**：
 * 整句朗读读到一半麦就重新打开，于是后半句被麦收进去——
 * 正是这套机制要防的那件事，只不过换了个触发方式。
 * （2026-11-05 Xixi 指出；第一版方案写的就是固定时长。）
 *
 * 所以按字符数估，并且**故意估宽**（8 字符/秒，比正常语速慢一截，再加 1.5 秒底）。
 * 估宽的代价只是"真卡住时麦多关一会儿"，估窄的代价是"正常朗读被打断"——
 * 两者不对等。
 */
export function estimateSpeechMs(text: string): number {
  const n = speechText(text).length
  return Math.min(MAX_FALLBACK_MS, MIN_FALLBACK_MS + n * MS_PER_CHAR)
}

export interface SpeechDeps {
  synth: SpeechSynthesis
  /** 造一个 utterance。测试里换成假的 */
  makeUtterance(text: string): SpeechSynthesisUtterance
  /** 朗读开始 / 结束时各回调一次（界面据此显示「正在读」） */
  onStart(): void
  onEnd(): void
  setTimer(fn: () => void, ms: number): number
  clearTimer(id: number): void
}

/**
 * 朗读控制器。
 *
 * 它只保证两件事，而这两件事都是**坏起来静默**的那种：
 *
 * 1. **一次朗读最多发一次 `onEnd`。** `onend` / `onerror` / 兜底定时器
 *    三条路都可能回来，多发一次会把下一次朗读刚亮起来的「正在读」提前熄掉。
 * 2. **开始新一次之前先把上一次收掉。** 朗读中再点一次发音、或者点别的词，
 *    要 `cancel()` 旧的，并且**只发一次** `onEnd`——不是两次，也不是零次。
 */
export function createSpeaker(deps: SpeechDeps) {
  /** 当前这次朗读的收尾函数。null = 没有在读 */
  let finish: (() => void) | null = null
  /**
   * 第几次朗读。
   *
   * ⚠️ **不能只靠 `finish !== null` 判重。** `cancel()` 之后，被打断那次的
   * `onend` 还是会回来一下（规范如此），而那时 `finish` 指着的已经是
   * **新一次**的收尾函数了——于是旧的 onend 把新一次收掉，
   * 表现是：第二次朗读刚开口，麦就被打开了，后半句全被收进去。
   * （2026-11-05 "被打断的那次 onend 迟到回来"那条用例当场抓到的。）
   *
   * 所以每一次朗读拿一个号，回调只认自己那一号。
   */
  let round = 0

  /** 这一号的收尾。晚到的、不是自己这一号的，一律空操作 */
  const settleOf = (mine: number) => () => {
    if (mine !== round || finish === null) return
    const f = finish
    finish = null
    f()
  }

  return {
    get speaking(): boolean {
      return finish !== null
    },

    speak(rawText: string): void {
      const text = speechText(rawText)
      if (!text) return

      // 先把上一次收掉（它那一号作废），再清浏览器的朗读队列
      settleOf(round)()
      /*
        无条件 cancel，哪怕当前没有在读：浏览器队列里可能还压着别人排进去的
        utterance，不清的话会先把那条读出来。
      */
      deps.synth.cancel()

      const mine = ++round
      const settle = settleOf(mine)
      const u = deps.makeUtterance(text)
      const timer = deps.setTimer(settle, estimateSpeechMs(text))

      finish = () => {
        deps.clearTimer(timer)
        deps.onEnd()
      }
      u.onend = settle
      u.onerror = settle

      deps.onStart()
      deps.synth.speak(u)
    },

    /** 用户关卡片 / 组件卸载 / 换了个词。**必须保证麦恢复** */
    cancel(): void {
      if (finish === null) return
      settleOf(round)()
      deps.synth.cancel()
    },
  }
}

export type Speaker = ReturnType<typeof createSpeaker>
