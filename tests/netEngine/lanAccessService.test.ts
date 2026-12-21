/**
 * NetEngineService integration checks for macOS Local Network health:
 * - R2: only real off-LAN evidence (connected Mousse Plus, registered own relay at a public IP, or live session over a
 *   Mousse relay, public-IP relay, or public route) satisfies the connectivity check. Arbitrary hostnames (such as
 *   `relay.home.arpa.`), SSH, Tailnet, LAN, and private relays do not.
 * - R4: helper exit resets the monitor immediately when the channel closes — before any replacement helper attaches —
 *   even when the first close listener clears `this.helper`.
 */
import { describe, expect, it } from 'vitest'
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
  it('counts only real off-LAN evidence (not unverified hostnames, SSH, Tailnet, LAN, or private relays)', async () => {
    const restorePlatform = setPlatform('darwin')
    const fabric = new Fabric()
    try {
      const mac = await fabric.computer('mac')
      const service = mac.mms.netEngine as unknown as {
        hasOffLanReachability(): boolean
        started?: {
          peers: { all(): Array<{ localId: string }> }
          sessions: { route(node: string): EngineRoute | undefined }
        }
        relayView?: { available: boolean; relays: Map<string, { id: string; endpoint: string; state: string }> } | null
        plus: { view(): { plus?: { state: string } } }
      }

      // No off-LAN state at all -> false.
      expect(service.hasOffLanReachability()).toBe(false)

      const originalStarted = service.started!
      const setRoute = (route: EngineRoute | undefined) => {
        service.started = {
          peers: { all: () => [{ localId: 'n1' }] },
          sessions: { route: () => route }
        }
      }

      setRoute({ kind: 'ssh', class: 'ssh', address: 'ssh://mac.local' })
      expect(service.hasOffLanReachability()).toBe(false)

      setRoute({ kind: 'tcp', class: 'tailnet', address: 'tcp://100.89.27.27:57989' })
      expect(service.hasOffLanReachability()).toBe(false)

      setRoute({ kind: 'tcp', class: 'lan', address: 'tcp://192.168.0.9:57989' })
      expect(service.hasOffLanReachability()).toBe(false)

      setRoute({ kind: 'relay', class: 'relay', destination: 'relay://192.168.0.50:8443' })
      expect(service.hasOffLanReachability()).toBe(false)

      setRoute({ kind: 'relay', class: 'relay', destination: 'relay://100.89.27.1:8443' })
      expect(service.hasOffLanReachability()).toBe(false)

      // Hostnames without a known reached IP do not count (could resolve privately, e.g. relay.home.arpa.).
      setRoute({ kind: 'relay', class: 'relay', destination: 'relay://relay.home.arpa.:8443' })
      expect(service.hasOffLanReachability()).toBe(false)

      setRoute({ kind: 'relay', class: 'relay', destination: 'relay://relay.mousse.work:443' })
      expect(service.hasOffLanReachability()).toBe(false)

      // Public IP literal / Mousse relay / public direct route -> true.
      setRoute({ kind: 'relay', class: 'relay', destination: 'relay://93.184.216.34:8443' })
      expect(service.hasOffLanReachability()).toBe(true)

      setRoute({ kind: 'relay', class: 'relay_bulk', destination: 'mousse-relay:abc', relayKind: 'mousse' })
      expect(service.hasOffLanReachability()).toBe(true)

      setRoute({ kind: 'tcp', class: 'public', address: 'tcp://93.184.216.35:57989' })
      expect(service.hasOffLanReachability()).toBe(true)

      setRoute({ kind: 'quic', class: 'public' })
      expect(service.hasOffLanReachability()).toBe(true)

      setRoute({ kind: 'quic', class: 'lan' })
      expect(service.hasOffLanReachability()).toBe(false)

      service.started = originalStarted

      // Registered own relay: private or hostname rejected, public IP literal accepted.
      service.relayView = {
        available: true,
        relays: new Map([['r1', { id: 'r1', endpoint: '192.168.0.2:8443', state: 'registered' }]])
      }
      expect(service.hasOffLanReachability()).toBe(false)

      service.relayView = {
        available: true,
        relays: new Map([['r1', { id: 'r1', endpoint: 'relay.home.arpa.:8443', state: 'registered' }]])
      }
      expect(service.hasOffLanReachability()).toBe(false)

      service.relayView = {
        available: true,
        relays: new Map([['r1', { id: 'r1', endpoint: '93.184.216.34:8443', state: 'registered' }]])
      }
      expect(service.hasOffLanReachability()).toBe(true)

      // Connected Mousse Plus -> true even with no relays or peers.
      service.relayView = undefined
      const origView = service.plus.view.bind(service.plus)
      service.plus.view = () => ({ plus: { state: 'connected' } })
      expect(service.hasOffLanReachability()).toBe(true)
      service.plus.view = origView
    } finally {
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
