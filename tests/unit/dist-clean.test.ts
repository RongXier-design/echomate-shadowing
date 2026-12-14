import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { cleanUnpackedApps } from '../../scripts/dist-clean.ts'

/**
 * `npm run dist` 打完 dmg 后删 dist 里那份未压缩的 Rami.app（scripts/dist-clean.ts）。
 * 全在 mkdtemp 里造假的 dist，不为测试去打包。
 */
describe('打完 dmg 删掉 dist 里的 Rami.app', () => {
  let dist: string
  beforeEach(() => {
    dist = join(mkdtempSync(join(tmpdir(), 'rami-dist-clean-')), 'dist')
    mkdirSync(dist)
  })
  afterEach(() => rmSync(join(dist, '..'), { recursive: true, force: true }))

  const fakeApp = (dir: string) => mkdirSync(join(dist, dir, 'Rami.app', 'Contents', 'MacOS'), { recursive: true })
  const file = (name: string) => writeFileSync(join(dist, name), 'x')

  it('有 dmg：删掉 mac-arm64/（连同 Rami.app），dmg 和其他记录文件都留着', () => {
    fakeApp('mac-arm64')
    for (const f of ['Rami-2.1.0-arm64.dmg', 'Rami-2.1.0-arm64.dmg.blockmap', 'latest-mac.yml', 'builder-debug.yml']) file(f)

    const r = cleanUnpackedApps(dist)

    expect(r.skipped).toBeUndefined()
    expect(r.removed).toEqual([join(dist, 'mac-arm64')])
    expect(readdirSync(dist).sort()).toEqual([
      'Rami-2.1.0-arm64.dmg',
      'Rami-2.1.0-arm64.dmg.blockmap',
      'builder-debug.yml',
      'latest-mac.yml',
    ])
  })

  it('mac/、mac-universal/ 也算（别的架构打出来的），名字只是像的目录不碰', () => {
    fakeApp('mac')
    fakeApp('mac-universal')
    mkdirSync(join(dist, 'machine-notes'))
    file('Rami-2.1.0-universal.dmg')

    cleanUnpackedApps(dist)

    expect(existsSync(join(dist, 'mac'))).toBe(false)
    expect(existsSync(join(dist, 'mac-universal'))).toBe(false)
    expect(existsSync(join(dist, 'machine-notes'))).toBe(true)
  })

  it('没有 dmg（打包没成功）：一个都不删，留着现场', () => {
    fakeApp('mac-arm64')

    const r = cleanUnpackedApps(dist)

    expect(r.removed).toEqual([])
    expect(r.skipped).toContain('没有 dmg')
    expect(existsSync(join(dist, 'mac-arm64', 'Rami.app'))).toBe(true)
  })

  it('dist 里本来就没有 .app：什么都不做，不报错', () => {
    file('Rami-2.1.0-arm64.dmg')
    expect(cleanUnpackedApps(dist)).toEqual({ removed: [] })
  })

  it('dist 不存在：不报错', () => {
    expect(cleanUnpackedApps(join(dist, 'nope')).skipped).toContain('不存在')
  })
})
