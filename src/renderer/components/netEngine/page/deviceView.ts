import type { RemoteDevice, RemoteDevicesView, RemoteLink } from '../../../../shared/bridge/remoteDevices'
import type { DeviceAccess } from '../../../../shared/netEngine/deviceAccess'
import { linkState, type LinkState } from '../../../../shared/netEngine/deviceState'
import { groupedId } from '../../../../shared/netEngine/local'
import { connectedHere, connectStep, isIncompatible, lastSeenLabel, routeDetails, versionTag, type Device } from '../../../lib/netDevices'
import { needsLook } from './diagnostics'
import { levelThere } from '../../../lib/levelThere'
import { pairFix, pairLine, STALE_MS, type PairFix, type PairLine, type Tone, type Tried } from './pairState'
import { HERE, type Place } from './place'
import type { PairWay, RemoteWay } from '../../../../shared/netEngine/pairWays'
import { platformWord, shortVersion, versionStep } from './versions'

/** Whether one of the two can use the other. */
export type Usable = 'on' | 'never'

const outSide = (there: NonNullable<DeviceAccess['there']>): Usable =>
  levelThere(there) === 'off' || (there.kind === 'unavailable' && there.why === 'one_way') ? 'never' : 'on'

/** What the page reads of a device's row among the computers: its version beside that computer's. */
export type DeviceRow = Pick<Device, 'version' | 'platform' | 'lastSeenAt' | 'olderThanThis' | 'newerThanThis' | 'otherChannel' | 'update'>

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
  /** It came with the owner's Mousse ID, which alone can let it go. */
  fromAccount: boolean
  /** It is on the owner's Mousse ID, paired by hand too or not: it is theirs, so nobody is asked whose it is. */
  onAccount: boolean
  /** Whether it can use this computer. What for is said by whose it is (`people.ts`). */
  inside: Usable
  /** Whether this computer can use it; undefined for a phone, which nothing can be used on. */
  outside?: Usable
  online: boolean
  line: PairLine
  fix?: PairFix
  /** On another computer's page without where they lead (`RemoteWay`). */
  ways: Array<PairWay & Pick<RemoteWay, 'pick'>>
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
  ways: DeviceView['ways']
  tried?: Tried
}

/** A device paired on the new networking. `row` is its entry among the computers, where it has one. */
export function engineView(
  { device, others, ways, tried }: PairingFacts,
  row: DeviceRow | undefined,
  { current, now, place }: { current?: string; now: number; place: Place }
): DeviceView {
  const state = linkState(device, !ways.length && !!device.waysOff?.length)
  const phone = device.deviceKind === 'phone'
  const version = versionOf(row, device.name, current, place)
  const line = pairLine(device, state, ways, { lastSeenAt: row?.lastSeenAt, now, tried, place })
  const fix = pairFix(device, state, place, version.behind)
  const platform = platformWord(row?.platform)
  const fromAccount = !!device.fromAccount || !!device.automaticComputer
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
    fromAccount,
    onAccount: fromAccount || !!device.onAccount,
    inside: device.access.here.level === 'off' ? 'never' : 'on',
    ...(device.access.there ? { outside: outSide(device.access.there) } : {}),
    online: state.kind === 'connected',
    line: fix ? { tone: 'warn', text: fix.title, detail: fix.text } : line,
    ...(fix ? { fix } : {}),
    ways,
    removable: true,
    stale: state.kind === 'offline' && row?.lastSeenAt !== undefined && now - row.lastSeenAt > STALE_MS,
    ...(row?.lastSeenAt !== undefined ? { lastSeenAt: row.lastSeenAt } : {}),
    state,
    engine: device
  }
}

/**
 * A device of another computer's page (`list`), as that computer's own page shows it. One of the old networking comes
 * without a pairing: only its name, its version and whether it's connected.
 */
export function remoteView(item: RemoteDevice, list: RemoteDevicesView, place: Place, mayChange: boolean, now: number): DeviceView {
  const at = { current: list.about.version, now, place }
  const { device: node, name, others, link, ways = [], tried } = item
  const removable = mayChange && !!item.removable
  if (link) return { ...engineView({ device: { ...link, node, name }, others, ways, tried }, item, at), removable }
  return legacyView({ ...item, node, state: item.online ? 'open' : 'closed' }, { ...at, keepsList: removable })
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
    onAccount: false,
    inside: 'on',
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
