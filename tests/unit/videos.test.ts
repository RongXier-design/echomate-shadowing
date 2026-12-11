import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Transcript } from '@shared/types'
import { openDb, type Db } from '../../electron/main/services/db'
import {
  findCaptions,
  findPunctuation,
  listVideos,
  removeVideos,
  saveCaptions,
  savePunctuation,
  touchVideo,
} from '../../electron/main/services/videos'
import { findVocabByTerm, saveVocab } from '../../electron/main/services/vocab'
import {
  listRecordings,
  newRecordPass,
  recordingUsage,
  RECORDINGS_DIR,
  saveRecording,
} from '../../electron/main/services/recordings'

const NOW = 1_700_000_000_000

function makeResult(over: Partial<Transcript> = {}): Transcript {
  return {
    units: [
      { index: 0, text: 'thank you I am honored', startMs: 1000, endMs: 4000 },
    ],
    video: {
      videoId: 'UF8uR6Z6KLc',
      url: 'https://www.youtube.com/watch?v=UF8uR6Z6KLc',
      title: 'Steve Jobs 2005',
      durationMs: 904_000,
    },
    cues: [
      {
        text: 'thank you',
        startMs: 1000,
        endMs: 2000,
        words: [
          { text: 'thank', startMs: 1000 },
          { text: 'you', startMs: 1500 },
        ],
      },
      { text: 'I am honored', startMs: 2000, endMs: 4000 },
    ],
    source: 'auto',
    hasWordTimings: true,
    punctuated: false,
    punctuationError: null,
    ...over,
  }
}

describe('videos / cues 读写', () => {
  let dir: string
  let db: Db

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shadow-videos-'))
    db = openDb(join(dir, 'test.db'))
  })

  afterEach(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('没抓过的视频返回 null', () => {
    expect(findCaptions(db, 'UF8uR6Z6KLc')).toBeNull()
  })

  it('存进去能原样读回来，包括词级时间', () => {
    saveCaptions(db, makeResult(), NOW)
    const got = findCaptions(db, 'UF8uR6Z6KLc')

    expect(got).not.toBeNull()
    expect(got!.video.title).toBe('Steve Jobs 2005')
    expect(got!.video.durationMs).toBe(904_000)
    expect(got!.source).toBe('auto')
    expect(got!.hasWordTimings).toBe(true)
    expect(got!.cues).toHaveLength(2)
    expect(got!.cues[0].words).toEqual([
      { text: 'thank', startMs: 1000 },
      { text: 'you', startMs: 1500 },
    ])
    // 没有词级时间的 cue 读回来应该是 undefined，不是空数组
    expect(got!.cues[1].words).toBeUndefined()
  })

  it('cue 顺序按 idx 稳定，不依赖插入顺序的偶然性', () => {
    const cues = Array.from({ length: 30 }, (_, i) => ({
      text: `line ${i}`,
      startMs: i * 1000,
      endMs: i * 1000 + 900,
    }))
    saveCaptions(db, makeResult({ cues }), NOW)

    const got = findCaptions(db, 'UF8uR6Z6KLc')!
    expect(got.cues.map((c) => c.text)).toEqual(cues.map((c) => c.text))
  })

  it('重复抓取整体覆盖，不会把新旧字幕混在一起', () => {
    saveCaptions(db, makeResult(), NOW)
    saveCaptions(
      db,
      makeResult({
        cues: [{ text: 'brand new', startMs: 0, endMs: 500 }],
        source: 'manual',
        hasWordTimings: false,
        video: {
          videoId: 'UF8uR6Z6KLc',
          url: 'https://youtu.be/UF8uR6Z6KLc',
          title: '改过的标题',
          durationMs: 904_000,
        },
      }),
      NOW + 1000,
    )

    const got = findCaptions(db, 'UF8uR6Z6KLc')!
    expect(got.cues).toHaveLength(1)
    expect(got.cues[0].text).toBe('brand new')
    expect(got.source).toBe('manual')
    expect(got.hasWordTimings).toBe(false)
    expect(got.video.title).toBe('改过的标题')

    // 同一个视频只应有一行
    const count = db.prepare('SELECT COUNT(*) c FROM videos').get() as { c: number }
    expect(count.c).toBe(1)
  })

  it('删视频会级联删掉它的 cues', () => {
    saveCaptions(db, makeResult(), NOW)
    db.prepare('DELETE FROM videos WHERE video_id = ?').run('UF8uR6Z6KLc')

    const left = db.prepare('SELECT COUNT(*) c FROM cues').get() as { c: number }
    expect(left.c).toBe(0)
  })

  it('视频行在但一条 cue 都没有时当作没抓过', () => {
    saveCaptions(db, makeResult({ cues: [] }), NOW)
    expect(findCaptions(db, 'UF8uR6Z6KLc')).toBeNull()
  })
})

/**
 * R0 的"本句由新讲话人开头"要**真的落库**（v2-M1 §3.3）。
 *
 * 这一列最容易静默失败：`segment()` 算得对，落库时悄悄丢掉，
 * 读回来永远是 undefined，界面上永远没有换人分隔——而且没有任何报错。
 * 所以写和读各钉一条。
 */
describe('shadow_units 的 speaker_change 列', () => {
  let dir: string
  let db: Db

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shadow-sc-'))
    db = openDb(join(dir, 'test.db'))
  })
  afterEach(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const VIDEO_ID = 'UF8uR6Z6KLc'

  it('存了再读是同一个值', () => {
    saveCaptions(
      db,
      {
        ...makeResult(),
        units: [
          { index: 0, text: 'Hello there.', startMs: 0, endMs: 1000 },
          { index: 1, text: 'Hi back.', startMs: 1000, endMs: 2000, speakerChange: true },
        ],
      },
      NOW,
      'v6:500',
    )

    const back = findCaptions(db, VIDEO_ID)
    expect(back?.units[0].speakerChange).toBeUndefined()
    expect(back?.units[1].speakerChange).toBe(true)
  })

  /** 老库里这一列是 0，读回来当 false 用（不是 undefined 以外的奇怪值） */
  it('老库里没写过这一列时读回来是 undefined，不崩', () => {
    saveCaptions(db, { ...makeResult(), units: [{ index: 0, text: 'Old unit.', startMs: 0, endMs: 1 }] }, NOW, 'v5:500')
    expect(findCaptions(db, VIDEO_ID)?.units[0].speakerChange).toBeUndefined()
  })
})

// ---------------------------------------------------------------------------
// v2-M2 视频库（§4A）
// ---------------------------------------------------------------------------

/** 存一个视频进库。`createdAt` 同时是它的 created_at（老库排序兜底要用） */
function seed(
  db: Db,
  videoId: string,
  opts: { title?: string; createdAt?: number; durationMs?: number; cues?: boolean } = {},
): void {
  saveCaptions(
    db,
    makeResult({
      video: {
        videoId,
        url: `https://www.youtube.com/watch?v=${videoId}`,
        title: opts.title ?? videoId,
        durationMs: opts.durationMs ?? 60_000,
      },
      // cues: false 造一个"视频行在、一条 cue 都没有"的空壳行（上次抓取失败留下的）
      ...(opts.cues === false ? { cues: [] } : {}),
    }),
    opts.createdAt ?? NOW,
    'v6:500',
  )
}

/** 把一条生词挂到某个视频上。走真实的 saveVocab，videoId 字符串 → videos.id 的那一步也一起验到 */
function seedVocab(db: Db, term: string, videoId: string | null): void {
  saveVocab(
    db,
    {
      term,
      kind: 'word',
      context: `a sentence with ${term}`,
      videoId,
      pronunciation: { ipa: null, audioUrl: null, source: null },
      senses: [],
      expressions: [],
      sentence: null,
      ai: { provider: 'openai-compatible', model: 'stub-model' },
      explain: null,
      createdAt: NOW,
    },
    NOW,
  )
}

describe('listVideos 视频库列表', () => {
  let dir: string
  let db: Db

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shadow-lib-'))
    db = openDb(join(dir, 'test.db'))
  })
  afterEach(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('空库返回空列表', () => {
    expect(listVideos(db)).toEqual([])
  })

  /**
   * 排序按**首次缓存时间**（2026-10-09 改，§4A.1）。
   *
   * 原设计按最后打开排，真机用下来不行：点一个视频它就蹿到第一行，
   * 列表在眼皮底下重排，下次想点旁边那个得重新找。
   */
  it('按首次缓存时间倒序，最新加进来的在最上面', () => {
    seed(db, 'aaaaaaaaaaa', { createdAt: NOW })
    seed(db, 'bbbbbbbbbbb', { createdAt: NOW + 1000 })
    seed(db, 'ccccccccccc', { createdAt: NOW + 2000 })

    expect(listVideos(db).map((v) => v.videoId)).toEqual([
      'ccccccccccc',
      'bbbbbbbbbbb',
      'aaaaaaaaaaa',
    ])
  })

  /** 打开一个老视频**不会**把它顶上去——这正是 2026-10-09 要改掉的那个效果 */
  it('打开视频不改变顺序', () => {
    seed(db, 'aaaaaaaaaaa', { createdAt: NOW })
    seed(db, 'bbbbbbbbbbb', { createdAt: NOW + 1000 })
    seed(db, 'ccccccccccc', { createdAt: NOW + 2000 })
    const before = listVideos(db).map((v) => v.videoId)

    // 把最老的那个打开一遍，时间戳比谁都新
    touchVideo(db, 'aaaaaaaaaaa', NOW + 999_000)

    expect(listVideos(db).map((v) => v.videoId)).toEqual(before)
    // 但显示的"最后打开日期"确实更新了
    expect(listVideos(db).find((v) => v.videoId === 'aaaaaaaaaaa')!.lastOpenedAt).toBe(
      NOW + 999_000,
    )
  })

  it('标题、时长、最后打开时间都带出来（列表上要显示这三样）', () => {
    seed(db, 'aaaaaaaaaaa', { title: 'Nectar House', durationMs: 754_000, createdAt: NOW })
    touchVideo(db, 'aaaaaaaaaaa', NOW + 5000)

    expect(listVideos(db)[0]).toEqual({
      videoId: 'aaaaaaaaaaa',
      title: 'Nectar House',
      durationMs: 754_000,
      lastOpenedAt: NOW + 5000,
      vocabCount: 0,
      // v2.2：首屏「最近练过」要标字幕类型和句数
      captionSource: 'auto',
      unitCount: 1,
    })
  })

  /**
   * 首屏那一行小字靠它区分"人工字幕"和"自动字幕，断句可能不准"（v2.2）。
   * 库里的值不认识时宁可不写，也不猜一个。
   */
  it('字幕类型原样带出来；库里是 NULL 或不认识的值时是 null', () => {
    saveCaptions(
      db,
      makeResult({
        video: { videoId: 'mmmmmmmmmmm', url: 'u', title: 'manual one', durationMs: 1000 },
        source: 'manual',
      }),
      NOW,
      'v6:500',
    )
    seed(db, 'aaaaaaaaaaa', { createdAt: NOW + 1 })
    seed(db, 'bbbbbbbbbbb', { createdAt: NOW + 2 })
    db.prepare("UPDATE videos SET caption_source = NULL WHERE video_id = 'aaaaaaaaaaa'").run()
    db.prepare("UPDATE videos SET caption_source = 'weird' WHERE video_id = 'bbbbbbbbbbb'").run()

    const byId = new Map(listVideos(db).map((v) => [v.videoId, v.captionSource]))
    expect(byId.get('mmmmmmmmmmm')).toBe('manual')
    expect(byId.get('aaaaaaaaaaa')).toBeNull()
    expect(byId.get('bbbbbbbbbbb')).toBeNull()
  })

  /**
   * 老库里 last_opened_at 是 NULL（见 db.test.ts 的补列用例）。
   * 它不参与排序了，但**显示**仍要有个值——不兜底的话界面上是一片空白。
   */
  it('从没 touch 过的（老库）显示时用 created_at 兜底，不是空的', () => {
    seed(db, 'oldoldoldol', { createdAt: NOW + 3000 })
    expect(listVideos(db)[0].lastOpenedAt).toBe(NOW + 3000)
  })

  it('同一时间缓存的两条顺序稳定（不靠 SQLite 的偶然次序）', () => {
    seed(db, 'aaaaaaaaaaa', { createdAt: NOW })
    seed(db, 'bbbbbbbbbbb', { createdAt: NOW })

    // 后插入的 id 更大 → 排前面；跑多少次都一样
    expect(listVideos(db).map((v) => v.videoId)).toEqual(['bbbbbbbbbbb', 'aaaaaaaaaaa'])
  })

  /**
   * **删过一次再重新缓存的视频，关联条数不能丢**（2026-10-09 真机 bug）。
   *
   * `vocab_items.video_id` 是指向 `videos.id` 的外键，删视频时
   * `ON DELETE SET NULL` 把它抹成 NULL；重新加载会拿到一个**新的** id，
   * 而那些生词的外键永远停在 NULL。只看外键的话这里会数出 0——
   * 而这个场景正是删除功能自己造出来的。
   *
   * 按 `card.videoId` 字符串数才和确认框那句话说的是同一件事：
   * §4A.2 写明「回到原句」依赖的就是那条字符串关联。
   */
  it('视频删掉再重新缓存，关联生词仍然数得出来', () => {
    seed(db, 'aaaaaaaaaaa', { createdAt: NOW })
    seedVocab(db, 'serendipity', 'aaaaaaaaaaa')
    seedVocab(db, 'ephemeral', 'aaaaaaaaaaa')
    expect(listVideos(db)[0].vocabCount).toBe(2)

    removeVideos(db, dir, ['aaaaaaaaaaa'])
    // 前提：外键确实被抹成 NULL 了，不然这条用例验的不是那个 bug
    const orphaned = db
      .prepare('SELECT COUNT(*) c FROM vocab_items WHERE video_id IS NULL')
      .get() as { c: number }
    expect(orphaned.c).toBe(2)

    // 重新加载同一个视频——新的 videos.id，外键对不上了
    seed(db, 'aaaaaaaaaaa', { createdAt: NOW + 5000 })
    expect(listVideos(db)[0].vocabCount).toBe(2)
  })

  /** 卡片里没记来源视频的生词（card.videoId 是 null）不该算到任何视频头上 */
  it('card.videoId 为 null 的生词不会被算进任何视频', () => {
    seed(db, 'aaaaaaaaaaa', { createdAt: NOW })
    seedVocab(db, 'orphan', null)
    expect(listVideos(db)[0].vocabCount).toBe(0)
  })

  it('带上生词本里关联的条数（删除确认框要用它报数）', () => {
    seed(db, 'aaaaaaaaaaa', { createdAt: NOW })
    seed(db, 'bbbbbbbbbbb', { createdAt: NOW + 1000 })
    seedVocab(db, 'serendipity', 'aaaaaaaaaaa')
    seedVocab(db, 'ephemeral', 'aaaaaaaaaaa')
    seedVocab(db, 'nostalgia', 'bbbbbbbbbbb')
    // 没有来源视频的生词（直接在生词本里加的）不该算到任何视频头上
    seedVocab(db, 'orphan', null)

    const by = new Map(listVideos(db).map((v) => [v.videoId, v.vocabCount]))
    expect(by.get('aaaaaaaaaaa')).toBe(2)
    expect(by.get('bbbbbbbbbbb')).toBe(1)
  })

  /**
   * 空壳行（videos 行在、一条 cue 都没有）**不列出来**。
   *
   * `findCaptions` 对它返回 null，所以点它会走抓取路径 → **真实联网**，
   * 和「点列表只读本地库、不联网」直接冲突（§4A.1，对 YouTube 限流不友好）。
   */
  it('抓取失败留下的空壳行不出现在列表里', () => {
    seed(db, 'goodgoodgoo', { createdAt: NOW })
    seed(db, 'emptyemptye', { createdAt: NOW + 1000, cues: false })

    // 前提：这一行确实在 videos 表里，只是没有 cue
    const rows = db.prepare('SELECT COUNT(*) c FROM videos').get() as { c: number }
    expect(rows.c).toBe(2)
    expect(findCaptions(db, 'emptyemptye')).toBeNull()

    expect(listVideos(db).map((v) => v.videoId)).toEqual(['goodgoodgoo'])
  })
})

/**
 * `created_at` = **首次缓存时间**，排序就靠它（2026-10-09 起，§4A.1）。
 *
 * 它一被刷新，视频就会无缘无故跳到列表第一行——而那正是这次要改掉的效果。
 * `saveCaptions` 的 UPSERT 里 `created_at` 刻意**不在** `DO UPDATE SET` 列表中；
 * 哪天有人顺手加上去，下面三条会红。
 */
describe('created_at 首次缓存时间', () => {
  let dir: string
  let db: Db

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shadow-created-'))
    db = openDb(join(dir, 'test.db'))
  })
  afterEach(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const createdAt = (videoId: string): number =>
    (db.prepare('SELECT created_at FROM videos WHERE video_id = ?').get(videoId) as {
      created_at: number
    }).created_at

  it('重新抓取同一个视频不刷新它', () => {
    seed(db, 'aaaaaaaaaaa', { createdAt: NOW })
    seed(db, 'aaaaaaaaaaa', { createdAt: NOW + 60_000, title: '重抓后的标题' })

    expect(createdAt('aaaaaaaaaaa')).toBe(NOW)
    // 别的字段照常更新，只有 created_at 钉住
    expect(listVideos(db)[0].title).toBe('重抓后的标题')
  })

  it('重新断句（换指纹落库）不刷新它', () => {
    seed(db, 'aaaaaaaaaaa', { createdAt: NOW })
    saveCaptions(
      db,
      makeResult({
        video: {
          videoId: 'aaaaaaaaaaa',
          url: 'https://www.youtube.com/watch?v=aaaaaaaaaaa',
          title: 'aaaaaaaaaaa',
          durationMs: 60_000,
        },
        units: [{ index: 0, text: '重切出来的单元', startMs: 0, endMs: 1000 }],
      }),
      NOW + 60_000,
      'v7:800',
    )

    expect(createdAt('aaaaaaaaaaa')).toBe(NOW)
  })

  it('补标点后落库不刷新它', () => {
    seed(db, 'aaaaaaaaaaa', { createdAt: NOW })
    saveCaptions(
      db,
      makeResult({
        video: {
          videoId: 'aaaaaaaaaaa',
          url: 'https://www.youtube.com/watch?v=aaaaaaaaaaa',
          title: 'aaaaaaaaaaa',
          durationMs: 60_000,
        },
        punctuated: true,
      }),
      NOW + 60_000,
      'v6:500',
    )

    expect(createdAt('aaaaaaaaaaa')).toBe(NOW)
  })

  /** 排序层面的结论：怎么折腾一个老视频，它都不会跳到列表最上面 */
  it('重抓 + 重切 + 打开之后，列表顺序一点没动', () => {
    seed(db, 'oldoldoldol', { createdAt: NOW })
    seed(db, 'newnewnewne', { createdAt: NOW + 1000 })
    const before = listVideos(db).map((v) => v.videoId)

    seed(db, 'oldoldoldol', { createdAt: NOW + 90_000, title: '重抓过了' })
    touchVideo(db, 'oldoldoldol', NOW + 99_000)

    expect(listVideos(db).map((v) => v.videoId)).toEqual(before)
  })
})

describe('touchVideo 最后打开时间', () => {
  let dir: string
  let db: Db

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shadow-touch-'))
    db = openDb(join(dir, 'test.db'))
  })
  afterEach(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('再次打开会覆盖上一次的时间', () => {
    seed(db, 'aaaaaaaaaaa', { createdAt: NOW })
    touchVideo(db, 'aaaaaaaaaaa', NOW + 1000)
    touchVideo(db, 'aaaaaaaaaaa', NOW + 2000)
    expect(listVideos(db)[0].lastOpenedAt).toBe(NOW + 2000)
  })

  /** saveCaptions 的 UPSERT 不碰这一列：重抓字幕不等于"用户又看了一遍"之外的事 */
  it('重抓字幕不会把已记下的最后打开时间抹掉', () => {
    seed(db, 'aaaaaaaaaaa', { createdAt: NOW })
    touchVideo(db, 'aaaaaaaaaaa', NOW + 5000)
    seed(db, 'aaaaaaaaaaa', { createdAt: NOW + 6000, title: '重抓后的标题' })

    expect(listVideos(db)[0].lastOpenedAt).toBe(NOW + 5000)
    expect(listVideos(db)[0].title).toBe('重抓后的标题')
  })

  it('视频行还不存在时什么都不做，不抛错', () => {
    expect(() => touchVideo(db, 'nosuchvideo', NOW)).not.toThrow()
    expect(listVideos(db)).toEqual([])
  })
})

/**
 * 删除的范围（§4A.2）。四张表各有各的去向，而**三种漏法都不会报错**：
 *   · punctuation 漏删 → 重新加载同一视频悄悄套用旧标点
 *   · foreign_keys 关着 → cues / shadow_units 变成读不到的孤儿行
 *   · vocab_items 被连带删掉 → 用户的生词没了，而他只是想清个缓存
 * 所以四张表一条一条钉。
 */
describe('removeVideos 删除字幕缓存', () => {
  let dir: string
  let db: Db

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shadow-rm-'))
    db = openDb(join(dir, 'test.db'))
  })
  afterEach(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const count = (table: string): number =>
    (db.prepare(`SELECT COUNT(*) c FROM ${table}`).get() as { c: number }).c

  it('videos 行没了，cues 和 shadow_units 被外键级联带走', () => {
    seed(db, 'aaaaaaaaaaa', { createdAt: NOW })
    expect(count('cues')).toBeGreaterThan(0)
    expect(count('shadow_units')).toBeGreaterThan(0)

    expect(removeVideos(db, dir, ['aaaaaaaaaaa'])).toBe(1)

    expect(count('videos')).toBe(0)
    expect(count('cues')).toBe(0)
    expect(count('shadow_units')).toBe(0)
    expect(findCaptions(db, 'aaaaaaaaaaa')).toBeNull()
  })

  it('punctuation 被单独删掉（它不随视频级联）', () => {
    seed(db, 'aaaaaaaaaaa', { createdAt: NOW })
    savePunctuation(db, 'aaaaaaaaaaa', {
      sourceHash: 'hash1',
      text: 'Hello there. Hi back.',
      model: 'stub-model',
      createdAt: NOW,
    })
    expect(findPunctuation(db, 'aaaaaaaaaaa')).not.toBeNull()

    removeVideos(db, dir, ['aaaaaaaaaaa'])

    // 漏了这一步的后果：重新加载同一视频会自动套用旧的补标点结果，
    // 而用户以为自己已经把它清干净了（2026-10-08 手动删 Nectar House 时就是这么处理的）
    expect(findPunctuation(db, 'aaaaaaaaaaa')).toBeNull()
  })

  it('生词保留，只是 video_id 变 NULL；review_state 一条不少', () => {
    seed(db, 'aaaaaaaaaaa', { createdAt: NOW })
    seedVocab(db, 'serendipity', 'aaaaaaaaaaa')
    expect(count('review_state')).toBe(1)

    removeVideos(db, dir, ['aaaaaaaaaaa'])

    const row = db.prepare('SELECT term, video_id FROM vocab_items').all() as Array<{
      term: string
      video_id: number | null
    }>
    expect(row).toHaveLength(1)
    expect(row[0].term).toBe('serendipity')
    // ON DELETE SET NULL。「回到原句」靠的是 card.videoId 这个字符串，仍然能跳
    expect(row[0].video_id).toBeNull()
    expect(count('review_state')).toBe(1)

    const card = findVocabByTerm(db, 'serendipity')
    expect(card?.card.videoId).toBe('aaaaaaaaaaa')
  })

  it('批量删除：每个视频同样四步，不互相影响', () => {
    seed(db, 'aaaaaaaaaaa', { createdAt: NOW })
    seed(db, 'bbbbbbbbbbb', { createdAt: NOW + 1000 })
    seed(db, 'ccccccccccc', { createdAt: NOW + 2000 })
    savePunctuation(db, 'bbbbbbbbbbb', { sourceHash: 'h', text: 't', model: null, createdAt: NOW })

    expect(removeVideos(db, dir, ['aaaaaaaaaaa', 'bbbbbbbbbbb'])).toBe(2)

    expect(listVideos(db).map((v) => v.videoId)).toEqual(['ccccccccccc'])
    expect(findPunctuation(db, 'bbbbbbbbbbb')).toBeNull()
    // 没被选中的那个一点没动
    expect(findCaptions(db, 'ccccccccccc')).not.toBeNull()
  })

  it('返回的是真正删掉的数量，不是入参长度', () => {
    seed(db, 'aaaaaaaaaaa', { createdAt: NOW })
    expect(removeVideos(db, dir, ['aaaaaaaaaaa', 'nosuchvideo'])).toBe(1)
    expect(removeVideos(db, dir, ['nosuchvideo'])).toBe(0)
    expect(removeVideos(db, dir, [])).toBe(0)
  })
})

/**
 * 删视频要**连带删这个视频的录音**（§4A.2 的 M4 提醒 + §6.4 的保留策略）。
 *
 * 为什么必须显式删、不能靠级联：`recordings.video_id` 存的是 YouTube 的
 * id **字符串**、不挂外键（和 `punctuation` 同一个理由，见 recordings.ts 的注释）——
 * 重抓字幕会把 videos/cues 整体覆盖重写，删掉再加回来还会换一个新的 `videos.id`，
 * 录音挂在那个自增 id 上会被这些和录音无关的操作带走。
 *
 * 漏删的后果**不报错**：视频从库里消失了，而它的录音文件和索引行还在——
 * 界面上再也没有任何入口能看到它们（那个视频不在列表里了），
 * 但它们一直占着录音空间，而上限是按总占用判的（§6.7）。
 * 用户会看到"我明明删了视频，怎么还说空间满了"。
 */
describe('removeVideos 连带删录音', () => {
  let dir: string
  let db: Db

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shadow-rm-rec-'))
    db = openDb(join(dir, 'test.db'))
  })
  afterEach(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  /** 给某个视频的某一句塞一条录音（走真实的落盘路径：文件 + 索引） */
  const record = (videoId: string, unitIndex: number, bytes = 1024) =>
    saveRecording(
      db,
      dir,
      {
        videoId,
        unitIndex,
        bytes: new Uint8Array(bytes).fill(7),
        durationMs: 1000,
        startMs: 0,
        endMs: 1000,
        text: 'hello',
        segSig: null,
      },
      NOW,
      0,
      newRecordPass(),
    )

  const wav = (videoId: string, unitIndex: number) =>
    existsSync(join(dir, RECORDINGS_DIR, videoId, `${unitIndex}.wav`))

  it('索引行和文件都删掉，别的视频的录音一条都不少', () => {
    seed(db, 'aaaaaaaaaaa', { createdAt: NOW })
    seed(db, 'bbbbbbbbbbb', { createdAt: NOW + 1000 })
    expect(record('aaaaaaaaaaa', 0).ok).toBe(true)
    expect(record('aaaaaaaaaaa', 1).ok).toBe(true)
    expect(record('bbbbbbbbbbb', 0, 512).ok).toBe(true)

    expect(removeVideos(db, dir, ['aaaaaaaaaaa'])).toBe(1)

    // 被删的那个：索引没了、文件没了、整个目录也没了
    expect(listRecordings(db, 'aaaaaaaaaaa')).toEqual([])
    expect(wav('aaaaaaaaaaa', 0)).toBe(false)
    expect(wav('aaaaaaaaaaa', 1)).toBe(false)
    expect(existsSync(join(dir, RECORDINGS_DIR, 'aaaaaaaaaaa'))).toBe(false)

    // ⚠️ 没被选中的那个：一条都不能少（删录音是按 video_id 删，不是清空整张表）
    expect(listRecordings(db, 'bbbbbbbbbbb').map((r) => r.unitIndex)).toEqual([0])
    expect(wav('bbbbbbbbbbb', 0)).toBe(true)
  })

  /** 占用要跟着降下来：上限是按**总占用**判的（§6.7），不降就等于没删 */
  it('已用空间立刻跟着降：删完只剩别的视频那些', () => {
    seed(db, 'aaaaaaaaaaa', { createdAt: NOW })
    seed(db, 'bbbbbbbbbbb', { createdAt: NOW + 1000 })
    record('aaaaaaaaaaa', 0, 4096)
    record('bbbbbbbbbbb', 0, 1024)
    expect(recordingUsage(db, 0)).toEqual({ bytes: 5120, count: 2, maxBytes: 0 })

    removeVideos(db, dir, ['aaaaaaaaaaa'])

    expect(recordingUsage(db, 0)).toEqual({ bytes: 1024, count: 1, maxBytes: 0 })
  })

  it('批量删：选中的几个的录音都没了，没选的还在', () => {
    for (const id of ['aaaaaaaaaaa', 'bbbbbbbbbbb', 'ccccccccccc']) {
      seed(db, id, { createdAt: NOW })
      record(id, 0)
    }

    expect(removeVideos(db, dir, ['aaaaaaaaaaa', 'bbbbbbbbbbb'])).toBe(2)

    expect(wav('aaaaaaaaaaa', 0)).toBe(false)
    expect(wav('bbbbbbbbbbb', 0)).toBe(false)
    expect(wav('ccccccccccc', 0)).toBe(true)
    expect(recordingUsage(db, 0).count).toBe(1)
  })

  /**
   * 没有录音的视频照常删，不因为"录音目录不存在"就抛。
   * 录音默认是关的（§6.5），所以**绝大多数用户走的都是这条路**。
   */
  it('这个视频没有录音时照常删，不抛', () => {
    seed(db, 'aaaaaaaaaaa', { createdAt: NOW })
    expect(() => removeVideos(db, dir, ['aaaaaaaaaaa'])).not.toThrow()
    expect(listVideos(db)).toEqual([])
  })
})
