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
    plugins: [react()],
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
