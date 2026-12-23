/**
 * A computer that asks to use the other one, over the connection that one has to it, gets a way of its own: once the
 * other one uses it no more, that connection is gone and it calls by itself, also after both started again.
 */
import { afterAll, expect, it } from 'vitest'
import { accessPreset } from '../../../src/shared/net/accessPresets'
import { stopsLettingIn } from '../linkStateKit'
import { CHECK_ROUTE, Fabric, ONE_WAY, eventually, rowFor, type Computer } from './harness'

const fabric = new Fabric()
fabric.network.minor = 2
fabric.network.features = ['invite-way', 'route-readiness', 'join-probe', 'grant-revoke-local', 'grant-roles', 'grant-add-connected']
fabric.network.bothWays = true
afterAll(() => fabric.close(), 60_000)

const device = (on: Computer, other: Computer) =>
  on.mms.netEngine.status().devices.find((one) => one.node === rowFor(on, other)?.localId)

/** `asker` lets `other` in and is allowed to use it back, by asking. */
async function allowed(other: Computer, asker: Computer): Promise<void> {
  await fabric.pair(asker, other, { back: false })
  await fabric.connect(other, rowFor(other, asker)!.localId)
  const node = rowFor(asker, other)!.localId
  await eventually(() => expect(device(asker, other)?.access.there).toMatchObject({ kind: 'level', raise: ['view', 'work', 'full'] }), 20_000)
  await asker.dispatch('netEngine.access.ask', { node, level: 'work' }, true)
  const ask = await eventually(() => {
    const [first] = other.mms.netEngine.status().accessAsks ?? []
    expect(first).toBeTruthy()
    return first!
  }, 20_000)
  await other.dispatch(
    'netEngine.access.answer',
    { node: ask.node, request: ask.request, yes: true, access: accessPreset('work').fields },
    true
  )
  await eventually(() => expect(asker.mms.netEngine.online(node)).toBe(true), 30_000)
  await eventually(async () => {
    const { peers } = await asker.engine.request('peers.list')
    const held = (peers as Array<{ identity: string; routes: string[] }>).find(({ identity }) => identity === other.endpoint)
    expect(held?.routes).not.toEqual([])
  }, 20_000)
}

const answers = async (from: Computer, to: Computer): Promise<void> => {
  const node = rowFor(from, to)!.localId
  await fabric.connect(from, node)
  await eventually(async () => {
    expect((await from.mms.netEngine.accessThere(node)).state).toBe('known')
  }, 20_000)
}

// A relay alone gives no address to call back on, and a pairing over SSH offers no other direction.
it.skipIf(ONE_WAY || CHECK_ROUTE === 'relay')('keeps reaching the other computer once that one uses it no more, and after both restarted', async () => {
  // Where the fake network has each; a real helper says it itself.
  for (const [name, at] of [['ask-other', 1], ['ask-asker', 2]] as const)
    fabric.network.routes.set(Buffer.from(`endpoint-${name}`).toString('hex'), [`tcp://192.168.64.${at}:47100`])
  const other = await fabric.computer('ask-other'),
    asker = await fabric.computer('ask-asker')
  await allowed(other, asker)

  await stopsLettingIn(asker, rowFor(asker, other)!.localId)
  await eventually(() => expect(device(asker, other)?.direction).toBe('out'))
  await answers(asker, other)

  await fabric.restartEngine(other)
  await fabric.restartEngine(asker)
  await answers(asker, other)
  expect(device(asker, other)?.direction).toBe('out')
  expect(device(other, asker)?.direction).toBe('in')
}, 180_000)
