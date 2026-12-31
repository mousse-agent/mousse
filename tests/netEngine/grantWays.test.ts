/**
 * Which ways a device may use to reach this computer (its grant's ways), through the daemon and the fake helper: a
 * paired device may come in by every way, whichever it was paired over, the window reads them on the device, and a
 * change of them goes to the helper at the grant's current revision. A route the helper refuses for one device
 * (`route_not_allowed`) never reads as that computer refusing this one.
 */
import { afterAll, describe, expect, it } from 'vitest'
import { NetError } from '../../src/shared/net/errors'
import { isRefusal } from '../../src/mms/netEngine/pairing'
import { GRANT_WAYS } from '../../src/shared/netEngine/local'
import { Fabric, approveAll, eventually, rowFor, type Computer } from './checks/harness'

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

describe('the ways a paired device may come in by', { timeout: 120_000 }, () => {
  const fabric = new Fabric()
  afterAll(() => fabric.close(), 60_000)

  it('opens every way to both computers, whichever one they were paired over', async () => {
    const owner = await computer(fabric, 'gw-owner'),
      caller = await computer(fabric, 'gw-caller')
    const invite = await owner.dispatch('netEngine.invite', { way: 'tunnel' }, true)
    const stop = approveAll(owner)
    try {
      await caller.dispatch('netEngine.join', { ticket: invite.uri, access: { level: 'full' } }, true)
    } finally {
      stop()
    }
    const every = [...GRANT_WAYS]
    await eventually(async () => {
      expect((await listedWays(owner, caller)).ways).toEqual(every)
      expect((await listedWays(caller, owner)).ways).toEqual(every)
      expect(device(owner, rowFor(owner, caller)!.localId)?.inbound?.ways).toEqual(every)
      expect(device(caller, rowFor(caller, owner)!.localId)?.inbound?.ways).toEqual(every)
    })
    // The computer that joined grants every way at once: nothing is let in over fewer first.
    const added = fabric.network.grantRequests.filter((request) => request.host === caller.endpoint && request.op === 'grant.add')
    expect(added.map((request) => request.fields.ways)).toEqual([every])
  })

  it('sends a change at the listed revision, and once more when another change moved it meanwhile', async () => {
    const owner = await computer(fabric, 'gw-set-owner'),
      caller = await computer(fabric, 'gw-set-caller')
    const { callerOnOwner } = await fabric.pair(owner, caller)
    const without = (off: string) => GRANT_WAYS.filter((way) => way !== off)
    await eventually(async () => expect((await listedWays(owner, caller)).ways).toEqual([...GRANT_WAYS]))
    const before = await listedWays(owner, caller)
    const sent = () =>
      fabric.network.grantRequests.filter((request) => request.host === owner.endpoint && request.op === 'grant.set_ways')
    const count = sent().length

    const release = owner.fake!.hold('grant.set_ways')
    const changing = owner.dispatch('netEngine.way.set', { node: callerOnOwner, way: 'tunnel', on: false }, true)
    await eventually(() => expect(owner.fake!.held('grant.set_ways')).toBe(1))
    const role = fabric.network.roleOf(before.grant)
    fabric.network.roles.set(String(before.grant), { role: role.role, revision: role.revision + 1 })
    release()
    await changing
    expect(sent().slice(count).map((request) => request.fields)).toMatchObject([
      { grant: before.grant, expected_revision: before.revision, ways: without('tunnel') },
      { grant: before.grant, expected_revision: before.revision + 1, ways: without('tunnel') }
    ])
    expect((await listedWays(owner, caller)).ways).toEqual(without('tunnel'))
    // The window reads the new ways from the reply, with no wait for another read.
    expect(device(owner, callerOnOwner)?.inbound?.ways).toEqual(without('tunnel'))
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
    ['pairing_declined', true],
    // A computer that is off, or a line that dropped.
    ['timeout', false],
    ['connection_dropped', false]
  ])('%s is a refusal of this computer: %s', (code, refused) => {
    expect(isRefusal(new NetError('forbidden', code, { details: { helper: code } }))).toBe(refused)
    // A dial's answer names it in `why`, under the one code every failed dial has.
    expect(isRefusal(new NetError('internal', code, { details: { helper: 'unreachable', why: code } }))).toBe(refused)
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
    // The control: a dial that is refused does mark it.
    for (const { grant } of fabric.network.grantsAt(owner.endpoint)) fabric.network.revoke(owner.endpoint, grant)
    caller.fake!.emit({ ev: 'dial.failed', identity: owner.endpoint, why: 'not_authorized', retry_ms: null })
    await eventually(() => expect(device(caller, ownerOnCaller)?.notAccepted).toBe(true))
  })
})
