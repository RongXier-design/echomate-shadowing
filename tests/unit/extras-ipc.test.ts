import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MIC_SETTINGS_URL, registerExtrasIpc } from '../../electron/main/ipc/extras'
import { openDb, type Db } from '../../electron/main/services/db'
import { ALL_TIPS_SEEN } from '../../shared/tips'

/**
 * 提示状态和「打开系统设置」在主进程这一侧的通道契约。
 * 最要紧的一条：跑测试的时候**不许真的把系统设置拉到用户面前**。
 * electron 换成替身，接线归端到端用例。
 */

type Handler = (event: unknown, ...args: unknown[]) => unknown
const handlers = vi.hoisted(() => new Map<string, Handler>())
const opened = vi.hoisted(() => [] as string[])
const access = vi.hoisted(() => ({ value: 'granted' as string }))

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: Handler) => {
      if (handlers.has(channel)) throw new Error(`重复注册 ${channel}`)
      handlers.set(channel, fn)
    },
  },
  systemPreferences: {
    getMediaAccessStatus: () => access.value,
  },
  shell: {
    openExternal: async (url: string) => {
      opened.push(url)
    },
  },
}))

let dir: string
let db: Db | null

beforeEach(() => {
  handlers.clear()
  opened.length = 0
  dir = mkdtempSync(join(tmpdir(), 'shadow-extras-'))
  db = openDb(join(dir, 'test.db'))
})
afterEach(() => {
  db?.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('extras IPC 契约', () => {
  it('恰好注册四条通道', () => {
    registerExtrasIpc(() => db, {})
    expect([...handlers.keys()].sort()).toEqual([
      'system:micAccess',
      'system:openMicSettings',
      'tips:get',
      'tips:seen',
    ])
  })

  it.runIf(process.platform === 'darwin')('麦克风权限：照系统说的回，认不出的值当作没问过', () => {
    registerExtrasIpc(() => db, {})
    for (const v of ['granted', 'denied', 'restricted', 'not-determined']) {
      access.value = v
      expect(handlers.get('system:micAccess')!({})).toBe(v)
    }
    access.value = 'unknown'
    expect(handlers.get('system:micAccess')!({})).toBe('not-determined')
  })

  it('提示：新库两条都没看过；记一条只动那一条；不认识的 id 不写', () => {
    registerExtrasIpc(() => db, {})
    expect(handlers.get('tips:get')!({})).toEqual({ lookup: false, listen: false })
    expect(handlers.get('tips:seen')!({}, 'lookup')).toEqual({ lookup: true, listen: false })
    expect(handlers.get('tips:seen')!({}, 'nope')).toEqual({ lookup: true, listen: false })
  })

  it('SHADOW_TIPS=0 或库没起来：当作都看过', () => {
    registerExtrasIpc(() => db, { SHADOW_TIPS: '0' })
    expect(handlers.get('tips:get')!({})).toEqual(ALL_TIPS_SEEN)
    handlers.clear()
    registerExtrasIpc(() => null, {})
    expect(handlers.get('tips:get')!({})).toEqual(ALL_TIPS_SEEN)
  })

  it('正常运行：打开的是「隐私与安全性 › 麦克风」那一页', async () => {
    registerExtrasIpc(() => db, {})
    const res = await handlers.get('system:openMicSettings')!({})
    expect(res).toEqual({ opened: true, url: MIC_SETTINGS_URL })
    expect(opened).toEqual([MIC_SETTINGS_URL])
    expect(MIC_SETTINGS_URL).toContain('Privacy_Microphone')
  })

  it.each([
    ['测试用的独立数据目录', { SHADOW_USER_DATA: '/tmp/x' }],
    ['网络闸开着（离线测试）', { SHADOW_NO_NETWORK: '1' }],
  ])('%s：不打开系统设置，如实回 opened: false', async (_name, env) => {
    registerExtrasIpc(() => db, env)
    const res = await handlers.get('system:openMicSettings')!({})
    expect(res).toEqual({ opened: false, url: MIC_SETTINGS_URL })
    expect(opened).toEqual([])
  })
})
