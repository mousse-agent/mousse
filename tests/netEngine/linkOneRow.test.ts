/**
 * One row per device: adding a paired computer over SSH joins its row, an SSH add that fails or is given up leaves
 * nothing, and two rows stored for one device become one at a start.
 */
import { afterAll, describe, expect, it, vi } from 'vitest'
import type { NodeId } from '../../src/shared/net'
import { SqliteRemoteLists } from '../../src/mms/net/store/remoteLists'
import type { EnginePeerStore } from '../../src/mms/netEngine/store'
import { eventually as waitFor, type Computer } from './checks/harness'
import { computer, device, fabricOf, stored } from './linkStateKit'

vi.hoisted(() => {
  Object.assign(process.env, {
    MOUSSE_NET_ENGINE_PAIRING_RETRY_MS: '150',
    MOUSSE_NET_ENGINE_ROW_STUCK_MS: '300'
  })
})

const eventually = (check: () => void) => waitFor(check, 10_000)
const devices = (on: Computer) => on.mms.netEngine.status().devices
const peersOf = (on: Computer) =>
  (on.mms.netEngine as unknown as { started: { peers: EnginePeerStore } }).started.peers

describe('one row per device', () => {
  const fabric = fabricOf()
  afterAll(() => fabric.close(), 60_000)

  /** Adds `to` over SSH from `from`, as its window does. */
  async function sshAdd(from: Computer, to: Computer, host: string): Promise<{ node: NodeId }> {
    if (!fabric.network.sshServers.has(host)) await fabric.sshServer(host, to)
    const { routeId } = await from.dispatch('netEngine.ssh.resolve', { target: `me@${host}` }, true)
    const { sha256 } = await from.dispatch('netEngine.ssh.probe', { routeId, host }, true)
    await from.dispatch('netEngine.ssh.trust', { routeId, sha256, host }, true)
    await from.dispatch('netEngine.ssh.profiles', { routeId, host, user: 'me' }, true)
    const selector = to.mms.sshRemote()!.selectorOf(to.mms.netEngine.profileDir)
    return from.dispatch('netEngine.ssh.connect', { routeId, target: `me@${host}`, host, user: 'me', selector }, true)
  }
  const loseOnce = () => {
    fabric.network.sshLose = (request) => {
      if (request.op !== 'prepare') return false
      fabric.network.sshLose = undefined
      return true
    }
  }

  it('gives a device that only used this computer the other direction, on the same row on both sides', async () => {
    const owner = await computer(fabric, 'in-owner'),
      caller = await computer(fabric, 'in-caller')
    const { callerOnOwner, ownerOnCaller } = await fabric.pair(owner, caller, { back: false })
    expect(device(owner, callerOnOwner)?.direction).toBe('in')
    // Each names the other by the ID it shows for itself.
    expect(device(owner, callerOnOwner)?.shortId).toBe(caller.mms.netEngine.status().me?.device)
    expect(device(caller, ownerOnCaller)?.shortId).toBe(owner.mms.netEngine.status().me?.device)
    await sshAdd(owner, caller, 'in-caller.test')
    await eventually(() => {
      expect(devices(owner).map((row) => row.node)).toEqual([callerOnOwner])
      expect(device(owner, callerOnOwner)?.direction).toBeUndefined()
      expect(owner.mms.netEngine.online(callerOnOwner)).toBe(true)
      expect(devices(caller).map((row) => row.node)).toEqual([ownerOnCaller])
      expect(device(caller, ownerOnCaller)?.direction).toBeUndefined()
      expect(fabric.network.holds(caller.endpoint, owner.endpoint)).toBe(true)
    })
  }, 60_000)

  it('makes one row both ways of two computers that add each other', async () => {
    const one = await computer(fabric, 'each-one'),
      two = await computer(fabric, 'each-two')
    await sshAdd(one, two, 'each-two.test')
    await eventually(() => expect(devices(one).map((row) => row.state)).toEqual(['connected']))
    await sshAdd(two, one, 'each-one.test')
    await eventually(() => {
      for (const on of [one, two]) {
        expect(devices(on).map((row) => row.direction)).toEqual([undefined])
        expect(on.mms.netEngine.online(devices(on)[0]!.node as NodeId)).toBe(true)
      }
    })
  }, 60_000)

  it('connects a device that had removed this computer again, on its row', async () => {
    const owner = await computer(fabric, 'again-owner'),
      caller = await computer(fabric, 'again-caller')
    const { callerOnOwner, ownerOnCaller } = await fabric.pair(owner, caller)
    await owner.dispatch('netEngine.remove', { node: callerOnOwner }, true)
    await eventually(() => {
      expect(devices(caller)).toEqual([])
      expect(caller.mms.netEngine.status().ended).toMatchObject([{ node: ownerOnCaller, why: 'removed_there' }])
    })
    await sshAdd(caller, owner, 'again-owner.test')
    await eventually(() => {
      expect(devices(caller).map((row) => row.node)).toEqual([ownerOnCaller])
      expect(caller.mms.netEngine.status().ended ?? []).toEqual([])
      expect(caller.mms.netEngine.online(ownerOnCaller)).toBe(true)
    })
  }, 60_000)

  it('keeps an add whose answer was lost as unfinished, and Connect again finishes that one', async () => {
    const from = await computer(fabric, 'lost-from'),
      to = await computer(fabric, 'lost-to')
    loseOnce()
    await expect(sshAdd(from, to, 'lost-to.test')).rejects.toBeTruthy()
    expect(devices(from)).toMatchObject([{ state: 'finishing', unfinished: true, linkValid: true }])
    const [{ node }] = devices(from) as [{ node: string }]
    await sshAdd(from, to, 'lost-to.test')
    await eventually(() => expect(devices(from)).toMatchObject([{ node, state: 'connected' }]))
    expect(devices(from)).toHaveLength(1)
  }, 60_000)

  it('finishes an add whose answer was lost with Retry', async () => {
    const from = await computer(fabric, 'retry-from'),
      to = await computer(fabric, 'retry-to')
    loseOnce()
    await expect(sshAdd(from, to, 'retry-to.test')).rejects.toBeTruthy()
    const [{ node }] = devices(from) as [{ node: string }]
    await from.dispatch('netEngine.retry', { node }, true)
    await eventually(() => expect(devices(from)).toMatchObject([{ node, state: 'connected' }]))
  }, 60_000)

  it('joins the pairing made with that computer while the add still ran', async () => {
    const from = await computer(fabric, 'race-from'),
      to = await computer(fabric, 'race-to')
    const release = from.fake!.hold('peer.addresses.set')
    const added = sshAdd(from, to, 'race-to.test')
    await eventually(() => expect(from.fake!.held('peer.addresses.set')).toBe(1))
    // `to` is let in here by an invitation meanwhile.
    const { callerOnOwner } = await fabric.pair(from, to, { back: false })
    release()
    expect((await added).node).toBe(callerOnOwner)
    await eventually(() => expect(devices(from)).toMatchObject([{ node: callerOnOwner, state: 'connected' }]))
    expect(from.mms.netEngine.peerRows().filter((row) => row.endpoint === to.endpoint)).toHaveLength(1)
  }, 60_000)

  it('turns a device on that was off, and leaves one off that was turned off while the add ran', async () => {
    const from = await computer(fabric, 'off-from'),
      to = await computer(fabric, 'off-to')
    const { callerOnOwner: node } = await fabric.pair(from, to, { back: false })
    const off = () => from.dispatch('bridge.policy', { node, blocked: true }, true)
    const isOff = () => from.mms.net.runtime().policy.isBlocked(node)
    await off()
    const release = from.fake!.hold('peer.addresses.set')
    const added = sshAdd(from, to, 'off-to.test')
    await eventually(() => expect(from.fake!.held('peer.addresses.set')).toBe(1))
    expect(isOff()).toBe(true)
    release()
    expect((await added).node).toBe(node)
    expect(isOff()).toBe(false)

    const late = await computer(fabric, 'off-late')
    const hold = from.fake!.hold('peer.addresses.set')
    const adding = sshAdd(from, late, 'off-late.test')
    await eventually(() => expect(from.fake!.held('peer.addresses.set')).toBe(1))
    const { callerOnOwner: other } = await fabric.pair(from, late, { back: false })
    await from.dispatch('bridge.policy', { node: other, blocked: true }, true)
    hold()
    expect((await adding).node).toBe(other)
    expect(from.mms.net.runtime().policy.isBlocked(other)).toBe(true)
  }, 60_000)

  it('leaves no row after an add the other computer turned down', async () => {
    const from = await computer(fabric, 'down-from'),
      to = await computer(fabric, 'down-to')
    await fabric.sshServer('down-to.test', to)
    const server = fabric.network.sshServers.get('down-to.test')!
    const serve = server.serve
    server.serve = async (request) => (request.op === 'prepare' ? { error: 'remote_not_running' } : serve(request))
    await expect(sshAdd(from, to, 'down-to.test')).rejects.toMatchObject({ details: { reason: 'remote_not_running' } })
    expect(devices(from)).toEqual([])
  }, 60_000)

  it('ends an unfinished add once its request is too old, at a start too', async () => {
    const from = await computer(fabric, 'old-from'),
      to = await computer(fabric, 'old-to')
    loseOnce()
    await expect(sshAdd(from, to, 'old-to.test')).rejects.toBeTruthy()
    const [{ node }] = devices(from) as [{ node: NodeId }]
    const row = stored(from, node)!
    peersOf(from).update(node, { ssh: { ...row.ssh!, issuedAt: row.ssh!.issuedAt! - 2 * 86_400 } })
    await fabric.restartEngine(from)
    await eventually(() => expect(devices(from)).toEqual([]))
  }, 60_000)

  it('merges two rows of one device at a start: both directions, the narrower access, the grant that serves', async () => {
    const owner = await computer(fabric, 'merge-owner'),
      caller = await computer(fabric, 'merge-caller')
    const { callerOnOwner, grant } = await fabric.pair(owner, caller, { back: false })
    owner.mms.net.runtime().policy.set(callerOnOwner, { work: true, terminal: false })
    const other = owner.mms.netEngine.pair({
      endpoint: caller.endpoint,
      fingerprint: 'other',
      name: 'other',
      grant: '',
      state: 'connected',
      ways: 'out',
      addresses: ['tcp://192.168.64.200:47100']
    })
    const blocked = owner.mms.netEngine.pair({
      endpoint: caller.endpoint,
      fingerprint: 'third',
      name: 'third',
      grant: '4242',
      state: 'connected',
      ways: 'in'
    })
    owner.mms.net.runtime().policy.set(blocked.localId, { terminal: true, work: false })
    // The access of a row that let nothing in is no setting of what the device may do here.
    owner.mms.net.runtime().policy.set(other.localId, { maxPermissionMode: 'ask' })
    const lists = (): SqliteRemoteLists => new SqliteRemoteLists(owner.mms.net.runtime().db, { now: () => 5 } as never)
    lists().setPositions(callerOnOwner, [['t1', 1]])
    lists().setPositions(other.localId, [['t1', 9], ['t2', 2]])
    expect(devices(owner)).toHaveLength(3)
    await fabric.restartEngine(owner)
    await eventually(() => expect(devices(owner).map((row) => row.node)).toEqual([callerOnOwner]))
    expect(stored(owner, callerOnOwner)).toMatchObject({ grant, addresses: ['tcp://192.168.64.200:47100'] })
    expect(device(owner, callerOnOwner)?.direction).toBeUndefined()
    expect(owner.mms.net.runtime().policy.get(callerOnOwner)).toMatchObject({
      work: false,
      terminal: false,
      blocked: false,
      maxPermissionMode: 'accept_edits'
    })
    expect(fabric.network.holds(owner.endpoint, caller.endpoint)).toBe(true)
    // Its threads stay where they were in the list here.
    expect([...lists().positions(callerOnOwner)]).toEqual([['t1', 1], ['t2', 2]])
  }, 60_000)

  it('keeps what this computer has of its threads when two rows become one, the newer copies of the two', async () => {
    const owner = await computer(fabric, 'lists-owner'),
      caller = await computer(fabric, 'lists-caller')
    const { callerOnOwner: into } = await fabric.pair(owner, caller, { back: false })
    const lists = (now: number) => new SqliteRemoteLists(owner.mms.net.runtime().db, { now: () => now } as never)
    const other = (grant: string) =>
      owner.mms.netEngine.pair({ endpoint: caller.endpoint, fingerprint: 'other', name: 'other', grant, state: 'connected' }).localId
    const newer = other('4251')
    const copies = () => [lists(9).copy(into, 'lists')?.data, ...['t1', 't2'].map((thread) => lists(9).copy(into, { thread })?.data)]
    const kept = ['new', 'read last here', 'only here']
    lists(5).saveCopy(into, 'lists', 'old')
    lists(9).saveCopy(into, { thread: 't1' }, 'read last here')
    lists(9).saveCopy(newer, 'lists', 'new')
    lists(5).saveCopy(newer, { thread: 't1' }, 'old')
    lists(5).saveCopy(newer, { thread: 't2' }, 'only here')
    lists(9).markOpened(newer, 't1')
    peersOf(owner).absorb([newer], into, {})
    expect(copies()).toEqual(kept)
    expect([...lists(9).opened()]).toEqual([[`${into}|t1`, 9]])
    const older = other('4252')
    lists(7).saveCopy(older, 'lists', 'old')
    peersOf(owner).absorb([older], into, {})
    expect(copies()).toEqual(kept)
  }, 60_000)

  it('keeps a device blocked when one of its two rows was', async () => {
    const owner = await computer(fabric, 'block-owner'),
      caller = await computer(fabric, 'block-caller')
    const { callerOnOwner } = await fabric.pair(owner, caller)
    const other = owner.mms.netEngine.pair({
      endpoint: caller.endpoint,
      fingerprint: 'other',
      name: 'other',
      grant: '4243',
      state: 'connected'
    })
    owner.mms.net.runtime().policy.set(other.localId, { blocked: true })
    await fabric.restartEngine(owner)
    await eventually(() => expect(devices(owner).map((row) => row.node)).toEqual([callerOnOwner]))
    expect(owner.mms.net.runtime().policy.get(callerOnOwner).blocked).toBe(true)
  }, 60_000)
})
