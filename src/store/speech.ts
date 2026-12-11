import { create } from 'zustand'
import { createSpeaker, pickVoice, type Speaker } from '../speech/speak'

/**
 * 朗读（v2.1-M2-5，TDD §5.4）。
 *
 * 判断全在 `src/speech/speak.ts`（纯函数 + 一个薄控制器），这里只做三件事：
 * 拿语音列表、给界面一个 `speaking` 标志。
 */

export type VoiceState =
  /** 还没拿到列表。`getVoices()` 第一次常常返回空，要等 voiceschanged */
  | 'loading'
  /** 有英文语音，可以读 */
  | 'ready'
  /** 这台机器一个英文语音都没有 —— 要**如实告诉用户**（§5.4） */
  | 'none'

interface SpeechState {
  voice: VoiceState
  /** 选中的那个英语语音叫什么（设置页「朗读语音」显示它）。没有就是 null */
  voiceName: string | null
  speaking: boolean
  /** 启动时调一次。返回退订函数 */
  init(): () => void
  speak(text: string): void
  cancel(): void
}

/** 真实依赖。测试里整个 store 不用，验的是 speak.ts 那一层 */
function realSpeaker(onStart: () => void, onEnd: () => void, getVoice: () => SpeechSynthesisVoice | null): Speaker {
  return createSpeaker({
    synth: globalThis.speechSynthesis,
    makeUtterance: (text) => {
      const u = new SpeechSynthesisUtterance(text)
      const v = getVoice()
      if (v) {
        /*
          ⚠️ `u.voice = v` **会抛**：系统语音列表变了之后，手上这个 voice 对象
          可能已经失效，浏览器会拒绝赋值（"Failed to convert value to
          SpeechSynthesisVoice"）。抛出去的表现是**朗读整个不工作**，
          而且是静默的——所以接住，退回只设 lang。
          大多数实现只看 lang 也能选对语音。
        */
        try {
          u.voice = v
        } catch {
          // 退回 lang
        }
        // 显式带上 lang：个别实现只看 lang 不看 voice
        u.lang = v.lang
      }
      return u
    },
    onStart,
    onEnd,
    setTimer: (fn, ms) => globalThis.setTimeout(fn, ms) as unknown as number,
    clearTimer: (id) => globalThis.clearTimeout(id),
  })
}

export const useSpeechStore = create<SpeechState>((set, get) => {
  let speaker: Speaker | null = null
  let chosen: SpeechSynthesisVoice | null = null

  const onStart = () => set({ speaking: true })
  const onEnd = () => set({ speaking: false })

  return {
    voice: 'loading',
    voiceName: null,
    speaking: false,

    init() {
      const synth = globalThis.speechSynthesis
      if (!synth) {
        set({ voice: 'none' })
        return () => {}
      }

      /*
        ⚠️ `getVoices()` 第一次调用常常返回空数组，列表要等 `voiceschanged`。
        不等的话表现是"刚开应用点发音没反应，过一会儿又好了"——最难查的那种。
        所以这里取两次：现在一次，事件来了再一次。
      */
      const refresh = () => {
        const voices = synth.getVoices()
        if (voices.length === 0) return
        chosen = pickVoice(voices)
        set({ voice: chosen ? 'ready' : 'none', voiceName: chosen?.name ?? null })
      }
      refresh()
      synth.addEventListener('voiceschanged', refresh)

      speaker = realSpeaker(onStart, onEnd, () => chosen)

      return () => {
        synth.removeEventListener('voiceschanged', refresh)
        // 卸载时把正在念的停下
        speaker?.cancel()
        speaker = null
      }
    },

    speak(text) {
      if (get().voice !== 'ready') return
      speaker?.speak(text)
    },

    cancel() {
      speaker?.cancel()
    },
  }
})
