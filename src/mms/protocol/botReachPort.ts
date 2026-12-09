import type { BotDeviceChoice } from '../../shared/bots/personal/deviceAccess'
import type { BotLevel } from '../../shared/net/local'
import type { PermissionMode } from '../../shared/permissionMode'

/**
 * Which of the owner's other devices reach which personal bot on this computer, and what they may do with it
 * (`docs/bots.md`, Bot access per device): the device's bot level (Settings, Devices) and the bot's Devices choice
 * (About), both kept and read here. Bridge installs it on the profile's services; everything that shows a bot to
 * another device asks it.
 */
export interface BotReachPort {
  /** Whether `node` may reach `botId`: its bot level here is not Off, and the bot's choice includes it. */
  canReach(botId: string, node: string): boolean
  /** The device's bot level here (Settings, Devices); `off` when it can't be read. */
  level(node: string): BotLevel
  isPhone?(node: string): boolean
  /**
   * Whether `node` is a phone by its enrollment, not by what it says of itself: a phone the account's authority enrolled
   * as one (`NetService.recordedNodeKind`, from the invite it issued, a Mousse ID phone's request or the owner's own
   * statement), or a phone paired with this computer whose bot access the owner answered as a phone's
   * (`netEngine.phoneBots.set`). A phone carries only its person, so it answers what only a person answers.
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
   * Whether every device of the account reaches `botId`: what a stream every device may read (the phones' shared lists,
   * a thread's shared display stream) may say about it.
   */
  everyone(botId: string): boolean
  /**
   * Which bots `reader` may not see named (with no reader, what a stream every device may read may not name), or
   * undefined when none is held back, so a large result needs no looking at.
   */
  hiddenFor(reader?: string): ((botId: string) => boolean) | undefined
  /** The owner's other devices on the account, named as Devices names them, for About's Devices row. */
  devices(): Promise<BotDeviceChoice[]>
  /** Called after a bot's choice, a device's bot level or the devices on the account change. */
  onChange(listener: () => void): () => void
  /**
   * The most this computer lets `node` run a turn in now (Settings, Devices), for a bot turn held to that device; null
   * once the device no longer reaches `botId`: it left the account, is blocked here, its bot level is Off, or the bot's
   * Devices leave it out. When the account's devices can't be read, only the settings here decide.
   */
  turnLimit?(botId: string, node: string): PermissionMode | null
}
