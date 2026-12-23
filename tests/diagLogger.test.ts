import { afterEach, describe, expect, it, vi } from 'vitest'
import { redactFields, resetDiagDebugCache } from '../src/mms/log/diag'

describe('diag logger', () => {
  afterEach(() => {
    resetDiagDebugCache()
    vi.restoreAllMocks()
  })

  describe('redactFields', () => {
    it('redacts credential-shaped keys', () => {
      const out = redactFields({
        ownerToken: 'abcdef1234567890',
        apiKey: 'sk-123',
        path: '/tmp/auth.json'
      })
      expect(out.ownerToken).toBe('<redacted>')
      expect(out.apiKey).toBe('<redacted>')
      expect(out.path).toBe('/tmp/auth.json')
    })

    it('redacts long unkeyed secret-looking strings', () => {
      const out = redactFields({
        blob: 'a'.repeat(80),
        normal: 'short value'
      })
      expect(out.blob).toBe('<redacted>')
      expect(out.normal).toBe('short value')
    })
  })
})
