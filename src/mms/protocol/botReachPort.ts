/**
 * Who sees which personal bot of this computer on another one: whoever has Full here, but for a private bot, which nobody
 * sees there (`docs/bots.md`). Bridge installs it on the profile's services; everything that shows a bot to another device
 * asks it.
 */
export interface BotReachPort {
  /** Whether `node` sees `botId`: its person has Full here, and the bot isn't private. */
  canReach(botId: string, node: string): boolean
  /**
   * The same of work `node` gave the bot before, asked as it goes on: the device is still on the account too, where the
   * account's devices can be read.
   */
  stillReaches(botId: string, node: string): boolean
  isPhone?(node: string): boolean
  /**
   * Whether `node` is a phone by its enrollment, not by what it says of itself: a phone the account's authority enrolled
   * as one (`NetService.recordedNodeKind`, from the invite it issued, a phone's pairing or the owner's own
   * statement), or a phone paired with this computer that is mine. A computer that proved itself as one never becomes a phone. A
   * phone carries only its person, so it answers what only a person answers.
   */
  enrolledPhone?(node: string): boolean
  /**
   * Which bots `reader` may not see named (any, for a reader that is not known), or undefined when none is held back,
   * so a large result needs no looking at. For one result made now, never kept.
   */
  hiddenFor(reader?: string): ((botId: string) => boolean) | undefined
  /** Called after a bot is made private or shown again, somebody's access or the devices on the account change, and for nothing else. */
  onChange(listener: () => void): () => void
}
