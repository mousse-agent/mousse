import { describe, expect, it } from 'vitest'
import { parseManifestSource } from '../src/renderer/components/workflows/sourceParse'

describe('source parse', () => {
  it('retains invalid JSON and applies a valid object without dropping extra fields', () => {
    const invalid = parseManifestSource('{ nope')
    expect(invalid.ok).toBe(false)
    if (invalid.ok) throw new Error('expected invalid')
    expect(invalid.rawText).toBe('{ nope')
    const valid = parseManifestSource(
      JSON.stringify({
        schemaVersion: 1,
        id: '11111111-1111-4111-8111-111111111111',
        name: 'A',
        slug: 'a',
        entryNodeId: 'start',
        inputSchema: { type: 'object' },
        outputSchema: { type: 'object' },
        nodes: [{ id: 'start', type: 'start', version: 1, config: {} }],
        edges: [],
        vendorExtra: { keep: true }
      })
    )
    expect(valid.ok).toBe(true)
    if (!valid.ok) throw new Error('expected valid')
    expect(valid.extrasPreserved).toBe(true)
    expect((valid.manifest as unknown as { vendorExtra: { keep: boolean } }).vendorExtra.keep).toBe(true)
  })
})
