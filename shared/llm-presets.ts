/**
 * 常见 OpenAI 兼容服务的接口地址，设置页一键填入。
 *
 * 放在 shared 而不是主进程：渲染进程要用它渲染按钮。
 * 主进程那边的 llm/config.ts 只管解析与合并，不含任何界面用的数据。
 */
/**
 * OpenAI 的推荐模型：设置页「OpenAI」预设一键填入的、和模型名输入框的占位提示**共用这一个**（v2.1-M4-7）。
 *
 * 2026-12-13 Xixi 定为 `gpt-4o`（之前是 `gpt-5.6-terra`，再之前是 `gpt-4o-mini`）。
 * 依据是她在应用里实际用 4o 解词：**快得多，讲解效果不错**。
 *   · terra 是推理型模型，出第一个字之前要先「想」8~37 秒（中位约 16 秒，M4-7 确认轮），推理期间一个字节都不发；
 *     4o 不推理，直接开始写（M4-7 探针首片约 2.4 秒）。
 *   · 费用约为 terra 的 1/3：每次解词 gpt-4o 约 $0.0087，terra 约 $0.027（M4-7 实测）。
 *   · M4-7 对比时 4o 写不满 60~120 行（TDD §7.7）；Xixi 亲自读过之后认为够用。想要更长更细的讲解，可以在设置页手动换成 terra。
 *
 * 2026-11-27 那次选 terra 的经过：5 个 OpenAI 模型 × 8 个用例，机检挑出 luna / terra，
 * Xixi 逐篇读完 16 篇选了 terra（"有学习和看进去的欲望"）。推理分支那套处理（首片前 90 秒、「模型还在思考」、
 * 上限 6000、`max_tokens` → `max_completion_tokens` 兜底）**都保留**，手动选 gpt-5.x 的人还要用。
 *
 * ⚠️ 这里**只改预设和占位**，不动任何人已经存下的 `llm.model`：用户自己填过的模型名照旧。
 */
export const RECOMMENDED_OPENAI_MODEL = 'gpt-4o'

export const OPENAI_COMPATIBLE_PRESETS: Array<{ label: string; baseUrl: string; model: string }> = [
  { label: 'OpenAI', baseUrl: 'https://api.openai.com/v1', model: RECOMMENDED_OPENAI_MODEL },
  { label: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
  {
    label: '通义千问',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    model: 'qwen-plus',
  },
  { label: 'Kimi', baseUrl: 'https://api.moonshot.cn/v1', model: 'moonshot-v1-8k' },
]
