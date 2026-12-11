/**
 * 默认 session 里谁能拿到麦克风（跟读录音）。
 *
 * 只放行一种情况：**应用自己的页面**（渲染页的 origin）要 `media`。其余一律拒绝。
 *
 * 为什么要看 origin，而不是只看权限类型：默认 session 里不止应用自己的页面——
 *   · 播放页里嵌着 YouTube 的 iframe；
 *   · 「登录 YouTube」那个窗口（和主窗口同一个 session，登录 cookie 才带得上）里是 Google 的网页，
 *     以及登录流程会经过的其他 Google 页面。
 * 只看类型的话，这些网页要麦克风 / 摄像头都会被直接同意，连提示都没有。
 *
 * 这个文件不 import electron，单元测试直接验（tests/unit/permissions.test.ts）。
 */

function originOf(url: string | null | undefined): string | null {
  if (!url) return null
  try {
    const o = new URL(url).origin
    // file:// / about:blank 这类的 origin 是字符串 "null"：一律不算
    return o === 'null' ? null : o
  } catch {
    return null
  }
}

/**
 * @param appUrl 应用渲染页的地址（构建后是 127.0.0.1 的随机端口，开发时是 Vite 的地址）
 * @param permission Electron 报上来的权限类型
 * @param requestingUrl 发起请求的那个页面 / frame 的地址或 origin
 */
export function allowAppPermission(
  appUrl: string,
  permission: string,
  requestingUrl: string | null | undefined,
): boolean {
  if (permission !== 'media') return false
  const app = originOf(appUrl)
  return app !== null && originOf(requestingUrl) === app
}
