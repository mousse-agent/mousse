import { afterEach, describe, expect, it } from 'vitest'
import { Duplex } from 'node:stream'
import type {
  OpenSecureChannel,
  PeerRef,
  SecureChannel,
  Transport,
  TransportStatus
} from '../../../src/mms/net/contracts'
import { RouteManagerImpl } from '../../../src/mms/net/link/routeManager'
import { DirectTransport } from '../../../src/mms/net/transports/direct'
import { memoryPair } from '../../../src/mms/net/transports/memory'
import { generateSelfSignedCert, fingerprint } from '../../../src/mms/net/link/selfSignedCert'
import { openSecureChannel } from '../../../src/mms/net/link/secureChannel'
import { FakeClock } from '../harness/FakeClock'

const cleanup: Array<() => void | Promise<void>> = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})
const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))
const user = 'usr_00000000000000000000000000' as const,
  node = 'nod_00000000000000000000000000' as const
const credentials = generateSelfSignedCert('route-test')
const peer = (
  transportKey = Buffer.from(credentials.publicKeySpki).toString('base64url')
): PeerRef => ({
  node,
  user,
  transportKey,
  routes: [{ transport: 'memory', address: 'target', priority: 0 }]
})
const fakeChannel = (stream: Duplex, key: string): SecureChannel => ({
  stream,
  peerTransportKey: key,
  close: () => stream.destroy(),
  exporter: () => new Uint8Array(32)
})
const fakeTransport = (
  dial: Transport['dial'],
  resolve?: (signal: AbortSignal) => Promise<void>
): Transport & { resolve?: (route: unknown, signal: AbortSignal) => Promise<void> } => ({
  id: 'memory',
  traits: { canListen: true, canDial: true, readsPlaintext: false, needsAccount: false },
  provision: async () => {},
  listen: async () => ({ close: async () => {} }),
  teardown: async () => {},
  status: () => ({ state: 'ready', routes: [] }),
  onStatus: () => () => {},
  dial,
  ...(resolve ? { resolve: (_route: unknown, signal: AbortSignal) => resolve(signal) } : {})
})

describe('RouteManager real transport/TLS paths', () => {
  it('uses a resolved real WebSocket route and refuses a mismatched certificate', async () => {
    const client = new DirectTransport(),
      server = new DirectTransport({ enabled: true }),
      serverKeys = generateSelfSignedCert('route-server')
    await client.provision()
    await server.provision()
    cleanup.push(async () => {
      await client.teardown()
      await server.teardown()
    })
    let inbound: Promise<SecureChannel> | undefined
    await server.listen((raw) => {
      inbound = openSecureChannel(raw, {
        role: 'server',
        credentials: serverKeys,
        expectedPeerFingerprint: fingerprint(credentials.publicKeySpki),
        deadlineMs: 2000
      })
      void inbound.catch(() => {})
    })
    const manager = new RouteManagerImpl({ node, transports: [client], credentials })
    const target = peer(Buffer.from(serverKeys.publicKeySpki).toString('base64url'))
    target.routes = server.status().routes.map((route) => ({
      ...route,
      address: route.address.replace('127.0.0.1', 'localhost')
    }))
    const opened = await manager.connect(target, new AbortController().signal),
      remote = await inbound!
    cleanup.push(() => {
      opened.channel.close()
      remote.close()
    })
    expect(opened.route.address).toContain('localhost')
    const wrong = peer()
    wrong.routes = target.routes
    await expect(manager.connect(wrong, new AbortController().signal)).rejects.toMatchObject({
      code: 'peer_key_mismatch'
    })
    expect(manager.health(node)[0].lastError).toBe('peer_key_mismatch')
  })
})

describe('RouteManager remembered addresses', () => {
  // Each route answers with its own key: a remembered address now held by another device, and the peer's signed route.
  const racing = (remembered: string[] | undefined) => {
    const clock = new FakeClock(),
      right = Buffer.from(credentials.publicKeySpki).toString('base64url'),
      other = Buffer.from(generateSelfSignedCert('another-device').publicKeySpki).toString('base64url'),
      keyOf = new WeakMap<Duplex, string>()
    const transport = fakeTransport(async (route) => {
      const raw = new Duplex({ read() {}, write(_chunk, _encoding, done) { done() } })
      keyOf.set(raw, route.address === 'stale' ? other : right)
      return raw
    })
    const openChannel: OpenSecureChannel = async (raw) => fakeChannel(raw as Duplex, keyOf.get(raw as Duplex)!)
    const manager = new RouteManagerImpl({ node, transports: [transport], credentials, clock, staggerMs: 250, openChannel })
    const target: PeerRef = {
      ...peer(right),
      routes: [
        { transport: 'memory', address: 'stale', priority: -5 },
        { transport: 'memory', address: 'target', priority: 0 }
      ],
      ...(remembered ? { remembered } : {})
    }
    const connected = manager.connect(target, new AbortController().signal)
    return { clock, manager, connected }
  }

  it('a remembered address answering with another key fails alone, and the signed route still opens', async () => {
    const { clock, manager, connected } = racing(['stale'])
    await tick()
    clock.advance(250)
    const opened = await connected
    cleanup.push(() => opened.channel.close())
    expect(opened.route.address).toBe('target')
    expect(manager.health(node).map((route) => [route.route.address, route.state, route.lastError])).toEqual([
      ['stale', 'failing', 'peer_key_mismatch'],
      ['target', 'ok', undefined]
    ])
  })

  it('another key on a route that is not only remembered still ends the race', async () => {
    const { connected } = racing(undefined)
    await expect(connected).rejects.toMatchObject({ code: 'peer_key_mismatch' })
  })
})

describe('RouteManager bounded phases and cancellation', () => {
  it('cancels a connecting attempt and prevents adoption/leaks when an opener ignores cancellation', async () => {
    const clock = new FakeClock(),
      raw = memoryPair(clock),
      controller = new AbortController()
    cleanup.push(() => raw.cut())
    let late!: (channel: SecureChannel) => void
    const manager = new RouteManagerImpl({
      node,
      transports: [fakeTransport(async () => raw.a)],
      credentials,
      clock,
      openChannel: async () =>
        new Promise<SecureChannel>((resolve) => {
          late = resolve
        })
    })
    const pending = manager.connect(peer(), controller.signal).catch((error) => error)
    await tick()
    controller.abort('stop')
    expect(await pending).toMatchObject({ code: 'cancelled' })
    late(fakeChannel(raw.a, peer().transportKey))
    await tick()
    expect(raw.a.destroyed).toBe(true)
    expect(clock.pending()).toBe(0)
  })
  it('never bypasses pinning with an injected opener and returns immutable monotonic local route records', async () => {
    const clock = new FakeClock(),
      raw = memoryPair(clock)
    cleanup.push(() => raw.cut())
    let routes: TransportStatus['routes'] = [{ transport: 'memory', address: 'self', priority: 0 }]
    const transport = fakeTransport(async () => raw.a)
    transport.status = () => ({ state: 'ready', routes })
    const manager = new RouteManagerImpl({
      node,
      transports: [transport],
      credentials,
      clock,
      routesVersion: 7,
      openChannel: async (stream) => fakeChannel(stream, 'wrong')
    })
    await expect(manager.connect(peer(), new AbortController().signal)).rejects.toMatchObject({
      code: 'peer_key_mismatch'
    })
    expect(raw.a.destroyed).toBe(true)
    const first = manager.localRoutes()
    expect(first.version).toBe(8)
    first.routes[0].address = 'tampered'
    expect(manager.localRoutes().routes[0].address).toBe('self')
    clock.advance(1)
    expect(manager.localRoutes()).toMatchObject({ version: 8, issuedAt: first.issuedAt })
    routes = [{ transport: 'memory', address: 'new', priority: 0 }]
    expect(manager.localRoutes().version).toBe(9)
  })
})
