import type { ElectronApplication, Locator, Page } from '@playwright/test'
import {
  expect,
  expectNoFocusRing,
  expectReadFromCache,
  expectVisibleFocusRing,
  goHome,
  loadVideo,
  readDb,
  selectFirstWord,
  shoot,
  test,
  writeDb,
} from './fixtures'

/**
 * 首屏的端到端（v2.2，设计稿 Main）：贴链接、「最近练过」、「从这些开始」。
 *
 * 「最近练过」就是原来播放页左侧那一列视频库（v2-M2 §4A.5）搬到了首屏：
 * 数据、从缓存打开、删除确认都是原来那一套，所以这一组里和它们有关的用例
 * 是从视频库那一组改写过来的。去掉的只有随那一列一起消失的东西
 * （勾选 + 删除所选、当前项高亮）。2026-12-14 起列表区固定四行高，
 * 标题最多两行（悬停看全名），超过四个用「更多 / 收起」，见「最近练过：固定四行高」那一组。
 *
 * 全部离线：字幕、播放器、LLM、词典都是替身，列表本身是纯本地查询。
 * `videos:list` / `videos:remove` 的 IPC 契约在 videos.spec.ts。
 *
 * ⚠️ 这一组的断言刻意**不只数元素个数**——凡是"能不能看见"，一律去量真实的可见性。
 */

const URL_A = 'https://www.youtube.com/watch?v=UF8uR6Z6KLc'
const URL_B = 'https://www.youtube.com/watch?v=NQSjGEYAbJE'

/** 加载一个视频，等到字幕就绪（人在播放视图里时会先回首屏） */
async function loadFromUrlBar(page: Page, url: string): Promise<void> {
  await loadVideo(page, url)
  await expect(page.locator('[data-testid="transcript"][data-status="ready"]')).toBeVisible()
}

/** 「最近练过」里某个视频的那一行 */
function item(page: Page, videoId: string): Locator {
  return page.locator(`[data-testid="library-item"][data-video-id="${videoId}"]`)
}

/** 回首屏，点某一行的「删除」（弹出确认框） */
async function askRemove(page: Page, videoId: string): Promise<void> {
  await goHome(page)
  await item(page, videoId).getByTestId('library-remove').click()
}

/** 库里现在有几个视频。只看界面的话，"删了但列表没刷新"和"没删"长得一样 */
function videoCount(userDataDir: string): number {
  return readDb(
    userDataDir,
    (db) => (db.prepare('SELECT COUNT(*) c FROM videos').get() as { c: number }).c,
  )
}

/** 界面上**看得见的**列表顺序（超过四个时先点「更多」展开，读全部） */
async function shownOrder(page: Page): Promise<string[]> {
  await goHome(page)
  const more = page.getByTestId('recent-more')
  if ((await more.count()) > 0 && (await more.textContent()) === '更多') await more.click()
  return page.getByTestId('library-item').evaluateAll((els) =>
    els.map((el) => el.getAttribute('data-video-id') ?? ''),
  )
}

async function resize(page: Page, app: ElectronApplication, width: number, height: number) {
  await app.evaluate(({ BrowserWindow }, [w, h]) => {
    BrowserWindow.getAllWindows()[0].setSize(w, h)
  }, [width, height])
  await expect.poll(() => page.evaluate(() => globalThis.window.innerWidth)).toBe(width)
}

test.describe('首屏的三块', () => {
  test('一打开就是首屏：大标题、说明、链接输入框和「加载」，光标已经在输入框里', { tag: '@smoke' }, async ({
    window,
  }) => {
    await expect(window.getByTestId('play-page')).toHaveAttribute('data-view', 'home')
    await expect(window.getByTestId('hero')).toHaveText('贴一个 YouTube 链接，开始跟读')
    await expect(window.getByTestId('home')).toContainText('选有人工字幕的视频，句子切得更准')
    await expect(window.getByTestId('url-input')).toBeFocused()
    await expect(window.getByTestId('load-button')).toHaveText('加载')

    // 播放视图整个藏着：没有视频时不画一个空播放器
    await expect(window.getByTestId('play-body')).not.toBeVisible()
    await expect(window.getByTestId('player-stage')).not.toBeVisible()
  })

  /** 主要按钮每屏最多一个：首屏上墨色实底的只有「加载」 */
  test('首屏只有「加载」一个主要按钮', async ({ window }) => {
    await window.getByTestId('url-input').fill(URL_A)
    const primaries = window.getByTestId('home').locator('button.ep-btn.primary')
    await expect(primaries).toHaveCount(1)
    await expect(primaries).toHaveText('加载')
    const bg = await primaries.evaluate((el) => getComputedStyle(el).backgroundColor)
    expect(bg).toBe('rgb(18, 18, 18)')
  })

  test('首屏只在「跟读」页显示，切到生词本和复习页都看不见', async ({ window }) => {
    const home = window.getByTestId('home')
    await expect(home).toBeVisible()

    await window.getByTestId('tab-vocab').click()
    // 播放页是 hidden 不是卸载，首屏仍然在 DOM 里——只数元素的话这条会假绿
    await expect(home).toHaveCount(1)
    await expect(home).not.toBeVisible()

    await window.getByTestId('tab-review').click()
    await expect(home).not.toBeVisible()

    await window.getByTestId('tab-play').click()
    await expect(home).toBeVisible()
  })

  test('原来左侧常驻的那一列视频库不在了', async ({ window }) => {
    await expect(window.getByTestId('video-library')).toHaveCount(0)
    await loadFromUrlBar(window, URL_A)
    await expect(window.getByTestId('video-library')).toHaveCount(0)
    // 播放视图里看不到「最近练过」——它只属于首屏
    await expect(window.getByTestId('recent-videos')).not.toBeVisible()
  })

  test('最小窗口下首屏不出横向滚动条，三块都排得下', async ({ window, app }) => {
    const [minW, minH] = await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0].getMinimumSize(),
    )
    await resize(window, app, minW, minH)
    await loadFromUrlBar(window, URL_A)
    await goHome(window)

    const overflow = await window.evaluate(() => {
      const body = document.querySelector('[data-testid="app-body"]') as HTMLElement
      return {
        doc: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        body: body.scrollWidth - body.clientWidth,
      }
    })
    expect(overflow.doc, '整个文档出现了横向滚动').toBeLessThanOrEqual(0)
    expect(overflow.body, '首屏出现了横向滚动').toBeLessThanOrEqual(0)

    // 「最近练过」仍然在右边一栏（没有被挤到下面去）
    const start = (await window.getByTestId('url-input').boundingBox())!
    const recent = (await window.getByTestId('recent-videos').boundingBox())!
    expect(recent.x).toBeGreaterThan(start.x + start.width)

    // 三组推荐仍然并排
    const groups = await window
      .getByTestId('starter-group')
      .evaluateAll((els) => els.map((el) => Math.round(el.getBoundingClientRect().top)))
    expect(new Set(groups).size, '三组推荐在最小窗口下折行了').toBe(1)

    expect(await shoot(window, 'home-min')).toBeTruthy()
  })
})

test('首屏左上角的「开始」是 13px，比别的小标题（11px）大两号', async ({ window }) => {
  const sizes = await window.evaluate(() => ({
    start: getComputedStyle(document.querySelector('[data-testid="start-label"]')!).fontSize,
    recent: getComputedStyle(document.querySelector('[data-testid="recent-videos"] .ep-label')!).fontSize,
  }))
  expect(sizes).toEqual({ start: '13px', recent: '11px' })
})

test.describe('最近练过', () => {
  test('还没加载过视频时，给出下一步该做什么', async ({ window }) => {
    const empty = window.getByTestId('library-empty')
    await expect(empty).toBeVisible()
    await expect(empty).toHaveText('还没有视频，快来学习吧😊')
    await expect(window.getByTestId('library-item')).toHaveCount(0)
  })

  test('加载过的视频出现在列表里，标题和时长都真的显示出来', { tag: '@smoke' }, async ({ window }) => {
    await loadFromUrlBar(window, URL_A)
    await goHome(window)

    const row = item(window, 'UF8uR6Z6KLc')
    await expect(row).toBeVisible()
    await expect(row.getByTestId('library-open')).toHaveText('FIXTURE UF8uR6Z6KLc')
    // 真的是时长，不是空元素或占位符
    await expect(row.getByTestId('library-duration')).toHaveText(/^\d+:\d{2}$/)
    await expect(window.getByTestId('library-empty')).toHaveCount(0)

    expect(await shoot(window, 'home-recent')).toBeTruthy()
  })

  /**
   * 字幕类型标在每一行上（评估报告 A1）：有没有人工字幕决定断句准不准，
   * 而以前要等加载完才看得出来。自动字幕那一种把后果直接说出来，而且换成警示色。
   */
  test.describe('字幕类型', () => {
    test('自动字幕：写明「断句可能不准」，整行是警示色', async ({ window }) => {
      await loadFromUrlBar(window, URL_A)
      await goHome(window)

      const row = item(window, 'UF8uR6Z6KLc')
      await expect(row).toHaveAttribute('data-caption-source', 'auto')
      await expect(row.getByTestId('library-source')).toHaveText('自动字幕，断句可能不准')
      const color = await row.getByTestId('library-meta').evaluate((el) => getComputedStyle(el).color)
      // --warn #8a5a00（组件规范的「提醒」色）。写死是故意的：要能抓到"警示色没生效"
      expect(color).toBe('rgb(138, 90, 0)')
    })

    test.describe('人工字幕', () => {
      test.use({ fixtureSource: 'manual' })

      test('人工字幕：只写「人工字幕」，普通的灰色小字', async ({ window }) => {
        await loadFromUrlBar(window, URL_A)
        await goHome(window)

        const row = item(window, 'UF8uR6Z6KLc')
        await expect(row).toHaveAttribute('data-caption-source', 'manual')
        await expect(row.getByTestId('library-source')).toHaveText('人工字幕')
        const color = await row
          .getByTestId('library-meta')
          .evaluate((el) => getComputedStyle(el).color)
        expect(color).toBe('rgb(90, 90, 90)')
      })
    })

    /** 进度没有存在任何地方（库里不记"练到第几句"），所以这一行不写它——不编 */
    test('不写「练到第 N 句」：这个数没有来源', async ({ window }) => {
      await loadFromUrlBar(window, URL_A)
      await goHome(window)
      await expect(item(window, 'UF8uR6Z6KLc')).not.toContainText('练到')
    })
  })

  /**
   * 顺序按**首次缓存时间**倒序（2026-10-09 改，§4A.1）：
   * 新加进来的在最上面，老的原地不动。
   */
  test('新加载的视频出现在最上面，老的位置不动', async ({ window }) => {
    await loadFromUrlBar(window, URL_A)
    expect(await shownOrder(window)).toEqual(['UF8uR6Z6KLc'])

    await loadFromUrlBar(window, URL_B)
    expect(await shownOrder(window)).toEqual(['NQSjGEYAbJE', 'UF8uR6Z6KLc'])
  })

  /**
   * **点击不改变顺序。**
   *
   * 原设计按最后打开时间排，真机用下来不行：点一个视频它就蹿到第一行，
   * 下次想点旁边那个得重新找。
   *
   * 这条刻意点**中间**那一个：点第一个的话，"顶上去"和"没动"产生的顺序一模一样，
   * 用例会在两种实现下都绿。
   */
  test('点开列表里的视频不改变顺序', async ({ window }) => {
    for (const id of ['aaaaaaaaaaa', 'bbbbbbbbbbb', 'ccccccccccc', 'ddddddddddd', 'eeeeeeeeeee']) {
      await loadFromUrlBar(window, `https://www.youtube.com/watch?v=${id}`)
    }

    const before = await shownOrder(window)
    expect(before).toEqual([
      'eeeeeeeeeee',
      'ddddddddddd',
      'ccccccccccc',
      'bbbbbbbbbbb',
      'aaaaaaaaaaa',
    ])

    // 点中间那个（第 3 行）
    await item(window, 'ccccccccccc').getByTestId('library-open').click()
    await expect(
      window.locator('[data-testid="player-status"][data-video-id="ccccccccccc"]'),
    ).toBeVisible()
    await expectReadFromCache(window)

    // 顺序和点击前**完全相同**
    expect(await shownOrder(window)).toEqual(before)
  })

  test('点标题从本地库加载，不重新抓字幕', async ({ window }) => {
    await loadFromUrlBar(window, URL_A)
    await loadFromUrlBar(window, URL_B)
    await goHome(window)

    await item(window, 'UF8uR6Z6KLc').getByTestId('library-open').click()

    await expect(window.locator('[data-testid="transcript"][data-status="ready"]')).toBeVisible()
    await expect(
      window.locator('[data-testid="player-status"][data-video-id="UF8uR6Z6KLc"]'),
    ).toBeVisible()
    // 「读自本地库」= 走的是缓存那条路，一次网络都没打
    await expectReadFromCache(window)
    // 标题也换过来了，用户看得出现在放的是哪一个
    await expect(window.getByTestId('transcript-title')).toHaveText('FIXTURE UF8uR6Z6KLc')
  })

  test.describe('删除', () => {
    test('每一行有自己的「删除」，是文字按钮，悬停会变', async ({ window }) => {
      await loadFromUrlBar(window, URL_A)
      await loadFromUrlBar(window, URL_B)
      await goHome(window)

      await expect(window.getByTestId('library-remove')).toHaveCount(2)
      const btn = item(window, 'UF8uR6Z6KLc').getByTestId('library-remove')
      await expect(btn).toHaveText('删除')
      expect(await btn.evaluate((el) => el.tagName)).toBe('BUTTON')

      const before = await btn.evaluate((el) => getComputedStyle(el).color)
      await btn.hover()
      await expect
        .poll(() => btn.evaluate((el) => getComputedStyle(el).color), {
          message: '「删除」悬停时没有任何变化',
        })
        .not.toBe(before)
    })

    /** 确认框是**模态弹窗**：居中、全屏遮罩、不用滚动就看得到 */
    test('弹窗居中显示，不用滚动就看得到', async ({ window }) => {
      await loadFromUrlBar(window, URL_A)
      await askRemove(window, 'UF8uR6Z6KLc')

      const dialog = window.getByTestId('library-confirm')
      await expect(dialog).toBeVisible()
      // 问的是这一个视频，标题写在问题里
      await expect(window.getByTestId('library-confirm-text')).toContainText('FIXTURE UF8uR6Z6KLc')
      await expect(window.getByTestId('library-confirm-text')).toContainText('字幕缓存')

      const box = (await dialog.boundingBox())!
      const view = await window.evaluate(() => ({
        w: document.documentElement.clientWidth,
        h: document.documentElement.clientHeight,
      }))
      expect(box.x).toBeGreaterThanOrEqual(0)
      expect(box.y).toBeGreaterThanOrEqual(0)
      expect(box.x + box.width).toBeLessThanOrEqual(view.w)
      expect(box.y + box.height).toBeLessThanOrEqual(view.h)
      // 大致居中（允许 ±40px，别把这条写成像素级的样式快照）
      expect(Math.abs(box.x + box.width / 2 - view.w / 2)).toBeLessThan(40)
      expect(Math.abs(box.y + box.height / 2 - view.h / 2)).toBeLessThan(40)

      expect(await shoot(window, 'library-confirm-modal')).toBeTruthy()
    })

    test('打开时焦点在「取消」上，回车不会误删', async ({ window, userDataDir }) => {
      await loadFromUrlBar(window, URL_A)
      await askRemove(window, 'UF8uR6Z6KLc')

      await expect(window.getByTestId('library-confirm-cancel')).toBeFocused()
      // 而且看得出来（M7-5c，BACKLOG #76）：鼠标点开的，:focus-visible 不亮
      await expectVisibleFocusRing(window.getByTestId('library-confirm-cancel'))
      await expectNoFocusRing(window.getByTestId('library-confirm-ok'))

      // 习惯性地回车一下 —— 必须是取消，不是删除
      await window.keyboard.press('Enter')
      await expect(window.getByTestId('library-confirm')).toHaveCount(0)
      await expect(item(window, 'UF8uR6Z6KLc')).toBeVisible()
      expect(videoCount(userDataDir)).toBe(1)
    })

    /**
     * 确认框是模态的（aria-modal）：Tab 只在两个按钮之间转，不漏到遮罩后面那些
     * 看不见却按得动的控件上；关掉后焦点回到打开它的那个「删除」。
     */
    test('Tab 圈在框里；取消后焦点回到那一行的「删除」', async ({ window }) => {
      await loadFromUrlBar(window, URL_A)
      await goHome(window)
      const remove = item(window, 'UF8uR6Z6KLc').getByTestId('library-remove')
      await remove.focus()
      await window.keyboard.press('Enter')

      const cancel = window.getByTestId('library-confirm-cancel')
      const ok = window.getByTestId('library-confirm-ok')
      await expect(cancel).toBeFocused()
      await window.keyboard.press('Tab')
      await expect(ok).toBeFocused()
      await window.keyboard.press('Tab')
      await expect(cancel).toBeFocused()
      await window.keyboard.press('Shift+Tab')
      await expect(ok).toBeFocused()

      await window.keyboard.press('Escape')
      await expect(window.getByTestId('library-confirm')).toHaveCount(0)
      await expect(remove).toBeFocused()
    })

    test('按 Esc 取消，什么都不删', async ({ window, userDataDir }) => {
      await loadFromUrlBar(window, URL_A)
      await askRemove(window, 'UF8uR6Z6KLc')
      await expect(window.getByTestId('library-confirm')).toBeVisible()

      await window.keyboard.press('Escape')

      await expect(window.getByTestId('library-confirm')).toHaveCount(0)
      await expect(item(window, 'UF8uR6Z6KLc')).toBeVisible()
      expect(videoCount(userDataDir)).toBe(1)
    })

    test('点遮罩空白处取消，什么都不删', async ({ window, userDataDir }) => {
      await loadFromUrlBar(window, URL_A)
      await askRemove(window, 'UF8uR6Z6KLc')

      const dialog = window.getByTestId('library-confirm')
      await expect(dialog).toBeVisible()

      // 点左上角：那里一定是遮罩，不是弹窗（弹窗居中）
      await window.getByTestId('library-confirm-backdrop').click({ position: { x: 10, y: 10 } })

      await expect(dialog).toHaveCount(0)
      await expect(item(window, 'UF8uR6Z6KLc')).toBeVisible()
      expect(videoCount(userDataDir)).toBe(1)
    })

    /**
     * 遮罩盖住整页，背后点不动。
     *
     * 没有它的话，用户可以在确认框开着的时候点别的视频、甚至点「加载」——
     * 然后在一个已经变了的上下文里按下「删除」。
     */
    test('弹窗开着时点不到背后的页面', async ({ window }) => {
      await loadFromUrlBar(window, URL_A)
      await loadFromUrlBar(window, URL_B)
      await askRemove(window, 'UF8uR6Z6KLc')
      await expect(window.getByTestId('library-confirm')).toBeVisible()

      // 背后「加载」按钮和另一行标题的位置上，真正接到点击的是遮罩
      for (const target of [
        window.getByTestId('load-button'),
        item(window, 'NQSjGEYAbJE').getByTestId('library-open'),
      ]) {
        const b = (await target.boundingBox())!
        const hit = await window.evaluate(
          ({ x, y }) => {
            const el = document.elementFromPoint(x, y)
            return el?.closest('[data-testid="library-confirm-backdrop"]') !== null
          },
          { x: b.x + b.width / 2, y: b.y + b.height / 2 },
        )
        expect(hit).toBe(true)
      }
    })

    test('取消之后什么都没删', async ({ window, userDataDir }) => {
      await loadFromUrlBar(window, URL_A)
      await loadFromUrlBar(window, URL_B)
      await askRemove(window, 'UF8uR6Z6KLc')

      const dialog = window.getByTestId('library-confirm')
      await expect(dialog).toBeVisible()
      await window.getByTestId('library-confirm-cancel').click()
      await expect(dialog).toHaveCount(0)

      // 界面上还在；库里也还在。只看界面的话，"删了但列表没刷新"和"没删"长得一模一样
      await expect(item(window, 'UF8uR6Z6KLc')).toBeVisible()
      expect(videoCount(userDataDir)).toBe(2)
    })

    test('确认之后只有这一行消失，库里也真的没了', async ({ window, userDataDir }) => {
      await loadFromUrlBar(window, URL_A)
      await loadFromUrlBar(window, URL_B)
      await askRemove(window, 'UF8uR6Z6KLc')
      await window.getByTestId('library-confirm-ok').click()

      await expect(item(window, 'UF8uR6Z6KLc')).toHaveCount(0)
      await expect(item(window, 'NQSjGEYAbJE')).toBeVisible()
      await expect(window.getByTestId('library-confirm')).toHaveCount(0)

      const rows = readDb(
        userDataDir,
        (db) => db.prepare('SELECT video_id FROM videos').all() as Array<{ video_id: string }>,
      )
      expect(rows.map((r) => r.video_id)).toEqual(['NQSjGEYAbJE'])
    })

    test('删到一个不剩，空状态文案回来', async ({ window }) => {
      await loadFromUrlBar(window, URL_A)
      await askRemove(window, 'UF8uR6Z6KLc')
      await window.getByTestId('library-confirm-ok').click()
      await expect(window.getByTestId('library-empty')).toBeVisible()
    })

    test('有关联生词时，确认框说出具体条数', async ({ window }) => {
      await loadFromUrlBar(window, URL_A)

      // 收藏一个生词，让它挂在这个视频上
      const term = await selectFirstWord(window)
      expect(term).not.toBe('')
      await expect(window.getByTestId('lookup-card')).toHaveAttribute('data-status', 'ready')
      await window.getByTestId('lookup-save').click()
      await expect(window.getByTestId('lookup-save')).toHaveAttribute('data-saved', 'true')
      await window.getByTestId('lookup-close').click()
      await goHome(window)

      await askRemove(window, 'UF8uR6Z6KLc')

      const note = window.getByTestId('library-confirm-vocab')
      await expect(note).toBeVisible()
      // 数字必须是对的。报个 0 比不报更糟——它存在的理由就是让用户知道牵涉多少条
      await expect(note).toContainText('1 条')
      await expect(note).toContainText('生词保留')

      // 删完生词还在
      await window.getByTestId('library-confirm-ok').click()
      await window.getByTestId('tab-vocab').click()
      await expect(window.locator('[data-testid="vocab-page"][data-status="ready"]')).toBeVisible()
      await expect(window.locator(`[data-testid="vocab-item"][data-term="${term}"]`)).toBeVisible()
    })

    /**
     * **2026-10-09 真机 bug 的回归用例。**
     *
     * `vocab_items.video_id` 是指向 `videos.id` 的外键，删视频时
     * `ON DELETE SET NULL` 把它抹成 NULL；重新加载同一个视频会拿到新的 id，
     * 外键永远对不上了。于是"删过一次再加回来"的视频，确认框里的条数
     * 永远是 0、整句提示根本不出现——而这个场景正是删除功能自己造出来的。
     *
     * 真机上就是这么掉的（Paperclip 的 5 条生词外键全 NULL）。
     * 上面那条「有关联生词时」用例覆盖不到它：那里的视频从没被删过。
     */
    test('删过一次又重新加载的视频，关联生词条数仍然对', async ({ window }) => {
      await loadFromUrlBar(window, URL_A)

      const term = await selectFirstWord(window)
      await expect(window.getByTestId('lookup-card')).toHaveAttribute('data-status', 'ready')
      await window.getByTestId('lookup-save').click()
      await expect(window.getByTestId('lookup-save')).toHaveAttribute('data-saved', 'true')
      await window.getByTestId('lookup-close').click()
      await goHome(window)

      // 第一次删掉
      await askRemove(window, 'UF8uR6Z6KLc')
      await expect(window.getByTestId('library-confirm-vocab')).toContainText('1 条')
      await window.getByTestId('library-confirm-ok').click()
      await expect(item(window, 'UF8uR6Z6KLc')).toHaveCount(0)

      // 再加载回来——新的 videos.id，而那条生词的外键还停在 NULL
      await loadFromUrlBar(window, URL_A)
      await askRemove(window, 'UF8uR6Z6KLc')

      const note = window.getByTestId('library-confirm-vocab')
      await expect(note).toBeVisible()
      await expect(note).toContainText('1 条')
      expect(term).not.toBe('')
    })

    test('没有关联生词时不显示那句提示', async ({ window }) => {
      await loadFromUrlBar(window, URL_A)
      await askRemove(window, 'UF8uR6Z6KLc')

      await expect(window.getByTestId('library-confirm')).toBeVisible()
      await expect(window.getByTestId('library-confirm-vocab')).toHaveCount(0)
    })
  })
})

/**
 * 直接往库里塞 n 个能从缓存打开的视频（videos 一行 + cues 一行），然后重载界面让列表重新读库。
 * 只为量版式用：走真实加载一个视频要好几秒，这里要的是 4、5 个。
 * `titles` 不给就用短标题；created_at 递增，所以最后塞的排最上面。
 */
async function seedVideos(page: Page, userDataDir: string, n: number, titles: string[] = []): Promise<void> {
  writeDb(userDataDir, (db) => {
    const base = Date.now() - 1_000_000
    const start = (db.prepare('SELECT COUNT(*) c FROM videos').get() as { c: number }).c
    for (let i = 0; i < n; i++) {
      const k = start + i
      const videoId = `seedvid${String(k).padStart(4, '0')}`
      const r = db
        .prepare(
          `INSERT INTO videos (video_id, url, title, duration_ms, caption_source, created_at)
           VALUES (?, ?, ?, ?, 'manual', ?)`,
        )
        .run(videoId, `https://www.youtube.com/watch?v=${videoId}`, titles[i] ?? `Seed video ${k}`, 300_000, base + k)
      db.prepare('INSERT INTO cues (video_id, idx, text, start_ms, end_ms) VALUES (?, 0, ?, 0, 1000)').run(
        r.lastInsertRowid,
        'hello',
      )
    }
  })
  await page.reload()
  await expect(page.locator('[data-testid="recent-videos"][data-status="ready"]')).toBeVisible()
}

/** 版式量尺：列表区、「更多」那一行、下面「从这些开始」的位置 */
async function recentLayout(page: Page) {
  return page.evaluate(() => {
    const r = (id: string) => document.querySelector(`[data-testid="${id}"]`)!.getBoundingClientRect()
    const box = document.querySelector('[data-testid="recent-box"]') as HTMLElement
    return {
      boxTop: Math.round(r('recent-box').top),
      boxHeight: Math.round(r('recent-box').height),
      moreRowHeight: Math.round(r('recent-more-row').height),
      startersTop: Math.round(r('starter-videos').top),
      sectionWidth: Math.round(r('recent-videos').width),
      scrollable: box.scrollHeight > box.clientHeight + 1,
      overflowY: getComputedStyle(box).overflowY,
    }
  })
}

test.describe('最近练过：固定四行高（2026-12-14）', () => {
  test('0、1、4、6 个视频时列表区一样高，下面「从这些开始」一动不动', async ({ window, userDataDir }) => {
    await expect(window.locator('[data-testid="recent-videos"][data-status="ready"]')).toBeVisible()
    const empty = await recentLayout(window)
    expect(empty.boxHeight, '列表区应是四行（4 × 90px）').toBe(360)

    for (const add of [1, 3, 2]) {
      await seedVideos(window, userDataDir, add)
      const now = await recentLayout(window)
      expect(now.boxTop).toBe(empty.boxTop)
      expect(now.boxHeight).toBe(empty.boxHeight)
      expect(now.moreRowHeight).toBe(empty.moreRowHeight)
      expect(now.startersTop, '「从这些开始」被列表顶下去了').toBe(empty.startersTop)
      expect(now.sectionWidth).toBe(empty.sectionWidth)
    }
    await expect(window.getByTestId('library-item')).toHaveCount(4)
    // 「更多」那一行顶上的线和每一行的线一样长（列表区为了放滚动条向右伸出了一截，线不能跟着伸）
    const lines = await window.evaluate(() => {
      const row = document.querySelector('[data-testid="library-item"]')!.getBoundingClientRect()
      const more = document.querySelector('[data-testid="recent-more-row"]')!.getBoundingClientRect()
      return { row: [Math.round(row.left), Math.round(row.right)], more: [Math.round(more.left), Math.round(more.right)] }
    })
    expect(lines.more).toEqual(lines.row)
    expect(await shoot(window, 'recent-six-collapsed')).toBeTruthy()
  })

  test('0 个：列表区里写着「还没有视频，快来学习吧😊」，没有「更多」', async ({ window }) => {
    const empty = window.getByTestId('library-empty')
    await expect(empty).toHaveText('还没有视频，快来学习吧😊')
    const inBox = await window.evaluate(() => {
      const b = document.querySelector('[data-testid="recent-box"]')!.getBoundingClientRect()
      const e = document.querySelector('[data-testid="library-empty"]')!.getBoundingClientRect()
      return e.top >= b.top && e.bottom <= b.bottom + 0.5
    })
    expect(inBox, '空状态那句不在列表区里').toBe(true)
    await expect(window.getByTestId('recent-more')).toHaveCount(0)
  })

  test('四个以内没有「更多」；第五个进来，「更多」出现在第四行下面，只显示前四个', async ({
    window,
    userDataDir,
  }) => {
    await seedVideos(window, userDataDir, 4)
    await expect(window.getByTestId('library-item')).toHaveCount(4)
    await expect(window.getByTestId('recent-more')).toHaveCount(0)

    await seedVideos(window, userDataDir, 1)
    const more = window.getByTestId('recent-more')
    await expect(more).toHaveText('更多')
    await expect(more).toHaveAttribute('aria-expanded', 'false')
    // 只渲染最新的四个
    await expect(window.getByTestId('library-item')).toHaveCount(4)
    await expect(window.getByTestId('library-item').first()).toHaveAttribute('data-video-id', 'seedvid0004')

    const pos = await window.evaluate(() => {
      const items = [...document.querySelectorAll('[data-testid="library-item"]')]
      const fourth = items[3].getBoundingClientRect()
      const more = document.querySelector('[data-testid="recent-more"]')!.getBoundingClientRect()
      return { fourthBottom: fourth.bottom, moreTop: more.top }
    })
    expect(pos.moreTop).toBeGreaterThanOrEqual(pos.fourthBottom)
    // 收起时滚不动
    const l = await recentLayout(window)
    expect(l.scrollable).toBe(false)
    expect(l.overflowY).toBe('hidden')
  })

  test('点「更多」：全部列出、高度不变、出现滚动条能滚到最后一个；文字宽度不变；「收起」回到前四个', async ({
    window,
    userDataDir,
  }) => {
    await seedVideos(window, userDataDir, 7)
    const before = await recentLayout(window)
    const delBefore = await window.getByTestId('library-remove').first().boundingBox()

    await window.getByTestId('recent-more').click()
    await expect(window.getByTestId('library-item')).toHaveCount(7)
    const more = window.getByTestId('recent-more')
    await expect(more).toHaveText('收起')
    await expect(more).toHaveAttribute('aria-expanded', 'true')

    const after = await recentLayout(window)
    expect(after.boxHeight).toBe(before.boxHeight)
    expect(after.startersTop).toBe(before.startersTop)
    expect(after.overflowY).toBe('auto')
    expect(after.scrollable).toBe(true)
    // 点开前后，同一行「删除」的位置一点不动（滚动条不挤占文字宽度）
    const delAfter = await window.getByTestId('library-remove').first().boundingBox()
    expect(delAfter!.x).toBe(delBefore!.x)
    expect(delAfter!.width).toBe(delBefore!.width)

    // 滚到底，最后一个（最早加进来的）露出来，而且在列表区里面
    const last = window.locator('[data-testid="library-item"][data-video-id="seedvid0000"]')
    await last.scrollIntoViewIfNeeded()
    const inside = await window.evaluate(() => {
      const box = document.querySelector('[data-testid="recent-box"]')!
      const b = box.getBoundingClientRect()
      const e = document.querySelector('[data-video-id="seedvid0000"]')!.getBoundingClientRect()
      return { inside: e.top >= b.top - 0.5 && e.bottom <= b.bottom + 0.5, scrollTop: box.scrollTop }
    })
    expect(inside.inside).toBe(true)
    expect(inside.scrollTop).toBeGreaterThan(0)
    expect(await shoot(window, 'recent-seven-expanded')).toBeTruthy()

    await more.click()
    await expect(window.getByTestId('library-item')).toHaveCount(4)
    await expect(more).toHaveText('更多')
    const collapsed = await recentLayout(window)
    expect(collapsed.scrollable).toBe(false)
    expect(collapsed.boxHeight).toBe(before.boxHeight)
  })

  test('展开后去跟读再回来：又是收起的前四个', async ({ window, userDataDir }) => {
    await seedVideos(window, userDataDir, 5)
    await window.getByTestId('recent-more').click()
    await expect(window.getByTestId('library-item')).toHaveCount(5)

    await loadFromUrlBar(window, URL_A)
    await goHome(window)
    await expect(window.getByTestId('library-item')).toHaveCount(4)
    await expect(window.getByTestId('recent-more')).toHaveText('更多')
  })

  test('展开时删到只剩四个：自动收起，「更多」消失', async ({ window, userDataDir }) => {
    await seedVideos(window, userDataDir, 5)
    await window.getByTestId('recent-more').click()
    await expect(window.getByTestId('library-item')).toHaveCount(5)

    await item(window, 'seedvid0001').getByTestId('library-remove').click()
    await window.getByTestId('library-confirm-ok').click()
    await expect(window.getByTestId('library-item')).toHaveCount(4)
    await expect(window.getByTestId('recent-more')).toHaveCount(0)
    expect((await recentLayout(window)).scrollable).toBe(false)
  })

  test('长标题最多两行、省略号截断，悬停能看到全名；每行一样高', async ({ window, userDataDir }) => {
    const long =
      'A very long video title that keeps going and going so that it would wrap onto three or four lines in this narrow column'
    await seedVideos(window, userDataDir, 3, ['Short', long, 'Medium length title for the second line'])
    const rows = await window.getByTestId('library-item').evaluateAll((els) =>
      els.map((el) => Math.round(el.getBoundingClientRect().height)),
    )
    expect(rows).toEqual([90, 90, 90])

    const title = item(window, 'seedvid0001').getByTestId('library-open')
    await expect(title).toHaveAttribute('title', long)
    const t = await title.evaluate((el) => ({
      lines: Math.round(el.getBoundingClientRect().height / parseFloat(getComputedStyle(el).lineHeight)),
      clipped: el.scrollHeight > el.clientHeight,
    }))
    expect(t.lines).toBe(2)
    expect(t.clipped, '长标题没被截断').toBe(true)
  })
})

test.describe('从这些开始', () => {
  test('和上面两栏的分隔线是半透明的细线，不是 1px 纯黑', async ({ window }) => {
    const border = await window.getByTestId('starter-videos').evaluate((el) => {
      const s = getComputedStyle(el)
      return { width: parseFloat(s.borderTopWidth), color: s.borderTopColor }
    })
    expect(border.width).toBeLessThan(1)
    expect(border.color).toBe('rgba(18, 18, 18, 0.35)')
  })

  test('三组（入门 / 进阶 / 挑战），每组两张卡片：标题 + 「N 分钟 · 人工字幕」', async ({
    window,
  }) => {
    const section = window.getByTestId('starter-videos')
    await expect(section).toContainText('从这些开始')
    await expect(section).toContainText('这几个都确认过有人工字幕，点一下直接加载')

    const groups = window.getByTestId('starter-group')
    await expect(groups).toHaveCount(3)
    await expect(groups.nth(0)).toContainText('入门')
    await expect(groups.nth(1)).toContainText('进阶')
    await expect(groups.nth(2)).toContainText('挑战')
    // 设计稿里那句没核实过的「多人对话」不许出现
    await expect(section).not.toContainText('多人对话')

    for (let g = 0; g < 3; g += 1) {
      const cards = groups.nth(g).getByTestId('starter-card')
      await expect(cards).toHaveCount(2)
      for (let c = 0; c < 2; c += 1) {
        await expect(cards.nth(c)).toBeVisible()
        await expect(cards.nth(c)).toContainText(/\d+ 分钟 · 人工字幕/)
      }
    }

    // 整张卡片是一个真的按钮
    expect(
      await window.getByTestId('starter-card').first().evaluate((el) => el.tagName),
    ).toBe('BUTTON')
  })

  /**
   * 网络闸开着（离线测试）时缩略图是灰色占位块 + 播放三角，**不发请求**：
   * 那个 `<img>` 压根不渲染。占位块要有真实的尺寸（16:9），不是一个塌掉的空元素。
   */
  test('离线时缩略图是占位块，一个外网图片请求都不发', async ({ window }) => {
    const thumbs = window.getByTestId('starter-thumb')
    await expect(thumbs).toHaveCount(6)
    await expect(window.getByTestId('starter-videos').locator('img')).toHaveCount(0)

    const first = (await thumbs.first().boundingBox())!
    expect(first.width).toBeGreaterThan(100)
    expect(Math.abs(first.width / first.height - 16 / 9)).toBeLessThan(0.05)
    await expect(thumbs.first().locator('svg')).toHaveAttribute('data-icon', 'play-solid')

    const requested = await window.evaluate(() =>
      performance
        .getEntriesByType('resource')
        .map((e) => e.name)
        .filter((n) => n.includes('ytimg.com')),
    )
    expect(requested).toEqual([])
  })

  test('点一张卡片直接加载那个视频，不用再点「加载」', async ({ window }) => {
    const card = window.locator('[data-testid="starter-card"][data-video-id="H14bBuluwB8"]')
    await card.click()

    await expect(
      window.locator('[data-testid="player-status"][data-video-id="H14bBuluwB8"]'),
    ).toBeVisible()
    await expect(window.locator('[data-testid="transcript"][data-status="ready"]')).toBeVisible()
    await expect(window.getByTestId('home')).not.toBeVisible()

    // 练过了，就进「最近练过」
    await goHome(window)
    await expect(item(window, 'H14bBuluwB8')).toBeVisible()
  })
})

test.describe('换一个视频', () => {
  test('回到首屏：输入框清空并拿到焦点，播放视图收起', async ({ window }) => {
    await loadFromUrlBar(window, URL_A)
    await expect(window.getByTestId('play-page')).not.toHaveAttribute('data-view', 'home')

    await window.getByTestId('change-video').click()

    await expect(window.getByTestId('play-page')).toHaveAttribute('data-view', 'home')
    await expect(window.getByTestId('url-input')).toHaveValue('')
    await expect(window.getByTestId('url-input')).toBeFocused()
    await expect(window.getByTestId('play-body')).not.toBeVisible()
    await expect(window.locator('[data-testid="player-status"]')).toHaveAttribute(
      'data-video-id',
      '',
    )
    await expect(window.getByTestId('sentence'), '上一个视频的句子还留着').toHaveCount(0)
  })

  /** 只收掉屏幕上的播放器：缓存一个字节都不删，回头点开还是读本地库 */
  test('不销毁已缓存的东西：库里的视频还在，从「最近练过」点开读的是本地库', async ({
    window,
    userDataDir,
  }) => {
    await loadFromUrlBar(window, URL_A)
    await window.getByTestId('change-video').click()

    expect(videoCount(userDataDir)).toBe(1)
    await item(window, 'UF8uR6Z6KLc').getByTestId('library-open').click()
    await expect(window.locator('[data-testid="transcript"][data-status="ready"]')).toBeVisible()
    await expectReadFromCache(window)
  })
})
