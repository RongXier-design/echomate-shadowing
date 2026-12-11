import { useEffect, useState } from 'react'
import { OPENAI_COMPATIBLE_PRESETS, RECOMMENDED_OPENAI_MODEL } from '@shared/llm-presets'
import type { LlmProviderKind, LlmSettingsView } from '@shared/types'
import { KeychainNotice } from '../KeychainNotice'
import { SegGroup } from '../SegGroup'
import { SettingRow } from './SettingRow'

/**
 * AI 服务：服务商、接口地址、模型名、API key（TDD ADR-5）。
 *
 * 安全上的两件事，界面必须做到：
 *   1. key 输入框永远是空的——它只往主进程送，不从主进程回。
 *      界面只显示「已配置 / 未配置」这个状态。
 *   2. 存 key、用存着的 key 都要访问 macOS 钥匙串，系统可能弹框要登录密码。
 *      **弹框之前这里先说明**（KeychainNotice）；钥匙串没放行时如实报出来，
 *      不偷偷存明文、也不装作存好了。
 *
 * ⚠️ 打开这一页、只是看一眼状态，**不许碰钥匙串**：`settings:get` 只看磁盘。
 * 没配过 AI 的人永远不该因为这一页见到系统的密码框。
 *
 * 「保存」是这一页**唯一的主要按钮**。它只管这一行里的四样；
 * 别的设置都是改了当场落库，或者有自己的次要「保存」。
 */

/** 状态那几个字。来自环境变量的 key 也是"已配置"，但清不掉，所以要说明来源 */
const KEY_SOURCE_LABEL: Record<LlmSettingsView['keySource'], string> = {
  stored: '已配置',
  env: '已配置（来自环境变量）',
  none: '未配置',
}

export function LlmSettings() {
  const [view, setView] = useState<LlmSettingsView | null>(null)
  const [provider, setProvider] = useState<LlmProviderKind>('openai-compatible')
  const [baseUrl, setBaseUrl] = useState('')
  const [model, setModel] = useState('')
  const [apiKey, setApiKey] = useState('')
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    void window.api.getSettings().then((res) => {
      if (!res.ok) {
        setMessage({ ok: false, text: res.error.message })
        return
      }
      setView(res.settings)
      setProvider(res.settings.provider)
      setBaseUrl(res.settings.baseUrl)
      setModel(res.settings.model)
    })
  }, [])

  const switchProvider = (next: LlmProviderKind) => {
    setProvider(next)
    // Anthropic 原生模式不需要填地址，给个默认模型省得从零开始猜
    if (next === 'anthropic' && !model.trim()) setModel('claude-opus-5')
  }

  const save = async () => {
    setBusy(true)
    setMessage(null)
    const res = await window.api.saveSettings({
      provider,
      baseUrl,
      model,
      // 留空 = 不动已存的 key。想清除请点「清除 key」。
      ...(apiKey ? { apiKey } : {}),
    })
    setBusy(false)
    if (!res.ok) {
      setMessage({ ok: false, text: res.error.message })
      return
    }
    setView(res.settings)
    setApiKey('')
    setMessage({ ok: true, text: '已保存。' })
  }

  const clearKey = async () => {
    setBusy(true)
    const res = await window.api.saveSettings({ provider, baseUrl, model, apiKey: '' })
    setBusy(false)
    if (res.ok) {
      setView(res.settings)
      setMessage({ ok: true, text: '已清除本机存储的 key。' })
    }
  }

  const probe = async () => {
    setBusy(true)
    setMessage(null)
    // 说明此刻就显示在按钮上方（见 keychainKind）；点了「测试连接」就是看过说明、同意继续
    if (keychainKind === 'use') await window.api.keychainConsent()
    const res = await window.api.probeLlm()
    // 测试连接可能刚让系统放行了钥匙串：重读一遍状态，说明该收起就收起
    const fresh = await window.api.getSettings()
    if (fresh.ok) setView(fresh.settings)
    setBusy(false)
    setMessage(
      res.ok
        ? { ok: true, text: `连接成功：${res.model} 有回应。` }
        : { ok: false, text: `${res.error.message} [${res.error.code}]` },
    )
  }

  const configured = view !== null && view.keySource !== 'none'

  /*
    这一版应用还没成功访问过钥匙串时，在按钮上方先说明（设计稿 Keychain.dc.html 左栏）：
      · 输入框里填了新 key → 「保存」会去加密，说 save 那一条；
      · 没填、但有存着的 key → 「测试连接」会去解密，说 use 那一条。
    两种都不是（没填也没存过）就不显示：这时点什么都不会碰钥匙串。
    成功访问过一次之后主进程把 `keychainNotice` 置回 false，以后不再打扰。
  */
  const keychainKind: 'save' | 'use' | null = !view?.keychainNotice
    ? null
    : apiKey.trim()
      ? 'save'
      : view.keySource === 'stored'
        ? 'use'
        : null

  return (
    <SettingRow
      testId="llm-settings"
      title="AI 服务"
      desc="AI 讲解和给自动字幕补标点需要它。不配置也能跟读、查词典、录音、复习。"
      attrs={{ 'data-provider': provider }}
    >
      {/* 状态：圆点 + 文字。配好了圆点是实心墨色，没配是灰的——文字本身也说清楚，不靠颜色 */}
      <span
        className="setting-status"
        data-testid="key-status"
        data-source={view?.keySource ?? ''}
        data-on={configured}
      >
        <span className="setting-dot" aria-hidden="true" />
        {view ? KEY_SOURCE_LABEL[view.keySource] : '读取中…'}
      </span>

      <SegGroup
        label="服务商"
        testId="provider-options"
        value={provider}
        onPick={switchProvider}
        options={[
          { value: 'openai-compatible', label: 'OpenAI 兼容', testId: 'provider-openai' },
          { value: 'anthropic', label: 'Anthropic', testId: 'provider-anthropic' },
        ]}
      />

      <div className="setting-wide llm-fields">
        {/* Anthropic 原生模式地址是固定的，不用填，这一格不出现，模型名占满一行 */}
        {provider === 'openai-compatible' && (
          <div className="llm-field">
            <label htmlFor="llm-base-url">接口地址</label>
            <input
              id="llm-base-url"
              type="text"
              data-testid="base-url-input"
              placeholder="https://api.example.com/v1"
              value={baseUrl}
              onChange={(e) => setBaseUrl(e.target.value)}
            />
            {/*
              设计稿里没有画的一排预设（功能保留）：点一下把接口地址和模型名一起填好，
              省得去各家文档里找。文字按钮，不抢输入框的注意力。
            */}
            <span className="llm-presets" data-testid="presets">
              常用：
              {OPENAI_COMPATIBLE_PRESETS.map((p) => (
                <button
                  key={p.label}
                  type="button"
                  className="text-btn"
                  data-testid={`preset-${p.label}`}
                  onClick={() => {
                    setBaseUrl(p.baseUrl)
                    setModel(p.model)
                  }}
                >
                  {p.label}
                </button>
              ))}
            </span>
          </div>
        )}

        <div className={provider === 'anthropic' ? 'llm-field full' : 'llm-field'}>
          <label htmlFor="llm-model">模型名</label>
          <input
            id="llm-model"
            type="text"
            data-testid="model-input"
            // OpenAI 兼容模式的占位提示和「OpenAI」预设共用一个常量（v2.1-M4-7），免得两处各写一个、漂开
            placeholder={provider === 'anthropic' ? 'claude-opus-5' : RECOMMENDED_OPENAI_MODEL}
            value={model}
            onChange={(e) => setModel(e.target.value)}
          />
        </div>

        <div className="llm-field full">
          <label htmlFor="llm-api-key">API key</label>
          <input
            id="llm-api-key"
            type="password"
            data-testid="api-key-input"
            placeholder={
              view?.keySource === 'none' || !view
                ? '粘贴你的 key，只加密存在这台电脑上'
                : '留空则不修改已配置的 key'
            }
            value={apiKey}
            onChange={(e) => setApiKey(e.target.value)}
          />
        </div>

        {keychainKind && <KeychainNotice kind={keychainKind} />}

        <div className="llm-actions">
          <button
            type="button"
            className="primary-btn"
            data-testid="settings-save"
            disabled={busy}
            onClick={() => void save()}
          >
            保存
          </button>
          <button
            type="button"
            className="badge llm-probe"
            data-testid="settings-probe"
            disabled={busy}
            onClick={() => void probe()}
          >
            测试连接
          </button>
          <button
            type="button"
            className="text-btn danger"
            data-testid="settings-clear-key"
            disabled={busy || view?.keySource !== 'stored'}
            onClick={() => void clearKey()}
          >
            清除 key
          </button>
        </div>

        {message && (
          <p
            className={message.ok ? 'ok-line llm-wide' : 'alert llm-wide'}
            data-testid="settings-message"
            data-ok={message.ok}
            role={message.ok ? undefined : 'alert'}
          >
            {message.text}
          </p>
        )}
      </div>
    </SettingRow>
  )
}
