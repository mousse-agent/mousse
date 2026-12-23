import type { NetEngineDevice, NetEngineSshParked } from './local'

/**
 * The state of the link to one device. A device is in exactly one of these at a time, decided by `linkState` alone:
 * nothing else works out from single fields whether a device is connected, broken or gone.
 */
export type LinkState =
  /** Remove was pressed and is being carried out. */
  | { kind: 'removing' }
  /** Nothing connects until it is paired again: it removed this computer, or this computer's old key made the pairing. */
  | { kind: 'pair_again'; why: 'removed_there' | 'key_lost' }
  /** One of the two runs a Mousse too old for the other: `there`, the device; `here`, this computer. */
  | { kind: 'update'; who: 'there' | 'here' | 'either' }
  /** Pairing is not finished. `retry`: a person has to continue it; `stuck`: it takes longer than it should. */
  | { kind: 'pairing'; retry: boolean; stuck: boolean }
  /** A certificate was outside its dates, so one of the two clocks is wrong. */
  | { kind: 'clock' }
  /** Its SSH sign-in needs the owner, and nothing else connects it. */
  | { kind: 'ssh'; why: NetEngineSshParked }
  /** Every way to it is turned off. */
  | { kind: 'no_way' }
  /** One direction works and the other has not for longer than it should: `out`, this computer can't reach it. */
  | { kind: 'half'; missing: 'in' | 'out' }
  | { kind: 'connecting' }
  | { kind: 'connected' }
  | { kind: 'offline' }

export type LinkKind = LinkState['kind']

/** What `linkState` reads of a device. */
export type LinkFacts = Pick<
  NetEngineDevice,
  | 'state'
  | 'online'
  | 'notAccepted'
  | 'keyReplaced'
  | 'needsUpdate'
  | 'unfinished'
  | 'linkValid'
  | 'stuck'
  | 'certificateWindow'
  | 'sshParked'
  | 'unreachable'
  | 'direction'
>

/**
 * The one state of the link to a device. The order is the rule: what makes everything after it pointless comes first.
 * A connection that is up beats every problem a person could only see by looking at how it might connect, so a device
 * is never called broken while it works. `noWay`: every way to it is off.
 */
export function linkState(device: LinkFacts, noWay = false): LinkState {
  if (device.state === 'removing') return { kind: 'removing' }
  if (device.keyReplaced) return { kind: 'pair_again', why: 'key_lost' }
  if (device.needsUpdate) return { kind: 'update', who: device.needsUpdate.who }
  if (device.state === 'finishing' || device.unfinished)
    return { kind: 'pairing', retry: !!device.unfinished && !!device.linkValid, stuck: !!device.stuck }
  if (device.state === 'connected') return { kind: 'connected' }
  if (device.notAccepted) return { kind: 'pair_again', why: 'removed_there' }
  if (device.unreachable) return { kind: 'half', missing: device.unreachable }
  if (device.state === 'connecting') return { kind: 'connecting' }
  if (noWay) return { kind: 'no_way' }
  if (device.certificateWindow) return { kind: 'clock' }
  if (device.sshParked) return { kind: 'ssh', why: device.sshParked }
  return { kind: 'offline' }
}

/** Whether this computer can use the device, and if not, why: the "You can use it" side of a link. */
export type OutSide = 'on' | 'asking' | 'stopped' | 'refused' | 'never'

export function outSide(device: Pick<NetEngineDevice, 'direction' | 'outEnded' | 'other' | 'deviceKind'>): OutSide {
  if (device.direction !== 'in') return 'on'
  if (device.other?.asked === 'waiting') return 'asking'
  if (device.outEnded === 'here') return 'stopped'
  if (device.outEnded === 'there' || device.other?.asked === 'declined') return 'refused'
  return 'never'
}

/** Whether the device can use this computer: on, turned off here (its settings are kept), or never let in. */
export type InSide = 'on' | 'blocked' | 'never'

export const inSide = (device: Pick<NetEngineDevice, 'direction'>, blocked: boolean): InSide =>
  device.direction === 'out' ? 'never' : blocked ? 'blocked' : 'on'

/** How much a state stands for the device when two rows of it exist: the lowest is the one shown. */
const RANK: Readonly<Record<LinkKind, number>> = Object.freeze({
  connected: 0,
  half: 1,
  connecting: 2,
  removing: 3,
  update: 4,
  offline: 5,
  no_way: 5,
  clock: 5,
  ssh: 5,
  pairing: 6,
  pair_again: 7
})

/** One device: the pairing its page shows, and any other pairing with the same device. */
export interface DeviceLink<T> {
  device: T
  /** Other pairings with the same device: a change of its access and Remove take them too. */
  others: T[]
}

/**
 * One entry per device, however many pairings with it are stored: a pairing with a key that this device holds
 * (`deviceId`, the hash of its network key) is never shown as a second device. Keeps the list's order.
 */
export function deviceLinks<T extends LinkFacts & Pick<NetEngineDevice, 'node' | 'deviceId'>>(
  devices: readonly T[]
): DeviceLink<T>[] {
  const groups = new Map<string, T[]>()
  for (const device of devices) {
    const key = device.deviceId ?? device.node
    groups.set(key, [...(groups.get(key) ?? []), device])
  }
  return [...groups.values()].map((group) => {
    const [device, ...others] = [...group].sort((a, b) => RANK[linkState(a).kind] - RANK[linkState(b).kind])
    return { device: device!, others }
  })
}
