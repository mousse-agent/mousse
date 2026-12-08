/**
 * The browser proxy of another computer (issue #2706): a tab that shows a thread of that computer sends its loopback
 * connections here, and each is carried in a loopback tunnel. Here a "tunnel" is a plain TCP connection to a server
 * that stands for the other computer's, on a port unlike the one the page names; a server on the named port stands
 * for this computer's own. Whatever reaches the second would be the fallback the proxy must never make.
 */
import { connect, createServer as createTcpServer, type Socket } from 'node:net'
import { createServer, request, type Server } from 'node:http'
import { duplexPair } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { TunnelError } from '../../src/mms/net/editor/tunnel'
import { LoopbackBrowserProxy, connectTarget, requestTarget } from '../../src/mms/netEngine/browserProxy'
import type { LoopbackClientTunnel, LoopbackTarget } from '../../src/mms/netEngine/loopback'
import type { TunnelFailure } from '../../src/shared/net/tunnel'

const closers: Array<() => unknown> = []
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close()
})

async function listen(server: Server | ReturnType<typeof createTcpServer>): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  closers.push(() => {
    ;(server as Server).closeAllConnections?.()
    return new Promise((resolve) => server.close(resolve))
  })
  return (server.address() as { port: number }).port
}

/** An HTTP server that says who it is, counts requests, and answers a WebSocket-style upgrade by echoing. */
async function namedServer(name: string, keepAliveMs = 200) {
  let requests = 0
  let connections = 0
  const server = createServer((req, res) => {
    requests++
    res.setHeader('X-Server', name)
    res.end(`${name} ${req.method} ${req.url} host=${req.headers.host} auth=${req.headers['proxy-authorization'] ?? ''}`)
  })
  server.on('connection', () => connections++)
  server.on('upgrade', (_req, socket: Socket) => {
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n')
    socket.on('data', (bytes) => socket.write(bytes))
    socket.on('error', () => {})
    socket.on('end', () => socket.destroy())
  })
  server.keepAliveTimeout = keepAliveMs
  const port = await listen(server)
  return { port, requests: () => requests, connections: () => connections }
}

interface Bed {
  proxy: LoopbackBrowserProxy
  /** What the proxy asked to open, in order. */
  opens: LoopbackTarget[]
  /** Set to make the next opens fail with that reason. */
  refuse?: TunnelFailure
}

/** A proxy whose tunnels all reach `farPort`, whatever port they name. */
async function proxyTo(farPort: number): Promise<Bed> {
  const bed = { opens: [] as LoopbackTarget[] } as Bed
  bed.proxy = await LoopbackBrowserProxy.start({
    computerName: () => 'Mac mini',
    open: async (target) => {
      bed.opens.push(target)
      if (bed.refuse) throw new TunnelError(bed.refuse)
      const socket = connect({ host: '127.0.0.1', port: farPort })
      await new Promise((resolve, reject) => socket.once('connect', resolve).once('error', reject))
      // The caller's end of a pair, as a loopback tunnel hands it over: a stream, not a socket.
      const [user, local] = duplexPair()
      local.pipe(socket)
      socket.pipe(local)
      socket.on('error', () => local.destroy())
      socket.on('close', () => local.destroy())
      local.on('close', () => socket.destroy())
      const tunnel: LoopbackClientTunnel = { stream: user, closed: new Promise(() => {}), close: () => user.destroy() }
      return tunnel
    }
  })
  closers.push(() => bed.proxy.close())
  return bed
}

const credentials = (bed: Bed, password = bed.proxy.access().password) =>
  `Basic ${Buffer.from(`${bed.proxy.access().username}:${password}`).toString('base64')}`

/** A plain request through the proxy, in the absolute form Chromium sends to an HTTP proxy. */
function viaProxy(bed: Bed, url: string, auth: string | undefined = credentials(bed)) {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = request({
      host: '127.0.0.1',
      port: bed.proxy.access().port,
      path: url,
      headers: { Host: new URL(url).host, ...(auth ? { 'Proxy-Authorization': auth } : {}) }
    })
    req.on('response', (res) => {
      let body = ''
      res.on('data', (chunk) => (body += chunk))
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }))
    })
    req.on('error', reject)
    req.end()
  })
}

/** A CONNECT through the proxy; resolves with its status line and the socket. */
function connectVia(bed: Bed, authority: string, auth: string | undefined = credentials(bed)) {
  return new Promise<{ status: string; socket: Socket }>((resolve, reject) => {
    const socket = connect({ host: '127.0.0.1', port: bed.proxy.access().port })
    socket.on('error', reject)
    socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n${auth ? `Proxy-Authorization: ${auth}\r\n` : ''}\r\n`)
    let head = ''
    const onData = (bytes: Buffer) => {
      head += bytes.toString('latin1')
      const end = head.indexOf('\r\n\r\n')
      if (end < 0) return
      socket.removeListener('data', onData)
      resolve({ status: head.slice(0, head.indexOf('\r\n')), socket })
    }
    socket.on('data', onData)
  })
}

let far: Awaited<ReturnType<typeof namedServer>>
let local: Awaited<ReturnType<typeof namedServer>>
beforeEach(async () => {
  far = await namedServer('owner')
  local = await namedServer('viewer')
})

describe('the browser proxy of another computer', () => {
  it('carries a plain request to the other computer, never to this computer\'s server on that port', async () => {
    const bed = await proxyTo(far.port)
    const answer = await viaProxy(bed, `http://localhost:${local.port}/src/main.ts?t=1`)
    expect(answer.status).toBe(200)
    // The owner's server answered, with the path in origin form, the page's Host, and no proxy credentials.
    expect(answer.body).toBe(`owner GET /src/main.ts?t=1 host=localhost:${local.port} auth=`)
    expect(bed.opens).toEqual([{ port: local.port }])
    expect(local.connections()).toBe(0)
  })

  it('keeps a tunnel for the next request to the same port, and lets it go a second before the server would', async () => {
    // The server keeps an idle connection 2.5 s and says so (`Keep-Alive: timeout=2`): the tunnel is kept 1 s.
    const kept = await namedServer('owner', 2_500)
    const bed = await proxyTo(kept.port)
    const pages: number[] = []
    for (const wait of [0, 50, 1_300]) {
      await new Promise((resolve) => setTimeout(resolve, wait))
      pages.push((await viaProxy(bed, `http://127.0.0.1:${local.port}/page`)).status)
    }
    expect(pages).toEqual([200, 200, 200])
    expect(kept.requests()).toBe(3)
    // One tunnel for the first two; the third found it let go, and opened another.
    expect(bed.opens).toHaveLength(2)
  })

  it('sends a request again on a new tunnel when a kept one closes under it', async () => {
    // A server that answers one request per connection, keeps it, and closes it on the next without an answer: the
    // moment a server ends an idle connection as a request arrives.
    let answered = 0
    let closedUnder = 0
    const racy = createTcpServer((socket) => {
      let requests = 0
      socket.on('error', () => {})
      socket.on('data', () => {
        if (++requests > 1) {
          closedUnder++
          return void socket.destroy()
        }
        answered++
        socket.write('HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: keep-alive\r\n\r\nok')
      })
    })
    const bed = await proxyTo(await listen(racy))
    const first = await viaProxy(bed, `http://localhost:${local.port}/a`)
    await new Promise((resolve) => setTimeout(resolve, 50))
    const second = await viaProxy(bed, `http://localhost:${local.port}/b`)
    expect([first.status, second.status]).toEqual([200, 200])
    expect(answered).toBe(2)
    // The kept tunnel was reused and closed under the second request, which went again on a new one.
    expect(closedUnder).toBe(1)
    expect(bed.opens).toHaveLength(2)
    expect(local.connections()).toBe(0)
  })

  it.each([
    ['no credentials', undefined],
    ['the wrong password', 'Basic ' + Buffer.from('mousse:guess').toString('base64')]
  ])('asks for its credentials and opens nothing with %s', async (_what, auth) => {
    const bed = await proxyTo(far.port)
    const answer = await viaProxy(bed, `http://localhost:${local.port}/`, auth ?? '')
    expect(answer.status).toBe(407)
    const connect = await connectVia(bed, `localhost:${local.port}`, auth ?? '')
    expect(connect.status).toBe('HTTP/1.1 407 Proxy Authentication Required')
    connect.socket.destroy()
    expect(bed.opens).toEqual([])
    expect(far.connections() + local.connections()).toBe(0)
  })

  it('refuses the credentials of an earlier start, even on the same port, and opens nothing', async () => {
    const first = await proxyTo(far.port)
    const stale = credentials(first)
    const port = first.proxy.access().port
    first.proxy.close()
    // The daemon restarted, and the port went to a proxy again (for this computer or another).
    const again = { opens: [] as LoopbackTarget[] } as Bed
    again.proxy = await LoopbackBrowserProxy.start({ port, computerName: () => 'Other', open: async (target) => { again.opens.push(target); throw new Error('not reached') } })
    closers.push(() => again.proxy.close())
    expect(again.proxy.access().port).toBe(port)
    expect((await viaProxy(again, `http://localhost:${local.port}/`, stale)).status).toBe(407)
    const tunnel = await connectVia(again, `localhost:${local.port}`, stale)
    expect(tunnel.status).toBe('HTTP/1.1 407 Proxy Authentication Required')
    tunnel.socket.destroy()
    expect(again.opens).toEqual([])
    expect(far.connections() + local.connections()).toBe(0)
  })

  it.each([
    ['unsupported', 'Mac mini needs a Mousse update'],
    ['no_server', 'Nothing is listening on localhost:'],
    ['terminal_off', 'does not let this computer open terminals there'],
    ['offline', 'Mac mini is offline']
  ] as const)('shows why when the tunnel is refused (%s), and never reaches this computer\'s server', async (reason, words) => {
    const bed = await proxyTo(far.port)
    bed.refuse = reason
    const answer = await viaProxy(bed, `http://localhost:${local.port}/`)
    expect(answer.status).toBe(502)
    expect(answer.body).toContain(words)
    const tunnel = await connectVia(bed, `localhost:${local.port}`)
    expect(tunnel.status).toBe('HTTP/1.1 502 Bad Gateway')
    tunnel.socket.destroy()
    expect(far.connections() + local.connections()).toBe(0)
  })

  it('carries a WebSocket (a CONNECT) to the other computer', async () => {
    const bed = await proxyTo(far.port)
    const { status, socket } = await connectVia(bed, `[::1]:${local.port}`)
    expect(status).toBe('HTTP/1.1 200 Connection Established')
    expect(bed.opens).toEqual([{ port: local.port, host: '::1' }])
    const echoed = await new Promise<string>((resolve) => {
      let text = ''
      socket.on('data', (bytes) => {
        text += bytes.toString()
        if (text.includes('ping')) resolve(text)
      })
      socket.write(`GET /hmr HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n`)
      setTimeout(() => socket.write('ping'), 50)
    })
    expect(echoed).toContain('101 Switching Protocols')
    socket.destroy()
    expect(local.connections()).toBe(0)
  })

  it('refuses any target that is not loopback, and opens nothing', async () => {
    const bed = await proxyTo(far.port)
    expect((await viaProxy(bed, 'http://example.com/')).status).toBe(403)
    const tunnel = await connectVia(bed, '192.168.1.2:443')
    expect(tunnel.status).toBe('HTTP/1.1 403 Forbidden')
    tunnel.socket.destroy()
    expect(bed.opens).toEqual([])
  })
})

describe('which targets the proxy carries', () => {
  it.each([
    ['localhost:5173', { port: 5173, label: 'localhost:5173' }],
    ['app.localhost:3000', { port: 3000, label: 'app.localhost:3000' }],
    ['LOCALHOST.:80', { port: 80, label: 'localhost:80' }],
    ['127.0.0.1:8080', { port: 8080, host: '127.0.0.1', label: '127.0.0.1:8080' }],
    ['[::1]:443', { port: 443, host: '::1', label: '[::1]:443' }],
    ['127.0.0.2:80', undefined],
    ['0.0.0.0:80', undefined],
    ['localhost.example.com:80', undefined],
    ['10.0.0.1:22', undefined],
    ['localhost:0', undefined],
    ['localhost:65536', undefined],
    ['localhost', undefined]
  ])('CONNECT %s', (authority, expected) => {
    expect(connectTarget(authority)).toEqual(expected)
  })

  it.each([
    ['http://localhost/', { port: 80, label: 'localhost:80', path: '/' }],
    ['http://localhost:5173/@vite/client', { port: 5173, label: 'localhost:5173', path: '/@vite/client' }],
    ['https://localhost:5173/', undefined],
    ['http://user:pass@localhost:5173/', undefined],
    ['/relative', undefined],
    ['http://example.com/', undefined]
  ])('a request for %s', (url, expected) => {
    expect(requestTarget(url)).toEqual(expected)
  })
})
