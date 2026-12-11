import { useEffect, useRef, useState } from 'react'
import type { DictStatus, YtDlpProgress, YtDlpStatus } from '@shared/types'

type Probe = 'idle' | 'checking' | 'done'

/** 下载中的字节数怎么说。`totalBytes` 为 null 时**不编百分比**（§4.4） */
function progressText(p: YtDlpProgress): string {
  const mb = (n: number) => `${(n / 1e6).toFixed(1)} MB`
  return p.totalBytes === null
    ? `已下载 ${mb(p.receivedBytes)}`
    : `${mb(p.receivedBytes)} / ${mb(p.totalBytes)}`
}

/**
 * 收到一次进度推送之后，要不要把 yt-dlp 的状态重查一遍（v2.1-M1 §4.4）。
 *
 * `null` = 下载结束（见 `YtDlpProgressPush`），成功失败都推。
 * 结束了就得重查一次，否则这一行会停在「下载中…」或「未下载」，
 * 而二进制其实已经装好了——用户只能重开应用才看得到真话。
 *
 * ## 为什么抽成一个函数
 *
 * 这个判断是 2026-10-28 那个真 bug 的渲染侧修复，而**破坏验证证明它在源码层
 * 整个抓不到**：把 effect 里那段重查删掉，1004 条单测 + 304 条 e2e 全绿，
 * 只有打包用例 ④ 会红。这个仓库不做组件渲染测试（vitest `environment: 'node'`），
 * 所以照 `selfCheckDegraded` 的老路把判断抽出来，让它在单测里验得到。
 *
 * 判断错了的后果分两种，都不响：
 *   · 不重查 → 下载完了还显示「下载中…」，「检查」按钮再也不出现
 *   · 每次推送都重查 → 下载过程中每 150ms 起一个子进程去跑 `--version`
 *
 * ⚠️ **抽出来只盖住了"判断"那一半，"接线"那一半照旧只有打包层盖得到。**
 * 同一轮破坏验证里试过：把下面 effect 改成不理这个函数的返回值
 * （`const recheck = false && shouldRecheckYtdlp(...)`），单测照样 7 条全绿。
 * 和 `selfCheckDegraded` 一样是三层各管一段，别把这里当成"验全了"。
 */
export function shouldRecheckYtdlp(push: YtDlpProgress | null, wasDownloading: boolean): boolean {
  return push === null && wasDownloading
}

/**
 * 自检条要不要"现身"（v2-M6，BACKLOG #49）。
 *
 * 打包版默认把自检条藏起来——它是排查用的验证面，不是产品功能，
 * 而且 SQLite 那一行显示的是数据库的**完整路径**。但**出问题时必须现身**：
 * 启动失败时这里是唯一会说话的地方（`data-testid="error"`），
 * 一律藏掉的话，打包版用户看到的就是一片什么都没有的界面。
 *
 * 三条规则，顺序有讲究：
 * 1. 有 `error`（哪条探测 reject 了）→ 失败。
 * 2. **还没查完 → 不算失败**。少了这一条，打包版每次启动都会先把自检条
 *    画出来（那一刻 pong / health 都还是 null），等探测回来再消失——
 *    数据库完整路径闪一下，#49 等于没做。
 * 3. 查完了而 IPC 不通或库没开起来 → 失败。
 *
 * ⚠️ **yt-dlp 那一项不参与判断**：它是按需探测的（见下面的组件注释），
 * 不点按钮就永远停在 `idle`。把它算进来的话，打包版的自检条会一直显示着。
 */
export function selfCheckDegraded(state: {
  error: string | null
  done: boolean
  pong: string | null
  dbOk: boolean
  /**
   * 词典在不在（v2.1-M2-4）。
   *
   * ⚠️⚠️ **它必须参与判断，否则自检栏里那行「词典」在打包版里永远看不到。**
   * 打包版默认把自检栏整个藏起来，只有这个函数返回 true 时才现身——
   * 所以"加一行词典状态"和"让词典不在算错误态"是**同一件事的两半**，
   * 只做前一半等于没做（Xixi 2026-11-04 指出）。
   *
   * 而词典不在正是打包后最可能出问题的一环：它走 `extraResources`、
   * 靠 `process.resourcesPath` 解析，而那个全局量在 dev 和单测里是 `undefined`
   * （§2.4 / §5.1c 待本机执行 ①②）。dev 下永远是好的，坏只坏在打包版。
   *
   * 和 yt-dlp 那一项不同：词典探测是**同步读、启动时自动跑**，
   * 不会像 yt-dlp 那样停在 `idle` 把自检栏长期顶出来。
   */
  dictOk: boolean
}): boolean {
  if (state.error !== null) return true
  if (!state.done) return false
  return state.pong !== 'pong' || !state.dbOk || !state.dictOk
}

/**
 * 应用内自检条。这是 M1 建的验证面，E2E 靠这里的 data-testid
 * 断言"IPC 通了 / SQLite 建库了 / yt-dlp 可调用"。
 *
 * IPC 和 SQLite 秒回，启动时自动查；yt-dlp 取版本要 spawn 一个 37MB 的
 * 二进制（几秒到十几秒），改成点按钮按需查——不然每次开应用都为了一个
 * 版本号徽章起一次重子进程，启动变慢，E2E 里几十次启动还会互相抢 CPU。
 * 抓字幕本身不依赖这个探测，主进程那边结果也有缓存。
 */
export function SelfCheck({ onReady }: { onReady?: () => void }) {
  const [pong, setPong] = useState<string | null>(null)
  const [health, setHealth] = useState<{ ok: boolean; dbPath: string } | null>(null)
  const [ytdlp, setYtdlp] = useState<YtDlpStatus | null>(null)
  const [probe, setProbe] = useState<Probe>('idle')
  const [error, setError] = useState<string | null>(null)
  /** 下载中的进度。null = 没在下载 */
  const [progress, setProgress] = useState<YtDlpProgress | null>(null)
  /** 下载失败的说明。和 `error` 分开：那个是**启动**失败，会让整条自检条现身 */
  const [downloadError, setDownloadError] = useState<string | null>(null)
  /** 词典状态。null = 还没探测到 */
  const [dict, setDict] = useState<DictStatus | null>(null)
  /** 几条自动探测跑完了没有。只为 selfCheckDegraded 的第 2 条规则服务 */
  const [done, setDone] = useState(false)

  useEffect(() => {
    let alive = true
    const fail = (e: unknown) => {
      if (alive) setError(e instanceof Error ? e.message : String(e))
    }

    const tasks = [
      window.api
        .ping()
        .then((p) => {
          if (alive) setPong(p)
        })
        .catch(fail),
      window.api
        .health()
        .then((h) => {
          if (alive) setHealth(h)
        })
        .catch(fail),
      // 词典：同步读，和上面两条同批。它参与"要不要现身"的判断（见 selfCheckDegraded）
      window.api
        .dictStatus()
        .then((d) => {
          if (alive) setDict(d)
        })
        .catch(fail),
    ]

    void Promise.allSettled(tasks).then(() => {
      if (!alive) return
      setDone(true)
      onReady?.()
    })

    return () => {
      alive = false
    }
  }, [onReady])

  /*
    进度订阅挂在整个组件上，不挂在「下载」按钮里：下载也可能是
    **抓字幕那条路**触发的（§4.3 的第一个入口），那时没人点过这里的按钮。

    ⚠️ 退订函数必须用上。不用的话 StrictMode 双挂载会留下一个永远收消息的
    旧监听，进度被处理两遍——`onStudyLifecycle` 已经为这件事踩过一次。

    ⚠️ 收到 `null`（= 下载结束）时**要自己把状态重查一遍**。
    2026-10-28 打包用例 ④ 抓出来的：少了这一段，从播放页触发的下载结束之后，
    这一行会一直停在「下载中…」或「未下载」，而二进制其实已经装好了——
    用户只能重开应用才看得到真话。
  */
  const wasDownloading = useRef(false)
  useEffect(
    () =>
      window.api.onYtdlpProgress((p) => {
        setProgress(p)
        const recheck = shouldRecheckYtdlp(p, wasDownloading.current)
        wasDownloading.current = p !== null
        if (!recheck) return
        setProbe('checking')
        window.api
          .ytdlpStatus()
          .then(setYtdlp)
          .catch(() => {})
          .finally(() => setProbe('done'))
      }),
    [],
  )

  /**
   * v2.1-M1：改成查 `ytdlp:status` 而不是 `app:ytdlpVersion`。
   *
   * 版本号那条通道只能回"有/没有"，而 `missing`（**还没下载**，正常的首次状态）
   * 和"下载过但跑不起来"（真的坏了）在它那儿长得一模一样——界面没法分别说话。
   */
  const checkYtdlp = () => {
    setProbe('checking')
    window.api
      .ytdlpStatus()
      .then((s) => setYtdlp(s))
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
      .finally(() => setProbe('done'))
  }

  const downloadYtdlp = () => {
    setDownloadError(null)
    setProgress({ receivedBytes: 0, totalBytes: null })
    window.api
      .ensureYtdlp()
      .then((res) => {
        if (res.ok) setYtdlp(res.status)
        else setDownloadError(res.error.message)
      })
      .catch((e: unknown) => setDownloadError(e instanceof Error ? e.message : String(e)))
      .finally(() => setProgress(null))
  }

  /*
    两个事实分开写在 DOM 上，"什么时候藏"的条件交给 CSS（见 index.css 的
    `.selfcheck[data-packaged='true']:not([data-degraded='true'])`，
    以及没设 `SHADOW_SELFCHECK=1` 时的 `[data-show='false']` 那一条）。
    合成一个 `data-hidden` 也能工作，但那样 DOM 上就只剩结论、看不出是哪一半
    不成立，排查时得回来读代码。
  */
  return (
    <footer
      className="selfcheck"
      data-packaged={String(window.api.isPackaged)}
      data-show={String(window.api.showSelfCheck)}
      data-degraded={String(
        selfCheckDegraded({
          error,
          done,
          pong,
          dbOk: health?.ok === true,
          // 还没探测回来时按"在"算，免得启动瞬间自检栏闪一下
          dictOk: dict === null || dict.present,
        }),
      )}
    >
      {error && (
        <p className="row bad" data-testid="error">
          启动失败：{error}
        </p>
      )}
      <ul className="checks">
        <Check testId="check-ipc" label="IPC" ok={pong === 'pong'} detail={pong ?? '等待中'} />
        <Check
          testId="check-db"
          label="SQLite"
          ok={health?.ok === true}
          detail={health?.dbPath ?? '等待中'}
        />
        {/*
          词典（v2.1-M2-4 §5.6）。
          ⚠️ 词典不在时 `detail` 要说出**去哪儿找过了** —— 没有这个，
          这条提示没法操作（#53：空洞本身不会报警）。
        */}
        <Check
          testId="check-dict"
          label="词典"
          ok={dict === null ? false : dict.present}
          detail={
            dict === null
              ? '等待中'
              : dict.present
                ? `${dict.entries.toLocaleString('en-US')} 词条 · 档位 ${dict.tier} · ${dict.path}`
                : `找不到 dict.db，找过：${dict.triedPaths.join(' / ')}`
          }
        />
        <YtDlpRow
          probe={probe}
          status={ytdlp}
          progress={progress}
          downloadError={downloadError}
          onCheck={checkYtdlp}
          onDownload={downloadYtdlp}
        />
      </ul>
    </footer>
  )
}

/**
 * yt-dlp 那一行（v2.1-M1 §4.3 改过一次）。
 *
 * ## 「未找到 ×」改成「未下载」
 *
 * v2 的包里带着一份 yt-dlp，所以"找不到"真的意味着装坏了，画个红叉是对的。
 * v2.1 不带了（§4.6）——**第一次启动没有它是正常状态**，红叉是在冤枉它，
 * 而且用户会以为要重装应用。
 *
 * 所以这一行现在有三种相：
 *   · `ready`       → `✓` + 版本号
 *   · `missing`     → 中性的 `·` + 「未下载」+ 一个「下载」按钮（**不是 bad 样式**）
 *   · `downloading` → 字节数（`totalBytes` 为 null 时**不编百分比**）
 *
 * ⚠️ 「未下载」这几个字和它**不是红的**这件事，断言抓不到（记忆点：界面文案的
 * 缺陷断言抓不到）。打包用例正面断言了文案，颜色要截图自己看（§2.4）。
 */
function YtDlpRow({
  probe,
  status,
  progress,
  downloadError,
  onCheck,
  onDownload,
}: {
  probe: Probe
  status: YtDlpStatus | null
  progress: YtDlpProgress | null
  downloadError: string | null
  onCheck: () => void
  onDownload: () => void
}) {
  const downloading = progress !== null || status?.state === 'downloading'
  const ready = status?.state === 'ready'
  // 查完了才有结论。没查过（idle）一律中性，不画叉
  const settled = probe === 'done' && status !== null

  return (
    <li
      className={`row ${settled && !downloading ? (ready ? 'good' : '') : ''}`}
      data-testid="check-ytdlp"
      data-ok={settled && ready}
      data-probe={probe}
      data-state={downloading ? 'downloading' : (status?.state ?? 'unknown')}
    >
      <span className="mark">{settled && ready && !downloading ? '✓' : '·'}</span>
      <span className="label">yt-dlp</span>

      {downloading ? (
        <span className="detail" data-testid="check-ytdlp-progress">
          下载中… {progress ? progressText(progress) : ''}
        </span>
      ) : ready ? (
        <span className="detail">{status.version ?? '已就绪'}</span>
      ) : settled ? (
        <>
          <span className="detail" data-testid="check-ytdlp-missing">
            未下载（第一次抓字幕时会自动下载）
          </span>
          <button
            type="button"
            className="mini-btn"
            data-testid="check-ytdlp-download"
            onClick={onDownload}
          >
            下载
          </button>
        </>
      ) : (
        <button
          type="button"
          className="mini-btn"
          data-testid="check-ytdlp-run"
          disabled={probe === 'checking'}
          onClick={onCheck}
        >
          {probe === 'checking' ? '检查中…' : '检查'}
        </button>
      )}

      {downloadError && (
        <span className="detail" data-testid="check-ytdlp-error" role="alert">
          {downloadError}
        </span>
      )}
    </li>
  )
}

function Check({
  testId,
  label,
  ok,
  detail,
}: {
  testId: string
  label: string
  ok: boolean
  detail: string
}) {
  return (
    <li className={`row ${ok ? 'good' : 'bad'}`} data-testid={testId} data-ok={ok}>
      <span className="mark">{ok ? '✓' : '×'}</span>
      <span className="label">{label}</span>
      <span className="detail">{detail}</span>
    </li>
  )
}
