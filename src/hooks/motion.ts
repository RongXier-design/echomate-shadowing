import { useLayoutEffect, useState } from 'react'

/**
 * 动效在 JS 这一侧的几样东西（规范见 index.css 末尾那一段）。
 *
 * 一条总规矩：**这里的定时器只管外观，不管逻辑**。任何逻辑都不等动画播完，
 * 也不等 animationend / transitionend——「减少动态效果」下那两个事件根本不会来。
 */

/** 和 --mo-fast 一样长：按键回声亮多久 */
export const KEY_ECHO_MS = 120
/** 和 --mo-slow 一样长：介绍盖板淡出多久后卸载 */
export const COVER_FADE_MS = 200
/**
 * 一次性属性（data-just-ready / data-just-saved / data-just-finished）挂多久。
 * 比动画本身（最长 200ms）略长：属性在动画播完之前不能先掉，不然动画会被掐断。
 * 播完就拿掉，页面靠 hidden 切走再切回来时不会重播。
 */
export const ONE_SHOT_MS = 300

/** 用户在系统里开了「减少动态效果」没有。没有 matchMedia（单元测试的 node 环境）就当没开 */
export function prefersReducedMotion(): boolean {
  return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches
}

/**
 * 字幕跟随滚动用平滑还是直接到位。
 *
 * 只有**自动推进**（视频自己播到了下一句）才平滑：那时用户没在操作，眼睛要跟得上"字幕往上走了一句"。
 * 用户按键、点击换的句一律直接到位——连按十次 → 时不能有一栏字幕在后面追。
 */
export function followScrollBehavior(auto: boolean, reduced: boolean): ScrollBehavior {
  return auto && !reduced ? 'smooth' : 'auto'
}

/** 按键回声只碰元素的这几样：测试里用一个假对象就能替身 */
export interface EchoTarget {
  setAttribute(name: string, value: string): void
  removeAttribute(name: string): void
  closest(selector: string): unknown
  readonly disabled?: boolean
}

/**
 * 按键回声（key-echo）：快捷键真的被执行时，给键位所在的按钮挂 `data-echo`，过一会儿拿掉。
 * 按钮在这一下里显示和鼠标按下相同的灰——"这个键收到了，对应的是它"。
 *
 * 用属性不用类名：React 每次渲染都会把 className 整个写回去。
 *
 * 一个实例同时只亮一个按钮：连按时先把上一个熄掉再亮新的（同一个按钮也是重新计时）。
 * 调用方在窗口失焦、组件卸载时调 `clear()`，否则定时器没跑完的那个会一直亮着。
 *
 * 开关拨动时的 `data-sliding`（见 Switch.tsx）是同一个"挂一下、到点拿掉"，换个属性名复用。
 */
export function createKeyEcho(ms = KEY_ECHO_MS, attr = 'data-echo') {
  let lit: EchoTarget | null = null
  let timer: ReturnType<typeof setTimeout> | null = null

  const clear = () => {
    if (timer) clearTimeout(timer)
    timer = null
    lit?.removeAttribute(attr)
    lit = null
  }

  return {
    /** 亮一下。按钮按不了（disabled、或在 inert 里）就不亮，返回 false */
    echo(target: EchoTarget | null): boolean {
      clear()
      if (!target || target.disabled || target.closest('[inert]')) return false
      target.setAttribute(attr, '')
      lit = target
      timer = setTimeout(clear, ms)
      return true
    },
    clear,
  }
}

/**
 * 一次性的"刚发生"标记：`key` 每变成一个新的非空值，返回 true 并保持 `ms` 毫秒。
 * 用来挂 data-just-ready 这类属性，让对应的进场动画只在事件那一刻播一次。
 *
 * 用 layout effect：属性必须和元素在**同一次绘制**里出现。普通 effect 晚一帧，
 * 元素会先完整地露一帧、再跳回透明开始淡入——看起来是闪了一下。
 */
export function useFlash(key: unknown, ms = ONE_SHOT_MS): boolean {
  const [on, setOn] = useState(false)
  useLayoutEffect(() => {
    if (key == null || key === false) {
      setOn(false)
      return
    }
    setOn(true)
    const t = setTimeout(() => setOn(false), ms)
    return () => clearTimeout(t)
  }, [key, ms])
  return on
}
