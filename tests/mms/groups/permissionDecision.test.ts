import { expect, it } from 'vitest'
import { canAskGroupBot } from '../../../src/mms/groups/permissions/decision'

it('allows a direct mention only with a current channel membership and an answer right', () => {
  const input = {
    current: true, asker: { memberId: 'p', stay: 'p2' }, members: ['p2'], roleIds: ['design'],
    to: [{ person: 'p', stay: 'p1' }, { role: 'design' }], botPresent: true, paused: false
  }
  expect(canAskGroupBot(input)).toBe(true)
  for (const change of [{ current: false }, { members: [] }, { roleIds: [] }, { botPresent: false }, { paused: true }]) {
    expect(canAskGroupBot({ ...input, ...change })).toBe(false)
  }
  expect(canAskGroupBot({ ...input, roleIds: [], to: [{ person: 'p', stay: 'p2' }] })).toBe(true)
  expect(canAskGroupBot({ ...input, to: ['everyone'], asker: { ...input.asker, guest: true } })).toBe(false)
})
