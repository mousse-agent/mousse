/**
 * A pairing ceremony with a device this computer is already paired with makes a new row through `replace`
 * (`docs/plans/computer-ids.md`, "Enrollments", rule 7): the old row stops serving, its grant goes by id, and it is
 * pruned by pairing id with its policy, streams and outbox. Two real engines over the fake helper fabric.
 */
import { afterAll, describe, expect, it } from 'vitest'
import type { EnginePeerStore } from '../../src/mms/netEngine/store'
import type { NetDatabase } from '../../src/mms/net/store/database'
import { accessPreset } from '../../src/shared/net/accessPresets'
import type { NodeId, StreamId } from '../../src/shared/net'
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

  it('a real ceremony makes a new row: the new grant serves, the old row’s grant, policy, streams and queued sends go', async () => {
    const owner = await computer(fabric, 'again-owner'),
      caller = await computer(fabric, 'again-caller')
    const first = await fabric.pair(owner, caller)
    const oldGrant = rowFor(caller, owner)!.grant
    // On the caller: a level set on the pairing, a stream bound to it and a send queued on that stream.
    started(caller).rt.policy.set(first.ownerOnCaller, { ...accessPreset('view').fields, blocked: true })
    const stream = `str_${'q'.repeat(26)}` as StreamId
    started(caller).peers.bind(stream, first.ownerOnCaller)
    const outbox = () =>
      started(caller).rt.db.database.prepare('SELECT id FROM net_outbox WHERE stream=?').all(stream).map((row) => row.id)
    started(caller).rt.db.database
      .prepare("INSERT INTO net_outbox(id,stream,space_id,envelope,sig,state,attempts,created_at) VALUES(?,?,NULL,?,?,'pending',0,?)")
      .run('queued-send', stream, new Uint8Array([1]), new Uint8Array([2]), Date.now())
    expect(outbox()).toEqual(['queued-send'])
    // The owner removed the caller (its grant there is gone), and the caller has not heard: its row still serves.
    // What the owner says of it is lost, until the new pairing is made.
    fabric.network.unheard.add(caller.endpoint)
    fabric.decide = (row) => (row.from === owner.endpoint && row.header.t === 'access.state' ? 'drop' : undefined)
    await owner.dispatch('netEngine.remove', { node: first.callerOnOwner }, true)
    expect(rowFor(caller, owner)?.localId).toBe(first.ownerOnCaller)

    // Pairing again is a real ceremony on both sides: the caller's join replaces its old row.
    const again = await fabric.pair(owner, caller)
    fabric.decide = undefined
    fabric.network.unheard.delete(caller.endpoint)
    expect(again.ownerOnCaller).not.toBe(first.ownerOnCaller)
    await eventually(() => expect(started(caller).peers.get(first.ownerOnCaller)?.state ?? 'removed').toBe('removed'))
    expect(rowsOf(caller, owner).filter((row) => row.state === 'connected').map((row) => row.localId)).toEqual([again.ownerOnCaller])
    // The old grant went by its id, so the new grant.add made a fresh one, which serves.
    const newGrant = rowFor(caller, owner)!.grant
    expect(newGrant).not.toBe(oldGrant)
    expect(fabric.network.holds(caller.endpoint, owner.endpoint)).toBe(true)
    await eventually(() => expect(caller.mms.netEngine.status().devices.find((device) => device.node === again.ownerOnCaller)?.online).toBe(true))
    // The old pairing's level, stream binding and queued send went with it.
    expect(policyOf(caller, first.ownerOnCaller)).toBeUndefined()
    expect(started(caller).peers.binding(stream)).toBeUndefined()
    expect(outbox()).toEqual([])
  }, 120_000)
})
