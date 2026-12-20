import { describe, expect, it } from 'vitest'
import type { BRIDGE_REMOTE_METHODS } from '../../../../src/mms/bridge/remote/capabilities'
import { validateRemoteParams } from '../../../../src/mms/bridge/remote/dto'

// A phone's thread menu: Rename, Pin and Archive were already open to phones; Regenerate title, Archive after and Delete
// are too, through the same handlers as a window here.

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
    ok('threads.setMute', { threadId: 't', muted: true })
    ok('threads.setMute', { threadId: 't', muted: false })
    bad('threads.setMute', { threadId: 't' })
    bad('threads.setMute', { threadId: 't', muted: 'yes' })
    bad('threads.setMute', { threadId: 't', muted: true, extra: 1 })
    ok('threads.setHide', { threadId: 't', hide: null })
    ok('threads.setHide', { threadId: 't', hide: { mode: 'forever' } })
    ok('threads.setHide', { threadId: 't', hide: { mode: 'until_reply' } })
    ok('threads.setHide', { threadId: 't', hide: { mode: 'until', until: '2026-12-20T13:00:00.000Z' } })
    bad('threads.setHide', { threadId: 't', hide: { mode: 'forever', extra: 1 } })
    bad('threads.setHide', { threadId: 't', hide: { mode: 'until' } })
    bad('threads.setHide', { threadId: 't', hide: { mode: 'unknown' } })
    bad('threads.setHide', { threadId: 't' })
  })
})
