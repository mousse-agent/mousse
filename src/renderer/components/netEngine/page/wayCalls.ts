import type { WayStep } from '../../../../shared/bridge/remoteDevices'
import { usableWays, type PairWay, type RemoteWay, type WayToAdd } from '../../../../shared/netEngine/pairWays'
import { deviceOf } from '../../../lib/people'
import type { DeviceView } from './deviceView'
import type { PageApi, PageCall } from './pageApi'

/** Whether this page turns ways on at all. */
export const changesWays = ({ place, can }: Pick<PageApi, 'place' | 'can'>): boolean => can(place.node ? 'devices.way' : 'netEngine.way.set')

type OneWay = Pick<PairWay | WayToAdd, 'way'> & Partial<Pick<PairWay, 'key' | 'always'> & Pick<RemoteWay, 'pick'>>

/**
 * The request for one step on the ways to a device, or undefined where this page doesn't offer it. This computer's own
 * page names a route by its key. Another computer's page names only the kind of way, and offers nothing that could cut a
 * device off from afar: not the last way, and no way of this computer itself (`DevicesHost.change` refuses both).
 */
export function wayCall(page: Pick<PageApi, 'place' | 'can' | 'people'>, view: DeviceView, step: WayStep, one?: OneWay): PageCall | undefined {
  const { node } = view
  if (!changesWays(page) || (step === 'off' && one?.always)) return undefined
  if (page.place.node) {
    if (step === 'use' && !one?.pick) return undefined
    if (step === 'retry' && view.state?.kind === 'pairing') return undefined
    const another = usableWays(view.ways).some(({ way }) => way !== one?.way)
    if (step === 'off' && (!another || deviceOf(page.people, [node, ...view.others])?.caller)) return undefined
    return { method: 'devices.way', params: { node: page.place.node, device: node, do: step, ...(one ? { way: one.way } : {}) } }
  }
  if (step === 'retry') return { method: 'netEngine.retry', params: { node } }
  if (step === 'on' || step === 'off') return { method: 'netEngine.way.set', params: { node, way: one!.way, on: step === 'on' } }
  const key = step === 'automatic' ? step : one?.key
  return key ? { method: 'netEngine.route.choose', params: { node, key } } : undefined
}
