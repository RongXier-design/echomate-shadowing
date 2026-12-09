#!/usr/bin/env node
/**
 * 取得**随安装包分发**的那份 yt-dlp（文件夹版），放到 resources/bin/yt-dlp_macos/。
 *
 * v2.1.1 起 yt-dlp 重新打进安装包（理由见 electron-builder.yml 里 extraResources 那段），
 * 所以这个脚本不再只是"开发期方便"，它产出的东西会原样进到用户手里。于是和运行时
 * 那份下载（electron/main/services/ytdlp-provision.ts）守同样的规矩：
 *
 *   · 先从 `latest/download` 的重定向里解析出 tag，zip 和校验和都从**同一个 tag** 取
 *     （两次请求之间上游发了新版的话，`latest` 会给出"新 zip + 旧校验和"）；
 *   · 按 `SHA2-256SUMS` 校验，**校验过了才解压**；
 *   · 用系统自带的 `/usr/bin/ditto -x -k` 解：它保留可执行位和 Python.framework 里的
 *     符号链接，这两样丢了任何一个，解出来的 yt-dlp 都跑不起来；
 *   · 解到暂存目录、确认可执行文件在，才换到正式位置——失败不会留下半份。
 *
 * tag 写进 `resources/bin/yt-dlp_macos/.tag`。应用靠它比较"包里这份"和"后来下载的那份"
 * 谁新（见 ytdlp.ts 的 readYtDlpTag），打包前的检查也靠它确认这一步真的跑过。
 *
 * 不再产出单文件的 `resources/bin/yt-dlp`（每次启动 6～22 秒的那种）；旧的顺手删掉，
 * 免得开发期的候选顺序里还捡到它。
 *
 * YouTube 时不时改版让旧的 yt-dlp 抓不到字幕：**发版前重跑一次**，让包里带的是当时最新的。
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const BIN_DIR = join(ROOT, 'resources', 'bin')
const DEST = join(BIN_DIR, 'yt-dlp_macos')
const RELEASES = 'https://github.com/yt-dlp/yt-dlp/releases'
// macOS 文件夹版（onedir）。资产名是硬编码的，上游改名会 404
const ASSET = 'yt-dlp_macos.zip'
const SUMS = 'SHA2-256SUMS'

function fail(message) {
  console.error(`fetch:ytdlp 失败：${message}`)
  process.exit(1)
}

// 1. 解析 tag：只看第一跳的 Location
const latest = await fetch(`${RELEASES}/latest/download/${ASSET}`, { redirect: 'manual' })
const tag = latest.headers.get('location')?.match(/\/releases\/download\/([^/]+)\//)?.[1]
// tag 来自响应头，当不可信输入校验（同 ytdlp-provision.ts 的 resolveTag）
if (!tag || !/^\w[\w.-]*$/.test(tag) || tag.includes('..')) {
  fail(`没能从 GitHub 的重定向里认出版本号（HTTP ${latest.status}）。可能是上游改了资产名 ${ASSET}。`)
}
console.log(`最新版本：${tag}`)

// 2. 校验和
const sumsRes = await fetch(`${RELEASES}/download/${tag}/${SUMS}`)
if (!sumsRes.ok) fail(`取 ${SUMS} 失败：HTTP ${sumsRes.status}`)
const expected = (await sumsRes.text())
  .split('\n')
  .map((line) => line.trim().match(/^([0-9a-f]{64})\s+(\S+)$/i))
  .find((m) => m && m[2] === ASSET)?.[1]
  .toLowerCase()
if (!expected) fail(`${SUMS} 里没有 ${ASSET} 这一行，没法校验`)

// 3. 下载并校验
const url = `${RELEASES}/download/${tag}/${ASSET}`
console.log(`下载 ${url} ...`)
const res = await fetch(url)
if (!res.ok) fail(`下载失败：HTTP ${res.status}`)
const zip = Buffer.from(await res.arrayBuffer())
const actual = createHash('sha256').update(zip).digest('hex')
if (actual !== expected) {
  fail(`校验不过，已丢弃。期望 ${expected.slice(0, 12)}…，实际 ${actual.slice(0, 12)}…`)
}
console.log(`sha256 校验通过（${(zip.length / 1e6).toFixed(1)} MB）`)

// 4. 解到暂存目录，确认过了再换上去
mkdirSync(BIN_DIR, { recursive: true })
const zipTmp = join(BIN_DIR, `${ASSET}.part`)
const staging = `${DEST}.part`
rmSync(staging, { recursive: true, force: true })
try {
  writeFileSync(zipTmp, zip)
  execFileSync('/usr/bin/ditto', ['-x', '-k', zipTmp, staging])
  if (!existsSync(join(staging, 'yt-dlp_macos'))) {
    fail('压缩包解开后没有 yt-dlp_macos，可能是上游改了包里的结构')
  }
  writeFileSync(join(staging, '.tag'), `${tag}\n`)
  rmSync(DEST, { recursive: true, force: true })
  renameSync(staging, DEST)
} finally {
  rmSync(zipTmp, { force: true })
  rmSync(staging, { recursive: true, force: true })
}
// 旧脚本产出的单文件版
rmSync(join(BIN_DIR, 'yt-dlp'), { force: true })

console.log(`已解到 ${DEST}（版本 ${tag}）`)
console.log('用 node scripts/doctor.mjs 确认它跑得起来。')
