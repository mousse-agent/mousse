import { isId } from '../../net/ids'
import type { BotLook } from './look'

/**
 * Which of the owner's devices can reach a personal bot (`docs/bots.md`, Which devices reach a bot). It is kept with the
 * bot on its home computer and set there: on New bot, in the bot's About or for one device at a time
 * (`bots.forDevice.set`), from this computer's own window. It starts at the bot's own computer: a new bot reaches no
 * other device until the owner says so. A bot on every device also reaches the ones linked later; any other bot reaches
 * none of those. A bot made from another device also reaches that device (`home_and_maker`). A device that is left out
 * finds no such bot: it is in none of its lists, and every call about it answers as for a bot that is not there.
 */

/**
 * This computer alone (the default), every device of the owner's (those linked later too) but the ones in `except`, or
 * the devices picked. Devices are named by their Net node id; this computer always reaches the bot.
 */
export type BotDeviceAccess =
  | { mode: 'this_computer' }
  | { mode: 'every_device'; except?: string[] }
  | { mode: 'chosen'; nodes: string[] }

export type BotDeviceAccessMode = BotDeviceAccess['mode']

/**
 * Every device, as a bot reached before the lists were explicit: what an older file says ("All my devices", or a bot
 * with no choice stored). It is read only until the one-time snapshot turns it into the devices linked at that moment
 * (`BotDeviceAccessStore.snapshot`), and never written again. Not `every_device`, which also means devices linked later.
 */
export type LegacyEveryDevice = { mode: 'all' }
/** A choice as the store reads it: before the snapshot, an older file's every device too. */
export type StoredBotDeviceAccess = BotDeviceAccess | LegacyEveryDevice

/** What a bot that has no choice stored reaches: this computer alone. */
export const DEFAULT_BOT_DEVICE_ACCESS: BotDeviceAccess = Object.freeze({ mode: 'this_computer' }) as BotDeviceAccess
/** What a choice that can't be read means: this computer alone, so no device reaches the bot by mistake. */
export const UNREADABLE_BOT_DEVICE_ACCESS: BotDeviceAccess = Object.freeze({ mode: 'this_computer' }) as BotDeviceAccess

/**
 * What New bot sends (`bots.create`'s `access`): a device choice. `{ mode: 'all' }`, which an app from before the lists
 * sends for its Everywhere, is taken as this computer alone (`newBotAccessOf`).
 */
export type NewBotAccess = BotDeviceAccess | LegacyEveryDevice

/** Whether `value` is a choice New bot may send. */
export function isNewBotAccess(value: unknown): value is NewBotAccess {
  if (!!value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 1 && (value as { mode?: unknown }).mode === 'all') return true
  return botDeviceAccessProblem(value) === undefined
}

/** The choice a new bot is saved with: an older app's Everywhere is this computer alone, as every new bot starts. */
export function newBotAccessOf(access: NewBotAccess): BotDeviceAccess {
  return access.mode === 'all' ? { mode: 'this_computer' } : copyOfAccess(access)
}

/** Fails to compile where a device choice's mode is not handled. */
export function unknownAccessMode(access: never): never {
  throw new Error(`Unknown device choice: ${JSON.stringify(access)}`)
}

/** The devices a choice names: those picked, or those left out of every device. */
export function devicesNamed(access: BotDeviceAccess): readonly string[] {
  switch (access.mode) {
    case 'this_computer': return []
    case 'every_device': return access.except ?? []
    case 'chosen': return access.nodes
    default: return unknownAccessMode(access)
  }
}

/** The choice with the devices it names changed; an empty `except` is left out. */
export function withDevicesNamed(access: BotDeviceAccess, change: (nodes: readonly string[]) => string[]): BotDeviceAccess {
  switch (access.mode) {
    case 'this_computer': return { mode: 'this_computer' }
    case 'every_device': {
      const except = change(access.except ?? [])
      return { mode: 'every_device', ...(except.length ? { except } : {}) }
    }
    case 'chosen': return { mode: 'chosen', nodes: change(access.nodes) }
    default: return unknownAccessMode(access)
  }
}

/** A copy of a choice. */
export const copyOfAccess = (access: BotDeviceAccess): BotDeviceAccess => withDevicesNamed(access, (nodes) => [...nodes])

/** The choice with `node` let in (`on`) or left out; every other device keeps what it had. */
export function accessWithDevice(access: BotDeviceAccess, node: string, on: boolean): BotDeviceAccess {
  const without = (nodes: readonly string[]): string[] => nodes.filter((other) => other !== node)
  switch (access.mode) {
    case 'this_computer': return on ? { mode: 'chosen', nodes: [node] } : { mode: 'this_computer' }
    case 'every_device': return withDevicesNamed(access, (except) => (on ? without(except) : [...without(except), node]))
    case 'chosen': {
      const nodes = on ? [...without(access.nodes), node] : without(access.nodes)
      return nodes.length ? { mode: 'chosen', nodes } : { mode: 'this_computer' }
    }
    default: return unknownAccessMode(access)
  }
}

/**
 * What a device that makes a bot on another computer may ask for (`bots.create`'s `reach` there). Either way the bot
 * reaches its home computer and the device that made it (`home_and_maker`): `all`, which a phone from before the lists
 * sends, is taken as `home_and_maker`. Changing it later stays on the home computer.
 */
export const REMOTE_BOT_REACH = ['all', 'home_and_maker'] as const
export type RemoteBotReach = (typeof REMOTE_BOT_REACH)[number]

/** Most devices one bot's list holds. */
export const MAX_BOT_DEVICES = 64
/** Most devices a save says it was shown: more than one list holds, as a view lists every device there is. */
export const MAX_LISTED_DEVICES = 1024

/**
 * Why another device's device choice was refused by the bot's computer before anything ran there. Only the reason
 * crosses the wire; the device that sent it says it in these words.
 */
export const BOT_DEVICES_REFUSALS = {
  bot_devices_unknown: 'One of those devices is no longer on your account.',
  bot_devices_unread: "Your devices can't be checked right now. Try again in a moment.",
  bot_devices_too_many: `Chosen devices are up to ${MAX_BOT_DEVICES}, this device included.`
} as const
export type BotDevicesRefusal = keyof typeof BOT_DEVICES_REFUSALS

/** Why `value` is not a device choice, or undefined when it is one. */
export function botDeviceAccessProblem(value: unknown, validDevice: (node: unknown) => boolean = (node) => isId('node', node)): string | undefined {
  const modes = 'A device choice is this_computer, every_device or chosen.'
  if (!value || typeof value !== 'object' || Array.isArray(value)) return modes
  const access = value as { mode?: unknown; nodes?: unknown; except?: unknown }
  const keys = Object.keys(access)
  if (access.mode === 'this_computer')
    return keys.every((key) => key === 'mode') ? undefined : 'Only chosen takes a list of devices.'
  if (access.mode !== 'chosen' && access.mode !== 'every_device') return modes
  const list = access.mode === 'chosen' ? 'nodes' : 'except'
  if (!keys.every((key) => key === 'mode' || key === list)) return 'A device choice is a mode and its devices.'
  if (list === 'except' && access.except === undefined) return undefined
  const nodes = access[list]
  if (!Array.isArray(nodes) || nodes.length > MAX_BOT_DEVICES || new Set(nodes).size !== nodes.length || nodes.some((node) => !validDevice(node)))
    return `Chosen devices are up to ${MAX_BOT_DEVICES} distinct device ids.`
  return undefined
}

/** Why `value` is not the devices a view listed (`bots.devices.set`'s `listed`), or undefined when it is. */
export function listedDevicesProblem(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.length > MAX_LISTED_DEVICES || new Set(value).size !== value.length || value.some((node) => !isId('node', node)))
    return `The devices listed are up to ${MAX_LISTED_DEVICES} distinct device ids.`
  return undefined
}

/**
 * The devices a save says its owner was shown (`BotDeviceAccessStore.set`). A save that doesn't say was shown none, as far
 * as the devices left out of every device go: they stay left out. Its picks are taken as they are.
 */
export function devicesShown(access: BotDeviceAccess, listed: readonly string[] | undefined): ReadonlySet<string> | undefined {
  return listed || access.mode === 'every_device' ? new Set(listed) : undefined
}

/** Whether `node`, one of the owner's other devices, may reach a bot with this choice (the device's own switch aside). */
export function botDeviceAllowed(access: StoredBotDeviceAccess, node: string): boolean {
  switch (access.mode) {
    case 'all': return true
    case 'this_computer': return false
    case 'every_device': return !access.except?.includes(node)
    case 'chosen': return access.nodes.includes(node)
    default: return unknownAccessMode(access)
  }
}

/** One of the owner's other devices, as About's Devices row lists it. */
export interface BotDeviceChoice {
  node: string
  name: string
  kind: 'computer' | 'phone' | 'unknown'
  /** Its bot level on this computer (Settings, Devices) is Off: it reaches no bot here, whatever is picked. */
  botsOff?: true
  /**
   * The device that asked, from another computer: the bot always reaches it (a choice it sends keeps it), so its window
   * shows it as "This computer", locked on.
   */
  caller?: true
}

/**
 * The bot's choice and the devices it can name. `unreadable`: the stored choice could not be read, so it stands at this
 * computer alone until the owner picks again. Devices removed from the account are left out of the ones `access` names.
 */
export interface BotDevicesView {
  access: BotDeviceAccess
  devices: BotDeviceChoice[]
  unreadable?: true
  /**
   * Whether the bot takes messages your bots on other computers offer while you chat with them from here, each of which
   * you send yourself (issue #2490, `bots.devices.offers`). Make private turns it off. Absent from an older service, and
   * from another computer: it is set on the bot's own computer alone.
   */
  offers?: boolean
}

/**
 * The methods of About's Devices row. This computer's own window and command line call them locally, refused for a call
 * that came through Bridge; another device calls them only as its remote rows at Full bot access (`REMOTE_BOT_METHODS`),
 * where the calling device is always kept among the devices that reach the bot.
 */
export const BOT_DEVICE_METHODS = ['bots.devices.get', 'bots.devices.set'] as const
export type BotDeviceMethod = (typeof BOT_DEVICE_METHODS)[number]
/**
 * About's switch for offered messages (`BotDevicesView.offers`): this computer's window and command line only, as
 * Devices', and never another device's, at any bot access (it has no remote row).
 */
export const BOT_OFFERS_SWITCH_METHOD = 'bots.devices.offers' as const
/**
 * One device's list of bots, read and set whole: this computer's window and command line only, as Devices', and never
 * another device's, at any bot access (they have no remote row).
 */
export const BOTS_FOR_DEVICE_METHODS = ['bots.forDevice.get', 'bots.forDevice.set'] as const
export type BotsForDeviceMethod = (typeof BOTS_FOR_DEVICE_METHODS)[number]
/** Every method about which devices reach a bot that this computer registers. */
export type BotDeviceLocalMethod = BotDeviceMethod | typeof BOT_OFFERS_SWITCH_METHOD | BotsForDeviceMethod

/** One bot in a device's list, in the Bots list's order. */
export interface BotForDevice {
  botId: string
  name: string
  look: BotLook
  /** The device can use it now: its bot level here is not Off, and the bot's Devices include it. */
  on: boolean
  /** The bot is on every device of the owner's; with `on` false, this device was taken out or its bot level is Off. */
  every?: true
}
export interface BotsForDeviceView {
  bots: BotForDevice[]
}

export interface BotDeviceApi {
  'bots.devices.get': { params: { botId: string }; result: BotDevicesView }
  /**
   * `listed`: the devices of the view the choice was made in. The save changes nothing of a device that was not among
   * them, so one that could not be listed then is neither let in nor dropped by it.
   */
  'bots.devices.set': { params: { botId: string; access: BotDeviceAccess; listed?: string[] }; result: BotDevicesView }
  /** Opens or closes the bot to offered messages (`BotDevicesView.offers`): this computer's window and command line only. */
  'bots.devices.offers': { params: { botId: string; open: boolean }; result: BotDevicesView }
  'bots.forDevice.get': { params: { node: string }; result: BotsForDeviceView }
  /**
   * Exactly `botIds` are on for the device from here on. With at least one, a device whose bot level is Off goes to Use
   * in the same step; with none, its level stays as it is.
   */
  'bots.forDevice.set': { params: { node: string; botIds: string[] }; result: BotsForDeviceView }
}

/** About's Devices row: what a device that is left out sees (its tooltip). */
export const BOT_DEVICES_TIP = 'A device that is left out sees nothing of this bot: it is not in its list, and its chat, memory, cards and notifications never reach it.'

/** The words a thread a bot started shows on a device that can't reach that bot ("Started by a bot"). */
export const HIDDEN_BOT_NAME = 'a bot'
