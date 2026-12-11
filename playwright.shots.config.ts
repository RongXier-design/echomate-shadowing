import { readFileSync } from 'node:fs'
import { defineConfig } from '@playwright/test'

/**
 * `npm run shots` 的配置：把界面的每个画面截成图（scripts/shots.spec.ts）。
 *
 * 跑的是 `out/` 里的构建产物，和端到端测试同一套启动方式（tests/e2e/fixtures.ts）。
 * `npm run shots` 先构建，**再给产物打"不显示窗口"的补丁**（scripts/hide-windows.mjs）：
 * 截图要起几十次应用，不打补丁的话每次都会弹一个窗口出来抢焦点。补丁只改 out/（不进版本库），
 * 标记是 `__E2E_HIDDEN__`。直接 `npx playwright test --config playwright.shots.config.ts`
 * 绕过 npm 脚本时检查不到标记就拒绝运行。
 * 确实想看着窗口弹出来跑（比如在一台没人用的机器上），设 `SHOTS_SHOW_WINDOWS=1`。
 */
const MAIN = 'out/main/index.js'
if (process.env.SHOTS_SHOW_WINDOWS !== '1') {
  let built = ''
  try {
    built = readFileSync(MAIN, 'utf8')
  } catch {
    throw new Error(`没有找到 ${MAIN}：用 npm run shots（它会先构建、再打不显示窗口的补丁）。`)
  }
  if (!built.includes('__E2E_HIDDEN__')) {
    throw new Error(
      `${MAIN} 没有打过不显示窗口的补丁，截图会一直弹窗口，拒绝运行。\n` +
        '用 npm run shots，或者 npm run build 之后先 npm run hide-windows，' +
        '或者设 SHOTS_SHOW_WINDOWS=1 接受窗口弹出来。',
    )
  }
}

export default defineConfig({
  testDir: './scripts',
  testMatch: 'shots.spec.ts',
  // 每张图起自己的应用、用自己的临时目录，互不相干
  workers: process.env.E2E_WORKERS ? Number(process.env.E2E_WORKERS) : 4,
  fullyParallel: true,
  timeout: 90_000,
  expect: { timeout: 15_000 },
  outputDir: './artifacts/shots-results',
  reporter: [['list']],
  // 两个尺寸各截一遍：默认窗口（应用自己开出来的大小）和最小窗口（应用声明的下限）
  projects: [{ name: 'default' }, { name: 'min' }],
})
