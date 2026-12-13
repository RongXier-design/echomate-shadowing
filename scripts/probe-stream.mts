/**
 * 流式**请求形状**的真机探针（v2.1-M3-1，TDD §6.7 / §0.2 ⑰）。
 *
 * ## 为什么必须有这一次真调
 *
 * 记忆点：**替身不发真实请求，请求形状验不到**。M3-1 的 45 条离线用例能证明
 * 「SSE 切在汉字中间也不乱码」「`[DONE]` 之后不再吐字」「卡住和取消分得开」，
 * 但有三件事它们**结构上验不到**，因为假 provider 的 response 是我们自己写的：
 *
 *   1. body 里多的那个 `stream: true` 真实服务端**接不接受**
 *      （#6 之后那次 `response_format` 就是这么栽的：离线全绿、真机 100% 400）；
 *   2. 增量文本到底在 `choices[0].delta.content`，还是这家网关换了个名字；
 *   3. 流末到底发不发 `data: [DONE]`（不发的话靠的是 `SseParser.end()` 收尾）；
 *   4. 流末带不带 `finish_reason`（v2.1-M4-3 补）：完全没有时 provider 按"写完了"算，
 *      要核实这在真实供应商上是不是常态。max_tokens 只有 300，收到 `length` 是预期内的，
 *      这时 provider 会抛 `LLM_TRUNCATED`，探针 A 接住它照常出报告。
 *
 * 所以这个脚本**不重新实现请求**，而是直接驱动 `OpenAiCompatibleProvider.stream()`
 * ——要验的就是仓库里那段代码，不是一段长得像它的代码。
 *
 * ## key 的规矩（2026-11-25 改：先读本机 key 文件，没有再运行时输入）
 *
 * key 从哪来，按顺序：
 *   1. `~/.echomate-dev/llm.env` 里的 `SHADOW_LLM_API_KEY=…`（见 `scripts/llm-key-file.ts`：
 *      权限必须是 600、永不打印、放在仓库外面）；
 *   2. 没有这个文件 / 没有那一行 / 权限不对 / 加了 `--ask-key` → **运行时提示输入，不回显**。
 * 照旧**不**从命令行参数拿（会进 shell 历史）、**不**从环境变量拿（`VAR=sk-... node ...`
 * 同样会进 shell 历史，而且如果这条命令是由 Claude Code 代跑的，
 * key 就原样留在了对话记录里）。环境变量里就算有 key，这里也**刻意不用**。
 *
 * 配套的硬约束：**stdin 不是 TTY 就直接退出**（在读 key 文件之前）。
 * 这样它在任何非交互环境里（CI、管道、Claude Code 的工具调用）都跑不起来,
 * 只能由 Xixi 在本机（MacBook / Mac mini）的本地终端里自己跑。
 *
 * 另外：全程**不读数据库、不碰 userData**（协作规则 3）。
 * 供应商地址和模型名用参数传，默认值就是现在设置页里那一套。
 *
 * ## 用法
 *
 * ⚠️ 必须带 `--experimental-transform-types`：`llm/types.ts` 的 `LlmError` 用了 TS 参数属性，
 * Node 默认的"只剥类型"模式不支持，裸 `node` 跑会报 ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX
 * （M3-1 起就是这样，2026-11-24 第一次真跑时才发现）。
 *
 *   # 不联网、不要 key，只打印「将要发出的请求长什么样」——提交前就能自检
 *   node --experimental-transform-types scripts/probe-stream.mts --dry-run
 *
 *   # 真调（会花钱，约 $0.004/次）。key 读 ~/.echomate-dev/llm.env，没有就提示输入（不回显）
 *   node --experimental-transform-types scripts/probe-stream.mts
 *   node --experimental-transform-types scripts/probe-stream.mts --only b --model gpt-4o-mini
 *
 * 参数：
 *   --dry-run            不联网，只打印请求体（不需要 key）
 *   --ask-key            不读 key 文件，强制运行时输入（临时换一把 key 试的时候用）
 *   --base-url <url>     默认 https://api.openai.com/v1
 *   --model <name>       默认 gpt-4o
 *   --term <word>        要解释的词，默认 resilient
 *   --max-tokens <n>     默认 300，**硬上限 400**（防手滑把钱花多）
 *   --only a|b           只跑探针 A（完整流）或 B（中途取消）
 *
 * 输出里不含 key：请求头从不打印，供应商的错误说明也经过 provider 自己的脱敏。
 */
import { registerHooks } from 'node:module'
import { performance } from 'node:perf_hooks'
import { KEY_FILE, readKeyFile } from './llm-key-file.ts'

/*
  为什么要装这个 resolve 钩子。

  仓库里的源码走的是打包器的解析方式（`moduleResolution: "bundler"`），
  相对 import 不写后缀——`./sse`、`./stream`、`./types`。而 Node 的 ESM 解析
  **要求写全后缀**，所以裸 `node` 直接 import 这些文件会报 ERR_MODULE_NOT_FOUND。

  两条路里选了钩子：给那几个文件补上 `.ts` 后缀也能跑，但那是为了一个探针脚本
  去改已经验过的生产代码，而且和仓库里其它地方的写法就不一致了。
  钩子只影响这个进程，源码一个字不动。

  （`@shared/*` 那个别名不用管：llm 这几个文件对它的 import 全是 `import type`，
  类型剥离时整条就没了。）
*/
registerHooks({
  resolve(spec, ctx, next) {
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
const { STREAM_STALL_MS } = await import('../electron/main/services/llm/stream.ts')

type Provider = InstanceType<typeof OpenAiCompatibleProvider>

// ---------------------------------------------------------------- 参数

const argv = process.argv.slice(2)
const flag = (name: string) => argv.includes(`--${name}`)
const opt = (name: string, fallback: string) => {
  const i = argv.indexOf(`--${name}`)
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback
}

const DRY_RUN = flag('dry-run')
const ASK_KEY = flag('ask-key')
const BASE_URL = opt('base-url', 'https://api.openai.com/v1')
const MODEL = opt('model', 'gpt-4o')
const TERM = opt('term', 'resilient')
const ONLY = opt('only', '').toLowerCase()

/** 硬上限。手滑写成 3000 的代价是真金白银，所以不信任输入 */
const MAX_TOKENS_CAP = 400
const MAX_TOKENS = Math.min(Number(opt('max-tokens', '300')) || 300, MAX_TOKENS_CAP)

/**
 * 探针用的提示词。和 M3-2 的真讲解提示词**不是**同一份，故意短：
 * 这里要验的是请求形状和分片节奏，不是讲解质量，而每个 token 都要钱。
 *
 * `format: 'text'` 很要紧——M3 的讲解是纯文本流，不是 JSON。
 * 带上 `response_format: json_object` 的话，OpenAI 会因为"messages 里没有
 * json 这个词"直接 400（见 LlmRequest.format 上面那段）。
 */
const REQ = {
  system: '你是英语学习助手。用中文简短解释用户给的词，两三句话，不要用 Markdown。',
  user: `解释这个词：${TERM}`,
  maxTokens: MAX_TOKENS,
  format: 'text' as const,
}

// ---------------------------------------------------------------- 旁路观察

/** 一片原始字节到达的时刻（毫秒，相对发请求那一刻） */
interface RawChunk {
  at: number
  bytes: number
}

interface RawLog {
  t0: number
  requestBody: unknown
  status: number | null
  contentType: string | null
  chunks: RawChunk[]
  /** 原始 SSE 文本，只留前若干字符用于打印 */
  text: string
}

function newLog(): RawLog {
  return { t0: 0, requestBody: null, status: null, contentType: null, chunks: [], text: '' }
}

/**
 * 包一层 fetch，把真实的请求体和原始响应字节记下来。
 *
 * ⚠️ **只记 body，不记 headers**——`authorization` 头里是 key。
 *
 * 用 `body.tee()` 旁路读一份原始字节：provider 那一份照常走它自己的 SSE 解析，
 * 我们这一份只用来**独立地**看原始流长什么样。
 * 这里刻意不复用仓库里的 `SseParser`：拿被测件去观察被测件，
 * 它把 `[DONE]` 吞掉或者把字段名认错的时候，报告会跟着一起错。
 */
function spyFetch(log: RawLog): typeof fetch {
  return async (input, init) => {
    log.requestBody = typeof init?.body === 'string' ? JSON.parse(init.body) : null
    log.t0 = performance.now()

    const res = await globalThis.fetch(input, init)
    log.status = res.status
    log.contentType = res.headers.get('content-type')
    if (!res.body) return res

    const [forProvider, forLog] = res.body.tee()
    void drain(forLog, log)
    return new Response(forProvider, {
      status: res.status,
      statusText: res.statusText,
      headers: res.headers,
    })
  }
}

async function drain(stream: ReadableStream<Uint8Array>, log: RawLog): Promise<void> {
  const decoder = new TextDecoder()
  const reader = stream.getReader()
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return
      log.chunks.push({ at: performance.now() - log.t0, bytes: value?.byteLength ?? 0 })
      log.text += decoder.decode(value, { stream: true })
    }
  } catch {
    // 取消 / 出错时这一支也会跟着炸——正常，已经记下来的照样有用
  } finally {
    reader.releaseLock()
  }
}

/** 从原始文本里挑出 `data:` 载荷。独立实现，见 spyFetch 上面那段 */
function rawPayloads(text: string): string[] {
  return text
    .split(/\r\n|\n|\r/)
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).replace(/^ /, ''))
}

// ---------------------------------------------------------------- 终端

const ok = (yes: boolean) => (yes ? '✅' : '❌')

function section(title: string): void {
  console.log(`\n${'─'.repeat(64)}\n${title}\n`)
}

/**
 * 读一行**不回显**的输入。
 *
 * 连 `*` 都不打——星号会把长度泄露给肩后的人和录屏。
 * 退格、Ctrl-C、Ctrl-D 都接住：raw 模式下这些不会有默认行为，
 * 不处理的话 Ctrl-C 按下去没反应，只能另开一个终端杀进程。
 */
function promptSecret(label: string): Promise<string> {
  const { stdin, stdout } = process
  return new Promise<string>((resolve, reject) => {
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
      err ? reject(err) : resolve(out)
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
        if (ch < ' ') continue // 方向键之类的控制序列一律忽略
        value += ch
      }
    }
    stdin.on('data', onData)
  })
}

/** 读一行普通输入（会回显）。只用来确认"要花钱了，继续吗" */
function promptLine(label: string): Promise<string> {
  const { stdin, stdout } = process
  return new Promise<string>((resolve) => {
    stdout.write(label)
    stdin.resume()
    stdin.setEncoding('utf8')
    const onData = (chunk: string) => {
      stdin.off('data', onData)
      stdin.pause()
      resolve(chunk.trim())
    }
    stdin.on('data', onData)
  })
}

// ---------------------------------------------------------------- 探针 A：完整一条流

async function probeFull(provider: Provider, log: RawLog): Promise<void> {
  section('探针 A —— 完整一条流')

  const gaps: number[] = []
  let text = ''
  let count = 0
  let last = performance.now()
  const started = last
  let first = -1
  /**
   * provider 自己对"写没写完"的判定（v2.1-M4-3）。
   * max_tokens 只有 300，撞上 `length` 是预期内的：那时 provider 会在**所有分片交出去之后**
   * 抛 `LLM_TRUNCATED`。这里接住它照常出报告——不接的话 main 会把它当成"探针 A 失败"，
   * 结论（尤其是 finish_reason 那一行）一行都打不出来。别的异常照旧往上抛。
   */
  let truncated: InstanceType<typeof LlmError> | null = null

  try {
    for await (const chunk of provider.stream(REQ)) {
      const now = performance.now()
      if (count === 0) first = now - started
      else gaps.push(now - last)
      last = now
      count++
      text += chunk
      process.stdout.write(chunk) // 边来边打，和界面上那个"正在生成"同一个观感
    }
  } catch (e) {
    if (e instanceof LlmError && e.code === 'LLM_TRUNCATED') truncated = e
    else throw e
  }
  await new Promise((r) => setTimeout(r, 100)) // 让旁路那一支把最后几片字节记完

  const maxGap = gaps.length ? Math.max(...gaps) : 0
  const payloads = rawPayloads(log.text)
  const sawDone = payloads.includes('[DONE]')
  const dataPayloads = payloads.filter((p) => p !== '[DONE]')
  /**
   * 整条流里出现过的 finish_reason（非空的）。独立于 provider 的解析，理由同 rawPayloads。
   * ⚠️ 判据是"整条流有没有"，不是"最后一片有没有"：有的网关在 finish_reason 之后
   * 还会再发一片只带 usage 的载荷。
   */
  const finishReasons = dataPayloads.flatMap((p) => {
    try {
      const r = (JSON.parse(p) as { choices?: [{ finish_reason?: unknown }] })?.choices?.[0]
        ?.finish_reason
      return typeof r === 'string' && r !== '' ? [r] : []
    } catch {
      return []
    }
  })
  const finishReason = finishReasons.at(-1) ?? null
  const expectTruncated = finishReason === 'length' || finishReason === 'content_filter'
  const deltaField = payloads.some((p) => {
    if (p === '[DONE]') return false
    try {
      return typeof (JSON.parse(p) as { choices?: [{ delta?: { content?: unknown } }] })?.choices?.[0]
        ?.delta?.content === 'string'
    } catch {
      return false
    }
  })

  console.log(`\n\n首片延迟      ${first.toFixed(0)} ms`)
  console.log(`分片数        ${count}（共 ${text.length} 字）`)
  console.log(`最大间隔      ${maxGap.toFixed(0)} ms（卡住阈值 ${STREAM_STALL_MS} ms）`)
  console.log(`HTTP          ${log.status}  ${log.contentType ?? '(没有 content-type)'}`)
  console.log(`原始载荷      ${payloads.length} 条`)
  console.log(`\n前两条原始载荷（看字段名）：`)
  for (const p of payloads.slice(0, 2)) console.log(`  ${p.slice(0, 200)}`)
  console.log(`\n[DONE] 之前最后两条原始载荷（看 finish_reason）：`)
  for (const p of dataPayloads.slice(-2)) console.log(`  ${p.slice(0, 300)}`)

  console.log(`\n结论：`)
  console.log(`  ${ok(log.status === 200)} body 带 stream:true 被接受（HTTP 200）`)
  console.log(`  ${ok((log.contentType ?? '').includes('event-stream'))} 响应是 text/event-stream`)
  console.log(`  ${ok(count > 1)} 真的是一片一片来的（不是一次性整篇）`)
  console.log(`  ${ok(deltaField)} 增量文本就在 choices[0].delta.content`)
  console.log(`  ${sawDone ? '✅' : '➖'} 流末发了 data: [DONE]${sawDone ? '' : '（没发——靠 SseParser.end() 收尾）'}`)
  console.log(`  ${ok(maxGap < STREAM_STALL_MS)} 最大间隔没到卡住阈值`)
  console.log(
    finishReason !== null
      ? `  ✅ 流末带了 finish_reason: ${finishReason}` +
          (finishReasons.length > 1 ? `（整条流出现 ${finishReasons.length} 次）` : '')
      : `  ➖ 整条流都没出现 finish_reason（provider 按"写完了"算，M4-3 的口径）`,
  )
  console.log(
    `  ${ok(!!truncated === expectTruncated)} provider 的判定：` +
      (truncated ? `按截断抛了 LLM_TRUNCATED（${truncated.message}）` : '按写完了收尾') +
      `，和 finish_reason 对得上`,
  )
}

// ---------------------------------------------------------------- 探针 B：中途取消

async function probeCancel(provider: Provider, log: RawLog): Promise<void> {
  section('探针 B —— 中途取消')

  const ac = new AbortController()
  /** 分片太慢时的兜底：2 秒无论如何都取消 */
  const fuse = setTimeout(() => ac.abort(), 2000)

  let abortedAt = -1
  let count = 0
  let text = ''
  let thrown: unknown = null

  try {
    for await (const chunk of provider.stream(REQ, { signal: ac.signal })) {
      count++
      text += chunk
      process.stdout.write(chunk)
      if (count >= 3) {
        abortedAt = performance.now() - log.t0
        ac.abort()
      }
    }
  } catch (e) {
    thrown = e
  } finally {
    clearTimeout(fuse)
  }

  // 取消之后上游还往下发字节 = 连接没真断 = token 还在烧（§6.3）
  await new Promise((r) => setTimeout(r, 300)) // 给旁路那一支一点时间露出来
  const after = abortedAt < 0 ? [] : log.chunks.filter((c) => c.at > abortedAt + 50)

  const isAbort = thrown instanceof Error && thrown.name === 'AbortError'
  const wrapped = thrown instanceof LlmError

  console.log(`\n\n取消于        第 ${count} 片之后，${abortedAt.toFixed(0)} ms`)
  console.log(`已生成        ${text.length} 字（这部分应该留在界面上，§6.5）`)
  console.log(`抛出          ${thrown === null ? '(什么都没抛)' : `${(thrown as Error).name}: ${(thrown as Error).message}`}`)
  console.log(`取消后字节    ${after.length} 片`)

  console.log(`\n结论：`)
  console.log(`  ${ok(isAbort)} 取消抛的是 AbortError（上层据此转成"已取消"）`)
  console.log(`  ${ok(!wrapped)} 没被包成 LlmError（包了界面会报"连不上供应商"）`)
  console.log(`  ${ok(after.length === 0)} 取消之后上游不再发字节（连接真断了，token 不白烧）`)
  console.log(`  ${ok(text.length > 0)} 已生成的部分拿得到`)
}

// ---------------------------------------------------------------- main

async function main(): Promise<void> {
  console.log(`\nRami 流式探针（v2.1-M3-1）`)
  console.log(`  供应商地址  ${BASE_URL}`)
  console.log(`  模型        ${MODEL}`)
  console.log(`  max_tokens  ${MAX_TOKENS}`)
  console.log(`  要解释的词  ${TERM}`)

  if (DRY_RUN) {
    section('--dry-run —— 不联网，只看将要发出的请求')

    const log = newLog()
    const sentinel = new Error('dry-run: 到这里就够了，不发请求')
    const provider = new OpenAiCompatibleProvider({ baseUrl: BASE_URL, model: MODEL }, 'dry-run', ((
      _input: unknown,
      init: { body?: unknown },
    ) => {
      log.requestBody = typeof init?.body === 'string' ? JSON.parse(init.body) : null
      throw sentinel
    }) as unknown as typeof fetch)

    try {
      for await (const _ of provider.stream(REQ)) break
    } catch (e) {
      /*
        ⚠️ provider 会把 fetch 抛的东西翻译成 LlmError（"连不上供应商"），
        所以这里**不能**靠 `e === sentinel` 判断到没到。能证明到了的是
        requestBody 被填上了——这也正是这一趟要看的东西。
      */
      if (log.requestBody === null) throw e
    }

    console.log(`POST ${BASE_URL.replace(/\/+$/, '')}/chat/completions`)
    console.log(`headers: content-type, authorization（不打印，里面是 key）\n`)
    console.log(JSON.stringify(log.requestBody, null, 2))

    const body = log.requestBody as Record<string, unknown>
    console.log(`\n结论：`)
    console.log(`  ${ok(body.stream === true)} 带了 stream: true`)
    console.log(`  ${ok(!('response_format' in body))} 没带 response_format（纯文本流，带了会 400）`)
    console.log(`  ${ok(!('stream_options' in body))} 没带 stream_options（只多 stream 这一个字段）`)
    console.log(`  ${ok(body.max_tokens === MAX_TOKENS)} max_tokens = ${MAX_TOKENS}`)
    console.log(
      `\n要真调的话：去掉 --dry-run 再跑一次（key 读 ${KEY_FILE}，没有就提示输入）。\n`,
    )
    return
  }

  /*
    ⚠️ 非交互环境一律不跑。
    这是 key 那条规矩的硬保障：没有 TTY 就读不到无回显输入，
    而退路（参数 / 环境变量）全都会把 key 落到 shell 历史或对话记录里。
    要在本机终端里跑，不经过 Claude Code。
  */
  if (!process.stdin.isTTY) {
    console.error(
      `\n✋ 这个脚本只能在**交互式终端**里跑（现在的 stdin 不是 TTY）。\n` +
        `   key 必须运行时输入、不回显，所以没有 TTY 就没法安全地要 key。\n` +
        `   请在本机（MacBook / Mac mini）的终端里直接运行，不要经过 Claude Code 或任何管道。\n` +
        `   想离线看请求长什么样：node --experimental-transform-types scripts/probe-stream.mts --dry-run\n`,
    )
    process.exitCode = 2
    return
  }

  for (const name of ['SHADOW_LLM_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY']) {
    if (process.env[name]) {
      console.log(`\n（注意：环境变量 ${name} 里有东西，这个脚本**刻意不用**它。）`)
    }
  }

  /*
    key 先看本机 key 文件（在 TTY 闸之后才读，非交互环境走不到这里）。
    只说"从哪来"，key 本身一个字都不打印；拿不到就照旧运行时输入。
  */
  let apiKey = ''
  if (ASK_KEY) {
    console.log(`\nkey：--ask-key，不读 key 文件，稍后手动输入。`)
  } else {
    const fromFile = readKeyFile()
    if (fromFile.ok) {
      apiKey = fromFile.key
      console.log(`\nkey：来自 ${KEY_FILE}（不打印）。`)
    } else {
      console.log(`\nkey：没从 key 文件拿到（${fromFile.detail}），稍后手动输入。`)
    }
  }

  const runs = ONLY === 'a' ? ['a'] : ONLY === 'b' ? ['b'] : ['a', 'b']
  console.log(
    `\n要跑 ${runs.length} 次真实请求，每次最多 ${MAX_TOKENS} 个输出 token。\n` +
      `gpt-4o 的价钱是 $2.50 / 百万输入 token、$10 / 百万输出 token，\n` +
      `所以单次上限约 $0.004，${runs.length} 次合计不到 $0.01（约 0.05 元）。`,
  )
  const go = await promptLine(`\n继续？(y/N) `)
  if (go.toLowerCase() !== 'y') {
    console.log('没跑。\n')
    return
  }

  if (!apiKey) apiKey = await promptSecret(`粘贴 API key（不回显，粘完回车）：`)
  if (!apiKey) {
    console.error('没输入 key，退出。\n')
    process.exitCode = 2
    return
  }

  for (const which of runs) {
    // 每趟一个新的 log 和新的 provider：两趟的原始字节不能混在一起
    const log = newLog()
    const provider = new OpenAiCompatibleProvider(
      { baseUrl: BASE_URL, model: MODEL },
      apiKey,
      spyFetch(log),
    )
    try {
      if (which === 'a') await probeFull(provider, log)
      else await probeCancel(provider, log)
    } catch (e) {
      // provider 已经做过脱敏（只取 error.message，再抹掉像密钥的片段）
      console.error(`\n\n❌ 探针 ${which.toUpperCase()} 失败：${(e as Error).message}`)
      console.error(`   HTTP ${log.status ?? '(没拿到响应)'}`)
      process.exitCode = 1
    }
  }

  console.log(`\n跑完了。把上面这一段整个发回会话里就行——里面没有 key。\n`)
}

await main()
