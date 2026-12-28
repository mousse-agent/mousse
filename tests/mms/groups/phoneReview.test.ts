import { expect, it, vi } from 'vitest'
import { groupPermissionSource } from '../../../src/mms/groups/runtime/source'
import { permissionEvents } from '../../../src/mms/groups/registerPermissions'
import type { GroupService } from '../../../src/mms/groups/GroupService'
import type { GroupPermissionEvent } from '../../../src/shared/groupPermissions'
import { validPermissionInput } from '../../../src/mms/groups/validation'
import { GROUP_CONSENT_METHODS, GROUP_PERMISSION_METHODS, needsSystemConsent } from '../../../src/shared/groupPermissions'
import { ROUTED_LOCAL_METHODS, ROUTED_METHODS } from '../../../src/shared/bridge/routed'

/**
 * A window of this computer answers what the person asked for on their phone. What is lost here is a yes given without
 * the system's check, by another computer, or to something else than what was shown.
 */
const groupId = 'a'.repeat(32), reviewId = 'b'.repeat(32), digest = 'c'.repeat(64)
const METHODS = ['groups.phone.review.list', 'groups.phone.review.confirm', 'groups.phone.review.end'] as const

it('delivers a location-free phone refresh only to live local windows', async () => {
  const listeners = new Set<(event: GroupPermissionEvent) => void>()
  const binding = { profileId: 'owner', epoch: 1 }
  const groups = {
    profileId: binding.profileId,
    subscribePrivate(tell: (event: GroupPermissionEvent) => void) {
      listeners.add(tell)
      return () => listeners.delete(tell)
    }
  } as unknown as GroupService
  const subscribe = permissionEvents(groupPermissionSource(async () => groups))
  const local = new AbortController()
  const emit = vi.fn(async () => {})
  const remote = vi.fn(async () => {})
  const connection = { id: 'local', binding, capabilities: new Set<string>(), lifetime: local.signal, clientType: 'gui' as const }
  subscribe({ ...connection, emitConnectionEvent: emit }, binding, groups)
  subscribe({ ...connection, lifetime: new AbortController().signal, clientType: 'bridge', emitConnectionEvent: remote }, binding, groups)
  await vi.waitFor(() => expect(listeners.size).toBeGreaterThan(0))
  const event = { groupId, reason: 'permissions', what: 'phone' } as const
  for (const tell of listeners) tell({ ...event, channelId: reviewId, conversationId: reviewId })
  expect(emit).toHaveBeenCalledWith('groups.watch', event, local.signal)
  expect(remote).not.toHaveBeenCalled()
  local.abort()
  for (const tell of listeners) tell(event)
  expect(emit).toHaveBeenCalledTimes(1)
})

it('takes a yes only with exactly what it is a yes to', () => {
  expect(validPermissionInput('groups.phone.review.list', {})).toBe(true)
  expect(validPermissionInput('groups.phone.review.confirm', { groupId, reviewId, digest })).toBe(true)
  expect(validPermissionInput('groups.phone.review.end', { groupId, reviewId })).toBe(true)
  for (const [method, input] of [
    ['groups.phone.review.list', { groupId }],
    ['groups.phone.review.confirm', { groupId, reviewId }],
    ['groups.phone.review.confirm', { groupId, reviewId, digest: 'other' }],
    // The choices never come back from a window: the service adds what it has itself.
    ['groups.phone.review.confirm', { groupId, reviewId, digest, abilities: [] }],
    ['groups.phone.review.confirm', { groupId, reviewId, digest, opId: reviewId }],
    ['groups.phone.review.end', { groupId, reviewId: 'other' }],
    ['groups.phone.review.end', { groupId, reviewId, digest }]
  ] as const) expect(validPermissionInput(method, input), JSON.stringify([method, input])).toBe(false)
})

it('asks the system before a yes, and not before a no', () => {
  expect(GROUP_CONSENT_METHODS.has('groups.phone.review.confirm')).toBe(true)
  expect(needsSystemConsent('groups.phone.review.confirm', { groupId, reviewId, digest })).toBe(true)
  expect(GROUP_CONSENT_METHODS.has('groups.phone.review.end')).toBe(false)
  expect(needsSystemConsent('groups.phone.review.end', { groupId, reviewId })).toBe(false)
})

it('is for the windows of this computer: no other computer or phone can call it', () => {
  for (const method of METHODS) {
    expect(GROUP_PERMISSION_METHODS).toContain(method)
    expect(Object.keys(ROUTED_METHODS)).not.toContain(method)
    expect(ROUTED_LOCAL_METHODS.some((rule) => rule.methods?.includes(method))).toBe(true)
  }
})
