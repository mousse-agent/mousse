import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { NetService } from '../../src/mms/net/NetService'
import { ENGINE_PRESENCE_TABLE, ensurePresenceTable, parsePeerInfo, PeerPresence } from '../../src/mms/net/presence'
import { NetDatabase } from '../../src/mms/net/store/database'
import { type NodeId } from '../../src/shared/net'
import type { SelfUpdateReport } from '../../src/shared/updates'
import { FakeClock } from './harness/FakeClock'

const cleanups: Array<() => Promise<void> | void> = []
let savedVersion: string | undefined
beforeEach(() => {
  savedVersion = process.env.MOUSSE_VERSION
  process.env.MOUSSE_VERSION = '0.1.3'
})
afterEach(async () => {
  if (savedVersion === undefined) delete process.env.MOUSSE_VERSION
  else process.env.MOUSSE_VERSION = savedVersion
  vi.restoreAllMocks()
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

interface Row {
  node: string
  self: boolean
  state: string
  version?: string
  platform?: string
  route?: { transport?: string; address?: string; direction: string }
  routes: Array<{ route: { transport: string }; state: string; lastError?: string }>
  error?: string
  lastSeenAt?: number
  olderThanThis: boolean
  newerThanThis?: boolean
  update?: SelfUpdateReport
}

function service(
  path = mkdtempSync(join(tmpdir(), 'net-presence-')),
  selfUpdate?: () => SelfUpdateReport
): { net: NetService; path: string } {
  const net = new NetService({ profileDir: path, ...(selfUpdate ? { selfUpdate } : {}) })
  cleanups.push(
    () => rmSync(path, { recursive: true, force: true }),
    () => net.shutdown()
  )
  return { net, path }
}
const nodes = async (net: NetService): Promise<Row[]> =>
  ((await net.request('bridge.nodes', {})) as { nodes: Row[] }).nodes
const rowFor = async (net: NetService, node: string): Promise<Row> =>
  (await nodes(net)).find((row) => row.node === node)!

/** An authority listening on loopback and a follower enrolled through it. */
async function pair(
  patchAuthority?: (rpc: { registry: Map<string, { handle: unknown }> }) => void,
  caps?: string[],
  authorityUpdates?: () => SelfUpdateReport
) {
  const a = service(undefined, authorityUpdates),
    b = service()
  await a.net.request('net.init', { name: 'authority', listen: true, port: 0 })
  await a.net.request('net.protect', { passphrase: 'test-authority-protection' })
  // The rpc dispatcher is shared by every session, so a change here is what a peer sees.
  patchAuthority?.(a.net.runtime().rpc as unknown as { registry: Map<string, { handle: unknown }> })
  const invite = (await a.net.request('bridge.invite', caps ? { caps } : {})) as { invite: string }
  const joined = (await b.net.request('bridge.join', { invite: invite.invite, name: 'follower' })) as {
    node: string
    authority: string
  }
  await vi.waitFor(() => expect(a.net.status().peers).toContainEqual({ node: joined.node, state: 'open' }))
  return { a, b, follower: joined.node, authority: joined.authority }
}

it('reads a peer whose daemon has no net.info as older, with the other fields absent', async () => {
  const { a, b, follower, authority } = await pair((rpc) => rpc.registry.delete('net.info'))
  // The follower still asks the authority, and that answer is what marks the authority as old.
  await vi.waitFor(async () => expect((await rowFor(b.net, authority)).olderThanThis).toBe(true))
  const old = await rowFor(b.net, authority)
  expect(old.state).toBe('open')
  expect(old.version).toBeUndefined()
  expect(old.platform).toBeUndefined()
  expect(old.route).toMatchObject({ transport: 'direct', direction: 'out' })
  // The follower is current, and the old authority can still read it.
  await vi.waitFor(async () => expect((await rowFor(a.net, follower)).version).toBe('0.1.3'))
  expect((await rowFor(a.net, follower)).olderThanThis).toBe(false)
}, 30000)

it('adds the update column to a presence table from an older build, keeping its rows', () => {
  const path = mkdtempSync(join(tmpdir(), 'net-presence-old-'))
  cleanups.push(() => rmSync(path, { recursive: true, force: true }))
  const db = new NetDatabase({ profileDir: path, clock: new FakeClock(1_000) })
  cleanups.push(() => db.close())
  db.database.exec(
    "CREATE TABLE net_peer_presence(node TEXT PRIMARY KEY,version TEXT,platform TEXT,arch TEXT,legacy INTEGER NOT NULL DEFAULT 0 CHECK(legacy IN (0,1)),route TEXT,direction TEXT CHECK(direction IN ('in','out')),last_seen_at INTEGER) STRICT"
  )
  db.database.prepare("INSERT INTO net_peer_presence(node,version) VALUES('n1','0.1.0')").run()
  ensurePresenceTable(db)
  const presence = new PeerPresence(db, new FakeClock(1_000))
  expect(presence.get('n1' as NodeId)).toMatchObject({ version: '0.1.0', legacy: false })
  presence.info('n1' as NodeId, {
    v: 1,
    version: '0.1.2',
    platform: 'linux',
    arch: 'x64',
    protoMinor: 0,
    update: { channel: 'stable', self: true }
  })
  expect(presence.get('n1' as NodeId)?.update).toEqual({ channel: 'stable', self: true })
  // The engine's table is its own: a pruned list never drops the other's rows.
  ensurePresenceTable(db, ENGINE_PRESENCE_TABLE)
  const engine = new PeerPresence(db, new FakeClock(1_000), ENGINE_PRESENCE_TABLE)
  engine.info('e1' as NodeId, { v: 1, version: '0.1.3', platform: '', arch: '', protoMinor: 0 })
  presence.prune(new Set())
  expect(engine.get('e1' as NodeId)?.version).toBe('0.1.3')
})

it('reads what a peer reports and ignores anything malformed', () => {
  expect(parsePeerInfo({ v: 1, version: '0.1.3', platform: 'linux', arch: 'x64', protoMinor: 0 })).toEqual({
    v: 1,
    version: '0.1.3',
    platform: 'linux',
    arch: 'x64',
    protoMinor: 0
  })
  expect(parsePeerInfo({ version: '0.1.3' })).toMatchObject({ version: '0.1.3', platform: '', arch: '' })
  expect(parsePeerInfo({ version: '0.1.3', update: { channel: 'nightly', self: false, reason: ' Off by\nsetting. ' } })?.update).toEqual(
    { channel: 'nightly', self: false, reason: 'Off by setting.' }
  )
  // A computer that updates itself gives no reason; a malformed report is no report.
  expect(parsePeerInfo({ version: '0.1.3', update: { channel: 'stable', self: true, reason: 'x' } })?.update).toEqual({
    channel: 'stable',
    self: true
  })
  for (const update of [{ channel: 'beta', self: true }, { channel: 'stable' }, 'yes', null])
    expect(parsePeerInfo({ version: '0.1.3', update })).not.toHaveProperty('update')
  expect(parsePeerInfo(null)).toBeUndefined()
  expect(parsePeerInfo([])).toBeUndefined()
  expect(parsePeerInfo({ version: 7 })).toBeUndefined()
  expect(parsePeerInfo({ version: 'x'.repeat(200) })).toBeUndefined()
  expect(parsePeerInfo({ version: '0.1.3 <script>' })).toBeUndefined()
})
