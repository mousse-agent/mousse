import type { SetupKey } from './groupSetup'

/** Somebody named on the owner's card: the ID counts, and the name must still be theirs when it is done. */
export type AccessPerson = { memberId: string; name: string }
/** Lets people open one channel of an existing Group. It never takes anybody out. */
export type SetupChannelPeople = AccessPerson & { channel: SetupKey }
/**
 * Lets one bot of the plan read other channels than its own. What it reads there can be in its answers, which everyone in
 * its own channel reads: each of them reads the other channel too, or is in `also`.
 */
export type SetupChannelReads = { bot: SetupKey; own: SetupKey; channels: SetupKey[]; also: AccessPerson[] }
/** `everyChannel`: the bot that made the Group, and proposes this, reads all its owner can (`GroupCreators`). */
export type SetupAccess = { people: SetupChannelPeople[]; reads: SetupChannelReads[]; everyChannel?: true }

/** One channel a bot may read. `also`: who may learn of it through the bot without reading it themselves. */
export type ChannelRead = { channelId: string; also: string[] }
/** What the owner approved for one bot. `channelId` is its own channel, where it answers. */
export type BotReads = { botId: string; channelId: string; reads: ChannelRead[] }

/** For a local window alone: a bot, an agent's thread and another device can neither see nor change these. */
export type GroupAccessCalls = {
  'groups.access.list': [{ groupId: string }, { account: string; bots: BotReads[]; /** Bots can read other channels here now. Absent: what was approved does nothing yet. */ reading?: true }]
  /** Ends one read at once, also while the Group can't be reached. Only a new card gives it again. */
  'groups.access.revoke': [{ groupId: string; account: string; botId: string; channelId: string }, Record<string, never>]
}
export const GROUP_ACCESS_METHODS = [
  'groups.access.list', 'groups.access.revoke'
] as const satisfies readonly (keyof GroupAccessCalls)[]
