import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import {
  createYouTubeLogin,
  diagnoseEmbed,
  type FrameLike,
  type LoginWindowLike,
} from '../../electron/main/services/youtube-embed'
import {
  describePlayerError,
  EMBED_BLOCKED_MESSAGE,
  explainPlayerError,
  isLoginDoneUrl,
  isLoginFlowUrl,
  isYouTubeEmbedUrl,
  SIGN_IN_MESSAGE,
  YOUTUBE_LOGIN_URL,
  type EmbedDiagnosis,
} from '../../shared/youtube-embed'

/**
 * 「YouTube 不让在这里播」（101 / 150）分清是谁不让（shared/youtube-embed.ts），
 * 以及「登录 YouTube」那个小窗口（electron/main/services/youtube-embed.ts）。
 * 界面上真的显示出来、按钮真的开窗，归端到端（tests/e2e/player-embed-error.spec.ts）。
 */

describe('101 / 150 怎么说', () => {
  it.each([101, 150])('%i + iframe 里有登录链接 → 要求登录的说法，带「登录 YouTube」按钮', (code) => {
    expect(describePlayerError(code, 'sign-in')).toEqual({ message: SIGN_IN_MESSAGE, needsSignIn: true })
    expect(SIGN_IN_MESSAGE).toContain('要求先登录')
    // 登录链接也可能出现在年龄限制这类视频上：机器人只能作为"常见原因"，不能咬定
    expect(SIGN_IN_MESSAGE).toContain('常见原因')
    expect(SIGN_IN_MESSAGE).not.toContain('确认你不是机器人')
    expect(SIGN_IN_MESSAGE).toContain('登录 YouTube')
  })

  it.each([101, 150])('%i + iframe 读到了、没有登录链接 → 维持「作者禁止嵌入」', (code) => {
    expect(describePlayerError(code, 'blocked')).toEqual({ message: EMBED_BLOCKED_MESSAGE, needsSignIn: false })
    expect(EMBED_BLOCKED_MESSAGE).toBe('该视频的作者禁止在外部网站嵌入播放，换一个视频试试')
  })

  it.each([101, 150])('%i + 诊断不出来 → 中性说法：带错误码，不断言是作者禁止，也不给登录按钮', (code) => {
    const info = describePlayerError(code, 'unknown')
    expect(info.needsSignIn).toBe(false)
    expect(info.message).toContain(`错误 ${code}`)
    expect(info.message).not.toContain('作者禁止')
    expect(info.message).not.toBe(SIGN_IN_MESSAGE)
    // 不给诊断（undefined）也是这一句
    expect(describePlayerError(code)).toEqual(info)
  })

  it('别的错误码不受诊断影响', () => {
    expect(describePlayerError(100, 'sign-in')).toEqual({ message: '视频不存在或已被删除', needsSignIn: false })
    expect(describePlayerError(2).message).toBe('视频 ID 无效')
    expect(describePlayerError(999).message).toBe('播放器错误（代码 999）')
  })
})

describe('explainPlayerError：先问主进程，再说', () => {
  it.each<[EmbedDiagnosis, string]>([
    ['sign-in', SIGN_IN_MESSAGE],
    ['blocked', EMBED_BLOCKED_MESSAGE],
  ])('150 时问一次，按回答说（%s）', async (d, message) => {
    let asked = 0
    const info = await explainPlayerError(150, async () => {
      asked++
      return d
    })
    expect(asked).toBe(1)
    expect(info.message).toBe(message)
  })

  it('问的时候出错（IPC 抛了）→ 中性说法，错误照样报得出来', async () => {
    const info = await explainPlayerError(150, () => Promise.reject(new Error('no handler')))
    expect(info.needsSignIn).toBe(false)
    expect(info.message).toContain('错误 150')
    expect(info.message).not.toContain('作者禁止')
  })

  it('不是 101 / 150 就不问', async () => {
    let asked = 0
    await explainPlayerError(100, async () => {
      asked++
      return 'sign-in'
    })
    expect(asked).toBe(0)
  })
})

/** 假 frame：每读一次按顺序给下一个结果；'throw' = 读不了，'hang' = 永远不回 */
function frame(url: string, answers: Array<boolean | 'throw' | 'hang'>): FrameLike & { reads: number; code: string[] } {
  const f = {
    url,
    reads: 0,
    code: [] as string[],
    executeJavaScript(code: string): Promise<unknown> {
      f.code.push(code)
      const a = answers[Math.min(f.reads++, answers.length - 1)]
      if (a === 'throw') return Promise.reject(new Error('frame gone'))
      if (a === 'hang') return new Promise(() => {})
      return Promise.resolve(a)
    },
  }
  return f
}

/** 假时钟：sleep 直接把时间往前拨，不真的等 */
function clock() {
  let t = 0
  return { now: () => t, sleep: async (ms: number) => void (t += ms) }
}

describe('diagnoseEmbed：去 YouTube 的 iframe 里看有没有登录链接', () => {
  const EMBED = 'https://www.youtube.com/embed/RcGyVTAoXEU?enablejsapi=1&origin=http%3A%2F%2F127.0.0.1%3A5555'

  it('第一眼就有 → sign-in；读的是登录链接那个选择器', async () => {
    const f = frame(EMBED, [true])
    expect(await diagnoseEmbed(() => [f], clock())).toBe('sign-in')
    expect(f.code[0]).toContain('accounts.google.com/ServiceLogin')
  })

  it('错误面板晚一点才画出来：前两次没有、第三次有 → 还是 sign-in', async () => {
    const f = frame(EMBED, [false, false, true])
    expect(await diagnoseEmbed(() => [f], clock())).toBe('sign-in')
    expect(f.reads).toBe(3)
  })

  it('一直读得到、一直没有 → blocked（作者禁止）；整体不超过时间预算', async () => {
    const c = clock()
    const f = frame(EMBED, [false])
    expect(await diagnoseEmbed(() => [f], { ...c, budgetMs: 1200, intervalMs: 300 })).toBe('blocked')
    expect(c.now()).toBeLessThanOrEqual(1200)
    expect(f.reads).toBeGreaterThanOrEqual(2)
  })

  it('没有 YouTube 的 frame（只有应用自己的页面、别的 iframe）→ unknown', async () => {
    const other = frame('about:blank', [true])
    const top = frame('http://127.0.0.1:5555/', [true])
    expect(await diagnoseEmbed(() => [top, other], clock())).toBe('unknown')
    expect(other.reads + top.reads).toBe(0)
  })

  it('frame 读不了（抛错）→ unknown，不当成 blocked', async () => {
    expect(await diagnoseEmbed(() => [frame(EMBED, ['throw'])], clock())).toBe('unknown')
  })

  it('frame 一直不回 → 按单次超时放弃，结论 unknown，不会卡住', async () => {
    const started = Date.now()
    const d = await diagnoseEmbed(() => [frame(EMBED, ['hang'])], { budgetMs: 200, intervalMs: 100, frameTimeoutMs: 50 })
    expect(d).toBe('unknown')
    expect(Date.now() - started).toBeLessThan(1000)
  })

  it('youtube-nocookie 的嵌入页也认', async () => {
    const f = frame('https://www.youtube-nocookie.com/embed/abc', [true])
    expect(await diagnoseEmbed(() => [f], clock())).toBe('sign-in')
  })

  it('取 frame 列表本身抛错（页面没了）→ unknown', async () => {
    expect(
      await diagnoseEmbed(() => {
        throw new Error('destroyed')
      }, clock()),
    ).toBe('unknown')
  })
})

describe('地址判断', () => {
  it('嵌入页：只认 youtube.com / youtube-nocookie.com 的 https /embed/', () => {
    expect(isYouTubeEmbedUrl('https://www.youtube.com/embed/x')).toBe(true)
    expect(isYouTubeEmbedUrl('https://www.youtube-nocookie.com/embed/x')).toBe(true)
    expect(isYouTubeEmbedUrl('https://www.youtube.com/watch?v=x')).toBe(false)
    expect(isYouTubeEmbedUrl('https://evil-youtube.com/embed/x')).toBe(false)
    expect(isYouTubeEmbedUrl('http://www.youtube.com/embed/x')).toBe(false)
    expect(isYouTubeEmbedUrl('not a url')).toBe(false)
  })

  it('登录完：回到 youtube.com 本站；登录流程的中间页不算', () => {
    expect(isLoginDoneUrl('https://www.youtube.com/')).toBe(true)
    expect(isLoginDoneUrl('https://m.youtube.com/')).toBe(true)
    expect(isLoginDoneUrl('https://accounts.youtube.com/accounts/SetSID')).toBe(false)
    expect(isLoginDoneUrl('https://consent.youtube.com/m')).toBe(false)
    expect(isLoginDoneUrl(YOUTUBE_LOGIN_URL)).toBe(false)
  })

  it('登录窗口里能直接走的：Google（含各地域名）和 youtube.com；别的不行', () => {
    for (const u of [
      YOUTUBE_LOGIN_URL,
      'https://accounts.google.com.tw/accounts/SetSID',
      'https://accounts.google.co.uk/x',
      'https://www.google.de/x',
      'https://accounts.youtube.com/x',
      'https://support.google.com/accounts',
    ]) {
      expect(isLoginFlowUrl(u), u).toBe(true)
    }
    for (const u of ['https://example.com/', 'https://google.com.evil.io/', 'http://accounts.google.com/', 'file:///etc/passwd']) {
      expect(isLoginFlowUrl(u), u).toBe(false)
    }
  })
})

/** 假 BrowserWindow：只实现登录窗口用到的那几样，事件可以从外面发 */
class FakeWindow extends EventEmitter implements LoginWindowLike {
  destroyed = false
  minimized = false
  shown = 0
  focused = 0
  restored = 0
  loaded: string[] = []
  openHandler: ((d: { url: string }) => { action: 'deny' }) | null = null
  wcEvents = new EventEmitter()
  webContents = {
    on: (event: string, fn: (...a: never[]) => void) => this.wcEvents.on(event, fn as (...a: unknown[]) => void),
    setWindowOpenHandler: (fn: (d: { url: string }) => { action: 'deny' }) => {
      this.openHandler = fn
    },
  } as LoginWindowLike['webContents']
  isDestroyed() {
    return this.destroyed
  }
  isMinimized() {
    return this.minimized
  }
  restore() {
    this.restored++
  }
  show() {
    this.shown++
  }
  focus() {
    this.focused++
  }
  close() {
    this.destroyed = true
    this.emit('closed')
  }
  loadURL(url: string) {
    this.loaded.push(url)
    return Promise.resolve()
  }
  /**
   * 模拟一次主框架跳转（点链接 / 脚本跳）：先 will-navigate（可被拦），
   * 服务器要是再自动跳到 `redirects` 里的地址，每一跳只走 will-redirect（**不再**走 will-navigate，和 Electron 一样），
   * 都没拦才 did-navigate 到最后那个地址。返回最后落到的地址；被拦下是 null。
   */
  navigate(url: string, redirects: string[] = []): string | null {
    let prevented = false
    this.wcEvents.emit('will-navigate', { preventDefault: () => (prevented = true) }, url)
    if (prevented) return null
    let at = url
    for (const next of redirects) {
      this.wcEvents.emit('will-redirect', { preventDefault: () => (prevented = true), url: next, isMainFrame: true })
      if (prevented) return null
      at = next
    }
    this.wcEvents.emit('did-navigate', {}, at)
    return at
  }
}

function setup() {
  const windows: FakeWindow[] = []
  const external: string[] = []
  let closed = 0
  const login = createYouTubeLogin({
    createWindow: () => {
      const w = new FakeWindow()
      windows.push(w)
      return w
    },
    openExternal: (u) => external.push(u),
    onClosed: () => closed++,
  })
  return { login, windows, external, closed: () => closed }
}

describe('登录 YouTube 的窗口', () => {
  it('打开：加载 Google 登录页（登录完回 youtube.com），显示出来', () => {
    const { login, windows } = setup()
    expect(login.open()).toEqual({ opened: true })
    expect(windows).toHaveLength(1)
    expect(windows[0].loaded).toEqual([YOUTUBE_LOGIN_URL])
    expect(windows[0].shown).toBe(1)
  })

  it('同一时间只有一个：再点一次是把已有的拿到前面（最小化了先还原）', () => {
    const { login, windows } = setup()
    login.open()
    windows[0].minimized = true
    expect(login.open()).toEqual({ opened: false })
    expect(windows).toHaveLength(1)
    expect(windows[0].restored).toBe(1)
    expect(windows[0].focused).toBe(1)
  })

  it('登录完走到 youtube.com → 自动关窗，通知一次（播放页据此重新加载）', () => {
    const { login, windows, closed } = setup()
    login.open()
    const w = windows[0]
    w.navigate('https://accounts.google.com/signin/v2/challenge')
    w.navigate('https://accounts.youtube.com/accounts/SetSID')
    expect(w.destroyed).toBe(false)
    w.navigate('https://www.youtube.com/')
    expect(w.destroyed).toBe(true)
    expect(closed()).toBe(1)
    expect(login.current()).toBeNull()
  })

  it('网页自己的 <title> 盖不掉窗口标题（那句"用不了通行密钥"的提示）', () => {
    const { login, windows } = setup()
    login.open()
    let prevented = 0
    windows[0].emit('page-title-updated', { preventDefault: () => prevented++ }, 'Sign in - Google Accounts', true)
    windows[0].emit('page-title-updated', { preventDefault: () => prevented++ }, 'YouTube', true)
    expect(prevented).toBe(2)
  })

  it('用户自己关掉 → 同样通知一次；之后再点是开一个新的', () => {
    const { login, windows, closed } = setup()
    login.open()
    windows[0].close()
    expect(closed()).toBe(1)
    expect(login.open()).toEqual({ opened: true })
    expect(windows).toHaveLength(2)
  })

  it('外链不在这个窗口里乱开：新窗口一律拒绝，https 交给系统浏览器；登录流程以外的跳转拦下', () => {
    const { login, windows, external } = setup()
    login.open()
    const w = windows[0]
    expect(w.openHandler?.({ url: 'https://support.google.com/accounts' })).toEqual({ action: 'deny' })
    expect(w.openHandler?.({ url: 'javascript:alert(1)' })).toEqual({ action: 'deny' })
    expect(w.navigate('https://example.com/phish')).toBeNull()
    expect(w.navigate('https://accounts.google.com/v3/signin')).toBe('https://accounts.google.com/v3/signin')
    expect(external).toEqual(['https://support.google.com/accounts', 'https://example.com/phish'])
  })

  it('经 google.com 中转、再由服务器自动跳到外部网站：那一跳拦下，交给系统浏览器', () => {
    const { login, windows, external } = setup()
    login.open()
    const w = windows[0]
    // 第一跳在登录流程以内（google.com），放行；服务器再 302 到外面——这一跳在 will-redirect 拦
    expect(w.navigate('https://www.google.com/url?q=https://example.com/x', ['https://example.com/x'])).toBeNull()
    expect(external).toEqual(['https://example.com/x'])
    expect(w.destroyed).toBe(false)
    // 登录流程内部的自动跳转照常放行
    expect(w.navigate('https://accounts.google.com/ServiceLogin', ['https://accounts.google.com/v3/signin'])).toBe(
      'https://accounts.google.com/v3/signin',
    )
  })

  it('登录页里嵌的 iframe 自己的跳转不管（只管窗口本身那一页）', () => {
    const { login, windows, external } = setup()
    login.open()
    let prevented = false
    windows[0].wcEvents.emit('will-redirect', {
      preventDefault: () => (prevented = true),
      url: 'https://example.com/widget',
      isMainFrame: false,
    })
    expect(prevented).toBe(false)
    expect(external).toEqual([])
  })

  it('兜底：还是落到了登录流程以外的网页上 → 交给系统浏览器，窗口回到登录页', () => {
    const { login, windows, external } = setup()
    login.open()
    const w = windows[0]
    // 直接 did-navigate（绕过了上面两道拦截，比如 Electron 换了事件）
    w.wcEvents.emit('did-navigate', {}, 'https://example.com/landed')
    expect(external).toEqual(['https://example.com/landed'])
    expect(w.loaded).toEqual([YOUTUBE_LOGIN_URL, YOUTUBE_LOGIN_URL])
    expect(w.destroyed).toBe(false)
  })

  it('登录页还没载完窗口就被关掉（主窗口关了、应用退出）：不在日志里报"没打开"', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const windows: FakeWindow[] = []
      const login = createYouTubeLogin({
        createWindow: () => {
          const w = new FakeWindow()
          // 载到一半窗口没了：loadURL 以 ERR_FAILED 失败
          w.loadURL = (url: string) => {
            w.loaded.push(url)
            w.close()
            return Promise.reject(new Error('ERR_FAILED (-2) loading'))
          }
          windows.push(w)
          return w
        },
        openExternal: () => {},
        onClosed: () => {},
      })
      login.open()
      await Promise.resolve()
      await Promise.resolve()
      expect(warn).not.toHaveBeenCalled()
    } finally {
      warn.mockRestore()
    }
  })

  it('真的打不开（窗口还在）：记一条', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const login = createYouTubeLogin({
        createWindow: () => {
          const w = new FakeWindow()
          w.loadURL = () => Promise.reject(new Error('ERR_INTERNET_DISCONNECTED'))
          return w
        },
        openExternal: () => {},
        onClosed: () => {},
      })
      login.open()
      await Promise.resolve()
      await Promise.resolve()
      expect(warn).toHaveBeenCalledTimes(1)
    } finally {
      warn.mockRestore()
    }
  })
})
