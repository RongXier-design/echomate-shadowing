import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App'
import './index.css'
// 顶栏和设置各行的样式。必须在 index.css 之后：它靠后加载来覆盖那边的同名规则
import './styles/shell.css'
import './styles/pages.css'
import './styles/play.css'
// 设置浮层和「今日已练」浮层。排在最后：它还要盖 shell.css 里分段选择的尺寸
import './styles/settings.css'
// 钥匙串说明那一块的样式
import './styles/keychain.css'
// 首次启动引导：介绍那几屏，以及上手时长在跟读控制里的横幅
import './styles/onboard.css'
// 启动加载画面、用到时才出现的提示、出错和提醒
import './styles/extras.css'
// 字幕遮盖的分段选择和「遮盖选项」浮层
import './styles/mask.css'

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
