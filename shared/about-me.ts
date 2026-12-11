/**
 * 「关于我」（v2.1-M4-4，TDD §7.2）：一段自由文本，每次 AI 解词时随请求发给 LLM 服务商，
 * 让模型挑更贴近用户的例子。
 *
 * 这个文件放三样东西，主进程（存 / 读 / 拼提示词）和渲染进程（设置页）共用一份：
 *   · 上限和清理规则（`sanitizeAboutMe`）；
 *   · 设置页的三句文案；
 *   · 「发出去的内容」和隐私说明之间的对照表（`OUTBOUND_PHRASES`）。
 */

/** 最多多少字（Xixi 2026-11-13 定；之前口头说过 300，统一成 500） */
export const ABOUT_ME_MAX_CHARS = 500

/**
 * 按**字符**数，不按 UTF-16 长度。
 *
 * `'😀'.length === 2`：按 `.length` 截的话，第 500 个"字"是 emoji 时会被切成半个，
 * 发出去的是一个孤立的代理项（乱码），界面上的计数也会和用户眼里的字数对不上。
 */
export function aboutMeLength(text: string): number {
  return Array.from(text).length
}

/**
 * 存 / 读 / 拼提示词**三处都走这一个函数**，口径不许漂开。
 *
 *   · 首尾空白去掉，全空白当成空（空 = 不发，提示词里整段不出现）；
 *   · 超过上限按字符截断；
 *   · 中间的换行原样保留——用户分行写的背景，模型读起来也是分行的。
 *
 * ⚠️ 截断只是**兜底**：设置页超过 500 字时直接不让保存（Xixi 2026-11-13 定，
 * 不偷偷截断——偷偷截了用户会以为自己写的全都发出去了）。走到这里还超长的，
 * 只可能是有人手改了库，或者将来别的入口忘了拦。
 */
export function sanitizeAboutMe(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  const trimmed = raw.trim()
  if (!trimmed) return ''
  const chars = Array.from(trimmed)
  return chars.length <= ABOUT_ME_MAX_CHARS
    ? trimmed
    : chars.slice(0, ABOUT_ME_MAX_CHARS).join('').trimEnd()
}

// ---------------------------------------------------------------------------
// 设置页文案（Xixi 2026-11-13 逐字确认）
// ---------------------------------------------------------------------------

/** ① 占位提示，照 PRD §9.2 逐字。**开始输入即消失**，所以出境说明不能只写在这里 */
export const ABOUT_ME_PLACEHOLDER =
  '写下你的背景或关注的领域（例如：在美国生活、做软件开发、正在学 AI 工程），AI 解词会据此举更贴近你的例子。'

/**
 * ② 隐私说明，**一直显示**。
 *
 * ⚠️⚠️ 它说的是"每次解词会发出去哪些东西"，必须和 `buildExplainUser` 实际带上的
 * 字段**一样多、不多不少**——见下面的 `OUTBOUND_PHRASES` 和那条对照用例。
 * M4-5（视频标题 + 邻近字幕）、M4-6（最近收藏的词）都要跟着改这一句，
 * 最终是一句完整的"会发送哪些内容"（TDD §7.7 分步表里记着）。
 *
 * M4-5 起改成"列清单"的写法（Xixi 2026-11-24 同意）：从这一步起它说的是**全部**会发出去的
 * 东西，不再是以「关于我」为主语的一句话。M4-6 插入了"最近收藏的 20 个词"，清单到此完整。
 */
export const ABOUT_ME_PRIVACY =
  '每次 AI 解词，会把这些内容发送给上面配置的 LLM 服务商：你选中的词句、它所在的那句字幕和前后各两句、视频标题、你最近收藏的 20 个词，以及这里写的「关于我」。「关于我」只存在本机、不会同步；不想发送就留空。'

/** ③ 不进缓存键的后果。不写的话，用户改完会以为没生效 */
export const ABOUT_ME_CACHE_NOTE =
  '改了之后，已经解过的词不会自动重写；想按新的来，在卡片上点「重新讲解」。'

/**
 * `buildExplainUser` 的每个**会把用户内容发出去**的字段，在隐私说明里对应哪几个字。
 *
 * 对照用例（`tests/unit/about-me.test.ts`）钉两件事：
 *   · 这里的每一条都真的出现在 `ABOUT_ME_PRIVACY` 里；
 *   · `buildExplainUser` 的每个输入字段要么在这张表里，要么在 `NOT_OUTBOUND` 里写明理由。
 * 于是 M4-5 / M4-6 往 `buildExplainUser` 加字段却忘了改说明时，用例会红，而不是
 * "说明里少说了一样东西"——那种错不报错，只会在用户发现自己的东西被发出去时才暴露。
 */
export const OUTBOUND_PHRASES = {
  term: '你选中的词句',
  context: '它所在的那句字幕',
  neighbors: '前后各两句',
  videoTitle: '视频标题',
  recentVocab: '你最近收藏的 20 个词',
  aboutMe: '「关于我」',
} as const

/** `buildExplainUser` 里**不算用户内容**的字段，以及为什么 */
export const NOT_OUTBOUND = {
  kind: '「单词 / 词组 / 句子」这个类型标签是我们自己判的，不是用户写的内容',
} as const
