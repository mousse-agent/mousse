/**
 * Remove and Stop: written down before the helper is asked, for every pairing with the device, and finished by
 * themselves after a failure or a stop at any point.
 */
import { afterAll, describe, expect, it, vi } from 'vitest'
import { eventually } from './checks/harness'
import { computer, crashOnce, device, fabricOf, stored } from './linkStateKit'

vi.hoisted(() => {
  Object.assign(process.env, {
    MOUSSE_NET_ENGINE_PAIRING_RETRY_MS: '150',
    MOUSSE_NET_ENGINE_ROW_STUCK_MS: '300'
  })
})

describe('Remove and Stop finish whatever happens', () => {
  const fabric = fabricOf()
  // As the helper: a device let in again gets a new grant, never the old one.
  fabric.network.strict = true
  afterAll(() => fabric.close(), 60_000)

  it('retries a Remove the helper could not save, with nothing pressed again', async () => {
    const owner = await computer(fabric, 'retry-owner'),
      caller = await computer(fabric, 'retry-caller')
    const { callerOnOwner } = await fabric.pair(owner, caller)
    owner.fake!.refuse('peer.unpair', 'store_failed')
    await owner.dispatch('netEngine.remove', { node: callerOnOwner }, true).catch(() => undefined)
    await eventually(() => {
      expect(owner.mms.netEngine.status().devices).toHaveLength(0)
      expect(fabric.network.holds(owner.endpoint, caller.endpoint)).toBe(false)
      expect(fabric.network.peersOf(owner.endpoint)).not.toContain(caller.endpoint)
    })
  }, 60_000)

  it('retries a Remove whose first try got no answer', async () => {
    const owner = await computer(fabric, 'forget-owner'),
      caller = await computer(fabric, 'forget-caller')
    const { callerOnOwner } = await fabric.pair(owner, caller)
    const lose = owner.fake!.hold('peer.unpair')
    const removed = owner.dispatch('netEngine.remove', { node: callerOnOwner }, true).catch(() => undefined)
    await eventually(() => expect(owner.fake!.held('peer.unpair')).toBe(1))
    expect(stored(owner, callerOnOwner)?.state).toBe('removing')
    await fabric.restartHelper(owner)
    lose()
    await removed
    await eventually(() => {
      expect(owner.mms.netEngine.status().devices).toHaveLength(0)
      expect(fabric.network.peersOf(owner.endpoint)).not.toContain(caller.endpoint)
    })
  }, 60_000)

  for (const step of ['removing', 'unpaired'] as const)
    it(`finishes a Remove that stopped at ${step}`, async () => {
      const owner = await computer(fabric, `crash-${step}-owner`),
        caller = await computer(fabric, `crash-${step}-caller`)
      const { callerOnOwner } = await fabric.pair(owner, caller)
      const hit = crashOnce(owner, step)
      await owner.dispatch('netEngine.remove', { node: callerOnOwner }, true).catch(() => undefined)
      expect(hit()).toBe(true)
      expect(stored(owner, callerOnOwner)?.state).toBe('removing')
      await fabric.restartEngine(owner)
      await eventually(() => {
        expect(owner.mms.netEngine.status().devices).toHaveLength(0)
        expect(fabric.network.holds(owner.endpoint, caller.endpoint)).toBe(false)
        expect(fabric.network.peersOf(owner.endpoint)).not.toContain(caller.endpoint)
      })
    }, 60_000)

  it('stops using a device at once, and forgets it at the next start when it stopped before that', async () => {
    const owner = await computer(fabric, 'stop-owner'),
      caller = await computer(fabric, 'stop-caller')
    const { callerOnOwner } = await fabric.pair(owner, caller)
    const hit = crashOnce(owner, 'forgetting')
    await owner.dispatch('netEngine.remove', { node: callerOnOwner, direction: 'out' }, true).catch(() => undefined)
    expect(hit()).toBe(true)
    expect(device(owner, callerOnOwner)).toMatchObject({ direction: 'in', outEnded: 'here' })
    expect(fabric.network.peersOf(owner.endpoint)).toContain(caller.endpoint)
    await fabric.restartEngine(owner)
    await eventually(() => expect(fabric.network.peersOf(owner.endpoint)).not.toContain(caller.endpoint))
    expect(device(owner, callerOnOwner)).toMatchObject({ direction: 'in', outEnded: 'here' })
  }, 60_000)

  it('retries each stopped direction on its own when the helper fails', async () => {
    const owner = await computer(fabric, 'ends-owner'),
      caller = await computer(fabric, 'ends-caller')
    const { callerOnOwner, ownerOnCaller } = await fabric.pair(owner, caller)
    owner.fake!.refuse('peer.forget', 'store_failed')
    await owner.dispatch('netEngine.remove', { node: callerOnOwner, direction: 'out' }, true).catch(() => undefined)
    expect(device(owner, callerOnOwner)).toMatchObject({ direction: 'in', outEnded: 'here' })
    await eventually(() => expect(fabric.network.peersOf(owner.endpoint)).not.toContain(caller.endpoint))
    caller.fake!.refuse('peer.forget', 'store_failed')
    // The other computer's own access: revoking it fails once, and it is refused from the start all the same.
    const third = await computer(fabric, 'ends-third')
    const pair = await fabric.pair(owner, third)
    owner.fake!.refuse('grant.revoke_local', 'journal_failed')
    await owner.dispatch('netEngine.remove', { node: pair.callerOnOwner, direction: 'in' }, true).catch(() => undefined)
    expect(device(owner, pair.callerOnOwner)?.direction).toBe('out')
    await eventually(() => expect(fabric.network.holds(owner.endpoint, third.endpoint)).toBe(false))
    expect(ownerOnCaller).toBeDefined()
  }, 60_000)

  it('takes every row of the device', async () => {
    const owner = await computer(fabric, 'rows-owner'),
      caller = await computer(fabric, 'rows-caller')
    const { callerOnOwner } = await fabric.pair(owner, caller)
    const row = stored(owner, callerOnOwner)!
    const base = { endpoint: row.endpoint, fingerprint: row.fingerprint, name: row.name }
    const second = owner.mms.netEngine.pair({ ...base, grant: '', state: 'connected', ways: 'out' })
    const old = owner.mms.netEngine.pair({ ...base, grant: '', state: 'key_replaced' })
    await owner.dispatch('netEngine.remove', { node: callerOnOwner }, true)
    await eventually(() => expect(owner.mms.netEngine.status().devices).toHaveLength(0))
    for (const node of [second.localId, old.localId]) expect(['removed', undefined]).toContain(stored(owner, node)?.state)
    await fabric.restartEngine(owner)
    expect(owner.mms.netEngine.status().devices).toHaveLength(0)
  }, 60_000)

  it('clears a pairing made with the lost key once the device is paired again, so its Remove leaves nothing', async () => {
    const owner = await computer(fabric, 'old-owner'),
      caller = await computer(fabric, 'old-caller')
    const old = owner.mms.netEngine.pair({
      endpoint: caller.endpoint,
      fingerprint: 'old',
      name: 'old',
      grant: '',
      state: 'key_replaced'
    })
    expect(device(owner, old.localId)?.keyReplaced).toBe(true)
    const { callerOnOwner } = await fabric.pair(owner, caller)
    await eventually(() => expect(['removed', undefined]).toContain(stored(owner, old.localId)?.state))
    await owner.dispatch('netEngine.remove', { node: callerOnOwner }, true)
    expect(owner.mms.netEngine.status().devices).toHaveLength(0)
  }, 60_000)

  it('paired again before it heard of a Remove, keeps the new pairing and stays connected', async () => {
    const owner = await computer(fabric, 'since-owner'),
      caller = await computer(fabric, 'since-caller')
    const { ownerOnCaller } = await fabric.pair(owner, caller)
    fabric.network.unheard.add(caller.endpoint)
    fabric.decide = (row) => (row.from === owner.endpoint && row.header.t === 'access.state' ? 'drop' : undefined)
    await owner.dispatch('netEngine.remove', { node: owner.mms.netEngine.status().devices[0]!.node }, true)
    const again = await fabric.pair(owner, caller, { back: false })
    fabric.decide = undefined
    fabric.network.unheard.delete(caller.endpoint)
    expect(again.ownerOnCaller).not.toBe(ownerOnCaller)
    await eventually(() => expect(['removed', undefined]).toContain(stored(caller, ownerOnCaller)?.state))
    // The old pairing let that computer in here; the new one doesn't.
    expect(fabric.network.holds(caller.endpoint, owner.endpoint)).toBe(false)
    expect(caller.mms.netEngine.online(again.ownerOnCaller)).toBe(true)
    expect(device(owner, again.callerOnOwner)?.state).toBe('connected')
    expect(caller.mms.netEngine.status().ended ?? []).toEqual([])
  }, 60_000)

  it('settles two Removes that cross, with nothing left to tell and no notice on either side', async () => {
    const owner = await computer(fabric, 'cross-owner'),
      caller = await computer(fabric, 'cross-caller')
    const { callerOnOwner, ownerOnCaller } = await fabric.pair(owner, caller)
    for (const on of [owner, caller]) fabric.network.unheard.add(on.endpoint)
    fabric.decide = (row) => (row.header.t === 'access.state' ? 'drop' : undefined)
    await owner.dispatch('netEngine.remove', { node: callerOnOwner }, true)
    await caller.dispatch('netEngine.remove', { node: ownerOnCaller }, true)
    fabric.decide = undefined
    for (const on of [owner, caller]) fabric.network.unheard.delete(on.endpoint)
    fabric.network.tell(owner.endpoint, caller.endpoint)
    for (const on of [owner, caller]) {
      expect(fabric.network.ended.get(on.endpoint)?.size ?? 0).toBe(0)
      expect(on.mms.netEngine.status().devices).toEqual([])
      expect(on.mms.netEngine.status().ended ?? []).toEqual([])
    }
    await fabric.pair(owner, caller)
    for (const on of [owner, caller]) expect(on.mms.netEngine.status().devices).toHaveLength(1)
  }, 60_000)
})
