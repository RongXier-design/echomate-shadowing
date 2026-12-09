import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  bundledBinDir,
  findYtDlpPath,
  isNewerTag,
  parseVideoId,
  readYtDlpTag,
  ytDlpCandidates,
} from '../../electron/main/services/ytdlp'
// @ts-expect-error 构建脚本是纯 .mjs，没有类型声明
import { ytDlpBundleProblem } from '../../scripts/check-ytdlp-bundle.mjs'

/**
 * 开发期那份二进制（`npm run fetch:ytdlp` 下下来的文件夹版）。
 * **在不在都算正常**：它不随仓库带，打包时才必须有（scripts/check-ytdlp-bundle.mjs）。
 */
const DEV_BIN = join(process.cwd(), 'resources', 'bin', 'yt-dlp_macos', 'yt-dlp_macos')

// parseVideoId 的完整用例在 youtube.test.ts；这里只确认主进程侧的再导出没断。
describe('ytdlp 服务', () => {
  it('仍然导出 parseVideoId 给主进程用', () => {
    expect(parseVideoId('https://youtu.be/UF8uR6Z6KLc')).toBe('UF8uR6Z6KLc')
  })

  /**
   * ⚠️ **只在开发期那份二进制真的在的时候才断言**（2026-11-07，Xixi 在新 MacBook 上发现）。
   *
   * yt-dlp 不随仓库带：`resources/bin/yt-dlp_macos/` 是
   * `npm run fetch:ytdlp` 下下来的，**新机器上没有它是正常状态**——
   * 这条用例原来在那种机器上会红，而红的是环境、不是产品。
   * 一条经常因为环境红的用例，下一次真的坏了也不会有人当回事。
   *
   * ⚠️⚠️ **跳过的判据只有一个：那个文件不存在。**
   * "存在但候选顺序错了""存在但跑不起来"一律照旧变红——
   * 判据写宽成"找不到 / 探测失败就跳过"的话，这条用例就再也不会红了，
   * 而它正是用来钉住"开发期那个候选还在"的（候选表那条在下面，不依赖文件在不在）。
   *
   * ⚠️ 也**不许**为了让它变绿就去自动下载（Xixi 2026-11-07 定）：
   * 跑测试顺手发一个 54MB 的网络请求，违背红线 ②（离线测试）。
   */
  it('在仓库内找得到开发期那份二进制（没有就跳过）', (ctx) => {
    if (!existsSync(DEV_BIN)) {
      // 默认 reporter 不印 skip 的原因，所以这里自己说一声
      console.warn(
        `[跳过]「在仓库内找得到开发期那份二进制」：${DEV_BIN} 不在。` +
          `这是正常状态，要它的话跑 npm run fetch:ytdlp。`,
      )
      ctx.skip(`${DEV_BIN} 不在（新机器没跑过 npm run fetch:ytdlp）`)
      return
    }

    const p = findYtDlpPath()
    expect(p).not.toBeNull()
    expect(existsSync(p as string)).toBe(true)
  })

  /**
   * v2.1-M1 §4.1：**找不到时返回 null，不抛**。
   *
   * 这条不是在测一个 null。throw 的语义是"装坏了"，而"还没下载"是
   * 正常的首次状态——照旧抛的话，用户第一次贴链接看到的会是一条技术报错，
   * 而上层也没法分辨"该去下载"和"真的坏了"。
   */
  it('一个候选都不存在时给 null，不抛', () => {
    // cwd 换成一个没有 resources/bin 的目录，否则仓库里那份永远会被捡到
    expect(
      findYtDlpPath('/nonexistent-bin-dir', { YTDLP_PATH: '/nonexistent/yt-dlp' }, '/nonexistent'),
    ).toBeNull()
  })

  it('没传包里那份的目录时（开发期）：YTDLP_PATH → userData 的文件夹版 → 旧的单文件版 → 开发期 resources/bin', () => {
    const candidates = ytDlpCandidates('/tmp/fake-user-data/bin', { YTDLP_PATH: '/x/yt-dlp' })
    expect(candidates).toEqual([
      '/x/yt-dlp',
      // 文件夹版排在旧的单文件版前面：两份都在时用快的那份
      '/tmp/fake-user-data/bin/yt-dlp_macos/yt-dlp_macos',
      '/tmp/fake-user-data/bin/yt-dlp',
      // fetch:ytdlp 现在产出文件夹版；最后一条是旧脚本留下的单文件
      join(process.cwd(), 'resources', 'bin', 'yt-dlp_macos', 'yt-dlp_macos'),
      join(process.cwd(), 'resources', 'bin', 'yt-dlp'),
    ])
  })

  it('没传 binDir 时就少那几个候选，而不是拼出一个空路径', () => {
    expect(ytDlpCandidates(undefined, {})).toEqual([
      join(process.cwd(), 'resources', 'bin', 'yt-dlp_macos', 'yt-dlp_macos'),
      join(process.cwd(), 'resources', 'bin', 'yt-dlp'),
    ])
  })

  /**
   * ⚠️ 包里那份的目录是**传进来的**，不在函数里读 `process.resourcesPath`：
   * 那个全局量在单测里指向 Electron 自己的目录。不传就不该出现任何 Resources 路径。
   */
  it('不传包里那份的目录就没有那个候选（不偷读 process.resourcesPath）', () => {
    const candidates = ytDlpCandidates('/tmp/fake-user-data/bin', {}, '/nonexistent')
    expect(candidates.some((c) => c.includes('Resources'))).toBe(false)
  })

  it('包里那份的目录是 <resourcesPath>/bin，和 electron-builder.yml 的 to: 是一对', () => {
    expect(bundledBinDir('/Applications/EchoMate.app/Contents/Resources')).toBe(
      '/Applications/EchoMate.app/Contents/Resources/bin',
    )
  })
})

describe('两份文件夹版：userData 里下载的 vs 安装包里带的', () => {
  let user: string
  let bundled: string
  const NOWHERE = '/nonexistent-cwd'
  const exe = (binDir: string) => join(binDir, 'yt-dlp_macos', 'yt-dlp_macos')

  function seed(binDir: string, tag?: string): void {
    mkdirSync(join(binDir, 'yt-dlp_macos'), { recursive: true })
    writeFileSync(exe(binDir), '#!/bin/sh\n')
    chmodSync(exe(binDir), 0o755)
    if (tag !== undefined) writeFileSync(join(binDir, 'yt-dlp_macos', '.tag'), tag)
  }

  beforeEach(() => {
    user = mkdtempSync(join(tmpdir(), 'ytdlp-user-'))
    bundled = mkdtempSync(join(tmpdir(), 'ytdlp-bundled-'))
  })
  afterEach(() => {
    rmSync(user, { recursive: true, force: true })
    rmSync(bundled, { recursive: true, force: true })
  })

  const find = (env = {}) => findYtDlpPath(user, env, NOWHERE, bundled)

  it('只有包里那份：用它（全新安装）', () => {
    seed(bundled, '2026.12.06')
    expect(find()).toBe(exe(bundled))
  })

  it('只有 userData 那份（开发期没有包里那份）：用它', () => {
    seed(user, '2026.12.06')
    expect(find()).toBe(exe(user))
  })

  it('userData 那份更新（后台更新过）：用 userData 的', () => {
    seed(bundled, '2026.12.06')
    seed(user, '2026.12.20\n')
    expect(find()).toBe(exe(user))
  })

  /** 应用升级之后就是这样：包里换了新的，userData 里躺着一份上次更新下来的旧版 */
  it('包里那份更新（应用升级了）：用包里的，不被 userData 里的旧版压着', () => {
    seed(bundled, '2026.12.20')
    seed(user, '2026.12.06')
    expect(find()).toBe(exe(bundled))
  })

  it('一样新：用包里的（它在应用签名里封着）', () => {
    seed(bundled, '2026.12.06')
    seed(user, '2026.12.06')
    expect(find()).toBe(exe(bundled))
  })

  it('userData 那份没有 tag 文件：算最旧，用包里的', () => {
    seed(bundled, '2026.12.06')
    seed(user)
    expect(find()).toBe(exe(bundled))
  })

  it('两份都没有 tag 文件：用包里的', () => {
    seed(bundled)
    seed(user)
    expect(find()).toBe(exe(bundled))
  })

  it('YTDLP_PATH 永远排最前', () => {
    seed(bundled, '2026.12.06')
    const override = exe(user)
    seed(user)
    expect(findYtDlpPath('/nonexistent', { YTDLP_PATH: override }, NOWHERE, bundled)).toBe(override)
  })

  it('文件夹版排在旧的单文件版前面，哪怕文件夹版是包里那份', () => {
    seed(bundled, '2026.12.06')
    writeFileSync(join(user, 'yt-dlp'), '#!/bin/sh\n')
    expect(find()).toBe(exe(bundled))
  })

  it('tag 按字符串比：补零的日期，同一天的第二次发版带后缀', () => {
    expect(isNewerTag('2026.12.06', '2026.12.05')).toBe(true)
    expect(isNewerTag('2026.12.06', '2026.09.30')).toBe(true)
    expect(isNewerTag('2027.01.01', '2026.12.31')).toBe(true)
    expect(isNewerTag('2026.12.06.1', '2026.12.06')).toBe(true)
    expect(isNewerTag('2026.12.06', '2026.12.06')).toBe(false)
    // 没有 tag（空串）比什么都旧
    expect(isNewerTag('2026.12.06', '')).toBe(true)
    expect(isNewerTag('', '2026.12.06')).toBe(false)
  })

  it('tag 文件：去掉空白；不存在或内容不像版本号都当没有', () => {
    seed(user, '  2026.12.06\n')
    expect(readYtDlpTag(user)).toBe('2026.12.06')
    expect(readYtDlpTag(bundled)).toBe('')
    seed(bundled, '../../etc/passwd')
    expect(readYtDlpTag(bundled)).toBe('')
  })

  /** 打包前的检查（electron-builder 的 beforePack 钩子）：缺了要说得出缺什么 */
  it('打包前检查：可执行文件和 tag 都在才放行', () => {
    expect(ytDlpBundleProblem(join(bundled, 'yt-dlp_macos'))).toMatch(/不存在/)
    seed(bundled)
    expect(ytDlpBundleProblem(join(bundled, 'yt-dlp_macos'))).toMatch(/\.tag/)
    seed(bundled, '2026.12.06')
    expect(ytDlpBundleProblem(join(bundled, 'yt-dlp_macos'))).toBeNull()
    chmodSync(exe(bundled), 0o644)
    expect(ytDlpBundleProblem(join(bundled, 'yt-dlp_macos'))).toMatch(/执行权限/)
  })
})
