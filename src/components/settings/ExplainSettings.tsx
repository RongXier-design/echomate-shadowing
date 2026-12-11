import { useEffect, useState } from 'react'
import { SettingRow } from './SettingRow'

/**
 * AI 解词记录（v2.1-M3-5，TDD §6.5 / §6.8）。v2.2 的设计稿里没有画这一行，功能保留。
 *
 * ## 为什么要有「清除」
 *
 * 讲解是**按词缓存**的（`ai_explains`，§6.4）：同一个词第二次查不花钱。
 * 好处是省钱，代价是用户失去了"重新来一篇"的掌控感——而讲解是花钱生成的，
 * 这件事必须有一个出口。单个词的出口是卡片上的「重新解词」，整体的出口就是这一行。
 *
 * ## ⚠️⚠️ 文案必须说清"不动生词本"
 *
 * 讲解在收藏时是**拷**进 `vocab_items.card_json` 的一份快照（`SavedExplain`），
 * 不是指向缓存表的引用。所以清缓存**不会**动生词本——但用户不知道这件事，
 * 而他要赌的是自己攒了几个月、花过钱的生词本。不写明白的后果不是数据丢了，
 * 是**没人敢点**，于是这个出口等于不存在。
 *
 * ## 二次确认用就地两步，不用系统弹窗
 *
 * `window.confirm` / 原生 dialog 会阻塞整个渲染进程，e2e 里一旦弹出来
 * 后面所有操作都收不到。沿用录音那一行的就地确认：同一套交互，用户认得。
 */
export function ExplainSettings() {
  const [count, setCount] = useState<number | null>(null)
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  /** 刚清掉几条。清完要如实说一句，否则按钮点下去界面毫无反应 */
  const [cleared, setCleared] = useState<number | null>(null)

  const load = () => {
    void window.api.countExplains().then(setCount)
  }

  // 只读、不写（同 RecordSettings）
  useEffect(load, [])

  const clear = async () => {
    setBusy(true)
    try {
      const res = await window.api.clearExplains()
      setCleared(res.cleared)
      /*
        ⚠️ 清完**重新读一次条数**，不是本地把它设成 0。
        本地设 0 的话，"清除其实一行都没删"这个缺陷在界面上看不出来——
        数字照样变成 0（这就是阳性对照要盯的那一处，v2 §11a）。
      */
      load()
    } finally {
      setBusy(false)
      setConfirming(false)
    }
  }

  return (
    <SettingRow
      testId="explain-settings"
      title="AI 解词记录"
      desc={
        <>
          {/* ⚠️ 整句中文不许跨行写（理由见 RecordSettings 里那条注释） */}
          同一个词第二次解词不再花钱，讲解存在本机。已缓存 <span data-testid="explain-cache-usage">{count === null ? '读取中…' : `${count} 条讲解`}</span>。
        </>
      }
      attrs={{ 'data-count': count ?? '' }}
    >
      <button
        type="button"
        className="text-btn danger"
        data-testid="explain-clear"
        disabled={busy || count === null || count === 0}
        onClick={() => setConfirming(true)}
      >
        清除全部记录
      </button>

      {confirming && (
        <div className="confirm inline setting-wide" data-testid="explain-confirm" role="dialog" aria-modal="true">
          <p data-testid="explain-confirm-text">
            清除全部 {count} 条讲解缓存？之后再查这些词会<strong>重新花钱生成</strong>。
          </p>
          {/*
            ⚠️⚠️ 这一句是这一行里最要紧的字（见文件头）。
            用户赌的是自己的生词本，而答案是"一个字都不会动"——说清楚他才敢点。
          */}
          <p data-testid="explain-confirm-vocab-safe">
            生词本不受影响：已经收藏的词，讲解是收藏时单独存下来的一份，<strong>不会被清掉</strong>。
          </p>
          <span className="setting-actions">
            <button
              type="button"
              className="badge"
              data-testid="explain-confirm-cancel"
              onClick={() => setConfirming(false)}
            >
              取消
            </button>
            <button
              type="button"
              className="badge danger"
              data-testid="explain-confirm-ok"
              disabled={busy}
              onClick={() => void clear()}
            >
              清除
            </button>
          </span>
        </div>
      )}

      {cleared !== null && !confirming && (
        <p className="ok-line setting-wide" data-testid="explain-cleared" role="status">
          已清除 {cleared} 条讲解缓存，生词本里的讲解没有变动。
        </p>
      )}
    </SettingRow>
  )
}
