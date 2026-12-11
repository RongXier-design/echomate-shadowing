import { readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createKeyEcho, followScrollBehavior, KEY_ECHO_MS, type EchoTarget } from '../../src/hooks/motion'
import { announce, useAnnounceStore } from '../../src/store/announce'
import { goalReached } from '../../src/store/study'

/** 一个够按键回声用的假按钮：只记属性 */
function fakeButton(opts: { disabled?: boolean; inert?: boolean } = {}) {
  const attrs = new Set<string>()
  const el: EchoTarget & { has(name: string): boolean } = {
    disabled: opts.disabled ?? false,
    setAttribute: (name) => void attrs.add(name),
    removeAttribute: (name) => void attrs.delete(name),
    closest: (sel) => (sel === '[inert]' && opts.inert ? {} : null),
    has: (name) => attrs.has(name),
  }
  return el
}

describe('按键回声（key-echo）', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('亮 120ms 后自己熄掉', () => {
    const echo = createKeyEcho()
    const btn = fakeButton()
    expect(echo.echo(btn)).toBe(true)
    expect(btn.has('data-echo')).toBe(true)
    vi.advanceTimersByTime(KEY_ECHO_MS - 1)
    expect(btn.has('data-echo')).toBe(true)
    vi.advanceTimersByTime(1)
    expect(btn.has('data-echo')).toBe(false)
  })

  it('连按：先熄掉上一个，新的重新计时', () => {
    const echo = createKeyEcho()
    const a = fakeButton()
    const b = fakeButton()
    echo.echo(a)
    vi.advanceTimersByTime(100)
    echo.echo(b)
    expect(a.has('data-echo')).toBe(false)
    expect(b.has('data-echo')).toBe(true)
    // 上一次的定时器不能把新亮的那个提前熄掉
    vi.advanceTimersByTime(100)
    expect(b.has('data-echo')).toBe(true)
    vi.advanceTimersByTime(20)
    expect(b.has('data-echo')).toBe(false)
  })

  it('按不了的按钮不亮：disabled、在 inert 里、或者没找到', () => {
    const echo = createKeyEcho()
    const off = fakeButton({ disabled: true })
    const locked = fakeButton({ inert: true })
    expect(echo.echo(off)).toBe(false)
    expect(echo.echo(locked)).toBe(false)
    expect(echo.echo(null)).toBe(false)
    expect(off.has('data-echo')).toBe(false)
    expect(locked.has('data-echo')).toBe(false)
  })

  it('换个属性名复用（开关拨动时的 data-sliding）：只碰那一个属性', () => {
    const slide = createKeyEcho(KEY_ECHO_MS, 'data-sliding')
    const btn = fakeButton()
    slide.echo(btn)
    expect(btn.has('data-sliding')).toBe(true)
    expect(btn.has('data-echo')).toBe(false)
    vi.advanceTimersByTime(KEY_ECHO_MS)
    expect(btn.has('data-sliding')).toBe(false)
  })

  it('clear()（窗口失焦、卸载）立刻熄掉，之后定时器到点也不出错', () => {
    const echo = createKeyEcho()
    const btn = fakeButton()
    echo.echo(btn)
    echo.clear()
    expect(btn.has('data-echo')).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('字幕跟随滚动', () => {
  it('只有自动推进、且没开减少动态效果时才平滑', () => {
    expect(followScrollBehavior(true, false)).toBe('smooth')
    expect(followScrollBehavior(false, false)).toBe('auto')
    expect(followScrollBehavior(true, true)).toBe('auto')
    expect(followScrollBehavior(false, true)).toBe('auto')
  })
})

describe('今日目标达成', () => {
  it('到了或超过就算；没设目标永远不算', () => {
    expect(goalReached(29 * 60_000, 30 * 60_000)).toBe(false)
    expect(goalReached(30 * 60_000, 30 * 60_000)).toBe(true)
    expect(goalReached(45 * 60_000, 30 * 60_000)).toBe(true)
    expect(goalReached(45 * 60_000, 0)).toBe(false)
  })
})

describe('读屏播报', () => {
  it('同一句话连说两次也换一个序号（播报区据此重念）', () => {
    const before = useAnnounceStore.getState().seq
    announce('已收藏到生词本')
    announce('已收藏到生词本')
    const s = useAnnounceStore.getState()
    expect(s.text).toBe('已收藏到生词本')
    expect(s.seq).toBe(before + 2)
  })
})

/**
 * 样式里的 transition / animation 只许用动效变量（--mo-*）。
 * 散的毫秒数和曲线一旦开了头，几个月后就会长出 90、150、300。
 *
 * 两处例外是"假进度"而不是过渡，时长有自己的含义：启动画面那条 3 秒的进度线（和 SPLASH_MAX_MS 对上）、
 * 加载时不知道进度的那一段来回走。
 */
describe('动效只用变量', () => {
  const ROOT = resolve(__dirname, '../..')
  const files = [
    join(ROOT, 'src/index.css'),
    ...readdirSync(join(ROOT, 'src/styles')).map((f) => join(ROOT, 'src/styles', f)),
  ].filter((f) => f.endsWith('.css'))
  const ALLOWED = new Set(['ex-splash-progress 3s cubic-bezier(0.2, 0.6, 0.3, 1) both', 'ep-progress-slide 1.6s ease-in-out infinite alternate'])

  it.each(files.map((f) => [f.slice(ROOT.length + 1), f]))('%s', (_name, file) => {
    const css = readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
    const bad: string[] = []
    for (const m of css.matchAll(/(?:^|[;{\s])(transition|animation)(?:-duration|-timing-function|-delay)?\s*:\s*([^;}]+)/g)) {
      const value = m[2].replace(/\s+/g, ' ').trim()
      if (ALLOWED.has(value) || value === 'none') continue
      // 去掉变量之后不许再剩下时长或曲线（0ms 是"这一个不要过渡"的写法，允许）
      const rest = value.replace(/var\(--mo-[a-z]+\)/g, '').replace(/\b0m?s\b/g, '')
      if (/\d(?:\.\d+)?m?s\b|cubic-bezier|\bease(?:-in|-out|-in-out)?\b|steps\(/.test(rest)) bad.push(`${m[1]}: ${value}`)
    }
    expect(bad).toEqual([])
  })
})
