/**
 * Electron 主进程脚本：把 build/icon.svg 渲染成 1024×1024 的透明 PNG。
 * 只由 scripts/make-icon-png.mjs 调用，不要单独跑。
 *
 * 为什么借 Electron 渲染：图标里的 R 是 Bodoni Moda 的字形（<text>），要用应用里打包的
 * 那份字体文件画；Electron 自带的 Chromium 正好能加载它，不用再装任何画图工具。
 *
 * 参数：<svg 路径> <输出 png 路径>
 */
const { app, BrowserWindow } = require('electron')
const { writeFileSync } = require('node:fs')

const [svgPath, outPath] = process.argv.slice(-2)
const SIZE = 1024

app.dock?.hide()

const fail = (msg) => {
  console.error(msg)
  app.exit(1)
}
setTimeout(() => fail('渲染超时（30 秒）'), 30_000)

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    show: false,
    width: SIZE,
    height: SIZE,
    useContentSize: true,
    frame: false,
    transparent: true,
    webPreferences: { offscreen: true },
  })
  await win.loadFile(svgPath)
  // 字体没加载上的话 R 会退成别的衬线字，图标就错了——宁可报错也不出图
  const fonts = await win.webContents.executeJavaScript(
    'document.fonts.ready.then(() => [...document.fonts].map((f) => f.family + ":" + f.status))',
  )
  if (!fonts.some((s) => s === 'Bodoni Moda:loaded')) return fail(`字体没加载上：${fonts.join(', ')}`)
  await new Promise((r) => setTimeout(r, 300))
  // Retina 屏上离屏渲染按 2 倍出图（2048），这里缩回 1024——相当于超采样，边缘反而更平滑
  let img = await win.webContents.capturePage()
  if (img.getSize().width !== SIZE) img = img.resize({ width: SIZE, height: SIZE, quality: 'best' })
  const { width, height } = img.getSize()
  if (width !== SIZE || height !== SIZE) return fail(`渲染尺寸不对：${width}×${height}`)
  writeFileSync(outPath, img.toPNG())
  app.exit(0)
})
