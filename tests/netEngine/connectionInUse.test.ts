/**
 * A device that lost its network comes back on another way in seconds, while the connection it had stays open here until
 * it times out. With two of its connections open, everything here names, and calls go over, the one it opened last.
 */
import { afterAll, describe, expect, it } from 'vitest'
import type { NodeId } from '../../src/shared/net'
import { eventually as waitFor, type Computer } from './checks/harness'
import { computer, device, fabricOf, sleep } from './linkStateKit'

const TAILNET = 'tcp://100.90.1.2:47100'
const eventually = (check: () => void) => waitFor(check, 10_000)

describe('a device whose connections were all opened by the device', () => {
  const fabric = fabricOf()
  afterAll(() => fabric.close(), 60_000)

  /** `caller` opens one more connection to `owner`, over Tailscale; answers how to end it. */
  function comesBack(owner: Computer, caller: Computer): () => void {
    fabric.network.routes.set(owner.endpoint, [...fabric.network.routes.get(owner.endpoint)!, TAILNET])
    const before = new Set(fabric.network.conns)
    fabric.network.dial(caller.fake!, owner.endpoint, [TAILNET])
    const conn = [...fabric.network.conns].find((one) => !before.has(one))!
    return () => fabric.network.close(conn, 'path_lost')
  }

  const row = (on: Computer, node: NodeId) => {
    const { route, dialledThere, inbound } = device(on, node)!
    return { route, dialledThere, inbound: inbound?.route }
  }
  const over = (route: string) => ({ route, dialledThere: true, inbound: route })

  it('names the newest one, and the older one again once that closes', async () => {
    const owner = await computer(fabric, 'in-owner'),
      caller = await computer(fabric, 'in-caller')
    const { callerOnOwner: node } = await fabric.pair(owner, caller, { back: false })
    await eventually(() => expect(row(owner, node)).toEqual(over('lan')))
    const older = [...fabric.network.conns]
    const close = comesBack(owner, caller)
    await eventually(() => expect(row(owner, node)).toEqual(over('tailnet')))
    // The older one is open still, and the helper names the same one.
    expect(older.every((conn) => conn.up)).toBe(true)
    const { peers } = (await owner.engine.request('peers.list')) as { peers: Array<{ active: { in?: { way: string } } }> }
    expect(peers[0]!.active.in?.way).toBe('tailnet')
    close()
    await eventually(() => expect(row(owner, node)).toEqual(over('lan')))
  }, 60_000)

  it('calls it back over the newest one', async () => {
    const owner = await computer(fabric, 'both-owner'),
      caller = await computer(fabric, 'both-caller')
    // `owner` can't call `caller`: what it asks goes over the connection `caller` opened.
    fabric.network.outboundOnly.add(caller.endpoint)
    const { callerOnOwner: node } = await fabric.pair(owner, caller)
    await eventually(() => expect(row(owner, node)).toEqual(over('lan')))
    // What it reads of `caller` is loaded first, as it is long before a cable goes.
    await sleep(500)
    const close = comesBack(owner, caller)
    const sentOver = () => owner.mms.netEngine['started']!.sessions.client(node).connection.route
    await eventually(() => {
      expect(row(owner, node)).toEqual(over('tailnet'))
      expect(sentOver()).toMatchObject({ class: 'tailnet' })
    })
    close()
    await eventually(() => {
      expect(row(owner, node)).toEqual(over('lan'))
      expect(sentOver()).toMatchObject({ class: 'lan' })
      expect(owner.mms.netEngine.online(node)).toBe(true)
    })
  }, 60_000)
})
