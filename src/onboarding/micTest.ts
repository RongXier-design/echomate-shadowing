import { classifyMicError } from '../recorder/mic'

/**
 * 引导第 2 屏的**试音**：开麦，只量音量，不留任何音频。
 *
 * 为什么不直接用录音那一套（recorder/mic.ts 的 startMicRecording）：那一套会把 PCM 攒在内存里，
 * 而这一屏对用户说的是「这里只是试音，没有在录」——这句话得是真的。
 * 请求权限的方式和录音完全一样（同一个 getUserMedia、同样的参数），所以系统弹的是同一个框，
 * 这里允许了，之后按回车录音就不会再问。
 */
export interface MicTest {
  /** 这一刻的音量，0～1 */
  level(): number
  /** 关麦。系统状态栏的"正在使用麦克风"跟着熄 */
  stop(): void
}

/** @throws MicUnavailable 权限被拒、没有设备、起不来（见 classifyMicError） */
export async function openMicTest(): Promise<MicTest> {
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
    ctx = new AudioContext()
  } catch (e) {
    stream.getTracks().forEach((t) => t.stop())
    throw classifyMicError(e)
  }

  const source = ctx.createMediaStreamSource(stream)
  // 分析节点只读波形，不往扬声器送——麦克风的声音不会被放出来
  const analyser = ctx.createAnalyser()
  analyser.fftSize = 1024
  source.connect(analyser)
  if (ctx.state === 'suspended') await ctx.resume().catch(() => {})

  const buf = new Float32Array(analyser.fftSize)
  let stopped = false

  return {
    level() {
      if (stopped) return 0
      analyser.getFloatTimeDomainData(buf)
      let sum = 0
      for (let i = 0; i < buf.length; i += 1) sum += buf[i] * buf[i]
      // 和录音时的音量条同一个算法：正常说话的 RMS 只有 0.05～0.2，放大一点再封顶
      return Math.min(1, Math.sqrt(sum / buf.length) * 5)
    },
    stop() {
      if (stopped) return
      stopped = true
      source.disconnect()
      stream.getTracks().forEach((t) => t.stop())
      void ctx.close().catch(() => {})
    },
  }
}
