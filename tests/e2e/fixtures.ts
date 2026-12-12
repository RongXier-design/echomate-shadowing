import { test as base, _electron, type ElectronApplication, type Locator, type Page } from '@playwright/test'
import Database from 'better-sqlite3'
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { openDb } from '../../electron/main/services/db'
import { newRecordPass, saveRecording } from '../../electron/main/services/recordings'
import { writeRecordConfig } from '../../electron/main/services/settings'
import { writeV20Library } from '../fixtures/v20-library'
import { unhover } from '../unhover'

const ROOT = resolve(import.meta.dirname, '../..')
export const SCREENSHOT_DIR = join(ROOT, 'artifacts', 'screenshots')

/** 默认字幕替身：从真实 YouTube 抓下来的 json3 片段（40 条 → 15 句） */
export const CAPTIONS_FIXTURE = join(ROOT, 'tests', 'fixtures', 'stanford-en.json3')

/**
 * 更长的替身（前 200 秒，约 60 句）。默认那份只溢出几十像素，
 * 当前句永远落在可见区内——验不到自动滚动。滚动相关的用例用这份。
 */
export const LONG_CAPTIONS_FIXTURE = join(ROOT, 'tests', 'fixtures', 'stanford-long-en.json3')

/**
 * 带真实标点的替身（人工字幕那种：整句时间、没有词级时间）。
 *
 * 另外两份都是自动字幕，**通篇没有一个句号**——于是"选区多框了一个句号"
 * 这类查重问题在它们身上根本复现不出来。查词的归一化用例必须用这份。
 *
 * 替身来源按内容判定（见 FixtureCaptionsSource.inferSource）：这份自带标点，
 * 会被当成人工字幕，因此**不走补标点那条路**，文本原样呈现。
 */
export const PUNCTUATED_CAPTIONS_FIXTURE = join(ROOT, 'tests', 'fixtures', 'punctuated-en.json3')

/**
 * 换讲话人（`>>`）的替身（v2-M1）。取自真实视频 `NQSjGEYAbJE` 的 idx 46~57，
 * 时间戳和 `>>` 的形态原样保留，只截 12 条 cue / 50 个词。
 *
 * **它是现有替身里唯一一份四个维度齐全的**，这四样缺一条就验不到 M1：
 *
 * | 维度 | 为什么必须有 |
 * |---|---|
 * | ASR 形状（按时间切、句子跨 cue） | R0 的段边界要和 R1/R2/R3 交互，句子不跨 cue 就试不出来 |
 * | **词级时间** | `>>` 的真实形态藏在词级数据里；另外两份带标点的替身都是"整句一个词" |
 * | 自带标点（实测 24 个/100 词） | 不然会被送去补标点，验的就不是这条路了 |
 * | `>>` 换人标记 | 现有三份一个都没有 |
 *
 * ⚠️ **`>>` 的真实形态和设计时的推测不一样**：它不是单独一个 token，
 * 而是和后面那个词挤在**同一个 word token** 里、中间一个空格——`">> you"`。
 * 实测 96 个含 `>>` 的 token，100% 是这个形状；单独的 `">>"` 和紧贴的
 * `">>you"` 一个都没有。只看 cue 文本看不出这件事。
 *
 * 片段里刻意包含四种形态：
 *   · `">> you"`        —— 普通换人
 *   · `">> [laughter]"` —— 换人 + 整条都是非语音（第 17 条：不该变成跟读单元）
 *   · `">> All right."` —— 换人开头的 **≤2 词附和**（决定要不要停）
 *   · `"Wow."` / `"Yummy."` —— **同一说话人**的 ≤2 词短句（对照组：这种照常停）
 *     没有这一边，"只对换人生效"就证明不了。
 */
export const SPEAKER_CHANGE_FIXTURE = join(ROOT, 'tests', 'fixtures', 'speaker-change-en.json3')

/**
 * 末尾顶到视频结尾的替身（v2-M2 §4B.3）。
 *
 * **最后一句的 `endMs` 是 214000，超过假播放器的总长 212000**——
 * 于是"播放位置超过这一句的句末"那一跳**永远不会发生**。
 * 「边听边揭」在普通播放下靠越过句末来揭开，不给右边界放开到 +∞ 的话，
 * 最后一句永远揭不开。真实字幕里末句顶到甚至超出总长很常见。
 *
 * 另外三份替身都做不到这件事：它们的末句分别停在 115s / 200s / 25s，
 * 离 212s 还远，那条边界在它们身上复现不出来。
 */
export const TAIL_CAPTIONS_FIXTURE = join(ROOT, 'tests', 'fixtures', 'tail-en.json3')

/**
 * 末句**略早于**视频总长的替身（v2-M2，2026-10-11）。
 *
 * 末句结束于 211999，比假播放器的总长 212000 只早 **1ms**。
 * 跟读的句末判断靠 200ms 一次的轮询，几乎不可能正好落进那 1ms 窗口——
 * 于是"句末还没被看到、视频就先播完了"是稳定复现的。
 * 上面那份 TAIL_CAPTIONS_FIXTURE 是另一侧（句末在总长**之外**），
 * 两份合起来才把"最后一句停不下来"这个缺口的两种成因都盖住。
 */
export const TAIL_EARLY_CAPTIONS_FIXTURE = join(ROOT, 'tests', 'fixtures', 'tail-early-en.json3')

/*
  首次启动引导默认当作"已经走完"。写进 process.env 而不是只放进下面 fixture 的 env：
  有十来处用例自己起应用（验"重启之后还在"的那些），它们的 env 都是从 process.env 复制来的，
  放在这里一处就都管住了。引导自己的用例用 `onboarded: false` 把它拿掉。
*/
process.env.SHADOW_ONBOARDED ??= '1'
/*
  启动加载画面和用到时的提示同理：自己起应用的那些用例也不该先等加载画面淡出、
  也不该在字幕上方多出一条提示。专门测它们的用例走下面的 `splash` / `tips` 选项。
*/
process.env.SHADOW_SPLASH ??= '0'
process.env.SHADOW_TIPS ??= '0'

interface Options {
  /**
   * 首次启动引导是不是已经走完。默认 true——绝大多数用例验的是引导之后的应用。
   * false = 一个真正第一次启动的应用：窗口一出来就是引导第 1 屏（onboarding.spec.ts）。
   */
  onboarded: boolean
  /** 自检条显不显示。默认 true（测试靠它断言）；设 false 就是用户平时看到的样子 */
  selfCheck: boolean
  /**
   * 是否注入假播放器。默认 true——默认 E2E 必须离线、确定性、快。
   * 真实 YouTube 播放由 @live 测试覆盖（test.use({ fakePlayer: false })）。
   */
  fakePlayer: boolean
  /**
   * 自动跟读用假的语音检测（默认）：测试从页面上的 `window.__vad` 直接发"开口 / 说完"，
   * 不加载模型（见 src/vad/engine.ts 的 createFakeVad）。
   * 设成 false 走真实的模型和 wasm——只用来验"真的加载得起来"（CSP、资源路径）。
   */
  fakeVad: boolean
  /**
   * 字幕来源：给一个 json3 文件路径用替身，'none' 模拟无字幕，
   * null 表示走真实 yt-dlp（只有 @live 测试该这么用）。
   */
  fixtureCaptions: string | null
  /**
   * 查词用的 LLM：'ok' 正常、'flaky' 第一次输出坏 JSON、'bad' 一直坏、'auth' key 报错，
   * null 表示走真实供应商（只有 @live 测试该这么用）。
   */
  fakeLlm: 'ok' | 'flaky' | 'bad' | 'auth' | null
  /**
   * 流式替身每片之间等多少毫秒（v2.1-M3-3，`SHADOW_FAKE_STREAM_MS`）。
   *
   * ⚠️ 不给这条缝的话，**"边生成边显示"相关的用例全都会绿，但什么都没验到**：
   * 0 延迟的替身在一个 tick 里把全文吐完，于是"中途取消"永远赶不上
   * （流已经结束了），"正在生成"那一帧也截不到图——而它们看到的最终文本
   * 和真流式一模一样。M3-4 的截图 14（边生成边显示）也要靠它。
   */
  fakeStreamMs: number | null
  /**
   * 替身吐完第几片之后挂住不动（`SHADOW_FAKE_STREAM_STALL`）。
   * 只为「还在等供应商回应（已 Xs）」那一条：真实网络上撞不到，
   * 而它正是最让人干等的那一种（§6.7 截图 20 / §14 的风险）。
   */
  fakeStreamStall: number | null
  /**
   * 替身吐完第几片之后撞上长度上限、抛 `LLM_TRUNCATED`（`SHADOW_FAKE_STREAM_TRUNCATE`，
   * v2.1-M4-3）。只为证明截断那条路的**接线**：半篇留在卡片上、库里没这一行。
   */
  fakeStreamTruncate: number | null
  /**
   * 替身假装推理型模型：先推 `thinking`、再等这么多毫秒才吐第一片（`SHADOW_FAKE_STREAM_THINK`，v2.1-M4-7）。
   * 只为「模型还在思考（已 X 秒）」那条接线。
   */
  fakeStreamThink: number | null
  /** 替身假装推理型模型想满了：推 `thinking` 后直接抛 `LLM_THINKING_TIMEOUT`（`SHADOW_FAKE_STREAM_THINK_TIMEOUT`） */
  fakeStreamThinkTimeout: boolean
  /**
   * `SHADOW_FAKE_DICT`。
   *
   * ⚠️⚠️ **v2.1-M4-1 起这个旋钮在应用里不再决定任何事。** 它管的是
   * `createDictionarySource()`，而那个工厂的唯一生产调用方是 `lookup:query`
   * 那条 JSON 老路——M4-1 已经摘掉。留着是因为拆掉它要同时动 e2e / dev /
   * packaged 三套 fixture，而 packaged 那套在 Xixi 回到 Mac mini 之前不许打包验证。
   *
   * ⚠️ 所以**不要再用它来模拟"词典不可达"**：`'none'` 对卡片上的词典块
   * 什么都不改（M3-4 已经发现过一次，见 lookup.spec.ts「词典不可达」那一组）。
   * 要模拟词典不在就用下面的 `dictPath` 指向一个不存在的文件。
   */
  fakeDict: boolean | 'none' | null
  /**
   * `dict.db` 的路径，设了就是**唯一**候选（见 dictPathCandidates 的注释）。
   * 指向一个不存在的文件 = 模拟"词典文件不在"，用来验那条路不会让查词整个挂掉。
   */
  dictPath: string | null
  /**
   * 配不配 LLM。false = 把所有供应商相关的环境变量都拿掉，模拟"没配 key"。
   *
   * ⚠️ 必须**显式删**而不是不设：fixture 的 env 是从 `process.env` 整个复制来的，
   * 开发机上真实存在的 `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` 会跟着漏进去，
   * 于是"没配 key"那条路在本机绿、在别人机器上红（或者反过来）。
   */
  llmConfigured: boolean
  /**
   * 环境变量里放一个（假的）API key。默认不放。
   *
   * 默认的替身模型不需要 key 就能答，所以设置里看到的仍是"没配 key"。
   * 要验"配了 key 之后界面怎么说"（查词卡片不再提示去配置）时打开它。
   * 值是假的，而且开着替身模型时它哪儿都不会被发出去。
   */
  llmKeyInEnv: boolean
  /**
   * 自动字幕是否补标点。默认 true——真实运行就是这样。
   * 设 false 等于"用户没配 LLM"，用来验离线回退那条路。
   */
  punctuate: boolean
  /**
   * 强行指定字幕替身的来源，覆盖"按内容推断"。
   *
   * **只为复现一种现实组合**：YouTube 新版 ASR 判出来是 `auto`、内容却自带标点
   * （2026-10-02 真机那次白花钱的补标点就是它，见 BACKLOG #5）。
   * 推断凑不出这个组合——v2-M0 之后推断和"自带标点"用的是同一个函数，
   * 判成 auto 就意味着标点不够。
   */
  fixtureSource: 'auto' | 'manual' | null
  /**
   * 替身视频的标题，覆盖默认的 `FIXTURE <videoId>`（v2-M2）。
   *
   * **只为验视频库的"标题过长省略"**：`text-overflow: ellipsis` 在一个
   * 根本没溢出的元素上什么都不做，而默认标题在 220px 的侧栏里永远不溢出。
   * 不给一个长标题的话，那条断言会绿，但什么都没验到。
   */
  fixtureTitle: string | null
  /**
   * 指定视频的字幕**晚回来**（`SHADOW_FIXTURE_DELAY_MS`，v2.1-M7-5b），格式 `视频id=毫秒,…`。
   * 只为造「A 还在路上就打开了 B」这个赛跑——替身默认瞬间返回，没有它串台用例是空验。
   */
  fixtureDelay: string | null
  /**
   * 打开后，替身每次 `fetch()` 一进来就往 `fetchLogPath` 追加一行 videoId
   * （`SHADOW_FIXTURE_FETCH_LOG`，v2.1-M7-5b）。「连点两次只抓一次」只有数次数才证得出来。
   * 文件放在 fixture 自己的临时目录，不进 userData（免得碰到数 userData 内容的用例）。
   */
  fixtureFetchLog: boolean
  /**
   * 把录音空间上限的四个档位换成测试量级的字节数（v2-M4 §6.7 的
   * `SHADOW_RECORD_MAX_BYTES`，**只有主进程读**）。
   *
   * 不给这条缝的话，验"到顶之后拒"要真的写满 100MB——一条用例几十秒，
   * 于是这条路实际上就不会被自动验。写法见
   * electron/main/services/recordings.ts 的 `effectiveMaxBytes`：
   * 逗号表按档位顺序替换（于是"在设置页点一下小档位就满了"也验得到），
   * 单个数字则所有限额档位一律当那个数。「不限」永远不受它影响。
   */
  recordMaxBytes: string | null
  /**
   * 启动加载画面（Splash）。默认 `'off'`：四百多条用例不该每条都先等它淡出，
   * 而且它盖着整个窗口，开着的话每条用例的第一次点击都得先等它。
   * `'on'` 和正常启动一样；`'stall'` 让"就绪"永远不来，用来验 3 秒上限。
   */
  splash: 'on' | 'off' | 'stall'
  /**
   * 用到时才出现的提示（Tips）。默认 `false` = 当作都看过：每条用例都是全新的库，
   * 不关的话字幕上方永远多一条提示，把量位置的用例全推歪。专门测提示的用例设 `true`。
   */
  tips: boolean
  /**
   * **应用启动之前**就往 userData 里放好一批录音（v2-M4 §6.7）。
   *
   * 为什么需要这条缝：默认每个用例都从**空库**起步，于是"带着历史数据启动"
   * 这条真实路径一次都没被验过——而 §6.7 的"启动时也检查一次，已超出就直接
   * 进入停止保存"**只在那条路上才成立**。用例里先存再开开关的话，
   * 走的是"开关那一下顺带读了占用"，和启动时读回来根本不是同一条路。
   *
   * 这里用的是**主进程真实的那几个函数**（openDb / saveRecording /
   * writeRecordConfig，都只依赖 better-sqlite3，node 里跑得起来），
   * 所以种出来的库和应用自己写出来的一模一样——手搭 SQL 的话，
   * 哪天表结构变了，种数据的那一侧会和真身悄悄分叉。
   */
  seedRecordings: SeedRecordings | null
  /**
   * **应用启动之前**造一个"没有 `search_text` 列"的老生词本（v2.1-M3-5 §6.8）。
   *
   * 记忆点：**测试要覆盖库里已有的旧数据**。这一条是其中最真实的那一段路：
   * 用户的库是几个月前的 v2.1-M3-4 建的，`vocab_items` 根本没有这一列。
   * 启动时要做两件事——`ensureColumn` 把列补出来、`backfillSearchText` 把老行填上。
   * 少第二件的表现是**以前收藏的词按中文一个都搜不到**，而界面上只显示
   * "没有匹配"，看不出是数据没补。
   *
   * ⚠️ 必须用**手搓的 legacy DDL**，不能用 `openDb`：openDb 一跑就把列补上了，
   * 于是这条路径又变成"从新库起跑"，什么都验不到（db.test.ts 里那几组老库用例
   * 同一个写法）。
   */
  seedLegacyVocab: LegacyVocabSeed | null
  /**
   * **应用启动之前**造一个 v2.0 的用户库（v2.1-M5 §8.5）：旧格式卡片 + 复习进度 +
   * 学习时长 + 设置 + 录音（表和磁盘文件）。造法见 tests/fixtures/v20-library.ts。
   *
   * 用来证明启动时**真的跑了**升级清库、而且该留的一个没少——单测只证得了逻辑。
   */
  seedV20Library: boolean
}

/** 启动前要种的那条老生词（见 Options.seedLegacyVocab） */
export interface LegacyVocabSeed {
  /** 词条本身。挑一个**真词典里有中文释义**的词，否则"按中文搜到"无从验证 */
  term: string
  /** 收藏时的原句 */
  context: string
  /** 顺带给它一份"老版本存下来的讲解快照"；不给就是只有词典部分的卡 */
  explainText?: string
}

/**
 * 手搓一个 v2.1-M3-5 之前的库：`vocab_items` **没有 search_text 列**，
 * 而且里面已经有一条收藏、一条复习进度。
 *
 * ⚠️ 只建这两张表，其余的交给 `openDb`（`CREATE TABLE IF NOT EXISTS`）。
 */
function seedLegacyVocabInto(userData: string, spec: LegacyVocabSeed): void {
  const db = new Database(join(userData, 'shadow.db'))
  /*
    ⚠️ 外键先关掉：`vocab_items.video_id` 指向**还不存在的** `videos` 表
    （它由 openDb 在启动时建）。better-sqlite3 默认 `foreign_keys = ON`，
    开着的话 INSERT 那条语句在 prepare 阶段就报 `no such table: main.videos`。
    这里是在手搓一个老库快照，不是在验外键。
  */
  db.pragma('foreign_keys = OFF')
  try {
    db.exec(`
      CREATE TABLE vocab_items (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        term       TEXT NOT NULL,
        kind       TEXT NOT NULL CHECK (kind IN ('word', 'phrase', 'sentence')),
        video_id   INTEGER REFERENCES videos(id) ON DELETE SET NULL,
        context    TEXT,
        card_json  TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE review_state (
        vocab_id         INTEGER PRIMARY KEY REFERENCES vocab_items(id) ON DELETE CASCADE,
        easiness         REAL NOT NULL DEFAULT 2.5,
        interval_days    INTEGER NOT NULL DEFAULT 0,
        repetitions      INTEGER NOT NULL DEFAULT 0,
        lapses           INTEGER NOT NULL DEFAULT 0,
        due_at           INTEGER NOT NULL,
        last_reviewed_at INTEGER
      );
      CREATE TABLE settings (
        key   TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `)
    /*
      ⚠️ 升级清库的标记要先写上（v2.1-M5 §8.3）。

      这条种子造的是"v2.1 开发期、M3-5 之前"的库，要验的是 search_text 的补列 + 回填。
      不写标记的话，应用一启动就把这张卡当成 2.0 旧卡清掉，回填那条用例就没东西可验了。
      （真实时间线上 2.0 用户的旧卡会被清空、回填对他们是空转；这条路只对清库之后的库有意义。）
    */
    db.prepare("INSERT INTO settings (key, value) VALUES ('migration.v21.purged', '1')").run()

    const card = {
      term: spec.term,
      kind: 'word',
      context: spec.context,
      videoId: null,
      pronunciation: { ipa: null, audioUrl: null, source: null },
      // v2.1 的卡片就是这样：词典内容不入库（显示时重查），所以这里什么中文都没有
      senses: [],
      expressions: [],
      sentence: null,
      ai: null,
      ...(spec.explainText
        ? {
            explain: {
              text: spec.explainText,
              model: 'old-model',
              promptVersion: 1,
              createdAt: 1_600_000_000_000,
            },
          }
        : {}),
      createdAt: 1_600_000_000_000,
    }

    db.prepare(
      'INSERT INTO vocab_items (term, kind, video_id, context, card_json, created_at) VALUES (?, ?, NULL, ?, ?, ?)',
    ).run(spec.term, 'word', spec.context, JSON.stringify(card), 1_600_000_000_000)
    // 攒了几轮的复习进度：升级不许把它动一下（和 syncVocabExplain 那条红线同源）
    db.prepare(
      'INSERT INTO review_state (vocab_id, easiness, interval_days, repetitions, lapses, due_at, last_reviewed_at) VALUES (1, 2.8, 15, 3, 0, ?, ?)',
    ).run(1_900_000_000_000, 1_690_000_000_000)
  } finally {
    db.close()
  }
}

/** 启动前要种多少录音（见 Options.seedRecordings） */
export interface SeedRecordings {
  /** 几条（= 几句）。文件名就是 0.wav … (files-1).wav */
  files: number
  /** 每条多少字节。占用 = files × bytesEach */
  bytesEach: number
  /** 顺带存进 settings 的上限档位。不给就是默认的 500MB */
  maxBytes?: number
  /** 挂在哪个视频下。默认那个字幕替身用的 id */
  videoId?: string
}

/**
 * 把录音种进一个**还没启动过应用**的 userData 目录。
 *
 * 种的时候上限一律传 0（不限）：这是在造"用户已经录了这么多"的历史，
 * 不是在验上限（传真实档位的话，种到一半就会被自己要验的那条规则拒掉）。
 */
function seedRecordingsInto(userData: string, spec: SeedRecordings): void {
  const videoId = spec.videoId ?? 'UF8uR6Z6KLc'
  const db = openDb(join(userData, 'shadow.db'))
  try {
    if (spec.maxBytes !== undefined) writeRecordConfig(db, { maxBytes: spec.maxBytes })
    const pass = newRecordPass()
    for (let i = 0; i < spec.files; i += 1) {
      const res = saveRecording(
        db,
        userData,
        {
          videoId,
          unitIndex: i,
          bytes: new Uint8Array(spec.bytesEach).fill(7),
          durationMs: Math.round((spec.bytesEach / 32_000) * 1000),
          startMs: i * 5000,
          endMs: i * 5000 + 4000,
          text: `seeded sentence ${i}`,
          segSig: 'seed',
        },
        Date.now() - (spec.files - i) * 1000,
        0,
        pass,
      )
      // 种数据失败必须当场炸：静默少种几条的话，用例验的是一个
      // 压根没满的库，而断言仍然可能因为别的原因绿
      if (!res.ok) throw new Error(`种录音失败：${res.reason} ${res.error.message}`)
    }
  } finally {
    db.close()
  }
}

/**
 * 每个测试拿到一个全新的 Electron 实例 + 干净的 userData 目录，
 * 保证验证结果不受上一次运行的数据库残留影响。
 */
export const test = base.extend<
  Options & { userDataDir: string; fetchLogPath: string; app: ElectronApplication; window: Page }
>({
  onboarded: [true, { option: true }],
  selfCheck: [true, { option: true }],
  fakePlayer: [true, { option: true }],
  fakeVad: [true, { option: true }],
  fixtureCaptions: [CAPTIONS_FIXTURE, { option: true }],
  fakeLlm: ['ok', { option: true }],
  fakeStreamMs: [null, { option: true }],
  fakeStreamStall: [null, { option: true }],
  fakeStreamTruncate: [null, { option: true }],
  fakeStreamThink: [null, { option: true }],
  fakeStreamThinkTimeout: [false, { option: true }],
  fakeDict: [true, { option: true }],
  dictPath: [null, { option: true }],
  llmConfigured: [true, { option: true }],
  llmKeyInEnv: [false, { option: true }],
  punctuate: [true, { option: true }],
  fixtureSource: [null, { option: true }],
  fixtureTitle: [null, { option: true }],
  fixtureDelay: [null, { option: true }],
  fixtureFetchLog: [false, { option: true }],
  recordMaxBytes: [null, { option: true }],
  splash: ['off', { option: true }],
  tips: [false, { option: true }],
  seedRecordings: [null, { option: true }],
  seedLegacyVocab: [null, { option: true }],
  seedV20Library: [false, { option: true }],

  // 单独抽出来，测试里可以直接打开 shadow.db 检查落库结果
  userDataDir: async ({}, use) => {
    const dir = mkdtempSync(join(tmpdir(), 'shadow-e2e-'))
    await use(dir)
    rmSync(dir, { recursive: true, force: true })
  },

  // 替身的抓取记录（见 Options.fixtureFetchLog）。只给路径，文件由替身第一次抓取时建
  fetchLogPath: async ({}, use) => {
    const dir = mkdtempSync(join(tmpdir(), 'shadow-e2e-fetchlog-'))
    await use(join(dir, 'fetch.log'))
    rmSync(dir, { recursive: true, force: true })
  },

  app: async (
    {
      onboarded,
      fakePlayer,
      fakeVad,
      fixtureCaptions,
      fakeLlm,
      fakeStreamMs,
      fakeStreamStall,
      fakeStreamTruncate,
      fakeStreamThink,
      fakeStreamThinkTimeout,
      fakeDict,
      punctuate,
      fixtureSource,
      fixtureTitle,
      fixtureDelay,
      fixtureFetchLog,
      recordMaxBytes,
      splash,
      tips,
      seedRecordings,
      seedLegacyVocab,
      llmKeyInEnv,
      seedV20Library,
      dictPath,
      llmConfigured,
      selfCheck,
      userDataDir,
      fetchLogPath,
    },
    use,
  ) => {
    const userData = userDataDir
    const env: Record<string, string> = {
      // _electron.launch 的 env 不接受 undefined 值，先滤掉
      ...Object.fromEntries(
        Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined),
      ),
      SHADOW_USER_DATA: userData,
      SHADOW_FAKE_PLAYER: fakePlayer ? '1' : '0',
      SHADOW_FAKE_VAD: fakeVad ? '1' : '0',
      SHADOW_PUNCTUATE: punctuate ? '1' : '0',
      NODE_ENV: 'test',
    }
    // 自检条默认是藏着的；E2E 靠它断言 IPC / 数据库 / 词典，所以默认打开
    if (selfCheck) env.SHADOW_SELFCHECK = '1'
    else delete env.SHADOW_SELFCHECK
    // 必须真正不设这个变量，主进程才会走真实实现——设成 '0' 不够，
    // 有些开关只看"有没有设"。@live 测试就靠这条把真实依赖放进来。
    if (fixtureCaptions === null) delete env.SHADOW_FIXTURE_CAPTIONS
    else env.SHADOW_FIXTURE_CAPTIONS = fixtureCaptions

    if (fixtureSource === null) delete env.SHADOW_FIXTURE_SOURCE
    else env.SHADOW_FIXTURE_SOURCE = fixtureSource

    if (fixtureTitle === null) delete env.SHADOW_FIXTURE_TITLE
    else env.SHADOW_FIXTURE_TITLE = fixtureTitle

    if (fixtureDelay === null) delete env.SHADOW_FIXTURE_DELAY_MS
    else env.SHADOW_FIXTURE_DELAY_MS = fixtureDelay

    if (!fixtureFetchLog) delete env.SHADOW_FIXTURE_FETCH_LOG
    else env.SHADOW_FIXTURE_FETCH_LOG = fetchLogPath

    if (fakeLlm === null) delete env.SHADOW_FAKE_LLM
    else env.SHADOW_FAKE_LLM = fakeLlm

    // 没给就真的不设：真实运行没有这个变量，替身也就不等
    if (fakeStreamMs === null) delete env.SHADOW_FAKE_STREAM_MS
    else env.SHADOW_FAKE_STREAM_MS = String(fakeStreamMs)

    if (fakeStreamStall === null) delete env.SHADOW_FAKE_STREAM_STALL
    else env.SHADOW_FAKE_STREAM_STALL = String(fakeStreamStall)

    if (fakeStreamTruncate === null) delete env.SHADOW_FAKE_STREAM_TRUNCATE
    else env.SHADOW_FAKE_STREAM_TRUNCATE = String(fakeStreamTruncate)

    if (fakeStreamThink === null) delete env.SHADOW_FAKE_STREAM_THINK
    else env.SHADOW_FAKE_STREAM_THINK = String(fakeStreamThink)

    if (!fakeStreamThinkTimeout) delete env.SHADOW_FAKE_STREAM_THINK_TIMEOUT
    else env.SHADOW_FAKE_STREAM_THINK_TIMEOUT = '1'

    if (fakeDict === null) delete env.SHADOW_FAKE_DICT
    else env.SHADOW_FAKE_DICT = fakeDict === 'none' ? 'none' : '1'

    if (dictPath === null) delete env.SHADOW_DICT_PATH
    else env.SHADOW_DICT_PATH = dictPath

    if (llmKeyInEnv) env.SHADOW_LLM_API_KEY = 'sk-test-not-a-real-key'

    // 见 llmConfigured 的注释：必须显式删，不能只是"不设"
    if (!llmConfigured) {
      for (const k of [
        'SHADOW_FAKE_LLM',
        'SHADOW_LLM_PROVIDER',
        'SHADOW_LLM_BASE_URL',
        'SHADOW_LLM_MODEL',
        'SHADOW_LLM_API_KEY',
        'ANTHROPIC_API_KEY',
        'OPENAI_API_KEY',
      ]) {
        delete env[k]
      }
    }

    // 没给就真的不设：主进程照用户选的档位走（默认 500MB），和线上一个字不差
    if (recordMaxBytes === null) delete env.SHADOW_RECORD_MAX_BYTES
    else env.SHADOW_RECORD_MAX_BYTES = recordMaxBytes

    // 加载画面和提示：正常启动时这两个变量都不存在，所以"开着"= 真的删掉
    if (splash === 'on') delete env.SHADOW_SPLASH
    else env.SHADOW_SPLASH = splash === 'off' ? '0' : 'stall'

    if (tips) delete env.SHADOW_TIPS
    else env.SHADOW_TIPS = '0'

    /**
     * 代码层网络闸（v2 §2.1）。
     *
     * 上面那三行决定"这次用不用替身"，这一行决定"不用替身时允不允许真连"。
     * 两者分开是关键：`@live` 用例把三个替身全关掉，靠的就是 `LIVE=1` 同时开着——
     * 而默认跑法下哪怕有人漏设了某个替身，真身也会在构造时当场抛错，
     * 而不是悄悄发一串真实请求出去（2026-09-30 的 IP 限流就是这么攒出来的）。
     */
    if (process.env.LIVE === '1') delete env.SHADOW_NO_NETWORK
    else env.SHADOW_NO_NETWORK = '1'

    // 必须真正不设：主进程只认 '1'，不设时看的是库里有没有记过"引导已完成"
    if (onboarded) env.SHADOW_ONBOARDED = '1'
    else delete env.SHADOW_ONBOARDED

    // ⚠️ 种数据必须在 launch **之前**：应用一起来就会读配置和占用（§6.7
    // 的"启动时也检查一次"），启动之后再种就验不到那条路了
    if (seedRecordings) seedRecordingsInto(userData, seedRecordings)
    // 同样必须在 launch **之前**：补列和回填都发生在启动那一下（见 Options 的注释）
    if (seedLegacyVocab) seedLegacyVocabInto(userData, seedLegacyVocab)
    // 同样必须在 launch **之前**：升级清库发生在启动那一下（v2.1-M5 §8.3）
    if (seedV20Library) writeV20Library(userData)

    const app = await _electron.launch({ args: [ROOT], cwd: ROOT, env })
    await use(app)
    await app.close()
    // 目录由 userDataDir fixture 清理（它比 app 后销毁）
  },

  window: async ({ app }, use) => {
    const window = await app.firstWindow()
    await window.waitForLoadState('domcontentloaded')

    /*
      一上来就把指针挪开（BACKLOG #54）。窗口是真实的，收的是真实鼠标事件——
      它正好出现在物理光标底下的话，那个元素一开始就是 :hover，
      所有"读计算样式比颜色"的断言都会变成碰运气。
      这是兜底；真正要比颜色的地方仍然在读之前自己调一次 unhover()。
    */
    await unhover(window)

    // 渲染进程抛未捕获异常时，页面往往整个卸载，后续断言只会表现为
    // "等某个元素超时"，完全看不出真实原因。这里把它直接变成明确的失败。
    const crashes: string[] = []
    window.on('pageerror', (e) => crashes.push(e.message))

    await use(window)

    if (crashes.length > 0) {
      throw new Error(`渲染进程抛出未捕获异常：\n${crashes.join('\n')}`)
    }
  },
})

export const expect = test.expect
// 用例从 './fixtures' 一处拿齐，不用再记第二个路径
export { unhover } from '../unhover'

/**
 * 等页面进入稳定态再继续。页面用 [data-ready] 标记"异步数据已落位"。
 * 不等就截图会拍到加载中的假象——这是截图验证最容易骗人的地方。
 *
 * ⚠️ 必须挑**可见**的那个。M7 加了分页之后，播放页切走时是 hidden 但仍在 DOM 里，
 * 而且排在最前面——不加 :visible 的话，在生词本页截图会一直等一个永远不会显示的元素。
 */
export async function waitReady(page: Page): Promise<void> {
  await page.locator('[data-ready="true"]:visible').first().waitFor({ state: 'visible' })
}

/** 把截图写到固定目录，方便人和 agent 事后直接翻看 */
/**
 * 打开「遮盖选项」浮层（v2.2）。遮盖模式和比例、「跟随播放」、字幕信息、「补标点」都在里面。
 * 已经开着就什么都不做。
 */
export async function openTranscriptInfo(page: Page): Promise<void> {
  const pop = page.getByTestId('transcript-info')
  if (await pop.isVisible()) return
  await page.getByTestId('mask-options').click()
  await pop.waitFor()
}

/** 收起「更多…」浮层 */
export async function closeTranscriptInfo(page: Page): Promise<void> {
  const pop = page.getByTestId('transcript-info')
  if (!(await pop.isVisible())) return
  await page.keyboard.press('Escape')
  await pop.waitFor({ state: 'detached' })
}

/**
 * 打开「播放选项」浮层（跟读控制状态行最右边的入口）。单句循环、每句播完停下、速度都在里面。
 * 已经开着就什么都不做。
 */
export async function openPlayOptions(page: Page): Promise<void> {
  const pop = page.getByTestId('play-options')
  if (await pop.isVisible()) return
  await page.getByTestId('play-options-toggle').click()
  await pop.waitFor()
}

/**
 * 用键盘按下一个按钮（停在它上面按 Enter）。
 *
 * 查词卡片开着时，鼠标点「遮盖选项」「播放选项」本身就是"点卡片外面"，卡片会先关；
 * 要让卡片和小浮层同时开着，只能用键盘打开浮层。
 * 程序里 focus() 的按钮不算"键盘走到的"（没有焦点环），这时按 Enter 会被播放页当成录音快捷键；
 * 先 Shift+Tab 再 Tab 走回来，才是用户用键盘停在它上面的样子。
 */
export async function pressByKeyboard(page: Page, testId: string): Promise<void> {
  const button = page.getByTestId(testId)
  await button.focus()
  // 先往后再回来：往前一格可能是视频的 iframe，焦点进了 iframe 等于点了视频，查词卡片会关
  await page.keyboard.press('Tab')
  await page.keyboard.press('Shift+Tab')
  await expect(button).toBeFocused()
  await page.keyboard.press('Enter')
}

/** 收起「播放选项」浮层 */
export async function closePlayOptions(page: Page): Promise<void> {
  const pop = page.getByTestId('play-options')
  if (!(await pop.isVisible())) return
  await page.keyboard.press('Escape')
  await pop.waitFor({ state: 'detached' })
}

/**
 * 在「播放选项」里点一项（`opt-loop` / `opt-pause` / `opt-rate-1.25` …），点完把浮层收起。
 * 浮层开着会盖住跟读按钮的一角，用例接下来多半要点那些按钮。
 */
export async function setPlayOption(page: Page, testId: string): Promise<void> {
  await openPlayOptions(page)
  await page.getByTestId(testId).click()
  await closePlayOptions(page)
}

/**
 * 断言这一次加载走的是本地缓存。
 *
 * 标记挂在字幕栏的 `data-cached` 上，界面不显示（设计稿 PopMask 的字幕信息里没有这一行），
 * 所以不用点开浮层。
 */
export async function expectReadFromCache(page: Page): Promise<void> {
  await expect(page.getByTestId('transcript')).toHaveAttribute('data-cached', 'true')
}

/**
 * 确认框的默认焦点**看得出来**（BACKLOG #76，v2.1-M7-5c）。
 *
 * 读的是**计算后的样式**：outline 不是 none 且有宽度，或者 box-shadow 不是 none。
 * `toBeFocused()` 只证焦点在哪，证不了人眼看得见——M7-7 1-8 就是焦点对、却看不出来。
 *
 * 另带一个**哨兵**：`:focus-visible` 必须**不**匹配。用例都是鼠标点开确认框，
 * 这正是 `:focus-visible` 不亮的那条路（M7-5c 实测）；哨兵红了说明这条用例
 * 已经不在验"鼠标打开也看得见"了（比如 Electron 升级后 Chromium 改了判断），
 * 要人看一眼，而不是产品坏了。
 */
export async function expectVisibleFocusRing(target: Locator): Promise<void> {
  await expect(target).toBeFocused()
  const s = await target.evaluate((el) => {
    const cs = getComputedStyle(el)
    return {
      focusVisible: el.matches(':focus-visible'),
      outlineStyle: cs.outlineStyle,
      outlineWidth: cs.outlineWidth,
      boxShadow: cs.boxShadow,
    }
  })
  expect(
    s.focusVisible,
    '哨兵：鼠标打开的确认框里 :focus-visible 应当不亮——亮了说明这条用例没在验"鼠标打开也看得见"',
  ).toBe(false)
  const ring = (s.outlineStyle !== 'none' && s.outlineWidth !== '0px') || s.boxShadow !== 'none'
  expect(ring, `焦点在这个按钮上，但看不出来：${JSON.stringify(s)}`).toBe(true)
}

/** 没有焦点框：确认框里**不是**焦点的那个按钮（「确认清除」不许比「取消」更醒目） */
export async function expectNoFocusRing(target: Locator): Promise<void> {
  await expect(target).not.toBeFocused()
  const s = await target.evaluate((el) => {
    const cs = getComputedStyle(el)
    return { outlineStyle: cs.outlineStyle, boxShadow: cs.boxShadow }
  })
  expect(s, '不是焦点的按钮不该带焦点框').toEqual({ outlineStyle: 'none', boxShadow: 'none' })
}

export async function shoot(page: Page, name: string): Promise<string> {
  await waitReady(page)
  mkdirSync(SCREENSHOT_DIR, { recursive: true })
  const path = join(SCREENSHOT_DIR, `${name}.png`)
  await page.screenshot({ path, fullPage: true })
  return path
}

/**
 * 只读打开应用正在用的 SQLite，检查到底落库了什么。
 * WAL 模式允许并发读，Electron 还开着也能读。
 */
export function readDb<T>(userDataDir: string, fn: (db: Database.Database) => T): T {
  const db = new Database(join(userDataDir, 'shadow.db'), { readonly: true })
  try {
    return fn(db)
  } finally {
    db.close()
  }
}

/**
 * 同一个库，但**可写**（v2.1-M3-4）。
 *
 * ## 它是为"阳性对照"存在的
 *
 * "第二次查命中了缓存"这件事，光看界面是**证明不了**的：离线替身是确定性的，
 * 重新生成一次得到的文本和库里那篇**一模一样**。于是"缓存根本没生效、
 * 每次都在重新调模型"这个缺陷，用例会全绿。
 *
 * 办法是生成完之后**把库里那一行的正文改成一个标记串**，再查一次：
 * 屏幕上出现标记串 = 这一篇真的是从库里来的，不可能是模型刚编的。
 * （同一个套路：v2 §11a「阳性对照」的那条教训。）
 *
 * ⚠️ 应用正开着这个库，所以必须 WAL（`openDb` 里已经是）+ busy_timeout：
 * 不设的话偶发 `SQLITE_BUSY`，表现是用例随机红一下，和产品无关。
 */
export function writeDb<T>(userDataDir: string, fn: (db: Database.Database) => T): T {
  const db = new Database(join(userDataDir, 'shadow.db'))
  db.pragma('busy_timeout = 5000')
  try {
    return fn(db)
  } finally {
    db.close()
  }
}

/**
 * 把（假）播放器的播放位置直接挪到某处，返回挪到的毫秒数。
 *
 * 应用自己不画进度条：真实用户拖的是 YouTube 原生的那条，应用只看得到"位置跳了"。
 * 这个函数走假播放器的 `fake-seek`，造的就是那个现象——
 * 所以它等同于**用户拖了进度**：当前句会切到落点所在的那一句（见 store/player.ts）。
 * 落点在当前句里面时，效果就只是"快进到这一句的某处"。
 */
export async function seekTo(page: Page, ms: number): Promise<number> {
  const target = Math.max(0, Math.round(ms))
  await page.getByTestId('fake-player').evaluate((el, t) => {
    el.dispatchEvent(new CustomEvent('fake-seek', { detail: t }))
  }, target)
  return target
}

/** 点第 index 句句尾的重播按钮（要先把鼠标移上去，它才显出来） */
export async function replaySentence(page: Page, index: number): Promise<void> {
  const row = page.getByTestId('sentence').nth(index)
  await row.scrollIntoViewIfNeeded()
  await row.hover()
  await row.getByTestId('sentence-replay').click()
}

/**
 * 从第 index 句开始播，并把位置挪到这一句快结束的地方，然后等它在句末停下。
 * 返回这一句的起止时间。
 */
export async function playToEndOf(
  page: Page,
  index: number,
): Promise<{ start: number; end: number }> {
  const row = page.getByTestId('sentence').nth(index)
  const start = Number(await row.getAttribute('data-start-ms'))
  const end = Number(await row.getAttribute('data-end-ms'))
  await replaySentence(page, index)
  await seekTo(page, Math.max(start, end - 600))
  await page
    .locator(`[data-testid="shadow-bar"][data-paused="true"][data-index="${index}"]`)
    .waitFor({ timeout: 8000 })
  return { start, end }
}

/** 精确播放位置（挂在视频区上的 `data-current-ms`，由 200ms 的轮询写回） */
export async function positionMs(page: Page): Promise<number> {
  return Number(await page.getByTestId('player-status').getAttribute('data-current-ms'))
}

/** 模拟用户点了播放器**自己的**播放 / 暂停键（YouTube 原生控件）。走假播放器的测试缝 */
export async function nativePlay(page: Page): Promise<void> {
  await page.getByTestId('fake-player').evaluate((el) => el.dispatchEvent(new CustomEvent('fake-play')))
}

export async function nativePause(page: Page): Promise<void> {
  await page.getByTestId('fake-player').evaluate((el) => el.dispatchEvent(new CustomEvent('fake-pause')))
}

/**
 * 用鼠标点一下视频画面，并等应用把键盘焦点要回来。
 *
 * 假播放器的画面是一个真的 iframe（和 YouTube 的播放器一样），点它焦点就进 iframe——
 * 外层页面的快捷键这时一个都收不到，要等应用把焦点要回来（PlayPage）。
 * 应用不要的话这里会超时：这正是要抓的缺陷。
 */
export async function clickVideo(page: Page): Promise<void> {
  await page.getByTestId('fake-player-frame').click()
  await expect
    .poll(() => page.evaluate(() => document.activeElement?.tagName ?? ''), {
      message: '点过视频之后键盘焦点一直留在 iframe 里',
    })
    .not.toBe('IFRAME')
}

/** 等查词卡片出来，返回卡片标题上的那个词（就是实际被查的词） */
async function lookedUpTerm(page: Page): Promise<string> {
  const card = page.getByTestId('lookup-card')
  await card.waitFor()
  return ((await card.getByTestId('lookup-term').textContent()) ?? '').trim()
}

/**
 * **单击**第 index 句的第一个词（v2.2：单击一个词就查它，没有中间那个「查『xxx』」气泡了）。
 * 等查词卡片出来，返回实际被查的词。
 */
export async function selectFirstWord(page: Page, index = 0): Promise<string> {
  const loc = page.getByTestId('sentence-text').nth(index)
  await loc.scrollIntoViewIfNeeded()
  /*
    量的是第一个**没被遮的词**自己的矩形，点它的正中间。
    不能按"这一句的左上角往里几个像素"算：换讲话人的句子开头有一个样式画的 `>>`，
    那几个像素落在记号上，不在任何一个词上。
  */
  const point = await loc.evaluate((el) => {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
    let node: Node | null
    while ((node = walker.nextNode())) {
      if (node.parentElement?.closest('.mask')) continue
      const m = /[\p{L}\p{N}]+(?:['’\-][\p{L}\p{N}]+)*/u.exec(node.textContent ?? '')
      if (!m) continue
      const range = document.createRange()
      range.setStart(node, m.index)
      range.setEnd(node, m.index + m[0].length)
      const r = range.getClientRects()[0]
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
    }
    throw new Error('这一句里没有可点的词')
  })
  await page.mouse.click(point.x, point.y)
  return lookedUpTerm(page)
}

/**
 * 单击字幕里**第一次出现**的某个词（按整词匹配），等查词卡片出来。
 * 点的是这个词在屏幕上的正中间——和用户拿鼠标点它是同一个动作。
 */
export async function clickWord(page: Page, word: string): Promise<string> {
  const point = await page.evaluate((w) => {
    const body = document.querySelector('[data-testid="transcript-body"]')
    if (!body) throw new Error('全文视图还没出来')
    const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT)
    const re = new RegExp(`(?<![\\p{L}\\p{N}])${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}])`, 'u')
    let node: Node | null
    while ((node = walker.nextNode())) {
      if (!node.parentElement?.closest('[data-testid="sentence-text"]')) continue
      const m = re.exec(node.textContent ?? '')
      if (!m) continue
      const range = document.createRange()
      range.setStart(node, m.index)
      range.setEnd(node, m.index + w.length)
      // 字幕列表是平滑滚动的：这里要立刻滚到位，不然量到的是滚到一半时的位置
      node.parentElement.scrollIntoView({ block: 'center', behavior: 'instant' })
      const r = range.getClientRects()[0]
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
    }
    throw new Error(`全文里找不到单词 ${JSON.stringify(w)}`)
  }, word)
  await page.mouse.click(point.x, point.y)
  return lookedUpTerm(page)
}

/**
 * 拖选第 index 句的整句文字（用选区 + mouseup 模拟拖选松手），等查词卡片出来。
 * 返回实际被查的文本。
 */
export async function selectSentence(page: Page, index = 0): Promise<string> {
  await page.evaluate((i) => {
    const el = document.querySelectorAll('[data-testid="sentence-text"]')[i]
    const range = document.createRange()
    range.selectNodeContents(el)
    const sel = window.getSelection()!
    sel.removeAllRanges()
    sel.addRange(range)
    el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))
  }, index)
  return lookedUpTerm(page)
}

/**
 * 拖选字幕里第一次出现的一段文字（词组、带标点的片段都行），等查词卡片出来。
 * 返回实际被查的文本（选区经过清理之后的样子）。
 */
export async function selectText(page: Page, needle: string): Promise<string> {
  await page.evaluate((s) => {
    const body = document.querySelector('[data-testid="transcript-body"]')
    if (!body) throw new Error('全文视图还没出来')
    const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT)
    let node: Node | null
    while ((node = walker.nextNode())) {
      // 只在句子的文字里找：查词卡片也在这个容器里，它里面的字不算
      if (!node.parentElement?.closest('[data-testid="sentence-text"]')) continue
      const idx = (node.textContent ?? '').indexOf(s)
      if (idx < 0) continue
      const range = document.createRange()
      range.setStart(node, idx)
      range.setEnd(node, idx + s.length)
      const sel = window.getSelection()!
      sel.removeAllRanges()
      sel.addRange(range)
      node.parentElement.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))
      return
    }
    throw new Error(`全文里找不到 ${JSON.stringify(s)}`)
  }, needle)
  return lookedUpTerm(page)
}

/**
 * 回到首屏（v2.2）。播放视图里没有链接输入框，换视频要先点字幕栏的「换一个视频」。
 * 已经在首屏就什么都不做。
 */
export async function goHome(page: Page): Promise<void> {
  const input = page.getByTestId('url-input')
  if (await input.isVisible()) return
  await page.getByTestId('change-video').click()
  await input.waitFor()
}

/**
 * 在首屏填链接。**不点加载**——调用方自己决定点按钮还是按回车。
 * 人在播放视图里时先回首屏（等同用户点「换一个视频」）。
 */
export async function fillUrl(page: Page, url: string): Promise<void> {
  await goHome(page)
  await page.getByTestId('url-input').fill(url)
}

/** 加载一个视频并等到播放器就绪。换视频时会先回首屏 */
export async function loadVideo(page: Page, url: string, timeout = 15_000): Promise<void> {
  await fillUrl(page, url)
  await page.getByTestId('load-button').click()
  await page
    .locator('[data-testid="player-status"][data-status="ready"]')
    .waitFor({ timeout })
}

/**
 * 给页面装一支**假麦克风**（v2.2 手动录音）。
 *
 * 把 `navigator.mediaDevices.getUserMedia` 换成一个返回合成音频流的函数：
 * 一个 440Hz 的正弦波接到 MediaStreamDestination 上。应用那一侧走的是**完全真实**的路径
 * （AudioContext 采样 → 攒 PCM → 编 WAV → IPC 落盘），只是声音不来自硬件——
 * 所以不碰真实的麦克风，也不会弹系统授权框。
 *
 * @param mode 'tone' 正常出声；'denied' 模拟用户拒绝授权；'missing' 模拟没有麦克风
 *
 * 页面上会留下 `window.__micCalls`：getUserMedia 被调了几次（用来验"第一次按下才要权限"）。
 */
export async function installFakeMic(
  page: Page,
  mode: 'tone' | 'denied' | 'missing' = 'tone',
): Promise<void> {
  await page.evaluate((m) => {
    const w = globalThis as unknown as { __micCalls: number; __micCtx?: AudioContext }
    w.__micCalls = 0
    navigator.mediaDevices.getUserMedia = async () => {
      w.__micCalls += 1
      if (m === 'denied') throw new DOMException('Permission denied', 'NotAllowedError')
      if (m === 'missing') throw new DOMException('Requested device not found', 'NotFoundError')
      const ctx = (w.__micCtx ??= new AudioContext())
      const osc = ctx.createOscillator()
      osc.frequency.value = 440
      const gain = ctx.createGain()
      gain.gain.value = 0.3
      const dest = ctx.createMediaStreamDestination()
      osc.connect(gain)
      gain.connect(dest)
      osc.start()
      return dest.stream
    }
  }, mode)
}

/** getUserMedia 到目前为止被调了几次（见 installFakeMic） */
export async function micCalls(page: Page): Promise<number> {
  return page.evaluate(() => (globalThis as unknown as { __micCalls: number }).__micCalls)
}
