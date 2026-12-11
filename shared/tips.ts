/**
 * 用到时才出现的提示（设计稿 Tips）。
 *
 * 两处在界面上看不出来的功能，各配一条**只出现一次**的提示：
 *   · `lookup`  第一次出字幕时，出现在字幕上方——点词能查词典；
 *   · `listen`  第一次录完音时，出现在回听那一行下面——L / O 两个键。
 *
 * 不放进首次启动的介绍里：那时用户还没看到字幕和录音，讲了也记不住。
 *
 * 点「知道了」，或者用过那个功能之后，就不再出现。"不再出现"记在 settings 表里
 * （每条一行，值是 '1'），所以重开应用、换视频都不会再弹。
 */
export const TIP_IDS = ['lookup', 'listen'] as const

export type TipId = (typeof TIP_IDS)[number]

/** 每条提示是否**已经看过**（看过 = 不再出现） */
export type TipsSeen = Record<TipId, boolean>

export const TIP_TEXT: Record<TipId, string> = {
  lookup: '点任意一个词可以查词典，查到后可以收藏。拖选能查词组。',
  listen: '按 L 听自己的。按 O 先放原声，紧接着放你的。',
}

/** IPC 入参不可信：只认这两个字符串 */
export function isTipId(raw: unknown): raw is TipId {
  return typeof raw === 'string' && (TIP_IDS as readonly string[]).includes(raw)
}

export const ALL_TIPS_SEEN: TipsSeen = { lookup: true, listen: true }
