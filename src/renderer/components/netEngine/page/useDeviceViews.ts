import { useMemo } from 'react'
import { deviceLinks } from '../../../../shared/netEngine/deviceState'
import type { NetEngineStatus } from '../../../../shared/netEngine/local'
import { pairWays, triedOver } from '../../../../shared/netEngine/pairWays'
import { heldDevices, type Device } from '../../../lib/netDevices'
import { legacyListed, type LegacyNet } from '../legacyRows'
import { engineView, legacyView, orderViews, type DeviceView } from './deviceView'
import { HERE } from './place'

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
    const old = (device: Device): DeviceView => ({
      ...legacyView(device, { current, now, keepsList: !!legacy.status?.self?.isAuthority }),
      row: device,
      legacy: device
    })
    return {
      views: orderViews([
        ...deviceLinks(paired).map(({ device, others }): DeviceView => {
          const row = rowOf(device.node)
          const policy = row?.policy ?? device.routePolicy
          const facts = { device, others: others.map((other) => other.node), ways: pairWays(device, status), tried: triedOver(device), policy }
          return { ...engineView(facts, row, { current, now, place: HERE }), ...(row ? { row } : {}) }
        }),
        ...legacyListed(legacy.devices)
          .filter((device) => !known.has(device.node))
          .map(old)
      ]),
      held: heldDevices(legacy.devices).map(({ device }) => old(device))
    }
  }, [status, legacy.status, legacy.devices, nodes, listed, current])
}
