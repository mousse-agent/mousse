/**
 * Active invites through the daemon and the fake helper: a code-free pairing link (kind 1) stays open after the
 * window that made it closes, until it is used, expires or is revoked. The status lists it without its link; Copy
 * gets the link from a scoped call; at most `maxOpenInvites` are open at once.
 *
 * Inputs covered, by row: the window closing while the link is made and after; the link used by a device the owner
 * allowed; revoked, and a Revoke the helper did not take; refused (the helper ends it); expired with nobody asking,
 * and expired while a device's request on it waits; a second answer while the first is on its way; one more than the
 * cap, links and Pair with IP codes together, made one after another and while one is being made; a link with a code
 * (kind 2) under the cap and out of the status.
 */
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { dispatchMethod } from '../../src/mms/protocol/handlers'
import { NET_LOCAL_CAPABILITY } from '../../src/shared/net/local'
import { accessPreset } from '../../src/shared/net/accessPresets'
import type { NodeId } from '../../src/shared/net'
import { Fabric, eventually, rowFor, type Computer } from './checks/harness'

let made = 0

function computer(fabric: Fabric, name: string): Promise<Computer> {
  const identity = Buffer.from(`endpoint-${name}`).toString('hex')
  fabric.network.routes.set(identity, [`tcp://192.168.72.${++made}:47100`])
  fabric.network.ports.set(identity, 47100)
  return fabric.computer(name)
}

const status = (on: Computer) => on.mms.netEngine.status()
const sent = (on: Computer, op: string) => (on.fake?.requests ?? []).filter((message) => message.op === op)

type Link = { invitation: string; uri: string; expiresAt?: number }

/** `netEngine.invite` from a window whose lifetime is `lifetime`, as Let a device in calls it. */
const inviteFrom = (owner: Computer, lifetime: AbortSignal, params: Record<string, unknown> = { way: 'lan' }) =>
  dispatchMethod(
    {
      mms: owner.mms,
      connection: {
        id: 'settings-link',
        clientType: 'gui',
        capabilities: new Set([NET_LOCAL_CAPABILITY]),
        binding: { profileId: owner.mms.profileId, epoch: 1 },
        lifetime
      },
      globalSequence: () => 0
    },
    'netEngine.invite',
    params
  ) as Promise<Link>

/** The access `on` saved for `node`, if any. */
function policyOf(on: Computer, node: NodeId): Record<string, unknown> | undefined {
  return (on.mms.netEngine as unknown as { started: { rt: { policy: { list(): Array<Record<string, unknown>> } } } })
    .started.rt.policy.list()
    .find((policy) => policy.node === node)
}

const link = (owner: Computer) => owner.dispatch('netEngine.invite', { way: 'lan' }, true) as Promise<Link>

/** A request on `invitation`, once it shows. */
async function askOn(owner: Computer, invitation: string): Promise<string> {
  let request = ''
  await eventually(() => {
    request = status(owner).approvals.find((item) => item.invitation === invitation)?.request ?? ''
    expect(request).not.toBe('')
  })
  return request
}

describe('Active invites', { timeout: 120_000 }, () => {
  const fabric = new Fabric()
  fabric.network.minor = 2
  fabric.network.features = ['invite-way', 'route-readiness', 'grant-roles', 'pair-with-ip']
  afterEach(() => {
    fabric.network.inviteLifetimeSecs = 600
  })
  afterAll(() => fabric.close(), 60_000)

  it('keeps a link open after its window closes, lists it without the link, and gives the link to Copy', async () => {
    const owner = await computer(fabric, 'ai-open-owner')
    // Closed while the helper makes it, and closed after.
    const release = owner.fake!.hold('invite.create')
    const during = new AbortController()
    const first = inviteFrom(owner, during.signal)
    await eventually(() => expect(owner.fake!.held('invite.create')).toBe(1))
    during.abort()
    release()
    const one = await first
    const after = new AbortController()
    const two = await inviteFrom(owner, after.signal)
    after.abort()

    expect(sent(owner, 'invite.cancel')).toEqual([])
    expect(status(owner).invites).toEqual([
      expect.objectContaining({ invitation: two.invitation, kind: 'link', way: 'lan' }),
      expect.objectContaining({ invitation: one.invitation, kind: 'link', way: 'lan' })
    ])
    // The link is a secret: never in the status (or the CLI's JSON of it), only in the scoped call.
    const fragment = one.uri.slice(one.uri.indexOf('#') + 1)
    expect(JSON.stringify(status(owner))).not.toContain(fragment)
    expect(await owner.dispatch('netEngine.invite.code', { invitation: one.invitation }, true)).toEqual({
      code: null,
      uri: one.uri
    })
  })

  it('drops a link once a device the owner allowed used it', async () => {
    const owner = await computer(fabric, 'ai-used-owner'),
      caller = await computer(fabric, 'ai-used-caller')
    const shown = await link(owner)
    const joined = caller.dispatch('netEngine.join', { ticket: shown.uri }, true)
    const request = await askOn(owner, shown.invitation)
    // Allowed from Active invites: the dialog that made it is long closed.
    await owner.dispatch('netEngine.approve', { request, yes: true, access: accessPreset('view').fields }, true)
    await joined
    await eventually(() => expect(status(owner).invites ?? []).toEqual([]))
    expect(await owner.dispatch('netEngine.invite.code', { invitation: shown.invitation }, true)).toEqual({ code: null })
    // A dialog still showing it reads how it ended.
    expect(status(owner).endedInvites).toEqual([{ invitation: shown.invitation, reason: 'used' }])
  })

  it('drops a revoked link and ends it at the helper', async () => {
    const owner = await computer(fabric, 'ai-revoke-owner')
    const shown = await link(owner)
    await owner.dispatch('netEngine.invite.cancel', { invitation: shown.invitation }, true)
    expect(sent(owner, 'invite.cancel')).toEqual([expect.objectContaining({ invitation: shown.invitation })])
    expect(status(owner).invites ?? []).toEqual([])
    expect(status(owner).endedInvites).toEqual([{ invitation: shown.invitation, reason: 'cancelled' }])
  })

  it('ends a link whose device the owner refused, as the helper ends it, with no second cancel', async () => {
    const owner = await computer(fabric, 'ai-refuse-owner'),
      caller = await computer(fabric, 'ai-refuse-caller')
    const shown = await link(owner)
    caller.dispatch('netEngine.join', { ticket: shown.uri }, true).catch(() => undefined)
    const request = await askOn(owner, shown.invitation)
    await owner.dispatch('netEngine.approve', { request, yes: false }, true)
    await eventually(() => expect(status(owner).invites ?? []).toEqual([]))
    expect(sent(owner, 'invite.cancel')).toEqual([])
    expect(status(owner).endedInvites).toEqual([{ invitation: shown.invitation, reason: 'pairing_declined' }])
  })

  it('drops a link at its expiry with the request waiting on it, as the helper ends both', async () => {
    // Long enough for the request to show first, short enough to wait for.
    fabric.network.inviteLifetimeSecs = 5
    const owner = await computer(fabric, 'ai-expire-owner'),
      caller = await computer(fabric, 'ai-expire-caller')
    const quiet = await link(owner)
    const asked = await link(owner)
    caller.dispatch('netEngine.join', { ticket: asked.uri }, true).catch(() => undefined)
    await askOn(owner, asked.invitation)
    await eventually(() => {
      expect(status(owner).invites ?? []).toEqual([])
      expect(status(owner).approvals).toEqual([])
    }, 20_000)
    expect(quiet.expiresAt).toBeDefined()
  })

  it('keeps the level of the first Allow when a second window answers the same request while it is on its way', async () => {
    const owner = await computer(fabric, 'ai-claim-owner'),
      caller = await computer(fabric, 'ai-claim-caller')
    const shown = await link(owner)
    const joined = caller.dispatch('netEngine.join', { ticket: shown.uri }, true)
    const request = await askOn(owner, shown.invitation)
    // What the desktop is told, to notify from: names and ids, never the link.
    expect(owner.mms.netEngine.inviteAsks()).toEqual([
      { invitation: shown.invitation, request, name: expect.any(String) }
    ])
    expect(JSON.stringify(owner.mms.netEngine.inviteAsks())).not.toContain(shown.uri.slice(shown.uri.indexOf('#') + 1))
    const release = owner.fake!.hold('approval.answer')
    const first = owner.dispatch('netEngine.approve', { request, yes: true, access: accessPreset('view').fields }, true)
    await eventually(() => expect(owner.fake!.held('approval.answer')).toBe(1))
    await expect(
      owner.dispatch('netEngine.approve', { request, yes: true, access: accessPreset('full').fields }, true)
    ).rejects.toThrow(/Answered already/)
    release()
    await first
    await joined
    await eventually(() => expect(rowFor(owner, caller)).toBeDefined())
    expect(policyOf(owner, rowFor(owner, caller)!.localId)).toMatchObject(accessPreset('view').fields)
    expect(sent(owner, 'approval.answer')).toHaveLength(1)
  })

  it('keeps a link listed, with its link, when the helper did not take its Revoke, so Revoke can be tried again', async () => {
    const owner = await computer(fabric, 'ai-cancel-owner')
    const shown = await link(owner)
    owner.fake!.refuse('invite.cancel', 'queue_full')
    await expect(owner.dispatch('netEngine.invite.cancel', { invitation: shown.invitation }, true)).rejects.toThrow()
    expect(status(owner).invites?.map((item) => item.invitation)).toEqual([shown.invitation])
    expect(await owner.dispatch('netEngine.invite.code', { invitation: shown.invitation }, true)).toEqual({
      code: null,
      uri: shown.uri
    })
    await owner.dispatch('netEngine.invite.cancel', { invitation: shown.invitation }, true)
    expect(status(owner).invites ?? []).toEqual([])
  })

  it('holds a place under the cap while an invitation is being made, so two made at once never pass it', async () => {
    const owner = await computer(fabric, 'ai-race-owner')
    for (let index = 0; index < 7; index++) await link(owner)
    const release = owner.fake!.hold('invite.create')
    const eighth = link(owner)
    await eventually(() => expect(owner.fake!.held('invite.create')).toBe(1))
    // Made while the eighth waits for its reply: refused before the helper is asked.
    await expect(owner.dispatch('netEngine.invite', { kind: 'direct', way: 'lan' }, true)).rejects.toThrow(
      /Revoke one first/
    )
    expect(owner.fake!.held('invite.create')).toBe(1)
    release()
    await eighth
    expect(status(owner).invites).toHaveLength(8)
  })

  it('counts a link with a code under the cap, and keeps its code out of the status', async () => {
    const owner = await computer(fabric, 'ai-code-owner')
    const sentLink = (await owner.dispatch('netEngine.invite', { kind: 'link' }, true)) as { code: string }
    expect(JSON.stringify(status(owner))).not.toContain(sentLink.code)
    for (let index = 0; index < 7; index++) await link(owner)
    await expect(owner.dispatch('netEngine.invite', { kind: 'link' }, true)).rejects.toThrow(/Revoke one first/)
    await expect(link(owner)).rejects.toThrow(/Revoke one first/)
  })

  it('refuses one more invitation than the cap, links and Pair with IP codes together', async () => {
    const owner = await computer(fabric, 'ai-cap-owner')
    for (let index = 0; index < 6; index++) await link(owner)
    await owner.dispatch('netEngine.invite', { kind: 'direct', way: 'lan' }, true)
    await owner.dispatch('netEngine.invite', { kind: 'direct', way: 'tailnet' }, true)
    expect(status(owner).invites).toHaveLength(8)
    await expect(link(owner)).rejects.toThrow(/Revoke one first/)
    await expect(owner.dispatch('netEngine.invite', { kind: 'direct', way: 'lan' }, true)).rejects.toThrow(/Revoke one first/)
    expect(sent(owner, 'invite.create')).toHaveLength(8)
    // Revoking one makes room.
    await owner.dispatch('netEngine.invite.cancel', { invitation: status(owner).invites![0]!.invitation }, true)
    await link(owner)
    expect(status(owner).invites).toHaveLength(8)
  })
})
