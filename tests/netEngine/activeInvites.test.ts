/**
 * Active invites through the daemon and the fake helper: a code-free pairing link (kind 1) stays open after the
 * window that made it closes, until it is used, expires or is revoked. The status lists it without its link; Copy
 * gets the link from a scoped call; at most `maxOpenInvites` are open at once.
 *
 * Inputs covered, by row: the window closing while the link is made and after; the link used by a device the owner
 * allowed; revoked; expired with nobody asking, and expired while a device's request on it waits; one more than the
 * cap, links and Pair with IP codes together.
 */
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { dispatchMethod } from '../../src/mms/protocol/handlers'
import { NET_LOCAL_CAPABILITY } from '../../src/shared/net/local'
import { accessPreset } from '../../src/shared/net/accessPresets'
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
  })

  it('drops a revoked link and ends it at the helper', async () => {
    const owner = await computer(fabric, 'ai-revoke-owner')
    const shown = await link(owner)
    await owner.dispatch('netEngine.invite.cancel', { invitation: shown.invitation }, true)
    expect(sent(owner, 'invite.cancel')).toEqual([expect.objectContaining({ invitation: shown.invitation })])
    expect(status(owner).invites ?? []).toEqual([])
  })

  it('revokes a link whose device the owner refused, so it cannot be tried again', async () => {
    const owner = await computer(fabric, 'ai-refuse-owner'),
      caller = await computer(fabric, 'ai-refuse-caller')
    const shown = await link(owner)
    caller.dispatch('netEngine.join', { ticket: shown.uri }, true).catch(() => undefined)
    const request = await askOn(owner, shown.invitation)
    await owner.dispatch('netEngine.approve', { request, yes: false }, true)
    expect(sent(owner, 'invite.cancel')).toEqual([expect.objectContaining({ invitation: shown.invitation })])
    expect(status(owner).invites ?? []).toEqual([])
  })

  it('drops a link at its expiry, but not while a device asking on it waits for Allow', async () => {
    // Long enough for the request to show first, short enough to wait for.
    fabric.network.inviteLifetimeSecs = 5
    const owner = await computer(fabric, 'ai-expire-owner'),
      caller = await computer(fabric, 'ai-expire-caller')
    const quiet = await link(owner)
    const asked = await link(owner)
    caller.dispatch('netEngine.join', { ticket: asked.uri }, true).catch(() => undefined)
    const request = await askOn(owner, asked.invitation)
    // Past both expiries: the one nobody used goes; the one with a request stays until it is answered.
    await eventually(() =>
      expect(status(owner).invites?.map((item) => item.invitation)).toEqual([asked.invitation])
    , 20_000)
    expect(quiet.expiresAt).toBeDefined()
    await owner.dispatch('netEngine.approve', { request, yes: false }, true)
    expect(status(owner).invites ?? []).toEqual([])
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
