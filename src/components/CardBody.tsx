import type { ReactNode } from 'react'
import { splitBold } from '@shared/explain-notice'
import type { DictLookupResult, LookupCard as Card } from '@shared/types'
import { Icon } from './Icon'
import { useSpeechStore } from '../store/speech'

/**
 * 一张查词卡片的正文。查词弹出的卡片和生词本里回看的卡片是**同一个组件**——
 * 各写一份的话，"收藏之后再打开，内容和当时看到的不一样"这种事迟早会发生。
 *
 * 界面上有一条不能含糊的分界：**音标/发音来自词典，释义和例句来自 LLM**。
 * 所以 AI 那部分单独打上「AI 生成」标记，音标那行标出词典来源。
 *
 * @param renderContext 怎么渲染那行「原句」。默认原样显示。
 *   播放页在遮盖开着时传一个会把**仍被遮的词**也盖住的渲染器（§4B.4）——
 *   不然查一个没被遮的词，卡片上的原句就把同句的答案全印出来了。
 *   **生词本页不传**：那里是回看，本来就该看到完整的句子。
 *
 *   做成"传渲染器"而不是"传一个布尔开关"，是为了让 CardBody 完全不认识
 *   遮盖这件事——它只知道"原句这段文字由调用方决定怎么画"。
 */
/**
 * 音标两边补斜杠。
 *
 * ECDICT 存的是**裸音标**（`saw` → `sɒ:`、`trust` → `trʌst`），
 * 原样印在"来源：ECDICT"旁边读起来像一串乱码。在线那两个来源给的是
 * 带斜杠的（`/ˈwɜːd/`），所以只给没带的补上，不重复加。
 */
export function wrapIpa(ipa: string): string {
  const t = ipa.trim()
  if (!t) return t
  if ((t.startsWith('/') && t.endsWith('/')) || (t.startsWith('[') && t.endsWith(']'))) return t
  return `/${t}/`
}

/**
 * 朗读按钮（v2.1-M2-5，§5.4 的「B 保底」）。
 *
 * ⚠️ **按钮恒在**，不等任何网络往返——词典一条音频都没有，能出声全靠它。
 * 顺带一个好处：**词典里查不到的词也能听发音**（`Starbucks`、`else's`），
 * 因为朗读不依赖词典。
 *
 * 没有英文语音时按钮禁用 + 一句如实说明。不静默失败：§5.4 写过
 * "静默失败的表现是点了没反应，那是最难查的一种"。
 *
 * **只有系统朗读这一种**（v2.1-M7-5e 删了在线真人发音，ADR-8），所以按钮上
 * 不再标「系统朗读 / 真人发音」——只剩一种时那行小字区分不出任何东西，
 * 留着反而是 BACKLOG #81 那类"标签和实际对不上"的来源。说明放在 title 里。
 */
export function SpeakButton({ text, label = '朗读' }: { text: string; label?: string }) {
  const voice = useSpeechStore((s) => s.voice)
  const speaking = useSpeechStore((s) => s.speaking)
  const speak = useSpeechStore((s) => s.speak)

  if (voice === 'none') {
    return (
      <span className="muted" data-testid="speak-unavailable">
        这台机器没有英语朗读语音，可以在「系统设置 → 辅助功能 → 朗读内容」里添加
      </span>
    )
  }

  return (
    <button
      type="button"
      className="badge speak-btn"
      data-testid="speak"
      data-speaking={speaking}
      title="系统朗读（离线）"
      disabled={voice !== 'ready'}
      onClick={() => speak(text)}
    >
      <Icon name="volume-2" size={14} />
      {speaking ? '朗读中…' : label}
    </button>
  )
}

/**
 * 只有图标的朗读按钮（v2.2，查词卡片标题行里那个 32px 的小方按钮）。
 *
 * 和上面的 SpeakButton 是同一件事、同一个 store，只是长相不同：
 * 标题行里单词、音标、朗读要排成一行，带字的按钮放不下。
 * 没有文字，所以必须有 aria-label；没有英文语音时如实禁用（说明在卡片正文里另给）。
 */
export function SpeakIconButton({ text }: { text: string }) {
  const voice = useSpeechStore((s) => s.voice)
  const speaking = useSpeechStore((s) => s.speaking)
  const speak = useSpeechStore((s) => s.speak)

  return (
    <button
      type="button"
      className="ep-icon-btn bordered"
      data-testid="speak"
      data-speaking={speaking}
      aria-label={`朗读 ${text.length > 24 ? '这一句' : text}`}
      disabled={voice !== 'ready'}
      onClick={() => speak(text)}
    >
      <Icon name="volume-2" />
    </button>
  )
}

/** 一个词的音标那一行。词典卡和 AI 卡共用，不许各写一份 */
function PronLine({
  ipa,
  source,
  speakText: toSpeak,
}: {
  ipa: string | null
  source: string | null
  speakText: string
}) {
  return (
    <p className="pron" data-testid="lookup-pron" data-source={source ?? ''}>
      {/* 和查词卡片标题行里的是同一个图标按钮：全应用的"读这个词"长一个样 */}
      <SpeakIconButton text={toSpeak} />
      {ipa ? (
        <span className="ipa" data-testid="lookup-ipa">
          {wrapIpa(ipa)}
        </span>
      ) : (
        <span className="muted" data-testid="lookup-no-ipa">
          词典未收录音标
        </span>
      )}
      {source && (
        <span className="muted src" data-testid="lookup-pron-source">
          来源：{source}
        </span>
      )}
    </p>
  )
}

/**
 * 把 ECDICT 的释义切成多行。
 *
 * ⚠️⚠️ **那些 `\n` 是字面的反斜杠 + n 两个字符，不是换行符。**
 * §5.1a 早就记过这件事，但只记在 CSV 解析那一层；**界面这一层原样打印了它**，
 * 于是 `saw` 在屏幕上显示成
 *   `n. 锯子, 谚语\nvt. 锯, 锯开\nvi. 拉锯\nsee的过去式`
 * ——一整行，中间带着看得见的 `\n`。
 *
 * 2026-11-04 实测：**19,882 / 60,916 条释义含字面 `\n`（32.6%），最多 7 行**。
 * 也就是说这不是个别词的问题，三成多的词都长这样。
 *
 * 真换行一条都没有（实测 0 条），但两种都切——哪天换一版词典，
 * 这个函数不该因为"数据风格变了"而静默少切一种。
 */
export function translationLines(translation: string): string[] {
  return translation
    .split(/\\n|\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
}

/** 一条释义的多行正文 */
function Lines({ translation, testId }: { translation: string; testId: string }) {
  const lines = translationLines(translation)
  return (
    <>
      {lines.map((line, i) => (
        <span key={i} className="dict-line" data-testid={testId}>
          {line}
        </span>
      ))}
    </>
  )
}

/**
 * 词典那一块。v2.1-M2-3 起它是查词的**第一**内容，不是 AI 的补充。
 *
 * §5.3c：词典结果和 AI 入口是并列的两件东西，不是"答案 + 备用"，
 * 所以这里不用"释义：…"这种收尾语气。
 *
 * **只有这一份实现**：查词弹出的卡片、生词本回看、复习页都用它。
 * 各写一份的表现是"收藏之后再打开，内容和当时看到的不一样"。
 */
export function DictBlock({ dict }: { dict?: DictLookupResult | null }) {
  if (!dict) return null
  // 缩写展开那一步靠 expandedTo 说话，没有词条也要显示
  if (dict.entries.length === 0 && !dict.expandedTo) return null
  const listed = dict.step === 'abbrev' ? [] : dict.entries
  return (
    <section className="dict" data-testid="dict-block" data-step={dict.step ?? ''}>
      {/*
        缩写展开：**只给展开式和那一句手写说明，不列逐词释义**
        （Xixi 2026-11-05 定）。`gonna = going to` 之后印出 `going`（去、离去、
        工作情况）和 `to`（到、向）——两个都不是 gonna 的意思，拼起来反而误导。
        口语缩写的意思是整体的。
      */}
      {dict.expandedTo && (
        <p className="dict-expanded" data-testid="dict-expanded">
          <span className="dict-expanded-eq">
            {dict.term} = {dict.expandedTo}
          </span>
          {dict.expandedNote && (
            <span className="dict-expanded-note" data-testid="dict-expanded-note">
              {dict.expandedNote}
            </span>
          )}
        </p>
      )}
      <ul data-testid="dict-entries" data-count={listed.length}>
        {listed.map((e, i) => (
          <li key={i} data-testid="dict-entry">
            {/*
              词头那一行。两种情况下才显示，其余时候它是纯噪音：

              · **词形还原命中**（stories → story）：必须说清"你查的是 stories，
                这是 story 的释义"，否则用户会以为自己选错了字。
                标题仍然是用户选的那个词 —— 把标题改成 story 更糟。
              · **缩写展开**（gonna → going / to）：命中的是另外的词，同理。

              原样命中时（college 查 college）词头和卡片标题一模一样，
              连着印两遍只是占地方。

              ⚠️ **大小写归一不算**：`Today` → `today` 只差一个首字母，
              在标题「Today」下面再印一行「today」什么也没说明。
              所以比较是**不分大小写**的。
            */}
            {e.word.toLowerCase() !== dict.term.trim().toLowerCase() && (
              <span className="dict-word" data-testid="dict-word">
                {dict.step === 'lemma' ? `${dict.term} → ${e.word}` : e.word}
              </span>
            )}
            <span className="dict-zh" data-testid="dict-translation">
              <Lines translation={e.translation} testId="dict-translation-line" />
            </span>
          </li>
        ))}
      </ul>

      {/*
        「它也可能是某个词的变形」（v2.1-M2-4）。

        ⚠️ **放在主释义下面、样式更弱，不喧宾夺主**（Xixi 2026-11-04 定）。
        用户查的是 `saw`，主答案就是"锯子"；"也可能是 see 的过去式"是**第二**答案。
        反过来排的话，一个查"锯子"的人会先读到一堆 see 的释义。

        为什么非有这一块：`saw` 本身是词条，第 ① 步就命中返回了，词形还原那一步
        根本走不到——于是 see 整个丢掉。实测这类高频词形有 6,421 个（§5.3e）。
        ECDICT 自己的末行会说"see的过去式"，但**不说 see 是什么意思**，
        而那正是学习者要的那一句。
      */}
      {dict.also.length > 0 && (
        <div className="dict-also" data-testid="dict-also" data-count={dict.also.length}>
          {dict.also.map((a, i) => (
            <div key={i} data-testid="dict-also-item">
              <p className="dict-also-head" data-testid="dict-also-head">
                也可能是 <span className="dict-also-word">{a.word}</span> 的{a.kindLabel}
              </p>
              <p className="dict-also-zh">
                <Lines translation={a.translation} testId="dict-also-line" />
              </p>
            </div>
          ))}
        </div>
      )}
    </section>
  )
}

/**
 * 词典音标。
 *
 * ⚠️⚠️ **只认"命中的词就是用户查的那个词"那一种。**
 *
 * 2026-11-04 看截图时抓到的 bug：查 `gonna` 时卡片上印着 `/ˈgəuiŋ/` ——
 * 那是**展开式里 `going` 的音标**，而 gonna 读作 /ˈɡɒnə/。
 * 词形还原更糟：查 `went` 会印出 `go` 的音标 /ɡəu/，和 went 一点关系都没有。
 *
 * 这正是 Pronunciation 那条红线说的事：**释义错了一眼能看出来，
 * 音标错了会被直接读进嘴里，而且会一直错下去**。
 * 所以宁可显示"词典未收录音标"，也不拿另一个词的音标顶替
 * ——这和"不拿模型给的音标顶替"是同一条规矩。
 */
export function dictIpa(dict?: DictLookupResult | null): { ipa: string | null; source: string | null } {
  if (!dict) return { ipa: null, source: null }
  const term = dict.term.trim().toLowerCase()
  const own = dict.entries.find((e) => e.word.toLowerCase() === term && e.phonetic.trim())
  if (!own) return { ipa: null, source: null }
  return { ipa: own.phonetic.trim(), source: 'ECDICT' }
}

/**
 * 还没有 AI 讲解时的卡片正文（纯词典）。
 *
 * 和 `CardBody` 分开是因为它**没有 card 可用**——用户还没点 AI 解词，
 * 这时候只有一个词和一份词典结果。但音标和词典那两块是同一份实现。
 */
/**
 * 这次该不该显示音标那一行。
 *
 * ⚠️ **词形还原和缩写展开命中时整行都不显示**，连"词典未收录音标"都不印
 * （Xixi 2026-11-05 定）。那句话会说谎：不是词典没有 `went` 的音标，
 * 是**我们故意不给 `go` 的音标**（给了就会被照着读出来，见 dictIpa）。
 * 印一句"词典未收录"会让用户以为这个词查不到发音，而其实 M2-5 的
 * 离线朗读会把它补上。
 *
 * 原样 / 大小写命中时照常显示：那时候没有音标是真的没有
 * （60,916 个词条里 13,466 个本来就没音标）。
 */
export function showsPron(dict: DictLookupResult): boolean {
  return dict.step === 'exact' || dict.step === 'case'
}

export function CardBody({
  card,
  dict,
  renderContext,
}: {
  card: Card
  /**
   * 本地词典的结果（v2.1-M2-3）。
   *
   * 词典内容**不存在卡片里**，所以回看时要由调用方重新查一次传进来
   * （见 DictLookupResult 的注释：词典可重新推导，AI 讲解不可）。
   * 不传也不会崩，只是没有词典那一块。
   */
  dict?: DictLookupResult | null
  renderContext?: (text: string) => ReactNode
}) {
  /*
    ⚠️ **音标只认卡片里那一份**，不拿重查到的词典结果去盖它。

    第一版反过来写（优先用重查的），理由是"存下来的可能来自旧版词典"。
    那是错的，而且是 e2e 当场抓出来的：同一张卡上音标来自 A、释义来自 B，
    于是替身给的音标和真词典给的音标互相覆盖，**界面上看不出哪个在生效**。
    一个字段两个来源，不管哪个优先都迟早对不上。

    分工定成：**音标跟着 card.pronunciation（查词那条路产出的）**，
    重查的 dict **只补释义**（因为释义没有存，见 DictLookupResult 的注释）。
    代价是换词典版本后老卡片的音标可能陈旧——一个字符串的事，而词典本来就钉着版本（§5.1）。
  */
  const ipa = card.pronunciation.ipa
  const ipaSource = card.pronunciation.source

  return (
    <div className="lookup-body">
      {/*
        句子没有音标可言，整句卡片上挂一行"词典未收录音标"纯属噪音。
        但这不影响那条红线：句子卡片里**任何地方**都不会出现音标，
        模型给的音标在 prompt 和解析层就已经拒收了。
      */}
      {/*
        ⚠️ `dict` 在手且这次是词形还原 / 缩写展开命中时，整行不显示——
        和查词卡片标题行同一条规矩，理由见 showsPron。
      */}
      {card.kind !== 'sentence' && (!dict || showsPron(dict)) && (
        <>
          <PronLine ipa={ipa} source={ipaSource} speakText={card.term} />
          {/*
            这里曾有一个按 `card.pronunciation.audioUrl` 播外网音频的「▶ 发音」按钮，
            v2.1-M7-5e 删了（ADR-8）：2.1 里走不到（旧卡片升级时清掉、新卡片存的是 null），
            CSP 收回之后走到了也播不出。发音只走 PronLine 里的系统朗读。
          */}
        </>
      )}

      <DictBlock dict={dict} />

      {/* 原句：句子卡片的标题位放的是「句子解析」，原文在这里 */}
      {card.sentence && (
        <>
          <p className="orig" data-testid="sentence-original">
            {card.term}
          </p>
          {/*
            整句也能朗读（§5.4 选离线保底的理由之一就是"词组和整句也能读，
            而在线音频结构上覆盖不了"）。这是影子跟读应用，整句朗读就是练习本身。
          */}
          <p className="pron">
            <SpeakButton text={card.term} label="朗读整句" />
          </p>
        </>
      )}

      {/*
        这条线以下都是模型生成的，必须明确标注。

        ⚠️ `ai === null` 时整条不显示 —— 那张卡**还没有** AI 讲解，
        印一句"由 AI 生成"是说谎（v2.1-M2-3 起 ai 可空，见 LookupCard.ai 的注释）。
      */}
      {card.ai && !card.explain && (
        <p className="ai-note" data-testid="ai-generated">
          {card.sentence ? '以下翻译与解析' : '以下释义与例句'}由 AI 生成（{card.ai.model}
          ），可能有误；音标与发音来自词典。
        </p>
      )}

      {/*
        收藏时拷进来的那一篇讲解（v2.1-M3-5）。

        ⚠️ 判据写**真假值**，不是 `!== null`：M3-5 之前收藏的卡片里压根没有
        这个字段，`JSON.parse` 出来是 `undefined`（见 LookupCard.explain 的注释）。

        ⚠️ 和查词卡片上那一块**共用 `splitBold` 和 pre-wrap 容器**，不是各渲染一套：
        "收藏之后再打开，内容和当时看到的不一样"正是这个组件存在的理由。
        半截 `**` 在这儿不会出现（快照只存跑完的全文），但排版规则必须是同一套。

        ⚠️ 这一块**不显示 `promptVersion`**：快照不随版本失效（见 SavedExplain），
        印出来只会让人以为它过期了。
      */}
      {card.explain && (
        <>
          <p className="ai-note" data-testid="ai-generated">
            以下讲解由 AI 生成
            {card.explain.model ? `（${card.explain.model}）` : ''}，可能有误；音标与发音来自词典。
          </p>
          <div className="explain-text" data-testid="saved-explain-text">
            {splitBold(card.explain.text).map((seg, i) =>
              seg.bold ? <strong key={i}>{seg.text}</strong> : <span key={i}>{seg.text}</span>,
            )}
          </div>
        </>
      )}

      {card.sentence && (
        <div className="insight" data-testid="sentence-insight">
          <section>
            <h3>中文翻译</h3>
            <p data-testid="sentence-translation">{card.sentence.translation}</p>
          </section>

          <section>
            <h3>整句解析</h3>
            <p data-testid="sentence-analysis">{card.sentence.analysis}</p>
          </section>

          <section>
            <h3>句中值得学的</h3>
            <ul className="points" data-count={card.sentence.points.length}>
              {card.sentence.points.map((p, i) => (
                <li key={i} data-testid="sentence-point">
                  <span className="point-text">{p.text}</span>
                  <span className="badge register" data-testid="point-kind">
                    {p.kind}
                  </span>
                  <span className="point-zh">{p.zh}</span>
                </li>
              ))}
            </ul>
          </section>
        </div>
      )}

      {card.senses.length > 0 && (
        <ol className="senses" data-testid="senses" data-count={card.senses.length}>
          {card.senses.map((sense, i) => (
            <li key={i} data-testid="sense">
              <p className="sense-zh" data-testid="sense-zh">
                {sense.zh}
              </p>
              <p className="sense-example" data-testid="sense-example">
                {sense.example}
              </p>
              {sense.exampleZh && <p className="sense-example-zh">{sense.exampleZh}</p>}
            </li>
          ))}
        </ol>
      )}

      {card.expressions.length > 0 && (
        <section
          className="expressions"
          data-testid="expressions"
          data-count={card.expressions.length}
        >
          <h3>常见表达</h3>
          <ul>
            {card.expressions.map((x, i) => (
              <li key={i} data-testid="expression">
                <span className="expr-text">{x.text}</span>
                <span className="badge register" data-testid="expression-register">
                  {x.register}
                </span>
                <span className="expr-zh">{x.zh}</span>
              </li>
            ))}
          </ul>
        </section>
      )}

      {/* 句子卡片上方已经有「原句」了，这里再来一遍就是重复 */}
      {card.context && !card.sentence && (
        <p className="muted context" data-testid="lookup-context">
          原句：{renderContext ? renderContext(card.context) : card.context}
        </p>
      )}
    </div>
  )
}
