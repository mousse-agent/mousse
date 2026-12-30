import { describe, expect, it, vi } from 'vitest'
import {
  AccountDevicesService,
  type AccountDevicesGroupSource,
  type AccountDevicesNetSource,
  type HelperScope
} from '../../../../src/mms/groups/accountDevices'
import { filterEngineFeatures, type EngineFeature } from '../../../../src/shared/netEngine/local'
import {
  ACCOUNT_A,
  ACCOUNT_B,
  CHALLENGE_1,
  F3_GRACE_MS,
  GROUP,
  MEMBER,
  NOW,
  TICKET,
  deferred,
  freshOkFor,
  memoryStorage,
  refreshOk,
  vault
} from './helpers'

function makeHarness(options?: {
  enabled?: boolean
  helperFeatures?: readonly EngineFeature[]
  serverFeatures?: readonly string[]
  scope?: HelperScope | undefined
}) {
  let enabled = options?.enabled ?? true
  let helperFeatures: readonly EngineFeature[] = options?.helperFeatures ?? filterEngineFeatures(['front', 'account-access', 'groups-slots'])
  let serverFeatures: readonly string[] = options?.serverFeatures ?? ['account-devices']
  let scope: HelperScope | undefined = options && 'scope' in options ? options.scope : { account: ACCOUNT_A, link: 1 }

  const helperStateListeners = new Set<() => void>()
  const helperEventListeners = new Set<(event: Record<string, unknown>) => void>()
  const groupChangedListeners = new Set<(reason: string) => void>()

  const net: AccountDevicesNetSource & {
    setHelperFeatures(next: readonly EngineFeature[]): void
    emitHelperState(): void
    emitHelperEvent(event: Record<string, unknown>): void
    setScope(next: HelperScope | undefined): void
  } = {
    helperFeatures: () => helperFeatures,
    currentScope: () => scope,
    onHelperStateChange: (listener) => {
      helperStateListeners.add(listener)
      return () => helperStateListeners.delete(listener)
    },
    onHelperEvent: (listener) => {
      helperEventListeners.add(listener)
      return () => helperEventListeners.delete(listener)
    },
    setHelperFeatures: (next) => {
      helperFeatures = next
    },
    emitHelperState: () => {
      for (const listener of [...helperStateListeners]) listener()
    },
    emitHelperEvent: (event) => {
      for (const listener of [...helperEventListeners]) listener(event)
    },
    setScope: (next) => {
      scope = next
    }
  }

  const groupFeatures = vi.fn(async () => serverFeatures)
  const managed = vi.fn(async () => ({}))
  const groups: AccountDevicesGroupSource & {
    setServerFeatures(next: readonly string[]): void
    emitGroupChanged(reason: string): void
  } = {
    groupFeatures,
    managed,
    onChanged: (listener) => {
      groupChangedListeners.add(listener)
      return () => groupChangedListeners.delete(listener)
    },
    setServerFeatures: (next) => {
      serverFeatures = next
    },
    emitGroupChanged: (reason) => {
      for (const listener of [...groupChangedListeners]) listener(reason)
    }
  }

  const listFresh = vi.fn(async ({ fresh }: { readonly fresh: string }) => freshOkFor(fresh, { account: scope?.account ?? ACCOUNT_A, link: scope?.link ?? 1 }))
  const requestTicketChallenge = vi.fn(async () => ({ challenge: CHALLENGE_1, expiresAt: NOW + 600_000 }))
  const redeemDeviceTicket = vi.fn(async () => ({ ok: true as const, mode: 'session' as const, deviceId: 'dev-1', freshUntil: NOW + F3_GRACE_MS }))
  const results: Array<{ groupId: string; memberId: string; outcome: string }> = []

  const service = new AccountDevicesService({
    profileId: 'p1',
    net,
    groups,
    storage: memoryStorage(),
    getCodec: vault,
    desktopEnabled: () => enabled,
    now: () => NOW,
    helperPort: {
      listFresh,
      listRefresh: vi.fn(async () => refreshOk()),
      bind: vi.fn(async () => ({ state: 'ok' as const, binding: 'b', account: ACCOUNT_A, link: 1 })),
      publishSlots: vi.fn(async () => ({ state: 'ok' as const, account: ACCOUNT_A, link: 1 })),
      readSlots: vi.fn(async () => ({ state: 'ok' as const, offers: [], account: ACCOUNT_A, link: 1 })),
      subscribe: () => () => {}
    },
    clientPort: () => ({
      requestTicketChallenge,
      redeemDeviceTicket,
      refreshAccountDevice: vi.fn(async () => ({ ok: true as const, state: 'ok' as const, freshUntil: NOW + F3_GRACE_MS })),
      openAccountDevice: vi.fn(async () => ({ ok: true as const, state: 'ok' as const, freshUntil: NOW + F3_GRACE_MS })),
      readMemberRights: vi.fn(async () => {})
    }),
    onAttemptResult: (groupId, memberId, result) => {
      results.push({ groupId, memberId, outcome: result.outcome })
    }
  })

  const enqueue = () =>
    service.enqueuePending({
      groupId: GROUP,
      memberId: MEMBER,
      writerEndpoint: '4'.repeat(32),
      ticketId: TICKET,
      secret: 'secret-value',
      descriptor: 'desc',
      tagKey: '5'.repeat(64),
      binding: 'binding-value'
    })

  return {
    service,
    net,
    groups,
    groupFeatures,
    managed,
    listFresh,
    requestTicketChallenge,
    redeemDeviceTicket,
    results,
    enqueue,
    setEnabled: (next: boolean) => {
      enabled = next
    }
  }
}

describe('AccountDevicesService', () => {
  it('makes zero calls when disabled by default', async () => {
    const h = makeHarness({ enabled: false })
    h.service.start()
    expect(h.enqueue().added).toBe(false)
    await h.service.runTrigger('start')
    h.net.emitHelperState()
    h.net.emitHelperEvent({ ev: 'account.groups.list', state: 'changed', account: ACCOUNT_A, link: 1 })
    h.groups.emitGroupChanged('list')
    expect(h.groupFeatures).not.toHaveBeenCalled()
    expect(h.managed).not.toHaveBeenCalled()
    expect(h.listFresh).not.toHaveBeenCalled()
    expect(h.requestTicketChallenge).not.toHaveBeenCalled()
    expect(h.redeemDeviceTicket).not.toHaveBeenCalled()
    h.service.dispose()
  })

  it('runs nothing and keeps the ticket pending when server does not echo account-devices', async () => {
    const h = makeHarness({ serverFeatures: [] })
    expect(h.enqueue().added).toBe(true)
    await h.service.runTrigger('start')
    expect(h.groupFeatures).toHaveBeenCalledWith(GROUP)
    expect(h.listFresh).not.toHaveBeenCalled()
    expect(h.requestTicketChallenge).not.toHaveBeenCalled()
    expect(h.redeemDeviceTicket).not.toHaveBeenCalled()
    expect(h.service.listPending()).toHaveLength(1)
    expect(h.service.listPending()[0].status).toBe('pending')
    h.service.dispose()
  })

  it('cancels without redeem or grant when helper drops groups-slots mid-attempt', async () => {
    const h = makeHarness()
    const freshDeferred = deferred<ReturnType<typeof freshOkFor>>()
    h.listFresh.mockImplementationOnce(() => freshDeferred.promise)
    h.enqueue()
    h.service.start()
    await vi.waitFor(() => expect(h.listFresh).toHaveBeenCalledTimes(1))

    // Account trust turns off and helper hello drops `groups-slots`.
    h.net.setHelperFeatures(filterEngineFeatures(['front']))
    h.net.emitHelperState()
    freshDeferred.resolve(freshOkFor(CHALLENGE_1))
    await vi.waitFor(() => expect(h.listFresh).toHaveBeenCalledTimes(1))
    // Allow microtasks to settle.
    await Promise.resolve()
    await Promise.resolve()

    expect(h.redeemDeviceTicket).not.toHaveBeenCalled()
    expect(h.results.some((r) => r.outcome === 'redeemed')).toBe(false)
    h.service.dispose()
  })

  it('cancels and clears outbox on account switch or key_changed/unlinked mid-attempt', async () => {
    // Case 1: account switch mid-attempt.
    const h1 = makeHarness()
    const fresh1 = deferred<ReturnType<typeof freshOkFor>>()
    h1.listFresh.mockImplementationOnce(() => fresh1.promise)
    h1.enqueue()
    h1.service.start()
    await vi.waitFor(() => expect(h1.listFresh).toHaveBeenCalledTimes(1))

    h1.net.setScope({ account: ACCOUNT_B, link: 2 })
    h1.service.onAccountChange({ account: ACCOUNT_B, link: 2 }, 'account_switch')
    fresh1.resolve(freshOkFor(CHALLENGE_1, { account: ACCOUNT_A, link: 1 }))
    await Promise.resolve()
    await Promise.resolve()

    expect(h1.redeemDeviceTicket).not.toHaveBeenCalled()
    expect(h1.service.listPending()).toHaveLength(0)
    h1.service.dispose()

    // Case 2: helper key_changed triggers forced unlink.
    const h2 = makeHarness()
    h2.enqueue()
    h2.service.start()
    h2.net.emitHelperEvent({ ev: 'account.groups.list', state: 'key_changed', account: ACCOUNT_A, link: 1 })
    expect(h2.service.listPending()).toHaveLength(0)
    h2.service.dispose()

    // Case 3: helper plus.link unlinked triggers forced unlink.
    const h3 = makeHarness()
    h3.enqueue()
    h3.service.start()
    h3.net.emitHelperEvent({ ev: 'plus.link', state: 'unlinked' })
    expect(h3.service.listPending()).toHaveLength(0)
    h3.service.dispose()
  })

  it('ignores stale replies when Group capabilities change between gate check and request', async () => {
    const h = makeHarness()
    const freshDeferred = deferred<ReturnType<typeof freshOkFor>>()
    h.listFresh.mockImplementationOnce(() => freshDeferred.promise)
    h.enqueue()
    h.service.start()
    await vi.waitFor(() => expect(h.listFresh).toHaveBeenCalledTimes(1))

    // Server stops echoing account-devices mid-attempt.
    h.groups.setServerFeatures([])
    h.groups.emitGroupChanged('permissions')
    freshDeferred.resolve(freshOkFor(CHALLENGE_1))
    await Promise.resolve()
    await Promise.resolve()

    expect(h.redeemDeviceTicket).not.toHaveBeenCalled()
    expect(h.results.some((r) => r.outcome === 'redeemed')).toBe(false)
    expect(h.service.listPending()).toHaveLength(1)
    expect(h.service.listPending()[0].status).toBe('pending')
    h.service.dispose()
  })

  it('deduplicates concurrent triggers to one attempt per ticket', async () => {
    const h = makeHarness()
    const challengeDeferred = deferred<{ challenge: string; expiresAt: number }>()
    h.requestTicketChallenge.mockImplementationOnce(() => challengeDeferred.promise)
    h.enqueue()
    h.service.start()

    // Fire several concurrent triggers before the first attempt settles.
    const p1 = h.service.runTrigger('reconnect')
    const p2 = h.service.runTrigger('list_changed')
    const p3 = h.service.runTrigger('groups.slots.changed')
    await vi.waitFor(() => expect(h.requestTicketChallenge).toHaveBeenCalledTimes(1))

    challengeDeferred.resolve({ challenge: CHALLENGE_1, expiresAt: NOW + 600_000 })
    await Promise.all([p1, p2, p3])
    await vi.waitFor(() => expect(h.results).toEqual([{ groupId: GROUP, memberId: MEMBER, outcome: 'redeemed' }]))

    expect(h.requestTicketChallenge).toHaveBeenCalledTimes(1)
    expect(h.listFresh).toHaveBeenCalledTimes(1)
    expect(h.redeemDeviceTicket).toHaveBeenCalledTimes(1)
    expect(h.service.listPending()).toMatchObject([{ groupId: GROUP, memberId: MEMBER, status: 'redeemed' }])
    h.service.dispose()
  })

  it('normalizes Unix-second timestamps from net.request replies to ms before gate evaluation', async () => {
    const nowSec = Math.floor(NOW / 1000)
    const request = vi.fn(async (_op: string, fields: Record<string, unknown>) => ({
      ...freshOkFor(String(fields.fresh)),
      not_after: nowSec + 60,
      issued_at: nowSec,
      list_issued_at: nowSec - 1,
      verified_online_at: nowSec
    }))
    const redeemDeviceTicket = vi.fn(async () => ({ ok: true as const, mode: 'session' as const, deviceId: 'dev-1', freshUntil: NOW + F3_GRACE_MS }))
    const outcomes: string[] = []
    const service = new AccountDevicesService({
      profileId: 'p1',
      net: {
        helperFeatures: () => filterEngineFeatures(['front', 'groups-slots']),
        currentScope: () => ({ account: ACCOUNT_A, link: 1 }),
        onHelperStateChange: () => () => {},
        onHelperEvent: () => () => {},
        request
      },
      groups: {
        groupFeatures: async () => ['account-devices'],
        managed: vi.fn(async () => ({}))
      },
      storage: memoryStorage(),
      getCodec: vault,
      desktopEnabled: () => true,
      now: () => NOW,
      clientPort: () => ({
        requestTicketChallenge: async () => ({ challenge: CHALLENGE_1, expiresAt: NOW + 600_000 }),
        redeemDeviceTicket,
        refreshAccountDevice: async () => ({ ok: true as const, state: 'ok' as const, freshUntil: NOW + F3_GRACE_MS }),
        openAccountDevice: async () => ({ ok: true as const, state: 'ok' as const, freshUntil: NOW + F3_GRACE_MS }),
        readMemberRights: async () => {}
      }),
      onAttemptResult: (_g, _m, result) => {
        outcomes.push(result.outcome)
      }
    })
    service.enqueuePending({
      groupId: GROUP,
      memberId: MEMBER,
      writerEndpoint: '4'.repeat(32),
      ticketId: TICKET,
      secret: 'secret-value',
      descriptor: 'desc',
      tagKey: '5'.repeat(64),
      binding: 'binding-value'
    })
    await service.runTrigger('start')
    expect(request).toHaveBeenCalledWith('account.groups.list', { fresh: CHALLENGE_1 })
    expect(redeemDeviceTicket).toHaveBeenCalledTimes(1)
    expect(outcomes).toEqual(['redeemed'])
    service.dispose()
  })
})
