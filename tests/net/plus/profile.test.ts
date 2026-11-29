import { afterEach, expect, it, vi } from 'vitest'
import { createHash, randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { profile, cleanup } from '../chats/helpers'
import { HostedProfileService } from '../../../src/mms/net/plus/HostedProfileService'
import type { HostedNetHost } from '../../../src/mms/net/hosted'
import { HostedNetController, renewalDelayMs } from '../../../src/mms/net/plus/HostedNetController'
import { canonicalJson } from '../../../src/mms/net/sync/codec'
import { verifyBytes } from '../../../src/mms/net/identity/crypto'
const configuration = {
  apiOrigin: 'http://127.0.0.1:23456',
  audience: 'ws://127.0.0.1:23456/v1/net/relay',
  installationId: 'local-installation',
  gatewayId: 'gateway-one',
  accountId: '08e9bdf6-81f3-4497-815e-7d3d4c398119'
}
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})
async function fixture(
  options: {
    member?: boolean
    plain?: boolean
    tamper?: boolean
    now?: () => number
    routeOffline?: boolean
    rendezvousReply?: () => Response | Promise<Response>
    revokeStatus?: number
    renewReply?: (body: any) => Response | undefined
  } = {}
) {
  const p = await profile({ protect: !options.plain }),
    rt = p.services.net.runtime(),
    self = rt.identity.self()!,
    hello = rt.enrollment.localHello()
  const accountToken = 'ONE_SHOT_ACCOUNT_SECRET',
    connectorToken = 'PROFILE_ONLY_CONNECTOR_SECRET_'.repeat(3),
    bodies: any[] = [],
    statements = new Map<string, any>()
  const signal = new AbortController()
  const registration = {
    id: 'registration-one',
    accountId: configuration.accountId,
    userId: self.user,
    nodeId: self.node,
    generation: 1,
    expiresAt: (options.now?.() ?? Date.now()) + 60000
  }
  const fakeFetch: typeof fetch = async (url, input) => {
    const path = new URL(String(url)).pathname,
      body = JSON.parse(String(input!.body))
    bodies.push({ path, body, auth: new Headers(input!.headers).get('authorization') })
    if (path === '/v1/net/challenges') {
      const statement = {
        v: 1,
        domain: 'mousse-plus/net-control/v1',
        installationId: configuration.installationId,
        audience: configuration.audience,
        challengeId: randomBytes(16).toString('hex'),
        nonce: randomBytes(32).toString('base64url'),
        accountId: options.tamper ? 'different-account' : configuration.accountId,
        userId: self.user,
        rootKey: rt.keys.rootKey()!,
        nodeId: body.purpose === 'bind' ? null : self.node,
        purpose: body.purpose,
        operationId: body.operationId,
        intentHash: createHash('sha256').update(canonicalJson(body.intent)).digest('base64url'),
        issuedAt: options.now?.() ?? Date.now(),
        expiresAt: (options.now?.() ?? Date.now()) + 60000
      }
      statements.set(statement.challengeId, statement)
      return Response.json(statement)
    }
    if (body.proof) {
      const statement = statements.get(body.challengeId)!
      verifyBytes(
        canonicalJson(statement),
        Buffer.from(body.proof, 'base64url'),
        statement.purpose === 'bind' ? rt.keys.rootKey()! : rt.keys.nodeKeys().sign
      )
    }
    if (path === '/v1/net/registrations')
      return Response.json({
        registration: { ...registration, expiresAt: (options.now?.() ?? Date.now()) + 60000 },
        connectorToken, relayAudience: configuration.audience })
    if (path.endsWith('/revoke') && options.revokeStatus)
      return Response.json({ error: { code: 'UNAUTHORIZED' } }, { status: options.revokeStatus })
    if (path.endsWith('/renew') && options.renewReply?.(body)) return options.renewReply(body)!
    if (path.endsWith('/renew'))
      return Response.json({ ...registration, expiresAt: (options.now?.() ?? Date.now()) + 60000 })
    if (path === '/v1/net/routes' && options.routeOffline) return Response.json({}, { status: 503 })
    if (path === '/v1/net/rendezvous' && options.rendezvousReply) return options.rendezvousReply()
    return Response.json({})
  }
  const hostedOptions = {
    keys: rt.keys,
    now: options.now,
    signal: signal.signal,
    fetch: fakeFetch,
    identity: () => ({
      ...self,
      isAuthority: !options.member,
      rootKey: rt.keys.rootKey()!,
      roster: hello.roster!,
      delegation: hello.delegation!
    })
  }
  const service = new HostedProfileService(hostedOptions)
  return { ...p, rt, service, hostedOptions, signal, bodies, accountToken, connectorToken }
}
it('binds exact account root proof, keeps account bearer one-shot, and renews/revokes through profile connector only', async () => {
  const p = await fixture()
  await p.service.bind(configuration, p.accountToken)
  const status = await p.service.connect(p.accountToken)
  expect(status.connected).toBe(true)
  expect(JSON.stringify(status)).not.toContain(p.connectorToken)
  expect(JSON.stringify(status)).not.toContain(p.accountToken)
  expect(Buffer.from(p.rt.keys.getSecret('plus/connector')!).toString()).not.toContain(
    p.accountToken
  )
  expect(readFileSync(join(p.home, 'net', 'keys.json'), 'utf8')).not.toContain(p.connectorToken)
  await p.service.renew()
  const renewal = p.bodies.filter((row) => row.path.endsWith('/renew'))[0]
  expect(renewal.auth).toBe(`Bearer ${p.connectorToken}`)
  expect(p.bodies.at(-2).body.registrationId).toBe('registration-one')
  await p.service.revoke()
  expect(p.service.status()).toEqual({ configured: false, connected: false })
})
it('forgets local hosted credentials even when the server no longer knows the registration', async () => {
  const p = await fixture({ revokeStatus: 401 })
  await p.service.bind(configuration, p.accountToken)
  await p.service.connect(p.accountToken)
  await expect(p.service.revoke()).rejects.toBeDefined()
  expect(p.service.status()).toEqual({ configured: false, connected: false })
  expect(p.rt.keys.getSecret('plus/connector')).toBeFalsy()
})
it.each([{ member: true }, { plain: true }])(
  'rejects a member/account session or unprotected store as binding authority (%j)',
  async (options) => {
    const p = await fixture(options)
    await expect(p.service.bind(configuration, p.accountToken)).rejects.toMatchObject({
      code: options.plain ? 'keystore_locked' : 'forbidden'
    })
    expect(p.bodies).toEqual([])
  }
)
it('refuses to sign an account-substituted challenge and stops hosted work after disable', async () => {
  const p = await fixture({ tamper: true })
  await expect(p.service.bind(configuration, p.accountToken)).rejects.toMatchObject({
    code: 'forbidden'
  })
  expect(p.bodies).toHaveLength(1)
  p.signal.abort()
  await expect(p.service.connect(p.accountToken)).rejects.toMatchObject({ code: 'cancelled' })
})

it('drops an expired uncertain route after lease recovery and signs fresh current consent', async () => {
  let now = Date.now()
  const options = { now: () => now, routeOffline: false },
    p = await fixture(options)
  await p.service.bind(configuration, p.accountToken)
  await p.service.connect(p.accountToken)
  const self = p.rt.identity.self()!
  p.service.rememberSpaceRoute(self.node, self.user)
  options.routeOffline = true
  await expect(p.service.reconcileSpaceRoutes(() => true)).rejects.toMatchObject({
    code: 'route_unreachable'
  })
  const original = p.bodies.find((row) => row.path === '/v1/net/routes').body.operationId
  now += 180000
  options.routeOffline = false
  await p.service.renew()
  await p.service.reconcileSpaceRoutes(() => true)
  const routes = p.bodies.filter((row) => row.path === '/v1/net/routes')
  expect(routes).toHaveLength(2)
  expect(routes[1].body.operationId).not.toBe(original)
  expect(routes[1].body.expiresAt).toBe(now + 120000)
  expect(p.service.managedSpaceRoutes()[0].expiresAt).toBe(now + 120000)
})

it('refreshes a Space-peer route before its approval lapses, even when the registration lasts 10 minutes', async () => {
  let now = Date.now()
  const p = await fixture({ now: () => now })
  await p.service.bind(configuration, p.accountToken)
  await p.service.connect(p.accountToken)
  const self = p.rt.identity.self()!
  p.service.rememberSpaceRoute(self.node, self.user)
  await p.service.reconcileSpaceRoutes(() => true)
  // The renewal pass is the only periodic refresh, so each wait must end before an approval lapses.
  for (let pass = 0; pass < 30; pass++) {
    now += renewalDelayMs(now + 600000, p.service.managedSpaceRoutes(), now)
    expect(p.service.managedSpaceRoutes()[0].expiresAt).toBeGreaterThan(now)
    await p.service.reconcileSpaceRoutes(() => true)
  }
  expect(p.bodies.filter((row) => row.path === '/v1/net/routes').length).toBeGreaterThan(20)
})

function fakeClockController(
  p: Awaited<ReturnType<typeof fixture>>,
  host: Record<string, unknown> = {}
): HostedNetController {
  const controller = new HostedNetController({
    clock: { now: () => Date.now(), monotonic: () => Date.now() },
    signal: p.signal.signal,
    loadedRuntime: () => undefined,
    requireEnrolled: () => p.rt,
    closed: () => false,
    enabled: () => true,
    featureEnabled: () => true,
    hostedSpacePeerAuthorized: () => true,
    serial: (work: () => Promise<unknown>) => work(),
    emit: () => undefined,
    fail: (error: unknown) => {
      throw error
    },
    transportRows: () => [{ id: 'plus-relay', enabled: true }],
    hostedListening: () => true,
    reactivateIfRunning: async () => undefined,
    suspendHostedTransport: async () => undefined,
    ...host
  } as unknown as HostedNetHost)
  ;(controller as any).hostedProfile = p.service
  return controller
}

it('refreshes a Space-peer route that joined between renewal ticks before its approval lapses', async () => {
  const p = await fixture({ now: () => Date.now() })
  await p.service.bind(configuration, p.accountToken)
  await p.service.connect(p.accountToken)
  const self = p.rt.identity.self()!,
    status = p.service.status()
  // The fixture's registration lasts a minute; the real one lasts ten.
  vi.spyOn(p.service, 'status').mockImplementation(() => ({
    ...status,
    expiresAt: Date.now() + 600000
  }))
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  try {
    const controller = fakeClockController(p)
    controller.resumeRenewal()
    // The first timer was set with no routes, so it waits 200 seconds.
    await vi.advanceTimersByTimeAsync(5000)
    await controller.spaceJoined(self.node, self.user)
    const granted = p.service.managedSpaceRoutes()[0].expiresAt
    expect(granted).toBe(Date.now() + 120000)
    // Past the first approval's end, well before that 200 second timer: the route is still approved.
    await vi.advanceTimersByTimeAsync(121000)
    expect(p.service.managedSpaceRoutes()[0].expiresAt).toBeGreaterThan(Date.now())
  } finally {
    vi.useRealTimers()
  }
})

it('keeps the registration renewal at its original time while reconciles repeat', async () => {
  const p = await fixture({ now: () => Date.now() })
  await p.service.bind(configuration, p.accountToken)
  await p.service.connect(p.accountToken)
  const status = p.service.status()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  try {
    const startedAt = Date.now(),
      renewedAt: number[] = []
    // The registration lasts ten minutes from now and never changes, as a real lease would not.
    vi.spyOn(p.service, 'status').mockImplementation(() => ({
      ...status,
      expiresAt: startedAt + 600000
    }))
    vi.spyOn(p.service, 'renew').mockImplementation(async () => {
      renewedAt.push(Date.now() - startedAt)
      return status as never
    })
    const controller = fakeClockController(p, {
      loadedRuntime: () => ({
        identity: { self: () => ({ isAuthority: false }) },
        keys: { state: () => 'unlocked', protectedAtRest: () => true }
      }),
      enabled: () => true
    })
    controller.resumeRenewal()
    // A Space metadata change every 5 seconds, with no route, must not move the 200 second renewal.
    for (let elapsed = 0; elapsed < 200000; elapsed += 5000) {
      await vi.advanceTimersByTimeAsync(5000)
      controller.membershipChanged()
    }
    await vi.advanceTimersByTimeAsync(0)
    expect(renewedAt).toEqual([200000])
  } finally {
    vi.useRealTimers()
  }
})

it('waits a third of the registration lease between renewals, at most 5 minutes, when no route is due', () => {
  expect(renewalDelayMs(60000, [], 0)).toBe(20000)
  expect(renewalDelayMs(600000, [], 0)).toBe(200000)
  expect(renewalDelayMs(3600000, [], 0)).toBe(300000)
  expect(renewalDelayMs(undefined, [], 0)).toBe(20000)
  expect(renewalDelayMs(600000, [{ expiresAt: 0 }], 0)).toBe(20000)
})

it('releases a definitively rejected rendezvous so renewal and a corrected invitation can proceed', async () => {
  const options = {
      rendezvousReply: () => Response.json({ error: { code: 'bad_request' } }, { status: 400 })
    },
    p = await fixture(options)
  await p.service.bind(configuration, p.accountToken)
  await p.service.connect(p.accountToken)
  await expect(p.service.rendezvous(Date.now() + 3600000, 'enrollment')).rejects.toMatchObject({
    code: 'bad_request'
  })
  expect(
    JSON.parse(Buffer.from(p.rt.keys.getSecret('plus/connector')!).toString()).pending
  ).toBeUndefined()
  await p.service.renew()
  options.rendezvousReply = () => Response.json({})
  await p.service.rendezvous(Date.now() + 600000, 'enrollment')
  const requests = p.bodies.filter((row) => row.path === '/v1/net/rendezvous')
  expect(requests).toHaveLength(2)
  expect(requests[1].body.operationId).not.toBe(requests[0].body.operationId)
  expect(requests[1].body.ticketHash).not.toBe(requests[0].body.ticketHash)
})

it.each(['unavailable', 'malformed', 'other-rejection', 'lost-response'] as const)(
  'retains the exact original across restart for an ambiguous rendezvous outcome (%s)',
  async (mode) => {
    let recover = false
    const p = await fixture({
      rendezvousReply: () => {
        if (recover) return Response.json({})
        if (mode === 'lost-response') throw new Error('Response lost after possible commit')
        if (mode === 'malformed') return new Response('not a hosted error', { status: 400 })
        return Response.json(
          { error: { code: mode === 'unavailable' ? 'unavailable' : 'forbidden' } },
          { status: mode === 'unavailable' ? 503 : 400 }
        )
      }
    })
    await p.service.bind(configuration, p.accountToken)
    await p.service.connect(p.accountToken)
    const expiresAt = Date.now() + 60000
    await expect(p.service.rendezvous(expiresAt, 'enrollment')).rejects.toMatchObject({
      code: mode === 'lost-response' ? 'outcome_uncertain' : 'route_unreachable'
    })
    const original = JSON.parse(
      Buffer.from(p.rt.keys.getSecret('plus/connector')!).toString()
    ).pending
    const reopened = new HostedProfileService(p.hostedOptions)
    await expect(reopened.renew()).rejects.toMatchObject({ code: 'outcome_uncertain' })
    expect(
      JSON.parse(Buffer.from(p.rt.keys.getSecret('plus/connector')!).toString()).pending
    ).toEqual(original)
    recover = true
    const retry = await reopened.rendezvous(Date.now() + 600000, 'enrollment')
    expect(retry).toMatchObject({ ticket: original.ticket, expiresAt })
    const requests = p.bodies.filter((row) => row.path === '/v1/net/rendezvous')
    expect(requests).toHaveLength(2)
    expect(requests[1]).toEqual(requests[0])
    await reopened.renew()
  }
)

it('sends the current roster right after replaying a renewal signed with an older one', async () => {
  const p = await fixture()
  await p.service.bind(configuration, p.accountToken)
  await p.service.connect(p.accountToken)
  let offline = true
  const roster = { ...p.hostedOptions.identity().roster, version: 2 } as never
  const later = new HostedProfileService({
    ...p.hostedOptions,
    fetch: async (url, input) => {
      if (offline && String(url).endsWith('/renew')) throw new Error('Network down')
      return p.hostedOptions.fetch(url, input)
    }
  })
  await expect(later.renew()).rejects.toMatchObject({ code: 'outcome_uncertain' })
  offline = false
  const changed = new HostedProfileService({
    ...p.hostedOptions,
    identity: () => ({ ...p.hostedOptions.identity(), roster })
  })
  await changed.renew()
  // The failed request never reached the server. The replay reuses its body (no new challenge),
  // and the follow-up renewal is signed over the current roster.
  expect(p.bodies.filter((row) => row.path.endsWith('/renew'))).toHaveLength(2)
  expect(
    p.bodies
      .filter((row) => row.path === '/v1/net/challenges' && row.body.purpose === 'renew')
      .map((row) => row.body.intent.roster)
  ).toEqual([p.hostedOptions.identity().roster, roster])
  expect(
    JSON.parse(Buffer.from(p.rt.keys.getSecret('plus/connector')!).toString()).pending
  ).toBeUndefined()
})

it('still sends the current roster after a replay of an older renewal failed once more', async () => {
  const p = await fixture()
  await p.service.bind(configuration, p.accountToken)
  await p.service.connect(p.accountToken)
  let offline = true
  const roster = { ...p.hostedOptions.identity().roster, version: 2 } as never
  const options = {
    ...p.hostedOptions,
    fetch: async (url: string | URL | Request, input?: RequestInit) => {
      if (offline && String(url).endsWith('/renew')) throw new Error('Network down')
      return p.hostedOptions.fetch(url, input)
    }
  }
  await expect(new HostedProfileService(options).renew()).rejects.toMatchObject({
    code: 'outcome_uncertain'
  })
  const changed = new HostedProfileService({
    ...options,
    identity: () => ({ ...p.hostedOptions.identity(), roster })
  })
  // The retry for the new roster replays the old body and fails again.
  await expect(changed.renew()).rejects.toMatchObject({ code: 'outcome_uncertain' })
  offline = false
  await changed.renew()
  expect(
    p.bodies
      .filter((row) => row.path === '/v1/net/challenges' && row.body.purpose === 'renew')
      .map((row) => row.body.intent.roster)
  ).toEqual([p.hostedOptions.identity().roster, roster])
  expect(
    JSON.parse(Buffer.from(p.rt.keys.getSecret('plus/connector')!).toString()).pending
  ).toBeUndefined()
})

it('compares the roster in the replayed body, not the saved intent, when they disagree', async () => {
  const p = await fixture()
  await p.service.bind(configuration, p.accountToken)
  await p.service.connect(p.accountToken)
  let offline = true
  const roster = { ...p.hostedOptions.identity().roster, version: 2 } as never
  const options = {
    ...p.hostedOptions,
    fetch: async (url: string | URL | Request, input?: RequestInit) => {
      if (offline && String(url).endsWith('/renew')) throw new Error('Network down')
      return p.hostedOptions.fetch(url, input)
    }
  }
  await expect(new HostedProfileService(options).renew()).rejects.toMatchObject({
    code: 'outcome_uncertain'
  })
  // An earlier version saved the newer roster's intent beside the older signed body.
  const stored = JSON.parse(Buffer.from(p.rt.keys.getSecret('plus/connector')!).toString())
  stored.pending.intent.roster = roster
  p.rt.keys.putSecret('plus/connector', canonicalJson(stored))
  offline = false
  await new HostedProfileService({
    ...options,
    identity: () => ({ ...p.hostedOptions.identity(), roster })
  }).renew()
  expect(
    p.bodies.filter((row) => row.path.endsWith('/renew')).map((row) => row.body.roster)
  ).toEqual([p.hostedOptions.identity().roster, roster])
})

it('releases an older pending rendezvous only after its exact retry is definitively rejected', async () => {
  let rejected = false
  const p = await fixture({
    rendezvousReply: () => {
      if (!rejected) throw new Error('Original response was lost')
      return Response.json({ error: { code: 'bad_request' } }, { status: 400 })
    }
  })
  await p.service.bind(configuration, p.accountToken)
  await p.service.connect(p.accountToken)
  await expect(p.service.rendezvous(Date.now() + 3600000, 'enrollment')).rejects.toMatchObject({
    code: 'outcome_uncertain'
  })
  const reopened = new HostedProfileService(p.hostedOptions)
  await expect(reopened.renew()).rejects.toMatchObject({ code: 'outcome_uncertain' })
  rejected = true
  await expect(reopened.rendezvous(Date.now() + 600000, 'enrollment')).rejects.toMatchObject({
    code: 'bad_request'
  })
  const requests = p.bodies.filter((row) => row.path === '/v1/net/rendezvous')
  expect(requests[1]).toEqual(requests[0])
  expect(
    JSON.parse(Buffer.from(p.rt.keys.getSecret('plus/connector')!).toString()).pending
  ).toBeUndefined()
  await reopened.renew()
})

it('does not erase newer custody when an older rendezvous receives a rejection', async () => {
  const options: { rendezvousReply?: () => Response } = {},
    p = await fixture(options)
  await p.service.bind(configuration, p.accountToken)
  await p.service.connect(p.accountToken)
  let replacement: unknown
  options.rendezvousReply = () => {
    const stored = JSON.parse(Buffer.from(p.rt.keys.getSecret('plus/connector')!).toString())
    stored.pending.body.operationId = 'newer-owned-operation'
    replacement = stored.pending
    p.rt.keys.putSecret('plus/connector', canonicalJson(stored))
    return Response.json({ error: { code: 'bad_request' } }, { status: 400 })
  }
  await expect(p.service.rendezvous(Date.now() + 60000, 'enrollment')).rejects.toMatchObject({
    code: 'bad_request'
  })
  expect(
    JSON.parse(Buffer.from(p.rt.keys.getSecret('plus/connector')!).toString()).pending
  ).toEqual(replacement)
  await expect(p.service.renew()).rejects.toMatchObject({ code: 'outcome_uncertain' })
})

const savedPending = (p: Awaited<ReturnType<typeof fixture>>) =>
  JSON.parse(Buffer.from(p.rt.keys.getSecret('plus/connector')!).toString()).pending

it('drops a saved renewal Mousse ID refused after its challenge expired and renews with a fresh one', async () => {
  let now = Date.now()
  const stale = new Set<string>(),
    options = {
      now: () => now,
      renewReply: (body: any) =>
        stale.has(body.operationId)
          ? Response.json({ error: { code: 'expired' } }, { status: 410 })
          : undefined
    },
    p = await fixture(options)
  await p.service.bind(configuration, p.accountToken)
  await p.service.connect(p.accountToken)
  // The renewal is signed, then the network drops before it reaches Mousse ID.
  const offline = new HostedProfileService({
    ...p.hostedOptions,
    fetch: async (url, input) => {
      if (String(url).endsWith('/renew')) throw new Error('Network down')
      return p.hostedOptions.fetch(url, input)
    }
  })
  await expect(offline.renew()).rejects.toMatchObject({ code: 'outcome_uncertain' })
  stale.add(savedPending(p).body.operationId)
  // A night asleep: the registration lapsed, but the computer is still signed in.
  now += 8 * 3600_000
  expect(p.service.status()).toMatchObject({ connected: false, reconnecting: true })
  const status = await p.service.renew()
  expect(status.connected).toBe(true)
  expect(status.reconnecting).toBeUndefined()
  expect(savedPending(p)).toBeUndefined()
  const renewals = p.bodies.filter((row) => row.path.endsWith('/renew'))
  // The offline attempt never reached Mousse ID: its replay was refused, then a fresh one renewed.
  expect(renewals).toHaveLength(2)
  expect(renewals[1].body.operationId).not.toBe(renewals[0].body.operationId)
  expect(stale.has(renewals[0].body.operationId)).toBe(true)
})

it('keeps a saved renewal when the reply does not show Mousse ID refused it', async () => {
  let reply: Response | undefined = new Response('Bad gateway', { status: 502 })
  const p = await fixture({ renewReply: () => reply })
  await p.service.bind(configuration, p.accountToken)
  await p.service.connect(p.accountToken)
  await expect(p.service.renew()).rejects.toMatchObject({ code: 'route_unreachable' })
  const original = savedPending(p)
  reply = new Response('<html>Not found</html>', { status: 404 })
  await expect(p.service.renew()).rejects.toMatchObject({ code: 'route_unreachable' })
  expect(savedPending(p)).toEqual(original)
  reply = undefined
  await p.service.renew()
  const renewals = p.bodies.filter((row) => row.path.endsWith('/renew'))
  expect(renewals.map((row) => row.body.operationId)).toEqual(
    Array(3).fill(original.body.operationId)
  )
})

it('asks for a new sign-in only after Mousse ID refuses a fresh renewal, and signing in clears it', async () => {
  let now = Date.now(),
    refuse = true
  const p = await fixture({
    now: () => now,
    renewReply: () =>
      refuse ? Response.json({ error: { code: 'revoked' } }, { status: 403 }) : undefined
  })
  await p.service.bind(configuration, p.accountToken)
  await p.service.connect(p.accountToken)
  now += 120000
  expect(p.service.status().reconnecting).toBe(true)
  await expect(p.service.renew()).rejects.toMatchObject({ code: 'forbidden' })
  expect(p.service.status()).toMatchObject({ configured: true, connected: false })
  expect(p.service.status().reconnecting).toBeUndefined()
  expect(savedPending(p)).toBeUndefined()
  refuse = false
  await p.service.connect(p.accountToken)
  now += 120000
  expect(p.service.status().reconnecting).toBe(true)
})

it('signs in again over a saved renewal instead of failing as uncertain', async () => {
  const p = await fixture({ renewReply: () => new Response('Bad gateway', { status: 502 }) })
  await p.service.bind(configuration, p.accountToken)
  await p.service.connect(p.accountToken)
  await expect(p.service.renew()).rejects.toMatchObject({ code: 'route_unreachable' })
  expect(savedPending(p).purpose).toBe('renew')
  expect((await p.service.connect(p.accountToken)).connected).toBe(true)
  expect(savedPending(p)).toBeUndefined()
})

it('stops an expired, uncertain rendezvous from blocking renewal', async () => {
  let now = Date.now()
  const p = await fixture({
    now: () => now,
    rendezvousReply: () => {
      throw new Error('Response lost')
    }
  })
  await p.service.bind(configuration, p.accountToken)
  await p.service.connect(p.accountToken)
  await expect(p.service.rendezvous(now + 60000, 'enrollment')).rejects.toMatchObject({
    code: 'outcome_uncertain'
  })
  await expect(p.service.renew()).rejects.toMatchObject({ code: 'outcome_uncertain' })
  now += 61000
  expect((await p.service.renew()).connected).toBe(true)
  expect(savedPending(p)).toBeUndefined()
})

it('renews within seconds of waking when the computer slept through the renewal time', async () => {
  const p = await fixture({ now: () => Date.now() })
  await p.service.bind(configuration, p.accountToken)
  await p.service.connect(p.accountToken)
  const status = p.service.status()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  try {
    const startedAt = Date.now(),
      renewedAt: number[] = []
    let leaseEnd = startedAt + 600000
    vi.spyOn(p.service, 'status').mockImplementation(() => ({
      ...status,
      connected: leaseEnd > Date.now(),
      expiresAt: leaseEnd
    }))
    vi.spyOn(p.service, 'renew').mockImplementation(async () => {
      renewedAt.push(Date.now() - startedAt)
      leaseEnd = Date.now() + 600000
      return status as never
    })
    fakeClockController(p).resumeRenewal()
    await vi.advanceTimersByTimeAsync(10000)
    // Asleep for eight hours: the wall clock moves on, timers do not.
    vi.setSystemTime(startedAt + 8 * 3600_000)
    await vi.advanceTimersByTimeAsync(15000)
    expect(renewedAt).toHaveLength(1)
    expect(renewedAt[0]).toBeLessThan(8 * 3600_000 + 15000)
  } finally {
    vi.useRealTimers()
  }
})

it('adopts the newer roster Mousse ID holds before registering after sign-in', async () => {
  const p = await fixture({ member: true }),
    base = p.hostedOptions.identity(),
    newer = { ...base.roster, payload: base.roster.payload },
    order: string[] = []
  const fetchWithInventory: typeof fetch = async (url, input) => {
    const path = new URL(String(url)).pathname
    order.push(path)
    if (path === '/v1/net/inventory')
      return Response.json({
        bindings: [
          { userId: base.user, rootKey: 'another-root', revokedAt: null, roster: { other: true } },
          { userId: base.user, rootKey: base.rootKey, revokedAt: null, roster: newer }
        ]
      })
    return p.hostedOptions.fetch(url, input)
  }
  const adoptRoster = vi.fn(() => {
    order.push('adopt')
    return true
  })
  const service = new HostedProfileService({
    ...p.hostedOptions,
    fetch: fetchWithInventory,
    adoptRoster
  })
  const status = await service.useGrant(configuration, p.accountToken, false)
  expect(status.connected).toBe(true)
  expect(adoptRoster).toHaveBeenCalledWith(newer)
  expect(order.indexOf('adopt')).toBeLessThan(order.indexOf('/v1/net/registrations'))
})

it('still signs in when Mousse ID has no roster to adopt', async () => {
  const p = await fixture({ member: true }),
    adoptRoster = vi.fn(() => true)
  const service = new HostedProfileService({ ...p.hostedOptions, adoptRoster })
  expect((await service.useGrant(configuration, p.accountToken, false)).connected).toBe(true)
  expect(adoptRoster).not.toHaveBeenCalled()
})

it('reports a lapsed-but-renewable registration as route_unreachable instead of forbidden, and signals recovery on renewal', async () => {
  let now = Date.now(),
    refuse = false
  const p = await fixture({
    now: () => now,
    renewReply: () =>
      refuse ? Response.json({ error: { code: 'revoked' } }, { status: 403 }) : undefined
  })
  await p.service.bind(configuration, p.accountToken)
  await p.service.connect(p.accountToken)
  expect(p.service.registration(configuration.audience)).toMatchObject({
    registrationId: 'registration-one',
    generation: 1
  })
  // After an outage past the lease expiry, the connector credential is still valid: dials must see a retryable outage.
  now += 120_000
  expect(p.service.status()).toMatchObject({ connected: false, reconnecting: true })
  expect(() => p.service.registration(configuration.audience)).toThrow(
    expect.objectContaining({ code: 'route_unreachable' })
  )
  // Once renewal succeeds, hostedRecovered fires so the relay listener re-arms and peer supervisors wake immediately.
  const recovered = vi.fn()
  const controller = fakeClockController(p, {
    loadedRuntime: () => p.rt,
    hostedRecovered: recovered,
    directPathChanged: () => undefined
  })
  await controller.recoverLease()
  expect(p.service.status().connected).toBe(true)
  expect(recovered).toHaveBeenCalledTimes(1)
  // A routine renewal while already connected does not trigger outage recovery.
  await controller.recoverLease()
  expect(recovered).toHaveBeenCalledTimes(1)
  // If Mousse ID explicitly refuses a fresh renewal, the credential is revoked and registration returns forbidden.
  refuse = true
  now += 120_000
  await expect(p.service.renew()).rejects.toMatchObject({ code: 'forbidden' })
  expect(() => p.service.registration(configuration.audience)).toThrow(
    expect.objectContaining({ code: 'forbidden' })
  )
})
