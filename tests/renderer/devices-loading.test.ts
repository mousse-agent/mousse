import { afterEach, describe, expect, it, vi } from 'vitest'
import { readDevices } from '../../src/renderer/lib/netDevices'

describe('Devices loading', () => {
  const original = (globalThis as { window?: unknown }).window
  afterEach(() => {
    ;(globalThis as { window?: unknown }).window = original
  })

  function stub(responses: Record<string, () => Promise<unknown>>) {
    const request = vi.fn((method: string) => {
      const respond = responses[method]
      return respond ? respond() : Promise.reject(new Error(`unexpected ${method}`))
    })
    ;(globalThis as { window?: unknown }).window = { mousse: { platformRequest: { request } } }
    return request
  }
  const ready = {
    'net.status': async () => ({ enabled: true, self: { node: 'n' }, keystore: 'unlocked', routes: [], peers: [] }),
    'net.transport.list': async () => ({ manifests: [{ id: 'direct' }] }),
    'bridge.nodes': async () => ({ nodes: [{ node: 'n', name: 'This computer' }] })
  }

  it('loads status, add-ons and devices', async () => {
    stub(ready)
    const result = await readDevices()
    expect(result.addons.manifests.map((row) => row.id)).toEqual(['direct'])
    expect(result.nodes).toHaveLength(1)
  })

  it('keeps what add-on actions changed', async () => {
    const record = { action: 'serve', appliedAt: 1, record: { servePort: 47890, port: 47891, state: 'applied' } }
    stub({
      ...ready,
      'net.transport.list': async () => ({
        manifests: [{ id: 'tailscale' }],
        records: { tailscale: record },
        settings: { tailscale: { binary: '/opt/tailscale' } }
      })
    })
    const result = await readDevices()
    expect(result.addons.manifests.map((row) => row.id)).toEqual(['tailscale'])
    expect(result.addons.records).toEqual({ tailscale: record })
    expect(result.addons.settings).toEqual({ tailscale: { binary: '/opt/tailscale' } })
  })

  it('still lists what add-on actions changed while networking is off', async () => {
    const record = { action: 'serve', appliedAt: 1, record: { servePort: 47890, port: 47891, state: 'applied' } }
    stub({
      'net.status': async () => ({ enabled: false, routes: [], peers: [] }),
      'net.transport.list': async () => ({ manifests: [{ id: 'tailscale' }], records: { tailscale: record } })
    })
    expect((await readDevices()).addons.records).toEqual({ tailscale: record })
  })

  it('shows no add-on changes when the service cannot list them while networking is off', async () => {
    stub({ 'net.status': async () => ({ enabled: false, routes: [], peers: [] }) })
    expect((await readDevices()).addons).toEqual({ manifests: [], records: {}, settings: {} })
  })
})

