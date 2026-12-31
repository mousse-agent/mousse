import { expect, it, vi } from 'vitest'
import { newId, type NodeId } from '../../../src/shared/net'
import { phoneRequest } from '../../../src/mms/groups/runtime/phoneRequests'
import { PhoneReviews } from '../../../src/mms/groups/runtime/phoneReviews'
import type { PersonalCatalogue } from '../../../src/mms/groups/abilities/personal'

const groupId = '1'.repeat(32), memberId = '2'.repeat(32), chief = '3'.repeat(32)
/** All that the phone names the Group by. `groupId` is this computer's own, and stays here. */
const target = { memberId }

function fixture() {
  const node = newId('node') as NodeId
  const reviews = new PhoneReviews()
  const live = new AbortController()
  const skill = { id: 'help', name: 'Help', version: '1', text: 'Local instructions' }
  const snapshot: PersonalCatalogue = {
    current: true, nativeSnapshotId: '4'.repeat(64), groupId, owner: memberId, groupOwner: chief,
    members: [{ memberId, stay: memberId }, { memberId: chief, stay: chief }], roles: [], rolesVersion: 2,
    bots: [{ mousseBotId: 'mine', joined: false, name: 'Pip' }], enabled: ['answer'], skills: [skill], calendars: []
  }
  const connection = {
    caller: { node, starter: node, user: 'user', fullControl: true }, agent: false, lifetime: live.signal,
    evidence: () => ({ groupId, memberId, node, user: 'user', kind: 'phone', device: 'device', computer: 'laptop',
      profileId: 'p', login: 'l', stay: memberId, signer: 's', pairing: 'pair', period: '5'.repeat(32) }),
    phone: 'My phone', catalogue: vi.fn(async () => snapshot),
    directory: async () => ({ groupId, version: 2, canEdit: false, roles: [] }),
    call: vi.fn(async (method: string) => {
      if (method.endsWith('.pending')) return { pending: [] }
      if (method.endsWith('.reserve')) return { state: 'confirm_on_computer', expires: Date.now() + 600000 }
      if (method.endsWith('.status')) return { state: 'adding' }
      throw Error('unexpected method')
    }),
    confirm: vi.fn().mockResolvedValue({ state: 'added', botId: '7'.repeat(32) })
  }
  const run = (op: string, input: unknown) => phoneRequest(reviews, connection, 'groups.phone.personal.' + op, input)
  async function choice() {
    const result = await run('list', target)
    if (!('snapshotId' in result)) throw Error('missing choices')
    for (const own of [skill.text, groupId]) expect(JSON.stringify(result)).not.toContain(own)
    expect(result.memberId).toBe(memberId)
    expect(result.pending).toEqual([])
    return { ...target, snapshotId: result.snapshotId, channelId: '6'.repeat(32), mousseBotId: 'mine',
      opId: 'one', skills: ['help'], about: 'Public', abilities: [] }
  }
  return { reviews, connection, live, run, choice, skill }
}

it('queues only, keeps skill text on the computer and reads status without reloading choices', async () => {
  const { reviews, connection, run, choice, skill } = fixture()
  expect(await run('add', await choice())).toEqual({ state: 'confirm_on_computer' })
  expect(await run('status', { ...target, opId: 'one' })).toEqual({ state: 'adding' })
  expect(connection.catalogue).toHaveBeenCalledTimes(2)
  expect(connection.confirm).not.toHaveBeenCalled()
  const { requests } = await reviews.handlers['groups.phone.review.list']({})
  expect(requests).toMatchObject([{ phone: 'My phone', skills: [skill], botName: 'Pip', groupId, input: { groupId } }])
  // What was kept of a request before this one had the same ID, so it is still found.
  for (const [, kept] of connection.call.mock.calls) expect(kept).toMatchObject({ groupId })
  const { reviewId, digest } = requests[0]!
  await reviews.handlers['groups.phone.review.confirm']({ groupId, reviewId, digest })
  expect(connection.confirm).toHaveBeenCalledTimes(1)
})

it('withholds another membership and refuses changed skills before reserving', async () => {
  const { connection, run, choice, skill } = fixture()
  await expect(run('status', { memberId: chief, opId: 'one' })).rejects.toMatchObject({ code: 'not_available' })
  expect(connection.call).not.toHaveBeenCalled()
  const add = await choice()
  skill.version = '2'
  await expect(run('add', add)).rejects.toMatchObject({ code: 'stale_revision' })
  expect(connection.call.mock.calls.map(([method]) => method)).toEqual(['groups.personal.phone.pending'])
})

it('drops a late list after a lost watch and never opens a review for an agent', async () => {
  const { connection, live, run } = fixture()
  connection.agent = true
  await expect(run('list', target)).rejects.toMatchObject({ code: 'not_available' })
  expect(connection.call).not.toHaveBeenCalled()
  connection.agent = false
  const result = run('list', target)
  live.abort()
  await expect(result).rejects.toMatchObject({ code: 'not_available' })
})
