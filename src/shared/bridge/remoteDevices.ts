/**
 * Settings → Devices of another of the user's computers: what that computer shows of its own Devices page to this one
 * (`devices.read`), and the changes it takes from it (`devices.let`, `devices.policy`, `devices.block`,
 * `devices.bots`, `devices.remove`, `devices.workOnThreads`). The computer that is read decides everything here, from its own policy row for the caller
 * (`devicesAccess`); this computer only shows what it answered.
 */
import type { BotForDevice } from '../bots/personal/deviceAccess'
import { accessPresetOf, type AccessPresetFields } from '../net/accessPresets'
import type { AgentReach, BridgeNodePolicy } from '../net/local'
import type { LinkFacts } from '../netEngine/deviceState'
import type { NetEngineDevice, NetEngineDirectMiss } from '../netEngine/local'
import type { RemoteWay } from '../netEngine/pairWays'
import type { PermissionMode } from '../permissionMode'
import type { SelfUpdateReport } from '../updates'

/** The routed rows: one read and one durable write per owner operation. */
export const REMOTE_DEVICES_METHODS = [
  'devices.read',
  'devices.let',
  'devices.policy',
  'devices.block',
  'devices.bots',
  'devices.remove',
  'devices.workOnThreads'
] as const
export type RemoteDevicesMethod = (typeof REMOTE_DEVICES_METHODS)[number]
export type RemoteDevicesWrite = Exclude<RemoteDevicesMethod, 'devices.read'>

/** What the caller may do with that computer's Devices page: change it, view it, or nothing (it is not shown). */
export type RemoteDevicesLevel = 'full' | 'read' | 'none'

/**
 * The one rule, run on the computer that is read, on every read and every write: its own row for the caller. Blocked,
 * or "Let my other devices work here" off, is nothing; Full control (its control fields, `accessPresetOf`) and not
 * blocked may change; every other row, Custom included, may view.
 */
export function devicesAccess(
  policy: Pick<BridgeNodePolicy, 'blocked' | 'terminal' | 'editor' | 'maxPermissionMode' | 'agentReach' | 'work'>,
  workOnThreads: boolean
): RemoteDevicesLevel {
  if (policy.blocked || !workOnThreads) return 'none'
  return accessPresetOf(policy) === 'full' ? 'full' : 'read'
}

/** The fields one `devices.policy` may change: what the access rows and Limits set. Block has its own write. */
export interface RemoteDevicePolicyChange {
  maxPermissionMode?: PermissionMode
  terminal?: boolean
  editor?: boolean
  agentReach?: AgentReach
  work?: boolean
}
export const REMOTE_POLICY_FIELDS: ReadonlyArray<keyof RemoteDevicePolicyChange> = [
  'maxPermissionMode',
  'terminal',
  'editor',
  'agentReach',
  'work'
]

/**
 * What a Devices page draws a pairing from, that computer's own page and the same page from afar alike. Nothing in it
 * says where a device is: no address, relay, SSH name or key.
 */
export type RemoteLink = Pick<
  NetEngineDevice,
  | keyof LinkFacts
  | 'access'
  | 'deviceKind'
  | 'fromAccount'
  | 'automaticComputer'
  | 'hadAccess'
  | 'waysOff'
  | 'route'
  | 'transport'
  | 'rttMs'
  | 'dialledThere'
> & {
  /** The start of its network id, to tell two devices of one name apart. */
  shortId?: string
  directMisses?: Array<Pick<NetEngineDirectMiss, 'kind' | 'why' | 'at'>>
}

/** The facts of a link everyone who may see the page is told, as they are. */
export const LINK_FIELDS = [
  'deviceKind',
  'fromAccount',
  'automaticComputer',
  'notAccepted',
  'keyReplaced',
  'unfinished',
  'linkValid',
  'stuck',
  'certificateWindow',
  'sshParked',
  'unreachable',
  'direction'
] as const satisfies ReadonlyArray<keyof RemoteLink>

/** What only Full control there is told besides: how the two reach each other, and what it could do before. */
export const FULL_LINK_FIELDS = ['hadAccess', 'waysOff', 'route', 'transport', 'rttMs', 'dialledThere'] as const satisfies ReadonlyArray<keyof RemoteLink>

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
  /** What that computer lets this device do there. */
  policy: BridgeNodePolicy
  /** The revision of `policy` there; a write names the one it saw. */
  revision: string
  /**
   * Which of that computer's bots it can use (`RemoteDevicesView.bots`), and the revision of that; only for Full control
   * there, and none while they can't be read.
   */
  bots?: { on: string[]; revision: string }
  /** This row is the computer that reads it. */
  caller?: true
  /** That computer can remove it: not a device its Mousse ID brought, which is unlinked from that. */
  removable?: true
  /** Its pairing there; none for a device of the old networking. */
  link?: RemoteLink
  /** The ways the two connect by, and the kind of route tried when they don't; only for Full control there. */
  ways?: RemoteWay[]
  tried?: NonNullable<NetEngineDevice['route']>
}

/** That computer's Devices page for this one. */
export interface RemoteDevicesView {
  v: 2
  level: Exclude<RemoteDevicesLevel, 'none'>
  /** That computer's clock when it answered: the times in `devices` are its own. */
  now: number
  /** The Mousse it runs, and its system. */
  about: { version: string; platform: string }
  devices: RemoteDevice[]
  /** Its bots the caller reaches, in its Bots list's order; only for Full control there. Any other is not named at all. */
  bots?: Array<Omit<BotForDevice, 'on'>>
  /** "Let my other devices work here" there, and its revision. */
  workOnThreads: { on: boolean; revision: string }
}

/** The answer to a write: what that computer holds now. `applied: false` is saved there but not applied yet. */
export interface RemoteDevicesReceipt {
  applied: boolean
  /** The row as it is stored now (none after Remove). */
  device?: RemoteDevice
  removed?: true
  /** Remove started but did not finish there: the row stays (`link.state`) until Remove again finishes it. */
  removing?: true
  workOnThreads?: { on: boolean; revision: string }
  /** The change ended the caller's own Full control there (it was confirmed): later reads of the page are refused. */
  cut?: true
}

/** Refusal codes a write gets from that computer besides the usual ones. */
export const DEVICES_CHANGED_THERE = 'changed_there'
export const DEVICES_NEEDS_CONFIRM = 'needs_confirm'

/** A short, stable revision of a value (FNV-1a over its JSON), the same on both computers. `without`: keys left out. */
export function shortRevision(value: unknown, without?: ReadonlySet<string>): string {
  const text = JSON.stringify(value, without && ((key, held: unknown) => (without.has(key) ? undefined : held)))
  let hash = 0x811c9dc5
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(36)
}

/** The revision of one policy row: every field it holds, in one order. */
export const policyRevision = (policy: BridgeNodePolicy): string =>
  shortRevision([
    policy.blocked,
    policy.maxPermissionMode,
    policy.terminal,
    policy.editor,
    policy.agentReach ?? null,
    policy.work ?? null
  ])

/** The revision of one device's bots: every bot listed, and those that are on. */
export const deviceBotsRevision = (listed: readonly string[], on: readonly string[]): string => shortRevision(['bots', listed, on])

export const workOnThreadsRevision = (on: boolean): string => shortRevision(['workOnThreads', on])

/** A write the target is about to apply, as `cutsCaller` reads it. */
export type RemoteDevicesOperation =
  /** Lets in a device that computer only used until now, at `access`. */
  | { kind: 'let'; device: string; access: AccessPresetFields }
  | { kind: 'policy'; device: string; change: RemoteDevicePolicyChange }
  | { kind: 'block'; device: string; blocked: boolean }
  /** Exactly `botIds`, of the bots the caller reaches, are on for the device from here on; with none, no bot at all is. */
  | { kind: 'bots'; device: string; botIds: string[] }
  | { kind: 'remove'; device: string }
  | { kind: 'workOnThreads'; enabled: boolean }

/**
 * Whether a write ends the caller's own Full control there: its own row stops being Full or is blocked or removed, or
 * "Let my other devices work here" turns off. Only that computer can give it back, so the target refuses it unless a
 * person confirmed it. Run on the target with its own rows.
 */
export function cutsCaller(operation: RemoteDevicesOperation, caller: string, callerPolicy: BridgeNodePolicy): boolean {
  switch (operation.kind) {
    // The caller is let in already, and this is only for a device that is not.
    case 'let':
    // Never of the caller's own list (`DevicesHost`), and it is no part of Full control.
    case 'bots':
      return false
    case 'workOnThreads':
      return !operation.enabled
    case 'remove':
      return operation.device === caller
    case 'block':
      return operation.device === caller && operation.blocked
    case 'policy':
      return operation.device === caller && accessPresetOf({ ...callerPolicy, ...operation.change }) !== 'full'
  }
}
