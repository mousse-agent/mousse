/**
 * A route the other computer refuses for one device (`route_not_allowed`) never reads as that computer refusing this
 * one: another of its routes may work.
 */
import { afterAll, describe, expect, it } from 'vitest'
import { NetError } from '../../src/shared/net/errors'
import { isRefusal } from '../../src/mms/netEngine/pairing'
import { eventually } from './checks/harness'
import { computer, device, fabricOf } from './linkStateKit'

describe('a route refused for one device', { timeout: 120_000 }, () => {
  const fabric = fabricOf()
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

  it('leaves the device as it was, and one that refuses this computer is shown so', async () => {
    const owner = await computer(fabric, 'route-owner'),
      caller = await computer(fabric, 'route-caller')
    const { ownerOnCaller } = await fabric.pair(owner, caller)
    // As the helper lists the last dial to it.
    const dialEnded = (code: string) => {
      fabric.network.record(caller.endpoint, owner.endpoint).refused = { code, reason: code, at: Math.floor(Date.now() / 1000) }
      for (const conn of [...fabric.network.conns]) fabric.network.down(conn, code)
    }
    dialEnded('route_not_allowed')
    await eventually(() => expect(device(caller, ownerOnCaller)?.online).toBe(false))
    expect(device(caller, ownerOnCaller)).toBeDefined()
    expect(device(caller, ownerOnCaller)?.notAccepted).toBeUndefined()
    dialEnded('not_authorized')
    caller.fake!.emit({ ev: 'dial.failed', identity: owner.endpoint, why: 'not_authorized', retry_ms: null })
    await eventually(() => expect(device(caller, ownerOnCaller)?.notAccepted).toBe(true))
  })
})
