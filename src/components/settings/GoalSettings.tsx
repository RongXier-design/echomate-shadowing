import { STUDY_GOAL_OPTIONS_MIN } from '@shared/study-config'
import { useStudyStore } from '../../store/study'
import { SegGroup } from '../SegGroup'
import { Switch } from '../Switch'
import { SettingRow } from './SettingRow'

/**
 * 每日目标 + 达成时响不响（v2.2）。
 *
 * 目标在顶栏的「今日已练」浮层里也能改——同一份 `useStudyStore.goalMs`，两处都是它。
 * 放两处不是重复：浮层里那个是"今天想练多久"的当下决定，这里是"配一次就不碰"的人
 * 来设置页找它的地方。
 *
 * 提示音**默认关**。达成的反馈是进度环变绿；原来那条全宽横幅和默认就响的那一声都去掉了，
 * 想要声音的人在这里自己打开。
 */
export function GoalSettings() {
  const goalMs = useStudyStore((s) => s.goalMs)
  const goalError = useStudyStore((s) => s.goalError)
  const setGoal = useStudyStore((s) => s.setGoal)
  const beepOn = useStudyStore((s) => s.beepOn)
  const setBeep = useStudyStore((s) => s.setBeep)

  return (
    <>
      <SettingRow
        testId="goal-settings"
        title="每日目标"
        desc="开始跟读时自动计时，进度显示在顶栏的「今日」里。"
        attrs={{ 'data-goal-ms': goalMs }}
      >
        <SegGroup
          label="每日目标"
          value={goalMs}
          onPick={(ms) => void setGoal(ms)}
          options={[
            ...STUDY_GOAL_OPTIONS_MIN.map((min) => ({
              value: min * 60_000,
              label: `${min} 分钟`,
              testId: `daily-goal-${min}`,
            })),
            { value: 0, label: '不设', testId: 'daily-goal-none' },
          ]}
        />
        {goalError && (
          <p className="alert setting-wide" data-testid="daily-goal-error" role="alert">
            {goalError}
          </p>
        )}
      </SettingRow>

      <SettingRow
        testId="beep-settings"
        title="达成目标时响一声"
        titleId="study-beep-title"
        desc="默认关闭。进度环会变绿，不会弹出横幅。"
      >
        <Switch testId="study-beep" on={beepOn} labelledBy="study-beep-title" onToggle={() => void setBeep(!beepOn)} />
      </SettingRow>
    </>
  )
}
