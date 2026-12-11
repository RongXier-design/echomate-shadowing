/**
 * 上手引导（设计稿 Guide1～5、GuideNoMic）的**规则**：走到第几步、每一步等用户做什么、
 * 哪个按钮亮着、哪些键放行、横幅上写什么。
 *
 * 全是纯函数，不碰 store、不碰 DOM——"每一步要等用户真的做了才前进"是这套引导的全部意义，
 * 而它只有在 node 里能直接测时才守得住（tests/unit/onboarding-guide.test.ts）。
 */

/**
 * 引导的一步。
 *
 *   listen   先听一句（等这一句播完停下）
 *   record   按 ↩ 开始录音
 *   stop     再按 ↩ 结束录音
 *   review   回听：原声接我的 / 听我的
 *   reviewing  回听正在播（界面上和 review 是同一步，等它播完）
 *   speak    没有麦克风时的第二步：开口读一遍，按 Space 继续
 *   finish   完成
 */
export type GuideStep = 'listen' | 'record' | 'stop' | 'review' | 'reviewing' | 'speak' | 'finish'

/** 引导看得见的那一小块跟读状态。由 store 里的真实状态拼出来，引导自己不存这些 */
export interface GuideSnapshot {
  /** 停在句末等用户 */
  paused: boolean
  /** 视频正在播 */
  playing: boolean
  /** 麦克风此刻的状态（store/player.ts 的 rec.phase） */
  rec: 'idle' | 'starting' | 'recording'
  /** 当前句有没有还算数的录音 */
  hasRecording: boolean
  /** 开麦失败了（没权限、没设备、起不来） */
  micFailed: boolean
  /** 回听正在播（听我的 / 原声接我的） */
  reviewing: boolean
}

/**
 * 看一眼现在的状态，决定引导该在哪一步。
 *
 * ⚠️ 每一步**只认用户真的做出来的结果**（句子真的播完停下了、麦克风真的开了、
 * 录音真的存下了、回听真的播过了），不认"按钮被点了"——点了但没成的话，引导要留在原地。
 *
 * @param mic 走不走录音那几步。false = 没有麦克风权限，走 GuideNoMic 的两步
 */
export function advanceGuide(step: GuideStep, s: GuideSnapshot, mic: boolean): GuideStep {
  switch (step) {
    case 'listen':
      return s.paused ? (mic ? 'record' : 'speak') : 'listen'

    case 'record':
      // 权限在系统那一侧被拒了：不卡在这儿，改走没有麦克风的那条路
      if (s.micFailed) return 'speak'
      if (s.rec === 'recording') return 'stop'
      return s.paused ? 'record' : 'listen'

    case 'stop':
      if (s.rec === 'recording') return 'stop'
      if (s.micFailed) return 'speak'
      if (!s.paused) return 'listen'
      // 没录下来（太短、没存上）：回去再录一次，而不是停在一个没有回听按钮的"回听"上
      return s.hasRecording ? 'review' : 'record'

    case 'review':
      // 不满意按回车重录（横幅上就是这么说的）
      if (s.rec === 'recording') return 'stop'
      if (s.reviewing) return 'reviewing'
      if (!s.paused) return 'listen'
      return s.hasRecording ? 'review' : 'record'

    case 'reviewing':
      if (s.rec === 'recording') return 'stop'
      return s.reviewing ? 'reviewing' : 'finish'

    case 'speak':
      // 按了「继续」：视频往下走了，这一步就算做完
      return s.paused ? 'speak' : 'finish'

    case 'finish':
      return 'finish'
  }
}

/** 跟读控制里引导会点名的那几个按钮 */
export type GuideControl = 'prev' | 'repeat' | 'record' | 'continue' | 'next' | 'listen' | 'compare' | 'stop-review'

/**
 * 这一步**亮着**的按钮（外面套一圈墨色的环，横幅的小三角指着它）。没有就是 null：
 * 第一步里句子正在播的时候什么都不用按，等它停。
 */
export function guideTarget(step: GuideStep, s: GuideSnapshot): GuideControl | null {
  switch (step) {
    case 'listen':
      return s.playing || s.paused ? null : 'continue'
    case 'record':
    case 'stop':
      return 'record'
    case 'review':
    case 'reviewing':
      return 'compare'
    case 'speak':
      return 'continue'
    case 'finish':
      return null
  }
}

/**
 * 这一步**点得动**的按钮。其余的都锁着：引导期间只做引导说的那一件事，
 * 点别的会把状态带到引导认不出的地方（比如还没听完就跳到下一句）。
 */
export function guideUnlocked(step: GuideStep, s: GuideSnapshot): ReadonlySet<GuideControl> {
  switch (step) {
    case 'listen':
      return new Set(s.playing || s.paused ? [] : (['continue'] as const))
    case 'record':
    case 'stop':
      return new Set(['record'] as const)
    case 'review':
      return new Set(['compare', 'listen', 'record'] as const)
    case 'reviewing':
      return new Set(['compare', 'listen', 'record', 'stop-review'] as const)
    case 'speak':
      return new Set(['continue'] as const)
    case 'finish':
      return ALL_CONTROLS
  }
}

const ALL_CONTROLS: ReadonlySet<GuideControl> = new Set([
  'prev',
  'repeat',
  'record',
  'continue',
  'next',
  'listen',
  'compare',
  'stop-review',
])

/**
 * 每个按钮对应的快捷键（`KeyboardEvent.code`）。和 PlayPage 里的键位表是同一套。
 * R、C 是改键之前的老键位，按钮上不再标，但还管用——所以在这里也算同一个按钮：
 * 按钮锁着的时候，备用键一样过不去。
 */
const KEY_OF: Record<string, GuideControl> = {
  Space: 'continue',
  Enter: 'record',
  NumpadEnter: 'record',
  ArrowDown: 'repeat',
  KeyR: 'repeat',
  ArrowLeft: 'prev',
  ArrowRight: 'next',
  KeyL: 'listen',
  KeyO: 'compare',
  KeyC: 'compare',
}

/**
 * 这个键此刻放不放行。规则和按钮完全一致：按钮点得动，它的快捷键才管用——
 * 否则"按钮锁着、按一下键却过去了"。不在键位表里的键（比如 M 切换遮盖）引导期间一律不放。
 */
export function guideKeyAllowed(code: string, step: GuideStep, s: GuideSnapshot): boolean {
  if (step === 'finish') return true
  const control = KEY_OF[code]
  return control !== undefined && guideUnlocked(step, s).has(control)
}

export interface GuideCopy {
  /** 横幅左边的小标签，如「上手试一次 · 1 / 4」 */
  label: string
  title: string
  body: string
}

/** 横幅上的字（设计稿 Guide1～5、GuideNoMic，一字不改） */
export function guideCopy(step: GuideStep, mic: boolean): GuideCopy {
  const of = (n: number) => `上手试一次 · ${n} / ${mic ? 4 : 2}`
  switch (step) {
    case 'listen':
      return {
        label: of(1),
        title: '先听一句。点「播放这一句」，或者按 Space。',
        body: '播完会自动停下来等你。',
      }
    case 'record':
      return {
        label: of(2),
        title: '轮到你了。按 ↩ 开始录音，然后开口读。',
        body: '读得不像没关系，这一步就是为了听出差别。',
      }
    case 'stop':
      return {
        label: of(3),
        title: '读完了，再按一次 ↩ 结束录音。',
        body: '录音不会自己停，什么时候结束由你决定。',
      }
    case 'review':
    case 'reviewing':
      return {
        label: of(4),
        title: '按 O：先放原声，紧接着放你的录音。',
        body: '听听节奏和语调差在哪。不满意就按 ↩ 重录。',
      }
    case 'speak':
      return {
        label: of(2),
        title: '轮到你了。开口读一遍，读完按 Space 继续下一句。',
        body: '没有麦克风权限也能这样练，只是不能录音和回听。',
      }
    case 'finish':
      return {
        label: '上手试一次 · 完成',
        title: '就是这样：听一句，读一句，回放对比。',
        body: '遇到不认识的词，点一下它就能查词典。其余的按钮上都标了快捷键。',
      }
  }
}
