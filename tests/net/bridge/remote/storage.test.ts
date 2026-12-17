import { afterEach, describe, expect, it } from 'vitest'
import { BRIDGE_REMOTE_METHODS, validateRemoteParams } from '../../../../src/mms/bridge/remote'
import { validateBridgeHubLocal } from '../../../../src/mms/bridge/hub/local'
import { HUB_METHODS } from '../../../../src/mms/bridge/hub/validation'
import { newId } from '../../../../src/shared/net'
import { cleanup } from '../hub/fixture'

afterEach(cleanup)

/** Every string anywhere in a value. */
function strings(value: unknown, found: string[] = []): string[] {
  if (typeof value === 'string') found.push(value)
  else if (Array.isArray(value)) for (const item of value) strings(item, found)
  else if (value && typeof value === 'object') for (const [key, item] of Object.entries(value)) { found.push(key); strings(item, found) }
  return found
}

describe('remote storage.usage', () => {
  it('is a read-only method that takes no parameters', () => {
    expect(BRIDGE_REMOTE_METHODS['storage.usage']).toEqual({ capability: 'read', mutating: false })
    expect(HUB_METHODS['storage.usage']).toEqual({ capability: 'read', mutating: false })
    expect(() => validateRemoteParams('storage.usage', {})).not.toThrow()
    // A remote caller cannot force a rescan of another computer's disk, or name anything else.
    for (const bad of [{ refresh: true }, { refresh: false }, { path: '/etc' }, { projectId: 'p' }, null, [], 'refresh'])
      expect(() => validateRemoteParams('storage.usage', bad)).toThrow()
    const target = newId('node')
    expect(validateBridgeHubLocal('bridge.hub.storage', { target })).toEqual({ target })
    expect(() => validateBridgeHubLocal('bridge.hub.storage', { target, refresh: true })).toThrow()
    expect(() => validateBridgeHubLocal('bridge.hub.storage', {})).toThrow()
  })
})
