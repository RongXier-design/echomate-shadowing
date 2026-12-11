// 线条图标的路径抄自 Lucide 1.89.0（https://lucide.dev，ISC 许可；check / x / minus 源自 Feather，MIT），许可全文见 THIRD_PARTY_NOTICES.md。
import type { ReactNode } from 'react'

/**
 * 全应用唯一画图标的地方（组件规范「图标」）：只用 Lucide 一套，线宽 1.5、圆头，
 * 颜色跟着文字走。标准 16px，高 28px 的小号按钮里用 14px。
 *
 * 路径是抄进来的，不装 lucide 的 npm 包：一共就这几个，犯不上多一个依赖。
 * 别处不许再手写 `<svg>`，要新图标就到这里加一条。
 */
const LUCIDE = {
  check: <path d="M20 6 9 17l-5-5" />,
  x: (
    <>
      <path d="M18 6 6 18" />
      <path d="m6 6 12 12" />
    </>
  ),
  minus: <path d="M5 12h14" />,
  mic: (
    <>
      <path d="M12 19v3" />
      <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
      <rect x="9" y="2" width="6" height="13" rx="3" />
    </>
  ),
  'volume-2': (
    <>
      <path d="M11 4.702a.705.705 0 0 0-1.203-.498L6.413 7.587A1.4 1.4 0 0 1 5.416 8H3a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2.416a1.4 1.4 0 0 1 .997.413l3.383 3.384A.705.705 0 0 0 11 19.298z" />
      <path d="M16 9a5 5 0 0 1 0 6" />
      <path d="M19.364 18.364a9 9 0 0 0 0-12.728" />
    </>
  ),
  'rotate-ccw': (
    <>
      <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
      <path d="M3 3v5h5" />
    </>
  ),
  'arrow-left-right': (
    <>
      <path d="M8 3 4 7l4 4" />
      <path d="M4 7h16" />
      <path d="m16 21 4-4-4-4" />
      <path d="M20 17H4" />
    </>
  ),
} satisfies Record<string, ReactNode>

export type IconName = keyof typeof LUCIDE | 'play-solid'

export function Icon({ name, size = 16 }: { name: IconName; size?: number }) {
  // 播放三角是自己画的，保留实心：空心的三角在 12px 上看不出是"播放"
  if (name === 'play-solid') {
    return (
      <svg aria-hidden="true" data-icon={name} width={size} height={size} viewBox="0 0 12 12" fill="currentColor">
        <path d="M3.5 2v8l6.5-4z" />
      </svg>
    )
  }
  return (
    <svg
      aria-hidden="true"
      data-icon={name}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {LUCIDE[name]}
    </svg>
  )
}
