import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { insertBulkVocab } from '../fixtures/bulk-vocab'
import { SCREENSHOT_DIR, test, expect, selectFirstWord, shoot, unhover, writeDb, fillUrl } from './fixtures'

/**
 * 顶栏（v2-M5 §7.1 第 1 条 / §7.3；v2.2 改成报纸式的两行报头）。
 *
 * 第一行三格：左「今日已练 12:30」、中间报头 Rami、右「设置」；
 * 第二行是页面导航「跟读 / 生词本 / 复习 N」，上面一条细线、下面一条双线。
 *
 * 这一组盯的是**隐藏原生标题栏之后多出来的那几条约束**——它们一条都不会
 * 在别的用例里暴露出来，坏掉的表现全是"看起来好好的，但是……"：
 *
 * | 坏掉的东西 | 用户看到的 | 哪条用例抓它 |
 * |---|---|---|
 * | 顶栏少了 `-webkit-app-region: drag` | 窗口**彻底拖不动** | 「顶栏空白处是拖动区域」 |
 * | 某个控件少了 `no-drag` | 那个按钮**点不动**，不报错 | 「顶栏里每个可点的东西都 no-drag」 |
 * | 左边没给红黄绿留位置 | 按钮**压在「今日已练」上** | 「左上角给红黄绿留出了位置」 |
 *
 * ⚠️ **"拖一下窗口真的会动"这件事，自动化测不到。**
 * 拖动是 AppKit 在浏览器进程那一侧处理的：渲染进程把 draggable region 报上去，
 * 真实的 mouse-down 落在那片区域时由系统接管。Playwright 的点击是 CDP 合成的
 * 输入事件，直接送进渲染进程，绕过了 AppKit——所以合成拖拽**永远**不会让
 * 窗口移动，哪怕 CSS 完全正确。这里能验的是"CSS 规则真的落在了那些元素上"，
 * 加上"那些控件仍然点得动"；**真的拖得动窗口**这件事只能人手试。
 *
 * 同理，红黄绿按钮本身也不在截图里（AppKit 画在网页之外），
 * 它们和顶栏对不对齐只能人眼看，见 electron/main/index.ts 的
 * trafficLightPosition 注释。
 */

/** 读一个元素身上最终生效的 -webkit-app-region */
const appRegion = (page: import('@playwright/test').Page, testId: string) =>
  page.getByTestId(testId).evaluate(
    (el) =>
      getComputedStyle(el).getPropertyValue('-webkit-app-region').trim() ||
      // 有的 Chromium 版本只在驼峰属性上暴露它
      (getComputedStyle(el) as unknown as Record<string, string>).webkitAppRegion ||
      '',
  )

test('顶栏空白处是拖动区域（没有它窗口彻底拖不动）', async ({ window }) => {
  expect(await appRegion(window, 'topbar')).toBe('drag')
})

const CLICKABLE = ['today-open', 'app-brand', 'settings-open', 'tab-play', 'tab-vocab', 'tab-review']

test('顶栏里每个可点的东西都是 no-drag（否则它们点不动）', async ({ window }) => {
  for (const id of CLICKABLE) {
    expect(await appRegion(window, id), `${id} 落在拖动区域里，点不动`).toBe('no-drag')
  }
  // 浮层画在顶栏的子树里，它和它里面的按钮同样不能被拖动区吃掉
  await window.getByTestId('today-open').click()
  for (const id of ['today-panel', 'study-toggle', 'study-goal-30', 'checkin-clear']) {
    expect(await appRegion(window, id), `${id} 落在拖动区域里，点不动`).toBe('no-drag')
  }
})

/**
 * 上面那条验的是"CSS 写对了"。这条验的是**真的还能点**——
 * 两条都要：app-region 只是已知的一种挡路方式，顶栏改布局时
 * 还可能被别的东西盖住（z-index、浮层、透明的兜底层）。
 */
test('顶栏里的导航、今日已练、报头、设置都点得动', { tag: '@smoke' }, async ({ window }) => {
  await window.getByTestId('tab-vocab').click()
  await expect(window.getByTestId('tabs')).toHaveAttribute('data-active', 'vocab')

  await window.getByTestId('tab-review').click()
  await expect(window.getByTestId('tabs')).toHaveAttribute('data-active', 'review')

  // 报头：点它回到跟读页
  await window.getByTestId('app-brand').click()
  await expect(window.getByTestId('tabs')).toHaveAttribute('data-active', 'play')
  await expect(window.getByTestId('url-input')).toBeVisible()

  // 今日已练浮层：它画在顶栏里，最容易被 drag 区域吃掉的就是它。里面的按钮也要真的有反应
  await window.getByTestId('today-open').click()
  await expect(window.getByTestId('today-panel')).toBeVisible()
  await window.getByTestId('study-toggle').click()
  await expect(window.getByTestId('study-timer')).toHaveAttribute('data-running', 'true')
  await window.getByTestId('study-toggle').click()
  await expect(window.getByTestId('study-timer')).toHaveAttribute('data-running', 'false')
  await window.getByTestId('study-goal-30').click()
  await expect(window.getByTestId('study-goal-30')).toHaveAttribute('data-on', 'true')
  await window.keyboard.press('Escape')
  await expect(window.getByTestId('today-panel')).toHaveCount(0)

  await window.getByTestId('settings-open').click()
  await expect(window.getByTestId('settings-panel')).toBeVisible()
})

/**
 * 可点的东西是真的 `<button>`，悬停要有变化（组件规范）。
 * 它们长得像一行字——没有光标和悬停变化的话，没人知道能点。
 */
test('顶栏里可点的都是真按钮：手形光标，悬停变色', async ({ window }) => {
  for (const id of ['today-open', 'app-brand', 'settings-open', 'tab-vocab']) {
    const el = window.getByTestId(id)
    expect(await el.evaluate((e) => e.tagName), `${id} 不是 <button>`).toBe('BUTTON')
    expect(await el.evaluate((e) => getComputedStyle(e).cursor), `${id} 不是手形光标`).toBe('pointer')

    // 基线必须在没有悬停的状态下读（BACKLOG #54）
    await unhover(window)
    const before = await el.evaluate((e) => getComputedStyle(e).color)
    await el.hover()
    const after = await el.evaluate((e) => getComputedStyle(e).color)
    expect(after, `${id} 悬停时没有变化`).not.toBe(before)
  }
})

/**
 * 左上角是给 macOS 红黄绿按钮的。
 *
 * 那三个按钮是原生的、画在网页内容之外，**截图和 DOM 里都看不到它们**，
 * 所以这里只能从反面验：左上角那个「今日已练」必须退到按钮簇右边。
 * 按钮簇从 x=19 排到约 x=72（trafficLightPosition + 三个 12px 按钮和间距），
 * 要求它的左边界 ≥ 80——留几 px 余量，不卡在 72 那个边上。
 */
test('左上角给红黄绿留出了位置，「今日已练」不会被压住', async ({ window }) => {
  const today = await window.getByTestId('today-open').boundingBox()
  expect(today).not.toBeNull()
  expect(
    today!.x,
    `「今日已练」的左边界在 ${Math.round(today!.x)}px，红黄绿按钮会压在它上面`,
  ).toBeGreaterThanOrEqual(80)

  // 顶栏钉在最上面——红黄绿的竖直位置是按这个配的
  const bar = await window.getByTestId('topbar').boundingBox()
  expect(bar!.y).toBe(0)
})

/**
 * 报头的结构（对照 Shadow.dc.html 的 <header>）。
 *
 * 量几何而不是量 className：两行有没有真的排成两行、报头在不在正中、
 * 导航上下那两条线在不在，都是用户看到的东西。
 */
test('两行报头：今日已练在左、报头居中、设置在右；导航另起一行，上细线下双线', async ({ window }) => {
  const box = async (id: string) => (await window.getByTestId(id).boundingBox())!
  const bar = await box('topbar')
  const today = await box('today-open')
  const brand = await box('app-brand')
  const settings = await box('settings-open')
  const tabs = await box('tabs')

  await expect(window.getByTestId('today-open')).toHaveText('今日已练 0:00')
  await expect(window.getByTestId('app-brand')).toHaveText('Rami')
  await expect(window.getByTestId('settings-open')).toHaveText('设置')

  // 第一行：左中右
  expect(today.x + today.width).toBeLessThan(brand.x)
  expect(brand.x + brand.width).toBeLessThan(settings.x)
  // 报头在窗口正中（±1px）
  expect(Math.abs(brand.x + brand.width / 2 - (bar.x + bar.width / 2))).toBeLessThanOrEqual(1)
  // 两边的小字和报头的下沿对齐（±2px：小字有自己的行高）
  expect(Math.abs(today.y + today.height - (brand.y + brand.height))).toBeLessThanOrEqual(2)
  expect(Math.abs(settings.y + settings.height - (brand.y + brand.height))).toBeLessThanOrEqual(2)

  // 第二行：导航在报头下面，三个标签整体居中
  expect(tabs.y).toBeGreaterThanOrEqual(brand.y + brand.height)
  const first = await box('tab-play')
  const last = await box('tab-review')
  const mid = (first.x + last.x + last.width) / 2
  expect(Math.abs(mid - (bar.x + bar.width / 2)), '导航没有居中').toBeLessThanOrEqual(1)
  expect(first.y).toBe(last.y)

  const style = await window.getByTestId('tabs').evaluate((el) => {
    const s = getComputedStyle(el)
    return {
      top: `${s.borderTopWidth} ${s.borderTopStyle} ${s.borderTopColor}`,
      bottom: `${s.borderBottomWidth} ${s.borderBottomStyle} ${s.borderBottomColor}`,
    }
  })
  expect(style).toEqual({ top: '1px solid rgb(18, 18, 18)', bottom: '3px double rgb(18, 18, 18)' })

  // 报头用品牌字 Bodoni Moda Bold（随应用打包，见 index.css 顶部的 @font-face），约 34px
  const brandFont = await window.getByTestId('app-brand').evaluate(async (el) => {
    const s = getComputedStyle(el)
    await document.fonts.ready
    return {
      size: s.fontSize,
      family: s.fontFamily,
      weight: s.fontWeight,
      variation: s.fontVariationSettings,
      // 只写在 font-family 里不算数：字体文件没加载上会悄悄退回系统的 Bodoni 72
      loaded: [...document.fonts].some((f) => f.family.replace(/"/g, '') === 'Bodoni Moda' && f.status === 'loaded'),
    }
  })
  expect(brandFont.size).toBe('34px')
  expect(brandFont.family.startsWith('"Bodoni Moda"')).toBe(true)
  expect(brandFont.weight).toBe('700')
  expect(brandFont.variation).toBe('"opsz" 11')
  expect(brandFont.loaded, '品牌字文件没加载上，报头退回了系统字体').toBe(true)
})

test('导航：第一个标签叫「跟读」，当前页加粗，别的不加粗；首屏时三项都不加粗', async ({ window }) => {
  await expect(window.getByTestId('tab-play')).toHaveText('跟读')
  await expect(window.getByTestId('tab-vocab')).toHaveText('生词本')
  await expect(window.getByTestId('tab-review')).toHaveText('复习')
  await expect(window.getByTestId('tabs')).not.toContainText('播放')

  const weight = (id: string) => window.getByTestId(id).evaluate((el) => getComputedStyle(el).fontWeight)
  // 首屏（还没有视频）：设计稿 Main 的三项都是灰字，「跟读」从加载画面起才加粗
  expect(await weight('tab-play')).toBe('400')
  expect(await weight('tab-vocab')).toBe('400')
  expect(await weight('tab-review')).toBe('400')
  await expect(window.getByTestId('tab-play')).toHaveAttribute('aria-current', 'page')

  await window.getByTestId('tab-vocab').click()
  expect(await weight('tab-vocab')).toBe('700')
  expect(await weight('tab-play')).toBe('400')

  // 导航不是分段控件了：没有底色、没有胶囊
  const bg = await window.getByTestId('tab-vocab').evaluate((el) => getComputedStyle(el).backgroundColor)
  expect(bg).toBe('rgba(0, 0, 0, 0)')
})

/**
 * 原来顶栏右侧常驻五样：计时读数、状态文字、「开始学习」、「打卡」、「设置」。
 * 现在合并成左上角「今日已练」一个入口——首屏不该再有一个抢眼的外围功能。
 */
test('顶栏上没有「开始学习」「打卡」这些常驻按钮了', async ({ window }) => {
  const bar = window.getByTestId('topbar')
  await expect(bar).not.toContainText('开始学习')
  await expect(bar).not.toContainText('打卡')
  await expect(window.getByTestId('checkin-open')).toHaveCount(0)
  await expect(window.getByTestId('study-goal-open')).toHaveCount(0)
  // 整条顶栏只有六个可点的东西
  const ids = await bar.locator('button').evaluateAll((els) => els.map((el) => el.getAttribute('data-testid')))
  expect(ids.sort()).toEqual([...CLICKABLE].sort())
  // 没有实色底的按钮
  const solid = await bar
    .locator('button')
    .evaluateAll((els) => els.filter((el) => getComputedStyle(el).backgroundColor !== 'rgba(0, 0, 0, 0)').length)
  expect(solid).toBe(0)
})

/**
 * 留档截图：设计稿的基准宽度 1440，顶栏单独来一张特写。
 *
 * 断言只能验到"图真的生成了"——顶栏长得对不对是人看的。
 * 这张图里**没有红黄绿**，原因见文件头。
 */
test('顶栏的样子（留档截图）', async ({ window, app }) => {
  await app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0].setSize(1440, 900)
  })
  await fillUrl(window, 'https://www.youtube.com/watch?v=UF8uR6Z6KLc')
  await window.getByTestId('load-button').click()
  await expect(window.locator('[data-testid="transcript"][data-status="ready"]')).toBeVisible()

  const full = await shoot(window, 'topbar-page-1440')
  expect(existsSync(full)).toBe(true)

  // 顶栏特写：整宽 × 顶上 110px（两行）
  const zoom = join(SCREENSHOT_DIR, 'topbar-zoom.png')
  await window.screenshot({ path: zoom, clip: { x: 0, y: 0, width: 1440, height: 110 } })
  expect(existsSync(zoom)).toBe(true)
})

/**
 * 复习的到期数。
 *
 * 这里只验**冷启动就有数**这一件事：缺的是"应用一起来就读一次"——在补上那一行之前，
 * 停在跟读页时 summary.due 一直是 0，数字根本不出现（vocab.spec 那条是先去了
 * 生词本页、load() 被那一页触发过，所以它一直是绿的，抓不到这个缺口）。
 */
test('冷启动停在跟读页，复习的到期数也有（不用先去生词本）', async ({ window }) => {
  // 收藏一个词。**全程待在播放页**——不碰生词本、不碰复习页，
  // 也就没有任何一处会替我们调 vocab 的 load()
  await fillUrl(window, 'https://www.youtube.com/watch?v=UF8uR6Z6KLc')
  await window.getByTestId('load-button').click()
  await expect(window.locator('[data-testid="transcript"][data-status="ready"]')).toBeVisible()
  await selectFirstWord(window)
  await expect(window.getByTestId('lookup-card')).toHaveAttribute('data-status', 'ready')
  await window.getByTestId('lookup-save').click()
  await expect(window.getByTestId('lookup-save')).toHaveAttribute('data-saved', 'true')

  // 重新加载 = 一次冷启动：库里已经有一条到期的，界面从零开始
  await window.reload()
  await expect(window.getByTestId('tabs')).toHaveAttribute('data-active', 'play')
  await expect(
    window.getByTestId('tab-due-count'),
    '冷启动停在跟读页时复习的到期数是空的——没有人在应用起来时读一次 summary',
  ).toHaveText('1')
})

/** 到期数是跟在「复习」后面的**纯数字**，不是胶囊（设计稿） */
test('复习的到期数是纯数字：没有底色、没有圆角，和字同色', async ({ window, userDataDir }) => {
  writeDb(userDataDir, (db) => insertBulkVocab(db, { count: 6 }))
  await window.reload()
  const due = window.getByTestId('tab-due-count')
  await expect(due).toHaveText('6')
  await expect(window.getByTestId('tab-review')).toHaveText(/^复习\s*6$/)

  const look = await due.evaluate((el) => {
    const s = getComputedStyle(el)
    return { bg: s.backgroundColor, pad: s.paddingLeft, color: s.color }
  })
  const tabColor = await window.getByTestId('tab-review').evaluate((el) => getComputedStyle(el).color)
  expect(look).toEqual({ bg: 'rgba(0, 0, 0, 0)', pad: '0px', color: tabColor })
})

/* ───────────────── 最窄窗口实测 ───────────────── */

type Page = import('@playwright/test').Page

/** 本地今天，`YYYY-MM-DD`。自己按本地年月日拼，不 import 被测代码（理由同 study.spec 的 todayHere） */
function todayHere(): string {
  const d = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/**
 * 顶栏在当前宽度下的几何检查。返回不满足的那几条的说明，空数组 = 全过。
 *
 * 1. 第一行：今日已练 → 报头 → 设置，间距都 ≥ 10px；
 * 2. 设置的右边不超出顶栏的内容区（右内边距）；
 * 3. 第二行：三个标签两两不相交、整组不超出顶栏的内容区；
 * 4. 每个可点的东西里的字**只排了一行**：数文字节点 `Range.getClientRects()` 的行顶
 *    （"不重叠但字换行了"这里抓）；
 * 另外回报 `document` 的横向溢出。
 */
async function topbarProblems(page: Page): Promise<{ core: string[]; overflow: number }> {
  return page.evaluate(() => {
    const MIN_GAP = 10
    const problems: string[] = []
    const q = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`)!
    const r = (id: string) => q(id).getBoundingClientRect()

    const bar = r('topbar')
    const cs = getComputedStyle(q('topbar'))
    const innerLeft = bar.left + parseFloat(cs.paddingLeft)
    const innerRight = bar.right - parseFloat(cs.paddingRight)

    // 1
    const row = ['today-open', 'app-brand', 'settings-open']
    for (let i = 1; i < row.length; i++) {
      const gap = r(row[i]).left - r(row[i - 1]).right
      if (gap < MIN_GAP) problems.push(`1 ${row[i - 1]}→${row[i]} 只剩 ${gap.toFixed(1)}px`)
    }
    // 2
    if (r('settings-open').right > innerRight + 0.5)
      problems.push(`2 设置超出 ${(r('settings-open').right - innerRight).toFixed(1)}px`)
    if (r('today-open').left < innerLeft - 0.5) problems.push('2 今日已练伸到了左内边距里')
    // 3
    const tabs = ['tab-play', 'tab-vocab', 'tab-review']
    for (let i = 1; i < tabs.length; i++) {
      if (r(tabs[i]).left < r(tabs[i - 1]).right + MIN_GAP)
        problems.push(`3 ${tabs[i - 1]} 和 ${tabs[i]} 挨得太近`)
    }
    if (r('tab-play').left < innerLeft - 0.5 || r('tab-review').right > innerRight + 0.5)
      problems.push('3 导航超出了顶栏')
    // 4
    for (const id of [...row, ...tabs]) {
      const tops: number[] = []
      const walker = document.createTreeWalker(q(id), NodeFilter.SHOW_TEXT)
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        if (!n.textContent?.trim()) continue
        const range = document.createRange()
        range.selectNodeContents(n)
        for (const rect of range.getClientRects()) if (rect.width > 0) tops.push(rect.top)
      }
      tops.sort((a, b) => a - b)
      let lines = tops.length > 0 ? 1 : 0
      for (let i = 1; i < tops.length; i++) if (tops[i] - tops[i - 1] > 4) lines++
      if (lines !== 1) problems.push(`4 ${id} 的字排了 ${lines} 行`)
    }
    return {
      core: problems,
      overflow: document.documentElement.scrollWidth - window.innerWidth,
    }
  })
}

/** 把窗口设成 w × h，等渲染进程的 innerWidth 真的落到 w（布局按新宽度落定） */
async function resizeTo(app: import('@playwright/test').ElectronApplication, page: Page, w: number, h = 820) {
  await app.evaluate(({ BrowserWindow }, [ww, hh]) => BrowserWindow.getAllWindows()[0].setSize(ww, hh), [w, h])
  await expect.poll(() => page.evaluate(() => window.innerWidth), { timeout: 5_000 }).toBe(w)
  // 再等一帧：innerWidth 先变，布局在下一帧才落
  await page.evaluate(() => new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res))))
}

/**
 * 最窄窗口实测：先把顶栏内容撑到最宽，逐页（三个页面；设置是盖在上面的浮层，
 * 不换页、顶栏不变，它自己在最小窗口下放不放得下由 settings-shadow.spec 量），
 * 在应用自己报的最小宽度下做上面四条断言，再往下扫出**临界宽度**
 * （断言第一次失败前的最窄宽度）——它离声明的 minWidth 有多远，就是余量。
 */
test('最窄窗口下顶栏不重叠、不换行，浮层整个在视口里，并量出临界宽度', async ({ window, app, userDataDir }) => {
  test.setTimeout(240_000)

  // ── 撑到最宽：10:05:30、复习到期数 4 位 ──
  await window.evaluate(() => globalThis.window.api.setStudyGoal(45 * 60_000))
  await window.evaluate(
    (day) => globalThis.window.api.addStudy([{ day, ms: 10 * 3_600_000 + 5 * 60_000 + 30_000 }]),
    todayHere(),
  )
  writeDb(userDataDir, (db) => insertBulkVocab(db, { count: 1200 }))
  await window.reload()
  await expect(window.getByTestId('today-open')).toHaveText('今日已练 10:05:30')
  await expect(window.getByTestId('tab-due-count')).toHaveText('1200')

  // 跟读页要"已加载视频"那个样子
  await fillUrl(window, 'https://www.youtube.com/watch?v=UF8uR6Z6KLc')
  await window.getByTestId('load-button').click()
  await expect(window.locator('[data-testid="transcript"][data-status="ready"]')).toBeVisible()

  const [declaredW, declaredH] = await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].getMinimumSize(),
  )
  expect(declaredW).toBeGreaterThan(0)

  type State = 'play' | 'vocab' | 'review'
  const enter = async (state: State) => {
    await window.getByTestId(`tab-${state}`).click()
    await expect(window.getByTestId('tabs')).toHaveAttribute('data-active', state)
    if (state === 'vocab')
      await expect(window.locator('[data-testid="vocab-page"][data-status="ready"]')).toBeVisible()
    if (state === 'review')
      await expect(window.locator('[data-testid="review-page"][data-status="ready"]')).toBeVisible()
  }
  const states: State[] = ['play', 'vocab', 'review']

  // ── 在声明的最小宽度下 ──
  await resizeTo(app, window, declaredW)
  for (const s of states) {
    await enter(s)
    const p = await topbarProblems(window)
    expect(p.core, `${declaredW}px / ${s}`).toEqual([])
    expect(p.overflow, `${declaredW}px / ${s} 出现横向溢出`).toBeLessThanOrEqual(1)
  }

  // ── 浮层整框在视口里（最矮的窗口下也成立），而且不用在里面滚 ──
  {
    await resizeTo(app, window, declaredW, declaredH)
    await enter('play')
    await window.getByTestId('today-open').click()
    await expect(window.locator('[data-testid="checkin-panel"][data-status="ready"]')).toBeVisible()
    const box = await window.getByTestId('today-panel').evaluate((el) => {
      const b = el.getBoundingClientRect()
      return {
        left: b.left,
        right: b.right,
        bottom: b.bottom,
        scrolls: el.scrollHeight - el.clientHeight,
        vw: globalThis.window.innerWidth,
        vh: globalThis.window.innerHeight,
      }
    })
    expect(box.left, '浮层左边出了视口').toBeGreaterThanOrEqual(0)
    expect(box.right, '浮层右边出了视口').toBeLessThanOrEqual(box.vw)
    expect(box.bottom, `浮层底边 ${box.bottom} 出了视口（${box.vh}）`).toBeLessThanOrEqual(box.vh)
    expect(box.scrolls, '最矮的窗口下浮层放不下、要在里面滚').toBeLessThanOrEqual(1)

    // 清零的确认框展开后会再高一截：仍然不出视口（放不下就在浮层里滚），「确认清除」够得着
    await window.getByTestId('checkin-clear').click()
    await expect(window.getByTestId('checkin-confirm')).toBeVisible()
    const bottom = await window.getByTestId('today-panel').evaluate((el) => el.getBoundingClientRect().bottom)
    expect(bottom).toBeLessThanOrEqual(box.vh)
    await window.getByTestId('checkin-confirm-ok').scrollIntoViewIfNeeded()
    await expect(window.getByTestId('checkin-confirm-ok')).toBeInViewport()
    await window.keyboard.press('Escape')
    await expect(window.getByTestId('today-panel')).toHaveCount(0)
  }

  // ── 量临界宽度：临时放开最小尺寸（只影响这个测试实例），每状态从声明宽度往下扫 ──
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setMinimumSize(500, 700))
  const FLOOR = 500
  const passesAt = async (w: number) => {
    await resizeTo(app, window, w)
    return (await topbarProblems(window)).core.length === 0
  }
  const perState: string[] = []
  let critical = FLOOR
  for (const s of states) {
    await resizeTo(app, window, declaredW)
    await enter(s)
    let w = declaredW
    // 粗扫：每次 −20px，找到第一个失败的宽度
    while (w - 20 >= FLOOR && (await passesAt(w - 20))) w -= 20
    let crit = w
    if (w - 20 >= FLOOR) {
      // 细找：在 (w−20, w) 之间逐像素
      for (let x = w - 1; x > w - 20; x--) {
        if (await passesAt(x)) crit = x
        else break
      }
    }
    // 再窄 1px 时先坏的是哪一条，一起记下来（看临界点卡在哪儿）
    let why = ''
    if (crit > FLOOR) {
      await resizeTo(app, window, crit - 1)
      why = `（${crit - 1}px：${(await topbarProblems(window)).core.join('；')}）`
    }
    perState.push(`${s}=${crit === FLOOR ? `≤${FLOOR}` : crit}${why}`)
    critical = Math.max(critical, crit)
  }
  await app.evaluate(
    ({ BrowserWindow }, [w, h]) => BrowserWindow.getAllWindows()[0].setMinimumSize(w, h),
    [declaredW, declaredH],
  )

  const summary = `临界宽度 ${critical}px（声明 minWidth ${declaredW}）：${perState.join('，')}`
  test.info().annotations.push({ type: '最窄窗口实测', description: summary })
  console.log(`[最窄窗口实测] ${summary}`)
  expect(critical, summary).toBeLessThanOrEqual(declaredW)
})
