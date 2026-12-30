import { describe, expect, it, vi } from 'vitest'
import { filterEngineFeatures } from '../../../../src/shared/netEngine/local'
import {
  ACCOUNT_DEVICES_TEST_ENABLE_ENV,
  AccountDeviceJoinCoordinator,
  F3_GRACE_MS,
  TicketChallengeStore,
  canUseAccountDevices,
  evaluateAccessFreshness,
  evaluateFirstLinkGate,
  evaluateRefreshList,
  isAccountDevicesEnabled,
  mapServerAccountDeviceError,
  type HelperFreshListReply,
  type HelperRefreshListReply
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
  TICKET,
  deferred,
  freshOk,
  freshOkFor,
  hexToBase64Url,
  loadNetGroupsVectors,
  refreshOk,
  setupCoordinator
} from './helpers'

describe('account-devices capability check', () => {
  it('stays disabled by default and requires desktop, server, and helper flags', () => {
    expect(isAccountDevicesEnabled()).toBe(false)
    expect(canUseAccountDevices(['account-devices'], ['groups-slots'])).toBe(false)
    expect(canUseAccountDevices(['account-devices'], [], true)).toBe(false)
    expect(canUseAccountDevices([], ['groups-slots'], true)).toBe(false)
    expect(canUseAccountDevices(['account-devices'], ['groups-slots'], true)).toBe(true)
  })

  it('allows only an explicit test env var in unpackaged builds and never in packaged builds', () => {
    expect(isAccountDevicesEnabled({ env: {}, packaged: false })).toBe(false)
    expect(isAccountDevicesEnabled({ env: { [ACCOUNT_DEVICES_TEST_ENABLE_ENV]: '0' }, packaged: false })).toBe(false)
    expect(isAccountDevicesEnabled({ env: { [ACCOUNT_DEVICES_TEST_ENABLE_ENV]: 'true' }, packaged: false })).toBe(false)
    expect(isAccountDevicesEnabled({ env: { [ACCOUNT_DEVICES_TEST_ENABLE_ENV]: '1' }, packaged: false })).toBe(true)
    expect(isAccountDevicesEnabled({ env: { [ACCOUNT_DEVICES_TEST_ENABLE_ENV]: '1' }, packaged: true })).toBe(false)
    expect(canUseAccountDevices(['account-devices'], ['groups-slots'], isAccountDevicesEnabled({ env: { [ACCOUNT_DEVICES_TEST_ENABLE_ENV]: '1' }, packaged: true }))).toBe(false)
  })

  it('keeps groups-slots through ENGINE_FEATURES filtering and gates cleanly when account trust is off', async () => {
    const withAccountTrust = filterEngineFeatures(['front', 'account-access', 'account-computers', 'groups-slots', 'unknown-feature'])
    expect(withAccountTrust).toEqual(['front', 'account-access', 'account-computers', 'groups-slots'])
    expect(canUseAccountDevices(['account-devices'], withAccountTrust, true)).toBe(true)
    expect(canUseAccountDevices([], withAccountTrust, true)).toBe(false)
    expect(canUseAccountDevices(['account-devices'], withAccountTrust, false)).toBe(false)

    // Without groups-slots (helper running with account trust off): gate is false and no calls run.
    const withoutAccountTrust = filterEngineFeatures(['front', 'unknown-feature'])
    expect(withoutAccountTrust).toEqual(['front'])
    expect(canUseAccountDevices(['account-devices'], withoutAccountTrust, true)).toBe(false)

    const { outbox, challenges, helper, client } = setupCoordinator()
    const gated = new AccountDeviceJoinCoordinator(outbox, challenges, helper, client, () => NOW, {
      desktopEnabled: canUseAccountDevices(['account-devices'], withoutAccountTrust, true)
    })
    const result = await gated.attemptFirstLink(GROUP, MEMBER)
    expect(result).toMatchObject({ outcome: 'gate_refused', state: 'disabled' })
    expect(helper.listFresh).not.toHaveBeenCalled()
    expect(client.requestTicketChallenge).not.toHaveBeenCalled()
    expect(client.redeemDeviceTicket).not.toHaveBeenCalled()
  })
})

describe('evaluateFirstLinkGate', () => {
  const setup = () => {
    const challenges = new TicketChallengeStore()
    challenges.issue({ memberId: MEMBER, ticketId: TICKET, challenge: CHALLENGE_1, expiresAt: NOW + 600_000, scope: HELPER_SCOPE })
    return challenges
  }

  it('allows only an online-verified fresh reply bound to an open challenge and active scope', () => {
    const challenges = setup()
    const ok = evaluateFirstLinkGate({
      memberId: MEMBER,
      ticketId: TICKET,
      requestedChallenge: CHALLENGE_1,
      helperReply: freshOk(),
      currentScope: HELPER_SCOPE,
      challenges,
      now: NOW,
      deviceNamedAsComputer: true,
      desktopEnabled: true
    })
    expect(ok).toMatchObject({ allowed: true, state: 'allowed', challenge: CHALLENGE_1, freshEnvelope: freshOk().fresh_envelope })
  })

  it('refuses disabled, cached/earlier-run lists, offline/error states, stale scope, and expired lists', () => {
    const challenges = setup()
    const cases: Array<{ name: string; reply: HelperFreshListReply | HelperRefreshListReply | null; enabled?: boolean; now?: number; named?: boolean; expected: string; newChallenge?: boolean }> = [
      { name: 'disabled', reply: freshOk(), enabled: false, expected: 'disabled' },
      { name: 'missing reply', reply: null, expected: 'no_verified_list' },
      { name: 'stale account', reply: freshOk({ account: ACCOUNT_B }), expected: 'stale_scope' },
      { name: 'stale link', reply: freshOk({ link: 0 }), expected: 'stale_scope' },
      { name: 'Plus unreachable', reply: { state: 'unavailable', account: ACCOUNT_A, link: 1 }, expected: 'plus_unreachable', newChallenge: true },
      { name: 'no list this run', reply: { state: 'none', account: ACCOUNT_A, link: 1 }, expected: 'no_verified_list', newChallenge: false },
      { name: 'expired list state', reply: { state: 'expired', account: ACCOUNT_A, link: 1 }, expected: 'list_expired', newChallenge: false },
      { name: 'key changed', reply: { state: 'key_changed', account: ACCOUNT_A, link: 1 }, expected: 'key_changed', newChallenge: false },
      { name: 'invalid challenge (client bug)', reply: { state: 'invalid_challenge', account: ACCOUNT_A, link: 1 }, expected: 'invalid_challenge', newChallenge: false },
      { name: 'bad request (client bug)', reply: { state: 'bad_request', account: ACCOUNT_A, link: 1 }, expected: 'bad_request', newChallenge: false },
      { name: 'list seen earlier without fresh proof', reply: refreshOk(), expected: 'cached_list_refused' },
      { name: 'explicit fresh false refused', reply: { ...freshOk(), fresh: false } as unknown as HelperFreshListReply, expected: 'cached_list_refused' },
      { name: 'missing fresh_envelope', reply: freshOk({ fresh_envelope: '' }), expected: 'cached_list_refused' },
      { name: 'missing verified_online_at', reply: freshOk({ verified_online_at: 0 }), expected: 'cached_list_refused' },
      { name: 'list past not_after (no F3 grace)', reply: freshOk({ not_after: NOW - 1 }), expected: 'list_expired' },
      { name: 'device omitted from list', reply: freshOk(), named: false, expected: 'device_not_on_list' }
    ]

    for (const row of cases) {
      const result = evaluateFirstLinkGate({
        memberId: MEMBER,
        ticketId: TICKET,
        requestedChallenge: CHALLENGE_1,
        helperReply: row.reply,
        currentScope: HELPER_SCOPE,
        challenges,
        now: row.now ?? NOW,
        deviceNamedAsComputer: row.named,
        desktopEnabled: row.enabled ?? true
      })
      expect(result.allowed, row.name).toBe(false)
      if (!result.allowed) {
        expect(result.state, row.name).toBe(row.expected)
        if (row.newChallenge !== undefined) {
          expect(result.requestNewChallengeOnNextTrigger, row.name).toBe(row.newChallenge)
        }
      }
    }
  })

  it('refuses challenge reuse, expiry, and replacement', () => {
    const challenges = setup()
    // Expired challenge refused.
    expect(evaluateFirstLinkGate({
      memberId: MEMBER,
      ticketId: TICKET,
      requestedChallenge: CHALLENGE_1,
      helperReply: freshOk({ not_after: NOW + 900_000 }),
      currentScope: HELPER_SCOPE,
      challenges,
      now: NOW + 600_000,
      desktopEnabled: true
    })).toMatchObject({ allowed: false, state: 'fresh_proof_invalid', reason: 'challenge_expired', requestNewChallengeOnNextTrigger: true })

    // Replacing with CHALLENGE_2 refuses CHALLENGE_1.
    challenges.issue({ memberId: MEMBER, ticketId: TICKET, challenge: CHALLENGE_2, expiresAt: NOW + 600_000, scope: HELPER_SCOPE })
    expect(evaluateFirstLinkGate({
      memberId: MEMBER,
      ticketId: TICKET,
      requestedChallenge: CHALLENGE_1,
      helperReply: freshOk(),
      currentScope: HELPER_SCOPE,
      challenges,
      now: NOW,
      desktopEnabled: true
    })).toMatchObject({ allowed: false, state: 'fresh_proof_invalid', reason: 'challenge_replaced', requestNewChallengeOnNextTrigger: true })

    // Consuming CHALLENGE_2 prevents reuse.
    expect(challenges.consume(CHALLENGE_2)).toBe(true)
    expect(evaluateFirstLinkGate({
      memberId: MEMBER,
      ticketId: TICKET,
      requestedChallenge: CHALLENGE_2,
      helperReply: freshOkFor(CHALLENGE_2),
      currentScope: HELPER_SCOPE,
      challenges,
      now: NOW,
      desktopEnabled: true
    })).toMatchObject({ allowed: false, state: 'fresh_proof_invalid', reason: 'challenge_reused', requestNewChallengeOnNextTrigger: true })
  })
})

describe('real mousse-plus-fresh-v1 fixture from Net spec/vectors/groups.json', () => {
  const { plusFresh } = loadNetGroupsVectors()
  const fixtureScope = { account: plusFresh.account, link: 1 }
  const issuedAtMs = plusFresh.issuedAt * 1000
  const challengeExpiresAtMs = (plusFresh.issuedAt + 600) * 1000
  // listRecord in net-groups-vectors.json encodes notAfter = 0x6b4b23e4 (1800086500s).
  const listNotAfterMs = 1_800_086_500 * 1000
  const listB64Url = hexToBase64Url(plusFresh.listEnvelope)
  const envelopeB64Url = hexToBase64Url(plusFresh.envelope)

  const flipByte = (hex: string, byteIndexFromStart: number): string => {
    const bytes = Buffer.from(hex, 'hex')
    bytes[byteIndexFromStart] = (bytes[byteIndexFromStart] ?? 0) ^ 0x01
    return bytes.toString('base64url')
  }

  const fixtureReply = (overrides: Partial<Extract<HelperFreshListReply, { state: 'ok' }>> = {}): HelperFreshListReply => ({
    state: 'ok',
    fresh: true,
    list: listB64Url,
    chain: [],
    not_after: listNotAfterMs,
    order: { epoch: 1, sequence: 7 },
    list_issued_at: issuedAtMs,
    issued_at: issuedAtMs,
    verified_online_at: issuedAtMs,
    fresh_envelope: envelopeB64Url,
    account: plusFresh.account,
    link: 1,
    ...overrides
  })

  const openChallenges = (challenge = plusFresh.challenge) => {
    const challenges = new TicketChallengeStore()
    challenges.issue({
      memberId: MEMBER,
      ticketId: TICKET,
      challenge,
      expiresAt: challengeExpiresAtMs,
      scope: fixtureScope
    })
    return challenges
  }

  it('accepts the genuine envelope, list, and challenge at the fixture timestamps', () => {
    const result = evaluateFirstLinkGate({
      memberId: MEMBER,
      ticketId: TICKET,
      requestedChallenge: plusFresh.challenge,
      helperReply: fixtureReply(),
      currentScope: fixtureScope,
      challenges: openChallenges(),
      now: issuedAtMs,
      deviceNamedAsComputer: true,
      desktopEnabled: true
    })
    expect(result).toMatchObject({
      allowed: true,
      state: 'allowed',
      challenge: plusFresh.challenge,
      freshEnvelope: envelopeB64Url,
      list: listB64Url
    })
  })

  it('refuses one byte changed in bound fields, bad base64url padding, wrong challenge, expired times, and helper refusal of a bad signature', () => {
    const wrongChallenge = `${plusFresh.challenge.slice(0, -1)}4`
    const envBytes = Buffer.from(plusFresh.envelope, 'hex')
    // Locate exact field offsets inside the canonical CBOR record bytes for targeted one-byte flips.
    const challengeOffset = envBytes.indexOf(Buffer.from(plusFresh.challenge, 'hex'))
    const digestOffset = envBytes.indexOf(Buffer.from(plusFresh.listDigest, 'hex'))
    const domainOffset = envBytes.indexOf(Buffer.from('mousse-plus-fresh-v1', 'ascii'))
    expect(challengeOffset).toBeGreaterThan(0)
    expect(digestOffset).toBeGreaterThan(0)
    expect(domainOffset).toBeGreaterThan(0)

    // One byte changed in listEnvelope -> list digest mismatch.
    expect(evaluateFirstLinkGate({
      memberId: MEMBER,
      ticketId: TICKET,
      requestedChallenge: plusFresh.challenge,
      helperReply: fixtureReply({ list: flipByte(plusFresh.listEnvelope, 10) }),
      currentScope: fixtureScope,
      challenges: openChallenges(),
      now: issuedAtMs,
      desktopEnabled: true
    })).toMatchObject({ allowed: false, state: 'fresh_proof_invalid', reason: 'list_digest_mismatch' })

    // One byte changed in envelope challenge field -> challenge mismatch.
    expect(evaluateFirstLinkGate({
      memberId: MEMBER,
      ticketId: TICKET,
      requestedChallenge: plusFresh.challenge,
      helperReply: fixtureReply({ fresh_envelope: flipByte(plusFresh.envelope, challengeOffset) }),
      currentScope: fixtureScope,
      challenges: openChallenges(),
      now: issuedAtMs,
      desktopEnabled: true
    })).toMatchObject({ allowed: false, state: 'fresh_proof_invalid', reason: 'challenge_mismatch' })

    // One byte changed in envelope listDigest field -> list digest mismatch.
    expect(evaluateFirstLinkGate({
      memberId: MEMBER,
      ticketId: TICKET,
      requestedChallenge: plusFresh.challenge,
      helperReply: fixtureReply({ fresh_envelope: flipByte(plusFresh.envelope, digestOffset) }),
      currentScope: fixtureScope,
      challenges: openChallenges(),
      now: issuedAtMs,
      desktopEnabled: true
    })).toMatchObject({ allowed: false, state: 'fresh_proof_invalid', reason: 'list_digest_mismatch' })

    // One byte changed in envelope domain string -> invalid record fields.
    expect(evaluateFirstLinkGate({
      memberId: MEMBER,
      ticketId: TICKET,
      requestedChallenge: plusFresh.challenge,
      helperReply: fixtureReply({ fresh_envelope: flipByte(plusFresh.envelope, domainOffset) }),
      currentScope: fixtureScope,
      challenges: openChallenges(),
      now: issuedAtMs,
      desktopEnabled: true
    })).toMatchObject({ allowed: false, state: 'fresh_proof_invalid', reason: 'invalid_record_fields' })

    // Signature verification belongs to the helper & Groups server: desktop admits nothing unless helper says ok.
    expect(evaluateFirstLinkGate({
      memberId: MEMBER,
      ticketId: TICKET,
      requestedChallenge: plusFresh.challenge,
      helperReply: { state: 'unavailable', account: plusFresh.account, link: 1 },
      currentScope: fixtureScope,
      challenges: openChallenges(),
      now: issuedAtMs,
      desktopEnabled: true
    })).toMatchObject({ allowed: false, state: 'plus_unreachable', requestNewChallengeOnNextTrigger: true })

    // Padded base64url rejected (both envelope and chain links).
    expect(evaluateFirstLinkGate({
      memberId: MEMBER,
      ticketId: TICKET,
      requestedChallenge: plusFresh.challenge,
      helperReply: fixtureReply({ fresh_envelope: `${envelopeB64Url}=` }),
      currentScope: fixtureScope,
      challenges: openChallenges(),
      now: issuedAtMs,
      desktopEnabled: true
    })).toMatchObject({ allowed: false, state: 'fresh_proof_invalid', reason: 'invalid_base64url' })

    expect(evaluateFirstLinkGate({
      memberId: MEMBER,
      ticketId: TICKET,
      requestedChallenge: plusFresh.challenge,
      helperReply: fixtureReply({ chain: ['AQID='] }),
      currentScope: fixtureScope,
      challenges: openChallenges(),
      now: issuedAtMs,
      desktopEnabled: true
    })).toMatchObject({ allowed: false, state: 'fresh_proof_invalid', reason: 'invalid_base64url' })

    // Wrong challenge -> challenge mismatch even when the wrong challenge is open.
    expect(evaluateFirstLinkGate({
      memberId: MEMBER,
      ticketId: TICKET,
      requestedChallenge: wrongChallenge,
      helperReply: fixtureReply(),
      currentScope: fixtureScope,
      challenges: openChallenges(wrongChallenge),
      now: issuedAtMs,
      desktopEnabled: true
    })).toMatchObject({ allowed: false, state: 'fresh_proof_invalid', reason: 'challenge_mismatch' })

    // Expired challenge at the fixture's own expiry.
    expect(evaluateFirstLinkGate({
      memberId: MEMBER,
      ticketId: TICKET,
      requestedChallenge: plusFresh.challenge,
      helperReply: fixtureReply(),
      currentScope: fixtureScope,
      challenges: openChallenges(),
      now: challengeExpiresAtMs,
      desktopEnabled: true
    })).toMatchObject({ allowed: false, state: 'fresh_proof_invalid', reason: 'challenge_expired' })

    // Expired list past the fixture's own not_after.
    const longChallenge = new TicketChallengeStore()
    longChallenge.issue({
      memberId: MEMBER,
      ticketId: TICKET,
      challenge: plusFresh.challenge,
      expiresAt: listNotAfterMs + 60_000,
      scope: fixtureScope
    })
    expect(evaluateFirstLinkGate({
      memberId: MEMBER,
      ticketId: TICKET,
      requestedChallenge: plusFresh.challenge,
      helperReply: fixtureReply(),
      currentScope: fixtureScope,
      challenges: longChallenge,
      now: listNotAfterMs + 1,
      desktopEnabled: true
    })).toMatchObject({ allowed: false, state: 'list_expired' })
  })
})

describe('error mapping and F3 refresh freshness', () => {
  it('maps every required server error code to its state disposition', () => {
    const table: Array<[string, string, boolean, boolean]> = [
      ['issuer_suspended', 'issuer_suspended', true, false],
      ['fresh_proof_invalid', 'fresh_proof_invalid', true, true],
      ['current_list_needed', 'current_list_needed', true, false],
      ['ticket_unknown', 'ticket_unknown', true, false],
      ['handoff_needed', 'handoff_needed', true, false],
      ['access_denied', 'access_denied', false, false],
      ['suspended', 'suspended', false, false],
      ['revoked', 'revoked', false, false],
      ['denied', 'denied', false, false],
      ['unreachable', 'unreachable', true, false],
      ['unavailable', 'unavailable', true, false]
    ]
    for (const [code, state, keepPending, newChallenge] of table) {
      expect(mapServerAccountDeviceError(code)).toMatchObject({
        state,
        keepPending,
        ...(code === 'unreachable' || code === 'unavailable' ? { retryable: true } : {}),
        requestNewChallengeOnNextTrigger: newChallenge,
        clearOutbox: false
      })
    }
    expect(mapServerAccountDeviceError('key_changed')).toMatchObject({ state: 'unknown_error', retryable: false, clearOutbox: false })
    expect(mapServerAccountDeviceError('something_else')).toMatchObject({ state: 'unknown_error', retryable: false, clearOutbox: false })
  })

  it('bounds access strictly by server freshUntil and rechecks rights on every refresh', () => {
    expect(evaluateAccessFreshness({ serverState: 'ok', serverFreshUntil: NOW + 1000, now: NOW })).toEqual({ usable: true, state: 'ok', freshUntil: NOW + 1000 })
    expect(evaluateAccessFreshness({ serverState: 'ok', serverFreshUntil: NOW - 1, now: NOW })).toEqual({ usable: false, state: 'expired' })
    expect(evaluateAccessFreshness({ serverState: 'expired', serverFreshUntil: NOW + 1000, now: NOW })).toEqual({ usable: false, state: 'expired' })
    expect(evaluateAccessFreshness({ serverState: 'suspended', serverFreshUntil: NOW + 1000, now: NOW })).toEqual({ usable: false, state: 'expired' })
    expect(evaluateAccessFreshness({ serverState: 'revoked', serverFreshUntil: NOW + 1000, now: NOW })).toEqual({ usable: false, state: 'revoked' })

    const refreshed = evaluateRefreshList({ helperReply: refreshOk(), currentScope: HELPER_SCOPE, now: NOW })
    expect(refreshed).toMatchObject({ ok: true, recheckRights: true, maxFreshUntil: NOW + 60_000 + F3_GRACE_MS })

    const expired = evaluateRefreshList({ helperReply: refreshOk({ not_after: NOW - 1 }), currentScope: HELPER_SCOPE, now: NOW })
    expect(expired).toEqual({ ok: false, state: 'list_expired', recheckRights: true })
  })
})

describe('AccountDeviceJoinCoordinator', () => {
  it('cancels the pending ticket and refuses redemption on unlink BEFORE redeeming', async () => {
    const listStarted = deferred<void>()
    const waitList = deferred<HelperFreshListReply>()
    const redeemSpy = vi.fn(async () => ({ ok: true as const, mode: 'session' as const, deviceId: 'dev-1', freshUntil: NOW + F3_GRACE_MS }))
    const { coordinator, outbox } = setupCoordinator(
      { listFresh: () => { listStarted.resolve(); return waitList.promise } },
      { redeemDeviceTicket: redeemSpy }
    )

    const attempt = coordinator.attemptFirstLink(GROUP, MEMBER)
    await listStarted.promise
    // Unlink arrives while the fresh list request is still in flight, before redeeming.
    coordinator.cancel('unlink')
    waitList.resolve(freshOk())

    expect(await attempt).toEqual({ outcome: 'cancelled_stale_scope' })
    expect(outbox.listPending()).toHaveLength(0)
    expect(redeemSpy).not.toHaveBeenCalled()
  })

  it('cancels the pending ticket and refuses redemption on account switch BEFORE redeeming', async () => {
    const listStarted = deferred<void>()
    const waitList = deferred<HelperFreshListReply>()
    const redeemSpy = vi.fn(async () => ({ ok: true as const, mode: 'session' as const, deviceId: 'dev-1', freshUntil: NOW + F3_GRACE_MS }))
    const { coordinator, outbox } = setupCoordinator(
      { listFresh: () => { listStarted.resolve(); return waitList.promise } },
      { redeemDeviceTicket: redeemSpy }
    )

    const attempt = coordinator.attemptFirstLink(GROUP, MEMBER)
    await listStarted.promise
    coordinator.switchScope({ profileId: 'p1', account: ACCOUNT_B, link: 2 }, 'account_switch')
    waitList.resolve(freshOk())

    expect(await attempt).toEqual({ outcome: 'cancelled_stale_scope' })
    expect(outbox.listPending()).toHaveLength(0)
    expect(redeemSpy).not.toHaveBeenCalled()
  })

  it('waits for the next trigger after fresh_proof_invalid and consumes the challenge only on success', async () => {
    let call = 0
    const { coordinator, outbox, challenges } = setupCoordinator(
      {},
      {
        requestTicketChallenge: async () => ({ challenge: ++call === 1 ? CHALLENGE_1 : CHALLENGE_2, expiresAt: NOW + 600_000 }),
        redeemDeviceTicket: async ({ envelope }) => {
          void envelope
          return call === 1
            ? { ok: false as const, error: 'fresh_proof_invalid' as const }
            : { ok: true as const, mode: 'session' as const, deviceId: 'dev-1', freshUntil: NOW + F3_GRACE_MS }
        }
      }
    )

    const first = await coordinator.attemptFirstLink(GROUP, MEMBER)
    expect(first).toMatchObject({ outcome: 'server_error', error: 'fresh_proof_invalid' })
    // Failed redemption does not consume the challenge.
    expect(challenges.verify({ memberId: MEMBER, ticketId: TICKET, challenge: CHALLENGE_1, scope: HELPER_SCOPE, now: NOW }).ok).toBe(true)
    // Immediate retry before the next trigger is refused.
    expect(await coordinator.attemptFirstLink(GROUP, MEMBER)).toMatchObject({ outcome: 'gate_refused', reason: 'awaiting_next_trigger' })

    // Next trigger unlocks a new challenge request and succeeds.
    expect(outbox.dispatchTrigger('groups.slots.changed')).toHaveLength(1)
    expect(await coordinator.attemptFirstLink(GROUP, MEMBER)).toMatchObject({ outcome: 'redeemed', deviceId: 'dev-1' })
    // Successful redemption consumes CHALLENGE_2.
    expect(challenges.verify({ memberId: MEMBER, ticketId: TICKET, challenge: CHALLENGE_2, scope: HELPER_SCOPE, now: NOW })).toMatchObject({ ok: false, reason: 'challenge_reused' })
  })
})
