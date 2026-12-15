/**
 * Start as a new computer with live connections (review of #3203, R2): every connection was proven under the old id,
 * so a reset starts the helper again and each peer meets the new id through a fresh hello. Two real engines over the
 * fake helper fabric.
 */
import { afterAll, expect, it, vi } from 'vitest'
import { EngineComputers } from '../../src/mms/netEngine/computers'
import type { EnginePeerStore } from '../../src/mms/netEngine/store'
import { Fabric, eventually, type Computer } from './checks/harness'

const fabric = new Fabric()
afterAll(() => fabric.close(), 120_000)

const peersOf = (on: Computer) => (on.mms.netEngine as unknown as { started: { peers: EnginePeerStore } }).started.peers

it('a reset closes every live connection, and the paired computer meets the new id through a fresh hello', async () => {
  const owner = await fabric.computer('reset-owner'),
    caller = await fabric.computer('reset-caller')
  const { callerOnOwner } = await fabric.pair(owner, caller)
  const ownerPeers = peersOf(owner)
  // The pairing is proven: the owner holds the caller's id.
  await eventually(() => expect(new EngineComputers(ownerPeers).computerOf(callerOnOwner)).toMatch(/^cmp_/))
  const old = new EngineComputers(ownerPeers).computerOf(callerOnOwner)
  const restarts = vi.spyOn(caller.mms.netEngine, 'restartHelper')
  const status = await caller.dispatch('net.computer.reset', {}, true)
  expect(status.computer).not.toBe(old)
  expect(restarts).toHaveBeenCalledOnce()
  // The owner hears the new id in a fresh hello and refuses it: the pairing was proven by the old one.
  await eventually(() => expect(ownerPeers.get(callerOnOwner)?.proofRefused).toMatchObject({ reason: 'computer_changed' }))
  expect(new EngineComputers(ownerPeers).computerOf(callerOnOwner)).toBe(old)
}, 120_000)

it('after a reset, removing the computer on the other one and pairing again makes a fresh row, which the new id proves', async () => {
  const owner = await fabric.computer('repair-owner'),
    caller = await fabric.computer('repair-caller')
  const first = await fabric.pair(owner, caller)
  const ownerPeers = peersOf(owner)
  await eventually(() => expect(new EngineComputers(ownerPeers).computerOf(first.callerOnOwner)).toMatch(/^cmp_/))
  const fresh = (await caller.dispatch('net.computer.reset', {}, true)).computer as string
  await eventually(() => expect(ownerPeers.get(first.callerOnOwner)?.proofRefused).toMatchObject({ reason: 'computer_changed' }))
  // What the dialog says to do: on the other device, remove this computer, then pair it again.
  await owner.dispatch('netEngine.remove', { node: first.callerOnOwner }, true)
  const again = await fabric.pair(owner, caller)
  expect(again.callerOnOwner).not.toBe(first.callerOnOwner)
  await eventually(() => expect(new EngineComputers(ownerPeers).computerOf(again.callerOnOwner)).toBe(fresh))
  expect(new EngineComputers(ownerPeers).pairingOf(fresh as never)).toBe(again.callerOnOwner)
}, 180_000)
