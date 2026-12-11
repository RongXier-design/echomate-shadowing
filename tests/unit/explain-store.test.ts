import type { AiExplainInput, AiExplainPush, AiExplainStartResponse } from '@shared/types'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useExplainStore } from '../../src/store/explain'

/**
 * AI 讲解的渲染进程状态机（v2.1-M3-4，TDD §6.3 / §6.7）。
 *
 * ## 这一组为什么重要
 *
 * 这一层的四件事**错了都不报错**，而且 e2e 很难分辨：
 *   · 不比 requestId → 前一个词的分片贴进后一张卡片（两块内容各自都对）；
 *   · `done` 不用权威全文覆盖 → 漏一片的表现是"讲解少一段"；
 *   · 回话比第一片晚到时顺手设了 status → 缓存命中的讲解永远转着圈；
 *   · 重复订阅 → 每一片被处理 N 遍（M3-3 的 e2e 真踩过）。
 *
 * 替身不只是"能跑"：它要能**控制到达顺序**，不然第三条根本构造不出来。
 */

const startAiExplain = vi.fn<(id: string, input: AiExplainInput) => Promise<AiExplainStartResponse>>()
const cancelAiExplain = vi.fn<(id: string) => Promise<void>>()

/** 订阅过的回调。⚠️ 用数组而不是单个变量：**重复订阅**这件事才看得见 */
let handlers: Array<(p: AiExplainPush) => void> = []
let unsubscribed = 0

const WORD: AiExplainInput = { term: 'college', kind: 'word', context: 'I went to college.' }

const okResponse = (over: Partial<Extract<AiExplainStartResponse, { ok: true }>> = {}) =>
  ({
    ok: true,
    requestId: 'ignored',
    source: 'model',
    key: 'college',
    kind: 'word',
    term: 'college',
    model: 'fake-model',
    folded: null,
    origin: null,
    ...over,
  }) as AiExplainStartResponse

/** 当前这次解词的 id（store 自己生成的那个） */
const id = () => useExplainStore.getState().requestId ?? ''
const push = (p: AiExplainPush) => handlers.forEach((h) => h(p))

beforeEach(() => {
  startAiExplain.mockReset()
  cancelAiExplain.mockReset()
  cancelAiExplain.mockResolvedValue(undefined)
  startAiExplain.mockResolvedValue(okResponse())
  ;(globalThis as unknown as { window: unknown }).window = {
    api: {
      startAiExplain,
      cancelAiExplain,
      onAiExplain: (fn: (p: AiExplainPush) => void) => {
        handlers.push(fn)
        return () => {
          unsubscribed++
          handlers = handlers.filter((h) => h !== fn)
        }
      },
    },
  }
  /*
    ⚠️ 先 reset 再把计数清零：store 的订阅是**模块级**的，上一条用例留下的那个
    要在这里退掉，而那次退订不该算进这条用例的账上。
    （顺序反了的表现是"退订次数"莫名多一次——这条用例自己就踩过。）
  */
  useExplainStore.getState().reset()
  handlers = []
  unsubscribed = 0
})

describe('一次正常的解词', () => {
  it('分片边到边拼，done 时用权威全文覆盖', async () => {
    await useExplainStore.getState().start(WORD)
    expect(useExplainStore.getState().status).toBe('streaming')

    push({ type: 'chunk', requestId: id(), text: '第一段' })
    push({ type: 'chunk', requestId: id(), text: '第二段' })
    expect(useExplainStore.getState().text).toBe('第一段第二段')

    push({ type: 'done', requestId: id(), text: '第一段第二段第三段' })
    expect(useExplainStore.getState().status).toBe('done')
    expect(useExplainStore.getState().text).toBe('第一段第二段第三段')
  })

  /**
   * ⚠️⚠️ **`done` 必须覆盖，不是追加。**
   * 中间漏一片时，覆盖的表现是"界面上的文本 === 库里的文本"照样成立；
   * 追加（或者干脆不处理 done.text）的表现是**讲解少了一段，不报错**。
   */
  it('中间漏了一片，done 的全文把它补回来', async () => {
    await useExplainStore.getState().start(WORD)
    push({ type: 'chunk', requestId: id(), text: 'AAA' })
    // 第二片丢了（真实世界里：窗口正在重载、推送被丢掉）
    push({ type: 'done', requestId: id(), text: 'AAABBBCCC' })

    expect(useExplainStore.getState().text).toBe('AAABBBCCC')
  })

  it('start 的回话带回 source / 模型名 / 折叠关系', async () => {
    startAiExplain.mockResolvedValue(
      okResponse({
        source: 'cache',
        model: 'gpt-4o',
        folded: { from: 'went', to: 'go', kind: 'p', kindLabel: '过去式' },
      }),
    )
    await useExplainStore.getState().start(WORD)

    const s = useExplainStore.getState()
    expect(s.source).toBe('cache')
    expect(s.model).toBe('gpt-4o')
    expect(s.folded?.kindLabel).toBe('过去式')
  })
})

describe('分片和 requestId 对不上', () => {
  /**
   * ⚠️ 用户连点两个词：主进程那边已经 abort 了前一条，但**中间那一片可能已经
   * 在路上**（abort 发生在网络那一侧）。不比 id 的表现是前一个词的讲解贴进了
   * 后一张卡片——两块内容各自都对，合起来是错的，而且不报错。
   */
  it('上一次解词的残片不许贴进这一次', async () => {
    await useExplainStore.getState().start(WORD)
    const first = id()
    push({ type: 'chunk', requestId: first, text: '属于第一个词' })

    await useExplainStore.getState().start({ ...WORD, term: 'graduated' })
    expect(useExplainStore.getState().text).toBe('')

    // 第一次的残片现在才到
    push({ type: 'chunk', requestId: first, text: '迟到的残片' })
    push({ type: 'done', requestId: first, text: '第一个词的全文' })

    expect(useExplainStore.getState().text).toBe('')
    expect(useExplainStore.getState().status).toBe('streaming')
  })

  it('还没开始解词时收到推送 → 丢掉，不许凭空冒出一块讲解', () => {
    push({ type: 'chunk', requestId: 'whatever', text: '来历不明' })
    expect(useExplainStore.getState().status).toBe('idle')
    expect(useExplainStore.getState().text).toBe('')
  })
})

describe('回话和第一片的到达顺序', () => {
  /**
   * ⚠️⚠️ 命中缓存那条路**几乎总是**这个顺序：主进程同步 yield 一整篇，
   * `done` 先到，invoke 的 promise 后 resolve。
   * 回话里顺手把 status 设回 `streaming` 的表现是：
   * **缓存命中的讲解在屏幕上永远转着圈**，文字明明已经全在那儿了，而且不报错。
   */
  it('done 比 start 的回话先到 → 回话只写元数据，不把状态推回"正在生成"', async () => {
    let resolveStart: (r: AiExplainStartResponse) => void = () => {}
    startAiExplain.mockImplementation(
      () => new Promise<AiExplainStartResponse>((r) => (resolveStart = r)),
    )

    const flying = useExplainStore.getState().start(WORD)
    // 这时候 requestId 已经有了（渲染进程自己生成的，不用等回话——§6.3）
    expect(id()).not.toBe('')
    push({ type: 'done', requestId: id(), text: '库里那一整篇' })
    expect(useExplainStore.getState().status).toBe('done')

    resolveStart(okResponse({ source: 'cache' }))
    await flying

    expect(useExplainStore.getState().status).toBe('done')
    expect(useExplainStore.getState().text).toBe('库里那一整篇')
    expect(useExplainStore.getState().source).toBe('cache')
  })

  it('等回话的工夫用户又点了别的词 → 这次的回话整个作废', async () => {
    let resolveStart: (r: AiExplainStartResponse) => void = () => {}
    startAiExplain.mockImplementationOnce(
      () => new Promise<AiExplainStartResponse>((r) => (resolveStart = r)),
    )

    const flying = useExplainStore.getState().start(WORD)
    await useExplainStore.getState().start({ ...WORD, term: 'graduated' })

    resolveStart(okResponse({ source: 'cache', model: '旧词的模型' }))
    await flying

    // 第二次的回话（mockResolvedValue 那个）才是当前这张卡片的
    expect(useExplainStore.getState().model).toBe('fake-model')
  })
})

describe('取消', () => {
  it('立刻进"已取消"，已经生成的部分留在屏幕上', async () => {
    await useExplainStore.getState().start(WORD)
    push({ type: 'chunk', requestId: id(), text: '已经读到的半篇' })

    const requestId = id()
    useExplainStore.getState().cancel()

    expect(useExplainStore.getState().status).toBe('cancelled')
    // 它没入库（§6.5），界面是它唯一还存在的地方
    expect(useExplainStore.getState().text).toBe('已经读到的半篇')
    expect(cancelAiExplain).toHaveBeenCalledWith(requestId)
  })

  /**
   * ⚠️ 取消和 `done` 撞在同一瞬间：主进程那边 `settle` 只认第一个——
   * 它既然发了 `done`，那篇讲解就是真的生成完并且入了库的。
   * 这里必须被改回 `done`，而不是骗用户说"已取消"。
   */
  it('主进程后发的 done 说了算，不骗用户说已取消', async () => {
    await useExplainStore.getState().start(WORD)
    useExplainStore.getState().cancel()
    push({ type: 'done', requestId: id(), text: '其实已经生成完了' })

    expect(useExplainStore.getState().status).toBe('done')
    expect(useExplainStore.getState().text).toBe('其实已经生成完了')
  })

  /** 已经结束的那一篇再点取消（界面上按钮已经没了，但键盘/竞态能构造出来）→ 不许动 */
  it('已经 done 了再取消 → 什么都不做，一个 IPC 都不发', async () => {
    await useExplainStore.getState().start(WORD)
    push({ type: 'done', requestId: id(), text: '整篇' })

    useExplainStore.getState().cancel()
    expect(useExplainStore.getState().status).toBe('done')
    expect(cancelAiExplain).not.toHaveBeenCalled()
  })
})

describe('错误', () => {
  it('error 推送 → 进错误态，已生成的部分不抹掉', async () => {
    await useExplainStore.getState().start(WORD)
    push({ type: 'chunk', requestId: id(), text: '半篇' })
    push({ type: 'error', requestId: id(), error: { code: 'LLM_NETWORK', message: '连不上供应商' } })

    const s = useExplainStore.getState()
    expect(s.status).toBe('error')
    expect(s.error?.code).toBe('LLM_NETWORK')
    expect(s.text).toBe('半篇')
  })

  /**
   * ⚠️ 没配 key 时主进程**结构化返回** `ok: false`，不抛（见 explain-runner）。
   * 当成异常往外扔的表现是错误码整个丢了，界面只能笼统报"出错了"，
   * 而这条恰恰是最需要"去设置页"那个按钮的。
   */
  it('start 回 ok:false（没配 key）→ 错误码留得住', async () => {
    startAiExplain.mockResolvedValue({
      ok: false,
      error: { code: 'NO_LLM_KEY', message: 'AI 讲解还没配好' },
    })
    await useExplainStore.getState().start(WORD)

    expect(useExplainStore.getState().status).toBe('error')
    expect(useExplainStore.getState().error?.code).toBe('NO_LLM_KEY')
  })
})

describe('订阅', () => {
  /**
   * ⚠️ 每次 start 都订一遍的话，第 N 次解词的每一片会被处理 N 遍——
   * 表现是讲解里每段话重复出现。M3-3 的 e2e 真踩过（`collect()` 重复订阅，
   * 一次解词收到两个终结事件），`onAiExplain` 返回退订函数就是为了这个。
   */
  it('连查三个词只订一次', async () => {
    await useExplainStore.getState().start(WORD)
    await useExplainStore.getState().start({ ...WORD, term: 'a' })
    await useExplainStore.getState().start({ ...WORD, term: 'b' })

    expect(handlers).toHaveLength(1)

    push({ type: 'chunk', requestId: id(), text: 'X' })
    expect(useExplainStore.getState().text).toBe('X')
  })

  it('reset 退订，而且再 start 还能收到分片', async () => {
    await useExplainStore.getState().start(WORD)
    useExplainStore.getState().reset()

    expect(unsubscribed).toBe(1)
    expect(handlers).toHaveLength(0)

    await useExplainStore.getState().start(WORD)
    push({ type: 'chunk', requestId: id(), text: 'Y' })
    expect(useExplainStore.getState().text).toBe('Y')
  })
})

describe('reset（关卡片 / 换一个词）', () => {
  /**
   * ⚠️⚠️ 卡片关了但请求还在飞 = **没人看得到结果、也没人能点取消，而钱照花**。
   * 这是 Xixi 2026-11-06 在 M3-3 里要求的那件事在渲染进程这一侧的另一半：
   * 主进程靠窗口事件 abortAll，渲染进程靠这里。
   */
  it('还在生成时 reset → 把在飞的那条掐掉', async () => {
    await useExplainStore.getState().start(WORD)
    const requestId = id()

    useExplainStore.getState().reset()

    expect(cancelAiExplain).toHaveBeenCalledWith(requestId)
    expect(useExplainStore.getState().status).toBe('idle')
    expect(useExplainStore.getState().text).toBe('')
  })

  it('已经结束了再 reset → 不发多余的取消', async () => {
    await useExplainStore.getState().start(WORD)
    push({ type: 'done', requestId: id(), text: '整篇' })

    useExplainStore.getState().reset()
    expect(cancelAiExplain).not.toHaveBeenCalled()
  })
})
