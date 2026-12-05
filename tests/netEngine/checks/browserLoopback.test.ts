/**
 * A browser tab of a thread on another computer (issue #2706), between two real profiles over the engine: the window
 * asks this computer's daemon for the proxy of the owner (`netEngine.browserProxy`, local only), and a request for
 * `localhost:<port>` through it reaches the owner's server on that port, in a loopback tunnel the owner opened and
 * audited. The owner holds it to the terminal right: with "Terminal" off for the device, the page says so and the
 * server hears nothing.
 */
import { createServer, request, type Server } from 'node:http'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { NodeId } from '../../../src/shared/net'
import { NET_LOCAL_CAPABILITY } from '../../../src/shared/net/local'
import { dispatchMethod } from '../../../src/mms/protocol/handlers'
import { Fabric, type Computer } from './harness'

describe('a remote tab\'s localhost, between two computers', () => {
  const fabric = new Fabric()
  let owner: Computer
  let viewer: Computer
  let ownerOn: NodeId
  let viewerOnOwner: NodeId
  let server: Server
  let port: number
  let served: string[]
  beforeAll(async () => {
    owner = await fabric.computer('owner')
    viewer = await fabric.computer('viewer')
    const paired = await fabric.pair(owner, viewer)
    ownerOn = paired.ownerOnCaller
    viewerOnOwner = paired.callerOnOwner
    await fabric.connect(viewer, ownerOn)
    await owner.dispatch('bridge.policy', { node: viewerOnOwner, terminal: true }, true)
    served = []
    server = createServer((req, res) => {
      served.push(`${req.headers.host} ${req.url}`)
      res.end('dev server')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    port = (server.address() as { port: number }).port
  }, 120_000)
  afterAll(async () => {
    try {
      // Setup may have failed before the server existed.
      if (server) {
        server.closeAllConnections()
        await new Promise((resolve) => server.close(resolve))
      }
    } finally {
      await fabric.close()
    }
  }, 120_000)

  /** A page's request for `url`, as Chromium sends it to the proxy, with the credentials the window gives it. */
  async function load(url: string): Promise<{ status: number; body: string }> {
    const access = await viewer.dispatch('netEngine.browserProxy', { node: ownerOn }, true)
    const auth = `Basic ${Buffer.from(`${access.username}:${access.password}`).toString('base64')}`
    return new Promise((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port: access.port, path: url, agent: false, headers: { Host: new URL(url).host, 'Proxy-Authorization': auth } })
      req.on('response', (res) => {
        let body = ''
        res.on('data', (chunk) => (body += chunk))
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }))
      })
      req.on('error', reject)
      req.end()
    })
  }

  it('reaches the owner\'s server through a loopback tunnel the owner audits', async () => {
    const answer = await load(`http://localhost:${port}/src/main.ts`)
    expect(answer).toEqual({ status: 200, body: 'dev server' })
    expect(served).toEqual([`localhost:${port} /src/main.ts`])
    expect(owner.mms.net.runtime().audit.has(viewerOnOwner, 'browser.open')).toBe(true)
  }, 60_000)

  it('gives a proxy only to a Mousse window, never to the command line, which holds the local capability too', async () => {
    const asked = (clientType: 'gui' | 'cli') =>
      dispatchMethod(
        {
          mms: viewer.mms,
          connection: { id: `as-${clientType}`, clientType, capabilities: new Set([NET_LOCAL_CAPABILITY]), binding: { profileId: viewer.mms.profileId, epoch: 1 } },
          globalSequence: () => 0
        },
        'netEngine.browserProxy',
        { node: ownerOn }
      )
    await expect(asked('cli')).rejects.toMatchObject({ code: 'forbidden' })
    await expect(asked('gui')).resolves.toMatchObject({ port: expect.any(Number) })
  }, 60_000)

  it('gives a proxy only for a paired computer', async () => {
    await expect(viewer.dispatch('netEngine.browserProxy', { node: 'nod_0123456789abcdefghjkmnpqrs' }, true)).rejects.toBeTruthy()
  }, 60_000)

  it('says the owner does not allow it when "Terminal" is off for the device, and the server hears nothing', async () => {
    await owner.dispatch('bridge.policy', { node: viewerOnOwner, terminal: false }, true)
    const before = served.length
    // Another address of the same server, so no tunnel kept from before carries it.
    const answer = await load(`http://127.0.0.1:${port}/`)
    expect(answer.status).toBe(502)
    expect(answer.body).toContain('does not let this computer open terminals there')
    expect(served.length).toBe(before)
  }, 60_000)
})
