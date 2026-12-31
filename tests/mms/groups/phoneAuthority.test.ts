import { expect, it, vi } from 'vitest'
import { newId, type NodeId } from '../../../src/shared/net'
import { phoneAuthority, phoneJournal, phoneOutcome, phoneStatus } from '../../../src/mms/groups/runtime/phoneAuthority'
import { phoneList } from '../../../src/mms/groups/runtime/phoneList'
import type { PersonalCatalogue } from '../../../src/mms/groups/abilities/personal'
import { DomainRpcError } from '../../../src/mms/protocol/domainRegistry'

const node = newId('node') as NodeId
const caller = { node, user: 'owner', starter: node, fullControl: true }
const evidence = {
  node, kind: 'phone', user: 'owner', device: 'device', pairing: 'pairing', period: 'a'.repeat(32),
  computer: 'computer', profileId: 'profile', login: 'epoch', groupId: 'group', memberId: 'member',
  stay: 'stay', signer: 'signer'
}

it('rejects partial native pages even if the visible queue is empty', async () => {
  const auth = phoneAuthority(caller, () => evidence, false)
  for (const extra of [{ partial: true }, { next: 'cursor' }]) {
    const journal = phoneJournal(auth, async () => ({ pending: [], ...extra }))
    await expect(journal.pending()).rejects.toMatchObject({ code: 'not_available' })
  }
})

it('returns a complete phone list without private skill text, account labels or unrelated role data', async () => {
  const auth = phoneAuthority(caller, () => evidence, false)
  const journal = phoneJournal(auth, async () => ({ pending: [] }))
  const snapshot: PersonalCatalogue = {
    current: true, groupId: 'group', rolesVersion: 7, nativeSnapshotId: 'd'.repeat(64),
    owner: 'stay', groupOwner: 'office', members: [
      { memberId: 'member', stay: 'stay' }, { memberId: 'chief', stay: 'office' }
    ],
    roles: [{ id: 'design', joins: [{ role: 'design', stay: 'stay', joinId: 'b'.repeat(64) }] }],
    bots: [{ mousseBotId: 'one', name: 'Pip', joined: false }],
    enabled: ['free_busy'], skills: [{ id: 'plan', name: 'Plan', text: 'PRIVATE' }],
    calendars: [{ id: 'cal', name: 'Work', tools: { free_busy: { account: 'PRIVATE', name: 'Calendar', digest: 'a'.repeat(64) } } }]
  }
  const role = { roleId: 'design', name: 'Design', memberIds: ['member'], extra: 'PRIVATE' }
  const roles = { groupId: 'group', version: 7, canEdit: false, roles: [role] }
  const read = () => phoneList(auth, journal, async () => snapshot, async () => roles)
  const reply = await read()
  expect(reply.pending).toEqual([])
  expect(reply.bots[0]?.name).toBe('Pip')
  expect(reply.memberId).toBe('member')
  expect(reply.roles).toEqual({ version: 7, canEdit: false,
    roles: [{ roleId: 'design', name: 'Design', memberIds: ['member'] }] })
  expect(reply.template.groupOwner).toBe('chief')
  expect(JSON.stringify(reply)).not.toContain('b'.repeat(64))
  expect(JSON.stringify(reply)).not.toContain('PRIVATE')
  expect(JSON.stringify(reply)).not.toContain('groupId')
  const join = snapshot.roles[0].joins[0]
  for (const joinId of ['', 'missing', 'b'.repeat(32)]) {
    const incomplete = { ...snapshot, roles: [{ id: 'design', joins: [{ ...join, joinId }] }] }
    await expect(phoneList(auth, journal, async () => incomplete, async () => roles))
      .rejects.toMatchObject({ code: 'not_available' })
  }
  const duplicate = { ...snapshot, roles: [{ id: 'design', joins: [join, { ...join, stay: 'office' }] }] }
  const both = { ...roles, roles: [{ ...role, memberIds: ['member', 'chief'] }] }
  await expect(phoneList(auth, journal, async () => duplicate, async () => both))
    .rejects.toMatchObject({ code: 'not_available' })
  const rejoined = { ...snapshot, roles: [{ id: 'design', joins: [{ ...join, joinId: 'c'.repeat(64) }] }] }
  const fresh = await phoneList(auth, journal, async () => rejoined, async () => roles)
  expect(fresh.roles).toEqual(reply.roles)
  expect(fresh.snapshotId).not.toBe(reply.snapshotId)
  role.memberIds = []
  await expect(read()).rejects.toThrow()
  role.memberIds = ['member']
  roles.version++
  await expect(read()).rejects.toThrow()
})

it('reads the scoped queue without an invented ID and refuses incomplete or ambiguous records', async () => {
  const auth = phoneAuthority(caller, () => evidence, false)
  const one = { opId: 'one', mousseBotId: 'bot' }
  const call = vi.fn().mockResolvedValueOnce({ pending: [{ ...one, private: 'hidden' }] })
    .mockResolvedValueOnce({ pending: [one, { ...one, opId: 'two' }] }).mockResolvedValueOnce({})
  const journal = phoneJournal(auth, call)
  expect(await journal.pending()).toEqual([one])
  expect(call).toHaveBeenCalledWith('groups.personal.phone.pending', {
    groupId: evidence.groupId, phoneIdentity: auth.deviceId, binding: auth.binding
  })
  await expect(journal.pending()).rejects.toThrow()
  await expect(journal.pending()).rejects.toThrow()
})

it('uses the original native deadline and never reports a failed end as a refusal', async () => {
  const auth = phoneAuthority(caller, () => evidence, false)
  const first = { state: 'confirm_on_computer', expires: Date.now() + 300000 }
  const call = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(first)
    .mockResolvedValueOnce({ state: first.state }).mockRejectedValueOnce(new Error('disk'))
    .mockResolvedValueOnce({ state: 'added', botId: 'a'.repeat(32) })
  const journal = phoneJournal(auth, call)
  const reserve = () => journal.reserve('one', 'bot', 'e'.repeat(64))
  expect(await reserve()).toEqual(first)
  expect(await reserve()).toEqual(first)
  expect(await reserve()).toEqual({ state: 'unknown' })
  expect(await journal.end('one', 'declined')).toEqual({ state: 'unknown' })
  expect(await journal.end('one', 'expired')).toEqual({ state: 'added', botId: 'a'.repeat(32) })
})

it('asks native to decide the race only on an explicit absent result, preserving the exact binding', async () => {
  const auth = phoneAuthority(caller, () => evidence, false)
  const race = { state: 'added', botId: 'a'.repeat(32) }
  const call = vi.fn().mockResolvedValueOnce({ state: 'absent', pending: [] }).mockResolvedValueOnce(race)
  expect(await phoneStatus(auth, 'request', call)).toEqual(race)
  const key = { phoneIdentity: auth.deviceId, binding: auth.binding, groupId: evidence.groupId, opId: 'request' }
  expect(call.mock.calls).toEqual([['groups.personal.phone.status', key], ['groups.personal.phone.expire', key]])
})

it('reports proven earlier access without expiring or disclosing the old result', async () => {
  const auth = phoneAuthority(caller, () => evidence, false)
  const call = vi.fn().mockRejectedValue(new DomainRpcError('earlier_access', 'private details'))
  await expect(phoneStatus(auth, 'request', call)).rejects.toMatchObject({
    code: 'earlier_access', message: 'This request belongs to an earlier period of access.'
  })
  expect(call).toHaveBeenCalledTimes(1)
  const journal = phoneJournal(auth, call)
  await expect(journal.reserve('request', 'bot', 'e'.repeat(64))).rejects.toMatchObject({
    code: 'earlier_access', message: 'This request belongs to an earlier period of access.'
  })
  await expect(journal.end('request', 'declined')).rejects.toMatchObject({
    code: 'earlier_access', message: 'This request belongs to an earlier period of access.'
  })
})

it('never expires on an uncertain read or a different authorization and never infers a refusal on write failure', async () => {
  const auth = phoneAuthority(caller, () => evidence, false)
  const call = vi.fn().mockRejectedValueOnce(new Error('read')).mockResolvedValueOnce({ state: 'unknown' })
    .mockRejectedValueOnce(new DomainRpcError('not_available', 'earlier binding'))
    .mockResolvedValueOnce({ state: 'absent' }).mockRejectedValueOnce(new Error('write'))
  expect(await phoneStatus(auth, 'request', call)).toEqual({ state: 'unknown' })
  expect(await phoneStatus(auth, 'request', call)).toEqual({ state: 'unknown' })
  await expect(phoneStatus(auth, 'request', call)).rejects.toMatchObject({ code: 'not_available' })
  expect(await phoneStatus(auth, 'request', call)).toEqual({ state: 'unknown' })
  expect(call.mock.calls.map(([method]) => method.split('.').pop())).toEqual(['status', 'status', 'status', 'status', 'expire'])
})

it('refuses indirect, unverified or mismatched callers before touching the journal', () => {
  const read = vi.fn(() => evidence)
  expect(() => phoneAuthority(caller, read, true)).toThrow()
  for (const bad of [{ ...caller, starter: undefined }, { ...caller, fullControl: false }, { ...caller, starter: 'unknown' as const }])
    expect(() => phoneAuthority(bad, read, false)).toThrow()
  expect(read).not.toHaveBeenCalled()
  for (const bad of [{ kind: 'computer' }, { user: 'other' }, { node: 'other' }, { period: '' }, { stay: '' }])
    expect(() => phoneAuthority(caller, () => ({ ...evidence, ...bad }), false)).toThrow()
})

it('keeps a separate identity across regrant and discards a late successful reply', async () => {
  let live = evidence
  const old = phoneAuthority(caller, () => live, false)
  const pending = old.run(async () => {
    live = { ...evidence, period: 'b'.repeat(32) }
    return { state: 'added', botId: 'a'.repeat(32) }
  })
  await expect(pending).rejects.toMatchObject({ code: 'not_available' })
  const next = phoneAuthority(caller, () => live, false)
  expect(next.deviceId).toEqual(old.deviceId)
  expect(next.binding).not.toEqual(old.binding)
  const read = vi.fn()
  await expect(old.run(read)).rejects.toMatchObject({ code: 'not_available' })
  expect(read).not.toHaveBeenCalled()
  const other = phoneAuthority(caller, () => ({ ...live, device: 'other' }), false)
  expect(other.deviceId).not.toEqual(next.deviceId)
  expect(other.binding).not.toEqual(next.binding)
})

it('withholds a late error after a change to any part of the original authorization', async () => {
  for (const key of Object.keys(evidence)) {
    let current = evidence
    const auth = phoneAuthority(caller, () => current, false)
    await expect(auth.run(async () => {
      current = { ...current, [key]: 'changed' }
      throw new Error('private journal error')
    })).rejects.toMatchObject({ code: 'not_available' })
  }
})

it('projects only confirmed journal outcomes and never treats absence as expiry', () => {
  for (const value of [null, { state: 'absent' }, { state: 'refused', reason: 'not_available' }, { state: 'added' }])
    expect(phoneOutcome(value)).toEqual({ state: 'unknown' })
  expect(phoneOutcome({ state: 'refused', reason: 'expired' })).toEqual({ state: 'refused', code: 'expired' })
  expect(phoneOutcome({ state: 'refused', reason: 'declined' })).toEqual({ state: 'refused', code: 'not_confirmed' })
  expect(phoneOutcome({ state: 'refused', reason: 'revoked' })).toEqual({ state: 'refused', code: 'not_available' })
  expect(phoneOutcome({ state: 'refused', reason: 'abandoned' })).toEqual({ state: 'refused', code: 'not_available' })
  expect(phoneOutcome({ state: 'added', botId: 'f'.repeat(32), pending: ['hidden'] }))
    .toEqual({ state: 'added', botId: 'f'.repeat(32) })
})
