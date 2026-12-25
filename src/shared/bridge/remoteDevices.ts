/**
 * Settings → Devices of another of the user's computers: what that computer shows of its own Devices page to this one
 * (`devices.read`), and the changes it takes from it (`devices.let`, `devices.policy`, `devices.block`,
 * `devices.remove`, `devices.workOnThreads`). The computer that is read decides everything here, from its own policy row for the caller
 * (`devicesAccess`); this computer only shows what it answered.
 */
import { accessPresetOf, type AccessPresetFields } from '../net/accessPresets'
import type { AgentReach, BridgeNodePolicy } from '../net/local'
import type { PermissionMode } from '../permissionMode'

/** The routed rows: one read and one durable write per owner operation. */
export const REMOTE_DEVICES_METHODS = [
  'devices.read',
  'devices.let',
  'devices.policy',
  'devices.block',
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

/** One device of that computer's list, as its page shows it. Never its keys, addresses, routes, SSH records or invitations. */
export interface RemoteDevice {
  device: string
  name: string
  kind: 'computer' | 'phone'
  /** Which way the pairing works there: `in`, it uses that computer; `out`, that computer uses it. */
  direction: 'both' | 'in' | 'out'
  online: boolean
  version?: string
  platform?: string
  /** What that computer lets this device do there. */
  policy: BridgeNodePolicy
  /** The revision of `policy` there; a write names the one it saw. */
  revision: string
  /** This row is the computer that reads it. */
  caller?: true
  /** Its removal there started and has not finished (Remove again finishes it). */
  removing?: true
}

/** That computer's Devices page for this one. */
export interface RemoteDevicesView {
  v: 1
  level: Exclude<RemoteDevicesLevel, 'none'>
  devices: RemoteDevice[]
  /** "Let my other devices work here" there, and its revision. */
  workOnThreads: { on: boolean; revision: string }
}

/** The answer to a write: what that computer holds now. `applied: false` is saved there but not applied yet. */
export interface RemoteDevicesReceipt {
  applied: boolean
  /** The row as it is stored now (none after Remove). */
  device?: RemoteDevice
  removed?: true
  /** Remove started but did not finish there: the row stays, `removing`, until Remove again finishes it. */
  removing?: true
  workOnThreads?: { on: boolean; revision: string }
  /** The change ended the caller's own Full control there (it was confirmed): later reads of the page are refused. */
  cut?: true
}

/** Refusal codes a write gets from that computer besides the usual ones. */
export const DEVICES_CHANGED_THERE = 'changed_there'
export const DEVICES_NEEDS_CONFIRM = 'needs_confirm'

/** A short, stable revision of a value (FNV-1a over its JSON), the same on both computers. */
export function shortRevision(value: unknown): string {
  const text = JSON.stringify(value)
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

export const workOnThreadsRevision = (on: boolean): string => shortRevision(['workOnThreads', on])

/** A write the target is about to apply, as `cutsCaller` reads it. */
export type RemoteDevicesOperation =
  /** Lets in a device that computer only used until now, at `access`. */
  | { kind: 'let'; device: string; access: AccessPresetFields }
  | { kind: 'policy'; device: string; change: RemoteDevicePolicyChange }
  | { kind: 'block'; device: string; blocked: boolean }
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
