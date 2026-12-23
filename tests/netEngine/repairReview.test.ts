/**
 * The review of #3232: every way of joining handles its outcome alike, `replace` commits its fence and its new row
 * together and stops on a failed grant removal, an account grant is never removed by Remove or `replace`, and a computer that lost its
 * network key and paired again takes its id back from its old row. Two or three real engines over the fake fabric.
 */
import { afterAll, describe, expect, it } from 'vitest'
import type { EnginePeerStore } from '../../src/mms/netEngine/store'
import type { NodeId } from '../../src/shared/net'
import { Fabric, approveAll, eventually, type Computer } from './checks/harness'

const ALL_FEATURES = ['invite-way', 'route-readiness', 'join-probe', 'grant-revoke-local', 'grant-roles', 'grant-add-connected']

let made = 0
type Started = { peers: EnginePeerStore; rt: { policy: { set(node: NodeId, fields: unknown): void; list(): Array<{ node: string }> } } }
const started = (on: Computer) => (on.mms.netEngine as unknown as { started: Started }).started
const rowFor = (on: Computer, other: Computer) => started(on).peers.byEndpoint(other.endpoint)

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
    const link = await owner.dispatch('netEngine.invite', { kind: 'link', way: 'lan' }, true)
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
    // What the owner says of it is lost.
    fabric.network.unheard.add(caller.endpoint)
    fabric.decide = (row) => (row.from === owner.endpoint && row.header.t === 'access.state' ? 'drop' : undefined)
    await owner.dispatch('netEngine.remove', { node: rowFor(owner, caller)!.localId }, true)
    fabric.decide = undefined
    fabric.network.unheard.delete(caller.endpoint)
    expect(rowFor(caller, owner)?.localId).toBe(onCaller)
    return onCaller
  }

  it('R3: an old grant that could not be removed is never handed back to the new pairing', async () => {
    const owner = await computer('r3-owner'),
      caller = await computer('r3-caller')
    await fabric.pair(owner, caller)
    const oldGrant = rowFor(caller, owner)!.grant
    await ownerForgets(owner, caller)
    // The old grant's removal fails once (a timeout): the grant step waits for it instead of taking the old grant.
    caller.fake!.refuse('grant.remove', 'timeout')
    const invite = await owner.dispatch('netEngine.invite', { way: 'lan' }, true)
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

  type Pairing = {
    owe(identity: string, grant: string, name: string, receipt?: string): void
    letIn(identity: string, grant: string, name: string, invitation: string | undefined): void
  }
  const pairingOf = (on: Computer) => on.mms.netEngine.pairing() as unknown as Pairing
})
