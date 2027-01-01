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
    const joining = caller.dispatch('netEngine.join', { ticket: invite.uri, access: { level: 'full' } }, true).then(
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

  it('goes away when the other computer declines, and says so until it is read or paired after all', async () => {
    const owner = await computer(fabric, 'no-owner'),
      caller = await computer(fabric, 'no-caller')
    const { joining, request } = await waiting(owner, caller)
    await owner.dispatch('netEngine.approve', { request: request.request, yes: false }, true)
    expect(await joining).toBe('failed')
    await eventually(() => expect(caller.mms.netEngine.status().devices).toHaveLength(0))
    const [no, ...more] = caller.mms.netEngine.status().ended ?? []
    expect(no).toMatchObject({ name: 'no-owner computer', why: 'declined' })
    expect(more).toEqual([])
    await caller.dispatch('netEngine.ended.dismiss', { node: no!.node }, true)
    expect(caller.mms.netEngine.status().ended ?? []).toEqual([])
    // Asked and refused once more, then let in: nothing is left of the no.
    const again = await waiting(owner, caller)
    await owner.dispatch('netEngine.approve', { request: again.request.request, yes: false }, true)
    expect(await again.joining).toBe('failed')
    await eventually(() => expect(caller.mms.netEngine.status().ended).toMatchObject([{ why: 'declined' }]))
    await fabric.pair(owner, caller)
    expect(caller.mms.netEngine.status().ended ?? []).toEqual([])
    await fabric.restartEngine(caller)
    expect(caller.mms.netEngine.status().devices).toHaveLength(1)
  }, 60_000)

  it('says that its link is over when the invitation was taken back before it was used', async () => {
    const owner = await computer(fabric, 'back-owner'),
      caller = await computer(fabric, 'back-caller')
    const invite = await owner.dispatch('netEngine.invite', { way: 'lan' }, true)
    await owner.dispatch('netEngine.invite.cancel', { invitation: invite.invitation }, true)
    await expect(caller.dispatch('netEngine.join', { ticket: invite.uri, access: { level: 'full' } }, true)).rejects.toThrow()
    await eventually(() => expect(caller.mms.netEngine.status().devices).toHaveLength(0))
    expect(caller.mms.netEngine.status().ended).toMatchObject([{ name: 'back-owner computer', why: 'link_over' }])
  }, 60_000)

  it('says nothing when it is removed here while it waits', async () => {
    const owner = await computer(fabric, 'stop-owner'),
      caller = await computer(fabric, 'stop-caller')
    const { joining, request } = await waiting(owner, caller)
    await caller.dispatch('netEngine.remove', { node: caller.mms.netEngine.status().devices[0]!.node }, true)
    await eventually(() => expect(caller.mms.netEngine.status().devices).toHaveLength(0))
    // The no there comes after that, or never.
    await owner.dispatch('netEngine.approve', { request: request.request, yes: false }, true).catch(() => undefined)
    expect(await joining).toBe('failed')
    expect(caller.mms.netEngine.status().ended ?? []).toEqual([])
  }, 60_000)

  it('knows a link this computer made itself', async () => {
    const owner = await computer(fabric, 'self-owner'),
      caller = await computer(fabric, 'self-caller')
    const invite = await owner.dispatch('netEngine.invite', { way: 'lan' }, true)
    expect(await owner.dispatch('netEngine.join.preview', { ticket: invite.uri }, true)).toMatchObject({ own: true })
    expect(await caller.dispatch('netEngine.join.preview', { ticket: invite.uri }, true)).not.toHaveProperty('own')
  }, 60_000)

  it('goes away when the invitation was cancelled, also when that is only known after a restart', async () => {
    const owner = await computer(fabric, 'cancel-owner'),
      caller = await computer(fabric, 'cancel-caller')
    const hit = crashOnce(caller, 'consented')
    const invite = await owner.dispatch('netEngine.invite', { way: 'lan' }, true)
    await caller.dispatch('netEngine.join', { ticket: invite.uri, access: { level: 'full' } }, true).catch(() => undefined)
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
    await caller.dispatch('netEngine.join', { ticket: invite.uri, access: { level: 'full' } }, true).catch(() => undefined)
    await eventually(() => {
      const [row] = caller.mms.netEngine.status().devices
      expect(row).toMatchObject({ unfinished: true, linkValid: true })
      expect(linkState(row!)).toMatchObject({ kind: 'pairing', retry: true })
    })
  }, 60_000)

  it.each([
    ['another connection to that computer took its place, new here', 'path_replaced', false],
    ['another connection to that computer took its place, paired before', 'path_replaced', true],
    // Let in on the older pairing, which that computer ends a moment later.
    ['that computer was still ending the older pairing', 'grant_revoked', true]
  ])('goes on when %s', async (_when, code, again) => {
    const owner = await computer(fabric, `${code}-owner-${again}`),
      caller = await computer(fabric, `${code}-caller-${again}`)
    if (again) {
      const { callerOnOwner } = await fabric.pair(owner, caller)
      await fabric.away(caller)
      await owner.dispatch('netEngine.remove', { node: callerOnOwner }, true)
      await fabric.back(caller)
    }
    caller.fake!.refuse('join', code)
    await fabric.pair(owner, caller)
    for (const on of [owner, caller]) expect(on.mms.netEngine.status().devices).toHaveLength(1)
  }, 60_000)

  it('asks once about a computer whose connection was replaced while it waited, and the Allow lets it in', async () => {
    const owner = await computer(fabric, 'once-owner'),
      caller = await computer(fabric, 'once-caller')
    const { joining, request } = await waiting(owner, caller)
    const approvals = () => owner.mms.netEngine.status().approvals
    owner.fake!.replaceJoins()
    await eventually(() => expect(approvals().at(-1)?.request).not.toBe(request.request))
    expect(approvals()).toHaveLength(1)
    await owner.dispatch('netEngine.approve', { request: approvals()[0]!.request, yes: true, access: { level: 'full' } }, true)
    expect(await joining).toBe('joined')
    await eventually(() => {
      for (const on of [owner, caller]) expect(on.mms.netEngine.status().devices).toHaveLength(1)
      expect(approvals()).toEqual([])
    })
  }, 60_000)

  it('ends at the time its invitation ends, with nothing pressed', async () => {
    const owner = await computer(fabric, 'time-owner'),
      caller = await computer(fabric, 'time-caller')
    fabric.network.inviteLifetimeSecs = 2
    try {
      const invite = await owner.dispatch('netEngine.invite', { way: 'lan' }, true)
      caller.fake!.refuse('join', 'unreachable')
      await fabric.away(owner)
      await caller.dispatch('netEngine.join', { ticket: invite.uri, access: { level: 'full' } }, true).catch(() => undefined)
      await eventually(() => expect(caller.mms.netEngine.status().devices).toHaveLength(0), 15_000)
    } finally {
      fabric.network.inviteLifetimeSecs = 600
    }
  }, 60_000)
})
