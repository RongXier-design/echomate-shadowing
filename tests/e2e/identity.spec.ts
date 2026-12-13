import { join } from 'node:path'
import { test, expect } from './fixtures'

/**
 * 应用身份的**运行时**守卫（开发版那一半）。v2-M5 §7.1 第 8 条「改名 EchoMate」的配套（2026-12-13 又改名 Rami，ADR-9）。
 *
 * `tests/unit/app-identity.test.ts` 只认文件内容（package.json 里有没有
 * `productName`）。这一条进一步问 Electron 本人：**你叫什么名字、
 * 你会把用户的数据放到哪里去**。两者的关系：
 *
 *   package.json 的 productName ─(有它就优先)─→ app.name ─→ userData / 钥匙串
 *                                                ↑
 *                                        这一条量的是这里
 *
 * 所以哪天有人往 package.json 里加了 `productName`，离线那条和这一条
 * 会**一起**变红：前者说"这个 key 不该存在"，后者说"名字真的变了"。
 *
 * ⚠️ 这一层**验不到** electron-builder 的那条路——dev 下根本没有 asar，
 * electron-builder 重新生成的那份 package.json 也不存在。
 * 那一半在 `tests/packaged/packaging.spec.ts` 里。
 */

/** 身份值。和离线那条、打包那条是同一组常量，三处都写死在各自文件里（故意的：互为对照） */
const APP_NAME = 'youtube-shadow-reading'

test.describe('应用身份（开发版）', () => {
  test('app.getName() 仍是 youtube-shadow-reading', async ({ app }) => {
    const name = await app.evaluate(({ app: electronApp }) => electronApp.getName())

    expect(
      name,
      '应用名变了。userData 目录和钥匙串条目都由它决定，' +
        '变了的表现是「API key 要重填」+「视频库 / 生词本 / 学习时长 / 录音全没了」。' +
        '看得见的应用名在 electron-builder.yml 的 productName。',
    ).toBe(APP_NAME)
  })

  /**
   * 量的是"**默认**的 userData 会落在哪"，而不是 `app.getPath('userData')`。
   *
   * 所有 fixtures 都设了 `SHADOW_USER_DATA` 把 userData 指到临时目录
   * （`electron/main/index.ts` 开头那两行），直接读它只会得到
   * `/var/folders/.../shadow-e2e-xxx`——那是替身的路径，验不到任何事。
   *
   * `appData + app.getName()` 正是 Electron 算 userData 的那个公式，
   * 而 `appData` 不受那个环境变量影响。于是这条既量到了真实行为，
   * 又**完全不碰 Xixi 的真实数据**——想量真路径就得启一个不带
   * SHADOW_USER_DATA 的实例，那会直接动到真的 shadow.db，不做。
   */
  test('默认的 userData 目录仍指向 youtube-shadow-reading', async ({ app }) => {
    const paths = await app.evaluate(({ app: electronApp }) => ({
      appData: electronApp.getPath('appData'),
      name: electronApp.getName(),
    }))

    const defaultUserData = join(paths.appData, paths.name)

    expect(defaultUserData.endsWith(`/${APP_NAME}`), `默认 userData 变成了 ${defaultUserData}`).toBe(
      true,
    )
    // 顺带钉住"它在 Application Support 下"，而不是被整体搬去了别处
    expect(defaultUserData).toContain('Application Support')
  })

  /**
   * 钥匙串条目名。
   *
   * macOS 上 safeStorage 那把密钥存在钥匙串里，服务名是
   * `<app.name> + " Safe Storage"`（2026-10-21 用 `security dump-keychain`
   * 核过：全机只有 "youtube-shadow-reading Safe Storage" 这一条属于本应用）。
   * 名字一变就解不开旧密文，表现是 API key 要重填。
   *
   * 这里只能**按那个公式算一遍**：Electron 没有公开接口可以问
   * "你用的是哪条钥匙串记录"。所以它验的是"算出来的名字没变"，
   * 而"真的还能解密"由打包版跑 safeStorage 那条用例正面证明。
   */
  test('safeStorage 的钥匙串条目名没变', async ({ app }) => {
    const name = await app.evaluate(({ app: electronApp }) => electronApp.getName())

    expect(`${name} Safe Storage`).toBe('youtube-shadow-reading Safe Storage')
  })
})
