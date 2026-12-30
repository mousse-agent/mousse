/**
 * Capability check and PROVISIONAL port interfaces for self-hosted account-wide Group membership
 * (mousse-spaces #156, `docs/groups-account-devices.md` at 99eaf19).
 *
 * Nothing here is wired into the live desktop app yet. Both the bundled Spaces client ops and the
 * Net helper ops remain unbuilt; final shapes will follow Spaces' client PR and Net PRs #232/#233.
 */

import { packagedBuild } from '../../netEngine/limits'
import type { EngineFeature } from '../../../shared/netEngine/local'

export const ACCOUNT_DEVICES_CAPABILITY = 'account-devices' as const
export const GROUPS_SLOTS_HELPER_FEATURE = 'groups-slots' as const satisfies EngineFeature
export const ACCOUNT_DEVICES_TEST_ENABLE_ENV = 'MOUSSE_TEST_ENABLE_ACCOUNT_DEVICES' as const

/**
 * Desktop capability check for self-hosted account-wide Group membership.
 * Always `false` in production defaults and in packaged builds (`app.asar`). Only an explicit
 * `MOUSSE_TEST_ENABLE_ACCOUNT_DEVICES=1` in an unpackaged build (bench or tests) enables it.
 */
export function isAccountDevicesEnabled(options?: {
  readonly env?: NodeJS.ProcessEnv
  readonly packaged?: boolean
}): boolean {
  const packaged = options?.packaged ?? packagedBuild()
  if (packaged) return false
  const env = options?.env ?? process.env
  return env[ACCOUNT_DEVICES_TEST_ENABLE_ENV] === '1'
}

export function canUseAccountDevices(
  serverFeatures: readonly string[],
  /** Pass `HelperConnection.features()` (filtered through `ENGINE_FEATURES`), never raw hello JSON. */
  helperFeatures: readonly EngineFeature[],
  desktopEnabled: boolean = isAccountDevicesEnabled()
): boolean {
  return (
    desktopEnabled &&
    serverFeatures.includes(ACCOUNT_DEVICES_CAPABILITY) &&
    helperFeatures.includes(GROUPS_SLOTS_HELPER_FEATURE)
  )
}

/**
 * Scope carried by every helper reply and event.
 * - `account`: 16-byte SHA-256 prefix of the account identifier, lowercase hex (32 chars).
 * - `link`: monotonic helper link generation.
 */
export interface HelperScope {
  readonly account: string
  readonly link: number
}

const ACCOUNT_PREFIX_HEX = /^[0-9a-f]{32}$/

export function isValidAccountPrefix(value: unknown): value is string {
  return typeof value === 'string' && ACCOUNT_PREFIX_HEX.test(value)
}

export function isValidLinkGeneration(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0
}

/**
 * Single check deciding whether a helper reply or event belongs to the active account and link.
 * Anything from a stale account or helper link generation must be dropped.
 */
export function isCurrentHelperScope(
  message: Partial<HelperScope>,
  expected: HelperScope
): boolean {
  return (
    isValidAccountPrefix(expected.account) &&
    isValidLinkGeneration(expected.link) &&
    message.account === expected.account &&
    message.link === expected.link
  )
}

// --- PROVISIONAL Net helper port (shapes per Net owner note; final after Net #232/#233) ---

export interface HelperFreshListOk extends HelperScope {
  readonly state: 'ok'
  readonly fresh: true
  /** Base64url without padding of the exact Plus list bytes; passed through unchanged. */
  readonly list: string
  /** Base64url without padding of each Plus chain link (generation 1 first); passed through unchanged. */
  readonly chain: readonly string[]
  readonly not_after: number
  readonly order: { readonly epoch: number; readonly sequence: number }
  readonly list_issued_at: number
  readonly issued_at: number
  readonly verified_online_at: number
  /** Base64url without padding `mousse-plus-fresh-v1` proof bound to the requested challenge. */
  readonly fresh_envelope: string
}

export interface HelperListStateReply<S extends string> extends HelperScope {
  readonly state: S
}

/**
 * Helper `account.groups.list{fresh}` reply shapes (matched against Net `2ec267bb7a`).
 * Note: there is NO helper `fresh_proof_invalid` state; that code comes only from the Groups server on redeem.
 */
export type HelperFreshListReply =
  | HelperFreshListOk
  | HelperListStateReply<'unavailable'>
  | HelperListStateReply<'invalid_challenge'>
  | HelperListStateReply<'bad_request'>
  | HelperListStateReply<'key_changed'>
  | HelperListStateReply<'none'>
  | HelperListStateReply<'expired'>

export interface HelperRefreshListOk extends HelperScope {
  readonly state: 'ok'
  /** Base64url without padding of the exact Plus list bytes; passed through unchanged. */
  readonly list: string
  /** Base64url without padding of each Plus chain link (generation 1 first); passed through unchanged. */
  readonly chain: readonly string[]
  readonly not_after: number
  readonly order: { readonly epoch: number; readonly sequence: number }
  readonly list_issued_at: number
  readonly verified_online_at: number
}

export type HelperRefreshListReply =
  | HelperRefreshListOk
  | HelperListStateReply<'unavailable'>
  | HelperListStateReply<'key_changed'>
  | HelperListStateReply<'none'>
  | HelperListStateReply<'expired'>

/** PROVISIONAL: `binding` is base64url without padding of the exact Plus/Net bytes; exact shape pending Net #232/#233. */
export type HelperBindReply =
  | ({ readonly state: 'ok'; readonly binding: string } & HelperScope)
  | ({ readonly state: 'unavailable' | 'key_changed' | 'none' } & HelperScope)

/** PROVISIONAL: exact shape of book entry fields is pending Net #232/#233. */
export interface ProvisionalSlotEntry {
  readonly group: string
  readonly member: string
  readonly descriptor: string
  readonly tagKey: string
}

/** PROVISIONAL: exact shape of `groups.slots.publish` reply is pending Net #232/#233. */
export type HelperPublishSlotsReply =
  | ({ readonly state: 'ok' } & HelperScope)
  | ({ readonly state: 'quota' | 'unavailable' | 'key_changed' | 'none' } & HelperScope)

/** PROVISIONAL: exact shape of `groups.slots.read` reply is pending Net #232/#233. */
export type HelperReadSlotsReply =
  | ({ readonly state: 'ok'; readonly offers: readonly ProvisionalSlotOffer[] } & HelperScope)
  | ({ readonly state: 'unavailable' | 'key_changed' | 'none' } & HelperScope)

/** PROVISIONAL: exact decoded offer shape from helper is pending Net #232/#233. */
export interface ProvisionalSlotOffer {
  readonly writer: string
  readonly seq: number
  readonly groupId: string
  readonly memberId: string
  readonly ticketId: string
  readonly secret: string
  readonly descriptor: string
  readonly tagKey: string
}

export type HelperAccountDevicesEvent =
  | ({
      readonly kind: 'groups.slots.changed'
      readonly writer: string
      /** `null` for a connect-time catch-up event. */
      readonly seq: number | null
    } & HelperScope)
  | ({
      readonly kind: 'account.groups.list'
      readonly state: 'changed'
    } & HelperScope)

/**
 * PROVISIONAL port for the unbuilt Net helper ops:
 * - `account.groups.list{fresh}`
 * - `account.groups.list{}`
 * - `account.groups.bind{group, device_key}`
 * - `groups.slots.publish{entries, issued}`
 * - `groups.slots.read{}`
 * - events `groups.slots.changed{writer, seq|null, account, link}` and
 *   `account.groups.list{state:"changed", account, link}`
 */
export interface AccountDevicesHelperPort {
  listFresh(input: { readonly fresh: string }): Promise<HelperFreshListReply>
  listRefresh(): Promise<HelperRefreshListReply>
  bind(input: { readonly group: string; readonly device_key: string }): Promise<HelperBindReply>
  publishSlots(input: {
    readonly entries: readonly ProvisionalSlotEntry[]
    readonly issued: readonly string[]
  }): Promise<HelperPublishSlotsReply>
  readSlots(): Promise<HelperReadSlotsReply>
  subscribe(listener: (event: HelperAccountDevicesEvent) => void): () => void
}

// --- PROVISIONAL bundled Spaces client port (op names NOT finalized; pending Spaces client PR) ---

export interface ProvisionalTicketChallengeReply {
  /** 32-byte server challenge, lowercase hex (64 chars). */
  readonly challenge: string
  /** Unix ms when this challenge expires (~10 minutes after issue). */
  readonly expiresAt: number
}

export type ProvisionalServerErrorCode =
  | 'issuer_suspended'
  | 'fresh_proof_invalid'
  | 'current_list_needed'
  | 'ticket_unknown'
  | 'tag_key_mismatch'
  | 'handoff_needed'
  | 'access_denied'
  | 'suspended'
  | 'revoked'
  | 'denied'
  | 'unsupported'
  | 'unreachable'
  | 'invalid'
  | 'storage_unavailable'
  | 'id_conflict'

export type ProvisionalRedeemReply =
  | {
      readonly ok: true
      readonly mode: 'session' | 'identity_only'
      readonly deviceId: string
      /** Unix ms when active, or `null` when not active. */
      readonly freshUntil: number | null
    }
  | {
      readonly ok: false
      /** Stable server `error.code` string. Never triggers an unlink. */
      readonly error: ProvisionalServerErrorCode | string
    }

export type ProvisionalRefreshReply =
  | {
      readonly ok: true
      readonly state: 'ok'
      readonly freshUntil: number
    }
  | {
      readonly ok: false
      /** Stable server `error.code` string. Never triggers an unlink. */
      readonly error: ProvisionalServerErrorCode | string
    }

/**
 * Internal port over the bundled Spaces client's `groups.account` operation (mousse-spaces#231,
 * `docs/groups-account-devices-client.md` at `cd89ca01`). Method names stay internal and are never
 * exposed to a renderer window.
 *
 * Encodings: `list`, each entry of `chain` (generation 1 first), `binding`, and `envelope` are
 * base64url without padding of the exact Plus/Net bytes (passed through unchanged).
 * `group`, `member`, `ticketId`, and `challenge` stay lowercase hex.
 */
export interface AccountDevicesClientPort {
  requestTicketChallenge(input: {
    readonly groupId: string
    readonly memberId: string
    readonly ticketId: string
  }): Promise<ProvisionalTicketChallengeReply>
  redeemDeviceTicket(input: {
    readonly groupId: string
    readonly memberId: string
    readonly ticketId: string
    readonly secret: string
    /** Base64url without padding. */
    readonly list: string
    /** Base64url without padding, generation 1 first. */
    readonly chain: readonly string[]
    /** Base64url without padding. */
    readonly binding: string
    /** Base64url without padding `mousse-plus-fresh-v1` proof; omitted on lost-reply retry. */
    readonly envelope?: string
  }): Promise<ProvisionalRedeemReply>
  refreshAccountDevice(input: {
    readonly groupId: string
    /** Base64url without padding. */
    readonly list: string
    /** Base64url without padding, generation 1 first. */
    readonly chain: readonly string[]
  }): Promise<ProvisionalRefreshReply>
  openAccountDevice(input: {
    readonly groupId: string
    /** Base64url without padding. */
    readonly list: string
    /** Base64url without padding, generation 1 first. */
    readonly chain: readonly string[]
  }): Promise<ProvisionalRefreshReply>
  readMemberRights(input: { readonly groupId: string }): Promise<void>
}
