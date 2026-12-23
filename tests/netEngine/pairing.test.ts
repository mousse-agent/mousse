/**
 * Pairing pieces below the owner checks: the ticket a joiner reads before it consents, which client of a pairing
 * new calls use when two connections come up (both orders of their hellos), the removal's prune and the start-up
 * sweep of tombstones, and Start over setting the engine aside with v1's network.
 */
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { newId, type NodeId, type StreamId } from '../../src/shared/net'
import { NetError } from '../../src/shared/net/errors'
import { NetDatabase } from '../../src/mms/net/store/database'
import { EnginePairing } from '../../src/mms/netEngine/pairing'
import { EngineSessions } from '../../src/mms/netEngine/sessions'
import { Channel, type EngineConnection } from '../../src/mms/netEngine/session/transport'
import { EnginePeerStore } from '../../src/mms/netEngine/store'
import { ENGINE_PRESENCE_TABLE, ensurePresenceTable, PeerPresence } from '../../src/mms/net/presence'
import { readTicket } from '../../src/mms/netEngine/ticket'
import { fakeLink } from './fakeLink'

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

describe('readTicket', () => {
  /** base64url of a CBOR map, as the helper writes a ticket. */
  const ticket = (fields: Array<[number, Buffer]>): string =>
    Buffer.concat([
      Buffer.from([0xa0 | fields.length]),
      ...fields.flatMap(([key, value]) => [Buffer.from([key]), value])
    ]).toString('base64url')
  const bytes = (value: Buffer) => Buffer.concat([Buffer.from([0x58, value.byteLength]), value])
  const host = Buffer.alloc(65, 4),
    invitation = Buffer.alloc(16, 9)
  const route = Buffer.from('tcp://192.168.1.5:7000')

  it('reads the host, the invitation, the kind, the expiry, the routes and the hash, with or without a link around it', () => {
    const encoded = ticket([
      [1, Buffer.from([0x01])],
      [2, Buffer.from([0x02])],
      [3, bytes(host)],
      [4, Buffer.concat([Buffer.from([0x50]), invitation])],
      [6, Buffer.from([0x1a, 0x6a, 0x00, 0x00, 0x00])],
      [7, Buffer.concat([Buffer.from([0x81, 0x60 | route.byteLength]), route])]
    ])
    const expected = {
      host: host.toString('hex'),
      invitation: invitation.toString('hex'),
      expiresAt: 0x6a000000,
      routes: ['tcp://192.168.1.5:7000'],
      kind: 2,
      // The key of a send link's flow and completion records (wire 10.2): SHA-256 of the CBOR bytes.
      hash: createHash('sha256').update(Buffer.from(encoded, 'base64url')).digest('hex')
    }
    expect(readTicket(encoded)).toMatchObject(expected)
    expect(readTicket(`mousse://pair#${encoded}`)).toMatchObject(expected)
    // The ticket hash is of the ticket's bytes, whatever link is around it.
    expect(readTicket(`mousse://pair#${encoded}`).hash).toBe(readTicket(encoded).hash)
    expect(readTicket(encoded).fragment).toBe(encoded)
  })

  it('refuses what is not a ticket', () => {
    for (const text of [
      '',
      'not base64!',
      Buffer.from([0x01]).toString('base64url'),
      ticket([[3, bytes(host)]])
    ])
      expect(() => readTicket(text)).toThrow(
        expect.objectContaining({ details: expect.objectContaining({ reason: 'bad_ticket' }) })
      )
  })
})

describe('client selection', () => {
  const node = newId('node') as NodeId
  /** Two outbound connections to one pairing; the other side answers each hello after the delay given. */
  function linked(delays: number[], callMs = 0) {
    const ready: string[] = []
    const inUse: string[] = []
    const exchanges: EngineConnection[] = []
    const sessions = new EngineSessions({
      host: {} as never,
      client: {} as never,
      name: () => 'caller',
      hooks: {
        onClientReady: (id) => ready.push(id),
        onClientClosed: (id) => ready.push(`closed ${id}`),
        onPairingPathReady: (connection) => exchanges.push(connection),
        onPathInUse: (connection) => inUse.push(connection.id)
      }
    })
    const links = delays.map((delay) => {
      const link = fakeLink({
        ownerOnCaller: node,
        callerOnOwner: newId('node') as NodeId,
        grant: '1',
        endpoint: 'owner'
      })
      link.inbound.onStream((stream) => {
        const channel = new Channel(stream)
        channel.onMessage((message) => {
          if (message.header.t === 'hello')
            setTimeout(() => channel.send({ t: 'hello', proto: 1, name: 'owner' }), delay)
          if (message.header.t === 'call')
            setTimeout(() => {
              channel.send({ t: 'result', result: { on: link.outbound.id } })
              channel.end()
            }, callMs)
        })
      })
      return link
    })
    return { sessions, links, ready, inUse, exchanges }
  }
  const current = (sessions: EngineSessions): EngineConnection => sessions.client(node).connection

  it('acknowledges a shared renewal once, after the last pairing finishes its handoff and drains', async () => {
    const { sessions, links, inUse, exchanges } = linked([1, 1, 1, 1], 250)
    const account = newId('node') as NodeId
    const [oldDirect, oldAccount, direct, alternate] = links.map((link, index) => Object.assign(link.outbound, {
      id: index < 2 ? '10' : '11', peer: index % 2 ? account : node, endpoint: 'a'.repeat(64)
    }))
    await sessions.attach(oldDirect!)
    await sessions.attach(oldAccount!)
    inUse.length = 0
    exchanges.length = 0
    const client = sessions.client(account)
    const move = client.switchTo.bind(client)
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const switching = vi.spyOn(client, 'switchTo').mockImplementationOnce(async (...args) => {
      await gate
      return move(...args)
    })
    const pending = sessions.attach(alternate!)
    await vi.waitFor(() => expect(switching).toHaveBeenCalledOnce())
    const call = client.rpc('net.info', {}, { id: 'rpc_shared' as never, deadlineMs: 5000 })
    await sessions.attach(direct!)
    expect(exchanges.map(c => c.peer)).toEqual([node])
    expect(inUse).toEqual([])
    release()
    await pending
    expect(exchanges.map(c => [c.peer, c.id])).toEqual([[node, '11'], [account, '11']])
    expect(inUse).toEqual([])
    expect(await call).toEqual({ on: '10' })
    await vi.waitFor(() => expect(inUse).toEqual(['11']))
    expect(sessions.client(account).connection).toBe(alternate)
    expect(current(sessions)).toBe(direct)
  })

  it('does not reject a LAN attachment promoted while the old path was preparing a switch', async () => {
    const { sessions, links } = linked([1, 1])
    const [direct, lan] = links.map(link => link.outbound)
    Object.assign(direct!, { route: { kind: 'tcp', class: 'public' } })
    Object.assign(lan!, { route: { kind: 'tcp', class: 'lan' } })
    await sessions.attach(direct!)
    const client = sessions.client(node)
    const move = client.switchTo.bind(client)
    vi.spyOn(client, 'switchTo').mockImplementationOnce(async (...args) => {
      links[0]!.cut()
      await vi.waitFor(() => expect(current(sessions)).toBe(lan))
      return move(...args)
    })
    await sessions.attach(lan!)
    expect(current(sessions)).toBe(lan)
    expect(lan!.isOpen()).toBe(true)
  })

  it('serializes a slow direct handoff and a racing LAN upgrade', async () => {
    const { sessions, links } = linked([1, 1, 1])
    const [relay, direct, lan] = links.map(link => link.outbound)
    Object.assign(relay!, { route: { kind: 'relay', class: 'relay' } })
    Object.assign(direct!, { route: { kind: 'tcp', class: 'public' } })
    Object.assign(lan!, { route: { kind: 'tcp', class: 'lan' } })
    await sessions.attach(relay!)
    const client = sessions.client(node)
    const move = client.switchTo.bind(client)
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const switching = vi.spyOn(client, 'switchTo').mockImplementationOnce(async (...args) => {
      await gate
      return move(...args)
    })
    const first = sessions.attach(direct!)
    await vi.waitFor(() => expect(switching).toHaveBeenCalledOnce())
    const second = sessions.attach(lan!)
    await new Promise(resolve => setTimeout(resolve, 30))
    release()
    await Promise.all([first, second])
    expect(current(sessions)).toBe(lan)
  })

  it('uses the draining relay when the replacement LAN connection drops', async () => {
    const { sessions, links } = linked([1, 1], 200)
    const [relay, lan] = links.map(link => link.outbound)
    Object.assign(relay!, { route: { kind: 'relay', class: 'relay' } })
    Object.assign(lan!, { route: { kind: 'tcp', class: 'lan' } })
    await sessions.attach(relay!)
    const call = sessions.client(node).rpc('net.info', {}, { id: 'rpc_drain' as never, deadlineMs: 5000 })
    await sessions.attach(lan!)
    links[1]!.cut()
    await vi.waitFor(() => expect(current(sessions)).toBe(relay))
    expect(await call).toEqual({ on: relay!.id })
    expect(current(sessions)).toBe(relay)
  })

  it('returns to live outbound LAN when a cancelled relay closes after the handoff acknowledgement', async () => {
    const { sessions, links, inUse } = linked([0, 0])
    const [lan, relay] = links.map(link => link.outbound)
    Object.assign(lan!, { route: { kind: 'tcp', class: 'lan' } })
    Object.assign(relay!, { selectedPath: true, route: { kind: 'relay', class: 'relay' } })
    await sessions.attach(lan!)
    await sessions.attach(relay!)
    await vi.waitFor(() => expect(inUse).toContain(relay!.id))
    // Automatic cancelled the pending relay before the helper received the ACK.
    // Only the relay goes down. The original LAN transport is still current.
    links[1]!.cut()
    await vi.waitFor(() => expect(current(sessions)).toBe(lan))
    const call = sessions.client(node).rpc('net.info', {}, { id: 'rpc_restore' as never, deadlineMs: 5000 })
    expect(await call).toEqual({ on: lan!.id })
  })

  it('can call over the inbound relay after LAN finishes draining and then drops', async () => {
    const { sessions, links, inUse } = linked([0, 0])
    const [relay, lan] = links.map(link => link.outbound)
    Object.assign(relay!, { reversed: true, route: { kind: 'relay', class: 'relay' } })
    Object.assign(lan!, { route: { kind: 'tcp', class: 'lan' } })
    await sessions.attach(relay!)
    await sessions.attach(lan!)
    await vi.waitFor(() => expect(inUse).toContain(lan!.id))
    lan!.close('peer_offline')
    await vi.waitFor(() => expect(current(sessions)).toBe(relay))
    const call = sessions.client(node).rpc('net.info', {}, { id: 'rpc_callback' as never, deadlineMs: 5000 })
    expect(await call).toEqual({ on: relay!.id })
  })

  it('hands off to the helper-selected relay and then back to LAN on policy renewal', async () => {
    const { sessions, links } = linked([0, 0, 0])
    const [lan, relay, renewed] = links.map(link => link.outbound)
    Object.assign(lan!, { route: { kind: 'tcp', class: 'lan' } })
    Object.assign(relay!, { route: { kind: 'relay', class: 'relay' }, selectedPath: true })
    Object.assign(renewed!, { route: { kind: 'tcp', class: 'lan' }, selectedPath: true })
    await sessions.attach(lan!)
    await sessions.attach(relay!)
    expect(current(sessions)).toBe(relay)
    await sessions.attach(renewed!)
    expect(current(sessions)).toBe(renewed)
  })

  it('keeps LAN over newer direct and relay paths, promoting ready alternatives on loss', async () => {
    const { sessions, links, inUse } = linked([1, 1, 1])
    const [lan, direct, relay] = links.map(link => link.outbound)
    Object.assign(lan!, { route: { kind: 'tcp', class: 'lan' } })
    Object.assign(direct!, { route: { kind: 'tcp', class: 'public' } })
    Object.assign(relay!, { route: { kind: 'relay', class: 'relay' } })
    for (const link of links) await sessions.attach(link.outbound)
    expect(current(sessions)).toBe(lan)
    lan!.close('lost')
    await vi.waitFor(() => expect(current(sessions)).toBe(direct))
    direct!.close('lost')
    await vi.waitFor(() => expect(current(sessions)).toBe(relay))
    expect(inUse).toEqual(links.map(link => link.outbound.id))
  })

  it('uses the newer connection when the older one answers hello last', async () => {
    const { sessions, links } = linked([80, 5])
    await Promise.all(links.map((link) => sessions.attach(link.outbound)))
    expect(current(sessions)).toBe(links[1]!.outbound)
  })

  it('moves to a newer connection, and says it is in use once the call on the older one is answered', async () => {
    const { sessions, links, inUse } = linked([5, 5], 300)
    // Reached over Tailscale, then over the same network.
    Object.assign(links[0]!.outbound, { route: { kind: 'tcp', class: 'tailnet' } })
    Object.assign(links[1]!.outbound, { route: { kind: 'tcp', class: 'lan' } })
    await sessions.attach(links[0]!.outbound)
    expect(sessions.route(node)?.class).toBe('tailnet')
    const client = sessions.client(node)
    expect(inUse).toEqual([links[0]!.outbound.id])
    const call = client.rpc('net.info', {}, { id: 'rpc_slow' as never, deadlineMs: 5_000 })
    await sessions.attach(links[1]!.outbound)
    // The same client now sends on the newer connection; the call already sent stays on the older one.
    expect(sessions.client(node)).toBe(client)
    expect(client.connection).toBe(links[1]!.outbound)
    expect(inUse).toEqual([links[0]!.outbound.id])
    expect(await call).toEqual({ on: links[0]!.outbound.id })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(inUse).toEqual([links[0]!.outbound.id, links[1]!.outbound.id])
    // The row reads the route of the connection in use.
    expect(sessions.route(node)?.class).toBe('lan')
  })

  it('keeps the slot when an older connection closes, and hands it back when the newest does', async () => {
    const { sessions, links, ready } = linked([5, 5])
    await Promise.all(links.map((link) => sessions.attach(link.outbound)))
    links[0]!.cut()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(current(sessions)).toBe(links[1]!.outbound)
    links[1]!.cut()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(sessions.online(node)).toBe(false)
    expect(ready.at(-1)).toBe(`closed ${node}`)
  })
})

describe('serving', () => {
  it('counts only a connection made with the grant asked for (an SSH row connects on its own grant)', async () => {
    const callerOnOwner = newId('node') as NodeId
    const sessions = new EngineSessions({
      host: {} as never,
      client: {} as never,
      name: () => 'owner',
      hooks: { onClientReady: () => undefined, onClientClosed: () => undefined }
    })
    const link = fakeLink({ ownerOnCaller: newId('node') as NodeId, callerOnOwner, grant: '1', endpoint: 'owner' })
    await sessions.attach(link.inbound)
    expect(sessions.serving(callerOnOwner)).toBe(true)
    expect(sessions.serving(callerOnOwner, '1')).toBe(true)
    expect(sessions.serving(callerOnOwner, '2')).toBe(false)
  })
})

describe('removal rows', () => {
  function store() {
    const dir = mkdtempSync(join(tmpdir(), 'engine-store-'))
    const db = new NetDatabase({ profileDir: dir })
    cleanups.push(
      () => rmSync(dir, { recursive: true, force: true }),
      () => db.close()
    )
    return { db, peers: new EnginePeerStore(db) }
  }
  const count = (db: NetDatabase, sql: string, ...args: unknown[]) =>
    Number(db.database.prepare(sql).get(...(args as never[]))?.n)

  it('prunes what a removed pairing left in one step and keeps a tombstone the next start sweeps', () => {
    const { db, peers } = store()
    const row = (name: string) =>
      peers.add({
        endpoint: name,
        fingerprint: `sha256:${name}`,
        grant: name,
        name,
        state: 'connected',
        pairedAt: Date.now()
      })
    const gone = row('gone'),
      kept = row('kept')
    const now = Date.now()
    ensurePresenceTable(db, ENGINE_PRESENCE_TABLE)
    db.database.exec('CREATE TABLE IF NOT EXISTS net_bridge_artifacts(caller TEXT NOT NULL,rpc TEXT NOT NULL,method TEXT NOT NULL,stream TEXT NOT NULL UNIQUE,PRIMARY KEY(caller,rpc,method)) STRICT')
    const presence = new PeerPresence(db, { now: () => now }, ENGINE_PRESENCE_TABLE)
    for (const node of [gone.localId, kept.localId]) {
      presence.info(node, { v: 1, version: '0.9.0', platform: 'linux', arch: 'x64', protoMinor: 0 })
      db.database
        .prepare(
          "INSERT INTO net_node_policy(node,blocked,max_permission_mode,terminal,editor,bots,agent_reach,work,created_at) VALUES(?,0,?,1,0,'use',?,1,?)"
        )
        .run(node, 'ask', 'launched', now)
      const stream = newId('stream') as StreamId
      db.database
        .prepare(
          "INSERT INTO net_streams(id,descriptor,space_id,kind,epoch,head,cursor,retained,active_generation) VALUES(?,'{}',NULL,'thread',1,0,0,0,?)"
        )
        .run(stream, `gen-${stream}`)
      db.database
        .prepare(
          "INSERT INTO net_generations(id,stream,state,epoch,through_seq,projection) VALUES(?,?,'active',1,0,0)"
        )
        .run(`gen-${stream}`, stream)
      // The one stream a pairing has here: a request or answer too large for a message.
      db.database.prepare("INSERT INTO net_bridge_artifacts VALUES(?,?,'tasks.create',?)").run(node, `rpc-${node}`, stream)
    }
    peers.update(gone.localId, { state: 'removing' })
    peers.prune(gone.localId)
    expect(peers.get(gone.localId)?.state).toBe('removed')
    expect(count(db, 'SELECT COUNT(*) AS n FROM net_node_policy WHERE node=?', gone.localId)).toBe(
      0
    )
    expect(
      count(db, 'SELECT COUNT(*) AS n FROM net_bridge_artifacts WHERE caller=?', gone.localId)
    ).toBe(0)
    expect(count(db, 'SELECT COUNT(*) AS n FROM net_streams')).toBe(1)
    // What it said of its version goes with it; the other pairing's stays.
    expect(presence.get(gone.localId)).toBeUndefined()
    expect(presence.get(kept.localId)?.version).toBe('0.9.0')
    expect(count(db, 'SELECT COUNT(*) AS n FROM net_node_policy WHERE node=?', kept.localId)).toBe(
      1
    )
    // A late write of an aborted handler under the tombstoned id goes with the sweep, then the tombstone.
    db.database
      .prepare(
        "INSERT INTO net_node_policy(node,blocked,max_permission_mode,terminal,editor,bots,agent_reach,work,created_at) VALUES(?,0,?,1,0,'use',?,1,?)"
      )
      .run(gone.localId, 'ask', 'launched', now)
    expect(peers.sweep()).toEqual([gone.localId])
    expect(peers.get(gone.localId)).toBeUndefined()
    expect(count(db, 'SELECT COUNT(*) AS n FROM net_node_policy WHERE node=?', gone.localId)).toBe(
      0
    )
    expect(peers.get(kept.localId)?.state).toBe('connected')
  })
})

describe('removal racing the pairing', () => {
  it('waits for a grant.add under way, revokes the grant it made, and leaves the row removed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'engine-race-'))
    const db = new NetDatabase({ profileDir: dir })
    cleanups.push(
      () => rmSync(dir, { recursive: true, force: true }),
      () => db.close()
    )
    const peers = new EnginePeerStore(db)
    const endpoint = 'ab'.repeat(32)
    const row = peers.add({
      endpoint,
      fingerprint: 'sha256:x',
      grant: '',
      name: 'Host',
      state: 'joined',
      receipt: 'inv',
      invitation: 'inv',
      pairedAt: Date.now()
    })
    // The helper saves the grant as soon as it reads `grant.add`; its answer comes later.
    const grants = new Map<number, string>()
    let answerGrantAdd = (): void => undefined
    const sent: string[] = []
    const helper = {
      info: {},
      has: () => false,
      claim: () => undefined,
      dial: async () => undefined,
      request: async (op: string, fields: Record<string, unknown> = {}) => {
        sent.push(op)
        switch (op) {
          case 'grant.add': {
            grants.set(7, String(fields.identity))
            await new Promise<void>((resolve) => (answerGrantAdd = resolve))
            return { grant: 7 }
          }
          case 'grants.list':
            return { grants: [...grants].map(([grant, identity]) => ({ grant, identity, role: 'owner' })) }
          case 'grant.remove':
            return { removed: grants.delete(Number(fields.grant)) }
          default:
            return {}
        }
      }
    }
    const pairing = new EnginePairing({
      peers,
      sessions: { online: () => false } as never,
      helper: () => helper as never,
      teardown: () => undefined,
      changed: () => undefined
    })
    cleanups.push(() => pairing.stop())

    const steps = pairing.advance(row.localId)
    await vi.waitFor(() => expect(sent).toContain('grant.add'))
    const removed = pairing.remove(row.localId)
    expect(peers.get(row.localId)?.state).toBe('removing')
    answerGrantAdd()
    await removed
    await new Promise((resolve) => setImmediate(resolve))

    expect(peers.get(row.localId)?.state).toBe('removed')
    expect([...grants.keys()]).toEqual([])
    // Nothing brings the pairing back at the next start.
    await pairing.reconcileGrants()
    expect(peers.all().filter((r) => r.state !== 'removed')).toEqual([])
    pairing.stop()
    await steps
  })
})

describe('an SSH login only the owner can fix (1b §1.4)', () => {
  it('parks the pairing on dial.failed with no retry, and only the owner unparks it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'engine-park-'))
    const db = new NetDatabase({ profileDir: dir })
    cleanups.push(
      () => rmSync(dir, { recursive: true, force: true }),
      () => db.close()
    )
    const peers = new EnginePeerStore(db)
    const endpoint = 'cd'.repeat(32)
    const row = peers.add({
      endpoint,
      fingerprint: 'sha256:x',
      grant: '',
      name: 'Host',
      state: 'connected',
      pairedAt: Date.now()
    })
    const dials: string[] = []
    const pairing = new EnginePairing({
      peers,
      sessions: { online: () => false } as never,
      helper: () => ({ info: {}, claim: () => undefined, dial: async (id: string) => void dials.push(id), request: async () => ({}) }) as never,
      teardown: () => undefined,
      changed: () => undefined
    })
    cleanups.push(() => pairing.stop())
    const failed = (why: string, retry: number | null) =>
      pairing.event({ ev: 'dial.failed', identity: endpoint, why, reason: 'text', retry_ms: retry })

    // A failure the helper retries itself does not park.
    failed('auth_denied', 1_000)
    failed('timeout', null)
    expect(pairing.sshParked(row.localId)).toBeUndefined()
    for (const why of ['auth_denied', 'host_key_changed', 'host_key_unknown'] as const) {
      failed(why, null)
      expect(pairing.sshParked(row.localId)).toBe(why)
    }
    // Recovery dials every pairing but the parked one.
    await pairing.recover()
    expect(dials).toEqual([])
    pairing.unpark(row.localId)
    expect(pairing.sshParked(row.localId)).toBeUndefined()
    await pairing.recover()
    expect(dials).toEqual([endpoint])
  })
})

describe('a host removed here while its join ran', () => {
  it('stays removed: the join answers "Removed while joining." and nothing dials the host', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'engine-forgotten-'))
    const db = new NetDatabase({ profileDir: dir })
    cleanups.push(
      () => rmSync(dir, { recursive: true, force: true }),
      () => db.close()
    )
    const peers = new EnginePeerStore(db)
    const host = Buffer.alloc(32, 7)
    const route = Buffer.from('tcp://192.168.1.5:7000')
    // A kind-1 ticket: host, invitation, one private route (CBOR, as the helper writes it).
    const ticket = Buffer.concat([
      Buffer.from([0xa4, 0x01, 0x01, 0x03, 0x58, host.byteLength]),
      host,
      Buffer.from([0x04, 0x50]),
      Buffer.alloc(16, 9),
      Buffer.from([0x07, 0x81, 0x60 | route.byteLength]),
      route
    ]).toString('base64url')
    const dials: string[] = []
    const forgotten = new NetError('internal', 'gone', { details: { helper: 'forgotten' } })
    const pairing = new EnginePairing({
      peers,
      sessions: { online: () => false } as never,
      helper: () =>
        ({
          info: {},
          speaks: () => true,
          claim: () => undefined,
          dial: async (id: string) => void dials.push(id),
          request: async (op: string) => {
            if (op === 'join') throw forgotten
            return {}
          }
        }) as never,
      teardown: () => undefined,
      changed: () => undefined
    })
    cleanups.push(() => pairing.stop())
    await expect(pairing.join(ticket)).rejects.toMatchObject({ message: 'Removed while joining.' })
    // A start repeats a consented join: the answer ends it with no dial in its place.
    const row = peers.byEndpoint(host.toString('hex'))!
    expect(row.state).toBe('consented')
    pairing.stop()
    const again = new EnginePairing({
      peers,
      sessions: { online: () => false } as never,
      helper: () =>
        ({
          info: {},
          speaks: () => true,
          claim: () => undefined,
          dial: async (id: string) => void dials.push(id),
          request: async (op: string) => {
            if (op === 'join') throw forgotten
            return {}
          }
        }) as never,
      teardown: () => undefined,
      changed: () => undefined
    })
    cleanups.push(() => again.stop())
    await again.advance(row.localId)
    expect(dials).toEqual([])
  })
})
