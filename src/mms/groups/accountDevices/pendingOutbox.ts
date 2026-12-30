import { unlinkSync } from 'node:fs'
import { dirname } from 'node:path'
import { atomicWriteFileSync } from '../../data/AtomicFs'
import { ensurePrivateDirectory, readPrivateFile } from '../../data/privateAcl'
import type { SecretCodec } from '../../providers/secretCodec'
import { openSecretFile, sealSecretFile } from '../../providers/secretFile'
import { isCurrentHelperScope, isValidAccountPrefix, isValidLinkGeneration, type HelperScope } from './ports'

export interface OutboxScope extends HelperScope {
  readonly profileId: string
}

export type ClearReason = 'sign_out' | 'account_switch' | 'unlink' | 'key_changed'

export type RetryTrigger =
  | 'start'
  | 'reconnect'
  | 'account_changed'
  | 'list_changed'
  | 'groups.slots.changed'
  | 'challenge_invalidated'

export type PendingTicketStatus =
  | 'pending'
  | 'needs_new_challenge'
  | 'held_client_error'
  | 'redeemed'
  | 'revoked'
  | 'denied'

export interface PendingTicketInput {
  readonly groupId: string
  readonly memberId: string
  readonly writerEndpoint: string
  readonly ticketId: string
  readonly secret: string
  readonly descriptor: string
  readonly tagKey: string
  readonly binding?: string
}

export interface RedactedPendingTicket {
  readonly groupId: string
  readonly memberId: string
  readonly writerEndpoint: string
  readonly ticketId: string
  readonly attempts: number
  readonly status: PendingTicketStatus
  readonly lastError: string | null
  readonly scope: OutboxScope
}

export interface RedeemableTicket extends RedactedPendingTicket {
  readonly secret: string
  readonly descriptor: string
  readonly tagKey: string
  readonly binding?: string
  readonly epoch: number
}

interface StoredTicket extends PendingTicketInput {
  attempts: number
  status: PendingTicketStatus
  lastError: string | null
  /** When true, the entry only requests a new challenge on a subsequent trigger. */
  awaitingNextTrigger: boolean
}

interface PersistedOutboxV1 {
  readonly v: 1
  readonly profileId: string
  readonly account: string
  readonly link: number
  readonly entries: readonly StoredTicket[]
}

export interface OutboxStoragePort {
  read(): string | null
  write(contents: string): void
  remove(): void
}

export function createFileOutboxStorage(filePath: string): OutboxStoragePort {
  return {
    read(): string | null {
      try {
        return readPrivateFile(filePath)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
        throw error
      }
    },
    write(contents: string): void {
      ensurePrivateDirectory(dirname(filePath))
      atomicWriteFileSync(filePath, contents, { mode: 0o600 })
    },
    remove(): void {
      try {
        unlinkSync(filePath)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
    }
  }
}

export type PersistResult =
  | { readonly persisted: true }
  | { readonly persisted: false; readonly reason: 'os_vault_unavailable' | 'write_failed' | 'terminal_entry' }

export type LoadResult =
  | { readonly loaded: true; readonly count: number }
  | { readonly loaded: false; readonly reason: 'empty' | 'os_vault_unavailable' | 'scope_mismatch' | 'corrupt' }

const entryKey = (groupId: string, memberId: string): string => `${groupId}:${memberId}`

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isValidStoredTicket(value: unknown): value is StoredTicket {
  if (!isRecord(value)) return false
  return (
    typeof value.groupId === 'string' &&
    value.groupId.length > 0 &&
    typeof value.memberId === 'string' &&
    value.memberId.length > 0 &&
    typeof value.writerEndpoint === 'string' &&
    typeof value.ticketId === 'string' &&
    typeof value.secret === 'string' &&
    typeof value.descriptor === 'string' &&
    typeof value.tagKey === 'string' &&
    (value.binding === undefined || typeof value.binding === 'string') &&
    typeof value.attempts === 'number' &&
    Number.isInteger(value.attempts) &&
    value.attempts >= 0 &&
    (value.status === 'pending' ||
      value.status === 'needs_new_challenge' ||
      value.status === 'held_client_error' ||
      value.status === 'redeemed' ||
      value.status === 'revoked' ||
      value.status === 'denied') &&
    (value.lastError === null || typeof value.lastError === 'string') &&
    typeof value.awaitingNextTrigger === 'boolean'
  )
}

/**
 * Pending-ticket outbox for self-hosted account-wide Group membership.
 *
 * Guarantees:
 * - Deduplicated by `(groupId, memberId)`.
 * - Event-only retries (never timers or polling).
 * - Persisted ONLY through an OS-protected `SecretCodec` (`osProtected() === true`); never
 *   written as plaintext on disk (including `plainAtRest` codecs).
 * - Secrets are never returned by summaries or included in error messages.
 * - Strictly scoped to `(profileId, account, link)`; cleared on sign-out, account switch, unlink,
 *   and `key_changed`. Replies from a stale `account`, `link`, or cleared epoch are dropped.
 */
export class PendingTicketOutbox {
  private readonly entries = new Map<string, StoredTicket>()
  private scope: OutboxScope
  private epoch = 0
  private lastClearedReason: ClearReason | null = null

  constructor(
    initialScope: OutboxScope,
    private readonly storage: OutboxStoragePort,
    private readonly getCodec: () => SecretCodec
  ) {
    if (!initialScope.profileId) throw new RangeError('outbox profileId must be non-empty')
    if (!isValidAccountPrefix(initialScope.account)) {
      throw new RangeError('outbox account must be a 32-char lowercase hex SHA-256 prefix')
    }
    if (!isValidLinkGeneration(initialScope.link)) {
      throw new RangeError('outbox link generation must be a non-negative integer')
    }
    this.scope = { ...initialScope }
  }

  currentScope(): OutboxScope {
    return { ...this.scope }
  }

  currentEpoch(): number {
    return this.epoch
  }

  lastClearReason(): ClearReason | null {
    return this.lastClearedReason
  }

  /** Invalidates replies for any in-flight attempt without clearing persisted pending tickets (e.g. capability change). */
  invalidateInFlight(): void {
    this.epoch++
  }

  /**
   * True only when `replyScope` matches the active account and link AND `replyEpoch` has not been
   * invalidated by a clear or scope change.
   */
  isCurrentReply(replyScope: Partial<HelperScope>, replyEpoch: number): boolean {
    return replyEpoch === this.epoch && isCurrentHelperScope(replyScope, this.scope)
  }

  /**
   * Deduplicates by `(groupId, memberId)`.
   * Does not overwrite a terminal entry (`redeemed`, `revoked`, `denied`).
   */
  enqueue(input: PendingTicketInput): { readonly added: boolean; readonly key: string; readonly persisted: PersistResult } {
    const key = entryKey(input.groupId, input.memberId)
    const existing = this.entries.get(key)
    if (existing) {
      if (existing.status === 'redeemed' || existing.status === 'revoked' || existing.status === 'denied') {
        return { added: false, key, persisted: { persisted: false, reason: 'terminal_entry' } }
      }
      // Same ticket already waiting: keep attempt state without duplicating.
      if (
        existing.ticketId === input.ticketId &&
        existing.writerEndpoint === input.writerEndpoint &&
        existing.secret === input.secret
      ) {
        if (input.binding !== undefined && existing.binding !== input.binding) {
          this.entries.set(key, { ...existing, binding: input.binding })
        }
        return { added: false, key, persisted: this.persist() }
      }
      this.entries.set(key, {
        ...input,
        attempts: 0,
        status: 'pending',
        lastError: null,
        awaitingNextTrigger: false
      })
      return { added: false, key, persisted: this.persist() }
    }
    this.entries.set(key, {
      ...input,
      attempts: 0,
      status: 'pending',
      lastError: null,
      awaitingNextTrigger: false
    })
    return { added: true, key, persisted: this.persist() }
  }

  /** Returns redacted metadata only; never exposes ticket secrets. */
  listPending(): readonly RedactedPendingTicket[] {
    return [...this.entries.values()].map((entry) => this.redact(entry))
  }

  /** Returns a ticket with secret material strictly for the active redemption call. */
  readForRedeem(groupId: string, memberId: string): RedeemableTicket | null {
    const entry = this.entries.get(entryKey(groupId, memberId))
    if (!entry || entry.status === 'redeemed' || entry.status === 'revoked' || entry.status === 'denied') {
      return null
    }
    return {
      ...this.redact(entry),
      secret: entry.secret,
      descriptor: entry.descriptor,
      tagKey: entry.tagKey,
      ...(entry.binding !== undefined ? { binding: entry.binding } : {}),
      epoch: this.epoch
    }
  }

  /**
   * Selects entries eligible for retry on an explicit event trigger (no timers).
   * Entries paused by `fresh_proof_invalid` become eligible on the NEXT trigger, never immediately.
   */
  dispatchTrigger(trigger: RetryTrigger): readonly RedactedPendingTicket[] {
    const eligible: RedactedPendingTicket[] = []
    for (const entry of this.entries.values()) {
      if (entry.status === 'redeemed' || entry.status === 'revoked' || entry.status === 'denied') {
        continue
      }
      if (trigger === 'challenge_invalidated') {
        // Only marks entries that already needed a new challenge; does not fire immediate retries.
        continue
      }
      if (entry.status === 'held_client_error') {
        // Held due to a client bug: retry only on next app start or scope change, never ordinary triggers.
        if (trigger !== 'start' && trigger !== 'account_changed') continue
        entry.status = 'pending'
        entry.awaitingNextTrigger = false
      }
      if (entry.status === 'needs_new_challenge' && entry.awaitingNextTrigger) {
        entry.awaitingNextTrigger = false
        entry.status = 'pending'
      }
      eligible.push(this.redact(entry))
    }
    return eligible
  }

  markAttempt(groupId: string, memberId: string, replyScope: Partial<HelperScope>, replyEpoch: number): boolean {
    if (!this.isCurrentReply(replyScope, replyEpoch)) return false
    const entry = this.entries.get(entryKey(groupId, memberId))
    if (!entry || entry.status === 'redeemed' || entry.status === 'revoked' || entry.status === 'denied') {
      return false
    }
    entry.attempts += 1
    this.persist()
    return true
  }

  markNeedsNewChallenge(
    groupId: string,
    memberId: string,
    errorCode: string,
    replyScope: Partial<HelperScope>,
    replyEpoch: number
  ): boolean {
    if (!this.isCurrentReply(replyScope, replyEpoch)) return false
    const entry = this.entries.get(entryKey(groupId, memberId))
    if (!entry || entry.status === 'redeemed' || entry.status === 'revoked' || entry.status === 'denied') {
      return false
    }
    entry.status = 'needs_new_challenge'
    entry.awaitingNextTrigger = true
    entry.lastError = errorCode
    this.persist()
    return true
  }

  markHeldClientError(
    groupId: string,
    memberId: string,
    errorCode: string,
    replyScope: Partial<HelperScope>,
    replyEpoch: number
  ): boolean {
    if (!this.isCurrentReply(replyScope, replyEpoch)) return false
    const entry = this.entries.get(entryKey(groupId, memberId))
    if (!entry || entry.status === 'redeemed' || entry.status === 'revoked' || entry.status === 'denied') {
      return false
    }
    entry.status = 'held_client_error'
    entry.awaitingNextTrigger = false
    entry.lastError = errorCode
    this.persist()
    return true
  }

  markRetryableError(
    groupId: string,
    memberId: string,
    errorCode: string,
    replyScope: Partial<HelperScope>,
    replyEpoch: number
  ): boolean {
    if (!this.isCurrentReply(replyScope, replyEpoch)) return false
    const entry = this.entries.get(entryKey(groupId, memberId))
    if (!entry || entry.status === 'redeemed' || entry.status === 'revoked' || entry.status === 'denied') {
      return false
    }
    entry.status = 'pending'
    entry.lastError = errorCode
    this.persist()
    return true
  }

  markTerminal(
    groupId: string,
    memberId: string,
    status: 'redeemed' | 'revoked' | 'denied',
    errorCode: string | null,
    replyScope: Partial<HelperScope>,
    replyEpoch: number
  ): boolean {
    if (!this.isCurrentReply(replyScope, replyEpoch)) return false
    const entry = this.entries.get(entryKey(groupId, memberId))
    if (!entry) return false
    entry.status = status
    entry.lastError = errorCode
    entry.awaitingNextTrigger = false
    this.persist()
    return true
  }

  /**
   * Cancels and removes every pending ticket in memory and on disk.
   * Advances `epoch` so any in-flight reply for the prior scope is dropped.
   */
  clear(reason: ClearReason): void {
    this.lastClearedReason = reason
    this.epoch += 1
    this.entries.clear()
    this.removePersisted()
  }

  /**
   * Switches to a new `(profileId, account, link)` scope, clearing prior tickets and advancing
   * `epoch` so late replies from the old scope are refused.
   */
  switchScope(nextScope: OutboxScope, reason: ClearReason): void {
    if (!nextScope.profileId) throw new RangeError('outbox profileId must be non-empty')
    if (!isValidAccountPrefix(nextScope.account)) {
      throw new RangeError('outbox account must be a 32-char lowercase hex SHA-256 prefix')
    }
    if (!isValidLinkGeneration(nextScope.link)) {
      throw new RangeError('outbox link generation must be a non-negative integer')
    }
    this.clear(reason)
    this.scope = { ...nextScope }
  }

  /**
   * Loads persisted tickets ONLY if encrypted with an OS-protected vault AND matching the exact
   * `(profileId, account, link)` scope. Mismatched scopes are cleared and never exposed.
   */
  load(): LoadResult {
    let raw: string | null
    try {
      raw = this.storage.read()
    } catch {
      return { loaded: false, reason: 'corrupt' }
    }
    if (raw === null) return { loaded: false, reason: 'empty' }

    const codec = this.getCodec()
    if (codec.osProtected?.() !== true) {
      return { loaded: false, reason: 'os_vault_unavailable' }
    }

    let opened: { value: unknown; encrypted: boolean }
    try {
      opened = openSecretFile(raw, codec)
    } catch {
      return { loaded: false, reason: 'corrupt' }
    }
    // Never accept plaintext outbox data from disk.
    if (!opened.encrypted) {
      this.removePersisted()
      return { loaded: false, reason: 'corrupt' }
    }

    const payload = opened.value
    if (
      !isRecord(payload) ||
      payload.v !== 1 ||
      typeof payload.profileId !== 'string' ||
      typeof payload.account !== 'string' ||
      typeof payload.link !== 'number' ||
      !Array.isArray(payload.entries)
    ) {
      return { loaded: false, reason: 'corrupt' }
    }

    if (
      payload.profileId !== this.scope.profileId ||
      payload.account !== this.scope.account ||
      payload.link !== this.scope.link
    ) {
      this.entries.clear()
      this.removePersisted()
      return { loaded: false, reason: 'scope_mismatch' }
    }

    this.entries.clear()
    for (const item of payload.entries) {
      if (!isValidStoredTicket(item)) continue
      this.entries.set(entryKey(item.groupId, item.memberId), { ...item })
    }
    return { loaded: true, count: this.entries.size }
  }

  /** Never leaks secrets when serialized for diagnostics or logs. */
  toJSON(): { scope: OutboxScope; epoch: number; pending: readonly RedactedPendingTicket[] } {
    return { scope: this.currentScope(), epoch: this.epoch, pending: this.listPending() }
  }

  private redact(entry: StoredTicket): RedactedPendingTicket {
    return {
      groupId: entry.groupId,
      memberId: entry.memberId,
      writerEndpoint: entry.writerEndpoint,
      ticketId: entry.ticketId,
      attempts: entry.attempts,
      status: entry.status,
      lastError: entry.lastError,
      scope: { ...this.scope }
    }
  }

  private persist(): PersistResult {
    const codec = this.getCodec()
    if (codec.osProtected?.() !== true) {
      return { persisted: false, reason: 'os_vault_unavailable' }
    }
    const payload: PersistedOutboxV1 = {
      v: 1,
      profileId: this.scope.profileId,
      account: this.scope.account,
      link: this.scope.link,
      entries: [...this.entries.values()]
    }
    try {
      const sealed = sealSecretFile(JSON.stringify(payload), codec, true)
      if (!sealed.encrypted) return { persisted: false, reason: 'os_vault_unavailable' }
      this.storage.write(sealed.stored)
      return { persisted: true }
    } catch {
      return { persisted: false, reason: 'write_failed' }
    }
  }

  private removePersisted(): void {
    try {
      this.storage.remove()
    } catch {
      // If removal fails, best-effort overwrite with an empty sealed envelope when OS vault is ready.
      try {
        const codec = this.getCodec()
        if (codec.osProtected?.() === true) {
          const empty: PersistedOutboxV1 = {
            v: 1,
            profileId: this.scope.profileId,
            account: this.scope.account,
            link: this.scope.link,
            entries: []
          }
          const sealed = sealSecretFile(JSON.stringify(empty), codec, true)
          if (sealed.encrypted) this.storage.write(sealed.stored)
        }
      } catch {
        // Nothing plaintext is ever written.
      }
    }
  }
}
