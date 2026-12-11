import { explainPlayerError } from '@shared/youtube-embed'
import type { PlayerAdapter, PlayerAdapterOptions, PlayerStatus } from './types'

/** 真实实现：YouTube IFrame Player API（不下载视频，TDD §1） */

const API_SRC = 'https://www.youtube.com/iframe_api'

let apiPromise: Promise<void> | null = null

/** iframe_api 全局只能装一次；并发调用共用同一个 Promise */
function loadIframeApi(): Promise<void> {
  if (apiPromise) return apiPromise

  apiPromise = new Promise<void>((resolve, reject) => {
    if (window.YT?.Player) {
      resolve()
      return
    }

    const timer = setTimeout(
      () => reject(new Error('加载 YouTube IFrame API 超时，检查网络连接')),
      15_000,
    )

    const prev = window.onYouTubeIframeAPIReady
    window.onYouTubeIframeAPIReady = () => {
      clearTimeout(timer)
      prev?.()
      resolve()
    }

    const script = document.createElement('script')
    script.src = API_SRC
    script.async = true
    script.onerror = () => {
      clearTimeout(timer)
      // 十有八九是 CSP 没放行 www.youtube.com / s.ytimg.com
      reject(new Error('无法加载 YouTube IFrame API（检查网络或 CSP 配置）'))
    }
    document.head.appendChild(script)
  }).catch((e: unknown) => {
    // 失败不要缓存，否则恢复网络后永远重试不了
    apiPromise = null
    throw e
  })

  return apiPromise
}

/**
 * YouTube 的错误码转成人能看懂的话（TDD §10：禁止嵌入要给明确提示）。
 * 101 / 150 先问主进程 iframe 里画的是什么，再决定怎么说（shared/youtube-embed.ts）。
 */
function diagnose() {
  return window.api.diagnoseYouTubeEmbed()
}

export class YouTubeAdapter implements PlayerAdapter {
  private player: YT.Player | null = null
  private destroyed = false
  /** 就绪之前要的速度先记着，就绪后补上 */
  private wantedRate: number | null = null
  /**
   * 这个视频上已经把 YouTube 自带的字幕关过一次了没有。
   *
   * 应用右边有自己的字幕栏（还能遮盖），视频上再叠一层字幕既重复又会把遮盖的词露出来。
   * 嵌入播放器会把"字幕开着"记在 iframe 自己的 localStorage 里
   * （`yt-player-caption-persistence`，实测全新 profile 第一次播放就写成 true），
   * 之后每个视频都自动开——cc_load_policy:0 管不住它，只能等字幕模块加载出来
   * （onApiChange）再关。每个视频只关一次：之后用户自己点「CC」打开，不再跟他抢。
   *
   * 有一种担心：字幕关着打开的视频，要是字幕模块等用户点 CC 才加载，那一刻 captionsOff 还是 false，
   * 就会把用户第一次点开的字幕关回去。实测不会：persistence 已是 false 时打开视频，
   * 开播不到 0.5s 字幕模块就在了（轨道为空），用户之后点 CC，字幕一直开着、画面上有字。
   * 这依赖 YouTube 的加载时机，player-live.spec.ts 的第 5 步守着它。
   */
  private captionsOff = false

  /**
   * 关掉自带字幕。必须用 `setOption('captions', 'track', {})`，**不能用 `unloadModule('captions')`**：
   * 实测在 onApiChange 那一刻调 unloadModule 毫无作用（字幕照样出来，CC 键仍是按下的），
   * 而 setOption 在同一时刻调就关得住，还顺手把上面那个 localStorage 记成 false。
   * 实测过的只有：开播后一路播、从句首重播（seek + 播放）都不会再开回来；
   * 换视频时应用会整个重建播放器（store/player.ts 先 destroy 再 createAdapter），新播放器上我们再关一次。
   * 用户自己拖进度条到别处没测过。
   *
   * ⚠️ 外层拿到的 getOptions / getOption 是 iframe 推过来的缓存，setOption 之后不会更新，
   * 所以这里没法"关完再读一遍确认"——确认靠 player-live.spec.ts 进 iframe 里看。
   */
  private turnOffCaptions(): void {
    if (this.captionsOff) return
    // getOptions / setOption 的模块参数不在公开类型里，但 IFrame API 一直有
    const p = this.player as unknown as {
      getOptions?: () => string[]
      setOption?: (module: string, option: string, value: unknown) => void
    } | null
    try {
      // 模块还没加载时没有可关的，等下一次 onApiChange
      if (!p?.getOptions?.().includes('captions')) return
      p.setOption?.('captions', 'track', {})
      this.captionsOff = true
    } catch {
      // 关不掉只是多一层字幕，不值得让播放出错
    }
  }

  constructor(private readonly opts: PlayerAdapterOptions) {}

  async load(videoId: string, startMs: number): Promise<void> {
    this.opts.onStatus('loading')
    await loadIframeApi()
    if (this.destroyed) return

    // 换视频时复用已有 player，避免重建 iframe 的闪烁。
    // ⚠️ 眼下应用换视频总是重建适配器，走不到这里；这条路上的字幕重置只有单元测试守着，没在真实播放器上跑过
    if (this.player) {
      this.captionsOff = false
      this.player.loadVideoById({ videoId, startSeconds: startMs / 1000 })
      return
    }

    const mount = document.createElement('div')
    this.opts.container.replaceChildren(mount)

    await new Promise<void>((resolve, reject) => {
      this.player = new window.YT.Player(mount, {
        videoId,
        playerVars: {
          /*
            播放和进度用 YouTube 原生控件（播放键、进度条、音量、字幕、全屏），
            应用自己不再画播放条。用户会绕过应用直接操作播放器，
            跟读怎么接上见 store/player.ts。
            键盘仍然关着（disablekb）：空格、方向键这些是应用的快捷键，
            不能在焦点落进 iframe 时被播放器另作解释。
          */
          controls: 1,
          // 0 = 不主动开字幕。光靠它不够：播放器记住的"上次开着"照样会开，那种靠 turnOffCaptions 关
          cc_load_policy: 0,
          disablekb: 1,
          modestbranding: 1,
          rel: 0,
          playsinline: 1,
          start: Math.floor(startMs / 1000),
        },
        events: {
          onReady: () => {
            if (this.wantedRate !== null) this.player?.setPlaybackRate(this.wantedRate)
            this.opts.onStatus('ready')
            resolve()
          },
          onStateChange: (e) => this.opts.onStatus(mapState(e.data)),
          // 字幕模块加载出来时会报一次：趁这时把自带字幕关掉（见 turnOffCaptions）
          onApiChange: () => this.turnOffCaptions(),
          // 我们自己设的、用户在原生齿轮里选的，都从这里报上来
          onPlaybackRateChange: (e) => this.opts.onRate(e.data),
          /*
            101 / 150 要先问主进程（最多一秒半左右）：这段时间里状态留在加载中，
            不先报一句可能说错的话再改口。等回来时播放器已经被拆掉（换了视频）就什么都不报，
            和拆掉之后播放器不再发任何事件是一个样子。
          */
          onError: (e) => {
            void explainPlayerError(e.data, diagnose).then((info) => {
              if (this.destroyed) return
              this.opts.onStatus('error')
              this.opts.onError(info.message, info)
              reject(new Error(info.message))
            })
          },
        },
      })
    })
  }

  play(): void {
    this.player?.playVideo()
  }

  pause(): void {
    this.player?.pauseVideo()
  }

  seekTo(ms: number): void {
    this.player?.seekTo(ms / 1000, true)
  }

  currentMs(): number {
    const s = this.player?.getCurrentTime?.() ?? 0
    return Number.isFinite(s) ? Math.round(s * 1000) : 0
  }

  durationMs(): number {
    const s = this.player?.getDuration?.() ?? 0
    return Number.isFinite(s) ? Math.round(s * 1000) : 0
  }

  setRate(rate: number): void {
    this.wantedRate = rate
    // 就绪之前 player 对象已经在了，但方法还没挂上
    this.player?.setPlaybackRate?.(rate)
  }

  destroy(): void {
    this.destroyed = true
    this.player?.destroy()
    this.player = null
  }
}

function mapState(state: number): PlayerStatus {
  switch (state) {
    case window.YT.PlayerState.PLAYING:
      return 'playing'
    case window.YT.PlayerState.PAUSED:
      return 'paused'
    case window.YT.PlayerState.ENDED:
      return 'ended'
    case window.YT.PlayerState.BUFFERING:
      return 'loading'
    default:
      return 'ready'
  }
}
