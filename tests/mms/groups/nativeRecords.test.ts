import { expect, it, vi } from 'vitest'
import { nativeRecords, recordMethods } from '../../../src/mms/groups/runtime/nativeRecords'
import type { BotRights } from '../../../src/shared/groupPermissions'

const groupId = 'a'.repeat(32), botId = 'b'.repeat(32)
const target = { groupId, botId }
const choice = { ...target, expectedVersion: 3, agreementId: 'role-join', opId: 'yes1', yes: true }
const line = { id: '1'.repeat(32), at: Date.now(), askerId: '2'.repeat(32), botIds: [botId],
  ability: 'answer', result: 'done' }
const page = { receipts: [line], next: '3'.repeat(48) }
function fixture() {
  const live = new AbortController()
  const call = vi.fn().mockResolvedValue(page)
  const rights = { ...target, personal: true, canEdit: true, version: 4, agreements: [] } as unknown as BotRights
  const read = vi.fn().mockResolvedValue(rights)
  const handlers = nativeRecords(groupId, { methods: recordMethods, still: () => !live.signal.aborted, call },
    live.signal, read)
  return { live, call, rights, read, list: handlers['groups.receipts.list']!, agree: handlers['groups.rights.agree']! }
}

it('rejects hidden fields, a different bot, duplicated rows and a stuck cursor', async () => {
  const { call, list } = fixture()
  for (const bad of [{ receipts: [{ ...line, text: 'private' }] }, { receipts: [line, line] },
    { receipts: [{ ...line, botIds: [groupId] }] }, { ...page, pending: [] }, page]) {
    call.mockResolvedValueOnce(bad)
    await expect(list({ ...target, cursor: page.next })).rejects.toMatchObject({ code: 'cannot_check' })
  }
  expect(await list(target)).toEqual(page)
})

it('does not return a page after the watch ends', async () => {
  const { call, list, live } = fixture()
  call.mockImplementationOnce(async () => { live.abort(); return page })
  await expect(list(target)).rejects.toMatchObject({ code: 'cannot_check' })
})

it('requires the owner projection after either decision and never returns native private fields', async () => {
  for (const yes of [true, false]) {
    const { call, read, rights, agree } = fixture()
    call.mockResolvedValue({ ...rights, hidden: 'secret' })
    expect(await agree({ ...choice, yes })).toEqual(rights)
    expect(call.mock.calls[0]![1]).toEqual({ ...choice, yes })
    read.mockResolvedValueOnce({ ...rights, agreements: [{ agreementId: choice.agreementId }] })
    await expect(agree(choice)).rejects.toMatchObject({ code: 'cannot_check' })
    read.mockResolvedValueOnce({ ...rights, canEdit: false })
    await expect(agree(choice)).rejects.toMatchObject({ code: 'cannot_check' })
  }
})

it('never retries a lost decision or forwards a decision to another Group', async () => {
  const { call, agree, read } = fixture()
  call.mockRejectedValueOnce(Error('lost'))
  await expect(agree(choice)).rejects.toMatchObject({ code: 'cannot_check' })
  await expect(agree({ ...choice, groupId: botId })).rejects.toMatchObject({ code: 'invalid_params' })
  expect(call).toHaveBeenCalledTimes(1)
  expect(read).not.toHaveBeenCalled()
})
