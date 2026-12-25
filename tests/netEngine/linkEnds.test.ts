/**
 * Remove and Stop: written down before the helper is asked, for every pairing with the device, and finished by
 * themselves after a failure or a stop at any point.
 */
import { afterAll, describe, expect, it, vi } from 'vitest'
import { NetError } from '../../src/shared/net/errors'
import { eventually, REAL_HELPER, type Computer } from './checks/harness'
import { computer, crashOnce, device, fabricOf, sleep, stopsLettingIn, stored } from './linkStateKit'

vi.hoisted(() => {
  Object.assign(process.env, {
    MOUSSE_NET_ENGINE_PAIRING_RETRY_MS: '150',
    MOUSSE_NET_ENGINE_ROW_STUCK_MS: '300'
  })
})

/** For what only the fake helper can do: fail when told to, or tell which computers it was asked to forget. */
const withFake = it.skipIf(REAL_HELPER)

/** The helper of `on` cannot save the end of a grant until the answer is called. */
function cannotEndGrants(on: Computer): () => void {
  const helper = on.mms.netEngine.currentHelper()!
  const request = helper.request.bind(helper)
  let failing = true
  vi.spyOn(helper, 'request').mockImplementation(async (op, fields, options) => {
    if (failing && (op === 'grant.remove' || op === 'grant.revoke_local')) throw new NetError('internal', 'journal_failed')
    return request(op, fields, options)
  })
  return () => {
    failing = false
  }
}

describe('Remove and Stop finish whatever happens', () => {
  const fabric = fabricOf()
  // As the helper: a device let in again gets a new grant, never the old one.
  fabric.network.strict = true
  afterAll(() => fabric.close(), 60_000)

  withFake('retries a Remove the helper could not save, with nothing pressed again', async () => {
    const owner = await computer(fabric, 'retry-owner'),
      caller = await computer(fabric, 'retry-caller')
    const { callerOnOwner } = await fabric.pair(owner, caller)
    owner.fake!.refuse('grant.remove', 'journal_failed')
    await owner.dispatch('netEngine.remove', { node: callerOnOwner }, true).catch(() => undefined)
    await eventually(() => {
      expect(owner.mms.netEngine.status().devices).toHaveLength(0)
      expect(fabric.network.holds(owner.endpoint, caller.endpoint)).toBe(false)
      expect(fabric.network.peersOf(owner.endpoint)).not.toContain(caller.endpoint)
    })
  }, 60_000)

  withFake('retries a Remove whose peer record could not be forgotten', async () => {
    const owner = await computer(fabric, 'forget-owner'),
      caller = await computer(fabric, 'forget-caller')
    const { callerOnOwner } = await fabric.pair(owner, caller)
    owner.fake!.refuse('peer.forget', 'store_failed')
    await owner.dispatch('netEngine.remove', { node: callerOnOwner }, true).catch(() => undefined)
    await eventually(() => {
      expect(owner.mms.netEngine.status().devices).toHaveLength(0)
      expect(fabric.network.peersOf(owner.endpoint)).not.toContain(caller.endpoint)
    })
  }, 60_000)

  for (const step of ['removing', 'grant-removed'] as const)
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

  it('removes one that only used this computer while it is off: once back, neither lists the other', async () => {
    const owner = await computer(fabric, 'away-owner'),
      caller = await computer(fabric, 'away-caller')
    const { callerOnOwner, ownerOnCaller } = await fabric.pair(owner, caller, { back: false })
    await fabric.away(caller)
    await owner.dispatch('netEngine.remove', { node: callerOnOwner }, true)
    await fabric.back(caller)
    // The real helper dials by itself; the fake one only when asked.
    if (!REAL_HELPER) caller.fake!.emit({ ev: 'dial.failed', identity: owner.endpoint, why: 'not_authorized' })
    await eventually(() => {
      expect(caller.mms.netEngine.status().devices).toEqual([])
      expect(caller.mms.netEngine.status().ended).toEqual([expect.objectContaining({ node: ownerOnCaller, why: 'removed_there' })])
    }, 25_000)
    await eventually(async () => {
      const { peers } = await caller.mms.netEngine.currentHelper()!.request('peers.list')
      expect(peers).toEqual([])
    })
    expect(owner.mms.netEngine.status().devices).toEqual([])
  }, 60_000)

  it.each(['is connected', 'is off'])('keeps one that only uses this computer when it is blocked while it %s, and it works again once unblocked', async (when) => {
    const owner = await computer(fabric, `${when}-block-owner`),
      caller = await computer(fabric, `${when}-block-caller`)
    const { callerOnOwner, ownerOnCaller } = await fabric.pair(owner, caller, { back: false })
    const block = (blocked: boolean) => owner.dispatch('bridge.policy', { node: callerOnOwner, blocked }, true)
    const opens = () => caller.dispatch('projects.open', { node: ownerOnCaller, path: fabric.folder() })
    await fabric.connect(caller, ownerOnCaller)
    if (when === 'is off') await fabric.away(caller)
    await block(true)
    if (when === 'is off') await fabric.back(caller)
    await fabric.connect(caller, ownerOnCaller)
    // Longer than a refusal waits for its second dial.
    await sleep(1_000)
    await expect(opens()).rejects.toMatchObject({ code: 'computer_forbidden' })
    expect(caller.mms.netEngine.status()).toMatchObject({ devices: [{ node: ownerOnCaller, state: 'connected' }] })
    await block(false)
    await eventually(async () => expect(await opens()).toBeTruthy())
    expect(device(caller, ownerOnCaller)?.state).toBe('connected')
  }, 60_000)

  withFake('stops using a device that lets it in no more at once, and forgets it at the next start when it stopped before that', async () => {
    const owner = await computer(fabric, 'stop-owner'),
      caller = await computer(fabric, 'stop-caller')
    const { callerOnOwner, ownerOnCaller } = await fabric.pair(owner, caller)
    const hit = crashOnce(caller, 'forgetting')
    await stopsLettingIn(owner, callerOnOwner)
    await eventually(() => expect(hit()).toBe(true))
    expect(device(caller, ownerOnCaller)?.direction).toBe('in')
    expect(fabric.network.peersOf(caller.endpoint)).toContain(owner.endpoint)
    await fabric.restartEngine(caller)
    await eventually(() => expect(fabric.network.peersOf(caller.endpoint)).not.toContain(owner.endpoint))
    expect(device(caller, ownerOnCaller)?.direction).toBe('in')
  }, 60_000)

  withFake('retries an end of one direction on each computer when its helper fails', async () => {
    const owner = await computer(fabric, 'ends-owner'),
      caller = await computer(fabric, 'ends-caller')
    const { callerOnOwner, ownerOnCaller } = await fabric.pair(owner, caller)
    // Revoking its access fails once, and it is refused from the start all the same.
    owner.fake!.refuse('grant.revoke_local', 'journal_failed')
    caller.fake!.refuse('peer.forget', 'store_failed')
    await stopsLettingIn(owner, callerOnOwner)
    expect(device(owner, callerOnOwner)?.direction).toBe('out')
    await eventually(() => {
      expect(fabric.network.holds(owner.endpoint, caller.endpoint)).toBe(false)
      expect(device(caller, ownerOnCaller)?.direction).toBe('in')
      expect(fabric.network.peersOf(caller.endpoint)).not.toContain(owner.endpoint)
    })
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

  it('paired again before it heard of a Remove, keeps what the new pairing approved and stays connected', async () => {
    const owner = await computer(fabric, 'since-owner'),
      caller = await computer(fabric, 'since-caller')
    const { ownerOnCaller } = await fabric.pair(owner, caller)
    // The old pairing's grant cannot go yet, so its end comes after the new pairing is up.
    const save = cannotEndGrants(caller)
    fabric.decide = (row) => (row.from === owner.endpoint && row.header.t === 'access.state' ? 'drop' : undefined)
    await owner.dispatch('netEngine.remove', { node: owner.mms.netEngine.status().devices[0]!.node }, true)
    const again = await fabric.pair(owner, caller, { back: false })
    fabric.decide = undefined
    expect(again.ownerOnCaller).not.toBe(ownerOnCaller)
    expect(stored(caller, ownerOnCaller)?.state).toBe('replaced')
    const approved = () => fabric.network.knownFor(caller.endpoint, owner.endpoint).approved
    approved().add('tcp://100.101.9.1:47100')
    save()
    await eventually(() => expect(['removed', undefined]).toContain(stored(caller, ownerOnCaller)?.state))
    expect(fabric.network.holds(caller.endpoint, owner.endpoint)).toBe(false)
    expect([...approved()]).toContain('tcp://100.101.9.1:47100')
    expect(caller.mms.netEngine.online(again.ownerOnCaller)).toBe(true)
    expect(device(owner, again.callerOnOwner)?.state).toBe('connected')
  }, 60_000)

  it('does not take the end of the old grant for the end of the pairing made since', async () => {
    const owner = await computer(fabric, 'word-owner'),
      caller = await computer(fabric, 'word-caller')
    const { callerOnOwner, ownerOnCaller } = await fabric.pair(owner, caller)
    const save = cannotEndGrants(owner)
    await caller.dispatch('netEngine.remove', { node: ownerOnCaller }, true)
    await eventually(() => expect(stored(owner, callerOnOwner)?.state).toBe('removing'))
    // The caller only uses the owner this time: the owner's row is let in under the new grant, with the old one to end.
    const again = await fabric.pair(owner, caller, { back: false })
    expect(stored(owner, again.callerOnOwner)?.revoking).toBeTruthy()
    const heard = vi.spyOn(caller.mms.netEngine.access(), 'receive')
    owner.mms.netEngine.access().refresh()
    await sleep(500)
    save()
    await eventually(() => expect(stored(owner, again.callerOnOwner)?.revoking).toBeUndefined())
    expect(heard.mock.calls.filter(([, header]) => header.t === 'access.state' && !header.granted)).toEqual([])
    expect(device(caller, again.ownerOnCaller)?.state).toBe('connected')
    expect(device(owner, again.callerOnOwner)?.state).toBe('connected')
    expect(caller.mms.netEngine.status().ended ?? []).toEqual([])
  }, 60_000)
})
