import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Duplex } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { NetService, type NetDomainComposition } from '../../../src/mms/net/NetService'
import type { SshVerifier } from '../../../src/mms/net/editor/sshConfig'
import { TunnelError, type ClientTunnel } from '../../../src/mms/net/editor/tunnel'
import { NetError, newId, type NodeId } from '../../../src/shared/net'
import { KEY_A } from '../ssh/bed'

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function directory(prefix: string): Promise<string> {
  const path = await realpath(await mkdtemp(join(tmpdir(), prefix)))
  cleanups.push(() => rm(path, { recursive: true, force: true }))
  return path
}
const passes: SshVerifier = async () => ({ ok: true })

interface Echo {
  port: number
  connections: number
  sockets: Set<Socket>
  server: Server
}
async function echoServer(): Promise<Echo> {
  const echo: Echo = { port: 0, connections: 0, sockets: new Set(), server: undefined as never }
  echo.server = createServer({ allowHalfOpen: true }, (socket) => {
    echo.connections++
    echo.sockets.add(socket)
    socket.on('close', () => echo.sockets.delete(socket))
    socket.on('error', () => {})
    socket.pipe(socket)
  })
  await new Promise<void>((resolve) => echo.server.listen(0, '127.0.0.1', resolve))
  echo.port = (echo.server.address() as { port: number }).port
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        for (const socket of echo.sockets) socket.destroy()
        echo.server.close(() => resolve())
      })
  )
  return echo
}

function readAll(stream: Duplex, size: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let count = 0
    stream.on('data', (chunk: Buffer) => {
      chunks.push(chunk)
      count += chunk.length
      if (count >= size) resolve(Buffer.concat(chunks))
    })
    stream.once('error', reject)
    stream.once('close', () => resolve(Buffer.concat(chunks)))
  })
}

async function reason(work: Promise<unknown>): Promise<string> {
  try {
    await work
  } catch (error) {
    expect(error).toBeInstanceOf(TunnelError)
    return (error as TunnelError).reason
  }
  throw new Error('Expected the open to be refused.')
}

/**
 * An owner that carries the far end (an echo server standing in for its SSH server, and a folder holding its
 * public host key) and a laptop that opens tunnels to it, over a real Net session on loopback. The laptop's
 * sessions list their capabilities like the Bridge does, so a tunnel needs `tunnel.v1` added to that list.
 */
async function pair(
  options: {
    editorSsh?: boolean
    keys?: Array<{ type: string; key: string }>
    /** The computer that opens tunnels is the authority, and the one that carries the far end has joined it. */
    callerIsAuthority?: boolean
    /** False: the computer that opens tunnels does not offer `tunnel.v1`, like a build from before it. */
    laptopOffers?: boolean
    /** What the computer that carries the far end composes into its network service. */
    ownerDomain?: NetDomainComposition
  } = {}
) {
  const echo = await echoServer()
  const keys = await directory('mousse owner host keys ')
  const keyFile = join(keys, 'ssh_host_ed25519_key.pub')
  await writeFile(
    keyFile,
    `${(options.keys?.[0] ?? KEY_A).type} ${(options.keys?.[0] ?? KEY_A).key} root@owner\n`
  )
  const owner = new NetService({
    profileDir: await directory('net-tunnel-owner-'),
    ...(options.ownerDomain ? { composeRuntime: () => options.ownerDomain } : {}),
    editorTunnel: { farEnd: [{ host: '127.0.0.1', port: echo.port }], hostKeyDirectories: [keys] }
  })
  cleanups.push(() => owner.shutdown())
  const home = await directory('mousse editor home ')
  const mousseHome = join(home, '.mousse')
  await mkdir(mousseHome, { recursive: true })
  const laptop = new NetService({
    profileDir: await directory('net-tunnel-laptop-'),
    ...(options.laptopOffers === false ? { editorTunnel: { offer: false } } : {}),
    composeRuntime: (): NetDomainComposition => ({
      session: { capabilities: ['streams.v1', 'blobs.v1', 'rpc.v1'] }
    }),
    ...(options.editorSsh
      ? {
          editorSsh: {
            home,
            mousseHome,
            cli: '/usr/local/bin/mousse-cli',
            profile: 'default',
            verify: passes
          }
        }
      : {})
  })
  cleanups.push(() => laptop.shutdown())
  const [authority, follower] = options.callerIsAuthority ? [laptop, owner] : [owner, laptop]
  await authority.request('net.init', { name: 'authority', listen: true, port: 0 })
  await authority.request('net.protect', { passphrase: 'test-authority-protection' })
  const invite = ((await authority.request('bridge.invite', {})) as { invite: string }).invite
  const joined = (await follower.request('bridge.join', { invite, name: 'follower' })) as {
    node: NodeId
  }
  const authorityNode = authority.runtime().identity.self()!.node
  const [self, laptopNode] = options.callerIsAuthority
    ? [joined.node, authorityNode]
    : [authorityNode, joined.node]
  await vi.waitFor(
    () => expect(owner.status().peers).toContainEqual({ node: laptopNode, state: 'open' }),
    { timeout: 10_000 }
  )
  await vi.waitFor(
    () => expect(laptop.status().peers).toContainEqual({ node: self, state: 'open' }),
    { timeout: 10_000 }
  )
  const policy = (change: Record<string, unknown>) =>
    owner.request('bridge.policy', { node: laptopNode, ...change })
  const open = (signal?: AbortSignal) => laptop.openEditorTunnel(self, signal)
  const closes = () =>
    owner
      .runtime()
      .audit.recent(100, laptopNode)
      .filter((row) => row.method === 'editor.close')
      .map((row) => row.outcome)
  return {
    owner,
    laptop,
    echo,
    self: { node: self },
    laptopNode,
    policy,
    open,
    closes,
    home,
    mousseHome,
    keyFile
  }
}

async function echoed(tunnel: ClientTunnel, text = 'SSH-2.0-mousse'): Promise<void> {
  const back = readAll(tunnel.stream, text.length)
  tunnel.stream.write(text)
  expect((await back).toString()).toBe(text)
}

describe('editor tunnels over a real session', () => {
  it.each([
    [
      'the device is blocked',
      'blocked',
      (t: Awaited<ReturnType<typeof pair>>) => t.policy({ blocked: true })
    ],
    [
      'the editor switch goes off',
      'editor_off',
      (t: Awaited<ReturnType<typeof pair>>) => t.policy({ editor: false })
    ],
    [
      'the owner’s switch for other computers goes off',
      'setting_off',
      (t: Awaited<ReturnType<typeof pair>>) =>
        t.owner.request('bridge.workOnThreads', { enabled: false })
    ],
    [
      'the device loses "Works on threads"',
      'access_lost',
      (t: Awaited<ReturnType<typeof pair>>) =>
        t.owner.request('bridge.setCaps', { node: t.laptopNode, caps: ['read', 'chat', 'write'] })
    ]
  ] as const)(
    'ends every tunnel of the device at once when %s',
    async (_name, ended, change) => {
      const t = await pair()
      await t.policy({ editor: true })
      const tunnels = [(await t.open()).tunnel, (await t.open()).tunnel, (await t.open()).tunnel]
      for (const tunnel of tunnels) await echoed(tunnel)
      expect(t.echo.sockets.size).toBe(3)

      await change(t)

      // The far ends are closed, the owner holds none, and the laptop is told why.
      await vi.waitFor(() => expect(t.echo.sockets.size).toBe(0))
      expect(t.owner.editorTunnelList()).toEqual([])
      expect(await Promise.all(tunnels.map((tunnel) => tunnel.closed))).toEqual([
        ended,
        ended,
        ended
      ])
      await vi.waitFor(() => expect(t.closes()).toHaveLength(3))
      for (const outcome of t.closes()) expect(outcome.startsWith(`${ended}; direct; `)).toBe(true)
      // And nothing new opens while the reason stands.
      expect(await reason(t.open())).toBe(ended === 'access_lost' ? 'capability' : ended)
    },
    60_000
  )

  it('ends every tunnel, on both computers, when Net is turned off on the owner', async () => {
    const t = await pair()
    await t.policy({ editor: true })
    const { tunnel } = await t.open()
    await echoed(tunnel)
    await t.owner.request('net.disable', {})
    expect(t.owner.editorTunnelList()).toEqual([])
    await vi.waitFor(() => expect(t.echo.sockets.size).toBe(0))
    expect(['net_off', 'offline']).toContain(await tunnel.closed)
    // The end is written down, with its reason.
    await vi.waitFor(() =>
      expect(
        t.owner
          .runtime()
          .audit.recent(100, t.laptopNode)
          .filter((row) => row.method === 'editor.close')
          .map((row) => row.outcome.split(';')[0])
      ).toEqual(['net_off'])
    )
  }, 60_000)

  it('refuses to open to itself, and while Net is off', async () => {
    const t = await pair()
    await expect(t.owner.openEditorTunnel(t.self.node)).rejects.toBeInstanceOf(NetError)
    await t.laptop.request('net.disable', {})
    await expect(t.open()).rejects.toMatchObject({ code: 'disabled' })
  }, 60_000)
})

describe('a computer from before tunnels', () => {
  it('is told `unsupported`, and nothing is sent on the tunnel lane or accepted from it', async () => {
    const t = await pair({ laptopOffers: false })
    await t.policy({ editor: true })
    const sessionOf = (net: NetService) =>
      [
        ...(
          net as unknown as {
            sessions: Set<{
              state(): string
              supportsTunnels(): boolean
              send(message: unknown): Promise<void>
            }>
          }
        ).sessions
      ].find((session) => session.state() === 'open')!
    // Neither side negotiated it.
    expect(sessionOf(t.laptop).supportsTunnels()).toBe(false)
    expect(sessionOf(t.owner).supportsTunnels()).toBe(false)
    expect(await reason(t.open())).toBe('unsupported')
    await expect(t.owner.openEditorTunnel(t.laptopNode)).rejects.toMatchObject({
      reason: 'unsupported'
    })
    expect(t.echo.connections).toBe(0)

    // A `tunnel.*` message that the peer sends anyway is refused: the owner ends that session.
    const owners = sessionOf(t.owner)
    const sent = sessionOf(t.laptop).send({ t: 'tunnel.open', tunnel: 'b'.repeat(32), kind: 'ssh' })
    await sent.catch(() => {})
    await vi.waitFor(() => expect(owners.state()).not.toBe('open'), { timeout: 10_000 })
    expect(t.echo.connections).toBe(0)
    expect(t.owner.editorTunnelList()).toEqual([])
  }, 60_000)
})

describe('a block when something else fails', () => {
  it('refuses to open to a computer that is not on this user’s roster', async () => {
    const t = await pair()
    await expect(t.laptop.openEditorTunnel(newId('node'))).rejects.toMatchObject({
      code: 'bad_request'
    })
  }, 60_000)
})

describe('the check before an editor opens (net.editor.probe)', () => {
  const probe = (t: Awaited<ReturnType<typeof pair>>) =>
    t.laptop.request('net.editor.probe', { node: t.self.node })

  it('says each refusal by its fixed reason, and a refusal of a permission never reaches the SSH server', async () => {
    const t = await pair()

    // Off by default: the owner's own words for it, and nothing was sent to the SSH server.
    expect(await probe(t)).toMatchObject({ ok: false, reason: 'editor_off' })
    expect(t.echo.connections).toBe(0)

    await t.policy({ blocked: true })
    expect(await probe(t)).toMatchObject({ ok: false, reason: 'blocked' })
    await t.policy({ blocked: false })

    await t.owner.request('bridge.workOnThreads', { enabled: false })
    expect(await probe(t)).toMatchObject({ ok: false, reason: 'setting_off' })
    await t.owner.request('bridge.workOnThreads', { enabled: true })

    await t.owner.request('bridge.setCaps', { node: t.laptopNode, caps: ['read', 'chat', 'write'] })
    expect(await probe(t)).toMatchObject({ ok: false, reason: 'capability' })
    await t.owner.request('bridge.setCaps', {
      node: t.laptopNode,
      caps: ['read', 'chat', 'write', 'settings']
    })

    // None of the refusals above reached the SSH server.
    expect(t.echo.connections).toBe(0)

    await t.policy({ editor: true })
    await rm(t.keyFile)
    expect(await probe(t)).toMatchObject({ ok: false, reason: 'no_host_key' })
    await writeFile(t.keyFile, `${KEY_A.type} ${KEY_A.key} root@owner\n`)

    await new Promise<void>((resolve) => {
      for (const socket of t.echo.sockets) socket.destroy()
      t.echo.server.close(() => resolve())
    })
    expect(await probe(t)).toMatchObject({ ok: false, reason: 'no_ssh_server' })
  }, 90_000)

  const rowsOf = (t: Awaited<ReturnType<typeof pair>>, method: string) =>
    t.owner
      .runtime()
      .audit.recent(200, t.laptopNode)
      .filter((row) => row.method === method)
})
