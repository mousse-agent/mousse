/**
 * Relays through the Settings window's daemon calls (Phase 3 §B.5, §B.9, §B.11), over the fake helper: Your own
 * relay (paste a link, the state the helper reports, New relay key, Remove), a host's relay route waiting for
 * Allow and taken back, its stale relay info, the 256-caller limit, the "Through relay" route, and a ticket's relay
 * hint approved at Connect. A helper without relays shows none.
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { FakeRelays } from './fakeHelper'
import { eventually, Fabric, type Computer } from './checks/harness'
import { fabricOf } from './linkStateKit'

const ID = 'A'.repeat(43)
const LINK = `mousse-relay://relay.example.net:443/#${ID}.${'C'.repeat(22)}`
const RELAY_ID = Buffer.from(ID, 'base64url').toString('hex')
const DESTINATION = 'relay://relay.example.net:443'
const HINT = `relay://relay.example.net:443/${ID}/${'B'.repeat(43)}`

const identity = (name: string) => Buffer.from(`endpoint-${name}`).toString('hex')
const relays = (): FakeRelays => ({ available: true, relays: [], peers: new Map(), grants: new Map() })

/** Marks `node` on `on` as a computer on the owner's Mousse ID account (Plus): only its managed relay is automatic. */
const asPlus = (on: Computer, node: string, source: 'account' | null = 'account') =>
  (on.mms.netEngine as unknown as { started: { peers: { update(node: string, change: { source: typeof source }): unknown } } }).started.peers.update(node, { source })

describe('relays (Phase 3)', () => {
  const fabric = new Fabric()
  let a: Computer, b: Computer, c: Computer
  let aOnB = '',
    bOnA = ''
  const aRelays = relays(),
    bRelays = relays()
  beforeAll(async () => {
    fabric.network.minor = 1
    for (const name of ['a', 'b']) {
      fabric.network.routes.set(identity(name), [`tcp://192.168.61.${name === 'a' ? 1 : 2}:47100`])
      fabric.network.ports.set(identity(name), 47100)
    }
    // A's ticket carries its relay; every dial to A comes up through it.
    fabric.network.routes.get(identity('a'))!.push(HINT)
    fabric.network.relayed.set(identity('a'), DESTINATION)
    fabric.network.relays.set(identity('a'), aRelays)
    fabric.network.relays.set(identity('b'), bRelays)
    a = await fabric.computer('a')
    b = await fabric.computer('b')
    c = await fabric.computer('c')
    ;({ callerOnOwner: bOnA, ownerOnCaller: aOnB } = await fabric.pair(a, b))
  }, 120_000)
  afterAll(() => fabric.close(), 120_000)

  const device = (on: Computer, node: string) =>
    on.mms.netEngine.status().devices.find((row) => row.node === node)

  it('approves the ticket’s relay at Connect, and names the relay a connection runs through', async () => {
    const join = b.fake!.requests.find((request) => request.op === 'join')
    expect(join?.approved).toContain(DESTINATION)
    // The preview names a relay hint with no address: it may be a hosted relay's.
    const destinations = b.mms.netEngine.joinPreview(join!.ticket).destinations
    expect(destinations).toContainEqual({ route: 'relay', label: 'a relay', cls: 'relay', automatic: false })
    expect(JSON.stringify(destinations)).not.toContain('relay.example.net')
    await eventually(() =>
      expect(device(b, aOnB)).toMatchObject({ route: 'relay', via: 'relay.example.net:443' })
    )
  })

  it('adds its own relay from a pasted link, follows its state, makes a new key and removes it', async () => {
    expect(a.mms.netEngine.status().relays).toEqual({ available: true, list: [] })
    await expect(
      a.dispatch('netEngine.relay.enroll', { link: 'https://relay.example.net' }, true)
    ).rejects.toMatchObject({ details: { reason: 'bad_link' } })
    expect(a.fake!.requests.some((request) => request.op === 'relay.enroll')).toBe(false)

    await a.dispatch('netEngine.relay.enroll', { link: ` ${LINK} ` }, true)
    expect(a.fake!.requests.find((request) => request.op === 'relay.enroll')?.link).toBe(LINK)
    expect(a.mms.netEngine.status().relays!.list).toEqual([
      expect.objectContaining({ id: RELAY_ID, endpoint: 'relay.example.net:443', state: 'registered' })
    ])

    const before = Date.now()
    // As the helper: the state is kept (`relay.list` says it too), then the event goes out.
    Object.assign(aRelays.relays[0]!, { state: 'retrying', reason: 'relay_unreachable', retry_ms: 30_000 })
    a.fake!.emit({ ev: 'relay.state', relay: aRelays.relays[0] })
    await eventually(() =>
      expect(a.mms.netEngine.status().relays!.list[0]).toMatchObject({
        state: 'retrying',
        reason: 'relay_unreachable'
      })
    )
    const retryAt = a.mms.netEngine.status().relays!.list[0]!.retryAt!
    expect(retryAt).toBeGreaterThanOrEqual(before + 30_000)
    expect(retryAt).toBeLessThan(Date.now() + 30_001)

    Object.assign(aRelays.relays[0]!, { state: 'registered', reason: null, retry_ms: null })
    a.fake!.emit({ ev: 'relay.state', relay: aRelays.relays[0] })
    await eventually(() => expect(a.mms.netEngine.status().relays!.list[0]!.state).toBe('registered'))
    await a.dispatch('netEngine.relay.rotate', { relay: RELAY_ID }, true)
    // The answer comes while the new key is pending; when the old key stops arrives with the relay's next state.
    expect(a.mms.netEngine.status().relays!.list[0]).toMatchObject({ newKeyPending: true })
    expect(a.mms.netEngine.status().relays!.list[0]!.rotatingUntil).toBeUndefined()
    // Cancel while pending: the helper is told, and the row says it is cancelling.
    await a.dispatch('netEngine.relay.rotate', { relay: RELAY_ID, cancel: true }, true)
    expect(a.fake!.requests.filter((request) => request.op === 'relay.rotate').at(-1)).toMatchObject({
      relay: RELAY_ID,
      cancel: true
    })
    expect(a.mms.netEngine.status().relays!.list[0]).toMatchObject({ newKeyPending: true, cancelling: true })
    // The relay had taken the key already sent: it is committed.
    Object.assign(aRelays.relays[0]!, {
      new_key_pending: false,
      cancelling: false,
      rotating_until: Math.floor(Date.now() / 1000) + 3600
    })
    a.fake!.emit({ ev: 'relay.state', relay: aRelays.relays[0] })
    await eventually(() =>
      expect(a.mms.netEngine.status().relays!.list[0]!.rotatingUntil).toBeGreaterThan(Date.now())
    )
    expect(a.mms.netEngine.status().relays!.list[0]!.newKeyPending).toBeUndefined()
    expect(a.mms.netEngine.status().relays!.list[0]!.cancelling).toBeUndefined()

    // A full key chain: no new key until the time the helper names, and a refusal in words meanwhile.
    const chainUntil = Math.floor(Date.now() / 1000) + 7200
    Object.assign(aRelays.relays[0]!, { chain_full: true, chain_full_until: chainUntil })
    a.fake!.emit({ ev: 'relay.state', relay: aRelays.relays[0] })
    await eventually(() =>
      expect(a.mms.netEngine.status().relays!.list[0]).toMatchObject({
        chainFull: true,
        chainFullUntil: chainUntil * 1000
      })
    )
    await expect(a.dispatch('netEngine.relay.rotate', { relay: RELAY_ID }, true)).rejects.toMatchObject({
      message: 'Too many key changes. Try again later.',
      details: { reason: 'chain_full' }
    })
    // Once that time has passed, the chain no longer holds New relay key back.
    Object.assign(aRelays.relays[0]!, { chain_full_until: Math.floor(Date.now() / 1000) - 1 })
    a.fake!.emit({ ev: 'relay.state', relay: aRelays.relays[0] })
    await eventually(() => expect(a.mms.netEngine.status().relays!.list[0]!.chainFull).toBeUndefined())
    Object.assign(aRelays.relays[0]!, { chain_full: false, chain_full_until: null })

    await a.dispatch('netEngine.relay.remove', { relay: RELAY_ID }, true)
    expect(a.fake!.requests.filter((request) => request.op === 'relay.remove')).toEqual([
      expect.objectContaining({ relay: RELAY_ID })
    ])
    expect(a.mms.netEngine.status().relays!.list).toEqual([])
  }, 60_000)

  it('says why a link was refused', async () => {
    aRelays.enrollError = 'relay_not_authorized'
    try {
      await expect(a.dispatch('netEngine.relay.enroll', { link: LINK }, true)).rejects.toMatchObject({
        message: 'This link was used already, or has expired.',
        details: { reason: 'relay_not_authorized' }
      })
    } finally {
      delete aRelays.enrollError
    }
  })

  const route = (destination: string, approved = false) => ({
    destination,
    relay_kind: 'other',
    relay: RELAY_ID,
    from: 'manifest',
    approved,
    source: approved ? 'manifest' : null
  })
  const offer = (destinations: string[], manifest: Record<string, unknown> = { sequence: 1, issued_at: 1, expires_at: Math.floor(Date.now() / 1000) + 3600, stale: false }) => {
    bRelays.peers.set(a.endpoint, { routes: destinations.map((d) => route(d)), manifest, keys: true, caller: null })
    for (const destination of destinations)
      b.fake!.emit({ ev: 'peer.relay.offered', identity: a.endpoint, destination })
  }
  const OTHER = 'relay://relay2.example.org:8443'

  it('asks before dialling a host’s offered relay; Allow, and Stop using relay, go to the helper', async () => {
    offer([DESTINATION])
    await eventually(() => expect(device(b, aOnB)?.relay).toEqual({ offered: [DESTINATION], kinds: { [DESTINATION]: 'other' } }))

    await b.dispatch('netEngine.relay.allow', { node: aOnB, destination: DESTINATION }, true)
    expect(b.fake!.requests.filter((request) => request.op === 'peer.relay.allow')).toEqual([
      expect.objectContaining({ identity: a.endpoint, destination: DESTINATION })
    ])
    await eventually(() => expect(device(b, aOnB)?.relay).toEqual({ allowed: [DESTINATION], kinds: { [DESTINATION]: 'other' } }))

    await b.dispatch('netEngine.relay.disallow', { node: aOnB, destination: DESTINATION }, true)
    expect(b.fake!.requests.filter((request) => request.op === 'peer.relay.disallow')).toEqual([
      expect.objectContaining({ identity: a.endpoint, destination: DESTINATION })
    ])
    // Stopping is the owner's answer: the row does not ask about that relay again, even after the app restarts.
    b.fake!.emit({ ev: 'peer.relay.offered', identity: a.endpoint, destination: DESTINATION })
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(device(b, aOnB)?.relay).toBeUndefined()
  })

  it('refuses Allow for a relay the host does not offer', async () => {
    const before = b.fake!.requests.length
    await expect(
      b.dispatch('netEngine.relay.allow', { node: aOnB, destination: 'relay://elsewhere.example:443' }, true)
    ).rejects.toMatchObject({ details: { reason: 'not_offered' } })
    expect(b.fake!.requests.slice(before).some((request) => request.op === 'peer.relay.allow')).toBe(false)
  })

  it('takes Not now for good, and asks about a few relays at a time', async () => {
    const many = [OTHER, 'relay://r3.example:443', 'relay://r4.example:443', 'relay://r5.example:443', 'relay://r6.example:443']
    offer([DESTINATION, ...many])
    // DESTINATION was stopped above; of the rest, three at a time.
    await eventually(() => expect(device(b, aOnB)?.relay?.offered).toEqual(many.slice(0, 3)))
    await b.dispatch('netEngine.relay.dismiss', { node: aOnB, destination: OTHER }, true)
    expect(device(b, aOnB)?.relay?.offered).toEqual(many.slice(1, 4))
    expect(b.fake!.requests.some((request) => request.op === 'peer.relay.allow' && request.destination === OTHER)).toBe(false)
    await fabric.restartEngine(b)
    await eventually(() => expect(device(b, aOnB)?.relay?.offered).toEqual(many.slice(1, 4)))
  }, 60_000)

  it('reads each changed list once for a burst of relay events', async () => {
    // The restart before this reads the lists too: the count starts once that is over.
    for (let seen = -1; seen !== b.fake!.requests.length; ) {
      seen = b.fake!.requests.length
      await new Promise((resolve) => setTimeout(resolve, 700))
    }
    const before = b.fake!.requests.length
    for (let i = 0; i < 5; i++) b.fake!.emit({ ev: 'peer.relay.offered', identity: a.endpoint, destination: OTHER })
    b.fake!.emit({ ev: 'peer.keys', identity: a.endpoint })
    await new Promise((resolve) => setTimeout(resolve, 500))
    const ops = b.fake!.requests.slice(before).map((request) => request.op)
    expect(ops.filter((op) => op === 'peers.list')).toHaveLength(1)
    expect(ops.filter((op) => op === 'grants.list')).toHaveLength(1)
    expect(ops.filter((op) => op === 'relay.list')).toHaveLength(0)
  })

  it('reads again only the list asked for while a read was running', async () => {
    // The pairing's relay info answers slowly: a second offer arrives while the first read runs.
    b.fake!.slow.set('peers.list', 400)
    try {
      const before = b.fake!.requests.length
      b.fake!.emit({ ev: 'peer.relay.offered', identity: a.endpoint, destination: OTHER })
      await new Promise((resolve) => setTimeout(resolve, 250))
      b.fake!.emit({ ev: 'peer.relay.offered', identity: a.endpoint, destination: OTHER })
      await eventually(() => expect(b.fake!.requests.slice(before).filter((request) => request.op === 'peers.list')).toHaveLength(2))
      await new Promise((resolve) => setTimeout(resolve, 1_500))
      const ops = b.fake!.requests.slice(before).map((request) => request.op)
      expect(ops.filter((op) => op === 'peers.list')).toHaveLength(2)
      expect(ops.filter((op) => op === 'grants.list')).toHaveLength(0)
      expect(ops.filter((op) => op === 'relay.list')).toHaveLength(0)
    } finally {
      b.fake!.slow.delete('peers.list')
    }
  })

  it('marks a host’s relay info out of date when it expires by its own clock, and wakes the windows then', async () => {
    // The helper still says fresh: the app decides from expires_at.
    const expiresAt = Math.floor(Date.now() / 1000) + 3 * 86_400
    bRelays.peers.get(a.endpoint)!.manifest = { sequence: 2, issued_at: 1, expires_at: expiresAt, stale: false }
    b.fake!.emit({ ev: 'peer.manifest', identity: a.endpoint, manifest: bRelays.peers.get(a.endpoint)!.manifest })
    await eventually(() =>
      expect(b.fake!.requests.filter((request) => request.op === 'peers.list').length).toBeGreaterThan(0)
    )
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(device(b, aOnB)?.relay?.stale).toBeUndefined()

    // Ten seconds before the expiry (by a fake clock), the status schedules the windows' next read for it.
    vi.useFakeTimers({ toFake: ['Date'] })
    const timers = vi.spyOn(globalThis, 'setTimeout')
    try {
      vi.setSystemTime(expiresAt * 1000 - 10_000)
      b.mms.netEngine.status()
      expect(device(b, aOnB)?.relay?.stale).toBeUndefined()
      // Just past the expiry: a helper request's own 10 s deadline is not it.
      const call = timers.mock.calls.find(([, ms]) => typeof ms === 'number' && ms > 10_000 && ms <= 11_000)
      expect(call).toBeDefined()
      timers.mockRestore()

      // When it fires, past the expiry, the windows read again and the row says so.
      vi.setSystemTime(expiresAt * 1000 + 1_000)
      const told = b.events.filter((event) => JSON.stringify(event).includes('"net-engine"')).length
      ;(call![0] as () => void)()
      expect(b.events.filter((event) => JSON.stringify(event).includes('"net-engine"')).length).toBeGreaterThan(told)
      expect(device(b, aOnB)?.relay?.stale).toBe(true)
    } finally {
      timers.mockRestore()
      vi.useRealTimers()
    }
  })

  it('says a device past the relay limit can’t come through it, with the limit the helper names', async () => {
    expect(device(a, bOnA)?.relay?.limit).toBeUndefined()
    aRelays.grants.set(b.endpoint, 'limit')
    a.fake!.emit({ ev: 'peer.keys', identity: b.endpoint })
    // No relay of A's names a limit yet: none is assumed.
    await eventually(() => expect(device(a, bOnA)?.relay).toEqual({ limit: {} }))
    await a.dispatch('netEngine.relay.enroll', { link: `mousse-relay://relay3.example:443/#${'E'.repeat(43)}.${'C'.repeat(22)}` }, true)
    aRelays.relays[aRelays.relays.length - 1]!.callers_max = 128
    a.fake!.emit({ ev: 'relay.state', relay: aRelays.relays[aRelays.relays.length - 1] })
    await eventually(() => expect(device(a, bOnA)?.relay).toEqual({ limit: { callersMax: 128 } }))
  }, 60_000)

  it('says a fixed line for a refusal it has no words for, never the helper’s reason', async () => {
    aRelays.enrollError = 'relay_new_thing'
    try {
      await expect(a.dispatch('netEngine.relay.enroll', { link: LINK }, true)).rejects.toMatchObject({
        message: "The relay request didn't go through.",
        details: { reason: 'relay_new_thing' }
      })
    } finally {
      delete aRelays.enrollError
    }
  })

  it('asks a helper that is still starting for its relays again, a bounded number of times', async () => {
    fabric.network.relays.set(identity('d'), { ...relays(), listFailures: 2 })
    fabric.network.relays.set(identity('e'), { ...relays(), listFailures: 1_000 })
    const d = await fabric.computer('d')
    const e = await fabric.computer('e')
    await eventually(() => expect(d.mms.netEngine.status().relays).toEqual({ available: true, list: [] }), 15_000)
    // relayReadTries (5) asks, relayReadRetryMs apart, then none until the next relay event.
    await eventually(
      () => expect(e.fake!.requests.filter((request) => request.op === 'relay.list')).toHaveLength(5),
      15_000
    )
    await new Promise((resolve) => setTimeout(resolve, 1_500))
    expect(e.fake!.requests.filter((request) => request.op === 'relay.list')).toHaveLength(5)
    expect(e.mms.netEngine.status().relays).toBeUndefined()
  }, 60_000)

  it('shows no relays from a helper without them, and refuses relay calls there', async () => {
    expect(c.mms.netEngine.status().relays).toBeUndefined()
    await expect(c.dispatch('netEngine.relay.enroll', { link: LINK }, true)).rejects.toMatchObject({
      details: { reason: 'no_relays' }
    })
  })
})

/**
 * The relay trust rule through the service and its helper: a relay this computer already trusts is allowed through
 * `peer.relay.allow` without a card; a relay never trusted here asks; and the Mousse relay's blocks show only while
 * a connection runs through it. H is reached only through Mousse's relay (every dial to H comes up on it); both are
 * signed in to Mousse ID.
 */
describe('relays trusted without asking', () => {
  const fabric = new Fabric()
  const HOSTED_ID = '22'.repeat(32)
  // A Mousse relay comes from the helper as its opaque key, never an address (§7).
  const MOUSSE = `mousse-relay:${HOSTED_ID}`
  const STRANGER = 'relay://198.51.100.7:443'
  const LINKED = { configured: true, state: 'connected', url: 'https://plus.test', account: { plan: 'active', plan_id: 'free' } }
  const blocks = { state: 'funded', bytes_left: 5000, lasts_secs: 7200 }
  let h: Computer, g: Computer
  let hOnG = ''
  const gRelays = relays()
  beforeAll(async () => {
    fabric.network.minor = 1
    for (const name of ['h', 'g']) {
      fabric.network.routes.set(identity(name), [`tcp://192.168.62.${name === 'h' ? 1 : 2}:47100`])
      fabric.network.ports.set(identity(name), 47100)
      fabric.network.plus.set(identity(name), { answers: { 'plus.status': LINKED, 'removal.list': {} } })
    }
    fabric.network.relayed.set(identity('h'), MOUSSE)
    fabric.network.relays.set(identity('h'), relays())
    fabric.network.relays.set(identity('g'), gRelays)
    h = await fabric.computer('h')
    g = await fabric.computer('g')
  }, 120_000)
  afterAll(() => fabric.close(), 120_000)

  const device = (on: Computer, node: string) =>
    on.mms.netEngine.status().devices.find((row) => row.node === node)

  it('shows the Mousse relay’s blocks only while a connection runs through it', async () => {
    h.fake!.emit({ ev: 'plus.relay', relay: HOSTED_ID, interactive: blocks, bulk: blocks })
    await eventually(() => expect(h.mms.netEngine.status().plus?.relay?.interactive).toBeDefined())
    // Signed in, blocks held, nothing paired: not in use.
    expect(h.mms.netEngine.status().plus?.relayInUse).toBeUndefined()
    ;({ ownerOnCaller: hOnG } = await fabric.pair(h, g))
    asPlus(g, hOnG)
    // G's dial to H comes up on the Mousse relay: H's own inbound session runs through it.
    await eventually(() => expect(h.mms.netEngine.status().plus?.relayInUse).toBe(true))
    await eventually(() => expect(device(g, hOnG)).toMatchObject({ route: 'relay', viaKind: 'mousse' }))
  }, 120_000)

  it('allows the Mousse relay without asking, asks about a relay never trusted here, and never takes back Not now', async () => {
    // Paired here when this test runs alone.
    if (!hOnG) ({ ownerOnCaller: hOnG } = await fabric.pair(h, g))
    asPlus(g, hOnG)
    // The helper says whose each relay is: the stranger's address beside the hosted relay's id is `other`.
    g.fake!.emit({ ev: 'plus.relay', relay: HOSTED_ID, interactive: blocks })
    const route = (destination: string, kind: string) => ({ destination, relay_kind: kind, relay: HOSTED_ID, from: 'manifest', approved: false, source: null })
    const manifest = { sequence: 1, issued_at: 1, expires_at: Math.floor(Date.now() / 1000) + 3600, stale: false }
    const before = g.fake!.requests.length
    gRelays.peers.set(h.endpoint, {
      routes: [route(MOUSSE, 'mousse'), route(STRANGER, 'other')],
      manifest,
      keys: true,
      caller: null
    })
    g.fake!.emit({ ev: 'peer.relay.offered', identity: h.endpoint, destination: STRANGER })
    await eventually(() =>
      expect(g.fake!.requests.slice(before).filter((request) => request.op === 'peer.relay.allow')).toEqual([
        expect.objectContaining({ identity: h.endpoint, destination: MOUSSE })
      ])
    )
    // The Mousse relay is in use without a card, named by whose it is; the stranger asks.
    await eventually(() =>
      expect(device(g, hOnG)?.relay).toEqual({
        offered: [STRANGER],
        allowed: [MOUSSE],
        kinds: { [MOUSSE]: 'mousse', [STRANGER]: 'other' }
      })
    )
    expect(device(g, hOnG)).toMatchObject({ viaKind: 'mousse', viaDestination: MOUSSE })
    expect(device(g, hOnG)?.via).toBeUndefined()

    // Stop using the Mousse relay, by the key: it goes back to the helper as it is, and is not allowed again on its
    // own, even after a restart.
    await g.dispatch('netEngine.relay.disallow', { node: hOnG, destination: MOUSSE }, true)
    expect(g.fake!.requests.filter((request) => request.op === 'peer.relay.disallow')).toEqual([
      expect.objectContaining({ identity: h.endpoint, destination: MOUSSE })
    ])
    await g.dispatch('netEngine.relay.dismiss', { node: hOnG, destination: STRANGER }, true)
    await fabric.restartEngine(g)
    // The restarted helper's app reads the relay info again, and hears of the hosted relay again.
    g.fake!.emit({ ev: 'plus.relay', relay: HOSTED_ID, interactive: blocks })
    g.fake!.emit({ ev: 'peer.relay.offered', identity: h.endpoint, destination: MOUSSE })
    await eventually(() => expect(g.fake!.requests.some((request) => request.op === 'peers.list')).toBe(true))
    await new Promise((resolve) => setTimeout(resolve, 600))
    expect(g.fake!.requests.filter((request) => request.op === 'peer.relay.allow')).toEqual([])
    expect(device(g, hOnG)?.relay?.offered).toBeUndefined()
  }, 120_000)

  it('allows nothing without asking while the owner’s Not now answers can’t be read', async () => {
    const OTHER_MOUSSE = `mousse-relay:${'44'.repeat(32)}`
    const folder = (g.mms.netEngine as unknown as { directory: string }).directory
    writeFileSync(join(folder, 'relay-dismissed.json'), '{ not json')
    await fabric.restartEngine(g)
    const before = g.fake!.requests.length
    gRelays.peers.get(h.endpoint)!.routes.push({ destination: OTHER_MOUSSE, relay_kind: 'mousse', from: 'manifest', approved: false, source: null })
    g.fake!.emit({ ev: 'peer.relay.offered', identity: h.endpoint, destination: OTHER_MOUSSE })
    // Every relay asks instead, the new Mousse relay too, as the earlier answers can't be read.
    await eventually(() => expect(device(g, hOnG)?.relay?.offered).toEqual(expect.arrayContaining([STRANGER, OTHER_MOUSSE])))
    expect(g.fake!.requests.slice(before).filter((request) => request.op === 'peer.relay.allow')).toEqual([])
  }, 120_000)
})

/**
 * Remove on a Mousse relay's row: the window holds only the relay's opaque key, which goes back to the helper as it
 * is, and the owner's no stays saved here, so an offer of that relay neither allows it nor asks about it again, after
 * a restart too.
 */
describe('removing a relay route', () => {
  const fabric = fabricOf()
  const HOSTED_ID = '33'.repeat(32)
  const MOUSSE = `mousse-relay:${HOSTED_ID}`
  const LINKED = { configured: true, state: 'connected', url: 'https://plus.test', account: { plan: 'active', plan_id: 'free' } }
  let h: Computer, g: Computer
  const gRelays = relays()
  beforeAll(async () => {
    for (const name of ['h', 'g']) {
      fabric.network.routes.set(identity(name), [`tcp://192.168.63.${name === 'h' ? 1 : 2}:47100`])
      fabric.network.ports.set(identity(name), 47100)
      fabric.network.plus.set(identity(name), { answers: { 'plus.status': LINKED, 'removal.list': {} } })
    }
    fabric.network.relayed.set(identity('h'), MOUSSE)
    fabric.network.relays.set(identity('h'), relays())
    fabric.network.relays.set(identity('g'), gRelays)
    h = await fabric.computer('h')
    g = await fabric.computer('g')
  }, 120_000)
  afterAll(() => fabric.close(), 120_000)

  it('sends the helper the Mousse relay’s key, and keeps the no across a restart', async () => {
    const { ownerOnCaller: hOnG } = await fabric.pair(h, g)
    asPlus(g, hOnG)
    const device = () => g.mms.netEngine.status().devices.find((row) => row.node === hOnG)
    g.fake!.emit({ ev: 'plus.relay', relay: HOSTED_ID, interactive: { state: 'funded', bytes_left: 5000, lasts_secs: 7200 } })
    const manifest = { sequence: 1, issued_at: 1, expires_at: Math.floor(Date.now() / 1000) + 3600, stale: false }
    gRelays.peers.set(h.endpoint, {
      routes: [{ destination: MOUSSE, relay_kind: 'mousse', from: 'manifest', approved: false, source: null }],
      manifest,
      keys: true,
      caller: null
    })
    g.fake!.emit({ ev: 'peer.relay.offered', identity: h.endpoint, destination: MOUSSE })
    await eventually(() => expect(device()?.relay?.allowed).toEqual([MOUSSE]))
    await g.dispatch('netEngine.route.remove', { node: hOnG, destination: MOUSSE }, true)
    expect(g.fake!.requests.filter((request) => request.op === 'peer.route.remove')).toEqual([
      expect.objectContaining({ identity: h.endpoint, destination: MOUSSE })
    ])
    await fabric.restartEngine(g)
    const before = g.fake!.requests.length
    g.fake!.emit({ ev: 'plus.relay', relay: HOSTED_ID, interactive: { state: 'funded', bytes_left: 5000, lasts_secs: 7200 } })
    g.fake!.emit({ ev: 'peer.relay.offered', identity: h.endpoint, destination: MOUSSE })
    await eventually(() => expect(g.fake!.requests.some((request) => request.op === 'peers.list')).toBe(true))
    await new Promise((resolve) => setTimeout(resolve, 600))
    expect(g.fake!.requests.slice(before).filter((request) => request.op === 'peer.relay.allow')).toEqual([])
    expect(device()?.relay?.offered).toBeUndefined()
  }, 120_000)

  it('forgets the no with the device: paired again after a Remove, its relay is used at once', async () => {
    const [before] = g.mms.netEngine.status().devices
    asPlus(g, before!.node, null)
    await g.dispatch('netEngine.remove', { node: before!.node }, true)
    const { ownerOnCaller: hOnG } = await fabric.pair(h, g)
    asPlus(g, hOnG)
    g.fake!.emit({ ev: 'peer.relay.offered', identity: h.endpoint, destination: MOUSSE })
    await eventually(() =>
      expect(g.mms.netEngine.status().devices.find((row) => row.node === hOnG)?.relay?.allowed).toEqual([MOUSSE])
    )
  }, 120_000)

  it('finishes the removal and keeps the no for this run when it can’t be saved', async () => {
    const OTHER = `mousse-relay:${'34'.repeat(32)}`
    const key = OTHER
    const hOnG = g.mms.netEngine.status().devices[0]!.node
    const device = () => g.mms.netEngine.status().devices.find((row) => row.node === hOnG)
    gRelays.peers.get(h.endpoint)!.routes.push({ destination: OTHER, relay_kind: 'mousse', from: 'manifest', approved: false, source: null })
    g.fake!.emit({ ev: 'peer.relay.offered', identity: h.endpoint, destination: OTHER })
    await eventually(() => expect(device()?.relay?.allowed).toContain(OTHER))
    // The answers file can't be written: a folder stands where it goes.
    const folder = (g.mms.netEngine as unknown as { directory: string }).directory
    rmSync(join(folder, 'relay-dismissed.json'), { force: true })
    mkdirSync(join(folder, 'relay-dismissed.json'))
    writeFileSync(join(folder, 'relay-dismissed.json', 'keep'), '')
    await expect(g.dispatch('netEngine.route.remove', { node: hOnG, destination: key }, true)).rejects.toMatchObject({
      details: { reason: 'store_failed' }
    })
    expect(g.fake!.requests.filter((request) => request.op === 'peer.route.remove').at(-1)).toEqual(
      expect.objectContaining({ identity: h.endpoint, destination: OTHER })
    )
    // Cleaned up anyway: the relay is no longer allowed here, and its offer does not ask this run.
    expect(device()?.relay?.allowed ?? []).not.toContain(key)
    g.fake!.emit({ ev: 'peer.relay.offered', identity: h.endpoint, destination: OTHER })
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(device()?.relay?.offered ?? []).not.toContain(OTHER)
  }, 120_000)
})

/**
 * A pairing that becomes a Plus computer's only when grant reconciliation commits (`source: 'account'`): its managed
 * relay is allowed then, not left waiting for some later event.
 */
describe('a Plus computer’s managed relay after grant reconciliation', () => {
  const fabric = new Fabric()
  const HOSTED_ID = '55'.repeat(32)
  const MOUSSE = `mousse-relay:${HOSTED_ID}`
  const LINKED = { configured: true, state: 'connected', url: 'https://plus.test', account: { plan: 'active', plan_id: 'free' } }
  let h: Computer, g: Computer
  const gRelays = relays()
  beforeAll(async () => {
    fabric.network.minor = 1
    for (const name of ['h', 'g']) {
      fabric.network.routes.set(identity(name), [`tcp://192.168.66.${name === 'h' ? 1 : 2}:47100`])
      fabric.network.ports.set(identity(name), 47100)
      fabric.network.plus.set(identity(name), { answers: { 'plus.status': LINKED, 'removal.list': {} } })
    }
    fabric.network.relays.set(identity('h'), relays())
    fabric.network.relays.set(identity('g'), gRelays)
    h = await fabric.computer('h')
    g = await fabric.computer('g')
  }, 120_000)
  afterAll(() => fabric.close(), 120_000)

  it('allows it once reconciliation commits the account grant', async () => {
    const { ownerOnCaller: hOnG } = await fabric.pair(h, g)
    g.fake!.emit({ ev: 'plus.relay', relay: HOSTED_ID, interactive: { state: 'funded', bytes_left: 5000, lasts_secs: 7200 } })
    gRelays.peers.set(h.endpoint, {
      routes: [{ destination: MOUSSE, relay_kind: 'mousse', from: 'manifest', approved: false, source: null }],
      manifest: { sequence: 1, issued_at: 1, expires_at: Math.floor(Date.now() / 1000) + 3600, stale: false },
      keys: true,
      caller: null
    })
    g.fake!.emit({ ev: 'peer.relay.offered', identity: h.endpoint, destination: MOUSSE })
    const allows = () => g.fake!.requests.filter((request) => request.op === 'peer.relay.allow')
    await new Promise((resolve) => setTimeout(resolve, 600))
    // Not on the account yet: it asks.
    expect(allows()).toEqual([])
    // The account grant lands on the row without any relay event, as reconciliation writes it.
    const engine = g.mms.netEngine as unknown as {
      started: {
        peers: { update(node: string, change: { source: 'account' }): unknown }
        pairing: { reconcileGrants(): Promise<void> }
      }
    }
    engine.started.peers.update(hOnG, { source: 'account' })
    await engine.started.pairing.reconcileGrants()
    await eventually(() => expect(allows()).toEqual([expect.objectContaining({ identity: h.endpoint, destination: MOUSSE })]))
  }, 120_000)
})
