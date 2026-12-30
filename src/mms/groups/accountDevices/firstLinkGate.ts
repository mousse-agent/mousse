/**
 * First-link freshness gate and F3 refresh checks for self-hosted account-wide Group membership.
 *
 * Verifier responsibilities (no trusted account key on desktop):
 * - Net helper (`crates/mousse-helper/src/plus/account.rs`, `groups_list_fresh`): advances the
 *   account key pinned at link time (first-use pin, then chained rotations; `key_changed` on break),
 *   runs `verify_list`, then runs `verify_fresh(proof, list, challenge, pin, endpoint, now, skew)`.
 *   A missing or bad proof returns `unavailable`; a link change mid-fetch returns `NotLinked`.
 * - Groups server: verifies the list, chain, challenge, and `mousse-plus-fresh-v1` proof again on
 *   `Login::DeviceTicket` redemption. Access starts only after a successful server redeem.
 * - Desktop (this module): has no trusted account key and verifies no signatures. Checks only
 *   helper `state === 'ok' && fresh === true`, matching `(account, link)`, canonical unpadded
 *   base64url encoding, `mousse-plus-fresh-v1` structure, challenge match,
 *   `listDigest = SHA-256(list)`, and unexpired challenge and list.
 */

import { createHash, timingSafeEqual } from 'node:crypto'
import { decodeCbor } from '../hosted/cbor'
import {
  isAccountDevicesEnabled,
  isCurrentHelperScope,
  type HelperFreshListReply,
  type HelperRefreshListReply,
  type HelperScope
} from './ports'

export const CHALLENGE_BYTES = 32
export const CHALLENGE_HEX = /^[0-9a-f]{64}$/
export const FRESH_ENVELOPE_DOMAIN = 'mousse-plus-fresh-v1'
const BASE64URL_NO_PAD_NON_EMPTY = /^[A-Za-z0-9_-]+$/

/** Decodes canonical base64url without padding; returns null on padding, wrong alphabet, or non-canonical bits. */
export function decodeBase64UrlNoPad(value: string): Buffer | null {
  if (!BASE64URL_NO_PAD_NON_EMPTY.test(value)) return null
  const decoded = Buffer.from(value, 'base64url')
  return decoded.toString('base64url') === value ? decoded : null
}

export type FreshEnvelopeBindingResult =
  | {
      readonly ok: true
      readonly issuedAtSec: number
      readonly keyIdHex: string
      readonly endpointHex: string
    }
  | {
      readonly ok: false
      readonly reason: string
    }

/**
 * Verifies the desktop-side encoding and binding of a `mousse-plus-fresh-v1` proof (no signature check;
 * signature verification belongs to the Net helper and the Groups server):
 * - `freshEnvelope`, `list`, and each link of `chain` (may be empty array) are non-empty canonical base64url without padding;
 * - `freshEnvelope` is canonical CBOR `{ 1: recordBytes, 2: signature64 }`;
 * - `recordBytes` is canonical CBOR `{ 1: "mousse-plus-fresh-v1", 2: keyId(8), 3: challenge(32),
 *   4: listDigest(32), 5: issuedAt(uint), 6: endpoint(16) }`;
 * - challenge matches `challengeHex` and `listDigest` matches `SHA-256(listBytes)`.
 */
export function verifyFreshEnvelopeBinding(input: {
  readonly freshEnvelope: string
  readonly list: string
  readonly chain: readonly string[]
  readonly challenge: string
}): FreshEnvelopeBindingResult {
  const envelopeBytes = decodeBase64UrlNoPad(input.freshEnvelope)
  const listBytes = decodeBase64UrlNoPad(input.list)
  const chainValid = Array.isArray(input.chain) && input.chain.every((link) => typeof link === 'string' && decodeBase64UrlNoPad(link) !== null)
  if (!envelopeBytes || !listBytes || !chainValid) {
    return { ok: false, reason: 'invalid_base64url' }
  }
  if (!CHALLENGE_HEX.test(input.challenge)) {
    return { ok: false, reason: 'challenge_invalid_format' }
  }

  let envelopeValue: unknown
  try {
    envelopeValue = decodeCbor(envelopeBytes)
  } catch {
    return { ok: false, reason: 'invalid_envelope_cbor' }
  }
  if (!(envelopeValue instanceof Map) || envelopeValue.size !== 2) {
    return { ok: false, reason: 'invalid_envelope_shape' }
  }
  const recordBytes = envelopeValue.get(1)
  const sigBytes = envelopeValue.get(2)
  if (!(recordBytes instanceof Uint8Array) || !(sigBytes instanceof Uint8Array) || sigBytes.byteLength !== 64) {
    return { ok: false, reason: 'invalid_envelope_shape' }
  }

  let recordValue: unknown
  try {
    recordValue = decodeCbor(recordBytes)
  } catch {
    return { ok: false, reason: 'invalid_record_cbor' }
  }
  if (!(recordValue instanceof Map) || recordValue.size !== 6) {
    return { ok: false, reason: 'invalid_record_shape' }
  }
  const domain = recordValue.get(1)
  const keyId = recordValue.get(2)
  const challengeBytes = recordValue.get(3)
  const listDigest = recordValue.get(4)
  const issuedAt = recordValue.get(5)
  const endpoint = recordValue.get(6)
  if (
    domain !== FRESH_ENVELOPE_DOMAIN ||
    !(keyId instanceof Uint8Array) || keyId.byteLength !== 8 ||
    !(challengeBytes instanceof Uint8Array) || challengeBytes.byteLength !== CHALLENGE_BYTES ||
    !(listDigest instanceof Uint8Array) || listDigest.byteLength !== 32 ||
    typeof issuedAt !== 'number' || !Number.isSafeInteger(issuedAt) || issuedAt < 0 ||
    !(endpoint instanceof Uint8Array) || endpoint.byteLength !== 16
  ) {
    return { ok: false, reason: 'invalid_record_fields' }
  }

  const expectedChallenge = Buffer.from(input.challenge, 'hex')
  if (!timingSafeEqual(challengeBytes, expectedChallenge)) {
    return { ok: false, reason: 'challenge_mismatch' }
  }

  const expectedDigest = createHash('sha256').update(listBytes).digest()
  if (!timingSafeEqual(listDigest, expectedDigest)) {
    return { ok: false, reason: 'list_digest_mismatch' }
  }

  return {
    ok: true,
    issuedAtSec: issuedAt,
    keyIdHex: Buffer.from(keyId).toString('hex'),
    endpointHex: Buffer.from(endpoint).toString('hex')
  }
}
export const MAX_LIST_LIFETIME_MS = 24 * 60 * 60 * 1000
export const F3_GRACE_MS = 24 * 60 * 60 * 1000
export const MAX_OFFLINE_ACCESS_MS = MAX_LIST_LIFETIME_MS + F3_GRACE_MS

const MAX_REMEMBERED_CHALLENGES = 512

export interface IssuedChallengeRecord {
  readonly memberId: string
  readonly ticketId: string
  readonly challenge: string
  readonly expiresAt: number
  readonly account: string
  readonly link: number
  consumed: boolean
  replaced: boolean
}

export type ChallengeRejection =
  | 'challenge_missing'
  | 'challenge_invalid_format'
  | 'challenge_mismatch'
  | 'challenge_replaced'
  | 'challenge_reused'
  | 'challenge_expired'
  | 'stale_scope'

const ticketSlot = (memberId: string, ticketId: string): string => `${memberId}:${ticketId}`

/**
 * Tracks single-use server challenges per `(memberId, ticketId)` within the active scope.
 * A newer challenge for the same `(memberId, ticketId)` replaces the prior open one.
 * Challenges are consumed ONLY on successful redemption — never on failure.
 */
export class TicketChallengeStore {
  private readonly activeByTicket = new Map<string, string>()
  private readonly byChallenge = new Map<string, IssuedChallengeRecord>()

  issue(input: {
    readonly memberId: string
    readonly ticketId: string
    readonly challenge: string
    readonly expiresAt: number
    readonly scope: HelperScope
  }): { readonly ok: true; readonly record: IssuedChallengeRecord } | { readonly ok: false; readonly reason: 'challenge_invalid_format' } {
    if (!CHALLENGE_HEX.test(input.challenge)) {
      return { ok: false, reason: 'challenge_invalid_format' }
    }
    const normalized = input.challenge.toLowerCase()
    const slot = ticketSlot(input.memberId, input.ticketId)
    const previous = this.activeByTicket.get(slot)
    if (previous && previous !== normalized) {
      const prevRecord = this.byChallenge.get(previous)
      if (prevRecord) prevRecord.replaced = true
    }
    const record: IssuedChallengeRecord = {
      memberId: input.memberId,
      ticketId: input.ticketId,
      challenge: normalized,
      expiresAt: input.expiresAt,
      account: input.scope.account,
      link: input.scope.link,
      consumed: false,
      replaced: false
    }
    this.byChallenge.set(normalized, record)
    this.activeByTicket.set(slot, normalized)
    this.pruneBounded()
    return { ok: true, record }
  }

  verify(input: {
    readonly memberId: string
    readonly ticketId: string
    readonly challenge: string
    readonly scope: HelperScope
    readonly now: number
  }): { readonly ok: true; readonly record: IssuedChallengeRecord } | { readonly ok: false; readonly reason: ChallengeRejection } {
    if (!CHALLENGE_HEX.test(input.challenge)) {
      return { ok: false, reason: 'challenge_invalid_format' }
    }
    const normalized = input.challenge.toLowerCase()
    const record = this.byChallenge.get(normalized)
    if (!record) return { ok: false, reason: 'challenge_missing' }
    if (!isCurrentHelperScope(record, input.scope)) return { ok: false, reason: 'stale_scope' }
    if (record.memberId !== input.memberId || record.ticketId !== input.ticketId) {
      return { ok: false, reason: 'challenge_mismatch' }
    }
    if (record.consumed) return { ok: false, reason: 'challenge_reused' }
    if (record.replaced) return { ok: false, reason: 'challenge_replaced' }
    if (!Number.isFinite(record.expiresAt) || input.now >= record.expiresAt) {
      return { ok: false, reason: 'challenge_expired' }
    }
    return { ok: true, record }
  }

  /** Marks a challenge consumed ONLY after redemption succeeded. */
  consume(challenge: string): boolean {
    const record = this.byChallenge.get(challenge.toLowerCase())
    if (!record || record.consumed) return false
    record.consumed = true
    const slot = ticketSlot(record.memberId, record.ticketId)
    if (this.activeByTicket.get(slot) === record.challenge) {
      this.activeByTicket.delete(slot)
    }
    return true
  }

  /** Drops all open and remembered challenges on sign-out, account switch, unlink, or `key_changed`. */
  clear(): void {
    this.activeByTicket.clear()
    this.byChallenge.clear()
  }

  private pruneBounded(): void {
    while (this.byChallenge.size > MAX_REMEMBERED_CHALLENGES) {
      const oldestKey = this.byChallenge.keys().next().value
      if (oldestKey === undefined) break
      const oldest = this.byChallenge.get(oldestKey)
      this.byChallenge.delete(oldestKey)
      if (oldest) {
        const slot = ticketSlot(oldest.memberId, oldest.ticketId)
        if (this.activeByTicket.get(slot) === oldestKey) {
          this.activeByTicket.delete(slot)
        }
      }
    }
  }
}

export type GateRefusalState =
  | 'disabled'
  | 'stale_scope'
  | 'plus_unreachable'
  | 'no_verified_list'
  | 'key_changed'
  | 'invalid_challenge'
  | 'bad_request'
  | 'cached_list_refused'
  | 'fresh_proof_invalid'
  | 'list_expired'
  | 'device_not_on_list'

export type FirstLinkGateResult =
  | {
      readonly allowed: true
      readonly state: 'allowed'
      readonly challenge: string
      readonly freshEnvelope: string
      readonly list: string
      readonly chain: readonly string[]
      readonly notAfter: number
      readonly verifiedOnlineAt: number
      readonly account: string
      readonly link: number
    }
  | {
      readonly allowed: false
      readonly state: GateRefusalState
      readonly reason: string
      readonly requestNewChallengeOnNextTrigger: boolean
    }

export interface FirstLinkGateInput {
  readonly memberId: string
  readonly ticketId: string
  readonly requestedChallenge: string
  /** Accepts either fresh or non-fresh reply shapes so cached/earlier-run lists are rejected explicitly. */
  readonly helperReply: HelperFreshListReply | HelperRefreshListReply | null | undefined
  readonly currentScope: HelperScope
  readonly challenges: TicketChallengeStore
  readonly now: number
  readonly deviceNamedAsComputer?: boolean
  readonly desktopEnabled?: boolean
}

/**
 * Gate for a computer's FIRST `Login::DeviceTicket` redemption.
 *
 * Refuses anything other than an online-verified `account.groups.list{fresh: challenge}` reply
 * in `state: "ok"` bound to an unexpired, unreplaced, unused challenge for THIS `(memberId, ticketId)`
 * from the active `(account, link)`. A list seen earlier in the process or loaded from cache never passes.
 */
export function evaluateFirstLinkGate(input: FirstLinkGateInput): FirstLinkGateResult {
  const enabled = input.desktopEnabled ?? isAccountDevicesEnabled()
  if (!enabled) {
    return { allowed: false, state: 'disabled', reason: 'account-devices capability is disabled', requestNewChallengeOnNextTrigger: false }
  }
  const reply = input.helperReply
  if (!reply) {
    return { allowed: false, state: 'no_verified_list', reason: 'no helper list reply', requestNewChallengeOnNextTrigger: false }
  }
  if (!isCurrentHelperScope(reply, input.currentScope)) {
    return { allowed: false, state: 'stale_scope', reason: 'helper reply account or link is stale', requestNewChallengeOnNextTrigger: false }
  }
  if (reply.state !== 'ok') {
    switch (reply.state) {
      case 'unavailable':
        return { allowed: false, state: 'plus_unreachable', reason: 'Plus is unreachable or proof missing/invalid', requestNewChallengeOnNextTrigger: true }
      case 'none':
        return { allowed: false, state: 'no_verified_list', reason: 'no online-verified list in this run', requestNewChallengeOnNextTrigger: false }
      case 'key_changed':
        return { allowed: false, state: 'key_changed', reason: 'account signing key changed', requestNewChallengeOnNextTrigger: false }
      case 'invalid_challenge':
        return { allowed: false, state: 'invalid_challenge', reason: 'helper rejected challenge', requestNewChallengeOnNextTrigger: false }
      case 'bad_request':
        return { allowed: false, state: 'bad_request', reason: 'helper rejected request', requestNewChallengeOnNextTrigger: false }
      case 'expired':
        return { allowed: false, state: 'list_expired', reason: 'list is past not_after', requestNewChallengeOnNextTrigger: false }
    }
  }

  // Never allow a list seen earlier in the process or without a fresh proof bound to this challenge.
  const isFresh = 'fresh' in reply && reply.fresh === true
  const freshEnvelope = 'fresh_envelope' in reply ? reply.fresh_envelope : undefined
  if (
    typeof reply.verified_online_at !== 'number' ||
    !Number.isFinite(reply.verified_online_at) ||
    reply.verified_online_at <= 0 ||
    !isFresh ||
    typeof freshEnvelope !== 'string' ||
    freshEnvelope.length === 0
  ) {
    return {
      allowed: false,
      state: 'cached_list_refused',
      reason: 'first link requires a fresh online proof for this challenge',
      requestNewChallengeOnNextTrigger: false
    }
  }

  const check = input.challenges.verify({
    memberId: input.memberId,
    ticketId: input.ticketId,
    challenge: input.requestedChallenge,
    scope: input.currentScope,
    now: input.now
  })
  if (!check.ok) {
    return {
      allowed: false,
      state: 'fresh_proof_invalid',
      reason: check.reason,
      requestNewChallengeOnNextTrigger: true
    }
  }

  // F3 grace never applies to first linking: list must be within its own lifetime.
  if (!Number.isFinite(reply.not_after) || input.now > reply.not_after) {
    return { allowed: false, state: 'list_expired', reason: 'list is past not_after', requestNewChallengeOnNextTrigger: false }
  }

  const bindingCheck = verifyFreshEnvelopeBinding({
    freshEnvelope,
    list: reply.list,
    chain: reply.chain,
    challenge: check.record.challenge
  })
  if (!bindingCheck.ok) {
    return {
      allowed: false,
      state: 'fresh_proof_invalid',
      reason: bindingCheck.reason,
      requestNewChallengeOnNextTrigger: true
    }
  }

  if (input.deviceNamedAsComputer === false) {
    return { allowed: false, state: 'device_not_on_list', reason: 'device is not named as kind-1 computer on list', requestNewChallengeOnNextTrigger: false }
  }

  return {
    allowed: true,
    state: 'allowed',
    challenge: check.record.challenge,
    freshEnvelope,
    list: reply.list,
    chain: reply.chain,
    notAfter: reply.not_after,
    verifiedOnlineAt: reply.verified_online_at,
    account: reply.account,
    link: reply.link
  }
}

export type MappedErrorState =
  | 'issuer_suspended'
  | 'fresh_proof_invalid'
  | 'current_list_needed'
  | 'ticket_unknown'
  | 'handoff_needed'
  | 'access_denied'
  | 'suspended'
  | 'revoked'
  | 'denied'
  | 'unreachable'
  | 'unavailable'
  | 'unknown_error'

export interface AccountDeviceErrorDisposition {
  readonly state: MappedErrorState
  readonly retryable: boolean
  readonly keepPending: boolean
  /** When true, request a new challenge only on the next trigger (no immediate retry or polling). */
  readonly requestNewChallengeOnNextTrigger: boolean
  /** Always false for Groups server errors: only helper `key_changed` / unlinked events unlink. */
  readonly clearOutbox: boolean
}

const ERROR_MAP: Readonly<Record<Exclude<MappedErrorState, 'unknown_error'>, AccountDeviceErrorDisposition>> = {
  issuer_suspended: {
    state: 'issuer_suspended',
    retryable: true,
    keepPending: true,
    requestNewChallengeOnNextTrigger: false,
    clearOutbox: false
  },
  fresh_proof_invalid: {
    state: 'fresh_proof_invalid',
    retryable: true,
    keepPending: true,
    requestNewChallengeOnNextTrigger: true,
    clearOutbox: false
  },
  current_list_needed: {
    state: 'current_list_needed',
    retryable: true,
    keepPending: true,
    requestNewChallengeOnNextTrigger: false,
    clearOutbox: false
  },
  ticket_unknown: {
    state: 'ticket_unknown',
    retryable: true,
    keepPending: true,
    requestNewChallengeOnNextTrigger: false,
    clearOutbox: false
  },
  handoff_needed: {
    state: 'handoff_needed',
    retryable: false,
    keepPending: true,
    requestNewChallengeOnNextTrigger: false,
    clearOutbox: false
  },
  access_denied: {
    state: 'access_denied',
    retryable: false,
    keepPending: false,
    requestNewChallengeOnNextTrigger: false,
    clearOutbox: false
  },
  suspended: {
    state: 'suspended',
    retryable: true,
    keepPending: false,
    requestNewChallengeOnNextTrigger: false,
    clearOutbox: false
  },
  revoked: {
    state: 'revoked',
    retryable: false,
    keepPending: false,
    requestNewChallengeOnNextTrigger: false,
    clearOutbox: false
  },
  denied: {
    state: 'denied',
    retryable: false,
    keepPending: false,
    requestNewChallengeOnNextTrigger: false,
    clearOutbox: false
  },
  unreachable: {
    state: 'unreachable',
    retryable: true,
    keepPending: true,
    requestNewChallengeOnNextTrigger: false,
    clearOutbox: false
  },
  unavailable: {
    state: 'unavailable',
    retryable: true,
    keepPending: true,
    requestNewChallengeOnNextTrigger: false,
    clearOutbox: false
  }
}

export function mapServerAccountDeviceError(errorCode: string): AccountDeviceErrorDisposition {
  if (Object.hasOwn(ERROR_MAP, errorCode)) {
    return ERROR_MAP[errorCode as Exclude<MappedErrorState, 'unknown_error'>]
  }
  return {
    state: 'unknown_error',
    retryable: false,
    keepPending: false,
    requestNewChallengeOnNextTrigger: false,
    clearOutbox: false
  }
}

// --- F3 refresh & server-bounded access ---

export type AccessFreshnessResult =
  | { readonly usable: true; readonly state: 'ok'; readonly freshUntil: number }
  | { readonly usable: false; readonly state: 'expired' | 'revoked' }

/**
 * Evaluates whether an already-linked device's access is currently usable.
 * Access is bounded solely by the server's `freshUntil` (at most `not_after + 24 h`, 48 h total);
 * the desktop never stores or computes anything that extends it. On `expired`, stop until a new `ok`.
 */
export function evaluateAccessFreshness(input: {
  readonly serverState: 'ok' | 'expired' | 'suspended' | 'revoked'
  readonly serverFreshUntil: number | null
  readonly now: number
}): AccessFreshnessResult {
  if (input.serverState === 'revoked') return { usable: false, state: 'revoked' }
  if (input.serverState === 'expired' || input.serverState === 'suspended') {
    return { usable: false, state: 'expired' }
  }
  if (
    input.serverFreshUntil === null ||
    !Number.isFinite(input.serverFreshUntil) ||
    input.now > input.serverFreshUntil
  ) {
    return { usable: false, state: 'expired' }
  }
  return { usable: true, state: 'ok', freshUntil: input.serverFreshUntil }
}

export type RefreshEvaluationResult =
  | {
      readonly ok: true
      readonly list: string
      readonly chain: readonly string[]
      readonly notAfter: number
      /** Advisory upper bound `not_after + 24 h`; server authority always wins. */
      readonly maxFreshUntil: number
      /** Permissions MUST be rechecked on every refresh. */
      readonly recheckRights: true
    }
  | {
      readonly ok: false
      readonly state: 'stale_scope' | 'plus_unreachable' | 'no_verified_list' | 'key_changed' | 'list_expired'
      readonly recheckRights: true
    }

export function evaluateRefreshList(input: {
  readonly helperReply: HelperRefreshListReply | null | undefined
  readonly currentScope: HelperScope
  readonly now: number
}): RefreshEvaluationResult {
  const reply = input.helperReply
  if (!reply) return { ok: false, state: 'no_verified_list', recheckRights: true }
  if (!isCurrentHelperScope(reply, input.currentScope)) {
    return { ok: false, state: 'stale_scope', recheckRights: true }
  }
  if (reply.state !== 'ok') {
    switch (reply.state) {
      case 'unavailable':
        return { ok: false, state: 'plus_unreachable', recheckRights: true }
      case 'none':
        return { ok: false, state: 'no_verified_list', recheckRights: true }
      case 'key_changed':
        return { ok: false, state: 'key_changed', recheckRights: true }
      case 'expired':
        return { ok: false, state: 'list_expired', recheckRights: true }
    }
  }
  if (
    typeof reply.verified_online_at !== 'number' ||
    !Number.isFinite(reply.verified_online_at) ||
    reply.verified_online_at <= 0 ||
    !Number.isFinite(reply.not_after) ||
    input.now > reply.not_after
  ) {
    return { ok: false, state: 'list_expired', recheckRights: true }
  }
  return {
    ok: true,
    list: reply.list,
    chain: reply.chain,
    notAfter: reply.not_after,
    maxFreshUntil: reply.not_after + F3_GRACE_MS,
    recheckRights: true
  }
}
