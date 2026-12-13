/**
 * M4-7 模型对比（TDD §7.4a；§0.2 ⑲）：5 个 OpenAI 模型 × 8 个用例，用**产品的真代码**生成讲解，
 * 落盘给两轮人读。
 *
 * ## 规矩同 ⑰ 探针（scripts/probe-stream.mts）
 *
 * - **只能在本机的交互式终端里跑**，不经过 Claude Code：stdin 不是 TTY 就在读 key **之前**退出。
 * - key 先读 `~/.echomate-dev/llm.env`（`scripts/llm-key-file.ts`：权限必须 600、永不打印），
 *   没有就运行时输入、不回显；`--ask-key` 强制手动输入。**不读命令行参数、不读环境变量。**
 * - 必须带 `--experimental-transform-types`（`llm/types.ts` 的 `LlmError` 用了 TS 参数属性）。
 * - 第一趟先 `--dry-run`：离线、不要 key，打印全部提示词、一份请求体、费用表和上限检查。
 * - 真调前再问一次 `(y/N)`。
 * - 全程**不读数据库、不碰 userData**（协作规则 3）。
 *
 * ## 用真代码，不重写一份
 *
 * `explainSystem` / `buildExplainUser`（prompt.ts）、`OpenAiCompatibleProvider.stream()`、
 * `EXPLAIN_MAX_TOKENS`（shared）——比出来的结论要对产品成立，就不能比一段"长得像产品"的代码。
 * **唯一偏离产品请求的一处**：在包 fetch 那一层往 body 里加 `stream_options.include_usage: true`
 * （Xixi 同意，只在脚本里），不加拿不到 token 数。provider 对多出来的 usage 那一片视而不见，
 * `tests/unit/llm-stream.test.ts` 有用例钉着。
 *
 * ⚠️ gpt-5.x 可能直接 400（产品发的是 `max_tokens`）：**照实记录，算作结论之一**，
 * 这里不许为了跑通去改请求参数（§7.4a 一）。
 *
 * ## 花费
 *
 * 硬上限 `BUDGET_CAP_USD`（$1.5）。开跑前按最坏情况算（每篇撞满上限 + 输入取 2,000 和实际估值的大者），
 * 超了**拒跑**并说清差多少——减模型（`--models`）还是放宽，由 Xixi 定，**脚本不自己放宽**。
 * 跑的过程中再按"已花 + 在飞的最坏 + 这一篇的最坏"卡一次。
 *
 * ## 用法
 *
 *   # 离线：打印提示词 / 请求体 / 费用表（不要 key）
 *   node --experimental-transform-types scripts/m4-7-compare.mts --dry-run
 *
 *   # 真调（本机终端里跑）
 *   node --experimental-transform-types scripts/m4-7-compare.mts
 *   node --experimental-transform-types scripts/m4-7-compare.mts --models gpt-4o-mini,gpt-5.6-luna
 *
 *   # 续跑：跳过已经拿到正文的（模型, 用例），报错的重跑，不重复花钱
 *   node --experimental-transform-types scripts/m4-7-compare.mts --out artifacts/m4-7/20261126-101500
 *
 *   # 离线重新生成 summary，并把两个候选并排（第一轮挑完之后）
 *   node --experimental-transform-types scripts/m4-7-compare.mts --summarize artifacts/m4-7/20261126-101500 --pick gpt-4o,gpt-5.6-luna
 *
 * 输出在 `artifacts/m4-7/<时间戳>/`（artifacts/ 在 .gitignore 里）：
 *   `<模型>/<用例>-<词条>.md`、`summary.json`、`summary.md`、（`--pick` 时）`pair/<用例>-<词条>.md`。
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import { EXPLAIN_MAX_TOKENS, EXPLAIN_REASONING_MAX_TOKENS } from '../shared/explain-max-tokens.ts'
import { PROMPT_VERSION } from '../shared/prompt-version.ts'
import { KEY_FILE, readKeyFile } from './llm-key-file.ts'
import { ABOUT_ME_SAMPLE, CASES, RECENT_VOCAB, type CaseSpec } from './m4-7-cases.ts'
import {
  BUDGET_CAP_USD,
  BudgetGuard,
  MODELS,
  PRICES_CHECKED_AT,
  PRICES_SOURCE,
  attemptsText,
  TYPICAL_INPUT_TOKENS,
  TYPICAL_OUTPUT_TOKENS,
  WORST_INPUT_FLOOR,
  costUsd,
  estimateInputTokens,
  excludeCurrent,
  instructionTextOf,
  isDone,
  machineCheck,
  pairFile,
  parseRawSse,
  pieceFile,
  planBudget,
  priceOf,
  redact,
  renderPairMd,
  renderPieceMd,
  renderSummaryMd,
  upsertRecord,
  withUsage,
  worstInputTokens,
  worstOutputTokens,
  type PieceRecord,
  type PlannedPiece,
  type RequestAttempt,
  type Summary,
} from './m4-7-lib.ts'

/*
  resolve 钩子（同 probe-stream.mts 那段的理由）：仓库源码走打包器的解析方式，相对 import 不写后缀。
  这里多一件：`prompt.ts` 对 `@shared/about-me`、`@shared/explain-context` 是**运行时** import
  （探针用的那几个文件对 `@shared` 全是 `import type`，所以探针不用管），要把别名映射到 `shared/`。
  钩子只影响这个进程，源码一个字不动。
*/
const SHARED_DIR = new URL('../shared/', import.meta.url)
registerHooks({
  resolve(spec, ctx, next) {
    if (spec.startsWith('@shared/')) {
      return next(new URL(`${spec.slice('@shared/'.length)}.ts`, SHARED_DIR).href, ctx)
    }
    if (spec.startsWith('.') && !/\.(?:[cm]?[jt]s|json)$/.test(spec)) {
      try {
        return next(`${spec}.ts`, ctx)
      } catch {
        // 补了后缀还是找不到，就按原样再试一次，让 Node 报它本来的错
      }
    }
    return next(spec, ctx)
  },
})

const { OpenAiCompatibleProvider } = await import(
  '../electron/main/services/llm/openai-compatible.ts'
)
const { LlmError } = await import('../electron/main/services/llm/types.ts')
const { buildExplainUser, explainSystem } = await import('../electron/main/services/llm/prompt.ts')

// ---------------------------------------------------------------- 参数

const argv = process.argv.slice(2)
const flag = (name: string) => argv.includes(`--${name}`)
const opt = (name: string): string | null => {
  const i = argv.indexOf(`--${name}`)
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : null
}

const DRY_RUN = flag('dry-run')
const ASK_KEY = flag('ask-key')
const OUT = opt('out')
const SUMMARIZE = opt('summarize')
const PICK = opt('pick')
const MODELS_ARG = opt('models')

/** 价目是 OpenAI 官方的，所以地址写死，不给参数——换地址等于把 key 发到别处、价目也不再成立 */
const BASE_URL = 'https://api.openai.com/v1'

const REPO = fileURLToPath(new URL('..', import.meta.url))
const ARTIFACTS = join(REPO, 'artifacts', 'm4-7')

// ---------------------------------------------------------------- 提示词：照产品拼

interface Built {
  spec: CaseSpec
  system: string
  user: string
  /** 排除当前词之后真正发出去的收藏词 */
  recentVocab: string[]
  inputEstimate: number
}

function buildAll(): Built[] {
  return CASES.map((spec) => {
    const recentVocab = excludeCurrent(RECENT_VOCAB, spec.term)
    const system = explainSystem(spec.kind)
    // 字段和 explain-service 的 fromModel 一一对应；搜索框查的（source: 'search'）三样都不带
    const user = buildExplainUser({
      term: spec.term,
      kind: spec.kind,
      context: spec.source === 'video' ? spec.context : null,
      videoTitle: spec.source === 'video' ? spec.videoTitle : null,
      neighbors: spec.source === 'video' ? spec.neighbors : null,
      recentVocab,
      aboutMe: ABOUT_ME_SAMPLE,
    })
    return { spec, system, user, recentVocab, inputEstimate: estimateInputTokens(system, user) }
  })
}

function requestOf(b: Built) {
  return {
    system: b.system,
    user: b.user,
    maxTokens: EXPLAIN_MAX_TOKENS,
    // 同 explain-service：推理分支（provider 换成 max_completion_tokens 时）用 6000（v2.1-M4-7）
    reasoningMaxTokens: EXPLAIN_REASONING_MAX_TOKENS,
    // 同 explain-service：讲解是自由文本，不是 JSON
    format: 'text' as const,
  }
}

/** 这个模型每篇最坏输出：推理型 6000、其余 4500（v2.1-M4-7） */
function worstOut(model: string): number {
  return worstOutputTokens(model, EXPLAIN_MAX_TOKENS, EXPLAIN_REASONING_MAX_TOKENS)
}

function systemHash(): string {
  return createHash('sha256')
    .update(`${explainSystem('word')}\n---\n${explainSystem('sentence')}`)
    .digest('hex')
    .slice(0, 16)
}

// ---------------------------------------------------------------- fetch 包装：加 include_usage + 旁路记原始 SSE

interface RawLog {
  requestBody: Record<string, unknown> | null
  status: number | null
  /**
   * 每一次请求（provider 碰到"改用 max_completion_tokens"的 400 会换字段重发一次）。
   * requestBody / status / text 记的都是**最后一次**——旁路读的 SSE 也是最后那条流的。
   */
  attempts: RequestAttempt[]
  text: string
  drained: Promise<void>
  /**
   * 最后那条响应的**第一个原始字节**到达的时刻（performance.now()，v2.1-M4-7 第二轮后加）。
   * 和"第一段正文"（firstChunkMs）分开记：要看推理型模型想的那段时间里 OpenAI 发不发字节
   * （只带 role 的空分片、保活注释），这决定了产品那道卡住判定在推理期间是不是一直在倒数。
   */
  firstByteAt: number | null
}

function newLog(): RawLog {
  return { requestBody: null, status: null, attempts: [], text: '', drained: Promise.resolve(), firstByteAt: null }
}

/** 这次请求用的是哪个上限字段 */
function tokenFieldOf(body: Record<string, unknown> | null): string | null {
  if (!body) return null
  return 'max_completion_tokens' in body ? 'max_completion_tokens' : 'max_tokens' in body ? 'max_tokens' : null
}

/**
 * ⚠️ **只记 body，不记 headers**——`authorization` 头里是 key。
 * `base` 只在 `--dry-run` 时换成一个不发请求的替身；真调时就是全局 fetch。
 */
function spyFetch(log: RawLog, base: typeof fetch = globalThis.fetch): typeof fetch {
  return async (input, init) => {
    const body = typeof init?.body === 'string' ? withUsage(init.body) : init?.body
    log.requestBody = typeof body === 'string' ? (JSON.parse(body) as Record<string, unknown>) : null
    const attempt: RequestAttempt = { tokenField: tokenFieldOf(log.requestBody), status: null }
    log.attempts.push(attempt)

    const res = await base(input, { ...init, body })
    log.status = res.status
    attempt.status = res.status
    if (!res.ok || !res.body) return res

    const [forProvider, forLog] = res.body.tee()
    log.drained = drain(forLog, log)
    return new Response(forProvider, { status: res.status, statusText: res.statusText, headers: res.headers })
  }
}

async function drain(stream: ReadableStream<Uint8Array>, log: RawLog): Promise<void> {
  const decoder = new TextDecoder()
  const reader = stream.getReader()
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return
      if (log.firstByteAt === null) log.firstByteAt = performance.now()
      log.text += decoder.decode(value, { stream: true })
    }
  } catch {
    // 出错时这一支也会跟着炸——已经记下来的照样有用
  } finally {
    reader.releaseLock()
  }
}

// ---------------------------------------------------------------- 终端（同 probe-stream.mts，刻意不去改那个已经真调验过的脚本来共用）

const hr = (title: string) => console.log(`\n${'─'.repeat(72)}\n${title}\n`)
const ok = (yes: boolean) => (yes ? '✅' : '❌')
const usd = (n: number) => `$${n.toFixed(4)}`

/** 读一行**不回显**的输入。连 `*` 都不打；退格、Ctrl-C、Ctrl-D 都接住 */
function promptSecret(label: string): Promise<string> {
  const { stdin, stdout } = process
  return new Promise<string>((resolvePromise, reject) => {
    stdout.write(label)
    stdin.setRawMode(true)
    stdin.resume()
    stdin.setEncoding('utf8')
    let value = ''
    const finish = (err: Error | null, out = '') => {
      stdin.off('data', onData)
      stdin.setRawMode(false)
      stdin.pause()
      stdout.write('\n')
      err ? reject(err) : resolvePromise(out)
    }
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') return finish(null, value.trim())
        if (ch === '\u0003') return finish(new Error('已取消（Ctrl-C）'))
        if (ch === '\u0004') return finish(new Error('输入被关闭（Ctrl-D）'))
        if (ch === '\u007f' || ch === '\b') {
          value = value.slice(0, -1)
          continue
        }
        if (ch < ' ') continue
        value += ch
      }
    }
    stdin.on('data', onData)
  })
}

/** 读一行普通输入（会回显）。只用来确认"要花钱了，继续吗" */
function promptLine(label: string): Promise<string> {
  const { stdin, stdout } = process
  return new Promise<string>((resolvePromise) => {
    stdout.write(label)
    stdin.resume()
    stdin.setEncoding('utf8')
    const onData = (chunk: string) => {
      stdin.off('data', onData)
      stdin.pause()
      resolvePromise(chunk.trim())
    }
    stdin.on('data', onData)
  })
}

// ---------------------------------------------------------------- 落盘

function writeAtomic(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.tmp`
  writeFileSync(tmp, content)
  renameSync(tmp, path)
}

function loadSummary(dir: string): Summary {
  const path = join(dir, 'summary.json')
  if (!existsSync(path)) throw new Error(`${path} 不存在——--out / --summarize 要指向一次已经跑过的输出目录`)
  return JSON.parse(readFileSync(path, 'utf8')) as Summary
}

function saveSummary(dir: string, summary: Summary): void {
  writeAtomic(join(dir, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`)
}

function timestamp(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

// ---------------------------------------------------------------- 一篇

async function runPiece(model: string, b: Built, apiKey: string, file: string): Promise<PieceRecord> {
  const log = newLog()
  const provider = new OpenAiCompatibleProvider({ baseUrl: BASE_URL, model }, apiKey, spyFetch(log))
  const t0 = performance.now()
  let firstChunkMs: number | null = null
  let text = ''
  let err: unknown = null

  try {
    for await (const chunk of provider.stream(requestOf(b))) {
      if (firstChunkMs === null) firstChunkMs = performance.now() - t0
      text += chunk
    }
  } catch (e) {
    err = e
  }
  const totalMs = performance.now() - t0
  // 让旁路那一支把最后几片（finish_reason、usage）记完
  await Promise.race([log.drained, new Promise((r) => setTimeout(r, 1000))])

  const raw = parseRawSse(log.text)
  const truncated = err instanceof LlmError && err.code === 'LLM_TRUNCATED'
  const status = truncated ? 'truncated' : err ? 'error' : 'ok'
  const price = priceOf(model)

  let costBasis: PieceRecord['costBasis']
  let cost: number
  if (raw.usage) {
    costBasis = 'usage'
    cost = costUsd(price, raw.usage.promptTokens, raw.usage.completionTokens)
  } else if (log.status !== 200) {
    costBasis = 'none' // 没拿到 200：请求被拒 / 没连上，不计费
    cost = 0
  } else {
    costBasis = 'worst' // 拿到了 200 却没有 usage：不知道花了多少，按最坏记，宁可多算
    cost = costUsd(price, worstInputTokens(b.inputEstimate), worstOut(model))
  }

  return {
    model,
    caseId: b.spec.id,
    term: b.spec.term,
    kind: b.spec.kind,
    status,
    httpStatus: log.status,
    errorCode: err ? (err instanceof LlmError ? err.code : ((err as Error)?.name ?? 'Error')) : null,
    // provider 已经脱敏过（只取 error.message、抹掉像密钥的片段），这里再抹一遍
    errorMessage: err ? redact(String((err as Error)?.message ?? err), apiKey) : null,
    finishReason: raw.finishReason,
    usage: raw.usage,
    firstChunkMs,
    firstByteMs: log.firstByteAt === null ? null : log.firstByteAt - t0,
    totalMs,
    costUsd: cost,
    costBasis,
    text,
    checks: machineCheck(text, b.spec, {
      aboutMe: ABOUT_ME_SAMPLE,
      recentVocab: b.recentVocab,
      instructions: instructionTextOf(b.system, b.user),
    }),
    file,
    at: new Date().toISOString(),
    requests: log.attempts,
  }
}

// ---------------------------------------------------------------- 打印

function printBudget(plan: ReturnType<typeof planBudget>): void {
  console.log(`价目：${PRICES_SOURCE}（${PRICES_CHECKED_AT} 查，Standard 档）`)
  console.log(
    `常规 = 每篇 ${TYPICAL_INPUT_TOKENS} 入 + ${TYPICAL_OUTPUT_TOKENS} 出；` +
      `最坏 = 每篇撞满上限（推理型 ${EXPLAIN_REASONING_MAX_TOKENS}、其余 ${EXPLAIN_MAX_TOKENS}）+ 输入取 ${WORST_INPUT_FLOOR} 和实际估值的大者\n`,
  )
  console.log(`  ${'模型'.padEnd(16)}${'篇数'.padStart(4)}${'常规'.padStart(12)}${'最坏'.padStart(12)}`)
  for (const r of plan.rows) {
    console.log(
      `  ${r.model.padEnd(16)}${String(r.pieces).padStart(6)}${usd(r.typicalUsd).padStart(12)}${usd(r.worstUsd).padStart(12)}`,
    )
  }
  console.log(`  ${'合计'.padEnd(16)}${''.padStart(6)}${usd(plan.typicalUsd).padStart(12)}${usd(plan.worstUsd).padStart(12)}`)
  if (plan.spentUsd > 0) console.log(`\n  续跑：这个目录之前已经花了 ${usd(plan.spentUsd)}（按实际 usage）`)
  console.log(
    `\n上限检查：已花 ${usd(plan.spentUsd)} + 最坏 ${usd(plan.worstUsd)} = ${usd(plan.spentUsd + plan.worstUsd)}` +
      `，上限 $${plan.capUsd} → ${
        plan.ok
          ? '✅ 在上限内'
          : `❌ 超了 ${usd(plan.overByUsd)}，拒跑。减模型（--models）还是放宽上限，由 Xixi 定；脚本不自己放宽`
      }`,
  )
}

function printContexts(built: Built[]): void {
  hr('一、用例上下文（Claude 编的，请 Xixi 审；改 scripts/m4-7-cases.ts）')
  console.log(`「关于我」（中性样例，不是 Xixi 真实的那段）：\n  ${ABOUT_ME_SAMPLE}\n`)
  console.log(`最近收藏的 ${RECENT_VOCAB.length} 个词（最新的在前）：\n  ${RECENT_VOCAB.join(', ')}\n`)
  for (const { spec, recentVocab } of built) {
    console.log(`#${spec.id}  ${spec.term}   [${spec.kind} · ${spec.source === 'search' ? '搜索框' : '视频里'} · ${spec.lengthRange[0]}~${spec.lengthRange[1]} 行]`)
    if (spec.source === 'video') {
      console.log(`    视频标题  ${spec.videoTitle}`)
      console.log(`    原句      ${spec.context}${spec.kind === 'sentence' ? '   （句子类不发【原句】，词条本身就是）' : ''}`)
      for (const t of spec.neighbors?.before ?? []) console.log(`    （前）    ${t}`)
      for (const t of spec.neighbors?.after ?? []) console.log(`    （后）    ${t}`)
    } else {
      console.log(`    （搜索框查的：不带视频标题 / 原句 / 前后句）`)
    }
    const dropped = RECENT_VOCAB.length - recentVocab.length
    console.log(`    收藏词    发 ${recentVocab.length} 个${dropped ? `（排除了当前词 ${dropped} 个）` : ''}`)
    console.log(`    要看的    ${spec.focus}\n`)
  }
}

async function dryRun(built: Built[], models: string[]): Promise<void> {
  printContexts(built)

  hr('二、system（每种 kind 一份；word 和 phrase 共用同一份骨架）')
  const word = explainSystem('word')
  const phrase = explainSystem('phrase')
  console.log(`── word（${Array.from(word).length} 字）──\n${word}\n`)
  console.log(`── phrase ── ${phrase === word ? '和 word 逐字相同（单词 / 词组共用一份骨架）' : `⚠️ 和 word 不同：\n${phrase}`}\n`)
  const sentence = explainSystem('sentence')
  console.log(`── sentence（${Array.from(sentence).length} 字）──\n${sentence}`)

  hr('三、8 个用例的 user 消息（原样）')
  for (const b of built) {
    console.log(`── #${b.spec.id} ${b.spec.term}（约 ${b.inputEstimate} 输入 token，往高了估）──\n${b.user}\n`)
  }

  hr('四、一份请求体（用例 1 × gpt-4o，经过脚本的 fetch 包装之后）')
  const b = built[0]
  const log = newLog()
  const sentinel = (async () => {
    throw new Error('dry-run：到这里就够了，不发请求')
  }) as unknown as typeof fetch
  const provider = new OpenAiCompatibleProvider({ baseUrl: BASE_URL, model: 'gpt-4o' }, 'dry-run', spyFetch(log, sentinel))
  try {
    for await (const _ of provider.stream(requestOf(b))) break
  } catch (e) {
    // provider 会把 fetch 抛的东西翻译成 LlmError，所以不靠异常判断到没到——看 requestBody 填没填上
    if (log.requestBody === null) throw e
  }
  const body = log.requestBody as Record<string, unknown>
  const messages = body.messages as Array<{ role: string; content: string }>
  const shown = {
    ...body,
    messages: messages.map((m) => ({
      role: m.role,
      content: `${m.content.slice(0, 40).replace(/\n/g, '⏎')}…（共 ${Array.from(m.content).length} 字，全文见上）`,
    })),
  }
  console.log(`POST ${BASE_URL}/chat/completions`)
  console.log(`headers: content-type, authorization（不打印，里面是 key）\n`)
  console.log(JSON.stringify(shown, null, 2))
  const so = body.stream_options as { include_usage?: unknown } | undefined
  console.log(`\n结论：`)
  console.log(`  ${ok(body.stream === true)} 带了 stream: true`)
  console.log(`  ${ok(so?.include_usage === true)} 带了 stream_options.include_usage: true（唯一偏离产品的一处，只在脚本里）`)
  console.log(`  ${ok(!('response_format' in body))} 没带 response_format`)
  console.log(`  ${ok(body.max_tokens === EXPLAIN_MAX_TOKENS)} max_tokens = ${EXPLAIN_MAX_TOKENS}（shared 里那个常量）`)
  console.log(`  ${ok(messages[0]?.content === b.system && messages[1]?.content === b.user)} messages 就是上面打印的 system + user`)
  const extra = Object.keys(body).filter((k) => !['model', 'max_tokens', 'stream', 'messages', 'stream_options'].includes(k))
  console.log(`  ${ok(extra.length === 0)} 除此之外没有别的字段${extra.length ? `：多了 ${extra.join(', ')}` : ''}`)

  hr('五、费用与上限')
  printBudget(planBudget(plannedPieces(built, models, []), EXPLAIN_MAX_TOKENS, 0, BUDGET_CAP_USD, EXPLAIN_REASONING_MAX_TOKENS))
  console.log(
    `\nPROMPT_VERSION ${PROMPT_VERSION} · system ${systemHash()}\n` +
      `要真调：在本机终端去掉 --dry-run 再跑（key 读 ${KEY_FILE}，没有就提示输入）。\n`,
  )
}

function plannedPieces(built: Built[], models: string[], records: PieceRecord[]): PlannedPiece[] {
  const done = new Set(records.filter(isDone).map((r) => `${r.model}#${r.caseId}`))
  return models.flatMap((model) =>
    built
      .filter((b) => !done.has(`${model}#${b.spec.id}`))
      .map((b) => ({ model, caseId: b.spec.id, inputEstimate: b.inputEstimate })),
  )
}

// ---------------------------------------------------------------- --summarize

function summarize(dir: string): void {
  const summary = loadSummary(dir)
  let pick: [string, string] | undefined
  if (PICK) {
    const names = PICK.split(',').map((s) => s.trim()).filter(Boolean)
    const known = new Set(summary.records.map((r) => r.model))
    if (names.length !== 2 || names[0] === names[1] || !names.every((n) => known.has(n))) {
      throw new Error(`--pick 要两个不同的、这个目录里跑过的模型（有：${[...known].join(', ')}）`)
    }
    pick = [names[0], names[1]]
    for (const spec of summary.meta.cases) {
      const rec = (m: string) => summary.records.find((r) => r.model === m && r.caseId === spec.id)
      writeAtomic(join(dir, pairFile(spec)), renderPairMd(spec, rec(pick[0]), rec(pick[1]), pick))
    }
  }
  writeAtomic(join(dir, 'summary.md'), renderSummaryMd(summary, pick))
  console.log(`\n已重新生成 ${join(dir, 'summary.md')}${pick ? `，并排的 ${summary.meta.cases.length} 篇在 ${join(dir, 'pair')}/` : ''}（离线，没联网）。\n`)
}

// ---------------------------------------------------------------- main

async function main(): Promise<void> {
  if (flag('help')) {
    console.log('用法见文件头注释：scripts/m4-7-compare.mts')
    return
  }

  if (SUMMARIZE) return summarize(resolve(SUMMARIZE))

  let models = MODELS.map((m) => m.model)
  if (MODELS_ARG) {
    const wanted = MODELS_ARG.split(',').map((s) => s.trim()).filter(Boolean)
    const unknown = wanted.filter((m) => !models.includes(m))
    if (unknown.length) throw new Error(`--models 里有价目表之外的：${unknown.join(', ')}（只认 ${models.join(', ')}）`)
    models = models.filter((m) => wanted.includes(m))
  }

  const built = buildAll()

  console.log(`\nRami M4-7 模型对比（TDD §7.4a）`)
  console.log(`  地址        ${BASE_URL}`)
  console.log(`  模型        ${models.join(', ')}`)
  console.log(`  用例        ${built.length} 个 · max_tokens ${EXPLAIN_MAX_TOKENS} · PROMPT_VERSION ${PROMPT_VERSION}`)

  if (DRY_RUN) return dryRun(built, models)

  /*
    ⚠️ 非交互环境一律不跑，而且在读 key 文件**之前**（同探针）。
    没有 TTY 就读不到无回显输入，而退路（参数 / 环境变量）全都会把 key 落到 shell 历史或对话记录里。
  */
  if (!process.stdin.isTTY) {
    console.error(
      `\n✋ 这个脚本只能在**交互式终端**里真调（现在的 stdin 不是 TTY）。\n` +
        `   请在本机（MacBook / Mac mini）的终端里直接运行，不要经过 Claude Code 或任何管道。\n` +
        `   离线看提示词和费用：node --experimental-transform-types scripts/m4-7-compare.mts --dry-run\n`,
    )
    process.exitCode = 2
    return
  }

  // 输出目录：续跑就读已有的 summary，否则新开一个
  const hash = systemHash()
  let outDir: string
  let summary: Summary
  if (OUT) {
    outDir = resolve(OUT)
    summary = loadSummary(outDir)
    // 提示词或上限变了还续跑，同一张表里就混了两版的结果——比较不再成立
    if (summary.meta.systemHash !== hash || summary.meta.maxTokens !== EXPLAIN_MAX_TOKENS) {
      throw new Error(
        `这个目录是用另一版提示词 / 上限跑的（system ${summary.meta.systemHash} / ${summary.meta.maxTokens}，` +
          `现在是 ${hash} / ${EXPLAIN_MAX_TOKENS}），不能续跑。去掉 --out 新开一个目录。`,
      )
    }
  } else {
    outDir = join(ARTIFACTS, timestamp())
    summary = {
      version: 1,
      meta: {
        createdAt: new Date().toISOString(),
        promptVersion: PROMPT_VERSION,
        systemHash: hash,
        maxTokens: EXPLAIN_MAX_TOKENS,
        capUsd: BUDGET_CAP_USD,
        pricesSource: PRICES_SOURCE,
        pricesCheckedAt: PRICES_CHECKED_AT,
        aboutMe: ABOUT_ME_SAMPLE,
        recentVocab: RECENT_VOCAB,
        cases: CASES,
      },
      records: [],
    }
  }

  const spent = summary.records.reduce((s, r) => s + r.costUsd, 0)
  const pieces = plannedPieces(built, models, summary.records)
  console.log(`  输出目录    ${outDir}${OUT ? '（续跑）' : ''}`)
  console.log(`  要跑        ${pieces.length} 篇${OUT ? `（跳过已经拿到正文的 ${models.length * built.length - pieces.length} 篇）` : ''}\n`)
  if (pieces.length === 0) {
    console.log('没有要跑的了。\n')
    return
  }

  const plan = planBudget(pieces, EXPLAIN_MAX_TOKENS, spent, BUDGET_CAP_USD, EXPLAIN_REASONING_MAX_TOKENS)
  printBudget(plan)
  if (!plan.ok) {
    process.exitCode = 3
    return
  }

  for (const name of ['SHADOW_LLM_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY']) {
    if (process.env[name]) console.log(`\n（注意：环境变量 ${name} 里有东西，这个脚本**刻意不用**它。）`)
  }

  const go = await promptLine(`\n真调 ${pieces.length} 篇，最多花 ${usd(plan.worstUsd)}，常规约 ${usd(plan.typicalUsd)}。继续？(y/N) `)
  if (go.toLowerCase() !== 'y') {
    console.log('没跑。\n')
    return
  }

  let apiKey = ''
  if (ASK_KEY) {
    console.log(`key：--ask-key，不读 key 文件。`)
  } else {
    const fromFile = readKeyFile()
    if (fromFile.ok) {
      apiKey = fromFile.key
      console.log(`key：来自 ${KEY_FILE}（不打印）。`)
    } else {
      console.log(`key：没从 key 文件拿到（${fromFile.detail}）。`)
    }
  }
  if (!apiKey) apiKey = await promptSecret(`粘贴 API key（不回显，粘完回车）：`)
  if (!apiKey) {
    console.error('没输入 key，退出。\n')
    process.exitCode = 2
    return
  }

  mkdirSync(outDir, { recursive: true })
  saveSummary(outDir, summary)
  const guard = new BudgetGuard(spent)
  let skippedByBudget = 0
  console.log(`\n开跑：模型之间并行（${models.length} 路），同一模型内按用例顺序。\n`)

  await Promise.all(
    models.map(async (model) => {
      const price = priceOf(model)
      for (const b of built) {
        if (!pieces.some((p) => p.model === model && p.caseId === b.spec.id)) continue
        const worst = costUsd(price, worstInputTokens(b.inputEstimate), worstOut(model))
        if (!guard.reserve(worst)) {
          skippedByBudget++
          console.log(`  [${model}] #${b.spec.id} ${b.spec.term} —— ⏭ 没发：再发就可能超过 $${BUDGET_CAP_USD}`)
          continue
        }
        const file = pieceFile(model, b.spec)
        let rec: PieceRecord
        try {
          rec = await runPiece(model, b, apiKey, file)
        } catch (e) {
          // runPiece 自己不抛（流里的异常都记进记录）；万一抛了，不知道花没花，按最坏记
          guard.settle(worst, worst)
          throw e
        }
        guard.settle(worst, rec.costUsd)
        summary.records = upsertRecord(summary.records, rec)
        writeAtomic(join(outDir, file), renderPieceMd(rec, b.spec))
        saveSummary(outDir, summary)
        const c = rec.checks
        console.log(
          `  [${model}] #${b.spec.id} ${b.spec.term.slice(0, 28)} —— ` +
            (rec.requests && rec.requests.length > 1 ? `[${attemptsText(rec)}] ` : '') +
            (rec.status === 'error'
              ? `❌ HTTP ${rec.httpStatus ?? '—'} ${rec.errorCode}：${rec.errorMessage}`
              : `${rec.status === 'truncated' ? '✂️ ' : ''}${rec.finishReason ?? '无 finish_reason'} · ${c.lines} 行 · ` +
                `${rec.usage ? `${rec.usage.completionTokens} 出` : '无 usage'} · ${usd(rec.costUsd)} · ` +
                `首片 ${rec.firstChunkMs === null ? '—' : `${(rec.firstChunkMs / 1000).toFixed(1)}s`} / 共 ${(rec.totalMs / 1000).toFixed(1)}s` +
                `${c.flags.length ? ` · ${c.flags.join('；')}` : ''}`),
        )
      }
    }),
  )

  writeAtomic(join(outDir, 'summary.md'), renderSummaryMd(summary))
  console.log(
    `\n跑完了。实际花费 ${usd(guard.spentUsd)}（含之前的 ${usd(spent)}）` +
      `${skippedByBudget ? `；${skippedByBudget} 篇因上限没发` : ''}。\n` +
      `  ${join(outDir, 'summary.md')}\n` +
      `把 summary.md 交给 Claude 做第一轮（挑 2 个候选）；挑完用 --summarize ${outDir} --pick A,B 生成并排。\n` +
      `报错的那几篇可以 --out ${outDir} 续跑（只重跑报错的，不重复花钱）。\n`,
  )
}

try {
  await main()
} catch (e) {
  console.error(`\n❌ ${(e as Error).message}\n`)
  process.exitCode = 1
}
