/**
 * A pairing ceremony with a device this computer is already paired with makes a new row through `replace`
 * (`docs/plans/computer-ids.md`, "Enrollments", rule 7): the old row stops serving, its grant goes by id, and it is
 * pruned by pairing id with its policy, streams and outbox. Two real engines over the fake helper fabric.
 */
import { afterAll, describe, expect, it } from 'vitest'
import { EngineComputers } from '../../src/mms/netEngine/computers'
import type { EnginePeerStore } from '../../src/mms/netEngine/store'
import type { NetDatabase } from '../../src/mms/net/store/database'
import { fingerprintOf } from '../../src/mms/netEngine/pairing'
import { accessPreset } from '../../src/shared/net/accessPresets'
import type { NodeId, StreamId } from '../../src/shared/net'
import type { ComputerId } from '../../src/shared/ref'
import { Fabric, eventually, type Computer } from './checks/harness'

const ALL_FEATURES = ['invite-way', 'route-readiness', 'join-probe', 'grant-revoke-local', 'grant-roles', 'grant-add-connected']

let made = 0
/** A computer with a LAN address of its own, as a 1.1 or later helper needs to be dialled. */
function computer(fabric: Fabric, name: string): Promise<Computer> {
  const identity = Buffer.from(`endpoint-${name}`).toString('hex')
  fabric.network.routes.set(identity, [`tcp://192.168.63.${++made}:47100`])
  fabric.network.ports.set(identity, 47100)
  return fabric.computer(name)
}

type Started = { peers: EnginePeerStore; rt: { db: NetDatabase; policy: { set(node: NodeId, fields: unknown): void; list(): Array<{ node: string }> } } }
const started = (on: Computer) => (on.mms.netEngine as unknown as { started: Started }).started
const policyOf = (on: Computer, node: NodeId) => started(on).rt.policy.list().find((row) => row.node === node)
/** The one row of `on` for `other` that serves (a replaced one serves nothing). */
const rowFor = (on: Computer, other: Computer) => started(on).peers.byEndpoint(other.endpoint)
const rowsOf = (on: Computer, other: Computer) => started(on).peers.all().filter((row) => row.endpoint === other.endpoint)

describe('a pairing made again with a device already paired', () => {
  const fabric = new Fabric()
  fabric.network.minor = 2
  fabric.network.features = [...ALL_FEATURES]
  afterAll(() => fabric.close(), 120_000)

  it('makes a new row on both sides: the new grant serves, the old row’s grant, policy, streams and queued sends go', async () => {
    const owner = await computer(fabric, 'again-owner'),
      caller = await computer(fabric, 'again-caller')
    const first = await fabric.pair(owner, caller)
    const oldGrant = rowFor(owner, caller)!.grant
    // A level set on the old pairing, a stream bound to it and a send queued on that stream.
    started(owner).rt.policy.set(first.callerOnOwner, { ...accessPreset('view').fields, blocked: true })
    const stream = `str_${'q'.repeat(26)}` as StreamId
    started(owner).peers.bind(stream, first.callerOnOwner)
    const outbox = () =>
      started(owner).rt.db.database.prepare('SELECT id FROM net_outbox WHERE stream=?').all(stream).map((row) => row.id)
    started(owner).rt.db.database
      .prepare("INSERT INTO net_outbox(id,stream,space_id,envelope,sig,state,attempts,created_at) VALUES(?,?,NULL,?,?,'pending',0,?)")
      .run('queued-send', stream, new Uint8Array([1]), new Uint8Array([2]), Date.now())
    expect(outbox()).toEqual(['queued-send'])

    const again = await fabric.pair(owner, caller)
    expect(again.callerOnOwner).not.toBe(first.callerOnOwner)
    expect(again.ownerOnCaller).not.toBe(first.ownerOnCaller)
    // The old rows serve nothing and are pruned by pairing id; one serving row per device on each side.
    await eventually(() => expect(started(owner).peers.get(first.callerOnOwner)?.state ?? 'removed').toBe('removed'))
    await eventually(() => expect(started(caller).peers.get(first.ownerOnCaller)?.state ?? 'removed').toBe('removed'))
    expect(rowsOf(owner, caller).filter((row) => row.state === 'connected').map((row) => row.localId)).toEqual([again.callerOnOwner])
    // The new grant serves; the old one was removed by its id, not handed back.
    const newGrant = rowFor(owner, caller)!.grant
    expect(newGrant).not.toBe(oldGrant)
    expect(fabric.network.holds(owner.endpoint, caller.endpoint)).toBe(true)
    await eventually(() => expect(owner.mms.netEngine.status().devices.find((device) => device.node === again.callerOnOwner)?.online).toBe(true))
    // The old pairing's level, stream binding and queued send went with it; the new row has the ceremony's level.
    expect(policyOf(owner, first.callerOnOwner)).toBeUndefined()
    expect(started(owner).peers.binding(stream)).toBeUndefined()
    expect(outbox()).toEqual([])
    expect(policyOf(owner, again.callerOnOwner)).toBeDefined()
  }, 120_000)

  it('after Start as a new computer, a plain pair again (no Remove) proves the new id, and references reach it', async () => {
    const owner = await computer(fabric, 'reset-again-owner'),
      caller = await computer(fabric, 'reset-again-caller')
    const first = await fabric.pair(owner, caller)
    const computers = () => new EngineComputers(started(owner).peers)
    await eventually(() => expect(computers().computerOf(first.callerOnOwner)).toMatch(/^cmp_/))
    const fresh = (await caller.dispatch('net.computer.reset', {}, true)).computer as ComputerId
    await eventually(() => expect(started(owner).peers.get(first.callerOnOwner)?.proofRefused).toMatchObject({ reason: 'computer_changed' }))
    const again = await fabric.pair(owner, caller)
    await eventually(() => expect(computers().computerOf(again.callerOnOwner)).toBe(fresh))
    const self = (await owner.dispatch('net.status', {}, true)).computer as ComputerId
    expect(
      computers().resolve({ computer: fresh, id: 'thread-1' }, { self, online: () => true })
    ).toEqual({ outcome: 'pairing', pairing: again.callerOnOwner })
  }, 120_000)

  it('a let-in retried with the same receipt resumes its new row, never a third', async () => {
    const owner = await computer(fabric, 'retry-owner'),
      caller = await computer(fabric, 'retry-caller')
    const first = await fabric.pair(owner, caller)
    const pairing = owner.mms.netEngine.pairing() as unknown as { owe(identity: string, grant: string, name: string, receipt?: string): void }
    // The helper says the same let-in twice (a retry), with a receipt this pairing never had.
    pairing.owe(caller.endpoint, '9001', caller.name, 'receipt-again')
    const made = rowFor(owner, caller)!.localId
    expect(made).not.toBe(first.callerOnOwner)
    pairing.owe(caller.endpoint, '9002', caller.name, 'receipt-again')
    expect(rowFor(owner, caller)!.localId).toBe(made)
    expect(rowsOf(owner, caller).filter((row) => row.state === 'connected')).toHaveLength(1)
    await eventually(() =>
      expect(rowsOf(owner, caller).filter((row) => row.state !== 'removed').map((row) => row.localId)).toEqual([made])
    )
  }, 120_000)

  it('a computer added over SSH that joins the Send link gets a new row, keeping its route, and the SSH row goes', async () => {
    const owner = await computer(fabric, 'ssh-replace-owner'),
      caller = await computer(fabric, 'ssh-replace-caller')
    const old = owner.mms.netEngine.pair({
      endpoint: caller.endpoint,
      fingerprint: fingerprintOf(caller.endpoint),
      grant: '',
      name: caller.name,
      state: 'connected',
      source: 'ssh',
      ssh: { requestId: 'ef'.repeat(16), routeId: 'route-ssh-replace' }
    }).localId
    started(owner).rt.policy.set(old, accessPreset('view').fields)
    const link = await owner.dispatch('netEngine.invite', { kind: 'link' }, true)
    const joined = caller.dispatch('netEngine.join', { ticket: link.uri, arrival: 'link', back: false }, true)
    await eventually(() =>
      expect(caller.mms.netEngine.status().joins?.find((join) => join.invitation === link.invitation)?.needsCode).toBe(true)
    )
    const code = owner.mms.netEngine.pairing().inviteShare(link.invitation).code
    await caller.dispatch('netEngine.join.code', { invitation: link.invitation, code }, true)
    await joined
    const fresh = await eventually(() => {
      const row = rowFor(owner, caller)
      expect(row?.localId).not.toBe(old)
      expect(row?.grant).toBeTruthy()
      return row!
    })
    // Both ways, through the route the SSH add kept.
    expect(fresh).toMatchObject({ state: 'connected', ssh: { routeId: 'route-ssh-replace' } })
    expect(fresh.ways).toBeUndefined()
    expect(fresh.source).toBeUndefined()
    await eventually(() => expect(started(owner).peers.get(old)?.state ?? 'removed').toBe('removed'))
    expect(policyOf(owner, old)).toBeUndefined()
  }, 120_000)
})
