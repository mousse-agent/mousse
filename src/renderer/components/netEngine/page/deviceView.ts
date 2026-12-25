import type { BotForDevice } from '../../../../shared/bots/personal/deviceAccess'
import type { RemoteDevice, RemoteDevicesView, RemoteLink } from '../../../../shared/bridge/remoteDevices'
import type { DeviceAccess } from '../../../../shared/netEngine/deviceAccess'
import { linkState, type LinkState } from '../../../../shared/netEngine/deviceState'
import { groupedId } from '../../../../shared/netEngine/local'
import type { BridgeNodePolicy } from '../../../../shared/net/local'
import { connectedHere, connectStep, isIncompatible, lastSeenLabel, routeDetails, versionTag, type Device } from '../../../lib/netDevices'
import { needsLook } from './diagnostics'
import { pairFix, pairLine, STALE_MS, type PairFix, type PairLine, type Tone, type Tried } from './pairState'
import { HERE, type Place } from './place'
import type { PairWay } from '../../../../shared/netEngine/pairWays'
import { platformWord, shortVersion, versionStep } from './versions'

/** Whether this computer can use the device. */
export type OutSide = 'on' | 'never'
/** Whether the device can use this computer: on, turned off here (its settings are kept), or never let in. */
export type InSide = 'on' | 'blocked' | 'never'

function outSide(there: NonNullable<DeviceAccess['there']>): OutSide {
  const level = there.kind === 'level' ? there.level : there.kind === 'offline' || there.kind === 'reading' ? there.last : undefined
  return level === 'none' || (there.kind === 'unavailable' && there.why === 'one_way') ? 'never' : 'on'
}

const inSide = ({ level, kept }: DeviceAccess['here']): InSide => (level !== 'none' ? 'on' : kept ? 'blocked' : 'never')

/** What the page reads of a device's row among the computers: its version beside that computer's, and its access. */
export type DeviceRow = Pick<Device, 'version' | 'platform' | 'lastSeenAt' | 'olderThanThis' | 'newerThanThis' | 'otherChannel' | 'update' | 'policy'>

/** One device as the page shows it, worked out from its pairing every time and never stored. */
export interface DeviceView {
  node: string
  /** Other pairings with the same device: Remove takes them too. */
  others: string[]
  name: string
  /** Its own name, when a nickname given here shows as `name`. */
  realName?: string
  phone: boolean
  /** A tablet: a phone's app on a wider screen, as its system or its name says. */
  tablet?: true
  /** "Linux", "iOS"; undefined when it never said. */
  platform?: string
  /** Its version as the page writes it ("370"). */
  version?: string
  /** The same in full. */
  runs?: string
  /** "368 → 370", while it runs an older Mousse than this computer. */
  behind?: string
  /** The rest about its version: both numbers, its channel, whether it updates itself. */
  versionDetail?: string
  /** The start of its network id, which it shows too. */
  shortId?: string
  /** It came with the owner's Mousse ID. */
  fromAccount: boolean
  /** Whether it can use this computer, and what for. */
  inside: InSide
  policy?: BridgeNodePolicy
  /** Whether this computer can use it; undefined for a phone, which nothing can be used on. */
  outside?: OutSide
  online: boolean
  line: PairLine
  fix?: PairFix
  ways: PairWay[]
  /**
   * On another computer's page: which of its bots the device can use, `fixed` for this computer itself, whose own can't be
   * set from here. This computer's own page reads them for the device that is open (`useDeviceBots`).
   */
  bots?: { list: readonly BotForDevice[]; fixed: boolean }
  /** That computer says only whether the device is connected, not how. */
  waysUnsaid?: true
  /** Not seen for so long that it may not be needed any more. */
  stale: boolean
  /** This computer can remove it. A device of the old networking is removed by the computer that keeps its list. */
  removable: boolean
  lastSeenAt?: number
  state?: LinkState
  /**
   * Its pairing, as far as it can be drawn from afar too: what needs an address looks the device up in `page.status`.
   * And its row among the computers (its version and its access here), on this computer's own page.
   */
  engine?: RemoteLink
  row?: Device
  /** A device of the old networking. */
  legacy?: Device
}

function versionOf(device: DeviceRow | undefined, name: string, current: string | undefined, place: Place): Partial<DeviceView> {
  if (!device) return {}
  const tag = versionTag({ ...device, name }, current, place.name)
  const behind = tag?.label === 'Behind' && device.version && current ? versionStep(device.version, current) : undefined
  return {
    ...(device.version ? { version: shortVersion(device.version), runs: device.version } : {}),
    ...(behind ? { behind } : {}),
    ...(tag ? { versionDetail: tag.detail } : {})
  }
}

const TABLET = /\b(ipad|ipados|tablet|galaxy tab)\b/i
const isTablet = (phone: boolean, ...names: Array<string | undefined>): boolean => phone && names.some((name) => !!name && TABLET.test(name))

/** One pairing, wherever its page is drawn: the facts themselves, with the ways already worked out of them. */
export interface PairingFacts {
  device: RemoteLink & { node: string; name: string; realName?: string }
  /** Other pairings with the same device. */
  others: string[]
  /** None where that computer doesn't say them. */
  ways?: PairWay[]
  tried?: Tried
  policy?: BridgeNodePolicy
}

/** A device paired on the new networking. `row` is its entry among the computers, where it has one. */
export function engineView(
  { device, others, ways: said, tried, policy }: PairingFacts,
  row: DeviceRow | undefined,
  { current, now, place }: { current?: string; now: number; place: Place }
): DeviceView {
  const ways = said ?? []
  const state = linkState(device, !ways.length && !!device.waysOff?.length)
  const phone = device.deviceKind === 'phone'
  const version = versionOf(row, device.name, current, place)
  const line = pairLine(device, state, said, { lastSeenAt: row?.lastSeenAt, now, tried, place })
  const fix = pairFix(device, state, place, version.behind)
  const platform = platformWord(row?.platform)
  return {
    node: device.node,
    others,
    name: device.name,
    ...(device.realName ? { realName: device.realName } : {}),
    phone,
    ...(isTablet(phone, row?.platform, device.name, device.realName) ? { tablet: true as const } : {}),
    ...(platform ? { platform } : {}),
    ...version,
    ...(device.shortId ? { shortId: groupedId(device.shortId) } : {}),
    fromAccount: !!device.fromAccount || !!device.automaticComputer,
    inside: inSide(device.access.here),
    ...(policy ? { policy } : {}),
    ...(device.access.there ? { outside: outSide(device.access.there) } : {}),
    online: state.kind === 'connected',
    line: fix ? { tone: 'warn', text: fix.title, detail: fix.text } : line,
    ...(fix ? { fix } : {}),
    ways,
    ...(said ? {} : { waysUnsaid: true as const }),
    removable: true,
    stale: state.kind === 'offline' && row?.lastSeenAt !== undefined && now - row.lastSeenAt > STALE_MS,
    ...(row?.lastSeenAt !== undefined ? { lastSeenAt: row.lastSeenAt } : {}),
    state,
    engine: device
  }
}

/**
 * A device of another computer's page (`list`), as that computer's own page shows it. One of the old networking comes
 * without a pairing: only its name, version, access and whether it's connected.
 */
export function remoteView(item: RemoteDevice, list: RemoteDevicesView, place: Place, now: number): DeviceView {
  const at = { current: list.about.version, now, place }
  const { device: node, name, others, policy, link, ways, tried } = item
  const on = item.bots && new Set(item.bots.on)
  const bots = on && list.bots ? { bots: { list: list.bots.map((bot) => ({ ...bot, on: on.has(bot.botId) })), fixed: !!item.caller } } : {}
  if (link)
    return {
      ...bots,
      ...engineView({ device: { ...link, node, name }, others, ways, tried, policy }, item, at),
      removable: !!item.removable
    }
  return { ...bots, ...legacyView({ ...item, node, state: item.online ? 'open' : 'closed' }, { ...at, keepsList: !!item.removable }) }
}

/** What the page reads of a device of the old networking. */
type LegacyFacts = DeviceRow & { node: string } & Pick<Device, 'name' | 'realName' | 'kind' | 'connection' | 'state' | 'error' | 'route' | 'routes' | 'routeHeld'>

/** A device of the old networking: a computer uses this one and is used by it, a phone only uses this one. */
export function legacyView(
  device: LegacyFacts,
  { current, now, keepsList, place = HERE }: { current?: string; now: number; /** That computer keeps the old networking's list. */ keepsList: boolean; place?: Place }
): Omit<DeviceView, 'legacy' | 'row'> {
  const phone = device.kind === 'phone'
  const connected = connectedHere(device)
  const online = connected && device.state === 'open'
  const seen = lastSeenLabel(device.lastSeenAt, now)
  const detail = routeDetails(device) || undefined
  const line: PairLine = isIncompatible(device)
    ? { tone: 'warn', text: 'Needs an update', detail: `Update Mousse on ${device.name} or on ${place.name} so they can work together.` }
    : !connected
      ? { tone: 'off', text: 'Not connected here' }
      : online
        ? { tone: 'ok', text: 'Connected', quiet: true, ...(detail ? { detail } : {}) }
        : device.state === 'connecting'
          ? { tone: 'off', text: 'Connecting…', ...(detail ? { detail } : {}) }
          : { tone: 'off', text: seen ? `Offline, ${seen}` : 'Offline', detail: `Open Mousse on ${device.name}.`, quiet: true, ...(seen ? { seen } : {}) }
  const step = connectStep(device)
  const fix: PairFix | undefined =
    step && 'connect' in step
      ? { title: 'Not connected here', text: `Connect to use ${device.name} from ${place.name}.`, action: 'connect', button: 'Connect' }
      : step
        ? { title: 'Not connected here', text: `Pair ${device.name} again to use it.`, action: 'pair', button: 'Pair again' }
        : undefined
  const platform = platformWord(device.platform)
  return {
    node: device.node,
    others: [],
    name: device.name,
    ...(device.realName ? { realName: device.realName } : {}),
    phone,
    ...(isTablet(phone, device.platform, device.name, device.realName) ? { tablet: true as const } : {}),
    ...(platform ? { platform } : {}),
    ...versionOf(device, device.name, current, place),
    fromAccount: false,
    inside: device.policy?.blocked ? 'blocked' : 'on',
    ...(device.policy ? { policy: device.policy } : {}),
    ...(phone ? {} : { outside: 'on' as const }),
    online,
    line,
    ...(fix ? { fix } : {}),
    ways: [],
    removable: keepsList,
    stale: !online && device.lastSeenAt !== undefined && now - device.lastSeenAt > STALE_MS,
    ...(device.lastSeenAt !== undefined ? { lastSeenAt: device.lastSeenAt } : {})
  }
}

/** The pill's colour: what waits on this owner first, then what needs a look, then whether it's here. */
export const viewTone = (view: DeviceView, asking: boolean): Tone => (asking ? 'ask' : needsLook(view) ? 'warn' : view.line.tone)

/** Devices in the order the page lists them: the ones that are here first, each group in the order they came. */
export const orderViews = (views: readonly DeviceView[]): DeviceView[] =>
  [...views].sort((a, b) => Number(a.line.tone === 'off') - Number(b.line.tone === 'off'))
