import { useEffect, useState } from 'react'
import { originNotice, splitBold, waitNotice } from '@shared/explain-notice'
import { useExplainStore } from '../store/explain'
import { useUiStore } from '../store/ui'
import { KeychainNotice } from './KeychainNotice'
import { StatusNote } from './StatusNote'

/**
 * 查词卡片上的「AI 讲解」那一块（v2.1-M3-4，TDD §6.7）。
 *
 * ⚠️⚠️ **它是追加在词典内容下面的一块，不是卡片的一个状态。**
 * 做成状态的表现是：AI 一报错，词典那一块整个消失，卡片变成一个纯错误框——
 * 和 §5.5「没配 key 时查词完整可用」正好相反（§5.3e ⑤ 真踩过，看截图才发现，
 * 当时的 e2e 只断言了错误文案出现，**布局塌了它们看不见**）。
 * 现在这件事由结构保证：词典块在 LookupCard 里，讲解的状态机在这个组件里，
 * 两者没有任何共用的 status。
 */

/** 「配置没弄好」那一类错误码：给「打开设置」，其余给「重试」。判据见下面的注释 */
const CONFIG_ERRORS = new Set<string>(['NO_LLM_KEY', 'LLM_AUTH'])

/**
 * 「没坏，只是没成」的那一类：提醒样式（浅黄）+ 按钮叫「重新生成」，不叫「重试」。
 *   · `LLM_TRUNCATED`（v2.1-M4-3）：写完了一篇太长的，被切断；
 *   · `LLM_THINKING_TIMEOUT`（v2.1-M4-7）：推理型模型想了 90 秒还没开始写。**不自动重试**
 *     （Xixi 2026-11-27 定），要不要再等一次由用户点这个按钮决定。
 */
const REGENERATE_ERRORS = new Set<string>(['LLM_TRUNCATED', 'LLM_THINKING_TIMEOUT'])

export interface ExplainBlockProps {
  /** 现在正在看的哪个视频；在搜索框里查词时是 null。**判断"跨视频命中"要用它** */
  currentVideoId: string | null
  /** 重新解词 / 重试：`refresh` 为 true 时绕开缓存并覆盖原行 */
  onStart(refresh: boolean): void
}

export function ExplainBlock({ currentVideoId, onStart }: ExplainBlockProps) {
  const status = useExplainStore((s) => s.status)
  const text = useExplainStore((s) => s.text)
  const model = useExplainStore((s) => s.model)
  const folded = useExplainStore((s) => s.folded)
  const origin = useExplainStore((s) => s.origin)
  const error = useExplainStore((s) => s.error)
  const lastChunkAt = useExplainStore((s) => s.lastChunkAt)
  const thinking = useExplainStore((s) => s.thinking)
  const cancel = useExplainStore((s) => s.cancel)
  const reset = useExplainStore((s) => s.reset)
  const openSettings = useUiStore((s) => s.openSettings)

  /*
    「还在等供应商（已 Xs）」要自己走秒——没有分片进来就没有任何重渲染，
    不自己 tick 的话那句话会停在"已 8 秒"不动，看上去像界面卡死了。
    只在 streaming 时转，终结之后立刻停（别留一个每秒唤醒的定时器）。
  */
  const [, tick] = useState(0)
  useEffect(() => {
    if (status !== 'streaming') return
    const t = setInterval(() => tick((n) => n + 1), 1000)
    return () => clearInterval(t)
  }, [status])

  if (status === 'idle') return null

  /*
    要用存着的密钥、而这一版应用还没访问过钥匙串：主进程一下都没碰钥匙串就回了
    `KEYCHAIN_CONSENT`。这不是出错，是「先说明再继续」（设计稿 Keychain.dc.html 右栏）：
    整块只显示说明，不套红色的错误框。
      · 继续 → 告诉主进程用户同意了，再原样发起一次（不带 refresh：没生成过，谈不上重新）；
      · 这次不用 → 讲解区收起，词典内容照旧，「AI 讲解」按钮还在，想用随时再点。
  */
  if (status === 'error' && error?.code === 'KEYCHAIN_CONSENT') {
    return (
      <section className="explain" data-testid="explain" data-status="keychain">
        <KeychainNotice
          kind="use"
          continueLabel="继续，用 AI 讲解"
          onContinue={() => void window.api.keychainConsent().then(() => onStart(false))}
          onSkip={reset}
        />
      </section>
    )
  }

  const stall =
    status === 'streaming' ? waitNotice(Date.now() - lastChunkAt, { thinking, hasText: text.length > 0 }) : null
  const notice = originNotice(origin, currentVideoId)

  return (
    <section className="explain" data-testid="explain" data-status={status}>
      {/*
        「你查的是 went（go 的过去式）」。
        ⚠️ 这一行是**按这次查的词形现算的**，不是缓存里存的（§6.4）：
        从 `goes` 进来命中 `went` 那次生成的讲解时，这里必须说"第三人称单数"。
        中文名在主进程就翻译好了，这里拿不到 ECDICT 的原始键（见 AiExplainFolding）。
      */}
      {folded && (
        <p className="explain-folded" data-testid="explain-folded">
          你查的是 {folded.from}（{folded.to} 的{folded.kindLabel}），下面讲的是{' '}
          {folded.to}。
        </p>
      )}

      {/*
        「这段讲解来自视频《XXX》中的这句：……」+ 就近的「针对当前视频重新讲解」。

        ⚠️ **同一个视频命中时整句不显示**（Xixi 2026-11-06 定）：在同一个视频里
        反复查同一个词是最常见的情形，每次都提示一句"来自视频《你正在看的这个》"
        纯属噪音。判断在 `originNotice` 里，连同"来源是搜索框"那条一起。

        ⚠️ 重新解词那个按钮**就近放在这句话尾**，不是footer 里的大按钮：
        它要回答的正是读到这句话时冒出来的那个念头——"那它讲的不是我这个视频"。
        放远了就得自己找。
      */}
      {notice && (
        <p className="explain-origin" data-testid="explain-origin">
          <span>{notice.text}</span>
          {notice.quote && (
            <q className="explain-quote" data-testid="explain-origin-quote">
              {notice.quote}
            </q>
          )}{' '}
          <button
            type="button"
            className="linklike"
            data-testid="explain-regenerate-here"
            onClick={() => onStart(true)}
          >
            针对当前视频重新讲解
          </button>
        </p>
      )}

      {/*
        模型生成的内容必须明确标注（产品硬要求，和 CardBody 里那条同源）。
        ⚠️ 一个字都还没有时不显示："以下讲解由 AI 生成"下面空无一物是说谎。
      */}
      {text.trim() !== '' && (
        <p className="ai-note" data-testid="ai-generated">
          以下讲解由 AI 生成{model ? `（${model}）` : ''}，可能有误；音标与发音来自词典。
        </p>
      )}

      {/*
        ⚠️ 一个容器 + `white-space: pre-wrap`，**不按行拆成一堆 <p>**。

        这样 `textContent` 和库里存的那段只差一层 `**` 粗体标记，
        e2e 才断言得了"界面上的最终文本 === `ai_explains.text`"（Xixi 2026-11-06 定）。
        拆成多个元素的话，读回来就要靠拼接和空白归一——而**空白一归一，
        少一段、断一句这类缺陷就再也抓不到了**（记忆点：界面文案的缺陷断言抓不到）。

        渲染只认 `**粗体**` 一种标记（`splitBold`，不上 markdown 库）：M3 的讲解是
        占位内容，排版是 M4 的事（§7.1）。⚠️ 流到一半的半截标记由 `splitBold` 吃掉——
        不吃的话屏幕上会真的闪出 `**按`（Xixi 2026-11-06 看截图 24 发现的）。
      */}
      {text && (
        <div className="explain-text" data-testid="explain-text">
          {splitBold(text).map((seg, i) =>
            seg.bold ? <strong key={i}>{seg.text}</strong> : <span key={i}>{seg.text}</span>,
          )}
        </div>
      )}

      {status === 'streaming' && (
        <p className="explain-progress" data-testid="explain-progress">
          {/*
            静止的一行字，和「查词典…」同一个做法。以前这里有个一直呼吸的圆点：
            它在阅读区正中、是全应用唯一不停的动画，而此刻用户在读卡片，不该有东西在动。
          */}
          <span>正在生成讲解…</span>
          {stall && (
            /*
              `data-tone`：thinking = 推理型模型在想（中性灰，v2.1-M4-7）；waiting = 真的在干等（橙）。
              e2e 读计算后的颜色，不只读这个属性——CSS 没生效时属性照样对。
            */
            <span className="explain-stall" data-testid="explain-stall" data-tone={stall.tone}>
              {stall.text}
            </span>
          )}
          <button type="button" className="linklike" data-testid="explain-cancel" onClick={cancel}>
            取消
          </button>
        </p>
      )}

      {/*
        取消之后：已经生成的那半篇**留在屏幕上**，但要说清它没有被保存——
        它确实没入库（§6.5），而界面是它唯一还存在的地方。
      */}
      {status === 'cancelled' && (
        <p className="explain-foot" data-testid="explain-cancelled">
          <span>已取消。{text ? '上面是已经生成的部分，没有保存。' : '还没开始生成。'}</span>
          <button
            type="button"
            className="linklike"
            data-testid="explain-regenerate"
            onClick={() => onStart(true)}
          >
            重新生成
          </button>
        </p>
      )}

      {/*
        ⚠️ 出错时**只追加这一块**，上面的词典内容和已生成的半篇都不动。
        错误码留在 `data-code` 上：排查和用例读得到，屏幕上不印给用户看
        （`[NO_LLM_KEY]` 对用户是噪音，还会和文案打架）。
      */}
      {/*
        长相是出错说明的统一样子（设计稿 Errors，见 StatusNote）：圆点 + 粗体一句、
        一句正文、一个次要按钮；没有底色块，也没有左边的色条。

        ⚠️ 截断（`LLM_TRUNCATED`）用**提醒**的黄，不用报错的红（Xixi 2026-11-23 定）：
        讲解是写得太长被切断，不是什么坏了；红色会让人以为网络或 key 出了问题。
        网络 / key / 额度这些真正的错误照旧是红的。
        `data-tone` 给用例读；只断言属性的话 CSS 没生效也会绿，所以 e2e 还读了标题的颜色。
        testid 仍叫 `lookup-error`（老用例都靠它找这一块），提醒也是"终态里没跑成"的那一种。
      */}
      {status === 'error' && error && (
        <StatusNote
          tone={REGENERATE_ERRORS.has(error.code) ? 'warn' : 'bad'}
          testId="lookup-error"
          code={error.code}
          // 提醒不打断读屏（status）；真正的错误仍然立刻报出来（alert）
          role={REGENERATE_ERRORS.has(error.code) ? 'status' : 'alert'}
          title={
            CONFIG_ERRORS.has(error.code)
              ? 'AI 讲解还没有配置好'
              : REGENERATE_ERRORS.has(error.code)
                ? '这篇讲解没有写完'
                : 'AI 讲解没有生成出来'
          }
          actions={
            CONFIG_ERRORS.has(error.code) ? (
              // 没配好 key 时给「重试」是让人白点一次——再试一百遍也还是没配
              <button
                type="button"
                className="ep-btn ex-note-btn"
                data-testid="lookup-open-settings"
                onClick={openSettings}
              >
                去设置
              </button>
            ) : (
              /*
                截断（v2.1-M4-3）叫「重新生成」不叫「重试」：「重试」读起来像"刚才是网络抖了一下"，
                而截断是**写完了一篇太长的**——同一个词再生成多半还会撞上限。
                文案（TRUNCATED_MESSAGE）也因此只陈述发生了什么，不暗示点了就能好。
                两个按钮做的是同一件事：半篇没入库，`refresh` 传不传都会真调模型。
              */
              <button
                type="button"
                className="ep-btn ex-note-btn"
                data-testid="lookup-retry"
                onClick={() => onStart(false)}
              >
                {REGENERATE_ERRORS.has(error.code) ? '重新生成' : '重试'}
              </button>
            )
          }
        >
          {error.message}
        </StatusNote>
      )}

      {status === 'done' && (
        <p className="explain-foot" data-testid="explain-done">
          <button
            type="button"
            className="linklike"
            data-testid="explain-regenerate"
            onClick={() => onStart(true)}
          >
            重新讲解
          </button>
        </p>
      )}
    </section>
  )
}
