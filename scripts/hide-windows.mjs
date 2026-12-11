#!/usr/bin/env node
/**
 * 给构建产物（out/main/index.js）打"不显示窗口"的补丁：起来的应用不弹窗口、不进 Dock、不抢焦点。
 *
 *   npm run build && npm run hide-windows
 *
 * `npm run shots` 自己会先构建再打补丁；跑端到端测试前想让窗口不弹出来，也是 build 之后跑这一句。
 * 只改 out/（不进版本库），源码不动：正常启动的应用照常显示窗口。
 * 打过的产物里有 `__E2E_HIDDEN__` 标记，再跑一次什么都不做；playwright.shots.config.ts 认的就是它。
 *
 * 补丁做两件事：
 *   1. 把 `win.on('ready-to-show', () => win.show())` 换成一个空回调——窗口一直是隐藏的；
 *   2. 在 `app.whenReady()` 前面把应用设成 accessory（不进 Dock、不激活），并关掉后台节流，
 *      不然隐藏窗口里的定时器和动画会被降频，截图和用例都会慢、会偶发超时。
 *      同一处把整个应用静音（mute-audio）：联网用例会真的播 YouTube，看不见的窗口不该出声。
 *   3. 同一处给之后造出来的**每个**窗口（browser-window-created）把 show / showInactive / focus
 *      换成空函数：主窗口以外的窗口（「登录 YouTube」那个）走的不是上面那一行，
 *      不处理的话点一下按钮就会弹出一个真窗口。focus 也要换：macOS 上 focus 一个隐藏窗口会把它带出来。
 * 找不到要换的那一行就报错退出，不静默放过：那说明 electron/main/index.ts 改了写法，补丁得跟着改。
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const MARK = '__E2E_HIDDEN__'
const SHOW = 'win.on("ready-to-show", () => win.show());'
const PRELUDE =
  // 产物是 ES 模块，没有 require：直接用它自己 import 进来的 app（打成 CommonJS 时叫 electron.app）
  'try { const __a = typeof electron !== "undefined" ? electron.app : app; __a.setActivationPolicy && __a.setActivationPolicy("accessory"); ' +
  '__a.dock && __a.dock.hide(); __a.commandLine.appendSwitch("disable-renderer-backgrounding"); ' +
  '__a.commandLine.appendSwitch("disable-background-timer-throttling"); ' +
  '__a.commandLine.appendSwitch("disable-backgrounding-occluded-windows"); ' +
  '__a.commandLine.appendSwitch("mute-audio"); ' +
  '__a.on("browser-window-created", (_e, __w) => { const __n = () => {}; __w.show = __n; __w.showInactive = __n; __w.focus = __n; }); } catch {}\n'

/** 打补丁（纯函数，单元测试直接验）。已经打过的原样返回 */
export function patchHidden(src) {
  if (src.includes(MARK)) return src
  const shows = src.split(SHOW).length - 1
  if (shows !== 1) throw new Error(`构建产物里 "${SHOW}" 应该恰好出现一次，实际 ${shows} 次`)
  let out = src.replace(SHOW, `/* ${MARK} */ win.on("ready-to-show", () => {});`)
  const ready = out.includes('electron.app.whenReady()') ? 'electron.app.whenReady()' : 'app.whenReady()'
  const i = out.indexOf(ready)
  if (i < 0) throw new Error('构建产物里找不到 app.whenReady()')
  out = out.slice(0, i) + PRELUDE + out.slice(i)
  return out
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..')
  const file = join(root, 'out/main/index.js')
  let src
  try {
    src = readFileSync(file, 'utf8')
  } catch {
    console.error(`没有找到 ${file}：先 npm run build。`)
    process.exit(1)
  }
  if (src.includes(MARK)) {
    console.log('已经打过补丁：', file)
  } else {
    writeFileSync(file, patchHidden(src))
    console.log('打好了不显示窗口的补丁：', file)
  }
}
