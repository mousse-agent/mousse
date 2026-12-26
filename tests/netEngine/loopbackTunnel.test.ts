/**
 * Loopback tunnels (issue #2706): a browser connection of a tab that shows a thread of another computer rides one
 * `mousse.tunnel` stream to that computer, which connects it to the same port on its own loopback. Two engine ends
 * (`EngineEditor`) over the in-memory link, with a real TCP server on the owner's side of the test.
 */
import { randomBytes } from 'node:crypto'
import { createServer, type Server, type Socket } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { newId, type NodeId } from '../../src/shared/net'
import type { TunnelMessage } from '../../src/shared/net/wire'
import { PersonAccess } from '../../src/mms/access/PersonAccess'
import { EngineEditor } from '../../src/mms/netEngine/editor'
import { classOf } from '../../src/mms/netEngine/helper/connections'
import type { EngineClient } from '../../src/mms/netEngine/session/client'
import { Channel, type EngineConnection, type EngineLabel } from '../../src/mms/netEngine/session/transport'
import type { EditorEndpointPort } from '../../src/mms/net/editor/endpoint/port'
import type { LoopbackClientTunnel } from '../../src/mms/netEngine/loopback'
import { fakeLink } from './fakeLink'

const servers: Server[] = []
/** Every socket the test servers accepted: destroyed first, so a failed test never leaves `close` waiting on one. */
const accepted = new Set<Socket>()
afterEach(async () => {
  for (const socket of accepted) socket.destroy()
  accepted.clear()
  for (const server of servers.splice(0)) await new Promise((resolve) => server.close(resolve))
})

/** A TCP server on `127.0.0.1` that echoes in upper case and counts its connections. */
async function upperServer(): Promise<{ port: number; connections: () => number; open: () => number }> {
  let connections = 0
  const server = createServer((socket: Socket) => {
    connections++
    accepted.add(socket)
    socket.on('close', () => accepted.delete(socket))
    socket.on('error', () => {})
    socket.on('data', (bytes) => socket.write(bytes.toString().toUpperCase()))
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  return {
    port: typeof address === 'object' && address ? address.port : 0,
    connections: () => connections,
    /** Its connections still open. */
    open: () => [...accepted].filter((socket) => socket.localPort === (address as { port: number }).port).length
  }
}

const noEndpoint: EditorEndpointPort = {
  available: () => false,
  hostKeys: () => [],
  serve: () => {
    throw new Error('no endpoint')
  },
  killDevice: async () => undefined,
  sweep: async () => 0
}

interface Rights {
  on: boolean
  level: Level
}

function editor(rights: Rights, saysLoopback: () => boolean, rows: Array<{ method: string; outcome: string }>) {
  const audit = {
    record: (row: { method: string; outcome: string }) => rows.push(row),
    refused: (_node: NodeId, method: string, outcome: string) => rows.push({ method, outcome }),
    has: () => true,
    countRead: () => {}
  }
  const people = { personOf: (id: string) => ({ id, name: 'Kim', level: rights.level, projects: null }) }
  return new EngineEditor({
    rt: {
      audit,
      access: new PersonAccess({ people, audit, sees: () => true } as never),
      keys: undefined
    } as never,
    directory: '',
    rights: { on: () => rights.on, row: () => ({ grant: '1' }), connected: () => true },
    devices: () => [],
    saysLoopback,
    useSystemSsh: () => false,
    test: { endpoint: noEndpoint }
  })
}

/** The owner (carries the far end) and the viewer (opens tunnels), joined by one engine link. */
function bed(options: { says?: boolean } = {}) {
  const ownerNode = newId('node') as NodeId
  const viewerNode = newId('node') as NodeId
  const { outbound, inbound } = fakeLink({ ownerOnCaller: ownerNode, callerOnOwner: viewerNode, grant: '1', endpoint: 'e' })
  const rights = {
    on: true,
    level: 'full' as Level
  }
  const audit: Array<{ method: string; outcome: string }> = []
  const owner = editor(rights, () => true, audit)
  inbound.onStream((stream) => owner.accept(inbound, stream))
  const viewer = editor(rights, () => options.says !== false, [])
  /** The streams the viewer opened, with the class each travels in. */
  const opened: Array<{ label: EngineLabel; cls: string }> = []
  const connection: EngineConnection = Object.assign(Object.create(outbound) as EngineConnection, {
    open(label: EngineLabel, method?: string) {
      opened.push({ label, cls: classOf(label, method) })
      return outbound.open(label, method)
    }
  })
  const client = {
    connection,
    state: () => (outbound.isOpen() ? 'open' : 'closed'),
    onClosed: (listener: () => void) => {
      outbound.onClose(listener)
      return () => undefined
    }
  } as unknown as EngineClient
  const link = viewer.clientLink(ownerNode, client)
  return { owner, viewer, link, rights, audit, opened, inbound, outbound, viewerNode }
}

/** Writes `text` into a tunnel and reads what comes back until `expected` arrived. */
async function roundTrip(tunnel: LoopbackClientTunnel, text: string): Promise<string> {
  let got = ''
  await new Promise<void>((resolve, reject) => {
    tunnel.stream.on('data', (bytes: Buffer) => {
      got += bytes.toString()
      if (got.length >= text.length) resolve()
    })
    tunnel.stream.on('error', reject)
    tunnel.stream.write(text)
  })
  return got
}

describe('a loopback tunnel between two engine ends', () => {
  it('reaches the port it names on the owner\'s loopback, in the bulk class', async () => {
    const server = await upperServer()
    const t = bed()
    const tunnel = await t.viewer.loopback.open(t.link, { port: server.port })
    expect(await roundTrip(tunnel, 'hello vite')).toBe('HELLO VITE')
    expect(server.connections()).toBe(1)
    // One stream for the tunnel, behind calls and terminals.
    expect(t.opened).toEqual([{ label: 'mousse.tunnel', cls: 'bulk' }])
    expect(t.owner.loopback.list(t.viewerNode)).toMatchObject([{ role: 'host', port: server.port }])
    expect(t.audit).toContainEqual(expect.objectContaining({ method: 'browser.open', outcome: `port ${server.port}` }))
    tunnel.close()
    await expect(tunnel.closed).resolves.toBe('closed')
  })

  it('carries a reply larger than the tunnel window', async () => {
    const big = createServer((socket) => {
      socket.on('error', () => {})
      socket.end(Buffer.alloc(1024 * 1024, 'x'))
    })
    servers.push(big)
    await new Promise<void>((resolve) => big.listen(0, '127.0.0.1', resolve))
    const t = bed()
    const tunnel = await t.viewer.loopback.open(t.link, { port: (big.address() as { port: number }).port })
    let bytes = 0
    await new Promise<void>((resolve) => {
      tunnel.stream.on('data', (chunk: Buffer) => (bytes += chunk.length))
      tunnel.stream.on('end', () => resolve())
    })
    expect(bytes).toBe(1024 * 1024)
  })

  it('never sends the open to a computer whose hello did not say loopback-tunnel', async () => {
    const server = await upperServer()
    const t = bed({ says: false })
    await expect(t.viewer.loopback.open(t.link, { port: server.port })).rejects.toMatchObject({ reason: 'unsupported' })
    // Nothing crossed: no stream was opened, and nothing connected anywhere.
    expect(t.opened).toEqual([])
    expect(server.connections()).toBe(0)
  })

  it.each([
    ['its person may only read there', (r: Rights) => (r.level = 'read'), 'capability'],
    ['its person is Off there', (r: Rights) => (r.level = 'off'), 'blocked'],
    ['networking is off there', (r: Rights) => (r.on = false), 'net_off']
  ] as const)('is refused when %s, and connects nothing', async (_what, change, reason) => {
    const server = await upperServer()
    const t = bed()
    change(t.rights as never)
    await expect(t.viewer.loopback.open(t.link, { port: server.port })).rejects.toMatchObject({ reason })
    expect(server.connections()).toBe(0)
  })

  it('ends an open tunnel when its person is put below Full', async () => {
    const server = await upperServer()
    const t = bed()
    const tunnel = await t.viewer.loopback.open(t.link, { port: server.port })
    t.rights.level = 'read'
    t.owner.reconcile()
    await expect(tunnel.closed).resolves.toBe('access_lost')
    expect(t.owner.loopback.list()).toEqual([])
  })
})

describe('the owner\'s end of a loopback tunnel', () => {
  /** Opens a raw `mousse.tunnel` stream to the owner and sends `open`; resolves with how the stream ended or what came back. */
  async function rawOpen(open: Record<string, unknown>) {
    const t = bed()
    const channel = new Channel(t.outbound.open('mousse.tunnel'))
    const heard: Array<Record<string, unknown>> = []
    channel.onMessage(({ header }) => heard.push(header))
    const ended = new Promise<string | undefined>((resolve) => channel.onEnd(resolve))
    channel.send(open)
    const how = await Promise.race([ended, new Promise((resolve) => setTimeout(() => resolve('open'), 1_000))])
    return { how, heard, t }
  }

  // Rows: every way an open could name a far end that is not a port of the owner's own loopback.
  it.each([
    ['another host', { host: '10.0.0.1' }],
    ['a name, not an address', { host: 'localhost' }],
    ['the unspecified address', { host: '0.0.0.0' }],
    ['a public address', { host: '1.1.1.1' }],
    ['port 0', { port: 0 }],
    ['a port past 65535', { port: 70_000 }],
    ['no port', { port: undefined }],
    ['an extra field', { path: '/etc' }]
  ])('refuses %s: the stream ends as a protocol error and nothing is connected', async (_what, change) => {
    const server = await upperServer()
    const open = { t: 'tunnel.open', tunnel: randomBytes(16).toString('hex'), kind: 'loopback', port: server.port, ...change }
    if (open.port === undefined) delete (open as { port?: number }).port
    const { how, heard, t } = await rawOpen(open)
    expect(how).toBe('bad_message')
    expect(heard).toEqual([])
    expect(server.connections()).toBe(0)
    expect(t.owner.loopback.list()).toEqual([])
  })

  it('refuses an editor open that names a port, and connects nothing', async () => {
    const server = await upperServer()
    const id = randomBytes(16).toString('hex')
    const { how, heard } = await rawOpen({ t: 'tunnel.open', tunnel: id, kind: 'ssh', port: server.port })
    // Refused by the wire schema, before either service sees it.
    expect(how).toBe('bad_message')
    // The schema lets an editor open through only without a port: this one never reaches either service.
    expect(heard.filter((header) => header.t === 'tunnel.opened')).toEqual([])
    expect(server.connections()).toBe(0)
  })

  it('opens nothing when the opener closes it while the owner reaches its far end', async () => {
    const server = await upperServer()
    const t = bed()
    const id = randomBytes(16).toString('hex')
    const channel = new Channel(t.outbound.open('mousse.tunnel'))
    const heard: Array<Record<string, unknown>> = []
    channel.onMessage(({ header }) => heard.push(header))
    // The close is read while the owner still waits for its connection to the server.
    channel.send({ t: 'tunnel.open', tunnel: id, kind: 'loopback', port: server.port })
    channel.send({ t: 'tunnel.close', tunnel: id, reason: 'closed' })
    await new Promise((resolve) => setTimeout(resolve, 300))
    // No tunnel holds a place, no answer went out, and the connection it made was let go.
    expect(t.owner.loopback.list()).toEqual([])
    expect(heard.filter((header) => header.t === 'tunnel.opened')).toEqual([])
    expect(server.connections()).toBe(1)
    expect(server.open()).toBe(0)
  })

  it('given to somebody else, ends the tunnels that device has open here, and one the owner is still opening', async () => {
    const server = await upperServer()
    const t = bed()
    const tunnel = await t.viewer.loopback.open(t.link, { port: server.port })
    const id = randomBytes(16).toString('hex')
    const channel = new Channel(t.outbound.open('mousse.tunnel'))
    const heard: Array<Record<string, unknown>> = []
    channel.onMessage(({ header }) => heard.push(header))
    channel.send({ t: 'tunnel.open', tunnel: id, kind: 'loopback', port: server.port })
    while (!t.owner.loopback.has(id)) await new Promise((resolve) => setImmediate(resolve))
    expect(heard).toEqual([])
    // The next person has Full too: no right is lost.
    t.owner.handOver(t.viewerNode)
    await expect(tunnel.closed).resolves.toBe('access_lost')
    await vi.waitFor(() => expect(heard).toMatchObject([{ t: 'tunnel.close', reason: 'access_lost' }]))
    expect(t.owner.loopback.list()).toEqual([])
    await vi.waitFor(() => expect(server.open()).toBe(0))
    // Whoever has it now opens anew.
    const next = await t.viewer.loopback.open(t.link, { port: server.port })
    expect(await roundTrip(next, 'hi')).toBe('HI')
    next.close()
  })

  it('checks the address again past the wire schema', async () => {
    const server = await upperServer()
    const t = bed()
    const sent: TunnelMessage[] = []
    const link = {
      peer: { node: t.viewerNode },
      state: () => 'open' as const,
      supportsTunnels: () => true,
      onClosed: () => () => undefined,
      sendTunnel: async (message: TunnelMessage) => void sent.push(message)
    }
    const id = randomBytes(16).toString('hex')
    t.owner.loopback.receive(link as never, { t: 'tunnel.open', tunnel: id, kind: 'loopback', port: server.port, host: '10.0.0.1' as never }, undefined)
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(sent).toEqual([{ t: 'tunnel.close', tunnel: id, reason: 'protocol' }])
    expect(server.connections()).toBe(0)
  })
})
