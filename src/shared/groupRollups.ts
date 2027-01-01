import type { ResponderModel, ResponderPlace } from './groupResponders'
import type { ChannelSchedule, ChannelScheduleChange, SchedulePlace } from './groupSchedules'

/** Summarize one channel's recent messages for the person who asks, with a model of this computer. */
export type RollupRequest = ResponderPlace & ResponderModel & { account: string }
/** `through` is the newest message read. `partial`: older messages were left out. */
export type Rollup =
  | { text: string; through: string; messages: number; partial?: true }
  | { nothing: true; through: string }
/** How many channels one schedule may sum up. */
export const ROLLUP_SOURCES = 16
/**
 * A channel schedule that posts a rollup, as its owner's message, instead of asking a bot. `from`: it sums up these other
 * channels of the Group, never its own, and only while everyone who reads this channel may read each of them.
 */
type RollupOf = ResponderModel & { from?: string[] }
export type RollupSchedule = Omit<ChannelSchedule, 'botId' | 'text'> & RollupOf
export type RollupScheduleChange = Omit<ChannelScheduleChange, 'botId' | 'text'> & RollupOf
export type RollupCalls = {
  'groups.rollups.create': [RollupRequest, Rollup]
  /** Paused and deleted by ID with `groups.schedules.pause` and `groups.schedules.remove`. */
  'groups.rollups.schedules': [SchedulePlace, { account: string; schedules: RollupSchedule[]; /** Summaries of other channels can be posted here now. */ others?: true }]
  'groups.rollups.schedule': [RollupScheduleChange, { id: string }]
}
export const ROLLUP_CREATE = 'groups.rollups.create' satisfies keyof RollupCalls
export const ROLLUP_METHODS = [
  ROLLUP_CREATE, 'groups.rollups.schedules', 'groups.rollups.schedule'
] as const satisfies readonly (keyof RollupCalls)[]
/** Reading the pages and the model's answer, together. */
export const ROLLUP_TIMEOUT_MS = 180_000
