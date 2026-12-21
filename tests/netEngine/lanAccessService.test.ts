/**
 * NetEngineService integration checks for macOS Local Network health:
 * - R2: only real off-LAN evidence (connected Mousse Plus, registered public own relay, or live session over a
 *   Mousse/public relay or public route) satisfies the connectivity check; SSH, Tailnet, LAN, and private relays do not.
 * - R4: helper exit resets the monitor even when the first close listener clears `this.helper`, and a replacement
 *   helper that emits no initial mDNS success does not inherit the old block.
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
  it('counts only real off-LAN evidence (not SSH, Tailnet, LAN, or private relay hosts)', async () => {
    const restorePlatform = setPlatform('darwin')
    const fabric = new Fabric()
    try {
      const mac = await fabric.computer('mac')
      const service = mac.mms.netEngine as unknown as {
        hasOffLanReachability(): boolean
        lanAccess: {
          update(links: Array<{ link: string; code: string }>): void
          reset(): void
          state(): { state: string }
        }
        started?: {
          peers: { all(): Array<{ localId: string }> }
          sessions: { route(node: string): EngineRoute | undefined }
        }
        relayView?: { available: boolean; relays: Map<string, { id: string; endpoint: string; state: string }> } | null
        plus: { view(): { plus?: { state: string } } }
      }

      // No off-LAN state at all -> false.
      expect(service.hasOffLanReachability()).toBe(false)

      // Inject peer route scenarios.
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

      // Public relay / Mousse relay / public direct route -> true.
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

      // Registered own relay: private rejected, public accepted.
      service.relayView = {
        available: true,
        relays: new Map([['r1', { id: 'r1', endpoint: '192.168.0.2:8443', state: 'registered' }]])
      }
      expect(service.hasOffLanReachability()).toBe(false)

      service.relayView = {
        available: true,
        relays: new Map([['r1', { id: 'r1', endpoint: 'relay.mousse.work:443', state: 'registered' }]])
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

  it('resets lanAccess when the helper closes and keeps a replacement helper clear without an initial success', async () => {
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
      // Make off-LAN evidence true so EHOSTUNREACH transitions lanAccess to blocked.
      service.relayView = {
        available: true,
        relays: new Map([['r1', { id: 'r1', endpoint: 'relay.mousse.work:443', state: 'registered' }]])
      }
      service.lanAccess.update([{ link: 'en1', code: 'EHOSTUNREACH' }])
      await flush()
      expect(service.lanAccess.state().state).toBe('blocked')

      // Restarting the helper fires close listeners in registration order (first listener clears `this.helper`).
      // Before R4, the second listener's `if (this.helper === helper)` guard skipped reset() and left the block stuck.
      await fabric.restartHelper(mac)
      await flush()
      expect(service.lanAccess.state().state).toBe('ok')
    } finally {
      await fabric.close()
      restorePlatform()
    }
  }, 60_000)
})
