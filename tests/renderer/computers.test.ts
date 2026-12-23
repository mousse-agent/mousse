import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { NO_COMPUTERS, refreshComputers, useComputersStore } from '../../src/renderer/lib/computers'
import type { Device } from '../../src/renderer/lib/netDevices'
import { useAppStore } from '../../src/renderer/stores/appStore'

const NOW = Date.UTC(2026, 9, 27, 12, 0, 0)
const device = (patch: Partial<Device> = {}): Device => ({
  node: 'nod_studio' as Device['node'],
  name: 'Studio',
  caps: ['read', 'chat', 'write', 'settings'],
  keyEpoch: 1,
  expiresAt: 0,
  self: false,
  revoked: false,
  state: 'open',
  kind: 'computer',
  ...patch
})

describe('reading the computers', () => {
  const asked: string[] = []
  let status: Record<string, unknown>
  let nodes: Device[]
  let engine: Record<string, unknown> | undefined
  beforeEach(() => {
    engine = undefined
    asked.length = 0
    status = { enabled: true, self: { node: 'nod_self' }, keystore: 'unlocked' }
    nodes = [device(), device({ node: 'nod_self' as Device['node'], self: true })]
    useComputersStore.setState(NO_COMPUTERS)
    ;(globalThis as { window?: unknown }).window = {
      mousse: {
        platformRequest: {
          request: async (method: string) => {
            asked.push(method)
            if (method === 'net.status') return status
            if (method === 'bridge.nodes') return { nodes }
            // A daemon without the new networking has no such method.
            if (method === 'netEngine.status' && engine) return engine
            throw new Error('unexpected ' + method)
          }
        }
      }
    }
  })
  afterEach(() => { delete (globalThis as { window?: unknown }).window })

  it('takes with each computer what this one may do there', async () => {
    const there = { kind: 'level', level: 'none', lower: [], raise: ['work'], ask: { state: 'none' } }
    engine = { on: true, devices: [{ node: 'nod_studio', access: { there } }] }
    await refreshComputers()
    expect(useComputersStore.getState().devices.map((row) => row.there)).toEqual([there, undefined])
  })

  it('drops an answer that arrives after a profile switch', async () => {
    const before = useAppStore.getState().profileId
    const reading = refreshComputers()
    useAppStore.setState({ profileId: 'another-profile' })
    await reading
    expect(useComputersStore.getState().loaded).toBe(false)
    useAppStore.setState({ profileId: before })
  })
})
