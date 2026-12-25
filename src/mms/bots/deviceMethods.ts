import { localBotMethod, localBotMethods } from '../../shared/bots/personal/methodTable'
import { isId } from '../../shared/net/ids'
import {
  botDeviceAccessProblem,
  devicesNamed,
  devicesShown,
  listedDevicesProblem,
  withDevicesNamed,
  type BotDeviceAccess,
  type BotDeviceChoice,
  type BotDeviceLocalMethod,
  type BotDevicesView,
  type BotsForDeviceView
} from '../../shared/bots/personal/deviceAccess'
import type { BotSummary } from '../../shared/bots/personal/chat'
import type { MmsProfileServices } from '../MmsProfileServices'
import type { BotReachPort } from '../protocol/botReachPort'
import { DomainHandlerRegistry, DomainRpcError, domainObject } from '../protocol/domainRegistry'
import { assertLocalCaller } from './localCallers'
import { BotDefinitionError, isBotId } from './definitions/BotDefinitionStore'
import type { BotDeviceAccessStore } from './definitions/BotDeviceAccessStore'
import type { BotOfferAccessStore } from './definitions/BotOfferAccessStore'
import { BOT_METHODS } from '../../shared/bots/personal/methodTable'

/** What About's Devices row reads and changes, for one profile. */
export interface BotDevicesSource {
  /** Throws `bot_not_found` for a bot this profile does not have (or deleted). */
  assertBot(botId: string): void
  store: Pick<BotDeviceAccessStore, 'get' | 'set'>
  /** Which bots take offered messages (`BotDevicesView.offers`). Absent: the view says nothing of them. */
  offers?: Pick<BotOfferAccessStore, 'open' | 'set'>
  /**
   * The owner's other devices on the account, or undefined while Bridge is off (nothing to pick from). One entry for each
   * device, `prefer` where that is one of its pairings.
   */
  devices(prefer?: string): Promise<BotDeviceChoice[] | undefined>
  /** After a change: the Bots list reads the bot again (its lock). */
  changed?(botId: string): void
}

/** What one device's list of bots reads and changes (`bots.forDevice.*`), for one profile. */
export interface BotsForDeviceSource extends Pick<BotDevicesSource, 'devices' | 'changed'> {
  /** Every bot here, in the Bots list's order. */
  bots(): Array<Pick<BotSummary, 'id' | 'name' | 'look'>>
  access: Pick<BotDeviceAccessStore, 'get' | 'setForDevice' | 'settled'>
  /** Undefined while Bridge is off: no other device reaches a bot. */
  reach(): Pick<BotReachPort, 'deviceReaches' | 'deviceBlocked' | 'botsPicked'> | undefined
}

/** One device's list of bots over a profile's own services; undefined where its bots could not be opened. */
export function botsForDeviceSource(services: Pick<MmsProfileServices, 'personalBots' | 'botReach' | 'botDeviceAccess'>): BotsForDeviceSource | undefined {
  const engine = services.personalBots
  if (!engine) return undefined
  return {
    devices: async (prefer) => services.botReach?.devices(prefer),
    changed: (botId) => engine.reachChanged(botId),
    bots: () => engine.service.list().bots,
    access: services.botDeviceAccess,
    reach: () => services.botReach
  }
}

/** Whether `value` is a list of distinct bot ids. */
export const isBotIdList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every(isBotId) && new Set(value).size === value.length

/** The choice as About shows it: devices no longer on the account are left out of the list. */
export async function botDevicesView(source: Pick<BotDevicesSource, 'store' | 'devices' | 'offers'>, botId: string): Promise<BotDevicesView> {
  const { access, unreadable } = source.store.get(botId)
  const devices = (await source.devices().catch(() => undefined)) ?? []
  const known = new Set(devices.map((device) => device.node))
  // Devices that can't be read now leave the ones left out as they are: a list sent back without one would let it in.
  const shown = access.mode === 'every_device' && !known.size ? access : withDevicesNamed(access, (nodes) => nodes.filter((node) => known.has(node)))
  return { access: shown, devices, ...(unreadable ? { unreadable: true } : {}), ...(source.offers ? { offers: source.offers.open(botId) } : {}) }
}

/**
 * Saves a bot's Devices choice (the bot is known to be there): a device it names must still be on the account, when the
 * account's devices can be read now. `invalid_params` otherwise. `listed`: the devices the owner was shown; nothing of
 * any other device changes, whatever can be read by now.
 */
export async function setBotDevices(source: Pick<BotDevicesSource, 'store' | 'devices' | 'changed'>, botId: string, access: BotDeviceAccess, listed?: readonly string[]): Promise<void> {
  const devices = await source.devices().catch(() => undefined)
  const known = new Set(devices?.map((device) => device.node))
  if (devices && devicesNamed(access).some((node) => !known.has(node))) throw new DomainRpcError('invalid_params', 'One of those devices is no longer on your account.')
  source.store.set(botId, access, devicesShown(access, listed))
  source.changed?.(botId)
}

/** The device's list (`bots.forDevice.get`): every bot here, and whether the device can use it now. */
export function botsForDeviceView(source: BotsForDeviceSource, node: string): BotsForDeviceView {
  const reach = source.reach()
  return {
    bots: source.bots().map(({ id, name, look }) => ({
      botId: id,
      name,
      look,
      on: reach?.deviceReaches?.(id, node) === true,
      ...(source.access.get(id).access.mode === 'every_device' ? { every: true as const } : {})
    }))
  }
}

/** Exactly `botIds` are on for the device from here on (`bots.forDevice.set`). */
export function setBotsForDevice(source: BotsForDeviceSource, node: string, botIds: readonly string[]): void {
  const reach = source.reach()
  if (!reach?.botsPicked || !source.access.settled()) throw new DomainRpcError('bots_unavailable', "Your devices can't be read right now. Try again in a moment.")
  const bots = source.bots().map((bot) => bot.id)
  const known = new Set(bots)
  if (botIds.some((id) => !known.has(id))) throw new DomainRpcError('bot_not_found', 'One of those bots is gone.')
  if (botIds.length && reach.deviceBlocked?.(node)) throw new DomainRpcError('conflict', 'This device is blocked. Unblock it to share bots with it.')
  const before = new Map(bots.map((id) => [id, reach.deviceReaches?.(id, node)]))
  source.access.setForDevice(node, bots, new Set(botIds))
  reach.botsPicked(node)
  for (const id of bots) if (reach.deviceReaches?.(id, node) !== before.get(id)) source.changed?.(id)
}

/** Refuses a device that is not one of the owner's other devices now. */
async function assertDevice(source: Pick<BotsForDeviceSource, 'devices'>, node: string): Promise<void> {
  const devices = await source.devices(node)
  if (!devices) throw new DomainRpcError('bots_unavailable', "Your devices can't be read right now. Try again in a moment.")
  if (!devices.some((device) => device.node === node)) throw new DomainRpcError('invalid_params', 'That device is no longer on your account.')
}

function validate(method: BotDeviceLocalMethod, value: unknown): Record<string, unknown> {
  const p = domainObject(value ?? {}, ['profileId', ...localBotMethod(method).keys])
  if (method === 'bots.forDevice.get' || method === 'bots.forDevice.set') {
    if (!isId('node', p.node)) throw new DomainRpcError('invalid_params', 'A device id is required')
    if (method === 'bots.forDevice.set' && !isBotIdList(p.botIds))
      throw new DomainRpcError('invalid_params', 'botIds is a list of distinct bot ids')
    return p
  }
  if (!isBotId(p.botId)) throw new DomainRpcError('invalid_params', 'A bot id is required')
  if (method === 'bots.devices.set') {
    const problem = botDeviceAccessProblem(p.access) ?? listedDevicesProblem(p.listed)
    if (problem) throw new DomainRpcError('invalid_params', problem)
  }
  if (method === 'bots.devices.offers' && typeof p.open !== 'boolean') throw new DomainRpcError('invalid_params', 'open is true or false')
  return p
}

/**
 * About → Devices (`bots.devices.get`, `bots.devices.set`, `bots.devices.offers`) and one device's list of bots
 * (`bots.forDevice.get`, `bots.forDevice.set`). Only this computer's own window and its command line reach
 * them: a call that came through Bridge (another computer's routed call) or from any other kind of client is refused, and
 * no other device has them in its table (`REMOTE_BOT_METHODS`). No bot tool, agent tool or MCP tool calls them. Another
 * of the owner's computers with Full control here sets a device's list through its own row (`devices.bots`, `DevicesHost`).
 */
export function registerBotDeviceMethods(
  domains: DomainHandlerRegistry,
  sourceFor: (profileId: string) => Promise<{ bot: BotDevicesSource; device: BotsForDeviceSource } | null>
): void {
  for (const method of localBotMethods('devices'))
    domains.register({
      method, refs: BOT_METHODS[method].refs,
      scope: 'profile',
      capability: localBotMethod(method).capability,
      validate: (params) => validate(method, params),
      async handle(context, params, binding) {
        assertLocalCaller(method, context.connection)
        try {
          const sources = await sourceFor(binding!.profileId)
          if (!sources) throw new DomainRpcError('bots_unavailable', 'Bots are unavailable in this profile: their data could not be opened.')
          if (method === 'bots.forDevice.get' || method === 'bots.forDevice.set') {
            const node = params.node as string
            await assertDevice(sources.device, node)
            if (method === 'bots.forDevice.set') setBotsForDevice(sources.device, node, params.botIds as string[])
            return botsForDeviceView(sources.device, node)
          }
          const source = sources.bot
          const botId = params.botId as string
          source.assertBot(botId)
          if (method === 'bots.devices.set') await setBotDevices(source, botId, params.access as BotDeviceAccess, params.listed as string[] | undefined)
          if (method === 'bots.devices.offers') {
            if (!source.offers) throw new DomainRpcError('bots_unavailable', 'Offered messages are unavailable in this profile.')
            source.offers.set(botId, params.open as boolean)
          }
          return await botDevicesView(source, botId)
        } catch (error) {
          if (error instanceof BotDefinitionError) throw new DomainRpcError(error.code, error.message)
          throw error
        }
      }
    })
}
