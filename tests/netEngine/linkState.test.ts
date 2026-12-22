/**
 * A paired device is in one clear state on both computers: each side hears how the other one ended a direction or the
 * whole pairing, keeps it across restarts, and nothing it hears ever grants anything.
 */
import { afterAll, describe, expect, it, vi } from 'vitest'
import { linkState } from '../../src/shared/netEngine/deviceState'
import { type Fabric, eventually, type Computer } from './checks/harness'
import { computer, device, fabricOf, sleep, stored } from './linkStateKit'

vi.hoisted(() => {
  Object.assign(process.env, {
    MOUSSE_NET_ENGINE_PAIRING_RETRY_MS: '150',
    MOUSSE_NET_ENGINE_ROW_STUCK_MS: '300'
  })
})

/** `caller` uses `owner` and does not let it in. */
async function oneWay(fabric: Fabric, owner: Computer, caller: Computer) {
  const { callerOnOwner, ownerOnCaller } = await fabric.pair(owner, caller, { back: false })
  await fabric.connect(caller, ownerOnCaller)
  return { callerOnOwner, ownerOnCaller }
}

describe('both sides know how a pairing ended', () => {
  const fabric = fabricOf()
  afterAll(() => fabric.close(), 60_000)

  it('keeps "it removed this computer" across a restart while that computer is away', async () => {
    const owner = await computer(fabric, 'kept-owner'),
      caller = await computer(fabric, 'kept-caller')
    const { callerOnOwner, ownerOnCaller } = await fabric.pair(owner, caller)
    await owner.dispatch('netEngine.remove', { node: callerOnOwner }, true)
    await eventually(() => expect(device(caller, ownerOnCaller)?.notAccepted).toBe(true))
    await fabric.away(owner)
    await fabric.restartEngine(caller)
    expect(device(caller, ownerOnCaller)?.notAccepted).toBe(true)
    expect(linkState(device(caller, ownerOnCaller)!)).toEqual({ kind: 'pair_again', why: 'removed_there' })
  }, 60_000)

  it('clears it once paired again, with one row left', async () => {
    const owner = await computer(fabric, 'again-owner'),
      caller = await computer(fabric, 'again-caller')
    const first = await fabric.pair(owner, caller)
    await owner.dispatch('netEngine.remove', { node: first.callerOnOwner }, true)
    await eventually(() => expect(device(caller, first.ownerOnCaller)?.notAccepted).toBe(true))
    const again = await fabric.pair(owner, caller)
    expect(device(caller, again.ownerOnCaller)).toMatchObject({ state: 'connected' })
    expect(device(caller, again.ownerOnCaller)?.notAccepted).toBeUndefined()
    expect(caller.mms.netEngine.status().devices).toHaveLength(1)
    expect(owner.mms.netEngine.status().devices).toHaveLength(1)
  }, 60_000)

  it('drops the direction the other computer ended, and says who ended it on each side', async () => {
    const owner = await computer(fabric, 'in-owner'),
      caller = await computer(fabric, 'in-caller')
    const { callerOnOwner, ownerOnCaller } = await fabric.pair(owner, caller)
    // The owner stops letting the caller in, and still uses it.
    await owner.dispatch('netEngine.remove', { node: callerOnOwner, direction: 'in' }, true)
    await eventually(() => expect(device(caller, ownerOnCaller)).toMatchObject({ direction: 'in', outEnded: 'there' }))
    await fabric.connect(owner, callerOnOwner)
    await eventually(() => {
      expect(linkState(device(caller, ownerOnCaller)!).kind).toBe('connected')
      expect(linkState(device(owner, callerOnOwner)!).kind).toBe('connected')
    })
    expect(device(caller, ownerOnCaller)?.notAccepted).toBeUndefined()
    // Its helper no longer holds a peer it would dial.
    await eventually(() => expect(fabric.network.peersOf(caller.endpoint)).not.toContain(owner.endpoint))
    await fabric.restartEngine(caller)
    expect(device(caller, ownerOnCaller)).toMatchObject({ direction: 'in', outEnded: 'there' })
  }, 60_000)

  it('reads a device that stopped using this computer as healthy, and says so', async () => {
    const owner = await computer(fabric, 'out-owner'),
      caller = await computer(fabric, 'out-caller')
    const { callerOnOwner, ownerOnCaller } = await fabric.pair(owner, caller)
    await owner.dispatch('netEngine.remove', { node: callerOnOwner, direction: 'out' }, true)
    await eventually(() => expect(device(caller, ownerOnCaller)?.inUnused).toBe(true))
    expect(device(owner, callerOnOwner)).toMatchObject({ direction: 'in', outEnded: 'here' })
    // Its access here is kept, and the missing connection is nothing wrong, however long it lasts.
    expect(stored(caller, ownerOnCaller)?.grant).not.toBe('')
    await sleep(600)
    expect(device(caller, ownerOnCaller)?.unreachable).toBeUndefined()
    expect(linkState(device(caller, ownerOnCaller)!).kind).toBe('connected')
    await fabric.restartEngine(caller)
    expect(device(caller, ownerOnCaller)?.inUnused).toBe(true)
  }, 60_000)

  it('drops "not using it" once the other computer uses this one again', async () => {
    const owner = await computer(fabric, 'reuse-owner'),
      caller = await computer(fabric, 'reuse-caller')
    const { callerOnOwner, ownerOnCaller } = await fabric.pair(owner, caller)
    await owner.dispatch('netEngine.remove', { node: callerOnOwner, direction: 'out' }, true)
    await eventually(() => {
      expect(device(caller, ownerOnCaller)?.inUnused).toBe(true)
      expect(device(owner, callerOnOwner)?.other).toEqual({ offer: 'ask' })
    })
    await owner.dispatch('netEngine.access.ask', { node: callerOnOwner }, true)
    await eventually(() => {
      expect(device(owner, callerOnOwner)?.direction).toBeUndefined()
      expect(device(owner, callerOnOwner)?.outEnded).toBeUndefined()
      expect(device(caller, ownerOnCaller)?.inUnused).toBeUndefined()
    })
  }, 60_000)

  it('tells a computer that is only let in that the pairing ended', async () => {
    const owner = await computer(fabric, 'told-owner'),
      caller = await computer(fabric, 'told-caller')
    const { callerOnOwner, ownerOnCaller } = await oneWay(fabric, owner, caller)
    await eventually(() => expect(device(owner, callerOnOwner)?.other).toEqual({ offer: 'ask' }))
    // The caller only uses the owner: with its Remove, nothing on the owner's side would ever fail.
    await caller.dispatch('netEngine.remove', { node: ownerOnCaller }, true)
    await eventually(() => expect(device(owner, callerOnOwner)?.notAccepted).toBe(true))
  }, 60_000)

  it('never grants or starts using anything on what a message says', async () => {
    const owner = await computer(fabric, 'lie-owner'),
      caller = await computer(fabric, 'lie-caller')
    const { callerOnOwner, ownerOnCaller } = await oneWay(fabric, owner, caller)
    const access = caller.mms.netEngine.access()
    for (const header of [
      { t: 'access.state', granted: true, uses: true },
      { t: 'access.state', granted: true, uses: false },
      // Not exactly the message: it changes nothing.
      { t: 'access.state', granted: false },
      { t: 'access.state', granted: false, uses: true, role: 'owner' },
      { t: 'access.state', granted: 'no', uses: true }
    ])
      access.receive(ownerOnCaller, header)
    await sleep(200)
    expect(fabric.network.holds(caller.endpoint, owner.endpoint)).toBe(false)
    expect(stored(caller, ownerOnCaller)).toMatchObject({ ways: 'out', grant: '' })
    expect(device(caller, ownerOnCaller)?.notAccepted).toBeUndefined()
    // The owner never used the caller, and a claim that it may does not start it.
    owner.mms.netEngine.access().receive(callerOnOwner, { t: 'access.state', granted: true, uses: true })
    await sleep(200)
    expect(stored(owner, callerOnOwner)?.ways).toBe('in')
  }, 60_000)
})
