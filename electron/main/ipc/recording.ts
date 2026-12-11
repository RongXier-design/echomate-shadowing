import { ipcMain } from 'electron'
import type { RecordingEntry, RecordingSaveResponse, RecordingUsage } from '@shared/types'
import type { Db } from '../services/db'
import {
  clearRecordings,
  effectiveMaxBytes,
  getRecording,
  listRecordings,
  newRecordPass,
  recordingUsage,
  removeRecording,
  saveRecording,
} from '../services/recordings'
import { readRecordConfig } from '../services/settings'

/**
 * 跟读录音的 IPC（v2-M4 §6.4 的五条）。**只接线**：
 * "库没起来回什么"、"坏入参怎么办"、"路径安不安全"全在 services/recordings.ts 里，
 * 那样它们能在 node 里直接测（这一层要 electron 才跑得起来）。
 *
 * 五条**都是新增**，`shadow:*` 一个字没动——录音的两个**配置**（开关、上限）
 * 反过来挂在已有的 `shadow:getConfig/setConfig` 上（和 mask 一样），
 * 因为设置页本来就要一次取回整份跟读配置。这里这五条管的是**数据**，
 * 和配置是两件事：数据按视频、按句子走，而且带着几十 KB 的音频。
 *
 * 五条都**只读写本地文件和库，一次网络都不打**。
 *
 * ⚠️ 上限（§6.7）的判定**不在这一层**，在 service 里：那样"正好越线的那一句
 * 保留、下一句开始拒绝"这条规则有单测压着（第 6 步）。这一层只负责把
 * 当前上限读出来交给它——时钟和配置的出处只有这一处，service 全程不认识它们。
 *
 * 「清理」走的是已有的 `recording:clear`（删除全部），**不新开通道**：
 * §6.7 的「清理」就是"删除全部录音"，只是入口从设置页换成了提示条。
 * 另开一条的话，两条路会各自演化，而它们必须删得一模一样
 * （少删一个孤儿文件，占用就降不到上限以下，清理完还是不给录）。
 */
export function registerRecordingIpc(getDb: () => Db | null, userDataDir: string): void {
  /**
   * 当前上限。**每次调用都重读**，不缓存：用户在设置页改小档位之后
   * 下一句就得按新上限判（§6.7 最后一条"改小上限立刻生效"）。
   * 缓存一份的话，"改小了但还在录"要等到重开应用才对。
   *
   * `effectiveMaxBytes` 那一道是**只有主进程读**的测试缝
   * （`SHADOW_RECORD_MAX_BYTES`，见 services 那边的注释）。
   */
  const maxBytes = (): number => {
    const db = getDb()
    // 库没起来时按默认上限走。给 0（不限）会让"库坏了"顺手变成"随便存"
    const gear = db ? readRecordConfig(db).maxBytes : 0
    return effectiveMaxBytes(gear, process.env.SHADOW_RECORD_MAX_BYTES)
  }

  /**
   * "越线那一句让它录完"的放行记号（§6.7）。**进程级、不落库**：
   * 它说的是本次运行里哪一句正在录，重启就该没有——
   * 否则"重开一下又能多录一句"，上限形同虚设。
   */
  const pass = newRecordPass()

  ipcMain.handle(
    'recording:save',
    (_e, input: unknown): RecordingSaveResponse =>
      saveRecording(getDb(), userDataDir, input, Date.now(), maxBytes(), pass),
  )

  /**
   * 取一句录音的字节。
   *
   * 返回 `Uint8Array`，渲染进程自己包成 Blob 再 `URL.createObjectURL`——
   * 不在这里返回路径或 `file://` URL：那会让渲染进程拿到一个真实文件路径
   * （和 contextIsolation 的立场相反），而且 CSP 的 `media-src 'self' blob:`
   * 本来就只放行 blob。
   */
  ipcMain.handle('recording:get', (_e, videoId: unknown, unitIndex: unknown): Uint8Array | null =>
    getRecording(getDb(), userDataDir, videoId, unitIndex),
  )

  ipcMain.handle('recording:list', (_e, videoId: unknown): RecordingEntry[] =>
    listRecordings(getDb(), videoId),
  )

  /**
   * 删除全部录音。返回删掉的条数 + 删完之后的占用。
   *
   * 占用一起带回来，界面不用再发一轮"那现在多少了"——
   * 和 `study:add` 带回今天快照是同一个理由（§5.4）。
   */
  ipcMain.handle('recording:clear', (): { removed: number; usage: RecordingUsage } => {
    const removed = clearRecordings(getDb(), userDataDir)
    return { removed, usage: recordingUsage(getDb(), maxBytes()) }
  })

  /**
   * 删掉一句录音（「重录」，§6.3）。返回删完之后的占用，界面不用再问一遍。
   *
   * ⚠️ 第六条通道，TDD §10 原先只列了五条——理由见 services 那边的注释。
   */
  ipcMain.handle(
    'recording:remove',
    (_e, videoId: unknown, unitIndex: unknown): { removed: boolean; usage: RecordingUsage } => {
      const removed = removeRecording(getDb(), userDataDir, videoId, unitIndex)
      return { removed, usage: recordingUsage(getDb(), maxBytes()) }
    },
  )

  ipcMain.handle('recording:usage', (): RecordingUsage => recordingUsage(getDb(), maxBytes()))
}
