import { describe, expect, it } from 'vitest'
import {
  PendingTicketOutbox,
  type OutboxScope,
  type OutboxStoragePort,
  type PendingTicketInput
} from '../../../../src/mms/groups/accountDevices'
import type { SecretCodec } from '../../../../src/mms/providers/secretCodec'
import { SECRET_ENVELOPE_KEY } from '../../../../src/mms/providers/secretFile'

const ACCOUNT_A = 'a'.repeat(32)
const ACCOUNT_B = 'b'.repeat(32)
const SECRET = 'super-secret-ticket-material-0123456789'

function memoryStorage(): OutboxStoragePort & { raw: string | null; writes: number; removes: number } {
  const state = { raw: null as string | null, writes: 0, removes: 0 }
  return {
    get raw() { return state.raw },
    set raw(value: string | null) { state.raw = value },
    get writes() { return state.writes },
    get removes() { return state.removes },
    read: () => state.raw,
    write: (contents: string) => { state.writes += 1; state.raw = contents },
    remove: () => { state.removes += 1; state.raw = null }
  }
}

function fakeOsVault(): SecretCodec {
  const prefix = 'ENCv1:'
  return {
    encryptionRequired: true,
    canEncrypt: () => true,
    osProtected: () => true,
    encrypt: (plain: string) => Buffer.from(`${prefix}${Buffer.from(plain, 'utf8').toString('base64')}`, 'utf8'),
    decrypt: (stored: Buffer) => {
      const text = stored.toString('utf8')
      if (!text.startsWith(prefix)) return null
      return Buffer.from(text.slice(prefix.length), 'base64').toString('utf8')
    }
  }
}

function makeTicket(overrides: Partial<PendingTicketInput> = {}): PendingTicketInput {
  return {
    groupId: '1'.repeat(32),
    memberId: '2'.repeat(32),
    writerEndpoint: '3'.repeat(32),
    ticketId: '4'.repeat(32),
    secret: SECRET,
    descriptor: 'opaque-descriptor',
    tagKey: '5'.repeat(64),
    binding: 'opaque-binding',
    ...overrides
  }
}

const scopeA1: OutboxScope = { profileId: 'p1', account: ACCOUNT_A, link: 1 }

describe('PendingTicketOutbox', () => {
  it('deduplicates by (groupId, memberId) and keeps terminal entries intact', () => {
    const storage = memoryStorage()
    const outbox = new PendingTicketOutbox(scopeA1, storage, fakeOsVault)

    expect(outbox.enqueue(makeTicket()).added).toBe(true)
    expect(outbox.enqueue(makeTicket({ ticketId: '4'.repeat(32) })).added).toBe(false)
    expect(outbox.listPending()).toHaveLength(1)

    // Updating the same (groupId, memberId) replaces in place rather than duplicating.
    expect(outbox.enqueue(makeTicket({ ticketId: '6'.repeat(32) })).added).toBe(false)
    expect(outbox.listPending()).toHaveLength(1)
    expect(outbox.listPending()[0]?.ticketId).toBe('6'.repeat(32))

    // Terminal entry is not overwritten by a duplicate offer.
    expect(outbox.markTerminal('1'.repeat(32), '2'.repeat(32), 'redeemed', null, scopeA1, outbox.currentEpoch())).toBe(true)
    const late = outbox.enqueue(makeTicket({ ticketId: '7'.repeat(32) }))
    expect(late.added).toBe(false)
    expect(late.persisted).toEqual({ persisted: false, reason: 'terminal_entry' })
    expect(outbox.listPending()[0]?.status).toBe('redeemed')
  })

  it('retries strictly on events and holds fresh_proof_invalid until the next trigger', () => {
    const storage = memoryStorage()
    const outbox = new PendingTicketOutbox(scopeA1, storage, fakeOsVault)
    outbox.enqueue(makeTicket())

    for (const trigger of ['start', 'reconnect', 'account_changed', 'list_changed', 'groups.slots.changed'] as const) {
      expect(outbox.dispatchTrigger(trigger)).toHaveLength(1)
    }

    expect(outbox.markNeedsNewChallenge('1'.repeat(32), '2'.repeat(32), 'fresh_proof_invalid', scopeA1, outbox.currentEpoch())).toBe(true)
    // challenge_invalidated does not fire an immediate retry.
    expect(outbox.dispatchTrigger('challenge_invalidated')).toHaveLength(0)
    // The next event trigger releases it.
    const next = outbox.dispatchTrigger('groups.slots.changed')
    expect(next).toHaveLength(1)
    expect(next[0]?.status).toBe('pending')
  })

  it('persists only via an OS-protected codec, never plaintext, and never leaks secrets in summaries', () => {
    const storage = memoryStorage()
    const noVault: SecretCodec = { canEncrypt: () => false, osProtected: () => false, encrypt: () => null, decrypt: () => null }
    const plainAtRest: SecretCodec = { plainAtRest: true, canEncrypt: () => false, encrypt: () => null, decrypt: () => null }

    const refused1 = new PendingTicketOutbox(scopeA1, storage, () => noVault)
    expect(refused1.enqueue(makeTicket()).persisted).toEqual({ persisted: false, reason: 'os_vault_unavailable' })
    expect(storage.raw).toBeNull()

    const refused2 = new PendingTicketOutbox(scopeA1, storage, () => plainAtRest)
    expect(refused2.enqueue(makeTicket()).persisted).toEqual({ persisted: false, reason: 'os_vault_unavailable' })
    expect(storage.raw).toBeNull()

    const vault = fakeOsVault()
    const secure = new PendingTicketOutbox(scopeA1, storage, () => vault)
    expect(secure.enqueue(makeTicket()).persisted).toEqual({ persisted: true })
    expect(storage.raw).not.toBeNull()
    expect(storage.raw).toContain(SECRET_ENVELOPE_KEY)
    expect(storage.raw).not.toContain(SECRET)

    // Summaries and serialized diagnostics never contain secret material.
    expect(JSON.stringify(secure.listPending())).not.toContain(SECRET)
    expect(JSON.stringify(secure)).not.toContain(SECRET)

    const reloaded = new PendingTicketOutbox(scopeA1, storage, () => vault)
    expect(reloaded.load()).toEqual({ loaded: true, count: 1 })
    expect(reloaded.readForRedeem('1'.repeat(32), '2'.repeat(32))?.secret).toBe(SECRET)

    // Plaintext on disk is refused and removed.
    storage.raw = JSON.stringify({ v: 1, ...scopeA1, entries: [makeTicket()] })
    const rejectPlain = new PendingTicketOutbox(scopeA1, storage, () => vault)
    expect(rejectPlain.load()).toEqual({ loaded: false, reason: 'corrupt' })
    expect(storage.raw).toBeNull()
  })

  it('drops stale account/link replies and clears on sign-out, account switch, unlink, and key_changed', () => {
    const storage = memoryStorage()
    const vault = fakeOsVault()
    const outbox = new PendingTicketOutbox(scopeA1, storage, () => vault)
    outbox.enqueue(makeTicket())
    const epoch0 = outbox.currentEpoch()

    // Stale account or link cannot mutate state.
    expect(outbox.markAttempt('1'.repeat(32), '2'.repeat(32), { account: ACCOUNT_B, link: 1 }, epoch0)).toBe(false)
    expect(outbox.markAttempt('1'.repeat(32), '2'.repeat(32), { account: ACCOUNT_A, link: 0 }, epoch0)).toBe(false)
    expect(outbox.listPending()[0]?.attempts).toBe(0)

    // Stored entries from another profile, account, or link are rejected and cleared on load.
    const wrongLink = new PendingTicketOutbox({ profileId: 'p1', account: ACCOUNT_A, link: 2 }, storage, () => vault)
    expect(wrongLink.load()).toEqual({ loaded: false, reason: 'scope_mismatch' })
    expect(storage.raw).toBeNull()

    for (const reason of ['sign_out', 'account_switch', 'unlink', 'key_changed'] as const) {
      outbox.enqueue(makeTicket())
      const priorEpoch = outbox.currentEpoch()
      outbox.clear(reason)
      expect(outbox.listPending()).toHaveLength(0)
      expect(outbox.lastClearReason()).toBe(reason)
      expect(storage.raw).toBeNull()
      expect(outbox.isCurrentReply(scopeA1, priorEpoch)).toBe(false)
    }
  })
})
