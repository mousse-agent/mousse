import type { DeviceAccess } from '../../../../shared/netEngine/deviceAccess'
import { linkState, type DeviceLink, type LinkState } from '../../../../shared/netEngine/deviceState'
import { groupedId, type NetEngineDevice, type NetEngineStatus } from '../../../../shared/netEngine/local'
import type { BridgeNodePolicy } from '../../../../shared/net/local'
import { connectedHere, connectStep, isIncompatible, lastSeenLabel, routeDetails, versionTag, type Device } from '../../../lib/netDevices'
import { needsLook } from './diagnostics'
import { pairFix, pairLine, STALE_MS, type PairFix, type PairLine, type Tone } from './pairState'
import { pairWays, type PairWay } from './pairWays'
import { platformWord, shortVersion, versionStep } from './versions'

/** Whether this computer can use the device. */
export type OutSide = 'on' | 'asking' | 'never'
/** Whether the device can use this computer: on, turned off here (its settings are kept), or never let in. */
export type InSide = 'on' | 'blocked' | 'never'

function outSide({ ask, ...there }: NonNullable<DeviceAccess['there']>): OutSide {
  if (ask.state === 'waiting') return 'asking'
  const level = there.kind === 'level' ? there.level : there.kind === 'offline' || there.kind === 'reading' ? there.last : undefined
  return level === 'none' || (there.kind === 'unavailable' && there.why === 'one_way') ? 'never' : 'on'
}

const inSide = ({ level, kept }: DeviceAccess['here']): InSide => (level !== 'none' ? 'on' : kept ? 'blocked' : 'never')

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
  /** Not seen for so long that it may not be needed any more. */
  stale: boolean
  /** This computer can remove it. A device of the old networking is removed by the computer that keeps its list. */
  removable: boolean
  lastSeenAt?: number
  state?: LinkState
  /** Its pairing, and its row among the computers (its version and its access here). */
  engine?: NetEngineDevice
  row?: Device
  /** A device of the old networking. */
  legacy?: Device
}

function versionOf(device: Device | undefined, name: string, current: string | undefined): Partial<DeviceView> {
  if (!device) return {}
  const tag = versionTag({ ...device, name }, current)
  const behind = tag?.label === 'Behind' && device.version && current ? versionStep(device.version, current) : undefined
  return {
    ...(device.version ? { version: shortVersion(device.version) } : {}),
    ...(behind ? { behind } : {}),
    ...(tag ? { versionDetail: tag.detail } : {})
  }
}

const TABLET = /\b(ipad|ipados|tablet|galaxy tab)\b/i
const isTablet = (phone: boolean, ...names: Array<string | undefined>): boolean => phone && names.some((name) => !!name && TABLET.test(name))

/** A device paired on the new networking. `row` is its entry among the computers, where it has one. */
export function engineView(
  { device, others }: DeviceLink<NetEngineDevice>,
  row: Device | undefined,
  { status, current, now }: { status: NetEngineStatus | undefined; current?: string; now: number }
): DeviceView {
  const ways = pairWays(device, status)
  const state = linkState(device, !ways.length && !!device.waysOff?.length)
  const phone = device.deviceKind === 'phone'
  const policy = row?.policy ?? device.routePolicy
  const version = versionOf(row, device.name, current)
  const line = pairLine(device, state, ways, { lastSeenAt: row?.lastSeenAt, now })
  const fix = pairFix(device, state, version.behind)
  const platform = platformWord(row?.platform)
  return {
    node: device.node,
    others: others.map((other) => other.node),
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
    removable: true,
    stale: state.kind === 'offline' && row?.lastSeenAt !== undefined && now - row.lastSeenAt > STALE_MS,
    ...(row?.lastSeenAt !== undefined ? { lastSeenAt: row.lastSeenAt } : {}),
    state,
    engine: device,
    ...(row ? { row } : {})
  }
}

/** A device of the old networking: a computer uses this one and is used by it, a phone only uses this one. */
export function legacyView(
  device: Device,
  { current, now, keepsList }: { current?: string; now: number; /** This computer keeps the old networking's list. */ keepsList: boolean }
): DeviceView {
  const phone = device.kind === 'phone'
  const connected = connectedHere(device)
  const online = connected && device.state === 'open'
  const seen = lastSeenLabel(device.lastSeenAt, now)
  const detail = routeDetails(device) || undefined
  const line: PairLine = isIncompatible(device)
    ? { tone: 'warn', text: 'Needs an update', detail: `Update Mousse on ${device.name} or on this computer so they can work together.` }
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
      ? { title: 'Not connected here', text: `Connect to use ${device.name} from this computer.`, action: 'connect', button: 'Connect' }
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
    ...versionOf(device, device.name, current),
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
    ...(device.lastSeenAt !== undefined ? { lastSeenAt: device.lastSeenAt } : {}),
    row: device,
    legacy: device
  }
}

/** The pill's colour: what waits on this owner first, then what needs a look, then whether it's here. */
export const viewTone = (view: DeviceView, asking: boolean): Tone => (asking ? 'ask' : needsLook(view) ? 'warn' : view.line.tone)

/** Devices in the order the page lists them: the ones that are here first, each group in the order they came. */
export const orderViews = (views: readonly DeviceView[]): DeviceView[] =>
  [...views].sort((a, b) => Number(a.line.tone === 'off') - Number(b.line.tone === 'off'))
