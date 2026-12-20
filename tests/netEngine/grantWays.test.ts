/**
 * Which ways a device may use to reach this computer (its grant's ways), through the daemon and the fake helper: every
 * grant this app makes names its ways, the window reads them on the device, and a window's change of them goes to the
 * helper at the grant's current revision. A route the helper refuses for one device (`route_not_allowed`) never reads
 * as that computer refusing this one.
 *
 * Inputs: an invitation's grant (its one way); a pairback grant offering only the same network, one also sharing a
 * Tailscale address, and one from a computer with a relay of its own; a change of ways, one made while another change moved the revision, and an empty set; the
 * refusals a helper reports on a dial or a closed connection.
 */
import { afterAll, describe, expect, it } from 'vitest'
import { NetError } from '../../src/shared/net/errors'
import { isRefusal } from '../../src/mms/netEngine/pairing'
import { pairbackWays } from '../../src/mms/netEngine/routes'
import { Fabric, eventually, rowFor, type Computer } from './checks/harness'

let made = 0

/** A new computer on the fake network, answering on its own same-network address (and any others given). */
function computer(fabric: Fabric, name: string, ...others: string[]): Promise<Computer> {
  const identity = Buffer.from(`endpoint-${name}`).toString('hex')
  fabric.network.routes.set(identity, [`tcp://192.168.77.${++made}:47100`, ...others])
  fabric.network.ports.set(identity, 47100)
  return fabric.computer(name)
}

/** The ways `caller`'s grant on `host` has, as `host`'s helper lists them. */
async function listedWays(host: Computer, caller: Computer): Promise<{ grant: number; ways: string[]; revision: number }> {
  const answer = await host.engine.request('grants.list')
  const found = (answer.grants as Array<Record<string, any>>).find((one) => one.identity === caller.endpoint)
  if (!found) throw new Error(`${caller.name} holds no grant on ${host.name}`)
  return { grant: Number(found.grant), ways: found.ways, revision: found.revision }
}

/** What `on`'s window reads for `node`. */
const device = (on: Computer, node: string) => on.mms.netEngine.status().devices.find((item) => item.node === node)

describe('a grant names its ways', { timeout: 120_000 }, () => {
  const fabric = new Fabric()
  afterAll(() => fabric.close(), 60_000)

  it('an invitation lets its device in over its way, and the joiner lets the host in over what it offers', async () => {
    // The caller has a relay of its own, which its helper offers the owner (and the owner dials) apart from pairback.
    fabric.network.relays.set(Buffer.from('endpoint-gw-caller').toString('hex'), {
      available: true,
      relays: [{ id: 'ab'.repeat(32), endpoint: 'relay.example.net:443', state: 'registered', callers: 0 }],
      peers: new Map(),
      grants: new Map()
    })
    const owner = await computer(fabric, 'gw-owner'),
      caller = await computer(fabric, 'gw-caller', 'tcp://100.101.7.2:47100')
    const invite = await owner.dispatch('netEngine.invite', { way: 'tunnel' }, true)
    const answered = new Set<string>()
    const timer = setInterval(() => {
      for (const approval of owner.mms.netEngine.status().approvals)
        if (!answered.has(approval.request)) {
          answered.add(approval.request)
          void owner.dispatch('netEngine.approve', { request: approval.request, yes: true }, true).catch(() => undefined)
        }
    }, 25)
    try {
      // The caller also shares its Tailscale address in pairback.
      await caller.dispatch('netEngine.join', { ticket: invite.uri, share: ['tcp://100.101.7.2:47100'] }, true)
    } finally {
      clearInterval(timer)
    }
    await eventually(() => expect(rowFor(owner, caller)?.grant).toBeTruthy())
    await eventually(() => expect(rowFor(caller, owner)?.grant).toBeTruthy())
    // The owner's window reads the caller's ways off the helper's grant.
    expect((await listedWays(owner, caller)).ways).toEqual(['tunnel'])
    const callerOnOwner = rowFor(owner, caller)!.localId
    await eventually(() => expect(device(owner, callerOnOwner)?.inbound?.ways).toEqual(['tunnel']))
    // The caller's grant for the owner: the same network, which it finds by itself, the Tailscale route it offered, and
    // its relay, with the Direct QUIC punched through it.
    const added = fabric.network.grantRequests.filter((request) => request.host === caller.endpoint && request.op === 'grant.add')
    expect(added.map((request) => request.fields.ways)).toEqual([['lan', 'tailnet', 'quic', 'relay']])
    expect((await listedWays(caller, owner)).ways).toEqual(['lan', 'tailnet', 'quic', 'relay'])
  })

  it.each([
    ['only the same network', ['tcp://192.168.1.4:47100'], false, ['lan']],
    ['nothing offered: it still finds this computer nearby', [], false, ['lan']],
    ['a port forward and a tunnel', ['tcp://93.184.216.34:47100', 'wss://box.example/mousse-net/1'], false, ['lan', 'public', 'tunnel']],
    ['a relay this computer offers, which Direct QUIC needs', [], true, ['lan', 'quic', 'relay']]
  ])('a pairback grant from a computer offering %s lets the host in over those ways', (_row, routes, relay, ways) => {
    expect(pairbackWays(routes, relay)).toEqual(ways)
  })
})

describe("the owner changes a device's ways", { timeout: 120_000 }, () => {
  const fabric = new Fabric()
  afterAll(() => fabric.close(), 60_000)

  it('sends the set at the listed revision, and once more when another change moved it meanwhile', async () => {
    const owner = await computer(fabric, 'gw-set-owner'),
      caller = await computer(fabric, 'gw-set-caller')
    const { callerOnOwner } = await fabric.pair(owner, caller)
    const before = await listedWays(owner, caller)
    expect(before.ways).toEqual(['lan'])

    await owner.dispatch('netEngine.grant.setWays', { node: callerOnOwner, ways: ['relay', 'lan', 'quic'] }, true)
    const sent = () =>
      fabric.network.grantRequests.filter((request) => request.host === owner.endpoint && request.op === 'grant.set_ways')
    expect(sent().map((request) => request.fields)).toMatchObject([
      { grant: before.grant, expected_revision: before.revision, ways: ['lan', 'quic', 'relay'] }
    ])
    const after = await listedWays(owner, caller)
    expect(after.ways).toEqual(['lan', 'quic', 'relay'])
    // The window reads the new ways from the reply, with no wait for another read.
    expect(device(owner, callerOnOwner)?.inbound?.ways).toEqual(['lan', 'quic', 'relay'])

    // Another change lands between the read of the revision and the change: it is read again and sent once more.
    const release = owner.fake!.hold('grant.set_ways')
    const changing = owner.dispatch('netEngine.grant.setWays', { node: callerOnOwner, ways: ['relay'] }, true)
    await eventually(() => expect(owner.fake!.held('grant.set_ways')).toBe(1))
    const role = fabric.network.roleOf(after.grant)
    fabric.network.roles.set(String(after.grant), { role: role.role, revision: role.revision + 1 })
    release()
    await changing
    expect(sent().slice(1).map((request) => request.fields.expected_revision)).toEqual([after.revision, after.revision + 1])
    expect((await listedWays(owner, caller)).ways).toEqual(['relay'])
  })

  it('refuses an empty set before the helper hears of it', async () => {
    const owner = await computer(fabric, 'gw-empty-owner'),
      caller = await computer(fabric, 'gw-empty-caller')
    const { callerOnOwner } = await fabric.pair(owner, caller)
    const count = fabric.network.grantRequests.length
    await expect(owner.dispatch('netEngine.grant.setWays', { node: callerOnOwner, ways: [] }, true)).rejects.toThrow(/needs ways/)
    expect(fabric.network.grantRequests.length).toBe(count)
    expect((await listedWays(owner, caller)).ways).toEqual(['lan'])
  })
})

describe('a route refused for one device', { timeout: 120_000 }, () => {
  const fabric = new Fabric()
  afterAll(() => fabric.close(), 60_000)

  // `route_not_allowed`: the next route may work. The others: that computer refuses this one.
  it.each([
    ['route_not_allowed', false],
    ['not_authorized', true],
    ['grant_revoked', true],
    ['pairing_declined', true]
  ])('%s is a refusal of this computer: %s', (code, refused) => {
    expect(isRefusal(new NetError('forbidden', code, { details: { helper: code } }))).toBe(refused)
  })

  it.each([
    ['a dial', 'dial.failed', 'why'],
    ['a closed connection', 'conn.down', 'reason']
  ])("never reads as that computer refusing this one, on %s", async (_row, ev, field) => {
    const owner = await computer(fabric, `gw-route-owner-${ev}`),
      caller = await computer(fabric, `gw-route-caller-${ev}`)
    const { ownerOnCaller } = await fabric.pair(owner, caller)
    caller.fake!.emit({ ev, identity: owner.endpoint, [field]: 'route_not_allowed', retry_ms: 1000 })
    // Heard in order: once a certificate failure after it shows, the refused route was read too.
    caller.fake!.emit({
      ev: 'dial.failed',
      identity: owner.endpoint,
      why: 'peer_certificate',
      reason: 'outside its validity window',
      retry_ms: 1000
    })
    await eventually(() => expect(device(caller, ownerOnCaller)?.certificateWindow).toBe(true))
    expect(device(caller, ownerOnCaller)?.notAccepted).toBeUndefined()
    // The control: a refusal of this computer does mark it.
    caller.fake!.emit({ ev, identity: owner.endpoint, [field]: 'grant_revoked', retry_ms: 1000 })
    await eventually(() => expect(device(caller, ownerOnCaller)?.notAccepted).toBe(true))
  })
})
