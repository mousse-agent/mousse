import { expect, it } from 'vitest'
import { GroupRights, type RightsState } from '../../../src/mms/groups/permissions/rights'

// Inputs: active stay, departed and returned, admin and demoted, concurrent edit, lost receipt, unavailable proof.
const state = (): RightsState => ({
  groupId: 'g', version: 4, head: 'h4', current: true, myStay: 'a',
  members: [{ memberId: 'ana', stay: 'a', role: 'owner' }, { memberId: 'kim', stay: 'k2', role: 'member' }],
  roles: [{ roleId: 'design', name: 'Design', stays: ['k1'] }],
  bots: [{ botId: 'b', about: '', to: [{ person: 'kim', stay: 'k1' }], abilityVersion: 1 }]
})
const change = { groupId: 'g', expectedVersion: 4, opId: 'op', roleId: 'design', name: 'Design', memberIds: ['kim'] }

it('shows a member only usable abilities without disclosing other holders', async () => {
  const current = state()
  current.myStay = 'k2'
  const unexpected = async (): Promise<never> => { throw Error('unexpected operation') }
  const { methods } = new GroupRights({ read: async () => current, append: unexpected, question: unexpected, publish: unexpected })
  const read = () => methods['groups.rights.read']({ groupId: 'g', botId: 'b' })
  await expect(read()).resolves.toMatchObject({ canEdit: false, abilities: [] })
  current.bots[0].to = [{ role: 'design' }]
  current.roles[0].stays.push('k2')
  await expect(read()).resolves.toMatchObject({ abilities: [{ abilityId: 'answer', to: [] }] })
  current.roles[0].stays.pop()
  await expect(read()).resolves.toMatchObject({ abilities: [] })
  current.myStay = 'a'
  await expect(read()).resolves.toMatchObject({ canEdit: true, abilities: [{ to: [{ roleId: 'design' }] }] })
})

it('binds the new grant to the present stay and recovers a lost save without restoring a departed member', async () => {
  const current = state()
  let writes = 0
  const { methods } = new GroupRights({
    read: async () => structuredClone(current),
    append: async ({ entry, digest }) => {
      writes++
      if (entry.kind !== 'role') throw Error()
      current.roles = [entry.role]
      current.version++
      current.head = 'h5'
      current.receipt = digest
      throw Error('lost')
    },
    question: async () => { throw Error() },
    publish: async () => { throw Error() }
  })
  const roles = () => methods['groups.roles.list']({ groupId: 'g' })
  expect((await roles()).roles[0].memberIds).toEqual([])
  expect((await methods['groups.rights.read']({ groupId: 'g', botId: 'b' })).abilities[0].to).toEqual([])
  await expect(methods['groups.roles.save'](change)).rejects.toThrow('lost')
  const recovered = await methods['groups.roles.save']({ ...change, memberIds: ['kim'] })
  expect(recovered.roles[0].memberIds).toEqual(['kim'])
  await expect(methods['groups.roles.save']({ ...change, memberIds: [] })).rejects.toMatchObject({ code: 'id_conflict' })
  expect(writes).toBe(1)
})

it.each(['stale_revision', 'access_denied', 'cannot_check', 'not_available'])('will not sign a change on %s', async code => {
  const current = state()
  if (code === 'stale_revision') current.version++
  if (code === 'access_denied') current.myStay = 'k2'
  if (code === 'cannot_check') current.current = false
  const { methods } = new GroupRights({
    read: async () => current,
    append: async () => { throw Error('signed') },
    question: async () => { throw Error() },
    publish: async () => { throw Error() }
  })
  await expect(methods['groups.rights.save']({
    groupId: 'g', opId: 'op', expectedVersion: 4, botId: 'b', about: '', skills: [],
    abilities: [{ abilityId: 'answer', version: code === 'not_available' ? 2 : 1, to: [{ kind: 'everyone' }] }]
  })).rejects.toMatchObject({ code })
})
