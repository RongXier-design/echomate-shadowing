import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { extname, resolve, sep } from 'node:path'
import type { AddressInfo } from 'node:net'

/**
 * 把构建好的渲染进程用本地 http 伺服出去。
 *
 * 为什么不直接 loadFile：YouTube 会拒绝 file:// 来源的嵌入播放，
 * 表现为 IFrame API 正常加载、iframe 也建出来了，但抛错误码 153。
 * 它需要一个真正的 http origin。开发模式下 Vite 本来就是 http，
 * 所以这个 server 只在打包/构建后的运行路径上用。
 *
 * 只绑 127.0.0.1、只伺服 out/renderer 之下的文件、端口随机。
 */

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
  /**
   * ⚠️ `.wasm` 必须是 `application/wasm`，不能落到 octet-stream（v1-M7；v2.3 自动跟读加回来时一起回来）。
   *
   * `WebAssembly.instantiateStreaming` 会**校验 Content-Type**，不对就直接
   * 拒绝编译。emscripten（ort-web 的加载器）有一条退回
   * `arrayBuffer() + instantiate()` 的慢路，所以错的 MIME 未必表现成崩溃，
   * 而是"多花一次 14 MB 的解析 + 控制台里一句没人看的警告"。
   *
   * 这条只在**打包后**才成立：dev 下 Vite 自己伺服，MIME 一直是对的。
   * tests/e2e/auto-shadow.spec.ts 的「真的语音检测引擎」盯着那句警告。
   */
  '.wasm': 'application/wasm',
  /** VAD 模型。ort 是 fetch + arrayBuffer 取的，MIME 不影响，写明只为别落到未知类型 */
  '.onnx': 'application/octet-stream',
}

export interface RendererServer {
  url: string
  close(): void
}

export async function serveRenderer(rootDir: string): Promise<RendererServer> {
  const root = resolve(rootDir)

  const server: Server = createServer((req, res) => {
    void (async () => {
      const rawPath = decodeURIComponent((req.url ?? '/').split('?')[0])
      const rel = rawPath === '/' ? 'index.html' : rawPath.replace(/^\/+/, '')
      const filePath = resolve(root, rel)

      // 目录穿越防护：解析后必须仍在 root 之下
      if (filePath !== root && !filePath.startsWith(root + sep)) {
        res.writeHead(403).end('forbidden')
        return
      }

      try {
        const info = await stat(filePath)
        if (!info.isFile()) {
          res.writeHead(404).end('not found')
          return
        }
        res.writeHead(200, {
          'Content-Type': MIME[extname(filePath).toLowerCase()] ?? 'application/octet-stream',
          'Content-Length': String(info.size),
          'Cache-Control': 'no-store',
        })
        createReadStream(filePath).pipe(res)
      } catch {
        res.writeHead(404).end('not found')
      }
    })()
  })

  await new Promise<void>((ok, fail) => {
    server.once('error', fail)
    server.listen(0, '127.0.0.1', ok)
  })

  const { port } = server.address() as AddressInfo
  return {
    url: `http://127.0.0.1:${port}/`,
    close: () => server.close(),
  }
}
