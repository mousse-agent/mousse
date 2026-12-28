/**
 * How a computer is connected to each of its devices, for its Devices page as another computer shows it (`devices.read`).
 * What each may do there is `deviceAccess.list` (`shared/access.ts`). Whoever reads the one reads the other, and changes
 * both: what a device may do (`deviceAccess.*`), the ways to it (`devices.way`), what waits for a yes there
 * (`devices.answer`), what that computer asks for (`devices.ask`) and which version a device runs (`devices.update`).
 */
import type { AskedLevel, GivenAccess } from '../access'
import type { DeviceAsk } from '../netEngine/asks'
import type { LinkFacts } from '../netEngine/deviceState'
import type { DeviceWay, NetEngineDevice, NetEngineDirectMiss } from '../netEngine/local'
import type { RemoteWay } from '../netEngine/pairWays'
import type { SelfUpdateReport } from '../updates'

/**
 * What a Devices page draws a pairing from, that computer's own page and the same page from afar alike. Nothing in it
 * says where a device is: no address, relay, SSH name or key.
 */
export type RemoteLink = Pick<
  NetEngineDevice,
  keyof LinkFacts | 'access' | 'deviceKind' | 'fromAccount' | 'automaticComputer' | 'onAccount' | 'waysOff' | 'route' | 'transport' | 'rttMs' | 'dialledThere'
> & {
  /** The start of its network id, to tell two devices of one name apart. */
  shortId?: string
  directMisses?: Array<Pick<NetEngineDirectMiss, 'kind' | 'why' | 'at'>>
}

/** The facts of a link that travel as they are. */
export const LINK_FIELDS = [
  'state',
  'online',
  'access',
  'deviceKind',
  'fromAccount',
  'automaticComputer',
  'onAccount',
  'notAccepted',
  'keyReplaced',
  'unfinished',
  'linkValid',
  'stuck',
  'certificateWindow',
  'sshParked',
  'unreachable',
  'direction',
  'waysOff',
  'route',
  'transport',
  'rttMs',
  'dialledThere'
] as const satisfies ReadonlyArray<keyof RemoteLink>

/**
 * One device of that computer's list, as its page shows it, however many pairings with it there are. Never its keys,
 * addresses, SSH records or invitations.
 */
export interface RemoteDevice {
  device: string
  /** Other pairings there with the same device: Remove takes them too. */
  others: string[]
  name: string
  kind: 'computer' | 'phone'
  online: boolean
  version?: string
  platform?: string
  /** Its version beside that computer's own. */
  olderThanThis?: boolean
  newerThanThis?: boolean
  otherChannel?: boolean
  /** Never why it can't update itself: those are its own words, which can name a path. */
  update?: Pick<SelfUpdateReport, 'channel' | 'self' | 'requests' | 'rollback'>
  /** It is the computer that reads this, or could be: that one is updated on itself. */
  caller?: true
  lastSeenAt?: number
  /** It can be removed from here: not a device on that computer's Mousse ID, which only its owner takes off that. */
  removable?: true
  /** Its pairing there; none for a device of the old networking. */
  link?: RemoteLink
  /** The ways the two connect by, and the kind of route tried when they don't. */
  ways?: RemoteWay[]
  tried?: NonNullable<NetEngineDevice['route']>
}

export interface RemoteDevicesView {
  /** That computer's clock when it answered: the times in `devices` are its own. */
  now: number
  /** The Mousse it runs, and its system. */
  about: { version: string; platform: string }
  devices: RemoteDevice[]
  /** The devices that wait for a yes there. */
  asks: RemoteAsk[]
}

/**
 * A request that waits there, by an id made for telling it: the one the engine gives a phone of the Mousse ID holds its
 * keys. Never its keys or its invitation. One of the older network (`held`) is answered on that computer only.
 */
export type RemoteAsk = Pick<DeviceAsk, 'kind' | 'node' | 'request' | 'name' | 'profile' | 'phone' | 'platform' | 'shortId' | 'wants' | 'letting'>

/** `devices.answer`: one open request by its id, and what the device may do from now on, or a no without it. */
export interface AskAnswer {
  request: string
  access?: GivenAccess
}

/** `devices.ask`: that computer asks `device` for `level` there, which only that device can give; without a level it takes its request back. */
export interface AskThere {
  device: string
  level?: AskedLevel
}

/**
 * What `devices.way` does with the ways of one device, each as that computer's own page does it: use this one first, pick
 * by itself again, connect again now, and one way off or on for both directions.
 */
export const WAY_STEPS = ['use', 'automatic', 'retry', 'off', 'on'] as const
export type WayStep = (typeof WAY_STEPS)[number]
/** `{ device, do, way? }`: a way by its kind, never where it leads. The two that are about every way name none. */
export interface WayChange {
  device: string
  do: WayStep
  way?: DeviceWay
}
export const namesWay = (step: WayStep): boolean => step !== 'automatic' && step !== 'retry'

/** What `devices.update` does: get the version that computer runs, or the one the device kept, ready there; then install it, or not. */
export const UPDATE_STEPS = ['update', 'back', 'install', 'cancel'] as const
/**
 * `devices.update`, whose steps never name a version, and are answered with a `RemoteUpdateStatus`. The last two name the
 * request (`job`) the first two were answered with; `install` says how many running turns were confirmed.
 * `devices.updateStatus` tells how far that request is, or without one asks the device again what it runs.
 */
export interface UpdateChange {
  device: string
  do: (typeof UPDATE_STEPS)[number]
  job?: string
  runningTurns?: number
}
