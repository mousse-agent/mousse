import { expect, it, vi } from 'vitest'
import {
  receiptHandlers,
  type ReceiptAccess,
  type ReceiptStore,
  type VerifiedOwnerReceipt
} from '../../../../src/mms/groups/receipts'
import { DomainHandlerRegistry, DomainRpcError } from '../../../../src/mms/protocol/domainRegistry'
import { GroupService } from '../../../../src/mms/groups/GroupService'
import { LargeReplies } from '../../../../src/mms/groups/largeReplies'
import { registerPermissions } from '../../../../src/mms/groups/registerPermissions'
import { CHAT_CAPABILITY } from '../../../../src/shared/chats'
import { ownerSource, type OwnerRuntime } from '../../../../src/mms/groups/runtime/owner'

const hex = (n: number) => n.toString(16).padStart(32, '0')
const groupId = hex(1)
const botId = hex(2)
const askerId = hex(3)
const place = hex(4)
const query = { groupId, botId }
const now = 1_800_000_000_000
const day = 86_400_000

function entry(position: number, fields: Partial<VerifiedOwnerReceipt> = {}): VerifiedOwnerReceipt {
  return {
    id: 'private-record-' + position, at: now - 100 + position, position,
    botId, botOwner: 'sam', groupOwner: 'ana', place, readers: ['ana', 'sam', 'pat'],
    visibility: 'conversation', askerId,
    receipt: {
      group: groupId, requestId: 'private-request', step: 'private-step', asker: 'pat',
      botIds: [botId], audienceVersion: 4, rightsVersion: 'older', sourceVersion: 'private-source',
      ability: 'free_busy', result: 'read'
    },
    ...fields
  }
}

function setup(viewer = 'sam', rows = [entry(1)]) {
  const access: ReceiptAccess = {
    profileId: 'profile', viewer, epoch: 'access-1', groupOwnerSince: 1, botOwnerSince: 1,
    state: {
      current: true, now, group: groupId, groupOwner: 'ana', rightsVersion: 'r1', sourceVersion: 's1',
      members: ['ana', 'sam', 'pat', 'kim'].map((stay, i) => ({ stay, memberId: hex(i + 1) })),
      places: [{ id: place, kind: 'private', members: ['pat'], bots: [botId], version: 5 }],
      bots: [{ id: botId, owner: 'sam', operators: ['sam'], paused: false }],
      roles: [], abilities: [], rights: []
    }
  }
  const records = vi.fn<ReceiptStore['records']>(async () => rows)
  const current = vi.fn<ReceiptStore['current']>(async () => access)
  const store = { current, records }
  const list = receiptHandlers('profile', store)['groups.receipts.list']
  return { access, rows, current, records, store, list }
}

it('keeps owner wakes generic and drops receipts when access ends during fetch', async () => {
  const { access, rows } = setup()
  const controller = new AbortController()
  let revoke = false
  let wake!: Parameters<OwnerRuntime['subscribe']>[1]
  const runtime = ownerSource({
    subscribe: (_, notify) => { wake = notify; return () => {} },
    isolatedDraft: async () => 'not_found',
    verify: async (profileId, groupId) => ({
      profileId, groupId, ownerId: 'sam', lifetime: controller.signal, epoch: 'login', now: () => now,
      async call(method) {
        if (method === 'groups.owner.access') return access
        if (method !== 'groups.owner.receipts') throw new Error('unexpected endpoint')
        if (revoke) controller.abort()
        return rows
      }
    })
  })
  const event = new Promise(resolve => runtime.subscribe('profile', resolve))
  wake({ groupId, reason: 'permissions', what: 'approvals', conversationId: 'hidden' })
  expect(await event).toEqual({ groupId, reason: 'permissions', what: 'approvals' })
  const list = (await runtime.resolve('profile', groupId))['groups.receipts.list']!
  expect((await list(query)).receipts).toHaveLength(1)
  revoke = true
  await expect(list(query)).rejects.toMatchObject({ code: 'cannot_check' })
})

it('returns the minimized page through local dispatch and drops it when the window changes profile', async () => {
  const { store, records } = setup()
  const domains = new DomainHandlerRegistry()
  const service = new GroupService('profile', '', vi.fn(), () => undefined, () => true, () => true)
  const method = 'groups.receipts.list'
  registerPermissions(domains, async () => service, new LargeReplies(), {
    methods: [method],
    async available() { return [method] },
    async resolve(profile, group) { return group === groupId ? receiptHandlers(profile, store) : {} },
    subscribe: () => () => {}
  })
  const binding = { profileId: 'profile', epoch: 1 }
  const dispatch = (clientType: 'gui' | 'cli') => domains.dispatch({
    get mms(): never { throw new Error('The test must not access a live profile') },
    globalSequence: () => 1,
    connection: { id: 'window', clientType, binding, capabilities: new Set([CHAT_CAPABILITY]) }
  }, method, query)
  await expect(dispatch('cli')).rejects.toMatchObject({ code: 'access_denied' })
  expect(records).not.toHaveBeenCalled()
  await expect(dispatch('gui')).resolves.toMatchObject({ receipts: [{ askerId, result: 'read' }] })
  records.mockImplementationOnce(async () => {
    binding.epoch++
    return [entry(1)]
  })
  await expect(dispatch('gui')).rejects.toMatchObject({ code: 'unavailable' })
})

it('projects only the display fields, preserving the bot chain without passing through private identifiers', async () => {
  const row = entry(8)
  row.receipt.botIds = [hex(5), botId]
  Object.assign(row, { draft: 'private words', preview: 'hidden preview' })
  Object.assign(row.receipt, { title: 'secret', input: { text: 'secret' } })
  const { list } = setup('sam', [row])
  const result = await list(query)
  expect(result).toEqual({ receipts: [{
    id: expect.stringMatching(/^[a-f0-9]{32}$/), at: now - 92, askerId, botIds: [hex(5), botId],
    ability: 'free_busy', result: 'read'
  }] })
  result.receipts[0].botIds.pop()
  expect(row.receipt.botIds).toEqual([hex(5), botId])
  expect((await list(query)).receipts[0].id).toBe(result.receipts[0].id)
})

it('refuses another reader before opening the stream, even an admin or an operator', async () => {
  const { access, list, records } = setup('kim')
  access.state.members[3].admin = true
  access.state.bots[0].operators = ['kim']
  await expect(list(query)).rejects.toMatchObject({ code: 'not_available' })
  expect(records).not.toHaveBeenCalled()
})

it('requires both original and current conversation access and checks each ownership tenure', async () => {
  const rows = [entry(5), entry(4, { readers: ['pat'] }), entry(3, { place: hex(9) }), entry(2), entry(1)]
  const { access, list } = setup('ana', rows)
  access.groupOwnerSince = 3
  expect((await list(query)).receipts.map(r => r.at)).toEqual([now - 95])
  access.viewer = 'sam'
  access.botOwnerSince = 2
  expect((await list(query)).receipts.map(r => r.at)).toEqual([now - 95, now - 98])
  access.state.places[0].bots = []
  expect(await list(query)).toEqual({ receipts: [] })
})

it('keeps drafts and rejected proposals with the bot owner and distinguishes approved publication', async () => {
  const rows = [entry(3, { visibility: 'owner_only' }), entry(2), entry(1)]
  for (const row of rows) row.receipt.ability = 'private_answers'
  rows[0].receipt.result = 'refused'
  rows[2].receipt.result = 'sent_with_ok'
  const { list, access } = setup('ana', rows)
  expect((await list(query)).receipts.map(r => r.result)).toEqual(['sent_with_ok'])
  access.viewer = 'sam'
  expect((await list(query)).receipts.map(r => r.result)).toEqual(['refused', 'read', 'sent_with_ok'])
})

it('shows receipts with more than 3 bots and 256 readers while dropping malformed entries', async () => {
  const fourBots = [botId, hex(10), hex(11), hex(12)]
  const threeHundredBots = [botId, ...Array.from({ length: 299 }, (_, i) => hex(100 + i))]
  const threeHundredReaders = ['ana', 'sam', 'pat', ...Array.from({ length: 297 }, (_, i) => 'reader-' + i)]
  const rows = [
    entry(6),
    entry(5, { receipt: { ...entry(5).receipt, botIds: fourBots } }),
    entry(4, { readers: threeHundredReaders, receipt: { ...entry(4).receipt, botIds: threeHundredBots } }),
    entry(3, { receipt: { ...entry(3).receipt, botIds: [...fourBots, botId] } }),
    entry(2, { receipt: { ...entry(2).receipt, botIds: [...fourBots, 'not-an-id'] } }),
    entry(1, { receipt: { ...entry(1).receipt, botIds: [hex(10), hex(11), hex(12), hex(13)] } })
  ]
  const { list } = setup('sam', rows)
  const result = await list(query)
  expect(result.receipts.map(r => r.at)).toEqual([now - 94, now - 95, now - 96])
  expect(result.receipts.map(r => r.botIds.length)).toEqual([1, 4, 300])
  expect(result.receipts[2].botIds).toEqual(threeHundredBots)
})

it('omits expired and future entries, malformed fields and unrelated signed records', async () => {
  const rows = Array.from({ length: 10 }, (_, i) => entry(10 - i))
  rows[0].at = now + 1
  rows[1].at = now - 90 * day
  rows[2].receipt.group = hex(7)
  rows[3].botId = hex(6)
  rows[4].receipt.botIds = [hex(9)]
  rows[5].receipt.ability = 'secret meeting'
  rows[6].receipt.audienceVersion = 10
  rows[7].receipt.botIds = [botId, botId]
  rows[8].askerId = 'private notes'
  rows[9].at = now - 90 * day + 1
  const { list } = setup('sam', rows)
  expect((await list(query)).receipts.map(r => r.at)).toEqual([now - 90 * day + 1])
})

it('holds on unconfirmed state, lost replies, stale snapshots and clock rollback, then recovers', async () => {
  const { access, list, current, records } = setup()
  access.state.current = false
  await expect(list(query)).rejects.toMatchObject({ code: 'cannot_check' })
  expect(records).not.toHaveBeenCalled()
  access.state.current = true
  records.mockRejectedValueOnce(new DomainRpcError('internal', 'secret error'))
  await expect(list(query)).rejects.toMatchObject({ code: 'cannot_check', message: 'Cannot check who may read this.' })
  records.mockImplementationOnce(async () => {
    access.epoch = 'access-2'
    return [entry(1)]
  })
  await expect(list(query)).rejects.toMatchObject({ code: 'cannot_check' })
  current.mockResolvedValueOnce({ ...access, state: { ...access.state, now: now + 1 } })
  await expect(list(query)).rejects.toMatchObject({ code: 'cannot_check' })
  expect((await list(query)).receipts).toHaveLength(1)
})

it('drops an outstanding read on revocation or cancellation', async () => {
  const { list, access, records } = setup()
  records.mockImplementationOnce(async () => {
    access.state.bots[0].owner = 'kim'
    return [entry(2)]
  })
  await expect(list(query)).rejects.toMatchObject({ code: 'not_available' })
  access.state.bots[0].owner = 'sam'
  const controller = new AbortController()
  records.mockImplementationOnce(async () => {
    controller.abort()
    return [entry(2)]
  })
  await expect(list(query, controller.signal)).rejects.toMatchObject({ code: 'cannot_check' })
})

it('pages only visible entries, without a hidden tail or a gap after a concurrent insert', async () => {
  const rows = Array.from({ length: 50 }, (_, i) => entry(60 - i))
  rows.push(entry(10, { visibility: 'owner_only' }))
  const { list, store } = setup('ana', rows)
  const first = await list(query)
  expect(first.receipts).toHaveLength(50)
  expect(first).not.toHaveProperty('next')
  rows.push(entry(9))
  const page = await list(query)
  expect(page.receipts).toEqual(first.receipts)
  expect(page.next).toMatch(/^[a-f0-9]{64}$/)
  rows.unshift(entry(61))
  const next = await receiptHandlers('profile', store)['groups.receipts.list']({ ...query, cursor: page.next })
  expect(next.receipts.map(r => r.at)).toEqual([now - 91])
  expect(next).not.toHaveProperty('next')
})

it('rejects malformed, altered, stale, cross-profile and cross-bot cursors', async () => {
  const rows = Array.from({ length: 51 }, (_, i) => entry(60 - i))
  const { list, access, store, records } = setup('sam', rows)
  await expect(list({ ...query, cursor: '../other' })).rejects.toMatchObject({ code: 'not_available' })
  expect(records).not.toHaveBeenCalled()
  const { next } = await list(query)
  expect(next).toBeTruthy()
  const page = { ...query, cursor: next }
  const altered = next!.slice(0, -1) + (next!.endsWith('0') ? '1' : '0')
  await expect(list({ ...query, cursor: altered })).rejects.toMatchObject({ code: 'not_available' })
  access.profileId = 'other'
  await expect(receiptHandlers('other', store)['groups.receipts.list'](page)).rejects.toMatchObject({ code: 'not_available' })
  access.profileId = 'profile'
  access.epoch = 'new'
  await expect(list(page)).rejects.toMatchObject({ code: 'not_available' })
  access.epoch = 'access-1'
  const other = hex(12)
  access.state.bots[0].id = other
  access.state.places[0].bots = [other]
  for (const row of rows) {
    row.botId = other
    row.receipt.botIds = [other]
  }
  await expect(list({ ...page, botId: other })).rejects.toMatchObject({ code: 'not_available' })
  expect(records).toHaveBeenCalledTimes(1)
})

it('does not restart at the first page when the anchor is removed or ages out', async () => {
  const rows = Array.from({ length: 51 }, (_, i) => entry(60 - i))
  const { list } = setup('sam', rows)
  const { next } = await list(query)
  rows[49].at = now - 90 * day
  await expect(list({ ...query, cursor: next })).rejects.toMatchObject({ code: 'not_available' })
})

it('shows a Group bot receipt only to the Group owner, without promoting its operator', async () => {
  const rows = [entry(4, { botOwner: null }), entry(3, { botOwner: null, askerId: hex(7) }), entry(2)]
  const { access, list } = setup('ana', rows)
  access.state.bots[0].owner = undefined
  access.botOwnerSince = null
  expect((await list(query)).receipts.map(r => r.at)).toEqual([now - 96])
  access.viewer = 'sam'
  await expect(list(query)).rejects.toMatchObject({ code: 'not_available' })
})
