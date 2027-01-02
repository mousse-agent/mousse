/** A bot in the one channel it answers in. */
export type HandoffSeat = { botId: string; channelId: string }
/** Work that one bot may give to a bot in another channel of the same Group. The owner agreed to each on a setup's card. */
export type HandoffRoute = { from: HandoffSeat; to: HandoffSeat }
export type KeptHandoffRoute = HandoffRoute & { id: string }

/** Work that waits for the owner's yes. `digest` covers its words, both bots and the permission check it was asked under. */
export type HandoffRequest = HandoffRoute & { id: string; digest: string; text: string; askedAt: number }

/** For a local window alone. No bot, agent or other device reaches these. */
export type GroupHandoffCalls = {
  /** `unreadable`: something is kept that can't be opened now. Nothing crosses then. */
  'groups.handoffs.read': [{ groupId: string }, { account?: string; routes: KeptHandoffRoute[]; requests: HandoffRequest[]; unreadable?: true }]
  /** One yes sends this work once, after everything is checked again. It needs the system's own check; a no does not. */
  'groups.handoffs.answer': [{ groupId: string; account: string; id: string; digest: string; allow: boolean }, Record<string, never>]
  /** Takes one route away, with the work under way on it. Without `id`: all of it, only while it can't be read. */
  'groups.handoffs.remove': [{ groupId: string; account: string; id?: string }, Record<string, never>]
}
export const GROUP_HANDOFF_METHODS = [
  'groups.handoffs.read', 'groups.handoffs.answer', 'groups.handoffs.remove'
] as const satisfies readonly (keyof GroupHandoffCalls)[]
