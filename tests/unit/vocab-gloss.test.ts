import { describe, expect, it } from 'vitest'
import type { DictLookupResult, LookupCard } from '../../shared/types'
import { dueStatus, glossOf } from '../../src/pages/vocabGloss'

/**
 * 生词本列表里那一行中文摘要取什么（v2.2）。
 *
 * 端到端那边只走得到"词典里有这个词"这一种；别的几条来源（老卡片、整句、
 * 缩写、词典查不到只有讲解）在界面上要专门造数据才看得到，所以在这里逐条钉住。
 */

function card(over: Partial<LookupCard> = {}): LookupCard {
  return {
    term: 'saw',
    kind: 'word',
    context: 'I saw it.',
    videoId: 'v',
    pronunciation: { ipa: null, audioUrl: null, source: null },
    senses: [],
    expressions: [],
    sentence: null,
    ai: null,
    explain: null,
    ...over,
  } as LookupCard
}

function dict(over: Partial<DictLookupResult> = {}): DictLookupResult {
  return {
    term: 'saw',
    step: 'exact',
    entries: [{ word: 'saw', phonetic: 'sɒ:', translation: 'n. 锯子, 谚语\\nvt. 锯, 锯开' }],
    expandedTo: null,
    expandedNote: null,
    also: [],
    ...over,
  } as DictLookupResult
}

const EXPLAIN = { text: '\n**核心意思**：看见。\n\n第二段', model: 'm', promptVersion: 1, createdAt: 0 }

describe('glossOf', () => {
  it('词典释义只取第一行——ECDICT 里的换行是字面的反斜杠 n', () => {
    expect(glossOf(card(), dict())).toBe('n. 锯子, 谚语')
  })

  it('词典和讲解都有：词典在前（讲解第一行常常是"核心意思：…"，不如释义短）', () => {
    expect(glossOf(card({ explain: EXPLAIN }), dict())).toBe('n. 锯子, 谚语')
  })

  it('缩写展开用那句手写说明，不用逐词释义', () => {
    const d = dict({
      term: 'gonna',
      step: 'abbrev',
      expandedTo: 'going to',
      expandedNote: '将要、打算做某事',
      entries: [{ word: 'going', phonetic: '', translation: 'n. 去, 离去' }] as never,
    })
    expect(glossOf(card({ term: 'gonna' }), d)).toBe('将要、打算做某事')
  })

  it('词典里查不到：退到讲解的第一行，粗体标记不印出来', () => {
    expect(glossOf(card({ explain: EXPLAIN }), null)).toBe('核心意思：看见。')
    expect(glossOf(card({ explain: EXPLAIN }), dict({ step: null, entries: [] }))).toBe(
      '核心意思：看见。',
    )
  })

  it('老卡片（v2）存下来的释义优先，句子卡片用整句翻译', () => {
    const old = card({ senses: [{ zh: '看见', example: 'I saw it.', exampleZh: '' }] as never })
    expect(glossOf(old, dict())).toBe('看见')

    const sentence = card({
      kind: 'sentence',
      sentence: { translation: '我看见了。', analysis: '', points: [] } as never,
    })
    expect(glossOf(sentence, null)).toBe('我看见了。')
  })

  it('什么都没有就是 null（那一行不显示），老卡片缺 explain 字段也不崩', () => {
    expect(glossOf(card(), null)).toBeNull()
    const legacy = card()
    delete (legacy as Partial<LookupCard>).explain
    expect(glossOf(legacy, null)).toBeNull()
  })
})

describe('dueStatus', () => {
  it('已到期和今天稍后到期都算「今天到期」', () => {
    expect(dueStatus('已到期')).toEqual({ due: true, label: '今天到期' })
    expect(dueStatus('今天')).toEqual({ due: true, label: '今天到期' })
  })

  it('还没到期写「N 天后复习」', () => {
    expect(dueStatus('3 天后')).toEqual({ due: false, label: '3 天后复习' })
  })
})
