/**
 * 打包前确认 `resources/bin/yt-dlp_macos/` 真的在（electron-builder 的 beforePack 钩子）。
 *
 * `resources/bin` 不进版本库（124MB 的二进制），要靠 `npm run fetch:ytdlp` 取。
 * 而 extraResources 的 `from` 目录不存在时 electron-builder **不报错**，照常打出一个
 * 没带 yt-dlp 的包——这个包能启动，只是每个用户第一次抓字幕都要先下载 54MB，
 * 正是 v2.1.1 要消掉的那件事。所以在这里拦住。
 *
 * 挂在 electron-builder.yml 的 `beforePack` 上而不是 npm script 里：
 * 直接跑 `npx electron-builder` 的人也绕不过去。
 */
import { accessSync, constants, existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const DIR = join(ROOT, 'resources', 'bin', 'yt-dlp_macos')

/** 有问题返回一句说明，没问题返回 null。拆出来是为了单测能直接调 */
export function ytDlpBundleProblem(dir = DIR) {
  const exe = join(dir, 'yt-dlp_macos')
  if (!existsSync(exe)) return `${exe} 不存在`
  try {
    accessSync(exe, constants.X_OK)
  } catch {
    return `${exe} 没有执行权限`
  }
  const tagFile = join(dir, '.tag')
  if (!existsSync(tagFile) || !/^\w[\w.-]*$/.test(readFileSync(tagFile, 'utf8').trim())) {
    return `${tagFile} 不存在或内容不像版本号（应用靠它判断包里这份和后来下载的那份谁新）`
  }
  return null
}

export default function beforePack() {
  const problem = ytDlpBundleProblem()
  if (!problem) return
  throw new Error(
    `没法打包：要随包带的 yt-dlp 没准备好 —— ${problem}。\n` +
      '先跑一次 `npm run fetch:ytdlp`（从 yt-dlp 的 GitHub 发布页下载约 54 MB，校验后解到 ' +
      'resources/bin/yt-dlp_macos/），再重新打包。',
  )
}
