import {
  isLoginDoneUrl,
  isLoginFlowUrl,
  isYouTubeEmbedUrl,
  SIGN_IN_LINK_SELECTOR,
  YOUTUBE_LOGIN_URL,
  type EmbedDiagnosis,
} from '@shared/youtube-embed'

/*
  两件事，都只为「YouTube 不让在这里播」那一种错误（shared/youtube-embed.ts 讲了为什么要分）：
    · diagnoseEmbed —— 去 YouTube 的 iframe 里看一眼：是要求登录，还是作者禁止嵌入；
    · createYouTubeLogin —— 「登录 YouTube」那个小窗口。

  这个文件不 import electron：用到的窗口 / frame 只按下面几个最小接口来，
  单元测试拿假的对象直接验（tests/unit/youtube-embed.test.ts）。真身在 ipc/youtube.ts 里接上。
*/

/** 只用到 WebFrameMain 的这两样 */
export interface FrameLike {
  readonly url: string
  executeJavaScript(code: string): Promise<unknown>
}

export interface DiagnoseOptions {
  /** 一共最多等多久（毫秒）。iframe 里的错误面板可能比 onError 晚一点画出来，所以要稍等重看 */
  budgetMs?: number
  /** 两次看之间隔多久 */
  intervalMs?: number
  /** 单个 frame 读一次最多等多久：frame 正在跳转时 executeJavaScript 可能一直不回 */
  frameTimeoutMs?: number
  sleep?: (ms: number) => Promise<void>
  now?: () => number
}

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timeout')), ms)
    p.then(
      (v) => {
        clearTimeout(t)
        resolve(v)
      },
      (e: unknown) => {
        clearTimeout(t)
        reject(e)
      },
    )
  })
}

/**
 * 看 YouTube 的嵌入 iframe 里有没有登录链接。
 *
 * @param frames 每次调用都重新取一遍（`webContents.mainFrame.framesInSubtree`）：
 *   等的这段时间里 iframe 可能换了文档，旧的 frame 对象读不到了。
 *
 * 结论：
 *   · 任何一次在任何一个 YouTube frame 里看到登录链接 → `sign-in`；
 *   · 看满整段时间都没看到，但至少读到过一次 → `blocked`；
 *   · 一次都没读到（没有 YouTube frame、每次都抛错或超时）→ `unknown`。
 * 整体不超过 budgetMs 加一次 frameTimeoutMs（默认 1.2 + 0.3 秒）。
 */
export async function diagnoseEmbed(
  frames: () => readonly FrameLike[],
  opts: DiagnoseOptions = {},
): Promise<EmbedDiagnosis> {
  const budgetMs = opts.budgetMs ?? 1200
  const intervalMs = opts.intervalMs ?? 300
  const frameTimeoutMs = opts.frameTimeoutMs ?? 300
  const sleep = opts.sleep ?? realSleep
  const now = opts.now ?? Date.now
  const deadline = now() + budgetMs
  const probe = `!!document.querySelector(${JSON.stringify(SIGN_IN_LINK_SELECTOR)})`

  let readOnce = false
  for (;;) {
    let list: readonly FrameLike[] = []
    try {
      list = frames().filter((f) => isYouTubeEmbedUrl(f.url))
    } catch {
      list = []
    }
    const results = await Promise.all(
      list.map((f) => withTimeout(f.executeJavaScript(probe), frameTimeoutMs).catch(() => null)),
    )
    if (results.some((r) => r === true)) return 'sign-in'
    if (results.some((r) => r === false)) readOnce = true
    if (now() + intervalMs > deadline) break
    await sleep(intervalMs)
  }
  return readOnce ? 'blocked' : 'unknown'
}

/** 登录窗口用到的 BrowserWindow 的那几样 */
export interface LoginWindowLike {
  isDestroyed(): boolean
  isMinimized(): boolean
  restore(): void
  show(): void
  focus(): void
  close(): void
  loadURL(url: string): Promise<void>
  once(event: 'closed', fn: () => void): unknown
  /** 网页的 <title> 变了。拦下来（preventDefault），窗口标题保持我们那句提示 */
  on(event: 'page-title-updated', fn: (e: { preventDefault(): void }) => void): unknown
  webContents: {
    on(event: 'did-navigate', fn: (e: unknown, url: string) => void): unknown
    on(event: 'will-navigate', fn: (e: { preventDefault(): void }, url: string) => void): unknown
    /** 服务器让浏览器自动跳（302 这类）。不经过 will-navigate，得单独拦 */
    on(
      event: 'will-redirect',
      fn: (e: { preventDefault(): void; url: string; isMainFrame: boolean }) => void,
    ): unknown
    setWindowOpenHandler(fn: (d: { url: string }) => { action: 'deny' }): void
  }
}

export interface YouTubeLoginDeps {
  /** 造一个**还没显示**的窗口，和主窗口用同一个 session（嵌入播放器才带得上登录 cookie） */
  createWindow(): LoginWindowLike
  /** 用系统浏览器打开（登录流程以外的链接） */
  openExternal(url: string): void
  /** 登录窗口关了（登录完自动关的，或者用户自己关的）：播放页据此重新加载视频 */
  onClosed(): void
}

export interface YouTubeLogin {
  /** 打开登录窗口；已经开着的话拿到前面来。返回这次是不是新开的 */
  open(): { opened: boolean }
  /** 现在开着的那个（没有就是 null）。只给端到端测试和菜单判断用 */
  current(): LoginWindowLike | null
}

/**
 * 「登录 YouTube」那个小窗口。
 *
 *   · 同一时间只有一个：再点按钮（或菜单）就把已有的那个拿到前面；
 *   · 打开的是 Google 的登录页，登录完 Google 会把它带回 youtube.com（YOUTUBE_LOGIN_URL 里的 continue），
 *     一走到 youtube.com 本站就自动关掉——用户不用自己找关闭按钮；
 *   · 关掉的时候（不管是自动关的还是用户自己关的）通知一次 onClosed；
 *   · 窗口里的外链（帮助以外的地方）不在这个小窗口里乱开：新窗口一律拒绝，
 *     是 https 的交给系统浏览器；登录流程以外的地址同样交给系统浏览器、这个窗口不跟着走——
 *     点链接（will-navigate）、服务器自动跳转（will-redirect）都拦，万一还是落到了外面就退回登录页。
 *   · 这个窗口里的网页拿不到麦克风 / 摄像头：权限只给应用自己的页面（services/permissions.ts）。
 *   · 这个窗口里用不了通行密钥：请求一发出就当"用户点了取消"（shared/passkey-block.ts，
 *     由窗口专用的 preload 注入，ipc/youtube.ts）。窗口标题一直是那句提示，网页的 <title> 不许盖掉。
 */
export function createYouTubeLogin(deps: YouTubeLoginDeps): YouTubeLogin {
  let win: LoginWindowLike | null = null

  const external = (url: string) => {
    if (/^https:\/\//.test(url)) deps.openExternal(url)
  }

  return {
    open() {
      if (win && !win.isDestroyed()) {
        if (win.isMinimized()) win.restore()
        win.show()
        win.focus()
        return { opened: false }
      }
      const w = deps.createWindow()
      win = w
      w.once('closed', () => {
        if (win === w) win = null
        deps.onClosed()
      })
      // 窗口标题是那句"用不了通行密钥"的提示（YOUTUBE_LOGIN_TITLE），不让 Google 页面的 <title> 盖掉
      w.on('page-title-updated', (e) => e.preventDefault())
      w.webContents.setWindowOpenHandler(({ url }) => {
        external(url)
        return { action: 'deny' }
      })
      // 点链接、脚本跳转：登录流程以外的地址拦下，交给系统浏览器
      w.webContents.on('will-navigate', (e, url) => {
        if (isLoginFlowUrl(url)) return
        e.preventDefault()
        external(url)
      })
      /*
        服务器自动跳转（302）不经过 will-navigate。Google 页面里的外链常常先走 google.com/url?q=… 的中转
        （第一跳在登录流程以内，上面放行了），再由服务器跳到外部网站——这一跳在这里拦。
        只管窗口本身那一页：登录页里嵌的 iframe 自己怎么跳不归我们管。
      */
      w.webContents.on('will-redirect', (e) => {
        if (!e.isMainFrame || isLoginFlowUrl(e.url)) return
        e.preventDefault()
        external(e.url)
      })
      w.webContents.on('did-navigate', (_e, url) => {
        if (w.isDestroyed()) return
        if (isLoginDoneUrl(url)) {
          w.close()
          return
        }
        /*
          兜底：上面两道都没拦住、还是落到了登录流程以外的网页上（Electron 换了事件、或者别的跳法）。
          交给系统浏览器，这个窗口回到登录页——它只做登录这一件事。
        */
        if (/^https?:\/\//.test(url) && !isLoginFlowUrl(url)) {
          external(url)
          w.loadURL(YOUTUBE_LOGIN_URL).catch(() => {})
        }
      })
      w.loadURL(YOUTUBE_LOGIN_URL).catch((e: unknown) => {
        // 还没载完就被关掉（主窗口关了、应用退出）也会走到这里：那不算问题，不记
        if (w.isDestroyed()) return
        // 打不开（断网）时窗口里是空白页：留着让用户自己关，关掉照样会重新加载视频
        console.warn('[youtube-login] 登录页没打开：', e)
      })
      w.show()
      return { opened: true }
    },
    current() {
      return win && !win.isDestroyed() ? win : null
    },
  }
}
