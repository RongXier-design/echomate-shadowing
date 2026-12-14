/**
 * `npm run dist` 打完 dmg 后删掉 dist 里那份未压缩的 Rami.app（2026-12-14，Xixi 要求）。
 *
 * **为什么要删**：electron-builder 打 dmg 时会顺带在 `dist/mac-arm64/` 留一份 `Rami.app`
 * （dmg 就是拿它做的）。Mac 的聚焦搜索和启动台会把电脑上所有 .app 都收录进来，
 * 于是搜「Rami」出来两个——一个是装在「应用程序」里的，一个是项目里这份。两个同名、
 * 同一个 appId、用同一份数据，点错了也看不出来，同时开着还会一起读写同一个库。
 *
 * **只在 `npm run dist`（打 dmg）之后删**，`npm run dist:dir` 不删：打包版测试
 * （`playwright.packaged.config.ts`）和 `scripts/run-packaged.mjs` 要直接用这份 .app，
 * 它们走的是 `dist:dir`，每次自己重新生成。
 *
 * **dmg 不在就不删**：打包半路失败时留着现场好排查；正常打完 dmg 一定在。
 */
import { existsSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'

export interface CleanResult {
  /** 删掉的 `dist/mac*` 目录 */
  removed: string[]
  /** 没删的原因；删了就是 undefined */
  skipped?: string
}

export function cleanUnpackedApps(dist: string): CleanResult {
  if (!existsSync(dist)) return { removed: [], skipped: `${dist} 不存在` }
  const names = readdirSync(dist)
  if (!names.some((n) => n.endsWith('.dmg'))) {
    return { removed: [], skipped: `${dist} 里没有 dmg（打包可能没成功），保留现场不删` }
  }
  const removed: string[] = []
  // electron-builder 的 mac 产物目录：mac/（x64）、mac-arm64/、mac-universal/
  for (const n of names.filter((n) => /^mac(-[a-z0-9]+)?$/.test(n))) {
    const dir = join(dist, n)
    rmSync(dir, { recursive: true, force: true })
    removed.push(dir)
  }
  return { removed }
}
