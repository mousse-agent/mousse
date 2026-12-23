import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { NetService } from '../../src/mms/net/NetService'
import type { SyncSupervisor } from '../../src/mms/net/sync/supervisor'
import { newId, type NodeId, type UserId } from '../../src/shared/net'
import type { Device } from '../../src/renderer/lib/netDevices'

/**
 * Each computer keeps its own record of which devices of its user's list are connected here. Two members open no
 * session until each connected the other; the keeper and a member always do, and serve each other nothing but the
 * keeper's control traffic until connected.
 */
const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function directory(): string {
  const path = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-connected-')))
  cleanups.push(() => rmSync(path, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }))
  return path
}
function service(path: string): NetService {
  const net = new NetService({ profileDir: path })
  cleanups.push(() => net.shutdown())
  return net
}

type Computer = { path: string; net: NetService; node: NodeId; user: UserId }
async function keeper(name = 'Studio Mac'): Promise<Computer> {
  const path = directory(),
    net = service(path)
  await net.request('net.init', { name, listen: true, port: 0 })
  await net.request('net.protect', { passphrase: 'connected-keeper' })
  const self = net.runtime().identity.self()!
  return { path, net, node: self.node, user: self.user }
}
/** A computer that joins `to` with a link it made, and listens so others can dial it. */
async function member(to: Computer, name: string, options: { path?: string } = {}): Promise<Computer> {
  const path = options.path ?? directory(),
    net = service(path)
  const link = (await to.net.request('bridge.invite', {})) as { invite: string }
  const joined = (await net.request('bridge.join', { invite: link.invite, name })) as { node: NodeId; user: UserId }
  await net.request('net.init', { listen: true, port: 0 })
  await vi.waitFor(() => expect(to.net.status().peers).toContainEqual({ node: joined.node, state: 'open' }), { timeout: 15_000 })
  await vi.waitFor(() => expect(open(net, to.node)).toBe(true), { timeout: 15_000 })
  return { path, net, node: joined.node, user: joined.user }
}
const internals = (net: NetService) =>
  net as unknown as { refreshPeers(): void; supervisors: Map<NodeId, SyncSupervisor> }
const device = async (on: NetService, node: NodeId) =>
  ((await on.request('bridge.nodes', {})) as { nodes: Device[] }).nodes.find((row) => row.node === node)!
const open = (on: NetService, node: NodeId) => {
  try {
    return on.session(node).state() === 'open'
  } catch {
    return false
  }
}
const info = (on: NetService, node: NodeId) =>
  on.session(node).rpc('net.info', {}, { id: newId('rpc'), deadlineMs: 5000 })
const notConnected = { code: 'forbidden', details: { reason: 'not_connected' } }

describe('two members of one keeper', () => {
  it('open no session and list nothing of each other until each connects the other', async () => {
    const a = await keeper(),
      b = await member(a, 'Laptop'),
      c = await member(a, 'Desk PC')
    // B learns C's routes (as from another device): they are kept, and never dialled.
    b.net.adoptRoutes(c.net.signedRoutes(), c.node)
    internals(b.net).refreshPeers()
    expect(internals(b.net).supervisors.has(c.node)).toBe(false)
    expect(await device(b.net, c.node)).toMatchObject({ connection: 'none', routeHeld: true })
    expect(await device(c.net, b.node)).toMatchObject({ connection: 'none', routeHeld: false })
    // The keeper and the computer it joined through are connected at the invitation, both ways.
    expect(await device(b.net, a.node)).toMatchObject({ connection: 'connected' })
    expect(await device(a.net, b.node)).toMatchObject({ connection: 'connected' })

    // B connects C. C has not connected B, so it refuses B in its hello, with the reason, and B waits.
    await b.net.request('bridge.connect', { node: c.node })
    await vi.waitFor(() => {
      const supervisor = internals(b.net).supervisors.get(c.node)
      expect(supervisor?.lastError()).toBe('forbidden')
      expect(supervisor?.lastReason()).toBe('not_connected')
    }, { timeout: 15_000 })
    expect(open(b.net, c.node)).toBe(false)
    expect(open(c.net, b.node)).toBe(false)
    // C kept the routes B sent in the hello it refused, so Connect can reach B from there.
    expect(await device(c.net, b.node)).toMatchObject({ connection: 'none', routeHeld: true })

    // C connects B: the session opens, and each serves the other.
    await c.net.request('bridge.connect', { node: b.node })
    await vi.waitFor(() => expect(open(b.net, c.node) && open(c.net, b.node)).toBe(true), { timeout: 15_000 })
    expect(await info(b.net, c.node)).toMatchObject({ v: 1 })
    expect(await info(c.net, b.node)).toMatchObject({ v: 1 })

    // Disconnect on one end ends the session, tells the other why, and stops the dialling there.
    await c.net.request('bridge.disconnect', { node: b.node })
    await vi.waitFor(() => expect(open(b.net, c.node) || open(c.net, b.node)).toBe(false), { timeout: 15_000 })
    expect(await device(c.net, b.node)).toMatchObject({ connection: 'disconnected', routeHeld: true })
    expect(internals(c.net).supervisors.has(b.node)).toBe(false)
  }, 90_000)
})

describe('the keeper and a member', () => {
  it('keep a control session while the member is disconnected on either end, in both dial directions, and refuse application calls on it', async () => {
    const a = await keeper(),
      b = await member(a, 'Laptop')
    await a.net.request('bridge.disconnect', { node: b.node })
    await b.net.request('bridge.disconnect', { node: a.node })
    // Each dials the other: the hello is admitted both ways.
    const dial = async (from: Computer, to: Computer) => {
      const { routes } = (await to.net.request('net.routes', {})) as { routes: never }
      const transportKey = (from.net as unknown as { currentNode(node: NodeId): { keys: { transport: string } } }).currentNode(to.node).keys.transport
      return from.net.connectDomainSession({ node: to.node, user: to.user, transportKey, routes } as never, new AbortController().signal)
    }
    for (const [from, to] of [[a, b], [b, a]] as const) {
      const session = await dial(from, to)
      cleanups.push(() => session.close())
      expect(session.state()).toBe('open')
      // Application calls are refused both ways; the keeper's control calls pass.
      await expect(session.rpc('net.info', {}, { id: newId('rpc'), deadlineMs: 5000 })).rejects.toMatchObject(notConnected)
      expect(await session.rpc('authority.transfer.ready', {}, { id: newId('rpc'), deadlineMs: 5000 })).toMatchObject({ node: to.node })
    }
    // Connecting on one end takes effect on the open session, with no redial: that end serves the other again.
    await a.net.request('bridge.connect', { node: b.node })
    expect(await info(b.net, a.node)).toMatchObject({ v: 1 })
    await expect(info(a.net, b.node)).rejects.toMatchObject(notConnected)
  }, 90_000)

  it('a member disconnected on both ends still gets the list from the keeper, as renewals travel', async () => {
    const a = await keeper(),
      b = await member(a, 'Laptop')
    await a.net.request('bridge.disconnect', { node: b.node })
    await b.net.request('bridge.disconnect', { node: a.node })
    // The pair keeps its session for control traffic; a new list signed by the keeper reaches the member on it.
    await vi.waitFor(() => expect(open(b.net, a.node)).toBe(true), { timeout: 15_000 })
    await a.net.request('bridge.rename', { node: b.node, name: 'Laptop renamed' })
    await vi.waitFor(async () => expect((await device(b.net, b.node)).name).toBe('Laptop renamed'), { timeout: 15_000 })
  }, 60_000)

  it('moves the rule with the role: a pair that lost the keeper ends, and a pair that gained it opens', async () => {
    const a = await keeper(),
      b = await member(a, 'Laptop'),
      c = await member(a, 'Desk PC')
    await b.net.request('net.protect', { passphrase: 'connected-laptop' })
    // A disconnects C: as the keeper it keeps a control session with C.
    await a.net.request('bridge.disconnect', { node: c.node })
    expect(open(a.net, c.node)).toBe(true)
    // B holds C's routes, and the two never connected each other: no session.
    b.net.adoptRoutes(c.net.signedRoutes(), c.node)
    internals(b.net).refreshPeers()
    expect(open(b.net, c.node)).toBe(false)

    await a.net.request('net.authority.transfer', { node: b.node })
    await vi.waitFor(() => expect(b.net.status().self?.isAuthority).toBe(true), { timeout: 15_000 })
    // A is a member now, and C is not connected on A: their session ends. B keeps the list: B and C get one.
    await vi.waitFor(() => expect(open(a.net, c.node) || open(c.net, a.node)).toBe(false), { timeout: 15_000 })
    await vi.waitFor(() => expect(open(b.net, c.node)).toBe(true), { timeout: 15_000 })
    // It carries the keeper's control traffic only.
    await expect(info(b.net, c.node)).rejects.toMatchObject(notConnected)
  }, 120_000)
})

describe('how a device becomes connected', () => {
  it('keeps a disconnection and does not connect another listed device on restart', async () => {
    const a = await keeper(),
      b = await member(a, 'Laptop'),
      c = await member(a, 'Desk PC')
    await vi.waitFor(async () => expect(await device(b.net, c.node)).toMatchObject({ connection: 'none' }))
    await b.net.request('net.protect', { passphrase: 'connected-laptop' })
    await b.net.request('bridge.disconnect', { node: a.node })
    await b.net.shutdown()
    // A current layout with unused metadata from a build that still tracked connection conversion.
    const db = new DatabaseSync(join(b.path, 'net', 'net.db'))
    db.exec(`
      CREATE TABLE IF NOT EXISTS net_schema_migrations(version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS net_local_markers(name TEXT PRIMARY KEY, at INTEGER NOT NULL) STRICT;
      DELETE FROM net_local_markers;
    `)
    db.close()

    const restarted = service(b.path)
    expect(restarted.runtime().keys.state()).toBe('locked')
    expect(restarted.runtime().connections.state(a.node)).toBe('disconnected')
    expect(restarted.runtime().connections.state(c.node)).toBe('none')
  }, 90_000)
})
