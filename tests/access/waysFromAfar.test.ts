/**
 * The ways between a computer and its devices, changed from another computer with Full there (`devices.way`), through both
 * routers and over a real pairing: which device may, that none is cut off from afar, and that a request names a kind of
 * way only.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { DevicesHost } from '../../src/mms/bridge/routed/devicesHost'
import type { RemoteDevicesView, WayChange } from '../../src/shared/bridge/remoteDevices'
import { NetError, type NodeId } from '../../src/shared/net'
import { DEVICE_WAYS } from '../../src/shared/netEngine/local'
import { codeOf, eventually, type Computer } from '../netEngine/checks/harness'
import { computer, device as linkOf, fabricOf, peersOf } from '../netEngine/linkStateKit'
import { give } from './modes'

const TAILNET = 'tcp://100.101.7.9:47100'
const TUNNEL = 'wss://studio.example.com:443/mousse-net/1'

const fabric = fabricOf()
fabric.network.features = [...fabric.network.features!, 'grant-ways', 'path-choice', 'direct-status']
let mac: Computer, pc: Computer, desk: Computer
/** What `pc` and `desk` are on `mac`, and what `mac` is on `pc`. */
let pcThere: NodeId, deskThere: NodeId, macHere: NodeId

beforeAll(async () => {
  mac = await computer(fabric, 'ways-mac')
  pc = await computer(fabric, 'ways-pc')
  desk = await computer(fabric, 'ways-desk')
  ;({ callerOnOwner: pcThere, ownerOnCaller: macHere } = await fabric.pair(mac, pc))
  ;({ callerOnOwner: deskThere } = await fabric.pair(mac, desk))
  await fabric.connect(pc, macHere)
  for (const node of [pcThere, deskThere]) {
    await eventually(() => expect(linkOf(mac, node)?.state).toBe('connected'))
    for (const address of [TAILNET, TUNNEL]) await mac.dispatch('netEngine.address.add', { node, address }, true)
  }
}, 60_000)
afterAll(() => fabric.close(), 60_000)
beforeEach(() => give(mac, pcThere, 'full'))
afterEach(() => void vi.restoreAllMocks())

const ask = (params: WayChange | Record<string, unknown>) => pc.dispatch('devices.way', { node: macHere, ...params }, true)
const outcome = (params: WayChange | Record<string, unknown>) =>
  ask(params).then(() => 'done', (error: { details?: { reason?: string } }) => error.details?.reason ?? codeOf(error))
const host = () => new DevicesHost(mac.mms)
/** Runs work as the ways to one device are changed: one after another. */
const turns = (on: Computer) => {
  const { deviceWays } = on.mms.netEngine as unknown as { deviceWays: { turn(node: NodeId, work: () => Promise<void>): Promise<void> } }
  return deviceWays.turn.bind(deviceWays)
}
const addresses = (node: NodeId) => linkOf(mac, node)?.addresses ?? []
const helped = (op: string) => mac.fake!.requests.filter((request) => request.op === op)

describe('the ways to a device, changed from another computer', () => {
  it('is for a computer with Full alone, refused at the gate', async () => {
    const answers = vi.spyOn(DevicesHost.prototype, 'change')
    give(mac, pcThere, 'read')
    expect(await outcome({ device: deskThere, do: 'off', way: 'tunnel' })).toBe('read_only')
    give(mac, pcThere, 'off')
    expect(await outcome({ device: deskThere, do: 'automatic' })).not.toBe('done')
    expect(answers).not.toHaveBeenCalled()
    answers.mockRestore()
    // Asked again where it is done.
    give(mac, pcThere, 'read')
    const route = vi.spyOn(mac.mms.netEngine, 'chooseRoute')
    for (const change of [{ do: 'off', way: 'tunnel' }, { do: 'use', way: 'tunnel' }, { do: 'automatic' }, { do: 'retry' }])
      await expect(host().change(pcThere, { device: deskThere, ...change }), change.do).rejects.toMatchObject({ details: { reason: 'read_only' } })
    expect(route).not.toHaveBeenCalled()
    expect(addresses(deskThere)).toEqual(expect.arrayContaining([TAILNET, TUNNEL]))
  }, 60_000)

  it('changes nothing for a computer that lost Full before its turn came', async () => {
    for (const step of ['off', 'on'] as const) {
      give(mac, pcThere, 'full')
      const before = { addresses: addresses(deskThere), off: linkOf(mac, deskThere)?.waysOff }
      const first = Promise.withResolvers<void>()
      // Something else is being done with that device; the change waits for it.
      const held = turns(mac)(deskThere, () => first.promise)
      const setWay = vi.spyOn(mac.mms.netEngine, 'setWay')
      const answer = host().change(pcThere, { device: deskThere, do: step, way: 'tunnel' }).then(() => 'done', (error: NetError) => error.details?.reason)
      await eventually(() => expect(setWay).toHaveBeenCalledTimes(1))
      give(mac, pcThere, 'read')
      first.resolve()
      await held
      expect(await answer, step).toBe('read_only')
      expect({ addresses: addresses(deskThere), off: linkOf(mac, deskThere)?.waysOff }, step).toEqual(before)
      setWay.mockRestore()
      // Off now, for the next round: turning it on again waits the same.
      if (step === 'off') await mac.dispatch('netEngine.way.set', { node: deskThere, way: 'tunnel', on: false }, true)
    }
    await mac.dispatch('netEngine.way.set', { node: deskThere, way: 'tunnel', on: true }, true)
    expect(addresses(deskThere)).toEqual(expect.arrayContaining([TAILNET, TUNNEL]))
  }, 60_000)

  it('turns a way off and on again, with the address that computer keeps', async () => {
    expect(await outcome({ device: deskThere, do: 'off', way: 'tunnel' })).toBe('done')
    expect(addresses(deskThere)).toEqual([TAILNET])
    expect(linkOf(mac, deskThere)?.waysOff).toEqual(['tunnel'])
    expect(mac.mms.net.runtime().audit.has(pcThere, 'devices.way')).toBe(true)
    expect(mac.mms.net.runtime().audit.has(pcThere, 'thread.first_use')).toBe(false)
    expect(await outcome({ device: deskThere, do: 'on', way: 'tunnel' })).toBe('done')
    expect(addresses(deskThere)).toEqual(expect.arrayContaining([TAILNET, TUNNEL]))
  }, 60_000)

  it('turns no way off of the computer that asks, and brings one back that was turned off there', async () => {
    for (const way of DEVICE_WAYS) expect(await outcome({ device: pcThere, do: 'off', way }), way).toBe('own_ways')
    await mac.dispatch('netEngine.way.set', { node: pcThere, way: 'tunnel', on: false }, true)
    expect(await outcome({ device: pcThere, do: 'on', way: 'tunnel' })).toBe('done')
    expect(addresses(pcThere)).toEqual(expect.arrayContaining([TAILNET, TUNNEL]))
  }, 60_000)

  it('never turns the last way off, and can’t be told to', async () => {
    const setWay = vi.spyOn(mac.mms.netEngine, 'setWay').mockRejectedValue(new NetError('bad_request', 'last', { details: { reason: 'last_way' } }))
    expect(await outcome({ device: deskThere, do: 'off', way: 'tunnel' })).toBe('last_way')
    // Never forced.
    expect(setWay.mock.calls).toEqual([[deskThere, 'tunnel', false, false, expect.any(Function)]])
    setWay.mockRestore()
    expect(await outcome({ device: deskThere, do: 'off', way: 'tunnel', force: true })).not.toBe('done')
    await expect(host().change(pcThere, { device: deskThere, do: 'off', way: 'tunnel', force: true })).rejects.toMatchObject({ details: { reason: 'bad_way' } })
    expect(addresses(deskThere)).toContain(TUNNEL)
  }, 60_000)

  it('uses a way first by its kind, and picks by itself again', async () => {
    await eventually(async () => {
      const { devices } = (await pc.dispatch('devices.read', { node: macHere }, true)) as RemoteDevicesView
      const ways = devices.find((row) => row.device === deskThere)!.ways!
      expect(ways.find(({ way }) => way === 'tunnel')?.pick).toBe(true)
      expect(JSON.stringify(ways)).not.toMatch(/studio\.example|100\.101/)
    })
    // The tests' helper never gets there: the refusal comes back, and only the named way was tried.
    expect(await outcome({ device: deskThere, do: 'use', way: 'tunnel' })).toBe('timeout')
    expect(helped('path.try').filter((request) => request.activate)).toEqual([expect.objectContaining({ identity: desk.endpoint, address: TUNNEL })])
    expect(await outcome({ device: deskThere, do: 'use', way: 'ssh' })).toBe('no_route')
    expect(await outcome({ device: deskThere, do: 'automatic' })).toBe('done')
    expect(helped('path.preference')).toContainEqual(expect.objectContaining({ identity: desk.endpoint, preference: null }))
  }, 60_000)

  it('tries a device again, but goes on with no pairing', async () => {
    const retry = vi.spyOn(mac.mms.netEngine, 'retry')
    expect(await outcome({ device: deskThere, do: 'retry' })).toBe('done')
    expect(retry.mock.calls).toEqual([[deskThere]])
    const row = peersOf(mac).get(deskThere)!
    peersOf(mac).update(deskThere, { state: 'awaiting_pairback' })
    expect(await outcome({ device: deskThere, do: 'retry' })).toBe('not_paired')
    expect(retry).toHaveBeenCalledTimes(1)
    peersOf(mac).update(deskThere, { state: row.state })
    retry.mockRestore()
  }, 60_000)

  it('takes a device, a step and a kind of way, and no address', async () => {
    const wrong: Array<Record<string, unknown>> = [
      { do: 'use', way: TUNNEL },
      { do: 'use' },
      { do: 'automatic', way: 'lan' },
      { do: 'forget', way: 'lan' }
    ]
    for (const params of wrong) expect(await outcome({ device: deskThere, ...params }), JSON.stringify(params)).toBe('bad_way')
    expect(await outcome({ device: 'nod_unknown', do: 'retry' })).toBe('not_found')
  }, 60_000)

  // The last one: a phone stays one.
  it('is for no phone, whatever it may do there', async () => {
    peersOf(mac).update(pcThere, { deviceKind: 'phone' })
    const answers = vi.spyOn(DevicesHost.prototype, 'change')
    for (const change of [{ do: 'off', way: 'tunnel' }, { do: 'automatic' }]) expect(await outcome({ device: deskThere, ...change })).not.toBe('done')
    expect(answers).not.toHaveBeenCalled()
    await expect(host().change(pcThere, { device: deskThere, do: 'off', way: 'tunnel' })).rejects.toMatchObject({ details: { reason: 'read_only' } })
    expect(addresses(deskThere)).toContain(TUNNEL)
  }, 60_000)
})
