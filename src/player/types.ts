/**
 * 播放器适配器。UI 只认这个接口，不认 YouTube。
 *
 * 这么切一刀是为了可验证性：真实 IFrame 播放依赖网络和第三方，
 * 拿它做默认 E2E 会又慢又脆。E2E 注入 FakeAdapter 确定性地验证控制逻辑，
 * 另有一条 @live 测试跑真 YouTube。
 * 副作用是 v1 换 webview 兜底（ADR 风险项）时 UI 一行都不用改。
 */

export type PlayerStatus =
  | 'idle' // 还没加载任何视频
  | 'loading' // 正在加载播放器 / 视频
  | 'ready' // 可以播了，但还没开始
  | 'playing'
  | 'paused'
  | 'ended'
  | 'error'

export interface PlayerAdapterOptions {
  /** 播放器挂载的 DOM 节点 */
  container: HTMLElement
  onStatus(status: PlayerStatus): void
  /**
   * 播放器报错。`needsSignIn` 为真时错误旁边给「登录 YouTube」按钮
   * （YouTube 要求先登录，见 shared/youtube-embed.ts）。
   */
  onError(message: string, info?: { needsSignIn: boolean }): void
  /**
   * 播放速度变了。我们自己 `setRate` 之后会报，**用户在原生齿轮里改了也会报**——
   * 跟读控制下面的「速度」要跟着变，所以不能只记我们自己设过的值。
   */
  onRate(rate: number): void
}

export interface PlayerAdapter {
  /** 加载并准备播放；resolve 时表示播放器已就绪 */
  load(videoId: string, startMs: number): Promise<void>
  play(): void
  pause(): void
  /** 跳转到绝对位置 */
  seekTo(ms: number): void
  /** 当前播放位置（毫秒）。跟读状态机会按 ~200ms 轮询它 */
  currentMs(): number
  /** 总时长（毫秒）；未知时返回 0 */
  durationMs(): number
  /** 设播放速度（1 = 原速）。播放器还没就绪时也可以调，就绪后生效 */
  setRate(rate: number): void
  destroy(): void
}
