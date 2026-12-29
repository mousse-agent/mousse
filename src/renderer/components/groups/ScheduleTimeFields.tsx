import { useMemo } from 'react'
import type { ScheduleTime } from '../../../shared/groupSchedules'
import { humanCron, WEEKDAY_NAMES } from '../../../shared/scheduleLabel'
import { viewerTimeZone } from '../automations/automationTime'
import { Select } from '../ui/Select'
import '../../styles/group-responders.css'

const DAYS = [
  { value: '0,1,2,3,4,5,6', label: 'Every day' },
  { value: '1,2,3,4,5', label: 'Weekdays' },
  ...[1, 2, 3, 4, 5, 6, 0].map((day) => ({ value: String(day), label: `Every ${WEEKDAY_NAMES[day]}` }))
]
/** With more choices than this, typing filters them. */
const FILTER_AFTER = 12

export const newScheduleTime = (): ScheduleTime => ({ days: [1, 2, 3, 4, 5], time: '09:00', timeZone: viewerTimeZone() })

/** A cleared time field has no time to save. */
export const wholeTime = ({ time }: ScheduleTime) => /^\d\d:\d\d$/.test(time)

/** "Weekdays at 9:00", with the zone when it is not this computer's. */
export function scheduleTimeText({ days, time, timeZone }: ScheduleTime): string {
  const [hour, minute] = time.split(':').map(Number)
  const text = humanCron(`${minute} ${hour} * * ${days.join(',')}`) ?? time
  return timeZone === viewerTimeZone() ? text : `${text} (${timeZone.replaceAll('_', ' ')})`
}

/** When a channel's schedule runs: the days, the time and whose clock it is on. */
export function ScheduleTimeFields({ value, onChange, disabled }: { value: ScheduleTime; onChange: (next: ScheduleTime) => void; disabled?: boolean }) {
  const { time, timeZone } = value
  const days = value.days.join(',')
  const zones = useMemo(
    () => [...new Set([viewerTimeZone(), timeZone, ...Intl.supportedValuesOf('timeZone')])].map((zone) => ({ value: zone, label: zone.replaceAll('_', ' ') })),
    [timeZone]
  )
  const choices = DAYS.some((one) => one.value === days)
    ? DAYS
    : [...DAYS, { value: days, label: value.days.map((day) => WEEKDAY_NAMES[day].slice(0, 3)).join(', ') }]
  return (
    <>
      <div className="group-schedule-when">
        <div className="group-responder-field">
          <span>Days</span>
          <Select ariaLabel="Days" disabled={disabled} value={days} options={choices} onChange={(next) => onChange({ ...value, days: next.split(',').map(Number) })} />
        </div>
        <label>
          Time
          <input type="time" aria-label="Time" value={time} disabled={disabled} onChange={(event) => onChange({ ...value, time: event.target.value })} />
        </label>
      </div>
      <div className="group-responder-field">
        <span>Time zone</span>
        <Select ariaLabel="Time zone" disabled={disabled} value={timeZone} options={zones} filterAfter={FILTER_AFTER} onChange={(zone) => onChange({ ...value, timeZone: zone })} />
      </div>
    </>
  )
}
