import { resolveApiKey, resolveLlmSettings } from '../../electron/main/services/llm/config'
import {
  PUNCTUATED_CAPTIONS_FIXTURE,
  expect,
  selectFirstWord,
  selectSentence,
  shoot,
  test,
  fillUrl,
} from './fixtures'

/**
 * L3-live：把**真实的 LLM 供应商**放进来跑一遍查词。
 *
 * 每条 @live 只放一个真实依赖：这里字幕仍然用替身，只有 LLM 和词典是真的，
 * 红了就知道问题出在供应商那边，而不是 yt-dlp 或播放器。
 *
 * 没配供应商时如实报 skipped——按验证指南的规矩，跳过不能伪装成通过。
 */

// 和应用内完全一样的解析逻辑：全新 userData 里没有存过设置，所以只剩环境变量
const settings = resolveLlmSettings({})
const { key } = resolveApiKey(settings.provider, null)
const configured = Boolean(key) && settings.model.trim() !== ''

const REASON =
  '未配置 LLM 供应商。设置 SHADOW_LLM_PROVIDER / SHADOW_LLM_BASE_URL / SHADOW_LLM_MODEL / SHADOW_LLM_API_KEY 后重跑'

const URL = 'https://www.youtube.com/watch?v=UF8uR6Z6KLc'

test.describe('@live 真实供应商查词', () => {
  // 字幕仍用替身，只把 LLM 和词典换成真的。
  // 用带标点那份：真实模型解析一句完整的话才有意义，自动字幕那两份没有句号。
  test.use({ fakeLlm: null, fakeDict: null, fixtureCaptions: PUNCTUATED_CAPTIONS_FIXTURE })
  test.skip(!configured, REASON)

  test('@live 真实 LLM 返回结构化释义，界面完整渲染', async ({ window }) => {
    await fillUrl(window, URL)
    await window.getByTestId('load-button').click()
    await expect(window.getByTestId('transcript')).toHaveAttribute('data-status', 'ready')

    const term = await selectFirstWord(window)

    // 真实模型比替身慢得多，单独放宽这一步
    await expect(window.getByTestId('lookup-card')).toHaveAttribute('data-status', 'ready', {
      timeout: 90_000,
    })

    await expect(window.getByTestId('lookup-term')).toHaveText(term)

    // 释义必须是中文，而且每条都带自己的例句——这才是产品承诺的东西
    const senses = window.getByTestId('sense')
    await expect(senses.first()).toBeVisible()
    const zh = await window.getByTestId('sense-zh').allTextContents()
    expect(zh.length).toBeGreaterThan(0)
    expect(zh.every((t) => /[一-龥]/.test(t))).toBe(true)

    const examples = await window.getByTestId('sense-example').allTextContents()
    expect(examples).toHaveLength(zh.length)
    expect(examples.every((t) => t.trim().length > 0)).toBe(true)

    // LLM 内容标注不能因为换了供应商就消失
    await expect(window.getByTestId('ai-generated')).toContainText('AI 生成')
    await expect(window.getByTestId('ai-generated')).toContainText(settings.model)

    // 常见表达的场合标签必须落在白名单里（模型爱自由发挥，解析层要归一）
    const registers = await window.getByTestId('expression-register').allTextContents()
    const allowed = ['日常口语', '工作商务', '学术', '法律', '医学', '科技', '新闻媒体', '俚语', '通用']
    for (const r of registers) expect(allowed).toContain(r)

    await shoot(window, 'lookup-live')
  })

  test('@live 真实 LLM 的句子卡片内容不薄：翻译 + 整句解析 + 句中要点', async ({ window }) => {
    await fillUrl(window, URL)
    await window.getByTestId('load-button').click()
    await expect(window.getByTestId('transcript')).toHaveAttribute('data-status', 'ready')

    const sentence = await selectSentence(window, 1)
    await expect(window.getByTestId('lookup-card')).toHaveAttribute('data-status', 'ready', {
      timeout: 90_000,
    })

    await expect(window.getByTestId('lookup-kind')).toHaveText('句子')
    await expect(window.getByTestId('sentence-original')).toHaveText(sentence)

    const translation = (await window.getByTestId('sentence-translation').textContent()) ?? ''
    const analysis = (await window.getByTestId('sentence-analysis').textContent()) ?? ''
    expect(translation).toMatch(/[一-龥]/)
    // 解析要真的在讲这句话，不能只是把翻译再贴一遍
    expect(analysis.length).toBeGreaterThan(10)
    expect(analysis.trim()).not.toBe(translation.trim())

    const points = window.getByTestId('sentence-point')
    expect(await points.count()).toBeGreaterThan(0)
    const kinds = await window.getByTestId('point-kind').allTextContents()
    for (const k of kinds) expect(['表达', '搭配', '语法', '句式', '词汇']).toContain(k)

    // 句子卡片不该混进单词那套
    await expect(window.getByTestId('sense')).toHaveCount(0)
    await shoot(window, 'lookup-sentence-live')
  })

  test('@live 设置页的「测试连接」能打通真实供应商', async ({ window }) => {
    await window.getByTestId('settings-open').click()
    await window.getByTestId('settings-probe').click()

    const msg = window.getByTestId('settings-message')
    await expect(msg).toBeVisible({ timeout: 90_000 })
    await expect(msg).toHaveAttribute('data-ok', 'true')
    await expect(msg).toContainText(settings.model)
  })

  test('@live 真实词典返回音标（查不到就如实留空，不拿模型的顶上）', async ({ window }) => {
    await fillUrl(window, URL)
    await window.getByTestId('load-button').click()
    await expect(window.getByTestId('transcript')).toHaveAttribute('data-status', 'ready')

    await selectFirstWord(window)
    await expect(window.getByTestId('lookup-card')).toHaveAttribute('data-status', 'ready', {
      timeout: 90_000,
    })

    const pron = window.getByTestId('lookup-pron')
    const source = await pron.getAttribute('data-source')

    if (source) {
      // 查到了：音标必须真的显示出来，来源必须是词典而不是模型
      await expect(window.getByTestId('lookup-ipa')).toBeVisible()
      expect(['dictionaryapi.dev', 'wiktionary.org']).toContain(source)
    } else {
      // 查不到：界面必须明说"未收录"，绝不能悄悄拿模型给的音标充数
      await expect(window.getByTestId('lookup-no-ipa')).toBeVisible()
      await expect(window.getByTestId('lookup-ipa')).toHaveCount(0)
    }
  })
})
