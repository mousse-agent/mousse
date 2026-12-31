import { expect, it } from 'vitest'
import { validPermissionInput, validPhoneProposal } from '../../../src/mms/groups/validation'

const target = { memberId: 'b'.repeat(32) }
const status = { ...target, opId: 'retry' }
const add = {
  ...status, channelId: 'c'.repeat(32), mousseBotId: 'mine', about: '', skills: [],
  snapshotId: 'd'.repeat(64), abilities: [{ abilityId: 'answer', version: 1, to: [] }]
}

it('keeps phone proposals separate from local admission and rejects asserted authority', () => {
  expect(validPermissionInput('groups.personal.add', add)).toBe(false)
  expect(validPhoneProposal('groups.personal.add', add)).toBe(false)
  expect(validPhoneProposal('constructor', add)).toBe(false)
  for (const [method, input] of [
    ['groups.phone.personal.list', target],
    ['groups.phone.personal.status', status],
    ['groups.phone.personal.add', add]
  ] as const) {
    expect(validPhoneProposal(method, input)).toBe(true)
    for (const extra of [{ fullControl: true }, { ownerId: target.memberId }, { confirmed: true },
      { memberId: undefined }, { epoch: 'login' }, { deviceId: 'phone' }, { groupId: 'a'.repeat(32) }])
      expect(validPhoneProposal(method, { ...input, ...extra })).toBe(false)
  }
})

it('rejects missing consent, unpinned calendar choices and a changed status payload', () => {
  expect(validPhoneProposal('groups.phone.personal.status', add)).toBe(false)
  expect(validPhoneProposal('groups.phone.personal.add', { ...add, snapshotId: '' })).toBe(false)
  const calendar = { abilityId: 'free_busy', version: 1, to: [], scope: ['calendar'] }
  expect(validPhoneProposal('groups.phone.personal.add', { ...add, abilities: [calendar] })).toBe(false)
  expect(validPhoneProposal('groups.phone.personal.add', {
    ...add, abilities: [{ ...calendar, tools: [{ id: 'calendar', digest: 'e'.repeat(64) }] }]
  })).toBe(true)
})
