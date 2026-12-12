import { copyFileSync, mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import { build as viteBuild, type Plugin, type Rollup } from 'vite'
import react from '@vitejs/plugin-react'

/**
 * 开着 sandbox 的窗口用的 preload（眼下只有「登录 YouTube」小窗那一个）。
 *
 * 沙箱里的 preload 当普通脚本跑，不认 import / export，只能是 CommonJS；
 * 主窗口的 preload（不开 sandbox）照旧是 ES 模块，electron-vite 的 preload 又只许一种格式——
 * 所以这一个单独打包成 CommonJS（`out/preload/<name>.cjs`），作为产物塞进 preload 那次构建里。
 * 开发模式下改了它的源文件同样会触发重建（addWatchFile）。
 */
function sandboxedPreload(name: string, entry: string): Plugin {
  return {
    name: `echomate:sandboxed-preload:${name}`,
    apply: 'build',
    async buildStart() {
      const result = await viteBuild({
        configFile: false,
        logLevel: 'warn',
        build: {
          write: false,
          minify: false,
          target: 'esnext',
          lib: { entry, formats: ['cjs'], fileName: () => `${name}.cjs` },
          rollupOptions: { external: ['electron'] },
        },
      })
      const outputs = (Array.isArray(result) ? result : [result]) as Rollup.RollupOutput[]
      for (const chunk of outputs.flatMap((o) => o.output)) {
        if (chunk.type !== 'chunk') continue
        for (const id of chunk.moduleIds) if (!id.startsWith('\0')) this.addWatchFile(id)
        this.emitFile({ type: 'asset', fileName: chunk.fileName, source: chunk.code })
      }
    },
  }
}

/**
 * 自动跟读（语音检测）运行时要的两个文件，每次 dev / build 开始时从 node_modules 拷到 `src/public/vad/`。
 *
 * | 文件 | 谁去加载 |
 * |---|---|
 * | `silero_vad_v5.onnx`（模型） | vad-web 用 `fetch()` 取 |
 * | `vad.worklet.bundle.min.js`（AudioWorklet） | `audioWorklet.addModule()` 取 |
 *
 * 都是浏览器层面的普通请求，必须是**本地同源**的：打包后的页面有严格的 CSP、不许外部来源，
 * 离线时也拉不到 CDN。放在 `public/` 下，dev server 照常伺服，构建时原样拷进 `out/renderer/`，
 * 两种模式都是 `/vad/...` 这一个路径。
 *
 * onnxruntime-web 的 `.mjs` / `.wasm` **不在这里**，由 Vite 的 `?url` 接管（见 src/vad/engine.ts 顶上）。
 *
 * v2.1 是手动跑 `npm run vad:assets` 拷的，忘了跑就"自动跟读打不开"、还不报错。
 * 挂在构建上就不会忘。拷出来的文件不入库（.gitignore），wasm 那边也不入库。
 */
function vadAssets(): Plugin {
  const dist = resolve(__dirname, 'node_modules/@ricky0123/vad-web/dist')
  const dest = resolve(__dirname, 'src/public/vad')
  return {
    name: 'echomate:vad-assets',
    buildStart() {
      mkdirSync(dest, { recursive: true })
      for (const name of ['silero_vad_v5.onnx', 'vad.worklet.bundle.min.js']) {
        copyFileSync(resolve(dist, name), resolve(dest, name))
      }
    },
  }
}

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()],
    build: {
      lib: { entry: resolve(__dirname, 'electron/main/index.ts') },
    },
    resolve: {
      alias: { '@shared': resolve(__dirname, 'shared') },
    },
  },
  preload: {
    plugins: [
      externalizeDepsPlugin(),
      sandboxedPreload('youtube-login', resolve(__dirname, 'electron/preload/youtube-login.ts')),
    ],
    build: {
      lib: { entry: resolve(__dirname, 'electron/preload/index.ts') },
    },
  },
  renderer: {
    root: resolve(__dirname, 'src'),
    plugins: [react(), vadAssets()],
    resolve: {
      alias: { '@shared': resolve(__dirname, 'shared') },
    },
    build: {
      rollupOptions: {
        input: { index: resolve(__dirname, 'src/index.html') },
      },
    },
  },
})
