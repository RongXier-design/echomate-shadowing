import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { DictLookupResponse, LookupCard, VocabResponse } from '@shared/types'
import { useExplainStore } from '../../src/store/explain'
import { useLookupStore } from '../../src/store/lookup'

/**
 * 查词 store 的几件**界面层看不见**的事（v2.1-M2-3）。
 *
 * ## 为什么非要这一层用例
 *
 * 破坏验证 ⑤ 把"整句不查词典"那行判断删掉，**e2e 全绿**——因为整句拿去查
 * 词典本来也查不到，两种写法在界面上长得一模一样。可它不是没有区别：
 * 每选中一个句子就白发一次 IPC。这种"只有调用次数能证明"的事，
 * 只有在 store 这一层才看得见。
 *
 * （记忆点：替身不发真实请求，请求形状验不到。这里是它的另一面——
 * **请求发没发出去，只有数调用次数才知道**。）
 */

const dictLookup = vi.fn<(term: string) => Promise<DictLookupResponse>>()
const saveVocab = vi.fn<(card: LookupCard) => Promise<VocabResponse>>()
/** 换词 / 关卡片时 store 会掐掉在飞的解词（见 lookup store 的 reset 调用） */
const cancelAiExplain = vi.fn<(requestId: string) => Promise<void>>()

const hit = (term: string): DictLookupResponse => ({
  ok: true,
  result: {
    term,
    step: 'exact',
    entries: [{ word: term, phonetic: `/${term}/`, translation: `${term} 的释义` }],
    expandedTo: null,
    expandedNote: null,
    also: [],
  },
})

beforeEach(() => {
  dictLookup.mockReset()
  saveVocab.mockReset()
  dictLookup.mockImplementation(async (t) => hit(t))
  saveVocab.mockResolvedValue({ ok: true } as VocabResponse)
  // store 直接打 window.api，没有注入点；这里把那一层换掉就够了
  cancelAiExplain.mockReset()
  cancelAiExplain.mockResolvedValue(undefined)
  ;(globalThis as unknown as { window: unknown }).window = {
    /*
      ⚠️ 这里**故意没有** `dictAudio`（v2.1-M7-5e 删了在线真人发音，ADR-8）：
      store 要是还去调它，`queryDict` 会当场抛 TypeError，所有查词的用例都红。
    */
    api: { dictLookup, saveVocab, cancelAiExplain },
  }
  useLookupStore.getState().close()
  // 讲解 store 是模块级单例，上一条用例设过的状态会漏到下一条
  useExplainStore.getState().reset()
})

describe('queryDict', () => {
  it('单词：查一次词典，结果进 store', async () => {
    useLookupStore.getState().select('college', 'I went to college.')
    await useLookupStore.getState().queryDict()

    expect(dictLookup).toHaveBeenCalledTimes(1)
    expect(dictLookup).toHaveBeenCalledWith('college')
    expect(useLookupStore.getState().dict?.entries[0].word).toBe('college')
    expect(useLookupStore.getState().status).toBe('ready')
  })

  /**
   * ⚠️⚠️ **整句一次 IPC 都不许发。**
   *
   * §5.3 定了选中整句跳过词典、直接给 AI 入口。界面上验不到这件事
   * （整句查词典也是空结果，文案一模一样），只有调用次数能证明。
   */
  it('整句：一次都不查词典', async () => {
    const sentence = 'I never graduated from college.'
    useLookupStore.getState().select(sentence, sentence)
    expect(useLookupStore.getState().pending?.kind).toBe('sentence')

    await useLookupStore.getState().queryDict()

    expect(dictLookup).not.toHaveBeenCalled()
    expect(useLookupStore.getState().dict).toBeNull()
    // 卡片仍然要打开 —— 里面放的是 AI 入口
    expect(useLookupStore.getState().status).toBe('ready')
  })

  /**
   * 连着选两个词时，先发出去的那次结果不许贴到后选的词上。
   * 词典快，但"快"不等于"没有竞态"。
   */
  it('查的过程中换了词，旧结果丢掉', async () => {
    let release = () => {}
    dictLookup.mockImplementationOnce(
      (t) =>
        new Promise<DictLookupResponse>((resolve) => {
          release = () => resolve(hit(t))
        }),
    )

    useLookupStore.getState().select('first', 'ctx')
    const flying = useLookupStore.getState().queryDict()

    // 第一次还没回来，用户又选了另一个词
    useLookupStore.getState().select('second', 'ctx')
    release()
    await flying

    expect(useLookupStore.getState().dict).toBeNull()
  })
})

describe('收藏', () => {
  it('纯词典结果存成 ai 为 null 的卡，而且不含词典内容', async () => {
    useLookupStore.getState().select('college', 'I went to college.')
    await useLookupStore.getState().queryDict()
    await useLookupStore.getState().save('vid-1')

    expect(saveVocab).toHaveBeenCalledTimes(1)
    const card = saveVocab.mock.calls[0][0]
    expect(card.ai).toBeNull()
    expect(card.term).toBe('college')
    expect(card.videoId).toBe('vid-1')
    // 音标存一份兜底；释义**不存**（显示时重查，见 DictLookupResult 的注释）
    expect(card.pronunciation.ipa).toBe('/college/')
    expect(card.senses).toEqual([])
    expect(card.expressions).toEqual([])
    expect(useLookupStore.getState().saved).toBe(true)
  })

  /** 句子没有 AI 讲解时不收：复习时它什么都显示不出来（Xixi 2026-11-03 定） */
  it('整句没有 AI 讲解时不收藏', async () => {
    const sentence = 'I never graduated from college.'
    useLookupStore.getState().select(sentence, sentence)
    await useLookupStore.getState().queryDict()
    await useLookupStore.getState().save('vid-1')

    expect(saveVocab).not.toHaveBeenCalled()
    expect(useLookupStore.getState().saved).toBe(false)
  })

  it('词典查不到的词也不收藏（没有任何内容可存）', async () => {
    dictLookup.mockResolvedValueOnce({
      ok: true,
      result: { term: 'zzzzqq', step: null, entries: [], expandedTo: null, expandedNote: null, also: [] },
    })
    useLookupStore.getState().select('zzzzqq', 'ctx')
    await useLookupStore.getState().queryDict()
    await useLookupStore.getState().save('vid-1')

    // 存一张空卡等于往复习队列里塞一条什么都没有的东西
    expect(saveVocab).toHaveBeenCalledTimes(0)
  })
})

/*
 * 这里曾有「在线真人音频预取」一组 5 条（v2.1-M2-5），v2.1-M7-5e 随功能一起删了（ADR-8）。
 */

/**
 * 讲解随收藏存入（v2.1-M3-5 §6.8）。
 *
 * ## 为什么这一组必须在 store 层
 *
 * "存进去的是哪一篇"在界面上**看不见**：按钮文案一样、`已收藏 ✓` 一样，
 * 只有数 `saveVocab` 收到的那张卡才知道。而错法全是不报错的那种：
 *   · 半截讲解（取消 / 报错）也拷进去 → 复习时看不出它是断的；
 *   · 跑完了却没拷 → 用户以为收藏了讲解，复习时是空的。
 */
describe('讲解快照随收藏存入', () => {
  /** 装作讲解已经跑完（store 是模块级单例，直接设状态即可） */
  const explainDone = (text = '**核心意思**：泛指高等院校') => () =>
    useExplainStore.setState({
      status: 'done',
      text,
      model: 'fake-model',
      promptVersion: 1,
      requestId: 'req-1',
    })

  /**
   * 走一遍真实顺序：划词 → 查词典 → 解词 → 收藏。
   *
   * ⚠️ 讲解的状态必须设在 `queryDict` **之后**：换词时 store 会
   * `reset()` 掉讲解（M3-4 §6.7 那条"新词的释义下面挂着上一个词的讲解"），
   * 设在前面的话这一下就被清掉了——用例会红在"没存讲解"上，而产品是对的。
   */
  async function lookupAndSave(
    term = 'college',
    context = 'I went to college.',
    explain?: () => void,
  ) {
    useLookupStore.getState().select(term, context)
    await useLookupStore.getState().queryDict()
    explain?.()
    await useLookupStore.getState().save('vid-1')
  }

  it('done → 讲解全文、模型、版本号都进卡片', async () => {
    await lookupAndSave('college', 'I went to college.', explainDone())

    const card = saveVocab.mock.calls[0][0]
    expect(card.explain).not.toBeNull()
    expect(card.explain!.text).toBe('**核心意思**：泛指高等院校')
    expect(card.explain!.model).toBe('fake-model')
    expect(card.explain!.promptVersion).toBe(1)
    // 词典那一部分照旧（讲解是追加的，不是替换）
    expect(card.pronunciation.ipa).toBe('/college/')
  })

  /**
   * ⚠️⚠️ 半截讲解一个字都不许进生词本（和"不入缓存"同一条规矩，§6.5）。
   * 这一边更难发现：生词本里的半篇是**复习时**才翻到的，那时早就没人记得
   * 当初点过取消——看上去就是"这个词的讲解本来就这么短"。
   */
  it('取消留下的半篇不拷，但词典部分照样存', async () => {
    await lookupAndSave('college', 'I went to college.', () =>
      useExplainStore.setState({ status: 'cancelled', text: '前半截', model: 'm', promptVersion: 1 }),
    )

    expect(saveVocab).toHaveBeenCalledTimes(1)
    expect(saveVocab.mock.calls[0][0].explain).toBeNull()
  })

  it('正在生成时收藏 → 不拷（还没跑完）', async () => {
    await lookupAndSave('college', 'I went to college.', () =>
      useExplainStore.setState({ status: 'streaming', text: '正在生成的半篇', requestId: 'req-1' }),
    )
    expect(saveVocab.mock.calls[0][0].explain).toBeNull()
  })

  it('报错留下的半篇不拷', async () => {
    await lookupAndSave('college', 'I went to college.', () =>
      useExplainStore.setState({
        status: 'error',
        text: '出错前的半篇',
        error: { code: 'LLM_NETWORK', message: 'x' },
      }),
    )
    expect(saveVocab.mock.calls[0][0].explain).toBeNull()
  })

  /** 没配 key / key 被拒：status 会到 error，但**一个字都没生成** */
  it('done 但正文是空白 → 不拷（不存一张"由 AI 生成"却空无一物的卡）', async () => {
    await lookupAndSave('college', 'I went to college.', () =>
      useExplainStore.setState({ status: 'done', text: '   \n ', model: 'm', promptVersion: 1 }),
    )
    expect(saveVocab.mock.calls[0][0].explain).toBeNull()
  })

  /**
   * ⚠️ 版本号没拿到时存 `0`（= 不知道），刻意不编一个 `1`。
   * 编出来的版本号在 M4 加一那天就开始撒谎，而它只在日后排查时把人带偏。
   */
  it('start 的回话还没到（promptVersion 为 null）→ 存 0，不编一个真版本号', async () => {
    await lookupAndSave('college', 'I went to college.', () =>
      useExplainStore.setState({ status: 'done', text: '讲解正文', model: 'm', promptVersion: null }),
    )
    expect(saveVocab.mock.calls[0][0].explain!.promptVersion).toBe(0)
  })

  /**
   * ## 整句和"词典查不到的词"重新可收藏（v2.1-M3-5）
   *
   * M3-4 期间它们一律收不了（Xixi 当时接受了这个代价）：那会儿讲解还没拷进来，
   * 收了就是一张空卡。现在判据是**有没有东西可存**。
   */
  it('整句 + 跑完的讲解 → 收得了', async () => {
    const sentence = 'I never graduated from college.'
    await lookupAndSave(sentence, sentence, explainDone('这句的语气是自嘲'))

    expect(saveVocab).toHaveBeenCalledTimes(1)
    const card = saveVocab.mock.calls[0][0]
    expect(card.kind).toBe('sentence')
    expect(card.explain!.text).toBe('这句的语气是自嘲')
    // 整句不查词典，所以音标那一份是空的——这是对的，不是漏了
    expect(card.pronunciation.source).toBeNull()
  })

  it('词典查不到的词 + 跑完的讲解 → 收得了', async () => {
    dictLookup.mockResolvedValueOnce({
      ok: true,
      result: { term: 'zzzzqq', step: null, entries: [], expandedTo: null, expandedNote: null, also: [] },
    })
    await lookupAndSave('zzzzqq', 'ctx', explainDone('这个词词典里没有，但它的意思是…'))

    expect(saveVocab).toHaveBeenCalledTimes(1)
    expect(saveVocab.mock.calls[0][0].explain).not.toBeNull()
  })

  it('整句没有讲解时仍然不收藏（这条规矩没松）', async () => {
    const sentence = 'I never graduated from college.'
    await lookupAndSave(sentence, sentence)
    expect(saveVocab).not.toHaveBeenCalled()
  })

  /**
   * ⚠️ 换一个词之后，上一个词的讲解不许跟着新词存进去。
   * `queryDict` 里那一下 `reset()` 就是为这件事（M3-4 §6.7），
   * 这里从收藏这一侧再钉一遍：两块内容各自都对，合起来是错的。
   */
  it('换了词之后，上一个词的讲解不会被当成新词的', async () => {
    await lookupAndSave('college', 'I went to college.', explainDone('college 的讲解'))
    expect(saveVocab.mock.calls[0][0].explain).not.toBeNull()

    await lookupAndSave('bank', 'I went to the bank.')
    expect(saveVocab).toHaveBeenCalledTimes(2)
    expect(saveVocab.mock.calls[1][0].term).toBe('bank')
    expect(saveVocab.mock.calls[1][0].explain).toBeNull()
  })
})

/**
 * v2.2：单击一个词就直接查，没有中间那个气泡了。于是 `select` 多了两条规矩。
 */
describe('select（v2.2）', () => {
  it('记下这段文字在第几句、句子里的哪一段——界面据此摆卡片、标蓝底', () => {
    const ok = useLookupStore.getState().select('rhythm', 'I copied the rhythm.', 4, { start: 13, end: 19 })
    expect(ok).toBe(true)
    const s = useLookupStore.getState()
    expect(s.pending).toMatchObject({ term: 'rhythm', kind: 'word', unitIndex: 4, span: { start: 13, end: 19 } })
    expect(s.contextIndex).toBe(4)
  })

  it('搜索框里查的词不来自任何一句：unitIndex 是 -1，不标位置', () => {
    useLookupStore.getState().select('serendipity', '')
    expect(useLookupStore.getState().pending).toMatchObject({ unitIndex: -1, span: null })
    expect(useLookupStore.getState().contextIndex).toBe(-1)
  })

  /** 一次没选中东西的点击（全是标点 / 空白）不该把正开着的查词结果关掉 */
  it('清理完是空的：返回 false，而且不动现有的待查项', () => {
    useLookupStore.getState().select('college', 'I went to college.', 2, { start: 10, end: 17 })
    const before = useLookupStore.getState().pending

    expect(useLookupStore.getState().select('  ,.  ', 'whatever', 5, { start: 0, end: 3 })).toBe(false)
    expect(useLookupStore.getState().pending).toBe(before)
    expect(useLookupStore.getState().contextIndex).toBe(2)
  })
})
