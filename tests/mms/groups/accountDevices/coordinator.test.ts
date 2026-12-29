import { describe, expect, it, vi } from 'vitest'
import { F3_GRACE_MS, type HelperFreshListReply } from '../../../../src/mms/groups/accountDevices'
import {
  ACCOUNT_A,
  ACCOUNT_B,
  CHALLENGE_1,
  CHALLENGE_2,
  GROUP,
  HELPER_SCOPE,
  MEMBER,
  NOW,
  TICKET,
  deferred,
  freshOk,
  freshOkFor,
  setupCoordinator
} from './helpers'

describe('AccountDeviceJoinCoordinator (failure, recovery, stale scope, key_changed)', () => {
  it('keeps the ticket retryable with no redeem, no consumed challenge, and no timer when Plus fresh proof is unavailable, then recovers on the next trigger', async () => {
    vi.useFakeTimers()
    try {
      let attemptNumber = 0
      const listFresh = vi.fn(async ({ fresh }: { readonly fresh: string }): Promise<HelperFreshListReply> =>
        attemptNumber === 1
          ? { state: 'unavailable', account: ACCOUNT_A, link: 1 }
          : freshOkFor(fresh)
      )
      const requestTicketChallenge = vi.fn(async () => ({
        challenge: ++attemptNumber === 1 ? CHALLENGE_1 : CHALLENGE_2,
        expiresAt: NOW + 600_000
      }))
      const redeemDeviceTicket = vi.fn(async () => ({
        ok: true as const,
        mode: 'session' as const,
        deviceId: 'dev-1',
        freshUntil: NOW + F3_GRACE_MS
      }))
      const { coordinator, outbox, challenges } = setupCoordinator(
        { listFresh },
        { requestTicketChallenge, redeemDeviceTicket }
      )

      // 1. Plus fresh proof unavailable (Plus #262 not shipped): retryable, new challenge on next trigger.
      const first = await coordinator.attemptFirstLink(GROUP, MEMBER)
      expect(first).toMatchObject({
        outcome: 'gate_refused',
        state: 'plus_unreachable',
        requestNewChallengeOnNextTrigger: true
      })
      expect(redeemDeviceTicket).not.toHaveBeenCalled()
      expect(challenges.verify({ memberId: MEMBER, ticketId: TICKET, challenge: CHALLENGE_1, scope: HELPER_SCOPE, now: NOW }).ok).toBe(true)
      expect(outbox.lastClearReason()).toBeNull()
      expect(outbox.listPending()).toMatchObject([
        { groupId: GROUP, memberId: MEMBER, ticketId: TICKET, status: 'needs_new_challenge', lastError: 'plus_unreachable', attempts: 0 }
      ])
      expect(outbox.readForRedeem(GROUP, MEMBER)).not.toBeNull()

      // No timer and no automatic retry before the next trigger.
      expect(vi.getTimerCount()).toBe(0)
      expect(listFresh).toHaveBeenCalledTimes(1)
      expect(requestTicketChallenge).toHaveBeenCalledTimes(1)
      expect(await coordinator.attemptFirstLink(GROUP, MEMBER)).toMatchObject({
        outcome: 'gate_refused',
        reason: 'awaiting_next_trigger'
      })

      // 2. Recovery on the next trigger without clearing or re-adding the ticket.
      expect(outbox.dispatchTrigger('groups.slots.changed')).toHaveLength(1)
      const second = await coordinator.attemptFirstLink(GROUP, MEMBER)
      expect(second).toEqual({
        outcome: 'redeemed',
        deviceId: 'dev-1',
        mode: 'session',
        freshUntil: NOW + F3_GRACE_MS
      })
      expect(listFresh).toHaveBeenNthCalledWith(2, { fresh: CHALLENGE_2 })
      expect(redeemDeviceTicket).toHaveBeenCalledTimes(1)
      expect(redeemDeviceTicket).toHaveBeenCalledWith(expect.objectContaining({ envelope: freshOkFor(CHALLENGE_2).fresh_envelope }))
      expect(challenges.verify({ memberId: MEMBER, ticketId: TICKET, challenge: CHALLENGE_2, scope: HELPER_SCOPE, now: NOW })).toMatchObject({
        ok: false,
        reason: 'challenge_reused'
      })
      expect(outbox.listPending()).toMatchObject([
        { groupId: GROUP, memberId: MEMBER, ticketId: TICKET, status: 'redeemed', lastError: null, attempts: 1 }
      ])
      expect(outbox.readForRedeem(GROUP, MEMBER)).toBeNull()
      expect(outbox.dispatchTrigger('reconnect')).toHaveLength(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('returns cancelled_stale_scope with no redeem when the account switches while listFresh is pending', async () => {
    const listStarted = deferred<void>()
    const waitList = deferred<HelperFreshListReply>()
    const redeemDeviceTicket = vi.fn(async () => ({
      ok: true as const,
      mode: 'session' as const,
      deviceId: 'dev-1',
      freshUntil: NOW + F3_GRACE_MS
    }))
    const { coordinator, outbox, challenges } = setupCoordinator(
      { listFresh: () => { listStarted.resolve(); return waitList.promise } },
      { redeemDeviceTicket }
    )

    const pendingAttempt = coordinator.attemptFirstLink(GROUP, MEMBER)
    await listStarted.promise
    coordinator.switchScope({ profileId: 'p1', account: ACCOUNT_B, link: 2 }, 'account_switch')
    waitList.resolve(freshOk())

    expect(await pendingAttempt).toEqual({ outcome: 'cancelled_stale_scope' })
    expect(redeemDeviceTicket).not.toHaveBeenCalled()
    expect(outbox.listPending()).toHaveLength(0)
    expect(outbox.lastClearReason()).toBe('account_switch')
    expect(challenges.verify({ memberId: MEMBER, ticketId: TICKET, challenge: CHALLENGE_1, scope: HELPER_SCOPE, now: NOW })).toMatchObject({
      ok: false,
      reason: 'challenge_missing'
    })
  })

  it('clears the outbox and challenges only on helper key_changed, never on a Groups server answer', async () => {
    const redeemOnHelperKeyChanged = vi.fn(async () => ({
      ok: true as const,
      mode: 'session' as const,
      deviceId: 'dev-1',
      freshUntil: NOW + F3_GRACE_MS
    }))
    const helperCase = setupCoordinator(
      { listFresh: async () => ({ state: 'key_changed', account: ACCOUNT_A, link: 1 }) },
      { redeemDeviceTicket: redeemOnHelperKeyChanged }
    )

    expect(await helperCase.coordinator.attemptFirstLink(GROUP, MEMBER)).toMatchObject({
      outcome: 'gate_refused',
      state: 'key_changed'
    })
    expect(redeemOnHelperKeyChanged).not.toHaveBeenCalled()
    expect(helperCase.outbox.listPending()).toHaveLength(0)
    expect(helperCase.outbox.lastClearReason()).toBe('key_changed')
    expect(helperCase.challenges.verify({ memberId: MEMBER, ticketId: TICKET, challenge: CHALLENGE_1, scope: HELPER_SCOPE, now: NOW })).toMatchObject({
      ok: false,
      reason: 'challenge_missing'
    })

    const serverCase = setupCoordinator(
      {},
      { redeemDeviceTicket: async () => ({ ok: false as const, error: 'key_changed' as const }) }
    )
    expect(await serverCase.coordinator.attemptFirstLink(GROUP, MEMBER)).toMatchObject({
      outcome: 'server_error',
      error: 'key_changed'
    })
    expect(serverCase.outbox.lastClearReason()).toBeNull()
    expect(serverCase.outbox.listPending()).toHaveLength(1)
  })

  it('keeps the ticket waiting on helper none without redeeming or unlinking', async () => {
    const redeemDeviceTicket = vi.fn(async () => ({
      ok: true as const,
      mode: 'session' as const,
      deviceId: 'dev-1',
      freshUntil: NOW + F3_GRACE_MS
    }))
    const { coordinator, outbox, challenges } = setupCoordinator(
      { listFresh: async () => ({ state: 'none', account: ACCOUNT_A, link: 1 }) },
      { redeemDeviceTicket }
    )

    expect(await coordinator.attemptFirstLink(GROUP, MEMBER)).toMatchObject({
      outcome: 'gate_refused',
      state: 'no_verified_list',
      requestNewChallengeOnNextTrigger: false
    })
    expect(redeemDeviceTicket).not.toHaveBeenCalled()
    expect(outbox.lastClearReason()).toBeNull()
    expect(outbox.listPending()).toMatchObject([
      { groupId: GROUP, memberId: MEMBER, ticketId: TICKET, status: 'pending', lastError: 'no_verified_list' }
    ])
    expect(challenges.verify({ memberId: MEMBER, ticketId: TICKET, challenge: CHALLENGE_1, scope: HELPER_SCOPE, now: NOW }).ok).toBe(true)
  })

  it.each(['invalid_challenge', 'bad_request'] as const)(
    'holds the ticket on helper %s without retrying on ordinary triggers, unlinking, or discarding it, until next start or scope change',
    async (helperState) => {
      const redeemDeviceTicket = vi.fn(async () => ({
        ok: true as const,
        mode: 'session' as const,
        deviceId: 'dev-1',
        freshUntil: NOW + F3_GRACE_MS
      }))
      const { coordinator, outbox } = setupCoordinator(
        { listFresh: async () => ({ state: helperState, account: ACCOUNT_A, link: 1 }) },
        { redeemDeviceTicket }
      )

      expect(await coordinator.attemptFirstLink(GROUP, MEMBER)).toMatchObject({
        outcome: 'gate_refused',
        state: helperState,
        requestNewChallengeOnNextTrigger: false
      })
      expect(redeemDeviceTicket).not.toHaveBeenCalled()
      expect(outbox.lastClearReason()).toBeNull()
      expect(outbox.listPending()).toMatchObject([
        { groupId: GROUP, memberId: MEMBER, ticketId: TICKET, status: 'held_client_error', lastError: helperState }
      ])
      // Kept (non-terminal) so a fixed build can recover it.
      expect(outbox.readForRedeem(GROUP, MEMBER)).not.toBeNull()
      // Immediate retry while held does nothing.
      expect(await coordinator.attemptFirstLink(GROUP, MEMBER)).toMatchObject({
        outcome: 'gate_refused',
        state: helperState,
        reason: 'held_client_error',
        requestNewChallengeOnNextTrigger: false
      })
      // Ordinary triggers (reconnect, catch-up/list_changed, push, challenge_invalidated) never retry it.
      for (const trigger of ['reconnect', 'list_changed', 'groups.slots.changed', 'challenge_invalidated'] as const) {
        expect(outbox.dispatchTrigger(trigger), trigger).toHaveLength(0)
      }
      // Next app start releases the held offer for retry.
      expect(outbox.dispatchTrigger('start')).toMatchObject([
        { groupId: GROUP, memberId: MEMBER, status: 'pending' }
      ])

      // Re-hold and verify scope change (account_changed) also releases it.
      expect(await coordinator.attemptFirstLink(GROUP, MEMBER)).toMatchObject({
        outcome: 'gate_refused',
        state: helperState
      })
      expect(outbox.listPending()[0]?.status).toBe('held_client_error')
      expect(outbox.dispatchTrigger('account_changed')).toMatchObject([
        { groupId: GROUP, memberId: MEMBER, status: 'pending' }
      ])
      expect(redeemDeviceTicket).not.toHaveBeenCalled()
    }
  )

  it('drops the offer on server access_denied without unlinking', async () => {
    const { coordinator, outbox } = setupCoordinator(
      {},
      { redeemDeviceTicket: async () => ({ ok: false as const, error: 'access_denied' as const }) }
    )

    expect(await coordinator.attemptFirstLink(GROUP, MEMBER)).toMatchObject({
      outcome: 'server_error',
      error: 'access_denied',
      disposition: { state: 'access_denied', retryable: false, keepPending: false, clearOutbox: false }
    })
    expect(outbox.lastClearReason()).toBeNull()
    expect(outbox.listPending()).toMatchObject([
      { groupId: GROUP, memberId: MEMBER, ticketId: TICKET, status: 'denied', lastError: 'access_denied' }
    ])
    expect(outbox.readForRedeem(GROUP, MEMBER)).toBeNull()
    expect(outbox.dispatchTrigger('groups.slots.changed')).toHaveLength(0)
  })

  it('requests a new challenge on the next trigger after server fresh_proof_invalid on redeem', async () => {
    let call = 0
    const listFresh = vi.fn(async ({ fresh }: { readonly fresh: string }) => freshOkFor(fresh))
    const requestTicketChallenge = vi.fn(async () => ({
      challenge: ++call === 1 ? CHALLENGE_1 : CHALLENGE_2,
      expiresAt: NOW + 600_000
    }))
    const redeemDeviceTicket = vi.fn(async () =>
      call === 1
        ? { ok: false as const, error: 'fresh_proof_invalid' as const }
        : { ok: true as const, mode: 'session' as const, deviceId: 'dev-1', freshUntil: null }
    )
    const { coordinator, outbox, challenges } = setupCoordinator(
      { listFresh },
      { requestTicketChallenge, redeemDeviceTicket }
    )

    expect(await coordinator.attemptFirstLink(GROUP, MEMBER)).toMatchObject({
      outcome: 'server_error',
      error: 'fresh_proof_invalid',
      disposition: { state: 'fresh_proof_invalid', requestNewChallengeOnNextTrigger: true, clearOutbox: false }
    })
    expect(outbox.lastClearReason()).toBeNull()
    expect(challenges.verify({ memberId: MEMBER, ticketId: TICKET, challenge: CHALLENGE_1, scope: HELPER_SCOPE, now: NOW }).ok).toBe(true)
    expect(await coordinator.attemptFirstLink(GROUP, MEMBER)).toMatchObject({
      outcome: 'gate_refused',
      reason: 'awaiting_next_trigger'
    })

    expect(outbox.dispatchTrigger('groups.slots.changed')).toHaveLength(1)
    expect(await coordinator.attemptFirstLink(GROUP, MEMBER)).toEqual({
      outcome: 'redeemed',
      deviceId: 'dev-1',
      mode: 'session',
      freshUntil: null
    })
    expect(listFresh).toHaveBeenNthCalledWith(2, { fresh: CHALLENGE_2 })
    expect(challenges.verify({ memberId: MEMBER, ticketId: TICKET, challenge: CHALLENGE_2, scope: HELPER_SCOPE, now: NOW })).toMatchObject({
      ok: false,
      reason: 'challenge_reused'
    })
  })

  it('grants no access until server redeem succeeds and stops on revocation', async () => {
    const redeemStarted = deferred<void>()
    const redeemWait = deferred<{ ok: true; mode: 'session'; deviceId: string; freshUntil: number }>()
    const pendingFlow = setupCoordinator(
      {},
      { redeemDeviceTicket: () => { redeemStarted.resolve(); return redeemWait.promise } }
    )

    const attempt = pendingFlow.coordinator.attemptFirstLink(GROUP, MEMBER)
    await redeemStarted.promise
    // Helper returned state: "ok", fresh: true, but server has not confirmed redeem yet.
    expect(pendingFlow.outbox.listPending()[0]?.status).toBe('pending')
    expect(pendingFlow.challenges.verify({ memberId: MEMBER, ticketId: TICKET, challenge: CHALLENGE_1, scope: HELPER_SCOPE, now: NOW }).ok).toBe(true)

    redeemWait.resolve({ ok: true, mode: 'session', deviceId: 'dev-1', freshUntil: NOW + F3_GRACE_MS })
    expect(await attempt).toEqual({
      outcome: 'redeemed',
      deviceId: 'dev-1',
      mode: 'session',
      freshUntil: NOW + F3_GRACE_MS
    })
    expect(pendingFlow.outbox.listPending()[0]?.status).toBe('redeemed')

    // Revocation stops access without unlinking the account.
    const revokedFlow = setupCoordinator(
      {},
      { redeemDeviceTicket: async () => ({ ok: false as const, error: 'revoked' as const }) }
    )
    expect(await revokedFlow.coordinator.attemptFirstLink(GROUP, MEMBER)).toMatchObject({
      outcome: 'server_error',
      error: 'revoked',
      disposition: { state: 'revoked', retryable: false, keepPending: false, clearOutbox: false }
    })
    expect(revokedFlow.outbox.lastClearReason()).toBeNull()
    expect(revokedFlow.outbox.listPending()[0]?.status).toBe('revoked')
    expect(revokedFlow.outbox.readForRedeem(GROUP, MEMBER)).toBeNull()
    expect(revokedFlow.outbox.dispatchTrigger('groups.slots.changed')).toHaveLength(0)
  })
})
