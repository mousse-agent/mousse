import { expect, it, vi } from 'vitest'
import { DomainRpcError } from '../../../src/mms/protocol/domainRegistry'
import { validPermissionInput } from '../../../src/mms/groups/validation'
import { createPersonalRightsHandlers, type PersonalRightsSnapshot } from '../../../src/mms/groups/runtime/personalRights'

const target = { groupId: 'a'.repeat(32), botId: 'b'.repeat(32) }
const memberId = 'c'.repeat(32)
function fixture() {
  const controller = new AbortController()
  const snapshot: PersonalRightsSnapshot = {
    profileId: 'work', memberId, botOwnerId: memberId, current: true, rolesVersion: 3, calendars: [],
    rights: {
      ...target, personal: true, set: true, canEdit: true, version: 2, groupOwner: 'd'.repeat(32),
      about: '', skills: [], agreements: [], privateAnswers: [{ kind: 'everyone' }],
      abilities: [{ abilityId: 'answer', kind: 'answer', version: 1, name: 'Answer', about: '', to: [{ kind: 'everyone' }] }]
    }
  }
  const save = vi.fn(async () => ({ version: ++snapshot.rights.version }))
  const handlers = createPersonalRightsHandlers({
    groupId: target.groupId, profileId: snapshot.profileId, lifetime: controller.signal,
    read: async () => structuredClone(snapshot), save
  })
  const edit = {
    ...target, rolesVersion: 3, expectedVersion: 2, about: '', skills: [], opId: 'edit-1',
    privateAnswers: snapshot.rights.privateAnswers,
    abilities: [{ abilityId: 'answer', version: 1, to: snapshot.rights.abilities[0].to }]
  }
  return { snapshot, controller, save, read: () => handlers['groups.rights.read']!(target),
    write: () => handlers['groups.rights.save']!(edit) }
}

it.each([undefined, false])('does not turn old holder lists into grants with set=%s', async set => {
  const { snapshot, read } = fixture()
  snapshot.rights.set = set
  await expect(read()).resolves.toMatchObject({ set: false, abilities: [{ to: [] }], privateAnswers: [] })
})

it('rejects an unseen role change even if the owner rights version did not move', async () => {
  const { snapshot, write, save } = fixture()
  snapshot.rolesVersion++
  await expect(write()).rejects.toMatchObject({ code: 'stale_revision' })
  expect(save).not.toHaveBeenCalled()
})

it('withholds a committed edit if the role joins changed during the save', async () => {
  const { snapshot, save, write } = fixture()
  save.mockImplementationOnce(async () => {
    snapshot.rolesVersion++
    return { version: ++snapshot.rights.version }
  })
  await expect(write()).rejects.toMatchObject({ code: 'cannot_check' })
})

it('preserves explicit owner grants and reads the committed version back', async () => {
  const { write } = fixture()
  await expect(write()).resolves.toMatchObject({ version: 3, set: true, abilities: [{ to: [{ kind: 'everyone' }] }] })
})

it('keeps dormant calendar and skill choices in storage without preselecting them', async () => {
  const { snapshot, read } = fixture()
  snapshot.rights.set = false
  snapshot.rights.skills.push({ id: 'hours', name: 'Hours', on: true })
  snapshot.rights.abilities.push({
    abilityId: 'create_event', kind: 'act', version: 1, name: 'Event', about: '', alone: true,
    to: [{ kind: 'everyone' }], scope: [{ id: 'e'.repeat(64), name: 'Work', on: true }]
  })
  await expect(read()).resolves.toMatchObject({
    skills: [{ on: false }], abilities: [{ to: [] }, { to: [], scope: [], alone: false }]
  })
  expect(snapshot.rights.abilities[1].scope?.[0].on).toBe(true)
})

it('does not confirm an edit when the new version has no explicit grant record', async () => {
  const { snapshot, save, write } = fixture()
  save.mockImplementationOnce(async () => {
    delete snapshot.rights.set
    return { version: ++snapshot.rights.version }
  })
  await expect(write()).rejects.toMatchObject({ code: 'cannot_check' })
})

it('keeps an owner change from falling through to a Group administrator', async () => {
  const { snapshot, write, save } = fixture()
  snapshot.botOwnerId = snapshot.rights.groupOwner
  await expect(write()).rejects.toMatchObject({ code: 'access_denied' })
  expect(save).not.toHaveBeenCalled()
})

it('withholds a conflict returned after the owner session ended', async () => {
  const { controller, save, write } = fixture()
  save.mockImplementationOnce(async () => {
    controller.abort()
    throw new DomainRpcError('id_conflict', 'Prior receipt')
  })
  await expect(write()).rejects.toMatchObject({ code: 'cannot_check' })
  expect(save).toHaveBeenCalledOnce()
})

it('confirms removing holders when native keeps an unpinned calendar as on: false with its original digest', async () => {
  const calId = 'e'.repeat(64)
  const pin = '1'.repeat(64)
  const holder = { kind: 'person' as const, memberId: 'f'.repeat(32) }
  const controller = new AbortController()
  const snapshot: PersonalRightsSnapshot = {
    profileId: 'work', memberId, botOwnerId: memberId, current: true, rolesVersion: 3, calendars: [],
    rights: {
      ...target, personal: true, set: true, canEdit: true, version: 2, groupOwner: 'd'.repeat(32),
      about: '', skills: [], agreements: [],
      abilities: [{
        abilityId: 'free_busy', kind: 'read', version: 1, name: 'See when I’m free', about: '',
        to: [holder], scope: [{ id: calId, name: 'Unavailable calendar', on: true, tool: { name: 'Unavailable calendar', digest: pin } }]
      }]
    }
  }
  const removal = {
    ...target, rolesVersion: 3, expectedVersion: 2, about: '', skills: [], opId: 'rm-1',
    abilities: [{ abilityId: 'free_busy', version: 1, to: [], scope: [calId] }]
  }
  let after: PersonalRightsSnapshot = {
    ...snapshot,
    rights: {
      ...snapshot.rights, version: 3,
      abilities: [{
        abilityId: 'free_busy', kind: 'read', version: 1, name: 'See when I’m free', about: '',
        to: [], scope: [{ id: calId, name: 'Unavailable calendar', on: false, tool: { name: 'Unavailable calendar', digest: pin } }]
      }]
    }
  }
  let saved = false
  const handlers = createPersonalRightsHandlers({
    groupId: target.groupId, profileId: snapshot.profileId, lifetime: controller.signal,
    read: async () => structuredClone(saved ? after : snapshot),
    save: async () => { saved = true; return { version: 3 } }
  })
  await expect(handlers['groups.rights.save']!(removal)).resolves.toMatchObject({
    version: 3, abilities: [{ abilityId: 'free_busy', to: [], scope: [] }]
  })

  // Must still reject if native dropped the retained entry, changed its digest, or turned it on unpaused.
  for (const scope of [
    [],
    [{ id: calId, name: 'Unavailable calendar', on: false, tool: { name: 'Unavailable calendar', digest: '2'.repeat(64) } }],
    [{ id: calId, name: 'Unavailable calendar', on: true, tool: { name: 'Unavailable calendar', digest: pin } }]
  ]) {
    saved = false
    after = {
      ...after,
      rights: { ...after.rights, abilities: [{ ...after.rights.abilities[0], scope }] }
    }
    await expect(handlers['groups.rights.save']!(removal)).rejects.toMatchObject({ code: 'cannot_check' })
  }
  // A pinned calendar returned as on: false must also be rejected.
  saved = false
  snapshot.isolatedProfileId = 'isolated'
  snapshot.calendars = [{ id: calId, name: 'Work', tools: { free_busy: { name: 'Work', digest: pin } } }]
  after = {
    ...after, isolatedProfileId: snapshot.isolatedProfileId, calendars: snapshot.calendars,
    rights: { ...after.rights, abilities: [{ ...after.rights.abilities[0],
      scope: [{ id: calId, name: 'Unavailable calendar', on: false, tool: { name: 'Unavailable calendar', digest: pin } }] }] }
  }
  await expect(handlers['groups.rights.save']!({
    ...removal,
    abilities: [{ abilityId: 'free_busy', version: 1, to: [], scope: [calId], tools: [{ id: calId, digest: pin }] }]
  })).rejects.toMatchObject({ code: 'cannot_check' })
  expect(saved).toBe(true)
})

it('reads personal bot about text past the old 2,000-unit cap while keeping malformed and writer checks', async () => {
  const { snapshot, read } = fixture()
  for (const about of ['a'.repeat(2001), '😀'.repeat(1001)]) {
    snapshot.rights.about = about
    await expect(read()).resolves.toMatchObject({ about })
  }
  for (const about of ['a'.repeat(2001) + '\u0000', 'a'.repeat(2001) + '\ud800']) {
    snapshot.rights.about = about
    await expect(read()).rejects.toMatchObject({ code: 'cannot_check' })
  }
  const base = {
    ...target, expectedVersion: 2, rolesVersion: 3, opId: 'about-1', skills: [],
    abilities: [{ abilityId: 'answer', version: 1, to: [{ kind: 'everyone' as const }] }]
  }
  // Writer cap counts UTF-16 code units: 1,000 emoji = 2,000 units, 1,001 emoji = 2,002 units.
  expect(validPermissionInput('groups.rights.save', { ...base, about: '😀'.repeat(1000) })).toBe(true)
  expect(validPermissionInput('groups.rights.save', { ...base, about: 'a'.repeat(2001) })).toBe(false)
  expect(validPermissionInput('groups.rights.save', { ...base, about: '😀'.repeat(1001) })).toBe(false)
})

it('saves about past 2,000 units only while uncapped is true, blocks on downgrade, and preserves limit refusal', async () => {
  const { snapshot, controller } = fixture()
  const base = {
    ...target, expectedVersion: 2, rolesVersion: 3, opId: 'about-long', skills: [],
    privateAnswers: [{ kind: 'everyone' as const }],
    abilities: [{ abilityId: 'answer', version: 1, to: [{ kind: 'everyone' as const }] }]
  }
  const longAbout = 'a'.repeat(2001)
  let allow = true
  let saved = 0
  const handlers = createPersonalRightsHandlers({
    groupId: target.groupId, profileId: snapshot.profileId, lifetime: controller.signal,
    read: async () => structuredClone(snapshot),
    save: async () => {
      saved++
      throw new DomainRpcError('limit', 'too large')
    }
  }, () => allow)
  await expect(handlers['groups.rights.save']!({ ...base, about: longAbout })).rejects.toMatchObject({ code: 'limit' })
  expect(saved).toBe(1)

  allow = false
  await expect(handlers['groups.rights.save']!({ ...base, about: longAbout })).rejects.toMatchObject({ code: 'invalid_params' })
  expect(saved).toBe(1)
})
