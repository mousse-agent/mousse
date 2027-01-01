/**
 * The personal bot that made a Group for its owner (`GroupCreators`). Inside that Group it has its owner's say over what
 * is read, who gets work and what is told where. The owner stays above it: they gave this on the setup's card, and end it
 * whenever they want. No other bot has any of it, and it reaches nothing outside the Group.
 */
export type GroupCreatorShown = {
  account: string
  /** Absent: no bot has it, or it was ended. */
  /**
   * What its owner's yes covered besides proposing changes: `reads`, every channel they can read; `work`, giving work to their
   * bots in other channels. Absent: it did not.
   */
  creator?: { botId: string; since: number; reads?: true; work?: true }
  /** Bots can read other channels here now. */
  reading?: true
  /** Bots can give work to other channels here now. */
  working?: true
  /** What is kept can't be read now. Nobody has it then. */
  unreadable?: true
}
export type GroupCreatorCalls = {
  'groups.creator.read': [{ groupId: string }, GroupCreatorShown]
  /** Takes it away, also offline. `botId`: the one that was shown. */
  'groups.creator.end': [{ groupId: string; account: string; botId?: string }, Record<string, never>]
}
export const GROUP_CREATOR_METHODS = ['groups.creator.read', 'groups.creator.end'] as const satisfies readonly (keyof GroupCreatorCalls)[]
