import { describe, expect, it } from 'vitest'
import type { NodeId } from '../../src/shared/net'
import type { StorageUsageEntry, StorageUsageSnapshot } from '../../src/shared/storage'
import { readMachineUsage } from '../../src/renderer/lib/storageUsage'

const NOW = Date.UTC(2026, 9, 27, 12, 0, 0)
const LAPTOP = { node: 'nod_laptop', name: 'Laptop' }
const iso = (offsetMs: number) => new Date(NOW + offsetMs).toISOString()

const snapshot = (entries: StorageUsageEntry[], patch: Partial<StorageUsageSnapshot> = {}, names: StorageUsageSnapshot['names'] = { projects: { p1: 'Mousse', p2: 'Website' }, threads: {} }): StorageUsageSnapshot => ({
  measuredAt: iso(-5 * 60_000), durationMs: 100, partial: false, entries, names, ...patch
})

describe('machines', () => {
  const device = (patch: Record<string, unknown>) => ({ node: 'nod_a' as NodeId, name: 'A', self: false, revoked: false, state: 'open', caps: ['read', 'chat'], ...patch })

  it('rejects a malformed reply before anything can be drawn', async () => {
    for (const bad of [null, 'x', { entries: 'many' }, { ...snapshot([]), entries: [{ kind: 'logs', bytes: -4, files: 1 }] }, { ...snapshot([]), measuredAt: 'soon' }]) {
      const result = await readMachineUsage(LAPTOP, async () => bad)
      expect(result).toEqual({ machine: LAPTOP, status: 'unavailable', reason: 'Sent an unreadable reply' })
    }
  })
})
