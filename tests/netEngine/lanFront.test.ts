/**
 * The LAN front: this service owns the sockets the helper would have opened beyond loopback, and passes each
 * connection to the helper's loopback front listener after one line naming the real peer. Loopback stands in for a
 * LAN address here, so no test listens beyond this computer (and no firewall asks).
 */
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { connect, createServer, type AddressInfo, type Server, type Socket } from 'node:net'
import { networkInterfaces } from 'node:os'
import { Worker } from 'node:worker_threads'
import { afterEach, describe, expect, it } from 'vitest'
import { lanFrontWorkerBuild, sharedBuild } from '../support/build'
import {
  isOwn,
  LanFront,
  ownAddresses,
  readFront,
  socketAddr,
  type FrontHelper,
  type FrontMdns
} from '../../src/mms/netEngine/helper/front'

const TOKEN = 'ab'.repeat(32)

/** The helper's side: a loopback front listener that keeps each connection's header line and echoes the rest. */
async function helperFront(): Promise<{
  server: Server
  port: number
  headers: string[]
  sockets: Socket[]
}> {
  const headers: string[] = []
  const sockets: Socket[] = []
  const server = createServer((socket) => {
    sockets.push(socket)
    let buffered = Buffer.alloc(0)
    let header = true
    socket.on('data', (chunk: Buffer) => {
      if (!header) return void socket.write(chunk)
      buffered = Buffer.concat([buffered, chunk])
      const end = buffered.indexOf(0x0a)
      if (end < 0) return
      headers.push(buffered.subarray(0, end).toString('ascii'))
      header = false
      if (buffered.length > end + 1) socket.write(buffered.subarray(end + 1))
    })
    socket.on('error', () => undefined)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return { server, port: (server.address() as AddressInfo).port, headers, sockets }
}

/** A port another program holds on 127.0.0.1. */
async function taken(): Promise<number> {
  const holder = createServer()
  holder.listen(0, '127.0.0.1')
  await once(holder, 'listening')
  closing.push(() => holder.close())
  return (holder.address() as AddressInfo).port
}

async function freePort(): Promise<number> {
  const probe = createServer()
  probe.listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const { port } = probe.address() as AddressInfo
  await new Promise((done) => probe.close(done))
  return port
}

class Helper implements FrontHelper {
  readonly requests: Array<{ op: string; fields: Record<string, unknown> }> = []
  private listeners = new Set<(event: Record<string, unknown>) => void>()
  async request(
    op: string,
    fields: Record<string, unknown> = {}
  ): Promise<Record<string, unknown>> {
    this.requests.push({ op, fields })
    return op === 'front.bound'
      ? { routes: ['tcp://192.168.1.9:4000'], unbound: fields.unbound }
      : {}
  }
  onEvent(listener: (event: Record<string, unknown>) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }
  emit(event: Record<string, unknown>): void {
    for (const listener of this.listeners) listener(event)
  }
  bound(): Array<Record<string, unknown>> {
    return this.requests.filter((r) => r.op === 'front.bound').map((r) => r.fields)
  }
}

const until = async (check: () => boolean, ms = 3000) => {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out')
    await new Promise((done) => setTimeout(done, 10))
  }
}

const closing: Array<() => void> = []
afterEach(() => {
  for (const close of closing.splice(0)) close()
})

function front(made: FrontMdns[] = [], found = ['192.168.1.20:4100']): LanFront {
  const lan = new LanFront({
    log: () => undefined,
    makeMdns: () => {
      const mdns: FrontMdns & { advertised: unknown[] } = {
        advertised: [],
        advertise(record) {
          this.advertised.push(record)
        },
        browse: async () => found,
        close: () => undefined
      }
      made.push(mdns)
      return mdns
    }
  })
  closing.push(() => lan.close())
  return lan
}

describe('LAN front', () => {
  it('keeps the same peer socket responsive while the daemon waits on synchronous disk I/O', async () => {
    const target = await helperFront()
    closing.push(() => target.server.close())
    const listenPort = await freePort()
    const script = await lanFrontWorkerBuild()
    const daemonScript = await sharedBuild({
      entryPoints: ['tests/fixtures/blockedLanFrontDaemon.ts'],
      outfile: 'blockedLanFrontDaemon.mjs',
      bundle: true,
      format: 'esm',
      platform: 'node'
    })
    const gate = new Int32Array(new SharedArrayBuffer(4))
    // The echo listener stands in for the helper while its process is alive and for a port reuse afterward.
    const helperProcess = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { windowsHide: true })
    const helperExit = once(helperProcess, 'exit')
    await once(helperProcess, 'spawn')
    const daemon = new Worker(daemonScript, {
      workerData: {
        info: { port: target.port, token: TOKEN, listenPort, fixed: true, addrs: ['127.0.0.1'] },
        script,
        pid: helperProcess.pid,
        gate: gate.buffer
      }
    })
    const timeout = AbortSignal.timeout(5000)
    let peer: Socket | undefined
    let afterExit: Socket | undefined
    try {
      expect(await once(daemon, 'message', { signal: timeout })).toEqual(['ready'])
      peer = connect(listenPort, '127.0.0.1')
      await once(peer, 'connect', { signal: timeout })
      peer.write('before')
      expect((await once(peer, 'data', { signal: timeout }))[0].toString()).toBe('before')

      daemon.postMessage('block')
      expect(await once(daemon, 'message', { signal: timeout })).toEqual(['blocked'])
      peer.write('during')
      expect((await once(peer, 'data', { signal: timeout }))[0].toString()).toBe('during')
      expect(target.headers).toHaveLength(1)
      expect(target.sockets).toHaveLength(1)

      helperProcess.kill()
      await helperExit
      afterExit = connect(listenPort, '127.0.0.1')
      await once(afterExit, 'close', { signal: timeout })
      expect(target.headers).toHaveLength(1)

      const exited = once(daemon, 'exit', { signal: timeout })
      Atomics.store(gate, 0, 1)
      Atomics.notify(gate, 0)
      daemon.postMessage('close')
      expect(await exited).toEqual([0])
    } finally {
      peer?.destroy()
      afterExit?.destroy()
      if (helperProcess.exitCode === null && helperProcess.signalCode === null) helperProcess.kill()
      await helperExit
      Atomics.store(gate, 0, 1)
      Atomics.notify(gate, 0)
      await daemon.terminate()
      for (const socket of target.sockets) socket.destroy()
    }
  }, 15_000)

  it('passes a connection to the helper after the line naming its peer, and carries bytes both ways', async () => {
    const target = await helperFront()
    closing.push(() => target.server.close())
    const listenPort = await freePort()
    const helper = new Helper()
    const lan = front()
    await lan.attach(helper, { port: target.port, token: TOKEN, listenPort, fixed: false, addrs: ['127.0.0.1'] })
    expect(helper.bound()).toEqual([{ bound: ['127.0.0.1'], unbound: [] }])

    const client = connect(listenPort, '127.0.0.1')
    await once(client, 'connect')
    client.write('hello')
    const [echo] = (await once(client, 'data')) as [Buffer]
    expect(echo.toString()).toBe('hello')
    const [line] = target.headers
    expect(line).toBe(
      `MOUSSE-FRONT/1 ${TOKEN} 127.0.0.1 127.0.0.1:${client.localPort} 127.0.0.1:${listenPort}`
    )
    client.destroy()
  })

  it('reports an address it cannot open on a port set by hand as unbound, and never moves that port', async () => {
    const target = await helperFront()
    closing.push(() => target.server.close())
    const listenPort = await taken()
    const helper = new Helper()
    const lan = front()
    await lan.attach(helper, { port: target.port, token: TOKEN, listenPort, fixed: true, addrs: ['127.0.0.1'] })
    expect(helper.bound()).toEqual([{ bound: [], unbound: ['127.0.0.1'] }])
    expect(lan.bound()).toEqual([])
    expect(lan.listenPort()).toBe(listenPort)
  })

  it('moves a kept port another program holds to a free one, and tells the helper which', async () => {
    const target = await helperFront()
    closing.push(() => target.server.close())
    const listenPort = await taken()
    const helper = new Helper()
    const lan = front()
    await lan.attach(helper, { port: target.port, token: TOKEN, listenPort, fixed: false, addrs: ['127.0.0.1'] })
    const [report] = helper.bound()
    expect(report).toMatchObject({ bound: ['127.0.0.1'], unbound: [] })
    expect(report!.port).toEqual(expect.any(Number))
    expect(report!.port).not.toBe(listenPort)
    expect(lan.listenPort()).toBe(report!.port)
    const client = connect(report!.port as number, '127.0.0.1')
    await once(client, 'connect')
    client.write('moved')
    const [echo] = (await once(client, 'data')) as [Buffer]
    expect(echo.toString()).toBe('moved')
    client.destroy()
  })

  it('lets the helper finish writing after the peer closed its side', async () => {
    // The helper's side answers only once the peer's end came, a little later, with more than one write's worth.
    const reply = Buffer.alloc(512 * 1024, 7)
    const late = createServer({ allowHalfOpen: true }, (socket) => {
      socket.on('error', () => undefined)
      socket.resume()
      socket.on('end', () => setTimeout(() => socket.end(reply), 50))
    })
    late.listen(0, '127.0.0.1')
    await once(late, 'listening')
    closing.push(() => late.close())
    const listenPort = await freePort()
    const lan = front()
    await lan.attach(new Helper(), {
      port: (late.address() as AddressInfo).port,
      token: TOKEN,
      listenPort,
      fixed: false,
      addrs: ['127.0.0.1']
    })
    const client = connect({ port: listenPort, host: '127.0.0.1', allowHalfOpen: true })
    await once(client, 'connect')
    let got = 0
    client.on('data', (chunk: Buffer) => (got += chunk.length))
    client.end('bye')
    await once(client, 'end')
    expect(got).toBe(reply.length)
    client.destroy()
  })

  it('applies a plan that came while the hello was read, after the hello’s own', async () => {
    const target = await helperFront()
    closing.push(() => target.server.close())
    const listenPort = await freePort()
    const helper = new Helper()
    const lan = front()
    lan.watch(helper)
    helper.emit({ ev: 'front.plan', addrs: ['127.0.0.1'], listen_port: listenPort })
    await lan.attach(helper, { port: target.port, token: TOKEN, listenPort, fixed: false, addrs: [] })
    await until(() => lan.bound().includes('127.0.0.1'))
    expect(helper.bound().at(-1)).toMatchObject({ bound: ['127.0.0.1'], unbound: [] })
  })

  it('closes an address the plan drops, with the connections it passed on', async () => {
    const target = await helperFront()
    closing.push(() => target.server.close())
    const listenPort = await freePort()
    const helper = new Helper()
    const lan = front()
    await lan.attach(helper, { port: target.port, token: TOKEN, listenPort, fixed: false, addrs: ['127.0.0.1'] })
    const client = connect(listenPort, '127.0.0.1')
    await once(client, 'connect')
    client.write('x')
    await once(client, 'data')
    const closed = once(client, 'close')
    helper.emit({ ev: 'front.plan', addrs: [], listen_port: listenPort })
    await closed
    await until(() => helper.bound().length === 2)
    expect(helper.bound()[1]).toEqual({ bound: [], unbound: [] })
    // Nothing listens there any more.
    const again = connect(listenPort, '127.0.0.1')
    const [error] = (await once(again, 'error')) as [NodeJS.ErrnoException]
    expect(error.code).toBe('ECONNREFUSED')
  })

  it('closes every socket when the helper is gone', async () => {
    const target = await helperFront()
    closing.push(() => target.server.close())
    const listenPort = await freePort()
    const helper = new Helper()
    const lan = front()
    await lan.attach(helper, { port: target.port, token: TOKEN, listenPort, fixed: false, addrs: ['127.0.0.1'] })
    lan.close()
    const after = connect(listenPort, '127.0.0.1')
    const [error] = (await once(after, 'error')) as [NodeJS.ErrnoException]
    expect(error.code).toBe('ECONNREFUSED')
  })

  it('opens no mDNS socket and listens nowhere while LAN, tailnet and forwarding are off', async () => {
    const made: FrontMdns[] = []
    const helper = new Helper()
    const lan = front(made)
    await lan.attach(helper, { port: 1, token: TOKEN, listenPort: 2, fixed: false, addrs: [] })
    expect(lan.bound()).toEqual([])
    expect(made).toHaveLength(0)
    expect(helper.bound()).toEqual([{ bound: [], unbound: [] }])
  })

  it('advertises what the helper names only while a socket listens on its port, and answers its browses', async () => {
    const target = await helperFront()
    closing.push(() => target.server.close())
    const listenPort = await freePort()
    const made: Array<FrontMdns & { advertised?: unknown[] }> = []
    const helper = new Helper()
    const lan = front(made)
    await lan.attach(helper, {
      port: target.port,
      token: TOKEN,
      listenPort,
      fixed: false,
      addrs: [],
      mdns: { name: 'mousse-abcdefghijkl', port: listenPort }
    })
    // Nothing listens yet: nothing is advertised, and no multicast socket opened.
    expect(made).toHaveLength(0)
    helper.emit({ ev: 'front.plan', addrs: ['127.0.0.1'], listen_port: listenPort })
    await until(() => helper.bound().length === 2)
    helper.emit({ ev: 'front.mdns', name: 'mousse-mnopqrstuvwx', port: listenPort })
    // A record for a port nothing here listens on is taken back, not advertised.
    helper.emit({ ev: 'front.mdns', name: 'mousse-mnopqrstuvwx', port: 1 })
    expect(made).toHaveLength(1)
    expect(made[0]!.advertised).toEqual([
      { name: 'mousse-abcdefghijkl', port: listenPort },
      { name: 'mousse-mnopqrstuvwx', port: listenPort },
      undefined
    ])
    helper.emit({ ev: 'front.browse', browse: 7, wait_ms: 200 })
    await until(() => helper.requests.some((r) => r.op === 'front.found'))
    expect(helper.requests.find((r) => r.op === 'front.found')!.fields).toEqual({
      browse: 7,
      addrs: ['192.168.1.20:4100']
    })
  })

  it('leaves this computer listening on its own port out of what a browse found, and keeps everything else', async () => {
    const target = await helperFront()
    closing.push(() => target.server.close())
    const listenPort = await freePort()
    const lanV4 = Object.values(networkInterfaces())
      .flat()
      .find((one) => one && !one.internal && one.family === 'IPv4')?.address
    const lanV6 = Object.values(networkInterfaces())
      .flat()
      .find((one) => one && !one.internal && one.family === 'IPv6')?.address
    // What the browse heard, and whether the helper is told: this computer's own record (it hears its own answers)
    // is dropped; another profile on this computer (another port) and other computers are kept.
    const rows: Array<[string, boolean]> = [
      [`127.0.0.1:${listenPort}`, false],
      [`[::1]:${listenPort}`, false],
      ...(lanV4 ? ([[`${lanV4}:${listenPort}`, false], [`${lanV4}:${listenPort - 1}`, true]] as Array<[string, boolean]>) : []),
      ...(lanV6 ? ([[`[${lanV6.replace(/%.*$/u, '')}]:${listenPort}`, false]] as Array<[string, boolean]>) : []),
      [`127.0.0.1:${listenPort - 1}`, true],
      [`192.0.2.7:${listenPort}`, true],
      [`[2001:db8::7]:${listenPort}`, true]
    ]
    const helper = new Helper()
    const lan = front([], rows.map(([addr]) => addr))
    await lan.attach(helper, { port: target.port, token: TOKEN, listenPort, fixed: false, addrs: ['127.0.0.1'] })
    helper.emit({ ev: 'front.browse', browse: 3, wait_ms: 200 })
    await until(() => helper.requests.some((r) => r.op === 'front.found'))
    expect(helper.requests.find((r) => r.op === 'front.found')!.fields.addrs).toEqual(
      rows.filter(([, kept]) => kept).map(([addr]) => addr)
    )
  })
})

describe('which found addresses are this computer', () => {
  // The same IPv6 address in two spellings: as an interface lists it and as an mDNS answer decodes it.
  const own = ownAddresses({
    eth0: [
      { address: '2001:0:0:1::7', family: 'IPv6', internal: false, netmask: '', mac: '', cidr: null, scopeid: 0 },
      { address: '192.168.1.9', family: 'IPv4', internal: false, netmask: '', mac: '', cidr: null }
    ]
  })
  it.each([
    ['[2001::1:0:0:0:7]:7443', true],
    ['[2001:0000:0000:0001:0000:0000:0000:0007]:7443', true],
    ['[2001::1:0:0:0:7]:7444', false],
    ['192.168.1.9:7443', true],
    ['192.168.1.10:7443', false]
  ])('%s on port 7443: %s', (addr, expected) => {
    expect(isOwn(addr, 7443, own)).toBe(expected)
  })
})

describe('reading hello.front', () => {
  it.each([
    ['a full front', { port: 5, token: TOKEN, listen_port: 6, addrs: ['0.0.0.0'] }, true],
    ['no token', { port: 5, listen_port: 6, addrs: [] }, false],
    ['a short token', { port: 5, token: 'ab', listen_port: 6, addrs: [] }, false],
    ['a bad port', { port: 70_000, token: TOKEN, listen_port: 6, addrs: [] }, false],
    ['no address list', { port: 5, token: TOKEN, listen_port: 6 }, false]
  ])('%s', (_name, value, ok) => {
    expect(readFront(value) !== undefined).toBe(ok)
  })

  it('drops what is not an IP address from the plan', () => {
    expect(
      readFront({ port: 5, token: TOKEN, listen_port: 6, addrs: ['0.0.0.0', 'evil host', 7] })
        ?.addrs
    ).toEqual(['0.0.0.0'])
  })
})

describe('socket addresses as the helper parses them', () => {
  it.each([
    ['192.168.1.5', 4000, '192.168.1.5:4000'],
    ['::ffff:192.168.1.5', 4000, '192.168.1.5:4000'],
    ['fe80::1%eth0', 4000, '[fe80::1]:4000'],
    ['2001:db8::1', 4000, '[2001:db8::1]:4000'],
    [undefined, 4000, undefined],
    ['192.168.1.5', 0, undefined]
  ])('%s port %s', (ip, port, out) => {
    expect(socketAddr(ip, port)).toBe(out)
  })
})
