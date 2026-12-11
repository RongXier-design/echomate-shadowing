/**
 * 首屏「从这些开始」的推荐视频（v2.2）。
 *
 * 用户的任务从"找材料"就开始了：人工字幕的视频断句才准，而有没有人工字幕
 * 要等加载完才看得出来。这里放的六个都**用 yt-dlp 核实过有名为 `en` 的人工字幕**，
 * 语速按字幕算（词数 / 时长）。换视频之前先核实这两件事，不要凭印象填。
 *
 * 只是一张静态清单：不联网、不落库。缩略图地址由界面按 id 拼
 * （`i.ytimg.com`，CSP 的 img-src 早就放行了它）。
 */
export interface StarterVideo {
  videoId: string
  title: string
  /** 时长，取整到分钟。只用来显示「N 分钟」 */
  minutes: number
}

export interface StarterGroup {
  id: 'easy' | 'medium' | 'hard'
  label: string
  /**
   * 组名旁边那句说明，用设计稿（Main.dc.html）的原话。
   * 例外是「挑战」：设计稿写的是「语速快，多人对话」，而这一组现在放的两个都是单人演讲，
   * 所以只留属实的前半句——换成多人对话的视频之后再把后半句补上。
   */
  note: string
  videos: StarterVideo[]
}

/**
 * 首次启动引导用来上手的那个视频：How to Make Stress Your Friend（「进阶」组的第一个）。
 * 有人工字幕，第一句是完整的一句短话「I have a confession to make.」（约 2.7 秒），
 * 说完停一秒半才接下一句——"听一句、说一句"的第一句正好断在句号上。
 * 原来用的 Grit 第一条字幕是半句（"When I was 27 years old,"），一上来就断在逗号上。
 * 放在 shared：渲染层用它开引导，主进程用它认出"库里只有引导自己放进去的那一个"。
 */
export const GUIDE_VIDEO_ID = 'RcGyVTAoXEU'

export const STARTER_GROUPS: StarterGroup[] = [
  {
    id: 'easy',
    label: '入门',
    note: '语速慢，句子短',
    videos: [
      {
        videoId: 'H14bBuluwB8',
        // Angela Lee Duckworth
        title: 'Grit: The Power of Passion and Perseverance',
        minutes: 6,
      },
      {
        videoId: '8S0FDjFBj8o',
        // Will Stephen
        title: 'How to sound smart in your TEDx Talk',
        minutes: 5,
      },
    ],
  },
  {
    id: 'medium',
    label: '进阶',
    note: '日常语速，访谈和演讲',
    videos: [
      {
        videoId: 'RcGyVTAoXEU',
        // Kelly McGonigal
        title: 'How to Make Stress Your Friend',
        minutes: 14,
      },
      {
        videoId: 'iCvmsMzlF7o',
        // Brené Brown
        title: 'The Power of Vulnerability',
        minutes: 20,
      },
    ],
  },
  {
    id: 'hard',
    label: '挑战',
    note: '语速快',
    videos: [
      {
        videoId: 'arj7oStGLkU',
        // Tim Urban
        title: 'Inside the Mind of a Master Procrastinator',
        minutes: 14,
      },
      {
        videoId: 'eIho2S0ZahI',
        // Julian Treasure
        title: 'How to Speak So That People Want to Listen',
        minutes: 9,
      },
    ],
  },
]

export const starterUrl = (videoId: string): string => `https://www.youtube.com/watch?v=${videoId}`

export const starterThumbnail = (videoId: string): string =>
  `https://i.ytimg.com/vi/${videoId}/mqdefault.jpg`
