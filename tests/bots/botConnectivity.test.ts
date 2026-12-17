/**
 * The bot engine's internet check (docs/bots.md, "No internet"): the provider's API host and two
 * well-known hosts, any one is enough; a local provider is never checked; results are reused for
 * a few seconds; and which run errors are connection failures.
 */
import { createServer, type AddressInfo, type LookupFunction } from 'node:net'
import { describe, expect, it } from 'vitest'
import { isConnectionFailure, probeHost } from '../../src/mms/bots/activation/connectivity'

describe('one host\'s probe', () => {
  /** A name that resolves to an IPv6 address with no route first (100::/64 discards), then to this computer. */
  const ipv6First: LookupFunction = (_hostname, _options, callback) => {
    (callback as (error: null, addresses: Array<{ address: string; family: number }>) => void)(null, [
      { address: '100::1', family: 6 },
      { address: '127.0.0.1', family: 4 }
    ])
  }

  it('is online over IPv4 when the first address the name resolves to is IPv6 that does not route', async () => {
    const server = createServer((socket) => socket.destroy())
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const { port } = server.address() as AddressInfo
      expect(await probeHost('api.example.test', 4_000, { port, lookup: ipv6First })).toBe(true)
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})

describe('connection failures', () => {
  it('are the provider being unreachable, not its other errors', () => {
    for (const error of ['[provider_unavailable] The provider is temporarily unavailable. Please try again.', 'getaddrinfo ENOTFOUND api.anthropic.com', 'API Error: Connection error.', 'connect ECONNREFUSED 1.2.3.4:443', 'fetch failed'])
      expect(isConnectionFailure(error)).toBe(true)
    for (const error of ['[provider_auth_invalid] Sign in again.', 'provider_usage_limit', '', undefined])
      expect(isConnectionFailure(error)).toBe(false)
  })
})
