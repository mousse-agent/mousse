import { describe, expect, it } from 'vitest'
import { ProviderInstanceService } from '../../src/mms/harness/instanceMap'
import { legacyProviderForInstance } from '../../src/shared/providerInstances'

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

describe('ProviderInstanceService', () => {
  const service = (stored?: unknown, credentials: string[] = []) => {
    const store = { value: stored, removed: undefined as unknown, writes: 0, fail: undefined as Error | undefined }
    const instances = new ProviderInstanceService({
      store: {
        read: () => {
          if (store.fail) throw store.fail
          return { instances: store.value, removed: store.removed }
        },
        write: (next) => { store.value = next.instances; store.removed = next.removed; store.writes += 1 }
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

  it('a new profile has no entries, whatever keys it holds, and reading writes nothing', () => {
    const { instances, store } = service(undefined, ['openai'])
    expect(instances.list()).toEqual({})
    for (const id of ['claude', 'codex', 'antigravity']) expect(codeOf(() => instances.resolve(id)), id).toBe('provider_instance_unknown')
    expect(store).toMatchObject({ value: undefined, writes: 0 })
  })

  it('a profile that has entries keeps exactly those, one turned off among them', () => {
    const stored = { claude: { driver: 'claude', enabled: true }, codex: { driver: 'codex', enabled: false } }
    const { instances, store } = service(stored)
    expect(instances.list()).toEqual(stored)
    expect(store.writes).toBe(0)
  })

  it('keeps the last map it read after a failed read', () => {
    const { instances, store } = service({ claude: { driver: 'claude', enabled: false, config: { note: 'mine' } } })
    expect(instances.list().claude).toEqual({ driver: 'claude', enabled: false, config: { note: 'mine' } })
    store.fail = new Error('settings unreadable')
    store.value = undefined
    expect(instances.list().claude).toEqual({ driver: 'claude', enabled: false, config: { note: 'mine' } })
    expect(codeOf(() => instances.resolve('claude'))).toBe('provider_instance_disabled')
    expect(instances.storeError()).toBe('settings unreadable')
    store.fail = undefined
    store.value = { claude: { driver: 'claude', enabled: true } }
    instances.list()
    expect(instances.storeError()).toBeUndefined()
  })

  it('ignores malformed stored entries on read without rewriting them', () => {
    const { instances, store } = service({ claude: { driver: 'nope', enabled: true } })
    expect(instances.list().claude).toBeUndefined()
    expect((store.value as Record<string, unknown>).claude).toEqual({ driver: 'nope', enabled: true })
    expect(codeOf(() => instances.resolve('claude'))).toBe('provider_instance_unknown')
  })

  it('derives metadata from the selected instance', () => {
    const { instances } = service({ antigravity: { driver: 'antigravity', enabled: true } })
    expect(instances.normalize({ instanceId: 'antigravity', llmProvider: 'openai', model: 'gemini' })).toEqual({ instanceId: 'antigravity', llmProvider: 'antigravity', model: 'gemini' })
  })
})

describe('removed instances (tombstones)', () => {
  const service = (stored: Record<string, unknown>, credentials: string[], removed?: unknown) => {
    const store = { value: stored as unknown, removed, writes: 0 }
    const instances = new ProviderInstanceService({
      store: {
        read: () => ({ instances: store.value, removed: store.removed }),
        write: (next) => { store.value = next.instances; store.removed = next.removed; store.writes += 1 }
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
