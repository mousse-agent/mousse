/**
 * What a person let another computer do here stays when that same computer is paired, added or signed in again, and
 * never reaches another one. Which computer it is comes only from the key it connects with, or the computer id it proves.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it, onTestFinished } from 'vitest'
import { accessLowered, accessPreset, type AccessPresetFields } from '../../src/shared/net/accessPresets'
import type { NodeId } from '../../src/shared/net'
import { computerIdOf } from '../../src/mms/identity/computer'
import { NetDatabase } from '../../src/mms/net/store/database'
import { SqliteNodePolicy } from '../../src/mms/net/store/nodePolicy'
import { helloProofPort } from '../../src/mms/netEngine/helloProof'
import { EnginePeerStore, type EnginePeerRow } from '../../src/mms/netEngine/store'
import { eventually, rowFor, type Computer } from './checks/harness'
import { computer, device, fabricOf } from './linkStateKit'

const FULL = accessPreset('full').fields
const WORK = accessPreset('work').fields
const VIEW = accessPreset('view').fields
const saved = (on: Computer, node: NodeId) => on.mms.net.runtime().policy.saved(node)
const give = (on: Computer, node: NodeId, change: object) => on.dispatch('bridge.policy', { node, ...change }, true)

describe('a computer paired again by hand', () => {
  const fabric = fabricOf()
  fabric.network.strict = true
  afterAll(() => fabric.close(), 60_000)

  it.each([
    ['raised', FULL],
    ['lowered', VIEW],
    ['set one by one', { ...WORK, agentReach: 'all', terminal: true }]
  ] as const)('keeps what it could do on both computers: %s', async (name, level) => {
    const owner = await computer(fabric, `kept-${name.replaceAll(' ', '-')}-owner`),
      caller = await computer(fabric, `kept-${name.replaceAll(' ', '-')}-caller`)
    const first = await fabric.pair(owner, caller)
    await give(owner, first.callerOnOwner, level)
    await give(caller, first.ownerOnCaller, level)
    const again = await fabric.pair(owner, caller)
    expect(again.callerOnOwner).not.toBe(first.callerOnOwner)
    expect(again.ownerOnCaller).not.toBe(first.ownerOnCaller)
    expect(saved(owner, again.callerOnOwner)).toMatchObject(level)
    expect(saved(caller, again.ownerOnCaller)).toMatchObject(level)
  }, 60_000)
})

describe('a computer paired again at another level', () => {
  const fabric = fabricOf()
  fabric.network.strict = true
  afterAll(() => fabric.close(), 60_000)

  /** `caller` joins `owner` again; its Allow there is answered with `access`, or with nothing picked. Answers the level it showed. */
  async function pairedAgain(owner: Computer, caller: Computer, access?: AccessPresetFields) {
    const invite = await owner.dispatch('netEngine.invite', { way: 'lan' }, true)
    const joined = caller.dispatch('netEngine.join', { ticket: invite.uri }, true)
    await eventually(() => expect(owner.mms.netEngine.status().approvals).toHaveLength(1))
    const [approval] = owner.mms.netEngine.status().approvals as Array<{ request: string; access?: AccessPresetFields }>
    await owner.dispatch('netEngine.approve', { request: approval!.request, yes: true, ...(access ? { access } : {}) }, true)
    await joined
    return approval!.access
  }
  const two = async (name: string) => {
    const [owner, caller] = await Promise.all([computer(fabric, `${name}-owner`), computer(fabric, `${name}-caller`)])
    const { callerOnOwner } = await fabric.pair(owner!, caller!)
    return { owner: owner!, caller: caller!, node: callerOnOwner }
  }
  const nowOn = async (owner: Computer, caller: Computer, before: NodeId) => {
    await eventually(() => expect(rowFor(owner, caller)?.localId).not.toBe(before))
    return rowFor(owner, caller)!.localId
  }

  it('shows its level in Allow, takes the one picked there, and says nothing: its owner just chose it', async () => {
    const { owner, caller, node } = await two('picked')
    await give(owner, node, FULL)
    expect(await pairedAgain(owner, caller, VIEW)).toEqual(FULL)
    const again = await nowOn(owner, caller, node)
    expect(saved(owner, again)).toMatchObject(VIEW)
    expect(device(owner, again)?.hadAccess).toBeUndefined()
  }, 60_000)

  it('says so when the level of a link made it less, until its owner reads it or gives the old one back', async () => {
    const { owner, caller, node } = await two('link')
    await give(owner, node, FULL)
    // Its own side ended the pairing: it lost its place here, and nobody here took anything from it.
    const joinLink = async (access: AccessPresetFields) => {
      await caller.dispatch('netEngine.remove', { node: rowFor(caller, owner)!.localId }, true)
      await eventually(() => expect(rowFor(owner, caller)?.state).toBe('ended'))
      const link = await owner.dispatch('netEngine.invite', { kind: 'link', way: 'lan', access }, true)
      const joined = caller.dispatch('netEngine.join', { ticket: link.uri, arrival: 'link' }, true)
      await eventually(() => expect(caller.mms.netEngine.status().joins?.find((item) => item.invitation === link.invitation)?.needsCode).toBe(true))
      const { code } = owner.mms.netEngine.pairing().inviteShare(link.invitation)
      await caller.dispatch('netEngine.join.code', { invitation: link.invitation, code }, true)
      await joined
      return rowFor(owner, caller)!.localId
    }
    const lowered = await joinLink(WORK)
    expect(saved(owner, lowered)).toMatchObject(WORK)
    expect(device(owner, lowered)?.hadAccess).toEqual(FULL)
    // Paired once more before anyone read it, it is still said, and what it had is still what a person chose.
    await fabric.pair(owner, caller)
    const again = await nowOn(owner, caller, lowered)
    expect(saved(owner, again)).toMatchObject(WORK)
    expect(device(owner, again)?.hadAccess).toEqual(FULL)
    await give(owner, again, device(owner, again)!.hadAccess!)
    expect(saved(owner, again)).toMatchObject(FULL)
    expect(device(owner, again)?.hadAccess).toBeUndefined()
    // Lowered by its owner now: no news.
    await give(owner, again, VIEW)
    expect(device(owner, again)?.hadAccess).toBeUndefined()
    await give(owner, again, FULL)
    const last = await joinLink(VIEW)
    expect(device(owner, last)?.hadAccess).toEqual(FULL)
    await owner.dispatch('netEngine.accessNotice.dismiss', { node: last }, true)
    expect(device(owner, last)?.hadAccess).toBeUndefined()
    expect(saved(owner, last)).toMatchObject(VIEW)
  }, 90_000)

  it('starts from the default when its owner removed it here, and one of the same name was never given anything', async () => {
    const { owner, caller, node } = await two('removed')
    await give(owner, node, FULL)
    await owner.dispatch('netEngine.remove', { node }, true)
    const other = await computer(fabric, 'removed-other')
    other.mms.netEngine.selfName = () => caller.mms.netEngine.selfName()
    const { callerOnOwner: stranger } = await fabric.pair(owner, other)
    expect(saved(owner, stranger)).toMatchObject(WORK)
    expect(await pairedAgain(owner, caller)).toBeUndefined()
    const again = await nowOn(owner, caller, node)
    expect(saved(owner, again)).toMatchObject(WORK)
    expect(device(owner, again)?.hadAccess).toBeUndefined()
  }, 60_000)
})

describe('a computer of the Mousse ID that comes back', () => {
  const fabric = fabricOf()
  fabric.network.features!.push('account-computers')
  fabric.network.strict = true
  afterAll(() => fabric.close(), 60_000)
  let grants = 9_900

  /** The account lists `caller` at `owner` under `binding`. Answers its row there. */
  async function listed(owner: Computer, caller: Computer, binding: string): Promise<NodeId> {
    const grant = (grants += 1)
    fabric.network.accountGrants.add(String(grant))
    fabric.network.computerBindings.set(String(grant), binding.repeat(64))
    fabric.network.grant(owner.endpoint, caller.endpoint, grant, 'work')
    owner.fake!.emit({ ev: 'account' })
    await eventually(() => expect(rowFor(owner, caller)).toMatchObject({ grant: String(grant), computerBinding: binding.repeat(64) }))
    return rowFor(owner, caller)!.localId
  }
  const automatic = async (owner: Computer, on: boolean) => {
    await owner.dispatch('netEngine.account.automaticComputers', { on }, true)
    await eventually(() => expect(owner.mms.netEngine.status().automaticComputers).toBe(on))
  }

  it.each([['raised', FULL], ['lowered', VIEW]] as const)('keeps its level through another sign-in and automatic computers turned off and on: %s', async (name, level) => {
    const [owner, caller] = await Promise.all([computer(fabric, `id-${name}-owner`), computer(fabric, `id-${name}-caller`)])
    const first = await listed(owner!, caller!, 'a')
    expect(saved(owner!, first)).toMatchObject(WORK)
    await give(owner!, first, level)
    const second = await listed(owner!, caller!, 'b')
    expect(second).not.toBe(first)
    expect(saved(owner!, second)).toMatchObject(level)
    await automatic(owner!, false)
    expect(rowFor(owner!, caller!)).toBeUndefined()
    await automatic(owner!, true)
    const third = await listed(owner!, caller!, 'b')
    expect(saved(owner!, third)).toMatchObject(level)
    expect(device(owner!, third)?.hadAccess).toBeUndefined()
  }, 90_000)

  it('starts from the default when it was removed, blocked or not, however it comes back', async () => {
    const [owner, caller] = await Promise.all([computer(fabric, 'id-gone-owner'), computer(fabric, 'id-gone-caller')])
    const first = await listed(owner!, caller!, 'c')
    await give(owner!, first, FULL)
    // Kept once already, by a sign-in: the Remove after it takes that too.
    const second = await listed(owner!, caller!, 'd')
    await give(owner!, second, { blocked: true })
    await owner!.dispatch('netEngine.remove', { node: second }, true)
    expect(rowFor(owner!, caller!)).toBeUndefined()
    await automatic(owner!, false)
    await automatic(owner!, true)
    await owner!.mms.netEngine.currentHelper()!.request('account.unblock', { identity: caller!.endpoint })
    const third = await listed(owner!, caller!, 'd')
    expect(saved(owner!, third)).toMatchObject({ ...WORK, blocked: true })
    await owner!.dispatch('netEngine.remove', { node: third }, true)
    const { callerOnOwner } = await fabric.pair(owner!, caller!)
    expect(saved(owner!, callerOnOwner)).toMatchObject({ ...WORK, blocked: false })
  }, 90_000)
})

describe('which computer a level is kept for', () => {
  const PROVEN = computerIdOf(Buffer.alloc(32, 7))
  const KEY = '11'.repeat(32)
  function setup() {
    const dir = mkdtempSync(join(tmpdir(), 'level-kept-'))
    const db = new NetDatabase({ profileDir: dir })
    onTestFinished(() => {
      db.close()
      rmSync(dir, { recursive: true, force: true })
    })
    const policy = new SqliteNodePolicy(db, { now: () => 1 } as never)
    const peers = new EnginePeerStore(db)
    peers.policyMoved = () => policy.reread()
    const proof = helloProofPort({
      identity: {} as never,
      peers,
      endpoint: () => undefined,
      holder: { mayRetire: () => true, carry: (from, to, byHand) => peers.carryAccess(from, to, byHand), retired: () => undefined }
    })
    const row = (change: Partial<EnginePeerRow> = {}): Omit<EnginePeerRow, 'localId' | 'ownEnrollment'> => ({
      endpoint: KEY,
      fingerprint: 'f',
      grant: String(Math.random()),
      name: 'Mac',
      addresses: ['tcp://192.168.1.4:47100'],
      state: 'connected',
      pairedAt: 1,
      ...change
    })
    return { peers, policy, proof, row }
  }

  it('is the one with its key: never another of the same name and address', () => {
    const { peers, policy, row } = setup()
    const first = peers.add(row()).localId
    policy.set(first, FULL)
    const other = peers.add(row({ endpoint: '22'.repeat(32) })).localId
    expect(policy.saved(other)).toMatchObject(WORK)
    const again = peers.replaceWith(first, row({ name: 'Renamed', addresses: ['tcp://10.0.0.9:47100'] })).localId
    expect(policy.saved(again)).toMatchObject(FULL)
  })

  it('is the one that proved its computer id with a new key: never one that proved another, or none yet', () => {
    const { peers, policy, proof, row } = setup()
    const first = peers.add(row()).localId
    expect(proof.proven(first, PROVEN)).toBeUndefined()
    policy.set(first, FULL)
    const stranger = peers.add(row({ endpoint: '33'.repeat(32) })).localId
    expect(proof.proven(stranger, computerIdOf(Buffer.alloc(32, 8)))).toBeUndefined()
    expect(policy.saved(stranger)).toMatchObject(WORK)
    const rekeyed = peers.add(row({ endpoint: '44'.repeat(32) })).localId
    expect(policy.saved(rekeyed)).toMatchObject(WORK)
    expect(proof.proven(rekeyed, PROVEN)).toBeUndefined()
    expect(policy.saved(rekeyed)).toMatchObject(FULL)
  })

  it('is never one that was removed, also while an older pairing with it is still being taken down', () => {
    const { peers, policy, row } = setup()
    const first = peers.add(row()).localId
    policy.set(first, FULL)
    const second = peers.replaceWith(first, row()).localId
    policy.set(second, VIEW)
    // The first is `replaced` still, with its access; the second is removed.
    expect(peers.get(first)?.state).toBe('replaced')
    peers.prune(second)
    expect(peers.earlierAccess(KEY)).toBeUndefined()
    expect(policy.saved(peers.add(row()).localId)).toMatchObject(WORK)
  })
})

describe('accessLowered', () => {
  it('compares what a device could do, not limits on what it could not', () => {
    expect(accessLowered(FULL, WORK)).toBe(true)
    expect(accessLowered(WORK, VIEW)).toBe(true)
    expect(accessLowered(WORK, FULL)).toBe(false)
    expect(accessLowered(FULL, FULL)).toBe(false)
    expect(accessLowered(FULL, { ...FULL, agentReach: 'launched' })).toBe(true)
    expect(accessLowered(FULL, { ...FULL, maxPermissionMode: 'auto' })).toBe(true)
    expect(accessLowered(FULL, { ...FULL, editor: false })).toBe(true)
    expect(accessLowered(VIEW, { ...VIEW, maxPermissionMode: 'ask', agentReach: 'none' })).toBe(false)
  })
})
