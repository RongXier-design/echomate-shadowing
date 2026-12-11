/**
 * 字幕里那张浮着的查词卡片"占"的那一块：卡片本身，加上它和被查的那一句之间那道放小三角的缝。
 *
 * 为什么要按坐标认，而不只看点中的元素在不在卡片里：
 *   · 那道缝底下是字幕（被查那一句旁边一句的内边距），点在那儿 target 是句子。可在用户眼里
 *     那是"卡片和它的小三角那儿"——紧挨着自己刚查的词，点一下卡片就没了、双击还播了一句，都不对。
 *   · 卡片最右边那一条压着字幕栏的浮动滚动条（macOS 的 overlay scrollbar），点在那儿 target 是字幕栏。
 *
 * 点外面关卡片（LookupCard 的 useFloatingDismiss）和字幕栏的单击 / 双击（TranscriptPanel）
 * 用同一个判断，两边才不会一个说"点在卡片上"、一个说"点在句子上"。
 * 卡片左边那条白是真元素，在不在卡片里看 target 就够了，不在这里算。
 */

/** 卡片和被查的那一句之间留的缝（小三角就长在这道缝里，尖儿离那一句还有两三像素） */
export const FLOAT_GAP = 10

export function inLookupFloat(x: number, y: number): boolean {
  const float = document.querySelector<HTMLElement>('[data-testid="lookup-float"]')
  const card = float?.querySelector<HTMLElement>('[data-testid="lookup-card"]')
  if (!float || !card) return false
  const c = card.getBoundingClientRect()
  // 缝在靠那一句的那一边：卡片在下方时在顶上，在上方时在底下
  const above = float.dataset.placement === 'above'
  const top = above ? c.top : c.top - FLOAT_GAP
  const bottom = above ? c.bottom + FLOAT_GAP : c.bottom
  return x >= c.left && x <= c.right && y >= top && y <= bottom
}
