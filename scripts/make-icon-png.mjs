#!/usr/bin/env node
/**
 * 从 `build/icon.svg` 渲染出 `build/icon.png`（2026-12-14，换成 Rami 的 R 标志时加的）。
 *
 * 换图标的完整流程：改 build/icon.svg → npm run icon:png → npm run icon:icns → 重新打包。
 * 三个文件（svg / png / icns）都入库：svg 是源头，png 和 icns 是派生物，
 * 但打包只认 icns，没有它会静默退回 Electron 默认图标。
 *
 * 渲染借用 Electron（见 scripts/render-icon-svg.cjs 的说明）。
 */
import { execFileSync } from 'node:child_process'
import { statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import electronPath from 'electron'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const SVG = join(ROOT, 'build', 'icon.svg')
const OUT = join(ROOT, 'build', 'icon.png')

try {
  execFileSync(electronPath, [join(ROOT, 'scripts', 'render-icon-svg.cjs'), SVG, OUT], {
    stdio: ['ignore', 'ignore', 'inherit'],
  })
} catch {
  console.error('✗ 渲染失败（原因见上一行）')
  process.exit(1)
}
console.log(`✓ ${OUT}（${(statSync(OUT).size / 1024).toFixed(1)} KB）`)
