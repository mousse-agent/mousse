/**
 * Pair with IP through the daemon and a helper that lists `pair-with-ip` (pair-with-IP design §4): the host shows an
 * address and a code, the joiner types both, the host's owner allows.
 *
 * Inputs covered, by row: the helper without the feature; a code typed loosely; a typo in the secret part (a try
 * spent) and in the lookup part (no invitation, no try); a first-time device and a device paired before; its grant
 * committing or undone; two devices on one invitation, allowed at once; an answer refused for now (paused); a
 * device away when allowed; the joiner cancelling; the helper restarting; a completion seen by both the join's own
 * answer and the next start; a host first added over SSH; a daemon restart between enrollment and commit; a level
 * that cannot be saved, at Allow and at commit; a second Allow on one request; the joiner's helper exiting; the
 * window that made a code closing while it was made, or later (the code stays open); a computer name, with and
 * without `pair-with-ip-names` (the host's name given, a typed name dialled, a name nobody has).
 */
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import type { NodeId } from '../../src/shared/net'
import { accessPreset } from '../../src/shared/net/accessPresets'
import type { NetEngineDirectInvite } from '../../src/shared/netEngine/local'
import type { EnginePeerStore } from '../../src/mms/netEngine/store'
import { Fabric, deviceState, eventually, rowFor, type Computer } from './checks/harness'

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

type Invite = NetEngineDirectInvite & { code: string }

const invite = (owner: Computer): Promise<Invite> =>
  owner.dispatch('netEngine.invite', { kind: 'direct', way: 'lan' }, true) as Promise<Invite>

/** `caller` types `owner`'s address and `code` (as typed); answers the joiner's id for it. */
async function typeIn(caller: Computer, shown: Invite, code: string): Promise<string> {
  const answer = await caller.dispatch('netEngine.join.direct', { address: shown.address, code }, true)
  return answer.join as string
}

const joinOf = (on: Computer, join: string) => status(on).directJoins?.find((item) => item.join === join)

/** The request of `caller` on `owner`, once it shows. */
async function requestOf(owner: Computer, caller: Computer): Promise<string> {
  let request = ''
  await eventually(() => {
    request = status(owner).approvals.find((item) => item.identity === caller.endpoint)?.request ?? ''
    expect(request).not.toBe('')
  })
  return request
}

/** The access `on` saved for `node`, if any. */
function policyOf(on: Computer, node: NodeId | undefined): Record<string, unknown> | undefined {
  if (!node) return undefined
  return (
    on.mms.netEngine as unknown as { started: { rt: { policy: { list(): Array<Record<string, unknown>> } } } }
  ).started.rt.policy
    .list()
    .find((policy) => policy.node === node)
}

function peersOf(on: Computer) {
  return (on.mms.netEngine as unknown as { started: { peers: EnginePeerStore } }).started.peers
}

/** The pairing's port of on, to make one of its writes fail. */
function portOf(on: Computer): { applyAccess?: (node: NodeId, access: unknown) => void } {
  return (on.mms.netEngine as unknown as { started: { pairing: { port: { applyAccess?: (node: NodeId, access: unknown) => void } } } })
    .started.pairing.port
}

/** The pairing of `on`, to run what an inbound stream or a start runs. */
function pairingOf(on: Computer): { reconcileGrants(): Promise<void> } {
  return (on.mms.netEngine as unknown as { started: { pairing: { reconcileGrants(): Promise<void> } } }).started.pairing
}

/** "K7QM-2XPA-9RTE" as a person might type it: lowercase, spaces, O for 0 and l for 1. */
const loosely = (code: string): string => code.replace(/-/g, ' ').toLowerCase().replace(/0/g, 'o').replace(/1/g, 'l')

/** The code with one character changed at `at` (0-based, dashes counted). */
const typo = (code: string, at: number): string =>
  code.slice(0, at) + (code[at] === 'Z' ? 'Y' : 'Z') + code.slice(at + 1)

const VIEW = accessPreset('view').fields
const FULL = accessPreset('full').fields

describe('Pair with IP', { timeout: 120_000 }, () => {
  const fabric = new Fabric()
  fabric.network.minor = 2
  fabric.network.features = [...FEATURES]
  afterEach(() => {
    fabric.network.holdCommits = false
    fabric.network.provisionalUnnamed = undefined
  })
  afterAll(() => fabric.close(), 60_000)

  it('keeps the code out of the status: only the reply that made it, or the scoped call, has it', async () => {
    const owner = await computer(fabric, 'ip-secret-owner')
    const shown = await invite(owner)
    expect(shown.code).toMatch(/^[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}$/)
    expect(JSON.stringify(status(owner))).not.toContain(shown.code)
    expect(status(owner).directs?.[0]).toMatchObject({ invitation: shown.invitation, address: shown.address })
    expect(await owner.dispatch('netEngine.invite.code', { invitation: shown.invitation }, true)).toEqual({ code: shown.code })
  })

  it('shows a first-time device as paired only once its grant commits, at the level picked in its Allow', async () => {
    fabric.network.holdCommits = true
    const owner = await computer(fabric, 'ip-owner'),
      caller = await computer(fabric, 'ip-caller')
    const shown = await invite(owner)
    const join = await typeIn(caller, shown, loosely(shown.code))
    // The helper gets the canonical code, never the loose one.
    await eventually(() => expect(sent(caller, 'join.direct')[0]).toMatchObject({ code: shown.code }))
    const request = await requestOf(owner, caller)
    const approval = status(owner).approvals.find((item) => item.request === request)!
    expect(approval).toMatchObject({ kind: 'direct', state: 'connected', decision: 'pending' })
    await eventually(() => expect(joinOf(caller, join)).toMatchObject({ step: 'awaiting_approval' }))
    expect(joinOf(caller, join)!.shortId).toBe(approval.device)

    await owner.dispatch('netEngine.approve', { request, yes: true, access: VIEW }, true)
    // The level's role goes to the helper with the answer.
    expect(sent(owner, 'approval.answer')).toEqual([expect.objectContaining({ request, yes: true, role: 'view' })])
    await eventually(() => expect(status(owner).directs?.[0]?.enrolled).toMatchObject({ name: expect.any(String) }))
    // Provisional: no row, nothing shown as paired.
    expect(rowFor(owner, caller)).toBeUndefined()
    expect(status(owner).directs?.[0]?.enrolled?.node).toBeUndefined()

    owner.fake!.directCommit(caller.fake!)
    await eventually(() => expect(rowFor(owner, caller)).toMatchObject({ ways: 'in' }))
    const node = rowFor(owner, caller)!.localId
    expect(status(owner).directs?.[0]?.enrolled?.node).toBe(node)
    expect(policyOf(owner, node)).toMatchObject(VIEW)
    await eventually(() => {
      expect(joinOf(caller, join)?.done).toBeDefined()
      expect(rowFor(caller, owner)).toMatchObject({ state: 'connected', ways: 'out', receipt: shown.invitation })
    })
    await eventually(() => expect(sent(caller, 'join.ack')).toEqual([expect.objectContaining({ invitation: shown.invitation })]))
    await caller.dispatch('netEngine.join.direct.dismiss', { join }, true)
    expect(joinOf(caller, join)).toBeUndefined()
  })

  // The helper names no grant on a connection that comes up while its grant is provisional; the device's first stream
  // commits the grant and names it. That connection is the one the device keeps, so it must be served on it.
  it.each(['commit-first', 'stream-first'] as const)(
    'serves a first-time device on the connection it came up on before its grant committed (%s)',
    async (order) => {
      fabric.network.provisionalUnnamed = order
      const owner = await computer(fabric, `ip-unnamed-owner-${order}`),
        caller = await computer(fabric, `ip-unnamed-caller-${order}`)
      // As a phone does, the caller keeps the connection it paired on and dials no other.
      caller.fake!.hold('dial')
      const shown = await invite(owner)
      await typeIn(caller, shown, shown.code)
      await owner.dispatch('netEngine.approve', { request: await requestOf(owner, caller), yes: true, access: VIEW }, true)
      await eventually(() => expect(rowFor(owner, caller)).toMatchObject({ ways: 'in' }))
      const node = rowFor(owner, caller)!.localId
      expect(policyOf(owner, node)).toMatchObject(VIEW)
      // Served on that connection: Connected, never Offline until something restarts.
      await eventually(() => expect(deviceState(owner, node)).toBe('connected'))
      // And the device's own calls go through on it.
      await eventually(() => expect(caller.mms.netEngine.online(rowFor(caller, owner)!.localId)).toBe(true))
    }
  )

  // A device that held a grant already: the helper announces the connection it pairs on under that one, the first stream
  // commits the new grant and names it, and the connections under the old one close.
  it('serves a device that pairs again on the connection it paired on', async () => {
    fabric.network.provisionalUnnamed = 'commit-first'
    const owner = await computer(fabric, 'ip-twice-owner'),
      caller = await computer(fabric, 'ip-twice-caller')
    // As at the helper, a dial while that connection is up opens no other.
    caller.fake!.hold('dial')
    for (const access of [FULL, VIEW]) {
      const shown = await invite(owner)
      await typeIn(caller, shown, shown.code)
      await owner.dispatch('netEngine.approve', { request: await requestOf(owner, caller), yes: true, access }, true)
      await eventually(() => {
        expect(rowFor(owner, caller)).toMatchObject({ ways: 'in' })
        expect(policyOf(owner, rowFor(owner, caller)!.localId)).toMatchObject(access)
        expect(rowFor(caller, owner)).toMatchObject({ state: 'connected', ways: 'out', receipt: shown.invitation })
        expect(deviceState(owner, rowFor(owner, caller)!.localId)).toBe('connected')
        expect(caller.mms.netEngine.online(rowFor(caller, owner)!.localId)).toBe(true)
      })
    }
  })

  it('keeps a known device’s access through a re-pair it cancels, and changes it only when the new grant commits', async () => {
    const owner = await computer(fabric, 'ip-again-owner'),
      caller = await computer(fabric, 'ip-again-caller')
    const first = await invite(owner)
    await typeIn(caller, first, first.code)
    await owner.dispatch('netEngine.approve', { request: await requestOf(owner, caller), yes: true, access: FULL }, true)
    await eventually(() => expect(rowFor(owner, caller)).toBeDefined())
    const node = rowFor(owner, caller)!.localId
    await eventually(() => expect(policyOf(owner, node)).toMatchObject(FULL))

    fabric.network.holdCommits = true
    const second = await invite(owner)
    await typeIn(caller, second, second.code)
    await owner.dispatch('netEngine.approve', { request: await requestOf(owner, caller), yes: true, access: VIEW }, true)
    await eventually(() => expect(status(owner).directs?.find((item) => item.invitation === second.invitation)?.enrolled).toBeDefined())
    // Allowed and enrolled, not committed: the device keeps what it had.
    expect(policyOf(owner, node)).toMatchObject(FULL)
    owner.fake!.directUndo(caller.fake!)
    await eventually(() =>
      expect(status(owner).directs?.find((item) => item.invitation === second.invitation)).toMatchObject({ ended: 'cancelled' })
    )
    expect(policyOf(owner, node)).toMatchObject(FULL)
    expect(rowFor(owner, caller)?.localId).toBe(node)

    // A re-pair that commits is a new pairing (`replace`): a new row at the level picked for it, and the old row's
    // level goes with it, never carried over.
    const third = await invite(owner)
    await typeIn(caller, third, third.code)
    await owner.dispatch('netEngine.approve', { request: await requestOf(owner, caller), yes: true, access: VIEW }, true)
    await eventually(() => expect(status(owner).directs?.find((item) => item.invitation === third.invitation)?.enrolled).toBeDefined())
    expect(policyOf(owner, node)).toMatchObject(FULL)
    owner.fake!.directCommit(caller.fake!)
    await eventually(() => expect(rowFor(owner, caller)?.localId).not.toBe(node))
    const fresh = rowFor(owner, caller)!.localId
    await eventually(() => expect(policyOf(owner, fresh)).toMatchObject(VIEW))
    await eventually(() => expect(policyOf(owner, node)).toBeUndefined())
  })

  it('spends a try for a typo in the secret part, and none for one in the lookup part', async () => {
    const owner = await computer(fabric, 'ip-wrong-owner'),
      caller = await computer(fabric, 'ip-wrong-caller')
    const shown = await invite(owner)
    // Characters 5 to 12 are the secret: the code does not pass, one try goes, the code stays the same.
    const secret = await typeIn(caller, shown, typo(shown.code, 7))
    await eventually(() => expect(joinOf(caller, secret)).toMatchObject({ error: 'pairing_failed', attemptsLeft: 4 }))
    expect(status(owner).directs?.[0]).toMatchObject({ attemptsLeft: 4 })
    expect(await owner.dispatch('netEngine.invite.code', { invitation: shown.invitation }, true)).toEqual({ code: shown.code })
    // Characters 1 to 4 find the invitation: a typo there finds none and costs nothing.
    const lookup = await typeIn(caller, shown, typo(shown.code, 1))
    await eventually(() => expect(joinOf(caller, lookup)).toMatchObject({ error: 'invitation_invalid' }))
    expect(status(owner).directs?.[0]).toMatchObject({ attemptsLeft: 4 })
    // Not a code at all: refused here, nothing sent.
    await expect(caller.dispatch('netEngine.join.direct', { address: shown.address, code: 'K7QM-2XPA' }, true)).rejects.toThrow(
      /12-character code/
    )
    expect(sent(caller, 'join.direct')).toHaveLength(2)
  })

  it('removes the grant, and writes no row, when the level picked cannot be saved at commit', async () => {
    fabric.network.holdCommits = true
    const owner = await computer(fabric, 'ip-closed-owner'),
      caller = await computer(fabric, 'ip-closed-caller')
    const shown = await invite(owner)
    await typeIn(caller, shown, shown.code)
    await owner.dispatch('netEngine.approve', { request: await requestOf(owner, caller), yes: true, access: VIEW }, true)
    await eventually(() => expect(status(owner).directs?.[0]?.enrolled).toBeDefined())
    const port = portOf(owner)
    const apply = port.applyAccess
    port.applyAccess = () => {
      throw new Error('disk full')
    }
    const release = owner.fake!.hold('grant.remove')
    try {
      owner.fake!.directCommit(caller.fake!)
      await eventually(() => expect(owner.fake!.held('grant.remove')).toBe(1))
      // The removal is on its way: a reconciliation now (an inbound stream with no row starts one) writes no row.
      await pairingOf(owner).reconcileGrants()
      expect(rowFor(owner, caller)).toBeUndefined()
    } finally {
      port.applyAccess = apply
      release()
    }
    // Settled: the helper removed the grant, and the kept Allow went with it.
    await eventually(() => expect(fabric.network.holds(owner.endpoint, caller.endpoint)).toBe(false))
    await eventually(() => expect(peersOf(owner).directChoicesOf(shown.invitation)).toEqual([]))
    await pairingOf(owner).reconcileGrants()
    expect(rowFor(owner, caller)).toBeUndefined()
    expect(status(owner).directs?.[0]).toMatchObject({ ended: 'store_failed' })
    expect(sent(owner, 'grant.remove')).toHaveLength(1)
  })

  it('applies only the Allow kept for the device a committed grant is for, never one kept under its number for another', async () => {
    fabric.network.holdCommits = true
    const owner = await computer(fabric, 'ip-reused-owner'),
      caller = await computer(fabric, 'ip-reused-caller')
    const shown = await invite(owner)
    await typeIn(caller, shown, shown.code)
    await owner.dispatch('netEngine.approve', { request: await requestOf(owner, caller), yes: true, access: VIEW }, true)
    await eventually(() => expect(status(owner).directs?.[0]?.enrolled).toBeDefined())
    const peers = peersOf(owner)
    const live = peers.directChoicesOf(shown.invitation)[0]!
    // An Allow kept from before (an endpoint whose grant numbers started again, say) under the same number, for
    // another device, and found first.
    const previous = 'ab'.repeat(32)
    peers.dropDirectChoice(live.request)
    peers.addDirectChoice({ request: 'r-previous', invitation: 'i-previous', identity: previous, name: 'Previous device', access: FULL })
    peers.setDirectChoiceGrant('r-previous', live.grant!)
    peers.addDirectChoice({ request: live.request, invitation: live.invitation, identity: live.identity, name: live.name, access: VIEW })
    peers.setDirectChoiceGrant(live.request, live.grant!)
    owner.fake!.directCommit(caller.fake!)
    await eventually(() => expect(rowFor(owner, caller)).toBeDefined())
    expect(policyOf(owner, rowFor(owner, caller)?.localId)).toMatchObject(VIEW)
    expect(peers.all().some((row) => row.endpoint === previous)).toBe(false)
  })

  it('keeps the first Allow on a request: a second one, at once or later, is refused and changes nothing', async () => {
    const owner = await computer(fabric, 'ip-first-owner'),
      caller = await computer(fabric, 'ip-first-caller')
    const shown = await invite(owner)
    await typeIn(caller, shown, shown.code)
    const request = await requestOf(owner, caller)
    owner.fake!.directAway(caller.fake!)
    await eventually(() => expect(status(owner).approvals[0]).toMatchObject({ state: 'away' }))
    // Two windows answer at once.
    const answers = await Promise.allSettled([
      owner.dispatch('netEngine.approve', { request, yes: true, access: VIEW }, true),
      owner.dispatch('netEngine.approve', { request, yes: true, access: FULL }, true)
    ])
    expect(answers.map((answer) => answer.status)).toEqual(['fulfilled', 'rejected'])
    // And once more, later.
    await expect(owner.dispatch('netEngine.approve', { request, yes: true, access: FULL }, true)).rejects.toThrow(/Allowed already/)
    expect(sent(owner, 'approval.answer')).toHaveLength(1)
    expect(status(owner).approvals).toEqual([expect.objectContaining({ request, decision: 'allowed' })])

    owner.fake!.directBack(caller.fake!)
    await eventually(() => expect(rowFor(owner, caller)).toBeDefined())
    await eventually(() => expect(policyOf(owner, rowFor(owner, caller)!.localId)).toMatchObject(VIEW))
  })
})
