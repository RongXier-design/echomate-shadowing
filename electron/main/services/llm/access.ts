import type { LlmSettingsView } from '@shared/types'
import type { Db } from '../db'
import { Keystore, KeystoreUnreadableError, type Cipher } from '../keystore'
import { readKeychainOkVersion, readLlmSettings, writeKeychainOkVersion } from '../settings'
import { resolveApiKey, resolveLlmSettings } from './config'
import { createLlmProvider } from './createProvider'
import { LlmError, type LlmProvider } from './types'

/**
 * BYOK 配置 + 密钥的**唯一**取用口。
 *
 * 为什么非要收成一个类：查词和补标点是两条独立的 IPC，各自"按同样的步骤"
 * 解析设置、读 keystore、建 provider。两份等价的代码永远只是暂时等价——
 * 哪天其中一条少读一个环境变量、或者 keystore 指到了别的目录，
 * 表现就是"查词好好的，补标点死活不跑"，而且两边看起来都对。
 *
 * ## 钥匙串只在真的用到 key 时才碰
 *
 * 存着的 key 要用 macOS 钥匙串里的一把钥匙才解得开，而取那把钥匙时系统可能弹框
 * 要登录密码。所以这个类里分两种操作，别混：
 *
 *   · **只看磁盘**：`view()`（设置页、状态显示）。没存过 key 的人走遍整个应用，
 *     密码器的调用次数必须是 0（tests/unit/llm-access.test.ts 钉着）。
 *   · **会碰钥匙串**：`provider()`（真的要发请求）和 `writeKey()`（用户点了保存）。
 *     碰之前界面必须已经说明过：这一版还没成功访问过、用户又没点过「继续」时，
 *     `provider()` 抛 `KEYCHAIN_CONSENT` 而**不去解密**。
 *
 * ⚠️ 安全边界不变：key 只在这个类里出现，`view()` 回给渲染进程的
 * 永远只有 keySource（配没配、从哪儿来），不含 key 本身。
 */
/** 说明还没给用户看过。文案和设计稿里那条说明的标题是同一句 */
export const KEYCHAIN_CONSENT_MESSAGE = '要用你保存的 AI 密钥，macOS 会先问一次登录密码。'

/** 钥匙串没放行 / 密文解不开。必须说清楚下一步，不能只说「失败」 */
export const KEYCHAIN_DENIED_MESSAGE =
  '没能从钥匙串取出你保存的 AI 密钥。如果刚才在系统对话框里点了「拒绝」，请再试一次，输入这台 Mac 的登录密码并点「始终允许」；还是不行，就到「设置」里重新填一次密钥。'

/** 保存时钥匙串没放行。密钥没落盘，原来存着的那份（如果有）也没动 */
export const KEYCHAIN_SAVE_FAILED_MESSAGE =
  '密钥没有存下来：系统的钥匙串没有放行。请再点一次「保存」，在系统对话框里输入这台 Mac 的登录密码并点「始终允许」。'

export class LlmAccess {
  private readonly keystore: Keystore
  /** 用户这次运行里已经看过说明并点了「继续」。不落盘：落盘的只有「成功访问过」 */
  private consented = false

  /**
   * @param cipher 真身是 safeStorage（index.ts 传进来）。注入是为了单测能数它被调了几次
   * @param appVersion 当前应用版本。「这一版访问过钥匙串没有」靠它判断
   */
  constructor(
    userDataDir: string,
    cipher: Cipher,
    private readonly appVersion: string,
  ) {
    this.keystore = new Keystore(userDataDir, cipher)
  }

  /** 这一版应用成功访问过钥匙串没有。只读 settings 表 */
  private trusted(db: Db): boolean {
    return readKeychainOkVersion(db) === this.appVersion
  }

  /** 界面说明过了、用户点了「继续」。之后这次运行里 `provider()` 才会真的去解密 */
  consent(): void {
    this.consented = true
  }

  /**
   * 合并"存的 + 环境变量"，拿到这次真正要用的配置和 key。**会碰钥匙串**（存过 key 时）。
   * @throws LlmError `KEYCHAIN_CONSENT` / `KEYCHAIN_DENIED`
   */
  private resolve(db: Db) {
    const settings = resolveLlmSettings(readLlmSettings(db))

    let stored: string | null = null
    if (this.keystore.hasStored()) {
      if (!this.trusted(db) && !this.consented) {
        throw new LlmError('KEYCHAIN_CONSENT', KEYCHAIN_CONSENT_MESSAGE)
      }
      try {
        stored = this.keystore.read()
      } catch (e) {
        if (e instanceof KeystoreUnreadableError) {
          // 不退回环境变量里的 key：设置页写着「已配置」的是存着的那一把，
          // 悄悄换一把用，账单会记到用户没想到的账号上
          throw new LlmError('KEYCHAIN_DENIED', KEYCHAIN_DENIED_MESSAGE)
        }
        throw e
      }
      // 解开了 = 系统已经放行这一版，以后不用再提前说明
      if (!this.trusted(db)) writeKeychainOkVersion(db, this.appVersion)
    }

    const { key } = resolveApiKey(settings.provider, stored)
    return { settings, key }
  }

  /**
   * 回给渲染进程的配置视图：**不含 key**，而且**不碰钥匙串**。
   *
   * 「已配置」只看磁盘上有没有密文文件，不解密。代价是：密文在但解不开时这里仍说
   * 已配置——那种情况在真的要用 key 时由 `KEYCHAIN_DENIED` 如实报出来。
   */
  view(db: Db): LlmSettingsView {
    const settings = resolveLlmSettings(readLlmSettings(db))
    const keySource = this.keystore.hasStored()
      ? 'stored'
      : resolveApiKey(settings.provider, null).source
    return { ...settings, keySource, keychainNotice: !this.trusted(db) }
  }

  /**
   * 建一个 provider。
   * @throws LlmError 没配 key / 配置不全 / 钥匙串还没说明或没放行时抛，
   *   调用方自己决定是报错还是降级。
   */
  provider(db: Db): LlmProvider {
    const { settings, key } = this.resolve(db)
    return createLlmProvider(settings, key)
  }

  /**
   * 延迟版：查词和补标点都传工厂而不是实例，
   * 这样命中本地缓存时根本不会走到"建 provider"这一步（也就不会误报没配 key，
   * 也不会为了一篇已经在库里的讲解去碰钥匙串）。
   */
  providerFactory(db: Db): () => LlmProvider {
    return () => this.provider(db)
  }

  /**
   * 存 key（空串 = 清除，清除不碰钥匙串）。**会碰钥匙串**：只在用户点了「保存」时调，
   * 而那颗按钮上方此时显示着说明。
   * @throws 钥匙串没放行时抛，调用方要把这个如实告诉用户
   */
  writeKey(db: Db, key: string): void {
    if (!key.trim()) {
      this.keystore.clear()
      return
    }
    try {
      this.keystore.write(key)
    } catch {
      // 原始异常不带出去（同 keystore 的规矩），只说发生了什么、怎么再试
      throw new Error(KEYCHAIN_SAVE_FAILED_MESSAGE)
    }
    writeKeychainOkVersion(db, this.appVersion)
  }
}
