import { expect, it } from 'vitest'
import { GroupPersonalBots, personalBotStore } from '../../../src/mms/groups/abilities/personal'
import { digest } from '../../../src/mms/groups/abilities/inputs'
import { nativePersonal, type NativePersonalSession } from '../../../src/mms/groups/runtime/nativePersonal'
import { personalManagement, type PersonalManagementPort } from '../../../src/mms/groups/runtime/personalManagement'
import { DomainRpcError } from '../../../src/mms/protocol/domainRegistry'

const groupId = 'a'.repeat(32)
const memberId = 'b'.repeat(32)
const botId = 'c'.repeat(32)
const channelId = 'd'.repeat(32)
const role = 'e'.repeat(32)
const joinId = 'f'.repeat(64)
const nativeId = '1'.repeat(64)
const input = {
  groupId, channelId, mousseBotId: 'mine', opId: 'join', about: 'Public', skills: ['help'],
  abilities: [{ abilityId: 'answer', version: 1, to: [{ kind: 'role' as const, roleId: role }] }]
}

function fixture() {
  const controller = new AbortController()
  const roster = {
    current: true, groupId, rolesVersion: 3, snapshotId: nativeId, owner: memberId, groupOwner: memberId,
    members: [{ memberId, stay: memberId }], roles: [{ id: role, joins: [{ role, stay: memberId, joinId }] }], joined: []
  }
  const skills = [{ id: 'help', name: 'Help', text: 'Use UTC' }]
  const writes: unknown[] = []
  const session: NativePersonalSession = {
    groupId, memberId, stay: memberId, profileId: 'p', lifetime: controller.signal,
    methods: ['groups.personal.list', 'groups.personal.add'], current: () => true,
    async choices() { return { skills, calendars: [], enabled: ['answer'] } },
    async lookup() { return { state: 'absent' } },
    async call(method, params) {
      if (method === 'groups.personal.list') return roster
      if (method !== 'groups.personal.add') throw Error('unsupported')
      writes.push(params)
      return { botId }
    }
  }
  function open() {
    const stream = nativePersonal(session)
    return new GroupPersonalBots(personalBotStore({ list: () => ({ bots: [{
      id: 'mine', name: 'Scout', description: 'private', look: { colour: 'teal', accessory: 'glasses' }
    }] }) }, stream))
  }
  const service = open()
  const choice = async () => ({ ...input, snapshotId: (await service.list({ groupId })).snapshotId })
  return { session, controller, roster, skills, writes, service, choice, open }
}

it('uses the native roster identity for commit and the complete desktop choice for consent', async () => {
  const f = fixture()
  const choice = await f.choice()
  expect(choice.snapshotId).not.toBe(nativeId)
  await expect(Promise.all([f.service.add(choice), f.service.add(choice)])).resolves.toEqual([{ botId }, { botId }])
  expect(f.writes).toEqual([{
    groupId, channelId, mousseBotId: 'mine', opId: 'join', digest: digest(choice), rolesVersion: 3, snapshotId: nativeId,
    admission: {
      owner: memberId, name: 'Scout', about: 'Public', skills: [{ id: 'help', text: 'Use UTC' }],
      grants: [{ ability: 'answer', abilityVersion: 1, groupOwner: memberId, scope: [], to: [{ role }],
        agreed: [{ role, stay: memberId, joinId }], alone: false }]
    }
  }])
})

it('does not rebuild a pending or committed operation after losing the reply and reopening', async () => {
  const f = fixture()
  const choice = await f.choice()
  const call = f.session.call
  f.session.call = async (...args) => {
    const result = await call(...args)
    if (args[0] === 'groups.personal.add') throw Error('sensitive native detail')
    return result
  }
  await expect(f.service.add(choice)).rejects.toMatchObject({ code: 'cannot_check' })
  f.session.choices = async () => { throw Error('offline') }
  let pending = true
  f.session.lookup = async key => {
    if (key.groupId !== groupId || key.opId !== choice.opId || key.digest !== digest(choice)) return { state: 'conflict' }
    return pending ? { state: 'pending' } : { state: 'committed', botId }
  }
  const retry = f.open()
  await expect(retry.add(choice)).rejects.toMatchObject({ code: 'cannot_check' })
  pending = false
  await expect(retry.add(choice)).resolves.toEqual({ botId })
  await expect(retry.add({ ...choice, about: 'different' })).rejects.toMatchObject({ code: 'id_conflict' })
  expect(f.writes).toHaveLength(1)
})

it('keeps a committed add unresolved until the journal and current ownership both agree', async () => {
  const f = fixture()
  const { session, writes } = f
  const proof = { current: true, profileId: 'p', groupId, memberId, stay: memberId, botId, kind: 'personal' } as const
  const port: PersonalManagementPort = {
    ...session, stream: nativePersonal(session),
    chat: { list: () => ({ bots: [{ id: 'mine', name: 'Scout', look: { colour: 'teal', accessory: 'glasses' } }] }) },
    classify: async () => ({ ...proof, ownerStay: 'previous' }),
    read: async () => { throw Error('unexpected read') },
    save: async () => { throw Error('unexpected save') }
  }
  const handlers = personalManagement('p', groupId, port, {})
  const list = await handlers['groups.personal.list']!({ groupId })
  const choice = { ...input, snapshotId: list.snapshotId }
  const add = handlers['groups.personal.add']!
  await expect(add(choice)).rejects.toMatchObject({ code: 'cannot_check' })
  expect(writes).toHaveLength(1)

  session.lookup = async key => key.opId === choice.opId && key.digest === digest(choice)
    ? { state: 'committed', botId } : { state: 'conflict' }
  session.choices = async () => { throw Error('must not rebuild') }
  port.classify = async () => { throw new DomainRpcError('access_denied', botId) }
  await expect(add(choice)).rejects.toMatchObject({ code: 'cannot_check', message: 'Bot permissions could not be confirmed.' })
  port.classify = async () => ({ ...proof, ownerStay: memberId })
  await expect(add({ ...choice, about: 'changed' })).rejects.toMatchObject({ code: 'id_conflict' })
  await expect(add(choice)).resolves.toEqual({ botId })
  port.classify = async () => { port.methods = []; return { ...proof, ownerStay: memberId } }
  await expect(add(choice)).rejects.toMatchObject({ code: 'cannot_check' })
  port.methods = session.methods
  port.classify = async () => { f.controller.abort(); return { ...proof, ownerStay: memberId } }
  await expect(add(choice)).rejects.toMatchObject({ code: 'cannot_check' })
  expect(writes).toHaveLength(1)
})

it('requires new consent if only the verified native snapshot changes', async () => {
  const f = fixture()
  const choice = await f.choice()
  f.roster.snapshotId = '9'.repeat(64)
  await expect(f.service.add(choice)).rejects.toMatchObject({ code: 'stale_revision' })
  expect(f.writes).toEqual([])
  const reviewed = await f.choice()
  await expect(f.service.add({ ...reviewed, opId: 'fresh' })).resolves.toEqual({ botId })
  expect(f.writes).toMatchObject([{ snapshotId: f.roster.snapshotId }])
})

it('requires renewed consent for changed skill text or a new role join at the same version', async () => {
  const f = fixture()
  const first = await f.choice()
  f.skills[0].text = 'Changed'
  await expect(f.service.add(first)).rejects.toMatchObject({ code: 'stale_revision' })
  const second = await f.choice()
  f.roster.roles[0].joins[0].joinId = '2'.repeat(64)
  await expect(f.service.add(second)).rejects.toMatchObject({ code: 'stale_revision' })
  expect(f.writes).toEqual([])
})

it('requires fresh join evidence for an ordinary bot owner after recovery without editor reads', async () => {
  const f = fixture()
  const chief = '9'.repeat(32)
  f.roster.groupOwner = chief
  f.roster.members.push({ memberId: chief, stay: chief })
  const join = f.roster.roles[0].joins[0]
  const first = await f.choice()
  const reopened = f.open()
  join.joinId = ''
  await expect(reopened.list({ groupId })).rejects.toMatchObject({ code: 'cannot_check' })
  await expect(reopened.add(first)).rejects.toMatchObject({ code: 'cannot_check' })
  join.joinId = '3'.repeat(64)
  await expect(reopened.add(first)).rejects.toMatchObject({ code: 'stale_revision' })
  expect(f.writes).toEqual([])

  const fresh = await reopened.list({ groupId })
  expect(fresh.snapshotId).not.toBe(first.snapshotId)
  await expect(reopened.add({ ...input, opId: 'fresh', snapshotId: fresh.snapshotId })).resolves.toEqual({ botId })
  expect(f.writes).toMatchObject([{ admission: { owner: memberId, grants: [
    { groupOwner: chief, agreed: [{ role, stay: memberId, joinId: '3'.repeat(64) }] }
  ] } }])
})

it('rejects foreign, stale, partial and ambiguous roster snapshots', async () => {
  const f = fixture()
  for (const patch of [
    { groupId: botId }, { owner: botId }, { current: false }, { partial: true }, { snapshotId: memberId },
    { rolesVersion: Number.MAX_SAFE_INTEGER + 1 }, { members: [...f.roster.members, ...f.roster.members] },
    { roles: [{ id: role, joins: [{ role, stay: botId, joinId }] }] }
  ]) {
    f.session.call = async () => ({ ...f.roster, ...patch })
    await expect(f.choice()).rejects.toMatchObject({ code: 'cannot_check' })
  }
})

it('rejects results that arrive after profile replacement, membership loss or revocation', async () => {
  const f = fixture()
  const choice = await f.choice()
  const original = f.session.call
  f.session.call = async (...args) => {
    const value = await original(...args)
    f.session.profileId = 'other'
    return value
  }
  await expect(f.choice()).rejects.toMatchObject({ code: 'cannot_check' })
  f.session.profileId = 'p'
  f.session.lookup = async () => {
    f.session.stay = botId
    return { state: 'committed', botId }
  }
  await expect(f.service.add(choice)).rejects.toMatchObject({ code: 'cannot_check' })
  f.session.stay = memberId
  f.session.lookup = async () => ({ state: 'absent' })
  f.session.call = async (...args) => {
    const result = await original(...args)
    if (args[0] === 'groups.personal.add') f.controller.abort()
    return result
  }
  await expect(f.service.add(choice)).rejects.toMatchObject({ code: 'cannot_check' })
})

it('accepts exact channel placement shapes on add and rejects contradictory ones', async () => {
  for (const reply of [
    { botId },
    { botId, placed: true },
    { botId, placed: false, placement: 'pending' },
    { botId, placed: false, placement: 'refused' }
  ]) {
    const f = fixture()
    const choice = await f.choice()
    const original = f.session.call
    f.session.call = async (method, params, signal) =>
      method === 'groups.personal.add' ? reply : original(method, params, signal)
    await expect(f.service.add(choice)).resolves.toEqual(reply)
  }
  for (const bad of [
    { botId, placed: false },
    { botId, placed: true, placement: 'pending' },
    { botId, placed: true, placement: 'refused' },
    { botId, placement: 'pending' },
    { botId, placed: false, placement: 'other' },
    { botId, placed: 'yes' },
    { botId, placed: true, extra: 1 }
  ]) {
    const f = fixture()
    const choice = await f.choice()
    const original = f.session.call
    f.session.call = async (method, params, signal) =>
      method === 'groups.personal.add' ? bad : original(method, params, signal)
    await expect(f.service.add(choice)).rejects.toMatchObject({ code: 'cannot_check' })
  }
})

it('recovers a lost add reply from committed status carrying placed false and rejects contradictory status', async () => {
  const f = fixture()
  const choice = await f.choice()
  const original = f.session.call
  f.session.call = async (...args) => {
    const value = await original(...args)
    if (args[0] === 'groups.personal.add') throw Error('lost reply')
    return value
  }
  await expect(f.service.add(choice)).rejects.toMatchObject({ code: 'cannot_check' })
  f.session.choices = async () => { throw Error('must not rebuild') }
  const retry = f.open()
  f.session.lookup = async () => ({ state: 'committed', botId, placed: false, placement: 'pending' })
  await expect(retry.add(choice)).resolves.toEqual({ botId, placed: false, placement: 'pending' })
  f.session.lookup = async () => ({ state: 'committed', botId, placed: false, placement: 'refused' })
  await expect(retry.add(choice)).resolves.toEqual({ botId, placed: false, placement: 'refused' })
  f.session.lookup = async () => ({ state: 'committed', botId, placed: true })
  await expect(retry.add(choice)).resolves.toEqual({ botId, placed: true })
  f.session.lookup = async () => ({ state: 'committed', botId })
  await expect(retry.add(choice)).resolves.toEqual({ botId })
  for (const bad of [
    { state: 'committed', botId, placed: false },
    { state: 'committed', botId, placed: true, placement: 'pending' },
    { state: 'committed', botId, placement: 'refused' }
  ]) {
    f.session.lookup = async () => bad as never
    await expect(retry.add(choice)).rejects.toMatchObject({ code: 'cannot_check' })
  }
  expect(f.writes).toHaveLength(1)
})
