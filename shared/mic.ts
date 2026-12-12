/**
 * 麦克风拿不到时**对用户说什么**（v2.2 手动录音）。
 *
 * ## 为什么单独一个 shared 模块
 *
 * 这几句话"分支不多、全是文字"，恰恰最该有单测；而开麦的那段代码
 * （src/recorder/mic.ts）碰的是浏览器的媒体接口，vitest（node 环境）跑不了。
 * 文案放在这里，两边都够得着。
 *
 * ## 每一条都说三件事
 *
 * 原因 + 后果（**这一句没法录**——用户最怕的是以为录了其实没录）写在标题里，
 * 下一步写在正文里，并且都补一句"跟读不受影响"：麦克风只管录音，没有它照样能一句一句跟读。
 * 长相是灰色的那一档（设计稿 Errors：不影响主要功能）。
 */

/** 系统那一侧的麦克风权限（macOS `systemPreferences.getMediaAccessStatus` 的四种结果） */
export type MicAccess = 'granted' | 'denied' | 'restricted' | 'not-determined'

/** 拿不到麦克风的三个原因。界面要据此说人话，而不是甩一句 DOMException */
export type MicFailureKind = 'permission' | 'device' | 'init'

export interface MicFailureCopy {
  title: string
  body: string
}

const COPY: Record<MicFailureKind, MicFailureCopy> = {
  permission: {
    title: '没有麦克风权限，这一句没法录',
    body: '到「系统设置 › 隐私与安全性 › 麦克风」里打开 EchoMate 的开关。跟读不受影响。',
  },
  device: {
    title: '没找到可用的麦克风，这一句没法录',
    body: '接上麦克风后再按 ↩。跟读不受影响。',
  },
  init: {
    title: '麦克风没能启动，这一句没法录',
    body: '再按一次 ↩ 试试。跟读不受影响。',
  },
}

export function micFailureCopy(kind: MicFailureKind): MicFailureCopy {
  return COPY[kind]
}

/**
 * 自动跟读开不了麦 / 语音检测起不来时说的话（v2.3）。
 *
 * 和录音那三句分开写：录音失败的后果是"这一句没法录"，自动跟读失败的后果是
 * "已经退回手动"——读完要自己按 Space。把后果说清楚，用户才不会站在那儿等它自动继续。
 * 关掉再打开「自动跟读」就会重试一次，不用重开应用。
 */
const AUTO_COPY: Record<MicFailureKind, MicFailureCopy> = {
  permission: {
    title: '没有麦克风权限，自动跟读用不了',
    body: '到「系统设置 › 隐私与安全性 › 麦克风」里打开 EchoMate 的开关，再把自动跟读关掉重开。现在读完按 Space 继续。',
  },
  device: {
    title: '没找到可用的麦克风，自动跟读用不了',
    body: '接上麦克风后，把自动跟读关掉重开。现在读完按 Space 继续。',
  },
  init: {
    title: '自动跟读没能启动',
    body: '把自动跟读关掉重开试试。现在读完按 Space 继续。',
  },
}

export function autoShadowFailureCopy(kind: MicFailureKind): MicFailureCopy {
  return AUTO_COPY[kind]
}

/** 录着录着麦克风没了（被拔掉、权限被收回）。已经录到的那一段照样存下来 */
export const MIC_LOST_MESSAGE = '麦克风中途断开了，录音到此为止。已经录到的部分保存下来了。'
