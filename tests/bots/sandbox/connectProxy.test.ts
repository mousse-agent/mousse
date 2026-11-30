/**
 * Mousse's proxy for a bot's sandboxed commands with the network open (`startBotConnectProxy`, the port Claude Code's
 * sandbox names in `network.httpProxyPort`): real sockets on this computer. It tunnels CONNECT without reading what
 * goes through, forwards plain http, refuses what `allows` refuses, and never reaches this computer's own addresses,
 * whatever name leads there. The local servers below are reached only because these tests let the proxy reach them
 * (`refuses`); the default refuses them.
 */
import { createServer as createHttpServer, request as httpRequest, type IncomingHttpHeaders, type Server as HttpServer } from 'node:http'
import { connect, createServer, type AddressInfo, type Server } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { localAddress, startBotConnectProxy, type BotConnectProxy } from '../../../src/mms/bots/sandbox/connectProxy'

const closers: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close()
})

async function proxyWith(options: Parameters<typeof startBotConnectProxy>[0] = {}): Promise<BotConnectProxy> {
  const proxy = await startBotConnectProxy(options)
  closers.push(() => proxy.close())
  return proxy
}

/** A TCP server on 127.0.0.1 that sends back what it gets, and counts its connections. */
async function echoServer(): Promise<{ port: number; connections: () => number }> {
  let connections = 0
  const server: Server = createServer((socket) => {
    connections++
    socket.pipe(socket)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  closers.push(() => new Promise((resolve) => server.close(() => resolve())))
  return { port: (server.address() as AddressInfo).port, connections: () => connections }
}

/** An http server on 127.0.0.1 that answers with the path and keeps the headers it got. */
async function httpServer(): Promise<{ port: number; seen: IncomingHttpHeaders[] }> {
  const seen: IncomingHttpHeaders[] = []
  const server: HttpServer = createHttpServer((req, res) => {
    seen.push(req.headers)
    res.writeHead(200, { 'content-type': 'text/plain' }).end(`hello ${req.url}`)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  closers.push(() => new Promise((resolve) => { server.closeAllConnections(); server.close(() => resolve()) }))
  return { port: (server.address() as AddressInfo).port, seen }
}

/** Sends a CONNECT for `target` and, once answered, `payload` through the tunnel: what came back. */
function tunnel(proxyPort: number, target: string, payload = 'ping'): Promise<{ status: string; echoed: string }> {
  return new Promise((resolve, reject) => {
    const socket = connect(proxyPort, '127.0.0.1')
    let buffer = ''
    let status: string | undefined
    socket.setEncoding('utf8')
    socket.on('error', reject)
    socket.on('data', (chunk: string) => {
      buffer += chunk
      if (status === undefined) {
        const end = buffer.indexOf('\r\n\r\n')
        if (end < 0) return
        status = buffer.slice(0, buffer.indexOf('\r\n'))
        buffer = buffer.slice(end + 4)
        if (!status.includes(' 200 ')) return
        socket.write(payload)
      }
      if (buffer.length >= payload.length) {
        socket.end()
        resolve({ status, echoed: buffer })
      }
    })
    socket.on('close', () => resolve({ status: status ?? '', echoed: buffer }))
    socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`)
  })
}

/** A plain http GET of `url` through the proxy. */
function viaProxy(proxyPort: number, url: string, headers: Record<string, string> = {}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const request = httpRequest({ host: '127.0.0.1', port: proxyPort, method: 'GET', path: url, headers: { host: new URL(url).host, ...headers } }, (res) => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (chunk: string) => { body += chunk })
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }))
    })
    request.on('error', reject)
    request.end()
  })
}

describe('startBotConnectProxy', () => {
  it('tunnels a CONNECT to its target and back, without reading what goes through', async () => {
    const echo = await echoServer()
    const proxy = await proxyWith({ refuses: () => false })
    expect(await tunnel(proxy.port, `127.0.0.1:${echo.port}`, 'bytes a TLS client would send')).toEqual({ status: 'HTTP/1.1 200 Connection Established', echoed: 'bytes a TLS client would send' })
  })

  it('forwards a plain http request with its own Host header, and drops the proxy\'s own headers', async () => {
    const server = await httpServer()
    const proxy = await proxyWith({ refuses: () => false })
    const answer = await viaProxy(proxy.port, `http://127.0.0.1:${server.port}/zen?x=1`, { 'proxy-authorization': 'Basic c2VjcmV0', 'proxy-connection': 'keep-alive' })
    expect(answer).toEqual({ status: 200, body: 'hello /zen?x=1' })
    expect(server.seen[0]!.host).toBe(`127.0.0.1:${server.port}`)
    expect(server.seen[0]).not.toHaveProperty('proxy-authorization')
    expect(server.seen[0]).not.toHaveProperty('proxy-connection')
  })

  it('answers 403 to what `allows` refuses, and never connects', async () => {
    const echo = await echoServer()
    const server = await httpServer()
    const asked: Array<[string, number]> = []
    const proxy = await proxyWith({ refuses: () => false, allows: (host, port) => { asked.push([host, port]); return false } })
    expect((await tunnel(proxy.port, `127.0.0.1:${echo.port}`)).status).toBe('HTTP/1.1 403 Forbidden')
    expect((await viaProxy(proxy.port, `http://127.0.0.1:${server.port}/`)).status).toBe(403)
    expect(asked).toEqual([['127.0.0.1', echo.port], ['127.0.0.1', server.port]])
    expect(echo.connections()).toBe(0)
    expect(server.seen).toEqual([])
  })

  it('never reaches this computer\'s own addresses, by address or by a name that leads there', async () => {
    const echo = await echoServer()
    const server = await httpServer()
    const lookups: string[] = []
    const proxy = await proxyWith({
      lookup: async (host) => {
        lookups.push(host)
        if (host === 'metadata.test') return ['169.254.169.254']
        if (host === 'mixed.test') return ['93.184.216.34', '127.0.0.1']
        if (host === 'localhost') return ['::1', '127.0.0.1']
        return [host]
      }
    })
    for (const target of [`127.0.0.1:${echo.port}`, `localhost:${echo.port}`, `[::ffff:127.0.0.1]:${echo.port}`, 'metadata.test:80', 'mixed.test:443', '0.0.0.0:22'])
      expect((await tunnel(proxy.port, target)).status, target).toBe('HTTP/1.1 403 Forbidden')
    expect((await viaProxy(proxy.port, `http://127.0.0.1:${server.port}/`)).status).toBe(403)
    expect((await viaProxy(proxy.port, 'http://metadata.test/latest/meta-data/')).status).toBe(403)
    expect(echo.connections()).toBe(0)
    expect(server.seen).toEqual([])
    expect(lookups).toEqual(expect.arrayContaining(['localhost', 'metadata.test', 'mixed.test']))
  })

  it('a CONNECT that names no host and port is refused', async () => {
    const proxy = await proxyWith({ refuses: () => false })
    expect((await tunnel(proxy.port, 'example.com')).status).toBe('HTTP/1.1 400 Bad Request')
  })
})

describe('localAddress', () => {
  const rows: Array<[string, boolean]> = [
    ['127.0.0.1', true], ['127.8.9.10', true], ['0.0.0.0', true], ['169.254.169.254', true],
    ['::1', true], ['::', true], ['fe80::1', true], ['[::1]', true], ['::ffff:127.0.0.1', true], ['::ffff:7f00:1', true], ['::127.0.0.1', true], ['fe80::1%eth0', true],
    ['not an address', true],
    ['140.82.112.3', false], ['192.168.1.20', false], ['10.0.0.5', false], ['2606:50c0:8000::153', false], ['::ffff:140.82.112.3', false], ['fd00::1', false]
  ]
  for (const [address, local] of rows) it(`${address}: ${local ? 'local' : 'not local'}`, () => expect(localAddress(address)).toBe(local))
})
