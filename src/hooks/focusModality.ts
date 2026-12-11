/**
 * 当前的键盘焦点是不是**用键盘走过去的**（Tab），还是鼠标点出来 / 程序放上去的。
 *
 * 跟读页和复习页都在 window 上听空格 / 回车这类全局快捷键。焦点落在某个按钮上时，
 * 这些键该不该让给那个按钮，只取决于这一件事：
 *   · 用 Tab 走到按钮上再按空格 —— 是在按那个按钮，快捷键让路；
 *   · 鼠标刚点过它（焦点只是留在那儿） —— 空格还是「继续」/「看答案」。
 *
 * `:focus-visible` 帮不上忙：按下任何键之后它就对当前焦点生效了，等键盘事件到了
 * 处理函数里已经分不出来。所以自己记"最近一次是用什么在操作"。
 *
 * 程序放上去的焦点（浮层关掉后把焦点还给打开它的按钮）沿用当时的操作方式：
 * 鼠标点「设置」、看一眼、关掉，再按空格要的是「继续」；全程用键盘的人关掉设置后
 * 按空格，要的才是再按一次「设置」。
 */
let modality: 'pointer' | 'keyboard' = 'pointer'
let keyboardFocused: Element | null = null

if (typeof window !== 'undefined') {
  // 都挂在捕获阶段：别的监听 stopPropagation 也不该让这份记录漏掉一次
  window.addEventListener(
    'pointerdown',
    () => {
      modality = 'pointer'
    },
    true,
  )
  window.addEventListener(
    'keydown',
    (e) => {
      if (e.key === 'Tab') modality = 'keyboard'
    },
    true,
  )
  window.addEventListener(
    'focusin',
    (e) => {
      keyboardFocused = modality === 'keyboard' ? (e.target as Element | null) : null
    },
    true,
  )
}

/** `el` 是当前焦点，而且是用键盘走到它上面的 */
export function isKeyboardFocused(el: Element | null): boolean {
  return el !== null && el === keyboardFocused
}
