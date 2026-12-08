/**
 * Mousse's proxy for a bot's sandboxed commands with the network open (`startBotConnectProxy`, the port Claude Code's
 * sandbox names in `network.httpProxyPort`): real sockets on this computer. It tunnels CONNECT without reading what
 * goes through, forwards plain http, refuses what `allows` refuses, and reaches public unicast addresses only (never
 * this computer's own addresses or any block of IANA's special-purpose registries), whatever name leads there. The
 * local servers below are reached only because these tests let the proxy reach them
 * (`refuses`); the default refuses them.
 */
import { createServer as createHttpServer, request as httpRequest, type IncomingHttpHeaders, type Server as HttpServer } from 'node:http'
import { connect, createServer, type AddressInfo, type Server } from 'node:net'
import { existsSync, statSync } from 'node:fs'
import { networkInterfaces } from 'node:os'
import { dirname } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { refusedAddress, startBotConnectProxy, type BotConnectProxy } from '../../../src/mms/bots/sandbox/connectProxy'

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

/** Sends a CONNECT for `target` (to the proxy's port, or its Unix socket) and, once answered, `payload` through the tunnel: what came back. */
function tunnel(proxyAt: number | string, target: string, payload = 'ping'): Promise<{ status: string; echoed: string }> {
  return new Promise((resolve, reject) => {
    const socket = typeof proxyAt === 'number' ? connect(proxyAt, '127.0.0.1') : connect(proxyAt)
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
        if (host === 'printer.test') return ['192.168.1.20']
        return [host]
      }
    })
    for (const target of [`127.0.0.1:${echo.port}`, `localhost:${echo.port}`, `[::ffff:127.0.0.1]:${echo.port}`, 'metadata.test:80', 'mixed.test:443', '0.0.0.0:22', 'printer.test:631', '10.0.0.1:443', '[fd00::1]:443'])
      expect((await tunnel(proxy.port, target)).status, target).toBe('HTTP/1.1 403 Forbidden')
    expect((await viaProxy(proxy.port, `http://127.0.0.1:${server.port}/`)).status).toBe(403)
    expect((await viaProxy(proxy.port, 'http://metadata.test/latest/meta-data/')).status).toBe(403)
    expect(echo.connections()).toBe(0)
    expect(server.seen).toEqual([])
    expect(lookups).toEqual(expect.arrayContaining(['localhost', 'metadata.test', 'mixed.test']))
  })

  // A service listening on this computer's own network address (not loopback), as another device on the owner's
  // network would see it: the proxy, as it runs, never reaches it.
  const lan = Object.values(networkInterfaces()).flat().find((entry) => entry && !entry.internal && entry.family === 'IPv4')?.address
  it.skipIf(!lan)('never reaches a service on this computer\'s own network address', async () => {
    const seen: string[] = []
    const server: HttpServer = createHttpServer((req, res) => {
      seen.push(req.url ?? '')
      res.writeHead(200).end('reached')
    })
    await new Promise<void>((resolve) => server.listen(0, lan!, resolve))
    closers.push(() => new Promise((resolve) => { server.closeAllConnections(); server.close(() => resolve()) }))
    const port = (server.address() as AddressInfo).port
    const proxy = await proxyWith()
    expect((await tunnel(proxy.port, `${lan}:${port}`)).status).toBe('HTTP/1.1 403 Forbidden')
    expect((await viaProxy(proxy.port, `http://${lan}:${port}/`)).status).toBe(403)
    expect(seen).toEqual([])
  })

  // Linux and macOS: the runner binds the socket into a sandbox there; Windows has no such sandbox.
  it.runIf(process.platform !== 'win32')('answers on its Unix socket with the same rules, in a folder only this user opens, removed when it stops', async () => {
    const echo = await echoServer()
    const open = await proxyWith({ refuses: () => false, socket: true })
    expect(await tunnel(open.socket!, `127.0.0.1:${echo.port}`, 'through the socket')).toEqual({ status: 'HTTP/1.1 200 Connection Established', echoed: 'through the socket' })
    // Mousse's own rules: this computer's loopback is refused there as on the port.
    const strict = await startBotConnectProxy({ socket: true })
    expect((await tunnel(strict.socket!, `127.0.0.1:${echo.port}`)).status).toBe('HTTP/1.1 403 Forbidden')
    if (process.platform !== 'win32') expect(statSync(dirname(strict.socket!)).mode & 0o777).toBe(0o700)
    await strict.close()
    expect(existsSync(dirname(strict.socket!))).toBe(false)
    expect(echo.connections()).toBe(1)
  })

  it('a CONNECT that names no host and port is refused', async () => {
    const proxy = await proxyWith({ refuses: () => false })
    expect((await tunnel(proxy.port, 'example.com')).status).toBe('HTTP/1.1 400 Bad Request')
  })
})

describe('refusedAddress', () => {
  /** A computer whose one network card has `own`. */
  const card = (...own: string[]) => () => ({ eth0: own.map((address) => ({ address, family: address.includes(':') ? 'IPv6' as const : 'IPv4' as const, netmask: '', mac: '', internal: false, cidr: null })) })
  const none = card()
  // One address from every row of IANA's special-purpose registries (IPv4 and IPv6, as updated 2025-10-09), all refused,
  // the rows the registry marks globally reachable (anycast services, AS112, AMT, ORCHIDv2, DETs) included. The rows
  // that carry an IPv4 address (IPv4-mapped, NAT64 64:ff9b::/96, 6to4) are judged by that address, both ways.
  const rows: Array<[address: string, refused: boolean]> = [
    // IPv4 registry.
    ['0.1.2.3', true], // 0.0.0.0/8 "This network"
    ['0.0.0.0', true], // 0.0.0.0/32 "This host on this network"
    ['10.0.0.5', true], // 10.0.0.0/8 Private-Use
    ['100.64.0.1', true], ['100.127.255.254', true], // 100.64.0.0/10 Shared Address Space
    ['127.0.0.1', true], ['127.8.9.10', true], // 127.0.0.0/8 Loopback
    ['169.254.169.254', true], // 169.254.0.0/16 Link Local (cloud metadata)
    ['172.16.0.1', true], ['172.31.255.254', true], // 172.16.0.0/12 Private-Use
    ['192.0.0.100', true], // 192.0.0.0/24 IETF Protocol Assignments
    ['192.0.0.1', true], // 192.0.0.0/29 IPv4 Service Continuity Prefix
    ['192.0.0.8', true], // 192.0.0.8/32 IPv4 dummy address
    ['192.0.0.9', true], // 192.0.0.9/32 Port Control Protocol Anycast (globally reachable)
    ['192.0.0.10', true], // 192.0.0.10/32 TURN Anycast (globally reachable)
    ['192.0.0.170', true], ['192.0.0.171', true], // NAT64/DNS64 Discovery
    ['192.0.2.1', true], // 192.0.2.0/24 TEST-NET-1
    ['192.31.196.1', true], // 192.31.196.0/24 AS112-v4 (globally reachable)
    ['192.52.193.1', true], // 192.52.193.0/24 AMT (globally reachable)
    ['192.88.99.1', true], // 192.88.99.0/24 Deprecated 6to4 Relay Anycast
    ['192.88.99.2', true], // 192.88.99.2/32 6a44-relay anycast
    ['192.168.1.20', true], // 192.168.0.0/16 Private-Use
    ['192.175.48.1', true], // 192.175.48.0/24 Direct Delegation AS112 (globally reachable)
    ['198.18.0.1', true], ['198.19.255.254', true], // 198.18.0.0/15 Benchmarking
    ['198.51.100.1', true], // 198.51.100.0/24 TEST-NET-2
    ['203.0.113.1', true], // 203.0.113.0/24 TEST-NET-3
    ['240.0.0.1', true], // 240.0.0.0/4 Reserved
    ['255.255.255.255', true], // Limited Broadcast
    // IPv6 registry.
    ['::1', true], ['[::1]', true], // ::1/128 Loopback
    ['::', true], // ::/128 Unspecified
    ['::ffff:127.0.0.1', true], ['::ffff:7f00:1', true], ['::ffff:192.168.1.20', true], ['::ffff:a00:5', true], ['::ffff:140.82.112.3', false], // ::ffff:0:0/96 IPv4-mapped
    ['64:ff9b::10.0.0.5', true], ['64:ff9b::140.82.112.3', false], // 64:ff9b::/96 NAT64 (globally reachable)
    ['64:ff9b:1::808:808', true], // 64:ff9b:1::/48 local-use translation
    ['100::1', true], // 100::/64 Discard-Only
    ['100:0:0:1::1', true], // 100:0:0:1::/64 Dummy IPv6 Prefix
    ['2001:5::1', true], // 2001::/23 IETF Protocol Assignments
    ['2001:0:4136:e378:8000:63bf:3fff:fdd2', true], // 2001::/32 Teredo
    ['2001:1::1', true], // Port Control Protocol Anycast (globally reachable)
    ['2001:1::2', true], // TURN Anycast (globally reachable)
    ['2001:1::3', true], // DNS-SD Service Registration Protocol Anycast (globally reachable)
    ['2001:2::1', true], // 2001:2::/48 Benchmarking
    ['2001:3::1', true], // 2001:3::/32 AMT (globally reachable)
    ['2001:4:112::1', true], // 2001:4:112::/48 AS112-v6 (globally reachable)
    ['2001:10::1', true], // 2001:10::/28 Deprecated ORCHID
    ['2001:20::1', true], // 2001:20::/28 ORCHIDv2 (globally reachable)
    ['2001:30::1', true], // 2001:30::/28 Drone Remote ID DETs (globally reachable)
    ['2001:db8::1', true], // 2001:db8::/32 Documentation
    ['2002:c0a8:0114::1', true], ['2002:8c52:7003::1', false], // 2002::/16 6to4, by the IPv4 address it carries
    ['2620:4f:8000::1', true], // 2620:4f:8000::/48 Direct Delegation AS112 (globally reachable)
    ['3fff::1', true], ['3fff:fff:ffff::1', true], // 3fff::/20 Documentation
    ['5f00::1', true], // 5f00::/16 SRv6 SIDs
    ['fc00::1', true], ['fd00::1', true], // fc00::/7 Unique-Local
    ['fe80::1', true], ['fe80::1%eth0', true], // fe80::/10 Link-Local
    // Outside the registries: multicast, IPv6 outside global unicast (the deprecated ::a.b.c.d form included), not an address.
    ['224.0.0.251', true], ['239.255.255.250', true], ['ff02::1', true], ['4000::1', true], ['::127.0.0.1', true], ['::8.8.8.8', true], ['not an address', true],
    // The public internet, and the edges of the refused ranges.
    ['8.8.8.8', false], ['1.1.1.1', false], ['140.82.112.3', false], ['2606:4700:4700::1111', false], ['2606:50c0:8000::153', false],
    ['172.32.0.1', false], ['100.128.0.1', false], ['192.0.1.1', false], ['3fff:1000::1', false], ['2001:200::1', false], ['2620:4f:8001::1', false]
  ]
  for (const [address, refused] of rows) it(`${address}: ${refused ? 'refused' : 'reached'}`, () => expect(refusedAddress(address, none)).toBe(refused))

  it('refuses every address of this computer\'s own interfaces, a public one included, read at each check', () => {
    let own = card('93.184.216.34', '2606:2800:220:1:248:1893:25c8:1946')
    const interfaces = () => own()
    expect(refusedAddress('93.184.216.34', interfaces)).toBe(true)
    expect(refusedAddress('::ffff:93.184.216.34', interfaces)).toBe(true)
    expect(refusedAddress('2606:2800:220:1:248:1893:25c8:1946', interfaces)).toBe(true)
    expect(refusedAddress('2606:2800:0220:0001:0248:1893:25c8:1946', interfaces)).toBe(true)
    expect(refusedAddress('140.82.112.3', interfaces)).toBe(false)
    own = card()
    expect(refusedAddress('93.184.216.34', interfaces)).toBe(false)
  })
})
