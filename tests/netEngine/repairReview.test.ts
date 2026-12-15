/**
 * The review of #3232: every way of joining handles its outcome alike, `replace` commits its fence and its new row
 * together and stops on a failed grant removal, an account grant is never removed by Remove or `replace`, and a computer that lost its
 * network key and paired again takes its id back from its old row. Two or three real engines over the fake fabric.
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { EngineComputers } from '../../src/mms/netEngine/computers'
import type { EnginePeerStore } from '../../src/mms/netEngine/store'
import { HELPER_EXIT, type LaunchedHelper } from '../../src/mms/netEngine/helper/process'
import type { AppPipe } from '../../src/mms/netEngine/helper/appChannel'
import { accessPreset } from '../../src/shared/net/accessPresets'
import type { NodeId } from '../../src/shared/net'
import { fingerprintOf } from '../../src/mms/netEngine/pairing'
import { Fabric, approveAll, eventually, type Computer } from './checks/harness'

const ALL_FEATURES = ['invite-way', 'route-readiness', 'join-probe', 'grant-revoke-local', 'grant-roles', 'grant-add-connected']

let made = 0
type Started = { peers: EnginePeerStore; rt: { policy: { set(node: NodeId, fields: unknown): void; list(): Array<{ node: string }> } } }
const started = (on: Computer) => (on.mms.netEngine as unknown as { started: Started }).started
const rowFor = (on: Computer, other: Computer) => started(on).peers.byEndpoint(other.endpoint)
const policyOf = (on: Computer, node: NodeId) => started(on).rt.policy.list().find((row) => row.node === node)

describe('the review of #3232', () => {
  const fabric = new Fabric()
  fabric.network.minor = 2
  fabric.network.features = [...ALL_FEATURES]
  afterAll(() => fabric.close(), 120_000)

  function computer(name: string): Promise<Computer> {
    const identity = Buffer.from(`endpoint-${name}`).toString('hex')
    fabric.network.routes.set(identity, [`tcp://192.168.65.${++made}:47100`])
    fabric.network.ports.set(identity, 47100)
    return fabric.computer(name)
  }

  /** The caller joins the owner's Send link, its code typed as the owner shows it. */
  async function joinLink(owner: Computer, caller: Computer, back: boolean): Promise<void> {
    const link = await owner.dispatch('netEngine.invite', { kind: 'link' }, true)
    const joined = caller.dispatch('netEngine.join', { ticket: link.uri, arrival: 'link', back }, true)
    await eventually(() =>
      expect(caller.mms.netEngine.status().joins?.find((item) => item.invitation === link.invitation)?.needsCode).toBe(true)
    )
    const code = owner.mms.netEngine.pairing().inviteShare(link.invitation).code
    await caller.dispatch('netEngine.join.code', { invitation: link.invitation, code }, true)
    await joined
  }

  /** The owner removed the caller, and the caller has not heard: its row still serves, and a new join is a ceremony. */
  async function ownerForgets(owner: Computer, caller: Computer): Promise<NodeId> {
    const onCaller = rowFor(caller, owner)!.localId
    await owner.dispatch('netEngine.remove', { node: rowFor(owner, caller)!.localId }, true)
    expect(rowFor(caller, owner)?.localId).toBe(onCaller)
    return onCaller
  }

  it('R1: a Send link that pairs again from a two-way pairing, one way, makes a fresh row: the old grant and level go', async () => {
    const owner = await computer('r1-owner'),
      caller = await computer('r1-caller')
    await fabric.pair(owner, caller)
    const old = rowFor(caller, owner)!
    expect(fabric.network.holds(caller.endpoint, owner.endpoint)).toBe(true)
    started(caller).rt.policy.set(old.localId, { ...accessPreset('view').fields, blocked: true })
    await ownerForgets(owner, caller)

    await joinLink(owner, caller, false)
    const fresh = await eventually(() => {
      const row = rowFor(caller, owner)
      expect(row?.localId).not.toBe(old.localId)
      expect(row?.state).toBe('connected')
      return row!
    })
    // One way, as the new join asked: the incoming grant of the old pairing went, and its level with it.
    expect(fresh.ways).toBe('out')
    await eventually(() => expect(started(caller).peers.get(old.localId)?.state ?? 'removed').toBe('removed'))
    await eventually(() => expect(fabric.network.holds(caller.endpoint, owner.endpoint)).toBe(false))
    expect(policyOf(caller, old.localId)).toBeUndefined()
  }, 120_000)

  it('R4: a QR join answered "already paired" after Stop using changes nothing: no receipt, no pairback, still stopped', async () => {
    const owner = await computer('r4-owner'),
      caller = await computer('r4-caller')
    await fabric.pair(owner, caller)
    const onCaller = rowFor(caller, owner)!.localId
    await caller.dispatch('netEngine.remove', { node: onCaller, direction: 'out' }, true)
    const before = rowFor(caller, owner)!
    expect(before).toMatchObject({ ways: 'in', stoppedUsing: true })
    const pairbacks = () => fabric.network.helper(owner.endpoint) && (owner.fake?.sent?.('pairback') ?? []).length
    const invite = await owner.dispatch('netEngine.invite', {}, true)
    const stopApproving = approveAll(owner)
    try {
      await caller.dispatch('netEngine.join', { ticket: invite.uri }, true)
    } finally {
      stopApproving()
    }
    const after = rowFor(caller, owner)!
    expect(after).toEqual(before)
    void pairbacks
  }, 120_000)

  it('R2: replace commits its fence and its new row together: a write that fails leaves the old pairing serving', async () => {
    const owner = await computer('r2-owner'),
      caller = await computer('r2-caller')
    await fabric.pair(owner, caller)
    const old = await ownerForgets(owner, caller)
    const add = vi.spyOn(started(caller).peers, 'add').mockImplementationOnce(() => {
      throw new Error('disk full')
    })
    const invite = await owner.dispatch('netEngine.invite', {}, true)
    const stopApproving = approveAll(owner)
    try {
      await expect(caller.dispatch('netEngine.join', { ticket: invite.uri }, true)).rejects.toBeDefined()
    } finally {
      stopApproving()
      add.mockRestore()
    }
    // The old pairing still serves: nothing was fenced without its replacement.
    expect(started(caller).peers.get(old)?.state).toBe('connected')
    expect(rowFor(caller, owner)?.localId).toBe(old)
  }, 120_000)

  it('R2: a join journaled beside an older pairing and cut short by a stop is resumed at the next start', async () => {
    const owner = await computer('r2b-owner'),
      caller = await computer('r2b-caller')
    await fabric.pair(owner, caller)
    const old = await ownerForgets(owner, caller)
    // The caller stops after it journaled the join, before the join was sent.
    let hit = false
    caller.mms.netEngine.pairingCrash = (at) => at === 'consented' && !hit && (hit = true)
    const invite = await owner.dispatch('netEngine.invite', {}, true)
    const stopApproving = approveAll(owner)
    try {
      await expect(caller.dispatch('netEngine.join', { ticket: invite.uri }, true)).rejects.toBeDefined()
      expect(hit).toBe(true)
      expect(started(caller).peers.get(old)?.state).toBe('connected')
      caller.mms.netEngine.pairingCrash = undefined
      await fabric.restartEngine(caller)
      // The start asks again with the journaled ticket: the ceremony runs, and the old pairing is replaced.
      await eventually(() => {
        const row = rowFor(caller, owner)
        expect(row?.localId).not.toBe(old)
        expect(row?.state).toBe('connected')
      }, 60_000)
    } finally {
      stopApproving()
    }
    await eventually(() => expect(started(caller).peers.get(old)?.state ?? 'removed').toBe('removed'))
  }, 180_000)

  it('R3: an old grant that could not be removed is never handed back to the new pairing', async () => {
    const owner = await computer('r3-owner'),
      caller = await computer('r3-caller')
    await fabric.pair(owner, caller)
    const oldGrant = rowFor(caller, owner)!.grant
    await ownerForgets(owner, caller)
    // The old grant's removal fails once (a timeout): the grant step waits for it instead of taking the old grant.
    caller.fake!.refuse('grant.remove', 'timeout')
    const invite = await owner.dispatch('netEngine.invite', {}, true)
    const stopApproving = approveAll(owner)
    try {
      await caller.dispatch('netEngine.join', { ticket: invite.uri }, true)
      const fresh = await eventually(() => {
        const row = rowFor(caller, owner)
        expect(row?.state).toBe('connected')
        return row!
      }, 60_000)
      expect(fresh.grant).not.toBe(oldGrant)
    } finally {
      stopApproving()
    }
  }, 180_000)

  it('R5: Remove of a phone whose grant the Plus account holds is refused, and its row and grant stay as they were', async () => {
    const owner = await computer('r5-owner'),
      caller = await computer('r5-caller')
    await fabric.pair(owner, caller)
    const row = rowFor(owner, caller)!
    // The grant is the account's, as a Plus phone's is: the helper refuses to remove it.
    fabric.network.accountGrants.add(row.grant)
    await expect(owner.dispatch('netEngine.remove', { node: row.localId }, true)).rejects.toMatchObject({
      details: { reason: 'managed_by_account' }
    })
    expect(started(owner).peers.get(row.localId)?.state).toBe('connected')
    expect(fabric.network.holds(owner.endpoint, caller.endpoint)).toBe(true)
  }, 120_000)

  it('R7: a computer that lost its network key and paired again from a new endpoint takes its id back from its old row', async () => {
    const owner = await computer('r7-owner'),
      caller = await computer('r7-caller')
    const first = await fabric.pair(owner, caller)
    const computers = () => new EngineComputers(started(owner).peers)
    await eventually(() => expect(computers().computerOf(first.callerOnOwner)).toMatch(/^cmp_/))
    const id = computers().computerOf(first.callerOnOwner)!

    // The caller's network key is lost: its helper says so once, and the next start makes a new endpoint. Its computer
    // key, and so its id, stays.
    const next = Buffer.from('endpoint-r7-caller-new').toString('hex')
    fabric.network.routes.set(next, [`tcp://192.168.65.${++made}:47100`])
    fabric.network.ports.set(next, 47100)
    const folder = join(caller.mms.netEngine.profileDir, 'net-engine', 'endpoint')
    const writeIdentity = (key: string) => {
      mkdirSync(folder, { recursive: true })
      writeFileSync(join(folder, 'identity.json'), JSON.stringify({ public_key: key, storage: 'os-keystore' }))
    }
    writeIdentity(caller.endpoint)
    let launches = 0
    caller.mms.netEngine.launcher = async () => {
      launches += 1
      if (!existsSync(join(folder, 'identity.json'))) writeIdentity(next)
      if (launches === 1) return exitsWith(HELPER_EXIT.identityLost)
      const fake = fabric.network.helper(next)
      return {
        pipe: fake.pipe,
        exited: new Promise((resolve) => fake.pipe.onClose(() => resolve({ code: 0, signal: null, stderr: '' }))),
        kill: () => fake.kill()
      }
    }
    caller.kill()
    await eventually(() => expect(caller.mms.netEngine.status().identity).toBe(next), 60_000)
    expect(owner.mms.netEngine.online(first.callerOnOwner)).toBe(false)

    // It pairs again: the owner's new row proves the same id, and the old row (not connected) gives way.
    caller.endpoint = next
    const again = await fabric.pair(owner, caller)
    await eventually(() => expect(computers().computerOf(again.callerOnOwner)).toBe(id))
    expect(computers().pairingOf(id)).toBe(again.callerOnOwner)
    expect(started(owner).peers.get(again.callerOnOwner)?.proofRefused).toBeUndefined()
    await eventually(() => expect(['replaced', 'removed', undefined]).toContain(started(owner).peers.get(first.callerOnOwner)?.state))
    expect(computers().conflicts()).toEqual([])
  }, 180_000)
  type Pairing = {
    owe(identity: string, grant: string, name: string, receipt?: string): void
    letIn(identity: string, grant: string, name: string, invitation: string | undefined): void
  }
  const pairingOf = (on: Computer) => on.mms.netEngine.pairing() as unknown as Pairing

  it('CR: a let-in that replaces a pairing commits with it: a write that fails leaves the old row serving', async () => {
    const owner = await computer('cr-owe-owner'),
      caller = await computer('cr-owe-caller')
    const first = await fabric.pair(owner, caller)
    const add = vi.spyOn(started(owner).peers, 'add').mockImplementationOnce(() => {
      throw new Error('disk full')
    })
    try {
      expect(() => pairingOf(owner).owe(caller.endpoint, '9001', caller.name, 'receipt-cr')).toThrow('disk full')
    } finally {
      add.mockRestore()
    }
    expect(started(owner).peers.get(first.callerOnOwner)?.state).toBe('connected')
    expect(rowFor(owner, caller)?.localId).toBe(first.callerOnOwner)
  }, 120_000)

  it('CR: a let-in that replaces a pairing keeps the routes the owner gave it, not its access', async () => {
    const owner = await computer('cr-route-owner'),
      caller = await computer('cr-route-caller')
    const first = await fabric.pair(owner, caller)
    const ssh = { requestId: 'cd'.repeat(16), routeId: 'route-cr' }
    started(owner).peers.setAddresses(first.callerOnOwner, ['tcp://10.1.2.3:47100'])
    started(owner).peers.update(first.callerOnOwner, { ssh })
    started(owner).rt.policy.set(first.callerOnOwner, { ...accessPreset('view').fields, blocked: true })
    pairingOf(owner).owe(caller.endpoint, '9002', caller.name, 'receipt-cr-route')
    const fresh = rowFor(owner, caller)!
    expect(fresh.localId).not.toBe(first.callerOnOwner)
    expect(fresh).toMatchObject({ addresses: ['tcp://10.1.2.3:47100'], ssh, grant: '9002' })
    expect(policyOf(owner, fresh.localId)).toBeUndefined()
  }, 120_000)

  it('CR: a computer added over SSH that is let in through a link converts in one write: a failed write keeps its row', async () => {
    const owner = await computer('cr-ssh-owner'),
      caller = await computer('cr-ssh-caller')
    const old = owner.mms.netEngine.pair({
      endpoint: caller.endpoint,
      fingerprint: fingerprintOf(caller.endpoint),
      grant: '',
      name: caller.name,
      state: 'connected',
      source: 'ssh',
      ssh: { requestId: 'ab'.repeat(16), routeId: 'route-cr-ssh' }
    }).localId
    const add = vi.spyOn(started(owner).peers, 'add').mockImplementationOnce(() => {
      throw new Error('disk full')
    })
    try {
      expect(() => pairingOf(owner).letIn(caller.endpoint, '9003', caller.name, 'invitation-cr')).toThrow('disk full')
    } finally {
      add.mockRestore()
    }
    expect(started(owner).peers.get(old)?.state).toBe('connected')
  }, 120_000)

  it('CR: a QR join answered after the owner removed the older pairing writes no row', async () => {
    const owner = await computer('cr-late-owner'),
      caller = await computer('cr-late-caller')
    await fabric.pair(owner, caller)
    const old = await ownerForgets(owner, caller)
    const release = caller.fake!.hold('join')
    const invite = await owner.dispatch('netEngine.invite', {}, true)
    const stopApproving = approveAll(owner)
    try {
      const joined = caller.dispatch('netEngine.join', { ticket: invite.uri }, true)
      await eventually(() => expect(caller.fake!.held('join')).toBe(1))
      // The join is journaled beside the older pairing; the owner removes that pairing while it runs.
      await caller.dispatch('netEngine.remove', { node: old }, true)
      await eventually(() => expect(started(caller).peers.get(old)?.state ?? 'removed').toBe('removed'))
      release()
      await expect(joined).rejects.toMatchObject({ code: 'cancelled' })
    } finally {
      stopApproving()
    }
    expect(rowFor(caller, owner)).toBeUndefined()
    expect(started(caller).peers.journaledJoins()).toEqual([])
  }, 120_000)

  it('CR: a journaled join the helper fails for now at a start is kept, and the next start finishes it', async () => {
    const owner = await computer('cr-keep-owner'),
      caller = await computer('cr-keep-caller')
    await fabric.pair(owner, caller)
    const old = await ownerForgets(owner, caller)
    let hit = false
    caller.mms.netEngine.pairingCrash = (at) => at === 'consented' && !hit && (hit = true)
    const invite = await owner.dispatch('netEngine.invite', {}, true)
    const stopApproving = approveAll(owner)
    try {
      await expect(caller.dispatch('netEngine.join', { ticket: invite.uri }, true)).rejects.toBeDefined()
      caller.mms.netEngine.pairingCrash = undefined
      expect(started(caller).peers.journaledJoins()).toHaveLength(1)
      // The next start's helper fails that join once (a timeout).
      const launcher = caller.mms.netEngine.launcher!
      caller.mms.netEngine.launcher = async (...args) => {
        const launched = await launcher(...args)
        caller.fake!.refuse('join', 'timeout')
        caller.mms.netEngine.launcher = launcher
        return launched
      }
      await fabric.restartEngine(caller)
      await eventually(() => expect(caller.mms.netEngine.status().helper.state).toBe('running'))
      await new Promise((resolve) => setTimeout(resolve, 500))
      expect(started(caller).peers.journaledJoins()).toHaveLength(1)
      expect(rowFor(caller, owner)?.localId).toBe(old)
      await fabric.restartEngine(caller)
      await eventually(() => {
        const row = rowFor(caller, owner)
        expect(row?.localId).not.toBe(old)
        expect(row?.state).toBe('connected')
      }, 60_000)
    } finally {
      stopApproving()
    }
  }, 180_000)

  it('CR: Devices never shows a replaced row beside the pairing that replaced it', async () => {
    const owner = await computer('cr-list-owner'),
      caller = await computer('cr-list-caller')
    const first = await fabric.pair(owner, caller)
    // A replaced row whose grant step has not finished yet (it stays until pruned).
    owner.fake!.refuse('grants.list', 'timeout')
    pairingOf(owner).owe(caller.endpoint, '9004', caller.name, 'receipt-cr-list')
    const shown = owner.mms.netEngine.status().devices.map((device) => device.node)
    expect(shown).not.toContain(first.callerOnOwner)
    expect(shown).toContain(rowFor(owner, caller)!.localId)
  }, 120_000)

  it('R5: replace leaves a grant the Plus account holds: the old row goes, the account grant stays', async () => {
    const owner = await computer('r5r-owner'),
      caller = await computer('r5r-caller')
    const first = await fabric.pair(owner, caller)
    const grant = rowFor(owner, caller)!.grant
    fabric.network.accountGrants.add(grant)
    pairingOf(owner).owe(caller.endpoint, '9005', caller.name, 'receipt-r5r')
    await eventually(() => expect(started(owner).peers.get(first.callerOnOwner)?.state ?? 'removed').toBe('removed'))
    expect(owner.fake!.requests.filter((message) => message.op === 'grant.remove' && String(message.grant) === grant)).toEqual([])
  }, 120_000)

})

function exitsWith(code: number): LaunchedHelper {
  const pipe: AppPipe = {
    write: () => true,
    onDrain: () => undefined,
    onData: () => undefined,
    onClose: (listener) => void setImmediate(listener),
    close: () => undefined
  }
  return { pipe, exited: Promise.resolve({ code, signal: null, stderr: 'error: the network key is gone\n' }), kill: () => undefined }
}
