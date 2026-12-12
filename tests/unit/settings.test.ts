import { DEFAULT_VAD_CONFIG } from '@shared/vad-config'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { openDb, type Db } from '../../electron/main/services/db'
import { resolveLlmSettings } from '../../electron/main/services/llm/config'
import {
  readLlmSettings,
  readPlayOptions,
  readRecordConfig,
  readShadowConfig,
  readShadowSettings,
  readStudyBeep,
  readStudyGoalMs,
  readTipsSeen,
  writeLlmSettings,
  writeRecordConfig,
  writeShadowConfig,
  writeShadowSettings,
  writeStudyBeep,
  writeStudyGoalMs,
  writeTipSeen,
} from '../../electron/main/services/settings'
import { DEFAULT_MASK_CONFIG } from '@shared/mask-config'
import { DEFAULT_PLAY_OPTIONS } from '@shared/play-options'
import { DEFAULT_RECORD_CONFIG, RECORD_MAX_BYTES_OPTIONS } from '@shared/record-config'
import { DEFAULT_SHADOW_CONFIG, SHADOW_LIMITS } from '@shared/shadow-config'
import { STUDY_GOAL_MAX_MS } from '@shared/study-config'

let dir: string
let db: Db

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'shadow-settings-'))
  db = openDb(join(dir, 'test.db'))
})
afterEach(() => {
  db.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('settings 表', () => {
  it('没存过时返回空对象，交给 resolveLlmSettings 兜底', () => {
    expect(readLlmSettings(db)).toEqual({})
  })

  it('存了再读是同一份配置', () => {
    writeLlmSettings(db, { provider: 'anthropic', baseUrl: '', model: 'claude-opus-5' })
    expect(readLlmSettings(db)).toEqual({
      provider: 'anthropic',
      baseUrl: '',
      model: 'claude-opus-5',
    })
  })

  it('重复保存是覆盖，不会撑出多行', () => {
    writeLlmSettings(db, { provider: 'openai-compatible', baseUrl: 'https://a/v1', model: 'm1' })
    writeLlmSettings(db, { provider: 'openai-compatible', baseUrl: 'https://b/v1', model: 'm2' })

    expect(readLlmSettings(db).baseUrl).toBe('https://b/v1')
    expect(db.prepare("SELECT COUNT(*) n FROM settings WHERE key LIKE 'llm.%'").get()).toEqual({
      n: 3,
    })
  })

  it('存的时候把首尾空白去掉——地址末尾多一个空格会让 URL 拼错', () => {
    writeLlmSettings(db, { provider: 'openai-compatible', baseUrl: '  https://a/v1 ', model: ' m ' })
    expect(readLlmSettings(db)).toMatchObject({ baseUrl: 'https://a/v1', model: 'm' })
  })

  /**
   * 安全红线：settings 表是明文的（shadow.db 谁都能打开）。
   * key 必须走 keystore 单独加密存文件，这张表里不能有它的影子。
   */
  it('settings 表里不存 API key', () => {
    writeLlmSettings(db, { provider: 'anthropic', baseUrl: '', model: 'claude-opus-5' })
    const rows = db.prepare('SELECT key, value FROM settings').all() as Array<{
      key: string
      value: string
    }>
    expect(rows.map((r) => r.key).sort()).toEqual(['llm.baseUrl', 'llm.model', 'llm.provider'])
    expect(rows.some((r) => /key|token|secret/i.test(r.key))).toBe(false)
  })

  it('存过的配置压过环境变量（与 resolveLlmSettings 合起来的实际效果）', () => {
    writeLlmSettings(db, { provider: 'anthropic', baseUrl: '', model: 'claude-opus-5' })
    const merged = resolveLlmSettings(readLlmSettings(db), {
      SHADOW_LLM_PROVIDER: 'openai-compatible',
      SHADOW_LLM_MODEL: 'gpt-4o-mini',
    })
    expect(merged).toMatchObject({ provider: 'anthropic', model: 'claude-opus-5' })
  })
})

describe('跟读断句参数（M8）', () => {
  it('没存过时是默认值——而不是一堆 0', () => {
    expect(readShadowConfig(db)).toEqual(DEFAULT_SHADOW_CONFIG)
  })

  it('存了再读是同一份', () => {
    writeShadowConfig(db, { pauseMs: 800 })
    expect(readShadowConfig(db)).toEqual({ pauseMs: 800 })
  })

  it('写入返回的是清洗后的值，设置页可以直接拿去回显', () => {
    expect(writeShadowConfig(db, { pauseMs: 99_999 })).toEqual({
      pauseMs: SHADOW_LIMITS.pauseMs.max,
    })
  })

  it('重复保存是覆盖，不会撑出多行', () => {
    writeShadowConfig(db, { pauseMs: 700 })
    writeShadowConfig(db, { pauseMs: 900 })
    expect(db.prepare("SELECT COUNT(*) n FROM settings WHERE key LIKE 'shadow.%'").get()).toEqual({
      n: 1,
    })
  })

  /**
   * 这三条对着**库里已经存在的旧数据**，不是从空库开始的。
   * 每条测试都开一个新库的话，"带着历史数据升级"这条真实路径一次都验不到：
   * 用户的 shadow.db 是 M1 那会儿建的，里面可能有任何东西。
   */
  it('旧库里没有 shadow.* 这几个键时照样能读（v0 早期库）', () => {
    // 模拟一个 M7 时期的库：有 LLM 和复习设置，但没有跟读参数
    db.prepare("INSERT INTO settings (key, value) VALUES ('review.pace', 'relaxed')").run()
    db.prepare("INSERT INTO settings (key, value) VALUES ('llm.model', 'gpt-4o-mini')").run()

    expect(readShadowConfig(db)).toEqual(DEFAULT_SHADOW_CONFIG)
  })

  it('库里是手改过的脏值时回落到默认，不把断句搞碎', () => {
    for (const [k, v] of [
      ['shadow.pauseMs', 'abc'],
    ]) {
      db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run(k, v)
    }
    expect(readShadowConfig(db)).toEqual(DEFAULT_SHADOW_CONFIG)
  })

  it('只有一部分键存在时，缺的那些各自回默认', () => {
    db.prepare("INSERT INTO settings (key, value) VALUES ('shadow.pauseMs', '800')").run()
    expect(readShadowConfig(db)).toEqual({ ...DEFAULT_SHADOW_CONFIG, pauseMs: 800 })
  })

  it('跟读参数和 LLM / 复习设置互不干扰', () => {
    writeLlmSettings(db, { provider: 'anthropic', baseUrl: '', model: 'claude-opus-5' })
    writeShadowConfig(db, { pauseMs: 800 })

    expect(readLlmSettings(db)).toMatchObject({ model: 'claude-opus-5' })
    expect(readShadowConfig(db).pauseMs).toBe(800)
  })

  /** 安全红线同上：这几个键也在明文表里，别哪天有人往这儿塞点别的 */
  it('shadow.* 三个键之外不多写任何东西', () => {
    writeShadowConfig(db, DEFAULT_SHADOW_CONFIG)
    const keys = (db.prepare('SELECT key FROM settings').all() as Array<{ key: string }>).map(
      (r) => r.key,
    )
    expect(keys.sort()).toEqual(['shadow.pauseMs'])
  })
})

describe('shadow:getConfig / setConfig 的完整载荷', () => {
  it('读出来是断句 + 自动跟读 + 遮盖 + 录音一份对象', () => {
    expect(readShadowSettings(db)).toEqual({
      ...DEFAULT_SHADOW_CONFIG,
      // v2.3 自动跟读加回来，同样挂在这条通道上（默认关）
      vad: DEFAULT_VAD_CONFIG,
      // v2-M2：同一条通道上多带一个字段，老形状 { pauseMs } / vad 原样还在（TDD §10）
      mask: DEFAULT_MASK_CONFIG,
      // v2-M4 录音按同一条路再加一个字段（§6.1），前面三段一个字没动
      record: DEFAULT_RECORD_CONFIG,
      // 播放选项（单句循环 / 每句播完停下 / 速度）也挂在这条通道上
      play: DEFAULT_PLAY_OPTIONS,
    })
  })

  /**
   * 回归点：设置页"一打开不往库里写东西"是被 E2E 钉住的约束。
   * 整份对象写下去的话，拖一下断句滑块会连带落四个 VAD 键。
   */
  it('只写补丁里那一段：拖断句滑块不会顺手落 VAD 的键', () => {
    writeShadowSettings(db, { pauseMs: 900 })

    const keys = (
      db.prepare("SELECT key FROM settings WHERE key LIKE 'shadow.%'").all() as Array<{
        key: string
      }>
    ).map((r) => r.key)
    expect(keys).toEqual(['shadow.pauseMs'])
  })

  /**
   * v2-M2 遮盖走的是同一条通道。同一条约束对它也成立：
   * 切一下遮盖模式不该顺手把断句参数和四个 VAD 键也落进库里。
   */
  it('只改遮盖时，不会顺手落断句参数或 VAD 的键', () => {
    writeShadowSettings(db, { mask: { mode: 'all' } })

    const keys = (
      db.prepare("SELECT key FROM settings WHERE key LIKE 'shadow.%'").all() as Array<{
        key: string
      }>
    ).map((r) => r.key)
    expect(keys.sort()).toEqual(['shadow.mask.mode', 'shadow.mask.ratio'])
  })

  it('遮盖是补丁式写入：只改比例不会把模式刷回默认', () => {
    writeShadowSettings(db, { mask: { mode: 'reveal' } })
    const got = writeShadowSettings(db, { mask: { ratio: 50 } })

    expect(got.mask).toEqual({ mode: 'reveal', ratio: 50 })
  })

  it('改断句参数不会动已经存好的遮盖设置', () => {
    writeShadowSettings(db, { mask: { mode: 'all', ratio: 50 } })
    const got = writeShadowSettings(db, { pauseMs: 800 })

    expect(got.mask).toEqual({ mode: 'all', ratio: 50 })
  })

  it('空补丁什么都不写', () => {
    writeShadowSettings(db, {})
    expect(db.prepare("SELECT COUNT(*) n FROM settings WHERE key LIKE 'shadow.%'").get()).toEqual({
      n: 0,
    })
  })

})

// ---------------------------------------------------------------------------
// 播放选项（单句循环 / 每句播完停下 / 速度）
// ---------------------------------------------------------------------------

describe('播放选项', () => {
  it('老库里没有这三个键：不循环、每句停下、1×', () => {
    expect(readPlayOptions(db)).toEqual(DEFAULT_PLAY_OPTIONS)
    expect(readPlayOptions(db)).toEqual({ loop: false, pauseAtEnd: true, rate: 1 })
  })

  it('三项都记得住，读回来和写进去的一样', () => {
    const got = writeShadowSettings(db, { play: { loop: true, pauseAtEnd: false, rate: 1.25 } })
    expect(got.play).toEqual({ loop: true, pauseAtEnd: false, rate: 1.25 })
    expect(readPlayOptions(db)).toEqual({ loop: true, pauseAtEnd: false, rate: 1.25 })
  })

  it('是补丁式写入：只关「每句播完停下」不会把循环和速度刷回默认', () => {
    writeShadowSettings(db, { play: { loop: true, rate: 0.75 } })
    const got = writeShadowSettings(db, { play: { pauseAtEnd: false } })
    expect(got.play).toEqual({ loop: true, pauseAtEnd: false, rate: 0.75 })
  })

  it('只落 shadow.play.* 三个键，不顺手写断句、遮盖、录音', () => {
    writeShadowSettings(db, { play: { loop: true } })
    const keys = (
      db.prepare("SELECT key FROM settings WHERE key LIKE 'shadow.%'").all() as Array<{
        key: string
      }>
    ).map((r) => r.key)
    expect(keys.sort()).toEqual(['shadow.play.loop', 'shadow.play.pauseAtEnd', 'shadow.play.rate'])
  })

  it('库里的脏值读回来是默认值；三档之外的速度不落库', () => {
    for (const [k, v] of [
      ['shadow.play.loop', 'yes'],
      ['shadow.play.pauseAtEnd', ''],
      ['shadow.play.rate', '3'],
    ]) {
      db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run(k, v)
    }
    expect(readPlayOptions(db)).toEqual(DEFAULT_PLAY_OPTIONS)

    expect(writeShadowSettings(db, { play: { rate: 1.5 } }).play.rate).toBe(1)
  })
})

// ---------------------------------------------------------------------------
// v2-M4 跟读录音（§6.1 / §6.7）
// ---------------------------------------------------------------------------

describe('录音设置（v2-M4）', () => {
  it('没存过 = 上限 500MB', () => {
    expect(readRecordConfig(db)).toEqual(DEFAULT_RECORD_CONFIG)
    expect(readRecordConfig(db)).toEqual({ maxBytes: 500 * 1024 * 1024 })
  })

  /**
   * v2.2 去掉了「跟读录音」开关（录音改成按回车手动开始），那个键老库里还躺着——读的时候不认它。
   * 自动跟读 v2.3 加回来了，键名和 v2.1 一字不差：用过 v2.1 的库里存着的设置原样接上。
   */
  it('老库里的 shadow.record.enabled 不认；shadow.vad.* 原样接上', () => {
    for (const [k, v] of [
      ['shadow.record.enabled', '1'],
      ['shadow.record.maxBytes', '0'],
      ['shadow.vad.enabled', '1'],
      ['shadow.vad.silenceMs', '900'],
    ]) {
      db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run(k, v)
    }

    expect(readRecordConfig(db)).toEqual({ maxBytes: 0 })
    expect(Object.keys(readShadowSettings(db)).sort()).toEqual(['mask', 'pauseMs', 'play', 'record', 'vad'])
    expect(readShadowSettings(db).vad).toEqual({ ...DEFAULT_VAD_CONFIG, enabled: true, silenceMs: 900 })

    writeShadowSettings(db, { record: { maxBytes: RECORD_MAX_BYTES_OPTIONS[0] } })
    const row = (k: string) =>
      (db.prepare('SELECT value FROM settings WHERE key = ?').get(k) as { value: string }).value
    // 残留的键原样留着，没人去改它
    expect(row('shadow.record.enabled')).toBe('1')
    expect(row('shadow.vad.silenceMs')).toBe('900')
  })

  it('自动跟读：只写补丁里出现的字段，脏值钳到范围里', () => {
    expect(readShadowSettings(db).vad).toEqual(DEFAULT_VAD_CONFIG)
    const saved = writeShadowSettings(db, { vad: { enabled: true } })
    expect(saved.vad.enabled).toBe(true)
    const keys = () =>
      (db.prepare("SELECT key FROM settings WHERE key LIKE 'shadow.vad.%'").all() as Array<{ key: string }>)
        .map((r) => r.key)
        .sort()
    // 拨开关不连带把三个微调的默认值写进库
    expect(keys()).toEqual(['shadow.vad.enabled'])
    expect(writeShadowSettings(db, { vad: { speechTimeoutMs: 999_999 } }).vad.speechTimeoutMs).toBe(30_000)
    expect(keys()).toEqual(['shadow.vad.enabled', 'shadow.vad.speechTimeoutMs'])
    expect(writeShadowSettings(db, { vad: { enabled: false } }).vad).toMatchObject({ enabled: false, speechTimeoutMs: 30_000 })
  })

  it('只改录音上限时，只落 shadow.record.maxBytes 这一个键', () => {
    writeShadowSettings(db, { record: { maxBytes: 0 } })
    const keys = (
      db.prepare("SELECT key FROM settings WHERE key LIKE 'shadow.%'").all() as Array<{
        key: string
      }>
    ).map((r) => r.key)
    expect(keys).toEqual(['shadow.record.maxBytes'])
  })

  /**
   * 上限脏值回**默认**而不是回 0。
   * 回 0 就是"不限"——把一个坏数据静默读成"随便存吧"，
   * 正好是这个设置存在的理由的反面。
   */
  it('上限脏值一律回默认 500MB，不会变成"不限"', () => {
    for (const raw of ['abc', '', 'NaN', '-1']) {
      db.prepare(
        "INSERT INTO settings (key, value) VALUES ('shadow.record.maxBytes', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      ).run(raw)
      expect(readRecordConfig(db).maxBytes, `${raw} 该回默认`).toBe(DEFAULT_RECORD_CONFIG.maxBytes)
    }
  })

  it('0（不限）是一个合法档位，存得住、读得回', () => {
    expect(writeRecordConfig(db, { maxBytes: 0 }).maxBytes).toBe(0)
    expect(readRecordConfig(db).maxBytes).toBe(0)
  })

  /**
   * 不在档位上的值会被**吸附到最近的档位**，不是钳制。
   * 留一个 370MB 活着的话，设置页那四个按钮没有一个是选中态——
   * 用户看到的是"我明明设过上限，但这里一个都没亮"。
   */
  it('不在档位上的值吸附到最近的档位', () => {
    expect(writeRecordConfig(db, { maxBytes: 370 * 1024 * 1024 }).maxBytes).toBe(
      500 * 1024 * 1024,
    )
    expect(writeRecordConfig(db, { maxBytes: 99 * 1024 * 1024 }).maxBytes).toBe(100 * 1024 * 1024)
    // 比最大档位还大：给最宽的那一档，而不是悄悄变成"不限"
    expect(writeRecordConfig(db, { maxBytes: 99 * 1024 * 1024 * 1024 }).maxBytes).toBe(
      1024 * 1024 * 1024,
    )
  })
})

// ---------------------------------------------------------------------------
// v2.2 达成目标时响不响一声
// ---------------------------------------------------------------------------

describe('达成目标时响一声（v2.2）', () => {
  /** 默认关：没存过就是关，老用户升级之后也不会突然开始响 */
  it('没存过 = 关', () => {
    expect(readStudyBeep(db)).toBe(false)
  })

  it('开了读回来是开，关了读回来是关', () => {
    expect(writeStudyBeep(db, true)).toBe(true)
    expect(readStudyBeep(db)).toBe(true)
    expect(writeStudyBeep(db, false)).toBe(false)
    expect(readStudyBeep(db)).toBe(false)
  })

  /** 只认严格的 true：IPC 入参不可信，一个坏值不该把提示音打开 */
  it("脏值一律当关：'true' / 1 / null / 对象", () => {
    for (const dirty of ['true', 1, null, undefined, {}]) {
      writeStudyBeep(db, true)
      expect(writeStudyBeep(db, dirty)).toBe(false)
      expect(readStudyBeep(db)).toBe(false)
    }
  })

  it('库里的值被改坏了也当关', () => {
    db.prepare("INSERT INTO settings (key, value) VALUES ('study.timer.beep', 'yes')").run()
    expect(readStudyBeep(db)).toBe(false)
  })

  it('只落 study.timer.beep 这一行，不动今日目标', () => {
    writeStudyGoalMs(db, 30 * 60_000)
    writeStudyBeep(db, true)
    const rows = db.prepare('SELECT key, value FROM settings ORDER BY key').all()
    expect(rows).toEqual([
      { key: 'study.timer.beep', value: '1' },
      { key: 'study.timer.goalMs', value: String(30 * 60_000) },
    ])
  })
})

// ---------------------------------------------------------------------------
// v2-M3 学习计时器的今日目标
// ---------------------------------------------------------------------------

describe('今日目标（v2-M3）', () => {
  it('没存过 = 不设目标', () => {
    expect(readStudyGoalMs(db)).toBe(0)
  })

  it('存了再读是同一个值，返回的是清洗后的值', () => {
    expect(writeStudyGoalMs(db, 30 * 60_000)).toBe(30 * 60_000)
    expect(readStudyGoalMs(db)).toBe(30 * 60_000)
  })

  it('脏值不许落盘：写进去的是清洗后的 0', () => {
    expect(writeStudyGoalMs(db, 'abc')).toBe(0)
    expect(db.prepare("SELECT value FROM settings WHERE key = 'study.timer.goalMs'").get()).toEqual({
      value: '0',
    })
    expect(readStudyGoalMs(db)).toBe(0)
  })

  it('超过一天的目标钳到一天', () => {
    expect(writeStudyGoalMs(db, STUDY_GOAL_MAX_MS + 1)).toBe(STUDY_GOAL_MAX_MS)
  })

  /**
   * 和遮盖、VAD 同一条约束：改目标**只**落 study.timer.goalMs 这一行，
   * 不该顺手把跟读那几个键也写进去（它们各有各的"用户从没碰过"语义）。
   */
  it('改目标不会顺手落跟读 / 遮盖的键', () => {
    writeStudyGoalMs(db, 20 * 60_000)

    const keys = (db.prepare('SELECT key FROM settings').all() as Array<{ key: string }>).map(
      (r) => r.key,
    )
    expect(keys).toEqual(['study.timer.goalMs'])
  })

  /** 反过来也成立：改跟读参数不会动已经设好的目标 */
  it('改跟读参数不会动已经设好的目标', () => {
    writeStudyGoalMs(db, 45 * 60_000)
    writeShadowSettings(db, { pauseMs: 800, mask: { mode: 'all' } })

    expect(readStudyGoalMs(db)).toBe(45 * 60_000)
  })
})

/**
 * 用到时才出现的提示（设计稿 Tips）：每条只出现一次，看过了记在 settings 表里。
 */
describe('提示看过没有', () => {
  it('没存过：两条都没看过', () => {
    expect(readTipsSeen(db)).toEqual({ lookup: false, listen: false })
  })

  it('记一条只动这一条，重开库还在', () => {
    writeTipSeen(db, 'lookup')
    expect(readTipsSeen(db)).toEqual({ lookup: true, listen: false })

    db.close()
    db = openDb(join(dir, 'test.db'))
    expect(readTipsSeen(db)).toEqual({ lookup: true, listen: false })
  })

  /** 存坏了当没看过：多提示一次比永远不提示好 */
  it("只认 '1'，别的值都当没看过", () => {
    db.prepare("INSERT INTO settings (key, value) VALUES ('tips.seen.listen', 'yes')").run()
    expect(readTipsSeen(db).listen).toBe(false)
  })
})
