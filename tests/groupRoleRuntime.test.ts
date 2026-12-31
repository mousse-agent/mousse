import { expect, it } from 'vitest'
import { createRoleHandlers, type RoleRuntime } from '../src/mms/groups/runtime/roles'
import { DomainRpcError } from '../src/mms/protocol/domainRegistry'
import { stableStringify } from '../src/shared/workflows/canonical'

const groupId = 'a'.repeat(32)
const botId = 'b'.repeat(32)
const roleId = 'c'.repeat(32)
const groupOwner = 'd'.repeat(32)
const change = { groupId, expectedVersion: 6, opId: 'edit' }
const role = { roleId, name: 'Design', memberIds: [groupOwner] }
const roles = { groupId, version: 7, roles: [role], canEdit: true }
const answer = { abilityId: 'answer', version: 1, to: [{ kind: 'role' as const, roleId }] }
const save = { ...change, botId, about: '', skills: [], abilities: [answer] }
const rights = {
  groupId, botId, groupOwner, version: 7, personal: false, canEdit: true, set: true,
  abilities: [{ ...answer, kind: 'answer' }]
}
const runtime = (call: RoleRuntime['call'], options: Partial<RoleRuntime> = {}) =>
  createRoleHandlers({ groupId, roles: true, rights: true, call, still: () => true,
    current: async () => ({ role: 'admin', revision: '7', botIds: [botId] }), ...options })

it('exposes just the verified methods and returns a read-only roster after demotion', async () => {
  const handlers = runtime(async () => ({ ...roles, canEdit: false }), { methods: ['groups.roles.list'] })
  expect(Object.keys(handlers)).toEqual(['groups.roles.list'])
  await expect(handlers['groups.roles.list']!({ groupId })).resolves.toMatchObject({ canEdit: false, roles: [role] })
})

it('accepts an empty member projection and refuses to expose the full holder list after demotion', async () => {
  const read = (abilities: unknown[], set = true) =>
    runtime(async () => ({ ...rights, canEdit: false, set, abilities }))['groups.rights.read']!({ groupId, botId })
  await expect(read([])).resolves.toMatchObject({ abilities: [], set: true })
  await expect(read(rights.abilities)).rejects.toMatchObject({ code: 'cannot_check' })
  await expect(read([], false)).resolves.toMatchObject({ canEdit: false, set: false, abilities: [] })
  const usable = [{ ...rights.abilities[0], to: [] }]
  await expect(read(usable, false)).rejects.toMatchObject({ code: 'cannot_check' })
  await expect(read(usable)).resolves.toMatchObject({ abilities: [{ to: [] }] })
})

it('shows editors an empty selection for unset and explicitly empty grants, independent of Group revision', async () => {
  for (const set of [false, true]) {
    const handlers = runtime(async () => ({ ...rights, set, abilities: [{ ...rights.abilities[0], to: [] }] }), { roles: false })
    expect(handlers['groups.roles.save']).toBeUndefined()
    await expect(handlers['groups.rights.read']!({ groupId, botId })).resolves.toMatchObject({
      set, version: 7, about: '', skills: [], agreements: [],
      abilities: [{ version: 1, kind: 'answer', name: 'Answer questions', to: [] }]
    })
  }
})

it('refuses unsupported edits and other Groups before they reach the native writer', async () => {
  let writes = 0
  const handlers = runtime(async () => { writes++; return rights })
  for (const patch of [
    { groupId: roleId }, { about: 'new' }, { skills: ['extra'] }, { privateAnswers: [] },
    { abilities: [{ ...answer, alone: false }] }, { abilities: [{ ...answer, scope: [] }] },
    { abilities: [{ ...answer, version: 2 }] }, { abilities: [{ ...answer, to: [...answer.to, ...answer.to] }] }
  ]) await expect(handlers['groups.rights.save']!({ ...save, ...patch })).rejects.toBeInstanceOf(DomainRpcError)
  expect(writes).toBe(0)
})

it('rejects unconfirmed native state instead of presenting it as editable', async () => {
  for (const patch of [
    { botId: roleId }, { groupId: roleId }, { personal: true }, { set: undefined }, { groupOwner: '' },
    { version: '7' }, { version: 2 ** 53 }, { instructions: 'private' },
    { abilities: [{ ...rights.abilities[0], version: 2 }] },
    { abilities: [{ ...rights.abilities[0], to: [{ kind: 'role', roleId: '' }] }] }
  ]) await expect(runtime(async () => ({ ...rights, ...patch }))['groups.rights.read']!({ groupId, botId }))
    .rejects.toMatchObject({ code: 'cannot_check' })
  for (const list of [[role, role], [{ ...role, memberIds: [botId, botId] }], [{ ...role, name: '' }]])
    await expect(runtime(async () => ({ ...roles, roles: list }))['groups.roles.list']!({ groupId }))
      .rejects.toMatchObject({ code: 'cannot_check' })
})

it('withholds a result after revocation, removal, a revision change or a cancelled connection', async () => {
  for (const snapshot of [{ revision: '8', botIds: [botId] }, { revision: '7', botIds: [] }])
    await expect(runtime(async () => rights, { current: async () => ({ ...snapshot, role: 'admin' }) })['groups.rights.read']!({ groupId, botId }))
      .rejects.toMatchObject({ code: 'stale_revision' })
  const revoked = runtime(async () => roles, { current: async () => { throw new DomainRpcError('access_denied', '') } })
  await expect(revoked['groups.roles.save']!({ ...change, ...role })).rejects.toMatchObject({ code: 'cannot_check' })
  const controller = new AbortController()
  const closing = runtime(async () => { controller.abort(); return roles })
  await expect(closing['groups.roles.list']!({ groupId }, controller.signal)).rejects.toMatchObject({ code: 'unavailable' })
})

it('returns the current list after a committed creation races another change, without writing twice', async () => {
  const calls: string[] = []
  const latest = { ...roles, version: 8, roles: [{ ...role, name: 'Renamed' }] }
  const handlers = runtime(async method => {
    calls.push(method)
    return method === 'groups.roles.save' ? roles : latest
  }, { current: async () => ({ role: 'admin', revision: '8', botIds: [] }) })
  await expect(handlers['groups.roles.save']!({ ...change, name: role.name, memberIds: role.memberIds }))
    .resolves.toEqual(latest)
  expect(calls).toEqual(['groups.roles.save', 'groups.roles.list'])
})

it('discards the editor receipt when demotion overtakes a committed rights save', async () => {
  const handlers = runtime(async method => method === 'groups.rights.save' ? rights : {
    ...rights, version: 8, canEdit: false, abilities: []
  }, { current: async () => ({ role: 'member', revision: '8', botIds: [botId] }) })
  await expect(handlers['groups.rights.save']!(save)).resolves.toMatchObject({
    version: 8, canEdit: false, abilities: []
  })
})

it('keeps the original operation pending when the fresh projection is stale or missing', async () => {
  const calls: string[] = []
  const handlers = runtime(async method => {
    calls.push(method)
    return rights
  }, { current: async () => ({ role: 'admin', revision: '8', botIds: [botId] }) })
  await expect(handlers['groups.rights.save']!(save)).rejects.toMatchObject({ code: 'cannot_check' })
  expect(calls).toEqual(['groups.rights.save', 'groups.rights.read'])
  let revision = 8
  const rollback = runtime(async () => roles, {
    current: async () => ({ role: 'admin', revision: String(revision--), botIds: [] })
  })
  await expect(rollback['groups.roles.remove']!({ ...change, roleId })).rejects.toMatchObject({ code: 'cannot_check' })
  const noRead = runtime(async () => roles, {
    methods: ['groups.roles.remove'], current: async () => ({ role: 'admin', revision: '8', botIds: [] })
  })
  await expect(noRead['groups.roles.remove']!({ ...change, roleId })).rejects.toMatchObject({ code: 'cannot_check' })
})

it('matches a lost commit against the original edit even if the caller mutates it or reuses its ID', async () => {
  const committed = { groupId, botId, opId: change.opId, expectedVersion: 6, abilities: [answer] }
  for (const same of [true, false]) {
    let phase = 'lost'
    const handlers = runtime(async (method, params) => {
      if (phase === 'lost') {
        phase = 'unknown'
        throw new DomainRpcError('uncertain', '')
      }
      if (method === 'groups.commands.status' && params.groupId === groupId && params.opId === change.opId) {
        phase = 'found'
        return { opId: change.opId, state: 'committed', result: rights }
      }
      if (phase !== 'found' || method !== 'groups.rights.save') throw new Error('blind retry')
      if (!same || stableStringify(params) !== stableStringify(committed)) throw new DomainRpcError('id_conflict', '')
      return rights
    })
    const input = structuredClone(save)
    const result = handlers['groups.rights.save']!(input)
    input.abilities[0].to.length = 0
    if (same) await expect(result).resolves.toMatchObject({ abilities: [answer] })
    else await expect(result).rejects.toMatchObject({ code: 'id_conflict' })
  }
})

it('never repeats a refused removal or a write with an unconfirmed receipt', async () => {
  for (const code of ['access_denied', 'stale_revision', 'uncertain']) {
    let attempts = 0
    const handlers = runtime(async (method) => {
      if (method === 'groups.commands.status') return { opId: 'another', state: 'committed', result: roles }
      attempts++
      throw new DomainRpcError(code, '')
    })
    await expect(handlers['groups.roles.remove']!({ ...change, roleId })).rejects.toMatchObject({ code })
    expect(attempts).toBe(1)
  }
})
