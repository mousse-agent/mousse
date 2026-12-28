import type { GivenAccess } from '../../../../shared/access'
import { engineAsks, type DeviceAsk } from '../../../../shared/netEngine/asks'
import type { NetEngineStatus } from '../../../../shared/netEngine/local'
import type { HeldDevice } from '../../../lib/netDevices'
import type { PageCall } from './pageApi'

/** Everything that waits for a yes here, in the order it came. */
export function deviceAsks(status: NetEngineStatus | undefined, held: readonly HeldDevice[] = []): DeviceAsk[] {
  const waiting: DeviceAsk[] = held.map(({ device, side }) => ({
    kind: 'held',
    node: device.node,
    request: `held-${device.node}`,
    name: device.name,
    phone: device.kind === 'phone',
    ...(side === 'joiner' ? { joined: true as const } : {})
  }))
  return [...waiting, ...engineAsks(status)]
}

/** The request that answers `ask`: with what the device may do from now on, or a no without it. A no to a phone of the Mousse ID blocks it, which can be taken back; a no to one being let in ends its invitation. `there`: the other computer whose request it is, which answers for itself alone. */
export function answerCall(ask: DeviceAsk, access: GivenAccess | undefined, { computers = [], there }: { computers?: readonly string[]; there?: string } = {}): PageCall | undefined {
  const yes = !!access
  const given = access ? { access } : {}
  if (there) return { method: 'devices.answer', params: { node: there, request: ask.request, ...given } }
  if (ask.letting) return ask.invitation ? { method: 'netEngine.invite.cancel', params: { invitation: ask.invitation } } : undefined
  switch (ask.kind) {
    case 'invite':
      return { method: 'netEngine.approve', params: { request: ask.request, yes, ...given } }
    case 'account':
      return {
        method: 'netEngine.account.answer',
        params: { request: ask.request, choice: yes ? 'allow' : 'block', ...given, ...(yes && computers.length ? { computers } : {}) }
      }
    case 'held':
      return yes ? { method: 'bridge.allow', params: { node: ask.node, ...given } } : undefined
    case 'access':
      return { method: 'netEngine.access.answer', params: { node: ask.node, request: ask.request, yes, ...given } }
  }
}
