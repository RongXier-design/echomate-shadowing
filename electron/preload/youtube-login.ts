/**
 * 「登录 YouTube」小窗专用的 preload（electron/main/ipc/youtube.ts 里接上）。只做一件事：
 * 在网页自己的世界里、网页脚本跑起来之前，让通行密钥请求立刻失败（为什么见 shared/passkey-block.ts）。
 *
 *   · 小窗开着 sandbox：preload 里只有 Electron 给沙箱的那几样，用到的 contextBridge 在其中。
 *     沙箱里的 preload 只能是 CommonJS，构建时单独出成 youtube-login.cjs（electron.vite.config.ts）；
 *   · `executeInMainWorld` 是同步执行的，preload 又总在网页脚本之前跑——网页第一行脚本看到的已经是改过的；
 *   · 每次跳页都是新文档、preload 重新跑一遍；小窗设了 `nodeIntegrationInSubFrames`
 *     （名字吓人，开着 sandbox 时它的作用只是"preload 也在 iframe 里跑"，iframe 里照样没有 Node），
 *     同源、跨源的 iframe 里也一样拦。
 */
import { contextBridge } from 'electron'
import { blockPasskeys } from '../../shared/passkey-block'

contextBridge.executeInMainWorld({ func: blockPasskeys, args: [] })
