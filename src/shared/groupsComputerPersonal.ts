/**
 * Local-window methods on the asking computer (A) for listing and adding a personal bot that lives on another of the
 * owner's computers on the same Mousse ID (docs/plans/groups-add-bot-from-any-computer.md, slice 3).
 *
 * These methods are strictly local-window-only (never routed, never callable by agents or bridge callers). They proxy
 * `groups.computer.personal.list` and `groups.computer.personal.add` to the bot's computer (B).
 */
import type { BotRights, GroupPermissionCalls, JoinableBot } from './groupPermissions'

export const GROUPS_COMPUTER_LOCAL_METHODS = [
  'groups.computers.list',
  'groups.computers.bots.list',
  'groups.computers.bots.add',
  'groups.computers.pending.list'
] as const

export type GroupsComputerLocalMethod = (typeof GROUPS_COMPUTER_LOCAL_METHODS)[number]

/** A same-Mousse-ID computer that offers (or may offer once probed/back online) `groups.computer.personal.list` v1. */
export interface GroupAccountComputer {
  node: string
  /** Verified stable computer ID (`accountComputerPairing.device`), when known. */
  device?: string
  name: string
  offline: boolean
  /** True while this computer's capability probe is still in flight. */
  probing?: boolean
}

export type GroupComputerBotsState = 'ok' | 'offline' | 'not_in_group' | 'not_available'

/** Per-computer list reply returned to the window so rows fill progressively. */
export interface GroupComputerBotsResult {
  node: string
  computer: string
  groupId: string
  spaceId?: string
  state: GroupComputerBotsState
  /** Opaque account hash the answer belongs to (never an email or raw ID). */
  account?: string
  snapshotId?: string
  rolesVersion?: number
  bots?: JoinableBot[]
  /** B's permission template with B's per-device `groupId` omitted. */
  template?: Omit<BotRights, 'groupId' | 'botId' | 'version'>
  /** True when the computer is known to still be joining this Group. */
  joining?: boolean
}

export type GroupComputerAddRequest = GroupPermissionCalls['groups.personal.add'][0]

/** Wire shape sent from A to B: uses cross-device `spaceId`, never A's per-device `groupId`. */
export type GroupComputerWireListRequest = { spaceId: string }
export type GroupComputerWireAddRequest = Omit<GroupComputerAddRequest, 'groupId'> & { spaceId: string }

export type GroupComputerAddResult =
  | { state: 'added'; botId: string; opId: string; node: string; computer: string }
  | { state: 'refused'; reason: string; opId: string; node: string; computer: string }
  | { state: 'unknown'; opId: string; node: string; computer: string }
  | { state: 'not_in_group'; opId: string; node: string; computer: string; joining?: boolean }
  | { state: 'offline'; opId: string; node: string; computer: string }
  | { state: 'not_available'; opId: string; node: string; computer: string }

/** A saved remote add request waiting for a terminal answer or reconnect retry. */
export interface PendingComputerAdd {
  node: string
  computer: string
  spaceId: string
  request: GroupComputerAddRequest
  createdAt: number
  state: 'pending' | 'unknown'
}

/** Terminal outcome of a recently completed remote add (so open sheets reconcile after background recovery). */
export interface RecentComputerAddOutcome {
  node: string
  computer: string
  groupId: string
  spaceId: string
  opId: string
  mousseBotId: string
  state: 'added' | 'refused' | 'not_in_group' | 'not_available'
  botId?: string
  reason?: string
  joining?: boolean
}

export type GroupComputerCalls = {
  'groups.computers.list': [Record<string, never>, { account: string | null; computers: GroupAccountComputer[] }]
  'groups.computers.bots.list': [{ groupId: string; spaceId: string; node: string }, GroupComputerBotsResult]
  'groups.computers.bots.add': [{ node: string; spaceId: string; request: GroupComputerAddRequest }, GroupComputerAddResult]
  'groups.computers.pending.list': [{ groupId?: string }, { account: string | null; pending: PendingComputerAdd[]; outcomes?: RecentComputerAddOutcome[] }]
}
