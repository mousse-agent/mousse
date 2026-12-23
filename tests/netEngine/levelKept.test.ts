/**
 * What a person let another computer do here stays when that same computer is paired, added or signed in again, and
 * never reaches another one. Which computer it is comes only from the key it connects with, or the computer id it proves.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it, onTestFinished } from 'vitest'
import { accessLowered, accessPreset, type AccessPresetFields } from '../../src/shared/net/accessPresets'
import { newId, type NodeId } from '../../src/shared/net'
import { computerIdOf } from '../../src/mms/identity/computer'
import { NetDatabase } from '../../src/mms/net/store/database'
import { SqliteNodePolicy } from '../../src/mms/net/store/nodePolicy'
import { helloProofPort } from '../../src/mms/netEngine/helloProof'
import { computerReservation, EnginePeerStore, type EnginePeerRow } from '../../src/mms/netEngine/store'
import { eventually, rowFor, type Computer } from './checks/harness'
import { computer, device, fabricOf, sshAdd } from './linkStateKit'

const FULL = accessPreset('full').fields
const WORK = accessPreset('work').fields
const VIEW = accessPreset('view').fields
const saved = (on: Computer, node: NodeId) => on.mms.net.runtime().policy.saved(node)
const peersOf = (on: Computer) => (on.mms.netEngine as unknown as { started: { peers: EnginePeerStore } }).started.peers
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

  /** `caller` leaves by itself, so nobody at `owner` took anything from it, and comes back on a link made with `access`. */
  const joinLink = async (owner: Computer, caller: Computer, access: AccessPresetFields) => {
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
    const lowered = await joinLink(owner, caller, WORK)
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
    const last = await joinLink(owner, caller, VIEW)
    expect(device(owner, last)?.hadAccess).toEqual(FULL)
    await owner.dispatch('netEngine.accessNotice.dismiss', { node: last }, true)
    expect(device(owner, last)?.hadAccess).toBeUndefined()
    expect(saved(owner, last)).toMatchObject(VIEW)
  }, 90_000)

  it('goes on offering what its owner chose, not a level in between, when it comes back with less once more', async () => {
    const { owner, caller, node } = await two('twice')
    await give(owner, node, FULL)
    expect(device(owner, await joinLink(owner, caller, WORK))?.hadAccess).toEqual(FULL)
    const last = await joinLink(owner, caller, VIEW)
    expect(saved(owner, last)).toMatchObject(VIEW)
    expect(device(owner, last)?.hadAccess).toEqual(FULL)
  }, 60_000)

  it('says nothing of a level picked in Allow, also when a pairing from before a new network key had more', async () => {
    const [owner, caller] = await Promise.all([computer(fabric, 'old-key-owner'), computer(fabric, 'old-key-caller')])
    const old = owner!.mms.netEngine.pair({ endpoint: caller!.endpoint, fingerprint: caller!.endpoint.slice(0, 8), grant: '', name: 'Mac', state: 'key_replaced' })
    owner!.mms.net.runtime().policy.set(old.localId, FULL)
    expect(await pairedAgain(owner!, caller!, VIEW)).toEqual(FULL)
    const again = await nowOn(owner!, caller!, old.localId)
    await eventually(() => expect(peersOf(owner!).get(old.localId)?.state).toBe('removed'))
    expect(saved(owner!, again)).toMatchObject(VIEW)
    expect(device(owner!, again)?.hadAccess).toBeUndefined()
  }, 60_000)

  it('takes the level picked in Allow when it was blocked before it left, and is let in at no other in between', async () => {
    const { owner, caller, node } = await two('shut-picked')
    await give(owner, node, FULL)
    await give(owner, node, { blocked: true })
    await caller.dispatch('netEngine.remove', { node: rowFor(caller, owner)!.localId }, true)
    await eventually(() => expect(rowFor(owner, caller)?.state).toBe('ended'))
    const { policy } = owner.mms.net.runtime()
    const levels: Array<Pick<AccessPresetFields, 'work' | 'terminal'>> = []
    const off = policy.onChange(({ node: changed }) => {
      if (changed === node && !policy.isBlocked(node)) levels.push({ work: policy.get(node).work, terminal: policy.get(node).terminal })
    })
    await pairedAgain(owner, caller, VIEW)
    off()
    expect(saved(owner, rowFor(owner, caller)!.localId)).toMatchObject({ ...VIEW, blocked: false })
    expect(levels.length).toBeGreaterThan(0)
    expect(levels.filter((level) => level.work || level.terminal)).toEqual([])
  }, 60_000)

  it('keeps its level when it adds this computer over SSH, instead of the Full control a new one gets there', async () => {
    const { owner, caller, node } = await two('ssh-back')
    await give(owner, node, VIEW)
    await caller.dispatch('netEngine.remove', { node: rowFor(caller, owner)!.localId }, true)
    await eventually(() => expect(rowFor(owner, caller)?.state).toBe('ended'))
    await sshAdd(fabric, caller, owner, 'ssh-back-owner.test')
    expect(saved(owner, rowFor(owner, caller)!.localId)).toMatchObject({ ...VIEW, blocked: false })
  }, 60_000)

  it('says nothing of a level picked in Allow for one that had added this computer over SSH', async () => {
    const [owner, caller] = await Promise.all([computer(fabric, 'ssh-first-owner'), computer(fabric, 'ssh-first-caller')])
    await sshAdd(fabric, caller!, owner!, 'ssh-first-owner.test')
    const first = rowFor(owner!, caller!)!
    expect(first.source).toBe('ssh')
    expect(saved(owner!, first.localId)).toMatchObject(FULL)
    expect(await pairedAgain(owner!, caller!, VIEW)).toEqual(FULL)
    const again = await nowOn(owner!, caller!, first.localId)
    expect(saved(owner!, again)).toMatchObject(VIEW)
    expect(device(owner!, again)?.hadAccess).toBeUndefined()
  }, 60_000)

  it.each([['view', VIEW], ['work', FULL]] as const)('is raised by its kept level only as far as the grant it holds allows: %s', async (role, level) => {
    const [owner, caller] = await Promise.all([computer(fabric, `role-${role}-owner`), computer(fabric, `role-${role}-caller`)])
    const old = owner!.mms.netEngine.pair({ endpoint: caller!.endpoint, fingerprint: 'f', grant: '', name: 'Mac', state: 'key_replaced' })
    owner!.mms.net.runtime().policy.set(old.localId, FULL)
    // A grant the helper holds and no row does: only its role says what was allowed with it.
    fabric.network.grant(owner!.endpoint, caller!.endpoint, role === 'view' ? 9_801 : 9_802, role)
    await owner!.mms.netEngine.pairing().reconcileGrants()
    const row = rowFor(owner!, caller!)!
    expect(row.localId).not.toBe(old.localId)
    expect(saved(owner!, row.localId)).toMatchObject(level)
  }, 60_000)

  it('is not lowered by a second pairing nobody set a level for, when the two become one', async () => {
    const { owner, caller, node } = await two('merged')
    const other = owner.mms.netEngine.pair({ endpoint: caller.endpoint, fingerprint: 'other', name: 'other', grant: '4244', state: 'connected', ways: 'in' })
    owner.mms.net.runtime().policy.set(node, FULL)
    expect(peersOf(owner).hasAccess(other.localId)).toBe(false)
    await fabric.restartEngine(owner)
    await eventually(() => expect(peersOf(owner).all().filter((row) => row.endpoint === caller.endpoint && row.state === 'connected')).toHaveLength(1))
    expect(saved(owner, rowFor(owner, caller)!.localId)).toMatchObject(FULL)
  }, 60_000)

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

  it.each([['raised', FULL], ['lowered', VIEW]] as const)('keeps its level when this computer adds it over SSH, and not after a Remove: %s', async (name, level) => {
    const [owner, caller] = await Promise.all([computer(fabric, `add-${name}-owner`), computer(fabric, `add-${name}-caller`)])
    const first = await listed(owner!, caller!, 'e')
    await give(owner!, first, level)
    await automatic(owner!, false)
    expect(rowFor(owner!, caller!)).toBeUndefined()
    const { node } = await sshAdd(fabric, owner!, caller!, `add-${name}-caller.test`)
    expect(saved(owner!, node)).toMatchObject({ ...level, blocked: false })
    await owner!.dispatch('netEngine.remove', { node }, true)
    const { node: anew } = await sshAdd(fabric, owner!, caller!, `add-${name}-caller.test`)
    expect(saved(owner!, anew)).toMatchObject(WORK)
  }, 90_000)

  it('starts from the default when its request to the account was refused', async () => {
    const [owner, caller] = await Promise.all([computer(fabric, 'id-refused-owner'), computer(fabric, 'id-refused-caller')])
    const first = await listed(owner!, caller!, 'f')
    await give(owner!, first, FULL)
    const request = `account-${caller!.endpoint}-${caller!.endpoint}`
    owner!.fake!.emit({ ev: 'approval.ended', kind: 'account', request, reason: 'denied' })
    await eventually(() => expect(['connected', 'accepted']).not.toContain(peersOf(owner!).get(first)?.state))
    const second = await listed(owner!, caller!, '0')
    expect(second).not.toBe(first)
    expect(saved(owner!, second)).toMatchObject(WORK)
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
    const third = await listed(owner!, caller!, 'd')
    expect(saved(owner!, third)).toMatchObject({ ...WORK, blocked: true })
    await owner!.dispatch('netEngine.remove', { node: third }, true)
    const { callerOnOwner } = await fabric.pair(owner!, caller!)
    expect(saved(owner!, callerOnOwner)).toMatchObject({ ...WORK, blocked: false })
  }, 90_000)
})

describe('a computer that asked to be let in through the Mousse ID, paired by hand after that ended', () => {
  const fabric = fabricOf()
  fabric.network.features!.push('account-computers', 'account-access')
  afterAll(() => fabric.close(), 60_000)
  let grants = 9_800

  const two = async (name: string) => {
    const [owner, caller] = await Promise.all([computer(fabric, `${name}-owner`), computer(fabric, `${name}-caller`)])
    return { owner: owner!, caller: caller! }
  }
  /** The account lets `caller` in at `owner`: by itself (`automatic`), or because the owner answered Allow. */
  async function letIn(owner: Computer, caller: Computer, automatic: boolean): Promise<NodeId> {
    const grant = String((grants += 1))
    fabric.network.accountGrants.add(grant)
    if (automatic) fabric.network.computerBindings.set(grant, 'a'.repeat(64))
    fabric.network.grant(owner.endpoint, caller.endpoint, Number(grant), 'work')
    fabric.network.forget(caller.endpoint, owner.endpoint)
    owner.fake!.emit({ ev: 'account' })
    await eventually(() => expect(rowFor(owner, caller)?.grant).toBe(grant))
    return rowFor(owner, caller)!.localId
  }
  const automaticOff = async (owner: Computer) => {
    await owner.dispatch('netEngine.account.automaticComputers', { on: false }, true)
    await eventually(() => expect(owner.mms.netEngine.status().automaticComputers).toBe(false))
  }
  /** Its owner had given it Full control while it was linked by itself, which was turned off since. */
  async function hadFull(owner: Computer, caller: Computer) {
    await give(owner, await letIn(owner, caller, true), FULL)
    fabric.network.revoke(owner.endpoint, rowFor(owner, caller)!.grant)
    await automaticOff(owner)
    await eventually(() => expect(rowFor(owner, caller)).toBeUndefined())
    expect(saved(owner, peersOf(owner).reserved(computerReservation(caller.endpoint))!)).toMatchObject(FULL)
  }
  const refuse = (owner: Computer, caller: Computer) => {
    const row = rowFor(owner, caller)
    if (row) fabric.network.revoke(owner.endpoint, row.grant)
    owner.fake!.emit({ ev: 'approval.ended', kind: 'account', request: `account-${caller.endpoint}-${caller.endpoint}`, reason: 'denied' })
  }
  const WAYS = ['it joins this one', 'this one joins it'] as const
  async function byHand(owner: Computer, caller: Computer, way: (typeof WAYS)[number]) {
    await (way === 'it joins this one' ? fabric.pair(owner, caller) : fabric.pair(caller, owner))
    const row = rowFor(owner, caller)!
    expect(row.source).toBeUndefined()
    return saved(owner, row.localId)
  }

  it.each(WAYS)('starts from the default when it was refused after its owner had lowered it: %s', async (way) => {
    const { owner, caller } = await two(`lowered-${WAYS.indexOf(way)}`)
    await hadFull(owner, caller)
    await give(owner, await letIn(owner, caller, false), VIEW)
    refuse(owner, caller)
    await eventually(() => expect(rowFor(owner, caller)).toBeUndefined())
    expect(await byHand(owner, caller, way)).toMatchObject({ ...WORK, blocked: false })
  }, 90_000)

  it('starts from the default when this computer signed out after its owner had lowered it', async () => {
    const { owner, caller } = await two('left')
    await hadFull(owner, caller)
    await give(owner, await letIn(owner, caller, false), VIEW)
    fabric.network.revoke(owner.endpoint, rowFor(owner, caller)!.grant)
    owner.fake!.answer('account.status', () => ({ state: 'signed_out' }))
    owner.fake!.emit({ ev: 'account' })
    await eventually(() => expect(rowFor(owner, caller)).toBeUndefined())
    expect(await byHand(owner, caller, 'it joins this one')).toMatchObject({ ...WORK, blocked: false })
  }, 90_000)

  it('is still lowered and blocked when this computer signed out, and links the computers of its account by itself again', async () => {
    const { owner, caller } = await two('shut')
    await give(owner, await letIn(owner, caller, true), { ...VIEW, blocked: true })
    fabric.network.revoke(owner.endpoint, rowFor(owner, caller)!.grant)
    await automaticOff(owner)
    await eventually(() => expect(rowFor(owner, caller)).toBeUndefined())
    await letIn(owner, caller, false)
    fabric.network.revoke(owner.endpoint, rowFor(owner, caller)!.grant)
    owner.fake!.answer('account.status', () => ({ state: 'signed_out' }))
    owner.fake!.emit({ ev: 'account' })
    await eventually(() => expect(rowFor(owner, caller)).toBeUndefined())
    await owner.dispatch('netEngine.account.automaticComputers', { on: true }, true)
    await eventually(() => expect(owner.mms.netEngine.status().automaticComputers).toBe(true))
    expect(saved(owner, await letIn(owner, caller, true))).toMatchObject({ ...VIEW, blocked: true })
  }, 90_000)

  it('starts from the default when it was refused before it was ever let in', async () => {
    const { owner, caller } = await two('never')
    await hadFull(owner, caller)
    refuse(owner, caller)
    await eventually(() => expect(peersOf(owner).reserved(computerReservation(caller.endpoint))).toBeUndefined())
    expect(await byHand(owner, caller, 'it joins this one')).toMatchObject({ ...WORK, blocked: false })
  }, 90_000)

  it.each(WAYS)('starts from the default when it was refused and the helper has not forgotten it yet: %s', async (way) => {
    const { owner, caller } = await two(`held-${WAYS.indexOf(way)}`)
    await automaticOff(owner)
    const node = await letIn(owner, caller, false)
    await give(owner, node, FULL)
    owner.fake!.answer('peer.forget', () => ({ error: 'busy', reason: 'refused by the test' }))
    refuse(owner, caller)
    await eventually(() => expect(peersOf(owner).get(node)).toMatchObject({ state: 'connected', forgetting: true }))
    expect(saved(owner, node)).toMatchObject(WORK)
    expect(await byHand(owner, caller, way)).toMatchObject({ ...WORK, blocked: false })
  }, 90_000)
})

describe('a computer of the Mousse ID that was blocked or removed', () => {
  const fabric = fabricOf()
  fabric.network.features!.push('account-computers')
  fabric.network.strict = true
  afterAll(() => fabric.close(), 60_000)
  let grants = 9_950

  /** The account lets `caller` in at `owner` under `binding`, and `caller` finds it there. Answers its row at `owner`. */
  async function lists(owner: Computer, caller: Computer, binding: string): Promise<NodeId> {
    const grant = (grants += 1)
    fabric.network.accountGrants.add(String(grant))
    fabric.network.computerBindings.set(String(grant), binding.repeat(64))
    // The real helper ends what `caller` dialled under the grant this one takes the place of. Both directions end here: with
    // the other one left, the first call after it can time out (#3887), which is not what these tests are about.
    fabric.network.cut(owner.endpoint, caller.endpoint)
    fabric.network.grant(owner.endpoint, caller.endpoint, grant, 'work')
    owner.fake!.emit({ ev: 'account' })
    await eventually(() => expect(rowFor(owner, caller)).toMatchObject({ state: 'connected', grant: String(grant) }))
    return rowFor(owner, caller)!.localId
  }
  const automatic = async (owner: Computer, on: boolean) => {
    await owner.dispatch('netEngine.account.automaticComputers', { on }, true)
    await eventually(() => expect(owner.mms.netEngine.status().automaticComputers).toBe(on))
  }

  it('is blocked from the moment it is back, whichever way it comes, and no call of its is answered', async () => {
    const [owner, caller] = await Promise.all([computer(fabric, 'shut-owner'), computer(fabric, 'shut-caller')])
    let node = await lists(owner!, caller!, 'a')
    const host = await lists(caller!, owner!, 'e')
    const answer = async (): Promise<string> => {
      try {
        const client = caller!.mms.netEngine.client(host)
        await client.rpc('routed.threads.list', {}, { id: newId('rpc'), deadlineMs: 2_000 })
        return 'answered'
      } catch (error) {
        return String((error as { code?: string }).code ?? error)
      }
    }
    const reach = () => {
      fabric.network.dial(caller!.fake!, owner!.endpoint)
      fabric.network.dial(owner!.fake!, caller!.endpoint)
    }
    reach()
    await give(owner!, node, FULL)
    await eventually(async () => expect(await answer()).toBe('answered'))
    await give(owner!, node, { blocked: true })
    expect(await answer()).not.toBe('answered')

    // From here on: at every write of its row, and at every call it tries, it is blocked.
    const peers = peersOf(owner!)
    const { policy } = owner!.mms.net.runtime()
    const open: string[] = []
    let writes = 0
    for (const name of ['add', 'update', 'updateReleasing', 'replaceWith', 'prune', 'advance'] as const) {
      const run = (peers[name] as (...args: unknown[]) => unknown).bind(peers)
      ;(peers as unknown as Record<string, unknown>)[name] = (...args: unknown[]) => {
        const done = run(...args)
        const row = peers.byEndpoint(caller!.endpoint)
        if (row) {
          writes += 1
          if (!policy.isBlocked(row.localId) || policy.get(row.localId).work) open.push(`${name} ${row.state}`)
        }
        return done
      }
    }
    const answers = new Map<string, number>()
    let trying = true
    const tries = (async () => {
      while (trying) {
        const said = await answer()
        answers.set(said, (answers.get(said) ?? 0) + 1)
        await new Promise((resolve) => setTimeout(resolve, 5))
      }
    })()
    const back = async (binding: string, way: string) => {
      node = await lists(owner!, caller!, binding)
      expect(saved(owner!, node), way).toMatchObject({ ...FULL, blocked: true })
      reach()
      // Connected again, and still refused: not only out of reach.
      await eventually(async () => expect(await answer(), way).toBe('policy_denied'))
    }
    try {
      await back('b', 'another sign-in')
      await automatic(owner!, false)
      await automatic(owner!, true)
      await back('b', 'automatic computers off and on')
      owner!.mms.netEngine.pairing().endedByOther(node, 'signed_out_there')
      await eventually(() => expect(peers.get(node)?.state).toBe('ended'))
      await back('c', 'signed out there and in again')
    } finally {
      trying = false
      await tries
    }
    expect(writes).toBeGreaterThan(0)
    expect(open).toEqual([])
    expect([...answers.keys()]).toContain('policy_denied')
    expect([...answers.keys()]).not.toContain('answered')
  }, 90_000)

  it.each(['it joins this one', 'this one joins it'] as const)('starts from the default after a Remove, also when a level was kept for its account before: %s', async (way) => {
    const name = way === 'it joins this one' ? 'in' : 'out'
    const [owner, caller] = await Promise.all([computer(fabric, `took-${name}-owner`), computer(fabric, `took-${name}-caller`)])
    const again = async () => (name === 'in' ? (await fabric.pair(owner!, caller!)).callerOnOwner : (await fabric.pair(caller!, owner!)).ownerOnCaller)
    const first = await lists(owner!, caller!, 'd')
    await give(owner!, first, FULL)
    // Kept for its account, and nothing uses it up: no row of the account comes back.
    await automatic(owner!, false)
    expect(peersOf(owner!).reserved(computerReservation(caller!.endpoint))).toBeDefined()
    const byHand = await again()
    expect(saved(owner!, byHand)).toMatchObject({ ...FULL, blocked: false })
    await owner!.dispatch('netEngine.remove', { node: byHand }, true)
    expect(peersOf(owner!).earlierAccess(caller!.endpoint)).toBeUndefined()
    const last = await again()
    expect(saved(owner!, last)).toMatchObject({ ...WORK, blocked: false })
    expect(device(owner!, last)?.hadAccess).toBeUndefined()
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

describe('a level while its pairing is not one', () => {
  const KEY = '66'.repeat(32)
  function setup() {
    const dir = mkdtempSync(join(tmpdir(), 'level-kept-'))
    const db = new NetDatabase({ profileDir: dir })
    onTestFinished(() => {
      db.close()
      rmSync(dir, { recursive: true, force: true })
    })
    const policy = new SqliteNodePolicy(db, { now: () => 1 } as never)
    const open = () => {
      const peers = new EnginePeerStore(db)
      peers.policyMoved = () => policy.reread()
      return peers
    }
    const row = (change: Partial<EnginePeerRow> = {}): Omit<EnginePeerRow, 'localId' | 'ownEnrollment'> =>
      ({ endpoint: KEY, fingerprint: 'f', grant: String(Math.random()), name: 'Mac', state: 'connected', pairedAt: 1, ...change })
    return { db, policy, peers: open(), open, row }
  }

  it('goes to no new pairing while its owner\'s Remove is still running, and stays when the other side ended it', () => {
    for (const [ended, level] of [[undefined, WORK], [{ at: 1, why: 'removed_there' }, FULL]] as const) {
      const { peers, policy, row } = setup()
      const node = peers.add(row()).localId
      policy.set(node, FULL)
      peers.markRemoving([node], ended ? { ended } : {})
      expect(peers.get(node)?.state).toBe('removing')
      expect(peers.earlierAccess(KEY)).toBe(ended ? node : undefined)
      expect(policy.saved(peers.add(row()).localId)).toMatchObject(level)
    }
  })

  it('leaves with a join that was cancelled, and is still kept for the computer', () => {
    const { peers, policy, row } = setup()
    const first = peers.add(row({ source: 'account', computerBinding: 'a'.repeat(64) })).localId
    policy.set(first, VIEW)
    peers.prune(first, true)
    const kept = peers.reserved(computerReservation(KEY))!
    const joining = peers.add(row({ state: 'consented', grant: '' })).localId
    expect(policy.saved(joining)).toMatchObject(VIEW)
    peers.forgetUnpaired(joining)
    expect(peers.get(joining)).toBeUndefined()
    expect(policy.list()).toMatchObject([{ node: kept, ...VIEW }])
  })

  it('goes to the row an add over SSH waits with only together with the computer it is', () => {
    const { db, peers, policy, row } = setup()
    const first = peers.add(row({ source: 'account', computerBinding: 'a'.repeat(64) })).localId
    policy.set(first, FULL)
    peers.prune(first, true)
    const waiting = peers.add(row({ endpoint: '', grant: '', state: 'ssh_requested', source: 'ssh' })).localId
    const answered = (endpoint: string) => peers.addedOverSsh(waiting, { endpoint, state: 'ssh_granted' })
    db.database.exec("CREATE TRIGGER stopped BEFORE UPDATE OF state ON net_engine_peers BEGIN SELECT RAISE(ABORT,'stopped'); END")
    expect(() => answered(KEY)).toThrow()
    db.database.exec('DROP TRIGGER stopped')
    expect(peers.hasAccess(waiting)).toBe(false)
    // Another computer answers at that address when the add is tried again.
    expect(answered('77'.repeat(32))).toMatchObject({ state: 'ssh_granted' })
    expect(policy.saved(waiting)).toMatchObject(WORK)
    expect(answered(KEY)).toBeUndefined()
    expect(policy.saved(peers.reserved(computerReservation(KEY))!)).toMatchObject(FULL)
  })

  it('is no more than the default once the account refused it, and is neither raised nor let in by that', () => {
    for (const [level, left] of [[FULL, WORK], [VIEW, VIEW], [{ ...FULL, blocked: true }, { ...WORK, blocked: true }]] as const) {
      const { peers, policy, row } = setup()
      const node = peers.add(row({ source: 'account' })).localId
      policy.set(node, level)
      peers.update(node, { hadAccess: FULL })
      peers.forgetLevel(KEY)
      expect(policy.saved(node)).toMatchObject(left)
      expect(peers.get(node)?.hadAccess).toBeUndefined()
    }
  })

  it('is no more than the default once the account refused it, also when that computer had signed out itself before', () => {
    for (const [source, left] of [['account', WORK], [undefined, FULL]] as const) {
      const { peers, policy, row } = setup()
      const node = peers.add(row({ ...(source ? { source, computerBinding: 'a'.repeat(64) } : {}) })).localId
      policy.set(node, FULL)
      peers.markRemoving([node], { ended: { at: 1, why: 'signed_out_there' } })
      peers.forgetLevel(KEY)
      // A pairing made by hand is no part of what the account refused.
      expect(policy.saved(peers.earlierAccess(KEY)!)).toMatchObject(left)
    }
  })

  it('is no more than the default once the account refused it, also on a pairing made by hand that does not let it in', () => {
    for (const [change, left] of [
      [{ accountGrant: 'a'.repeat(64), accountOnly: true }, WORK],
      [{ grant: '', ways: 'out' }, WORK],
      [{ grant: '', source: 'ssh', ssh: { requestId: 'a'.repeat(32), routeId: 'r' } }, WORK],
      [{ source: 'ssh', ways: 'in' }, FULL],
      [{}, FULL],
      [{ ways: 'in' }, FULL]
    ] as const) {
      const { peers, policy, row } = setup()
      const node = peers.add(row()).localId
      peers.update(node, change)
      policy.set(node, FULL)
      peers.forgetLevel(KEY)
      expect(policy.saved(peers.earlierAccess(KEY)!)).toMatchObject(left)
    }
  })

  it.each([
    ['Full control', FULL, WORK, WORK],
    ['View and chat', VIEW, VIEW, WORK],
    ['View and chat, blocked', { ...VIEW, blocked: true }, { ...VIEW, blocked: true }, { ...WORK, blocked: true }]
  ] as const)('kept from before an Allow is raised by no sign-out, and is over with a refusal: %s', (_name, level, signedOut, refused) => {
    for (const [keepAccess, left] of [[true, signedOut], [false, refused]] as const) {
      const { peers, policy, row } = setup()
      const automatic = { source: 'account', computerBinding: 'a'.repeat(64) } as const
      const before = peers.add(row(automatic)).localId
      policy.set(before, level)
      peers.prune(before, true)
      const allowed = peers.add(row({ source: 'account' })).localId
      policy.set(allowed, { ...VIEW, blocked: false })
      peers.prune(allowed, keepAccess)
      const key = computerReservation(KEY)
      expect(policy.saved(peers.add(row(automatic), peers.reserved(key) ? key : undefined).localId)).toMatchObject(left)
    }
  })

  /** What a build from before levels were kept left of a Mousse ID computer: its settings, and no `had_access`. */
  function leftBehind(level: object) {
    const s = setup()
    const node = s.peers.add(s.row({ source: 'account', computerBinding: 'a'.repeat(64) })).localId
    s.policy.set(node, level)
    s.peers.prune(node, true)
    s.db.database.exec('ALTER TABLE net_engine_pending_access DROP COLUMN had_access')
    const kept = s.peers.reserved(computerReservation(KEY))!
    return { ...s, now: () => s.policy.saved(kept) }
  }

  it.each([
    ['Full control', FULL, WORK],
    ['View and chat', VIEW, VIEW],
    ['stricter in some, wider in others', { ...FULL, maxPermissionMode: 'ask' }, { ...WORK, maxPermissionMode: 'ask' }],
    ['no reach for its agents', { ...FULL, work: false, agentReach: 'none' }, { ...WORK, work: false, agentReach: 'none' }]
  ] as const)('is no more than the default for a blocked one an earlier build left behind: %s', (_name, had, capped) => {
    const { policy, open, row, now } = leftBehind({ ...had, blocked: true })
    const peers = open()
    expect(now()).toMatchObject({ ...capped, blocked: true })
    // Only once: what its owner chooses from here on is kept whole.
    policy.set(now().node, FULL)
    open()
    expect(now()).toMatchObject({ ...FULL, blocked: true })
    policy.set(now().node, capped)
    const back = peers.add(row()).localId
    expect(policy.saved(back)).toMatchObject(capped)
    expect(peers.get(back)?.hadAccess).toBeUndefined()
  })

  it('is as it was for one an earlier build left behind that was not blocked', () => {
    const { open, now } = leftBehind(FULL)
    open()
    expect(now()).toMatchObject({ ...FULL, blocked: false })
  })
})

describe('what it had before, while the account does not list it', () => {
  const KEY = '55'.repeat(32)
  const RESERVED = computerReservation(KEY)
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
    const add = (binding = 'a') =>
      peers.add(
        { endpoint: KEY, fingerprint: 'f', grant: String(Math.random()), name: 'Mac', state: 'connected', source: 'account', computerBinding: binding.repeat(64), pairedAt: 1 },
        peers.reserved(RESERVED) ? RESERVED : undefined
      ).localId
    const node = add()
    policy.set(node, VIEW)
    peers.update(node, { hadAccess: FULL })
    return { peers, policy, add, node }
  }

  it('comes along with its level when it is back', () => {
    const { peers, policy, add, node } = setup()
    peers.prune(node, true)
    const back = add('b')
    expect(policy.saved(back)).toMatchObject(VIEW)
    expect(peers.get(back)?.hadAccess).toEqual(FULL)
  })

  it('goes with its level when its owner removes it, blocked or not', () => {
    for (const blocked of [false, true]) {
      const { peers, policy, add, node } = setup()
      policy.set(node, { blocked })
      peers.prune(node)
      const back = add('b')
      expect(policy.saved(back)).toMatchObject({ ...WORK, blocked })
      expect(peers.get(back)?.hadAccess).toBeUndefined()
    }
  })

  it('is not left behind for the account when a pairing made by hand since is the one removed', () => {
    const { peers, policy, add, node } = setup()
    peers.prune(node, true)
    const byHand = peers.add({ endpoint: KEY, fingerprint: 'f', grant: '7', name: 'Mac', state: 'connected', pairedAt: 2 }).localId
    expect(policy.saved(byHand)).toMatchObject(VIEW)
    expect(peers.reserved(RESERVED)).toBeDefined()
    peers.prune(byHand)
    const back = add('b')
    expect(policy.saved(back)).toMatchObject(WORK)
    expect(peers.get(back)?.hadAccess).toBeUndefined()
  })

  it('is said no more once its level is no less than that', () => {
    const { peers, policy, add, node } = setup()
    policy.set(node, FULL)
    peers.prune(node, true)
    expect(peers.get(add('b'))?.hadAccess).toBeUndefined()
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
