import { expect, it, vi } from 'vitest'
import { nativeRecords, recordMethods } from '../../../src/mms/groups/runtime/nativeRecords'
import type { BotRights } from '../../../src/shared/groupPermissions'
import { DomainRpcError } from '../../../src/mms/protocol/domainRegistry'

const groupId = 'a'.repeat(32), botId = 'b'.repeat(32)
const target = { groupId, botId }
const choice = { ...target, expectedVersion: 3, agreementId: 'role-join', opId: 'yes1', yes: true }
const line = { id: '1'.repeat(32), at: Date.now(), askerId: '2'.repeat(32), botIds: [botId],
  ability: 'answer', result: 'done' }
const page = { receipts: Array.from({ length: 50 }, (_, i) => ({
  ...line, id: (i + 1).toString(16).padStart(32, '0')
})), next: '3'.repeat(48) }
function fixture() {
  const live = new AbortController()
  const call = vi.fn().mockResolvedValue(page)
  const rights = { ...target, groupOwner: '5'.repeat(32), personal: true, canEdit: true, version: 4, agreements: [] } as unknown as BotRights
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
    read.mockResolvedValueOnce(rights).mockResolvedValueOnce({ ...rights, agreements: [{ agreementId: choice.agreementId }] })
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
  expect(read).toHaveBeenCalledTimes(1)
})

it('allows an explicit retry of the original intent after a lost reply even when the agreement is gone', async () => {
  const { call, agree, rights } = fixture()
  call.mockRejectedValueOnce(Error('lost')).mockResolvedValueOnce(rights)
  await expect(agree(choice)).rejects.toMatchObject({ code: 'cannot_check' })
  await expect(agree(choice)).resolves.toEqual(rights)
  expect(call.mock.calls.map(args => args[1])).toEqual([choice, choice])
})

it('leaves a stale owner term and a conflicting replay to the native journal, including a no at the same version', async () => {
  const { call, agree, rights } = fixture()
  for (const code of ['stale_revision', 'id_conflict']) {
    call.mockRejectedValueOnce(new DomainRpcError(code, 'private details'))
    await expect(agree(choice)).rejects.toMatchObject({ code, message: 'The Group record could not be confirmed.' })
  }
  call.mockResolvedValueOnce(rights)
  await expect(agree({ ...choice, expectedVersion: rights.version, yes: false })).resolves.toEqual(rights)
})

it('blocks a different account before dispatch and drops an answer after a change of owner or term', async () => {
  const { call, agree, read, rights } = fixture()
  read.mockRejectedValueOnce(new DomainRpcError('access_denied', 'wrong account'))
  await expect(agree(choice)).rejects.toMatchObject({ code: 'access_denied' })
  expect(call).not.toHaveBeenCalled()
  call.mockResolvedValueOnce({ ...rights, groupOwner: botId })
  await expect(agree(choice)).rejects.toMatchObject({ code: 'cannot_check' })
  call.mockResolvedValueOnce({ ...rights, agreements: [{ agreementId: 'earlier-term' }] })
  read.mockResolvedValueOnce(rights).mockResolvedValueOnce({ ...rights, agreements: [{ agreementId: 'later-term' }] })
  await expect(agree(choice)).rejects.toMatchObject({ code: 'cannot_check' })
  call.mockResolvedValueOnce({ ...rights, agreements: [{ agreementId: choice.agreementId }] })
  await expect(agree(choice)).rejects.toMatchObject({ code: 'cannot_check' })
})

it('discards a receipt page if the private audience narrows while native is reading', async () => {
  let epoch = 1
  const call = vi.fn(async () => { epoch++; return page })
  const handlers = nativeRecords(groupId, { methods: recordMethods, still: () => epoch === 1, call },
    new AbortController().signal, undefined)
  await expect(handlers['groups.receipts.list']!(target)).rejects.toMatchObject({ code: 'cannot_check' })
})

it('never dispatches after losing the binding during the owner read or returns a late projection', async () => {
  for (const afterCommit of [false, true]) {
    const { live, read, agree, rights, call } = fixture()
    call.mockResolvedValueOnce(rights)
    if (afterCommit) read.mockResolvedValueOnce(rights)
    read.mockImplementationOnce(async () => { live.abort(); return rights })
    await expect(agree(choice)).rejects.toMatchObject({ code: 'cannot_check' })
    expect(call).toHaveBeenCalledTimes(afterCommit ? 1 : 0)
  }
})

it('accepts descending native receipt pages with uncapped bot chains and enforces page and shape checks', async () => {
  const { call, list } = fixture()
  const extra = (n: number) => Array.from({ length: n }, (_, i) => (i + 100).toString(16).padStart(32, '0'))
  await expect(list({ ...target, cursor: 'invalid' })).rejects.toMatchObject({ code: 'invalid_params' })
  expect(call).not.toHaveBeenCalled()
  const fourLine = { ...line, id: '4'.repeat(32), botIds: [botId, ...extra(3)] }
  const manyLine = { ...line, id: '5'.repeat(32), botIds: [botId, ...extra(299)] }
  call.mockResolvedValueOnce({ receipts: [line, fourLine, manyLine] })
  await expect(list(target)).resolves.toEqual({ receipts: [line, fourLine, manyLine] })
  const tooManyRows = Array.from({ length: 51 }, (_, i) => ({ ...line, id: (i + 1).toString(16).padStart(32, '0') }))
  for (const bad of [{ ...page, next: '4'.repeat(48) }, { ...page, next: '3'.repeat(16) + '1'.repeat(32) },
    { ...page, next: 'bad' }, { receipts: [line], next: '1'.repeat(48) },
    { receipts: [{ ...line, botIds: [botId, botId] }] },
    { receipts: [{ ...line, botIds: [botId, 'bad'] }] },
    { receipts: [{ ...line, botIds: extra(4) }] },
    { receipts: tooManyRows }]) {
    call.mockResolvedValueOnce(bad)
    await expect(list({ ...target, cursor: page.next })).rejects.toMatchObject({ code: 'cannot_check' })
  }
  await expect(list({ ...target, cursor: '4'.repeat(48) })).resolves.toEqual(page)
  call.mockResolvedValueOnce({ receipts: [] })
  await expect(list({ ...target, cursor: page.next })).resolves.toEqual({ receipts: [] })
})
