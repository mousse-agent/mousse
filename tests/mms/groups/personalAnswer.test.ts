import { expect, it } from 'vitest'
import { personalAnswer, privateAnswerPin } from '../../../src/mms/groups/runtime/personalAnswer'
import type { PersonalBinding } from '../../../src/mms/groups/runtime/livePersonal'

it('binds the answer to the sealed selection, device, exact join and current version', async () => {
  const join = { role: 'role', stay: 'asker', joinId: 'then' }
  const binding: PersonalBinding = {
    owner: 'owner', epoch: 'device', memberId: 'me', mousseBotId: 'local', groupId: 'g',
    channelId: 'c', botId: 'bot', opId: 'op',
    admission: { owner: 'me', name: 'Bot', about: 'public', skills: [{ id: 's', text: 'chosen' }],
      grants: [{ ability: 'answer', abilityVersion: 1, to: [{ role: 'role' }], scope: [], groupOwner: 'me', agreed: [join] }] }
  }
  const rights = { groupId: 'g', botId: 'bot', version: 1, personal: true, canEdit: true, set: true, about: 'public',
    groupOwner: 'me', skills: [{ id: 's', on: true }],
    abilities: [{ abilityId: 'answer', kind: 'answer', version: 1, to: [{ kind: 'role', roleId: 'role' }] }] }
  const roster = { groupId: 'g', owner: 'me', groupOwner: 'me', current: true, joined: ['local'], rolesVersion: 2,
    members: [{ memberId: 'asker', stay: 'asker' }], roles: [{ id: 'role', joins: [{ ...join }] }],
    enabled: ['answer'], skills: [{ id: 's', text: 'chosen' }] }
  const stop = new AbortController()
  const record = { binding: structuredClone(binding), version: 1, rolesVersion: 2 }
  let present = true
  const live = { runner: async () => present ? record : undefined, owner: 'owner', epoch: 'device', port: { memberId: 'me', stay: 'me', groupId: 'g', lifetime: stop.signal,
    chat: { list: () => ({ bots: [{ id: 'local' }] }) }, stream: { list: async () => roster },
    read: async () => ({ current: true, botOwnerId: 'me', memberId: 'me', rolesVersion: 2, rights }) } }
  const proof = () => personalAnswer(binding, 'asker', live as unknown as Parameters<typeof personalAnswer>[2], stop.signal)
  const original = await proof()
  expect(original?.instructions).toBe('public\nchosen')
  const privatePin = (asker = 'asker') => privateAnswerPin(binding, asker,
    live as unknown as Parameters<typeof privateAnswerPin>[2], stop.signal)
  roster.enabled.push('private_answers')
  roster.members.push({ memberId: 'me', stay: 'me' })
  Object.assign(rights, { privateAnswers: [{ kind: 'role', roleId: 'role' }] })
  expect(await privatePin()).toBeUndefined()
  record.binding.admission = { ...binding.admission, grants: [...binding.admission.grants,
    { ability: 'private_answers', abilityVersion: 1, to: [{ role: 'role' }], scope: [], groupOwner: 'me', agreed: [join] }] }
  expect(await privatePin('me')).toBeUndefined()
  const allowed = await privatePin()
  expect(typeof allowed).toBe('string')
  rights.abilities[0].to = []
  expect(await privatePin()).toBeUndefined()
  rights.abilities[0].to = [{ kind: 'role', roleId: 'role' }]
  expect(await privatePin()).toBe(allowed)
  Object.assign(rights, { privateAnswers: [] })
  expect(await privatePin()).toBeUndefined()
  Object.assign(rights, { privateAnswers: [{ kind: 'role', roleId: 'role' }] })
  roster.roles[0].joins[0].joinId = 'rejoined'
  expect(await privatePin()).toBeUndefined()
  roster.roles[0].joins[0].joinId = 'then'
  expect(await privatePin()).toBe(allowed)
  record.binding.admission = structuredClone(binding.admission)
  present = false
  expect(await proof()).toBeUndefined()
  present = true
  // A sealed agreement alone cannot restore access after the role empties or disappears.
  roster.roles[0].joins = []
  expect(await proof()).toBeUndefined()
  roster.roles = []
  expect(await proof()).toBeUndefined()
  roster.roles = [{ id: 'role', joins: [{ ...join, joinId: 'again' }] }]
  expect(await proof()).toBeUndefined()
  roster.roles[0].joins[0].joinId = 'then'
  expect(await proof()).toEqual(original)
  roster.skills[0].text = 'private replacement'
  expect(await proof()).toBeUndefined()
  roster.skills[0].text = 'chosen'
  rights.version++
  expect(await proof()).toBeUndefined()
  record.version++
  record.binding.admission.about = rights.about = 'edited'
  const next = await proof()
  expect(next?.pin).not.toEqual(original?.pin)
  expect(next?.instructions).toBe('edited\nchosen')
  record.binding.channelId = 'elsewhere'
  expect(await proof()).toBeUndefined()
  record.binding.channelId = 'c'
  live.epoch = 'another'
  expect(await proof()).toBeUndefined()
  live.epoch = 'device'
  expect(await proof()).toBeTruthy()
  const delayed = proof()
  stop.abort()
  expect(await delayed).toBeUndefined()
})
