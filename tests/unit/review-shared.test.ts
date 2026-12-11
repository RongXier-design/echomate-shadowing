import { describe, expect, it } from 'vitest'
import {
  DEFAULT_REVIEW_CONFIG,
  GRADE_SCORE,
  PACE_FACTOR,
  REVIEW_GRADES,
  describeDue,
  isReviewPace,
  matchesQuery,
  paceOf,
} from '@shared/review'
import type { VocabEntry } from '@shared/types'

const DAY = 24 * 60 * 60 * 1000
/**
 * 当地时间 2023-11-15 中午 12 点。
 *
 * describeDue 按**本地日历日**判断"今天"，所以 NOW 必须用本地时间构造：
 * 原先写死的 1_700_000_000_000 在 UTC+8 是早上 6 点，加 3 小时还是今天；
 * 在 UTC（CI 的机器）却是晚上 10 点，加 3 小时就到了明天，测试只在东八区能过。
 * 取中午，前后各有 12 小时余量，任何时区都成立。
 */
const NOW = new Date(2023, 10, 15, 12, 0, 0).getTime()

describe('评分档位', () => {
  it('三档评分各自映射到一个 SM-2 分数', () => {
    expect(REVIEW_GRADES).toEqual(['forgot', 'vague', 'known'])
    expect(GRADE_SCORE.forgot).toBeLessThan(3)
    expect(GRADE_SCORE.vague).toBeGreaterThanOrEqual(3)
    expect(GRADE_SCORE.known).toBeGreaterThan(GRADE_SCORE.vague)
  })

  /**
   * SM-2 里 < 3 才算"忘了"（要重置进度、记一次失误）。
   * 「模糊」必须落在 >= 3 那一侧——它是"想起来了但费劲"，不是忘了。
   * 映射错了的后果很隐蔽：复习会一直在原地打转，间隔永远涨不上去。
   */
  it('只有「忘了」落在 SM-2 的遗忘区间里', () => {
    expect(GRADE_SCORE.forgot < 3).toBe(true)
    expect(GRADE_SCORE.vague >= 3).toBe(true)
    expect(GRADE_SCORE.known >= 3).toBe(true)
  })
})

describe('复习节奏', () => {
  it('auto 就是原样的记忆曲线，不做任何缩放', () => {
    expect(PACE_FACTOR.auto).toBe(1)
  })

  it('加强练更频繁、轻松练更稀疏', () => {
    expect(PACE_FACTOR.intensive).toBeLessThan(1)
    expect(PACE_FACTOR.relaxed).toBeGreaterThan(1)
  })

  it('默认是按记忆曲线自动', () => {
    expect(DEFAULT_REVIEW_CONFIG.pace).toBe('auto')
    expect(DEFAULT_REVIEW_CONFIG.dailyLimit).toBeGreaterThan(0)
  })

  it('不认识的取值一律回落到默认，不让脏数据影响排程', () => {
    expect(isReviewPace('auto')).toBe(true)
    expect(isReviewPace('nope')).toBe(false)
    expect(paceOf('relaxed')).toBe('relaxed')
    expect(paceOf('nope')).toBe('auto')
    expect(paceOf(null)).toBe('auto')
  })
})

describe('describeDue', () => {
  it('到期时间在过去 → 现在就该复习', () => {
    expect(describeDue(NOW - DAY, NOW)).toBe('已到期')
    expect(describeDue(NOW, NOW)).toBe('已到期')
  })

  it('今天晚些时候到期也算今天', () => {
    expect(describeDue(NOW + 3 * 60 * 60 * 1000, NOW)).toBe('今天')
  })

  it('再往后按天数说', () => {
    expect(describeDue(NOW + DAY + 1000, NOW)).toBe('1 天后')
    expect(describeDue(NOW + 6 * DAY, NOW)).toBe('6 天后')
  })
})

describe('matchesQuery', () => {
  const entry = (over: Partial<VocabEntry> = {}): VocabEntry =>
    ({
      id: 1,
      term: 'serendipity',
      kind: 'word',
      createdAt: NOW,
      card: {
        term: 'serendipity',
        kind: 'word',
        context: 'It was pure serendipity that we met.',
        videoId: 'abc',
        pronunciation: { ipa: null, audioUrl: null, source: null },
        senses: [{ zh: '机缘巧合', example: 'x', exampleZh: 'y' }],
        expressions: [],
        sentence: null,
        ai: { provider: 'openai-compatible', model: 'm' },
        createdAt: NOW,
      },
      ...over,
    }) as VocabEntry

  it('空搜索匹配一切', () => {
    expect(matchesQuery(entry(), '')).toBe(true)
    expect(matchesQuery(entry(), '   ')).toBe(true)
  })

  it('按词条文本搜，大小写不算数', () => {
    expect(matchesQuery(entry(), 'SEREN')).toBe(true)
    expect(matchesQuery(entry(), 'xyz')).toBe(false)
  })

  /** 想得起中文释义、想不起英文单词，是查生词本最常见的场景 */
  it('中文释义也能搜到', () => {
    expect(matchesQuery(entry(), '机缘')).toBe(true)
  })

  it('原句也能搜到——只记得在哪句里见过它的时候', () => {
    expect(matchesQuery(entry(), 'pure serendipity')).toBe(true)
  })

  /**
   * ## 存下来的 `searchText` 那条路（v2.1-M3-5 §6.8）
   *
   * 上面那几条验的是**退路**（`searchText` 为 null 时拼卡片里的字段）。
   * v2.1 的卡片里 `senses` 是空的，所以真正在用的是这一条：
   * 词典中文释义和讲解全文都只存在 `searchText` 里。
   */
  describe('searchText', () => {
    const withSearchText = (searchText: string | null) =>
      entry({
        searchText,
        card: {
          ...entry().card,
          // v2.1 的卡片就是这样：词典内容不存，senses / expressions 都空着
          senses: [],
          expressions: [],
        },
      })

    it('有 searchText 时按它搜（中文释义只在它里面）', () => {
      const e = withSearchText(
        'serendipity\nIt was pure serendipity.\nn. 机缘巧合\n讲解里提到了热气球',
      )
      expect(matchesQuery(e, '机缘巧合')).toBe(true)
      expect(matchesQuery(e, '热气球')).toBe(true)
      expect(matchesQuery(e, '独木舟')).toBe(false)
    })

    it('大小写两边都归一', () => {
      expect(matchesQuery(withSearchText('Serendipity\nN. 机缘巧合'), 'SEREN')).toBe(true)
    })

    /**
     * ⚠️⚠️ 这一条是那个**兜底**：老库刚补上这一列、启动回填还没跑到的行。
     * 判不匹配的表现是"生词本突然什么都搜不出来"——而退回去的代价
     * 只是这一行搜不到中文释义。
     */
    it('searchText 为 null → 退回老逻辑，不是一律不匹配', () => {
      const e = entry({ searchText: null })
      expect(matchesQuery(e, 'seren')).toBe(true)
      expect(matchesQuery(e, '机缘')).toBe(true)
    })

    /** 空串是"拼出来确实没内容"（不该发生，但也不能让搜索整个瘫掉） */
    it('searchText 是空串 → 同样退回老逻辑', () => {
      expect(matchesQuery(entry({ searchText: '' }), 'seren')).toBe(true)
    })
  })
})
