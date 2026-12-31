/**
 * Schedules of one Group channel. At each time the service posts this person's own message there, which asks one of
 * their bots; the bot then answers like any other question. Local windows only: another member never sees a schedule.
 */
export type SchedulePlace = { groupId: string; channelId: string; memberId: string }
export type ScheduleTime = {
  /** 0 is Sunday. Ascending, at least one. */
  days: number[]
  /** "09:00", on the clock of `timeZone` (an IANA name). */
  time: string
  timeZone: string
}
export type ChannelSchedule = {
  id: string
  /** Changes with each edit, never with a run. */
  revision: string
  botId: string
  /** What the bot is asked, without its name in front. */
  text: string
  when: ScheduleTime
  paused: boolean
  /** Why Mousse paused it, when its owner did not. */
  pausedReason?: string
  nextAt?: string
  /** The last time it posted. */
  lastAt?: string
  /** That time the bot was not listening yet, so it may not have answered. */
  lastUnsure?: true
  /** The latest time it did not post, and why. Gone once it posts again. */
  skipped?: { at: string; reason: string }
}
export type ChannelScheduleChange = SchedulePlace & {
  account: string
  /** Stands for one new schedule: repeated after a lost answer, it makes no second one. */
  opId: string
  /** The schedule to change, as it was read. Absent for a new one. */
  change?: { id: string; revision: string }
  botId: string
  text: string
  when: ScheduleTime
}
/** The Group can't take this schedule now. The error's message says why, for the person. */
export const CHANNEL_SCHEDULE_REFUSED = 'schedule_refused'
export type ChannelScheduleCalls = {
  'groups.schedules.list': [SchedulePlace, { account: string; schedules: ChannelSchedule[] }]
  'groups.schedules.save': [ChannelScheduleChange, { id: string }]
  'groups.schedules.pause': [SchedulePlace & { account: string; id: string; paused: boolean }, Record<string, never>]
  'groups.schedules.remove': [SchedulePlace & { account: string; id: string }, Record<string, never>]
}
export const CHANNEL_SCHEDULE_METHODS = [
  'groups.schedules.list', 'groups.schedules.save', 'groups.schedules.pause', 'groups.schedules.remove'
] as const satisfies readonly (keyof ChannelScheduleCalls)[]
