import type { BotLevel } from '../../shared/net/local'
import type { PermissionMode } from '../../shared/permissionMode'

/**
 * Who sees which personal bot of this computer on another one: whoever has Full here, but for a private bot, which nobody
 * sees there (`docs/bots.md`). Bridge installs it on the profile's services; everything that shows a bot to another device
 * asks it.
 */
export interface BotReachPort {
  /** Whether `node` sees `botId`: its person has Full here, and the bot isn't private. */
  canReach(botId: string, node: string): boolean
  /** What the device's access here lets it do with the bots it reaches; `off` when blocked, or when it can't be read. */
  level(node: string): BotLevel
  isPhone?(node: string): boolean
  /**
   * Whether `node` is a phone by its enrollment, not by what it says of itself: a phone the account's authority enrolled
   * as one (`NetService.recordedNodeKind`, from the invite it issued, a phone's pairing or the owner's own
   * statement), or a phone paired with this computer that is mine. A computer that proved itself as one never becomes a phone. A
   * phone carries only its person, so it answers what only a person answers.
   */
  enrolledPhone?(node: string): boolean
  /**
   * The level the gate here lets the device through now: its bot level, lowered where its grant lacks read (Off) or
   * write (Use), as `bridge.access.mine` answers it. Checked for the caller that last opened the device's bots feed;
   * undefined before one has, or when it can't be checked. What the feed tells the device's window; every call is
   * still checked as it arrives.
   */
  grant?(node: string): BotLevel | undefined
  /**
   * Which bots `reader` may not see named (any, for a reader that is not known), or undefined when none is held back,
   * so a large result needs no looking at. For one result made now, never kept.
   */
  hiddenFor(reader?: string): ((botId: string) => boolean) | undefined
  /** Called after a bot is made private or shown again, a device's access or the devices on the account change, and for nothing else. */
  onChange(listener: () => void): () => void
  /**
   * The most this computer lets `node` run a turn in now (Settings, Devices), for a bot turn held to that device; null
   * once the device no longer reaches `botId`: it left the account, is blocked here, or the
   * bot is private. When the account's devices can't be read, only the settings here decide.
   */
  turnLimit?(botId: string, node: string): PermissionMode | null
}
