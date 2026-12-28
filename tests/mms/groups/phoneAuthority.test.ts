import { expect, it, vi } from 'vitest'
import { newId, type NodeId } from '../../../src/shared/net'
import { phoneAuthority, phoneOutcome } from '../../../src/mms/groups/runtime/phoneAuthority'

const node = newId('node') as NodeId
const caller = { node, user: 'owner', starter: node, fullControl: true }
const evidence = {
  node, kind: 'phone', user: 'owner', device: 'device', pairing: 'pairing', period: 'a'.repeat(32),
  computer: 'computer', profileId: 'profile', login: 'epoch', groupId: 'group', memberId: 'member',
  stay: 'stay', signer: 'signer'
}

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
  expect(phoneOutcome({ state: 'added', botId: 'f'.repeat(32), pending: ['hidden'] }))
    .toEqual({ state: 'added', botId: 'f'.repeat(32) })
})
