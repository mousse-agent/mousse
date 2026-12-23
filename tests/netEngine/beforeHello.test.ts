/**
 * A request that needs the helper, made while a new helper has not answered `hello` yet, says networking is starting
 * and sends nothing: the helper takes no other request before its hello. Over the fake helper, whose hello a test
 * holds from its start.
 */
import { afterAll, describe, expect, it } from 'vitest'
import { Fabric, eventually } from './checks/harness'
import type { FakeHelper } from './fakeHelper'

describe('before the helper answers hello', () => {
  const fabric = new Fabric()
  afterAll(() => fabric.close(), 60_000)

  it('says networking is starting for the way list, a link check, a probe and a route choice', async () => {
    const owner = await fabric.computer('hello-owner')
    const caller = await fabric.computer('hello-caller')
    const { ownerOnCaller } = await fabric.pair(owner, caller)
    const ticket = (await owner.dispatch('netEngine.invite', { way: 'lan' }, true)).uri as string
    const before = caller.mms.netEngine.currentHelper()
    let helper: FakeHelper | undefined
    let release = (): void => undefined
    fabric.network.onHelper = (made) => {
      if (made.identity !== caller.endpoint) return
      helper = made
      release = made.hold('hello')
    }
    try {
      caller.kill()
      await eventually(() => {
        expect(helper?.held('hello')).toBe(1)
        expect(caller.mms.netEngine.currentHelper()).toBeDefined()
        expect(caller.mms.netEngine.currentHelper()).not.toBe(before)
      })
      const calls: Array<[string, Record<string, unknown>]> = [
        ['netEngine.routes.available', {}],
        ['netEngine.join.check', { ticket }],
        ['netEngine.join.probe', { ticket }],
        ['netEngine.route.choose', { node: ownerOnCaller, key: 'automatic' }]
      ]
      for (const [method, params] of calls)
        await expect(caller.dispatch(method, params, true), method).rejects.toThrow(/Networking is starting/)
      for (const op of ['routes.available', 'join.check', 'join.probe', 'peer.route.choose', 'path.try'])
        expect(helper!.requests.filter((request) => request.op === op), op).toEqual([])
    } finally {
      fabric.network.onHelper = undefined
      release()
    }
  }, 60_000)
})
