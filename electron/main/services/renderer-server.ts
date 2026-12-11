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
