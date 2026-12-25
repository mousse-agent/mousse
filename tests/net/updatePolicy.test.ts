/**
 * Who may update this computer from another one (#476), or change its Settings → Devices from there: Full control and
 * not blocked, on either network. The rule sits in the gate, which both networks ask on every call.
 */
import { expect, it } from 'vitest'
import { PersonAccess } from '../../src/mms/access/PersonAccess'
import type { NodePolicy } from '../../src/mms/net/store/nodePolicy'
import { NetError, type NodeId } from '../../src/shared/net'
import { accessPreset } from '../../src/shared/net/accessPresets'
import { UPDATE_NET_METHODS } from '../../src/shared/remoteUpdates'
import { REMOTE_DEVICES_METHODS } from '../../src/shared/bridge/remoteDevices'
import { routedNetMethod } from '../../src/shared/bridge/routed'

/** The changes of another computer's Devices page, as Net names them. */
const DEVICES_WRITES = REMOTE_DEVICES_METHODS.filter((method) => method !== 'devices.read').map(routedNetMethod)

const node = 'node_test' as NodeId
const base = { node, blocked: false, ...accessPreset('full').fields } as unknown as NodePolicy

const accessWith = (policy: NodePolicy) => new PersonAccess({ policy: { get: () => policy }, audit: { refused: () => undefined }, workOnThreads: () => true })

const rows: Array<[string, Partial<NodePolicy>, string | undefined]> = [
  ['Full control', {}, undefined],
  ['Full control, blocked', { blocked: true }, 'blocked'],
  ['Work on threads', accessPreset('work').fields, 'full_control_needed'],
  ['View and chat', accessPreset('view').fields, 'full_control_needed'],
  ['Custom: full but no terminal', { terminal: false }, 'full_control_needed'],
  ['Custom: full but agents reach launched threads only', { agentReach: 'launched' }, 'full_control_needed']
]

it.each(rows)('%s', (_label, patch, refused) => {
  const policy = { ...base, ...patch } as NodePolicy
  const access = accessWith(policy)
  for (const method of [...UPDATE_NET_METHODS, ...DEVICES_WRITES]) {
    const call = () => access.check(node, method, 'net')
    if (!refused) expect(call, method).not.toThrow()
    else {
      const error = (() => {
        try {
          call()
        } catch (caught) {
          return caught
        }
      })() as NetError
      expect(error, method).toBeInstanceOf(NetError)
      expect(error.code).toBe('forbidden')
      expect(error.details).toEqual({ reason: refused })
    }
  }
})

it('lets any device it serves read its Devices page, View and chat included', () => {
  const policy = { ...base, ...accessPreset('view').fields } as NodePolicy
  expect(() => accessWith(policy).check(node, routedNetMethod('devices.read'), 'net')).not.toThrow()
})
