import type { ResponderModel, ResponderPlace } from './groupResponders'

/** Summarize one channel's recent messages for the person who asks, with a model of this computer. */
export type RollupRequest = ResponderPlace & ResponderModel & { account: string }
/** `through` is the newest message read. `partial`: older messages were left out. */
export type Rollup =
  | { text: string; through: string; messages: number; partial?: true }
  | { nothing: true; through: string }
export type RollupCalls = {
  'groups.rollups.create': [RollupRequest, Rollup]
}
export const ROLLUP_CREATE = 'groups.rollups.create' satisfies keyof RollupCalls
/** Reading the pages and the model's answer, together. */
export const ROLLUP_TIMEOUT_MS = 180_000
