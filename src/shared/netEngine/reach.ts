import type { BridgeReach } from '../net/local'
import { isDeviceWay } from './local'
import { parseRoute } from './routes'

const MOST_ADDRESSES = 16

/** `value` read as what a device says of how it can be reached: addresses one could dial, and ways this app knows. */
export function readReach(value: unknown): BridgeReach | undefined {
  const { addresses, off } = (value ?? {}) as Partial<Record<keyof BridgeReach, unknown>>
  if (!Array.isArray(addresses) || !Array.isArray(off)) return undefined
  return {
    addresses: addresses.slice(0, MOST_ADDRESSES).filter((route): route is string => typeof route === 'string' && !!parseRoute(route)),
    off: off.filter(isDeviceWay)
  }
}
