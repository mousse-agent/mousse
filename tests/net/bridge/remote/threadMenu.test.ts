import { afterEach, describe, expect, it } from 'vitest'
import { BRIDGE_REMOTE_METHODS, validateRemoteParams } from '../../../../src/mms/bridge/remote'
import { newId, type NodeId, type UserId } from '../../../../src/shared/net'

// A phone's thread menu: Rename, Pin and Archive were already open to phones; Regenerate title, Archive after and Delete
// are too, through the same handlers as a window here.

const phone = { node: newId('node') as NodeId, user: newId('user') as UserId }

const resources: Array<() => unknown> = []
afterEach(async () => {
  for (const dispose of resources.splice(0).reverse()) await dispose()
})

describe('the thread menu from a phone', () => {
  it('accepts only the keys the handlers read', () => {
    const ok = (method: keyof typeof BRIDGE_REMOTE_METHODS, params: unknown) =>
      expect(() => validateRemoteParams(method, params)).not.toThrow()
    const bad = (method: keyof typeof BRIDGE_REMOTE_METHODS, params: unknown) =>
      expect(() => validateRemoteParams(method, params)).toThrow()
    ok('threads.regenerateTitle', { threadId: 't' })
    bad('threads.regenerateTitle', { threadId: 't', name: 'x' })
    bad('threads.regenerateTitle', {})
    ok('threads.setExpiry', { threadId: 't', expiresAt: '2026-11-20T10:00:00.000Z' })
    ok('threads.setExpiry', {
      threadId: 't',
      expiresAt: '2026-11-20T10:00:00.000Z',
      stopsRun: true
    })
    ok('threads.setExpiry', { threadId: 't', expiresAt: null })
    bad('threads.setExpiry', { threadId: 't' })
    bad('threads.setExpiry', { threadId: 't', expiresAt: 42 })
    bad('threads.setExpiry', { threadId: 't', expiresAt: '' })
    bad('threads.setExpiry', { threadId: 't', expiresAt: null, stopsRun: 'yes' })
    bad('threads.setExpiry', { threadId: 't', expiresAt: null, discard: true })
    ok('threads.delete', { threadId: 't' })
    ok('threads.delete', { threadId: 't', discard: true })
    bad('threads.delete', { threadId: 't', discard: 'yes' })
    bad('threads.delete', { threadId: 't', operationId: 'x' })
  })
})
