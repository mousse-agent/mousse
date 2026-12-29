import { vi } from 'vitest'
import {
  AccountDeviceJoinCoordinator,
  F3_GRACE_MS,
  PendingTicketOutbox,
  TicketChallengeStore,
  type AccountDevicesClientPort,
  type AccountDevicesHelperPort,
  type HelperFreshListOk,
  type HelperFreshListReply,
  type HelperRefreshListOk,
  type HelperRefreshListReply,
  type HelperScope,
  type OutboxScope,
  type OutboxStoragePort
} from '../../../../src/mms/groups/accountDevices'
import type { SecretCodec } from '../../../../src/mms/providers/secretCodec'

export const ACCOUNT_A = 'a'.repeat(32)
export const ACCOUNT_B = 'b'.repeat(32)
export const GROUP = '1'.repeat(32)
export const MEMBER = '2'.repeat(32)
export const TICKET = '3'.repeat(32)
export const CHALLENGE_1 = 'c'.repeat(64)
export const CHALLENGE_2 = 'd'.repeat(64)
export const NOW = 1_700_000_000_000
export const SCOPE: OutboxScope = { profileId: 'p1', account: ACCOUNT_A, link: 1 }
export const HELPER_SCOPE: HelperScope = { account: ACCOUNT_A, link: 1 }

export function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

export function memoryStorage(): OutboxStoragePort {
  let raw: string | null = null
  return {
    read: () => raw,
    write: (v) => { raw = v },
    remove: () => { raw = null }
  }
}

export function vault(): SecretCodec {
  return {
    encryptionRequired: true,
    canEncrypt: () => true,
    osProtected: () => true,
    encrypt: (plain) => Buffer.from(plain, 'utf8'),
    decrypt: (stored) => stored.toString('utf8')
  }
}

export function freshOk(overrides: Partial<HelperFreshListOk> = {}): HelperFreshListReply {
  return {
    state: 'ok',
    fresh: true,
    list: 'list-b64',
    chain: 'chain-b64',
    not_after: NOW + 60_000,
    order: { epoch: 1, sequence: 1 },
    list_issued_at: NOW - 1000,
    issued_at: NOW - 500,
    verified_online_at: NOW - 500,
    fresh_envelope: 'mousse-plus-fresh-v1-b64url',
    account: ACCOUNT_A,
    link: 1,
    ...overrides
  }
}

export function refreshOk(overrides: Partial<HelperRefreshListOk> = {}): HelperRefreshListReply {
  return {
    state: 'ok',
    list: 'list-b64',
    chain: 'chain-b64',
    not_after: NOW + 60_000,
    order: { epoch: 1, sequence: 1 },
    list_issued_at: NOW - 1000,
    verified_online_at: NOW - 500,
    account: ACCOUNT_A,
    link: 1,
    ...overrides
  }
}

export function setupCoordinator(
  helperOverrides: Partial<AccountDevicesHelperPort> = {},
  clientOverrides: Partial<AccountDevicesClientPort> = {}
) {
  const outbox = new PendingTicketOutbox(SCOPE, memoryStorage(), vault)
  outbox.enqueue({
    groupId: GROUP,
    memberId: MEMBER,
    writerEndpoint: '4'.repeat(32),
    ticketId: TICKET,
    secret: 'secret-value',
    descriptor: 'desc',
    tagKey: '5'.repeat(64),
    binding: 'binding-value'
  })
  const challenges = new TicketChallengeStore()
  const helper: AccountDevicesHelperPort = {
    listFresh: vi.fn(async () => freshOk()),
    listRefresh: vi.fn(async () => refreshOk()),
    bind: vi.fn(async () => ({ state: 'ok' as const, binding: 'b', ...HELPER_SCOPE })),
    publishSlots: vi.fn(async () => ({ state: 'ok' as const, ...HELPER_SCOPE })),
    readSlots: vi.fn(async () => ({ state: 'ok' as const, offers: [], ...HELPER_SCOPE })),
    subscribe: () => () => {},
    ...helperOverrides
  }
  const client: AccountDevicesClientPort = {
    requestTicketChallenge: vi.fn(async () => ({ challenge: CHALLENGE_1, expiresAt: NOW + 600_000 })),
    redeemDeviceTicket: vi.fn(async () => ({ ok: true as const, mode: 'session' as const, deviceId: 'dev-1', freshUntil: NOW + F3_GRACE_MS })),
    refreshAccountDevice: vi.fn(async () => ({ ok: true as const, state: 'ok' as const, freshUntil: NOW + F3_GRACE_MS })),
    openAccountDevice: vi.fn(async () => ({ ok: true as const, state: 'ok' as const, freshUntil: NOW + F3_GRACE_MS })),
    readMemberRights: vi.fn(async () => {}),
    ...clientOverrides
  }
  const coordinator = new AccountDeviceJoinCoordinator(outbox, challenges, helper, client, () => NOW, { desktopEnabled: true })
  return { outbox, challenges, helper, client, coordinator }
}
