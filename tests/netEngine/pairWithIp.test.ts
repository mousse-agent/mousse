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
import { fingerprintOf } from '../../src/mms/netEngine/pairing'
import { dispatchMethod } from '../../src/mms/protocol/handlers'
import { NET_LOCAL_CAPABILITY } from '../../src/shared/net/local'
import type { NodeId } from '../../src/shared/net'
import { accessPreset } from '../../src/shared/net/accessPresets'
import type { NetEngineDirectInvite } from '../../src/shared/netEngine/local'
import type { EnginePeerStore } from '../../src/mms/netEngine/store'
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

/**
 * Two round trips to `on`'s helper: every event and reply the helper sent before is handled by then, and every
 * request the app made while handling them has reached the helper (the channel keeps order both ways).
 */
async function settled(on: Computer): Promise<void> {
  const helper = on.mms.netEngine.currentHelper()!
  await helper.request('grants.list')
  await helper.request('grants.list')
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
  })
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
      expect(sent(owner, 'join.status').filter((message) => message.ticket_hash === undefined)).toEqual([])
    } finally {
      await plain.close()
    }
  })

  it('gives no computer name, and dials none, where the helper doesn’t list pair-with-ip-names', async () => {
    const owner = await computer(fabric, 'ip-nameless-owner'),
      caller = await computer(fabric, 'ip-nameless-caller')
    // The helper reads a name (it gives one from minor 3), but doesn't say it dials names.
    fabric.network.hostNames.set(owner.endpoint, 'nameless-owner')
    const shown = await invite(owner)
    expect(shown.hostName).toBeUndefined()
    expect(status(owner).directs?.find((item) => item.invitation === shown.invitation)?.hostName).toBeUndefined()
    await expect(
      caller.dispatch('netEngine.join.direct', { address: 'nameless-owner:47100', code: shown.code }, true)
    ).rejects.toThrow(/Type its IP address/)
    expect(sent(caller, 'join.direct')).toEqual([])
  })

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

  it('leaves nothing behind when a first-time device cancels before its grant commits', async () => {
    fabric.network.holdCommits = true
    const owner = await computer(fabric, 'ip-undo-owner'),
      caller = await computer(fabric, 'ip-undo-caller')
    const shown = await invite(owner)
    await typeIn(caller, shown, shown.code)
    await owner.dispatch('netEngine.approve', { request: await requestOf(owner, caller), yes: true, access: VIEW }, true)
    await eventually(() => expect(status(owner).directs?.[0]?.enrolled).toBeDefined())
    // The Allow is kept on disk with the grant it enrolled; nothing else is written.
    const kept = peersOf(owner).directChoiceFor(shown.invitation, caller.endpoint)
    expect(kept).toMatchObject({ access: VIEW, grant: expect.any(String) })

    owner.fake!.directUndo(caller.fake!)
    await eventually(() => expect(status(owner).directs?.[0]).toMatchObject({ ended: 'cancelled' }))
    expect(status(owner).directs?.[0]?.enrolled).toBeUndefined()
    expect(rowFor(owner, caller)).toBeUndefined()
    expect(sent(owner, 'grant.remove')).toEqual([])
    expect(peersOf(owner).directChoiceByGrant(kept!.grant!)).toBeUndefined()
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

  it('gives each of two devices allowed at once only its own level; the one the helper takes is let in', async () => {
    const owner = await computer(fabric, 'ip-two-owner'),
      first = await computer(fabric, 'ip-two-first'),
      second = await computer(fabric, 'ip-two-second')
    const shown = await invite(owner)
    await typeIn(first, shown, shown.code)
    const firstRequest = await requestOf(owner, first)
    await typeIn(second, shown, shown.code)
    const secondRequest = await requestOf(owner, second)
    // Both shown: either can be allowed.
    expect(status(owner).approvals.map((item) => item.request).sort()).toEqual([firstRequest, secondRequest].sort())

    const answers = await Promise.allSettled([
      owner.dispatch('netEngine.approve', { request: firstRequest, yes: true, access: VIEW }, true),
      owner.dispatch('netEngine.approve', { request: secondRequest, yes: true, access: FULL }, true)
    ])
    expect(answers.map((answer) => answer.status)).toEqual(['fulfilled', 'rejected'])
    await eventually(() => expect(rowFor(owner, first)).toBeDefined())
    expect(policyOf(owner, rowFor(owner, first)!.localId)).toMatchObject(VIEW)
    expect(rowFor(owner, second)).toBeUndefined()
    await eventually(() => expect(status(owner).approvals).toEqual([]))
  })

  it('keeps a request the helper refused to answer for now, and Allow works once it can', async () => {
    const owner = await computer(fabric, 'ip-paused-owner'),
      caller = await computer(fabric, 'ip-paused-caller')
    const shown = await invite(owner)
    await typeIn(caller, shown, shown.code)
    const request = await requestOf(owner, caller)
    owner.fake!.pause('removal')
    await expect(owner.dispatch('netEngine.approve', { request, yes: true, access: VIEW }, true)).rejects.toThrow()
    expect(status(owner).approvals).toEqual([expect.objectContaining({ request, decision: 'pending' })])
    owner.fake!.resume()
    await owner.dispatch('netEngine.approve', { request, yes: true, access: VIEW }, true)
    await eventually(() => expect(rowFor(owner, caller)).toBeDefined())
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

  it('keeps a request allowed while its device is away, with the same id, through its window closing, until it is back', async () => {
    const owner = await computer(fabric, 'ip-away-owner'),
      caller = await computer(fabric, 'ip-away-caller')
    const shown = await invite(owner)
    const join = await typeIn(caller, shown, shown.code)
    const request = await requestOf(owner, caller)

    owner.fake!.directAway(caller.fake!)
    await eventually(() => expect(status(owner).approvals[0]).toMatchObject({ request, state: 'away', decision: 'pending' }))
    await eventually(() => expect(joinOf(caller, join)).toMatchObject({ step: 'reconnecting' }))

    await owner.dispatch('netEngine.approve', { request, yes: true, access: VIEW }, true)
    await eventually(() => expect(status(owner).approvals).toEqual([expect.objectContaining({ request, state: 'away', decision: 'allowed' })]))
    expect(sent(owner, 'invite.cancel')).toEqual([])

    owner.fake!.directBack(caller.fake!)
    await eventually(() => {
      expect(status(owner).approvals).toEqual([])
      expect(rowFor(caller, owner)).toMatchObject({ state: 'connected', ways: 'out' })
      expect(joinOf(caller, join)?.done).toBeDefined()
      expect(policyOf(owner, rowFor(owner, caller)?.localId)).toMatchObject(VIEW)
    })
  })

  it('ends the host prompt when the joiner cancels, and the join ends cancelled', async () => {
    const owner = await computer(fabric, 'ip-cancel-owner'),
      caller = await computer(fabric, 'ip-cancel-caller')
    const shown = await invite(owner)
    const join = await typeIn(caller, shown, shown.code)
    await requestOf(owner, caller)
    await eventually(() => expect(joinOf(caller, join)?.flow).toBeDefined())
    await caller.dispatch('netEngine.join.direct.cancel', { join }, true)
    expect(sent(caller, 'join.direct.cancel')).toEqual([expect.objectContaining({ flow: joinOf(caller, join)!.flow })])
    await eventually(() => {
      expect(status(owner).approvals).toEqual([])
      expect(joinOf(caller, join)).toMatchObject({ error: 'cancelled' })
    })
    expect(rowFor(caller, owner)).toBeUndefined()
  })

  it('ends the host’s prompts and codes when its helper restarts: the new helper knows none of them', async () => {
    const owner = await computer(fabric, 'ip-restart-owner'),
      caller = await computer(fabric, 'ip-restart-caller')
    const shown = await invite(owner)
    await typeIn(caller, shown, shown.code)
    await requestOf(owner, caller)
    await fabric.restartHelper(owner)
    await eventually(() => {
      expect(status(owner).approvals).toEqual([])
      expect(status(owner).directs?.[0]).toMatchObject({ invitation: shown.invitation, ended: 'restarted' })
    })
    expect(await owner.dispatch('netEngine.invite.code', { invitation: shown.invitation }, true)).toEqual({ code: null })
  })

  it('gives a pairing finished while the app was closed its row at the next start, and acknowledges it once', async () => {
    const owner = await computer(fabric, 'ip-later-owner'),
      caller = await computer(fabric, 'ip-later-caller')
    const invitation = 'ab'.repeat(16)
    const done = { invitation, identity: owner.endpoint, name: 'Studio', role: 'owner' }
    // The helper finished a recovery while the app was away: the pin and the completion record are kept.
    fabric.network.grant(owner.endpoint, caller.endpoint)
    fabric.network.peer(caller.endpoint, owner.endpoint)
    fabric.network.directDone.set(caller.endpoint, [done])

    await fabric.restartEngine(caller)
    // The recovery's own end comes too: one acknowledgement for both.
    caller.fake!.emit({ ev: 'join.direct.ended', flow: 'f99', ...done, already: false, conn: null })
    await eventually(() => expect(rowFor(caller, owner)).toMatchObject({ name: 'Studio', receipt: invitation, ways: 'out' }))
    await eventually(() => expect(fabric.network.directDone.get(caller.endpoint)).toEqual([]))
    caller.fake!.emit({ ev: 'join.direct.ended', flow: 'f100', ...done, already: false, conn: null })
    await settled(caller)
    expect(sent(caller, 'join.ack')).toEqual([expect.objectContaining({ invitation })])

    // The next start finds nothing to add.
    await fabric.restartEngine(caller)
    await eventually(() =>
      expect(sent(caller, 'join.status').filter((message) => message.ticket_hash === undefined).length).toBeGreaterThan(0)
    )
    // Its answer handled, and any acknowledgement it led to sent.
    await settled(caller)
    expect(sent(caller, 'join.ack')).toEqual([])
    expect(caller.mms.netEngine.status().devices.filter((device) => device.name === 'Studio')).toHaveLength(1)
  })

  it('takes up a QR join left at its consent one way, as Pair with IP pairs: no grant back, no pairback', async () => {
    const owner = await computer(fabric, 'ip-consent-owner'),
      caller = await computer(fabric, 'ip-consent-caller')
    // A QR code's Connect (both ways) cut short at its consent.
    const consent = peersOf(caller).add({
      endpoint: owner.endpoint,
      fingerprint: fingerprintOf(owner.endpoint),
      grant: '',
      name: 'Studio',
      state: 'consented',
      receipt: 'cd'.repeat(16),
      invitation: 'cd'.repeat(16),
      pairedAt: Date.now()
    })
    const invitation = 'ef'.repeat(16)
    fabric.network.grant(owner.endpoint, caller.endpoint)
    fabric.network.peer(caller.endpoint, owner.endpoint)
    caller.fake!.emit({ ev: 'join.direct.ended', flow: 'f7', invitation, identity: owner.endpoint, name: 'Studio', role: 'owner', already: false, conn: null })
    await eventually(() =>
      expect(rowFor(caller, owner)).toMatchObject({ localId: consent.localId, state: 'connected', receipt: invitation, ways: 'out' })
    )
    await settled(caller)
    expect(sent(caller, 'grant.add')).toEqual([])
    expect(fabric.network.holds(caller.endpoint, owner.endpoint)).toBe(false)
  })

  it('turns a host first added over SSH into an ordinary pairing, not one left connecting', async () => {
    const owner = await computer(fabric, 'ip-ssh-owner'),
      caller = await computer(fabric, 'ip-ssh-caller')
    const added = peersOf(caller).add({
      endpoint: owner.endpoint,
      fingerprint: fingerprintOf(owner.endpoint),
      grant: '',
      name: 'Studio box',
      state: 'ssh_granted',
      source: 'ssh',
      pairedAt: Date.now()
    })
    const shown = await invite(owner)
    await typeIn(caller, shown, shown.code)
    await owner.dispatch('netEngine.approve', { request: await requestOf(owner, caller), yes: true }, true)
    // A ceremony: a fresh row, and the SSH row gives way (rule 7), not converted in place.
    await eventually(() => {
      const row = rowFor(caller, owner)
      expect(row?.localId).not.toBe(added.localId)
      expect(row).toMatchObject({ state: 'connected', receipt: shown.invitation })
      expect(row?.source ?? null).toBeNull()
    })
    await eventually(() => expect(peersOf(caller).get(added.localId)?.state ?? 'removed').toBe('removed'))
  })
  it('keeps the level picked through a restart between enrollment and commit', async () => {
    fabric.network.holdCommits = true
    const owner = await computer(fabric, 'ip-restart2-owner'),
      caller = await computer(fabric, 'ip-restart2-caller')
    const shown = await invite(owner)
    await typeIn(caller, shown, shown.code)
    await owner.dispatch('netEngine.approve', { request: await requestOf(owner, caller), yes: true, access: FULL }, true)
    await eventually(() => expect(status(owner).directs?.[0]?.enrolled).toBeDefined())
    // The daemon and its helper start again; the provisional grant is stored with the grant table. Full control,
    // not the View and chat a commit with no kept Allow gets.
    await fabric.restartEngine(owner)
    owner.fake!.directCommit(caller.fake!)
    await eventually(() => expect(rowFor(owner, caller)).toBeDefined())
    expect(policyOf(owner, rowFor(owner, caller)!.localId)).toMatchObject(FULL)
    expect(peersOf(owner).directChoicesOf(shown.invitation)).toEqual([])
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

  it('lets a grant in at the level picked when a reconciliation sees it before its commit is handled', async () => {
    fabric.network.holdCommits = true
    const owner = await computer(fabric, 'ip-early-owner'),
      caller = await computer(fabric, 'ip-early-caller')
    const shown = await invite(owner)
    await typeIn(caller, shown, shown.code)
    await owner.dispatch('netEngine.approve', { request: await requestOf(owner, caller), yes: true, access: FULL }, true)
    await eventually(() => expect(status(owner).directs?.[0]?.enrolled).toBeDefined())
    // The commit's event never reaches the app (as when the app was stopped then): only the grant list shows it.
    const fake = owner.fake! as unknown as { event(event: Record<string, unknown>): void }
    const event = fake.event.bind(fake)
    fake.event = (sent) => (sent.ev === 'grant.committed' ? undefined : event(sent))
    owner.fake!.directCommit(caller.fake!)
    await pairingOf(owner).reconcileGrants()
    expect(policyOf(owner, rowFor(owner, caller)?.localId)).toMatchObject(FULL)
    expect(peersOf(owner).directChoicesOf(shown.invitation)).toEqual([])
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

  it('sends no Allow it could not keep on disk', async () => {
    const owner = await computer(fabric, 'ip-nowrite-owner'),
      caller = await computer(fabric, 'ip-nowrite-caller')
    const shown = await invite(owner)
    await typeIn(caller, shown, shown.code)
    const request = await requestOf(owner, caller)
    const peers = peersOf(owner)
    const add = peers.addDirectChoice.bind(peers)
    peers.addDirectChoice = () => {
      throw new Error('disk full')
    }
    try {
      await expect(owner.dispatch('netEngine.approve', { request, yes: true, access: VIEW }, true)).rejects.toThrow()
    } finally {
      peers.addDirectChoice = add
    }
    expect(sent(owner, 'approval.answer')).toEqual([])
    expect(status(owner).approvals).toEqual([expect.objectContaining({ request, decision: 'pending' })])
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

  it('shows a join the helper dropped by exiting as connection lost', async () => {
    const owner = await computer(fabric, 'ip-exit-owner'),
      caller = await computer(fabric, 'ip-exit-caller')
    const shown = await invite(owner)
    const join = await typeIn(caller, shown, shown.code)
    await requestOf(owner, caller)
    // Back once the old helper's channel closed (its requests, this join's too, refused) and a new one runs.
    await fabric.restartHelper(caller)
    await settled(caller)
    expect(joinOf(caller, join)).toMatchObject({ error: 'connection_lost' })
  })
  it('keeps a Pair with IP code open after the window that made it closes, during or after it is made', async () => {
    const owner = await computer(fabric, 'ip-window-owner')
    const make = (lifetime: AbortSignal) =>
      dispatchMethod(
        {
          mms: owner.mms,
          connection: {
            id: 'settings-ip',
            clientType: 'gui',
            capabilities: new Set([NET_LOCAL_CAPABILITY]),
            binding: { profileId: owner.mms.profileId, epoch: 1 },
            lifetime
          },
          globalSequence: () => 0
        },
        'netEngine.invite',
        { kind: 'direct', way: 'lan' }
      ) as Promise<Invite>
    // Closed while the helper makes it, and closed after: both stay open, in Active invites, until used or revoked.
    const release = owner.fake!.hold('invite.create')
    const during = new AbortController()
    const first = make(during.signal)
    await eventually(() => expect(owner.fake!.held('invite.create')).toBe(1))
    during.abort()
    release()
    const made = await first
    const after = new AbortController()
    const second = await make(after.signal)
    after.abort()
    await settled(owner)
    expect(sent(owner, 'invite.cancel')).toEqual([])
    expect(status(owner).invites?.map((item) => item.invitation).sort()).toEqual([made.invitation, second.invitation].sort())
    expect(await owner.dispatch('netEngine.invite.code', { invitation: made.invitation }, true)).toEqual({ code: made.code })
  })
})

describe('Pair with IP by computer name', { timeout: 120_000 }, () => {
  const fabric = new Fabric()
  fabric.network.minor = 2
  fabric.network.features = [...FEATURES, 'pair-with-ip-names']
  afterAll(() => fabric.close(), 60_000)

  it('gives the host’s name with its code, and a joiner that types it pairs with that computer', async () => {
    const owner = await computer(fabric, 'ip-named-owner'),
      caller = await computer(fabric, 'ip-named-caller')
    fabric.network.hostNames.set(owner.endpoint, 'named-owner')
    // The dialogs show names only where the status lists the feature.
    expect(status(owner).features).toContain('pair-with-ip-names')
    expect(status(caller).features).toContain('pair-with-ip-names')
    const shown = await invite(owner)
    expect(shown.hostName).toBe('named-owner')
    expect(status(owner).directs?.find((item) => item.invitation === shown.invitation)?.hostName).toBe('named-owner')
    const port = shown.address.slice(shown.address.lastIndexOf(':') + 1)
    const answer = await caller.dispatch('netEngine.join.direct', { address: `named-owner:${port}`, code: shown.code }, true)
    const join = answer.join as string
    // Sent as typed: the helper resolves the name.
    await eventually(() =>
      expect(sent(caller, 'join.direct')).toEqual([expect.objectContaining({ address: `named-owner:${port}` })])
    )
    const request = await requestOf(owner, caller)
    await owner.dispatch('netEngine.approve', { request, yes: true, access: VIEW }, true)
    await eventually(() => {
      expect(joinOf(caller, join)?.done).toBeDefined()
      expect(rowFor(caller, owner)).toMatchObject({ state: 'connected', receipt: shown.invitation })
    })
  })

  it('passes the longest name the helper takes to the helper, and refuses anything longer', async () => {
    const caller = await computer(fabric, 'ip-long-name-caller')
    const longest = [63, 63, 63, 61].map((length, i) => 'abcd'[i]!.repeat(length)).join('.')
    const address = `${longest}:47100`
    expect(address).toHaveLength(259)
    await caller.dispatch('netEngine.join.direct', { address, code: 'K7QM-2XPA-9RTE' }, true)
    await eventually(() => expect(sent(caller, 'join.direct')).toEqual([expect.objectContaining({ address })]))
    await expect(
      caller.dispatch('netEngine.join.direct', { address: `${longest}:471000`, code: 'K7QM-2XPA-9RTE' }, true)
    ).rejects.toThrow(/too long/)
    expect(sent(caller, 'join.direct')).toHaveLength(1)
  })
})
