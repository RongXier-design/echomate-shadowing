import { describe, expect, it } from 'vitest'
import { allowAppPermission } from '../../electron/main/services/permissions'

/**
 * 默认 session 的权限闸（electron/main/services/permissions.ts）。
 * 同一个 session 里还有 YouTube 的 iframe、「登录 YouTube」窗口里的 Google 网页：
 * 麦克风只给应用自己的页面。
 */
const APP = 'http://127.0.0.1:53817/index.html'

describe('麦克风只给应用自己的页面', () => {
  it('应用自己的页面要 media → 给（地址带不带路径都认 origin）', () => {
    expect(allowAppPermission(APP, 'media', 'http://127.0.0.1:53817/index.html#/play')).toBe(true)
    expect(allowAppPermission(APP, 'media', 'http://127.0.0.1:53817')).toBe(true)
  })

  it('登录窗口里的 Google 网页、YouTube 的 iframe、别的网站要 media → 不给', () => {
    for (const u of [
      'https://accounts.google.com/ServiceLogin',
      'https://meet.google.com/abc',
      'https://www.youtube.com/embed/UF8uR6Z6KLc',
      'https://example.com/',
    ]) {
      expect(allowAppPermission(APP, 'media', u), u).toBe(false)
    }
  })

  it('同一台机器、换了端口也不算（不是这一次启动的渲染页）', () => {
    expect(allowAppPermission(APP, 'media', 'http://127.0.0.1:9999/')).toBe(false)
    expect(allowAppPermission(APP, 'media', 'http://localhost:53817/')).toBe(false)
  })

  it('应用自己的页面要别的权限 → 照旧不给', () => {
    for (const p of ['geolocation', 'notifications', 'clipboard-read', 'display-capture', 'openExternal']) {
      expect(allowAppPermission(APP, p, APP), p).toBe(false)
    }
  })

  it('地址缺了、读不懂、file:// 这类没有 origin 的 → 不给；应用地址本身没有也不给', () => {
    expect(allowAppPermission(APP, 'media', '')).toBe(false)
    expect(allowAppPermission(APP, 'media', null)).toBe(false)
    expect(allowAppPermission(APP, 'media', 'not a url')).toBe(false)
    expect(allowAppPermission('file:///app/index.html', 'media', 'file:///app/index.html')).toBe(false)
    expect(allowAppPermission('', 'media', APP)).toBe(false)
  })

  it('开发模式（Vite 的地址）同样按 origin 认', () => {
    expect(allowAppPermission('http://localhost:5173', 'media', 'http://localhost:5173/')).toBe(true)
  })
})
