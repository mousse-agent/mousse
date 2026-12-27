/**
 * How a computer is connected to each of its devices, for its Devices page as another computer shows it (`devices.read`).
 * Whose they are and what each person may do there is `people.list` (`shared/people.ts`). Whoever reads the people reads
 * this; the ways themselves are changed by the owner's own computers alone (`devices.way`).
 */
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
  update?: Pick<SelfUpdateReport, 'channel' | 'self'>
  lastSeenAt?: number
  /** That computer can remove it: not a device its Mousse ID brought, which is unlinked from that. */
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
