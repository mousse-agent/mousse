import { localBotMethod, localBotMethods } from '../../shared/bots/personal/methodTable'
import {
  botDeviceAccessProblem,
  type BotDeviceAccess,
  type BotDeviceChoice,
  type BotDeviceLocalMethod,
  type BotDevicesView
} from '../../shared/bots/personal/deviceAccess'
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
  /** The owner's other devices on the account, or undefined while Bridge is off (nothing to pick from). */
  devices(): Promise<BotDeviceChoice[] | undefined>
  /** After a change: the Bots list reads the bot again (its lock). */
  changed?(botId: string): void
}

/** The choice as About shows it: devices no longer on the account are left out of the list. */
export async function botDevicesView(source: Pick<BotDevicesSource, 'store' | 'devices' | 'offers'>, botId: string): Promise<BotDevicesView> {
  const { access, unreadable } = source.store.get(botId)
  const devices = (await source.devices().catch(() => undefined)) ?? []
  const known = new Set(devices.map((device) => device.node))
  const shown: BotDeviceAccess = access.mode === 'chosen' ? { mode: 'chosen', nodes: access.nodes.filter((node) => known.has(node)) } : access
  return { access: shown, devices, ...(unreadable ? { unreadable: true } : {}), ...(source.offers ? { offers: source.offers.open(botId) } : {}) }
}

/**
 * Saves a bot's Devices choice (the bot is known to be there): a device it names must still be on the account, when the
 * account's devices can be read now. `invalid_params` otherwise.
 */
export async function setBotDevices(source: Pick<BotDevicesSource, 'store' | 'devices' | 'changed'>, botId: string, access: BotDeviceAccess): Promise<void> {
  if (access.mode === 'chosen') {
    const devices = await source.devices().catch(() => undefined)
    if (devices) {
      const known = new Set(devices.map((device) => device.node))
      if (access.nodes.some((node) => !known.has(node))) throw new DomainRpcError('invalid_params', 'One of those devices is no longer on your account.')
    }
  }
  source.store.set(botId, access)
  source.changed?.(botId)
}

function validate(method: BotDeviceLocalMethod, value: unknown): Record<string, unknown> {
  const p = domainObject(value ?? {}, ['profileId', ...localBotMethod(method).keys])
  if (!isBotId(p.botId)) throw new DomainRpcError('invalid_params', 'A bot id is required')
  if (method === 'bots.devices.set') {
    const problem = botDeviceAccessProblem(p.access)
    if (problem) throw new DomainRpcError('invalid_params', problem)
  }
  if (method === 'bots.devices.offers' && typeof p.open !== 'boolean') throw new DomainRpcError('invalid_params', 'open is true or false')
  return p
}

/**
 * About → Devices (`bots.devices.get`, `bots.devices.set`, `bots.devices.offers`). Only this computer's own window and its command line reach
 * them: a call that came through Bridge (another computer's routed call) or from any other kind of client is refused, and
 * no other device has them in its table (`REMOTE_BOT_METHODS`). No bot tool, agent tool or MCP tool calls them.
 */
export function registerBotDeviceMethods(
  domains: DomainHandlerRegistry,
  sourceFor: (profileId: string) => BotDevicesSource | null | undefined | Promise<BotDevicesSource | null | undefined>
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
          const source = await sourceFor(binding!.profileId)
          if (!source) throw new DomainRpcError('bots_unavailable', 'Bots are unavailable in this profile: their data could not be opened.')
          const botId = params.botId as string
          source.assertBot(botId)
          if (method === 'bots.devices.set') await setBotDevices(source, botId, params.access as BotDeviceAccess)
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
