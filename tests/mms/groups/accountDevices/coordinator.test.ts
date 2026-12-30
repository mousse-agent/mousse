import { describe, expect, it, vi } from 'vitest'
import {
  AccountDeviceJoinCoordinator,
  F3_GRACE_MS,
  PendingTicketOutbox,
  TicketChallengeStore,
  type HelperFreshListReply,
  type OutboxStoragePort
} from '../../../../src/mms/groups/accountDevices'
import {
  ACCOUNT_A,
  ACCOUNT_B,
  CHALLENGE_1,
  CHALLENGE_2,
  GROUP,
  HELPER_SCOPE,
  MEMBER,
  NOW,
  SCOPE,
  TICKET,
  deferred,
  freshOk,
  freshOkFor,
  refreshOk,
  setupCoordinator,
  vault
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

describe('AccountDeviceJoinCoordinator (restart recovery, account isolation, terminal states, stale replies)', () => {
  const persistentStorage = (): OutboxStoragePort & { peek: () => string | null } => {
    let raw: string | null = null
    return {
      read: () => raw,
      write: (v) => { raw = v },
      remove: () => { raw = null },
      peek: () => raw
    }
  }

  const baseTicket = (binding?: string) => ({
    groupId: GROUP,
    memberId: MEMBER,
    writerEndpoint: '4'.repeat(32),
    ticketId: TICKET,
    secret: 'secret-value',
    descriptor: 'desc',
    tagKey: '5'.repeat(64),
    ...(binding !== undefined ? { binding } : {})
  })

  it('reloads a persisted held_client_error ticket on start and revalidates binding, expiry, and fresh ok before redeeming', async () => {
    const storage = persistentStorage()
    const osVault = vault()
    const firstOutbox = new PendingTicketOutbox(SCOPE, storage, () => osVault)
    firstOutbox.enqueue(baseTicket('binding-value'))
    expect(firstOutbox.markHeldClientError(GROUP, MEMBER, 'invalid_challenge', SCOPE, firstOutbox.currentEpoch())).toBe(true)
    expect(storage.peek()).not.toBeNull()

    // Restart with fresh outbox + challenge store; same scope loads as held_client_error.
    const reloaded = new PendingTicketOutbox(SCOPE, storage, () => osVault)
    expect(reloaded.load()).toEqual({ loaded: true, count: 1 })
    expect(reloaded.listPending()[0]?.status).toBe('held_client_error')

    const makeClient = (redeemDeviceTicket = vi.fn(async () => ({ ok: true as const, mode: 'session' as const, deviceId: 'dev-1', freshUntil: NOW + F3_GRACE_MS }))) => ({
      requestTicketChallenge: vi.fn(async () => ({ challenge: CHALLENGE_1, expiresAt: NOW + 600_000 })),
      redeemDeviceTicket,
      refreshAccountDevice: vi.fn(async () => ({ ok: true as const, state: 'ok' as const, freshUntil: NOW + F3_GRACE_MS })),
      openAccountDevice: vi.fn(async () => ({ ok: true as const, state: 'ok' as const, freshUntil: NOW + F3_GRACE_MS })),
      readMemberRights: vi.fn(async () => {})
    })
    const makeHelper = (listFresh: (input: { readonly fresh: string }) => Promise<HelperFreshListReply>) => ({
      listFresh,
      listRefresh: vi.fn(async () => refreshOk()),
      bind: vi.fn(async () => ({ state: 'ok' as const, binding: 'b', ...HELPER_SCOPE })),
      publishSlots: vi.fn(async () => ({ state: 'ok' as const, ...HELPER_SCOPE })),
      readSlots: vi.fn(async () => ({ state: 'ok' as const, offers: [], ...HELPER_SCOPE })),
      subscribe: () => () => {}
    })

    // Ordinary start release makes it pending; expired list and non-fresh reply still refuse with no redeem.
    expect(reloaded.dispatchTrigger('start')).toMatchObject([{ groupId: GROUP, memberId: MEMBER, status: 'pending' }])

    const expiredRedeem = vi.fn(async () => ({ ok: true as const, mode: 'session' as const, deviceId: 'dev-1', freshUntil: NOW + F3_GRACE_MS }))
    const expiredCoord = new AccountDeviceJoinCoordinator(
      reloaded,
      new TicketChallengeStore(),
      makeHelper(async ({ fresh }) => freshOkFor(fresh, { not_after: NOW - 1 })),
      makeClient(expiredRedeem),
      () => NOW,
      { desktopEnabled: true }
    )
    expect(await expiredCoord.attemptFirstLink(GROUP, MEMBER)).toMatchObject({ outcome: 'gate_refused', state: 'list_expired' })
    expect(expiredRedeem).not.toHaveBeenCalled()

    // Non-fresh reply (list seen earlier, no fresh_envelope) is refused with no redeem.
    const cachedRedeem = vi.fn(async () => ({ ok: true as const, mode: 'session' as const, deviceId: 'dev-1', freshUntil: NOW + F3_GRACE_MS }))
    const cachedCoord = new AccountDeviceJoinCoordinator(
      reloaded,
      new TicketChallengeStore(),
      makeHelper(async () => ({ ...refreshOk() } as unknown as HelperFreshListReply)),
      makeClient(cachedRedeem),
      () => NOW,
      { desktopEnabled: true }
    )
    expect(await cachedCoord.attemptFirstLink(GROUP, MEMBER)).toMatchObject({ outcome: 'gate_refused', state: 'cached_list_refused' })
    expect(cachedRedeem).not.toHaveBeenCalled()

    // Missing binding refuses with no redeem.
    const noBindStorage = persistentStorage()
    const noBindOutbox = new PendingTicketOutbox(SCOPE, noBindStorage, () => osVault)
    noBindOutbox.enqueue(baseTicket(undefined))
    noBindOutbox.markHeldClientError(GROUP, MEMBER, 'bad_request', SCOPE, noBindOutbox.currentEpoch())
    const noBindReloaded = new PendingTicketOutbox(SCOPE, noBindStorage, () => osVault)
    expect(noBindReloaded.load()).toEqual({ loaded: true, count: 1 })
    noBindReloaded.dispatchTrigger('start')
    const noBindRedeem = vi.fn(async () => ({ ok: true as const, mode: 'session' as const, deviceId: 'dev-1', freshUntil: NOW + F3_GRACE_MS }))
    const noBindCoord = new AccountDeviceJoinCoordinator(
      noBindReloaded,
      new TicketChallengeStore(),
      makeHelper(async ({ fresh }) => freshOkFor(fresh)),
      makeClient(noBindRedeem),
      () => NOW,
      { desktopEnabled: true }
    )
    expect(await noBindCoord.attemptFirstLink(GROUP, MEMBER)).toEqual({ outcome: 'missing_binding' })
    expect(noBindRedeem).not.toHaveBeenCalled()

    // Valid fresh ok + fresh:true + matching scope and binding redeems cleanly.
    const okRedeem = vi.fn(async () => ({ ok: true as const, mode: 'session' as const, deviceId: 'dev-1', freshUntil: NOW + F3_GRACE_MS }))
    const okCoord = new AccountDeviceJoinCoordinator(
      reloaded,
      new TicketChallengeStore(),
      makeHelper(async ({ fresh }) => freshOkFor(fresh)),
      makeClient(okRedeem),
      () => NOW,
      { desktopEnabled: true }
    )
    expect(await okCoord.attemptFirstLink(GROUP, MEMBER)).toMatchObject({ outcome: 'redeemed', deviceId: 'dev-1' })
    expect(okRedeem).toHaveBeenCalledTimes(1)
  })

  it('never moves or retries held or pending tickets from account A under account B even with the same group/member ids', async () => {
    const scopeB = { profileId: 'p1', account: ACCOUNT_B, link: 1 }
    for (const status of ['pending', 'held_client_error'] as const) {
      const storage = persistentStorage()
      const osVault = vault()
      const outboxA = new PendingTicketOutbox(SCOPE, storage, () => osVault)
      outboxA.enqueue(baseTicket('binding-a'))
      if (status === 'held_client_error') {
        outboxA.markHeldClientError(GROUP, MEMBER, 'invalid_challenge', SCOPE, outboxA.currentEpoch())
      }
      expect(storage.peek()).not.toBeNull()

      // Restart under account B with the same groupId/memberId: rejected and wiped.
      const outboxB = new PendingTicketOutbox(scopeB, storage, () => osVault)
      expect(outboxB.load()).toEqual({ loaded: false, reason: 'scope_mismatch' })
      expect(storage.peek()).toBeNull()
      expect(outboxB.listPending()).toHaveLength(0)
      expect(outboxB.dispatchTrigger('start')).toHaveLength(0)
      expect(outboxB.dispatchTrigger('account_changed')).toHaveLength(0)

      // Live switch from account A to account B also clears the ticket.
      const live = setupCoordinator()
      if (status === 'held_client_error') {
        live.outbox.markHeldClientError(GROUP, MEMBER, 'bad_request', SCOPE, live.outbox.currentEpoch())
      }
      live.coordinator.switchScope(scopeB, 'account_switch')
      expect(live.outbox.listPending()).toHaveLength(0)
      expect(live.outbox.dispatchTrigger('start')).toHaveLength(0)
      expect(live.outbox.dispatchTrigger('account_changed')).toHaveLength(0)
      expect(await live.coordinator.attemptFirstLink(GROUP, MEMBER)).toEqual({ outcome: 'missing_ticket' })
      expect(live.client.redeemDeviceTicket).not.toHaveBeenCalled()
    }
  })

  it.each(['revoked', 'denied'] as const)(
    'keeps terminal %s tickets terminal after restart reload, start/account_changed triggers, and duplicate enqueue',
    async (terminalStatus) => {
      const storage = persistentStorage()
      const osVault = vault()
      const outbox = new PendingTicketOutbox(SCOPE, storage, () => osVault)
      outbox.enqueue(baseTicket('binding-value'))
      expect(outbox.markTerminal(GROUP, MEMBER, terminalStatus, terminalStatus, SCOPE, outbox.currentEpoch())).toBe(true)

      const reloaded = new PendingTicketOutbox(SCOPE, storage, () => osVault)
      expect(reloaded.load()).toEqual({ loaded: true, count: 1 })
      expect(reloaded.listPending()[0]?.status).toBe(terminalStatus)
      for (const trigger of ['start', 'account_changed', 'reconnect', 'list_changed', 'groups.slots.changed', 'challenge_invalidated'] as const) {
        expect(reloaded.dispatchTrigger(trigger), trigger).toHaveLength(0)
      }
      expect(reloaded.readForRedeem(GROUP, MEMBER)).toBeNull()
      expect(reloaded.enqueue(baseTicket('binding-value')).persisted).toEqual({ persisted: false, reason: 'terminal_entry' })
      expect(reloaded.listPending()[0]?.status).toBe(terminalStatus)
    }
  )

  it('drops stale helper and server replies without mutating the outbox', async () => {
    // 1. Stale helper reply (older account or link) grants nothing and leaves lastError/status/attempts unchanged.
    for (const stale of [
      { account: ACCOUNT_B, link: 1 },
      { account: ACCOUNT_A, link: 0 }
    ]) {
      const { coordinator, outbox, client } = setupCoordinator({
        listFresh: async ({ fresh }) => freshOkFor(fresh, stale)
      })
      const before = outbox.listPending()
      expect(await coordinator.attemptFirstLink(GROUP, MEMBER)).toMatchObject({
        outcome: 'gate_refused',
        state: 'stale_scope'
      })
      expect(client.redeemDeviceTicket).not.toHaveBeenCalled()
      expect(outbox.listPending()).toEqual(before)
    }

    // 2. Late server redeem reply from account A's epoch arriving after switching to account B
    //    (even when account B has a ticket with the exact same groupId and memberId) changes nothing.
    const redeemStarted = deferred<void>()
    const redeemWait = deferred<{ ok: true; mode: 'session'; deviceId: string; freshUntil: number }>()
    const { coordinator, outbox, challenges } = setupCoordinator(
      {},
      { redeemDeviceTicket: () => { redeemStarted.resolve(); return redeemWait.promise } }
    )
    const oldAttempt = coordinator.attemptFirstLink(GROUP, MEMBER)
    await redeemStarted.promise

    const scopeB = { profileId: 'p1', account: ACCOUNT_B, link: 2 }
    coordinator.switchScope(scopeB, 'account_switch')
    outbox.enqueue(baseTicket('binding-b'))
    challenges.issue({ memberId: MEMBER, ticketId: TICKET, challenge: CHALLENGE_2, expiresAt: NOW + 600_000, scope: { account: ACCOUNT_B, link: 2 } })
    const bBefore = outbox.listPending()

    redeemWait.resolve({ ok: true, mode: 'session', deviceId: 'dev-a', freshUntil: NOW + F3_GRACE_MS })
    expect(await oldAttempt).toEqual({ outcome: 'cancelled_stale_scope' })
    expect(outbox.listPending()).toEqual(bBefore)
    expect(challenges.verify({ memberId: MEMBER, ticketId: TICKET, challenge: CHALLENGE_2, scope: { account: ACCOUNT_B, link: 2 }, now: NOW }).ok).toBe(true)
  })
})
