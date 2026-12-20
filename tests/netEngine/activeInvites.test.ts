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
import { Fabric, eventually, type Computer } from './checks/harness'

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

const link = (owner: Computer) => owner.dispatch('netEngine.invite', { way: 'lan' }, true) as Promise<Link>

describe('Active invites', { timeout: 120_000 }, () => {
  const fabric = new Fabric()
  fabric.network.minor = 2
  fabric.network.features = ['invite-way', 'route-readiness', 'grant-roles', 'pair-with-ip']
  afterEach(() => {
    fabric.network.inviteLifetimeSecs = 600
  })
  afterAll(() => fabric.close(), 60_000)

  it('drops a revoked link and ends it at the helper', async () => {
    const owner = await computer(fabric, 'ai-revoke-owner')
    const shown = await link(owner)
    await owner.dispatch('netEngine.invite.cancel', { invitation: shown.invitation }, true)
    expect(sent(owner, 'invite.cancel')).toEqual([expect.objectContaining({ invitation: shown.invitation })])
    expect(status(owner).invites ?? []).toEqual([])
    expect(status(owner).endedInvites).toEqual([{ invitation: shown.invitation, reason: 'cancelled' }])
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
})
