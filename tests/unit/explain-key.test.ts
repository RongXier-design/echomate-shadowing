import { explainKeyOf, type LemmaRef, type LemmaResolver } from '@shared/explain-key'
import { describe, expect, it } from 'vitest'
import { createDictService } from '../../electron/main/services/dict-service'

/**
 * AI 讲解的缓存键 + 词形折叠（v2.1-M3-2，TDD §6.4）。
 *
 * ## 这一组为什么重要
 *
 * 折叠的五条规则里，**错法几乎全都不报错**：
 * 把 `saw`（锯子）折到 `see` 上、把词组也折、指向多个原型时随便挑一个——
 * 表现都是"讲解讲的不是我查的那个词"，没有异常、没有日志、界面上看不出来。
 * 所以每条规则都要有一条**正面**用例，而且还要有一组跑在**真 dict.db** 上的，
 * 因为 §6.4 那张表（saw / left / going / better 自己都是词条）是从真库里数出来的——
 * 手搓的假表只能证明代码按我写的规则跑，证明不了规则和真实词典对得上。
 */

/** 手搓一个解析器：headwords 里的算词条，table 给还原关系 */
function resolver(
  headwords: readonly string[],
  table: Readonly<Record<string, LemmaRef[]>> = {},
): LemmaResolver & { calls: string[] } {
  const calls: string[] = []
  return {
    calls,
    isHeadword(form) {
      calls.push(`isHeadword:${form}`)
      return headwords.includes(form.toLowerCase())
    },
    lemmas(form) {
      calls.push(`lemmas:${form}`)
      return table[form.toLowerCase()] ?? []
    },
  }
}

describe('explainKeyOf —— 折叠规则', () => {
  it('规则 3：自己不是词条、只指向一个原型 → 折到原型', () => {
    const dict = resolver([], { went: [{ word: 'go', kind: 'p' }] })
    const r = explainKeyOf('went', 'word', dict)

    expect(r.key).toBe('go')
    // 发给模型的是**原型**（§6.4 ④）：讲解的主语是 go，不是 went
    expect(r.term).toBe('go')
    expect(r.folded).toEqual({ from: 'went', to: 'go', kind: 'p', kindLabel: '过去式' })
  })

  /**
   * ⚠️ 中文名**在这一层就翻译好**（v2.1-M3-4）：界面只读 `kindLabel`。
   * 让渲染进程自己查表的话，原始键漏印出来的表现是
   * "你查的是 went（go 的 p）"——不报错，而且比不说更糟。
   * 未知键落到「变形」，所以它永远是一句人话（同 dict-service 那条规矩）。
   */
  it('折叠关系带上中文名；词典给了个没见过的键也不会把字母印出去', () => {
    const known = explainKeyOf('stories', 'word', resolver([], { stories: [{ word: 'story', kind: 's' }] }))
    expect(known.folded?.kindLabel).toBe('复数')

    const weird = explainKeyOf('zzz', 'word', resolver([], { zzz: [{ word: 'zz', kind: 'q' }] }))
    expect(weird.folded?.kind).toBe('q')
    expect(weird.folded?.kindLabel).toBe('变形')
  })

  /**
   * ⚠️ §5.3e 那 6,421 个高频同形词。无条件折叠会把"锯子"的提问折到 `see` 上，
   * 而且**不报错**——只是讲解讲的不是你问的那个词。
   */
  it('规则 2：自己就是词条 → 用自己，哪怕还原表指向别的词', () => {
    const dict = resolver(['saw'], { saw: [{ word: 'see', kind: 'p' }] })
    const r = explainKeyOf('saw', 'word', dict)

    expect(r.key).toBe('saw')
    expect(r.term).toBe('saw')
    expect(r.folded).toBeNull()
  })

  it('规则 4：指向多个原型 → 不折', () => {
    const dict = resolver([], {
      found: [
        { word: 'find', kind: 'p' },
        { word: 'found', kind: 'i' },
      ],
    })
    expect(explainKeyOf('found', 'word', dict).folded).toBeNull()
    expect(explainKeyOf('found', 'word', dict).key).toBe('found')
  })

  it('规则 5：没有词典 → 不折（已知性质，不是 bug）', () => {
    expect(explainKeyOf('went', 'word', null).key).toBe('went')
    expect(explainKeyOf('went', 'word').key).toBe('went')
    expect(explainKeyOf('went', 'word').folded).toBeNull()
  })

  /**
   * 规则 1。断言"没折叠"还不够——那在"折叠逻辑整个没跑"的时候同样是绿的。
   * 所以连**词典一次都没被问过**一起钉住：词组和句子根本不该走到折叠那一步。
   */
  it('规则 1：词组和句子不折，而且一次都不问词典', () => {
    const dict = resolver([], { 'let it go': [{ word: 'go', kind: 'p' }] })

    for (const kind of ['phrase', 'sentence'] as const) {
      const r = explainKeyOf('Let it go', kind, dict)
      expect(r.folded).toBeNull()
      expect(r.key).toBe('let it go')
      expect(r.term).toBe('Let it go')
    }
    expect(dict.calls).toEqual([])
  })

  /**
   * 去重。`lemmas` 是按四种大小写各问一遍攒出来的（见 dict-service），
   * 同一个原型很容易回来两次；不去重的话这个词会被判成"指向多个原型"而不折——
   * 表现是折叠时灵时不灵，取决于那个词有几种写法命中了还原表。
   */
  it('同一个原型回来两次仍然算一个，照折', () => {
    const dict = resolver([], {
      stories: [
        { word: 'story', kind: 's' },
        { word: 'Story', kind: 's' },
      ],
    })
    const r = explainKeyOf('stories', 'word', dict)
    expect(r.key).toBe('story')
    expect(r.folded?.to).toBe('story')
  })

  it('原型归一后和自己一样 → 不当成折叠', () => {
    const dict = resolver([], { rami: [{ word: 'Rami', kind: 's' }] })
    const r = explainKeyOf('rami', 'word', dict)
    expect(r.key).toBe('rami')
    expect(r.folded).toBeNull()
  })
})

describe('explainKeyOf —— 键的归一', () => {
  it('大小写、空白、两端标点都不算数', () => {
    const dict = resolver(['go'])
    expect(explainKeyOf('  Go!  ', 'word', dict).key).toBe('go')
    // term 留的是清理后的原样（大小写还在），key 才是归一化的
    expect(explainKeyOf('  Go!  ', 'word', dict).term).toBe('Go!')
  })

  /**
   * ⚠️ 这一条是 kind 进主键的那个判据 ②（§6.4）：
   * `lookupKey()` 恰好把句末标点剥掉，于是「Let it go」和「Let it go.」
   * 归一后是**同一个 key**，而 `inferLookupKind` 判出来的 kind 一个是词组一个是句子。
   * 主键里没有 kind 的话，句子骨架的讲解会贴到词组的请求上。
   */
  it('句末标点被剥掉：同一个 key，靠 kind 分开', () => {
    const a = explainKeyOf('Let it go', 'phrase')
    const b = explainKeyOf('Let it go.', 'sentence')
    expect(a.key).toBe(b.key)
    expect(a.kind).not.toBe(b.kind)
  })

  /** 弯撇号归一和词典查询同一条（见 normalizeApostrophes 的注释） */
  it('弯撇号归一成直撇号，和词典查询同一条', () => {
    expect(explainKeyOf('it’s', 'word').key).toBe("it's")
    expect(explainKeyOf('it’s', 'word').term).toBe("it's")
  })

  it('空输入不炸，key 是空串', () => {
    const dict = resolver(['go'], { '': [{ word: 'go', kind: 'p' }] })
    const r = explainKeyOf('   ', 'word', dict)
    expect(r.key).toBe('')
    expect(r.folded).toBeNull()
  })

  it('句子里的中间标点留着（只剥两端）', () => {
    const r = explainKeyOf('"Well, I don\'t know."', 'sentence')
    expect(r.key).toBe("well, i don't know")
  })
})

/**
 * 跑在**真 dict.db** 上（§6.4 那张实测表）。
 *
 * 手搓的假表只能证明"代码按我写的规则跑"。而规则对不对，取决于
 * `saw` / `left` / `going` / `better` 在真库里**自己是不是词条**——
 * 2026-11-05 查库查出来的正是这件事，它决定了折叠不能无条件做。
 * 哪天换一版词典把这些词的身份改了，这一组会红，而那正是该重新想一遍的时候。
 */
describe('explainKeyOf —— 真 dict.db（§6.4 实测表）', () => {
  const svc = createDictService({ cwd: process.cwd(), env: {} })

  it('词典真的在（下面几条的前提）', () => {
    expect(svc.status().present).toBe(true)
  })

  it('went / goes / stories 折到原型', () => {
    expect(explainKeyOf('went', 'word', svc).key).toBe('go')
    expect(explainKeyOf('went', 'word', svc).folded?.kind).toBe('p')

    // ⚠️ 同一条缓存，但关系是**这次查的词形**的关系（§6.4 ④ 那条用例的一半）
    expect(explainKeyOf('goes', 'word', svc).key).toBe('go')
    expect(explainKeyOf('goes', 'word', svc).folded?.kind).toBe('3')

    expect(explainKeyOf('stories', 'word', svc).key).toBe('story')
  })

  it('go 自己进来就是 go（和 went / goes 同一条）', () => {
    const r = explainKeyOf('go', 'word', svc)
    expect(r.key).toBe('go')
    expect(r.folded).toBeNull()
  })

  it('saw / left / going / better 自己是词条 → 不折', () => {
    for (const form of ['saw', 'left', 'going', 'running', 'better']) {
      const r = explainKeyOf(form, 'word', svc)
      expect(r.key, `${form} 不该被折叠`).toBe(form)
      expect(r.folded, `${form} 不该被折叠`).toBeNull()
    }
  })

  it('词典里完全没有的词：不折、也不炸', () => {
    const r = explainKeyOf('zzzqqqxx', 'word', svc)
    expect(r.key).toBe('zzzqqqxx')
    expect(r.folded).toBeNull()
  })
})
