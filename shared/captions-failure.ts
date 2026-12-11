import type { AppError, AppErrorCode } from './types'

/**
 * 字幕没加载出来时**对用户说什么**（设计稿 Errors）。
 *
 * 每一条说三件事：发生了什么（标题）、影响什么（正文）、下一步点哪里（一个按钮）。
 * 下一步只有两种：
 *   · `retry`  —— 再来一次有用（网络、限流、字幕工具没下下来）；
 *   · `change` —— 这个视频本身不行（没有字幕、要登录、不存在），重试多少次都一样。
 *
 * 放在 shared 而不是组件里：这是一张"分支不多、全是文字"的表，最该有单测，
 * 而这个仓库不做组件渲染测试。
 *
 * ⚠️ `NETWORK` 和 `YTDLP_NETWORK` 是两句不同的话：前一个是抓字幕时断网，
 * 后一个是字幕工具本身还没下下来。混成一句的话，已经有字幕工具的用户会被告知"工具没下载"。
 */
export interface CaptionsFailureCopy {
  title: string
  body: string
  action: 'retry' | 'change'
  /**
   * 要不要把主进程给的原话附在后面（小字）。只有我们自己也说不清原因的那几种才附：
   * 那句原话里有排查要用的东西（试过的下载地址、yt-dlp 报的那一行）。
   */
  detail: boolean
}

const CACHED_OK = '已经练过的视频不受影响，可以从首屏的「最近练过」打开。'

const COPY: Partial<Record<AppErrorCode, CaptionsFailureCopy>> = {
  NETWORK: {
    title: '连不上网，字幕没有加载出来',
    body: CACHED_OK,
    action: 'retry',
    detail: false,
  },
  NO_CAPTIONS: {
    title: '这个视频没有英文字幕',
    body: '没有字幕就没法切成一句一句。',
    action: 'change',
    detail: false,
  },
  VIDEO_RESTRICTED: {
    title: '这个视频要登录后才能看，抓不到字幕',
    body: '年龄限制、会员专属的视频都是这种情况。',
    action: 'change',
    detail: false,
  },
  VIDEO_UNAVAILABLE: {
    title: '这个视频不存在，或者已经被删除',
    body: '检查一下链接有没有贴全，或者换一个视频。',
    action: 'change',
    detail: false,
  },
  YT_RATE_LIMITED: {
    title: 'YouTube 暂时限制了你的网络，字幕没有加载出来',
    body: `不是应用的问题。换个网络（比如手机热点），或者过一会儿再试。${CACHED_OK}`,
    action: 'retry',
    detail: false,
  },
  /*
    字幕工具在后台更新失败时**不提示**（设计稿 Errors 最后一行）：继续用现有的版本，下次启动再试。
    只有它旧到抓不到字幕时，才在这里说明。
  */
  YTDLP_OUTDATED: {
    title: '字幕工具太旧，抓不到这个视频的字幕',
    body: `重新打开 EchoMate 会再更新一次字幕工具，之后再试。${CACHED_OK}`,
    action: 'retry',
    detail: false,
  },
  YTDLP_NETWORK: {
    title: '连不上网，字幕工具没有下载下来',
    body: `第一次抓字幕要先下载字幕工具。${CACHED_OK}`,
    action: 'retry',
    detail: false,
  },
  YTDLP_DOWNLOAD: {
    title: '字幕工具没有下载下来',
    body: `可能是下载地址变了，换个网络再试。${CACHED_OK}`,
    action: 'retry',
    detail: true,
  },
  YTDLP_CHECKSUM: {
    title: '下载的字幕工具校验不通过，已经丢弃',
    body: `没有写进任何地方，重试会重新下载一次。${CACHED_OK}`,
    action: 'retry',
    detail: false,
  },
}

export function captionsFailureCopy(error: AppError): CaptionsFailureCopy {
  return (
    COPY[error.code] ?? {
      title: '字幕没有加载出来',
      body: '视频本身不受影响，仍然可以用视频上的控件播放。',
      action: 'retry',
      detail: true,
    }
  )
}
