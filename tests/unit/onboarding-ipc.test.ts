import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { openDb, type Db } from '../../electron/main/services/db'
import { cleanUpInterruptedReplay, onboardingPending, registerOnboardingIpc } from '../../electron/main/ipc/onboarding'
import { readOnboardingDone, readReplaySample, writeOnboardingDone } from '../../electron/main/services/settings'

/**
 * 首次启动引导在主进程这一侧的事：「走完了没有」记在哪儿、怎么读。
 * （「打开系统设置」的通道在 ipc/extras.ts，用例在 extras-ipc.test.ts。）
 *
 * 和 vocab-ipc.test.ts 一样把 electron 换成替身：这里验的是通道契约，
 * 接线（index.ts 有没有注册、preload 有没有暴露）归 tests/e2e/onboarding.spec.ts。
 */

type Handler = (event: unknown, ...args: unknown[]) => unknown
const handlers = vi.hoisted(() => new Map<string, Handler>())

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: Handler) => {
      if (handlers.has(channel)) throw new Error(`重复注册 ${channel}`)
      handlers.set(channel, fn)
    },
  },
}))

let dir: string
let db: Db | null

const doneRow = () =>
  db!.prepare("SELECT value FROM settings WHERE key = 'onboarding.doneAt'").get() as
    | { value: string }
    | undefined

beforeEach(() => {
  handlers.clear()
  dir = mkdtempSync(join(tmpdir(), 'shadow-onboarding-'))
  db = openDb(join(dir, 'test.db'))
})
afterEach(() => {
  db?.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('引导走完了没有', () => {
  it('新库：没走过，要出引导', () => {
    expect(readOnboardingDone(db!)).toBe(false)
    expect(onboardingPending(db, {})).toBe(true)
  })

  it('记下之后不再出；库里是一行时间戳', () => {
    writeOnboardingDone(db!, 1_700_000_000_000)
    expect(readOnboardingDone(db!)).toBe(true)
    expect(onboardingPending(db, {})).toBe(false)
    expect(doneRow()).toEqual({ value: '1700000000000' })
  })

  it('重复记不改第一次的时刻', () => {
    writeOnboardingDone(db!, 1000)
    writeOnboardingDone(db!, 2000)
    expect(doneRow()).toEqual({ value: '1000' })
  })

  it('SHADOW_ONBOARDED=1（测试默认）：不出引导，而且**不往库里写**', () => {
    expect(onboardingPending(db, { SHADOW_ONBOARDED: '1' })).toBe(false)
    expect(doneRow()).toBeUndefined()
  })

  it("SHADOW_ONBOARDED 只认 '1'：'0' 和空串都照库里的来", () => {
    expect(onboardingPending(db, { SHADOW_ONBOARDED: '0' })).toBe(true)
    expect(onboardingPending(db, { SHADOW_ONBOARDED: '' })).toBe(true)
  })

  describe('老库升级上来（没有"走完了"那一行，但已经有人在用）', () => {
    const addVideo = (videoId: string) =>
      db!
        .prepare("INSERT INTO videos (video_id, url, title, created_at) VALUES (?, ?, 't', 1)")
        .run(videoId, `https://www.youtube.com/watch?v=${videoId}`)
    const addVocab = () =>
      db!
        .prepare("INSERT INTO vocab_items (term, kind, card_json, created_at) VALUES ('grit', 'word', '{}', 1)")
        .run()

    it('库里有别的视频：不出引导，并且就地记下', () => {
      addVideo('dQw4w9WgXcQ')
      expect(onboardingPending(db, {}, 5000)).toBe(false)
      expect(doneRow()).toEqual({ value: '5000' })
    })

    it('生词本里有东西：不出引导', () => {
      addVocab()
      expect(onboardingPending(db, {}, 5000)).toBe(false)
      expect(readOnboardingDone(db!)).toBe(true)
    })

    it('只有引导自己放进去的示例视频：那是没走完就退出，下次还要出', () => {
      addVideo('RcGyVTAoXEU')
      expect(onboardingPending(db, {})).toBe(true)
      expect(doneRow()).toBeUndefined()
    })
  })

  it('库没起来：不出引导', () => {
    expect(onboardingPending(null, {})).toBe(false)
  })
})

describe('onboarding IPC 契约', () => {
  it('恰好注册两条通道', () => {
    registerOnboardingIpc(() => db)
    expect([...handlers.keys()]).toEqual(['onboarding:complete', 'onboarding:replay-sample'])
  })

  it('onboarding:replay-sample 只认 true；false 和别的值都抹掉那一行', () => {
    registerOnboardingIpc(() => db)
    const mark = handlers.get('onboarding:replay-sample')!
    mark({}, true)
    expect(readReplaySample(db!)).toBe(true)
    mark({}, false)
    expect(readReplaySample(db!)).toBe(false)
    mark({}, true)
    mark({}, 'yes')
    expect(readReplaySample(db!)).toBe(false)
  })

  it('onboarding:complete 写下那一行；库没起来时不抛', () => {
    registerOnboardingIpc(() => db)
    handlers.get('onboarding:complete')!({})
    expect(readOnboardingDone(db!)).toBe(true)

    handlers.clear()
    registerOnboardingIpc(() => null)
    expect(() => handlers.get('onboarding:complete')!({})).not.toThrow()
  })
})

/**
 * 从菜单重看引导，半路关了窗口（或退出了应用）：示例视频是那一趟才进库的，
 * 下次开窗口时主进程替渲染层拿掉，不留在「最近练过」里。
 */
describe('半路中断的重看引导', () => {
  const addVideo = (videoId: string) =>
    db!
      .prepare("INSERT INTO videos (video_id, url, title, created_at) VALUES (?, ?, 't', 1)")
      .run(videoId, `https://www.youtube.com/watch?v=${videoId}`)
  const videoIds = () => (db!.prepare('SELECT video_id FROM videos ORDER BY video_id').all() as { video_id: string }[]).map((r) => r.video_id)

  it('记着"示例视频是这一趟加的"：拿掉示例视频，别的视频不动，那一行也抹掉', () => {
    addVideo('dQw4w9WgXcQ')
    addVideo('RcGyVTAoXEU')
    registerOnboardingIpc(() => db)
    handlers.get('onboarding:replay-sample')!({}, true)

    cleanUpInterruptedReplay(db, dir)
    expect(videoIds()).toEqual(['dQw4w9WgXcQ'])
    expect(readReplaySample(db!)).toBe(false)
  })

  it('没记着（示例视频本来就在库里、或者重看正常结束了）：什么都不动', () => {
    addVideo('RcGyVTAoXEU')
    cleanUpInterruptedReplay(db, dir)
    expect(videoIds()).toEqual(['RcGyVTAoXEU'])
  })

  it('库没起来：不抛', () => {
    expect(() => cleanUpInterruptedReplay(null, dir)).not.toThrow()
  })
})
