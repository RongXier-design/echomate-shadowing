/**
 * 把麦克风采到的若干段 Float32 音频拼成一个 WAV 文件（v2-M4 §6.4）。
 *
 * ## 为什么是 WAV、为什么编码在这一层
 *
 * 格式由 §6.4 定：16kHz / 16-bit / 单声道。编码几十行、零依赖，播放直接用
 * `blob:`（现有 CSP 的 `media-src 'self' blob:` 已经允许）。压缩格式要么另开一路
 * `MediaRecorder`，要么引一个编码库——都不值得。
 *
 * 放在 `shared/` 而不是主进程：音频本来就在渲染进程（麦克风在那儿采），
 * 在那儿编好再把字节交给主进程写文件，**主进程就完全不用认识 Float32 和采样率**，
 * 它只管"把这串字节存成这个文件"。而放在 shared 里它是个纯函数，
 * vitest 在 node 里直接测得到——不需要麦克风、不需要 AudioContext。
 */

/** 录音的采样率（§6.4）。src/recorder/mic.ts 按它采样 */
export const WAV_SAMPLE_RATE = 16_000

/** RIFF 头固定 44 字节：12(RIFF) + 24(fmt ) + 8(data 头) */
const HEADER_BYTES = 44

/**
 * 一句跟读的全部片段 → 一个 WAV 的字节。
 *
 * **片段按数组顺序拼接**（§6.2）：用户中间停顿超过 `redemptionMs` 又接着说，
 * 会产生多次 `onSpeechEnd`，一句的录音就是这些片段按到达顺序接起来。
 * 这里不做任何淡入淡出、不补静音——接缝处本来就是真实的停顿，
 * 补东西只会让"我到底读成什么样"变得不真实。
 *
 * @returns 一个字节都没有时返回 `null`。**不返回一个 44 字节的空 WAV**：
 *   那种文件存得下、列得出、点开却没有声音，用户只会以为录音功能坏了。
 *   调用方据此决定"这一句没有录音"。
 */
export function encodeWav(
  segments: readonly Float32Array[],
  sampleRate: number = WAV_SAMPLE_RATE,
): Uint8Array | null {
  const total = sampleCount(segments)
  if (total === 0) return null

  const bytes = new Uint8Array(HEADER_BYTES + total * 2)
  const view = new DataView(bytes.buffer)

  ascii(view, 0, 'RIFF')
  // RIFF 块长度 = 整个文件减去 'RIFF' 和这个长度字段自己（8 字节）
  view.setUint32(4, bytes.length - 8, true)
  ascii(view, 8, 'WAVE')

  ascii(view, 12, 'fmt ')
  view.setUint32(16, 16, true) // fmt 块长度，PCM 固定 16
  view.setUint16(20, 1, true) // 1 = 无压缩 PCM
  view.setUint16(22, 1, true) // 单声道
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * 2, true) // 每秒字节数 = 采样率 × 单声道 × 2 字节
  view.setUint16(32, 2, true) // 每帧字节数
  view.setUint16(34, 16, true) // 位深

  ascii(view, 36, 'data')
  view.setUint32(40, total * 2, true)

  let offset = HEADER_BYTES
  for (const segment of segments) {
    for (let i = 0; i < segment.length; i += 1) {
      view.setInt16(offset, toInt16(segment[i]), true)
      offset += 2
    }
  }

  return bytes
}

/** 这些片段加起来有多长（毫秒）。落库时要记时长，界面上要显示 */
export function wavDurationMs(
  segments: readonly Float32Array[],
  sampleRate: number = WAV_SAMPLE_RATE,
): number {
  return Math.round((sampleCount(segments) / sampleRate) * 1000)
}

function sampleCount(segments: readonly Float32Array[]): number {
  let n = 0
  for (const segment of segments) n += segment.length
  return n
}

/**
 * Float32(-1..1) → Int16。
 *
 * ⚠️ **必须先钳位再乘**。模型交回来的样本偶尔会略微越过 ±1（重采样的振铃），
 * 直接 `s * 32767` 再交给 `setInt16` 会被按 16 位截断——一个 +1.01 的峰值会
 * 变成一个**负数**，听起来是"啪"的一声爆音，而波形图上看不出任何异常。
 *
 * 正半轴乘 32767、负半轴乘 32768：Int16 的两边本来就不对称，
 * 统一乘 32767 会让最负的那一档永远取不到（无害但不准），
 * 统一乘 32768 则会让 +1.0 溢出成最小负数——又回到上面那个爆音。
 */
function toInt16(sample: number): number {
  const s = Math.max(-1, Math.min(1, sample))
  return Math.round(s < 0 ? s * 0x8000 : s * 0x7fff)
}

/** 写四个字节的块标识（'RIFF' / 'WAVE' / 'fmt ' / 'data'），全是 ASCII */
function ascii(view: DataView, offset: number, text: string): void {
  for (let i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i))
}
