import { chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { readKeyFile } from '../../scripts/llm-key-file'

/**
 * 真调脚本的本机 key 文件（`scripts/llm-key-file.ts`，v2.1-M4-7）。
 *
 * ⚠️ 全程只碰临时目录里现造的文件，**不读** `~/.echomate-dev/llm.env`
 * ——那里可能有真 key，测试读到它就等于把它放进了测试输出。
 * 用例里的 key 全是假的 `sk-test-…`。
 */
const DIR = mkdtempSync(join(tmpdir(), 'rami-keyfile-'))
afterAll(() => rmSync(DIR, { recursive: true, force: true }))

let n = 0
function file(text: string, mode = 0o600): string {
  const p = join(DIR, `k${n++}.env`)
  writeFileSync(p, text)
  chmodSync(p, mode)
  return p
}

describe('readKeyFile', () => {
  it('读出 SHADOW_LLM_API_KEY 那一行', () => {
    expect(readKeyFile(file('SHADOW_LLM_API_KEY=sk-test-abc\n'))).toEqual({ ok: true, key: 'sk-test-abc' })
  })

  it('认 export 前缀、双引号、单引号、行尾注释、CRLF', () => {
    expect(readKeyFile(file('export SHADOW_LLM_API_KEY=sk-test-1\n'))).toMatchObject({ key: 'sk-test-1' })
    expect(readKeyFile(file('SHADOW_LLM_API_KEY="sk-test-2"\n'))).toMatchObject({ key: 'sk-test-2' })
    expect(readKeyFile(file("SHADOW_LLM_API_KEY='sk-test-3'\n"))).toMatchObject({ key: 'sk-test-3' })
    expect(readKeyFile(file('SHADOW_LLM_API_KEY=sk-test-4  # 我的\n'))).toMatchObject({ key: 'sk-test-4' })
    expect(readKeyFile(file('# 注释\r\nSHADOW_LLM_API_KEY=sk-test-5\r\n'))).toMatchObject({ key: 'sk-test-5' })
  })

  it('只认这一个名字：别的变量名不算', () => {
    const r = readKeyFile(file('OPENAI_API_KEY=sk-test-x\nSHADOW_LLM_API_KEY_OLD=sk-test-y\n'))
    expect(r).toMatchObject({ ok: false, reason: 'no-entry' })
  })

  it('空值 / 占位的空行不算，接着找下一行', () => {
    expect(readKeyFile(file('SHADOW_LLM_API_KEY=\nSHADOW_LLM_API_KEY=sk-test-6\n'))).toMatchObject({
      key: 'sk-test-6',
    })
    expect(readKeyFile(file('SHADOW_LLM_API_KEY=""\n'))).toMatchObject({ ok: false, reason: 'no-entry' })
  })

  it('文件不存在 / 是目录', () => {
    expect(readKeyFile(join(DIR, 'nope.env'))).toMatchObject({ ok: false, reason: 'missing' })
    const d = join(DIR, 'adir')
    mkdirSync(d)
    expect(readKeyFile(d)).toMatchObject({ ok: false, reason: 'not-file' })
  })

  it('⚠️ 权限不是 600（组或其他人读得到）就不用，并给出修法', () => {
    for (const mode of [0o644, 0o640, 0o604, 0o660]) {
      const r = readKeyFile(file('SHADOW_LLM_API_KEY=sk-test-open\n', mode))
      expect(r).toMatchObject({ ok: false, reason: 'too-open' })
      expect(r.ok ? '' : r.detail).toContain('chmod 600')
    }
    // 阳性对照：同样的内容 600 就能读
    expect(readKeyFile(file('SHADOW_LLM_API_KEY=sk-test-open\n', 0o600))).toMatchObject({ ok: true })
    expect(readKeyFile(file('SHADOW_LLM_API_KEY=sk-test-open\n', 0o400))).toMatchObject({ ok: true })
  })

  it('⚠️ 任何失败说明里都不带文件内容（key 不许出现在报错里）', () => {
    const secret = 'sk-test-SECRET-should-never-print'
    const cases = [
      file(`SHADOW_LLM_API_KEY=${secret}\n`, 0o644), // too-open
      file(`OPENAI_API_KEY=${secret}\n`), // no-entry
    ]
    for (const p of cases) {
      const r = readKeyFile(p)
      expect(r.ok).toBe(false)
      expect(JSON.stringify(r)).not.toContain(secret)
    }
  })
})
