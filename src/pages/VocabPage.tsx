import { useEffect, useState } from 'react'
import { describeDue } from '@shared/review'
import type { LookupKind, VocabItem } from '@shared/types'
import { CardBody } from '../components/CardBody'
import { useDictLookup } from '../hooks/useDictLookup'
import { filterVocab, useVocabStore } from '../store/vocab'
import { dueStatus, glossOf } from './vocabGloss'

const KIND_LABEL: Record<LookupKind, string> = {
  word: '单词',
  phrase: '词组',
  sentence: '句子',
}

/**
 * 生词本：列出收藏过的全部词条，能搜、能删、能展开看回整张卡片、能跳回原句。
 *
 * 展开的卡片用的是 CardBody——和查词时弹出来的是同一个组件，
 * 所以"收藏时看到什么，回来还是什么"是结构上保证的，不是靠两边手动对齐。
 *
 * @param onReview 切到复习页。标签页的状态在 App 手里，这里只负责喊一声。
 */
export function VocabPage({ onJump, onReview }: { onJump: () => void; onReview?: () => void }) {
  const status = useVocabStore((s) => s.status)
  const items = useVocabStore((s) => s.items)
  const query = useVocabStore((s) => s.query)
  const openId = useVocabStore((s) => s.openId)
  const summary = useVocabStore((s) => s.summary)
  const load = useVocabStore((s) => s.load)
  const setQuery = useVocabStore((s) => s.setQuery)
  const open = useVocabStore((s) => s.open)
  const remove = useVocabStore((s) => s.remove)
  const requestJump = useVocabStore((s) => s.requestJump)

  useEffect(() => {
    void load()
  }, [load])

  const shown = filterVocab(items, query)
  const now = Date.now()

  /** 跳回这条词条来源视频的那一句 */
  const jump = (item: VocabItem) => {
    const videoId = item.entry.card.videoId
    if (!videoId) return
    requestJump({ videoId, needle: item.entry.term })
    onJump()
  }

  return (
    <section
      className="page vocab-page"
      data-testid="vocab-page"
      data-status={status}
      data-ready={status === 'ready'}
      data-count={shown.length}
    >
      <header className="page-head">
        <h1>生词本</h1>
        {/* 两个数是一行字，不是两个胶囊；testid 留在各自那半句上，别处的用例还在读它们 */}
        <span className="page-summary" data-testid="vocab-summary">
          <span data-testid="vocab-total">共 {summary.total} 条</span>
          {' · '}
          <span data-testid="vocab-due">今天要复习 {summary.due} 条</span>
        </span>
        {/*
          这一页唯一的主要按钮。今天没有到期的词时它点了也只会看到"做完了"，
          所以降成禁用的次要按钮，并把原因写在按钮上——灰掉却不说为什么最让人困惑。
        */}
        {summary.due > 0 ? (
          <button
            type="button"
            className="btn-primary"
            data-testid="vocab-start-review"
            onClick={() => onReview?.()}
          >
            开始复习
          </button>
        ) : (
          <button type="button" className="btn-secondary" data-testid="vocab-start-review" disabled>
            今天没有要复习的
          </button>
        )}
      </header>

      <label className="visually-hidden" htmlFor="vocab-search">
        搜索生词
      </label>
      <input
        id="vocab-search"
        // 不用 type="search"：它自带的那个清除按钮是系统蓝，而蓝色在这个应用里只留给"被选中的词"
        type="text"
        className="vocab-search"
        data-testid="vocab-search"
        placeholder="搜词条、中文释义或原句"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
      />

      {status === 'ready' && items.length === 0 && (
        <p className="placeholder" data-testid="vocab-empty">
          还没有收藏过词条。去播放页划选一个词，查完点「收藏到生词本」。
        </p>
      )}

      {status === 'ready' && items.length > 0 && shown.length === 0 && (
        <p className="placeholder" data-testid="vocab-no-match">
          没有匹配「{query}」的词条。
        </p>
      )}

      <ul className="vocab-list" data-testid="vocab-list">
        {shown.map((item) => (
          <VocabRow
            key={item.entry.id}
            item={item}
            now={now}
            expanded={openId === item.entry.id}
            // 再点一次收起来：列表长了之后，展开的卡片会把后面的条目推得很远
            onToggle={() => open(openId === item.entry.id ? null : item.entry.id)}
            onJump={() => jump(item)}
            onRemove={() => void remove(item.entry.id)}
          />
        ))}
      </ul>
    </section>
  )
}

/**
 * 列表里的一行，展开时下面带整张卡片。
 *
 * 单独一个组件只为一件事：**hook 不能写在 map 里**。
 * 词典内容不存在卡片里（PRD §9.3），摘要那一行和展开的卡片都要重新查一次词典，
 * 而那是个 hook。查一次、两处用：各查各的话同一行会发两次请求。
 */
function VocabRow({
  item,
  now,
  expanded,
  onToggle,
  onJump,
  onRemove,
}: {
  item: VocabItem
  now: number
  expanded: boolean
  onToggle: () => void
  onJump: () => void
  onRemove: () => void
}) {
  const { entry, state } = item
  const dict = useDictLookup(entry.card)
  const gloss = glossOf(entry.card, dict)
  const due = dueStatus(describeDue(state.dueAt, now))
  /*
    两步删除：第一下只是换成「确认删除」，再点才真的删。
    删除不可恢复（复习进度跟着一起没），而它就挨着「回到原句」。
    不用弹窗：确认就发生在刚才点的那个位置，手不用挪。
  */
  const [confirming, setConfirming] = useState(false)

  return (
    <li
      className="vocab-item"
      data-testid="vocab-item"
      data-term={entry.term}
      data-kind={entry.kind}
      data-expanded={expanded}
    >
      <div className="vocab-row">
        <div className="vocab-main">
          <div className="vocab-headline">
            <button
              type="button"
              className="vocab-term text-button truncate"
              data-testid="vocab-open"
              aria-expanded={expanded}
              onClick={onToggle}
            >
              {entry.term}
            </button>
            <span className="badge" data-testid="vocab-kind">
              {KIND_LABEL[entry.kind]}
            </span>
          </div>
          {gloss && (
            <span className="vocab-gloss truncate" data-testid="vocab-gloss">
              {gloss}
            </span>
          )}
        </div>

        {/* 到期是状态（圆点 + 加粗），还没到期只是一条静态信息（灰字） */}
        <span className="vocab-due" data-testid="vocab-next-due" data-due={due.due}>
          {due.due && <span className="status-dot" aria-hidden="true" />}
          {due.label}
        </span>

        <div className="vocab-actions">
          {entry.card.videoId && (
            <button
              type="button"
              className="btn-secondary"
              data-testid="vocab-jump"
              title="跳回这条生词出现的那一句"
              onClick={onJump}
            >
              回到原句
            </button>
          )}
          {confirming ? (
            <>
              <button
                type="button"
                className="btn-secondary danger"
                data-testid="vocab-remove-confirm"
                onClick={onRemove}
              >
                确认删除
              </button>
              <button
                type="button"
                className="btn-secondary"
                data-testid="vocab-remove-cancel"
                // 焦点落在「取消」上：连按两下回车不该把词删掉
                autoFocus
                onClick={() => setConfirming(false)}
              >
                取消
              </button>
            </>
          ) : (
            <button
              type="button"
              className="btn-secondary danger"
              data-testid="vocab-remove"
              onClick={() => setConfirming(true)}
            >
              删除
            </button>
          )}
        </div>
      </div>

      {expanded && (
        <div className="vocab-detail" data-testid="vocab-detail">
          <CardBody card={entry.card} dict={dict} />
        </div>
      )}
    </li>
  )
}
