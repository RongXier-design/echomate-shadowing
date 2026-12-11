import { readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * 端到端分组命令和冒烟子集的守卫。
 *
 * 分组命令（e2e:play 等）是手写的文件清单。新加一个 spec 忘了写进去，
 * 分组跑全绿也不代表那个文件跑过；写进了两组，就会白跑两遍。
 * 靠记性拦不住，这里纯文本扫一遍 package.json 和 tests/e2e。
 */

const ROOT = resolve(import.meta.dirname, '../..')
const E2E_DIR = join(ROOT, 'tests', 'e2e')
const GROUPS = ['e2e:play', 'e2e:lookup', 'e2e:shell', 'e2e:onboard', 'e2e:data']

const scripts: Record<string, string> = JSON.parse(
  readFileSync(join(ROOT, 'package.json'), 'utf-8'),
).scripts
const specFiles = readdirSync(E2E_DIR).filter((f) => f.endsWith('.spec.ts'))

function filesOf(name: string): string[] {
  return [...scripts[name].matchAll(/tests\/e2e\/([\w-]+\.spec\.ts)/g)].map((m) => m[1])
}

describe('端到端分组命令', () => {
  it('五组命令都在，而且不重新构建', () => {
    for (const name of GROUPS) {
      expect(scripts[name], name).toMatch(/^playwright test /)
      expect(scripts[name], name).not.toContain('build')
    }
  })

  it('tests/e2e 里每个 spec 文件恰好属于一组', () => {
    const seen = new Map<string, string[]>()
    for (const name of GROUPS) {
      for (const f of filesOf(name)) seen.set(f, [...(seen.get(f) ?? []), name])
    }
    const missing = specFiles.filter((f) => !seen.has(f))
    const duplicated = [...seen].filter(([, gs]) => gs.length > 1).map(([f, gs]) => `${f}: ${gs.join(', ')}`)
    const stale = [...seen.keys()].filter((f) => !specFiles.includes(f))
    expect(missing, '没有分组的 spec').toEqual([])
    expect(duplicated, '分到多组的 spec').toEqual([])
    expect(stale, '分组里写了但文件不存在').toEqual([])
  })
})

describe('冒烟子集', () => {
  // 只认 test('...', { tag: '@smoke' } ...) 这种写法，和 e2e:smoke 的 --grep @smoke 对得上
  const tagged = specFiles.flatMap((f) => {
    const src = readFileSync(join(E2E_DIR, f), 'utf-8')
    return [...src.matchAll(/tag:\s*(?:\[[^\]]*)?['"]@smoke['"]/g)].map(() => f)
  })

  it('e2e:smoke 按 @smoke 标签筛', () => {
    expect(scripts['e2e:smoke']).toBe('playwright test --grep @smoke')
  })

  it('条数在 20 到 45 之间：太少盖不住主流程，太多就不快了', () => {
    expect(tagged.length).toBeGreaterThanOrEqual(20)
    expect(tagged.length).toBeLessThanOrEqual(45)
  })

  it('联网的 @live 用例不进冒烟（默认配置会把它们排除，打了标签也跑不到）', () => {
    const live = specFiles.filter((f) => f.includes('-live'))
    expect(tagged.filter((f) => live.includes(f))).toEqual([])
  })
})
