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
  /**
   * Whether `node` may reach `botId`: its bot level here is not Off, and the bot's choice includes it. A bot on every
   * device includes only devices known now to be the owner's.
   */
  canReach(botId: string, node: string): boolean
  /** The device's bot level here (Settings, Devices); `off` when it can't be read. */
  level(node: string): BotLevel
  isPhone?(node: string): boolean
  /**
   * Whether `node` is a phone by its enrollment, not by what it says of itself: a phone the account's authority enrolled
   * as one (`NetService.recordedNodeKind`, from the invite it issued, a phone's pairing or the owner's own
   * statement), or a phone paired with this computer whose bots the owner picked as a phone's (`bots.forDevice.set`). A
   * phone carries only its person, so it answers what only a person answers.
   */
  enrolledPhone?(node: string): boolean
  /** Whether the device `node` is a pairing of reaches `botId` over any pairing with it (`canReach`). */
  deviceReaches?(botId: string, node: string): boolean
  /** Whether every pairing with the device is blocked here, so no bot can be turned on for it. */
  deviceBlocked?(node: string): boolean
  /**
   * The owner picked the device's bots (`bots.forDevice.set`), their lists already written. `any`: at least one, so each
   * pairing with it whose bot level is Off goes to Use.
   */
  botsPicked?(node: string, any: boolean): void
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
   * undefined when none is held back, so a large result needs no looking at. For one result made now, never kept.
   */
  hiddenFor(reader?: string): ((botId: string) => boolean) | undefined
  /**
   * The owner's other devices on the account, named as Devices names them, for About's Devices row: one entry for each
   * device however many pairings it has, `prefer` where that is one of them.
   */
  devices(prefer?: string): Promise<BotDeviceChoice[]>
  /** Called after a bot's choice, a device's bot level or the devices on the account change. */
  onChange(listener: () => void): () => void
  /**
   * The most this computer lets `node` run a turn in now (Settings, Devices), for a bot turn held to that device; null
   * once the device no longer reaches `botId`: it left the account, is blocked here, its bot level is Off, or the bot's
   * Devices leave it out. When the account's devices can't be read, only the settings here decide, and a bot on every
   * device gives null too: nothing here says the device is one of the owner's.
   */
  turnLimit?(botId: string, node: string): PermissionMode | null
}
