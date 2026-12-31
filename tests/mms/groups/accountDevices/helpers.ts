import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { vi } from 'vitest'
import {
  AccountDeviceJoinCoordinator,
  F3_GRACE_MS,
  FRESH_ENVELOPE_DOMAIN,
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
import { encodeCbor } from '../../../../src/mms/groups/hosted/cbor'
import type { SecretCodec } from '../../../../src/mms/providers/secretCodec'

export interface NetGroupsVectors {
  readonly tickets: ReadonlyArray<{
    readonly seed: string
    readonly group: string
    readonly member: string
    readonly id: string
    readonly secret: string
  }>
  readonly plusFresh: {
    readonly account: string
    readonly challenge: string
    readonly endpoint: string
    readonly envelope: string
    readonly issuedAt: number
    readonly keyId: string
    readonly listDigest: string
    readonly listEnvelope: string
    readonly signingPublicKey: string
  }
}

export function loadNetGroupsVectors(): NetGroupsVectors {
  const raw = readFileSync(new URL('./fixtures/net-groups-vectors.json', import.meta.url), 'utf8')
  return JSON.parse(raw) as NetGroupsVectors
}

export const hexToBase64Url = (hex: string): string => Buffer.from(hex, 'hex').toString('base64url')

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

const REAL_LIST_BYTES = Buffer.from(loadNetGroupsVectors().plusFresh.listEnvelope, 'hex')
const REAL_LIST_B64URL = REAL_LIST_BYTES.toString('base64url')
const DEFAULT_KEY_ID = Buffer.from(loadNetGroupsVectors().plusFresh.keyId, 'hex')
const DEFAULT_ENDPOINT = Buffer.from(loadNetGroupsVectors().plusFresh.endpoint, 'hex')

/** Builds a structurally valid canonical CBOR `mousse-plus-fresh-v1` envelope bound to `challengeHex` and `listBytes`. */
export function makeFreshEnvelope(challengeHex: string, listBytes: Uint8Array = REAL_LIST_BYTES): string {
  const listDigest = createHash('sha256').update(listBytes).digest()
  const record = encodeCbor(new Map<number, number | string | Uint8Array>([
    [1, FRESH_ENVELOPE_DOMAIN],
    [2, DEFAULT_KEY_ID],
    [3, Buffer.from(challengeHex, 'hex')],
    [4, listDigest],
    [5, Math.floor(NOW / 1000)],
    [6, DEFAULT_ENDPOINT]
  ]))
  const envelope = encodeCbor(new Map<number, Uint8Array>([
    [1, record],
    [2, new Uint8Array(64)]
  ]))
  return Buffer.from(envelope).toString('base64url')
}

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

export function freshOkFor(challengeHex: string, overrides: Partial<HelperFreshListOk> = {}): HelperFreshListReply {
  return {
    state: 'ok',
    fresh: true,
    list: REAL_LIST_B64URL,
    chain: [],
    not_after: NOW + 60_000,
    order: { epoch: 1, sequence: 1 },
    list_issued_at: NOW - 1000,
    issued_at: NOW - 500,
    verified_online_at: NOW - 500,
    fresh_envelope: makeFreshEnvelope(challengeHex),
    account: ACCOUNT_A,
    link: 1,
    ...overrides
  }
}

export function freshOk(overrides: Partial<HelperFreshListOk> = {}): HelperFreshListReply {
  return freshOkFor(CHALLENGE_1, overrides)
}

export function refreshOk(overrides: Partial<HelperRefreshListOk> = {}): HelperRefreshListReply {
  return {
    state: 'ok',
    list: REAL_LIST_B64URL,
    chain: [],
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
    listFresh: vi.fn(async ({ fresh }) => freshOkFor(fresh)),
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
