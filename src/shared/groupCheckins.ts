import type { ResponderModel } from './groupResponders'
import type { ScheduleTime } from './groupSchedules'
import type { SetupKey } from './groupSetup'

/**
 * The repeated posts of a Group setup (`GroupSetupPlan.sections.checkins`). Each becomes a channel schedule of the owner,
 * exactly as one made in the channel's info, and is seen, changed, paused and deleted there.
 */
export type SetupCheckin = {
  key: SetupKey
  /** A bot of the plan. It is asked in the channel it answers in. */
  bot: SetupKey
  text: string
  when: ScheduleTime
}
export type SetupRollup = {
  key: SetupKey
  /** The channels summed up, and the one that gets the summary. */
  from: SetupKey[]
  to: SetupKey
  /** Reads those channels' messages, on the owner's account. */
  model: ResponderModel
  when: ScheduleTime
}
