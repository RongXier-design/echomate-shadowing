import type Database from 'better-sqlite3'

/**
 * 往一个**已经被 2.1 打开过**的库里批量写生词卡（v2.1-M5-4，§8.2 的 1,000 条清理提示）。
 *
 * 一个事务写完，1,100 条也是毫秒级——走界面一张张收藏要几十分钟。
 *
 * 被 tests/e2e/vocab-cleanup.spec.ts 和 tests/packaged 用。
 *
 * ## ⚠️ 只往"真实启动过一次"的库里写
 *
 * 调用方的顺序是：应用真实启动（`openDb` 建表 + M5-1 升级清库写上 `migration.v21.purged`）→
 * 这里直接写库 → 重新加载窗口。不在启动之前写，是因为那样要手写一份表结构，还会撞上升级清库。
 * 所以这里**不替它写标记，而是先断言标记在**：标记不在，下次重启时这里写的卡全会被当成 2.0 旧卡清掉，
 * 用例表现成莫名其妙的"卡没了"。宁可当场抛错。
 *
 * ## 卡长什么样
 *
 * - 2.1 格式：`senses` / `expressions` 为空、`explain` 为 null（词典内容不入库，显示时重查），
 *   `search_text` 就是词本身。
 * - `created_at` 随序号**严格递增**：序号越大越新，「只保留最近 300 条」该留哪些可以算准。
 * - 复习进度：`due_at` 一律在过去——复习角标（summary.due）= 总条数，"清理后角标跟着变"才看得见。
 *   前 `mastered` 张间隔 61~90 天（已掌握），接着 `at60` 张**刚好 60 天**（不算已掌握，§8.2 是严格大于），
 *   其余 0~9 天。
 */

export interface BulkVocabOptions {
  /** 写几张 */
  count: number
  /** 从第几号开始编（补写时接着上一次的号，词条不撞） */
  from?: number
  /** 其中前几张是"已掌握"（interval_days 61~90） */
  mastered?: number
  /** 接着几张是刚好 60 天（不算已掌握） */
  at60?: number
  /** 「现在」，决定 due_at；不给就是 Date.now() */
  now?: number
}

/** 第 i 号卡的词条。四位补零：字典序 = 序号顺序，人看着也整齐 */
export const bulkTerm = (i: number): string => `bulk${String(i).padStart(4, '0')}`

/** 第 i 号卡的收藏时间。固定基准，不随运行时间变 */
export const bulkCreatedAt = (i: number): number => 1_700_000_000_000 + i * 60_000

const DAY = 86_400_000

export function insertBulkVocab(db: Database.Database, opts: BulkVocabOptions): void {
  const { count, from = 0, mastered = 0, at60 = 0, now = Date.now() } = opts
  if (mastered + at60 > count) throw new Error('mastered + at60 不能超过 count')

  const flag = db
    .prepare("SELECT value FROM settings WHERE key = 'migration.v21.purged'")
    .get() as { value: string } | undefined
  if (flag?.value !== '1') {
    throw new Error(
      'insertBulkVocab：库里没有 migration.v21.purged = 1——这个库还没被 2.1 真实启动过，' +
        '下次启动时写进去的卡会被升级清库清掉（见文件头）',
    )
  }

  const insertItem = db.prepare(
    'INSERT INTO vocab_items (term, kind, video_id, context, card_json, search_text, created_at) VALUES (?, ?, NULL, NULL, ?, ?, ?)',
  )
  const insertState = db.prepare(
    'INSERT INTO review_state (vocab_id, easiness, interval_days, repetitions, lapses, due_at, last_reviewed_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  )

  db.transaction(() => {
    for (let k = 0; k < count; k++) {
      const i = from + k
      const term = bulkTerm(i)
      const createdAt = bulkCreatedAt(i)
      const card = {
        term,
        kind: 'word',
        context: null,
        videoId: null,
        pronunciation: { ipa: null, audioUrl: null, source: null },
        senses: [],
        expressions: [],
        sentence: null,
        ai: null,
        explain: null,
        createdAt,
      }
      const id = Number(
        insertItem.run(term, 'word', JSON.stringify(card), term, createdAt).lastInsertRowid,
      )
      const interval = k < mastered ? 61 + (k % 30) : k < mastered + at60 ? 60 : k % 10
      insertState.run(
        id,
        2.5,
        interval,
        interval > 0 ? 3 : 0,
        0,
        now - DAY - k,
        interval > 0 ? now - 2 * DAY : null,
      )
    }
  })()
}
