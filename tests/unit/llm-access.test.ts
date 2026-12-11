import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fetchCaptionsCached } from '../../electron/main/services/captions-service'
import type { CaptionsSource } from '../../electron/main/services/captions-source'
import { openDb, type Db } from '../../electron/main/services/db'
import { KEY_FILE, type Cipher } from '../../electron/main/services/keystore'
import {
  KEYCHAIN_SAVE_FAILED_MESSAGE,
  LlmAccess,
} from '../../electron/main/services/llm/access'
import { LlmError } from '../../electron/main/services/llm/types'
import { readKeychainOkVersion } from '../../electron/main/services/settings'

/**
 * 钥匙串只在真的用到 API key 时才访问（设计稿 Keychain.dc.html）。
 *
 * 背景：用户第一次用这个应用时，macOS 弹了一个要登录密码的钥匙串对话框，而他根本没配过 AI。
 * 原因是 `settings:get` 为了回一个「安全存储可不可用」去问了 safeStorage——
 * 在 macOS 上那一问就会去取钥匙串里的钥匙。
 *
 * 这里注入一个**会计数的假密码器**，守住两件事：
 *   1. 没存过 key：启动之后查状态、打开设置、抓字幕（要补标点）、点 AI 讲解、测试连接，
 *      整条路径上密码器的调用次数是 **0**；
 *   2. 存过 key：只看状态仍然是 0；真的要用时，先回 `KEYCHAIN_CONSENT`（仍然是 0），
 *      用户点了继续才去解密。
 */

const KEY = 'sk-unit-donotleak-1234567890'
const VERSION = '9.9.9'
const URL = 'https://www.youtube.com/watch?v=UF8uR6Z6KLc'

interface CountingCipher extends Cipher {
  calls: { available: number; encrypt: number; decrypt: number }
  total(): number
  /** 模拟用户在系统对话框里点了「拒绝」 */
  deny: boolean
}

function countingCipher(): CountingCipher {
  const flip = (b: Buffer) => Buffer.from([...b].map((x) => x ^ 0xff))
  const c: CountingCipher = {
    calls: { available: 0, encrypt: 0, decrypt: 0 },
    deny: false,
    total: () => c.calls.available + c.calls.encrypt + c.calls.decrypt,
    available: () => {
      c.calls.available++
      return !c.deny
    },
    encrypt: (plain) => {
      c.calls.encrypt++
      if (c.deny) throw new Error('user denied')
      return flip(Buffer.from(plain, 'utf8'))
    },
    decrypt: (data) => {
      c.calls.decrypt++
      if (c.deny) throw new Error('user denied')
      return flip(data).toString('utf8')
    },
  }
  return c
}

/** 一份没有标点的自动字幕：会被送去补标点，也就会走到"建 provider"那一步 */
const autoCaptions: CaptionsSource = {
  fetch: async () => ({
    video: {
      videoId: 'UF8uR6Z6KLc',
      url: URL,
      title: 't',
      durationMs: 60_000,
      language: 'en',
    },
    source: 'auto',
    hasWordTimings: false,
    cues: Array.from({ length: 12 }, (_, i) => ({
      index: i,
      startMs: i * 2000,
      endMs: i * 2000 + 1900,
      text: `this is line number ${i} without any punctuation at all`,
      words: [],
    })),
  }),
} as unknown as CaptionsSource

let dir: string
let db: Db
let cipher: CountingCipher

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'shadow-llm-access-'))
  db = openDb(join(dir, 'shadow.db'))
  cipher = countingCipher()
  // 开发机上真实存在的 key 不许漏进来：这里要验的就是"什么都没配"
  for (const k of [
    'SHADOW_FAKE_LLM',
    'SHADOW_LLM_PROVIDER',
    'SHADOW_LLM_BASE_URL',
    'SHADOW_LLM_MODEL',
    'SHADOW_LLM_API_KEY',
    'ANTHROPIC_API_KEY',
    'OPENAI_API_KEY',
  ]) {
    vi.stubEnv(k, '')
  }
})

afterEach(() => {
  vi.unstubAllEnvs()
  db.close()
  rmSync(dir, { recursive: true, force: true })
})

/** 把 `provider()` 抛的东西接成错误码；没抛就是 null */
function providerError(llm: LlmAccess): string | null {
  try {
    llm.provider(db)
    return null
  } catch (e) {
    if (e instanceof LlmError) return e.code
    throw e
  }
}

describe('没保存过 key：整条路径不碰钥匙串', () => {
  it('启动 → 查配置状态 → 抓字幕（要补标点）→ AI 讲解 / 测试连接 → 清除 key：密码器调用 0 次', async () => {
    // 启动：index.ts 做的就是这一句——只把密码器交进去
    const llm = new LlmAccess(dir, cipher, VERSION)

    // 打开设置 / 任何要显示「配没配」的地方：settings:get
    const view = llm.view(db)
    expect(view.keySource).toBe('none')
    // 没访问过钥匙串：以后要存 key 时先说明
    expect(view.keychainNotice).toBe(true)

    // 加载一个自动字幕的视频：captions:fetch 会把 provider 工厂交给补标点
    const captions = await fetchCaptionsCached(db, autoCaptions, URL, {
      createProvider: llm.providerFactory(db),
    })
    // 阳性对照：补标点那条路真的走到了"建 provider"并因为没 key 退了回来，
    // 不然下面那个 0 只是因为根本没走到
    expect(captions.ok && captions.result.punctuationError?.code).toBe('NO_LLM_KEY')

    // 点「AI 讲解」/「测试连接」：lookup:ai:start、settings:probe 都落到 provider()
    expect(providerError(llm)).toBe('NO_LLM_KEY')

    // 设置里只改模型名就保存（apiKey 没带）、点「清除 key」
    llm.view(db)
    llm.writeKey(db, '')

    expect(cipher.calls).toEqual({ available: 0, encrypt: 0, decrypt: 0 })
  })

  it('key 来自环境变量时同样不碰钥匙串，也不需要说明', () => {
    vi.stubEnv('SHADOW_FAKE_LLM', 'ok')
    vi.stubEnv('SHADOW_LLM_API_KEY', 'sk-from-env')
    const llm = new LlmAccess(dir, cipher, VERSION)

    expect(llm.view(db).keySource).toBe('env')
    expect(providerError(llm)).toBeNull()
    expect(cipher.total()).toBe(0)
  })
})

describe('保存 key', () => {
  it('保存才加密；成功后记下这一版已经访问过钥匙串，说明不再出现', () => {
    const llm = new LlmAccess(dir, cipher, VERSION)
    llm.writeKey(db, KEY)

    expect(cipher.calls.encrypt).toBe(1)
    expect(cipher.calls.decrypt).toBe(0)
    expect(readKeychainOkVersion(db)).toBe(VERSION)

    const view = llm.view(db)
    expect(view.keySource).toBe('stored')
    expect(view.keychainNotice).toBe(false)
    expect(JSON.stringify(view)).not.toContain(KEY)
  })

  it('钥匙串没放行：明确报错、不落盘、不记「访问过」', () => {
    const llm = new LlmAccess(dir, cipher, VERSION)
    cipher.deny = true

    expect(() => llm.writeKey(db, KEY)).toThrow(KEYCHAIN_SAVE_FAILED_MESSAGE)
    expect(llm.view(db).keySource).toBe('none')
    expect(llm.view(db).keychainNotice).toBe(true)
    expect(KEYCHAIN_SAVE_FAILED_MESSAGE).toContain('始终允许')

    // 重试办法就是再点一次保存：这次放行了就存得进去
    cipher.deny = false
    llm.writeKey(db, KEY)
    expect(llm.view(db).keySource).toBe('stored')
  })
})

describe('已经存过 key', () => {
  /** 上一版应用存下的 key：密文在，但「访问过」记的是旧版本号（或压根没有） */
  function storedByOlderVersion(): void {
    new LlmAccess(dir, countingCipher(), '0.0.1').writeKey(db, KEY)
  }

  beforeEach(() => {
    // 让 provider 建得出来，这样"没抛"才说明 key 真的取到了、而不是卡在别的检查上
    vi.stubEnv('SHADOW_FAKE_LLM', 'ok')
  })

  it('启动 + 查状态 + 打开设置：说「已配置」，但一下都不解密', () => {
    storedByOlderVersion()
    const llm = new LlmAccess(dir, cipher, VERSION)

    const view = llm.view(db)
    expect(view.keySource).toBe('stored')
    expect(view.keychainNotice).toBe(true)
    llm.view(db)

    expect(cipher.total()).toBe(0)
  })

  it('第一次要用：先回 KEYCHAIN_CONSENT 且不碰钥匙串；点了继续才解密，之后不再问', () => {
    storedByOlderVersion()
    const llm = new LlmAccess(dir, cipher, VERSION)

    expect(providerError(llm)).toBe('KEYCHAIN_CONSENT')
    expect(providerError(llm)).toBe('KEYCHAIN_CONSENT')
    expect(cipher.total()).toBe(0)

    llm.consent()
    expect(providerError(llm)).toBeNull()
    expect(cipher.calls.decrypt).toBe(1)
    expect(readKeychainOkVersion(db)).toBe(VERSION)
    expect(llm.view(db).keychainNotice).toBe(false)

    // 下次启动（新的实例，内存里的"同意过"没了）：这一版已经访问成功过，不再说明
    const next = new LlmAccess(dir, cipher, VERSION)
    expect(providerError(next)).toBeNull()
  })

  it('补标点也走同一道闸：没说明之前不解密，字幕照常给回来', async () => {
    storedByOlderVersion()
    const llm = new LlmAccess(dir, cipher, VERSION)

    const res = await fetchCaptionsCached(db, autoCaptions, URL, {
      createProvider: llm.providerFactory(db),
    })
    expect(res.ok && res.result.punctuationError?.code).toBe('KEYCHAIN_CONSENT')
    expect(res.ok && res.result.cues.length).toBe(12)
    expect(cipher.total()).toBe(0)
  })

  it('用户在系统对话框里点了拒绝：报 KEYCHAIN_DENIED（不是「没配 key」），再试一次能成', () => {
    storedByOlderVersion()
    const llm = new LlmAccess(dir, cipher, VERSION)
    llm.consent()
    cipher.deny = true

    let denied: LlmError | null = null
    try {
      llm.provider(db)
    } catch (e) {
      denied = e as LlmError
    }
    expect(denied?.code).toBe('KEYCHAIN_DENIED')
    expect(denied?.message).toContain('始终允许')
    expect(denied?.message).not.toContain(KEY)
    // 没成功就不记「访问过」，设置里仍然显示已配置（密文还在）
    expect(readKeychainOkVersion(db)).toBe('0.0.1')
    expect(llm.view(db).keySource).toBe('stored')

    cipher.deny = false
    expect(providerError(llm)).toBeNull()
  })

  it('密文坏了（换了机器）时不悄悄改用环境变量里的 key', () => {
    writeFileSync(join(dir, KEY_FILE), Buffer.from('garbage'))
    vi.stubEnv('SHADOW_LLM_API_KEY', 'sk-from-env')
    const llm = new LlmAccess(dir, cipher, VERSION)
    llm.consent()
    cipher.deny = true

    expect(providerError(llm)).toBe('KEYCHAIN_DENIED')
  })
})

/**
 * 结构上的守卫：上面那些用例只管得住 LlmAccess 这一个口子。
 * 哪天有人在别处直接 `import { safeStorage }` 顺手问一句可不可用，钥匙串的框就又回来了，
 * 而且只在真机上看得见。所以把「谁能碰 safeStorage」钉死在源码层。
 */
describe('safeStorage 的出入口', () => {
  const MAIN = resolve(import.meta.dirname, '../../electron')

  function sources(d: string): string[] {
    return readdirSync(d, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? sources(join(d, e.name)) : /\.tsx?$/.test(e.name) ? [join(d, e.name)] : [],
    )
  }

  /** 去掉注释再搜：这些文件的注释里大量提到 safeStorage */
  function code(file: string): string {
    return readFileSync(file, 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '')
  }

  const rel = (f: string) => f.slice(MAIN.length + 1)

  it('只有 safe-storage.ts 直接用 Electron 的 safeStorage', () => {
    const users = sources(MAIN).filter((f) => /\bsafeStorage\b/.test(code(f)))
    expect(users.map(rel)).toEqual(['main/services/safe-storage.ts'])
  })

  it('safeStorageCipher 只在 index.ts 里交给 LlmAccess，没有第二个使用者', () => {
    const users = sources(MAIN)
      .filter((f) => /\bsafeStorageCipher\b/.test(code(f)))
      .map(rel)
      .sort()
    expect(users).toEqual(['main/index.ts', 'main/services/safe-storage.ts'])
    // index.ts 里只出现两次：import 一次、传给 LlmAccess 一次
    const index = code(join(MAIN, 'main/index.ts'))
    expect(index.match(/\bsafeStorageCipher\b/g)).toHaveLength(2)
    expect(index).toMatch(/new LlmAccess\(.*safeStorageCipher/)
  })
})
