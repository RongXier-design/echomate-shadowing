import { SEG_RULE_VERSION } from '@shared/shadow-config'
import { resolveApiKey, resolveLlmSettings } from '../../electron/main/services/llm/config'
import {
  closeTranscriptInfo,
  expect,
  openTranscriptInfo,
  readDb,
  selectFirstWord,
  shoot,
  test,
} from './fixtures'

/**
 * @live —— 打包后的应用 + 真实外部依赖（yt-dlp / 词典 / LLM）。
 *
 * 跑法：npm run e2e:packaged:live
 *
 * 为什么非得有这一组：替身能证明**我们的代码**是对的，证明不了
 * "打进包里的那个 yt-dlp 二进制在 /Applications 下能不能真的跑起来"、
 * "ad-hoc 签名会不会让它被系统拦下"。这两件事只有真跑一次才知道。
 * 离线用例全绿而真机 100% 失败，就是这么来的。
 */

test.use({ fixtureCaptions: null, fakeLlm: null, fakeDict: null })

// 这个视频只有自动字幕（ASR），带词级时间
const AUTO_ONLY = 'https://www.youtube.com/watch?v=UF8uR6Z6KLc'

const settings = resolveLlmSettings({})
const { key } = resolveApiKey(settings.provider, null)
const llmConfigured = Boolean(key) && settings.model.trim() !== ''

test('@live 打包后的 yt-dlp 真能抓到字幕并入库', async ({ window, userDataDir }) => {
  await window.getByTestId('url-input').fill(AUTO_ONLY)
  await window.getByTestId('load-button').click()

  await window
    .locator('[data-testid="transcript"][data-status="ready"]')
    .waitFor({ timeout: 150_000 })

  const sentences = await window.getByTestId('sentence').count()
  expect(sentences).toBeGreaterThan(50)

  // v2.2 起字幕来源收进了「更多…」浮层，先点开再验，验完收起，免得挡住后面的截图
  await openTranscriptInfo(window)
  await expect(window.getByTestId('caption-source')).toHaveText('自动字幕 (ASR)')
  await closeTranscriptInfo(window)
  await expect(window.getByTestId('transcript-body')).toContainText(/thank you|honored|stanford/i)

  const stored = readDb(userDataDir, (db) => ({
    video: db.prepare('SELECT video_id, caption_source, segment_sig FROM videos').get() as {
      video_id: string
      caption_source: string
      segment_sig: string | null
    },
    cues: (db.prepare('SELECT COUNT(*) c FROM cues').get() as { c: number }).c,
  }))

  expect(stored.video.video_id).toBe('UF8uR6Z6KLc')
  expect(stored.video.caption_source).toBe('auto')
  // 断句签名 = 规则版本 + 停顿毫秒数（shared/shadow-config.ts 的 shadowSignature）。
  // 这里原来写的是更早的格式 `:500:16:9000`，至少从 2.1.0 起就和代码对不上（BACKLOG #96）。
  // 写法和单测 captions-service.test.ts 一致：500 是默认的停顿毫秒数。
  expect(stored.video.segment_sig).toBe(`${SEG_RULE_VERSION}:500`)
  expect(stored.cues).toBeGreaterThan(100)

  await shoot(window, 'packaged-live-captions')
})

test('@live 打包后查词走真实词典 + 真实 LLM', async ({ window, userDataDir }) => {
  test.skip(
    !llmConfigured,
    '没配 BYOK（SHADOW_LLM_API_KEY + SHADOW_LLM_MODEL），跳过真实查词',
  )

  await window.getByTestId('url-input').fill(AUTO_ONLY)
  await window.getByTestId('load-button').click()
  await window
    .locator('[data-testid="transcript"][data-status="ready"]')
    .waitFor({ timeout: 150_000 })

  const term = await selectFirstWord(window, 0)

  await expect(window.getByTestId('lookup-card')).toBeVisible({ timeout: 90_000 })
  // 卡片里必须真有内容——空壳也能"可见"
  await expect(window.getByTestId('senses')).toBeVisible()
  await expect(window.getByTestId('ai-generated')).toContainText(settings.model)

  await window.getByTestId('lookup-save').click()
  await expect(window.getByTestId('lookup-save')).toHaveAttribute('data-saved', 'true')

  const saved = readDb(userDataDir, (db) =>
    db.prepare('SELECT term, card_json FROM vocab_items').all(),
  ) as Array<{ term: string; card_json: string }>

  expect(saved).toHaveLength(1)
  expect(saved[0].term).toBe(term.toLowerCase())
  // 收藏的是整张卡片，不是一个空对象
  expect(JSON.parse(saved[0].card_json).senses.length).toBeGreaterThan(0)

  await shoot(window, 'packaged-live-lookup')
})

test('@live 打包后自动字幕能真的补上标点', async ({ window }) => {
  test.skip(!llmConfigured, '没配 BYOK，补标点会安静回退，这条验不到东西')

  await window.getByTestId('url-input').fill(AUTO_ONLY)
  await window.getByTestId('load-button').click()
  await window
    .locator('[data-testid="transcript"][data-status="ready"]')
    .waitFor({ timeout: 150_000 })

  await expect(window.getByTestId('punctuated')).toContainText('已补标点')
  // ASR 原文通篇没有标点，补上了才会出现句号
  await expect(window.getByTestId('transcript-body')).toContainText('.')
})
