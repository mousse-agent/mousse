/**
 * One table over every way a link can be made and end: paired by hand, by the Mousse ID account, or both; removed here,
 * removed there, or not; blocked here or not; the other computer reachable or off meanwhile. Each case says what BOTH
 * computers list, that nothing brings a removed pairing back, that what the Mousse ID links stays linked until the
 * account ends it, and that pairing the two again always leaves one entry on each side that works in both directions.
 */
import { afterAll, describe, expect, it, vi } from 'vitest'
import type { NodeId } from '../../src/shared/net'
import { eventually as waitFor, rowFor, type Computer } from './checks/harness'
import type { EnginePeerStore } from '../../src/mms/netEngine/store'
import { computer, fabricOf, sleep, stored } from './linkStateKit'

vi.hoisted(() => {
  Object.assign(process.env, {
    MOUSSE_NET_ENGINE_PAIRING_RETRY_MS: '100',
    MOUSSE_NET_ENGINE_ROW_STUCK_MS: '2000',
    MOUSSE_NET_ENGINE_TELL_REMOVED_MS: '200'
  })
})

const eventually = (check: () => void | Promise<void>) => waitFor(check, 15_000)

type Made = 'by hand' | 'by Mousse ID' | 'by both'
type Ended = 'here' | 'there' | 'not'
interface Expected {
  /** What `here` and `there` list once both are on again: the device, or that the other one removed it, or nothing. */
  here: 'device' | 'removed_there' | 'nothing'
  there: 'device' | 'removed_there' | 'nothing'
  /** The access of `there` at `here` after pairing again by hand: what it had, or a new device's. */
  access: 'kept' | 'new'
  /** Whether its row at `here` is the same one after that. */
  row: 'same' | 'new'
}
/** Whether it is blocked and whether the other one was reachable never change what is listed. */
const BY_HAND: Record<Ended, Expected> = {
  here: { here: 'nothing', there: 'removed_there', access: 'new', row: 'new' },
  there: { here: 'removed_there', there: 'nothing', access: 'kept', row: 'same' },
  not: { here: 'device', there: 'device', access: 'kept', row: 'new' }
}
/** Remove is refused where only the Mousse ID links the two: nothing changes. */
const BY_ACCOUNT: Expected = BY_HAND.not
/** Remove ends what was paired by hand: the Mousse ID links the two on, and the access here is a new device's. */
const BY_BOTH: Record<Ended, Expected> = {
  here: { here: 'device', there: 'device', access: 'new', row: 'new' },
  there: { here: 'device', there: 'device', access: 'kept', row: 'new' },
  not: BY_HAND.not
}
const expected = (made: Made, ended: Ended): Expected =>
  made === 'by hand' ? BY_HAND[ended] : made === 'by Mousse ID' ? BY_ACCOUNT : BY_BOTH[ended]

const CASES = (['by hand', 'by Mousse ID', 'by both'] as Made[]).flatMap((made) =>
  (['here', 'there', 'not'] as Ended[]).flatMap((ended) =>
    [false, true].flatMap((blocked) =>
      [true, false].map((reachable) => ({
        made,
        ended,
        blocked,
        reachable,
        name: `paired ${made}, removed ${ended}${blocked ? ', blocked' : ''}, the other one ${reachable ? 'reachable' : 'off'}`
      }))
    )
  )
)

describe('every way a link is made and ends', () => {
  const fabric = fabricOf()
  fabric.network.features!.push('account-computers')
  fabric.network.strict = true
  afterAll(() => fabric.close(), 60_000)

  let grants = 9_500
  /** Both helpers let the other in on the Mousse ID account's list, and their services read it. */
  function account(...both: [Computer, Computer]): void {
    for (const [host, caller] of [both, [both[1], both[0]] as const]) {
      const grant = (grants += 1)
      // The helper keeps one grant for a device: the account's takes the place of its own, whose connections close.
      const own = fabric.network.grantsAt(host.endpoint).find((held) => held.caller === caller.endpoint)
      if (own) fabric.network.revoke(host.endpoint, own.grant)
      fabric.network.accountGrants.add(String(grant))
      fabric.network.computerBindings.set(String(grant), Buffer.from(caller.name).toString('hex').padEnd(64, 'a').slice(0, 64))
      fabric.network.grant(host.endpoint, caller.endpoint, grant, 'work')
    }
    listAgain(...both)
  }
  const listAgain = (...both: Computer[]) => both.forEach((on) => on.fake!.emit({ ev: 'account' }))
  const listed = (on: Computer) => {
    const { devices, ended } = on.mms.netEngine.status()
    if (devices.length + (ended?.length ?? 0) > 1) return `${devices.length} devices and ${ended?.length ?? 0} ended`
    return devices.length ? 'device' : (ended?.[0]?.why ?? 'nothing')
  }
  const policy = (on: Computer, node: NodeId) => on.mms.net.runtime().policy.saved(node)

  it('owes nothing to a computer that heard it was removed, also when this one restarts right then', async () => {
    const [here, there] = await Promise.all([computer(fabric, 'h-heard'), computer(fabric, 't-heard')])
    const { callerOnOwner: node } = await fabric.pair(here!, there!)
    const row = () => stored(here!, node)
    await fabric.away(there!)
    await here!.dispatch('netEngine.remove', { node }, true)
    expect(row()?.telling).toBeDefined()
    // The last step, the helper forgetting the device, does not come through before the restart.
    here!.fake!.hold('peer.forget')
    await fabric.back(there!)
    await eventually(() => expect(listed(there!)).toBe('removed_there'))
    await eventually(() => expect(here!.fake!.held('peer.forget')).toBe(1))
    expect(row()).toMatchObject({ forgetting: true })
    expect(row()?.telling).toBeUndefined()
    await fabric.restartEngine(here!)
    await eventually(() => expect(row()?.forgetting).toBeUndefined())
  }, 60_000)

  it('pairs again at once with a computer that gives no answer to the removal before', async () => {
    const [here, there] = await Promise.all([computer(fabric, 'h-silent'), computer(fabric, 't-silent')])
    await fabric.pair(there!, here!)
    const node = rowFor(here!, there!)!.localId
    await here!.dispatch('netEngine.remove', { node }, true)
    await eventually(() => expect(listed(there!)).toBe('removed_there'))
    // Its answer was lost. Its helper still lets this one in, and nothing answers a device it does not list: it does not
    // read who is let in until the two pair again.
    const reads = there!.fake!.hold('grants.list')
    const { started } = here!.mms.netEngine as unknown as { started: { peers: EnginePeerStore; pairing: { telling: Map<string, unknown> } } }
    await eventually(() => expect(started.peers.get(node)?.forgetting).toBeUndefined())
    // It was told over each open connection: the last of them is done too, or its answer would count for the next one.
    await eventually(() => expect(started.pairing.telling.size).toBe(0))
    started.peers.update(node, { telling: Date.now() })
    fabric.network.grant(there!.endpoint, here!.endpoint, (grants += 1), 'work')
    fabric.network.dial(here!.fake!, there!.endpoint)
    await eventually(() => expect(started.pairing.telling.size).toBe(1))
    await sleep(300)
    expect(started.pairing.telling.size).toBe(1)
    const from = Date.now()
    reads()
    await fabric.pair(there!, here!)
    expect(Date.now() - from).toBeLessThan(8_000)
    expect([listed(here!), listed(there!)]).toEqual(['device', 'device'])
  }, 60_000)

  it('keeps the pairing just made when a list of who is let in, asked for before it, comes in after it', async () => {
    const [here, there] = await Promise.all([computer(fabric, 'h-late'), computer(fabric, 't-late')])
    await fabric.pair(there!, here!)
    account(here!, there!)
    await eventually(() => expect([rowFor(here!, there!)?.accountGrant, rowFor(there!, here!)?.accountGrant]).toEqual([expect.anything(), expect.anything()]))
    // The list itself is in; what is asked for after it is not, and the two are paired again meanwhile.
    const release = there!.fake!.hold('account.devices')
    listAgain(there!)
    await eventually(() => expect(there!.fake!.held('account.devices')).toBe(1))
    const before = rowFor(there!, here!)!.grant
    await fabric.pair(there!, here!)
    const lets = () => String(fabric.network.grantsAt(there!.endpoint).find((item) => item.caller === here!.endpoint)?.grant)
    expect(lets()).not.toBe(before)
    release()
    await (there!.mms.netEngine as unknown as { started: { pairing: { projection: Promise<void> } } }).started.pairing.projection
    expect(rowFor(there!, here!)?.grant).toBe(lets())
    // So what that computer sends is taken in, also on a new connection.
    await fabric.restartHelper(here!)
    await eventually(() => expect([listed(here!), listed(there!)]).toEqual(['device', 'device']))
    await eventually(() => expect(here!.mms.netEngine.online(rowFor(here!, there!)!.localId)).toBe(true), 30_000)
  }, 60_000)

  for (const { name, made, ended, blocked, reachable } of CASES) it.concurrent(name, async () => {
    const id = `${made.slice(3, 9)}-${ended}-${blocked}-${reachable}`.replace(/ /g, '')
    const [here, there] = await Promise.all([computer(fabric, `h-${id}`), computer(fabric, `t-${id}`)])
    if (made !== 'by Mousse ID') await fabric.pair(there!, here!)
    if (made !== 'by hand') account(here!, there!)
    await eventually(() => {
      for (const [on, other] of [[here!, there!], [there!, here!]] as const) {
        const row = rowFor(on, other)
        expect(row?.state).toBe('connected')
        if (made === 'by Mousse ID') expect(row?.computerBinding).toBeTruthy()
        if (made === 'by both') expect(row?.accountGrant).toBeTruthy()
        expect(on.mms.netEngine.status().devices).toHaveLength(1)
      }
    })
    const node = rowFor(here!, there!)!.localId
    here!.mms.net.runtime().policy.set(node, { terminal: true, maxPermissionMode: 'full', blocked })

    // What ends it, with the other computer off or not. Then both are on.
    const [remover, other] = ended === 'here' ? [here!, there!] : [there!, here!]
    if (!reachable) await fabric.away(other)
    if (ended !== 'not') {
      const removal = remover.dispatch('netEngine.remove', { node: rowFor(remover, other)!.localId }, true)
      if (made === 'by Mousse ID') await expect(removal).rejects.toMatchObject({ details: { reason: 'managed_by_account' } })
      else await removal
      if (made === 'by hand') expect(remover.mms.netEngine.status().devices).toEqual([])
    }
    if (!reachable) await fabric.back(other)
    const want = expected(made, ended)
    const asExpected = () => {
      expect({ here: listed(here!), there: listed(there!) }).toEqual({ here: want.here, there: want.there })
    }
    await eventually(asExpected)
    if (ended === 'not') expect(policy(here!, node)).toMatchObject({ blocked, terminal: true })

    // The account that still lists both, and a restart, bring nothing back.
    listAgain(here!, there!)
    await Promise.all([fabric.restartEngine(here!), fabric.restartEngine(there!)])
    listAgain(here!, there!)
    await sleep(400)
    asExpected()

    // Pairing again leaves one entry on each side, not blocked, and it works in both directions.
    await fabric.pair(there!, here!)
    await eventually(async () => {
      for (const [on, to] of [[here!, there!], [there!, here!]] as const) {
        expect(listed(on)).toBe('device')
        const device = on.mms.netEngine.status().devices[0]!
        expect(device.direction).toBeUndefined()
        expect(policy(on, device.node as NodeId).blocked).toBe(false)
        await fabric.connect(on, rowFor(on, to)!.localId)
      }
    })
    // The account lets both in again on its own list: still that one entry, and no block of before comes back with it.
    if (made !== 'by hand') {
      account(here!, there!)
      await eventually(async () => {
        for (const [on, to] of [[here!, there!], [there!, here!]] as const) {
          expect(listed(on)).toBe('device')
          expect(rowFor(on, to)?.accountGrant).toBeTruthy()
          expect(policy(on, rowFor(on, to)!.localId).blocked).toBe(false)
          await fabric.connect(on, rowFor(on, to)!.localId)
        }
      })
    }
    const again = rowFor(here!, there!)!.localId
    expect(again === node).toBe(want.row === 'same')
    expect(policy(here!, again).terminal).toBe(want.access === 'kept')
    for (const [on, to] of [[here!, there!], [there!, here!]] as const)
      expect(await on.dispatch('projects.open', { node: rowFor(on, to)!.localId, path: fabric.folder() })).toBeTruthy()
  }, 60_000)
})
