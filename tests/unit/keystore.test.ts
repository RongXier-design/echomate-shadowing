import { mkdtempSync, readFileSync, rmSync, existsSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  KEY_FILE,
  Keystore,
  KeystoreUnreadableError,
  type Cipher,
} from '../../electron/main/services/keystore'

/**
 * API key 的本机加密存储。
 * 真实后端是 Electron safeStorage（macOS 钥匙串），这里注入一个假的密码器，
 * 好在 vitest 里验证策略本身——落盘的必须是密文、加密不可用时必须拒绝落盘。
 */

const KEY = 'sk-super-secret-value'

/** 假密码器：用可逆的字节翻转代替真加密，足够验证"落盘的不是明文" */
function fakeCipher(available = true): Cipher {
  return {
    available: () => available,
    encrypt: (plain) => Buffer.from([...Buffer.from(plain, 'utf8')].map((b) => b ^ 0xff)),
    decrypt: (data) => Buffer.from([...data].map((b) => b ^ 0xff)).toString('utf8'),
  }
}

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'shadow-keystore-'))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

describe('Keystore', () => {
  it('写进去再读出来是同一个 key', () => {
    const ks = new Keystore(dir, fakeCipher())
    ks.write(KEY)
    expect(ks.read()).toBe(KEY)
    expect(ks.hasStored()).toBe(true)
  })

  it('落盘的是密文——文件里不能出现 key 的任何一部分', () => {
    new Keystore(dir, fakeCipher()).write(KEY)
    const raw = readFileSync(join(dir, KEY_FILE))
    expect(raw.toString('utf8')).not.toContain(KEY)
    expect(raw.toString('utf8')).not.toContain('sk-')
  })

  it('加密不可用时拒绝落盘，而不是退回明文', () => {
    const ks = new Keystore(dir, fakeCipher(false))
    expect(() => ks.write(KEY)).toThrow(/安全存储不可用/)
    expect(existsSync(join(dir, KEY_FILE))).toBe(false)
    expect(ks.hasStored()).toBe(false)
  })

  it('没存过时读出 null，不抛异常', () => {
    const ks = new Keystore(dir, fakeCipher())
    expect(ks.read()).toBeNull()
    expect(ks.hasStored()).toBe(false)
  })

  /**
   * 「配没配过」只许看文件。macOS 上密码器的**任何**方法都会去取钥匙串里那把钥匙，
   * 系统就可能弹框要登录密码——没存过 key 的人不该为了一句「未配置」被问密码。
   */
  it('hasStored 和「没存过时的 read」都不碰密码器', () => {
    const calls = { available: 0, encrypt: 0, decrypt: 0 }
    const real = fakeCipher()
    const counting: Cipher = {
      available: () => (calls.available++, real.available()),
      encrypt: (p) => (calls.encrypt++, real.encrypt(p)),
      decrypt: (d) => (calls.decrypt++, real.decrypt(d)),
    }
    const ks = new Keystore(dir, counting)
    expect(ks.hasStored()).toBe(false)
    expect(ks.read()).toBeNull()
    ks.clear()
    expect(calls).toEqual({ available: 0, encrypt: 0, decrypt: 0 })

    // 存过之后 hasStored 仍然只看文件
    ks.write(KEY)
    const afterWrite = { ...calls }
    expect(ks.hasStored()).toBe(true)
    expect(calls).toEqual(afterWrite)
  })

  /**
   * 以前这里返回 null（"当作没配"）。问题是界面于是把「钥匙串没放行」说成「还没配 key」，
   * 而用户明明配过——现在抛一个专门的错误，由上层说清楚发生了什么、怎么再试。
   */
  it('解不开时抛 KeystoreUnreadableError，不悄悄当作没配', () => {
    new Keystore(dir, fakeCipher()).write(KEY)

    const otherMachine = new Keystore(dir, {
      available: () => true,
      encrypt: () => Buffer.from([0]),
      decrypt: () => {
        throw new Error('解密失败')
      },
    })
    expect(() => otherMachine.read()).toThrow(KeystoreUnreadableError)
    // 密文还在：没放行不等于没配过，文件不能因为一次失败被丢掉
    expect(otherMachine.hasStored()).toBe(true)
  })

  it('钥匙串没放行（available 为 false）时读也是抛，不是 null', () => {
    new Keystore(dir, fakeCipher()).write(KEY)
    expect(() => new Keystore(dir, fakeCipher(false)).read()).toThrow(KeystoreUnreadableError)
  })

  it('加密那一下抛了（用户点了拒绝）：原来存着的那份不被写坏', () => {
    new Keystore(dir, fakeCipher()).write(KEY)
    const before = readFileSync(join(dir, KEY_FILE))
    const denied = new Keystore(dir, {
      available: () => true,
      encrypt: () => {
        throw new Error('denied')
      },
      decrypt: () => '',
    })
    expect(() => denied.write('sk-new-value')).toThrow()
    expect(readFileSync(join(dir, KEY_FILE)).equals(before)).toBe(true)
  })

  it('写空串等于清除', () => {
    const ks = new Keystore(dir, fakeCipher())
    ks.write(KEY)
    ks.write('   ')
    expect(ks.read()).toBeNull()
    expect(existsSync(join(dir, KEY_FILE))).toBe(false)
  })

  it('clear 之后读不到，且重复 clear 不报错', () => {
    const ks = new Keystore(dir, fakeCipher())
    ks.write(KEY)
    ks.clear()
    ks.clear()
    expect(ks.read()).toBeNull()
  })

  /**
   * 文件权限 0600：同一台机器上的其他用户读不到这个文件。
   * 加密已经挡了一层，这是第二层——密文配上一个弱口令钥匙串也不是不能试。
   */
  it('密钥文件只有当前用户能读写（0600）', () => {
    new Keystore(dir, fakeCipher()).write(KEY)
    const mode = statSync(join(dir, KEY_FILE)).mode & 0o777
    expect(mode.toString(8)).toBe('600')
  })

  it('覆盖写之后权限仍然是 0600——第二次写不能把它放宽', () => {
    const ks = new Keystore(dir, fakeCipher())
    ks.write(KEY)
    ks.write('sk-another-value')
    expect((statSync(join(dir, KEY_FILE)).mode & 0o777).toString(8)).toBe('600')
  })

  /**
   * 安全红线三条里的"不进日志"。
   *
   * 排查问题时顺手加一句 console.log 是最自然不过的动作，而它会把 key
   * 写进终端、写进崩溃报告、写进用户随手贴出来的日志。这条测试的作用
   * 就是让那一行加不进来——加了就红。
   */
  it('整个模块一声不吭：任何路径都不往 console 写东西', () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug', 'trace'] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation(() => {}),
    )
    try {
      const ks = new Keystore(dir, fakeCipher())
      ks.write(KEY) // 正常写
      ks.read() // 正常读
      ks.hasStored()
      ks.clear()
      ks.read() // 读一个不存在的

      // 解密失败那条路径最危险：最容易顺手把异常内容打出来，而它可能带着密文
      new Keystore(dir, fakeCipher()).write(KEY)
      let thrown: unknown
      try {
        new Keystore(dir, {
          available: () => true,
          encrypt: () => Buffer.from([0]),
          decrypt: () => {
            throw new Error(`解密失败，密文是 ${KEY}`)
          },
        }).read()
      } catch (e) {
        thrown = e
      }
      // 抛出去的那个错误会被上层转成界面提示：里面同样不许带原始异常的内容
      expect(thrown).toBeInstanceOf(KeystoreUnreadableError)
      expect((thrown as Error).message).not.toContain(KEY)

      // 加密不可用时会抛——抛可以，打印不行
      expect(() => new Keystore(dir, fakeCipher(false)).write(KEY)).toThrow()

      for (const s of spies) expect(s).not.toHaveBeenCalled()
    } finally {
      for (const s of spies) s.mockRestore()
    }
  })

  /** 抛出去的错误信息本身也不许带 key——它会被 IPC 原样转给界面显示 */
  it('拒绝落盘时抛出的消息里没有 key', () => {
    try {
      new Keystore(dir, fakeCipher(false)).write(KEY)
      expect.unreachable('应该抛异常')
    } catch (e) {
      expect((e as Error).message).not.toContain(KEY)
      expect((e as Error).message).not.toContain('sk-')
    }
  })
})
