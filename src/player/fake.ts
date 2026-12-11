import { explainPlayerError } from '@shared/youtube-embed'
import type { PlayerAdapter, PlayerAdapterOptions } from './types'

/**
 * 假播放器：E2E 默认用它。
 *
 * 它按真实时钟推进播放位置，所以"点播放后进度真的在走"这件事是被真验证的，
 * 只是不依赖网络和 YouTube。真实播放由 @live 那条 E2E 负责。
 */

export const FAKE_DURATION_MS = 212_000

export class FakeAdapter implements PlayerAdapter {
  private positionMs = 0
  /** 正在播时的参考时钟原点；null 表示暂停中 */
  private playingSince: number | null = null
  private timer: ReturnType<typeof setInterval> | null = null
  /** 播放速度。时钟按它推进：1.25× 时一秒走 1250ms，"速度真的作用到了播放器"才验得到 */
  private speed = 1
  private box: HTMLElement | null = null

  constructor(private readonly opts: PlayerAdapterOptions) {}

  async load(videoId: string, startMs: number): Promise<void> {
    this.opts.onStatus('loading')
    this.positionMs = Math.min(startMs, FAKE_DURATION_MS)
    this.playingSince = null

    const box = document.createElement('div')
    box.className = 'fake-player'
    box.dataset.testid = 'fake-player'
    box.dataset.videoId = videoId
    box.textContent = `FAKE PLAYER · ${videoId}`
    // 播放器这一侧的速度。界面上的分段选择是应用的说法，这个属性是播放器的说法
    box.dataset.rate = String(this.speed)
    this.box = box
    /**
     * 画面是一个**真的 iframe**（空白页），盖满整个播放区。
     *
     * 真实的 YouTube 播放器就是一个 iframe：鼠标点它之后键盘焦点进到 iframe 里，
     * 外层页面的快捷键一个都收不到。应用要把焦点要回来（PlayPage），
     * 而那段逻辑只有在"点下去焦点真的被 iframe 拿走"时才验得到——
     * 一个普通的 div 永远拿不走焦点，用例怎么写都是绿的。
     */
    const frame = document.createElement('iframe')
    frame.dataset.testid = 'fake-player-frame'
    frame.title = '假播放器画面'
    frame.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;border:0'
    box.appendChild(frame)
    /**
     * 测试缝：让 E2E 把播放位置直接挪到某处（`fake-seek` 事件，detail 是毫秒）。
     *
     * 应用自己不画进度条：用户拖的是 YouTube 原生的那条，应用只看得到"位置跳了"。
     * 这个事件造的就是那个现象——既用来验"拖进度之后跟读接得上"，
     * 也用来把"等这一句播完"从十几秒缩到一两秒。
     * 只有这个假播放器认它——真实的 YouTube 适配器里没有这条路。
     */
    box.addEventListener('fake-seek', (e) => this.seekTo(Number((e as CustomEvent).detail)))
    /**
     * 同一类测试缝：模拟用户点了**播放器自己的**播放 / 暂停键。
     * 真实的 YouTube 播放器带原生控件，用户会绕过应用直接操作它；
     * 应用那一侧只看得到"状态变了"，这两个事件造的就是那个现象。
     */
    box.addEventListener('fake-play', () => this.play())
    box.addEventListener('fake-pause', () => this.pause())
    /** 再一条：模拟用户在**原生齿轮**里改了速度（detail 是倍速，可以是 1.5 这种三档之外的值） */
    box.addEventListener('fake-rate', (e) => this.setRate(Number((e as CustomEvent).detail)))
    /**
     * 再一条：模拟 YouTube 播放器报错（detail 是错误码，比如 150）。
     * 后面走的是和真实适配器**同一条**路：101 / 150 先问主进程 iframe 里画的是什么
     * （youtube:diagnose-embed），再决定怎么说。主进程看的是页面里真有的 frame——
     * 用例要造"要求登录"或"作者禁止"，就把这个假画面的 iframe 换成伪造的 YouTube 页面。
     */
    box.addEventListener('fake-error', (e) => {
      const code = Number((e as CustomEvent).detail)
      void explainPlayerError(code, () => window.api.diagnoseYouTubeEmbed()).then((info) => {
        if (this.box !== box) return
        this.pause()
        this.opts.onStatus('error')
        this.opts.onError(info.message, info)
      })
    })
    this.opts.container.replaceChildren(box)

    this.opts.onStatus('ready')
  }

  play(): void {
    if (this.playingSince !== null) return
    /**
     * **播完之后再收到播放指令，从头重播。**
     *
     * 这不是偷懒的近似，是在学真实的 YouTube 播放器：`ENDED` 状态下
     * `playVideo()` 就是把整个视频倒回 0 重放。
     *
     * 原先这里直接 `return`，等于替真实播放器撒了个谎——
     * "播完后按一下「继续」，视频跳回开头重来"这类问题在 E2E 里
     * 永远看不见（2026-10-11 就是这么漏掉一处的）。
     */
    if (this.positionMs >= FAKE_DURATION_MS) this.positionMs = 0
    this.playingSince = Date.now()
    this.opts.onStatus('playing')

    // 没人读位置时也要能播完：定时读一次，到头了由 currentMs() 自己收尾
    this.timer = setInterval(() => this.currentMs(), 100)
  }

  pause(): void {
    if (this.playingSince === null) return
    this.positionMs = this.currentMs()
    this.stopClock()
    this.opts.onStatus('paused')
  }

  seekTo(ms: number): void {
    const clamped = Math.max(0, Math.min(ms, FAKE_DURATION_MS))
    this.positionMs = clamped
    if (this.playingSince !== null) this.playingSince = Date.now()
  }

  /**
   * **读到"已经到头"的那一刻就报播完，不等定时器。**
   *
   * 原先只靠 100ms 的定时器发现到头：这中间位置已经是总长、状态却还是 `'playing'`。
   * 真实播放器没有这个空档。应用的轮询一旦先于定时器跑到（机器一忙就会），
   * 看到的是"还在播、已过句末"，于是把最后一句当成普通句末暂停掉，
   * `'ended'` 永远不来——"句末只比总长早 1ms"那组用例测的就不是它想测的那条路了。
   */
  currentMs(): number {
    if (this.playingSince === null) return Math.round(this.positionMs)
    const elapsed = (Date.now() - this.playingSince) * this.speed
    if (this.positionMs + elapsed < FAKE_DURATION_MS) return Math.round(this.positionMs + elapsed)
    this.positionMs = FAKE_DURATION_MS
    this.stopClock()
    this.opts.onStatus('ended')
    return FAKE_DURATION_MS
  }

  setRate(rate: number): void {
    if (!Number.isFinite(rate) || rate <= 0 || rate === this.speed) return
    // 播放中改速度：先把按旧速度走过的那一段结清，再从这一刻按新速度走
    if (this.playingSince !== null) {
      this.positionMs = this.currentMs()
      this.playingSince = Date.now()
    }
    this.speed = rate
    if (this.box) this.box.dataset.rate = String(rate)
    this.opts.onRate(rate)
  }

  durationMs(): number {
    return FAKE_DURATION_MS
  }

  destroy(): void {
    this.stopClock()
    this.box = null
    this.opts.container.replaceChildren()
  }

  private stopClock(): void {
    this.playingSince = null
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
  }
}
