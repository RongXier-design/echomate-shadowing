import { classifyMicError, MicUnavailable } from '../recorder/mic'
import type { MicFailureKind } from '@shared/mic'
import { toVadEngineOptions } from '@shared/vad-config'
import type { ShadowVadConfig } from '@shared/types'
/**
 * ⚠️ 这两个**必须**走 Vite 的 `?url`，不能放 public/。见下方「资源怎么解析」。
 *
 * 走相对路径而不是包名 `onnxruntime-web/dist/...`：那个包的 `exports` 字段
 * 没有导出 dist 下的文件，用包名会被 Vite 拒绝——
 *   `Missing "./dist/ort-wasm-simd-threaded.mjs" specifier in "onnxruntime-web" package`
 * 相对路径绕开 exports 解析，dev 与打包都能拿到。
 */
import ortMjsUrl from '../../node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.mjs?url'
import ortWasmUrl from '../../node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.wasm?url'

/**
 * 麦克风 + `@ricky0123/vad-web` 的薄封装（v1-M5 写的，v2.3 自动跟读加回来时原样搬回，补了三样）。
 *
 * 这一层**只管"有没有人在说话"**，不认识跟读单元、不认识播放器。
 * 什么时候该续播由 shared/shadow-vad.ts 那个纯状态机决定——
 * 它跑在 node 里、拿假事件驱动，不需要麦克风就能测。
 *
 * v2.3 补的三样：
 *   · `level()`：开口后界面显示「正在录」和跳动的音量条（复用手动录音那一套），
 *     音量从 vad-web 每一帧交过来的音频算；
 *   · `submitUserSpeechOnPause`：说到一半被打断（按了 Space 继续、结束录音、跳句）时，
 *     `disarm()` 会把已经说出来的那一段照常交回来，录音照常存下——和手动录音"离开这一句是保存不是丢弃"一致；
 *   · 假引擎（`createFakeVad`）：E2E 从测试里发"开口 / 说完"，不加载模型。
 *
 * ## 三处容易静默失败的地方（v1-M4 逐个验过，别回退）
 *
 * 1. **权限**。Electron 默认静默拒绝 `getUserMedia`；主进程要
 *    `setPermissionRequestHandler` 放行 media（见 electron/main/index.ts）。
 *    macOS 还有第二道闸：Info.plist 缺 NSMicrophoneUsageDescription 时
 *    连弹窗都不弹。两道都过了才拿得到流。
 * 2. **资源路径**。vad-web 默认按相对路径找模型和 AudioWorklet，找不到时
 *    很多示例会退去 CDN——打包后必挂（CSP 不允许外部来源，离线也拉不到）。
 *    解析方式见下方「资源怎么解析」，dev 与打包**走同一套**。
 * 3. **线程**。ort-web 的多线程要页面 cross-origin isolated（COOP/COEP），
 *    我们没开；不显式设 numThreads=1 的话它会尝试起 worker 然后失败。
 *
 * ## 资源怎么解析（dev 与打包同一套，别拆成两套）
 *
 * 四个文件按**加载方式**分成两类，分界线不是"dev/打包"，而是
 * **"浏览器直接取" 还是 "被 Vite 处理的 import()"**：
 *
 * | 文件 | 谁去加载 | 放哪 |
 * |---|---|---|
 * | `silero_vad_v5.onnx` | `fetch()` | `public/vad/`（构建时拷，见 electron.vite.config.ts 的 vadAssets） |
 * | `vad.worklet.bundle.min.js` | `audioWorklet.addModule()` | `public/vad/` |
 * | `ort-wasm-simd-threaded.mjs` | ort 内部 `import()` | **Vite `?url`** |
 * | `ort-wasm-simd-threaded.wasm` | ort 内部 fetch | **Vite `?url`** |
 *
 * 后两个不能放 public/：**ort 是用 `import()` 去加载那个 `.mjs` 的**，而 Vite 的
 * import 分析会拦下指向 `public/` 的动态 import，dev 下直接报
 *   `This file is in /public and ... should not be imported from source code`
 * 接着 ort 报 `no available backend found`。构建产物没有这道分析，所以**只在 dev 挂**。
 * 交给 Vite 自己管（`?url`）之后：dev 时它从 node_modules 伺服，打包时 emit 到
 * assets/ 并改写 URL。**同一行代码，两种模式都对**。
 */

export interface VadEngineCallbacks {
  onSpeechStart(): void
  /**
   * 这一段话说完了。
   *
   * @param audio 这一段话的音频（16kHz、Float32、单声道）——vad-web 原生就带，
   *   自动跟读的录音就长在它上面。已经包含 `preSpeechPadMs`（库默认 800ms）和
   *   redemption 期间的约 400ms 尾巴，所以句首句尾不会被切掉，这里不另加留白。
   */
  onSpeechEnd(audio?: Float32Array): void
  onMisfire(): void
  /**
   * 建好之后才出的事：用户在系统设置里把权限收回去、麦克风被拔掉。
   *
   * 必须有这条回调。`arm()` 是在"停在句末"那一刻才真正去开麦的，
   * 那时候失败没有任何调用方在 await 它——不往回报的话，
   * 表现是"自动跟读从某一句开始就不灵了"，而界面上一切正常。
   */
  onFailure(kind: MicFailureKind, detail: string): void
}

export interface VadEngine {
  /** 开始听（进入"等你开口"时调） */
  arm(): Promise<void>
  /**
   * 停止听。说到一半的那一段会先经 `onSpeechEnd` 交回来（submitUserSpeechOnPause）。
   * vad-web 默认的 pauseStream 会**停掉音轨**，系统的麦克风指示灯随之熄灭。
   */
  disarm(): Promise<void>
  /** 改了灵敏度，不必重建模型 */
  setConfig(config: ShadowVadConfig): void
  /** 此刻的音量，0～1；没在听时是 0。音量条定时来读 */
  level(): number
  destroy(): Promise<void>
}

/** vad-web 的实例类型没导出得很干净，这里只用到这四个成员 */
interface Vad {
  start: () => Promise<void>
  pause: () => Promise<void>
  destroy: () => Promise<void>
  setOptions: (update: Record<string, unknown>) => void
}

/**
 * 先单独要一次麦克风，**只为把错误分开**。
 *
 * 合在 MicVAD 里要的话，"权限被拒"和"模型加载失败"都只会得到一句含糊的报错，
 * 而这两件事给用户的下一步完全不同（去系统设置开权限 vs 这机器上就是用不了）。
 * 探完就把音轨停掉：真正的流由 vad-web 在 `arm()` 时自己取。
 */
async function probeMicrophone(): Promise<void> {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
    stream.getTracks().forEach((t) => t.stop())
  } catch (e) {
    throw classifyMicError(e)
  }
}

/** 一帧音频的音量，和手动录音（src/recorder/mic.ts）同一个算法，两种录音的音量条跳得一样 */
function frameLevel(frame: Float32Array): number {
  let sum = 0
  for (let i = 0; i < frame.length; i++) sum += frame[i] * frame[i]
  return frame.length ? Math.min(1, Math.sqrt(sum / frame.length) * 5) : 0
}

/**
 * 建一个语音检测引擎。**失败一律抛 `MicUnavailable`**，调用方据此降级为手动。
 *
 * 建好之后是**不监听**状态（`startOnLoad: false`）：模型加载好摆在那儿，
 * 真正开麦是 `arm()` 的事。这样第一句跟读不用为加载模型干等两秒，
 * 而"只在停在句末等跟读时监听"（TDD §3.3）也没有被破坏——
 * 播放时麦克风是关的，视频自己的声音不可能被当成用户在说话。
 */
export async function createVadEngine(
  config: ShadowVadConfig,
  callbacks: VadEngineCallbacks,
): Promise<VadEngine> {
  if (window.api.fakeVad) return createFakeVad(callbacks)

  await probeMicrophone()

  let level = 0
  let listening = false
  let vad: Vad
  try {
    const { MicVAD } = await import('@ricky0123/vad-web')

    vad = (await MicVAD.new({
      // 模型与 worklet：浏览器直接取，public/vad/ 两种模式都伺服得到
      baseAssetPath: '/vad/',
      model: 'v5',
      // 我们自己决定什么时候开麦，见上面的注释
      startOnLoad: false,
      // 说到一半被打断时（继续 / 结束录音 / 跳句），已经说出来的那段照常交回来存下
      submitUserSpeechOnPause: true,
      ...toVadEngineOptions(config),
      ortConfig: (ort) => {
        // 没开 COOP/COEP，多线程起不来；不写死 1 的话 ort 会试着起 worker 再失败
        ort.env.wasm.numThreads = 1
        /**
         * ⚠️ 覆盖 vad-web 刚写进去的 `onnxWASMBasePath`。
         * 它只接受一个**前缀**，而我们需要的是 Vite 给出的两个具体 URL
         * （dev 指向 node_modules，打包后指向 assets/ 里的哈希文件名）。
         * ortConfig 在 vad-web 设完 wasmPaths **之后**才调用，所以这里能覆盖掉。
         */
        ort.env.wasm.wasmPaths = { mjs: ortMjsUrl, wasm: ortWasmUrl }
      },
      onFrameProcessed: (_probs: unknown, frame: Float32Array) => {
        level = listening ? frameLevel(frame) : 0
      },
      onSpeechStart: () => callbacks.onSpeechStart(),
      onSpeechEnd: (audio: Float32Array) => callbacks.onSpeechEnd(audio),
      onVADMisfire: () => callbacks.onMisfire(),
    })) as unknown as Vad
  } catch (e) {
    // 到这儿多半是模型 / wasm 没加载起来，归为 init；权限类的错误 classifyMicError 会认出来
    throw e instanceof MicUnavailable ? e : classifyMicError(e)
  }

  /**
   * arm / disarm 都是 async，而句子切换可能比它们完成得还快
   * （自动续播 → 下一句停下 → 再次 arm）。不串起来的话两个 start 会交错，
   * vad-web 内部的 `listening` 标志和音轨状态就对不上了——
   * 表现是"某一句之后麦克风再也不开了"，而且完全没有报错。
   */
  let queue: Promise<void> = Promise.resolve()
  const serialize = (op: () => Promise<void>): Promise<void> => {
    queue = queue.then(op, op)
    return queue
  }

  let destroyed = false
  /**
   * 有没有真正开过一次麦。`startOnLoad: false` 下 AudioContext 要到第一次 `start()` 才建，
   * 而 vad-web 的 `destroy()` 在那之前调会抛 `MicVAD has null stream...`——
   * "开了自动跟读、还没读到句末就关掉"这条最普通的路径会炸在 destroy 里。
   */
  let everStarted = false

  return {
    arm: () =>
      serialize(async () => {
        if (destroyed) return
        try {
          await vad.start()
          everStarted = true
          listening = true
        } catch (e) {
          /**
           * 到这儿一般是权限被中途收回，或设备被拔掉。
           * ⚠️ vad-web 会把自己置成 `errored`，**那是个终态**：之后再 start 只会打一行日志。
           * 所以不能吞掉错误等下一句重试——必须往上报，由调用方降级成手动。
           */
          callbacks.onFailure(classifyMicError(e).kind, String(e))
        }
      }),

    disarm: () =>
      serialize(async () => {
        listening = false
        level = 0
        if (destroyed || !everStarted) return
        // 关麦失败不值得打扰用户（下一次 arm 会重新来过），但也不能变成未捕获的 rejection
        try {
          await vad.pause()
        } catch {
          /* 已经停了 */
        }
      }),

    setConfig: (next) =>
      vad.setOptions(toVadEngineOptions(next) as unknown as Record<string, unknown>),

    level: () => level,

    destroy: () =>
      serialize(async () => {
        if (destroyed) return
        destroyed = true
        listening = false
        level = 0
        if (!everStarted) return
        try {
          await vad.destroy()
        } catch {
          /* 拆的时候已经半坏了也没关系，反正不再用它 */
        }
      }),
  }
}

/**
 * 测试里从页面上够得着的那个假引擎（`window.__vad`）。只在 `window.api.fakeVad` 时存在。
 *
 * 为什么不拿真模型测：Chromium 的假音频采集在 Electron 下内容恒为静音，
 * "模型认不认得出人声"没法自动验证。这一层要验的是**认出来之后**应用怎么走
 * （开录、存盘、续播、超时、被打断），用假事件驱动，又快又稳。
 * 真模型加载得起来（CSP、wasm、资源路径）由另一条用例单独验（tests/e2e/auto-shadow.spec.ts）。
 */
export interface FakeVadHandle {
  /** 现在是不是开着麦在听 */
  armed: boolean
  /** arm 过几次（每停一句、该听的时候 +1） */
  arms: number
  speechStart(): void
  /** 说完了。`seconds` 是交回来的那段音频有多长（440Hz 正弦，录音落盘后能验出有声音） */
  speechEnd(seconds?: number): void
  misfire(): void
  /** 模拟开麦时出事（权限被收回、麦克风被拔） */
  fail(kind: MicFailureKind): void
}

function createFakeVad(callbacks: VadEngineCallbacks): VadEngine {
  let speaking = false
  /** disarm 时要把说到一半的那段交回来（和真引擎的 submitUserSpeechOnPause 一样） */
  let speakingSince = 0
  const tone = (seconds: number) => {
    const n = Math.max(1, Math.round(seconds * 16_000))
    const a = new Float32Array(n)
    for (let i = 0; i < n; i++) a[i] = 0.3 * Math.sin((2 * Math.PI * 440 * i) / 16_000)
    return a
  }
  const handle: FakeVadHandle = {
    armed: false,
    arms: 0,
    speechStart() {
      if (!handle.armed) return
      speaking = true
      speakingSince = Date.now()
      callbacks.onSpeechStart()
    },
    speechEnd(seconds = 1) {
      if (!handle.armed || !speaking) return
      speaking = false
      callbacks.onSpeechEnd(tone(seconds))
    },
    misfire() {
      if (!handle.armed) return
      speaking = false
      callbacks.onMisfire()
    },
    fail(kind) {
      handle.armed = false
      speaking = false
      callbacks.onFailure(kind, `fake ${kind}`)
    },
  }
  ;(window as unknown as { __vad: FakeVadHandle }).__vad = handle
  return {
    arm: async () => {
      handle.armed = true
      handle.arms += 1
    },
    disarm: async () => {
      if (speaking) {
        speaking = false
        callbacks.onSpeechEnd(tone(Math.max(0.2, (Date.now() - speakingSince) / 1000)))
      }
      handle.armed = false
    },
    setConfig: () => {},
    level: () => (speaking ? 0.5 : 0),
    destroy: async () => {
      handle.armed = false
      speaking = false
    },
  }
}
