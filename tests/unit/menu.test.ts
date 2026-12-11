import type { MenuItemConstructorOptions } from 'electron'
import { describe, expect, it, vi } from 'vitest'
import { buildMenuTemplate } from '../../electron/main/menu'
import type { MenuCommand } from '../../shared/menu'

/**
 * 菜单栏的模板结构（electron/main/menu.ts）。点下去之后界面怎么反应归端到端（tests/e2e/menu.spec.ts）。
 * 这里只用到模板这个纯函数，electron 换成空壳。
 */
vi.mock('electron', () => ({ app: {}, Menu: {} }))

type Item = MenuItemConstructorOptions

function build(isPackaged: boolean, devtools = false, sent: MenuCommand[] = [], logins: string[] = []): Item[] {
  return buildMenuTemplate({
    isPackaged,
    devtools,
    send: (cmd) => sent.push(cmd),
    openYouTubeLogin: () => logins.push('open'),
  })
}

const sub = (menu: Item): Item[] => menu.submenu as Item[]
const labels = (items: Item[]): string[] => items.map((i) => (i.type === 'separator' ? '—' : String(i.label)))
const find = (items: Item[], label: string): Item => {
  for (const m of items) {
    for (const i of sub(m)) if (i.label === label) return i
  }
  throw new Error(`没有「${label}」`)
}

describe('菜单栏模板', () => {
  it('五个菜单，全部中文', () => {
    expect(build(false).map((m) => m.label)).toEqual(['EchoMate', '编辑', '显示', '窗口', '帮助'])
  })

  it('应用菜单：关于、设置…、登录 YouTube…、隐藏三项、退出，按设计的顺序和分隔', () => {
    const app = sub(build(true)[0])
    expect(labels(app)).toEqual([
      '关于 EchoMate',
      '—',
      '设置…',
      '登录 YouTube…',
      '—',
      '隐藏 EchoMate',
      '隐藏其他',
      '全部显示',
      '—',
      '退出 EchoMate',
    ])
    expect(app[0].role).toBe('about')
    expect(find([build(true)[0]], '隐藏 EchoMate').accelerator).toBe('Command+H')
    expect(find([build(true)[0]], '隐藏其他').accelerator).toBe('Command+Alt+H')
    expect(find([build(true)[0]], '退出 EchoMate').role).toBe('quit')
  })

  it('设置… 绑在 ⌘, 上，点了把 open-settings 交给界面', () => {
    const sent: MenuCommand[] = []
    const item = find(build(true, false, sent), '设置…')
    expect(item.accelerator).toBe('CommandOrControl+,')
    expect(item.id).toBe('settings')
    ;(item.click as () => void)()
    expect(sent).toEqual(['open-settings'])
  })

  it('登录 YouTube… 直接让主进程开登录窗口，不经过界面', () => {
    const sent: MenuCommand[] = []
    const logins: string[] = []
    const item = find(build(true, false, sent, logins), '登录 YouTube…')
    expect(item.id).toBe('youtube-login')
    ;(item.click as () => void)()
    expect(logins).toEqual(['open'])
    expect(sent).toEqual([])
  })

  it('编辑菜单：撤销到全选都用 role（输入框里的 ⌘C / ⌘V / ⌘A / ⌘Z 靠它们）', () => {
    const edit = sub(build(true)[1])
    expect(labels(edit)).toEqual(['撤销', '重做', '—', '剪切', '拷贝', '粘贴', '全选'])
    expect(edit.filter((i) => i.type !== 'separator').map((i) => i.role)).toEqual([
      'undo',
      'redo',
      'cut',
      'copy',
      'paste',
      'selectAll',
    ])
  })

  it('打包版：显示菜单只有全屏，没有开发者工具和重新加载', () => {
    const view = sub(build(true)[2])
    expect(labels(view)).toEqual(['进入全屏'])
    expect(view[0].role).toBe('togglefullscreen')
    const roles = build(true).flatMap((m) => sub(m).map((i) => i.role))
    expect(roles).not.toContain('toggleDevTools')
    expect(roles).not.toContain('reload')
    expect(roles).not.toContain('forceReload')
  })

  it.each([
    ['非打包版', false, false],
    ['打包版 + SHADOW_DEVTOOLS=1', true, true],
  ])('%s：显示菜单追加重新加载、强制重新加载、开发者工具', (_name, isPackaged, devtools) => {
    const view = sub(build(isPackaged, devtools)[2])
    expect(labels(view)).toEqual(['进入全屏', '—', '重新加载', '强制重新加载', '开发者工具'])
    expect(view.slice(2).map((i) => i.role)).toEqual(['reload', 'forceReload', 'toggleDevTools'])
  })

  it('窗口菜单：最小化、缩放、关闭窗口（⌘W）', () => {
    const win = sub(build(true)[3])
    expect(labels(win)).toEqual(['最小化', '缩放', '—', '关闭窗口'])
    expect(win.map((i) => i.role)).toEqual(['minimize', 'zoom', undefined, 'close'])
    expect(win[3].accelerator).toBe('Command+W')
  })

  it('帮助菜单：重新看一遍上手引导，点了把 replay-onboarding 交给界面', () => {
    const sent: MenuCommand[] = []
    const help = sub(build(true, false, sent)[4])
    expect(labels(help)).toEqual(['重新看一遍上手引导'])
    ;(help[0].click as () => void)()
    expect(sent).toEqual(['replay-onboarding'])
  })

  it('用 role 的项都写了中文 label（不写的话 macOS 按系统语言给英文名）', () => {
    for (const m of build(false)) {
      for (const i of sub(m)) {
        if (i.type === 'separator') continue
        expect(i.label, `${String(i.role)} 没写 label`).toMatch(/[一-鿿]|EchoMate/)
      }
    }
  })
})
