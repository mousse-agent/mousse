import { describe, expect, it } from 'vitest'
import { ModelNamesService } from '../src/mms/harness/catalog'

describe('model names in the catalog', () => {
  it('keeps every name of a listing as long as OpenRouter\'s, so listing it again writes nothing', () => {
    let stored: Record<string, Record<string, string>> = {}
    let writes = 0
    const names = new ModelNamesService({ read: () => stored, write: (next) => { stored = next; writes += 1 } })
    const listing = Array.from({ length: 553 }, (_, index) => ({ id: `vendor/model-${index}`, label: `Vendor: Model ${index}` }))
    names.remember('pi:openrouter', listing)
    names.remember('pi:openrouter', listing)
    expect(writes).toBe(1)
    expect(Object.keys(names.get('pi:openrouter'))).toHaveLength(553)
  })
})
