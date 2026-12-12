import { DEFAULT_PLAY_OPTIONS } from '@shared/play-options'
import { ipcMain } from 'electron'
import { DEFAULT_MASK_CONFIG } from '@shared/mask-config'
import { DEFAULT_RECORD_CONFIG } from '@shared/record-config'
import { DEFAULT_SHADOW_CONFIG } from '@shared/shadow-config'
import { DEFAULT_VAD_CONFIG } from '@shared/vad-config'
import type { CaptionsResponse, ShadowSettings, ShadowSettingsPatch } from '@shared/types'
import { createCaptionsSource } from '../services/captions-source'
import { fetchCaptionsCached } from '../services/captions-service'
import type { Db } from '../services/db'
import { LlmAccess } from '../services/llm/access'
import { readShadowConfig, readShadowSettings, writeShadowSettings } from '../services/settings'

/** 数据库还没起来时给的东西。给默认值而不是抛错——设置页宁可显示默认值也不该白屏 */
const FALLBACK: ShadowSettings = {
  ...DEFAULT_SHADOW_CONFIG,
  vad: DEFAULT_VAD_CONFIG,
  mask: DEFAULT_MASK_CONFIG,
  record: DEFAULT_RECORD_CONFIG,
  play: DEFAULT_PLAY_OPTIONS,
}

/**
 * captions:fetch —— 抓字幕、预处理并入库（TDD §6）。
 * 真正的逻辑在 captions-service.ts（不依赖 electron，可单测）；
 * 这里只负责把 IPC 接到它身上，外加把 BYOK 的 LLM 递进去。
 *
 * 自动字幕(ASR)的标点还原会用到这个 provider。它是**可选**的：
 * 没配 key、供应商挂了，服务层自己回退到「停顿 + 词数」断句，
 * 并在返回值的 punctuationError 里说明原因。
 *
 * ⚠️ key 走 LlmAccess，和查词是**同一个口子**——两边各写一遍的话，
 * 迟早会变成"查词好好的、补标点死活不跑"，而且两边看起来都对。
 */
export function registerCaptionsIpc(
  getDb: () => Db | null,
  llm: LlmAccess,
  /**
   * v2.1-M1：source 改成**从外面传进来**。
   *
   * 理由是真身里现在挂着 yt-dlp 的 provisioner，而那个实例要和
   * `ytdlp:ensure` 共用（单飞是实例级的，§4.3）——在这里自己造一个
   * 就等于两个入口各下一份 37MB。
   */
  source = createCaptionsSource(),
): void {

  // E2E 里要能把补标点这一路整个关掉，验证"没配 LLM 也照常能用"那条路径
  const enabled = process.env.SHADOW_PUNCTUATE !== '0'

  ipcMain.handle(
    'captions:fetch',
    async (
      _event,
      url: string,
      options?: { refresh?: boolean; repunctuate?: boolean },
    ): Promise<CaptionsResponse> => {
      const db = getDb()
      if (!db) {
        return { ok: false, error: { code: 'UNKNOWN', message: '数据库尚未初始化' } }
      }
      return fetchCaptionsCached(db, source, url, {
        refresh: options?.refresh,
        repunctuate: options?.repunctuate,
        createProvider: enabled ? llm.providerFactory(db) : null,
        // 每次都现读，不在注册时读一次存起来：设置页改完参数之后，
        // 用户的下一个动作就是回播放页点「重新加载」——那时必须已经是新值。
        shadow: readShadowConfig(db),
      })
    },
  )

  /**
   * 跟读断句参数（TDD §7.2）。
   *
   * 和复习配置一样单独两条通道，不塞进 settings:get/save：
   * 那两条的返回形状上压着设置页和一整组查词 E2E，
   * 为了少一条通道去动一份已经稳定的契约，不划算。
   */
  ipcMain.handle('shadow:getConfig', (): ShadowSettings => {
    const db = getDb()
    return db ? readShadowSettings(db) : FALLBACK
  })

  /**
   * 返回的是**清洗后**的值，设置页直接拿它回显——界面上看到的就是真正生效的。
   *
   * 入参是**补丁**不是整份配置：遮盖和录音上限也挂在同一条通道上，
   * 整份写下去会让"拖断句滑块"顺手落它们的键（见 writeShadowSettings）。
   */
  ipcMain.handle('shadow:setConfig', (_e, patch: ShadowSettingsPatch): ShadowSettings => {
    const db = getDb()
    return db ? writeShadowSettings(db, patch) : FALLBACK
  })
}
