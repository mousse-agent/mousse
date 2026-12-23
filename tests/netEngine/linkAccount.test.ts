/**
 * A device paired by hand that the Mousse ID account lists too: the account's grant takes the place of the pairing's
 * own one in the helper, and the one row goes on. And an account row takes the place of an older pairing with the same
 * computer once that computer proved itself, never while the older one is connected.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import type { NodeId } from '../../src/shared/net'
import type { ComputerId } from '../../src/shared/ref'
import { NetDatabase } from '../../src/mms/net/store/database'
import { helloProofPort } from '../../src/mms/netEngine/helloProof'
import { EnginePeerStore, type EnginePeerRow } from '../../src/mms/netEngine/store'
import { eventually as waitFor, type Computer } from './checks/harness'
import { computer, device, fabricOf, sleep, stored } from './linkStateKit'

vi.hoisted(() => {
  Object.assign(process.env, {
    MOUSSE_NET_ENGINE_PAIRING_RETRY_MS: '150',
    MOUSSE_NET_ENGINE_ROW_STUCK_MS: '300'
  })
})

const eventually = (check: () => void) => waitFor(check, 10_000)
const peersOf = (on: Computer) => (on.mms.netEngine as unknown as { started: { peers: EnginePeerStore } }).started.peers
const devices = (on: Computer) => on.mms.netEngine.status().devices

describe('a hand-made pairing the account lists too', () => {
  const fabric = fabricOf()
  fabric.network.features.push('account-computers')
  afterAll(() => fabric.close(), 60_000)

  /** The account's list lets `caller` in at `owner`: the helper keeps that grant instead of the pairing's own. */
  function takeOver(owner: Computer, caller: Computer, grant: number, binding = 'a'): void {
    fabric.network.accountGrants.add(String(grant))
    fabric.network.computerBindings.set(String(grant), binding.repeat(64))
    fabric.network.grant(owner.endpoint, caller.endpoint, grant, 'work')
    owner.fake!.emit({ ev: 'account' })
  }

  it('keeps serving the device under the account grant, at the access its owner gave it', async () => {
    const owner = await computer(fabric, 'keep-owner'),
      caller = await computer(fabric, 'keep-caller')
    const { callerOnOwner, ownerOnCaller } = await fabric.pair(owner, caller, { back: false })
    owner.mms.net.runtime().policy.set(callerOnOwner, { terminal: true, maxPermissionMode: 'full' })
    takeOver(owner, caller, 9401)
    await eventually(() => expect(stored(owner, callerOnOwner)?.grant).toBe('9401'))
    expect(devices(owner).map((row) => row.node)).toEqual([callerOnOwner])
    expect(device(owner, callerOnOwner)?.automaticComputer).toBeUndefined()
    expect(owner.mms.net.runtime().policy.get(callerOnOwner)).toMatchObject({ terminal: true, maxPermissionMode: 'full' })
    await fabric.restartHelper(caller)
    await fabric.connect(caller, ownerOnCaller)
    expect(await caller.dispatch('projects.open', { node: ownerOnCaller, path: fabric.folder() })).toBeTruthy()
    await eventually(() => expect(device(owner, callerOnOwner)?.state).toBe('connected'))
  }, 60_000)

  it('can be removed', async () => {
    const owner = await computer(fabric, 'remove-owner'),
      caller = await computer(fabric, 'remove-caller')
    const { callerOnOwner } = await fabric.pair(owner, caller)
    takeOver(owner, caller, 9402)
    await eventually(() => expect(stored(owner, callerOnOwner)?.grant).toBe('9402'))
    await owner.dispatch('netEngine.remove', { node: callerOnOwner }, true)
    expect(['removed', undefined]).toContain(stored(owner, callerOnOwner)?.state)
  }, 60_000)

  it('can be removed even before the account list was read', async () => {
    const owner = await computer(fabric, 'early-owner'),
      caller = await computer(fabric, 'early-caller')
    const { callerOnOwner } = await fabric.pair(owner, caller)
    fabric.network.accountGrants.add('9403')
    fabric.network.grant(owner.endpoint, caller.endpoint, 9403, 'work')
    await owner.dispatch('netEngine.remove', { node: callerOnOwner }, true)
    expect(['removed', undefined]).toContain(stored(owner, callerOnOwner)?.state)
  }, 60_000)

  it('is the account’s to end when only the account links it: Remove here is refused, and nothing changes', async () => {
    const owner = await computer(fabric, 'back-owner'),
      caller = await computer(fabric, 'back-caller')
    takeOver(owner, caller, 9406)
    await eventually(() => expect(devices(owner)).toHaveLength(1))
    const [{ node }] = devices(owner) as [{ node: string }]
    for (const direction of [undefined, 'in', 'out'])
      await expect(owner.dispatch('netEngine.remove', { node, ...(direction ? { direction } : {}) }, true)).rejects.toMatchObject({ details: { reason: 'managed_by_account' } })
    expect(devices(owner)).toEqual([expect.objectContaining({ node, automaticComputer: true })])
    owner.fake!.answer('account.status', () => ({ state: 'signed_out' }))
    fabric.network.revoke(owner.endpoint, 9406)
    owner.fake!.emit({ ev: 'account' })
    await eventually(() => expect(devices(owner)).toEqual([]))
  }, 60_000)

  it('stays out when its owner never let the device in, or stopped it', async () => {
    const owner = await computer(fabric, 'never-owner'),
      caller = await computer(fabric, 'never-caller')
    // `caller` only uses `owner`: nothing on `caller` lets `owner` in.
    const { ownerOnCaller } = await fabric.pair(owner, caller, { back: false })
    takeOver(caller, owner, 9404)
    await new Promise((resolve) => setTimeout(resolve, 500))
    expect(stored(caller, ownerOnCaller)).toMatchObject({ grant: '', ways: 'out' })
    expect(devices(caller)).toHaveLength(1)
  }, 60_000)

  it('lets the device in under the pairing’s own grant again once this computer signs out', async () => {
    const owner = await computer(fabric, 'off-owner'),
      caller = await computer(fabric, 'off-caller')
    const { callerOnOwner, ownerOnCaller } = await fabric.pair(owner, caller)
    owner.mms.net.runtime().policy.set(callerOnOwner, { terminal: true, maxPermissionMode: 'full' })
    takeOver(owner, caller, 9405)
    await eventually(() => expect(stored(owner, callerOnOwner)?.grant).toBe('9405'))
    owner.fake!.answer('account.status', () => ({ state: 'signed_out' }))
    fabric.network.revoke(owner.endpoint, 9405)
    owner.fake!.emit({ ev: 'account' })
    await eventually(() => {
      const row = stored(owner, callerOnOwner)
      expect(row).toMatchObject({ state: 'connected' })
      expect(row?.ways).toBeUndefined()
      expect(row?.accountGrant).toBeUndefined()
      expect(row?.grant).not.toBe('')
      expect(row?.grant).not.toBe('9405')
      expect(fabric.network.grantsAt(owner.endpoint)).toEqual([expect.objectContaining({ caller: caller.endpoint, grant: Number(row!.grant) })])
    })
    expect(owner.mms.net.runtime().policy.get(callerOnOwner)).toMatchObject({ terminal: true, maxPermissionMode: 'full' })
    await fabric.connect(caller, ownerOnCaller)
    expect(devices(owner).map((row) => row.node)).toEqual([callerOnOwner])
  }, 60_000)
})

describe('a Mousse ID computer that lets this one in and does not use it', () => {
  const fabric = fabricOf()
  afterAll(() => fabric.close(), 60_000)

  /** The caller holds the owner as a computer of the account, both ways; the owner stops using the caller. */
  async function unused(name: string) {
    const owner = await computer(fabric, `${name}-owner`),
      caller = await computer(fabric, `${name}-caller`)
    const pair = await fabric.pair(owner, caller)
    peersOf(caller).update(pair.ownerOnCaller, { source: 'account' })
    await owner.dispatch('netEngine.remove', { node: pair.callerOnOwner, direction: 'out' }, true)
    await eventually(() => expect(stored(caller, pair.ownerOnCaller)?.inUnused).toBe(true))
    return { owner, caller, ...pair }
  }

  it('is connected and marked as not using this one, until it uses it again', async () => {
    const { owner, caller, callerOnOwner, ownerOnCaller } = await unused('unused')
    await sleep(600)
    expect(device(caller, ownerOnCaller)).toMatchObject({ fromAccount: true, state: 'connected' })
    expect(device(caller, ownerOnCaller)?.unreachable).toBeUndefined()
    // Its access here is the account's to end, not a message's.
    expect(stored(caller, ownerOnCaller)?.grant).not.toBe('')
    peersOf(owner).update(callerOnOwner, { ways: null, stoppedUsing: null })
    await fabric.restartEngine(owner)
    await fabric.connect(caller, ownerOnCaller)
    await eventually(() => expect(stored(caller, ownerOnCaller)?.inUnused).toBeUndefined())
  }, 60_000)

  it('uses this one by itself again once the account links the two there too, whatever was stopped before', async () => {
    const { owner, caller, callerOnOwner, ownerOnCaller } = await unused('by-account')
    expect(stored(owner, callerOnOwner)).toMatchObject({ ways: 'in', stoppedUsing: true })
    peersOf(owner).update(callerOnOwner, { source: 'account' })
    owner.mms.netEngine.access().refresh()
    await eventually(() => {
      expect(device(owner, callerOnOwner)).toMatchObject({ fromAccount: true, state: 'connected' })
      expect(device(owner, callerOnOwner)?.direction).toBeUndefined()
      expect(stored(owner, callerOnOwner)?.stoppedUsing).toBeUndefined()
      expect(stored(caller, ownerOnCaller)?.inUnused).toBeUndefined()
    })
  }, 60_000)
})

describe('a phone paired by hand that signs in to Mousse ID', () => {
  const fabric = fabricOf()
  fabric.network.features.push('account-computers')
  afterAll(() => fabric.close(), 60_000)
  let grants = 9_600

  /** `phone` is paired by hand with `owner`, and let in on the account since: the account names no computer for it. */
  async function signedIn(name: string) {
    const owner = await computer(fabric, `${name}-owner`),
      phone = await computer(fabric, `${name}-phone`)
    const { callerOnOwner: node } = await fabric.pair(owner, phone, { back: false })
    peersOf(owner).update(node, { deviceKind: 'phone' })
    owner.mms.net.runtime().policy.set(node, { terminal: true, maxPermissionMode: 'full' })
    const members = [{ identity: phone.endpoint, kind: 'client', platform: 'android', endpoint: 'e1' }]
    owner.fake!.answer('account.status', () => ({ state: 'active', account: 'ab', epoch: 1, sequence: 1 }))
    owner.fake!.answer('account.devices', () => ({ members }))
    const allow = async () => {
      const grant = (grants += 1)
      fabric.network.accountGrants.add(String(grant))
      fabric.network.grant(owner.endpoint, phone.endpoint, grant, 'work')
      owner.fake!.emit({ ev: 'account' })
      await eventually(() => expect(stored(owner, node)?.grant).toBe(String(grant)))
      return grant
    }
    /** It is let in under a grant of the pairing's own, at the access its owner gave it. */
    const byHand = (last: number) =>
      eventually(() => {
        const row = stored(owner, node)
        expect(row).toMatchObject({ state: 'connected', deviceKind: 'phone' })
        expect(row?.source).toBeUndefined()
        expect(row?.accountGrant).toBeUndefined()
        expect(fabric.network.grantsAt(owner.endpoint)).toEqual([expect.objectContaining({ caller: phone.endpoint, grant: Number(row!.grant) })])
        expect(Number(row!.grant)).not.toBe(last)
        expect(owner.mms.net.runtime().policy.get(node)).toMatchObject({ terminal: true, maxPermissionMode: 'full' })
      })
    return { owner, phone, node, members, allow, byHand }
  }

  it('is still paired once this computer signs out', async () => {
    const { owner, node, allow, byHand } = await signedIn('out')
    const grant = await allow()
    expect(devices(owner)).toEqual([expect.objectContaining({ node, deviceKind: 'phone' })])
    expect(devices(owner)[0]?.fromAccount).toBeUndefined()
    // Read again, it stays the pairing its owner made.
    owner.fake!.emit({ ev: 'account' })
    await new Promise((resolve) => setTimeout(resolve, 300))
    owner.fake!.answer('account.status', () => ({ state: 'signed_out' }))
    fabric.network.revoke(owner.endpoint, grant)
    owner.fake!.emit({ ev: 'account' })
    await byHand(grant)
  }, 60_000)

  it('is still paired once it signs out, or waits for Allow on the account again', async () => {
    const { owner, members, allow, byHand } = await signedIn('left')
    const first = await allow()
    fabric.network.revoke(owner.endpoint, first)
    owner.fake!.emit({ ev: 'account' })
    await byHand(first)
    const second = await allow()
    members.splice(0)
    fabric.network.revoke(owner.endpoint, second)
    owner.fake!.emit({ ev: 'account' })
    await byHand(second)
  }, 60_000)

  it('is gone once it is removed, also while it is just being let in by hand again', async () => {
    const { owner, node, allow } = await signedIn('between')
    const grant = await allow()
    const release = owner.fake!.hold('grant.add')
    owner.fake!.answer('account.status', () => ({ state: 'signed_out' }))
    fabric.network.revoke(owner.endpoint, grant)
    owner.fake!.emit({ ev: 'account' })
    await eventually(() => expect(owner.fake!.held('grant.add')).toBe(1))
    const removed = owner.dispatch('netEngine.remove', { node }, true)
    await new Promise((resolve) => setTimeout(resolve, 100))
    release()
    await removed
    expect(devices(owner)).toEqual([])
    expect(fabric.network.grantsAt(owner.endpoint)).toEqual([])
  }, 60_000)

  it('is gone with the account after a Remove', async () => {
    const { owner, node, members, allow } = await signedIn('remove')
    const grant = await allow()
    await expect(owner.dispatch('netEngine.remove', { node }, true)).rejects.toMatchObject({ details: { reason: 'managed_by_account' } })
    expect(devices(owner)[0]?.fromAccount).toBe(true)
    members.splice(0)
    fabric.network.revoke(owner.endpoint, grant)
    owner.fake!.emit({ ev: 'account' })
    await eventually(() => expect(devices(owner)).toEqual([]))
  }, 60_000)
})

describe('a hand-made pairing whose computers sign in and out', () => {
  const fabric = fabricOf()
  fabric.network.features.push('account-computers')
  afterAll(() => fabric.close(), 60_000)
  let grants = 9_700

  /** `caller` uses `owner`, whose helper holds the account's grant for it; `refused` counts the dials told of a refusal. */
  async function signedIn(name: string) {
    const owner = await computer(fabric, `${name}-owner`),
      caller = await computer(fabric, `${name}-caller`)
    const pair = await fabric.pair(owner, caller, { back: false })
    const grant = (grants += 1)
    fabric.network.accountGrants.add(String(grant))
    fabric.network.computerBindings.set(String(grant), 'a'.repeat(64))
    fabric.network.grant(owner.endpoint, caller.endpoint, grant, 'work')
    owner.fake!.emit({ ev: 'account' })
    await eventually(() => expect(stored(owner, pair.callerOnOwner)?.grant).toBe(String(grant)))
    await fabric.restartHelper(caller)
    await fabric.connect(caller, pair.ownerOnCaller)
    let tell = () => {}
    const told = new Promise<void>((resolve) => (tell = resolve))
    const refused = vi.fn()
    fabric.network.keeper = { told: () => (refused(), told) }
    return { owner, caller, ...pair, grant, tell, refused }
  }

  it('connects again after a sign-out, also when a dial came between the account’s grant and the pairing’s own', async () => {
    const { owner, caller, callerOnOwner, ownerOnCaller, grant, tell, refused } = await signedIn('gap')
    // The helper takes the account's grant away; the caller dials before the owner's app gave the pairing its own again.
    fabric.network.revoke(owner.endpoint, grant)
    await eventually(() => expect(refused).toHaveBeenCalled())
    owner.fake!.answer('account.status', () => ({ state: 'signed_out' }))
    owner.fake!.emit({ ev: 'account' })
    await eventually(() => expect(fabric.network.grantsAt(owner.endpoint)).toEqual([expect.objectContaining({ caller: caller.endpoint })]))
    // Only now does the caller hear that it was refused.
    tell()
    await eventually(() => {
      expect(device(caller, ownerOnCaller)).toMatchObject({ state: 'connected' })
      expect(device(owner, callerOnOwner)).toMatchObject({ state: 'connected' })
    })
    expect(stored(caller, ownerOnCaller)?.notAccepted).toBeUndefined()
  }, 60_000)

  it('says it was removed there once a second try is refused too', async () => {
    const { owner, caller, ownerOnCaller, grant, tell, refused } = await signedIn('gone')
    fabric.network.revoke(owner.endpoint, grant)
    await eventually(() => expect(refused).toHaveBeenCalled())
    expect(device(caller, ownerOnCaller)?.notAccepted).toBeUndefined()
    tell()
    await eventually(() => expect(device(caller, ownerOnCaller)?.notAccepted).toBe(true))
  }, 60_000)

  it('asks nothing about a computer it is paired with already, and still asks about a phone', async () => {
    const { owner, caller, ownerOnCaller } = await signedIn('asks')
    const asks = (identity: string, name: string) =>
      caller.fake!.emit({ ev: 'approval', kind: 'account', request: `account-${identity}-e1`, identity, device: identity.slice(0, 16), name, platform: name, endpoint: 'e1', since: 1 })
    asks(owner.endpoint, 'Linux x64')
    asks('77'.repeat(32), 'Android')
    const asked = () => caller.mms.netEngine.status().approvals.map((approval) => approval.name)
    await eventually(() => expect(asked()).toEqual(['Android phone']))
    // Which of the two uses which stays as they were paired.
    expect(device(caller, ownerOnCaller)).toMatchObject({ direction: 'out' })
  }, 60_000)
})

describe('an account row and an older pairing with the same computer', () => {
  const cleanup: Array<() => void> = []
  afterEach(() => {
    for (const run of cleanup.splice(0).reverse()) run()
  })
  const PROVEN = 'cmp_aaaaaaaaaaaaaaaaaaaaaaaaaa' as ComputerId

  function setup(older: Partial<EnginePeerRow> = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'link-account-'))
    const db = new NetDatabase({ profileDir: dir })
    cleanup.push(
      () => rmSync(dir, { recursive: true, force: true }),
      () => db.close()
    )
    const peers = new EnginePeerStore(db)
    const live = new Set<NodeId>()
    const carried: Array<[NodeId, NodeId]> = []
    const retired: NodeId[] = []
    const proof = helloProofPort({
      identity: {} as never,
      peers,
      endpoint: () => undefined,
      holder: {
        mayRetire: (node) => !live.has(node),
        carry: (from, to) => void carried.push([from, to]),
        retired: (row) => void retired.push(row.localId)
      }
    })
    const old = peers.add({ endpoint: '11'.repeat(32), fingerprint: 'f', grant: '1', name: 'Mac', state: 'connected', pairedAt: 1, ...older })
    expect(proof.proven(old.localId, PROVEN)).toBeUndefined()
    const automatic = peers.add({
      endpoint: '22'.repeat(32),
      fingerprint: 'f',
      grant: '2',
      name: 'Mac',
      state: 'connected',
      source: 'account',
      computerBinding: 'b'.repeat(64),
      pairedAt: 2
    })
    return { peers, proof, live, carried, retired, old: old.localId, automatic: automatic.localId }
  }

  it('replaces the older one when it is offline, taking its access first', () => {
    const s = setup()
    expect(s.proof.proven(s.automatic, PROVEN)).toBeUndefined()
    expect(s.carried).toEqual([[s.old, s.automatic]])
    expect(s.retired).toEqual([s.old])
    expect(s.peers.get(s.old)?.state).toBe('replaced')
    expect(s.peers.servingByComputer(PROVEN)).toBe(s.automatic)
  })

  it('never replaces one that is connected', () => {
    const s = setup()
    s.live.add(s.old)
    expect(s.proof.proven(s.automatic, PROVEN)).toBe('computer_taken')
    expect(s.peers.get(s.old)?.state).toBe('connected')
    expect(s.carried).toEqual([])
  })
})
