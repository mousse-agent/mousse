import { EditorEndpoint } from '../../../src/mms/net/editor/endpoint/endpoint'
import type { ProcessHost } from '../../../src/mms/net/editor/endpoint/host'
import type { KeyStore } from '../../../src/mms/net/contracts'
import { createHash, randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Duplex } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import { EditorTunnels, TunnelError, readHostKeys, type ClientTunnel, type EditorTunnelOptions } from '../../../src/mms/net/editor/tunnel'
import type { Clock, TunnelLink } from '../../../src/mms/net/contracts'
import type { EditorEndpointPort } from '../../../src/mms/net/editor/endpoint/port'
import { decodeMessage, encodeMessage } from '../../../src/mms/net/sync/codec'
import { NetError, newId, type NodeId } from '../../../src/shared/net'
import { TUNNEL_CHUNK_BYTES, TUNNEL_REASONS, TUNNEL_WINDOW_BYTES, type TunnelReason } from '../../../src/shared/net/tunnel'
import { laneFor, type TunnelMessage } from '../../../src/shared/net/wire'
import { validateWireMessage } from '../../../src/shared/net/schemas'
import { FakeClock } from '../harness/FakeClock'
import { KEY_A, KEY_B, KEY_RSA } from '../ssh/bed'

const cleanup: Array<() => unknown> = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})
const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))
const settle = async (ms = 20): Promise<void> => {
  await new Promise((resolve) => setTimeout(resolve, ms))
}
async function until(check: () => boolean, what: string, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`)
    await settle(5)
  }
}

// ---------------------------------------------------------------------------------------- the wire

const ID = '0123456789abcdef0123456789abcdef'
const frame = (header: unknown): Uint8Array => {
  const json = new TextEncoder().encode(JSON.stringify(header))
  const out = new Uint8Array(4 + json.length)
  new DataView(out.buffer).setUint32(0, json.length)
  out.set(json, 4)
  return out
}
const codeOf = (work: () => unknown): string | undefined => {
  try {
    work()
  } catch (error) {
    return (error as NetError).code
  }
  return undefined
}

describe('the messages of a tunnel', () => {
  it('has no field in which to name a host or a port, and refuses one that is added', () => {
    const open = { t: 'tunnel.open', tunnel: ID, kind: 'ssh' }
    expect(validateWireMessage(open)).toBe(true)
    for (const extra of [
      { host: '10.0.0.5' },
      { port: 22 },
      { address: '10.0.0.5:22' },
      { host: '127.0.0.1', port: 2222 },
      { target: 'localhost:5432' }
    ]) {
      const header = { ...open, ...extra }
      expect(validateWireMessage(header)).toBe(false)
      expect(codeOf(() => encodeMessage(header as never))).toBe('bad_request')
      // A peer that sends it anyway is refused when it is read, and the session ends.
      expect(codeOf(() => decodeMessage(frame(header), 'control'))).toBe('bad_request')
    }
  })

  it('opens an SSH tunnel and nothing else', () => {
    for (const kind of ['tcp', 'http', 'socks', 'SSH', 'ssh ', '', 'ssh://10.0.0.5:22', 5, null])
      expect(validateWireMessage({ t: 'tunnel.open', tunnel: ID, kind })).toBe(false)
    expect(validateWireMessage({ t: 'tunnel.open', tunnel: ID })).toBe(false)
  })

  it('names a tunnel by 128 random bits and by nothing else', () => {
    for (const tunnel of [
      '',
      'abc',
      ID.toUpperCase(),
      `${ID}0`,
      ID.slice(1),
      'g'.repeat(32),
      `${ID}\n`
    ])
      expect(validateWireMessage({ t: 'tunnel.open', tunnel, kind: 'ssh' })).toBe(false)
  })

  it('bounds a credit by the window and a piece by the chunk, and lets only an end be empty', () => {
    expect(validateWireMessage({ t: 'tunnel.credit', tunnel: ID, bytes: 1 })).toBe(true)
    expect(
      validateWireMessage({ t: 'tunnel.credit', tunnel: ID, bytes: TUNNEL_WINDOW_BYTES })
    ).toBe(true)
    for (const bytes of [0, -1, TUNNEL_WINDOW_BYTES + 1, 1.5])
      expect(validateWireMessage({ t: 'tunnel.credit', tunnel: ID, bytes })).toBe(false)

    expect(validateWireMessage({ t: 'tunnel.data', tunnel: ID, parts: [TUNNEL_CHUNK_BYTES] })).toBe(
      true
    )
    expect(
      validateWireMessage({ t: 'tunnel.data', tunnel: ID, parts: [TUNNEL_CHUNK_BYTES + 1] })
    ).toBe(false)
    expect(validateWireMessage({ t: 'tunnel.data', tunnel: ID, parts: [1, 1] })).toBe(false)
    expect(validateWireMessage({ t: 'tunnel.data', tunnel: ID, parts: [] })).toBe(false)
    const empty = { t: 'tunnel.data', tunnel: ID, parts: [0] } as const
    expect(codeOf(() => encodeMessage(empty, [new Uint8Array(0)]))).toBe('bad_request')
    const end = { ...empty, end: true } as const
    expect(decodeMessage(encodeMessage(end, [new Uint8Array(0)]), 'tunnel').header).toEqual(end)
    // The part must be the length the header says.
    expect(
      codeOf(() => encodeMessage({ t: 'tunnel.data', tunnel: ID, parts: [5] }, [new Uint8Array(4)]))
    ).toBe('bad_request')
  })

  it('sends the bytes on the tunnel lane and everything else on control', () => {
    expect(laneFor({ t: 'tunnel.data', tunnel: ID, parts: [1] })).toBe('tunnel')
    for (const header of [
      { t: 'tunnel.open', tunnel: ID, kind: 'ssh' },
      { t: 'tunnel.opened', tunnel: ID, hostKeys: [KEY_A] },
      { t: 'tunnel.credit', tunnel: ID, bytes: 1 },
      { t: 'tunnel.close', tunnel: ID, reason: 'blocked' }
    ] as const)
      expect(laneFor(header)).toBe('control')
    // The wrong lane is refused when read.
    const data = encodeMessage({ t: 'tunnel.data', tunnel: ID, parts: [1] }, [new Uint8Array(1)])
    expect(codeOf(() => decodeMessage(data, 'bulk'))).toBe('bad_request')
    expect(codeOf(() => decodeMessage(data, 'control'))).toBe('bad_request')
  })

  it('ends only for a reason from the list, and vouches for one to eight keys', () => {
    for (const reason of TUNNEL_REASONS)
      expect(validateWireMessage({ t: 'tunnel.close', tunnel: ID, reason })).toBe(true)
    for (const reason of ['', 'because', 'Blocked', 'offline', 'timeout', undefined])
      expect(validateWireMessage({ t: 'tunnel.close', tunnel: ID, reason })).toBe(false)
    const opened = (hostKeys: unknown) => ({ t: 'tunnel.opened', tunnel: ID, hostKeys })
    expect(validateWireMessage(opened([KEY_A]))).toBe(true)
    expect(validateWireMessage(opened([KEY_A, KEY_B, KEY_RSA]))).toBe(true)
    expect(validateWireMessage(opened([]))).toBe(false)
    expect(validateWireMessage(opened(Array.from({ length: 9 }, () => KEY_A)))).toBe(false)
    expect(validateWireMessage(opened([{ type: 'ssh-ed25519', key: 'not base64!!' }]))).toBe(false)
    expect(validateWireMessage(opened([{ type: 'ssh-ed25519', key: 'short' }]))).toBe(false)
    expect(validateWireMessage(opened([{ ...KEY_A, comment: 'root@box' }]))).toBe(false)
  })
})

// ------------------------------------------------------------------------------- the far end and keys

describe('the far end', () => {
  it('can only be configured to a loopback address', () => {
    const options = base()
    for (const farEnd of [
      [{ host: '10.0.0.5', port: 22 }],
      [{ host: '192.168.1.2', port: 22 }],
      [{ host: 'example.com', port: 22 }],
      [{ host: 'localhost', port: 22 }],
      [{ host: '0.0.0.0', port: 22 }],
      [
        { host: '127.0.0.1', port: 22 },
        { host: '8.8.8.8', port: 22 }
      ],
      []
    ])
      expect(() => new EditorTunnels({ ...options, farEnd })).toThrow(/loopback/u)
    expect(
      () => new EditorTunnels({ ...options, farEnd: [{ host: '::1', port: 2222 }] })
    ).not.toThrow()
  })
})

describe('the public host keys', () => {
  async function folder(): Promise<string> {
    const directory = await mkdtemp(join(tmpdir(), 'mousse host keys '))
    cleanup.push(() => rm(directory, { recursive: true, force: true }))
    return directory
  }
  const pub = (key: { type: string; key: string }, comment = 'root@box') =>
    `${key.type} ${key.key} ${comment}\n`

  it('reads the public files only and never a private key or a certificate', async () => {
    const dir = await folder()
    await writeFile(join(dir, 'ssh_host_ed25519_key.pub'), pub(KEY_A))
    await writeFile(join(dir, 'ssh_host_rsa_key.pub'), pub(KEY_RSA))
    // A private key, a certificate and a file of another name hold a marker that must never come out.
    const secret = '-----BEGIN OPENSSH PRIVATE KEY-----\nSECRET-MARKER\n'
    await writeFile(join(dir, 'ssh_host_ed25519_key'), secret)
    await writeFile(
      join(dir, 'ssh_host_ed25519_key-cert.pub'),
      `ssh-ed25519-cert-v01@openssh.com AAAA${'B'.repeat(30)}\n`
    )
    await writeFile(join(dir, 'ssh_host_dsa_key'), secret)
    await writeFile(join(dir, 'ssh_config'), 'Host *\n')
    await writeFile(join(dir, 'authorized_keys.pub'), pub(KEY_B))
    const keys = await readHostKeys([dir])
    expect(keys).toEqual([KEY_A, KEY_RSA])
    expect(JSON.stringify(keys)).not.toContain('SECRET-MARKER')
  })

  it('skips what is not a key, is too large, or is not a plain file', async () => {
    const dir = await folder()
    await writeFile(join(dir, 'ssh_host_a_key.pub'), 'not a key at all\n')
    await writeFile(join(dir, 'ssh_host_b_key.pub'), 'ssh-dss AAAA' + 'B'.repeat(40) + ' old\n')
    await writeFile(join(dir, 'ssh_host_c_key.pub'), `ssh-ed25519 ${'A'.repeat(20_000)} huge\n`)
    await mkdir(join(dir, 'ssh_host_d_key.pub'))
    await writeFile(join(dir, 'real.pub'), pub(KEY_B))
    try {
      await symlink(join(dir, 'real.pub'), join(dir, 'ssh_host_e_key.pub'))
    } catch {
      // Symbolic links need a privilege on Windows; the rest of the test still holds.
    }
    await writeFile(join(dir, 'ssh_host_f_key.pub'), pub(KEY_A))
    expect(await readHostKeys([dir])).toEqual([KEY_A])
  })
})

// ----------------------------------------------------------------------------- two computers, in process

const USER = 'usr_00000000000000000000000000'
const HOST = newId('node')
const CALLER = newId('node')

interface Row {
  node: NodeId
  method: string
  outcome: string
  kind: 'change' | 'refused'
  thread?: string
  project?: string
}
function auditLog() {
  const rows: Row[] = []
  const reads: Array<[NodeId, number]> = []
  return {
    rows,
    reads,
    record(entry: Row) {
      rows.push(entry)
    },
    refused(node: NodeId, method: string, outcome: string) {
      rows.push({ node, method, outcome, kind: 'refused' })
    },
    has(node: NodeId, method: string) {
      return rows.some((row) => row.node === node && row.method === method && row.kind === 'change')
    },
    countRead(node: NodeId, bytes: number) {
      reads.push([node, bytes])
    }
  }
}

/** One end of a session between two computers: what one side sends reaches the other side's service in order. */
class FakeLink implements TunnelLink {
  closed = false
  supported = true
  other!: FakeLink
  readonly sent: TunnelMessage[] = []
  private readonly listeners = new Set<(error?: Error) => void>()
  constructor(
    private readonly service: () => EditorTunnels,
    private readonly peerNode: NodeId
  ) {}
  get peer() {
    return {
      node: this.peerNode,
      user: USER,
      delegation: { caps: ['read', 'chat', 'write', 'settings'] }
    } as unknown as TunnelLink['peer']
  }
  state() {
    return this.closed ? ('closed' as const) : ('open' as const)
  }
  supportsTunnels() {
    return this.supported && !this.closed
  }
  sendTunnel(message: TunnelMessage, bytes?: Uint8Array): Promise<void> {
    if (this.closed) return Promise.reject(new NetError('peer_offline'))
    this.sent.push(message)
    const far = this.other
    queueMicrotask(() => {
      if (!far.closed)
        far.service().receive(far, message, message.t === 'tunnel.data' ? bytes : undefined)
    })
    return Promise.resolve()
  }
  onClosed(listener: (error?: Error) => void) {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }
  /** The session is lost on both ends. */
  cut(): void {
    for (const end of [this, this.other]) {
      if (end.closed) continue
      end.closed = true
      for (const listener of [...end.listeners]) listener(new NetError('peer_offline'))
    }
  }
  /** Bytes of data pieces this end has sent, and credit it has been given back. */
  get dataBytes(): number {
    return this.sent.reduce((n, m) => n + (m.t === 'tunnel.data' ? m.parts[0] : 0), 0)
  }
}

interface Echo {
  port: number
  connections: number
  sockets: Set<Socket>
  received: Buffer[]
  server: Server
}
async function echoServer(
  handler: (socket: Socket, echo: Echo) => void = (socket) => socket.pipe(socket)
): Promise<Echo> {
  const echo: Echo = {
    port: 0,
    connections: 0,
    sockets: new Set(),
    received: [],
    server: undefined as never
  }
  // Half-open, so a far end can answer after the caller's end, as an SSH server may.
  echo.server = createServer({ allowHalfOpen: true }, (socket) => {
    echo.connections++
    echo.sockets.add(socket)
    socket.on('close', () => echo.sockets.delete(socket))
    socket.on('error', () => {})
    socket.on('data', (chunk) => echo.received.push(chunk))
    handler(socket, echo)
  })
  await new Promise<void>((resolve) => echo.server.listen(0, '127.0.0.1', resolve))
  echo.port = (echo.server.address() as { port: number }).port
  cleanup.push(
    () =>
      new Promise<void>((resolve) => {
        for (const socket of echo.sockets) socket.destroy()
        echo.server.close(() => resolve())
      })
  )
  return echo
}

async function keyFolder(keys: Array<{ type: string; key: string }> = [KEY_A]): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'mousse host keys '))
  cleanup.push(() => rm(directory, { recursive: true, force: true }))
  for (const [index, key] of keys.entries())
    await writeFile(
      join(directory, `ssh_host_k${index}_key.pub`),
      `${key.type} ${key.key} root@box\n`
    )
  return directory
}

function base(): EditorTunnelOptions {
  return {
    clock: new FakeClock(),
    audit: auditLog(),
    refusal: () => undefined,
    transportOf: () => 'direct',
    farEnd: [{ host: '127.0.0.1', port: 1 }],
    hostKeyDirectories: []
  }
}

interface Bed {
  host: EditorTunnels
  caller: EditorTunnels
  /** The link the caller holds to the host, and the host's to the caller. */
  toHost: FakeLink
  toCaller: FakeLink
  hostAudit: ReturnType<typeof auditLog>
  callerAudit: ReturnType<typeof auditLog>
  echo: Echo
  clock: FakeClock
  /** Why the host refuses the device right now. */
  refusal: {
    current: TunnelReason | undefined
    calls: number
    after?: (calls: number) => TunnelReason | undefined
  }
  firstOpens: NodeId[]
  open(): Promise<ClientTunnel>
}

async function bed(
  options: {
    echo?: Echo
    transport?: string
    host?: Partial<EditorTunnelOptions>
    caller?: Partial<EditorTunnelOptions>
    keys?: Array<{ type: string; key: string }>
  } = {}
): Promise<Bed> {
  const echo = options.echo ?? (await echoServer())
  const clock = new FakeClock()
  const hostAudit = auditLog()
  const callerAudit = auditLog()
  const refusal: Bed['refusal'] = { current: undefined, calls: 0 }
  const firstOpens: NodeId[] = []
  const keyDir = await keyFolder(options.keys)
  let toHost!: FakeLink
  let toCaller!: FakeLink
  const host: EditorTunnels = new EditorTunnels({
    clock,
    audit: hostAudit,
    refusal: () => {
      refusal.calls++
      return refusal.after ? refusal.after(refusal.calls) : refusal.current
    },
    transportOf: () => options.transport ?? 'direct',
    onFirstOpen: (node) => firstOpens.push(node),
    farEnd: [{ host: '127.0.0.1', port: echo.port }],
    hostKeyDirectories: [keyDir],
    ...options.host
  })
  const caller: EditorTunnels = new EditorTunnels({
    clock,
    audit: callerAudit,
    refusal: () => undefined,
    transportOf: () => options.transport ?? 'direct',
    perNode: 50,
    ...options.caller
  })
  toHost = new FakeLink(() => caller, HOST)
  toCaller = new FakeLink(() => host, CALLER)
  toHost.other = toCaller
  toCaller.other = toHost
  cleanup.push(() => {
    host.endAll('closed')
    caller.endAll('closed')
  })
  return {
    host,
    caller,
    toHost,
    toCaller,
    hostAudit,
    callerAudit,
    echo,
    clock,
    refusal,
    firstOpens,
    open: () => caller.open(toHost)
  }
}

async function rejection(work: Promise<unknown>): Promise<TunnelError> {
  try {
    await work
  } catch (error) {
    expect(error).toBeInstanceOf(TunnelError)
    return error as TunnelError
  }
  throw new Error('Expected the open to be refused.')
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
const sha = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex')

describe('a tunnel carries bytes to the far end and back', () => {
  it('holds a fast far end back while the caller does not read, and loses nothing when it does', async () => {
    const total = 12 * 1024 * 1024
    const flood = randomBytes(total)
    const echo = await echoServer((socket) => {
      socket.write(flood)
    })
    const t = await bed({ echo })
    const tunnel = await t.open()
    tunnel.stream.pause()
    await settle(300)
    // The far end offered 12 MiB; only what the window (and the pipe) holds went over the link.
    expect(t.toCaller.dataBytes).toBeLessThan(TUNNEL_WINDOW_BYTES + 256 * 1024)
    expect(t.toCaller.dataBytes).toBeGreaterThan(0)
    const all = readAll(tunnel.stream, total)
    tunnel.stream.resume()
    expect(sha(await all)).toBe(sha(flood))
  }, 30_000)

  it('ends in order: what was sent before the end arrives before it, and each side may end first', async () => {
    const echo = await echoServer((socket) => {
      socket.on('end', () => socket.end('bye'))
    })
    const t = await bed({ echo })
    const tunnel = await t.open()
    tunnel.stream.write(Buffer.alloc(100_000, 1))
    tunnel.stream.end()
    const reply = await readAll(tunnel.stream, 3)
    expect(reply.toString()).toBe('bye')
    expect(Buffer.concat(echo.received).length).toBe(100_000)
    expect(await tunnel.closed).toBe('closed')
    await until(() => t.host.list().length === 0, 'the host to let the tunnel go')
    expect(t.hostAudit.rows.at(-1)).toMatchObject({ method: 'editor.close' })
    expect(t.hostAudit.rows.at(-1)!.outcome).toMatch(/^closed; direct; in 100000 B; out 3 B; /u)
  })

  it('goes where the far end is and nowhere else, whatever the bytes say', async () => {
    const decoy = await echoServer()
    const t = await bed()
    const tunnel = await t.open()
    const text = Buffer.from(
      `CONNECT 127.0.0.1:${decoy.port} HTTP/1.1\r\nHost: 127.0.0.1:${decoy.port}\r\n\r\n`
    )
    const echoed = readAll(tunnel.stream, text.length)
    tunnel.stream.write(text)
    expect((await echoed).toString()).toBe(text.toString())
    await settle(50)
    expect(decoy.connections).toBe(0)
    expect(t.echo.connections).toBe(1)
    // Nothing in what the caller sends says where to connect: the only message that opens is `ssh`.
    const opens = t.toHost.sent.filter((message) => message.t === 'tunnel.open')
    expect(opens).toHaveLength(1)
    expect(Object.keys(opens[0]!).sort()).toEqual(['kind', 't', 'tunnel'])
    expect(opens[0]).toMatchObject({ kind: 'ssh' })
  })
})

describe('what a tunnel refuses', () => {
  it.each(['net_off', 'blocked', 'capability'] as const)(
    'refuses with %s, before the far end is touched',
    async (reason) => {
      const t = await bed()
      t.refusal.current = reason
      const error = await rejection(t.open())
      expect(error.reason).toBe(reason)
      expect(error.message.length).toBeGreaterThan(10)
      expect(t.echo.connections).toBe(0)
      expect(t.host.count(CALLER)).toBe(0)
      expect(t.firstOpens).toEqual([])
      // Access is the gate's to log.
      expect(t.hostAudit.rows).toEqual([])
    }
  )

  it('is allowed once the switch is on, and refused again when it goes off', async () => {
    const t = await bed()
    t.refusal.current = 'editor_off'
    expect((await rejection(t.open())).reason).toBe('editor_off')
    t.refusal.current = undefined
    const tunnel = await t.open()
    expect(tunnel.path).toBe('direct')
    t.refusal.current = 'editor_off'
    expect((await rejection(t.open())).reason).toBe('editor_off')
  })

  it('asks again after the far end is reached: a block that comes while it is being opened ends the open', async () => {
    const t = await bed()
    t.refusal.after = (calls) => (calls >= 2 ? 'blocked' : undefined)
    expect((await rejection(t.open())).reason).toBe('blocked')
    await until(() => t.echo.sockets.size === 0, 'the far end to be closed')
    expect(t.host.count(CALLER)).toBe(0)
    expect(
      t.hostAudit.rows.some((row) => row.method === 'editor.open' && row.kind === 'change')
    ).toBe(false)
  })

  it('tells the other computer to forget an open that was cancelled while it had not answered', async () => {
    const t = await bed()
    // The host never hears of the open: the session swallows it.
    t.toHost.sendTunnel = (message) => {
      t.toHost.sent.push(message)
      return Promise.resolve()
    }
    const controller = new AbortController()
    const pending = rejection(t.caller.open(t.toHost, controller.signal))
    await tick()
    controller.abort()
    expect((await pending).reason).toBe('cancelled')
    expect(t.toHost.sent.at(-1)).toMatchObject({ t: 'tunnel.close', reason: 'closed' })
  })
})

describe('what ends a tunnel at once', () => {
  async function liveTunnel(options: Parameters<typeof bed>[0] = {}) {
    const t = await bed(options)
    const tunnel = await t.open()
    const echoed = readAll(tunnel.stream, 4)
    tunnel.stream.write('ping')
    await echoed
    return { t, tunnel }
  }

  it.each([
    ['blocked', 'blocked'],
    ['net_off', 'net_off'],
    ['capability', 'access_lost']
  ] as const)('ends every tunnel of the device when the rules say %s', async (reason, ended) => {
    const t = await bed()
    const tunnels = await Promise.all([t.open(), t.open(), t.open()])
    expect(t.echo.sockets.size).toBe(3)
    t.refusal.current = reason
    expect(t.host.reconcile()).toBe(3)
    // The far end is closed, the host has none left and the caller is told why.
    await until(() => t.echo.sockets.size === 0, 'the far ends to close')
    expect(t.host.count(CALLER)).toBe(0)
    expect(await Promise.all(tunnels.map((tunnel) => tunnel.closed))).toEqual([ended, ended, ended])
    for (const tunnel of tunnels) expect(tunnel.stream.destroyed).toBe(true)
    const closes = t.hostAudit.rows.filter((row) => row.method === 'editor.close')
    expect(closes).toHaveLength(3)
    for (const row of closes) expect(row.outcome.startsWith(`${ended}; direct; `)).toBe(true)
    // A tunnel that was not affected stays: nothing to reconcile now.
    t.refusal.current = undefined
    expect(t.host.reconcile()).toBe(0)
  })

  it('ends a tunnel when its session is lost, and nothing is left open on the far end', async () => {
    const { t, tunnel } = await liveTunnel()
    t.toHost.cut()
    await until(() => t.echo.sockets.size === 0, 'the far end to close')
    expect(await tunnel.closed).toBe('offline')
    expect(t.host.count(CALLER)).toBe(0)
    expect(t.caller.list()).toEqual([])
    expect(t.hostAudit.rows.at(-1)!.outcome.startsWith('session_closed; direct; ')).toBe(true)
  })

  it('ends the tunnels it carries and the ones it opened when Net is turned off, and writes each end to the audit', async () => {
    const { t, tunnel } = await liveTunnel()
    expect(t.host.endAll('net_off')).toBe(1)
    expect(await tunnel.closed).toBe('net_off')
    await until(() => t.echo.sockets.size === 0, 'the far end to close')
    expect(t.hostAudit.rows.at(-1)!.outcome.startsWith('net_off; ')).toBe(true)
    expect(t.host.list()).toEqual([])
    // The same call ends a tunnel this computer opened itself, with the other computer told.
    expect(t.caller.list()).toEqual([])
    const mine = await t.open()
    expect(t.caller.endAll('net_off')).toBe(1)
    expect(await mine.closed).toBe('net_off')
    await until(() => t.host.list().length === 0, 'the other computer to let go')
    expect(t.hostAudit.rows.at(-1)!.outcome.startsWith('closed; ')).toBe(true)
  })

  it('ends with `far_end_error` when the SSH server drops the connection before the tunnel took it over', async () => {
    // The server closes at once, while the host is still reading the host keys: no unhandled error, and no tunnel left open.
    const echo = await echoServer((socket) => socket.resetAndDestroy())
    const t = await bed({ echo })
    const outcome = await t.open().then(
      async (tunnel) => await tunnel.closed,
      (error: TunnelError) => error.reason
    )
    // The reset can also reach the host before its connect has completed, and then nothing answered.
    expect(['far_end_error', 'closed', 'no_ssh_server']).toContain(outcome)
    await until(() => t.host.count(CALLER) === 0, 'the host to let the tunnel go')
    expect(t.host.list()).toEqual([])
  })

  it('still ends, and is audited, when the session throws instead of sending (it is closing or revoked)', async () => {
    const { t, tunnel } = await liveTunnel()
    const throwing = (): never => {
      throw new NetError('revoked')
    }
    t.toCaller.sendTunnel = throwing
    t.refusal.current = 'capability'
    expect(t.host.reconcile()).toBe(1)
    await until(() => t.echo.sockets.size === 0, 'the far end to close')
    expect(t.hostAudit.rows.at(-1)!.outcome.startsWith('access_lost; direct; ')).toBe(true)
    expect(t.host.count(CALLER)).toBe(0)
    void tunnel
  })

  it('treats a check that fails as a no, and ends the tunnel', async () => {
    const t = await bed({
      host: {
        refusal: () => {
          throw new Error('roster unreadable')
        }
      }
    })
    expect((await rejection(t.open())).reason).toBe('capability')
    expect(t.echo.connections).toBe(0)

    // A check that starts failing after the tunnel opened ends it.
    let calls = 0
    const later = await bed({
      host: {
        refusal: () => {
          if (++calls > 2) throw new Error('roster unreadable')
          return undefined
        }
      }
    })
    const tunnel = await later.open()
    expect(later.host.reconcile()).toBe(1)
    expect(await tunnel.closed).toBe('access_lost')
  })

  it('does not let one session touch the tunnels of another', async () => {
    const t = await bed()
    const tunnel = await t.open()
    const id = (t.toHost.sent.find((message) => message.t === 'tunnel.open') as { tunnel: string })
      .tunnel
    // Another device, on a link of its own, names this tunnel's id.
    const intruder = new FakeLink(() => t.host, newId('node'))
    t.host.receive(intruder, { t: 'tunnel.close', tunnel: id, reason: 'closed' }, undefined)
    t.host.receive(
      intruder,
      { t: 'tunnel.data', tunnel: id, end: true, parts: [0] },
      new Uint8Array(0)
    )
    t.host.receive(intruder, { t: 'tunnel.credit', tunnel: id, bytes: 100 }, undefined)
    await settle(20)
    expect(t.host.count(CALLER)).toBe(1)
    const echoed = readAll(tunnel.stream, 2)
    tunnel.stream.write('ok')
    expect((await echoed).toString()).toBe('ok')
  })

  it('ends a tunnel whose other side sends more than it was given credit for, or credit it never earned', async () => {
    const t = await bed()
    const tunnel = await t.open()
    const id = (t.toHost.sent.find((message) => message.t === 'tunnel.open') as { tunnel: string })
      .tunnel
    const piece = new Uint8Array(TUNNEL_CHUNK_BYTES)
    // Nine pieces are more than the window of eight, and none of them was credited back.
    for (let index = 0; index < 9; index++)
      t.host.receive(t.toCaller, { t: 'tunnel.data', tunnel: id, parts: [piece.length] }, piece)
    expect(await tunnel.closed).toBe('protocol')
    await until(() => t.echo.sockets.size === 0, 'the far end to close')
    expect(t.hostAudit.rows.at(-1)!.outcome.startsWith('protocol; ')).toBe(true)

    const second = await t.open()
    const secondId = (
      t.toHost.sent.filter((message) => message.t === 'tunnel.open').at(-1) as { tunnel: string }
    ).tunnel
    // Credit for bytes the host never sent.
    t.caller.receive(t.toHost, { t: 'tunnel.credit', tunnel: secondId, bytes: 10 }, undefined)
    expect(await second.closed).toBe('protocol')
  })
})

describe('opens that share a tunnel id', () => {
  const SAME = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
  const rawOpen = (t: Bed, id = SAME) =>
    t.host.receive(t.toCaller, { t: 'tunnel.open', tunnel: id, kind: 'ssh' }, undefined)

  it('give one tunnel, one far-end connection, and nothing that outlives a block', async () => {
    // A far end that talks all the time, so a connection that was missed would be heard.
    const echo = await echoServer((socket) => {
      const timer = setInterval(() => socket.write('tick'), 5)
      socket.on('close', () => clearInterval(timer))
    })
    const t = await bed({ echo })
    // Twenty opens with one id, all read before anything is awaited.
    for (let index = 0; index < 20; index++) rawOpen(t)
    await until(
      () => t.host.count(CALLER) === 1 && t.toCaller.sent.some((m) => m.t === 'tunnel.opened'),
      'the tunnel to open'
    )
    await settle(100)
    expect(echo.connections).toBe(1)
    expect(t.host.count(CALLER)).toBe(1)
    expect(t.host.list()).toHaveLength(1)
    expect(t.toCaller.sent.filter((message) => message.t === 'tunnel.opened')).toHaveLength(1)
    // More opens with the same id while it is open change nothing either.
    for (let index = 0; index < 5; index++) rawOpen(t)
    await settle(50)
    expect(echo.connections).toBe(1)

    expect(t.toCaller.dataBytes).toBeGreaterThan(0)
    t.refusal.current = 'blocked'
    expect(t.host.reconcile()).toBe(1)
    await until(() => echo.sockets.size === 0, 'the far end to close')
    const after = t.toCaller.dataBytes
    await settle(150)
    // Nothing is sent to the blocked device after the block, and nothing stays open.
    expect(t.toCaller.dataBytes).toBe(after)
    expect(echo.sockets.size).toBe(0)
    expect(t.host.count(CALLER)).toBe(0)
    expect(
      t.hostAudit.rows.filter((row) => row.method === 'editor.open' && row.kind === 'change')
    ).toHaveLength(1)
    expect(t.hostAudit.rows.filter((row) => row.method === 'editor.close')).toHaveLength(1)
  })
})

describe('a close is not lost when the session is busy', () => {
  it('waits for room and goes out, so the caller is told a block ended its tunnel', async () => {
    const t = await bed()
    const tunnel = await t.open()
    let refused = 0
    const real = t.toCaller.sendTunnel.bind(t.toCaller)
    t.toCaller.sendTunnel = (message, bytes) => {
      if (message.t === 'tunnel.close' && refused < 3) {
        refused++
        return Promise.reject(new NetError('rate_limited'))
      }
      return real(message, bytes)
    }
    t.refusal.current = 'blocked'
    t.host.reconcile()
    expect(await tunnel.closed).toBe('blocked')
    expect(refused).toBe(3)
  })

  it('and an open that finds the queue full is waited out', async () => {
    const t = await bed()
    let calls = 0
    const real = t.toHost.sendTunnel.bind(t.toHost)
    t.toHost.sendTunnel = (message, bytes) => {
      if (message.t === 'tunnel.open' && calls++ < 2)
        return Promise.reject(new NetError('rate_limited'))
      return real(message, bytes)
    }
    const tunnel = await t.open()
    expect(tunnel.path).toBe('direct')
    expect(calls).toBe(3)
  })
})

describe('a far end the system cannot vouch for', () => {
  it('is refused `host_untrusted` before its keys are read, and let go at once', async () => {
    const t = await bed({
      host: { hostTrust: async () => ({ ok: false, detail: 'sshd is not running' }) }
    })
    expect((await rejection(t.open())).reason).toBe('host_untrusted')
    await until(() => t.echo.sockets.size === 0, 'the far end to be closed')
    expect(t.host.count(CALLER)).toBe(0)
    expect(t.firstOpens).toEqual([])
    expect(t.hostAudit.rows).toEqual([
      expect.objectContaining({ method: 'editor.open', kind: 'refused', outcome: 'host_untrusted' })
    ])
  })

  it('is refused when the check itself fails, and allowed when it says yes', async () => {
    const broken = await bed({
      host: {
        hostTrust: () => {
          throw new Error('no powershell')
        }
      }
    })
    expect((await rejection(broken.open())).reason).toBe('host_untrusted')
    const fine = await bed({ host: { hostTrust: async () => ({ ok: true }) } })
    const tunnel = await fine.open()
    expect(tunnel.hostKeys).toEqual([KEY_A])
  })
})

// ------------------------------------------------------------------------------ Mousse's own SSH endpoint

/** A stand-in for the SSH endpoint: it echoes, and records what the tunnels did to it. */
function fakeEndpoint(keys: Array<{ type: string; key: string }> = [KEY_B]) {
  const served: Array<{ node: NodeId; stream: Duplex; ended: boolean[] }> = []
  const killed: NodeId[] = []
  /** What each sweep was told is allowed. */
  const swept: NodeId[][] = []
  const state = { available: true, keysFail: false }
  const endpoint: EditorEndpointPort = {
    available: () => state.available,
    hostKeys: () => {
      if (state.keysFail) throw new Error('no key')
      return keys
    },
    serve(stream, node) {
      const entry = { node, stream, ended: [] as boolean[] }
      served.push(entry)
      stream.on('error', () => {})
      stream.pipe(stream)
      return {
        end: (forced) => {
          entry.ended.push(forced)
          stream.destroy()
        },
        counts: () => ({ exec: 2, shell: 1, sftp: 3, forwards: 4 })
      }
    },
    killDevice: async (node) => void killed.push(node),
    sweep: async (allowed) => swept.push([...allowed]) * 0
  }
  return { endpoint, served, killed, swept, state }
}

describe('the far end is Mousse’s own SSH endpoint', () => {
  it('hands the endpoint the stream, vouches for its key, and connects to no SSH server', async () => {
    const fake = fakeEndpoint()
    const t = await bed({ host: { endpoint: fake.endpoint } })
    const tunnel = await t.open()
    expect(tunnel.hostKeys).toEqual([KEY_B])
    const echoed = readAll(tunnel.stream, 5)
    tunnel.stream.write('hello')
    expect((await echoed).toString()).toBe('hello')
    expect(fake.served.map((entry) => entry.node)).toEqual([CALLER])
    // The system's SSH server was never touched.
    expect(t.echo.connections).toBe(0)
    tunnel.close()
    expect(await tunnel.closed).toBe('closed')
  })

  it('answers a check from the endpoint and serves nothing', async () => {
    const fake = fakeEndpoint()
    const t = await bed({ host: { endpoint: fake.endpoint } })
    const answer = await t.caller.check(t.toHost)
    expect(answer.hostKeys).toEqual([KEY_B])
    expect(fake.served).toEqual([])
    expect(t.echo.connections).toBe(0)
  })

  it('destroys the stream it gave the endpoint when the tunnel ends, and says whether the end was forced', async () => {
    const fake = fakeEndpoint()
    const t = await bed({ host: { endpoint: fake.endpoint } })

    // The caller closes: ordinary.
    const first = await t.open()
    first.close()
    await first.closed
    await until(() => fake.served[0]!.stream.destroyed, 'the endpoint’s stream to be destroyed')
    expect(fake.served[0]!.ended).toEqual([false])

    // The session is lost: ordinary too (a dropped connection leaves what the programs started).
    const second = await t.open()
    t.toCaller.cut()
    expect(await second.closed).toBe('offline')
    await until(() => fake.served[1]!.stream.destroyed, 'the endpoint’s stream to be destroyed')
    expect(fake.served[1]!.ended).toEqual([false])
  })

  it('given to somebody else, ends that device’s tunnels and what it started, one on its way too, though the right stays', async () => {
    const fake = fakeEndpoint()
    const t = await bed({ host: { endpoint: fake.endpoint } })
    const tunnel = await t.open()
    expect([t.host.openOf([CALLER]), t.host.openOf([newId('node')])]).toEqual([1, 0])
    // Another device's changes hands: this one's stays.
    t.host.handOver(newId('node'))
    expect(t.host.openOf([CALLER])).toBe(1)

    t.host.handOver(CALLER)
    expect(await tunnel.closed).toBe('access_lost')
    expect(fake.served[0]!.ended).toEqual([true])
    expect(fake.killed).toContain(CALLER)
    // Whoever has it now connects anew.
    const next = await t.open()
    t.host.handOver(CALLER)
    expect(await next.closed).toBe('access_lost')
  })

  it('given to somebody else while a tunnel is being opened to the system’s SSH server: it never opens', async () => {
    let reached = (): void => {}
    const reaching = new Promise<void>((resolve) => (reached = resolve))
    let go = (): void => {}
    const t = await bed({ host: { hostTrust: () => new Promise((resolve) => { go = () => resolve({ ok: true }); reached() }) } })
    const opening = rejection(t.open())
    await reaching
    t.host.handOver(CALLER)
    go()
    expect((await opening).reason).toBe('access_lost')
    expect(t.host.count(CALLER)).toBe(0)
  })

  it('given to somebody else, serves the next person only once what the person before started has ended', async () => {
    const fake = fakeEndpoint()
    const ends: Array<() => void> = []
    fake.endpoint.killDevice = () => new Promise((resolve) => ends.push(resolve))
    const t = await bed({ host: { endpoint: fake.endpoint } })
    t.host.handOver(CALLER)
    const early = t.open()
    await until(() => t.host.count(CALLER) === 1, 'the open to arrive')
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(fake.served).toEqual([])
    ends[0]!()
    const tunnel = await early
    expect(fake.served).toHaveLength(1)
    tunnel.close()
    await tunnel.closed

    // Given away once more while an open waits: that open was the person before's, and the next one waits for the later end.
    t.host.handOver(CALLER)
    const old = rejection(t.open())
    await until(() => t.host.count(CALLER) === 1, 'the open to arrive')
    t.host.handOver(CALLER)
    ends[1]!()
    expect((await old).reason).toBe('access_lost')
    const next = t.open()
    await until(() => t.host.count(CALLER) === 1, 'the open to arrive')
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(fake.served).toHaveLength(1)
    ends[2]!()
    await next
    expect(fake.served).toHaveLength(2)
  })

  it('given to somebody else before the endpoint is ready, as right after a start, still ends what an earlier run started', async () => {
    const fake = fakeEndpoint()
    fake.state.available = false
    let ended = (): void => {}
    fake.endpoint.killDevice = (node) => { fake.killed.push(node); return new Promise((resolve) => (ended = resolve)) }
    const t = await bed({ host: { endpoint: fake.endpoint } })
    t.host.handOver(CALLER)
    expect(fake.killed).toEqual([CALLER])
    let done = false
    const all = t.host.handedOver([CALLER, newId('node')]).then(() => (done = true))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(done).toBe(false)
    ended()
    await all
  })

  it('given to somebody else, is over only once a sweep begun before has ended as well', async () => {
    const fake = fakeEndpoint()
    let swept = (): void => {}
    fake.endpoint.sweep = () => new Promise((resolve) => (swept = () => resolve(0)))
    const t = await bed({ host: { endpoint: fake.endpoint, allowedDevices: () => [] } })
    void t.host.sweepStrays()
    t.host.handOver(CALLER)
    let done: boolean | undefined
    const all = t.host.handedOver([CALLER]).then((ended) => (done = ended))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(done).toBeUndefined()
    swept()
    await all
    expect(done).toBe(true)
  })

  it('opens to the next person only once whoever else ends programs of the device has, and a sweep that still runs', async () => {
    const fake = fakeEndpoint()
    let swept = (): void => {}, elsewhere = (_ended: boolean): void => {}
    fake.endpoint.sweep = () => new Promise((resolve) => (swept = () => resolve(0)))
    const t = await bed({ host: { endpoint: fake.endpoint, allowedDevices: () => [], handedOverElsewhere: () => new Promise((resolve) => (elsewhere = resolve)) } })
    void t.host.sweepStrays()
    const opening = t.open()
    await until(() => t.host.count(CALLER) === 1, 'the open to arrive')
    swept()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(fake.served).toEqual([])
    elsewhere(true)
    await opening
    expect(fake.served).toHaveLength(1)
    const refused = rejection(t.open())
    await until(() => t.host.count(CALLER) === 2, 'the open to arrive')
    elsewhere(false)
    expect((await refused).reason).toBe('access_lost')
  })

  it('ends programs again only while no editor may open: never once they were ended, until the device is given away anew', async () => {
    const fake = fakeEndpoint()
    const kill = fake.endpoint.killDevice
    const t = await bed({ host: { endpoint: fake.endpoint } })
    // A try after a start, one that fails, and the one that works.
    t.host.handOver(CALLER, true)
    expect(await t.host.handedOver([CALLER])).toBe(true)
    t.host.handOver(CALLER)
    fake.endpoint.killDevice = async () => { throw new Error('refused') }
    t.host.handOver(CALLER)
    expect(await t.host.handedOver([CALLER])).toBe(false)
    fake.endpoint.killDevice = kill
    t.host.handOver(CALLER, true)
    expect(await t.host.handedOver([CALLER])).toBe(true)
    const tries = fake.killed.length
    // The next person's editor stays, whatever else of the handover is tried again.
    const next = await t.open()
    t.host.handOver(CALLER, true)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect([t.host.openOf([CALLER]), fake.killed.length]).toEqual([1, tries])
    t.host.handOver(CALLER)
    expect(await next.closed).toBe('access_lost')
    expect(fake.killed.length).toBe(tries + 1)
  })

  it('closes a tunnel that lost its right during a handover without ending programs, which the handover does', async () => {
    const fake = fakeEndpoint()
    let refused = false, handing = true
    const t = await bed({ host: { endpoint: fake.endpoint, handingOver: () => handing, refusal: () => (refused ? 'access_lost' : undefined) } })
    for (const forced of [false, true]) {
      const tunnel = await t.open()
      handing = !forced
      refused = true
      t.host.reconcile()
      expect(await tunnel.closed).toBe('access_lost')
      expect(fake.served.at(-1)!.ended).toEqual([forced])
      refused = false
    }
  })

  it('leaves ending programs to the one that does: closes its own tunnels, once, and opens when that one is done', async () => {
    const fake = fakeEndpoint()
    let done = false
    const t = await bed({ host: { endpoint: fake.endpoint, handedOverElsewhere: async () => done } })
    done = true
    const theirs = await t.open()
    done = false
    t.host.handOver(CALLER)
    expect(await theirs.closed).toBe('access_lost')
    // Not by force, which would start an end of programs nobody waits for.
    expect([fake.served[0]!.ended, fake.killed]).toEqual([[false], []])
    expect((await rejection(t.open())).reason).toBe('access_lost')
    done = true
    await t.open()
    // As a manager made anew by turning networking off and on is asked too.
    t.host.handOver(CALLER, true)
    expect([t.host.openOf([CALLER]), fake.killed]).toEqual([1, []])
  })

  it('given to somebody else, opens nothing at the system’s SSH server either while programs could not be ended', async () => {
    const fake = fakeEndpoint()
    fake.endpoint.killDevice = async () => { throw new Error('refused') }
    const t = await bed({ host: { endpoint: fake.endpoint, useSystemSsh: () => true } })
    t.host.handOver(CALLER)
    expect((await rejection(t.open())).reason).toBe('access_lost')
    expect(t.echo.connections).toBe(0)
  })

  it('given to somebody else, serves nobody from there while what the person before started could not be ended', async () => {
    const fake = fakeEndpoint()
    const kill = fake.endpoint.killDevice
    fake.endpoint.killDevice = async () => { throw new Error('refused') }
    const t = await bed({ host: { endpoint: fake.endpoint } })
    t.host.handOver(CALLER)
    expect(await t.host.handedOver([CALLER])).toBe(false)
    expect((await rejection(t.open())).reason).toBe('access_lost')
    fake.endpoint.killDevice = kill
    t.host.handOver(CALLER)
    expect(await t.host.handedOver([CALLER])).toBe(true)
    await t.open()
    expect(fake.served).toHaveLength(1)
  })

  it('an open its caller gave up on while it waited for that is never served, and the next one is', async () => {
    const fake = fakeEndpoint()
    let ended = (): void => {}
    fake.endpoint.killDevice = () => new Promise((resolve) => (ended = resolve))
    const t = await bed({ host: { endpoint: fake.endpoint } })
    t.host.handOver(CALLER)
    const giveUp = new AbortController()
    const left = rejection(t.caller.open(t.toHost, giveUp.signal))
    await until(() => t.host.count(CALLER) === 1, 'the open to arrive')
    giveUp.abort()
    expect((await left).reason).toBe('cancelled')
    await until(() => t.toHost.sent.some((message) => message.t === 'tunnel.close'), 'the close to arrive')
    ended()
    await until(() => t.host.count(CALLER) === 0, 'the open to end')
    expect(fake.served).toEqual([])
    await t.open()
    expect(fake.served).toHaveLength(1)
  })

  it('stops what a device started after its tunnels are gone: the sweep is told who is allowed, not who is known', async () => {
    const fake = fakeEndpoint()
    let allowed: NodeId[] | undefined = [CALLER]
    const t = await bed({
      host: { endpoint: fake.endpoint, allowedDevices: () => allowed }
    })
    // Nothing is open. The sweep still runs on every change of a right, with the devices that may have one.
    expect(t.host.reconcile()).toBe(0)
    await until(() => fake.swept.length === 1, 'the sweep')
    expect(fake.swept[0]).toEqual([CALLER])
    // The device is blocked, with no connection and no program of its own left: it is simply not in the list.
    allowed = []
    t.host.reconcile()
    await until(() => fake.swept.length === 2, 'the sweep')
    expect(fake.swept[1]).toEqual([])
    // A roster that cannot be read stops nothing.
    allowed = undefined
    expect(await t.host.sweepStrays()).toBe(0)
    expect(fake.swept).toHaveLength(2)
    // It also runs once at start (the service calls it), and finds what an earlier run of the daemon left.
    allowed = [CALLER]
    await t.host.sweepStrays()
    expect(fake.swept[2]).toEqual([CALLER])
  })

  it('Net being turned off stops everything, for every device; a daemon that is closing does not', async () => {
    const fake = fakeEndpoint()
    const off = await bed({ host: { endpoint: fake.endpoint } })
    const open = await off.open()
    off.host.endAll('net_off')
    expect(await open.closed).toBe('net_off')
    expect(fake.served[0]!.ended).toEqual([true])
    await until(() => fake.swept.length === 1, 'the sweep')
    expect(fake.swept[0]).toEqual([])

    // A quit, an update or a restart: an ordinary disconnect, as an SSH server restarting is. The editor servers
    // keep running, and the sweep at the next start stops whatever has no right by then.
    const closing = fakeEndpoint()
    const t = await bed({ host: { endpoint: closing.endpoint } })
    const tunnel = await t.open()
    t.host.endAll('net_off', false)
    expect(await tunnel.closed).toBe('net_off')
    expect(closing.served[0]!.ended).toEqual([false])
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(closing.swept).toEqual([])
    expect(closing.killed).toEqual([])
  })
})

it('ends nothing where no program was ever marked, and says so when the key of the marks can’t be read', async () => {
  const killed: string[] = []
  const host = { killScope: async (scope: string) => void killed.push(scope) } as unknown as ProcessHost
  let secret: () => Uint8Array | undefined = () => { throw new NetError('keystore_missing') }
  const endpoint = new EditorEndpoint({ keys: { getSecret: () => secret() } as unknown as KeyStore, host })
  await endpoint.killDevice(CALLER)
  secret = () => undefined
  await endpoint.killDevice(CALLER)
  expect(killed).toEqual([])
  secret = () => { throw new NetError('keystore_locked') }
  await expect(endpoint.killDevice(CALLER)).rejects.toMatchObject({ code: 'keystore_locked' })
  secret = () => new Uint8Array(32)
  await endpoint.killDevice(CALLER)
  expect(killed).toEqual([endpoint.scopeOf(CALLER)])
})
