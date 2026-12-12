import { DEFAULT_SHADOW_CONFIG, SEG_RULE_VERSION, SHADOW_LIMITS } from '@shared/shadow-config'
import type { Page } from '@playwright/test'
import { expect, loadVideo, positionMs, readDb, seekTo, selectText, shoot, test } from './fixtures'

/**
 * 设置浮层（盖在当前页面上的模态面板，三组）和其中「长句从哪里切开」那一行。
 *
 * 断句只剩 **断句停顿（pauseMs）** 一个旋钮——它是 **R3 的门槛**：
 * 多大的静音才算得上一个停顿。界面上叫「长句从哪里切开」。
 *
 * 各行自己的业务（AI 服务的 key、关于我、AI 解词记录、录音占用、复习节奏、每日目标）
 * 在各自的 spec 里；这里验的是浮层本身（开关、焦点、滚动、结构），以及断句这一行。
 */

const URL = 'https://www.youtube.com/watch?v=UF8uR6Z6KLc'

async function open(page: Page) {
  await loadVideo(page, URL)
  await page.locator('[data-testid="transcript"][data-status="ready"]').waitFor()
}

/**
 * 在设置里点「重新断句」，关掉浮层，等字幕重新就绪。
 */
async function applyAndReturn(page: Page) {
  await page.getByTestId('shadow-apply').click()
  await page.getByTestId('settings-close').click()
  await page.locator('[data-testid="transcript"][data-status="ready"]').waitFor()
}

const unitCount = (page: Page) => page.getByTestId('sentence').count()

test.describe('长句从哪里切开（断句停顿）', () => {
  test('默认值来自 shared，而且设置一打开不会往库里写东西', async ({ window, userDataDir }) => {
    await window.getByTestId('settings-open').click()
    const panel = window.getByTestId('shadow-settings')
    await expect(panel).toBeVisible()
    await expect(panel).toHaveAttribute('data-pause-ms', String(DEFAULT_SHADOW_CONFIG.pauseMs))

    /**
     * 只读、不写。挂载就写的话，"用户从没碰过这个旋钮"和
     * "用户手动选了默认值"就再也分不出来了。
     */
    const rows = readDb(userDataDir, (db) =>
      db.prepare("SELECT key FROM settings WHERE key LIKE 'shadow.%'").all(),
    )
    expect(rows).toEqual([])

    // 没加载视频时「重新断句」在、但点不了（没有可重切的东西），默认值下也没有「恢复默认」
    await expect(window.getByTestId('shadow-apply')).toBeDisabled()
    await expect(window.getByTestId('shadow-reset')).toHaveCount(0)
    await shoot(window, 'settings-shadow')
  })

  test('拖动滑块存进库里，读数跟着变', async ({ window, userDataDir }) => {
    await window.getByTestId('settings-open').click()

    await window.getByTestId('shadow-pauseMs').fill('900')
    // 读数按秒写（设计稿是「0.5 秒」这种写法）
    await expect(window.getByTestId('shadow-pauseMs-value')).toHaveText('0.9 秒')
    await expect(window.getByTestId('shadow-settings')).toHaveAttribute('data-pause-ms', '900')

    const rows = readDb(userDataDir, (db) =>
      db.prepare("SELECT key, value FROM settings WHERE key LIKE 'shadow.%'").all(),
    ) as Array<{ key: string; value: string }>
    expect(Object.fromEntries(rows.map((r) => [r.key, r.value]))).toEqual({
      'shadow.pauseMs': '900',
    })
  })

  test('滑块的上下限就是 shared 里那一份', async ({ window }) => {
    await window.getByTestId('settings-open').click()
    const slider = window.getByTestId('shadow-pauseMs')
    await expect(slider).toHaveAttribute('min', String(SHADOW_LIMITS.pauseMs.min))
    await expect(slider).toHaveAttribute('max', String(SHADOW_LIMITS.pauseMs.max))
  })

  test('关掉设置再打开，读回的是存过的值而不是默认值', async ({ window }) => {
    await window.getByTestId('settings-open').click()
    await window.getByTestId('shadow-pauseMs').fill('1200')
    await window.getByTestId('settings-close').click()

    await window.getByTestId('settings-open').click()
    await expect(window.getByTestId('shadow-settings')).toHaveAttribute('data-pause-ms', '1200')
    await expect(window.getByTestId('shadow-pauseMs')).toHaveValue('1200')
  })

  /**
   * pauseMs 只影响 **R3**（长片段从哪儿切开）。
   * 补过标点的文本里 R1/R2 已经把句子切得够短，R3 基本用不上，
   * 所以要验"这个旋钮真的有用"必须走**无标点**那条路——
   * 那时整段文本全靠 R3 的停顿来切。
   */
  test.describe('调 pauseMs 会改变断句（无标点文本）', () => {
    test.use({ punctuate: false })

    test('门槛调高 → 切点变少，单元变长', async ({ window }) => {
      await open(window)
      const before = await unitCount(window)

      await window.getByTestId('settings-open').click()
      await window.getByTestId('shadow-pauseMs').fill(String(SHADOW_LIMITS.pauseMs.max))
      await applyAndReturn(window)

      await expect.poll(() => unitCount(window)).toBeLessThan(before)
    })

    test('恢复默认把值还原，并且当场切回原来的断句', async ({ window }) => {
      await open(window)
      const original = await unitCount(window)

      await window.getByTestId('settings-open').click()
      await window.getByTestId('shadow-pauseMs').fill(String(SHADOW_LIMITS.pauseMs.max))
      await applyAndReturn(window)
      await expect.poll(() => unitCount(window)).toBeLessThan(original)

      // 改过之后才有「恢复默认」；点完值回去了，它也跟着消失
      await window.getByTestId('settings-open').click()
      await window.getByTestId('shadow-reset').click()
      await expect(window.getByTestId('shadow-settings')).toHaveAttribute(
        'data-pause-ms',
        String(DEFAULT_SHADOW_CONFIG.pauseMs),
      )
      await expect(window.getByTestId('shadow-reset')).toHaveCount(0)

      await applyAndReturn(window)
      await expect.poll(() => unitCount(window)).toBe(original)
    })
  })

  test('抓完字幕时，断句规则的指纹跟着落库', async ({ window, userDataDir }) => {
    await open(window)

    const row = readDb(userDataDir, (db) =>
      db.prepare('SELECT segment_sig FROM videos').get(),
    ) as { segment_sig: string | null }

    expect(row.segment_sig).toBe(`${SEG_RULE_VERSION}:${DEFAULT_SHADOW_CONFIG.pauseMs}`)
  })

  test('改完参数重新加载，库里的指纹和单元一起更新', async ({ window, userDataDir }) => {
    await open(window)

    await window.getByTestId('settings-open').click()
    await window.getByTestId('shadow-pauseMs').fill('900')
    await applyAndReturn(window)

    const { sig, units } = readDb(userDataDir, (db) => ({
      sig: (db.prepare('SELECT segment_sig FROM videos').get() as { segment_sig: string })
        .segment_sig,
      units: (
        db.prepare('SELECT text FROM shadow_units ORDER BY idx').all() as Array<{ text: string }>
      ).map((r) => r.text),
    }))

    expect(sig).toBe(`${SEG_RULE_VERSION}:900`)

    // 单元真的被重写过一遍——库里那份和界面上显示的逐句一致
    const onScreen = await window.getByTestId('sentence').allInnerTexts()
    expect(units).toEqual(onScreen.map((t) => t.trim()))
  })
})

// ---------------------------------------------------------------------------
// 浮层本身（对照 Settings.dc.html）
// ---------------------------------------------------------------------------

test.describe('设置是盖在当前页面上的浮层', () => {
  const panel = (page: Page) => page.getByTestId('settings-panel')
  /** 点遮罩：面板外面、窗口的左上角。那里底下是顶栏，正好连"遮罩盖住顶栏"一起验了 */
  const clickBackdrop = (page: Page) => page.getByTestId('settings-backdrop').click({ position: { x: 6, y: 6 } })

  /**
   * ⚠️ 底下那一页**必须保持挂载**：条件渲染会走 unmount → 播放器被销毁，
   * "去设置里看一眼再回来"等于从头开始。
   * 证据是播放位置：播放器被重建的话位置会回到 0。
   */
  test('打开设置不动底下的跟读页：播放器没有被重建，字幕还看得见', async ({ window }) => {
    await open(window)
    // 等同用户拖了原生进度条；应用是轮询到"位置跳了"的，所以等它读到
    await seekTo(window, 42_000)
    await expect.poll(() => positionMs(window)).toBeGreaterThan(30_000)

    await window.getByTestId('settings-open').click()
    await expect(panel(window)).toBeVisible()
    await expect(window.getByTestId('settings-open')).toHaveAttribute('data-open', 'true')

    // 盖在上面，不是换页：跟读页的东西还在原地（透过遮罩看得见）
    await expect(window.getByTestId('transcript')).toBeVisible()
    await expect(window.getByTestId('transcript')).toHaveAttribute('data-status', 'ready')
    await expect(window.getByTestId('tab-play')).toHaveAttribute('data-active', 'true')
    expect(await positionMs(window), '打开设置时播放位置被重置了').toBeGreaterThan(30_000)

    await window.getByTestId('settings-close').click()
    await expect(panel(window)).toHaveCount(0)
    await expect(window.getByTestId('settings-open')).toHaveAttribute('data-open', 'false')
    await expect(window.getByTestId('transcript')).toHaveAttribute('data-status', 'ready')
    expect(await positionMs(window), '从设置回来之后播放位置被重置了').toBeGreaterThan(30_000)
  })

  test('面板是模态对话框：标题、提示、关闭按钮，没有「返回跟读」', async ({ window }) => {
    await window.getByTestId('settings-open').click()
    const dialog = window.getByRole('dialog', { name: '设置' })
    await expect(dialog).toBeVisible()
    await expect(dialog).toHaveAttribute('aria-modal', 'true')
    await expect(dialog.locator('h1')).toHaveText('设置')
    await expect(window.getByTestId('settings-hint')).toHaveText('按 Esc 或点外面也能关闭')

    const x = window.getByTestId('settings-close')
    await expect(x).toHaveAttribute('aria-label', '关闭设置')
    expect(await x.evaluate((el) => el.tagName)).toBe('BUTTON')
    const box = (await x.boundingBox())!
    expect([Math.round(box.width), Math.round(box.height)]).toEqual([36, 36])
    await expect(dialog).not.toContainText('返回跟读')
  })

  /** 量的是实际的框，不是类名：遮罩要盖住整个窗口（包括顶栏），面板最宽 840、水平居中、1px 墨线 */
  test('遮罩盖住整个窗口，面板居中、最宽 840px、1px 墨色边框', async ({ window, app }) => {
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1440, 900))
    await expect.poll(() => window.evaluate(() => globalThis.window.innerWidth)).toBe(1440)
    await window.getByTestId('settings-open').click()

    const geo = await window.evaluate(() => {
      const q = (id: string) => document.querySelector(`[data-testid="${id}"]`)!
      const mask = q('settings-backdrop')
      const dialog = q('settings-panel')
      const m = mask.getBoundingClientRect()
      const d = dialog.getBoundingClientRect()
      const ms = getComputedStyle(mask)
      const ds = getComputedStyle(dialog)
      // 顶栏正中那一点上最上面的元素是谁：是遮罩（或面板）才算盖住了
      const top = q('app-brand').getBoundingClientRect()
      const hit = document.elementFromPoint(top.left + 2, top.top + 2)
      return {
        mask: [m.left, m.top, m.width, m.height],
        vw: globalThis.window.innerWidth,
        vh: globalThis.window.innerHeight,
        maskBg: ms.backgroundColor,
        maskRegion: ms.getPropertyValue('-webkit-app-region'),
        width: d.width,
        gapLeft: d.left,
        gapRight: globalThis.window.innerWidth - d.right,
        top: d.top,
        border: `${ds.borderTopWidth} ${ds.borderTopStyle} ${ds.borderTopColor}`,
        bg: ds.backgroundColor,
        coversTopbar: mask.contains(hit),
      }
    })
    expect(geo.mask).toEqual([0, 0, geo.vw, geo.vh])
    expect(geo.maskBg).toBe('rgba(18, 18, 18, 0.45)')
    // 顶栏是拖动窗口的区域；遮罩不关掉它的话，点顶栏那一条的遮罩到不了网页
    expect(geo.maskRegion).toBe('no-drag')
    expect(geo.coversTopbar, '顶栏没有被遮罩盖住').toBe(true)
    expect(geo.width).toBe(840)
    expect(Math.abs(geo.gapLeft - geo.gapRight), '面板没有水平居中').toBeLessThanOrEqual(1)
    expect(geo.top).toBe(32)
    expect(geo.border).toBe('1px solid rgb(18, 18, 18)')
    expect(geo.bg).toBe('rgb(255, 255, 255)')
  })

  test('三种关法：关闭按钮、Esc、点遮罩；点面板里面不会关', { tag: '@smoke' }, async ({ window }) => {
    const openIt = async () => {
      await window.getByTestId('settings-open').click()
      await expect(panel(window)).toBeVisible()
    }

    await openIt()
    await window.getByTestId('settings-close').click()
    await expect(panel(window)).toHaveCount(0)

    await openIt()
    await window.keyboard.press('Escape')
    await expect(panel(window)).toHaveCount(0)

    await openIt()
    // 点面板里不是控件的地方（标题）：还开着
    await panel(window).locator('h1').click()
    await expect(panel(window)).toBeVisible()
    await clickBackdrop(window)
    await expect(panel(window)).toHaveCount(0)
  })

  /** 在输入框里按 Esc 也关：浮层的 Esc 不该因为焦点在哪而失灵 */
  test('焦点在输入框里时 Esc 一样能关', async ({ window }) => {
    await window.getByTestId('settings-open').click()
    await window.getByTestId('api-key-input').click()
    await expect(window.getByTestId('api-key-input')).toBeFocused()
    await window.keyboard.press('Escape')
    await expect(panel(window)).toHaveCount(0)
  })

  for (const tab of ['vocab', 'review'] as const) {
    test(`从「${tab === 'vocab' ? '生词本' : '复习'}」打开，三种关法关掉后都还在那一页`, async ({ window }) => {
      const page = window.getByTestId(`${tab}-page`)
      await window.getByTestId(`tab-${tab}`).click()
      await expect(page).toBeVisible()
      /*
        给这一页的根节点打个记号：页面要是在设置开关的过程中被卸载又重新挂载过，
        新的节点上不会有它——"还在原页面"不能只看导航上哪个字是粗的。
      */
      await page.evaluate((el) => el.setAttribute('data-e2e-mark', 'same-node'))

      const closers = [
        () => window.getByTestId('settings-close').click(),
        () => window.keyboard.press('Escape'),
        () => clickBackdrop(window),
      ]
      for (const closeIt of closers) {
        await window.getByTestId('settings-open').click()
        await expect(panel(window)).toBeVisible()
        // 开着的时候底下那一页还在，导航上它仍是当前页
        await expect(page).toBeVisible()
        await expect(window.getByTestId(`tab-${tab}`)).toHaveAttribute('data-active', 'true')

        await closeIt()
        await expect(panel(window)).toHaveCount(0)
        await expect(window.getByTestId('tabs')).toHaveAttribute('data-active', tab)
        await expect(page).toBeVisible()
        await expect(page, '这一页在设置开关的过程中被重新挂载了').toHaveAttribute('data-e2e-mark', 'same-node')
      }
    })
  }

  test('焦点：打开时进面板，三种关法关掉后都回到「设置」按钮', async ({ window }) => {
    const opener = window.getByTestId('settings-open')
    const closers = [
      () => window.getByTestId('settings-close').click(),
      () => window.keyboard.press('Escape'),
      () => clickBackdrop(window),
    ]
    for (const closeIt of closers) {
      await opener.click()
      await expect(panel(window)).toBeFocused()
      await closeIt()
      await expect(panel(window)).toHaveCount(0)
      await expect(opener).toBeFocused()
    }

    // 纯键盘走一遍：回车打开，Esc 关，焦点回来，再按回车又能打开
    await window.keyboard.press('Enter')
    await expect(panel(window)).toBeFocused()
    await window.keyboard.press('Escape')
    await expect(opener).toBeFocused()
  })

  test('Tab 圈在面板里：两个方向都绕回来，走不到被盖住的页面上', async ({ window }) => {
    await window.getByTestId('settings-open').click()
    await expect(panel(window)).toBeFocused()
    const inPanel = () =>
      window.evaluate(() =>
        Boolean(document.activeElement?.closest('[data-testid="settings-panel"]')),
      )
    const activeId = () => window.evaluate(() => document.activeElement?.getAttribute('data-testid') ?? null)

    // 第一下 Tab 落在面板里的第一个控件：关闭按钮
    await window.keyboard.press('Tab')
    expect(await activeId()).toBe('settings-close')
    // 从第一个往回走，绕到最后一个：最底下那个开关
    await window.keyboard.press('Shift+Tab')
    expect(await activeId()).toBe('study-beep')
    // 从最后一个往前走，绕回第一个
    await window.keyboard.press('Tab')
    expect(await activeId()).toBe('settings-close')

    // 一路 Tab 走满一圈多：没有一步落在面板外面
    const seen = new Set<string | null>()
    for (let i = 0; i < 40; i++) {
      await window.keyboard.press('Tab')
      expect(await inPanel(), `第 ${i + 1} 下 Tab 走出了面板`).toBe(true)
      seen.add(await activeId())
    }
    expect(seen.has('study-beep') && seen.has('settings-close'), '一圈没有走完').toBe(true)

    // 刚打开就按 Shift+Tab（焦点还在面板本身上）：落到最后一个，不是跑到页面上去
    await window.keyboard.press('Escape')
    await window.getByTestId('settings-open').click()
    await window.keyboard.press('Shift+Tab')
    expect(await activeId()).toBe('study-beep')
  })

  /**
   * 跟读页在 window 上听空格（播放 / 暂停）。浮层开着时空格是给浮层里的按钮用的：
   * 既不能让底下的视频动，也不能被那边 preventDefault 掉、害得按钮按不下去。
   */
  test('浮层开着时空格归浮层里的按钮，底下的视频不跟着播', async ({ window }) => {
    await open(window)
    await expect(window.getByTestId('player-status')).not.toHaveAttribute('data-status', 'playing')

    await window.getByTestId('settings-open').click()
    const sw = window.getByTestId('study-beep')
    await sw.focus()
    await window.keyboard.press('Space')
    await expect(sw, '空格没有按下浮层里的开关').toHaveAttribute('aria-checked', 'true')
    await expect(window.getByTestId('player-status')).not.toHaveAttribute('data-status', 'playing')

    // 关掉之后空格还给跟读页
    await window.keyboard.press('Escape')
    await window.evaluate(() => (document.activeElement as HTMLElement | null)?.blur())
    await window.keyboard.press('Space')
    await expect(window.getByTestId('player-status')).toHaveAttribute('data-status', 'playing')
  })

  test('三组，每组的行和设计稿一致', async ({ window }) => {
    await window.getByTestId('settings-open').click()
    const page = panel(window)

    const sections = await page.locator('.settings-section').evaluateAll((els) =>
      els.map((el) => ({
        title: el.querySelector('h2')?.textContent,
        rows: [...el.querySelectorAll('.setting-title')].map((t) => t.textContent),
      })),
    )
    expect(sections).toEqual([
      { title: '跟读', rows: ['录音最多占用', '长句从哪里切开'] },
      // 「AI 解词记录」是设计稿之外保留的功能
      { title: '查词与 AI', rows: ['AI 服务', '关于我', 'AI 解词记录', '朗读语音'] },
      // 「每天最多复习」同上
      { title: '复习与目标', rows: ['复习节奏', '每天最多复习', '每日目标', '达成目标时响一声'] },
    ])

    // 每一行都有一句说明
    const rows = page.locator('.setting-row')
    const n = await rows.count()
    for (let i = 0; i < n; i++) await expect(rows.nth(i).locator('.setting-desc')).not.toBeEmpty()

    // 每组上面一条 2px 的墨线
    const border = await page
      .locator('.settings-section')
      .first()
      .evaluate((el) => {
        const s = getComputedStyle(el)
        return `${s.borderTopWidth} ${s.borderTopStyle} ${s.borderTopColor}`
      })
    expect(border).toBe('2px solid rgb(18, 18, 18)')
  })

  /**
   * v2.2 取消了录音开关：录音改成跟读时手动开始和结束。
   * 自动跟读 v2.3 加回来了，但放在跟读控制里（tests/e2e/auto-shadow.spec.ts），设置里仍然没有那一组。
   */
  test('设置里没有「自动跟读」那一组，也没有录音开关', async ({ window }) => {
    await window.getByTestId('settings-open').click()
    const page = panel(window)
    await expect(page).toBeVisible()
    await expect(window.getByTestId('vad-settings')).toHaveCount(0)
    await expect(window.getByTestId('vad-enabled')).toHaveCount(0)
    await expect(window.getByTestId('record-enabled')).toHaveCount(0)
    await expect(page).not.toContainText('自动跟读')
    // 录音的上限和清理还在
    await expect(window.getByTestId('record-max-options')).toBeVisible()
    await expect(window.getByTestId('record-clear')).toHaveText('清理全部录音')
  })

  /**
   * 组件规范：多选一一律分段选择，开和关一律滑动开关，主要按钮每屏最多一个。
   * 量的是角色和计算样式——className 对了而长相不对，用户看到的还是错的。
   */
  test('控件种类：多选一是分段选择，开关是滑动开关，实色主按钮只有「保存」一个', async ({ window }) => {
    await window.getByTestId('settings-open').click()
    const page = panel(window)

    // 四组分段选择，选中项墨色实底白字
    for (const [label, selected] of [
      ['录音最多占用', '500 MB'],
      ['服务商', 'OpenAI 兼容'],
      ['复习节奏', '按记忆曲线'],
      ['每日目标', '不设'],
    ] as const) {
      const group = page.getByRole('group', { name: label })
      await expect(group, `「${label}」不是分段选择`).toBeVisible()
      const on = group.locator('button[aria-pressed="true"]')
      await expect(on).toHaveCount(1)
      await expect(on).toHaveText(selected)
      expect(await on.evaluate((el) => getComputedStyle(el).backgroundColor)).toBe('rgb(18, 18, 18)')
      expect(await on.evaluate((el) => getComputedStyle(el).color)).toBe('rgb(255, 255, 255)')
    }
    await expect(page.locator('input[type="radio"], input[type="checkbox"]')).toHaveCount(0)

    // 开关：36×20 的方角框，关着白底灰边灰块，开了变墨色实底、白块滑到右边（离外沿都是 4px）
    const sw = window.getByTestId('study-beep')
    await expect(sw).toHaveAttribute('role', 'switch')
    await sw.scrollIntoViewIfNeeded()
    const box = (await sw.boundingBox())!
    expect([Math.round(box.width), Math.round(box.height)]).toEqual([36, 20])
    const swLook = () =>
      sw.evaluate((el) => {
        const cs = getComputedStyle(el)
        const knob = getComputedStyle(el.querySelector('.slide-switch-knob')!)
        return {
          radius: cs.borderRadius,
          border: `${cs.borderTopWidth} ${cs.borderTopStyle} ${cs.borderTopColor}`,
          bg: cs.backgroundColor,
          knob: `${knob.width} ${knob.height} ${knob.borderRadius} ${knob.backgroundColor}`,
        }
      })
    await window.mouse.move(0, 0)
    expect(await swLook()).toEqual({
      radius: '3px',
      border: '1px solid rgb(143, 143, 143)',
      bg: 'rgb(255, 255, 255)',
      knob: '12px 12px 1px rgb(143, 143, 143)',
    })
    const knobOffset = () =>
      sw.evaluate((el) =>
        Math.round(el.querySelector('.slide-switch-knob')!.getBoundingClientRect().left - el.getBoundingClientRect().left),
      )
    await expect.poll(knobOffset).toBe(4)
    await sw.click()
    await expect(sw).toHaveAttribute('aria-checked', 'true')
    await expect.poll(knobOffset).toBe(20)
    await window.mouse.move(0, 0)
    await expect
      .poll(swLook)
      .toEqual({
        radius: '3px',
        border: '1px solid rgb(18, 18, 18)',
        bg: 'rgb(18, 18, 18)',
        knob: '12px 12px 1px rgb(255, 255, 255)',
      })

    // 把能出现的按钮都摆出来，再数实色底的：只有 AI 服务的「保存」
    await window.getByTestId('about-me-edit').click()
    const solid = await page.locator('button').evaluateAll((els) =>
      els
        .filter((el) => !el.classList.contains('seg-btn') && el.getAttribute('role') !== 'switch')
        .filter((el) => getComputedStyle(el).backgroundColor === 'rgb(18, 18, 18)')
        .map((el) => el.getAttribute('data-testid')),
    )
    expect(solid).toEqual(['settings-save'])
  })

  test('每一行的标题左对齐，控件不超出面板的右边', async ({ window }) => {
    await window.getByTestId('settings-open').click()
    const geo = await panel(window).evaluate((page) => {
      const pad = parseFloat(getComputedStyle(page).paddingRight)
      const right = page.getBoundingClientRect().right - pad
      return {
        pad,
        lefts: [...page.querySelectorAll('h1, .setting-title, .settings-section h2')].map((el) =>
          Math.round(el.getBoundingClientRect().left),
        ),
        overflow: [...page.querySelectorAll('.setting-row > *, .settings-head-side')]
          .filter((el) => el.getBoundingClientRect().right > right + 0.5)
          .map((el) => el.getAttribute('data-testid') ?? el.className),
      }
    })
    expect(geo.pad).toBe(36)
    expect(new Set(geo.lefts).size, `标题的左边界不齐：${geo.lefts.join(', ')}`).toBe(1)
    expect(geo.overflow, '这些控件伸出了面板右边').toEqual([])
  })

  /**
   * 最小窗口下内容比窗口高：**面板里面滚**，遮罩和底下的页面不动，
   * 标题和关闭按钮一直在。
   */
  test('内容超过窗口高度时只有面板里面滚：遮罩不滚，关闭按钮一直够得着', async ({ window, app }) => {
    const [w, h] = await app.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows()[0]
      const [mw, mh] = win.getMinimumSize()
      win.setSize(mw, mh)
      return [mw, mh]
    })
    await expect.poll(() => window.evaluate(() => globalThis.window.innerWidth)).toBe(w)
    await window.getByTestId('settings-open').click()
    await expect(panel(window)).toBeVisible()

    const read = () =>
      window.evaluate(() => {
        const q = (id: string) => document.querySelector(`[data-testid="${id}"]`)!
        const body = q('settings-body')
        const mask = q('settings-backdrop')
        const d = q('settings-panel').getBoundingClientRect()
        return {
          docX: document.documentElement.scrollWidth - globalThis.window.innerWidth,
          bodyX: body.scrollWidth - body.clientWidth,
          bodyScrollable: body.scrollHeight - body.clientHeight,
          bodyOverflowY: getComputedStyle(body).overflowY,
          bodyTop: body.scrollTop,
          maskScrollable: mask.scrollHeight - mask.clientHeight,
          maskTop: mask.scrollTop,
          appTop: q('app-body').scrollTop,
          docTop: document.documentElement.scrollTop,
          panel: [d.top, globalThis.window.innerHeight - d.bottom],
        }
      })

    const before = await read()
    expect(before.docX, `${w}×${h} 下整页出现了横向滚动`).toBeLessThanOrEqual(1)
    expect(before.bodyX, `${w}×${h} 下面板里出现了横向滚动`).toBeLessThanOrEqual(1)
    expect(before.bodyOverflowY).toBe('auto')
    expect(before.bodyScrollable, '这个窗口高度下内容本该放不下').toBeGreaterThan(100)
    expect(before.maskScrollable, '遮罩自己能滚').toBeLessThanOrEqual(0)
    // 面板整个在窗口里，上下各留 32px
    expect(before.panel).toEqual([32, 32])

    const last = window.getByTestId('study-beep')
    await last.scrollIntoViewIfNeeded()
    await expect(last).toBeInViewport()

    const after = await read()
    expect(after.bodyTop, '滚的不是面板里面那一块').toBeGreaterThan(100)
    expect([after.maskTop, after.appTop, after.docTop], '遮罩或底下的页面跟着滚了').toEqual([0, 0, 0])
    expect(after.panel, '面板本身被滚动带走了').toEqual([32, 32])
    // 标题和关闭按钮不跟着滚走
    await expect(panel(window).locator('h1')).toBeInViewport()
    await expect(window.getByTestId('settings-close')).toBeInViewport()
    await window.getByTestId('settings-close').click()
    await expect(panel(window)).toHaveCount(0)
  })

  test('设置浮层的样子（留档截图）', async ({ window }) => {
    await window.getByTestId('settings-open').click()
    await expect(panel(window)).toBeVisible()
    await shoot(window, 'settings-dialog-top')
    await window.getByTestId('study-beep').scrollIntoViewIfNeeded()
    await shoot(window, 'settings-dialog-bottom')
  })
})

/** 别处的「去设置」入口打开的也是这个浮层，关掉后焦点回到那个入口 */
test.describe('查词卡片里的「打开设置」', () => {
  test.use({ llmConfigured: false })

  test('打开的是同一个浮层；关掉后还在跟读页，焦点回到那个按钮', async ({ window }) => {
    await open(window)
    await selectText(window, 'college')
    await expect(window.getByTestId('lookup-card')).toHaveAttribute('data-status', 'ready')
    await window.getByTestId('lookup-ai').click()
    const entry = window.getByTestId('lookup-open-settings')
    await expect(entry).toBeVisible()

    await entry.click()
    const dialog = window.getByRole('dialog', { name: '设置' })
    await expect(dialog).toBeVisible()
    await expect(dialog).toBeFocused()
    // 底下还是跟读页，卡片没有被收走
    await expect(window.getByTestId('tab-play')).toHaveAttribute('data-active', 'true')
    await expect(entry).toBeVisible()

    await window.keyboard.press('Escape')
    await expect(dialog).toHaveCount(0)
    await expect(window.getByTestId('transcript')).toBeVisible()
    await expect(entry).toBeFocused()
  })
})

/** 朗读语音那一行：把用的是哪个系统语音说出来；没有英语语音时如实报告 */
test('朗读语音：有英语语音时显示语音名，没有时说没有', async ({ window }) => {
  await window.getByTestId('settings-open').click()
  const row = window.getByTestId('audio-settings')
  await expect(row).toContainText('用系统自带的英语语音。')
  await expect(row).not.toHaveAttribute('data-voice', 'loading')

  if ((await row.getAttribute('data-voice')) === 'ready') {
    await expect(window.getByTestId('voice-sample')).not.toBeEmpty()
    await expect(window.getByTestId('no-english-voice')).toHaveCount(0)
  } else {
    await expect(window.getByTestId('no-english-voice')).toContainText('没有英语朗读语音')
    await expect(window.getByTestId('voice-sample')).toHaveCount(0)
  }
})
