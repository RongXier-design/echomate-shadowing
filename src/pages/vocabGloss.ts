import type { DictLookupResult, LookupCard } from '@shared/types'
import { translationLines } from '../components/CardBody'

/**
 * 生词本列表里词条下面那一行中文摘要。
 *
 * 只取**一条**：列表是用来扫的，展开才看全文。来源按"越确定越靠前"排：
 *   ① 老卡片（v2）里存下来的第一条释义；句子卡片的整句翻译；
 *   ② 词典释义的第一行（词典内容不入库，调用方重查后传进来）；
 *      缩写展开用那句手写说明——逐词释义会误导（见 DictLookupResult.expandedNote）；
 *   ③ 都没有才退到讲解的第一行（词典里查不到的专名、词组）。
 * 一样都没有就返回 null，那一行整个不显示，不印占位的废话。
 */
export function glossOf(card: LookupCard, dict: DictLookupResult | null): string | null {
  const stored = card.senses[0]?.zh.trim() || card.sentence?.translation.trim()
  if (stored) return stored

  if (dict) {
    if (dict.step === 'abbrev' && dict.expandedNote) return dict.expandedNote
    const line = dict.entries.flatMap((e) => translationLines(e.translation))[0]
    if (line) return line
  }

  // 判据写真假值：老卡片里没有 explain 这个字段（见 LookupCard.explain 的注释）
  const first = card.explain?.text
    .split('\n')
    .map((l) => l.replace(/\*\*/g, '').trim())
    .find((l) => l !== '')
  return first ?? null
}

/**
 * 到期状态：列表右侧那一格显示什么。
 *
 * 「今天到期」和「N 天后复习」是两种**角色**（状态 / 静态信息），长相不同，
 * 所以除了文案还要告诉调用方是哪一种。天数的算法只认 describeDue 那一份。
 */
export function dueStatus(describedDue: string): { due: boolean; label: string } {
  const due = describedDue === '已到期' || describedDue === '今天'
  return { due, label: due ? '今天到期' : `${describedDue}复习` }
}
