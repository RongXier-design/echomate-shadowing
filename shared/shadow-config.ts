import type { ShadowConfig } from './types'

/**
 * 跟读断句参数（TDD §7.2 / §7.3）——设置页里能调的那三个。
 *
 * 为什么只开这三个：断句服务内部有十个旋钮（见 SegmentOptions），
 * 但其中七个是彼此耦合的实现细节（长静音阈值、从句标点等效气口……），
 * 把它们摆到界面上只会让人调出一组互相矛盾的值，然后断句变差、还不知道是自己调的。
 * 这三个是用户真正能凭感觉判断好坏的：
 *   · pauseMs       —— 静多久算一句说完了
 *   · maxWords      —— 一口气最多跟读几个词
 *   · maxDurationMs —— 一句最长多久
 * 其余的由它们**按比例派生**（见 segmenter.ts 的 toSegmentOptions）。
 *
 * 主进程和渲染进程共用这一份：界面上的上下限和主进程落库时的钳制必须是同一套，
 * 否则界面允许填 0、主进程存下去，断句会切出一地碎片而界面显示一切正常。
 */

export const DEFAULT_SHADOW_CONFIG: ShadowConfig = {
  pauseMs: 500,
}

/** 每个参数的可选范围。界面用它渲染滑块，主进程用它钳制脏数据——同一份 */
export const SHADOW_LIMITS = {
  pauseMs: { min: 150, max: 2000, step: 50 },
} as const satisfies Record<keyof ShadowConfig, { min: number; max: number; step: number }>

function clamp(raw: unknown, field: keyof ShadowConfig): number {
  // ⚠️ 不能直接 Number(raw)：Number(null) 和 Number('') 都是 **0**，而 0 是有限数，
  // 于是"这个键根本没存过"会被当成"用户填了 0"，钳到下限。
  // 表现是设置页一打开就显示最小值，而用户从没碰过这个旋钮。
  if (raw === null || raw === undefined || raw === '') return DEFAULT_SHADOW_CONFIG[field]

  const n = Number(raw)
  // NaN / Infinity / 手改过设置表留下的 'abc' 一律回默认，而不是回 0。
  // 回 0 的后果很隐蔽：maxWords=0 会让每个词都单独成一句，
  // 界面上只表现为"断句突然变得很碎"，没有任何报错。
  if (!Number.isFinite(n)) return DEFAULT_SHADOW_CONFIG[field]

  const { min, max } = SHADOW_LIMITS[field]
  return Math.min(max, Math.max(min, Math.round(n)))
}

/** 任何来路不明的输入（数据库、IPC、环境）进到断句之前都要过这一道 */
export function sanitizeShadowConfig(raw: Partial<Record<keyof ShadowConfig, unknown>>): ShadowConfig {
  return {
    pauseMs: clamp(raw.pauseMs, 'pauseMs'),
  }
}

export function isDefaultShadowConfig(c: ShadowConfig): boolean {
  return shadowSignature(c) === shadowSignature(DEFAULT_SHADOW_CONFIG)
}

/**
 * **断句算法的版本号。改了断句逻辑就把它 +1。**
 *
 * 为什么必须有它：指纹原先只含三个可调参数，于是
 * **改算法不改参数** 时指纹纹丝不动 —— 已经打开过的视频永远命中旧断句。
 * 真机上就栽过一次：findBreathPoint 修好之后，`…go to | college` 还在，
 * 因为那个视频读的是修复前切好的 shadow_units，而界面上没有任何迹象
 * 说明"你看到的不是当前算法的结果"。改完代码测试全绿、真机纹丝不动，
 * 是最费时间的一类问题。
 *
 * 什么时候要改：
 *   · 动了 segmenter.ts 里影响切分结果的任何逻辑（气口打分、门槛、长度规则…）
 *   · 动了 punctuation 相关、会改变喂给断句的文本的逻辑
 * 什么时候不用改：纯注释、纯重构且有测试证明输出逐字不变。
 *
 * 改这个值的代价很低：老视频下次打开时用库里的 cues 重切一次，
 * 不重抓字幕、不重新调模型补标点（见 captions-service 的 upgradeCached）。
 *
 * 沿革：
 *   v1 → v2  findBreathPoint 让从句标点在带标点文本上真正当得成气口
 *            （不再要求 silenceAfterMs 够大，位置门槛从 minSplitRatio 降到 minWords）
 *   v2 → v3  v1 断句规则扶正：标点主导、绝不按词数硬切
 *            （句末标点为首要断点；超限才切且必须切在最佳落点；
 *              同分取最接近正中；没有落点就整段不切）
 *   v4 → v5  断句统一成**唯一一条路** R1/R2/R3：删掉 punctuated=false 的
 *            独立算法与 maxWords / maxDurationMs；R3 改为递归切最大停顿，
 *            并顺带覆盖无标点文本；非语音标记（[Music] 等）在分词前剔除。
 *   v5 → v6  新增 **R0：换讲话人必断**。`>>` 从 token 文本里剥掉、
 *            换人处强制断开，R1/R2/R3 只在说话人段内工作。
 *            老视频必须重切：原先 `>>` 留在句子里，实测真实视频 593 个单元中
 *            有 47 个含 `>>`、其中 42 个卡在句子中间（一个单元里塞着两三个人的话）。
 *   v3 → v4  带标点那条路重写为 R1/R2/R3：
 *            R1 逢句末必切（排除 Dr. / e.g. / 3.14 这类假句末）；
 *            R2 句中标点前超过 minClauseWords 个词才切；
 *            R3 剩下仍 ≥ longSpanWords 的片段切在最大真实停顿处。
 *            无标点那条老路原样保留。
 *   v6 → v7  没有词级时间的人工字幕，在**行中间**的句末和非语音标记处拆开
 *            （segmenter.ts 的 splitLine，时间按字符位置估）。按秒数硬切的人工字幕
 *            原先只能在行尾切，实测一个 vlog 第一句 104 个词；行内的 `[music]`
 *            也随之剔掉。缩写判断改为只看最后一个词（整行 token 时原先查不到）。
 */
export const SEG_RULE_VERSION = 'v7'

/**
 * 一份参数的指纹，跟着断句结果一起存进 videos 表。
 *
 * 没有它的话，改完参数去看以前抓过的视频，读到的是**用旧参数切好的** shadow_units
 * ——界面上完全看不出来，用户只会觉得"设置没生效"。存了指纹就能在缓存命中时
 * 发现"这份单元不是当前参数切的"，就地重切（见 captions-service 的 upgradeCached）。
 *
 * 用人可读的字符串而不是哈希：出问题时 `SELECT segment_sig FROM videos` 一眼能看懂。
 */
export function shadowSignature(c: ShadowConfig): string {
  const s = sanitizeShadowConfig(c)
  return `${SEG_RULE_VERSION}:${s.pauseMs}`
}
