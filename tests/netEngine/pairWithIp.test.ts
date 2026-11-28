/**
 * Pair with IP through the daemon and a helper that lists `pair-with-ip` (pair-with-IP design §4): the host shows an
 * address and a code, the joiner types both, the host's owner allows. Only with the feature; the code typed loosely
 * still works; a wrong code costs one try and keeps the code; a request allowed while its device is away stays as
 * "allowed", with the same id, through a window closing, until the device is back; a cancel ends the host's prompt;
 * a pairing finished while the app was closed gets its row at the next start and is acknowledged once.
 */
import { afterAll, describe, expect, it } from 'vitest'
import type { NetEngineDirectInvite } from '../../src/shared/netEngine/local'
import { Fabric, eventually, rowFor, type Computer } from './checks/harness'

const FEATURES = ['invite-way', 'route-readiness', 'grant-roles', 'pair-with-ip']

let made = 0

/** A computer with a LAN address of its own, which its Pair with IP invitation shows. */
function computer(fabric: Fabric, name: string): Promise<Computer> {
  const identity = Buffer.from(`endpoint-${name}`).toString('hex')
  fabric.network.routes.set(identity, [`tcp://192.168.71.${++made}:47100`])
  fabric.network.ports.set(identity, 47100)
  return fabric.computer(name)
}

function sent(computer: Computer, op: string): Array<Record<string, unknown>> {
  return (computer.fake?.requests ?? []).filter((message) => message.op === op)
}

const status = (on: Computer) => on.mms.netEngine.status()

/** `caller` types `owner`'s address and `code` (as typed); answers the joiner's id for it. */
async function typeIn(caller: Computer, invite: NetEngineDirectInvite, code: string): Promise<string> {
  const answer = await caller.dispatch('netEngine.join.direct', { address: invite.address, code }, true)
  return answer.join as string
}

const joinOf = (on: Computer, join: string) => status(on).directJoins?.find((item) => item.join === join)

/** "K7QM-2XPA-9RTE" as a person might type it: lowercase, spaces, O for 0 and l for 1. */
const loosely = (code: string): string =>
  code
    .replace(/-/g, ' ')
    .toLowerCase()
    .replace(/0/g, 'o')
    .replace(/1/g, 'l')

describe('Pair with IP', () => {
  const fabric = new Fabric()
  fabric.network.minor = 2
  fabric.network.features = [...FEATURES]
  afterAll(() => fabric.close(), 60_000)

  it('is refused, with nothing sent to the helper, when the helper does not list pair-with-ip', async () => {
    const plain = new Fabric()
    plain.network.minor = 2
    plain.network.features = ['invite-way', 'grant-roles']
    try {
      const owner = await computer(plain, 'ip-plain-owner')
      await expect(owner.dispatch('netEngine.invite', { kind: 'direct', way: 'lan' }, true)).rejects.toThrow(
        /Update networking/
      )
      await expect(
        owner.dispatch('netEngine.join.direct', { address: '192.168.1.20:47100', code: 'K7QM-2XPA-9RTE' }, true)
      ).rejects.toThrow(/Update networking/)
      expect(sent(owner, 'invite.create')).toEqual([])
      expect(sent(owner, 'join.direct')).toEqual([])
      // Startup asks for no Pair with IP completions either.
      expect(sent(owner, 'join.status').filter((message) => message.ticket_hash === undefined)).toEqual([])
    } finally {
      await plain.close()
    }
  })

  it('pairs with a code typed loosely: the host shows the device id, Allow lets it in, the joiner uses the host', async () => {
    const owner = await computer(fabric, 'ip-owner'),
      caller = await computer(fabric, 'ip-caller')
    const invite = (await owner.dispatch('netEngine.invite', { kind: 'direct', way: 'lan' }, true)) as NetEngineDirectInvite
    expect(invite).toMatchObject({ way: 'lan', address: expect.stringMatching(/^192\.168\.71\.\d+:47100$/), attemptsLeft: 5 })
    expect(invite.code).toMatch(/^[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}$/)
    expect(status(owner).directs?.[0]).toMatchObject({ invitation: invite.invitation, code: invite.code })

    const join = await typeIn(caller, invite, loosely(invite.code))
    // The helper gets the canonical code, never the loose one.
    await eventually(() =>
      expect(sent(caller, 'join.direct')[0]).toMatchObject({ address: invite.address, code: invite.code })
    )
    await eventually(() => expect(status(owner).approvals).toHaveLength(1))
    const [approval] = status(owner).approvals
    expect(approval).toMatchObject({ kind: 'direct', state: 'connected', decision: 'pending', invitation: invite.invitation })
    // Both computers show the same short id: the host's prompt, the joiner's "Waiting for Allow".
    await eventually(() => expect(joinOf(caller, join)).toMatchObject({ step: 'awaiting_approval' }))
    expect(joinOf(caller, join)!.shortId).toBe(approval!.device)

    await owner.dispatch('netEngine.approve', { request: approval!.request, yes: true }, true)
    await eventually(() => {
      expect(joinOf(caller, join)?.done).toMatchObject({ name: expect.any(String) })
      expect(rowFor(caller, owner)).toMatchObject({ state: 'connected', ways: 'out', receipt: invite.invitation })
      expect(rowFor(owner, caller)).toMatchObject({ ways: 'in' })
    })
    expect(status(owner).approvals).toEqual([])
    expect(status(owner).directs?.find((item) => item.invitation === invite.invitation)?.enrolled).toMatchObject({
      node: rowFor(owner, caller)!.localId
    })
    // The completion is acknowledged, once.
    await eventually(() => expect(sent(caller, 'join.ack')).toEqual([expect.objectContaining({ invitation: invite.invitation })]))
    // The dialog dismisses the outcome once shown.
    await caller.dispatch('netEngine.join.direct.dismiss', { join }, true)
    expect(joinOf(caller, join)).toBeUndefined()
  })

  it('takes one try for a wrong code, keeps the code shown, and says the tries left on both computers', async () => {
    const owner = await computer(fabric, 'ip-wrong-owner'),
      caller = await computer(fabric, 'ip-wrong-caller')
    const invite = (await owner.dispatch('netEngine.invite', { kind: 'direct', way: 'lan' }, true)) as NetEngineDirectInvite
    const wrong = invite.code.startsWith('Z') ? 'Y' + invite.code.slice(1) : 'Z' + invite.code.slice(1)
    const join = await typeIn(caller, invite, wrong)
    await eventually(() => expect(joinOf(caller, join)).toMatchObject({ error: 'pairing_failed', attemptsLeft: 4 }))
    expect(status(owner).directs?.[0]).toMatchObject({ code: invite.code, attemptsLeft: 4 })
    expect(status(owner).approvals).toEqual([])
    // Not a code at all: refused here, no try spent, nothing sent.
    await expect(caller.dispatch('netEngine.join.direct', { address: invite.address, code: 'K7QM-2XPA' }, true)).rejects.toThrow(
      /12-character code/
    )
    expect(sent(caller, 'join.direct')).toHaveLength(1)
  })

  it('keeps a request allowed while its device is away, with the same id, through its window closing, until it is back', async () => {
    const owner = await computer(fabric, 'ip-away-owner'),
      caller = await computer(fabric, 'ip-away-caller')
    const invite = (await owner.dispatch('netEngine.invite', { kind: 'direct', way: 'lan' }, true)) as NetEngineDirectInvite
    const join = await typeIn(caller, invite, invite.code)
    await eventually(() => expect(status(owner).approvals).toHaveLength(1))
    const request = status(owner).approvals[0]!.request

    owner.fake!.directAway(caller.fake!)
    await eventually(() => expect(status(owner).approvals[0]).toMatchObject({ request, state: 'away', decision: 'pending' }))
    await eventually(() => expect(joinOf(caller, join)).toMatchObject({ step: 'reconnecting' }))

    await owner.dispatch('netEngine.approve', { request, yes: true }, true)
    // Re-sent by the helper with the same id: still one prompt, now allowed.
    await eventually(() => expect(status(owner).approvals).toEqual([expect.objectContaining({ request, state: 'away', decision: 'allowed' })]))
    // The window that showed the code closes (an app restart): the invitation stays open for the device.
    await owner.mms.netEngine.cancelInvite(invite.invitation)
    expect(sent(owner, 'invite.cancel')).toEqual([])
    expect(status(owner).approvals).toEqual([expect.objectContaining({ request, decision: 'allowed' })])
    expect(status(owner).directs?.map((item) => item.invitation)).toEqual([invite.invitation])

    owner.fake!.directBack(caller.fake!)
    await eventually(() => {
      expect(status(owner).approvals).toEqual([])
      expect(rowFor(caller, owner)).toMatchObject({ state: 'connected', ways: 'out' })
      expect(joinOf(caller, join)?.done).toBeDefined()
    })
  })

  it('ends the host prompt when the joiner cancels, and the join ends cancelled', async () => {
    const owner = await computer(fabric, 'ip-cancel-owner'),
      caller = await computer(fabric, 'ip-cancel-caller')
    const invite = (await owner.dispatch('netEngine.invite', { kind: 'direct', way: 'lan' }, true)) as NetEngineDirectInvite
    const join = await typeIn(caller, invite, invite.code)
    await eventually(() => expect(status(owner).approvals).toHaveLength(1))
    await eventually(() => expect(joinOf(caller, join)?.flow).toBeDefined())
    await caller.dispatch('netEngine.join.direct.cancel', { join }, true)
    expect(sent(caller, 'join.direct.cancel')).toEqual([expect.objectContaining({ flow: joinOf(caller, join)!.flow })])
    await eventually(() => {
      expect(status(owner).approvals).toEqual([])
      expect(joinOf(caller, join)).toMatchObject({ error: 'cancelled' })
    })
    expect(rowFor(caller, owner)).toBeUndefined()
  })

  it('gives a pairing finished while the app was closed its row at the next start, and acknowledges it once', async () => {
    const owner = await computer(fabric, 'ip-later-owner'),
      caller = await computer(fabric, 'ip-later-caller')
    const invitation = 'ab'.repeat(16)
    // The helper finished a recovery while the app was away: the pin and the completion record are kept.
    fabric.network.grant(owner.endpoint, caller.endpoint)
    fabric.network.peer(caller.endpoint, owner.endpoint)
    fabric.network.directDone.set(caller.endpoint, [{ invitation, identity: owner.endpoint, name: 'Studio', role: 'owner' }])

    await fabric.restartEngine(caller)
    await eventually(() => expect(rowFor(caller, owner)).toMatchObject({ name: 'Studio', receipt: invitation, ways: 'out' }))
    await eventually(() => expect(sent(caller, 'join.ack')).toEqual([expect.objectContaining({ invitation })]))
    expect(fabric.network.directDone.get(caller.endpoint)).toEqual([])

    // The next start finds nothing to add.
    await fabric.restartEngine(caller)
    await eventually(() =>
      expect(sent(caller, 'join.status').filter((message) => message.ticket_hash === undefined).length).toBeGreaterThan(0)
    )
    expect(sent(caller, 'join.ack')).toEqual([])
    expect(caller.mms.netEngine.status().devices.filter((device) => device.name === 'Studio')).toHaveLength(1)
  })
})
