import { createHash } from 'node:crypto'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createYtDlpProvisioner,
  GithubYtDlpProvisioner,
  prewarmYtDlp,
  SUMS_ASSET,
  UPDATE_CHECK_INTERVAL_MS,
  UPDATE_CHECK_STAMP,
  YTDLP_ASSET,
  YtDlpProvisionError,
} from '../../electron/main/services/ytdlp-provision'
import { NetworkBlockedError } from '../../electron/main/services/no-network'

/**
 * yt-dlp 的下载与后台更新（单测那一层）。
 *
 * v2.1.1 起安装包里带着一份 yt-dlp，下载主要用来在后台换新版；一份都没有时（开发期）
 * 仍然是"首次下载"。**失败路径全在这里验**，打包层只验几种有代表性的。
 * 理由是打包层造不出这些失败：真实网络的 404 和断流没法按需制造，
 * 而这里拿一个假 fetch 就能精确地复现每一种。
 *
 * ⚠️ 每条用例都要换 `cwd`。仓库里 `resources/bin/yt-dlp` 真的存在，
 * 用默认 cwd 的话 `ensure()` 一上来就捡到它、根本不会走下载——
 * 那样这整个文件会全绿而什么都没验到。
 */

/** 冒充下载回来的 yt-dlp：一个真能跑、会打印版本号的脚本 */
const FAKE_BINARY = '#!/bin/sh\necho 2026.10.26\n'
const FAKE_SHA = createHash('sha256').update(FAKE_BINARY).digest('hex')
const BASE = 'https://example.invalid/yt-dlp/releases'
const TAG = '2026.10.26'

let home: string
let cwd: string
/** 冒充安装包里的 `Contents/Resources/bin`。默认是空的，要"包里带着一份"时用 seedBundled */
let bundled: string

/**
 * 装好之后可执行文件在哪：文件夹版落在 `<binDir>/yt-dlp_macos/yt-dlp_macos`。
 * （为什么从单文件换成文件夹版，见 electron/main/services/ytdlp.ts 开头。）
 */
const BIN = () => join(home, 'yt-dlp_macos', 'yt-dlp_macos')
/** 2.1.0 及以前留下的单文件版 */
const LEGACY = () => join(home, 'yt-dlp')

const BUNDLED_BIN = () => join(bundled, 'yt-dlp_macos', 'yt-dlp_macos')
const STAMP = () => join(home, UPDATE_CHECK_STAMP)

function seedDir(binDir: string, content: string, tag?: string): void {
  const dir = join(binDir, 'yt-dlp_macos')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'yt-dlp_macos'), content)
  chmodSync(join(dir, 'yt-dlp_macos'), 0o755)
  if (tag !== undefined) writeFileSync(join(dir, '.tag'), `${tag}\n`)
}

/** 预先放一份"已经下载到 userData 的"文件夹版。不给 tag = 没有 tag 文件 */
function seed(content: string, tag?: string): void {
  seedDir(home, content, tag)
}

/** 预先放一份"安装包里带的"文件夹版 */
function seedBundled(tag?: string, content = FAKE_BINARY): void {
  seedDir(bundled, content, tag)
}

/**
 * 解压的替身。单测里服务器回的不是真的 zip，而是那个假脚本本身——
 * 这里把它原样放成"解压出来的可执行文件"。真的 `ditto` 解压由打包层用例盯着。
 */
async function fakeExtract(zipPath: string, destDir: string): Promise<void> {
  mkdirSync(destDir, { recursive: true })
  copyFileSync(zipPath, join(destDir, 'yt-dlp_macos'))
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'ytdlp-home-'))
  // 一个确定没有 resources/bin 的 cwd
  cwd = mkdtempSync(join(tmpdir(), 'ytdlp-cwd-'))
  bundled = mkdtempSync(join(tmpdir(), 'ytdlp-bundled-'))
})
afterEach(() => {
  rmSync(home, { recursive: true, force: true })
  rmSync(cwd, { recursive: true, force: true })
  rmSync(bundled, { recursive: true, force: true })
})

interface ServerOptions {
  /** 不给 Location（或给一个认不出 tag 的）——模拟上游改了资产名 */
  badRedirect?: boolean
  /** Location 里塞一个想拐走请求的 tag */
  evilTag?: string
  binStatus?: number
  sumsStatus?: number
  /** 写一个错的校验和 */
  wrongSum?: boolean
  /** SUMS 里根本没有 yt-dlp_macos 那一行 */
  missingSumLine?: boolean
  /** Content-Length 说一个数、真实只给一半 —— 断流 */
  truncate?: boolean
  /** 完全不给 Content-Length */
  noLength?: boolean
  /** 前 n 次调用先抛网络错，之后才正常 —— 模拟抖动 */
  failFirst?: number
  body?: string
  /** `latest` 重定向到哪个 tag。默认 {@link TAG} */
  tag?: string
}

/** 假 GitHub。整条下载流程除了"真网络"以外的每一步都真跑 */
function fakeFetch(opts: ServerOptions = {}) {
  let thrown = 0
  const calls: string[] = []
  const impl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input)
    calls.push(url)
    if (opts.failFirst && thrown < opts.failFirst) {
      thrown += 1
      // fetch 自己的失败一律长这样
      throw new TypeError('fetch failed')
    }
    if (init?.redirect === 'manual') {
      const tag = opts.evilTag ?? opts.tag ?? TAG
      return new Response(null, {
        status: opts.badRedirect ? 404 : 302,
        headers: opts.badRedirect
          ? {}
          : { location: `https://example.invalid/yt-dlp/releases/download/${tag}/${YTDLP_ASSET}` },
      })
    }
    if (url.endsWith(SUMS_ASSET)) {
      if (opts.sumsStatus && opts.sumsStatus !== 200) {
        return new Response('nope', { status: opts.sumsStatus })
      }
      const sum = opts.wrongSum ? 'f'.repeat(64) : FAKE_SHA
      const name = opts.missingSumLine ? 'yt-dlp_linux' : YTDLP_ASSET
      return new Response(`${'a'.repeat(64)}  yt-dlp.exe\n${sum}  ${name}\n`, { status: 200 })
    }
    if (opts.binStatus && opts.binStatus !== 200) {
      return new Response('nope', { status: opts.binStatus })
    }
    const body = opts.body ?? FAKE_BINARY
    const headers: Record<string, string> = {}
    if (!opts.noLength) {
      headers['content-length'] = String(opts.truncate ? body.length * 2 : body.length)
    }
    return new Response(body, { status: 200, headers })
  }
  return { impl: impl as unknown as typeof globalThis.fetch, calls }
}

function make(opts: ServerOptions = {}, onProgress?: (p: unknown) => void) {
  const { impl, calls } = fakeFetch(opts)
  const p = new GithubYtDlpProvisioner({
    binDir: home,
    baseUrl: BASE,
    fetchImpl: impl, extract: fakeExtract,
    env: {},
    cwd,
    // 默认是个空目录：和"开发期没有包里那份"等价，原有用例不受影响
    bundledDir: bundled,
    onProgress: onProgress as never,
  })
  return { p, calls }
}

/** 临时文件有没有残留。失败路径每一条都要查这个 */
function leftovers(): string[] {
  if (!existsSync(home)) return []
  return readdirSync(home).filter((f) => f.includes('.part'))
}

describe('yt-dlp 首次下载：成功那条路', () => {
  it('解析 tag → 校验 sha256 → 原子落地 → chmod → --version 自检', async () => {
    const { p, calls } = make()
    const path = await p.ensure()

    expect(path).toBe(BIN())
    expect(readFileSync(path, 'utf8')).toBe(FAKE_BINARY)
    // 可执行位：下完不 chmod 的话，下一步 execFile 会 EACCES
    expect(statSync(path).mode & 0o111).not.toBe(0)
    expect(leftovers()).toEqual([])
    expect(p.status()).toMatchObject({ state: 'ready', path })

    /*
      ⚠️ 这条断言是整个"tag 竞态"修复的核心：
      二进制和 SUMS **必须来自同一个 tag**。两次都走 latest/download 的话，
      中间发了新版本就是"新二进制 + 旧校验和"，校验必然不过。
    */
    expect(calls[0]).toBe(`${BASE}/latest/download/${YTDLP_ASSET}`)
    expect(calls.slice(1)).toEqual([
      `${BASE}/download/${TAG}/${SUMS_ASSET}`,
      `${BASE}/download/${TAG}/${YTDLP_ASSET}`,
    ])
  })

  it('已经在位时一个请求都不发', async () => {
    seed(FAKE_BINARY)
    const { p, calls } = make()
    await p.ensure()
    expect(calls).toEqual([])
  })

  it('force 时照旧重下 —— 「更新 yt-dlp」走这条（#10a）', async () => {
    seed('old')
    const { p, calls } = make()
    await p.ensure({ force: true })
    expect(calls.length).toBe(3)
    expect(readFileSync(BIN(), 'utf8')).toBe(FAKE_BINARY)
  })

  /**
   * ⚠️ 单飞只在**同一个实例**上成立——所以 index.ts 里 provisioner 只造一个，
   * 同时交给 captions source 和 IPC 层（§4.3）。各造一个的话，
   * "抓字幕"和"自检栏点下载"会同时下两份 37MB，而且都往同一个目标改名。
   */
  it('并发调两次只下载一次', async () => {
    const { p, calls } = make()
    const [a, b] = await Promise.all([p.ensure(), p.ensure()])
    expect(a).toBe(b)
    expect(calls.length).toBe(3)
  })

  it('下载中 status 报 downloading，不报 missing', async () => {
    const { p } = make()
    const pending = p.ensure()
    expect(p.status()).toMatchObject({ state: 'downloading', path: null })
    await pending
    expect(p.status().state).toBe('ready')
  })
})

describe('yt-dlp 首次下载：进度', () => {
  type Push = { receivedBytes: number; totalBytes: number | null } | null

  it('有 Content-Length 时如实给出总数', async () => {
    const seen: Push[] = []
    const { p } = make({}, (x) => seen.push(x as Push))
    await p.ensure()
    // 最后一条是"结束"那个 null，倒数第二条才是最后一次进度
    expect(seen.filter((x): x is NonNullable<Push> => x !== null).at(-1)).toEqual({
      receivedBytes: FAKE_BINARY.length,
      totalBytes: FAKE_BINARY.length,
    })
  })

  /**
   * ⚠️ 没有 Content-Length 时 `totalBytes` **必须是 null**，不能凑一个数。
   * 凑出来的百分比会卡在某个值上不动，看起来像死了——比没有百分比更糟（§4.4）。
   */
  it('没有 Content-Length 时 totalBytes 是 null，不编一个数', async () => {
    const seen: Push[] = []
    const { p } = make({ noLength: true }, (x) => seen.push(x as Push))
    await p.ensure()
    const progress = seen.filter((x): x is NonNullable<Push> => x !== null)
    expect(progress.length).toBeGreaterThan(0)
    expect(progress.every((s) => s.totalBytes === null)).toBe(true)
  })

  /**
   * ⚠️ **结束时必须推一个 `null`**，成功失败都推。
   *
   * 这条是补写的：第一版这个通道只能说"下了多少字节"、说不了"结束了"，
   * 于是界面上那条「下载中…」永远挂着——**自检栏的「检查」按钮再也不出现**，
   * 用户只能重开应用。抓住它的是打包用例 ④（2026-10-28），
   * 而这一层本来就该抓住：少的是一个终止信号，不是什么只有真机才有的东西。
   */
  it('下载结束时推一个 null，成功和失败都推', async () => {
    const ok: Push[] = []
    const { p } = make({}, (x) => ok.push(x as Push))
    await p.ensure()
    expect(ok.at(-1), '成功结束时没推 null —— 界面会永远停在「下载中…」').toBeNull()

    const bad: Push[] = []
    const { p: q } = make({ wrongSum: true }, (x) => bad.push(x as Push))
    // ⚠️ 要 force：上面那次已经把二进制写进同一个 home 了，
    // 不 force 的话它直接命中、根本不会走下载（这条用例第一版就是这么假绿的）
    await expect(q.ensure({ force: true })).rejects.toBeTruthy()
    expect(bad.at(-1), '失败时也要推 null，否则失败之后界面还在转').toBeNull()
  })

  /** 结束的 null 之后 status 要回到真话，不能还说 downloading */
  it('结束之后 status 不再说 downloading', async () => {
    const { p } = make()
    await p.ensure()
    expect(p.status().state).toBe('ready')
  })
})

describe('yt-dlp 首次下载：失败路径（§4.2 的三种 + 取消）', () => {
  it('二进制 404 → YTDLP_DOWNLOAD，提示里带上试过的 URL', async () => {
    const { p } = make({ binStatus: 404 })
    await expect(p.ensure()).rejects.toMatchObject({ code: 'YTDLP_DOWNLOAD' })
    // 资产名是硬编码的字符串，上游改名就 404。不说 URL 的话这种错无从下手
    await expect(p.ensure()).rejects.toThrow(YTDLP_ASSET)
    expect(leftovers()).toEqual([])
  })

  it('取校验和失败 → YTDLP_DOWNLOAD', async () => {
    const { p } = make({ sumsStatus: 500 })
    await expect(p.ensure()).rejects.toMatchObject({ code: 'YTDLP_DOWNLOAD' })
  })

  it('校验不过 → YTDLP_CHECKSUM，而且文件不留、原有状态不变', async () => {
    seed('the-old-one')
    const { p } = make({ wrongSum: true })
    await expect(p.ensure({ force: true })).rejects.toMatchObject({ code: 'YTDLP_CHECKSUM' })
    expect(leftovers()).toEqual([])
    // 改名是最后一步，所以失败时原有那份一个字节都没动
    expect(readFileSync(BIN(), 'utf8')).toBe('the-old-one')
  })

  it('SUMS 里没有这个文件名那一行 → YTDLP_CHECKSUM，不硬着头皮装上', async () => {
    const { p } = make({ missingSumLine: true })
    await expect(p.ensure()).rejects.toMatchObject({ code: 'YTDLP_CHECKSUM' })
    expect(existsSync(BIN())).toBe(false)
  })

  it('认不出 tag → YTDLP_DOWNLOAD，并且指出可能是资产改名了', async () => {
    const { p } = make({ badRedirect: true })
    await expect(p.ensure()).rejects.toMatchObject({ code: 'YTDLP_DOWNLOAD' })
    await expect(p.ensure()).rejects.toThrow(YTDLP_ASSET)
  })

  /**
   * ⚠️ tag 来自**响应头**，是不可信输入。
   * 最终 URL 的主机名永远来自我们自己的 baseUrl 常量，所以攻击面只剩路径——
   * tag 里塞 `../..` 能把请求拐到同主机的别处去。
   */
  it('tag 里有路径穿越的字符时直接拒绝，不拿它拼 URL', async () => {
    const { p, calls } = make({ evilTag: '../../../etc' })
    await expect(p.ensure()).rejects.toMatchObject({ code: 'YTDLP_DOWNLOAD' })
    // 只发了探 tag 那一次，没拿着坏 tag 去发第二个请求
    expect(calls.length).toBe(1)
  })

  it('下完跑不起来 → 删掉，并且说清是"跑不起来"而不是"下载失败"', async () => {
    // 一个下得对、但不是可执行程序的东西（比如代理返回的一页 HTML）
    const body = '<html>blocked</html>'
    const { p } = make({ body, wrongSum: false })
    // 让校验和对上，这样失败点就一定落在 --version 自检上
    const sha = createHash('sha256').update(body).digest('hex')
    const impl = (async (input: string | URL, init?: RequestInit) => {
      const url = String(input)
      if (init?.redirect === 'manual') {
        return new Response(null, {
          status: 302,
          headers: { location: `${BASE}/download/${TAG}/${YTDLP_ASSET}` },
        })
      }
      if (url.endsWith(SUMS_ASSET)) return new Response(`${sha}  ${YTDLP_ASSET}\n`, { status: 200 })
      return new Response(body, { status: 200, headers: { 'content-length': String(body.length) } })
    }) as unknown as typeof globalThis.fetch
    const q = new GithubYtDlpProvisioner({ binDir: home, baseUrl: BASE, fetchImpl: impl, extract: fakeExtract, env: {}, cwd })
    await expect(q.ensure()).rejects.toThrow(/跑不起来/)
    expect(existsSync(BIN())).toBe(false)
    void p
  })

  /**
   * 取消要在**下载途中**，所以这里的假 fetch 给一个"发了一块就停住、
   * 等 abort 才出错"的流——否则假 fetch 瞬间就下完了，cancel() 永远来不及。
   */
  it('下载途中取消：不留临时文件，也没留下半个二进制', async () => {
    let signalSeen: AbortSignal | undefined
    const impl = (async (input: string | URL, init?: RequestInit) => {
      if (init?.redirect === 'manual') {
        return new Response(null, {
          status: 302,
          headers: { location: `${BASE}/download/${TAG}/${YTDLP_ASSET}` },
        })
      }
      if (String(input).endsWith(SUMS_ASSET)) {
        return new Response(`${FAKE_SHA}  ${YTDLP_ASSET}\n`, { status: 200 })
      }
      signalSeen = init?.signal ?? undefined
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new TextEncoder().encode('#!/bin/sh\n'))
          init?.signal?.addEventListener('abort', () => {
            c.error(Object.assign(new Error('aborted'), { name: 'AbortError' }))
          })
          // 刻意不 close()：流停在这里，等取消
        },
      })
      return new Response(body, { status: 200, headers: { 'content-length': '999' } })
    }) as unknown as typeof globalThis.fetch

    const p = new GithubYtDlpProvisioner({ binDir: home, baseUrl: BASE, fetchImpl: impl, extract: fakeExtract, env: {}, cwd })
    const pending = p.ensure()
    // 等它真的开始读流再取消
    await vi.waitFor(() => expect(signalSeen).toBeDefined())
    p.cancel()

    await expect(pending).rejects.toBeTruthy()
    expect(leftovers()).toEqual([])
    expect(existsSync(BIN())).toBe(false)
  })
})

describe('yt-dlp 首次下载：重试策略（§4.2 —— 只重试抖动）', () => {
  /**
   * 37MB 的下载中途断一次很常见，尤其 Xixi 这台机器访问部分外网不稳定。
   * 所以**抖动要自动重试一次**，不能让用户自己点。
   */
  it('断流 / 连接失败自动重试一次就成功', async () => {
    const { p, calls } = make({ failFirst: 1 })
    await expect(p.ensure()).resolves.toContain('yt-dlp')
    // 第一次探 tag 抛了，重试一次成功 → 比正常路径多一个请求
    expect(calls.length).toBe(4)
  })

  it('说好的长度和真收到的不一致也算抖动，自动重试', async () => {
    let attempt = 0
    const impl = (async (input: string | URL, init?: RequestInit) => {
      const url = String(input)
      if (init?.redirect === 'manual') {
        return new Response(null, {
          status: 302,
          headers: { location: `${BASE}/download/${TAG}/${YTDLP_ASSET}` },
        })
      }
      if (url.endsWith(SUMS_ASSET)) {
        return new Response(`${FAKE_SHA}  ${YTDLP_ASSET}\n`, { status: 200 })
      }
      attempt += 1
      // 第一次只给一半，并且 Content-Length 说的是全长 —— 典型的中途断流
      const body = attempt === 1 ? FAKE_BINARY.slice(0, 5) : FAKE_BINARY
      return new Response(body, {
        status: 200,
        headers: { 'content-length': String(FAKE_BINARY.length) },
      })
    }) as unknown as typeof globalThis.fetch

    const p = new GithubYtDlpProvisioner({ binDir: home, baseUrl: BASE, fetchImpl: impl, extract: fakeExtract, env: {}, cwd })
    await expect(p.ensure()).resolves.toBeTruthy()
    expect(attempt).toBe(2)
    expect(readFileSync(BIN(), 'utf8')).toBe(FAKE_BINARY)
  })

  /**
   * ⚠️ **超时按"卡住多久"算，不按"总共多久"算。**
   *
   * 37MB 在慢网上下十分钟是正常的，总时长当超时只会在网慢的时候误杀。
   * 真正该放弃的是"一个字节都不来了"——没有这个判断的话，界面会永远停在
   * 某个进度上，用户除了强退没别的办法。
   *
   * 卡住算**抖动**，所以它会自动重试一次；两次都卡住才报错。
   */
  it('一个字节都不来时放弃、重试一次，两次都卡住才报错', async () => {
    let attempts = 0
    const impl = (async (input: string | URL, init?: RequestInit) => {
      if (init?.redirect === 'manual') {
        return new Response(null, {
          status: 302,
          headers: { location: `${BASE}/download/${TAG}/${YTDLP_ASSET}` },
        })
      }
      if (String(input).endsWith(SUMS_ASSET)) {
        return new Response(`${FAKE_SHA}  ${YTDLP_ASSET}\n`, { status: 200 })
      }
      attempts += 1
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          // 发一块就不动了。真实世界里就是"连接挂着、对面不回"
          c.enqueue(new TextEncoder().encode('#!'))
          init?.signal?.addEventListener('abort', () => {
            c.error(Object.assign(new Error('aborted'), { name: 'AbortError' }))
          })
        },
      })
      return new Response(body, { status: 200, headers: { 'content-length': '999' } })
    }) as unknown as typeof globalThis.fetch

    const p = new GithubYtDlpProvisioner({
      binDir: home,
      baseUrl: BASE,
      fetchImpl: impl, extract: fakeExtract,
      env: {},
      cwd,
      // 真等 60 秒没人会跑这条用例。这个旋钮本身也是实测之后要调的那个值
      stallTimeoutMs: 80,
    })

    await expect(p.ensure()).rejects.toMatchObject({ code: 'YTDLP_NETWORK' })
    expect(attempts, '卡住属于抖动，应该自动重试一次').toBe(2)
    // 提示里要说"已经替你重试过了"，否则用户以为点一下「重试」就好
    await expect(
      new GithubYtDlpProvisioner({
        binDir: home,
        baseUrl: BASE,
        fetchImpl: impl, extract: fakeExtract,
        env: {},
        cwd,
        stallTimeoutMs: 80,
      }).ensure(),
    ).rejects.toThrow(/已自动重试一次/)
    expect(leftovers()).toEqual([])
  })

  /**
   * ⚠️ **校验不过不自动重试**（2026-10-28 定）。
   *
   * 竞态已经被"先解析 tag"那一步消掉了，剩下的原因（代理篡改、磁盘写坏）
   * 重试只是把同一个错误再做一遍，还让人以为在正常工作。
   */
  it('校验不过不重试 —— 请求次数就是一轮', async () => {
    const { p, calls } = make({ wrongSum: true })
    await expect(p.ensure()).rejects.toMatchObject({ code: 'YTDLP_CHECKSUM' })
    expect(calls.length).toBe(3)
  })

  it('HTTP 错也不重试 —— 资产改名了，重试解决不了', async () => {
    const { p, calls } = make({ binStatus: 404 })
    await expect(p.ensure()).rejects.toMatchObject({ code: 'YTDLP_DOWNLOAD' })
    expect(calls.length).toBe(3)
  })
})

describe('网络闸（no-network.ts）', () => {
  /**
   * ⚠️ 闸开着时 provisioner **不在构造时抛**，而是 ensure() 时才抛。
   *
   * 别的真实出口都是一构造就抛，这里刻意不一样：provisioner 是在 IPC 注册时
   * 造出来的，构造就抛会让所有离线测试里的应用在启动阶段崩掉——
   * 而"没有 yt-dlp 时应用照常启动"恰好是 M1 要验的事。
   */
  it('闸开着：构造不抛、status 照常工作、ensure 才抛', async () => {
    const p = createYtDlpProvisioner(home, { SHADOW_NO_NETWORK: '1' })
    // 报现状不需要网络，所以闸开着它也必须答得出来（打包版第一次启动靠的就是它）。
    // 这里跑在仓库里，所以答案会是开发期那份 —— 不断言具体是哪个，只断言它不抛
    expect(() => p.status()).not.toThrow()
    expect(['ready', 'missing']).toContain(p.status().state)
    // force = 一定要下载，这才是闸要拦的事（不 force 时仓库里那份可能在，见下一条）
    await expect(p.ensure({ force: true })).rejects.toThrow(NetworkBlockedError)
  })

  /**
   * 闸拦的是**下载**，不是"用已经有的那份"。包里带着 yt-dlp 之后，离线测试里的打包版
   * 一启动就是 ready；这时 ensure 还抛"网络被拦"就是在说瞎话。
   */
  it('闸开着但包里带着一份：ensure 照常给出来，force 才抛', async () => {
    seedBundled(TAG)
    const p = createYtDlpProvisioner(home, { SHADOW_NO_NETWORK: '1' }, undefined, bundled)

    expect(p.status()).toEqual({ state: 'ready', path: BUNDLED_BIN() })
    await expect(p.ensure()).resolves.toBe(BUNDLED_BIN())
    await expect(p.ensure({ force: true })).rejects.toThrow(NetworkBlockedError)
  })

  /**
   * `SHADOW_YTDLP_BASE_URL` 指向本地 server 时**不是真实网络出口**
   * （和 SHADOW_FAKE_LLM 同一类旋钮），闸不该拦——打包用例 ④⑤ 全靠这一条。
   */
  it('有替身 base URL 时闸不拦', () => {
    const p = createYtDlpProvisioner(home, {
      SHADOW_NO_NETWORK: '1',
      SHADOW_YTDLP_BASE_URL: 'http://127.0.0.1:1/releases',
    })
    expect(p).toBeInstanceOf(GithubYtDlpProvisioner)
  })

  /** 空 binDir = "只认已经在位的那份"（smoke / seg:report 那条路），真要下载要响亮失败 */
  it('没配下载目录时说清楚，而不是抛一个 ENOENT 让人猜', async () => {
    const p = new GithubYtDlpProvisioner({ binDir: '', baseUrl: BASE, env: {}, cwd })
    await expect(p.ensure()).rejects.toThrow(/binDir/)
  })
})

describe('错误类型', () => {
  it('YtDlpProvisionError 带得动 AppErrorCode', () => {
    const e = new YtDlpProvisionError('YTDLP_CHECKSUM', 'x')
    expect(e.code).toBe('YTDLP_CHECKSUM')
    expect(e).toBeInstanceOf(Error)
  })
})

// vi 只为让 lint 知道 import 被用到了；本文件不需要 mock 任何模块
void vi

describe('旧的单文件版：自动换成文件夹版', () => {
  /**
   * 2.1.0 及以前下载的是单文件版，每次启动约 22 秒。已经装了它的用户不会再走
   * "第一次下载"那条路——不在 ensure() 里主动换，这次修复对老用户等于没发生。
   */
  it('只有旧的单文件版时：这一次先用旧的，后台换成文件夹版，下一次用新的', async () => {
    writeFileSync(LEGACY(), FAKE_BINARY)
    chmodSync(LEGACY(), 0o755)
    const { p, calls } = make()

    // 不让正在等字幕的人为"以后会快"多等一次下载
    await expect(p.ensure()).resolves.toBe(LEGACY())
    await p.whenIdle()

    expect(calls.length).toBe(3)
    await expect(p.ensure()).resolves.toBe(BIN())
    expect(existsSync(LEGACY())).toBe(false)
    expect(leftovers()).toEqual([])
  })

  /**
   * ⚠️ 换不成就接着用旧的。没网时老用户原本是能抓字幕的（只是慢），
   * 不能因为"想升级"反而把他们挡在外面。
   */
  it('后台换的时候失败了就一直用旧的那份，而且这次运行里不再重试', async () => {
    writeFileSync(LEGACY(), FAKE_BINARY)
    chmodSync(LEGACY(), 0o755)
    const { p, calls } = make({ binStatus: 404 })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    await expect(p.ensure()).resolves.toBe(LEGACY())
    await p.whenIdle()
    const afterFirst = calls.length
    await expect(p.ensure()).resolves.toBe(LEGACY())
    await p.whenIdle()

    expect(calls.length).toBe(afterFirst)
    expect(existsSync(LEGACY())).toBe(true)
    expect(existsSync(BIN())).toBe(false)
    expect(leftovers()).toEqual([])
    warn.mockRestore()
  })

  it('两份都在时用文件夹版，一个请求都不发', async () => {
    writeFileSync(LEGACY(), FAKE_BINARY)
    seed(FAKE_BINARY)
    const { p, calls } = make()

    await expect(p.ensure()).resolves.toBe(BIN())
    expect(calls).toEqual([])
  })

  it('压缩包解开后没有可执行文件 → YTDLP_DOWNLOAD，不留残骸', async () => {
    const { impl } = fakeFetch()
    const p = new GithubYtDlpProvisioner({
      binDir: home,
      baseUrl: BASE,
      fetchImpl: impl,
      extract: async (_zip, dest) => {
        mkdirSync(dest, { recursive: true })
      },
      env: {},
      cwd,
    })

    await expect(p.ensure()).rejects.toMatchObject({ code: 'YTDLP_DOWNLOAD' })
    expect(existsSync(BIN())).toBe(false)
    expect(leftovers()).toEqual([])
  })
})

describe('安装包里带着一份（v2.1.1）', () => {
  /**
   * 这条是把 yt-dlp 打回包里的全部意义：**第一次使用不依赖下载**。
   * 少了它，ensure 里哪天又加回"userData 里没有就下载"，三层测试都看不出来——
   * 应用照常能用，只是每个新用户又要等一次 54MB。
   */
  it('userData 里什么都没有时 ensure 立刻给出包里那份，一个请求都不发', async () => {
    seedBundled(TAG)
    const { p, calls } = make()

    expect(p.status()).toEqual({ state: 'ready', path: BUNDLED_BIN() })
    await expect(p.ensure()).resolves.toBe(BUNDLED_BIN())
    await p.whenIdle()

    expect(calls).toEqual([])
    expect(existsSync(BIN())).toBe(false)
  })

  it('有文件夹版可用时，2.1.0 留下的单文件版被清掉，而且不为它联网', async () => {
    seedBundled(TAG)
    writeFileSync(LEGACY(), FAKE_BINARY)
    chmodSync(LEGACY(), 0o755)
    const { p, calls } = make()

    await expect(p.ensure()).resolves.toBe(BUNDLED_BIN())
    await vi.waitFor(() => expect(existsSync(LEGACY())).toBe(false))
    expect(calls).toEqual([])
  })

  it('force（手动更新）下到 userData，写上 tag；之后用的是新下的那份', async () => {
    seedBundled('2026.01.01')
    const { p } = make()

    await expect(p.ensure({ force: true })).resolves.toBe(BIN())
    expect(readFileSync(join(home, 'yt-dlp_macos', '.tag'), 'utf8').trim()).toBe(TAG)
    await expect(p.ensure()).resolves.toBe(BIN())
    // 包里那份一个字节都没动：它在应用的签名里封着，运行时不许改
    expect(readFileSync(BUNDLED_BIN(), 'utf8')).toBe(FAKE_BINARY)
  })

  it('force 失败时照旧能用包里那份', async () => {
    seedBundled(TAG)
    const { p } = make({ wrongSum: true })

    await expect(p.ensure({ force: true })).rejects.toMatchObject({ code: 'YTDLP_CHECKSUM' })
    await expect(p.ensure()).resolves.toBe(BUNDLED_BIN())
    expect(leftovers()).toEqual([])
  })
})

describe('后台更新：到期才检查（7 天）', () => {
  const NOW = Date.UTC(2026, 11, 9)
  const DAY = 24 * 60 * 60 * 1000
  const stampAt = (t: number) => writeFileSync(STAMP(), `${t}\n`)
  const readStamp = () => Number(readFileSync(STAMP(), 'utf8').trim())

  it('间隔是 7 天', () => {
    expect(UPDATE_CHECK_INTERVAL_MS).toBe(7 * DAY)
  })

  it('距离上次检查不到 7 天：一个请求都不发', async () => {
    seedBundled('2026.01.01')
    stampAt(NOW - 7 * DAY + 1)
    const { p, calls } = make({ tag: '2026.12.06' })

    await expect(p.checkForUpdate(NOW)).resolves.toBe('throttled')

    expect(calls).toEqual([])
    expect(existsSync(BIN())).toBe(false)
    // 没检查就不该动时间戳，否则会把下一次检查越推越后
    expect(readStamp()).toBe(NOW - 7 * DAY + 1)
  })

  it('满 7 天、已经是最新：只发一次解析 tag 的请求，不下载，记下这次检查', async () => {
    seedBundled(TAG)
    stampAt(NOW - 7 * DAY)
    const { p, calls } = make()

    await expect(p.checkForUpdate(NOW)).resolves.toBe('current')

    expect(calls).toHaveLength(1)
    expect(calls[0]).toContain('/latest/download/')
    expect(existsSync(BIN())).toBe(false)
    expect(readStamp()).toBe(NOW)
  })

  it('从来没检查过、有新版：下到 userData 并换用它，包里那份不动', async () => {
    seedBundled('2026.01.01')
    const { p, calls } = make({ tag: '2026.12.06' })

    await expect(p.checkForUpdate(NOW)).resolves.toBe('updated')

    // 解析 tag 一次（下载复用它，不再问第二遍）+ SUMS + zip
    expect(calls).toHaveLength(3)
    expect(calls.every((c) => !c.includes('/latest/') || c === calls[0])).toBe(true)
    expect(calls[1]).toContain('/download/2026.12.06/')
    expect(readFileSync(join(home, 'yt-dlp_macos', '.tag'), 'utf8').trim()).toBe('2026.12.06')
    await expect(p.ensure()).resolves.toBe(BIN())
    expect(existsSync(BUNDLED_BIN())).toBe(true)
    expect(existsSync(STAMP())).toBe(true)
    expect(leftovers()).toEqual([])

    // 刚检查过：紧接着再问就被节流掉
    await expect(p.checkForUpdate(readStamp() + 1000)).resolves.toBe('throttled')
    expect(calls).toHaveLength(3)
  })

  /**
   * "本机最好的那份"是两份里新的。只和包里那份比的话，更新过一次的用户
   * 每到期一次就会把同一个版本再下一遍。
   */
  it('和本机较新的那份比：userData 里已经是最新时不重复下载', async () => {
    seedBundled('2026.01.01')
    seed(FAKE_BINARY, '2026.12.06')
    const { p, calls } = make({ tag: '2026.12.06' })

    await expect(p.checkForUpdate(NOW)).resolves.toBe('current')
    expect(calls).toHaveLength(1)
  })

  it('后台更新不推进度，下载途中 status 照旧是 ready', async () => {
    seedBundled('2026.01.01')
    const seen: unknown[] = []
    const { p } = make({ tag: '2026.12.06' }, (x) => seen.push(x))

    const pending = p.checkForUpdate(NOW)
    // 让它走到下载那一步
    await vi.waitFor(() => expect(leftovers().length).toBeGreaterThan(0))
    expect(p.status()).toEqual({ state: 'ready', path: BUNDLED_BIN() })
    await expect(pending).resolves.toBe('updated')

    expect(seen).toEqual([])
  })

  /**
   * ⚠️ 失败**不记时间戳**：没网的那一次不该让更新平白晚七天。
   * 也不抛、不动现有的那份、不留残骸。
   */
  for (const [name, opts] of [
    ['问不到最新版本', { badRedirect: true }],
    ['连不上', { failFirst: 99 }],
    ['下载 404', { tag: '2026.12.06', binStatus: 404 }],
    ['校验不过', { tag: '2026.12.06', wrongSum: true }],
  ] as const) {
    it(`失败（${name}）：不抛、继续用现有的那份、下次还会再试`, async () => {
      seedBundled('2026.01.01')
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const { p } = make(opts)

      await expect(p.checkForUpdate(NOW)).resolves.toBe('failed')

      expect(existsSync(STAMP())).toBe(false)
      expect(existsSync(BIN())).toBe(false)
      expect(leftovers()).toEqual([])
      await expect(p.ensure()).resolves.toBe(BUNDLED_BIN())
      warn.mockRestore()
    })
  }

  it('时间戳在未来（改过系统时间）不算数，照常检查', async () => {
    seedBundled(TAG)
    stampAt(NOW + 30 * DAY)
    const { p, calls } = make()

    await expect(p.checkForUpdate(NOW)).resolves.toBe('current')
    expect(calls).toHaveLength(1)
  })

  /** 没有 tag 文件算最旧（见 ytdlp.ts 的 readYtDlpTag）：下一份带 tag 的回来 */
  it('本机那份没有 tag 文件：当成最旧，下载一份带 tag 的', async () => {
    seed(FAKE_BINARY)
    const { p } = make()

    await expect(p.checkForUpdate(NOW)).resolves.toBe('updated')
    expect(readFileSync(join(home, 'yt-dlp_macos', '.tag'), 'utf8').trim()).toBe(TAG)
  })

  it('一份文件夹版都没有时不归它管（那是 ensure 的事），一个请求都不发', async () => {
    const { p, calls } = make()
    await expect(p.checkForUpdate(NOW)).resolves.toBe('failed')
    expect(calls).toEqual([])
  })
})

describe('启动预热', () => {
  it('包里带着一份、还没到检查更新的时候：不联网', async () => {
    seedBundled(TAG)
    writeFileSync(STAMP(), `${Date.now()}\n`)
    const { p, calls } = make()

    await prewarmYtDlp(p, {})

    expect(calls).toEqual([])
    expect(existsSync(BIN())).toBe(false)
  })

  it('预热之后顺带检查更新：到期且有新版就换上', async () => {
    seedBundled('2026.01.01')
    const { p } = make({ tag: '2026.12.06' })

    await prewarmYtDlp(p, {})

    await expect(p.ensure()).resolves.toBe(BIN())
    expect(readFileSync(join(home, 'yt-dlp_macos', '.tag'), 'utf8').trim()).toBe('2026.12.06')
  })

  it('一份都没有（开发期）：下载下来，之后 ensure 不再联网', async () => {
    const { p, calls } = make()

    await prewarmYtDlp(p, {})

    expect(existsSync(BIN())).toBe(true)
    // 解析 tag + SUMS + zip。刚下到的就是最新版，紧接着的更新检查不该再问一遍
    expect(calls).toHaveLength(3)
    await p.ensure()
    expect(calls).toHaveLength(3)
  })

  it('失败不抛 —— 预热不是用户发起的，没网时什么都不说', async () => {
    const { p } = make({ binStatus: 404 })
    await expect(prewarmYtDlp(p, {})).resolves.toBeUndefined()
    expect(existsSync(BIN())).toBe(false)
  })

  it('更新检查失败也不抛', async () => {
    seedBundled('2026.01.01')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { p } = make({ failFirst: 99 })

    await expect(prewarmYtDlp(p, {})).resolves.toBeUndefined()
    await expect(p.ensure()).resolves.toBe(BUNDLED_BIN())
    warn.mockRestore()
  })

  /**
   * 测试环境要自己决定什么时候下载、什么时候检查更新。启动时偷偷做掉，那些用例就验不到了。
   */
  it('网络闸开着、或者下载源是替身时一律不动', async () => {
    seedBundled('2026.01.01')
    const { p, calls } = make({ tag: '2026.12.06' })

    await prewarmYtDlp(p, { SHADOW_NO_NETWORK: '1' })
    await prewarmYtDlp(p, { SHADOW_YTDLP_BASE_URL: 'http://127.0.0.1:1/releases' })

    expect(calls).toEqual([])
    expect(existsSync(BIN())).toBe(false)
    expect(existsSync(STAMP())).toBe(false)
  })
})
