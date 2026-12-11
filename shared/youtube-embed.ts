/**
 * 嵌入播放器报"不让在这里播"（101 / 150）时，**到底是谁不让**。
 *
 * ## 为什么要分
 *
 * 101 / 150 原来一律说成「作者禁止在外部网站嵌入播放」。2026-12 真机上撞到另一种：
 * 网络被 YouTube 判成疑似机器人，iframe 里画的是「Sign in to confirm you’re not a bot」，
 * 报上来的同样是 150。这时叫用户"换一个视频"是错的方向——换哪个都一样；
 * 该做的是登录 YouTube（嵌入播放器会带上登录 cookie），或者过一阵再试。
 *
 * 错误码本身分不出这两种，得看 iframe 里画了什么：要求登录时那里有一个
 * 指向 accounts.google.com/ServiceLogin 的链接（界面语言换成中文也一样，链接不变）；
 * 真正"作者禁止嵌入"时只有「在 YouTube 上观看」之类的链接。
 * iframe 是跨源的，渲染进程读不到，所以由主进程去读（electron/main/services/youtube-embed.ts）。
 *
 * 这里放两边都要用的东西：诊断结果的类型、读 iframe 时找的那个选择器、错误码怎么说成人话。
 */

/**
 * 主进程看完 iframe 的结论。
 *   · `sign-in`：iframe 里有登录链接——YouTube 要求先登录（眼下多半是要确认不是机器人，见 SIGN_IN_MESSAGE）；
 *   · `blocked`：iframe 读到了，没有登录链接——按原来的说法，作者禁止嵌入；
 *   · `unknown`：没找到 YouTube 的 iframe、读不了、或者超时——**不下结论**。
 */
export type EmbedDiagnosis = 'sign-in' | 'blocked' | 'unknown'

/** YouTube 要求登录时，iframe 里那个链接。语言无关：界面换成中文时文字变了，链接不变 */
export const SIGN_IN_LINK_SELECTOR = 'a[href*="accounts.google.com/ServiceLogin"]'

/** 「登录 YouTube」打开的地址：登录完回到 youtube.com 首页（登录窗口据此知道登录完了） */
export const YOUTUBE_LOGIN_URL =
  'https://accounts.google.com/ServiceLogin?service=youtube&continue=https://www.youtube.com/'

/**
 * 「登录 YouTube」小窗的标题，顺带一句提示：这个窗口里用不了通行密钥（为什么见 shared/passkey-block.ts）。
 * Google 要通行密钥时，页面上会给「换一种方式」（英文界面是 Try another way）。
 * 网页自己的 <title> 不许盖掉它（services/youtube-embed.ts 里拦 page-title-updated）。
 */
export const YOUTUBE_LOGIN_TITLE = '登录 YouTube（这里用不了通行密钥，请选其他方式登录）'

export interface PlayerErrorInfo {
  /** 显示给用户的那句话 */
  message: string
  /** 要不要在错误旁边给「登录 YouTube」按钮 */
  needsSignIn: boolean
}

/**
 * 要求登录时那句话。**不咬定是"机器人验证"**：
 * 登录链接是我们唯一认得出、又不随界面语言变的标志，可年龄限制（"登录以确认你的年龄"）
 * 这类视频的 iframe 里很可能也有同一个链接——那时说"你被当成了机器人"就说错了。
 * 所以先说确定的事（YouTube 要求先登录）和确定有用的做法（登录），机器人只作为"常见原因"带一句。
 */
export const SIGN_IN_MESSAGE =
  'YouTube 要求先登录，才能在这里播放这个视频。常见原因是你的网络暂时被 YouTube 当成了机器人。登录 YouTube 后就能播放，也可以过一阵再试。'
export const EMBED_BLOCKED_MESSAGE = '该视频的作者禁止在外部网站嵌入播放，换一个视频试试'

/** 101 / 150：YouTube 不让在这里播。只有这两个码需要先问主进程 */
export function isEmbedRefusal(code: number): boolean {
  return code === 101 || code === 150
}

/**
 * 播放器错误码 → 人话（TDD §10）。
 *
 * @param diagnosis 只对 101 / 150 有意义。不给（或给了 `unknown`）时用不下结论的说法：
 *   既不说"作者禁止"，也不说"要登录"——两种都可能，说错了用户会朝错的方向折腾。
 */
export function describePlayerError(code: number, diagnosis?: EmbedDiagnosis): PlayerErrorInfo {
  const plain = (message: string): PlayerErrorInfo => ({ message, needsSignIn: false })
  switch (code) {
    case 2:
      return plain('视频 ID 无效')
    case 5:
      return plain('该视频无法用 HTML5 播放器播放')
    case 100:
      return plain('视频不存在或已被删除')
    case 101:
    case 150:
      if (diagnosis === 'sign-in') return { message: SIGN_IN_MESSAGE, needsSignIn: true }
      if (diagnosis === 'blocked') return plain(EMBED_BLOCKED_MESSAGE)
      return plain(
        `YouTube 拒绝在这里播放这个视频（错误 ${code}）。可能是作者不允许嵌入播放，也可能是 YouTube 暂时限制了你的网络。过一阵再试，或者换一个视频。`,
      )
    default:
      return plain(`播放器错误（代码 ${code}）`)
  }
}

/**
 * 播放器报错时用：101 / 150 先问主进程（`diagnose`），其余直接翻译。
 * 问的过程出了任何错都当成 `unknown`——诊断只是为了说得更准，不能让错误本身报不出来。
 */
export async function explainPlayerError(
  code: number,
  diagnose: () => Promise<EmbedDiagnosis>,
): Promise<PlayerErrorInfo> {
  if (!isEmbedRefusal(code)) return describePlayerError(code)
  let diagnosis: EmbedDiagnosis = 'unknown'
  try {
    diagnosis = await diagnose()
  } catch {
    diagnosis = 'unknown'
  }
  return describePlayerError(code, diagnosis)
}

function hostOf(url: string): string | null {
  try {
    const u = new URL(url)
    return u.protocol === 'https:' ? u.hostname : null
  } catch {
    return null
  }
}

/** 这个 frame 是不是 YouTube 的嵌入播放器（youtube.com / youtube-nocookie.com 的 /embed/） */
export function isYouTubeEmbedUrl(url: string): boolean {
  const host = hostOf(url)
  if (!host || !/(^|\.)youtube(-nocookie)?\.com$/.test(host)) return false
  return new URL(url).pathname.startsWith('/embed/')
}

/**
 * 登录窗口走到这里就算登录完了：youtube.com 本站的页面（登录地址里 continue 指的就是首页）。
 * accounts.youtube.com、consent.youtube.com 这些是登录 / 同意流程的中间页，不算。
 */
export function isLoginDoneUrl(url: string): boolean {
  const host = hostOf(url)
  return host === 'www.youtube.com' || host === 'youtube.com' || host === 'm.youtube.com'
}

/**
 * 登录窗口里允许直接打开的地址：Google 账号流程会在 google.com（以及 google.com.tw 这类各地域名）、
 * youtube.com 的几个子域之间跳。别的地方（帮助文档以外的外链）不在这个小窗口里开。
 */
export function isLoginFlowUrl(url: string): boolean {
  const host = hostOf(url)
  if (!host) return false
  return (
    /(^|\.)google\.(com|co)(\.[a-z]{2})?$/.test(host) ||
    /(^|\.)google\.[a-z]{2}$/.test(host) ||
    /(^|\.)youtube\.com$/.test(host)
  )
}
