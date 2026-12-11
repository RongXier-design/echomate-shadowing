import type { Cue, ShadowUnit, Transcript, VideoSummary, WordTiming } from '@shared/types'
import { removeRecordingFiles } from './recordings'
import type { Db } from './db'

/**
 * videos / cues / shadow_units / punctuation 四张表的读写。
 * 用临时库就能测，不需要 electron。
 *
 * 唯一一处碰磁盘的是 `removeVideos`：删视频要连带删这个视频的**录音文件**
 * （§4A.2 / §6.4）。理由见那个函数的注释——它要的是"删一个视频只有一个入口"。
 */

interface VideoRow {
  id: number
  video_id: string
  url: string
  title: string
  duration_ms: number
  caption_source: string | null
  has_word_timings: number
  punctuated: number
}

interface CueRow {
  text: string
  start_ms: number
  end_ms: number
  words_json: string | null
}

/**
 * 存一次抓取结果。同一个视频重复抓会整体覆盖（先删 cues 再写），
 * 避免新旧字幕混在一起。
 *
 * @param segmentSig units 是用哪组断句参数切出来的（shadowSignature）。
 *   存进去才能在下次缓存命中时判断"这份单元还算不算数"。
 */
export function saveCaptions(
  db: Db,
  result: Transcript,
  now: number,
  segmentSig: string | null = null,
): number {
  const { video, cues, units, source, hasWordTimings, punctuated } = result

  const tx = db.transaction(() => {
    db.prepare(
      `INSERT INTO videos (video_id, url, title, duration_ms, caption_source, has_word_timings, punctuated, segment_sig, created_at)
       VALUES (@videoId, @url, @title, @durationMs, @source, @hasWords, @punctuated, @segmentSig, @now)
       ON CONFLICT(video_id) DO UPDATE SET
         url = excluded.url,
         title = excluded.title,
         duration_ms = excluded.duration_ms,
         caption_source = excluded.caption_source,
         has_word_timings = excluded.has_word_timings,
         punctuated = excluded.punctuated,
         segment_sig = excluded.segment_sig`,
    ).run({
      videoId: video.videoId,
      url: video.url,
      title: video.title,
      durationMs: video.durationMs,
      source,
      hasWords: hasWordTimings ? 1 : 0,
      punctuated: punctuated ? 1 : 0,
      segmentSig,
      now,
    })

    const row = db
      .prepare('SELECT id FROM videos WHERE video_id = ?')
      .get(video.videoId) as { id: number }

    db.prepare('DELETE FROM cues WHERE video_id = ?').run(row.id)
    db.prepare('DELETE FROM shadow_units WHERE video_id = ?').run(row.id)

    const insertCue = db.prepare(
      `INSERT INTO cues (video_id, idx, text, start_ms, end_ms, words_json)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    cues.forEach((cue, idx) => {
      insertCue.run(
        row.id,
        idx,
        cue.text,
        cue.startMs,
        cue.endMs,
        cue.words && cue.words.length > 0 ? JSON.stringify(cue.words) : null,
      )
    })

    const insertUnit = db.prepare(
      `INSERT INTO shadow_units (video_id, idx, text, start_ms, end_ms, speaker_change)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    units.forEach((unit, idx) => {
      // ⚠️ speaker_change 漏掉的话一切照常绿：segment() 算得对、落库时悄悄丢掉、
      // 读回来永远是 undefined，界面上永远没有换人分隔——而且没有任何报错。
      insertUnit.run(row.id, idx, unit.text, unit.startMs, unit.endMs, unit.speakerChange ? 1 : 0)
    })

    return row.id
  })

  return tx()
}

/** 读回已抓过的字幕；没抓过返回 null */
export function findCaptions(db: Db, videoId: string): Transcript | null {
  const video = db
    .prepare(
      `SELECT id, video_id, url, title, duration_ms, caption_source, has_word_timings, punctuated
       FROM videos WHERE video_id = ?`,
    )
    .get(videoId) as VideoRow | undefined

  if (!video) return null

  const rows = db
    .prepare('SELECT text, start_ms, end_ms, words_json FROM cues WHERE video_id = ? ORDER BY idx')
    .all(video.id) as CueRow[]

  // 视频行在、但一条 cue 都没有，说明上次没抓成功，当作没抓过
  if (rows.length === 0) return null

  const cues: Cue[] = rows.map((r) => ({
    text: r.text,
    startMs: r.start_ms,
    endMs: r.end_ms,
    words: r.words_json ? (JSON.parse(r.words_json) as WordTiming[]) : undefined,
  }))

  const unitRows = db
    .prepare(
      'SELECT idx, text, start_ms, end_ms, speaker_change FROM shadow_units WHERE video_id = ? ORDER BY idx',
    )
    .all(video.id) as Array<{
    idx: number
    text: string
    start_ms: number
    end_ms: number
    speaker_change: number
  }>

  const units: ShadowUnit[] = unitRows.map((r) => ({
    index: r.idx,
    text: r.text,
    startMs: r.start_ms,
    endMs: r.end_ms,
    // 只在为真时带上字段，和 segment() 的产出保持一致（老库里这一列是 0）
    ...(r.speaker_change ? { speakerChange: true } : {}),
  }))

  return {
    units,
    video: {
      videoId: video.video_id,
      url: video.url,
      title: video.title,
      durationMs: video.duration_ms,
    },
    cues,
    source: video.caption_source === 'manual' ? 'manual' : 'auto',
    hasWordTimings: video.has_word_timings === 1,
    punctuated: video.punctuated === 1,
    // 失败原因不入库：它描述的是"这一次为什么没补上"，而不是这份字幕的属性。
    // 上层在缓存命中时会重新尝试补标点，那时才有当下的真实原因。
    punctuationError: null,
  }
}

/**
 * 库里这份 shadow_units 是用哪组断句参数切出来的。
 *
 * 单独一条查询、不塞进 Transcript：它不是"这份字幕的属性"，
 * 而是"上次切的时候用的是什么参数"——一个纯粹的缓存有效性标记。
 * 放进 Transcript 就得跟着它走一路 IPC 到渲染进程，界面根本用不上。
 *
 * 返回 null 有两种情况，处理方式相同（都得重切）：
 *   · 这个视频没抓过；
 *   · 抓过，但那是参数还不可调的版本存的（M7 及更早）。
 */
export function findSegmentSig(db: Db, videoId: string): string | null {
  const row = db.prepare('SELECT segment_sig FROM videos WHERE video_id = ?').get(videoId) as
    | { segment_sig: string | null }
    | undefined
  return row?.segment_sig ?? null
}

// ---------------------------------------------------------------------------
// v2-M2 视频库（§4A）
// ---------------------------------------------------------------------------

/**
 * 记一次"打开了这个视频"。
 *
 * **单独一条 UPDATE，刻意不并进 `saveCaptions` 的 UPSERT。** 原因是
 * 缓存命中时有一条**完全不落库**的路径（captions-service.ts 里
 * `!shouldPunctuate && !needsResegment` 那个提前 return）——而那恰恰是
 * 最常见的"读缓存打开老视频"。挂在 saveCaptions 上的话，这条路永远不更新，
 * 表现出来就是"天天看的那个视频在列表里一直沉在底下"，而且没有任何报错。
 *
 * 视频行还不存在时什么都不做（0 行受影响）：调用方在 saveCaptions 之后才调它。
 */
export function touchVideo(db: Db, videoId: string, now: number): void {
  db.prepare('UPDATE videos SET last_opened_at = ? WHERE video_id = ?').run(now, videoId)
}

/*
 * ⚠️ `vocab_count` 为什么按 **card_json 里的字符串**数，而不是只看整数外键。
 *
 * `vocab_items.video_id` 是指向 `videos.id` 的外键，删视频时 `ON DELETE SET NULL`
 * 会把它抹成 NULL；之后重新加载同一个视频会拿到一个**新的** `videos.id`，
 * 而那些生词的外键永远停在 NULL。于是"删过一次又重新缓存"的视频，
 * 关联生词数永远是 0——**而这个场景正是删除功能自己造出来的**。
 * 2026-10-09 真机上就是这样：Paperclip 的 5 条生词外键全 NULL，确认框少报成 0、
 * 整句提示都不显示了。
 *
 * 按字符串数才和这句提示说的是同一件事：§4A.2 明确写了「回到原句」依赖的是
 * `card.videoId`（字符串），删缓存后仍能跳转。用户眼里"这条生词来自这个视频"
 * 指的就是那条字符串关联。外键那一边留着当兜底（两边都匹配的行只数一次）。
 */

/**
 * 视频库列表，按**首次缓存时间**倒序（§4A.1，2026-10-09 改）。
 *
 * ⚠️ 排的是 `created_at` 而不是 `last_opened_at`。原设计按最后打开排，
 * 真机用下来不行：点一个视频它就蹿到第一行，列表在眼皮底下重排，
 * 下次想点旁边那个得重新找。**顺序只在加进来一个新视频时变**，
 * 用户对"它在第几个"的肌肉记忆才立得住。
 * `last_opened_at` 照常更新、照常显示，只是不再参与排序。
 *
 * 另外三处细节：
 *
 * · `id DESC` 是稳定次序：同一毫秒缓存的两条不能靠 SQLite 的偶然顺序，
 *   否则列表顺序随机、E2E 间歇性变红。
 *
 * · `COALESCE(last_opened_at, created_at)`——老库里那一列是 NULL（见 db.ts 的注释），
 *   **显示**时用 created_at 兜底，界面上不用为 null 分一条岔路。
 *
 * · `EXISTS (SELECT 1 FROM cues ...)`——**只列真的能从缓存加载的视频**。
 *   库里可能留着"videos 行在、一条 cue 都没有"的空壳行（上次抓取失败），
 *   而 `findCaptions` 对它返回 null。把它列出来，用户一点就会走抓取路径
 *   → 真实联网，和「点列表只读本地库、不联网」直接冲突（对 YouTube 限流不友好）。
 */
export function listVideos(db: Db): VideoSummary[] {
  const rows = db
    .prepare(
      `SELECT v.video_id, v.title, v.duration_ms,
              COALESCE(v.last_opened_at, v.created_at) AS opened_at,
              v.caption_source,
              (SELECT COUNT(*) FROM shadow_units u WHERE u.video_id = v.id) AS unit_count,
              (SELECT COUNT(*) FROM vocab_items w
                WHERE w.video_id = v.id
                   OR json_extract(w.card_json, '$.videoId') = v.video_id) AS vocab_count
         FROM videos v
        WHERE EXISTS (SELECT 1 FROM cues c WHERE c.video_id = v.id)
        ORDER BY v.created_at DESC, v.id DESC`,
    )
    .all() as Array<{
    video_id: string
    title: string
    duration_ms: number
    opened_at: number
    caption_source: string | null
    unit_count: number
    vocab_count: number
  }>

  return rows.map((r) => ({
    videoId: r.video_id,
    title: r.title,
    durationMs: r.duration_ms,
    lastOpenedAt: r.opened_at,
    vocabCount: r.vocab_count,
    // 库里只会是这两个值或 NULL；别的一律当"不知道"，界面那边就不写字幕类型
    captionSource:
      r.caption_source === 'manual' || r.caption_source === 'auto' ? r.caption_source : null,
    unitCount: r.unit_count,
  }))
}

/**
 * 删掉这些视频的**字幕缓存**，生词保留（§4A.2）。返回真正删掉的视频数。
 *
 * 一次调用一个事务：批量删一半失败的话，库里会留下
 * "字幕删了、标点还在"这种组合——下次重新加载同一视频会自动套用旧的补标点结果，
 * 而用户以为自己已经把它清干净了。
 *
 * 每个视频两条语句，对应四张表：
 *
 * | 表 | 怎么没的 |
 * |---|---|
 * | `punctuation` | **必须单独删**。它刻意用 YouTube 的 video_id 字符串做主键、**不随视频级联**（db.ts 的注释说明了为什么）。漏了这一条不会报错，只会在重新加载时悄悄套用旧标点 |
 * | `videos` | 直接删 |
 * | `cues` / `shadow_units` | 外键 `ON DELETE CASCADE` 带走——**前提是连接上开着 `PRAGMA foreign_keys = ON`**（db.ts 已开，db.test.ts 直接钉住了这个 pragma）。SQLite 默认是**关**的，关着的话这两张表会变成永远读不到的孤儿行 |
 * | `vocab_items` | **一个字不动**。外键 `ON DELETE SET NULL`，词条留着、`video_id` 变 NULL；「回到原句」靠的是 `card.videoId` 这个字符串，删缓存后仍能跳，只是要重新抓字幕 |
 *
 * | `recordings` | **必须单独删**（v2-M4 §6.4，第 7 步）。和 `punctuation` 一样用 YouTube 的 id 字符串、不挂外键、不随视频级联。漏了这一条不报错：视频从库里消失了，而它的录音还占着空间，而上限是按**总占用**判的（§6.7）——用户看到的是"我明明删了视频，怎么还说空间满了"，而且界面上再也没有任何入口能看到那些录音 |
 *
 * `review_state` 挂在 vocab 上，和视频无关，这里连名字都不该出现。
 *
 * ## 为什么要 `root`（录音文件在磁盘上）
 *
 * 本来这是一个纯 SQL 函数。加 `root` 是为了让**"删一个视频"只有一个入口**：
 * 索引行和录音文件分两个函数的话，调用方得记住两件事，而漏掉文件那一半
 * 不会报错（空间白占着），漏掉行那一半也不会报错（界面说有录音、点下去没声音）。
 * 现在少传一个参数是编译错误，谁都不可能忘。
 *
 * ⚠️ 顺序：**先事务（五张表），再删文件**。反过来的话，中间崩溃会留下
 * "文件没了、索引还在"——那种残留要等到下次启动对账才消失，期间界面上
 * 那些句子显示"有录音"而点下去没声音。先事务的话残留是孤儿文件，
 * 而 `reconcileRecordings()` 本来就为它准备着。
 */
export function removeVideos(db: Db, root: string, videoIds: string[]): number {
  const delPunctuation = db.prepare('DELETE FROM punctuation WHERE video_id = ?')
  const delRecordings = db.prepare('DELETE FROM recordings WHERE video_id = ?')
  const delVideo = db.prepare('DELETE FROM videos WHERE video_id = ?')

  const tx = db.transaction((ids: string[]): number => {
    let removed = 0
    for (const id of ids) {
      delPunctuation.run(id)
      delRecordings.run(id)
      // 只数 videos 的行数：传进来一个不存在的 id 时，标点和录音那两条也是 0 行，
      // 加在一起数就会把"什么都没删"报成删了点什么
      removed += delVideo.run(id).changes
    }
    return removed
  })

  const removed = tx(videoIds)
  // 只删这几个视频的目录（按 video_id 删，不是清空 recordings/）。
  // 路径白名单在那个函数里，videoId 进 join() 之前必须过
  removeRecordingFiles(root, videoIds)
  return removed
}

// ---------------------------------------------------------------------------
// ASR 标点还原的缓存
// ---------------------------------------------------------------------------

export interface PunctuationCache {
  /** 补标点所依据的那份 ASR 原文的哈希 */
  sourceHash: string
  /** 补好标点的全文，一句一行 */
  text: string
  model: string | null
  createdAt: number
}

export function findPunctuation(db: Db, videoId: string): PunctuationCache | null {
  const row = db
    .prepare('SELECT source_hash, text, model, created_at FROM punctuation WHERE video_id = ?')
    .get(videoId) as
    | { source_hash: string; text: string; model: string | null; created_at: number }
    | undefined

  if (!row) return null
  return {
    sourceHash: row.source_hash,
    text: row.text,
    model: row.model,
    createdAt: row.created_at,
  }
}

/** 覆盖式写入：一个视频只留一份标点结果 */
export function savePunctuation(db: Db, videoId: string, entry: PunctuationCache): void {
  db.prepare(
    `INSERT INTO punctuation (video_id, source_hash, text, model, created_at)
     VALUES (@videoId, @sourceHash, @text, @model, @createdAt)
     ON CONFLICT(video_id) DO UPDATE SET
       source_hash = excluded.source_hash,
       text = excluded.text,
       model = excluded.model,
       created_at = excluded.created_at`,
  ).run({ videoId, ...entry })
}
