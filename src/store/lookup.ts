import { create } from 'zustand'
import { cleanSelection, inferLookupKind } from '@shared/lookup'
import type {
  AppError,
  DictLookupResult,
  LookupCard,
  LookupKind,
  SavedExplain,
} from '@shared/types'
import { useExplainStore } from './explain'
import { announce } from './announce'

/**
 * ⚠️ 只有两个状态（v2.1-M3-4 从四个减下来的）。
 *
 * 原来还有 `loading` / `error`，那是**AI 的**状态挂在整张卡片上：
 * AI 一报错，词典那一块跟着整个消失（§5.3e ⑤）。
 * 现在讲解有自己的 store（`./explain`），这张卡片只剩"词典这一块在不在"。
 * 塌不塌得掉不再取决于谁记得写对条件——结构上就没有那条路了。
 */
export type LookupStatus = 'idle' | 'ready'

/**
 * 正在查的那一小段：点中的一个词、拖选的一个词组，或者搜索框里输的词。
 *
 * v2.2 之前它还带着一对坐标，用来把「查『xxx』」气泡摆到选区旁边——
 * 那个中间步骤去掉了（单击一个词就直接查），坐标也就没用了。
 * 取而代之的是这段文字在句子里的位置：界面要把被查的词标成蓝底白字。
 */
export interface PendingSelection {
  term: string
  kind: LookupKind
  context: string
  /**
   * 这段文字在**第几个跟读单元**里。-1 = 不来自字幕（搜索框）。
   *
   * 两个用处：结果卡片紧贴在这一句下面；遮盖开着时判断这一句揭开了没有。
   */
  unitIndex: number
  /**
   * 在那一句原文（`unit.text`）里的起止下标，左闭右开。null = 不标。
   * 拖选跨了好几句时只记落在第一句里的那一段。
   */
  span: { start: number; end: number } | null
}

interface LookupState {
  pending: PendingSelection | null
  status: LookupStatus
  /**
   * 本地词典的结果（v2.1-M2-3）。
   *
   * ⚠️ 和 AI 讲解（`./explain`）**是两个东西**，不是一个的一部分：词典是划词之后
   * **立刻**就有的（离线、零成本、0.003 ms），讲解要用户点了「AI 解词」才去取（要花钱）。
   * 合成一个的表现是"必须等 AI 回来才能看到释义"，那就把倒置又倒回去了。
   *
   * `step === null` 表示词典里没有 —— 正常的下一步，不是错误（§5.3a）。
   */
  dict: DictLookupResult | null
  /** 词典查询本身是否在飞。它快到几乎不需要 loading 态，但词典不在时要能说清 */
  dictLoading: boolean
  /*
    这里曾有 `audioUrl`（v2.1-M2-5 在线真人音频，查词时后台预取），
    v2.1-M7-5e 删了（ADR-8）：查词不再向主进程要音频，发音只用系统朗读。
  */
  /** 词典查询本身出错（罕见：词典文件坏了之类）。⚠️ **AI 的错误不在这里** */
  error: AppError | null
  saved: boolean
  saving: boolean

  /**
   * 当前这张卡片的「原句」来自第几个跟读单元。-1 = 不知道。
   *
   * 和 pending 分开存：重新解词那条路上 pending 可能已经没了（选区早被点掉了），
   * 而卡片还开着、原句还显示着。
   */
  contextIndex: number

  /**
   * 从一段文本构造待查项（清理选区文本、判断是词 / 词组 / 句子）。文本不可用时什么都不改。
   * 返回构造成了没有——调用方据此决定要不要接着 `queryDict`。
   */
  select(
    text: string,
    context: string,
    unitIndex?: number,
    span?: { start: number; end: number } | null,
  ): boolean
  /**
   * 查本地词典。点中一个词 / 拖选完**立刻**调，不等用户点任何东西。
   *
   * 整句不查词典（§5.3：选中整句直接给 AI 入口）——查出来也只是一堆单词释义。
   */
  queryDict(): Promise<void>
  /**
   * 收藏。词典部分 + **跑完的那篇讲解快照**（v2.1-M3-5）。
   * 词典和讲解都没有内容时不收（那是一张空卡）。
   */
  save(videoId?: string | null): Promise<void>
  /**
   * 生词本被清理过之后，把收藏按钮复位成「收藏到生词本」（v2.1-M5-4）。
   *
   * 用户可能先在这个弹窗里点了收藏、再在同一个弹窗里清理——不复位的话按钮一直写着
   * 「已收藏 ✓」，而那张卡可能已经被删了。
   * 没有"去库里核对这个词还在不在"的现成方法（`queryDict` 每次都直接置 false），所以一律复位：
   * 最坏是卡其实还在、按钮却又能点——再点只会走 `saveVocab` 的更新分支，复习进度一个字不动。
   */
  forgetSaved(): void
  close(): void
}

export const useLookupStore = create<LookupState>((set, get) => ({
  pending: null,
  status: 'idle',
  dict: null,
  dictLoading: false,
  error: null,
  saved: false,
  saving: false,
  contextIndex: -1,

  select(text, context, unitIndex = -1, span = null) {
    const term = cleanSelection(text)
    /*
      清理完是空的（选中的全是标点 / 空白）：**不动现有的卡片**。
      v2.2 之前这里会把 pending 清掉、让气泡消失；现在没有气泡，
      而一次没选中东西的点击不该把正开着的查词结果关掉。
    */
    if (!term) return false
    set({
      pending: { term, kind: inferLookupKind(term), context, unitIndex, span },
      contextIndex: unitIndex,
    })
    return true
  },

  async queryDict() {
    const pending = get().pending
    if (!pending) return

    /*
      ⚠️ **换了个词就把上一个词的讲解清掉**（v2.1-M3-4）。

      不清的表现最难发现也最糟：新词的词典释义下面，挂着**上一个词的讲解**——
      两块内容各自都对，合起来是错的，而且不报错。
      顺带把在飞的那条掐掉（`reset` 里会发 cancel）：用户已经看别的词了，
      前一条还在生成就是在白烧 token（§6.3）。
    */
    useExplainStore.getState().reset()

    // 整句不查词典（§5.3）。把 status 推到 ready，卡片才会显示出来给 AI 入口
    if (pending.kind === 'sentence') {
      set({ dict: null, dictLoading: false, status: 'ready', error: null, saved: false })
      return
    }

    set({
      dictLoading: true,
      dict: null,
      status: 'ready',
      error: null,
      saved: false,
    })

    const res = await window.api.dictLookup(pending.term)
    // 查的过程中用户又选了别的词，就把这次结果丢掉（词典快，但不保证快到没有竞态）
    if (get().pending?.term !== pending.term) return
    set({ dictLoading: false, dict: res.ok ? res.result : null, error: res.ok ? null : res.error })
  },

  async save(videoId = null) {
    const { dict, pending, saving } = get()
    if (saving || !pending) return

    const hasDict = !!dict && dict.entries.length > 0
    /*
      ⚠️⚠️ **只有正常跑完（`done`）的讲解才许拷进生词本**（v2.1-M3-5）。

      取消 / 报错留下的半篇一个字都不存。和"半截讲解不入缓存"（§6.5）是
      同一条规矩，但这一边的后果更难发现：缓存里的半篇下次命中时还能看出
      "怎么断在这儿"，而生词本里的半篇是**复习时**才翻到的，那时早就
      没人记得当初点过取消——看上去就是"这个词的讲解本来就这么短"。

      `text` 还要真的有内容：没配 key / key 被拒那两种情况下一个字都没生成，
      存一个空讲解等于往生词本里塞一张"由 AI 生成"却什么都没有的卡片。
    */
    const ex = useExplainStore.getState()
    const explain: SavedExplain | null =
      ex.status === 'done' && ex.text.trim() !== ''
        ? {
            text: ex.text,
            model: ex.model ?? '',
            /*
              ⚠️ `0` = **不知道哪一版**（start 的回话还没回来就点了收藏，
              实际上几乎撞不到）。刻意不填 `1`：编一个看起来像真的版本号，
              日后排查时会把人带到完全错误的方向上，而填 0 一眼就知道是没拿到。
            */
            promptVersion: ex.promptVersion ?? 0,
            createdAt: Date.now(),
          }
        : null

    /*
      ⚠️ **纯词典卡里不存词典内容**（A 方案）：`senses` / `expressions` 留空，
      复习和生词本回看时重新查一次词典。词典随包带、查询 0.003 ms、不联网，
      存一份副本只会在换词典版本后变成陈旧数据（见 DictLookupResult 的注释）。
      AI 讲解正相反——花钱生成、不可重现——所以它是**拷**进去的（SavedExplain）。
    */
    const toSave: LookupCard = {
      term: pending.term,
      kind: pending.kind,
      context: pending.context || null,
      videoId,
      // 音标存一份，只为"词典不在时"兜底；正常显示走重查
      pronunciation: {
        ipa: hasDict ? (dict.entries.find((e) => e.phonetic.trim())?.phonetic.trim() ?? null) : null,
        audioUrl: null,
        source: hasDict ? 'ECDICT' : null,
      },
      senses: [],
      expressions: [],
      sentence: null,
      ai: null,
      explain,
      createdAt: Date.now(),
    }

    /*
      ⚠️ 下面这道判断**在 store 里**，不只在按钮的 disabled 上。

      界面那个 disabled 是呈现，而"什么样的东西可以进生词本"是数据规则。
      只写在按钮上的话，规则就随按钮的改动而漂移——而一条空卡片进了库，
      表现是复习队列里多出一条什么都显示不出来的东西，不报错。
      （破坏验证时这条就是靠 store 层用例抓出来的，界面用例一条都没红。）

      判据：**词典里有内容，或者有一篇跑完的讲解。** 两样都没有就是一张空卡。
      v2.1-M3-5 起整句和"词典查不到的词"靠后半条重新变成可收藏的——
      它们本来就没有词典内容，M3-4 期间一律收不了（Xixi 当时接受了这个代价）。
    */
    if (!hasDict && !toSave.explain) return

    set({ saving: true })
    const res = await window.api.saveVocab(toSave)
    set({ saving: false, saved: res.ok, error: res.ok ? null : res.error })
    // 按钮变绿是给看得见的人的，读屏用户靠这一句
    if (res.ok) announce('已收藏到生词本')
  },

  forgetSaved: () => set({ saved: false }),

  close: () => {
    // 卡片关了，讲解也跟着结束：在飞的请求要掐掉，不然界面没了、钱还在花（§6.3）
    useExplainStore.getState().reset()
    set({
      status: 'idle',
      dict: null,
      dictLoading: false,
      error: null,
      pending: null,
      saved: false,
      contextIndex: -1,
    })
  },
}))
