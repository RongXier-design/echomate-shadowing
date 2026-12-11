import { useState } from 'react'
import {
  STARTER_GROUPS,
  starterThumbnail,
  starterUrl,
  type StarterVideo,
} from '@shared/starter-videos'
import { Icon } from './Icon'

/**
 * 一张推荐视频的卡片。整张是一个按钮，点了直接加载。
 *
 * 缩略图**默认是灰色占位块 + 播放三角**，图片叠在它上面：
 *   · 图没取到（离线 / 被墙）→ `onError` 把 `<img>` 撤掉，占位块本来就在下面；
 *   · 网络闸开着（离线测试，`window.api.noNetwork`）→ 压根不渲染 `<img>`，
 *     一个外网请求都不发。
 */
function StarterCard({ video, onOpen }: { video: StarterVideo; onOpen: (url: string) => void }) {
  const [broken, setBroken] = useState(false)
  const showImage = !window.api.noNetwork && !broken

  return (
    <button
      type="button"
      className="ep-starter-card"
      data-testid="starter-card"
      data-video-id={video.videoId}
      onClick={() => onOpen(starterUrl(video.videoId))}
    >
      <span className="ep-starter-thumb" data-testid="starter-thumb" data-image={showImage} aria-hidden="true">
        <Icon name="play-solid" size={22} />
        {showImage && (
          <img
            src={starterThumbnail(video.videoId)}
            alt=""
            loading="lazy"
            draggable={false}
            onError={() => setBroken(true)}
          />
        )}
      </span>
      <span className="ep-starter-title">{video.title}</span>
      <span className="ep-starter-meta">{video.minutes} 分钟 · 人工字幕</span>
    </button>
  )
}

/**
 * 首屏下半部分的「从这些开始」（v2.2，评估报告 A1）。
 *
 * 用户的任务从"找材料"开始，而不是从"贴链接"开始：不知道练什么的人，
 * 以前在这里只看到一个空框。三档难度各两个，都核实过有人工字幕（见 shared/starter-videos.ts）。
 */
export function StarterVideos({ onOpen }: { onOpen: (url: string) => void }) {
  return (
    <section className="ep-starters" aria-label="从这些开始" data-testid="starter-videos">
      <div className="ep-starters-head">
        <span className="ep-label">从这些开始</span>
        <span className="ep-small">不知道练什么？这几个都确认过有人工字幕，点一下直接加载</span>
      </div>
      <div className="ep-starter-groups">
        {STARTER_GROUPS.map((group) => (
          <div key={group.id} className="ep-starter-group" data-testid="starter-group" data-group={group.id}>
            <div className="ep-starter-group-head">
              <strong>{group.label}</strong>
              <span className="ep-small">{group.note}</span>
            </div>
            <div className="ep-starter-grid">
              {group.videos.map((v) => (
                <StarterCard key={v.videoId} video={v} onOpen={onOpen} />
              ))}
            </div>
          </div>
        ))}
      </div>
    </section>
  )
}
