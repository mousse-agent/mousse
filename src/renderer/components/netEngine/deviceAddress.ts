import type { NetEngineDevice } from '../../../shared/netEngine/local'
import { parseRoute } from '../../../shared/netEngine/routes'

/**
 * An address typed without a port gets the port of one already known for the device (its other routes listen on
 * the same one); a URL or an address with a port is left as it is.
 */
export function withPort(text: string, device: NetEngineDevice): string {
  if (/^[a-z]+:\/\//i.test(text) || /:\d+$/.test(text) || text.includes(']:')) return text
  const known = [...(device.addresses ?? []), ...(device.offered ?? [])]
    .map((route) => parseRoute(route))
    .find((route) => route?.kind === 'tcp')
  if (!known) return text
  return text.includes(':') ? `[${text}]:${known.port}` : `${text}:${known.port}`
}
