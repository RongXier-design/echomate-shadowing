import { ipcMain } from 'electron'
import type {
  DictLookupResponse,
  DictStatus,
  LlmSettingsInput,
  LlmSettingsView,
  LookupCard,
  ProbeResponse,
  SettingsResponse,
  VocabEntry,
  VocabResponse,
} from '@shared/types'
import type { Db } from '../services/db'
import { createDictService, type DictService } from '../services/dict-service'
import type { LlmAccess } from '../services/llm/access'
import { LlmError } from '../services/llm/types'
import { readAboutMe, writeAboutMe, writeLlmSettings } from '../services/settings'
import { listVocab, removeVocab, saveVocab } from '../services/vocab'

/**
 * 查词 / 设置 / 生词本的 IPC（TDD §6）。业务逻辑都在 services 里，这里只接线。
 *
 * ⚠️ 安全边界就在这个文件：**任何一条通道都不许把 API key 回传渲染进程**。
 * 设置页只拿得到 keySource（stored / env / none），拿不到 key 本身。
 * 配置与密钥的取用统一走 LlmAccess——和抓字幕那边是同一个口子。
 *
 * ## ✅ `lookup:query` 已摘除（v2.1-M4-1）
 *
 * M3 把「AI 解词」改走流式之后（`lookup:ai:*`，见 ipc/explain.ts），这条通道
 * 连同 `lookup-service.ts` / `llm/json.ts` / `llm/prompt.ts` 里两套 JSON 契约
 * 就没有界面调用方了，M3-3 起挂着一个里程碑，M4-1 一次性删掉
 * （TDD §6 的决定 ②）。**查词现在只有两条路**：`dict:*`（本地词典，离线免费）
 * 和 `lookup:ai:*`（流式讲解，花钱）。
 *
 * ⚠️ 所以下面不该再出现"返回一整张 LookupCard"的通道。生词本里仍然有
 * **旧格式卡片**（`senses` / `expressions` / `sentence`），那是存量数据，
 * 由 `CardBody` 照旧渲染、M5 才清——**不是**又多了一条产出它们的路。
 */
export function registerLookupIpc(
  getDb: () => Db | null,
  llm: LlmAccess,
): { dictService: DictService } {
  /*
    ⚠️⚠️ **这是全工程唯一读 `process.resourcesPath` 的地方。**

    M2-2 刻意把 `dictPathCandidates` 的 resourcesPath 做成参数，就为了让"候选怎么构成"
    能在单测里正面验（M1 破坏验证第 ⑥ 条：那个全局量在 dev 和单测里是 `undefined`，
    候选写错了源码层一声不响，§2.4）。代价是必须有**一个**地方把真值喂进去——就是这儿。
    所以这一行是"只有打包用例能证明对不对"的那一行，§5.1c 待本机执行第 ② 项盯着它。
  */
  const dictService = createDictService({ resourcesPath: process.resourcesPath })

  const dbError = { code: 'UNKNOWN' as const, message: '数据库尚未初始化' }

  const view = (db: Db): LlmSettingsView => llm.view(db)

  /*
    词典查询。**不碰数据库、不碰 LLM、不联网**，所以：
    · 没配 key 照样完整可用（§5.5 的硬要求，有用例正面钉着）；
    · 连 `getDb()` 都不检查 —— 词典和用户数据库没有任何关系（§5.2）。
    查不到返回 `step: null` 而**不是** error：§5.3a 定了那是正常的下一步，不是错误态。
  */
  ipcMain.handle('dict:lookup', (_e, term: string): DictLookupResponse => {
    try {
      return { ok: true, result: dictService.lookup(term) }
    } catch (e) {
      // 查词典不该让整张卡片失败（和 DictionarySource 那条规矩一样）
      const message = e instanceof Error ? e.message : '查词典失败。'
      return { ok: false, error: { code: 'UNKNOWN', message } }
    }
  })

  /** 词典在不在、版本、条数。给自检栏和设置页（§5.6） */
  ipcMain.handle('dict:status', (): DictStatus => dictService.status())

  /*
    ✅ 在线真人发音的三条通道（`dict:audio` / `dict:onlineAudio:get` / `:set`）
    **v2.1-M7-5e 删掉了**（ADR-8）：dictionaryapi.dev 给的录音地址在它服务器上是 404，
    开关开着也只会退回系统朗读。发音现在只有渲染进程的 `speechSynthesis` 一条路，
    不经过 IPC、不联网。库里旧的 `dict.onlineAudio` 键留着、没人再读（TDD §11）。
  */

  /*
    「关于我」（v2.1-M4-4，§7.2）。两条**新**通道，不塞进 settings:get / save：
    那两条的返回形状有设置页和一整组查词 E2E 压着（同跟读 / 复习设置各走各的理由）。

    ⚠️ 解词那条路**不经过这里**：explain 的 deps 在主进程里直接 `readAboutMe(db)`，
    所以 `lookup:ai:start` 的入参一个字段都没加。这两条只给设置页用。
  */
  ipcMain.handle('lookup:aboutMe:get', (): string => {
    const db = getDb()
    return db ? readAboutMe(db) : ''
  })

  /** 返回实际存下的值（清理之后的），设置页拿它回填 */
  ipcMain.handle('lookup:aboutMe:set', (_e, text: unknown): string => {
    const db = getDb()
    if (!db) throw new Error('数据库不可用，「关于我」没有保存。')
    return writeAboutMe(db, text)
  })

  ipcMain.handle('settings:get', (): SettingsResponse => {
    const db = getDb()
    if (!db) return { ok: false, error: dbError }
    return { ok: true, settings: view(db) }
  })

  ipcMain.handle('settings:save', (_e, input: LlmSettingsInput): SettingsResponse => {
    const db = getDb()
    if (!db) return { ok: false, error: dbError }

    try {
      writeLlmSettings(db, {
        provider: input.provider,
        baseUrl: input.baseUrl,
        model: input.model,
      })
      // undefined 表示"这次不动 key"——设置页重新打开时输入框是空的，
      // 不区分的话，改个模型名就会把已存的 key 清掉。
      if (input.apiKey !== undefined) llm.writeKey(db, input.apiKey)

      return { ok: true, settings: view(db) }
    } catch (e) {
      // 钥匙串没放行时 writeKey 会抛，这条要如实告诉用户
      const message = e instanceof Error ? e.message : '保存设置失败。'
      return { ok: false, error: { code: 'UNKNOWN', message } }
    }
  })

  /**
   * 界面已经说明过「系统接下来会问一次登录密码」、用户点了继续。
   * 只记在主进程这次运行的内存里；这一下本身**不碰钥匙串**。
   */
  ipcMain.handle('keychain:consent', (): void => llm.consent())

  /** 设置页的「测试连接」：用最小的一次真实调用确认配置是通的 */
  ipcMain.handle('settings:probe', async (): Promise<ProbeResponse> => {
    const db = getDb()
    if (!db) return { ok: false, error: dbError }

    try {
      const provider = llm.provider(db)
      const text = await provider.complete({
        system: '只输出一个 JSON 对象：{"ok":true}。不要任何额外文字。',
        user: 'ping',
        maxTokens: 64,
      })
      if (!text.trim()) throw new LlmError('LLM_BAD_OUTPUT', '供应商返回了空内容。')
      return { ok: true, model: provider.model }
    } catch (e) {
      if (e instanceof LlmError) return { ok: false, error: e.toAppError() }
      return { ok: false, error: { code: 'UNKNOWN', message: '测试连接失败。' } }
    }
  })

  ipcMain.handle('vocab:save', (_e, card: LookupCard): VocabResponse => {
    const db = getDb()
    if (!db) return { ok: false, error: dbError }
    /*
      ⚠️ 词典要传进去（v2.1-M3-5）：`search_text` 里的**中文释义**是它查的。
      不传的表现是"刚收藏的词按中文搜不到"——而按英文搜得到，
      所以界面上看起来像搜索功能好着（§6.8）。
    */
    return { ok: true, entry: saveVocab(db, card, Date.now(), dictService) }
  })

  ipcMain.handle('vocab:list', (): VocabEntry[] => {
    const db = getDb()
    return db ? listVocab(db) : []
  })

  ipcMain.handle('vocab:remove', (_e, id: number): { ok: boolean } => {
    const db = getDb()
    if (db) removeVocab(db, id)
    return { ok: db !== null }
  })

  /*
    把 dictService 交出去（v2.1-M3-3）。

    流式解词的**词形折叠**要问同一本词典（`DictService extends LemmaResolver`），
    而上面那行 `createDictService({ resourcesPath: process.resourcesPath })` 是
    **全工程唯一**读 resourcesPath 的地方，不能为了解词再开一个口子——
    各开一个的话就有两条路径候选逻辑，而其中一条只有打包版才走得到（§2.4）。
    所以这里返回实例，由 index.ts 转交给 registerExplainIpc。
  */
  return { dictService }
}
