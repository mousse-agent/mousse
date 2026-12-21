/**
 * NetEngineService integration checks for macOS Local Network health:
 * - Evidence that Mousse reaches beyond the local network is a connection that reached a public address, whatever
 *   named it (a self-hosted relay reached by name counts by the addresses the name resolves to), connected Mousse
 *   Plus, or a Mousse relay. A name alone (`relay.home.arpa.`), SSH on the same Wi-Fi, Tailnet, LAN and private relays
 *   do not count.
 * - New evidence (Plus connecting later) checks blocked links again, though the front reports them only once.
 * - R4: helper exit resets the monitor immediately when the channel closes — before any replacement helper attaches —
 *   even when the first close listener clears `this.helper`.
 */
import { describe, expect, it, vi } from 'vitest'
import { Fabric, REAL_HELPER } from './checks/harness'
import type { EngineRoute } from '../../src/mms/netEngine/session/transport'

const flush = async () => {
  for (let i = 0; i < 6; i++) await Promise.resolve()
}

function setPlatform(value: NodeJS.Platform): () => void {
  const prev = Object.getOwnPropertyDescriptor(process, 'platform')
  Object.defineProperty(process, 'platform', { value, configurable: true })
  return () => {
    if (prev) Object.defineProperty(process, 'platform', prev)
  }
}

describe.skipIf(REAL_HELPER)('NetEngineService lanAccess', () => {
  it('counts a connection that reached a public address, whatever named it, and never a name alone', async () => {
    const restorePlatform = setPlatform('darwin')
    const fabric = new Fabric()
    try {
      const mac = await fabric.computer('mac')
      const service = mac.mms.netEngine as unknown as {
        hasOffLanReachability(lookup: (host: string) => Promise<string[]>): Promise<boolean>
        started?: {
          peers: { all(): Array<{ localId: string }> }
          sessions: { route(node: string): EngineRoute | undefined }
        }
        relayView?: { available: boolean; relays: Map<string, { id: string; endpoint: string; state: string }> } | null
        plus: { view(): { plus?: { state: string } } }
      }
      // As this computer's resolver answers.
      const resolver: Record<string, string[]> = {
        'relay.example.net': ['93.184.216.34'],
        'relay.home.arpa': ['192.168.0.50'],
        'mac.local': ['192.168.0.9']
      }
      const lookup = async (host: string): Promise<string[]> => {
        const found = resolver[host]
        if (!found) throw new Error(`ENOTFOUND ${host}`)
        return found
      }
      const reaches = () => service.hasOffLanReachability(lookup)

      // No off-LAN state at all -> false.
      expect(await reaches()).toBe(false)

      const originalStarted = service.started!
      const setRoute = (route: EngineRoute | undefined) => {
        service.started = {
          peers: { all: () => [{ localId: 'n1' }] },
          sessions: { route: () => route }
        }
      }

      setRoute({ kind: 'ssh', class: 'ssh', address: 'ssh://mac.local' })
      expect(await reaches()).toBe(false)

      setRoute({ kind: 'tcp', class: 'tailnet', address: 'tcp://100.89.27.27:57989' })
      expect(await reaches()).toBe(false)

      setRoute({ kind: 'tcp', class: 'lan', address: 'tcp://192.168.0.9:57989' })
      expect(await reaches()).toBe(false)

      setRoute({ kind: 'relay', class: 'relay', destination: 'relay://192.168.0.50:8443' })
      expect(await reaches()).toBe(false)

      setRoute({ kind: 'relay', class: 'relay', destination: 'relay://100.89.27.1:8443' })
      expect(await reaches()).toBe(false)

      // A name that resolves to the LAN (split-horizon DNS), or does not resolve, is no evidence.
      setRoute({ kind: 'relay', class: 'relay', destination: 'relay://relay.home.arpa.:8443' })
      expect(await reaches()).toBe(false)

      setRoute({ kind: 'relay', class: 'relay', destination: 'relay://relay.unknown.example:443' })
      expect(await reaches()).toBe(false)

      // Public IP literal / Mousse relay / public direct route -> true.
      setRoute({ kind: 'relay', class: 'relay', destination: 'relay://93.184.216.34:8443' })
      expect(await reaches()).toBe(true)

      setRoute({ kind: 'relay', class: 'relay_bulk', destination: 'mousse-relay:abc', relayKind: 'mousse' })
      expect(await reaches()).toBe(true)

      setRoute({ kind: 'tcp', class: 'public', address: 'tcp://93.184.216.35:57989' })
      expect(await reaches()).toBe(true)

      setRoute({ kind: 'quic', class: 'public' })
      expect(await reaches()).toBe(true)

      setRoute({ kind: 'quic', class: 'lan' })
      expect(await reaches()).toBe(false)

      // The incident: signed out of Plus, no shared relay, a session over a self-hosted relay reached by its name.
      setRoute({ kind: 'relay', class: 'relay', destination: 'relay://relay.example.net:8443', relayKind: 'own' })
      expect(await reaches()).toBe(true)

      service.started = originalStarted

      // Registered own relay: private address or a LAN-resolving name rejected; a public address, by IP or name, accepted.
      const registered = (endpoint: string) => ({
        available: true,
        relays: new Map([['r1', { id: 'r1', endpoint, state: 'registered' }]])
      })
      service.relayView = registered('192.168.0.2:8443')
      expect(await reaches()).toBe(false)
      service.relayView = registered('relay.home.arpa.:8443')
      expect(await reaches()).toBe(false)
      service.relayView = registered('93.184.216.34:8443')
      expect(await reaches()).toBe(true)
      // The incident, as this computer's own relay: registered by name, at a public address.
      service.relayView = registered('relay.example.net:8443')
      expect(await reaches()).toBe(true)
      service.relayView = { available: true, relays: new Map([['r1', { id: 'r1', endpoint: 'relay.example.net:8443', state: 'retrying' }]]) }
      expect(await reaches()).toBe(false)

      // Connected Mousse Plus -> true even with no relays or peers.
      service.relayView = undefined
      const origView = service.plus.view.bind(service.plus)
      service.plus.view = () => ({ plus: { state: 'connected' } })
      expect(await reaches()).toBe(true)
      service.plus.view = origView
    } finally {
      await fabric.close()
      restorePlatform()
    }
  }, 60_000)

  it('checks LAN health again when Mousse Plus connects after the first failure, with the same links still blocked', async () => {
    const restorePlatform = setPlatform('darwin')
    const fabric = new Fabric()
    try {
      const mac = await fabric.computer('mac-plus-later')
      const service = mac.mms.netEngine as unknown as {
        relayView?: unknown
        plus: { view(): { plus?: { state: string } } }
        lanAccess: {
          update(links: Array<{ link: string; code: string }>): void
          state(): { state: string }
        }
      }
      service.relayView = undefined
      // The cooldown between checks is not what this is about: checks may run back to back.
      ;(service.lanAccess as unknown as { cooldownMs: number }).cooldownMs = 0
      service.lanAccess.update([{ link: 'en0', code: 'EHOSTUNREACH' }])
      await flush()
      expect(service.lanAccess.state().state).toBe('ok')

      // Plus connects; the helper's Plus event reaches the service the way every Plus change does.
      const origView = service.plus.view.bind(service.plus)
      service.plus.view = () => ({ ...origView(), plus: { state: 'connected' } })
      ;(service.plus as unknown as { changed(): void }).changed()
      await flush()
      expect(service.lanAccess.state().state).toBe('blocked')
    } finally {
      await fabric.close()
      restorePlatform()
    }
  }, 60_000)

  it('a stable public relay keeps the denial shown while other relays keep coming and going', async () => {
    const restorePlatform = setPlatform('darwin')
    const fabric = new Fabric()
    let flapping: ReturnType<typeof setInterval> | undefined
    try {
      const mac = await fabric.computer('mac-flapping')
      const service = mac.mms.netEngine as unknown as {
        lookup: (host: string) => Promise<string[]>
        relayView?: { available: boolean; relays: Map<string, { id: string; endpoint: string; state: string }> } | null
        changed(): void
        lanAccess: { update(links: Array<{ link: string; code: string }>): void; state(): { state: string } }
      }
      // Every name takes a moment to resolve, so relays come and go while a check runs.
      service.lookup = (host) => new Promise((resolve) => {
        setTimeout(() => resolve(host === 'stable.example.net' ? ['93.184.216.34'] : ['192.168.0.50']), 20)
      })
      ;(service.lanAccess as unknown as { cooldownMs: number }).cooldownMs = 0
      const relays = new Map([['stable', { id: 'stable', endpoint: 'stable.example.net:8443', state: 'registered' }]])
      service.relayView = { available: true, relays }
      service.lanAccess.update([{ link: 'en0', code: 'EHOSTUNREACH' }])

      // Another relay, a new name each time, registers and leaves every few milliseconds; each change is a status change.
      let n = 0
      flapping = setInterval(() => {
        relays.delete(`other-${n}`)
        n += 1
        relays.set(`other-${n}`, { id: `other-${n}`, endpoint: `relay-${n}.home.arpa:8443`, state: 'registered' })
        service.changed()
      }, 5)
      await vi.waitFor(() => expect(service.lanAccess.state().state).toBe('blocked'), { timeout: 2_000, interval: 10 })
      expect(n).toBeGreaterThan(0)
    } finally {
      if (flapping) clearInterval(flapping)
      await fabric.close()
      restorePlatform()
    }
  }, 60_000)

  it('resets lanAccess immediately on helper close before any replacement helper attaches', async () => {
    const restorePlatform = setPlatform('darwin')
    const fabric = new Fabric()
    try {
      const mac = await fabric.computer('mac-reset')
      const service = mac.mms.netEngine as unknown as {
        helper?: { channel: { close(): void } }
        relayView?: { available: boolean; relays: Map<string, { id: string; endpoint: string; state: string }> } | null
        lanAccess: {
          update(links: Array<{ link: string; code: string }>): void
          state(): { state: string }
        }
      }
      service.relayView = {
        available: true,
        relays: new Map([['r1', { id: 'r1', endpoint: '93.184.216.34:8443', state: 'registered' }]])
      }
      service.lanAccess.update([{ link: 'en1', code: 'EHOSTUNREACH' }])
      await flush()
      expect(service.lanAccess.state().state).toBe('blocked')

      // Close the active helper directly without attaching a replacement.
      // Fails immediately if the first `helper.channel.onClose` handler does not reset `lanAccess`.
      service.helper!.channel.close()
      await flush()
      expect(service.helper).toBeUndefined()
      expect(service.lanAccess.state().state).toBe('ok')
    } finally {
      await fabric.close()
      restorePlatform()
    }
  }, 60_000)
})
