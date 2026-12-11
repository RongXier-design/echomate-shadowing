import type { LlmSettings } from '@shared/types'
import { assertNetworkAllowed } from '../no-network'
import { AnthropicProvider } from './anthropic'
import { FakeLlmProvider, type FakeLlmMode } from './fake'
import { OpenAiCompatibleProvider } from './openai-compatible'
import { LlmError, type LlmProvider } from './types'

/**
 * 按配置挑一个实现。和 createCaptionsSource 一个套路：
 * 只有主进程以 SHADOW_FAKE_LLM 启动时才会拿到替身，正常运行的应用永远走真货。
 */

const FAKE_MODES: FakeLlmMode[] = ['ok', 'flaky', 'bad', 'auth']

function fakeMode(env: Record<string, string | undefined>): FakeLlmMode | null {
  const v = env.SHADOW_FAKE_LLM
  if (!v || v === '0') return null
  if (v === '1') return 'ok'
  return FAKE_MODES.includes(v as FakeLlmMode) ? (v as FakeLlmMode) : 'ok'
}

/**
 * 替身的分片节奏（毫秒/片），默认 0。
 *
 * ⚠️ 这不是可有可无的测试后门：**"边生成边显示"只有在分片有间隔时才看得见**。
 * 0 延迟的替身会在一个 tick 里把全文吐完，于是
 *   · "取消"永远赶不上（流已经结束了），
 *   · "正在生成"的中间态截不到图（M3-4 的截图 14 要的正是那一帧），
 * 而两条用例都会**绿**——它们看到的最终文本和真流式一模一样。
 */
function fakeStreamDelayMs(env: Record<string, string | undefined>): number {
  const n = Number(env.SHADOW_FAKE_STREAM_MS)
  return Number.isFinite(n) && n > 0 ? n : 0
}

/**
 * 替身吐完第几片之后**挂住不动**（`SHADOW_FAKE_STREAM_STALL`）。
 *
 * 只为一件事：界面上那句「还在等供应商回应（已 Xs）」（§6.7 的截图 20、§14 的风险）。
 * 真实网络上这种"连上了、也出了几个字、然后供应商不说话了"的情形**撞不到**，
 * 而它恰恰是最让人干等的那一种。
 */
function fakeStreamStallAfter(env: Record<string, string | undefined>): number | null {
  const n = Number(env.SHADOW_FAKE_STREAM_STALL)
  return Number.isFinite(n) && n > 0 ? n : null
}

/**
 * 替身吐完第几片之后**撞上长度上限**（`SHADOW_FAKE_STREAM_TRUNCATE`，v2.1-M4-3）。
 *
 * 只为 e2e 证明截断那条路的**接线**：半篇留在卡片上、`data-code` 是 `LLM_TRUNCATED`、
 * `ai_explains` 里没有这一行。判据本身（认哪几个 finish_reason）在单测里验。
 */
function fakeStreamTruncateAfter(env: Record<string, string | undefined>): number | null {
  const n = Number(env.SHADOW_FAKE_STREAM_TRUNCATE)
  return Number.isFinite(n) && n > 0 ? n : null
}

/**
 * 替身假装推理型模型（v2.1-M4-7）：`SHADOW_FAKE_STREAM_THINK` = 先"想"多少毫秒再吐第一片；
 * `SHADOW_FAKE_STREAM_THINK_TIMEOUT=1` = 想满了、一个字不吐就抛 `LLM_THINKING_TIMEOUT`。
 * 只为 e2e 证明「模型还在思考」和「重新生成」的接线。
 */
function fakeStreamThink(env: Record<string, string | undefined>): { thinkMs?: number; thinkTimeout?: boolean } {
  const n = Number(env.SHADOW_FAKE_STREAM_THINK)
  return {
    ...(Number.isFinite(n) && n > 0 ? { thinkMs: n } : {}),
    ...(env.SHADOW_FAKE_STREAM_THINK_TIMEOUT === '1' ? { thinkTimeout: true } : {}),
  }
}

export function createLlmProvider(
  settings: LlmSettings,
  apiKey: string | null,
  env: Record<string, string | undefined> = process.env,
): LlmProvider {
  const fake = fakeMode(env)
  if (fake) {
    const stallAfter = fakeStreamStallAfter(env)
    const truncateAfter = fakeStreamTruncateAfter(env)
    return new FakeLlmProvider(fake, {
      delayMs: fakeStreamDelayMs(env),
      ...(stallAfter === null ? {} : { stallAfter }),
      ...(truncateAfter === null ? {} : { truncateAfter }),
      ...fakeStreamThink(env),
    })
  }

  /*
    ⚠️ **把缺的东西一次说全，而不是只报第一个缺的那个。**

    原来是三条独立的 if，谁先缺报谁。什么都没配的时候（最常见的情形：
    新装、换了台机器）用户看到的是「还没填模型名」——那句话本身没错，
    但他照做填完模型名，下一次又被告知「还没配 API key」，再一次
    「还没填接口地址」。**三次往返才配得完，而且每一次都像是又出了新问题。**
    （2026-11-05 Xixi 看截图 06 时指出文案和实际缺的东西对不上。）

    现在一次列全。顺序按设置页上的字段顺序，照着填一遍就配好了。
  */
  const missing: string[] = []
  if (!settings.model.trim()) missing.push('模型名')
  if (settings.provider !== 'anthropic' && !settings.baseUrl.trim()) {
    missing.push('接口地址（base URL）')
  }
  if (!apiKey) missing.push('API key')

  if (missing.length > 0) {
    throw new LlmError(
      'NO_LLM_KEY',
      `AI 讲解还没配好，缺：${missing.join('、')}。打开「设置」补上就能用；词典查词不受影响。`,
    )
  }
  // missing 空了就意味着 apiKey 一定有值，但 TS 从数组推不出这层关系，显式收一次
  if (apiKey === null) throw new LlmError('NO_LLM_KEY', 'AI 讲解还没配好，缺：API key。')

  /**
   * 网络闸（v2 §2.1）。**必须排在上面三道 NO_LLM_KEY 检查之后**：
   * "没配 key" 和 "测试环境不让联网" 是两件事，给用户/测试的下一步也完全不同。
   * 排在前面的话，`tests/packaged/features.spec.ts` 的「没配 LLM」用例
   * （`fakeLlm: null`，验的正是 NO_LLM_KEY 这条路）会拿到一个驴唇不对马嘴的原因。
   *
   * 拦在工厂而不是两个 provider 的构造函数里——理由见 no-network.ts。
   */
  assertNetworkAllowed('调用 LLM 供应商', env)

  return settings.provider === 'anthropic'
    ? new AnthropicProvider(settings, apiKey)
    : new OpenAiCompatibleProvider(settings, apiKey)
}
