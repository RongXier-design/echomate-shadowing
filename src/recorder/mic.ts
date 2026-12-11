import type { MicFailureKind } from '@shared/mic'
import { WAV_SAMPLE_RATE } from '@shared/wav'

/**
 * 手动录音用的麦克风（v2.2）。
 *
 * v2.1 的录音是 VAD（语音检测模型）的副产品：模型判定"一段话说完了"才交回一段音频，
 * 于是什么时候开始录、什么时候结束都由模型说了算——用户看不出录没录、何时结束
 * （评估报告 D1 / D2）。现在录音**完全由用户控制**：按一下开始，再按一下结束，
 * 中间麦克风收到什么就录下什么，不做任何判断。所以这里没有模型，只有三件事：
 * 开麦、把 PCM 攒起来、报一个音量（界面上那几根跳动的条）。
 *
 * 不认识跟读单元、不认识播放器——那些在 store/player.ts。
 */

export class MicUnavailable extends Error {
  constructor(
    readonly kind: MicFailureKind,
    readonly detail: string,
  ) {
    super(detail)
    this.name = 'MicUnavailable'
  }
}

/**
 * 把 getUserMedia 抛的各种 DOMException 归成三类，界面据此说人话。
 * 浏览器的命名并不直观：权限被拒是 NotAllowedError，没有设备是 NotFoundError，
 * 设备被别的程序独占是 NotReadableError。
 */
export function classifyMicError(e: unknown): MicUnavailable {
  if (e instanceof MicUnavailable) return e
  const name = e instanceof Error ? e.name : ''
  const detail = e instanceof Error ? `${e.name}: ${e.message}` : String(e)

  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return new MicUnavailable('permission', detail)
  }
  if (name === 'NotFoundError' || name === 'OverconstrainedError' || name === 'NotReadableError') {
    return new MicUnavailable('device', detail)
  }
  return new MicUnavailable('init', detail)
}

export interface MicRecording {
  /**
   * 结束录音，交回到目前为止的全部音频（16kHz 单声道）。
   *
   * **同步返回**：调用方（「继续」）要在同一拍里拿到音频、接着往下播，
   * 不能等一个 Promise。关音轨、关 AudioContext 这些收尾在后台做。
   */
  stop(): Float32Array
  /** 最近一小段的音量，0～1。界面每隔几十毫秒来读一次 */
  level(): number
}

/**
 * 开麦并开始录。**第一次调用时系统才会弹麦克风授权**——不在应用启动时要权限：
 * 那种弹窗最容易被顺手点"拒绝"，之后再想开就得去系统设置里翻。
 *
 * @param onLost 录着录着麦克风没了（被拔掉、权限被收回）。只会调一次
 */
export async function startMicRecording(onLost: () => void): Promise<MicRecording> {
  let stream: MediaStream
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
    })
  } catch (e) {
    throw classifyMicError(e)
  }

  let ctx: AudioContext
  try {
    // 直接让 AudioContext 按 16kHz 跑：麦克风的 44.1k / 48k 由浏览器重采样，
    // 交回来的就是 WAV 要的采样率（shared/wav.ts），不用自己写重采样
    ctx = new AudioContext({ sampleRate: WAV_SAMPLE_RATE })
  } catch (e) {
    stream.getTracks().forEach((t) => t.stop())
    throw classifyMicError(e)
  }

  const chunks: Float32Array[] = []
  let level = 0
  let stopped = false

  const source = ctx.createMediaStreamSource(stream)
  /*
    ScriptProcessorNode 是老接口，但它正好是这里要的全部：把每一块 PCM 交到主线程。
    换成 AudioWorklet 要多一个单独加载的脚本文件，而这里没有任何实时性要求
    （只是把样本攒起来）。
  */
  const tap = ctx.createScriptProcessor(4096, 1, 1)
  // 必须接到 destination 才会被驱动；中间垫一个音量为 0 的节点，免得把麦克风的声音放出来
  const mute = ctx.createGain()
  mute.gain.value = 0

  tap.onaudioprocess = (e) => {
    if (stopped) return
    const input = e.inputBuffer.getChannelData(0)
    // 必须拷一份：这块缓冲区下一次回调会被复用
    chunks.push(new Float32Array(input))

    let sum = 0
    for (let i = 0; i < input.length; i += 1) sum += input[i] * input[i]
    // RMS 放大一点再封顶：正常说话的 RMS 只有 0.05～0.2，直接画出来条几乎不动
    level = Math.min(1, Math.sqrt(sum / input.length) * 5)
  }

  source.connect(tap)
  tap.connect(mute)
  mute.connect(ctx.destination)
  // 有的环境下 AudioContext 建出来是挂起的
  if (ctx.state === 'suspended') await ctx.resume().catch(() => {})

  const cleanup = () => {
    tap.onaudioprocess = null
    source.disconnect()
    tap.disconnect()
    mute.disconnect()
    // 停音轨：系统状态栏的"正在使用麦克风"跟着熄
    stream.getTracks().forEach((t) => t.stop())
    void ctx.close().catch(() => {})
  }

  for (const track of stream.getAudioTracks()) {
    track.addEventListener('ended', () => {
      if (!stopped) onLost()
    })
  }

  return {
    stop() {
      if (stopped) return new Float32Array(0)
      stopped = true
      cleanup()

      let total = 0
      for (const c of chunks) total += c.length
      const out = new Float32Array(total)
      let offset = 0
      for (const c of chunks) {
        out.set(c, offset)
        offset += c.length
      }
      return out
    },
    level: () => (stopped ? 0 : level),
  }
}
