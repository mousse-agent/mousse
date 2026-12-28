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
