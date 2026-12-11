import { useEffect, useState } from 'react'
import { useOnboardingStore } from '../onboarding/store'
import { usePlayerStore } from '../store/player'
import { Icon } from './Icon'

/** 高清缩略图不是每个视频都有：没有时 YouTube 回一张 120 宽的灰色占位图（状态码 404，但照样是张图） */
const PLACEHOLDER_WIDTH = 120

/**
 * 视频还没开始播时盖在播放器上的封面。
 *
 * 那时画面正中是 YouTube 自己的红色播放键——眼睛先落在那儿，而我们要用户按的是 Space
 * （下面的「继续」）。两处各说各的。所以把视频中间接过来：缩略图压暗，中间写「按 Space 播放这一句」，
 * 点它和按 Space 是同一件事。一开始播它就不在了，露出真正的播放器，这次打开期间不再出现
 * （暂停、停在句末、切页回来都不盖：那时画面上是用户正在看的那一帧）。
 *
 * 最早只在上手引导第一步有（那里叫「播放第一句」），Jerry 2026-12-10 定：平时打开视频也一直有。
 * 字幕还没好时不盖：那时没有"这一句"，用户用原生控件先看一遍。
 * 没有进场和退场的动效：视频这一列不参与任何动效。
 */
export function PlayCover() {
  const videoId = usePlayerStore((s) => s.videoId)
  // 'ready' = 能播了但这次打开还一次都没播过（播过之后是 playing / paused / ended）
  const fresh = usePlayerStore((s) => s.status === 'ready' && s.shadowIndex >= 0 && !s.pausedForShadow)
  const shadowContinue = usePlayerStore((s) => s.shadowContinue)
  const guiding = useOnboardingStore((s) => s.stage === 'guide')
  const guideListen = useOnboardingStore((s) => s.step === 'listen')

  const [lowRes, setLowRes] = useState(false)
  useEffect(() => setLowRes(false), [videoId])

  // 引导里只有第一步该按这个键；别的步骤视频不会是"还没播过"，这里只是把话说死
  if (!videoId || !fresh || (guiding && !guideListen)) return null

  return (
    <button
      type="button"
      className="play-cover"
      data-testid="play-cover"
      // 键盘用户按 Space 就行（全局快捷键），不用再多一个 Tab 停靠点
      tabIndex={-1}
      onClick={shadowContinue}
    >
      {/* 没网、缩略图取不到时只剩深色底，字照样看得清 */}
      <img
        className="play-cover-img"
        src={`https://i.ytimg.com/vi/${videoId}/${lowRes ? 'hqdefault' : 'maxresdefault'}.jpg`}
        alt=""
        onLoad={(e) => {
          if (!lowRes && e.currentTarget.naturalWidth <= PLACEHOLDER_WIDTH) setLowRes(true)
        }}
      />
      <span className="play-cover-body">
        <span className="play-cover-play" aria-hidden="true">
          <Icon name="play-solid" size={28} />
        </span>
        <span className="play-cover-text">
          按 <span className="ep-kbd">Space</span> {guiding ? '播放第一句' : '播放这一句'}
        </span>
      </span>
    </button>
  )
}
