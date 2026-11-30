/**
 * Settings → Devices of this computer is for the owner's other computers only. A phone paired with the new networking
 * given Full control holds the same `owner` engine role as a computer and an unblocked level, so the refusal comes from the
 * computer's own record of the pairing: a phone's read of the list and its change are both refused (`not_a_computer`).
 */
import { afterAll, describe, expect, it, vi } from 'vitest'
import { EngineClient } from '../../src/mms/netEngine/session/client'
import { newId, type NodeId } from '../../src/shared/net'
import { routedNetMethod } from '../../src/shared/bridge/routed'
import { accessPreset } from '../../src/shared/net/accessPresets'
import { Fabric, approveAll, eventually, rowFor, type Computer } from './checks/harness'

const ALL_FEATURES = ['invite-way', 'route-readiness', 'join-probe', 'grant-revoke-local', 'grant-roles', 'grant-add-connected']

let made = 0
function computer(fabric: Fabric, name: string): Promise<Computer> {
  const identity = Buffer.from(`endpoint-${name}`).toString('hex')
  fabric.network.routes.set(identity, [`tcp://192.168.63.${++made}:47100`])
  fabric.network.ports.set(identity, 47100)
  return fabric.computer(name)
}

describe('Settings → Devices from a paired phone', () => {
  const fabric = new Fabric()
  fabric.network.minor = 2
  fabric.network.features = [...ALL_FEATURES]
  afterAll(() => fabric.close(), 60_000)

  it('refuses a phone both the list and a change, from the pairing kind in its own records', async () => {
    const owner = await computer(fabric, 'devices-owner')
    const phone = await computer(fabric, 'devices-phone')
    const hello = vi.spyOn(EngineClient.prototype, 'hello').mockImplementation(async function (this: EngineClient, name) {
      const reply = await (this as unknown as { exchange: (...args: unknown[]) => Promise<{ header: Record<string, unknown> }> }).exchange(
        'mousse.hello',
        { t: 'hello', proto: 1, name, deviceKind: 'phone', features: ['one-way', 'access-ask'] },
        [],
        { deadlineMs: 10_000, until: 'hello', keepOpen: true }
      )
      return { name: String(reply.header.name ?? ''), features: [] }
    })
    try {
      const invite = await owner.dispatch('netEngine.invite', {}, true)
      const stop = approveAll(owner)
      let host: NodeId
      try {
        host = ((await phone.dispatch('netEngine.join', { ticket: invite.uri, back: false }, true)) as { node: NodeId }).node
      } finally {
        stop()
      }
      await fabric.connect(phone, host)
      const node = rowFor(owner, phone)!.localId
      expect(owner.mms.netEngine.status().devices.find((row) => row.node === node)).toMatchObject({ deviceKind: 'phone' })
      // Full control, unblocked: every gate a computer passes, so only the pairing kind can refuse it.
      await owner.dispatch('bridge.policy', { node, ...accessPreset('full').fields }, true)
      await fabric.connect(phone, host)
      const call = (method: string, params: unknown) =>
        phone.mms.netEngine.client(host).rpc(method, params, { id: newId('rpc'), idem: newId('rpc'), deadlineMs: 10_000 })
      // It is served here: what it may do here answers.
      await eventually(() => expect(call('bridge.access.mine', {})).resolves.toBeTruthy())
      // The kind refusal names no reason on the wire; each other gate on these calls names one (blocked, setting_off,
      // full_control_needed), so a bare `forbidden` is this one.
      const refusal = (promise: Promise<unknown>) => promise.then(() => undefined, (error: unknown) => error as { code?: string; details?: unknown })
      const read = await refusal(call(routedNetMethod('devices.read'), {}))
      expect(read).toMatchObject({ code: 'forbidden' })
      expect(read?.details).toBeUndefined()
      const change = await refusal(
        call(routedNetMethod('devices.policy'), { device: node, change: { bots: 'off' }, revision: 'x', clientRequestId: 'phone-change-1' })
      )
      expect(change).toMatchObject({ code: 'forbidden' })
      expect(change?.details).toBeUndefined()
      expect(owner.mms.net.runtime().policy.get(node).bots).not.toBe('off')
    } finally {
      hello.mockRestore()
    }
  }, 120_000)
})
