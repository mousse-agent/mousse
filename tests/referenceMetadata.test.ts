import { afterEach, describe, expect, it, vi } from 'vitest'
import { dispatchMethod } from '../src/mms/protocol/handlers'

const originalWindow = globalThis.window

afterEach(() => {
  vi.restoreAllMocks()
  Object.defineProperty(globalThis, 'window', { configurable: true, value: originalWindow })
})

describe('ChatReferenceMetadataResolver', () => {
  it('rejects non-project/thread payloads at the protocol boundary', async () => {
    await expect(dispatchMethod({
      mms: {} as never,
      globalSequence: () => 0
    }, 'chatReferences.resolve', {
      reference: { id: 'file:a', kind: 'file', title: 'a', path: 'a' }
    })).rejects.toMatchObject({ code: 'invalid_params' })
  })
})
