import type { Page } from '@playwright/test'
import type { AiExplainInput, AiExplainPush, AiExplainStartResponse } from '../../shared/types'
import { expect, readDb, test } from './fixtures'

/**
 * 流式 AI 解词的 IPC 接线（v2.1-M3-3，TDD §6.3）。
 *
 * ## 这一组验的是"跨进程之后还在不在"
 *
 * 调度本身（谁该收到哪一片、终结事件恰好一次、abortAll）在
 * `tests/unit/explain-runner.test.ts` 里逐条验过了——那些是**时序**，
 * e2e 看不见。这里验的是单测**结构上验不到**的那一半：
 *   · preload 真的暴露了这几个方法，而且名字对得上；
 *   · 推送真的穿过了 contextIsolation 的那道墙，判别联合的形状没被序列化弄坏；
 *   · 退订函数真的退订（React StrictMode 双挂载的那个坑）；
 *   · 讲解真的落进了打开中的那个 shadow.db。
 *
 * ⚠️ M3-3 还**没有界面**（界面是 M3-4），所以这里直接驱动 preload 表面。
 * 这不是偷懒：接线坏了的表现是"点了没反应"，而那时候还没有可点的东西。
 */

const TERM: AiExplainInput = {
  term: 'resilient',
  kind: 'word',
  videoId: 'UF8uR6Z6KLc',
  videoTitle: '乔布斯斯坦福演讲',
  context: 'She was resilient about it.',
}

/**
 * 装一个收集器。返回之后页面上的 `window.api.onAiExplain` 已经在收了。
 *
 * ⚠️ **必须先退订上一个。** 第一版没退，于是第二次调用之后页面上挂着两个
 * 监听、都往新数组里塞，每条推送被记两遍——用例红在"终结事件收到 2 个"。
 * 那次红的是装置自己，不是产品；但它顺手演示了 `onAiExplain` 为什么必须
 * 返回退订函数：React StrictMode 的双挂载造成的就是这个局面
 * （讲解会变成"每段重复一遍"）。
 */
async function collect(page: Page): Promise<void> {
  await page.evaluate(() => {
    const w = window as unknown as { __pushes: AiExplainPush[]; __off?: () => void }
    w.__off?.()
    w.__pushes = []
    w.__off = window.api.onAiExplain((push) => w.__pushes.push(push))
  })
}

function pushes(page: Page): Promise<AiExplainPush[]> {
  return page.evaluate(() => (window as unknown as { __pushes: AiExplainPush[] }).__pushes)
}

function start(page: Page, requestId: string, input = TERM): Promise<AiExplainStartResponse> {
  return page.evaluate(
    ([id, i]) => window.api.startAiExplain(id as string, i as AiExplainInput),
    [requestId, input] as const,
  )
}

/** 等到收到终结事件（done / cancelled / error）为止 */
async function waitSettled(page: Page): Promise<AiExplainPush> {
  await expect
    .poll(async () => (await pushes(page)).filter((p) => p.type !== 'chunk').length, {
      timeout: 10_000,
    })
    .toBe(1)
  const all = await pushes(page)
  return all.find((p) => p.type !== 'chunk')!
}

function rows(userDataDir: string) {
  return readDb(userDataDir, (db) =>
    db.prepare('SELECT key, kind, term, video_title, context, text FROM ai_explains').all(),
  ) as Array<{
    key: string
    kind: string
    term: string
    video_title: string | null
    context: string | null
    text: string
  }>
}

test.describe('流式 AI 解词的 IPC', () => {
  test('一次正常的解词：多片到达、done 带权威全文、落库一行', async ({ window: page, userDataDir }) => {
    await collect(page)

    const res = await start(page, 'req-1')
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.requestId).toBe('req-1')
    expect(res.source).toBe('model')

    const settled = await waitSettled(page)
    expect(settled.type).toBe('done')

    const all = await pushes(page)
    const chunks = all.filter((p) => p.type === 'chunk')

    // ⚠️ **真的是多片**。一片就给完的话，"边生成边显示"在界面上根本不成立，
    // 而最终文本看起来一模一样（这正是 M3-1 把替身做成可脚本化的理由）
    expect(chunks.length).toBeGreaterThan(1)
    // 判别联合穿过 contextIsolation 之后形状还在
    expect(all.every((p) => p.requestId === 'req-1')).toBe(true)

    const joined = chunks.map((p) => (p.type === 'chunk' ? p.text : '')).join('')
    const full = settled.type === 'done' ? settled.text : ''
    // done 的全文和分片拼接一致——漏发一片时这一条会红
    expect(full).toBe(joined)
    expect(full.length).toBeGreaterThan(20)

    const saved = rows(userDataDir)
    expect(saved).toHaveLength(1)
    expect(saved[0].text).toBe(full)
    expect(saved[0].video_title).toBe('乔布斯斯坦福演讲')
    expect(saved[0].context).toBe('She was resilient about it.')
  })

  test('第二次同一个词：命中缓存、一片给完、不再多一行', async ({ window: page, userDataDir }) => {
    await collect(page)
    await start(page, 'req-1')
    await waitSettled(page)
    const first = (await pushes(page)).find((p) => p.type === 'done')

    // 重新装一个收集器，只看第二次的推送
    await collect(page)
    const res = await start(page, 'req-2')
    expect(res.ok && res.source).toBe('cache')
    // 「这段讲解来自视频《XXX》」那一行的数据来源
    expect(res.ok && res.origin?.videoTitle).toBe('乔布斯斯坦福演讲')

    const settled = await waitSettled(page)
    expect(settled.type).toBe('done')

    const all = await pushes(page)
    expect(all.filter((p) => p.type === 'chunk')).toHaveLength(1)
    expect(settled.type === 'done' && settled.text).toBe(first?.type === 'done' ? first.text : '')
    expect(rows(userDataDir)).toHaveLength(1)
  })

  /**
   * ⚠️ 这一条必须让替身**慢下来**（`fakeStreamMs`）。
   * 0 延迟的替身会在一个 tick 里把全文吐完，取消永远赶不上——
   * 而用例照样会绿，因为它看到的最终文本和真流式一模一样。
   */
  test.describe('慢速流', () => {
    test.use({ fakeStreamMs: 40 })

    test('中途取消：收到 cancelled、已到的分片还在、库里一行都没有', async ({ window: page, userDataDir }) => {
      await collect(page)
      const res = await start(page, 'req-1')
      expect(res.ok).toBe(true)

      // 等到至少两片，确认"边生成边显示"真的在发生，再取消
      await expect
        .poll(async () => (await pushes(page)).length, { timeout: 10_000 })
        .toBeGreaterThanOrEqual(2)

      const before = (await pushes(page)).filter((p) => p.type === 'chunk').length
      await page.evaluate(() => window.api.cancelAiExplain('req-1'))

      const settled = await waitSettled(page)
      expect(settled.type).toBe('cancelled')

      // 已经生成的那部分留着（§6.5：清掉等于把用户刚看到的东西抽走）
      const after = (await pushes(page)).filter((p) => p.type === 'chunk')
      expect(after.length).toBeGreaterThanOrEqual(before)
      expect(after.length).toBeLessThan(10_000)

      // ⚠️ 取消的讲解**不入缓存**：半截讲解命中之后不报错，表现是"永远是断的"
      expect(rows(userDataDir)).toHaveLength(0)
    })

    /**
     * ⚠️⚠️ 2026-11-06 Xixi 定的那条，走的是**真实的生命周期事件**
     * （`did-start-loading` → `abortAll`，见 electron/main/index.ts）。
     *
     * 页面一重新加载，旧页面的监听器全没了——没有任何人会收到剩下的分片，
     * 也没有任何人能点取消。但上游的请求**不会自己停**：不掐掉的话，
     * 模型继续生成、继续计费，最后还会把这篇讲解写进缓存。
     * 所以这里断言的是"库里一行都没有"——它同时证明了两件事：
     * 请求真的被 abort 了，而且半截讲解没入库。
     */
    test('页面重新加载：在飞的请求被掐掉，不写缓存', async ({ window: page, userDataDir }) => {
      await collect(page)
      await start(page, 'req-1')
      await expect
        .poll(async () => (await pushes(page)).length, { timeout: 10_000 })
        .toBeGreaterThanOrEqual(2)

      await page.reload()

      // 等得比"整条流跑完"还久：没掐掉的话这段时间足够它写完库
      await page.waitForTimeout(2500)
      expect(rows(userDataDir)).toHaveLength(0)
    })

    test('新的 start 顶掉旧的：旧 requestId 之后不再有分片', async ({ window: page }) => {
      await collect(page)
      await start(page, 'old')
      await expect
        .poll(async () => (await pushes(page)).length, { timeout: 10_000 })
        .toBeGreaterThanOrEqual(1)

      await start(page, 'new', { ...TERM, term: 'stubborn' })
      const mark = (await pushes(page)).length

      await expect
        .poll(async () => (await pushes(page)).filter((p) => p.type !== 'chunk').length, {
          timeout: 10_000,
        })
        .toBe(1)

      const tail = (await pushes(page)).slice(mark)
      // 顶掉之后，旧的那条一片都不许再出现（也不会收到 cancelled）
      expect(tail.every((p) => p.requestId === 'new')).toBe(true)
    })
  })

  /**
   * ⚠️ 退订。不返回退订函数的话，React StrictMode 的双挂载会留下一个
   * 永远收消息的旧监听，每片被处理两遍——讲解会变成"每段都重复一遍"。
   * `onStudyLifecycle` 为这件事踩过一次，所以这条要正面验。
   */
  test('退订之后真的不再收到推送', async ({ window: page }) => {
    await collect(page)
    await page.evaluate(() => (window as unknown as { __off: () => void }).__off())

    await start(page, 'req-1')
    // 给足时间让整条流跑完（没退订的话这里会攒一堆分片）
    await page.waitForTimeout(1500)
    expect(await pushes(page)).toEqual([])
  })

  test.describe('没配 key', () => {
    test.use({ llmConfigured: false })

    test('start 结构化回 NO_LLM_KEY，一条推送都没有', async ({ window: page, userDataDir }) => {
      await collect(page)
      const res = await start(page, 'req-1')

      expect(res.ok).toBe(false)
      if (res.ok) return
      // 错误码要原样穿过 IPC：抛异常的话渲染进程只拿到一个字符串，码就丢了
      expect(res.error.code).toBe('NO_LLM_KEY')
      expect(res.error.message).toContain('AI 讲解')

      expect(await pushes(page)).toEqual([])
      expect(rows(userDataDir)).toHaveLength(0)
    })
  })
})
