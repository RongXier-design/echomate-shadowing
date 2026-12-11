import { ipcMain } from 'electron'
import { GUIDE_VIDEO_ID } from '@shared/starter-videos'
import type { Db } from '../services/db'
import { readOnboardingDone, readReplaySample, writeOnboardingDone, writeReplaySample } from '../services/settings'
import { removeVideos } from '../services/videos'

type Env = Record<string, string | undefined>

/**
 * 这个库是不是已经被人用过了：有引导示例之外的视频，或者生词本里有东西。
 *
 * 引导是这一版才有的，老库里自然没有"走完了"那一行——但已经攒了视频和生词的人
 * 不是新手，升级后不该再被带着"听一句、说一句"，更不该替他联网去开示例视频。
 *
 * 示例视频本身不算：引导第 1 屏一出现就在后台把它放进库了，没走完就退出的人
 * 下次启动还要接着看引导。学习时长也不算，理由相同（上手引导里播的那几句会计时）。
 */
function hasPriorUse(db: Db): boolean {
  const video = db.prepare('SELECT 1 FROM videos WHERE video_id <> ? LIMIT 1').get(GUIDE_VIDEO_ID)
  if (video) return true
  return db.prepare('SELECT 1 FROM vocab_items LIMIT 1').get() !== undefined
}

/**
 * 这次启动要不要出首次启动引导。
 *
 * `SHADOW_ONBOARDED=1` 是测试用的缝：端到端用例默认都设它，四百多条用例
 * 不必每条先点掉引导。引导自己的用例不设它，走的就是库里那一行。
 * 库没起来时不出引导——那时候应用本身就不正常，不该再盖一层介绍上去。
 *
 * 老库升级上来（见 hasPriorUse）当作已经走完，并且**就地记下**：
 * 之后他把视频和生词都删光，也不会突然冒出一段新手引导。
 */
export function onboardingPending(db: Db | null, env: Env = process.env, now: number = Date.now()): boolean {
  if (env.SHADOW_ONBOARDED === '1') return false
  if (db === null || readOnboardingDone(db)) return false
  if (hasPriorUse(db)) {
    writeOnboardingDone(db, now)
    return false
  }
  return true
}

/**
 * 从菜单重看引导的半路关了窗口或退出了应用：示例视频是那一趟才进库的，替渲染层把它拿掉。
 *
 * 重看是渲染层内存里的一段流程，正常结束时它自己收拾；半路窗口没了，那段内存跟着没了，
 * 示例视频就会一直留在「最近练过」里。所以开始时在库里记一行，每次开窗口先看一眼。
 * 引导里的录音只在内存里（store/recording.ts 的 sandbox），这里不用管。
 */
export function cleanUpInterruptedReplay(db: Db | null, root: string): void {
  if (db === null || !readReplaySample(db)) return
  removeVideos(db, root, [GUIDE_VIDEO_ID])
  writeReplaySample(db, false)
}

/**
 * 首次启动引导在主进程这一侧的通道：记下"走完了"；重看时记下 / 抹掉"示例视频是这一趟加的"。
 * 麦克风被拒时的「打开系统设置」和跟读控制里的是同一个按钮，通道在 ipc/extras.ts。
 */
export function registerOnboardingIpc(getDb: () => Db | null): void {
  ipcMain.handle('onboarding:complete', (): void => {
    const db = getDb()
    if (db) writeOnboardingDone(db, Date.now())
  })
  ipcMain.handle('onboarding:replay-sample', (_e, added: unknown): void => {
    const db = getDb()
    if (db) writeReplaySample(db, added === true)
  })
}
