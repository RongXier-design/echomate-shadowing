/**
 * 「登录 YouTube」小窗里不让网页用通行密钥（passkey）。
 *
 * ## 为什么
 *
 * 2026-12 真机：用户在小窗里登录 Google，停在「Verifying it's you… Complete sign-in using your passkey」，一直不动。
 * Electron 没有 Chrome 那套通行密钥的界面，也没接上系统的通行密钥（iCloud 钥匙串 / 手机扫码）：
 * 实测（Electron 44，隐藏探针）`isUserVerifyingPlatformAuthenticatorAvailable()` 是 false，
 * `navigator.credentials.get({ publicKey })` 发出去以后**既不弹任何东西、也不失败**，就那么一直挂着。
 * Google 等不到结果，页面也就一直停在那句话上。
 *
 * 这里让这类请求**立刻失败**，失败的样子和用户在系统弹窗里点了「取消」一样（`NotAllowedError`）。
 * Google 收到"取消"就会给出「换一种方式」（密码、手机提示、验证码……）。
 *
 * ## 拦什么、不拦什么
 *
 *   · `navigator.credentials.get / create` 的参数里带 `publicKey`（通行密钥 / 安全密钥，
 *     包括 `mediation: 'conditional'` 那种输入框自动填充式的）→ 立刻拒绝；
 *   · 不带 `publicKey` 的（比如浏览器记住的密码 `password: true`）→ 原样交给浏览器。
 *
 * 同时告诉网页"这里没有通行密钥"：`PublicKeyCredential.isConditionalMediationAvailable()` 回答 false，
 * `getClientCapabilities()` 里和通行密钥相关的几项都回答 false。这样 Google 多半一开始就不提通行密钥、
 * 直接给其他方式，用户少点一次"取消"；万一它还是发了请求，照样立刻拒绝。
 *
 * 代价：插在电脑上的实体安全密钥在这个小窗里也用不了（原来它也没有任何提示界面，同样是干挂着）。
 *
 * ## 怎么用
 *
 * 只给登录小窗用：它的 preload（electron/preload/youtube-login.ts）在**每个页面、每个 iframe 的网页脚本之前**
 * 用 `contextBridge.executeInMainWorld` 把这个函数放到网页自己的世界里跑一遍。主窗口、播放器的 iframe 都不经过这里。
 *
 * ## 网页自己现建的空白 iframe
 *
 * 用脚本插进去的、不带地址的 iframe（about:blank）一插进去就有自己的一套 navigator，preload **不会**在里面跑。
 * 实测：不补这一手，从这种 iframe 里发通行密钥请求（或者把它里面原始的 get 拿出来用）就绕过了拦截，又是一直挂着。
 * 所以这里还接管了"拿 iframe 里面的窗口"的入口：`iframe.contentWindow` / `contentDocument`
 * （frame、object 元素同理）——交出去之前先给里面也装上拦截；另外盯着文档里新插入的 iframe，插进去就装。
 * 剩下一个缝：插进去的**同一段同步脚本里**直接用 `window[0]` / `frames[0]` 去拿（不经过上面的入口、
 * 也等不到"盯着"那一步）。Google 登录页看不出会这么做。
 *
 * **这个函数会被序列化成源码送进网页**：函数体里不能引用本文件里的任何别的东西（常量也不行），
 * 只能用参数和全局对象。单元测试（tests/unit/passkey-block.test.ts）拿假的 navigator 直接验它的行为。
 */
export function blockPasskeys(w: typeof globalThis = globalThis): boolean {
  type AnyWin = typeof globalThis & Record<string, unknown>
  const message =
    'Passkeys are not available in this window. Choose another way to sign in. (通行密钥在这个窗口里用不了，请换一种方式登录)'
  const wantsPasskey = (options: unknown): boolean =>
    typeof options === 'object' && options !== null && (options as { publicKey?: unknown }).publicKey != null
  // 已经装过的窗口：同一个 iframe 的 contentWindow 会被反复读，只装一次
  const done = new WeakSet<object>()

  const install = (win: AnyWin): boolean => {
    const creds = win.navigator && win.navigator.credentials
    if (!creds) return false
    if (done.has(creds)) return true
    done.add(creds)

    const redefine = (obj: object, name: string, value: unknown): void => {
      const desc = Object.getOwnPropertyDescriptor(obj, name)
      Object.defineProperty(obj, name, {
        configurable: desc ? desc.configurable : true,
        enumerable: desc ? desc.enumerable : true,
        writable: desc ? desc.writable : true,
        value,
      })
    }

    // 1. 改在原型上：页面拿 navigator.credentials.get 还是 CredentialsContainer.prototype.get 都是这一个
    const proto = Object.getPrototypeOf(creds) as Record<string, unknown>
    for (const name of ['get', 'create'] as const) {
      const original = proto[name]
      if (typeof original !== 'function') continue
      // 用计算属性名造函数：名字仍是 get / create，和原来的一样
      const replacement = {
        [name](this: unknown, ...args: unknown[]): Promise<unknown> {
          if (wantsPasskey(args[0])) {
            return Promise.reject(new win.DOMException(message, 'NotAllowedError'))
          }
          return (original as (...a: unknown[]) => Promise<unknown>).apply(this, args)
        },
      }[name]
      redefine(proto, name, replacement)
    }

    // 2. 告诉网页"这里没有通行密钥"
    const PKC = win.PublicKeyCredential as unknown as Record<string, unknown> | undefined
    if (PKC) {
      if (typeof PKC.isConditionalMediationAvailable === 'function') {
        redefine(PKC, 'isConditionalMediationAvailable', {
          isConditionalMediationAvailable: (): Promise<boolean> => Promise.resolve(false),
        }.isConditionalMediationAvailable)
      }
      const originalCaps = PKC.getClientCapabilities
      if (typeof originalCaps === 'function') {
        redefine(PKC, 'getClientCapabilities', {
          getClientCapabilities(this: unknown): Promise<Record<string, boolean>> {
            return Promise.resolve((originalCaps as () => Promise<Record<string, boolean>>).call(this)).then(
              (caps) => {
                const out: Record<string, boolean> = { ...(caps || {}) }
                for (const k of [
                  'conditionalGet',
                  'conditionalCreate',
                  'passkeyPlatformAuthenticator',
                  'userVerifyingPlatformAuthenticator',
                  'hybridTransport',
                ]) {
                  out[k] = false
                }
                return out
              },
            )
          },
        }.getClientCapabilities)
      }
    }

    // 3. 网页现建的空白 iframe：preload 不在里面跑，交出里面的窗口之前先装上
    const intoChild = (child: unknown): void => {
      try {
        // 跨源的 iframe 读 navigator 会抛错：那种 iframe 有自己的 preload，不用这里管
        if (child && (child as AnyWin).navigator) install(child as AnyWin)
      } catch {
        /* 跨源，跳过 */
      }
    }
    for (const ctor of ['HTMLIFrameElement', 'HTMLFrameElement', 'HTMLObjectElement']) {
      const C = win[ctor] as { prototype: object } | undefined
      if (!C) continue
      for (const prop of ['contentWindow', 'contentDocument'] as const) {
        const desc = Object.getOwnPropertyDescriptor(C.prototype, prop)
        const getter = desc && desc.get
        if (!desc || !getter) continue
        Object.defineProperty(C.prototype, prop, {
          configurable: desc.configurable,
          enumerable: desc.enumerable,
          get: {
            [prop](this: unknown): unknown {
              const value = getter.call(this)
              if (value) intoChild(prop === 'contentWindow' ? value : (value as Document).defaultView)
              return value
            },
          }[prop],
        })
      }
    }
    // 文档里新插进来的 iframe（innerHTML、appendChild……）也装上，不必等网页去读 contentWindow
    const doc = win.document as Document | undefined
    const MO = win.MutationObserver as typeof MutationObserver | undefined
    if (doc && MO) {
      const scan = (node: Node): void => {
        if (node.nodeType !== 1) return
        const el = node as Element
        const list: Element[] = /^(IFRAME|FRAME|OBJECT)$/.test(el.nodeName) ? [el] : []
        for (const f of Array.from(el.querySelectorAll('iframe,frame,object'))) list.push(f)
        // 读一下 contentWindow：上面改过的入口会顺手装上
        for (const f of list) void (f as HTMLIFrameElement).contentWindow
      }
      new MO((records) => {
        for (const r of records) for (const n of Array.from(r.addedNodes)) scan(n)
      }).observe(doc, { childList: true, subtree: true })
    }
    return true
  }

  return install(w as AnyWin)
}
