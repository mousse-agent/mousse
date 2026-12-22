import { lookup as systemLookup } from 'node:dns'
import { BlockList, isIP, type LookupFunction } from 'node:net'
import { Agent, fetch as undiciFetch } from 'undici'

/** Addresses that are no public site: this computer, its networks, and the ranges set aside for special use. */
const closed = new BlockList()
for (const [network, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3]
] as const) {
  closed.addSubnet(network, prefix, 'ipv4')
  // The same address as an IPv6-only network writes it (NAT64).
  closed.addSubnet(`64:ff9b::${network}`, 96 + prefix, 'ipv6')
}
const publicIpv6 = new BlockList()
publicIpv6.addSubnet('2000::', 3, 'ipv6')
publicIpv6.addSubnet('64:ff9b::', 96, 'ipv6')
// Inside 2000::/3 but carrying another address, or set aside: Teredo and the special-use block, documentation, 6to4.
for (const [network, prefix] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]] as const) closed.addSubnet(network, prefix, 'ipv6')

/** Where some proxies and VPNs put every public name they carry ("fake IP"): no network of the owner's is there. */
const carried = new BlockList()
carried.addSubnet('198.18.0.0', 15, 'ipv4')

/** Whether `address` (an IP address, never a name) is one a public site can have. */
export function isPublicAddress(address: string): boolean {
  const family = isIP(address)
  if (family === 4) return !closed.check(address, 'ipv4')
  return family === 6 && publicIpv6.check(address, 'ipv6') && !closed.check(address, 'ipv6')
}

export class NonPublicAddressError extends Error {}

/**
 * A name lookup that answers only when every address of the name is public. The connection goes to the addresses it
 * returns, so a name that answers differently a moment later can't lead anywhere else.
 */
export function publicLookup(lookup: typeof systemLookup = systemLookup): LookupFunction {
  return (hostname, options, callback) => {
    lookup(hostname, { ...options, all: true }, (error, addresses) => {
      if (error) return callback(error, '', 0)
      if (!addresses.length || addresses.some(({ address, family }) => !isPublicAddress(address) && !(family === 4 && carried.check(address, 'ipv4'))))
        return callback(new NonPublicAddressError('This name leads to a non-public address.'), '', 0)
      if (options.all) return callback(null, addresses)
      callback(null, addresses[0]!.address, addresses[0]!.family)
    })
  }
}

/** Whether Node sends requests through the proxy the environment names (`NODE_USE_ENV_PROXY`, `--use-env-proxy`). */
function throughProxy(env = process.env): boolean {
  const on = env.NODE_USE_ENV_PROXY === '1' || process.execArgv.includes('--use-env-proxy') || (env.NODE_OPTIONS ?? '').includes('--use-env-proxy')
  return on && ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy'].some((name) => env[name])
}

let agent: Agent | undefined
/**
 * `fetch` for a web page: the connection is made only to a public address, whatever name leads to it. Behind a proxy
 * Node is set to use, the proxy looks names up and connects, often from a network that allows nothing else: the request
 * goes to it as before, checked by its name alone.
 */
export const fetchPublic = ((url: string | URL, init?: RequestInit) => {
  if (throughProxy()) return fetch(url, init)
  agent ??= new Agent({ connect: { lookup: publicLookup() } })
  return undiciFetch(url, { ...(init as object), dispatcher: agent })
}) as unknown as typeof fetch
