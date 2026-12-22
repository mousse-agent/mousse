/**
 * A pairing that is not finished either can still be continued or goes away by itself.
 */
import { afterAll, describe, expect, it, vi } from 'vitest'
import { linkState } from '../../src/shared/netEngine/deviceState'
import { eventually, rowFor, type Computer } from './checks/harness'
import { computer, crashOnce, fabricOf } from './linkStateKit'

vi.hoisted(() => {
  Object.assign(process.env, {
    MOUSSE_NET_ENGINE_PAIRING_RETRY_MS: '150',
    MOUSSE_NET_ENGINE_ROW_STUCK_MS: '300'
  })
})

describe('an unfinished pairing ends by itself', () => {
  const fabric = fabricOf()
  afterAll(() => fabric.close(), 60_000)

  const waiting = async (owner: Computer, caller: Computer) => {
    const invite = await owner.dispatch('netEngine.invite', { way: 'lan' }, true)
    const joining = caller.dispatch('netEngine.join', { ticket: invite.uri }, true).then(
      () => 'joined',
      () => 'failed'
    )
    const request = await eventually(() => {
      const [approval] = owner.mms.netEngine.status().approvals
      expect(approval).toBeDefined()
      return approval!
    })
    return { invite, joining, request }
  }

  it('goes away when the other computer declines', async () => {
    const owner = await computer(fabric, 'no-owner'),
      caller = await computer(fabric, 'no-caller')
    const { joining, request } = await waiting(owner, caller)
    await owner.dispatch('netEngine.approve', { request: request.request, yes: false }, true)
    expect(await joining).toBe('failed')
    await eventually(() => expect(caller.mms.netEngine.status().devices).toHaveLength(0))
    await fabric.restartEngine(caller)
    expect(caller.mms.netEngine.status().devices).toHaveLength(0)
  }, 60_000)

  it('goes away when the invitation was cancelled, also when that is only known after a restart', async () => {
    const owner = await computer(fabric, 'cancel-owner'),
      caller = await computer(fabric, 'cancel-caller')
    const hit = crashOnce(caller, 'consented')
    const invite = await owner.dispatch('netEngine.invite', { way: 'lan' }, true)
    await caller.dispatch('netEngine.join', { ticket: invite.uri }, true).catch(() => undefined)
    expect(hit()).toBe(true)
    expect(rowFor(caller, owner)?.state).toBe('consented')
    await owner.dispatch('netEngine.invite.cancel', { invitation: invite.invitation }, true)
    await fabric.restartEngine(caller)
    await eventually(() => expect(caller.mms.netEngine.status().devices).toHaveLength(0))
  }, 60_000)

  it('stays, and can be tried again, while its invitation is still good', async () => {
    const owner = await computer(fabric, 'good-owner'),
      caller = await computer(fabric, 'good-caller')
    const invite = await owner.dispatch('netEngine.invite', { way: 'lan' }, true)
    await fabric.away(owner)
    caller.fake!.refuse('join', 'unreachable')
    await caller.dispatch('netEngine.join', { ticket: invite.uri }, true).catch(() => undefined)
    await eventually(() => {
      const [row] = caller.mms.netEngine.status().devices
      expect(row).toMatchObject({ unfinished: true, linkValid: true })
      expect(linkState(row!)).toMatchObject({ kind: 'pairing', retry: true })
    })
  }, 60_000)

  it.each(['new here', 'paired already'])('goes on when another connection to that computer took its place (%s)', async (known) => {
    const again = known === 'paired already'
    const owner = await computer(fabric, `path-owner-${again}`),
      caller = await computer(fabric, `path-caller-${again}`)
    if (again) {
      const { callerOnOwner } = await fabric.pair(owner, caller)
      await fabric.away(caller)
      await owner.dispatch('netEngine.remove', { node: callerOnOwner }, true)
      await fabric.back(caller)
    }
    caller.fake!.refuse('join', 'path_replaced')
    await fabric.pair(owner, caller)
    for (const on of [owner, caller]) expect(on.mms.netEngine.status().devices).toHaveLength(1)
  }, 60_000)

  it('ends at the time its invitation ends, with nothing pressed', async () => {
    const owner = await computer(fabric, 'time-owner'),
      caller = await computer(fabric, 'time-caller')
    fabric.network.inviteLifetimeSecs = 2
    try {
      const invite = await owner.dispatch('netEngine.invite', { way: 'lan' }, true)
      caller.fake!.refuse('join', 'unreachable')
      await fabric.away(owner)
      await caller.dispatch('netEngine.join', { ticket: invite.uri }, true).catch(() => undefined)
      await eventually(() => expect(caller.mms.netEngine.status().devices).toHaveLength(0), 15_000)
    } finally {
      fabric.network.inviteLifetimeSecs = 600
    }
  }, 60_000)
})
