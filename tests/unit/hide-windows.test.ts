import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
// @ts-expect-error 纯 JS 脚本没有类型声明（和 dict-build 那几个脚本一样直接跑在 node 里）
import { MARK, patchHidden } from '../../scripts/hide-windows.mjs'

/**
 * 「不显示窗口」的补丁（scripts/hide-windows.mjs）。`npm run shots` 靠它不弹几十个窗口。
 *
 * 补丁按字面找构建产物里的那一行。electron/main/index.ts 哪天换了写法，补丁会找不到、报错——
 * 这里提前把那种情况拦在单元测试里，而不是等有人跑截图时才发现。
 */
const BUILT = [
  'const electron = require("electron");',
  'function createWindow() {',
  '  win.on("ready-to-show", () => win.show());',
  '}',
  'electron.app.whenReady().then(() => createWindow());',
].join('\n')

describe('不显示窗口的补丁', () => {
  it('窗口不再 show，应用在 whenReady 之前设成 accessory；带标记', () => {
    const out: string = patchHidden(BUILT)
    expect(out).toContain(MARK)
    expect(out).not.toContain('win.show()')
    expect(out).toContain('win.on("ready-to-show", () => {});')
    expect(out.indexOf('setActivationPolicy("accessory")')).toBeLessThan(out.indexOf('electron.app.whenReady()'))
  })

  it('之后造出来的每个窗口（比如登录 YouTube 那个）也不显示：show / showInactive / focus 换成空函数', () => {
    const out: string = patchHidden(BUILT)
    const prelude = out.slice(0, out.indexOf('electron.app.whenReady()'))
    expect(prelude).toContain('"browser-window-created"')
    for (const m of ['show', 'showInactive', 'focus']) expect(prelude).toContain(`__w.${m} = __n`)
  })

  it('打两次和打一次一样', () => {
    const once: string = patchHidden(BUILT)
    expect(patchHidden(once)).toBe(once)
  })

  it('找不到那一行就报错，不静默放过', () => {
    expect(() => patchHidden(BUILT.replace('win.show()', 'win.showInactive()'))).toThrow()
  })

  it('源码里还是补丁认得的写法：ready-to-show 时 win.show()，恰好一处', () => {
    const src = readFileSync(join(import.meta.dirname, '../../electron/main/index.ts'), 'utf8')
    expect(src.split("win.on('ready-to-show', () => win.show())").length - 1).toBe(1)
  })

  it('npm run shots 先构建、再打补丁、再截图', () => {
    const pkg = JSON.parse(readFileSync(join(import.meta.dirname, '../../package.json'), 'utf8'))
    expect(pkg.scripts.shots).toMatch(/^npm run build && node scripts\/hide-windows\.mjs && playwright test/)
  })
})
