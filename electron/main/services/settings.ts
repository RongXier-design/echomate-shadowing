import { sanitizeAboutMe } from '@shared/about-me'
import { DEFAULT_REVIEW_CONFIG, paceOf } from '@shared/review'
import { TIP_IDS, type TipId, type TipsSeen } from '@shared/tips'
import { sanitizeMaskConfig } from '@shared/mask-config'
import { sanitizePlayOptions } from '@shared/play-options'
import { sanitizeRecordConfig } from '@shared/record-config'
import { sanitizeStudyGoalMs } from '@shared/study-config'
import { sanitizeShadowConfig } from '@shared/shadow-config'
import { sanitizeVadConfig } from '@shared/vad-config'
import type {
  LlmSettings,
  MaskConfig,
  PlayOptions,
  RecordConfig,
  ReviewConfig,
  ShadowConfig,
  ShadowSettings,
  ShadowSettingsPatch,
  ShadowVadConfig,
} from '@shared/types'
import { isProviderKind } from './llm/config'
import type { Db } from './db'

/**
 * settings 表的读写（key-value）。
 *
 * ⚠️ 这里**只存非敏感配置**。API key 走 keystore.ts 单独加密存文件，
 * 不进这张表——数据库文件是明文的，任何能读到 shadow.db 的人都能读到它。
 */

const KEYS = {
  provider: 'llm.provider',
  baseUrl: 'llm.baseUrl',
  model: 'llm.model',
  reviewPace: 'review.pace',
  reviewDailyLimit: 'review.dailyLimit',
  shadowPauseMs: 'shadow.pauseMs',
  // v2-M2 字幕遮盖。同样不新增表、不新增 channel。
  // 只有模式和比例两项：v2.2 起遮的是固定的难词，没有随机种子（见 shared/mask.ts）
  maskMode: 'shadow.mask.mode',
  maskRatio: 'shadow.mask.ratio',
  // v2-M3 学习计时器的今日目标。0 / 没存过 = 不设目标（§5.4）。
  // **只有目标进这张表**：今天累计在 study_days 表里，
  // 而"在不在计时"根本不落库（退出后下次打开一律是暂停，§5.2）
  studyGoalMs: 'study.timer.goalMs',
  // v2.2 达成目标时响不响一声。**默认关**：没存过 = 关，只有用户在设置页打开过才是 '1'
  studyBeep: 'study.timer.beep',
  recordMaxBytes: 'shadow.record.maxBytes',
  // 自动跟读（v2.3 加回来）。键名和 v2.1 一字不差：用过 v2.1 的库里存着的设置原样接上
  vadEnabled: 'shadow.vad.enabled',
  vadSilenceMs: 'shadow.vad.silenceMs',
  vadSpeechTimeoutMs: 'shadow.vad.speechTimeoutMs',
  vadSensitivity: 'shadow.vad.sensitivity',
  // 播放选项（跟读控制的「播放选项」浮层）。开关存 '1' / '0'，速度存数字
  playLoop: 'shadow.play.loop',
  playPauseAtEnd: 'shadow.play.pauseAtEnd',
  playRate: 'shadow.play.rate',
  /*
    ⚠️ 这里曾有 `dictOnlineAudio: 'dict.onlineAudio'`（v2.1-M2-5 在线真人发音），
    **v2.1-M7-5e 随功能一起删了**（ADR-8）。用过 2.1 开发版的库里可能还留着这个键，
    值是 '0' / '1'：**不迁移、不删、没人再读**（TDD §11）。别再拿这个键名做别的用途。
  */
  /*
    v2.1-M4-4「关于我」（§7.2）。缺省 = 空（占位提示不是值）。
    ⚠️ 它**会出境**（每次解词随请求发给 LLM 服务商），所以它和上面那些不一样：
    设置页必须一直写明这件事（`ABOUT_ME_PRIVACY`）。不放进 keystore 是因为它不是凭据——
    用户自己写、自己决定发给谁，加密存储挡不住的是"发出去"，而那正是它的用途。
  */
  aboutMe: 'lookup.aboutMe',
  /*
    v2.1-M5-3 生词本清理提示（§8.2）。「稍后再说」时记下的**条数**，再多 100 条才再提醒。
    没记过 = 没有这一行（不写空串）。条数掉回 1,000 以下时**删掉这一行**（作废），
    见 services/vocab.ts 的 `dropStaleCleanupNotice`。
  */
  cleanupNoticeAt: 'vocab.cleanupNoticeAt',
  /*
    钥匙串**上一次成功访问**时的应用版本号（不是密钥，也不含密钥的任何信息）。
    和当前版本一致 = 系统已经放行过这一版，界面不用再提前说明；
    没有这一行、或版本变了 = 下一次访问钥匙串前，界面要先说明系统会问什么。
    记版本而不是记一个 '1'：没有开发者签名的应用每次更新后系统都会重新确认一次。
  */
  // 键名刻意不带 key / token / secret 字样：settings 表是明文的，有用例按键名扫这张表
  keychainOkVersion: 'secureStore.okVersion',
  /*
    首次启动引导走完（或被跳过）的时刻，毫秒时间戳。没有这一行 = 还没走过，下次启动要出引导。
    记时刻而不是记一个 '1'：排查"为什么这台机器没出引导"时，看得出是哪天走完的。
  */
  onboardingDoneAt: 'onboarding.doneAt',
  /*
    从菜单重看上手引导、而且示例视频是这一趟才进视频库的：'1'。没在重看 = 没有这一行。
    重看结束时渲染层把示例视频拿掉、删掉这一行；中途关了窗口或退出应用，
    下次开窗口时主进程看到这一行就替它收拾（见 ipc/onboarding.ts 的 cleanUpInterruptedReplay）。
  */
  onboardingReplaySample: 'onboarding.replaySample',
  /*
    用到时才出现的提示（shared/tips.ts）。每条一行：`tips.seen.lookup` / `tips.seen.listen`，
    看过（点了「知道了」或者用过那个功能）= '1'，没看过 = 没有这一行。
  */
  tipSeenPrefix: 'tips.seen.',
} as const

function get(db: Db, key: string): string | null {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as
    | { value: string }
    | undefined
  return row?.value ?? null
}

function set(db: Db, key: string, value: string): void {
  db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  ).run(key, value)
}

/** 读出已保存的部分配置；没存过的字段不出现，交给 resolveLlmSettings 去补 */
export function readLlmSettings(db: Db): Partial<LlmSettings> {
  const provider = get(db, KEYS.provider)
  const baseUrl = get(db, KEYS.baseUrl)
  const model = get(db, KEYS.model)

  return {
    ...(isProviderKind(provider) ? { provider } : {}),
    ...(baseUrl !== null ? { baseUrl } : {}),
    ...(model !== null ? { model } : {}),
  }
}

export function writeLlmSettings(db: Db, settings: LlmSettings): void {
  const tx = db.transaction(() => {
    set(db, KEYS.provider, settings.provider)
    set(db, KEYS.baseUrl, settings.baseUrl.trim())
    set(db, KEYS.model, settings.model.trim())
  })
  tx()
}

// ---------------------------------------------------------------------------
// M7 复习配置
// ---------------------------------------------------------------------------

/**
 * 复习节奏 + 每日上限。
 *
 * 和 LLM 设置分开两组读写，不合并成一个大对象：
 * 合并了就得改 settings:get / settings:save 的返回形状，
 * 而那两条通道已经有设置页和一整组 E2E 压在上面了。
 */
export function readReviewConfig(db: Db): ReviewConfig {
  const rawLimit = Number(get(db, KEYS.reviewDailyLimit))
  // 脏数据（手改过表、旧版本留下的值）一律回落到默认：
  // 一个 NaN 或负数上限会算出一个空队列，而界面上只会显示"今天没有要复习的"。
  const dailyLimit = Number.isFinite(rawLimit)
    ? Math.max(0, Math.floor(rawLimit))
    : DEFAULT_REVIEW_CONFIG.dailyLimit

  return {
    pace: paceOf(get(db, KEYS.reviewPace)),
    dailyLimit: get(db, KEYS.reviewDailyLimit) === null ? DEFAULT_REVIEW_CONFIG.dailyLimit : dailyLimit,
  }
}

export function writeReviewConfig(db: Db, config: ReviewConfig): void {
  const tx = db.transaction(() => {
    set(db, KEYS.reviewPace, paceOf(config.pace))
    set(db, KEYS.reviewDailyLimit, String(Math.max(0, Math.floor(config.dailyLimit || 0))))
  })
  tx()
}

// ---------------------------------------------------------------------------
// M8 跟读断句参数
// ---------------------------------------------------------------------------

/**
 * 跟读断句参数（pauseMs / maxWords / maxDurationMs）。
 *
 * 读的时候一定要过 sanitizeShadowConfig，不能直接 Number() 了事：
 * 这张表在磁盘上是明文的 SQLite，值可能是旧版本写的、手改的、甚至空字符串。
 * 一个 NaN 的 maxWords 会让断句把每个词都切成一句，而界面上只表现为
 * "断句怎么突然这么碎"，没有任何报错指向这里。
 */
export function readShadowConfig(db: Db): ShadowConfig {
  return sanitizeShadowConfig({ pauseMs: get(db, KEYS.shadowPauseMs) })
}

/** 写之前同样清洗一遍：坏值不许落盘，读的那一侧也就不必替它兜底两次 */
export function writeShadowConfig(db: Db, config: Partial<ShadowConfig>): ShadowConfig {
  const clean = sanitizeShadowConfig(config)
  const tx = db.transaction(() => {
    set(db, KEYS.shadowPauseMs, String(clean.pauseMs))
  })
  tx()
  return clean
}

// ---------------------------------------------------------------------------
// v2-M2 字幕遮盖
// ---------------------------------------------------------------------------

/**
 * 遮盖模式与比例。**读写分开两个函数**：
 * 切一下遮盖模式不该顺手把断句参数也写进库里。
 */
export function readMaskConfig(db: Db): MaskConfig {
  return sanitizeMaskConfig({
    mode: get(db, KEYS.maskMode),
    ratio: get(db, KEYS.maskRatio),
  })
}

/** 传进来的是**补丁**：没提到的字段保持库里原值，而不是被默认值刷掉 */
export function writeMaskConfig(db: Db, patch: Partial<MaskConfig>): MaskConfig {
  const clean = sanitizeMaskConfig({ ...readMaskConfig(db), ...patch })
  const tx = db.transaction(() => {
    set(db, KEYS.maskMode, clean.mode)
    set(db, KEYS.maskRatio, String(clean.ratio))
  })
  tx()
  return clean
}

// ---------------------------------------------------------------------------
// v2-M3 学习计时器的今日目标
// ---------------------------------------------------------------------------

/**
 * 今日目标（毫秒）。0 = 不设目标。
 *
 * 和遮盖一样**单独一组读写**，而且**不挂在 `shadow:getConfig` 上**
 * （§5.4）：计时器在 tab 栏所有页面都显示，不该为了读一个目标值
 * 去取一整份跟读配置；反过来，改一下目标也不该顺手落断句的键。
 */
export function readStudyGoalMs(db: Db): number {
  return sanitizeStudyGoalMs(get(db, KEYS.studyGoalMs))
}

/** 写之前同样清洗一遍，坏值不许落盘。返回清洗后的值供界面回显 */
export function writeStudyGoalMs(db: Db, raw: unknown): number {
  const clean = sanitizeStudyGoalMs(raw)
  set(db, KEYS.studyGoalMs, String(clean))
  return clean
}

/**
 * 达成目标时响不响一声（v2.2）。只认 `'1'` 是开：没存过、存坏了都当关——
 * 一个坏值把提示音读成"开"，用户会在毫无准备时听到一声响。
 */
export function readStudyBeep(db: Db): boolean {
  return get(db, KEYS.studyBeep) === '1'
}

/** 只认严格的 `true`（IPC 入参不可信）。返回落库后的值供界面回显 */
export function writeStudyBeep(db: Db, raw: unknown): boolean {
  const on = raw === true
  set(db, KEYS.studyBeep, on ? '1' : '0')
  return on
}

// ---------------------------------------------------------------------------
// v2-M4 跟读录音
// ---------------------------------------------------------------------------

/**
 * 录音的空间上限（开关在 v2.2 去掉了）。和遮盖一样**读写分开两个函数**：
 * 改一下上限不该顺手把断句的键也写进库里。
 */
export function readRecordConfig(db: Db): RecordConfig {
  return sanitizeRecordConfig({
    maxBytes: get(db, KEYS.recordMaxBytes),
  })
}

/** 传进来的是**补丁**：没提到的字段保持库里原值，而不是被默认值刷掉 */
export function writeRecordConfig(db: Db, patch: Partial<RecordConfig>): RecordConfig {
  const clean = sanitizeRecordConfig({ ...readRecordConfig(db), ...patch })
  const tx = db.transaction(() => {
    set(db, KEYS.recordMaxBytes, String(clean.maxBytes))
  })
  tx()
  return clean
}

// ---------------------------------------------------------------------------
// 播放选项（单句循环 / 每句播完停下 / 速度）
// ---------------------------------------------------------------------------

/** 老库里没有这三个键：读出来就是默认值（不循环、每句停、1×） */
export function readPlayOptions(db: Db): PlayOptions {
  return sanitizePlayOptions({
    loop: get(db, KEYS.playLoop),
    pauseAtEnd: get(db, KEYS.playPauseAtEnd),
    rate: get(db, KEYS.playRate),
  })
}

/** 传进来的是**补丁**：没提到的字段保持库里原值，而不是被默认值刷掉 */
export function writePlayOptions(db: Db, patch: Partial<PlayOptions>): PlayOptions {
  const clean = sanitizePlayOptions({ ...readPlayOptions(db), ...patch })
  const tx = db.transaction(() => {
    set(db, KEYS.playLoop, clean.loop ? '1' : '0')
    set(db, KEYS.playPauseAtEnd, clean.pauseAtEnd ? '1' : '0')
    set(db, KEYS.playRate, String(clean.rate))
  })
  tx()
  return clean
}

/** `shadow:getConfig` 的完整视图：断句 + 遮盖 + 录音 + 播放选项 */
/**
 * 自动跟读的四个参数（v2.3）。读的时候清洗：库里可能是 v2.1 滑块留下的、不在步长上的值，
 * 或者手改过的脏值——都钳到范围里再交出去。
 */
export function readVadConfig(db: Db): ShadowVadConfig {
  return sanitizeVadConfig({
    enabled: get(db, KEYS.vadEnabled),
    silenceMs: get(db, KEYS.vadSilenceMs),
    speechTimeoutMs: get(db, KEYS.vadSpeechTimeoutMs),
    sensitivity: get(db, KEYS.vadSensitivity),
  })
}

/**
 * 只写补丁里出现的字段（和整份 `writeShadowSettings` 同一条约束）：
 * 拨一下开关不该连带把三个微调的默认值写进库，那样就分不出"从没碰过"和"手动调回了默认值"。
 */
export function writeVadConfig(db: Db, patch: Partial<ShadowVadConfig>): ShadowVadConfig {
  const clean = sanitizeVadConfig({ ...readVadConfig(db), ...patch })
  // 开关存 '1' / '0'（和播放选项一样），出问题时 SELECT 出来一眼能看懂
  if (patch.enabled !== undefined) set(db, KEYS.vadEnabled, clean.enabled ? '1' : '0')
  if (patch.silenceMs !== undefined) set(db, KEYS.vadSilenceMs, String(clean.silenceMs))
  if (patch.speechTimeoutMs !== undefined) set(db, KEYS.vadSpeechTimeoutMs, String(clean.speechTimeoutMs))
  if (patch.sensitivity !== undefined) set(db, KEYS.vadSensitivity, String(clean.sensitivity))
  return clean
}

export function readShadowSettings(db: Db): ShadowSettings {
  return {
    ...readShadowConfig(db),
    vad: readVadConfig(db),
    mask: readMaskConfig(db),
    record: readRecordConfig(db),
    play: readPlayOptions(db),
  }
}

/**
 * `shadow:setConfig`。**只写补丁里出现的那部分**。
 *
 * 这不是洁癖：设置页"一打开不往库里写东西"是被 E2E 钉住的约束
 * （写了就再也分不出"从没碰过"和"手动选了默认值"）。整份对象写下去的话，
 * 拖一下断句滑块会连带落遮盖和录音的键，那条用例当场变红——而它是对的。
 */
export function writeShadowSettings(db: Db, patch: ShadowSettingsPatch): ShadowSettings {
  const tx = db.transaction(() => {
    if (patch.pauseMs !== undefined) writeShadowConfig(db, { pauseMs: patch.pauseMs })
    if (patch.vad !== undefined) writeVadConfig(db, patch.vad)
    if (patch.mask !== undefined) writeMaskConfig(db, patch.mask)
    if (patch.record !== undefined) writeRecordConfig(db, patch.record)
    if (patch.play !== undefined) writePlayOptions(db, patch.play)
  })
  tx()
  return readShadowSettings(db)
}

// ---------------------------------------------------------------------------
// v2.1-M4-4「关于我」
// ---------------------------------------------------------------------------

/**
 * 读的时候也清理一次：库里那个值可能是手改过的、或者将来别的入口忘了拦的超长值。
 * 不清的话它会原样拼进提示词——那一层虽然还会再清一次，但设置页上显示的
 * 会是一段"存着 800 字、计数却说最多 500"的东西。
 */
export function readAboutMe(db: Db): string {
  return sanitizeAboutMe(get(db, KEYS.aboutMe))
}

/** 返回**实际存下的**值（清理之后的），界面拿它回填，免得显示的和存的不一样 */
export function writeAboutMe(db: Db, text: unknown): string {
  const clean = sanitizeAboutMe(text)
  set(db, KEYS.aboutMe, clean)
  return clean
}

// ---------------------------------------------------------------------------
// v2.1-M5-3 生词本清理提示
// ---------------------------------------------------------------------------

/**
 * 「稍后再说」记下的条数。没记过、或者库里是脏值（非整数 / 负数 / 空串）一律当 **null**：
 * 脏值当成数字用的话，NaN 会让 `total >= NaN + 100` 永远是 false——
 * 表现是"再也不提醒了"，不报错。
 */
export function readCleanupNoticeAt(db: Db): number | null {
  const raw = get(db, KEYS.cleanupNoticeAt)
  if (raw === null || raw.trim() === '') return null
  const n = Number(raw)
  return Number.isInteger(n) && n >= 0 ? n : null
}

export function writeCleanupNoticeAt(db: Db, total: number): void {
  set(db, KEYS.cleanupNoticeAt, String(Math.max(0, Math.floor(total))))
}

/** 作废：删掉这一行，而不是写空串（"没记过"只有一种样子） */
export function clearCleanupNoticeAt(db: Db): void {
  db.prepare('DELETE FROM settings WHERE key = ?').run(KEYS.cleanupNoticeAt)
}

/** 钥匙串上一次成功访问时的应用版本；没成功过是 null */
export function readKeychainOkVersion(db: Db): string | null {
  return get(db, KEYS.keychainOkVersion)
}

export function writeKeychainOkVersion(db: Db, version: string): void {
  set(db, KEYS.keychainOkVersion, version)
}

// ---------------------------------------------------------------------------
// 首次启动引导
// ---------------------------------------------------------------------------

/** 引导走完（或跳过）了没有。只看这一行**在不在**，不解析它的值 */
export function readOnboardingDone(db: Db): boolean {
  return get(db, KEYS.onboardingDoneAt) !== null
}

/** 记下"引导已经走完"。重复调用不改第一次记下的时刻 */
export function writeOnboardingDone(db: Db, now: number): void {
  if (readOnboardingDone(db)) return
  set(db, KEYS.onboardingDoneAt, String(Math.floor(now)))
}

/** 重看引导时示例视频是不是这一趟加进库的、还没收拾（见 KEYS.onboardingReplaySample） */
export function readReplaySample(db: Db): boolean {
  return get(db, KEYS.onboardingReplaySample) === '1'
}

export function writeReplaySample(db: Db, added: boolean): void {
  if (added) set(db, KEYS.onboardingReplaySample, '1')
  else db.prepare('DELETE FROM settings WHERE key = ?').run(KEYS.onboardingReplaySample)
}

// ---------------------------------------------------------------------------
// 用到时才出现的提示（设计稿 Tips）
// ---------------------------------------------------------------------------

/** 每条提示看过没有。只认 `'1'`：没存过、存坏了都当没看过——多提示一次比永远不提示好 */
export function readTipsSeen(db: Db): TipsSeen {
  const seen = {} as TipsSeen
  for (const id of TIP_IDS) seen[id] = get(db, KEYS.tipSeenPrefix + id) === '1'
  return seen
}

/** 记下"这一条看过了"。只有这一个方向：提示没有"重新打开"的入口 */
export function writeTipSeen(db: Db, id: TipId): void {
  set(db, KEYS.tipSeenPrefix + id, '1')
}
