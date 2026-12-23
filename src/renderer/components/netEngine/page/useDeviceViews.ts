import { useMemo } from 'react'
import { deviceLinks } from '../../../../shared/netEngine/deviceState'
import type { NetEngineStatus } from '../../../../shared/netEngine/local'
import { heldDevices, type Device } from '../../../lib/netDevices'
import { legacyListed, type LegacyNet } from '../legacyRows'
import { engineView, legacyView, orderViews, type DeviceView } from './deviceView'

/** Every device once, the ones that are here first; `held` are old-networking devices that wait for a yes. */
export function useDeviceViews({
  status,
  legacy,
  nodes,
  listed,
  current
}: {
  status: NetEngineStatus | undefined
  legacy: LegacyNet
  nodes: readonly Device[]
  listed: readonly Device[]
  current: string | undefined
}): { views: DeviceView[]; held: DeviceView[] } {
  return useMemo(() => {
    const now = Date.now()
    const paired = status?.on ? status.devices : []
    const known = new Set(paired.map((device) => device.node))
    const rowOf = (node: string) =>
      nodes.find((item) => item.node === node) ?? listed.find((item) => item.node === node && item.alternateRoute)
    const old = { current, now, keepsList: !!legacy.status?.self?.isAuthority }
    return {
      views: orderViews([
        ...deviceLinks(paired).map((link) => engineView(link, rowOf(link.device.node), { status, current, now })),
        ...legacyListed(legacy.devices)
          .filter((device) => !known.has(device.node))
          .map((device) => legacyView(device, old))
      ]),
      held: heldDevices(legacy.devices).map(({ device }) => legacyView(device, old))
    }
  }, [status, legacy.status, legacy.devices, nodes, listed, current])
}
