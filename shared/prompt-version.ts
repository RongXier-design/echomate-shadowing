/**
 * 讲解提示词骨架的版本号（v2.1-M4-2 从 explain-service.ts 搬出来）。
 *
 * ## 为什么单独一个**没有任何 import** 的文件
 *
 * 主进程（`explain-service.ts`）和种"缓存命中"假数据的端到端用例
 * （`tests/e2e/explain-card.spec.ts`、`lookup.spec.ts`）都要用这个数。
 * 没有 import 的文件放在哪儿都能被引进去，不用管引用方认不认 `@shared` 别名。
 *
 * ## 为什么不让使用方各写一个字面量
 *
 * 它们原来就是各写一个 `1`。M4-2 把版本加到 2 的时候，种下去的那行版本不对，
 * 按未命中处理、当场重新生成，那几条"命中缓存不调模型"的用例就红了。
 *
 * ⚠️ 改这个数之前先看 `tests/unit/explain-service.test.ts` 的哈希闸那一段：
 * 一个没发布过的里程碑内部**只加一次**。
 */

/**
 * 1 = M3 的占位 prompt。
 * 2 = M4 的骨架（§7.1 两套真骨架 + 关于我 + 邻近字幕 + 最近收藏的词）。
 */
export const PROMPT_VERSION = 2
