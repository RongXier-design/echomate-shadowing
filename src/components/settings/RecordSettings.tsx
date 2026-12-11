import { useEffect, useState } from 'react'
import {
  formatBytes,
  isRecordFull,
  RECORD_MAX_BYTES_LABEL,
  RECORD_MAX_BYTES_OPTIONS,
} from '@shared/record-config'
import { usePlayerStore } from '../../store/player'
import { useRecordingStore } from '../../store/recording'
import { SegGroup } from '../SegGroup'
import { SettingRow } from './SettingRow'

/**
 * 录音最多占用（v2-M4 §6.5 / §6.7；v2.2 改成设置页的一行）。
 *
 * 原来这一组最上面有个「开启跟读录音」开关，v2.2 取消了：录音改成跟读时由用户
 * 手动开始和结束，不再有"开着就每句都录"这个全局状态。留下的是占用、上限和清理。
 *
 * ## 隐私（§6.5，必须做）
 *
 * 麦克风授权文案里对用户的承诺是"录音只在本机处理"。录音会落盘，所以这一行
 * **必须**说清存在哪、会不会上传、怎么删——和 electron-builder.yml 的
 * NSMicrophoneUsageDescription 是一对，改一处要看另一处。
 *
 * ## 占用和「清理全部录音」始终显示
 *
 * §6.7：和上限无关。之前录的还在盘上——这时候最需要的恰恰是
 * "看见它占了多少、能一键删掉"。
 */
export function RecordSettings() {
  const record = usePlayerStore((s) => s.record)
  const loadShadowConfig = usePlayerStore((s) => s.loadShadowConfig)
  const setRecordMaxBytes = usePlayerStore((s) => s.setRecordMaxBytes)

  const usage = useRecordingStore((s) => s.usage)
  const clearAll = useRecordingStore((s) => s.clearAll)

  const [busy, setBusy] = useState(false)
  /** 删除不可恢复，所以先确认一次（沿用视频库那套 app 内弹层的做法，§6.7）*/
  const [confirming, setConfirming] = useState(false)

  /**
   * 到顶了没有（§6.7）。和主进程判拒、和提示条用的是**同一个** `isRecordFull`。
   * 这一行自己算一套的话，设置页说"还有空间"而每一句都在被拒。
   */
  const full = isRecordFull(usage)

  // 只读、不写：上限和占用一起读回来（占用由 loadShadowConfig 顺带读）。
  // 设置页一打开就往库里写的话，"用户从没碰过"和"用户选了默认值"就分不出来了
  useEffect(() => {
    void loadShadowConfig()
  }, [loadShadowConfig])

  const remove = async () => {
    setBusy(true)
    try {
      await clearAll()
    } finally {
      setBusy(false)
      setConfirming(false)
    }
  }

  return (
    <SettingRow
      testId="record-settings"
      title="录音最多占用"
      desc={
        <>
          {/*
            ⚠️ 整句中文不许跨行写：JSX 里**文本节点中间**的换行会渲染成一个半角空格，
            而 toContainText 会归一化空白、断言抓不到——改这几句之后要截图自己看。

            只有这一句（Settings.dc.html）。「录音只存在这台电脑上、不会上传」那句承诺
            设计稿放在首次启动的麦克风那一屏（Onb2），系统的麦克风授权框里也有。
          */}
          录音由你在跟读时按 ↩ 开始和结束。已用 <span data-testid="record-usage">{formatBytes(usage.bytes)}</span>，满了会提醒你清理。
        </>
      }
      attrs={{
        'data-max-bytes': record.maxBytes,
        'data-used-bytes': usage.bytes,
        'data-count': usage.count,
        /* 到顶了没有（§6.7）。"现在到底还录不录"是这一行最要紧的事实，而它不是哪个控件的状态 */
        'data-full': full,
      }}
    >
      <SegGroup
        label="录音最多占用"
        testId="record-max-options"
        value={record.maxBytes}
        onPick={(bytes) => void setRecordMaxBytes(bytes)}
        options={RECORD_MAX_BYTES_OPTIONS.map((bytes) => ({
          value: bytes as number,
          label: RECORD_MAX_BYTES_LABEL[bytes],
          testId: `record-max-${bytes}`,
        }))}
      />
      {/*
        ⚠️ 文案**不能说"删哪些由你决定"**（2026-10-16 Xixi 指出）：清理只有"全部删掉"
        这一条路。没东西可删时按钮禁用——点一个什么都不会发生的按钮、再弹一个确认框，更糟。
      */}
      <button
        type="button"
        className="text-btn"
        data-testid="record-clear"
        disabled={busy || usage.count === 0}
        onClick={() => setConfirming(true)}
      >
        清理全部录音
      </button>

      {/*
        到顶了就在这一行里**也**说一句（§6.7：停止保存期间要一直看得见）。
        页面顶上那条提示条是可以被关掉的，而用户来设置页，多半正是因为"怎么不录了"。
      */}
      {full && (
        <p className="alert setting-wide" data-testid="record-full-hint" role="status">
          已达上限，<strong>新录音不会再保存</strong>。清理全部录音就能继续录，或者把上限调大一档。
        </p>
      )}

      {confirming && (
        <div className="confirm inline setting-wide" data-testid="record-confirm" role="dialog" aria-modal="true">
          <p data-testid="record-confirm-text">
            删除全部 {usage.count} 句录音（{formatBytes(usage.bytes)}）？<strong>删掉就找不回来了。</strong>
          </p>
          <span className="setting-actions">
            <button
              type="button"
              className="badge"
              data-testid="record-confirm-cancel"
              onClick={() => setConfirming(false)}
            >
              取消
            </button>
            <button
              type="button"
              className="badge danger"
              data-testid="record-confirm-ok"
              disabled={busy}
              onClick={() => void remove()}
            >
              删除
            </button>
          </span>
        </div>
      )}
    </SettingRow>
  )
}
