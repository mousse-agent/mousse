/**
 * Internal adapter over GroupService's `groups.account` managed operation (mousse-spaces#231,
 * `docs/groups-account-devices-client.md` at `cd89ca01`).
 *
 * Never exposed to a renderer window (`ManagedOp`). All encodings match the client contract:
 * - `groupId`: local profile handle;
 * - `group`, `member`, `device`, `tag`, `tagKeyId`, `ticketId`: 16-byte lowercase hex (32 chars);
 * - `secret`, `challenge`: 32-byte lowercase hex (64 chars);
 * - `list`, each entry of `chain` (generation 1 first), `binding`, `envelope`, `deviceKey`:
 *   base64url without padding of the exact bytes.
 */

import { DomainRpcError } from '../../protocol/domainRegistry'
import type { GroupSendGuard, GroupService } from '../GroupService'
import {
  ACCOUNT_DEVICES_CAPABILITY,
  type AccountDevicesClientPort,
  type ProvisionalRedeemReply,
  type ProvisionalRefreshReply
} from './ports'

/**
 * Flipped to `true` in the pin-bump commit once `native/spaces-client/SPACES_COMMIT` includes
 * `mousse-spaces#261` (`groups.features { groupId, accountDevices: true }`). Never send the opt-in
 * field to older clients, which refuse it.
 */
export const GROUPS_FEATURES_ACCOUNT_DEVICES_OPT_IN = false

const hasValidFeatureMethods = (reply: Record<string, unknown>): boolean =>
  Array.isArray(reply.methods) && reply.methods.every((item) => typeof item === 'string')

/**
 * Reads whether a Group's server echoed `account-devices` via `groups.features` (`mousse-spaces#261`).
 * - When `optIn` is `false`, sends `{ groupId }` with no `accountDevices` field, keeps today's
 *   `methods` reply validation, and returns `[]` (gate off).
 * - When `optIn` is `true`, sends `{ groupId, accountDevices: true }` and requires
 *   `reply.accountDevices` to be a boolean (missing or non-boolean fails closed to `[]`).
 */
export async function readGroupAccountDevicesFeatures(
  groups: GroupsAccountRunner,
  groupId: string,
  optIn: boolean = GROUPS_FEATURES_ACCOUNT_DEVICES_OPT_IN
): Promise<readonly string[]> {
  const input: Record<string, unknown> = optIn ? { groupId, accountDevices: true } : { groupId }
  const reply = await groups.managed('groups.features', input)
  if (!hasValidFeatureMethods(reply)) throw invalidReply()
  if (!optIn) return []
  if (typeof reply.accountDevices !== 'boolean') return []
  return reply.accountDevices ? [ACCOUNT_DEVICES_CAPABILITY] : []
}

export type SignoutPlan =
  | { readonly kind: 'none' }
  | { readonly kind: 'transfer'; readonly successor: string; readonly acceptance: string }
  | { readonly kind: 'delete' }

export interface RegisterAccountInput {
  readonly groupId: string
  readonly tag: string
  readonly tagKeyId: string
  readonly binding: string
  readonly list: string
  readonly chain: readonly string[]
}

export interface RegisterAccountReply {
  readonly groupId: string
  readonly group: string
  readonly member: string
  readonly device: string
  readonly freshUntil: number | null
}

export interface RefreshAccountInput {
  readonly groupId: string
  readonly list: string
  readonly chain: readonly string[]
}

export interface RefreshAccountReply {
  readonly groupId: string
  readonly group: string
  readonly freshUntil: number | null
}

export interface IssueTicketInput {
  readonly groupId: string
  readonly tag: string
  readonly ticketId: string
  readonly secret: string
}

export interface IssueTicketReply {
  readonly groupId: string
  readonly group: string
  readonly ticketId: string
}

export interface ChallengeInput {
  readonly operationId: string
  readonly group: string
  readonly member: string
  readonly server: string
  readonly ticketId: string
}

export interface ChallengeReply {
  readonly operationId: string
  readonly group: string
  readonly challenge: string
  readonly expires: number
  readonly deviceKey: string
}

export interface RedeemInput {
  readonly operationId: string
  readonly group: string
  readonly member: string
  readonly server: string
  readonly ticketId: string
  readonly secret: string
  readonly list: string
  readonly chain: readonly string[]
  readonly binding: string
  /** Omitted on a lost-reply retry (with the same `operationId`). */
  readonly envelope?: string
}

export interface RedeemReply {
  readonly operationId: string
  /** Present only when `state === 'active'`. */
  readonly groupId?: string
  readonly group: string
  readonly member: string
  readonly device: string
  readonly state: 'active' | 'suspended' | 'revoked'
  readonly freshUntil: number | null
}

export interface RemoveAccountInput {
  readonly groupId: string
  readonly tag: string
}

export interface RemoveAccountReply {
  readonly groupId: string
  readonly group: string
  /** Revoked device id (32 lowercase hex chars), or `null` when none was revoked (`mousse-spaces#236`). */
  readonly revoked: string | null
}

export interface SignoutCheckInput {
  readonly groupId: string
  readonly plan: SignoutPlan
}

export interface SignoutCheckReply {
  readonly groupId: string
  readonly group: string
  readonly ready: boolean
  readonly stranded: readonly string[]
}

export interface SignoutRevokeInput {
  readonly group: string
  readonly server: string
  readonly handoff: boolean
}

export interface SignoutRevokeReply {
  readonly group: string
  readonly state: 'revoked' | 'handoff_needed'
  readonly stranded: readonly string[]
}

export type GroupsAccountRunner = Pick<GroupService, 'managed'>

const invalidReply = () => new DomainRpcError('unavailable', 'Group request could not be completed')

const HEX_16_BYTES = /^[0-9a-f]{32}$/

const isString = (value: unknown): value is string => typeof value === 'string' && value.length > 0
const isNullableNumber = (value: unknown): value is number | null =>
  value === null || (typeof value === 'number' && Number.isFinite(value))
const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === 'string')

export class GroupsAccountClient {
  constructor(private readonly groups: GroupsAccountRunner) {}

  async register(input: RegisterAccountInput, guard?: GroupSendGuard): Promise<RegisterAccountReply> {
    const reply = await this.call({
      action: 'register',
      groupId: input.groupId,
      tag: input.tag,
      tagKeyId: input.tagKeyId,
      binding: input.binding,
      list: input.list,
      chain: [...input.chain]
    }, guard)
    if (
      !isString(reply.groupId) ||
      !isString(reply.group) ||
      !isString(reply.member) ||
      !isString(reply.device) ||
      !isNullableNumber(reply.freshUntil)
    ) {
      throw invalidReply()
    }
    return {
      groupId: reply.groupId,
      group: reply.group,
      member: reply.member,
      device: reply.device,
      freshUntil: reply.freshUntil
    }
  }

  async refresh(input: RefreshAccountInput, guard?: GroupSendGuard): Promise<RefreshAccountReply> {
    const reply = await this.call({
      action: 'refresh',
      groupId: input.groupId,
      list: input.list,
      chain: [...input.chain]
    }, guard)
    if (!isString(reply.groupId) || !isString(reply.group) || !isNullableNumber(reply.freshUntil)) {
      throw invalidReply()
    }
    return { groupId: reply.groupId, group: reply.group, freshUntil: reply.freshUntil }
  }

  async issue(input: IssueTicketInput, guard?: GroupSendGuard): Promise<IssueTicketReply> {
    const reply = await this.call({
      action: 'issue',
      groupId: input.groupId,
      tag: input.tag,
      ticketId: input.ticketId,
      secret: input.secret
    }, guard)
    if (!isString(reply.groupId) || !isString(reply.group) || !isString(reply.ticketId)) {
      throw invalidReply()
    }
    return { groupId: reply.groupId, group: reply.group, ticketId: reply.ticketId }
  }

  async challenge(input: ChallengeInput, guard?: GroupSendGuard): Promise<ChallengeReply> {
    const reply = await this.call({
      action: 'challenge',
      operationId: input.operationId,
      group: input.group,
      member: input.member,
      server: input.server,
      ticketId: input.ticketId
    }, guard)
    if (
      !isString(reply.operationId) ||
      !isString(reply.group) ||
      !isString(reply.challenge) ||
      typeof reply.expires !== 'number' ||
      !Number.isFinite(reply.expires) ||
      !isString(reply.deviceKey)
    ) {
      throw invalidReply()
    }
    return {
      operationId: reply.operationId,
      group: reply.group,
      challenge: reply.challenge,
      expires: reply.expires,
      deviceKey: reply.deviceKey
    }
  }

  async redeem(input: RedeemInput, guard?: GroupSendGuard): Promise<RedeemReply> {
    const wire: Record<string, unknown> = {
      action: 'redeem',
      operationId: input.operationId,
      group: input.group,
      member: input.member,
      server: input.server,
      ticketId: input.ticketId,
      secret: input.secret,
      list: input.list,
      chain: [...input.chain],
      binding: input.binding
    }
    // Omit `envelope` completely on a retry after a lost reply.
    if (input.envelope !== undefined) wire.envelope = input.envelope

    const reply = await this.call(wire, guard)
    if (
      !isString(reply.operationId) ||
      !isString(reply.group) ||
      !isString(reply.member) ||
      !isString(reply.device) ||
      (reply.state !== 'active' && reply.state !== 'suspended' && reply.state !== 'revoked') ||
      !isNullableNumber(reply.freshUntil) ||
      (reply.state === 'active' && !isString(reply.groupId)) ||
      (reply.groupId !== undefined && !isString(reply.groupId))
    ) {
      throw invalidReply()
    }
    return {
      operationId: reply.operationId,
      ...(reply.groupId !== undefined ? { groupId: reply.groupId } : {}),
      group: reply.group,
      member: reply.member,
      device: reply.device,
      state: reply.state,
      freshUntil: reply.freshUntil
    }
  }

  async remove(input: RemoveAccountInput, guard?: GroupSendGuard): Promise<RemoveAccountReply> {
    const reply = await this.call({
      action: 'remove',
      groupId: input.groupId,
      tag: input.tag
    }, guard)
    const keys = Object.keys(reply)
    if (
      keys.length !== 3 ||
      !Object.hasOwn(reply, 'groupId') ||
      !Object.hasOwn(reply, 'group') ||
      !Object.hasOwn(reply, 'revoked') ||
      !isString(reply.groupId) ||
      !isString(reply.group) ||
      !(reply.revoked === null || (typeof reply.revoked === 'string' && HEX_16_BYTES.test(reply.revoked)))
    ) {
      throw invalidReply()
    }
    return {
      groupId: reply.groupId,
      group: reply.group,
      revoked: reply.revoked
    }
  }

  async signoutCheck(input: SignoutCheckInput, guard?: GroupSendGuard): Promise<SignoutCheckReply> {
    const reply = await this.call({
      action: 'signout.check',
      groupId: input.groupId,
      plan: input.plan
    }, guard)
    if (
      !isString(reply.groupId) ||
      !isString(reply.group) ||
      typeof reply.ready !== 'boolean' ||
      !isStringArray(reply.stranded)
    ) {
      throw invalidReply()
    }
    return {
      groupId: reply.groupId,
      group: reply.group,
      ready: reply.ready,
      stranded: reply.stranded
    }
  }

  async signoutRevoke(input: SignoutRevokeInput, guard?: GroupSendGuard): Promise<SignoutRevokeReply> {
    const reply = await this.call({
      action: 'signout.revoke',
      group: input.group,
      server: input.server,
      handoff: input.handoff
    }, guard)
    if (
      !isString(reply.group) ||
      (reply.state !== 'revoked' && reply.state !== 'handoff_needed') ||
      !isStringArray(reply.stranded)
    ) {
      throw invalidReply()
    }
    return {
      group: reply.group,
      state: reply.state,
      stranded: reply.stranded
    }
  }

  private async call(input: Record<string, unknown>, guard?: GroupSendGuard): Promise<Record<string, unknown>> {
    if (guard && !guard.still()) throw invalidReply()
    const reply = await this.groups.managed('groups.account', input, guard)
    if (guard && !guard.still()) throw invalidReply()
    return reply
  }
}

export interface GroupsAccountClientPortContext {
  /** Resolves the stable `(operationId, group, server)` target for a pending ticket. */
  resolveTarget(input: { readonly groupId: string; readonly memberId: string; readonly ticketId: string }): {
    readonly operationId: string
    readonly group: string
    readonly server: string
  }
  /** Scope/epoch guard; stale replies are ignored/refused when this returns `false`. */
  readonly still?: () => boolean
}

function errorCodeOf(error: unknown): string {
  return error instanceof DomainRpcError ? error.code : 'unavailable'
}

/** Implements `AccountDevicesClientPort` over `GroupService.managed('groups.account', ...)`. */
export function createGroupsAccountClientPort(
  groups: GroupsAccountRunner,
  context: GroupsAccountClientPortContext
): AccountDevicesClientPort {
  const client = new GroupsAccountClient(groups)
  const guard: GroupSendGuard | undefined = context.still ? { still: context.still } : undefined

  const refreshViaAccount = async (input: {
    readonly groupId: string
    readonly list: string
    readonly chain: readonly string[]
  }): Promise<ProvisionalRefreshReply> => {
    if (guard && !guard.still()) return { ok: false, error: 'stale_scope' }
    try {
      const reply = await client.refresh(input, guard)
      if (guard && !guard.still()) return { ok: false, error: 'stale_scope' }
      if (reply.freshUntil === null) return { ok: false, error: 'suspended' }
      return { ok: true, state: 'ok', freshUntil: reply.freshUntil }
    } catch (error) {
      if (guard && !guard.still()) return { ok: false, error: 'stale_scope' }
      return { ok: false, error: errorCodeOf(error) }
    }
  }

  return {
    async requestTicketChallenge(input) {
      const target = context.resolveTarget(input)
      const reply = await client.challenge({
        operationId: target.operationId,
        group: target.group,
        member: input.memberId,
        server: target.server,
        ticketId: input.ticketId
      }, guard)
      return { challenge: reply.challenge, expiresAt: reply.expires }
    },

    async redeemDeviceTicket(input): Promise<ProvisionalRedeemReply> {
      if (guard && !guard.still()) return { ok: false, error: 'stale_scope' }
      const target = context.resolveTarget(input)
      try {
        const reply = await client.redeem({
          operationId: target.operationId,
          group: target.group,
          member: input.memberId,
          server: target.server,
          ticketId: input.ticketId,
          secret: input.secret,
          list: input.list,
          chain: input.chain,
          binding: input.binding,
          ...(input.envelope !== undefined ? { envelope: input.envelope } : {})
        }, guard)
        if (guard && !guard.still()) return { ok: false, error: 'stale_scope' }
        if (reply.state === 'active') {
          return {
            ok: true,
            mode: 'session',
            deviceId: reply.device,
            freshUntil: reply.freshUntil
          }
        }
        return {
          ok: true,
          mode: 'identity_only',
          deviceId: reply.device,
          freshUntil: null
        }
      } catch (error) {
        if (guard && !guard.still()) return { ok: false, error: 'stale_scope' }
        return { ok: false, error: errorCodeOf(error) }
      }
    },

    refreshAccountDevice: refreshViaAccount,
    // Per `spaces-account.rs`, `refresh` uses `account.open` automatically when suspended.
    openAccountDevice: refreshViaAccount,

    async readMemberRights(input) {
      if (guard && !guard.still()) throw invalidReply()
      await groups.managed('groups.rights.read', { groupId: input.groupId }, guard)
    }
  }
}
