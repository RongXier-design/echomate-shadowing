/**
 * 品牌字和应用图标的源文件（2026-12-14，换成 Rami 的标志设计）。
 *
 * 这几样东西丢了或路径错了都**不报错**：字体退回系统的 Bodoni 72，图标退回 Electron 默认图标，
 * 只有用眼睛看才发现。这里把"文件在、路径对得上"钉住。
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT = resolve(__dirname, '../..')
const read = (p: string) => readFileSync(join(ROOT, p), 'utf8')
const FONT = 'src/assets/fonts/BodoniModa-latin-opsz-wght.woff2'

describe('品牌字 Bodoni Moda', () => {
  it('字体文件在，而且是 woff2', () => {
    const buf = readFileSync(join(ROOT, FONT))
    expect(buf.subarray(0, 4).toString('latin1')).toBe('wOF2')
  })

  it('index.css 的 @font-face 指向这份文件，--display 排第一的就是它', () => {
    const css = read('src/index.css')
    const url = css.match(/@font-face\s*{[^}]*font-family:\s*'Bodoni Moda'[^}]*url\('([^']+)'\)/)?.[1]
    expect(url, 'index.css 里找不到 Bodoni Moda 的 @font-face').toBeTruthy()
    expect(resolve(join(ROOT, 'src'), url!)).toBe(join(ROOT, FONT))
    expect(css).toMatch(/--display:\s*'Bodoni Moda',/)
  })

  it('报头、启动页、引导页的应用名都用品牌字的 Bold、opsz 11', () => {
    for (const [file, sel] of [
      ['src/styles/shell.css', '.brand'],
      ['src/styles/extras.css', '.ex-splash-brand'],
      ['src/styles/onboard.css', '.ob-brand'],
    ]) {
      const block = read(file).match(new RegExp(`\\n${sel.replace('.', '\\.')} {([^}]*)}`))?.[1] ?? ''
      expect(block, `${file} ${sel}`).toContain('font-family: var(--display);')
      expect(block, `${file} ${sel}`).toContain('font-weight: 700;')
      expect(block, `${file} ${sel}`).toContain("font-variation-settings: 'opsz' 11;")
    }
  })
})

describe('应用图标', () => {
  it('icon.svg 引用的字体路径对得上（出图时 R 要用这份字体画）', () => {
    const svg = read('build/icon.svg')
    const url = svg.match(/url\('([^']+\.woff2)'\)/)?.[1]
    expect(url).toBeTruthy()
    expect(resolve(dirname(join(ROOT, 'build/icon.svg')), url!)).toBe(join(ROOT, FONT))
  })

  it('svg、png、icns 三个都入库了', () => {
    for (const f of ['build/icon.svg', 'build/icon.png', 'build/icon.icns']) {
      expect(existsSync(join(ROOT, f)), f).toBe(true)
    }
  })
})
