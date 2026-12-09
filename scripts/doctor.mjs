#!/usr/bin/env node
/**
 * 环境自检：一眼看出"现在能验证到哪一层"。
 * 硬性缺失 → 退出码 1；可选能力缺失 → 只警告（对应的验证会自动 skip）。
 */
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(import.meta.url)

const results = []
const record = (level, name, ok, detail) => {
  results.push({ level, name, ok, detail })
}

async function check(level, name, fn) {
  try {
    record(level, name, true, (await fn()) ?? 'ok')
  } catch (e) {
    record(level, name, false, e instanceof Error ? e.message : String(e))
  }
}

async function reachable(url, timeoutMs = 8000) {
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), timeoutMs)
  try {
    const res = await fetch(url, { signal: ac.signal, redirect: 'follow' })
    return `HTTP ${res.status}`
  } finally {
    clearTimeout(timer)
  }
}

// ---- 必需：没有这些就没法做任何验证 ----

await check('required', 'Node.js', () => {
  const major = Number(process.versions.node.split('.')[0])
  if (major < 20) throw new Error(`需要 Node >= 20，当前 ${process.versions.node}`)
  return `v${process.versions.node}`
})

await check('required', '依赖已安装', () => {
  if (!existsSync(join(ROOT, 'node_modules'))) throw new Error('缺 node_modules，先跑 npm install')
  return 'node_modules 就绪'
})

await check('required', 'Electron', async () => {
  const bin = require('electron')
  if (typeof bin !== 'string' || !existsSync(bin)) throw new Error('Electron 二进制未下载')
  const { stdout } = await execFileAsync(bin, ['--version'], { timeout: 20_000 })
  return stdout.trim()
})

await check('required', 'better-sqlite3 (原生模块 ABI)', () => {
  const Database = require('better-sqlite3')
  const db = new Database(':memory:')
  db.exec('CREATE TABLE t (a)')
  db.close()
  return '可加载并建表'
})

await check('required', 'yt-dlp 二进制', async () => {
  // 文件夹版：随包分发的就是这一份（见 scripts/fetch-ytdlp.mjs）
  const bin = join(ROOT, 'resources', 'bin', 'yt-dlp_macos', 'yt-dlp_macos')
  if (!existsSync(bin)) throw new Error('缺 resources/bin/yt-dlp_macos，跑 npm run fetch:ytdlp')
  // 刚解出来的第一次运行要被系统扫一遍，实测最长 24 秒
  const { stdout } = await execFileAsync(bin, ['--version'], { timeout: 120_000 })
  return stdout.trim()
})

await check('required', 'Playwright', async () => {
  const { version } = require('@playwright/test/package.json')
  return `v${version}（Electron 驱动无需下载浏览器）`
})

// ---- 可选：缺了只是某几层验证跑不动 ----

await check('optional', '构建产物 out/', () => {
  if (!existsSync(join(ROOT, 'out', 'main', 'index.js'))) {
    throw new Error('尚未构建，E2E 前会自动 npm run build')
  }
  return '已构建'
})

await check('optional', '网络 · YouTube', () => reachable('https://www.youtube.com'))

await check('optional', '网络 · 词典 API', () =>
  reachable('https://api.dictionaryapi.dev/api/v2/entries/en/hello'),
)

await check('optional', '网络 · Anthropic API', () => reachable('https://api.anthropic.com/v1/models'))

await check('optional', 'BYOK LLM 配置（查词用）', () => {
  const key = ['SHADOW_LLM_API_KEY', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY'].find(
    (k) => process.env[k],
  )
  if (!key) {
    throw new Error('没有 key：设 SHADOW_LLM_API_KEY（或 ANTHROPIC_API_KEY / OPENAI_API_KEY）')
  }

  const provider = process.env.SHADOW_LLM_PROVIDER ?? 'openai-compatible'
  const model = process.env.SHADOW_LLM_MODEL
  if (!model) {
    // key 有了但没模型名，createLlmProvider 会直接报 NO_LLM_KEY，
    // 那时的错误出现在查词那一步，离这里很远。提前说清楚。
    throw new Error(`有 ${key}，但没设 SHADOW_LLM_MODEL——@live 与 smoke 仍会 skip`)
  }
  return `${provider} · ${model} · key 来自 ${key}`
})

await check('optional', '设置页已存的 key（safeStorage）', () => {
  // 只看文件在不在，不去解密——解密要起 Electron，而且 key 绝不该进这个脚本
  const f = join(
    process.env.HOME ?? '',
    'Library/Application Support/youtube-shadow-reading/llm-key.bin',
  )
  if (!existsSync(f)) throw new Error('应用里没保存过 key（用环境变量也行）')
  return '已保存（密文）'
})

// ---- 输出 ----

const pad = (s, n) => s + ' '.repeat(Math.max(0, n - [...s].reduce((w, c) => w + (c.charCodeAt(0) > 255 ? 2 : 1), 0)))

console.log('\n环境自检 — EchoMate\n')
for (const group of ['required', 'optional']) {
  const rows = results.filter((r) => r.level === group)
  console.log(group === 'required' ? '必需能力' : '可选能力（缺失只会 skip 对应验证）')
  for (const r of rows) {
    const mark = r.ok ? '\x1b[32m✓\x1b[0m' : group === 'required' ? '\x1b[31m✗\x1b[0m' : '\x1b[33m!\x1b[0m'
    console.log(`  ${mark} ${pad(r.name, 34)} ${r.detail}`)
  }
  console.log('')
}

const blockers = results.filter((r) => r.level === 'required' && !r.ok)
if (blockers.length > 0) {
  console.error(`有 ${blockers.length} 项必需能力缺失，验证链路跑不通。\n`)
  process.exit(1)
}
console.log('必需能力齐备：npm run verify 可以跑完整验证。\n')
