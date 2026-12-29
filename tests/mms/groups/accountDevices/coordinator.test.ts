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
  setupCoordinator
} from './helpers'

describe('AccountDeviceJoinCoordinator (failure, recovery, stale scope, key_changed)', () => {
  it('keeps the ticket retryable with no redeem, no consumed challenge, and no timer when Plus fresh proof is unavailable, then recovers on the next trigger', async () => {
    vi.useFakeTimers()
    try {
      let attemptNumber = 0
      const listFresh = vi.fn(async (): Promise<HelperFreshListReply> =>
        attemptNumber === 1
          ? { state: 'unavailable', account: ACCOUNT_A, link: 1 }
          : freshOk()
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

      // 1. Plus fresh proof unavailable (Plus #262 not shipped).
      const first = await coordinator.attemptFirstLink(GROUP, MEMBER)
      expect(first).toMatchObject({
        outcome: 'gate_refused',
        state: 'plus_unreachable',
        requestNewChallengeOnNextTrigger: false
      })
      expect(redeemDeviceTicket).not.toHaveBeenCalled()
      expect(challenges.verify({ memberId: MEMBER, ticketId: TICKET, challenge: CHALLENGE_1, scope: HELPER_SCOPE, now: NOW }).ok).toBe(true)
      expect(outbox.lastClearReason()).toBeNull()
      expect(outbox.listPending()).toMatchObject([
        { groupId: GROUP, memberId: MEMBER, ticketId: TICKET, status: 'pending', lastError: 'plus_unreachable', attempts: 0 }
      ])
      expect(outbox.readForRedeem(GROUP, MEMBER)).not.toBeNull()

      // No timer and no automatic retry.
      expect(vi.getTimerCount()).toBe(0)
      expect(listFresh).toHaveBeenCalledTimes(1)
      expect(requestTicketChallenge).toHaveBeenCalledTimes(1)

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

  it('clears the outbox and challenges on key_changed from the helper or server', async () => {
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
    expect(serverCase.outbox.listPending()).toHaveLength(0)
    expect(serverCase.outbox.lastClearReason()).toBe('key_changed')
    expect(serverCase.challenges.verify({ memberId: MEMBER, ticketId: TICKET, challenge: CHALLENGE_1, scope: HELPER_SCOPE, now: NOW })).toMatchObject({
      ok: false,
      reason: 'challenge_missing'
    })
  })
})
