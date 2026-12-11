import { defineConfig } from '@playwright/test'

/**
 * @live 是真实联网的测试。默认排除（慢、要联网、会因第三方故障而红），
 * LIVE=1 时反过来只跑它们——两者是互斥的两种模式，
 * 所以用同一个开关同时设 grep 和 grepInvert，不能在配置里写死 grepInvert
 * 再叠加命令行 --grep，那样会筛出空集。
 */
const LIVE = process.env.LIVE === '1'

export default defineConfig({
  testDir: './tests/e2e',
  grep: LIVE ? /@live/ : undefined,
  grepInvert: LIVE ? undefined : /@live/,
  // 每条用例都启动自己的应用、用自己的临时数据目录（见 fixtures.ts），互不相干，
  // 所以可以几条同时跑。同一个文件里的用例仍然按顺序跑（fullyParallel: false）。
  // 机器慢或者要排查偶发失败时，用 E2E_WORKERS=1 退回一条一条跑。
  workers: process.env.E2E_WORKERS ? Number(process.env.E2E_WORKERS) : 4,
  fullyParallel: false,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  outputDir: './artifacts/test-results',
  reporter: [['list'], ['html', { outputFolder: './artifacts/playwright-report', open: 'never' }]],
  use: {
    trace: 'retain-on-failure',
  },
})
