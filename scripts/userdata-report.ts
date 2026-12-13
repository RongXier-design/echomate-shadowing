/**
 * 只读核对脚本的逻辑（v2.1-M7-3，TDD §10.7）。入口是 `scripts/inspect-userdata.mjs`。
 *
 * 它要**直接用在真实库上**（§0.2 ⑱：Xixi 装 2.1.0 前后各跑一次），所以：
 *
 * - **一个字节都不写**。不用 better-sqlite3 的 `readonly`：实测（2026-12-03）那样打开 WAL 库
 *   会在库旁边留下 32KB 的 `-shm` 和一个 `-wal`，关掉也不删。改用 Node 自带的 `node:sqlite`，
 *   URI 带 `mode=ro&immutable=1`：不建 `-shm` / `-wal`、不加锁，库的 sha 和修改时间都不变，
 *   写入报 SQLITE_READONLY，库不存在时也不会新建一个空库。
 * - **不建表、不跑迁移**：不 import `openDb`（它会 `CREATE TABLE IF NOT EXISTS` + 补列），
 *   表不在就如实说「没有这张表」。
 * - **settings 只打印键名**，值只打印 `study.timer.goalMs`、`llm.model`、`migration.v21.purged`
 *   （⑱ ③ 要核的就这几样；key 本身不在库里，但别的值也没必要出现在终端里）。
 *
 * ⚠️ `immutable=1` 的代价：SQLite **不读 `-wal`**。目录里有 `shadow.db-wal` 说明应用多半还开着
 * （或上次没正常退出），这时读主文件得到的是**旧数字**——所以默认**拒绝**，
 * 要么先完全退出应用，要么加 `--via-copy`：把库和 `-wal` / `-shm` 复制进 mkdtemp，
 * 在副本上正常打开（SQLite 在副本上合并 `-wal`），读完删掉临时目录。原目录照样只读。
 */
import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { expandUserPath } from './dev-userdata-path.ts'

export const DB_FILE = 'shadow.db'
/** settings 里**只有这几个键**打印值，其余只打印键名 */
export const SHOWN_SETTING_VALUES = ['study.timer.goalMs', 'llm.model'] as const
export const PURGED_KEY = 'migration.v21.purged'

export interface InspectArgs {
  dir: string
  viaCopy: boolean
}

export const USAGE = '用法：node scripts/inspect-userdata.mjs --dir <数据目录> [--via-copy]'

export function parseInspectArgs(argv: readonly string[]): InspectArgs {
  let dir: string | null = null
  let viaCopy = false
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--dir') {
      const v = argv[i + 1]
      if (!v || v.startsWith('--')) throw new Error('--dir 后面要跟一个目录路径')
      dir = v
      i++
    } else if (a === '--via-copy') viaCopy = true
    else throw new Error(`不认识的参数：${a}`)
  }
  if (dir === null) throw new Error('必须用 --dir 指定数据目录')
  return { dir, viaCopy }
}

/**
 * ⚠️ 这个函数就是「只读」本身。`mode=ro` + `readOnly` 让写入失败，
 * `immutable=1` 让 SQLite 连 `-shm` / `-wal` 都不建（见文件头）。
 * 路径里的空格（`Application Support`）由 `pathToFileURL` 编码成 `%20`，SQLite 会解回来。
 */
export function openReadonly(dbPath: string): DatabaseSync {
  const url = pathToFileURL(dbPath)
  url.searchParams.set('mode', 'ro')
  url.searchParams.set('immutable', '1')
  return new DatabaseSync(url, { readOnly: true })
}

export interface Report {
  vocabItems: number | null
  reviewState: number | null
  studyDays: { rows: number; ms: number } | null
  recordings: number | null
  settings: { keys: string[]; values: Record<string, string | null>; purged: string | null } | null
}

function hasTable(db: DatabaseSync, name: string): boolean {
  return db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined
}

function count(db: DatabaseSync, table: string): number | null {
  if (!hasTable(db, table)) return null
  const row = db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get() as { c: number }
  return Number(row.c)
}

/** 只有 SELECT */
export function collectReport(db: DatabaseSync): Report {
  let studyDays: Report['studyDays'] = null
  if (hasTable(db, 'study_days')) {
    const r = db.prepare('SELECT COUNT(*) AS rows, COALESCE(SUM(ms), 0) AS ms FROM study_days').get() as {
      rows: number
      ms: number
    }
    studyDays = { rows: Number(r.rows), ms: Number(r.ms) }
  }

  let settings: Report['settings'] = null
  if (hasTable(db, 'settings')) {
    const keys = (db.prepare('SELECT key FROM settings ORDER BY key').all() as { key: string }[]).map((r) => r.key)
    const get = (k: string): string | null => {
      const r = db.prepare('SELECT value FROM settings WHERE key = ?').get(k) as { value: string } | undefined
      return r ? r.value : null
    }
    const values: Record<string, string | null> = {}
    for (const k of SHOWN_SETTING_VALUES) values[k] = get(k)
    settings = { keys, values, purged: get(PURGED_KEY) }
  }

  return {
    vocabItems: count(db, 'vocab_items'),
    reviewState: count(db, 'review_state'),
    studyDays,
    recordings: count(db, 'recordings'),
    settings,
  }
}

function hm(ms: number): string {
  const min = Math.floor(ms / 60_000)
  return `${Math.floor(min / 60)} 小时 ${min % 60} 分`
}

const NO_TABLE = '（没有这张表）'

export function formatReport(r: Report, header: string): string[] {
  const n = (v: number | null): string => (v === null ? NO_TABLE : String(v))
  const lines = [
    header,
    `  vocab_items     ${n(r.vocabItems)}`,
    `  review_state    ${n(r.reviewState)}`,
    r.studyDays
      ? `  study_days      ${r.studyDays.rows} 天，合计 ${r.studyDays.ms} ms（${hm(r.studyDays.ms)}）`
      : `  study_days      ${NO_TABLE}`,
    `  recordings      ${n(r.recordings)}`,
  ]
  if (!r.settings) {
    lines.push(`  settings        ${NO_TABLE}`)
    return lines
  }
  lines.push(`  settings        ${r.settings.keys.length} 条（只列键名）`)
  for (const k of r.settings.keys) lines.push(`    - ${k}`)
  for (const k of SHOWN_SETTING_VALUES) {
    const v = r.settings.values[k]
    lines.push(`  ${k} = ${v === null ? '（没有这一行）' : v}`)
  }
  lines.push(`  ${PURGED_KEY} = ${r.settings.purged === null ? '（没有这一行）' : r.settings.purged}`)
  return lines
}

/**
 * `--via-copy`：复制进 mkdtemp 再读。原目录只被**读**（copyFileSync 的源）。
 * 副本那边正常打开（不加 immutable），SQLite 会把 `-wal` 合并进来——改的是副本。
 */
function reportViaCopy(dbPath: string): Report {
  const tmp = mkdtempSync(join(tmpdir(), 'rami-inspect-'))
  try {
    const copy = join(tmp, DB_FILE)
    copyFileSync(dbPath, copy)
    for (const suffix of ['-wal', '-shm']) {
      if (existsSync(dbPath + suffix)) copyFileSync(dbPath + suffix, copy + suffix)
    }
    const db = new DatabaseSync(copy)
    try {
      return collectReport(db)
    } finally {
      db.close()
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

/** 返回退出码。`out` / `err` 逐行收输出 */
export function runInspect(o: {
  argv: readonly string[]
  out: (line: string) => void
  err: (line: string) => void
}): number {
  let args: InspectArgs
  try {
    args = parseInspectArgs(o.argv)
  } catch (e) {
    o.err(`拒绝执行：${(e as Error).message}`)
    o.err(USAGE)
    return 1
  }

  const dir = expandUserPath(args.dir)
  const dbPath = join(dir, DB_FILE)
  if (!existsSync(dbPath)) {
    o.err(`找不到 ${dbPath}（这个脚本不会新建库）`)
    return 1
  }

  let report: Report
  let header: string
  if (args.viaCopy) {
    report = reportViaCopy(dbPath)
    header = `核对：${dbPath}（--via-copy：在临时副本上读，读完已删；原目录只读。应用开着的话，数字是复制那一刻的）`
  } else {
    if (existsSync(`${dbPath}-wal`)) {
      o.err(`拒绝执行：${dbPath}-wal 存在——应用多半还开着（或上次没正常退出），只读打开会读到旧数字。`)
      o.err('先完全退出应用（⌘Q，再 pgrep -il rami 确认没有输出）再核对；')
      o.err('或者加 --via-copy：复制到临时目录、在副本上合并 -wal 后读，原目录照样一个字节不写。')
      return 1
    }
    const db = openReadonly(dbPath)
    try {
      report = collectReport(db)
    } finally {
      db.close()
    }
    header = `核对：${dbPath}（只读：mode=ro, immutable=1）`
  }

  for (const l of formatReport(report, header)) o.out(l)
  return 0
}
