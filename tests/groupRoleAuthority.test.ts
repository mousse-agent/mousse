import { expect, it } from 'vitest'
import { createRoleHandlers, type RoleRuntime } from '../src/mms/groups/runtime/roles'
import { DomainRpcError } from '../src/mms/protocol/domainRegistry'

const groupId = 'a'.repeat(32)
const botId = 'b'.repeat(32)
const roleId = 'c'.repeat(32)
const groupOwner = 'd'.repeat(32)
const role = { roleId, name: 'Design', memberIds: [groupOwner] }
const directory = { groupId, version: 7, roles: [role], canEdit: true }
const answer = { abilityId: 'answer', version: 1, to: [{ kind: 'role' as const, roleId }] }
const rights = {
  groupId, botId, groupOwner, version: 7, personal: false, canEdit: true, set: true,
  abilities: [{ ...answer, kind: 'answer' }]
}
const edit = { groupId, botId, opId: 'save', expectedVersion: 6, about: '', skills: [], abilities: [answer] }

it('keeps the directory readable but withholds editor results from a current member', async () => {
  const runtime = {
    groupId, roles: true, rights: true, still: () => true,
    call: async (method: string) => method.startsWith('groups.roles.') ? directory : rights,
    current: async () => ({ revision: '7', botIds: [botId], role: 'member' as const })
  }
  const handlers = createRoleHandlers(runtime)
  await expect(handlers['groups.roles.list']!({ groupId })).resolves.toMatchObject({ canEdit: false, roles: [role] })
  await expect(handlers['groups.rights.read']!({ groupId, botId })).rejects.toMatchObject({ code: 'cannot_check' })
  await expect(handlers['groups.rights.save']!(edit)).rejects.toMatchObject({ code: 'cannot_check' })
})

it('checks current authority after matching a lost editor receipt', async () => {
  for (const currentRole of ['owner', 'admin', 'member', undefined] as const) {
    let lost = true
    const handlers = createRoleHandlers({
      groupId, roles: true, rights: true, still: () => true,
      async call(method) {
        if (lost) {
          lost = false
          throw new DomainRpcError('uncertain', '')
        }
        if (method === 'groups.commands.status') return { opId: edit.opId, state: 'committed', result: rights }
        return rights
      },
      current: async () => ({ revision: '7', botIds: [botId], role: currentRole })
    })
    const result = handlers['groups.rights.save']!(edit)
    if (currentRole === 'owner' || currentRole === 'admin')
      await expect(result).resolves.toMatchObject({ abilities: [answer] })
    else await expect(result).rejects.toMatchObject({ code: 'cannot_check' })
  }
})

// A replacement can have the same revision and bot IDs as the original watch.
it('drops late role and holder reads when the binding ends during the final check', async () => {
  for (const kind of ['roles', 'rights']) {
    let live = true
    const runtime = {
      groupId, roles: true, rights: true, still: () => live,
      call: async () => kind === 'roles' ? directory : rights,
      current: async () => {
        live = false
        return { revision: '7', botIds: [botId], role: 'admin' as const }
      }
    }
    const handlers = createRoleHandlers(runtime)
    const result = kind === 'roles' ? handlers['groups.roles.list']!({ groupId })
      : handlers['groups.rights.read']!({ groupId, botId })
    await expect(result).rejects.toMatchObject({ code: 'cannot_check' })
  }
})

it('does not replay a lost save after its watch ends during status recovery', async () => {
  let live = true
  let writes = 0
  const call: RoleRuntime['call'] = async method => {
    if (method === 'groups.commands.status') {
      live = false
      return { opId: edit.opId, state: 'committed', result: rights }
    }
    if (++writes === 1) throw new DomainRpcError('uncertain', '')
    return rights
  }
  const runtime = { groupId, roles: true, rights: true, call, still: () => live,
    current: async () => ({ revision: '7', botIds: [botId], role: 'admin' as const }) }
  await expect(createRoleHandlers(runtime)['groups.rights.save']!(edit)).rejects.toMatchObject({ code: 'cannot_check' })
  expect(writes).toBe(1)
})

// The server tells every watch of a change, also that of the person who made it, mostly before it answers them.
it('confirms a save whose own event ended its binding, as the same operation under a new one', async () => {
  for (const lost of [false, true]) {
    let epoch = 0
    const sent: unknown[] = []
    const bound = (mine: number, currentRole: 'owner' | 'member' = 'owner'): RoleRuntime => ({
      groupId, roles: true, rights: true, still: () => mine === epoch,
      async call(method, input) {
        if (method.startsWith('groups.rights.')) sent.push(input)
        // The first two answers are each overtaken by an event: of the revision, and of the rights.
        if (sent.length < 3) epoch++
        if (lost && mine !== epoch) throw new DomainRpcError('unavailable', '')
        return rights
      },
      current: async () => ({ revision: '7', botIds: [botId], role: currentRole }),
      renew: async () => bound(epoch, currentRole)
    })
    await expect(createRoleHandlers(bound(0))['groups.rights.save']!(edit)).resolves.toMatchObject({ version: 7, abilities: [answer] })
    expect(sent).toHaveLength(3)
    expect(new Set(sent.map((input) => JSON.stringify(input))).size).toBe(1)
    epoch = 0
    sent.length = 0
    // The event was that they are no admin any more: the save stays, and shows them nobody.
    await expect(createRoleHandlers(bound(0, 'member'))['groups.rights.save']!(edit)).rejects.toMatchObject({ code: 'cannot_check' })
  }
})

it('does not go on without the watch it began on, with a read, or without end', async () => {
  const ended = (renew: RoleRuntime['renew']) => {
    let live = true, calls = 0
    const handlers = createRoleHandlers({
      groupId, roles: true, rights: true, still: () => live, renew,
      call: async () => (calls++, live = false, rights),
      current: async () => ({ revision: '7', botIds: [botId], role: 'owner' as const })
    })
    return { handlers, calls: () => calls }
  }
  const gone = ended(async () => undefined)
  await expect(gone.handlers['groups.rights.save']!(edit)).rejects.toMatchObject({ code: 'cannot_check' })
  expect(gone.calls()).toBe(1)
  let renewed = 0
  const read = ended(async () => (renewed++, undefined))
  await expect(read.handlers['groups.rights.read']!({ groupId, botId })).rejects.toMatchObject({ code: 'cannot_check' })
  expect(renewed).toBe(0)
  let again = 0
  const never: RoleRuntime = {
    groupId, roles: true, rights: true, still: () => false, renew: async () => (again++, never),
    call: async () => rights, current: async () => ({ revision: '7', botIds: [botId], role: 'owner' })
  }
  await expect(createRoleHandlers(never)['groups.rights.save']!(edit)).rejects.toMatchObject({ code: 'cannot_check' })
  expect(again).toBe(4)
})
