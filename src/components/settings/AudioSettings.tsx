import { useSpeechStore } from '../../store/speech'
import { SettingRow } from './SettingRow'

/** 点语音名时读的那一句。够短，又带得出这个语音的口音和语速 */
const SAMPLE = 'This is the voice EchoMate reads with.'

/**
 * 朗读语音（v2.1-M2-5，TDD §5.4）。
 *
 * **没有可配的东西**：发音只用 macOS 系统朗读（离线、不联网）。这一行把"现在用的是
 * 哪个语音"说出来，点它试听一句；这台机器没有英语语音时如实报告——那时朗读整个
 * 不可用，是用户必须知道的事（§5.4：不许静默失败）。
 *
 * ## 这里曾有「在线真人发音」开关（v2.1-M2-5 ~ M7-5d）
 *
 * v2.1-M7-5e 整个删掉了（ADR-8）：dictionaryapi.dev 给的录音地址在它服务器上是 404，
 * 开关开着也只会退回系统朗读。`tests/e2e/lookup.spec.ts`「朗读」那组断言设置页上
 * **没有**这个开关。
 */
export function AudioSettings() {
  const voice = useSpeechStore((s) => s.voice)
  const voiceName = useSpeechStore((s) => s.voiceName)
  const speak = useSpeechStore((s) => s.speak)

  return (
    <SettingRow
      testId="audio-settings"
      title="朗读语音"
      desc="用系统自带的英语语音。"
      attrs={{ 'data-voice': voice }}
    >
      {voice === 'ready' && (
        <button
          type="button"
          className="badge"
          data-testid="voice-sample"
          title="点一下试听"
          onClick={() => speak(SAMPLE)}
        >
          {voiceName ?? '系统语音'}
        </button>
      )}
      {voice === 'loading' && <span className="setting-status">读取中…</span>}
      {voice === 'none' && (
        <>
          <span className="setting-status">
            <span className="setting-dot" aria-hidden="true" />
            没有英语语音
          </span>
          <p className="setting-wide setting-note" data-testid="no-english-voice">
            这台机器没有英语朗读语音，朗读用不了。可以在「系统设置 → 辅助功能 → 朗读内容」里添加一个英语语音。
          </p>
        </>
      )}
    </SettingRow>
  )
}
