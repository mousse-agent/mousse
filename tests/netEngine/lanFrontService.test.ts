/**
 * The service opens the LAN-facing sockets of the helper it runs (`hello.front`), reports them (`front.bound`) and
 * passes their connections to the helper's loopback front listener; a helper restart closes them with the old helper
 * and the new one gets its own. Loopback stands in for a LAN address, so nothing listens beyond this computer.
 */
import { once } from 'node:events'
import { connect, createServer, type AddressInfo, type Server } from 'node:net'
import { afterAll, describe, expect, it } from 'vitest'
import { eventually, Fabric, REAL_HELPER } from './checks/harness'

const TOKEN = 'cd'.repeat(32)

async function listening(server: Server): Promise<number> {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return (server.address() as AddressInfo).port
}

describe.skipIf(REAL_HELPER)('the LAN front in the service', () => {
  const fabric = new Fabric()
  fabric.network.minor = 2
  fabric.network.features.push('front')
  const headers: string[] = []
  const target = createServer((socket) => {
    socket.once('data', (chunk: Buffer) => {
      headers.push(chunk.toString('ascii').split('\n')[0]!)
      socket.end()
    })
    socket.on('error', () => undefined)
  })
  afterAll(async () => {
    target.close()
    await fabric.close()
  }, 60_000)

  it('listens where the helper’s plan says, reports it, and passes each connection on with its peer', async () => {
    const helperPort = await listening(target)
    const probe = createServer()
    const listenPort = await listening(probe)
    await new Promise((done) => probe.close(done))
    const identity = Buffer.from('endpoint-b').toString('hex')
    fabric.network.fronts.set(identity, {
      port: helperPort,
      token: TOKEN,
      listen_port: listenPort,
      addrs: ['127.0.0.1']
    })

    const b = await fabric.computer('b')
    await eventually(() =>
      expect(b.fake!.requests.filter((r) => r.op === 'front.bound').at(-1)).toMatchObject({
        bound: ['127.0.0.1'],
        unbound: []
      })
    )
    const client = connect(listenPort, '127.0.0.1')
    await once(client, 'connect')
    const from = client.localPort
    client.write('x')
    await once(client, 'close')
    expect(headers.at(-1)).toBe(
      `MOUSSE-FRONT/1 ${TOKEN} 127.0.0.1 127.0.0.1:${from} 127.0.0.1:${listenPort}`
    )

    // A restart closes the sockets with the old helper; the new helper's hello opens them again.
    const before = b.fake!
    await fabric.restartHelper(b)
    await eventually(() => {
      expect(b.fake).not.toBe(before)
      expect(b.fake!.requests.some((r) => r.op === 'front.bound')).toBe(true)
    })
    const again = connect(listenPort, '127.0.0.1')
    await once(again, 'connect')
    again.destroy()
  })
})
