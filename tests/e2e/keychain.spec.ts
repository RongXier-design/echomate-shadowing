import type { ElectronApplication, Page } from '@playwright/test'
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { expect, openTranscriptInfo, readDb, selectFirstWord, test, writeDb } from './fixtures'

/**
 * 钥匙串只在真的用到 API key 时才访问，并且先说明（设计稿 Keychain.dc.html）。
 *
 * 单测（llm-access.test.ts）用假密码器守策略；这里对着**真实的 safeStorage**
 * 验接线：给它的三个方法套一层计数，看界面上的每个动作到底碰没碰它。
 *
 * ⚠️ 系统的钥匙串对话框本身自动验不了（它不属于应用窗口）。这里能证明的是
 * 「说明出现之前 safeStorage 一次都没被调用」——系统的框只可能在调用时弹出。
 */

const URL = 'https://www.youtube.com/watch?v=UF8uR6Z6KLc'
const KEY = 'sk-e2e-keychain-0f1e2d3c4b5a6978'
const SHOTS = process.env.KEYCHAIN_SHOTS ?? ''

const SAVE_TITLE = '保存时，macOS 可能会问一次这台 Mac 的登录密码'
const SAVE_BODY =
  '密钥要加密后才存到这台电脑上，加密用的钥匙放在系统的钥匙串里。请点「始终允许」，以后就不再问。'
const USE_TITLE = '要用你保存的 AI 密钥，macOS 会先问一次登录密码'
const USE_BODY = '更新 app 之后，系统要重新确认一次。请点「始终允许」。'

interface Calls {
  available: number
  encrypt: number
  decrypt: number
}

/**
 * 给主进程里真实的 safeStorage 套上计数（从这一刻起）。
 * safe-storage.ts 每次都是 `safeStorage.xxx()` 现取属性，所以换掉属性就数得到。
 */
async function countSafeStorage(app: ElectronApplication): Promise<void> {
  await app.evaluate(({ safeStorage }) => {
    const g = globalThis as unknown as { __ks?: { available: number; encrypt: number; decrypt: number; deny: boolean } }
    if (g.__ks) {
      Object.assign(g.__ks, { available: 0, encrypt: 0, decrypt: 0, deny: false })
      return
    }
    const state = { available: 0, encrypt: 0, decrypt: 0, deny: false }
    g.__ks = state
    const real = {
      available: safeStorage.isEncryptionAvailable.bind(safeStorage),
      encrypt: safeStorage.encryptString.bind(safeStorage),
      decrypt: safeStorage.decryptString.bind(safeStorage),
    }
    safeStorage.isEncryptionAvailable = () => {
      state.available++
      return real.available()
    }
    safeStorage.encryptString = (plain: string) => {
      state.encrypt++
      return real.encrypt(plain)
    }
    safeStorage.decryptString = (data: Buffer) => {
      state.decrypt++
      // 模拟用户在系统对话框里点了「拒绝」：真实表现就是解密抛错
      if (state.deny) throw new Error('simulated keychain denial')
      return real.decrypt(data)
    }
  })
}

async function calls(app: ElectronApplication): Promise<Calls> {
  return app.evaluate(() => {
    const s = (globalThis as unknown as { __ks: Calls }).__ks
    return { available: s.available, encrypt: s.encrypt, decrypt: s.decrypt }
  })
}

async function setDeny(app: ElectronApplication, deny: boolean): Promise<void> {
  await app.evaluate((_e, d) => {
    ;(globalThis as unknown as { __ks: { deny: boolean } }).__ks.deny = d
  }, deny)
}

const NONE: Calls = { available: 0, encrypt: 0, decrypt: 0 }

async function shot(page: Page, name: string): Promise<void> {
  if (!SHOTS) return
  mkdirSync(SHOTS, { recursive: true })
  await page.screenshot({ path: join(SHOTS, `${name}.png`) })
}

async function loadTranscript(page: Page): Promise<void> {
  await page.getByTestId('url-input').fill(URL)
  await page.getByTestId('load-button').click()
  await expect(page.getByTestId('transcript')).toHaveAttribute('data-status', 'ready')
}

/** 点第一个词（点了就查）→ 点「AI 讲解」。停在点完的那一刻，不等终态 */
async function clickAiExplain(page: Page): Promise<void> {
  await selectFirstWord(page)
  await expect(page.getByTestId('lookup-card')).toHaveAttribute('data-status', 'ready')
  await page.getByTestId('lookup-ai').click()
}

/** 在设置里存一把 key（走真实的 safeStorage），存完关掉设置 */
async function saveKeyInSettings(page: Page): Promise<void> {
  await page.getByTestId('settings-open').click()
  await page.getByTestId('api-key-input').fill(KEY)
  await page.getByTestId('settings-save').click()
  await expect(page.getByTestId('settings-message')).toHaveAttribute('data-ok', 'true')
  await expect(page.getByTestId('key-status')).toHaveAttribute('data-source', 'stored')
  await page.getByTestId('settings-close').click()
}

/**
 * 模拟「应用更新了」：把「这一版成功访问过钥匙串」的记录删掉。
 * 主进程每次都现读这一行，所以不用重启。
 */
function forgetKeychainOk(userDataDir: string): void {
  const changed = writeDb(userDataDir, (db) =>
    db.prepare("DELETE FROM settings WHERE key = 'secureStore.okVersion'").run(),
  )
  // 阳性对照：真的删掉了一行。删了 0 行的话后面"说明又出现了"就是别的原因
  expect(changed.changes).toBe(1)
}

test.describe('没保存过 key：永远不碰钥匙串', () => {
  // 连环境变量里的 key 也拿掉：这是"什么都没配的新用户"
  test.use({ llmConfigured: false })

  test('打开设置、加载视频（要补标点）、查词、点 AI 讲解、测试连接：safeStorage 调用 0 次，也没有说明', async ({
    window,
    app,
    userDataDir,
  }) => {
    await countSafeStorage(app)

    // 打开设置：以前就是这一步弹的框
    await window.getByTestId('settings-open').click()
    await expect(window.getByTestId('key-status')).toHaveAttribute('data-source', 'none')
    await expect(window.getByTestId('keychain-notice')).toHaveCount(0)
    // 测试连接：没 key，报没配好，不碰钥匙串
    await window.getByTestId('settings-probe').click()
    await expect(window.getByTestId('settings-message')).toContainText('NO_LLM_KEY')
    // 只改模型名就保存、点不动的「清除 key」之外的一切都不该碰
    await window.getByTestId('model-input').fill('some-model')
    await window.getByTestId('settings-save').click()
    await expect(window.getByTestId('settings-message')).toHaveAttribute('data-ok', 'true')
    await expect(window.getByTestId('keychain-notice')).toHaveCount(0)
    await window.getByTestId('settings-close').click()

    // 加载自动字幕的视频：补标点那条路会去要 provider
    await loadTranscript(window)
    await expect(window.getByTestId('punctuation-keychain')).toHaveCount(0)

    // 查词 + AI 讲解：提示去设置，不是钥匙串说明
    await clickAiExplain(window)
    await expect(window.getByTestId('lookup-error')).toHaveAttribute('data-code', 'NO_LLM_KEY')
    await expect(window.getByTestId('keychain-notice')).toHaveCount(0)

    expect(await calls(app)).toEqual(NONE)
    expect(existsSync(join(userDataDir, 'llm-key.bin'))).toBe(false)
  })
})

test.describe('设置里填 AI 密钥', () => {
  test('填了 key 才出现说明；保存成功后不再出现（只出现一次）', async ({ window, app, userDataDir }) => {
    await countSafeStorage(app)
    await window.getByTestId('settings-open').click()

    // 还没填：不说明（这时点什么都不会碰钥匙串）
    await expect(window.getByTestId('keychain-notice')).toHaveCount(0)

    await window.getByTestId('api-key-input').fill(KEY)
    const notice = window.getByTestId('keychain-notice')
    await expect(notice).toBeVisible()
    await expect(notice).toHaveAttribute('data-kind', 'save')
    await expect(notice.getByTestId('keychain-notice-title')).toHaveText(SAVE_TITLE)
    await expect(notice).toContainText(SAVE_BODY)
    // 设置里的「保存」就是继续，说明里不另放按钮
    await expect(notice.getByRole('button')).toHaveCount(0)

    // 位置：在 key 输入框下面、「保存」上面（设计稿左栏的顺序）
    const [inputBox, noticeBox, saveBox] = await Promise.all([
      window.getByTestId('api-key-input').boundingBox(),
      notice.boundingBox(),
      window.getByTestId('settings-save').boundingBox(),
    ])
    expect(noticeBox!.y).toBeGreaterThanOrEqual(inputBox!.y + inputBox!.height)
    expect(saveBox!.y).toBeGreaterThanOrEqual(noticeBox!.y + noticeBox!.height)
    // 浅灰底（--surface-sunken），不是报错的红、也不是白底
    expect(await notice.evaluate((el) => getComputedStyle(el).backgroundColor)).toBe(
      'rgb(244, 244, 244)',
    )

    // 说明显示着、用户还没点保存：一次都没碰
    expect(await calls(app)).toEqual(NONE)
    await notice.scrollIntoViewIfNeeded()
    await shot(window, '01-settings-save-notice')

    await window.getByTestId('settings-save').click()
    await expect(window.getByTestId('settings-message')).toHaveAttribute('data-ok', 'true')
    // 阳性对照：保存真的走了加密
    expect((await calls(app)).encrypt).toBe(1)
    expect(
      readDb(userDataDir, (db) =>
        db.prepare("SELECT value FROM settings WHERE key = 'secureStore.okVersion'").get(),
      ),
    ).toBeTruthy()

    // 成功访问过一次：再填 key、或者只是看着已配置的状态，都不再说明
    await expect(window.getByTestId('keychain-notice')).toHaveCount(0)
    await window.getByTestId('api-key-input').fill(`${KEY}-2`)
    await expect(window.getByTestId('keychain-notice')).toHaveCount(0)
    await shot(window, '02-settings-after-save')
  })

  test('保存后直接用：AI 讲解不再说明', async ({ window }) => {
    await saveKeyInSettings(window)
    await loadTranscript(window)
    await expect(window.getByTestId('punctuation-keychain')).toHaveCount(0)

    await clickAiExplain(window)
    await expect(window.getByTestId('explain')).toHaveAttribute('data-status', 'done', {
      timeout: 15_000,
    })
    await expect(window.getByTestId('keychain-notice')).toHaveCount(0)
  })
})

test.describe('更新 app 后第一次用存着的 key', () => {
  // 关掉补标点：这一组只看查词卡片和设置，不让加载视频时补标点那条路先把说明显示出来
  test.use({ punctuate: false })

  test('点「AI 讲解」先出说明；「这次不用」收起；「继续」才解密；之后不再出现', async ({
    window,
    app,
    userDataDir,
  }) => {
    await saveKeyInSettings(window)
    forgetKeychainOk(userDataDir)
    await countSafeStorage(app)

    await loadTranscript(window)
    await clickAiExplain(window)

    const notice = window.getByTestId('keychain-notice')
    await expect(notice).toBeVisible()
    await expect(notice).toHaveAttribute('data-kind', 'use')
    await expect(notice.getByTestId('keychain-notice-title')).toHaveText(USE_TITLE)
    await expect(notice).toContainText(USE_BODY)
    await expect(notice.getByTestId('keychain-continue')).toHaveText('继续，用 AI 讲解')
    await expect(notice.getByTestId('keychain-skip')).toHaveText('这次不用')
    /*
      说明长在查词卡片的最底下，而卡片在一个会滚动的栏里：它得自己滚进可视区。
      不然点完「AI 讲解」看到的是"没反应"——说明和「继续」都在下面看不见的地方。
    */
    await expect(notice.getByTestId('keychain-continue')).toBeInViewport({ ratio: 1 })
    await expect(notice.getByTestId('keychain-skip')).toBeInViewport({ ratio: 1 })
    // 按钮继承界面字体，不是浏览器给按钮的默认字体
    expect(
      await notice.getByTestId('keychain-continue').evaluate((el) => getComputedStyle(el).fontFamily),
    ).toBe(await notice.evaluate((el) => getComputedStyle(el).fontFamily))
    // 说明不是报错：不套错误框，词典内容照旧
    await expect(window.getByTestId('lookup-error')).toHaveCount(0)
    await expect(window.getByTestId('lookup-card')).toHaveAttribute('data-status', 'ready')
    // 「继续」是次要按钮（白底墨色描边），不是墨色实底的主要按钮
    const cont = notice.getByTestId('keychain-continue')
    expect(
      await cont.evaluate((el) => {
        const s = getComputedStyle(el)
        return [s.backgroundColor, s.borderTopColor, s.height]
      }),
    ).toEqual(['rgb(255, 255, 255)', 'rgb(18, 18, 18)', '40px'])
    // 说明显示着：钥匙串一次都没碰
    expect(await calls(app)).toEqual(NONE)
    await shot(window, '03-lookup-use-notice')

    // 这次不用：讲解区收起，「AI 讲解」按钮回来，仍然没碰
    await notice.getByTestId('keychain-skip').click()
    await expect(window.getByTestId('explain')).toHaveCount(0)
    await expect(window.getByTestId('lookup-ai')).toBeVisible()
    expect(await calls(app)).toEqual(NONE)

    // 再点一次：没同意过，说明照样出现
    await window.getByTestId('lookup-ai').click()
    await expect(notice).toBeVisible()

    // 继续：这才解密、发请求
    await notice.getByTestId('keychain-continue').click()
    await expect(window.getByTestId('explain')).toHaveAttribute('data-status', 'done', {
      timeout: 15_000,
    })
    expect((await calls(app)).decrypt).toBeGreaterThanOrEqual(1)
    await expect(window.getByTestId('keychain-notice')).toHaveCount(0)

    // 只出现一次：重新解词（真的再调一次模型）不再说明
    await window.getByTestId('explain-regenerate').click()
    await expect(window.getByTestId('explain')).toHaveAttribute('data-status', 'done', {
      timeout: 15_000,
    })
    await expect(window.getByTestId('keychain-notice')).toHaveCount(0)

    // 设置里也不再说明
    await window.getByTestId('settings-open').click()
    await expect(window.getByTestId('key-status')).toHaveAttribute('data-source', 'stored')
    await expect(window.getByTestId('keychain-notice')).toHaveCount(0)
  })

  test('系统对话框里点了拒绝：明确提示怎么再试，重试能成', async ({ window, app, userDataDir }) => {
    await saveKeyInSettings(window)
    forgetKeychainOk(userDataDir)
    await countSafeStorage(app)
    await setDeny(app, true)

    await loadTranscript(window)
    await clickAiExplain(window)
    await window.getByTestId('keychain-continue').click()

    // 不是「还没配 key」，也不是悄悄没反应
    const err = window.getByTestId('lookup-error')
    await expect(err).toHaveAttribute('data-code', 'KEYCHAIN_DENIED')
    await expect(err).toContainText('始终允许')
    await expect(err).toContainText('再试一次')
    await expect(err).not.toContainText(KEY)
    await expect(window.getByTestId('lookup-retry')).toHaveText('重试')
    // 词典那一块不受影响
    await expect(window.getByTestId('lookup-card')).toHaveAttribute('data-status', 'ready')
    await shot(window, '05-lookup-denied')

    // 这回放行：点「重试」就成，不用再看一遍说明
    await setDeny(app, false)
    await window.getByTestId('lookup-retry').click()
    await expect(window.getByTestId('explain')).toHaveAttribute('data-status', 'done', {
      timeout: 15_000,
    })
    await expect(window.getByTestId('keychain-notice')).toHaveCount(0)
  })

  test('设置里「测试连接」要用存着的 key：按钮上方先有说明，测完收起', async ({
    window,
    app,
    userDataDir,
  }) => {
    await saveKeyInSettings(window)
    forgetKeychainOk(userDataDir)
    await countSafeStorage(app)

    await window.getByTestId('settings-open').click()
    const notice = window.getByTestId('keychain-notice')
    await expect(notice).toHaveAttribute('data-kind', 'use')
    await expect(notice.getByTestId('keychain-notice-title')).toHaveText(USE_TITLE)
    // 打开设置、看着说明：没碰
    expect(await calls(app)).toEqual(NONE)
    await notice.scrollIntoViewIfNeeded()
    await shot(window, '06-settings-use-notice')

    await window.getByTestId('settings-probe').click()
    await expect(window.getByTestId('settings-message')).toHaveAttribute('data-ok', 'true')
    expect((await calls(app)).decrypt).toBeGreaterThanOrEqual(1)
    await expect(window.getByTestId('keychain-notice')).toHaveCount(0)
  })
})

test.describe('更新 app 后加载视频（自动字幕要补标点）', () => {
  test('先按原样给字幕 + 说明；「继续，补标点」后才解密并补上', async ({ window, app, userDataDir }) => {
    await saveKeyInSettings(window)
    forgetKeychainOk(userDataDir)
    await countSafeStorage(app)

    await loadTranscript(window)
    const notice = window.getByTestId('punctuation-keychain')
    await expect(notice).toBeVisible()
    await expect(notice.getByTestId('keychain-notice-title')).toHaveText(USE_TITLE)
    await expect(notice.getByTestId('keychain-continue')).toHaveText('继续，补标点')
    // 字幕照常能用，只是还没补标点；不显示那条带错误码的降级提示
    expect(await window.getByTestId('sentence').count()).toBeGreaterThan(5)
    await expect(window.getByTestId('punctuation-note')).toHaveCount(0)
    expect(await calls(app)).toEqual(NONE)
    await shot(window, '04-transcript-use-notice')

    // 这次不用：收起，仍然没碰
    await notice.getByTestId('keychain-skip').click()
    await expect(notice).toHaveCount(0)
    expect(await calls(app)).toEqual(NONE)

    // 之后自己点「补标点」：说明重新出现（否则那颗按钮点了没反应）
    await openTranscriptInfo(window)
    await expect(window.getByTestId('punctuated')).toHaveText('未补标点')
    await window.getByTestId('repunctuate').click()
    await expect(notice).toBeVisible()

    await notice.getByTestId('keychain-continue').click()
    await expect(window.getByTestId('transcript')).toHaveAttribute('data-status', 'ready')
    await expect(notice).toHaveCount(0)
    await openTranscriptInfo(window)
    await expect(window.getByTestId('punctuated')).toHaveText('已补标点')
    expect((await calls(app)).decrypt).toBeGreaterThanOrEqual(1)
  })
})
