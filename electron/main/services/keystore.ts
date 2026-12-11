import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/**
 * API key 的本机加密存储（TDD ADR-5 安全部分）。
 *
 * 三条硬约束，代码结构就是为它们服务的：
 *   1. key 不写死在代码里 —— 只从这里或环境变量来。
 *   2. key 不进日志 —— 本文件不 console 任何东西；解密失败也只返回 null。
 *   3. key 只在主进程用 —— 这个模块只被主进程 import，IPC 层从不把它回传渲染进程。
 *
 * 落盘的是 safeStorage 加密后的密文（macOS 走钥匙串）。
 * 加密不可用时**拒绝落盘**而不是退回明文——明文存 key 比不存更糟。
 *
 * 不 import electron，safeStorage 以 Cipher 注入，这样能单测。
 */

export interface Cipher {
  available(): boolean
  encrypt(plain: string): Buffer
  decrypt(data: Buffer): string
}

export const KEY_FILE = 'llm-key.bin'

/** 密文在，但这次没能解开。不带任何细节：原因只可能是钥匙串那一侧，而细节里可能有密文 */
export class KeystoreUnreadableError extends Error {
  constructor() {
    super('存着的 API key 这次没能从钥匙串里取出来。')
    this.name = 'KeystoreUnreadableError'
  }
}

export class Keystore {
  private readonly file: string

  constructor(
    userDataDir: string,
    private readonly cipher: Cipher,
  ) {
    this.file = join(userDataDir, KEY_FILE)
  }

  /**
   * 磁盘上有没有密文文件。**只看文件，不碰密码器**。
   *
   * 「配没配过 AI」只许用它来答：macOS 上密码器的任何一个方法（连问一句
   * 「可不可用」）都会去取钥匙串里那把钥匙，系统就可能弹框要登录密码——
   * 没存过 key 的人因此在打开设置时被问了一次，完全不知道为什么。
   */
  hasStored(): boolean {
    return existsSync(this.file)
  }

  /**
   * 读出明文 key。**会访问钥匙串**，只在真的要发 AI 请求时才调。
   *
   * 没存过返回 null（这条路不碰密码器）。
   * @throws KeystoreUnreadableError 存过但取不出来：用户在系统对话框里点了拒绝、
   *   换了机器、钥匙串条目没了。以前这里悄悄返回 null，界面就把「被拒绝」说成
   *   「还没配 key」——用户明明配过。
   */
  read(): string | null {
    if (!existsSync(this.file)) return null
    let plain: string
    try {
      if (!this.cipher.available()) throw new Error('unavailable')
      plain = this.cipher.decrypt(readFileSync(this.file))
    } catch {
      // 这里绝不能把异常内容带出去或打出来（可能含密文片段）
      throw new KeystoreUnreadableError()
    }
    return plain.trim() ? plain : null
  }

  /** @throws 加密不可用时抛，调用方要把这个如实告诉用户 */
  write(key: string): void {
    const value = key.trim()
    if (!value) {
      this.clear()
      return
    }
    if (!this.cipher.available()) {
      throw new Error('本机的安全存储不可用，拒绝把 API key 明文落盘。请改用环境变量配置。')
    }
    // 先加密、成了再动磁盘：加密抛了（用户点了拒绝）的话，原来存着的那份不能被写坏
    const sealed = this.cipher.encrypt(value)
    mkdirSync(dirname(this.file), { recursive: true })
    // 0o600：只有当前用户能读
    writeFileSync(this.file, sealed, { mode: 0o600 })
  }

  clear(): void {
    rmSync(this.file, { force: true })
  }
}
