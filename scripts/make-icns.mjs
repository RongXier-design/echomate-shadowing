#!/usr/bin/env node
/**
 * 从 `build/icon.png` 生成 `build/icon.icns`（v2-M6 第 5 步，BACKLOG #7）。
 *
 * **为什么要有这个脚本，而不是让 electron-builder 直接吃那张 PNG**：
 * 它确实能自动转，但转出来的 icns 里包含哪些尺寸不受我们控制、也随版本变。
 * 自己生成则是定死的十张（16/32/128/256/512 及各自 @2x），
 * 而且有一条打包用例按这个清单去核对。
 *
 * **为什么不是一行命令写在文档里**：派生物最怕"怎么来的"只活在某个人的记忆里。
 * 和 `fetch-ytdlp.mjs` 同一个道理——写成脚本，谁都能重跑。
 *
 * ⚠️ 源图要求（规格见 TDD §8C）：1024×1024、8-bit RGBA 带真透明通道、
 * 图形落在居中的 824×824 安全区内（四周各 100px 透明）。
 * 不留边距的话，图标在 Dock 里会比旁边所有应用都大一圈。
 *
 * ⚠️ `build/icon.icns` **要入库**：别的机器打包时没有它就会静默退回
 * Electron 默认图标——不报错，只是图标不对。
 *
 * 2026-12-14 起 build/icon.png 本身也是派生物：由 build/icon.svg 经 `npm run icon:png` 渲染出来
 * （见 scripts/make-icon-png.mjs）。所以换图标改的是 svg，不是直接换这张 png。
 *
 * 用法：npm run icon:icns
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const SRC = join(ROOT, 'build', 'icon.png')
const OUT = join(ROOT, 'build', 'icon.icns')

/** iconutil 认的那十张。名字必须一字不差，否则它会拒绝整个 iconset */
const SIZES = [
  ['icon_16x16.png', 16],
  ['icon_16x16@2x.png', 32],
  ['icon_32x32.png', 32],
  ['icon_32x32@2x.png', 64],
  ['icon_128x128.png', 128],
  ['icon_128x128@2x.png', 256],
  ['icon_256x256.png', 256],
  ['icon_256x256@2x.png', 512],
  ['icon_512x512.png', 512],
  ['icon_512x512@2x.png', 1024],
]

if (!existsSync(SRC)) {
  console.error(`找不到源图 ${SRC}\n先把 1024×1024 的 PNG 放到 build/icon.png（规格见本文件头）。`)
  process.exit(1)
}

// 源图不对的话，后面十张全是错的，所以先验一遍再动手
const info = execFileSync('sips', ['-g', 'pixelWidth', '-g', 'pixelHeight', '-g', 'hasAlpha', SRC], {
  encoding: 'utf8',
})
const read = (k) => info.match(new RegExp(`${k}:\\s*(\\S+)`))?.[1]
if (read('pixelWidth') !== '1024' || read('pixelHeight') !== '1024') {
  console.error(`源图必须是 1024×1024，现在是 ${read('pixelWidth')}×${read('pixelHeight')}`)
  process.exit(1)
}
if (read('hasAlpha') !== 'yes') {
  console.error('源图没有透明通道。底板之外必须是真透明，不能是白色方块。')
  process.exit(1)
}

const work = mkdtempSync(join(tmpdir(), 'rami-iconset-'))
const iconset = join(work, 'icon.iconset')
try {
  execFileSync('mkdir', ['-p', iconset])
  for (const [name, px] of SIZES) {
    execFileSync('sips', ['-z', String(px), String(px), SRC, '--out', join(iconset, name)], {
      stdio: 'ignore',
    })
  }
  execFileSync('iconutil', ['-c', 'icns', iconset, '-o', OUT])
} finally {
  rmSync(work, { recursive: true, force: true })
}

console.log(`✓ ${OUT}（${(statSync(OUT).size / 1024).toFixed(1)} KB，${SIZES.length} 张）`)
