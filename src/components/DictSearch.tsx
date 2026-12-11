import { useState } from 'react'
import { useLookupStore } from '../store/lookup'

/**
 * 手动查词（v2.1-M2-4，TDD §5.5；v2.2 挪到字幕栏最底下）。
 *
 * ## 它只是"字幕里没有的词也能查"的入口
 *
 * 不做历史记录、不做自动补全、不另开一块结果区——**结果用的是同一张查词卡片**，
 * 显示在这个输入框上方。两套结果区的表现是"同一个词在两个地方显示得不一样"。
 *
 * 设计稿（Lookup）里没有单独画它：查词的主路径是点字幕里的词。它保留下来是因为
 * 词典是离线的、零成本的，想起来一个词想查，不该非得去别的应用。
 * 所以做得**不起眼**：一条只有底线的输入框，回车就查，没有按钮。
 *
 * ⚠️ 空输入不查：`select` 对空串返回 false，这里就什么都不发生。
 */
export function DictSearch() {
  const [text, setText] = useState('')
  const select = useLookupStore((s) => s.select)
  const queryDict = useLookupStore((s) => s.queryDict)

  const submit = () => {
    /*
      走和点词**完全一样**的那条路：先 select 构造待查项，再 queryDict。
      自己拼一个 pending 的话，"词组和句子怎么判"就会有第二套实现。

      context 传空串、unitIndex 用默认的 -1：搜索框里的词**不来自任何一句字幕**，
      硬塞一个上下文会让收藏后的「原句」显示成一句不相干的话。
    */
    if (select(text, '')) void queryDict()
  }

  return (
    <div className="ep-dict-search" data-testid="dict-search">
      <input
        type="search"
        value={text}
        placeholder="查一个字幕里没有的词，按 ↩"
        aria-label="手动查词"
        data-testid="dict-search-input"
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') submit()
        }}
      />
    </div>
  )
}
