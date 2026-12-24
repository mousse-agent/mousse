import { describe, expect, it } from 'vitest'
import { ProviderInstanceService } from '../../src/mms/harness/instanceMap'
import {
  legacyProviderForInstance,
  seedProviderInstances
} from '../../src/shared/providerInstances'

const codeOf = (fn: () => unknown): string | undefined => {
  try {
    fn()
  } catch (error) {
    return (error as { code?: string }).code
  }
  return undefined
}

describe('provider metadata', () => {
  it('derives the reported llmProvider back from an instance', () => {
    expect(legacyProviderForInstance('claude', { driver: 'claude' })).toBe('claude-subscription')
    expect(legacyProviderForInstance('antigravity', { driver: 'antigravity' })).toBe('antigravity')
    expect(legacyProviderForInstance('codex', { driver: 'codex' })).toBe('codex')
    expect(legacyProviderForInstance('pi:openai', { driver: 'pi' })).toBe('openai')
    expect(legacyProviderForInstance('openai', { driver: 'pi' })).toBeUndefined()
  })
})

describe('instance seeding', () => {
  it('extends a never-seeded stored map with missing seeds and never overwrites a stored entry', () => {
    const stored = {
      claude: { driver: 'claude', enabled: false, config: { note: 'mine' } },
      codex: { driver: 'codex', enabled: false },
      'pi:openai': 'malformed but stored',
      custom: { driver: 'pi', enabled: true }
    }
    const { instances, added } = seedProviderInstances(stored)
    expect(instances.claude).toEqual({ driver: 'claude', enabled: false, config: { note: 'mine' } })
    expect(instances.codex).toEqual({ driver: 'codex', enabled: false })
    expect(instances['pi:openai']).toBe('malformed but stored')
    expect(instances.custom).toEqual({ driver: 'pi', enabled: true })
    expect(added).toEqual(['antigravity'])
    // The input is not mutated.
    expect(Object.keys(stored)).toEqual(['claude', 'codex', 'pi:openai', 'custom'])
  })

  it('does not add a vendor agent back to a seeded profile', () => {
    // A profile marked as seeded whose user deleted Claude Code and Antigravity.
    const { instances, added, seedVersion } = seedProviderInstances({ codex: { driver: 'codex', enabled: true } }, 1)
    expect(instances).toEqual({ codex: { driver: 'codex', enabled: true } })
    expect(added).toEqual([])
    expect(seedVersion).toBe(1)
  })
})

describe('ProviderInstanceService', () => {
  /** `seedVersion` absent: a profile that was never seeded. */
  const service = (stored?: unknown, credentials: string[] = [], seedVersion?: unknown) => {
    const store = { value: stored, seedVersion, removed: undefined as unknown, writes: 0, fail: undefined as Error | undefined }
    const instances = new ProviderInstanceService({
      store: {
        read: () => {
          if (store.fail) throw store.fail
          return { instances: store.value, seedVersion: store.seedVersion, removed: store.removed }
        },
        write: (next) => { store.value = next.instances; store.seedVersion = next.seedVersion; store.removed = next.removed; store.writes += 1 }
      },
      providerAuth: {
        credentials: { listProviderIds: () => credentials },
        has: (id: string) => credentials.includes(id) && id !== 'web-tool:exa',
        getConfiguredProviders: () => credentials.map((id) => ({ id, label: id, authType: 'api_key' as const })),
        getConfiguredLlmProviders: () => credentials.map((id) => ({ id, label: id, models: [{ id: 'm', label: 'M' }] }))
      }
    })
    return { instances, store }
  }

  it('records the seed version with the seeds and keeps an unmarked disabled Codex disabled', () => {
    const fresh = service(undefined, [], null)
    fresh.instances.list()
    expect(fresh.store.seedVersion).toBe(1)
    expect((fresh.store.value as Record<string, unknown>).codex).toEqual({ driver: 'codex', enabled: true })
    const old = service({ antigravity: { driver: 'antigravity', enabled: true }, claude: { driver: 'claude', enabled: true }, codex: { driver: 'codex', enabled: false } }, [], null)
    expect(old.instances.list().codex).toEqual({ driver: 'codex', enabled: false })
    // Only the marker is written; later reads write nothing.
    expect(old.store).toMatchObject({ seedVersion: 1, writes: 1 })
    old.instances.list()
    expect(old.store.writes).toBe(1)
  })

  it('never seeds or writes after a failed read, and keeps the last map it read', () => {
    const { instances, store } = service({ claude: { driver: 'claude', enabled: false, config: { note: 'mine' } } })
    expect(instances.list().claude).toEqual({ driver: 'claude', enabled: false, config: { note: 'mine' } })
    const writes = store.writes
    store.fail = new Error('settings unreadable')
    store.value = undefined
    expect(instances.list().claude).toEqual({ driver: 'claude', enabled: false, config: { note: 'mine' } })
    expect(codeOf(() => instances.resolve('claude'))).toBe('provider_instance_disabled')
    expect(store.writes).toBe(writes)
    expect(instances.storeError()).toBe('settings unreadable')
    // A profile that was never read successfully still works from in-memory seeds, unsaved.
    const cold = service(undefined)
    cold.store.fail = new Error('locked')
    expect(cold.instances.list().claude).toEqual({ driver: 'claude', enabled: true })
    expect(cold.store.writes).toBe(0)
    store.fail = undefined
    store.value = { claude: { driver: 'claude', enabled: true } }
    instances.list()
    expect(instances.storeError()).toBeUndefined()
  })

  it('lists no model API for a saved key alone: only an add makes its entry', () => {
    const { instances, store } = service(undefined, ['openai'])
    expect(Object.keys(instances.list())).toEqual(['antigravity', 'claude', 'codex'])
    expect(store.value).not.toHaveProperty('pi:openai')
  })

  it('removes a vendor agent for good: it is not seeded again on the next read', () => {
    const { instances, store } = service(undefined, ['openai'])
    expect(Object.keys(instances.list())).toContain('claude')
    instances.removeEntry('claude')
    expect(store.value).not.toHaveProperty('claude')
    expect(instances.list()).not.toHaveProperty('claude')
    expect(store.value).not.toHaveProperty('claude')
    expect(codeOf(() => instances.resolve('claude'))).toBe('provider_instance_unknown')
  })

  it('ignores malformed stored entries on read without rewriting them', () => {
    const { instances, store } = service({ claude: { driver: 'nope', enabled: true } })
    expect(instances.list().claude).toBeUndefined()
    expect((store.value as Record<string, unknown>).claude).toEqual({ driver: 'nope', enabled: true })
    expect(codeOf(() => instances.resolve('claude'))).toBe('provider_instance_unknown')
  })

  it('derives metadata from the selected instance', () => {
    const { instances } = service()
    expect(instances.normalize({ instanceId: 'antigravity', llmProvider: 'openai', model: 'gemini' })).toEqual({ instanceId: 'antigravity', llmProvider: 'antigravity', model: 'gemini' })
  })
})

describe('removed instances (tombstones)', () => {
  const service = (stored: Record<string, unknown>, credentials: string[], removed?: unknown) => {
    const store = { value: stored as unknown, seedVersion: 1 as unknown, removed, writes: 0 }
    const instances = new ProviderInstanceService({
      store: {
        read: () => ({ instances: store.value, seedVersion: store.seedVersion, removed: store.removed }),
        write: (next) => { store.value = next.instances; store.seedVersion = next.seedVersion; store.removed = next.removed; store.writes += 1 }
      },
      providerAuth: {
        credentials: { listProviderIds: () => credentials },
        has: (id: string) => credentials.includes(id),
        getConfiguredProviders: () => credentials.map((id) => ({ id, label: id, authType: 'api_key' as const }))
      }
    })
    return { instances, store }
  }

  it('removing tombstones the id in the same write, and a saved key brings nothing back', () => {
    const { instances, store } = service({ 'pi:openrouter': { driver: 'pi', enabled: true } }, ['openrouter'])
    instances.removeEntry('pi:openrouter')
    expect(store.removed).toEqual(['pi:openrouter'])
    expect(store.value).toEqual({})
    // The key is still saved, yet nothing brings the entry back.
    expect(instances.list()).toEqual({})
    expect(store.value).toEqual({})
    expect(instances.isRemoved('pi:openrouter')).toBe(true)
  })

  it('is authoritative over a stored entry an older build re-seeded, which stays on disk untouched', () => {
    const stale = { driver: 'pi', enabled: true, config: { legacy: 'kept' } }
    const { instances, store } = service({ 'pi:openrouter': stale, claude: { driver: 'claude', enabled: true } }, ['openrouter'], ['pi:openrouter'])
    expect(Object.keys(instances.list())).toEqual(['claude'])
    // No stored entry and no implicit pi instance: the id is unknown everywhere.
    expect(instances.get('pi:openrouter')).toBeUndefined()
    expect(codeOf(() => instances.resolve('pi:openrouter'))).toBe('provider_instance_unknown')
    expect(codeOf(() => instances.overrideFor({ instanceId: 'pi:openrouter', model: 'm' }))).toBe('provider_instance_unknown')
    expect(instances.normalize({ instanceId: 'pi:openrouter', llmProvider: 'openrouter', model: 'm' })).toEqual({ instanceId: 'pi:openrouter', llmProvider: 'openrouter', model: 'm' })
    expect(store.writes).toBe(0)
    expect((store.value as Record<string, unknown>)['pi:openrouter']).toBe(stale)
  })

  it('takes no entry for a removed id except an explicit add, which writes it fresh and clears the tombstone in one write', () => {
    const { instances, store } = service({ 'pi:openrouter': { driver: 'pi', enabled: true, config: { legacy: 'stale' } } }, ['openrouter'], ['pi:openrouter', 'codex'])
    expect(codeOf(() => instances.setEntry('pi:openrouter', { driver: 'pi', enabled: false }))).toBe('provider_instance_unknown')
    expect(store.writes).toBe(0)
    instances.setEntry('pi:openrouter', { driver: 'pi', enabled: true }, { revive: true })
    expect(store.writes).toBe(1)
    expect(store.removed).toEqual(['codex'])
    expect((store.value as Record<string, unknown>)['pi:openrouter']).toEqual({ driver: 'pi', enabled: true })
    expect(instances.get('pi:openrouter')).toEqual({ driver: 'pi', enabled: true })
  })
})
