#!/usr/bin/env node
/**
 * `npm run dist` 的收尾（package.json 的 postdist）：dmg 打好后删掉 dist 里那份未压缩的 Rami.app，
 * 免得聚焦搜索里出现两个 Rami。为什么、什么时候不删，见 scripts/dist-clean.ts。
 */
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { cleanUnpackedApps } from './dist-clean.ts'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const { removed, skipped } = cleanUnpackedApps(join(ROOT, 'dist'))
if (skipped) console.log(`· 没删 dist 里的 .app：${skipped}`)
for (const d of removed) console.log(`✓ 删掉了 ${d}（dmg 已打好；要直接用 .app 跑测试请 npm run dist:dir）`)
